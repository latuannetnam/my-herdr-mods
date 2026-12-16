import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { createDaemonClient } from "./daemon-client.js";
import { startDaemonServer } from "./transfer-daemon.mjs";
import { isWindowsPath, joinEndpointPath } from "./helpers.js";

function sha256Buf(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

async function sha256LocalFile(filePath) {
  const buf = await fs.readFile(filePath);
  return sha256Buf(buf);
}

async function sha256RemoteFile(transport, remotePath) {
  const hash = crypto.createHash("sha256");
  await transport.streamGet({ path: remotePath, offset: 0 }, () =>
    new Writable({
      write(chunk, _enc, cb) {
        hash.update(chunk);
        cb();
      }
    })
  );
  return hash.digest("hex");
}

function parseArgs(argv) {
  const opts = {
    remoteA: process.env.HERDR_E2E_REMOTE_A || null,
    remoteB: process.env.HERDR_E2E_REMOTE_B || null,
    singleRemote: false
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--remote-a" && argv[i + 1]) opts.remoteA = argv[++i];
    else if (a === "--remote-b" && argv[i + 1]) opts.remoteB = argv[++i];
    else if (a === "--single-remote") opts.singleRemote = true;
  }
  return opts;
}

async function waitForJob(client, jobId, predicate, timeoutMs = 120_000, stepMs = 50) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const snap = await client.queue();
    const job = snap.jobs.find(j => j.id === jobId);
    if (job && predicate(job, snap)) return job;
    await new Promise(r => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const runId = `${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
  const localRoot = path.join(os.tmpdir(), `herdr-ft-e2e-${runId}`);
  await fs.mkdir(localRoot, { recursive: true });

  const lockfilePath = path.join(localRoot, "daemon.json");
  const queueFilePath = path.join(localRoot, "queue.json");
  const daemon = await startDaemonServer({ lockfilePath, queueFilePath, idleTimeoutMs: 300_000 });
  const client = createDaemonClient({ port: daemon.lockInfo.port, token: daemon.lockInfo.token });

  const cleanupTargets = [];

  try {
    const { machines } = await client.machines(true);
    const connected = (machines || []).filter(m => m.state === "connected");
    const remoteA = opts.remoteA || connected[0]?.name || null;
    const remoteB = opts.remoteB || connected.find(m => m.name !== remoteA)?.name || null;

    if (!remoteA) {
      throw new Error("No connected Herdr remote machine found via hc machine ls --json");
    }
    if (!opts.singleRemote && !remoteB) {
      throw new Error("Need 2 connected remotes for Scenario 3 (or pass --single-remote)");
    }

    console.log(`Discovered remotes: remoteA=${remoteA}${remoteB ? `, remoteB=${remoteB}` : " (single-remote mode)"}`);

    const makeRemoteRoot = async endpoint => {
      const tr = await daemon.registry.get(endpoint);
      const homeDir = await tr.home();
      const base = isWindowsPath(homeDir) ? joinEndpointPath(homeDir, `herdr-ft-e2e-${runId}`, endpoint) : `/tmp/herdr-ft-e2e-${runId}`;
      await tr.mkdir(base);
      cleanupTargets.push({ tr, base });
      return { tr, base };
    };

    const rA = await makeRemoteRoot(remoteA);
    const rB = remoteB ? await makeRemoteRoot(remoteB) : null;

    // Shared test fixtures (~10 MB binary + tricky nested folder)
    const bigSize = 10 * 1024 * 1024 + 313;
    const bigBuf = Buffer.concat([
      Buffer.from('\x00\x0a{"ok":false}\n', "utf8"),
      crypto.randomBytes(bigSize - 16)
    ]);
    const bigHash = sha256Buf(bigBuf);

    const localSrc = path.join(localRoot, "src");
    const localTreeSrc = path.join(localSrc, "wiki-tree");
    await fs.mkdir(path.join(localTreeSrc, "empty-dir"), { recursive: true });
    await fs.mkdir(path.join(localTreeSrc, "sub"), { recursive: true });
    const localBig = path.join(localSrc, "payload-10mb.bin");
    await fs.writeFile(localBig, bigBuf);
    await fs.writeFile(path.join(localTreeSrc, "tiếng-việt.bin"), Buffer.from([0, 1, 2, 255, 10]));
    await fs.writeFile(path.join(localTreeSrc, "my file (1).bin"), Buffer.from("spaces-and-parens"));
    await fs.writeFile(path.join(localTreeSrc, "sub", "it's.txt"), "quote-safe");

    // 1. Local -> remoteA
    {
      const dstA = joinEndpointPath(rA.base, "s1-up", remoteA);
      await client.mkdir({ endpoint: remoteA, path: dstA });
      const { jobIds } = await client.enqueue({
        items: [
          { sourceEndpoint: "local", sourcePath: localBig, destEndpoint: remoteA, destDir: dstA, kind: "file" },
          { sourceEndpoint: "local", sourcePath: localTreeSrc, destEndpoint: remoteA, destDir: dstA, kind: "dir" }
        ],
        conflictPolicy: "overwrite"
      });
      for (const id of jobIds) {
        const j = await waitForJob(client, id, x => x.status === "completed" || x.status === "failed");
        assert.equal(j.status, "completed", j.error || "Scenario 1 job failed");
      }
      const remoteBig = joinEndpointPath(dstA, "payload-10mb.bin", remoteA);
      assert.equal(await sha256RemoteFile(rA.tr, remoteBig), bigHash);
      const walkA = await rA.tr.walk(joinEndpointPath(dstA, "wiki-tree", remoteA));
      assert.equal(walkA.dirs.includes("empty-dir"), true);
      assert.equal(walkA.files.some(f => f.rel === "tiếng-việt.bin"), true);
      assert.equal(walkA.files.some(f => f.rel === "my file (1).bin"), true);
      assert.equal(walkA.files.some(f => f.rel === "sub/it's.txt"), true);
      console.log("PASS Scenario 1: Local -> remoteA (10 MB + Unicode/spaces/quotes/empty-dir)");
    }

    // 2. remoteA -> Local
    {
      const srcADir = joinEndpointPath(rA.base, "s1-up", remoteA);
      const localDown = path.join(localRoot, "s2-down");
      await fs.mkdir(localDown, { recursive: true });
      const { jobIds } = await client.enqueue({
        items: [
          { sourceEndpoint: remoteA, sourcePath: joinEndpointPath(srcADir, "payload-10mb.bin", remoteA), destEndpoint: "local", destDir: localDown, kind: "file" },
          { sourceEndpoint: remoteA, sourcePath: joinEndpointPath(srcADir, "wiki-tree", remoteA), destEndpoint: "local", destDir: localDown, kind: "dir" }
        ],
        conflictPolicy: "overwrite"
      });
      for (const id of jobIds) {
        const j = await waitForJob(client, id, x => x.status === "completed" || x.status === "failed");
        assert.equal(j.status, "completed", j.error || "Scenario 2 job failed");
      }
      assert.equal(await sha256LocalFile(path.join(localDown, "payload-10mb.bin")), bigHash);
      const localWalk = await daemon.registry.local.walk(path.join(localDown, "wiki-tree"));
      assert.equal(localWalk.dirs.includes("empty-dir"), true);
      assert.equal(localWalk.files.some(f => f.rel === "tiếng-việt.bin"), true);
      console.log("PASS Scenario 2: remoteA -> Local (10 MB + nested folder)");
    }

    // 3. remoteA <-> remoteB (RAM relay, 0 temp files in os.tmpdir())
    if (rB) {
      const tmpBefore = new Set(await fs.readdir(os.tmpdir()));
      const srcADir = joinEndpointPath(rA.base, "s1-up", remoteA);
      const dstBDir = joinEndpointPath(rB.base, "s3-a-to-b", remoteB);
      const dstABack = joinEndpointPath(rA.base, "s3-b-to-a", remoteA);
      await client.mkdir({ endpoint: remoteB, path: dstBDir });
      await client.mkdir({ endpoint: remoteA, path: dstABack });

      const { jobIds: abIds } = await client.enqueue({
        items: [
          { sourceEndpoint: remoteA, sourcePath: joinEndpointPath(srcADir, "payload-10mb.bin", remoteA), destEndpoint: remoteB, destDir: dstBDir, kind: "file" },
          { sourceEndpoint: remoteA, sourcePath: joinEndpointPath(srcADir, "wiki-tree", remoteA), destEndpoint: remoteB, destDir: dstBDir, kind: "dir" }
        ],
        conflictPolicy: "overwrite"
      });
      for (const id of abIds) {
        const j = await waitForJob(client, id, x => x.status === "completed" || x.status === "failed");
        assert.equal(j.status, "completed", j.error || "Scenario 3 A->B failed");
      }
      assert.equal(await sha256RemoteFile(rB.tr, joinEndpointPath(dstBDir, "payload-10mb.bin", remoteB)), bigHash);

      const { jobIds: baIds } = await client.enqueue({
        items: [
          { sourceEndpoint: remoteB, sourcePath: joinEndpointPath(dstBDir, "payload-10mb.bin", remoteB), destEndpoint: remoteA, destDir: dstABack, kind: "file" }
        ],
        conflictPolicy: "overwrite"
      });
      const jBack = await waitForJob(client, baIds[0], x => x.status === "completed" || x.status === "failed");
      assert.equal(jBack.status, "completed", jBack.error || "Scenario 3 B->A failed");
      assert.equal(await sha256RemoteFile(rA.tr, joinEndpointPath(dstABack, "payload-10mb.bin", remoteA)), bigHash);

      const tmpAfter = await fs.readdir(os.tmpdir());
      const newPartFiles = tmpAfter.filter(n => !tmpBefore.has(n) && n.includes("herdr-part"));
      assert.equal(newPartFiles.length, 0);
      console.log("PASS Scenario 3: remoteA <-> remoteB RAM relay (0 local temp files)");
    } else {
      console.log("SKIP Scenario 3: --single-remote passed");
    }

    // 4. Real-machine Pause / Resume (non-vacuous: retries at 64 MB if 24 MB completes before pause)
    let cancelPayloadPath = null;
    {
      let pausedBytes = null;
      let passedPauseResume = false;
      for (const sizeMb of [24, 64]) {
        const prSize = sizeMb * 1024 * 1024;
        const prBuf = crypto.randomBytes(prSize);
        const prHash = sha256Buf(prBuf);
        const prName = `pause-${sizeMb}mb.bin`;
        const prLocal = path.join(localSrc, prName);
        cancelPayloadPath = prLocal;
        await fs.writeFile(prLocal, prBuf);
        const dstPause = joinEndpointPath(rA.base, `s4-pause-${sizeMb}mb`, remoteA);
        await client.mkdir({ endpoint: remoteA, path: dstPause });

        const { jobIds } = await client.enqueue({
          items: [{ sourceEndpoint: "local", sourcePath: prLocal, destEndpoint: remoteA, destDir: dstPause, kind: "file" }],
          conflictPolicy: "overwrite"
        });
        const jobId = jobIds[0];
        const running = await waitForJob(
          client,
          jobId,
          j => (j.status === "running" && j.transferredBytes > 0) || j.status === "completed",
          60_000,
          10
        );
        if (running.status === "completed") {
          continue;
        }
        await client.queueAction({ action: "pause", jobId });
        const afterPause = await waitForJob(
          client,
          jobId,
          j => j.status === "paused" || j.status === "completed",
          30_000,
          20
        );
        if (afterPause.status === "completed") {
          continue;
        }
        assert.equal(afterPause.status, "paused");
        pausedBytes = afterPause.transferredBytes;

        const destFile = joinEndpointPath(dstPause, prName, remoteA);
        const partStat = await rA.tr.stat(`${destFile}.herdr-part`);
        assert.equal(partStat.exists, true, "Expected .herdr-part to exist on remote while paused");
        const finalStat = await rA.tr.stat(destFile);
        assert.equal(finalStat.exists, false, "Expected final destination absent while paused");

        await client.queueAction({ action: "resume", jobId });
        const done = await waitForJob(client, jobId, j => j.status === "completed" || j.status === "failed");
        assert.equal(done.status, "completed", done.error || "Pause/Resume job failed");
        assert.equal(await sha256RemoteFile(rA.tr, destFile), prHash);
        const partAfter = await rA.tr.stat(`${destFile}.herdr-part`);
        assert.equal(partAfter.exists, false);
        passedPauseResume = true;
        break;
      }
      assert.equal(passedPauseResume, true, "Transfer completed too fast at 24 MB and 64 MB to exercise real Pause/Resume");
      console.log(`PASS Scenario 4: Real-machine Pause / Resume (paused at ${pausedBytes} bytes)`);
    }

    // 5. Real-machine Cancel (non-vacuous: retries at 64 MB if initial payload completes before cancel)
    {
      let cancelledBytes = null;
      let passedCancel = false;
      const cancelName64 = path.join(localSrc, "cancel-64mb.bin");
      const candidates = [cancelPayloadPath || path.join(localSrc, "pause-24mb.bin"), cancelName64];
      for (const candidatePath of candidates) {
        if (candidatePath === cancelName64) {
          await fs.writeFile(cancelName64, crypto.randomBytes(64 * 1024 * 1024));
        }
        const cancelName = path.basename(candidatePath);
        const dstCancel = joinEndpointPath(rA.base, `s5-cancel-${cancelName}`, remoteA);
        await client.mkdir({ endpoint: remoteA, path: dstCancel });
        const { jobIds } = await client.enqueue({
          items: [{ sourceEndpoint: "local", sourcePath: candidatePath, destEndpoint: remoteA, destDir: dstCancel, kind: "file" }],
          conflictPolicy: "overwrite"
        });
        const jobId = jobIds[0];
        const mid = await waitForJob(
          client,
          jobId,
          j => (j.status === "running" && j.transferredBytes > 0) || j.status === "completed",
          60_000,
          10
        );
        if (mid.status === "completed") {
          continue;
        }
        await client.queueAction({ action: "cancel", jobId });
        const afterCancel = await waitForJob(
          client,
          jobId,
          j => j.status === "cancelled" || j.status === "completed",
          30_000,
          20
        );
        if (afterCancel.status === "completed") {
          continue;
        }
        assert.equal(afterCancel.status, "cancelled");
        cancelledBytes = afterCancel.transferredBytes;
        const destFile = joinEndpointPath(dstCancel, cancelName, remoteA);
        assert.equal((await rA.tr.stat(`${destFile}.herdr-part`)).exists, false);
        assert.equal((await rA.tr.stat(destFile)).exists, false);
        passedCancel = true;
        break;
      }
      assert.equal(passedCancel, true, "Transfer completed too fast to exercise real Cancel");
      console.log(`PASS Scenario 5: Real-machine Cancel cleanup (cancelled at ${cancelledBytes} bytes)`);
    }

    // 6. Real-machine Conflicts (overwrite, skip, rename, ask+applyAll) & Folder Merge
    {
      const cSrc = path.join(localSrc, "conflicts");
      const fSrc = path.join(cSrc, "merge-dir");
      await fs.mkdir(fSrc, { recursive: true });
      await fs.writeFile(path.join(cSrc, "ow.txt"), "new-ow");
      await fs.writeFile(path.join(cSrc, "sk.txt"), "new-sk");
      await fs.writeFile(path.join(cSrc, "rn.txt"), "new-rn");
      await fs.writeFile(path.join(cSrc, "ask1.txt"), "new-ask1");
      await fs.writeFile(path.join(cSrc, "ask2.txt"), "new-ask2");
      await fs.writeFile(path.join(fSrc, "clash.txt"), "new-clash");
      await fs.writeFile(path.join(fSrc, "fresh.txt"), "new-fresh");

      const dstC = joinEndpointPath(rA.base, "s6-conflicts", remoteA);
      const dstF = joinEndpointPath(dstC, "merge-dir", remoteA);
      await client.mkdir({ endpoint: remoteA, path: dstF });

      const seedFile = async (rel, text) => {
        const p = joinEndpointPath(dstC, rel, remoteA);
        const buf = Buffer.from(text, "utf8");
        await rA.tr.streamPut(
          { path: p, partPath: `${p}.herdr-part`, offset: 0, size: buf.length, mtime: Date.now(), mode: 0o644 },
          PassThrough.from([buf]),
          { computeSha256: true }
        );
      };
      await seedFile("ow.txt", "old-ow");
      await seedFile("sk.txt", "old-sk");
      await seedFile("rn.txt", "old-rn");
      await seedFile("ask1.txt", "old-ask1");
      await seedFile("ask2.txt", "old-ask2");
      await seedFile("merge-dir/clash.txt", "old-clash");
      await seedFile("merge-dir/keep-me.txt", "untouched");

      const runOne = async (file, policy) => {
        const { jobIds } = await client.enqueue({
          items: [{ sourceEndpoint: "local", sourcePath: path.join(cSrc, file), destEndpoint: remoteA, destDir: dstC, kind: "file" }],
          conflictPolicy: policy
        });
        const done = await waitForJob(client, jobIds[0], j => j.status === "completed" || j.status === "failed");
        assert.equal(done.status, "completed");
      };

      await runOne("ow.txt", "overwrite");
      await runOne("sk.txt", "skip");
      await runOne("rn.txt", "rename");

      assert.equal(await sha256RemoteFile(rA.tr, joinEndpointPath(dstC, "ow.txt", remoteA)), sha256Buf(Buffer.from("new-ow")));
      assert.equal(await sha256RemoteFile(rA.tr, joinEndpointPath(dstC, "sk.txt", remoteA)), sha256Buf(Buffer.from("old-sk")));
      assert.equal(await sha256RemoteFile(rA.tr, joinEndpointPath(dstC, "rn (1).txt", remoteA)), sha256Buf(Buffer.from("new-rn")));

      // Ask + applyAll
      const { jobIds: askIds } = await client.enqueue({
        items: [
          { sourceEndpoint: "local", sourcePath: path.join(cSrc, "ask1.txt"), destEndpoint: remoteA, destDir: dstC, kind: "file" },
          { sourceEndpoint: "local", sourcePath: path.join(cSrc, "ask2.txt"), destEndpoint: remoteA, destDir: dstC, kind: "file" }
        ],
        conflictPolicy: "ask"
      });
      await waitForJob(client, askIds[0], j => j.status === "awaiting_conflict");
      await client.resolveConflict({ jobId: askIds[0], resolution: "overwrite", applyAll: true });
      for (const id of askIds) {
        const j = await waitForJob(client, id, x => x.status === "completed" || x.status === "failed");
        assert.equal(j.status, "completed");
      }
      assert.equal(await sha256RemoteFile(rA.tr, joinEndpointPath(dstC, "ask1.txt", remoteA)), sha256Buf(Buffer.from("new-ask1")));
      assert.equal(await sha256RemoteFile(rA.tr, joinEndpointPath(dstC, "ask2.txt", remoteA)), sha256Buf(Buffer.from("new-ask2")));

      // Folder merge
      const { jobIds: mergeIds } = await client.enqueue({
        items: [{ sourceEndpoint: "local", sourcePath: fSrc, destEndpoint: remoteA, destDir: dstC, kind: "dir" }],
        conflictPolicy: "rename"
      });
      const mDone = await waitForJob(client, mergeIds[0], j => j.status === "completed" || j.status === "failed");
      assert.equal(mDone.status, "completed");
      assert.equal(await sha256RemoteFile(rA.tr, joinEndpointPath(dstF, "keep-me.txt", remoteA)), sha256Buf(Buffer.from("untouched")));
      assert.equal(await sha256RemoteFile(rA.tr, joinEndpointPath(dstF, "clash (1).txt", remoteA)), sha256Buf(Buffer.from("new-clash")));
      assert.equal(await sha256RemoteFile(rA.tr, joinEndpointPath(dstF, "fresh.txt", remoteA)), sha256Buf(Buffer.from("new-fresh")));
      console.log("PASS Scenario 6: Real-machine Conflicts & Folder Merge");
    }
  } finally {
    for (const { tr, base } of cleanupTargets) {
      await tr.remove([base]).catch(() => {});
    }
    await client.shutdown(true).catch(() => {});
    await daemon.close().catch(() => {});
    await fs.rm(localRoot, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
