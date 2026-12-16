# File Transfer Mod (`file-transfer`) — Design Specification

- **Date:** 2026-12-16
- **Status:** Ready for Approval
- **Target Repository:** `my-herdr-mods` (Herdr community mod package)
- **Mod Name:** `file-transfer`

---

## 1. Intent & Why

Herdr users work seamlessly across local workspaces and remote machines (`hc machine ls`), including Linux/macOS servers over SSH and `--via` sandbox/container hosts. Today, moving arbitrary binary files (artifacts, datasets, models, archives, images) or whole directories between local and remote machines—or directly between two remote Herdr machines—requires dropping down to ad-hoc `scp`/`sftp` commands in a terminal, without visual dual-pane browsing, live progress, pause/resume, or queue management.

`file-transfer` brings a streamlined, WinSCP-inspired **dual-pane file browser + live transfer queue** natively into Herdr's GPU UI (`gpui-kit` / `gpui-base`):
- **Streamlined UX:** Cuts WinSCP's legacy multi-row menus and toolbars down to a modern, compact 2-tier header + dual panes + collapsible Queue panel using Herdr's native theme tokens.
- **Any-to-any 2-way transfers:** Supports `Local ↔ Remote`, `Remote A ↔ Remote B` (streamed through local daemon RAM with zero local temp disk), and `Local ↔ Local`, for both arbitrary binary/text files of unlimited size and recursive directories.
- **100% Standalone + Non-invasive Optional Integration:** Works on any Herdr layout without requiring `agent-quota` or `my-files`. When those mods are installed, lightweight `shared()` signals enable optional, non-breaking quick-launch integration while leaving `agent-quota` and `my-files` 100% intact.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
1. **Arbitrary Binary & Text Transfer (No Size/Timeout Caps):** Stream files of any size (KB to multi-GB) and recursive folder trees in both directions without Herdr's 8 MiB `exec()` output cap or 600-second timeout.
2. **Any Endpoint Pair (`Local ↔ Remote`, `Remote A ↔ Remote B`, `Local ↔ Local`):** Each pane independently selects `Local` or any connected Herdr machine from `hc machine ls --json` (excluding `temporary: true`), supporting both standard SSH machines (`via: false`) and `--via` machines (`via: true`).
3. **Hybrid Presentation (Overlay Window + Full Tab + Mini Pill):**
   - Opens by default as a draggable Overlay Window (`kind: "window"`, `key: "file-transfer"`, `86% × 84%`, remembering position) so terminals remain accessible underneath.
   - 1-click `[↗ Tab]` / `[↙ Window]` toggle switches between Overlay Window and a dedicated full-size Herdr Tab (`tab.new { mod: "file-transfer", props: { mode: "tab" } }`), sharing live pane paths and transfer queue state.
   - Closing the Overlay Window while jobs are active spawns a compact floating Mini Progress Pill (`mode: "mini"`) so transfers stay visible and controllable without needing `agent-quota`.
4. **Live Queue Engine:**
   - Displays Direction, Source, Destination, Transferred, Elapsed Time, Speed, and Progress (`%` + native bar) plus an indented active child-file sub-row for folder transfers.
   - Supports Pause/Resume (true byte-offset `.herdr-part` continuation), Cancel (deletes `.herdr-part`), Retry, Reorder (`↑`/`↓`), Pause All / Resume All / Clear Done, and inline Conflict Resolution (`Ask | Overwrite | Skip | Rename`).
5. **Streamlined Pane Operations:**
   - Column sorting (`Name | Size | Modified`), inline filter (`Ctrl+F`), hidden-file toggle (`.*`), Windows drive switcher (`C:▾`), `[⌖ Space]` button to jump to the active Herdr space's endpoint & `cwd`, multi-select (`Click`, `Ctrl/Cmd+Click`, `Shift+Click`, `Ctrl/Cmd+A`), OS drag-and-drop upload (`on_drop`), `New Folder`, inline `Rename` (`F2`), `Delete` with inline confirmation (`Delete`), and `Copy Path`.
6. **Standalone Core + Guarded Soft-Integration (`agent-quota` & `my-files`):**
   - `file-transfer` has zero dependency on `agent-quota` or `my-files` and works standalone on any layout.
   - `agent-quota` and `my-files` receive lightweight, non-invasive integration hooks gated on actual installation presence (`mods/file-transfer/mod.json`).

### Non-Goals (v1)
- 2-way directory synchronization / recursive tree diff (`Synchronize`).
- Recursive remote file search (`Find Files`).
- Built-in file viewer/editor (users continue using `my-files` or terminal editors).
- POSIX `chmod` / `chown` / ACL properties editor.
- Custom SSH credential prompts or key management UI (relies on Herdr's configured SSH / `hc machine` setup).

### Anti-Goals
- Never break, replace, or regress existing `agent-quota` or `my-files` behavior or layouts; their optional `file-transfer` triggers must remain completely hidden whenever `file-transfer` is not installed.
- Never leave orphaned `ssh` or `node` background processes, or partial/corrupted files at destination paths on cancel or network drop.
- Never block directory browsing behind an active multi-GB transfer.
- Never introduce external `npm` dependencies (zero-dependency Node.js + pure ES modules testable with `node --test`).

---

## 3. Constraints (Herdr & Platform)

1. **Per-Mod Directory Sandbox:** Herdr forbids relative imports across sibling mods (`../agent-quota/...` fails at runtime). All cross-mod coordination MUST use `shared()` / `setShared()`, `openOverlay()`, and `run()`.
2. **GPUI `fs/promises` Write Restriction:** Mod-context `fs/promises` can only write under `~/.config/herdr-app` (`appHome()`). Writing downloaded files to arbitrary local directories (`D:\...`, `~/Projects/...`) MUST happen inside the local Node.js daemon.
3. **Herdr `exec()` Limits:** `exec()` buffers stdout up to 8 MiB, caps timeout at `600_000 ms` (10 min), and does not stream incremental progress. All actual file transfers and directory operations MUST run in a detached local Node.js daemon queried over localhost HTTP via `fetch()`.
4. **Windows OpenSSH Multiplexing:** Windows OpenSSH (`C:\Windows\System32\OpenSSH\ssh.exe`) does not support `ControlMaster`. Spawning a new `ssh` process per file would add ~200–500 ms handshake overhead per small file. The daemon MUST maintain persistent `ssh -T` sessions per active remote machine.
5. **GPUI Runtime Rules (`herdr.d.ts`, `gpui-kit.d.ts`, `AGENTS.md`):**
   - No DOM, HTML, CSS, `setTimeout`, or Node stdlib inside `main.js` (only `gpui-kit`, `gpui-base`, `herdr`, and browser-like globals such as `fetch`, `localStorage`).
   - Guard `init()` side effects with `if (typeof checking === "function" && checking()) return;` so `herdr-app check` passes cleanly without spawning the daemon.
   - Pause background polling timers when `window()?.visible === false` and resume in `render()` when `visible` becomes `true`.
6. **Herdr Gallery Packaging (`my-herdr-mods/AGENTS.md`):**
   - Package under `file-transfer/` containing `RECIPE.md`, `preview.png`, optional `keys.json`, and `mods/file-transfer/` (no `layouts/` directory, no committed `*.d.ts` or `jsconfig.json`).
   - Reference mod-local icons as `"mods/file-transfer/<icon>.svg"`.

---

## 4. Approaches Considered & Selection

| Approach | Summary | Trade-offs | Verdict |
| --- | --- | --- | --- |
| **1. Local Node.js Transfer Daemon (localhost HTTP + Persistent `ssh -T` Binary Stream + `hc exec` `--via` fallback)** | Detached zero-dep Node daemon (`transfer-daemon.mjs`) on `127.0.0.1:<ephemeral>` with bearer token; separates Control & Data `ssh -T` channels; streams raw binary over persistent framing; pipes `Remote A → RAM → Remote B`. | Requires `node` on host (already required by `agent-quota` & tests); needs daemon lockfile, healthcheck, and idle shutdown lifecycle. | **Selected** — Unlimited file size/duration, wire-speed for large & small files, true byte-offset Pause/Resume, survives Overlay close, handles `Remote ↔ Remote` and `--via`. |
| **2. Per-Job Node Worker via `exec()` + Progress JSON File** | Mod calls `exec("node", ...)` per queued item and polls a temp JSON file for progress. | Hard 10-minute `exec()` cap kills large transfers; queue scheduler stops if Overlay closes; indirect file-based Pause/Cancel. | **Rejected** — Fails large transfers and background Overlay survival. |
| **3. Direct OpenSSH `scp` / `sftp` Wrapper** | Wraps `scp.exe` / `sftp.exe` per job and parses stdout. | Breaks on `--via` machines; Windows `scp` disables progress without TTY; no byte-offset Resume or per-file `Ask` conflict prompts; Windows per-file SSH handshake overhead. | **Rejected** — Poor progress, no Resume, no `--via`, no per-file conflict prompts. |

*(Pure `gpui-kit` `fs/promises` + `hc file` was also eliminated early because `fs/promises` cannot write outside `appHome()`, `hc file` is text-only up to 8 MiB, and `exec()` cannot stream binary progress.)*

---

## 5. Architecture & Protocol Specification

### 5.1 Repository & File Layout

```text
file-transfer/
├── RECIPE.md
├── preview.png
├── keys.json                               # Optional shortcut snippet (alt-shift-t -> mod.open file-transfer)
└── mods/
    └── file-transfer/
        ├── mod.json                        # Overlay window defaults, focusable, palette entries
        ├── main.js                         # Tri-role View (Window, Tab, Mini Progress Pill)
        ├── helpers.js                      # Pure logic (paths, sorting, filtering, selection, formatting)
        ├── daemon-client.js                # Pure HTTP client for daemon API (injectable fetch)
        ├── transfer-daemon.mjs             # Localhost HTTP server + Queue scheduler + SSH/hc transports
        ├── helpers.test.js                 # Unit tests for helpers & daemon-client (node --test)
        ├── daemon.test.js                  # Integration tests for daemon, framing, queue, conflicts
        └── *.svg                           # 1.5px-stroke mod-local icons (mods/file-transfer/<name>.svg)
```

`mod.json` manifest:
```json
{
  "place": "none",
  "focusable": true,
  "overlay": {
    "kind": "window",
    "key": "file-transfer",
    "width": 0.86,
    "height": 0.84
  },
  "palette": [
    {
      "title": "File Transfer: Open Window",
      "command": "mod.open",
      "args": { "name": "file-transfer" },
      "words": "scp sftp upload download remote files"
    },
    {
      "title": "File Transfer: Open as Tab",
      "command": "tab.new",
      "args": { "name": "File Transfer", "mod": "file-transfer", "props": { "mode": "tab" } },
      "words": "scp sftp upload download remote files tab"
    }
  ]
}
```

---

### 5.2 Daemon Lifecycle, Discovery & Security

- **Lockfile Path:** `path.join(appHome(), "data", "file-transfer-daemon.json")` (passed explicitly by `main.js` via `--ensure` so `transfer-daemon.mjs` knows the exact `appHome` on every OS, including when `HERDR_APP_HOME` is customized).
- **Lockfile Schema:**
  ```json
  {
    "pid": 12345,
    "port": 54321,
    "token": "<64-hex-chars-256-bit-random>",
    "version": "1.0.0",
    "startedAt": 1797392366000
  }
  ```
  Written atomically (`writeFile` temp + `rename`) with `mode: 0o600` on POSIX.
- **Non-Blocking Startup (`--ensure`):**
  1. `main.js` resolves the daemon path from `${appHome()}/mods/file-transfer/transfer-daemon.mjs` (or `props()` override in test/dev) and calls `exec("node", [daemonScript, "--ensure", lockfilePath], { timeout: 10000 })`.
  2. `--ensure` reads `lockfilePath` if present and probes `GET http://127.0.0.1:<port>/health` (with `Authorization: Bearer <token>`, `500 ms` timeout).
  3. If `ok === true` and `version === DAEMON_VERSION`, `--ensure` prints the lockfile JSON to `stdout` and exits `0` immediately.
  4. If stale, missing, or version-mismatched (and no active jobs are running on an older version — otherwise waits/replaces cleanly), `--ensure` spawns `node transfer-daemon.mjs --serve <lockfilePath>` with `{ detached: true, stdio: "ignore", windowsHide: true }` and calls `child.unref()`.
  5. `--ensure` polls `/health` every `50 ms` up to `4,000 ms`, prints the new lockfile JSON to `stdout`, and exits `0`.
- **Network & Auth Hardening:**
  - Server binds exclusively to `127.0.0.1` on ephemeral port `0`.
  - Every HTTP endpoint validates `Authorization: Bearer <token>` using constant-time comparison (`crypto.timingSafeEqual`); unauthorized requests receive `401`.
- **Idle Auto-Shutdown & Process Cleanup:**
  - Daemon tracks `lastClientPollAt` (updated on every `/queue` or `/fs/*` request).
  - If `activeJobs === 0 && awaitingConflict === 0` (`running`/`scanning`/`queued`/`awaiting_conflict` = 0; `paused` jobs are persisted to disk) and `Date.now() - lastClientPollAt > 300_000` (5 minutes), daemon initiates graceful shutdown: closes all persistent `ssh -T` channels (calling `taskkill /PID <pid> /T /F` on Windows if a child ignores `SIGTERM`), removes `lockfilePath` *only if* its stored `pid` and `token` still match this process, and exits `0`.
- **Queue Persistence & Restart Recovery `[Design Call]`:**
  - Daemon persists queue state atomically to `path.join(appHome(), "data", "file-transfer-queue.json")` (throttled every ~1s during active transfers and immediately on state transitions: enqueue, pause, resume, conflict, completion, cancel, clear).
  - History retention: keeps all unfinished (`queued`, `paused`, `awaiting_conflict`, `failed`) jobs plus the most recent `50` `completed`/`cancelled` jobs.
  - On daemon startup (including after 5-minute idle shutdown or Herdr restart), any previously `running` or `scanning` jobs are reconciled to `paused` (preserving `.herdr-part` byte offsets on disk) so the user can resume them with 1 click and never loses paused jobs or leaves orphaned `.herdr-part` files.

---

### 5.3 Daemon HTTP API

All request/response bodies are `application/json; charset=utf-8`. Errors return non-2xx with `{ error: string, code?: string }`.

1. **`GET /health`** → `{ ok: true, version, pid, uptimeMs }`
2. **`GET /machines`** → Runs `hc machine ls --json` (cached 10s; `?refresh=1` bypasses cache), filters out `temporary: true`, returns `{ machines: [{ name, host, target, state, via, version }] }`.
3. **`POST /fs/list`**
   - Body: `{ endpoint: "local" | string, path?: string, showHidden?: boolean }`
   - Empty `path` resolves to OS home directory on `local` or `$HOME` on remote.
   - `endpoint === "local"` on Windows also returns `drives: string[]` (e.g. `["C:\\", "D:\\"]`).
   - Returns `{ endpoint, path, parent, drives?: string[], entries: FileEntry[], truncated: boolean }`, where `FileEntry` = `{ name, dir: boolean, size: number, mtime: number, link: boolean, targetDir: boolean }`.
   - Capped at `5,000` entries per directory (`truncated: true` if exceeded).
4. **`POST /fs/mkdir`** → `{ endpoint, path }` → `{ ok: true, path }`
5. **`POST /fs/rename`** → `{ endpoint, from, to }` → `{ ok: true, path: to }`
6. **`POST /fs/delete`** → `{ endpoint, paths: string[] }` → `{ ok: true, deleted: number }` (recursive delete for directories).
7. **`GET /queue`** → Returns:
   ```json
   {
     "jobs": [
       {
         "id": "job_1",
         "direction": "upload" | "download" | "remote-to-remote" | "local-to-local",
         "sourceEndpoint": "local" | "<machine>",
         "destEndpoint": "local" | "<machine>",
         "sourcePath": "...",
         "destDir": "...",
         "destPath": "...",
         "kind": "file" | "dir",
         "status": "scanning" | "queued" | "running" | "paused" | "awaiting_conflict" | "completed" | "failed" | "cancelled",
         "conflictPolicy": "ask" | "overwrite" | "skip" | "rename",
         "totalBytes": 165888,
         "transferredBytes": 86200,
         "totalFiles": 12,
         "completedFiles": 5,
         "skippedFiles": 0,
         "speedBps": 46766080,
         "startedAt": 1797392366000,
         "elapsedMs": 6200,
         "currentFile": { "rel": "config.txt", "size": 5120, "transferredBytes": 1536 } | null,
         "conflict": {
           "rel": "config.txt",
           "sourceSize": 5222,
           "sourceMtime": 1797390000000,
           "destSize": 4915,
           "destMtime": 1797380000000
         } | null,
         "error": null
       }
     ],
     "summary": {
       "activeCount": 2,
       "queuedCount": 1,
       "pausedCount": 0,
       "completedCount": 1,
       "failedCount": 0,
       "overallPct": 52,
       "speedBps": 46766080,
       "hasConflict": false
     },
     "eventSeq": 42,
     "recentEvents": [
       { "seq": 42, "type": "completed" | "failed", "jobId": "job_0", "title": "...", "destEndpoint": "...", "destDir": "..." }
     ]
   }
   ```
8. **`POST /queue/enqueue`**
   - Body: `{ items: [{ sourceEndpoint, sourcePath, destEndpoint, destDir, kind: "file"|"dir" }], conflictPolicy: "ask"|"overwrite"|"skip"|"rename" }`
   - Validates against self-descendant copy (when `sourceEndpoint === destEndpoint`, rejects if `destDir === sourcePath` or `destDir` is inside `sourcePath`).
   - Returns `{ jobIds: string[] }`.
9. **`POST /queue/action`**
   - Body: `{ action: "pause"|"resume"|"cancel"|"retry"|"move-up"|"move-down"|"pause-all"|"resume-all"|"cancel-active"|"clear-done", jobId?: string }`
10. **`POST /queue/conflict`**
    - Body: `{ jobId: string, resolution: "overwrite"|"skip"|"rename", applyAll: boolean }`
11. **`POST /shutdown`** → Shut down cleanly if no active jobs (returns `409` if jobs are running unless `{ force: true }`).

---

### 5.4 Dual-Channel Persistent Transport & Binary Wire Protocol

#### Per-Machine Channels (`via: false`)
For each SSH machine (`target` from `hc machine ls --json`), the daemon lazily manages **two independent persistent `ssh -T` child processes**:
1. **Control Channel (`ssh -T -o BatchMode=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 <target> <bootstrap>`)**:
   - Handles `HOME`, `LIST`, `STAT`, `WALK`, `MKDIR`, `RENAME`, `DELETE`.
   - Multiplexed sequentially on its own channel so listing folders, sorting, or opening subdirectories stays instant even while a 10 GB transfer saturates the Data Channel.
2. **Data Channel (`ssh -T -o BatchMode=yes ... <target> <bootstrap>`)**:
   - Dedicated exclusively to raw binary `GET` and `PUT` streams with `256 KB` (`262,144` bytes) stream buffers (`highWaterMark`).
   - If the user clicks **Pause** or **Cancel** mid-transfer, the daemon terminates and immediately recycles only the Data Channel (preserving the Control Channel intact).

#### Remote Agent Bootstrap & Wire Framing
- On connect, the remote command checks for `python3` first (`command -v python3 >/dev/null 2>&1 && exec python3 -u -c '<AGENT_PY>' || exec sh -s`), running a tiny self-contained Python 3 binary framing agent when available (standard on almost all Linux/macOS servers). If `python3` is absent, it falls back to a POSIX `sh` loop using `dd` / `stat` / `find` / `cat`.
  - **Framing Protocol & Integrity Verification (0% Base64 overhead):**
    - Every request is a single UTF-8 JSON line terminated by `\n`:
      - `{"op":"LIST","path":"...","hidden":true}\n` → `{"ok":true,"path":"...","entries":[...]}\n`
      - `{"op":"STAT","path":"..."}\n` → `{"ok":true,"exists":true,"dir":false,"size":5120,"mtime":1797390000000,"mode":420}\n`
      - `{"op":"WALK","path":"..."}\n` → `{"ok":true,"dirs":[...],"files":[{"rel":"...","size":...,"mtime":...,"mode":...}]}\n`
      - `{"op":"MKDIR","path":"..."}\n` / `{"op":"RENAME","from":"...","to":"..."}\n` / `{"op":"DELETE","paths":[...]}\n`
      - `{"op":"GET","path":"...","offset":0}\n` → `{"ok":true,"size":1048576,"mtime":...,"mode":...}\n` followed immediately by **exact `size` raw binary bytes** on stdout, and when `offset === 0`, a trailing JSON trailer `{"ok":true,"sha256":"<64-hex>"}\n` (or embedded after exact `size` bytes) computed inline during streaming.
      - `{"op":"PUT","path":"...","partPath":"...","offset":0,"size":1048576,"mtime":...,"mode":...}\n` followed immediately by **exact `size` raw binary bytes** on stdin (plus optional `expectedSha256` trailer/footer when `offset === 0`) → remote writes to `partPath` (`ab` if `offset > 0` else `wb`) while hashing inline, `fsync`, verifies `destSha256 === expectedSha256` when `offset === 0` (or exact byte length when `offset > 0`), restores `mtime` & `mode`, and only then atomically `os.replace(partPath, path)` and replies `{"ok":true,"sha256":"..."}\n`. On checksum mismatch, remote deletes `partPath` and replies `{"ok":false,"error":"SHA-256 mismatch"}`.
    - **Integrity & Fresh-Start Guarantees:**
      - **Fresh transfers (`offset === 0`):** Both source and destination compute streaming SHA-256 inline in memory (zero extra disk reads). Atomic rename occurs only if both byte count and SHA-256 match.
      - **Resumed transfers (`offset > 0`):** Verify exact total byte length (`size`) before atomic rename to avoid re-reading multi-GB `.herdr-part` files from disk.
      - **New enqueue vs. Resume:** A brand-new enqueue always starts fresh at `offset = 0` (overwriting any leftover `.herdr-part`). Byte-offset continuation is used strictly when explicitly resuming a `paused` job, preventing stale `.herdr-part` fragments from corrupting modified sources.
    - **Protocol invariant:** Every `GET` and `PUT` strictly consumes/emits the exact byte count declared in the JSON header before reading the next `\n` header/trailer, guaranteeing binary safety for `\0`, `\n`, and arbitrary payloads.

#### Endpoint-Pair Transfer Paths
- **`Local → Remote`:** Local `fs.createReadStream(src, { start: offset, highWaterMark: 262144 })` → byte-counter `Transform` → Remote Data Channel `PUT`.
- **`Remote → Local`:** Remote Data Channel `GET` (starting at `offset = stat(destPart)?.size ?? 0`) → byte-counter → Local `fs.createWriteStream(destPart, { flags: offset > 0 ? "a" : "w" })` → `fs.utimes` → atomic `fs.rename(destPart, dest)`.
- **`Remote A → Remote B`:** Remote A Data Channel `GET` piped with Node stream backpressure directly through an in-memory `256 KB` byte-counter `PassThrough` into Remote B Data Channel `PUT` (`destPart` on B → atomic replace on B). **Zero temporary disk usage on local machine.**
- **`Local → Local`:** Local `createReadStream` → byte-counter → `.herdr-part` → atomic `rename`.
- **`--via` Machines (`via: true`):**
  - Control ops invoke `hc exec --on <machine> -- ...` (argv arrays, zero shell interpolation).
  - Data ops (`GET`/`PUT`) stream in bounded `32 MiB` slices via `hc exec --on <machine>` (`-i` for upload chunks appending to `.herdr-part`, `dd` piped out for download chunks), keeping each `hc exec` call well under Herdr's 10-minute limit while preserving Pause/Resume and progress updates per chunk/stream.

#### Folder Transfer, Conflicts & Atomic Safety
- **Concurrency:** Queue runs `1` active transfer job at a time by default (`[Design Call]`: serialized queue avoids saturating SSH bandwidth and keeps progress/conflict resolution predictable, matching WinSCP's default single-transfer queue).
- **Folder Scanning (`scanning` → `running`), Folder Merge & Symlink Policy `[Design Call]`:**
  - Before streaming files, daemon walks the source directory (`WALK`) to capture exact `totalFiles` and `totalBytes`, creates empty destination subdirectories, then transfers files sequentially.
  - **Folder Merge Semantics:** When transferring a folder into a destination where a folder with the same name already exists, `file-transfer` **merges** into the existing destination folder (preserving existing non-colliding files) and applies the per-file `conflictPolicy` (`Ask | Overwrite | Skip | Rename`) to colliding files inside.
  - **Symlinks:** During recursive `WALK`, symlinks (both file and directory links, including dangling/cyclic links) are **skipped by default** (counted in `job.skippedSymlinks` and surfaced subtly in job status) to avoid infinite cycles and Windows symlink privilege failures. When a user explicitly selects a symlink entry directly at the pane level to transfer, it is dereferenced (if its target exists and is readable); dangling direct symlinks fail that item with a clear error.
- **Conflict Resolution:** Before transferring each destination file:
  1. Check `STAT(destPath)`. If absent, proceed normally.
  2. If present, inspect job's `conflictPolicy` (or batch `applyAll` decision):
     - `overwrite`: stream into `.herdr-part` and atomically replace `destPath` upon 100% completion.
     - `skip`: skip file, increment `completedFiles` & `skippedFiles`, add file size to `transferredBytes` (or adjust denominator consistently so parent reaches `100%` cleanly).
     - `rename`: resolve first unused `name (1).ext`, `name (2).ext`, ... on destination endpoint.
     - `ask`: transition job to `awaiting_conflict`, populate `job.conflict = { rel, sourceSize, sourceMtime, destSize, destMtime }`, and await `POST /queue/conflict`. If `applyAll: true`, apply the chosen resolution (`overwrite` / `skip` / `rename`) to all remaining conflicts in that job.
- **Pause / Resume / Cancel Semantics:**
  - **Pause:** Aborts active stream/Data Channel, preserves `.herdr-part` on destination, sets status `paused`. On **Resume**, reads `.herdr-part` byte length as `offset` (or `0` if missing/larger than source) and resumes seamlessly.
  - **Cancel:** Aborts active stream/Data Channel, deletes `.herdr-part` on destination, marks job `cancelled`. Never leaves partial corrupt files at the target filename.

---

## 6. UI / UX Specification (GPUI Native)

### 6.1 Visual Layout & Regions

```text
┌───────────────────────────────────────────────────────────────────────────────────────────────────┐
│ ⇅ File Transfer   [● remote-a]        [● remote-b]        [⇄]   Conflict: Ask ▾  [↗ Tab]  [✕]     │  38px Top Bar
├────────────────────────────────────────────────┬──────────────────────────────────────────────────┤
│ [💻 Local ▾]                        [⌖ Space]  │ [● remote-a ▾]                        [⌖ Space]  │  28px Pane Header
│ [D:▾][↑][⌂][↻] D:\Documents\wiki\   [⌕] [.*]  │ [↑][⌂][↻] /home/user/httpdocs/wiki/    [⌕] [.*] │  32px Nav & Path Bar
│ [ ↑ Upload (3) ] [+ Folder] [Rename] [Del] [📋]│ [ ↓ Download (2) ] [+ Folder] [Rename] [Del][📋]│  30px Action Bar
├──────────────────────────────┬──────┬──────────┼───────────────────────────────┬──────┬───────────┤
│ Name ▲                       │ Size │ Modified │ Name ▲                        │ Size │ Modified  │  24px Col Header
├──────────────────────────────┼──────┼──────────┼───────────────────────────────┼──────┼───────────┤
│ 📁 ..                        │      │          │ 📁 ..                         │      │           │  26px rows
│ 📄 interfaces.txt      [sel] │ 2 KB │ 16.02 08 │ 📁 wiki                       │      │ 26.01 17  │  (scrollable,
│ 📄 introduction.txt    [sel] │ 2 KB │ 01.10 18 │ 📄 .htaccess            (dim) │ 1 KB │ 21.09 09  │   multi-select,
│ ...                          │      │          │ 📄 administration.txt   [sel] │ 2 KB │ 01.06 15  │   on_drop upload)
├──────────────────────────────┴──────┴──────────┴───────────────────────────────┴──────┴───────────┤
│ 3 of 52 selected · 6.0 KB / 162 KB             │ 2 of 52 selected · 4.0 KB / 162 KB               │  24px Summary
╞════════════════════════════════════════════════╧══════════════════════════════════════════════════╡  v_resizable divider
│ ▾ Queue (2 active · 1 done)   44.6 MB/s        [⏸ Pause All]  [✕ Cancel]  [Clear Done]            │  32px Queue Header
├───────────────────────────────────────────────────────────────────────────────────────────────────┤
│ ⚠ Conflict: config.txt already exists (Local 5.1 KB vs Remote 4.8 KB)                             │  Inline Conflict
│   [Overwrite]  [Skip]  [Keep Both]  [☐ Apply to all remaining]                                    │  (when Ask pauses)
├────┬─────────────────────────┬─────────────────────────┬─────────┬────────┬──────────┬────────────┤
│Dir │ Source                  │ Destination             │ Sent    │ Time   │ Speed    │ Progress   │
│ ↓  │ .../httpdocs/forms.zip  │ D:\Documents\backup\    │ 2.0 KB  │ 00:01  │ —        │ ✓ Done     │
│ ↑  │ D:\Documents\wiki       │ /home/.../httpdocs/wiki │ 29 KB   │ 00:06  │ 3.9 KB/s │ █████░░ 52%│
│    │   └─ config.txt         │                         │ 5 KB    │        │          │ ███░░░░ 30%│
│ ↑  │ D:\Documents\movies\M.. │ /home/.../httpdocs/...  │ 6.4 MB  │ 07:49  │ 44.6MB/s │ █░░░░░░  8%│
├────┴─────────────────────────┴─────────────────────────┴─────────┴────────┴──────────┴────────────┤
│ ● SSH Stream · remote-a             F5 Transfer · F2 Rename · Del Delete · Tab Switch · Esc Close │  24px Status Strip
└───────────────────────────────────────────────────────────────────────────────────────────────────┘
```

### 6.2 Key UX Improvements Over WinSCP
1. **Modern 2-Tier Header:** Drops legacy File/Mark/Commands menu bar and dual icon toolbars. Top bar (`38px`, draggable in Window mode with `cx.stop_propagation()` on controls) shows app title, quick-pick remote chips (`hc machine ls`), `[⇄]` Swap Panes button, `Conflict: Ask ▾` selector (`Popup`), `[↗ Tab]` / `[↙ Window]` switcher, and `[✕]` Close.
2. **Any-Endpoint Pane Selector:** Each pane header (`28px`) has an Endpoint Selector (`Popup`: `💻 Local`, every connected/known machine from `hc machine ls` with connection state dot, and `+ Add machine…` triggering `run("app.settings", { section: "machines" })`). Defaults on first launch to **Left = Local**, **Right = active space's remote machine (or first remote machine)**.
3. **1-Click Herdr Space Jump (`[⌖ Space]`) & WSL Handling `[Design Call]`:** Jumps that pane immediately to the currently active Herdr space's machine (`space.machine ?? "local"`) and live folder (`focused().cwd || space.folder`). When `window()?.platform === "windows"` and `settings().wsl` names an active WSL distro while `space.machine === null` and the resolved path is a POSIX path (`/home/...`), `[⌖ Space]` translates it to `\\wsl.localhost\<distro>\...` for the `local` endpoint (falling back to Windows `home()` with a toast notice if unreachable).
4. **Contextual Transfer Labels:** Primary CTA in each pane's Action Bar uses `t.solid` + `t.solid_foreground` and adapts to the endpoint pair:
   - `Local → Remote`: `↑ Upload (N)`
   - `Remote → Local`: `↓ Download (N)`
   - `Remote A → Remote B` / `Local → Local`: `→ Send to <destName> (N)` (or `← Send to <destName> (N)`)
5. **Safe Click & OS Drag-and-Drop:**
   - Single click selects item; `Ctrl/Cmd+Click` toggles; `Shift+Click` selects range.
   - Double-click on a folder navigates into it; **double-click on a file does NOT auto-transfer** (prevents accidental transfers).
   - Dropping files from Windows Explorer / Finder onto a pane (`.on_drop()`) immediately enqueues an Upload from those local OS paths into that pane's current directory (`endpoint` + `path`).
6. **Non-Blocking Inline Prompts:**
   - `[+ Folder]` and `Rename` (`F2`) open a sleek `30px` inline `Input` bar directly below the Action Bar (`Enter` commits, `Escape` cancels).
   - `Delete` (`Del`) opens an inline confirmation strip stating exact file and folder counts (`Delete 2 files and 1 folder?`) with permanent deletion on confirm. Whenever at least one folder is selected, the strip renders a prominent warning and a destructive red `[Delete permanently]` button.
   - Conflict `Ask` renders an inline banner inside the Queue panel so users can still inspect both panes before deciding (`Overwrite`, `Skip`, `Keep Both`, `Apply to all remaining`).
7. **Collapsible & Auto-Expanding Queue:**
   - Uses `v_resizable` (`min: 110px` when expanded, `default: 190px`). Collapses cleanly to its `32px` header strip when empty and automatically expands when a job is enqueued.
8. **Keyboard Navigation (when view focused):**
   - `Tab`: switch active pane (`left` ↔ `right`)
   - `F5`: enqueue selected items from active pane → opposite pane
   - `F2`: inline rename single selected item
   - `Delete`: inline delete confirmation
   - `Backspace`: go up one directory (`..`)
   - `Ctrl/Cmd+A`: select all non-`..` entries in active pane
   - `Ctrl/Cmd+F`: toggle & focus inline filter `Input`
   - `Ctrl/Cmd+R`: refresh active pane
   - `Escape`: closes open `Popup` → cancels inline prompt → clears active filter → closes Overlay Window (when in Window mode).

### 6.3 Hybrid Mode Sync & Standalone Mini Progress Pill
- **State Persistence (`shared()` & `localStorage`):**
  - Left/right pane `{ endpoint, path, showHidden, sortBy, sortDir }` and `conflictPolicy` are saved in `shared("file-transfer.panes")` (and persisted in `localStorage`) so switching between **Overlay Window** and **Full Tab** restores the exact same locations and queue seamlessly.
  - Clicking `[↗ Tab]` runs `run("tab.new", { name: "File Transfer", mod: "file-transfer", props: { mode: "tab" } })` and closes the Overlay Window (`closeOverlay(props().overlay)`).
  - Clicking `[↙ Window]` opens `openOverlay({ mod: "file-transfer", kind: "window", key: "file-transfer", width: 0.86, height: 0.84, props: { mode: "window" } })` and closes the Tab (`run("tab.close")`) if it's the active mod tab.
- **Single-Instance Focus Behavior (Tab Already Open in Active Space):**
  - When triggering `file-transfer` via `alt-shift-t`, Command Palette (`mod.open`), `agent-quota` status pill, or `my-files` header `⇅` button:
    - Check whether the currently active Herdr space (`spaces().find(s => s.active)`) already has an open `file-transfer` Tab (`panes()` matching `mod === "file-transfer"` within that space's tabs).
    - **If an open Tab exists in the active space:** Focus that existing Tab (`run("tab.select", { id: existingTab.id })`) instead of opening a duplicate Overlay Window. When invoked through `mod.open` (e.g., Command Palette or `alt-shift-t` keybinding), `file-transfer`'s Overlay `init()` detects the existing Tab in the active space, runs `tab.select`, and immediately closes its own Overlay (`closeOverlay(props().overlay)`).
    - **If no Tab exists in the active space** (even if another space has a Tab): Open the Overlay Window (`kind: "window"`, `key: "file-transfer"`) as default.
- **Mini Background Progress Pill (`mode: "mini"`):**
  - If the user clicks `[✕]` (or `Escape`) on the Overlay Window while jobs are `running` / `queued` / `scanning` / `awaiting_conflict` (and no Full Tab copy is open), `file-transfer` opens a compact floating window:
    `openOverlay({ mod: "file-transfer", kind: "window", key: "file-transfer-mini", width: 256, height: 36, props: { mode: "mini" } })`.
  - Shows `⇅ 52% · 44.6 MB/s` (or `⚠ Conflict` in `t.working`), clickable to restore the full Overlay Window, plus `[✕]` to dismiss.
  - When jobs finish or fail while the full window/tab is hidden or closed, `file-transfer` fires Herdr's native `notify({ title, body, level, action: { name: "mod.open", args: { name: "file-transfer" } } })`.

---

## 7. Standalone Guarantee & Optional Soft-Integration

### 7.1 100% Standalone Guarantee
- Installing only `file-transfer` works out of the box on any Herdr layout (`main`, `terminals`, custom layouts):
  - Accessible via Command Palette (`File Transfer: Open Window` / `Open as Tab`) and optional `keys.json` binding (`alt-shift-t`).
  - Background progress is visible via the self-owned Mini Pill + native `notify()` toasts.
  - Zero runtime references to `agent-quota` or `my-files`.

### 7.2 Guarded Soft-Integration Contract (Option A Selected — via `shared()` & Presence Check)
- **Real Presence Check:** Because `file-transfer` uses `"place": "none"` (so its `init()` does not run on Herdr startup), `agent-quota` and `my-files` MUST NOT rely solely on `shared("file-transfer.status")?.installed` to detect installation. Instead, both mods asynchronously check `readTextFile(`${appHome()}/mods/file-transfer/mod.json`)` in `init()` (guarded by `checking()`, and re-checked lazily when `shared("file-transfer.status")` updates). Only when `mod.json` resolves non-null do they render their `file-transfer` trigger; if `file-transfer` is uninstalled later, the trigger disappears automatically even if stale keys remain in `shared.json`.
- **`file-transfer` Shared Signals:**
  - `file-transfer` writes a lightweight summary to `shared("file-transfer.status")` on init/updates:
    ```json
    {
      "installed": true,
      "activeCount": 2,
      "queuedCount": 0,
      "overallPct": 52,
      "speedBps": 46766080,
      "hasConflict": false,
      "hasError": false,
      "updatedAt": 1797392366000
    }
    ```
  - `file-transfer` watches `shared("file-transfer.launch")`:
    ```json
    { "side": "left" | "right", "endpoint": "local" | "<machine>", "path": "...", "ts": 1797392366000 }
    ```
    When `ts` is newer than the last handled timestamp, `file-transfer` loads that endpoint and path into the requested pane.
- **`agent-quota` Hook (in scope for v1):** When `mods/file-transfer/mod.json` is present, `agent-quota` renders a compact `20px` pill on its status bar (`⇅` when idle with `t.dim` dot, `⇅ <pct>%` with `t.working` dot while transfers are active, `t.working` dot on conflict, `t.blocked` dot on error) reading live summary from `shared("file-transfer.status")`. Clicking focuses the active space's existing `file-transfer` Tab if open, otherwise opens `openOverlay({ mod: "file-transfer", kind: "window", key: "file-transfer", width: 0.86, height: 0.84 })`. When `file-transfer` is absent, `agent-quota` renders identically to before.
- **`my-files` Hook (in scope for v1):** When `mods/file-transfer/mod.json` is present, `my-files` renders a subtle `22×22px` `⇅` icon button in its header bar. Clicking writes `{ side: on ? "right" : "left", endpoint: on ?? "local", path: cwd, ts: Date.now() }` to `shared("file-transfer.launch")`, then focuses the active space's existing `file-transfer` Tab if open or otherwise opens the `file-transfer` overlay window. All existing `my-files` tree browsing, Markdown preview/raw toggle, file watching, and links remain unchanged.

---

## 8. Security, Error Handling & Edge Cases

1. **No Shell Injection:** All local/remote commands use argv arrays (`spawn` / `execFile`) or JSON-framed stdin messages (`remote-agent.py`). The POSIX `sh` fallback strictly passes paths as positional `$1` arguments, never interpolated into shell code.
2. **Path Normalization & Traversal:** Handles Windows drive roots (`D:\`, `D:\Documents\wiki`), UNC-free local paths, POSIX `/` roots, Unicode filenames, spaces, parentheses, and single/curly quotes. Blocks self-copy and copying a folder into its own descendant (`isSelfOrDescendant`).
3. **Symlinks & Permissions:** Directory listings mark symlinks (`link: true`, `targetDir: boolean`) without crashing on dangling symlinks. Unreadable files/directories return clear per-pane or per-job errors without crashing the daemon.
4. **Remote Disconnect / Timeout:** If an SSH Data Channel drops unexpectedly mid-transfer, the active job transitions to `paused` (preserving `.herdr-part` for resume) with the underlying SSH stderr error attached and a 1-click `[↻ Retry]` action.
5. **Daemon Watch & `checking()` Safety:** `main.js` returns immediately in `init()` when `checking()` is true so `herdr-app check` never spawns background processes or touches `shared.json`.
6. **External Command Disclosure (`RECIPE.md`):** Explicitly documents that the mod runs `node` (local daemon), `ssh` (persistent control/data channels to Herdr-configured remote machines), and `hc` (`machine ls`, `--via` fallback), and reads/writes files on local & remote endpoints at user request.

---

## 9. Testing & Verification Strategy

1. **Automated Node Tests (`node --test`, zero external deps):**
   - `helpers.test.js`: Windows & POSIX path joining/parent/drive parsing, sorting (`dir` first + `name`/`size`/`mtime` asc/desc), hidden-file & search filtering, Shift/Ctrl selection math, conflict `name (N).ext` generation, self/descendant validation, byte/speed/ETA formatting, and `daemon-client.js` auth header + error handling.
   - `daemon.test.js`: Starts `transfer-daemon.mjs` on an ephemeral localhost port against temp directories:
     - `GET /health` & `401` rejection without valid bearer token.
     - `POST /fs/list`, `mkdir`, `rename`, `delete`.
     - Binary file round-trip (`\x00`, `\xff`, `\n`, random bytes > 2 MiB) verifying byte-for-byte SHA-256 parity.
     - Recursive folder transfer with nested subdirectories and empty folders.
     - Pause mid-transfer → verify `.herdr-part` exists and destination does not → Resume → verify complete SHA-256 parity and `.herdr-part` cleanup.
     - Cancel mid-transfer → verify `.herdr-part` deleted and destination untouched.
     - Conflict policies: `overwrite`, `skip`, `rename`, and `ask` (`awaiting_conflict` → `POST /queue/conflict` with `applyAll: true`).
     - Mock framing stream test verifying `Remote A → Remote B` relay pipeline in RAM.
   - Run `node --test` on `agent-quota/mods/agent-quota/helpers.test.js` and `my-files/mods/my-files/helpers.test.js` (including new unit tests verifying the `file-transfer` presence check and pill/launch helpers), and update `agent-quota/RECIPE.md` and `my-files/RECIPE.md` accordingly.
2. **GPUI Validation:**
   - `herdr-app check .\file-transfer\mods\file-transfer` exits `0` with zero errors (remember to remove generated `gpui-kit.d.ts` / `jsconfig.json` before git commit).
   - `herdr-app check .\agent-quota\mods\agent-quota` and `herdr-app check .\my-files\mods\my-files` exit `0` with zero errors.
3. **Full Live E2E Verification Matrix (Real Hosts + Herdr UI):**
   - **Automated Real-Host E2E Suite (`e2e-live.mjs`)** — dynamically discovers connected non-temporary machines from `hc machine ls --json` (selecting the first two as `remote-a` and `remote-b`, with optional `--remote-a` / `--remote-b` CLI flags or `HERDR_E2E_REMOTE_A` / `HERDR_E2E_REMOTE_B` environment variable overrides so zero hostnames are hardcoded). Uses isolated temp folders `%TEMP%\herdr-ft-e2e-<id>` and `/tmp/herdr-ft-e2e-<id>` on all hosts, automatically cleaned up in `finally` on pass or fail:
     1. `Local → remote-a`: ~10 MB random binary file + nested folder (Unicode filenames, spaces, quotes, empty subfolder) → verify inline SHA-256 parity and directory tree.
     2. `remote-a → Local`: ~10 MB random binary file + nested folder → verify SHA-256 parity and directory tree.
     3. `remote-a ↔ remote-b` (both directions, when 2+ connected remotes exist): ~10 MB random binary file + nested folder → verify SHA-256 parity and confirm zero temporary files written to local disk.
     4. Real-machine **Pause / Resume**: pause mid-transfer → assert `.herdr-part` exists on destination and final file does not → resume → assert final SHA-256 parity and `.herdr-part` removal.
     5. Real-machine **Cancel**: cancel mid-transfer → assert `.herdr-part` cleaned up and destination untouched.
     6. Real-machine **Conflicts & Folder Merge**: verify `Overwrite`, `Skip`, `Rename` (`file (1).ext`), `Ask` (`POST /queue/conflict` with `applyAll`), and folder merge preserving pre-existing non-colliding files.
   - **Live Herdr UI Verification:**
     - Sync `file-transfer`, `agent-quota`, and `my-files` to `~/.config/herdr-app/mods/` and verify `herdr-app status` reports `"errors": []`.
     - Verify standalone operation (absence of `file-transfer` hides triggers in `agent-quota`/`my-files`), `agent-quota` status pill, `my-files` header `⇅` handoff, Overlay Window (`mod.open`), `[↗ Tab]`/`[↙ Window]`, existing-Tab focus deduplication, Mini Pill on Window close, OS drag-and-drop upload, and inspect live screenshots via `herdr-app shot` (saving `file-transfer/preview.png`).

---

## 10. What's Left to the Builder

- Exact theme-token micro-styling (`t.surface` vs `t.raised` borders, icon SVG paths, hover states, scrollbar styling) matching `agent-quota` and `my-files`.
- Whether to keep `transfer-daemon.mjs` as one file or split internal helpers into a `daemon/` subfolder (both are valid inside `mods/file-transfer/`).
- EWMA smoothing alpha for instantaneous `speedBps` calculation and threshold for switching pane file rendering from `overflow_y_scrollbar()` to `v_virtual_list`.
- Exact POSIX `sh` fallback implementation details for hosts lacking `python3`.
