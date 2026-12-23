import test from "node:test";
import assert from "node:assert/strict";
import {
  isMarkdownPath,
  isHtmlPath,
  isSvgPath,
  isRasterImagePath,
  classifyPreviewKind,
  HTML_ZOOM_STEPS,
  IMAGE_ZOOM_STEPS,
  stepZoom,
  clampZoom,
  isNarrowToolbar,
  mapPointerToCss,
  clampPanOffset,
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
  resolveShortcutAction,
  boundFileText,
  classifyLink,
  probeFolderTarget,
  checkFileTransferInstalled,
  shouldRecheckFileTransferPresence,
  buildTransferLaunchPayload,
  findActiveSpaceTransferTab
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
