const MAX_TEXT_CHARS = 400000;
const MD_EXT_RE = /\.(md|markdown|mdx)$/i;
const MERMAID_EXT_RE = /\.(mmd|mermaid)$/i;
const HTML_EXT_RE = /\.html?$/i;
const SVG_EXT_RE = /\.svg$/i;
const RASTER_IMAGE_EXT_RE = /\.(png|jpe?g)$/i;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const EXTERNAL_URL_RE = /^(https?:\/\/|mailto:)/i;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WIN_DRIVE_RE = /^\/?[a-zA-Z]:/;
const FRAME_SEQ_RE = /-f(\d+)(?:\.[^.]+)?$/i;
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export const HTML_ZOOM_STEPS = [50, 75, 90, 100, 110, 125, 150, 175, 200];
export const IMAGE_ZOOM_STEPS = [25, 50, 75, 100, 125, 150, 200, 300, 400];

export function isMarkdownPath(path) {
  return typeof path === "string" && MD_EXT_RE.test(path);
}

export function isMermaidPath(path) {
  return typeof path === "string" && MERMAID_EXT_RE.test(path);
}

export function isHtmlPath(path) {
  return typeof path === "string" && HTML_EXT_RE.test(path);
}

export function isSvgPath(path) {
  return typeof path === "string" && SVG_EXT_RE.test(path);
}

export function isRasterImagePath(path) {
  return typeof path === "string" && RASTER_IMAGE_EXT_RE.test(path);
}

export function classifyPreviewKind(path) {
  if (isMarkdownPath(path)) return "markdown";
  if (isMermaidPath(path)) return "mermaid";
  if (isHtmlPath(path)) return "html";
  if (isSvgPath(path)) return "svg";
  if (isRasterImagePath(path)) return "image";
  return "text";
}

export function hasMermaidFence(text) {
  if (typeof text !== "string" || !text) return false;
  let openFence = null;
  for (const line of text.split(/\r?\n/)) {
    if (openFence) {
      const closeMatch = FENCE_CLOSE_RE.exec(line);
      if (closeMatch && closeMatch[1][0] === openFence.char && closeMatch[1].length >= openFence.len) {
        openFence = null;
      }
      continue;
    }
    const openMatch = FENCE_OPEN_RE.exec(line);
    if (!openMatch) continue;
    const fence = openMatch[1];
    const char = fence[0];
    const info = openMatch[2];
    if (char === "`" && info.includes("`")) continue;
    const firstToken = info.trim().split(/\s+/)[0];
    if (firstToken && firstToken.toLowerCase() === "mermaid") {
      return true;
    }
    openFence = { char, len: fence.length };
  }
  return false;
}

export function clampZoom(value, steps) {
  const valid = Array.isArray(steps) && steps.length > 0 ? steps : [100];
  const min = Math.min(...valid);
  const max = Math.max(...valid);
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return valid.includes(100) ? 100 : min;
  }
  return Math.min(max, Math.max(min, num));
}

export function stepZoom(current, dir, steps) {
  const valid = Array.isArray(steps) && steps.length > 0
    ? [...steps].sort((a, b) => a - b)
    : [100];
  const cur = Number.isFinite(current) ? current : (valid.includes(100) ? 100 : valid[0]);
  if (dir > 0) {
    for (const s of valid) {
      if (s > cur) return s;
    }
    return valid[valid.length - 1];
  }
  if (dir < 0) {
    for (let i = valid.length - 1; i >= 0; i--) {
      if (valid[i] < cur) return valid[i];
    }
    return valid[0];
  }
  return clampZoom(cur, valid);
}

export function isNarrowToolbar(widthPx) {
  return typeof widthPx === "number" && Number.isFinite(widthPx) ? widthPx < 520 : true;
}

export function mapPointerToCss({ localX, localY, herdrZoom, stageWidth, stageHeight } = {}) {
  const zoom = Number.isFinite(herdrZoom) && herdrZoom > 0 ? herdrZoom : 1;
  const maxW = Number.isFinite(stageWidth) && stageWidth > 0 ? stageWidth : 0;
  const maxH = Number.isFinite(stageHeight) && stageHeight > 0 ? stageHeight : 0;
  const rawX = Number.isFinite(localX) ? localX / zoom : 0;
  const rawY = Number.isFinite(localY) ? localY / zoom : 0;
  const x = Math.min(maxW, Math.max(0, Math.round(rawX)));
  const y = Math.min(maxH, Math.max(0, Math.round(rawY)));
  return { x: x === 0 ? 0 : x, y: y === 0 ? 0 : y };
}

export function clampPanOffset({ panX, panY, contentW, contentH, viewW, viewH } = {}) {
  const cw = Number.isFinite(contentW) && contentW > 0 ? contentW : 0;
  const ch = Number.isFinite(contentH) && contentH > 0 ? contentH : 0;
  const vw = Number.isFinite(viewW) && viewW > 0 ? viewW : 0;
  const vh = Number.isFinite(viewH) && viewH > 0 ? viewH : 0;
  const maxX = Math.max(0, (cw - vw) / 2);
  const maxY = Math.max(0, (ch - vh) / 2);
  const rawX = Number.isFinite(panX) ? panX : 0;
  const rawY = Number.isFinite(panY) ? panY : 0;
  const x = Math.min(maxX, Math.max(-maxX, rawX));
  const y = Math.min(maxY, Math.max(-maxY, rawY));
  return { panX: x === 0 ? 0 : x, panY: y === 0 ? 0 : y };
}

export function createMouseInputQueue() {
  const queue = [];
  let inDrag = false;
  let lastDragPos = null;

  return {
    enqueue(payload, updateCursor = false) {
      if (!payload || typeof payload !== "object") return;
      const type = payload.type;
      const buttons = Number.isFinite(payload.buttons) ? payload.buttons : 0;
      const button = payload.button ?? (type === "move" ? "none" : "left");

      if (type === "down") {
        if (queue.length > 0) {
          const tail = queue[queue.length - 1];
          const tailButtons = Number.isFinite(tail.payload.buttons) ? tail.payload.buttons : 0;
          if (tail.payload.type === "move" && (tailButtons & 1) === 0) {
            queue.pop();
          }
        }
        inDrag = button === "left" && (buttons & 1) !== 0;
        lastDragPos = inDrag ? { x: payload.x, y: payload.y } : null;
        queue.push({ payload, updateCursor: Boolean(updateCursor) });
        return;
      }

      if (type === "move") {
        if (queue.length > 0) {
          const tail = queue[queue.length - 1];
          const tailButtons = Number.isFinite(tail.payload.buttons) ? tail.payload.buttons : 0;
          const tailButton = tail.payload.button ?? "none";
          if (tail.payload.type === "move" && tailButtons === buttons && tailButton === button) {
            tail.payload = payload;
            tail.updateCursor = Boolean(tail.updateCursor || updateCursor);
            if ((buttons & 1) !== 0) {
              lastDragPos = { x: payload.x, y: payload.y };
            }
            return;
          }
        }
        queue.push({ payload, updateCursor: Boolean(updateCursor) });
        if ((buttons & 1) !== 0) {
          lastDragPos = { x: payload.x, y: payload.y };
        }
        return;
      }

      if (type === "up") {
        if (inDrag && button === "left") {
          const tail = queue.length > 0 ? queue[queue.length - 1] : null;
          const tailButtons = tail && Number.isFinite(tail.payload.buttons) ? tail.payload.buttons : 0;
          if (tail && tail.payload.type === "move" && (tailButtons & 1) !== 0) {
            tail.payload = {
              ...tail.payload,
              x: payload.x,
              y: payload.y,
              modifiers: payload.modifiers ?? tail.payload.modifiers ?? 0
            };
          } else if (!lastDragPos || lastDragPos.x !== payload.x || lastDragPos.y !== payload.y) {
            queue.push({
              payload: {
                type: "move",
                button: "left",
                buttons: 1,
                x: payload.x,
                y: payload.y,
                clickCount: 1,
                modifiers: payload.modifiers ?? 0,
                queryCursor: false
              },
              updateCursor: false
            });
          }
          inDrag = false;
          lastDragPos = null;
        }
        queue.push({ payload, updateCursor: Boolean(updateCursor) });
        return;
      }

      queue.push({ payload, updateCursor: Boolean(updateCursor) });
    },
    shift() {
      return queue.length > 0 ? queue.shift() : null;
    },
    clear() {
      queue.length = 0;
      inDrag = false;
      lastDragPos = null;
    },
    get length() {
      return queue.length;
    }
  };
}

export function updateFrameLayerStack(
  state,
  nextPath,
  nowMs = Date.now(),
  { maxRecent = 6, anchorAgeMs = 120, maxAnchorLag = 12 } = {}
) {
  const baseState = state && typeof state === "object"
    ? state
    : { anchor: null, anchorSeq: 0, recent: [], seq: 0, layers: [] };

  if (typeof nextPath !== "string" || !nextPath) {
    return baseState;
  }

  const prevRecent = Array.isArray(baseState.recent) ? baseState.recent : [];
  if (prevRecent.length > 0 && prevRecent[prevRecent.length - 1].path === nextPath) {
    return baseState;
  }

  const seq = (Number.isFinite(baseState.seq) ? baseState.seq : 0) + 1;
  let anchor = typeof baseState.anchor === "string" && baseState.anchor ? baseState.anchor : null;
  let anchorSeq = Number.isFinite(baseState.anchorSeq) ? baseState.anchorSeq : 0;

  // Promote the newest already-rendered frame that has aged past anchorAgeMs.
  let promoted = null;
  for (let i = prevRecent.length - 1; i >= 0; i--) {
    const entry = prevRecent[i];
    if (nowMs - entry.ts >= anchorAgeMs) {
      promoted = entry;
      break;
    }
  }
  if (promoted) {
    anchor = promoted.path;
    anchorSeq = promoted.seq;
  } else if (!anchor && prevRecent.length > 0) {
    anchor = prevRecent[0].path;
    anchorSeq = prevRecent[0].seq;
  }

  const recentLimit = Math.max(1, Math.floor(Number(maxRecent) || 6));
  const recent = prevRecent.filter((entry) => entry.path !== nextPath);
  recent.push({ path: nextPath, ts: nowMs, seq });
  const trimmed = recent.slice(-recentLimit);

  // Guard against the anchor falling behind the daemon's disk frame ring.
  const lagLimit = Math.max(1, Math.floor(Number(maxAnchorLag) || 12));
  if (anchor && seq - anchorSeq > lagLimit && trimmed.length > 0) {
    anchor = trimmed[0].path;
    anchorSeq = trimmed[0].seq;
  }

  const seen = new Set();
  const layers = [];
  if (anchor) {
    seen.add(anchor);
    layers.push(anchor);
  }
  for (const entry of trimmed) {
    if (!seen.has(entry.path)) {
      seen.add(entry.path);
      layers.push(entry.path);
    }
  }

  return { anchor, anchorSeq, recent: trimmed, seq, layers };
}

function validateAndNormalizeCandidate(candidate) {
  if (candidate.includes("\0")) return { ok: false, reason: "null-byte" };
  if (candidate.startsWith("\\\\")) return { ok: false, reason: "unc-path" };
  if (WIN_DRIVE_RE.test(candidate)) return { ok: false, reason: "windows-drive" };
  if (URL_SCHEME_RE.test(candidate)) return { ok: false, reason: "scheme" };

  const stack = [];
  for (const seg of candidate.replace(/\\/g, "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return { ok: false, reason: "path-escape" };
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return { ok: true, relPath: stack.join("/") };
}

export function normalizeAssetPath(requestPath) {
  if (typeof requestPath !== "string") return { ok: false, reason: "invalid-type" };
  if (requestPath.includes("\0")) return { ok: false, reason: "null-byte" };

  const stripped = requestPath.split("#")[0].split("?")[0];
  if (!stripped.trim()) return { ok: false, reason: "empty" };
  if (stripped.startsWith("\\\\")) return { ok: false, reason: "unc-path" };
  if (WIN_DRIVE_RE.test(stripped)) return { ok: false, reason: "windows-drive" };
  if (URL_SCHEME_RE.test(stripped)) return { ok: false, reason: "scheme" };

  let pass1;
  try {
    pass1 = decodeURIComponent(stripped);
  } catch {
    return { ok: false, reason: "malformed-encoding" };
  }

  const res1 = validateAndNormalizeCandidate(pass1);
  if (!res1.ok) return res1;

  // Catch double-percent-encoded traversal/null bytes while tolerating legitimate literal '%' from '%25'.
  const pass2 = pass1.replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => {
    try {
      return decodeURIComponent(seq);
    } catch {
      return seq;
    }
  });
  if (pass2 !== pass1) {
    const res2 = validateAndNormalizeCandidate(pass2);
    if (!res2.ok) return res2;
  }

  return res1;
}

function parseIpv4Octets(host) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return octets;
}

function isPrivateOrLoopbackIpv4(octets) {
  const [a, b] = octets;
  if (a === 127) return true;
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function parseIpv6Groups(host) {
  if (!host.includes(":")) return null;
  const doubleColonParts = host.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side) => {
    if (!side) return [];
    const tokens = side.split(":");
    const groups = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) return null;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const octets = parseIpv4Octets(tok);
        if (!octets) return null;
        groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
        groups.push(parseInt(tok, 16));
      }
    }
    return groups;
  };

  const left = parseSide(doubleColonParts[0]);
  if (!left) return null;
  if (doubleColonParts.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parseSide(doubleColonParts[1]);
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

export function isPrivateOrLoopbackHost(hostname) {
  if (typeof hostname !== "string") return false;
  let host = hostname.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  const zoneIdx = host.indexOf("%");
  if (zoneIdx !== -1) host = host.slice(0, zoneIdx);
  host = host.replace(/\.+$/, "");
  if (!host) return false;

  if (host === "localhost" || host.endsWith(".localhost")) return true;

  const ipv4 = parseIpv4Octets(host);
  if (ipv4) return isPrivateOrLoopbackIpv4(ipv4);

  const ipv6 = parseIpv6Groups(host);
  if (!ipv6) return false;

  const allZero = ipv6.every((g) => g === 0);
  if (allZero) return true;

  const isLoopback6 = ipv6.slice(0, 7).every((g) => g === 0) && ipv6[7] === 1;
  if (isLoopback6) return true;

  if ((ipv6[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((ipv6[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local

  const isIpv4Mapped = ipv6.slice(0, 5).every((g) => g === 0) && ipv6[5] === 0xffff;
  if (isIpv4Mapped) {
    return isPrivateOrLoopbackIpv4([
      ipv6[6] >> 8,
      ipv6[6] & 0xff,
      ipv6[7] >> 8,
      ipv6[7] & 0xff
    ]);
  }
  return false;
}

export function shouldAllowRequestUrl({ url, sessionOrigin, allowExternal } = {}) {
  if (typeof url !== "string" || !url.trim()) {
    return { allow: false, reason: "blocked-offline" };
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { allow: false, reason: "blocked-offline" };
  }

  if (parsed.protocol === "data:" || parsed.protocol === "blob:") {
    return { allow: true, reason: "inline" };
  }

  if (typeof sessionOrigin === "string" && sessionOrigin) {
    try {
      const sessionParsed = new URL(sessionOrigin);
      if (parsed.origin === sessionParsed.origin) {
        return { allow: true, reason: "session" };
      }
    } catch {
      // Ignore invalid sessionOrigin
    }
  }

  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    return { allow: false, reason: "blocked-private" };
  }

  const isNetworkScheme =
    parsed.protocol === "http:" ||
    parsed.protocol === "https:" ||
    parsed.protocol === "ws:" ||
    parsed.protocol === "wss:";
  if (!isNetworkScheme) {
    return { allow: false, reason: "blocked-offline" };
  }

  return allowExternal
    ? { allow: true, reason: "external-allowed" }
    : { allow: false, reason: "blocked-offline" };
}

export function buildOfflineCsp(sessionOrigin) {
  const origin = typeof sessionOrigin === "string"
    ? sessionOrigin.trim().replace(/\/+$/, "")
    : "";
  const originPart = origin ? `'self' ${origin}` : "'self'";
  return [
    `default-src ${originPart} data: blob: 'unsafe-inline'`,
    `script-src ${originPart} data: blob: 'unsafe-inline' 'unsafe-eval'`,
    `style-src ${originPart} data: blob: 'unsafe-inline'`,
    `img-src ${originPart} data: blob:`,
    `font-src ${originPart} data: blob:`,
    `connect-src ${originPart} data: blob:`,
    `media-src ${originPart} data: blob:`,
    `frame-src ${originPart} data: blob:`,
    `base-uri ${originPart}`,
    `form-action ${originPart}`
  ].join("; ");
}

function isPngSignature(buf) {
  if (buf.length < PNG_SIG.length) return false;
  for (let i = 0; i < PNG_SIG.length; i++) {
    if (buf[i] !== PNG_SIG[i]) return false;
  }
  return true;
}

function parsePngDimensions(buf) {
  if (buf.length < 24 || !isPngSignature(buf)) return null;
  if (buf[12] !== 0x49 || buf[13] !== 0x48 || buf[14] !== 0x44 || buf[15] !== 0x52) {
    return null;
  }
  const width = ((buf[16] << 24) | (buf[17] << 16) | (buf[18] << 8) | buf[19]) >>> 0;
  const height = ((buf[20] << 24) | (buf[21] << 16) | (buf[22] << 8) | buf[23]) >>> 0;
  if (width === 0 || height === 0) return null;
  return { width, height };
}

function parseJpegDimensions(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset < buf.length) {
    if (buf[offset] !== 0xff) return null;
    while (offset < buf.length && buf[offset] === 0xff) offset++;
    if (offset >= buf.length) return null;
    const marker = buf[offset++];

    if (marker === 0xd9 || marker === 0xda) return null; // EOI or SOS
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue;
    }

    if (offset + 1 >= buf.length) return null;
    const segLen = (buf[offset] << 8) | buf[offset + 1];
    if (segLen < 2 || offset + segLen > buf.length) return null;

    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (offset + 6 >= buf.length || segLen < 7) return null;
      const height = (buf[offset + 3] << 8) | buf[offset + 4];
      const width = (buf[offset + 5] << 8) | buf[offset + 6];
      if (width === 0 || height === 0) return null;
      return { width, height };
    }
    offset += segLen;
  }
  return null;
}

export function parseImageDimensions(buf, mime) {
  if (!(buf instanceof Uint8Array)) return null;
  const cleanMime = typeof mime === "string" ? mime.toLowerCase().split(";")[0].trim() : "";
  if (cleanMime === "image/png") return parsePngDimensions(buf);
  if (cleanMime === "image/jpeg" || cleanMime === "image/jpg") return parseJpegDimensions(buf);
  if (!cleanMime) {
    return parsePngDimensions(buf) || parseJpegDimensions(buf);
  }
  return null;
}

export function computeFitScale({ imgW, imgH, viewW, viewH } = {}) {
  if (
    !Number.isFinite(imgW) || !Number.isFinite(imgH) ||
    !Number.isFinite(viewW) || !Number.isFinite(viewH) ||
    imgW <= 0 || imgH <= 0 || viewW <= 0 || viewH <= 0
  ) {
    return 1;
  }
  return Math.min(1, viewW / imgW, viewH / imgH);
}

export function selectFramesToDelete(files, keepCount = 3) {
  if (!Array.isArray(files) || files.length === 0) return [];
  const keep = Number.isFinite(keepCount) && keepCount >= 0 ? Math.floor(keepCount) : 3;
  const parsed = [];
  for (const name of files) {
    if (typeof name !== "string") continue;
    const match = FRAME_SEQ_RE.exec(name);
    if (!match) continue;
    parsed.push({ name, seq: Number(match[1]) });
  }
  parsed.sort((a, b) => a.seq - b.seq);
  const deleteCount = Math.max(0, parsed.length - keep);
  return parsed.slice(0, deleteCount).map((item) => item.name);
}

export function selectMediaCacheToDelete(
  entries,
  maxFiles = 16,
  maxBytes = 64 * 1024 * 1024
) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const fileCap = Number.isFinite(maxFiles) && maxFiles >= 0 ? Math.floor(maxFiles) : 16;
  const byteCap = Number.isFinite(maxBytes) && maxBytes >= 0 ? maxBytes : 64 * 1024 * 1024;

  const sorted = [...entries].sort((a, b) => (Number(a?.lastUsed) || 0) - (Number(b?.lastUsed) || 0));
  let remainingCount = sorted.length;
  let remainingBytes = sorted.reduce((sum, entry) => sum + (Number(entry?.bytes) || 0), 0);

  const toDelete = [];
  for (const entry of sorted) {
    if (remainingCount <= fileCap && remainingBytes <= byteCap) break;
    if (typeof entry?.name === "string" && entry.name) {
      toDelete.push(entry.name);
    }
    remainingCount--;
    remainingBytes -= Number(entry?.bytes) || 0;
  }
  return toDelete;
}

export function formatByteSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx++;
  }
  const formatted = value < 10 ? value.toFixed(1).replace(/\.0$/, "") : String(Math.round(value));
  return `${formatted} ${units[unitIdx]}`;
}

export function formatBreadcrumb(root, relPath) {
  const cleanRoot = typeof root === "string"
    ? root.replace(/\\/g, "/").replace(/\/+$/, "")
    : "";
  const rootParts = cleanRoot.split("/").filter(Boolean);
  const rootName = rootParts.length > 0 ? rootParts[rootParts.length - 1] : (cleanRoot ? "/" : "");
  const relParts = typeof relPath === "string"
    ? relPath.replace(/\\/g, "/").split("/").filter((s) => s && s !== ".")
    : [];
  return [rootName, ...relParts].filter(Boolean).join(" › ");
}

export function buildPreviewProps({
  mode = "pane",
  root = "",
  path = "",
  on = null,
  allowExternal = false,
  colorScheme = "light",
  zoomPercent = 100,
  mermaidMarkdown = false
} = {}) {
  const props = {
    previewMode: mode,
    root,
    path,
    on: on ?? null,
    allowExternal: Boolean(allowExternal),
    colorScheme: colorScheme === "dark" ? "dark" : "light",
    zoomPercent: Number.isFinite(zoomPercent) ? zoomPercent : 100
  };
  if (mermaidMarkdown) {
    props.mermaidMarkdown = true;
  }
  return props;
}

export function resolveShortcutAction(event, isOverlayWindow = false) {
  const rawKey = event?.key;
  if (typeof rawKey !== "string" || !rawKey) return null;
  const key = rawKey.toLowerCase();
  const mods = event?.modifiers || {};
  const primary = Boolean(mods.control || mods.platform);
  const alt = Boolean(mods.alt);
  const shift = Boolean(mods.shift);

  if (key === "escape") {
    return isOverlayWindow && !primary && !alt ? { type: "close_overlay" } : null;
  }
  if (primary && !alt && !shift && key === "c") {
    return { type: "copy" };
  }
  if ((primary && !alt && !shift && key === "r") || (!primary && !alt && !shift && key === "f5")) {
    return { type: "reload" };
  }
  if (primary && !alt && (key === "=" || key === "+" || key === "equal" || key === "plus")) {
    return { type: "zoom_in" };
  }
  if (primary && !alt && (key === "-" || key === "_" || key === "minus")) {
    return { type: "zoom_out" };
  }
  if (primary && !alt && !shift && key === "0") {
    return { type: "zoom_reset" };
  }
  if (!primary && alt && !shift && (key === "arrowleft" || key === "left")) {
    return { type: "back" };
  }
  if (!primary && alt && !shift && (key === "arrowright" || key === "right")) {
    return { type: "forward" };
  }
  return null;
}

export function boundFileText(text) {
  if (typeof text !== "string" || text.includes("\0")) {
    return { binary: true, text: "" };
  }
  if (text.length > MAX_TEXT_CHARS) {
    return { binary: false, text: text.slice(0, MAX_TEXT_CHARS) + "\n… (file truncated)" };
  }
  return { binary: false, text };
}

function safeDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function classifyLink(url, currentFile) {
  if (typeof url !== "string") return { kind: "ignore" };
  const trimmed = url.trim();
  if (!trimmed || trimmed.startsWith("#")) return { kind: "ignore" };
  if (EXTERNAL_URL_RE.test(trimmed)) return { kind: "external", url: trimmed };
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return { kind: "ignore" };

  const withoutHash = trimmed.split("#")[0].split("?")[0].replace(/\\/g, "/");
  if (!withoutHash) return { kind: "ignore" };

  const baseSegments = [];
  if (typeof currentFile === "string" && !withoutHash.startsWith("/")) {
    const cleanBase = currentFile.replace(/\\/g, "/").split("/");
    cleanBase.pop();
    for (const seg of cleanBase) {
      if (seg && seg !== ".") baseSegments.push(seg);
    }
  }

  for (const rawSeg of withoutHash.split("/")) {
    const decoded = safeDecode(rawSeg).replace(/\\/g, "/");
    for (const seg of decoded.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") {
        if (baseSegments.length === 0) return { kind: "ignore" };
        baseSegments.pop();
      } else {
        baseSegments.push(seg);
      }
    }
  }

  if (baseSegments.length === 0) return { kind: "ignore" };

  const parents = [];
  for (let i = 1; i < baseSegments.length; i++) {
    parents.push(baseSegments.slice(0, i).join("/"));
  }

  return {
    kind: "local",
    path: baseSegments.join("/"),
    parents
  };
}

export async function probeFolderTarget(target, folders, entries, loadFolderFn) {
  const added = [];
  try {
    for (const p of [...target.parents, target.path]) {
      if (!folders.has(p)) {
        folders.add(p);
        added.push(p);
      }
      await loadFolderFn(p);
    }
    if (entries.has(target.path)) {
      return true;
    }
  } catch {
    // Fall through to rollback below
  }
  for (const p of added) {
    folders.delete(p);
    entries.delete(p);
  }
  return false;
}

export async function checkFileTransferInstalled(appHomePath, readTextFileFn) {
  if (!appHomePath || typeof readTextFileFn !== "function") return false;
  const sep = appHomePath.includes("\\") ? "\\" : "/";
  const base = appHomePath.replace(/[\\/]+$/, "");
  const manifestPath = [base, "mods", "file-transfer", "mod.json"].join(sep);
  try {
    const raw = await readTextFileFn(manifestPath);
    return typeof raw === "string" && raw.length > 0;
  } catch {
    return false;
  }
}

export function shouldRecheckFileTransferPresence({
  lastCheckedAt = 0,
  now = Date.now(),
  throttleMs = 5000,
  force = false
} = {}) {
  if (force || !lastCheckedAt || lastCheckedAt <= 0) return true;
  return now - lastCheckedAt >= throttleMs;
}

export function buildTransferLaunchPayload(location, nowMs = Date.now()) {
  if (!location?.cwd) return null;
  return {
    side: location.on ? "right" : "left",
    endpoint: location.on || "local",
    path: location.cwd,
    ts: nowMs
  };
}

export function findActiveSpaceTransferTab(spaceList, paneList) {
  const activeSpace = (spaceList || []).find(s => s?.active);
  if (!activeSpace) return null;
  const tabIds = new Set((activeSpace.tabs || []).map(t => t?.id).filter(Boolean));
  const hit = (paneList || []).find(p => p?.mod === "file-transfer" && tabIds.has(p.tab));
  if (!hit) return null;
  return { spaceId: activeSpace.id, tabId: hit.tab };
}

export function isDaemonStaleOrUnreachableError(err) {
  if (!err) return false;
  if (err.name === "AbortError") return false;
  if (err.status === 401) return true;
  if (typeof err.status === "number" && err.status > 0) return false;
  return true;
}

export const POSIX_EDITOR_PROBE_SCRIPT = [
  'u=$(uname -s 2>/dev/null || true)',
  'case "$u" in MINGW*|MSYS*|CYGWIN*) exit 86;; esac',
  '[ "${OS:-}" = "Windows_NT" ] && exit 86',
  'PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.nix-profile/bin:/nix/var/nix/profiles/default/bin:/opt/local/bin"',
  'export PATH',
  "printf 'OS=%s\\n' \"$u\"",
  "printf 'VISUAL=%s\\n' \"${VISUAL:-}\"",
  "printf 'EDITOR=%s\\n' \"${EDITOR:-}\"",
  'for c in nvim hx helix micro vim nano vi emacs; do',
  '  p=$(command -v "$c" 2>/dev/null || true)',
  '  if [ -n "$p" ] && [ -x "$p" ]; then',
  "    printf 'FOUND=%s\\t%s\\n' \"$c\" \"$p\"",
  '  fi',
  'done'
].join("\n");

export const WINDOWS_EDITOR_PROBE_SCRIPT = [
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);",
  "$cands = [ordered]@{",
  "  nvim  = @(\"$env:ProgramFiles\\Neovim\\bin\\nvim.exe\", \"$env:LOCALAPPDATA\\Programs\\Neovim\\bin\\nvim.exe\", \"$env:LOCALAPPDATA\\Microsoft\\WinGet\\Links\\nvim.exe\", \"$env:USERPROFILE\\scoop\\shims\\nvim.exe\");",
  "  hx    = @(\"$env:ProgramFiles\\Helix\\hx.exe\", \"$env:LOCALAPPDATA\\Microsoft\\WinGet\\Links\\hx.exe\", \"$env:USERPROFILE\\scoop\\shims\\hx.exe\");",
  "  helix = @();",
  "  micro = @(\"$env:LOCALAPPDATA\\Microsoft\\WinGet\\Links\\micro.exe\", \"$env:USERPROFILE\\scoop\\shims\\micro.exe\");",
  "  edit  = @(\"$env:SystemRoot\\System32\\edit.exe\", \"$env:LOCALAPPDATA\\Microsoft\\WinGet\\Links\\edit.exe\", \"$env:USERPROFILE\\scoop\\shims\\edit.exe\");",
  "  vim   = @(\"$env:ProgramFiles\\Git\\usr\\bin\\vim.exe\", \"${env:ProgramFiles(x86)}\\Git\\usr\\bin\\vim.exe\", \"$env:USERPROFILE\\scoop\\shims\\vim.exe\");",
  "  nano  = @(\"$env:ProgramFiles\\Git\\usr\\bin\\nano.exe\", \"${env:ProgramFiles(x86)}\\Git\\usr\\bin\\nano.exe\", \"$env:LOCALAPPDATA\\Microsoft\\WinGet\\Links\\nano.exe\", \"$env:USERPROFILE\\scoop\\shims\\nano.exe\")",
  "};",
  "$found = @();",
  "foreach ($k in $cands.Keys) {",
  "  $hit = $null;",
  "  $cmd = Get-Command $k -CommandType Application -ErrorAction SilentlyContinue | Where-Object { $_.Source -notmatch '\\.com$' } | Select-Object -First 1;",
  "  if ($cmd -and $cmd.Source) { $hit = $cmd.Source; }",
  "  else {",
  "    foreach ($p in $cands[$k]) {",
  "      if ($p -and (Test-Path -LiteralPath $p -PathType Leaf)) { $hit = $p; break; }",
  "    }",
  "  }",
  "  if ($hit) {",
  "    $entry = @{ id = $k; path = $hit };",
  "    if ($hit -match '[\\\\/]Git[\\\\/]usr[\\\\/]bin[\\\\/][^\\\\/]+$') {",
  "      $envExe = Join-Path (Split-Path -Parent $hit) 'env.exe';",
  "      if (Test-Path -LiteralPath $envExe -PathType Leaf) { $entry.envPath = $envExe; }",
  "    }",
  "    $found += $entry;",
  "  }",
  "}",
  "@{ os = 'Windows'; visual = [string]$env:VISUAL; editor = [string]$env:EDITOR; found = $found } | ConvertTo-Json -Compress"
].join(" ");

const EDITOR_LABELS = {
  nvim: "Neovim",
  hx: "Helix",
  helix: "Helix",
  micro: "Micro",
  edit: "Microsoft Edit",
  vim: "Vim",
  nano: "Nano",
  vi: "Vi",
  emacs: "Emacs (TUI)"
};

const POSIX_EDITOR_PRIORITY = ["nvim", "hx", "micro", "vim", "nano", "vi"];
const WINDOWS_EDITOR_PRIORITY = ["nvim", "hx", "micro", "edit", "vim", "nano"];

const GUI_EDITOR_NAMES = new Set([
  "code",
  "code-insiders",
  "codium",
  "cursor",
  "windsurf",
  "zed",
  "subl",
  "sublime_text",
  "atom",
  "notepad",
  "notepad++",
  "gedit",
  "kate",
  "mousepad",
  "xed",
  "pluma",
  "leafpad",
  "mate",
  "textedit",
  "open",
  "xdg-open",
  "rundll32",
  "explorer",
  "start",
  "idea",
  "pycharm",
  "webstorm",
  "goland",
  "clion",
  "rider",
  "rubymine",
  "phpstorm",
  "fleet",
  "gvim",
  "mvim",
  "nvim-qt",
  "neovide"
]);

function editorBaseName(command) {
  const raw = String(command || "").trim();
  if (!raw) return "";
  const parts = raw.split(/[\\/]/);
  const last = parts[parts.length - 1] || raw;
  return last.replace(/\.(exe|cmd|bat|app)$/i, "").toLowerCase();
}

export function tokenizeEditorSpec(spec, { isWindows = false } = {}) {
  if (typeof spec !== "string") return null;
  const trimmed = spec.trim();
  if (!trimmed) return null;

  const tokens = [];
  let cur = "";
  let inQuote = null;
  let hasToken = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (isWindows) {
      if (inQuote === '"') {
        if (ch === "\\" && trimmed[i + 1] === '"') {
          cur += '"';
          i++;
        } else if (ch === '"') {
          inQuote = null;
        } else {
          cur += ch;
        }
      } else if (ch === '"') {
        inQuote = '"';
        hasToken = true;
      } else if (/\s/.test(ch)) {
        if (hasToken || cur.length > 0) {
          tokens.push(cur);
          cur = "";
          hasToken = false;
        }
      } else {
        cur += ch;
        hasToken = true;
      }
    } else {
      if (inQuote === "'") {
        if (ch === "'") inQuote = null;
        else cur += ch;
      } else if (inQuote === '"') {
        if (ch === "\\" && i + 1 < trimmed.length && ['"', "\\", "$", "`"].includes(trimmed[i + 1])) {
          cur += trimmed[++i];
        } else if (ch === '"') {
          inQuote = null;
        } else {
          cur += ch;
        }
      } else if (ch === "'" || ch === '"') {
        inQuote = ch;
        hasToken = true;
      } else if (ch === "\\" && i + 1 < trimmed.length) {
        cur += trimmed[++i];
        hasToken = true;
      } else if (/\s/.test(ch)) {
        if (hasToken || cur.length > 0) {
          tokens.push(cur);
          cur = "";
          hasToken = false;
        }
      } else {
        cur += ch;
        hasToken = true;
      }
    }
  }
  if (hasToken || cur.length > 0) tokens.push(cur);
  if (tokens.length === 0 || !tokens[0]) return null;
  return { command: tokens[0], args: tokens.slice(1) };
}

export function isGuiEditorCommand(command, args = []) {
  const base = editorBaseName(command);
  if (!base) return true;
  if (GUI_EDITOR_NAMES.has(base)) return true;
  if (base === "emacs" || base === "emacsclient") {
    const list = Array.isArray(args) ? args : [];
    const hasTtyFlag = list.some((a) => a === "-nw" || a === "-t" || a === "--tty");
    return !hasTtyFlag;
  }
  return false;
}

function buildEditorListFromProbe({ visual = "", editor = "", foundMap = new Map(), envMap = new Map(), priority = POSIX_EDITOR_PRIORITY, isWindows = false }) {
  const canonicalFound = new Map();
  const canonicalEnv = new Map();
  for (const [rawId, rawPath] of foundMap.entries()) {
    const lowerId = String(rawId || "").toLowerCase();
    const pathStr = String(rawPath || "").trim();
    if (!lowerId || !pathStr) continue;
    const canonId = lowerId === "helix" ? "hx" : lowerId;
    if (!canonicalFound.has(canonId)) {
      canonicalFound.set(canonId, pathStr);
      const envPath = envMap.get(rawId) || envMap.get(canonId);
      if (envPath) canonicalEnv.set(canonId, String(envPath).trim());
    }
  }

  const wrapGitUtf8 = (canonId, cmd, args) => {
    if (!isWindows) return { command: cmd, args };
    let envPath = canonId ? canonicalEnv.get(canonId) : null;
    if (!envPath && /[\\/]Git[\\/]usr[\\/]bin[\\/][^\\/]+$/i.test(cmd)) {
      for (const [k, foundPath] of canonicalFound.entries()) {
        if (foundPath.toLowerCase() === cmd.toLowerCase() && canonicalEnv.has(k)) {
          envPath = canonicalEnv.get(k);
          break;
        }
      }
    }
    if (envPath) {
      return {
        command: envPath,
        args: ["LANG=C.UTF-8", "LC_ALL=C.UTF-8", cmd, ...args]
      };
    }
    return { command: cmd, args };
  };

  const editors = [];
  const usedIds = new Set();

  const tryPromoteEnv = (rawSpec) => {
    const trimmedSpec = typeof rawSpec === "string" ? rawSpec.trim() : "";
    let tok = null;
    if (isWindows && trimmedSpec && !trimmedSpec.startsWith('"')) {
      const lowerSpec = trimmedSpec.toLowerCase();
      for (const [, foundPath] of canonicalFound.entries()) {
        const lowerFound = foundPath.toLowerCase();
        if (lowerSpec === lowerFound) {
          tok = { command: foundPath, args: [] };
          break;
        }
        if (lowerSpec.startsWith(lowerFound) && /\s/.test(trimmedSpec[foundPath.length])) {
          const rest = tokenizeEditorSpec(trimmedSpec.slice(foundPath.length), { isWindows: true });
          tok = { command: foundPath, args: rest ? [rest.command, ...rest.args] : [] };
          break;
        }
      }
    }
    if (!tok) tok = tokenizeEditorSpec(trimmedSpec, { isWindows });
    if (!tok || isGuiEditorCommand(tok.command, tok.args)) return;

    const base = editorBaseName(tok.command);
    if (!base) return;
    const isBareName = !/[\\/]/.test(tok.command);
    const canonBase = base === "helix" ? "hx" : base;
    const matchedDetectedPath = canonicalFound.get(canonBase);

    if (canonBase === "emacs" || canonBase === "emacsclient") {
      const envId = `env:${base}`;
      if (usedIds.has(envId)) return;
      usedIds.add(envId);
      const resolvedCmd = isBareName && canonicalFound.has("emacs") && base === "emacs"
        ? canonicalFound.get("emacs")
        : tok.command;
      editors.push({
        id: envId,
        label: EDITOR_LABELS.emacs,
        shortLabel: base,
        command: resolvedCmd,
        args: tok.args,
        source: "env"
      });
      return;
    }

    if (matchedDetectedPath && priority.includes(canonBase)) {
      if (usedIds.has(canonBase)) return;
      usedIds.add(canonBase);
      const wrapped = wrapGitUtf8(canonBase, isBareName ? matchedDetectedPath : tok.command, tok.args);
      editors.push({
        id: canonBase,
        label: EDITOR_LABELS[canonBase] || canonBase,
        shortLabel: canonBase,
        command: wrapped.command,
        args: wrapped.args,
        source: "env"
      });
      return;
    }

    const envId = `env:${base}`;
    if (usedIds.has(envId)) return;
    usedIds.add(envId);
    const wrapped = wrapGitUtf8(null, tok.command, tok.args);
    editors.push({
      id: envId,
      label: EDITOR_LABELS[base] || base,
      shortLabel: base,
      command: wrapped.command,
      args: wrapped.args,
      source: "env"
    });
  };

  tryPromoteEnv(visual);
  tryPromoteEnv(editor);

  for (const id of priority) {
    if (usedIds.has(id)) continue;
    const foundPath = canonicalFound.get(id);
    if (!foundPath) continue;
    usedIds.add(id);
    const defaultArgs = id === "vim" ? ["-n"] : [];
    const wrapped = wrapGitUtf8(id, foundPath, defaultArgs);
    editors.push({
      id,
      label: EDITOR_LABELS[id] || id,
      shortLabel: id,
      command: wrapped.command,
      args: wrapped.args,
      source: "detected"
    });
  }

  return editors;
}

export function parsePosixEditorProbeOutput(stdout) {
  let osLine = "";
  let visual = "";
  let editor = "";
  const foundMap = new Map();

  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    if (rawLine.startsWith("OS=")) {
      osLine = rawLine.slice(3).trim();
    } else if (rawLine.startsWith("VISUAL=")) {
      visual = rawLine.slice(7).trim();
    } else if (rawLine.startsWith("EDITOR=")) {
      editor = rawLine.slice(7).trim();
    } else if (rawLine.startsWith("FOUND=")) {
      const rest = rawLine.slice(6);
      const tabIdx = rest.indexOf("\t");
      if (tabIdx > 0) {
        const id = rest.slice(0, tabIdx).trim();
        const binPath = rest.slice(tabIdx + 1).trim();
        if (id && binPath && !foundMap.has(id)) {
          foundMap.set(id, binPath);
        }
      }
    }
  }

  const hostOs = /^darwin/i.test(osLine) ? "macos" : "linux";
  const editors = buildEditorListFromProbe({
    visual,
    editor,
    foundMap,
    priority: POSIX_EDITOR_PRIORITY,
    isWindows: false
  });
  return { hostOs, editors };
}

export function parseWindowsEditorProbeOutput(stdout) {
  const raw = String(stdout || "").trim();
  if (!raw) return { hostOs: "windows", editors: [] };
  const data = JSON.parse(raw);
  const foundArr = Array.isArray(data?.found)
    ? data.found
    : (data?.found ? [data.found] : []);
  const foundMap = new Map();
  const envMap = new Map();
  for (const item of foundArr) {
    if (item?.id && item?.path && !foundMap.has(item.id)) {
      const id = String(item.id);
      foundMap.set(id, String(item.path));
      if (typeof item.envPath === "string" && item.envPath.trim()) {
        envMap.set(id, item.envPath.trim());
      }
    }
  }
  const editors = buildEditorListFromProbe({
    visual: typeof data?.visual === "string" ? data.visual : "",
    editor: typeof data?.editor === "string" ? data.editor : "",
    foundMap,
    envMap,
    priority: WINDOWS_EDITOR_PRIORITY,
    isWindows: true
  });
  return { hostOs: "windows", editors };
}

export async function discoverHostEditors({
  on = null,
  platform = "linux",
  wsl = false,
  execFn,
  timeoutMs = 10000
} = {}) {
  if (typeof execFn !== "function") {
    throw new Error("discoverHostEditors requires execFn");
  }
  const runWindowsProbe = async () => {
    const res = await execFn(
      "powershell",
      ["-NoProfile", "-Command", WINDOWS_EDITOR_PROBE_SCRIPT],
      { on: on ?? null, timeout: timeoutMs }
    );
    if (res.code !== 0) {
      throw new Error((res.stderr || "Failed to probe terminal editors on Windows host").trim());
    }
    return parseWindowsEditorProbeOutput(res.stdout);
  };

  if (!on && platform === "windows" && !wsl) {
    return runWindowsProbe();
  }

  let res;
  try {
    res = await execFn("sh", ["-c", POSIX_EDITOR_PROBE_SCRIPT], { on: on ?? null, timeout: timeoutMs });
  } catch (err) {
    if (/cannot start sh|program not found|enoent/i.test(String(err))) {
      return runWindowsProbe();
    }
    throw err;
  }

  if (res.code === 86) {
    return runWindowsProbe();
  }
  if (res.code !== 0) {
    throw new Error((res.stderr || "Failed to probe terminal editors on host").trim());
  }
  return parsePosixEditorProbeOutput(res.stdout);
}

export function selectPreferredEditor(editors, preferredId = null) {
  if (!Array.isArray(editors) || editors.length === 0) return null;
  if (preferredId) {
    const match = editors.find((e) => e?.id === preferredId);
    if (match) return match;
  }
  return editors[0] ?? null;
}

export function normalizeHostFilePath(fullPath) {
  if (typeof fullPath !== "string") return "";
  if (!fullPath.trim() || /[\r\n\0]/.test(fullPath)) return "";
  const raw = fullPath.trim();
  const isWinDrive = /^[a-zA-Z]:[\\/]/.test(raw);
  const isWinUnc = raw.startsWith("\\\\");
  if (isWinDrive) {
    const norm = raw.replace(/\//g, "\\").replace(/\\+/g, "\\");
    return norm;
  }
  if (isWinUnc) {
    const rest = raw.slice(2).replace(/\//g, "\\").replace(/\\+/g, "\\");
    return "\\\\" + rest;
  }
  return raw.replace(/\/+/g, "/");
}

export function dirnameForHostPath(fullPath, fallbackDir = "") {
  const norm = normalizeHostFilePath(fullPath);
  if (!norm) return fallbackDir;

  if (/^[a-zA-Z]:\\/.test(norm)) {
    const lastSep = norm.lastIndexOf("\\");
    if (lastSep <= 2) return norm.slice(0, 3);
    return norm.slice(0, lastSep);
  }
  if (norm.startsWith("\\\\")) {
    const parts = norm.slice(2).split("\\").filter(Boolean);
    if (parts.length <= 2) return "\\\\" + parts.join("\\");
    parts.pop();
    return "\\\\" + parts.join("\\");
  }
  const lastSlash = norm.lastIndexOf("/");
  if (lastSlash === -1) return fallbackDir;
  if (lastSlash === 0) return "/";
  return norm.slice(0, lastSlash);
}

export function buildHcEditorRunArgs({ on = null, cwd = "", editor, filePath } = {}) {
  if (!editor?.command || typeof editor.command !== "string" || /[\r\n\0]/.test(editor.command)) {
    throw new Error("Invalid editor command");
  }
  if (!filePath || typeof filePath !== "string" || /[\r\n\0]/.test(filePath)) {
    throw new Error("Invalid file path");
  }
  const args = ["run", "--json", "--no-parent", "--rm", "--bg"];
  if (on) args.push("--on", String(on));
  if (cwd) args.push("--cwd", String(cwd));
  args.push("--", editor.command);
  if (Array.isArray(editor.args)) {
    for (const a of editor.args) {
      if (typeof a === "string") args.push(a);
    }
  }
  args.push(filePath);
  return args;
}

export function isEditableFileView({
  file = null,
  linkedMarkdownReturn = null,
  isImage = false,
  isBinaryFile = false,
  fileError = null
} = {}) {
  if (!file && !linkedMarkdownReturn) return false;
  if (isImage) return false;
  if (isBinaryFile) return false;
  if (fileError === "This file is no longer available") return false;
  return true;
}

export function isEditorTempFileName(name) {
  if (typeof name !== "string" || !name) return false;
  const parts = name.split(/[\\/]/);
  const base = parts[parts.length - 1] || "";
  if (!base) return false;
  if (/\.(swp|swo|swn|un~)$/i.test(base)) return true;
  if (base.endsWith("~")) return true;
  if (base.startsWith(".#")) return true;
  if (base.length >= 2 && base.startsWith("#") && base.endsWith("#")) return true;
  return false;
}

export function isSwapOrTempWatchPath(changedPath) {
  if (typeof changedPath !== "string" || !changedPath) return false;
  const parts = changedPath.split(/[\\/]/);
  const base = parts[parts.length - 1] || "";
  if (!base) return false;
  if (isEditorTempFileName(base)) return true;
  if (/\.tmp$/i.test(base)) return true;
  return false;
}
