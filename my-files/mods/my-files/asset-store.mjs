import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { execFile } from "node:child_process";

import {
  normalizeAssetPath,
  buildOfflineCsp,
  parseImageDimensions,
  selectMediaCacheToDelete,
  isSvgPath,
  isMermaidPath,
  isMarkdownPath
} from "./helpers.js";
import {
  wrapMarkdownMermaidDocument,
  wrapStandaloneMermaidDocument
} from "./markdown-mermaid.mjs";

const DEFAULT_MAX_CACHE_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_ASSET_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_REMOTE_CONCURRENCY = 4;
const DEFAULT_EXEC_TIMEOUT_MS = 30000;
const DEFAULT_GIT_TIMEOUT_MS = 3000;
const MEDIA_MAX_FILES = 16;
const MEDIA_MAX_BYTES = 64 * 1024 * 1024;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8"
};

const REMOTE_WINDOWS_ERROR_RE =
  /cannot start sh|program not found|'sh' is not recognized|the system cannot find the file specified|createprocess/i;

function makeHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function defaultExecImpl(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: opts.timeout ?? DEFAULT_EXEC_TIMEOUT_MS,
        maxBuffer: opts.maxBuffer ?? 24 * 1024 * 1024
      },
      (err, stdout, stderr) => {
        if (err) {
          resolve({
            code: typeof err.code === "number" ? err.code : 1,
            stdout: typeof stdout === "string" ? stdout : "",
            stderr: typeof stderr === "string" ? stderr : String(err.message || err),
            error: err
          });
          return;
        }
        resolve({
          code: 0,
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" ? stderr : ""
        });
      }
    );
  });
}

function inferMime(relPath) {
  const ext = path.posix.extname(relPath).toLowerCase();
  return MIME_TYPES[ext] || "application/octet-stream";
}

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeFilenameToken(value) {
  return String(value ?? "0").replace(/[^a-zA-Z0-9._-]/g, "_") || "0";
}

export function isInsideRoot(
  realRoot,
  realTarget,
  platform = process.platform,
  { caseInsensitive = platform === "win32" } = {}
) {
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  if (!caseInsensitive && platform === "win32") {
    let resolvedRoot = path.win32.resolve(realRoot).replace(/[\\/]+$/, "");
    if (/^[a-zA-Z]:$/.test(resolvedRoot)) resolvedRoot += "\\";
    const resolvedTarget = path.win32.resolve(realTarget);
    if (resolvedTarget === resolvedRoot) return false;
    const prefix = resolvedRoot.endsWith("\\") ? resolvedRoot : `${resolvedRoot}\\`;
    return resolvedTarget.startsWith(prefix);
  }
  const normRoot = caseInsensitive ? realRoot.toLowerCase() : realRoot;
  const normTarget = caseInsensitive ? realTarget.toLowerCase() : realTarget;
  const rel = pathMod.relative(normRoot, normTarget);
  if (!rel) return false;
  if (rel === "..") return false;
  if (rel.startsWith(".." + pathMod.sep) || rel.startsWith("../")) return false;
  if (pathMod.isAbsolute(rel)) return false;
  return true;
}

function toWslUncPath(wslDistro, posixPath) {
  const clean = String(posixPath || "/").replace(/\/+$/, "") || "/";
  const winPart = clean === "/" ? "" : clean.replace(/\//g, "\\");
  return `\\\\wsl.localhost\\${wslDistro}${winPart}`;
}

function computeMaxBuffer(maxAssetBytes) {
  return Math.max(24 * 1024 * 1024, Math.ceil((maxAssetBytes * 4) / 3) + 1024 * 1024);
}

function buildRemoteScript(mode, maxAssetBytes = DEFAULT_MAX_ASSET_BYTES) {
  const safeMax = Number.isInteger(maxAssetBytes) && maxAssetBytes > 0
    ? maxAssetBytes
    : DEFAULT_MAX_ASSET_BYTES;
  const isRead = mode === "read";
  const pyMode = isRead ? "read" : "stat";

  return [
    "set -eu",
    'root="$1"',
    'rel="$2"',
    `max_bytes=${safeMax}`,
    'if [ -z "$root" ] || [ -z "$rel" ]; then',
    '  echo "ERR:FORBIDDEN" >&2',
    "  exit 43",
    "fi",
    'case "$rel" in',
    '  /*) echo "ERR:FORBIDDEN" >&2; exit 43 ;;',
    "esac",
    "if command -v python3 >/dev/null 2>&1; then",
    '  python3 - "$root" "$rel" "$max_bytes" <<\'__HERDR_PY__\'',
    "import base64, os, stat, sys",
    `mode = "${pyMode}"`,
    "root = os.path.realpath(sys.argv[1])",
    "rel = sys.argv[2]",
    "max_bytes = int(sys.argv[3])",
    'if not rel or os.path.isabs(rel) or "\\x00" in rel:',
    '    sys.stderr.write("ERR:FORBIDDEN\\n")',
    "    sys.exit(43)",
    "target = os.path.realpath(os.path.join(root, rel))",
    "try:",
    "    common = os.path.commonpath([root, target])",
    "except ValueError:",
    '    sys.stderr.write("ERR:FORBIDDEN\\n")',
    "    sys.exit(43)",
    "if common != root or target == root:",
    '    sys.stderr.write("ERR:FORBIDDEN\\n")',
    "    sys.exit(43)",
    "try:",
    "    st = os.stat(target)",
    "except FileNotFoundError:",
    '    sys.stderr.write("ERR:NOT_FOUND\\n")',
    "    sys.exit(44)",
    "except OSError as exc:",
    '    sys.stderr.write("ERR:IO:" + str(exc) + "\\n")',
    "    sys.exit(45)",
    "if not stat.S_ISREG(st.st_mode):",
    '    sys.stderr.write("ERR:NOT_FOUND\\n")',
    "    sys.exit(44)",
    "size = int(st.st_size)",
    "mtime = int(st.st_mtime)",
    'if mode == "read" and size > max_bytes:',
    '    sys.stderr.write("ERR:TOO_LARGE:%d\\n" % size)',
    "    sys.exit(41)",
    'sys.stdout.write("SIZE:%d\\nMTIME:%d\\n" % (size, mtime))',
    'if mode == "read":',
    "    sys.stdout.flush()",
    '    with open(target, "rb") as fh:',
    "        chunks = []",
    "        total = 0",
    "        while True:",
    "            chunk = fh.read(min(65536, max_bytes + 1 - total))",
    "            if not chunk:",
    "                break",
    "            total += len(chunk)",
    "            if total > max_bytes:",
    '                sys.stderr.write("ERR:TOO_LARGE:%d\\n" % total)',
    "                sys.exit(41)",
    "            chunks.append(chunk)",
    '    sys.stdout.buffer.write(base64.b64encode(b"".join(chunks)))',
    "__HERDR_PY__",
    "  exit $?",
    "fi",
    'croot=$(CDPATH= cd -P -- "$root" 2>/dev/null && pwd -P) || { echo "ERR:NOT_FOUND" >&2; exit 44; }',
    'cur="$croot/$rel"',
    "hops=0",
    "while :; do",
    '  case "$cur" in',
    '    */) echo "ERR:NOT_FOUND" >&2; exit 44 ;;',
    "  esac",
    '  base=${cur##*/}',
    '  dir=${cur%/*}',
    '  [ -n "$dir" ] || dir="/"',
    '  if [ "$base" = "." ] || [ "$base" = ".." ] || [ -z "$base" ]; then',
    '    echo "ERR:FORBIDDEN" >&2',
    "    exit 43",
    "  fi",
    '  pdir=$(CDPATH= cd -P -- "$dir" 2>/dev/null && pwd -P) || {',
    '    case "$rel" in',
    '      *../*|..|*/..) echo "ERR:FORBIDDEN" >&2; exit 43 ;;',
    "    esac",
    '    echo "ERR:NOT_FOUND" >&2',
    "    exit 44",
    "  }",
    '  if [ "$pdir" = "/" ]; then',
    '    cur="/$base"',
    "  else",
    '    cur="$pdir/$base"',
    "  fi",
    '  if [ -L "$cur" ]; then',
    "    hops=$((hops + 1))",
    '    if [ "$hops" -gt 20 ]; then',
    '      echo "ERR:SYMLINK_LOOP" >&2',
    "      exit 40",
    "    fi",
    "    if ! command -v readlink >/dev/null 2>&1; then",
    '      echo "ERR:FORBIDDEN" >&2',
    "      exit 43",
    "    fi",
    '    link=$(readlink "$cur") || { echo "ERR:FORBIDDEN" >&2; exit 43; }',
    '    case "$link" in',
    '      /*) cur="$link" ;;',
    "      *)",
    '        if [ "$pdir" = "/" ]; then',
    '          cur="/$link"',
    "        else",
    '          cur="$pdir/$link"',
    "        fi",
    "        ;;",
    "    esac",
    "    continue",
    "  fi",
    "  break",
    "done",
    'if [ "$croot" = "/" ]; then',
    '  case "$cur" in',
    "    /?*) ;;",
    '    *) echo "ERR:FORBIDDEN" >&2; exit 43 ;;',
    "  esac",
    "else",
    '  case "$cur" in',
    '    "$croot"/*) ;;',
    '    *) echo "ERR:FORBIDDEN" >&2; exit 43 ;;',
    "  esac",
    "fi",
    'if [ ! -e "$cur" ] || [ ! -f "$cur" ]; then',
    '  echo "ERR:NOT_FOUND" >&2',
    "  exit 44",
    "fi",
    'if [ ! -r "$cur" ]; then',
    '  echo "ERR:IO:unreadable" >&2',
    "  exit 45",
    "fi",
    'size=$(wc -c < "$cur" | tr -d "[:space:]")',
    'mtime=$(stat -c "%Y" "$cur" 2>/dev/null || stat -f "%m" "$cur" 2>/dev/null || echo 0)',
    ...(isRead
      ? [
          'if [ "$size" -gt "$max_bytes" ]; then',
          '  printf "ERR:TOO_LARGE:%s\\n" "$size" >&2',
          "  exit 41",
          "fi",
          "if command -v base64 >/dev/null 2>&1; then",
          '  b64=$(base64 < "$cur") || { echo "ERR:IO:base64_failed" >&2; exit 45; }',
          "elif command -v openssl >/dev/null 2>&1; then",
          '  b64=$(openssl base64 -A -in "$cur") || { echo "ERR:IO:base64_failed" >&2; exit 45; }',
          "else",
          '  echo "ERR:NO_BASE64" >&2',
          "  exit 46",
          "fi",
          'printf "SIZE:%s\\nMTIME:%s\\n" "$size" "$mtime"',
          'printf "%s" "$b64" | tr -d "\\r\\n"'
        ]
      : ['printf "SIZE:%s\\nMTIME:%s\\n" "$size" "$mtime"'])
  ].join("\n");
}

export function buildRemoteReadScript(maxAssetBytes = DEFAULT_MAX_ASSET_BYTES) {
  return buildRemoteScript("read", maxAssetBytes);
}

export function buildRemoteStatScript() {
  return buildRemoteScript("stat", DEFAULT_MAX_ASSET_BYTES);
}

function classifyRemoteFailure({ on, stderr, message }) {
  const combined = `${stderr || ""}\n${message || ""}`;
  if (on && REMOTE_WINDOWS_ERROR_RE.test(combined)) {
    return makeHttpError(
      501,
      "Remote Windows host preview is deferred from v1 (only remote POSIX hosts are supported). Open the file locally or use Raw view."
    );
  }
  if (/ERR:TOO_LARGE/i.test(combined)) {
    return makeHttpError(413, `Asset exceeds maximum preview size (${combined.trim()})`);
  }
  if (/ERR:FORBIDDEN|ERR:SYMLINK_LOOP/i.test(combined)) {
    return makeHttpError(403, "Access denied: path escapes workspace root");
  }
  if (/ERR:NOT_FOUND|ERR:IS_DIR/i.test(combined)) {
    return makeHttpError(404, "Asset not found");
  }
  return makeHttpError(502, combined.trim() || "Remote asset fetch failed");
}

function parseRemoteResponse(stdout, expectBody, maxAssetBytes) {
  if (typeof stdout !== "string" || !stdout.length) {
    throw makeHttpError(502, "Empty response from remote asset command");
  }
  const firstNl = stdout.indexOf("\n");
  if (firstNl === -1) {
    throw makeHttpError(502, "Malformed remote asset header");
  }
  const sizeLine = stdout.slice(0, firstNl).replace(/\r$/, "");
  const secondNl = stdout.indexOf("\n", firstNl + 1);
  const mtimeLine = (secondNl === -1 ? stdout.slice(firstNl + 1) : stdout.slice(firstNl + 1, secondNl)).replace(/\r$/, "");

  const sizeMatch = /^SIZE:(\d+)$/.exec(sizeLine);
  const mtimeMatch = /^MTIME:(.+)$/.exec(mtimeLine);
  if (!sizeMatch || !mtimeMatch) {
    throw makeHttpError(502, "Malformed remote asset metadata");
  }

  const size = Number(sizeMatch[1]);
  const mtime = sanitizeFilenameToken(mtimeMatch[1].trim());
  const mtimeKey = `${mtime}-${size}`;
  if (!expectBody) {
    return { size, mtimeKey };
  }

  if (size > maxAssetBytes) {
    throw makeHttpError(413, `Asset exceeds maximum size of ${maxAssetBytes} bytes`);
  }
  const b64Raw = secondNl === -1 ? "" : stdout.slice(secondNl + 1);
  const b64Clean = b64Raw.replace(/\s+/g, "");
  const body = b64Clean ? Buffer.from(b64Clean, "base64") : Buffer.alloc(0);
  if (body.length > maxAssetBytes) {
    throw makeHttpError(413, `Asset exceeds maximum size of ${maxAssetBytes} bytes`);
  }
  if (body.length !== size) {
    throw makeHttpError(
      502,
      `Remote asset truncated or size mismatch (expected ${size} bytes, got ${body.length})`
    );
  }
  return { size: body.length, mtimeKey, body };
}

export async function resolveJailRoot({
  root,
  on = null,
  wslDistro = null,
  execImpl = defaultExecImpl
} = {}) {
  if (typeof root !== "string" || !root) return "";
  try {
    let res;
    if (on) {
      res = await execImpl(
        "hc",
        ["exec", "--on", on, "--", "git", "-C", root, "rev-parse", "--show-toplevel"],
        { timeout: DEFAULT_GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 }
      );
    } else if (wslDistro && root.startsWith("/")) {
      res = await execImpl(
        "wsl.exe",
        ["-d", wslDistro, "--", "git", "-C", root, "rev-parse", "--show-toplevel"],
        { timeout: DEFAULT_GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 }
      );
    } else {
      res = await execImpl(
        "git",
        ["-C", root, "rev-parse", "--show-toplevel"],
        { timeout: DEFAULT_GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 }
      );
    }
    const code = res?.code ?? 0;
    const top = typeof res?.stdout === "string" ? res.stdout.trim() : "";
    if (code === 0 && top) return top;
  } catch {
    // Fall back to provided root
  }
  return root;
}

export function wrapSvgDocument(svgText, title = "SVG Preview") {
  const safeTitle = escapeHtml(title || "SVG Preview");
  let cleaned = typeof svgText === "string" ? svgText : "";
  cleaned = cleaned.replace(/^\uFEFF/, "");
  cleaned = cleaned.replace(/^\s*<\?xml[\s\S]*?\?>\s*/i, "");
  cleaned = cleaned.replace(/^\s*<!DOCTYPE[\s\S]*?>\s*/i, "");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${safeTitle}</title>
  <style>
    html, body { margin: 0; width: 100%; height: 100%; }
    body {
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: auto;
      box-sizing: border-box;
      padding: 16px;
      background-color: #f3f4f6;
      background-image:
        linear-gradient(45deg, #e5e7eb 25%, transparent 25%),
        linear-gradient(-45deg, #e5e7eb 25%, transparent 25%),
        linear-gradient(45deg, transparent 75%, #e5e7eb 75%),
        linear-gradient(-45deg, transparent 75%, #e5e7eb 75%);
      background-size: 16px 16px;
      background-position: 0 0, 0 8px, 8px -8px, -8px 0;
    }
    @media (prefers-color-scheme: dark) {
      body {
        background-color: #181a1f;
        background-image:
          linear-gradient(45deg, #23262d 25%, transparent 25%),
          linear-gradient(-45deg, #23262d 25%, transparent 25%),
          linear-gradient(45deg, transparent 75%, #23262d 75%),
          linear-gradient(-45deg, transparent 75%, #23262d 75%);
      }
    }
    .svg-stage {
      display: flex;
      align-items: center;
      justify-content: center;
      max-width: 100%;
      max-height: 100%;
    }
    .svg-stage > svg {
      display: block;
      max-width: 100%;
      max-height: calc(100vh - 32px);
      height: auto;
    }
  </style>
</head>
<body>
  <div class="svg-stage">${cleaned}</div>
</body>
</html>`;
}

export class SessionAssetServer {
  constructor({
    root,
    on = null,
    wslDistro = null,
    allowExternal = false,
    mermaidBundleLoader = null,
    renderMarkdownDocs = false,
    hcExecImpl = null,
    maxCacheBytes = DEFAULT_MAX_CACHE_BYTES,
    maxAssetBytes = DEFAULT_MAX_ASSET_BYTES,
    maxRemoteConcurrency = DEFAULT_MAX_REMOTE_CONCURRENCY
  } = {}) {
    this._on = on || null;
    this._wslDistro = !this._on && wslDistro ? wslDistro : null;
    this._isWsl = Boolean(this._wslDistro && typeof root === "string" && root.startsWith("/"));
    this._root = !this._on && !this._isWsl && typeof root === "string" ? path.resolve(root) : String(root || "");
    this._allowExternal = Boolean(allowExternal);
    this._mermaidBundleLoader = mermaidBundleLoader || null;
    this._renderMarkdownDocs = Boolean(renderMarkdownDocs);
    this._hcExecImpl = hcExecImpl || defaultExecImpl;
    this._maxCacheBytes = maxCacheBytes;
    this._maxAssetBytes = maxAssetBytes;
    this._maxRemoteConcurrency = Math.max(1, maxRemoteConcurrency);

    this._remoteReadScript = buildRemoteReadScript(this._maxAssetBytes);
    this._remoteStatScript = buildRemoteStatScript();

    this._cache = new Map();
    this._cacheBytes = 0;
    this._cacheEpoch = 0;

    this._remoteActive = 0;
    this._remoteWaiters = [];

    this._server = null;
    this._port = null;
    this._origin = null;
  }

  async start() {
    if (this._server && this._port !== null) {
      return { port: this._port, origin: this._origin };
    }
    const server = http.createServer((req, res) => {
      this._handleRequest(req, res).catch((err) => {
        if (res.headersSent) {
          res.destroy();
          return;
        }
        const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
        const msg = err?.message || "Internal asset server error";
        const body = Buffer.from(msg, "utf8");
        res.writeHead(status, {
          "Content-Type": "text/plain; charset=utf-8",
          "Content-Length": body.length,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store"
        });
        res.end(req.method === "HEAD" ? undefined : body);
      });
    });

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });

    const addr = server.address();
    this._server = server;
    this._port = addr.port;
    this._origin = `http://127.0.0.1:${addr.port}`;
    return { port: this._port, origin: this._origin };
  }

  setAllowExternal(allow) {
    this._allowExternal = Boolean(allow);
  }

  clearCache() {
    this._cache.clear();
    this._cacheBytes = 0;
    this._cacheEpoch++;
  }

  async _withRemoteSlot(fn) {
    if (this._remoteActive >= this._maxRemoteConcurrency) {
      await new Promise((resolve) => this._remoteWaiters.push(resolve));
    } else {
      this._remoteActive++;
    }
    try {
      return await fn();
    } finally {
      const next = this._remoteWaiters.shift();
      if (next) {
        next();
      } else {
        this._remoteActive--;
      }
    }
  }

  _cacheGet(key) {
    const entry = this._cache.get(key);
    if (!entry) return null;
    this._cache.delete(key);
    this._cache.set(key, entry);
    return entry;
  }

  _cacheSet(key, entry, epoch) {
    if (epoch !== this._cacheEpoch) return;
    if (this._maxCacheBytes <= 0 || entry.size > this._maxCacheBytes) return;

    const existing = this._cache.get(key);
    if (existing) {
      this._cacheBytes -= existing.size;
      this._cache.delete(key);
    }

    while (this._cacheBytes + entry.size > this._maxCacheBytes && this._cache.size > 0) {
      const oldestKey = this._cache.keys().next().value;
      const oldestEntry = this._cache.get(oldestKey);
      this._cache.delete(oldestKey);
      this._cacheBytes -= oldestEntry ? oldestEntry.size : 0;
    }

    this._cache.set(key, entry);
    this._cacheBytes += entry.size;
  }

  _validateRelPath(relPath) {
    const norm = normalizeAssetPath(relPath);
    if (!norm.ok) {
      throw makeHttpError(403, `Access denied: ${norm.reason}`);
    }
    if (!norm.relPath) {
      throw makeHttpError(404, "Asset not found");
    }
    return norm.relPath;
  }

  async _resolveLocalPath(
    fsRoot,
    relPath,
    platform = process.platform,
    { caseInsensitive = platform === "win32" } = {}
  ) {
    const pathMod = platform === "win32" ? path.win32 : path.posix;
    let realRoot;
    try {
      realRoot = await fs.realpath(fsRoot);
    } catch {
      throw makeHttpError(404, "Workspace root not found");
    }

    const candidate = pathMod.resolve(fsRoot, relPath.split("/").join(pathMod.sep));
    let realTarget;
    try {
      realTarget = await fs.realpath(candidate);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        throw makeHttpError(404, "Asset not found");
      }
      if (err?.code === "ELOOP") {
        throw makeHttpError(403, "Access denied: symlink loop");
      }
      throw err;
    }

    if (!isInsideRoot(realRoot, realTarget, platform, { caseInsensitive })) {
      throw makeHttpError(403, "Access denied: path escapes workspace root");
    }

    const st = await fs.stat(realTarget);
    if (!st.isFile()) {
      throw makeHttpError(404, "Asset not found");
    }
    return { realTarget, st };
  }

  async _execShellAsset(cmd, args, expectBody) {
    return this._withRemoteSlot(async () => {
      let res;
      try {
        res = await this._hcExecImpl(cmd, args, {
          timeout: DEFAULT_EXEC_TIMEOUT_MS,
          maxBuffer: computeMaxBuffer(this._maxAssetBytes)
        });
      } catch (err) {
        throw classifyRemoteFailure({
          on: this._on,
          stderr: err?.stderr || "",
          message: err?.message || String(err)
        });
      }

      const code = res?.code ?? 0;
      if (code !== 0) {
        throw classifyRemoteFailure({
          on: this._on,
          stderr: res?.stderr || "",
          message: res?.error?.message || `Command exited with code ${code}`
        });
      }

      return parseRemoteResponse(res?.stdout || "", expectBody, this._maxAssetBytes);
    });
  }

  async readAsset(relPath) {
    const cleanRel = this._validateRelPath(relPath);
    return this._readValidatedAsset(cleanRel);
  }

  async _readValidatedAsset(cleanRel) {
    const useCache = Boolean(this._on || this._isWsl);

    if (useCache) {
      const cached = this._cacheGet(cleanRel);
      if (cached) return cached;
    }

    const epoch = this._cacheEpoch;
    const mime = inferMime(cleanRel);
    let asset;

    if (this._on) {
      const parsed = await this._execShellAsset(
        "hc",
        ["exec", "--on", this._on, "--", "sh", "-c", this._remoteReadScript, "_", this._root, cleanRel],
        true
      );
      asset = { body: parsed.body, mime, mtimeKey: parsed.mtimeKey, size: parsed.size };
    } else if (this._isWsl) {
      try {
        const uncRoot = toWslUncPath(this._wslDistro, this._root);
        const { realTarget, st } = await this._resolveLocalPath(
          uncRoot,
          cleanRel,
          "win32",
          { caseInsensitive: false }
        );
        if (st.size > this._maxAssetBytes) {
          throw makeHttpError(413, `Asset exceeds maximum size of ${this._maxAssetBytes} bytes`);
        }
        const body = await fs.readFile(realTarget);
        const mtimeKey = `${Math.trunc(st.mtimeMs)}-${body.length}`;
        asset = { body, mime, mtimeKey, size: body.length };
      } catch (err) {
        if (err?.statusCode === 403 || err?.statusCode === 413) throw err;
        const parsed = await this._execShellAsset(
          "wsl.exe",
          ["-d", this._wslDistro, "--", "sh", "-c", this._remoteReadScript, "_", this._root, cleanRel],
          true
        );
        asset = { body: parsed.body, mime, mtimeKey: parsed.mtimeKey, size: parsed.size };
      }
    } else {
      const { realTarget, st } = await this._resolveLocalPath(this._root, cleanRel);
      if (st.size > this._maxAssetBytes) {
        throw makeHttpError(413, `Asset exceeds maximum size of ${this._maxAssetBytes} bytes`);
      }
      const body = await fs.readFile(realTarget);
      const mtimeKey = `${Math.trunc(st.mtimeMs)}-${body.length}`;
      asset = { body, mime, mtimeKey, size: body.length };
    }

    if (useCache) {
      this._cacheSet(cleanRel, asset, epoch);
    }
    return asset;
  }

  async statEntry(relPath) {
    const cleanRel = this._validateRelPath(relPath);
    return this._statValidatedEntry(cleanRel);
  }

  async _statValidatedEntry(cleanRel) {

    if (this._on) {
      const parsed = await this._execShellAsset(
        "hc",
        ["exec", "--on", this._on, "--", "sh", "-c", this._remoteStatScript, "_", this._root, cleanRel],
        false
      );
      return { mtimeKey: parsed.mtimeKey, size: parsed.size };
    }

    if (this._isWsl) {
      try {
        const uncRoot = toWslUncPath(this._wslDistro, this._root);
        const { st } = await this._resolveLocalPath(
          uncRoot,
          cleanRel,
          "win32",
          { caseInsensitive: false }
        );
        return { mtimeKey: `${Math.trunc(st.mtimeMs)}-${st.size}`, size: st.size };
      } catch (err) {
        if (err?.statusCode === 403) throw err;
        const parsed = await this._execShellAsset(
          "wsl.exe",
          ["-d", this._wslDistro, "--", "sh", "-c", this._remoteStatScript, "_", this._root, cleanRel],
          false
        );
        return { mtimeKey: parsed.mtimeKey, size: parsed.size };
      }
    }

    const { st } = await this._resolveLocalPath(this._root, cleanRel);
    return { mtimeKey: `${Math.trunc(st.mtimeMs)}-${st.size}`, size: st.size };
  }

  async _handleRequest(req, res) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      throw makeHttpError(405, "Method not allowed");
    }

    const rawUrl = typeof req.url === "string" ? req.url : "/";
    const qIdx = rawUrl.indexOf("?");
    const hIdx = rawUrl.indexOf("#");
    const cut = qIdx === -1 ? hIdx : (hIdx === -1 ? qIdx : Math.min(qIdx, hIdx));
    const rawPath = cut === -1 ? rawUrl : rawUrl.slice(0, cut);
    const rawQuery = qIdx === -1 ? "" : rawUrl.slice(qIdx + 1, hIdx === -1 ? rawUrl.length : hIdx);
    const searchParams = new URLSearchParams(rawQuery);

    if (rawPath === "/_herdr/mermaid.min.js") {
      const sendUnavailable = (message, code = "MERMAID_UNAVAILABLE") => {
        const errBody = Buffer.from(JSON.stringify({ error: message, code }), "utf8");
        res.writeHead(503, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": errBody.length,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store"
        });
        res.end(req.method === "HEAD" ? undefined : errBody);
      };
      if (!this._mermaidBundleLoader) {
        sendUnavailable("Mermaid bundle loader is unavailable");
        return;
      }
      let loaded;
      try {
        loaded = await this._mermaidBundleLoader.ensureBundle();
      } catch (err) {
        sendUnavailable(String(err?.message || err), err?.code || "MERMAID_UNAVAILABLE");
        return;
      }
      const bundleBuf = loaded?.buffer;
      if (!Buffer.isBuffer(bundleBuf) || bundleBuf.length === 0) {
        sendUnavailable("Mermaid bundle is empty or invalid");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/javascript; charset=utf-8",
        "Content-Length": bundleBuf.length,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, max-age=3600"
      });
      res.end(req.method === "HEAD" ? undefined : bundleBuf);
      return;
    }

    const cleanRel = this._validateRelPath(rawPath);
    const asset = await this._readValidatedAsset(cleanRel);

    let body = asset.body;
    let contentType = asset.mime;
    const secFetchDest = String(req.headers["sec-fetch-dest"] || "").toLowerCase();
    const wantsRaw =
      searchParams.get("raw") === "1" ||
      (secFetchDest !== "" && secFetchDest !== "document" && secFetchDest !== "iframe");
    if (isSvgPath(cleanRel) && !wantsRaw) {
      const wrapped = wrapSvgDocument(
        body.toString("utf8"),
        path.posix.basename(cleanRel)
      );
      body = Buffer.from(wrapped, "utf8");
      contentType = "text/html; charset=utf-8";
    } else if (isMermaidPath(cleanRel) && !wantsRaw) {
      const wrapped = wrapStandaloneMermaidDocument(
        body.toString("utf8"),
        { title: path.posix.basename(cleanRel) }
      );
      body = Buffer.from(wrapped, "utf8");
      contentType = "text/html; charset=utf-8";
    } else if (
      isMarkdownPath(cleanRel) &&
      !wantsRaw &&
      (this._renderMarkdownDocs || searchParams.get("render") === "mermaid")
    ) {
      const wrapped = wrapMarkdownMermaidDocument(
        body.toString("utf8"),
        { title: path.posix.basename(cleanRel) }
      );
      body = Buffer.from(wrapped, "utf8");
      contentType = "text/html; charset=utf-8";
    }

    const headers = {
      "Content-Type": contentType,
      "Content-Length": body.length,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store"
    };
    const isHtmlOrSvg =
      contentType.startsWith("text/html") || contentType.startsWith("image/svg+xml");
    if (!this._allowExternal && isHtmlOrSvg) {
      headers["Content-Security-Policy"] = buildOfflineCsp(this._origin);
    }

    res.writeHead(200, headers);
    res.end(req.method === "HEAD" ? undefined : body);
  }

  async close() {
    const server = this._server;
    if (!server) return;
    this._server = null;
    this._port = null;
    this._origin = null;
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  }
}

async function pruneMediaCache(cacheDir) {
  let names;
  try {
    names = await fs.readdir(cacheDir);
  } catch {
    return;
  }
  const entries = [];
  for (const name of names) {
    if (!name.startsWith("media-") || name.endsWith(".tmp")) continue;
    try {
      const st = await fs.stat(path.join(cacheDir, name));
      if (st.isFile()) {
        entries.push({ name, bytes: st.size, lastUsed: st.mtimeMs });
      }
    } catch {
      // Ignore concurrently deleted file
    }
  }
  const toDelete = selectMediaCacheToDelete(entries, MEDIA_MAX_FILES, MEDIA_MAX_BYTES);
  for (const name of toDelete) {
    await fs.unlink(path.join(cacheDir, name)).catch(() => {});
  }
}

function buildMediaFileName({ root, on, wslDistro, relPath, mtimeKey }) {
  const hash = crypto
    .createHash("sha256")
    .update(`${on || ""}\0${wslDistro || ""}\0${root}\0${relPath}`)
    .digest("hex")
    .slice(0, 12);
  const ext = path.posix.extname(relPath).toLowerCase() || ".bin";
  const safeMtime = sanitizeFilenameToken(mtimeKey);
  return `media-${hash}-${safeMtime}${ext}`;
}

export async function fetchMediaToDisk({
  root,
  path: targetPath,
  on = null,
  wslDistro = null,
  cacheDir,
  cachePrefix = "data/my-files-preview",
  hcExecImpl = null,
  maxAssetBytes = DEFAULT_MAX_ASSET_BYTES
} = {}) {
  if (!cacheDir || typeof cacheDir !== "string") {
    throw new Error("fetchMediaToDisk requires cacheDir");
  }
  const norm = normalizeAssetPath(targetPath);
  if (!norm.ok) throw makeHttpError(403, `Access denied: ${norm.reason}`);
  if (!norm.relPath) throw makeHttpError(404, "Asset not found");

  await fs.mkdir(cacheDir, { recursive: true });

  const server = new SessionAssetServer({
    root,
    on,
    wslDistro,
    hcExecImpl,
    maxAssetBytes
  });

  const mime = inferMime(norm.relPath);
  const prefix = typeof cachePrefix === "string" ? cachePrefix.replace(/[\\/]+$/, "") : "";
  const makeRelOut = (fileName) => (prefix ? `${prefix}/${fileName}` : fileName);

  const stat = await server._statValidatedEntry(norm.relPath);
  const cachedFileName = buildMediaFileName({
    root,
    on,
    wslDistro,
    relPath: norm.relPath,
    mtimeKey: stat.mtimeKey
  });
  const cachedFullPath = path.join(cacheDir, cachedFileName);

  try {
    const existingStat = await fs.stat(cachedFullPath);
    if (existingStat.isFile() && existingStat.size === stat.size) {
      const now = new Date();
      await fs.utimes(cachedFullPath, now, now).catch(() => {});
      const existingBuf = await fs.readFile(cachedFullPath);
      const dims = parseImageDimensions(existingBuf, mime);
      await pruneMediaCache(cacheDir);
      return {
        relPath: makeRelOut(cachedFileName),
        width: dims?.width ?? null,
        height: dims?.height ?? null,
        bytes: existingStat.size,
        mime,
        mtimeKey: stat.mtimeKey
      };
    }
  } catch {
    // Cache miss; fetch below
  }

  const asset = await server._readValidatedAsset(norm.relPath);
  const fileName = buildMediaFileName({
    root,
    on,
    wslDistro,
    relPath: norm.relPath,
    mtimeKey: asset.mtimeKey
  });
  const fullPath = path.join(cacheDir, fileName);
  const tmpPath = `${fullPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;

  try {
    await fs.writeFile(tmpPath, asset.body);
    await fs.rename(tmpPath, fullPath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }

  const dims = parseImageDimensions(asset.body, asset.mime);
  await pruneMediaCache(cacheDir);
  return {
    relPath: makeRelOut(fileName),
    width: dims?.width ?? null,
    height: dims?.height ?? null,
    bytes: asset.body.length,
    mime: asset.mime,
    mtimeKey: asset.mtimeKey
  };
}
