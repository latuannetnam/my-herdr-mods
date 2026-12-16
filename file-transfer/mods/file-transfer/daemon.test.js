import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { PassThrough, Readable, Writable } from "node:stream";
import {
  CHUNK_SIZE,
  REMOTE_AGENT_PY,
  buildRemoteBootstrapCommand,
  createHashCounterTransform,
  FramedChannel
} from "./daemon/framing.mjs";
import {
  LocalTransport,
  SshDualChannelTransport,
  HcViaTransport,
  TransportRegistry
} from "./daemon/transports.mjs";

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
    assert.match(buildRemoteBootstrapCommand(), /command -v python3/);
  } finally {
    child.kill();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("LocalTransport list() caps at 5000 entries, marks symlinks, and survives dangling symlinks", async () => {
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
    await fs.symlink(targetSub, path.join(linkDir, "sub-link"));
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
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("LocalTransport walk() skips symlinks while preserving empty dirs, Unicode, spaces, and quotes; stat() dereferences direct symlink", async () => {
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
    await fs.symlink(external, path.join(src, "skip-me-link"));

    const walkRes = await transport.walk(src);
    assert.equal(walkRes.skippedSymlinks >= 1, true);
    assert.equal(walkRes.dirs.includes("empty-dir"), true);
    assert.equal(walkRes.files.some(f => f.rel === "tiếng-việt.bin"), true);
    assert.equal(walkRes.files.some(f => f.rel === "nested/it's (1).txt"), true);
    assert.equal(walkRes.files.some(f => f.rel === "skip-me-link"), false);

    const directStat = await transport.stat(path.join(src, "skip-me-link"));
    assert.equal(directStat.exists, true);
    assert.equal(directStat.dir, false);
    assert.equal(directStat.size, 123);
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
