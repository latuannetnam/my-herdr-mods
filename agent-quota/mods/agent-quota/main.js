import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import {
  spaces,
  panes,
  agents,
  focused,
  terminals,
  theme,
  run,
  window,
  keys,
  exec,
  appHome,
  readTextFile,
  checking,
  shared,
  setShared,
  openOverlay,
  closeOverlay,
  props
} from "herdr";
import { PROVIDERS } from "./providers/index.js";
import { applyLiveAgyUpdates } from "./providers/agy.js";
import {
  formatCountdown,
  formatExecError,
  formatTokenCount,
  mergeProviderResult,
  resolveActiveTab,
  resolveContextForTerminal,
  resolveFocusedContext,
  checkFileTransferInstalled,
  shouldRecheckFileTransferPresence,
  resolveFileTransferPill,
  findActiveSpaceTransferTab
} from "./helpers.js";

export default class AgentQuota extends View {
  init(initialProps, cx) {
    this.inFlight = new Set();
    this.hasFileTransfer = false;
    this.lastFtStatusTs = null;
    this.lastFtCheckAt = 0;
    this.ftChecking = false;
    this.handle = cx.focus_handle();
    const p = initialProps ?? props() ?? {};
    this.lastPropTab = p.tab;
    this.activeTab = resolveActiveTab(p.tab, PROVIDERS);

    if (typeof checking === "function" && checking()) {
      return;
    }

    if (p.overlay && p.view === "context") {
      this.handle.focus();
    } else if (p.overlay) {
      this.handle.focus();
      const current = shared("agent.quotas") || {};
      const missing = PROVIDERS.filter(pr => !current[pr.id]?.snapshot);
      if (missing.length > 0) {
        this.refreshProviders(cx, missing);
      }
      cx.timer.every(60000, cx => cx.notify());
    } else {
      this.refreshFileTransferPresence(cx, true);
      this.refreshProviders(cx, PROVIDERS);
      cx.timer.every(180000, cx => {
        this.refreshFileTransferPresence(cx, true);
        this.refreshProviders(cx, PROVIDERS);
      });
    }
  }

  refreshFileTransferPresence(cx, force = false) {
    const ftStatus = shared("file-transfer.status");
    this.lastFtStatusTs = ftStatus?.updatedAt ?? null;
    if (this.ftChecking || (typeof checking === "function" && checking())) return;
    const now = Date.now();
    if (!shouldRecheckFileTransferPresence({ lastCheckedAt: this.lastFtCheckAt, now, force })) return;
    this.ftChecking = true;
    this.lastFtCheckAt = now;
    cx.spawn(async cx2 => {
      try {
        const installed = await checkFileTransferInstalled(appHome(), readTextFile);
        if (installed !== this.hasFileTransfer) {
          this.hasFileTransfer = installed;
          cx2.notify();
        }
      } finally {
        this.ftChecking = false;
      }
    });
  }

  refreshProviders(cx, targets) {
    const list = targets.filter(pr => !this.inFlight.has(pr.id));
    if (list.length === 0) return;

    const before = { ...(shared("agent.quotas") || {}) };
    for (const pr of list) {
      this.inFlight.add(pr.id);
      const prev = before[pr.id];
      before[pr.id] = {
        id: pr.id,
        name: pr.name,
        shortLabel: pr.shortLabel,
        status: "loading",
        error: null,
        snapshot: prev?.snapshot ?? null
      };
    }
    setShared("agent.quotas", before);
    cx.notify();

    cx.spawn(async cx => {
      await Promise.allSettled(
        list.map(async pr => {
          let outcome;
          try {
            const r = await pr.fetchRaw(exec);
            if (r.code === 0) {
              const snapshot = pr.parse(r.stdout);
              if (snapshot) {
                outcome = { ok: true, snapshot };
              } else {
                outcome = { ok: false, error: `Invalid quota response from ${pr.id}` };
              }
            } else {
              outcome = { ok: false, error: formatExecError(r, pr.id) };
            }
          } catch (e) {
            outcome = { ok: false, error: String(e?.message || e) };
          } finally {
            this.inFlight.delete(pr.id);
          }

          const latest = { ...(shared("agent.quotas") || {}) };
          latest[pr.id] = mergeProviderResult(latest[pr.id], pr, outcome);
          setShared("agent.quotas", latest);
          cx.notify();
        })
      );
    });
  }

  effectiveEntry(pr, quotas, terminalList, agentList, nowMs) {
    const entry = quotas[pr.id];
    if (pr.id === "agy" && entry?.snapshot) {
      return {
        ...entry,
        snapshot: applyLiveAgyUpdates(entry.snapshot, terminalList, agentList, nowMs)
      };
    }
    return entry;
  }

  dotColorFor(entry, pr, t) {
    const snap = entry?.snapshot;
    if (snap) {
      if (snap.level === "good") return t.done;
      if (snap.level === "warn") return t.working;
      if (snap.level === "disabled") return t.dim;
      return t.blocked;
    }
    if (this.inFlight.has(pr.id) || entry?.status === "loading") return t.working;
    if (entry?.status === "error") return t.blocked;
    return t.dim;
  }

  contextColorFor(level, t) {
    if (level === "good") return t.done;
    if (level === "warn") return t.working;
    return t.blocked;
  }

  hint() {
    const mac = window()?.platform === "macos";
    const mod = {
      cmd: mac ? "⌘" : "Ctrl+",
      ctrl: mac ? "⌃" : "Ctrl+",
      shift: mac ? "⇧" : "Shift+",
      alt: mac ? "⌥" : "Alt+",
      option: mac ? "⌥" : "Alt+"
    };
    const b = keys().find(k => k.section === "global" && k.action === "app.palette");
    const parts = b && b.keys.endsWith("--") ? [...b.keys.slice(0, -2).split("-"), "-"] : b?.keys.split("-");
    const key = parts && parts.map(p => mod[p.toLowerCase()] ?? p.toUpperCase()).join("");
    return key ? `${key}  commands` : "commands";
  }

  renderStatusBar(cx) {
    const t = theme();
    const space = spaces().find(s => s.active);
    const list = agents();
    const terminalList = terminals();
    const now = Date.now();
    const quotas = shared("agent.quotas") || {};
    const ftStatus = shared("file-transfer.status");
    if ((ftStatus?.updatedAt ?? null) !== this.lastFtStatusTs) {
      this.refreshFileTransferPresence(cx, false);
    }
    const ftPillData = resolveFileTransferPill(this.hasFileTransfer, ftStatus);
    const ftPill = ftPillData
      ? h_flex()
          .id("file-transfer-pill")
          .h(20)
          .px(7)
          .gap(6)
          .items_center()
          .rounded(5)
          .cursor_pointer()
          .bg(t.surface)
          .border_1()
          .border_color(t.border)
          .hover(s => s.bg(t.hover))
          .on_click(() => {
            const hit = findActiveSpaceTransferTab(spaces(), panes());
            if (hit) {
              run("tab.select", { id: hit.tabId });
            } else {
              openOverlay({
                mod: "file-transfer",
                kind: "window",
                key: "file-transfer",
                width: 0.86,
                height: 0.84
              });
            }
          })
          .child(
            div()
              .size(6)
              .flex_none()
              .rounded(3)
              .bg(ftPillData.tone === "working" ? t.working : ftPillData.tone === "blocked" ? t.blocked : t.dim)
          )
          .child(div().flex_none().font_medium().child(ftPillData.text))
      : null;
    const needs = list.filter(a => a.status === "blocked").length;
    const ctx = resolveFocusedContext(focused(), terminalList, list);
    const label = (icon, text) =>
      h_flex().gap(6).items_center().child(svg(`mods/workspace-chrome/${icon}.svg`).size(13)).child(text);

    const ctxPill = ctx
      ? h_flex()
          .id("session-context-pill")
          .h(20)
          .px(7)
          .gap(6)
          .items_center()
          .rounded(5)
          .cursor_pointer()
          .bg(t.surface)
          .border_1()
          .border_color(t.border)
          .hover(s => s.bg(t.hover))
          .on_click(() => {
            openOverlay({
              mod: "agent-quota",
              kind: "popup",
              width: 430,
              height: 460,
              at: "pointer",
              props: { view: "context", terminal: ctx.address }
            });
          })
          .child(div().size(6).flex_none().rounded(3).bg(this.contextColorFor(ctx.level, t)))
          .child(div().flex_none().font_medium().child(ctx.pillText))
      : null;

    const pills = PROVIDERS.map(pr => {
      const entry = this.effectiveEntry(pr, quotas, terminalList, list, now);
      const dotColor = this.dotColorFor(entry, pr, t);
      const loading = this.inFlight.has(pr.id) || entry?.status === "loading";
      const text = entry?.snapshot?.pillText ?? (loading ? `${pr.shortLabel} …` : `${pr.shortLabel} –`);

      return h_flex()
        .id(`quota-pill-${pr.id}`)
        .h(20)
        .px(7)
        .gap(6)
        .items_center()
        .rounded(5)
        .cursor_pointer()
        .bg(t.surface)
        .border_1()
        .border_color(t.border)
        .hover(s => s.bg(t.hover))
        .on_click(() => {
          openOverlay({
            mod: "agent-quota",
            kind: "popup",
            width: 430,
            height: 460,
            at: "pointer",
            props: { tab: pr.id }
          });
        })
        .child(div().size(6).flex_none().rounded(3).bg(dotColor))
        .child(div().flex_none().font_medium().child(text));
    });

    const rightPills = [
      ...(ftPill ? [ftPill] : []),
      ...(ctxPill ? [ctxPill] : []),
      ...pills
    ];

    return h_flex()
      .size_full()
      .px(14)
      .gap(14)
      .items_center()
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(11.8)
      .text_color(t.muted)
      .child(label(space?.machine ? "server" : "monitor", space?.machine ?? "This computer"))
      .when(Boolean(space?.branch), el => el.child(label("branch", space.branch)))
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .child(div().size(6).rounded(3).bg(t.dim))
          .child(`${list.length} agents`)
          .when(needs > 0, el => el.child(div().text_color(t.blocked).child(`· ${needs} needs you`)))
      )
      .child(div().flex_1())
      .child(h_flex().gap(6).items_center().children(rightPills))
      .child(div().id("palette").cursor_pointer().text_color(t.dim).on_click(() => run("app.palette")).child(this.hint()));
  }

  renderPopup(p) {
    const t = theme();
    const quotas = shared("agent.quotas") || {};
    const terminalList = terminals();
    const agentList = agents();
    const now = Date.now();

    if (p.tab && p.tab !== this.lastPropTab) {
      this.lastPropTab = p.tab;
      this.activeTab = resolveActiveTab(p.tab, PROVIDERS);
    }
    const activeTab = resolveActiveTab(this.activeTab, PROVIDERS);
    const visibleProviders = activeTab === "all" ? PROVIDERS : PROVIDERS.filter(pr => pr.id === activeTab);
    const anyRefreshing = visibleProviders.some(pr => this.inFlight.has(pr.id) || quotas[pr.id]?.status === "loading");

    const root = v_flex()
      .id("agent-quota-popup")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          closeOverlay(p.overlay);
          cx.stop_propagation();
        }
      })
      .w_full()
      .bg(t.popover)
      .text_color(t.foreground);

    const header = h_flex()
      .h(38)
      .flex_none()
      .px(14)
      .gap(8)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .child(div().size(8).flex_none().rounded(4).bg(t.accent))
      .child(div().flex_none().font_semibold().text_size(13).child("Agent Quotas"))
      .child(div().flex_1())
      .child(
        div()
          .id("quota-refresh")
          .flex_none()
          .px(8)
          .py(3)
          .rounded(5)
          .text_size(11)
          .cursor_pointer()
          .bg(anyRefreshing ? t.surface : t.selected)
          .text_color(anyRefreshing ? t.dim : t.foreground)
          .hover(s => s.bg(t.hover))
          .on_click((_e, cx) => this.refreshProviders(cx, visibleProviders))
          .child(anyRefreshing ? "Refreshing…" : "↻ Refresh")
      )
      .child(
        h_flex()
          .id("quota-close")
          .flex_none()
          .w(22)
          .h(22)
          .rounded(4)
          .items_center()
          .justify_center()
          .cursor_pointer()
          .text_color(t.muted)
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => closeOverlay(p.overlay))
          .child("✕")
      );

    const makeTab = (id, labelText, dotColor) => {
      const selected = activeTab === id;
      return h_flex()
        .id(`quota-tab-${id}`)
        .flex_none()
        .h(22)
        .px(9)
        .gap(5)
        .items_center()
        .rounded(5)
        .cursor_pointer()
        .text_size(11)
        .bg(selected ? t.selected : t.surface)
        .text_color(selected ? t.foreground : t.muted)
        .when(selected, el => el.font_semibold())
        .hover(s => s.bg(t.hover))
        .on_click((_e, cx) => {
          this.activeTab = id;
          cx.notify();
        })
        .when(Boolean(dotColor), el => el.child(div().size(6).flex_none().rounded(3).bg(dotColor)))
        .child(div().flex_none().child(labelText));
    };

    const tabBar = h_flex()
      .h(34)
      .flex_none()
      .px(12)
      .gap(6)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .child(makeTab("all", "All", null))
      .children(
        PROVIDERS.map(pr =>
          makeTab(pr.id, pr.shortLabel, this.dotColorFor(this.effectiveEntry(pr, quotas, terminalList, agentList, now), pr, t))
        )
      );

    const sections = visibleProviders.map(pr => {
      const entry = this.effectiveEntry(pr, quotas, terminalList, agentList, now);
      const snap = entry?.snapshot;
      const dotColor = this.dotColorFor(entry, pr, t);

      const providerHeader = h_flex()
        .flex_none()
        .items_center()
        .gap(6)
        .child(div().size(7).flex_none().rounded(4).bg(dotColor))
        .child(div().flex_none().font_semibold().text_size(12).child(pr.name))
        .children(
          (snap?.badges || []).map(badge => {
            const isAlert = badge === "LIMIT REACHED";
            return div()
              .flex_none()
              .px(6)
              .py(1)
              .rounded(4)
              .text_size(10)
              .font_semibold()
              .bg(t.surface)
              .border_1()
              .border_color(isAlert ? t.blocked : t.border)
              .text_color(isAlert ? t.blocked : t.accent)
              .child(badge);
          })
        )
        .child(div().flex_1())
        .when(Boolean(snap?.updatedAt), el =>
          el.child(
            div()
              .flex_none()
              .text_size(10)
              .text_color(t.dim)
              .child(`Updated ${new Date(snap.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`)
          )
        );

      const section = v_flex().flex_none().gap(7).child(providerHeader);

      if (entry?.status === "error" && snap) {
        section.child(
          div()
            .flex_none()
            .text_size(10)
            .text_color(t.working)
            .child(`Refresh error (showing last data): ${entry.error}`)
        );
      }

      if (!snap) {
        if (entry?.status === "error") {
          return section.child(
            v_flex()
              .flex_none()
              .p(12)
              .gap(8)
              .rounded(8)
              .bg(t.surface)
              .border_1()
              .border_color(t.border)
              .items_center()
              .justify_center()
              .child(div().text_size(11).text_color(t.blocked).child(entry.error || `${pr.name} unavailable`))
              .child(
                div()
                  .id(`quota-retry-${pr.id}`)
                  .px(10)
                  .py(3)
                  .rounded(5)
                  .text_size(11)
                  .cursor_pointer()
                  .bg(t.selected)
                  .hover(s => s.bg(t.hover))
                  .on_click((_e, cx) => this.refreshProviders(cx, [pr]))
                  .child("Retry")
              )
          );
        }

        return section.child(
          v_flex()
            .flex_none()
            .h(72)
            .rounded(8)
            .bg(t.surface)
            .border_1()
            .border_color(t.border)
            .items_center()
            .justify_center()
            .text_size(11)
            .text_color(t.dim)
            .child(`Fetching ${pr.name} quota…`)
        );
      }

      return section.children(
        snap.groups.map(group => {
          const inlineSubtitle = Boolean(group.subtitle && group.subtitle.length <= 24);
          const groupHeader =
            group.subtitle && !inlineSubtitle
              ? v_flex()
                  .gap(2)
                  .child(div().font_semibold().text_size(12).child(group.name))
                  .child(div().text_size(10).text_color(t.dim).child(group.subtitle))
              : h_flex()
                  .items_center()
                  .justify_between()
                  .child(div().font_semibold().text_size(12).child(group.name))
                  .when(Boolean(group.subtitle), el =>
                    el.child(div().text_size(10).text_color(t.dim).child(group.subtitle))
                  );

          return v_flex()
            .flex_none()
            .gap(6)
            .p(10)
            .rounded(8)
            .bg(t.surface)
            .border_1()
            .border_color(t.border)
            .child(groupHeader)
            .children(
              group.buckets.map(bucket => {
                if (bucket.disabled) {
                  return v_flex()
                    .flex_none()
                    .gap(4)
                    .my(2)
                    .child(
                      h_flex()
                        .justify_between()
                        .items_center()
                        .text_size(11)
                        .child(div().text_color(t.muted).child(bucket.name))
                        .child(div().text_size(10).text_color(t.dim).child("Disabled"))
                    );
                }

                const levelColor = bucket.level === "good" ? t.done : bucket.level === "warn" ? t.working : t.blocked;
                const filled = Math.max(0, Math.min(100, bucket.percentage));
                const empty = 100 - filled;
                const countdown = formatCountdown(bucket.resetTime, now);

                return v_flex()
                  .flex_none()
                  .gap(4)
                  .my(2)
                  .child(
                    h_flex()
                      .justify_between()
                      .items_center()
                      .text_size(11)
                      .child(div().text_color(t.muted).child(bucket.name))
                      .child(
                        h_flex()
                          .gap(6)
                          .items_center()
                          .child(div().font_semibold().text_color(levelColor).child(`${bucket.percentage}%`))
                          .child(div().text_size(10).text_color(t.dim).child(`· ${countdown}`))
                      )
                  )
                  .child(
                    h_flex()
                      .h(6)
                      .w_full()
                      .rounded(3)
                      .bg(t.border)
                      .overflow_hidden()
                      .when(filled > 0, el => el.child(div().h_full().rounded(3).bg(levelColor).flex_grow(filled)))
                      .when(empty > 0, el => el.child(div().h_full().flex_grow(empty)))
                  );
              })
            );
        })
      );
    });

    return root
      .child(header)
      .child(tabBar)
      .child(v_flex().max_h(360).overflow_y_scrollbar().p(12).gap(12).children(sections));
  }

  renderContextPopup(p) {
    const t = theme();
    const terminalList = terminals();
    const agentList = agents();
    const ctx = p.terminal
      ? resolveContextForTerminal(p.terminal, terminalList, agentList)
      : resolveFocusedContext(focused(), terminalList, agentList);

    const root = v_flex()
      .id("session-context-popup")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          closeOverlay(p.overlay);
          cx.stop_propagation();
        }
      })
      .w_full()
      .bg(t.popover)
      .text_color(t.foreground);

    const header = h_flex()
      .h(38)
      .flex_none()
      .px(14)
      .gap(8)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .child(div().size(8).flex_none().rounded(4).bg(ctx ? this.contextColorFor(ctx.level, t) : t.dim))
      .child(div().flex_none().font_semibold().text_size(13).child("Session Context"))
      .when(Boolean(ctx?.address || p.terminal), el =>
        el.child(
          div()
            .flex_none()
            .px(6)
            .py(1)
            .rounded(4)
            .text_size(10)
            .bg(t.surface)
            .border_1()
            .border_color(t.border)
            .text_color(t.dim)
            .child(ctx?.address || p.terminal)
        )
      )
      .child(div().flex_1())
      .child(
        h_flex()
          .id("context-close")
          .flex_none()
          .w(22)
          .h(22)
          .rounded(4)
          .items_center()
          .justify_center()
          .cursor_pointer()
          .text_color(t.muted)
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => closeOverlay(p.overlay))
          .child("✕")
      );

    if (!ctx) {
      return root.child(header).child(
        v_flex()
          .flex_none()
          .p(12)
          .child(
            v_flex()
              .flex_none()
              .h(72)
              .rounded(8)
              .bg(t.surface)
              .border_1()
              .border_color(t.border)
              .items_center()
              .justify_center()
              .text_size(11)
              .text_color(t.dim)
              .child("No active session context for this terminal.")
          )
      );
    }

    const levelColor = this.contextColorFor(ctx.level, t);
    const filled = ctx.compacted ? 0 : Math.max(0, Math.min(100, Math.round(ctx.pct)));
    const empty = 100 - filled;

    const usageCard = v_flex()
      .flex_none()
      .gap(6)
      .p(10)
      .rounded(8)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .child(
        h_flex()
          .items_center()
          .gap(6)
          .child(div().flex_1().min_w(0).truncate().font_semibold().text_size(12).child(ctx.model || (ctx.provider === "codex" ? "Codex" : "Antigravity")))
          .when(Boolean(ctx.effort), el =>
            el.child(
              div()
                .flex_none()
                .px(6)
                .py(1)
                .rounded(4)
                .text_size(10)
                .font_semibold()
                .bg(t.popover)
                .border_1()
                .border_color(t.border)
                .text_color(t.accent)
                .child(ctx.effort.toUpperCase())
            )
          )
          .when(ctx.compacted, el =>
            el.child(
              div()
                .flex_none()
                .px(6)
                .py(1)
                .rounded(4)
                .text_size(10)
                .font_semibold()
                .bg(t.popover)
                .border_1()
                .border_color(t.done)
                .text_color(t.done)
                .child("COMPACTED")
            )
          )
          .when(!ctx.compacted && ctx.over200k, el =>
            el.child(
              div()
                .flex_none()
                .px(6)
                .py(1)
                .rounded(4)
                .text_size(10)
                .font_semibold()
                .bg(t.popover)
                .border_1()
                .border_color(t.blocked)
                .text_color(t.blocked)
                .child(">200k")
            )
          )
      )
      .when(Boolean(ctx.title), el =>
        el.child(div().truncate().text_size(10.5).text_color(t.dim).child(ctx.title))
      )
      .child(
        h_flex()
          .justify_between()
          .items_center()
          .text_size(11)
          .child(div().text_color(t.muted).child(ctx.provider === "codex" ? "Context Window Used" : "Auto-Compact Usage"))
          .when(ctx.compacted, el =>
            el.child(div().font_semibold().text_color(levelColor).child(
              ctx.provider === "codex" ? "Compacted · awaiting usage" : "Compacted · updates next turn"
            ))
          )
          .when(!ctx.compacted, el =>
            el.child(div().font_semibold().text_color(levelColor).child(`${ctx.pct}%`))
          )
      )
      .child(
        h_flex()
          .h(6)
          .w_full()
          .rounded(3)
          .bg(t.border)
          .overflow_hidden()
          .when(filled > 0, el => el.child(div().h_full().rounded(3).bg(levelColor).flex_grow(filled)))
          .when(empty > 0, el => el.child(div().h_full().flex_grow(empty)))
      );

    const row = (labelText, valueText) =>
      h_flex()
        .justify_between()
        .items_center()
        .text_size(11)
        .child(div().text_color(t.muted).child(labelText))
        .child(div().font_medium().text_color(t.foreground).child(valueText));

    const rawCtxPct = ctx.size > 0 ? Math.round((ctx.used / ctx.size) * 1000) / 10 : 0;
    const activeContextValue =
      ctx.size > 0
        ? `${formatTokenCount(ctx.used)} / ${formatTokenCount(ctx.size)} (${rawCtxPct}%)`
        : formatTokenCount(ctx.used);
    const ceilValue =
      ctx.ceil > 0
        ? ctx.size > 0
          ? `${Math.round((ctx.ceil / ctx.size) * 100)}% (${formatTokenCount(ctx.ceil)})`
          : formatTokenCount(ctx.ceil)
        : "";
    const sessionTotal = [ctx.totIn, ctx.totOut].map(n => n === null ? "–" : formatTokenCount(n)).join(" / ");
    const hasSessionTotal = ctx.totIn !== null || ctx.totOut !== null;

    const breakdownCard = v_flex()
      .flex_none()
      .gap(5)
      .p(10)
      .rounded(8)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .when(ctx.compacted, el =>
        el
          .when(ctx.summaryTok > 0, el2 =>
            el2.child(row("Compaction Summary", `${ctx.summaryTok.toLocaleString()} tokens`))
          )
          .when(ctx.size > 0, el2 => el2.child(row("Context Window Size", formatTokenCount(ctx.size))))
          .when(ctx.ceil > 0, el2 => el2.child(row("Auto-Compact Ceiling", ceilValue)))
          .when(hasSessionTotal, el2 => el2.child(row("Session Total (In / Out)", sessionTotal)))
          .when(ctx.cost !== null, el2 => el2.child(row("Estimated Cost", `$${ctx.cost.toFixed(4)}`)))
      )
      .when(!ctx.compacted, el =>
        el
          .when(ctx.size > 0 || ctx.used > 0, el2 => el2.child(row("Active Context", activeContextValue)))
          .when(ctx.ceil > 0, el2 => el2.child(row("Auto-Compact Ceiling", ceilValue)))
          .when(ctx.in !== null, el2 => el2.child(row("Current Input Tokens", ctx.in?.toLocaleString())))
          .when(ctx.cache !== null, el2 => el2.child(row("Cache Read Tokens", ctx.cache?.toLocaleString())))
          .when(ctx.cacheCreate > 0, el2 => el2.child(row("Cache Creation Tokens", ctx.cacheCreate.toLocaleString())))
          .when(ctx.out !== null, el2 => el2.child(row("Current Output Tokens", ctx.out?.toLocaleString())))
          .when(hasSessionTotal, el2 => el2.child(row("Session Total (In / Out)", sessionTotal)))
          .when(ctx.cost !== null, el2 => el2.child(row("Estimated Cost", `$${ctx.cost.toFixed(4)}`)))
      );

    return root
      .child(header)
      .child(v_flex().max_h(360).overflow_y_scrollbar().p(12).gap(10).child(usageCard).child(breakdownCard));
  }

  render(cx) {
    const p = props() ?? {};
    if (p.overlay && p.view === "context") {
      return this.renderContextPopup(p);
    }
    if (p.overlay) {
      return this.renderPopup(p);
    }
    return this.renderStatusBar(cx);
  }
}
