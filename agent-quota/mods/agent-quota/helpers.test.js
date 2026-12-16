import test from "node:test";
import assert from "node:assert/strict";
import {
  clampRemaining,
  getQuotaLevel,
  formatCountdown,
  formatExecError,
  mergeProviderResult,
  resolveActiveTab,
  formatTokenCount,
  getContextLevel,
  parseAgyContextLabel,
  resolveAgyContextForTerminal,
  resolveFocusedAgyContext,
  resolveFocusedContext,
  resolveContextForTerminal,
  checkFileTransferInstalled,
  shouldRecheckFileTransferPresence,
  resolveFileTransferPill,
  findActiveSpaceTransferTab
} from "./helpers.js";
import { parseAgyQuota, applyLiveAgyUpdates, agyProvider, AGY_USAGE_SCRIPT } from "./providers/agy.js";
import { parseCodexQuota, codexProvider, CODEX_RPC_SCRIPT } from "./providers/codex.js";
import { PROVIDERS } from "./providers/index.js";
import {
  detectCompactedTail,
  extractContextLabel,
  formatWindowTitle,
  parseAutoCompactOverride,
  stampQuotaTimestamp,
  syncTerminalLabel
} from "./herdr-ctx.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readCodexContext, updateCodexContext } from "./herdr-codex-ctx.mjs";

const tokenEvent = (used, cached = 10_000) => JSON.stringify({
  type: "event_msg",
  payload: {
    type: "token_count",
    info: {
      model_context_window: 200_000,
      last_token_usage: { input_tokens: used - 1_000, cached_input_tokens: cached, output_tokens: 1_000, total_tokens: used },
      total_token_usage: { input_tokens: 500_000, output_tokens: 20_000, total_tokens: 520_000 }
    }
  }
});

test("Codex reads the latest complete usage in the session transcript", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-context-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transcript = path.join(dir, "rollout.jsonl");
  fs.writeFileSync(transcript, `"${"x".repeat(300_000)}"\n${tokenEvent(40_000)}\n${tokenEvent(50_000)}\n{"incomplete":`);
  const { label } = readCodexContext(transcript);
  assert.equal(label.used, 50_000);
  assert.equal(label.size, 200_000);
  assert.equal(label.in, 49_000);
  assert.equal(label.cache, 10_000);
  assert.equal(label.totIn, 500_000);
  const partial = tokenEvent(70_000);
  fs.writeFileSync(transcript, partial.slice(0, -2));
  const boundary = fs.statSync(transcript).size;
  fs.appendFileSync(transcript, `${partial.slice(-2)}\n`);
  assert.equal(readCodexContext(transcript, boundary).label, null);
});

test("Codex context follows the session across clear, resume, and manual compaction", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-context-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transcript = path.join(dir, "rollout.jsonl");
  fs.writeFileSync(transcript, `${tokenEvent(50_000)}\n`);
  const hook = { session_id: "one", transcript_path: transcript, model: "codex-model" };
  const resumed = updateCodexContext({ ...hook, hook_event_name: "SessionStart", source: "resume" });
  assert.equal(resumed.label.used, 50_000);
  const compacted = updateCodexContext({ ...hook, hook_event_name: "PostCompact", trigger: "manual" }, resumed);
  assert.equal(compacted.label.compacted, true);
  assert.equal(updateCodexContext({ ...hook, hook_event_name: "Stop" }, compacted), null);
  fs.appendFileSync(transcript, `${tokenEvent(18_000, 0)}\n`);
  const next = updateCodexContext({ ...hook, hook_event_name: "Stop" }, compacted);
  assert.equal(next.label.used, 18_000);
  const cleared = updateCodexContext({ hook_event_name: "SessionStart", source: "clear", session_id: "two" }, next);
  assert.deepEqual(cleared.label, { cid: "two" });
  assert.equal(updateCodexContext({ ...hook, hook_event_name: "Stop" }, cleared), null);
  assert.equal(updateCodexContext({ ...hook, hook_event_name: "SessionStart", source: "resume" }, cleared).label.used, 18_000);
  assert.equal(updateCodexContext({ ...hook, hook_event_name: "PostModelRequest", agent_id: "subagent" }, next), null);
  const ended = updateCodexContext({ ...hook, hook_event_name: "SessionEnd" }, next);
  assert.deepEqual(ended.label, { cid: "one" });
  assert.equal(updateCodexContext({ ...hook, hook_event_name: "Stop" }, ended), null);
});

test("Context resolves by focused terminal and ignores cleared or stale Codex labels", () => {
  const term = { address: "remote/t1", report: { app: "codex" }, labels: {
    "codex.ctx": JSON.stringify({ cid: "thread", used: 50_000, size: 200_000 })
  } };
  const ctx = resolveFocusedContext({ shown: term.address, terminal: "t2" }, [term], []);
  assert.equal(ctx.provider, "codex");
  assert.equal(ctx.pillText, "Ctx 25% · 50k");
  assert.equal(resolveContextForTerminal(term.address, [{ ...term, report: null }], []), null);
  assert.equal(resolveContextForTerminal(term.address, [{ ...term, labels: { "codex.ctx": '{"cid":"new"}' } }], []), null);
  const npmCodex = { ...term, report: null, foreground: {
    name: "node.exe", argv: ["node", "C:\\npm/node_modules/@openai/codex/bin/codex.js"]
  } };
  assert.equal(resolveContextForTerminal(term.address, [npmCodex], []).provider, "codex");
});

test("clampRemaining, getQuotaLevel, formatCountdown, and resolveActiveTab", () => {
  assert.equal(clampRemaining(1.4), 1);
  assert.equal(clampRemaining(-0.2), 0);
  assert.equal(clampRemaining(NaN), 0);
  assert.equal(getQuotaLevel(0.51), "good");
  assert.equal(getQuotaLevel(0.5), "warn");
  assert.equal(getQuotaLevel(0.2), "warn");
  assert.equal(getQuotaLevel(0.19), "low");

  const now = Date.parse("2026-11-11T00:00:00Z");
  assert.equal(formatCountdown("2026-11-11T04:30:00Z", now), "4h 30m");
  assert.equal(formatCountdown("2026-11-10T23:59:00Z", now), "Ready");

  assert.equal(resolveActiveTab("codex", PROVIDERS), "codex");
  assert.equal(resolveActiveTab("agy", PROVIDERS), "agy");
  assert.equal(resolveActiveTab("unknown", PROVIDERS), "all");
  assert.equal(resolveActiveTab(undefined, PROVIDERS), "all");
});

test("parseAgyQuota builds compact AGY pillText and collapses 100/100%", () => {
  const now = 1794355000000;
  const raw = JSON.stringify({
    command: {
      data: {
        groups: [
          {
            name: "Gemini Models",
            description: "Models: Gemini 3.1 Pro, Flash",
            buckets: [
              { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.97, reset_time: "2026-11-11T05:00:00Z" },
              { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.61, reset_time: "2026-11-15T00:00:00Z" }
            ]
          },
          {
            name: "Claude and GPT models",
            description: "Models: Claude Sonnet 4.6",
            buckets: [
              { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1, reset_time: "2026-11-11T05:00:00Z" },
              { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1, reset_time: "2026-11-15T00:00:00Z" }
            ]
          }
        ]
      }
    }
  });

  const snap = parseAgyQuota(raw, now);
  assert.ok(snap);
  assert.equal(snap.pillText, "AGY G:97/61% · 3P:100%");
  assert.equal(snap.lowestFraction, 0.61);
  assert.equal(snap.level, "good");
  assert.equal(snap.groups[0].subtitle, "Gemini 3.1 Pro, Flash");
  assert.equal(parseAgyQuota("not-json", now), null);
});

test("parseCodexQuota converts usedPercent to remaining %, epoch seconds to ISO, and extracts badges", () => {
  const now = 1794355000000;
  const raw = [
    "{\"jsonrpc\":\"2.0\",\"method\":\"server/notice\",\"params\":{}}",
    JSON.stringify({
      id: 2,
      result: {
        ordinaryUsageAllowed: true,
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1794373823 },
          secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1794568074 },
          credits: { hasCredits: false, unlimited: false, balance: "0" },
          planType: "plus",
          spendControlReached: false
        },
        rateLimitsByLimitId: {
          codex: {
            limitId: "codex",
            primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1794373823 },
            secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1794568074 },
            credits: { hasCredits: false, unlimited: false, balance: "0" },
            planType: "plus",
            spendControlReached: false
          }
        },
        rateLimitResetCredits: { availableCount: 2 }
      }
    })
  ].join("\n");

  const snap = parseCodexQuota(raw, now);
  assert.ok(snap);
  assert.equal(snap.pillText, "Codex 100/88%");
  assert.equal(snap.lowestFraction, 0.88);
  assert.equal(snap.level, "good");
  assert.deepEqual(snap.badges, ["PLUS", "2 resets"]);
  assert.equal(snap.groups[0].buckets[0].percentage, 100);
  assert.equal(snap.groups[0].buckets[1].percentage, 88);
  assert.equal(snap.groups[0].buckets[1].resetTime, new Date(1794568074 * 1000).toISOString());
});

test("parseCodexQuota handles over-100 usedPercent, single-window plans, and JSON-RPC errors", () => {
  const exhaustedRaw = JSON.stringify({
    id: 2,
    result: {
      ordinaryUsageAllowed: false,
      rateLimits: {
        limitId: "codex",
        primary: { usedPercent: 108, windowDurationMins: 300, resetsAt: 1794373823 },
        secondary: null,
        planType: "pro",
        spendControlReached: true
      }
    }
  });
  const snap = parseCodexQuota(exhaustedRaw, 1794355000000);
  assert.ok(snap);
  assert.equal(snap.pillText, "Codex 0%");
  assert.equal(snap.lowestFraction, 0);
  assert.equal(snap.level, "low");
  assert.deepEqual(snap.badges, ["PRO", "LIMIT REACHED"]);
  assert.equal(snap.groups[0].buckets.length, 1);

  assert.equal(parseCodexQuota(JSON.stringify({ id: 2, error: { code: -32600, message: "Unauthorized" } })), null);
});

test("mergeProviderResult preserves prior snapshot on transient error and providers wire exec cleanly", async () => {
  const prevSnap = { updatedAt: 100, lowestFraction: 0.8, level: "good", pillText: "Codex 100/80%", badges: [], groups: [] };
  const prev = mergeProviderResult(undefined, codexProvider, { ok: true, snapshot: prevSnap });
  assert.equal(prev.status, "ready");
  assert.equal(prev.snapshot, prevSnap);

  const afterErr = mergeProviderResult(prev, codexProvider, { ok: false, error: "timeout" });
  assert.equal(afterErr.status, "error");
  assert.equal(afterErr.error, "timeout");
  assert.equal(afterErr.snapshot, prevSnap);

  assert.ok(AGY_USAGE_SCRIPT.includes("AGY_CLI_DISABLE_AUTO_UPDATE: 'true'"));
  assert.ok(AGY_USAGE_SCRIPT.includes("windowsHide: true"));
  assert.ok(CODEX_RPC_SCRIPT.includes("account/rateLimits/read"));
  assert.ok(CODEX_RPC_SCRIPT.includes("p.kill()"));

  const calls = [];
  const fakeExec = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { code: 0, stdout: "", stderr: "" };
  };
  await agyProvider.fetchRaw(fakeExec);
  await codexProvider.fetchRaw(fakeExec);
  assert.equal(calls[0].cmd, "node");
  assert.deepEqual(calls[0].args, ["-e", AGY_USAGE_SCRIPT]);
  assert.equal(calls[1].cmd, "node");
  assert.equal(PROVIDERS.length, 2);
});

test("parseCodexQuota prioritizes codex limitId for pillText, zeroes level on spendControlReached, and guards Windows timeout cleanup", () => {
  const multiLimitRaw = JSON.stringify({
    id: 2,
    result: {
      ordinaryUsageAllowed: true,
      rateLimitsByLimitId: {
        codex_mini: {
          limitId: "codex_mini",
          primary: { usedPercent: 50, windowDurationMins: 300, resetsAt: 1794373823 },
          secondary: null
        },
        codex: {
          limitId: "codex",
          primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1794373823 },
          secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1794568074 },
          planType: "plus",
          spendControlReached: true
        }
      }
    }
  });

  const snap = parseCodexQuota(multiLimitRaw, 1794355000000);
  assert.ok(snap);
  assert.equal(snap.pillText, "Codex 100/88%");
  assert.equal(snap.lowestFraction, 0);
  assert.equal(snap.level, "low");
  assert.ok(snap.badges.includes("LIMIT REACHED"));

  assert.ok(CODEX_RPC_SCRIPT.includes("taskkill"));
  assert.ok(CODEX_RPC_SCRIPT.includes("() => cleanup(0)"));
});

test("formatTokenCount and getContextLevel format token counts and thresholds", () => {
  assert.equal(formatTokenCount(0), "0");
  assert.equal(formatTokenCount(-10), "0");
  assert.equal(formatTokenCount(842), "842");
  assert.equal(formatTokenCount(1500), "1.5k");
  assert.equal(formatTokenCount(2000), "2k");
  assert.equal(formatTokenCount(84239), "84k");
  assert.equal(formatTokenCount(200000), "200k");
  assert.equal(formatTokenCount(1048576), "1M");
  assert.equal(formatTokenCount(1500000), "1.5M");

  assert.equal(getContextLevel(0), "good");
  assert.equal(getContextLevel(49.9), "good");
  assert.equal(getContextLevel(50), "warn");
  assert.equal(getContextLevel(74.9), "warn");
  assert.equal(getContextLevel(75), "low");
  assert.equal(getContextLevel(100), "low");
  assert.equal(getContextLevel(NaN), "low");
});

test("parseAgyContextLabel parses compact JSON labels and handles edge cases", () => {
  const valid = parseAgyContextLabel(
    JSON.stringify({
      pct: 14.2,
      used: 84239,
      size: 1048576,
      in: 63382,
      cache: 20857,
      cacheCreate: 0,
      out: 346,
      totIn: 88244,
      totOut: 61074,
      model: "Gemini 4 Neon (High)",
      effort: "high",
      cid: "d2d2b39c",
      title: "Session Title",
      cost: 0.4213,
      over200k: false
    })
  );
  assert.ok(valid);
  assert.equal(valid.pct, 14.2);
  assert.equal(valid.pctRounded, 14);
  assert.equal(valid.level, "good");
  assert.equal(valid.pillText, "Ctx 14% · 84k");
  assert.equal(valid.cost, 0.4213);

  const fresh = parseAgyContextLabel(JSON.stringify({ pct: 0, used: 0, size: 1048576 }));
  assert.ok(fresh);
  assert.equal(fresh.pillText, "Ctx 0%");

  const unknownSize = parseAgyContextLabel(JSON.stringify({ pct: 18, used: 0, size: 0 }));
  assert.ok(unknownSize);
  assert.equal(unknownSize.pillText, "Ctx 18%");

  const clamped = parseAgyContextLabel(JSON.stringify({ pct: 120.5, used: 2000000, size: 1048576 }));
  assert.ok(clamped);
  assert.equal(clamped.pct, 100);
  assert.equal(clamped.level, "low");

  assert.equal(parseAgyContextLabel(null), null);
  assert.equal(parseAgyContextLabel(""), null);
  assert.equal(parseAgyContextLabel("not-json"), null);
  assert.equal(parseAgyContextLabel(JSON.stringify({ model: "x" })), null);
});

test("resolveFocusedAgyContext & resolveAgyContextForTerminal handle local, remote, shown, and stale guards", () => {
  const validLabel = JSON.stringify({ pct: 25, used: 262144, size: 1048576, model: "Gemini 4 Neon" });
  const terms = [
    {
      address: "t13",
      state: "live",
      program: { key: "antigravity" },
      labels: { "agy.ctx": validLabel }
    },
    {
      address: "remote-box/t1",
      state: "live",
      report: { app: "antigravity" },
      labels: { "agy.ctx": validLabel }
    },
    {
      address: "t14",
      state: "live",
      program: { key: "pwsh" },
      foreground: { name: "pwsh.exe" },
      labels: { "agy.ctx": validLabel }
    },
    {
      address: "t15",
      state: "finished",
      program: { key: "antigravity" },
      labels: { "agy.ctx": validLabel }
    },
    {
      address: "t16",
      state: "live",
      program: { key: "antigravity" },
      labels: {}
    }
  ];
  const agentList = [{ address: "t13", app: "antigravity" }];

  const localCtx = resolveFocusedAgyContext({ terminal: "t13" }, terms, agentList);
  assert.ok(localCtx);
  assert.equal(localCtx.address, "t13");
  assert.equal(localCtx.pillText, "Ctx 25% · 262k");

  const remoteCtx = resolveFocusedAgyContext({ terminal: "remote-box/t1" }, terms, agentList);
  assert.ok(remoteCtx);
  assert.equal(remoteCtx.address, "remote-box/t1");

  const shownCtx = resolveFocusedAgyContext({ terminal: "t14", shown: "t13" }, terms, agentList);
  assert.ok(shownCtx);
  assert.equal(shownCtx.address, "t13");

  assert.equal(resolveFocusedAgyContext({ terminal: "t14" }, terms, agentList), null);
  assert.equal(resolveAgyContextForTerminal("t15", terms, agentList), null);
  assert.equal(resolveAgyContextForTerminal("t16", terms, agentList), null);
});

test("herdr-ctx.mjs extracts context labels, formats window titles, and caches hc label calls", () => {
  const samplePayload = {
    cwd: "C:\\Users\\demo\\.config\\herdr-app",
    conversation_id: "d2d2b39c-8d0c-47f7-bc79-5d92cb25ed34",
    conversation_title: "Research context\nbar",
    model: { id: "gemini-4-neon-high", display_name: "Gemini 4 Neon (High)", effort: "high" },
    workspace: { current_dir: "C:\\Users\\demo\\.config\\herdr-app" },
    context_window: {
      total_input_tokens: 88244,
      total_output_tokens: 61074,
      context_window_size: 1048576,
      used_percentage: 14.24,
      current_usage: {
        input_tokens: 63382,
        output_tokens: 346,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 20857
      }
    },
    exceeds_200k_tokens: false,
    cost: { total_usd: 0.42131 }
  };

  const extracted = extractContextLabel(samplePayload);
  assert.ok(extracted);
  assert.equal(extracted.pct, 14.2);
  assert.equal(extracted.used, 84239);
  assert.equal(extracted.size, 1048576);
  assert.equal(extracted.in, 63382);
  assert.equal(extracted.cache, 20857);
  assert.equal(extracted.out, 346);
  assert.equal(extracted.totIn, 88244);
  assert.equal(extracted.totOut, 61074);
  assert.equal(extracted.model, "Gemini 4 Neon (High)");
  assert.equal(extracted.effort, "high");
  assert.equal(extracted.title, "Research context bar");
  assert.equal(extracted.cost, 0.4213);
  assert.equal(extracted.over200k, false);

  assert.equal(extractContextLabel(null), null);
  assert.equal(extractContextLabel({}), null);

  const preFirstTurn = extractContextLabel({
    product: "antigravity",
    model: { display_name: "Orchestrator (Neon)" },
    context_window: null
  });
  assert.ok(preFirstTurn);
  assert.equal(preFirstTurn.pct, 0);
  assert.equal(preFirstTurn.used, 0);
  assert.equal(preFirstTurn.size, 0);
  assert.equal(preFirstTurn.model, "Orchestrator (Neon)");

  assert.equal(formatWindowTitle(samplePayload), "Research context bar");
  assert.equal(formatWindowTitle({ cwd: "C:\\Users\\demo\\my-proj\\" }), "my-proj");
  assert.equal(formatWindowTitle({}), "Antigravity");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ctx-test-"));
  try {
    const calls = [];
    const fakeSpawn = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { status: 0 };
    };
    const encoded = JSON.stringify(extracted);
    assert.equal(syncTerminalLabel("t13", encoded, { cacheDir: tmpDir, spawnFn: fakeSpawn }), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, "hc");
    assert.deepEqual(calls[0].args, ["label", "t13", `agy.ctx=${encoded}`]);
    assert.equal(calls[0].opts.windowsHide, true);

    // Identical payload hits cache and skips hc label
    assert.equal(syncTerminalLabel("t13", encoded, { cacheDir: tmpDir, spawnFn: fakeSpawn }), false);
    assert.equal(calls.length, 1);

    // Changed payload updates label again
    const encoded2 = JSON.stringify({ ...extracted, pct: 15.0 });
    assert.equal(syncTerminalLabel("t13", encoded2, { cacheDir: tmpDir, spawnFn: fakeSpawn }), true);
    assert.equal(calls.length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("AGY_USAGE_SCRIPT prefers agy usage --json with fallback only for older CLI builds", () => {
  assert.ok(AGY_USAGE_SCRIPT.includes("['usage', '--json']"));
  assert.ok(AGY_USAGE_SCRIPT.includes("['-p', '/usage', '--output-format', 'json']"));
  assert.ok(AGY_USAGE_SCRIPT.includes("unexpected argument"));
  assert.ok(AGY_USAGE_SCRIPT.includes("AGY_CLI_DISABLE_AUTO_UPDATE: 'true'"));
  assert.ok(AGY_USAGE_SCRIPT.includes("windowsHide: true"));
});

test("parseAgyQuota sorts [weekly, 5h] -> [5h, weekly], normalizes epoch-0 reset, handles stray lines & errors", () => {
  const now = Date.parse("2026-12-06T00:54:00Z");
  const v1525Payload = [
    "notice: checking account",
    JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          plan_tier: "Pro",
          remaining_credits: 42,
          groups: [
            {
              name: "Gemini Models",
              description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen, Orchestrator (Neon), Orchestrator (Carbon), Orchestrator (Argon)",
              buckets: [
                { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.984, reset_time: "2026-12-12T21:58:27Z" },
                { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.936, reset_time: "2026-12-06T02:58:27Z" }
              ]
            },
            {
              name: "Claude and GPT models",
              description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
              buckets: [
                { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.9595, reset_time: "2026-12-07T00:34:11Z" },
                { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }
              ]
            }
          ]
        }
      }
    })
  ].join("\n");

  const snap = parseAgyQuota(v1525Payload, now);
  assert.ok(snap);
  assert.equal(snap.pillText, "AGY G:94/98% · 3P:100/96%");
  assert.deepEqual(snap.badges, ["PRO", "42 credits"]);
  assert.equal(snap.groups[0].buckets[0].id, "gemini-5h");
  assert.equal(snap.groups[0].buckets[1].id, "gemini-weekly");
  assert.equal(snap.groups[1].buckets[0].id, "3p-5h");
  assert.equal(snap.groups[1].buckets[0].resetTime, null);
  assert.equal(snap.groups[1].buckets[1].resetTime, "2026-12-07T00:34:11Z");

  assert.equal(parseAgyQuota(JSON.stringify({ status: "ERROR", error: { message: "unauthenticated" } }), now), null);
});

test("parseAgyQuota handles disabled buckets without dragging lowestFraction to zero", () => {
  const mixedRaw = JSON.stringify({
    status: "SUCCESS",
    command: {
      data: {
        groups: [
          {
            name: "Gemini Models",
            description: "Models: Gemini 4 Neon",
            buckets: [
              { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.85, reset_time: "2026-12-06T05:00:00Z" },
              { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", disabled: true }
            ]
          }
        ]
      }
    }
  });

  const mixed = parseAgyQuota(mixedRaw, 1000);
  assert.ok(mixed);
  assert.equal(mixed.pillText, "AGY G:85%");
  assert.equal(mixed.lowestFraction, 0.85);
  assert.equal(mixed.level, "good");
  assert.equal(mixed.groups[0].buckets[1].disabled, true);
  assert.equal(mixed.groups[0].buckets[1].percentage, null);
  assert.equal(mixed.groups[0].buckets[1].level, "disabled");

  const allDisabledRaw = JSON.stringify({
    status: "SUCCESS",
    command: {
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [{ id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", disabled: true }]
          }
        ]
      }
    }
  });
  const allDisabled = parseAgyQuota(allDisabledRaw, 1000);
  assert.ok(allDisabled);
  assert.equal(allDisabled.pillText, "AGY");
  assert.equal(allDisabled.lowestFraction, null);
  assert.equal(allDisabled.level, "disabled");
});

test("formatExecError prefers stderr, falls back to stdout for exit code 2, and truncates long lines", () => {
  assert.equal(formatExecError({ code: 2, stdout: "", stderr: "  auth failed  \nmore" }, "agy"), "auth failed");
  assert.equal(
    formatExecError({ code: 2, stdout: "error: usage is not available with a Gemini API key; see https://aistudio.google.com/usage\n", stderr: "" }, "agy"),
    "error: usage is not available with a Gemini API key; see https://aistudio.google.com/usage"
  );
  const longLine = "x".repeat(220);
  const formatted = formatExecError({ code: 1, stdout: longLine, stderr: "" }, "agy");
  assert.equal(formatted.length, 180);
  assert.ok(formatted.endsWith("…"));
  assert.equal(formatExecError({ code: 2, stdout: "", stderr: "" }, "agy"), "agy exited with code 2");
});

test("herdr-ctx.mjs extracts quota & plan_tier, preserves qts until quota changes, and applyLiveAgyUpdates overlays local sessions", () => {
  const payload = {
    product: "antigravity",
    plan_tier: "Pro",
    model: { display_name: "Gemini 4 Neon (High)", effort: "high" },
    context_window: { context_window_size: 1000000, used_percentage: 20, current_usage: { input_tokens: 200000, cache_read_input_tokens: 0, output_tokens: 100 } },
    quota: {
      "gemini-5h": { remaining_fraction: 0.7234, reset_time: "2026-12-06T05:00:00Z" },
      "3p-5h": { remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
      "3p-weekly": { disabled: true }
    }
  };

  const label = extractContextLabel(payload);
  assert.equal(label.tier, "Pro");
  assert.deepEqual(label.q, {
    "gemini-5h": { f: 0.723, r: "2026-12-06T05:00:00Z" },
    "3p-5h": { f: 1 },
    "3p-weekly": { d: 1 }
  });

  const s1 = stampQuotaTimestamp(label, null, 2000);
  assert.equal(s1.qts, 2000);
  const s2 = stampQuotaTimestamp(label, s1, 5000);
  assert.equal(s2.qts, 2000);
  const changed = extractContextLabel({ ...payload, quota: { ...payload.quota, "gemini-5h": { remaining_fraction: 0.45, reset_time: "2026-12-06T05:00:00Z" } } });
  const s3 = stampQuotaTimestamp(changed, s2, 6000);
  assert.equal(s3.qts, 6000);

  const baseSnap = parseAgyQuota(
    JSON.stringify({
      status: "SUCCESS",
      command: {
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.95, reset_time: "2026-12-06T05:00:00Z" },
                { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.99, reset_time: "2026-12-12T00:00:00Z" }
              ]
            }
          ]
        }
      }
    }),
    5000
  );

  // Remote terminal and stale local terminal are ignored for quota overlay
  const staleAndRemoteTerms = [
    { address: "remote-box/t1", state: "live", program: { key: "antigravity" }, labels: { "agy.ctx": JSON.stringify(s3) } },
    { address: "t1", state: "live", program: { key: "antigravity" }, labels: { "agy.ctx": JSON.stringify({ ...s3, qts: 4000 }) } }
  ];
  const unchanged = applyLiveAgyUpdates(baseSnap, staleAndRemoteTerms, [], 7000);
  assert.equal(unchanged.groups[0].buckets[0].percentage, 95);
  assert.deepEqual(unchanged.badges, ["PRO"]);

  // Fresh local terminal updates matching bucket + recomputes pillText/level/updatedAt
  const freshTerms = [
    { address: "t1", state: "live", program: { key: "antigravity" }, labels: { "agy.ctx": JSON.stringify(s3) } }
  ];
  const updated = applyLiveAgyUpdates(baseSnap, freshTerms, [], 7000);
  assert.equal(updated.groups[0].buckets[0].percentage, 45);
  assert.equal(updated.groups[0].buckets[0].level, "warn");
  assert.equal(updated.lowestFraction, 0.45);
  assert.equal(updated.level, "warn");
  assert.equal(updated.pillText, "AGY G:45/99%");
  assert.equal(updated.updatedAt, 6000);
  assert.deepEqual(updated.badges, ["PRO"]);
});

test("detectCompactedTail detects trailing CHECKPOINT, handles large logs and brain fallback, and ignores pre-turn checkpoints", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-compact-test-"));
  try {
    const cid = "b74b0870-65de-4b1e-90d8-7b5a966bda42";
    const logDir = path.join(tmpHome, ".gemini", "antigravity-cli", "brain", cid, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const transcriptFile = path.join(logDir, "transcript.jsonl");

    // 1. Ends in PLANNER_RESPONSE -> null
    fs.writeFileSync(
      transcriptFile,
      [
        JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE" }),
        JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 100 })
      ].join("\n") + "\n",
      "utf8"
    );
    assert.equal(detectCompactedTail(transcriptFile, cid, { homeDir: tmpHome }), null);

    // 2. Ends in CHECKPOINT (DONE) -> returns summaryTok and beforeTok
    fs.writeFileSync(
      transcriptFile,
      [
        JSON.stringify({ step_index: 1486, type: "PLANNER_RESPONSE", status: "DONE" }),
        JSON.stringify({ step_index: 1487, type: "USER_INPUT", status: "DONE" }),
        JSON.stringify({ step_index: 1488, type: "CHECKPOINT", status: "DONE", input_tokens: 328479, cache_read_tokens: 0, output_tokens: 3719 })
      ].join("\n") + "\n",
      "utf8"
    );
    assert.deepEqual(detectCompactedTail(transcriptFile, cid, { homeDir: tmpHome }), {
      summaryTok: 3719,
      beforeTok: 328479
    });

    // 3. CHECKPOINT followed by USER_INPUT (before next PLANNER_RESPONSE) -> still detected
    fs.appendFileSync(transcriptFile, JSON.stringify({ step_index: 1489, type: "USER_INPUT", status: "DONE" }) + "\n", "utf8");
    assert.deepEqual(detectCompactedTail(transcriptFile, cid, { homeDir: tmpHome }), {
      summaryTok: 3719,
      beforeTok: 328479
    });

    // 4. Fallback via cid when transcript_path is omitted or missing
    assert.deepEqual(detectCompactedTail("", cid, { homeDir: tmpHome }), {
      summaryTok: 3719,
      beforeTok: 328479
    });
    assert.deepEqual(detectCompactedTail(path.join(tmpHome, "missing.jsonl"), cid, { homeDir: tmpHome }), {
      summaryTok: 3719,
      beforeTok: 328479
    });

    // 5. CHECKPOINT followed by PLANNER_RESPONSE -> null
    fs.appendFileSync(transcriptFile, JSON.stringify({ step_index: 1490, type: "PLANNER_RESPONSE", status: "DONE" }) + "\n", "utf8");
    assert.equal(detectCompactedTail(transcriptFile, cid, { homeDir: tmpHome }), null);

    // 6. Large transcript (> 150 KB filler + trailing CHECKPOINT) -> tail-read skips partial line and detects CHECKPOINT
    const largeFile = path.join(tmpHome, "large-transcript.jsonl");
    const fillerLine = JSON.stringify({ type: "GENERIC", status: "DONE", content: "x".repeat(2000) });
    const chunks = [];
    for (let i = 0; i < 80; i++) chunks.push(fillerLine);
    chunks.push(JSON.stringify({ step_index: 200, type: "CHECKPOINT", status: "DONE", input_tokens: 200000, cache_read_tokens: 50000, output_tokens: 4120 }));
    fs.writeFileSync(largeFile, chunks.join("\n") + "\n", "utf8");
    assert.deepEqual(detectCompactedTail(largeFile, "", { homeDir: tmpHome }), {
      summaryTok: 4120,
      beforeTok: 250000
    });

    // 7. Missing / malformed file -> null without throwing
    const badFile = path.join(tmpHome, "bad.jsonl");
    fs.writeFileSync(badFile, "{not valid json\n", "utf8");
    assert.equal(detectCompactedTail(badFile, "", { homeDir: tmpHome }), null);
    assert.equal(detectCompactedTail(path.join(tmpHome, "nope.jsonl"), "", { homeDir: tmpHome }), null);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("extractContextLabel and parseAgyContextLabel handle post-compaction state cleanly", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-extract-compact-"));
  try {
    const transcriptFile = path.join(tmpHome, "transcript.jsonl");
    fs.writeFileSync(
      transcriptFile,
      [
        JSON.stringify({ step_index: 1486, type: "PLANNER_RESPONSE", status: "DONE" }),
        JSON.stringify({ step_index: 1488, type: "CHECKPOINT", status: "DONE", input_tokens: 328479, cache_read_tokens: 0, output_tokens: 3719 })
      ].join("\n") + "\n",
      "utf8"
    );

    const payload = {
      conversation_id: "b74b0870-65de-4b1e-90d8-7b5a966bda42",
      transcript_path: transcriptFile,
      plan_tier: "Pro",
      model: { id: "Orchestrator (Neon)", display_name: "Orchestrator (Neon)" },
      context_window: {
        total_input_tokens: 324855,
        total_output_tokens: 632164,
        context_window_size: 1048576,
        used_percentage: 31,
        current_usage: {
          input_tokens: 3862,
          output_tokens: 1272,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 302971
        }
      },
      exceeds_200k_tokens: true,
      quota: {
        "gemini-5h": { remaining_fraction: 0.9, reset_time: "2026-12-15T06:00:00Z" }
      }
    };

    const extracted = extractContextLabel(payload, { homeDir: tmpHome });
    assert.ok(extracted);
    assert.equal(extracted.compacted, true);
    assert.equal(extracted.summaryTok, 3719);
    assert.equal(extracted.pct, 0);
    assert.equal(extracted.used, 0);
    assert.equal(extracted.in, 0);
    assert.equal(extracted.cache, 0);
    assert.equal(extracted.cacheCreate, 0);
    assert.equal(extracted.out, 0);
    assert.equal(extracted.over200k, false);
    assert.equal(extracted.size, 1048576);
    assert.equal(extracted.totIn, 324855);
    assert.equal(extracted.totOut, 632164);
    assert.equal(extracted.model, "Orchestrator (Neon)");
    assert.equal(extracted.tier, "Pro");
    assert.deepEqual(extracted.q, { "gemini-5h": { f: 0.9, r: "2026-12-15T06:00:00Z" } });

    const stamped = stampQuotaTimestamp(extracted, null, 9000);
    const parsed = parseAgyContextLabel(JSON.stringify(stamped));
    assert.ok(parsed);
    assert.equal(parsed.compacted, true);
    assert.equal(parsed.summaryTok, 3719);
    assert.equal(parsed.pct, 0);
    assert.equal(parsed.pctRounded, 0);
    assert.equal(parsed.level, "good");
    assert.equal(parsed.over200k, false);
    assert.equal(parsed.pillText, "Ctx Compacted");
    assert.equal(parsed.tier, "Pro");
    assert.equal(parsed.qts, 9000);
    assert.deepEqual(parsed.q, { "gemini-5h": { disabled: false, fraction: 0.9, resetTime: "2026-12-15T06:00:00Z" } });
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("parseAutoCompactOverride, extractContextLabel, and parseAgyContextLabel handle AGY_CLI_AUTO_COMPACT_OVERRIDE ceiling", () => {
  assert.equal(parseAutoCompactOverride("60%", 1048576), 629146);
  assert.equal(parseAutoCompactOverride("800K", 1048576), 800000);
  assert.equal(parseAutoCompactOverride("0.5M", 1048576), 500000);
  assert.equal(parseAutoCompactOverride("600000", 1048576), 600000);
  assert.equal(parseAutoCompactOverride("", 1048576), null);
  assert.equal(parseAutoCompactOverride(undefined, 1048576), null);
  assert.equal(parseAutoCompactOverride("0%", 1048576), null);
  assert.equal(parseAutoCompactOverride("120%", 1048576), null);
  assert.equal(parseAutoCompactOverride("60%", 0), null);
  assert.equal(parseAutoCompactOverride("invalid", 1048576), null);

  const basePayload = {
    product: "antigravity",
    model: { display_name: "Orchestrator (Neon)" },
    context_window: {
      context_window_size: 1048576,
      used_percentage: 8.8,
      current_usage: { input_tokens: 3208, cache_read_input_tokens: 38405, output_tokens: 574 }
    }
  };

  const withCeiling = extractContextLabel(basePayload, {
    detectCompacted: false,
    env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: "60%" }
  });
  assert.equal(withCeiling.ceil, 629146);
  const parsedWithCeiling = parseAgyContextLabel(JSON.stringify(withCeiling));
  assert.equal(parsedWithCeiling.ceil, 629146);
  assert.equal(parsedWithCeiling.pillText, "Ctx 9% · 42k");

  const withoutCeiling = extractContextLabel(basePayload, {
    detectCompacted: false,
    env: {}
  });
  assert.equal(withoutCeiling.ceil, undefined);
  const parsedWithoutCeiling = parseAgyContextLabel(JSON.stringify(withoutCeiling));
  assert.equal(parsedWithoutCeiling.ceil, 0);
});

test("file-transfer presence check and status pill resolve safely and ignore stale shared state", async () => {
  assert.equal(
    await checkFileTransferInstalled("/home/demo/.config/herdr-app", async () => '{"place":"none"}'),
    true
  );
  assert.equal(
    await checkFileTransferInstalled("/home/demo/.config/herdr-app", async () => null),
    false
  );
  assert.equal(
    await checkFileTransferInstalled("/home/demo/.config/herdr-app", async () => {
      throw new Error("ENOENT");
    }),
    false
  );

  // Stale shared state ignored when mod.json is absent (Review Focus #5)
  assert.equal(
    resolveFileTransferPill(false, { installed: true, activeCount: 1, overallPct: 52 }),
    null
  );
  assert.deepEqual(resolveFileTransferPill(true, null), { text: "⇅", tone: "dim" });
  assert.deepEqual(
    resolveFileTransferPill(true, { activeCount: 1, overallPct: 52 }),
    { text: "⇅ 52%", tone: "working" }
  );
  assert.deepEqual(
    resolveFileTransferPill(true, { activeCount: 1, hasConflict: true, overallPct: 52 }),
    { text: "⇅ !", tone: "working" }
  );
  assert.deepEqual(
    resolveFileTransferPill(true, { activeCount: 0, hasError: true }),
    { text: "⇅ Err", tone: "blocked" }
  );

  assert.deepEqual(
    findActiveSpaceTransferTab(
      [
        { id: "s1", active: false, tabs: [{ id: "t1" }] },
        { id: "s2", active: true, tabs: [{ id: "t2" }, { id: "t3" }] }
      ],
      [
        { tab: "t1", mod: "file-transfer" },
        { tab: "t3", mod: "file-transfer" }
      ]
    ),
    { spaceId: "s2", tabId: "t3" }
  );
});

test("shouldRecheckFileTransferPresence throttles updates while allowing initial and forced timer rechecks", () => {
  assert.equal(shouldRecheckFileTransferPresence({ lastCheckedAt: 0, now: 1000 }), true);
  assert.equal(shouldRecheckFileTransferPresence({ lastCheckedAt: 1000, now: 3500, throttleMs: 5000 }), false);
  assert.equal(shouldRecheckFileTransferPresence({ lastCheckedAt: 1000, now: 6000, throttleMs: 5000 }), true);
  assert.equal(shouldRecheckFileTransferPresence({ lastCheckedAt: 1000, now: 1200, throttleMs: 5000, force: true }), true);
});
