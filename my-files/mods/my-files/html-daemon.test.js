import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { execFile } from "node:child_process";

import {
  findBrowserBinary,
  buildBrowserArgs,
  killProcessTree,
  CdpConnection,
  BrowserController,
  PageSession
} from "./cdp-client.mjs";
import {
  buildRemoteReadScript,
  buildRemoteStatScript,
  isInsideRoot,
  resolveJailRoot,
  wrapSvgDocument,
  SessionAssetServer,
  fetchMediaToDisk
} from "./asset-store.mjs";

import {
  DAEMON_VERSION,
  startPreviewDaemon,
  ensurePreviewDaemon
} from "./html-preview-daemon.mjs";
import { createHtmlPreviewClient } from "./html-client.js";
import {
  MERMAID_VERSION,
  MERMAID_SHA256,
  MERMAID_URLS,
  resolveMermaidBundlePath,
  createMermaidBundleLoader
} from "./mermaid-bundle.mjs";

const WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeWsServerTextFrame(text) {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  if (payload.length < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([header, payload]);
}

function createMockWsServer(onMessage, onUpgradeExtras) {
  const sockets = new Set();
  const server = http.createServer();

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash("sha1")
      .update(key + WS_MAGIC)
      .digest("base64");

    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "\r\n"
      ].join("\r\n")
    );

    sockets.add(socket);
    let buf = Buffer.alloc(0);

    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + len) return;

        const maskKey = masked ? buf.subarray(offset, offset + 4) : null;
        offset += maskLen;
        const payload = Buffer.from(buf.subarray(offset, offset + len));
        buf = buf.subarray(offset + len);

        if (masked && maskKey) {
          for (let i = 0; i < payload.length; i++) {
            payload[i] ^= maskKey[i & 3];
          }
        }

        if (opcode === 0x8) {
          socket.end(Buffer.from([0x88, 0x00]));
          return;
        }
        if (opcode === 0x9) {
          socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
          continue;
        }
        if (opcode === 0xA) {
          onUpgradeExtras?.onPong?.(payload);
          continue;
        }
        if (opcode === 0x1) {
          const msg = JSON.parse(payload.toString("utf8"));
          onMessage(msg, (out) => {
            socket.write(encodeWsServerTextFrame(JSON.stringify(out)));
          }, socket);
        }
      }
    });

    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => sockets.delete(socket));
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        wsUrl: `ws://127.0.0.1:${addr.port}/devtools/browser/test`,
        close: () =>
          new Promise((res) => {
            for (const s of sockets) s.destroy();
            server.close(() => res());
          })
      });
    });
  });
}

describe("findBrowserBinary", () => {
  it("honors HERDR_HTML_BROWSER override first when it exists", () => {
    const customPath = "/custom/bin/my-browser";
    const found = findBrowserBinary(
      { HERDR_HTML_BROWSER: customPath, PATH: "/usr/bin" },
      "linux",
      (p) => p === customPath || p === "/usr/bin/google-chrome"
    );
    assert.equal(found, customPath);
  });

  it("falls back to platform candidates when override is missing or does not exist", () => {
    const winFound = findBrowserBinary(
      {
        HERDR_HTML_BROWSER: "C:\\missing\\browser.exe",
        "ProgramFiles(x86)": "C:\\Program Files (x86)",
        ProgramFiles: "C:\\Program Files"
      },
      "win32",
      (p) => p === "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
    );
    assert.equal(winFound, "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe");

    const macFound = findBrowserBinary(
      {},
      "darwin",
      (p) => p === "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    );
    assert.equal(macFound, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");

    const linuxFound = findBrowserBinary(
      { PATH: "/opt/bin:/usr/bin" },
      "linux",
      (p) => p === "/opt/bin/chromium"
    );
    assert.equal(linuxFound, "/opt/bin/chromium");
  });

  it("returns null when no browser binary exists", () => {
    const found = findBrowserBinary({ PATH: "/usr/bin" }, "linux", () => false);
    assert.equal(found, null);
  });
});

describe("buildBrowserArgs", () => {
  it("includes required headless, sRGB, remote debugging port, and user-data-dir flags", () => {
    const tempDir = path.join(os.tmpdir(), "herdr-cdp-args-test");
    const args = buildBrowserArgs({ userDataDir: tempDir, platform: "linux", env: {} });
    assert.ok(args.includes("--headless=new"));
    assert.ok(args.includes("--remote-debugging-port=0"));
    assert.ok(args.includes("--force-color-profile=srgb"));
    assert.ok(args.includes("--hide-scrollbars"));
    assert.ok(args.includes("--no-first-run"));
    assert.ok(args.includes("--no-default-browser-check"));
    assert.ok(args.includes("--disable-background-timer-throttling"));
    assert.ok(args.includes("--disable-renderer-backgrounding"));
    assert.ok(args.includes("--disable-gpu-sandbox"));
    assert.equal(args.includes("--no-sandbox"), false);
    assert.ok(args.includes(`--user-data-dir=${tempDir}`));

    const ciArgs = buildBrowserArgs({ userDataDir: tempDir, platform: "linux", env: { CI: "true" } });
    assert.ok(ciArgs.includes("--no-sandbox"));
  });
});

describe("killProcessTree", () => {
  it("uses taskkill /PID <pid> /T /F on Windows", () => {
    const calls = [];
    killProcessTree(
      { pid: 4242, kill: () => { throw new Error("should not call proc.kill"); } },
      "win32",
      (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        return { unref() {}, on() {} };
      }
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, "taskkill");
    assert.deepEqual(calls[0].args, ["/PID", "4242", "/T", "/F"]);
    assert.equal(calls[0].opts.windowsHide, true);
  });

  it("sends SIGTERM on POSIX", () => {
    const signals = [];
    killProcessTree(
      { pid: 5151, kill: (sig) => signals.push(sig) },
      "linux"
    );
    assert.deepEqual(signals, ["SIGTERM"]);
  });
});

describe("CdpConnection", () => {
  for (const mode of ["native", "node-net-fallback"]) {
    it(`sends commands and correlates responses and events (${mode})`, async (t) => {
      if (mode === "native" && typeof globalThis.WebSocket !== "function") {
        t.skip("globalThis.WebSocket unavailable in this Node version");
        return;
      }

      const server = await createMockWsServer((msg, send) => {
        if (msg.method === "Test.echo") {
          send({
            method: "Test.event",
            sessionId: msg.sessionId,
            params: { echoed: msg.params.value }
          });
          send({
            id: msg.id,
            sessionId: msg.sessionId,
            result: { ok: true, value: msg.params.value }
          });
        } else if (msg.method === "Test.fail") {
          send({
            id: msg.id,
            error: { code: -32000, message: "boom" }
          });
        }
      });

      const conn = new CdpConnection(
        mode === "node-net-fallback" ? { WebSocketImpl: null } : {}
      );
      try {
        await conn.connect(server.wsUrl);
        const events = [];
        conn.on("Test.event", (params, sessionId) => {
          events.push({ params, sessionId });
        });

        const res = await conn.send("Test.echo", { value: "hello" }, "sess-1");
        assert.deepEqual(res, { ok: true, value: "hello" });
        assert.deepEqual(events, [{ params: { echoed: "hello" }, sessionId: "sess-1" }]);

        await assert.rejects(
          () => conn.send("Test.fail"),
          /boom/
        );
      } finally {
        await conn.close();
        await server.close();
      }
    });
  }

  it("handles 16-bit payloads and responds to server ping (node-net-fallback)", async () => {
    let resolvePong;
    const pongPromise = new Promise((resolve) => {
      resolvePong = resolve;
    });
    const largeValue = "x".repeat(2048);
    const server = await createMockWsServer(
      (msg, send, socket) => {
        if (msg.method === "Test.big") {
          socket.write(Buffer.from([0x89, 0x04, 0x70, 0x69, 0x6e, 0x67]));
          send({ id: msg.id, result: { value: msg.params.value } });
        }
      },
      { onPong: (payload) => resolvePong(payload.toString("utf8")) }
    );

    const conn = new CdpConnection({ WebSocketImpl: null });
    try {
      await conn.connect(server.wsUrl);
      const res = await conn.send("Test.big", { value: largeValue });
      assert.equal(res.value, largeValue);
      const pongText = await pongPromise;
      assert.equal(pongText, "ping");
    } finally {
      await conn.close();
      await server.close();
    }
  });

  it("handles 64-bit payload length (127), fragmented text frames, and server close (0x8) (node-net-fallback)", async () => {
    const server = await createMockWsServer((msg, send, socket) => {
      if (msg.method === "Test.ext64") {
        const payload = Buffer.from(
          JSON.stringify({ id: msg.id, result: { value: "big64-" + "a".repeat(120) } }),
          "utf8"
        );
        const header = Buffer.alloc(10);
        header[0] = 0x81;
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(payload.length), 2);
        const combined = Buffer.concat([header, payload]);
        // Deliver split across small chunks to exercise ByteQueue.
        socket.write(combined.subarray(0, 5));
        setImmediate(() => {
          socket.write(combined.subarray(5, 30));
          setImmediate(() => {
            socket.write(combined.subarray(30));
          });
        });
      } else if (msg.method === "Test.frag") {
        const full = Buffer.from(
          JSON.stringify({ id: msg.id, result: { value: "fragmented-ok" } }),
          "utf8"
        );
        const mid = Math.floor(full.length / 2);
        const p1 = full.subarray(0, mid);
        const p2 = full.subarray(mid);
        // fin=0 text frame (0x01), then fin=1 continuation frame (0x80)
        socket.write(Buffer.concat([Buffer.from([0x01, p1.length]), p1]));
        socket.write(Buffer.concat([Buffer.from([0x80, p2.length]), p2]));
      } else if (msg.method === "Test.closeMe") {
        socket.write(Buffer.from([0x88, 0x00]));
      }
    });

    const conn = new CdpConnection({ WebSocketImpl: null });
    try {
      await conn.connect(server.wsUrl);
      const ext64 = await conn.send("Test.ext64");
      assert.equal(ext64.value, "big64-" + "a".repeat(120));

      const frag = await conn.send("Test.frag");
      assert.equal(frag.value, "fragmented-ok");

      await assert.rejects(() => conn.send("Test.closeMe"), /closed/i);
    } finally {
      await conn.close();
      await server.close();
    }
  });

  it("times out stalled WebSocket handshake cleanly via connectTimeoutMs (node-net-fallback)", async () => {
    const netMod = await import("node:net");
    const stalledSockets = new Set();
    const rawServer = netMod.default.createServer((sock) => {
      stalledSockets.add(sock);
      sock.on("close", () => stalledSockets.delete(sock));
      sock.on("error", () => {});
    });
    await new Promise((resolve) => rawServer.listen(0, "127.0.0.1", resolve));
    const { port } = rawServer.address();

    const conn = new CdpConnection({ WebSocketImpl: null, connectTimeoutMs: 60 });
    try {
      await assert.rejects(
        () => conn.connect(`ws://127.0.0.1:${port}/devtools/browser/hang`),
        /timed out/i
      );
    } finally {
      await conn.close();
      for (const s of stalledSockets) s.destroy();
      await new Promise((resolve) => rawServer.close(resolve));
    }
  });
});

describe("PageSession request policy & link interception", () => {
  function makeMockCdp() {
    const calls = [];
    return {
      calls,
      async send(method, params, sessionId) {
        calls.push({ method, params, sessionId });
        return {};
      },
      on() {
        return () => {};
      }
    };
  }

  function makePrivateIpv4Url(a, b, c, d, port = "") {
    const host = [a, b, c, d].join(".");
    return `http://${host}${port ? `:${port}` : ""}/`;
  }

  it("blocks loopback and RFC 1918 URLs even when allowExternal is true", async () => {
    const cdp = makeMockCdp();
    const session = new PageSession({
      cdp,
      cdpSessionId: "cdp-1",
      appSessionId: "s1",
      targetId: "t1",
      browserContextId: "bc1",
      sessionOrigin: "http://127.0.0.1:45678",
      allowExternal: true
    });

    const blockedUrls = [
      "http://127.0.0.1:9999/",
      "http://localhost:8080/",
      "http://[::1]/",
      makePrivateIpv4Url(10, 0, 0, 5),
      makePrivateIpv4Url(172, 16, 4, 2, 3000),
      makePrivateIpv4Url(192, 168, 1, 20, 8080)
    ];

    for (let i = 0; i < blockedUrls.length; i++) {
      await session.handleFetchPaused({
        requestId: `req-${i}`,
        request: { url: blockedUrls[i] },
        resourceType: "XHR"
      });
    }

    const fails = cdp.calls.filter((c) => c.method === "Fetch.failRequest");
    assert.equal(fails.length, blockedUrls.length);
    for (const fail of fails) {
      assert.equal(fail.params.errorReason, "BlockedByClient");
    }

    const summary = session.getBlockedSummary();
    assert.equal(summary.count, blockedUrls.length);
    assert.equal(summary.origins.length, blockedUrls.length);

    // Same-origin requests still pass.
    await session.handleFetchPaused({
      requestId: "req-same",
      request: { url: "http://127.0.0.1:45678/assets/app.js" },
      resourceType: "Script"
    });
    assert.equal(
      cdp.calls.some(
        (c) => c.method === "Fetch.continueRequest" && c.params.requestId === "req-same"
      ),
      true
    );
  });

  it("blocks external https and wss requests when allowExternal is false and records count/origin", async () => {
    const cdp = makeMockCdp();
    const session = new PageSession({
      cdp,
      cdpSessionId: "cdp-2",
      appSessionId: "s2",
      targetId: "t2",
      browserContextId: "bc2",
      sessionOrigin: "http://127.0.0.1:45678",
      allowExternal: false
    });

    await session.handleFetchPaused({
      requestId: "ext-1",
      request: { url: "https://cdn.example.com/lib.js" },
      resourceType: "Script"
    });
    await session.handleFetchPaused({
      requestId: "ext-2",
      request: { url: "https://cdn.example.com/style.css" },
      resourceType: "Stylesheet"
    });
    await session.handleFetchPaused({
      requestId: "ext-3",
      request: { url: "wss://ws.example.com/live" },
      resourceType: "WebSocket"
    });

    const summary = session.getBlockedSummary();
    assert.equal(summary.count, 3);
    assert.deepEqual(summary.origins.sort(), [
      "https://cdn.example.com",
      "wss://ws.example.com"
    ]);

    session.setPolicy(true);
    await session.handleFetchPaused({
      requestId: "ext-4",
      request: { url: "https://cdn.example.com/allowed.js" },
      resourceType: "Script"
    });
    assert.equal(
      cdp.calls.some(
        (c) => c.method === "Fetch.continueRequest" && c.params.requestId === "ext-4"
      ),
      true
    );
  });

  it("intercepts top-level external clicks and relative markdown links", async () => {
    const cdp = makeMockCdp();
    const externalClicks = [];
    const mdLinks = [];
    const session = new PageSession({
      cdp,
      cdpSessionId: "cdp-3",
      appSessionId: "s3",
      targetId: "t3",
      browserContextId: "bc3",
      sessionOrigin: "http://127.0.0.1:45678",
      allowExternal: false,
      onExternalClick: (url) => externalClicks.push(url),
      onMarkdownLink: (relPath) => mdLinks.push(relPath)
    });
    session._mainFrameId = "main-frame";

    await session.handleFetchPaused({
      requestId: "doc-ext",
      request: { url: "https://example.org/docs" },
      resourceType: "Document",
      frameId: "main-frame"
    });
    await session.handleFetchPaused({
      requestId: "doc-md",
      request: { url: "http://127.0.0.1:45678/docs/guide.md" },
      resourceType: "Document",
      frameId: "main-frame"
    });

    assert.deepEqual(externalClicks, ["https://example.org/docs"]);
    assert.deepEqual(mdLinks, ["docs/guide.md"]);
    assert.equal(session.getBlockedSummary().count, 0);
  });

  it("clamps zoom, updates color scheme, pauses/resumes screencast, and copies selection", async () => {
    const calls = [];
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
    const cdp = {
      async send(method, params, sessionId) {
        calls.push({ method, params, sessionId });
        if (method === "Page.captureScreenshot") return { data: fakePng };
        if (method === "Page.addScriptToEvaluateOnNewDocument") return { identifier: `scr-${calls.length}` };
        if (method === "Runtime.evaluate") {
          if (params.expression.includes("getSelection")) {
            return { result: { value: "copied text" } };
          }
          if (params.expression.includes("elementFromPoint")) {
            return { result: { value: "pointer" } };
          }
        }
        return {};
      },
      on() {
        return () => {};
      }
    };

    const frames = [];
    const session = new PageSession({
      cdp,
      cdpSessionId: "cdp-4",
      appSessionId: "s4",
      targetId: "t4",
      browserContextId: "bc4",
      settleDelayMs: 25,
      onFrame: (f) => frames.push(f)
    });

    await session.setColorScheme("dark");
    assert.equal(
      calls.some(
        (c) =>
          c.method === "Emulation.setEmulatedMedia" &&
          c.params.features?.[0]?.value === "dark"
      ),
      true
    );

    await session.setZoom(999);
    assert.equal(session._zoomPercent, 200);
    await session.setZoom(10);
    assert.equal(session._zoomPercent, 50);

    assert.equal(await session.copySelection(), "copied text");
    const moveRes = await session.dispatchMouse({ type: "move", x: 10, y: 20 });
    assert.equal(moveRes.cursor, "pointer");

    await session.dispatchWheel({ x: 10, y: 20, deltaY: 120 });
    await session.pause();
    const countAfterPause = frames.length;
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(frames.length, countAfterPause);
    assert.equal(calls.some((c) => c.method === "Page.stopScreencast"), true);

    await session.resume();
    assert.equal(calls.some((c) => c.method === "Page.startScreencast"), true);
    assert.equal(frames.length, countAfterPause + 1);
  });

  it("closes popup targets immediately and enables Fetch on OOPIFs before resuming", async () => {
    const calls = [];
    const handlers = new Map();
    const cdp = {
      async send(method, params, sessionId) {
        calls.push({ method, params, sessionId });
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "main-frame" } } };
        }
        return {};
      },
      on(event, handler) {
        if (!handlers.has(event)) handlers.set(event, new Set());
        handlers.get(event).add(handler);
        return () => handlers.get(event)?.delete(handler);
      }
    };
    const emit = (event, params, sessionId) => {
      for (const fn of handlers.get(event) || []) fn(params, sessionId);
    };

    const session = new PageSession({
      cdp,
      cdpSessionId: "cdp-page",
      appSessionId: "s-auto",
      targetId: "page-target-1",
      browserContextId: "bc-auto",
      sessionOrigin: "http://127.0.0.1:45678",
      allowExternal: false
    });
    await session.init();

    assert.equal(
      calls.some(
        (c) =>
          c.method === "Target.setAutoAttach" &&
          c.sessionId === "cdp-page" &&
          c.params.autoAttach === true &&
          c.params.waitForDebuggerOnStart === true &&
          c.params.flatten === true
      ),
      true
    );

    // Popup target opened by page (delivered at browser level or page session)
    emit(
      "Target.attachedToTarget",
      {
        sessionId: "popup-sess-1",
        waitingForDebugger: true,
        targetInfo: {
          targetId: "popup-target-1",
          type: "page",
          openerId: "page-target-1",
          url: "https://external.example/popup"
        }
      },
      undefined
    );
    await new Promise((r) => setImmediate(r));
    assert.equal(
      calls.some(
        (c) => c.method === "Target.closeTarget" && c.params.targetId === "popup-target-1"
      ),
      true
    );
    assert.equal(
      calls.some(
        (c) =>
          c.method === "Runtime.runIfWaitingForDebugger" &&
          c.sessionId === "popup-sess-1"
      ),
      false
    );

    // OOPIF iframe attached to page session
    emit(
      "Target.attachedToTarget",
      {
        sessionId: "oopif-sess-1",
        waitingForDebugger: true,
        targetInfo: {
          targetId: "oopif-target-1",
          type: "iframe",
          url: "https://embed.example/frame"
        }
      },
      "cdp-page"
    );
    await new Promise((r) => setImmediate(r));
    const fetchIdx = calls.findIndex(
      (c) => c.method === "Fetch.enable" && c.sessionId === "oopif-sess-1"
    );
    const resumeIdx = calls.findIndex(
      (c) =>
        c.method === "Runtime.runIfWaitingForDebugger" &&
        c.sessionId === "oopif-sess-1"
    );
    assert.ok(fetchIdx >= 0, "OOPIF must receive Fetch.enable");
    assert.ok(resumeIdx > fetchIdx, "Fetch.enable must precede Runtime.runIfWaitingForDebugger");

    // Verify Fetch.requestPaused on the OOPIF replies on the child sessionId
    emit(
      "Fetch.requestPaused",
      {
        requestId: "oopif-req-1",
        request: { url: "https://cdn.example.com/tracker.js" },
        resourceType: "Script",
        frameId: "oopif-frame-1"
      },
      "oopif-sess-1"
    );
    await new Promise((r) => setImmediate(r));
    assert.equal(
      calls.some(
        (c) =>
          c.method === "Fetch.failRequest" &&
          c.sessionId === "oopif-sess-1" &&
          c.params.requestId === "oopif-req-1"
      ),
      true
    );

    // Nested OOPIF iframe attached via child sessionId ("oopif-sess-1")
    emit(
      "Target.attachedToTarget",
      {
        sessionId: "oopif-sess-2",
        waitingForDebugger: true,
        targetInfo: {
          targetId: "oopif-target-2",
          type: "iframe",
          url: "https://nested.example/frame"
        }
      },
      "oopif-sess-1"
    );
    await new Promise((r) => setImmediate(r));
    const nestedFetchIdx = calls.findIndex(
      (c) => c.method === "Fetch.enable" && c.sessionId === "oopif-sess-2"
    );
    const nestedResumeIdx = calls.findIndex(
      (c) =>
        c.method === "Runtime.runIfWaitingForDebugger" &&
        c.sessionId === "oopif-sess-2"
    );
    assert.ok(nestedFetchIdx >= 0, "Nested OOPIF must receive Fetch.enable");
    assert.ok(
      nestedResumeIdx > nestedFetchIdx,
      "Nested OOPIF Fetch.enable must precede Runtime.runIfWaitingForDebugger"
    );
    assert.equal(session._childSessions.has("oopif-sess-2"), true);

    // Detach nested OOPIF via parent child sessionId
    emit("Target.detachedFromTarget", { sessionId: "oopif-sess-2" }, "oopif-sess-1");
    assert.equal(session._childSessions.has("oopif-sess-2"), false);

    // Re-attach nested OOPIF and verify detachment even if parent detaches first
    emit(
      "Target.attachedToTarget",
      {
        sessionId: "oopif-sess-3",
        waitingForDebugger: true,
        targetInfo: {
          targetId: "oopif-target-3",
          type: "iframe",
          url: "https://nested.example/frame2"
        }
      },
      "oopif-sess-1"
    );
    await new Promise((r) => setImmediate(r));
    emit("Target.detachedFromTarget", { sessionId: "oopif-sess-1" }, "cdp-page");
    emit("Target.detachedFromTarget", { sessionId: "oopif-sess-3" }, "oopif-sess-1");
    assert.equal(session._childSessions.has("oopif-sess-1"), false);
    assert.equal(session._childSessions.has("oopif-sess-3"), false);

    await session.close();
  });

  it("does not treat Document requests with frameId as top-level when _mainFrameId is null", async () => {
    const calls = [];
    const externalClicks = [];
    const cdp = {
      async send(method, params, sessionId) {
        calls.push({ method, params, sessionId });
        return {};
      },
      on() {
        return () => {};
      }
    };

    const session = new PageSession({
      cdp,
      cdpSessionId: "cdp-null-main",
      appSessionId: "s-null",
      targetId: "t-null",
      browserContextId: "bc-null",
      sessionOrigin: "http://127.0.0.1:45678",
      allowExternal: false,
      onExternalClick: (url) => externalClicks.push(url)
    });
    assert.equal(session._mainFrameId, null);

    await session.handleFetchPaused({
      requestId: "sub-doc-1",
      request: { url: "https://cdn.example.com/iframe.html" },
      resourceType: "Document",
      frameId: "subframe-1"
    });

    assert.deepEqual(externalClicks, []);
    assert.equal(session.getBlockedSummary().count, 1);
    assert.equal(
      calls.some(
        (c) => c.method === "Fetch.failRequest" && c.params.requestId === "sub-doc-1"
      ),
      true
    );
  });

  it("deduplicates identical screencast and consecutive lossless frames while resetting on navigation/resume", async () => {
    const emitted = [];
    const acks = [];
    const listeners = new Map();
    const pngA = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
    const jpgA = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xaa, 0xbb]);
    const jpgB = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xcc, 0xdd]);
    let nextPng = pngA;

    const cdp = {
      async send(method, params) {
        if (method === "Page.screencastFrameAck") {
          acks.push(params.sessionId);
          return {};
        }
        if (method === "Page.captureScreenshot") {
          return { data: nextPng.toString("base64") };
        }
        if (method === "Page.navigate") {
          queueMicrotask(() => {
            for (const fn of listeners.get("Page.loadEventFired") || []) fn({}, "cdp-dedup");
          });
          return { frameId: "main-frame" };
        }
        if (method === "Page.reload") {
          queueMicrotask(() => {
            for (const fn of listeners.get("Page.loadEventFired") || []) fn({}, "cdp-dedup");
          });
          return {};
        }
        if (method === "Page.getNavigationHistory") {
          return {
            currentIndex: 0,
            entries: [{ id: 1, url: "http://127.0.0.1:45678/index.html" }]
          };
        }
        if (method === "Runtime.evaluate") {
          return { result: { value: "Dedup" } };
        }
        return {};
      },
      on(event, handler) {
        if (!listeners.has(event)) listeners.set(event, []);
        listeners.get(event).push(handler);
        return () => {};
      }
    };

    const session = new PageSession({
      cdp,
      cdpSessionId: "cdp-dedup",
      appSessionId: "s-dedup",
      targetId: "t-dedup",
      browserContextId: "bc-dedup",
      sessionOrigin: "http://127.0.0.1:45678",
      settleDelayMs: 5000,
      minScreencastIntervalMs: 0,
      postLosslessSuppressMs: 0,
      loadTimeoutMs: 50,
      onFrame: (f) => emitted.push({ ext: f.ext, quality: f.quality, seq: f.seq })
    });
    await session.init();

    // Consecutive identical lossless PNGs emit only once.
    await session.captureLosslessPng();
    await session.captureLosslessPng();
    assert.deepEqual(emitted.map((e) => `${e.ext}:${e.quality}`), ["png:lossless"]);

    // Identical screencast frames are ACKed but deduplicated (no extra emit or settle timer).
    await session._handleScreencastFrame({ sessionId: 101, data: jpgA.toString("base64") });
    await session._handleScreencastFrame({ sessionId: 102, data: jpgA.toString("base64") });
    assert.deepEqual(acks, [101, 102]);
    assert.deepEqual(emitted.map((e) => `${e.ext}:${e.quality}`), ["png:lossless", "jpg:fast"]);

    // Lossless PNG following a fast JPG DOES emit even if identical to the pre-drag PNG.
    await session.captureLosslessPng();
    assert.deepEqual(
      emitted.map((e) => `${e.ext}:${e.quality}`),
      ["png:lossless", "jpg:fast", "png:lossless"]
    );

    // Changed screencast frame emits normally.
    await session._handleScreencastFrame({ sessionId: 103, data: jpgB.toString("base64") });
    assert.deepEqual(
      emitted.map((e) => `${e.ext}:${e.quality}`),
      ["png:lossless", "jpg:fast", "png:lossless", "jpg:fast"]
    );

    // Resetting via reload/resume/navigate allows the same frame bytes to emit again.
    await session.reload();
    assert.equal(emitted.length, 5);
    assert.equal(emitted[4].quality, "lossless");
    await session.resume();
    assert.equal(emitted.length, 6);
    assert.equal(emitted[5].quality, "lossless");
    await session.navigate("http://127.0.0.1:45678/index.html");
    assert.equal(emitted.length, 7);
    assert.equal(emitted[6].quality, "lossless");

    await session.close();
  });

  it("skips cursor eval and settle capture during drag moves, then settles on mouse up", async () => {
    const evalCalls = [];
    const captures = [];
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x09]).toString("base64");
    const cdp = {
      async send(method, params) {
        if (method === "Runtime.evaluate") {
          evalCalls.push(params.expression);
          return { result: { value: "pointer" } };
        }
        if (method === "Page.captureScreenshot") {
          captures.push(Date.now());
          return { data: fakePng };
        }
        return {};
      },
      on() {
        return () => {};
      }
    };

    const session = new PageSession({
      cdp,
      cdpSessionId: "cdp-drag",
      appSessionId: "s-drag",
      targetId: "t-drag",
      browserContextId: "bc-drag",
      settleDelayMs: 30
    });

    await session.dispatchMouse({ type: "down", button: "left", buttons: 1, x: 100, y: 50, clickCount: 1 });
    assert.equal(evalCalls.length, 1, "down should query cursor");

    await session.dispatchMouse({ type: "move", button: "left", buttons: 1, x: 120, y: 50, clickCount: 1 });
    await session.dispatchMouse({ type: "move", button: "left", buttons: 1, x: 140, y: 50, clickCount: 1 });
    assert.equal(evalCalls.length, 1, "drag moves must skip cursor Runtime.evaluate");

    // Simulate a screencast frame arriving while dragging: must NOT schedule settle capture.
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02]).toString("base64");
    await session._handleScreencastFrame({ sessionId: 1, data: jpg });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(captures.length, 0, "must not run captureLosslessPng mid-drag");

    // Release triggers cursor query and settle capture.
    await session.dispatchMouse({ type: "up", button: "left", buttons: 0, x: 140, y: 50, clickCount: 1 });
    assert.equal(evalCalls.length, 2, "up should query cursor");
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(captures.length, 1, "must capture lossless PNG after mouse up");

    await session.close();
  });

  it("acks screencast frames after emitting and suppresses post-lossless echo until new input", async () => {
    const order = [];
    const emitted = [];
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x11]).toString("base64");
    const jpg1 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x11, 0x22]).toString("base64");
    const jpg2 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x33, 0x44]).toString("base64");
    const jpg3 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x55, 0x66]).toString("base64");

    const cdp = {
      async send(method, params) {
        if (method === "Page.screencastFrameAck") {
          order.push(`ack:${params.sessionId}`);
          return {};
        }
        if (method === "Page.captureScreenshot") {
          return { data: png };
        }
        return {};
      },
      on() {
        return () => {};
      }
    };

    const session = new PageSession({
      cdp,
      cdpSessionId: "cdp-bp",
      appSessionId: "s-bp",
      targetId: "t-bp",
      browserContextId: "bc-bp",
      settleDelayMs: 5000,
      minScreencastIntervalMs: 0,
      postLosslessSuppressMs: 500,
      onFrame: (f) => {
        order.push(`emit:${f.quality}:${f.seq}`);
        emitted.push(f);
      }
    });

    await session._handleScreencastFrame({ sessionId: 7, data: jpg1 });
    assert.deepEqual(order, ["emit:fast:1", "ack:7"], "frame must emit before ack");

    // Capture lossless PNG -> suppresses subsequent compositor echo frame.
    await session.captureLosslessPng();
    assert.equal(emitted.length, 2);
    assert.equal(emitted[1].quality, "lossless");

    await session._handleScreencastFrame({ sessionId: 8, data: jpg2 });
    assert.equal(emitted.length, 2, "spurious post-lossless echo must be suppressed");
    assert.equal(order[order.length - 1], "ack:8", "suppressed frame must still be acked");

    // New user input clears suppression immediately.
    await session.dispatchMouse({ type: "move", button: "none", buttons: 0, x: 10, y: 10, queryCursor: false });
    await session._handleScreencastFrame({ sessionId: 9, data: jpg3 });
    assert.equal(emitted.length, 3, "screencast frame after user input must emit");
    assert.equal(emitted[2].quality, "fast");

    await session.close();
  });

  it("suppresses stale captureLosslessPng frames when paused in flight and leaves screencast stopped on concurrent pause during resume", async () => {
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
    const screencastOps = [];
    let releaseCapture;
    let releaseStart;

    const cdp = {
      async send(method) {
        if (method === "Page.captureScreenshot") {
          await new Promise((resolve) => {
            releaseCapture = resolve;
          });
          return { data: fakePng };
        }
        if (method === "Page.startScreencast") {
          screencastOps.push("start");
          await new Promise((resolve) => {
            releaseStart = resolve;
          });
          return {};
        }
        if (method === "Page.stopScreencast") {
          screencastOps.push("stop");
          return {};
        }
        return {};
      },
      on() {
        return () => {};
      }
    };

    const frames = [];
    const session = new PageSession({
      cdp,
      cdpSessionId: "cdp-race",
      appSessionId: "s-race",
      targetId: "t-race",
      browserContextId: "bc-race",
      onFrame: (f) => frames.push(f)
    });

    // pause() during in-flight captureLosslessPng()
    const capPromise = session.captureLosslessPng();
    await new Promise((r) => setImmediate(r));
    await session.pause();
    releaseCapture();
    const capBuf = await capPromise;
    assert.equal(capBuf.length, 0);
    assert.equal(frames.length, 0);

    // concurrent pause() during resume()
    screencastOps.length = 0;
    const resumePromise = session.resume();
    await new Promise((r) => setImmediate(r));
    await session.pause();
    releaseStart();
    await resumePromise;
    assert.equal(session._paused, true);
    assert.equal(screencastOps[screencastOps.length - 1], "stop");
    assert.equal(frames.length, 0);
  });

  it("keeps screencast active across overlapping resume #1 -> pause -> resume #2", async () => {
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
    const screencastOps = [];
    const startResolvers = [];

    const cdp = {
      async send(method) {
        if (method === "Page.startScreencast") {
          screencastOps.push("start");
          await new Promise((resolve) => {
            startResolvers.push(resolve);
          });
          return {};
        }
        if (method === "Page.stopScreencast") {
          screencastOps.push("stop");
          return {};
        }
        if (method === "Page.captureScreenshot") {
          return { data: fakePng };
        }
        return {};
      },
      on() {
        return () => {};
      }
    };

    const frames = [];
    const session = new PageSession({
      cdp,
      cdpSessionId: "cdp-overlap",
      appSessionId: "s-overlap",
      targetId: "t-overlap",
      browserContextId: "bc-overlap",
      onFrame: (f) => frames.push(f)
    });

    const resume1 = session.resume();
    await new Promise((r) => setImmediate(r));
    await session.pause();
    const resume2 = session.resume();
    await new Promise((r) => setImmediate(r));

    // Resolve resume #2 first, then stale resume #1
    startResolvers[1]();
    await resume2;
    startResolvers[0]();
    await resume1;

    assert.equal(session._paused, false);
    assert.equal(screencastOps[screencastOps.length - 1], "start");
    assert.equal(frames.length, 1);
  });

  it("allows same-origin markdown navigation when renderMarkdownDocs is true", async () => {
    const cdp = makeMockCdp();
    const mdLinks = [];
    const session = new PageSession({
      cdp,
      cdpSessionId: "cdp-md-render",
      appSessionId: "s-md",
      targetId: "t-md",
      browserContextId: "bc-md",
      sessionOrigin: "http://127.0.0.1:45678",
      allowExternal: false,
      renderMarkdownDocs: true,
      onMarkdownLink: (relPath) => mdLinks.push(relPath)
    });
    session._mainFrameId = "main-frame";

    await session.handleFetchPaused({
      requestId: "doc-md-inline",
      request: { url: "http://127.0.0.1:45678/docs/guide.md" },
      resourceType: "Document",
      frameId: "main-frame"
    });
    session._handleLinkUrl("http://127.0.0.1:45678/docs/other.mdx");

    assert.deepEqual(mdLinks, []);
    assert.equal(
      cdp.calls.some(
        (c) =>
          c.method === "Fetch.continueRequest" &&
          c.params.requestId === "doc-md-inline"
      ),
      true
    );
    assert.equal(
      cdp.calls.some(
        (c) =>
          c.method === "Fetch.failRequest" &&
          c.params.requestId === "doc-md-inline"
      ),
      false
    );
  });

  it("waits for window.__herdrMermaidReady before captureLosslessPng in navigate, reload, and historyMove", async () => {
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
    const events = [];
    let readySequence = [];
    let readyIdx = 0;

    const cdp = {
      async send(method, params) {
        if (method === "Page.navigate" || method === "Page.reload" || method === "Page.navigateToHistoryEntry") {
          events.push(method);
          setImmediate(() => session._resolveLoadWaiters());
          return method === "Page.navigate" ? { frameId: "main-frame" } : {};
        }
        if (method === "Page.getNavigationHistory") {
          return {
            currentIndex: 1,
            entries: [
              { id: 1, url: "http://127.0.0.1:45678/a.md" },
              { id: 2, url: "http://127.0.0.1:45678/b.md" }
            ]
          };
        }
        if (method === "Runtime.evaluate") {
          if (params.expression.includes("__herdrMermaidReady")) {
            const val = readyIdx < readySequence.length ? readySequence[readyIdx++] : true;
            events.push(`ready:${String(val)}`);
            return { result: { value: val } };
          }
          if (params.expression === "document.title") {
            return { result: { value: "Mermaid Doc" } };
          }
        }
        if (method === "Page.captureScreenshot") {
          events.push("capture");
          return { data: fakePng };
        }
        return {};
      },
      on() {
        return () => {};
      }
    };

    const session = new PageSession({
      cdp,
      cdpSessionId: "cdp-mm-ready",
      appSessionId: "s-mm-ready",
      targetId: "t-mm-ready",
      browserContextId: "bc-mm-ready",
      sessionOrigin: "http://127.0.0.1:45678",
      renderMarkdownDocs: true
    });

    // navigate: false, false, true before capture
    events.length = 0;
    readySequence = [false, false, true];
    readyIdx = 0;
    await session.navigate("http://127.0.0.1:45678/b.md");
    assert.deepEqual(events, ["Page.navigate", "ready:false", "ready:false", "ready:true", "capture"]);

    // navigate with non-Mermaid page (null): zero polling loop
    events.length = 0;
    readySequence = [null];
    readyIdx = 0;
    await session.navigate("http://127.0.0.1:45678/plain.html");
    assert.deepEqual(events, ["Page.navigate", "ready:null", "capture"]);

    // reload: waits until true before capture
    events.length = 0;
    readySequence = [false, true];
    readyIdx = 0;
    await session.reload();
    assert.deepEqual(events, ["Page.reload", "ready:false", "ready:true", "capture"]);

    // historyMove: waits until true before capture
    events.length = 0;
    readySequence = [false, true];
    readyIdx = 0;
    await session.historyMove("back");
    assert.deepEqual(events, ["Page.navigateToHistoryEntry", "ready:false", "ready:true", "capture"]);

    // Aborts immediately when paused during wait
    events.length = 0;
    readySequence = [false, false, false, false];
    readyIdx = 0;
    const waitPromise = session._waitForMermaidReady(2000);
    await session.pause();
    await waitPromise;
    assert.equal(readyIdx <= 2, true, "wait must abort promptly once paused");
  });

  it("suppresses stale captureLosslessPng when paused and resumed during _waitForMermaidReady", async () => {
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
    for (const action of ["navigate", "reload", "historyMove"]) {
      let releaseWait;
      const enteredWait = new Promise((resolve) => {
        releaseWait = resolve;
      });
      let pausedDuringWait = false;
      const cdp = {
        async send(method, params) {
          if (method === "Page.navigate" || method === "Page.reload" || method === "Page.navigateToHistoryEntry") {
            setImmediate(() => session._resolveLoadWaiters());
            return method === "Page.navigate" ? { frameId: "main-frame" } : {};
          }
          if (method === "Page.getNavigationHistory") {
            return {
              currentIndex: 1,
              entries: [
                { id: 1, url: "http://127.0.0.1:45678/a.md" },
                { id: 2, url: "http://127.0.0.1:45678/b.md" }
              ]
            };
          }
          if (method === "Runtime.evaluate") {
            if (params.expression.includes("__herdrMermaidReady")) {
              if (!pausedDuringWait) {
                pausedDuringWait = true;
                releaseWait();
                await new Promise((resolve) => setTimeout(resolve, 15));
              }
              return { result: { value: true } };
            }
            if (params.expression === "document.title") {
              return { result: { value: "Mermaid Doc" } };
            }
          }
          if (method === "Page.captureScreenshot") {
            return { data: fakePng };
          }
          return {};
        },
        on() {
          return () => {};
        }
      };

      const session = new PageSession({
        cdp,
        cdpSessionId: `cdp-mm-epoch-${action}`,
        appSessionId: `s-mm-epoch-${action}`,
        targetId: `t-mm-epoch-${action}`,
        browserContextId: `bc-mm-epoch-${action}`,
        sessionOrigin: "http://127.0.0.1:45678",
        renderMarkdownDocs: true
      });

      const captureEpochs = [];
      const origCapture = session.captureLosslessPng.bind(session);
      session.captureLosslessPng = async (expectedEpoch) => {
        captureEpochs.push(expectedEpoch);
        return origCapture(expectedEpoch);
      };

      const opPromise =
        action === "navigate"
          ? session.navigate("http://127.0.0.1:45678/b.md")
          : action === "reload"
            ? session.reload()
            : session.historyMove("back");

      await enteredWait;
      const staleEpoch = session._stateEpoch;
      await session.pause();
      await session.resume();
      await opPromise;

      assert.equal(
        captureEpochs.includes(staleEpoch),
        false,
        `${action} must not call captureLosslessPng with stale epoch ${staleEpoch} (got ${JSON.stringify(captureEpochs)})`
      );
      assert.equal(
        captureEpochs.length,
        1,
        `${action} should emit only the resume capture, got ${JSON.stringify(captureEpochs)}`
      );
      await session.close();
    }
  });

  it("handles two-stage Escape via window.__herdrCloseFocusModal() in dispatchKey", async () => {
    const calls = [];
    let modalOpen = true;
    const cdp = {
      async send(method, params) {
        calls.push({ method, params });
        if (method === "Runtime.evaluate" && params.expression.includes("__herdrCloseFocusModal")) {
          if (modalOpen) {
            modalOpen = false;
            return { result: { value: true } };
          }
          return { result: { value: false } };
        }
        return {};
      },
      on() {
        return () => {};
      }
    };

    const session = new PageSession({
      cdp,
      cdpSessionId: "cdp-esc",
      appSessionId: "s-esc",
      targetId: "t-esc",
      browserContextId: "bc-esc",
      settleDelayMs: 500
    });

    try {
      const first = await session.dispatchKey({ type: "down", key: "Escape", code: "Escape" });
      assert.deepEqual(first, { consumed: true });
      assert.equal(
        calls.some((c) => c.method === "Input.dispatchKeyEvent"),
        false,
        "consumed Escape must not send CDP Input.dispatchKeyEvent"
      );

      const second = await session.dispatchKey({ type: "down", key: "Escape", code: "Escape" });
      assert.deepEqual(second, { consumed: false });
      const keyEvent = calls.find((c) => c.method === "Input.dispatchKeyEvent");
      assert.ok(keyEvent, "unconsumed Escape must send CDP Input.dispatchKeyEvent");
      assert.equal(keyEvent.params.key, "Escape");
      assert.equal(keyEvent.params.windowsVirtualKeyCode, 27);
    } finally {
      await session.close();
    }
  });
});

describe("BrowserController lifecycle cleanup", () => {
  it("awaits browser exit and deletes temp user-data-dir on closeAll()", async () => {
    const mockProc = new EventEmitter();
    mockProc.pid = 7777;
    mockProc.exitCode = null;
    mockProc.signalCode = null;
    mockProc.stderr = new EventEmitter();
    mockProc.kill = () => {
      setTimeout(() => {
        mockProc.exitCode = 0;
        mockProc.emit("exit", 0, null);
      }, 25);
    };

    const fakeConn = {
      async connect() {},
      async send(method) {
        if (method === "Browser.close") {
          setTimeout(() => {
            mockProc.exitCode = 0;
            mockProc.emit("exit", 0, null);
          }, 25);
        }
        return {};
      },
      async close() {}
    };

    const controller = new BrowserController({
      env: { HERDR_HTML_BROWSER: "/mock/browser" },
      platform: "linux",
      existsFn: (p) => p === "/mock/browser",
      spawnFn: () => {
        setImmediate(() => {
          mockProc.stderr.emit(
            "data",
            Buffer.from("DevTools listening on ws://127.0.0.1:41234/devtools/browser/mock\n")
          );
        });
        return mockProc;
      },
      connectionFactory: () => fakeConn
    });

    const found = await controller.ensureBrowser();
    assert.equal(found, "/mock/browser");
    const userDataDir = controller._userDataDir;
    assert.ok(userDataDir && fs.existsSync(userDataDir));

    await controller.closeAll();
    assert.equal(fs.existsSync(userDataDir), false);
    assert.equal(mockProc.exitCode, 0);
  });
});

describe("BrowserController real browser integration", () => {
  it("supports dark color scheme, zoom 125%, copySelection(), and clean closeAll()", async (t) => {
    if (!findBrowserBinary()) {
      t.skip("No local Chromium-based browser binary found");
      return;
    }

    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-cdp-fixture-"));
    const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>CDP Fixture</title>
  <style>
    body { margin: 0; font: 16px sans-serif; color: #111; background: #fff; }
    @media (prefers-color-scheme: dark) {
      body { color: #eee; background: #111; }
    }
  </style>
</head>
<body>
  <p id="sample">Selectable preview text</p>
</body>
</html>`;

    const server = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const sessionOrigin = `http://127.0.0.1:${port}`;

    const controller = new BrowserController({ frameDir: fixtureDir, browserStartupTimeoutMs: 45_000 });
    try {
      const browserPath = await controller.ensureBrowser();
      assert.ok(browserPath);

      const session = await controller.createPageSession({
        sessionOrigin,
        width: 480,
        height: 320,
        dpr: 1,
        allowExternal: false,
        colorScheme: "light",
        zoomPercent: 100
      });

      const meta = await session.navigate(`${sessionOrigin}/index.html`);
      assert.equal(meta.title, "CDP Fixture");
      assert.equal(meta.currentPath, "index.html");

      await session.setColorScheme("dark");
      const darkRes = await controller._conn.send(
        "Runtime.evaluate",
        {
          expression: "window.matchMedia('(prefers-color-scheme: dark)').matches",
          returnByValue: true
        },
        session._cdpSessionId
      );
      assert.equal(darkRes.result.value, true);

      await session.setZoom(125);
      const zoomRes = await controller._conn.send(
        "Runtime.evaluate",
        {
          expression: "getComputedStyle(document.documentElement).zoom",
          returnByValue: true
        },
        session._cdpSessionId
      );
      assert.equal(Number(zoomRes.result.value), 1.25);

      await controller._conn.send(
        "Runtime.evaluate",
        {
          expression: `(() => {
            const el = document.getElementById('sample');
            const range = document.createRange();
            range.selectNodeContents(el);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
          })()`
        },
        session._cdpSessionId
      );
      const copied = await session.copySelection();
      assert.equal(copied, "Selectable preview text");

      const png = await session.captureLosslessPng();
      assert.ok(png.length > 8);
      assert.equal(png[0], 0x89);
      assert.equal(png[1], 0x50);
    } finally {
      await controller.closeAll();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  it("drags an HTML range slider to an exact value and settles on lossless PNG without JPEG echo", async (t) => {
    if (!findBrowserBinary()) {
      t.skip("No local Chromium-based browser binary found");
      return;
    }

    const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Range Precision</title>
  <style>
    body { margin: 0; padding: 20px; background: #fff; font: 16px sans-serif; }
    input[type="range"] { width: 300px; margin: 0; display: block; }
  </style>
</head>
<body>
  <input id="price" type="range" min="4" max="14" step="0.1" value="10">
  <output id="out">10</output>
  <script>
    const el = document.getElementById("price");
    window.__ev = { down: 0, move: 0, up: 0, input: 0, lastMoveX: null, lastMoveBtn: null };
    document.addEventListener("mousedown", () => { window.__ev.down += 1; }, true);
    document.addEventListener("mousemove", (e) => {
      window.__ev.move += 1;
      window.__ev.lastMoveX = e.clientX;
      window.__ev.lastMoveBtn = e.buttons;
    }, true);
    document.addEventListener("mouseup", () => { window.__ev.up += 1; }, true);
    el.oninput = () => {
      window.__ev.input += 1;
      document.getElementById("out").textContent = el.value;
    };
  </script>
</body>
</html>`;

    const server = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const sessionOrigin = `http://127.0.0.1:${port}`;

    const frames = [];
    const controller = new BrowserController({ frameDir: null, settleDelayMs: 120, browserStartupTimeoutMs: 45_000 });
    try {
      const session = await controller.createPageSession({
        sessionOrigin,
        width: 800,
        height: 600,
        dpr: 1,
        allowExternal: false,
        colorScheme: "light",
        zoomPercent: 100,
        onFrame: (f) => frames.push({ seq: f.seq, quality: f.quality, ext: f.ext })
      });

      await session.navigate(`${sessionOrigin}/slider.html`);
      await session._send("Page.bringToFront").catch(() => {});
      await session._eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
      const rect = await session._eval(`(() => {
        const r = document.getElementById("price").getBoundingClientRect();
        return { left: r.left, top: r.top, width: r.width, height: r.height };
      })()`);
      const y = Math.round(rect.top + rect.height / 2);
      const startX = Math.round(rect.left + rect.width * 0.6); // value 10
      const hitId = await session._eval(`document.elementFromPoint(${startX}, ${y})?.id || ""`);

      // Find exact x coordinate that produces value "8" on this browser's range thumb geometry.
      let targetX = Math.round(rect.left + rect.width * 0.4);
      await session.dispatchMouse({ type: "down", button: "left", buttons: 1, x: startX, y, clickCount: 1 });
      for (let x = targetX - 16; x <= targetX + 16; x++) {
        await session.dispatchMouse({ type: "move", button: "left", buttons: 1, x, y, clickCount: 1, queryCursor: false });
        const v = await session._eval(`document.getElementById("price").value`);
        if (v === "8") {
          targetX = x;
          break;
        }
      }
      await session.dispatchMouse({ type: "move", button: "left", buttons: 1, x: targetX, y, clickCount: 1, queryCursor: false });
      await session.dispatchMouse({ type: "up", button: "left", buttons: 0, x: targetX, y, clickCount: 1 });

      // Wait for settle capture + post-lossless echo window.
      await new Promise((r) => setTimeout(r, 420));

      const diag = await session._eval(`({
        finalVal: document.getElementById("price").value,
        outVal: document.getElementById("out").textContent,
        dpr: window.devicePixelRatio,
        ua: navigator.userAgent,
        ev: window.__ev
      })`);
      assert.equal(
        diag.finalVal,
        "8",
        `range slider must land on exact value 8 (rect=${JSON.stringify(rect)}, hitId=${hitId}, startX=${startX}, targetX=${targetX}, y=${y}, dpr=${diag.dpr}, ev=${JSON.stringify(diag.ev)}, ua=${diag.ua})`
      );
      assert.equal(diag.outVal, "8");
      assert.ok(frames.length >= 1);
      assert.equal(
        frames[frames.length - 1].quality,
        "lossless",
        `expected final settled frame to be lossless PNG, got ${JSON.stringify(frames.slice(-5))}`
      );
    } finally {
      await controller.closeAll();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

function makeTestPng(width, height) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.from([0x00, 0x00, 0x00, 0x0d]);
  const ihdrType = Buffer.from("IHDR", "ascii");
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 6; // RGBA
  const crc = Buffer.alloc(4);
  const iend = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, crc, iend]);
}

function makeTestJpeg(width, height) {
  const soi = Buffer.from([0xff, 0xd8]);
  const sof0 = Buffer.alloc(11);
  sof0[0] = 0xff;
  sof0[1] = 0xc0;
  sof0.writeUInt16BE(9, 2);
  sof0[4] = 8;
  sof0.writeUInt16BE(height, 5);
  sof0.writeUInt16BE(width, 7);
  sof0[9] = 1;
  sof0[10] = 0;
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([soi, sof0, eoi]);
}

function sendRawHttpGet(port, rawPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: rawPath, method: "GET", headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks)
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

function runLocalSh(script, args, env) {
  return new Promise((resolve, reject) => {
    execFile(
      "sh",
      ["-c", script, "_", ...args],
      { env, maxBuffer: 24 * 1024 * 1024, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (err) {
          resolve({ code: typeof err.code === "number" ? err.code : 1, stdout, stderr });
          return;
        }
        resolve({ code: 0, stdout, stderr });
      }
    );
  });
}

describe("SessionAssetServer (local jail & CSP)", () => {
  it("serves nested HTML and root-relative CSS, toggles CSP, and blocks traversal/symlinks", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-asset-local-"));
    const rootDir = path.join(baseDir, "repo");
    const outsideSecret = path.join(baseDir, "secret.txt");
    fs.mkdirSync(path.join(rootDir, "docs", "learning"), { recursive: true });
    fs.writeFileSync(path.join(rootDir, "docs", "learning", "factory.html"), "<h1>Factory</h1>");
    fs.writeFileSync(path.join(rootDir, "style.css"), "body { color: #111; }");
    fs.writeFileSync(outsideSecret, "TOP-SECRET");
    let createdSymlink = false;
    try {
      fs.symlinkSync(outsideSecret, path.join(rootDir, "escape.txt"));
      createdSymlink = true;
    } catch (err) {
      if (!(process.platform === "win32" && err?.code === "EPERM")) throw err;
    }

    const server = new SessionAssetServer({ root: rootDir, allowExternal: false });
    try {
      const { port, origin } = await server.start();
      assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);

      const htmlRes = await sendRawHttpGet(port, "/docs/learning/factory.html");
      assert.equal(htmlRes.status, 200);
      assert.match(String(htmlRes.headers["content-type"]), /^text\/html/);
      assert.ok(htmlRes.headers["content-security-policy"]);
      assert.ok(String(htmlRes.headers["content-security-policy"]).includes(origin));
      assert.equal(htmlRes.body.toString("utf8"), "<h1>Factory</h1>");

      const cssRes = await sendRawHttpGet(port, "/style.css");
      assert.equal(cssRes.status, 200);
      assert.match(String(cssRes.headers["content-type"]), /^text\/css/);
      assert.equal(cssRes.body.toString("utf8"), "body { color: #111; }");

      server.setAllowExternal(true);
      const htmlOnline = await sendRawHttpGet(port, "/docs/learning/factory.html");
      assert.equal(htmlOnline.status, 200);
      assert.equal(htmlOnline.headers["content-security-policy"], undefined);

      // Single-encoded traversal, double-encoded traversal, symlink escape
      const badPaths = [
        "/%2e%2e%2fsecret.txt",
        "/%252e%252e%252fsecret.txt",
        "/../secret.txt"
      ];
      if (createdSymlink) badPaths.push("/escape.txt");
      for (const badPath of badPaths) {
        const res = await sendRawHttpGet(port, badPath);
        assert.equal(res.status, 403, `Expected 403 for ${badPath}, got ${res.status}`);
        assert.equal(res.body.toString("utf8").includes("TOP-SECRET"), false);
      }

      // Filenames containing literal '%' (encoded as %25 in URLs) must not be double-decoded
      fs.writeFileSync(path.join(rootDir, "100%.html"), "<p>percent</p>");
      const pctRes = await sendRawHttpGet(port, "/100%25.html");
      assert.equal(pctRes.status, 200);
      assert.equal(pctRes.body.toString("utf8"), "<p>percent</p>");

      // Root path must never attempt to read directory as a file
      const rootRes = await sendRawHttpGet(port, "/");
      assert.equal(rootRes.status, 404);

      const missingRes = await sendRawHttpGet(port, "/favicon.ico");
      assert.equal(missingRes.status, 404);
    } finally {
      await server.close();
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("serves standalone SVG as image/svg+xml with ?raw=1 and wrapped text/html otherwise", async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-asset-svg-"));
    const svgContent =
      '<?xml version="1.0" encoding="utf-8"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>rect{fill:red}</style><script>window.__ok=1;</script><rect width="10" height="10"/></svg>';
    fs.writeFileSync(path.join(rootDir, "diagram.svg"), svgContent);

    const server = new SessionAssetServer({ root: rootDir, allowExternal: false });
    try {
      const { port, origin } = await server.start();

      const rawRes = await sendRawHttpGet(port, "/diagram.svg?raw=1");
      assert.equal(rawRes.status, 200);
      assert.match(String(rawRes.headers["content-type"]), /^image\/svg\+xml/);
      assert.ok(String(rawRes.headers["content-security-policy"] || "").includes(origin));
      assert.equal(rawRes.body.toString("utf8"), svgContent);

      const pageRes = await sendRawHttpGet(port, "/diagram.svg");
      assert.equal(pageRes.status, 200);
      assert.match(String(pageRes.headers["content-type"]), /^text\/html/);
      assert.ok(String(pageRes.headers["content-security-policy"] || "").includes(origin));
      const body = pageRes.body.toString("utf8");
      assert.ok(body.includes("viewBox=\"0 0 10 10\""));
      assert.ok(body.includes("<style>rect{fill:red}</style>"));
      assert.ok(body.includes("<script>window.__ok=1;</script>"));

      // Image and non-document subresource fetches get raw SVG; document/iframe navigations get wrapped HTML
      for (const dest of ["image", "empty", "object"]) {
        const subRes = await sendRawHttpGet(port, "/diagram.svg", { "Sec-Fetch-Dest": dest });
        assert.equal(subRes.status, 200, `Sec-Fetch-Dest: ${dest} should return 200`);
        assert.match(String(subRes.headers["content-type"]), /^image\/svg\+xml/, `Sec-Fetch-Dest: ${dest} should return raw SVG`);
        assert.equal(subRes.body.toString("utf8"), svgContent);
      }

      for (const dest of ["document", "iframe"]) {
        const navRes = await sendRawHttpGet(port, "/diagram.svg", { "Sec-Fetch-Dest": dest });
        assert.equal(navRes.status, 200, `Sec-Fetch-Dest: ${dest} should return 200`);
        assert.match(String(navRes.headers["content-type"]), /^text\/html/, `Sec-Fetch-Dest: ${dest} should return wrapped HTML`);
        assert.ok(navRes.body.toString("utf8").includes("svg-stage"));
      }

      const escaped = wrapSvgDocument("<svg></svg>", "<img src=x onerror=1>");
      assert.ok(escaped.includes("&lt;img src=x onerror=1&gt;"));
      assert.equal(escaped.includes("<title><img"), false);
    } finally {
      await server.close();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("serves /_herdr/mermaid.min.js before path validation and wraps .mmd/.md under offline CSP", async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-asset-mermaid-"));
    const docsDir = path.join(rootDir, "docs");
    fs.mkdirSync(docsDir, { recursive: true });
    const mmdSource = "flowchart LR\n  A --> B\n";
    const mdSource = "# Diagram Doc\n\n![Logo](logo.png)\n\n```mermaid\nflowchart TD\n  X --> Y\n```\n";
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    fs.writeFileSync(path.join(docsDir, "chart.mmd"), mmdSource, "utf8");
    fs.writeFileSync(path.join(docsDir, "chart.mermaid"), mmdSource, "utf8");
    fs.writeFileSync(path.join(docsDir, "guide.md"), mdSource, "utf8");
    fs.writeFileSync(path.join(docsDir, "logo.png"), pngBytes);

    const bundleBytes = Buffer.from("/* offline mermaid stub */ window.__mmStub = true;\n", "utf8");
    const loader = {
      async ensureBundle() {
        return { buffer: bundleBytes, source: "env", path: "/virtual/mermaid.min.js" };
      },
      getCachedBuffer() {
        return bundleBytes;
      }
    };

    const serverPlain = new SessionAssetServer({
      root: rootDir,
      allowExternal: false,
      mermaidBundleLoader: loader,
      renderMarkdownDocs: false
    });
    const serverMd = new SessionAssetServer({
      root: rootDir,
      allowExternal: false,
      mermaidBundleLoader: loader,
      renderMarkdownDocs: true
    });
    const serverUnavailable = new SessionAssetServer({
      root: rootDir,
      allowExternal: false,
      mermaidBundleLoader: {
        async ensureBundle() {
          const err = new Error("offline bundle missing");
          err.code = "MERMAID_UNAVAILABLE";
          throw err;
        },
        getCachedBuffer() {
          return null;
        }
      }
    });

    try {
      const { port: plainPort, origin: plainOrigin } = await serverPlain.start();
      const { port: mdPort, origin: mdOrigin } = await serverMd.start();
      const { port: badPort } = await serverUnavailable.start();

      // Virtual bundle route works before path validation
      const jsRes = await sendRawHttpGet(plainPort, "/_herdr/mermaid.min.js");
      assert.equal(jsRes.status, 200);
      assert.equal(String(jsRes.headers["content-type"]), "text/javascript; charset=utf-8");
      assert.equal(String(jsRes.headers["cache-control"]), "private, max-age=3600");
      assert.deepEqual(jsRes.body, bundleBytes);

      const unavailRes = await sendRawHttpGet(badPort, "/_herdr/mermaid.min.js");
      assert.equal(unavailRes.status, 503);
      assert.match(unavailRes.body.toString("utf8"), /MERMAID_UNAVAILABLE/);

      // .mmd / .mermaid wrap on document fetch under offline CSP; ?raw=1 and non-document stay raw
      for (const name of ["chart.mmd", "chart.mermaid"]) {
        const wrapped = await sendRawHttpGet(plainPort, `/docs/${name}`);
        assert.equal(wrapped.status, 200);
        assert.match(String(wrapped.headers["content-type"]), /^text\/html/);
        assert.ok(String(wrapped.headers["content-security-policy"] || "").includes(plainOrigin));
        const html = wrapped.body.toString("utf8");
        assert.ok(html.includes("herdr-standalone"));
        assert.ok(html.includes("/_herdr/mermaid.min.js"));
        assert.ok(html.includes("flowchart LR"));

        const raw = await sendRawHttpGet(plainPort, `/docs/${name}?raw=1`);
        assert.equal(raw.status, 200);
        assert.equal(raw.body.toString("utf8"), mmdSource);

        const sub = await sendRawHttpGet(plainPort, `/docs/${name}`, { "Sec-Fetch-Dest": "empty" });
        assert.equal(sub.status, 200);
        assert.equal(sub.body.toString("utf8"), mmdSource);
      }

      // .md stays raw unless renderMarkdownDocs:true or ?render=mermaid
      const plainMd = await sendRawHttpGet(plainPort, "/docs/guide.md");
      assert.equal(plainMd.status, 200);
      assert.equal(plainMd.body.toString("utf8"), mdSource);

      const queryMd = await sendRawHttpGet(plainPort, "/docs/guide.md?render=mermaid");
      assert.equal(queryMd.status, 200);
      assert.match(String(queryMd.headers["content-type"]), /^text\/html/);
      assert.ok(String(queryMd.headers["content-security-policy"] || "").includes(plainOrigin));
      assert.ok(queryMd.body.toString("utf8").includes("herdr-mermaid-card"));

      const wrappedMd = await sendRawHttpGet(mdPort, "/docs/guide.md");
      assert.equal(wrappedMd.status, 200);
      assert.match(String(wrappedMd.headers["content-type"]), /^text\/html/);
      assert.ok(String(wrappedMd.headers["content-security-policy"] || "").includes(mdOrigin));
      assert.ok(wrappedMd.body.toString("utf8").includes('<img src="logo.png" alt="Logo">'));

      const rawMd = await sendRawHttpGet(mdPort, "/docs/guide.md?raw=1");
      assert.equal(rawMd.status, 200);
      assert.equal(rawMd.body.toString("utf8"), mdSource);

      // Relative sibling image inside Markdown is still served through the jailed asset route
      const imgRes = await sendRawHttpGet(mdPort, "/docs/logo.png");
      assert.equal(imgRes.status, 200);
      assert.equal(String(imgRes.headers["content-type"]), "image/png");
      assert.deepEqual(imgRes.body, pngBytes);
    } finally {
      await serverPlain.close();
      await serverMd.close();
      await serverUnavailable.close();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

describe("resolveJailRoot", () => {
  it("returns git repo root when inside a repo, else falls back to root", async () => {
    const inside = await resolveJailRoot({
      root: "/home/demo/project/docs/learning",
      on: null,
      execImpl: async (cmd, args) => {
        assert.equal(cmd, "git");
        assert.deepEqual(args, ["-C", "/home/demo/project/docs/learning", "rev-parse", "--show-toplevel"]);
        return { code: 0, stdout: "/home/demo/project\n", stderr: "" };
      }
    });
    assert.equal(inside, "/home/demo/project");

    const outside = await resolveJailRoot({
      root: "/home/demo/scratch",
      on: null,
      execImpl: async () => ({ code: 128, stdout: "", stderr: "not a git repository" })
    });
    assert.equal(outside, "/home/demo/scratch");

    const remote = await resolveJailRoot({
      root: "/home/demo/project/sub",
      on: "remote-box",
      execImpl: async (cmd, args) => {
        assert.equal(cmd, "hc");
        assert.deepEqual(args, [
          "exec",
          "--on",
          "remote-box",
          "--",
          "git",
          "-C",
          "/home/demo/project/sub",
          "rev-parse",
          "--show-toplevel"
        ]);
        return { code: 0, stdout: "/home/demo/project\n", stderr: "" };
      }
    });
    assert.equal(remote, "/home/demo/project");
  });
});

describe("SessionAssetServer (remote POSIX hc proxy)", () => {
  it("enforces max 4 concurrent fetches, argv safety, base64 decode, 2.5 MiB ok / 17 MiB 413, LRU eviction, clearCache, and statEntry", async () => {
    const bigHtml = Buffer.from(`<!doctype html><html><body>${"x".repeat(Math.floor(2.5 * 1024 * 1024))}</body></html>`, "utf8");
    const unicodeRel = "docs/báo cáo '2026'/big.html";
    const files = new Map();
    files.set(unicodeRel, { body: bigHtml, mtime: 1700000001 });
    for (let i = 0; i < 8; i++) {
      files.set(`assets/item-${i}.txt`, { body: Buffer.from(`item-${i}`), mtime: 1700000010 + i });
    }
    const twelveMb = Buffer.alloc(12 * 1024 * 1024, 0x41);
    files.set("lru/a.bin", { body: twelveMb, mtime: 1700000100 });
    files.set("lru/b.bin", { body: Buffer.alloc(12 * 1024 * 1024, 0x42), mtime: 1700000101 });
    files.set("lru/c.bin", { body: Buffer.alloc(12 * 1024 * 1024, 0x43), mtime: 1700000102 });
    files.set("huge.html", { tooLarge: true, size: 17 * 1024 * 1024 });

    let inFlight = 0;
    let maxInFlight = 0;
    const fetchCounts = new Map();
    const seenArgvs = [];
    const readScript = buildRemoteReadScript();
    const statScript = buildRemoteStatScript();

    const hcExecImpl = async (cmd, args) => {
      assert.equal(cmd, "hc");
      assert.equal(args[0], "exec");
      assert.equal(args[1], "--on");
      assert.equal(args[2], "remote-box");
      assert.equal(args[3], "--");
      assert.equal(args[4], "sh");
      assert.equal(args[5], "-c");
      assert.equal(args[7], "_");
      assert.equal(args[8], "/home/demo/project");
      const script = args[6];
      const rel = args[9];
      seenArgvs.push(args);

      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise((r) => setTimeout(r, 15));
      try {
        const entry = files.get(rel);
        if (!entry) return { code: 44, stdout: "", stderr: "ERR:NOT_FOUND" };
        if (script === statScript) {
          const sz = entry.tooLarge ? entry.size : entry.body.length;
          return { code: 0, stdout: `SIZE:${sz}\nMTIME:${entry.mtime || 0}\n`, stderr: "" };
        }
        assert.equal(script, readScript);
        fetchCounts.set(rel, (fetchCounts.get(rel) || 0) + 1);
        if (entry.tooLarge) {
          return { code: 41, stdout: "", stderr: `ERR:TOO_LARGE:${entry.size}` };
        }
        const b64 = entry.body.toString("base64");
        return {
          code: 0,
          stdout: `SIZE:${entry.body.length}\nMTIME:${entry.mtime}\n${b64}`,
          stderr: ""
        };
      } finally {
        inFlight--;
      }
    };

    const server = new SessionAssetServer({
      root: "/home/demo/project",
      on: "remote-box",
      hcExecImpl
    });

    try {
      const { port } = await server.start();

      // Concurrency cap (max 4 in flight)
      await Promise.all(
        Array.from({ length: 8 }, (_, i) => server.readAsset(`assets/item-${i}.txt`))
      );
      assert.ok(maxInFlight <= 4, `Expected maxInFlight <= 4, got ${maxInFlight}`);
      assert.ok(maxInFlight >= 2, `Expected parallel execution, got maxInFlight=${maxInFlight}`);

      // Spaces, single quotes, UTF-8, and 2.5 MiB HTML file
      const bigAsset = await server.readAsset(unicodeRel);
      assert.equal(bigAsset.size, bigHtml.length);
      assert.equal(bigAsset.body.equals(bigHtml), true);
      assert.equal(seenArgvs.some((a) => a[9] === unicodeRel), true);

      // 17 MiB file rejected with HTTP 413
      const hugeRes = await sendRawHttpGet(port, "/huge.html");
      assert.equal(hugeRes.status, 413);

      // statEntry returns metadata without reading file body
      const prevUnicodeCount = fetchCounts.get(unicodeRel);
      const statRes = await server.statEntry(unicodeRel);
      assert.equal(statRes.size, bigHtml.length);
      assert.ok(statRes.mtimeKey.includes("1700000001"));
      assert.equal(fetchCounts.get(unicodeRel), prevUnicodeCount);

      // LRU eviction past 32 MiB: load a (12), b (12), touch a, load c (12) -> evicts b
      server.clearCache();
      fetchCounts.clear();
      await server.readAsset("lru/a.bin");
      await server.readAsset("lru/b.bin");
      await server.readAsset("lru/a.bin"); // hits cache, refreshes a
      assert.equal(fetchCounts.get("lru/a.bin"), 1);
      await server.readAsset("lru/c.bin"); // pushes total > 32 MiB, evicts b
      await server.readAsset("lru/a.bin"); // still cached
      assert.equal(fetchCounts.get("lru/a.bin"), 1);
      await server.readAsset("lru/b.bin"); // re-fetched
      assert.equal(fetchCounts.get("lru/b.bin"), 2);

      // clearCache() forces re-fetch
      server.clearCache();
      await server.readAsset("lru/b.bin");
      assert.equal(fetchCounts.get("lru/b.bin"), 3);
    } finally {
      await server.close();
    }
  });

  it("returns clear unsupported notice for remote Windows host errors", async () => {
    const server = new SessionAssetServer({
      root: "C:\\Users\\demo\\project",
      on: "remote-win",
      hcExecImpl: async () => {
        throw new Error("cannot start sh: program not found");
      }
    });

    await assert.rejects(
      () => server.readAsset("index.html"),
      /remote windows.*deferred.*v1/i
    );
  });

  it("never exceeds maxRemoteConcurrency when new requests arrive during slot handoff", async () => {
    let active = 0;
    let maxActive = 0;
    const resolvers = new Map();

    const hcExecImpl = (_cmd, args) => {
      const rel = args[9];
      active++;
      if (active > maxActive) maxActive = active;
      return new Promise((resolve) => {
        resolvers.set(rel, () => {
          active--;
          const body = Buffer.from(`ok:${rel}`);
          resolve({
            code: 0,
            stdout: `SIZE:${body.length}\nMTIME:1700000000\n${body.toString("base64")}`,
            stderr: ""
          });
        });
      });
    };

    const server = new SessionAssetServer({
      root: "/home/demo/project",
      on: "remote-box",
      maxRemoteConcurrency: 4,
      hcExecImpl
    });

    const p1 = server.readAsset("a1.txt");
    const p2 = server.readAsset("a2.txt");
    const p3 = server.readAsset("a3.txt");
    const p4 = server.readAsset("a4.txt");
    const p5 = server.readAsset("a5.txt");
    const p6 = server.readAsset("a6.txt");
    assert.equal(active, 4);
    assert.equal(resolvers.size, 4);

    // Finish a1 (deletes key) and launch a7/a8 across the exact microtask handoff window.
    const resolveA1 = resolvers.get("a1.txt");
    resolvers.delete("a1.txt");
    resolveA1();
    const p7 = server.readAsset("a7.txt");
    let p8;
    await Promise.resolve();
    p8 = server.readAsset("a8.txt");
    let p9;
    await Promise.resolve();
    p9 = server.readAsset("a9.txt");
    await new Promise((r) => setImmediate(r));
    assert.equal(active, 4);
    assert.equal(maxActive, 4);

    // Drain all remaining requests while injecting a10 mid-handoff.
    let p10;
    while (resolvers.size > 0 || p10 === undefined) {
      for (const [k, fn] of [...resolvers.entries()]) {
        resolvers.delete(k);
        fn();
        if (!p10) p10 = server.readAsset("a10.txt");
      }
      await new Promise((r) => setImmediate(r));
    }

    const results = await Promise.all([p1, p2, p3, p4, p5, p6, p7, p8, p9, p10]);
    assert.equal(results.length, 10);
    assert.equal(maxActive, 4);
    assert.equal(active, 0);
  });

  it("enforces case-sensitive containment for WSL2 UNC paths", () => {
    assert.equal(
      isInsideRoot(
        "\\\\wsl.localhost\\Ubuntu\\home\\demo\\repo",
        "\\\\wsl.localhost\\Ubuntu\\home\\demo\\Repo\\secret.txt",
        "win32",
        { caseInsensitive: false }
      ),
      false
    );
    assert.equal(
      isInsideRoot(
        "\\\\wsl.localhost\\Ubuntu\\home\\demo\\repo",
        "\\\\wsl.localhost\\Ubuntu\\home\\demo\\repo\\..\\Repo\\secret.txt",
        "win32",
        { caseInsensitive: false }
      ),
      false
    );
    assert.equal(
      isInsideRoot(
        "\\\\wsl.localhost\\Ubuntu\\home\\demo\\repo",
        "\\\\wsl.localhost\\Ubuntu\\home\\demo\\repo\\docs\\ok.html",
        "win32",
        { caseInsensitive: false }
      ),
      true
    );
    assert.equal(
      isInsideRoot(
        "/home/demo/repo",
        "/home/demo/Repo/secret.txt",
        "linux",
        { caseInsensitive: false }
      ),
      false
    );
  });

  it("rejects truncated remote responses with 502 without caching and propagates pure-POSIX base64 failure", async () => {
    const validBody = Buffer.from("hello world", "utf8");
    let calls = 0;
    let returnValid = false;

    const server = new SessionAssetServer({
      root: "/home/demo/project",
      on: "remote-box",
      hcExecImpl: async () => {
        calls++;
        if (!returnValid) {
          // Claims SIZE:11 but delivers empty base64 body (e.g. truncated/failed pipe)
          return { code: 0, stdout: "SIZE:11\nMTIME:1700000300\n", stderr: "" };
        }
        return {
          code: 0,
          stdout: `SIZE:${validBody.length}\nMTIME:1700000301\n${validBody.toString("base64")}`,
          stderr: ""
        };
      }
    });

    await assert.rejects(
      () => server.readAsset("truncated.txt"),
      (err) => err?.statusCode === 502 && /mismatch|truncated/i.test(err.message)
    );
    assert.equal(calls, 1);

    // Must not have been cached: next call re-fetches and succeeds
    returnValid = true;
    const ok = await server.readAsset("truncated.txt");
    assert.equal(calls, 2);
    assert.equal(ok.body.equals(validBody), true);

    // Pure-POSIX fallback must fail with ERR:IO instead of exit 0 empty body when base64 fails
    if (process.platform !== "win32") {
      const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-posix-b64fail-"));
      const rootDir = path.join(baseDir, "repo");
      const posixBin = path.join(baseDir, "posix-bin");
      fs.mkdirSync(rootDir, { recursive: true });
      fs.mkdirSync(posixBin, { recursive: true });
      fs.writeFileSync(path.join(rootDir, "sample.txt"), "non-empty");
      for (const tool of ["sh", "ls", "wc", "tr", "stat", "readlink", "cat"]) {
        for (const dir of (process.env.PATH || "/usr/bin:/bin").split(":")) {
          const cand = path.join(dir, tool);
          if (fs.existsSync(cand) && !fs.existsSync(path.join(posixBin, tool))) {
            fs.symlinkSync(cand, path.join(posixBin, tool));
            break;
          }
        }
      }
      const failingB64 = path.join(posixBin, "base64");
      fs.writeFileSync(failingB64, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      try {
        const res = await runLocalSh(
          buildRemoteReadScript(),
          [rootDir, "sample.txt"],
          { ...process.env, PATH: posixBin }
        );
        assert.notEqual(res.code, 0, "base64 failure must not exit 0");
        assert.match(res.stderr, /ERR:IO/);
        assert.equal(res.stdout, "");
      } finally {
        fs.rmSync(baseDir, { recursive: true, force: true });
      }
    }
  });

  it("executes POSIX read and stat scripts directly via sh (with python3 and pure-POSIX fallback)", async (t) => {
    if (process.platform === "win32") {
      t.skip("POSIX sh test");
      return;
    }
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-posix-sh-"));
    const rootDir = path.join(baseDir, "repo");
    const subDir = path.join(rootDir, "docs", "báo cáo '2026'");
    fs.mkdirSync(subDir, { recursive: true });
    const targetRel = "docs/báo cáo '2026'/note.html";
    const payload = Buffer.from("<p>Xin chào</p>", "utf8");
    fs.writeFileSync(path.join(rootDir, targetRel), payload);
    const outside = path.join(baseDir, "outside.txt");
    fs.writeFileSync(outside, "NOPE");
    fs.symlinkSync(outside, path.join(rootDir, "bad-link.html"));

    const readScript = buildRemoteReadScript();
    const statScript = buildRemoteStatScript();
    const envModes = [
      { label: "default", env: process.env },
      { label: "no-python3", env: { ...process.env, PATH: "" } }
    ];

    try {
      for (const mode of envModes) {
        if (mode.label === "no-python3") {
          // Expose standard POSIX utils without python3 by symlinking into a temp bin dir.
          const posixBin = path.join(baseDir, "posix-bin");
          fs.mkdirSync(posixBin, { recursive: true });
          for (const tool of ["sh", "ls", "wc", "tr", "stat", "base64", "readlink", "dirname", "basename", "sed", "cat"]) {
            for (const dir of (process.env.PATH || "/usr/bin:/bin").split(":")) {
              const cand = path.join(dir, tool);
              if (fs.existsSync(cand) && !fs.existsSync(path.join(posixBin, tool))) {
                fs.symlinkSync(cand, path.join(posixBin, tool));
                break;
              }
            }
          }
          mode.env = { ...process.env, PATH: posixBin };
        }

        const rOk = await runLocalSh(readScript, [rootDir, targetRel], mode.env);
        assert.equal(rOk.code, 0, `${mode.label} read failed: ${rOk.stderr}`);
        const lines = rOk.stdout.split("\n");
        assert.equal(lines[0], `SIZE:${payload.length}`);
        assert.match(lines[1], /^MTIME:\d+$/);
        const decoded = Buffer.from(lines.slice(2).join("").trim(), "base64");
        assert.equal(decoded.equals(payload), true);

        const sOk = await runLocalSh(statScript, [rootDir, targetRel], mode.env);
        assert.equal(sOk.code, 0, `${mode.label} stat failed: ${sOk.stderr}`);
        assert.match(sOk.stdout, new RegExp(`^SIZE:${payload.length}\\nMTIME:\\d+\\n?$`));

        const rEsc = await runLocalSh(readScript, [rootDir, "bad-link.html"], mode.env);
        assert.notEqual(rEsc.code, 0, `${mode.label} symlink escape must fail`);
        assert.match(rEsc.stderr, /ERR:FORBIDDEN/);

        const rDotDot = await runLocalSh(readScript, [rootDir, "../outside.txt"], mode.env);
        assert.notEqual(rDotDot.code, 0, `${mode.label} dotdot escape must fail`);
        assert.match(rDotDot.stderr, /ERR:FORBIDDEN/);
      }
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });
});

describe("fetchMediaToDisk", () => {
  it("writes PNG/JPG atomically, parses dimensions, skips rewrite on same mtimeKey, and prunes beyond 16 files", async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-media-cache-"));
    const pngBuf = makeTestPng(640, 360);
    const jpgBuf = makeTestJpeg(800, 600);
    let readCount = 0;

    const makeHc = (buf, mtime) => async (_cmd, args) => {
      const script = args[6];
      if (script === buildRemoteStatScript()) {
        return { code: 0, stdout: `SIZE:${buf.length}\nMTIME:${mtime}\n`, stderr: "" };
      }
      readCount++;
      return {
        code: 0,
        stdout: `SIZE:${buf.length}\nMTIME:${mtime}\n${buf.toString("base64")}`,
        stderr: ""
      };
    };

    try {
      const res1 = await fetchMediaToDisk({
        root: "/home/demo/project",
        path: "img/chart.png",
        on: "remote-box",
        cacheDir,
        cachePrefix: "data/my-files-preview",
        hcExecImpl: makeHc(pngBuf, 1700000200)
      });
      assert.equal(res1.width, 640);
      assert.equal(res1.height, 360);
      assert.equal(res1.bytes, pngBuf.length);
      assert.equal(res1.mime, "image/png");
      assert.ok(res1.relPath.startsWith("data/my-files-preview/media-"));
      assert.equal(readCount, 1);

      const fileName1 = path.posix.basename(res1.relPath);
      const written1 = fs.readFileSync(path.join(cacheDir, fileName1));
      assert.equal(written1.equals(pngBuf), true);
      assert.equal(fs.readdirSync(cacheDir).some((n) => n.endsWith(".tmp")), false);

      // Same mtimeKey skips remote body read and rewrite
      const res1Cached = await fetchMediaToDisk({
        root: "/home/demo/project",
        path: "img/chart.png",
        on: "remote-box",
        cacheDir,
        cachePrefix: "data/my-files-preview",
        hcExecImpl: makeHc(pngBuf, 1700000200)
      });
      assert.equal(res1Cached.relPath, res1.relPath);
      assert.equal(res1Cached.width, 640);
      assert.equal(res1Cached.height, 360);
      assert.equal(readCount, 1);

      // JPEG dimensions
      const resJpg = await fetchMediaToDisk({
        root: "/home/demo/project",
        path: "img/photo.jpg",
        on: "remote-box",
        cacheDir,
        cachePrefix: "data/my-files-preview",
        hcExecImpl: makeHc(jpgBuf, 1700000201)
      });
      assert.equal(resJpg.width, 800);
      assert.equal(resJpg.height, 600);
      assert.equal(resJpg.mime, "image/jpeg");

      // Seed 16 older media files so total exceeds 16 after next fetch
      const nowSec = Math.floor(Date.now() / 1000);
      for (let i = 0; i < 16; i++) {
        const name = `media-seed-${String(i).padStart(2, "0")}-1.png`;
        const p = path.join(cacheDir, name);
        fs.writeFileSync(p, pngBuf);
        const t = nowSec - 1000 + i;
        fs.utimesSync(p, t, t);
      }

      await fetchMediaToDisk({
        root: "/home/demo/project",
        path: "img/newest.png",
        on: "remote-box",
        cacheDir,
        cachePrefix: "data/my-files-preview",
        hcExecImpl: makeHc(pngBuf, 1700000202)
      });

      const remaining = fs.readdirSync(cacheDir).filter((n) => n.startsWith("media-") && !n.endsWith(".tmp"));
      assert.equal(remaining.length, 16);
      assert.equal(remaining.includes("media-seed-00-1.png"), false);
      assert.equal(remaining.includes("media-seed-01-1.png"), false);
      assert.equal(remaining.includes("media-seed-02-1.png"), false);
    } finally {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});

function createFakeBrowserController() {
  const created = [];
  const closed = [];
  let closeAllCalls = 0;

  return {
    created,
    closed,
    get closeAllCalls() {
      return closeAllCalls;
    },
    async createPageSession(opts) {
      const record = {
        ...opts,
        navigatedUrls: [],
        reloads: 0,
        zooms: [opts.zoomPercent],
        colorSchemes: [opts.colorScheme],
        policies: [opts.allowExternal],
        resizes: [],
        mouseEvents: [],
        wheelEvents: [],
        keyEvents: [],
        paused: false,
        closed: false,
        blocked: { count: 0, origins: [] },
        history: [],
        historyIndex: -1,
        title: "Fake Title",
        selectedText: "selected sample",
        emitFrame({ data, ext = "png", quality = "lossless", width, height }) {
          opts.onFrame?.({
            seq: 1,
            data,
            ext,
            quality,
            width: width ?? opts.width,
            height: height ?? opts.height
          });
        },
        emitExternalClick(url) {
          opts.onExternalClick?.(url);
        },
        emitMarkdownLink(relPath) {
          opts.onMarkdownLink?.(relPath);
        },
        _relPathFromUrl(url) {
          try {
            const parsed = new URL(url);
            return decodeURIComponent(parsed.pathname).replace(/^\/+/, "");
          } catch {
            return "";
          }
        },
        _meta() {
          const currentPath = this.historyIndex >= 0 ? this.history[this.historyIndex] : "";
          return {
            title: this.title,
            currentPath,
            canGoBack: this.historyIndex > 0,
            canGoForward: this.historyIndex >= 0 && this.historyIndex < this.history.length - 1
          };
        },
        async navigate(url) {
          this.navigatedUrls.push(url);
          const rel = this._relPathFromUrl(url);
          if (this.history[this.historyIndex] !== rel) {
            this.history = this.history.slice(0, this.historyIndex + 1);
            this.history.push(rel);
            this.historyIndex = this.history.length - 1;
          }
          this.title = `Page: ${rel}`;
          const meta = this._meta();
          opts.onMeta?.(meta);
          if (!this.paused) {
            this.emitFrame({ data: makeTestPng(opts.width || 800, opts.height || 600) });
          }
          return meta;
        },
        async reload() {
          this.reloads += 1;
          if (!this.paused) {
            this.emitFrame({ data: makeTestPng(opts.width || 800, opts.height || 600) });
          }
          const meta = this._meta();
          return { title: meta.title, currentPath: meta.currentPath };
        },
        async historyMove(action) {
          if (action === "back" && this.historyIndex > 0) {
            this.historyIndex -= 1;
          } else if (action === "forward" && this.historyIndex < this.history.length - 1) {
            this.historyIndex += 1;
          }
          const meta = this._meta();
          opts.onMeta?.(meta);
          if (!this.paused) {
            this.emitFrame({ data: makeTestPng(opts.width || 800, opts.height || 600) });
          }
          return meta;
        },
        async resize(dims) {
          this.resizes.push(dims);
          opts.width = dims.width ?? opts.width;
          opts.height = dims.height ?? opts.height;
          if (!this.paused) {
            this.emitFrame({ data: makeTestPng(opts.width, opts.height) });
          }
        },
        async dispatchMouse(ev) {
          this.mouseEvents.push(ev);
          return { cursor: "pointer" };
        },
        async dispatchWheel(ev) {
          this.wheelEvents.push(ev);
        },
        async dispatchKey(ev) {
          this.keyEvents.push(ev);
        },
        async copySelection() {
          return this.selectedText;
        },
        setPolicy(allowExternal) {
          this.policies.push(Boolean(allowExternal));
        },
        async setColorScheme(colorScheme) {
          this.colorSchemes.push(colorScheme);
          if (!this.paused) {
            this.emitFrame({ data: makeTestPng(opts.width || 800, opts.height || 600) });
          }
        },
        async setZoom(zoomPercent) {
          this.zooms.push(zoomPercent);
          if (!this.paused) {
            this.emitFrame({ data: makeTestPng(opts.width || 800, opts.height || 600) });
          }
        },
        async pause() {
          this.paused = true;
        },
        async resume() {
          this.paused = false;
          this.emitFrame({ data: makeTestPng(opts.width || 800, opts.height || 600) });
        },
        getBlockedSummary() {
          return { count: this.blocked.count, origins: [...this.blocked.origins] };
        },
        async close() {
          if (this.closed) return;
          this.closed = true;
          closed.push(record);
        }
      };
      created.push(record);
      return record;
    },
    async closeAll() {
      closeAllCalls += 1;
      for (const rec of created) {
        await rec.close();
      }
    }
  };
}

describe("html-preview-daemon", () => {
  it("rejects missing or invalid Bearer tokens with 401 on all control routes", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-daemon-auth-"));
    const lockfilePath = path.join(tmpDir, "daemon.json");
    const framesDir = path.join(tmpDir, "frames");
    const fakeBrowser = createFakeBrowserController();

    const daemon = await startPreviewDaemon({
      lockfilePath,
      framesDir,
      browserController: fakeBrowser,
      idleTimeoutMs: 60_000
    });

    const routes = [
      ["GET", "/health"],
      ["POST", "/session/open"],
      ["POST", "/session/s1/resize"],
      ["POST", "/session/s1/mouse"],
      ["POST", "/session/s1/wheel"],
      ["POST", "/session/s1/key"],
      ["POST", "/session/s1/copy"],
      ["POST", "/session/s1/zoom"],
      ["POST", "/session/s1/theme"],
      ["POST", "/session/s1/navigate"],
      ["POST", "/session/s1/policy"],
      ["POST", "/session/s1/reload"],
      ["POST", "/session/s1/pause"],
      ["POST", "/session/s1/resume"],
      ["GET", "/session/s1/next-frame?after=0&timeout=10"],
      ["POST", "/session/s1/stat"],
      ["POST", "/session/s1/mark-external-browser"],
      ["POST", "/session/s1/close"],
      ["POST", "/media/fetch"],
      ["POST", "/shutdown"]
    ];

    try {
      for (const [method, route] of routes) {
        const resMissing = await fetch(`http://127.0.0.1:${daemon.port}${route}`, {
          method,
          headers: method === "POST" ? { "Content-Type": "application/json" } : {},
          body: method === "POST" ? "{}" : undefined
        });
        assert.equal(resMissing.status, 401, `Missing token should 401 for ${method} ${route}`);

        const resWrong = await fetch(`http://127.0.0.1:${daemon.port}${route}`, {
          method,
          headers: {
            Authorization: "Bearer wrong-token",
            ...(method === "POST" ? { "Content-Type": "application/json" } : {})
          },
          body: method === "POST" ? "{}" : undefined
        });
        assert.equal(resWrong.status, 401, `Wrong token should 401 for ${method} ${route}`);
      }
    } finally {
      await daemon.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("writes frames atomically as s<id>-f<seq>.(png|jpg) and keeps only rolling 16-frame window", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-daemon-frames-"));
    const rootDir = path.join(tmpDir, "site");
    fs.mkdirSync(rootDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, "index.html"), "<h1>Frames</h1>");

    const lockfilePath = path.join(tmpDir, "daemon.json");
    const framesDir = path.join(tmpDir, "frames");
    const fakeBrowser = createFakeBrowserController();

    const daemon = await startPreviewDaemon({
      lockfilePath,
      framesDir,
      browserController: fakeBrowser,
      idleTimeoutMs: 60_000
    });
    const client = createHtmlPreviewClient({ port: daemon.port, token: daemon.token });

    try {
      const opened = await client.openSession({
        root: rootDir,
        path: "index.html",
        width: 400,
        height: 300,
        dpr: 1,
        allowExternal: false
      });
      assert.equal(opened.sessionId, "s1");
      assert.match(opened.framePath, /^data\/my-files-preview\/s1-f1\.png$/);

      const page = fakeBrowser.created[0];
      const jpg = makeTestJpeg(400, 300);
      const png = makeTestPng(400, 300);
      for (let i = 0; i < 15; i++) {
        page.emitFrame({ data: jpg, ext: "jpg", quality: "fast" });
      }
      page.emitFrame({ data: png, ext: "png", quality: "lossless" });
      page.emitFrame({ data: png, ext: "png", quality: "lossless" });

      const frame = await client.nextFrame("s1", { after: 17, timeout: 1000 });
      assert.equal(frame.changed, true);
      assert.equal(frame.seq, 18);
      assert.equal(frame.quality, "lossless");
      assert.equal(frame.framePath, "data/my-files-preview/s1-f18.png");

      // Give async unlink a tick if still completing.
      await new Promise((r) => setTimeout(r, 30));
      const files = fs.readdirSync(framesDir).sort((a, b) => {
        const na = Number(/-f(\d+)\./.exec(a)?.[1] || 0);
        const nb = Number(/-f(\d+)\./.exec(b)?.[1] || 0);
        return na - nb;
      });
      assert.equal(files.some((n) => n.endsWith(".tmp")), false);
      assert.equal(files.length, 16);
      assert.deepEqual(files.slice(0, 2), ["s1-f3.jpg", "s1-f4.jpg"]);
      assert.deepEqual(files.slice(-2), ["s1-f17.png", "s1-f18.png"]);

      await daemon.close();
      const afterShutdown = fs.existsSync(framesDir) ? fs.readdirSync(framesDir) : [];
      assert.deepEqual(afterShutdown, []);
    } finally {
      await daemon.close().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("hibernates oldest idle session at maxActiveSessions=6 and transparently resumes s1", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-daemon-hib-"));
    const rootDir = path.join(tmpDir, "site");
    fs.mkdirSync(rootDir, { recursive: true });
    for (let i = 1; i <= 7; i++) {
      fs.writeFileSync(path.join(rootDir, `p${i}.html`), `<h1>Page ${i}</h1>`);
    }
    fs.writeFileSync(path.join(rootDir, "p1-sub.html"), "<h1>Page 1 Sub</h1>");

    const lockfilePath = path.join(tmpDir, "daemon.json");
    const framesDir = path.join(tmpDir, "frames");
    const fakeBrowser = createFakeBrowserController();

    const daemon = await startPreviewDaemon({
      lockfilePath,
      framesDir,
      maxActiveSessions: 6,
      browserController: fakeBrowser,
      idleTimeoutMs: 60_000
    });
    const client = createHtmlPreviewClient({ port: daemon.port, token: daemon.token });

    try {
      const openedIds = [];
      for (let i = 1; i <= 6; i++) {
        const res = await client.openSession({
          root: rootDir,
          path: `p${i}.html`,
          width: 400,
          height: 300,
          dpr: 1,
          allowExternal: false
        });
        openedIds.push(res.sessionId);
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.deepEqual(openedIds, ["s1", "s2", "s3", "s4", "s5", "s6"]);

      // Mutate s1 metadata (history, zoom, theme) before touching s2..s6 so s1 stays oldest.
      await client.navigate("s1", { action: "path", path: "p1-sub.html" });
      await client.zoom("s1", 150);
      await client.theme("s1", "dark");
      await new Promise((r) => setTimeout(r, 5));

      for (const sid of ["s2", "s3", "s4", "s5", "s6"]) {
        await client.mouse(sid, { type: "move", x: 1, y: 1 });
        await new Promise((r) => setTimeout(r, 5));
      }

      const healthBefore = await client.health();
      assert.equal(healthBefore.activeSessions, 6);

      // Opening s7 must hibernate s1 (oldest idle) and retain activeSessions === 6.
      const s7 = await client.openSession({
        root: rootDir,
        path: "p7.html",
        width: 400,
        height: 300,
        dpr: 1,
        allowExternal: false
      });
      assert.equal(s7.sessionId, "s7");
      assert.equal(fakeBrowser.created[0].closed, true, "s1 CDP page must be closed when hibernated");

      const healthAfter7 = await client.health();
      assert.equal(healthAfter7.activeSessions, 6);

      const s1Poll = await client.nextFrame("s1", { after: 999, timeout: 1000 });
      assert.equal(s1Poll.hibernated, true);
      assert.equal(s1Poll.changed, false);
      assert.equal(s1Poll.currentPath, "p1-sub.html");
      assert.equal(s1Poll.canGoBack, true);

      // Resuming s1 re-creates its page with retained metadata and hibernates s2 (next oldest).
      const resumed = await client.resume("s1");
      assert.equal(resumed.ok, true);
      assert.equal(resumed.currentPath, "p1-sub.html");
      assert.equal(resumed.canGoBack, true);
      assert.ok(resumed.seq > s1Poll.seq, "seq must advance monotonically across hibernation");

      const recreated = fakeBrowser.created[fakeBrowser.created.length - 1];
      assert.equal(recreated.sessionId, "s1");
      assert.equal(recreated.zoomPercent, 150);
      assert.equal(recreated.colorScheme, "dark");
      assert.ok(recreated.navigatedUrls[0].endsWith("/p1-sub.html"));

      assert.equal(fakeBrowser.created[1].closed, true, "s2 CDP page must be closed when s1 resumes");
      const healthAfterResume = await client.health();
      assert.equal(healthAfterResume.activeSessions, 6);

      // Back navigation after resume uses retained history.
      const back = await client.navigate("s1", { action: "back" });
      assert.equal(back.ok, true);
      assert.equal(back.currentPath, "p1.html");
      assert.equal(back.canGoForward, true);
    } finally {
      await daemon.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("extends idle grace on mark-external-browser while expiring regular idle sessions", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-daemon-grace-"));
    const rootDir = path.join(tmpDir, "site");
    fs.mkdirSync(rootDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, "a.html"), "<h1>A</h1>");
    fs.writeFileSync(path.join(rootDir, "b.html"), "<h1>B</h1>");

    const lockfilePath = path.join(tmpDir, "daemon.json");
    const framesDir = path.join(tmpDir, "frames");
    const fakeBrowser = createFakeBrowserController();

    const daemon = await startPreviewDaemon({
      lockfilePath,
      framesDir,
      browserController: fakeBrowser,
      idleTimeoutMs: 500,
      browserGraceMs: 3000
    });
    const client = createHtmlPreviewClient({ port: daemon.port, token: daemon.token });

    try {
      const s1 = await client.openSession({ root: rootDir, path: "a.html", width: 320, height: 240, dpr: 1 });
      const s2 = await client.openSession({ root: rootDir, path: "b.html", width: 320, height: 240, dpr: 1 });
      const marked = await client.markExternalBrowser(s2.sessionId);
      assert.equal(marked.ok, true);
      assert.equal(marked.previewUrl, s2.previewUrl);
      assert.equal(marked.expiresInMs, 3000);

      // After idleTimeoutMs passes (but well before browserGraceMs), s1 is closed while s2 stays alive.
      await new Promise((r) => setTimeout(r, 800));
      assert.equal(fakeBrowser.created[0].closed, true, "regular idle session s1 should expire");
      assert.equal(fakeBrowser.created[1].closed, false, "external-browser session s2 should stay alive");

      const h = await client.health();
      assert.equal(h.activeSessions, 1);

      const s1Closed = await client.stat(s1.sessionId).catch((err) => err);
      assert.ok(s1Closed instanceof Error && s1Closed.status === 404);
    } finally {
      await daemon.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("closes external-browser asset URLs immediately on session close and daemon shutdown by default", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-daemon-no-grace-"));
    const rootDir = path.join(tmpDir, "site");
    fs.mkdirSync(rootDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, "a.html"), "<h1>A</h1>");
    fs.writeFileSync(path.join(rootDir, "b.html"), "<h1>B</h1>");

    const lockfilePath = path.join(tmpDir, "daemon.json");
    const framesDir = path.join(tmpDir, "frames");
    const fakeBrowser = createFakeBrowserController();

    const daemon = await startPreviewDaemon({
      lockfilePath,
      framesDir,
      browserController: fakeBrowser,
      idleTimeoutMs: 60_000
    });
    const client = createHtmlPreviewClient({ port: daemon.port, token: daemon.token });

    try {
      const s1 = await client.openSession({ root: rootDir, path: "a.html", width: 320, height: 240, dpr: 1 });
      const s2 = await client.openSession({ root: rootDir, path: "b.html", width: 320, height: 240, dpr: 1 });

      const m1 = await client.markExternalBrowser(s1.sessionId);
      const m2 = await client.markExternalBrowser(s2.sessionId);
      assert.equal(m1.expiresInMs, 0);
      assert.equal(m2.expiresInMs, 0);

      const res1 = await fetch(s1.previewUrl);
      assert.equal(res1.status, 200);
      await res1.text();

      await client.close(s1.sessionId);
      await assert.rejects(() => fetch(s1.previewUrl));
      assert.equal(fakeBrowser.created[0].closed, true);

      const res2 = await fetch(s2.previewUrl);
      assert.equal(res2.status, 200);
      await res2.text();

      await client.shutdown(true);
      await new Promise((r) => setTimeout(r, 150));
      await assert.rejects(() => fetch(s2.previewUrl));
      assert.equal(fakeBrowser.created[1].closed, true);
      assert.equal(fs.existsSync(lockfilePath), false);
      const leftoverFrames = fs.existsSync(framesDir) ? fs.readdirSync(framesDir) : [];
      assert.deepEqual(leftoverFrames, []);
    } finally {
      await daemon.close().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports all control endpoints, AbortSignal, media fetch, and --ensure lockfile CLI", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-daemon-api-"));
    const rootDir = path.join(tmpDir, "site");
    fs.mkdirSync(rootDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, "index.html"), "<h1>Index</h1>");
    fs.writeFileSync(path.join(rootDir, "other.html"), "<h1>Other</h1>");
    fs.writeFileSync(path.join(rootDir, "pic.png"), makeTestPng(32, 16));

    const lockfilePath = path.join(tmpDir, "daemon.json");
    const framesDir = path.join(tmpDir, "frames");
    const fakeBrowser = createFakeBrowserController();

    const daemon = await startPreviewDaemon({
      lockfilePath,
      framesDir,
      browserController: fakeBrowser,
      idleTimeoutMs: 60_000
    });
    const client = createHtmlPreviewClient({ port: daemon.port, token: daemon.token });

    try {
      const opened = await client.openSession({
        root: rootDir,
        path: "index.html",
        width: 500,
        height: 400,
        dpr: 1,
        allowExternal: false
      });
      const id = opened.sessionId;
      assert.equal(opened.colorScheme, "light");
      assert.equal(opened.zoomPercent, 100);

      const resized = await client.resize(id, { width: 640, height: 480, dpr: 2 });
      assert.equal(resized.ok, true);
      assert.equal(resized.width, 640);
      assert.equal(resized.height, 480);

      const mouseRes = await client.mouse(id, { type: "down", button: "left", buttons: 1, x: 10, y: 20, clickCount: 1, modifiers: 0 });
      assert.equal(mouseRes.cursor, "pointer");

      assert.deepEqual(await client.wheel(id, { x: 10, y: 20, deltaX: 0, deltaY: 120, modifiers: 0 }), { ok: true });
      assert.deepEqual(await client.key(id, { type: "down", key: "a", code: "KeyA", text: "a", modifiers: 0 }), { ok: true, consumed: false });
      assert.deepEqual(await client.copy(id), { ok: true, text: "selected sample" });

      const zoomed = await client.zoom(id, 125);
      assert.equal(zoomed.zoomPercent, 125);

      const themed = await client.theme(id, "dark");
      assert.equal(themed.colorScheme, "dark");

      const policy = await client.policy(id, true);
      assert.equal(policy.allowExternal, true);

      const navMd = await client.navigate(id, { action: "path", path: "README.md" });
      assert.equal(navMd.markdownPath, "README.md");

      const navOther = await client.navigate(id, { action: "path", path: "other.html" });
      assert.equal(navOther.currentPath, "other.html");
      assert.equal(navOther.canGoBack, true);

      // Simulate external click and markdown link surfaced on next-frame.
      const page = fakeBrowser.created[0];
      page.emitExternalClick("https://example.org/help");
      const extPoll = await client.nextFrame(id, { after: navOther.seq, timeout: 1000 });
      assert.equal(extPoll.externalClickUrl, "https://example.org/help");

      page.emitMarkdownLink("docs/guide.md");
      const mdPoll = await client.nextFrame(id, { after: navOther.seq, timeout: 1000 });
      assert.equal(mdPoll.markdownPath, "docs/guide.md");

      // AbortSignal cancels long-polling nextFrame cleanly.
      const ac = new AbortController();
      const pendingPoll = client.nextFrame(id, { after: navOther.seq, timeout: 20_000, signal: ac.signal });
      setTimeout(() => ac.abort(), 30);
      await assert.rejects(() => pendingPoll, /abort/i);

      // stat detects on-disk modification.
      const s1 = await client.stat(id);
      assert.equal(s1.ok, true);
      assert.equal(s1.changed, false);
      fs.writeFileSync(path.join(rootDir, "other.html"), "<h1>Other Modified Longer</h1>");
      const s2 = await client.stat(id);
      assert.equal(s2.changed, true);

      const reloaded = await client.reload(id, { clearCache: true });
      assert.equal(reloaded.ok, true);

      assert.deepEqual(await client.pause(id), { ok: true, hibernated: false });
      const resumed = await client.resume(id);
      assert.equal(resumed.ok, true);

      const media = await client.fetchMedia({ root: rootDir, path: "pic.png" });
      assert.equal(media.width, 32);
      assert.equal(media.height, 16);
      assert.equal(media.mime, "image/png");

      assert.deepEqual(await client.close(id), { ok: true });
      assert.equal(fakeBrowser.created[0].closed, true);
    } finally {
      await daemon.close();
    }

    // Verify CLI --ensure spawns detached daemon, writes 0600 lockfile, and reuses on second call.
    const cliLock = path.join(tmpDir, "cli-daemon.json");
    const scriptPath = fileURLToPath(new URL("./html-preview-daemon.mjs", import.meta.url));
    const runEnsure = () =>
      new Promise((resolve, reject) => {
        execFile(process.execPath, [scriptPath, "--ensure", cliLock], { timeout: 10_000 }, (err, stdout, stderr) => {
          if (err) reject(new Error(stderr || err.message));
          else resolve(JSON.parse(stdout.trim()));
        });
      });

    let info1 = null;
    try {
      info1 = await runEnsure();
      assert.equal(info1.version, DAEMON_VERSION);
      assert.ok(info1.pid > 0 && info1.port > 0 && info1.token);

      if (process.platform !== "win32") {
        const mode = fs.statSync(cliLock).mode & 0o777;
        assert.equal(mode, 0o600);
      }

      const info2 = await runEnsure();
      assert.equal(info2.pid, info1.pid);
      assert.equal(info2.token, info1.token);

      const cliClient = createHtmlPreviewClient({ port: info1.port, token: info1.token });
      const h = await cliClient.health();
      assert.equal(h.ok, true);
      assert.equal(h.version, DAEMON_VERSION);
      assert.deepEqual(await cliClient.shutdown(true), { ok: true });
    } finally {
      if (info1?.pid) {
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline) {
          try {
            process.kill(info1.pid, 0);
          } catch (err) {
            if (err?.code === "ESRCH") break;
            break;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        try {
          process.kill(info1.pid);
        } catch {
          // already shut down
        }
      }
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("opens a factory.html-like fixture, clicks presets, drags range past right edge, copies selection, and cleans frames on shutdown", async (t) => {
    const browserPath = findBrowserBinary();
    if (!browserPath) {
      t.skip("No local Chromium browser binary available");
      return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-daemon-e2e-"));
    const rootDir = path.join(tmpDir, "site");
    fs.mkdirSync(rootDir, { recursive: true });
    const fixtureHtml = `<!doctype html>
<html lang="vi">
<head><meta charset="utf-8"><title>Factory Fixture</title></head>
<body style="margin:0;padding:16px;font-family:sans-serif">
  <h1 id="headline">Scenario: Default</h1>
  <button id="btnA" type="button">A · Bán ít hơn 10%</button>
  <button id="btnB" type="button">B · Giảm giá 10%</button>
  <div style="margin-top:16px">
    <input id="slider" type="range" min="0" max="100" value="20" style="width:200px">
    <span id="sliderVal">20</span>
  </div>
  <p id="copyTarget">Copyable KPI text</p>
  <script>
    const headline = document.getElementById("headline");
    const slider = document.getElementById("slider");
    const sliderVal = document.getElementById("sliderVal");
    document.getElementById("btnA").addEventListener("click", () => {
      headline.textContent = "Scenario: A";
      slider.value = "10";
      sliderVal.textContent = "10";
    });
    document.getElementById("btnB").addEventListener("click", () => {
      headline.textContent = "Scenario: B";
      slider.value = "50";
      sliderVal.textContent = "50";
    });
    slider.addEventListener("input", () => {
      sliderVal.textContent = slider.value;
    });
  </script>
</body>
</html>`;
    fs.writeFileSync(path.join(rootDir, "factory.html"), fixtureHtml, "utf8");

    const lockfilePath = path.join(tmpDir, "daemon.json");
    const framesDir = path.join(tmpDir, "frames");
    const realController = new BrowserController({ frameDir: null, browserStartupTimeoutMs: 45_000 });
    const daemon = await startPreviewDaemon({
      lockfilePath,
      framesDir,
      browserController: realController,
      idleTimeoutMs: 60_000
    });
    const client = createHtmlPreviewClient({ port: daemon.port, token: daemon.token });

    try {
      const opened = await client.openSession({
        root: rootDir,
        path: "factory.html",
        width: 800,
        height: 600,
        dpr: 1,
        allowExternal: false
      });
      const id = opened.sessionId;
      const initialBytes = fs.readFileSync(path.join(framesDir, path.posix.basename(opened.framePath)));
      assert.ok(initialBytes.length > 0);
      assert.match(opened.framePath, /\.png$/);

      const page = [...realController._sessions][0];
      const getRect = (sel) =>
        page._eval(
          `(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`
        );

      const clickSelector = async (sel) => {
        const r = await getRect(sel);
        const cx = Math.round(r.x + r.w / 2);
        const cy = Math.round(r.y + r.h / 2);
        await client.mouse(id, { type: "down", button: "left", buttons: 1, x: cx, y: cy, clickCount: 1, modifiers: 0 });
        await client.mouse(id, { type: "up", button: "left", buttons: 0, x: cx, y: cy, clickCount: 1, modifiers: 0 });
      };

      await clickSelector("#btnA");
      assert.equal(await page._eval(`document.getElementById("headline").textContent`), "Scenario: A");
      await clickSelector("#btnB");
      assert.equal(await page._eval(`document.getElementById("headline").textContent`), "Scenario: B");

      // Drag slider well past its right edge.
      const sr = await getRect("#slider");
      const startX = Math.round(sr.x + sr.w * 0.25);
      const midY = Math.round(sr.y + sr.h / 2);
      const pastRightX = Math.round(sr.x + sr.w + 80);
      await client.mouse(id, { type: "down", button: "left", buttons: 1, x: startX, y: midY, clickCount: 1, modifiers: 0 });
      await client.mouse(id, { type: "move", button: "left", buttons: 1, x: pastRightX, y: midY, clickCount: 1, modifiers: 0 });
      await client.mouse(id, { type: "up", button: "left", buttons: 0, x: pastRightX, y: midY, clickCount: 1, modifiers: 0 });

      assert.equal(await page._eval(`document.getElementById("slider").value`), "100");
      assert.equal(await page._eval(`document.getElementById("sliderVal").textContent`), "100");

      const updated = await client.nextFrame(id, { after: opened.seq, timeout: 3000 });
      assert.equal(updated.changed, true);
      const updatedBytes = fs.readFileSync(path.join(framesDir, path.posix.basename(updated.framePath)));
      assert.equal(updatedBytes.equals(initialBytes), false, "frame bytes must change after interaction");

      await page._eval(`(() => { const range = document.createRange(); range.selectNodeContents(document.getElementById("copyTarget")); const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range); })()`);
      const copied = await client.copy(id);
      assert.equal(copied.text, "Copyable KPI text");

      await daemon.close();
      const leftover = fs.existsSync(framesDir) ? fs.readdirSync(framesDir) : [];
      assert.deepEqual(leftover, []);
    } finally {
      await daemon.close().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("never exposes new seq with stale framePath while frame write is in flight", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-daemon-seq-"));
    const rootDir = path.join(tmpDir, "site");
    fs.mkdirSync(rootDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, "index.html"), "<h1>Seq</h1>");

    const lockfilePath = path.join(tmpDir, "daemon.json");
    const framesDir = path.join(tmpDir, "frames");
    const fakeBrowser = createFakeBrowserController();

    const daemon = await startPreviewDaemon({
      lockfilePath,
      framesDir,
      browserController: fakeBrowser,
      idleTimeoutMs: 60_000
    });
    const client = createHtmlPreviewClient({ port: daemon.port, token: daemon.token });

    const origRename = fs.promises.rename;
    let releaseRename = null;
    let renameEntered = null;
    let gateActive = false;

    try {
      const opened = await client.openSession({
        root: rootDir,
        path: "index.html",
        width: 400,
        height: 300,
        dpr: 1
      });
      assert.equal(opened.seq, 1);
      assert.equal(opened.framePath, "data/my-files-preview/s1-f1.png");

      const renameEnteredPromise = new Promise((resolve) => {
        renameEntered = resolve;
      });
      const releasePromise = new Promise((resolve) => {
        releaseRename = resolve;
      });

      gateActive = true;
      fs.promises.rename = async (src, dst) => {
        if (gateActive && typeof dst === "string" && dst.endsWith("s1-f2.png")) {
          renameEntered();
          await releasePromise;
        }
        return origRename.call(fs.promises, src, dst);
      };

      const page = fakeBrowser.created[0];
      page.emitFrame({ data: makeTestPng(400, 300), ext: "png", quality: "lossless" });
      await renameEnteredPromise;

      // Wake next-frame via metadata change while s1-f2.png rename is still blocked.
      page.opts?.onMeta?.({ title: "Mid-write title" });
      const midPoll = await client.nextFrame("s1", { after: 1, timeout: 0 });
      assert.equal(midPoll.seq, 1, "seq must not increment before rename completes");
      assert.equal(midPoll.framePath, "data/my-files-preview/s1-f1.png");

      const pendingFrame = client.nextFrame("s1", { after: 1, timeout: 2000 });
      releaseRename();
      const committed = await pendingFrame;
      assert.equal(committed.changed, true);
      assert.equal(committed.seq, 2);
      assert.equal(committed.framePath, "data/my-files-preview/s1-f2.png");
      assert.equal(fs.existsSync(path.join(framesDir, "s1-f2.png")), true);
    } finally {
      gateActive = false;
      releaseRename?.();
      fs.promises.rename = origRename;
      await daemon.close().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("aborts in-flight /session/open cleanly when daemon.close() races shutdown", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-daemon-shutdown-race-"));
    const rootDir = path.join(tmpDir, "site");
    fs.mkdirSync(rootDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, "index.html"), "<h1>Race</h1>");

    const lockfilePath = path.join(tmpDir, "daemon.json");
    const framesDir = path.join(tmpDir, "frames");
    const fakeBrowser = createFakeBrowserController();

    let jailStarted;
    let releaseJail;
    const jailStartedPromise = new Promise((resolve) => {
      jailStarted = resolve;
    });
    const jailGate = new Promise((resolve) => {
      releaseJail = resolve;
    });

    const daemon = await startPreviewDaemon({
      lockfilePath,
      framesDir,
      browserController: fakeBrowser,
      idleTimeoutMs: 60_000,
      hcExecImpl: async () => {
        jailStarted();
        await jailGate;
        return { code: 0, stdout: rootDir, stderr: "" };
      }
    });
    const client = createHtmlPreviewClient({ port: daemon.port, token: daemon.token });

    try {
      const openPromise = client.openSession({
        root: rootDir,
        path: "index.html",
        width: 400,
        height: 300,
        dpr: 1
      });
      await jailStartedPromise;

      const closePromise = daemon.close();
      releaseJail();

      await assert.rejects(() => openPromise, (err) => err instanceof Error && (err.status === 503 || /shutting down|fetch failed/i.test(err.message)));
      await closePromise;
      assert.equal(fakeBrowser.created.length, 0, "must not launch a CDP page after shutdown started");
    } finally {
      releaseJail?.();
      await daemon.close().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rolls back hibernated state if page.navigate fails during resume", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-daemon-rollback-"));
    const rootDir = path.join(tmpDir, "site");
    fs.mkdirSync(rootDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, "p1.html"), "<h1>P1</h1>");
    fs.writeFileSync(path.join(rootDir, "p2.html"), "<h1>P2</h1>");

    const lockfilePath = path.join(tmpDir, "daemon.json");
    const framesDir = path.join(tmpDir, "frames");
    const baseFake = createFakeBrowserController();
    let failNextNavigate = false;

    const flakyBrowser = {
      created: baseFake.created,
      closed: baseFake.closed,
      async createPageSession(opts) {
        const page = await baseFake.createPageSession(opts);
        const origNav = page.navigate.bind(page);
        page.navigate = async (url) => {
          if (failNextNavigate) {
            failNextNavigate = false;
            throw new Error("Simulated navigation failure");
          }
          return origNav(url);
        };
        return page;
      },
      closeAll: () => baseFake.closeAll()
    };

    const daemon = await startPreviewDaemon({
      lockfilePath,
      framesDir,
      maxActiveSessions: 1,
      browserController: flakyBrowser,
      idleTimeoutMs: 60_000
    });
    const client = createHtmlPreviewClient({ port: daemon.port, token: daemon.token });

    try {
      await client.openSession({ root: rootDir, path: "p1.html", width: 320, height: 240, dpr: 1 });
      await client.openSession({ root: rootDir, path: "p2.html", width: 320, height: 240, dpr: 1 });

      // s1 is hibernated; force navigate failure during resume.
      failNextNavigate = true;
      await assert.rejects(() => client.resume("s1"), /Simulated navigation failure/);

      const failedPage = flakyBrowser.created[2];
      assert.equal(failedPage.closed, true, "failed revived page must be closed");

      const pollAfterFail = await client.nextFrame("s1", { after: 0, timeout: 1000 });
      assert.equal(pollAfterFail.hibernated, true, "s1 must remain hibernated after failed resume");

      // Subsequent resume succeeds cleanly.
      const recovered = await client.resume("s1");
      assert.equal(recovered.ok, true);
      assert.equal(recovered.currentPath, "p1.html");
    } finally {
      await daemon.close().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("preserves queued extras while hibernated and ignores passive polls and 404s for idle expiry", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-daemon-poll-idle-"));
    const rootDir = path.join(tmpDir, "site");
    fs.mkdirSync(rootDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, "p1.html"), "<h1>P1</h1>");
    fs.writeFileSync(path.join(rootDir, "p2.html"), "<h1>P2</h1>");

    const lockfilePath = path.join(tmpDir, "daemon.json");
    const framesDir = path.join(tmpDir, "frames");
    const fakeBrowser = createFakeBrowserController();

    const daemon = await startPreviewDaemon({
      lockfilePath,
      framesDir,
      maxActiveSessions: 1,
      browserController: fakeBrowser,
      idleTimeoutMs: 900,
      browserGraceMs: 900
    });
    const client = createHtmlPreviewClient({ port: daemon.port, token: daemon.token });

    try {
      const s1 = await client.openSession({ root: rootDir, path: "p1.html", width: 320, height: 240, dpr: 1 });
      // Queue external click on s1, then hibernate s1 by opening s2.
      fakeBrowser.created[0].emitExternalClick("https://example.org/queued");
      await client.openSession({ root: rootDir, path: "p2.html", width: 320, height: 240, dpr: 1 });

      // Polling hibernated s1 must report hibernated:true without dropping queued externalClickUrl.
      const hibPoll = await client.nextFrame(s1.sessionId, { after: s1.seq, timeout: 100 });
      assert.equal(hibPoll.hibernated, true);
      assert.equal(hibPoll.externalClickUrl, undefined);

      const resumed = await client.resume(s1.sessionId);
      assert.equal(resumed.ok, true);
      const afterResumePoll = await client.nextFrame(s1.sessionId, { after: resumed.seq, timeout: 500 });
      assert.equal(afterResumePoll.externalClickUrl, "https://example.org/queued");

      // Repeated passive next-frame polls + 404 hits must NOT keep s1 alive past idleTimeoutMs.
      let expiredEarly = false;
      for (let i = 0; i < 8; i++) {
        await client.nextFrame(s1.sessionId, { after: afterResumePoll.seq, timeout: 20 }).catch((err) => {
          if (err?.status === 404 || (fakeBrowser.created[2]?.closed && /fetch failed/i.test(String(err?.message)))) {
            expiredEarly = true;
            return null;
          }
          throw err;
        });
        if (expiredEarly) break;
        const nf = await fetch(`http://127.0.0.1:${daemon.port}/does-not-exist`, {
          headers: { Authorization: `Bearer ${daemon.token}` }
        }).catch((err) => {
          if (fakeBrowser.created[2]?.closed && /fetch failed/i.test(String(err?.message))) {
            expiredEarly = true;
            return null;
          }
          throw err;
        });
        if (expiredEarly) break;
        assert.equal(nf.status, 404);
        await new Promise((r) => setTimeout(r, 180));
      }

      assert.equal(fakeBrowser.created[2]?.closed, true, "resumed s1 must expire despite passive polls and 404s");
      const gone = expiredEarly ? { status: 404 } : await client.stat(s1.sessionId).catch((err) => err);
      const isGone = gone?.status === 404 || (fakeBrowser.created[2]?.closed && /fetch failed/i.test(String(gone?.message)));
      assert.equal(isGone, true, "passive polls and 404s must not extend idle expiry");
    } finally {
      await daemon.close().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("deduplicates concurrent ensurePreviewDaemon callers so only one daemon spawns", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-daemon-ensure-race-"));
    const lockfilePath = path.join(tmpDir, "daemon.json");
    const framesDir = path.join(tmpDir, "frames");
    const fakeBrowser = createFakeBrowserController();
    let spawnCount = 0;
    let spawnedDaemon = null;

    const spawnDaemon = async (lp, fd) => {
      spawnCount += 1;
      await new Promise((r) => setTimeout(r, 120));
      spawnedDaemon = await startPreviewDaemon({
        lockfilePath: lp,
        framesDir: fd,
        browserController: fakeBrowser,
        idleTimeoutMs: 60_000
      });
    };

    try {
      const [info1, info2] = await Promise.all([
        ensurePreviewDaemon(lockfilePath, { framesDir, spawnDaemon, timeoutMs: 5000 }),
        ensurePreviewDaemon(lockfilePath, { framesDir, spawnDaemon, timeoutMs: 5000 })
      ]);

      assert.equal(spawnCount, 1, "concurrent --ensure callers must spawn only one daemon");
      assert.equal(info1.pid, spawnedDaemon.pid);
      assert.equal(info1.port, spawnedDaemon.port);
      assert.equal(info1.token, spawnedDaemon.token);
      assert.deepEqual(info2, info1);
      assert.equal(fs.existsSync(`${lockfilePath}.starting`), false, "startup sentinel must be cleaned up");
    } finally {
      await spawnedDaemon?.close().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("serializes concurrent /mouse requests strictly in FIFO order per session", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-daemon-mouse-fifo-"));
    const rootDir = path.join(tmpDir, "site");
    fs.mkdirSync(rootDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, "index.html"), "<h1>FIFO</h1>");

    const lockfilePath = path.join(tmpDir, "daemon.json");
    const framesDir = path.join(tmpDir, "frames");
    const baseFake = createFakeBrowserController();
    const events = [];
    let releaseFirst;
    const firstEntered = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    let unblockFirst;
    const firstGate = new Promise((resolve) => {
      unblockFirst = resolve;
    });

    const fifoBrowser = {
      created: baseFake.created,
      closed: baseFake.closed,
      async createPageSession(opts) {
        const page = await baseFake.createPageSession(opts);
        page.dispatchMouse = async (body) => {
          events.push(`start:${body.type}:${body.x}`);
          if (body.x === 10) {
            releaseFirst();
            await firstGate;
          }
          events.push(`end:${body.type}:${body.x}`);
          return { cursor: "default" };
        };
        return page;
      },
      closeAll: () => baseFake.closeAll()
    };

    const daemon = await startPreviewDaemon({
      lockfilePath,
      framesDir,
      browserController: fifoBrowser,
      idleTimeoutMs: 60_000
    });
    const client = createHtmlPreviewClient({ port: daemon.port, token: daemon.token });

    try {
      const opened = await client.openSession({ root: rootDir, path: "index.html", width: 320, height: 240, dpr: 1 });
      const p1 = client.mouse(opened.sessionId, { type: "down", button: "left", buttons: 1, x: 10, y: 10 });
      await firstEntered;
      const p2 = client.mouse(opened.sessionId, { type: "move", button: "left", buttons: 1, x: 20, y: 10 });
      const p3 = client.mouse(opened.sessionId, { type: "up", button: "left", buttons: 0, x: 30, y: 10 });
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(events, ["start:down:10"], "subsequent mouse requests must wait for earlier request");
      unblockFirst();
      await Promise.all([p1, p2, p3]);
      assert.deepEqual(events, [
        "start:down:10",
        "end:down:10",
        "start:move:20",
        "end:move:20",
        "start:up:30",
        "end:up:30"
      ]);
    } finally {
      unblockFirst?.();
      await daemon.close().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("returns 503 MERMAID_UNAVAILABLE when opening .mmd or .md with invalid HERDR_MERMAID_JS", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-daemon-mm-503-"));
    const rootDir = path.join(tmpDir, "site");
    fs.mkdirSync(rootDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, "diagram.mmd"), "flowchart LR\n  A --> B\n");
    fs.writeFileSync(path.join(rootDir, "doc.md"), "# Doc\n");

    const lockfilePath = path.join(tmpDir, "daemon.json");
    const framesDir = path.join(tmpDir, "frames");
    const fakeBrowser = createFakeBrowserController();
    const daemon = await startPreviewDaemon({
      lockfilePath,
      framesDir,
      browserController: fakeBrowser,
      env: { ...process.env, HERDR_MERMAID_JS: path.join(tmpDir, "missing-mermaid.js") },
      idleTimeoutMs: 60_000
    });
    const client = createHtmlPreviewClient({ port: daemon.port, token: daemon.token });

    try {
      for (const rel of ["diagram.mmd", "doc.md"]) {
        await assert.rejects(
          () => client.openSession({ root: rootDir, path: rel, width: 320, height: 240, dpr: 1 }),
          (err) => err?.status === 503 && err?.code === "MERMAID_UNAVAILABLE"
        );
      }
      assert.equal(fakeBrowser.created.length, 0, "failed Mermaid opens must not create browser sessions");
    } finally {
      await daemon.close().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("preserves vendor/mermaid-13.0.0.min.js across daemon.close() while deleting session frames", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-daemon-vendor-keep-"));
    const framesDir = path.join(tmpDir, "frames");
    const vendorFile = resolveMermaidBundlePath(framesDir);
    fs.mkdirSync(path.dirname(vendorFile), { recursive: true });
    fs.writeFileSync(vendorFile, "/* cached vendor bundle */");
    fs.writeFileSync(path.join(framesDir, "s1-f1.png"), "fake-png");
    fs.writeFileSync(path.join(framesDir, "stray.tmp"), "temp");

    const lockfilePath = path.join(tmpDir, "daemon.json");
    const fakeBrowser = createFakeBrowserController();
    const daemon = await startPreviewDaemon({
      lockfilePath,
      framesDir,
      browserController: fakeBrowser,
      idleTimeoutMs: 60_000
    });

    try {
      await daemon.close();
      assert.equal(fs.existsSync(path.join(framesDir, "s1-f1.png")), false);
      assert.equal(fs.existsSync(path.join(framesDir, "stray.tmp")), false);
      assert.equal(fs.existsSync(vendorFile), true);
      assert.equal(fs.readFileSync(vendorFile, "utf8"), "/* cached vendor bundle */");
    } finally {
      await daemon.close().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("returns consumed from POST /session/:id/key and preserves renderMarkdownDocs across reload, navigate, and hibernation", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-daemon-mm-key-md-"));
    const rootDir = path.join(tmpDir, "site");
    fs.mkdirSync(rootDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, "one.md"), "# One\n\n[Two](two.md)\n");
    fs.writeFileSync(path.join(rootDir, "two.md"), "# Two\n");
    fs.writeFileSync(path.join(rootDir, "other.html"), "<h1>Other</h1>");
    const stubPath = path.join(tmpDir, "mermaid-stub.js");
    fs.writeFileSync(stubPath, "/* stub */");

    const lockfilePath = path.join(tmpDir, "daemon.json");
    const framesDir = path.join(tmpDir, "frames");
    const baseFake = createFakeBrowserController();
    const createdOpts = [];
    const customBrowser = {
      created: baseFake.created,
      closed: baseFake.closed,
      async createPageSession(opts) {
        createdOpts.push(opts);
        const page = await baseFake.createPageSession(opts);
        let modalOpen = true;
        page.dispatchKey = async (body) => {
          if (body.type === "down" && body.key === "Escape" && modalOpen) {
            modalOpen = false;
            return { consumed: true };
          }
          return { consumed: false };
        };
        return page;
      },
      closeAll: () => baseFake.closeAll()
    };

    const daemon = await startPreviewDaemon({
      lockfilePath,
      framesDir,
      maxActiveSessions: 1,
      browserController: customBrowser,
      env: { ...process.env, HERDR_MERMAID_JS: stubPath },
      idleTimeoutMs: 60_000
    });
    const client = createHtmlPreviewClient({ port: daemon.port, token: daemon.token });

    try {
      const opened = await client.openSession({ root: rootDir, path: "one.md", width: 400, height: 300, dpr: 1 });
      const id = opened.sessionId;
      assert.equal(createdOpts[0].renderMarkdownDocs, true);

      assert.deepEqual(
        await client.key(id, { type: "down", key: "Escape", code: "Escape", text: "", modifiers: 0 }),
        { ok: true, consumed: true }
      );
      assert.deepEqual(
        await client.key(id, { type: "down", key: "Escape", code: "Escape", text: "", modifiers: 0 }),
        { ok: true, consumed: false }
      );

      const navMd = await client.navigate(id, { action: "path", path: "two.md" });
      assert.equal(navMd.markdownPath, undefined);
      assert.equal(navMd.currentPath, "two.md");

      await client.reload(id);
      assert.equal(createdOpts[0].renderMarkdownDocs, true);

      // Opening a second session hibernates s1; resuming must preserve renderMarkdownDocs: true
      await client.openSession({ root: rootDir, path: "other.html", width: 400, height: 300, dpr: 1 });
      assert.equal(createdOpts[1].renderMarkdownDocs, false);
      await client.resume(id);
      assert.equal(createdOpts[2].renderMarkdownDocs, true);
    } finally {
      await daemon.close().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("returns { ok: true, consumed: false } without reviving on Escape when hibernated", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-daemon-mm-hib-esc-"));
    const rootDir = path.join(tmpDir, "site");
    fs.mkdirSync(rootDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, "one.mmd"), "flowchart LR\nA-->B\n");
    fs.writeFileSync(path.join(rootDir, "other.html"), "<h1>Other</h1>");
    const stubPath = path.join(tmpDir, "mermaid-stub.js");
    fs.writeFileSync(stubPath, "/* stub */");

    const lockfilePath = path.join(tmpDir, "daemon.json");
    const framesDir = path.join(tmpDir, "frames");
    const fakeBrowser = createFakeBrowserController();
    const daemon = await startPreviewDaemon({
      lockfilePath,
      framesDir,
      maxActiveSessions: 1,
      browserController: fakeBrowser,
      env: { ...process.env, HERDR_MERMAID_JS: stubPath },
      idleTimeoutMs: 60_000
    });
    const client = createHtmlPreviewClient({ port: daemon.port, token: daemon.token });

    try {
      const opened = await client.openSession({ root: rootDir, path: "one.mmd", width: 400, height: 300, dpr: 1 });
      const id = opened.sessionId;
      // Opening a second session hibernates the first (maxActiveSessions: 1).
      await client.openSession({ root: rootDir, path: "other.html", width: 400, height: 300, dpr: 1 });
      const createdBefore = fakeBrowser.created.length;
      const beforePoll = await client.nextFrame(id, { after: 999, timeout: 1000 });
      assert.equal(beforePoll.hibernated, true);

      const res = await client.key(id, { type: "down", key: "Escape", code: "Escape", text: "", modifiers: 0 });
      assert.deepEqual(res, { ok: true, consumed: false });
      assert.equal(fakeBrowser.created.length, createdBefore, "Escape on hibernated session must not revive browser page");
      const afterPoll = await client.nextFrame(id, { after: 999, timeout: 1000 });
      assert.equal(afterPoll.hibernated, true);
    } finally {
      await daemon.close().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("renders Mermaid markdown E2E with offline stub, zoom controls, Focus Modal Escape, and dark theme re-render", async (t) => {
    const browserPath = findBrowserBinary();
    if (!browserPath) {
      t.skip("No local Chromium browser binary available");
      return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-daemon-mm-e2e-"));
    const rootDir = path.join(tmpDir, "site");
    fs.mkdirSync(rootDir, { recursive: true });

    const stubPath = path.join(tmpDir, "mermaid-stub.js");
    const stubJs = `(function () {
  var currentTheme = "default";
  window.__mermaidThemes = [];
  window.__mermaidRenderCount = 0;
  window.mermaid = {
    initialize: function (cfg) {
      currentTheme = (cfg && cfg.theme) || "default";
      window.__mermaidThemes.push(currentTheme);
    },
    render: async function (id, src) {
      window.__mermaidRenderCount += 1;
      if (/INVALID_SYNTAX/i.test(String(src || ""))) {
        throw new Error("Simulated parse error");
      }
      var fill = currentTheme === "dark" ? "#1f6feb" : "#0969da";
      var svg =
        '<svg xmlns="http://www.w3.org/2000/svg" id="' + String(id) +
        '" data-theme="' + currentTheme +
        '" viewBox="0 0 240 120" width="240" height="120">' +
        '<rect x="10" y="10" width="220" height="100" rx="8" fill="' + fill + '"/>' +
        '<text x="120" y="65" text-anchor="middle" fill="#ffffff">OK</text>' +
        "</svg>";
      return { svg: svg };
    }
  };
})();\n`;
    fs.writeFileSync(stubPath, stubJs, "utf8");

    const mdFixture = [
      "# Mermaid E2E",
      "",
      "```mermaid",
      "flowchart LR",
      "  A --> B",
      "```",
      "",
      "```mermaid",
      "INVALID_SYNTAX",
      "```",
      ""
    ].join("\n");
    fs.writeFileSync(path.join(rootDir, "sample.md"), mdFixture, "utf8");

    const lockfilePath = path.join(tmpDir, "daemon.json");
    const framesDir = path.join(tmpDir, "frames");
    const realController = new BrowserController({ frameDir: null, browserStartupTimeoutMs: 45_000 });
    const daemon = await startPreviewDaemon({
      lockfilePath,
      framesDir,
      browserController: realController,
      env: { ...process.env, HERDR_MERMAID_JS: stubPath },
      idleTimeoutMs: 60_000
    });
    const client = createHtmlPreviewClient({ port: daemon.port, token: daemon.token });

    try {
      const opened = await client.openSession({
        root: rootDir,
        path: "sample.md",
        width: 800,
        height: 600,
        dpr: 1,
        allowExternal: false
      });
      const id = opened.sessionId;
      const page = [...realController._sessions][0];
      await page._send("Page.bringToFront");

      const evalAsync = async (expression) => {
        const res = await page._send("Runtime.evaluate", {
          expression,
          returnByValue: true,
          awaitPromise: true
        });
        return res?.result?.value;
      };
      const waitTwoRaf = () =>
        evalAsync("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))");

      await waitTwoRaf();
      assert.equal(await page._eval("window.__herdrMermaidReady"), true);
      assert.equal(
        await page._eval('Boolean(document.querySelector(\'[data-mermaid-index="0"] svg\'))'),
        true
      );
      assert.equal(
        await page._eval('Boolean(document.querySelector(\'[data-mermaid-index="1"] .herdr-mermaid-error\'))'),
        true
      );

      const clickSelector = async (sel) => {
        await page._eval(
          `document.querySelector(${JSON.stringify(sel)}).scrollIntoView({ block: "center" })`
        );
        await waitTwoRaf();
        const r = await page._eval(
          `(() => { const rect = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: rect.left, y: rect.top, w: rect.width, h: rect.height }; })()`
        );
        const cx = Math.round(r.x + r.w / 2);
        const cy = Math.round(r.y + r.h / 2);
        await client.mouse(id, { type: "down", button: "left", buttons: 1, x: cx, y: cy, clickCount: 1, modifiers: 0 });
        await client.mouse(id, { type: "up", button: "left", buttons: 0, x: cx, y: cy, clickCount: 1, modifiers: 0 });
        await waitTwoRaf();
      };

      // Zoom +, −, 100% scale SVG vector dimensions (no CSS scale() blur)
      const assertCardScale = async (expectedScale, expectedWidth) => {
        const snap = await page._eval(`(() => {
          const stage = document.querySelector('[data-mermaid-index="0"] .herdr-mermaid-stage');
          const svg = stage.querySelector('svg');
          return {
            transform: stage.style.transform || '',
            dataScale: stage.getAttribute('data-scale'),
            width: Math.round(svg.getBoundingClientRect().width)
          };
        })()`);
        assert.doesNotMatch(snap.transform, /scale\(/);
        assert.equal(snap.dataScale, String(expectedScale));
        assert.equal(snap.width, expectedWidth);
      };

      await clickSelector('[data-mermaid-index="0"] [data-action="zoom-in"]');
      await assertCardScale(1.25, 300);
      await clickSelector('[data-mermaid-index="0"] [data-action="zoom-out"]');
      await assertCardScale(1, 240);
      await clickSelector('[data-mermaid-index="0"] [data-action="zoom-out"]');
      await assertCardScale(0.9, 216);
      await clickSelector('[data-mermaid-index="0"] [data-action="zoom-reset"]');
      await assertCardScale(1, 240);

      // Focus Modal opens via ⤢ and closes via two-stage Escape
      await clickSelector('[data-mermaid-index="0"] [data-action="focus-open"]');
      assert.equal(await page._eval("window.__herdrFocusModalOpen"), true);
      assert.equal(await page._eval('document.getElementById("herdr-focus-modal").hidden'), false);

      const esc1 = await client.key(id, { type: "down", key: "Escape", code: "Escape", text: "", modifiers: 0 });
      assert.deepEqual(esc1, { ok: true, consumed: true });
      assert.equal(await page._eval("window.__herdrFocusModalOpen"), false);
      assert.equal(await page._eval('document.getElementById("herdr-focus-modal").hidden'), true);

      const esc2 = await client.key(id, { type: "down", key: "Escape", code: "Escape", text: "", modifiers: 0 });
      assert.deepEqual(esc2, { ok: true, consumed: false });

      // Dark scheme switch triggers re-render with dark theme
      const prevRenderCount = await page._eval("window.__mermaidRenderCount");
      await client.theme(id, "dark");
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const done = await page._eval(
          'window.__herdrMermaidReady === true && Array.isArray(window.__mermaidThemes) && window.__mermaidThemes.includes("dark")'
        );
        if (done) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(await page._eval("window.__mermaidRenderCount > " + prevRenderCount), true);
      assert.equal(
        await page._eval('document.querySelector(\'[data-mermaid-index="0"] svg\').getAttribute("data-theme")'),
        "dark"
      );
    } finally {
      await daemon.close().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("mermaid-bundle", () => {
  function sha256Hex(buf) {
    return crypto.createHash("sha256").update(buf).digest("hex");
  }

  function makeChunkedResponse(
    chunks,
    { status = 200, headers = {}, url = "https://cdn-primary.example/mermaid.min.js" } = {}
  ) {
    let idx = 0;
    let cancelled = false;
    const headerMap = new Map(
      Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)])
    );
    return {
      ok: status >= 200 && status < 300,
      status,
      url,
      headers: {
        get(name) {
          return headerMap.get(String(name).toLowerCase()) ?? null;
        }
      },
      body: {
        getReader() {
          return {
            async read() {
              if (cancelled || idx >= chunks.length) {
                return { done: true, value: undefined };
              }
              const value = chunks[idx++];
              return { done: false, value };
            },
            async cancel() {
              cancelled = true;
            },
            releaseLock() {}
          };
        },
        async cancel() {
          cancelled = true;
        }
      },
      get cancelled() {
        return cancelled;
      }
    };
  }

  it("exports pinned Mermaid constants and resolves the vendor bundle path", () => {
    assert.equal(MERMAID_VERSION, "13.0.0");
    assert.equal(
      MERMAID_SHA256,
      "bf855332d909c8a5ec994c173e012110dea009ff1fc5d562cd736a76d4971bc5"
    );
    assert.deepEqual(MERMAID_URLS, [
      "https://cdn.jsdelivr.net/npm/mermaid@13.0.0/dist/mermaid.min.js",
      "https://unpkg.com/mermaid@13.0.0/dist/mermaid.min.js"
    ]);
    const framesDir = path.join(os.tmpdir(), "demo-frames");
    assert.equal(
      resolveMermaidBundlePath(framesDir),
      path.join(framesDir, "vendor", "mermaid-13.0.0.min.js")
    );
  });

  it("loads HERDR_MERMAID_JS directly bypassing pinned SHA-256 and without calling fetch", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-mermaid-env-"));
    try {
      const framesDir = path.join(tmpDir, "frames");
      const overridePath = path.join(tmpDir, "custom-mermaid.js");
      const payload = Buffer.from("/* custom local mermaid */\nwindow.mermaid = {};\n");
      fs.writeFileSync(overridePath, payload);

      let fetchCalls = 0;
      const loader = createMermaidBundleLoader({
        framesDir,
        env: { HERDR_MERMAID_JS: `  ${overridePath}  ` },
        fetchImpl: async () => {
          fetchCalls += 1;
          throw new Error("should not fetch");
        }
      });

      assert.equal(loader.getCachedBuffer(), null);
      const result = await loader.ensureBundle();
      assert.equal(result.source, "env");
      assert.equal(result.path, overridePath);
      assert.deepEqual(result.buffer, payload);
      assert.deepEqual(loader.getCachedBuffer(), payload);
      assert.equal(fetchCalls, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("fails fast with MERMAID_UNAVAILABLE when HERDR_MERMAID_JS is missing, a directory, empty, or oversized", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-mermaid-env-bad-"));
    try {
      const framesDir = path.join(tmpDir, "frames");
      const validCachedPayload = Buffer.from("/* valid cached bundle */");
      const cachePath = resolveMermaidBundlePath(framesDir);
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      fs.writeFileSync(cachePath, validCachedPayload);

      const dirPath = path.join(tmpDir, "a-dir");
      fs.mkdirSync(dirPath);
      const emptyPath = path.join(tmpDir, "empty.js");
      fs.writeFileSync(emptyPath, "");
      const bigPath = path.join(tmpDir, "big.js");
      fs.writeFileSync(bigPath, Buffer.alloc(64, 0x41));
      const missingPath = path.join(tmpDir, "does-not-exist.js");

      let fetchCalls = 0;
      const fetchImpl = async () => {
        fetchCalls += 1;
        return new Response(validCachedPayload, { status: 200 });
      };

      for (const badPath of [missingPath, dirPath, emptyPath, bigPath]) {
        const loader = createMermaidBundleLoader({
          framesDir,
          env: { HERDR_MERMAID_JS: badPath },
          sha256: sha256Hex(validCachedPayload),
          urls: ["https://cdn-primary.example/mermaid.min.js"],
          maxBytes: 32,
          fetchImpl
        });

        await assert.rejects(
          () => loader.ensureBundle(),
          (err) => err instanceof Error && err.code === "MERMAID_UNAVAILABLE" && /HERDR_MERMAID_JS/.test(err.message)
        );
      }

      assert.equal(fetchCalls, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("returns valid cached bundle matching SHA-256 without calling fetch", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-mermaid-cache-"));
    try {
      const framesDir = path.join(tmpDir, "frames");
      const cachePath = resolveMermaidBundlePath(framesDir);
      const payload = Buffer.from("/* cached mermaid */");
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      fs.writeFileSync(cachePath, payload);

      let fetchCalls = 0;
      const loader = createMermaidBundleLoader({
        framesDir,
        env: {},
        sha256: sha256Hex(payload).toUpperCase(),
        urls: ["https://cdn-primary.example/mermaid.min.js"],
        fetchImpl: async () => {
          fetchCalls += 1;
          throw new Error("should not fetch");
        }
      });

      const result = await loader.ensureBundle();
      assert.equal(result.source, "cache");
      assert.equal(result.path, cachePath);
      assert.deepEqual(result.buffer, payload);
      assert.deepEqual(loader.getCachedBuffer(), payload);
      assert.equal(fetchCalls, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("unlinks a corrupted cached bundle and replaces it via verified download", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-mermaid-corrupt-"));
    try {
      const framesDir = path.join(tmpDir, "frames");
      const cachePath = resolveMermaidBundlePath(framesDir);
      const goodPayload = Buffer.from("/* good downloaded mermaid */");
      const badPayload = Buffer.from("/* corrupted bytes */");
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      fs.writeFileSync(cachePath, badPayload);

      let unlinked = false;
      const origUnlink = fs.promises.unlink;
      fs.promises.unlink = async (target) => {
        if (target === cachePath) unlinked = true;
        return origUnlink.call(fs.promises, target);
      };

      try {
        let fetchCalls = 0;
        const loader = createMermaidBundleLoader({
          framesDir,
          env: {},
          sha256: sha256Hex(goodPayload),
          urls: ["https://cdn-primary.example/mermaid.min.js"],
          fetchImpl: async () => {
            fetchCalls += 1;
            return makeChunkedResponse([goodPayload]);
          }
        });

        const result = await loader.ensureBundle();
        assert.equal(unlinked, true, "corrupted cache file must be unlinked before download");
        assert.equal(fetchCalls, 1);
        assert.equal(result.source, "download");
        assert.equal(result.path, cachePath);
        assert.deepEqual(result.buffer, goodPayload);
        assert.deepEqual(fs.readFileSync(cachePath), goodPayload);
        assert.deepEqual(
          fs.readdirSync(path.dirname(cachePath)),
          [`mermaid-${MERMAID_VERSION}.min.js`]
        );
      } finally {
        fs.promises.unlink = origUnlink;
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("falls back to secondary URL on 500 or hash mismatch and writes atomically with no leftover tmp", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-mermaid-fallback-"));
    try {
      const goodPayload = Buffer.from("/* verified fallback mermaid */");
      const wrongPayload = Buffer.from("/* wrong hash */");
      const primaryUrl = "https://cdn-primary.example/mermaid.min.js";
      const fallbackUrl = "https://cdn-fallback.example/mermaid.min.js";

      for (const primaryMode of ["500", "http-redirect", "bad-hash"]) {
        const framesDir = path.join(tmpDir, `frames-${primaryMode}`);
        const requested = [];
        let primaryResponse = null;
        const loader = createMermaidBundleLoader({
          framesDir,
          env: {},
          sha256: sha256Hex(goodPayload),
          urls: [primaryUrl, fallbackUrl],
          fetchImpl: async (url) => {
            requested.push(url);
            if (url === primaryUrl) {
              if (primaryMode === "500") {
                primaryResponse = makeChunkedResponse([], { status: 500 });
              } else if (primaryMode === "http-redirect") {
                primaryResponse = makeChunkedResponse([goodPayload], {
                  status: 200,
                  url: "http://insecure.example/mermaid.min.js"
                });
              } else {
                primaryResponse = makeChunkedResponse([wrongPayload]);
              }
              return primaryResponse;
            }
            const mid = Math.floor(goodPayload.length / 2);
            return makeChunkedResponse([
              goodPayload.subarray(0, mid),
              goodPayload.subarray(mid)
            ]);
          }
        });

        const first = await loader.ensureBundle();
        assert.deepEqual(requested, [primaryUrl, fallbackUrl]);
        if (primaryMode === "500" || primaryMode === "http-redirect") {
          assert.equal(primaryResponse.cancelled, true, `expected body.cancel() for ${primaryMode}`);
        }
        assert.equal(first.source, "download");
        assert.deepEqual(first.buffer, goodPayload);
        assert.deepEqual(loader.getCachedBuffer(), goodPayload);
        const cachePath = resolveMermaidBundlePath(framesDir);
        assert.deepEqual(fs.readFileSync(cachePath), goodPayload);
        assert.deepEqual(
          fs.readdirSync(path.dirname(cachePath)),
          [`mermaid-${MERMAID_VERSION}.min.js`]
        );

        const second = await loader.ensureBundle();
        assert.equal(second.source, "cache");
        assert.deepEqual(second.buffer, goodPayload);
        assert.equal(requested.length, 2, "subsequent call must reuse cached bundle");
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("aborts downloads exceeding maxBytes without writing unverified files", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-mermaid-cap-"));
    try {
      const framesDir = path.join(tmpDir, "frames");
      const goodPayload = Buffer.from("ok-size");
      const primaryUrl = "https://cdn-primary.example/mermaid.min.js";
      const headerUrl = "https://cdn-header.example/mermaid.min.js";
      const streamUrl = "https://cdn-stream.example/mermaid.min.js";
      let streamResp = null;

      const loader = createMermaidBundleLoader({
        framesDir,
        env: {},
        sha256: sha256Hex(goodPayload),
        urls: [headerUrl, streamUrl, primaryUrl],
        maxBytes: 16,
        fetchImpl: async (url) => {
          if (url === headerUrl) {
            return makeChunkedResponse([Buffer.from("x")], {
              headers: { "content-length": "999" }
            });
          }
          if (url === streamUrl) {
            streamResp = makeChunkedResponse([
              Buffer.alloc(10, 0x61),
              Buffer.alloc(10, 0x62),
              Buffer.alloc(10, 0x63)
            ]);
            return streamResp;
          }
          return makeChunkedResponse([goodPayload]);
        }
      });

      const res = await loader.ensureBundle();
      assert.equal(res.source, "download");
      assert.deepEqual(res.buffer, goodPayload);
      assert.equal(streamResp?.cancelled, true, "oversized stream must be cancelled immediately");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("deduplicates concurrent ensureBundle calls into a single download", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-mermaid-dedup-"));
    try {
      const framesDir = path.join(tmpDir, "frames");
      const payload = Buffer.from("/* shared concurrent mermaid */");
      let fetchCalls = 0;

      const loader = createMermaidBundleLoader({
        framesDir,
        env: {},
        sha256: sha256Hex(payload),
        urls: ["https://cdn-primary.example/mermaid.min.js"],
        fetchImpl: async () => {
          fetchCalls += 1;
          await new Promise((r) => setTimeout(r, 40));
          return makeChunkedResponse([payload]);
        }
      });

      const [r1, r2] = await Promise.all([
        loader.ensureBundle(),
        loader.ensureBundle()
      ]);

      assert.equal(fetchCalls, 1);
      assert.equal(r1.source, "download");
      assert.equal(r2.source, "download");
      assert.deepEqual(r1.buffer, payload);
      assert.deepEqual(r2.buffer, payload);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("throws MERMAID_UNAVAILABLE when all URLs fail offline without writing cache files", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-mermaid-offline-"));
    try {
      const framesDir = path.join(tmpDir, "frames");
      const loader = createMermaidBundleLoader({
        framesDir,
        env: {},
        sha256: sha256Hex(Buffer.from("expected")),
        urls: [
          "https://cdn-primary.example/mermaid.min.js",
          "https://cdn-fallback.example/mermaid.min.js"
        ],
        fetchImpl: async () => {
          throw new Error("network unreachable");
        }
      });

      await assert.rejects(
        () => loader.ensureBundle(),
        (err) =>
          err instanceof Error &&
          err.code === "MERMAID_UNAVAILABLE" &&
          /offline/i.test(err.message) &&
          /HERDR_MERMAID_JS/.test(err.message)
      );
      assert.equal(fs.existsSync(resolveMermaidBundlePath(framesDir)), false);
      assert.equal(loader.getCachedBuffer(), null);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("cleans up temp file and throws MERMAID_UNAVAILABLE when atomic rename fails", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-mermaid-tmpclean-"));
    try {
      const framesDir = path.join(tmpDir, "frames");
      const payload = Buffer.from("/* verified mermaid */");
      const origRename = fs.promises.rename;
      fs.promises.rename = async () => {
        throw new Error("simulated rename failure");
      };

      try {
        const loader = createMermaidBundleLoader({
          framesDir,
          env: {},
          sha256: sha256Hex(payload),
          urls: ["https://cdn-primary.example/mermaid.min.js"],
          fetchImpl: async () => makeChunkedResponse([payload])
        });

        await assert.rejects(
          () => loader.ensureBundle(),
          (err) => err instanceof Error && err.code === "MERMAID_UNAVAILABLE"
        );
        const vendorDir = path.dirname(resolveMermaidBundlePath(framesDir));
        const leftover = fs.existsSync(vendorDir) ? fs.readdirSync(vendorDir) : [];
        assert.deepEqual(leftover, []);
      } finally {
        fs.promises.rename = origRename;
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
