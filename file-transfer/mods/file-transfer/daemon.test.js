import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { PassThrough, Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  CHUNK_SIZE,
  REMOTE_AGENT_PY,
  POSIX_SH_FALLBACK,
  buildCompressedPythonArg,
  buildRemoteBootstrapCandidates,
  buildRemoteBootstrapCommand,
  createHashCounterTransform,
  FramedChannel
} from "./daemon/framing.mjs";
import {
  LocalTransport,
  SshDualChannelTransport,
  HcViaTransport,
  TransportRegistry,
  parseSshTargetArgs
} from "./daemon/transports.mjs";
import { TransferQueue } from "./daemon/queue.mjs";
import { createDaemonClient } from "./daemon-client.js";
import { DAEMON_VERSION, startDaemonServer, ensureDaemon } from "./transfer-daemon.mjs";

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function makeTrickPayload() {
  const marker = Buffer.from('\x00\x0a{"ok":false,"error":"spoof"}\n\x00\xff\xfe', "utf8");
  const random = crypto.randomBytes(4096);
  return Buffer.concat([marker, random, marker]);
}

function chunkedReadable(buf, minChunk = 1, maxChunk = 5) {
  let offset = 0;
  return new Readable({
    read() {
      if (offset >= buf.length) {
        this.push(null);
        return;
      }
      const step = minChunk + (offset % (maxChunk - minChunk + 1));
      const end = Math.min(buf.length, offset + step);
      this.push(buf.subarray(offset, end));
      offset = end;
    }
  });
}

test("createHashCounterTransform tracks exact byte count and SHA-256 digest", async () => {
  assert.equal(CHUNK_SIZE, 262144);
  const payload = makeTrickPayload();
  let seen = 0;
  const xform = createHashCounterTransform(bytes => {
    seen += bytes;
  });
  const out = [];
  await new Promise((resolve, reject) => {
    xform.on("data", c => out.push(c));
    xform.on("error", reject);
    xform.on("end", resolve);
    chunkedReadable(payload, 1, 7).pipe(xform);
  });
  assert.equal(seen, payload.length);
  assert.equal(xform.totalBytes(), payload.length);
  assert.equal(xform.digestHex(), sha256Hex(payload));
  assert.deepEqual(Buffer.concat(out), payload);
});

test("FramedChannel handles 1-byte chunk splits, embedded null bytes, newlines, and JSON-like text inside binary GET/PUT streams", async () => {
  const payload = makeTrickPayload();
  const expectedHash = sha256Hex(payload);

  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();
  const channel = new FramedChannel(clientToServer, serverToClient);

  // Drip serverToClient in 1-3 byte chunks to simulate arbitrary TCP/SSH splits
  const rawServerOut = new PassThrough();
  rawServerOut.on("data", chunk => {
    for (let i = 0; i < chunk.length; i += 2) {
      serverToClient.write(chunk.subarray(i, i + 2));
    }
  });
  rawServerOut.on("end", () => serverToClient.end());

  // Minimal framing peer reading clientToServer
  (async () => {
    const peerBuf = [];
    const readFromPeer = async mode => {
      return new Promise(resolve => {
        const tryRead = () => {
          const joined = Buffer.concat(peerBuf);
          if (mode.type === "line") {
            const nl = joined.indexOf(0x0a);
            if (nl >= 0) {
              const line = joined.subarray(0, nl).toString("utf8");
              peerBuf.length = 0;
              if (nl + 1 < joined.length) peerBuf.push(joined.subarray(nl + 1));
              clientToServer.off("data", onData);
              resolve(line);
            }
          } else if (joined.length >= mode.size) {
            const slice = joined.subarray(0, mode.size);
            peerBuf.length = 0;
            if (mode.size < joined.length) peerBuf.push(joined.subarray(mode.size));
            clientToServer.off("data", onData);
            resolve(slice);
          }
        };
        const onData = c => {
          peerBuf.push(c);
          tryRead();
        };
        clientToServer.on("data", onData);
        tryRead();
      });
    };

    // 1. Expect PUT
    const putHeader = JSON.parse(await readFromPeer({ type: "line" }));
    assert.equal(putHeader.op, "PUT");
    const putBytes = await readFromPeer({ type: "bytes", size: putHeader.size });
    const putTrailer = JSON.parse(await readFromPeer({ type: "line" }));
    assert.equal(putTrailer.sha256, expectedHash);
    assert.equal(sha256Hex(putBytes), expectedHash);
    rawServerOut.write(JSON.stringify({ ok: true, sha256: expectedHash }) + "\n");

    // 2. Expect GET
    const getHeader = JSON.parse(await readFromPeer({ type: "line" }));
    assert.equal(getHeader.op, "GET");
    rawServerOut.write(JSON.stringify({ ok: true, size: payload.length, mtime: 1700000000000, mode: 0o644 }) + "\n");
    // Write payload 1 byte at a time around the spoofed JSON line
    for (let i = 0; i < payload.length; i += 3) {
      rawServerOut.write(payload.subarray(i, i + 3));
    }
    rawServerOut.write(JSON.stringify({ ok: true, sha256: expectedHash }) + "\n");

    // 3. Expect STAT
    const statReq = JSON.parse(await readFromPeer({ type: "line" }));
    assert.equal(statReq.op, "STAT");
    rawServerOut.write(JSON.stringify({ ok: true, exists: true, dir: false, size: payload.length }) + "\n");
  })();

  const putRes = await channel.streamPut(
    { path: "/remote/trick.bin", partPath: "/remote/trick.bin.herdr-part", offset: 0, size: payload.length, mtime: 1700000000000, mode: 0o644 },
    chunkedReadable(payload, 1, 5),
    { computeSha256: true }
  );
  assert.equal(putRes.ok, true);
  assert.equal(putRes.sha256, expectedHash);

  const gotChunks = [];
  const getRes = await channel.streamGet(
    { path: "/remote/trick.bin", offset: 0 },
    () =>
      new Writable({
        write(chunk, _enc, cb) {
          gotChunks.push(Buffer.from(chunk));
          cb();
        }
      })
  );
  assert.equal(getRes.size, payload.length);
  assert.equal(getRes.sha256, expectedHash);
  assert.deepEqual(Buffer.concat(gotChunks), payload);

  const statRes = await channel.requestJson({ op: "STAT", path: "/remote/trick.bin" });
  assert.equal(statRes.exists, true);
  assert.equal(statRes.size, payload.length);
});

test("REMOTE_AGENT_PY handles real Python 3 binary framing, LIST/STAT/WALK, and SHA-256 mismatch rollback", async t => {
  const pyCheck = spawnSync("python3", ["--version"], { encoding: "utf8" });
  if (pyCheck.status !== 0) {
    t.skip("python3 not installed on PATH");
    return;
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-ft-framing-"));
  const child = spawn("python3", ["-u", "-c", REMOTE_AGENT_PY], { stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", d => {
    stderr += d.toString();
  });

  try {
    const channel = new FramedChannel(child.stdin, child.stdout);
    const payload = makeTrickPayload();
    const expectedHash = sha256Hex(payload);
    const targetPath = path.join(tmpDir, "trick's (1).bin");
    const partPath = `${targetPath}.herdr-part`;

    // Good PUT
    const putRes = await channel.streamPut(
      { path: targetPath, partPath, offset: 0, size: payload.length, mtime: 1700000000000, mode: 0o640 },
      chunkedReadable(payload, 1, 13),
      { computeSha256: true }
    );
    assert.equal(putRes.ok, true);
    assert.equal(putRes.sha256, expectedHash);

    // Good GET
    const got = [];
    const getRes = await channel.streamGet(
      { path: targetPath, offset: 0 },
      () =>
        new Writable({
          write(chunk, _enc, cb) {
            got.push(Buffer.from(chunk));
            cb();
          }
        })
    );
    assert.equal(getRes.sha256, expectedHash);
    assert.deepEqual(Buffer.concat(got), payload);

    // Subsequent LIST & STAT on channel still clean
    const listRes = await channel.requestJson({ op: "LIST", path: tmpDir, hidden: true });
    assert.equal(listRes.ok, true);
    assert.equal(listRes.entries.some(e => e.name === "trick's (1).bin"), true);

    // SHA-256 mismatch PUT must reject and delete badPart without touching existing targetPath
    const badPart = path.join(tmpDir, "bad.bin.herdr-part");
    const badTarget = path.join(tmpDir, "bad.bin");
    await fs.writeFile(badTarget, Buffer.from("keep-intact"));
    await assert.rejects(
      () =>
        channel.streamPut(
          {
            path: badTarget,
            partPath: badPart,
            offset: 0,
            size: payload.length,
            mtime: 1700000000000,
            mode: 0o644,
            overrideExpectedSha256: "0".repeat(64)
          },
          chunkedReadable(payload, 17, 64),
          { computeSha256: true }
        ),
      /SHA-256 mismatch/
    );
    await assert.rejects(() => fs.stat(badPart));
    assert.equal(await fs.readFile(badTarget, "utf8"), "keep-intact");
    assert.equal(stderr, "");
    assert.match(buildRemoteBootstrapCommand(), /^python3 -u -c "/);
    assert.ok(buildRemoteBootstrapCommand().length < 5000);
  } finally {
    child.kill();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

async function trySymlink(target, linkPath, type) {
  try {
    await fs.symlink(target, linkPath, type);
    return true;
  } catch (err) {
    if (process.platform === "win32" && err?.code === "EPERM") return false;
    throw err;
  }
}

test("LocalTransport list() caps at 5000 entries, marks symlinks, and survives dangling symlinks", async t => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-ft-local-list-"));
  const transport = new LocalTransport();
  try {
    const bigDir = path.join(tmpDir, "big");
    await fs.mkdir(bigDir);
    await Promise.all(
      Array.from({ length: 5005 }, (_, i) =>
        fs.writeFile(path.join(bigDir, `f-${String(i).padStart(4, "0")}.txt`), "x")
      )
    );
    const bigRes = await transport.list(bigDir, true);
    assert.equal(bigRes.entries.length, 5000);
    assert.equal(bigRes.truncated, true);

    const linkDir = path.join(tmpDir, "links");
    const targetSub = path.join(tmpDir, "target-sub");
    await fs.mkdir(linkDir);
    await fs.mkdir(targetSub);
    await fs.writeFile(path.join(tmpDir, "real.bin"), Buffer.from("hello"));
    const canSymlink = await trySymlink(
      targetSub,
      path.join(linkDir, "sub-link"),
      process.platform === "win32" ? "dir" : undefined
    );
    if (canSymlink) {
      await fs.symlink(path.join(tmpDir, "real.bin"), path.join(linkDir, "file-link"));
      await fs.symlink(path.join(tmpDir, "does-not-exist"), path.join(linkDir, "dangling-link"));

      const res = await transport.list(linkDir, true);
      const subLink = res.entries.find(e => e.name === "sub-link");
      const fileLink = res.entries.find(e => e.name === "file-link");
      const dangling = res.entries.find(e => e.name === "dangling-link");
      assert.equal(subLink.link, true);
      assert.equal(subLink.targetDir, true);
      assert.equal(fileLink.link, true);
      assert.equal(fileLink.targetDir, false);
      assert.equal(dangling.link, true);
    } else {
      t.diagnostic("Skipped symlink assertions: Windows EPERM without symlink privilege");
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("LocalTransport walk() skips symlinks while preserving empty dirs, Unicode, spaces, and quotes; stat() dereferences direct symlink", async t => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-ft-local-walk-"));
  const transport = new LocalTransport();
  try {
    const src = path.join(tmpDir, "src");
    await fs.mkdir(path.join(src, "empty-dir"), { recursive: true });
    await fs.mkdir(path.join(src, "nested"), { recursive: true });
    await fs.writeFile(path.join(src, "tiếng-việt.bin"), Buffer.from([0, 1, 2, 3]));
    await fs.writeFile(path.join(src, "nested", "it's (1).txt"), "ok");
    const external = path.join(tmpDir, "external.bin");
    await fs.writeFile(external, Buffer.alloc(123, 7));
    const canSymlink = await trySymlink(external, path.join(src, "skip-me-link"));

    const walkRes = await transport.walk(src);
    assert.equal(walkRes.dirs.includes("empty-dir"), true);
    assert.equal(walkRes.files.some(f => f.rel === "tiếng-việt.bin"), true);
    assert.equal(walkRes.files.some(f => f.rel === "nested/it's (1).txt"), true);

    if (canSymlink) {
      assert.equal(walkRes.skippedSymlinks >= 1, true);
      assert.equal(walkRes.files.some(f => f.rel === "skip-me-link"), false);

      const directStat = await transport.stat(path.join(src, "skip-me-link"));
      assert.equal(directStat.exists, true);
      assert.equal(directStat.dir, false);
      assert.equal(directStat.size, 123);
    } else {
      t.diagnostic("Skipped symlink assertions: Windows EPERM without symlink privilege");
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("LocalTransport writeStreamAtomic() writes .herdr-part, verifies SHA-256, sets mtime, and rolls back on mismatch", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-ft-local-write-"));
  const transport = new LocalTransport();
  try {
    const payload = makeTrickPayload();
    const expectedSha = sha256Hex(payload);
    const dest = path.join(tmpDir, "out.bin");
    const part = `${dest}.herdr-part`;
    const mtime = 1700000123000;

    const okRes = await transport.writeStreamAtomic({
      path: dest,
      partPath: part,
      offset: 0,
      size: payload.length,
      mtime,
      mode: 0o644,
      expectedSha256: expectedSha,
      readable: chunkedReadable(payload, 31, 99)
    });
    assert.equal(okRes.sha256, expectedSha);
    assert.deepEqual(await fs.readFile(dest), payload);
    await assert.rejects(() => fs.stat(part));
    const st = await fs.stat(dest);
    assert.ok(Math.abs(st.mtimeMs - mtime) < 2000);

    // Mismatch rollback preserves existing destination
    await fs.writeFile(dest, "original-content");
    await assert.rejects(
      () =>
        transport.writeStreamAtomic({
          path: dest,
          partPath: part,
          offset: 0,
          size: payload.length,
          mtime,
          mode: 0o644,
          expectedSha256: "f".repeat(64),
          readable: chunkedReadable(payload, 64, 128)
        }),
      /SHA-256 mismatch/
    );
    await assert.rejects(() => fs.stat(part));
    assert.equal(await fs.readFile(dest, "utf8"), "original-content");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("SshDualChannelTransport separates Control and Data channels and recycleDataChannel kills only Data", async () => {
  const spawned = [];
  const spawnImpl = (cmd, args) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const proc = {
      pid: 1000 + spawned.length,
      cmd,
      args,
      stdin,
      stdout,
      stderr,
      killed: false,
      exitCode: null,
      listeners: new Map(),
      on(ev, fn) {
        if (!this.listeners.has(ev)) this.listeners.set(ev, []);
        this.listeners.get(ev).push(fn);
        return this;
      },
      off(ev, fn) {
        const arr = this.listeners.get(ev) || [];
        this.listeners.set(ev, arr.filter(x => x !== fn));
        return this;
      },
      kill() {
        this.killed = true;
        this.exitCode = 0;
        stdin.end();
        stdout.end();
        for (const fn of this.listeners.get("close") || []) fn(0);
      }
    };
    spawned.push(proc);

    // Echo mock framing responder
    let buf = Buffer.alloc(0);
    let readingBytes = 0;
    let pendingPut = null;
    let waitPutTrailer = false;

    const processBuf = () => {
      while (true) {
        if (readingBytes > 0) {
          if (buf.length < readingBytes) return;
          const chunk = buf.subarray(0, readingBytes);
          buf = buf.subarray(readingBytes);
          pendingPut.hash.update(chunk);
          readingBytes = 0;
          waitPutTrailer = true;
          continue;
        }
        const nl = buf.indexOf(0x0a);
        if (nl < 0) return;
        const line = buf.subarray(0, nl).toString("utf8");
        buf = buf.subarray(nl + 1);
        if (waitPutTrailer) {
          waitPutTrailer = false;
          const tr = JSON.parse(line);
          const actual = pendingPut.hash.digest("hex");
          stdout.write(JSON.stringify({ ok: tr.sha256 === actual, sha256: actual }) + "\n");
          pendingPut = null;
          continue;
        }
        const req = JSON.parse(line);
        if (req.op === "LIST") {
          stdout.write(JSON.stringify({ ok: true, path: req.path, entries: [], truncated: false }) + "\n");
        } else if (req.op === "STAT") {
          stdout.write(JSON.stringify({ ok: true, exists: true, dir: false, size: 5, mtime: 1000, mode: 420 }) + "\n");
        } else if (req.op === "GET") {
          const data = Buffer.from("hello");
          stdout.write(JSON.stringify({ ok: true, size: data.length, mtime: 1000, mode: 420 }) + "\n");
          stdout.write(data);
          stdout.write(JSON.stringify({ ok: true, sha256: sha256Hex(data) }) + "\n");
        } else if (req.op === "PUT") {
          pendingPut = { hash: crypto.createHash("sha256") };
          readingBytes = req.size;
        }
      }
    };
    stdin.on("data", d => {
      buf = Buffer.concat([buf, d]);
      processBuf();
    });
    return proc;
  };

  const transport = new SshDualChannelTransport({ name: "remote-a", target: "remote-a" }, { spawnImpl });
  const listRes = await transport.list("/home/user", false);
  assert.equal(listRes.path, "/home/user");
  assert.equal(spawned.length, 1); // Control channel only

  const got = [];
  const getRes = await transport.streamGet(
    { path: "/home/user/hi.txt", offset: 0 },
    () =>
      new Writable({
        write(c, _e, cb) {
          got.push(Buffer.from(c));
          cb();
        }
      })
  );
  assert.equal(Buffer.concat(got).toString("utf8"), "hello");
  assert.equal(getRes.size, 5);
  assert.equal(spawned.length, 2); // Control + Data channels

  await transport.recycleDataChannel();
  assert.equal(spawned[0].killed, false); // Control still alive
  assert.equal(spawned[1].killed, true); // Data recycled

  const statRes = await transport.stat("/home/user/hi.txt");
  assert.equal(statRes.exists, true);
  assert.equal(spawned.length, 2); // Reused existing Control channel

  const putPayload = Buffer.from("world");
  await transport.streamPut(
    { path: "/home/user/w.txt", partPath: "/home/user/w.txt.herdr-part", offset: 0, size: 5, mtime: 1000, mode: 0o644 },
    Readable.from([putPayload]),
    { computeSha256: true }
  );
  assert.equal(spawned.length, 3); // Spawned fresh Data channel
  await transport.close();
});

async function waitUntil(fn, timeoutMs = 5000, stepMs = 15) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return;
    await new Promise(r => setTimeout(r, stepMs));
  }
  throw new Error("Timed out waiting for condition");
}

test("TransferQueue performs >2 MiB Local -> Local binary transfer and ignores stale .herdr-part on fresh enqueue", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-ft-q-basic-"));
  const queueFile = path.join(tmpDir, "queue.json");
  const srcDir = path.join(tmpDir, "src");
  const dstDir = path.join(tmpDir, "dst");
  await fs.mkdir(srcDir);
  await fs.mkdir(dstDir);

  let queue = null;
  try {
    const bigPayload = Buffer.concat([
      Buffer.from('\x00\n{"ok":false}\n', "utf8"),
      crypto.randomBytes(2 * 1024 * 1024 + 137)
    ]);
    const srcFile = path.join(srcDir, "large.bin");
    const dstFile = path.join(dstDir, "large.bin");
    await fs.writeFile(srcFile, bigPayload);
    // Pre-create stale corrupt .herdr-part (Review Focus #2a)
    await fs.writeFile(`${dstFile}.herdr-part`, Buffer.from("stale-corrupt-fragment"));

    const registry = new TransportRegistry();
    queue = new TransferQueue({ registry, queueFilePath: queueFile });
    const { jobIds } = queue.enqueue(
      [{ sourceEndpoint: "local", sourcePath: srcFile, destEndpoint: "local", destDir: dstDir, kind: "file" }],
      "overwrite"
    );
    assert.equal(jobIds.length, 1);

    await waitUntil(() => queue.snapshot().jobs[0]?.status === "completed");
    const job = queue.snapshot().jobs[0];
    assert.equal(job.totalBytes, bigPayload.length);
    assert.equal(sha256Hex(await fs.readFile(dstFile)), sha256Hex(bigPayload));
    await assert.rejects(() => fs.stat(`${dstFile}.herdr-part`));
  } finally {
    await queue?.flushToDisk().catch(() => {});
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("TransferQueue Pause/Resume preserves .herdr-part and Cancel deletes .herdr-part", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-ft-q-pause-"));
  const queueFile = path.join(tmpDir, "queue.json");
  const srcDir = path.join(tmpDir, "src");
  const dstDir = path.join(tmpDir, "dst");
  await fs.mkdir(srcDir);
  await fs.mkdir(dstDir);

  let queue = null;
  try {
    const payload = crypto.randomBytes(512 * 1024);
    const srcFile = path.join(srcDir, "stream.bin");
    const dstFile = path.join(dstDir, "stream.bin");
    await fs.writeFile(srcFile, payload);

    const registry = new TransportRegistry();
    let gateRelease = null;
    let firstChunkSent = false;
    const origOpen = registry.local.openReadStream.bind(registry.local);
    registry.local.openReadStream = (p, offset) => {
      if (offset === 0) {
        const half1 = payload.subarray(0, 65536);
        let emitted = false;
        return new Readable({
          read() {
            if (!emitted) {
              emitted = true;
              firstChunkSent = true;
              this.push(half1);
              return;
            }
            gateRelease = () => this.destroy(new Error("paused"));
          }
        });
      }
      return origOpen(p, offset);
    };

    queue = new TransferQueue({ registry, queueFilePath: queueFile });
    const { jobIds } = queue.enqueue(
      [{ sourceEndpoint: "local", sourcePath: srcFile, destEndpoint: "local", destDir: dstDir, kind: "file" }],
      "overwrite"
    );

    await waitUntil(() => firstChunkSent);
    await new Promise(r => setTimeout(r, 30));
    await queue.action("pause", jobIds[0]);
    if (gateRelease) gateRelease();

    await waitUntil(() => queue.snapshot().jobs[0]?.status === "paused");
    const partStat = await fs.stat(`${dstFile}.herdr-part`);
    assert.ok(partStat.size > 0 && partStat.size < payload.length);
    await assert.rejects(() => fs.stat(dstFile));

    await queue.action("resume", jobIds[0]);
    await waitUntil(() => queue.snapshot().jobs[0]?.status === "completed");
    assert.equal(sha256Hex(await fs.readFile(dstFile)), sha256Hex(payload));
    await assert.rejects(() => fs.stat(`${dstFile}.herdr-part`));

    // Now test Cancel cleanup
    const cancelFile = path.join(srcDir, "cancel.bin");
    const cancelDst = path.join(dstDir, "cancel.bin");
    await fs.writeFile(cancelFile, payload);
    firstChunkSent = false;
    const { jobIds: cancelIds } = queue.enqueue(
      [{ sourceEndpoint: "local", sourcePath: cancelFile, destEndpoint: "local", destDir: dstDir, kind: "file" }],
      "overwrite"
    );
    await waitUntil(() => firstChunkSent);
    await new Promise(r => setTimeout(r, 30));
    await queue.action("cancel", cancelIds[0]);
    await waitUntil(() => queue.snapshot().jobs.find(j => j.id === cancelIds[0])?.status === "cancelled");
    await assert.rejects(() => fs.stat(`${cancelDst}.herdr-part`));
    await assert.rejects(() => fs.stat(cancelDst));
  } finally {
    await queue?.flushToDisk().catch(() => {});
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("TransferQueue recovers running job as paused from disk and caps history at 50", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-ft-q-persist-"));
  const queueFile = path.join(tmpDir, "queue.json");
  const srcFile = path.join(tmpDir, "src.bin");
  const dstDir = path.join(tmpDir, "dst");
  await fs.mkdir(dstDir);
  const payload = crypto.randomBytes(128 * 1024);
  await fs.writeFile(srcFile, payload);

  let queue = null;
  try {
    const historyJobs = Array.from({ length: 55 }, (_, i) => ({
      id: `done_${i}`,
      direction: "local-to-local",
      sourceEndpoint: "local",
      destEndpoint: "local",
      sourcePath: srcFile,
      destDir: dstDir,
      destPath: path.join(dstDir, `done_${i}.bin`),
      kind: "file",
      status: "completed",
      conflictPolicy: "overwrite",
      totalBytes: 10,
      transferredBytes: 10,
      totalFiles: 1,
      completedFiles: 1,
      skippedFiles: 0,
      speedBps: 0,
      startedAt: 1000 + i,
      elapsedMs: 10,
      currentFile: null,
      conflict: null,
      error: null
    }));

    const runningJob = {
      id: "job_running",
      batchId: "b_rec",
      direction: "local-to-local",
      sourceEndpoint: "local",
      destEndpoint: "local",
      sourcePath: srcFile,
      destDir: dstDir,
      destPath: path.join(dstDir, "src.bin"),
      kind: "file",
      status: "running",
      conflictPolicy: "overwrite",
      totalBytes: payload.length,
      transferredBytes: 4096,
      totalFiles: 1,
      completedFiles: 0,
      skippedFiles: 0,
      speedBps: 0,
      startedAt: 2000,
      elapsedMs: 50,
      currentFile: null,
      conflict: null,
      error: null,
      resumeFromPart: true
    };
    await fs.writeFile(`${runningJob.destPath}.herdr-part`, payload.subarray(0, 4096));
    await fs.writeFile(queueFile, JSON.stringify({ nextSeq: 100, jobs: [...historyJobs, runningJob] }));

    const registry = new TransportRegistry();
    queue = new TransferQueue({ registry, queueFilePath: queueFile, maxHistory: 50 });
    await queue.loadFromDisk();

    const snap = queue.snapshot();
    const completed = snap.jobs.filter(j => j.status === "completed");
    assert.equal(completed.length, 50);
    const recovered = snap.jobs.find(j => j.id === "job_running");
    assert.equal(recovered.status, "paused");

    await queue.action("resume", "job_running");
    await waitUntil(() => queue.snapshot().jobs.find(j => j.id === "job_running")?.status === "completed");
    assert.equal(sha256Hex(await fs.readFile(runningJob.destPath)), sha256Hex(payload));
  } finally {
    await queue?.flushToDisk().catch(() => {});
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("TransferQueue resolves batch applyAll conflicts and merges folders without deleting untouched destination files", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-ft-q-conflict-"));
  const queueFile = path.join(tmpDir, "queue.json");
  const srcDir = path.join(tmpDir, "src");
  const dstDir = path.join(tmpDir, "dst");
  await fs.mkdir(srcDir);
  await fs.mkdir(dstDir);

  let queue = null;
  try {
    // 3 colliding files in one batch
    for (const name of ["a.txt", "b.txt", "c.txt"]) {
      await fs.writeFile(path.join(srcDir, name), `new-${name}`);
      await fs.writeFile(path.join(dstDir, name), `old-${name}`);
    }

    const registry = new TransportRegistry();
    queue = new TransferQueue({ registry, queueFilePath: queueFile });
    const { jobIds } = queue.enqueue(
      ["a.txt", "b.txt", "c.txt"].map(name => ({
        sourceEndpoint: "local",
        sourcePath: path.join(srcDir, name),
        destEndpoint: "local",
        destDir: dstDir,
        kind: "file"
      })),
      "ask"
    );

    await waitUntil(() => queue.snapshot().jobs[0]?.status === "awaiting_conflict");
    assert.equal(queue.snapshot().summary.hasConflict, true);
    await queue.resolveConflict(jobIds[0], "overwrite", true);

    await waitUntil(() => jobIds.every(id => queue.snapshot().jobs.find(j => j.id === id)?.status === "completed"));
    for (const name of ["a.txt", "b.txt", "c.txt"]) {
      assert.equal(await fs.readFile(path.join(dstDir, name), "utf8"), `new-${name}`);
    }

    // Folder merge preserving keep-me.txt and applying rename to clash.txt
    const folderSrc = path.join(srcDir, "wiki");
    const folderDst = path.join(dstDir, "wiki");
    await fs.mkdir(folderSrc);
    await fs.mkdir(folderDst);
    await fs.writeFile(path.join(folderSrc, "clash.txt"), "incoming-clash");
    await fs.writeFile(path.join(folderSrc, "added.txt"), "brand-new");
    await fs.writeFile(path.join(folderDst, "clash.txt"), "existing-clash");
    await fs.writeFile(path.join(folderDst, "keep-me.txt"), "untouched");

    const { jobIds: folderIds } = queue.enqueue(
      [{ sourceEndpoint: "local", sourcePath: folderSrc, destEndpoint: "local", destDir: dstDir, kind: "dir" }],
      "rename"
    );
    await waitUntil(() => queue.snapshot().jobs.find(j => j.id === folderIds[0])?.status === "completed");
    assert.equal(await fs.readFile(path.join(folderDst, "keep-me.txt"), "utf8"), "untouched");
    assert.equal(await fs.readFile(path.join(folderDst, "clash.txt"), "utf8"), "existing-clash");
    assert.equal(await fs.readFile(path.join(folderDst, "clash (1).txt"), "utf8"), "incoming-clash");
    assert.equal(await fs.readFile(path.join(folderDst, "added.txt"), "utf8"), "brand-new");
  } finally {
    await queue?.flushToDisk().catch(() => {});
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("TransferQueue relays Remote A -> Remote B strictly through RAM with zero local temp files", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-ft-q-relay-"));
  const queueFile = path.join(tmpDir, "queue.json");
  const payload = makeTrickPayload();
  const storeA = new Map([["/a/model.bin", payload]]);
  const storeB = new Map();

  const makeMockRemote = (name, store) => ({
    stat: async p => {
      const buf = store.get(p);
      return buf ? { exists: true, dir: false, size: buf.length, mtime: 1000, mode: 0o644 } : { exists: false };
    },
    list: async (dirPath) => {
      const prefix = dirPath.endsWith("/") ? dirPath : `${dirPath}/`;
      const entries = [];
      for (const [k, v] of store.entries()) {
        if (k.startsWith(prefix)) {
          entries.push({ name: k.slice(prefix.length), dir: false, size: v.length, mtime: 1000, link: false, targetDir: false });
        }
      }
      return { endpoint: name, path: dirPath, parent: "/", entries, truncated: false };
    },
    mkdir: async () => ({ ok: true }),
    remove: async () => ({ ok: true }),
    streamGet: async (req, writableFactory) => {
      const buf = store.get(req.path);
      const w = await writableFactory({ ok: true, size: buf.length, mtime: 1000, mode: 0o644 });
      await new Promise((res, rej) => {
        w.on("finish", res).on("error", rej);
        w.end(buf);
      });
      return { size: buf.length, mtime: 1000, mode: 0o644, sha256: sha256Hex(buf) };
    },
    streamPut: async (req, readable) => {
      const chunks = [];
      for await (const c of readable) chunks.push(Buffer.from(c));
      const full = Buffer.concat(chunks);
      store.set(req.path, full);
      return { ok: true, sha256: sha256Hex(full) };
    },
    recycleDataChannel: async () => {}
  });

  let queue = null;
  try {
    const registry = new TransportRegistry();
    registry.remotes.set("remote-a", makeMockRemote("remote-a", storeA));
    registry.remotes.set("remote-b", makeMockRemote("remote-b", storeB));

    queue = new TransferQueue({ registry, queueFilePath: queueFile });
    const { jobIds } = queue.enqueue(
      [{ sourceEndpoint: "remote-a", sourcePath: "/a/model.bin", destEndpoint: "remote-b", destDir: "/b", kind: "file" }],
      "overwrite"
    );
    await waitUntil(() => queue.snapshot().jobs[0]?.status === "completed");
    assert.equal(sha256Hex(storeB.get("/b/model.bin")), sha256Hex(payload));
    const filesInTmp = await fs.readdir(tmpDir);
    assert.equal(filesInTmp.some(f => f.endsWith(".herdr-part")), false);
    assert.equal(queue.snapshot().jobs[0].direction, "remote-to-remote");
  } finally {
    await queue?.flushToDisk().catch(() => {});
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Daemon HTTP server enforces Bearer auth, supports full createDaemonClient round-trip, and returns 409 when busy", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-ft-http-"));
  const lockfilePath = path.join(tmpDir, "daemon.json");
  const queueFilePath = path.join(tmpDir, "queue.json");
  const srcDir = path.join(tmpDir, "src");
  const dstDir = path.join(tmpDir, "dst");
  await fs.mkdir(srcDir);
  await fs.mkdir(dstDir);
  const payload = crypto.randomBytes(64 * 1024);
  const srcFile = path.join(srcDir, "item.bin");
  await fs.writeFile(srcFile, payload);

  const daemon = await startDaemonServer({ lockfilePath, queueFilePath, idleTimeoutMs: 60_000 });
  try {
    const { port, token } = daemon.lockInfo;
    assert.equal(DAEMON_VERSION, "1.1.0");

    // 401 without Bearer token and with wrong token
    const unauth = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(unauth.status, 401);
    const wrongAuth = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { Authorization: "Bearer wrong-token" }
    });
    assert.equal(wrongAuth.status, 401);

    const client = createDaemonClient({ port, token });
    const h = await client.health();
    assert.equal(h.ok, true);
    assert.equal(h.version, DAEMON_VERSION);

    const sub = path.join(dstDir, "nested");
    await client.mkdir({ endpoint: "local", path: sub });
    const listed = await client.list({ endpoint: "local", path: dstDir, showHidden: true });
    assert.equal(listed.entries.some(e => e.name === "nested" && e.dir), true);

    const { jobIds } = await client.enqueue({
      items: [{ sourceEndpoint: "local", sourcePath: srcFile, destEndpoint: "local", destDir: sub, kind: "file" }],
      conflictPolicy: "overwrite"
    });
    assert.equal(jobIds.length, 1);

    await waitUntil(async () => {
      const snap = await client.queue();
      return snap.jobs.find(j => j.id === jobIds[0])?.status === "completed";
    });

    const copied = path.join(sub, "item.bin");
    const renamed = path.join(sub, "item-renamed.bin");
    await client.rename({ endpoint: "local", from: copied, to: renamed });
    assert.equal(sha256Hex(await fs.readFile(renamed)), sha256Hex(payload));

    await client.remove({ endpoint: "local", paths: [renamed] });
    await assert.rejects(() => fs.stat(renamed));

    // Busy 409 check via mocked queue hasPendingWork
    const origPending = daemon.queue.hasPendingWork.bind(daemon.queue);
    daemon.queue.hasPendingWork = () => true;
    await assert.rejects(() => client.shutdown(false), err => err.status === 409);
    daemon.queue.hasPendingWork = origPending;

    const shut = await client.shutdown(false);
    assert.equal(shut.ok, true);
  } finally {
    await daemon.close().catch(() => {});
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Daemon idle watchdog removes lockfile only when pid and token still match", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-ft-idle-"));
  const lock1 = path.join(tmpDir, "d1.json");
  const lock2 = path.join(tmpDir, "d2.json");

  try {
    const d1 = await startDaemonServer({
      lockfilePath: lock1,
      queueFilePath: path.join(tmpDir, "q1.json"),
      idleTimeoutMs: 120
    });
    await waitUntil(async () => {
      try {
        await fs.stat(lock1);
        return false;
      } catch {
        return true;
      }
    }, 3000, 20);
    await d1.close().catch(() => {});

    // Overwrite lock2 with a different token -> watchdog must NOT remove it
    const d2 = await startDaemonServer({
      lockfilePath: lock2,
      queueFilePath: path.join(tmpDir, "q2.json"),
      idleTimeoutMs: 150
    });
    await fs.writeFile(
      lock2,
      JSON.stringify({ pid: process.pid, port: 12345, token: "newer-daemon-token", version: DAEMON_VERSION })
    );
    await new Promise(r => setTimeout(r, 300));
    const surviving = JSON.parse(await fs.readFile(lock2, "utf8"));
    assert.equal(surviving.token, "newer-daemon-token");
    await d2.close().catch(() => {});
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("CLI --ensure starts detached daemon once and reuses same pid and port on second invocation", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-ft-ensure-"));
  const lockfilePath = path.join(tmpDir, "daemon.json");
  const daemonScript = fileURLToPath(new URL("./transfer-daemon.mjs", import.meta.url));

  const runEnsure = () =>
    new Promise((resolve, reject) => {
      const proc = spawn(process.execPath, [daemonScript, "--ensure", lockfilePath], {
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", d => {
        stdout += d.toString("utf8");
      });
      proc.stderr.on("data", d => {
        stderr += d.toString("utf8");
      });
      proc.on("error", reject);
      proc.on("close", code => {
        if (code !== 0) reject(new Error(`--ensure exited ${code}: ${stderr}`));
        else resolve(JSON.parse(stdout.trim()));
      });
    });

  let info1 = null;
  try {
    info1 = await runEnsure();
    assert.equal(info1.version, DAEMON_VERSION);
    assert.ok(info1.pid > 0 && info1.port > 0 && info1.token.length === 64);

    const info2 = await runEnsure();
    assert.equal(info2.pid, info1.pid);
    assert.equal(info2.port, info1.port);
    assert.equal(info2.token, info1.token);

    const client = createDaemonClient({ port: info1.port, token: info1.token });
    const h = await client.health();
    assert.equal(h.pid, info1.pid);
    await client.shutdown(true);
  } finally {
    if (info1?.pid) {
      try {
        process.kill(info1.pid);
      } catch {
        // already shut down
      }
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        try {
          process.kill(info1.pid, 0);
        } catch (err) {
          if (err?.code === "ESRCH") break;
          break;
        }
        await new Promise(r => setTimeout(r, 25));
      }
    }
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("FramedChannel aborts channel on mid-frame stream failure so SSH Data channel is recycled (Review #3)", async () => {
  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();
  const channel = new FramedChannel(clientToServer, serverToClient);

  const failingReadable = new Readable({
    read() {
      this.push(Buffer.from("partial"));
      this.push(null);
    }
  });

  await assert.rejects(
    () =>
      channel.streamPut(
        { path: "/remote/a.bin", partPath: "/remote/a.bin.herdr-part", offset: 0, size: 1000, mtime: 1000, mode: 0o644 },
        failingReadable,
        { computeSha256: true }
      ),
    /Unexpected EOF/
  );
  assert.ok(channel.abortedErr, "FramedChannel must enter aborted state on mid-frame PUT failure");
});

test("TransferQueue action('retry') preserves .herdr-part resume offset on failed jobs (Review #4)", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-ft-retry-"));
  const queueFile = path.join(tmpDir, "queue.json");
  const srcDir = path.join(tmpDir, "src");
  const dstDir = path.join(tmpDir, "dst");
  await fs.mkdir(srcDir);
  await fs.mkdir(dstDir);
  let queue = null;

  try {
    const payload = crypto.randomBytes(64 * 1024);
    const srcFile = path.join(srcDir, "retry.bin");
    const dstFile = path.join(dstDir, "retry.bin");
    await fs.writeFile(srcFile, payload);
    await fs.writeFile(`${dstFile}.herdr-part`, payload.subarray(0, 16384));

    const offsetsSeen = [];
    const registry = new TransportRegistry();
    const origOpen = registry.local.openReadStream.bind(registry.local);
    registry.local.openReadStream = (p, offset) => {
      offsetsSeen.push(offset);
      if (offsetsSeen.length === 1) {
        return new Readable({
          read() {
            this.destroy(new Error("transient drop"));
          }
        });
      }
      return origOpen(p, offset);
    };

    queue = new TransferQueue({ registry, queueFilePath: queueFile });
    const { jobIds } = queue.enqueue(
      [{ sourceEndpoint: "local", sourcePath: srcFile, destEndpoint: "local", destDir: dstDir, kind: "file" }],
      "overwrite"
    );
    await waitUntil(() => queue.snapshot().jobs[0]?.status === "failed");
    // Re-seed partial bytes after initial drop to verify retry resumes from .herdr-part
    await fs.writeFile(`${dstFile}.herdr-part`, payload.subarray(0, 16384));

    await queue.action("retry", jobIds[0]);
    await waitUntil(() => queue.snapshot().jobs[0]?.status === "completed");
    assert.equal(offsetsSeen[1], 16384);
    assert.equal(sha256Hex(await fs.readFile(dstFile)), sha256Hex(payload));
  } finally {
    await queue?.flushToDisk().catch(() => {});
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("POSIX_SH_FALLBACK executes HOME, MKDIR, PUT, GET, LIST, WALK, STAT, DELETE cleanly under sh (Review #5)", async t => {
  if (process.platform === "win32") {
    t.skip("POSIX_SH_FALLBACK targets POSIX remotes");
    return;
  }
  const shCheck = spawnSync("sh", ["-c", "echo ok"], { encoding: "utf8" });
  if (shCheck.status !== 0) {
    t.skip("POSIX sh not available");
    return;
  }
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-ft-sh-"));
  const child = spawn("sh", ["-c", POSIX_SH_FALLBACK], { stdio: ["pipe", "pipe", "pipe"] });
  try {
    const channel = new FramedChannel(child.stdin, child.stdout);
    const homeRes = await channel.requestJson({ op: "HOME" });
    assert.ok(homeRes.path);

    const sub = path.join(tmpDir, "folder");
    await channel.requestJson({ op: "MKDIR", path: sub });

    const payload = makeTrickPayload();
    const targetFile = path.join(sub, "sh-test.bin");
    const putRes = await channel.streamPut(
      { path: targetFile, partPath: `${targetFile}.herdr-part`, offset: 0, size: payload.length, mtime: 1700000000000, mode: 0o644 },
      chunkedReadable(payload, 3, 19),
      { computeSha256: true }
    );
    assert.equal(putRes.ok, true);

    const got = [];
    const getRes = await channel.streamGet(
      { path: targetFile, offset: 0 },
      () =>
        new Writable({
          write(c, _e, cb) {
            got.push(Buffer.from(c));
            cb();
          }
        })
    );
    assert.deepEqual(Buffer.concat(got), payload);
    assert.equal(getRes.sha256, sha256Hex(payload));

    await fs.writeFile(path.join(sub, ".hidden"), "secret");
    const listNoHidden = await channel.requestJson({ op: "LIST", path: sub, hidden: false });
    assert.equal(listNoHidden.entries.some(e => e.name === ".hidden"), false);
    assert.equal(listNoHidden.entries.some(e => e.name === "sh-test.bin"), true);

    const walkRes = await channel.requestJson({ op: "WALK", path: sub });
    assert.equal(walkRes.files.some(f => f.rel === "sh-test.bin"), true);

    const delRes = await channel.requestJson({ op: "DELETE", paths: [targetFile] });
    assert.equal(delRes.deleted, 1);
    const statAfter = await channel.requestJson({ op: "STAT", path: targetFile });
    assert.equal(statAfter.exists, false);
  } finally {
    child.kill();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("FramedChannel streamGet verifies trailing SHA-256 BEFORE ending writable so Remote->Remote relay does not commit corrupt data (Review #6)", async () => {
  const payload = Buffer.from("corrupt-source-bytes");
  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();
  const channel = new FramedChannel(clientToServer, serverToClient);

  let writableEndedBeforeCheck = false;
  const outPass = new PassThrough();
  outPass.on("error", () => {});
  outPass.on("finish", () => {
    writableEndedBeforeCheck = true;
  });

  clientToServer.once("data", () => {
    serverToClient.write(JSON.stringify({ ok: true, size: payload.length, mtime: 1000, mode: 0o644 }) + "\n");
    serverToClient.write(payload);
    serverToClient.write(JSON.stringify({ ok: true, sha256: "0".repeat(64) }) + "\n");
  });

  await assert.rejects(
    () => channel.streamGet({ path: "/remote/a.bin", offset: 0 }, () => outPass),
    /SHA-256 mismatch/
  );
  assert.equal(writableEndedBeforeCheck, false, "writable must be destroyed, not ended cleanly, when GET SHA-256 fails");
});

test("LocalTransport writeStreamAtomic verifies total part file size on resumed offset > 0 (Review #8)", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-ft-resume-size-"));
  const transport = new LocalTransport();
  try {
    const dest = path.join(tmpDir, "out.bin");
    const part = `${dest}.herdr-part`;
    await fs.writeFile(part, Buffer.alloc(20)); // Truncated partial instead of 100 bytes
    await assert.rejects(
      () =>
        transport.writeStreamAtomic({
          path: dest,
          partPath: part,
          offset: 100,
          size: 50,
          mtime: 1000,
          mode: 0o644,
          readable: Readable.from([Buffer.alloc(50)])
        }),
      /part size mismatch/i
    );
    await assert.rejects(() => fs.stat(dest));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("TransferQueue deletes child .herdr-part when cancelling a paused folder job and persists batch applyAll across reload (Reviews #9 & #10)", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-ft-pause-cancel-"));
  const queueFile = path.join(tmpDir, "queue.json");
  const srcDir = path.join(tmpDir, "src");
  const dstDir = path.join(tmpDir, "dst");
  const folderSrc = path.join(srcDir, "dir");
  await fs.mkdir(folderSrc, { recursive: true });
  await fs.mkdir(dstDir, { recursive: true });
  let queue = null;
  let queue2 = null;

  try {
    const big = crypto.randomBytes(128 * 1024);
    await fs.writeFile(path.join(folderSrc, "partfile.bin"), big);

    const registry = new TransportRegistry();
    let sentFirst = false;
    let releaseRead = null;
    const origOpen = registry.local.openReadStream.bind(registry.local);
    registry.local.openReadStream = (p, offset) => {
      if (p.endsWith("partfile.bin") && offset === 0) {
        let done = false;
        return new Readable({
          read() {
            if (!done) {
              done = true;
              sentFirst = true;
              this.push(big.subarray(0, 16384));
              return;
            }
            releaseRead = () => this.destroy(new Error("paused"));
          }
        });
      }
      return origOpen(p, offset);
    };

    queue = new TransferQueue({ registry, queueFilePath: queueFile });
    const { jobIds } = queue.enqueue(
      [{ sourceEndpoint: "local", sourcePath: folderSrc, destEndpoint: "local", destDir: dstDir, kind: "dir" }],
      "overwrite"
    );
    await waitUntil(() => sentFirst);
    await new Promise(r => setTimeout(r, 30));
    await queue.action("pause", jobIds[0]);
    if (releaseRead) releaseRead();
    await waitUntil(() => queue.snapshot().jobs[0]?.status === "paused");

    const childPart = path.join(dstDir, "dir", "partfile.bin.herdr-part");
    assert.ok((await fs.stat(childPart)).size > 0);
    await queue.action("cancel", jobIds[0]);
    await assert.rejects(() => fs.stat(childPart), "Child .herdr-part must be deleted on cancel of paused folder job");

    // Review #10: batch applyAll persists to remaining queued jobs across reload
    registry.local.openReadStream = origOpen;
    for (const f of ["x.txt", "y.txt"]) {
      await fs.writeFile(path.join(srcDir, f), `new-${f}`);
      await fs.writeFile(path.join(dstDir, f), `old-${f}`);
    }
    const { jobIds: batchIds } = queue.enqueue(
      ["x.txt", "y.txt"].map(f => ({
        sourceEndpoint: "local",
        sourcePath: path.join(srcDir, f),
        destEndpoint: "local",
        destDir: dstDir,
        kind: "file"
      })),
      "ask"
    );
    await waitUntil(() => queue.snapshot().jobs.find(j => j.id === batchIds[0])?.status === "awaiting_conflict");
    await queue.resolveConflict(batchIds[0], "overwrite", true);
    await queue.action("pause", batchIds[1]);
    await queue.flushToDisk();

    queue2 = new TransferQueue({ registry: new TransportRegistry(), queueFilePath: queueFile });
    await queue2.loadFromDisk();
    await queue2.action("resume", batchIds[1]);
    await waitUntil(() => queue2.snapshot().jobs.find(j => j.id === batchIds[1])?.status === "completed");
    assert.equal(await fs.readFile(path.join(dstDir, "y.txt"), "utf8"), "new-y.txt");
  } finally {
    await queue?.flushToDisk().catch(() => {});
    await queue2?.flushToDisk().catch(() => {});
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("REMOTE_AGENT_PY handles resumed PUT (offset > 0) without closed-file error and checks total size", async t => {
  const pyCheck = spawnSync("python3", ["--version"], { encoding: "utf8" });
  if (pyCheck.status !== 0) {
    t.skip("python3 not installed on PATH");
    return;
  }
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-ft-py-resume-"));
  const child = spawn("python3", ["-u", "-c", REMOTE_AGENT_PY], { stdio: ["pipe", "pipe", "pipe"] });
  try {
    const channel = new FramedChannel(child.stdin, child.stdout);
    const full = makeTrickPayload();
    const splitAt = 1024;
    const dest = path.join(tmpDir, "resumed.bin");
    const part = `${dest}.herdr-part`;
    await fs.writeFile(part, full.subarray(0, splitAt));

    const res = await channel.streamPut(
      {
        path: dest,
        partPath: part,
        offset: splitAt,
        size: full.length - splitAt,
        mtime: 1700000000000,
        mode: 0o644
      },
      Readable.from([full.subarray(splitAt)]),
      { computeSha256: false }
    );
    assert.equal(res.ok, true);
    assert.deepEqual(await fs.readFile(dest), full);
  } finally {
    child.kill();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("/fs/rename rejects existing destination with 409 EEXIST unless overwrite is set, while allowing case-only rename", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-ft-rename-409-"));
  const lockfile = path.join(tmpDir, "daemon.lock");
  const queueFile = path.join(tmpDir, "queue.json");
  const daemon = await startDaemonServer({ lockfilePath: lockfile, queueFilePath: queueFile, idleTimeoutMs: 0 });
  try {
    const client = createDaemonClient({ port: daemon.lockInfo.port, token: daemon.lockInfo.token });
    const aPath = path.join(tmpDir, "a.txt");
    const bPath = path.join(tmpDir, "b.txt");
    const cPath = path.join(tmpDir, "c.txt");
    await fs.writeFile(aPath, "alpha");
    await fs.writeFile(bPath, "beta");

    await assert.rejects(
      () => client.rename({ endpoint: "local", from: aPath, to: bPath }),
      err => err?.status === 409 && err?.code === "EEXIST"
    );
    assert.equal(await fs.readFile(aPath, "utf8"), "alpha");
    assert.equal(await fs.readFile(bPath, "utf8"), "beta");

    await client.rename({ endpoint: "local", from: aPath, to: cPath });
    assert.equal(await fs.readFile(cPath, "utf8"), "alpha");
    await assert.rejects(() => fs.stat(aPath));
  } finally {
    await daemon.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("TransferQueue conflictPolicy=rename probes stat() when list() is truncated", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-ft-trunc-rename-"));
  const srcDir = path.join(tmpDir, "src");
  const dstDir = path.join(tmpDir, "dst");
  const queueFile = path.join(tmpDir, "queue.json");
  await fs.mkdir(srcDir, { recursive: true });
  await fs.mkdir(dstDir, { recursive: true });

  let queue;
  try {
    await fs.writeFile(path.join(srcDir, "target.txt"), "new-payload");
    await fs.writeFile(path.join(dstDir, "target.txt"), "orig-0");
    await fs.writeFile(path.join(dstDir, "target (1).txt"), "orig-1");

    const registry = new TransportRegistry();
    const origList = registry.local.list.bind(registry.local);
    registry.local.list = async (dirPath, showHidden) => {
      const res = await origList(dirPath, showHidden);
      if (path.resolve(dirPath) === path.resolve(dstDir)) {
        return {
          ...res,
          truncated: true,
          // Simulate target (1).txt falling beyond the 5,000-entry list cap
          entries: res.entries.filter(e => e.name === "target.txt")
        };
      }
      return res;
    };

    queue = new TransferQueue({ registry, queueFilePath: queueFile });
    const { jobIds } = queue.enqueue(
      [{ sourceEndpoint: "local", sourcePath: path.join(srcDir, "target.txt"), destEndpoint: "local", destDir: dstDir, kind: "file" }],
      "rename"
    );
    await waitUntil(() => queue.snapshot().jobs[0]?.status === "completed");

    assert.equal(await fs.readFile(path.join(dstDir, "target.txt"), "utf8"), "orig-0");
    assert.equal(await fs.readFile(path.join(dstDir, "target (1).txt"), "utf8"), "orig-1");
    assert.equal(await fs.readFile(path.join(dstDir, "target (2).txt"), "utf8"), "new-payload");
  } finally {
    await queue?.flushToDisk().catch(() => {});
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("ensureDaemon returns existing busy lockfile without spawning on HTTP 409 during version mismatch", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-ft-ensure-409-"));
  const lockfile = path.join(tmpDir, "daemon.lock");
  const busyLock = { pid: 424242, port: 59999, token: "busy-tok", version: "0.9.0", startedAt: 1000 };
  await fs.writeFile(lockfile, JSON.stringify(busyLock), "utf8");

  let spawned = false;
  let shutdownCalled = false;
  const fakeFetch = async (url, init = {}) => {
    if (url.endsWith("/health")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, version: "0.9.0" })
      };
    }
    if (url.endsWith("/shutdown")) {
      shutdownCalled = true;
      assert.equal(init.method, "POST");
      return {
        ok: false,
        status: 409,
        json: async () => ({ error: "Transfers are active", code: "BUSY" })
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  try {
    const chosen = await ensureDaemon(lockfile, {
      expectedVersion: "9.9.9",
      fetchImpl: fakeFetch,
      spawnDaemon: () => {
        spawned = true;
      }
    });
    assert.equal(shutdownCalled, true);
    assert.equal(spawned, false);
    assert.deepEqual(chosen, busyLock);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("parseSshTargetArgs splits user@host:port and [ipv6]:port into ssh -p args", () => {
  assert.deepEqual(parseSshTargetArgs("demo@192.0.2.10:2222"), ["-p", "2222", "demo@192.0.2.10"]);
  assert.deepEqual(parseSshTargetArgs("192.0.2.10:2222"), ["-p", "2222", "192.0.2.10"]);
  assert.deepEqual(parseSshTargetArgs("demo@[::1]:2222"), ["-p", "2222", "demo@::1"]);
  assert.deepEqual(parseSshTargetArgs("[::1]:2222"), ["-p", "2222", "::1"]);
  assert.deepEqual(parseSshTargetArgs("ssh://demo@remote-a:2222"), ["ssh://demo@remote-a:2222"]);
  assert.deepEqual(parseSshTargetArgs("remote-a"), ["remote-a"]);
  assert.deepEqual(parseSshTargetArgs("2001:db8::1"), ["2001:db8::1"]);
});

test("buildRemoteBootstrapCandidates produces compact space-free Python commands", () => {
  const pyArg = buildCompressedPythonArg();
  assert.equal(/\s/.test(pyArg), false, "Python -c argument must contain no whitespace");
  const candidates = buildRemoteBootstrapCandidates();
  assert.deepEqual(candidates.map(c => c.id), ["python3", "python", "py3", "posix-sh"]);
  for (const c of candidates.slice(0, 3)) {
    assert.ok(c.command.length < 5000, `${c.id} command too long: ${c.command.length}`);
  }
});

function makeMockProc({ cmd, args, onSpawn }) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const proc = {
    pid: Math.floor(Math.random() * 10000) + 1000,
    cmd,
    args,
    stdin,
    stdout,
    stderr,
    exitCode: null,
    killed: false,
    listeners: new Map(),
    on(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, []);
      this.listeners.get(ev).push(fn);
      return this;
    },
    off(ev, fn) {
      const arr = this.listeners.get(ev) || [];
      this.listeners.set(ev, arr.filter(x => x !== fn));
      return this;
    },
    emit(ev, ...a) {
      for (const fn of this.listeners.get(ev) || []) fn(...a);
    },
    kill() {
      this.killed = true;
      if (this.exitCode === null) this.exitCode = 0;
      stdin.end();
      stdout.end();
      stderr.end();
      this.emit("close", this.exitCode);
    }
  };
  if (onSpawn) onSpawn(proc);
  return proc;
}

test("SshDualChannelTransport falls back python3 -> python, caches candidate, and forwards drives", async () => {
  const spawned = [];
  const spawnImpl = (cmd, args) =>
    makeMockProc({
      cmd,
      args,
      onSpawn: proc => {
        spawned.push(proc);
        const remoteCmd = args[args.length - 1];
        if (remoteCmd.startsWith("python3 ")) {
          queueMicrotask(() => {
            proc.stderr.write("python3: not found\n");
            proc.exitCode = 1;
            proc.stdout.end();
            proc.stderr.end();
            proc.emit("close", 1);
          });
          return;
        }
        proc.stdin.on("data", d => {
          const req = JSON.parse(d.toString("utf8").trim());
          if (req.op === "LIST") {
            proc.stdout.write(
              JSON.stringify({
                ok: true,
                path: "C:\\Users\\demo",
                entries: [],
                truncated: false,
                drives: ["C:\\", "D:\\"]
              }) + "\n"
            );
          } else if (req.op === "HOME") {
            proc.stdout.write(JSON.stringify({ ok: true, path: "C:\\Users\\demo" }) + "\n");
          } else if (req.op === "GET") {
            const payload = Buffer.from("abc");
            proc.stdout.write(JSON.stringify({ ok: true, size: payload.length, mtime: 1000, mode: 420 }) + "\n");
            proc.stdout.write(payload);
            proc.stdout.write(JSON.stringify({ ok: true, sha256: sha256Hex(payload) }) + "\n");
          }
        });
      }
    });

  const transport = new SshDualChannelTransport({ name: "remote-win", target: "demo@192.0.2.10:2222" }, { spawnImpl });
  const listRes = await transport.list("", false);
  assert.deepEqual(listRes.drives, ["C:\\", "D:\\"]);
  assert.equal(listRes.path, "C:\\Users\\demo");
  // Parsed -p 2222 demo@192.0.2.10
  assert.ok(spawned[0].args.includes("-p"));
  assert.ok(spawned[0].args.includes("2222"));
  assert.ok(spawned[0].args.includes("demo@192.0.2.10"));
  assert.equal(spawned.length, 2); // python3 failed, python succeeded

  // Subsequent control call reuses cached python channel
  assert.equal(await transport.home(), "C:\\Users\\demo");
  assert.equal(spawned.length, 2);

  // Data channel uses cached python bootstrap directly
  const got = [];
  await transport.streamGet(
    { path: "C:\\Users\\demo\\a.bin", offset: 0 },
    () =>
      new Writable({
        write(c, _e, cb) {
          got.push(Buffer.from(c));
          cb();
        }
      })
  );
  assert.equal(Buffer.concat(got).toString("utf8"), "abc");
  assert.equal(spawned.length, 3);
  assert.match(spawned[2].args[spawned[2].args.length - 1], /^python -u -c "/);
  await transport.close();
});

test("SshDualChannelTransport surfaces real stderr on early EOF and does not retry on exit 255 or remote agent errors", async () => {
  const spawned255 = [];
  const t255 = new SshDualChannelTransport(
    { name: "remote-win", target: "remote-win" },
    {
      spawnImpl: (cmd, args) =>
        makeMockProc({
          cmd,
          args,
          onSpawn: proc => {
            spawned255.push(proc);
            queueMicrotask(() => {
              proc.stderr.write("Permission denied (publickey).\n");
              proc.stdout.end();
              proc.stderr.end();
              proc.exitCode = 255;
              proc.emit("close", 255);
            });
          }
        })
    }
  );
  await assert.rejects(() => t255.home(), /Permission denied \(publickey\)\./);
  assert.equal(spawned255.length, 1);

  const spawnedAgentErr = [];
  const tAgent = new SshDualChannelTransport(
    { name: "remote-win", target: "remote-win" },
    {
      spawnImpl: (cmd, args) =>
        makeMockProc({
          cmd,
          args,
          onSpawn: proc => {
            spawnedAgentErr.push(proc);
            proc.stdin.on("data", () => {
              proc.stdout.write(JSON.stringify({ ok: false, error: "FileNotFoundError: nope" }) + "\n");
            });
          }
        })
    }
  );
  await assert.rejects(() => tAgent.list("C:\\missing"), /FileNotFoundError: nope/);
  assert.equal(spawnedAgentErr.length, 1);
  await tAgent.close();
});

test("REMOTE_AGENT_PY on Windows returns drives on LIST and normalizes bare drive root", async t => {
  if (process.platform !== "win32") {
    t.skip("Windows-specific REMOTE_AGENT_PY test");
    return;
  }
  const pyCheck = spawnSync("python", ["--version"], { encoding: "utf8" });
  if (pyCheck.status !== 0) {
    t.skip("python not installed on PATH");
    return;
  }
  const child = spawn("python", ["-u", "-c", REMOTE_AGENT_PY], { stdio: ["pipe", "pipe", "pipe"] });
  try {
    const channel = new FramedChannel(child.stdin, child.stdout);
    const res = await channel.requestJson({ op: "LIST", path: "C:", hidden: false });
    assert.equal(res.ok, true);
    assert.equal(res.path, "C:\\");
    assert.ok(Array.isArray(res.drives) && res.drives.length > 0);
    assert.ok(res.drives.some(d => d.toUpperCase() === "C:\\"));
  } finally {
    child.kill();
  }
});

test("HcViaTransport passes -i for stdin commands and falls back from python3 to python", async () => {
  const calls = [];
  const transport = new HcViaTransport(
    { name: "remote-via", target: "remote-via", via: true },
    {
      spawnImpl: (cmd, args) => {
        calls.push({ cmd, args });
        return makeMockProc({
          cmd,
          args,
          onSpawn: proc => {
            if (args.includes("python3")) {
              queueMicrotask(() => {
                proc.stderr.write("python3: command not found\n");
                proc.exitCode = 127;
                proc.stdout.end();
                proc.stderr.end();
                proc.emit("close", 127);
              });
              return;
            }
            if (!args.includes("-i")) {
              queueMicrotask(() => {
                proc.stdout.write(sha256Hex(Buffer.from("hi")) + "\n");
                proc.exitCode = 0;
                proc.stdout.end();
                proc.emit("close", 0);
              });
              return;
            }
            const stdinChunks = [];
            proc.stdin.on("data", d => stdinChunks.push(d));
            proc.stdin.on("end", () => {
              const raw = Buffer.concat(stdinChunks).toString("utf8").trim();
              if (raw.startsWith("{")) {
                const req = JSON.parse(raw);
                if (req.op === "HOME") {
                  proc.stdout.write(JSON.stringify({ ok: true, path: "/home/demo" }) + "\n");
                }
              }
              proc.exitCode = 0;
              proc.stdout.end();
              proc.emit("close", 0);
            });
          }
        });
      }
    }
  );

  assert.equal(await transport.home(), "/home/demo");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].args.includes("-i"), true);
  assert.equal(calls[1].args.includes("-i"), true);
  assert.equal(calls[1].args.includes("python"), true);

  const putRes = await transport.streamPut(
    { path: "/home/demo/hi.txt", partPath: "/home/demo/hi.txt.herdr-part", offset: 0, size: 2, mtime: 1000, mode: 0o644 },
    Readable.from([Buffer.from("hi")]),
    { computeSha256: true }
  );
  assert.equal(putRes.ok, true);
  assert.equal(calls[2].args.includes("-i"), true);
  assert.equal(calls[2].args.includes("python"), true);
});
