# my-files

A drop-in replacement for Herdr's right-hand Files panel that adds native GPUI Markdown rendering (`TextView.markdown`), interactive local and remote HTML/SVG preview backed by a headless Chromium/Edge daemon, and a native PNG/JPEG image viewer with fit, zoom, pan, and transparency checkerboard—plus dual-role expansion into independent split panes and a draggable overlay window.

![my-files](preview.png)

This file is the brief: enough to build `my-files` from an empty folder. The files next to it are one build of it. If they don't work on your Herdr, or you want it different, build it again from here.

## What you see

- **Sidebar Files panel** (`368px` default width, resizable from `280px` to `900px`, `10px` radius, `1px` border in `t.border`, `t.background` fill, `13px` text in `t.foreground`):
  - **Header bar (`42px` high, `14px` horizontal padding, `1px` bottom border):** `20px` `←` back button when viewing a file or linked Markdown (`t.muted`), `"Files"` in semibold, truncated relative path or root folder basename on the right (`12px`, `t.dim`), optional `22×22px` `⇅` **File Transfer** handoff button (`t.surface`, `t.border`, `5px` radius, shown only when `mods/file-transfer/mod.json` exists), and a segmented `Preview | Raw` switch (`2px` padding, `6px` radius, `t.surface` frame, active pill `t.selected` + `t.foreground`, inactive `t.muted`, `11px` text) for Markdown and HTML/SVG files.
  - **File tree (`6px` padding, vertical scrollbar):** `28px` rows indented `8 + depth * 18` px, `7px` hover highlight (`t.hover`), `12px` chevron (`t.dim`), `14px` folder/file icon (`t.muted`), truncated filename, and right-aligned `11px` git status badge (`A` in `t.ansi2`, `D`/`U` in `t.ansi1`, `M` in `t.blocked`).
  - **HTML/SVG sub-toolbar (`28px` high, `10px` horizontal padding, `3px` gap, `1px` bottom border, `t.background`):** rendered below the `42px` header while previewing `.html`, `.htm`, or `.svg`. Includes history `‹`/`›` (shown once navigation history exists), `↻` reload, `⤢` expand to split pane, `❐` expand to overlay window, `↗` open in external browser, and right-aligned network policy pill (`🔒 Offline [count]` in `t.muted` or `t.blocked` when external requests were blocked; `🌐 Online` in `t.selected` + `t.foreground`). At widths `< 520px`, zoom (`− 100% +`) and theme toggle (`☀`/`☾`) collapse into a `⋯` overflow popup button, and the policy pill shortens to `🔒 [count]` / `🌐`.
  - **Image sub-toolbar (`28px` high, `10px` horizontal padding, `4px` gap, `1px` bottom border, `t.background`):** rendered below the `42px` header for `.png`, `.jpg`, and `.jpeg`. Holds a segmented `Fit | 100%` switch, `− <pct>% +` zoom controls, `⤢` split pane, `❐` overlay window, `↗` open in OS viewer, and right-aligned truncated metadata (`W×H · size`, `11px`, `t.dim`).
- **Standalone Split Pane & Overlay Window** (`previewMode: "pane"` or `"window"`, `window` sized to `0.84 × 0.88` with `key: "my-files-preview"`):
  - Single **`36px` header bar** (`10px` horizontal padding, `6px` gap, `1px` bottom border, `t.background`) with optional `←` return button when viewing a linked `.md` file, breadcrumb (`root › path`, `12px`, `t.muted`), `Preview | Raw` switch (HTML/SVG/Markdown), HTML/SVG or image controls (with `⤢` in overlay window, `❐` in split pane), policy pill or image metadata, and `✕` close button in the overlay window.
- **Preview & viewer stages:**
  - **Markdown `Preview`:** scrollable `14px`-padded `TextView.markdown` (selectable text, clickable links).
  - **Source / `Raw`:** read-only syntax-highlighted `Editor` (`12px` mono, ANSI tokens `t.ansi1`–`t.ansi6`, `t.dim`).
  - **HTML/SVG `Preview`:** full-bleed stage (`#1e1e1e` dark / `#ffffff` light) rendering daemon-captured PNG/JPEG frames via `image(framePath).size_full()`, reflecting page cursor styles (`pointer`, `text`, `grab`, `grabbing`, `not-allowed`, `crosshair`, `ew-resize`, `ns-resize`). When hibernated at the session cap, a centered `t.popover` badge (`28px` high, `6px` radius, `1px` `t.border`) reads `"Paused (session limit) · Click to resume"`.
  - **HTML/SVG fallback & error states:** centered card (`max_w(440)`, `14px` padding, `8px` radius, `t.surface`, `1px` `t.border`) offering `View Raw Source` (`t.solid` / `t.solid_foreground`) plus either `Simple HTML Preview` (when no local Edge/Chrome is found, rendering a `26px` banner + `TextView.html` without CSS/JS/SVG) or `Retry`.
  - **PNG/JPEG viewer:** `t.canvas` backdrop centering the native `image()` over an `8px` checkerboard (`#1a1a1a`/`#262626` dark, `#f0f0f0`/`#dcdcdc` light) painted via `window.paint_path` + `Background.checkerboard` when available. Error cards (`max_w(420)`) offer `Retry`.
- **Context & overflow popup menu (`kind: "popup"`, `210px` wide, `320px` max height, `6px` padding, `t.popover`, no outer `.border_1()`):** `30px` rows (`6px` radius, `t.hover`) for `Copy`, `Reload`, `Open in Browser`, plus `Zoom` (`− <pct>% +`) and `☀ Light Mode` / `☾ Dark Mode` (inline when narrow or standalone in the `⋯` overflow popup).

## How it behaves

- **Location & state tracking:** Follows the focused terminal pane's live `cwd` (`panes()[i].cwd`), falling back to `spaces()[i].folder` and supporting remote SSH machines (`on: space.machine`). Per `(space, machine, cwd)` snapshots remember expanded folders, open file, and view state in memory.
- **File classification (`classifyPreviewKind`):** `.md`/`.markdown`/`.mdx` → Markdown; `.html`/`.htm` → interactive HTML; `.svg` → wrapped standalone SVG in the HTML preview engine; `.png`/`.jpg`/`.jpeg` → native raster image viewer; everything else → read-only syntax-highlighted text.
- **Markdown preview & links:** Opens in `Preview` by default with `Preview | Raw` toggle. Clicking `#anchor` or empty links is ignored; `http://`, `https://`, and `mailto:` open in the OS browser; relative workspace links resolve `.` and `..` (including percent-encoded slashes), reject traversal above root, and open target files or expand/reveal directories.
- **Interactive HTML/SVG preview:**
  - Starts or attaches to a shared loopback Node daemon (`html-preview-daemon.mjs --ensure`) that launches one headless local Chromium-based browser over zero-dependency CDP and serves each session from its own per-session `127.0.0.1:<ephemeral>` jailed asset server (git repo root when inside a repo, otherwise the opened folder).
  - Forwards left/right clicks, serialized coalescing drags (tracking via window mouse move/up so sliders keep dragging outside the stage, always flushing the final move coordinate before release, and skipping cursor eval / settle screenshots mid-drag), hover moves (`80ms`), scroll wheel, and keyboard input; resizes are debounced `120ms`.
  - Toolbar controls and focused shortcuts: `Ctrl/Cmd+C` copies browser text selection; `Ctrl/Cmd+R` or `F5` reloads clearing cache; `Ctrl/Cmd+=`/`+`, `-`, `0` step/reset zoom across `[50, 75, 90, 100, 110, 125, 150, 175, 200]%`; `Alt+Left`/`Right` navigate history; `Escape` closes the overlay window.
  - **Offline/Online policy:** Defaults to `🔒 Offline`, blocking external `http(s)`/`ws(s)` requests and incrementing the blocked badge count. Toggling `🌐 Online` allows public external requests and reloads. Loopback and RFC 1918 / IPv6 private/ULA/link-local targets outside the session origin are always blocked even when Online. Clicking `↗` opens the live session URL in the OS browser while the preview stays open in Herdr (still enforcing CSP when Offline); closing the preview or Herdr immediately stops its asset server.
  - **Links inside HTML/SVG:** External links open in the OS browser; relative `.md`/`.markdown`/`.mdx` links switch inline to Markdown preview with a `←` return button; relative HTML/SVG links navigate inside the session with `‹`/`›` history.
  - **Expansion & coexistence:** `⤢` pauses the sidebar session, returns the sidebar to the tree, and runs `pane.split { direction: "right", mod: "my-files", props }` so multiple independent Split Panes coexist and restore across Herdr restarts. `❐` opens/updates the single draggable `my-files-preview` overlay window.
  - **Lifecycle:** Pauses screencasting when the window is hidden, the tab is inactive, or `Raw` mode is selected; resumes automatically when visible again. Caps active browser tabs at `6` (hibernating **paused** sessions first, then oldest `lastUsedAt`, then `createdOrder`) and closes idle sessions after `300,000ms` while Herdr is running. Closing a preview (`←`, switching files, closing a split pane or overlay window) immediately closes its session, asset URL, and temp frames. Closing Herdr (sidebar `close(cx)`) immediately calls `/shutdown` so all asset servers, headless browser processes, temp frames, and the daemon lockfile are torn down with no post-close grace window.
- **Native PNG/JPEG viewer:** Fetches PNG/JPEG images (local, WSL, and remote) via daemon `/media/fetch` into `appHome()/data/my-files-preview/`, parses PNG `IHDR` and JPEG `SOF0`/`SOF1`/`SOF2` dimensions, caches up to `16` files / `64 MiB` LRU, opens standalone image `↗` in the OS viewer via `openPathInOsViewer` (`rundll32`/`open`/`xdg-open`), and supports `Fit | 100%`, zoom `[25, 50, 75, 100, 125, 150, 200, 300, 400]%`, `Ctrl`/`Cmd`+Wheel zoom, and clamped left-drag pan.
- **Auto-reload:** Uses `watchFolder(root)` for local directories (ignoring writes inside `data/my-files-preview/`) and polls every `10,000ms` for remote files and standalone images.
- **Optional File Transfer handoff:** Checks `mods/file-transfer/mod.json` via `readTextFile` and `shared("file-transfer.status")`. Clicking `⇅` writes `{ side, endpoint, path, ts }` to `shared("file-transfer.launch")` and focuses the active space's `file-transfer` tab or opens its overlay window.

## Built from

- **Single dual-role mod**, `mods/my-files/`:
  - `main.js` — `View` handling all roles via `props()`: sidebar (`previewMode` unset), split pane (`previewMode: "pane"`), overlay window (`previewMode: "window"`), and popup menu (`previewMenu: true`, `menuKind: "context" | "overflow"`).
  - `mod.json` — `{ "place": "none", "cloned_from": { "name": "files", "version": "0.1.14" } }`.
  - `helpers.js` — pure classification, zoom/pan/pointer mapping, path normalization, offline/private-host policy, CSP builder, PNG/JPEG dimension parser, frame/media eviction, breadcrumb, and shortcut helpers (zero `"herdr"` / `"gpui-kit"` imports).
  - `html-client.js` — Bearer-authenticated loopback HTTP client (`createHtmlPreviewClient`) calling `/health`, `/session/open`, `/session/:id/{resize,mouse,wheel,key,copy,zoom,theme,navigate,policy,reload,pause,resume,next-frame,stat,mark-external-browser,close}`, `/media/fetch`, and `/shutdown`.
  - `html-preview-daemon.mjs` — loopback Node daemon (`--ensure <lockfile> --frames-dir <dir>`, internally spawning `--serve <lockfile> [--frames-dir <dir>]`), exclusive `.starting` startup lock + lockfile lifecycle, 6-session hibernation (paused first, then oldest `lastUsedAt`, then `createdOrder`), per-session FIFO input serialization (`/mouse`, `/wheel`, `/key`), rolling 16-frame atomic writes (`s<id>-f<seq>.png|jpg`), idle watchdog, and clean shutdown.
  - `asset-store.mjs` — per-session jailed HTTP asset server, symlink/traversal containment, WSL2 case-sensitive containment, SVG wrapper, remote POSIX `hc exec` proxy (`maxRemoteConcurrency: 4`, `32 MiB` RAM cache, `16 MiB` per-asset cap), and atomic `fetchMediaToDisk`.
  - `cdp-client.mjs` — zero-dependency Chrome DevTools Protocol WebSocket client (native or `node:net` loopback fallback), browser binary discovery (`HERDR_HTML_BROWSER` override, Edge/Chrome/Chromium candidates), headless process-tree management, request interception, popup closing, and OOPIF Fetch attach.
  - `helpers.test.js` & `html-daemon.test.js` — Node unit and integration tests (`node --test`).
  - Icons: `folder.svg`, `file.svg`, `chevron-right.svg`, `chevron-down.svg`.
- **Layout integration:** Clone your layout and point the `files` block to `"content": { "mod": "my-files" }`.
- **GPUI / `gpui-base` components:** `View`, `div`, `svg`, `image`, `Background.checkerboard`, `PathBuilder.fill`, `v_flex`, `h_flex`, `Editor`, `EditorState`, `TextView.markdown`, `TextView.html`.
- **Herdr APIs:** `spaces`, `panes`, `focused`, `exec`, `readTextFile`, `watchFolder`, `theme`, `settings`, `window`, `appHome`, `checking`, `shared`, `setShared`, `openOverlay`, `closeOverlay`, `props`, `run`.
- **External commands executed:**
  - `powershell -NoProfile -Command ... Get-ChildItem ...` (Windows) or `sh -c ...` (macOS/Linux/remote POSIX) for directory listing.
  - `git -C <root> rev-parse --show-toplevel` (locally, via `hc exec --on <machine>`, or via `wsl.exe`) and `git --no-optional-locks -c core.fsmonitor=false status --porcelain=v1 -z --no-renames --untracked-files=all` for git markers and jail-root discovery.
  - `node html-preview-daemon.mjs --ensure <lockfile> --frames-dir <dir>` to start or reuse the local preview daemon (internally spawning `node html-preview-daemon.mjs --serve <lockfile> [--frames-dir <dir>]`).
  - Local headless Chromium browser (`msedge.exe` / `chrome.exe` / `microsoft-edge` / `google-chrome` / `chromium` / `chromium-browser`, or `HERDR_HTML_BROWSER`).
  - `taskkill /PID <pid> /T /F` (Windows) for headless browser process-tree cleanup.
  - `wsl.exe` (Windows) for WSL path `git -C <root> rev-parse --show-toplevel`, file reads, and stat fallbacks.
  - `hc exec --on <machine> -- sh -c ...` to stat and read files from remote POSIX hosts (using `python3` or pure-POSIX fallback with base64 framing).
  - `rundll32 url.dll,FileProtocolHandler` (Windows), `open` (macOS), or `xdg-open` (Linux) when clicking external links, HTML/SVG `↗`, or standalone image `↗` (`openPathInOsViewer`).

## Watch out

- **External-process, network & filesystem disclosure (tell users before installing):**
  - Spawns a local background `node` HTTP daemon on `127.0.0.1` authenticated with a random Bearer token stored in `appHome()/data/my-files-preview-daemon.json`, plus one loopback HTTP asset server per active HTML/SVG session.
  - Spawns a local headless Microsoft Edge / Google Chrome / Chromium process with a temporary user-data directory (deleted on close) and sRGB flags, cleaned up with `taskkill` on Windows (or `SIGTERM` on POSIX).
  - When previewing files on a remote POSIX SSH host, runs `hc exec --on <machine>` (up to `4` concurrent calls) and caches bytes in RAM (`32 MiB`); when previewing WSL paths from Windows, falls back to `wsl.exe` for `git`, reads, and stats. `/media/fetch` caches all PNG/JPEG images (local, WSL, and remote) on disk under `appHome()/data/my-files-preview/` (LRU capped at `16` files / `64 MiB`).
  - Writes rolling PNG/JPEG screencast frames (`16` newest per session, with an aged anchor layer in the viewer to prevent decode flashes) under `appHome()/data/my-files-preview/` and cleans them up on session close/shutdown.
  - Only makes outbound internet requests when the user explicitly toggles `🌐 Online` or clicks an external link; loopback, link-local (`169.254.0.0/16`, `fe80::/10`), `0.0.0.0/8`, and RFC 1918 / IPv6 private hosts outside the session origin remain blocked even when Online.
  - Launches `rundll32`/`open`/`xdg-open` for external URLs, HTML/SVG `↗`, or standalone image `↗` (`openPathInOsViewer`), `powershell`/`sh` for directory listing, `wsl.exe` for Windows-to-WSL fallback, `taskkill` for Windows browser cleanup, and `git -C <root> rev-parse --show-toplevel` / `git status` for jail-root detection and status badges.
- **Platform & environment limits:**
  - Remote **Windows** host HTML/SVG/image preview is unsupported in v1 (surfaces a clear error banner with `View Raw Source`).
  - If no local Edge/Chrome/Chromium binary exists (and `HERDR_HTML_BROWSER` is unset), interactive preview falls back to a banner offering `View Raw Source` or `Simple HTML Preview` (`TextView.html`, no CSS/JS/SVG).
  - Never edit Herdr's shipped `mods/files` or `layouts/main.json`; clone first (`herdr-app do layout.clone '{"name":"main","as":"main-md"}'`).
  - Never put `.size_full()` on a `kind: "popup"` root or `.flex_1().min_h(0)` inside it; keep popup menus intrinsically sized (`.w_full().max_h(320).overflow_y_scrollbar()` without an outer `.border_1()`).
  - Tree bounds: `500` entries/folder, `5,000` total, `depth <= 40`. Text/Raw bounds: `400,000` chars; binary files with `\0` are rejected. Daemon control body limit: `2 MiB`. Per-asset limit: `16 MiB`. Active browser session cap: `6`.
  - Cold headless browser launch takes a few seconds before the first frame appears. On Windows, verify `watchFolder` reload behavior for sub-assets referenced by query-string or sidecar `.js` files; clicking `↻` or pressing `Ctrl+R` always clears cache and reloads immediately.

## Done when

- `node --test ./my-files/mods/my-files/helpers.test.js ./my-files/mods/my-files/html-daemon.test.js` passes (run on Windows `node.exe` too so real Edge/Chrome headless integration tests execute instead of skipping).
- `herdr-app check <mod-folder>` prints `check passed` and exits `0` (run from native Windows PowerShell/CMD on Windows, not headless WSL2 interop if your environment blocks it).
- `herdr-app status` reports zero `my-files` or layout errors.
- Markdown files render in `Preview`, toggle cleanly to `Raw`, follow relative/external links safely, and roll back failed folder probes.
- Interactive HTML and standalone SVG files render in the `368px` sidebar (Option A 2-row toolbar, `⋯` overflow below `520px`, crisp diacritics and SVG), expand to independent `⤢` split panes (single `36px` toolbar, restore across restart) and the `❐` overlay window (`Esc` closes), support clicks/slider drags/text copy/zoom/theme/right-click menu, enforce `🔒 Offline` blocking and `🌐 Online` toggle, and respect `↗` CSP grace.
- Standalone `.png`/`.jpg`/`.jpeg` files open in the native viewer with `Fit | 100%`, `Ctrl/Cmd`+Wheel zoom, left-drag pan, and transparency checkerboard.
- Closing preview sessions and letting the daemon shut down leaves zero stale frame files under `appHome()/data/my-files-preview/`, removes the daemon lockfile, and leaves no orphaned Node or headless browser processes.
