import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import {
  findBrowserBinary,
  buildBrowserArgs,
  killProcessTree,
  CdpConnection,
  BrowserController,
  PageSession
} from "./cdp-client.mjs";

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
    const args = buildBrowserArgs({ userDataDir: tempDir, platform: "linux" });
    assert.ok(args.includes("--headless=new"));
    assert.ok(args.includes("--remote-debugging-port=0"));
    assert.ok(args.includes("--force-color-profile=srgb"));
    assert.ok(args.includes("--hide-scrollbars"));
    assert.ok(args.includes("--no-first-run"));
    assert.ok(args.includes("--no-default-browser-check"));
    assert.ok(args.includes("--disable-background-timer-throttling"));
    assert.ok(args.includes("--disable-renderer-backgrounding"));
    assert.ok(args.includes(`--user-data-dir=${tempDir}`));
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

    const controller = new BrowserController({ frameDir: fixtureDir });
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
});
