#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

const SAFE_PATH_USERS = new Set([
  "demo",
  "user",
  "you",
  "your",
  "your-name",
  "alice",
  "bob",
  "dev",
  "example",
  "test",
  "username",
  "your-user",
  "runner",
  "runneradmin",
  "ubuntu",
  "a",
  "ab"
]);

const GENERIC_IDENTITIES = new Set([
  "localhost",
  "root",
  "user",
  "admin",
  "administrator",
  "demo",
  "runner",
  "runneradmin",
  "ubuntu",
  "vscode",
  "codespace",
  "nobody"
]);

const PLACEHOLDER_VALUE_RE =
  /^(?:example|dummy|test|fake|placeholder|changeme|sample|redacted|none|null|true|false|your[_-]|xxx+|\*+|\.\.\.)/i;

export function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function redactSnippet(value) {
  const s = String(value || "").replace(/\s+/g, " ").trim();
  if (s.length <= 12) return s;
  return `${s.slice(0, 4)}...${s.slice(-4)}`;
}

export function loadCustomPatterns(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, "utf8");
  const patterns = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const regexMatch = line.match(/^\/(.+)\/([a-z]*)$/i);
    if (regexMatch) {
      try {
        const flags = regexMatch[2].replace(/g/g, "");
        patterns.push({
          label: `custom(${line})`,
          regex: new RegExp(regexMatch[1], flags)
        });
      } catch {
        // Ignore malformed custom regex line rather than crashing hook.
      }
      continue;
    }

    patterns.push({
      label: `custom(${line})`,
      regex: new RegExp(`(?<![A-Za-z0-9])${escapeRegex(line)}(?![A-Za-z0-9])`, "i")
    });
  }
  return patterns;
}

export function getLocalIdentityPatterns({
  hostname = os.hostname(),
  username = safeUsername()
} = {}) {
  const candidates = new Set();
  for (const val of [hostname, username]) {
    if (typeof val !== "string") continue;
    const trimmed = val.trim();
    if (trimmed.length < 4) continue;
    if (GENERIC_IDENTITIES.has(trimmed.toLowerCase())) continue;
    candidates.add(trimmed);
    if (trimmed.includes(".")) {
      const shortHost = trimmed.split(".")[0];
      if (shortHost.length >= 4 && !GENERIC_IDENTITIES.has(shortHost.toLowerCase())) {
        candidates.add(shortHost);
      }
    }
  }

  return Array.from(candidates).map(ident => ({
    label: "local-identity",
    regex: new RegExp(`(?<![A-Za-z0-9])${escapeRegex(ident)}(?![A-Za-z0-9])`, "i")
  }));
}

function safeUsername() {
  try {
    return os.userInfo().username || "";
  } catch {
    return process.env.USER || process.env.USERNAME || "";
  }
}

function isPlaceholderSecretValue(val) {
  const trimmed = String(val || "").trim();
  if (!trimmed) return true;
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) return true;
  if (trimmed.includes("${") || trimmed.startsWith("$") || trimmed.includes("process.env")) return true;
  if (PLACEHOLDER_VALUE_RE.test(trimmed)) return true;
  if (/^<[^>]+>$/.test(trimmed)) return true;
  return false;
}

function isSafePathUser(name) {
  if (!name) return true;
  const trimmed = name.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith("<") || trimmed.endsWith(">")) return true;
  if (trimmed.startsWith("$") || trimmed.startsWith("{") || trimmed.startsWith("%")) return true;
  if (trimmed === "..." || trimmed === "…" || trimmed === "*") return true;
  return SAFE_PATH_USERS.has(trimmed.toLowerCase());
}

function isValidIpv4(ip) {
  const parts = ip.split(".").map(Number);
  return parts.length === 4 && parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255);
}

const TOKEN_PATTERNS = [
  {
    rule: "private-key",
    regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/
  },
  {
    rule: "github-token",
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/
  },
  {
    rule: "openai-key",
    regex: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/
  },
  {
    rule: "aws-access-key",
    regex: /\bAKIA[0-9A-Z]{16}\b/
  },
  {
    rule: "google-api-key",
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/
  },
  {
    rule: "slack-token",
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/
  },
  {
    rule: "jwt-token",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/
  }
];

const BEARER_RE = /\bBearer\s+([A-Za-z0-9._~+/-]{24,}=*)/g;
const ASSIGNMENT_RE =
  /\b(?:password|passwd|pwd|secret|api_key|apikey|access_token|auth_token|private_key)\b\s*[:=]\s*(['"`])([^'"`\r\n]{6,})\1/gi;
const OS_PATH_RE =
  /(?:[A-Za-z]:(?:\\+|\/)Users(?:\\+|\/)|(?:^|[\s"'`(=:])\/(?:home|Users)\/)([^\s\\/"'`),;:]+)/g;
const PRIVATE_IP_RE =
  /\b((?:10\.\d{1,3}\.\d{1,3}\.\d{1,3})|(?:192\.168\.\d{1,3}\.\d{1,3})|(?:172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}))\b/g;

export function scanText(content, filePath = "<input>", options = {}) {
  if (typeof content !== "string" || content.length === 0) return [];
  const findings = [];
  const includeLocalIdentity = options.includeLocalIdentity !== false;
  const localPatterns = includeLocalIdentity
    ? options.localPatterns || getLocalIdentityPatterns()
    : [];
  const customPatterns = options.customPatterns || [];

  const lines = content.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (!line) continue;
    const lineNo = idx + 1;

    for (const { rule, regex } of TOKEN_PATTERNS) {
      const m = line.match(regex);
      if (m) {
        findings.push({
          file: filePath,
          line: lineNo,
          rule,
          snippet: redactSnippet(m[0])
        });
      }
    }

    BEARER_RE.lastIndex = 0;
    let bm;
    while ((bm = BEARER_RE.exec(line)) !== null) {
      if (!isPlaceholderSecretValue(bm[1])) {
        findings.push({
          file: filePath,
          line: lineNo,
          rule: "bearer-token",
          snippet: `Bearer ${redactSnippet(bm[1])}`
        });
      }
    }

    ASSIGNMENT_RE.lastIndex = 0;
    let am;
    while ((am = ASSIGNMENT_RE.exec(line)) !== null) {
      if (!isPlaceholderSecretValue(am[2])) {
        findings.push({
          file: filePath,
          line: lineNo,
          rule: "hardcoded-secret",
          snippet: redactSnippet(am[0])
        });
      }
    }

    OS_PATH_RE.lastIndex = 0;
    let pm;
    while ((pm = OS_PATH_RE.exec(line)) !== null) {
      const userPart = pm[1].replace(/\\+$/, "");
      if (!isSafePathUser(userPart)) {
        findings.push({
          file: filePath,
          line: lineNo,
          rule: "os-user-path",
          snippet: redactSnippet(pm[0].trim())
        });
      }
    }

    PRIVATE_IP_RE.lastIndex = 0;
    let ipm;
    while ((ipm = PRIVATE_IP_RE.exec(line)) !== null) {
      if (isValidIpv4(ipm[1])) {
        findings.push({
          file: filePath,
          line: lineNo,
          rule: "private-ip",
          snippet: ipm[1]
        });
      }
    }

    for (const pat of localPatterns) {
      const m = line.match(pat.regex);
      if (m) {
        findings.push({
          file: filePath,
          line: lineNo,
          rule: pat.label,
          snippet: redactSnippet(m[0])
        });
      }
    }

    for (const pat of customPatterns) {
      const m = line.match(pat.regex);
      if (m) {
        findings.push({
          file: filePath,
          line: lineNo,
          rule: pat.label,
          snippet: redactSnippet(m[0])
        });
      }
    }
  }

  return findings;
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SENSITIVE_PNG_CHUNKS = new Set(["tEXt", "iTXt", "zTXt", "eXIf"]);

export function checkPngMetadata(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) return [];
  if (!buffer.subarray(0, 8).equals(PNG_SIG)) return [];

  const found = [];
  let pos = 8;
  while (pos + 12 <= buffer.length) {
    const len = buffer.readUInt32BE(pos);
    const type = buffer.subarray(pos + 4, pos + 8).toString("ascii");
    if (SENSITIVE_PNG_CHUNKS.has(type)) {
      found.push(type);
    }
    pos += 12 + len;
    if (type === "IEND") break;
  }
  return found;
}

export function scanImageFile(filePath, displayPath = filePath, options = {}) {
  const findings = [];
  let buf;
  try {
    buf = fs.readFileSync(filePath);
  } catch (err) {
    return [
      {
        file: displayPath,
        line: 0,
        rule: "image-read-error",
        snippet: String(err?.message || err)
      }
    ];
  }

  if (path.extname(displayPath).toLowerCase() === ".png") {
    const metaChunks = checkPngMetadata(buf);
    if (metaChunks.length > 0) {
      findings.push({
        file: displayPath,
        line: 0,
        rule: "png-metadata",
        snippet: `Found metadata chunk(s): ${metaChunks.join(", ")}`
      });
    }
  }

  const runOcr =
    options.ocrRunner ||
    (targetPath => {
      const res = spawnSync("tesseract", [targetPath, "stdout"], {
        encoding: "utf8",
        timeout: 15000
      });
      return res;
    });

  const ocr = runOcr(filePath);
  if (ocr?.error && ocr.error.code === "ENOENT") {
    if (options.strictOcr) {
      findings.push({
        file: displayPath,
        line: 0,
        rule: "ocr-missing",
        snippet: "tesseract binary not found"
      });
    } else if (!options.quiet) {
      process.stderr.write(`[check-sensitive] Warning: tesseract not found; skipped OCR for ${displayPath}\n`);
    }
  } else if (typeof ocr?.stdout === "string" && ocr.stdout.trim()) {
    const textFindings = scanText(ocr.stdout, `${displayPath} (OCR)`, options);
    findings.push(...textFindings);
  }

  return findings;
}

export function isImagePath(filePath) {
  return IMAGE_EXTENSIONS.has(path.extname(String(filePath || "")).toLowerCase());
}

export function isLikelyBinary(buffer) {
  if (!Buffer.isBuffer(buffer)) return false;
  const len = Math.min(buffer.length, 4096);
  for (let i = 0; i < len; i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

function buildScanOptions(repoRoot, options = {}) {
  const includeLocalIdentity = options.ci ? false : options.includeLocalIdentity !== false;
  const customFile = options.customPatternsPath || path.join(repoRoot, ".sensitive-patterns.local");
  const customPatterns = options.ci ? [] : loadCustomPatterns(customFile);
  const localPatterns = includeLocalIdentity ? getLocalIdentityPatterns(options.identity) : [];
  return {
    ...options,
    includeLocalIdentity,
    localPatterns,
    customPatterns
  };
}

function listGitFiles(repoRoot, args) {
  const res = spawnSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.status}`);
  }
  return res.stdout
    .split("\0")
    .map(s => s.trim())
    .filter(Boolean);
}

export function scanStaged(repoRoot, options = {}) {
  const scanOpts = buildScanOptions(repoRoot, options);
  const files = listGitFiles(repoRoot, ["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"]);
  const findings = [];
  const stagedImages = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-sensitive-"));

  try {
    for (const relPath of files) {
      if (relPath === ".sensitive-patterns.local") {
        findings.push({
          file: relPath,
          line: 0,
          rule: "forbidden-local-file",
          snippet: ".sensitive-patterns.local must never be committed"
        });
        continue;
      }

      const show = spawnSync("git", ["show", `:${relPath}`], {
        cwd: repoRoot,
        encoding: null,
        maxBuffer: 32 * 1024 * 1024
      });
      if (show.status !== 0 || !Buffer.isBuffer(show.stdout)) continue;

      if (isImagePath(relPath)) {
        stagedImages.push(relPath);
        const tmpImg = path.join(tmpDir, path.basename(relPath));
        fs.writeFileSync(tmpImg, show.stdout);
        findings.push(...scanImageFile(tmpImg, relPath, scanOpts));
      } else if (!isLikelyBinary(show.stdout)) {
        findings.push(...scanText(show.stdout.toString("utf8"), relPath, scanOpts));
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  return { files, stagedImages, findings };
}

export function scanAllTracked(repoRoot, options = {}) {
  const scanOpts = buildScanOptions(repoRoot, options);
  const files = listGitFiles(repoRoot, ["ls-files", "-z"]);
  const findings = [];
  for (const relPath of files) {
    const absPath = path.join(repoRoot, relPath);
    if (!fs.existsSync(absPath)) continue;
    if (isImagePath(relPath)) {
      findings.push(...scanImageFile(absPath, relPath, scanOpts));
    } else {
      const buf = fs.readFileSync(absPath);
      if (!isLikelyBinary(buf)) {
        findings.push(...scanText(buf.toString("utf8"), relPath, scanOpts));
      }
    }
  }
  return { files, findings };
}

export function scanFileList(repoRoot, filePaths, options = {}) {
  const scanOpts = buildScanOptions(repoRoot, options);
  const findings = [];
  for (const p of filePaths) {
    const absPath = path.isAbsolute(p) ? p : path.resolve(repoRoot, p);
    const displayPath = path.relative(repoRoot, absPath) || p;
    if (!fs.existsSync(absPath)) continue;
    if (isImagePath(absPath)) {
      findings.push(...scanImageFile(absPath, displayPath, scanOpts));
    } else {
      const buf = fs.readFileSync(absPath);
      if (!isLikelyBinary(buf)) {
        findings.push(...scanText(buf.toString("utf8"), displayPath, scanOpts));
      }
    }
  }
  return { files: filePaths, findings };
}

export function formatFindings(findings) {
  return findings
    .map(f => `- ${f.file}${f.line ? `:${f.line}` : ""} [${f.rule}] ${f.snippet}`)
    .join("\n");
}

function runCli() {
  const args = process.argv.slice(2);
  let mode = "staged";
  let ci = false;
  let strictOcr = false;
  let stdinVirtualPath = null;
  const explicitFiles = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--staged") mode = "staged";
    else if (a === "--all") mode = "all";
    else if (a === "--ci") ci = true;
    else if (a === "--strict-ocr") strictOcr = true;
    else if (a === "--stdin-text") {
      mode = "stdin";
      stdinVirtualPath = args[++i] || "<stdin>";
    } else if (a === "--files") {
      mode = "files";
      while (i + 1 < args.length && !args[i + 1].startsWith("--")) {
        explicitFiles.push(args[++i]);
      }
    } else if (!a.startsWith("--") && mode === "files") {
      explicitFiles.push(a);
    }
  }

  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, "..");

  let result;
  if (mode === "stdin") {
    const input = fs.readFileSync(0, "utf8");
    const scanOpts = buildScanOptions(repoRoot, { ci, strictOcr });
    result = { findings: scanText(input, stdinVirtualPath, scanOpts) };
  } else if (mode === "all") {
    result = scanAllTracked(repoRoot, { ci, strictOcr });
  } else if (mode === "files") {
    result = scanFileList(repoRoot, explicitFiles, { ci, strictOcr });
  } else {
    result = scanStaged(repoRoot, { ci, strictOcr });
  }

  if (result.findings.length > 0) {
    process.stderr.write(
      `[check-sensitive] Blocked: found ${result.findings.length} potential sensitive item(s):\n${formatFindings(result.findings)}\n`
    );
    process.exit(1);
  }
  process.stdout.write(`[check-sensitive] OK (${mode}, 0 findings).\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
