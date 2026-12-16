import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export function detectCompactedTail(transcriptPath, cid, opts = {}) {
  const candidates = [];
  if (typeof transcriptPath === "string" && transcriptPath.trim()) {
    candidates.push(transcriptPath.trim());
  }
  if (typeof cid === "string" && /^[a-zA-Z0-9_-]+$/.test(cid)) {
    const homeDir = opts.homeDir || os.homedir();
    if (homeDir) {
      const fallback = path.join(
        homeDir,
        ".gemini",
        "antigravity-cli",
        "brain",
        cid,
        ".system_generated",
        "logs",
        "transcript.jsonl"
      );
      if (!candidates.includes(fallback)) {
        candidates.push(fallback);
      }
    }
  }

  const maxBytes = opts.maxBytes || 131072;

  for (const filePath of candidates) {
    let fd = null;
    try {
      fd = fs.openSync(filePath, "r");
      const stat = fs.fstatSync(fd);
      if (!stat || stat.size <= 0) continue;

      const readLen = Math.min(stat.size, maxBytes);
      const start = Math.max(0, stat.size - readLen);
      const buf = Buffer.allocUnsafe(readLen);
      const bytesRead = fs.readSync(fd, buf, 0, readLen, start);
      if (bytesRead <= 0) continue;

      let text = buf.toString("utf8", 0, bytesRead);
      if (start > 0) {
        const nl = text.indexOf("\n");
        if (nl === -1) return null;
        text = text.slice(nl + 1);
      }

      const lines = text
        .split(/\r?\n/)
        .map(l => l.trim())
        .filter(Boolean);

      const minIdx = Math.max(0, lines.length - 20);
      for (let i = lines.length - 1; i >= minIdx; i--) {
        let entry;
        try {
          entry = JSON.parse(lines[i]);
        } catch {
          continue;
        }
        if (!entry || typeof entry !== "object") continue;
        if (entry.type === "PLANNER_RESPONSE") {
          return null;
        }
        if (entry.type === "CHECKPOINT" && (!entry.status || entry.status === "DONE")) {
          return {
            summaryTok: Math.max(0, Math.round(Number(entry.output_tokens) || 0)),
            beforeTok: Math.max(
              0,
              Math.round((Number(entry.input_tokens) || 0) + (Number(entry.cache_read_tokens) || 0))
            )
          };
        }
      }
    } catch {
      // Missing or unreadable transcript; try next candidate or ignore.
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close errors.
        }
      }
    }
  }

  return null;
}

export function parseAutoCompactOverride(raw, size = 0) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const pctMatch = trimmed.match(/^(\d+(?:\.\d+)?)\s*%$/);
  if (pctMatch) {
    const num = Number(pctMatch[1]);
    if (!Number.isFinite(num) || num <= 0 || num > 100 || !(size > 0)) return null;
    return Math.round((size * num) / 100);
  }

  const tokMatch = trimmed.match(/^(\d+(?:\.\d+)?)\s*([kKmM])?$/);
  if (tokMatch) {
    const num = Number(tokMatch[1]);
    if (!Number.isFinite(num) || num <= 0) return null;
    const unit = tokMatch[2] ? tokMatch[2].toLowerCase() : "";
    const multiplier = unit === "k" ? 1000 : unit === "m" ? 1000000 : 1;
    return Math.round(num * multiplier);
  }

  return null;
}

export function extractContextLabel(payload, opts = {}) {
  if (!payload || typeof payload !== "object" || (!payload.context_window && payload.product !== "antigravity" && !payload.model)) {
    return null;
  }

  const cw = payload.context_window && typeof payload.context_window === "object" ? payload.context_window : {};
  const cu = cw.current_usage;

  const size = Math.max(0, Math.round(Number(cw.context_window_size) || 0));
  const inTok = Math.max(0, Math.round(Number(cu?.input_tokens) || 0));
  const cacheTok = Math.max(0, Math.round(Number(cu?.cache_read_input_tokens) || 0));
  const cacheCreateTok = Math.max(0, Math.round(Number(cu?.cache_creation_input_tokens) || 0));
  const outTok = Math.max(0, Math.round(Number(cu?.output_tokens) || 0));

  let used = 0;
  if (cu && typeof cu === "object") {
    used = inTok + cacheTok + cacheCreateTok;
  } else if (size > 0 && Number.isFinite(Number(cw.used_percentage))) {
    used = Math.round((size * Number(cw.used_percentage)) / 100);
  }

  let rawPct = 0;
  if (cw.used_percentage !== null && cw.used_percentage !== undefined && Number.isFinite(Number(cw.used_percentage))) {
    rawPct = Number(cw.used_percentage);
  } else if (size > 0) {
    rawPct = (used / size) * 100;
  }

  const pct = Math.round(Math.max(0, Math.min(100, rawPct)) * 10) / 10;
  const cid = String(payload.conversation_id || payload.session_id || "").slice(0, 64);
  const compacted = opts.detectCompacted === false ? null : detectCompactedTail(payload.transcript_path, cid, opts);

  const result = {
    pct: compacted ? 0 : pct,
    used: compacted ? 0 : used,
    size,
    in: compacted ? 0 : inTok,
    cache: compacted ? 0 : cacheTok,
    cacheCreate: compacted ? 0 : cacheCreateTok,
    out: compacted ? 0 : outTok,
    totIn: Math.max(0, Math.round(Number(cw.total_input_tokens) || 0)),
    totOut: Math.max(0, Math.round(Number(cw.total_output_tokens) || 0)),
    model: String(payload.model?.display_name || payload.model?.id || "").slice(0, 64),
    effort: String(payload.model?.effort || "").slice(0, 16),
    cid,
    title: String(payload.conversation_title || "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 80),
    cost:
      typeof payload.cost?.total_usd === "number" && Number.isFinite(payload.cost.total_usd)
        ? Number(payload.cost.total_usd.toFixed(4))
        : null,
    over200k: compacted ? false : Boolean(payload.exceeds_200k_tokens)
  };

  if (compacted) {
    result.compacted = true;
    if (compacted.summaryTok > 0) {
      result.summaryTok = compacted.summaryTok;
    }
  }

  const env = opts.env ?? process.env;
  const ceil = parseAutoCompactOverride(env?.AGY_CLI_AUTO_COMPACT_OVERRIDE, size);
  if (ceil && ceil > 0) {
    result.ceil = ceil;
  }

  const tier = typeof payload.plan_tier === "string" ? payload.plan_tier.trim().slice(0, 24) : "";
  if (tier) {
    result.tier = tier;
  }

  if (payload.quota && typeof payload.quota === "object" && !Array.isArray(payload.quota)) {
    const q = {};
    for (const [id, info] of Object.entries(payload.quota)) {
      if (!id || !info || typeof info !== "object") continue;
      if (info.disabled === true) {
        q[id] = { d: 1 };
      } else if (
        info.remaining_fraction !== null &&
        info.remaining_fraction !== undefined &&
        Number.isFinite(Number(info.remaining_fraction))
      ) {
        const clamped = Math.max(0, Math.min(1, Number(info.remaining_fraction)));
        const f = Math.round(clamped * 1000) / 1000;
        const resetMs = typeof info.reset_time === "string" ? Date.parse(info.reset_time) : NaN;
        q[id] = Number.isFinite(resetMs) && resetMs > 0 ? { f, r: info.reset_time } : { f };
      }
    }
    if (Object.keys(q).length > 0) {
      result.q = q;
    }
  }

  return result;
}

export function stampQuotaTimestamp(label, prevLabel, nowMs = Date.now()) {
  if (!label || !label.q) return label;
  const sameQuota = JSON.stringify(label.q) === JSON.stringify(prevLabel?.q ?? null);
  if (sameQuota && typeof prevLabel?.qts === "number" && Number.isFinite(prevLabel.qts)) {
    return { ...label, qts: prevLabel.qts };
  }
  return { ...label, qts: nowMs };
}

export function readCachedLabel(termId, cacheDir = os.tmpdir()) {
  if (!termId || typeof termId !== "string") return null;
  const safe = termId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const cacheFile = path.join(cacheDir, `herdr-agy-ctx-${safe}.json`);
  try {
    const raw = fs.readFileSync(cacheFile, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function formatWindowTitle(payload) {
  const clean = str =>
    String(str || "")
      .replace(/[\x00-\x1f\x7f]/g, " ")
      .replace(/\s+/g, " ")
      .trim();

  const convTitle = clean(payload?.conversation_title);
  if (convTitle) return convTitle;

  const dir = payload?.workspace?.current_dir || payload?.cwd || "";
  const trimmed = dir.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  const base = clean(parts.length ? parts[parts.length - 1] : trimmed);
  if (base) return base;

  return "Antigravity";
}

export function syncTerminalLabel(termId, encoded, opts = {}) {
  if (!termId || typeof termId !== "string") return false;
  const { cacheDir = os.tmpdir(), spawnFn = spawnSync } = opts;
  const safe = termId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const cacheFile = path.join(cacheDir, `herdr-agy-ctx-${safe}.json`);

  try {
    const prev = fs.readFileSync(cacheFile, "utf8");
    if (prev === encoded) return false;
  } catch {
    // Cache miss or unreadable; proceed with hc label.
  }

  const result = spawnFn("hc", ["label", termId, `agy.ctx=${encoded}`], {
    windowsHide: true,
    timeout: 1500,
    stdio: "ignore"
  });

  if (result?.status === 0) {
    try {
      fs.writeFileSync(cacheFile, encoded, "utf8");
    } catch {
      // Ignore cache write failures.
    }
    return true;
  }
  return false;
}

export function main() {
  let payload = null;
  try {
    const raw = fs.readFileSync(0, "utf8");
    if (raw && raw.trim()) {
      payload = JSON.parse(raw);
    }
  } catch {
    payload = null;
  }

  try {
    const termId = process.env.HC_TERMINAL_ID;
    const label = extractContextLabel(payload);
    if (termId && label) {
      const stamped = stampQuotaTimestamp(label, readCachedLabel(termId));
      syncTerminalLabel(termId, JSON.stringify(stamped));
    }
  } catch {
    // Never fail the hook.
  }

  try {
    process.stdout.write(`${formatWindowTitle(payload)}\n`);
  } catch {
    // Ignore stdout errors.
  }

  process.exit(0);
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const argvPath = path.resolve(process.argv[1]);
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  if (process.platform === "win32") {
    return argvPath.toLowerCase() === selfPath.toLowerCase();
  }
  return argvPath === selfPath;
})();

if (isMain) {
  main();
}
