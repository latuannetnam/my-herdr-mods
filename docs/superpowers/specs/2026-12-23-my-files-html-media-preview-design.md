# `my-files` Interactive HTML, SVG & Image Preview — Design Specification

- **Date:** 2026-12-23
- **Status:** Approved
- **Target Repository:** `my-herdr-mods` (Herdr community mod package)
- **Mod Name:** `my-files`

---

## 1. Intent & Why

Developers using Herdr frequently inspect static HTML artifacts, interactive explainers, standalone SVG diagrams, and PNG/JPG charts generated inside a project folder — including folders living on remote SSH machines (`on: space.machine`) or inside WSL2. Today, `my-files` renders Markdown (`.md`, `.markdown`, `.mdx`) natively via `TextView.markdown`, while `.html`, `.htm`, `.svg`, `.png`, and `.jpg`/`.jpeg` files fall back to a read-only source editor or `"Binary file · no text preview"`.

This enhancement extends `my-files` so users can preview and **directly interact with** static HTML documents (CSS Grid, responsive `@media` breakpoints, inline JavaScript buttons, `<input type="range">` sliders, dynamic inline `<svg>` charts such as `docs/learning/factory.html`), standalone `.svg` files, and native `.png`/`.jpg`/`.jpeg` images right inside Herdr — matching Edge/Chrome render fidelity without requiring any browser or font installation on remote hosts.

The core engineering approach follows the established, zero-dependency local Node.js HTTP daemon + Bearer-token lockfile pattern already used by `file-transfer` in this repository.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals

1. **Edge/Chrome-Grade Visual Fidelity (`.htm`, `.html`, `.svg`):** Render using the user's locally installed Edge or Chrome (`--headless=new`) with OS system fonts, sRGB color profile (`--force-color-profile=srgb`), HiDPI `deviceScaleFactor` (max `2x`), **JPEG q90** streaming during active drag/scroll (~20–30fps), and **lossless PNG** capture `120 ms` after interaction stops (and immediately for initial loads, clicks, reloads, resizes).
2. **Real In-Panel Interactivity & Navigation:** Support clicking buttons, dragging `<input type="range">` sliders smoothly (even when the pointer leaves element bounds), hover states with CSS cursor feedback, scroll wheel scrolling, **drag-to-select text + `Ctrl+C` clipboard sync**, a compact **right-click popup menu** (`Copy`, `Reload`, `Open in Browser`, plus Zoom & `☀/☾` when narrow), **page zoom (`50%–200%`)**, **`prefers-color-scheme` (`☀/☾`, Light default)**, focused preview shortcuts (`Ctrl+C`, `Ctrl+R`/`F5`, `Ctrl+=/−/0`, `Alt+←/→`, `Esc`), and **relative workspace link navigation** with auto-shown `‹ ›` Back/Forward history (`.html`/`.htm`/`.svg` stay in-place; `.md`/`.markdown`/`.mdx` switch to Markdown preview).
3. **Native Zero-Re-Encoding Image Preview (`.png`, `.jpg`, `.jpeg`):** Serve original image bytes directly to GPUI's `image()` renderer with `Fit | 100%` toggle, zoom `−`/`+` (25%–400%), **`Ctrl+Wheel` zoom**, **left-drag pan when zoomed >100%**, subtle dark checkerboard transparency backdrop, and pixel-dimension + file-size readout.
4. **Remote Host & WSL2 Static File Support (Local Browser Execution):** Run the headless Edge/Chrome process **locally** on the desktop running `herdr-app`. Serve static HTML files and relative project assets from local native disks, WSL2 guest paths, or remote POSIX SSH machines (`on: machine`, max 4 concurrent `hc exec` fetches) through a jailed local asset server with short-lived per-session RAM caching.
5. **Single-Mod Dual-Role Presentation (Option A + Responsive Density):**
   - **Sidebar (`368px` default, `< 520px` narrow mode):** 2-row toolbar — `42px` header (`← Files`, truncated filename, `Preview | Raw` toggle) + `28px` action strip (`↻`, `⤢`, `❐`, `↗`, `🔒`, plus `⋯` overflow popup for Zoom `−/100%/+` and `☀/☾`; `‹ ›` appear only when navigation history exists).
   - **Split Pane (default expand action):** Every click on `⤢ Split` opens a **new independent Split Pane** via `pane.split` so multiple files can be viewed side by side (the sidebar pauses its preview and returns to the file tree). Wide panes (`≥ 520px`) show all controls on a single `36px` toolbar row with breadcrumb path. Split Panes auto-restore after Herdr restart from saved `props`, pause automatically in inactive tabs, and cap active concurrent Chromium sessions at **`6`** (hibernating the oldest idle session and auto-resuming seamlessly on return).
   - **Overlay Window (secondary expand action):** Draggable `kind: "window"` overlay (`84% × 88%`, `key: "my-files-preview"`) reusing its window slot and remembering position.
   - **Open in Browser (`↗`):** Opens the session's `127.0.0.1:<sessionPort>/` proxied URL in the OS default browser for native 60fps interactions or DevTools.
6. **Offline-Safe by Default:** Block external network/CDN requests via CDP `Fetch.enable` by default, display a blocked-request count badge when external requests are intercepted, and provide a 1-click toggle (`🔒 Offline` ↔ `🌐 Online`) per session.
7. **Auto-Reload on File Change:** Reuse `my-files`'s existing `watchFolder` + 10s poll to automatically reload open HTML/SVG/image previews (and clear the session's asset cache) whenever the file changes on disk.
8. **Zero Dependencies & Non-Invasive Compatibility:** Zero `npm` dependencies, pure testable ES modules (`node --test`), full preservation of existing Markdown preview, git status marks, and optional `file-transfer` (`⇅`) integration.
9. **Files up to 16 MiB in Preview Mode:** HTML/SVG preview reads directly through the daemon (not limited by `herdr.d.ts`'s 1 MiB `readTextFile` cap); `Raw` mode stays bounded to `400,000` characters via `boundFileText`.

### Non-Goals (v1)

- Proxying or executing requests against live APIs or dev servers running on remote hosts (scope is strictly static files inside the workspace folder).
- Full browser chrome inside Herdr (address bar, tabs, bookmarks, DevTools panel, persisted cookies/logins).
- Native 60fps video or WebGL playback inside GPUI. Continuous drag/scroll frames stream at ~20–30fps and snap to lossless PNG upon settle; `↗ Browser` covers native 60fps use cases.
- In-place HTML/SVG/image editing inside the preview surface.

### Anti-Goals

- Render quality visibly softer or color-shifted compared to opening the same file in Edge/Chrome (e.g., 1x blurry scaling, JPEG chroma subsampling on static text/diacritics, missing local fonts).
- Triggering Herdr mod hot-reload loops by writing frame or media cache files inside `mods/`.
- Leaving orphaned Node daemon or headless Edge/Chrome processes, or leaking unbounded cached PNG/image files on disk.
- Allowing path traversal (`..` or symlinks escaping the workspace `root`) or exposing the user's real browser cookies/profiles to untrusted HTML files.
- Regressing existing `my-files` directory browsing, Markdown preview, or optional `file-transfer` launch handoff.

---

## 3. Constraints (Herdr & Platform)

1. **No Native WebView in `gpui-kit`:** Herdr mods cannot embed WebView2, WKWebView, or Chromium views directly. `gpui-base`'s `TextView.html(id, html)` does not support `<style>`/CSS, `<script>`, inline `<svg>`, or interactive form controls (`<button>`, `<input type="range">`).
2. **Per-Mod Sandbox:** Herdr forbids relative imports across sibling mods (`../file-transfer/...` fails at runtime). All roles (sidebar browser, Split Pane viewer, Overlay Window viewer) live inside `mods/my-files/` (Single-Mod Dual-Role pattern branching on `props()`).
3. **`image(relPath)` Resolution & Hot-Reload Safety:** GPUI `image(path)` resolves relative to `appHome()`. Writing dynamic preview frames and cached remote images under `<appHome>/data/my-files-preview/` keeps writes outside `mods/`, preventing hot-reload loops. *(Verified in the mandatory Phase 1 Spike Gate on live Windows Herdr; fallback location if `data/` is ever disallowed by `image()` is the hidden folder `mods/my-files/.preview-cache/`, which Herdr ignores for hot-reload.)*
4. **Coordinate Scaling & Lifecycle Hooks:**
   - `on_size_change` reports `{ width, height }` and pointer events report `local_position` in **logical window pixels**; divide by `settings().zoom || 1` before mapping to CSS pixels.
   - `async close(cx)` has a strict **250 ms** deadline; cleanup requests must use a short abort timeout (`<= 180 ms`).
   - Pause CDP screencast and long-polling whenever `window()?.visible === false` or when the preview is hidden (`Raw` mode, tree view, closed).
   - Guard daemon startup inside `init()` with `if (checking()) return;` so `herdr-app check` never spawns background processes.
5. **Split Pane Close Behavior:** `pane.split` only forwards explicit `props` (it does not inject `props().pane`). Therefore:
   - In **Overlay Window** mode, the header `✕` calls `closeOverlay(props().overlay)`.
   - In **Split Pane** mode, closing uses Herdr's native pane header close button or calls `run("pane.close")` when the viewer pane holds focus (omit any broken `✕` that assumes `props().pane` exists).
6. **External Process Constraints:** Local `exec()` runs with a bounded timeout and 8 MiB output cap; never stream raw multi-megabyte binary frames through `exec()` stdout. All CDP communication, static asset proxying, and frame writing happen inside the local Node.js daemon queried over `127.0.0.1` HTTP via `fetch()`.

---

## 4. User Decisions vs. Agent Calls

### Confirmed User Decisions

| Area | Decision |
| :--- | :--- |
| **Expand action (`⤢`)** | Each click on `⤢ Split` opens a **new independent Split Pane** beside the terminal for side-by-side multi-file viewing; also offers reusable **Overlay Window** (`❐`) and **Open in Browser** (`↗`). |
| **External CDN / network policy** | **Offline-safe by default** (block external requests); include a 1-click toggle to allow external CDN resources when needed. |
| **Supported file types** | `.htm`, `.html`, `.svg`, `.jpg` (`.jpeg`), and `.png` (in addition to existing `.md`, `.markdown`, `.mdx`). |
| **Remote host preview** | Support static HTML and sibling project assets living inside project folders on **remote POSIX hosts** (Linux/macOS/WSL) in v1; remote Windows deferred with clear notice. |
| **Render engine placement** | Local headless Edge/Chrome running on the `herdr-app` desktop host (no browser/fonts required on remote hosts; static files only, no remote API proxying). |
| **Quality & zoom** | Visual fidelity matches Edge/Chrome via **JPEG q90** during active drag/scroll + **lossless PNG** capture `120 ms` after settle, plus **page zoom (`50%–200%`)**. |
| **Color scheme (`prefers-color-scheme`)** | **Light by default** (matches Edge/Chrome and avoids breaking pages with no explicit background), with quick **`☀/☾`** toggle per session. |
| **Selection & context menu** | Drag-to-select text + **`Ctrl+C`** clipboard sync, plus compact **right-click popup menu** (`Copy`, `Reload`, `Open in Browser`, plus Zoom/`☀/☾` when narrow). |
| **Toolbar density & sidebar layout** | **Option A:** Two rows in sidebar (`42px` header + `28px` action strip). Narrow width (`< 520px`) keeps core buttons (`↻`, `⤢`, `❐`, `↗`, `🔒`) and puts Zoom + `☀/☾` into `⋯` popup & right-click menu; wide width (`≥ 520px`) shows all controls on one `36px` bar. |
| **Multi-pane lifecycle & restart** | Split Panes auto-restore after Herdr restart from saved `props`; inactive-tab panes pause automatically; cap concurrent active Chromium sessions at **`6`** (oldest idle session hibernates and auto-reloads on return). |
| **Relative links & history** | Relative `.html`/`.htm`/`.svg` links navigate in-place with auto-shown **`‹ ›`** Back/Forward buttons; relative `.md` links switch to Markdown preview. |
| **Image viewer & SVG** | `.png`/`.jpg`/`.jpeg` support `Fit | 100%`, `−/+`, **`Ctrl+Wheel` zoom**, and **left-drag pan** when zoomed >100%; standalone `.svg` shares the HTML toolbar. |
| **Auto-reload & shortcuts** | Auto-reload immediately when file changes on disk. Focused preview intercepts `Ctrl+C`, `Ctrl+R`/`F5`, `Ctrl+=/−/0`, `Alt+←/→`, and `Esc` (closes Overlay Window); all other keys pass through to Chromium. |

### Agent Calls (Architectural Defaults — Reviewable)

- **Per-Session Loopback Origin (`127.0.0.1:<sessionPort>/`):** Serve each preview session on its own ephemeral loopback port rather than a shared port with a `/s/<sessionToken>/` path prefix. This fixes root-relative asset URLs (`/style.css`, `/assets/app.js`), isolates origins (`localStorage`, cookies, Service Workers) across untrusted HTML files, and eliminates cross-tab scripting when opened in the OS browser.
- **CSP-Backed Offline Parity for `↗ Browser`:** In addition to CDP `Fetch.enable`, inject a response `Content-Security-Policy` header when `allowExternal === false` so clicking `↗ Browser` respects `🔒 Offline` as well. Browser-opened sessions extend the daemon's idle grace window to **15 minutes** after the last request to that session port so tabs stay alive after closing the Herdr preview.
- **Path-Jail `root` Boundary:** When the focused pane's `cwd` sits inside a git repository, anchor the static-asset jail to the **git repository root** (so `../shared/style.css` works when `cwd` is a subdirectory like `docs/learning/`); otherwise anchor to the pane's `cwd`.
- **Remote Host OS Scope (v1):** Remote static asset fetching supports **POSIX remote hosts** (Linux/macOS/WSL) via `hc exec --on <machine> -- sh -c ...` using POSIX-portable `cd -P`/`pwd -P` canonicalization (falling back to `python3` if present, avoiding GNU-only flags) and base64-safe binary framing. Remote **Windows** hosts are deferred from v1 and return a clear unsupported-remote notice (local Windows hosts remain fully supported).
- **Session Ownership on Expand (`⤢ Split` / `❐ Window`):** Each `View` owns its own `sessionId`. Expanding from the sidebar **pauses the sidebar's live preview and returns it to the file tree** (avoiding duplicate Chromium tabs). Overlay Window reuses `key: "my-files-preview"`. Every click on `⤢ Split` spawns a new independent Split Pane (`pane.split`). Active Chromium sessions are capped at **`6`** across all views; opening a 7th hibernates the oldest idle session (closing its CDP target while preserving its URL/history/zoom/theme/root/path) and transparently re-opens it on resume/interaction.
- **Remote Asset Concurrency Cap:** Limit parallel `hc exec --on <machine>` asset fetches to **4 concurrent calls per session** to avoid saturating SSH channels on pages with many small assets.
- **WebSocket & Loopback Gating:** In `🔒 Offline` mode, block external `http:`, `https:`, `ws:`, and `wss:` requests (only the session's own `127.0.0.1:<sessionPort>`, `data:`, and `blob:` are allowed). Even in `🌐 Online` mode (for external CDNs/fonts), keep **other loopback and RFC 1918 private-network hosts** (`localhost`, `127.0.0.1`, `[::1]`, `10.x`, `172.16–31.x`, `192.168.x`) blocked so untrusted HTML cannot probe local services.
- **Daemon Stat/Hash Change Detection:** For open `.html`/`.htm`/`.svg` previews, detect entry-file edits via the daemon (`mtime`/size/hash check) instead of re-reading up to 1 MiB through `readTextFile` on every 10s poll. On local folders, `watchFolder` events also clear the session asset cache and trigger reload when sibling assets (`.css`/`.js`/`.png`/`.svg`) change; on remote folders, the 10s poll checks the entry file and manual `↻` clears the full sibling cache.
- **Settled PNG + Fast Drag Frames:** Stream fast JPEG/PNG frames during active drag or scroll (~20–30fps) and automatically capture a **lossless PNG** frame `120 ms` after interaction stops (and immediately after clicks, reloads, resizes, or initial loads).
- **HiDPI Scaling:** Use `deviceScaleFactor: Math.min(2, Math.max(1, baseScale * zoom))` capped at `2` (configurable later) so frames stay crisp without exploding PNG byte sizes on large monitors.
- **Rolling 3-Frame Ring Buffer:** Keep only `seq`, `seq-1`, and `seq-2` per session on disk and delete older frame files asynchronously to avoid GPUI texture-swap flicker and prevent disk buildup.
- **Remote Asset Fetching:** Fetch remote files lazily via `hc exec --on <machine> -- sh -c '...' _ <root> <relPath>` (safe argv passing, canonical containment check before reading) with a **32 MiB per-session LRU RAM cache** (16 MiB max single asset).
- **Browser Auto-Detection & Fallback:** Prefer Edge/Chrome/Chromium installed locally (with `HERDR_HTML_BROWSER` env override). If no Chromium-based browser is found, show a clear inline notice with **Open Raw** and a secondary **Static HTML (limited)** button backed by `TextView.html`.
- **Idle Daemon Shutdown:** Automatically exit the daemon, close the shared browser, delete temp user-data profiles, and clean up `<appHome>/data/my-files-preview/` after **5 minutes** of zero active sessions/requests (or **15 minutes** for sessions opened via `↗ Browser`).
- **Standalone `.svg` Wrapping:** Render bare `.svg` files through the same headless Chromium session inside a minimal neutral HTML wrapper so embedded `<style>`, `<script>`, `viewBox`, and webfonts render faithfully.

---

## 5. Architecture & Component Design

### 5.1 System Diagram

```text
┌──────────────────────────────────────────────────────────────────────────┐
│ Herdr Desktop (GPUI) — mods/my-files/main.js                             │
│  • Sidebar (368px, Option A: 42px + 28px)                                │
│  • Split Pane / Overlay Window (36px single header, full width ≥730px)   │
│  • HTML/SVG Stage: image("data/my-files-preview/s1-f42.png")             │
│      - on_size_change        ─► POST /session/:id/resize (debounced)     │
│      - mouse down/up/drag    ─► POST /session/:id/mouse (33ms drag)      │
│      - scroll_wheel          ─► POST /session/:id/wheel                  │
│      - key down/up           ─► POST /session/:id/key                    │
│      - long-poll (visible)   ◄─ GET  /session/:id/next-frame?after=<seq> │
│  • Image Stage (.png/.jpg): image("data/my-files-preview/media-...")     │
│      - Fit | 100%, zoom −/+ (25%–400%), checkerboard backdrop            │
└───────────────┬──────────────────────────────────────────▲───────────────┘
                │ HTTP + Bearer token (127.0.0.1)          │ Atomic PNG/JPG
                ▼                                          │ in appHome()/data/
┌──────────────────────────────────────────────────────────────────────────┐
│ Local Helper Daemon — mods/my-files/html-preview-daemon.mjs (Node.js)    │
│  1. Lifecycle & Auth: lockfile (0600), Bearer token, 5-min idle watchdog │
│  2. Per-Session Static Asset Server: http://127.0.0.1:<sessionPort>/     │
│     • Isolated origin per session (root-relative URLs + CSP offline)     │
│     • Local native disk (fs + realpath jail inside root)                 │
│     • Local WSL2 (\\wsl.localhost\<distro>\... with wsl.exe fallback)    │
│     • Remote POSIX SSH (hc exec --on <machine> + containment check       │
│       + 32 MiB LRU RAM cache per session)                                │
│  3. Headless Chromium Controller (cdp-client.mjs, 0 npm deps)            │
│     • Shared Edge/Chrome (--headless=new, --force-color-profile=srgb)    │
│     • Isolated BrowserContext per session (ephemeral temp profile)       │
│     • Fetch.enable offline gate (blocks external URLs when offline)      │
│     • Page.startScreencast + 120ms lossless PNG settle capture           │
│  4. Media Fetcher (/media/fetch)                                         │
│     • Copies original PNG/JPG bytes atomically to data/my-files-preview/ │
│     • Parses natural width/height directly from PNG/JPEG headers         │
└──────────────────────────────────────────────────────────────────────────┘
```

### 5.2 Daemon Lifecycle, Lockfile & Security

- **Startup:** Lazily launched on the first HTML, SVG, or image preview using:
  `exec("node", [daemonScript, "--ensure", lockfilePath], { timeout: 10000 })`
  (identical convention to `file-transfer/mods/file-transfer/transfer-daemon.mjs`).
- **Lockfile:** `<appHome>/data/my-files-preview-daemon.json` written atomically with mode `0600`, containing `{ pid, port, token, version, startedAt }`.
- **Control API Authentication:** Every control endpoint on the daemon's main port requires `Authorization: Bearer <token>` compared with `crypto.timingSafeEqual`.
- **Per-Session Asset Origin:** Each preview session binds its own ephemeral loopback HTTP server at `http://127.0.0.1:<sessionPort>/` (serving only that session's jailed `root`). Root-relative URLs (`/assets/app.js`, `/style.css`) resolve cleanly, and untrusted HTML files never share `localStorage`, cookies, or Service Workers with each other.
- **Browser Isolation:** One shared headless browser process per daemon; one fresh incognito `Target.createBrowserContext()` per preview session; launched with a dedicated temp `--user-data-dir` so personal cookies, history, extensions, and saved logins are never touched.
- **Process Hygiene:**
  - Idle watchdog shuts down the daemon and removes temp profiles/frames after `5 minutes` with no active sessions or requests (`15 minutes` grace period after `↗ Browser` is invoked on a session port).
  - On Windows, browser teardown uses `taskkill /PID <pid> /T /F` (same helper pattern as `file-transfer`) to avoid orphaned renderer subprocesses.
  - Re-launching `--ensure` verifies `/health` and matching `DAEMON_VERSION`; stale lockfiles are replaced cleanly.

### 5.3 Control HTTP API Contract

| Endpoint | Request Body / Query | Response |
| :--- | :--- | :--- |
| `GET /health` | — | `{ ok, version, pid, browserPath, browserAvailable, activeSessions, uptimeMs }` |
| `POST /session/open` | `{ root, path, on, wslDistro, width, height, dpr, allowExternal, colorScheme?, zoomPercent? }` | `{ sessionId, previewUrl, framePath, seq, width, height, title, currentPath, blockedExternal, cursor, colorScheme, zoomPercent, canGoBack, canGoForward }` |
| `POST /session/:id/resize` | `{ width, height, dpr }` | `{ ok, seq, framePath, width, height }` |
| `POST /session/:id/mouse` | `{ type: "down"\|"up"\|"move", button, buttons, x, y, clickCount, modifiers }` | `{ ok, cursor }` |
| `POST /session/:id/wheel` | `{ x, y, deltaX, deltaY, modifiers }` | `{ ok }` |
| `POST /session/:id/key` | `{ type: "down"\|"up", key, code, text, modifiers }` | `{ ok }` |
| `POST /session/:id/copy` | — | `{ ok, text }` (reads `window.getSelection().toString()`) |
| `POST /session/:id/zoom` | `{ zoomPercent }` (`50..200`) | `{ ok, zoomPercent, seq, framePath }` |
| `POST /session/:id/theme` | `{ colorScheme: "light"\|"dark" }` | `{ ok, colorScheme, seq, framePath }` |
| `POST /session/:id/navigate` | `{ action: "back"\|"forward"\|"path", path? }` | `{ ok, seq, framePath, currentPath, title, canGoBack, canGoForward, markdownPath? }` |
| `POST /session/:id/policy` | `{ allowExternal }` | `{ ok, allowExternal, blockedExternal }` |
| `POST /session/:id/reload` | `{ clearCache, path? }` | `{ ok, seq, framePath, currentPath, title, blockedExternal }` |
| `POST /session/:id/pause` | — | `{ ok, hibernated? }` |
| `POST /session/:id/resume` | — | `{ ok, seq, framePath, currentPath, title, canGoBack, canGoForward }` |
| `GET /session/:id/next-frame` | `?after=<seq>&timeout=20000` | `{ changed, seq, framePath, width, height, quality: "lossless"\|"fast", cursor, currentPath, title, blockedExternal, canGoBack, canGoForward, hibernated?, externalClickUrl?, markdownPath? }` |
| `POST /session/:id/stat` | — | `{ ok, changed, mtimeKey, size }` (checks entry file without pulling full content) |
| `POST /session/:id/mark-external-browser` | — | `{ ok, previewUrl, expiresInMs }` (extends session idle grace to 15 min) |
| `POST /session/:id/close` | — | `{ ok }` |
| `POST /media/fetch` | `{ root, path, on, wslDistro, cacheKey? }` | `{ relPath, width, height, bytes, mime, mtimeKey }` |
| `POST /shutdown` | `{ force? }` | `{ ok }` |

### 5.4 CDP Client & Frame Capture Pipeline (`cdp-client.mjs`)

- **Zero-Dependency WebSocket:** Uses built-in `globalThis.WebSocket` when available (Node 22+), with a minimal RFC 6455 loopback client over `node:net` as fallback for Node 18/20.
- **Browser Auto-Detection Order:**
  1. `process.env.HERDR_HTML_BROWSER` (if set and executable)
  2. Windows: Edge (`msedge.exe` in Program Files x86 / Program Files), Chrome (`chrome.exe`), Chromium
  3. macOS: Google Chrome, Microsoft Edge, Chromium (`.app/Contents/MacOS/...`)
  4. Linux: `microsoft-edge`, `google-chrome`, `chromium`, `chromium-browser`
- **Launch Flags:**
  `--headless=new`, `--remote-debugging-port=0`, `--force-color-profile=srgb`, `--hide-scrollbars`, `--no-first-run`, `--no-default-browser-check`, `--disable-background-timer-throttling`, `--disable-renderer-backgrounding`, `--disable-gpu-sandbox` (Linux only if needed), `--user-data-dir=<tempDir>`.
- **Emulation:** `Emulation.setDeviceMetricsOverride({ width, height, deviceScaleFactor: dpr, mobile: false })`, `Emulation.setEmulatedMedia({ features: [{ name: "prefers-color-scheme", value: colorScheme }] })` (defaults to `"light"`), and CSS/device page zoom (`zoomPercent` in `[50, 75, 90, 100, 110, 125, 150, 175, 200]` applied via CDP `document.documentElement.style.zoom` or Chromium page zoom factor while keeping pointer coordinates aligned).
- **Two-Stage Crisp Frame Pipeline:**
  - **Active stream:** `Page.startScreencast({ format: "jpeg", quality: 90, maxWidth, maxHeight, everyNthFrame: 1 })` emits immediate frames only when Chromium paints changed pixels (0 frames & 0 disk writes when idle).
  - **Lossless settle capture:** Every screencast frame, mouse release, click, resize, reload, or initial page load schedules a debounced **`120 ms` `Page.captureScreenshot({ format: "png" })`**. Because PNG is lossless, all static views and settled interactive states render with zero compression artifacts.
  - **Atomic write & ring GC:** Write to `<frame>.tmp`, `rename` to `s<sessionId>-f<seq>.<ext>` inside `<appHome>/data/my-files-preview/`, keep the latest 3 frames (`seq`, `seq-1`, `seq-2`), and unlink older frames asynchronously.
- **Offline Gate & Link Handling:**
  - Enable `Fetch.enable` matching all requests (`*`). Allow `http://127.0.0.1:<sessionPort>/*`, `data:`, and `blob:` unconditionally.
  - **Private/loopback block (always active):** Always block requests targeting other loopback or RFC 1918 private hosts (`localhost`, `127.0.0.1` on any other port, `[::1]`, `10.x`, `172.16–31.x`, `192.168.x`) so untrusted HTML cannot probe local services — even in `🌐 Online` mode.
  - When `allowExternal === false`, fail all other `http:`, `https:`, `ws:`, and `wss:` requests with `Fetch.failRequest({ errorReason: "BlockedByClient" })`, increment `blockedExternal`, and deduplicate blocked origins for tooltip/UI display. Also attach a matching `Content-Security-Policy` header on HTML/SVG responses from the session HTTP server so `↗ Browser` enforces the same offline boundary.
  - Intercept top-level `window` navigation to external `http:`/`https:` URLs (never auto-navigating on load); report `externalClickUrl` on the next-frame response so `my-files` opens it via the OS browser (`rundll32`/`open`/`xdg-open`).
  - Relative navigation within `http://127.0.0.1:<sessionPort>/*` updates `currentPath` in the response so the header filename/breadcrumb follows the navigated page.
- **Cursor Feedback:** Inject a minimal, non-invasive read-only helper (or evaluate `getComputedStyle(document.elementFromPoint(x, y)).cursor`) on throttled mouse moves so the daemon returns `cursor` and GPUI applies `.cursor_pointer()` over buttons, sliders, and links.
- **SVG Wrapper Mode:** When opening a standalone `.svg`, the asset proxy serves a clean HTML wrapper containing `<meta charset="utf-8">` and the SVG centered at intrinsic size / responsive `max-width: 100%; max-height: 100%` against a subtle neutral checkerboard background (preserving embedded `<style>`, `<script>`, and fonts inside the SVG).

### 5.5 Asset Proxy & Remote Host Resolution

All requested relative paths pass through a strict **path-jail normalizer** before touching local disk or remote commands:

1. Reject null bytes, empty paths, URL schemes, and absolute paths outside the session prefix.
2. Decode percent-encoding safely (twice if needed to block double-encoding) and normalize `.` and `..`; reject any path that escapes above `root`.
3. **Local native (`on === null`, no WSL):** Resolve with `fs.realpath`, verify the resolved path stays inside `realpath(root)`, infer MIME type from extension.
4. **Local WSL2 (`on === null`, `settings().wsl` set, POSIX `root`):** Map to `\\wsl.localhost\<distro>\<path>` and read via `fs` (fallback to `wsl.exe -d <distro> -- sh -c ...` if UNC access fails), enforcing the same containment check.
5. **Remote SSH (POSIX hosts, `on !== null`, e.g., `remote-box`):**
   - Execute via `hc exec --on <machine> -- sh -c '<script>' _ <root> <relPath>` using argv (zero string interpolation into shell syntax), capped at **4 concurrent remote fetches per session**.
   - The remote shell script canonicalizes both `<root>` and the parent/target path using POSIX-portable `cd -P`/`pwd -P` (or `python3 -c 'import os,sys; ...'` when available, avoiding GNU-only `realpath`/`readlink -f` flags), verifies `<target>` stays inside `<canonicalRoot>/`, rejects files larger than `16 MiB`, and emits base64-encoded bytes with a small metadata header (`size`, `mtime`) for binary safety across `hc exec`.
   - Remote Windows hosts are out of scope for v1 and return an explicit error message suggesting opening the file locally or via `Raw`.
   - Store fetched assets in a per-session **LRU RAM cache** (`32 MiB` total cap per session, `16 MiB` single-file cap). Clear the cache on explicit `↻` reload or when change detection triggers a reload.
   - Missing optional assets (e.g., `/favicon.ico`) return `404` cleanly without failing page load.

### 5.6 Native Image Preview (`.png`, `.jpg`, `.jpeg`)

- When a `.png`, `.jpg`, or `.jpeg` file is clicked:
  - Skip starting Chromium completely for this file (daemon's `/media/fetch` still works even if no Chromium browser is installed).
  - Fetch original raw bytes from local disk, WSL2, or remote `hc` into `<appHome>/data/my-files-preview/media-<hash>-<mtimeKey>.<ext>` via atomic write.
  - Parse natural `{ width, height }` directly from PNG IHDR or JPEG SOF markers (pure JS helper, zero deps).
  - Keep a bounded cache of recent media previews (e.g., max 16 files / 64 MiB under `data/my-files-preview/media-*`, LRU pruned).
  - Render directly using GPUI `image(relPath)` on a dark checkerboard container with:
    - `Fit` (scales cleanly preserving aspect ratio inside the stage) vs `100%` (actual pixel size, scrollable in both axes).
    - `−` / `+` zoom buttons (`25%`, `50%`, `75%`, `100%`, `125%`, `150%`, `200%`, `300%`, `400%`).
    - Read-only dimension and size readout (e.g., `1280×720 · 142 KB`).

---

## 6. UI & Interaction Specification (`mods/my-files/main.js`)

### 6.1 Sidebar Mode (`368px` default — Option A, Approved)

- **Header bar (`42px`, `14px` horizontal padding, `1px` bottom border):**
  - `←` back button (`20px`, `t.muted`) | `"Files"` (semibold) | truncated filename (`12px`, `t.dim`) | optional `⇅` File Transfer button (existing behavior) | `[Preview | Raw]` pill toggle for `.md`/`.markdown`/`.mdx`/`.htm`/`.html`/`.svg` (omitted for `.png`/`.jpg`/`.jpeg` which are binary).
- **Sub-toolbar (`28px`, `10px` horizontal padding, `1px` bottom border, `t.background`):**
  - For **HTML / SVG (`Preview` mode)** when width **`< 520px`** (default sidebar `368px`): `‹ ›` (only when history exists) · `↻` · `⤢` · `❐` · `↗` · `⋯` (overflow popup containing Zoom `−/100%/+` and `☀/☾`) · right-aligned `🔒` / `🌐` pill (shows count e.g. `🔒 2` when blocked).
  - For **HTML / SVG (`Preview` mode)** when width **`≥ 520px`**: `‹ ›` (only when history exists) · `↻` · `−` `<zoom>%` `+` · `☀/☾` · `⤢` · `❐` · `↗` · right-aligned `🔒 Offline` / `🌐 Online` pill.
  - For **PNG / JPG**: `[Fit | 100%]` · `−` `<zoom>%` `+` · `⤢` · `❐` · `↗` · right-aligned `<W>×<H> · <size>`. Supports **`Ctrl+Wheel` zoom** and **left-drag pan** when zoomed `> 100%`.
- **Preview stage:**
  - Fills remaining height (`flex_1().min_h(0)`), attaches `.id(...)` + `.on_size_change(...)` + `.track_focus(this.previewFocus)`.
  - At `368px` sidebar width, responsive HTML files like `factory.html` (`@media (max-width: 730px)`) naturally render in 1 column.

### 6.2 Split Pane & Overlay Window Modes (Single-Mod Dual-Role)

- Activated when `props()` contains `{ previewMode: "pane" | "window", root, path, on, allowExternal? }`.
- Uses a **single `36px` header bar** matching the approved mockup:
  - Breadcrumb path (`project › docs › learning › factory.html`) truncated gracefully on the left.
  - Controls on the right: `‹ ›` (when history exists) · `[Preview | Raw]` (for HTML/SVG) · `↻` · `−` `<zoom>%` `+` · `☀/☾` · `❐` (only in Split Pane) or `⤢` (only in Overlay Window) · `↗` · `🔒 Offline` pill · `✕` (Overlay Window only — calls `closeOverlay(props().overlay)`).
  - When a Split Pane is resized narrower than `520px`, automatically collapse Zoom + `☀/☾` into the `⋯` overflow popup (matching the sidebar narrow mode).
  - Dragging empty space in Overlay Window drags the window naturally; interactive buttons stop propagation (`cx.stop_propagation()`).
- **Split Pane launch:**
  Expanding from the sidebar pauses the sidebar preview and returns the sidebar to the file tree, then always calls `run("pane.split", { direction: "right", mod: "my-files", props: { previewMode: "pane", root, path, on, allowExternal, colorScheme, zoomPercent } })` so multiple files can be opened side by side. Split Panes are saved with their tab by Herdr and automatically re-open their preview after restart (pausing automatically while their tab is inactive).
- **Overlay Window launch:**
  Expanding from the sidebar pauses the sidebar preview and returns the sidebar to the file tree, then calls `openOverlay({ mod: "my-files", kind: "window", key: "my-files-preview", width: 0.84, height: 0.88, props: { previewMode: "window", root, path, on, allowExternal, colorScheme, zoomPercent } })`.

### 6.3 Input Forwarding & Timing Rules

- **Coordinate mapping:** `cssX = Math.max(0, Math.round(e.local_position.x / zoom))`, `cssY = Math.max(0, Math.round(e.local_position.y / zoom))`, where `zoom = Number(settings().zoom) || 1`. Clamp coordinates to stage dimensions.
- **Click & drag:**
  - `on_mouse_down("left")`: focus `this.previewFocus`, set `this.dragging = true`, send `mouse` `down`.
  - `on_window_mouse_move`: while `this.dragging && e.pressed_button === "left"`, send `mouse` `move` throttled to **`33 ms`** (~30fps). If `e.pressed_button !== "left"`, cancel drag and send `mouse` `up`.
  - `on_window_mouse_up("left")`: clear `this.dragging`, send `mouse` `up`.
  - Passive `on_mouse_move` (not dragging): send `mouse` `move` throttled to **`80 ms`** to drive `:hover` styles and cursor feedback.
- **Scroll wheel:** `on_scroll_wheel` sends `wheel` with normalized `deltaX`/`deltaY` (matching Chromium's scroll direction convention; verify sign during Phase 1 spike on Windows).
- **Right-click popup menu:** `on_mouse_down("right")` opens a compact `kind: "popup"` overlay rendered by `my-files` (`props().previewMenu`) with `Copy`, `Reload`, `Open in Browser` (plus `Zoom −/100%/+` and `☀/☾` when stage width `< 520px`). Same dual-role popup handles the `⋯` overflow button.
- **Keyboard:** When focused, intercept `Ctrl+C` (`POST /session/:id/copy` -> `cx.write_to_clipboard(text)`), `Ctrl+R`/`F5` (reload), `Ctrl+=`/`Ctrl+-`/`Ctrl+0` (zoom in/out/reset), `Alt+ArrowLeft`/`Alt+ArrowRight` (back/forward), and `Escape` (close Overlay Window). Forward all other keys (`ArrowLeft`/`ArrowRight`/`ArrowUp`/`ArrowDown`, `Tab`, `Enter`, `Space`, `Backspace`, printable characters, modifier flags) to CDP `Input.dispatchKeyEvent`.
- **Resize:** `on_size_change` debounces **`120 ms`** before calling `POST /session/:id/resize`.
- **Pause/Resume:** When `window()?.visible === false`, switching to `Raw`, going back to the tree, or switching spaces, send `POST /session/:id/pause` and abort the active long-poll. Resume cleanly on visibility return.
- **Error & Fallback States:**
  - **No Chromium browser installed:** Inline notice explaining Edge/Chrome is required for full HTML/SVG fidelity, with buttons `View Raw Source` and `Simple HTML Preview` (`TextView.html`).
  - **Remote / read error:** Clear error banner with `Retry` and `View Raw` (when readable).
  - **Daemon startup failure:** Inline error showing stderr reason and `Retry` (never crashes the `my-files` panel or breaks directory browsing).

### 6.4 State Preservation & Auto-Reload

- Extend the existing `this.saved` map per `(space, machine, cwd)` key to remember `{ folders, file, viewMode, allowExternalByPath }`.
- When `watchFolder` (local) or the 10s poll (remote) fires:
  - For `.html`/`.htm`/`.svg`: on local folders, any change event under the workspace calls `POST /session/:id/reload` with `{ clearCache: true }` (handling both entry-file and sibling CSS/JS/image edits). On remote folders, call lightweight `POST /session/:id/stat` on the entry file and reload only when `mtimeKey` or `size` changed (manual `↻` forces a full reload + sibling cache clear).
  - For `.png`/`.jpg`/`.jpeg`: re-run `/media/fetch` with updated `cacheKey` (only swapping the image when `mtimeKey` changes).
  - Preview mode works up to `16 MiB` even when `readTextFile` refuses files over `1 MiB`; switching to `Raw` falls back to bounded `400,000`-character text preview.

---

## 7. File Structure & Packaging

```text
my-files/
├── RECIPE.md                    # Updated 6-section brief incl. external process disclosure
├── preview.png                  # Updated screenshot captured via `herdr-app shot` + sanitized
└── mods/
    └── my-files/
        ├── main.js              # Existing tree/MD/FT + HTML/SVG/Image + Dual-Role viewer
        ├── helpers.js           # Pure helpers (path classification, path jail, coord math, PNG/JPEG dims, frame GC)
        ├── helpers.test.js      # Node unit tests (`node --test`)
        ├── html-client.js       # Fetch client for html-preview-daemon (same style as file-transfer/daemon-client.js)
        ├── html-preview-daemon.mjs  # Detached HTTP daemon, asset proxy, media fetcher, idle watchdog
        ├── cdp-client.mjs       # Zero-dep CDP WebSocket client + browser launcher + screencast manager
        ├── html-daemon.test.js  # Integration tests (path jail, offline gate, mocked remote hc, CDP click/slider)
        ├── mod.json             # Unchanged `{ "place": "none", ... }`
        └── *.svg                # Existing icons + any tiny toolbar icons if needed
```

**Gallery Packaging Rules:** No `layouts/` folder, no committed `gpui-kit.d.ts` / `herdr.d.ts` / `jsconfig.json`, no cross-mod imports, and all real machine/user names kept out of tests, docs, and screenshots.

---

## 8. Verification, Spike Gate & Testing Plan

### Phase 1 — Live Windows Spike Gate (Mandatory Before Full UI Wiring)

Run a quick throwaway check on the live Windows Herdr app to confirm two platform assumptions before building the full UI:
1. `image("data/my-files-preview/spike-f1.png")` loads cleanly from `appHome()/data/` and updates immediately without triggering a `my-files` hot-reload when renamed from `f1` to `f2`. *(If blocked, switch frame root to `mods/my-files/.preview-cache/`.)*
2. Installed Windows `msedge.exe --headless=new --remote-debugging-port=0` connects via CDP, produces crisp HiDPI PNG screenshots, and dispatches click + slider drag events with acceptable latency.
3. Confirm `on_scroll_wheel` delta sign (`delta.y` positive = scroll up vs down on Windows GPUI).

### Phase 2 — Automated Tests (`node --test`)

- `helpers.test.js`:
  - `isHtmlPath`, `isSvgPath`, `isRasterImagePath`, `isMarkdownPath`, `classifyPreviewKind`
  - `mapPointerToCss` across zoom levels (`0.8`, `1`, `1.25`, `1.5`, `2`) and clamping
  - `normalizeAssetPath` blocking `..`, `\`, double-percent-encoded traversal, null bytes, and absolute escapes
  - `parseImageDimensions` for PNG (`IHDR`) and JPEG (`SOF0`/`SOF2`) buffers
  - `computeFitScale` and zoom step clamping (`25%`–`400%`)
  - `selectFramesToDelete` for the rolling 3-frame ring buffer
  - `formatByteSize` and `classifyExternalUrl`
- `html-daemon.test.js`:
  - Bearer token authentication (`401` on missing/wrong token) and per-session port origin isolation (`127.0.0.1:<sessionPort>/`)
  - Path-jail rejection (traversal + symlink escaping `root`, root-relative `/style.css` resolution inside jail)
  - Mocked remote `hc` transport: lazy asset fetch, POSIX canonicalization script behavior, LRU eviction at 32 MiB, cache clear on reload, safe argv handling for paths with spaces/quotes, base64 decoding
  - Offline policy gate: external `http`/`https`/`ws`/`wss` requests blocked and counted when `allowExternal: false`, CSP header emitted for `↗ Browser`, and other loopback/RFC 1918 hosts still blocked when `allowExternal: true`
  - Real headless browser integration test (skipped cleanly if no browser exists in CI): open a fixture matching `factory.html`, capture initial settled PNG, click preset buttons (`A`, `B`), drag a range slider, verify computed DOM values & frame bytes changed

### Phase 3 — Live End-to-End Verification on Windows Herdr

1. Sync `my-files/mods/my-files` to Windows `$HOME\.config\herdr-app\mods\my-files`.
2. Run `herdr-app check` and `herdr-app status` (zero errors).
3. Open a static interactive HTML file (like `factory.html`) from a **remote SSH / WSL** project folder:
   - Verify crisp Vietnamese text and SVG rendering in `368px` sidebar (1-column responsive layout, Option A 2-row toolbar).
   - Click `⤢ Split` and verify full 2-column layout in Split Pane beside terminal.
   - Click all 3 preset buttons and drag both sliders (including dragging pointer outside the slider box); verify live updates and sharp settled PNG.
   - Toggle `Preview | Raw` and click `↻`.
   - Open an HTML file with an external CDN reference; verify `🔒 Offline` blocks and counts it, then toggle `🌐 Online` and verify it loads.
   - Open `❐ Window` (draggable overlay) and `↗ Browser` (OS browser).
   - Edit the HTML file on disk and verify auto-reload updates the preview.
4. Open standalone `.svg`, `.png`, and `.jpg` files from local and remote folders; verify `Fit | 100%`, zoom `−`/`+`, and checkerboard transparency.
5. Close preview / quit overlay and confirm zero orphaned daemon or headless browser processes remain after timeout/close.
6. Capture a fresh sanitized `preview.png` via `herdr-app shot` + `scripts/sanitize-screenshot.mjs` and inspect visually.

---

## 9. Left to the Builder

- Exact SVG icon artwork or crisp glyphs used on the `28px` / `36px` toolbar buttons.
- Exact CSS styling of the minimal HTML wrapper for standalone `.svg` previews (neutral checkerboard opacity, padding).
- Exact keyboard code mapping table (`GPUI key` → CDP `windowsVirtualKeyCode` / `code` / `text`).
- Exact pure-Node RFC 6455 WebSocket fallback details for Node versions lacking `globalThis.WebSocket`.
- Exact error/status copy wording (concise English matching the rest of `my-files`).
