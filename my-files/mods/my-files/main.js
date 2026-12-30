// A lazy file browser for the focused pane's folder, with bounded read-only previews,
// native Markdown rendering, dual-role interactive HTML/SVG preview, and native PNG/JPEG image viewing.
import { View, div, svg, image, Background, PathBuilder } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, TextView } from "gpui-base";
import {
  spaces,
  panes,
  focused,
  exec,
  hc,
  terminals,
  notify,
  readTextFile,
  watchFolder,
  theme,
  settings,
  window,
  appHome,
  checking,
  shared,
  setShared,
  openOverlay,
  closeOverlay,
  props,
  run
} from "herdr";
import {
  isMarkdownPath,
  isMermaidPath,
  isRasterImagePath,
  classifyPreviewKind,
  hasMermaidFence,
  isNarrowToolbar,
  mapPointerToCss,
  stepZoom,
  clampZoom,
  clampPanOffset,
  createMouseInputQueue,
  updateFrameLayerStack,
  computeFitScale,
  HTML_ZOOM_STEPS,
  IMAGE_ZOOM_STEPS,
  formatByteSize,
  formatBreadcrumb,
  buildPreviewProps,
  isDaemonStaleOrUnreachableError,
  resolveShortcutAction,
  boundFileText,
  classifyLink,
  probeFolderTarget,
  checkFileTransferInstalled,
  shouldRecheckFileTransferPresence,
  buildTransferLaunchPayload,
  findActiveSpaceTransferTab,
  discoverHostEditors,
  selectPreferredEditor,
  normalizeHostFilePath,
  dirnameForHostPath,
  buildHcEditorRunArgs,
  isEditableFileView,
  isSwapOrTempWatchPath
} from "./helpers.js";
import { createHtmlPreviewClient } from "./html-client.js";

const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
const PER_FOLDER = 500, TOTAL = 5000;
const HOVER_THROTTLE_MS = 80;
const RESIZE_DEBOUNCE_MS = 120;
const POLL_TIMEOUT_MS = 20000;
const CLOSE_TIMEOUT_MS = 180;
const DAEMON_ENSURE_TIMEOUT_MS = 10000;
const REMOTE_POLL_MS = 10000;
const MENU_SHARED_KEY = "my-files.menuAction";
const EDITOR_MENU_SHARED_KEY = "my-files.editorMenuAction";
const PREVIEW_WINDOW_KEY = "my-files-preview";
const EDITOR_WINDOW_KEY = "my-files-editor";
const HOST_EDITOR_CACHE = globalThis[Symbol.for("my-files.hostEditors.v1")] ??= new Map();
const LIVE_EDITOR_SESSIONS = globalThis[Symbol.for("my-files.editorSessions.v1")] ??= new Map();

const GPUI_TO_CDP_KEY = {
  backspace: { key: "Backspace", code: "Backspace" },
  tab: { key: "Tab", code: "Tab" },
  enter: { key: "Enter", code: "Enter", text: "\r" },
  return: { key: "Enter", code: "Enter", text: "\r" },
  escape: { key: "Escape", code: "Escape" },
  space: { key: " ", code: "Space", text: " " },
  " ": { key: " ", code: "Space", text: " " },
  pageup: { key: "PageUp", code: "PageUp" },
  page_up: { key: "PageUp", code: "PageUp" },
  pagedown: { key: "PageDown", code: "PageDown" },
  page_down: { key: "PageDown", code: "PageDown" },
  end: { key: "End", code: "End" },
  home: { key: "Home", code: "Home" },
  left: { key: "ArrowLeft", code: "ArrowLeft" },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft" },
  up: { key: "ArrowUp", code: "ArrowUp" },
  arrowup: { key: "ArrowUp", code: "ArrowUp" },
  right: { key: "ArrowRight", code: "ArrowRight" },
  arrowright: { key: "ArrowRight", code: "ArrowRight" },
  down: { key: "ArrowDown", code: "ArrowDown" },
  arrowdown: { key: "ArrowDown", code: "ArrowDown" },
  delete: { key: "Delete", code: "Delete" }
};

function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
const key = () => JSON.stringify(location());

function isHtmlOrSvg(path) {
  const kind = classifyPreviewKind(path);
  return kind === "html" || kind === "svg";
}

function joinPath(...parts) {
  const first = String(parts[0] ?? "");
  const sep = first.includes("\\") ? "\\" : "/";
  if (!first) return parts.slice(1).filter(Boolean).join(sep);
  const rootPart = first === "/" || first === "\\" ? sep : first.replace(/[\\/]+$/, "");
  const cleaned = [rootPart];
  for (let i = 1; i < parts.length; i++) {
    const seg = String(parts[i] ?? "").replace(/[\\/]+/g, sep).replace(/^[\\/]+|[\\/]+$/g, "");
    if (seg) cleaned.push(seg);
  }
  if (cleaned.length === 1) return cleaned[0];
  return cleaned[0] === sep ? sep + cleaned.slice(1).join(sep) : cleaned.join(sep);
}

function isWindowsStylePath(p) {
  return window()?.platform === "windows" || /^[a-zA-Z]:[\\/]/.test(String(p || ""));
}

function normalizePathForCompare(p, isWindows) {
  let norm = String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (isWindows) norm = norm.toLowerCase();
  return norm;
}

function isInsideDir(candidatePath, dirPath) {
  const win = isWindowsStylePath(dirPath) || isWindowsStylePath(candidatePath);
  const cand = normalizePathForCompare(candidatePath, win);
  const base = normalizePathForCompare(dirPath, win);
  if (!base) return false;
  return cand === base || cand.startsWith(base + "/");
}

function stripRootPrefix(root, targetFull) {
  const win = isWindowsStylePath(root) || isWindowsStylePath(targetFull);
  const base = normalizePathForCompare(root, win);
  const fullRaw = String(targetFull || "").replace(/\\/g, "/");
  const fullCmp = win ? fullRaw.toLowerCase() : fullRaw;
  if (!base || !fullCmp.startsWith(base + "/")) return null;
  return fullRaw.slice(base.length + 1);
}

function inferJailRoot(root, requestedRelPath, daemonEntryPath) {
  if (!root || !requestedRelPath || !daemonEntryPath) return null;
  const win = isWindowsStylePath(root);
  const reqNorm = String(requestedRelPath).replace(/\\/g, "/").replace(/^\/+/, "");
  const entryNorm = String(daemonEntryPath).replace(/\\/g, "/").replace(/^\/+/, "");
  const reqCmp = win ? reqNorm.toLowerCase() : reqNorm;
  const entryCmp = win ? entryNorm.toLowerCase() : entryNorm;
  if (entryCmp === reqCmp) return root;
  const suffix = "/" + reqCmp;
  if (!entryCmp.endsWith(suffix)) return null;
  const prefixRaw = entryNorm.slice(0, entryNorm.length - suffix.length);
  const prefixSegs = prefixRaw.split("/").filter(Boolean);
  if (prefixSegs.length === 0) return root;

  const rootNorm = String(root).replace(/\\/g, "/").replace(/\/+$/, "");
  const rootSegs = rootNorm.split("/").filter(Boolean);
  if (rootSegs.length < prefixSegs.length) return null;
  for (let i = 0; i < prefixSegs.length; i++) {
    const rs = rootSegs[rootSegs.length - prefixSegs.length + i];
    const ps = prefixSegs[i];
    if ((win ? rs.toLowerCase() : rs) !== (win ? ps.toLowerCase() : ps)) {
      return null;
    }
  }
  const kept = rootSegs.slice(0, rootSegs.length - prefixSegs.length);
  let base = (rootNorm.startsWith("/") ? "/" : "") + kept.join("/");
  if (win) base = base.replace(/\//g, "\\");
  return base || (rootNorm.startsWith("/") ? "/" : root);
}

function resolveDisplayBreadcrumb(root, currentPath, fallbackFile) {
  const rel = currentPath || fallbackFile || "";
  if (!rel) return root?.split(/[\\/]/).pop() ?? "";
  const stripped = stripRootPrefix(root, rel);
  return formatBreadcrumb(root, stripped !== null ? stripped : rel);
}

function resolveFullFilePath(root, knownJailRoot, currentPath, fallbackFile) {
  if (knownJailRoot && currentPath) return joinPath(knownJailRoot, currentPath);
  if (root && fallbackFile && (!currentPath || currentPath === fallbackFile)) {
    return joinPath(root, fallbackFile);
  }
  if (root && currentPath) return joinPath(root, currentPath);
  return fallbackFile || currentPath || "";
}

function encodeCdpModifiers(mods) {
  if (!mods) return 0;
  return (mods.alt ? 1 : 0) | (mods.control ? 2 : 0) | (mods.platform ? 4 : 0) | (mods.shift ? 8 : 0);
}

function mapGpuiKeyToCdp(event, isDown) {
  const rawKey = typeof event?.key === "string" ? event.key : "";
  const lower = rawKey.toLowerCase();
  const mods = event?.modifiers || {};
  const hasChordMod = Boolean(mods.control || mods.platform || mods.alt);

  const special = GPUI_TO_CDP_KEY[lower];
  if (special) {
    return {
      key: special.key,
      code: special.code,
      text: isDown && !hasChordMod && special.text ? special.text : ""
    };
  }

  if (lower.length === 1 && lower >= "a" && lower <= "z") {
    const ch = mods.shift ? lower.toUpperCase() : lower;
    const text = isDown && !hasChordMod
      ? (typeof event?.key_char === "string" && event.key_char ? event.key_char : ch)
      : "";
    return { key: ch, code: `Key${lower.toUpperCase()}`, text };
  }

  if (lower.length === 1 && lower >= "0" && lower <= "9") {
    const ch = typeof event?.key_char === "string" && event.key_char ? event.key_char : lower;
    return {
      key: ch,
      code: `Digit${lower}`,
      text: isDown && !hasChordMod ? ch : ""
    };
  }

  const keyStr = typeof event?.key_char === "string" && event.key_char
    ? event.key_char
    : rawKey;
  const text = isDown && !hasChordMod
    ? (typeof event?.key_char === "string" && event.key_char
      ? event.key_char
      : (rawKey.length === 1 ? rawKey : ""))
    : "";
  return { key: keyStr, code: "", text };
}

function createAbortHandle() {
  if (typeof AbortController === "function") {
    const ac = new AbortController();
    return {
      signal: ac.signal,
      abort: () => {
        try { ac.abort(); } catch {}
      }
    };
  }
  return { signal: undefined, abort: () => {} };
}

function computeWslDistro(root, on) {
  if (on) return null;
  const wslSetting = typeof settings().wsl === "string" && settings().wsl ? settings().wsl : null;
  return wslSetting && String(root || "").startsWith("/") ? wslSetting : null;
}

function openUrlInOsBrowser(url) {
  if (typeof url !== "string" || !/^(https?:\/\/|mailto:)/i.test(url)) return;
  const platform = window()?.platform;
  if (platform === "windows") exec("rundll32", ["url.dll,FileProtocolHandler", url]).catch(() => null);
  else if (platform === "macos") exec("open", [url]).catch(() => null);
  else exec("xdg-open", [url]).catch(() => null);
}

function openPathInOsViewer(filePath) {
  if (typeof filePath !== "string" || !filePath.trim() || /[\r\n\0]/.test(filePath)) return;
  const platform = window()?.platform;
  if (platform === "windows") exec("rundll32", ["url.dll,FileProtocolHandler", filePath]).catch(() => null);
  else if (platform === "macos") exec("open", [filePath]).catch(() => null);
  else exec("xdg-open", [filePath]).catch(() => null);
}

function buildCheckerboardElement(width, height, tileColor, tileSize = 8) {
  const shellWindow = globalThis.window;
  if (
    !Number.isFinite(width) || !Number.isFinite(height) ||
    width <= 0 || height <= 0 ||
    typeof shellWindow?.paint_path !== "function" ||
    typeof Background?.checkerboard !== "function" ||
    typeof PathBuilder?.fill !== "function"
  ) {
    return null;
  }
  try {
    const path = PathBuilder.fill()
      .move_to(0, 0)
      .line_to(width, 0)
      .line_to(width, height)
      .line_to(0, height)
      .close()
      .build();
    return div()
      .absolute()
      .inset_0()
      .overflow_hidden()
      .child(shellWindow.paint_path(path, Background.checkerboard(tileColor, tileSize)).size_full());
  } catch {
    return null;
  }
}

function makeInstanceKey(prefix) {
  return `${prefix}:${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function makeNonce() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function classifyHtmlError(err) {
  const msg = String(err?.message || err || "Unknown preview error");
  if (err?.code === "NO_BROWSER" || /no local chromium-based browser/i.test(msg)) {
    return { kind: "no_browser", message: msg };
  }
  if (err?.code === "MERMAID_UNAVAILABLE") {
    return { kind: "mermaid_unavailable", message: msg };
  }
  if (/remote windows host preview/i.test(msg)) {
    return { kind: "remote_windows", message: msg };
  }
  return { kind: "error", message: msg };
}

function stopDragProp(_e, cx) {
  cx.stop_propagation();
}

function toolbarButton(id, label, t, onClick, { active = false, muted = false, width = null, titleColor = null, stopWindowDrag = false } = {}) {
  let el = h_flex()
    .id(id)
    .flex_none()
    .h(22)
    .px(width ? 0 : 6)
    .rounded(5)
    .items_center()
    .justify_center()
    .text_size(12)
    .bg(active ? t.selected : t.background)
    .text_color(titleColor || (muted ? t.dim : (active ? t.foreground : t.muted)))
    .cursor_pointer()
    .hover(s => s.bg(active ? t.selected : t.hover).text_color(t.foreground))
    .on_click(onClick)
    .child(label);
  if (width) el = el.w(width);
  if (stopWindowDrag) el = el.on_mouse_down("left", stopDragProp);
  return el;
}

async function directory(path, on) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows") return windowsDirectory();
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

function getActiveTabId() {
  const activeSpace = spaces().find(s => s?.active);
  return activeSpace?.tabs?.find(t => t?.active)?.id ?? null;
}

export default class Files extends View {
  init(initialProps, cx) {
    const p = initialProps ?? props() ?? {};
    this.initProps = p;

    if (p.previewMenu === true) {
      this.role = "menu";
      this.menuZoom = Number.isFinite(p.zoomPercent) ? p.zoomPercent : 100;
      this.menuColorScheme = p.colorScheme === "dark" ? "dark" : "light";
      return;
    }

    if (p.editorMenu === true) {
      this.role = "editor_menu";
      return;
    }

    if (p.editorTitlebar === true) {
      this.role = "editor_titlebar";
      return;
    }

    this.role = p.previewMode === "pane"
      ? "pane"
      : p.previewMode === "window"
        ? "window"
        : "sidebar";
    this.targetKey = makeInstanceKey(this.role);
    this.previewFocus = cx.focus_handle();
    this.lastMenuNonce = shared(MENU_SHARED_KEY)?.nonce ?? null;
    this.lastEditorMenuNonce = shared(EDITOR_MENU_SHARED_KEY)?.nonce ?? null;

    // Shared preview state across sidebar, pane, and window roles
    this.saved = new Map();
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    this.isMarkdown = false; this.isHtml = false; this.isMermaid = false; this.isMermaidMarkdown = false; this.isImage = false; this.viewMode = "preview"; this.rawText = null;
    this.rawLoading = false; this.rawFilePath = null; this.fileError = null;
    this.isBinaryFile = false;
    this.launchingEditor = false;
    this.launchingEditorAt = 0;
    this.watchedEditorTerminals = new Map();
    this.hasFileTransfer = false;
    this.lastFtStatusTs = null;
    this.lastFtCheckAt = 0;
    this.ftChecking = false;

    // Native raster image viewer state
    this.imageMeta = null;
    this.imageFit = true;
    this.imageZoom = 100;
    this.imagePanX = 0;
    this.imagePanY = 0;
    this.imageStageWidth = 0;
    this.imageStageHeight = 0;
    this.imageLoading = false;
    this.imageReloading = false;
    this.imageError = null;
    this.imageGen = 0;
    this.imageDragging = false;
    this.imageDragStartX = 0;
    this.imageDragStartY = 0;
    this.imageDragOriginPanX = 0;
    this.imageDragOriginPanY = 0;

    // HTML/SVG daemon & session state
    this.daemonClient = null;
    this.daemonPromise = null;
    this.sessionId = null;
    this.sessionGen = 0;
    this.openingHtml = false;
    this.sessionPaused = false;
    this.sessionHibernated = false;
    this.resumingSession = false;
    this.previewUrl = null;
    this.framePath = null;
    this.frameLayerState = null;
    this.frameLayers = [];
    this.frameSeq = 0;
    this.frameWidth = 0;
    this.frameHeight = 0;
    this.currentPath = "";
    this.currentPathFromDaemon = false;
    this.pageTitle = "";
    this.cursor = "default";
    this.blockedExternal = 0;
    this.canGoBack = false;
    this.canGoForward = false;
    this.allowExternal = Boolean(p.allowExternal);
    this.colorScheme = p.colorScheme === "dark" ? "dark" : "light";
    this.zoomPercent = Number.isFinite(p.zoomPercent) ? p.zoomPercent : 100;
    this.htmlError = null;
    this.fallbackSimpleHtml = false;
    this.simpleHtmlText = null;
    this.repoRoot = null;
    this.jailRoot = null;
    this.linkedMarkdownReturn = null;
    this.linkedMarkdownDisplayPath = "";
    this.allowExternalByPath = new Map();
    this.colorSchemeByPath = new Map();
    this.zoomByPath = new Map();
    this.reloadingHtml = false;

    // Viewport, input, polling, and watch state
    this.panelWidth = this.role === "sidebar" ? 368 : 760;
    this.stageWidth = 0;
    this.stageHeight = 0;
    this.lastSentCssW = 0;
    this.lastSentCssH = 0;
    this.lastSentDpr = 0;
    this.lastVisibilityActive = false;
    this.resizeTimer = null;
    this.dragging = false;
    this.mouseQueue = createMouseInputQueue();
    this.flushingMouse = false;
    this.lastHoverSentAt = 0;
    this.pendingWheelX = 0;
    this.pendingWheelY = 0;
    this.pendingWheelPos = { x: 0, y: 0, modifiers: 0 };
    this.flushingWheel = false;
    this.pollGen = 0;
    this.pollAbort = null;
    this.sidebarWatchHandle = null;
    this.standaloneWatchHandle = null;
    this.standaloneWatchedRoot = null;
    this.closing = false;

    if (this.role === "pane" || this.role === "window") {
      this.root = p.root || "";
      this.on = p.on || null;
      this.file = p.path || "";
      this.currentPath = this.file;
      this.isHtml = isHtmlOrSvg(this.file);
      this.isMermaid = isMermaidPath(this.file);
      this.isMarkdown = isMarkdownPath(this.file);
      this.isMermaidMarkdown = this.isMarkdown && p.mermaidMarkdown === true;
      this.isImage = !this.usesHtmlPreview() && !this.isMarkdown && isRasterImagePath(this.file);
      if (this.isImage) {
        this.imageFit = p.imageFit !== false;
        this.imageZoom = Number.isFinite(p.zoomPercent) ? clampZoom(p.zoomPercent, IMAGE_ZOOM_STEPS) : 100;
      }
      this.context = { key: `standalone:${this.on || "local"}:${this.root}`, cwd: this.root, on: this.on };
      if (typeof checking === "function" && checking()) return;
      if (this.file) {
        this.loadStandaloneRepoRoot(cx);
        if (this.usesHtmlPreview()) {
          this.openHtmlSession(cx);
          if (this.isMermaidMarkdown) {
            this.loadRawText(this.file, cx);
          }
        } else if (this.isImage) {
          this.loadImageMedia(cx, { silent: false });
        } else {
          this.loadRawText(this.file, cx);
        }
        this.startStandaloneWatch(cx);
      }
      cx.timer.every(1500, cx2 => this.syncVisibilityAndPoll(cx2));
      cx.timer.every(REMOTE_POLL_MS, cx2 => {
        this.pollRemoteHtmlStat(cx2);
        this.pollStandaloneImageMedia(cx2);
        if (this.on && !this.usesHtmlPreview() && !this.isImage && (this.file || this.linkedMarkdownReturn) && window()?.visible !== false && this.isTabActive()) {
          this.reloadOpenFile(cx2, { preserveOnError: true });
        }
      });
      return;
    }

    if (typeof checking === "function" && checking()) return;
    this.refreshFileTransferPresence(cx, true);
    this.refresh(cx, { fromWatch: false });
    cx.timer.every(1500, cx2 => this.syncVisibilityAndPoll(cx2));
    cx.timer.every(REMOTE_POLL_MS, cx2 => {
      this.refreshFileTransferPresence(cx2, true);
      this.refresh(cx2, { fromWatch: false });
    });
  }

  async close(cx) {
    if (this.role === "menu" || this.role === "editor_menu" || this.role === "editor_titlebar") return;
    this.closing = true;
    this.mouseQueue.clear();
    this.imageGen += 1;
    this.stopLongPoll();
    if (this.resizeTimer) {
      try { this.resizeTimer.cancel(); } catch {}
      this.resizeTimer = null;
    }
    if (this.sidebarWatchHandle) {
      try { this.sidebarWatchHandle.cancel(); } catch {}
      this.sidebarWatchHandle = null;
    }
    if (this.standaloneWatchHandle) {
      try { this.standaloneWatchHandle.cancel(); } catch {}
      this.standaloneWatchHandle = null;
    }
    const client = this.daemonClient;
    const targets = new Set();
    if (this.sessionId) {
      targets.add(this.sessionId);
      this.sessionId = null;
    }
    for (const snap of this.saved.values()) {
      if (snap?.sessionId) {
        targets.add(snap.sessionId);
      }
    }
    const shouldShutdownDaemon = this.role === "sidebar";
    if (!shouldShutdownDaemon && (!client || targets.size === 0)) return;

    const abort = createAbortHandle();
    const jobs = [];
    if (client) {
      for (const id of targets) {
        jobs.push(client.close(id, abort.signal).catch(() => null));
      }
    }
    if (shouldShutdownDaemon) {
      if (client) {
        jobs.push(client.shutdown(true, abort.signal).catch(() => null));
      } else {
        jobs.push((async () => {
          try {
            const raw = await readTextFile(this.daemonPaths().lockfilePath);
            if (!raw || abort.signal?.aborted) return;
            const info = JSON.parse(raw);
            if (!info?.port || !info?.token || abort.signal?.aborted) return;
            const fallbackClient = createHtmlPreviewClient({ port: info.port, token: info.token });
            await fallbackClient.shutdown(true, abort.signal).catch(() => null);
          } catch {
            // Daemon not running or lockfile unreadable during shutdown.
          }
        })());
      }
    }
    const req = Promise.allSettled(jobs);

    if (typeof cx?.sleep === "function") {
      await Promise.race([
        req,
        cx.sleep(CLOSE_TIMEOUT_MS).then(() => {
          abort.abort();
        })
      ]);
    } else {
      await req;
    }
  }

  isTabActive() {
    if (this.role !== "pane") return true;
    const allSpaces = spaces();
    const propPane = this.initProps?.pane;
    if (propPane) {
      const paneInfo = panes().find(p => p.pane === propPane);
      if (paneInfo?.tab) {
        for (const s of allSpaces) {
          const tab = (s.tabs || []).find(t => t.id === paneInfo.tab);
          if (tab) return Boolean(s.active && tab.active);
        }
      }
    }
    const tabId = this.initProps?.tabId;
    if (tabId && allSpaces.length > 0) {
      for (const s of allSpaces) {
        const tab = (s.tabs || []).find(t => t.id === tabId);
        if (tab) return Boolean(s.active && tab.active);
      }
    }
    return true;
  }

  usesHtmlPreview() {
    return Boolean(this.isHtml || this.isMermaid || this.isMermaidMarkdown);
  }

  shouldPreviewBeActive() {
    if (this.closing) return false;
    if (!this.file || !this.usesHtmlPreview()) return false;
    if (this.viewMode !== "preview") return false;
    if (this.fallbackSimpleHtml || this.htmlError) return false;
    if (window()?.visible === false) return false;
    return this.isTabActive();
  }

  syncVisibilityAndPoll(cx) {
    if (this.closing || !this.sessionId) return;
    const active = this.shouldPreviewBeActive();
    const becameActive = active && !this.lastVisibilityActive;
    this.lastVisibilityActive = active;
    if (active) {
      if (this.sessionPaused && (becameActive || !this.sessionHibernated)) {
        this.resumeHtmlSession(cx);
      } else if (!this.pollAbort && !this.openingHtml && !this.resumingSession && !this.sessionHibernated) {
        this.startLongPoll(cx);
      }
    } else if (!this.sessionPaused) {
      this.pauseHtmlSession(cx);
    }
  }

  daemonPaths() {
    const base = appHome();
    return {
      daemonScript: joinPath(base, "mods", "my-files", "html-preview-daemon.mjs"),
      lockfilePath: joinPath(base, "data", "my-files-preview-daemon.json"),
      framesDir: joinPath(base, "data", "my-files-preview")
    };
  }

  async ensureDaemonClient() {
    if (this.daemonClient) return this.daemonClient;
    if (this.daemonPromise) return this.daemonPromise;
    this.daemonPromise = (async () => {
      const { daemonScript, lockfilePath, framesDir } = this.daemonPaths();
      const res = await exec(
        "node",
        [daemonScript, "--ensure", lockfilePath, "--frames-dir", framesDir],
        { timeout: DAEMON_ENSURE_TIMEOUT_MS }
      );
      if (res.code !== 0) {
        throw new Error((res.stderr || res.stdout || "Failed to start HTML preview daemon").trim());
      }
      let lockInfo;
      try {
        lockInfo = JSON.parse((res.stdout || "").trim());
      } catch {
        throw new Error("Invalid response from HTML preview daemon startup");
      }
      if (!lockInfo?.port || !lockInfo?.token) {
        throw new Error("HTML preview daemon lock info missing port or token");
      }
      this.daemonClient = createHtmlPreviewClient({ port: lockInfo.port, token: lockInfo.token });
      return this.daemonClient;
    })();
    try {
      return await this.daemonPromise;
    } finally {
      this.daemonPromise = null;
    }
  }

  stopLongPoll() {
    this.pollGen += 1;
    if (this.pollAbort) {
      this.pollAbort.abort();
      this.pollAbort = null;
    }
  }

  teardownSession(sessionId, { forcePause = false } = {}) {
    if (!sessionId || !this.daemonClient) return Promise.resolve();
    const client = this.daemonClient;
    const abort = createAbortHandle();
    const call = forcePause
      ? client.pause(sessionId, abort.signal)
      : client.close(sessionId, abort.signal);
    return call.catch(() => null);
  }

  detachActiveSession({ forcePause = false } = {}) {
    this.sessionGen += 1;
    this.stopLongPoll();
    const oldSessionId = this.sessionId;
    this.sessionId = null;
    this.openingHtml = false;
    this.resumingSession = false;
    this.sessionPaused = false;
    this.sessionHibernated = false;
    this.reloadingHtml = false;
    this.previewUrl = null;
    this.framePath = null;
    this.frameLayerState = null;
    this.frameLayers = [];
    this.frameSeq = 0;
    this.frameWidth = 0;
    this.frameHeight = 0;
    this.currentPath = "";
    this.currentPathFromDaemon = false;
    this.jailRoot = null;
    this.pageTitle = "";
    this.cursor = "default";
    this.blockedExternal = 0;
    this.canGoBack = false;
    this.canGoForward = false;
    this.lastSentCssW = 0;
    this.lastSentCssH = 0;
    this.lastSentDpr = 0;
    this.htmlError = null;
    this.fallbackSimpleHtml = false;
    this.simpleHtmlText = null;
    this.linkedMarkdownReturn = null;
    this.linkedMarkdownDisplayPath = "";
    this.dragging = false;
    this.mouseQueue.clear();
    this.pendingWheelX = 0;
    this.pendingWheelY = 0;
    if (oldSessionId) {
      this.teardownSession(oldSessionId, { forcePause });
    }
  }

  pauseHtmlSession(cx) {
    this.stopLongPoll();
    this.mouseQueue.clear();
    this.dragging = false;
    if (!this.sessionId || !this.daemonClient) return;
    if (this.sessionPaused) return;
    this.sessionPaused = true;
    const sessionId = this.sessionId;
    const client = this.daemonClient;
    if (cx && typeof cx.spawn === "function") {
      cx.spawn(async () => {
        await client.pause(sessionId).catch(() => null);
      });
    } else {
      client.pause(sessionId).catch(() => null);
    }
  }

  resumeHtmlSession(cx) {
    if (!this.sessionId || !this.daemonClient || this.resumingSession || this.openingHtml) return;
    if (!this.shouldPreviewBeActive()) return;
    this.resumingSession = true;
    const sessionId = this.sessionId;
    const expectedGen = this.sessionGen;
    const client = this.daemonClient;
    cx.spawn(async cx2 => {
      try {
        const res = await client.resume(sessionId);
        if (this.sessionGen !== expectedGen || this.sessionId !== sessionId) return;
        this.sessionPaused = false;
        this.sessionHibernated = false;
        this.applyFramePayload(res);
        if (this.shouldPreviewBeActive()) {
          this.startLongPoll(cx2);
        }
        cx2.notify();
      } catch (err) {
        if (this.sessionGen !== expectedGen || this.sessionId !== sessionId) return;
        const staleDaemon = isDaemonStaleOrUnreachableError(err);
        if (err?.status === 404 || staleDaemon) {
          if (staleDaemon && this.daemonClient === client) this.daemonClient = null;
          this.sessionId = null;
          this.sessionPaused = false;
          this.sessionHibernated = false;
          this.resumingSession = false;
          this.openHtmlSession(cx2);
          return;
        }
        this.htmlError = classifyHtmlError(err);
        cx2.notify();
      } finally {
        if (this.sessionGen === expectedGen) this.resumingSession = false;
      }
    });
  }

  pushFrameLayer(path) {
    if (typeof path !== "string" || !path) return;
    this.frameLayerState = updateFrameLayerStack(this.frameLayerState, path, Date.now());
    this.frameLayers = this.frameLayerState.layers;
  }

  applyFramePayload(res) {
    if (!res || typeof res !== "object") return false;
    let changed = false;
    if (typeof res.seq === "number" && res.seq > this.frameSeq) {
      this.frameSeq = res.seq;
      changed = true;
    }
    if (typeof res.framePath === "string" && res.framePath && res.framePath !== this.framePath) {
      this.framePath = res.framePath;
      this.pushFrameLayer(res.framePath);
      changed = true;
    }
    if (Number.isFinite(res.width) && res.width > 0 && res.width !== this.frameWidth) {
      this.frameWidth = res.width;
      changed = true;
    }
    if (Number.isFinite(res.height) && res.height > 0 && res.height !== this.frameHeight) {
      this.frameHeight = res.height;
      changed = true;
    }
    if (typeof res.cursor === "string" && res.cursor && res.cursor !== this.cursor) {
      this.cursor = res.cursor;
      changed = true;
    }
    if (typeof res.currentPath === "string" && res.currentPath && res.currentPath !== this.currentPath) {
      this.currentPath = res.currentPath;
      this.currentPathFromDaemon = true;
      changed = true;
    }
    if (typeof res.title === "string" && res.title !== this.pageTitle) {
      this.pageTitle = res.title;
      changed = true;
    }
    if (typeof res.blockedExternal === "number" && res.blockedExternal !== this.blockedExternal) {
      this.blockedExternal = res.blockedExternal;
      changed = true;
    }
    if (typeof res.canGoBack === "boolean" && res.canGoBack !== this.canGoBack) {
      this.canGoBack = res.canGoBack;
      changed = true;
    }
    if (typeof res.canGoForward === "boolean" && res.canGoForward !== this.canGoForward) {
      this.canGoForward = res.canGoForward;
      changed = true;
    }
    if (typeof res.previewUrl === "string" && res.previewUrl && res.previewUrl !== this.previewUrl) {
      this.previewUrl = res.previewUrl;
      changed = true;
    }
    return changed;
  }

  currentStageMetrics() {
    const zoom = Number(settings().zoom) || 1;
    const fallbackW = this.role === "sidebar" ? 368 : 760;
    const fallbackH = this.role === "sidebar" ? 560 : 520;
    const cssW = Math.max(1, Math.round(this.stageWidth > 0 ? this.stageWidth / zoom : fallbackW));
    const cssH = Math.max(1, Math.round(this.stageHeight > 0 ? this.stageHeight / zoom : fallbackH));
    const dpr = Math.min(2, Math.max(1, Math.round(zoom * 2 * 100) / 100));
    return { width: cssW, height: cssH, dpr };
  }

  mapEventToCss(event) {
    const local = event?.local_position;
    if (!local) return null;
    const zoom = Number(settings().zoom) || 1;
    const cssW = this.stageWidth > 0 ? Math.max(1, Math.round(this.stageWidth / zoom)) : (this.frameWidth || 0);
    const cssH = this.stageHeight > 0 ? Math.max(1, Math.round(this.stageHeight / zoom)) : (this.frameHeight || 0);
    return mapPointerToCss({
      localX: local.x,
      localY: local.y,
      herdrZoom: zoom,
      stageWidth: cssW,
      stageHeight: cssH
    });
  }

  openHtmlSession(cx) {
    if (!this.file || !this.root || this.closing) return;
    if (this.openingHtml) return;
    const expectedGen = ++this.sessionGen;
    this.stopLongPoll();
    this.openingHtml = true;
    this.resumingSession = false;
    this.htmlError = null;
    this.fallbackSimpleHtml = false;
    this.simpleHtmlText = null;
    this.sessionPaused = false;
    this.sessionHibernated = false;
    this.framePath = null;
    this.frameLayerState = null;
    this.frameLayers = [];

    const root = this.root;
    const filePath = this.file;
    const on = this.on ?? null;
    const wslDistro = computeWslDistro(root, on);
    const { width, height, dpr } = this.currentStageMetrics();
    const prefKey = `${root}::${filePath}`;
    if (this.role === "sidebar") {
      if (this.allowExternalByPath.has(prefKey)) this.allowExternal = this.allowExternalByPath.get(prefKey);
      else this.allowExternal = false;
      if (this.colorSchemeByPath.has(prefKey)) this.colorScheme = this.colorSchemeByPath.get(prefKey);
      else this.colorScheme = "light";
      if (this.zoomByPath.has(prefKey)) this.zoomPercent = this.zoomByPath.get(prefKey);
      else this.zoomPercent = 100;
    }

    const allowExternal = this.allowExternal;
    const colorScheme = this.colorScheme;
    const zoomPercent = this.zoomPercent;
    const openOpts = {
      root,
      path: filePath,
      on,
      wslDistro,
      width,
      height,
      dpr,
      allowExternal,
      colorScheme,
      zoomPercent,
      renderMarkdownDocs: Boolean(this.isMermaidMarkdown)
    };

    cx.spawn(async cx2 => {
      let activeClient = null;
      try {
        activeClient = await this.ensureDaemonClient();
        if (this.sessionGen !== expectedGen || this.closing) return;
        let res;
        try {
          res = await activeClient.openSession(openOpts);
        } catch (firstErr) {
          if (isDaemonStaleOrUnreachableError(firstErr)) {
            if (this.daemonClient === activeClient) this.daemonClient = null;
            const freshClient = await this.ensureDaemonClient();
            if (this.sessionGen !== expectedGen || this.closing) return;
            activeClient = freshClient;
            res = await activeClient.openSession(openOpts);
          } else {
            throw firstErr;
          }
        }
        if (this.sessionGen !== expectedGen || this.closing) {
          if (res?.sessionId) {
            activeClient.close(res.sessionId).catch(() => null);
          }
          return;
        }
        this.sessionId = res.sessionId;
        this.previewUrl = res.previewUrl || null;
        this.lastSentCssW = res.width || width;
        this.lastSentCssH = res.height || height;
        this.lastSentDpr = dpr;
        this.frameSeq = typeof res.seq === "number" ? res.seq : 0;
        this.framePath = res.framePath || null;
        this.frameLayerState = null;
        this.frameLayers = [];
        if (this.framePath) this.pushFrameLayer(this.framePath);
        this.frameWidth = res.width || width;
        this.frameHeight = res.height || height;
        this.pageTitle = res.title || "";
        this.currentPath = res.currentPath || filePath;
        this.currentPathFromDaemon = Boolean(res.currentPath);
        const inferred = inferJailRoot(root, filePath, res.currentPath);
        if (inferred) this.jailRoot = inferred;
        this.blockedExternal = typeof res.blockedExternal === "number" ? res.blockedExternal : 0;
        this.cursor = res.cursor || "default";
        this.colorScheme = res.colorScheme === "dark" ? "dark" : "light";
        this.zoomPercent = Number.isFinite(res.zoomPercent) ? res.zoomPercent : zoomPercent;
        this.canGoBack = Boolean(res.canGoBack);
        this.canGoForward = Boolean(res.canGoForward);

        // Flush resize if stage changed while openSession was in flight.
        const latest = this.currentStageMetrics();
        if (latest.width !== this.lastSentCssW || latest.height !== this.lastSentCssH) {
          this.flushResize(cx2);
        }

        if (this.shouldPreviewBeActive()) {
          this.startLongPoll(cx2);
        } else {
          this.pauseHtmlSession(cx2);
        }
      } catch (err) {
        if (this.sessionGen !== expectedGen || this.closing) return;
        if (isDaemonStaleOrUnreachableError(err) && activeClient && this.daemonClient === activeClient) {
          this.daemonClient = null;
        }
        this.htmlError = classifyHtmlError(err);
        if (
          this.isMermaidMarkdown &&
          this.file === filePath &&
          this.rawText === null &&
          !this.rawLoading &&
          !this.fileError
        ) {
          this.loadRawText(filePath, cx2);
        }
      } finally {
        if (this.sessionGen === expectedGen) {
          this.openingHtml = false;
          cx2.notify();
        }
      }
    });
  }

  startLongPoll(cx) {
    if (!this.sessionId || !this.daemonClient || !this.shouldPreviewBeActive()) return;
    this.stopLongPoll();
    const gen = this.pollGen;
    const sessionId = this.sessionId;
    const client = this.daemonClient;

    cx.spawn(async cx2 => {
      let consecutiveTransportErrors = 0;
      while (this.pollGen === gen && this.sessionId === sessionId && this.shouldPreviewBeActive()) {
        const abort = createAbortHandle();
        this.pollAbort = abort;
        try {
          const res = await client.nextFrame(sessionId, {
            after: this.frameSeq,
            timeout: POLL_TIMEOUT_MS,
            signal: abort.signal
          });
          consecutiveTransportErrors = 0;
          if (this.pollGen !== gen || this.sessionId !== sessionId) break;
          if (res?.hibernated) {
            this.sessionHibernated = true;
            this.sessionPaused = true;
            this.applyFramePayload(res);
            cx2.notify();
            break;
          }
          const uiChanged = this.applyFramePayload(res);
          if (res?.externalClickUrl) {
            openUrlInOsBrowser(res.externalClickUrl);
          }
          if (res?.markdownPath) {
            this.handleMarkdownNavigation(res.markdownPath, cx2);
            break;
          }
          if (uiChanged) cx2.notify();
        } catch (err) {
          if (abort.signal?.aborted || this.pollGen !== gen || this.sessionId !== sessionId) break;
          if (err?.status === 404) {
            this.sessionId = null;
            this.htmlError = { kind: "error", message: "Preview session closed. Click Retry to reopen." };
            cx2.notify();
            break;
          }
          if (err?.status === 401) {
            if (this.daemonClient === client) this.daemonClient = null;
            this.sessionId = null;
            this.openHtmlSession(cx2);
            break;
          }
          if (isDaemonStaleOrUnreachableError(err)) {
            consecutiveTransportErrors += 1;
            if (consecutiveTransportErrors >= 2) {
              if (this.daemonClient === client) this.daemonClient = null;
              this.sessionId = null;
              this.openHtmlSession(cx2);
              break;
            }
            await cx2.sleep(250);
            continue;
          }
          await cx2.sleep(500);
        } finally {
          if (this.pollAbort === abort) this.pollAbort = null;
        }
      }
    });
  }

  handleMarkdownNavigation(markdownRelPath, cx) {
    const knownJailRoot = this.jailRoot || this.repoRoot;
    const targetFull = resolveFullFilePath(this.root, knownJailRoot, markdownRelPath, null);
    this.pauseHtmlSession(cx);
    if (this.role === "sidebar") {
      const rel = stripRootPrefix(this.root, targetFull);
      if (rel !== null) {
        const segs = rel.split("/");
        segs.pop();
        for (let i = 1; i <= segs.length; i++) {
          this.folders.add(segs.slice(0, i).join("/"));
        }
        this.show(rel, cx);
      } else {
        this.linkedMarkdownReturn = {
          file: this.file,
          currentPath: this.currentPath,
          sessionId: this.sessionId
        };
        this.linkedMarkdownDisplayPath = markdownRelPath;
        this.isHtml = false;
        this.isMermaid = false;
        this.isMermaidMarkdown = false;
        this.isImage = false;
        this.isMarkdown = true;
        this.viewMode = "preview";
        this.rawText = null;
        this.fileError = null;
        this.loadRawTextAbsolute(targetFull, cx, markdownRelPath);
      }
      cx.notify();
      return;
    }

    this.linkedMarkdownReturn = {
      file: this.file,
      currentPath: this.currentPath,
      sessionId: this.sessionId
    };
    this.linkedMarkdownDisplayPath = markdownRelPath;
    this.isHtml = false;
    this.isMermaid = false;
    this.isMermaidMarkdown = false;
    this.isImage = false;
    this.isMarkdown = true;
    this.viewMode = "preview";
    this.rawText = null;
    this.fileError = null;
    this.loadRawTextAbsolute(targetFull, cx, markdownRelPath);
    cx.notify();
  }

  returnFromLinkedMarkdown(cx) {
    const ret = this.linkedMarkdownReturn;
    if (!ret) return;
    this.dragging = false;
    this.mouseQueue.clear();
    this.linkedMarkdownReturn = null;
    this.linkedMarkdownDisplayPath = "";
    this.code?.release(); this.code = null; this.rawText = null; this.rawFilePath = null; this.fileError = null;
    this.file = ret.file;
    this.currentPath = ret.currentPath || ret.file;
    this.isMarkdown = false;
    this.isImage = false;
    this.isMermaid = isMermaidPath(this.file);
    this.isMermaidMarkdown = false;
    this.isHtml = isHtmlOrSvg(this.file);
    this.viewMode = "preview";
    if (this.sessionId && this.sessionPaused) {
      this.resumeHtmlSession(cx);
    } else if (!this.sessionId) {
      this.openHtmlSession(cx);
    }
    cx.notify();
  }

  flushResize(cx) {
    if (!this.sessionId || !this.daemonClient || this.sessionPaused) return;
    const { width, height, dpr } = this.currentStageMetrics();
    if (width === this.lastSentCssW && height === this.lastSentCssH && dpr === this.lastSentDpr) return;
    this.lastSentCssW = width;
    this.lastSentCssH = height;
    this.lastSentDpr = dpr;
    const sessionId = this.sessionId;
    const client = this.daemonClient;
    cx.spawn(async cx2 => {
      try {
        const res = await client.resize(sessionId, { width, height, dpr });
        if (this.sessionId === sessionId && this.applyFramePayload(res)) cx2.notify();
      } catch {
        // Ignore transient resize errors
      }
    });
  }

  sendMouse(payload, cx, updateCursor = false) {
    if (!this.sessionId || !this.daemonClient) return;
    this.mouseQueue.enqueue(payload, updateCursor);
    this.pumpMouseQueue(cx);
  }

  pumpMouseQueue(cx) {
    if (this.flushingMouse || !this.sessionId || !this.daemonClient || this.closing) return;
    if (this.mouseQueue.length === 0) return;
    this.flushingMouse = true;
    const sessionId = this.sessionId;
    const client = this.daemonClient;
    cx.spawn(async cx2 => {
      try {
        while (this.sessionId === sessionId && !this.closing) {
          const item = this.mouseQueue.shift();
          if (!item) break;
          const res = await client.mouse(sessionId, item.payload);
          if (this.sessionId !== sessionId) break;
          if (this.sessionHibernated) {
            this.sessionHibernated = false;
            this.sessionPaused = false;
            if (this.shouldPreviewBeActive()) this.startLongPoll(cx2);
          }
          if (item.updateCursor && typeof res?.cursor === "string" && res.cursor !== this.cursor) {
            this.cursor = res.cursor;
            cx2.notify();
          }
        }
      } catch {
        // Ignore transient input errors
      } finally {
        this.flushingMouse = false;
        if (this.sessionId === sessionId && !this.closing && this.mouseQueue.length > 0) {
          this.pumpMouseQueue(cx2);
        }
      }
    });
  }

  enqueueWheel(deltaX, deltaY, x, y, modifiers, cx) {
    if (!this.sessionId || !this.daemonClient) return;
    const dx = deltaX === 0 ? 0 : deltaX;
    const dy = deltaY === 0 ? 0 : deltaY;
    this.pendingWheelX += dx;
    this.pendingWheelY += dy;
    this.pendingWheelPos = { x, y, modifiers };
    if (this.flushingWheel) return;
    this.flushingWheel = true;
    const sessionId = this.sessionId;
    const client = this.daemonClient;
    cx.spawn(async cx2 => {
      try {
        while (this.sessionId === sessionId && (this.pendingWheelX !== 0 || this.pendingWheelY !== 0)) {
          const sendX = this.pendingWheelX;
          const sendY = this.pendingWheelY;
          const pos = this.pendingWheelPos;
          this.pendingWheelX = 0;
          this.pendingWheelY = 0;
          await client.wheel(sessionId, {
            x: pos.x,
            y: pos.y,
            deltaX: sendX,
            deltaY: sendY,
            modifiers: pos.modifiers
          });
          if (this.sessionId === sessionId && this.sessionHibernated) {
            this.sessionHibernated = false;
            this.sessionPaused = false;
            if (this.shouldPreviewBeActive()) this.startLongPoll(cx2);
          }
        }
      } catch {
        // Ignore transient wheel errors
      } finally {
        this.flushingWheel = false;
      }
    });
  }

  sendKey(type, event, cx) {
    if (!this.sessionId || !this.daemonClient || this.sessionPaused) return;
    const mapped = mapGpuiKeyToCdp(event, type === "down");
    if (!mapped.key && !mapped.text) return;
    const sessionId = this.sessionId;
    const client = this.daemonClient;
    const modifiers = encodeCdpModifiers(event?.modifiers);
    cx.spawn(async () => {
      await client.key(sessionId, {
        type,
        key: mapped.key,
        code: mapped.code,
        text: mapped.text,
        modifiers
      }).catch(() => null);
    });
  }

  copyHtmlSelection(cx) {
    if (!this.sessionId || !this.daemonClient) return;
    const sessionId = this.sessionId;
    const client = this.daemonClient;
    cx.spawn(async cx2 => {
      try {
        const res = await client.copy(sessionId);
        if (typeof res?.text === "string" && res.text.length > 0) {
          cx2.write_to_clipboard(res.text);
        }
      } catch {
        // Ignore copy failure
      }
    });
  }

  reloadHtmlSession(cx, clearCache = true) {
    if (this.reloadingHtml) return;
    if (this.isMermaidMarkdown && clearCache) {
      this.reloadOpenFile(cx, { preserveOnError: true });
    }
    if (!this.sessionId || !this.daemonClient) {
      this.openHtmlSession(cx);
      return;
    }
    this.reloadingHtml = true;
    const sessionId = this.sessionId;
    const client = this.daemonClient;
    cx.spawn(async cx2 => {
      try {
        const res = await client.reload(sessionId, { clearCache });
        if (this.sessionId !== sessionId) return;
        this.sessionPaused = false;
        this.sessionHibernated = false;
        this.htmlError = null;
        this.applyFramePayload(res);
        if (this.shouldPreviewBeActive() && !this.pollAbort) this.startLongPoll(cx2);
        cx2.notify();
      } catch (err) {
        if (this.sessionId !== sessionId) return;
        const staleDaemon = isDaemonStaleOrUnreachableError(err);
        if (err?.status === 404 || staleDaemon) {
          if (staleDaemon && this.daemonClient === client) this.daemonClient = null;
          this.sessionId = null;
          this.openHtmlSession(cx2);
          return;
        }
        this.htmlError = classifyHtmlError(err);
        cx2.notify();
      } finally {
        this.reloadingHtml = false;
      }
    });
  }

  setHtmlZoom(nextZoom, cx) {
    const clamped = stepZoom(nextZoom, 0, HTML_ZOOM_STEPS);
    this.zoomPercent = clamped;
    if (this.root && this.file) this.zoomByPath.set(`${this.root}::${this.file}`, clamped);
    if (!this.sessionId || !this.daemonClient) {
      cx.notify();
      return;
    }
    const sessionId = this.sessionId;
    const client = this.daemonClient;
    cx.spawn(async cx2 => {
      try {
        const res = await client.zoom(sessionId, clamped);
        if (this.sessionId === sessionId) {
          if (Number.isFinite(res?.zoomPercent)) this.zoomPercent = res.zoomPercent;
          this.applyFramePayload(res);
          cx2.notify();
        }
      } catch {
        cx2.notify();
      }
    });
    cx.notify();
  }

  stepHtmlZoom(dir, cx) {
    this.setHtmlZoom(stepZoom(this.zoomPercent, dir, HTML_ZOOM_STEPS), cx);
  }

  toggleHtmlTheme(cx) {
    const nextScheme = this.colorScheme === "dark" ? "light" : "dark";
    this.colorScheme = nextScheme;
    if (this.root && this.file) this.colorSchemeByPath.set(`${this.root}::${this.file}`, nextScheme);
    if (!this.sessionId || !this.daemonClient) {
      cx.notify();
      return;
    }
    const sessionId = this.sessionId;
    const client = this.daemonClient;
    cx.spawn(async cx2 => {
      try {
        const res = await client.theme(sessionId, nextScheme);
        if (this.sessionId === sessionId) {
          if (res?.colorScheme === "dark" || res?.colorScheme === "light") this.colorScheme = res.colorScheme;
          this.applyFramePayload(res);
          cx2.notify();
        }
      } catch {
        cx2.notify();
      }
    });
    cx.notify();
  }

  toggleOfflinePolicy(cx) {
    const nextAllow = !this.allowExternal;
    this.allowExternal = nextAllow;
    if (this.root && this.file) this.allowExternalByPath.set(`${this.root}::${this.file}`, nextAllow);
    if (!this.sessionId || !this.daemonClient) {
      cx.notify();
      return;
    }
    const sessionId = this.sessionId;
    const client = this.daemonClient;
    cx.spawn(async cx2 => {
      try {
        const res = await client.policy(sessionId, nextAllow);
        if (this.sessionId === sessionId) {
          this.allowExternal = Boolean(res?.allowExternal);
          if (typeof res?.blockedExternal === "number") this.blockedExternal = res.blockedExternal;
          cx2.notify();
          this.reloadHtmlSession(cx2, false);
        }
      } catch {
        cx2.notify();
      }
    });
    cx.notify();
  }

  navigateHtml(action, cx) {
    if (!this.sessionId || !this.daemonClient) return;
    const sessionId = this.sessionId;
    const client = this.daemonClient;
    cx.spawn(async cx2 => {
      try {
        const res = await client.navigate(sessionId, { action });
        if (this.sessionId !== sessionId) return;
        this.applyFramePayload(res);
        if (res?.markdownPath) {
          this.handleMarkdownNavigation(res.markdownPath, cx2);
          return;
        }
        cx2.notify();
      } catch {
        // Ignore transient navigation errors
      }
    });
  }

  openInExternalBrowser(cx) {
    if (!this.sessionId || !this.daemonClient) {
      if (this.previewUrl) openUrlInOsBrowser(this.previewUrl);
      return;
    }
    const sessionId = this.sessionId;
    const client = this.daemonClient;
    const fallbackUrl = this.previewUrl;
    cx.spawn(async () => {
      try {
        const res = await client.markExternalBrowser(sessionId);
        openUrlInOsBrowser(res?.previewUrl || fallbackUrl);
      } catch {
        if (fallbackUrl) openUrlInOsBrowser(fallbackUrl);
      }
    });
  }

  openPreviewMenu(menuKind) {
    openOverlay({
      mod: "my-files",
      kind: "popup",
      width: 210,
      height: 320,
      at: "pointer",
      props: {
        previewMenu: true,
        menuKind,
        targetKey: this.targetKey,
        narrow: isNarrowToolbar(this.panelWidth),
        zoomPercent: this.zoomPercent,
        colorScheme: this.colorScheme,
        allowExternal: this.allowExternal,
        blockedExternal: this.blockedExternal,
        hasSession: Boolean(this.sessionId)
      }
    });
  }

  handleMenuAction(action, cx) {
    if (action === "copy") this.copyHtmlSelection(cx);
    else if (action === "reload") this.reloadHtmlSession(cx, true);
    else if (action === "open_browser") this.openInExternalBrowser(cx);
    else if (action === "zoom_in") this.stepHtmlZoom(1, cx);
    else if (action === "zoom_out") this.stepHtmlZoom(-1, cx);
    else if (action === "zoom_reset") this.setHtmlZoom(100, cx);
    else if (action === "toggle_theme") this.toggleHtmlTheme(cx);
  }

  isImageRemoteOrWsl() {
    return Boolean(this.on || computeWslDistro(this.root, this.on));
  }

  resetImageState() {
    this.imageGen += 1;
    this.imageMeta = null;
    this.imageFit = true;
    this.imageZoom = 100;
    this.imagePanX = 0;
    this.imagePanY = 0;
    this.imageLoading = false;
    this.imageReloading = false;
    this.imageError = null;
    this.imageDragging = false;
  }

  currentImageMetrics() {
    const zoom = Number(settings().zoom) || 1;
    const hasMeasuredViewport = this.imageStageWidth > 0 && this.imageStageHeight > 0;
    const fallbackW = this.role === "sidebar" ? 368 : 760;
    const fallbackH = this.role === "sidebar" ? 520 : 520;
    const viewW = hasMeasuredViewport ? this.imageStageWidth / zoom : fallbackW;
    const viewH = hasMeasuredViewport ? this.imageStageHeight / zoom : fallbackH;
    const imgW = this.imageMeta?.width > 0 ? this.imageMeta.width : 0;
    const imgH = this.imageMeta?.height > 0 ? this.imageMeta.height : 0;

    let scale;
    if (this.imageFit) {
      scale = (imgW > 0 && imgH > 0)
        ? computeFitScale({ imgW, imgH, viewW, viewH })
        : 1;
    } else {
      scale = clampZoom(this.imageZoom, IMAGE_ZOOM_STEPS) / 100;
    }

    const renderW = Math.max(1, Math.round((imgW > 0 ? imgW : viewW) * (imgW > 0 ? scale : (this.imageFit ? 1 : scale))));
    const renderH = Math.max(1, Math.round((imgH > 0 ? imgH : viewH) * (imgH > 0 ? scale : (this.imageFit ? 1 : scale))));
    const clamped = clampPanOffset({
      panX: this.imagePanX,
      panY: this.imagePanY,
      contentW: renderW,
      contentH: renderH,
      viewW,
      viewH
    });
    const canPan = hasMeasuredViewport && (renderW > viewW || renderH > viewH);
    const zoomPercent = Math.max(1, Math.round(scale * 100));
    return {
      hasMeasuredViewport,
      viewW,
      viewH,
      renderW,
      renderH,
      scale,
      zoomPercent,
      panX: clamped.panX,
      panY: clamped.panY,
      canPan
    };
  }

  clampImagePanInPlace() {
    const m = this.currentImageMetrics();
    this.imagePanX = m.panX;
    this.imagePanY = m.panY;
  }

  setImageFit(cx) {
    this.imageFit = true;
    this.imagePanX = 0;
    this.imagePanY = 0;
    this.imageDragging = false;
    cx.notify();
  }

  setImageZoom(nextZoom, cx) {
    this.imageFit = false;
    this.imageZoom = clampZoom(nextZoom, IMAGE_ZOOM_STEPS);
    this.clampImagePanInPlace();
    cx.notify();
  }

  stepImageZoom(dir, cx) {
    const current = this.currentImageMetrics().zoomPercent;
    this.setImageZoom(stepZoom(current, dir, IMAGE_ZOOM_STEPS), cx);
  }

  formatImageMetaText() {
    const meta = this.imageMeta;
    if (!meta) return "";
    const sizeText = formatByteSize(meta.bytes);
    if (meta.width && meta.height) {
      return `${meta.width}×${meta.height} · ${sizeText}`;
    }
    return sizeText;
  }

  openImageExternally() {
    if (!this.file) return;
    if (this.isImageRemoteOrWsl()) {
      if (!this.imageMeta?.relPath) return;
      openPathInOsViewer(joinPath(appHome(), this.imageMeta.relPath));
      return;
    }
    const fullPath = resolveFullFilePath(this.root, null, this.file, this.file);
    if (fullPath) openPathInOsViewer(fullPath);
  }

  loadImageMedia(cx, { silent = false } = {}) {
    if (!this.file || !this.root || this.closing || !cx) return;
    if (silent && (this.imageReloading || this.imageLoading)) return;
    const expectedGen = silent ? this.imageGen : ++this.imageGen;
    const filePath = this.file;
    const root = this.root;
    const on = this.on ?? null;
    const wslDistro = computeWslDistro(root, on);
    const context = this.context;

    if (silent) {
      this.imageReloading = true;
    } else {
      this.imageReloading = false;
      this.imageLoading = true;
      this.imageError = null;
    }

    cx.spawn(async cx2 => {
      let activeClient = null;
      try {
        activeClient = await this.ensureDaemonClient();
        if (this.imageGen !== expectedGen || this.file !== filePath || !this.current(context) || this.closing) return;
        let res;
        try {
          res = await activeClient.fetchMedia({ root, path: filePath, on, wslDistro });
        } catch (firstErr) {
          if (isDaemonStaleOrUnreachableError(firstErr)) {
            if (this.daemonClient === activeClient) this.daemonClient = null;
            const freshClient = await this.ensureDaemonClient();
            if (this.imageGen !== expectedGen || this.file !== filePath || !this.current(context) || this.closing) return;
            activeClient = freshClient;
            res = await activeClient.fetchMedia({ root, path: filePath, on, wslDistro });
          } else {
            throw firstErr;
          }
        }
        if (this.imageGen !== expectedGen || this.file !== filePath || !this.current(context) || this.closing) return;

        const nextMeta = {
          relPath: res.relPath,
          width: Number.isFinite(res.width) && res.width > 0 ? res.width : null,
          height: Number.isFinite(res.height) && res.height > 0 ? res.height : null,
          bytes: Number.isFinite(res.bytes) ? res.bytes : 0,
          mime: typeof res.mime === "string" ? res.mime : "",
          mtimeKey: res.mtimeKey ?? null
        };
        const hadMeta = Boolean(this.imageMeta);
        const mtimeChanged = !hadMeta || nextMeta.mtimeKey !== this.imageMeta.mtimeKey;
        const clearedError = Boolean(this.imageError);
        if (mtimeChanged || clearedError) {
          this.imageMeta = nextMeta;
          this.imageError = null;
          this.clampImagePanInPlace();
          cx2.notify();
        }
      } catch (err) {
        if (this.imageGen !== expectedGen || this.file !== filePath || !this.current(context) || this.closing) return;
        if (isDaemonStaleOrUnreachableError(err) && activeClient && this.daemonClient === activeClient) {
          this.daemonClient = null;
        }
        if (!silent || err?.status === 404) {
          this.imageMeta = null;
          this.imageError = err?.status === 404
            ? "This file is no longer available"
            : String(err?.message || err || "Cannot load image preview");
          cx2.notify();
        }
      } finally {
        if (this.imageGen === expectedGen) {
          if (silent) {
            this.imageReloading = false;
          } else {
            this.imageLoading = false;
            cx2.notify();
          }
        }
      }
    });
  }

  pollStandaloneImageMedia(cx) {
    if (this.closing || !this.isImage || !this.file || !this.root) return;
    if (window()?.visible === false || !this.isTabActive()) return;
    this.loadImageMedia(cx, { silent: true });
  }

  buildLaunchProps(mode) {
    const knownJailRoot = this.jailRoot || this.repoRoot;
    let launchRoot = this.root || "";
    let launchPath = this.file || "";
    if (!this.isImage && this.currentPathFromDaemon && this.currentPath) {
      if (knownJailRoot) {
        launchRoot = knownJailRoot;
        launchPath = this.currentPath;
      } else if (this.currentPath === this.file) {
        launchRoot = this.root || "";
        launchPath = this.file || "";
      }
    }
    const base = buildPreviewProps({
      mode,
      root: launchRoot,
      path: launchPath,
      on: this.on ?? null,
      allowExternal: this.allowExternal,
      colorScheme: this.colorScheme,
      zoomPercent: this.isImage ? (this.imageFit ? 100 : this.imageZoom) : this.zoomPercent,
      mermaidMarkdown: this.isMermaidMarkdown
    });
    const extra = {};
    if (this.isImage) extra.imageFit = this.imageFit;
    if (mode === "pane") {
      const tabId = getActiveTabId();
      if (tabId) extra.tabId = tabId;
    }
    return Object.keys(extra).length > 0 ? { ...base, ...extra } : base;
  }

  expandToSplitPane(cx) {
    if (!this.file || !this.root) return;
    const launchProps = this.buildLaunchProps("pane");
    if (this.role === "sidebar") {
      this.show(null, cx, false, { keepPaused: false });
      cx.notify();
    } else if (this.role === "window" && this.initProps?.overlay) {
      this.imageGen += 1;
      this.imageDragging = false;
      this.detachActiveSession({ forcePause: false });
      closeOverlay(this.initProps.overlay);
    }
    run("pane.split", {
      direction: "right",
      mod: "my-files",
      props: launchProps
    });
  }

  expandToOverlayWindow(cx) {
    if (!this.file || !this.root) return;
    const launchProps = this.buildLaunchProps("window");
    if (this.role === "sidebar") {
      this.show(null, cx, false, { keepPaused: false });
      cx.notify();
    }
    openOverlay({
      mod: "my-files",
      kind: "window",
      key: PREVIEW_WINDOW_KEY,
      width: 0.84,
      height: 0.88,
      props: launchProps
    });
  }

  closeWindowOverlay() {
    this.imageGen += 1;
    this.imageDragging = false;
    this.detachActiveSession({ forcePause: false });
    if (this.initProps?.overlay) closeOverlay(this.initProps.overlay);
  }

  switchToRawMode(cx) {
    if (this.usesHtmlPreview() && this.sessionId && !this.sessionPaused) {
      this.pauseHtmlSession(cx);
    }
    this.viewMode = "raw";
    this.fallbackSimpleHtml = false;
    const knownJailRoot = this.jailRoot || this.repoRoot;
    const fullPath = this.linkedMarkdownReturn && this.rawFilePath
      ? this.rawFilePath
      : resolveFullFilePath(this.root, knownJailRoot, this.currentPath, this.file);
    const displayPath = this.linkedMarkdownReturn
      ? (this.linkedMarkdownDisplayPath || this.file)
      : (this.currentPath || this.file);
    if (fullPath && (this.isMermaidMarkdown || this.rawText === null || this.rawFilePath !== fullPath)) {
      this.loadRawTextAbsolute(fullPath, cx, displayPath);
    }
    cx.notify();
  }

  switchToPreviewMode(cx) {
    this.viewMode = "preview";
    this.fallbackSimpleHtml = false;
    if (this.usesHtmlPreview()) {
      if (this.sessionId && this.sessionPaused) this.resumeHtmlSession(cx);
      else if (!this.sessionId) this.openHtmlSession(cx);
    }
    cx.notify();
  }

  activateSimpleMarkdownFallback(cx) {
    const targetPath = this.currentPath || this.file;
    const knownJailRoot = this.jailRoot || this.repoRoot;
    const fullPath = resolveFullFilePath(this.root, knownJailRoot, this.currentPath, this.file);
    this.detachActiveSession({ forcePause: false });
    this.currentPath = targetPath || "";
    this.currentPathFromDaemon = false;
    this.isMermaid = false;
    this.isMermaidMarkdown = false;
    this.isHtml = false;
    this.isMarkdown = true;
    this.htmlError = null;
    this.viewMode = "preview";
    if (fullPath && cx) {
      this.reloadOpenFile(cx, {
        preserveOnError: true,
        allowMermaidPromote: false,
        fullPath,
        displayPath: targetPath
      });
    }
    cx.notify();
  }

  activateSimpleHtmlFallback(cx) {
    this.fallbackSimpleHtml = true;
    this.viewMode = "preview";
    const fullPath = resolveFullFilePath(this.root, this.jailRoot || this.repoRoot, this.currentPath, this.file);
    if (this.simpleHtmlText === null && fullPath) {
      const on = this.on;
      cx.spawn(async cx2 => {
        try {
          const text = await readTextFile(fullPath, { on });
          if (!this.fallbackSimpleHtml) return;
          if (text === null) {
            this.fileError = "This file is no longer available";
          } else {
            const bounded = boundFileText(text);
            if (bounded.binary) this.fileError = "Binary file · no text preview";
            else this.simpleHtmlText = bounded.text;
          }
        } catch {
          this.fileError = "Cannot read this file for simple HTML preview (may exceed 1 MiB). Try Raw or install Edge/Chrome.";
        } finally {
          cx2.notify();
        }
      });
    }
    cx.notify();
  }

  pollRemoteHtmlStat(cx) {
    if (this.closing || !this.on || !this.usesHtmlPreview() || !this.sessionId || !this.daemonClient) return;
    if (!this.shouldPreviewBeActive() || this.sessionPaused) return;
    const sessionId = this.sessionId;
    const client = this.daemonClient;
    cx.spawn(async cx2 => {
      try {
        const res = await client.stat(sessionId);
        if (this.sessionId === sessionId && res?.changed && this.shouldPreviewBeActive()) {
          this.reloadHtmlSession(cx2, true);
        }
      } catch {
        // Ignore transient remote stat errors
      }
    });
  }

  loadStandaloneRepoRoot(cx) {
    if (!this.root) return;
    const cwd = this.root;
    const on = this.on;
    cx.spawn(async () => {
      const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
      if (top?.code === 0 && top.stdout.trim()) {
        this.repoRoot = top.stdout.trim();
      }
    });
  }

  startStandaloneWatch(cx) {
    if (this.on || !this.root || this.standaloneWatchedRoot === this.root) return;
    const root = this.root;
    const framesDir = this.daemonPaths().framesDir;
    this.standaloneWatchedRoot = root;
    cx.spawn(async cx2 => {
      try {
        while (!this.closing && this.standaloneWatchedRoot === root) {
          const watch = watchFolder(root);
          this.standaloneWatchHandle = watch;
          const changed = await watch;
          if (this.closing || this.standaloneWatchedRoot !== root) break;
          if (!Array.isArray(changed) || changed.length === 0) break;
          const relevant = changed.some(p => !isInsideDir(p, framesDir) && !isSwapOrTempWatchPath(p));
          if (!relevant) continue;
          if (this.usesHtmlPreview() && this.viewMode === "preview" && this.shouldPreviewBeActive()) {
            this.reloadHtmlSession(cx2, true);
          } else if (this.isImage) {
            this.loadImageMedia(cx2, { silent: true });
          } else if (this.isMarkdown || this.viewMode === "raw") {
            if (this.isMermaidMarkdown && this.htmlError) {
              this.reloadOpenFile(cx2, { preserveOnError: true });
            } else {
              const fullPath = this.linkedMarkdownReturn && this.rawFilePath
                ? this.rawFilePath
                : resolveFullFilePath(this.root, this.jailRoot || this.repoRoot, this.currentPath, this.file);
              const displayPath = this.linkedMarkdownReturn
                ? (this.linkedMarkdownDisplayPath || this.file)
                : (this.currentPath || this.file);
              if (fullPath) this.loadRawTextAbsolute(fullPath, cx2, displayPath);
            }
          }
        }
      } catch {
        if (this.standaloneWatchedRoot === root) this.standaloneWatchedRoot = null;
      } finally {
        this.standaloneWatchHandle = null;
      }
    });
  }

  refreshFileTransferPresence(cx, force = false) {
    const ftStatus = shared("file-transfer.status");
    this.lastFtStatusTs = ftStatus?.updatedAt ?? null;
    if (this.ftChecking || (typeof checking === "function" && checking())) return;
    const now = Date.now();
    if (!shouldRecheckFileTransferPresence({ lastCheckedAt: this.lastFtCheckAt, now, force })) return;
    this.ftChecking = true;
    this.lastFtCheckAt = now;
    cx.spawn(async cx2 => {
      try {
        const installed = await checkFileTransferInstalled(appHome(), readTextFile);
        if (installed !== this.hasFileTransfer) {
          this.hasFileTransfer = installed;
          cx2.notify();
        }
      } finally {
        this.ftChecking = false;
      }
    });
  }

  watch(root, cx) {
    if (this.on || this.watched === root) return;
    this.watched = root;
    const context = this.context;
    const framesDir = this.daemonPaths().framesDir;
    cx.spawn(async cx2 => {
      try {
        while (!this.closing && this.context === context) {
          const watch = watchFolder(root);
          this.sidebarWatchHandle = watch;
          const changed = await watch;
          if (this.closing || this.context !== context) break;
          if (!Array.isArray(changed) || changed.length === 0) break;
          if (!this.current(context)) continue;
          const relevant = changed.some(p => !isInsideDir(p, framesDir) && !isSwapOrTempWatchPath(p));
          if (relevant) this.refresh(cx2, { fromWatch: true });
        }
      } catch {
        if (this.context === context) this.watched = null;
      } finally {
        if (this.sidebarWatchHandle) this.sidebarWatchHandle = null;
      }
    });
  }

  current(context) {
    if (this.role !== "sidebar") return this.context === context;
    return this.context === context && key() === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? `${root}/${path}` : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx, { fromWatch = false } = {}) {
    if (this.role !== "sidebar") return;
    const { cwd, on } = location(), next = key();
    if (next !== this.context?.key) {
      if (this.context) {
        const snapshot = {
          folders: this.folders,
          file: this.file,
          isMermaid: this.isMermaid,
          isMermaidMarkdown: this.isMermaidMarkdown,
          viewMode: this.viewMode,
          sessionId: this.sessionId,
          sessionHibernated: this.sessionHibernated,
          previewUrl: this.previewUrl,
          framePath: this.framePath,
          frameLayerState: this.frameLayerState,
          frameLayers: [...(this.frameLayers || [])],
          frameSeq: this.frameSeq,
          frameWidth: this.frameWidth,
          frameHeight: this.frameHeight,
          currentPath: this.currentPath,
          currentPathFromDaemon: this.currentPathFromDaemon,
          pageTitle: this.pageTitle,
          cursor: this.cursor,
          blockedExternal: this.blockedExternal,
          canGoBack: this.canGoBack,
          canGoForward: this.canGoForward,
          allowExternal: this.allowExternal,
          colorScheme: this.colorScheme,
          zoomPercent: this.zoomPercent,
          lastSentCssW: this.lastSentCssW,
          lastSentCssH: this.lastSentCssH,
          lastSentDpr: this.lastSentDpr,
          repoRoot: this.repoRoot,
          jailRoot: this.jailRoot,
          linkedMarkdownReturn: this.linkedMarkdownReturn,
          linkedMarkdownDisplayPath: this.linkedMarkdownDisplayPath,
          imageMeta: this.imageMeta,
          imageFit: this.imageFit,
          imageZoom: this.imageZoom,
          imagePanX: this.imagePanX,
          imagePanY: this.imagePanY,
          imageError: this.imageError
        };
        if (this.sessionId && this.daemonClient) {
          this.pauseHtmlSession(cx);
        }
        this.saved.set(this.context.key, snapshot);
      }
      const saved = this.saved.get(next);
      this.saved.delete(next);
      this.context = { key: next, cwd, on };
      this.root = cwd;
      this.on = on;
      this.repoRoot = null;
      this.jailRoot = null;
      this.entries = new Map();
      this.folders = new Set(saved?.folders);
      this.pending = new Set();
      this.marks = {};
      this.watched = null;
      if (this.sidebarWatchHandle) {
        try { this.sidebarWatchHandle.cancel(); } catch {}
        this.sidebarWatchHandle = null;
      }
      this.error = null;
      this.limited = false;
      this.loading = false;
      this.dragging = false;
    this.mouseQueue.clear();
    this.linkedMarkdownReturn = null;
      this.linkedMarkdownDisplayPath = "";
      this.sessionGen += 1;
      this.stopLongPoll();
      this.code?.release(); this.code = null; this.rawText = null; this.rawFilePath = null; this.rawLoading = false; this.fileError = null;
      this.isBinaryFile = false;
      this.sessionId = null; this.openingHtml = false; this.resumingSession = false; this.sessionPaused = false;
      this.sessionHibernated = false; this.reloadingHtml = false;
      this.previewUrl = null; this.framePath = null; this.frameLayerState = null; this.frameLayers = []; this.frameSeq = 0; this.frameWidth = 0; this.frameHeight = 0;
      this.currentPath = ""; this.currentPathFromDaemon = false; this.pageTitle = ""; this.cursor = "default";
      this.blockedExternal = 0; this.canGoBack = false; this.canGoForward = false;
      this.allowExternal = false; this.colorScheme = "light"; this.zoomPercent = 100;
      this.lastSentCssW = 0; this.lastSentCssH = 0; this.lastSentDpr = 0;
      this.htmlError = null; this.fallbackSimpleHtml = false; this.simpleHtmlText = null;
      this.dragging = false; this.mouseQueue.clear(); this.pendingWheelX = 0; this.pendingWheelY = 0;
      this.resetImageState();
      this.imageStageWidth = 0; this.imageStageHeight = 0;
      this.file = null; this.isMarkdown = false; this.isHtml = false; this.isMermaid = false; this.isMermaidMarkdown = false; this.isImage = false;

      if (saved?.file) {
        this.file = saved.file;
        this.viewMode = saved.viewMode || "preview";
        this.repoRoot = saved.repoRoot || null;
        this.jailRoot = saved.jailRoot || null;
        this.linkedMarkdownReturn = saved.linkedMarkdownReturn || null;
        this.linkedMarkdownDisplayPath = saved.linkedMarkdownDisplayPath || "";
        this.isHtml = !this.linkedMarkdownReturn && isHtmlOrSvg(saved.file);
        this.isMermaid = !this.linkedMarkdownReturn && Boolean(saved.isMermaid || isMermaidPath(saved.file));
        this.isMarkdown = Boolean(this.linkedMarkdownReturn) || isMarkdownPath(saved.file);
        this.isMermaidMarkdown = !this.linkedMarkdownReturn && this.isMarkdown && Boolean(saved.isMermaidMarkdown);
        this.isImage = !this.linkedMarkdownReturn && !this.usesHtmlPreview() && !this.isMarkdown && isRasterImagePath(saved.file);
        if (this.isImage) {
          this.imageMeta = saved.imageMeta || null;
          this.imageFit = saved.imageFit !== false;
          this.imageZoom = Number.isFinite(saved.imageZoom) ? clampZoom(saved.imageZoom, IMAGE_ZOOM_STEPS) : 100;
          this.imagePanX = Number.isFinite(saved.imagePanX) ? saved.imagePanX : 0;
          this.imagePanY = Number.isFinite(saved.imagePanY) ? saved.imagePanY : 0;
          this.imageError = saved.imageError || null;
          if (!this.imageMeta && !this.imageError && cx) {
            this.loadImageMedia(cx, { silent: false });
          }
        } else if (saved.sessionId) {
          this.sessionId = saved.sessionId;
          this.sessionHibernated = Boolean(saved.sessionHibernated);
          this.previewUrl = saved.previewUrl || null;
          this.framePath = saved.framePath || null;
          this.frameLayerState = saved.frameLayerState || null;
          this.frameLayers = Array.isArray(saved.frameLayers) ? [...saved.frameLayers] : (this.framePath ? [this.framePath] : []);
          this.frameSeq = saved.frameSeq || 0;
          this.frameWidth = saved.frameWidth || 0;
          this.frameHeight = saved.frameHeight || 0;
          this.currentPath = saved.currentPath || saved.file;
          this.currentPathFromDaemon = Boolean(saved.currentPathFromDaemon);
          this.pageTitle = saved.pageTitle || "";
          this.cursor = saved.cursor || "default";
          this.blockedExternal = saved.blockedExternal || 0;
          this.canGoBack = Boolean(saved.canGoBack);
          this.canGoForward = Boolean(saved.canGoForward);
          this.allowExternal = Boolean(saved.allowExternal);
          this.colorScheme = saved.colorScheme === "dark" ? "dark" : "light";
          this.zoomPercent = Number.isFinite(saved.zoomPercent) ? saved.zoomPercent : 100;
          this.lastSentCssW = saved.lastSentCssW || 0;
          this.lastSentCssH = saved.lastSentCssH || 0;
          this.lastSentDpr = saved.lastSentDpr || 0;
          this.sessionPaused = true;
          if (this.linkedMarkdownReturn) {
            const mdDisplay = this.linkedMarkdownDisplayPath || saved.file;
            const mdFull = resolveFullFilePath(this.root, this.jailRoot || this.repoRoot, mdDisplay, null);
            if (mdFull && cx) this.loadRawTextAbsolute(mdFull, cx, mdDisplay);
          } else if (this.usesHtmlPreview() && this.viewMode === "preview" && cx) {
            this.resumeHtmlSession(cx);
          } else if (this.usesHtmlPreview() && this.viewMode === "raw" && cx) {
            const rawTarget = saved.currentPath || saved.file;
            const rawFull = resolveFullFilePath(this.root, this.jailRoot || this.repoRoot, rawTarget, saved.file);
            if (rawFull) this.loadRawTextAbsolute(rawFull, cx, rawTarget);
          }
        } else {
          this.show(saved.file, cx, true);
        }
      }
    }
    if (!cwd || this.loading) return;
    const context = this.context;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx2 => {
      try {
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          await this.loadFolder(path, context);
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        const marks = {};
        if (top?.code === 0) {
          const topDir = top.stdout.trim();
          if (this.current(context)) this.repoRoot = topDir;
          // Writes nothing under .git (index lock, fsmonitor cookie): the folder watch would refresh again.
          const status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd, on }).catch(() => null);
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[`${topDir}/${entry.slice(3)}`] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        }
        if (!this.current(context)) return;
        this.marks = marks; this.error = null; this.watch(cwd, cx2);
        if (this.file) {
          if (this.usesHtmlPreview()) {
            if (this.viewMode === "raw") {
              this.reloadOpenFile(cx2);
            } else if (!this.on && fromWatch && this.shouldPreviewBeActive()) {
              this.reloadHtmlSession(cx2, true);
            } else if (this.on && !fromWatch && this.shouldPreviewBeActive()) {
              this.pollRemoteHtmlStat(cx2);
            } else if (this.isMermaidMarkdown && this.htmlError) {
              this.reloadOpenFile(cx2, { preserveOnError: true });
            }
          } else if (this.isImage) {
            this.loadImageMedia(cx2, { silent: true });
          } else {
            this.reloadOpenFile(cx2);
          }
        }
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally { if (this.context === context) this.loading = false; cx2.notify(); }
    });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx2 => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx2.notify(); }
        });
      }
    }
    cx.notify();
  }

  applyFileText(path, text, cx = null, { allowMermaidPromote = true, preserveOnError = false } = {}) {
    if (text === null) {
      if (preserveOnError && this.rawText !== null) return false;
      this.code?.release(); this.code = null; this.rawText = null;
      this.isBinaryFile = false;
      this.fileError = "This file is no longer available";
      return true;
    }
    const bounded = boundFileText(text);
    if (bounded.binary) {
      if (preserveOnError && this.rawText !== null) return false;
      this.code?.release(); this.code = null; this.rawText = null;
      this.isBinaryFile = true;
      this.fileError = "Binary file · no text preview";
      return true;
    }
    this.isBinaryFile = false;
    if (this.rawText === bounded.text && this.code && !this.fileError) {
      return false;
    }
    this.rawText = bounded.text;
    this.fileError = null;
    this.code?.release();
    const t = theme(), ext = path.includes(".") ? path.split(".").pop().toLowerCase() : "txt";
    this.code = EditorState.new({
      language: LANG[ext] ?? ext,
      readonly: true,
      value: bounded.text,
      font_family: settings().font_family,
      font_size: 12,
      syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 }
    });
    if (
      allowMermaidPromote &&
      this.isMarkdown &&
      !this.isMermaidMarkdown &&
      !this.isHtml &&
      !this.isMermaid &&
      !this.isImage &&
      !this.linkedMarkdownReturn &&
      hasMermaidFence(bounded.text)
    ) {
      this.isMermaidMarkdown = true;
      this.currentPath = this.file || path;
      this.currentPathFromDaemon = false;
      if (this.viewMode === "preview" && cx) {
        this.openHtmlSession(cx);
      }
    }
    return true;
  }

  loadRawText(path, cx) {
    if (!path || !this.root || !cx) return;
    this.loadRawTextAbsolute(`${this.root}/${path}`, cx, path);
  }

  loadRawTextAbsolute(fullPath, cx, displayPath = fullPath) {
    if (!fullPath || !cx) return;
    const context = this.context, on = this.on;
    this.rawLoading = true;
    this.rawFilePath = fullPath;
    cx.spawn(async cx2 => {
      try {
        const text = await readTextFile(fullPath, { on });
        if (this.rawFilePath !== fullPath || !this.current(context)) return;
        this.applyFileText(displayPath, text, cx2);
      } catch {
        if (this.rawFilePath === fullPath && this.current(context)) {
          this.code?.release(); this.code = null; this.rawText = null;
          this.fileError = "Cannot preview this file (binary, too large, or unreadable)";
        }
      } finally {
        if (this.rawFilePath === fullPath) this.rawLoading = false;
        cx2.notify();
      }
    });
  }

  show(path, cx, preserveMode = false, { keepPaused = false } = {}) {
    if (this.sessionId && (!path || path !== this.file)) {
      this.detachActiveSession({ forcePause: keepPaused });
    } else if (!path) {
      this.detachActiveSession({ forcePause: keepPaused });
    }
    this.dragging = false;
    this.mouseQueue.clear();
    this.linkedMarkdownReturn = null;
    this.linkedMarkdownDisplayPath = "";
    this.resetImageState();
    this.code?.release(); this.code = null; this.rawText = null; this.rawFilePath = null; this.rawLoading = false;
    this.file = path; this.fileError = null; this.isBinaryFile = false;
    this.isMarkdown = isMarkdownPath(path);
    this.isHtml = isHtmlOrSvg(path);
    this.isMermaid = isMermaidPath(path);
    this.isMermaidMarkdown = false;
    this.isImage = !this.isMarkdown && !this.usesHtmlPreview() && isRasterImagePath(path);
    if (!preserveMode) this.viewMode = "preview";
    if (!path || !cx) return;
    if (this.usesHtmlPreview()) {
      this.currentPath = path;
      this.currentPathFromDaemon = false;
      if (this.viewMode === "preview") {
        this.openHtmlSession(cx);
      } else {
        this.loadRawText(path, cx);
      }
      return;
    }
    if (this.isImage) {
      this.currentPath = path;
      this.currentPathFromDaemon = false;
      this.loadImageMedia(cx, { silent: false });
      return;
    }
    this.loadRawText(path, cx);
  }

  reloadOpenFile(cx, { preserveOnError = false, allowMermaidPromote = true, fullPath: overrideFullPath = null, displayPath: overrideDisplayPath = null } = {}) {
    const path = this.file, context = this.context, root = this.root, on = this.on;
    if (!path || !cx) return;
    const isLinkedMd = Boolean(this.linkedMarkdownReturn && this.rawFilePath);
    const fullPath = overrideFullPath || (isLinkedMd
      ? this.rawFilePath
      : this.usesHtmlPreview()
        ? resolveFullFilePath(root, this.jailRoot || this.repoRoot, this.currentPath, path)
        : `${root}/${path}`);
    const displayPath = overrideDisplayPath || (isLinkedMd ? (this.linkedMarkdownDisplayPath || path) : (this.currentPath || path));
    const expectedCurrentPath = this.currentPath;
    cx.spawn(async cx2 => {
      try {
        const text = await readTextFile(fullPath, { on });
        if (this.file !== path || this.currentPath !== expectedCurrentPath || !this.current(context)) return;
        const wasMermaidMarkdown = this.isMermaidMarkdown;
        const applied = this.applyFileText(displayPath, text, cx2, { allowMermaidPromote, preserveOnError });
        if (applied && this.rawText !== null && !this.fileError) {
          this.rawFilePath = fullPath;
        }
        const shouldNotify = applied && (
          !this.isMermaidMarkdown ||
          !wasMermaidMarkdown ||
          this.viewMode !== "preview" ||
          Boolean(this.htmlError)
        );
        if (shouldNotify) cx2.notify();
      } catch {
        if (
          this.file === path &&
          this.currentPath === expectedCurrentPath &&
          this.current(context) &&
          !this.fileError &&
          !(preserveOnError && this.rawText !== null)
        ) {
          this.code?.release(); this.code = null; this.rawText = null;
          this.fileError = "Cannot preview this file (binary, too large, or unreadable)";
          cx2.notify();
        }
      }
    });
  }

  openLink(url, cx) {
    const target = classifyLink(url, this.file);
    if (target.kind === "ignore") return;
    if (target.kind === "external") {
      openUrlInOsBrowser(target.url);
      return;
    }
    if (target.kind === "local" && cx && this.root) {
      const context = this.context, root = this.root, on = this.on;
      cx.spawn(async cx2 => {
        if (!this.current(context)) return;
        const text = await readTextFile(`${root}/${target.path}`, { on }).catch(() => null);
        if (!this.current(context)) return;
        if (text !== null) {
          for (const p of target.parents) this.folders.add(p);
          this.show(target.path, cx2);
          cx2.notify();
          return;
        }
        const ok = await probeFolderTarget(target, this.folders, this.entries, p => this.loadFolder(p, context));
        if (ok && this.current(context)) {
          this.show(null);
          cx2.notify();
        }
      });
    }
  }

  rows(prefix, depth, out, t) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path), mark = this.marks[`${this.root}/${path}`];
      out.push(h_flex().id(`file-${path}`).h(28).flex_none().pl(8 + depth * 18).pr(8).gap(7).items_center().rounded(7).cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => entry.dir ? this.toggle(path, cx) : this.show(path, cx))
        .child(entry.dir ? svg(`mods/my-files/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
        .child(svg(`mods/my-files/${entry.dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().child(entry.name))
        .when(Boolean(mark), el => el.child(div().text_size(11).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child(mark))));
      if (entry.dir && open) this.rows(path, depth + 1, out, t);
    }
    return out;
  }

  canEditCurrentFile() {
    return isEditableFileView({
      file: this.file,
      linkedMarkdownReturn: this.linkedMarkdownReturn,
      isImage: this.isImage,
      isBinaryFile: this.isBinaryFile,
      fileError: this.fileError
    });
  }

  hostEditorKey() {
    if (this.on) return `remote:${this.on}`;
    const wsl = typeof settings()?.wsl === "string" && settings().wsl ? settings().wsl : null;
    if (wsl) return `wsl:${wsl}`;
    return `local:${window()?.platform || "unknown"}`;
  }

  hostDisplayLabel() {
    if (this.on) return this.on;
    const wsl = typeof settings()?.wsl === "string" && settings().wsl ? settings().wsl : null;
    if (wsl) return `WSL (${wsl})`;
    return "local";
  }

  getPreferredEditorId(hostKey) {
    try {
      const storage = globalThis.localStorage;
      if (!storage || typeof storage.getItem !== "function") return null;
      const val = storage.getItem(`my-files.preferredEditor:${hostKey}`);
      return typeof val === "string" && val ? val : null;
    } catch {
      return null;
    }
  }

  setPreferredEditorId(hostKey, editorId) {
    try {
      const storage = globalThis.localStorage;
      if (!storage || typeof storage.setItem !== "function") return;
      if (editorId) storage.setItem(`my-files.preferredEditor:${hostKey}`, String(editorId));
      else storage.removeItem?.(`my-files.preferredEditor:${hostKey}`);
    } catch {
      // Ignore storage write failures
    }
  }

  resolveCurrentEditableTarget() {
    const effectiveRoot = this.jailRoot || this.repoRoot || this.root || "";
    let rawFull = "";
    let displayPath = "";
    if (this.linkedMarkdownReturn && this.rawFilePath) {
      rawFull = this.rawFilePath;
      displayPath = this.linkedMarkdownDisplayPath || stripRootPrefix(effectiveRoot, this.rawFilePath) || this.rawFilePath;
    } else if (this.usesHtmlPreview()) {
      const cleanRel = String(this.currentPath || this.file || "").split(/[?#]/)[0];
      rawFull = resolveFullFilePath(this.root, this.jailRoot || this.repoRoot, cleanRel, this.file);
      displayPath = cleanRel || this.file || "";
    } else {
      rawFull = joinPath(this.root, this.file);
      displayPath = this.file || "";
    }
    const fullPath = normalizeHostFilePath(rawFull);
    const parentDir = dirnameForHostPath(fullPath, normalizeHostFilePath(this.root || ""));
    return {
      fullPath,
      parentDir,
      displayPath: displayPath || fullPath,
      on: this.on ?? null
    };
  }

  async ensureHostEditors({ force = false } = {}) {
    const hostKey = this.hostEditorKey();
    if (!force && HOST_EDITOR_CACHE.has(hostKey)) {
      return HOST_EDITOR_CACHE.get(hostKey);
    }
    const isWsl = Boolean(!this.on && typeof settings()?.wsl === "string" && settings().wsl);
    const info = await discoverHostEditors({
      on: this.on ?? null,
      platform: window()?.platform || "linux",
      wsl: isWsl,
      execFn: exec,
      timeoutMs: 10000
    });
    HOST_EDITOR_CACHE.set(hostKey, info);
    return info;
  }

  pruneLiveEditorSessions() {
    const now = Date.now();
    const liveSet = new Set(terminals().map(t => t.address));
    const dockedSet = new Set(panes().map(p => p.terminal).filter(Boolean));
    for (const [addr, session] of LIVE_EDITOR_SESSIONS.entries()) {
      if (dockedSet.has(addr) || !session?.fullPath) {
        LIVE_EDITOR_SESSIONS.delete(addr);
      } else if (!liveSet.has(addr) && now - (session.launchedAt || 0) >= 3000) {
        LIVE_EDITOR_SESSIONS.delete(addr);
      }
    }
  }

  openEditorLayoutOverlay(session) {
    openOverlay({
      kind: "window",
      key: session.overlayKey,
      width: 0.82,
      height: 0.84,
      layout: {
        type: "column",
        children: [
          {
            type: "block",
            size: { px: 32 },
            content: {
              mod: "my-files",
              props: {
                editorTitlebar: true,
                terminal: session.terminal,
                displayPath: session.displayPath,
                fullPath: session.fullPath,
                editorId: session.editorId,
                editorLabel: session.editorLabel,
                on: session.on
              }
            }
          },
          {
            type: "block",
            content: { terminal: session.terminal }
          }
        ]
      }
    });
    run("pane.focus", { terminal: session.terminal });
  }

  openInTerminalEditor(cx, { editorId = null, forceRescan = false } = {}) {
    if (this.launchingEditor && Date.now() - (this.launchingEditorAt || 0) < 15000) return;
    if (!this.canEditCurrentFile() || !cx) return;
    if (typeof checking === "function" && checking()) return;
    const target = this.resolveCurrentEditableTarget();
    if (!target.fullPath) {
      notify({ title: "Cannot open editor", body: "Unable to resolve file path.", level: "warning" });
      return;
    }

    const hostKey = this.hostEditorKey();
    const hostLabel = this.hostDisplayLabel();
    if (editorId) this.setPreferredEditorId(hostKey, editorId);
    const preferredId = editorId || this.getPreferredEditorId(hostKey);

    this.pruneLiveEditorSessions();
    if (!editorId && !forceRescan) {
      for (const session of LIVE_EDITOR_SESSIONS.values()) {
        if (
          (session.on ?? null) === target.on &&
          session.fullPath === target.fullPath &&
          (!preferredId || session.editorId === preferredId)
        ) {
          this.watchedEditorTerminals.set(session.terminal, {
            launchedAt: session.launchedAt || Date.now(),
            seenLive: terminals().some(term => term.address === session.terminal)
          });
          this.openEditorLayoutOverlay(session);
          return;
        }
      }
    }

    cx.spawn(async cx2 => {
      try {
        await cx2.sleep(0);
        if (this.closing) return;
        this.launchingEditor = true;
        this.launchingEditorAt = Date.now();
        cx2.notify();

        const info = await this.ensureHostEditors({ force: forceRescan });
        if (this.closing) return;
        const editor = selectPreferredEditor(info.editors, preferredId);
        if (!editor) {
          notify({
            title: "No terminal editor found",
            body: `No text-based editor (nvim, hx, micro, edit, vim, nano, vi) was found on ${hostLabel}.`,
            level: "warning"
          });
          return;
        }

        const runArgs = buildHcEditorRunArgs({
          on: target.on,
          cwd: target.parentDir,
          editor,
          filePath: target.fullPath
        });
        const res = await hc(runArgs);
        if (res.code !== 0) {
          throw new Error((res.stderr || res.stdout || "hc run failed").trim());
        }
        let parsed;
        try {
          parsed = JSON.parse((res.stdout || "").trim());
        } catch {
          throw new Error("Unexpected response from hc run while starting editor");
        }
        const address = parsed?.address;
        if (!address || typeof address !== "string") {
          throw new Error("hc run did not return a terminal address");
        }

        let seenLive = terminals().some(term => term.address === address);
        for (let i = 0; i < 20 && !seenLive && !this.closing; i++) {
          await cx2.sleep(20);
          seenLive = terminals().some(term => term.address === address);
        }
        if (this.closing) return;

        const overlayKey = LIVE_EDITOR_SESSIONS.size === 0
          ? EDITOR_WINDOW_KEY
          : `${EDITOR_WINDOW_KEY}-${address.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
        const now = Date.now();
        const session = {
          terminal: address,
          overlayKey,
          displayPath: target.displayPath,
          fullPath: target.fullPath,
          editorId: editor.id,
          editorLabel: editor.label,
          on: target.on,
          launchedAt: now
        };
        LIVE_EDITOR_SESSIONS.set(address, session);
        this.watchedEditorTerminals.set(address, { launchedAt: now, seenLive });
        this.openEditorLayoutOverlay(session);
        await cx2.sleep(40);
        if (!this.closing) run("pane.focus", { terminal: address });
      } catch (err) {
        notify({
          title: "Cannot open terminal editor",
          body: String(err?.message || err || "Unknown error"),
          level: "error"
        });
      } finally {
        this.launchingEditor = false;
        this.launchingEditorAt = 0;
        if (!this.closing) cx2.notify();
      }
    });
  }

  openEditorPickerMenu(cx, { forceRescan = false } = {}) {
    if (!this.canEditCurrentFile() || !cx) return;
    if (typeof checking === "function" && checking()) return;
    const hostKey = this.hostEditorKey();
    const hostLabel = this.hostDisplayLabel();
    const targetKey = this.targetKey;
    cx.spawn(async () => {
      try {
        const info = await this.ensureHostEditors({ force: forceRescan });
        if (this.closing) return;
        const chosen = selectPreferredEditor(info.editors, this.getPreferredEditorId(hostKey));
        openOverlay({
          mod: "my-files",
          kind: "popup",
          width: 240,
          height: 320,
          at: "pointer",
          props: {
            editorMenu: true,
            targetKey,
            hostLabel,
            editors: info.editors,
            selectedEditorId: chosen?.id ?? null
          }
        });
      } catch (err) {
        notify({
          title: "Failed to scan editors",
          body: String(err?.message || err || "Unknown error"),
          level: "error"
        });
      }
    });
  }

  renderEditSplitButton(t, { compact = false, stopWindowDrag = false } = {}) {
    let mainBtn = h_flex()
      .id("files-edit-btn")
      .flex_none()
      .h_full()
      .px(compact ? 7 : 9)
      .items_center()
      .justify_center()
      .text_size(11)
      .text_color(this.launchingEditor ? t.dim : t.foreground)
      .cursor_pointer()
      .hover(s => s.bg(t.hover))
      .on_click((_e, cx) => this.openInTerminalEditor(cx))
      .child(this.launchingEditor ? "Edit…" : "Edit");
    let dropBtn = h_flex()
      .id("files-edit-picker-btn")
      .flex_none()
      .w(18)
      .h_full()
      .items_center()
      .justify_center()
      .text_size(10)
      .text_color(t.muted)
      .cursor_pointer()
      .hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => this.openEditorPickerMenu(cx))
      .child("▾");
    if (stopWindowDrag) {
      mainBtn = mainBtn.on_mouse_down("left", stopDragProp);
      dropBtn = dropBtn.on_mouse_down("left", stopDragProp);
    }
    return h_flex()
      .id("files-edit-group")
      .flex_none()
      .h(22)
      .rounded(5)
      .overflow_hidden()
      .items_center()
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .child(mainBtn)
      .child(div().w(1).h(14).flex_none().bg(t.border))
      .child(dropBtn);
  }

  renderEditorMenuPopup() {
    const t = theme();
    const p = this.initProps || {};
    const targetKey = p.targetKey;
    const hostLabel = p.hostLabel || "local";
    const editors = Array.isArray(p.editors) ? p.editors : [];
    const selectedEditorId = p.selectedEditorId || null;

    const emit = (payload) => {
      setShared(EDITOR_MENU_SHARED_KEY, {
        targetKey,
        ...payload,
        ts: Date.now(),
        nonce: makeNonce()
      });
      const overlayId = p.overlay ?? props()?.overlay;
      if (overlayId) closeOverlay(overlayId);
    };

    // Intrinsic sizing for kind: "popup" overlays: .w_full(), no .size_full(), no .flex_1().min_h(0), no outer .border_1().
    return v_flex()
      .id("my-files-editor-menu")
      .w_full()
      .max_h(320)
      .overflow_y_scrollbar()
      .p(6)
      .bg(t.popover)
      .text_color(t.foreground)
      .text_size(12)
      .child(
        div()
          .flex_none()
          .w_full()
          .px(10)
          .py(4)
          .text_size(11)
          .text_color(t.dim)
          .truncate()
          .child(`Terminal editor · ${hostLabel}`)
      )
      .when(editors.length === 0, el =>
        el.child(
          div()
            .flex_none()
            .w_full()
            .px(10)
            .py(8)
            .text_size(12)
            .text_color(t.muted)
            .child("No TUI editor detected on this host")
        )
      )
      .children(
        editors.map((ed) => {
          const active = ed.id === selectedEditorId;
          return h_flex()
            .id(`editor-opt-${ed.id}`)
            .flex_none()
            .w_full()
            .h(30)
            .px(10)
            .gap(8)
            .rounded(6)
            .items_center()
            .cursor_pointer()
            .when(active, el => el.bg(t.selected))
            .hover(s => s.bg(active ? t.selected : t.hover))
            .on_click(() => emit({ action: "open_with_editor", editorId: ed.id }))
            .child(div().w(12).flex_none().text_color(active ? t.accent : t.dim).child(active ? "✓" : ""))
            .child(div().flex_1().min_w(0).truncate().child(ed.label || ed.shortLabel || ed.id))
            .child(div().flex_none().text_size(11).text_color(t.dim).child(ed.shortLabel || ""));
        })
      )
      .child(div().flex_none().w_full().h(1).my(4).bg(t.border))
      .child(
        h_flex()
          .id("editor-opt-rescan")
          .flex_none()
          .w_full()
          .h(30)
          .px(10)
          .rounded(6)
          .items_center()
          .gap(8)
          .text_color(t.muted)
          .cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => emit({ action: "rescan_editors" }))
          .child("↻  Re-scan editors on host")
      );
  }

  renderEditorTitlebar() {
    const t = theme();
    const p = this.initProps || {};
    const overlayId = p.overlay ?? props()?.overlay;
    const termAddr = p.terminal || "";
    const machine = p.on ?? null;
    const hostLabel = machine || (typeof settings()?.wsl === "string" && settings().wsl ? `wsl:${settings().wsl}` : "local");
    const matchingSpaces = spaces().filter(s => (s.machine ?? null) === machine);
    const targetSpace = matchingSpaces.find(s => s.active) ?? matchingSpaces[0] ?? null;
    const activeTabId = targetSpace?.tabs?.find(tab => tab.active)?.id ?? null;
    const hasTabPane = Boolean(activeTabId && panes().some(pane => pane.tab === activeTabId));

    const keepInPlace = (place) => {
      if (!termAddr || !targetSpace) return;
      LIVE_EDITOR_SESSIONS.delete(termAddr);
      if (overlayId) closeOverlay(overlayId);
      if (!targetSpace.active) run("space.select", { id: targetSpace.id });
      run("terminal.keep", { terminal: termAddr, place });
    };

    const closeAndKill = () => {
      if (termAddr) LIVE_EDITOR_SESSIONS.delete(termAddr);
      if (overlayId) closeOverlay(overlayId);
      if (termAddr) run("terminal.kill", { terminal: termAddr });
    };

    return h_flex()
      .id("my-files-editor-titlebar")
      .size_full()
      .px(10)
      .gap(6)
      .items_center()
      .bg(t.surface)
      .border_b(1)
      .border_color(t.border)
      .text_size(12)
      .child(
        div()
          .flex_none()
          .px(6)
          .py(1)
          .rounded(4)
          .bg(t.raised)
          .text_size(11)
          .text_color(t.foreground)
          .child(p.editorLabel || "Editor")
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .font_semibold()
          .text_color(t.foreground)
          .child(p.displayPath || p.fullPath || "")
      )
      .child(
        div()
          .flex_none()
          .text_size(11)
          .text_color(t.dim)
          .child(hostLabel)
      )
      .when(Boolean(targetSpace && termAddr), el =>
        el
          .child(toolbarButton("editor-win-split", "⤢ Split", t, () => keepInPlace(hasTabPane ? "right" : "tab"), { stopWindowDrag: true }))
          .child(toolbarButton("editor-win-tab", "⊞ Tab", t, () => keepInPlace("tab"), { stopWindowDrag: true }))
      )
      .child(
        toolbarButton("editor-win-close", "✕", t, closeAndKill, { width: 22, stopWindowDrag: true })
      );
  }

  renderMenuPopup() {
    const t = theme();
    const p = this.initProps || {};
    const targetKey = p.targetKey;
    const isOverflow = p.menuKind === "overflow";
    const narrow = Boolean(p.narrow);
    const emit = (action, shouldClose = true) => {
      setShared(MENU_SHARED_KEY, {
        targetKey,
        action,
        ts: Date.now(),
        nonce: makeNonce()
      });
      if (shouldClose && p.overlay) closeOverlay(p.overlay);
    };

    const menuRow = (id, label, onClick, { disabled = false } = {}) =>
      h_flex()
        .id(id)
        .flex_none()
        .w_full()
        .h(30)
        .px(10)
        .rounded(6)
        .items_center()
        .justify_between()
        .text_size(12)
        .text_color(disabled ? t.dim : t.foreground)
        .when(!disabled, el => el.cursor_pointer().hover(s => s.bg(t.hover)).on_click(onClick))
        .child(label);

    const zoomRow = h_flex()
      .id("menu-zoom-row")
      .flex_none()
      .w_full()
      .h(30)
      .px(10)
      .gap(6)
      .items_center()
      .justify_between()
      .text_size(12)
      .text_color(t.muted)
      .child("Zoom")
      .child(
        h_flex()
          .gap(2)
          .items_center()
          .child(toolbarButton("menu-zoom-out", "−", t, (_e, cx) => {
            this.menuZoom = stepZoom(this.menuZoom, -1, HTML_ZOOM_STEPS);
            emit("zoom_out", false);
            cx.notify();
          }, { width: 22 }))
          .child(toolbarButton("menu-zoom-reset", `${this.menuZoom}%`, t, () => emit("zoom_reset", true), { width: 42 }))
          .child(toolbarButton("menu-zoom-in", "+", t, (_e, cx) => {
            this.menuZoom = stepZoom(this.menuZoom, 1, HTML_ZOOM_STEPS);
            emit("zoom_in", false);
            cx.notify();
          }, { width: 22 }))
      );

    const themeLabel = this.menuColorScheme === "dark" ? "☀  Light Mode" : "☾  Dark Mode";
    const divider = div().flex_none().w_full().h(1).my(4).bg(t.border);

    // Intrinsic sizing for kind: "popup" overlays: .w_full(), no .size_full(), no .flex_1().min_h(0), no outer .border_1().
    const root = v_flex()
      .id("my-files-preview-menu")
      .w_full()
      .max_h(320)
      .overflow_y_scrollbar()
      .p(6)
      .bg(t.popover)
      .text_color(t.foreground)
      .text_size(12);

    if (isOverflow) {
      return root
        .child(zoomRow)
        .child(divider)
        .child(menuRow("menu-theme", themeLabel, () => emit("toggle_theme", true)));
    }

    return root
      .child(menuRow("menu-copy", "Copy", () => emit("copy", true), { disabled: !p.hasSession }))
      .child(menuRow("menu-reload", "Reload", () => emit("reload", true)))
      .child(menuRow("menu-browser", "Open in Browser", () => emit("open_browser", true), { disabled: !p.hasSession }))
      .when(narrow, el =>
        el
          .child(divider)
          .child(zoomRow)
          .child(menuRow("menu-theme", themeLabel, () => emit("toggle_theme", true)))
      );
  }

  renderPolicyPill(t, narrow, stopWindowDrag) {
    const count = this.blockedExternal > 0 ? this.blockedExternal : 0;
    const label = this.allowExternal
      ? (narrow ? "🌐" : "🌐 Online")
      : (narrow
        ? (count > 0 ? `🔒 ${count}` : "🔒")
        : (count > 0 ? `🔒 Offline ${count}` : "🔒 Offline"));
    return toolbarButton(
      "html-policy-toggle",
      label,
      t,
      (_e, cx) => this.toggleOfflinePolicy(cx),
      {
        active: this.allowExternal,
        titleColor: this.allowExternal ? t.foreground : (count > 0 ? t.blocked : t.muted),
        stopWindowDrag
      }
    );
  }

  renderModeToggle(t, stopWindowDrag = false) {
    const onPreview = this.viewMode === "preview";
    const mkBtn = (id, label, active, onClick) => {
      let el = div()
        .id(id)
        .px(7)
        .py(2)
        .rounded(4)
        .text_size(11)
        .cursor_pointer()
        .bg(active ? t.selected : t.surface)
        .text_color(active ? t.foreground : t.muted)
        .hover(s => s.bg(active ? t.selected : t.hover))
        .on_click(onClick)
        .child(label);
      if (stopWindowDrag) el = el.on_mouse_down("left", stopDragProp);
      return el;
    };
    return h_flex()
      .id("files-md-mode")
      .flex_none()
      .gap(2)
      .p(2)
      .rounded(6)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .child(mkBtn("files-mode-preview", "Preview", onPreview, (_e, cx) => this.switchToPreviewMode(cx)))
      .child(mkBtn("files-mode-raw", "Raw", !onPreview, (_e, cx) => this.switchToRawMode(cx)));
  }

  renderHtmlActionControls(t, { narrow, includeSplit, includeWindow, stopWindowDrag }) {
    const hasHistory = this.canGoBack || this.canGoForward;
    const controls = [];

    if (hasHistory) {
      controls.push(
        toolbarButton("html-back", "‹", t, (_e, cx) => {
          if (this.canGoBack) this.navigateHtml("back", cx);
        }, { muted: !this.canGoBack, width: 20, stopWindowDrag })
      );
      controls.push(
        toolbarButton("html-forward", "›", t, (_e, cx) => {
          if (this.canGoForward) this.navigateHtml("forward", cx);
        }, { muted: !this.canGoForward, width: 20, stopWindowDrag })
      );
    }

    controls.push(
      toolbarButton("html-reload", "↻", t, (_e, cx) => this.reloadHtmlSession(cx, true), { width: 22, stopWindowDrag })
    );

    if (!narrow) {
      controls.push(
        h_flex()
          .id("html-zoom-group")
          .flex_none()
          .gap(1)
          .items_center()
          .child(toolbarButton("html-zoom-out", "−", t, (_e, cx) => this.stepHtmlZoom(-1, cx), { width: 20, stopWindowDrag }))
          .child(toolbarButton("html-zoom-reset", `${this.zoomPercent}%`, t, (_e, cx) => this.setHtmlZoom(100, cx), { width: 38, stopWindowDrag }))
          .child(toolbarButton("html-zoom-in", "+", t, (_e, cx) => this.stepHtmlZoom(1, cx), { width: 20, stopWindowDrag }))
      );
      controls.push(
        toolbarButton(
          "html-theme-toggle",
          this.colorScheme === "dark" ? "☾" : "☀",
          t,
          (_e, cx) => this.toggleHtmlTheme(cx),
          { width: 22, stopWindowDrag }
        )
      );
    }

    if (includeSplit) {
      controls.push(
        toolbarButton("html-expand-split", "⤢", t, (_e, cx) => this.expandToSplitPane(cx), { width: 22, stopWindowDrag })
      );
    }
    if (includeWindow) {
      controls.push(
        toolbarButton("html-expand-window", "❐", t, (_e, cx) => this.expandToOverlayWindow(cx), { width: 22, stopWindowDrag })
      );
    }
    controls.push(
      toolbarButton("html-open-browser", "↗", t, (_e, cx) => this.openInExternalBrowser(cx), { width: 22, stopWindowDrag })
    );
    if (narrow) {
      controls.push(
        toolbarButton("html-overflow-menu", "⋯", t, () => this.openPreviewMenu("overflow"), { width: 22, stopWindowDrag })
      );
    }
    return controls;
  }

  renderHtmlSubToolbar(t) {
    const narrow = isNarrowToolbar(this.panelWidth);
    const controls = this.renderHtmlActionControls(t, {
      narrow,
      includeSplit: true,
      includeWindow: true,
      stopWindowDrag: false
    });
    return h_flex()
      .id("files-html-toolbar")
      .h(28)
      .flex_none()
      .px(10)
      .gap(3)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .bg(t.background)
      .children(controls)
      .child(div().flex_1().min_w(0))
      .child(this.renderPolicyPill(t, narrow, false));
  }

  renderHtmlFallbackBanner(t) {
    const err = this.htmlError;
    if (!err) return null;
    const isWindow = this.role === "window";
    const isNoBrowser = err.kind === "no_browser";
    const isMermaidUnavailable = err.kind === "mermaid_unavailable";
    const isRemoteWin = err.kind === "remote_windows";
    const canSimpleHtml = isNoBrowser && !this.isMermaid && !this.isMermaidMarkdown;
    const canSimpleMarkdown = this.isMermaidMarkdown && isMarkdownPath(this.currentPath || this.file) && this.rawText !== null;
    const heading = isNoBrowser
      ? "Local Edge/Chrome not found"
      : isMermaidUnavailable
        ? "Mermaid bundle unavailable offline"
        : isRemoteWin
          ? "Remote Windows preview unsupported in v1"
          : (this.isMermaid || this.isMermaidMarkdown)
            ? "Mermaid preview unavailable"
            : "HTML/SVG preview unavailable";
    const body = isNoBrowser
      ? "Install Microsoft Edge or Google Chrome (or set HERDR_HTML_BROWSER) for full interactive CSS/JS/SVG preview."
      : isMermaidUnavailable
        ? (/HERDR_MERMAID_JS/.test(err.message)
          ? err.message
          : `${err.message} Set HERDR_MERMAID_JS to a local mermaid.min.js file for offline rendering.`)
        : err.message;

    return v_flex()
      .id("html-error-banner")
      .flex_1()
      .min_h(0)
      .p(16)
      .gap(10)
      .items_center()
      .justify_center()
      .child(
        v_flex()
          .w_full()
          .max_w(440)
          .p(14)
          .gap(8)
          .rounded(8)
          .bg(t.surface)
          .border_1()
          .border_color(t.border)
          .child(div().font_semibold().text_size(13).text_color(t.foreground).child(heading))
          .child(div().text_size(12).text_color(t.muted).child(body))
          .child(
            h_flex()
              .gap(8)
              .pt(4)
              .flex_wrap()
              .child(
                h_flex()
                  .id("html-fallback-raw")
                  .px(10)
                  .h(26)
                  .rounded(5)
                  .items_center()
                  .justify_center()
                  .bg(t.solid)
                  .text_color(t.solid_foreground)
                  .text_size(12)
                  .cursor_pointer()
                  .when(isWindow, el => el.on_mouse_down("left", stopDragProp))
                  .on_click((_e, cx) => this.switchToRawMode(cx))
                  .child("View Raw Source")
              )
              .when(this.canEditCurrentFile(), el =>
                el.child(
                  h_flex()
                    .id("html-fallback-edit")
                    .px(10)
                    .h(26)
                    .rounded(5)
                    .items_center()
                    .justify_center()
                    .bg(t.raised)
                    .border_1()
                    .border_color(t.border)
                    .text_color(t.foreground)
                    .text_size(12)
                    .cursor_pointer()
                    .when(isWindow, el2 => el2.on_mouse_down("left", stopDragProp))
                    .on_click((_e, cx) => this.openInTerminalEditor(cx))
                    .child("Edit in Terminal")
                )
              )
              .when(canSimpleHtml, el =>
                el.child(
                  h_flex()
                    .id("html-fallback-simple")
                    .px(10)
                    .h(26)
                    .rounded(5)
                    .items_center()
                    .justify_center()
                    .bg(t.raised)
                    .border_1()
                    .border_color(t.border)
                    .text_color(t.foreground)
                    .text_size(12)
                    .cursor_pointer()
                    .when(isWindow, el2 => el2.on_mouse_down("left", stopDragProp))
                    .on_click((_e, cx) => this.activateSimpleHtmlFallback(cx))
                    .child("Simple HTML Preview")
                )
              )
              .when(canSimpleMarkdown, el =>
                el.child(
                  h_flex()
                    .id("html-fallback-simple-md")
                    .px(10)
                    .h(26)
                    .rounded(5)
                    .items_center()
                    .justify_center()
                    .bg(t.raised)
                    .border_1()
                    .border_color(t.border)
                    .text_color(t.foreground)
                    .text_size(12)
                    .cursor_pointer()
                    .when(isWindow, el2 => el2.on_mouse_down("left", stopDragProp))
                    .on_click((_e, cx) => this.activateSimpleMarkdownFallback(cx))
                    .child("Simple Markdown Preview")
                )
              )
              .when(!isNoBrowser, el =>
                el.child(
                  h_flex()
                    .id("html-fallback-retry")
                    .px(10)
                    .h(26)
                    .rounded(5)
                    .items_center()
                    .justify_center()
                    .bg(t.raised)
                    .border_1()
                    .border_color(t.border)
                    .text_color(t.foreground)
                    .text_size(12)
                    .cursor_pointer()
                    .when(isWindow, el2 => el2.on_mouse_down("left", stopDragProp))
                    .on_click((_e, cx) => this.openHtmlSession(cx))
                    .child("Retry")
                )
              )
          )
      );
  }

  renderHtmlStage(t) {
    const isWindow = this.role === "window";
    if (this.fallbackSimpleHtml) {
      if (this.fileError) {
        return v_flex().flex_1().min_h(0).p(14).gap(8)
          .child(div().text_size(12).text_color(t.dim).child(this.fileError))
          .child(toolbarButton("simple-html-raw", "View Raw Source", t, (_e, cx) => this.switchToRawMode(cx), { stopWindowDrag: isWindow }));
      }
      if (this.simpleHtmlText === null) {
        return div().flex_1().min_h(0).p(14).text_size(12).text_color(t.dim).child("Loading simple HTML preview…");
      }
      return v_flex().id("html-simple-preview").flex_1().min_h(0)
        .child(
          h_flex().h(26).flex_none().px(10).items_center().justify_between().bg(t.surface).border_b(1).border_color(t.border).text_size(11).text_color(t.dim)
            .child("Limited static HTML preview (no CSS, JS, or SVG)")
            .child(toolbarButton("simple-html-to-raw", "Raw", t, (_e, cx) => this.switchToRawMode(cx), { stopWindowDrag: isWindow }))
        )
        .child(
          v_flex().id("html-simple-scroll").flex_1().min_h(0).overflow_y_scrollbar().p(14)
            .child(TextView.html(`html-simple-${this.file}`, this.simpleHtmlText).selectable(true).on_link_click((url, cx) => this.openLink(url, cx)))
        );
    }

    if (this.htmlError) {
      return this.renderHtmlFallbackBanner(t);
    }

    let stage = v_flex()
      .id(`html-stage-${this.targetKey}`)
      .relative()
      .flex_1()
      .min_h(0)
      .w_full()
      .overflow_hidden()
      .bg(this.colorScheme === "dark" ? "#1e1e1e" : "#ffffff")
      .track_focus(this.previewFocus)
      .when(this.cursor === "pointer", el => el.cursor_pointer())
      .when(this.cursor === "text", el => el.cursor_text())
      .when(this.cursor === "grab", el => el.cursor_grab())
      .when(this.cursor === "grabbing", el => el.cursor_grabbing())
      .when(this.cursor === "not-allowed", el => el.cursor_not_allowed())
      .when(this.cursor === "crosshair", el => el.cursor_crosshair())
      .when(this.cursor === "ew-resize", el => el.cursor_ew_resize())
      .when(this.cursor === "ns-resize", el => el.cursor_ns_resize())
      .on_size_change((size, cx) => {
        if (!size || size.width <= 0 || size.height <= 0) return;
        const zoom = Number(settings().zoom) || 1;
        const cssW = Math.max(1, Math.round(size.width / zoom));
        const cssH = Math.max(1, Math.round(size.height / zoom));
        this.stageWidth = size.width;
        this.stageHeight = size.height;
        if (this.sessionId && (cssW !== this.lastSentCssW || cssH !== this.lastSentCssH)) {
          if (this.resizeTimer) {
            try { this.resizeTimer.cancel(); } catch {}
          }
          this.resizeTimer = cx.timer.after(RESIZE_DEBOUNCE_MS, cx2 => {
            this.resizeTimer = null;
            this.flushResize(cx2);
          });
        }
      })
      .on_mouse_down("left", (e, cx) => {
        this.previewFocus.focus();
        cx.stop_propagation();
        if (!this.sessionId) return;
        if (this.sessionHibernated) {
          this.resumeHtmlSession(cx);
          return;
        }
        const pos = this.mapEventToCss(e);
        if (!pos) return;
        this.dragging = true;
        this.sendMouse({
          type: "down",
          button: "left",
          buttons: 1,
          x: pos.x,
          y: pos.y,
          clickCount: e.click_count || 1,
          modifiers: encodeCdpModifiers(e.modifiers)
        }, cx, true);
      })
      .on_window_mouse_move((e, cx) => {
        if (!this.dragging || !this.sessionId) return;
        const pos = this.mapEventToCss(e);
        if (!pos) return;
        if (e.pressed_button !== "left") {
          this.dragging = false;
          this.sendMouse({
            type: "up",
            button: "left",
            buttons: 0,
            x: pos.x,
            y: pos.y,
            clickCount: 1,
            modifiers: encodeCdpModifiers(e.modifiers)
          }, cx, true);
          return;
        }
        this.sendMouse({
          type: "move",
          button: "left",
          buttons: 1,
          x: pos.x,
          y: pos.y,
          clickCount: 1,
          modifiers: encodeCdpModifiers(e.modifiers),
          queryCursor: false
        }, cx, false);
      })
      .on_window_mouse_up("left", (e, cx) => {
        if (!this.dragging || !this.sessionId) return;
        this.dragging = false;
        const pos = this.mapEventToCss(e) || { x: 0, y: 0 };
        this.sendMouse({
          type: "up",
          button: "left",
          buttons: 0,
          x: pos.x,
          y: pos.y,
          clickCount: e.click_count || 1,
          modifiers: encodeCdpModifiers(e.modifiers)
        }, cx, true);
      })
      .on_mouse_move((e, cx) => {
        if (this.dragging || !this.sessionId || this.sessionPaused) return;
        const now = Date.now();
        if (now - this.lastHoverSentAt < HOVER_THROTTLE_MS) return;
        const pos = this.mapEventToCss(e);
        if (!pos) return;
        this.lastHoverSentAt = now;
        this.sendMouse({
          type: "move",
          button: "none",
          buttons: 0,
          x: pos.x,
          y: pos.y,
          clickCount: 0,
          modifiers: encodeCdpModifiers(e.modifiers)
        }, cx, true);
      })
      .on_mouse_down("right", (_e, cx) => {
        this.dragging = false;
        this.previewFocus.focus();
        cx.stop_propagation();
        this.openPreviewMenu("context");
      })
      .on_scroll_wheel((e, cx) => {
        if (!this.sessionId || this.sessionPaused || !e?.delta) return;
        cx.stop_propagation();
        const pos = this.mapEventToCss(e) || { x: 0, y: 0 };
        // Initial Task 1 mapping: negate GPUI delta to match Chromium scroll direction.
        const deltaX = -e.delta.x;
        const deltaY = -e.delta.y;
        this.enqueueWheel(deltaX, deltaY, pos.x, pos.y, encodeCdpModifiers(e.modifiers), cx);
      })
      .on_key_down((e, cx) => {
        const action = resolveShortcutAction(e, this.role === "window");
        if (action) {
          cx.stop_propagation();
          if (action.type === "close_overlay") {
            if (
              (this.isMermaid || this.isMermaidMarkdown) &&
              this.sessionId &&
              !this.sessionPaused &&
              !this.sessionHibernated &&
              this.viewMode === "preview" &&
              this.daemonClient
            ) {
              const sessionId = this.sessionId;
              const client = this.daemonClient;
              const expectedGen = this.sessionGen;
              cx.spawn(async () => {
                let consumed = false;
                try {
                  const res = await client.key(sessionId, {
                    type: "down",
                    key: "Escape",
                    code: "Escape",
                    modifiers: 0
                  });
                  consumed = Boolean(res?.consumed);
                } catch {
                  consumed = false;
                }
                if (
                  !consumed &&
                  !this.closing &&
                  this.sessionGen === expectedGen &&
                  this.sessionId === sessionId
                ) {
                  this.closeWindowOverlay();
                }
              });
            } else {
              this.closeWindowOverlay();
            }
          }
          else if (action.type === "copy") this.copyHtmlSelection(cx);
          else if (action.type === "reload") this.reloadHtmlSession(cx, true);
          else if (action.type === "zoom_in") this.stepHtmlZoom(1, cx);
          else if (action.type === "zoom_out") this.stepHtmlZoom(-1, cx);
          else if (action.type === "zoom_reset") this.setHtmlZoom(100, cx);
          else if (action.type === "back" && this.canGoBack) this.navigateHtml("back", cx);
          else if (action.type === "forward" && this.canGoForward) this.navigateHtml("forward", cx);
          return;
        }
        if (!this.sessionId || this.sessionPaused) return;
        cx.stop_propagation();
        this.sendKey("down", e, cx);
      })
      .on_key_up((e, cx) => {
        if (resolveShortcutAction(e, this.role === "window")) return;
        if (!this.sessionId || this.sessionPaused) return;
        cx.stop_propagation();
        this.sendKey("up", e, cx);
      });

    const layers = Array.isArray(this.frameLayers) && this.frameLayers.length > 0
      ? this.frameLayers
      : (this.framePath ? [this.framePath] : []);
    if (layers.length > 0) {
      for (const layerPath of layers) {
        stage = stage.child(image(layerPath).absolute().top(0).left(0).size_full());
      }
      if (this.sessionHibernated) {
        stage = stage.child(
          h_flex()
            .id("html-hibernated-badge")
            .absolute()
            .inset_0()
            .items_center()
            .justify_center()
            .child(
              h_flex()
                .px(12)
                .h(28)
                .rounded(6)
                .items_center()
                .bg(t.popover)
                .border_1()
                .border_color(t.border)
                .text_size(12)
                .text_color(t.foreground)
                .child("Paused (session limit) · Click to resume")
            )
        );
      }
    } else {
      stage = stage.child(
        v_flex()
          .size_full()
          .items_center()
          .justify_center()
          .bg(t.background)
          .text_size(12)
          .text_color(t.dim)
          .child(this.openingHtml ? "Starting preview…" : "Loading preview…")
      );
    }

    return stage;
  }

  renderImageFitToggle(t, stopWindowDrag = false) {
    const mkBtn = (id, label, active, onClick) => {
      let el = div()
        .id(id)
        .px(6)
        .py(2)
        .rounded(4)
        .text_size(11)
        .cursor_pointer()
        .bg(active ? t.selected : t.surface)
        .text_color(active ? t.foreground : t.muted)
        .hover(s => s.bg(active ? t.selected : t.hover))
        .on_click(onClick)
        .child(label);
      if (stopWindowDrag) el = el.on_mouse_down("left", stopDragProp);
      return el;
    };
    return h_flex()
      .id("image-fit-toggle")
      .flex_none()
      .gap(2)
      .p(2)
      .rounded(6)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .child(mkBtn("image-mode-fit", "Fit", this.imageFit, (_e, cx) => this.setImageFit(cx)))
      .child(mkBtn("image-mode-100", "100%", !this.imageFit && this.imageZoom === 100, (_e, cx) => this.setImageZoom(100, cx)));
  }

  renderImageActionControls(t, { includeSplit, includeWindow, stopWindowDrag }) {
    const zoomPct = this.currentImageMetrics().zoomPercent;
    const canOpenExternal = !this.isImageRemoteOrWsl() || Boolean(this.imageMeta?.relPath);
    const controls = [
      this.renderImageFitToggle(t, stopWindowDrag),
      h_flex()
        .id("image-zoom-group")
        .flex_none()
        .gap(1)
        .items_center()
        .child(toolbarButton("image-zoom-out", "−", t, (_e, cx) => this.stepImageZoom(-1, cx), { width: 20, stopWindowDrag }))
        .child(toolbarButton("image-zoom-reset", `${zoomPct}%`, t, (_e, cx) => this.setImageZoom(100, cx), { width: 38, stopWindowDrag }))
        .child(toolbarButton("image-zoom-in", "+", t, (_e, cx) => this.stepImageZoom(1, cx), { width: 20, stopWindowDrag }))
    ];
    if (includeSplit) {
      controls.push(
        toolbarButton("image-expand-split", "⤢", t, (_e, cx) => this.expandToSplitPane(cx), { width: 22, stopWindowDrag })
      );
    }
    if (includeWindow) {
      controls.push(
        toolbarButton("image-expand-window", "❐", t, (_e, cx) => this.expandToOverlayWindow(cx), { width: 22, stopWindowDrag })
      );
    }
    controls.push(
      toolbarButton("image-open-external", "↗", t, () => {
        if (canOpenExternal) this.openImageExternally();
      }, { muted: !canOpenExternal, width: 22, stopWindowDrag })
    );
    return controls;
  }

  renderImageSubToolbar(t) {
    const controls = this.renderImageActionControls(t, {
      includeSplit: true,
      includeWindow: true,
      stopWindowDrag: false
    });
    const metaText = this.formatImageMetaText();
    return h_flex()
      .id("files-image-toolbar")
      .h(28)
      .flex_none()
      .px(10)
      .gap(4)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .bg(t.background)
      .children(controls)
      .child(div().flex_1().min_w(0).truncate().text_right().text_size(11).text_color(t.dim).child(metaText));
  }

  renderImageStage(t) {
    const isWindow = this.role === "window";
    const handleImageKeyDown = (e, cx) => {
      const action = resolveShortcutAction(e, isWindow);
      if (!action) return;
      if (action.type === "close_overlay") {
        cx.stop_propagation();
        this.closeWindowOverlay();
      } else if (action.type === "zoom_in") {
        cx.stop_propagation();
        this.stepImageZoom(1, cx);
      } else if (action.type === "zoom_out") {
        cx.stop_propagation();
        this.stepImageZoom(-1, cx);
      } else if (action.type === "zoom_reset") {
        cx.stop_propagation();
        this.setImageZoom(100, cx);
      } else if (action.type === "reload") {
        cx.stop_propagation();
        this.loadImageMedia(cx, { silent: false });
      }
    };

    if (this.imageError) {
      return v_flex()
        .id(`image-error-${this.targetKey}`)
        .flex_1()
        .min_h(0)
        .p(16)
        .gap(10)
        .items_center()
        .justify_center()
        .bg(t.canvas)
        .track_focus(this.previewFocus)
        .on_mouse_down("left", (_e, cx) => {
          this.previewFocus.focus();
          cx.stop_propagation();
        })
        .on_key_down(handleImageKeyDown)
        .child(
          v_flex()
            .w_full()
            .max_w(420)
            .p(14)
            .gap(8)
            .rounded(8)
            .bg(t.surface)
            .border_1()
            .border_color(t.border)
            .child(div().font_semibold().text_size(13).text_color(t.foreground).child("Image preview unavailable"))
            .child(div().text_size(12).text_color(t.muted).child(this.imageError))
            .child(
              h_flex()
                .pt(4)
                .child(
                  h_flex()
                    .id("image-retry-btn")
                    .px(10)
                    .h(26)
                    .rounded(5)
                    .items_center()
                    .justify_center()
                    .bg(t.raised)
                    .border_1()
                    .border_color(t.border)
                    .text_color(t.foreground)
                    .text_size(12)
                    .cursor_pointer()
                    .when(isWindow, el => el.on_mouse_down("left", stopDragProp))
                    .on_click((_e, cx) => this.loadImageMedia(cx, { silent: false }))
                    .child("Retry")
                )
            )
        );
    }

    if (!this.imageMeta?.relPath) {
      return v_flex()
        .id(`image-loading-${this.targetKey}`)
        .flex_1()
        .min_h(0)
        .items_center()
        .justify_center()
        .bg(t.canvas)
        .text_size(12)
        .text_color(t.dim)
        .track_focus(this.previewFocus)
        .on_mouse_down("left", (_e, cx) => {
          this.previewFocus.focus();
          cx.stop_propagation();
        })
        .on_key_down(handleImageKeyDown)
        .child("Loading image…");
    }

    const m = this.currentImageMetrics();
    const isDark = Boolean(settings()?.dark);
    const checkerBase = isDark ? "#1a1a1a" : "#f0f0f0";
    const checkerAlt = isDark ? "#262626" : "#dcdcdc";
    const checkerEl = buildCheckerboardElement(m.renderW, m.renderH, checkerAlt, 8);

    const imgBox = div()
      .relative()
      .flex_none()
      .w(m.renderW)
      .h(m.renderH)
      .overflow_hidden()
      .bg(checkerBase)
      .when(Boolean(checkerEl), el => el.child(checkerEl))
      .child(image(this.imageMeta.relPath).size_full());

    let stage = v_flex()
      .id(`image-stage-${this.targetKey}`)
      .relative()
      .flex_1()
      .min_h(0)
      .w_full()
      .overflow_hidden()
      .bg(t.canvas)
      .track_focus(this.previewFocus)
      .when(this.imageDragging, el => el.cursor_grabbing())
      .when(!this.imageDragging && m.canPan, el => el.cursor_grab())
      .on_size_change((size, cx) => {
        if (!size || size.width <= 0 || size.height <= 0) return;
        const dw = Math.abs(size.width - this.imageStageWidth);
        const dh = Math.abs(size.height - this.imageStageHeight);
        if (dw < 0.5 && dh < 0.5) return;
        this.imageStageWidth = size.width;
        this.imageStageHeight = size.height;
        this.clampImagePanInPlace();
        cx.notify();
      })
      .on_mouse_down("left", (e, cx) => {
        this.previewFocus.focus();
        cx.stop_propagation();
        const cur = this.currentImageMetrics();
        if (!cur.canPan || !e?.position) return;
        this.imageDragging = true;
        this.imageDragStartX = e.position.x;
        this.imageDragStartY = e.position.y;
        this.imageDragOriginPanX = cur.panX;
        this.imageDragOriginPanY = cur.panY;
        cx.notify();
      })
      .on_window_mouse_move((e, cx) => {
        if (!this.imageDragging) return;
        if (e.pressed_button !== "left") {
          this.imageDragging = false;
          cx.notify();
          return;
        }
        const zoom = Number(settings().zoom) || 1;
        const dx = (e.position.x - this.imageDragStartX) / zoom;
        const dy = (e.position.y - this.imageDragStartY) / zoom;
        const cur = this.currentImageMetrics();
        const clamped = clampPanOffset({
          panX: this.imageDragOriginPanX + dx,
          panY: this.imageDragOriginPanY + dy,
          contentW: cur.renderW,
          contentH: cur.renderH,
          viewW: cur.viewW,
          viewH: cur.viewH
        });
        if (clamped.panX !== this.imagePanX || clamped.panY !== this.imagePanY) {
          this.imagePanX = clamped.panX;
          this.imagePanY = clamped.panY;
          cx.notify();
        }
      })
      .on_window_mouse_up("left", (_e, cx) => {
        if (!this.imageDragging) return;
        this.imageDragging = false;
        cx.notify();
      })
      .on_scroll_wheel((e, cx) => {
        if (!(e?.modifiers?.control || e?.modifiers?.platform)) return;
        const dy = e?.delta?.y || 0;
        if (dy === 0) return;
        cx.stop_propagation();
        this.stepImageZoom(dy > 0 ? 1 : -1, cx);
      })
      .on_key_down(handleImageKeyDown);

    if (m.hasMeasuredViewport) {
      const leftPx = (m.viewW - m.renderW) / 2 + m.panX;
      const topPx = (m.viewH - m.renderH) / 2 + m.panY;
      stage = stage.child(imgBox.absolute().left(leftPx).top(topPx));
    } else {
      stage = stage.child(
        h_flex().size_full().items_center().justify_center().child(imgBox)
      );
    }
    return stage;
  }

  renderBody(t) {
    if (this.usesHtmlPreview() && this.viewMode === "preview") {
      return this.renderHtmlStage(t);
    }
    if (this.isImage) {
      return this.renderImageStage(t);
    }
    if (this.fileError || (this.rawText === null && (this.isMarkdown || this.viewMode === "raw" || !this.usesHtmlPreview()))) {
      return div().p(12).text_color(t.dim).child(this.fileError || "Loading file…");
    }
    if (this.isMarkdown && this.viewMode === "preview") {
      return v_flex().id("files-md-preview").flex_1().min_h(0).overflow_y_scrollbar().p(14)
        .child(TextView.markdown(`md-${this.file}`, this.rawText)
          .selectable(true)
          .on_link_click((url, cx) => this.openLink(url, cx)));
    }
    return this.code
      ? Editor.new(this.code).flex_1().min_h(0)
      : div().p(12).text_color(t.dim).child("Loading file…");
  }

  renderStandalone(cx) {
    const t = theme();
    const isWindow = this.role === "window";
    const narrow = isNarrowToolbar(this.panelWidth);
    const effectiveRoot = this.jailRoot || this.repoRoot || this.root;
    const displayRel = this.linkedMarkdownReturn
      ? (this.linkedMarkdownDisplayPath || stripRootPrefix(effectiveRoot, this.rawFilePath) || this.rawFilePath)
      : (this.currentPath || this.file);
    const breadcrumb = resolveDisplayBreadcrumb(effectiveRoot, displayRel, this.file);

    const headerControls = [];
    if (this.canEditCurrentFile()) {
      headerControls.push(this.renderEditSplitButton(t, { compact: narrow, stopWindowDrag: isWindow }));
    }
    if (this.usesHtmlPreview() || this.isMarkdown) {
      headerControls.push(this.renderModeToggle(t, isWindow));
    }
    if (this.usesHtmlPreview() && this.viewMode === "preview") {
      headerControls.push(
        ...this.renderHtmlActionControls(t, {
          narrow,
          includeSplit: isWindow,
          includeWindow: !isWindow,
          stopWindowDrag: isWindow
        })
      );
      headerControls.push(this.renderPolicyPill(t, narrow, isWindow));
    }
    if (this.isImage) {
      headerControls.push(
        ...this.renderImageActionControls(t, {
          includeSplit: isWindow,
          includeWindow: !isWindow,
          stopWindowDrag: isWindow
        })
      );
      const metaText = this.formatImageMetaText();
      if (metaText) {
        headerControls.push(
          div()
            .pl(4)
            .min_w(0)
            .max_w(150)
            .truncate()
            .text_size(11)
            .text_color(t.dim)
            .child(metaText)
        );
      }
    }
    if (isWindow) {
      headerControls.push(
        toolbarButton("window-close-btn", "✕", t, () => this.closeWindowOverlay(), { width: 22, stopWindowDrag: true })
      );
    }

    return v_flex()
      .id(`files-standalone-${this.targetKey}`)
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(13)
      .on_size_change((size, cx2) => {
        if (!size || size.width <= 0) return;
        const zoom = Number(settings().zoom) || 1;
        const cssWidth = size.width / zoom;
        const wasNarrow = isNarrowToolbar(this.panelWidth);
        this.panelWidth = cssWidth;
        if (wasNarrow !== isNarrowToolbar(cssWidth)) cx2.notify();
      })
      .child(
        h_flex()
          .id(`files-standalone-header-${this.targetKey}`)
          .h(36)
          .flex_none()
          .px(10)
          .gap(6)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .bg(t.background)
          .when(Boolean(this.linkedMarkdownReturn), el =>
            el.child(toolbarButton("linked-md-back", "←", t, (_e, cx2) => this.returnFromLinkedMarkdown(cx2), { width: 22, stopWindowDrag: isWindow }))
          )
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(breadcrumb))
          .children(headerControls)
      )
      .child(this.renderBody(t));
  }

  render(cx) {
    if (this.role === "menu") {
      return this.renderMenuPopup();
    }
    if (this.role === "editor_menu") {
      return this.renderEditorMenuPopup();
    }
    if (this.role === "editor_titlebar") {
      return this.renderEditorTitlebar();
    }

    // Consume popup menu actions targeting this specific instance outside render's synchronous notify.
    const menuAction = shared(MENU_SHARED_KEY);
    if (menuAction?.nonce && menuAction.nonce !== this.lastMenuNonce) {
      this.lastMenuNonce = menuAction.nonce;
      if (menuAction.targetKey === this.targetKey) {
        const actionName = menuAction.action;
        cx.timer.after(0, cx2 => {
          this.handleMenuAction(actionName, cx2);
        });
      }
    }

    // Consume editor picker menu actions targeting this specific instance outside render().
    const editorMenuAction = shared(EDITOR_MENU_SHARED_KEY);
    if (editorMenuAction?.nonce && editorMenuAction.nonce !== this.lastEditorMenuNonce) {
      this.lastEditorMenuNonce = editorMenuAction.nonce;
      if (editorMenuAction.targetKey === this.targetKey) {
        const actionType = editorMenuAction.action;
        const selectedId = editorMenuAction.editorId;
        cx.timer.after(0, cx2 => {
          if (actionType === "open_with_editor") {
            this.openInTerminalEditor(cx2, { editorId: selectedId });
          } else if (actionType === "rescan_editors") {
            this.openEditorPickerMenu(cx2, { forceRescan: true });
          }
        });
      }
    }

    // Reload preview immediately when a launched terminal editor exits.
    if (this.watchedEditorTerminals?.size > 0) {
      const now = Date.now();
      const liveSet = new Set(terminals().map(term => term.address));
      let anyExited = false;
      for (const [addr, meta] of [...this.watchedEditorTerminals.entries()]) {
        if (liveSet.has(addr)) {
          meta.seenLive = true;
        } else if (meta.seenLive || (now - meta.launchedAt > 3000)) {
          this.watchedEditorTerminals.delete(addr);
          LIVE_EDITOR_SESSIONS.delete(addr);
          anyExited = true;
        }
      }
      if (anyExited) {
        cx.timer.after(0, cx2 => {
          if (this.closing) return;
          if (this.usesHtmlPreview() && this.viewMode === "preview") {
            this.reloadHtmlSession(cx2, true);
          } else if (!this.isImage && (this.file || this.linkedMarkdownReturn)) {
            this.reloadOpenFile(cx2, { preserveOnError: true });
          }
        });
      }
    }

    // Resume or pause when visibility / active-tab state changes.
    if (this.sessionId && !this.openingHtml && !this.resumingSession) {
      const active = this.shouldPreviewBeActive();
      const becameActive = active && !this.lastVisibilityActive;
      this.lastVisibilityActive = active;
      if (active && this.sessionPaused && (becameActive || !this.sessionHibernated)) {
        this.resumeHtmlSession(cx);
      } else if (!active && !this.sessionPaused) {
        this.pauseHtmlSession(cx);
      }
    }

    if (this.role === "pane" || this.role === "window") {
      return this.renderStandalone(cx);
    }

    if (key() !== this.context?.key) this.refresh(cx, { fromWatch: false });
    const ftStatus = shared("file-transfer.status");
    if ((ftStatus?.updatedAt ?? null) !== this.lastFtStatusTs) {
      this.refreshFileTransferPresence(cx, false);
    }
    const t = theme();
    const showModeToggle = Boolean(
      this.file && (
        this.usesHtmlPreview() ||
        (this.isMarkdown && !this.fileError && this.rawText !== null)
      )
    );
    const showHtmlSubBar = Boolean(this.file && this.usesHtmlPreview() && this.viewMode === "preview");
    const showImageSubBar = Boolean(this.file && this.isImage);
    const headerPath = this.linkedMarkdownReturn
      ? (this.linkedMarkdownDisplayPath || stripRootPrefix(this.jailRoot || this.repoRoot || this.root, this.rawFilePath) || this.file)
      : this.file
        ? (this.usesHtmlPreview() && this.currentPath ? this.currentPath : this.file)
        : (this.root?.split(/[\\/]/).pop() ?? "");

    return v_flex()
      .id("files")
      .size_full()
      .min_h(0)
      .rounded(10)
      .overflow_hidden()
      .bg(t.background)
      .border_1()
      .border_color(t.border)
      .text_color(t.foreground)
      .text_size(13)
      .on_size_change((size, cx2) => {
        if (!size || size.width <= 0) return;
        const zoom = Number(settings().zoom) || 1;
        const cssWidth = size.width / zoom;
        const wasNarrow = isNarrowToolbar(this.panelWidth);
        this.panelWidth = cssWidth;
        if (wasNarrow !== isNarrowToolbar(cssWidth)) cx2.notify();
      })
      .child(
        h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
          .when(Boolean(this.file || this.linkedMarkdownReturn), el =>
            el.child(
              div()
                .id("files-back")
                .w(20)
                .cursor_pointer()
                .text_color(t.muted)
                .on_click((_e, cx2) => {
                  if (this.linkedMarkdownReturn) this.returnFromLinkedMarkdown(cx2);
                  else { this.show(null); cx2.notify(); }
                })
                .child("←")
            )
          )
          .child(div().font_semibold().child("Files"))
          .child(div().flex_1().min_w(0).truncate().text_right().text_size(12).text_color(t.dim).child(headerPath))
          .when(this.hasFileTransfer && Boolean(this.root), el =>
            el.child(
              h_flex()
                .id("files-transfer-launch")
                .flex_none()
                .w(22)
                .h(22)
                .rounded(5)
                .items_center()
                .justify_center()
                .cursor_pointer()
                .bg(t.surface)
                .border_1()
                .border_color(t.border)
                .text_size(12)
                .text_color(t.muted)
                .hover(s => s.bg(t.hover).text_color(t.foreground))
                .on_click(() => {
                  const payload = buildTransferLaunchPayload(location());
                  if (payload) setShared("file-transfer.launch", payload);
                  const hit = findActiveSpaceTransferTab(spaces(), panes());
                  if (hit) {
                    run("tab.select", { id: hit.tabId });
                  } else {
                    openOverlay({
                      mod: "file-transfer",
                      kind: "window",
                      key: "file-transfer",
                      width: 0.86,
                      height: 0.84
                    });
                  }
                })
                .child("⇅")
            )
          )
          .when(this.canEditCurrentFile(), el =>
            el.child(this.renderEditSplitButton(t, { compact: Boolean(showModeToggle && isNarrowToolbar(this.panelWidth)) }))
          )
          .when(showModeToggle, el => el.child(this.renderModeToggle(t, false)))
      )
      .when(showHtmlSubBar, el => el.child(this.renderHtmlSubToolbar(t)))
      .when(showImageSubBar, el => el.child(this.renderImageSubToolbar(t)))
      .when(!this.file && !this.linkedMarkdownReturn, el =>
        el.child(
          v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().p(6).children(this.rows("", 0, [], t))
            .when(Boolean(this.error) || !this.entries.get("")?.length, el2 =>
              el2.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder")))
            )
            .when(this.limited, el2 =>
              el2.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total"))
            )
        )
      )
      .when(Boolean(this.file || this.linkedMarkdownReturn), el => el.child(this.renderBody(t)));
  }
}
