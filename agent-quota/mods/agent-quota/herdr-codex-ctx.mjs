import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const MAX_TAIL_BYTES = 256 * 1024;

function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function readCodexContext(transcript, after = 0) {
  if (typeof transcript !== "string" || !path.isAbsolute(transcript)) return null;
  let fd;
  try {
    fd = fs.openSync(transcript, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    const start = Math.max(0, stat.size - MAX_TAIL_BYTES);
    const buffer = Buffer.alloc(stat.size - start);
    const length = fs.readSync(fd, buffer, 0, buffer.length, start);
    const tail = buffer.subarray(0, length);
    const first = start > 0 ? tail.indexOf(10) + 1 : 0;
    if (start > 0 && first === 0) return { size: stat.size, label: null };

    // Only use newline-terminated records. The last write can still be in progress.
    let end = tail.lastIndexOf(10);
    while (end >= first) {
      const begin = end > 0 ? tail.lastIndexOf(10, end - 1) + 1 : 0;
      if (begin < first || start + begin < after) break;
      const line = tail.toString("utf8", begin, end);
      end = begin - 1;
      if (!line.includes('"token_count"') && !line.includes('"compacted"')) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry?.type === "compacted") break;
      if (entry?.type !== "event_msg" || entry.payload?.type !== "token_count") continue;
      const info = entry.payload.info;
      const size = tokenCount(info?.model_context_window);
      const last = info?.last_token_usage;
      const used = tokenCount(last?.total_tokens);
      if (!size || used === null) continue;
      return {
        size: stat.size,
        label: {
          size,
          used,
          in: tokenCount(last.input_tokens),
          cache: tokenCount(last.cached_input_tokens),
          cacheCreate: tokenCount(last.cache_write_input_tokens),
          out: tokenCount(last.output_tokens),
          totIn: tokenCount(info.total_token_usage?.input_tokens),
          totOut: tokenCount(info.total_token_usage?.output_tokens)
        }
      };
    }
    return { size: stat.size, label: null };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function updateCodexContext(hook, previous) {
  const cid = hook?.session_id;
  if (typeof cid !== "string" || !cid || cid.length > 128 || hook.agent_id) return null;
  const event = hook.hook_event_name;
  const starting = event === "SessionStart";
  const sameSession = previous?.label?.cid === cid;
  if (!starting && previous && (!sameSession || previous.ended)) return null;
  if (event === "SessionEnd") return { label: { cid }, ended: true };
  if (!starting && event !== "PostCompact" && event !== "Stop" &&
      !(event === "PostModelRequest" && hook.status === "completed")) return null;
  if (starting && (hook.source === "clear" || hook.source === "startup")) return { label: { cid } };
  if (starting && hook.source === "compact" && sameSession) return null;

  const model = typeof hook.model === "string" ? hook.model.slice(0, 80) : "";
  const after = sameSession ? previous.after ?? 0 : 0;
  const sample = readCodexContext(hook.transcript_path, after);
  if (event === "PostCompact" || (starting && hook.source === "compact")) {
    const prior = sameSession ? previous.label : null;
    const { size, totIn, totOut } = sample?.label ?? prior ?? {};
    return {
      label: { cid, model, compacted: true, size, totIn, totOut },
      after: Math.max(after, sample?.size ?? 0)
    };
  }
  if (sample?.label) return { label: { cid, model, ...sample.label }, after };
  return starting && !sameSession ? { label: { cid } } : null;
}

function main() {
  const terminal = process.env.HC_TERMINAL_ID;
  if (!terminal) return;
  const hook = JSON.parse(fs.readFileSync(0, "utf8"));
  const key = createHash("sha256").update(terminal).digest("hex");
  const cache = path.join(os.tmpdir(), `herdr-codex-ctx-${key}.json`);
  let previous;
  try {
    previous = JSON.parse(fs.readFileSync(cache, "utf8"));
  } catch {
    // Start with no cached session when the file is missing or unreadable.
  }
  const next = updateCodexContext(hook, previous);
  if (!next) return;
  const encoded = JSON.stringify(next.label);
  if (encoded !== JSON.stringify(previous?.label) || hook.hook_event_name === "SessionStart") {
    const result = spawnSync("hc", ["label", terminal, `codex.ctx=${encoded}`], {
      windowsHide: true,
      timeout: 1500,
      stdio: "ignore"
    });
    if (result.status !== 0) return;
  }
  fs.writeFileSync(cache, JSON.stringify(next), { mode: 0o600 });
}

if (process.argv[1] && path.relative(fileURLToPath(import.meta.url), path.resolve(process.argv[1])) === "") {
  try {
    main();
  } catch {
    // Telemetry must not interrupt Codex.
  }
  process.stdout.write("{}\n");
}
