import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export const MERMAID_VERSION = "13.0.0";
export const MERMAID_SHA256 =
  "bf855332d909c8a5ec994c173e012110dea009ff1fc5d562cd736a76d4971bc5";
export const MERMAID_URLS = Object.freeze([
  `https://cdn.jsdelivr.net/npm/mermaid@${MERMAID_VERSION}/dist/mermaid.min.js`,
  `https://unpkg.com/mermaid@${MERMAID_VERSION}/dist/mermaid.min.js`
]);

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;

function makeUnavailableError(message, cause) {
  const err = new Error(message, cause ? { cause } : undefined);
  err.code = "MERMAID_UNAVAILABLE";
  return err;
}

function computeSha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function assertHttpsUrl(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:") {
    throw new Error(`Refusing non-HTTPS URL: ${url}`);
  }
}

export function resolveMermaidBundlePath(framesDir) {
  return path.join(framesDir, "vendor", `mermaid-${MERMAID_VERSION}.min.js`);
}

export function createMermaidBundleLoader({
  framesDir,
  env = process.env,
  fetchImpl = globalThis.fetch,
  urls = MERMAID_URLS,
  sha256 = MERMAID_SHA256,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = DEFAULT_MAX_BYTES
} = {}) {
  const cachePath = resolveMermaidBundlePath(framesDir);
  const expectedSha256 = String(sha256 ?? "").trim().toLowerCase();

  let cachedBuffer = null;
  let cachedMeta = null;
  let inFlightPromise = null;

  async function loadFromEnv(overrideRaw) {
    const overridePath = path.resolve(overrideRaw);
    let stat;
    try {
      stat = await fs.stat(overridePath);
    } catch (err) {
      throw makeUnavailableError(
        `HERDR_MERMAID_JS bundle is unavailable (${overridePath}): ${err.message}`,
        err
      );
    }

    if (!stat.isFile()) {
      throw makeUnavailableError(
        `HERDR_MERMAID_JS must point to a regular file (${overridePath}).`
      );
    }
    if (stat.size <= 0) {
      throw makeUnavailableError(
        `HERDR_MERMAID_JS file is empty (${overridePath}).`
      );
    }
    if (stat.size > maxBytes) {
      throw makeUnavailableError(
        `HERDR_MERMAID_JS file exceeds ${maxBytes} bytes (${overridePath}).`
      );
    }

    if (
      cachedBuffer &&
      cachedMeta?.source === "env" &&
      cachedMeta.path === overridePath &&
      cachedMeta.mtimeMs === stat.mtimeMs &&
      cachedMeta.size === stat.size
    ) {
      return { buffer: cachedBuffer, source: "env", path: overridePath };
    }

    let buffer;
    try {
      buffer = await fs.readFile(overridePath);
    } catch (err) {
      throw makeUnavailableError(
        `HERDR_MERMAID_JS bundle could not be read (${overridePath}): ${err.message}`,
        err
      );
    }

    if (buffer.length <= 0 || buffer.length > maxBytes) {
      throw makeUnavailableError(
        `HERDR_MERMAID_JS file size ${buffer.length} is outside 1..${maxBytes} bytes (${overridePath}).`
      );
    }

    cachedBuffer = buffer;
    cachedMeta = {
      source: "env",
      path: overridePath,
      mtimeMs: stat.mtimeMs,
      size: stat.size
    };
    return { buffer, source: "env", path: overridePath };
  }

  async function loadFromCache() {
    let stat;
    try {
      stat = await fs.stat(cachePath);
    } catch {
      return null;
    }

    if (!stat.isFile()) {
      return null;
    }

    if (stat.size <= 0 || stat.size > maxBytes) {
      await fs.unlink(cachePath).catch(() => {});
      return null;
    }

    let buffer;
    try {
      buffer = await fs.readFile(cachePath);
    } catch {
      return null;
    }

    if (
      buffer.length <= 0 ||
      buffer.length > maxBytes ||
      computeSha256(buffer) !== expectedSha256
    ) {
      await fs.unlink(cachePath).catch(() => {});
      return null;
    }

    cachedBuffer = buffer;
    cachedMeta = {
      source: "cache",
      path: cachePath,
      mtimeMs: stat.mtimeMs,
      size: stat.size
    };
    return { buffer, source: "cache", path: cachePath };
  }

  async function downloadFromUrl(url) {
    assertHttpsUrl(url);
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`Timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    let reader = null;
    try {
      const res = await fetchImpl(url, {
        method: "GET",
        redirect: "follow",
        signal: controller.signal
      });
      if (!res || !res.ok) {
        await res?.body?.cancel?.().catch(() => {});
        throw new Error(`HTTP ${res?.status ?? "error"}`);
      }
      if (res.url) {
        try {
          assertHttpsUrl(res.url);
        } catch (err) {
          await res.body?.cancel?.().catch(() => {});
          throw err;
        }
      }

      const lenHeader = res.headers?.get?.("content-length");
      if (lenHeader != null) {
        const declared = Number(lenHeader);
        if (Number.isFinite(declared) && declared > maxBytes) {
          await res.body?.cancel?.().catch(() => {});
          controller.abort(new Error(`Content-Length exceeds ${maxBytes} bytes`));
          throw new Error(`Content-Length ${declared} exceeds limit ${maxBytes}`);
        }
      }

      let buffer;
      if (res.body && typeof res.body.getReader === "function") {
        reader = res.body.getReader();
        const chunks = [];
        let total = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          const chunk = Buffer.isBuffer(value)
            ? value
            : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          total += chunk.length;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            controller.abort(new Error(`Response exceeds ${maxBytes} bytes`));
            throw new Error(`Downloaded body exceeds limit ${maxBytes}`);
          }
          chunks.push(chunk);
        }
        buffer = Buffer.concat(chunks, total);
      } else {
        const ab = await res.arrayBuffer();
        if (ab.byteLength > maxBytes) {
          throw new Error(`Downloaded body exceeds limit ${maxBytes}`);
        }
        buffer = Buffer.from(ab);
      }

      if (buffer.length === 0) {
        throw new Error("Downloaded body is empty");
      }

      const digest = computeSha256(buffer);
      if (digest !== expectedSha256) {
        throw new Error(
          `SHA-256 mismatch (expected ${expectedSha256}, got ${digest})`
        );
      }

      return buffer;
    } finally {
      clearTimeout(timer);
      if (reader) {
        try {
          reader.releaseLock?.();
        } catch {
          // Ignore lock release failures after cancellation.
        }
      }
    }
  }

  async function writeAtomically(buffer) {
    const vendorDir = path.dirname(cachePath);
    await fs.mkdir(vendorDir, { recursive: true });
    const rand = crypto.randomBytes(6).toString("hex");
    const tmpPath = `${cachePath}.${process.pid}.${rand}.tmp`;
    try {
      await fs.writeFile(tmpPath, buffer);
      await fs.rename(tmpPath, cachePath);
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  async function loadFromCacheOrDownload() {
    const cached = await loadFromCache();
    if (cached) {
      return cached;
    }

    if (typeof fetchImpl !== "function") {
      throw makeUnavailableError(
        `Mermaid v${MERMAID_VERSION} bundle is unavailable offline and fetch is not available. Set HERDR_MERMAID_JS to a local mermaid.min.js file.`
      );
    }

    if (!Array.isArray(urls) || urls.length === 0) {
      throw makeUnavailableError(
        `Mermaid v${MERMAID_VERSION} bundle has no configured download URLs. Set HERDR_MERMAID_JS to a local mermaid.min.js file.`
      );
    }

    const errors = [];
    let downloaded = null;
    for (const url of urls) {
      try {
        downloaded = await downloadFromUrl(url);
        break;
      } catch (err) {
        errors.push(`${url}: ${err?.message || String(err)}`);
      }
    }

    if (!downloaded) {
      throw makeUnavailableError(
        `Mermaid v${MERMAID_VERSION} bundle could not be loaded while offline or unreachable (${errors.join("; ")}). Set HERDR_MERMAID_JS to a local mermaid.min.js file.`
      );
    }

    try {
      await writeAtomically(downloaded);
    } catch (err) {
      throw makeUnavailableError(
        `Failed to store verified Mermaid v${MERMAID_VERSION} bundle at ${cachePath}: ${err.message}. Set HERDR_MERMAID_JS to a local mermaid.min.js file.`,
        err
      );
    }

    cachedBuffer = downloaded;
    cachedMeta = {
      source: "download",
      path: cachePath,
      size: downloaded.length
    };
    return { buffer: downloaded, source: "download", path: cachePath };
  }

  async function ensureBundle() {
    const overrideRaw =
      typeof env?.HERDR_MERMAID_JS === "string" ? env.HERDR_MERMAID_JS.trim() : "";
    if (overrideRaw.length > 0) {
      return loadFromEnv(overrideRaw);
    }

    if (
      cachedBuffer &&
      cachedMeta &&
      (cachedMeta.source === "cache" || cachedMeta.source === "download") &&
      cachedMeta.path === cachePath
    ) {
      return { buffer: cachedBuffer, source: "cache", path: cachePath };
    }

    if (!inFlightPromise) {
      inFlightPromise = loadFromCacheOrDownload().finally(() => {
        inFlightPromise = null;
      });
    }
    return inFlightPromise;
  }

  function getCachedBuffer() {
    return cachedBuffer;
  }

  return {
    ensureBundle,
    getCachedBuffer
  };
}
