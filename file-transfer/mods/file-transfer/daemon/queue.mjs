import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { CHUNK_SIZE } from "./framing.mjs";
import {
  isWindowsPath,
  joinEndpointPath,
  parentEndpointPath,
  basenameEndpointPath,
  nextConflictName,
  isSelfOrDescendant
} from "../helpers.js";

function computeDirection(sourceEndpoint, destEndpoint) {
  if (sourceEndpoint === "local" && destEndpoint === "local") return "local-to-local";
  if (sourceEndpoint === "local" && destEndpoint !== "local") return "upload";
  if (sourceEndpoint !== "local" && destEndpoint === "local") return "download";
  return "remote-to-remote";
}

function serializeJobForDisk(job) {
  const copy = { ...job };
  delete copy._completedRelSet;
  return copy;
}

export class TransferQueue {
  constructor({ registry, queueFilePath, maxHistory = 50 }) {
    this.registry = registry;
    this.queueFilePath = queueFilePath;
    this.maxHistory = maxHistory;
    this.jobs = [];
    this.nextSeq = 1;
    this.eventSeq = 0;
    this.recentEvents = [];
    this.batchApplyAll = new Map();
    this.conflictWaiters = new Map();
    this.activeControl = null;
    this.processing = false;
    this.lastFlushAt = 0;
    this._flushChain = Promise.resolve();
  }

  async loadFromDisk() {
    if (!this.queueFilePath) return;
    let raw;
    try {
      raw = await fsp.readFile(this.queueFilePath, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return;
      throw err;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const loadedJobs = Array.isArray(parsed?.jobs) ? parsed.jobs : [];
    const reconciled = loadedJobs.map(job => {
      const copy = { ...job };
      if (copy.status === "running" || copy.status === "scanning") {
        copy.status = "paused";
        copy.resumeFromPart = true;
        copy.speedBps = 0;
      }
      if (Array.isArray(copy.completedRels)) {
        copy._completedRelSet = new Set(copy.completedRels);
      }
      return copy;
    });
    this.jobs = this._trimHistory(reconciled);
    if (Number.isFinite(parsed?.nextSeq) && parsed.nextSeq > this.nextSeq) {
      this.nextSeq = parsed.nextSeq;
    }
  }

  _trimHistory(list) {
    const finished = [];
    for (let i = 0; i < list.length; i += 1) {
      const j = list[i];
      if (j.status === "completed" || j.status === "cancelled") {
        finished.push({ idx: i, ts: j.finishedAt ?? j.startedAt ?? 0 });
      }
    }
    if (finished.length <= this.maxHistory) return list;
    finished.sort((a, b) => a.ts - b.ts || a.idx - b.idx);
    const dropSet = new Set(finished.slice(0, finished.length - this.maxHistory).map(x => x.idx));
    return list.filter((_, i) => !dropSet.has(i));
  }

  flushToDisk() {
    if (!this.queueFilePath) return Promise.resolve();
    this.jobs = this._trimHistory(this.jobs);
    const payload = JSON.stringify(
      {
        nextSeq: this.nextSeq,
        jobs: this.jobs.map(serializeJobForDisk)
      },
      null,
      2
    );
    const run = this._flushChain.then(async () => {
      const dir = path.dirname(this.queueFilePath);
      if (dir) await fsp.mkdir(dir, { recursive: true });
      const tmp = `${this.queueFilePath}.tmp-${process.pid}`;
      await fsp.writeFile(tmp, payload, "utf8");
      await fsp.rename(tmp, this.queueFilePath);
      this.lastFlushAt = Date.now();
    });
    this._flushChain = run.catch(() => {});
    return run;
  }

  _maybeFlush(immediate = false) {
    if (!this.queueFilePath) return;
    const now = Date.now();
    if (immediate || now - this.lastFlushAt >= 1000) {
      this.lastFlushAt = now;
      this.flushToDisk().catch(() => {});
    }
  }

  hasPendingWork() {
    return this.jobs.some(
      j => j.status === "running" || j.status === "scanning" || j.status === "queued" || j.status === "awaiting_conflict"
    );
  }

  enqueue(items, conflictPolicy = "ask") {
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error("enqueue requires at least one item");
    }
    const validPolicies = new Set(["ask", "overwrite", "skip", "rename"]);
    const policy = validPolicies.has(conflictPolicy) ? conflictPolicy : "ask";

    for (const item of items) {
      if (!item?.sourceEndpoint || !item?.sourcePath || !item?.destEndpoint || !item?.destDir) {
        throw new Error("Invalid enqueue item: sourceEndpoint, sourcePath, destEndpoint, destDir are required");
      }
      if (item.sourceEndpoint === item.destEndpoint) {
        const isWin = isWindowsPath(item.sourcePath) || isWindowsPath(item.destDir);
        if (isSelfOrDescendant(item.sourcePath, item.destDir, isWin)) {
          throw new Error(`Cannot copy "${item.sourcePath}" into itself or its descendant "${item.destDir}"`);
        }
      }
    }

    const batchId = `batch_${this.nextSeq++}`;
    const jobIds = [];
    for (const item of items) {
      const id = `job_${this.nextSeq++}`;
      const name = basenameEndpointPath(item.sourcePath);
      const destPath = joinEndpointPath(item.destDir, name, item.destEndpoint);
      const job = {
        id,
        batchId,
        direction: computeDirection(item.sourceEndpoint, item.destEndpoint),
        sourceEndpoint: item.sourceEndpoint,
        destEndpoint: item.destEndpoint,
        sourcePath: item.sourcePath,
        destDir: item.destDir,
        destPath,
        kind: item.kind === "dir" ? "dir" : item.kind === "auto" ? "auto" : "file",
        status: "queued",
        conflictPolicy: policy,
        totalBytes: 0,
        transferredBytes: 0,
        totalFiles: item.kind === "dir" ? 0 : 1,
        completedFiles: 0,
        skippedFiles: 0,
        skippedSymlinks: 0,
        speedBps: 0,
        startedAt: null,
        elapsedMs: 0,
        currentFile: null,
        conflict: null,
        error: null,
        resumeFromPart: false,
        currentPartPath: null,
        completedRels: [],
        _completedRelSet: new Set()
      };
      this.jobs.push(job);
      jobIds.push(id);
    }

    this._maybeFlush(true);
    this._kick();
    return { jobIds };
  }

  async resolveConflict(jobId, resolution, applyAll = false) {
    const valid = new Set(["overwrite", "skip", "rename"]);
    if (!valid.has(resolution)) {
      throw new Error(`Invalid conflict resolution: ${resolution}`);
    }
    const job = this.jobs.find(j => j.id === jobId);
    if (!job) throw new Error(`Job not found: ${jobId}`);
    if (applyAll) {
      job.conflictPolicy = resolution;
      if (job.batchId) {
        this.batchApplyAll.set(job.batchId, resolution);
        for (const j of this.jobs) {
          if (
            j.batchId === job.batchId &&
            j.status !== "completed" &&
            j.status !== "cancelled"
          ) {
            j.conflictPolicy = resolution;
          }
        }
      }
    }
    const waiter = this.conflictWaiters.get(jobId);
    if (waiter) {
      this.conflictWaiters.delete(jobId);
      waiter(resolution);
    }
    this._maybeFlush(true);
  }

  async action(actionName, jobId) {
    const findJob = () => {
      const j = this.jobs.find(x => x.id === jobId);
      if (!j) throw new Error(`Job not found: ${jobId}`);
      return j;
    };

    switch (actionName) {
      case "pause": {
        const job = findJob();
        if (this.activeControl?.jobId === job.id) {
          this.activeControl.pauseRequested = true;
          this.activeControl.aborted = true;
          if (typeof this.activeControl.abortStream === "function") {
            this.activeControl.abortStream();
          }
          const waiter = this.conflictWaiters.get(job.id);
          if (waiter) {
            this.conflictWaiters.delete(job.id);
            waiter("__paused__");
          }
          await this.registry.recycleDataChannel(job.sourceEndpoint);
          await this.registry.recycleDataChannel(job.destEndpoint);
        } else if (job.status === "queued" || job.status === "awaiting_conflict") {
          job.status = "paused";
          job.speedBps = 0;
          const waiter = this.conflictWaiters.get(job.id);
          if (waiter) {
            this.conflictWaiters.delete(job.id);
            waiter("__paused__");
          }
        }
        this._maybeFlush(true);
        return;
      }
      case "resume": {
        const job = findJob();
        if (job.status === "paused" || job.status === "failed") {
          job.status = "queued";
          job.error = null;
          job.resumeFromPart = true;
          this._maybeFlush(true);
          this._kick();
        }
        return;
      }
      case "retry": {
        const job = findJob();
        if (job.status === "failed" || job.status === "cancelled") {
          const wasFailed = job.status === "failed";
          job.status = "queued";
          job.error = null;
          job.resumeFromPart = wasFailed;
          this._maybeFlush(true);
          this._kick();
        }
        return;
      }
      case "cancel": {
        const job = findJob();
        if (this.activeControl?.jobId === job.id) {
          this.activeControl.cancelRequested = true;
          this.activeControl.aborted = true;
          if (typeof this.activeControl.abortStream === "function") {
            this.activeControl.abortStream();
          }
          const waiter = this.conflictWaiters.get(job.id);
          if (waiter) {
            this.conflictWaiters.delete(job.id);
            waiter("__cancelled__");
          }
          await this.registry.recycleDataChannel(job.sourceEndpoint);
          await this.registry.recycleDataChannel(job.destEndpoint);
        } else if (job.status !== "completed" && job.status !== "cancelled") {
          const partPath = job.currentPartPath || `${job.destPath}.herdr-part`;
          await this._deletePartQuietly(job.destEndpoint, partPath);
          job.currentPartPath = null;
          job.status = "cancelled";
          job.finishedAt = Date.now();
          job.speedBps = 0;
          job.conflict = null;
        }
        this._maybeFlush(true);
        return;
      }
      case "move-up": {
        const idx = this.jobs.findIndex(j => j.id === jobId);
        if (idx > 0 && this.jobs[idx].status === "queued" && this.jobs[idx - 1].status === "queued") {
          [this.jobs[idx - 1], this.jobs[idx]] = [this.jobs[idx], this.jobs[idx - 1]];
          this._maybeFlush(true);
        }
        return;
      }
      case "move-down": {
        const idx = this.jobs.findIndex(j => j.id === jobId);
        if (idx >= 0 && idx + 1 < this.jobs.length && this.jobs[idx].status === "queued" && this.jobs[idx + 1].status === "queued") {
          [this.jobs[idx], this.jobs[idx + 1]] = [this.jobs[idx + 1], this.jobs[idx]];
          this._maybeFlush(true);
        }
        return;
      }
      case "pause-all": {
        for (const j of this.jobs) {
          if (j.status === "running" || j.status === "scanning" || j.status === "queued" || j.status === "awaiting_conflict") {
            await this.action("pause", j.id);
          }
        }
        return;
      }
      case "resume-all": {
        for (const j of this.jobs) {
          if (j.status === "paused" || j.status === "failed") {
            j.status = "queued";
            j.error = null;
            j.resumeFromPart = true;
          }
        }
        this._maybeFlush(true);
        this._kick();
        return;
      }
      case "cancel-active": {
        for (const j of [...this.jobs]) {
          if (j.status === "running" || j.status === "scanning" || j.status === "queued" || j.status === "awaiting_conflict") {
            await this.action("cancel", j.id);
          }
        }
        return;
      }
      case "clear-done": {
        this.jobs = this.jobs.filter(j => j.status !== "completed" && j.status !== "cancelled");
        this._maybeFlush(true);
        return;
      }
      default:
        throw new Error(`Unknown queue action: ${actionName}`);
    }
  }

  async _deletePartQuietly(endpoint, partPath) {
    if (!partPath) return;
    try {
      const dst = await this.registry.get(endpoint);
      await dst.remove([partPath]);
    } catch {
      // ignore missing part file
    }
  }

  _recordEvent(type, job) {
    this.eventSeq += 1;
    const title = basenameEndpointPath(job.sourcePath);
    this.recentEvents.push({
      seq: this.eventSeq,
      type,
      jobId: job.id,
      title,
      destEndpoint: job.destEndpoint,
      destDir: job.destDir
    });
    if (this.recentEvents.length > 50) {
      this.recentEvents.shift();
    }
  }

  snapshot() {
    let activeCount = 0;
    let queuedCount = 0;
    let pausedCount = 0;
    let completedCount = 0;
    let failedCount = 0;
    let hasConflict = false;
    let speedBps = 0;
    let totalBytes = 0;
    let transferredBytes = 0;

    for (const j of this.jobs) {
      if (j.status === "running" || j.status === "scanning") {
        activeCount += 1;
        speedBps = j.speedBps || 0;
      } else if (j.status === "queued") {
        queuedCount += 1;
      } else if (j.status === "paused") {
        pausedCount += 1;
      } else if (j.status === "awaiting_conflict") {
        activeCount += 1;
        hasConflict = true;
      } else if (j.status === "completed") {
        completedCount += 1;
      } else if (j.status === "failed") {
        failedCount += 1;
      }

      if (j.status !== "cancelled") {
        totalBytes += j.totalBytes || 0;
        transferredBytes += j.transferredBytes || 0;
      }
    }

    const overallPct =
      totalBytes > 0
        ? Math.min(100, Math.round((transferredBytes / totalBytes) * 100))
        : activeCount > 0 || queuedCount > 0
          ? 0
          : completedCount > 0
            ? 100
            : 0;

    return {
      jobs: this.jobs.map(serializeJobForDisk),
      summary: {
        activeCount,
        queuedCount,
        pausedCount,
        completedCount,
        failedCount,
        overallPct,
        speedBps,
        hasConflict
      },
      eventSeq: this.eventSeq,
      recentEvents: [...this.recentEvents]
    };
  }

  _kick() {
    if (this.processing) return;
    this.processing = true;
    queueMicrotask(async () => {
      try {
        while (true) {
          const next = this.jobs.find(j => j.status === "queued");
          if (!next) break;
          await this._runJob(next);
        }
      } finally {
        this.processing = false;
      }
    });
  }

  async _runJob(job) {
    const runStart = Date.now();
    const baseElapsed = job.elapsedMs || 0;
    job.startedAt = job.startedAt || runStart;
    job.error = null;
    const ctrl = {
      jobId: job.id,
      aborted: false,
      pauseRequested: false,
      cancelRequested: false,
      currentPartPath: null,
      abortStream: null
    };
    this.activeControl = ctrl;

    let ewmaSpeed = 0;
    let lastSampleAt = Date.now();
    let sampleBytes = 0;

    const recordProgress = (fileRel, fileSize, fileBytesRef, delta) => {
      fileBytesRef.value += delta;
      job.transferredBytes += delta;
      job.currentFile = {
        rel: fileRel,
        size: fileSize,
        transferredBytes: fileBytesRef.value
      };
      const now = Date.now();
      job.elapsedMs = baseElapsed + (now - runStart);
      sampleBytes += delta;
      const dt = now - lastSampleAt;
      if (dt >= 250) {
        const inst = (sampleBytes / dt) * 1000;
        ewmaSpeed = ewmaSpeed > 0 ? ewmaSpeed * 0.65 + inst * 0.35 : inst;
        job.speedBps = Math.round(ewmaSpeed);
        sampleBytes = 0;
        lastSampleAt = now;
      }
      this._maybeFlush(false);
    };

    try {
      const srcTransport = await this.registry.get(job.sourceEndpoint);
      const dstTransport = await this.registry.get(job.destEndpoint);

      const transferOneFile = async ({ srcPath, destFilePath, size, mtime, mode, rel }) => {
        if (ctrl.aborted) throw new Error("ABORTED");
        let targetFilePath = destFilePath;

        // Check conflict at destination
        const dstStat = await dstTransport.stat(targetFilePath);
        if (dstStat.exists && !dstStat.dir) {
          let policy = this.batchApplyAll.get(job.batchId) || job.conflictPolicy || "ask";
          if (policy === "ask") {
            job.status = "awaiting_conflict";
            job.speedBps = 0;
            job.conflict = {
              rel,
              sourceSize: size,
              sourceMtime: mtime,
              destSize: dstStat.size || 0,
              destMtime: dstStat.mtime || 0
            };
            this._maybeFlush(true);
            const decision = await new Promise(resolve => {
              this.conflictWaiters.set(job.id, resolve);
            });
            job.conflict = null;
            if (decision === "__paused__" || ctrl.pauseRequested) {
              ctrl.pauseRequested = true;
              ctrl.aborted = true;
              throw new Error("PAUSED");
            }
            if (decision === "__cancelled__" || ctrl.cancelRequested) {
              ctrl.cancelRequested = true;
              ctrl.aborted = true;
              throw new Error("CANCELLED");
            }
            job.status = "running";
            policy = decision;
          }

          if (policy === "skip") {
            job.completedFiles += 1;
            job.skippedFiles += 1;
            job.transferredBytes += size;
            return;
          }
          if (policy === "rename") {
            const parentDir = parentEndpointPath(targetFilePath) || job.destDir;
            const origBase = basenameEndpointPath(targetFilePath);
            const listRes = await dstTransport.list(parentDir, true);
            const existingSet = new Set((listRes.entries || []).map(e => e.name));
            let newName = nextConflictName(origBase, existingSet);
            let candidatePath = joinEndpointPath(parentDir, newName, job.destEndpoint);
            if (listRes.truncated) {
              for (let probe = 0; probe < 1000; probe++) {
                const probeStat = await dstTransport.stat(candidatePath);
                if (!probeStat?.exists) break;
                existingSet.add(newName);
                newName = nextConflictName(origBase, existingSet);
                candidatePath = joinEndpointPath(parentDir, newName, job.destEndpoint);
              }
            }
            targetFilePath = candidatePath;
          }
        }

        const partPath = `${targetFilePath}.herdr-part`;
        ctrl.currentPartPath = partPath;
        job.currentPartPath = partPath;
        let offset = 0;
        if (job.resumeFromPart) {
          const pst = await dstTransport.stat(partPath);
          if (pst.exists && !pst.dir && pst.size > 0 && pst.size < size) {
            offset = pst.size;
            job.transferredBytes += offset;
          }
          job.resumeFromPart = false;
        }

        const fileBytesRef = { value: offset };
        job.currentFile = { rel, size, transferredBytes: offset };

        if (job.sourceEndpoint === "local" && job.destEndpoint === "local") {
          const rs = srcTransport.openReadStream(srcPath, offset);
          ctrl.abortStream = () => rs.destroy(new Error("ABORTED"));
          await dstTransport.writeStreamAtomic({
            path: targetFilePath,
            partPath,
            offset,
            size: size - offset,
            mtime,
            mode,
            readable: rs,
            onProgress: delta => recordProgress(rel, size, fileBytesRef, delta)
          });
        } else if (job.sourceEndpoint === "local" && job.destEndpoint !== "local") {
          const rs = srcTransport.openReadStream(srcPath, offset);
          ctrl.abortStream = () => {
            rs.destroy(new Error("ABORTED"));
            dstTransport.recycleDataChannel?.();
          };
          await dstTransport.streamPut(
            {
              path: targetFilePath,
              partPath,
              offset,
              size: size - offset,
              mtime,
              mode
            },
            rs,
            {
              computeSha256: offset === 0,
              onChunk: delta => recordProgress(rel, size, fileBytesRef, delta)
            }
          );
        } else if (job.sourceEndpoint !== "local" && job.destEndpoint === "local") {
          const parentDir = path.dirname(targetFilePath);
          if (parentDir) await fsp.mkdir(parentDir, { recursive: true });
          let ws = null;
          ctrl.abortStream = () => {
            srcTransport.recycleDataChannel?.();
            if (ws) ws.destroy(new Error("ABORTED"));
          };
          try {
            await srcTransport.streamGet(
              { path: srcPath, offset },
              () => {
                ws = fs.createWriteStream(partPath, {
                  flags: offset > 0 ? "a" : "w",
                  highWaterMark: CHUNK_SIZE
                });
                return ws;
              },
              {
                onChunk: delta => recordProgress(rel, size, fileBytesRef, delta)
              }
            );
            if (offset > 0) {
              const pst = await fsp.stat(partPath);
              if (pst.size !== size) {
                throw new Error(`Resumed part size mismatch (${pst.size} != ${size})`);
              }
            }
            if (process.platform !== "win32" && typeof mode === "number" && mode > 0) {
              await fsp.chmod(partPath, mode).catch(() => {});
            }
            if (typeof mtime === "number" && mtime > 0) {
              const sec = mtime / 1000;
              await fsp.utimes(partPath, sec, sec).catch(() => {});
            }
            await fsp.rename(partPath, targetFilePath);
          } catch (err) {
            if (String(err?.message || "").includes("SHA-256 mismatch")) {
              await fsp.unlink(partPath).catch(() => {});
            }
            throw err;
          }
        } else {
          // Remote A -> RAM PassThrough -> Remote B (zero local temp files)
          const relay = new PassThrough({ highWaterMark: CHUNK_SIZE });
          ctrl.abortStream = () => {
            relay.destroy(new Error("ABORTED"));
            srcTransport.recycleDataChannel?.();
            dstTransport.recycleDataChannel?.();
          };
          await Promise.all([
            srcTransport.streamGet({ path: srcPath, offset }, () => relay),
            dstTransport.streamPut(
              {
                path: targetFilePath,
                partPath,
                offset,
                size: size - offset,
                mtime,
                mode
              },
              relay,
              {
                computeSha256: offset === 0,
                onChunk: delta => recordProgress(rel, size, fileBytesRef, delta)
              }
            )
          ]);
        }

        ctrl.abortStream = null;
        ctrl.currentPartPath = null;
        job.currentPartPath = null;
        job.completedFiles += 1;
      };

      if (job.kind === "auto") {
        const autoSt = await srcTransport.stat(job.sourcePath);
        if (!autoSt.exists || autoSt.dangling) {
          throw new Error(`Source not accessible: ${job.sourcePath}`);
        }
        job.kind = autoSt.dir ? "dir" : "file";
      }

      if (job.kind === "file") {
        job.status = "scanning";
        const st = await srcTransport.stat(job.sourcePath);
        if (!st.exists || st.dangling) {
          throw new Error(`Source not accessible: ${job.sourcePath}`);
        }
        job.totalFiles = 1;
        job.totalBytes = st.size || 0;
        job.transferredBytes = 0;
        job.status = "running";
        this._maybeFlush(true);

        await transferOneFile({
          srcPath: job.sourcePath,
          destFilePath: job.destPath,
          size: st.size || 0,
          mtime: st.mtime || 0,
          mode: st.mode || 0o644,
          rel: basenameEndpointPath(job.sourcePath)
        });
      } else {
        job.status = "scanning";
        this._maybeFlush(true);
        const walkRes = await srcTransport.walk(job.sourcePath);
        if (ctrl.aborted) throw new Error("ABORTED");
        job.skippedSymlinks = walkRes.skippedSymlinks || 0;
        const files = walkRes.files || [];
        const dirs = walkRes.dirs || [];
        job.totalFiles = files.length;
        job.totalBytes = files.reduce((acc, f) => acc + (f.size || 0), 0);
        if (!job._completedRelSet) job._completedRelSet = new Set(job.completedRels || []);

        await dstTransport.mkdir(job.destPath);
        for (const relDir of dirs) {
          const segments = relDir.split("/").filter(Boolean);
          let acc = job.destPath;
          for (const seg of segments) {
            acc = joinEndpointPath(acc, seg, job.destEndpoint);
          }
          await dstTransport.mkdir(acc);
        }

        let alreadyDoneBytes = 0;
        for (const f of files) {
          if (job._completedRelSet.has(f.rel)) {
            alreadyDoneBytes += f.size || 0;
          }
        }
        job.transferredBytes = alreadyDoneBytes;
        job.completedFiles = job._completedRelSet.size;
        job.status = "running";
        this._maybeFlush(true);

        for (const f of files) {
          if (job._completedRelSet.has(f.rel)) continue;
          const segments = f.rel.split("/").filter(Boolean);
          let srcFile = job.sourcePath;
          let dstFile = job.destPath;
          for (const seg of segments) {
            srcFile = joinEndpointPath(srcFile, seg, job.sourceEndpoint);
            dstFile = joinEndpointPath(dstFile, seg, job.destEndpoint);
          }
          await transferOneFile({
            srcPath: srcFile,
            destFilePath: dstFile,
            size: f.size || 0,
            mtime: f.mtime || 0,
            mode: f.mode || 0o644,
            rel: f.rel
          });
          job._completedRelSet.add(f.rel);
          job.completedRels.push(f.rel);
        }
      }

      job.elapsedMs = baseElapsed + (Date.now() - runStart);
      job.speedBps = 0;
      job.currentFile = null;
      if (this.activeControl === ctrl) {
        this.activeControl = null;
      }
      job.status = "completed";
      job.finishedAt = Date.now();
      this._recordEvent("completed", job);
      await this.flushToDisk().catch(() => {});
    } catch (err) {
      job.elapsedMs = baseElapsed + (Date.now() - runStart);
      job.speedBps = 0;
      job.currentFile = null;
      if (ctrl.cancelRequested) {
        await this._deletePartQuietly(job.destEndpoint, ctrl.currentPartPath || job.currentPartPath || `${job.destPath}.herdr-part`);
        if (this.activeControl === ctrl) {
          this.activeControl = null;
        }
        job.currentPartPath = null;
        job.status = "cancelled";
        job.finishedAt = Date.now();
      } else if (ctrl.pauseRequested) {
        if (this.activeControl === ctrl) {
          this.activeControl = null;
        }
        job.status = "paused";
        job.resumeFromPart = true;
      } else {
        await this.registry.recycleDataChannel(job.sourceEndpoint).catch(() => {});
        await this.registry.recycleDataChannel(job.destEndpoint).catch(() => {});
        if (this.activeControl === ctrl) {
          this.activeControl = null;
        }
        job.status = "failed";
        job.resumeFromPart = true;
        job.error = String(err?.message || err);
        this._recordEvent("failed", job);
      }
      await this.flushToDisk().catch(() => {});
    } finally {
      if (this.activeControl === ctrl) {
        this.activeControl = null;
      }
    }
  }
}
