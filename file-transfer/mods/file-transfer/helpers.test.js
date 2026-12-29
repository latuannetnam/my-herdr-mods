import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  isWindowsPath,
  joinEndpointPath,
  parentEndpointPath,
  basenameEndpointPath,
  splitBreadcrumbs,
  translateWslPath,
  isSelfOrDescendant,
  nextConflictName,
  sortEntries,
  filterEntries,
  computeSelection,
  summarizeSelection,
  formatBytes,
  formatSpeed,
  formatElapsed,
  formatShortDate,
  resolveTransferActionLabel,
  resolveTransferActionVisual,
  filterVisibleSelectedEntries,
  findExistingTransferTab,
  shouldRedirectOverlayToExistingTab
} from "./helpers.js";
import { createDaemonClient } from "./daemon-client.js";

test("Windows, POSIX, and WSL path helpers handle drive roots and quotes", () => {
  assert.equal(isWindowsPath("D:\\Documents\\wiki"), true);
  assert.equal(isWindowsPath("\\\\wsl.localhost\\Ubuntu\\home\\user"), true);
  assert.equal(isWindowsPath("/home/user/wiki"), false);
  assert.equal(joinEndpointPath("D:\\", "wiki's (1)"), "D:\\wiki's (1)");
  assert.equal(joinEndpointPath("/home/user/", "wiki"), "/home/user/wiki");
  assert.equal(joinEndpointPath("/", "tmp"), "/tmp");
  assert.equal(parentEndpointPath("D:\\Documents\\wiki"), "D:\\Documents");
  assert.equal(parentEndpointPath("D:\\"), null);
  assert.equal(parentEndpointPath("\\\\wsl.localhost\\Ubuntu\\home\\user"), "\\\\wsl.localhost\\Ubuntu\\home");
  assert.equal(parentEndpointPath("\\\\wsl.localhost\\Ubuntu"), null);
  assert.equal(parentEndpointPath("/home/user"), "/home");
  assert.equal(parentEndpointPath("/"), null);
  assert.equal(basenameEndpointPath("D:\\Documents\\wiki"), "wiki");
  assert.equal(basenameEndpointPath("/home/user/wiki/"), "wiki");
  assert.equal(basenameEndpointPath("D:\\"), "D:\\");
  assert.equal(basenameEndpointPath("/"), "/");
  assert.equal(translateWslPath("/home/user/repo", "Ubuntu-24.04"), "\\\\wsl.localhost\\Ubuntu-24.04\\home\\user\\repo");
  assert.deepEqual(splitBreadcrumbs("D:\\Documents\\wiki"), [
    { label: "D:\\", path: "D:\\" },
    { label: "Documents", path: "D:\\Documents" },
    { label: "wiki", path: "D:\\Documents\\wiki" }
  ]);
  assert.deepEqual(splitBreadcrumbs("/home/user/wiki"), [
    { label: "/", path: "/" },
    { label: "home", path: "/home" },
    { label: "user", path: "/home/user" },
    { label: "wiki", path: "/home/user/wiki" }
  ]);
});

test("isSelfOrDescendant blocks same-endpoint self and descendant copies case-insensitively on Windows", () => {
  assert.equal(isSelfOrDescendant("D:\\Wiki", "d:\\wiki\\sub", true), true);
  assert.equal(isSelfOrDescendant("D:\\Wiki", "D:\\Wiki", true), true);
  assert.equal(isSelfOrDescendant("D:\\Wiki", "D:\\Wiki2", true), false);
  assert.equal(isSelfOrDescendant("/home/a", "/home/a/b", false), true);
  assert.equal(isSelfOrDescendant("/home/a", "/home/a", false), true);
  assert.equal(isSelfOrDescendant("/home/a", "/home/ab", false), false);
});

test("nextConflictName generates unique name (N).ext suffixes", () => {
  const existing = new Set(["config.txt", "config (1).txt", "archive.tar.gz"]);
  assert.equal(nextConflictName("config.txt", existing), "config (2).txt");
  assert.equal(nextConflictName("Makefile", new Set(["Makefile"])), "Makefile (1)");
  assert.equal(nextConflictName("archive.tar.gz", existing), "archive.tar (1).gz");
  assert.equal(nextConflictName(".gitignore", new Set([".gitignore"])), ".gitignore (1)");
});

test("sortEntries keeps directories first and filterEntries respects dotfiles and query", () => {
  const entries = [
    { name: "b.txt", dir: false, size: 200, mtime: 10 },
    { name: ".env", dir: false, size: 50, mtime: 30 },
    { name: "docs", dir: true, size: 0, mtime: 20 }
  ];
  const hiddenFiltered = filterEntries(entries, "", false);
  assert.deepEqual(hiddenFiltered.map(e => e.name), ["b.txt", "docs"]);
  const sorted = sortEntries(entries, "name", "asc");
  assert.deepEqual(sorted.map(e => e.name), ["docs", ".env", "b.txt"]);
  assert.deepEqual(filterEntries(sorted, "TXT", true).map(e => e.name), ["b.txt"]);
  const bySizeDesc = sortEntries(entries, "size", "desc");
  assert.deepEqual(bySizeDesc.map(e => e.name), ["docs", "b.txt", ".env"]);
});

test("computeSelection supports click, ctrl toggle, and shift range, and summarizeSelection sums sizes", () => {
  const entries = [
    { name: "a.bin", dir: false, size: 1024 },
    { name: "dir", dir: true, size: 0 },
    { name: "b.bin", dir: false, size: 2048 }
  ];
  let state = computeSelection(entries, new Set(), null, 0, {});
  assert.deepEqual([...state.selected], ["a.bin"]);
  state = computeSelection(entries, state.selected, state.anchorIndex, 2, { shift: true });
  assert.deepEqual([...state.selected], ["a.bin", "dir", "b.bin"]);
  state = computeSelection(entries, state.selected, state.anchorIndex, 1, { control: true });
  assert.deepEqual([...state.selected], ["a.bin", "b.bin"]);
  assert.deepEqual(summarizeSelection(entries, state.selected), {
    selectedCount: 2,
    totalCount: 3,
    selectedBytes: 3072,
    totalBytes: 3072
  });
});

test("formatting, CTA label, and findExistingTransferTab behave per spec", () => {
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatSpeed(46766080), "44.6 MB/s");
  assert.equal(formatSpeed(0), "—");
  assert.equal(formatElapsed(6200), "00:06");
  assert.equal(formatElapsed(3665000), "1:01:05");
  assert.match(formatShortDate(Date.UTC(2026, 1, 16, 8, 5)), /^\d{2}\.\d{2}\s\d{2}:\d{2}$/);
  assert.equal(resolveTransferActionLabel("local", "remote-a", 3, "left"), "↑ Upload (3)");
  assert.equal(resolveTransferActionLabel("remote-a", "local", 2, "right"), "↓ Download (2)");
  assert.equal(resolveTransferActionLabel("remote-b", "remote-a", 4, "left"), "→ Send to remote-a (4)");
  assert.equal(resolveTransferActionLabel("remote-b", "remote-a", 4, "right"), "← Send to remote-a (4)");
  const hit = findExistingTransferTab(
    [{ id: "s1", active: true, tabs: [{ id: "t1" }, { id: "t2" }] }],
    [{ tab: "t2", mod: "file-transfer" }]
  );
  assert.deepEqual(hit, { spaceId: "s1", tabId: "t2" });
  assert.equal(
    findExistingTransferTab(
      [{ id: "s1", active: false, tabs: [{ id: "t2" }] }],
      [{ tab: "t2", mod: "file-transfer" }]
    ),
    null
  );
});

test("createDaemonClient attaches bearer token and surfaces non-2xx errors", async () => {
  const calls = [];
  const client = createDaemonClient({
    port: 54321,
    token: "secret-tok",
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith("/fail") || (typeof init?.body === "string" && init.body.includes('"/fail"'))) {
        return { ok: false, status: 409, json: async () => ({ error: "Busy" }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
  });
  assert.deepEqual(await client.health(), { ok: true });
  assert.equal(calls[0].url, "http://127.0.0.1:54321/health");
  assert.equal(calls[0].init.headers.Authorization, "Bearer secret-tok");
  assert.deepEqual(await client.machines(true), { ok: true });
  assert.equal(calls[1].url, "http://127.0.0.1:54321/machines?refresh=1");
  await assert.rejects(() => client.list({ endpoint: "local", path: "/fail" }), /Busy/);
  const errClient = createDaemonClient({
    port: 54321,
    token: "secret-tok",
    fetchImpl: async () => ({ ok: false, status: 409, json: async () => ({ error: "Busy" }) })
  });
  await assert.rejects(() => errClient.health(), /Busy/);
});

test("shouldRedirectOverlayToExistingTab skips redirect when fromTab or mini mode is active", () => {
  const spaces = [{ id: "s1", active: true, tabs: [{ id: "t1" }] }];
  const panes = [{ tab: "t1", mod: "file-transfer" }];
  assert.deepEqual(
    shouldRedirectOverlayToExistingTab({ overlay: "ov1", mode: "window" }, spaces, panes),
    { spaceId: "s1", tabId: "t1" }
  );
  assert.equal(
    shouldRedirectOverlayToExistingTab({ overlay: "ov1", mode: "window", fromTab: true }, spaces, panes),
    null
  );
  assert.equal(
    shouldRedirectOverlayToExistingTab({ overlay: "ov1", mode: "mini" }, spaces, panes),
    null
  );
});

test("main.js never reuses synchronous Context across await or calls cx.notify/setShared synchronously in render", () => {
  const src = fs.readFileSync(new URL("./main.js", import.meta.url), "utf8");
  const renderIdx = src.indexOf("render(cx) {");
  assert.ok(renderIdx > 0);
  const renderBody = src.slice(renderIdx);
  assert.equal(/\bthis\.consumePendingLaunch\(cx\)/.test(renderBody), false, "render() must spawn async launch consumption");
  assert.equal(/\bcx\.notify\(\)/.test(renderBody), false, "render() must never call cx.notify() synchronously");

  // Ensure interactive event handlers wrap async methods in cx.spawn(...)
  const directAsyncHandlerCall = /\.\s*(on_click|on_mouse_down|on_drop|on_key_down)\([^)]*=>\s*(?:\{[^}]*?)?\bthis\.(refreshPane|jumpToActiveSpace|enqueueSelected|handleDrop|submitInlinePrompt|confirmDelete|submitPathEdit|pollOnce)\s*\(\s*([^,)]+,\s*)?cx\b/g;
  const badMatches = [...src.matchAll(directAsyncHandlerCall)].map(m => m[0]);
  assert.deepEqual(badMatches, []);
});

test("filterVisibleSelectedEntries and resolveTransferActionVisual handle filtered selection and CTA icons", () => {
  const vis = [
    { name: "alpha.txt", dir: false },
    { name: "beta.txt", dir: false }
  ];
  const rawSel = new Set(["beta.txt", ".hidden.txt", "filtered-out.txt"]);
  assert.deepEqual(filterVisibleSelectedEntries(vis, rawSel), [{ name: "beta.txt", dir: false }]);
  assert.deepEqual(filterVisibleSelectedEntries(vis, new Set()), []);

  assert.deepEqual(resolveTransferActionVisual("local", "remote-a", 2, "left"), {
    icon: "upload.svg",
    label: "Upload (2)"
  });
  assert.deepEqual(resolveTransferActionVisual("remote-a", "local", 0, "right"), {
    icon: "download.svg",
    label: "Download"
  });
  assert.deepEqual(resolveTransferActionVisual("remote-a", "remote-b", 3, "left"), {
    icon: null,
    label: "→ Send to remote-b (3)"
  });
  assert.deepEqual(resolveTransferActionVisual("local", "local", 1, "right"), {
    icon: null,
    label: "← Send to Local (1)"
  });
});

test("main.js clears stale entries via switchPaneEndpoint and enables drive popup for remote Windows hosts", () => {
  const src = fs.readFileSync(new URL("./main.js", import.meta.url), "utf8");
  assert.match(src, /switchPaneEndpoint\(side, nextEndpoint, nextPath = ""\)/);
  assert.match(src, /pane\.drives = \[\];/);
  assert.match(src, /pane\.entries = \[\];/);
  assert.equal(src.includes('pane.endpoint === "local" && pane.drives.length > 0'), false);
  assert.equal(src.includes("pane.drives.length > 0"), true);
});
