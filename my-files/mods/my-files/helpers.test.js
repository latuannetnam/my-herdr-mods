import test from "node:test";
import assert from "node:assert/strict";
import {
  isMarkdownPath,
  isMermaidPath,
  isHtmlPath,
  isSvgPath,
  isRasterImagePath,
  classifyPreviewKind,
  hasMermaidFence,
  HTML_ZOOM_STEPS,
  IMAGE_ZOOM_STEPS,
  stepZoom,
  clampZoom,
  isNarrowToolbar,
  mapPointerToCss,
  clampPanOffset,
  createMouseInputQueue,
  updateFrameLayerStack,
  normalizeAssetPath,
  isPrivateOrLoopbackHost,
  shouldAllowRequestUrl,
  buildOfflineCsp,
  parseImageDimensions,
  computeFitScale,
  selectFramesToDelete,
  selectMediaCacheToDelete,
  formatByteSize,
  formatBreadcrumb,
  buildPreviewProps,
  isDaemonStaleOrUnreachableError,
  resolveShortcutAction,
  boundFileText,
  classifyLink,
  probeFolderTarget,
  checkFileTransferInstalled,
  shouldRecheckFileTransferPresence,
  buildTransferLaunchPayload,
  findActiveSpaceTransferTab,
  POSIX_EDITOR_PROBE_SCRIPT,
  WINDOWS_EDITOR_PROBE_SCRIPT,
  tokenizeEditorSpec,
  isGuiEditorCommand,
  parsePosixEditorProbeOutput,
  parseWindowsEditorProbeOutput,
  discoverHostEditors,
  selectPreferredEditor,
  normalizeHostFilePath,
  dirnameForHostPath,
  buildHcEditorRunArgs,
  isEditableFileView,
  isEditorTempFileName,
  isSwapOrTempWatchPath
} from "./helpers.js";

test("isMarkdownPath detects md, markdown, mdx case-insensitively", () => {
  assert.equal(isMarkdownPath("AGENTS.md"), true);
  assert.equal(isMarkdownPath("docs/README.MARKDOWN"), true);
  assert.equal(isMarkdownPath("notes/page.mdx"), true);
  assert.equal(isMarkdownPath("main.js"), false);
  assert.equal(isMarkdownPath(null), false);
});

test("boundFileText detects binary null bytes and truncates over 400000 chars", () => {
  assert.deepEqual(boundFileText("hello\0world"), { binary: true, text: "" });
  assert.deepEqual(boundFileText("short"), { binary: false, text: "short" });
  const long = "a".repeat(400005);
  assert.deepEqual(boundFileText(long), {
    binary: false,
    text: "a".repeat(400000) + "\n… (file truncated)"
  });
});

test("classifyLink handles external URLs, anchors, malformed encoding, and parent traversal", () => {
  assert.deepEqual(classifyLink("https://gpui-kit.com/docs", "AGENTS.md"), {
    kind: "external",
    url: "https://gpui-kit.com/docs"
  });
  assert.deepEqual(classifyLink("mailto:test@example.com", "AGENTS.md"), {
    kind: "external",
    url: "mailto:test@example.com"
  });
  assert.deepEqual(classifyLink("#section-2", "AGENTS.md"), { kind: "ignore" });
  assert.deepEqual(classifyLink("../../outside.md", "docs/guide.md"), { kind: "ignore" });
  assert.deepEqual(classifyLink("./sub\\100%25-done%ZZ.md?plain=1#top", "docs/guide.md"), {
    kind: "local",
    path: "docs/sub/100%25-done%ZZ.md",
    parents: ["docs", "docs/sub"]
  });
  assert.deepEqual(classifyLink("../README.md#intro", "docs/specs/design.md"), {
    kind: "local",
    path: "docs/README.md",
    parents: ["docs"]
  });
});

test("classifyLink normalizes percent-encoded slashes and rejects encoded root traversal", () => {
  assert.deepEqual(classifyLink("%2e%2e%2foutside.md", "README.md"), { kind: "ignore" });
  assert.deepEqual(classifyLink("sub%2Fnested%5Cfile.md", "README.md"), {
    kind: "local",
    path: "sub/nested/file.md",
    parents: ["sub", "sub/nested"]
  });
});

test("probeFolderTarget rolls back newly added folders when target folder fails to load", async () => {
  const folders = new Set(["docs"]);
  const entries = new Map([["docs", [{ name: "guide.md", dir: false }]]]);
  const ok = await probeFolderTarget(
    { path: "docs/missing/dead", parents: ["docs", "docs/missing"] },
    folders,
    entries,
    async (p) => {
      if (p === "docs") return;
      throw new Error("Cannot list this folder");
    }
  );
  assert.equal(ok, false);
  assert.deepEqual([...folders], ["docs"]);
  assert.equal(entries.has("docs/missing"), false);
  assert.equal(entries.has("docs/missing/dead"), false);
});

test("file-transfer presence check, launch payload, and active-space tab lookup", async () => {
  assert.equal(
    await checkFileTransferInstalled("C:\\Users\\demo\\.config\\herdr-app", async () => '{"place":"none"}'),
    true
  );
  assert.equal(
    await checkFileTransferInstalled("C:\\Users\\demo\\.config\\herdr-app", async () => null),
    false
  );
  assert.equal(
    await checkFileTransferInstalled("C:\\Users\\demo\\.config\\herdr-app", async () => {
      throw new Error("missing");
    }),
    false
  );

  assert.deepEqual(buildTransferLaunchPayload({ cwd: "D:\\repo", on: null }, 1000), {
    side: "left",
    endpoint: "local",
    path: "D:\\repo",
    ts: 1000
  });
  assert.deepEqual(buildTransferLaunchPayload({ cwd: "/home/user/repo", on: "remote-a" }, 1000), {
    side: "right",
    endpoint: "remote-a",
    path: "/home/user/repo",
    ts: 1000
  });
  assert.equal(buildTransferLaunchPayload({ cwd: "", on: null }, 1000), null);

  assert.deepEqual(
    findActiveSpaceTransferTab(
      [
        { id: "s1", active: false, tabs: [{ id: "t1" }] },
        { id: "s2", active: true, tabs: [{ id: "t2" }] }
      ],
      [
        { tab: "t1", mod: "file-transfer" },
        { tab: "t2", mod: "file-transfer" }
      ]
    ),
    { spaceId: "s2", tabId: "t2" }
  );
});

test("shouldRecheckFileTransferPresence throttles updates while allowing initial and forced timer rechecks", () => {
  assert.equal(shouldRecheckFileTransferPresence({ lastCheckedAt: 0, now: 1000 }), true);
  assert.equal(shouldRecheckFileTransferPresence({ lastCheckedAt: 1000, now: 3500, throttleMs: 5000 }), false);
  assert.equal(shouldRecheckFileTransferPresence({ lastCheckedAt: 1000, now: 6000, throttleMs: 5000 }), true);
  assert.equal(shouldRecheckFileTransferPresence({ lastCheckedAt: 1000, now: 1200, throttleMs: 5000, force: true }), true);
});


test("isHtmlPath, isSvgPath, isRasterImagePath, and classifyPreviewKind classify file types case-insensitively", () => {
  assert.equal(isHtmlPath("docs/factory.html"), true);
  assert.equal(isHtmlPath("INDEX.HTM"), true);
  assert.equal(isHtmlPath("page.xhtml"), false);
  assert.equal(isHtmlPath(null), false);

  assert.equal(isSvgPath("diagram.svg"), true);
  assert.equal(isSvgPath("ICON.SVG"), true);
  assert.equal(isSvgPath("icon.svgz"), false);

  assert.equal(isRasterImagePath("photo.png"), true);
  assert.equal(isRasterImagePath("shot.jpg"), true);
  assert.equal(isRasterImagePath("COVER.JPEG"), true);
  assert.equal(isRasterImagePath("anim.gif"), false);

  assert.equal(classifyPreviewKind("README.md"), "markdown");
  assert.equal(classifyPreviewKind("guide.markdown"), "markdown");
  assert.equal(classifyPreviewKind("post.mdx"), "markdown");
  assert.equal(classifyPreviewKind("a.mmd"), "mermaid");
  assert.equal(classifyPreviewKind("b.MERMAID"), "mermaid");
  assert.equal(classifyPreviewKind("factory.html"), "html");
  assert.equal(classifyPreviewKind("index.HTM"), "html");
  assert.equal(classifyPreviewKind("chart.svg"), "svg");
  assert.equal(classifyPreviewKind("img.png"), "image");
  assert.equal(classifyPreviewKind("photo.jpg"), "image");
  assert.equal(classifyPreviewKind("photo.jpeg"), "image");
  assert.equal(classifyPreviewKind("app.js"), "text");
  assert.equal(classifyPreviewKind(null), "text");
});

test("zoom steps, stepZoom, clampZoom, and isNarrowToolbar behave within bounds", () => {
  assert.deepEqual(HTML_ZOOM_STEPS, [50, 75, 90, 100, 110, 125, 150, 175, 200]);
  assert.deepEqual(IMAGE_ZOOM_STEPS, [25, 50, 75, 100, 125, 150, 200, 300, 400]);

  assert.equal(stepZoom(100, 1, HTML_ZOOM_STEPS), 110);
  assert.equal(stepZoom(100, -1, HTML_ZOOM_STEPS), 90);
  assert.equal(stepZoom(200, 1, HTML_ZOOM_STEPS), 200);
  assert.equal(stepZoom(50, -1, HTML_ZOOM_STEPS), 50);
  assert.equal(stepZoom(80, 1, HTML_ZOOM_STEPS), 90);
  assert.equal(stepZoom(80, -1, HTML_ZOOM_STEPS), 75);

  assert.equal(stepZoom(100, 1, IMAGE_ZOOM_STEPS), 125);
  assert.equal(stepZoom(400, 1, IMAGE_ZOOM_STEPS), 400);
  assert.equal(stepZoom(25, -1, IMAGE_ZOOM_STEPS), 25);

  assert.equal(clampZoom(125, HTML_ZOOM_STEPS), 125);
  assert.equal(clampZoom(10, HTML_ZOOM_STEPS), 50);
  assert.equal(clampZoom(999, HTML_ZOOM_STEPS), 200);
  assert.equal(clampZoom(10, IMAGE_ZOOM_STEPS), 25);
  assert.equal(clampZoom(999, IMAGE_ZOOM_STEPS), 400);
  assert.equal(clampZoom(NaN, HTML_ZOOM_STEPS), 100);

  assert.equal(isNarrowToolbar(519), true);
  assert.equal(isNarrowToolbar(520), false);
  assert.equal(isNarrowToolbar(368), true);
});

test("mapPointerToCss divides by herdrZoom and clamps to stage bounds", () => {
  assert.deepEqual(
    mapPointerToCss({ localX: 100, localY: 80, herdrZoom: 0.8, stageWidth: 500, stageHeight: 400 }),
    { x: 125, y: 100 }
  );
  assert.deepEqual(
    mapPointerToCss({ localX: 120, localY: 90, herdrZoom: 1, stageWidth: 500, stageHeight: 400 }),
    { x: 120, y: 90 }
  );
  assert.deepEqual(
    mapPointerToCss({ localX: 100, localY: 125, herdrZoom: 1.25, stageWidth: 500, stageHeight: 400 }),
    { x: 80, y: 100 }
  );
  assert.deepEqual(
    mapPointerToCss({ localX: 150, localY: 300, herdrZoom: 1.5, stageWidth: 500, stageHeight: 400 }),
    { x: 100, y: 200 }
  );
  assert.deepEqual(
    mapPointerToCss({ localX: 200, localY: 400, herdrZoom: 2, stageWidth: 500, stageHeight: 400 }),
    { x: 100, y: 200 }
  );
  assert.deepEqual(
    mapPointerToCss({ localX: -25, localY: 9999, herdrZoom: 1.25, stageWidth: 500, stageHeight: 400 }),
    { x: 0, y: 400 }
  );
  assert.deepEqual(
    mapPointerToCss({ localX: 1200, localY: -5, herdrZoom: 0.8, stageWidth: 500, stageHeight: 400 }),
    { x: 500, y: 0 }
  );
});

test("clampPanOffset centers when content fits and clamps to half-overflow when larger", () => {
  assert.deepEqual(
    clampPanOffset({ panX: 50, panY: -40, contentW: 300, contentH: 200, viewW: 400, viewH: 300 }),
    { panX: 0, panY: 0 }
  );
  assert.deepEqual(
    clampPanOffset({ panX: 0, panY: 0, contentW: 400, contentH: 300, viewW: 400, viewH: 300 }),
    { panX: 0, panY: 0 }
  );
  assert.deepEqual(
    clampPanOffset({ panX: 350, panY: -200, contentW: 800, contentH: 500, viewW: 400, viewH: 300 }),
    { panX: 200, panY: -100 }
  );
  assert.deepEqual(
    clampPanOffset({ panX: -120, panY: 45, contentW: 800, contentH: 500, viewW: 400, viewH: 300 }),
    { panX: -120, panY: 45 }
  );
});

test("normalizeAssetPath accepts safe relative paths and rejects traversal, double-encoding, null bytes, drives, and schemes", () => {
  assert.deepEqual(normalizeAssetPath("/docs/a%20b.html"), { ok: true, relPath: "docs/a b.html" });
  assert.deepEqual(normalizeAssetPath("assets/app.js?v=1#h"), { ok: true, relPath: "assets/app.js" });
  assert.deepEqual(normalizeAssetPath("./sub/../style.css"), { ok: true, relPath: "style.css" });
  assert.deepEqual(normalizeAssetPath("/100%25.html"), { ok: true, relPath: "100%.html" });

  assert.equal(normalizeAssetPath("/%2e%2e%2fsecret.txt").ok, false);
  assert.equal(normalizeAssetPath("/%252e%252e%252fsecret.txt").ok, false);
  assert.equal(normalizeAssetPath("/100%25/%252e%252e%252f%252e%252e%252fsecret.txt").ok, false);
  assert.equal(normalizeAssetPath("../../etc/passwd").ok, false);
  assert.equal(normalizeAssetPath("C:\\Windows\\win.ini").ok, false);
  assert.equal(normalizeAssetPath("/C:/Windows/win.ini").ok, false);
  assert.equal(normalizeAssetPath("foo\0bar").ok, false);
  assert.equal(normalizeAssetPath("foo%00bar").ok, false);
  assert.equal(normalizeAssetPath("foo%2500bar").ok, false);
  assert.equal(normalizeAssetPath("https://cdn.example.com/lib.js").ok, false);
  assert.equal(normalizeAssetPath("file:///etc/passwd").ok, false);
  assert.equal(normalizeAssetPath("").ok, false);
});

test("isPrivateOrLoopbackHost and shouldAllowRequestUrl enforce offline and private-network policies", () => {
  const ipA = [10, 0, 0, 1].join(".");
  const ipB = [172, 16, 4, 2].join(".");
  const ipBMax = [172, 31, 255, 254].join(".");
  const ipBOut = [172, 32, 0, 1].join(".");
  const ipC = [192, 168, 1, 1].join(".");
  const ipLinkLocal = [169, 254, 169, 254].join(".");
  const ipThisNet = [0, 1, 2, 3].join(".");

  assert.equal(isPrivateOrLoopbackHost("localhost"), true);
  assert.equal(isPrivateOrLoopbackHost("app.localhost"), true);
  assert.equal(isPrivateOrLoopbackHost("127.0.0.1"), true);
  assert.equal(isPrivateOrLoopbackHost("127.1.2.3"), true);
  assert.equal(isPrivateOrLoopbackHost("0.0.0.0"), true);
  assert.equal(isPrivateOrLoopbackHost(ipThisNet), true);
  assert.equal(isPrivateOrLoopbackHost(ipLinkLocal), true);
  assert.equal(isPrivateOrLoopbackHost("::1"), true);
  assert.equal(isPrivateOrLoopbackHost("[::1]"), true);
  assert.equal(isPrivateOrLoopbackHost("::"), true);
  assert.equal(isPrivateOrLoopbackHost("fc00::1"), true);
  assert.equal(isPrivateOrLoopbackHost("fd12:3456::1"), true);
  assert.equal(isPrivateOrLoopbackHost("fe80::1%eth0"), true);
  assert.equal(isPrivateOrLoopbackHost(`::ffff:${ipC}`), true);
  assert.equal(isPrivateOrLoopbackHost(`::ffff:${ipLinkLocal}`), true);
  assert.equal(isPrivateOrLoopbackHost(ipA), true);
  assert.equal(isPrivateOrLoopbackHost(ipB), true);
  assert.equal(isPrivateOrLoopbackHost(ipBMax), true);
  assert.equal(isPrivateOrLoopbackHost(ipBOut), false);
  assert.equal(isPrivateOrLoopbackHost(ipC), true);
  assert.equal(isPrivateOrLoopbackHost("cdn.example.com"), false);

  const sessionOrigin = "http://127.0.0.1:45123";
  assert.deepEqual(
    shouldAllowRequestUrl({ url: "http://127.0.0.1:45123/a.css", sessionOrigin, allowExternal: false }),
    { allow: true, reason: "session" }
  );
  assert.deepEqual(
    shouldAllowRequestUrl({ url: "data:image/png;base64,AAAA", sessionOrigin, allowExternal: false }),
    { allow: true, reason: "inline" }
  );
  assert.deepEqual(
    shouldAllowRequestUrl({ url: "blob:http://127.0.0.1:45123/123", sessionOrigin, allowExternal: false }),
    { allow: true, reason: "inline" }
  );

  for (const privUrl of [
    "http://127.0.0.1:9999/",
    "http://localhost:8080/",
    "http://sub.localhost:3000/api",
    "http://[::1]/",
    `http://${ipThisNet}/`,
    `http://${ipLinkLocal}/`,
    `http://${ipA}/`,
    `http://${ipB}/`,
    `http://${ipC}/`
  ]) {
    assert.deepEqual(
      shouldAllowRequestUrl({ url: privUrl, sessionOrigin, allowExternal: true }),
      { allow: false, reason: "blocked-private" }
    );
  }

  assert.deepEqual(
    shouldAllowRequestUrl({ url: "https://cdn.example.com/lib.js", sessionOrigin, allowExternal: false }),
    { allow: false, reason: "blocked-offline" }
  );
  assert.deepEqual(
    shouldAllowRequestUrl({ url: "wss://ws.example.com/", sessionOrigin, allowExternal: false }),
    { allow: false, reason: "blocked-offline" }
  );
  assert.deepEqual(
    shouldAllowRequestUrl({ url: "https://cdn.example.com/lib.js", sessionOrigin, allowExternal: true }),
    { allow: true, reason: "external-allowed" }
  );
  assert.deepEqual(
    shouldAllowRequestUrl({ url: "wss://ws.example.com/", sessionOrigin, allowExternal: true }),
    { allow: true, reason: "external-allowed" }
  );
});

test("buildOfflineCsp restricts origins to sessionOrigin, self, data, and blob", () => {
  const csp = buildOfflineCsp("http://127.0.0.1:45123");
  assert.equal(csp.includes("http://127.0.0.1:45123"), true);
  assert.equal(csp.includes("'self'"), true);
  assert.equal(csp.includes("data:"), true);
  assert.equal(csp.includes("blob:"), true);
  assert.equal(csp.includes("connect-src"), true);
  assert.equal(csp.includes("*"), false);
});

test("parseImageDimensions parses PNG IHDR and JPEG SOF0/SOF2 and rejects invalid buffers", () => {
  const png = new Uint8Array(24);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  png.set([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 8);
  const pngView = new DataView(png.buffer);
  pngView.setUint32(16, 1280, false);
  pngView.setUint32(20, 720, false);
  assert.deepEqual(parseImageDimensions(png, "image/png"), { width: 1280, height: 720 });

  // Synthetic JPEG: SOI + APP0 (length 10) + SOF0 (640x480)
  const jpg = new Uint8Array([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0,
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x03, 0x01, 0x11, 0x00
  ]);
  assert.deepEqual(parseImageDimensions(jpg, "image/jpeg"), { width: 640, height: 480 });

  // Progressive SOF2 (800x600)
  const jpgSof2 = new Uint8Array([
    0xff, 0xd8,
    0xff, 0xc2, 0x00, 0x0b, 0x08, 0x02, 0x58, 0x03, 0x20, 0x03, 0x01, 0x11, 0x00
  ]);
  assert.deepEqual(parseImageDimensions(jpgSof2, "image/jpg"), { width: 800, height: 600 });

  assert.equal(parseImageDimensions(png.slice(0, 12), "image/png"), null);
  assert.equal(parseImageDimensions(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), "image/jpeg"), null);
  assert.equal(parseImageDimensions(new Uint8Array([1, 2, 3, 4]), "image/png"), null);
  assert.equal(parseImageDimensions(null, "image/png"), null);
});

test("computeFitScale, formatByteSize, formatBreadcrumb, and buildPreviewProps produce expected values", () => {
  assert.equal(computeFitScale({ imgW: 1280, imgH: 720, viewW: 640, viewH: 720 }), 0.5);
  assert.equal(computeFitScale({ imgW: 1280, imgH: 720, viewW: 1000, viewH: 360 }), 0.5);
  assert.equal(computeFitScale({ imgW: 200, imgH: 100, viewW: 800, viewH: 600 }), 1);
  assert.equal(computeFitScale({ imgW: 0, imgH: 100, viewW: 800, viewH: 600 }), 1);

  assert.equal(formatByteSize(0), "0 B");
  assert.equal(formatByteSize(512), "512 B");
  assert.equal(formatByteSize(1536), "1.5 KB");
  assert.equal(formatByteSize(142 * 1024), "142 KB");
  assert.equal(formatByteSize(2.5 * 1024 * 1024), "2.5 MB");

  assert.equal(
    formatBreadcrumb("/home/demo/project", "docs/learning/factory.html"),
    "project › docs › learning › factory.html"
  );
  assert.equal(
    formatBreadcrumb("C:\\Users\\demo\\project\\", "/index.html"),
    "project › index.html"
  );

  assert.deepEqual(
    buildPreviewProps({
      mode: "pane",
      root: "/home/demo/project",
      path: "docs/learning/factory.html",
      on: "remote-a",
      allowExternal: true,
      colorScheme: "dark",
      zoomPercent: 125
    }),
    {
      previewMode: "pane",
      root: "/home/demo/project",
      path: "docs/learning/factory.html",
      on: "remote-a",
      allowExternal: true,
      colorScheme: "dark",
      zoomPercent: 125
    }
  );

  assert.deepEqual(
    buildPreviewProps({
      mode: "pane",
      root: "/home/demo/project",
      path: "README.md",
      mermaidMarkdown: true
    }),
    {
      previewMode: "pane",
      root: "/home/demo/project",
      path: "README.md",
      on: null,
      allowExternal: false,
      colorScheme: "light",
      zoomPercent: 100,
      mermaidMarkdown: true
    }
  );
  assert.equal("mermaidMarkdown" in buildPreviewProps({ path: "README.md", mermaidMarkdown: false }), false);
});

test("isMermaidPath detects mmd and mermaid case-insensitively", () => {
  assert.equal(isMermaidPath("diagram.mmd"), true);
  assert.equal(isMermaidPath("ARCH.MERMAID"), true);
  assert.equal(isMermaidPath("diagram.mmdx"), false);
  assert.equal(isMermaidPath(null), false);
});

test("hasMermaidFence detects top-level CommonMark mermaid fences and rejects nested, indented, and inline forms", () => {
  assert.equal(hasMermaidFence("```mermaid\ngraph LR; A-->B\n```"), true);
  assert.equal(hasMermaidFence("~~~Mermaid\nsequenceDiagram\n~~~"), true);
  assert.equal(hasMermaidFence("```mermaid title=demo\nflowchart TB\n```"), true);
  assert.equal(hasMermaidFence("   ```mermaid\r\ngraph LR\r\n   ```"), true);

  assert.equal(hasMermaidFence("````markdown\n```mermaid\ngraph LR\n```\n````"), false);
  assert.equal(hasMermaidFence("    ```mermaid\n    graph LR\n    ```"), false);
  assert.equal(hasMermaidFence("\t```mermaid\n\t```"), false);
  assert.equal(hasMermaidFence("```mermaid`foo\ngraph LR\n```"), false);
  assert.equal(hasMermaidFence("Use `mermaid` here"), false);
  assert.equal(hasMermaidFence("# Plain Heading\n\nJust text."), false);
  assert.equal(hasMermaidFence(""), false);
  assert.equal(hasMermaidFence(null), false);
});

test("selectFramesToDelete sorts numerically by -f<seq> and keeps newest frames", () => {
  const frames = [
    "s1-f2.png",
    "s1-f10.png",
    "s1-f1.png",
    "s1-f11.png",
    "s1-f3.png",
    "notes.txt"
  ];
  assert.deepEqual(selectFramesToDelete(frames), ["s1-f1.png", "s1-f2.png"]);
  assert.deepEqual(selectFramesToDelete(["s1-f1.png", "s1-f2.png", "s1-f3.png"]), []);
  assert.deepEqual(selectFramesToDelete(frames, 1), ["s1-f1.png", "s1-f2.png", "s1-f3.png", "s1-f10.png"]);
});

test("selectMediaCacheToDelete evicts LRU entries past maxFiles or maxBytes", () => {
  const entries17 = Array.from({ length: 17 }, (_, i) => ({
    name: `media-${i + 1}.png`,
    bytes: 1024,
    lastUsed: i + 1
  }));
  assert.deepEqual(selectMediaCacheToDelete(entries17), ["media-1.png"]);

  const heavy = [
    { name: "a.png", bytes: 30 * 1024 * 1024, lastUsed: 10 },
    { name: "b.png", bytes: 25 * 1024 * 1024, lastUsed: 30 },
    { name: "c.png", bytes: 25 * 1024 * 1024, lastUsed: 20 }
  ];
  assert.deepEqual(selectMediaCacheToDelete(heavy), ["a.png"]);

  const tooBigAll = [
    { name: "old.png", bytes: 40 * 1024 * 1024, lastUsed: 1 },
    { name: "mid.png", bytes: 40 * 1024 * 1024, lastUsed: 2 },
    { name: "new.png", bytes: 40 * 1024 * 1024, lastUsed: 3 }
  ];
  assert.deepEqual(selectMediaCacheToDelete(tooBigAll), ["old.png", "mid.png"]);
});

test("resolveShortcutAction maps focused preview shortcuts and passes through other keys", () => {
  assert.deepEqual(resolveShortcutAction({ key: "c", modifiers: { control: true } }, false), { type: "copy" });
  assert.deepEqual(resolveShortcutAction({ key: "C", modifiers: { platform: true } }, false), { type: "copy" });
  assert.deepEqual(resolveShortcutAction({ key: "r", modifiers: { control: true } }, false), { type: "reload" });
  assert.deepEqual(resolveShortcutAction({ key: "F5", modifiers: {} }, false), { type: "reload" });
  assert.deepEqual(resolveShortcutAction({ key: "=", modifiers: { control: true } }, false), { type: "zoom_in" });
  assert.deepEqual(resolveShortcutAction({ key: "-", modifiers: { control: true } }, false), { type: "zoom_out" });
  assert.deepEqual(resolveShortcutAction({ key: "0", modifiers: { control: true } }, false), { type: "zoom_reset" });
  assert.deepEqual(resolveShortcutAction({ key: "ArrowLeft", modifiers: { alt: true } }, false), { type: "back" });
  assert.deepEqual(resolveShortcutAction({ key: "ArrowRight", modifiers: { alt: true } }, false), { type: "forward" });
  assert.deepEqual(resolveShortcutAction({ key: "left", modifiers: { alt: true } }, false), { type: "back" });
  assert.deepEqual(resolveShortcutAction({ key: "right", modifiers: { alt: true } }, false), { type: "forward" });
  assert.equal(resolveShortcutAction({ key: "Escape", modifiers: {} }, false), null);
  assert.deepEqual(resolveShortcutAction({ key: "Escape", modifiers: {} }, true), { type: "close_overlay" });
  assert.deepEqual(resolveShortcutAction({ key: "escape", modifiers: {} }, true), { type: "close_overlay" });
  assert.equal(resolveShortcutAction({ key: "ArrowDown", modifiers: {} }, true), null);
});

test("createMouseInputQueue preserves FIFO order, coalesces moves, drops stale hover before down, and injects final drag move before up", () => {
  const q = createMouseInputQueue();

  // Stale hover move is popped when left button down arrives.
  q.enqueue({ type: "move", button: "none", buttons: 0, x: 5, y: 5, modifiers: 0 }, true);
  assert.equal(q.length, 1);
  q.enqueue({ type: "down", button: "left", buttons: 1, x: 10, y: 20, clickCount: 1, modifiers: 0 }, true);
  assert.equal(q.length, 1);

  // Rapid drag moves coalesce in place while keeping the exact latest coordinate.
  q.enqueue({ type: "move", button: "left", buttons: 1, x: 15, y: 20, clickCount: 1, modifiers: 0 }, false);
  q.enqueue({ type: "move", button: "left", buttons: 1, x: 22, y: 20, clickCount: 1, modifiers: 0 }, false);
  q.enqueue({ type: "move", button: "left", buttons: 1, x: 30, y: 21, clickCount: 1, modifiers: 0 }, false);
  assert.equal(q.length, 2);

  // Up at a different coordinate updates the trailing drag move to the exact release position.
  q.enqueue({ type: "up", button: "left", buttons: 0, x: 35, y: 22, clickCount: 1, modifiers: 8 }, true);
  assert.equal(q.length, 3);

  const drained1 = [];
  for (let item = q.shift(); item; item = q.shift()) drained1.push(item);
  assert.deepEqual(
    drained1.map((i) => ({ type: i.payload.type, button: i.payload.button, buttons: i.payload.buttons, x: i.payload.x, y: i.payload.y, uc: i.updateCursor })),
    [
      { type: "down", button: "left", buttons: 1, x: 10, y: 20, uc: true },
      { type: "move", button: "left", buttons: 1, x: 35, y: 22, uc: false },
      { type: "up", button: "left", buttons: 0, x: 35, y: 22, uc: true }
    ]
  );

  // Separate down..up sequence where up differs after last drag move was already shifted -> injects synthetic move.
  q.enqueue({ type: "down", button: "left", buttons: 1, x: 50, y: 10, clickCount: 1, modifiers: 0 }, true);
  assert.equal(q.shift().payload.type, "down");
  q.enqueue({ type: "move", button: "left", buttons: 1, x: 60, y: 10, clickCount: 1, modifiers: 0 }, false);
  assert.equal(q.shift().payload.x, 60);
  q.enqueue({ type: "up", button: "left", buttons: 0, x: 64, y: 11, clickCount: 1, modifiers: 0 }, true);
  const drained2 = [q.shift(), q.shift()];
  assert.equal(drained2[0].payload.type, "move");
  assert.equal(drained2[0].payload.button, "left");
  assert.equal(drained2[0].payload.buttons, 1);
  assert.equal(drained2[0].payload.x, 64);
  assert.equal(drained2[0].payload.y, 11);
  assert.equal(drained2[0].payload.queryCursor, false);
  assert.equal(drained2[1].payload.type, "up");
  assert.equal(q.shift(), null);

  // When up matches the last sent drag move coordinate, do not emit a duplicate move.
  q.enqueue({ type: "down", button: "left", buttons: 1, x: 80, y: 10, clickCount: 1, modifiers: 0 }, true);
  q.shift();
  q.enqueue({ type: "up", button: "left", buttons: 0, x: 80, y: 10, clickCount: 1, modifiers: 0 }, true);
  assert.equal(q.length, 1);
  assert.equal(q.shift().payload.type, "up");

  // Hover moves coalesce independently and updateCursor ORs cleanly.
  q.enqueue({ type: "move", button: "none", buttons: 0, x: 1, y: 2, modifiers: 0 }, true);
  q.enqueue({ type: "move", button: "none", buttons: 0, x: 3, y: 4, modifiers: 0 }, false);
  assert.equal(q.length, 1);
  const hover = q.shift();
  assert.equal(hover.payload.x, 3);
  assert.equal(hover.payload.y, 4);
  assert.equal(hover.updateCursor, true);

  // Separate down..up sequences never cross-coalesce.
  q.enqueue({ type: "down", button: "left", buttons: 1, x: 1, y: 1, clickCount: 1, modifiers: 0 }, true);
  q.enqueue({ type: "up", button: "left", buttons: 0, x: 1, y: 1, clickCount: 1, modifiers: 0 }, true);
  q.enqueue({ type: "down", button: "left", buttons: 1, x: 2, y: 2, clickCount: 1, modifiers: 0 }, true);
  q.enqueue({ type: "up", button: "left", buttons: 0, x: 2, y: 2, clickCount: 1, modifiers: 0 }, true);
  assert.equal(q.length, 4);
  q.clear();
  assert.equal(q.length, 0);
});

test("updateFrameLayerStack pins an aged anchor, deduplicates paths, caps recent layers, and respects maxAnchorLag", () => {
  let state = updateFrameLayerStack(null, "f1.png", 1000);
  assert.equal(state.anchor, null);
  assert.deepEqual(state.layers, ["f1.png"]);

  // Second frame pins f1 as anchor even before anchorAgeMs elapses.
  state = updateFrameLayerStack(state, "f2.jpg", 1020);
  assert.equal(state.anchor, "f1.png");
  assert.deepEqual(state.layers, ["f1.png", "f2.jpg"]);

  // Duplicate tail path is a no-op.
  const same = updateFrameLayerStack(state, "f2.jpg", 1030);
  assert.strictEqual(same, state);

  // Burst of frames inside anchorAgeMs keeps f1 pinned as anchor so undecoded bursts never flash.
  state = updateFrameLayerStack(state, "f3.jpg", 1040);
  state = updateFrameLayerStack(state, "f4.jpg", 1060);
  state = updateFrameLayerStack(state, "f5.jpg", 1080);
  state = updateFrameLayerStack(state, "f6.jpg", 1100);
  state = updateFrameLayerStack(state, "f7.jpg", 1110);
  assert.equal(state.anchor, "f1.png");
  assert.equal(state.recent.length, 6);
  assert.deepEqual(state.layers, ["f1.png", "f2.jpg", "f3.jpg", "f4.jpg", "f5.jpg", "f6.jpg", "f7.jpg"]);

  // Once newer frames age past anchorAgeMs (120ms), anchor promotes to newest aged entry (f5 at 1080 -> age 120ms).
  state = updateFrameLayerStack(state, "f8.png", 1200);
  assert.equal(state.anchor, "f5.jpg");
  assert.equal(state.layers[0], "f5.jpg");
  assert.equal(state.layers[state.layers.length - 1], "f8.png");

  // maxAnchorLag advances anchor so it never lags past the daemon's disk ring.
  let lagState = updateFrameLayerStack(null, "a1.png", 0, { maxRecent: 4, anchorAgeMs: 10000, maxAnchorLag: 5 });
  for (let i = 2; i <= 8; i++) {
    lagState = updateFrameLayerStack(lagState, `a${i}.jpg`, i * 10, { maxRecent: 4, anchorAgeMs: 10000, maxAnchorLag: 5 });
  }
  assert.notEqual(lagState.anchor, "a1.png");
  assert.equal(lagState.layers[0], lagState.anchor);
  assert.ok(lagState.seq - lagState.anchorSeq <= 5);
});

test("isDaemonStaleOrUnreachableError distinguishes stale/dead daemon errors from HTTP and abort errors", () => {
  assert.equal(isDaemonStaleOrUnreachableError(null), false);
  assert.equal(isDaemonStaleOrUnreachableError(undefined), false);

  const abortErr = new Error("The operation was aborted");
  abortErr.name = "AbortError";
  assert.equal(isDaemonStaleOrUnreachableError(abortErr), false);

  const authErr = new Error("Unauthorized");
  authErr.status = 401;
  assert.equal(isDaemonStaleOrUnreachableError(authErr), true);

  const notFound = new Error("Not found");
  notFound.status = 404;
  assert.equal(isDaemonStaleOrUnreachableError(notFound), false);

  const badReq = new Error("Bad request");
  badReq.status = 400;
  assert.equal(isDaemonStaleOrUnreachableError(badReq), false);

  const mermaidErr = new Error("Offline");
  mermaidErr.status = 503;
  mermaidErr.code = "MERMAID_UNAVAILABLE";
  assert.equal(isDaemonStaleOrUnreachableError(mermaidErr), false);

  const serverErr = new Error("Internal error");
  serverErr.status = 500;
  assert.equal(isDaemonStaleOrUnreachableError(serverErr), false);

  assert.equal(
    isDaemonStaleOrUnreachableError(
      new Error("fetching http://127.0.0.1:58423/session/open failed: error sending request for url (http://127.0.0.1:58423/session/open)")
    ),
    true
  );
  assert.equal(isDaemonStaleOrUnreachableError(new TypeError("fetch failed")), true);
  assert.equal(isDaemonStaleOrUnreachableError(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })), true);
});

test("tokenizeEditorSpec handles Windows backslash paths with spaces and POSIX quoting", () => {
  assert.deepEqual(tokenizeEditorSpec("   ", { isWindows: false }), null);
  assert.deepEqual(
    tokenizeEditorSpec('"C:\\Program Files\\Neovim\\bin\\nvim.exe" --clean -u "C:\\Users\\demo\\init.lua"', { isWindows: true }),
    {
      command: "C:\\Program Files\\Neovim\\bin\\nvim.exe",
      args: ["--clean", "-u", "C:\\Users\\demo\\init.lua"]
    }
  );
  assert.deepEqual(
    tokenizeEditorSpec("C:\\Users\\demo\\bin\\nvim.exe +10", { isWindows: true }),
    { command: "C:\\Users\\demo\\bin\\nvim.exe", args: ["+10"] }
  );
  assert.deepEqual(
    tokenizeEditorSpec('"/opt/homebrew/bin/nvim" -u \'NONE\' --no\\ plugin', { isWindows: false }),
    { command: "/opt/homebrew/bin/nvim", args: ["-u", "NONE", "--no plugin"] }
  );
});

test("isGuiEditorCommand rejects GUI editors and allows TUI editors including emacs -nw", () => {
  for (const gui of [
    "code",
    "code.exe",
    "C:\\Users\\demo\\AppData\\Local\\Programs\\cursor\\Cursor.exe",
    "subl",
    "notepad.exe",
    "notepad++",
    "gvim",
    "mvim",
    "neovide",
    "nvim-qt",
    "open",
    "xdg-open",
    "rundll32",
    "zed",
    "emacs"
  ]) {
    assert.equal(isGuiEditorCommand(gui, []), true, `expected GUI: ${gui}`);
  }
  assert.equal(isGuiEditorCommand("code", ["--wait"]), true);
  assert.equal(isGuiEditorCommand("emacs", ["-nw"]), false);
  assert.equal(isGuiEditorCommand("emacsclient", ["-t"]), false);
  assert.equal(isGuiEditorCommand("emacsclient", ["--tty"]), false);
  for (const tui of ["nvim", "hx", "helix", "micro", "edit", "edit.exe", "vim", "nano", "vi", "kak"]) {
    assert.equal(isGuiEditorCommand(tui, []), false, `expected TUI: ${tui}`);
  }
});

test("parsePosixEditorProbeOutput passes -n only to auto-detected vim", () => {
  const posixVimParsed = parsePosixEditorProbeOutput([
    "OS=Linux",
    "VISUAL=",
    "EDITOR=",
    "FOUND=nvim\t/usr/bin/nvim",
    "FOUND=vim\t/usr/bin/vim",
    "FOUND=nano\t/usr/bin/nano",
    "FOUND=vi\t/usr/bin/vi"
  ].join("\n"));
  assert.deepEqual(
    posixVimParsed.editors.map((e) => [e.id, e.command, e.args, e.source]),
    [
      ["nvim", "/usr/bin/nvim", [], "detected"],
      ["vim", "/usr/bin/vim", ["-n"], "detected"],
      ["nano", "/usr/bin/nano", [], "detected"],
      ["vi", "/usr/bin/vi", [], "detected"]
    ]
  );
});

test("parsePosixEditorProbeOutput detects macOS/Linux priority, filters GUI VISUAL/EDITOR, and handles emacs -nw", () => {
  const macOut = [
    "OS=Darwin",
    "VISUAL=code --wait",
    "EDITOR=vim -u NONE",
    "FOUND=nvim\t/opt/homebrew/bin/nvim",
    "FOUND=vim\t/usr/bin/vim",
    "FOUND=nano\t/usr/bin/nano",
    "FOUND=vi\t/usr/bin/vi",
    "FOUND=emacs\t/usr/bin/emacs",
    "FOUND=hx\t/opt/homebrew/bin/hx",
    "FOUND=helix\t/usr/local/bin/helix"
  ].join("\n");
  const parsed = parsePosixEditorProbeOutput(macOut);
  assert.equal(parsed.hostOs, "macos");
  // GUI VISUAL=code skipped; EDITOR=vim resolved to FOUND path & promoted first without duplication; bare emacs excluded; helix deduped with hx.
  assert.deepEqual(
    parsed.editors.map((e) => [e.id, e.command, e.args, e.source]),
    [
      ["vim", "/usr/bin/vim", ["-u", "NONE"], "env"],
      ["nvim", "/opt/homebrew/bin/nvim", [], "detected"],
      ["hx", "/opt/homebrew/bin/hx", [], "detected"],
      ["nano", "/usr/bin/nano", [], "detected"],
      ["vi", "/usr/bin/vi", [], "detected"]
    ]
  );

  const linuxEmacs = [
    "OS=Linux",
    "VISUAL=emacs -nw",
    "EDITOR=",
    "FOUND=emacs\t/usr/bin/emacs",
    "FOUND=nano\t/usr/bin/nano"
  ].join("\n");
  const emacsParsed = parsePosixEditorProbeOutput(linuxEmacs);
  assert.equal(emacsParsed.hostOs, "linux");
  assert.deepEqual(
    emacsParsed.editors.map((e) => [e.id, e.command, e.args, e.source]),
    [
      ["env:emacs", "/usr/bin/emacs", ["-nw"], "env"],
      ["nano", "/usr/bin/nano", [], "detected"]
    ]
  );

  const customEnv = [
    "OS=Linux",
    "VISUAL=/usr/local/bin/kak",
    "EDITOR=",
    "FOUND=vi\t/usr/bin/vi"
  ].join("\n");
  const customParsed = parsePosixEditorProbeOutput(customEnv);
  assert.equal(customParsed.editors[0].id, "env:kak");
  assert.equal(customParsed.editors[0].command, "/usr/local/bin/kak");
  assert.equal(customParsed.editors[0].label, "kak");
});

test("parseWindowsEditorProbeOutput orders Windows TUI editors, wraps Git usr/bin with env UTF-8, and ignores GUI EDITOR", () => {
  const envExe = "C:\\Program Files\\Git\\usr\\bin\\env.exe";
  const winJson = JSON.stringify({
    os: "Windows",
    visual: "notepad.exe",
    editor: "C:\\Program Files\\Git\\usr\\bin\\nano.exe",
    found: [
      { id: "edit", path: "C:\\WINDOWS\\system32\\edit.exe" },
      { id: "vim", path: "C:\\Program Files\\Git\\usr\\bin\\vim.exe", envPath: envExe },
      { id: "nano", path: "C:\\Program Files\\Git\\usr\\bin\\nano.exe", envPath: envExe }
    ]
  });
  const parsed = parseWindowsEditorProbeOutput(winJson);
  assert.equal(parsed.hostOs, "windows");
  assert.deepEqual(
    parsed.editors.map((e) => [e.id, e.label, e.command, e.args, e.source]),
    [
      ["nano", "Nano", envExe, ["LANG=C.UTF-8", "LC_ALL=C.UTF-8", "C:\\Program Files\\Git\\usr\\bin\\nano.exe"], "env"],
      ["edit", "Microsoft Edit", "C:\\WINDOWS\\system32\\edit.exe", [], "detected"],
      ["vim", "Vim", envExe, ["LANG=C.UTF-8", "LC_ALL=C.UTF-8", "C:\\Program Files\\Git\\usr\\bin\\vim.exe", "-n"], "detected"]
    ]
  );
  assert.equal(selectPreferredEditor(parsed.editors, "vim")?.id, "vim");
  assert.equal(selectPreferredEditor(parsed.editors, "missing")?.id, "nano");
  assert.equal(selectPreferredEditor([], "vim"), null);
});

test("discoverHostEditors handles local Windows, WSL, remote POSIX, missing sh, and Git Bash exit 86", async () => {
  assert.match(POSIX_EDITOR_PROBE_SCRIPT, /exit 86/);
  assert.match(WINDOWS_EDITOR_PROBE_SCRIPT, /UTF8Encoding/);

  // 1. Local Windows (non-WSL) calls PowerShell directly.
  const localWinCalls = [];
  const localWinRes = await discoverHostEditors({
    on: null,
    platform: "windows",
    wsl: false,
    execFn: async (cmd, args, opts) => {
      localWinCalls.push({ cmd, args, opts });
      return {
        code: 0,
        stdout: JSON.stringify({
          os: "Windows",
          visual: "",
          editor: "",
          found: [{ id: "edit", path: "C:\\WINDOWS\\system32\\edit.exe" }]
        }),
        stderr: ""
      };
    }
  });
  assert.equal(localWinCalls.length, 1);
  assert.equal(localWinCalls[0].cmd, "powershell");
  assert.equal(localWinCalls[0].opts.timeout, 10000);
  assert.equal(localWinRes.hostOs, "windows");
  assert.equal(localWinRes.editors[0].id, "edit");

  // 2. Local WSL calls sh (not PowerShell).
  const wslCalls = [];
  const wslRes = await discoverHostEditors({
    on: null,
    platform: "windows",
    wsl: true,
    execFn: async (cmd) => {
      wslCalls.push(cmd);
      return { code: 0, stdout: "OS=Linux\nVISUAL=\nEDITOR=\nFOUND=nvim\t/usr/bin/nvim\n", stderr: "" };
    }
  });
  assert.deepEqual(wslCalls, ["sh"]);
  assert.equal(wslRes.hostOs, "linux");

  // 3. Remote Windows without sh falls back to PowerShell.
  const missingShCalls = [];
  const missingShRes = await discoverHostEditors({
    on: "remote-win",
    platform: "linux",
    execFn: async (cmd, _args, opts) => {
      missingShCalls.push({ cmd, on: opts.on });
      if (cmd === "sh") throw new Error("cannot start sh: program not found");
      return {
        code: 0,
        stdout: JSON.stringify({ os: "Windows", found: [{ id: "nano", path: "C:\\Program Files\\Git\\usr\\bin\\nano.exe" }] }),
        stderr: ""
      };
    }
  });
  assert.deepEqual(missingShCalls, [
    { cmd: "sh", on: "remote-win" },
    { cmd: "powershell", on: "remote-win" }
  ]);
  assert.equal(missingShRes.hostOs, "windows");

  // 4. Remote Windows with Git Bash sh returning exit 86 falls back to PowerShell.
  const gitBashCalls = [];
  const gitBashRes = await discoverHostEditors({
    on: "remote-win",
    platform: "macos",
    execFn: async (cmd) => {
      gitBashCalls.push(cmd);
      if (cmd === "sh") return { code: 86, stdout: "", stderr: "" };
      return {
        code: 0,
        stdout: JSON.stringify({ os: "Windows", found: [{ id: "vim", path: "C:\\Program Files\\Git\\usr\\bin\\vim.exe" }] }),
        stderr: ""
      };
    }
  });
  assert.deepEqual(gitBashCalls, ["sh", "powershell"]);
  assert.equal(gitBashRes.editors[0].id, "vim");

  // 5. Non-zero non-86 sh error rejects cleanly.
  await assert.rejects(
    () => discoverHostEditors({
      on: "remote-a",
      execFn: async () => ({ code: 2, stdout: "", stderr: "probe denied" })
    }),
    /probe denied/
  );
});

test("normalizeHostFilePath, dirnameForHostPath, and buildHcEditorRunArgs handle Windows, UNC, and POSIX paths", () => {
  assert.equal(normalizeHostFilePath("C:/Users/demo/My Project (2026)//note's.md"), "C:\\Users\\demo\\My Project (2026)\\note's.md");
  assert.equal(dirnameForHostPath("C:\\Users\\demo\\My Project (2026)\\note's.md"), "C:\\Users\\demo\\My Project (2026)");
  assert.equal(dirnameForHostPath("C:\\README.md"), "C:\\");
  assert.equal(normalizeHostFilePath("\\\\srv\\share\\\\dir\\a.txt"), "\\\\srv\\share\\dir\\a.txt");
  assert.equal(dirnameForHostPath("\\\\srv\\share\\file.txt"), "\\\\srv\\share");
  assert.equal(normalizeHostFilePath("/home/demo//docs/a\\b.md"), "/home/demo/docs/a\\b.md");
  assert.equal(dirnameForHostPath("/home/demo/docs/a.md"), "/home/demo/docs");
  assert.equal(dirnameForHostPath("/README.md"), "/");
  assert.equal(dirnameForHostPath("README.md", "/home/demo"), "/home/demo");
  assert.equal(normalizeHostFilePath("bad\0path"), "");
  assert.equal(normalizeHostFilePath("bad\npath"), "");

  assert.deepEqual(
    buildHcEditorRunArgs({
      on: "remote-a",
      cwd: "/home/demo/project",
      editor: { command: "/usr/bin/vim", args: ["-u", "NONE"] },
      filePath: "/home/demo/project/notes.md"
    }),
    [
      "run", "--json", "--no-parent", "--rm", "--bg",
      "--on", "remote-a",
      "--cwd", "/home/demo/project",
      "--",
      "/usr/bin/vim", "-u", "NONE", "/home/demo/project/notes.md"
    ]
  );

  assert.deepEqual(
    buildHcEditorRunArgs({
      on: null,
      cwd: "C:\\",
      editor: { command: "C:\\Program Files\\Git\\usr\\bin\\nano.exe", args: [] },
      filePath: "C:\\README.md"
    }),
    [
      "run", "--json", "--no-parent", "--rm", "--bg",
      "--cwd", "C:\\",
      "--",
      "C:\\Program Files\\Git\\usr\\bin\\nano.exe", "C:\\README.md"
    ]
  );

  assert.throws(() => buildHcEditorRunArgs({ editor: null, filePath: "/tmp/a" }));
  assert.throws(() => buildHcEditorRunArgs({ editor: { command: "vi" }, filePath: "bad\0file" }));
});

test("isEditableFileView, isEditorTempFileName, and isSwapOrTempWatchPath filter non-editable views and editor swap files", () => {
  assert.equal(isEditableFileView({ file: null }), false);
  assert.equal(isEditableFileView({ file: "pic.png", isImage: true }), false);
  assert.equal(isEditableFileView({ file: "bin.dat", isBinaryFile: true }), false);
  assert.equal(isEditableFileView({ file: "gone.txt", fileError: "This file is no longer available" }), false);

  assert.equal(isEditableFileView({ file: "README.md" }), true);
  assert.equal(isEditableFileView({ file: "huge.log", fileError: "Cannot preview this file (binary, too large, or unreadable)" }), true);
  assert.equal(isEditableFileView({ file: null, linkedMarkdownReturn: { file: "index.html" } }), true);

  assert.equal(isEditorTempFileName(".README.md.swp"), true);
  assert.equal(isEditorTempFileName("notes.swo"), true);
  assert.equal(isEditorTempFileName("notes.swn"), true);
  assert.equal(isEditorTempFileName("notes.md.un~"), true);
  assert.equal(isEditorTempFileName("notes.md~"), true);
  assert.equal(isEditorTempFileName(".#notes.md"), true);
  assert.equal(isEditorTempFileName("#notes.md#"), true);
  assert.equal(isEditorTempFileName("README.md"), false);
  assert.equal(isEditorTempFileName("swap.js"), false);
  assert.equal(isEditorTempFileName("foo.tmp"), false);
  assert.equal(isEditorTempFileName(".tmp"), false);
  assert.equal(isEditorTempFileName(""), false);
  assert.equal(isEditorTempFileName(null), false);

  assert.equal(isSwapOrTempWatchPath("/home/demo/.notes.md.swp"), true);
  assert.equal(isSwapOrTempWatchPath("C:\\Users\\demo\\a.swo"), true);
  assert.equal(isSwapOrTempWatchPath("/home/demo/notes.md~"), true);
  assert.equal(isSwapOrTempWatchPath("/home/demo/.#notes.md"), true);
  assert.equal(isSwapOrTempWatchPath("/home/demo/#notes.md#"), true);
  assert.equal(isSwapOrTempWatchPath("C:\\Users\\demo\\file.tmp"), true);
  assert.equal(isSwapOrTempWatchPath("/home/demo/notes.md"), false);
  assert.equal(isSwapOrTempWatchPath("C:\\Users\\demo\\swap.js"), false);
});
