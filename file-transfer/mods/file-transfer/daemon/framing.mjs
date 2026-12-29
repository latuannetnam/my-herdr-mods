import crypto from "node:crypto";
import { Transform } from "node:stream";
import zlib from "node:zlib";

export const CHUNK_SIZE = 262144; // 256 KB

export function createHashCounterTransform(onBytes) {
  const hash = crypto.createHash("sha256");
  let bytes = 0;
  const transform = new Transform({
    highWaterMark: CHUNK_SIZE,
    transform(chunk, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buf);
      bytes += buf.length;
      if (typeof onBytes === "function") {
        try {
          onBytes(buf.length, bytes);
        } catch {
          // ignore observer errors
        }
      }
      callback(null, buf);
    }
  });
  let cachedDigest = null;
  transform.digestHex = () => {
    if (cachedDigest === null) cachedDigest = hash.digest("hex");
    return cachedDigest;
  };
  transform.totalBytes = () => bytes;
  return transform;
}

export const REMOTE_AGENT_PY = `
import sys, os, json, hashlib, shutil, stat as pystat

if sys.version_info[0] < 3:
    sys.exit(1)

if os.name == "nt":
    import msvcrt, ctypes
    for _s in (sys.stdin, sys.stdout):
        try:
            msvcrt.setmode(_s.fileno(), os.O_BINARY)
        except OSError:
            pass

def win_drives():
    if os.name != "nt":
        return None
    drives = []
    try:
        mask = ctypes.windll.kernel32.GetLogicalDrives()
        for i in range(26):
            if mask & (1 << i):
                drives.append(f"{chr(65 + i)}:\\\\")
    except Exception:
        for i in range(26):
            root = f"{chr(65 + i)}:\\\\"
            if os.path.exists(root):
                drives.append(root)
    return drives

inp = sys.stdin.buffer
out = sys.stdout.buffer
CHUNK = 262144

def reply(obj):
    out.write((json.dumps(obj, separators=(",", ":"), ensure_ascii=False) + "\\n").encode("utf-8"))
    out.flush()

def read_line():
    line = inp.readline()
    if not line:
        return None
    return line.decode("utf-8").rstrip("\\r\\n")

def read_exact(n):
    rem = n
    chunks = []
    while rem > 0:
        b = inp.read(min(CHUNK, rem))
        if not b:
            raise EOFError("Unexpected EOF while reading binary payload")
        chunks.append(b)
        rem -= len(b)
    return chunks

while True:
    raw = read_line()
    if raw is None:
        break
    if not raw:
        continue
    try:
        req = json.loads(raw)
        op = req.get("op")
        if op == "HOME":
            reply({"ok": True, "path": os.path.expanduser("~")})
        elif op == "LIST":
            p = req.get("path") or os.path.expanduser("~")
            if os.name == "nt" and len(p) == 2 and p[1] == ":":
                p = p + "\\\\"
            hidden = bool(req.get("hidden", False))
            entries = []
            truncated = False
            with os.scandir(p) as it:
                for entry in it:
                    name = entry.name
                    if not hidden and name.startswith("."):
                        continue
                    if len(entries) >= 5000:
                        truncated = True
                        break
                    is_link = entry.is_symlink()
                    is_dir = False
                    target_dir = False
                    size = 0
                    mtime = 0
                    try:
                        st = os.stat(entry.path)
                        is_dir = pystat.S_ISDIR(st.st_mode)
                        target_dir = is_dir
                        size = 0 if is_dir else int(st.st_size)
                        mtime = int(st.st_mtime * 1000)
                    except OSError:
                        try:
                            lst = os.lstat(entry.path)
                            mtime = int(lst.st_mtime * 1000)
                        except OSError:
                            pass
                    entries.append({
                        "name": name,
                        "dir": is_dir,
                        "size": size,
                        "mtime": mtime,
                        "link": is_link,
                        "targetDir": target_dir
                    })
            res_obj = {"ok": True, "path": os.path.abspath(p), "entries": entries, "truncated": truncated}
            drives = win_drives()
            if drives is not None:
                res_obj["drives"] = drives
            reply(res_obj)
        elif op == "STAT":
            p = req["path"]
            if not os.path.lexists(p):
                reply({"ok": True, "exists": False})
            else:
                is_link = os.path.islink(p)
                try:
                    st = os.stat(p)
                    is_dir = pystat.S_ISDIR(st.st_mode)
                    reply({
                        "ok": True,
                        "exists": True,
                        "dangling": False,
                        "link": is_link,
                        "dir": is_dir,
                        "size": 0 if is_dir else int(st.st_size),
                        "mtime": int(st.st_mtime * 1000),
                        "mode": int(pystat.S_IMODE(st.st_mode))
                    })
                except OSError:
                    reply({"ok": True, "exists": True, "dangling": True, "link": is_link, "dir": False, "size": 0, "mtime": 0, "mode": 0})
        elif op == "WALK":
            root = req["path"]
            dirs = []
            files = []
            skipped_symlinks = 0
            stack = [("", root)]
            while stack:
                rel_dir, abs_dir = stack.pop()
                if rel_dir:
                    dirs.append(rel_dir)
                with os.scandir(abs_dir) as it:
                    items = list(it)
                for entry in items:
                    if entry.is_symlink() or (hasattr(entry, "is_junction") and entry.is_junction()):
                        skipped_symlinks += 1
                        continue
                    rel_child = entry.name if not rel_dir else f"{rel_dir}/{entry.name}"
                    if entry.is_dir(follow_symlinks=False):
                        stack.append((rel_child, entry.path))
                    elif entry.is_file(follow_symlinks=False):
                        st = entry.stat(follow_symlinks=False)
                        files.append({
                            "rel": rel_child,
                            "size": int(st.st_size),
                            "mtime": int(st.st_mtime * 1000),
                            "mode": int(pystat.S_IMODE(st.st_mode))
                        })
            reply({"ok": True, "dirs": dirs, "files": files, "skippedSymlinks": skipped_symlinks})
        elif op == "MKDIR":
            os.makedirs(req["path"], exist_ok=True)
            reply({"ok": True, "path": req["path"]})
        elif op == "RENAME":
            os.replace(req["from"], req["to"])
            reply({"ok": True, "path": req["to"]})
        elif op == "DELETE":
            deleted = 0
            for p in req.get("paths", []):
                if os.path.islink(p) or os.path.isfile(p):
                    os.unlink(p)
                    deleted += 1
                elif os.path.isdir(p):
                    shutil.rmtree(p)
                    deleted += 1
            reply({"ok": True, "deleted": deleted})
        elif op == "GET":
            p = req["path"]
            offset = int(req.get("offset", 0) or 0)
            st = os.stat(p)
            total_size = int(st.st_size)
            if offset > total_size:
                offset = 0
            rem = total_size - offset
            mtime = int(st.st_mtime * 1000)
            mode = int(pystat.S_IMODE(st.st_mode))
            reply({"ok": True, "size": rem, "mtime": mtime, "mode": mode})
            h = hashlib.sha256() if offset == 0 else None
            with open(p, "rb") as f:
                if offset > 0:
                    f.seek(offset)
                left = rem
                while left > 0:
                    buf = f.read(min(CHUNK, left))
                    if not buf:
                        break
                    if h is not None:
                        h.update(buf)
                    out.write(buf)
                    left -= len(buf)
                out.flush()
            if offset == 0:
                reply({"ok": True, "sha256": h.hexdigest()})
        elif op == "PUT":
            dest = req["path"]
            part = req["partPath"]
            offset = int(req.get("offset", 0) or 0)
            size = int(req["size"])
            mtime = req.get("mtime")
            mode = req.get("mode")
            verify_sha = bool(req.get("verifySha256", offset == 0))
            parent_dir = os.path.dirname(dest)
            if parent_dir:
                os.makedirs(parent_dir, exist_ok=True)
            h = hashlib.sha256() if verify_sha else None
            written = 0
            open_mode = "ab" if offset > 0 else "wb"
            try:
                with open(part, open_mode) as f:
                    rem = size
                    while rem > 0:
                        b = inp.read(min(CHUNK, rem))
                        if not b:
                            raise EOFError("Unexpected EOF during PUT")
                        if h is not None:
                            h.update(b)
                        f.write(b)
                        written += len(b)
                        rem -= len(b)
                    f.flush()
                    os.fsync(f.fileno())
                expected_sha = None
                if verify_sha:
                    trailer_raw = read_line()
                    if trailer_raw is None:
                        raise EOFError("Missing SHA-256 trailer")
                    trailer = json.loads(trailer_raw)
                    expected_sha = trailer.get("sha256")
                    actual_sha = h.hexdigest()
                    if expected_sha and actual_sha != expected_sha:
                        try:
                            os.unlink(part)
                        except OSError:
                            pass
                        reply({"ok": False, "error": "SHA-256 mismatch"})
                        continue
                else:
                    actual_sha = None
                    if offset > 0:
                        part_total = os.stat(part).st_size
                        if part_total != offset + size:
                            reply({"ok": False, "error": f"Resumed part size mismatch ({part_total} != {offset + size})"})
                            continue
                if written != size:
                    reply({"ok": False, "error": "Incomplete write"})
                    continue
                if os.name != "nt" and mode is not None and int(mode) > 0:
                    try:
                        os.chmod(part, int(mode))
                    except OSError:
                        pass
                if mtime is not None and int(mtime) > 0:
                    try:
                        sec = float(mtime) / 1000.0
                        os.utime(part, (sec, sec))
                    except OSError:
                        pass
                os.replace(part, dest)
                reply({"ok": True, "sha256": actual_sha})
            except Exception as exc:
                if "SHA-256 mismatch" in str(exc):
                    try:
                        os.unlink(part)
                    except OSError:
                        pass
                reply({"ok": False, "error": str(exc)})
        else:
            reply({"ok": False, "error": f"Unknown op: {op}"})
    except Exception as exc:
        reply({"ok": False, "error": str(exc)})
`.trim();

export const POSIX_SH_FALLBACK = `
HAS_FULLBLOCK=0
if dd if=/dev/zero of=/dev/null bs=1 count=1 iflag=fullblock 2>/dev/null; then
  HAS_FULLBLOCK=1
fi

json_get() {
  printf '%s' "$1" | awk -v k="$2" '
    {
      pat = "\\"" k "\\"[[:space:]]*:[[:space:]]*\\""
      if (!match($0, pat)) exit
      s = substr($0, RSTART + RLENGTH)
      out = ""
      i = 1
      while (i <= length(s)) {
        c = substr(s, i, 1)
        if (c == "\\\\") {
          i++
          if (i <= length(s)) {
            nc = substr(s, i, 1)
            if (nc == "n") out = out "\\n"
            else if (nc == "r") out = out "\\r"
            else if (nc == "t") out = out "\\t"
            else out = out nc
          }
        } else if (c == "\\"") {
          break
        } else {
          out = out c
        }
        i++
      }
      printf "%s", out
    }
  '
}
json_num() {
  printf '%s' "$1" | sed -n "s/.*\\"$2\\"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p"
}
json_bool() {
  printf '%s' "$1" | grep -q "\\"$2\\"[[:space:]]*:[[:space:]]*true"
}
json_esc() {
  printf '%s' "$1" | awk '
    BEGIN { ORS="" }
    {
      if (NR > 1) printf "\\\\n"
      gsub(/\\\\/, "\\\\\\\\")
      gsub(/"/, "\\\\\\"")
      gsub(/\\t/, "\\\\t")
      printf "%s", $0
    }
  '
}
json_paths_lines() {
  printf '%s' "$1" | awk '
    {
      if (!match($0, /"paths"[[:space:]]*:[[:space:]]*\\[/)) exit
      s = substr($0, RSTART + RLENGTH)
      in_str = 0
      out = ""
      i = 1
      while (i <= length(s)) {
        c = substr(s, i, 1)
        if (!in_str) {
          if (c == "\\"") { in_str = 1; out = "" }
          else if (c == "]") break
        } else {
          if (c == "\\\\") {
            i++
            if (i <= length(s)) out = out substr(s, i, 1)
          } else if (c == "\\"") {
            in_str = 0
            print out
          } else {
            out = out c
          }
        }
        i++
      }
    }
  '
}
file_stat() {
  if stat -c '%s %Y %a' "$1" >/dev/null 2>&1; then
    stat -c '%s %Y %a' "$1"
  else
    stat -f '%z %m %Lp' "$1"
  fi
}
sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    printf ''
  fi
}
read_exact_to_file() {
  sz="$1"; out_file="$2"; append="$3"
  tmp_target="$out_file"
  if [ "$sz" -eq 0 ]; then
    if [ "$append" -eq 0 ]; then : > "$tmp_target"; fi
    return 0
  fi
  if [ "$HAS_FULLBLOCK" -eq 1 ]; then
    if [ "$append" -eq 1 ]; then
      dd bs=65536 count=$((sz / 65536)) iflag=fullblock 2>/dev/null >> "$tmp_target" || return 1
      rem=$((sz % 65536))
      if [ "$rem" -gt 0 ]; then
        dd bs="$rem" count=1 iflag=fullblock 2>/dev/null >> "$tmp_target" || return 1
      fi
    else
      dd bs=65536 count=$((sz / 65536)) iflag=fullblock 2>/dev/null > "$tmp_target" || return 1
      rem=$((sz % 65536))
      if [ "$rem" -gt 0 ]; then
        dd bs="$rem" count=1 iflag=fullblock 2>/dev/null >> "$tmp_target" || return 1
      fi
    fi
  else
    if [ "$append" -eq 1 ]; then
      dd bs=1 count="$sz" 2>/dev/null >> "$tmp_target" || return 1
    else
      dd bs=1 count="$sz" 2>/dev/null > "$tmp_target" || return 1
    fi
  fi
}
while IFS= read -r line; do
  [ -z "$line" ] && continue
  op=$(json_get "$line" "op")
  case "$op" in
    HOME)
      printf '{"ok":true,"path":"%s"}\\n' "$(json_esc "$HOME")"
      ;;
    MKDIR)
      p=$(json_get "$line" "path")
      if mkdir -p "$p"; then
        printf '{"ok":true,"path":"%s"}\\n' "$(json_esc "$p")"
      else
        printf '{"ok":false,"error":"mkdir failed"}\\n'
      fi
      ;;
    RENAME)
      f=$(json_get "$line" "from")
      t=$(json_get "$line" "to")
      if mv -f "$f" "$t"; then
        printf '{"ok":true,"path":"%s"}\\n' "$(json_esc "$t")"
      else
        printf '{"ok":false,"error":"rename failed"}\\n'
      fi
      ;;
    DELETE)
      deleted=0
      while IFS= read -r dp; do
        [ -z "$dp" ] && continue
        if [ -e "$dp" ] || [ -L "$dp" ]; then
          rm -rf -- "$dp" && deleted=$((deleted + 1))
        fi
      done <<EOF_DEL
$(json_paths_lines "$line")
EOF_DEL
      printf '{"ok":true,"deleted":%s}\\n' "$deleted"
      ;;
    STAT)
      p=$(json_get "$line" "path")
      if [ ! -e "$p" ] && [ ! -L "$p" ]; then
        printf '{"ok":true,"exists":false}\\n'
      elif [ -d "$p" ]; then
        st=$(file_stat "$p" 2>/dev/null || echo "0 0 755")
        mt=$(printf '%s' "$st" | awk '{print $2 * 1000}')
        printf '{"ok":true,"exists":true,"dangling":false,"dir":true,"size":0,"mtime":%s,"mode":493}\\n' "$mt"
      else
        st=$(file_stat "$p" 2>/dev/null || echo "0 0 644")
        sz=$(printf '%s' "$st" | awk '{print $1}')
        mt=$(printf '%s' "$st" | awk '{print $2 * 1000}')
        printf '{"ok":true,"exists":true,"dangling":false,"dir":false,"size":%s,"mtime":%s,"mode":420}\\n' "$sz" "$mt"
      fi
      ;;
    LIST)
      p=$(json_get "$line" "path")
      [ -z "$p" ] && p="$HOME"
      show_hidden=0
      if json_bool "$line" "hidden"; then show_hidden=1; fi
      if [ ! -d "$p" ]; then
        printf '{"ok":false,"error":"Not a directory"}\\n'
      else
        printf '{"ok":true,"path":"%s","entries":[' "$(json_esc "$p")"
        first=1
        count=0
        trunc=false
        for e in "$p"/* "$p"/.[!.]* "$p"/..?*; do
          [ -e "$e" ] || [ -L "$e" ] || continue
          nm=\${e##*/}
          if [ "$show_hidden" -eq 0 ] && [ "\${nm#.}" != "$nm" ]; then continue; fi
          if [ "$count" -ge 5000 ]; then trunc=true; break; fi
          is_dir=false; is_link=false; tdir=false; sz=0; mt=0
          [ -L "$e" ] && is_link=true
          if [ -d "$e" ]; then is_dir=true; tdir=true; fi
          st=$(file_stat "$e" 2>/dev/null || echo "0 0 644")
          if [ "$is_dir" = "false" ]; then sz=$(printf '%s' "$st" | awk '{print $1}'); fi
          mt=$(printf '%s' "$st" | awk '{print $2 * 1000}')
          [ "$first" -eq 0 ] && printf ','
          first=0
          count=$((count + 1))
          printf '{"name":"%s","dir":%s,"size":%s,"mtime":%s,"link":%s,"targetDir":%s}' "$(json_esc "$nm")" "$is_dir" "$sz" "$mt" "$is_link" "$tdir"
        done
        printf '],"truncated":%s}\\n' "$trunc"
      fi
      ;;
    WALK)
      root=$(json_get "$line" "path")
      if [ ! -d "$root" ]; then
        printf '{"ok":false,"error":"Not a directory"}\\n'
      else
        dirs_json=""
        files_json=""
        dfirst=1
        ffirst=1
        skipped=0
        while IFS= read -r item; do
          [ -z "$item" ] && continue
          rel=\${item#"$root"/}
          if [ -L "$item" ]; then
            skipped=$((skipped + 1))
          elif [ -d "$item" ]; then
            [ "$dfirst" -eq 0 ] && dirs_json="$dirs_json,"
            dfirst=0
            dirs_json="$dirs_json\\"$(json_esc "$rel")\\""
          elif [ -f "$item" ]; then
            st=$(file_stat "$item" 2>/dev/null || echo "0 0 644")
            sz=$(printf '%s' "$st" | awk '{print $1}')
            mt=$(printf '%s' "$st" | awk '{print $2 * 1000}')
            [ "$ffirst" -eq 0 ] && files_json="$files_json,"
            ffirst=0
            files_json="$files_json{\\"rel\\":\\"$(json_esc "$rel")\\",\\"size\\":$sz,\\"mtime\\":$mt,\\"mode\\":420}"
          fi
        done <<EOF_WALK
$(find "$root" -mindepth 1 2>/dev/null)
EOF_WALK
        printf '{"ok":true,"dirs":[%s],"files":[%s],"skippedSymlinks":%s}\\n' "$dirs_json" "$files_json" "$skipped"
      fi
      ;;
    GET)
      p=$(json_get "$line" "path")
      off=$(json_num "$line" "offset"); [ -z "$off" ] && off=0
      st=$(file_stat "$p" 2>/dev/null)
      if [ -z "$st" ]; then
        printf '{"ok":false,"error":"stat failed"}\\n'
      else
        tot=$(printf '%s' "$st" | awk '{print $1}')
        mt=$(printf '%s' "$st" | awk '{print $2 * 1000}')
        rem=$((tot - off))
        printf '{"ok":true,"size":%s,"mtime":%s,"mode":420}\\n' "$rem" "$mt"
        if [ "$off" -eq 0 ]; then
          cat "$p"
          h=$(sha256_file "$p")
          printf '{"ok":true,"sha256":"%s"}\\n' "$h"
        else
          tail -c +$((off + 1)) "$p"
        fi
      fi
      ;;
    PUT)
      dest=$(json_get "$line" "path")
      part=$(json_get "$line" "partPath")
      off=$(json_num "$line" "offset"); [ -z "$off" ] && off=0
      sz=$(json_num "$line" "size"); [ -z "$sz" ] && sz=0
      mkdir -p "$(dirname "$dest")" 2>/dev/null || true
      app=0; [ "$off" -gt 0 ] && app=1
      if ! read_exact_to_file "$sz" "$part" "$app"; then
        printf '{"ok":false,"error":"PUT stream read failed"}\\n'
        continue
      fi
      if json_bool "$line" "verifySha256"; then
        IFS= read -r tr
        exp=$(json_get "$tr" "sha256")
        act=$(sha256_file "$part")
        if [ -n "$exp" ] && [ -n "$act" ] && [ "$exp" != "$act" ]; then
          rm -f "$part"
          printf '{"ok":false,"error":"SHA-256 mismatch"}\\n'
          continue
        fi
        mv -f "$part" "$dest"
        printf '{"ok":true,"sha256":"%s"}\\n' "$act"
      else
        pst=$(file_stat "$part" 2>/dev/null || echo "0 0 644")
        psz=$(printf '%s' "$pst" | awk '{print $1}')
        if [ "$off" -gt 0 ] && [ "$psz" -ne $((off + sz)) ]; then
          printf '{"ok":false,"error":"Resumed part size mismatch"}\\n'
          continue
        fi
        mv -f "$part" "$dest"
        printf '{"ok":true,"sha256":null}\\n'
      fi
      ;;
    *)
      printf '{"ok":false,"error":"Unsupported op in POSIX sh fallback"}\\n'
      ;;
  esac
done
`.trim();

export function buildCompressedPythonArg() {
  const zB64 = zlib.deflateSync(Buffer.from(REMOTE_AGENT_PY, "utf8"), { level: 9 }).toString("base64");
  return `exec(__import__('zlib').decompress(__import__('base64').b64decode('${zB64}')))`;
}

export function buildRemoteBootstrapCandidates() {
  const pyArg = buildCompressedPythonArg();
  const shB64 = Buffer.from(POSIX_SH_FALLBACK, "utf8").toString("base64");
  return [
    { id: "python3", command: `python3 -u -c "${pyArg}"` },
    { id: "python", command: `python -u -c "${pyArg}"` },
    { id: "py3", command: `py -3 -u -c "${pyArg}"` },
    { id: "posix-sh", command: `exec sh -c "eval \\"\\$(printf '%s' '${shB64}' | base64 -d)\\""` }
  ];
}

export function buildRemoteBootstrapCommand() {
  return buildRemoteBootstrapCandidates()[0].command;
}

export class FramedChannel {
  constructor(stdin, stdout, onClose, { resolveEofError } = {}) {
    this.stdin = stdin;
    this.stdout = stdout;
    this.onClose = onClose;
    this.resolveEofError = resolveEofError;
    this.chunks = [];
    this.bufferedBytes = 0;
    this.ended = false;
    this.abortedErr = null;
    this.waiter = null;
    this._mutex = Promise.resolve();

    this._onData = chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.length === 0) return;
      this.chunks.push(buf);
      this.bufferedBytes += buf.length;
      this._wake();
    };
    this._onEnd = () => {
      this.ended = true;
      this._wake();
      if (typeof this.onClose === "function") this.onClose();
    };
    this._onError = err => {
      this.abort(err);
    };

    this.stdout.on("data", this._onData);
    this.stdout.on("end", this._onEnd);
    this.stdout.on("close", this._onEnd);
    this.stdout.on("error", this._onError);
    if (this.stdin && typeof this.stdin.on === "function") {
      this.stdin.on("error", this._onError);
    }
  }

  _wake() {
    if (this.waiter) {
      const fn = this.waiter;
      this.waiter = null;
      fn();
    }
  }

  async _eofError(defaultMsg) {
    if (this.abortedErr) return this.abortedErr;
    if (typeof this.resolveEofError === "function") {
      try {
        const resolved = await this.resolveEofError(defaultMsg);
        if (resolved instanceof Error) return resolved;
        if (resolved) return new Error(String(resolved));
      } catch {
        // fall through to default error message
      }
    }
    return new Error(defaultMsg);
  }

  _waitMore() {
    if (this.abortedErr) return Promise.reject(this.abortedErr);
    if (this.ended) return this._eofError("Remote channel closed unexpectedly").then(err => { throw err; });
    return new Promise((resolve, reject) => {
      this.waiter = () => {
        if (this.abortedErr) reject(this.abortedErr);
        else resolve();
      };
    });
  }

  _consumeBytes(n) {
    const out = [];
    let rem = n;
    while (rem > 0 && this.chunks.length > 0) {
      const head = this.chunks[0];
      if (head.length <= rem) {
        out.push(head);
        this.chunks.shift();
        this.bufferedBytes -= head.length;
        rem -= head.length;
      } else {
        out.push(head.subarray(0, rem));
        this.chunks[0] = head.subarray(rem);
        this.bufferedBytes -= rem;
        rem = 0;
      }
    }
    return out.length === 1 ? out[0] : Buffer.concat(out);
  }

  async _readLine() {
    while (true) {
      if (this.abortedErr) throw this.abortedErr;
      let offsetBefore = 0;
      for (let i = 0; i < this.chunks.length; i += 1) {
        const idx = this.chunks[i].indexOf(0x0a);
        if (idx >= 0) {
          const totalToNewline = offsetBefore + idx;
          const lineBuf = this._consumeBytes(totalToNewline);
          this._consumeBytes(1); // consume 0x0a
          const text = lineBuf.toString("utf8");
          return text.endsWith("\r") ? text.slice(0, -1) : text;
        }
        offsetBefore += this.chunks[i].length;
      }
      if (this.ended) {
        throw await this._eofError("Remote channel closed before completing JSON line");
      }
      await this._waitMore();
    }
  }

  async _readJsonLine() {
    const line = await this._readLine();
    return JSON.parse(line);
  }

  async _writeLine(obj) {
    const payload = `${JSON.stringify(obj)}\n`;
    await this._writeRaw(Buffer.from(payload, "utf8"));
  }

  async _writeRaw(buf) {
    if (this.abortedErr) throw this.abortedErr;
    const ok = this.stdin.write(buf);
    if (!ok) {
      await new Promise((resolve, reject) => {
        const onDrain = () => {
          cleanup();
          resolve();
        };
        const onErr = err => {
          cleanup();
          reject(err);
        };
        const cleanup = () => {
          this.stdin.off("drain", onDrain);
          this.stdin.off("error", onErr);
          this.stdin.off("close", onErr);
        };
        this.stdin.on("drain", onDrain);
        this.stdin.on("error", onErr);
        this.stdin.on("close", onErr);
      });
    }
  }

  _enqueueOp(fn) {
    const run = this._mutex.then(fn, fn);
    this._mutex = run.catch(() => {});
    return run;
  }

  requestJson(payload) {
    return this._enqueueOp(async () => {
      if (this.abortedErr) throw this.abortedErr;
      await this._writeLine(payload);
      const res = await this._readJsonLine();
      if (!res?.ok) {
        const err = new Error(res?.error || `Remote ${payload?.op || "request"} failed`);
        err.fromRemoteAgent = true;
        throw err;
      }
      return res;
    });
  }

  streamGet(req, writableFactory, { onChunk } = {}) {
    return this._enqueueOp(async () => {
      if (this.abortedErr) throw this.abortedErr;
      const offset = Number(req.offset || 0);
      let inFrame = false;
      let writable = null;
      try {
        await this._writeLine({ op: "GET", path: req.path, offset });
        const header = await this._readJsonLine();
        if (!header?.ok) {
          throw new Error(header?.error || "Remote GET failed");
        }
        inFrame = true;
        const size = Number(header.size) || 0;
        writable = await writableFactory(header);
        const hash = offset === 0 ? crypto.createHash("sha256") : null;
        let remaining = size;

        const writeToTarget = buf =>
          new Promise((resolve, reject) => {
            if (writable.destroyed) {
              reject(new Error("Destination stream destroyed"));
              return;
            }
            const ok = writable.write(buf);
            if (ok) resolve();
            else {
              const onDrain = () => {
                cleanup();
                resolve();
              };
              const onErr = err => {
                cleanup();
                reject(err);
              };
              const cleanup = () => {
                writable.off("drain", onDrain);
                writable.off("error", onErr);
              };
              writable.on("drain", onDrain);
              writable.on("error", onErr);
            }
          });

        while (remaining > 0) {
          if (this.abortedErr) throw this.abortedErr;
          if (this.bufferedBytes === 0) {
            await this._waitMore();
            continue;
          }
          const take = Math.min(remaining, this.bufferedBytes);
          const chunk = this._consumeBytes(take);
          if (hash) hash.update(chunk);
          await writeToTarget(chunk);
          if (typeof onChunk === "function") onChunk(chunk.length);
          remaining -= chunk.length;
        }

        let remoteSha = null;
        if (offset === 0) {
          const trailer = await this._readJsonLine();
          if (!trailer?.ok) {
            throw new Error(trailer?.error || "Remote GET trailer error");
          }
          remoteSha = trailer.sha256 || null;
          const localSha = hash.digest("hex");
          if (remoteSha && remoteSha !== localSha) {
            throw new Error("SHA-256 mismatch on GET");
          }
        }
        inFrame = false;

        await new Promise((resolve, reject) => {
          if (writable.writableFinished) {
            resolve();
            return;
          }
          const onFinish = () => {
            cleanup();
            resolve();
          };
          const onErr = err => {
            cleanup();
            reject(err);
          };
          const cleanup = () => {
            writable.off("finish", onFinish);
            writable.off("error", onErr);
          };
          writable.on("finish", onFinish);
          writable.on("error", onErr);
          writable.end();
        });

        return {
          size,
          mtime: Number(header.mtime) || 0,
          mode: Number(header.mode) || 0,
          sha256: remoteSha || (hash ? hash.digest("hex") : null)
        };
      } catch (err) {
        if (writable && typeof writable.destroy === "function") writable.destroy(err);
        if (inFrame) this.abort(err);
        throw err;
      }
    });
  }

  streamPut(req, readable, { computeSha256 = true, onChunk } = {}) {
    return this._enqueueOp(async () => {
      if (this.abortedErr) throw this.abortedErr;
      const offset = Number(req.offset || 0);
      const size = Number(req.size) || 0;
      const verifySha256 = Boolean(computeSha256 && offset === 0);
      let inFrame = false;
      try {
        await this._writeLine({
          op: "PUT",
          path: req.path,
          partPath: req.partPath,
          offset,
          size,
          mtime: req.mtime,
          mode: req.mode,
          verifySha256
        });
        inFrame = true;

        const hash = verifySha256 ? crypto.createHash("sha256") : null;
        let sent = 0;

        for await (const rawChunk of readable) {
          if (this.abortedErr) throw this.abortedErr;
          const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
          if (chunk.length === 0) continue;
          if (sent + chunk.length > size) {
            throw new Error("Source stream exceeded declared PUT size");
          }
          if (hash) hash.update(chunk);
          await this._writeRaw(chunk);
          sent += chunk.length;
          if (typeof onChunk === "function") onChunk(chunk.length);
        }

        if (sent !== size) {
          throw new Error(`Unexpected EOF on PUT source (sent ${sent} of ${size})`);
        }

        if (verifySha256) {
          const digest = req.overrideExpectedSha256 || hash.digest("hex");
          await this._writeLine({ sha256: digest });
        }

        const res = await this._readJsonLine();
        inFrame = false;
        if (!res?.ok) {
          throw new Error(res?.error || "Remote PUT failed");
        }
        return { ok: true, sha256: res.sha256 || null };
      } catch (err) {
        if (inFrame) this.abort(err);
        throw err;
      }
    });
  }

  abort(err) {
    if (this.abortedErr) return;
    this.abortedErr = err instanceof Error ? err : new Error(String(err || "Channel aborted"));
    this._wake();
    try {
      this.stdout.off("data", this._onData);
      this.stdout.off("end", this._onEnd);
      this.stdout.off("close", this._onEnd);
      this.stdout.off("error", this._onError);
    } catch {
      // ignore
    }
  }
}
