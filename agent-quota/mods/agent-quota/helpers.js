export function clampRemaining(fraction) {
  const f = Number(fraction);
  if (Number.isNaN(f)) return 0;
  return Math.max(0, Math.min(1, f));
}

export function getQuotaLevel(fraction) {
  const f = Number(fraction);
  if (Number.isNaN(f)) return "low";
  if (f > 0.5) return "good";
  if (f >= 0.2) return "warn";
  return "low";
}

export function formatCountdown(isoString, nowMs = Date.now()) {
  if (!isoString) return "Ready";
  const targetMs = Date.parse(isoString);
  if (Number.isNaN(targetMs)) return "Ready";
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return "Ready";

  const diffSec = Math.floor(diffMs / 1000);
  if (diffSec < 60) return "< 1m";

  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;

  const diffHours = Math.floor(diffMin / 60);
  const remainingMins = diffMin % 60;
  if (diffHours < 24) {
    return remainingMins > 0 ? `${diffHours}h ${remainingMins}m` : `${diffHours}h`;
  }

  const diffDays = Math.floor(diffHours / 24);
  const remainingHours = diffHours % 24;
  return remainingHours > 0 ? `${diffDays}d ${remainingHours}h` : `${diffDays}d`;
}

export function mergeProviderResult(prevEntry, provider, outcome) {
  const base = {
    id: provider.id,
    name: provider.name,
    shortLabel: provider.shortLabel
  };
  if (outcome.ok && outcome.snapshot) {
    return {
      ...base,
      status: "ready",
      error: null,
      snapshot: outcome.snapshot
    };
  }
  return {
    ...base,
    status: "error",
    error: outcome.error || `${provider.name} quota unavailable`,
    snapshot: prevEntry?.snapshot ?? null
  };
}

export function resolveActiveTab(requestedTab, providers) {
  if (!requestedTab || requestedTab === "all") return "all";
  return providers.some(p => p.id === requestedTab) ? requestedTab : "all";
}

export function formatTokenCount(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return "0";
  if (num < 1000) return String(Math.round(num));
  if (num < 10000) return `${(num / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  if (num < 1000000) return `${Math.round(num / 1000)}k`;
  return `${(num / 1000000).toFixed(1).replace(/\.0$/, "")}M`;
}

export function getContextLevel(usedPct) {
  const pct = Number(usedPct);
  if (Number.isNaN(pct)) return "low";
  if (pct < 50) return "good";
  if (pct < 75) return "warn";
  return "low";
}

export function parseAgyContextLabel(rawLabel) {
  if (!rawLabel || typeof rawLabel !== "string") return null;
  let parsed;
  try {
    parsed = JSON.parse(rawLabel);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (typeof parsed.pct !== "number" && typeof parsed.size !== "number") return null;

  const size = Math.max(0, Math.round(Number(parsed.size) || 0));
  const used = Math.max(0, Math.round(Number(parsed.used) || 0));
  const rawPct = Number.isFinite(Number(parsed.pct))
    ? Number(parsed.pct)
    : size > 0
      ? (used / size) * 100
      : 0;
  const pct = Math.round(Math.max(0, Math.min(100, rawPct)) * 10) / 10;
  const pctRounded = Math.round(pct);
  const level = getContextLevel(pct);
  const pillText =
    size > 0
      ? `Ctx ${pctRounded}% · ${formatTokenCount(used)}/${formatTokenCount(size)}`
      : `Ctx ${pctRounded}%`;

  return {
    pct,
    pctRounded,
    used,
    size,
    in: Math.max(0, Math.round(Number(parsed.in) || 0)),
    cache: Math.max(0, Math.round(Number(parsed.cache) || 0)),
    cacheCreate: Math.max(0, Math.round(Number(parsed.cacheCreate) || 0)),
    out: Math.max(0, Math.round(Number(parsed.out) || 0)),
    totIn: Math.max(0, Math.round(Number(parsed.totIn) || 0)),
    totOut: Math.max(0, Math.round(Number(parsed.totOut) || 0)),
    model: typeof parsed.model === "string" ? parsed.model : "",
    effort: typeof parsed.effort === "string" ? parsed.effort : "",
    cid: typeof parsed.cid === "string" ? parsed.cid : "",
    title: typeof parsed.title === "string" ? parsed.title : "",
    cost: typeof parsed.cost === "number" && Number.isFinite(parsed.cost) ? parsed.cost : null,
    over200k: Boolean(parsed.over200k),
    level,
    pillText
  };
}

export function resolveAgyContextForTerminal(address, terminalList, agentList) {
  if (!address) return null;
  const term = (terminalList || []).find(t => t.address === address);
  if (!term || term.state === "finished") return null;

  const agent = (agentList || []).find(a => a.address === address);
  const isAgy =
    agent?.app === "antigravity" ||
    agent?.program?.key === "antigravity" ||
    term.report?.app === "antigravity" ||
    term.status?.app === "antigravity" ||
    term.program?.key === "antigravity" ||
    /^agy(\.exe)?$/i.test(term.foreground?.name ?? "");

  if (!isAgy) return null;

  const parsed = parseAgyContextLabel(term.labels?.["agy.ctx"]);
  if (!parsed) return null;

  return { address, ...parsed };
}

export function resolveFocusedAgyContext(focusedInfo, terminalList, agentList) {
  const addr = focusedInfo?.shown ?? focusedInfo?.terminal ?? null;
  return resolveAgyContextForTerminal(addr, terminalList, agentList);
}
