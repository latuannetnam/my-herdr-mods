# File Transfer

A standalone dual-pane file browser and live transfer queue mod (`mods/file-transfer`) for **Herdr** backed by a zero-dependency local Node.js transfer daemon (`transfer-daemon.mjs`). Move arbitrary binary files and recursive directory trees across `Local ↔ Remote`, `Remote A ↔ Remote B` (streamed through daemon RAM with zero local temp disk), and `Local ↔ Local` with inline SHA-256 verification, `.herdr-part` Pause/Resume, batch conflict resolution, and an optional non-invasive quick-launch integration with `agent-quota` and `my-files`.

![File Transfer](preview.png)

This file is the brief: enough to build File Transfer from an empty folder. The files next to it are one build of it. If they don't work on your Herdr, or you want it different, build it again from here.

## What you see

- **Three presentation roles in one mod (`main.js`):**
  - **Overlay Window (`86% × 84%`, `kind: "window"`, `key: "file-transfer"`):** Draggable floating window with `t.background` fill and `t.foreground` text.
  - **Full Tab (`mode: "tab"`):** Docked inside a Herdr tab pane with `[↙ Window]` in the top bar.
  - **Mini Progress Pill (`256 × 36px`, `mode: "mini"`, `key: "file-transfer-mini"`):** Compact `t.popover` floating pill showing a `7px` status dot (`t.done`, `t.working`, or `t.blocked`), `13px` `transfer.svg`, live `"52% · 44.6 MB/s"` or `"⚠ Conflict"`, and a `20×20px` `"✕"` dismiss button.
- **Top Bar (`38px` high, `12px` horizontal padding, `t.chrome` fill, `1px` `t.border` bottom border):**
  - Left: `15px` `transfer.svg` in `t.accent`, `"File Transfer"` (`13px` semibold), and up to 4 quick-pick machine chips (`22px` high, `5px` radius, `t.surface` fill, `6px` dot in `t.done` or `t.dim`).
  - Right: `26×24px` `[⇄]` Swap Panes button (`swap.svg`), `24px` `"Conflict: Ask ▾"` selector `Popup` (`Ask`, `Overwrite`, `Skip`, `Rename (Keep Both)`), `[↗ Tab]` (in Window mode) or `[↙ Window]` (in Tab mode), and `24×24px` `"✕"` Close button (in Window mode).
- **Dual Resizable Panes (`h_resizable("ft-panes")`, min `240px` per pane, active pane highlighted with `1px` `t.accent` border):**
  - **Pane Header (`28px` high, `t.surface` when active else `t.chrome`):** Endpoint Selector `Popup` (`Local` + connected/known `hc machine ls` entries + `"+ Add machine…"`) on the left, and `[⌖ Space]` jump button (`target.svg` in `t.accent`) on the right.
  - **Nav & Path Bar (`32px` high, `8px` horizontal padding):** Optional Windows Drive `Popup` (`C: ▾` whenever the endpoint reports logical drives — local or remote Windows), `22×22px` `[↑]` (`up.svg`), `[⌂]` (`home.svg`), `[↻]` (`refresh.svg`), clickable/editable path bar (`22px` high, `t.background` fill, switching to `Input` on click), `[⌕]` filter toggle (`search.svg`, revealing a `28px` filter `Input`), and `[.*]` hidden-files toggle.
  - **Action Bar (`30px` high):** Contextual primary CTA (`22px` high, `t.solid` / `t.solid_foreground` when items are selected: `"↑ Upload (N)"`, `"↓ Download (N)"`, or `"→ Send to <dest> (N)"`), `[+ Folder]`, `[Rename]`, `[Del]`, and `[Copy Path]`.
  - **Inline Prompts (`30px` high, below Action Bar when active):** `"New folder:"` / `"Rename to:"` `Input` with `OK` / `Cancel`, or a `t.blocked`-bordered Delete confirmation bar showing exact file/folder counts and a `t.blocked` `[Delete permanently]` button.
  - **Column Header (`24px` high, `t.chrome`) & Virtualized File List (`v_virtual_list`, `26px` rows, `Scrollbar.vertical`, `.on_drop()` upload target):** Sortable `Name`, `Size`, and `Modified` (`DD.MM HH:MM`) columns, `..` parent row, `13px` `folder.svg`/`file.svg` icons, dimmed dotfiles, and `t.selected` row highlight. Virtualized so folders up to `5,000` entries stay instant without QuickJS render timeouts.
  - **Pane Summary (`24px` high, `t.chrome`):** `"N of M selected · X / Y"` (plus `"Capped at 5,000"` in `t.working` when directory listing hits 5,000 entries).
- **Collapsible Resizable Queue (`32px` header + `v_resizable("ft-vsplit")` `190px` default, `110–420px` range):**
  - Header shows `"▾ Queue (active · done)"`, aggregate speed in `t.accent`, `[⏸ Pause All]`, `[▶ Resume All]`, `[✕ Cancel]`, and `[Clear Done]`.
  - **Inline Conflict Banner (when a job is `awaiting_conflict`):** `t.working` border & message showing source vs destination sizes, `[Overwrite]`, `[Skip]`, `[Keep Both]`, and a `Checkbox` (`"Apply to all remaining"`).
  - **Queue Rows (`24px` high + `20px` `"└─ <rel>"` child sub-row for folder transfers):** `Dir` arrow, `Source`, `Destination`, `Sent`, `Time`, `Speed`, proportional `6px` progress bar (`t.accent` / `t.done` / `t.working` / `t.blocked`), status text, and per-job controls (`⏸`, `▶`, `↻`, `↑`, `↓`, `✕`).
- **Status Strip (`24px` high, `t.chrome`, `10.5px` `t.dim`):** Active transport (`● Local Filesystem`, `● SSH Stream · <machine>`, or `● hc exec · <machine>`) and shortcut legend (`F5 Transfer · F2 Rename · Del Delete · Tab Switch · Esc Close`).

## How it behaves

- **Daemon lifecycle (`--ensure` / `--serve`):** `init()` runs `node <appHome>/mods/file-transfer/transfer-daemon.mjs --ensure <appHome>/data/file-transfer-daemon.json`. The daemon binds `127.0.0.1` on an ephemeral port, writes the lockfile atomically (`0o600` on POSIX) with a 256-bit bearer token validated via `crypto.timingSafeEqual`, persists queue state to `data/file-transfer-queue.json` (retaining all unfinished jobs + last `50` completed/cancelled jobs, reconciling `running`/`scanning` jobs to `paused` on restart), and auto-shuts down after `300,000 ms` (5 minutes) idle when no pending work remains.
- **Single-instance Tab focus & hybrid mode sync:** Pane endpoints, paths, sort, hidden toggle, and conflict policy sync via `shared("file-transfer.panes")` and `localStorage`. Opening the Overlay Window when the active Herdr space already has a `file-transfer` Tab runs `tab.select` for that tab and closes the duplicate Overlay. Closing the Overlay Window while jobs are active (and no Tab is open) spawns the `256×36` Mini Progress Pill; completed/failed jobs while hidden or minimized emit native `notify()` toasts.
- **Dual-channel SSH & `--via` `hc exec`:** For standard SSH machines (`via: false`), `SshDualChannelTransport` parses `user@host:port` / `[ipv6]:port` targets into `-p <port>` args and keeps a persistent `Control` `ssh -T` channel (`HOME`, `LIST`, `STAT`, `WALK`, `MKDIR`, `RENAME`, `DELETE`) separate from a dedicated `Data` `ssh -T` channel (`GET`/`PUT` with `262,144`-byte binary framing and zero Base64 overhead). To stay well below Windows `cmd.exe`'s 8,191-char limit and work across POSIX shells, `cmd.exe`, Windows PowerShell, and `pwsh`, the remote Python agent is zlib-compressed + base64-encoded and bootstrapped with fallback caching (`python3` → `python` → `py -3` → POSIX `sh` fallback). `HcViaTransport` handles `via: true` machines via `hc exec -i --on <machine>` in `32 MiB` slices (also falling back `python3` → `python` → `py -3`).
- **Integrity, conflicts & symlinks:** Fresh transfers (`offset === 0`) verify streaming SHA-256 inline before atomic `.herdr-part` rename (deleting `.herdr-part` on mismatch without touching the destination). Resumed transfers (`offset > 0`) continue from `.herdr-part` byte offset. Freshly enqueued jobs always start at `offset = 0`. Recursive `WALK` skips symlinks (`skippedSymlinks`), preserves empty folders, merges into existing destination folders, and applies `applyAll` across all colliding files in an enqueued batch.
- **Keyboard & visibility polling:** Supports `Tab`, `F5`, `F2`, `Delete`, `Backspace`, `Ctrl/Cmd+A`, `Ctrl/Cmd+F`, `Ctrl/Cmd+R`, and `Escape` (disabled while typing inside an `Input`). Polls `/queue` every `350 ms` while active and `2000 ms` while idle, pausing when `window()?.visible === false` and resuming on `render()`.
- **Optional soft integration (`shared()`):** Publishes status to `shared("file-transfer.status")` and consumes targeted pane opens from `shared("file-transfer.launch")`.

## Built from

- **Mod directory:** `mods/file-transfer/` containing `mod.json`, `main.js`, `helpers.js`, `daemon-client.js`, `transfer-daemon.mjs`, `daemon/framing.mjs`, `daemon/transports.mjs`, `daemon/queue.mjs`, `helpers.test.js`, `daemon.test.js`, `e2e-live.mjs`, and 11 `24×24` `1.75px`-stroke SVG icons (`transfer.svg`, `folder.svg`, `file.svg`, `upload.svg`, `download.svg`, `swap.svg`, `refresh.svg`, `home.svg`, `up.svg`, `search.svg`, `target.svg`), plus optional `keys.json` (`alt-shift-t` → `mod.open`).
- **GPUI components:** `View`, `div`, `svg` from `"gpui-kit"`, and `h_flex`, `v_flex`, `h_resizable`, `v_resizable`, `resizable_panel`, `Popup`, `Input`, `InputState`, `Checkbox`, `v_virtual_list`, `Scrollbar`, `VirtualListScrollHandle` from `"gpui-base"`.
- **Herdr APIs:** `spaces`, `panes`, `focused`, `theme`, `settings`, `window`, `exec`, `appHome`, `checking`, `shared`, `setShared`, `openOverlay`, `closeOverlay`, `notify`, `run`, `props`, `nextCommand`.
- **External commands:**
  - `node <appHome>/mods/file-transfer/transfer-daemon.mjs --ensure <lockfile>` (launched via `exec()`).
  - `hc machine ls --json` and `hc exec [-i] --on <machine> -- <python> ...` (executed by the daemon via `execFile`/`spawn` with argv arrays; `-i` passed whenever stdin is piped).
  - `ssh -T -o BatchMode=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 [-p <port>] <target> <bootstrap>` (persistent `Control` + `Data` channels spawned by the daemon, bootstrapping compressed `python3` → `python` → `py -3` with POSIX `sh` fallback).

## Watch out

- **External command, network & filesystem disclosure:** Before installing, note that `file-transfer` runs a persistent local `node` daemon listening on `127.0.0.1` (bearer-authenticated), invokes `hc` and `ssh` to connect to Herdr-configured remote machines, and reads/writes/deletes files on local and remote filesystems at user request.
- **No cross-mod imports or `appHome()` write limit bypass in `main.js`:** GPUI `fs/promises` is restricted to `appHome()`, and Herdr `exec()` buffers 8 MiB / times out at 600s—never move file I/O into `main.js`.
- **Guard `init()` with `checking()` and release `InputState`s in `close()`:** `herdr-app check` runs `init()` for real; `checking()` prevents spawning the daemon during validation.
- **Preserve `.herdr-part` on Pause/abort, unlink only on SHA-256 mismatch or Cancel:** Deleting `.herdr-part` on general `offset === 0` stream errors breaks Pause/Resume.
- **WSL `[⌖ Space]` translation:** On Windows with an active `settings().wsl` distro, jumping to a local space whose `cwd` starts with `/` translates via `translateWslPath` to `\\wsl.localhost\<distro>\...` (falling back to Windows home with a warning toast if unreachable).
- **Platform pitfalls:** On Windows, `taskkill /PID <pid> /T /F` cleans up child `ssh` process trees when recycling or shutting down. Directory listings cap at `5,000` entries (`truncated: true`).

## Done when

- `node --test mods/file-transfer/helpers.test.js mods/file-transfer/daemon.test.js` passes all unit, framing, transport, queue, conflict, persistence, and HTTP daemon tests.
- `herdr-app check mods/file-transfer` exits `0` with zero errors (and spawns no daemon).
- `node mods/file-transfer/e2e-live.mjs` passes all 6 real-host E2E scenarios (`Local → remoteA`, `remoteA → Local`, `remoteA ↔ remoteB` RAM relay, real Pause/Resume, real Cancel cleanup, real Conflicts & Folder Merge) and removes all temporary directories.
- `herdr-app status` reports zero errors for `file-transfer`, Command Palette `File Transfer: Open Window` / `Open as Tab` work, `[↗ Tab]` / `[↙ Window]` preserve state, opening `file-transfer` when a Tab already exists in the active space focuses that Tab instead of opening a duplicate Overlay, and closing an active Overlay Window spawns the Mini Progress Pill.
