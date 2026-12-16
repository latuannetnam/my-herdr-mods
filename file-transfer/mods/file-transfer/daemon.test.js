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
