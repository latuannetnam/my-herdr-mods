# `my-files` Mermaid Diagram Preview (Markdown + Standalone `.mmd`/`.mermaid`) — Design Specification

- **Date:** 2026-12-23
- **Status:** Approved
- **Target Repository:** `my-herdr-mods` (Herdr community mod package)
- **Mod Name:** `my-files`

---

## 1. Intent & Why

Architecture and design documents inside project folders frequently combine GFM Markdown prose, Vietnamese Unicode text, tables, and embedded Mermaid diagrams (`flowchart`, `sequenceDiagram`, `timeline`, `erDiagram`, `classDiagram`, `stateDiagram-v2`). Today, `my-files` renders Markdown via Herdr's native `TextView.markdown`, which does not render Mermaid blocks — they appear as raw fenced code text. Standalone `.mmd` and `.mermaid` files open only in the plain-text source editor.

Because `my-files` already ships a local headless Edge/Chrome preview daemon (`html-preview-daemon.mjs` + `asset-store.mjs` + `cdp-client.mjs`) supporting local disks, WSL2, and remote POSIX SSH hosts, plus `⤢ Split`, `❐ Window`, `↗ Browser`, `Preview | Raw`, `☀/☾` Light/Dark, page zoom, and immediate shutdown on Herdr exit, this design reuses that exact engine for:

1. **Markdown documents containing Mermaid blocks** (rendered as clean GFM HTML with interactive Mermaid cards matching VS Code / browser fidelity, including per-diagram zoom, pan, fit, and focus modal).
2. **Standalone `.mmd` / `.mermaid` files** (rendered directly as a full-viewport interactive Mermaid diagram with the same controls).
3. **Plain Markdown documents without Mermaid blocks** (untouched: kept on fast native `TextView.markdown` with zero daemon startup).

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals

1. **Zero Regression for Plain Markdown:** `.md`, `.markdown`, and `.mdx` files without Mermaid fenced blocks continue rendering instantaneously via native `TextView.markdown` without spawning the headless browser daemon.
2. **Rich Interactive Mermaid Preview Inside Markdown:** `.md`/`.markdown`/`.mdx` files containing one or more real Mermaid fences automatically render through the headless browser preview engine with full GFM layout (headings, tables, blockquotes, lists, task lists, inline code, links, relative project images, crisp Vietnamese typography) and interactive Mermaid cards.
3. **Standalone Mermaid Files (`.mmd`, `.mermaid`):** Open directly in full-viewport interactive Mermaid diagram preview with the same toolbar (`Preview | Raw`, `⤢ Split`, `❐ Window`, `↗ Browser`, `☀/☾`, Zoom, `🔒 Offline`).
4. **Per-Diagram Zoom, Pan, Fit & Focus Controls:** Each diagram card provides a floating top-right toolbar matching common Markdown/Mermaid viewers: **drag-to-pan** (`grab`/`grabbing`), **Zoom Out (`−`)**, **Zoom `%` reset pill**, **Zoom In (`+`)** across `[25, 50, 75, 90, 100, 125, 150, 175, 200, 250, 300, 400]%`, **Fit-to-width (`Fit`)**, and **Focus Modal (`⤢`)** full-viewport lightbox (`Esc`/`✕` to close), plus **`Ctrl/Cmd + Wheel`** zoom on the diagram without hijacking normal vertical page scrolling.
5. **External Browser Parity (`↗ Browser`):** Clicking `↗ Browser` opens the exact rendered document + interactive Mermaid diagrams + per-diagram zoom/pan controls in the user's OS default browser on `127.0.0.1:<sessionPort>/`, serving Mermaid from the same loopback origin so it works offline too.
6. **Lightweight Repository & Offline-First Runtime:** Zero `npm` dependencies and **no** ~2.7 MB minified `mermaid.min.js` blob committed to Git. Instead, download a pinned Mermaid release **once** with strict SHA-256 verification into `appHome()/data/my-files-preview/vendor/`, serve it locally from `/_herdr/mermaid.min.js`, and support `HERDR_MERMAID_JS` for air-gapped environments or offline tests.
7. **Full Light/Dark & Auto-Reload Parity:** Switching `☀/☾` re-renders Mermaid diagrams using matching Light/Dark palettes while preserving per-diagram zoom/pan state. Editing the file on disk auto-reloads immediately (and promotes a plain `.md` into interactive Mermaid preview if a Mermaid fence is added).
8. **Remote POSIX & WSL2 Support:** Inherits `asset-store.mjs`'s existing jailed local, WSL2, and remote POSIX SSH (`hc exec --on <machine>`) asset serving — no Node, browser, or Mermaid installation required on remote hosts.
9. **Graceful Error Isolation & Offline Fallback:** A syntax error in one Mermaid block displays a compact error banner + raw Mermaid source inside that card without breaking the rest of the document. If the first-time Mermaid bundle download fails offline (no cache and no `HERDR_MERMAID_JS`), the preview shows a clear fallback card with `Retry`, `View Raw Source`, a `HERDR_MERMAID_JS` hint, and (for `.md`) `Simple Markdown Preview` (native `TextView.markdown`).

### Non-Goals (v1)

- Live Mermaid text editing or split-pane code/diagram authoring inside `my-files`.
- Exporting diagrams to PNG/SVG/PDF files from the toolbar (users can open in `↗ Browser` if needed).
- Bundling third-party icon packs, KaTeX math rendering, or remote Mermaid CDN plugins (external CDNs stay blocked in `🔒 Offline` mode).
- Remote **Windows** host preview (still unsupported in v1, matching the existing HTML preview scope).

### Anti-Goals

- Committing a ~2.7 MB minified JS vendor bundle into Git (inflates clone size, diffs, and CI).
- Bypassing `🔒 Offline` CSP to fetch `mermaid.min.js` directly from a CDN inside Chromium.
- Allowing raw HTML/XSS injection from untrusted Markdown or executing arbitrary JavaScript via Mermaid click directives (`securityLevel` must stay `"strict"`).
- Capturing blank/unrendered `<pre>` placeholders on the initial lossless PNG frame before Mermaid finishes rendering its SVGs.
- Deleting the cached `vendor/mermaid-*.min.js` bundle during temp-frame cleanup or daemon shutdown.
- Breaking immediate shutdown of all asset servers and the daemon when closing `herdr-app` (preserving the no-grace-window guarantee).

---

## 3. User Decisions vs. Agent Calls

### Confirmed User Decisions

| Area | Decision |
| :--- | :--- |
| **Core UX** | Preview Mermaid diagrams inside `my-files`, zoom in/out on diagrams, and support opening in an external browser (`↗ Browser`). |
| **Plain Markdown (`.md` without Mermaid)** | Keep normal fast native preview (`TextView.markdown`) unchanged. |
| **Standalone Mermaid files** | Render standalone `.mmd` / `.mermaid` files directly as diagrams. |
| **Mermaid JS delivery** | Auto-download once silently on first Mermaid open (SHA-256 verified, cached locally outside Git, 100% offline afterward). |
| **Default color scheme** | Light default (`☀`), matching HTML preview, with `☀/☾` toggle per session. |
| **Focus Modal `Esc` in `❐ Window`** | Two-stage `Esc`: 1st `Esc` closes an open diagram Focus Modal, 2nd `Esc` closes `❐ Window`. |
| **Diagram mouse interaction** | Always drag-to-pan inside diagram cards (`grab`/`grabbing`); prose outside remains text-selectable (`Ctrl+C`); zoom via floating `− / 100% / + / Fit` buttons + `Ctrl/Cmd + Wheel` (`{ passive: false }`, calling `preventDefault()` only when `ctrlKey || metaKey`). |
| **Diagram card height** | Bounded viewport (`max-height: 520px`, `Fit` default) with internal pan when zoomed so prose below does not jump. |
| **Mode toggle** | Keep clean 2-pill `Preview | Raw` toggle for Mermaid `.md` (`Simple Markdown Preview` appears only in fallback banner on browser/Mermaid failure). |
| **Inline HTML in Markdown** | Allow safe `<br>` / `<br/>` line breaks in Markdown prose and table cells; escape all other raw HTML tags to prevent XSS. |

### Agent Calls (Architectural Defaults — Reviewable)

- **Pinned Mermaid Version & Integrity Hash:** Pin `mermaid@13.0.0` downloaded from `https://cdn.jsdelivr.net/npm/mermaid@13.0.0/dist/mermaid.min.js` (fallback: `https://unpkg.com/mermaid@13.0.0/dist/mermaid.min.js`), verified against SHA-256 `bf855332d909c8a5ec994c173e012110dea009ff1fc5d562cd736a76d4971bc5` (`2,661,855` bytes) before atomic rename into `<framesDir>/vendor/mermaid-13.0.0.min.js`.
- **Offline / Test Override (`HERDR_MERMAID_JS`):** When `env.HERDR_MERMAID_JS` is non-empty, read that local file directly and bypass the pinned SHA-256 check (enables air-gapped machines and fast deterministic unit/E2E tests using a tiny stub script). If `HERDR_MERMAID_JS` is explicitly set to a missing, unreadable, non-regular, or oversized (`> 8 MiB`) file, **fail fast immediately** with `code = "MERMAID_UNAVAILABLE"` — never fall through to cache or external CDN downloads.
- **Persistent Vendor Subdirectory:** Store the cached bundle in `<framesDir>/vendor/mermaid-13.0.0.min.js`; `cleanupAllTempFrames()` only deletes top-level `s<N>-f<N>.*` and `*.tmp` entries, preserving `vendor/` across sessions and daemon restarts.
- **Zero-Dependency GFM Markdown Parser (`markdown-mermaid.mjs`):** Implement a focused, self-contained CommonMark/GFM subset parser in pure ES module JavaScript (headings, paragraphs, thematic breaks, blockquotes, pipe tables with alignment and escaped pipes, ordered/unordered/task lists, fenced code blocks, inline code/bold/italic/strikethrough/links/images/autolinks) so the repository stays strictly zero-`npm`-dependency.
- **Strict Sanitization & Mermaid Security:** Escape all raw HTML found in Markdown text/blocks; allow only safe link/image schemes (`#anchor`, relative paths, `http:`, `https:`, `mailto:`); place Mermaid source inside `<pre class="herdr-mermaid-src" hidden>` (HTML-escaped); initialize Mermaid with `startOnLoad: false, securityLevel: "strict"`.
- **Virtual Same-Origin Bundle Route:** Serve the verified bundle from `GET /_herdr/mermaid.min.js` directly inside `SessionAssetServer` (`Content-Type: text/javascript; charset=utf-8`, `Cache-Control: private, max-age=3600`). Because it is same-origin, it passes `🔒 Offline` CSP cleanly both in headless Edge/Chrome and in `↗ Browser`.
- **In-Session `.md`-to-`.md` Navigation:** While viewing a Markdown+Mermaid session (`renderMarkdownDocs: true`), clicking a relative `.md`/`.markdown`/`.mdx` link navigates inside the same session (wrapped as styled HTML + Mermaid with `‹ ›` Back/Forward history, and works seamlessly in `↗ Browser` too). Inside raw HTML/SVG sessions (`renderMarkdownDocs: false`), in-root sidebar `.md` clicks call `show(rel, cx)` (opening the file normally, including auto-promoting Mermaid `.md`), while linked-return previews (`this.linkedMarkdownReturn` in Split Pane, Overlay Window, or outside-`this.root` sidebar links) stay in `TextView.markdown` without spawning a nested second daemon session.
- **Readiness Gate Before Initial Lossless Capture:** Rendered HTML documents set `window.__herdrMermaidReady = false` before starting Mermaid rendering and flip it to `true` once every diagram has settled (success or isolated error). `cdp-client.mjs` polls/waits up to `6000 ms` for `window.__herdrMermaidReady !== false` after `loadEventFired` on `navigate()`, `reload()`, and `historyMove()` before calling `captureLosslessPng()`.
- **Per-Diagram Focus Modal (`⤢`) & Two-Stage `Esc`:** Inside the HTML viewer, each diagram card includes a Focus Modal button that expands that single SVG full-viewport over a dimmed backdrop while keeping zoom/pan active inside the modal. The modal closes via its `✕` button, clicking its dimmed backdrop, or pressing `Esc` in all views. In `❐ Window` (overlay window), `Esc` first queries the page via `window.__herdrCloseFocusModal()`; if consumed (`true`), only the Focus Modal closes and the overlay stays open; pressing `Esc` again when no modal is open closes `❐ Window`. (No conflict with the outer Herdr toolbar's `⤢ Split` button.)
- **Markdown Auto-Detection & Promotion:** When opening a `.md`/`.markdown`/`.mdx` file in the sidebar, `main.js` reads it with `readTextFile` and runs `hasMermaidFence(text)`. When expanding to Split Pane or Overlay Window, `buildLaunchProps` passes `mermaidMarkdown: true` so the standalone view starts immediately in interactive Mermaid mode without flashing plain Markdown (and persists across Herdr restarts). If `mermaidMarkdown` is absent on a standalone `.md` open, it falls back to checking `hasMermaidFence(text)`.
- **Immediate Daemon Shutdown Preserved:** All Mermaid/Markdown preview sessions obey the exact same lifecycle as HTML/SVG previews: closing a preview closes its asset server immediately, and closing Herdr (`sidebar` `close(cx)`) shuts down the daemon and all localhost URLs with zero grace window.

---

## 4. Constraints (Herdr & Platform)

1. **Per-Mod Sandbox:** All new modules (`mermaid-bundle.mjs`, `markdown-mermaid.mjs`) live inside `my-files/mods/my-files/` — no imports from sibling mods or `node_modules`.
2. **Pure Testable Modules:** `helpers.js` and `markdown-mermaid.mjs` must never import `"herdr"` or `"gpui-kit"` so they run cleanly under `node --test` on Linux, macOS, and Windows.
3. **`readTextFile` 1 MiB Cap:** Sidebar plain-Markdown detection uses `readTextFile` (≤ 1 MiB). If a `.md` file exceeds 1 MiB or is unreadable by `readTextFile`, it stays on existing error/raw handling (unless opened explicitly with `mermaidMarkdown: true`).
4. **CSP Parity:** In `🔒 Offline` mode, `buildOfflineCsp(sessionOrigin)` already permits `'self'`, `sessionOrigin`, `data:`, `blob:`, `'unsafe-inline'`, and `'unsafe-eval'`. Serving `/_herdr/mermaid.min.js` on `sessionOrigin` requires no CSP loosening.
5. **Privacy Hygiene:** Use only neutral paths and placeholders in tests, specs, and docs (no real internal IPs, hostnames, usernames, or private file paths).
6. **HTML Preview Lessons Carried Forward:**
   - WSL2 DrvFs mapped drives (e.g., `/mnt/n/...`) cannot be opened via `\\wsl.localhost\...\mnt\n\...` from Windows Node; `asset-store.mjs`'s existing `wsl.exe` fallback handles them automatically without special casing.
   - Real-browser CI tests must use `width: 800, height: 600, dpr: 1`, `Page.bringToFront`, two `requestAnimationFrame` ticks before pointer events, `browserStartupTimeoutMs: 45_000`, and an offline stub via `HERDR_MERMAID_JS` so both `ubuntu-latest` and `windows-latest` stay deterministic.

---

## 5. Architecture & Component Design

### 5.1 File Classification & Fence Detection (`my-files/mods/my-files/helpers.js`)

Add pure helpers:

- `isMermaidPath(path)`: matches `/\.(mmd|mermaid)$/i`.
- `classifyPreviewKind(path)`: returns `"mermaid"` for `.mmd`/`.mermaid` (alongside existing `"markdown"`, `"html"`, `"svg"`, `"image"`, `"text"`).
- `hasMermaidFence(text)`: CommonMark-aware line scanner that detects real Mermaid fenced code blocks:
  - Tracks active fence character (`` ` `` or `~`) and opening fence length (`>= 3`).
  - Ignores lines indented by 4 or more spaces (or a leading tab) outside a fence.
  - While inside an outer fence (e.g., ```` ````markdown ```` or ```` ~~~~ ````), inner lines like `` ```mermaid `` are treated as literal content and do **not** trigger Mermaid mode until a matching closing fence of the same char and length `>= openingLength` (with optional trailing whitespace) appears.
  - Outside a fence, an opening fence whose info string's first whitespace-delimited token (case-insensitive) is `mermaid` returns `true` immediately.
  - Note: backtick fences do not allow backticks inside their info string per CommonMark.

### 5.2 Mermaid Bundle Manager (`my-files/mods/my-files/mermaid-bundle.mjs`)

Responsible for resolving, caching, verifying, and loading `mermaid.min.js` into memory inside the daemon:

- Exports:
  - `MERMAID_VERSION = "13.0.0"`
  - `MERMAID_SHA256 = "bf855332d909c8a5ec994c173e012110dea009ff1fc5d562cd736a76d4971bc5"`
  - `MERMAID_URLS = ["https://cdn.jsdelivr.net/npm/mermaid@13.0.0/dist/mermaid.min.js", "https://unpkg.com/mermaid@13.0.0/dist/mermaid.min.js"]`
  - `resolveMermaidBundlePath(framesDir)` → `path.join(framesDir, "vendor", "mermaid-13.0.0.min.js")`
  - `createMermaidBundleLoader({ framesDir, env, fetchImpl, timeoutMs = 20_000, maxBytes = 8 * 1024 * 1024 })` returning `{ ensureBundle(), getCachedBuffer() }`
- **Resolution order:**
  1. If `env.HERDR_MERMAID_JS` is non-empty: validate it is a regular file within `maxBytes`, read it, cache buffer in memory (for the lifetime of that loader/mtime), and return `{ buffer, source: "env" }`. Do **not** enforce the pinned SHA-256 on user/test overrides. If the path is missing, unreadable, not a regular file, or exceeds `maxBytes`, **fail fast immediately** with `code = "MERMAID_UNAVAILABLE"` and a clear message referencing `HERDR_MERMAID_JS` (never fall through to cache or CDN downloads).
  2. If `<framesDir>/vendor/mermaid-13.0.0.min.js` exists: read it and verify SHA-256 equals `MERMAID_SHA256`. If valid, cache in memory and return `{ buffer, source: "cache" }`. If corrupted/mismatched, unlink it and proceed to step 3.
  3. Deduplicate concurrent downloads via a single in-flight promise. Attempt HTTPS `GET` against `MERMAID_URLS` in order (`timeoutMs = 20_000`, aborting if streamed bytes exceed `maxBytes`). Verify SHA-256 matches `MERMAID_SHA256`; on mismatch reject and try next URL (never write unverified bytes). Once verified, write atomically (`<target>.<pid>.<rand>.tmp` → `rename`), cache in memory, and return `{ buffer, source: "download" }`.
  4. If all attempts fail, throw an Error with `code = "MERMAID_UNAVAILABLE"` and a clear message referencing offline state and `HERDR_MERMAID_JS`.

### 5.3 Zero-Dependency Markdown & Mermaid HTML Renderer (`my-files/mods/my-files/markdown-mermaid.mjs`)

Pure ES module (zero `"herdr"`, `"gpui-kit"`, or Node-only imports):

- Exports:
  - `renderMarkdownToHtml(markdownText)` → `{ html, title, mermaidCount }`
  - `wrapMarkdownMermaidDocument(markdownText, { title, mermaidScriptUrl = "/_herdr/mermaid.min.js" })` → complete HTML5 document string
  - `wrapStandaloneMermaidDocument(mermaidSource, { title, mermaidScriptUrl = "/_herdr/mermaid.min.js" })` → complete HTML5 document string
- **GFM block & inline support:**
  - ATX headings `#`–`######` with deterministic slug `id` attributes (Unicode-safe, deduplicated with `-2`, `-3`, ...).
  - Paragraphs (joining soft-wrapped lines with `<br>` or spaces cleanly).
  - Thematic breaks (`---`, `***`, `___`).
  - Blockquotes (`>`), including nested blockquotes and inline formatting inside them.
  - GFM pipe tables: header row, delimiter row (`:---`, `:---:`, `---:`), body rows, escaped pipes `\|`, text alignment via `style="text-align:..."`, wrapped in horizontally scrollable `.herdr-table-wrap`.
  - Unordered (`-`, `*`, `+`), ordered (`1.`), and task lists (`- [x]`, `- [ ]`) with nesting.
  - Fenced code blocks (`` ``` `` / `~~~`, length `>= 3`, matching closing fence):
    - If info string's first token is `mermaid` (case-insensitive): emit an interactive `.herdr-mermaid-card` container holding `<pre class="herdr-mermaid-src" hidden>...</pre>`, floating toolbar buttons, and viewport canvas.
    - Otherwise: emit `<pre class="herdr-code"><code class="language-...">...</code></pre>` with optional language badge.
  - Inline formatting: code spans (backticks), bold (`**`/`__`), italic (`*`/`_`), strikethrough (`~~`), links `[text](url)`, images `![alt](src)`, and bare `http(s)://` autolinks.
- **Security rules:**
  - Escape `&`, `<`, `>`, `"`, `'` on all text content and raw HTML tags/blocks, except safe `<br>` / `<br/>` line-break tags inside Markdown prose and table cells (no other raw HTML passthrough).
  - Sanitize link `href` and image `src`: allow relative paths, `#fragment`, `http:`, `https:`, and `mailto:` (links only; images allow relative paths, `http:`, `https:`, and `data:image/png|jpeg|gif|webp;base64,...` — never `javascript:` or `vbscript:`).
  - Render Mermaid with `mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme, fontFamily })`.
- **Interactive Mermaid Card UI (Light & Dark CSS):**
  - Clean reading layout (`max-width: 960px` centered for Markdown docs; full viewport `100vw × 100vh` for standalone `.mmd`/`.mermaid`) with `system-ui` fonts matching Edge/Chrome Vietnamese glyph rendering.
  - Light/Dark palettes driven by CSS custom properties (`@media (prefers-color-scheme: dark)`), syncing seamlessly with `my-files`'s `☀/☾` toggle via CDP `Emulation.setEmulatedMedia`.
  - **Each diagram card (`.herdr-mermaid-card`)** uses a bounded viewport (`max-height: 520px`, default `Fit` showing the full diagram) on Markdown documents so zooming a diagram pans internally without pushing prose below, and includes:
    - Floating top-right toolbar (always subtly visible on standalone, revealed smoothly / always accessible on Markdown cards so touch/headless clicks hit reliably):
      - `−` (Zoom Out)
      - `<pct>%` pill (click to reset `100%`)
      - `+` (Zoom In)
      - `Fit` (Fit diagram width inside card)
      - `⤢` (Open Focus Modal — full-viewport lightbox with same zoom/pan/fit controls; closes via `✕`, backdrop click, or `Esc` — two-stage in `❐ Window` so the 1st `Esc` closes the modal and the 2nd `Esc` closes `❐ Window`)
    - Zoom steps: `[25, 50, 75, 90, 100, 125, 150, 175, 200, 250, 300, 400]%`.
    - Drag-to-pan directly inside the diagram canvas (`mousedown`/`mousemove`/`mouseup` tracked on `window` so dragging keeps working outside the card edge; `cursor: grab` / `grabbing`). Prose outside diagram cards remains natively text-selectable (`Ctrl+C`).
    - `Ctrl/Cmd + Wheel` listener registered with `{ passive: false }` calls `preventDefault()` **only** when `e.ctrlKey || e.metaKey` to zoom around the pointer; normal wheel scrolling still scrolls the Markdown document smoothly.
    - When `prefers-color-scheme` changes at runtime, the inline script listens to `matchMedia("(prefers-color-scheme: dark)").addEventListener("change", ...)` and re-renders each diagram SVG with the matching Mermaid theme (`default` vs `dark`) while preserving each card's current zoom and pan state.
    - **Per-diagram error isolation:** Each `mermaid.render(id, src)` runs inside `try/catch`; failures replace only that card's SVG area with a compact error box showing the parser message and collapsible/readable raw Mermaid source.
    - **Focus Modal `Escape` Contract:** The page maintains `window.__herdrFocusModalOpen` (boolean) and `window.__herdrCloseFocusModal()` (returns `true` if a Focus Modal was open and closed, `false` otherwise).
    - **Readiness flag:** Sets `window.__herdrMermaidReady = false` immediately on load and sets `window.__herdrMermaidReady = true` in a `finally` block after `Promise.allSettled` across all diagram renders.

### 5.4 Daemon, Asset Server & CDP Changes

#### `my-files/mods/my-files/asset-store.mjs`
- Extend `SessionAssetServer` constructor with optional `{ mermaidBundleLoader = null, renderMarkdownDocs = false }`.
- Handle virtual same-origin route `GET /_herdr/mermaid.min.js`:
  - Calls `mermaidBundleLoader.ensureBundle()`, returns `200` with `Content-Type: text/javascript; charset=utf-8` and `Cache-Control: private, max-age=3600` (applies `no-store`? No, immutable versioned bundle within session can be `private, max-age=3600`).
  - Returns `503` plain/JSON error if bundle unavailable.
- Extend top-level HTML wrapping (when `?raw=1` is NOT set and `req.headers["sec-fetch-dest"] !== "image"` / not subresource):
  - If `isMermaidPath(norm.relPath)`: serve `wrapStandaloneMermaidDocument(buf.toString("utf8"), { title: basename })` as `text/html; charset=utf-8` with `buildOfflineCsp(origin)` when `!allowExternal`.
  - If `isMarkdownPath(norm.relPath)` AND `(this._renderMarkdownDocs || urlObj.searchParams.get("render") === "mermaid")`: serve `wrapMarkdownMermaidDocument(buf.toString("utf8"), { title: basename })` as `text/html; charset=utf-8` with `buildOfflineCsp(origin)` when `!allowExternal`.
- Relative assets referenced from wrapped Markdown (e.g., `./diagram.png`, `../shared/logo.svg`) continue flowing through the existing jailed `readAsset()` handler across local, WSL2, and remote POSIX hosts.

#### `my-files/mods/my-files/html-preview-daemon.mjs`
- Create one shared `mermaidBundleLoader` per daemon instance backed by `resolvedFramesDir` (`<framesDir>/vendor/mermaid-13.0.0.min.js`).
- Confirm `cleanupAllTempFrames(resolvedFramesDir)` only unlinks top-level files matching `SESSION_FRAME_FILE_RE` or `*.tmp` — never recurses into or deletes `vendor/`.
- In `handleOpenSession`:
  - Compute `isDocMermaid = isMermaidPath(entryRelPath) || isMarkdownPath(entryRelPath)`.
  - When `isDocMermaid`, proactively call `await mermaidBundleLoader.ensureBundle()` **before** creating a browser session; if it throws `MERMAID_UNAVAILABLE`, propagate HTTP `503` with `{ error, code: "MERMAID_UNAVAILABLE" }`.
  - Set `renderMarkdownDocs = Boolean(body.renderMarkdownDocs || isMarkdownPath(entryRelPath))` and pass both `mermaidBundleLoader` and `renderMarkdownDocs` to `SessionAssetServer` and `browserController.createPageSession(...)`.
- In `handleReload` / `handleNavigate`:
  - Preserve `renderMarkdownDocs` on the session.
  - Note: on `navigate` to a `.md` link while `session.renderMarkdownDocs === true`, keep navigating inside the Chromium session (do **not** return `markdownPath` to switch away to `TextView.markdown`).
- In `POST /session/:id/key`:
  - Return `{ ok: true, consumed: Boolean(res?.consumed) }` from `session.pageSession.dispatchKey(body)`.

#### `my-files/mods/my-files/cdp-client.mjs`
- Accept optional `renderMarkdownDocs = false` on `PageSession` and forward from `BrowserController.createPageSession`.
- In `handleFetchPaused`, only intercept same-origin `.md`/`.markdown`/`.mdx` top-level `Document` navigations into `this._onMarkdownLink(relPath)` when `!this._renderMarkdownDocs`.
- In `dispatchKey`: when `type === "down" && key === "Escape"`, evaluate `typeof window.__herdrCloseFocusModal === "function" && Boolean(window.__herdrCloseFocusModal())`; if `true`, schedule settle capture and return `{ consumed: true }` without forwarding the key. Otherwise dispatch normally and return `{ consumed: false }`.
- Add helper `_waitForMermaidReady(timeoutMs = 6000)`:
  - Evaluates `typeof window.__herdrMermaidReady === "undefined" ? null : Boolean(window.__herdrMermaidReady)`.
  - If `null` or `true`, returns immediately (zero latency for normal HTML/SVG pages!).
  - If `false`, polls every `50 ms` up to `timeoutMs` (aborting immediately on `pause()` / `close()` / epoch change) until it returns `true` or times out.
- Call `await this._waitForMermaidReady()` after `_applyZoomToCurrentDoc()` and `_readPageMeta()` (and before `captureLosslessPng()`) in `navigate()`, `reload()`, and `historyMove()`.

### 5.5 UI & Lifecycle Integration (`my-files/mods/my-files/main.js`)

- Add `this.isMermaid = false;` (for standalone `.mmd`/`.mermaid`) and `this.isMermaidMarkdown = false;` (for `.md`/`.markdown`/`.mdx` that contain Mermaid fences).
- Reuse `this.isHtml` stage/toolbar/polling/expansion machinery whenever `this.isMermaid || this.isMermaidMarkdown` (or track a helper `this.usesHtmlPreview()` returning `Boolean(this.isHtml || this.isMermaid || this.isMermaidMarkdown)` so there is no duplicated stage or shortcut logic!).
- **Sidebar file open (`show`):**
  - `.mmd` / `.mermaid`: set `this.isMermaid = true`, open daemon session directly (`renderMarkdownDocs: false`).
  - `.md` / `.markdown` / `.mdx`: read via `readTextFile` as before. Run `hasMermaidFence(bounded.text)`:
    - `false`: stay on fast native `TextView.markdown` (no daemon started).
    - `true`: set `this.isMermaidMarkdown = true`, keep `this.rawText` cached for instant `Raw` / `Simple Markdown Preview` fallback, and open daemon session with `renderMarkdownDocs: true`.
- **Standalone Split Pane / Overlay Window (`init`):**
  - `.mmd` / `.mermaid`: open daemon session directly.
  - `.md` / `.markdown` / `.mdx`: if `props.mermaidMarkdown === true`, open daemon session immediately (`renderMarkdownDocs: true`). Otherwise read via `readTextFile`; if `hasMermaidFence(text)` is true, switch seamlessly into interactive Mermaid preview.
- **`buildLaunchProps(mode)`:**
  - Include `mermaidMarkdown: true` when `this.isMermaidMarkdown` is true so `⤢ Split` and `❐ Window` open instantly into Mermaid preview and restore identically after Herdr restarts.
- **Auto-reload behavior:**
  - Plain `.md` edited on disk to add a Mermaid fence → `applyFileText` detects `hasMermaidFence` flipped `false → true`, sets `this.isMermaidMarkdown = true`, and opens the preview session (skipping auto-promotion when `this.linkedMarkdownReturn` is set so linked-return previews opened from raw HTML/SVG sessions stay in `TextView.markdown` without spawning a second daemon session).
  - Open Mermaid `.md` or `.mmd` edited on disk → clears asset cache and reloads the daemon session as usual (even if all Mermaid blocks are removed during editing, it stays cleanly rendered without flashing or destroying the tab; closing/reopening returns to plain `TextView.markdown`).
- **Fallback banner for `MERMAID_UNAVAILABLE`:**
  - `classifyHtmlError(err)` recognizes `err.code === "MERMAID_UNAVAILABLE"` → `{ kind: "mermaid_unavailable", message }`.
  - Banner displays clear offline explanation + `HERDR_MERMAID_JS` hint + buttons: `View Raw Source`, `Retry`, and (when `this.isMermaidMarkdown` and `this.rawText !== null`) **`Simple Markdown Preview`** which drops back cleanly to native `TextView.markdown`.
- **Immediate shutdown & two-stage `Esc` in `❐ Window`:** Closing any preview closes its session/asset server immediately; quitting Herdr calls `/shutdown` from sidebar `close(cx)` (existing behavior preserved). When `action.type === "close_overlay"` fires in `main.js:on_key_down`, if `(this.isMermaid || this.isMermaidMarkdown) && this.sessionId && !this.sessionPaused && this.viewMode === "preview"`, send `client.key(sessionId, { type: "down", key: "Escape", code: "Escape", modifiers: 0 })` asynchronously and call `this.closeWindowOverlay()` only when `!res?.consumed` (or on request failure); otherwise call `this.closeWindowOverlay()` synchronously as before.

---

## 6. Testing & Verification Strategy

1. **Pure unit tests (`helpers.test.js` + `markdown-mermaid.test.js`):**
   - `isMermaidPath` and `classifyPreviewKind` (`.mmd`, `.mermaid`, case-insensitivity).
   - `hasMermaidFence`: basic `` ```mermaid ``, `~~~mermaid`, uppercase `Mermaid`, info string with extra args, **negative cases**: ```` ````markdown ```` enclosing `` ```mermaid ``, 4-space indented code, plain markdown, inline `` `mermaid` ``.
   - `renderMarkdownToHtml` & wrappers: headings + deduplicated slugs, Vietnamese UTF-8 prose, GFM tables (alignment + escaped pipes), blockquotes, nested & task lists, fenced code blocks (non-Mermaid vs Mermaid), raw `<script>`/`<img onerror>` escaping, `javascript:` link blocking, relative image preservation, standalone `.mmd` wrapper, strict Mermaid init config, and presence of `window.__herdrMermaidReady` contract.
2. **Daemon, bundle & CDP integration tests (`html-daemon.test.js`):**
   - `createMermaidBundleLoader`: `HERDR_MERMAID_JS` override, fail-fast `MERMAID_UNAVAILABLE` when `HERDR_MERMAID_JS` is missing/unreadable/oversized (no CDN fallback), cached valid SHA-256 hit, simulated download + atomic write + SHA-256 match, corrupted cache / mismatched SHA-256 rejection + fallback URL, offline failure returning `MERMAID_UNAVAILABLE`, concurrent deduplication (1 download for 2 parallel callers).
   - `SessionAssetServer`: serves `/_herdr/mermaid.min.js` under `🔒 Offline` CSP; wraps `.mmd` and `.md` (only when `renderMarkdownDocs: true` or `?render=mermaid`); leaves `?raw=1` untouched; serves relative image sibling assets from jailed root.
   - `cleanupAllTempFrames`: deletes session frames while **preserving** `vendor/mermaid-13.0.0.min.js`.
   - `cdp-client.mjs`: verifies `renderMarkdownDocs: true` lets same-origin `.md` navigations continue instead of triggering `onMarkdownLink`, and verifies `_waitForMermaidReady()` waits until `window.__herdrMermaidReady === true` before `captureLosslessPng()`.
   - Real headless Edge/Chrome E2E test (using a tiny deterministic stub script via `HERDR_MERMAID_JS` so CI needs no internet access): opens a Markdown fixture with 2 Mermaid blocks (one valid, one intentionally invalid), verifies valid block renders SVG, invalid block renders isolated error box, `window.__herdrMermaidReady === true`, zoom `+`/`−`/reset updates transform scale, focus modal opens/closes with `Esc`, and light/dark switch re-renders.
3. **Privacy, Syntax & Live Herdr Verification:**
   - `node --check ./my-files/mods/my-files/main.js`
   - Full CI suite across Linux/WSL and Windows `node.exe` (including real Edge)
   - `node scripts/check-sensitive.mjs --all` (`0 findings`)
   - Live Windows Herdr: `herdr-app.exe check` (`check passed`), `herdr-app.exe status` (0 `my-files` errors), real interactive visual test on a Markdown architecture doc with multiple Mermaid diagrams, zoom/pan/modal, `⤢ Split`, `❐ Window`, `↗ Browser`, and `☀/☾`.

---

## 7. Files Planned to Change

| File | Role |
| :--- | :--- |
| `my-files/mods/my-files/helpers.js` | Add `isMermaidPath`, `hasMermaidFence`, extend `classifyPreviewKind` with `"mermaid"`. |
| `my-files/mods/my-files/mermaid-bundle.mjs` *(new)* | Pinned `mermaid@13.0.0` download/cache/SHA-256 verifier with `HERDR_MERMAID_JS` override. |
| `my-files/mods/my-files/markdown-mermaid.mjs` *(new)* | Zero-dep GFM Markdown→HTML parser, safe sanitizer, interactive Mermaid card UI, light/dark sync, focus modal, error isolation, readiness flag. |
| `my-files/mods/my-files/asset-store.mjs` | Virtual `/_herdr/mermaid.min.js` route, `.mmd`/`.mermaid` & `.md` HTML wrapping. |
| `my-files/mods/my-files/html-preview-daemon.mjs` | Shared `mermaidBundleLoader`, `renderMarkdownDocs` session flag, `MERMAID_UNAVAILABLE` error propagation, preserve `vendor/` on frame cleanup. |
| `my-files/mods/my-files/cdp-client.mjs` | `renderMarkdownDocs` navigation passthrough, `_waitForMermaidReady()` gate before initial lossless PNG capture. |
| `my-files/mods/my-files/main.js` | Plain `.md` vs Mermaid `.md` auto-routing, standalone `.mmd`/`.mermaid` support, `mermaidMarkdown` launch prop, auto-reload promotion, `MERMAID_UNAVAILABLE` fallback banner. |
| `my-files/mods/my-files/helpers.test.js` | Unit tests for `isMermaidPath`, `classifyPreviewKind`, `hasMermaidFence`. |
| `my-files/mods/my-files/markdown-mermaid.test.js` *(new)* | Pure unit tests for GFM rendering, XSS escaping, URL sanitization, Mermaid card markup. |
| `my-files/mods/my-files/html-daemon.test.js` | Bundle loader, virtual route, `vendor/` retention, `renderMarkdownDocs` navigation, readiness gate, and real headless browser Mermaid test. |
| `.github/workflows/mod-tests.yml` | Add `my-files/mods/my-files/markdown-mermaid.test.js` to CI test command. |
| `my-files/RECIPE.md` | Document Mermaid preview, standalone `.mmd`/`.mermaid`, controls, `HERDR_MERMAID_JS`, and one-time pinned HTTPS download disclosure. |

### External Network / Filesystem Disclosure (for `RECIPE.md`)

- On the first preview of a Mermaid-containing `.md` file or standalone `.mmd`/`.mermaid` file (when `HERDR_MERMAID_JS` is unset and no verified cached bundle exists), the local preview daemon performs a **one-time HTTPS GET** to `cdn.jsdelivr.net` (fallback `unpkg.com`) to download pinned `mermaid@13.0.0`, verifies its exact SHA-256 digest (`bf855332d909c8a5ec994c173e012110dea009ff1fc5d562cd736a76d4971bc5`), and caches it at `appHome()/data/my-files-preview/vendor/mermaid-13.0.0.min.js`. Subsequent previews load entirely from local disk under `🔒 Offline` CSP.
