import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { pipeline } from "node:stream/promises";
import crypto from "node:crypto";
import {
  CHUNK_SIZE,
  REMOTE_AGENT_PY,
  FramedChannel,
  buildCompressedPythonArg,
  buildRemoteBootstrapCandidates,
  createHashCounterTransform
} from "./framing.mjs";
import { isWindowsPath, joinEndpointPath, parentEndpointPath } from "../helpers.js";

export const HC_VIA_CHUNK_BYTES = 32 * 1024 * 1024; // 32 MiB
const MAX_LIST_ENTRIES = 5000;
const SSH_FATAL_ERROR_RE =
  /Permission denied|Connection refused|Could not resolve hostname|Connection timed out|Host key verification failed|No route to host|Network is unreachable|Operation timed out|Connection reset|Broken pipe/i;

export function parseSshTargetArgs(target) {
  const raw = String(target || "").trim();
  if (!raw) return [];
  if (/^ssh:\/\//i.test(raw)) return [raw];
  const m = raw.match(/^((?:[^@\s]+@)?)(\[[^\]]+\]|[^:\s]+):(\d+)$/);
  if (!m) return [raw];
  const userPart = m[1] || "";
  const host = m[2].startsWith("[") && m[2].endsWith("]") ? m[2].slice(1, -1) : m[2];
  const port = m[3];
  return ["-p", port, `${userPart}${host}`];
}

function isSshTransportFailure(err) {
  if (err?.exitCode === 255) return true;
  const text = `${err?.stderr || ""}\n${err?.message || ""}`;
  return SSH_FATAL_ERROR_RE.test(text);
}

function killProcessTree(proc) {
  if (!proc) return;
  try {
    if (process.platform === "win32" && proc.pid) {
      try {
        spawn("taskkill", ["/PID", String(proc.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true
        });
      } catch {
        // fallback below
      }
    }
    proc.kill("SIGTERM");
  } catch {
    // ignore already-exited process
  }
}

export class LocalTransport {
  async home() {
    return os.homedir();
  }

  async _windowsDrives() {
    if (process.platform !== "win32") return undefined;
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
    const checks = await Promise.all(
      letters.map(async letter => {
        const root = `${letter}:\\`;
        try {
          await fsp.access(root);
          return root;
        } catch {
          return null;
        }
      })
    );
    return checks.filter(Boolean);
  }

  async list(dirPath, showHidden = false) {
    const target = dirPath && String(dirPath).trim() ? path.resolve(String(dirPath)) : os.homedir();
    const entries = [];
    let truncated = false;
    const dir = await fsp.opendir(target);
    try {
      for await (const dirent of dir) {
        const name = dirent.name;
        if (!showHidden && name.startsWith(".")) continue;
        if (entries.length >= MAX_LIST_ENTRIES) {
          truncated = true;
          break;
        }
        const full = path.join(target, name);
        const isLink = dirent.isSymbolicLink();
        let isDir = false;
        let targetDir = false;
        let size = 0;
        let mtime = 0;
        try {
          const st = await fsp.stat(full);
          isDir = st.isDirectory();
          targetDir = isDir;
          size = isDir ? 0 : st.size;
          mtime = Math.round(st.mtimeMs);
        } catch {
          try {
            const lst = await fsp.lstat(full);
            mtime = Math.round(lst.mtimeMs);
          } catch {
            // ignore vanished entry
          }
        }
        entries.push({
          name,
          dir: isDir,
          size,
          mtime,
          link: isLink,
          targetDir
        });
      }
    } finally {
      try {
        await dir.close();
      } catch {
        // opendir auto-closes when exhausted
      }
    }
    const drives = await this._windowsDrives();
    const out = {
      endpoint: "local",
      path: target,
      parent: parentEndpointPath(target),
      entries,
      truncated
    };
    if (drives) out.drives = drives;
    return out;
  }

  async stat(targetPath) {
    let lst;
    try {
      lst = await fsp.lstat(targetPath);
    } catch (err) {
      if (err?.code === "ENOENT") return { exists: false };
      throw err;
    }
    const isLink = lst.isSymbolicLink();
    try {
      const st = await fsp.stat(targetPath);
      const dir = st.isDirectory();
      return {
        exists: true,
        dangling: false,
        link: isLink,
        dir,
        size: dir ? 0 : st.size,
        mtime: Math.round(st.mtimeMs),
        mode: st.mode & 0o777
      };
    } catch {
      return {
        exists: true,
        dangling: true,
        link: isLink,
        dir: false,
        size: 0,
        mtime: Math.round(lst.mtimeMs),
        mode: 0
      };
    }
  }

  async walk(rootPath) {
    const dirs = [];
    const files = [];
    let skippedSymlinks = 0;
    const stack = [{ relDir: "", absDir: rootPath }];
    while (stack.length > 0) {
      const { relDir, absDir } = stack.pop();
      if (relDir) dirs.push(relDir);
      const dirents = await fsp.readdir(absDir, { withFileTypes: true });
      for (const dirent of dirents) {
        if (dirent.isSymbolicLink()) {
          skippedSymlinks += 1;
          continue;
        }
        const absChild = path.join(absDir, dirent.name);
        const relChild = relDir ? `${relDir}/${dirent.name}` : dirent.name;
        if (dirent.isDirectory()) {
          stack.push({ relDir: relChild, absDir: absChild });
        } else if (dirent.isFile()) {
          const st = await fsp.stat(absChild);
          files.push({
            rel: relChild,
            size: st.size,
            mtime: Math.round(st.mtimeMs),
            mode: st.mode & 0o777
          });
        }
      }
    }
    return { dirs, files, skippedSymlinks };
  }

  async mkdir(dirPath) {
    await fsp.mkdir(dirPath, { recursive: true });
    return { ok: true, path: dirPath };
  }

  async rename(from, to) {
    await fsp.rename(from, to);
    return { ok: true, path: to };
  }

  async remove(paths) {
    let deleted = 0;
    for (const p of paths || []) {
      await fsp.rm(p, { recursive: true, force: false });
      deleted += 1;
    }
    return { ok: true, deleted };
  }

  openReadStream(filePath, offset = 0) {
    return fs.createReadStream(filePath, {
      start: Math.max(0, Number(offset) || 0),
      highWaterMark: CHUNK_SIZE
    });
  }

  async writeStreamAtomic({ path: destPath, partPath, offset = 0, size, mtime, mode, expectedSha256, readable, onProgress }) {
    const parent = path.dirname(destPath);
    if (parent) await fsp.mkdir(parent, { recursive: true });
    const xform = createHashCounterTransform(bytes => {
      if (typeof onProgress === "function") onProgress(bytes);
    });
    const ws = fs.createWriteStream(partPath, {
      flags: offset > 0 ? "a" : "w",
      highWaterMark: CHUNK_SIZE
    });

    try {
      await pipeline(readable, xform, ws);
      if (typeof size === "number" && xform.totalBytes() !== size) {
        throw new Error(`Incomplete local write (${xform.totalBytes()} of ${size} bytes)`);
      }
      if (offset > 0 && typeof size === "number") {
        const pst = await fsp.stat(partPath);
        if (pst.size !== offset + size) {
          throw new Error(`Resumed part size mismatch (${pst.size} != ${offset + size})`);
        }
      }
      if (offset === 0 && expectedSha256) {
        const actual = xform.digestHex();
        if (actual !== expectedSha256) {
          throw new Error("SHA-256 mismatch");
        }
      }
      if (process.platform !== "win32" && typeof mode === "number" && mode > 0) {
        await fsp.chmod(partPath, mode).catch(() => {});
      }
      if (typeof mtime === "number" && mtime > 0) {
        const sec = mtime / 1000;
        await fsp.utimes(partPath, sec, sec).catch(() => {});
      }
      await fsp.rename(partPath, destPath);
      return {
        ok: true,
        sha256: offset === 0 ? xform.digestHex() : null
      };
    } catch (err) {
      if (String(err?.message || "").includes("SHA-256 mismatch")) {
        await fsp.unlink(partPath).catch(() => {});
      }
      throw err;
    }
  }
}

export class SshDualChannelTransport {
  constructor(machine, { spawnImpl = spawn } = {}) {
    this.machine = machine;
    this.spawnImpl = spawnImpl;
    this.bootstrapCandidates = buildRemoteBootstrapCandidates();
    this.selectedBootstrap = null;
    this.control = null;
    this.data = null;
  }

  _spawnChannel(role, candidate = this.selectedBootstrap || this.bootstrapCandidates[0]) {
    const target = this.machine?.target || this.machine?.name;
    const targetArgs = parseSshTargetArgs(target);
    const proc = this.spawnImpl(
      "ssh",
      [
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        ...targetArgs,
        candidate.command
      ],
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true
      }
    );
    let stderrTail = "";
    if (proc.stderr) {
      proc.stderr.on("data", d => {
        stderrTail = (stderrTail + d.toString("utf8")).slice(-4096);
      });
    }
    let exitInfo = null;
    let resolveExit;
    const closePromise = new Promise(resolve => {
      resolveExit = info => {
        if (exitInfo !== null) return;
        exitInfo = info;
        resolve(info);
      };
    });
    const state = { proc, channel: null, closed: false, candidate };
    const channel = new FramedChannel(
      proc.stdin,
      proc.stdout,
      () => {
        state.closed = true;
        if (role === "control" && this.control === state) this.control = null;
        if (role === "data" && this.data === state) this.data = null;
      },
      {
        resolveEofError: async defaultMsg => {
          let info = exitInfo;
          if (info === null) {
            let timer;
            info = await Promise.race([
              closePromise,
              new Promise(resolve => {
                timer = setTimeout(() => resolve(null), 1500);
                if (typeof timer.unref === "function") timer.unref();
              })
            ]);
            if (timer) clearTimeout(timer);
          }
          const stderr = (info?.stderr ?? stderrTail).trim();
          const code = info?.code ?? proc.exitCode ?? null;
          const msg = stderr || (code !== null ? `SSH ${role} channel exited with code ${code}` : defaultMsg);
          const err = new Error(msg);
          if (code !== null) err.exitCode = code;
          if (stderr) err.stderr = stderr;
          err.bootstrapId = candidate.id;
          return err;
        }
      }
    );
    state.channel = channel;
    proc.on("close", code => {
      const stderr = stderrTail.trim();
      resolveExit({ code, stderr });
      if (!state.closed) {
        state.closed = true;
        const msg = stderr || `SSH ${role} channel exited with code ${code}`;
        const err = new Error(msg);
        if (code !== null && code !== undefined) err.exitCode = code;
        if (stderr) err.stderr = stderr;
        err.bootstrapId = candidate.id;
        channel.abort(err);
        if (role === "control" && this.control === state) this.control = null;
        if (role === "data" && this.data === state) this.data = null;
      }
    });
    proc.on("error", err => {
      resolveExit({ code: null, stderr: stderrTail.trim() });
      state.closed = true;
      channel.abort(err);
      if (role === "control" && this.control === state) this.control = null;
      if (role === "data" && this.data === state) this.data = null;
    });
    return state;
  }

  _disposeControlState(state) {
    if (!state) return;
    if (this.control === state) this.control = null;
    state.closed = true;
    state.channel.abort(new Error("Control channel closed"));
    killProcessTree(state.proc);
  }

  _getControl(candidate) {
    if (!this.control || this.control.closed || (candidate && this.control.candidate?.id !== candidate.id)) {
      if (this.control && candidate && this.control.candidate?.id !== candidate.id) {
        this._disposeControlState(this.control);
      }
      this.control = this._spawnChannel("control", candidate || this.selectedBootstrap || this.bootstrapCandidates[0]);
    }
    return this.control.channel;
  }

  _getData() {
    if (!this.data || this.data.closed) {
      this.data = this._spawnChannel("data", this.selectedBootstrap || this.bootstrapCandidates[0]);
    }
    return this.data.channel;
  }

  async _requestControl(payload) {
    if (this.selectedBootstrap) {
      return this._getControl(this.selectedBootstrap).requestJson(payload);
    }
    let lastErr = null;
    for (const candidate of this.bootstrapCandidates) {
      const channel = this._getControl(candidate);
      const state = this.control;
      try {
        const res = await channel.requestJson(payload);
        this.selectedBootstrap = candidate;
        return res;
      } catch (err) {
        if (err?.fromRemoteAgent) {
          this.selectedBootstrap = candidate;
          throw err;
        }
        this._disposeControlState(state);
        if (isSshTransportFailure(err)) {
          throw err;
        }
        lastErr = err;
      }
    }
    throw lastErr || new Error("Failed to bootstrap remote transfer agent");
  }

  async home() {
    const res = await this._requestControl({ op: "HOME" });
    return res.path;
  }

  async list(dirPath, showHidden = false) {
    const res = await this._requestControl({
      op: "LIST",
      path: dirPath || "",
      hidden: Boolean(showHidden)
    });
    const out = {
      endpoint: this.machine.name,
      path: res.path,
      parent: parentEndpointPath(res.path),
      entries: res.entries || [],
      truncated: Boolean(res.truncated)
    };
    if (Array.isArray(res.drives)) out.drives = res.drives;
    return out;
  }

  async stat(targetPath) {
    return this._requestControl({ op: "STAT", path: targetPath });
  }

  async walk(rootPath) {
    return this._requestControl({ op: "WALK", path: rootPath });
  }

  async mkdir(dirPath) {
    return this._requestControl({ op: "MKDIR", path: dirPath });
  }

  async rename(from, to) {
    return this._requestControl({ op: "RENAME", from, to });
  }

  async remove(paths) {
    return this._requestControl({ op: "DELETE", paths: paths || [] });
  }

  streamGet(req, writableFactory, opts) {
    return this._getData().streamGet(req, writableFactory, opts);
  }

  streamPut(req, readable, opts) {
    return this._getData().streamPut(req, readable, opts);
  }

  async recycleDataChannel() {
    if (!this.data) return;
    const state = this.data;
    this.data = null;
    state.closed = true;
    state.channel.abort(new Error("Data channel recycled"));
    killProcessTree(state.proc);
  }

  async close() {
    await this.recycleDataChannel();
    if (this.control) {
      const state = this.control;
      this.control = null;
      state.closed = true;
      state.channel.abort(new Error("Transport closed"));
      killProcessTree(state.proc);
    }
  }
}

export class HcViaTransport {
  constructor(machine, { execFileImpl = execFile, spawnImpl = spawn } = {}) {
    this.machine = machine;
    this.execFileImpl = execFileImpl;
    this.spawnImpl = spawnImpl;
    this.pyCandidates = [["python3"], ["python"], ["py", "-3"]];
    this.pyCmd = null;
    this.aborted = false;
  }

  _runOneShotWithPy(pyArgv, reqObj) {
    const cmd = buildCompressedPythonArg();
    return new Promise((resolve, reject) => {
      const child = this.spawnImpl(
        "hc",
        ["exec", "-i", "--on", this.machine.name, "--", ...pyArgv, "-u", "-c", cmd],
        { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", d => {
        stdout += d.toString("utf8");
      });
      child.stderr.on("data", d => {
        stderr += d.toString("utf8");
      });
      child.on("error", reject);
      child.on("close", code => {
        const firstLine = stdout.split(/\r?\n/).find(Boolean);
        if (code !== 0) {
          const err = new Error(stderr.trim() || `hc exec exited with code ${code}`);
          err.exitCode = code;
          if (stderr.trim()) err.stderr = stderr.trim();
          reject(err);
          return;
        }
        if (!firstLine) {
          reject(new Error(stderr.trim() || "Empty response from hc exec remote agent"));
          return;
        }
        try {
          const parsed = JSON.parse(firstLine);
          if (!parsed.ok) {
            const err = new Error(parsed.error || "Remote hc exec op failed");
            err.fromRemoteAgent = true;
            reject(err);
          } else {
            resolve(parsed);
          }
        } catch (err) {
          reject(err);
        }
      });
      child.stdin.end(`${JSON.stringify(reqObj)}\n`);
    });
  }

  async _runOneShotPython(reqObj) {
    if (this.pyCmd) {
      return this._runOneShotWithPy(this.pyCmd, reqObj);
    }
    let lastErr = null;
    for (const candidate of this.pyCandidates) {
      try {
        const res = await this._runOneShotWithPy(candidate, reqObj);
        this.pyCmd = candidate;
        return res;
      } catch (err) {
        if (err?.fromRemoteAgent) {
          this.pyCmd = candidate;
          throw err;
        }
        lastErr = err;
      }
    }
    throw lastErr || new Error("No Python 3 interpreter found on remote machine");
  }

  async home() {
    const res = await this._runOneShotPython({ op: "HOME" });
    return res.path;
  }

  async list(dirPath, showHidden = false) {
    const res = await this._runOneShotPython({ op: "LIST", path: dirPath || "", hidden: Boolean(showHidden) });
    const out = {
      endpoint: this.machine.name,
      path: res.path,
      parent: parentEndpointPath(res.path),
      entries: res.entries || [],
      truncated: Boolean(res.truncated)
    };
    if (Array.isArray(res.drives)) out.drives = res.drives;
    return out;
  }

  stat(targetPath) {
    return this._runOneShotPython({ op: "STAT", path: targetPath });
  }

  walk(rootPath) {
    return this._runOneShotPython({ op: "WALK", path: rootPath });
  }

  mkdir(dirPath) {
    return this._runOneShotPython({ op: "MKDIR", path: dirPath });
  }

  rename(from, to) {
    return this._runOneShotPython({ op: "RENAME", from, to });
  }

  remove(paths) {
    return this._runOneShotPython({ op: "DELETE", paths: paths || [] });
  }

  async streamGet(req, writableFactory, { onChunk } = {}) {
    this.aborted = false;
    const st = await this.stat(req.path);
    if (!st.exists || st.dir) throw new Error("Remote source file not found");
    const totalSize = Number(st.size) || 0;
    let offset = Number(req.offset || 0);
    if (offset > totalSize) offset = 0;
    const remainingTotal = totalSize - offset;
    const writable = await writableFactory({ ok: true, size: remainingTotal, mtime: st.mtime, mode: st.mode });
    const hash = offset === 0 ? crypto.createHash("sha256") : null;
    let cursor = offset;

    const pyArgv = this.pyCmd || this.pyCandidates[0];
    try {
      while (cursor < totalSize) {
        if (this.aborted) throw new Error("Transfer aborted");
        const sliceLen = Math.min(HC_VIA_CHUNK_BYTES, totalSize - cursor);
        const pySlice =
          "import sys; p=sys.argv[1]; o=int(sys.argv[2]); n=int(sys.argv[3]); f=open(p,'rb'); f.seek(o); sys.stdout.buffer.write(f.read(n)); sys.stdout.buffer.flush()";
        const buf = await new Promise((resolve, reject) => {
          const child = this.spawnImpl(
            "hc",
            ["exec", "--on", this.machine.name, "--", ...pyArgv, "-c", pySlice, req.path, String(cursor), String(sliceLen)],
            { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
          );
          const chunks = [];
          let stderr = "";
          child.stdout.on("data", c => chunks.push(c));
          child.stderr.on("data", d => {
            stderr += d.toString("utf8");
          });
          child.on("error", reject);
          child.on("close", code => {
            if (code !== 0) reject(new Error(stderr.trim() || `hc exec GET exited ${code}`));
            else resolve(Buffer.concat(chunks));
          });
        });
        if (hash) hash.update(buf);
        await new Promise((resolve, reject) => {
          const ok = writable.write(buf);
          if (ok) resolve();
          else writable.once("drain", resolve).once("error", reject);
        });
        if (typeof onChunk === "function") onChunk(buf.length);
        cursor += buf.length;
        if (buf.length === 0) break;
      }
      await new Promise((resolve, reject) => {
        writable.once("finish", resolve).once("error", reject).end();
      });
      return {
        size: remainingTotal,
        mtime: st.mtime,
        mode: st.mode,
        sha256: hash ? hash.digest("hex") : null
      };
    } catch (err) {
      if (typeof writable.destroy === "function") writable.destroy(err);
      throw err;
    }
  }

  async streamPut(req, readable, { computeSha256 = true, onChunk } = {}) {
    this.aborted = false;
    const offset = Number(req.offset || 0);
    const size = Number(req.size || 0);
    const verifySha = Boolean(computeSha256 && offset === 0);
    const hash = verifySha ? crypto.createHash("sha256") : null;
    let sliceChunks = [];
    let sliceBytes = 0;
    let chunkIndex = 0;

    const pyArgv = this.pyCmd || this.pyCandidates[0];
    const flushSlice = async isFirst => {
      if (sliceBytes === 0 && !isFirst) return;
      const payload = Buffer.concat(sliceChunks);
      sliceChunks = [];
      sliceBytes = 0;
      const append = offset > 0 || chunkIndex > 0;
      const pyWrite =
        "import sys, os; part=sys.argv[1]; app=sys.argv[2]=='1'; d=os.path.dirname(part); d and os.makedirs(d, exist_ok=True); f=open(part, 'ab' if app else 'wb'); f.write(sys.stdin.buffer.read()); f.flush(); os.fsync(f.fileno()); f.close()";
      await new Promise((resolve, reject) => {
        const child = this.spawnImpl(
          "hc",
          ["exec", "-i", "--on", this.machine.name, "--", ...pyArgv, "-c", pyWrite, req.partPath, append ? "1" : "0"],
          { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }
        );
        let stderr = "";
        child.stderr.on("data", d => {
          stderr += d.toString("utf8");
        });
        child.on("error", reject);
        child.on("close", code => {
          if (code !== 0) reject(new Error(stderr.trim() || `hc exec PUT exited ${code}`));
          else resolve();
        });
        child.stdin.end(payload);
      });
      chunkIndex += 1;
    };

    for await (const rawChunk of readable) {
      if (this.aborted) throw new Error("Transfer aborted");
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (buf.length === 0) continue;
      if (hash) hash.update(buf);
      sliceChunks.push(buf);
      sliceBytes += buf.length;
      if (typeof onChunk === "function") onChunk(buf.length);
      if (sliceBytes >= HC_VIA_CHUNK_BYTES) {
        await flushSlice(chunkIndex === 0);
      }
    }
    if (sliceBytes > 0 || chunkIndex === 0) {
      await flushSlice(chunkIndex === 0);
    }

    const expectedSha = verifySha ? req.overrideExpectedSha256 || hash.digest("hex") : "";
    const pyFinalize =
      "import sys, os, hashlib; part, dest, exp, mtime_s, mode_s, sz_s, off_s = sys.argv[1:8]; " +
      "st=os.stat(part); " +
      "exp_total = int(off_s) + int(sz_s)\n" +
      "if st.st_size != exp_total:\n" +
      "  sys.stderr.write(f'Resumed part size mismatch ({st.st_size} != {exp_total})'); sys.exit(2)\n" +
      "h='';\n" +
      "if exp:\n" +
      "  hh=hashlib.sha256()\n" +
      "  with open(part,'rb') as f:\n" +
      "    while True:\n" +
      "      b=f.read(262144)\n" +
      "      if not b: break\n" +
      "      hh.update(b)\n" +
      "  h=hh.hexdigest()\n" +
      "  if h != exp:\n" +
      "    os.unlink(part)\n" +
      "    sys.stderr.write('SHA-256 mismatch'); sys.exit(2)\n" +
      "if os.name != 'nt' and int(mode_s) > 0:\n" +
      "  try: os.chmod(part, int(mode_s))\n" +
      "  except OSError: pass\n" +
      "if int(mtime_s) > 0:\n" +
      "  try: os.utime(part, (float(mtime_s)/1000.0, float(mtime_s)/1000.0))\n" +
      "  except OSError: pass\n" +
      "os.replace(part, dest); print(h)";
    const actualSha = await new Promise((resolve, reject) => {
      const child = this.spawnImpl(
        "hc",
        [
          "exec",
          "--on",
          this.machine.name,
          "--",
          ...pyArgv,
          "-c",
          pyFinalize,
          req.partPath,
          req.path,
          expectedSha,
          String(req.mtime || 0),
          String(req.mode || 0),
          String(size),
          String(offset)
        ],
        { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", d => {
        stdout += d.toString("utf8");
      });
      child.stderr.on("data", d => {
        stderr += d.toString("utf8");
      });
      child.on("error", reject);
      child.on("close", code => {
        if (code !== 0) reject(new Error(stderr.trim() || `hc exec finalize exited ${code}`));
        else resolve(stdout.trim() || null);
      });
    });

    return { ok: true, sha256: actualSha };
  }

  async recycleDataChannel() {
    this.aborted = true;
  }

  async close() {
    this.aborted = true;
  }
}

export class TransportRegistry {
  constructor({ spawnImpl = spawn, execFileImpl = execFile } = {}) {
    this.spawnImpl = spawnImpl;
    this.execFileImpl = execFileImpl;
    this.local = new LocalTransport();
    this.remotes = new Map();
    this.machineCache = null;
    this.machineCacheAt = 0;
  }

  async listMachines(refresh = false) {
    const now = Date.now();
    if (!refresh && this.machineCache && now - this.machineCacheAt < 10_000) {
      return this.machineCache;
    }
    const raw = await new Promise(resolve => {
      this.execFileImpl(
        "hc",
        ["machine", "ls", "--json"],
        { encoding: "utf8", timeout: 8000, windowsHide: true },
        (err, stdout) => {
          if (err) {
            resolve(null);
            return;
          }
          try {
            resolve(JSON.parse(stdout || "{}"));
          } catch {
            resolve(null);
          }
        }
      );
    });

    const list = Array.isArray(raw?.machines)
      ? raw.machines
          .filter(m => m && !m.temporary)
          .map(m => ({
            name: m.name,
            host: m.host || m.name,
            target: m.target || m.name,
            state: m.state || "unknown",
            via: Boolean(m.via),
            version: m.version || null
          }))
      : [];

    this.machineCache = { machines: list };
    this.machineCacheAt = now;
    return this.machineCache;
  }

  async get(endpoint) {
    if (!endpoint || endpoint === "local") return this.local;
    if (this.remotes.has(endpoint)) return this.remotes.get(endpoint);
    let { machines } = await this.listMachines(false);
    let machine = machines.find(m => m.name === endpoint);
    if (!machine) {
      ({ machines } = await this.listMachines(true));
      machine = machines.find(m => m.name === endpoint);
    }
    if (!machine) {
      throw new Error(`Unknown remote endpoint: ${endpoint}`);
    }
    const transport = machine.via
      ? new HcViaTransport(machine, { execFileImpl: this.execFileImpl, spawnImpl: this.spawnImpl })
      : new SshDualChannelTransport(machine, { spawnImpl: this.spawnImpl });
    this.remotes.set(endpoint, transport);
    return transport;
  }

  async recycleDataChannel(endpoint) {
    if (!endpoint || endpoint === "local") return;
    const t = this.remotes.get(endpoint);
    if (t && typeof t.recycleDataChannel === "function") {
      await t.recycleDataChannel();
    }
  }

  async closeAll() {
    const closing = [];
    for (const t of this.remotes.values()) {
      if (typeof t.close === "function") closing.push(t.close());
    }
    this.remotes.clear();
    await Promise.allSettled(closing);
  }
}
