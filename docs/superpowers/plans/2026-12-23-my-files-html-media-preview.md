# `my-files` Interactive HTML, SVG & Image Preview Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extend `my-files` so users can render and interact with static `.htm`, `.html`, and `.svg` files at Edge/Chrome fidelity (including remote POSIX host project folders) and view native zero-re-encoding `.png`/`.jpg`/`.jpeg` images inside the sidebar, independent Split Panes, or a draggable Overlay Window.

**Architecture:** Keep `my-files` as a single dual-role GPUI mod (`mods/my-files/main.js`) talking over `127.0.0.1` HTTP (Bearer-token lockfile) to a zero-dependency local Node.js daemon (`html-preview-daemon.mjs`). The daemon runs one shared local headless Edge/Chrome (`--headless=new`) with isolated per-session `BrowserContext`s, serves each session from its own ephemeral loopback port (`127.0.0.1:<sessionPort>/`) with a strict path jail (local native, WSL2, or remote POSIX `hc exec`), streams JPEG q90 frames during interaction with a 120 ms lossless PNG settle capture, and fetches raw PNG/JPG bytes for GPUI's native `image()` renderer.

**Tech Stack:** Herdr GPUI (`gpui-kit`, `gpui-base`, `herdr`), Node.js ES modules (zero `npm` deps, `node --test`), local Edge/Chrome/Chromium CDP over WebSocket, `hc exec --on <machine>` for remote POSIX static files.

**Spec:** [docs/superpowers/specs/2026-12-23-my-files-html-media-preview-design.md](../specs/2026-12-23-my-files-html-media-preview-design.md)

## Global Constraints

- **Zero `npm` dependencies:** Pure Node.js built-ins + ES modules testable with `node --test`.
- **Per-mod sandbox:** All code lives inside `my-files/mods/my-files/`; zero relative imports across sibling mods.
- **No `mods/` hot-reload loops:** Write dynamic preview frames and cached remote images under `<appHome>/data/my-files-preview/` (fallback `mods/my-files/.preview-cache/` only if Task 1 spike shows `image()` refuses `data/`).
- **Lifecycle deadlines:** `async close(cx)` uses abort timeout `<= 180 ms` (Herdr enforces `250 ms`); guard daemon startup in `init()` with `if (checking()) return;`; pause screencast & long-poll when `window()?.visible === false` or in inactive tabs.
- **Coordinate scaling:** Divide `on_size_change` and `local_position` by `settings().zoom || 1` before mapping to CSS pixels; cap HiDPI `deviceScaleFactor` at `2`.
- **Crispness & storage caps:** Stream JPEG quality `90` during active drag/scroll, capture lossless PNG `120 ms` after settle, keep a rolling 3-frame ring buffer (`seq`, `seq-1`, `seq-2`) per session, cap single proxied assets at `16 MiB`, per-session LRU RAM cache at `32 MiB`, media disk cache at `16` files / `64 MiB`, concurrent active Chromium sessions at `6`, concurrent remote `hc exec` fetches at `4` per session.
- **Idle shutdown:** `5 minutes` with zero active sessions/requests (`15 minutes` grace period after `↗ Browser` is used on a session).
- **Security:** Control API requires Bearer token (`crypto.timingSafeEqual`). Always block other loopback/RFC 1918 private hosts (`localhost`, `127.0.0.1` other ports, `[::1]`, RFC 1918 `10/8`, `172.16/12`, `192.168/16` ranges) even in `🌐 Online` mode. Default `allowExternal: false` blocks external `http:`, `https:`, `ws:`, `wss:` via CDP `Fetch.enable` and matching `Content-Security-Policy` headers. Remote scope v1 is POSIX only (local Windows/macOS/Linux supported).
- **Privacy & packaging:** Use neutral placeholders (`remote-box`, `demo`, `/home/demo/project/docs/learning/factory.html`, `127.0.0.1`). Construct RFC 1918 test inputs dynamically in tests so repo privacy scanners never flag literal private IPs. No `layouts/` folder, no committed `.d.ts` or `jsconfig.json`.

## Review Focus

1. **Double-percent-encoded or symlink-escaped asset paths** (e.g. `/%2e%2e%2fsecret.txt`, symlink pointing outside git repo root) must return `403` on both local and remote POSIX proxies — pinned in Task 2 (`normalizeAssetPath`) and Task 4 (local + symlink + mocked remote jail tests).
2. **Non-1.0 Herdr zoom + HTML page zoom combined with `<input type="range">` drag leaving element bounds** must map and clamp coordinates accurately and terminate drag cleanly when `pressed_button !== "left"` — pinned in Task 2 (`mapPointerToCss`) and Task 5 (real browser slider drag test).
3. **Opening 7+ Split Panes** must hibernate the oldest idle session at the `6`-session cap without breaking active panes, and resuming the hibernated session must transparently reopen its file/history/zoom/theme — pinned in Task 5 (hibernation manager test).
4. **`🌐 Online` mode on an untrusted HTML file** requesting `http://127.0.0.1:<otherPort>/`, `http://localhost:8080/`, `http://[::1]/`, or an RFC 1918 private-network address must still be blocked (`BlockedByClient`) while public external origins pass — pinned in Task 3 (`shouldAllowRequestUrl` + `Fetch.enable` test).
5. **Remote HTML file `> 1 MiB` (e.g. `2.5 MiB`) or path containing spaces, single quotes, and UTF-8** must preview cleanly via daemon up to `16 MiB` without shell injection, while `Raw` stays truncated to `400,000` chars — pinned in Task 4 (remote argv/base64/>1 MiB test) and Task 5 (`POST /session/open`).

## File Structure

- Modify: `my-files/mods/my-files/helpers.js` — pure classification, path-jail, coordinate, zoom, PNG/JPEG dimension, media cache GC, frame ring GC, CSP/URL policy helpers.
- Modify: `my-files/mods/my-files/helpers.test.js` — unit tests for all new pure helpers.
- Create: `my-files/mods/my-files/cdp-client.mjs` — zero-dep CDP WebSocket client (Node 22 `globalThis.WebSocket` + `node:net` RFC 6455 fallback), browser auto-detection/launcher, isolated `BrowserContext`, `Fetch.enable` gate, screencast + 120 ms lossless PNG settle capture, input/copy/zoom/theme/history controller.
- Create: `my-files/mods/my-files/asset-store.mjs` — per-session loopback static HTTP server (`127.0.0.1:<sessionPort>/`), local/WSL2/remote POSIX `hc exec` readers (max 4 concurrent), git-root jail, 32 MiB LRU RAM cache, standalone `.svg` HTML wrapper, raw PNG/JPG `/media/fetch` disk cache.
- Create: `my-files/mods/my-files/html-preview-daemon.mjs` — detached `--ensure` HTTP control server, `0600` lockfile, Bearer auth, 6-session concurrency/hibernation manager, rolling 3-frame writer, idle watchdog.
- Create: `my-files/mods/my-files/html-client.js` — lightweight `fetch()` client consumed by `main.js` (same pattern as `file-transfer/mods/file-transfer/daemon-client.js`).
- Create: `my-files/mods/my-files/html-daemon.test.js` — unit & integration tests covering CDP policy, asset server/jail/remote `hc`/media fetch, daemon auth, 6-session hibernation, and real headless browser interaction (skipped cleanly if no Chromium browser is installed).
- Modify: `my-files/mods/my-files/main.js` — Single-Mod Dual-Role UI (sidebar Option A + `< 520px` `⋯` popup, independent Split Panes with restart restore & inactive-tab pause, reusable Overlay Window, right-click popup menu, HTML/SVG stage with input/copy/zoom/theme/history/auto-reload/fallback, native PNG/JPG viewer with Fit/100%/zoom/pan).
- Modify: `my-files/RECIPE.md` & `README.md` — updated documentation and external-process disclosure.

---

### Task 1: Phase 1 Live Windows Spike Gate

**Files:**
- No committed product files (temporary throwaway check under `<appHome>/data/my-files-preview/` removed after recording results in commit notes or plan progress).

**Interfaces:**
- Produces: confirmed answers to (a) whether `image("data/my-files-preview/spike-f1.png")` loads and updates without triggering hot-reload, (b) Edge `--headless=new` launch flags, HiDPI PNG sharpness, and click/slider latency, and (c) GPUI `on_scroll_wheel` `delta.y` sign on Windows.

- [ ] **Step 1: Verify local browser binary and Node version on Windows**

Run:
```bash
/mnt/c/Windows/System32/cmd.exe /c 'where msedge chrome node 2>nul & node -v' < /dev/null
```
Expected: Node version printed and at least one of `msedge.exe` / `chrome.exe` found (or located under `Program Files` / `Program Files (x86)`).

- [ ] **Step 2: Run throwaway headless Edge CDP + HiDPI PNG check**

Run a one-shot Windows `node.exe` script launching `msedge.exe --headless=new --remote-debugging-port=0 --force-color-profile=srgb --user-data-dir=<tempDir>`, loading a tiny inline HTML fixture with Vietnamese diacritics and `<button>` + `<input type="range">`, capturing a PNG at `deviceScaleFactor: 2`, clicking the button, and verifying frame bytes change. Measure elapsed ms and delete `<tempDir>` afterward.
Expected: Clean exit `0`, valid PNG header (`89 50 4E 47`), button-click causes updated frame in `< 300 ms`, zero leftover `msedge.exe` processes matching `<tempDir>`.

- [ ] **Step 3: Verify `image("data/my-files-preview/...")` hot-reload safety & wheel sign**

On Windows Herdr, check `herdr-app status` before and after writing `spike-f1.png` / `spike-f2.png` under `$HOME\.config\herdr-app\data\my-files-preview\`, verify a throwaway `image("data/my-files-preview/spike-f1.png")` renders cleanly without mod reload (if blocked, record fallback `mods/my-files/.preview-cache/`), and verify `on_scroll_wheel` `delta.y` sign (positive = scroll up vs down). Remove spike files afterward.

---

### Task 2: Pure Helpers, Path Jail, Coordinate Math & Media Parsers

**Files:**
- Modify: `my-files/mods/my-files/helpers.js`
- Modify: `my-files/mods/my-files/helpers.test.js`

**Interfaces:**
- Consumes: existing exports in `my-files/mods/my-files/helpers.js` (keep all untouched and passing).
- Produces:
  - `isHtmlPath(path: string): boolean` — matches `/\.html?$/i`
  - `isSvgPath(path: string): boolean` — matches `/\.svg$/i`
  - `isRasterImagePath(path: string): boolean` — matches `/\.(png|jpe?g)$/i`
  - `classifyPreviewKind(path: string): "markdown" | "html" | "svg" | "image" | "text"`
  - `HTML_ZOOM_STEPS = [50, 75, 90, 100, 110, 125, 150, 175, 200]`
  - `IMAGE_ZOOM_STEPS = [25, 50, 75, 100, 125, 150, 200, 300, 400]`
  - `stepZoom(current: number, dir: 1 | -1, steps: number[]): number`
  - `clampZoom(value: number, steps: number[]): number`
  - `isNarrowToolbar(widthPx: number): boolean` (`widthPx < 520`)
  - `mapPointerToCss({ localX, localY, herdrZoom, stageWidth, stageHeight }): { x: number, y: number }`
  - `normalizeAssetPath(requestPath: string): { ok: true, relPath: string } | { ok: false, reason: string }` (decodes up to 2 passes to catch double-encoding; rejects `\0`, `..` escape, leading Windows drive, scheme)
  - `isPrivateOrLoopbackHost(hostname: string): boolean` (matches `localhost`, `*.localhost`, `127/8`, `0.0.0.0`, `::1`, `::`, `fc00::/7`, `fe80::/10`, and RFC 1918 `10/8`, `172.16/12`, `192.168/16`)
  - `shouldAllowRequestUrl({ url, sessionOrigin, allowExternal }): { allow: boolean, reason: "session" | "inline" | "external-allowed" | "blocked-private" | "blocked-offline" }`
  - `buildOfflineCsp(sessionOrigin: string): string`
  - `parseImageDimensions(buf: Uint8Array, mime: string): { width: number, height: number } | null` (PNG `IHDR`, JPEG `SOF0`/`SOF1`/`SOF2`)
  - `computeFitScale({ imgW, imgH, viewW, viewH }): number`
  - `selectFramesToDelete(files: string[], keepCount?: number): string[]` (default `keepCount = 3`, sorted by numeric `-f<seq>`)
  - `selectMediaCacheToDelete(entries: { name: string, bytes: number, lastUsed: number }[], maxFiles?: number, maxBytes?: number): string[]` (default `16`, `64 * 1024 * 1024`)
  - `formatByteSize(bytes: number): string`
  - `formatBreadcrumb(root: string, relPath: string): string`
  - `buildPreviewProps({ mode, root, path, on, allowExternal, colorScheme, zoomPercent }): object`
  - `resolveShortcutAction(event: { key: string, modifiers?: { control?: boolean, platform?: boolean, alt?: boolean, shift?: boolean } }, isOverlayWindow: boolean): { type: "copy" | "reload" | "zoom_in" | "zoom_out" | "zoom_reset" | "back" | "forward" | "close_overlay" } | null`

- [ ] **Step 1: Write failing tests in `my-files/mods/my-files/helpers.test.js`**

Add tests asserting:
- `classifyPreviewKind` maps `.md`/`.markdown`/`.mdx` → `"markdown"`, `.html`/`.htm` → `"html"`, `.svg` → `"svg"`, `.png`/`.jpg`/`.jpeg` → `"image"`, `.js`/null → `"text"`.
- `normalizeAssetPath` accepts `"/docs/a%20b.html"`, `"assets/app.js?v=1#h"`, `"./sub/../style.css"` → `"style.css"`; rejects `"/%2e%2e%2fsecret.txt"`, `"/%252e%252e%252fsecret.txt"`, `"../../etc/passwd"`, `"C:\\Windows\\win.ini"`, `"foo\0bar"`. *(Review Focus #1)*
- `mapPointerToCss` divides by `herdrZoom` (`0.8`, `1`, `1.25`, `1.5`, `2`) and clamps negative / out-of-bounds coordinates into `[0, stageWidth]` / `[0, stageHeight]`. *(Review Focus #2)*
- `isPrivateOrLoopbackHost` and `shouldAllowRequestUrl`: session origin (`http://127.0.0.1:45123/a.css`) → `"session"`; `data:`/`blob:` → `"inline"`; `http://127.0.0.1:9999/`, `http://localhost:8080/`, `http://[::1]/`, and dynamically constructed RFC 1918 class-A/B/C URLs → `"blocked-private"` even when `allowExternal: true`; `https://cdn.example.com/lib.js` and `wss://ws.example.com/` → `"blocked-offline"` when `allowExternal: false`, `"external-allowed"` when `true`. *(Review Focus #4)*
- `parseImageDimensions` parses synthetic PNG `IHDR` (`1280×720`) and JPEG `SOF0` (`640×480`), returns `null` for truncated/invalid buffers.
- `computeFitScale`, `stepZoom`, `clampZoom`, `isNarrowToolbar(519) === true`, `isNarrowToolbar(520) === false`, `selectFramesToDelete` (keeps 3 newest seq), `selectMediaCacheToDelete` (evicts LRU past 16 files or 64 MiB), `formatByteSize`, `buildOfflineCsp`, `resolveShortcutAction` (`Ctrl+C`, `Cmd+C`, `Ctrl+R`, `F5`, `Ctrl+=`, `Ctrl+-`, `Ctrl+0`, `Alt+ArrowLeft`, `Alt+ArrowRight`, `Escape` only in overlay window, `ArrowDown` → `null`).

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test ./my-files/mods/my-files/helpers.test.js`
Expected: FAIL (missing exported symbols).

- [ ] **Step 3: Implement all listed pure helpers in `my-files/mods/my-files/helpers.js`**

Keep existing exports intact. Keep zero host/Node imports so `helpers.js` runs identically inside Herdr GPUI and `node --test`.

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test ./my-files/mods/my-files/helpers.test.js`
Expected: PASS (all existing + new tests green).

- [ ] **Step 5: Commit**

```bash
git add my-files/mods/my-files/helpers.js my-files/mods/my-files/helpers.test.js
git commit -m "feat(my-files): add pure helpers for HTML, SVG, and image preview"
```

---

### Task 3: Zero-Dependency CDP Client & Browser Controller

**Files:**
- Create: `my-files/mods/my-files/cdp-client.mjs`
- Create: `my-files/mods/my-files/html-daemon.test.js`

**Interfaces:**
- Consumes: `shouldAllowRequestUrl`, `HTML_ZOOM_STEPS`, `clampZoom` from `./helpers.js`.
- Produces:
  - `findBrowserBinary(env?: NodeJS.ProcessEnv, platform?: string, existsFn?: (p: string) => boolean): string | null`
  - `buildBrowserArgs({ userDataDir, platform }): string[]` (includes `--headless=new`, `--remote-debugging-port=0`, `--force-color-profile=srgb`, `--hide-scrollbars`, `--no-first-run`, `--no-default-browser-check`, `--disable-background-timer-throttling`, `--disable-renderer-backgrounding`, `--user-data-dir=...`)
  - `killProcessTree(proc): void` (`taskkill /PID <pid> /T /F` on Windows, `SIGTERM` on POSIX)
  - `class CdpConnection`: `connect(wsUrl)`, `send(method, params?, sessionId?)`, `on(event, handler)`, `close()` (uses `globalThis.WebSocket` if present, else minimal RFC 6455 loopback `node:net` client).
  - `class BrowserController`:
    - `ensureBrowser(): Promise<string | null>` (shared process, ephemeral profile dir)
    - `createPageSession({ sessionOrigin, width, height, dpr, allowExternal, colorScheme, zoomPercent, onFrame, onMeta, onExternalClick, onMarkdownLink })`: returns `PageSession`
    - `closeAll(): Promise<void>` (closes browser + deletes temp profile dir)
  - `PageSession` methods:
    - `navigate(url): Promise<{ title, currentPath, canGoBack, canGoForward }>`
    - `reload(): Promise<{ title, currentPath }>`
    - `historyMove(action: "back" | "forward"): Promise<{ title, currentPath, canGoBack, canGoForward }>`
    - `resize({ width, height, dpr }): Promise<void>`
    - `dispatchMouse({ type, button, buttons, x, y, clickCount, modifiers }): Promise<{ cursor: string }>`
    - `dispatchWheel({ x, y, deltaX, deltaY, modifiers }): Promise<void>`
    - `dispatchKey({ type, key, code, text, modifiers }): Promise<void>`
    - `copySelection(): Promise<string>`
    - `setPolicy(allowExternal: boolean): void`
    - `setColorScheme(colorScheme: "light" | "dark"): Promise<void>`
    - `setZoom(zoomPercent: number): Promise<void>`
    - `captureLosslessPng(): Promise<Buffer>`
    - `pause(): Promise<void>` (stops screencast & cancels pending settle timer)
    - `resume(): Promise<void>` (restarts screencast & triggers crisp PNG capture)
    - `getBlockedSummary(): { count: number, origins: string[] }`
    - `close(): Promise<void>` (disposes `BrowserContext`)

- [ ] **Step 1: Write failing tests in `my-files/mods/my-files/html-daemon.test.js`**

Add tests for:
- `findBrowserBinary` honors `HERDR_HTML_BROWSER` override first, falls back to platform candidates, returns `null` when missing.
- `buildBrowserArgs` includes `--headless=new`, `--force-color-profile=srgb`, `--remote-debugging-port=0`, and temp `--user-data-dir`.
- `CdpConnection` sends JSON-RPC command frames and correlates responses + events against a tiny local mock WebSocket server (RFC 6455 handshake in test).
- `shouldAllowRequestUrl` integration via `PageSession` request-policy handler: blocks `http://127.0.0.1:9999/`, `http://localhost:8080/`, `http://[::1]/`, and dynamically constructed RFC 1918 URLs even when `allowExternal === true`; blocks `https://cdn.example.com/` and `wss://ws.example.com/` when `allowExternal === false` and records count/origin. *(Review Focus #4)*
- When a real local browser is available (`findBrowserBinary()` non-null), launch `BrowserController`, load a local inline fixture, verify `setColorScheme("dark")` changes `matchMedia('(prefers-color-scheme: dark)').matches`, `setZoom(125)` updates effective zoom, `copySelection()` returns selected text, and `closeAll()` exits cleanly. (Gracefully `t.skip(...)` if no browser exists in CI.)

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test ./my-files/mods/my-files/html-daemon.test.js`
Expected: FAIL (`Cannot find module './cdp-client.mjs'`).

- [ ] **Step 3: Implement `my-files/mods/my-files/cdp-client.mjs`**

Implement `findBrowserBinary`, `buildBrowserArgs`, `killProcessTree`, `CdpConnection` (native `globalThis.WebSocket` + minimal RFC 6455 loopback fallback), `BrowserController` (reads DevTools `ws://127.0.0.1:...` URL from stderr), and `PageSession` with `Page.startScreencast({ format: "jpeg", quality: 90, ... })`, debounced `120 ms` lossless PNG settle capture, `Fetch.enable` matching `"*"` with `shouldAllowRequestUrl`, top-level external navigation interception (`externalClickUrl`), relative `.md` link interception (`markdownPath`), `Emulation.setEmulatedMedia`, `document.documentElement.style.zoom` / page zoom, and throttled cursor lookup (`getComputedStyle(document.elementFromPoint(x, y)).cursor`).

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test ./my-files/mods/my-files/html-daemon.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add my-files/mods/my-files/cdp-client.mjs my-files/mods/my-files/html-daemon.test.js
git commit -m "feat(my-files): add zero-dep CDP client and headless browser controller"
```

---

### Task 4: Per-Session Static Asset Server, Remote POSIX `hc` Proxy & Media Fetcher

**Files:**
- Create: `my-files/mods/my-files/asset-store.mjs`
- Modify: `my-files/mods/my-files/html-daemon.test.js`

**Interfaces:**
- Consumes: `normalizeAssetPath`, `buildOfflineCsp`, `parseImageDimensions`, `selectMediaCacheToDelete`, `isSvgPath` from `./helpers.js`.
- Produces:
  - `buildRemoteReadScript(): string` (POSIX-portable `sh` script using `cd -P`/`pwd -P`, optional `python3` canonicalization fallback, symlink escape check against `<root>`, `16 MiB` size cap, metadata line `SIZE:<n>\nMTIME:<m>\n` + base64 bytes; argv-safe via `_ <root> <relPath>`)
  - `buildRemoteStatScript(): string` (returns `SIZE:<n>\nMTIME:<m>` without reading file bytes)
  - `resolveJailRoot({ root, on, wslDistro, execImpl }): Promise<string>` (returns git repo root if inside a repo, else `root`)
  - `class SessionAssetServer`:
    - constructor `({ root, on, wslDistro, allowExternal, hcExecImpl, maxCacheBytes = 32 * 1024 * 1024, maxAssetBytes = 16 * 1024 * 1024, maxRemoteConcurrency = 4 })`
    - `start(): Promise<{ port: number, origin: string }>` (binds `127.0.0.1` port `0`)
    - `setAllowExternal(allow: boolean): void` (controls `Content-Security-Policy` header emitted on HTML/SVG responses)
    - `clearCache(): void`
    - `readAsset(relPath: string): Promise<{ body: Buffer, mime: string, mtimeKey: string, size: number }>` (local native, WSL2 `\\wsl.localhost\<distro>\...` with `wsl.exe` fallback, or remote POSIX `hc exec --on <machine>`)
    - `statEntry(relPath: string): Promise<{ mtimeKey: string, size: number }>`
    - `close(): Promise<void>`
  - `wrapSvgDocument(svgText: string, title: string): string` (minimal HTML wrapper with checkerboard backdrop preserving SVG styles/scripts/viewBox)
  - `fetchMediaToDisk({ root, path, on, wslDistro, cacheDir, cachePrefix, hcExecImpl }): Promise<{ relPath: string, width: number | null, height: number | null, bytes: number, mime: string, mtimeKey: string }>` (atomic `tmp -> rename`, LRU prune to 16 files / 64 MiB)

- [ ] **Step 1: Write failing tests in `my-files/mods/my-files/html-daemon.test.js`**

Add tests for:
- Local `SessionAssetServer` serves `/docs/learning/factory.html` and root-relative `/style.css` over `127.0.0.1:<sessionPort>`, emits `Content-Security-Policy` when `allowExternal: false`, omits it when `true`, and returns `403` for `/%2e%2e%2fsecret.txt`, `/%252e%252e%252fsecret.txt`, and a symlink pointing outside `root`. *(Review Focus #1)*
- Standalone `.svg` served with `?raw=1` returns `image/svg+xml`, served as page returns wrapped `text/html` containing the SVG.
- Mocked remote POSIX `hcExecImpl`: enforces max 4 concurrent in-flight fetches; handles paths with spaces, single quotes, and UTF-8 (`"docs/báo cáo '2026'/big.html"`); decodes base64 safely; previews a `2.5 MiB` HTML file cleanly and rejects a `17 MiB` file with `413`; evicts LRU entries past `32 MiB`; `clearCache()` forces re-fetch; `statEntry` returns `{ mtimeKey, size }` without fetching body. *(Review Focus #5)*
- Remote Windows host error: when `on` is set and remote `sh` fails with `"program not found"` / Windows error, returns clear error message stating remote Windows preview is deferred from v1.
- `fetchMediaToDisk` writes PNG/JPG bytes atomically, parses natural dimensions via `parseImageDimensions`, skips rewriting if same `mtimeKey`, and prunes LRU files beyond 16 entries.

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test ./my-files/mods/my-files/html-daemon.test.js`
Expected: FAIL (`Cannot find module './asset-store.mjs'`).

- [ ] **Step 3: Implement `my-files/mods/my-files/asset-store.mjs`**

Use `node:http`, `node:fs/promises`, `node:path`, `node:crypto`, and `execFile("hc", ["exec", "--on", machine, "--", "sh", "-c", script, "_", root, relPath])` (zero shell interpolation). Implement bounded semaphore (`maxRemoteConcurrency = 4`) and `Map`-based LRU cache. Enforce MIME table (`.html`/`.htm`, `.css`, `.js`/`.mjs`, `.json`, `.svg`, `.png`, `.jpg`/`.jpeg`, `.gif`, `.webp`, `.woff`/`.woff2`, `.ttf`, `.otf`, `.ico`, `.txt`).

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test ./my-files/mods/my-files/html-daemon.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add my-files/mods/my-files/asset-store.mjs my-files/mods/my-files/html-daemon.test.js
git commit -m "feat(my-files): add per-session jailed asset server and remote POSIX proxy"
```

---

### Task 5: Detached Preview Daemon, 6-Session Hibernation Manager & Client

**Files:**
- Create: `my-files/mods/my-files/html-preview-daemon.mjs`
- Create: `my-files/mods/my-files/html-client.js`
- Modify: `my-files/mods/my-files/html-daemon.test.js`

**Interfaces:**
- Consumes: `BrowserController`, `killProcessTree`, `findBrowserBinary` from `./cdp-client.mjs`; `SessionAssetServer`, `resolveJailRoot`, `fetchMediaToDisk` from `./asset-store.mjs`; `selectFramesToDelete` from `./helpers.js`.
- Produces:
  - `DAEMON_VERSION = "1.0.0"`
  - `startPreviewDaemon({ lockfilePath, framesDir, cacheRelPrefix = "data/my-files-preview", idleTimeoutMs = 300_000, browserGraceMs = 900_000, maxActiveSessions = 6, browserController?, hcExecImpl? })`: returns `{ port, token, pid, close }`
  - CLI `--ensure <lockfilePath>` (detached spawn matching `file-transfer/mods/file-transfer/transfer-daemon.mjs`, verifies `/health` + `DAEMON_VERSION`, writes `0600` lockfile atomically, prints `{ pid, port, token, version }` to stdout and flushes before exiting).
  - Full control HTTP API matching Spec Section 5.3: `GET /health`, `POST /session/open`, `POST /session/:id/resize`, `POST /session/:id/mouse`, `POST /session/:id/wheel`, `POST /session/:id/key`, `POST /session/:id/copy`, `POST /session/:id/zoom`, `POST /session/:id/theme`, `POST /session/:id/navigate`, `POST /session/:id/policy`, `POST /session/:id/reload`, `POST /session/:id/pause`, `POST /session/:id/resume`, `GET /session/:id/next-frame`, `POST /session/:id/stat`, `POST /session/:id/mark-external-browser`, `POST /session/:id/close`, `POST /media/fetch`, `POST /shutdown`.
  - `createHtmlPreviewClient({ port, token, fetchImpl? })` in `html-client.js` exposing methods corresponding 1:1 to every endpoint above (with `AbortSignal` support for `nextFrame` and `close`).

- [ ] **Step 1: Write failing tests in `my-files/mods/my-files/html-daemon.test.js`**

Add tests for:
- Missing/invalid Bearer token returns `401` on all control routes.
- Frame writer writes atomically (`tmp -> rename`) as `s<id>-f<seq>.(png|jpg)` and deletes frames older than the rolling 3-frame window (`seq`, `seq-1`, `seq-2`).
- **6-session hibernation test** (using a fake `browserController` double): open 7 sessions `s1..s7`, confirm `s1` is automatically hibernated (`hibernated: true`, CDP page closed, metadata/history/zoom/theme retained), `activeSessions === 6`, and calling `resume` on `s1` transparently re-creates its page and hibernates the next oldest idle session. *(Review Focus #3)*
- `mark-external-browser` extends session idle grace to `browserGraceMs` (`900_000` ms) while regular idle sessions shut down after `idleTimeoutMs`.
- `POST /session/open` on a real fixture matching `factory.html` (skipped cleanly if no browser binary): capture initial settled lossless PNG, click preset buttons (`A · Bán ít hơn 10%`, `B · Giảm giá 10%`), drag the range slider **beyond the right edge of the slider box**, verify computed DOM state & frame bytes changed, verify `copySelection()`, and verify clean shutdown removes temp frames. *(Review Focus #2)*

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test ./my-files/mods/my-files/html-daemon.test.js`
Expected: FAIL (`Cannot find module './html-preview-daemon.mjs'`).

- [ ] **Step 3: Implement `html-preview-daemon.mjs` and `html-client.js`**

Follow `file-transfer/mods/file-transfer/transfer-daemon.mjs` (`--ensure` lockfile handling, Bearer `timingSafeEqual`, atomic `tmp -> rename`, stdout flush callback before exit, idle watchdog) and `daemon-client.js` (`createHtmlPreviewClient`). Store active session metadata in memory (`root`, `jailRoot`, `currentPath`, `history`, `zoomPercent`, `colorScheme`, `allowExternal`, `lastUsedAt`, `externalBrowserUntil`, `hibernated`).

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test ./my-files/mods/my-files/html-daemon.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add my-files/mods/my-files/html-preview-daemon.mjs my-files/mods/my-files/html-client.js my-files/mods/my-files/html-daemon.test.js
git commit -m "feat(my-files): add preview daemon with 6-session hibernation and HTTP client"
```

---

### Task 6: `my-files` Interactive HTML/SVG Preview & Dual-Role UI

**Files:**
- Modify: `my-files/mods/my-files/main.js`

**Interfaces:**
- Consumes: `createHtmlPreviewClient` from `./html-client.js`; `classifyPreviewKind`, `isNarrowToolbar`, `mapPointerToCss`, `stepZoom`, `HTML_ZOOM_STEPS`, `formatBreadcrumb`, `buildPreviewProps`, `resolveShortcutAction` from `./helpers.js`.
- Produces: Dual-role `Files` `View` branching on `props()`:
  - **Sidebar role** (no `previewMode`, no `previewMenu`): existing tree + Markdown + optional `file-transfer` (`⇅`) preserved verbatim; adds HTML/SVG Option A 2-row toolbar (`42px` header + `28px` action strip, `< 520px` overflow `⋯` popup).
  - **Split Pane role** (`props().previewMode === "pane"`): independent viewer persisted by Herdr across restarts, single `36px` toolbar when `≥ 520px` (collapses to `⋯` when `< 520px`), auto-pauses when its tab is inactive (`!isTabActive()`).
  - **Overlay Window role** (`props().previewMode === "window"`): reusable `kind: "window"`, `key: "my-files-preview"`, `width: 0.84`, `height: 0.88`, header `✕` calling `closeOverlay(props().overlay)`.
  - **Popup menu role** (`props().previewMenu === true`): compact `kind: "popup"` overlay handling both **right-click context menu** (`Copy`, `Reload`, `Open in Browser`, plus Zoom & `☀/☾` when narrow) and **`⋯` overflow menu** (Zoom `−/100%/+`, `☀/☾`), communicating actions back via `setShared("my-files.menuAction", ...)`.

- [ ] **Step 1: Wire daemon bootstrap, session state, long-poll loop, and `close(cx)` cleanup**

- Guard startup with `if (typeof checking === "function" && checking()) return;`.
- Lazy-launch daemon via `exec("node", [daemonScript, "--ensure", lockfilePath], { timeout: 10000 })` (with `framesDir` under `<appHome>/data/my-files-preview/` or the Task 1 fallback).
- Maintain a single event-driven long-poll (`GET /session/:id/next-frame?after=<seq>&timeout=20000`) when preview is visible (`window()?.visible !== false`, active tab, `viewMode === "preview"`). Abort and call `pause()` when hidden, switching to `Raw`, leaving the file, or switching spaces.
- Implement `async close(cx)` calling `client.closeSession(sessionId)` with `180 ms` abort signal.

- [ ] **Step 2: Implement Option A sidebar toolbar, responsive `⋯` overflow, Split Pane & Overlay Window headers**

- Keep `42px` header unchanged for tree & Markdown; for HTML/SVG show `[Preview | Raw]` and `28px` action strip underneath.
- Narrow (`< 520px`): `‹ ›` (if history) · `↻` · `⤢` · `❐` · `↗` · `⋯` · right-aligned `🔒 [N]` / `🌐`.
- Wide (`≥ 520px`): `‹ ›` (if history) · `↻` · `− <zoom>% +` · `☀/☾` · `⤢` (sidebar/window) / `❐` (sidebar/pane) · `↗` · `🔒 Offline [N]` / `🌐 Online` · `✕` (window only).
- Clicking `⤢` or `❐` from sidebar pauses the sidebar preview, returns sidebar to tree, and launches either a **new** Split Pane (`run("pane.split", ...)`) or the reusable Overlay Window (`openOverlay({ ..., key: "my-files-preview" })`).
- Clicking `↗` calls `markExternalBrowser(sessionId)` and opens `previewUrl` via OS opener (`rundll32`/`open`/`xdg-open`).

- [ ] **Step 3: Wire pointer, drag, wheel, cursor, keyboard, copy, right-click menu, navigation, auto-reload & fallbacks**

- `on_size_change` debounces `120 ms` → `resize` using `zoom = Number(settings().zoom) || 1`.
- `on_mouse_down("left")` focuses `this.previewFocus`, starts `this.dragging`, sends `down`; `on_window_mouse_move` throttles drag to `33 ms` (and cancels drag if `pressed_button !== "left"`); `on_window_mouse_up("left")` ends drag and sends `up`; passive `on_mouse_move` throttles hover to `80 ms` and updates `.cursor_pointer()` when `cursor === "pointer"`.
- `on_scroll_wheel` sends wheel delta with the sign verified in Task 1.
- `on_mouse_down("right")` opens the `previewMenu` popup overlay at pointer.
- `on_key_down` / `on_key_up` check `resolveShortcutAction(event, isOverlayWindow)` first (`Ctrl+C` → `copy()` + `cx.write_to_clipboard(text)`, `Ctrl+R`/`F5` → `reload`, `Ctrl+=/−/0` → zoom, `Alt+←/→` → history navigate, `Escape` → close Overlay Window); forward all other keys to `client.key(...)`.
- Handle `externalClickUrl` (open via OS opener) and `markdownPath` (switch to Markdown preview in sidebar, or open in sidebar/tab fallback).
- Wire auto-reload: local `watchFolder` calls `reload({ clearCache: true })`; remote 10s poll calls `stat(sessionId)` and reloads only when `mtimeKey`/`size` changed; **do not** block `Preview` on `readTextFile` failure for files `> 1 MiB` (keep `Raw` mode bounded to `400,000` chars).
- Render inline fallback banners for missing Chromium browser (`View Raw Source` + `Simple HTML Preview` via `TextView.html`), remote Windows unsupported notice, and daemon/network errors (`Retry`).

- [ ] **Step 4: Run unit tests & syntax check**

Run:
```bash
node --test ./my-files/mods/my-files/helpers.test.js ./my-files/mods/my-files/html-daemon.test.js && node --check ./my-files/mods/my-files/main.js
```
Expected: All tests PASS and `node --check` exits `0`.

- [ ] **Step 5: Commit**

```bash
git add my-files/mods/my-files/main.js
git commit -m "feat(my-files): add interactive HTML/SVG preview and dual-role pane/window UI"
```

---

### Task 7: Native Raster Image Viewer (`.png`, `.jpg`, `.jpeg`)

**Files:**
- Modify: `my-files/mods/my-files/main.js`

**Interfaces:**
- Consumes: `client.fetchMedia`, `computeFitScale`, `stepZoom`, `IMAGE_ZOOM_STEPS`, `formatByteSize`, `isRasterImagePath` from `./html-client.js` and `./helpers.js`.
- Produces: Native zero-re-encoding image viewer inside `sidebar`, independent `Split Pane`, and `Overlay Window` roles (never launches Chromium for raster images).

- [ ] **Step 1: Add media loading, caching & auto-reload**

When a `.png`/`.jpg`/`.jpeg` file is opened (in sidebar, Split Pane, or Overlay Window), call `client.fetchMedia({ root, path, on, wslDistro })` to write raw bytes to `data/my-files-preview/media-*` and store `{ relPath, width, height, bytes, mime, mtimeKey }`. On `watchFolder` / 10s poll, re-call `fetchMedia` and swap image only when `mtimeKey` changes.

- [ ] **Step 2: Render image toolbar & interactive zoom/pan stage**

- Toolbar (`28px` sidebar / `36px` pane/window): `[Fit | 100%]` · `− <zoom>% +` · `⤢` / `❐` / `↗` · right-aligned `<W>×<H> · <formatByteSize(bytes)>`.
- Checkerboard backdrop behind `image(relPath)`.
- `Fit` mode computes `computeFitScale`; `100%` / manual zoom uses `IMAGE_ZOOM_STEPS` (`25%`–`400%`).
- `Ctrl+Wheel` zooms in/out around current zoom step; left-drag pans (`panX`, `panY` clamped to overflow bounds) using `on_window_mouse_move` / `on_window_mouse_up` when rendered size exceeds viewport.
- Reuse `↗` to open the image in the OS default viewer or browser.

- [ ] **Step 3: Run tests & syntax check**

Run:
```bash
node --test ./my-files/mods/my-files/helpers.test.js ./my-files/mods/my-files/html-daemon.test.js && node --check ./my-files/mods/my-files/main.js
```
Expected: All tests PASS and `node --check` exits `0`.

- [ ] **Step 4: Commit**

```bash
git add my-files/mods/my-files/main.js
git commit -m "feat(my-files): add native PNG/JPEG preview with fit, zoom, and pan"
```

---

### Task 8: Windows Deployment Verification, Sanitized Screenshot & Documentation

**Files:**
- Modify: `my-files/RECIPE.md`
- Modify: `README.md`
- Modify: `my-files/preview.png` (captured via `herdr-app shot` + sanitized)

**Interfaces:**
- Consumes: completed `my-files/mods/my-files/` package from Tasks 2–7.
- Produces: verified live Windows deployment, updated 6-section `RECIPE.md` with full external-process/network disclosure, sanitized `preview.png`, and clean `git status`.

- [ ] **Step 1: Sync `my-files/mods/my-files` to Windows Herdr config**

Copy all mod files (excluding generated `.d.ts` / `jsconfig.json`) into `/mnt/c/Users/<win-user>/.config/herdr-app/mods/my-files/`.

- [ ] **Step 2: Run `herdr-app check` (on native Windows PowerShell) and `herdr-app status`**

Expected: Both exit `0` with zero mod/layout errors.

- [ ] **Step 3: Live end-to-end interactive test checklist on Windows Herdr**

1. Open an interactive static HTML file (like `factory.html`) from a remote POSIX/WSL project folder in the `368px` sidebar → confirm crisp Vietnamese diacritics, SVG chart, Option A 2-row toolbar, `⋯` overflow containing Zoom & `☀/☾`, and responsive 1-column layout.
2. Click `⤢ Split` → confirm sidebar pauses & returns to tree, new Split Pane opens with 2-column layout and single `36px` toolbar. Open a second HTML file in sidebar and click `⤢ Split` again → confirm two independent Split Panes coexist.
3. Click preset buttons, drag sliders outside their bounds, hover buttons (cursor changes), select text + `Ctrl+C`, right-click popup menu (`Copy`, `Reload`, `Open in Browser`), toggle `☀/☾`, zoom `−/+/0`, click a relative HTML link (`‹ ›` appear) and a `.md` link.
4. Test `🔒 Offline` blocking + count badge on an external CDN fixture, toggle `🌐 Online` to load CDN, verify `↗ Browser` respects `🔒 Offline` via CSP.
5. Open `❐ Window` (draggable overlay, `Esc` closes), edit file on disk to confirm auto-reload, test a remote file with spaces/quotes and a `> 1 MiB` HTML file.
6. Test standalone `.svg` and `.png`/`.jpg` (`Fit | 100%`, `Ctrl+Wheel` zoom, left-drag pan, checkerboard).
7. Restart Herdr → confirm Split Panes auto-restore; verify zero orphaned Node or headless browser processes after closing/idle timeout.

- [ ] **Step 4: Capture & sanitize `my-files/preview.png`, update `RECIPE.md` & `README.md`**

Capture via `herdr-app shot`, crop/redact with `scripts/sanitize-screenshot.mjs` (visually inspect final `preview.png`!), update `my-files/RECIPE.md` (explicitly disclosing local Node daemon, headless Edge/Chrome, `hc exec --on <machine>`, loopback asset servers, and OS opener), and update root `README.md`.

- [ ] **Step 5: Run full test suite & privacy guard**

Run:
```bash
node --test ./my-files/mods/my-files/helpers.test.js ./my-files/mods/my-files/html-daemon.test.js ./scripts/check-sensitive.test.js && node scripts/check-sensitive.mjs --all
```
Expected: All tests PASS and `check-sensitive` reports `0 findings`. Confirm `git status` has no `.d.ts`, `jsconfig.json`, or `*.raw.png`.

- [ ] **Step 6: Commit**

```bash
git add my-files/RECIPE.md README.md my-files/preview.png
git commit -m "docs(my-files): document HTML, SVG, and image preview and refresh screenshot"
```

---

## Self-Review

- **Spec coverage:** Every confirmed decision and agent call maps to a specific task (Task 1: spike gate; Task 2: pure helpers & policy; Task 3: CDP/browser/offline/zoom/theme/copy; Task 4: per-session origin, jail, remote POSIX `hc`, SVG wrapper, media fetcher; Task 5: daemon, auth, 6-session hibernation, rolling 3-frame ring, client; Task 6: Dual-Role HTML/SVG UI, Option A, `< 520px` `⋯`, multi-Split-Pane, Overlay Window, right-click menu, shortcuts, auto-reload, fallbacks; Task 7: native PNG/JPG viewer with zoom/pan; Task 8: Windows verification, sanitized screenshot, docs).
- **Review Focus coverage:** All 5 high-risk edge cases are explicitly pinned by tests in Tasks 2, 3, 4, and 5.
- **Type & interface consistency:** `createHtmlPreviewClient` endpoints match Spec Section 5.3 and Task 5; helper names (`classifyPreviewKind`, `mapPointerToCss`, `normalizeAssetPath`, `shouldAllowRequestUrl`, `parseImageDimensions`, `selectFramesToDelete`, `resolveShortcutAction`) match across Tasks 2–7.
- **Proportion:** Concise task steps with exact signatures, constraints, and test assertions — no bloated code transcripts.
