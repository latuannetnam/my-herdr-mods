import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

import {
  shouldAllowRequestUrl,
  HTML_ZOOM_STEPS,
  clampZoom,
  isMarkdownPath
} from "./helpers.js";

const WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_WS_FRAME_BYTES = 64 * 1024 * 1024;
const MAX_STDERR_CHARS = 16 * 1024;
const DEFAULT_COMMAND_TIMEOUT_MS = 15000;
const DEFAULT_BROWSER_STARTUP_TIMEOUT_MS = 30000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10000;
const DEFAULT_LOAD_TIMEOUT_MS = 8000;
const DEFAULT_SETTLE_DELAY_MS = 120;
const DEFAULT_CURSOR_THROTTLE_MS = 60;
const DEFAULT_MIN_SCREENCAST_INTERVAL_MS = 33;
const DEFAULT_POST_LOSSLESS_SUPPRESS_MS = 150;
const DEFAULT_EXIT_TIMEOUT_MS = 4000;
const DEFAULT_RM_RETRIES = 5;
const DEFAULT_RM_RETRY_DELAY_MS = 150;

const KEY_CODE_MAP = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Escape: 27,
  Space: 32,
  " ": 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46
};

const MOUSE_BUTTONS = new Set(["none", "left", "middle", "right", "back", "forward"]);

function defaultExistsFn(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function getWindowsBrowserCandidates(env) {
  const roots = [];
  const seenRoots = new Set();
  for (const val of [
    env?.["ProgramFiles(x86)"],
    env?.ProgramFiles,
    env?.LOCALAPPDATA,
    "C:\\Program Files (x86)",
    "C:\\Program Files"
  ]) {
    if (typeof val === "string" && val.trim() && !seenRoots.has(val)) {
      seenRoots.add(val);
      roots.push(val);
    }
  }

  const relPaths = [
    ["Microsoft", "Edge", "Application", "msedge.exe"],
    ["Google", "Chrome", "Application", "chrome.exe"],
    ["Chromium", "Application", "chrome.exe"]
  ];

  const candidates = [];
  for (const parts of relPaths) {
    for (const root of roots) {
      candidates.push(path.win32.join(root, ...parts));
    }
  }
  return candidates;
}

function getMacBrowserCandidates() {
  return [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Chromium.app/Contents/MacOS/Chromium"
  ];
}

function getPosixBrowserCandidates(env) {
  const names = ["microsoft-edge", "google-chrome", "chromium", "chromium-browser"];
  const pathDirs = [];
  const seenDirs = new Set();
  const rawPath = typeof env?.PATH === "string" ? env.PATH : "";
  for (const dir of [...rawPath.split(":"), "/usr/bin", "/usr/local/bin", "/snap/bin"]) {
    const clean = dir.trim();
    if (clean && !seenDirs.has(clean)) {
      seenDirs.add(clean);
      pathDirs.push(clean);
    }
  }

  const candidates = [];
  for (const name of names) {
    for (const dir of pathDirs) {
      candidates.push(path.posix.join(dir, name));
    }
  }
  return candidates;
}

export function findBrowserBinary(
  env = process.env,
  platform = process.platform,
  existsFn = defaultExistsFn
) {
  const override = typeof env?.HERDR_HTML_BROWSER === "string"
    ? env.HERDR_HTML_BROWSER.trim()
    : "";
  if (override && existsFn(override)) {
    return override;
  }

  let candidates;
  if (platform === "win32") {
    candidates = getWindowsBrowserCandidates(env);
  } else if (platform === "darwin") {
    candidates = getMacBrowserCandidates();
  } else {
    candidates = getPosixBrowserCandidates(env);
  }

  for (const candidate of candidates) {
    if (existsFn(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function buildBrowserArgs({
  userDataDir,
  platform = process.platform,
  env = process.env
} = {}) {
  const args = [
    "--headless=new",
    "--remote-debugging-port=0",
    "--force-color-profile=srgb",
    "--hide-scrollbars",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-extensions",
    "--disable-default-apps",
    "--mute-audio"
  ];
  if (platform === "linux") {
    args.push("--disable-gpu-sandbox");
    if (env?.CI || env?.HERDR_HTML_NO_SANDBOX === "1") {
      args.push("--no-sandbox");
    }
  }
  if (typeof userDataDir === "string" && userDataDir.trim()) {
    args.push(`--user-data-dir=${userDataDir}`);
  }
  args.push("about:blank");
  return args;
}

export function killProcessTree(proc, platform = process.platform, spawnFn = spawn) {
  if (!proc || !proc.pid) return;
  if (platform === "win32") {
    try {
      const killer = spawnFn("taskkill", ["/PID", String(proc.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore"
      });
      killer?.on?.("error", () => {});
      killer?.unref?.();
    } catch {
      try {
        proc.kill?.();
      } catch {
        // Ignore already-exited process errors.
      }
    }
    return;
  }
  try {
    proc.kill?.("SIGTERM");
  } catch {
    // Ignore already-exited process errors.
  }
}

function isLoopbackWsHost(hostname) {
  const clean = String(hostname || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return clean === "127.0.0.1" || clean === "localhost" || clean === "::1";
}

function encodeMaskedClientFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || "");
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  const mask = crypto.randomBytes(4);
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, masked]);
}

class ByteQueue {
  constructor() {
    this._chunks = [];
    this._headOffset = 0;
    this.length = 0;
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return;
    this._chunks.push(chunk);
    this.length += chunk.length;
  }

  peek(n) {
    if (n <= 0 || this.length < n) return null;
    const first = this._chunks[0];
    const avail = first.length - this._headOffset;
    if (avail >= n) {
      return first.subarray(this._headOffset, this._headOffset + n);
    }
    const out = Buffer.allocUnsafe(n);
    let written = 0;
    let idx = 0;
    let offset = this._headOffset;
    while (written < n) {
      const chunk = this._chunks[idx++];
      const take = Math.min(n - written, chunk.length - offset);
      chunk.copy(out, written, offset, offset + take);
      written += take;
      offset = 0;
    }
    return out;
  }

  consume(n) {
    if (n <= 0) return Buffer.alloc(0);
    const out = this.peek(n);
    if (!out) return null;
    let remaining = n;
    this.length -= n;
    while (remaining > 0) {
      const first = this._chunks[0];
      const avail = first.length - this._headOffset;
      if (avail > remaining) {
        this._headOffset += remaining;
        remaining = 0;
      } else {
        remaining -= avail;
        this._chunks.shift();
        this._headOffset = 0;
      }
    }
    if (this.length === 0) {
      this._chunks = [];
      this._headOffset = 0;
    }
    return out;
  }
}

function createLoopbackWsTransport(
  wsUrl,
  { onText, onClose, onError, timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS }
) {
  const parsed = new URL(wsUrl);
  if (parsed.protocol !== "ws:") {
    return Promise.reject(new Error(`Unsupported WebSocket protocol: ${parsed.protocol}`));
  }
  if (!isLoopbackWsHost(parsed.hostname)) {
    return Promise.reject(new Error(`Loopback WebSocket fallback refused host: ${parsed.hostname}`));
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  const port = parsed.port ? Number(parsed.port) : 80;
  const targetPath = `${parsed.pathname || "/"}${parsed.search || ""}`;
  const key = crypto.randomBytes(16).toString("base64");
  const expectedAccept = crypto
    .createHash("sha1")
    .update(key + WS_MAGIC)
    .digest("base64");

  return new Promise((resolve, reject) => {
    let settled = false;
    let closed = false;
    let handshakeDone = false;
    const queue = new ByteQueue();
    let fragChunks = null;
    let fragBytes = 0;

    const socket = net.connect({ host, port });

    const connectTimer = setTimeout(() => {
      if (!settled) {
        failConnect(new Error(`WebSocket connect timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);
    connectTimer.unref?.();

    const clearConnectTimer = () => {
      clearTimeout(connectTimer);
    };

    const failConnect = (err) => {
      clearConnectTimer();
      if (!settled) {
        settled = true;
        reject(err);
      }
      if (!closed) {
        closed = true;
        socket.destroy();
        onClose();
      }
    };

    const closeGracefully = () => {
      clearConnectTimer();
      if (closed) return;
      closed = true;
      if (handshakeDone && !socket.destroyed) {
        try {
          socket.write(encodeMaskedClientFrame(0x8, Buffer.alloc(0)));
        } catch {
          // Ignore write errors during shutdown.
        }
      }
      socket.end();
      const destroyTimer = setTimeout(() => socket.destroy(), 50);
      destroyTimer.unref?.();
      onClose();
    };

    const processFrames = () => {
      while (queue.length >= 2 && !closed) {
        const prefix = queue.peek(2);
        const fin = (prefix[0] & 0x80) !== 0;
        const opcode = prefix[0] & 0x0f;
        const masked = (prefix[1] & 0x80) !== 0;
        let len = prefix[1] & 0x7f;
        let headerLen = 2;

        if (len === 126) {
          headerLen = 4;
          const ext = queue.peek(headerLen);
          if (!ext) return;
          len = ext.readUInt16BE(2);
        } else if (len === 127) {
          headerLen = 10;
          const ext = queue.peek(headerLen);
          if (!ext) return;
          const bigLen = ext.readBigUInt64BE(2);
          if (bigLen > BigInt(MAX_WS_FRAME_BYTES)) {
            onError(new Error("WebSocket frame exceeds size limit"));
            closeGracefully();
            return;
          }
          len = Number(bigLen);
        }

        if (len > MAX_WS_FRAME_BYTES) {
          onError(new Error("WebSocket frame exceeds size limit"));
          closeGracefully();
          return;
        }

        const maskLen = masked ? 4 : 0;
        if (queue.length < headerLen + maskLen + len) return;

        queue.consume(headerLen);
        const maskKey = masked ? Buffer.from(queue.consume(4)) : null;
        const rawPayload = queue.consume(len);
        const payload = masked && maskKey ? Buffer.from(rawPayload) : rawPayload;

        if (masked && maskKey) {
          for (let i = 0; i < payload.length; i++) {
            payload[i] ^= maskKey[i & 3];
          }
        }

        if (opcode === 0x8) {
          closeGracefully();
          return;
        }
        if (opcode === 0x9) {
          if (!socket.destroyed) {
            try {
              socket.write(encodeMaskedClientFrame(0xA, payload));
            } catch {
              // Ignore write error on closing socket.
            }
          }
          continue;
        }
        if (opcode === 0xA) {
          continue;
        }
        if (opcode === 0x1 || opcode === 0x0) {
          if (opcode === 0x1 && !fin) {
            if (payload.length > MAX_WS_FRAME_BYTES) {
              onError(new Error("Fragmented WebSocket message exceeds size limit"));
              closeGracefully();
              return;
            }
            fragChunks = [payload];
            fragBytes = payload.length;
            continue;
          }
          if (opcode === 0x0) {
            if (!fragChunks) continue;
            fragChunks.push(payload);
            fragBytes += payload.length;
            if (fragBytes > MAX_WS_FRAME_BYTES) {
              onError(new Error("Fragmented WebSocket message exceeds size limit"));
              closeGracefully();
              return;
            }
            if (fin) {
              const full = Buffer.concat(fragChunks, fragBytes);
              fragChunks = null;
              fragBytes = 0;
              onText(full.toString("utf8"));
            }
            continue;
          }
          onText(payload.toString("utf8"));
        }
      }
    };

    socket.on("connect", () => {
      const hostHeader = parsed.hostname.includes(":") && !parsed.hostname.startsWith("[")
        ? `[${parsed.hostname}]:${port}`
        : `${parsed.hostname}:${port}`;
      const req = [
        `GET ${targetPath} HTTP/1.1`,
        `Host: ${hostHeader}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
        "\r\n"
      ].join("\r\n");
      socket.write(req);
    });

    socket.on("data", (chunk) => {
      queue.push(chunk);
      if (!handshakeDone) {
        const probe = queue.peek(Math.min(queue.length, 16385));
        const sepIdx = probe ? probe.indexOf("\r\n\r\n") : -1;
        if (sepIdx === -1) {
          if (queue.length > 16384) {
            failConnect(new Error("WebSocket handshake headers too large"));
          }
          return;
        }
        const rawHeaders = queue.consume(sepIdx + 4).subarray(0, sepIdx).toString("latin1");
        const lines = rawHeaders.split("\r\n");
        const statusLine = lines[0] || "";
        if (!/^HTTP\/1\.[01]\s+101\b/.test(statusLine)) {
          failConnect(new Error(`WebSocket upgrade failed: ${statusLine}`));
          return;
        }
        let acceptHeader = "";
        for (let i = 1; i < lines.length; i++) {
          const colon = lines[i].indexOf(":");
          if (colon === -1) continue;
          const name = lines[i].slice(0, colon).trim().toLowerCase();
          if (name === "sec-websocket-accept") {
            acceptHeader = lines[i].slice(colon + 1).trim();
          }
        }
        if (acceptHeader !== expectedAccept) {
          failConnect(new Error("WebSocket Sec-WebSocket-Accept mismatch"));
          return;
        }

        clearConnectTimer();
        handshakeDone = true;
        settled = true;
        resolve({
          send(text) {
            if (closed || socket.destroyed) {
              throw new Error("CDP connection closed");
            }
            socket.write(encodeMaskedClientFrame(0x1, Buffer.from(text, "utf8")));
          },
          close() {
            closeGracefully();
          }
        });
      }

      processFrames();
    });

    socket.on("error", (err) => {
      if (!settled) {
        failConnect(err);
      } else {
        onError(err);
      }
    });

    socket.on("close", () => {
      clearConnectTimer();
      if (!settled) {
        failConnect(new Error("WebSocket closed before handshake completed"));
      } else if (!closed) {
        closed = true;
        onClose();
      }
    });
  });
}

function createNativeWsTransport(
  WebSocketImpl,
  wsUrl,
  { onText, onClose, onError, timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS }
) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let closed = false;
    const ws = new WebSocketImpl(wsUrl);

    const connectTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        // Ignore close errors.
      }
      reject(new Error(`WebSocket connect timed out after ${timeoutMs}ms`));
      handleClose();
    }, timeoutMs);
    connectTimer.unref?.();

    const handleClose = () => {
      clearTimeout(connectTimer);
      if (closed) return;
      closed = true;
      onClose();
    };

    const onOpen = () => {
      if (settled) return;
      clearTimeout(connectTimer);
      settled = true;
      resolve({
        send(text) {
          if (closed) {
            throw new Error("CDP connection closed");
          }
          ws.send(text);
        },
        close() {
          clearTimeout(connectTimer);
          if (closed) return;
          closed = true;
          try {
            ws.close();
          } catch {
            // Ignore close errors.
          }
          onClose();
        }
      });
    };

    const onMessage = async (event) => {
      const data = event?.data;
      if (typeof data === "string") {
        onText(data);
      } else if (data instanceof ArrayBuffer) {
        onText(Buffer.from(data).toString("utf8"));
      } else if (ArrayBuffer.isView(data)) {
        onText(Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8"));
      } else if (data && typeof data.text === "function") {
        onText(await data.text());
      }
    };

    const onWsError = (event) => {
      const err = event?.error instanceof Error
        ? event.error
        : new Error(event?.message || "WebSocket error");
      if (!settled) {
        settled = true;
        reject(err);
      } else {
        onError(err);
      }
    };

    const onWsClose = () => {
      if (!settled) {
        settled = true;
        reject(new Error("WebSocket closed before opening"));
      }
      handleClose();
    };

    ws.addEventListener("open", onOpen);
    ws.addEventListener("message", onMessage);
    ws.addEventListener("error", onWsError);
    ws.addEventListener("close", onWsClose);
  });
}

export class CdpConnection {
  constructor({
    WebSocketImpl = globalThis.WebSocket,
    commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS
  } = {}) {
    this._WebSocketImpl = WebSocketImpl;
    this._commandTimeoutMs = commandTimeoutMs;
    this._connectTimeoutMs = connectTimeoutMs;
    this._transport = null;
    this._nextId = 0;
    this._pending = new Map();
    this._listeners = new Map();
    this._closed = false;
  }

  async connect(wsUrl) {
    if (this._transport) {
      throw new Error("CdpConnection is already connected");
    }
    this._closed = false;
    const callbacks = {
      onText: (text) => this._handleMessage(text),
      onClose: () => this._handleClose(),
      onError: () => {},
      timeoutMs: this._connectTimeoutMs
    };

    const transport = typeof this._WebSocketImpl === "function"
      ? await createNativeWsTransport(this._WebSocketImpl, wsUrl, callbacks)
      : await createLoopbackWsTransport(wsUrl, callbacks);

    if (this._closed) {
      transport.close();
      throw new Error("CDP connection closed");
    }
    this._transport = transport;
  }

  _handleMessage(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }

    if (typeof msg.id === "number") {
      const pending = this._pending.get(msg.id);
      if (!pending) return;
      this._pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || `CDP error ${msg.error.code}`);
        err.code = msg.error.code;
        err.data = msg.error.data;
        pending.reject(err);
      } else {
        pending.resolve(msg.result ?? {});
      }
      return;
    }

    if (typeof msg.method === "string") {
      const handlers = this._listeners.get(msg.method);
      if (!handlers || handlers.size === 0) return;
      for (const handler of [...handlers]) {
        try {
          handler(msg.params || {}, msg.sessionId);
        } catch {
          // Keep dispatching remaining listeners if one throws.
        }
      }
    }
  }

  _handleClose() {
    this._closed = true;
    this._transport = null;
    const err = new Error("CDP connection closed");
    for (const [, pending] of this._pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this._pending.clear();
  }

  send(method, params = {}, sessionId) {
    if (this._closed || !this._transport) {
      return Promise.reject(new Error("CDP connection closed"));
    }
    const id = ++this._nextId;
    const payload = { id, method, params };
    if (sessionId !== undefined && sessionId !== null) {
      payload.sessionId = sessionId;
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this._pending.has(id)) return;
        this._pending.delete(id);
        reject(new Error(`CDP command timed out: ${method}`));
      }, this._commandTimeoutMs);
      timer.unref?.();

      this._pending.set(id, { resolve, reject, timer });
      try {
        this._transport.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  on(event, handler) {
    if (typeof event !== "string" || typeof handler !== "function") {
      return () => {};
    }
    let set = this._listeners.get(event);
    if (!set) {
      set = new Set();
      this._listeners.set(event, set);
    }
    set.add(handler);
    return () => {
      this.off(event, handler);
    };
  }

  off(event, handler) {
    const set = this._listeners.get(event);
    if (!set) return;
    set.delete(handler);
    if (set.size === 0) {
      this._listeners.delete(event);
    }
  }

  async close() {
    if (this._closed && !this._transport) return;
    const transport = this._transport;
    this._handleClose();
    if (transport) {
      transport.close();
    }
  }
}

function buildZoomScript(zoomPercent) {
  if (zoomPercent === 100) {
    return `(() => {
      const apply = () => { if (document.documentElement) document.documentElement.style.zoom = ""; };
      apply();
      if (!document.documentElement) document.addEventListener("DOMContentLoaded", apply, { once: true });
    })();`;
  }
  return `(() => {
    const apply = () => { if (document.documentElement) document.documentElement.style.zoom = "${zoomPercent}%"; };
    apply();
    if (!document.documentElement) document.addEventListener("DOMContentLoaded", apply, { once: true });
  })();`;
}

function safeDecodePath(pathname) {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

function extractRelativePath(urlStr, sessionOrigin) {
  if (!urlStr || urlStr === "about:blank") return "";
  try {
    const parsed = new URL(urlStr);
    if (sessionOrigin) {
      const originParsed = new URL(sessionOrigin);
      if (parsed.origin === originParsed.origin) {
        return safeDecodePath(parsed.pathname).replace(/^\/+/, "");
      }
    }
    return urlStr;
  } catch {
    return "";
  }
}

function normalizeCursor(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "default";
}

function computeHistoryFlags(history) {
  const entries = Array.isArray(history?.entries) ? history.entries : [];
  const currentIndex = Number.isInteger(history?.currentIndex) ? history.currentIndex : -1;
  const prevEntry = currentIndex > 0 ? entries[currentIndex - 1] : null;
  const canGoBack = Boolean(prevEntry && prevEntry.url !== "about:blank");
  const canGoForward = currentIndex >= 0 && currentIndex < entries.length - 1;
  return { entries, currentIndex, canGoBack, canGoForward };
}

function waitForExit(proc, timeoutMs) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = (exited) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      proc.removeListener?.("exit", onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    proc.once?.("exit", onExit);
  });
}

export class PageSession {
  constructor({
    cdp,
    cdpSessionId,
    appSessionId = "s1",
    targetId,
    browserContextId,
    sessionOrigin = "",
    width = 800,
    height = 600,
    dpr = 1,
    allowExternal = false,
    renderMarkdownDocs = false,
    colorScheme = "light",
    zoomPercent = 100,
    frameDir = null,
    settleDelayMs = DEFAULT_SETTLE_DELAY_MS,
    cursorThrottleMs = DEFAULT_CURSOR_THROTTLE_MS,
    minScreencastIntervalMs = DEFAULT_MIN_SCREENCAST_INTERVAL_MS,
    postLosslessSuppressMs = DEFAULT_POST_LOSSLESS_SUPPRESS_MS,
    loadTimeoutMs = DEFAULT_LOAD_TIMEOUT_MS,
    onFrame,
    onMeta,
    onExternalClick,
    onMarkdownLink,
    onClosed
  }) {
    this._cdp = cdp;
    this._cdpSessionId = cdpSessionId;
    this._appSessionId = appSessionId;
    this._targetId = targetId;
    this._browserContextId = browserContextId;
    this._sessionOrigin = sessionOrigin;
    this._width = Math.max(1, Math.round(Number(width) || 800));
    this._height = Math.max(1, Math.round(Number(height) || 600));
    this._dpr = Math.min(2, Math.max(1, Number(dpr) || 1));
    this._allowExternal = Boolean(allowExternal);
    this._renderMarkdownDocs = Boolean(renderMarkdownDocs);
    this._colorScheme = colorScheme === "dark" ? "dark" : "light";
    this._zoomPercent = clampZoom(zoomPercent, HTML_ZOOM_STEPS);
    this._frameDir = frameDir;
    this._settleDelayMs = settleDelayMs;
    this._cursorThrottleMs = cursorThrottleMs;
    this._minScreencastIntervalMs = Math.max(0, Number(minScreencastIntervalMs) || 0);
    this._postLosslessSuppressMs = Math.max(0, Number(postLosslessSuppressMs) || 0);
    this._loadTimeoutMs = loadTimeoutMs;

    this._onFrame = onFrame;
    this._onMeta = onMeta;
    this._onExternalClick = onExternalClick;
    this._onMarkdownLink = onMarkdownLink;
    this._onClosed = onClosed;

    this._seq = 0;
    this._stateEpoch = 0;
    this._emitChain = Promise.resolve();
    this._paused = false;
    this._closed = false;
    this._settleTimer = null;
    this._draggingButtons = 0;
    this._capturingLossless = false;
    this._suppressScreencastUntil = 0;
    this._lastScreencastEmitAt = 0;
    this._ackTimers = new Set();
    this._lastFastHash = null;
    this._lastLosslessHash = null;
    this._lastEmittedQuality = null;
    this._lastCursorAt = 0;
    this._cursor = "default";
    this._mainFrameId = null;
    this._zoomScriptId = null;
    this._blockedCount = 0;
    this._blockedOrigins = new Set();
    this._childSessions = new Map();
    this._unsubscribers = [];
    this._loadWaiters = new Set();
    this._frameDirReady = false;
  }

  _send(method, params = {}) {
    return this._cdp.send(method, params, this._cdpSessionId);
  }

  async init() {
    this._unsubscribers.push(
      this._cdp.on("Fetch.requestPaused", (params, sid) => {
        if (sid !== this._cdpSessionId && !this._childSessions.has(sid)) return;
        this.handleFetchPaused(params, sid).catch(() => {});
      }),
      this._cdp.on("Target.attachedToTarget", (params, sid) => {
        const openerId = params?.targetInfo?.openerId;
        const isPageChild = sid === this._cdpSessionId || this._childSessions.has(sid);
        const isPopupForPage =
          sid === undefined && Boolean(this._targetId) && openerId === this._targetId;
        if (!isPageChild && !isPopupForPage) return;
        this._handleAttachedToTarget(params).catch(() => {});
      }),
      this._cdp.on("Target.detachedFromTarget", (params, sid) => {
        if (sid !== this._cdpSessionId && sid !== undefined && !this._childSessions.has(sid)) {
          if (!params?.sessionId || !this._childSessions.has(params.sessionId)) return;
        }
        if (params?.sessionId) {
          this._childSessions.delete(params.sessionId);
        }
      }),
      this._cdp.on("Page.screencastFrame", (params, sid) => {
        if (sid !== this._cdpSessionId) return;
        this._handleScreencastFrame(params).catch(() => {});
      }),
      this._cdp.on("Page.loadEventFired", (_params, sid) => {
        if (sid !== this._cdpSessionId) return;
        this._resolveLoadWaiters();
      }),
      this._cdp.on("Page.windowOpen", (params, sid) => {
        if (sid !== this._cdpSessionId) return;
        this._handleWindowOpen(params);
      }),
      this._cdp.on("Page.frameNavigated", (params, sid) => {
        if (sid !== this._cdpSessionId) return;
        const frame = params?.frame;
        if (!frame || frame.parentId) return;
        this._mainFrameId = frame.id || this._mainFrameId;
        this._onMeta?.({
          currentPath: extractRelativePath(frame.url, this._sessionOrigin)
        });
      })
    );

    await this._send("Page.enable");
    await this._send("Runtime.enable");
    await this._send("Network.enable");
    await this._send("Fetch.enable", {
      patterns: [{ urlPattern: "*", requestStage: "Request" }]
    });
    await this._send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true
    }).catch(() => {});

    try {
      const tree = await this._send("Page.getFrameTree");
      this._mainFrameId = tree?.frameTree?.frame?.id || null;
    } catch {
      this._mainFrameId = null;
    }

    await this._applyViewport();
    await this._applyColorScheme();
    await this._installZoomScript();
    await this._startScreencast();
  }

  async _handleAttachedToTarget(params) {
    const childSessionId = params?.sessionId;
    const targetInfo = params?.targetInfo || {};
    const targetId = targetInfo.targetId;
    const isPopup =
      targetInfo.type === "page" ||
      (Boolean(this._targetId) && targetInfo.openerId === this._targetId);

    if (isPopup) {
      if (targetId) {
        await this._cdp.send("Target.closeTarget", { targetId }).catch(() => {});
      }
      return;
    }

    if (this._closed) {
      if (childSessionId) {
        await this._cdp
          .send("Target.detachFromTarget", { sessionId: childSessionId })
          .catch(() => {});
      }
      return;
    }

    if (!childSessionId) return;

    this._childSessions.set(childSessionId, { targetId, targetInfo });

    await this._cdp
      .send(
        "Fetch.enable",
        { patterns: [{ urlPattern: "*", requestStage: "Request" }] },
        childSessionId
      )
      .catch(() => {});

    if (!this._closed && targetInfo.type === "iframe") {
      await this._cdp
        .send(
          "Target.setAutoAttach",
          { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
          childSessionId
        )
        .catch(() => {});
    }

    if (!this._closed && params?.waitingForDebugger !== false) {
      await this._cdp
        .send("Runtime.runIfWaitingForDebugger", {}, childSessionId)
        .catch(() => {});
    }
  }

  async _applyViewport() {
    await this._send("Emulation.setDeviceMetricsOverride", {
      width: this._width,
      height: this._height,
      deviceScaleFactor: this._dpr,
      mobile: false
    });
  }

  async _applyColorScheme() {
    await this._send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: this._colorScheme }]
    });
  }

  async _installZoomScript() {
    if (this._zoomScriptId) {
      await this._send("Page.removeScriptToEvaluateOnNewDocument", {
        identifier: this._zoomScriptId
      }).catch(() => {});
      this._zoomScriptId = null;
    }
    const source = buildZoomScript(this._zoomPercent);
    const added = await this._send("Page.addScriptToEvaluateOnNewDocument", { source });
    this._zoomScriptId = added?.identifier || null;
  }

  async _applyZoomToCurrentDoc() {
    await this._eval(buildZoomScript(this._zoomPercent)).catch(() => {});
  }

  async _startScreencast() {
    if (this._paused || this._closed) return;
    await this._send("Page.startScreencast", {
      format: "jpeg",
      quality: 90,
      maxWidth: Math.round(this._width * this._dpr),
      maxHeight: Math.round(this._height * this._dpr),
      everyNthFrame: 1
    }).catch(() => {});
  }

  async _stopScreencast() {
    await this._send("Page.stopScreencast").catch(() => {});
  }

  _recordBlocked(url) {
    this._blockedCount += 1;
    let origin = "";
    try {
      const parsed = new URL(url);
      origin = parsed.origin && parsed.origin !== "null"
        ? parsed.origin
        : `${parsed.protocol}//${parsed.host}`;
    } catch {
      origin = String(url || "").slice(0, 120);
    }
    if (origin) {
      this._blockedOrigins.add(origin);
    }
  }

  _resetBlocked() {
    this._blockedCount = 0;
    this._blockedOrigins.clear();
  }

  _handleLinkUrl(url) {
    if (typeof url !== "string" || !url.trim()) return;
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return;
    }
    if (this._sessionOrigin) {
      try {
        const originParsed = new URL(this._sessionOrigin);
        if (parsed.origin === originParsed.origin) {
          const relPath = safeDecodePath(parsed.pathname).replace(/^\/+/, "");
          if (!this._renderMarkdownDocs && isMarkdownPath(relPath)) {
            this._onMarkdownLink?.(relPath);
          }
          return;
        }
      } catch {
        // Ignore invalid sessionOrigin.
      }
    }
    if (parsed.protocol === "mailto:") {
      this._onExternalClick?.(url);
      return;
    }
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      const check = shouldAllowRequestUrl({
        url,
        sessionOrigin: this._sessionOrigin,
        allowExternal: true
      });
      if (check.reason === "blocked-private") {
        this._recordBlocked(url);
        return;
      }
      this._onExternalClick?.(url);
    }
  }

  _handleWindowOpen(params) {
    this._handleLinkUrl(params?.url);
  }

  async handleFetchPaused(params, sessionId = this._cdpSessionId) {
    const requestId = params?.requestId;
    if (!requestId) return;

    const sendOnSession = (method, cmdParams) =>
      this._cdp.send(method, cmdParams, sessionId).catch(() => {});

    const fail = () =>
      sendOnSession("Fetch.failRequest", {
        requestId,
        errorReason: "BlockedByClient"
      });

    const cont = () =>
      sendOnSession("Fetch.continueRequest", { requestId });

    if (params.responseErrorReason !== undefined || params.responseStatusCode !== undefined) {
      await cont();
      return;
    }

    const url = params?.request?.url || "";
    if (url === "about:blank" || url.startsWith("about:")) {
      await cont();
      return;
    }

    const isTopDocument =
      sessionId === this._cdpSessionId &&
      params.resourceType === "Document" &&
      ((this._mainFrameId !== null && params.frameId === this._mainFrameId) ||
        !params.frameId);

    if (isTopDocument) {
      let parsed = null;
      try {
        parsed = new URL(url);
      } catch {
        parsed = null;
      }

      if (parsed && (parsed.protocol === "data:" || parsed.protocol === "blob:")) {
        await cont();
        return;
      }

      if (parsed && this._sessionOrigin) {
        try {
          const originParsed = new URL(this._sessionOrigin);
          if (parsed.origin === originParsed.origin) {
            const relPath = safeDecodePath(parsed.pathname).replace(/^\/+/, "");
            if (!this._renderMarkdownDocs && isMarkdownPath(relPath)) {
              await fail();
              this._onMarkdownLink?.(relPath);
              return;
            }
            await cont();
            return;
          }
        } catch {
          // Ignore invalid sessionOrigin.
        }
      }

      if (parsed && parsed.protocol === "mailto:") {
        await fail();
        this._onExternalClick?.(url);
        return;
      }

      if (parsed && (parsed.protocol === "http:" || parsed.protocol === "https:")) {
        const privateCheck = shouldAllowRequestUrl({
          url,
          sessionOrigin: this._sessionOrigin,
          allowExternal: true
        });
        if (privateCheck.reason === "blocked-private") {
          this._recordBlocked(url);
          await fail();
          return;
        }
        await fail();
        this._onExternalClick?.(url);
        return;
      }
    }

    const decision = shouldAllowRequestUrl({
      url,
      sessionOrigin: this._sessionOrigin,
      allowExternal: this._allowExternal
    });
    if (decision.allow) {
      await cont();
      return;
    }

    this._recordBlocked(url);
    await fail();
  }

  _resolveLoadWaiters() {
    for (const resolve of [...this._loadWaiters]) {
      resolve();
    }
    this._loadWaiters.clear();
  }

  _createLoadWaiter() {
    let timer = null;
    let resolver = null;
    const promise = new Promise((resolve) => {
      resolver = () => {
        if (timer) clearTimeout(timer);
        this._loadWaiters.delete(resolver);
        resolve();
      };
      this._loadWaiters.add(resolver);
      timer = setTimeout(resolver, this._loadTimeoutMs);
      timer.unref?.();
    });
    return { promise, cancel: resolver };
  }

  async _eval(expression) {
    const res = await this._send("Runtime.evaluate", {
      expression,
      returnByValue: true
    });
    return res?.result?.value;
  }

  async _readPageMeta() {
    let history = null;
    let title = "";
    try {
      history = await this._send("Page.getNavigationHistory");
    } catch {
      history = null;
    }
    try {
      const evaluatedTitle = await this._eval("document.title");
      title = typeof evaluatedTitle === "string" ? evaluatedTitle : "";
    } catch {
      title = "";
    }

    const { entries, currentIndex, canGoBack, canGoForward } = computeHistoryFlags(history);
    const currentUrl = currentIndex >= 0 ? entries[currentIndex]?.url || "" : "";
    const currentPath = extractRelativePath(currentUrl, this._sessionOrigin);
    const meta = { title, currentPath, canGoBack, canGoForward };
    this._onMeta?.(meta);
    return meta;
  }

  _resetFrameDedup() {
    this._lastFastHash = null;
    this._lastLosslessHash = null;
    this._lastEmittedQuality = null;
  }

  _emitFrame({ data, ext, quality, expectedEpoch = this._stateEpoch }) {
    const run = async () => {
      if (this._closed || this._paused || expectedEpoch !== this._stateEpoch) {
        return null;
      }
      const seq = ++this._seq;
      const fileName = `${this._appSessionId}-f${seq}.${ext}`;
      let fullPath = null;

      if (this._frameDir) {
        if (!this._frameDirReady) {
          await fs.promises.mkdir(this._frameDir, { recursive: true });
          this._frameDirReady = true;
        }
        if (this._closed || this._paused || expectedEpoch !== this._stateEpoch) {
          return null;
        }
        fullPath = path.join(this._frameDir, fileName);
        const tmpPath = `${fullPath}.tmp`;
        await fs.promises.writeFile(tmpPath, data);
        if (this._closed || this._paused || expectedEpoch !== this._stateEpoch) {
          await fs.promises.unlink(tmpPath).catch(() => {});
          return null;
        }
        await fs.promises.rename(tmpPath, fullPath);
      }

      if (this._closed || this._paused || expectedEpoch !== this._stateEpoch) {
        return null;
      }

      this._lastEmittedQuality = quality;
      this._onFrame?.({
        seq,
        framePath: fileName,
        fullPath,
        data,
        ext,
        quality,
        width: this._width,
        height: this._height
      });
      return seq;
    };

    const resultPromise = this._emitChain.then(run, run);
    this._emitChain = resultPromise.catch(() => null);
    return resultPromise;
  }

  _clearSettleTimer() {
    if (this._settleTimer) {
      clearTimeout(this._settleTimer);
      this._settleTimer = null;
    }
  }

  _clearAckTimers() {
    for (const entry of [...this._ackTimers]) {
      clearTimeout(entry.timer);
      entry.resolve();
    }
    this._ackTimers.clear();
  }

  _clearPostLosslessSuppress() {
    this._suppressScreencastUntil = 0;
  }

  _waitAckDelay(ms) {
    if (!ms || ms <= 0 || this._paused || this._closed) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const entry = { timer: null, resolve };
      entry.timer = setTimeout(() => {
        this._ackTimers.delete(entry);
        resolve();
      }, ms);
      entry.timer.unref?.();
      this._ackTimers.add(entry);
    });
  }

  _scheduleSettleCapture() {
    if (this._paused || this._closed || this._draggingButtons > 0) return;
    const epoch = this._stateEpoch;
    this._clearSettleTimer();
    this._settleTimer = setTimeout(() => {
      this._settleTimer = null;
      this.captureLosslessPng(epoch).catch(() => {});
    }, this._settleDelayMs);
  }

  async _handleScreencastFrame(params) {
    const ack = () => {
      if (params?.sessionId !== undefined) {
        this._send("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {});
      }
    };
    if (this._paused || this._closed || typeof params?.data !== "string") {
      ack();
      return;
    }

    const epoch = this._stateEpoch;
    const data = Buffer.from(params.data, "base64");
    const fastHash = crypto.createHash("sha1").update(data).digest("hex");
    if (fastHash === this._lastFastHash) {
      ack();
      return;
    }
    // Suppress the spurious 1x compositor echo emitted right after a lossless 2x capture.
    if (
      this._capturingLossless ||
      (this._lastEmittedQuality === "lossless" && Date.now() < this._suppressScreencastUntil)
    ) {
      this._lastFastHash = fastHash;
      ack();
      return;
    }
    this._lastFastHash = fastHash;
    await this._emitFrame({ data, ext: "jpg", quality: "fast", expectedEpoch: epoch });
    if (!this._paused && !this._closed && epoch === this._stateEpoch && this._draggingButtons === 0) {
      this._scheduleSettleCapture();
    }
    if (this._minScreencastIntervalMs > 0 && !this._paused && !this._closed) {
      const remaining = this._minScreencastIntervalMs - (Date.now() - this._lastScreencastEmitAt);
      if (remaining > 0) {
        await this._waitAckDelay(remaining);
      }
    }
    this._lastScreencastEmitAt = Date.now();
    ack();
  }

  async _waitForMermaidReady(timeoutMs = 6000) {
    const epoch = this._stateEpoch;
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
    while (!this._paused && !this._closed && epoch === this._stateEpoch) {
      let ready;
      try {
        ready = await this._eval(
          'typeof window.__herdrMermaidReady === "undefined" ? null : Boolean(window.__herdrMermaidReady)'
        );
      } catch {
        return;
      }
      if (ready !== false) {
        return;
      }
      if (Date.now() >= deadline) {
        return;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
    }
  }

  async navigate(url) {
    this._resetBlocked();
    this._draggingButtons = 0;
    this._clearPostLosslessSuppress();
    this._resetFrameDedup();
    const waiter = this._createLoadWaiter();
    try {
      const res = await this._send("Page.navigate", { url });
      if (res?.frameId) {
        this._mainFrameId = res.frameId;
      }
      await waiter.promise;
    } finally {
      waiter.cancel();
    }
    await this._applyZoomToCurrentDoc();
    const meta = await this._readPageMeta();
    if (!this._paused && !this._closed) {
      const epoch = this._stateEpoch;
      await this._waitForMermaidReady();
      if (!this._paused && !this._closed && epoch === this._stateEpoch) {
        await this.captureLosslessPng(epoch).catch(() => {});
      }
    }
    return meta;
  }

  async reload() {
    this._resetBlocked();
    this._draggingButtons = 0;
    this._clearPostLosslessSuppress();
    this._resetFrameDedup();
    const waiter = this._createLoadWaiter();
    try {
      await this._send("Page.reload", { ignoreCache: true });
      await waiter.promise;
    } finally {
      waiter.cancel();
    }
    await this._applyZoomToCurrentDoc();
    const meta = await this._readPageMeta();
    if (!this._paused && !this._closed) {
      const epoch = this._stateEpoch;
      await this._waitForMermaidReady();
      if (!this._paused && !this._closed && epoch === this._stateEpoch) {
        await this.captureLosslessPng(epoch).catch(() => {});
      }
    }
    return { title: meta.title, currentPath: meta.currentPath };
  }

  async historyMove(action) {
    this._draggingButtons = 0;
    this._clearPostLosslessSuppress();
    this._resetFrameDedup();
    const history = await this._send("Page.getNavigationHistory");
    const { entries, currentIndex, canGoBack, canGoForward } = computeHistoryFlags(history);
    if (action === "back" && canGoBack) {
      this._resetBlocked();
      const waiter = this._createLoadWaiter();
      try {
        await this._send("Page.navigateToHistoryEntry", { entryId: entries[currentIndex - 1].id });
        await waiter.promise;
      } finally {
        waiter.cancel();
      }
      await this._applyZoomToCurrentDoc();
    } else if (action === "forward" && canGoForward) {
      this._resetBlocked();
      const waiter = this._createLoadWaiter();
      try {
        await this._send("Page.navigateToHistoryEntry", { entryId: entries[currentIndex + 1].id });
        await waiter.promise;
      } finally {
        waiter.cancel();
      }
      await this._applyZoomToCurrentDoc();
    }
    const meta = await this._readPageMeta();
    if (!this._paused && !this._closed) {
      const epoch = this._stateEpoch;
      await this._waitForMermaidReady();
      if (!this._paused && !this._closed && epoch === this._stateEpoch) {
        await this.captureLosslessPng(epoch).catch(() => {});
      }
    }
    return meta;
  }

  async resize({ width, height, dpr } = {}) {
    if (Number.isFinite(width) && width > 0) {
      this._width = Math.max(1, Math.round(width));
    }
    if (Number.isFinite(height) && height > 0) {
      this._height = Math.max(1, Math.round(height));
    }
    if (Number.isFinite(dpr) && dpr > 0) {
      this._dpr = Math.min(2, Math.max(1, dpr));
    }
    await this._applyViewport();
    this._draggingButtons = 0;
    this._clearPostLosslessSuppress();
    this._resetFrameDedup();
    if (!this._paused) {
      await this._stopScreencast();
      await this._startScreencast();
      await this.captureLosslessPng().catch(() => {});
    }
  }

  async _queryCursor(x, y) {
    const safeX = Number.isFinite(x) ? Math.max(0, x) : 0;
    const safeY = Number.isFinite(y) ? Math.max(0, y) : 0;
    try {
      const value = await this._eval(
        `(() => { const el = document.elementFromPoint(${safeX}, ${safeY}); return el ? getComputedStyle(el).cursor : "default"; })()`
      );
      this._cursor = normalizeCursor(value);
    } catch {
      // Keep last known cursor on transient eval failures.
    }
    return this._cursor;
  }

  async dispatchMouse({
    type = "move",
    button,
    buttons = 0,
    x = 0,
    y = 0,
    clickCount = 1,
    modifiers = 0,
    queryCursor
  } = {}) {
    this._clearPostLosslessSuppress();
    const cdpType = type === "down"
      ? "mousePressed"
      : type === "up"
        ? "mouseReleased"
        : "mouseMoved";
    const resolvedButton = button === undefined
      ? (type === "move" ? "none" : "left")
      : button;
    const safeButton = MOUSE_BUTTONS.has(resolvedButton) ? resolvedButton : "none";
    const safeButtons = Number.isFinite(buttons) ? buttons : 0;
    const safeX = Number.isFinite(x) ? Math.max(0, x) : 0;
    const safeY = Number.isFinite(y) ? Math.max(0, y) : 0;

    if (type === "down" || type === "move") {
      this._draggingButtons = safeButtons;
      if (this._draggingButtons > 0) {
        this._clearSettleTimer();
      }
    } else if (type === "up") {
      this._draggingButtons = 0;
    }

    await this._send("Input.dispatchMouseEvent", {
      type: cdpType,
      x: safeX,
      y: safeY,
      button: safeButton,
      buttons: safeButtons,
      clickCount: Number.isFinite(clickCount) ? clickCount : 1,
      modifiers: Number.isFinite(modifiers) ? modifiers : 0
    });

    if (type === "up") {
      this._scheduleSettleCapture();
    }

    const shouldSkipCursor = queryCursor === false || (type === "move" && safeButtons > 0);
    if (!shouldSkipCursor) {
      const now = Date.now();
      if (type !== "move" || now - this._lastCursorAt >= this._cursorThrottleMs) {
        this._lastCursorAt = now;
        await this._queryCursor(safeX, safeY);
      }
    }
    return { cursor: this._cursor };
  }

  async dispatchWheel({ x = 0, y = 0, deltaX = 0, deltaY = 0, modifiers = 0 } = {}) {
    this._clearPostLosslessSuppress();
    await this._send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: Number.isFinite(x) ? Math.max(0, x) : 0,
      y: Number.isFinite(y) ? Math.max(0, y) : 0,
      deltaX: Number.isFinite(deltaX) ? deltaX : 0,
      deltaY: Number.isFinite(deltaY) ? deltaY : 0,
      modifiers: Number.isFinite(modifiers) ? modifiers : 0
    });
    this._scheduleSettleCapture();
  }

  async dispatchKey({ type = "down", key = "", code = "", text = "", modifiers = 0 } = {}) {
    this._clearPostLosslessSuppress();
    if (type === "down" && key === "Escape") {
      let consumed = false;
      try {
        consumed = (await this._eval(
          'typeof window.__herdrCloseFocusModal === "function" && Boolean(window.__herdrCloseFocusModal())'
        )) === true;
      } catch {
        consumed = false;
      }
      if (consumed) {
        if (this._draggingButtons === 0) {
          this._scheduleSettleCapture();
        }
        return { consumed: true };
      }
    }
    const hasText = type === "down" && typeof text === "string" && text.length > 0;
    const cdpType = type === "up" ? "keyUp" : (hasText ? "keyDown" : "rawKeyDown");
    const params = {
      type: cdpType,
      modifiers: Number.isFinite(modifiers) ? modifiers : 0
    };
    if (typeof key === "string" && key) {
      params.key = key;
    }
    if (typeof code === "string" && code) {
      params.code = code;
    }
    if (hasText) {
      params.text = text;
    }
    const vk = KEY_CODE_MAP[key];
    if (vk !== undefined) {
      params.windowsVirtualKeyCode = vk;
      params.nativeVirtualKeyCode = vk;
    }
    await this._send("Input.dispatchKeyEvent", params);
    this._scheduleSettleCapture();
    return { consumed: false };
  }

  async copySelection() {
    try {
      const value = await this._eval(
        "String(window.getSelection ? window.getSelection().toString() : '')"
      );
      return typeof value === "string" ? value : "";
    } catch {
      return "";
    }
  }

  setPolicy(allowExternal) {
    this._allowExternal = Boolean(allowExternal);
  }

  async setColorScheme(colorScheme) {
    this._colorScheme = colorScheme === "dark" ? "dark" : "light";
    await this._applyColorScheme();
    this._clearPostLosslessSuppress();
    this._resetFrameDedup();
    if (!this._paused) {
      await this.captureLosslessPng().catch(() => {});
    }
  }

  async setZoom(zoomPercent) {
    this._zoomPercent = clampZoom(zoomPercent, HTML_ZOOM_STEPS);
    await this._installZoomScript();
    await this._applyZoomToCurrentDoc();
    this._clearPostLosslessSuppress();
    this._resetFrameDedup();
    if (!this._paused) {
      await this.captureLosslessPng().catch(() => {});
    }
  }

  async captureLosslessPng(expectedEpoch = this._stateEpoch) {
    this._clearSettleTimer();
    if (this._closed || this._paused || expectedEpoch !== this._stateEpoch) {
      return Buffer.alloc(0);
    }
    this._capturingLossless = true;
    let res;
    try {
      res = await this._send("Page.captureScreenshot", { format: "png" });
    } finally {
      this._capturingLossless = false;
    }
    if (this._closed || this._paused || expectedEpoch !== this._stateEpoch) {
      return Buffer.alloc(0);
    }
    const data = typeof res?.data === "string"
      ? Buffer.from(res.data, "base64")
      : Buffer.alloc(0);
    if (data.length > 0) {
      const pngHash = crypto.createHash("sha1").update(data).digest("hex");
      if (this._lastEmittedQuality === "lossless" && pngHash === this._lastLosslessHash) {
        this._suppressScreencastUntil = this._postLosslessSuppressMs > 0
          ? Date.now() + this._postLosslessSuppressMs
          : 0;
        return data;
      }
      this._lastLosslessHash = pngHash;
      const seq = await this._emitFrame({
        data,
        ext: "png",
        quality: "lossless",
        expectedEpoch
      });
      if (seq === null) {
        return Buffer.alloc(0);
      }
      this._suppressScreencastUntil = this._postLosslessSuppressMs > 0
        ? Date.now() + this._postLosslessSuppressMs
        : 0;
    }
    return data;
  }

  async pause() {
    this._stateEpoch += 1;
    this._paused = true;
    this._draggingButtons = 0;
    this._clearSettleTimer();
    this._clearAckTimers();
    this._clearPostLosslessSuppress();
    await this._stopScreencast();
  }

  async resume() {
    if (this._closed) return;
    const epoch = ++this._stateEpoch;
    this._paused = false;
    this._clearPostLosslessSuppress();
    this._resetFrameDedup();
    await this._startScreencast();
    if (this._closed || this._paused) {
      await this._stopScreencast();
      return;
    }
    if (epoch !== this._stateEpoch) {
      return;
    }
    await this.captureLosslessPng(epoch).catch(() => {});
  }

  getBlockedSummary() {
    return {
      count: this._blockedCount,
      origins: [...this._blockedOrigins]
    };
  }

  async close() {
    if (this._closed) return;
    this._stateEpoch += 1;
    this._closed = true;
    this._draggingButtons = 0;
    this._clearSettleTimer();
    this._clearAckTimers();
    this._clearPostLosslessSuppress();
    this._resolveLoadWaiters();
    this._childSessions.clear();

    for (const unsub of this._unsubscribers) {
      unsub();
    }
    this._unsubscribers = [];

    await this._stopScreencast();
    if (this._targetId) {
      await this._cdp.send("Target.closeTarget", { targetId: this._targetId }).catch(() => {});
    }
    if (this._browserContextId) {
      await this._cdp
        .send("Target.disposeBrowserContext", { browserContextId: this._browserContextId })
        .catch(() => {});
    }
    this._onClosed?.(this);
  }
}

export class BrowserController {
  constructor({
    frameDir = null,
    env = process.env,
    platform = process.platform,
    existsFn = defaultExistsFn,
    spawnFn = spawn,
    connectionFactory = () => new CdpConnection(),
    settleDelayMs = DEFAULT_SETTLE_DELAY_MS,
    minScreencastIntervalMs = DEFAULT_MIN_SCREENCAST_INTERVAL_MS,
    postLosslessSuppressMs = DEFAULT_POST_LOSSLESS_SUPPRESS_MS,
    browserStartupTimeoutMs = DEFAULT_BROWSER_STARTUP_TIMEOUT_MS,
    exitTimeoutMs = DEFAULT_EXIT_TIMEOUT_MS,
    rmRetries = DEFAULT_RM_RETRIES,
    rmRetryDelayMs = DEFAULT_RM_RETRY_DELAY_MS
  } = {}) {
    this._frameDir = frameDir;
    this._env = env;
    this._platform = platform;
    this._existsFn = existsFn;
    this._spawnFn = spawnFn;
    this._connectionFactory = connectionFactory;
    this._settleDelayMs = settleDelayMs;
    this._minScreencastIntervalMs = minScreencastIntervalMs;
    this._postLosslessSuppressMs = postLosslessSuppressMs;
    this._browserStartupTimeoutMs = browserStartupTimeoutMs;
    this._exitTimeoutMs = exitTimeoutMs;
    this._rmRetries = rmRetries;
    this._rmRetryDelayMs = rmRetryDelayMs;

    this._browserPath = null;
    this._proc = null;
    this._conn = null;
    this._userDataDir = null;
    this._startingPromise = null;
    this._sessionSeq = 0;
    this._sessions = new Set();
  }

  async ensureBrowser() {
    if (this._conn && this._proc && this._proc.exitCode === null) {
      return this._browserPath;
    }
    if (this._startingPromise) {
      return this._startingPromise;
    }

    this._startingPromise = this._launchBrowser().finally(() => {
      this._startingPromise = null;
    });
    return this._startingPromise;
  }

  async _launchBrowser() {
    const browserPath = findBrowserBinary(this._env, this._platform, this._existsFn);
    if (!browserPath) {
      return null;
    }

    const staleUserDataDir = this._userDataDir;
    this._userDataDir = null;
    if (staleUserDataDir) {
      await fs.promises
        .rm(staleUserDataDir, {
          recursive: true,
          force: true,
          maxRetries: this._rmRetries,
          retryDelay: this._rmRetryDelayMs
        })
        .catch(() => {});
    }

    const userDataDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "herdr-my-files-chrome-")
    );
    const args = buildBrowserArgs({ userDataDir, platform: this._platform, env: this._env });

    let proc = null;
    let conn = null;

    try {
      proc = this._spawnFn(browserPath, args, {
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true
      });

      const wsUrl = await new Promise((resolve, reject) => {
        let stderrBuf = "";
        let settled = false;

        const finish = (err, url) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          proc.stderr?.removeListener("data", onData);
          proc.removeListener("error", onError);
          proc.removeListener("exit", onExit);
          if (err) reject(err);
          else resolve(url);
        };

        const timer = setTimeout(() => {
          finish(new Error("Timed out waiting for browser DevTools endpoint"));
        }, this._browserStartupTimeoutMs);
        timer.unref?.();

        const onData = (chunk) => {
          stderrBuf += chunk.toString("utf8");
          if (stderrBuf.length > MAX_STDERR_CHARS) {
            stderrBuf = stderrBuf.slice(-MAX_STDERR_CHARS);
          }
          const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
          if (match) {
            finish(null, match[1]);
          }
        };

        const onError = (err) => {
          finish(err);
        };

        const onExit = (code, signal) => {
          finish(
            new Error(
              `Browser exited before DevTools endpoint was ready (code=${code}, signal=${signal})`
            )
          );
        };

        proc.stderr?.on("data", onData);
        proc.once("error", onError);
        proc.once("exit", onExit);
      });

      conn = this._connectionFactory();
      await conn.connect(wsUrl);

      if (typeof conn.on === "function") {
        conn.on("Target.attachedToTarget", (params, sid) => {
          if (sid !== undefined) return;
          const targetInfo = params?.targetInfo || {};
          const openerId = targetInfo.openerId;
          const isManagedPopup =
            targetInfo.type === "page" &&
            Boolean(openerId) &&
            [...this._sessions].some((s) => s._targetId === openerId);
          if (isManagedPopup && targetInfo.targetId) {
            conn.send("Target.closeTarget", { targetId: targetInfo.targetId }).catch(() => {});
            return;
          }
          if (!isManagedPopup && targetInfo.type === "page" && !openerId && params?.waitingForDebugger && params?.sessionId) {
            conn.send("Runtime.runIfWaitingForDebugger", {}, params.sessionId).catch(() => {});
          }
        });
        await conn
          .send("Target.setAutoAttach", {
            autoAttach: true,
            waitForDebuggerOnStart: true,
            flatten: true
          })
          .catch(() => {});
      }

      this._browserPath = browserPath;
      this._proc = proc;
      this._conn = conn;
      this._userDataDir = userDataDir;

      proc.once("exit", () => {
        if (this._proc === proc) {
          this._proc = null;
          this._conn = null;
          this._browserPath = null;
        }
      });

      return browserPath;
    } catch (err) {
      await conn?.close().catch(() => {});
      if (proc && proc.exitCode === null) {
        killProcessTree(proc, this._platform, this._spawnFn);
        await waitForExit(proc, this._exitTimeoutMs);
      }
      await fs.promises
        .rm(userDataDir, {
          recursive: true,
          force: true,
          maxRetries: this._rmRetries,
          retryDelay: this._rmRetryDelayMs
        })
        .catch(() => {});
      throw err;
    }
  }

  async createPageSession({
    sessionId,
    sessionOrigin = "",
    width = 800,
    height = 600,
    dpr = 1,
    allowExternal = false,
    renderMarkdownDocs = false,
    colorScheme = "light",
    zoomPercent = 100,
    onFrame,
    onMeta,
    onExternalClick,
    onMarkdownLink
  } = {}) {
    const browserPath = await this.ensureBrowser();
    if (!browserPath || !this._conn) {
      throw new Error("No local Chromium-based browser binary found");
    }

    const { browserContextId } = await this._conn.send("Target.createBrowserContext", {
      disposeOnDetach: true
    });
    const { targetId } = await this._conn.send("Target.createTarget", {
      url: "about:blank",
      browserContextId
    });
    const { sessionId: cdpSessionId } = await this._conn.send("Target.attachToTarget", {
      targetId,
      flatten: true
    });

    const appSessionId = sessionId || `s${++this._sessionSeq}`;
    const session = new PageSession({
      cdp: this._conn,
      cdpSessionId,
      appSessionId,
      targetId,
      browserContextId,
      sessionOrigin,
      width,
      height,
      dpr,
      allowExternal,
      renderMarkdownDocs,
      colorScheme,
      zoomPercent,
      frameDir: this._frameDir,
      settleDelayMs: this._settleDelayMs,
      minScreencastIntervalMs: this._minScreencastIntervalMs,
      postLosslessSuppressMs: this._postLosslessSuppressMs,
      onFrame,
      onMeta,
      onExternalClick,
      onMarkdownLink,
      onClosed: (closedSession) => {
        this._sessions.delete(closedSession);
      }
    });

    try {
      await session.init();
    } catch (err) {
      await session.close().catch(() => {});
      throw err;
    }
    this._sessions.add(session);
    return session;
  }

  async closeAll() {
    if (this._startingPromise) {
      await this._startingPromise.catch(() => {});
    }

    const activeSessions = [...this._sessions];
    this._sessions.clear();
    await Promise.allSettled(activeSessions.map((s) => s.close()));

    const conn = this._conn;
    const proc = this._proc;
    const userDataDir = this._userDataDir;

    this._conn = null;
    this._proc = null;
    this._browserPath = null;
    this._userDataDir = null;
    this._startingPromise = null;

    if (conn) {
      await Promise.race([
        conn.send("Browser.close").catch(() => {}),
        new Promise((resolve) => {
          const t = setTimeout(resolve, 1000);
          t.unref?.();
        })
      ]);
      await conn.close().catch(() => {});
    }

    if (proc && proc.exitCode === null && proc.signalCode === null) {
      const exitedGracefully = await waitForExit(proc, 800);
      if (!exitedGracefully && proc.exitCode === null && proc.signalCode === null) {
        killProcessTree(proc, this._platform, this._spawnFn);
        const exitedAfterKill = await waitForExit(proc, this._exitTimeoutMs);
        if (!exitedAfterKill && this._platform !== "win32" && proc.exitCode === null) {
          try {
            proc.kill?.("SIGKILL");
          } catch {
            // Ignore already exited.
          }
          await waitForExit(proc, 1000);
        }
      }
    }

    if (userDataDir) {
      try {
        await fs.promises.rm(userDataDir, {
          recursive: true,
          force: true,
          maxRetries: this._rmRetries,
          retryDelay: this._rmRetryDelayMs
        });
      } catch (err) {
        if (err?.code !== "ENOENT") {
          throw err;
        }
      }
    }
  }
}
