# File Transfer Mod (`file-transfer`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the standalone `file-transfer` Herdr GPUI mod (dual-pane Commander + Queue + local persistent SSH/`hc-exec` Node daemon) supporting `Local ↔ Remote`, `Remote ↔ Remote`, and `Local ↔ Local` binary/text/folder transfers, plus guarded Option A presence-checked hooks in `agent-quota` and `my-files`, verified end-to-end against real Herdr-configured hosts (`Local`, `remote-a`, `remote-b`).

**Architecture:** A zero-dependency local Node.js daemon (`transfer-daemon.mjs` + `daemon/` modules) listening on `127.0.0.1:<ephemeral>` with a 256-bit bearer token manages dual persistent `ssh -T` channels (`Control` + `Data`) per remote machine (Python 3 binary framing with POSIX `sh` fallback, plus 32 MiB chunked `hc exec` fallback for `--via`), streaming SHA-256 integrity verification, `.herdr-part` Pause/Resume, and disk-persisted queue state. The GPUI View (`mods/file-transfer/main.js`) renders three roles (`Overlay Window`, `Full Tab`, `Mini Progress Pill`) talking to the daemon via `fetch()`, while `agent-quota` and `my-files` check `readTextFile(\`${appHome()}/mods/file-transfer/mod.json\`)` before surfacing optional quick-launch triggers.

**Tech Stack:** GPUI (`gpui-kit`, `gpui-base`, `herdr`), ES Modules (JavaScript), zero-dependency Node.js (`node:http`, `node:crypto`, `node:fs`, `node:child_process`, `node:stream`, `node:test`), OpenSSH (`ssh -T`), Python 3 / POSIX `sh` remote framing agent, `hc` CLI.

**Spec:** `docs/superpowers/specs/2026-12-16-file-transfer-design.md`

---

## Global Constraints

- Zero external `npm` dependencies; pure ES modules testable via `node --test`.
- Per-mod directory sandbox: zero relative imports across sibling mods (`agent-quota`, `my-files`, `file-transfer`); cross-mod signals strictly via `shared("file-transfer.status")` and `shared("file-transfer.launch")`.
- Guard all `init()` side effects with `if (typeof checking === "function" && checking()) return;` so `herdr-app check` exits `0` without spawning processes.
- Pause background polling timers when `window()?.visible === false` and restart on `render()` when `visible` becomes `true`.
- Localhost HTTP daemon binds strictly to `127.0.0.1` on port `0`, authenticates every request with constant-time `Authorization: Bearer <64-hex-token>`, writes lockfile atomically to `${appHome()}/data/file-transfer-daemon.json` (`0o600` on POSIX), persists queue state to `${appHome()}/data/file-transfer-queue.json` (retaining all unfinished jobs + last `50` completed/cancelled jobs), and auto-shuts down after `300_000 ms` (5 min) idle with zero `running`/`scanning`/`queued`/`awaiting_conflict` jobs.
- Binary wire framing uses exact byte lengths (0% Base64 overhead), `262144` byte (`256 KB`) stream buffers, inline streaming SHA-256 verification on fresh transfers (`offset === 0`) before atomic `.herdr-part` rename, exact byte-length verification on resumed transfers (`offset > 0`), and `32 MiB` chunked `hc exec` slices for `via: true` machines.
- Directory listings cap at `5,000` entries (`truncated: true`); recursive `WALK` skips symlinks (`skippedSymlinks`); direct symlink selections dereference; folder collisions merge into destination with per-file Conflict Policy (`ask | overwrite | skip | rename`).
- Gallery packaging (`my-herdr-mods/AGENTS.md`): `file-transfer/` contains `RECIPE.md`, `preview.png`, `keys.json`, and `mods/file-transfer/` (no `layouts/` directory, no committed `*.d.ts` or `jsconfig.json`); SVGs referenced as `"mods/file-transfer/<name>.svg"`.

---

## Review Focus

1. **Binary framing split across arbitrary chunk boundaries** (1-byte chunks, `\0`, `\n`, JSON-like byte sequences inside binary payloads) must parse cleanly without corrupting framing or checksums → pinned in **Task 2** (`FramedChannel` chunk-boundary + checksum tests).
2. **Stale `.herdr-part` on fresh re-enqueue vs. explicit Resume + SHA-256 mismatch rollback** must reset `offset = 0` on new jobs and delete `.herdr-part` on checksum failure without touching the destination file → pinned in **Task 4**.
3. **Windows/WSL path edge cases** (Windows drive roots `D:\`, Unicode/spaces/quotes, `\\wsl.localhost\<distro>\...`, case-insensitive Windows self/descendant guard `D:\Wiki` vs `d:\wiki\sub`) must normalize and guard accurately → pinned in **Task 1** & **Task 3**.
4. **Multi-file batch `applyAll` conflict resolution & folder merge** must carry `applyAll` across all colliding files in an enqueued batch and preserve untouched destination files during folder merge → pinned in **Task 4**.
5. **Stale `shared("file-transfer.status")` after uninstalling `file-transfer` + `checking()` safety** must hide triggers in `agent-quota` and `my-files` whenever `mods/file-transfer/mod.json` is absent → pinned in **Task 7**.

---

## File Structure

- `file-transfer/mods/file-transfer/helpers.js` — Pure path normalization (Windows/POSIX/WSL), entry sorting/filtering, multi-selection math, conflict rename suffixing, formatting, tab detection, and CTA label helpers (zero `herdr`/`gpui-kit` imports).
- `file-transfer/mods/file-transfer/daemon-client.js` — Pure HTTP client wrapping the daemon's 11 REST endpoints with injectable `fetchImpl` and Bearer auth headers.
- `file-transfer/mods/file-transfer/helpers.test.js` — Node unit tests for `helpers.js` and `daemon-client.js`.
- `file-transfer/mods/file-transfer/daemon/framing.mjs` — Binary wire framing (`FramedChannel`), streaming SHA-256 + byte-counter transform, embedded `REMOTE_AGENT_PY`, and `buildRemoteBootstrapCommand()`.
- `file-transfer/mods/file-transfer/daemon/transports.mjs` — `TransportRegistry`, `LocalTransport`, `SshDualChannelTransport` (`Control` + `Data` persistent `ssh -T`), and `HcViaTransport` (`hc exec` 32 MiB chunked fallback).
- `file-transfer/mods/file-transfer/daemon/queue.mjs` — `TransferQueue` (serialized scheduler, all 4 transfer directions including `Remote A → RAM → Remote B` relay, folder merge, batch `applyAll` conflicts, `.herdr-part` Pause/Resume, Cancel, disk persistence & startup recovery).
- `file-transfer/mods/file-transfer/transfer-daemon.mjs` — CLI entrypoint (`--ensure` / `--serve`), `127.0.0.1` HTTP server with constant-time Bearer auth, and 5-minute idle auto-shutdown.
- `file-transfer/mods/file-transfer/daemon.test.js` — Unit & integration tests for `framing.mjs`, `transports.mjs`, `queue.mjs`, and `transfer-daemon.mjs`.
- `file-transfer/mods/file-transfer/mod.json` — Mod manifest (`place: "none"`, `focusable: true`, `overlay`, `palette`).
- `file-transfer/keys.json` — Optional `alt-shift-t` shortcut snippet (`mod.open file-transfer`).
- `file-transfer/mods/file-transfer/*.svg` — 1.75px-stroke Lucide-style icons (`transfer.svg`, `folder.svg`, `file.svg`, `upload.svg`, `download.svg`, `swap.svg`, `refresh.svg`, `home.svg`, `up.svg`, `search.svg`, `target.svg`).
- `file-transfer/mods/file-transfer/main.js` — Tri-role GPUI `View` (`Overlay Window`, `Full Tab`, `Mini Progress Pill`), daemon bootstrap, dual resizable panes, keyboard navigation, OS `on_drop`, and `shared()` sync.
- `agent-quota/mods/agent-quota/{helpers.js,main.js,helpers.test.js}` & `agent-quota/RECIPE.md` — Presence-checked `⇅` status bar pill.
- `my-files/mods/my-files/{helpers.js,main.js,helpers.test.js}` & `my-files/RECIPE.md` — Presence-checked `⇅` header handoff button.
- `file-transfer/mods/file-transfer/e2e-live.mjs` — Opt-in real-host E2E verification script (auto-discovers connected remotes from `hc machine ls --json` or `--remote-a`/`--remote-b`, auto-cleaning `/tmp` & `%TEMP%`).
- `file-transfer/RECIPE.md`, `file-transfer/preview.png`, `README.md` — Gallery docs and live screenshot.

---

### Task 1: Pure Path, Sorting, Selection, Formatting Helpers & Daemon HTTP Client

**Files:**
- Create: `file-transfer/mods/file-transfer/helpers.js`
- Create: `file-transfer/mods/file-transfer/daemon-client.js`
- Test: `file-transfer/mods/file-transfer/helpers.test.js`

**Interfaces:**
- Consumes: none (pure ES modules).
- Produces (`helpers.js`):
  - `isWindowsPath(p): boolean`
  - `joinEndpointPath(base, name, endpoint?): string`
  - `parentEndpointPath(p): string | null`
  - `basenameEndpointPath(p): string`
  - `splitBreadcrumbs(p): { label: string, path: string }[]`
  - `translateWslPath(posixPath, distro): string`
  - `isSelfOrDescendant(sourcePath, destDir, isWin): boolean`
  - `nextConflictName(filename, existingNamesSet): string`
  - `sortEntries(entries, sortBy, sortDir): FileEntry[]`
  - `filterEntries(entries, query, showHidden): FileEntry[]`
  - `computeSelection(entries, currentSet, anchorIndex, clickedIndex, modifiers): { selected: Set<string>, anchorIndex: number }`
  - `summarizeSelection(entries, selectedSet): { selectedCount: number, totalCount: number, selectedBytes: number, totalBytes: number }`
  - `formatBytes(bytes): string`, `formatSpeed(bps): string`, `formatElapsed(ms): string`, `formatShortDate(ms): string`
  - `resolveTransferActionLabel(sourceEndpoint, destEndpoint, count, side): string`
  - `findExistingTransferTab(spaceList, paneList): { spaceId: string, tabId: string } | null`
- Produces (`daemon-client.js`):
  - `createDaemonClient({ port, token, fetchImpl }): { health(), machines(refresh?), list(opts), mkdir(opts), rename(opts), remove(opts), queue(), enqueue(opts), queueAction(opts), resolveConflict(opts), shutdown(force?) }`

- [ ] **Step 1: Write failing tests in `file-transfer/mods/file-transfer/helpers.test.js`**

```js
import test from "node:test";
import assert from "node:assert/strict";
import {
  isWindowsPath,
  joinEndpointPath,
  parentEndpointPath,
  splitBreadcrumbs,
  translateWslPath,
  isSelfOrDescendant,
  nextConflictName,
  sortEntries,
  filterEntries,
  computeSelection,
  summarizeSelection,
  formatBytes,
  formatSpeed,
  resolveTransferActionLabel,
  findExistingTransferTab
} from "./helpers.js";
import { createDaemonClient } from "./daemon-client.js";

test("Windows, POSIX, and WSL path helpers handle drive roots and quotes", () => {
  assert.equal(isWindowsPath("D:\\Documents\\wiki"), true);
  assert.equal(isWindowsPath("\\\\wsl.localhost\\Ubuntu\\home\\user"), true);
  assert.equal(isWindowsPath("/home/user/wiki"), false);
  assert.equal(joinEndpointPath("D:\\", "wiki's (1)"), "D:\\wiki's (1)");
  assert.equal(joinEndpointPath("/home/user/", "wiki"), "/home/user/wiki");
  assert.equal(parentEndpointPath("D:\\Documents\\wiki"), "D:\\Documents");
  assert.equal(parentEndpointPath("D:\\"), null);
  assert.equal(parentEndpointPath("/home/user"), "/home");
  assert.equal(parentEndpointPath("/"), null);
  assert.equal(translateWslPath("/home/user/repo", "Ubuntu-24.04"), "\\\\wsl.localhost\\Ubuntu-24.04\\home\\user\\repo");
  assert.deepEqual(splitBreadcrumbs("D:\\Documents\\wiki"), [
    { label: "D:\\", path: "D:\\" },
    { label: "Documents", path: "D:\\Documents" },
    { label: "wiki", path: "D:\\Documents\\wiki" }
  ]);
});

test("isSelfOrDescendant blocks same-endpoint self and descendant copies case-insensitively on Windows", () => {
  assert.equal(isSelfOrDescendant("D:\\Wiki", "d:\\wiki\\sub", true), true);
  assert.equal(isSelfOrDescendant("D:\\Wiki", "D:\\Wiki2", true), false);
  assert.equal(isSelfOrDescendant("/home/a", "/home/a/b", false), true);
  assert.equal(isSelfOrDescendant("/home/a", "/home/ab", false), false);
});

test("nextConflictName generates unique name (N).ext suffixes", () => {
  const existing = new Set(["config.txt", "config (1).txt", "archive.tar.gz"]);
  assert.equal(nextConflictName("config.txt", existing), "config (2).txt");
  assert.equal(nextConflictName("Makefile", new Set(["Makefile"])), "Makefile (1)");
  assert.equal(nextConflictName("archive.tar.gz", existing), "archive.tar (1).gz");
});

test("sortEntries keeps directories first and filterEntries respects dotfiles and query", () => {
  const entries = [
    { name: "b.txt", dir: false, size: 200, mtime: 10 },
    { name: ".env", dir: false, size: 50, mtime: 30 },
    { name: "docs", dir: true, size: 0, mtime: 20 }
  ];
  const hiddenFiltered = filterEntries(entries, "", false);
  assert.deepEqual(hiddenFiltered.map(e => e.name), ["b.txt", "docs"]);
  const sorted = sortEntries(entries, "name", "asc");
  assert.deepEqual(sorted.map(e => e.name), ["docs", ".env", "b.txt"]);
  assert.deepEqual(filterEntries(sorted, "TXT", true).map(e => e.name), ["b.txt"]);
});

test("computeSelection supports click, ctrl toggle, and shift range, and summarizeSelection sums sizes", () => {
  const entries = [
    { name: "a.bin", dir: false, size: 1024 },
    { name: "dir", dir: true, size: 0 },
    { name: "b.bin", dir: false, size: 2048 }
  ];
  let state = computeSelection(entries, new Set(), null, 0, {});
  assert.deepEqual([...state.selected], ["a.bin"]);
  state = computeSelection(entries, state.selected, state.anchorIndex, 2, { shift: true });
  assert.deepEqual([...state.selected], ["a.bin", "dir", "b.bin"]);
  state = computeSelection(entries, state.selected, state.anchorIndex, 1, { control: true });
  assert.deepEqual([...state.selected], ["a.bin", "b.bin"]);
  assert.deepEqual(summarizeSelection(entries, state.selected), {
    selectedCount: 2,
    totalCount: 3,
    selectedBytes: 3072,
    totalBytes: 3072
  });
});

test("formatting, CTA label, and findExistingTransferTab behave per spec", () => {
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatSpeed(46766080), "44.6 MB/s");
  assert.equal(resolveTransferActionLabel("local", "remote-a", 3, "left"), "↑ Upload (3)");
  assert.equal(resolveTransferActionLabel("remote-a", "local", 2, "right"), "↓ Download (2)");
  assert.equal(resolveTransferActionLabel("remote-b", "remote-a", 4, "left"), "→ Send to remote-a (4)");
  const hit = findExistingTransferTab(
    [{ id: "s1", active: true, tabs: [{ id: "t1" }, { id: "t2" }] }],
    [{ tab: "t2", mod: "file-transfer" }]
  );
  assert.deepEqual(hit, { spaceId: "s1", tabId: "t2" });
});

test("createDaemonClient attaches bearer token and surfaces non-2xx errors", async () => {
  const calls = [];
  const client = createDaemonClient({
    port: 54321,
    token: "secret-tok",
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith("/fail")) {
        return { ok: false, status: 409, json: async () => ({ error: "Busy" }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
  });
  assert.deepEqual(await client.health(), { ok: true });
  assert.equal(calls[0].url, "http://127.0.0.1:54321/health");
  assert.equal(calls[0].init.headers.Authorization, "Bearer secret-tok");
  await assert.rejects(() => client.list({ endpoint: "local", path: "/fail" }).catch(e => { throw e; }));
  const errClient = createDaemonClient({
    port: 54321,
    token: "secret-tok",
    fetchImpl: async () => ({ ok: false, status: 409, json: async () => ({ error: "Busy" }) })
  });
  await assert.rejects(() => errClient.health(), /Busy/);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test .\file-transfer\mods\file-transfer\helpers.test.js`
Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `./helpers.js`.

- [ ] **Step 3: Implement `helpers.js` and `daemon-client.js`**

Implement all exported pure functions in `file-transfer/mods/file-transfer/helpers.js` and `createDaemonClient` in `file-transfer/mods/file-transfer/daemon-client.js` matching the signatures and behavior above.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test .\file-transfer\mods\file-transfer\helpers.test.js`
Expected: PASS (all tests green, 0 failures).

- [ ] **Step 5: Commit**

```powershell
git add file-transfer/mods/file-transfer/helpers.js file-transfer/mods/file-transfer/daemon-client.js file-transfer/mods/file-transfer/helpers.test.js
git commit -m "feat(file-transfer): add pure helpers and daemon HTTP client"
```

---

### Task 2: Wire Framing Protocol, Remote Python 3 / POSIX `sh` Agent & Streaming SHA-256

**Files:**
- Create: `file-transfer/mods/file-transfer/daemon/framing.mjs`
- Test: `file-transfer/mods/file-transfer/daemon.test.js`

**Interfaces:**
- Consumes: Node built-ins (`node:crypto`, `node:stream`, `node:events`).
- Produces (`daemon/framing.mjs`):
  - `CHUNK_SIZE = 262144` (`256 KB`)
  - `REMOTE_AGENT_PY: string` (Python 3 framing loop implementing `HOME`, `LIST`, `STAT`, `WALK`, `MKDIR`, `RENAME`, `DELETE`, `GET`, `PUT`)
  - `buildRemoteBootstrapCommand(): string` (`command -v python3 >/dev/null 2>&1 && exec python3 -u -c ... || exec sh -s`)
  - `createHashCounterTransform(onBytes): Transform & { digestHex(): string, totalBytes(): number }`
  - `class FramedChannel`:
    - `constructor(stdin, stdout, onClose?)`
    - `requestJson(payload): Promise<object>`
    - `streamGet(req, writableFactory): Promise<{ size: number, mtime: number, mode: number, sha256: string | null }>`
    - `streamPut(req, readable, { computeSha256 }): Promise<{ ok: true, sha256: string | null }>`
    - `abort(err): void`

**Wire Framing Rules (Spec §5.4):**
- Request header: single UTF-8 JSON line terminated by `\n`.
- `GET`: response header `{"ok":true,"size":N,"mtime":M,"mode":P}\n` → exact `N` raw bytes → if `offset === 0`, trailing JSON line `{"ok":true,"sha256":"..."}\n`.
- `PUT`: request header `{"op":"PUT","path":"...","partPath":"...","offset":O,"size":N,"mtime":M,"mode":P,"verifySha256":true|false}\n` → exact `N` raw bytes → if `verifySha256` (`offset === 0`), trailing JSON line `{"sha256":"<64-hex>"}\n` → remote verifies `destSha256 === expectedSha256` (or byte count when `offset > 0`), `fsync`, restores `mtime` & `mode`, `os.replace(partPath, path)`, and replies `{"ok":true,"sha256":"..."}\n`. On mismatch, remote unlinks `partPath` and replies `{"ok":false,"error":"SHA-256 mismatch"}`.

- [ ] **Step 1: Write failing framing tests in `file-transfer/mods/file-transfer/daemon.test.js`**

Write tests verifying Review Focus #1:
- `FramedChannel handles 1-byte chunk splits, embedded null bytes, newlines, and JSON-like text inside binary GET/PUT streams`: pipe arbitrary `Buffer` containing `0x00`, `0x0a`, and `{"ok":false}\n` chunks delivered 1–7 bytes at a time across a loopback `PassThrough` mock channel (and/or real `python3 -u -c REMOTE_AGENT_PY` when `python3` is available on PATH) and assert SHA-256 match and clean subsequent `requestJson` round-trip.
- `FramedChannel streamPut rejects and rolls back on SHA-256 mismatch`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test .\file-transfer\mods\file-transfer\daemon.test.js`
Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `./daemon/framing.mjs`.

- [ ] **Step 3: Implement `file-transfer/mods/file-transfer/daemon/framing.mjs`**

Implement `FramedChannel` with an internal byte-buffered state machine (`line` mode vs `exact-bytes` mode so arbitrary chunk boundaries never drop or over-consume trailer bytes), `createHashCounterTransform`, `REMOTE_AGENT_PY`, and POSIX `sh` fallback command builder.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test .\file-transfer\mods\file-transfer\daemon.test.js`
Expected: PASS (all framing & SHA-256 tests green).

- [ ] **Step 5: Commit**

```powershell
git add file-transfer/mods/file-transfer/daemon/framing.mjs file-transfer/mods/file-transfer/daemon.test.js
git commit -m "feat(file-transfer): add binary wire framing and streaming SHA-256"
```

---

### Task 3: Local FS, Persistent Dual-Channel SSH & `--via` `hc exec` Transports

**Files:**
- Create: `file-transfer/mods/file-transfer/daemon/transports.mjs`
- Modify: `file-transfer/mods/file-transfer/daemon.test.js`

**Interfaces:**
- Consumes: `CHUNK_SIZE`, `FramedChannel`, `buildRemoteBootstrapCommand`, `createHashCounterTransform` (Task 2); `isWindowsPath`, `joinEndpointPath`, `parentEndpointPath` (Task 1).
- Produces (`daemon/transports.mjs`):
  - `class LocalTransport`: `home()`, `list(path, showHidden)`, `stat(path)`, `walk(path)`, `mkdir(path)`, `rename(from, to)`, `remove(paths)`, `openReadStream(path, offset)`, `writeStreamAtomic({ path, partPath, offset, size, mtime, mode, expectedSha256, readable, onProgress })`
  - `class SshDualChannelTransport`: manages separate lazy `control` and `data` `ssh -T` child processes (`-o BatchMode=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3`), supports `recycleDataChannel()`, `close()`, plus same FS & stream methods.
  - `class HcViaTransport`: runs `hc exec --on <machine> -- ...` (argv arrays, zero shell interpolation) for metadata and `32 MiB` (`33_554_432` byte) slices for `GET`/`PUT`.
  - `class TransportRegistry`: `constructor({ spawnImpl, execFileImpl })`, `listMachines(refresh?)`, `get(endpoint)`, `recycleDataChannel(endpoint)`, `closeAll()`.

- [ ] **Step 1: Add failing transport tests to `file-transfer/mods/file-transfer/daemon.test.js`**

Add tests for:
- `LocalTransport`:
  - `list()` caps at `5000` entries with `truncated: true`, marks symlinks (`link: true, targetDir`), and survives dangling symlinks.
  - `walk()` skips symlinks (recording `skippedSymlinks >= 1`) while preserving empty directories, Unicode names, spaces, and quotes; direct `stat()` on a file symlink reports its dereferenced size.
  - `writeStreamAtomic()` writes `.herdr-part`, validates inline SHA-256 on `offset === 0`, sets `mtime`, renames atomically, and deletes `.herdr-part` without touching destination on SHA-256 mismatch.
- `SshDualChannelTransport`:
  - Using a mocked `spawnImpl`, verifies `list()`/`stat()` use the `Control` channel while `streamGet()`/`streamPut()` use the `Data` channel, and `recycleDataChannel()` kills only the `Data` process while keeping `Control` alive.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test .\file-transfer\mods\file-transfer\daemon.test.js`
Expected: FAIL with missing `./daemon/transports.mjs`.

- [ ] **Step 3: Implement `file-transfer/mods/file-transfer/daemon/transports.mjs`**

Implement `LocalTransport`, `SshDualChannelTransport` (with Windows `taskkill /PID <pid> /T /F` fallback on forced process termination), `HcViaTransport`, and `TransportRegistry`.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test .\file-transfer\mods\file-transfer\daemon.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add file-transfer/mods/file-transfer/daemon/transports.mjs file-transfer/mods/file-transfer/daemon.test.js
git commit -m "feat(file-transfer): add local, dual-channel SSH, and hc-via transports"
```

---

### Task 4: Queue Scheduler, Batch Conflict Resolution, Pause/Resume & Disk Persistence

**Files:**
- Create: `file-transfer/mods/file-transfer/daemon/queue.mjs`
- Modify: `file-transfer/mods/file-transfer/daemon.test.js`

**Interfaces:**
- Consumes: `TransportRegistry` (Task 3); `CHUNK_SIZE`, `createHashCounterTransform` (Task 2); `joinEndpointPath`, `basenameEndpointPath`, `nextConflictName`, `isSelfOrDescendant` (Task 1).
- Produces (`daemon/queue.mjs`):
  - `class TransferQueue`:
    - `constructor({ registry, queueFilePath, maxHistory = 50 })`
    - `async loadFromDisk(): Promise<void>` (reconciles `running` / `scanning` → `paused`, preserving `.herdr-part`)
    - `async flushToDisk(): Promise<void>` (atomic write + rename)
    - `enqueue(items, conflictPolicy): { jobIds: string[] }` (validates `isSelfOrDescendant`; assigns shared `batchId` so `applyAll` spans all jobs in the batch; new jobs always start at `offset = 0`)
    - `async action(actionName, jobId?): Promise<void>` (`pause`, `resume`, `cancel`, `retry`, `move-up`, `move-down`, `pause-all`, `resume-all`, `cancel-active`, `clear-done`)
    - `async resolveConflict(jobId, resolution, applyAll): Promise<void>`
    - `snapshot(): { jobs, summary, eventSeq, recentEvents }`
    - `hasPendingWork(): boolean` (true while any job is `running | scanning | queued | awaiting_conflict`)

- [ ] **Step 1: Add failing queue tests to `file-transfer/mods/file-transfer/daemon.test.js`**

Add tests pinning Review Focus #2 and #4 plus core queue mechanics:
- Binary round-trip (`Local → Local`, `> 2 MiB` random bytes with `\x00` & `\n`) verifying SHA-256 parity.
- **Review Focus #2a (`fresh enqueue ignores stale .herdr-part`):** pre-create a corrupt `.herdr-part` at destination, enqueue a brand-new job, assert destination equals exact SHA-256 of source (`offset = 0` fresh start).
- **Review Focus #2b (`Pause/Resume` & `Cancel`):** pause mid-transfer (`stream` throttled/controlled), verify `.herdr-part` exists and destination does not, resume and verify SHA-256 parity + `.herdr-part` deleted; cancel mid-transfer and verify `.herdr-part` deleted.
- **Disk persistence recovery:** flush a `running` job to `file-transfer-queue.json`, instantiate a new `TransferQueue`, call `loadFromDisk()`, assert status recovered as `paused` and resumes cleanly, and verify completed history caps at `50`.
- **Review Focus #4 (`Multi-file batch applyAll + folder merge`):** enqueue 3 colliding files in one batch with `conflictPolicy: "ask"`, resolve the 1st with `{ resolution: "overwrite", applyAll: true }`, verify the remaining 2 overwrite without re-pausing; enqueue a folder into an existing destination folder with untouched `keep-me.txt` and colliding `clash.txt`, verify `keep-me.txt` stays intact and `clash.txt` follows policy.
- **RAM relay (`Remote A → Remote B`):** using two mocked remote transports on `TransportRegistry`, transfer a binary file and assert `0` local temp files created and exact SHA-256 parity delivered to B.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test .\file-transfer\mods\file-transfer\daemon.test.js`
Expected: FAIL with missing `./daemon/queue.mjs`.

- [ ] **Step 3: Implement `file-transfer/mods/file-transfer/daemon/queue.mjs`**

Implement `TransferQueue` with serialized single-job loop, all 4 endpoint-pair streaming pipelines (`Local→Remote`, `Remote→Local`, `Remote→Remote` RAM `PassThrough`, `Local→Local`), EWMA `speedBps`, folder `WALK` + merge, batch `applyAll` map, `.herdr-part` Pause/Resume, Cancel cleanup, and throttled atomic disk persistence.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test .\file-transfer\mods\file-transfer\daemon.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add file-transfer/mods/file-transfer/daemon/queue.mjs file-transfer/mods/file-transfer/daemon.test.js
git commit -m "feat(file-transfer): add transfer queue, conflicts, resume, and persistence"
```

---

### Task 5: Localhost Transfer Daemon CLI (`--ensure` / `--serve`), HTTP API & Idle Shutdown

**Files:**
- Create: `file-transfer/mods/file-transfer/transfer-daemon.mjs`
- Modify: `file-transfer/mods/file-transfer/daemon.test.js`

**Interfaces:**
- Consumes: `TransportRegistry` (Task 3), `TransferQueue` (Task 4).
- Produces (`transfer-daemon.mjs`):
  - `DAEMON_VERSION = "1.0.0"`
  - `startDaemonServer({ lockfilePath, queueFilePath, idleTimeoutMs, registry, queue }): Promise<{ server, lockInfo, close }>`
  - CLI modes:
    - `node transfer-daemon.mjs --ensure <lockfilePath>` → probes `/health` with `500 ms` timeout; if alive & matching version prints JSON & exits `0`; else spawns detached `--serve` (`windowsHide: true`, `unref()`), polls `/health` up to `4,000 ms`, prints JSON & exits `0`.
    - `node transfer-daemon.mjs --serve <lockfilePath>` → binds `127.0.0.1:0`, enforces `Authorization: Bearer <token>` via `crypto.timingSafeEqual`, exposes all 11 routes in Spec §5.3 (`GET /health`, `GET /machines`, `POST /fs/list|mkdir|rename|delete`, `GET /queue`, `POST /queue/enqueue|action|conflict`, `POST /shutdown`), runs 5-min (`300_000 ms`) idle watchdog checking `!queue.hasPendingWork()`, and cleans up lockfile only when `pid` & `token` match.

- [ ] **Step 1: Add failing daemon HTTP + `--ensure` integration tests to `file-transfer/mods/file-transfer/daemon.test.js`**

Add tests verifying:
- `GET /health` without Bearer token returns `401`; with valid token returns `200 { ok: true, version: "1.0.0" }`.
- Full HTTP round-trip via `createDaemonClient`: `list` → `mkdir` → `enqueue` → poll `queue()` until `completed` → `rename` → `remove` → `shutdown`.
- `POST /shutdown` without `force: true` returns `409` while `hasPendingWork()` is true.
- Idle timer (`idleTimeoutMs: 150` in test) shuts down server and removes lockfile only when `pid`/`token` still match.
- Spawning `node transfer-daemon.mjs --ensure <tempLockfile>` starts a detached server, prints `{ pid, port, token, version }`, and a second `--ensure` reuses the exact same `pid` and `port`, then `client.shutdown(true)` exits cleanly.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test .\file-transfer\mods\file-transfer\daemon.test.js`
Expected: FAIL with missing `./transfer-daemon.mjs`.

- [ ] **Step 3: Implement `file-transfer/mods/file-transfer/transfer-daemon.mjs`**

Implement `startDaemonServer`, HTTP router, Bearer auth middleware, `--ensure` launcher, `--serve` entrypoint, signal handlers, and idle shutdown watchdog.

- [ ] **Step 4: Run all `file-transfer` Node tests**

Run: `node --test .\file-transfer\mods\file-transfer\helpers.test.js .\file-transfer\mods\file-transfer\daemon.test.js`
Expected: PASS (all unit and HTTP daemon tests green).

- [ ] **Step 5: Commit**

```powershell
git add file-transfer/mods/file-transfer/transfer-daemon.mjs file-transfer/mods/file-transfer/daemon.test.js
git commit -m "feat(file-transfer): add localhost HTTP daemon with --ensure lifecycle"
```

---

### Task 6: `file-transfer` GPUI Mod UI, Manifest, Icons & Shortcuts

**Files:**
- Create: `file-transfer/mods/file-transfer/mod.json`
- Create: `file-transfer/keys.json`
- Create: `file-transfer/mods/file-transfer/*.svg` (`transfer.svg`, `folder.svg`, `file.svg`, `upload.svg`, `download.svg`, `swap.svg`, `refresh.svg`, `home.svg`, `up.svg`, `search.svg`, `target.svg`)
- Create: `file-transfer/mods/file-transfer/main.js`

**Interfaces:**
- Consumes: `helpers.js` & `daemon-client.js` (Task 1), `transfer-daemon.mjs` (Task 5), Herdr APIs (`spaces`, `panes`, `focused`, `theme`, `settings`, `window`, `exec`, `appHome`, `checking`, `shared`, `setShared`, `openOverlay`, `closeOverlay`, `notify`, `run`, `props`), GPUI builders (`View`, `div`, `svg`, `h_flex`, `v_flex`, `h_resizable`, `v_resizable`, `resizable_panel`, `Popup`, `Input`, `InputState`, `Checkbox`).
- Produces:
  - `mod.json` (`place: "none"`, `focusable: true`, `overlay: { kind: "window", key: "file-transfer", width: 0.86, height: 0.84 }`, `palette` Window & Tab entries).
  - `keys.json` (`global` binding `"alt-shift-t": "mod.open {\"name\":\"file-transfer\"}"`).
  - Tri-role `FileTransfer` View (`main.js`):
    1. `mode === "mini"`: 256×36 compact pill (`⇅ 52% · 44.6 MB/s` / `⚠ Conflict`), click restores Overlay Window, `[✕]` dismisses, auto-closes when idle.
    2. `Boolean(props().overlay)`: Draggable Overlay Window (`38px` top bar, `[↗ Tab]` switches to Tab & closes Overlay, `[✕]` closes or spawns Mini Pill if active).
    3. Full Tab (`mode === "tab"`): Docked in tab pane (`[↙ Window]` opens Overlay Window & closes Tab).
  - Single-instance Tab check in `init()` (`findExistingTransferTab(spaces(), panes())`) so opening Overlay Window when the active space already has a `file-transfer` Tab focuses that Tab and closes the duplicate Overlay.
  - Dual panes with Endpoint Selector `Popup` (Local + `hc machine ls` + `+ Add machine…`), `[⌖ Space]` (with `translateWslPath` when `window()?.platform === "windows"` & `settings().wsl`), Windows drive `Popup`, editable path `Input`, `[⌕]` filter `Input`, `[.*]` hidden toggle, contextual CTA button, inline `New Folder` / `Rename` / `Delete permanently` confirmation, sortable columns, multi-select, OS `.on_drop()` upload, collapsible `v_resizable` Queue panel with inline Conflict `Ask` banner (`Overwrite`, `Skip`, `Keep Both`, `Apply to all remaining`), keyboard shortcuts (`Tab`, `F5`, `F2`, `Delete`, `Backspace`, `Ctrl/Cmd+A`, `Ctrl/Cmd+F`, `Ctrl/Cmd+R`, `Escape`), visibility-aware polling (`350ms` active / `2000ms` idle, paused when `window()?.visible === false`), `shared("file-transfer.status")` publish, and `shared("file-transfer.launch")` consumption.

- [ ] **Step 1: Create `mod.json`, `keys.json`, and the 11 SVG icons**

Author `file-transfer/mods/file-transfer/mod.json`, `file-transfer/keys.json`, and crisp `24×24` `stroke="currentColor"` `stroke-width="1.75"` SVG icons matching `my-files` style.

- [ ] **Step 2: Write `file-transfer/mods/file-transfer/main.js`**

Implement the `FileTransfer` View with `checking()` guard in `init()`, clean `InputState.release()` in `close()`, `renderMini()`, `renderWorkspace()` (Top Bar, Dual Resizable Panes, Collapsible Resizable Queue, Status Strip), and `shared()` status/launch synchronization.

- [ ] **Step 3: Validate with `herdr-app check` and re-run Node tests**

Run:
```powershell
herdr-app check .\file-transfer\mods\file-transfer
Remove-Item -Force .\file-transfer\mods\file-transfer\gpui-kit.d.ts, .\file-transfer\mods\file-transfer\jsconfig.json -ErrorAction SilentlyContinue
node --test .\file-transfer\mods\file-transfer\helpers.test.js .\file-transfer\mods\file-transfer\daemon.test.js
```
Expected: `herdr-app check` exits `0` with zero errors (and spawns no daemon); `node --test` passes all tests.

- [ ] **Step 4: Commit**

```powershell
git add file-transfer/
git commit -m "feat(file-transfer): add GPUI dual-pane UI, manifest, icons, and shortcuts"
```

---

### Task 7: Guarded Option A Soft-Integration Hooks in `agent-quota` and `my-files`

**Files:**
- Modify: `agent-quota/mods/agent-quota/helpers.js`
- Modify: `agent-quota/mods/agent-quota/main.js`
- Modify: `agent-quota/mods/agent-quota/helpers.test.js`
- Modify: `agent-quota/RECIPE.md`
- Modify: `my-files/mods/my-files/helpers.js`
- Modify: `my-files/mods/my-files/main.js`
- Modify: `my-files/mods/my-files/helpers.test.js`
- Modify: `my-files/RECIPE.md`

**Interfaces:**
- Consumes: `shared("file-transfer.status")`, `shared("file-transfer.launch")`, `readTextFile`, `appHome`, `checking`, `spaces`, `panes`, `run`, `openOverlay`.
- Produces (`agent-quota/helpers.js`):
  - `checkFileTransferInstalled(appHomePath, readTextFileFn): Promise<boolean>`
  - `resolveFileTransferPill(installed, status): { text: string, tone: "dim" | "working" | "blocked" } | null`
  - `findActiveSpaceTransferTab(spaceList, paneList): { spaceId: string, tabId: string } | null`
- Produces (`my-files/helpers.js`):
  - `checkFileTransferInstalled(appHomePath, readTextFileFn): Promise<boolean>`
  - `buildTransferLaunchPayload(location, nowMs?): { side: "left" | "right", endpoint: string, path: string, ts: number } | null`
  - `findActiveSpaceTransferTab(spaceList, paneList): { spaceId: string, tabId: string } | null`

- [ ] **Step 1: Write failing unit tests in `agent-quota/mods/agent-quota/helpers.test.js` and `my-files/mods/my-files/helpers.test.js`**

Add tests pinning Review Focus #5:
- In `agent-quota/helpers.test.js`:
  - `resolveFileTransferPill(false, { installed: true, activeCount: 1, overallPct: 52 })` returns `null` (stale `shared` state ignored when `mod.json` is absent).
  - `resolveFileTransferPill(true, null)` → `{ text: "⇅", tone: "dim" }`; active → `{ text: "⇅ 52%", tone: "working" }`; conflict → `{ text: "⇅ !", tone: "working" }`; error → `{ text: "⇅ Err", tone: "blocked" }`.
  - `checkFileTransferInstalled` returns `true` when `readTextFileFn` returns JSON and `false` when it returns `null` or throws.
- In `my-files/helpers.test.js`:
  - `checkFileTransferInstalled` returns `false` when `mod.json` is `null` or throws, `true` when present.
  - `buildTransferLaunchPayload({ cwd: "D:\\repo", on: null }, 1000)` → `{ side: "left", endpoint: "local", path: "D:\\repo", ts: 1000 }`.
  - `buildTransferLaunchPayload({ cwd: "/home/user/repo", on: "remote-a" }, 1000)` → `{ side: "right", endpoint: "remote-a", path: "/home/user/repo", ts: 1000 }`.
  - `findActiveSpaceTransferTab` matches only tabs belonging to `active === true` space.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test .\agent-quota\mods\agent-quota\helpers.test.js .\my-files\mods\my-files\helpers.test.js`
Expected: FAIL with missing exported helpers.

- [ ] **Step 3: Implement helpers and guarded UI hooks in `agent-quota` and `my-files`, and update both `RECIPE.md`s**

- In both `main.js`: run `checkFileTransferInstalled(appHome(), readTextFile)` in `init()` (guarded by `checking()`), and re-verify lazily whenever `shared("file-transfer.status")?.updatedAt` changes; render the `20px` status pill (`agent-quota`) / `22×22px` `⇅` header button (`my-files`) only while `this.hasFileTransfer === true`; on click, focus existing active-space `file-transfer` Tab (`tab.select`) if present, else `openOverlay({ mod: "file-transfer", kind: "window", key: "file-transfer", width: 0.86, height: 0.84 })`.
- Update `agent-quota/RECIPE.md` and `my-files/RECIPE.md` to document the presence-checked optional `file-transfer` trigger.

- [ ] **Step 4: Run tests and `herdr-app check` on both mods**

Run:
```powershell
node --test .\agent-quota\mods\agent-quota\helpers.test.js .\my-files\mods\my-files\helpers.test.js
herdr-app check .\agent-quota\mods\agent-quota
herdr-app check .\my-files\mods\my-files
Remove-Item -Force .\agent-quota\mods\agent-quota\gpui-kit.d.ts, .\agent-quota\mods\agent-quota\jsconfig.json, .\my-files\mods\my-files\gpui-kit.d.ts, .\my-files\mods\my-files\jsconfig.json -ErrorAction SilentlyContinue
```
Expected: All unit tests PASS and both `herdr-app check` runs exit `0`.

- [ ] **Step 5: Commit**

```powershell
git add agent-quota/ my-files/
git commit -m "feat(agent-quota,my-files): add presence-checked file-transfer launch hooks"
```

---

### Task 8: Live Real-Host E2E Verification, Live Herdr UI Audit, Gallery Docs & `preview.png`

**Files:**
- Create: `file-transfer/mods/file-transfer/e2e-live.mjs`
- Create: `file-transfer/RECIPE.md`
- Create: `file-transfer/preview.png`
- Modify: `README.md`

- [ ] **Step 1: Write `file-transfer/mods/file-transfer/e2e-live.mjs`**

Create a standalone Node verification script (using `startDaemonServer` / `createDaemonClient`) that dynamically discovers connected non-temporary machines via `hc machine ls --json` (picking the first two as `remoteA` and `remoteB`, with `--remote-a` / `--remote-b` CLI flags or `HERDR_E2E_REMOTE_A` / `HERDR_E2E_REMOTE_B` env overrides; fails fast if `< 1` connected remote exists, and requires `2+` remotes for Scenario 3 unless `--single-remote` is passed). Uses isolated `%TEMP%\herdr-ft-e2e-<id>` and `/tmp/herdr-ft-e2e-<id>` directories and executes all 6 real-host scenarios from Spec §9.3 in a `try / finally` block that always deletes temp directories on `Local`, `remoteA`, and `remoteB`:
1. `Local → remoteA`: ~10 MB random binary file + nested folder (Unicode `tiếng-việt.bin`, spaces `my file (1).bin`, quotes `it's.txt`, empty folder) → SHA-256 parity + tree match.
2. `remoteA → Local`: ~10 MB random binary file + nested folder → SHA-256 parity + tree match.
3. `remoteA ↔ remoteB` (both directions): ~10 MB random binary file + nested folder → SHA-256 parity + verify zero temp files created in `%TEMP%`.
4. Real-machine `Pause / Resume`: enqueue ~10 MB transfer, pause mid-stream, assert `.herdr-part` exists on destination & target absent, resume, assert final SHA-256 parity & `.herdr-part` deleted.
5. Real-machine `Cancel`: enqueue ~10 MB transfer, cancel mid-stream, assert `.herdr-part` deleted & destination untouched.
6. Real-machine `Conflicts & Folder Merge`: verify `overwrite`, `skip`, `rename` (`file (1).ext`), `ask` (`POST /queue/conflict` with `applyAll: true`), and folder merge preserving pre-existing non-colliding file.

- [ ] **Step 2: Run the live E2E verification against real hosts**

Run: `node .\file-transfer\mods\file-transfer\e2e-live.mjs`
Expected: Exit `0`, all 6 scenarios log `PASS` against the discovered Herdr remotes, and all temp directories on `Local`, `remoteA`, and `remoteB` are cleaned up.

- [ ] **Step 3: Sync mods into live Herdr, test UI interactions & capture `preview.png`**

Run:
```powershell
New-Item -ItemType Directory -Force "$HOME\.config\herdr-app\mods\file-transfer" | Out-Null
Copy-Item -Recurse -Force ".\file-transfer\mods\file-transfer\*" "$HOME\.config\herdr-app\mods\file-transfer\"
Copy-Item -Recurse -Force ".\agent-quota\mods\agent-quota\*" "$HOME\.config\herdr-app\mods\agent-quota\"
Copy-Item -Recurse -Force ".\my-files\mods\my-files\*" "$HOME\.config\herdr-app\mods\my-files\"
Remove-Item -Force "$HOME\.config\herdr-app\mods\file-transfer\gpui-kit.d.ts", "$HOME\.config\herdr-app\mods\file-transfer\jsconfig.json" -ErrorAction SilentlyContinue
herdr-app status
herdr-app do mod.open '{"name":"file-transfer"}'
Start-Sleep -Seconds 2
herdr-app shot .\file-transfer\preview.png
```
Verify `herdr-app status` reports `"errors": []`, inspect `file-transfer/preview.png` via `read_file` to verify layout, dual panes, Queue, and theme alignment, and verify live interactions (`[↗ Tab]` / `[↙ Window]`, existing-Tab deduplication, Mini Pill, `agent-quota` pill, `my-files` `⇅` button, standalone presence hiding when `file-transfer` is absent).

- [ ] **Step 4: Write `file-transfer/RECIPE.md` and update root `README.md`**

- Write `file-transfer/RECIPE.md` following the exact 6-section order in `my-herdr-mods/AGENTS.md` (`# File Transfer`, `## What you see`, `## How it behaves`, `## Built from`, `## Watch out` including full external command disclosure for `node`/`ssh`/`hc`, `## Done when`).
- Update root `README.md` mod table and test command line to include `file-transfer`.

- [ ] **Step 5: Final clean-tree & full verification check, then commit**

Run:
```powershell
node --test .\file-transfer\mods\file-transfer\helpers.test.js .\file-transfer\mods\file-transfer\daemon.test.js .\agent-quota\mods\agent-quota\helpers.test.js .\my-files\mods\my-files\helpers.test.js
herdr-app check .\file-transfer\mods\file-transfer
herdr-app check .\agent-quota\mods\agent-quota
herdr-app check .\my-files\mods\my-files
Remove-Item -Force .\file-transfer\mods\file-transfer\gpui-kit.d.ts, .\file-transfer\mods\file-transfer\jsconfig.json, .\agent-quota\mods\agent-quota\gpui-kit.d.ts, .\agent-quota\mods\agent-quota\jsconfig.json, .\my-files\mods\my-files\gpui-kit.d.ts, .\my-files\mods\my-files\jsconfig.json -ErrorAction SilentlyContinue
git status --short
```
Expected: All tests PASS, all 3 `herdr-app check` commands exit `0`, zero generated `.d.ts`/`jsconfig.json` files remain, then commit:
```powershell
git add file-transfer/ README.md
git commit -m "docs(file-transfer): add RECIPE, preview, live E2E script, and README entry"
```

---

## Self-Review Checklist (Completed)

- **Spec coverage:** Every section of `docs/superpowers/specs/2026-12-16-file-transfer-design.md` (Tasks 1–8) is mapped: dual-channel `ssh -T` + `--via` `hc exec`, inline SHA-256 + `.herdr-part` Pause/Resume, folder merge & batch `applyAll`, WSL `[⌖ Space]`, tri-role Window/Tab/Mini Pill + single-instance tab focus, Option A presence-checked hooks in `agent-quota` & `my-files`, and 6-scenario real-host E2E verification.
- **Type & signature consistency:** All helper and module interfaces (`createDaemonClient`, `FramedChannel`, `TransportRegistry`, `TransferQueue`, `checkFileTransferInstalled`, `findExistingTransferTab` / `findActiveSpaceTransferTab`) match consistently across `Interfaces` blocks and test assertions.
- **Review Focus coverage:** All 5 failure modes are explicitly pinned to concrete failing-first tests in Tasks 1, 2, 3, 4, and 7.
