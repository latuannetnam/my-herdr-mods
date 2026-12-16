import http from "node:http";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { TransportRegistry } from "./daemon/transports.mjs";
import { TransferQueue } from "./daemon/queue.mjs";

export const DAEMON_VERSION = "1.0.0";
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;

function writeJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body)
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 2 * 1024 * 1024) {
      throw new Error("Request body too large");
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  return JSON.parse(text);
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
  const tmp = `${lockfilePath}.tmp-${process.pid}-${Date.now()}`;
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
    // lockfile already missing or unreadable
  }
}

export async function startDaemonServer({
  lockfilePath,
  queueFilePath,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  registry: customRegistry,
  queue: customQueue,
  onClosed
}) {
  if (!lockfilePath) {
    throw new Error("lockfilePath is required");
  }
  const resolvedQueuePath = queueFilePath || path.join(path.dirname(lockfilePath), "file-transfer-queue.json");
  const registry = customRegistry || new TransportRegistry();
  const queue = customQueue || new TransferQueue({ registry, queueFilePath: resolvedQueuePath });
  await queue.loadFromDisk();

  const token = crypto.randomBytes(32).toString("hex");
  const startedAt = Date.now();
  let lastClientPollAt = startedAt;
  let closed = false;
  let closingPromise = null;
  let watchdog = null;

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
        writeJson(res, 200, {
          ok: true,
          version: DAEMON_VERSION,
          pid: process.pid,
          uptimeMs: Date.now() - startedAt
        });
        return;
      }

      if (method === "GET" && pathname === "/machines") {
        const refresh = urlObj.searchParams.get("refresh") === "1";
        const result = await registry.listMachines(refresh);
        writeJson(res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/queue") {
        lastClientPollAt = Date.now();
        writeJson(res, 200, queue.snapshot());
        return;
      }

      if (method === "POST" && pathname === "/fs/list") {
        lastClientPollAt = Date.now();
        const body = await readJsonBody(req);
        const transport = await registry.get(body.endpoint || "local");
        const result = await transport.list(body.path || "", Boolean(body.showHidden));
        writeJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/fs/mkdir") {
        lastClientPollAt = Date.now();
        const body = await readJsonBody(req);
        const transport = await registry.get(body.endpoint || "local");
        const result = await transport.mkdir(body.path);
        writeJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/fs/rename") {
        lastClientPollAt = Date.now();
        const body = await readJsonBody(req);
        const transport = await registry.get(body.endpoint || "local");
        const fromStr = String(body.from || "");
        const toStr = String(body.to || "");
        if (!body.overwrite && fromStr !== toStr && fromStr.toLowerCase() !== toStr.toLowerCase()) {
          const dstStat = await transport.stat(body.to);
          if (dstStat?.exists) {
            writeJson(res, 409, { error: "Destination already exists", code: "EEXIST" });
            return;
          }
        }
        const result = await transport.rename(body.from, body.to);
        writeJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/fs/delete") {
        lastClientPollAt = Date.now();
        const body = await readJsonBody(req);
        const transport = await registry.get(body.endpoint || "local");
        const result = await transport.remove(body.paths || []);
        writeJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/queue/enqueue") {
        lastClientPollAt = Date.now();
        const body = await readJsonBody(req);
        const result = queue.enqueue(body.items, body.conflictPolicy || "ask");
        writeJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/queue/action") {
        lastClientPollAt = Date.now();
        const body = await readJsonBody(req);
        await queue.action(body.action, body.jobId);
        writeJson(res, 200, { ok: true });
        return;
      }

      if (method === "POST" && pathname === "/queue/conflict") {
        lastClientPollAt = Date.now();
        const body = await readJsonBody(req);
        await queue.resolveConflict(body.jobId, body.resolution, Boolean(body.applyAll));
        writeJson(res, 200, { ok: true });
        return;
      }

      if (method === "POST" && pathname === "/shutdown") {
        const body = await readJsonBody(req);
        if (queue.hasPendingWork() && !body.force) {
          writeJson(res, 409, { error: "Transfers are active", code: "BUSY" });
          return;
        }
        writeJson(res, 200, { ok: true });
        setImmediate(() => {
          close().catch(() => {});
        });
        return;
      }

      writeJson(res, 404, { error: `Unknown route: ${method} ${pathname}` });
    } catch (err) {
      writeJson(res, 400, { error: String(err?.message || err) });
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
      await new Promise(resolve => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
      });
      await queue.flushToDisk().catch(() => {});
      await registry.closeAll().catch(() => {});
      await removeLockfileIfOwned(lockfilePath, lockInfo);
      if (typeof onClosed === "function") onClosed();
    })();
    return closingPromise;
  };

  if (idleTimeoutMs > 0) {
    const checkEvery = Math.min(10_000, Math.max(25, Math.floor(idleTimeoutMs / 3)));
    watchdog = setInterval(() => {
      if (!queue.hasPendingWork() && Date.now() - lastClientPollAt >= idleTimeoutMs) {
        close().catch(() => {});
      }
    }, checkEvery);
    if (typeof watchdog.unref === "function") watchdog.unref();
  }

  return { server, lockInfo, queue, registry, close };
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

function defaultSpawnDaemon(lockfilePath) {
  const scriptPath = fileURLToPath(import.meta.url);
  const child = spawn(process.execPath, [scriptPath, "--serve", lockfilePath], {
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  child.unref();
}

export async function ensureDaemon(
  lockfilePath,
  {
    expectedVersion = DAEMON_VERSION,
    fetchImpl = globalThis.fetch,
    spawnDaemon = defaultSpawnDaemon,
    timeoutMs = 4000
  } = {}
) {
  const existing = await readLockfile(lockfilePath);
  if (existing) {
    const health = await probeHealth(existing, 500, fetchImpl);
    if (health && health.version === expectedVersion) {
      return existing;
    }
    if (health && health.version !== expectedVersion) {
      try {
        const res = await fetchImpl(`http://127.0.0.1:${existing.port}/shutdown`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${existing.token}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({ force: false }),
          signal: AbortSignal.timeout(500)
        });
        if (res && res.status === 409) {
          // Existing older daemon is actively transferring; keep using it rather than racing on lockfile.
          return existing;
        }
      } catch {
        // ignore if unable to stop
      }
    }
  }

  await spawnDaemon(lockfilePath);

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 50));
    const fresh = await readLockfile(lockfilePath);
    if (!fresh) continue;
    if (existing && fresh.token === existing.token && fresh.pid === existing.pid) {
      const h = await probeHealth(fresh, 500, fetchImpl);
      if (h && h.version === expectedVersion) {
        return fresh;
      }
      continue;
    }
    const health = await probeHealth(fresh, 500, fetchImpl);
    if (health && health.version === expectedVersion) {
      return fresh;
    }
  }

  throw new Error("Timed out waiting for file-transfer daemon startup");
}

async function runEnsure(lockfilePath) {
  try {
    const lockInfo = await ensureDaemon(lockfilePath);
    flushStdoutAndExit(`${JSON.stringify(lockInfo)}\n`, 0);
  } catch (err) {
    process.stderr.write(`${String(err?.message || err)}\n`, () => {
      process.exit(1);
    });
  }
}

async function runServe(lockfilePath) {
  const daemon = await startDaemonServer({
    lockfilePath,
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
  const mode = process.argv[2];
  const lockfilePath = process.argv[3];
  if (!lockfilePath || (mode !== "--ensure" && mode !== "--serve")) {
    process.stderr.write("Usage: node transfer-daemon.mjs <--ensure|--serve> <lockfilePath>\n", () => {
      process.exit(2);
    });
  } else if (mode === "--ensure") {
    await runEnsure(lockfilePath);
  } else {
    await runServe(lockfilePath);
  }
}
