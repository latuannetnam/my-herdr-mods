# `my-files` Mermaid Diagram Preview Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add interactive Mermaid diagram preview to `my-files` for Markdown files containing Mermaid fences and standalone `.mmd`/`.mermaid` files, with per-diagram zoom/pan/fit/focus modal, Light/Dark sync, offline SHA-256 cached `mermaid@13.0.0`, external browser (`↗ Browser`) parity, and zero regression for plain `.md` files.

**Architecture:** Reuse the existing local headless Edge/Chrome daemon (`html-preview-daemon.mjs` + `asset-store.mjs` + `cdp-client.mjs`) and Dual-Role GPUI UI (`main.js`). Add two pure modules inside `my-files/mods/my-files/`: `markdown-mermaid.mjs` (zero-dep GFM Markdown→HTML renderer with interactive Mermaid cards and Focus Modal) and `mermaid-bundle.mjs` (one-time SHA-256 verified `mermaid@13.0.0` downloader/cache with `HERDR_MERMAID_JS` fail-fast override), served same-origin at `/_herdr/mermaid.min.js` under `🔒 Offline` CSP.

**Tech Stack:** Pure ES modules (JavaScript), Node.js built-ins (`node:crypto`, `node:fs/promises`, `node:path`, `node:test`), existing Herdr GPUI shell APIs, zero `npm` dependencies.

**Spec:** [docs/superpowers/specs/2026-12-23-my-files-mermaid-preview-design.md](../specs/2026-12-23-my-files-mermaid-preview-design.md)

## Global Constraints

- Zero `npm` dependencies; no minified `mermaid.min.js` blob committed to Git.
- All code lives inside `my-files/mods/my-files/` (no cross-mod imports).
- Pure modules (`helpers.js`, `markdown-mermaid.mjs`) must never import `"herdr"`, `"gpui-kit"`, or Node-only APIs.
- Pinned Mermaid: `mermaid@13.0.0`, SHA-256 `bf855332d909c8a5ec994c173e012110dea009ff1fc5d562cd736a76d4971bc5`, URLs `https://cdn.jsdelivr.net/npm/mermaid@13.0.0/dist/mermaid.min.js` (fallback `https://unpkg.com/mermaid@13.0.0/dist/mermaid.min.js`), `timeoutMs = 20_000`, `maxBytes = 8 * 1024 * 1024`.
- `HERDR_MERMAID_JS` override bypasses pinned SHA-256 and **fails fast** with `code = "MERMAID_UNAVAILABLE"` if missing, unreadable, non-regular, or `> 8 MiB` (never falls through to cache or CDN).
- `vendor/mermaid-13.0.0.min.js` under `<framesDir>/vendor/` MUST survive `cleanupAllTempFrames()` and daemon shutdown.
- Plain `.md`/`.markdown`/`.mdx` without Mermaid fences stay on fast native `TextView.markdown` (zero daemon startup).
- Default color scheme is Light (`☀`) with `☀/☾` toggle; diagram cards in Markdown use `max-height: 520px` (`Fit` default) and internal drag-to-pan (`grab`/`grabbing`); prose remains selectable (`Ctrl+C`).
- Allow safe `<br>`/`<br/>` line breaks in Markdown prose and table cells; escape all other raw HTML tags; Mermaid `securityLevel: "strict"`.
- Two-stage `Esc` in `❐ Window`: 1st `Esc` closes an open Focus Modal (`{ consumed: true }`), 2nd `Esc` closes `❐ Window`.
- Preserve immediate shutdown of all asset servers and daemon on closing preview / quitting `herdr-app` (zero post-close grace window).
- Real-browser CI tests use `width: 800, height: 600, dpr: 1`, `Page.bringToFront`, two `requestAnimationFrame` ticks, `browserStartupTimeoutMs: 45_000`, and an offline stub via `HERDR_MERMAID_JS`.
- Strict privacy hygiene: neutral placeholders only (`docs/architecture.md`, `demo`, `remote-a`); verify with `node scripts/check-sensitive.mjs --all` (`0 findings`).

## Review Focus

1. **Nested code fences containing `` ```mermaid ``:** Documentation describing Markdown (e.g., a ```` ````markdown ```` block enclosing `` ```mermaid ``) must NOT falsely trigger `hasMermaidFence` or extract a Mermaid card. *(Pinned in Task 1 & Task 2 tests.)*
2. **XSS & unsafe links inside Markdown / table cells / `<br>` allowance:** `<script>`, `<img onerror=...>`, `javascript:` links, and malformed attributes like `<br onclick=alert(1)>` must be escaped/blocked while plain `<br>` / `<br/>` / `<br />` inside prose and table cells render as `<br>`. *(Pinned in Task 2 tests.)*
3. **Corrupt cache or invalid `HERDR_MERMAID_JS`:** A tampered cached `mermaid-13.0.0.min.js` must be unlinked and re-downloaded/verified; an explicitly set `HERDR_MERMAID_JS` pointing to a missing/oversized file must fail fast with `MERMAID_UNAVAILABLE` without touching cache or network. *(Pinned in Task 3 tests.)*
4. **Daemon shutdown destroying `vendor/` & initial frame capturing blank Mermaid `<pre>`:** `cleanupAllTempFrames()` must remove `s1-f1.png`/`*.tmp` while keeping `vendor/mermaid-13.0.0.min.js`; `navigate()`/`reload()`/`historyMove()` must await `window.__herdrMermaidReady !== false` (up to `6000ms`) before `captureLosslessPng()`. *(Pinned in Task 4 tests.)*
5. **Two-stage `Esc` in `❐ Window` & linked `.md` from raw HTML/SVG:** First `Esc` when Focus Modal is open must close only the modal (`consumed: true`); second `Esc` closes `❐ Window`. Linked `.md` files opened via `linkedMarkdownReturn` from raw HTML/SVG sessions must stay in `TextView.markdown` without spawning a second daemon session. *(Pinned in Task 4 & Task 5 tests.)*

## File Structure

| File | Responsibility |
| :--- | :--- |
| `my-files/mods/my-files/helpers.js` | `isMermaidPath`, `hasMermaidFence`, `classifyPreviewKind` (`"mermaid"`), `buildPreviewProps` (`mermaidMarkdown`). |
| `my-files/mods/my-files/markdown-mermaid.mjs` *(new)* | Zero-dep GFM Markdown→HTML renderer, safe sanitizer (`<br>`-only raw tag allowance), interactive Mermaid card & Focus Modal HTML/CSS/JS wrappers. |
| `my-files/mods/my-files/mermaid-bundle.mjs` *(new)* | Pinned `mermaid@13.0.0` SHA-256 verifier, atomic cache, deduplicated downloader, fail-fast `HERDR_MERMAID_JS` override. |
| `my-files/mods/my-files/asset-store.mjs` | Virtual `/_herdr/mermaid.min.js` route, top-level `.mmd`/`.mermaid` & `.md` HTML wrapping. |
| `my-files/mods/my-files/html-preview-daemon.mjs` | Shared `mermaidBundleLoader`, `renderMarkdownDocs` session flag, `MERMAID_UNAVAILABLE` HTTP 503, `{ consumed }` on `/key`, preserve `vendor/`. |
| `my-files/mods/my-files/cdp-client.mjs` | `renderMarkdownDocs` navigation passthrough, `_waitForMermaidReady()` capture gate, `Escape` modal consumption returning `{ consumed }`. |
| `my-files/mods/my-files/main.js` | Plain `.md` vs Mermaid `.md` auto-routing, standalone `.mmd`/`.mermaid` support, `mermaidMarkdown` prop, auto-reload promotion, two-stage `Esc` in `❐ Window`, `MERMAID_UNAVAILABLE` fallback banner. |
| `my-files/mods/my-files/helpers.test.js` | Pure tests for `isMermaidPath`, `classifyPreviewKind`, `hasMermaidFence`, `buildPreviewProps`. |
| `my-files/mods/my-files/markdown-mermaid.test.js` *(new)* | Pure tests for GFM rendering, XSS/`<br>` rules, URL sanitization, Mermaid card/modal/ready contracts. |
| `my-files/mods/my-files/html-daemon.test.js` | Bundle loader, virtual route, `vendor/` retention, `renderMarkdownDocs`, readiness gate, `Escape` consumption, real headless browser Mermaid E2E test. |
| `.github/workflows/mod-tests.yml` | Add `my-files/mods/my-files/markdown-mermaid.test.js`. |
| `my-files/RECIPE.md`, `README.md` | Document Mermaid preview, standalone `.mmd`/`.mermaid`, `HERDR_MERMAID_JS`, and one-time download disclosure. |

---

### Task 1: Pure Classification & CommonMark Mermaid Fence Detection

**Files:**
- Modify: `my-files/mods/my-files/helpers.js`
- Test: `my-files/mods/my-files/helpers.test.js`

**Interfaces:**
- Produces:
  - `isMermaidPath(path: string): boolean`
  - `classifyPreviewKind(path: string): "markdown" | "mermaid" | "html" | "svg" | "image" | "text"`
  - `hasMermaidFence(text: string): boolean`
  - `buildPreviewProps({ mode, root, path, on, allowExternal, colorScheme, zoomPercent, mermaidMarkdown? })` (adds `mermaidMarkdown: true` when truthy)

- [ ] **Step 1: Write failing tests in `my-files/mods/my-files/helpers.test.js`**
  - Import `isMermaidPath`, `hasMermaidFence` from `./helpers.js`.
  - Test `isMermaidPath`: `"diagram.mmd"` → `true`, `"ARCH.MERMAID"` → `true`, `"diagram.mmdx"` → `false`, `null` → `false`.
  - Test `classifyPreviewKind`: `"a.mmd"` → `"mermaid"`, `"b.MERMAID"` → `"mermaid"`.
  - Test `hasMermaidFence`:
    - `` ```mermaid\ngraph LR; A-->B\n``` `` → `true`
    - `~~~Mermaid\nsequenceDiagram\n~~~` → `true`
    - `` ```mermaid title=demo\nflowchart TB\n``` `` → `true`
    - Nested outer fence ```` ````markdown\n```mermaid\ngraph LR\n```\n```` ```` → `false`
    - 4-space indented ``    ```mermaid\n    graph LR\n    ``` `` → `false`
    - Leading tab indented `"\t```mermaid\n\t```"` → `false`
    - Backtick inside backtick info string `` ```mermaid`foo `` → `false`
    - Inline code ``Use `mermaid` here`` and plain Markdown → `false`
  - Test `buildPreviewProps` preserves `mermaidMarkdown: true` only when passed truthy (omitted otherwise so existing callers' snapshots remain identical).

- [ ] **Step 2: Run tests to verify failure**
  Run: `node --test ./my-files/mods/my-files/helpers.test.js`
  Expected: FAIL (`isMermaidPath` / `hasMermaidFence` not exported).

- [ ] **Step 3: Implement `isMermaidPath`, `hasMermaidFence`, `classifyPreviewKind`, and optional `mermaidMarkdown` in `buildPreviewProps` inside `my-files/mods/my-files/helpers.js`**
  - `MERMAID_EXT_RE = /\.(mmd|mermaid)$/i`.
  - `hasMermaidFence(text)` scans line-by-line tracking `{ char, len }` of any open fence (up to 3 leading spaces allowed; closing fence must match `char`, have length `>= len`, and only trailing spaces/tabs). For backtick fences, reject info strings containing `` ` ``. Outside a fence, check first whitespace-delimited token of info string lowercased === `"mermaid"`.

- [ ] **Step 4: Run tests to verify pass**
  Run: `node --test ./my-files/mods/my-files/helpers.test.js`
  Expected: PASS (0 fail).

- [ ] **Step 5: Commit**
  ```bash
  git add my-files/mods/my-files/helpers.js my-files/mods/my-files/helpers.test.js
  git commit -m "feat(my-files): add Mermaid file classification and fence detection"
  ```

---

### Task 2: Zero-Dependency Markdown & Mermaid HTML Renderer

**Files:**
- Create: `my-files/mods/my-files/markdown-mermaid.mjs`
- Create: `my-files/mods/my-files/markdown-mermaid.test.js`
- Modify: `.github/workflows/mod-tests.yml`

**Interfaces:**
- Produces:
  - `MERMAID_ZOOM_STEPS = [25, 50, 75, 90, 100, 125, 150, 175, 200, 250, 300, 400]`
  - `renderMarkdownToHtml(markdownText: string): { html: string, title: string, mermaidCount: number }`
  - `wrapMarkdownMermaidDocument(markdownText: string, options?: { title?: string, mermaidScriptUrl?: string }): string`
  - `wrapStandaloneMermaidDocument(mermaidSource: string, options?: { title?: string, mermaidScriptUrl?: string }): string`
- Inline browser contract produced in wrapped HTML:
  - `window.__herdrMermaidReady` (`false` before render, `true` after `Promise.allSettled` finishes across all diagrams)
  - `window.__herdrFocusModalOpen` (boolean)
  - `window.__herdrCloseFocusModal(): boolean` (closes open Focus Modal and returns `true`, else `false`)

- [ ] **Step 1: Write failing tests in `my-files/mods/my-files/markdown-mermaid.test.js`**
  - Headings `#`–`######` produce Unicode-safe slug IDs with `-2` deduplication; first `#` sets `title`.
  - Vietnamese UTF-8 prose, thematic break `---`, nested blockquotes, ordered/unordered/task lists (`- [x]`, `- [ ]`).
  - GFM pipe table with alignment (`:---`, `:---:`, `---:`), escaped pipe `\|`, inline code, and safe `<br>`/`<br/>` line breaks inside cells.
  - Non-Mermaid fenced code block renders `<pre class="herdr-code"><code class="language-sql">...</code></pre>`.
  - Nested ```` ````markdown ```` enclosing `` ```mermaid `` produces `mermaidCount === 0` (renders as code block).
  - Real Mermaid fence increments `mermaidCount`, emits `.herdr-mermaid-card` with HTML-escaped `<pre class="herdr-mermaid-src" hidden>`, toolbar buttons (`−`, `100%`, `+`, `Fit`, `⤢`), and bounded viewport CSS (`max-height: 520px`).
  - Security: `<script>alert(1)</script>`, `<img src=x onerror=alert(1)>`, `<br onclick="alert(1)">`, `[bad](javascript:alert(1))`, and `![bad](javascript:x)` are escaped/stripped; plain `<br>`, `<br/>`, `<br />`, relative image `./img.png`, `https://example.com`, and `mailto:user@example.com` are preserved.
  - `wrapMarkdownMermaidDocument` and `wrapStandaloneMermaidDocument` include `/_herdr/mermaid.min.js`, `securityLevel: "strict"`, `startOnLoad: false`, `window.__herdrMermaidReady`, `window.__herdrFocusModalOpen`, `window.__herdrCloseFocusModal`, `prefers-color-scheme: dark` media listener, `passive: false` wheel zoom handler, and per-diagram `try/catch` error isolation.

- [ ] **Step 2: Run test to verify failure**
  Run: `node --test ./my-files/mods/my-files/markdown-mermaid.test.js`
  Expected: FAIL (module not found).

- [ ] **Step 3: Implement `my-files/mods/my-files/markdown-mermaid.mjs`**
  - Keep pure (zero Node/Herdr/GPUI imports).
  - Safe `<br>` rule: match strictly `/^<br\s*\/?>$/i` on escaped-or-tokenized inline segments — any `<br ...>` with attributes is escaped as literal text.
  - Sanitize link `href` (allow relative, `#anchor`, `http:`, `https:`, `mailto:`) and image `src` (allow relative, `http:`, `https:`, `data:image/(?:png|jpe?g|gif|webp);base64,`).
  - Inline script:
    - Initializes Mermaid theme (`default` vs `dark`) from `matchMedia("(prefers-color-scheme: dark)").matches`, re-renders on `change` while keeping each card's `{ scale, panX, panY, fit }` state.
    - Stores `fit` scale on initial render so wide diagrams fit inside the bounded card (`max-height: 520px` in Markdown; full viewport `100vh` in standalone).
    - Drag-to-pan on `.herdr-mermaid-viewport` tracked on `window` (`grab`/`grabbing`); `Ctrl/Cmd + Wheel` (`{ passive: false }`) calls `e.preventDefault()` only when `e.ctrlKey || e.metaKey`.
    - Focus Modal (`⤢`) opens full-viewport overlay reusing the rendered SVG with zoom/pan/fit controls; closes on `✕`, backdrop click, or `Esc` (and exposes `window.__herdrFocusModalOpen` + `window.__herdrCloseFocusModal()`).
    - Sets `window.__herdrMermaidReady = false` immediately and flips to `true` in `finally` after `Promise.allSettled`.

- [ ] **Step 4: Add `my-files/mods/my-files/markdown-mermaid.test.js` to `.github/workflows/mod-tests.yml` and run tests**
  Run: `node --test ./my-files/mods/my-files/markdown-mermaid.test.js`
  Expected: PASS (0 fail).

- [ ] **Step 5: Commit**
  ```bash
  git add my-files/mods/my-files/markdown-mermaid.mjs my-files/mods/my-files/markdown-mermaid.test.js .github/workflows/mod-tests.yml
  git commit -m "feat(my-files): add zero-dep Markdown and interactive Mermaid HTML renderer"
  ```

---

### Task 3: Pinned Mermaid Bundle Manager & SHA-256 Verifier

**Files:**
- Create: `my-files/mods/my-files/mermaid-bundle.mjs`
- Modify: `my-files/mods/my-files/html-daemon.test.js`

**Interfaces:**
- Produces:
  - `MERMAID_VERSION = "13.0.0"`
  - `MERMAID_SHA256 = "bf855332d909c8a5ec994c173e012110dea009ff1fc5d562cd736a76d4971bc5"`
  - `MERMAID_URLS: string[]`
  - `resolveMermaidBundlePath(framesDir: string): string`
  - `createMermaidBundleLoader({ framesDir, env?, fetchImpl?, timeoutMs?, maxBytes? }): { ensureBundle(): Promise<{ buffer: Buffer, source: "env" | "cache" | "download", path: string }>, getCachedBuffer(): Buffer | null }`
  - Error contract: throws `Error` with `err.code = "MERMAID_UNAVAILABLE"` on any failure (missing/unreadable/non-regular/oversized `HERDR_MERMAID_JS`, or all CDN URLs failing / hash mismatch).

- [ ] **Step 1: Write failing tests in `my-files/mods/my-files/html-daemon.test.js`**
  Add `describe("mermaid-bundle", ...)` testing:
  1. `HERDR_MERMAID_JS` valid file returns `{ buffer, source: "env" }` bypassing pinned SHA-256.
  2. `HERDR_MERMAID_JS` missing, directory, or oversized (`> maxBytes`) **fails fast** with `err.code === "MERMAID_UNAVAILABLE"` and invokes `fetchImpl` **0 times**.
  3. Valid cached `<framesDir>/vendor/mermaid-13.0.0.min.js` (matching SHA-256) returns `{ source: "cache" }` without calling `fetchImpl`.
  4. Corrupted cached file (bad SHA-256) is unlinked and replaced via download (`source: "download"`).
  5. Primary URL returns bad hash or 500 → falls back to second URL, verifies SHA-256, writes atomically (no leftover `.tmp`), and caches.
  6. Two concurrent `ensureBundle()` calls trigger only **1** `fetchImpl` download (in-flight deduplication).
  7. All URLs failing offline throws `err.code === "MERMAID_UNAVAILABLE"`.
  *(Tests use `expectedSha256` option only if helpful? No — better: pass optional `sha256` / `urls` overrides into `createMermaidBundleLoader` defaulting to `MERMAID_SHA256` and `MERMAID_URLS` so unit tests stay 100% offline with tiny synthetic buffers while pinning real SHA-256 by default!)*

- [ ] **Step 2: Run tests to verify failure**
  Run: `node --test --test-name-pattern="mermaid-bundle" ./my-files/mods/my-files/html-daemon.test.js`
  Expected: FAIL (module not found).

- [ ] **Step 3: Implement `my-files/mods/my-files/mermaid-bundle.mjs`**
  - Export `MERMAID_VERSION`, `MERMAID_SHA256`, `MERMAID_URLS`, `resolveMermaidBundlePath`, `createMermaidBundleLoader({ framesDir, env = process.env, fetchImpl = globalThis.fetch, urls = MERMAID_URLS, sha256 = MERMAID_SHA256, timeoutMs = 20_000, maxBytes = 8 * 1024 * 1024 })`.
  - Stream response body checking byte cap during download (abort immediately if `> maxBytes`); verify `sha256` digest via `crypto.createHash("sha256")`; write `<target>.<pid>.<rand>.tmp` then `rename`; unlink `.tmp` on any failure.
  - Deduplicate concurrent downloads via shared `inFlightPromise`.

- [ ] **Step 4: Run tests to verify pass**
  Run: `node --test --test-name-pattern="mermaid-bundle" ./my-files/mods/my-files/html-daemon.test.js`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add my-files/mods/my-files/mermaid-bundle.mjs my-files/mods/my-files/html-daemon.test.js
  git commit -m "feat(my-files): add SHA-256 verified Mermaid bundle loader with offline override"
  ```

---

### Task 4: Asset Server Route, Daemon Lifecycle, CDP Readiness Gate & Two-Stage `Escape`

**Files:**
- Modify: `my-files/mods/my-files/asset-store.mjs`
- Modify: `my-files/mods/my-files/html-preview-daemon.mjs`
- Modify: `my-files/mods/my-files/cdp-client.mjs`
- Modify: `my-files/mods/my-files/html-daemon.test.js`

**Interfaces:**
- Consumes: `isMermaidPath`, `isMarkdownPath` (`helpers.js`), `wrapMarkdownMermaidDocument`, `wrapStandaloneMermaidDocument` (`markdown-mermaid.mjs`), `createMermaidBundleLoader` (`mermaid-bundle.mjs`).
- Produces:
  - `SessionAssetServer({ ..., mermaidBundleLoader = null, renderMarkdownDocs = false })`: serves `GET /_herdr/mermaid.min.js` (`200 text/javascript; charset=utf-8`, `Cache-Control: private, max-age=3600`, or `503`), wraps `.mmd`/`.mermaid` (unless `?raw=1` or non-document subresource), wraps `.md`/`.markdown`/`.mdx` when `renderMarkdownDocs || ?render=mermaid` (unless `?raw=1`).
  - `POST /session/open`: accepts optional `renderMarkdownDocs: boolean`; proactively calls `mermaidBundleLoader.ensureBundle()` when target is `.mmd`/`.mermaid`/`.md`/`.markdown`/`.mdx` (returns HTTP `503` with `{ error, code: "MERMAID_UNAVAILABLE" }` on failure); enables `renderMarkdownDocs = true` for `.md`/`.markdown`/`.mdx` entry paths.
  - `POST /session/:id/key`: returns `{ ok: true, consumed: Boolean(res?.consumed) }`.
  - `PageSession({ ..., renderMarkdownDocs = false })`: skips `onMarkdownLink` interception when `renderMarkdownDocs === true`; `dispatchKey` checks `window.__herdrCloseFocusModal()` on `Escape` down and returns `{ consumed: true | false }`; `_waitForMermaidReady(timeoutMs = 6000)` runs before `captureLosslessPng()` in `navigate()`, `reload()`, `historyMove()`.
  - `cleanupAllTempFrames()` preserves `<framesDir>/vendor/`.

- [ ] **Step 1: Write failing tests in `my-files/mods/my-files/html-daemon.test.js`**
  1. `SessionAssetServer`: serves `/_herdr/mermaid.min.js` under `🔒 Offline` CSP; wraps `.mmd` and `.md` (only when `renderMarkdownDocs: true` or `?render=mermaid`); leaves `?raw=1` untouched; serves relative sibling PNG image inside Markdown.
  2. `html-preview-daemon`:
     - Returns `503` with `code: "MERMAID_UNAVAILABLE"` when opening `.mmd` or `.md` with invalid `HERDR_MERMAID_JS`.
     - Preserves `<framesDir>/vendor/mermaid-13.0.0.min.js` across `daemon.close()` while deleting `s1-f1.png`.
     - `POST /session/:id/key` returns `{ ok: true, consumed: true }` when `dispatchKey` consumes `Escape`.
  3. `cdp-client.mjs`:
     - `renderMarkdownDocs: true` allows same-origin `.md` top-level navigation (`Fetch.continueRequest`) instead of calling `onMarkdownLink`.
     - `_waitForMermaidReady()` polls until `window.__herdrMermaidReady === true` before `captureLosslessPng()` runs.
     - `dispatchKey({ type: "down", key: "Escape" })` calls `window.__herdrCloseFocusModal()` and returns `{ consumed: true }` without sending CDP `Input.dispatchKeyEvent` when modal was open; returns `{ consumed: false }` and dispatches normally otherwise.
  4. **Real headless browser E2E test** (using tiny offline stub script via `HERDR_MERMAID_JS`, `width: 800, height: 600, dpr: 1`, `Page.bringToFront`, `2 rAF`, `browserStartupTimeoutMs: 45_000`): opens a `.md` fixture with 2 Mermaid blocks (one valid, one throwing parse error), asserts `window.__herdrMermaidReady === true`, valid card has `<svg>`, invalid card shows isolated error box, Zoom `+`/`−`/`100%` updates transform scale, Focus Modal opens via `⤢` and closes cleanly on `dispatchKey(Escape)` returning `{ consumed: true }` (2nd `Escape` returns `{ consumed: false }`), and dark scheme switch re-renders.

- [ ] **Step 2: Run tests to verify failure**
  Run: `node --test ./my-files/mods/my-files/html-daemon.test.js`
  Expected: FAIL on the new assertions.

- [ ] **Step 3: Implement changes in `asset-store.mjs`, `html-preview-daemon.mjs`, and `cdp-client.mjs`**
  - `asset-store.mjs`: add `/_herdr/mermaid.min.js` virtual route BEFORE path validation; add `.mmd`/`.mermaid` and conditional `.md`/`.markdown`/`.mdx` HTML wrapping reusing `buildOfflineCsp(this._origin)` when `!this._allowExternal`.
  - `html-preview-daemon.mjs`: instantiate shared `mermaidBundleLoader = createMermaidBundleLoader({ framesDir: resolvedFramesDir, env })` (also allow injecting `mermaidBundleLoader` option for daemon unit tests); proactively call `ensureBundle()` on `.mmd`/`.mermaid`/`.md` opens; pass `mermaidBundleLoader` & `renderMarkdownDocs` to `SessionAssetServer` and `createPageSession`; return `{ ok: true, consumed }` from `/key`; double-check `cleanupAllTempFrames` only unlinks top-level files matching `SESSION_FRAME_FILE_RE` or `.tmp` (never `vendor/`).
  - `cdp-client.mjs`: forward `renderMarkdownDocs` from `BrowserController.createPageSession` to `PageSession`; gate `onMarkdownLink` on `!this._renderMarkdownDocs`; add `_waitForMermaidReady(timeoutMs = 6000)` (immediately returning when `typeof window.__herdrMermaidReady === "undefined"` or `true`, aborting on `_paused`/`_closed`/epoch mismatch) and call before `captureLosslessPng()` in `navigate`/`reload`/`historyMove`; update `dispatchKey` to check `window.__herdrCloseFocusModal()` on `type === "down" && key === "Escape"` and return `{ consumed }`.

- [ ] **Step 4: Run tests to verify pass**
  Run: `node --test ./my-files/mods/my-files/html-daemon.test.js`
  Expected: PASS (0 fail).

- [ ] **Step 5: Commit**
  ```bash
  git add my-files/mods/my-files/asset-store.mjs my-files/mods/my-files/html-preview-daemon.mjs my-files/mods/my-files/cdp-client.mjs my-files/mods/my-files/html-daemon.test.js
  git commit -m "feat(my-files): serve Mermaid bundle, wrap docs, gate captures, and handle modal Escape"
  ```

---

### Task 5: Dual-Role UI Auto-Routing, Two-Stage `Esc`, Auto-Reload & Offline Fallback (`main.js`)

**Files:**
- Modify: `my-files/mods/my-files/main.js`

**Interfaces:**
- Consumes: `isMermaidPath`, `hasMermaidFence`, `buildPreviewProps` (`helpers.js`), `MERMAID_UNAVAILABLE` error code and `{ consumed }` from `client.key(...)`.
- Produces: Seamless routing in Sidebar, Split Pane (`⤢`), and Overlay Window (`❐`).

- [ ] **Step 1: Add `isMermaid` / `isMermaidMarkdown` state & helper `usesHtmlPreview()` in `main.js`**
  - Helper `usesHtmlPreview()` returns `Boolean(this.isHtml || this.isMermaid || this.isMermaidMarkdown)` (keep `isHtml` true for `.html`/`.htm`/`.svg` so raw HTML/SVG semantics remain crystal clear; or set `this.isHtml = true` only for HTML/SVG and check `this.usesHtmlPreview()` everywhere toolbar/stage/polling/visibility/reload/expand check `isHtml`).
  - Pass `renderMarkdownDocs: Boolean(this.isMermaidMarkdown)` into `activeClient.openSession(...)`.
  - Include `mermaidMarkdown: true` in `buildLaunchProps(mode)` when `this.isMermaidMarkdown` is true.
  - Save/restore `isMermaid`, `isMermaidMarkdown` in `refresh()` space snapshots.

- [ ] **Step 2: Implement auto-routing in `show()`, standalone `init()`, and `applyFileText()`**
  - `.mmd`/`.mermaid`: set `this.isMermaid = true`, open daemon session directly (no `readTextFile` gate).
  - `.md`/`.markdown`/`.mdx`:
    - If standalone `init` received `props.mermaidMarkdown === true`, set `this.isMermaidMarkdown = true`, open daemon session immediately (`renderMarkdownDocs: true`), and load raw text in background for `Raw` / `Simple Markdown Preview` fallback.
    - Otherwise read via `readTextFile`: when `hasMermaidFence(bounded.text)` is `true` AND `!this.linkedMarkdownReturn`, set `this.isMermaidMarkdown = true` and open daemon session (`renderMarkdownDocs: true`).
    - When `hasMermaidFence(bounded.text)` is `false`, stay on native `TextView.markdown` (zero daemon startup).
  - When a plain `.md` gains a Mermaid fence during local auto-reload (`applyFileText`), promote to `this.isMermaidMarkdown = true` and open session (still skipping when `this.linkedMarkdownReturn` is set).

- [ ] **Step 3: Implement `MERMAID_UNAVAILABLE` fallback banner & `Simple Markdown Preview` fallback**
  - Update `classifyHtmlError(err)` to recognize `err?.code === "MERMAID_UNAVAILABLE"` → `{ kind: "mermaid_unavailable", message }`.
  - In `renderHtmlFallbackBanner(t)`: display offline explanation + `HERDR_MERMAID_JS` hint + `View Raw Source` + `Retry` + (when `this.isMermaidMarkdown && this.rawText !== null`) **`Simple Markdown Preview`** button that drops back cleanly to native `TextView.markdown`.

- [ ] **Step 4: Implement two-stage `Esc` in `❐ Window` (`renderHtmlStage` `on_key_down`)**
  - When `action.type === "close_overlay"`:
    - If `(this.isMermaid || this.isMermaidMarkdown) && this.sessionId && !this.sessionPaused && this.viewMode === "preview" && this.daemonClient`:
      - Spawn async call to `client.key(sessionId, { type: "down", key: "Escape", code: "Escape", modifiers: 0 })`; if `!res?.consumed` (or request rejects), call `this.closeWindowOverlay()`.
    - Otherwise call `this.closeWindowOverlay()` synchronously as before.

- [ ] **Step 5: Verify syntax and existing unit/daemon suites**
  Run: `node --check ./my-files/mods/my-files/main.js && node --test ./my-files/mods/my-files/helpers.test.js ./my-files/mods/my-files/markdown-mermaid.test.js ./my-files/mods/my-files/html-daemon.test.js`
  Expected: PASS (0 fail).

- [ ] **Step 6: Commit**
  ```bash
  git add my-files/mods/my-files/main.js
  git commit -m "feat(my-files): auto-route Mermaid Markdown and .mmd/.mermaid previews with two-stage Esc"
  ```

---

### Task 6: Docs, Full Verification (Linux + Windows + Live Herdr), & Privacy Check

**Files:**
- Modify: `my-files/RECIPE.md`
- Modify: `README.md` (if `my-files` feature summary mentions supported types)

- [ ] **Step 1: Update `my-files/RECIPE.md` (and `README.md` if applicable)**
  Document:
  - Plain `.md` stays on `TextView.markdown`; `.md` with Mermaid fences and `.mmd`/`.mermaid` render in the interactive HTML/Mermaid preview engine.
  - Per-diagram toolbar (`−`, `%`, `+`, `Fit`, `⤢` Focus Modal), `Ctrl+Wheel` zoom, bounded `520px` card viewport, Light default + `☀/☾`, safe `<br>`/`<br/>` allowance, two-stage `Esc` in `❐ Window`.
  - `HERDR_MERMAID_JS` fail-fast override, `MERMAID_UNAVAILABLE` fallback (`Simple Markdown Preview`).
  - **External network disclosure:** one-time HTTPS GET of pinned `mermaid@13.0.0` (SHA-256 `bf855332d909c8a5ec994c173e012110dea009ff1fc5d562cd736a76d4971bc5`) from `cdn.jsdelivr.net` (fallback `unpkg.com`), cached at `appHome()/data/my-files-preview/vendor/mermaid-13.0.0.min.js`.

- [ ] **Step 2: Run full Linux CI suite & privacy scan**
  ```bash
  node --check ./my-files/mods/my-files/main.js
  node --test agent-quota/mods/agent-quota/helpers.test.js file-transfer/mods/file-transfer/helpers.test.js file-transfer/mods/file-transfer/daemon.test.js my-files/mods/my-files/helpers.test.js my-files/mods/my-files/markdown-mermaid.test.js my-files/mods/my-files/html-daemon.test.js scripts/check-sensitive.test.js
  node scripts/check-sensitive.mjs --all
  ```
  Expected: 0 failures, `0 findings`.

- [ ] **Step 3: Run Windows `node.exe` test suite (real Edge) + sync to live Windows Herdr + `herdr-app.exe check` / `status`**
  - Copy `my-files/mods/my-files/*` to `C:\Users\<user>\AppData\Local\Temp\herdr-mod-test`, run `node.exe --test` (with `< /dev/null`), remove temp dir.
  - Sync `my-files/mods/my-files/*` to `/mnt/c/Users/<user>/.config/herdr-app/mods/my-files/`, shut down old Windows daemon cleanly via Windows `node.exe`.
  - Run `herdr-app.exe check` (`check passed`) and `herdr-app.exe status` (0 `my-files` errors).

- [ ] **Step 4: Commit**
  ```bash
  git add my-files/RECIPE.md README.md
  git commit -m "docs(my-files): document Mermaid diagram preview and one-time bundle download"
  ```

---

## Self-Review Checklist
- **Spec coverage:** Plain `.md` unchanged (Task 5), Mermaid `.md` auto-render (Tasks 1–5), standalone `.mmd`/`.mermaid` (Tasks 1, 2, 4, 5), per-diagram zoom/pan/fit/Focus Modal + bounded `520px` (Task 2), Light default + `☀/☾` sync (Task 2), safe `<br>`/`<br/>` + XSS escaping + `securityLevel: "strict"` (Task 2), pinned `mermaid@13.0.0` SHA-256 + `HERDR_MERMAID_JS` fail-fast + `vendor/` preservation (Tasks 3, 4), `/_herdr/mermaid.min.js` same-origin under `🔒 Offline` CSP + `↗ Browser` (Task 4), `window.__herdrMermaidReady` capture gate (Tasks 2, 4), two-stage `Esc` in `❐ Window` (Tasks 2, 4, 5), `.md`-to-`.md` in-session nav vs `linkedMarkdownReturn` (Tasks 4, 5), `MERMAID_UNAVAILABLE` fallback (Tasks 3, 4, 5), CI workflow update (Task 2), `RECIPE.md` disclosure (Task 6).
- **Type & name consistency:** `isMermaidPath`, `hasMermaidFence`, `classifyPreviewKind`, `renderMarkdownToHtml`, `wrapMarkdownMermaidDocument`, `wrapStandaloneMermaidDocument`, `createMermaidBundleLoader`, `ensureBundle`, `getCachedBuffer`, `renderMarkdownDocs`, `mermaidMarkdown`, `MERMAID_UNAVAILABLE`, `window.__herdrMermaidReady`, `window.__herdrFocusModalOpen`, `window.__herdrCloseFocusModal`, `{ consumed }` match identically across all tasks.
- **Review Focus:** All 5 high-risk failure modes are explicitly listed and pinned by tests in Tasks 1–5.
