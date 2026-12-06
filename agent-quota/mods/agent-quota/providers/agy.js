import { clampRemaining, getQuotaLevel, isLiveAgyTerminal, parseAgyContextLabel } from "../helpers.js";

function formatPair(p5h, pwk) {
  if (p5h !== null && pwk !== null) {
    if (p5h === 100 && pwk === 100) return "100%";
    return `${p5h}/${pwk}%`;
  }
  if (p5h !== null) return `${p5h}%`;
  if (pwk !== null) return `${pwk}%`;
  return null;
}

function findAgyUsagePayload(rawOutput) {
  try {
    const obj = JSON.parse(rawOutput);
    if (obj && typeof obj === "object") return obj;
  } catch {
    // Fall back to line-by-line scan for stray stdout lines.
  }
  const lines = rawOutput.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const obj = JSON.parse(lines[i]);
      if (obj && typeof obj === "object" && (obj.command?.data?.groups || obj.status || obj.error)) {
        return obj;
      }
    } catch {
      // Ignore non-JSON lines.
    }
  }
  return null;
}

function normalizeResetTime(iso) {
  if (typeof iso !== "string") return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return iso;
}

function bucketWindowRank(windowType) {
  if (windowType === "5h") return 0;
  if (windowType === "weekly") return 1;
  return 2;
}

export function buildAgyPillText(groups) {
  let gemini5h = null;
  let geminiWeekly = null;
  let tp5h = null;
  let tpWeekly = null;

  for (const group of groups || []) {
    const groupNameLower = (group.name || "").toLowerCase();
    for (const b of group.buckets || []) {
      if (b.disabled || b.percentage === null || b.percentage === undefined) continue;
      if (groupNameLower.includes("gemini")) {
        if (b.window === "5h") gemini5h = b.percentage;
        if (b.window === "weekly") geminiWeekly = b.percentage;
      } else {
        if (b.window === "5h") tp5h = b.percentage;
        if (b.window === "weekly") tpWeekly = b.percentage;
      }
    }
  }

  const parts = [];
  const gText = formatPair(gemini5h, geminiWeekly);
  const tpText = formatPair(tp5h, tpWeekly);
  if (gText) parts.push(`G:${gText}`);
  if (tpText) parts.push(`3P:${tpText}`);

  return parts.length > 0 ? `AGY ${parts.join(" · ")}` : "AGY";
}

export function parseAgyQuota(rawOutput, nowMs = Date.now()) {
  if (!rawOutput || typeof rawOutput !== "string") return null;
  const parsed = findAgyUsagePayload(rawOutput);
  if (!parsed || parsed.error || parsed.status === "ERROR") return null;

  const data = parsed?.command?.data;
  const rawGroups = data?.groups;
  if (!Array.isArray(rawGroups) || rawGroups.length === 0) return null;

  let lowestFraction = 1.0;
  let totalBuckets = 0;
  let activeBuckets = 0;

  const groups = rawGroups
    .map(group => {
      const rawBuckets = Array.isArray(group.buckets) ? group.buckets : [];
      const buckets = rawBuckets
        .map(b => {
          totalBuckets += 1;
          const is5h =
            b.window === "5h" ||
            (b.id && b.id.includes("5h")) ||
            (b.name && b.name.toLowerCase().includes("five hour"));
          const isWeekly =
            b.window === "weekly" ||
            (b.id && b.id.includes("weekly")) ||
            (b.name && b.name.toLowerCase().includes("weekly"));
          const windowType = is5h ? "5h" : isWeekly ? "weekly" : (b.window || "other");

          if (b.disabled) {
            return {
              id: b.id || "",
              name: b.name || "Limit Remaining",
              window: windowType,
              disabled: true,
              fraction: null,
              percentage: null,
              resetTime: null,
              level: "disabled"
            };
          }

          const fraction = clampRemaining(b.remaining_fraction);
          activeBuckets += 1;
          if (fraction < lowestFraction) lowestFraction = fraction;

          return {
            id: b.id || "",
            name: b.name || "Limit Remaining",
            window: windowType,
            disabled: false,
            fraction,
            percentage: Math.round(fraction * 100),
            resetTime: normalizeResetTime(b.reset_time),
            level: getQuotaLevel(fraction)
          };
        })
        .sort((a, b) => bucketWindowRank(a.window) - bucketWindowRank(b.window));

      const desc = group.description || "";
      const subtitle = desc.includes(":") ? desc.split(":").slice(1).join(":").trim() : desc.trim();

      return {
        name: group.name || "Model Quota",
        subtitle,
        buckets
      };
    })
    .filter(g => g.buckets.length > 0);

  if (totalBuckets === 0 || groups.length === 0) return null;

  const finalLowest = activeBuckets > 0 ? lowestFraction : null;
  const level = activeBuckets > 0 ? getQuotaLevel(lowestFraction) : "disabled";

  const badges = [];
  if (typeof data.plan_tier === "string" && data.plan_tier.trim()) {
    badges.push(data.plan_tier.trim().toUpperCase());
  }
  const credits = Number(data.remaining_credits);
  if (data.remaining_credits !== null && data.remaining_credits !== undefined && Number.isFinite(credits) && credits > 0) {
    badges.push(`${credits} credits`);
  }

  return {
    updatedAt: nowMs,
    lowestFraction: finalLowest,
    level,
    pillText: buildAgyPillText(groups),
    badges,
    groups
  };
}

export function applyLiveAgyUpdates(snapshot, terminalList, agentList, nowMs = Date.now()) {
  if (!snapshot || !Array.isArray(snapshot.groups)) return snapshot;

  let liveTier = "";
  let freshest = null;

  for (const term of terminalList || []) {
    if (String(term?.address || "").includes("/")) continue;
    if (!isLiveAgyTerminal(term, agentList)) continue;
    const ctx = parseAgyContextLabel(term.labels?.["agy.ctx"]);
    if (!ctx) continue;

    if (!liveTier && ctx.tier) {
      liveTier = ctx.tier.toUpperCase();
    }
    if (ctx.q && ctx.qts && ctx.qts > snapshot.updatedAt && ctx.qts <= nowMs + 60_000) {
      if (!freshest || ctx.qts > freshest.qts) {
        freshest = ctx;
      }
    }
  }

  const existingBadges = Array.isArray(snapshot.badges) ? snapshot.badges : [];
  const needTierBadge = Boolean(liveTier && !existingBadges.includes(liveTier));
  const liveMap = freshest?.q || null;
  const hasBucketMatch = Boolean(
    liveMap && snapshot.groups.some(g => (g.buckets || []).some(b => b.id && Object.prototype.hasOwnProperty.call(liveMap, b.id)))
  );

  if (!needTierBadge && !hasBucketMatch) {
    return snapshot;
  }

  let lowestFraction = 1.0;
  let activeBuckets = 0;

  const groups = snapshot.groups.map(group => {
    const buckets = (group.buckets || []).map(b => {
      const live = liveMap && b.id && Object.prototype.hasOwnProperty.call(liveMap, b.id) ? liveMap[b.id] : null;
      let next = b;
      if (live) {
        if (live.disabled) {
          next = {
            ...b,
            disabled: true,
            fraction: null,
            percentage: null,
            resetTime: null,
            level: "disabled"
          };
        } else {
          const fraction = clampRemaining(live.fraction);
          next = {
            ...b,
            disabled: false,
            fraction,
            percentage: Math.round(fraction * 100),
            resetTime: live.resetTime ?? b.resetTime,
            level: getQuotaLevel(fraction)
          };
        }
      }
      if (!next.disabled && next.fraction !== null && next.fraction !== undefined) {
        activeBuckets += 1;
        if (next.fraction < lowestFraction) lowestFraction = next.fraction;
      }
      return next;
    });
    return { ...group, buckets };
  });

  const finalLowest = activeBuckets > 0 ? lowestFraction : null;
  const level = activeBuckets > 0 ? getQuotaLevel(lowestFraction) : "disabled";
  const badges = needTierBadge ? [liveTier, ...existingBadges] : existingBadges;

  return {
    ...snapshot,
    updatedAt: hasBucketMatch && freshest ? Math.max(snapshot.updatedAt, freshest.qts) : snapshot.updatedAt,
    lowestFraction: finalLowest,
    level,
    pillText: buildAgyPillText(groups),
    badges,
    groups
  };
}

export const AGY_USAGE_SCRIPT = [
  "const { spawnSync } = require('node:child_process');",
  "const opts = {",
  "  env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },",
  "  windowsHide: true,",
  "  timeout: 14000,",
  "  maxBuffer: 8 * 1024 * 1024,",
  "  encoding: 'utf8'",
  "};",
  "let r = spawnSync('agy', ['usage', '--json'], opts);",
  "if (r.status !== 0) {",
  "  const combined = (r.stderr || '') + '\\n' + (r.stdout || '');",
  "  if (/unexpected argument|unknown (?:sub)?command|unrecognized (?:sub)?command/i.test(combined)) {",
  "    r = spawnSync('agy', ['-p', '/usage', '--output-format', 'json'], opts);",
  "  }",
  "}",
  "if (r.stdout) process.stdout.write(r.stdout);",
  "if (r.stderr) process.stderr.write(r.stderr);",
  "process.exit(r.status ?? 1);"
].join(" ");

export const agyProvider = {
  id: "agy",
  name: "Antigravity",
  shortLabel: "AGY",
  fetchRaw: exec => exec("node", ["-e", AGY_USAGE_SCRIPT], { timeout: 15000 }),
  parse: parseAgyQuota
};
