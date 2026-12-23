import crypto from "node:crypto";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { BrowserController, findBrowserBinary } from "./cdp-client.mjs";
import {
  SessionAssetServer,
  resolveJailRoot,
  fetchMediaToDisk
} from "./asset-store.mjs";
import {
  selectFramesToDelete,
  clampZoom,
  HTML_ZOOM_STEPS,
  normalizeAssetPath,
  isMarkdownPath,
  isMermaidPath
} from "./helpers.js";
import { createMermaidBundleLoader } from "./mermaid-bundle.mjs";

export const DAEMON_VERSION = "1.0.0";
const DEFAULT_CACHE_REL_PREFIX = "data/my-files-preview";
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const DEFAULT_BROWSER_GRACE_MS = 0;
const DEFAULT_MAX_ACTIVE_SESSIONS = 6;
const DEFAULT_NEXT_FRAME_TIMEOUT_MS = 20_000;
const MAX_NEXT_FRAME_TIMEOUT_MS = 60_000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const SESSION_FRAME_FILE_RE = /^s\d+-f\d+\./i;

function makeHttpError(statusCode, message, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function writeJson(res, status, obj) {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store"
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw makeHttpError(413, "Request body too large");
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    throw makeHttpError(400, "Invalid JSON body");
  }
}

function verifyBearer(req, expectedToken) {
  const header = req.headers?.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const provided = Buffer.from(header.slice(7), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(provided, expected);
}

async function writeLockfileAtomic(lockfilePath, lockInfo) {
  const dir = path.dirname(lockfilePath);
  if (dir) await fsp.mkdir(dir, { recursive: true });
  const tmp = `${lockfilePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
  await fsp.writeFile(tmp, JSON.stringify(lockInfo, null, 2), { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    await fsp.chmod(tmp, 0o600).catch(() => {});
  }
  await fsp.rename(tmp, lockfilePath);
}

async function removeLockfileIfOwned(lockfilePath, lockInfo) {
  try {
    const raw = await fsp.readFile(lockfilePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed?.pid === lockInfo.pid && parsed?.token === lockInfo.token) {
      await fsp.unlink(lockfilePath).catch(() => {});
    }
  } catch {
    // Already missing or unreadable
  }
}

function encodeRelPath(relPath) {
  return String(relPath || "")
    .split("/")
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

function buildSessionUrl(origin, relPath) {
  const cleanOrigin = String(origin || "").replace(/\/+$/, "");
  const encoded = encodeRelPath(relPath);
  return encoded ? `${cleanOrigin}/${encoded}` : `${cleanOrigin}/`;
}

function makeCacheRelPath(prefix, fileName) {
  return prefix ? `${prefix}/${fileName}` : fileName;
}

function normalizeFrameExt(frameEvent) {
  const rawExt = typeof frameEvent?.ext === "string"
    ? frameEvent.ext.trim().toLowerCase().replace(/^\./, "")
    : "";
  if (rawExt === "jpeg" || rawExt === "jpg") return "jpg";
  if (rawExt === "png") return "png";
  const fp = typeof frameEvent?.framePath === "string" ? frameEvent.framePath : "";
  const fileExt = path.posix.extname(fp).toLowerCase().replace(/^\./, "");
  if (fileExt === "jpeg" || fileExt === "jpg") return "jpg";
  if (fileExt === "png") return "png";
  return frameEvent?.quality === "fast" ? "jpg" : "png";
}

function resolveEntryWithinJail({ root, relPath, jailRoot, isPosix }) {
  const pathMod = isPosix ? path.posix : path.win32;
  const normalizedTarget = normalizeAssetPath(relPath);
  if (!normalizedTarget.ok) {
    throw makeHttpError(403, `Access denied: ${normalizedTarget.reason}`);
  }
  if (!normalizedTarget.relPath) {
    throw makeHttpError(400, "Missing file path");
  }

  let effectiveJail = jailRoot || root;
  let prefix = "";
  if (effectiveJail && effectiveJail !== root) {
    const rel = pathMod.relative(effectiveJail, root);
    if (rel && (rel === ".." || rel.startsWith(".." + pathMod.sep) || rel.startsWith("../") || pathMod.isAbsolute(rel))) {
      effectiveJail = root;
    } else if (rel) {
      prefix = rel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    }
  }

  const combined = prefix ? `${prefix}/${normalizedTarget.relPath}` : normalizedTarget.relPath;
  const normCombined = normalizeAssetPath(combined);
  if (!normCombined.ok) {
    throw makeHttpError(403, `Access denied: ${normCombined.reason}`);
  }
  return {
    jailRoot: effectiveJail,
    entryRelPath: normCombined.relPath
  };
}

function syncHistoryPush(session, relPath) {
  if (!relPath) return;
  if (session.historyIndex >= 0 && session.history[session.historyIndex] === relPath) {
    session.currentPath = relPath;
    session.canGoBack = session.historyIndex > 0;
    session.canGoForward = session.historyIndex < session.history.length - 1;
    return;
  }
  const base = session.historyIndex >= 0 ? session.history.slice(0, session.historyIndex + 1) : [];
  base.push(relPath);
  session.history = base;
  session.historyIndex = base.length - 1;
  session.currentPath = relPath;
  session.canGoBack = session.historyIndex > 0;
  session.canGoForward = false;
}

function refreshHistoryFlags(session) {
  session.canGoBack = session.historyIndex > 0;
  session.canGoForward = session.historyIndex >= 0 && session.historyIndex < session.history.length - 1;
}

async function unlinkSessionFrames(framesDir, sessionId) {
  if (!framesDir) return;
  let names;
  try {
    names = await fsp.readdir(framesDir);
  } catch {
    return;
  }
  const prefix = `${sessionId}-f`;
  await Promise.all(
    names
      .filter((name) => name.startsWith(prefix))
      .map((name) => fsp.unlink(path.join(framesDir, name)).catch(() => {}))
  );
}

async function cleanupAllTempFrames(framesDir) {
  if (!framesDir) return;
  let names;
  try {
    names = await fsp.readdir(framesDir);
  } catch {
    return;
  }
  await Promise.all(
    names
      .filter((name) => SESSION_FRAME_FILE_RE.test(name) || name.endsWith(".tmp"))
      .map((name) => fsp.unlink(path.join(framesDir, name)).catch(() => {}))
  );
}

export async function startPreviewDaemon({
  lockfilePath,
  framesDir,
  cacheRelPrefix = DEFAULT_CACHE_REL_PREFIX,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  browserGraceMs = DEFAULT_BROWSER_GRACE_MS,
  maxActiveSessions = DEFAULT_MAX_ACTIVE_SESSIONS,
  frameKeepCount = 16,
  browserController: customBrowserController,
  mermaidBundleLoader: customMermaidBundleLoader = null,
  hcExecImpl = null,
  env = process.env,
  platform = process.platform,
  existsFn,
  onClosed
} = {}) {
  if (!lockfilePath) {
    throw new Error("lockfilePath is required");
  }
  const resolvedFramesDir = framesDir || path.join(path.dirname(lockfilePath), "my-files-preview");
  const normalizedPrefix = typeof cacheRelPrefix === "string"
    ? cacheRelPrefix.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
    : "";
  const effectiveMaxSessions = Math.max(1, Math.floor(Number(maxActiveSessions) || DEFAULT_MAX_ACTIVE_SESSIONS));

  const mermaidBundleLoader = customMermaidBundleLoader ?? createMermaidBundleLoader({
    framesDir: resolvedFramesDir,
    env
  });

  const browserController = customBrowserController || new BrowserController({
    frameDir: null,
    env,
    platform,
    ...(existsFn ? { existsFn } : {})
  });

  const token = crypto.randomBytes(32).toString("hex");
  const startedAt = Date.now();
  let lastControlActivityAt = startedAt;
  let sessionSeq = 0;
  let createdOrderSeq = 0;
  let closed = false;
  let closingPromise = null;
  let watchdog = null;
  let lifecycleChain = Promise.resolve();
  const sessions = new Map();

  const withLifecycleLock = (fn) => {
    const run = lifecycleChain.then(fn, fn);
    lifecycleChain = run.catch(() => {});
    return run;
  };

  const enqueueSessionInput = (session, fn) => {
    const run = session.inputChain.then(fn, fn);
    session.inputChain = run.catch(() => {});
    return run;
  };

  const countActiveSessions = () => {
    let count = 0;
    for (const s of sessions.values()) {
      if (!s.hibernated && s.pageSession) count++;
    }
    return count;
  };

  const wakeWaiters = (session) => {
    if (!session.waiters || session.waiters.size === 0) return;
    const waiters = [...session.waiters];
    session.waiters.clear();
    for (const notify of waiters) {
      notify();
    }
  };

  const buildFramePayload = (session, changed, extras = {}) => {
    const payload = {
      changed,
      seq: session.seq,
      framePath: session.framePath,
      width: session.width,
      height: session.height,
      quality: session.quality,
      cursor: session.cursor,
      currentPath: session.currentPath,
      title: session.title,
      blockedExternal: session.blockedExternal,
      canGoBack: session.canGoBack,
      canGoForward: session.canGoForward
    };
    if (session.hibernated) {
      payload.hibernated = true;
    }
    if (extras.externalClickUrl) {
      payload.externalClickUrl = extras.externalClickUrl;
    }
    if (extras.markdownPath) {
      payload.markdownPath = extras.markdownPath;
    }
    return payload;
  };

  const syncBlockedSummary = (session) => {
    if (session.pageSession && typeof session.pageSession.getBlockedSummary === "function") {
      const summary = session.pageSession.getBlockedSummary();
      session.blockedExternal = Number(summary?.count) || 0;
      session.blockedOrigins = Array.isArray(summary?.origins) ? [...summary.origins] : [];
    }
  };

  const refreshEntryStat = async (session) => {
    try {
      const st = await session.assetServer.statEntry(session.currentPath);
      session.lastStatMtimeKey = st.mtimeKey;
      session.lastStatSize = st.size;
    } catch {
      session.lastStatMtimeKey = null;
      session.lastStatSize = null;
    }
  };

  const enqueueFrameWrite = (session, frameEvent, expectedPageGen) => {
    const job = async () => {
      if (session.closed || closed || session.pageGen !== expectedPageGen) return;

      const ext = normalizeFrameExt(frameEvent);
      const nextSeq = session.seq + 1;
      const fileName = `${session.sessionId}-f${nextSeq}.${ext}`;
      const fullPath = path.join(resolvedFramesDir, fileName);

      const rawData = frameEvent?.data;
      const hasData = rawData instanceof Uint8Array || Buffer.isBuffer(rawData);
      let wroteTarget = false;

      if (hasData && rawData.length > 0) {
        await fsp.mkdir(resolvedFramesDir, { recursive: true });
        if (session.closed || closed || session.pageGen !== expectedPageGen) return;
        const tmpPath = `${fullPath}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
        try {
          await fsp.writeFile(tmpPath, rawData);
          if (session.closed || closed || session.pageGen !== expectedPageGen) {
            await fsp.unlink(tmpPath).catch(() => {});
            return;
          }
          await fsp.rename(tmpPath, fullPath);
          wroteTarget = true;
        } catch (err) {
          await fsp.unlink(tmpPath).catch(() => {});
          throw err;
        }
        if (
          typeof frameEvent?.fullPath === "string" &&
          frameEvent.fullPath &&
          path.resolve(frameEvent.fullPath) !== path.resolve(fullPath)
        ) {
          await fsp.unlink(frameEvent.fullPath).catch(() => {});
        }
      } else if (
        typeof frameEvent?.fullPath === "string" &&
        frameEvent.fullPath &&
        path.resolve(frameEvent.fullPath) !== path.resolve(fullPath)
      ) {
        await fsp.mkdir(resolvedFramesDir, { recursive: true });
        try {
          await fsp.rename(frameEvent.fullPath, fullPath);
          wroteTarget = true;
        } catch {
          wroteTarget = false;
        }
      }

      if (!wroteTarget || session.closed || closed || session.pageGen !== expectedPageGen) {
        if (wroteTarget) {
          await fsp.unlink(fullPath).catch(() => {});
        }
        return;
      }

      try {
        const names = await fsp.readdir(resolvedFramesDir);
        const sessionFrames = names.filter(
          (name) => name.startsWith(`${session.sessionId}-f`) && !name.endsWith(".tmp")
        );
        const toDelete = selectFramesToDelete(sessionFrames, frameKeepCount);
        await Promise.all(
          toDelete.map((name) => fsp.unlink(path.join(resolvedFramesDir, name)).catch(() => {}))
        );
      } catch {
        // framesDir may not exist if removed concurrently
      }

      if (session.closed || closed || session.pageGen !== expectedPageGen) {
        await fsp.unlink(fullPath).catch(() => {});
        return;
      }

      session.seq = nextSeq;
      session.framePath = makeCacheRelPath(normalizedPrefix, fileName);
      if (Number.isFinite(frameEvent?.width) && frameEvent.width > 0) {
        session.width = Math.round(frameEvent.width);
      }
      if (Number.isFinite(frameEvent?.height) && frameEvent.height > 0) {
        session.height = Math.round(frameEvent.height);
      }
      session.quality = frameEvent?.quality === "fast" ? "fast" : "lossless";

      syncBlockedSummary(session);
      wakeWaiters(session);
    };

    const nextChain = session.frameWriteChain.then(job, job);
    session.frameWriteChain = nextChain.catch(() => {});
    return nextChain;
  };

  const applyMetaUpdate = (session, meta, expectedPageGen) => {
    if (session.closed || closed || session.pageGen !== expectedPageGen || !meta) return;
    let changed = false;
    if (typeof meta.title === "string" && meta.title !== session.title) {
      session.title = meta.title;
      changed = true;
    }
    if (
      !session.suppressMetaHistoryPush &&
      typeof meta.currentPath === "string" &&
      meta.currentPath &&
      meta.currentPath !== session.currentPath
    ) {
      syncHistoryPush(session, meta.currentPath);
      changed = true;
    }
    refreshHistoryFlags(session);
    if (changed) {
      session.metaDirty = true;
      wakeWaiters(session);
    }
  };

  const pickHibernationVictim = (excludeSessionId) => {
    const candidates = [];
    for (const s of sessions.values()) {
      if (s.sessionId === excludeSessionId) continue;
      if (s.hibernated || !s.pageSession || s.closed) continue;
      candidates.push(s);
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
      if (a.paused !== b.paused) return a.paused ? -1 : 1;
      if (a.lastUsedAt !== b.lastUsedAt) return a.lastUsedAt - b.lastUsedAt;
      return a.createdOrder - b.createdOrder;
    });
    return candidates[0];
  };

  const hibernateSession = async (session) => {
    if (!session || session.hibernated || session.closed) return;
    session.pageGen += 1;
    session.hibernated = true;
    session.paused = true;
    const page = session.pageSession;
    session.pageSession = null;
    wakeWaiters(session);
    if (page) {
      await page.close().catch(() => {});
    }
  };

  const ensureCapacityFor = async (excludeSessionId) => {
    while (countActiveSessions() >= effectiveMaxSessions) {
      const victim = pickHibernationVictim(excludeSessionId);
      if (!victim) break;
      await hibernateSession(victim);
    }
  };

  const attachPageAndNavigate = async (session, targetRelPath) => {
    if (session.closed || closed) {
      throw makeHttpError(503, "Preview daemon is shutting down", "SHUTTING_DOWN");
    }
    const pageGen = ++session.pageGen;
    const page = await browserController.createPageSession({
      sessionId: session.sessionId,
      sessionOrigin: session.origin,
      width: session.width,
      height: session.height,
      dpr: session.dpr,
      allowExternal: session.allowExternal,
      renderMarkdownDocs: session.renderMarkdownDocs,
      colorScheme: session.colorScheme,
      zoomPercent: session.zoomPercent,
      onFrame: (frameEvent) => {
        enqueueFrameWrite(session, frameEvent, pageGen);
      },
      onMeta: (meta) => {
        applyMetaUpdate(session, meta, pageGen);
      },
      onExternalClick: (url) => {
        if (session.closed || closed || session.pageGen !== pageGen) return;
        if (typeof url === "string" && url) {
          session.pendingExternalClicks.push(url);
          wakeWaiters(session);
        }
      },
      onMarkdownLink: (relPath) => {
        if (session.closed || closed || session.pageGen !== pageGen) return;
        if (typeof relPath === "string" && relPath) {
          session.pendingMarkdownLinks.push(relPath);
          wakeWaiters(session);
        }
      }
    });

    if (session.closed || closed || session.pageGen !== pageGen) {
      await page.close().catch(() => {});
      return null;
    }

    // Track pageSession so closeSessionInternal can tear it down, while keeping
    // hibernated=true until navigate completes so failures roll back cleanly.
    session.pageSession = page;
    session.cursor = "default";

    const url = buildSessionUrl(session.origin, targetRelPath);
    session.suppressMetaHistoryPush = true;
    let meta;
    try {
      meta = await page.navigate(url);
      await session.frameWriteChain;
    } catch (err) {
      if (session.pageGen === pageGen) {
        session.pageSession = null;
        session.hibernated = true;
        session.paused = true;
      }
      await page.close().catch(() => {});
      throw err;
    } finally {
      session.suppressMetaHistoryPush = false;
    }

    if (session.closed || closed || session.pageGen !== pageGen) {
      if (session.pageGen === pageGen) {
        session.pageSession = null;
        session.hibernated = true;
        session.paused = true;
      }
      await page.close().catch(() => {});
      return null;
    }

    session.hibernated = false;
    session.paused = false;
    session.lastUsedAt = Date.now();
    if (typeof meta?.title === "string") {
      session.title = meta.title;
    }
    if (typeof meta?.currentPath === "string" && meta.currentPath) {
      session.currentPath = meta.currentPath;
    }
    refreshHistoryFlags(session);
    syncBlockedSummary(session);
    await refreshEntryStat(session);
    session.metaDirty = false;
    return page;
  };

  const reviveSessionIfNeeded = async (session, targetRelPath) => {
    if (!session.hibernated && session.pageSession) return false;
    await ensureCapacityFor(session.sessionId);
    await attachPageAndNavigate(session, targetRelPath ?? session.currentPath);
    return true;
  };

  const closeSessionInternal = async (session) => {
    if (!session || session.closed) return;
    session.closed = true;
    session.pageGen += 1;
    sessions.delete(session.sessionId);
    wakeWaiters(session);
    const page = session.pageSession;
    session.pageSession = null;
    if (page) {
      await page.close().catch(() => {});
    }
    await session.frameWriteChain.catch(() => {});
    await session.assetServer.close().catch(() => {});
    await unlinkSessionFrames(resolvedFramesDir, session.sessionId);
  };

  const getSessionOrThrow = (sessionId) => {
    const session = sessions.get(sessionId);
    if (!session || session.closed) {
      throw makeHttpError(404, `Session not found: ${sessionId}`);
    }
    return session;
  };

  const handleOpenSession = async (body) => {
    if (closed) {
      throw makeHttpError(503, "Preview daemon is shutting down", "SHUTTING_DOWN");
    }
    const root = typeof body.root === "string" ? body.root : "";
    const reqPath = typeof body.path === "string" ? body.path : "";
    if (!root) throw makeHttpError(400, "Missing root");
    if (!reqPath) throw makeHttpError(400, "Missing path");

    const on = typeof body.on === "string" && body.on ? body.on : null;
    const wslDistro = !on && typeof body.wslDistro === "string" && body.wslDistro ? body.wslDistro : null;
    const isPosix = Boolean(on) || Boolean(wslDistro && root.startsWith("/")) || platform !== "win32";

    // Validate requested path before probing git root so traversal fails fast with 403.
    const normReqPath = normalizeAssetPath(reqPath);
    if (!normReqPath.ok) {
      throw makeHttpError(403, `Access denied: ${normReqPath.reason}`);
    }
    if (!normReqPath.relPath) {
      throw makeHttpError(400, "Missing path");
    }

    const rawJailRoot = await resolveJailRoot({
      root,
      on,
      wslDistro,
      ...(hcExecImpl ? { execImpl: hcExecImpl } : {})
    });
    if (closed) {
      throw makeHttpError(503, "Preview daemon is shutting down", "SHUTTING_DOWN");
    }
    const { jailRoot, entryRelPath } = resolveEntryWithinJail({
      root,
      relPath: normReqPath.relPath,
      jailRoot: rawJailRoot,
      isPosix
    });

    const width = Math.max(1, Math.round(Number(body.width) || 800));
    const height = Math.max(1, Math.round(Number(body.height) || 600));
    const dpr = Math.min(2, Math.max(1, Number(body.dpr) || 1));
    const allowExternal = Boolean(body.allowExternal);
    const colorScheme = body.colorScheme === "dark" ? "dark" : "light";
    const zoomPercent = clampZoom(body.zoomPercent ?? 100, HTML_ZOOM_STEPS);
    const renderMarkdownDocs = Boolean(body.renderMarkdownDocs || isMarkdownPath(entryRelPath));

    if (isMermaidPath(entryRelPath) || isMarkdownPath(entryRelPath)) {
      try {
        await mermaidBundleLoader.ensureBundle();
      } catch (err) {
        if (err?.code === "MERMAID_UNAVAILABLE") {
          throw makeHttpError(503, err.message, "MERMAID_UNAVAILABLE");
        }
        throw err;
      }
      if (closed) {
        throw makeHttpError(503, "Preview daemon is shutting down", "SHUTTING_DOWN");
      }
    }

    const assetServer = new SessionAssetServer({
      root: jailRoot,
      on,
      wslDistro,
      allowExternal,
      mermaidBundleLoader,
      renderMarkdownDocs,
      ...(hcExecImpl ? { hcExecImpl } : {})
    });
    const { origin } = await assetServer.start();
    if (closed) {
      await assetServer.close().catch(() => {});
      throw makeHttpError(503, "Preview daemon is shutting down", "SHUTTING_DOWN");
    }

    return withLifecycleLock(async () => {
      if (closed) {
        await assetServer.close().catch(() => {});
        throw makeHttpError(503, "Preview daemon is shutting down", "SHUTTING_DOWN");
      }
      await ensureCapacityFor(null);
      if (closed) {
        await assetServer.close().catch(() => {});
        throw makeHttpError(503, "Preview daemon is shutting down", "SHUTTING_DOWN");
      }
      const sessionId = `s${++sessionSeq}`;
      const session = {
        sessionId,
        createdOrder: ++createdOrderSeq,
        root,
        jailRoot,
        on,
        wslDistro,
        isPosix,
        origin,
        previewUrl: buildSessionUrl(origin, entryRelPath),
        assetServer,
        pageSession: null,
        pageGen: 0,
        hibernated: true,
        paused: true,
        closed: false,
        width,
        height,
        dpr,
        allowExternal,
        renderMarkdownDocs,
        colorScheme,
        zoomPercent,
        currentPath: entryRelPath,
        history: [entryRelPath],
        historyIndex: 0,
        canGoBack: false,
        canGoForward: false,
        title: "",
        cursor: "default",
        seq: 0,
        framePath: null,
        quality: "lossless",
        blockedExternal: 0,
        blockedOrigins: [],
        lastUsedAt: Date.now(),
        externalBrowserUntil: 0,
        lastStatMtimeKey: null,
        lastStatSize: null,
        pendingExternalClicks: [],
        pendingMarkdownLinks: [],
        metaDirty: false,
        suppressMetaHistoryPush: false,
        waiters: new Set(),
        frameWriteChain: Promise.resolve(),
        inputChain: Promise.resolve()
      };

      assetServer._server?.on("request", () => {
        if (!session.closed) {
          session.lastUsedAt = Date.now();
          if (browserGraceMs > 0 && session.externalBrowserUntil > 0) {
            session.externalBrowserUntil = Date.now() + browserGraceMs;
          }
        }
      });

      sessions.set(sessionId, session);
      try {
        const attached = await attachPageAndNavigate(session, entryRelPath);
        if (!attached) {
          throw makeHttpError(503, "Preview daemon is shutting down", "SHUTTING_DOWN");
        }
      } catch (err) {
        await closeSessionInternal(session);
        if (/no local chromium-based browser/i.test(String(err?.message || ""))) {
          throw makeHttpError(503, err.message, "NO_BROWSER");
        }
        throw err;
      }

      return {
        sessionId: session.sessionId,
        previewUrl: session.previewUrl,
        framePath: session.framePath,
        seq: session.seq,
        width: session.width,
        height: session.height,
        title: session.title,
        currentPath: session.currentPath,
        blockedExternal: session.blockedExternal,
        cursor: session.cursor,
        colorScheme: session.colorScheme,
        zoomPercent: session.zoomPercent,
        canGoBack: session.canGoBack,
        canGoForward: session.canGoForward
      };
    });
  };

  const handleNextFrame = async (session, urlObj, res) => {
    const afterRaw = Number(urlObj.searchParams.get("after") ?? 0);
    const after = Number.isFinite(afterRaw) ? afterRaw : 0;
    const timeoutRaw = Number(urlObj.searchParams.get("timeout") ?? DEFAULT_NEXT_FRAME_TIMEOUT_MS);
    const timeoutMs = Number.isFinite(timeoutRaw)
      ? Math.min(MAX_NEXT_FRAME_TIMEOUT_MS, Math.max(0, timeoutRaw))
      : DEFAULT_NEXT_FRAME_TIMEOUT_MS;

    const drainExtras = () => {
      if (session.hibernated) {
        return { externalClickUrl: undefined, markdownPath: undefined, hadMeta: false };
      }
      const externalClickUrl = session.pendingExternalClicks.shift();
      const markdownPath = session.pendingMarkdownLinks.shift();
      const hadMeta = session.metaDirty;
      session.metaDirty = false;
      return { externalClickUrl, markdownPath, hadMeta };
    };

    const hasPendingEvent = () =>
      session.seq > after ||
      session.pendingExternalClicks.length > 0 ||
      session.pendingMarkdownLinks.length > 0 ||
      session.metaDirty;

    if (session.hibernated || session.closed) {
      return buildFramePayload(session, false);
    }

    if (hasPendingEvent() || timeoutMs === 0) {
      const { externalClickUrl, markdownPath, hadMeta } = drainExtras();
      const changed = !session.hibernated && (session.seq > after || hadMeta || Boolean(externalClickUrl) || Boolean(markdownPath));
      return buildFramePayload(session, changed, { externalClickUrl, markdownPath });
    }

    const deadline = Date.now() + timeoutMs;
    let clientDisconnected = Boolean(res.destroyed || res.writableEnded);
    const onResClose = () => {
      if (!res.writableEnded) {
        clientDisconnected = true;
      }
    };
    res.once("close", onResClose);
    try {
      while (!session.hibernated && !session.closed && !clientDisconnected && !hasPendingEvent()) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise((resolve) => {
          let done = false;
          let timer = null;
          const finish = () => {
            if (done) return;
            done = true;
            if (timer) clearTimeout(timer);
            session.waiters.delete(finish);
            res.removeListener("close", onWaitClose);
            resolve();
          };
          const onWaitClose = () => {
            if (!res.writableEnded) {
              clientDisconnected = true;
            }
            finish();
          };
          session.waiters.add(finish);
          res.once("close", onWaitClose);
          timer = setTimeout(finish, remaining);
          timer.unref?.();
        });
      }
    } finally {
      res.removeListener("close", onResClose);
    }

    if (session.hibernated || session.closed || clientDisconnected) {
      return buildFramePayload(session, false);
    }
    const { externalClickUrl, markdownPath, hadMeta } = drainExtras();
    const changed = session.seq > after || hadMeta || Boolean(externalClickUrl) || Boolean(markdownPath);
    return buildFramePayload(session, changed, { externalClickUrl, markdownPath });
  };

  const server = http.createServer(async (req, res) => {
    if (!verifyBearer(req, token)) {
      writeJson(res, 401, { error: "Unauthorized" });
      return;
    }

    const urlObj = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = urlObj.pathname;
    const method = req.method || "GET";

    try {
      if (method === "GET" && pathname === "/health") {
        const browserPath = findBrowserBinary(env, platform, existsFn);
        writeJson(res, 200, {
          ok: true,
          version: DAEMON_VERSION,
          pid: process.pid,
          browserPath,
          browserAvailable: Boolean(browserPath),
          activeSessions: countActiveSessions(),
          uptimeMs: Date.now() - startedAt
        });
        return;
      }

      if (method === "POST" && pathname === "/session/open") {
        lastControlActivityAt = Date.now();
        const body = await readJsonBody(req);
        const result = await handleOpenSession(body);
        writeJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/media/fetch") {
        lastControlActivityAt = Date.now();
        const body = await readJsonBody(req);
        const result = await fetchMediaToDisk({
          root: body.root,
          path: body.path,
          on: body.on || null,
          wslDistro: body.wslDistro || null,
          cacheDir: resolvedFramesDir,
          cachePrefix: normalizedPrefix,
          hcExecImpl
        });
        writeJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/shutdown") {
        lastControlActivityAt = Date.now();
        await readJsonBody(req);
        writeJson(res, 200, { ok: true });
        setImmediate(() => {
          close().catch(() => {});
        });
        return;
      }

      const match = /^\/session\/([^/]+)\/([a-z-]+)$/.exec(pathname);
      if (match) {
        let sessionId;
        try {
          sessionId = decodeURIComponent(match[1]);
        } catch {
          throw makeHttpError(400, "Invalid session id");
        }
        const action = match[2];

        if (method === "POST" && action === "close") {
          lastControlActivityAt = Date.now();
          await readJsonBody(req);
          await withLifecycleLock(async () => {
            const session = sessions.get(sessionId);
            if (session) {
              await closeSessionInternal(session);
            }
          });
          writeJson(res, 200, { ok: true });
          return;
        }

        const KNOWN_POST_ACTIONS = new Set([
          "resize",
          "mouse",
          "wheel",
          "key",
          "copy",
          "zoom",
          "theme",
          "policy",
          "navigate",
          "reload",
          "pause",
          "resume",
          "stat",
          "mark-external-browser"
        ]);

        if (method === "GET" && action === "next-frame") {
          const session = getSessionOrThrow(sessionId);
          const payload = await handleNextFrame(session, urlObj, res);
          if (!res.destroyed) {
            writeJson(res, 200, payload);
          }
          return;
        }

        if (method !== "POST" || !KNOWN_POST_ACTIONS.has(action)) {
          writeJson(res, 404, { error: `Unknown route: ${method} ${pathname}` });
          return;
        }

        const session = getSessionOrThrow(sessionId);
        lastControlActivityAt = Date.now();
        if (action !== "pause") {
          session.lastUsedAt = Date.now();
        }
        const body = await readJsonBody(req);

        if (method === "POST" && action === "resize") {
          if (Number.isFinite(body.width) && body.width > 0) {
            session.width = Math.max(1, Math.round(body.width));
          }
          if (Number.isFinite(body.height) && body.height > 0) {
            session.height = Math.max(1, Math.round(body.height));
          }
          if (Number.isFinite(body.dpr) && body.dpr > 0) {
            session.dpr = Math.min(2, Math.max(1, body.dpr));
          }
          if (!session.hibernated && session.pageSession) {
            await session.pageSession.resize({
              width: session.width,
              height: session.height,
              dpr: session.dpr
            });
            await session.frameWriteChain;
          }
          writeJson(res, 200, {
            ok: true,
            seq: session.seq,
            framePath: session.framePath,
            width: session.width,
            height: session.height
          });
          return;
        }

        if (method === "POST" && action === "mouse") {
          const result = await enqueueSessionInput(session, async () => {
            if (session.closed) throw makeHttpError(404, `Session not found: ${sessionId}`);
            if (session.hibernated) {
              await withLifecycleLock(() => reviveSessionIfNeeded(session, session.currentPath));
            }
            if (session.pageSession) {
              const resMouse = await session.pageSession.dispatchMouse(body);
              if (resMouse?.cursor) session.cursor = resMouse.cursor;
            }
            return { ok: true, cursor: session.cursor };
          });
          writeJson(res, 200, result);
          return;
        }

        if (method === "POST" && action === "wheel") {
          await enqueueSessionInput(session, async () => {
            if (session.closed) throw makeHttpError(404, `Session not found: ${sessionId}`);
            if (session.hibernated) {
              await withLifecycleLock(() => reviveSessionIfNeeded(session, session.currentPath));
            }
            if (session.pageSession) {
              await session.pageSession.dispatchWheel(body);
            }
          });
          writeJson(res, 200, { ok: true });
          return;
        }

        if (method === "POST" && action === "key") {
          let consumed = false;
          await enqueueSessionInput(session, async () => {
            if (session.closed) throw makeHttpError(404, `Session not found: ${sessionId}`);
            if (session.hibernated && body?.type === "down" && body?.key === "Escape") {
              consumed = false;
              return;
            }
            if (session.hibernated) {
              await withLifecycleLock(() => reviveSessionIfNeeded(session, session.currentPath));
            }
            if (session.pageSession) {
              const resKey = await session.pageSession.dispatchKey(body);
              consumed = Boolean(resKey?.consumed);
            }
          });
          writeJson(res, 200, { ok: true, consumed });
          return;
        }

        if (method === "POST" && action === "copy") {
          if (session.hibernated || !session.pageSession) {
            writeJson(res, 200, { ok: true, text: "" });
            return;
          }
          const text = await session.pageSession.copySelection();
          writeJson(res, 200, { ok: true, text: typeof text === "string" ? text : "" });
          return;
        }

        if (method === "POST" && action === "zoom") {
          session.zoomPercent = clampZoom(body.zoomPercent, HTML_ZOOM_STEPS);
          if (!session.hibernated && session.pageSession) {
            await session.pageSession.setZoom(session.zoomPercent);
            await session.frameWriteChain;
          }
          writeJson(res, 200, {
            ok: true,
            zoomPercent: session.zoomPercent,
            seq: session.seq,
            framePath: session.framePath
          });
          return;
        }

        if (method === "POST" && action === "theme") {
          session.colorScheme = body.colorScheme === "dark" ? "dark" : "light";
          if (!session.hibernated && session.pageSession) {
            await session.pageSession.setColorScheme(session.colorScheme);
            await session.frameWriteChain;
          }
          writeJson(res, 200, {
            ok: true,
            colorScheme: session.colorScheme,
            seq: session.seq,
            framePath: session.framePath
          });
          return;
        }

        if (method === "POST" && action === "policy") {
          session.allowExternal = Boolean(body.allowExternal);
          session.assetServer.setAllowExternal(session.allowExternal);
          if (session.pageSession) {
            session.pageSession.setPolicy(session.allowExternal);
          }
          syncBlockedSummary(session);
          writeJson(res, 200, {
            ok: true,
            allowExternal: session.allowExternal,
            blockedExternal: session.blockedExternal
          });
          return;
        }

        if (method === "POST" && action === "navigate") {
          const navAction = body.action;
          if (navAction === "path") {
            const norm = normalizeAssetPath(body.path);
            if (!norm.ok) throw makeHttpError(403, `Access denied: ${norm.reason}`);
            if (!norm.relPath) throw makeHttpError(400, "Missing navigation path");
            if (isMarkdownPath(norm.relPath) && !session.renderMarkdownDocs) {
              writeJson(res, 200, {
                ok: true,
                seq: session.seq,
                framePath: session.framePath,
                currentPath: session.currentPath,
                title: session.title,
                canGoBack: session.canGoBack,
                canGoForward: session.canGoForward,
                markdownPath: norm.relPath
              });
              return;
            }
            await withLifecycleLock(async () => {
              syncHistoryPush(session, norm.relPath);
              const revived = await reviveSessionIfNeeded(session, norm.relPath);
              if (!revived && session.pageSession) {
                session.suppressMetaHistoryPush = true;
                let meta;
                try {
                  meta = await session.pageSession.navigate(buildSessionUrl(session.origin, norm.relPath));
                  await session.frameWriteChain;
                } finally {
                  session.suppressMetaHistoryPush = false;
                }
                if (typeof meta?.title === "string") session.title = meta.title;
                if (typeof meta?.currentPath === "string" && meta.currentPath) {
                  session.currentPath = meta.currentPath;
                }
                refreshHistoryFlags(session);
                syncBlockedSummary(session);
                await refreshEntryStat(session);
                session.metaDirty = false;
              }
            });
          } else if (navAction === "back" || navAction === "forward") {
            await withLifecycleLock(async () => {
              const delta = navAction === "back" ? -1 : 1;
              const nextIdx = session.historyIndex + delta;
              if (nextIdx < 0 || nextIdx >= session.history.length) {
                refreshHistoryFlags(session);
                return;
              }
              session.historyIndex = nextIdx;
              const targetRel = session.history[nextIdx];
              session.currentPath = targetRel;
              refreshHistoryFlags(session);

              const revived = await reviveSessionIfNeeded(session, targetRel);
              if (!revived && session.pageSession) {
                session.suppressMetaHistoryPush = true;
                try {
                  const meta = await session.pageSession.historyMove(navAction);
                  await session.frameWriteChain;
                  if (typeof meta?.title === "string") session.title = meta.title;
                  if (meta?.currentPath !== targetRel) {
                    // CDP history can be shorter than retained history right after a previous hibernation.
                    const navMeta = await session.pageSession.navigate(buildSessionUrl(session.origin, targetRel));
                    await session.frameWriteChain;
                    if (typeof navMeta?.title === "string") session.title = navMeta.title;
                  }
                } finally {
                  session.suppressMetaHistoryPush = false;
                }
                session.currentPath = targetRel;
                refreshHistoryFlags(session);
                syncBlockedSummary(session);
                await refreshEntryStat(session);
                session.metaDirty = false;
              }
            });
          } else {
            throw makeHttpError(400, `Unsupported navigate action: ${String(navAction)}`);
          }

          writeJson(res, 200, {
            ok: true,
            seq: session.seq,
            framePath: session.framePath,
            currentPath: session.currentPath,
            title: session.title,
            canGoBack: session.canGoBack,
            canGoForward: session.canGoForward
          });
          return;
        }

        if (method === "POST" && action === "reload") {
          if (body.clearCache) {
            session.assetServer.clearCache();
          }
          let targetPath = session.currentPath;
          let pushPath = false;
          if (typeof body.path === "string" && body.path) {
            const norm = normalizeAssetPath(body.path);
            if (!norm.ok) throw makeHttpError(403, `Access denied: ${norm.reason}`);
            if (norm.relPath) {
              targetPath = norm.relPath;
              pushPath = targetPath !== session.currentPath;
            }
          }

          await withLifecycleLock(async () => {
            if (pushPath) syncHistoryPush(session, targetPath);
            const revived = await reviveSessionIfNeeded(session, targetPath);
            if (!revived && session.pageSession) {
              session.suppressMetaHistoryPush = true;
              try {
                if (pushPath) {
                  const meta = await session.pageSession.navigate(buildSessionUrl(session.origin, targetPath));
                  await session.frameWriteChain;
                  if (typeof meta?.title === "string") session.title = meta.title;
                  if (typeof meta?.currentPath === "string" && meta.currentPath) {
                    session.currentPath = meta.currentPath;
                  }
                } else {
                  const meta = await session.pageSession.reload();
                  await session.frameWriteChain;
                  if (typeof meta?.title === "string") session.title = meta.title;
                  if (typeof meta?.currentPath === "string" && meta.currentPath) {
                    session.currentPath = meta.currentPath;
                  }
                }
              } finally {
                session.suppressMetaHistoryPush = false;
              }
              refreshHistoryFlags(session);
              syncBlockedSummary(session);
              await refreshEntryStat(session);
              session.metaDirty = false;
            }
          });

          writeJson(res, 200, {
            ok: true,
            seq: session.seq,
            framePath: session.framePath,
            currentPath: session.currentPath,
            title: session.title,
            blockedExternal: session.blockedExternal
          });
          return;
        }

        if (method === "POST" && action === "pause") {
          if (!session.hibernated && session.pageSession && !session.paused) {
            session.paused = true;
            await session.pageSession.pause().catch(() => {});
            wakeWaiters(session);
          }
          writeJson(res, 200, { ok: true, hibernated: session.hibernated });
          return;
        }

        if (method === "POST" && action === "resume") {
          await withLifecycleLock(async () => {
            if (session.hibernated || !session.pageSession) {
              await reviveSessionIfNeeded(session, session.currentPath);
            } else if (session.paused) {
              session.paused = false;
              await session.pageSession.resume().catch(() => {});
              await session.frameWriteChain;
              refreshHistoryFlags(session);
              syncBlockedSummary(session);
            }
          });
          writeJson(res, 200, {
            ok: true,
            seq: session.seq,
            framePath: session.framePath,
            currentPath: session.currentPath,
            title: session.title,
            canGoBack: session.canGoBack,
            canGoForward: session.canGoForward
          });
          return;
        }

        if (method === "POST" && action === "stat") {
          const st = await session.assetServer.statEntry(session.currentPath);
          const changed = session.lastStatMtimeKey !== null && (
            st.mtimeKey !== session.lastStatMtimeKey || st.size !== session.lastStatSize
          );
          session.lastStatMtimeKey = st.mtimeKey;
          session.lastStatSize = st.size;
          writeJson(res, 200, {
            ok: true,
            changed,
            mtimeKey: st.mtimeKey,
            size: st.size
          });
          return;
        }

        if (method === "POST" && action === "mark-external-browser") {
          session.externalBrowserUntil = browserGraceMs > 0 ? Date.now() + browserGraceMs : 0;
          writeJson(res, 200, {
            ok: true,
            previewUrl: session.previewUrl,
            expiresInMs: browserGraceMs > 0 ? browserGraceMs : 0
          });
          return;
        }
      }

      writeJson(res, 404, { error: `Unknown route: ${method} ${pathname}` });
    } catch (err) {
      const status = Number.isInteger(err?.statusCode) ? err.statusCode : 400;
      const body = { error: String(err?.message || err) };
      if (err?.code) body.code = err.code;
      writeJson(res, status, body);
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const lockInfo = {
    pid: process.pid,
    port: address.port,
    token,
    version: DAEMON_VERSION,
    startedAt
  };
  await writeLockfileAtomic(lockfilePath, lockInfo);

  const close = () => {
    if (closingPromise) return closingPromise;
    closingPromise = (async () => {
      if (closed) return;
      closed = true;
      if (watchdog) {
        clearInterval(watchdog);
        watchdog = null;
      }
      for (const s of sessions.values()) {
        wakeWaiters(s);
      }
      await new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
      });
      await lifecycleChain.catch(() => {});
      await Promise.allSettled([...sessions.values()].map((s) => closeSessionInternal(s)));
      if (typeof browserController.closeAll === "function") {
        await browserController.closeAll().catch(() => {});
      }
      await cleanupAllTempFrames(resolvedFramesDir);
      await removeLockfileIfOwned(lockfilePath, lockInfo);
      if (typeof onClosed === "function") onClosed();
    })();
    return closingPromise;
  };

  if (idleTimeoutMs > 0) {
    const minWindow = Math.min(idleTimeoutMs, browserGraceMs > 0 ? browserGraceMs : idleTimeoutMs);
    const checkEvery = Math.min(10_000, Math.max(20, Math.floor(minWindow / 3)));
    watchdog = setInterval(() => {
      if (closed) return;
      const now = Date.now();
      for (const s of [...sessions.values()]) {
        const expiry = Math.max(s.lastUsedAt + idleTimeoutMs, s.externalBrowserUntil || 0);
        if (now >= expiry) {
          withLifecycleLock(() => closeSessionInternal(s)).catch(() => {});
        }
      }
      if (sessions.size === 0 && now - lastControlActivityAt >= idleTimeoutMs) {
        close().catch(() => {});
      }
    }, checkEvery);
    if (typeof watchdog.unref === "function") watchdog.unref();
  }

  return {
    port: address.port,
    token,
    pid: process.pid,
    lockInfo,
    server,
    close
  };
}

async function probeHealth(lockInfo, timeoutMs = 500, fetchImpl = globalThis.fetch) {
  if (!lockInfo?.port || !lockInfo?.token) return null;
  try {
    const res = await fetchImpl(`http://127.0.0.1:${lockInfo.port}/health`, {
      headers: { Authorization: `Bearer ${lockInfo.token}` },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.ok ? data : null;
  } catch {
    return null;
  }
}

async function readLockfile(lockfilePath) {
  try {
    const raw = await fsp.readFile(lockfilePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function flushStdoutAndExit(text, code = 0) {
  process.stdout.write(text, () => {
    process.exit(code);
  });
}

function defaultSpawnDaemon(lockfilePath, framesDir) {
  const scriptPath = fileURLToPath(import.meta.url);
  const args = [scriptPath, "--serve", lockfilePath];
  if (framesDir) {
    args.push("--frames-dir", framesDir);
  }
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  child.on?.("error", () => {});
  child.unref();
}

const STARTUP_LOCK_STALE_MS = 15_000;

async function acquireStartupLock(lockfilePath, staleMs = STARTUP_LOCK_STALE_MS) {
  const sentinelPath = `${lockfilePath}.starting`;
  await fsp.mkdir(path.dirname(sentinelPath), { recursive: true });
  const sentinelToken = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`;

  const tryCreate = async () => {
    const handle = await fsp.open(sentinelPath, "wx");
    try {
      await handle.writeFile(sentinelToken, "utf8");
    } catch (err) {
      await handle.close().catch(() => {});
      await fsp.unlink(sentinelPath).catch(() => {});
      throw err;
    }
    await handle.close().catch(() => {});
    return async () => {
      try {
        const current = await fsp.readFile(sentinelPath, "utf8");
        if (current === sentinelToken) {
          await fsp.unlink(sentinelPath).catch(() => {});
        }
      } catch {
        // Already removed or replaced
      }
    };
  };

  try {
    return await tryCreate();
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
    try {
      const st = await fsp.stat(sentinelPath);
      if (Date.now() - st.mtimeMs > staleMs) {
        await fsp.unlink(sentinelPath).catch(() => {});
        return await tryCreate();
      }
    } catch (innerErr) {
      if (innerErr?.code !== "EEXIST" && innerErr?.code !== "ENOENT") {
        throw innerErr;
      }
    }
    return null;
  }
}

export async function ensurePreviewDaemon(
  lockfilePath,
  {
    framesDir,
    expectedVersion = DAEMON_VERSION,
    fetchImpl = globalThis.fetch,
    spawnDaemon = defaultSpawnDaemon,
    timeoutMs = 5000,
    startupLockStaleMs = STARTUP_LOCK_STALE_MS
  } = {}
) {
  const existing = await readLockfile(lockfilePath);
  if (existing) {
    const health = await probeHealth(existing, 500, fetchImpl);
    if (health && health.version === expectedVersion) {
      return existing;
    }
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const release = await acquireStartupLock(lockfilePath, startupLockStaleMs);
    if (release) {
      try {
        const current = await readLockfile(lockfilePath);
        if (current) {
          const health = await probeHealth(current, 500, fetchImpl);
          if (health && health.version === expectedVersion) {
            return current;
          }
          if (health && health.version !== expectedVersion) {
            try {
              await fetchImpl(`http://127.0.0.1:${current.port}/shutdown`, {
                method: "POST",
                headers: {
                  Authorization: `Bearer ${current.token}`,
                  "Content-Type": "application/json"
                },
                body: JSON.stringify({ force: false }),
                signal: AbortSignal.timeout(500)
              });
            } catch {
              // Ignore if unable to stop outdated daemon
            }
          }
        }

        await spawnDaemon(lockfilePath, framesDir);

        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 50));
          const fresh = await readLockfile(lockfilePath);
          if (!fresh) continue;
          const health = await probeHealth(fresh, 500, fetchImpl);
          if (health && health.version === expectedVersion) {
            return fresh;
          }
        }
        break;
      } finally {
        await release();
      }
    }

    await new Promise((r) => setTimeout(r, 50));
    const fresh = await readLockfile(lockfilePath);
    if (fresh) {
      const health = await probeHealth(fresh, 500, fetchImpl);
      if (health && health.version === expectedVersion) {
        return fresh;
      }
    }
  }

  throw new Error("Timed out waiting for html-preview daemon startup");
}

function parseCliArgs(argv) {
  const mode = argv[2];
  const lockfilePath = argv[3];
  let framesDir = null;
  for (let i = 4; i < argv.length; i++) {
    if (argv[i] === "--frames-dir" && i + 1 < argv.length) {
      framesDir = argv[i + 1];
      i += 1;
    }
  }
  return { mode, lockfilePath, framesDir };
}

async function runEnsure(lockfilePath, framesDir) {
  try {
    const lockInfo = await ensurePreviewDaemon(lockfilePath, { framesDir });
    flushStdoutAndExit(`${JSON.stringify(lockInfo)}\n`, 0);
  } catch (err) {
    process.stderr.write(`${String(err?.message || err)}\n`, () => {
      process.exit(1);
    });
  }
}

async function runServe(lockfilePath, framesDir) {
  const daemon = await startPreviewDaemon({
    lockfilePath,
    framesDir,
    onClosed: () => {
      process.exit(0);
    }
  });
  const shutdown = async () => {
    await daemon.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const { mode, lockfilePath, framesDir } = parseCliArgs(process.argv);
  if (!lockfilePath || (mode !== "--ensure" && mode !== "--serve")) {
    process.stderr.write(
      "Usage: node html-preview-daemon.mjs <--ensure|--serve> <lockfilePath> [--frames-dir <dir>]\n",
      () => {
        process.exit(2);
      }
    );
  } else if (mode === "--ensure") {
    await runEnsure(lockfilePath, framesDir);
  } else {
    await runServe(lockfilePath, framesDir);
  }
}
