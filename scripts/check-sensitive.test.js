import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  checkPngMetadata,
  getLocalIdentityPatterns,
  loadCustomPatterns,
  scanImageFile,
  scanText
} from "./check-sensitive.mjs";
import { buildFfmpegFilterGraph, parseBoxSpec, parseTsvBoxes } from "./sanitize-screenshot.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

test("scanText detects private keys, API tokens, and hardcoded secrets while allowing placeholders", () => {
  const privKey = ["-----BEGIN", "RSA PRIVATE", "KEY-----"].join(" ");
  const ghTok = ["ghp", "AbCdEfGhIjKlMnOpQrStUvWx0123"].join("_");
  const openAi = ["sk", "proj", "AbCdEfGhIjKlMnOpQrStUvWx0123"].join("-");
  const awsKey = "AKIA" + "0123456789ABCDEF";
  const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"].join(".");
  const pwdLine = ["const", "password", "=", '"MyS3cr3tP@ss99";'].join(" ");

  const risky = [privKey, ghTok, openAi, awsKey, jwt, pwdLine].join("\n");
  const findings = scanText(risky, "sample.js", { includeLocalIdentity: false });
  const rules = new Set(findings.map(f => f.rule));

  assert.equal(rules.has("private-key"), true);
  assert.equal(rules.has("github-token"), true);
  assert.equal(rules.has("openai-key"), true);
  assert.equal(rules.has("aws-access-key"), true);
  assert.equal(rules.has("jwt-token"), true);
  assert.equal(rules.has("hardcoded-secret"), true);

  const safe = [
    'const password = "<password>";',
    'const api_key = "example-key-value";',
    'const token = process.env.MY_TOKEN;',
    'Authorization: Bearer <token>',
    'const dummy = "placeholder-secret-123";'
  ].join("\n");
  assert.deepEqual(scanText(safe, "safe.js", { includeLocalIdentity: false }), []);
});

test("scanText detects real OS user paths and private IPs while allowing standard placeholders", () => {
  const winReal = ["C:", "Users", "alice99", ".config", "herdr-app"].join("\\");
  const posixReal = ["", "home", "alice99", "projects"].join("/");
  const macReal = ["", "Users", "alice99", "Desktop"].join("/");
  const lanIp = ["192", "168", "1", "42"].join(".");
  const corpIp = ["10", "24", "8", "15"].join(".");

  const risky = [winReal, posixReal, macReal, `ssh user@${lanIp}`, `http://${corpIp}:8080`].join("\n");
  const findings = scanText(risky, "paths.md", { includeLocalIdentity: false });

  assert.equal(findings.filter(f => f.rule === "os-user-path").length, 3);
  assert.equal(findings.filter(f => f.rule === "private-ip").length, 2);

  const safe = [
    ["C:", "Users", "demo", ".config", "herdr-app"].join("\\"),
    ["C:", "Users", "<win-user>", ".config", "herdr-app"].join("\\"),
    ["", "home", "user", "repo"].join("/"),
    ["", "home", "...", "httpdocs"].join("/"),
    "http://127.0.0.1:8080",
    "ssh demo@192.0.2.10"
  ].join("\n");
  assert.deepEqual(scanText(safe, "safe-paths.md", { includeLocalIdentity: false }), []);
});

test("getLocalIdentityPatterns matches exact segment boundaries without false positives on compound names", () => {
  const localPatterns = getLocalIdentityPatterns({
    hostname: "dev-station-99",
    username: "sampleuser"
  });

  const hits = scanText(
    "connected to dev-station-99/t1 as sampleuser on https://github.com/sampleusernetnam/repo",
    "doc.md",
    { localPatterns }
  );

  // Expect hits for dev-station-99 and sampleuser, but NOT sampleusernetnam
  assert.equal(hits.length, 2);
  assert.equal(
    scanText("https://github.com/sampleusernetnam/repo", "doc.md", { localPatterns }).length,
    0
  );
});

test("loadCustomPatterns parses comments, literals, and regex lines", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "patterns-test-"));
  try {
    const file = path.join(tmpDir, ".sensitive-patterns.local");
    fs.writeFileSync(
      file,
      "# comment\n\nsecret-nas-host\n/internal-[0-9]{3}/i\n",
      "utf8"
    );
    const customPatterns = loadCustomPatterns(file);
    assert.equal(customPatterns.length, 2);

    const hits = scanText("ssh ops@secret-nas-host and INTERNAL-404", "notes.md", {
      includeLocalIdentity: false,
      customPatterns
    });
    assert.equal(hits.length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("checkPngMetadata detects tEXt chunks and passes clean PNG buffers", () => {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const makeChunk = (type, dataBuf) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(dataBuf.length, 0);
    const t = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    return Buffer.concat([len, t, dataBuf, crc]);
  };

  const cleanPng = Buffer.concat([sig, makeChunk("IHDR", Buffer.alloc(13)), makeChunk("IEND", Buffer.alloc(0))]);
  assert.deepEqual(checkPngMetadata(cleanPng), []);

  const dirtyPng = Buffer.concat([
    sig,
    makeChunk("IHDR", Buffer.alloc(13)),
    makeChunk("tEXt", Buffer.from("Author\0someone")),
    makeChunk("IEND", Buffer.alloc(0))
  ]);
  assert.deepEqual(checkPngMetadata(dirtyPng), ["tEXt"]);
});

test("scanImageFile runs OCR and catches sensitive text inside images", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "img-scan-test-"));
  try {
    const fakePng = path.join(tmpDir, "shot.png");
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    fs.writeFileSync(fakePng, sig);

    const cleanFindings = scanImageFile(fakePng, "shot.png", {
      includeLocalIdentity: false,
      ocrRunner: () => ({ status: 0, stdout: "Files\nREADME.md\nsrc/" })
    });
    assert.deepEqual(cleanFindings, []);

    const leakyText = ["pwsh", ["C:", "Users", "alice99", "secret"].join("\\")].join(" ");
    const dirtyFindings = scanImageFile(fakePng, "shot.png", {
      includeLocalIdentity: false,
      ocrRunner: () => ({ status: 0, stdout: leakyText })
    });
    assert.equal(dirtyFindings.length, 1);
    assert.equal(dirtyFindings[0].rule, "os-user-path");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("sanitize-screenshot helpers parse TSV boxes, box specs, and build ffmpeg filter graphs", () => {
  const tsv = [
    "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
    "5\t1\t1\t1\t1\t1\t100\t200\t80\t20\t95\tdev-host-99",
    "5\t1\t1\t1\t2\t1\t100\t240\t60\t20\t95\tREADME.md"
  ].join("\n");

  const boxes = parseTsvBoxes(tsv, txt => txt.includes("dev-host-99"), 4);
  assert.equal(boxes.length, 1);
  assert.deepEqual(boxes[0], { x: 96, y: 196, w: 88, h: 28, text: "dev-host-99" });

  const boxSpec = parseBoxSpec("10,20,120,24:#17191d:demo-host");
  assert.deepEqual(boxSpec, {
    x: 10,
    y: 20,
    w: 120,
    h: 24,
    color: "#17191d",
    replacement: "demo-host"
  });

  const graph = buildFfmpegFilterGraph({
    crop: "596:1045:1320:55",
    boxes: [boxSpec],
    fontPath: "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"
  });
  assert.match(graph, /^crop=596:1045:1320:55,drawbox=x=10:y=20:w=120:h=24:color=0x17191d@1:t=fill,drawtext=/);
});

test("privacy-guard.mjs Antigravity PreToolUse hook enforces allow, deny, and force_ask", () => {
  const hookScript = path.join(repoRoot, ".agents", "hooks", "privacy-guard.mjs");
  const invokeHook = payload => {
    const res = spawnSync("node", [hookScript], {
      input: JSON.stringify(payload),
      encoding: "utf8"
    });
    assert.equal(res.status, 0, `hook exited non-zero: ${res.stderr}`);
    return JSON.parse(res.stdout.trim());
  };

  assert.deepEqual(
    invokeHook({
      toolCall: { name: "write_file", args: { Path: "README.md", Content: "Hello demo user" } }
    }),
    { decision: "allow" }
  );

  const leakyPath = ["C:", "Users", "alice99", "secret"].join("\\");
  const writeDeny = invokeHook({
    toolCall: { name: "write_file", args: { Path: "notes.md", Content: leakyPath } }
  });
  assert.equal(writeDeny.decision, "deny");

  const editDeny = invokeHook({
    toolCall: {
      name: "edit_file",
      args: {
        Path: "notes.md",
        Edits: [{ Target: "old", Replacement: `ssh ops@${["192", "168", "50", "10"].join(".")}` }]
      }
    }
  });
  assert.equal(editDeny.decision, "deny");

  const noVerifyDeny = invokeHook({
    toolCall: { name: "run_command", args: { CommandLine: 'git commit --no-verify -m "test"' } }
  });
  assert.equal(noVerifyDeny.decision, "deny");

  const pushAsk = invokeHook({
    toolCall: { name: "run_command", args: { CommandLine: "git push origin main" } }
  });
  assert.equal(pushAsk.decision, "force_ask");

  assert.deepEqual(
    invokeHook({
      toolCall: { name: "run_command", args: { CommandLine: "node --test ./scripts/check-sensitive.test.js" } }
    }),
    { decision: "allow" }
  );
});
