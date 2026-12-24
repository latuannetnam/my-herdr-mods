export const MERMAID_ZOOM_STEPS = [25, 50, 75, 90, 100, 125, 150, 175, 200, 250, 300, 400];

const DEFAULT_MERMAID_SCRIPT_URL = "/_herdr/mermaid.min.js";
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const HR_RE = /^ {0,3}(?:\*[ \t]*){3,}$|^ {0,3}(?:-[ \t]*){3,}$|^ {0,3}(?:_[ \t]*){3,}$/;
const BLOCKQUOTE_RE = /^ {0,3}> ?(.*)$/;
const UL_ITEM_RE = /^( *)([-*+])(?:[ \t]+(.*)|[ \t]*)$/;
const OL_ITEM_RE = /^( *)(\d{1,9})([.)])(?:[ \t]+(.*)|[ \t]*)$/;
const TASK_PREFIX_RE = /^\[([ xX])\](?:[ \t]+|$)/;
const SAFE_BR_RE = /^<br\s*\/?>$/i;
const TABLE_DELIM_CELL_RE = /^\s*:?-+:?\s*$/;
const LANG_TOKEN_RE = /^[a-zA-Z0-9_+#.-]+$/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const PROTOCOL_REL_RE = /^[/\\]{2}/;
const DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-zA-Z0-9+/=]+$/i;
const CONTROL_WS_RE = /[\u0000-\u0020\u007f]+/g;
const ASCII_PUNCT_RE = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/;
const WORD_CHAR_RE = /^[\p{L}\p{N}]$/u;
const MAX_INLINE_DEPTH = 16;

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizeNewlines(text) {
  return String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function expandLeadingTabs(line) {
  let out = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\t") {
      const spaces = 4 - (out.length % 4);
      out += " ".repeat(spaces);
    } else if (ch === " ") {
      out += " ";
    } else {
      return out + line.slice(i);
    }
  }
  return out;
}

function leadingIndent(line) {
  let col = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === " ") col++;
    else if (line[i] === "\t") col += 4 - (col % 4);
    else break;
  }
  return col;
}

function stripIndentCols(line, cols) {
  let col = 0;
  let i = 0;
  while (i < line.length && col < cols) {
    if (line[i] === " ") {
      col++;
      i++;
    } else if (line[i] === "\t") {
      const next = col + (4 - (col % 4));
      if (next > cols) {
        return " ".repeat(next - cols) + line.slice(i + 1);
      }
      col = next;
      i++;
    } else {
      break;
    }
  }
  return line.slice(i);
}

function sanitizeLinkUrl(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;

  const compact = trimmed.replace(CONTROL_WS_RE, "");
  if (!compact) return null;
  if (PROTOCOL_REL_RE.test(compact)) return null;
  if (compact.startsWith("#")) return trimmed;

  if (URL_SCHEME_RE.test(compact)) {
    const lower = compact.toLowerCase();
    if (lower.startsWith("http:") || lower.startsWith("https:") || lower.startsWith("mailto:")) {
      return trimmed;
    }
    return null;
  }
  return trimmed;
}

function sanitizeImageUrl(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;

  const compact = trimmed.replace(CONTROL_WS_RE, "");
  if (!compact) return null;
  if (PROTOCOL_REL_RE.test(compact)) return null;

  if (URL_SCHEME_RE.test(compact)) {
    const lower = compact.toLowerCase();
    if (lower.startsWith("http:") || lower.startsWith("https:")) {
      return trimmed;
    }
    if (DATA_IMAGE_RE.test(compact)) {
      return trimmed;
    }
    return null;
  }
  return trimmed;
}

function sanitizeScriptUrl(raw) {
  if (typeof raw !== "string") return DEFAULT_MERMAID_SCRIPT_URL;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return DEFAULT_MERMAID_SCRIPT_URL;
  }
  const compact = trimmed.replace(CONTROL_WS_RE, "");
  if (!compact || PROTOCOL_REL_RE.test(compact)) return DEFAULT_MERMAID_SCRIPT_URL;
  if (URL_SCHEME_RE.test(compact)) {
    const lower = compact.toLowerCase();
    if (lower.startsWith("http:") || lower.startsWith("https:")) {
      return trimmed;
    }
    return DEFAULT_MERMAID_SCRIPT_URL;
  }
  return trimmed;
}

function isExternalHttpUrl(url) {
  return /^https?:/i.test(url);
}

function findClosingBackticks(text, startIdx, tickLen) {
  let i = startIdx;
  while (i < text.length) {
    if (text[i] === "`") {
      let run = 0;
      while (i + run < text.length && text[i + run] === "`") run++;
      if (run === tickLen) return i;
      i += run;
    } else {
      i++;
    }
  }
  return -1;
}

function findClosingBracket(text, startIdx) {
  let depth = 0;
  let i = startIdx;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let tickLen = 0;
      while (i + tickLen < text.length && text[i + tickLen] === "`") tickLen++;
      const close = findClosingBackticks(text, i + tickLen, tickLen);
      i = close !== -1 ? close + tickLen : i + tickLen;
      continue;
    }
    if (ch === "[") {
      depth++;
    } else if (ch === "]") {
      if (depth === 0) return i;
      depth--;
    }
    i++;
  }
  return -1;
}

function parseLinkDestination(text, startIdx) {
  if (text[startIdx] !== "(") return null;
  let i = startIdx + 1;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
  if (i >= text.length) return null;

  let dest = "";
  if (text[i] === "<") {
    i++;
    while (i < text.length && text[i] !== ">") {
      if (text[i] === "\n") return null;
      if (text[i] === "\\" && i + 1 < text.length) {
        dest += text[i + 1];
        i += 2;
        continue;
      }
      dest += text[i++];
    }
    if (i >= text.length || text[i] !== ">") return null;
    i++;
  } else {
    let parenDepth = 0;
    while (i < text.length) {
      const ch = text[i];
      if (ch === "\\" && i + 1 < text.length && ASCII_PUNCT_RE.test(text[i + 1])) {
        dest += text[i + 1];
        i += 2;
        continue;
      }
      if (ch === "(") {
        parenDepth++;
        dest += ch;
        i++;
        continue;
      }
      if (ch === ")") {
        if (parenDepth === 0) break;
        parenDepth--;
        dest += ch;
        i++;
        continue;
      }
      if (ch === " " || ch === "\t" || ch === "\n") break;
      dest += ch;
      i++;
    }
  }

  while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n")) i++;

  let title = "";
  if (i < text.length && (text[i] === '"' || text[i] === "'")) {
    const quote = text[i++];
    while (i < text.length && text[i] !== quote) {
      if (text[i] === "\\" && i + 1 < text.length) {
        title += text[i + 1];
        i += 2;
        continue;
      }
      title += text[i++];
    }
    if (i >= text.length || text[i] !== quote) return null;
    i++;
    while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n")) i++;
  }

  if (i >= text.length || text[i] !== ")") return null;
  return { dest, title, endIdx: i + 1 };
}

function findEmphasisClose(text, startIdx, marker, requireWordBoundary) {
  const len = marker.length;
  const ch = marker[0];
  let i = startIdx;
  while (i <= text.length - len) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === "`") {
      let tickLen = 0;
      while (i + tickLen < text.length && text[i + tickLen] === "`") tickLen++;
      const close = findClosingBackticks(text, i + tickLen, tickLen);
      i = close !== -1 ? close + tickLen : i + tickLen;
      continue;
    }
    if (text.startsWith(marker, i)) {
      const prev = i > 0 ? text[i - 1] : "";
      const next = i + len < text.length ? text[i + len] : "";
      if (prev && /\s/.test(prev)) {
        i++;
        continue;
      }
      if (requireWordBoundary && next && WORD_CHAR_RE.test(next)) {
        i++;
        continue;
      }
      // For single-char markers, don't stop inside a longer run unless it matches.
      if (len === 1 && next === ch) {
        let run = 0;
        while (i + run < text.length && text[i + run] === ch) run++;
        i += run;
        continue;
      }
      return i;
    }
    i++;
  }
  return -1;
}

function parseBareAutolink(text, startIdx) {
  const prev = startIdx > 0 ? text[startIdx - 1] : "";
  if (prev && !/[\s([{"']/.test(prev)) return null;
  const rest = text.slice(startIdx);
  const match = /^https?:\/\/[^\s<>]+/i.exec(rest);
  if (!match) return null;

  let url = match[0];
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (".,;:!?'\"".includes(last)) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ")") {
      const opens = (url.match(/\(/g) || []).length;
      const closes = (url.match(/\)/g) || []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  if (!/^https?:\/\/[^/]/i.test(url)) return null;
  return { url, length: url.length };
}

function renderInline(text, depth = 0) {
  if (!text) return "";
  if (depth > MAX_INLINE_DEPTH) return escapeHtml(text);

  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];

    // Backslash escape for ASCII punctuation.
    if (ch === "\\" && i + 1 < text.length && ASCII_PUNCT_RE.test(text[i + 1])) {
      out += escapeHtml(text[i + 1]);
      i += 2;
      continue;
    }

    // Inline code span.
    if (ch === "`") {
      let tickLen = 0;
      while (i + tickLen < text.length && text[i + tickLen] === "`") tickLen++;
      const close = findClosingBackticks(text, i + tickLen, tickLen);
      if (close !== -1) {
        let code = text.slice(i + tickLen, close).replace(/\n/g, " ");
        if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && /\S/.test(code)) {
          code = code.slice(1, -1);
        }
        out += `<code>${escapeHtml(code)}</code>`;
        i = close + tickLen;
        continue;
      }
      out += "`".repeat(tickLen);
      i += tickLen;
      continue;
    }

    // Image ![alt](src).
    if (ch === "!" && text[i + 1] === "[") {
      const closeBracket = findClosingBracket(text, i + 2);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const parsedDest = parseLinkDestination(text, closeBracket + 1);
        if (parsedDest) {
          const altText = extractPlainText(text.slice(i + 2, closeBracket));
          const safeSrc = sanitizeImageUrl(parsedDest.dest);
          if (safeSrc) {
            const titleAttr = parsedDest.title ? ` title="${escapeHtml(parsedDest.title)}"` : "";
            out += `<img src="${escapeHtml(safeSrc)}" alt="${escapeHtml(altText)}"${titleAttr}>`;
          } else {
            out += escapeHtml(altText);
          }
          i = parsedDest.endIdx;
          continue;
        }
      }
    }

    // Link [text](href).
    if (ch === "[") {
      const closeBracket = findClosingBracket(text, i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const parsedDest = parseLinkDestination(text, closeBracket + 1);
        if (parsedDest) {
          const labelHtml = renderInline(text.slice(i + 1, closeBracket), depth + 1);
          const safeHref = sanitizeLinkUrl(parsedDest.dest);
          if (safeHref) {
            const titleAttr = parsedDest.title ? ` title="${escapeHtml(parsedDest.title)}"` : "";
            const relAttr = isExternalHttpUrl(safeHref) ? ' rel="noopener noreferrer"' : "";
            out += `<a href="${escapeHtml(safeHref)}"${titleAttr}${relAttr}>${labelHtml}</a>`;
          } else {
            out += labelHtml;
          }
          i = parsedDest.endIdx;
          continue;
        }
      }
    }

    // Safe <br> / <br/> / <br /> allow-list and angle-bracket autolinks; escape all other raw HTML.
    if (ch === "<") {
      const closeGt = text.indexOf(">", i + 1);
      if (closeGt !== -1) {
        const rawTag = text.slice(i, closeGt + 1);
        if (SAFE_BR_RE.test(rawTag)) {
          out += "<br>";
          i = closeGt + 1;
          continue;
        }
        const inner = rawTag.slice(1, -1);
        if (/^https?:\/\/[^\s<>]+$/i.test(inner)) {
          const safeHref = sanitizeLinkUrl(inner);
          if (safeHref) {
            out += `<a href="${escapeHtml(safeHref)}" rel="noopener noreferrer">${escapeHtml(inner)}</a>`;
            i = closeGt + 1;
            continue;
          }
        } else if (/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(inner)) {
          out += `<a href="mailto:${escapeHtml(inner)}">${escapeHtml(inner)}</a>`;
          i = closeGt + 1;
          continue;
        }
      }
      out += "&lt;";
      i++;
      continue;
    }

    // Bare http(s):// autolink.
    if (ch === "h" || ch === "H") {
      const auto = parseBareAutolink(text, i);
      if (auto) {
        const safeHref = sanitizeLinkUrl(auto.url);
        if (safeHref) {
          out += `<a href="${escapeHtml(safeHref)}" rel="noopener noreferrer">${escapeHtml(auto.url)}</a>`;
          i += auto.length;
          continue;
        }
      }
    }

    // Strikethrough ~~text~~.
    if (ch === "~" && text[i + 1] === "~") {
      const close = findEmphasisClose(text, i + 2, "~~", false);
      if (close > i + 2 && !/\s/.test(text[i + 2])) {
        out += `<del>${renderInline(text.slice(i + 2, close), depth + 1)}</del>`;
        i = close + 2;
        continue;
      }
    }

    // Bold + italic, bold, italic (* and _).
    if (ch === "*" || ch === "_") {
      const isUnderscore = ch === "_";
      const prev = i > 0 ? text[i - 1] : "";
      const canOpenWord = !isUnderscore || !prev || !WORD_CHAR_RE.test(prev);

      if (canOpenWord && text.startsWith(ch.repeat(3), i) && !/\s/.test(text[i + 3] || " ")) {
        const close = findEmphasisClose(text, i + 3, ch.repeat(3), isUnderscore);
        if (close > i + 3) {
          out += `<strong><em>${renderInline(text.slice(i + 3, close), depth + 1)}</em></strong>`;
          i = close + 3;
          continue;
        }
      }
      if (canOpenWord && text.startsWith(ch.repeat(2), i) && !/\s/.test(text[i + 2] || " ")) {
        const close = findEmphasisClose(text, i + 2, ch.repeat(2), isUnderscore);
        if (close > i + 2) {
          out += `<strong>${renderInline(text.slice(i + 2, close), depth + 1)}</strong>`;
          i = close + 2;
          continue;
        }
      }
      if (canOpenWord && !/\s/.test(text[i + 1] || " ")) {
        const close = findEmphasisClose(text, i + 1, ch, isUnderscore);
        if (close > i + 1) {
          out += `<em>${renderInline(text.slice(i + 1, close), depth + 1)}</em>`;
          i = close + 1;
          continue;
        }
      }
    }

    out += escapeHtml(ch);
    i++;
  }
  return out;
}

function extractPlainText(text) {
  if (!text) return "";
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length && ASCII_PUNCT_RE.test(text[i + 1])) {
      out += text[i + 1];
      i += 2;
      continue;
    }
    if (ch === "`") {
      let tickLen = 0;
      while (i + tickLen < text.length && text[i + tickLen] === "`") tickLen++;
      const close = findClosingBackticks(text, i + tickLen, tickLen);
      if (close !== -1) {
        out += text.slice(i + tickLen, close).replace(/\n/g, " ");
        i = close + tickLen;
        continue;
      }
      out += "`".repeat(tickLen);
      i += tickLen;
      continue;
    }
    if (ch === "!" && text[i + 1] === "[") {
      const closeBracket = findClosingBracket(text, i + 2);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const parsedDest = parseLinkDestination(text, closeBracket + 1);
        if (parsedDest) {
          out += extractPlainText(text.slice(i + 2, closeBracket));
          i = parsedDest.endIdx;
          continue;
        }
      }
    }
    if (ch === "[") {
      const closeBracket = findClosingBracket(text, i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const parsedDest = parseLinkDestination(text, closeBracket + 1);
        if (parsedDest) {
          out += extractPlainText(text.slice(i + 1, closeBracket));
          i = parsedDest.endIdx;
          continue;
        }
      }
    }
    if (ch === "<") {
      const closeGt = text.indexOf(">", i + 1);
      if (closeGt !== -1 && SAFE_BR_RE.test(text.slice(i, closeGt + 1))) {
        out += " ";
        i = closeGt + 1;
        continue;
      }
    }
    if (ch === "~" && text[i + 1] === "~") {
      i += 2;
      continue;
    }
    if (ch === "*" || ch === "_") {
      const isUnderscore = ch === "_";
      const prev = i > 0 ? text[i - 1] : "";
      const next = i + 1 < text.length ? text[i + 1] : "";
      if (isUnderscore && prev && next && WORD_CHAR_RE.test(prev) && WORD_CHAR_RE.test(next)) {
        out += ch;
        i++;
        continue;
      }
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out.replace(/\s+/g, " ").trim();
}

function makeSlug(plainText, usedIds) {
  let base = plainText
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{M}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (!base) base = "section";

  let candidate = base;
  let suffix = 2;
  while (usedIds.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix++;
  }
  usedIds.add(candidate);
  return candidate;
}

function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) {
    let bs = 0;
    for (let k = trimmed.length - 2; k >= 0 && trimmed[k] === "\\"; k--) bs++;
    if (bs % 2 === 0) trimmed = trimmed.slice(0, -1);
  }

  const cells = [];
  let current = "";
  let i = 0;
  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (ch === "\\" && i + 1 < trimmed.length && trimmed[i + 1] === "|") {
      current += "|";
      i += 2;
      continue;
    }
    if (ch === "\\" && i + 1 < trimmed.length) {
      current += ch + trimmed[i + 1];
      i += 2;
      continue;
    }
    if (ch === "`") {
      let tickLen = 0;
      while (i + tickLen < trimmed.length && trimmed[i + tickLen] === "`") tickLen++;
      const close = findClosingBackticks(trimmed, i + tickLen, tickLen);
      if (close !== -1) {
        current += trimmed.slice(i, close + tickLen).replace(/\\\|/g, "|");
        i = close + tickLen;
        continue;
      }
      current += "`".repeat(tickLen);
      i += tickLen;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      i++;
      continue;
    }
    current += ch;
    i++;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableAlignments(headerLine, delimLine) {
  if (!delimLine.includes("|")) return null;
  const headerCells = splitTableRow(headerLine);
  const delimCells = splitTableRow(delimLine);
  if (headerCells.length === 0 || headerCells.length !== delimCells.length) return null;

  const alignments = [];
  for (const cell of delimCells) {
    if (!TABLE_DELIM_CELL_RE.test(cell)) return null;
    const t = cell.trim();
    const left = t.startsWith(":");
    const right = t.endsWith(":");
    if (left && right) alignments.push("center");
    else if (right) alignments.push("right");
    else if (left) alignments.push("left");
    else alignments.push(null);
  }
  return { headerCells, alignments };
}

function matchListMarker(line) {
  const expanded = expandLeadingTabs(line);
  const ulMatch = UL_ITEM_RE.exec(expanded);
  if (ulMatch) {
    const indent = ulMatch[1].length;
    const marker = ulMatch[2];
    const rest = ulMatch[3] ?? "";
    const contentCol = indent + marker.length + (rest ? Math.max(1, expanded.slice(indent + marker.length).match(/^ */)[0].length) : 1);
    return { kind: "ul", indent, marker, contentCol, rest, start: 1 };
  }
  const olMatch = OL_ITEM_RE.exec(expanded);
  if (olMatch) {
    const indent = olMatch[1].length;
    const num = Number(olMatch[2]);
    const delim = olMatch[3];
    const rest = olMatch[4] ?? "";
    const prefixLen = olMatch[2].length + delim.length;
    const contentCol = indent + prefixLen + (rest ? Math.max(1, expanded.slice(indent + prefixLen).match(/^ */)[0].length) : 1);
    return { kind: "ol", indent, marker: delim, contentCol, rest, start: num };
  }
  return null;
}

function isFenceOpenLine(line) {
  const m = FENCE_OPEN_RE.exec(line);
  if (!m) return null;
  const char = m[1][0];
  const info = m[2];
  if (char === "`" && info.includes("`")) return null;
  return { char, len: m[1].length, info };
}

function isBlockStart(lines, idx) {
  const line = lines[idx];
  if (!line.trim()) return true;
  if (isFenceOpenLine(line)) return true;
  if (HEADING_RE.test(line)) return true;
  if (HR_RE.test(line)) return true;
  if (BLOCKQUOTE_RE.test(line)) return true;
  if (matchListMarker(line)) return true;
  if (idx + 1 < lines.length && parseTableAlignments(line, lines[idx + 1])) return true;
  return false;
}

function renderMermaidCardHtml(source, index) {
  return [
    `<figure class="herdr-mermaid-card" data-mermaid-index="${index}">`,
    '<div class="herdr-mermaid-toolbar" role="toolbar" aria-label="Diagram zoom controls">',
    '<button type="button" class="herdr-mm-btn" data-action="zoom-out" title="Zoom out" aria-label="Zoom out">−</button>',
    '<button type="button" class="herdr-mm-btn herdr-mm-pct" data-action="zoom-reset" title="Reset zoom to 100%" aria-label="Reset zoom to 100%">100%</button>',
    '<button type="button" class="herdr-mm-btn" data-action="zoom-in" title="Zoom in" aria-label="Zoom in">+</button>',
    '<button type="button" class="herdr-mm-btn herdr-mm-fit" data-action="zoom-fit" title="Fit diagram" aria-label="Fit diagram">Fit</button>',
    '<button type="button" class="herdr-mm-btn" data-action="focus-open" title="Open fullscreen" aria-label="Open fullscreen">⤢</button>',
    "</div>",
    '<div class="herdr-mermaid-viewport" tabindex="0"><div class="herdr-mermaid-stage"></div></div>',
    `<pre class="herdr-mermaid-src" hidden>${escapeHtml(source)}</pre>`,
    "</figure>"
  ].join("");
}

function renderParagraphLines(lines) {
  let out = "";
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trimStart();
    if (i < lines.length - 1) {
      if (raw.endsWith("  ") || (raw.endsWith("\\") && !raw.endsWith("\\\\"))) {
        const trimmed = raw.endsWith("\\") ? raw.slice(0, -1) : raw.replace(/ +$/, "");
        out += renderInline(trimmed) + "<br>";
      } else {
        out += renderInline(raw.trimEnd()) + "\n";
      }
    } else {
      out += renderInline(raw.trimEnd());
    }
  }
  return out;
}

function parseBlocks(lines, state) {
  const html = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank line.
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block (including Mermaid).
    const fence = isFenceOpenLine(line);
    if (fence) {
      const codeLines = [];
      i++;
      while (i < lines.length) {
        const closeMatch = FENCE_CLOSE_RE.exec(lines[i]);
        if (closeMatch && closeMatch[1][0] === fence.char && closeMatch[1].length >= fence.len) {
          i++;
          break;
        }
        codeLines.push(lines[i]);
        i++;
      }
      const codeText = codeLines.join("\n");
      const firstToken = fence.info.trim().split(/\s+/)[0] || "";
      if (firstToken.toLowerCase() === "mermaid") {
        const idx = state.mermaidCount++;
        html.push(renderMermaidCardHtml(codeText, idx));
      } else {
        const lang = LANG_TOKEN_RE.test(firstToken) ? firstToken : "";
        const codeAttr = lang ? ` class="language-${escapeHtml(lang)}"` : "";
        html.push(`<pre class="herdr-code"><code${codeAttr}>${escapeHtml(codeText)}</code></pre>`);
      }
      continue;
    }

    // 4-space or tab indented code block (ensures indented ```mermaid never triggers Mermaid mode).
    if (leadingIndent(line) >= 4) {
      const codeLines = [];
      while (i < lines.length && (!lines[i].trim() || leadingIndent(lines[i]) >= 4)) {
        codeLines.push(lines[i].trim() ? stripIndentCols(lines[i], 4) : "");
        i++;
      }
      while (codeLines.length > 0 && codeLines[codeLines.length - 1] === "") {
        codeLines.pop();
      }
      html.push(`<pre class="herdr-code"><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }

    // ATX heading.
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const content = (headingMatch[2] || "").trim();
      const plain = extractPlainText(content);
      if (level === 1 && !state.title && plain) {
        state.title = plain;
      }
      const id = makeSlug(plain, state.usedIds);
      html.push(`<h${level} id="${escapeHtml(id)}">${renderInline(content)}</h${level}>`);
      i++;
      continue;
    }

    // Thematic break.
    if (HR_RE.test(line)) {
      html.push("<hr>");
      i++;
      continue;
    }

    // Blockquote (recursive).
    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines = [];
      while (i < lines.length) {
        const bqMatch = BLOCKQUOTE_RE.exec(lines[i]);
        if (!bqMatch) break;
        quoteLines.push(bqMatch[1]);
        i++;
      }
      const inner = parseBlocks(quoteLines, state);
      html.push(`<blockquote>${inner}</blockquote>`);
      continue;
    }

    // GFM pipe table.
    if (i + 1 < lines.length) {
      const tableHeader = parseTableAlignments(line, lines[i + 1]);
      if (tableHeader) {
        const { headerCells, alignments } = tableHeader;
        const theadCells = headerCells.map((cell, cIdx) => {
          const styleAttr = alignments[cIdx] ? ` style="text-align:${alignments[cIdx]}"` : "";
          return `<th${styleAttr}>${renderInline(cell)}</th>`;
        });
        const bodyRows = [];
        i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
          if (isFenceOpenLine(lines[i]) || HEADING_RE.test(lines[i]) || HR_RE.test(lines[i]) || BLOCKQUOTE_RE.test(lines[i])) {
            break;
          }
          const rawCells = splitTableRow(lines[i]);
          const rowCells = [];
          for (let cIdx = 0; cIdx < headerCells.length; cIdx++) {
            const styleAttr = alignments[cIdx] ? ` style="text-align:${alignments[cIdx]}"` : "";
            rowCells.push(`<td${styleAttr}>${renderInline(rawCells[cIdx] ?? "")}</td>`);
          }
          bodyRows.push(`<tr>${rowCells.join("")}</tr>`);
          i++;
        }
        const tbody = bodyRows.length > 0 ? `<tbody>${bodyRows.join("")}</tbody>` : "";
        html.push(`<div class="herdr-table-wrap"><table><thead><tr>${theadCells.join("")}</tr></thead>${tbody}</table></div>`);
        continue;
      }
    }

    // Ordered / unordered / task list.
    const listStart = matchListMarker(line);
    if (listStart && listStart.indent < 4) {
      const listKind = listStart.kind;
      const listMarker = listStart.marker;
      const listIndent = listStart.indent;
      const startAttr = listKind === "ol" && listStart.start !== 1 ? ` start="${listStart.start}"` : "";
      const items = [];
      let hasTaskItem = false;
      let isLoose = false;

      while (i < lines.length) {
        const marker = matchListMarker(lines[i]);
        if (!marker || marker.kind !== listKind || marker.marker !== listMarker || marker.indent !== listIndent) {
          break;
        }
        const itemLines = [marker.rest];
        i++;
        let sawBlank = false;
        while (i < lines.length) {
          const cur = lines[i];
          if (!cur.trim()) {
            let look = i + 1;
            while (look < lines.length && !lines[look].trim()) look++;
            if (look < lines.length) {
              const nextIndent = leadingIndent(lines[look]);
              const nextMarker = matchListMarker(lines[look]);
              if (nextIndent >= marker.contentCol || (nextIndent > listIndent && nextMarker)) {
                sawBlank = true;
                itemLines.push("");
                i++;
                continue;
              }
              if (nextMarker && nextMarker.kind === listKind && nextMarker.marker === listMarker && nextMarker.indent === listIndent) {
                isLoose = true;
                i = look;
              }
            }
            break;
          }
          const curIndent = leadingIndent(cur);
          const nextMarker = matchListMarker(cur);
          if (nextMarker && nextMarker.indent === listIndent && nextMarker.kind === listKind && nextMarker.marker === listMarker) {
            break;
          }
          if (curIndent >= marker.contentCol) {
            itemLines.push(stripIndentCols(cur, marker.contentCol));
            i++;
            continue;
          }
          if (curIndent > listIndent && nextMarker) {
            itemLines.push(stripIndentCols(cur, listIndent + 2));
            i++;
            continue;
          }
          if (sawBlank || isBlockStart(lines, i)) {
            break;
          }
          itemLines.push(cur.trimStart());
          i++;
        }
        items.push(itemLines);
      }

      const renderedItems = items.map((itemLines) => {
        const taskMatch = listKind === "ul" && itemLines.length > 0 ? TASK_PREFIX_RE.exec(itemLines[0]) : null;
        if (taskMatch) {
          hasTaskItem = true;
          const checked = taskMatch[1].toLowerCase() === "x";
          const restFirst = itemLines[0].slice(taskMatch[0].length);
          const bodyLines = [restFirst, ...itemLines.slice(1)];
          const bodyHtml = renderListItemBody(bodyLines, state, isLoose);
          const checkedAttr = checked ? " checked" : "";
          return `<li class="herdr-task-item"><input type="checkbox" disabled${checkedAttr}> ${bodyHtml}</li>`;
        }
        return `<li>${renderListItemBody(itemLines, state, isLoose)}</li>`;
      });

      const listClass = hasTaskItem ? ' class="herdr-task-list"' : "";
      html.push(`<${listKind}${startAttr}${listClass}>${renderedItems.join("")}</${listKind}>`);
      continue;
    }

    // Paragraph.
    const paraLines = [line];
    i++;
    while (i < lines.length && !isBlockStart(lines, i)) {
      if (leadingIndent(lines[i]) >= 4) break;
      paraLines.push(lines[i]);
      i++;
    }
    html.push(`<p>${renderParagraphLines(paraLines)}</p>`);
  }

  return html.join("\n");
}

function renderListItemBody(itemLines, state, isLoose) {
  const inner = parseBlocks(itemLines, state);
  if (!isLoose && inner.startsWith("<p>") && inner.endsWith("</p>") && inner.indexOf("</p>") === inner.length - 4) {
    return inner.slice(3, -4);
  }
  return inner;
}

export function renderMarkdownToHtml(markdownText) {
  const lines = normalizeNewlines(markdownText).split("\n");
  const state = {
    title: "",
    mermaidCount: 0,
    usedIds: new Set()
  };
  const html = parseBlocks(lines, state);
  return {
    html,
    title: state.title,
    mermaidCount: state.mermaidCount
  };
}

function buildStyles() {
  return [
    ":root {",
    "  color-scheme: light dark;",
    "  --bg: #ffffff;",
    "  --fg: #1f2328;",
    "  --fg-muted: #59636e;",
    "  --surface: #f6f8fa;",
    "  --surface-elevated: #ffffff;",
    "  --border: #d0d7de;",
    "  --border-subtle: #e5e9ee;",
    "  --accent: #0969da;",
    "  --code-bg: #f6f8fa;",
    "  --quote-border: #d0d7de;",
    "  --quote-fg: #59636e;",
    "  --err-bg: #fff5f5;",
    "  --err-border: #cf222e;",
    "  --err-fg: #a40e26;",
    "  --backdrop: rgba(15, 23, 42, 0.72);",
    "  --toolbar-bg: rgba(255, 255, 255, 0.92);",
    "  --btn-hover: rgba(9, 105, 218, 0.1);",
    "  --font-sans: system-ui, -apple-system, 'Segoe UI', Roboto, 'Noto Sans', 'Liberation Sans', sans-serif;",
    "  --font-mono: ui-monospace, 'Cascadia Code', 'SFMono-Regular', Menlo, Consolas, 'Liberation Mono', monospace;",
    "}",
    "@media (prefers-color-scheme: dark) {",
    "  :root {",
    "    --bg: #0d1117;",
    "    --fg: #e6edf3;",
    "    --fg-muted: #8b949e;",
    "    --surface: #161b22;",
    "    --surface-elevated: #1c2128;",
    "    --border: #30363d;",
    "    --border-subtle: #21262d;",
    "    --accent: #58a6ff;",
    "    --code-bg: #161b22;",
    "    --quote-border: #30363d;",
    "    --quote-fg: #8b949e;",
    "    --err-bg: #2d1215;",
    "    --err-border: #f85149;",
    "    --err-fg: #ffa198;",
    "    --backdrop: rgba(1, 4, 9, 0.82);",
    "    --toolbar-bg: rgba(22, 27, 34, 0.92);",
    "    --btn-hover: rgba(88, 166, 255, 0.16);",
    "  }",
    "}",
    "* { box-sizing: border-box; }",
    "html, body { margin: 0; padding: 0; background: var(--bg); color: var(--fg); font-family: var(--font-sans); line-height: 1.6; }",
    ".herdr-doc { max-width: 960px; margin: 0 auto; padding: 28px 32px 64px; overflow-wrap: break-word; }",
    ".herdr-doc h1, .herdr-doc h2, .herdr-doc h3, .herdr-doc h4, .herdr-doc h5, .herdr-doc h6 { line-height: 1.28; margin: 1.4em 0 0.55em; font-weight: 600; }",
    ".herdr-doc h1 { font-size: 1.85em; border-bottom: 1px solid var(--border-subtle); padding-bottom: 0.3em; margin-top: 0.2em; }",
    ".herdr-doc h2 { font-size: 1.45em; border-bottom: 1px solid var(--border-subtle); padding-bottom: 0.25em; }",
    ".herdr-doc h3 { font-size: 1.2em; }",
    ".herdr-doc p, .herdr-doc ul, .herdr-doc ol, .herdr-doc blockquote, .herdr-doc pre, .herdr-table-wrap { margin: 0.85em 0; }",
    ".herdr-doc a { color: var(--accent); text-decoration: none; }",
    ".herdr-doc a:hover { text-decoration: underline; }",
    ".herdr-doc hr { border: 0; border-top: 1px solid var(--border); margin: 1.6em 0; }",
    ".herdr-doc blockquote { border-left: 4px solid var(--quote-border); color: var(--quote-fg); padding: 0.2em 0 0.2em 1em; margin-left: 0; }",
    ".herdr-doc ul, .herdr-doc ol { padding-left: 1.6em; }",
    ".herdr-doc ul.herdr-task-list { list-style: none; padding-left: 0.4em; }",
    ".herdr-doc li.herdr-task-item input { margin-right: 0.45em; vertical-align: middle; }",
    ".herdr-doc img { max-width: 100%; height: auto; border-radius: 6px; }",
    ".herdr-doc code { font-family: var(--font-mono); font-size: 0.88em; background: var(--code-bg); padding: 0.14em 0.38em; border-radius: 4px; }",
    ".herdr-code { position: relative; background: var(--code-bg); border: 1px solid var(--border); border-radius: 8px; padding: 14px 16px; overflow-x: auto; font-family: var(--font-mono); font-size: 0.88em; line-height: 1.5; }",
    ".herdr-code code { background: transparent; padding: 0; border-radius: 0; font-size: inherit; }",
    ".herdr-table-wrap { overflow-x: auto; }",
    ".herdr-doc table { border-collapse: collapse; width: 100%; }",
    ".herdr-doc th, .herdr-doc td { border: 1px solid var(--border); padding: 7px 12px; vertical-align: top; }",
    ".herdr-doc th { background: var(--surface); font-weight: 600; }",
    ".herdr-mermaid-card { position: relative; margin: 1.2em 0; background: var(--surface); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }",
    ".herdr-mermaid-toolbar { position: absolute; top: 10px; right: 10px; z-index: 3; display: inline-flex; align-items: center; gap: 2px; padding: 3px; border-radius: 8px; background: var(--toolbar-bg); border: 1px solid var(--border); box-shadow: 0 2px 8px rgba(0, 0, 0, 0.12); opacity: 0.96; }",
    ".herdr-mm-btn { appearance: none; border: 0; background: transparent; color: var(--fg); font: 500 12px/1 var(--font-sans); min-width: 26px; height: 24px; padding: 0 6px; border-radius: 5px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }",
    ".herdr-mm-btn:hover:not(:disabled) { background: var(--btn-hover); color: var(--accent); }",
    ".herdr-mm-btn:disabled { opacity: 0.4; cursor: not-allowed; }",
    ".herdr-mm-pct { min-width: 44px; font-variant-numeric: tabular-nums; }",
    ".herdr-mermaid-viewport { position: relative; width: 100%; max-height: 520px; min-height: 160px; overflow: hidden; display: flex; align-items: center; justify-content: center; cursor: grab; user-select: none; outline: none; }",
    ".herdr-mermaid-viewport.is-grabbing { cursor: grabbing; }",
    ".herdr-mermaid-stage { flex: none; display: flex; align-items: center; justify-content: center; }",
    ".herdr-mermaid-stage svg { flex: none; display: block; max-width: none !important; }",
    ".herdr-mermaid-error { padding: 14px 16px; margin: 12px; background: var(--err-bg); border: 1px solid var(--err-border); border-radius: 8px; color: var(--err-fg); max-width: calc(100% - 24px); max-height: calc(100% - 24px); overflow: auto; user-select: text; cursor: text; }",
    ".herdr-mermaid-error-title { font-weight: 600; margin-bottom: 4px; font-size: 13px; }",
    ".herdr-mermaid-error-msg { font-size: 12px; margin-bottom: 8px; white-space: pre-wrap; }",
    ".herdr-mermaid-error-src { margin: 0; padding: 8px 10px; border-radius: 6px; background: var(--surface-elevated); border: 1px solid var(--border); color: var(--fg); font-family: var(--font-mono); font-size: 12px; white-space: pre; overflow-x: auto; }",
    "body.herdr-standalone { width: 100vw; height: 100vh; overflow: hidden; }",
    "body.herdr-standalone .herdr-mermaid-card { width: 100vw; height: 100vh; margin: 0; border: 0; border-radius: 0; }",
    "body.herdr-standalone .herdr-mermaid-viewport { width: 100vw; height: 100vh; max-height: 100vh; }",
    ".herdr-focus-backdrop { position: fixed; inset: 0; z-index: 9999; background: var(--backdrop); display: flex; align-items: center; justify-content: center; padding: 20px; }",
    ".herdr-focus-backdrop[hidden] { display: none; }",
    ".herdr-focus-panel { position: relative; width: 100%; height: 100%; background: var(--surface); border: 1px solid var(--border); border-radius: 12px; overflow: hidden; box-shadow: 0 20px 60px rgba(0, 0, 0, 0.35); }",
    ".herdr-focus-viewport { width: 100%; height: 100%; max-height: none; min-height: 0; }",
    ".herdr-mm-close { font-size: 13px; }"
  ].join("\n");
}

function buildInlineScript() {
  const stepsLiteral = JSON.stringify(MERMAID_ZOOM_STEPS);
  return `(function () {
  var ZOOM_STEPS = ${stepsLiteral};
  var MIN_SCALE = ZOOM_STEPS[0] / 100;
  var MAX_SCALE = ZOOM_STEPS[ZOOM_STEPS.length - 1] / 100;
  var IS_STANDALONE = document.body.classList.contains("herdr-standalone");
  var CARD_MAX_HEIGHT = 520;
  var CARD_MIN_HEIGHT = 160;
  var FIT_PADDING = 32;
  var FONT_FAMILY = "system-ui, -apple-system, 'Segoe UI', Roboto, 'Noto Sans', 'Liberation Sans', sans-serif";
  var renderGen = 0;

  window.__herdrMermaidReady = false;
  window.__herdrFocusModalOpen = false;

  var darkQuery = typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)")
    : null;

  var cards = Array.prototype.slice.call(document.querySelectorAll(".herdr-mermaid-card"));
  var cardRecords = [];

  var modal = document.getElementById("herdr-focus-modal");
  var modalViewport = modal ? modal.querySelector(".herdr-focus-viewport") : null;
  var modalStage = modal ? modal.querySelector(".herdr-focus-stage") : null;
  var modalPctBtn = modal ? modal.querySelector("[data-focus-action='zoom-reset']") : null;
  var modalState = { scale: 1, panX: 0, panY: 0, fit: true, natW: 0, natH: 0 };
  var modalActiveRecord = null;
  var modalTriggerBtn = null;
  var stopActiveDrag = null;

  function clampScale(value, allowBelowMin) {
    var floor = allowBelowMin ? Math.min(0.1, MIN_SCALE) : MIN_SCALE;
    if (!isFinite(value) || value <= 0) return 1;
    return Math.min(MAX_SCALE, Math.max(floor, value));
  }

  function stepScale(currentScale, dir) {
    var curPct = currentScale * 100;
    if (dir > 0) {
      for (var i = 0; i < ZOOM_STEPS.length; i++) {
        if (ZOOM_STEPS[i] > curPct + 0.5) return ZOOM_STEPS[i] / 100;
      }
      return MAX_SCALE;
    }
    if (dir < 0) {
      var minFloor = Math.min(currentScale, MIN_SCALE);
      if (curPct <= ZOOM_STEPS[0] + 0.5) {
        return minFloor;
      }
      for (var j = ZOOM_STEPS.length - 1; j >= 0; j--) {
        if (ZOOM_STEPS[j] < curPct - 0.5) return ZOOM_STEPS[j] / 100;
      }
      return minFloor;
    }
    return clampScale(currentScale, false);
  }

  function applyTransform(stage, pctBtn, state) {
    var svg = stage.querySelector ? stage.querySelector("svg") : null;
    if (svg && !state.hasError && state.natW > 0 && state.natH > 0) {
      var scaledW = Math.max(1, Math.round(state.natW * state.scale));
      var scaledH = Math.max(1, Math.round(state.natH * state.scale));
      svg.setAttribute("width", String(scaledW));
      svg.setAttribute("height", String(scaledH));
      if (svg.style) {
        svg.style.width = scaledW + "px";
        svg.style.height = scaledH + "px";
      }
    }
    var px = Math.round(state.panX);
    var py = Math.round(state.panY);
    stage.style.transform = (px === 0 && py === 0) ? "none" : "translate(" + px + "px, " + py + "px)";
    if (typeof stage.setAttribute === "function") {
      stage.setAttribute("data-scale", String(Math.round(state.scale * 1000) / 1000));
    }
    if (pctBtn) {
      pctBtn.textContent = Math.round(state.scale * 100) + "%";
    }
  }

  function measureSvg(svgEl) {
    var vb = svgEl.viewBox && svgEl.viewBox.baseVal;
    if (vb && vb.width > 0 && vb.height > 0) {
      return { width: vb.width, height: vb.height };
    }
    var rawW = svgEl.getAttribute("width");
    var rawH = svgEl.getAttribute("height");
    var attrW = (typeof rawW === "string" && rawW.indexOf("%") === -1) ? parseFloat(rawW) : NaN;
    var attrH = (typeof rawH === "string" && rawH.indexOf("%") === -1) ? parseFloat(rawH) : NaN;
    if (isFinite(attrW) && attrW > 0 && isFinite(attrH) && attrH > 0) {
      return { width: attrW, height: attrH };
    }
    var rect = svgEl.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      return { width: rect.width, height: rect.height };
    }
    return { width: 400, height: 240 };
  }

  function computeFit(viewport, natW, natH, boundedCard) {
    var availW = Math.max(40, (viewport.clientWidth || 640) - FIT_PADDING);
    var availH;
    if (boundedCard) {
      availH = Math.max(40, CARD_MAX_HEIGHT - FIT_PADDING);
    } else {
      availH = Math.max(40, (viewport.clientHeight || window.innerHeight || 480) - FIT_PADDING);
    }
    var fit = Math.min(1, availW / Math.max(1, natW), availH / Math.max(1, natH));
    return clampScale(fit, true);
  }

  function updateCardViewportHeight(viewport, natH, fitScale) {
    if (IS_STANDALONE) return;
    var h = Math.min(CARD_MAX_HEIGHT, Math.max(CARD_MIN_HEIGHT, Math.ceil(natH * fitScale + FIT_PADDING)));
    viewport.style.height = h + "px";
  }

  function mountSvg(stage, svgMarkup) {
    stage.replaceChildren();
    var parser = new DOMParser();
    var doc = parser.parseFromString(svgMarkup, "image/svg+xml");
    var svgEl = doc && doc.documentElement && doc.documentElement.nodeName.toLowerCase() === "svg" && !doc.querySelector("parsererror")
      ? doc.documentElement
      : null;
    if (!svgEl) {
      var htmlDoc = parser.parseFromString(svgMarkup, "text/html");
      svgEl = htmlDoc && htmlDoc.body ? htmlDoc.body.querySelector("svg") : null;
    }
    if (!svgEl) {
      throw new Error("Mermaid did not return an SVG element.");
    }
    var scripts = svgEl.querySelectorAll("script");
    for (var s = 0; s < scripts.length; s++) {
      if (scripts[s].parentNode) scripts[s].parentNode.removeChild(scripts[s]);
    }
    var safeSvgUrl = function (raw) {
      if (typeof raw !== "string") return false;
      var trimmed = raw.trim();
      if (!trimmed) return false;
      if (/[\\u0000-\\u001f\\u007f]/.test(trimmed)) return false;
      var compact = trimmed.replace(/[\\u0000-\\u0020\\u007f]+/g, "");
      if (!compact) return false;
      if (/^[/\\\\]{2}/.test(compact)) return false;
      if (compact.charAt(0) === "#") return true;
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(compact)) {
        var lower = compact.toLowerCase();
        if (lower.indexOf("http:") === 0 || lower.indexOf("https:") === 0 || lower.indexOf("mailto:") === 0) return true;
        return /^data:image\\/(?:png|jpe?g|gif|webp);base64,[a-zA-Z0-9+/=]+$/i.test(compact);
      }
      return true;
    };
    var allEls = [svgEl];
    var descendants = svgEl.querySelectorAll ? svgEl.querySelectorAll("*") : [];
    for (var d = 0; d < descendants.length; d++) {
      allEls.push(descendants[d]);
    }
    for (var i = 0; i < allEls.length; i++) {
      var el = allEls[i];
      if (!el || !el.attributes) continue;
      var toRemove = [];
      for (var a = 0; a < el.attributes.length; a++) {
        var attr = el.attributes[a];
        if (!attr || !attr.name) continue;
        var attrName = String(attr.name).toLowerCase();
        var isEvent = attrName.indexOf("on") === 0;
        var isUrlAttr = attrName === "href" || attrName === "xlink:href" || attrName === "formaction";
        if (isEvent || (isUrlAttr && !safeSvgUrl(attr.value))) {
          toRemove.push({
            name: attr.name,
            ns: attr.namespaceURI || null,
            localName: attr.localName || attr.name
          });
        }
      }
      for (var r = 0; r < toRemove.length; r++) {
        var rm = toRemove[r];
        if (rm.ns && typeof el.removeAttributeNS === "function") {
          el.removeAttributeNS(rm.ns, rm.localName);
        } else if (typeof el.removeAttribute === "function") {
          el.removeAttribute(rm.name);
        }
      }
    }
    var imported = document.importNode(svgEl, true);
    var dims = measureSvg(imported);
    if (!imported.getAttribute("viewBox") && dims.width > 0 && dims.height > 0) {
      imported.setAttribute("viewBox", "0 0 " + dims.width + " " + dims.height);
    }
    var ceilW = Math.ceil(dims.width);
    var ceilH = Math.ceil(dims.height);
    imported.setAttribute("width", String(ceilW));
    imported.setAttribute("height", String(ceilH));
    imported.style.width = ceilW + "px";
    imported.style.height = ceilH + "px";
    imported.style.maxWidth = "none";
    stage.appendChild(imported);
    return dims;
  }

  function renderErrorBox(stage, err, source) {
    stage.replaceChildren();
    stage.style.transform = "";
    if (typeof stage.removeAttribute === "function") {
      stage.removeAttribute("data-scale");
    }
    var box = document.createElement("div");
    box.className = "herdr-mermaid-error";
    var heading = document.createElement("div");
    heading.className = "herdr-mermaid-error-title";
    heading.textContent = "Mermaid syntax error";
    var msg = document.createElement("div");
    msg.className = "herdr-mermaid-error-msg";
    msg.textContent = err && err.message ? String(err.message) : String(err);
    var pre = document.createElement("pre");
    pre.className = "herdr-mermaid-error-src";
    pre.textContent = source;
    box.appendChild(heading);
    box.appendChild(msg);
    box.appendChild(pre);
    stage.appendChild(box);
  }

  function attachViewportInteractions(viewport, stage, pctBtn, state, isBoundedCard) {
    viewport.addEventListener("mousedown", function (e) {
      if (e.button !== 0) return;
      if (state.hasError) return;
      e.preventDefault();
      if (stopActiveDrag) stopActiveDrag();

      var startX = e.clientX;
      var startY = e.clientY;
      var startPanX = state.panX;
      var startPanY = state.panY;
      viewport.classList.add("is-grabbing");

      function onMove(ev) {
        state.panX = startPanX + (ev.clientX - startX);
        state.panY = startPanY + (ev.clientY - startY);
        state.fit = false;
        applyTransform(stage, pctBtn, state);
      }

      function onUp() {
        viewport.classList.remove("is-grabbing");
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        window.removeEventListener("blur", onUp);
        if (stopActiveDrag === onUp) stopActiveDrag = null;
      }

      stopActiveDrag = onUp;
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      window.addEventListener("blur", onUp);
    });

    viewport.addEventListener("wheel", function (e) {
      if (!(e.ctrlKey || e.metaKey)) return;
      if (e.deltaY === 0) return;
      e.preventDefault();
      if (state.hasError) return;
      var factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      var minFloor = Math.min(state.scale, MIN_SCALE);
      var nextScale = Math.min(MAX_SCALE, Math.max(minFloor, state.scale * factor));
      if (!isFinite(nextScale) || nextScale <= 0 || nextScale === state.scale) return;
      var rect = viewport.getBoundingClientRect();
      var cx = rect.left + rect.width / 2;
      var cy = rect.top + rect.height / 2;
      var rx = e.clientX - cx;
      var ry = e.clientY - cy;
      var ratio = nextScale / state.scale;
      state.panX = rx - (rx - state.panX) * ratio;
      state.panY = ry - (ry - state.panY) * ratio;
      state.scale = nextScale;
      state.fit = false;
      applyTransform(stage, pctBtn, state);
    }, { passive: false });

    return function refit() {
      if (state.hasError || state.natW <= 0 || state.natH <= 0) return;
      var fitScale = computeFit(viewport, state.natW, state.natH, isBoundedCard);
      if (isBoundedCard) updateCardViewportHeight(viewport, state.natH, fitScale);
      state.scale = fitScale;
      state.panX = 0;
      state.panY = 0;
      state.fit = true;
      applyTransform(stage, pctBtn, state);
    };
  }

  function closeFocusModal() {
    if (!modal || modal.hidden) {
      window.__herdrFocusModalOpen = false;
      return false;
    }
    if (stopActiveDrag) stopActiveDrag();
    modal.hidden = true;
    modalStage.replaceChildren();
    modalActiveRecord = null;
    window.__herdrFocusModalOpen = false;
    if (modalTriggerBtn && typeof modalTriggerBtn.focus === "function" && modalTriggerBtn.isConnected) {
      modalTriggerBtn.focus();
    }
    modalTriggerBtn = null;
    return true;
  }

  window.__herdrCloseFocusModal = closeFocusModal;

  var modalRefit = null;
  if (modal && modalViewport && modalStage) {
    modalRefit = attachViewportInteractions(modalViewport, modalStage, modalPctBtn, modalState, false);

    modal.addEventListener("click", function (e) {
      if (e.target === modal) {
        closeFocusModal();
      }
    });

    var focusButtons = modal.querySelectorAll("[data-focus-action]");
    for (var fb = 0; fb < focusButtons.length; fb++) {
      focusButtons[fb].addEventListener("click", function (e) {
        var action = e.currentTarget.getAttribute("data-focus-action");
        if (action === "focus-close") {
          closeFocusModal();
        } else if (action === "zoom-in") {
          modalState.scale = stepScale(modalState.scale, 1);
          modalState.fit = false;
          applyTransform(modalStage, modalPctBtn, modalState);
        } else if (action === "zoom-out") {
          modalState.scale = stepScale(modalState.scale, -1);
          modalState.fit = false;
          applyTransform(modalStage, modalPctBtn, modalState);
        } else if (action === "zoom-reset") {
          modalState.scale = 1;
          modalState.panX = 0;
          modalState.panY = 0;
          modalState.fit = false;
          applyTransform(modalStage, modalPctBtn, modalState);
        } else if (action === "zoom-fit" && modalRefit) {
          modalRefit();
        }
      });
    }
  }

  function openFocusModal(record, triggerBtn) {
    if (!modal || !modalStage || !record || !record.state.svgMarkup) return;
    modalActiveRecord = record;
    modalTriggerBtn = triggerBtn || null;
    modal.hidden = false;
    window.__herdrFocusModalOpen = true;
    var dims = mountSvg(modalStage, record.state.svgMarkup);
    modalState.natW = dims.width;
    modalState.natH = dims.height;
    modalState.hasError = false;
    if (modalRefit) modalRefit();
  }

  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && window.__herdrFocusModalOpen) {
      e.preventDefault();
      closeFocusModal();
    }
  });

  for (var idx = 0; idx < cards.length; idx++) {
    (function (card, cardIdx) {
      var viewport = card.querySelector(".herdr-mermaid-viewport");
      var stage = card.querySelector(".herdr-mermaid-stage");
      var srcEl = card.querySelector(".herdr-mermaid-src");
      var pctBtn = card.querySelector("[data-action='zoom-reset']");
      var focusBtn = card.querySelector("[data-action='focus-open']");
      var source = srcEl ? srcEl.textContent : "";
      var state = { scale: 1, panX: 0, panY: 0, fit: true, natW: 0, natH: 0, hasError: false, svgMarkup: "" };
      var refit = attachViewportInteractions(viewport, stage, pctBtn, state, !IS_STANDALONE);
      var record = { card: card, index: cardIdx, viewport: viewport, stage: stage, pctBtn: pctBtn, focusBtn: focusBtn, source: source, state: state, refit: refit };
      cardRecords.push(record);

      var btns = card.querySelectorAll("[data-action]");
      for (var b = 0; b < btns.length; b++) {
        btns[b].addEventListener("click", function (e) {
          var action = e.currentTarget.getAttribute("data-action");
          if (action === "focus-open") {
            openFocusModal(record, e.currentTarget);
            return;
          }
          if (state.hasError) return;
          if (action === "zoom-in") {
            state.scale = stepScale(state.scale, 1);
            state.fit = false;
            applyTransform(stage, pctBtn, state);
          } else if (action === "zoom-out") {
            state.scale = stepScale(state.scale, -1);
            state.fit = false;
            applyTransform(stage, pctBtn, state);
          } else if (action === "zoom-reset") {
            state.scale = 1;
            state.panX = 0;
            state.panY = 0;
            state.fit = false;
            applyTransform(stage, pctBtn, state);
          } else if (action === "zoom-fit") {
            refit();
          }
        });
      }
    })(cards[idx], idx);
  }

  function renderAll() {
    var gen = ++renderGen;
    window.__herdrMermaidReady = false;
    var isDark = Boolean(darkQuery && darkQuery.matches);
    var theme = isDark ? "dark" : "default";

    try {
      if (window.mermaid && typeof window.mermaid.initialize === "function") {
        // Security: force strict mode so Mermaid disables script/click execution inside SVG output.
        window.mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: theme,
          fontFamily: FONT_FAMILY
        });
      }
    } catch (initErr) {
      // Handled per-diagram below if mermaid.render is unavailable.
      void initErr;
    }

    var tasks = cardRecords.map(function (record) {
      return (async function () {
        try {
          if (!window.mermaid || typeof window.mermaid.render !== "function") {
            throw new Error("Mermaid runtime is not available.");
          }
          var renderId = "herdr-mm-" + gen + "-" + record.index;
          var result = await window.mermaid.render(renderId, record.source);
          if (gen !== renderGen) return;
          var svgMarkup = result && typeof result.svg === "string" ? result.svg : "";
          var dims = mountSvg(record.stage, svgMarkup);
          record.state.hasError = false;
          record.state.svgMarkup = svgMarkup;
          record.state.natW = dims.width;
          record.state.natH = dims.height;
          if (record.focusBtn) record.focusBtn.disabled = false;

          if (record.state.fit) {
            record.refit();
          } else {
            if (!IS_STANDALONE) {
              var fitForHeight = computeFit(record.viewport, dims.width, dims.height, true);
              updateCardViewportHeight(record.viewport, dims.height, fitForHeight);
            }
            applyTransform(record.stage, record.pctBtn, record.state);
          }

          if (modalActiveRecord === record && window.__herdrFocusModalOpen && modalStage) {
            var modalDims = mountSvg(modalStage, svgMarkup);
            modalState.natW = modalDims.width;
            modalState.natH = modalDims.height;
            if (modalState.fit && modalRefit) {
              modalRefit();
            } else {
              applyTransform(modalStage, modalPctBtn, modalState);
            }
          }
        } catch (err) {
          if (gen !== renderGen) return;
          record.state.hasError = true;
          record.state.svgMarkup = "";
          if (record.focusBtn) record.focusBtn.disabled = true;
          if (!IS_STANDALONE) record.viewport.style.height = "";
          renderErrorBox(record.stage, err, record.source);
        }
      })();
    });

    return Promise.allSettled(tasks).finally(function () {
      if (gen === renderGen) {
        window.__herdrMermaidReady = true;
      }
    });
  }

  window.addEventListener("resize", function () {
    for (var i = 0; i < cardRecords.length; i++) {
      if (cardRecords[i].state.fit) cardRecords[i].refit();
    }
    if (window.__herdrFocusModalOpen && modalState.fit && modalRefit) {
      modalRefit();
    }
  });

  if (darkQuery && typeof darkQuery.addEventListener === "function") {
    darkQuery.addEventListener("change", function () {
      renderAll();
    });
  }

  renderAll();
})();`;
}

function wrapHtmlDocument({ bodyHtml, title, mermaidScriptUrl, bodyClass }) {
  const safeTitle = escapeHtml(title);
  const safeScriptUrl = escapeHtml(sanitizeScriptUrl(mermaidScriptUrl));
  const classAttr = bodyClass ? ` class="${escapeHtml(bodyClass)}"` : "";
  return [
    "<!DOCTYPE html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${safeTitle}</title>`,
    `<style>\n${buildStyles()}\n</style>`,
    "</head>",
    `<body${classAttr}>`,
    bodyHtml,
    '<div class="herdr-focus-backdrop" id="herdr-focus-modal" hidden aria-modal="true" role="dialog" aria-label="Diagram focus view">',
    '  <div class="herdr-focus-panel">',
    '    <div class="herdr-mermaid-toolbar herdr-focus-toolbar" role="toolbar" aria-label="Focus diagram zoom controls">',
    '      <button type="button" class="herdr-mm-btn" data-focus-action="zoom-out" title="Zoom out" aria-label="Zoom out">−</button>',
    '      <button type="button" class="herdr-mm-btn herdr-mm-pct" data-focus-action="zoom-reset" title="Reset zoom to 100%" aria-label="Reset zoom to 100%">100%</button>',
    '      <button type="button" class="herdr-mm-btn" data-focus-action="zoom-in" title="Zoom in" aria-label="Zoom in">+</button>',
    '      <button type="button" class="herdr-mm-btn herdr-mm-fit" data-focus-action="zoom-fit" title="Fit diagram" aria-label="Fit diagram">Fit</button>',
    '      <button type="button" class="herdr-mm-btn herdr-mm-close" data-focus-action="focus-close" title="Close" aria-label="Close">✕</button>',
    "    </div>",
    '    <div class="herdr-mermaid-viewport herdr-focus-viewport" tabindex="0"><div class="herdr-mermaid-stage herdr-focus-stage"></div></div>',
    "  </div>",
    "</div>",
    `<script src="${safeScriptUrl}"></script>`,
    `<script>\n${buildInlineScript()}\n</script>`,
    "</body>",
    "</html>"
  ].join("\n");
}

export function wrapMarkdownMermaidDocument(markdownText, options = {}) {
  const rendered = renderMarkdownToHtml(markdownText);
  const title = options?.title || rendered.title || "Markdown Preview";
  const mermaidScriptUrl = options?.mermaidScriptUrl ?? DEFAULT_MERMAID_SCRIPT_URL;
  return wrapHtmlDocument({
    bodyHtml: `<main class="herdr-doc">\n${rendered.html}\n</main>`,
    title,
    mermaidScriptUrl,
    bodyClass: ""
  });
}

export function wrapStandaloneMermaidDocument(mermaidSource, options = {}) {
  const title = options?.title || "Mermaid Diagram";
  const mermaidScriptUrl = options?.mermaidScriptUrl ?? DEFAULT_MERMAID_SCRIPT_URL;
  const cardHtml = renderMermaidCardHtml(normalizeNewlines(mermaidSource), 0);
  return wrapHtmlDocument({
    bodyHtml: cardHtml,
    title,
    mermaidScriptUrl,
    bodyClass: "herdr-standalone"
  });
}
