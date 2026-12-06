import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export function extractContextLabel(payload) {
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

  const result = {
    pct,
    used,
    size,
    in: inTok,
    cache: cacheTok,
    cacheCreate: cacheCreateTok,
    out: outTok,
    totIn: Math.max(0, Math.round(Number(cw.total_input_tokens) || 0)),
    totOut: Math.max(0, Math.round(Number(cw.total_output_tokens) || 0)),
    model: String(payload.model?.display_name || payload.model?.id || "").slice(0, 64),
    effort: String(payload.model?.effort || "").slice(0, 16),
    cid: String(payload.conversation_id || payload.session_id || "").slice(0, 64),
    title: String(payload.conversation_title || "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 80),
    cost:
      typeof payload.cost?.total_usd === "number" && Number.isFinite(payload.cost.total_usd)
        ? Number(payload.cost.total_usd.toFixed(4))
        : null,
    over200k: Boolean(payload.exceeds_200k_tokens)
  };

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
  const base = clean(dir ? path.basename(dir.replace(/[\\/]+$/, "")) || dir : "");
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
