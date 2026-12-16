#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  getLocalIdentityPatterns,
  loadCustomPatterns,
  scanImageFile,
  scanText
} from "./check-sensitive.mjs";

const DEFAULT_FONT_CANDIDATES = [
  "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
  "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
  "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
  "C:/Windows/Fonts/consola.ttf"
];

export function findDefaultFont() {
  for (const candidate of DEFAULT_FONT_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function parseBoxSpec(spec) {
  const raw = String(spec || "").trim();
  const parts = raw.split(":");
  const coords = (parts[0] || "").split(",").map(Number);
  if (coords.length !== 4 || coords.some(n => !Number.isFinite(n) || n < 0)) {
    throw new Error(`Invalid --box coordinates: "${spec}". Expected x,y,w,h[:#rrggbb[:replacement]]`);
  }
  const [x, y, w, h] = coords.map(n => Math.round(n));
  if (w <= 0 || h <= 0) {
    throw new Error(`Box width and height must be positive: "${spec}"`);
  }
  const color = parts[1] && parts[1].trim() ? parts[1].trim() : "#17191d";
  const replacement = parts.length > 2 ? parts.slice(2).join(":") : "";
  return { x, y, w, h, color, replacement };
}

export function parseTsvBoxes(tsvText, matcherFn, padding = 4) {
  if (typeof tsvText !== "string" || !tsvText.trim()) return [];
  const lines = tsvText.split(/\r?\n/);
  if (lines.length < 2) return [];

  const boxes = [];
  const lineGroups = new Map();

  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split("\t");
    if (cols.length < 12) continue;
    const left = Number(cols[6]);
    const top = Number(cols[7]);
    const width = Number(cols[8]);
    const height = Number(cols[9]);
    const text = cols.slice(11).join("\t").trim();
    if (!text || !Number.isFinite(left) || !Number.isFinite(top) || width <= 0 || height <= 0) {
      continue;
    }

    const lineKey = `${cols[1]}:${cols[2]}:${cols[3]}:${cols[4]}`;
    if (!lineGroups.has(lineKey)) lineGroups.set(lineKey, []);
    lineGroups.get(lineKey).push({ x: left, y: top, w: width, h: height, text });

    if (matcherFn(text)) {
      boxes.push({
        x: Math.max(0, left - padding),
        y: Math.max(0, top - padding),
        w: width + padding * 2,
        h: height + padding * 2,
        text
      });
    }
  }

  // Also check whole OCR lines in case a multi-token sensitive pattern spans tokens
  for (const tokens of lineGroups.values()) {
    const joined = tokens.map(t => t.text).join(" ");
    if (tokens.length > 1 && matcherFn(joined)) {
      const minX = Math.min(...tokens.map(t => t.x));
      const minY = Math.min(...tokens.map(t => t.y));
      const maxX = Math.max(...tokens.map(t => t.x + t.w));
      const maxY = Math.max(...tokens.map(t => t.y + t.h));
      boxes.push({
        x: Math.max(0, minX - padding),
        y: Math.max(0, minY - padding),
        w: maxX - minX + padding * 2,
        h: maxY - minY + padding * 2,
        text: joined
      });
    }
  }

  return boxes;
}

function escapeDrawtext(value) {
  return String(value)
    .replace(/\\/g, "\\\\\\\\")
    .replace(/:/g, "\\:")
    .replace(/'/g, "\\'")
    .replace(/%/g, "\\%");
}

function normalizeDrawboxColor(color) {
  const c = String(color || "#17191d").trim();
  if (/^#[0-9a-fA-F]{6}$/.test(c)) return `0x${c.slice(1)}`;
  return c;
}

export function buildFfmpegFilterGraph({ crop = "", boxes = [], fontPath = null } = {}) {
  const filters = [];
  if (crop) {
    if (!/^\d+:\d+:\d+:\d+$/.test(crop.trim())) {
      throw new Error(`Invalid --crop value "${crop}". Expected w:h:x:y`);
    }
    filters.push(`crop=${crop.trim()}`);
  }

  for (const box of boxes) {
    const color = normalizeDrawboxColor(box.color);
    filters.push(`drawbox=x=${box.x}:y=${box.y}:w=${box.w}:h=${box.h}:color=${color}@1:t=fill`);
    if (box.replacement) {
      const fontSize = Math.max(10, Math.min(24, Math.round(box.h * 0.68)));
      const textY = box.y + Math.max(2, Math.floor((box.h - fontSize) / 2));
      const fontClause = fontPath ? `fontfile='${escapeDrawtext(fontPath)}':` : "";
      filters.push(
        `drawtext=${fontClause}text='${escapeDrawtext(box.replacement)}':fontcolor=0xd4d4d8:fontsize=${fontSize}:x=${box.x + 4}:y=${textY}`
      );
    }
  }

  return filters.join(",");
}

function printUsage() {
  process.stdout.write(
    [
      "Usage: node scripts/sanitize-screenshot.mjs --in <raw.png> --out <clean.png> [options]",
      "",
      "Options:",
      "  --crop <w:h:x:y>                      Crop image before masking",
      "  --box <x,y,w,h[:#rrggbb[:label]]>     Solid mask (or replace with label text); repeatable",
      "  --auto-redact                         Run tesseract TSV OCR and mask sensitive words/lines",
      "  --color <#rrggbb>                     Default mask fill color for --auto-redact (default #17191d)",
      "  --skip-verify                         Skip final OCR verification after export"
    ].join("\n") + "\n"
  );
}

function runCli() {
  const args = process.argv.slice(2);
  let inPath = "";
  let outPath = "";
  let crop = "";
  let autoRedact = false;
  let defaultColor = "#17191d";
  let skipVerify = false;
  const boxes = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--in") inPath = args[++i] || "";
    else if (a === "--out") outPath = args[++i] || "";
    else if (a === "--crop") crop = args[++i] || "";
    else if (a === "--box") boxes.push(parseBoxSpec(args[++i] || ""));
    else if (a === "--auto-redact") autoRedact = true;
    else if (a === "--color") defaultColor = args[++i] || "#17191d";
    else if (a === "--skip-verify") skipVerify = true;
    else if (a === "--help" || a === "-h") {
      printUsage();
      process.exit(0);
    }
  }

  if (!inPath || !outPath) {
    printUsage();
    process.exit(1);
  }

  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, "..");
  const absIn = path.resolve(inPath);
  const absOut = path.resolve(outPath);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-sanitize-"));
  try {
    let workingIn = absIn;
    let remainingCrop = crop;

    // If both --crop and --auto-redact are requested, crop first so TSV coordinates match.
    if (crop && autoRedact) {
      const croppedTmp = path.join(tmpDir, "cropped.png");
      const cropGraph = buildFfmpegFilterGraph({ crop });
      const cropRes = spawnSync(
        "ffmpeg",
        ["-y", "-v", "error", "-i", absIn, "-vf", cropGraph, "-map_metadata", "-1", croppedTmp],
        { encoding: "utf8" }
      );
      if (cropRes.status !== 0) {
        throw new Error(`ffmpeg crop failed: ${cropRes.stderr || cropRes.status}`);
      }
      workingIn = croppedTmp;
      remainingCrop = "";
    }

    if (autoRedact) {
      const tsvRes = spawnSync("tesseract", [workingIn, "stdout", "tsv"], {
        encoding: "utf8",
        timeout: 15000
      });
      if (tsvRes.error) {
        throw new Error(`tesseract failed: ${tsvRes.error.message}`);
      }
      const localPatterns = getLocalIdentityPatterns();
      const customPatterns = loadCustomPatterns(path.join(repoRoot, ".sensitive-patterns.local"));
      const autoBoxes = parseTsvBoxes(tsvRes.stdout || "", text => {
        return scanText(text, "<ocr>", { localPatterns, customPatterns }).length > 0;
      });
      for (const b of autoBoxes) {
        boxes.push({ x: b.x, y: b.y, w: b.w, h: b.h, color: defaultColor, replacement: "" });
      }
    }

    const fontPath = boxes.some(b => b.replacement) ? findDefaultFont() : null;
    const vf = buildFfmpegFilterGraph({ crop: remainingCrop, boxes, fontPath });
    const ffArgs = ["-y", "-v", "error", "-i", workingIn];
    if (vf) {
      ffArgs.push("-vf", vf);
    }
    ffArgs.push("-map_metadata", "-1", absOut);

    const ffRes = spawnSync("ffmpeg", ffArgs, { encoding: "utf8" });
    if (ffRes.status !== 0) {
      throw new Error(`ffmpeg failed: ${ffRes.stderr || ffRes.status}`);
    }

    if (!skipVerify) {
      const localPatterns = getLocalIdentityPatterns();
      const customPatterns = loadCustomPatterns(path.join(repoRoot, ".sensitive-patterns.local"));
      const findings = scanImageFile(absOut, outPath, {
        localPatterns,
        customPatterns,
        quiet: true
      });
      if (findings.length > 0) {
        process.stderr.write(
          `[sanitize-screenshot] Warning: output still triggered ${findings.length} finding(s):\n` +
            findings.map(f => `- ${f.file} [${f.rule}] ${f.snippet}`).join("\n") +
            "\n"
        );
        process.exit(1);
      }
    }

    process.stdout.write(`[sanitize-screenshot] Wrote clean image to ${outPath}\n`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
