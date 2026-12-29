import { View, div, svg } from "gpui-kit";
import {
  h_flex,
  v_flex,
  h_resizable,
  v_resizable,
  resizable_panel,
  Popup,
  Input,
  InputState,
  Checkbox,
  v_virtual_list,
  Scrollbar,
  VirtualListScrollHandle
} from "gpui-base";
import {
  spaces,
  panes,
  focused,
  theme,
  settings,
  window,
  exec,
  appHome,
  checking,
  shared,
  setShared,
  openOverlay,
  closeOverlay,
  notify,
  run,
  props,
  nextCommand
} from "herdr";
import {
  isWindowsPath,
  joinEndpointPath,
  parentEndpointPath,
  basenameEndpointPath,
  translateWslPath,
  sortEntries,
  filterEntries,
  buildPaneListItems,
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

function joinParts(base, ...parts) {
  return parts.reduce((acc, part) => joinEndpointPath(acc, part), base);
}

function makeDefaultPane(endpoint = "local") {
  return {
    endpoint,
    path: "",
    parent: null,
    drives: [],
    entries: [],
    truncated: false,
    loading: false,
    error: null,
    selected: new Set(),
    anchorIndex: null,
    showHidden: false,
    sortBy: "name",
    sortDir: "asc",
    filterOpen: false,
    filterQuery: "",
    pathEditOpen: false,
    lastClickKey: null,
    lastClickAt: 0,
    _visCache: null,
    _summaryCache: null
  };
}

function loadSavedPanes() {
  const fromShared = shared("file-transfer.panes");
  if (fromShared && typeof fromShared === "object") return fromShared;
  try {
    const raw = localStorage.getItem("file-transfer.panes");
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export default class FileTransfer extends View {
  init(initialProps, cx) {
    const p = initialProps ?? props() ?? {};
    this.mode = p.mode === "mini" ? "mini" : p.mode === "tab" ? "tab" : p.overlay ? "window" : "tab";
    this.overlayId = p.overlay || null;
    this.handle = cx.focus_handle();
    this.activeSide = "left";
    this.machines = [];
    this.conflictPolicy = "ask";
    this.conflictApplyAll = false;
    this.queueExpanded = false;
    this.userCollapsedQueue = false;
    this.openPopup = null;
    this.inlinePrompt = null;
    this.deleteConfirm = null;
    this.focusedInputs = new Set();
    this.lastEventSeq = 0;
    this.lastLaunchTs = 0;
    this.pollingPaused = false;
    this.pollTimerActive = false;
    this.reconnecting = false;
    this.pendingLaunchScheduled = false;
    this.daemonError = null;
    this.client = null;
    this.dismissed = false;
    this.statusLineNote = "";
    this.currentModifiers = {};
    this.lastMouseDown = { modifiers: {}, clickCount: 1, ts: 0 };
    this.lastQueueFingerprint = "";
    this.listScroll = {
      left: VirtualListScrollHandle.new(),
      right: VirtualListScrollHandle.new()
    };
    this.queueSnapshot = {
      jobs: [],
      summary: {
        activeCount: 0,
        queuedCount: 0,
        pausedCount: 0,
        completedCount: 0,
        failedCount: 0,
        overallPct: 0,
        speedBps: 0,
        hasConflict: false
      },
      eventSeq: 0,
      recentEvents: []
    };

    const saved = loadSavedPanes();
    this.panes = {
      left: makeDefaultPane(saved?.left?.endpoint || "local"),
      right: makeDefaultPane(saved?.right?.endpoint || "local")
    };
    for (const side of ["left", "right"]) {
      if (saved?.[side]) {
        this.panes[side].path = saved[side].path || "";
        this.panes[side].showHidden = Boolean(saved[side].showHidden);
        this.panes[side].sortBy = saved[side].sortBy || "name";
        this.panes[side].sortDir = saved[side].sortDir || "asc";
      }
    }
    if (saved?.conflictPolicy) this.conflictPolicy = saved.conflictPolicy;

    this.inputs = {
      leftPath: InputState.new({ placeholder: "Path…" }),
      rightPath: InputState.new({ placeholder: "Path…" }),
      leftFilter: InputState.new({ placeholder: "Filter files…" }),
      rightFilter: InputState.new({ placeholder: "Filter files…" }),
      prompt: InputState.new({ placeholder: "Name…" })
    };

    for (const [inputKey, st] of Object.entries(this.inputs)) {
      st.on("focus", (_e, cx2) => {
        this.focusedInputs.add(inputKey);
        cx2.notify();
      });
      st.on("blur", (_e, cx2) => {
        this.focusedInputs.delete(inputKey);
        cx2.notify();
      });
    }

    this.inputs.leftPath.on("submit", (_e, cx2) => cx2.spawn(async acx => this.submitPathEdit("left", acx)));
    this.inputs.rightPath.on("submit", (_e, cx2) => cx2.spawn(async acx => this.submitPathEdit("right", acx)));
    this.inputs.leftFilter.on("change", (_e, cx2) => {
      this.panes.left.filterQuery = this.inputs.leftFilter.value();
      cx2.notify();
    });
    this.inputs.rightFilter.on("change", (_e, cx2) => {
      this.panes.right.filterQuery = this.inputs.rightFilter.value();
      cx2.notify();
    });
    this.inputs.prompt.on("submit", (_e, cx2) => cx2.spawn(async acx => this.submitInlinePrompt(acx)));

    if (typeof checking === "function" && checking()) {
      return;
    }

    const existing = shouldRedirectOverlayToExistingTab(p, spaces(), panes());
    if (existing) {
      this.dismissed = true;
      run("tab.select", { id: existing.tabId });
      closeOverlay(p.overlay);
      return;
    }

    if (this.mode !== "mini") {
      this.handle.focus();
    }

    cx.spawn(async cx2 => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "focus" && !this.dismissed) {
          this.handle.focus();
          cx2.notify();
        }
      }
    });

    cx.spawn(async cx2 => {
      await this.bootstrapDaemon(cx2);
    });
  }

  close() {
    this.dismissed = true;
    for (const sh of Object.values(this.listScroll || {})) {
      try {
        sh.release();
      } catch {
        // already released
      }
    }
    for (const st of Object.values(this.inputs || {})) {
      try {
        st.release();
      } catch {
        // already released
      }
    }
  }

  persistPaneState() {
    const payload = {
      left: {
        endpoint: this.panes.left.endpoint,
        path: this.panes.left.path,
        showHidden: this.panes.left.showHidden,
        sortBy: this.panes.left.sortBy,
        sortDir: this.panes.left.sortDir
      },
      right: {
        endpoint: this.panes.right.endpoint,
        path: this.panes.right.path,
        showHidden: this.panes.right.showHidden,
        sortBy: this.panes.right.sortBy,
        sortDir: this.panes.right.sortDir
      },
      conflictPolicy: this.conflictPolicy
    };
    setShared("file-transfer.panes", payload);
    try {
      localStorage.setItem("file-transfer.panes", JSON.stringify(payload));
    } catch {
      // ignore storage quota
    }
  }

  publishStatus() {
    const s = this.queueSnapshot.summary || {};
    setShared("file-transfer.status", {
      installed: true,
      activeCount: s.activeCount || 0,
      queuedCount: s.queuedCount || 0,
      overallPct: s.overallPct || 0,
      speedBps: s.speedBps || 0,
      hasConflict: Boolean(s.hasConflict),
      hasError: (s.failedCount || 0) > 0,
      updatedAt: Date.now()
    });
  }

  async bootstrapDaemon(cx) {
    const p = props() ?? {};
    const home = appHome();
    const daemonScript = p.daemonScript || joinParts(home, "mods", "file-transfer", "transfer-daemon.mjs");
    const lockfilePath = p.lockfilePath || joinParts(home, "data", "file-transfer-daemon.json");

    try {
      const res = await exec("node", [daemonScript, "--ensure", lockfilePath], { timeout: 10000 });
      if (res.code !== 0) {
        throw new Error(res.stderr?.trim() || `Daemon exited with code ${res.code}`);
      }
      const info = JSON.parse(res.stdout.trim());
      this.client = createDaemonClient({ port: info.port, token: info.token });
      this.reconnecting = false;
    this.pendingLaunchScheduled = false;
    this.daemonError = null;
      await this.loadMachines(false);

      const saved = loadSavedPanes();
      if (!saved?.right?.endpoint) {
        const activeSpace = spaces().find(s => s.active);
        const preferredRight =
          (activeSpace?.machine && this.machines.some(m => m.name === activeSpace.machine) ? activeSpace.machine : null) ||
          this.machines.find(m => m.state === "connected")?.name ||
          this.machines[0]?.name ||
          "local";
        this.panes.right.endpoint = preferredRight;
      }

      if (this.mode !== "mini") {
        await Promise.all([this.refreshPane("left", cx), this.refreshPane("right", cx)]);
      }
      await this.pollOnce(cx);
      await this.consumePendingLaunch(cx);
      this.schedulePoll(cx);
    } catch (err) {
      this.daemonError = String(err?.message || err);
    }
    cx.notify();
  }

  async loadMachines(refresh = false) {
    if (!this.client) return;
    try {
      const res = await this.client.machines(refresh);
      this.machines = Array.isArray(res?.machines) ? res.machines : [];
    } catch {
      this.machines = [];
    }
  }

  switchPaneEndpoint(side, nextEndpoint, nextPath = "") {
    const pane = this.panes[side];
    pane.endpoint = nextEndpoint;
    pane.path = nextPath;
    pane.parent = null;
    pane.drives = [];
    pane.entries = [];
    pane.truncated = false;
    pane.selected = new Set();
    pane.anchorIndex = null;
    pane.error = null;
    pane._visCache = null;
    pane._summaryCache = null;
    this.listScroll[side]?.scroll_to_item(0, "top");
  }

  async consumePendingLaunch(cx) {
    const launch = shared("file-transfer.launch");
    if (!launch || typeof launch !== "object" || !launch.ts || launch.ts <= this.lastLaunchTs) return;
    this.lastLaunchTs = launch.ts;
    const side = launch.side === "right" ? "right" : "left";
    const pane = this.panes[side];
    const nextEndpoint = launch.endpoint || "local";
    const nextPath = this.normalizeSpacePath(nextEndpoint, launch.path || "");
    if (pane.endpoint !== nextEndpoint) {
      this.switchPaneEndpoint(side, nextEndpoint, nextPath);
    } else {
      pane.path = nextPath;
      pane.selected = new Set();
      pane.anchorIndex = null;
    }
    this.activeSide = side;
    this.persistPaneState();
    if (this.client && this.mode !== "mini") {
      await this.refreshPane(side, cx);
    } else {
      cx.notify();
    }
  }

  normalizeSpacePath(endpoint, rawPath) {
    if (!rawPath) return "";
    if (
      endpoint === "local" &&
      window()?.platform === "windows" &&
      settings()?.wsl &&
      rawPath.startsWith("/")
    ) {
      return translateWslPath(rawPath, String(settings().wsl));
    }
    return rawPath;
  }

  async jumpToActiveSpace(side, cx) {
    const activeSpace = spaces().find(s => s.active);
    if (!activeSpace) return;
    const f = focused();
    const focusedPane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
    const targetEndpoint = activeSpace.machine || "local";
    const rawPath = focusedPane?.cwd || f?.cwd || activeSpace.folder || "";
    const resolvedPath = this.normalizeSpacePath(targetEndpoint, rawPath);

    const pane = this.panes[side];
    if (pane.endpoint !== targetEndpoint) {
      this.switchPaneEndpoint(side, targetEndpoint, resolvedPath);
    } else {
      pane.path = resolvedPath;
      pane.selected = new Set();
      pane.anchorIndex = null;
    }
    this.activeSide = side;
    this.persistPaneState();
    await this.refreshPane(side, cx, true);
  }

  async refreshPane(side, cx, fallbackHomeOnWslErr = false) {
    if (!this.client) return;
    const pane = this.panes[side];
    pane.loading = true;
    pane.error = null;
    cx.notify();

    const prevPath = pane.path;
    try {
      const res = await this.client.list({
        endpoint: pane.endpoint,
        path: pane.path,
        showHidden: true
      });
      pane.path = res.path || pane.path;
      pane.parent = res.parent ?? parentEndpointPath(pane.path);
      pane.drives = res.drives || [];
      pane.entries = res.entries || [];
      pane.truncated = Boolean(res.truncated);
      pane.error = null;
      pane._visCache = null;
      pane._summaryCache = null;
      if (pane.path !== prevPath) {
        this.listScroll[side]?.scroll_to_item(0, "top");
      }
      const validNames = new Set(pane.entries.map(e => e.name));
      pane.selected = new Set([...pane.selected].filter(n => validNames.has(n)));
      this.persistPaneState();
    } catch (err) {
      if (fallbackHomeOnWslErr && isWindowsPath(pane.path) && pane.path.startsWith("\\\\wsl.localhost\\")) {
        pane.path = "";
        notify({ title: "WSL folder unreachable", body: "Fell back to local home directory.", level: "warning" });
        await this.refreshPane(side, cx, false);
        return;
      }
      pane.error = String(err?.message || err);
    } finally {
      pane.loading = false;
      cx.notify();
    }
  }

  schedulePoll(cx) {
    if (this.dismissed || this.pollTimerActive) return;
    if (window()?.visible === false) {
      this.pollingPaused = true;
      return;
    }
    this.pollingPaused = false;
    this.pollTimerActive = true;
    const s = this.queueSnapshot.summary || {};
    const active = (s.activeCount || 0) > 0 || (s.queuedCount || 0) > 0 || Boolean(s.hasConflict);
    const delay = active ? 350 : 2000;
    cx.timer.after(delay, async cx2 => {
      this.pollTimerActive = false;
      if (this.dismissed) return;
      if (window()?.visible === false) {
        this.pollingPaused = true;
        return;
      }
      await this.pollOnce(cx2);
      this.schedulePoll(cx2);
    });
  }

  async pollOnce(cx) {
    if (!this.client || this.dismissed) return;
    try {
      const prevEvents = this.lastEventSeq;
      const snap = await this.client.queue();
      const fp = JSON.stringify(snap);
      const changed = fp !== this.lastQueueFingerprint || snap.eventSeq > prevEvents;
      const s = snap.summary || {};
      const hasWork = (s.activeCount || 0) > 0 || (s.queuedCount || 0) > 0 || Boolean(s.hasConflict);
      if (changed) {
        this.lastQueueFingerprint = fp;
        this.queueSnapshot = snap;
        this.publishStatus();
        if (hasWork && !this.userCollapsedQueue && !this.queueExpanded) {
          this.queueExpanded = true;
        }
      }

      if (snap.eventSeq > prevEvents) {
        this.lastEventSeq = snap.eventSeq;
        for (const ev of snap.recentEvents || []) {
          if (ev.seq <= prevEvents) continue;
          if (ev.type === "completed") {
            for (const side of ["left", "right"]) {
              if (this.panes[side].endpoint === ev.destEndpoint && this.panes[side].path === ev.destDir) {
                await this.refreshPane(side, cx);
              }
            }
            if (window()?.visible === false || this.mode === "mini") {
              notify({
                title: `Transfer complete: ${ev.title}`,
                body: `Saved to ${ev.destEndpoint}:${ev.destDir}`,
                level: "success",
                action: { name: "mod.open", args: { name: "file-transfer" } }
              });
            }
          } else if (ev.type === "failed") {
            if (window()?.visible === false || this.mode === "mini") {
              notify({
                title: `Transfer failed: ${ev.title}`,
                body: `Destination ${ev.destEndpoint}:${ev.destDir}`,
                level: "error",
                action: { name: "mod.open", args: { name: "file-transfer" } }
              });
            }
          }
        }
      }

      if (this.mode === "mini" && !hasWork && this.overlayId) {
        this.dismissed = true;
        closeOverlay(this.overlayId);
        return;
      }
      if (changed) {
        cx.notify();
      }
    } catch (err) {
      if (!err?.status && !this.reconnecting && !this.dismissed) {
        this.reconnecting = true;
        try {
          await this.bootstrapDaemon(cx);
        } finally {
          this.reconnecting = false;
        }
      }
    }
  }

  visibleEntries(side) {
    const pane = this.panes[side];
    const c = pane._visCache;
    if (
      c &&
      c.entries === pane.entries &&
      c.filterQuery === pane.filterQuery &&
      c.showHidden === pane.showHidden &&
      c.sortBy === pane.sortBy &&
      c.sortDir === pane.sortDir
    ) {
      return c.result;
    }
    const result = sortEntries(
      filterEntries(pane.entries, pane.filterQuery, pane.showHidden),
      pane.sortBy,
      pane.sortDir
    );
    pane._visCache = {
      entries: pane.entries,
      filterQuery: pane.filterQuery,
      showHidden: pane.showHidden,
      sortBy: pane.sortBy,
      sortDir: pane.sortDir,
      result
    };
    return result;
  }

  paneSummary(side, vis) {
    const pane = this.panes[side];
    const c = pane._summaryCache;
    if (c && c.vis === vis && c.selected === pane.selected) {
      return c.result;
    }
    const result = summarizeSelection(vis, pane.selected);
    pane._summaryCache = { vis, selected: pane.selected, result };
    return result;
  }

  renderVirtualRow(side, item, t) {
    if (item.kind === "parent") {
      return h_flex()
        .w_full()
        .h(26)
        .flex_none()
        .px(8)
        .gap(8)
        .items_center()
        .cursor_pointer()
        .hover(s => s.bg(t.hover))
        .child(svg("mods/file-transfer/folder.svg").size(13).flex_none().text_color(t.muted))
        .child(div().flex_1().text_color(t.muted).child(".."));
    }
    const pane = this.panes[side];
    const entry = item.entry;
    const selected = pane.selected.has(entry.name);
    const isHidden = entry.name.startsWith(".");
    const isDir = Boolean(entry.dir || entry.targetDir);
    return h_flex()
      .w_full()
      .h(26)
      .flex_none()
      .px(8)
      .gap(8)
      .items_center()
      .cursor_pointer()
      .bg(selected ? t.selected : t.background)
      .hover(s => s.bg(selected ? t.selected : t.hover))
      .child(
        svg(`mods/file-transfer/${isDir ? "folder" : "file"}.svg`)
          .size(13)
          .flex_none()
          .text_color(isDir ? t.accent : t.muted)
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_color(isHidden ? t.dim : t.foreground)
          .child(entry.name + (entry.link ? " →" : ""))
      )
      .child(
        div()
          .w(68)
          .flex_none()
          .text_right()
          .text_size(11)
          .text_color(t.muted)
          .child(entry.dir ? "" : formatBytes(entry.size))
      )
      .child(
        div()
          .w(84)
          .flex_none()
          .text_right()
          .text_size(11)
          .text_color(t.dim)
          .child(formatShortDate(entry.mtime))
      );
  }

  handleRowClick(side, key, vis, cx) {
    const pane = this.panes[side];
    this.activeSide = side;
    this.handle.focus();
    const now = Date.now();
    const recentMods = now - (this.lastMouseDown?.ts || 0) <= 500 ? this.lastMouseDown.modifiers : {};
    const mods = {
      shift: Boolean(recentMods.shift || this.currentModifiers.shift),
      control: Boolean(recentMods.control || this.currentModifiers.control),
      platform: Boolean(recentMods.platform || this.currentModifiers.platform)
    };
    const hasMod = mods.shift || mods.control || mods.platform;
    const isDouble = !hasMod && key === pane.lastClickKey && now - (pane.lastClickAt || 0) <= 450;

    if (key === "..parent..") {
      if (isDouble && pane.parent) {
        pane.lastClickKey = null;
        pane.lastClickAt = 0;
        pane.path = pane.parent;
        pane.selected = new Set();
        pane.anchorIndex = null;
        cx.spawn(async cx2 => this.refreshPane(side, cx2));
      } else {
        pane.lastClickKey = key;
        pane.lastClickAt = now;
        cx.notify();
      }
      return;
    }

    const name = key.startsWith("e:") ? key.slice(2) : key;
    const idx = vis.findIndex(e => e?.name === name);
    if (idx < 0) {
      cx.notify();
      return;
    }
    const entry = vis[idx];
    if (isDouble) {
      pane.lastClickKey = null;
      pane.lastClickAt = 0;
      if (entry.dir || entry.targetDir) {
        pane.path = joinEndpointPath(pane.path, entry.name, pane.endpoint);
        pane.selected = new Set();
        pane.anchorIndex = null;
        cx.spawn(async cx2 => this.refreshPane(side, cx2));
      }
      return;
    }

    const next = computeSelection(vis, pane.selected, pane.anchorIndex, idx, mods);
    pane.selected = next.selected;
    pane.anchorIndex = next.anchorIndex;
    pane.lastClickKey = key;
    pane.lastClickAt = now;
    cx.notify();
  }

  async enqueueSelected(side, cx) {
    if (!this.client) return;
    const pane = this.panes[side];
    const otherSide = side === "left" ? "right" : "left";
    const other = this.panes[otherSide];
    if (!other.path) {
      this.statusLineNote = "Destination folder is not ready";
      cx.notify();
      return;
    }
    const vis = this.visibleEntries(side).filter(e => pane.selected.has(e.name));
    if (vis.length === 0) return;

    try {
      await this.client.enqueue({
        items: vis.map(e => ({
          sourceEndpoint: pane.endpoint,
          sourcePath: joinEndpointPath(pane.path, e.name, pane.endpoint),
          destEndpoint: other.endpoint,
          destDir: other.path,
          kind: e.dir ? "dir" : "file"
        })),
        conflictPolicy: this.conflictPolicy
      });
      this.userCollapsedQueue = false;
      this.queueExpanded = true;
      this.statusLineNote = "";
      await this.pollOnce(cx);
      this.schedulePoll(cx);
    } catch (err) {
      this.statusLineNote = String(err?.message || err);
      notify({ title: "Cannot enqueue transfer", body: this.statusLineNote, level: "error" });
    }
    cx.notify();
  }

  async handleDrop(side, paths, cx) {
    if (!this.client || !Array.isArray(paths) || paths.length === 0) return;
    const target = this.panes[side];
    if (!target.path) return;
    try {
      await this.client.enqueue({
        items: paths.map(p => ({
          sourceEndpoint: "local",
          sourcePath: p,
          destEndpoint: target.endpoint,
          destDir: target.path,
          kind: "auto"
        })),
        conflictPolicy: this.conflictPolicy
      });
      this.userCollapsedQueue = false;
      this.queueExpanded = true;
      await this.pollOnce(cx);
      this.schedulePoll(cx);
    } catch (err) {
      notify({ title: "Drop transfer failed", body: String(err?.message || err), level: "error" });
    }
    cx.notify();
  }

  blurInput(inputKey) {
    this.inputs[inputKey]?.blur();
    this.focusedInputs.delete(inputKey);
  }

  openInlinePrompt(side, kind, initialValue = "", targetName = null) {
    this.deleteConfirm = null;
    this.inlinePrompt = { side, kind, targetName };
    this.inputs.prompt.set_value(initialValue);
    this.inputs.prompt.focus();
  }

  async submitInlinePrompt(cx) {
    if (!this.inlinePrompt || !this.client) return;
    const { side, kind, targetName } = this.inlinePrompt;
    const pane = this.panes[side];
    const name = this.inputs.prompt.value().trim();
    if (!name) return;

    try {
      if (kind === "mkdir") {
        await this.client.mkdir({
          endpoint: pane.endpoint,
          path: joinEndpointPath(pane.path, name, pane.endpoint)
        });
      } else if (kind === "rename" && targetName) {
        await this.client.rename({
          endpoint: pane.endpoint,
          from: joinEndpointPath(pane.path, targetName, pane.endpoint),
          to: joinEndpointPath(pane.path, name, pane.endpoint)
        });
      }
      this.inlinePrompt = null;
      this.blurInput("prompt");
      this.handle.focus();
      await this.refreshPane(side, cx);
    } catch (err) {
      this.statusLineNote = String(err?.message || err);
    }
    cx.notify();
  }

  openDeleteConfirm(side) {
    const pane = this.panes[side];
    const items = this.visibleEntries(side).filter(e => pane.selected.has(e.name));
    if (items.length === 0) return;
    this.inlinePrompt = null;
    this.deleteConfirm = { side, items: items.map(e => ({ name: e.name, dir: Boolean(e.dir) })) };
  }

  async confirmDelete(cx) {
    if (!this.deleteConfirm || !this.client) return;
    const { side, items } = this.deleteConfirm;
    const pane = this.panes[side];
    try {
      await this.client.remove({
        endpoint: pane.endpoint,
        paths: items.map(item => joinEndpointPath(pane.path, item.name, pane.endpoint))
      });
      this.deleteConfirm = null;
      pane.selected = new Set();
      await this.refreshPane(side, cx);
    } catch (err) {
      this.statusLineNote = String(err?.message || err);
    }
    cx.notify();
  }

  async submitPathEdit(side, cx) {
    const pane = this.panes[side];
    const inputKey = side === "left" ? "leftPath" : "rightPath";
    const input = this.inputs[inputKey];
    const nextPath = input.value().trim();
    pane.pathEditOpen = false;
    this.blurInput(inputKey);
    this.handle.focus();
    if (nextPath) {
      pane.path = nextPath;
      pane.selected = new Set();
      await this.refreshPane(side, cx);
    } else {
      cx.notify();
    }
  }

  swapPanes(cx) {
    const tmp = this.panes.left;
    this.panes.left = this.panes.right;
    this.panes.right = tmp;
    this.panes.left.pathEditOpen = false;
    this.panes.right.pathEditOpen = false;
    this.inlinePrompt = null;
    this.deleteConfirm = null;
    this.blurInput("prompt");
    this.blurInput("leftPath");
    this.blurInput("rightPath");
    this.inputs.leftPath.set_value(this.panes.left.path || "");
    this.inputs.rightPath.set_value(this.panes.right.path || "");
    this.inputs.leftFilter.set_value(this.panes.left.filterQuery || "");
    this.inputs.rightFilter.set_value(this.panes.right.filterQuery || "");
    this.activeSide = this.activeSide === "left" ? "right" : "left";
    this.handle.focus();
    this.persistPaneState();
    cx.notify();
  }

  handleWindowClose() {
    const s = this.queueSnapshot.summary || {};
    const hasWork = (s.activeCount || 0) > 0 || (s.queuedCount || 0) > 0 || Boolean(s.hasConflict);
    const hasTab = Boolean(findExistingTransferTab(spaces(), panes()));
    if (hasWork && !hasTab) {
      openOverlay({
        mod: "file-transfer",
        kind: "window",
        key: "file-transfer-mini",
        width: 256,
        height: 36,
        props: { mode: "mini" }
      });
    }
    this.dismissed = true;
    if (this.overlayId) closeOverlay(this.overlayId);
  }

  switchToTab() {
    this.persistPaneState();
    run("tab.new", {
      name: "File Transfer",
      mod: "file-transfer",
      props: { mode: "tab" }
    });
    this.dismissed = true;
    if (this.overlayId) closeOverlay(this.overlayId);
  }

  switchToWindow() {
    this.persistPaneState();
    const activeTab = findExistingTransferTab(spaces(), panes());
    if (activeTab?.tabId) {
      run("tab.close", { id: activeTab.tabId, confirmed: true });
    } else {
      run("tab.close", { confirmed: true });
    }
    openOverlay({
      mod: "file-transfer",
      kind: "window",
      key: "file-transfer",
      width: 0.86,
      height: 0.84,
      props: { mode: "window", fromTab: true }
    });
  }

  handleKeyDown(e, cx) {
    const key = (e.key || "").toLowerCase();
    const ks = (e.keystroke || "").toLowerCase();
    const activePane = this.panes[this.activeSide];

    if (key === "escape") {
      if (this.openPopup) {
        this.openPopup = null;
        cx.notify();
        cx.stop_propagation();
        return;
      }
      if (this.inlinePrompt) {
        this.inlinePrompt = null;
        this.blurInput("prompt");
        this.handle.focus();
        cx.notify();
        cx.stop_propagation();
        return;
      }
      if (this.deleteConfirm) {
        this.deleteConfirm = null;
        this.handle.focus();
        cx.notify();
        cx.stop_propagation();
        return;
      }
      if (activePane.pathEditOpen) {
        activePane.pathEditOpen = false;
        this.blurInput(this.activeSide === "left" ? "leftPath" : "rightPath");
        this.handle.focus();
        cx.notify();
        cx.stop_propagation();
        return;
      }
      if (activePane.filterOpen) {
        activePane.filterOpen = false;
        activePane.filterQuery = "";
        const finpKey = this.activeSide === "left" ? "leftFilter" : "rightFilter";
        this.inputs[finpKey].set_value("");
        this.blurInput(finpKey);
        this.handle.focus();
        cx.notify();
        cx.stop_propagation();
        return;
      }
      if (this.mode === "window") {
        this.handleWindowClose();
        cx.stop_propagation();
        return;
      }
    }

    if (this.focusedInputs.size > 0) return;

    if (key === "tab") {
      this.activeSide = this.activeSide === "left" ? "right" : "left";
      cx.notify();
      cx.stop_propagation();
    } else if (key === "f5") {
      cx.spawn(async cx2 => this.enqueueSelected(this.activeSide, cx2));
      cx.stop_propagation();
    } else if (key === "f2") {
      const visibleSelected = filterVisibleSelectedEntries(this.visibleEntries(this.activeSide), activePane.selected);
      if (visibleSelected.length === 1) {
        const only = visibleSelected[0].name;
        this.openInlinePrompt(this.activeSide, "rename", only, only);
        cx.notify();
      }
      cx.stop_propagation();
    } else if (key === "delete") {
      this.openDeleteConfirm(this.activeSide);
      cx.notify();
      cx.stop_propagation();
    } else if (key === "backspace") {
      if (activePane.parent) {
        activePane.path = activePane.parent;
        activePane.selected = new Set();
        cx.spawn(async cx2 => this.refreshPane(this.activeSide, cx2));
      }
      cx.stop_propagation();
    } else if (ks === "ctrl-a" || ks === "cmd-a") {
      const vis = this.visibleEntries(this.activeSide);
      activePane.selected = new Set(vis.map(item => item.name));
      cx.notify();
      cx.stop_propagation();
    } else if (ks === "ctrl-f" || ks === "cmd-f") {
      activePane.filterOpen = !activePane.filterOpen;
      const finpKey = this.activeSide === "left" ? "leftFilter" : "rightFilter";
      const finp = this.inputs[finpKey];
      if (activePane.filterOpen) finp.focus();
      else {
        activePane.filterQuery = "";
        finp.set_value("");
        this.blurInput(finpKey);
        this.handle.focus();
      }
      cx.notify();
      cx.stop_propagation();
    } else if (ks === "ctrl-r" || ks === "cmd-r") {
      cx.spawn(async cx2 => this.refreshPane(this.activeSide, cx2));
      cx.stop_propagation();
    }
  }

  renderMini(t) {
    const s = this.queueSnapshot.summary || {};
    const label = s.hasConflict
      ? "⚠ Conflict"
      : `${s.overallPct || 0}% · ${formatSpeed(s.speedBps || 0)}`;
    const dotColor = s.hasConflict ? t.working : (s.failedCount || 0) > 0 ? t.blocked : t.done;

    return h_flex()
      .id("ft-mini-pill")
      .size_full()
      .px(10)
      .gap(8)
      .items_center()
      .bg(t.popover)
      .text_color(t.foreground)
      .text_size(12)
      .child(
        h_flex()
          .id("ft-mini-restore")
          .flex_1()
          .min_w(0)
          .gap(7)
          .items_center()
          .cursor_pointer()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click(() => {
            openOverlay({
              mod: "file-transfer",
              kind: "window",
              key: "file-transfer",
              width: 0.86,
              height: 0.84,
              props: { mode: "window" }
            });
            this.dismissed = true;
            if (this.overlayId) closeOverlay(this.overlayId);
          })
          .child(div().size(7).flex_none().rounded(4).bg(dotColor))
          .child(svg("mods/file-transfer/transfer.svg").size(13).flex_none().text_color(t.accent))
          .child(div().flex_1().truncate().font_medium().child(label))
      )
      .child(
        h_flex()
          .id("ft-mini-close")
          .w(20)
          .h(20)
          .rounded(4)
          .items_center()
          .justify_center()
          .cursor_pointer()
          .text_color(t.muted)
          .hover(st => st.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click(() => {
            this.dismissed = true;
            if (this.overlayId) closeOverlay(this.overlayId);
          })
          .child("✕")
      );
  }

  renderTopBar(t) {
    const policyLabel = { ask: "Ask", overwrite: "Overwrite", skip: "Skip", rename: "Rename" }[this.conflictPolicy] || "Ask";
    const chips = this.machines.slice(0, 4).map(m =>
      h_flex()
        .id(`ft-chip-${m.name}`)
        .flex_none()
        .h(22)
        .px(8)
        .gap(5)
        .items_center()
        .rounded(5)
        .cursor_pointer()
        .bg(t.surface)
        .border_1()
        .border_color(t.border)
        .hover(s => s.bg(t.hover))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          const targetSide = this.panes.left.endpoint === "local" ? "right" : this.activeSide;
          this.switchPaneEndpoint(targetSide, m.name);
          cx.spawn(async cx2 => this.refreshPane(targetSide, cx2));
        })
        .child(div().size(6).flex_none().rounded(3).bg(m.state === "connected" ? t.done : t.dim))
        .child(div().text_size(11).text_color(t.foreground).child(m.name))
    );

    const policyTrigger = h_flex()
      .id("ft-policy-trigger")
      .flex_none()
      .h(24)
      .px(8)
      .gap(4)
      .items_center()
      .rounded(5)
      .cursor_pointer()
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .hover(s => s.bg(t.hover))
      .text_size(11)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        this.openPopup = this.openPopup === "policy" ? null : "policy";
        cx.notify();
      })
      .child(div().text_color(t.muted).child("Conflict:"))
      .child(div().font_semibold().text_color(t.foreground).child(`${policyLabel} ▾`));

    const policyPopup = Popup.new("ft-policy-popup", policyTrigger)
      .anchor("bottom_right")
      .when(this.openPopup === "policy", el =>
        el.content(
          v_flex()
            .w(150)
            .p(4)
            .gap(2)
            .rounded(7)
            .bg(t.popover)
            .border_1()
            .border_color(t.border)
            .shadow_md()
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_mouse_down_out((_e, cx) => {
              this.openPopup = null;
              cx.notify();
            })
            .children(
              [
                { id: "ask", label: "Ask" },
                { id: "overwrite", label: "Overwrite" },
                { id: "skip", label: "Skip" },
                { id: "rename", label: "Rename (Keep Both)" }
              ].map(opt =>
                h_flex()
                  .id(`ft-policy-${opt.id}`)
                  .h(24)
                  .px(8)
                  .items_center()
                  .rounded(4)
                  .cursor_pointer()
                  .text_size(11.5)
                  .bg(this.conflictPolicy === opt.id ? t.selected : t.popover)
                  .text_color(t.foreground)
                  .hover(s => s.bg(t.hover))
                  .on_click((_e, cx) => {
                    this.conflictPolicy = opt.id;
                    this.openPopup = null;
                    this.persistPaneState();
                    cx.notify();
                  })
                  .child(opt.label)
              )
            )
        )
      );

    return h_flex()
      .id("ft-top-bar")
      .h(38)
      .flex_none()
      .px(12)
      .gap(8)
      .items_center()
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .child(svg("mods/file-transfer/transfer.svg").size(15).flex_none().text_color(t.accent))
      .child(div().flex_none().font_semibold().text_size(13).child("File Transfer"))
      .child(h_flex().gap(5).items_center().children(chips))
      .child(div().flex_1())
      .child(
        h_flex()
          .id("ft-swap-panes")
          .flex_none()
          .w(26)
          .h(24)
          .rounded(5)
          .items_center()
          .justify_center()
          .cursor_pointer()
          .bg(t.surface)
          .border_1()
          .border_color(t.border)
          .hover(s => s.bg(t.hover))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => this.swapPanes(cx))
          .child(svg("mods/file-transfer/swap.svg").size(13).text_color(t.muted))
      )
      .child(policyPopup)
      .when(this.mode === "window", el =>
        el
          .child(
            h_flex()
              .id("ft-to-tab")
              .flex_none()
              .h(24)
              .px(8)
              .items_center()
              .rounded(5)
              .cursor_pointer()
              .text_size(11)
              .bg(t.surface)
              .border_1()
              .border_color(t.border)
              .text_color(t.foreground)
              .hover(s => s.bg(t.hover))
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click(() => this.switchToTab())
              .child("↗ Tab")
          )
          .child(
            h_flex()
              .id("ft-close-btn")
              .flex_none()
              .w(24)
              .h(24)
              .rounded(5)
              .items_center()
              .justify_center()
              .cursor_pointer()
              .text_color(t.muted)
              .hover(s => s.bg(t.hover).text_color(t.foreground))
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click(() => this.handleWindowClose())
              .child("✕")
          )
      )
      .when(this.mode === "tab", el =>
        el.child(
          h_flex()
            .id("ft-to-window")
            .flex_none()
            .h(24)
            .px(8)
            .items_center()
            .rounded(5)
            .cursor_pointer()
            .text_size(11)
            .bg(t.surface)
            .border_1()
            .border_color(t.border)
            .text_color(t.foreground)
            .hover(s => s.bg(t.hover))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click(() => this.switchToWindow())
            .child("↙ Window")
        )
      );
  }

  renderPane(side, t) {
    const pane = this.panes[side];
    const otherSide = side === "left" ? "right" : "left";
    const other = this.panes[otherSide];
    const isActive = this.activeSide === side;
    const vis = this.visibleEntries(side);
    const summary = this.paneSummary(side, vis);
    const items = buildPaneListItems(vis, pane.parent);
    const popupKey = `endpoint-${side}`;
    const driveKey = `drives-${side}`;
    const endpointLabel = pane.endpoint === "local" ? "Local" : pane.endpoint;
    const machineInfo = this.machines.find(m => m.name === pane.endpoint);

    const endpointTrigger = h_flex()
      .id(`ft-ep-trigger-${side}`)
      .h(22)
      .px(8)
      .gap(6)
      .items_center()
      .rounded(5)
      .cursor_pointer()
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .hover(s => s.bg(t.hover))
      .on_click((_e, cx) => {
        this.activeSide = side;
        this.openPopup = this.openPopup === popupKey ? null : popupKey;
        if (this.openPopup === popupKey) {
          cx.spawn(async cx2 => {
            await this.loadMachines(true);
            cx2.notify();
          });
        }
        cx.notify();
      })
      .child(
        div()
          .size(6)
          .flex_none()
          .rounded(3)
          .bg(pane.endpoint === "local" ? t.accent : machineInfo?.state === "connected" ? t.done : t.dim)
      )
      .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child(`${endpointLabel} ▾`));

    const endpointPopup = Popup.new(`ft-ep-popup-${side}`, endpointTrigger)
      .anchor("bottom_left")
      .when(this.openPopup === popupKey, el =>
        el.content(
          v_flex()
            .w(200)
            .p(4)
            .gap(2)
            .rounded(7)
            .bg(t.popover)
            .border_1()
            .border_color(t.border)
            .shadow_md()
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_mouse_down_out((_e, cx) => {
              this.openPopup = null;
              cx.notify();
            })
            .child(
              h_flex()
                .id(`ft-ep-${side}-local`)
                .h(24)
                .px(8)
                .gap(6)
                .items_center()
                .rounded(4)
                .cursor_pointer()
                .text_size(11.5)
                .bg(pane.endpoint === "local" ? t.selected : t.popover)
                .hover(s => s.bg(t.hover))
                .on_click((_e, cx) => {
                  this.switchPaneEndpoint(side, "local");
                  this.openPopup = null;
                  cx.spawn(async cx2 => this.refreshPane(side, cx2));
                })
                .child(div().size(6).rounded(3).bg(t.accent))
                .child("Local")
            )
            .children(
              this.machines.map(m =>
                h_flex()
                  .id(`ft-ep-${side}-${m.name}`)
                  .h(24)
                  .px(8)
                  .gap(6)
                  .items_center()
                  .rounded(4)
                  .cursor_pointer()
                  .text_size(11.5)
                  .bg(pane.endpoint === m.name ? t.selected : t.popover)
                  .hover(s => s.bg(t.hover))
                  .on_click((_e, cx) => {
                    this.switchPaneEndpoint(side, m.name);
                    this.openPopup = null;
                    cx.spawn(async cx2 => this.refreshPane(side, cx2));
                  })
                  .child(div().size(6).rounded(3).bg(m.state === "connected" ? t.done : t.dim))
                  .child(div().flex_1().truncate().child(m.name))
                  .when(m.via, el2 => el2.child(div().text_size(10).text_color(t.dim).child("via")))
              )
            )
            .child(div().h(1).my(2).bg(t.border))
            .child(
              h_flex()
                .id(`ft-ep-add-${side}`)
                .h(24)
                .px(8)
                .items_center()
                .rounded(4)
                .cursor_pointer()
                .text_size(11.5)
                .text_color(t.accent)
                .hover(s => s.bg(t.hover))
                .on_click((_e, cx) => {
                  this.openPopup = null;
                  run("app.settings", { section: "machines" });
                  cx.notify();
                })
                .child("+ Add machine…")
            )
        )
      );

    const paneHeader = h_flex()
      .h(28)
      .flex_none()
      .px(8)
      .gap(6)
      .items_center()
      .bg(isActive ? t.surface : t.chrome)
      .border_b(1)
      .border_color(t.border)
      .child(endpointPopup)
      .child(div().flex_1())
      .child(
        h_flex()
          .id(`ft-space-jump-${side}`)
          .h(20)
          .px(6)
          .gap(4)
          .items_center()
          .rounded(4)
          .cursor_pointer()
          .text_size(11)
          .text_color(t.muted)
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => cx.spawn(async cx2 => this.jumpToActiveSpace(side, cx2)))
          .child(svg("mods/file-transfer/target.svg").size(12).text_color(t.accent))
          .child("Space")
      );

    const driveLabel = isWindowsPath(pane.path) && /^[A-Za-z]:/.test(pane.path) ? `${pane.path.slice(0, 2)} ▾` : "Drive ▾";
    const drivePopup =
      pane.drives.length > 0
        ? Popup.new(
            `ft-drive-popup-${side}`,
            h_flex()
              .id(`ft-drive-trigger-${side}`)
              .flex_none()
              .h(22)
              .px(6)
              .items_center()
              .rounded(4)
              .cursor_pointer()
              .text_size(11)
              .bg(t.surface)
              .border_1()
              .border_color(t.border)
              .hover(s => s.bg(t.hover))
              .on_click((_e, cx) => {
                this.openPopup = this.openPopup === driveKey ? null : driveKey;
                cx.notify();
              })
              .child(driveLabel)
          )
            .anchor("bottom_left")
            .when(this.openPopup === driveKey, el =>
              el.content(
                v_flex()
                  .w(84)
                  .p(4)
                  .gap(2)
                  .rounded(6)
                  .bg(t.popover)
                  .border_1()
                  .border_color(t.border)
                  .shadow_md()
                  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                  .on_mouse_down_out((_e, cx) => {
                    this.openPopup = null;
                    cx.notify();
                  })
                  .children(
                    pane.drives.map(drv =>
                      h_flex()
                        .id(`ft-drv-${side}-${drv}`)
                        .h(22)
                        .px(8)
                        .items_center()
                        .rounded(4)
                        .cursor_pointer()
                        .text_size(11)
                        .hover(s => s.bg(t.hover))
                        .on_click((_e, cx) => {
                          pane.path = drv;
                          pane.selected = new Set();
                          this.openPopup = null;
                          cx.spawn(async cx2 => this.refreshPane(side, cx2));
                        })
                        .child(drv)
                    )
                  )
              )
            )
        : null;

    const iconBtn = (id, iconPath, active, handler) =>
      h_flex()
        .id(id)
        .flex_none()
        .w(22)
        .h(22)
        .rounded(4)
        .items_center()
        .justify_center()
        .cursor_pointer()
        .bg(active ? t.selected : t.surface)
        .border_1()
        .border_color(t.border)
        .hover(s => s.bg(t.hover))
        .on_click(handler)
        .child(svg(iconPath).size(12).text_color(active ? t.foreground : t.muted));

    const filterInputKey = side === "left" ? "leftFilter" : "rightFilter";
    const pathInputState = side === "left" ? this.inputs.leftPath : this.inputs.rightPath;
    const filterInputState = this.inputs[filterInputKey];

    const navBar = h_flex()
      .h(32)
      .flex_none()
      .px(8)
      .gap(4)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .when(Boolean(drivePopup), el => el.child(drivePopup))
      .child(
        iconBtn(`ft-up-${side}`, "mods/file-transfer/up.svg", false, (_e, cx) => {
          if (pane.parent) {
            pane.path = pane.parent;
            pane.selected = new Set();
            cx.spawn(async cx2 => this.refreshPane(side, cx2));
          }
        })
      )
      .child(
        iconBtn(`ft-home-${side}`, "mods/file-transfer/home.svg", false, (_e, cx) => {
          pane.path = "";
          pane.selected = new Set();
          cx.spawn(async cx2 => this.refreshPane(side, cx2));
        })
      )
      .child(
        iconBtn(`ft-refresh-${side}`, "mods/file-transfer/refresh.svg", false, (_e, cx) => {
          cx.spawn(async cx2 => this.refreshPane(side, cx2));
        })
      )
      .child(
        pane.pathEditOpen
          ? h_flex()
              .flex_1()
              .min_w(0)
              .h(22)
              .px(6)
              .items_center()
              .rounded(4)
              .bg(t.background)
              .border_1()
              .border_color(t.accent)
              .child(Input.new(pathInputState).flex_1().h_full().text_size(11.5).text_color(t.foreground))
          : h_flex()
              .id(`ft-path-bar-${side}`)
              .flex_1()
              .min_w(0)
              .h(22)
              .px(7)
              .items_center()
              .rounded(4)
              .cursor_text()
              .bg(t.background)
              .border_1()
              .border_color(t.border)
              .hover(s => s.border_color(t.accent))
              .on_click((_e, cx) => {
                this.activeSide = side;
                pane.pathEditOpen = true;
                pathInputState.set_value(pane.path || "");
                pathInputState.focus();
                cx.notify();
              })
              .child(div().flex_1().truncate().text_size(11.5).text_color(t.foreground).child(pane.path || "…"))
      )
      .child(
        iconBtn(`ft-filter-${side}`, "mods/file-transfer/search.svg", pane.filterOpen, (_e, cx) => {
          pane.filterOpen = !pane.filterOpen;
          if (pane.filterOpen) {
            filterInputState.focus();
          } else {
            pane.filterQuery = "";
            filterInputState.set_value("");
            this.blurInput(filterInputKey);
            this.handle.focus();
          }
          cx.notify();
        })
      )
      .child(
        h_flex()
          .id(`ft-hidden-${side}`)
          .flex_none()
          .h(22)
          .px(6)
          .items_center()
          .rounded(4)
          .cursor_pointer()
          .text_size(11)
          .bg(pane.showHidden ? t.selected : t.surface)
          .border_1()
          .border_color(t.border)
          .text_color(pane.showHidden ? t.foreground : t.muted)
          .hover(s => s.bg(t.hover))
          .on_click((_e, cx) => {
            pane.showHidden = !pane.showHidden;
            this.persistPaneState();
            cx.notify();
          })
          .child(".*")
      );

    const visibleSelected = filterVisibleSelectedEntries(vis, pane.selected);
    const selCount = visibleSelected.length;
    const ctaVisual = resolveTransferActionVisual(pane.endpoint, other.endpoint, selCount, side);
    const smallActionBtn = (id, text, enabled, handler) =>
      h_flex()
        .id(id)
        .flex_none()
        .h(22)
        .px(7)
        .items_center()
        .rounded(4)
        .cursor_pointer()
        .text_size(11)
        .bg(t.surface)
        .border_1()
        .border_color(t.border)
        .text_color(enabled ? t.foreground : t.dim)
        .when(enabled, el => el.hover(s => s.bg(t.hover)).on_click(handler))
        .child(text);

    const actionBar = h_flex()
      .h(30)
      .flex_none()
      .px(8)
      .gap(5)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .child(
        h_flex()
          .id(`ft-cta-${side}`)
          .flex_none()
          .h(22)
          .px(9)
          .gap(5)
          .items_center()
          .rounded(4)
          .cursor_pointer()
          .text_size(11)
          .font_semibold()
          .bg(selCount > 0 ? t.solid : t.surface)
          .text_color(selCount > 0 ? t.solid_foreground : t.dim)
          .when(selCount > 0, el => el.on_click((_e, cx) => cx.spawn(async cx2 => this.enqueueSelected(side, cx2))))
          .when(Boolean(ctaVisual.icon), el =>
            el.child(
              svg(`mods/file-transfer/${ctaVisual.icon}`)
                .size(12)
                .flex_none()
                .text_color(selCount > 0 ? t.solid_foreground : t.dim)
            )
          )
          .child(ctaVisual.label)
      )
      .child(smallActionBtn(`ft-mkdir-${side}`, "+ Folder", Boolean(pane.path), (_e, cx) => {
        this.openInlinePrompt(side, "mkdir", "");
        cx.notify();
      }))
      .child(smallActionBtn(`ft-rename-${side}`, "Rename", selCount === 1, (_e, cx) => {
        const only = visibleSelected[0].name;
        this.openInlinePrompt(side, "rename", only, only);
        cx.notify();
      }))
      .child(smallActionBtn(`ft-del-${side}`, "Del", selCount > 0, (_e, cx) => {
        this.openDeleteConfirm(side);
        cx.notify();
      }))
      .child(div().flex_1())
      .child(
        smallActionBtn(`ft-copy-${side}`, "Copy Path", Boolean(pane.path), (_e, cx) => {
          const target = selCount === 1 ? joinEndpointPath(pane.path, visibleSelected[0].name, pane.endpoint) : pane.path;
          cx.write_to_clipboard(target);
          this.statusLineNote = `Copied: ${target}`;
          cx.notify();
        })
      );

    const promptBar =
      this.inlinePrompt?.side === side
        ? h_flex()
            .h(30)
            .flex_none()
            .px(8)
            .gap(6)
            .items_center()
            .bg(t.chrome)
            .border_b(1)
            .border_color(t.border)
            .child(
              div()
                .flex_none()
                .text_size(11)
                .font_semibold()
                .text_color(t.accent)
                .child(this.inlinePrompt.kind === "mkdir" ? "New folder:" : "Rename to:")
            )
            .child(
              h_flex()
                .flex_1()
                .min_w(0)
                .h(22)
                .px(6)
                .items_center()
                .rounded(4)
                .bg(t.background)
                .border_1()
                .border_color(t.accent)
                .child(Input.new(this.inputs.prompt).flex_1().h_full().text_size(11.5).text_color(t.foreground))
            )
            .child(
              h_flex()
                .id(`ft-prompt-ok-${side}`)
                .h(20)
                .px(8)
                .items_center()
                .rounded(4)
                .cursor_pointer()
                .text_size(11)
                .bg(t.solid)
                .text_color(t.solid_foreground)
                .on_click((_e, cx) => cx.spawn(async cx2 => this.submitInlinePrompt(cx2)))
                .child("OK")
            )
            .child(
              h_flex()
                .id(`ft-prompt-cancel-${side}`)
                .h(20)
                .px(6)
                .items_center()
                .rounded(4)
                .cursor_pointer()
                .text_size(11)
                .text_color(t.muted)
                .hover(s => s.bg(t.hover))
                .on_click((_e, cx) => {
                  this.inlinePrompt = null;
                  this.blurInput("prompt");
                  this.handle.focus();
                  cx.notify();
                })
                .child("Cancel")
            )
        : null;

    let deleteBar = null;
    if (this.deleteConfirm?.side === side) {
      const folderCount = this.deleteConfirm.items.filter(i => i.dir).length;
      const fileCount = this.deleteConfirm.items.length - folderCount;
      const parts = [];
      if (fileCount > 0) parts.push(`${fileCount} file${fileCount === 1 ? "" : "s"}`);
      if (folderCount > 0) parts.push(`${folderCount} folder${folderCount === 1 ? "" : "s"}`);
      deleteBar = h_flex()
        .h(30)
        .flex_none()
        .px(8)
        .gap(8)
        .items_center()
        .bg(t.surface)
        .border_b(1)
        .border_color(t.blocked)
        .child(
          div()
            .flex_1()
            .truncate()
            .text_size(11)
            .text_color(folderCount > 0 ? t.blocked : t.foreground)
            .child(
              folderCount > 0
                ? `Warning: permanently delete ${parts.join(" and ")} (recursive)?`
                : `Delete ${parts.join(" and ")} permanently?`
            )
        )
        .child(
          h_flex()
            .id(`ft-del-confirm-${side}`)
            .flex_none()
            .h(20)
            .px(8)
            .items_center()
            .rounded(4)
            .cursor_pointer()
            .text_size(11)
            .font_semibold()
            .bg(t.blocked)
            .text_color(t.solid_foreground)
            .on_click((_e, cx) => cx.spawn(async cx2 => this.confirmDelete(cx2)))
            .child("Delete permanently")
        )
        .child(
          h_flex()
            .id(`ft-del-cancel-${side}`)
            .flex_none()
            .h(20)
            .px(6)
            .items_center()
            .rounded(4)
            .cursor_pointer()
            .text_size(11)
            .text_color(t.muted)
            .hover(s => s.bg(t.hover))
            .on_click((_e, cx) => {
              this.deleteConfirm = null;
              cx.notify();
            })
            .child("Cancel")
        );
    }

    const toggleSort = col => (_e, cx) => {
      if (pane.sortBy === col) {
        pane.sortDir = pane.sortDir === "asc" ? "desc" : "asc";
      } else {
        pane.sortBy = col;
        pane.sortDir = "asc";
      }
      this.persistPaneState();
      cx.notify();
    };
    const sortArrow = col => (pane.sortBy === col ? (pane.sortDir === "asc" ? " ▲" : " ▼") : "");

    const colHeader = h_flex()
      .h(24)
      .flex_none()
      .px(8)
      .gap(8)
      .items_center()
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .text_size(11)
      .text_color(t.muted)
      .child(
        div()
          .id(`ft-sort-name-${side}`)
          .flex_1()
          .min_w(0)
          .cursor_pointer()
          .on_click(toggleSort("name"))
          .child(`Name${sortArrow("name")}`)
      )
      .child(
        div()
          .id(`ft-sort-size-${side}`)
          .w(68)
          .flex_none()
          .text_right()
          .cursor_pointer()
          .on_click(toggleSort("size"))
          .child(`Size${sortArrow("size")}`)
      )
      .child(
        div()
          .id(`ft-sort-mtime-${side}`)
          .w(84)
          .flex_none()
          .text_right()
          .cursor_pointer()
          .on_click(toggleSort("mtime"))
          .child(`Modified${sortArrow("mtime")}`)
      );

    const summaryBar = h_flex()
      .h(24)
      .flex_none()
      .px(8)
      .items_center()
      .justify_between()
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(11)
      .text_color(t.muted)
      .child(`${summary.selectedCount} of ${summary.totalCount} selected · ${formatBytes(summary.selectedBytes)} / ${formatBytes(summary.totalBytes)}`)
      .when(pane.truncated, el => el.child(div().text_color(t.working).child("Capped at 5,000")));

    return v_flex()
      .id(`ft-pane-${side}`)
      .size_full()
      .min_h(0)
      .bg(t.background)
      .border_1()
      .border_color(isActive ? t.accent : t.border)
      .on_mouse_down("left", (_e, cx) => {
        if (this.activeSide !== side) {
          this.activeSide = side;
          cx.notify();
        }
      })
      .child(paneHeader)
      .child(navBar)
      .when(pane.filterOpen, el =>
        el.child(
          h_flex()
            .h(28)
            .flex_none()
            .px(8)
            .gap(6)
            .items_center()
            .bg(t.surface)
            .border_b(1)
            .border_color(t.border)
            .child(svg("mods/file-transfer/search.svg").size(12).text_color(t.muted))
            .child(Input.new(filterInputState).flex_1().h(20).text_size(11.5).text_color(t.foreground))
        )
      )
      .child(actionBar)
      .when(Boolean(promptBar), el => el.child(promptBar))
      .when(Boolean(deleteBar), el => el.child(deleteBar))
      .child(colHeader)
      .when(Boolean(pane.error), el =>
        el.child(
          div()
            .flex_none()
            .px(10)
            .py(6)
            .bg(t.surface)
            .border_b(1)
            .border_color(t.blocked)
            .text_size(11.5)
            .text_color(t.blocked)
            .child(pane.error)
        )
      )
      .child(
        div()
          .id(`ft-list-${side}`)
          .flex_1()
          .min_h(0)
          .relative()
          .on_mouse_down("left", (e, cx) => {
            this.activeSide = side;
            this.lastMouseDown = { modifiers: e.modifiers || {}, clickCount: e.click_count || 1, ts: Date.now() };
            this.handle.focus();
            cx.notify();
          })
          .on_drop((event, cx) => cx.spawn(async cx2 => this.handleDrop(side, event.paths, cx2)))
          .when(items.length > 0, el =>
            el
              .child(
                v_virtual_list(
                  `ft-vlist-${side}`,
                  items.length,
                  26,
                  idx => items[idx]?.key ?? String(idx),
                  range => {
                    const out = [];
                    for (let i = range.start; i < range.end; i += 1) {
                      out.push(this.renderVirtualRow(side, items[i], t));
                    }
                    return out;
                  }
                )
                  .size_full()
                  .track_scroll(this.listScroll[side])
                  .on_item_click((key, cx) => this.handleRowClick(side, key, vis, cx))
              )
              .child(Scrollbar.vertical(`ft-vlist-${side}`).viewport_from_layout().absolute().inset_0())
          )
          .when(items.length === 0 && !pane.loading && !pane.error, el =>
            el.child(div().p(12).text_size(11.5).text_color(t.dim).child("Empty folder"))
          )
      )
      .child(summaryBar);
  }

  renderQueueHeader(t) {
    const s = this.queueSnapshot.summary || {};
    const jobs = this.queueSnapshot.jobs || [];
    const hasPaused = (s.pausedCount || 0) > 0;
    const hasActive = (s.activeCount || 0) > 0 || (s.queuedCount || 0) > 0;
    const hasDone = jobs.some(j => j.status === "completed" || j.status === "cancelled");

    const qBtn = (id, label, handler) =>
      h_flex()
        .id(id)
        .flex_none()
        .h(20)
        .px(7)
        .items_center()
        .rounded(4)
        .cursor_pointer()
        .text_size(11)
        .bg(t.surface)
        .border_1()
        .border_color(t.border)
        .text_color(t.foreground)
        .hover(st => st.bg(t.hover))
        .on_click(handler)
        .child(label);

    return h_flex()
      .id("ft-queue-header")
      .h(32)
      .flex_none()
      .px(10)
      .gap(8)
      .items_center()
      .bg(t.chrome)
      .border_t(1)
      .border_b(this.queueExpanded ? 1 : 0)
      .border_color(t.border)
      .child(
        h_flex()
          .id("ft-queue-toggle")
          .gap(6)
          .items_center()
          .cursor_pointer()
          .on_click((_e, cx) => {
            this.queueExpanded = !this.queueExpanded;
            this.userCollapsedQueue = !this.queueExpanded;
            cx.notify();
          })
          .child(div().text_size(11).text_color(t.muted).child(this.queueExpanded ? "▾" : "▸"))
          .child(
            div()
              .font_semibold()
              .text_size(11.5)
              .child(`Queue (${s.activeCount || 0} active · ${s.completedCount || 0} done)`)
          )
      )
      .when((s.speedBps || 0) > 0, el =>
        el.child(div().text_size(11).text_color(t.accent).child(formatSpeed(s.speedBps)))
      )
      .child(div().flex_1())
      .when(hasActive, el =>
        el.child(
          qBtn("ft-q-pause-all", "⏸ Pause All", (_e, cx) => {
            cx.spawn(async cx2 => {
              await this.client?.queueAction({ action: "pause-all" });
              await this.pollOnce(cx2);
            });
          })
        )
      )
      .when(hasPaused, el =>
        el.child(
          qBtn("ft-q-resume-all", "▶ Resume All", (_e, cx) => {
            cx.spawn(async cx2 => {
              await this.client?.queueAction({ action: "resume-all" });
              await this.pollOnce(cx2);
              this.schedulePoll(cx2);
            });
          })
        )
      )
      .when(hasActive, el =>
        el.child(
          qBtn("ft-q-cancel-all", "✕ Cancel", (_e, cx) => {
            cx.spawn(async cx2 => {
              await this.client?.queueAction({ action: "cancel-active" });
              await this.pollOnce(cx2);
            });
          })
        )
      )
      .when(hasDone, el =>
        el.child(
          qBtn("ft-q-clear-done", "Clear Done", (_e, cx) => {
            cx.spawn(async cx2 => {
              await this.client?.queueAction({ action: "clear-done" });
              await this.pollOnce(cx2);
            });
          })
        )
      );
  }

  renderQueueBody(t) {
    const jobs = this.queueSnapshot.jobs || [];
    const conflictJob = jobs.find(j => j.status === "awaiting_conflict" && j.conflict);

    const resolveConflict = (resolution, cx) => {
      if (!conflictJob || !this.client) return;
      const applyAll = this.conflictApplyAll;
      this.conflictApplyAll = false;
      cx.spawn(async cx2 => {
        await this.client.resolveConflict({ jobId: conflictJob.id, resolution, applyAll });
        await this.pollOnce(cx2);
      });
    };

    const conflictBanner = conflictJob
      ? v_flex()
          .flex_none()
          .px(10)
          .py(7)
          .gap(6)
          .bg(t.surface)
          .border_b(1)
          .border_color(t.working)
          .child(
            div()
              .text_size(11.5)
              .font_semibold()
              .text_color(t.working)
              .child(
                `⚠ Conflict: ${conflictJob.conflict.rel} already exists (Source ${formatBytes(conflictJob.conflict.sourceSize)} vs Dest ${formatBytes(conflictJob.conflict.destSize)})`
              )
          )
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .child(
                h_flex()
                  .id("ft-conflict-overwrite")
                  .h(22)
                  .px(8)
                  .items_center()
                  .rounded(4)
                  .cursor_pointer()
                  .text_size(11)
                  .bg(t.solid)
                  .text_color(t.solid_foreground)
                  .on_click((_e, cx) => resolveConflict("overwrite", cx))
                  .child("Overwrite")
              )
              .child(
                h_flex()
                  .id("ft-conflict-skip")
                  .h(22)
                  .px(8)
                  .items_center()
                  .rounded(4)
                  .cursor_pointer()
                  .text_size(11)
                  .bg(t.chrome)
                  .border_1()
                  .border_color(t.border)
                  .hover(s => s.bg(t.hover))
                  .on_click((_e, cx) => resolveConflict("skip", cx))
                  .child("Skip")
              )
              .child(
                h_flex()
                  .id("ft-conflict-rename")
                  .h(22)
                  .px(8)
                  .items_center()
                  .rounded(4)
                  .cursor_pointer()
                  .text_size(11)
                  .bg(t.chrome)
                  .border_1()
                  .border_color(t.border)
                  .hover(s => s.bg(t.hover))
                  .on_click((_e, cx) => resolveConflict("rename", cx))
                  .child("Keep Both")
              )
              .child(
                Checkbox.new("ft-conflict-apply-all")
                  .checked(this.conflictApplyAll)
                  .on_change((checked, cx) => {
                    this.conflictApplyAll = checked;
                    cx.notify();
                  })
                  .child(
                    h_flex()
                      .gap(6)
                      .items_center()
                      .cursor_pointer()
                      .child(
                        h_flex()
                          .w(14)
                          .h(14)
                          .rounded(3)
                          .border_1()
                          .border_color(this.conflictApplyAll ? t.accent : t.border)
                          .bg(this.conflictApplyAll ? t.accent : t.background)
                          .items_center()
                          .justify_center()
                          .text_size(10)
                          .text_color(t.accent_foreground)
                          .child(this.conflictApplyAll ? "✓" : "")
                      )
                      .child(div().text_size(11).text_color(t.muted).child("Apply to all remaining"))
                  )
              )
          )
      : null;

    const queueHeaderCols = h_flex()
      .h(22)
      .flex_none()
      .px(10)
      .gap(8)
      .items_center()
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .text_size(10.5)
      .text_color(t.muted)
      .child(div().w(24).flex_none().child("Dir"))
      .child(div().flex_1().min_w(0).child("Source"))
      .child(div().flex_1().min_w(0).child("Destination"))
      .child(div().w(68).flex_none().text_right().child("Sent"))
      .child(div().w(50).flex_none().text_right().child("Time"))
      .child(div().w(72).flex_none().text_right().child("Speed"))
      .child(div().w(140).flex_none().child("Progress"));

    const rows = [];
    for (const job of jobs) {
      const dirArrow = job.direction === "upload" ? "↑" : job.direction === "download" ? "↓" : "→";
      const pct =
        job.status === "completed"
          ? 100
          : job.totalBytes > 0
            ? Math.min(100, Math.round((job.transferredBytes / job.totalBytes) * 100))
            : 0;
      const statusText =
        job.status === "completed"
          ? "✓ Done"
          : job.status === "failed"
            ? "✕ Failed"
            : job.status === "cancelled"
              ? "Cancelled"
              : job.status === "paused"
                ? `Paused ${pct}%`
                : job.status === "awaiting_conflict"
                  ? "⚠ Conflict"
                  : job.status === "scanning"
                    ? "Scanning…"
                    : `${pct}%`;
      const barColor =
        job.status === "completed"
          ? t.done
          : job.status === "failed"
            ? t.blocked
            : job.status === "paused" || job.status === "awaiting_conflict"
              ? t.working
              : t.accent;

      const miniAct = (id, lbl, act) =>
        h_flex()
          .id(id)
          .w(18)
          .h(18)
          .rounded(3)
          .items_center()
          .justify_center()
          .cursor_pointer()
          .text_size(10.5)
          .text_color(t.muted)
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => {
            cx.spawn(async cx2 => {
              await this.client?.queueAction({ action: act, jobId: job.id });
              await this.pollOnce(cx2);
              this.schedulePoll(cx2);
            });
          })
          .child(lbl);

      rows.push(
        h_flex()
          .id(`ft-qrow-${job.id}`)
          .h(24)
          .flex_none()
          .px(10)
          .gap(8)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .text_size(11)
          .child(div().w(24).flex_none().text_color(t.accent).child(dirArrow))
          .child(div().flex_1().min_w(0).truncate().child(`${job.sourceEndpoint === "local" ? "" : `${job.sourceEndpoint}:`}${job.sourcePath}`))
          .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(`${job.destEndpoint === "local" ? "" : `${job.destEndpoint}:`}${job.destDir}`))
          .child(div().w(68).flex_none().text_right().text_color(t.muted).child(formatBytes(job.transferredBytes)))
          .child(div().w(50).flex_none().text_right().text_color(t.dim).child(formatElapsed(job.elapsedMs)))
          .child(div().w(72).flex_none().text_right().text_color(t.muted).child(formatSpeed(job.speedBps)))
          .child(
            h_flex()
              .w(140)
              .flex_none()
              .gap(4)
              .items_center()
              .child(
                h_flex()
                  .flex_1()
                  .h(6)
                  .rounded(3)
                  .bg(t.border)
                  .overflow_hidden()
                  .when(pct > 0, el => el.child(div().h_full().bg(barColor).flex_grow(pct)))
                  .when(100 - pct > 0, el => el.child(div().h_full().flex_grow(100 - pct)))
              )
              .child(div().w(54).flex_none().text_size(10.5).text_color(barColor).child(statusText))
              .when(job.status === "running" || job.status === "scanning" || job.status === "queued", el =>
                el.child(miniAct(`ft-jp-${job.id}`, "⏸", "pause"))
              )
              .when(job.status === "paused", el => el.child(miniAct(`ft-jr-${job.id}`, "▶", "resume")))
              .when(job.status === "failed", el => el.child(miniAct(`ft-jrt-${job.id}`, "↻", "retry")))
              .when(job.status === "queued", el =>
                el
                  .child(miniAct(`ft-jup-${job.id}`, "↑", "move-up"))
                  .child(miniAct(`ft-jdn-${job.id}`, "↓", "move-down"))
              )
              .when(job.status !== "completed" && job.status !== "cancelled", el =>
                el.child(miniAct(`ft-jcx-${job.id}`, "✕", "cancel"))
              )
          )
      );

      if (job.kind === "dir" && job.currentFile) {
        const cf = job.currentFile;
        const cPct = cf.size > 0 ? Math.min(100, Math.round((cf.transferredBytes / cf.size) * 100)) : 0;
        rows.push(
          h_flex()
            .id(`ft-qsub-${job.id}`)
            .h(20)
            .flex_none()
            .px(10)
            .gap(8)
            .items_center()
            .bg(t.chrome)
            .text_size(10.5)
            .text_color(t.dim)
            .child(div().w(24).flex_none())
            .child(div().flex_1().min_w(0).truncate().child(`└─ ${cf.rel}`))
            .child(div().flex_1().min_w(0).child(job.skippedSymlinks > 0 ? `(${job.skippedSymlinks} symlinks skipped)` : ""))
            .child(div().w(68).flex_none().text_right().child(formatBytes(cf.size)))
            .child(div().w(50).flex_none())
            .child(div().w(72).flex_none())
            .child(div().w(140).flex_none().child(`${cPct}%`))
        );
      }
    }

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.background)
      .child(this.renderQueueHeader(t))
      .when(Boolean(conflictBanner), el => el.child(conflictBanner))
      .child(queueHeaderCols)
      .child(
        v_flex()
          .id("ft-queue-list")
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .children(rows)
          .when(rows.length === 0, el =>
            el.child(div().p(12).text_size(11).text_color(t.dim).child("No transfers queued"))
          )
      );
  }

  renderWorkspace(t) {
    const activeEp = this.panes[this.activeSide].endpoint;
    const activeMachine = this.machines.find(m => m.name === activeEp);
    const transportText =
      activeEp === "local"
        ? "● Local Filesystem"
        : activeMachine?.via
          ? `● hc exec · ${activeEp}`
          : `● SSH Stream · ${activeEp}`;

    const panesRow = h_resizable("ft-panes")
      .size_full()
      .min_h(0)
      .child(resizable_panel().size_range(240).child(this.renderPane("left", t)))
      .child(resizable_panel().size_range(240).child(this.renderPane("right", t)));

    return v_flex()
      .id("ft-root")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.handleKeyDown(e, cx))
      .on_modifiers_changed((e, _cx) => {
        this.currentModifiers = e.modifiers || {};
      })
      .size_full()
      .min_h(0)
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(12)
      .child(this.renderTopBar(t))
      .when(Boolean(this.daemonError), el =>
        el.child(
          div()
            .flex_none()
            .px(12)
            .py(6)
            .bg(t.surface)
            .border_b(1)
            .border_color(t.blocked)
            .text_size(11.5)
            .text_color(t.blocked)
            .child(`Transfer daemon error: ${this.daemonError}`)
        )
      )
      .child(
        v_flex()
          .flex_1()
          .min_h(0)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .when(this.queueExpanded, el =>
            el.child(
              v_resizable("ft-vsplit")
                .size_full()
                .min_h(0)
                .child(resizable_panel().size_range(160).child(panesRow))
                .child(resizable_panel().size(190).size_range(110, 420).child(this.renderQueueBody(t)))
            )
          )
          .when(!this.queueExpanded, el =>
            el
              .child(v_flex().flex_1().min_h(0).child(panesRow))
              .child(this.renderQueueHeader(t))
          )
      )
      .child(
        h_flex()
          .h(24)
          .flex_none()
          .px(12)
          .items_center()
          .justify_between()
          .bg(t.chrome)
          .border_t(1)
          .border_color(t.border)
          .text_size(10.5)
          .text_color(t.dim)
          .child(this.statusLineNote || transportText)
          .child("F5 Transfer · F2 Rename · Del Delete · Tab Switch · Esc Close")
      );
  }

  render(cx) {
    if (!(typeof checking === "function" && checking())) {
      const launch = shared("file-transfer.launch");
      if (launch && typeof launch === "object" && launch.ts && launch.ts > this.lastLaunchTs && !this.pendingLaunchScheduled) {
        this.pendingLaunchScheduled = true;
        cx.spawn(async cx2 => {
          this.pendingLaunchScheduled = false;
          await this.consumePendingLaunch(cx2);
        });
      }
      if (this.pollingPaused && window()?.visible !== false && this.client) {
        this.pollingPaused = false;
        cx.spawn(async cx2 => {
          this.schedulePoll(cx2);
        });
      }
    }
    const t = theme();
    if (this.mode === "mini") {
      return this.renderMini(t);
    }
    return this.renderWorkspace(t);
  }
}
