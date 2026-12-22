import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, panes, focused, run, openOverlay, theme, window, shared, setShared, layout, settings, nextCommand, } from "herdr";
import { tipWithKey, findNode } from "./lib/workspace.js";

// Side panels: panel-rail draws their buttons and sends clicks here.
const PANELS = ["inbox", "github", "linear", "files", "search", "changes"];
const GAP = 3, MORE = 44, NEW_BTN = 26, DRAG_PX = 5;
const OPEN_MS = 180, CLOSE_MS = 160, RAIL_MS = 170, FRAME_MS = 16;
const DEFAULT_PANEL_W = 392, DEFAULT_SIDEBAR_W = 268;
// When tabs don't fit, the ones that need you leave the bar last: then finished, working, idle.
const KEEP = { blocked: 0, done: 1, working: 2 };

// The Linear issue a tab works on, by its panes' branch (as linear-panel links them).
function issueOf(tabId, issues, allPanes) {
  const branches = allPanes.filter((p) => p.tab === tabId && p.branch).map((p) => p.branch.toLowerCase());
  return issues.find((i) => branches.some((b) => b === (i.branchName ?? "").toLowerCase() || b.includes(i.identifier.toLowerCase())))?.identifier ?? null;
}

export default class Tabs extends View {
  init(_props, cx) {
    this.pressed = null;
    this.dragStart = null;
    this.dragging = false;
    this.drop = null;
    this.paneDrop = null;
    this.detaching = false;
    this.lastDragEndAt = 0;
    this.widths = {};
    this.stripWidth = 0;
    this.lastPanel = null;
    this.hiddenSnapshot = null;
    this.panelWidth = Number(localStorage.getItem("panel.width")) || DEFAULT_PANEL_W;
    this.sidebarWidth = Number(localStorage.getItem("sidebar.width")) || DEFAULT_SIDEBAR_W;
    this.anims = {};
    this.animSeq = 0;
    this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}");
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "search-open") this.openPanel("search", cx);
        else if (c === "github-search") { this.openPanel("github", cx); setShared("hub.github.focus", Date.now()); }
        else if (c === "terminal-focus") this.focusTerminal();
        else if (c === "quick-open") openOverlay({ mod: "quick-open", kind: "dialog", width: 580, height: 420 });
        else if (c === "panel-close") this.closePanel(cx);
        else if (c === "panel-toggle") this.toggleRightPanel(cx);
        else if (c === "panels-toggle") this.toggleAllPanels(cx);
        else if (c === "panels-hide") this.toggleHideAllPanels(cx);
        else if (c === "sidebar-toggle" || c === "sidebar-rail") this.toggleSidebarRail(cx);
        else if (c === "sidebar-expand") this.expandSidebar(cx);
        else if (PANELS.includes(c)) this.togglePanel(c, cx);
        cx.notify();
      }
    });
  }

  railWidth() {
    return window()?.platform === "macos" ? 76 : 44;
  }

  focusTerminal() {
    const space = spaces().find((s) => s.active);
    if (!space) return;
    const allPanes = panes();
    const activeTab = space.tabs?.find((t) => t.active);
    const f = focused();

    if (activeTab) {
      const focusedInTab = f?.pane && allPanes.find((p) => p.pane === f.pane && p.tab === activeTab.id && p.terminal);
      const termInTab = focusedInTab ?? allPanes.find((p) => p.tab === activeTab.id && p.terminal);
      if (termInTab) {
        run("pane.focus", { pane: termInTab.pane });
        return;
      }
    }

    for (const tab of space.tabs ?? []) {
      const termPane = allPanes.find((p) => p.tab === tab.id && p.terminal);
      if (termPane) {
        run("tab.select", { id: tab.id });
        run("pane.focus", { pane: termPane.pane });
        return;
      }
    }
  }

  savedPanelWidth() {
    const w = Number(shared("hub.panel.width")) || this.panelWidth || DEFAULT_PANEL_W;
    return Math.max(240, Math.min(900, Math.round(w)));
  }

  savedSidebarWidth() {
    const w = Number(shared("sidebar.width")) || this.sidebarWidth || DEFAULT_SIDEBAR_W;
    return Math.max(180, Math.min(480, Math.round(w)));
  }

  animateSize(id, fromPx, toPx, durationMs, { closing = false, onDone = null } = {}, cx) {
    const seq = ++this.animSeq;
    const from = Math.max(1, Math.round(fromPx));
    const to = Math.max(1, Math.round(toPx));
    this.anims[id] = { seq, closing, to };
    if (from === to || durationMs <= 0) {
      run("layout.resize", { id, px: to });
      delete this.anims[id];
      onDone?.();
      return;
    }
    const start = Date.now();
    let last = from;
    const step = (cx2) => {
      if (this.anims[id]?.seq !== seq) return;
      const t = Math.min(1, (Date.now() - start) / durationMs);
      const ease = 1 - (1 - t) ** 3;
      const next = Math.max(1, Math.round(from + (to - from) * ease));
      if (next !== last) {
        last = next;
        run("layout.resize", { id, px: next });
      }
      if (t >= 1) {
        if (last !== to) run("layout.resize", { id, px: to });
        delete this.anims[id];
        onDone?.();
        cx2.notify();
        return;
      }
      cx2.timer.after(FRAME_MS, step);
    };
    cx.timer.after(FRAME_MS, step);
  }

  openPanel(id, cx) {
    this.lastPanel = id;
    const root = layout(), panel = findNode(root, "panel"), rail = findNode(root, "rail");
    if (rail?.hidden || this.anims.rail?.closing) this.showRail(cx);
    const targetW = this.savedPanelWidth();
    run("layout.select", { stack: "panel-body", child: id });
    if (!panel || panel.hidden || this.anims.panel) {
      const startW = panel && !panel.hidden ? Math.max(1, Math.round(panel.size?.px ?? 1)) : 1;
      if (!panel || panel.hidden) {
        run("layout.resize", { id: "panel", px: 1 });
        run("layout.show", { id: "panel" });
      }
      this.animateSize("panel", startW, targetW, OPEN_MS, { closing: false }, cx);
    }
    if (id === "search") setShared("hub.search.focus", Date.now());
  }

  closePanel(cx) {
    const root = layout(), panel = findNode(root, "panel"), body = findNode(root, "panel-body");
    if (!panel || panel.hidden) {
      delete this.anims.panel;
      return;
    }
    if (this.anims.panel?.closing) return;
    if (body?.active) this.lastPanel = body.active;
    const curW = Math.max(1, Math.round(panel.size?.px ?? this.savedPanelWidth()));
    if (!this.anims.panel && curW >= 240) {
      this.panelWidth = curW;
      setShared("hub.panel.width", curW);
      localStorage.setItem("panel.width", String(curW));
    }
    this.animateSize("panel", curW, 1, CLOSE_MS, {
      closing: true,
      onDone: () => run("layout.hide", { id: "panel" }),
    }, cx);
  }

  togglePanel(id, cx) {
    const root = layout(), panel = findNode(root, "panel"), body = findNode(root, "panel-body");
    if (panel && !panel.hidden && !this.anims.panel?.closing && body?.active === id) this.closePanel(cx);
    else this.openPanel(id, cx);
  }

  toggleRightPanel(cx) {
    const root = layout(), panel = findNode(root, "panel"), body = findNode(root, "panel-body");
    if (panel && !panel.hidden && !this.anims.panel?.closing) this.closePanel(cx);
    else this.openPanel(this.lastPanel ?? body?.active ?? "files", cx);
  }

  hideSidebar(cx) {
    const sidebar = findNode(layout(), "sidebar");
    if (!sidebar || sidebar.hidden) {
      delete this.anims.sidebar;
      setShared("hub.sidebar.hiding", null);
      return;
    }
    if (this.anims.sidebar?.hiding) return;
    const curW = Math.max(1, Math.round(sidebar.size?.px ?? this.savedSidebarWidth()));
    if (!this.anims.sidebar && curW >= 160) {
      this.sidebarWidth = curW;
      setShared("sidebar.width", curW);
      localStorage.setItem("sidebar.width", String(curW));
    }
    setShared("hub.sidebar.hiding", { narrow: curW < 160 });
    this.animateSize("sidebar", curW, 1, CLOSE_MS, {
      closing: true,
      onDone: () => {
        run("layout.hide", { id: "sidebar" });
        setShared("hub.sidebar.hiding", null);
      },
    }, cx);
    if (this.anims.sidebar) this.anims.sidebar.hiding = true;
  }

  showSidebar(cx, targetPx = null) {
    const sidebar = findNode(layout(), "sidebar");
    const targetW = targetPx ?? this.savedSidebarWidth();
    const startW = sidebar && !sidebar.hidden ? Math.max(1, Math.round(sidebar.size?.px ?? 1)) : 1;
    setShared("sidebar.collapsed", targetW < 160);
    setShared("hub.sidebar.hiding", { narrow: targetW < 160 });
    if (!sidebar || sidebar.hidden) {
      run("layout.resize", { id: "sidebar", px: 1 });
      run("layout.show", { id: "sidebar" });
    }
    this.animateSize("sidebar", startW, targetW, OPEN_MS, {
      closing: false,
      onDone: () => setShared("hub.sidebar.hiding", null),
    }, cx);
  }

  hideRail(cx) {
    const rail = findNode(layout(), "rail");
    if (!rail || rail.hidden) {
      delete this.anims.rail;
      return;
    }
    if (this.anims.rail?.closing) return;
    const curW = Math.max(1, Math.round(rail.size?.px ?? 40));
    this.animateSize("rail", curW, 1, CLOSE_MS, {
      closing: true,
      onDone: () => run("layout.hide", { id: "rail" }),
    }, cx);
  }

  showRail(cx) {
    const rail = findNode(layout(), "rail");
    const startW = rail && !rail.hidden ? Math.max(1, Math.round(rail.size?.px ?? 1)) : 1;
    if (!rail || rail.hidden) {
      run("layout.resize", { id: "rail", px: 1 });
      run("layout.show", { id: "rail" });
    }
    this.animateSize("rail", startW, 40, OPEN_MS, { closing: false }, cx);
  }

  collapseSidebar(cx) {
    const sidebar = findNode(layout(), "sidebar");
    if (!sidebar || sidebar.hidden) {
      this.showSidebar(cx, this.railWidth());
      return;
    }
    const railW = this.railWidth();
    const curW = Math.max(railW, Math.round(sidebar.size?.px ?? this.savedSidebarWidth()));
    if (!this.anims.sidebar && curW >= 160) {
      this.sidebarWidth = curW;
      setShared("sidebar.width", curW);
      localStorage.setItem("sidebar.width", String(curW));
    }
    setShared("sidebar.collapsed", true);
    setShared("hub.sidebar.hiding", null);
    if (curW <= railW) return;
    this.animateSize("sidebar", curW, railW, RAIL_MS, { closing: true }, cx);
  }

  toggleSidebarRail(cx) {
    const sidebar = findNode(layout(), "sidebar");
    if (!sidebar || sidebar.hidden || this.anims.sidebar?.hiding) {
      this.showSidebar(cx, this.savedSidebarWidth());
      return;
    }
    const railW = this.railWidth();
    const curW = Math.max(railW, Math.round(sidebar.size?.px ?? this.savedSidebarWidth()));
    const collapsing = this.anims.sidebar ? !this.anims.sidebar.closing : curW >= 160;
    if (collapsing) this.collapseSidebar(cx);
    else this.expandSidebar(cx);
  }

  expandSidebar(cx) {
    const sidebar = findNode(layout(), "sidebar");
    if (!sidebar || sidebar.hidden || this.anims.sidebar?.hiding) {
      this.showSidebar(cx, this.savedSidebarWidth());
      return;
    }
    setShared("sidebar.collapsed", false);
    setShared("hub.sidebar.hiding", null);
    const railW = this.railWidth();
    const curW = Math.max(railW, Math.round(sidebar.size?.px ?? railW));
    const targetW = this.savedSidebarWidth();
    if (curW >= targetW - 2) return;
    this.animateSize("sidebar", curW, targetW, RAIL_MS, { closing: false }, cx);
  }

  // Ctrl+Shift+B: collapse both side panels (left to rail, right closed) or open both together.
  toggleAllPanels(cx) {
    const root = layout(), sidebar = findNode(root, "sidebar"), panel = findNode(root, "panel"), body = findNode(root, "panel-body"), rail = findNode(root, "rail");
    const sidebarExpanded = Boolean(sidebar && !sidebar.hidden && (this.anims.sidebar ? !this.anims.sidebar.closing : (sidebar.size?.px ?? 0) >= 160));
    const panelOpen = Boolean(panel && !panel.hidden && !this.anims.panel?.closing);
    if (sidebarExpanded || panelOpen) {
      if (panelOpen && body?.active) this.lastPanel = body.active;
      if (panelOpen) this.closePanel(cx);
      if (sidebarExpanded) this.collapseSidebar(cx);
      if (rail?.hidden || this.anims.rail?.closing) this.showRail(cx);
    } else {
      this.expandSidebar(cx);
      this.openPanel(this.lastPanel ?? body?.active ?? "files", cx);
    }
  }

  // Ctrl+Alt+Shift+B: completely hide both side panels (including icon rails) or restore them.
  toggleHideAllPanels(cx) {
    const root = layout(), sidebar = findNode(root, "sidebar"), panel = findNode(root, "panel"), body = findNode(root, "panel-body"), rail = findNode(root, "rail");
    const sidebarVis = Boolean(sidebar && !sidebar.hidden && !this.anims.sidebar?.hiding);
    const panelVis = Boolean(panel && !panel.hidden && !this.anims.panel?.closing);
    const railVis = Boolean(rail && !rail.hidden && !this.anims.rail?.closing);
    if (sidebarVis || panelVis || railVis) {
      const sideW = Math.round(sidebar?.size?.px ?? this.savedSidebarWidth());
      this.hiddenSnapshot = {
        sidebar: sidebarVis,
        sidebarNarrow: sideW < 160,
        panel: panelVis ? (body?.active ?? this.lastPanel ?? "files") : null,
        rail: railVis,
      };
      if (panelVis) this.closePanel(cx);
      if (railVis) this.hideRail(cx);
      if (sidebarVis) this.hideSidebar(cx);
    } else {
      const snap = this.hiddenSnapshot ?? { sidebar: true, sidebarNarrow: false, panel: null, rail: true };
      if (snap.sidebar) this.showSidebar(cx, snap.sidebarNarrow ? this.railWidth() : this.savedSidebarWidth());
      if (snap.rail) this.showRail(cx);
      if (snap.panel) this.openPanel(snap.panel, cx);
      this.hiddenSnapshot = null;
    }
  }

  // The side panel is remembered per space: switching shows that space's choice
  // (closed if it never had one), and opening or closing it records it.
  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      delete this.anims.panel;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null, want = enabled.includes(stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) {
            run("layout.select", { stack: "panel-body", child: want });
            run("layout.resize", { id: "panel", px: this.savedPanelWidth() });
            run("layout.show", { id: "panel" });
          } else run("layout.hide", { id: "panel" });
          return;
        }
      }
    }
    if (this.anims.panel) return;
    if (!panel.hidden && (panel.size?.px ?? 0) >= 240) {
      const w = Math.round(panel.size.px);
      if (w !== this.panelWidth) {
        this.panelWidth = w;
        setShared("hub.panel.width", w);
        localStorage.setItem("panel.width", String(w));
      }
    }
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  clearDrag(cx) {
    const had = this.pressed !== null || this.dragging || this.drop !== null;
    this.pressed = null;
    this.dragStart = null;
    this.dragging = false;
    this.drop = null;
    if (had) cx?.notify();
  }

  tabWidth(c, drawn) {
    const d = drawn?.[c.id];
    const num = String(d?.index ?? "");
    return this.widths[c.id]
      ?? (d?.icon ? 45 : 28) + num.length * 7.5 + (c.status && c.status !== "idle" ? 19 : 0) + (c.active ? 19 : 0);
  }

  computeDropTarget(localX, localY, visible, shown, drawn) {
    if (!this.pressed || !visible.length) return null;
    if (localY < -60 || localY > 110) return null;
    const fromIdx = shown.findIndex((x) => x.id === this.pressed);
    if (fromIdx === -1) return null;
    let cursor = 0;
    let pick = null;
    for (let i = 0; i < visible.length; i++) {
      const tab = visible[i];
      const w = this.tabWidth(tab, drawn);
      if (localX < cursor + w / 2) {
        pick = { tabId: tab.id, side: "left", shownIdx: shown.findIndex((x) => x.id === tab.id) };
        break;
      }
      cursor += w + GAP;
    }
    if (!pick) {
      const last = visible[visible.length - 1];
      pick = { tabId: last.id, side: "right", shownIdx: shown.findIndex((x) => x.id === last.id) };
    }
    if (pick.shownIdx === -1) return null;
    const insertBeforeIdx = pick.side === "left" ? pick.shownIdx : pick.shownIdx + 1;
    const finalIdx = fromIdx < insertBeforeIdx ? insertBeforeIdx - 1 : insertBeforeIdx;
    if (finalIdx === fromIdx) return null;
    return { tabId: pick.tabId, side: pick.side, finalIdx };
  }

  computePaneDropTarget(localX, localY, visible, shown, drawn) {
    const stripW = this.stripWidth || 2000;
    if (localY < -40 || localY > 52 || localX < -32 || localX > stripW + 60) return null;
    if (!visible.length) return { over: true, tabId: null, side: null, targetIndex: 1 };
    let cursor = 0;
    for (let i = 0; i < visible.length; i++) {
      const tab = visible[i];
      const w = this.tabWidth(tab, drawn);
      if (localX < cursor + w / 2) {
        const shownIdx = shown.findIndex((x) => x.id === tab.id);
        return { over: true, tabId: tab.id, side: "left", targetIndex: Math.max(1, shownIdx + 1) };
      }
      cursor += w + GAP;
    }
    const last = visible[visible.length - 1];
    const lastIdx = shown.findIndex((x) => x.id === last.id);
    return {
      over: true,
      tabId: last.id,
      side: "right",
      targetIndex: lastIdx >= 0 ? lastIdx + 2 : shown.length + 1,
    };
  }

  async detachPaneToTab(paneDrag, targetIndex, cx) {
    const term = paneDrag?.terminal;
    if (!term || this.detaching) return;
    this.detaching = true;
    const sleep = (ms) => new Promise((r) => cx.timer.after(ms, r));
    try {
      const before = panes().find((p) => p.terminal === term);
      if (!before) return;
      if (panes().filter((p) => p.tab === before.tab).length <= 1) return;

      const savedName = before.name || null;

      // 1. Park removes the split pane while keeping the terminal (and any sub-agents) running.
      run("terminal.park", { terminal: term });
      const parkDeadline = Date.now() + 2500;
      while (Date.now() < parkDeadline) {
        await sleep(25);
        if (!panes().some((p) => p.terminal === term)) break;
      }
      if (panes().some((p) => p.terminal === term)) return;

      // Brief settle so Herdr clears the in-flight park state before keep.
      await sleep(70);

      // 2. Keep re-adopts the running terminal into its own new tab and restores core keep.
      run("terminal.keep", { terminal: term, place: "tab" });
      let created = null;
      let retried = false;
      const keepStart = Date.now();
      const keepDeadline = keepStart + 2500;
      while (Date.now() < keepDeadline) {
        await sleep(25);
        created = panes().find((p) => p.terminal === term) ?? null;
        if (created) break;
        if (!retried && Date.now() - keepStart > 450) {
          retried = true;
          run("terminal.keep", { terminal: term, place: "tab" });
        }
      }
      if (!created) return;

      // 3. Place the new tab at the exact dropped position in the top bar.
      const activeSpace = spaces().find((s) => s.active);
      const tabList = activeSpace?.tabs ?? [];
      if (targetIndex && tabList.length >= 1) {
        const clamped = Math.max(1, Math.min(tabList.length, targetIndex));
        const curIdx = tabList.findIndex((tb) => tb.id === created.tab) + 1;
        if (curIdx > 0 && curIdx !== clamped) {
          run("tab.move", { id: created.tab, index: clamped });
        }
      }

      if (savedName && created.name !== savedName) {
        run("pane.rename", { pane: created.pane, name: savedName });
      }
      run("tab.select", { id: created.tab });
      run("pane.focus", { pane: created.pane });
      cx.notify();
    } finally {
      this.detaching = false;
    }
  }

  overflow(tabs, drawn) {
    const hidden = new Set();
    if (!this.stripWidth) return hidden;
    const width = (c) => this.tabWidth(c, drawn);
    const need = () => tabs.reduce((sum, c) => (hidden.has(c.id) ? sum : sum + width(c) + GAP), -GAP);
    const avail = Math.max(0, this.stripWidth - NEW_BTN - GAP);
    if (need() <= avail) return hidden;
    const room = avail - MORE - GAP;
    const leaving = tabs.map((c, i) => ({ c, i })).filter((x) => !x.c.active && x.c.id !== this.pressed)
      .sort((a, b) => ((KEEP[b.c.status] ?? 3) - (KEEP[a.c.status] ?? 3)) || (b.i - a.i));
    for (const { c } of leaving) {
      if (need() <= room) break;
      hidden.add(c.id);
    }
    return hidden;
  }

  render() {
    const t = theme();
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    const rawPaneDrag = shared("hub.pane.drag");
    const paneDrag = rawPaneDrag && typeof rawPaneDrag === "object" && rawPaneDrag.terminal && Date.now() - (Number(rawPaneDrag.startedAt) || 0) < 30_000
      ? rawPaneDrag
      : null;
    if (!paneDrag && this.paneDrop) this.paneDrop = null;
    if (this.pressed !== null && !shown.some((c) => c.id === this.pressed)) {
      this.pressed = null;
      this.dragStart = null;
      this.dragging = false;
      this.drop = null;
    }
    const stop = (_e, cx) => cx.stop_propagation();
    const issues = shared("hub.linear")?.issues ?? [], allPanes = panes();
    const drawn = Object.fromEntries(shown.map((c, i) => {
      const pane = allPanes.find(p => p.tab === c.id && p.program?.agent) ?? allPanes.find(p => p.tab === c.id);
      const program = pane?.program;
      const rawName = /^tb\d+$/.test(c.name) ? program?.name ?? "Terminal" : c.name;
      const fullName = /^\d+$/.test(rawName) ? (pane?.name || program?.name || rawName) : rawName;
      return [c.id, {
        index: i + 1,
        name: fullName,
        icon: program?.icon ?? null,
        tint: Boolean(program?.tint),
        issue: issueOf(c.id, issues, allPanes),
      }];
    }));
    for (const id of Object.keys(this.widths)) if (!drawn[id]) delete this.widths[id];
    const hidden = this.overflow(shown, drawn);
    const visible = shown.filter((c) => !hidden.has(c.id));
    const waiting = shown.filter((c) => hidden.has(c.id) && c.status === "blocked").length;
    const button = (id, label, tip, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer().text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .when(Boolean(tip), el => el.tooltip(tip))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const closeTabTip = tipWithKey("Close tab", "tab.close");
    const newTabTip = tipWithKey("New tab", "tab.new", "<prefix> c");
    const item = (c) => {
      const { index, name, icon, tint, issue } = drawn[c.id];
      const num = String(index);
      const tipBase = issue ? `${name} · ${issue}` : name;
      const tabTip = tipWithKey(tipBase, index <= 9 ? `tab.select:${index}` : null);
      const isDragged = this.dragging && this.pressed === c.id;
      const dropSide = (this.dragging && this.drop?.tabId === c.id)
        ? this.drop.side
        : (paneDrag && this.paneDrop?.over && this.paneDrop?.tabId === c.id ? this.paneDrop.side : null);
      return h_flex().id(`tab-${c.id}`).relative().h(29).px(10).gap(7).rounded(7).items_center().flex_none().cursor_pointer().text_size(12.8)
        .tooltip(tabTip)
        .on_size_change((size, cx) => { if (this.widths[c.id] !== size.width) { this.widths[c.id] = size.width; cx.notify(); } })
        .border(1).border_color(isDragged ? t.accent : c.active ? t.border : t.chrome).bg(c.active ? t.raised : t.chrome).text_color(c.active ? t.foreground : t.muted)
        .when(!this.dragging, (el) => el.hover((s) => s.bg(t.hover)))
        .when(isDragged, (el) => el.opacity(0.45))
        .when(dropSide !== null, (el) => el.child(
          div().absolute().top(4).bottom(4).w(2).rounded(1).bg(t.accent)
            .when(dropSide === "left", (line) => line.left(0))
            .when(dropSide === "right", (line) => line.right(0)),
        ))
        .on_mouse_down("left", (e, cx) => {
          cx.stop_propagation();
          if (e.click_count >= 2) {
            this.clearDrag(cx);
            run("tab.rename", { id: c.id });
            return;
          }
          this.pressed = c.id;
          this.dragStart = e.position ? { x: e.position.x, y: e.position.y } : null;
          this.dragging = false;
          this.drop = null;
        })
        .on_click(() => {
          if (Date.now() - this.lastDragEndAt < 180) return;
          run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(icon), el => el.child(tint ? svg(icon).size(14).text_color(t.muted) : image(icon).size(14)))
        .child(div().child(c.zoomed ? `${num} Z` : num))
        .when(c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(c.status === "blocked" || c.status === "done", el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active, el => el.child(div().id(`close-${c.id}`).text_color(t.dim).tooltip(closeTabTip).on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(12))));
    };
    const more = () => {
      const label = `${hidden.size} more ${hidden.size === 1 ? "tab" : "tabs"}${waiting ? `, ${waiting} ${waiting === 1 ? "needs" : "need"} you` : ""}`;
      return h_flex().id("tab-more").h(26).w(MORE).flex_none().gap(2).items_center().justify_center().rounded(6).cursor_pointer().text_size(11.5).font_semibold()
        .text_color(waiting ? t.blocked : t.muted).hover(s => s.bg(t.hover)).tooltip(label).accessibility_label(label)
        .on_mouse_down("left", stop)
        .on_click(() => openOverlay({ mod: "tab-overflow", kind: "popup", width: 300, height: Math.min(460, 68 + shown.length * 31),
          props: { tabs: Object.fromEntries(shown.map((c) => [c.id, { ...drawn[c.id], hidden: hidden.has(c.id) }])) } }))
        .child(svg("mods/tab-bar/more.svg").size(12)).child(`+${hidden.size}`);
    };
    const root = layout(), sidebar = findNode(root, "sidebar"), w = window();
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(10, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 10;
    this.syncPanel(space, findNode(root, "panel"), findNode(root, "panel-body"), PANELS);
    return h_flex().size_full().min_w(0).px(10).pl(lightsPadding).gap(3).items_center()
      .bg(paneDrag && this.paneDrop?.over ? t.accent + "14" : t.chrome)
      .border_b(1)
      .border_color(paneDrag ? (this.paneDrop?.over ? t.accent : t.accent + "55") : t.border)
      .on_scroll_wheel(e => { if (Math.abs(e.delta.y) >= 1) run(e.delta.y > 0 ? "tab.prev" : "tab.next"); })
      .child(h_flex().id("tab-strip").flex_1().min_w(0).h_full().items_center().gap(GAP).overflow_hidden()
        .on_size_change((size, cx) => { if (this.stripWidth !== size.width) { this.stripWidth = size.width; cx.notify(); } })
        .on_window_mouse_move((e, cx) => {
          const zoom = Number(settings()?.zoom) || 1;
          const activePaneDrag = shared("hub.pane.drag");
          if (activePaneDrag?.terminal) {
            if (e.pressed_button !== "left") {
              if (this.paneDrop) { this.paneDrop = null; cx.notify(); }
              return;
            }
            const localX = (e.local_position ? e.local_position.x : (e.position && e.bounds ? e.position.x - e.bounds.x : 0)) / zoom;
            const localY = (e.local_position ? e.local_position.y : (e.position && e.bounds ? e.position.y - e.bounds.y : 0)) / zoom;
            const nextPaneDrop = this.computePaneDropTarget(localX, localY, visible, shown, drawn);
            const changed = Boolean(nextPaneDrop?.over) !== Boolean(this.paneDrop?.over)
              || nextPaneDrop?.tabId !== this.paneDrop?.tabId
              || nextPaneDrop?.side !== this.paneDrop?.side
              || nextPaneDrop?.targetIndex !== this.paneDrop?.targetIndex;
            if (changed) {
              this.paneDrop = nextPaneDrop;
              cx.notify();
            }
            return;
          }
          if (this.pressed === null) return;
          if (e.pressed_button !== "left") {
            this.clearDrag(cx);
            return;
          }
          let justStarted = false;
          if (!this.dragging) {
            if (!e.position || !this.dragStart) return;
            const dist = Math.hypot(e.position.x - this.dragStart.x, e.position.y - this.dragStart.y);
            if (dist < DRAG_PX * zoom) return;
            this.dragging = true;
            justStarted = true;
          }
          const localX = (e.local_position ? e.local_position.x : (e.position && e.bounds ? e.position.x - e.bounds.x : 0)) / zoom;
          const localY = (e.local_position ? e.local_position.y : (e.position && e.bounds ? e.position.y - e.bounds.y : 0)) / zoom;
          const nextDrop = this.computeDropTarget(localX, localY, visible, shown, drawn);
          const changed = nextDrop?.tabId !== this.drop?.tabId || nextDrop?.side !== this.drop?.side || nextDrop?.finalIdx !== this.drop?.finalIdx;
          if (justStarted || changed) {
            this.drop = nextDrop;
            cx.notify();
          }
        })
        .on_window_mouse_up("left", (e, cx) => {
          const activePaneDrag = shared("hub.pane.drag");
          if (activePaneDrag?.terminal) {
            const zoom = Number(settings()?.zoom) || 1;
            const localX = (e.local_position ? e.local_position.x : (e.position && e.bounds ? e.position.x - e.bounds.x : 0)) / zoom;
            const localY = (e.local_position ? e.local_position.y : (e.position && e.bounds ? e.position.y - e.bounds.y : 0)) / zoom;
            const finalDrop = this.computePaneDropTarget(localX, localY, visible, shown, drawn) ?? this.paneDrop;
            this.paneDrop = null;
            setShared("hub.pane.drag", null);
            if (finalDrop?.over) {
              cx.spawn((cx2) => this.detachPaneToTab(activePaneDrag, finalDrop.targetIndex, cx2));
            }
            cx.notify();
            return;
          }
          if (this.pressed === null) return;
          const from = this.pressed;
          const wasDragging = this.dragging;
          const drop = this.drop;
          this.pressed = null;
          this.dragStart = null;
          this.dragging = false;
          this.drop = null;
          if (wasDragging) {
            this.lastDragEndAt = Date.now();
            if (drop) run("tab.move", { id: from, index: drop.finalIdx + 1 });
            cx.notify();
          }
        })
        .children(visible.map(item))
        .when(hidden.size > 0, el => el.child(more()))
        .child(button("tab-new", "+", newTabTip, () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 })))
        .when(Boolean(paneDrag), (el) => el.child(
          h_flex()
            .id("tab-pane-drop-hint")
            .h(26)
            .ml(6)
            .px(9)
            .gap(6)
            .rounded(6)
            .items_center()
            .flex_none()
            .border_1()
            .border_color(this.paneDrop?.over ? t.accent : t.border)
            .bg(this.paneDrop?.over ? t.accent + "28" : t.raised)
            .text_size(11.5)
            .font_medium()
            .text_color(this.paneDrop?.over ? t.accent : t.muted)
            .when(Boolean(paneDrag.icon), (b) => b.child(
              paneDrag.tint
                ? svg(paneDrag.icon).size(13).flex_none().text_color(this.paneDrop?.over ? t.accent : t.muted)
                : image(paneDrag.icon).size(13).flex_none(),
            ))
            .child(this.paneDrop?.over ? `Solte para separar "${paneDrag.label || "pane"}"` : "Arraste aqui para separar em nova aba"),
        )));
  }
}
