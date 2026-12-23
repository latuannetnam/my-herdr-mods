import test from "node:test";
import assert from "node:assert/strict";
import {
  MERMAID_ZOOM_STEPS,
  renderMarkdownToHtml,
  wrapMarkdownMermaidDocument,
  wrapStandaloneMermaidDocument
} from "./markdown-mermaid.mjs";

function extractInlineScripts(html) {
  const scripts = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = re.exec(html)) !== null) {
    if (!/\bsrc\s*=/i.test(match[1])) {
      scripts.push(match[2]);
    }
  }
  return scripts;
}

test("MERMAID_ZOOM_STEPS exposes exact approved zoom steps", () => {
  assert.deepEqual(MERMAID_ZOOM_STEPS, [25, 50, 75, 90, 100, 125, 150, 175, 200, 250, 300, 400]);
});

test("headings h1-h6 emit Unicode-safe deduplicated slug IDs and first h1 sets title", () => {
  const md = [
    "## Before Title",
    "# Tổng quan Kiến trúc (v2)",
    "# Second Top Heading",
    "### Tổng quan Kiến trúc (v2)",
    "#### Overview",
    "##### Overview",
    "###### !!!"
  ].join("\n");

  const res = renderMarkdownToHtml(md);
  assert.equal(res.title, "Tổng quan Kiến trúc (v2)");
  assert.equal(res.mermaidCount, 0);
  assert.match(res.html, /<h2 id="before-title">Before Title<\/h2>/);
  assert.match(res.html, /<h1 id="tổng-quan-kiến-trúc-v2">Tổng quan Kiến trúc \(v2\)<\/h1>/);
  assert.match(res.html, /<h1 id="second-top-heading">Second Top Heading<\/h1>/);
  assert.match(res.html, /<h3 id="tổng-quan-kiến-trúc-v2-2">Tổng quan Kiến trúc \(v2\)<\/h3>/);
  assert.match(res.html, /<h4 id="overview">Overview<\/h4>/);
  assert.match(res.html, /<h5 id="overview-2">Overview<\/h5>/);
  assert.match(res.html, /<h6 id="section">!!!<\/h6>/);
});

test("renders Vietnamese UTF-8 prose, inline formatting, thematic breaks, nested blockquotes, and lists", () => {
  const md = [
    "Đoạn văn **đậm**, *nghiêng*, ~~gạch ngang~~ và `mã nội tuyến`.",
    "",
    "---",
    "",
    "> Ghi chú cấp 1",
    "> > Ghi chú cấp 2 với **nhấn mạnh**",
    "",
    "- Mục A",
    "  - Mục con A1",
    "- Mục B",
    "",
    "1. Bước một",
    "2. Bước hai",
    "",
    "- [x] Đã hoàn thành",
    "- [ ] Chưa làm"
  ].join("\n");

  const res = renderMarkdownToHtml(md);
  assert.match(res.html, /<strong>đậm<\/strong>/);
  assert.match(res.html, /<em>nghiêng<\/em>/);
  assert.match(res.html, /<del>gạch ngang<\/del>/);
  assert.match(res.html, /<code>mã nội tuyến<\/code>/);
  assert.match(res.html, /<hr>/);
  assert.match(res.html, /<blockquote>[\s\S]*Ghi chú cấp 1[\s\S]*<blockquote>[\s\S]*Ghi chú cấp 2 với <strong>nhấn mạnh<\/strong>[\s\S]*<\/blockquote>[\s\S]*<\/blockquote>/);
  assert.match(res.html, /<ul>[\s\S]*Mục A[\s\S]*<ul>[\s\S]*Mục con A1[\s\S]*<\/ul>[\s\S]*Mục B[\s\S]*<\/ul>/);
  assert.match(res.html, /<ol>[\s\S]*<li>Bước một<\/li>[\s\S]*<li>Bước hai<\/li>[\s\S]*<\/ol>/);
  assert.match(res.html, /<input type="checkbox" disabled checked>/);
  assert.match(res.html, /<input type="checkbox" disabled>/);
  assert.ok(res.html.includes("Đã hoàn thành"));
  assert.ok(res.html.includes("Chưa làm"));
});

test("renders GFM pipe tables with alignment, escaped pipes, inline code, and safe br tags", () => {
  const md = [
    "| Left | Center | Right |",
    "| :--- | :---: | ---: |",
    "| a \\| b | `x = 1` | line 1<br>line 2<br/>line 3 |"
  ].join("\n");

  const res = renderMarkdownToHtml(md);
  assert.match(res.html, /<div class="herdr-table-wrap"><table>/);
  assert.match(res.html, /<th style="text-align:left">Left<\/th>/);
  assert.match(res.html, /<th style="text-align:center">Center<\/th>/);
  assert.match(res.html, /<th style="text-align:right">Right<\/th>/);
  assert.match(res.html, /<td style="text-align:left">a \| b<\/td>/);
  assert.match(res.html, /<td style="text-align:center"><code>x = 1<\/code><\/td>/);
  assert.match(res.html, /<td style="text-align:right">line 1<br>line 2<br>line 3<\/td>/);
});

test("renders non-Mermaid fenced code block with language class and escapes HTML inside", () => {
  const md = [
    "```sql",
    "SELECT '<script>' AS tag FROM items WHERE id = 1;",
    "```"
  ].join("\n");

  const res = renderMarkdownToHtml(md);
  assert.equal(res.mermaidCount, 0);
  assert.ok(res.html.includes('<pre class="herdr-code"><code class="language-sql">'));
  assert.ok(res.html.includes("&lt;script&gt;"));
  assert.ok(!res.html.includes("<script>"));
});

test("nested outer markdown fence enclosing mermaid fence yields mermaidCount 0", () => {
  const md = [
    "````markdown",
    "```mermaid",
    "flowchart LR",
    "  A --> B",
    "```",
    "````"
  ].join("\n");

  const res = renderMarkdownToHtml(md);
  assert.equal(res.mermaidCount, 0);
  assert.ok(!res.html.includes("herdr-mermaid-card"));
  assert.ok(res.html.includes('<code class="language-markdown">'));
  assert.ok(res.html.includes("```mermaid"));
});

test("4-space indented mermaid fence does not trigger Mermaid card", () => {
  const md = [
    "    ```mermaid",
    "    flowchart LR",
    "      A --> B",
    "    ```"
  ].join("\n");

  const res = renderMarkdownToHtml(md);
  assert.equal(res.mermaidCount, 0);
  assert.ok(!res.html.includes("herdr-mermaid-card"));
});

test("real Mermaid fence increments mermaidCount and emits card markup with toolbar and escaped source", () => {
  const md = [
    "```mermaid",
    "flowchart TD",
    "  A[\"<script>x</script>\"] --> B",
    "```"
  ].join("\n");

  const res = renderMarkdownToHtml(md);
  assert.equal(res.mermaidCount, 1);
  assert.ok(res.html.includes('class="herdr-mermaid-card"'));
  assert.ok(res.html.includes('<pre class="herdr-mermaid-src" hidden>'));
  assert.ok(res.html.includes("&lt;script&gt;x&lt;/script&gt;"));
  assert.ok(!res.html.includes("<script>x</script>"));
  assert.ok(res.html.includes(">−</button>"));
  assert.ok(res.html.includes(">100%</button>"));
  assert.ok(res.html.includes(">+</button>"));
  assert.ok(res.html.includes(">Fit</button>"));
  assert.ok(res.html.includes(">⤢</button>"));
});

test("escapes dangerous raw HTML while preserving safe br tags and safe links/images", () => {
  const md = [
    "Raw <script>alert(1)</script> and <img src=x onerror=alert(1)> and <br onclick=\"alert(1)\">.",
    "",
    "Line A<br>Line B<br/>Line C<br />Line D",
    "",
    "[bad](javascript:alert(1)) and [vb](vbscript:msgbox(1)) and [ok](https://example.com) and [mail](mailto:user@example.com) and [rel](./guide.md#intro) and [hash](#top)",
    "",
    "![bad](javascript:x) ![img](./img.png) ![web](https://example.com/a.png) ![inline](data:image/png;base64,iVBORw0KGgo=)"
  ].join("\n");

  const res = renderMarkdownToHtml(md);
  assert.ok(!res.html.includes("<script>"));
  assert.ok(res.html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(!res.html.includes("<img src=x"));
  assert.ok(res.html.includes("&lt;img src=x onerror=alert(1)&gt;"));
  assert.ok(!res.html.includes('<br onclick='));
  assert.ok(res.html.includes("&lt;br onclick=&quot;alert(1)&quot;&gt;"));

  assert.ok(res.html.includes("Line A<br>Line B<br>Line C<br>Line D"));

  assert.ok(!/href\s*=\s*["']?javascript:/i.test(res.html));
  assert.ok(!/href\s*=\s*["']?vbscript:/i.test(res.html));
  assert.ok(!/src\s*=\s*["']?javascript:/i.test(res.html));
  assert.ok(res.html.includes('href="https://example.com"'));
  assert.ok(res.html.includes('href="mailto:user@example.com"'));
  assert.ok(res.html.includes('href="./guide.md#intro"'));
  assert.ok(res.html.includes('href="#top"'));
  assert.ok(res.html.includes('src="./img.png" alt="img"'));
  assert.ok(res.html.includes('src="https://example.com/a.png" alt="web"'));
  assert.ok(res.html.includes('src="data:image/png;base64,iVBORw0KGgo=" alt="inline"'));
});

test("wrapMarkdownMermaidDocument emits bounded viewport CSS, strict Mermaid config, and valid inline JS", () => {
  const md = [
    "# Architecture",
    "",
    "```mermaid",
    "flowchart LR",
    "  A[\"End </script>\"] --> B",
    "```"
  ].join("\n");

  const html = wrapMarkdownMermaidDocument(md, { title: "Demo </script> Doc" });
  assert.match(html, /^<!DOCTYPE html>/i);
  assert.ok(html.includes('<script src="/_herdr/mermaid.min.js"></script>'));
  assert.ok(html.includes("max-height: 520px"));
  assert.ok(html.includes('securityLevel: "strict"'));
  assert.ok(html.includes("startOnLoad: false"));
  assert.ok(html.includes("window.__herdrMermaidReady = false"));
  assert.ok(html.includes("window.__herdrMermaidReady = true"));
  assert.ok(html.includes("Promise.allSettled"));
  assert.ok(html.includes("finally"));
  assert.ok(html.includes("window.__herdrFocusModalOpen"));
  assert.ok(html.includes("window.__herdrCloseFocusModal"));
  assert.ok(html.includes("prefers-color-scheme: dark"));
  assert.ok(html.includes("passive: false"));
  assert.ok(html.includes("try {") && html.includes("catch (err)"));
  assert.ok(html.includes("<title>Demo &lt;/script&gt; Doc</title>"));
  assert.ok(!html.includes("End </script>"));

  const inlineScripts = extractInlineScripts(html);
  assert.equal(inlineScripts.length, 1);
  assert.doesNotThrow(() => new Function(inlineScripts[0]));
});

test("wrapStandaloneMermaidDocument emits full-viewport layout and interactive Mermaid contract", () => {
  const src = "sequenceDiagram\n  Alice->>Bob: Hello";
  const html = wrapStandaloneMermaidDocument(src);
  assert.match(html, /^<!DOCTYPE html>/i);
  assert.ok(html.includes('<script src="/_herdr/mermaid.min.js"></script>'));
  assert.ok(html.includes("herdr-standalone"));
  assert.ok(html.includes("100vh"));
  assert.ok(html.includes("sequenceDiagram"));
  assert.ok(html.includes('securityLevel: "strict"'));
  assert.ok(html.includes("startOnLoad: false"));
  assert.ok(html.includes("window.__herdrMermaidReady"));
  assert.ok(html.includes("window.__herdrFocusModalOpen"));
  assert.ok(html.includes("window.__herdrCloseFocusModal"));
  assert.ok(html.includes("prefers-color-scheme: dark"));
  assert.ok(html.includes("passive: false"));

  const inlineScripts = extractInlineScripts(html);
  assert.equal(inlineScripts.length, 1);
  assert.doesNotThrow(() => new Function(inlineScripts[0]));
});

test("wrap helpers respect custom mermaidScriptUrl and block unsafe script URLs", () => {
  const custom = wrapStandaloneMermaidDocument("flowchart LR\nA-->B", {
    title: "Custom",
    mermaidScriptUrl: "./vendor/mermaid.min.js"
  });
  assert.ok(custom.includes('<script src="./vendor/mermaid.min.js"></script>'));

  const blocked = wrapStandaloneMermaidDocument("flowchart LR\nA-->B", {
    mermaidScriptUrl: "javascript:alert(1)"
  });
  assert.ok(!blocked.includes("javascript:alert(1)"));
  assert.ok(blocked.includes('<script src="/_herdr/mermaid.min.js"></script>'));
});

test("blocks data:image/svg+xml and keeps <br> literal inside inline code and Mermaid source", () => {
  const md = [
    "![svg](data:image/svg+xml;base64,PHN2Zz4=)",
    "",
    "Code `<br>` and `foo_bar_baz`.",
    "",
    "~~~Mermaid",
    "flowchart LR",
    "  A[\"a<br/>b\"] --> B",
    "~~~"
  ].join("\n");

  const res = renderMarkdownToHtml(md);
  assert.equal(res.mermaidCount, 1);
  assert.ok(!/src\s*=\s*["']?data:image\/svg/i.test(res.html));
  assert.ok(res.html.includes("<code>&lt;br&gt;</code>"));
  assert.ok(res.html.includes("<code>foo_bar_baz</code>"));
  assert.ok(res.html.includes("a&lt;br/&gt;b"));
});

test("handles protocol-relative URLs, ordered list start offset, and non-string input safely", () => {
  const md = [
    "[proto](//evil.example/x)",
    "![proto](//evil.example/a.png)",
    "",
    "3. Third",
    "4. Fourth"
  ].join("\n");

  const res = renderMarkdownToHtml(md);
  assert.ok(!res.html.includes('href="//evil.example'));
  assert.ok(!res.html.includes('src="//evil.example'));
  assert.match(res.html, /<ol start="3"><li>Third<\/li><li>Fourth<\/li><\/ol>/);

  assert.deepEqual(renderMarkdownToHtml(null), { html: "", title: "", mermaidCount: 0 });
});
