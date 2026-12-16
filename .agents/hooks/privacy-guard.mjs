#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  formatFindings,
  getLocalIdentityPatterns,
  isImagePath,
  loadCustomPatterns,
  scanAllTracked,
  scanStaged,
  scanText
} from "../../scripts/check-sensitive.mjs";

function emit(payload) {
  process.stdout.write(JSON.stringify(payload) + "\n");
}

function getRepoRoot() {
  const hookDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(hookDir, "../..");
}

function extractWriteTexts(toolName, args) {
  const texts = [];
  if (toolName === "write_file") {
    if (typeof args?.Content === "string") texts.push(args.Content);
  } else if (toolName === "edit_file") {
    if (typeof args?.Replacement === "string") texts.push(args.Replacement);
    if (Array.isArray(args?.Edits)) {
      for (const edit of args.Edits) {
        if (typeof edit?.Replacement === "string") texts.push(edit.Replacement);
      }
    }
  }
  return texts;
}

function checkWriteOrEdit(repoRoot, toolName, args) {
  const targetPath = String(args?.Path || "");
  if (path.basename(targetPath) === ".sensitive-patterns.local") {
    return { decision: "allow" };
  }

  const texts = extractWriteTexts(toolName, args);
  if (texts.length === 0) return { decision: "allow" };

  const localPatterns = getLocalIdentityPatterns();
  const customPatterns = loadCustomPatterns(path.join(repoRoot, ".sensitive-patterns.local"));
  const displayPath = targetPath ? path.relative(repoRoot, targetPath) || targetPath : "<edit>";

  const findings = [];
  for (const text of texts) {
    findings.push(...scanText(text, displayPath, { localPatterns, customPatterns }));
  }

  if (findings.length > 0) {
    return {
      decision: "deny",
      reason: `Privacy guard blocked ${toolName} on ${displayPath}:\n${formatFindings(findings)}`
    };
  }
  return { decision: "allow" };
}

function hasPendingImageChanges(repoRoot) {
  const res = spawnSync("git", ["status", "--porcelain"], {
    cwd: repoRoot,
    encoding: "utf8"
  });
  if (res.status !== 0) return [];
  return res.stdout
    .split(/\r?\n/)
    .map(line => line.slice(3).trim())
    .filter(p => p && isImagePath(p));
}

function checkRunCommand(repoRoot, args) {
  const cmd = String(args?.CommandLine || "");
  if (!cmd.trim()) return { decision: "allow" };

  // Block bypassing git hooks via --no-verify or git commit -n
  if (
    /\bgit\b[^;&|\n]*\b(commit|push)\b[^;&|\n]*--no-verify\b/i.test(cmd) ||
    /\bgit\b[^;&|\n]*\bcommit\b[^;&|\n]*\s-[a-zA-Z]*n[a-zA-Z]*(?:\s|$)/i.test(cmd)
  ) {
    return {
      decision: "deny",
      reason: "Blocked: --no-verify / -n is disallowed by project privacy policy."
    };
  }

  if (/\bgit\b[^;&|\n]*\bpush\b/i.test(cmd)) {
    const { findings } = scanAllTracked(repoRoot, { quiet: true });
    if (findings.length > 0) {
      return {
        decision: "deny",
        reason: `Privacy guard blocked git push:\n${formatFindings(findings)}`
      };
    }
    return {
      decision: "force_ask",
      reason:
        "Confirm pushing to remote repository after verifying commits and screenshots are sanitized."
    };
  }

  if (/\bgit\b[^;&|\n]*\bcommit\b/i.test(cmd)) {
    const { stagedImages, findings } = scanStaged(repoRoot, { quiet: true });
    if (findings.length > 0) {
      return {
        decision: "deny",
        reason: `Privacy guard blocked git commit:\n${formatFindings(findings)}`
      };
    }

    const imagesToReview = new Set(stagedImages);
    if (/\bgit\b[^;&|\n]*\badd\b/i.test(cmd)) {
      for (const p of hasPendingImageChanges(repoRoot)) {
        imagesToReview.add(p);
      }
    }

    if (imagesToReview.size > 0) {
      return {
        decision: "force_ask",
        reason: `Commit includes screenshot(s) (${Array.from(imagesToReview).join(", ")}). OCR scan passed; confirm you visually verified no sensitive hostnames, files, or paths appear.`
      };
    }
  }

  return { decision: "allow" };
}

function main() {
  let raw = "";
  try {
    raw = fs.readFileSync(0, "utf8");
  } catch {
    emit({ decision: "allow" });
    return;
  }

  if (!raw.trim()) {
    emit({ decision: "allow" });
    return;
  }

  let input;
  try {
    input = JSON.parse(raw);
  } catch (err) {
    process.stderr.write(`[privacy-guard] Invalid stdin JSON: ${err?.message || err}\n`);
    emit({ decision: "allow" });
    return;
  }

  const repoRoot = getRepoRoot();
  const toolName = String(input?.toolCall?.name || "");
  const args = input?.toolCall?.args || {};

  if (toolName === "write_file" || toolName === "edit_file") {
    emit(checkWriteOrEdit(repoRoot, toolName, args));
    return;
  }

  if (toolName === "run_command") {
    emit(checkRunCommand(repoRoot, args));
    return;
  }

  emit({ decision: "allow" });
}

try {
  main();
} catch (err) {
  process.stderr.write(`[privacy-guard] Unexpected error: ${err?.message || err}\n`);
  emit({ decision: "allow" });
}
