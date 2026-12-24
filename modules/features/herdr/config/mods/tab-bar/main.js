import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, panes, agents, focused, run, openOverlay, theme, window, shared, setShared, layout, settings, nextCommand } from "herdr";
import { published } from "./lib/published.js";
import { cleanAgentTitle, liveRecords, shortcuts, findNode, publishLayout, publishNarrow, relatedTerminals } from "./lib/workspace.js";

// Side panels: panel-rail draws their buttons and sends clicks here.
const PANELS = ["inbox", "github", "linear", "files", "search", "changes"];
const GAP = 6, INNER_GAP = 3, MORE = 44, NEW_BTN = 26, DRAG_PX = 5;
const OPEN_MS = 180, CLOSE_MS = 160, RAIL_MS = 170, FRAME_MS = 16;
const DEFAULT_PANEL_W = 392, DEFAULT_SIDEBAR_W = 268;
// When tabs don't fit, the ones that need you leave the bar last: then finished, working, idle.
const KEEP = { blocked: 0, done: 1, working: 2 };

const withAlpha = (color, aa) => (typeof color === "string" && color.startsWith("#") && color.length >= 7 ? color.slice(0, 7) + aa : color);

function tabDisplayName(tab, pane) {
  const prog = pane?.program?.name;
  const rawName = /^tb\d+$/.test(tab.name) ? (prog ?? "Terminal") : tab.name;
  const live = cleanAgentTitle(pane?.title);
  const path = /^[~/]|^[A-Za-z]:\\/.test((pane?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== pane?.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== pane?.program?.key;
  if (/^\d+$/.test(rawName) || rawName === prog || !tab.named) {
    return pane?.name || (telling ? live : rawName) || prog || rawName;
  }
  return rawName;
}

// The Linear issue a tab works on, by its panes' branch (as linear-panel links them).
const issueIndexCache = new WeakMap();
function getIssueIndex(issues) {
  let idx = issueIndexCache.get(issues);
  if (idx) return idx;
  const byBranch = new Map();
  const list = [];
  for (const i of issues) {
    const id = i?.identifier;
    if (!id) continue;
    const br = (i.branchName ?? "").toLowerCase();
    if (br && !byBranch.has(br)) byBranch.set(br, id);
    list.push({ id, idLower: id.toLowerCase() });
  }
  idx = { byBranch, list };
  issueIndexCache.set(issues, idx);
  return idx;
}

function issueOf(tabPanes, issues) {
  if (!issues?.length) return null;
  let branches = null;
  for (const p of tabPanes) {
    if (p.branch) (branches ??= []).push(p.branch.toLowerCase());
  }
  if (!branches) return null;
  const { byBranch, list } = getIssueIndex(issues);
  for (const b of branches) {
    const exact = byBranch.get(b);
    if (exact) return exact;
  }
  for (const item of list) {
    for (const b of branches) {
      if (b.includes(item.idLower)) return item.id;
    }
  }
  return null;
}

function subAgentStatus(k, agentStatuses) {
  if (agentStatuses.has(k.address)) return agentStatuses.get(k.address);
  const s = k.status;
  return s === "error" ? "blocked" : s === "working" ? "working" : "idle";
}

// Build a multi-level hierarchy of tabs + live un-adopted sub-agents for the active space:
// coordinator -> sub-coordinator -> subagents (arbitrary depth), preserving relative order.
function buildTabHierarchy(shown, allPanes, allTerms, allAgents, issues, focusState) {
  const termByAddr = new Map(allTerms.map((k) => [k.address, k]));
  const agentStatuses = new Map(allAgents.map((a) => [a.address, a.status]));
  const paneByTerm = new Map(), panesByTab = new Map(), liveChildren = new Map();
  for (const p of allPanes) {
    if (p.terminal && !paneByTerm.has(p.terminal)) paneByTerm.set(p.terminal, p);
    if (panesByTab.has(p.tab)) panesByTab.get(p.tab).push(p);
    else panesByTab.set(p.tab, [p]);
  }
  for (const k of allTerms) {
    if (!k.parent || k.state !== "live") continue;
    if (liveChildren.has(k.parent)) liveChildren.get(k.parent).push(k);
    else liveChildren.set(k.parent, [k]);
  }

  const tabByTerm = new Map();
  const tabNodes = new Map();
  const orderedTabNodes = [];

  for (let i = 0; i < shown.length; i++) {
    const c = shown[i];
    const tabPanes = panesByTab.get(c.id) ?? [];
    const leadPane = tabPanes.find((p) => p.program?.agent) ?? tabPanes.find((p) => p.focused) ?? tabPanes[0] ?? null;
    const termAddrs = tabPanes.map((p) => p.terminal).filter(Boolean);
    const program = leadPane?.program;
    const node = {
      kind: "tab",
      id: `tab:${c.id}`,
      tabId: c.id,
      tab: c,
      index: i + 1,
      order: i,
      leadAddr: leadPane?.terminal ?? null,
      termAddrs,
      name: tabDisplayName(c, leadPane),
      icon: program?.icon ?? null,
      tint: Boolean(program?.tint),
      issue: issueOf(tabPanes, issues),
      status: c.status,
      active: Boolean(c.active),
      children: [],
      parent: null,
    };
    tabNodes.set(c.id, node);
    orderedTabNodes.push(node);
    for (const addr of termAddrs) tabByTerm.set(addr, c.id);
  }

  // Collect live un-adopted sub-agents descending from any terminal in this space,
  // skipping terminals that already live in a pane of another space.
  const subNodes = new Map();
  const visitedAddrs = new Set();
  const collectSubs = (parentAddr) => {
    if (!parentAddr || visitedAddrs.has(parentAddr)) return;
    visitedAddrs.add(parentAddr);
    for (const k of liveChildren.get(parentAddr) ?? []) {
      if (tabByTerm.has(k.address)) {
        collectSubs(k.address);
        continue;
      }
      // If this terminal already has a pane in another space, do not pull it here.
      if (paneByTerm.has(k.address)) continue;
      if (!subNodes.has(k.address)) {
        subNodes.set(k.address, {
          kind: "sub",
          id: `sub:${k.address}`,
          address: k.address,
          terminal: k,
          order: shown.length + subNodes.size,
          leadAddr: k.address,
          termAddrs: [k.address],
          name: k.name || k.template || k.program?.name || k.address,
          icon: k.program?.icon ?? null,
          tint: Boolean(k.program?.tint),
          issue: null,
          status: subAgentStatus(k, agentStatuses),
          active: Boolean(focusState?.terminal === k.address || focusState?.agent === k.address),
          children: [],
          parent: null,
        });
      }
      collectSubs(k.address);
    }
  };
  for (const addr of tabByTerm.keys()) collectSubs(addr);

  const nodeByAddr = new Map();
  for (const n of orderedTabNodes) {
    for (const addr of n.termAddrs) nodeByAddr.set(addr, n);
  }
  for (const n of subNodes.values()) nodeByAddr.set(n.address, n);

  const isAncestor = (maybeAnc, node) => {
    let cur = node.parent;
    while (cur) {
      if (cur === maybeAnc) return true;
      cur = cur.parent;
    }
    return false;
  };

  const findParentNode = (n) => {
    const startAddrs = n.kind === "sub"
      ? [n.terminal.parent]
      : [n.leadAddr, ...n.termAddrs].filter(Boolean).map((a) => termByAddr.get(a)?.parent);
    for (const firstParent of startAddrs) {
      let cur = firstParent;
      const seen = new Set();
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        const cand = nodeByAddr.get(cur);
        if (cand && cand !== n && !isAncestor(n, cand)) return cand;
        cur = termByAddr.get(cur)?.parent ?? null;
      }
    }
    return null;
  };

  const allNodes = [...orderedTabNodes, ...subNodes.values()];
  const roots = [];
  for (const n of allNodes) {
    const p = findParentNode(n);
    if (p) {
      n.parent = p;
      p.children.push(n);
    } else if (n.kind === "tab") {
      roots.push(n);
    }
  }

  // Attach live background shells / tasks reported via OSC 7501 child records.
  let recSeq = 0;
  for (const [addr, parentNode] of nodeByAddr.entries()) {
    const k = termByAddr.get(addr);
    if (!k || k.state !== "live") continue;
    const recs = liveRecords(k.records);
    if (!recs) continue;
    for (const [recId, rec] of Object.entries(recs)) {
      const st = rec.state === "error" ? "blocked" : rec.state;
      parentNode.children.push({
        kind: "record",
        id: `rec:${addr}:${recId}`,
        address: `${addr}:rec:${recId}`,
        parentAddr: addr,
        parentTabId: parentNode.kind === "tab" ? parentNode.tabId : null,
        recordId: recId,
        order: shown.length + subNodes.size + recSeq++,
        leadAddr: addr,
        termAddrs: [],
        name: rec.title || rec.msg || recId,
        detail: rec.title && rec.msg && rec.msg !== rec.title ? rec.msg : null,
        progress: typeof rec.progress === "number" ? rec.progress : null,
        icon: "mods/workspace-chrome/terminal.svg",
        tint: true,
        issue: null,
        status: st,
        active: false,
        children: [],
        parent: parentNode,
      });
    }
  }

  const annotate = (n, depth, trail) => {
    n.depth = depth;
    n.breadcrumb = [...trail, n.name];
    n.children.sort((a, b) => a.order - b.order);
    let anyActive = n.active;
    let subCount = 0;
    let shellCount = 0;
    for (const ch of n.children) {
      annotate(ch, depth + 1, n.breadcrumb);
      if (ch.hasActive) anyActive = true;
      if (ch.kind === "record") shellCount += 1;
      else subCount += 1 + ch.descendantCount;
      shellCount += ch.shellCount;
    }
    n.hasActive = anyActive;
    n.descendantCount = subCount;
    n.shellCount = shellCount;
  };
  for (const r of roots) annotate(r, 0, []);

  // Flatten in DFS order for desired tab order and overflow metadata.
  const dfsNodes = [];
  const walkDfs = (n) => {
    dfsNodes.push(n);
    for (const ch of n.children) walkDfs(ch);
  };
  for (const r of roots) walkDfs(r);

  const desiredTabIds = dfsNodes.filter((n) => n.kind === "tab").map((n) => n.tabId);
  const drawn = Object.fromEntries(
    orderedTabNodes.map((n) => [
      n.tabId,
      {
        index: n.index,
        name: n.name,
        icon: n.icon,
        tint: n.tint,
        issue: n.issue,
        depth: n.depth,
        breadcrumb: n.breadcrumb,
        hasChildren: n.children.length > 0,
        descendantCount: n.descendantCount,
        shellCount: n.shellCount,
      },
    ]),
  );

  return { roots, dfsNodes, tabNodes, desiredTabIds, drawn, agentStatuses };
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
    this.rootWidths = {};
    this.stripWidth = 0;
    this.lastPanel = null;
    this.hiddenSnapshot = null;
    this.syncSig = null;
    this.syncTries = 0;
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

  // The sidebar's new mode goes out with its new width; drawn a frame apart, the wide one would show squeezed.
  resize(id, px) {
    if (id === "sidebar") publishNarrow(px);
    run("layout.resize", { id, px });
  }

  animateSize(id, fromPx, toPx, durationMs, { closing = false, onDone = null } = {}, cx) {
    const seq = ++this.animSeq;
    const from = Math.max(1, Math.round(fromPx));
    const to = Math.max(1, Math.round(toPx));
    this.anims[id] = { seq, closing, to };
    if (from === to || durationMs <= 0) {
      this.resize(id, to);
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
        this.resize(id, next);
      }
      if (t >= 1) {
        if (last !== to) this.resize(id, to);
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
      ?? (d?.icon ? 40 : 24) + num.length * 7.5 + (c.status && c.status !== "idle" ? 17 : 0) + (c.active ? 17 : 0);
  }

  subWidth(node) {
    return this.widths[node.id] ?? (node.icon ? 32 : 24);
  }

  // Filter a hierarchy node against hidden tabs; returns a lightweight view tree of visible items.
  pruneVisible(node, hidden) {
    const visibleKids = [];
    for (const ch of node.children) {
      const pruned = this.pruneVisible(ch, hidden);
      visibleKids.push(...pruned);
    }
    if (node.kind === "tab" && hidden.has(node.tabId)) {
      return visibleKids.filter((item) => item.node.kind !== "record");
    }
    return [{ node, children: visibleKids }];
  }

  estimateTreeWidth(item, drawn) {
    const selfW = item.node.kind === "tab" ? this.tabWidth(item.node.tab, drawn) : this.subWidth(item.node);
    if (!item.children.length) return selfW;
    const kidsW = item.children.reduce((sum, ch) => sum + this.estimateTreeWidth(ch, drawn) + INNER_GAP, -INNER_GAP);
    // Container horizontal padding + border + chevron connector (~16px).
    return selfW + 18 + kidsW;
  }

  // Keep space.tabs aligned with the coordinator -> sub-coordinator -> subagent tree order
  // so Alt+1..9 and Alt+Left/Right match the grouped top bar left-to-right.
  syncTabOrder(spaceId, shown, desiredTabIds) {
    if (!spaceId || shown.length < 2 || desiredTabIds.length !== shown.length) return;
    const currentIds = shown.map((c) => c.id);
    let mismatch = -1;
    for (let i = 0; i < desiredTabIds.length; i++) {
      if (currentIds[i] !== desiredTabIds[i]) {
        mismatch = i;
        break;
      }
    }
    if (mismatch === -1) {
      this.syncSig = null;
      this.syncTries = 0;
      return;
    }
    const sig = `${spaceId}:${currentIds.join(",")}=>${desiredTabIds.join(",")}`;
    if (this.syncSig === sig) {
      if (this.syncTries >= 2) return;
      this.syncTries += 1;
    } else {
      this.syncSig = sig;
      this.syncTries = 1;
    }
    run("tab.move", { id: desiredTabIds[mismatch], index: mismatch + 1 });
  }

  // Build flat visual slots of visible tabs with approximate X ranges for drag-and-drop.
  visibleTabSlots(visibleRoots, drawn) {
    const slots = [];
    let cursor = 0;
    const walk = (item, isTop) => {
      const hasKids = item.children.length > 0;
      if (hasKids) cursor += 4; // group left padding + border
      const selfW = item.node.kind === "tab" ? this.tabWidth(item.node.tab, drawn) : this.subWidth(item.node);
      if (item.node.kind === "tab") {
        slots.push({ tabId: item.node.tabId, x: cursor, w: selfW });
      }
      cursor += selfW;
      if (hasKids) {
        cursor += 10; // connector chevron + inner gap
        for (let i = 0; i < item.children.length; i++) {
          if (i > 0) cursor += INNER_GAP;
          walk(item.children[i], false);
        }
        cursor += 4; // group right padding + border
      }
      if (isTop) cursor += GAP;
    };
    for (const r of visibleRoots) {
      const start = cursor;
      walk(r, true);
      const measured = this.rootWidths[r.node.id];
      if (measured && measured > 0) cursor = start + measured + GAP;
    }
    return slots;
  }

  computeDropTarget(localX, localY, visibleRoots, shown, drawn) {
    if (!this.pressed) return null;
    const slots = this.visibleTabSlots(visibleRoots, drawn);
    if (!slots.length) return null;
    if (localY < -60 || localY > 110) return null;
    const fromIdx = shown.findIndex((x) => x.id === this.pressed);
    if (fromIdx === -1) return null;
    let pick = null;
    for (const slot of slots) {
      if (localX < slot.x + slot.w / 2) {
        pick = { tabId: slot.tabId, side: "left", shownIdx: shown.findIndex((x) => x.id === slot.tabId) };
        break;
      }
    }
    if (!pick) {
      const last = slots[slots.length - 1];
      pick = { tabId: last.tabId, side: "right", shownIdx: shown.findIndex((x) => x.id === last.tabId) };
    }
    if (pick.shownIdx === -1) return null;
    const insertBeforeIdx = pick.side === "left" ? pick.shownIdx : pick.shownIdx + 1;
    const finalIdx = fromIdx < insertBeforeIdx ? insertBeforeIdx - 1 : insertBeforeIdx;
    if (finalIdx === fromIdx) return null;
    return { tabId: pick.tabId, side: pick.side, finalIdx };
  }

  computePaneDropTarget(localX, localY, visibleRoots, shown, drawn) {
    const stripW = this.stripWidth || 2000;
    if (localY < -40 || localY > 52 || localX < -32 || localX > stripW + 60) return null;
    const slots = this.visibleTabSlots(visibleRoots, drawn);
    if (!slots.length) return { over: true, tabId: null, side: null, targetIndex: 1 };
    for (const slot of slots) {
      if (localX < slot.x + slot.w / 2) {
        const shownIdx = shown.findIndex((x) => x.id === slot.tabId);
        return { over: true, tabId: slot.tabId, side: "left", targetIndex: Math.max(1, shownIdx + 1) };
      }
    }
    const last = slots[slots.length - 1];
    const lastIdx = shown.findIndex((x) => x.id === last.tabId);
    return {
      over: true,
      tabId: last.tabId,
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

  // Widths only decide which tabs fit, so a new one redraws only when that changes.
  measured(cx) {
    const { tabs, roots, drawn, hidden } = this.fitted, now = this.overflow(tabs, roots, drawn);
    if (now.size !== hidden.size || [...now].some((id) => !hidden.has(id))) cx.notify();
  }

  overflow(tabs, roots, drawn) {
    const hidden = new Set();
    if (!this.stripWidth) return hidden;
    const need = () => {
      const visRoots = roots.flatMap((r) => this.pruneVisible(r, hidden));
      if (!visRoots.length) return 0;
      return visRoots.reduce((sum, item) => sum + this.estimateTreeWidth(item, drawn) + GAP, -GAP);
    };
    const avail = Math.max(0, this.stripWidth - NEW_BTN - GAP);
    if (need() <= avail) return hidden;
    const room = avail - MORE - GAP;
    const leaving = tabs.map((c, i) => ({ c, i })).filter((x) => !x.c.active && x.c.id !== this.pressed)
      .sort((a, b) => ((KEEP[b.c.status] ?? 3) - (KEEP[a.c.status] ?? 3)) || ((drawn[b.c.id]?.depth ?? 0) - (drawn[a.c.id]?.depth ?? 0)) || (b.i - a.i));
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
    const issues = published("hub.linear")?.issues ?? [];
    const allPanes = panes();
    const allTerms = relatedTerminals();
    const allAgents = agents();
    const focusState = focused();
    const { roots, dfsNodes, desiredTabIds, drawn, agentStatuses } = buildTabHierarchy(shown, allPanes, allTerms, allAgents, issues, focusState);

    if (space?.id && !this.dragging && !paneDrag && !this.detaching) {
      this.syncTabOrder(space.id, shown, desiredTabIds);
    }

    const liveWidthKeys = new Set([...Object.keys(drawn), ...dfsNodes.filter((n) => n.kind !== "tab").map((n) => n.id)]);
    for (const id of Object.keys(this.widths)) if (!liveWidthKeys.has(id)) delete this.widths[id];
    const liveRootIds = new Set(roots.map((r) => r.id));
    for (const id of Object.keys(this.rootWidths)) if (!liveRootIds.has(id)) delete this.rootWidths[id];

    const hidden = this.overflow(shown, roots, drawn);
    this.fitted = { tabs: shown, roots, drawn, hidden };
    const visibleRoots = roots.flatMap((r) => this.pruneVisible(r, hidden));
    const waiting = shown.filter((c) => hidden.has(c.id) && c.status === "blocked").length;
    const button = (id, label, tip, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer().text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .when(Boolean(tip), el => el.tooltip(tip))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const { tipWithKey } = shortcuts();
    const closeTabTip = tipWithKey("Close tab", "tab.close");
    const newTabTip = tipWithKey("New tab", "tab.new", "<prefix> c");

    const renderStatus = (status, showIdleRing = false) => {
      if (status === "working") return svg("mods/workspace-chrome/spinner.svg").size(11.5).flex_none().text_color(t.working).spin(900);
      if (status === "blocked" || status === "done") return div().size(6).flex_none().rounded(3).bg(t[status]);
      if (showIdleRing) return div().size(6).flex_none().rounded(3).border(1.5).border_color(t.dim);
      return null;
    };

    const renderTabPill = (node, { inGroup = false, depth = 0, isSubCoord = false } = {}) => {
      const c = node.tab;
      const { index, icon, tint, issue, breadcrumb, descendantCount, shellCount } = drawn[c.id];
      const num = String(index);
      const pathText = breadcrumb.join(" › ");
      const countText = [
        descendantCount > 0 ? `${descendantCount} ${descendantCount === 1 ? "subagent" : "subagents"}` : null,
        shellCount > 0 ? `${shellCount} ${shellCount === 1 ? "shell" : "shells"}` : null,
      ].filter(Boolean).join(" · ");
      const tipBase = `${pathText}${issue ? ` · ${issue}` : ""}${countText ? ` · ${countText}` : ""}`;
      const tabTip = tipWithKey(tipBase, index <= 9 ? `tab.select:${index}` : null);
      const isDragged = this.dragging && this.pressed === c.id;
      const dropSide = (this.dragging && this.drop?.tabId === c.id)
        ? this.drop.side
        : (paneDrag && this.paneDrop?.over && this.paneDrop?.tabId === c.id ? this.paneDrop.side : null);

      const pillH = !inGroup ? 29 : depth === 0 ? 25 : (isSubCoord || depth >= 2) ? 22 : 24;
      const pillPx = !inGroup ? 10 : depth === 0 ? 8 : (isSubCoord || depth >= 2) ? 6 : 7;
      const pillGap = !inGroup ? 7 : depth >= 2 ? 4 : 5;
      const pillRadius = !inGroup ? 7 : depth >= 2 ? 5 : 6;
      const iconSize = !inGroup ? 14 : depth === 0 ? 13.5 : 12.5;
      const fontSize = !inGroup ? 12.8 : depth === 0 ? 12.2 : 11.5;
      const idleBg = !inGroup ? t.chrome : withAlpha(t.chrome, "00");
      const idleBorder = !inGroup ? t.chrome : withAlpha(t.chrome, "00");
      const statusEl = renderStatus(c.status, false);

      return h_flex().id(`tab-${c.id}`).relative().h(pillH).px(pillPx).gap(pillGap).rounded(pillRadius).items_center().flex_none().cursor_pointer().text_size(fontSize)
        .when(depth === 0 && inGroup, (el) => el.font_medium())
        .tooltip(tabTip)
        .on_size_change((size, cx) => { if (this.widths[c.id] !== size.width) { this.widths[c.id] = size.width; this.measured(cx); } })
        .border(1)
        .border_color(isDragged ? t.accent : c.active ? (inGroup ? withAlpha(t.accent, "aa") : t.border) : idleBorder)
        .bg(c.active ? t.raised : idleBg)
        .text_color(c.active ? t.foreground : (depth === 0 ? t.muted : t.dim))
        .when(!this.dragging, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .when(isDragged, (el) => el.opacity(0.45))
        .when(dropSide !== null, (el) => el.child(
          div().absolute().top(3).bottom(3).w(2).rounded(1).bg(t.accent)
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
        .when(Boolean(icon), el => el.child(tint ? svg(icon).size(iconSize).flex_none().text_color(c.active ? t.foreground : t.muted) : image(icon).size(iconSize).flex_none()))
        .child(div().child(c.zoomed ? `${num} Z` : num))
        .when(Boolean(statusEl), (el) => el.child(statusEl))
        .when(c.active, el => el.child(div().id(`close-${c.id}`).text_color(t.dim).hover((s) => s.text_color(t.foreground)).tooltip(closeTabTip).on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(11.5))));
    };

    const renderSubPill = (node, { depth = 1 } = {}) => {
      const isRecord = node.kind === "record";
      const tip = isRecord
        ? [node.breadcrumb.join(" › "), node.detail, node.progress != null ? `${node.progress}%` : null].filter(Boolean).join(" · ")
        : `${node.breadcrumb.join(" › ")} · Click to peek`;
      const pillH = depth >= 2 ? 22 : 24;
      const iconSize = 12;
      const statusEl = renderStatus(node.status, true);
      return h_flex().id(`subtab-${node.address}`).h(pillH).px(6).gap(4).rounded(depth >= 2 ? 5 : 6).items_center().flex_none().cursor_pointer()
        .tooltip(tip)
        .on_size_change((size, cx) => { if (this.widths[node.id] !== size.width) { this.widths[node.id] = size.width; this.measured(cx); } })
        .border(1)
        .border_color(node.active ? t.accent : withAlpha(t.border, "77"))
        .bg(node.active ? t.raised : withAlpha(t.chrome, "99"))
        .hover((s) => s.bg(t.hover).border_color(t.border))
        .on_mouse_down("left", stop)
        .on_click(() => {
          if (isRecord) {
            if (node.parentTabId) run("tab.select", { id: node.parentTabId });
            else if (agentStatuses.has(node.parentAddr)) run("pane.focus", { terminal: node.parentAddr });
            else run("terminal.peek", { terminal: node.parentAddr });
            return;
          }
          run("terminal.peek", { terminal: node.address });
        })
        .when(Boolean(node.icon), (el) => el.child(node.tint ? svg(node.icon).size(iconSize).flex_none().text_color(t.muted) : image(node.icon).size(iconSize).flex_none()))
        .when(Boolean(statusEl), (el) => el.child(statusEl));
    };

    const renderTreeItem = (item, depth = 0, parentInGroup = false) => {
      const { node, children } = item;
      const hasKids = children.length > 0;
      const isRoot = depth === 0;

      if (!hasKids) {
        const leaf = node.kind === "tab"
          ? renderTabPill(node, { inGroup: parentInGroup, depth, isSubCoord: false })
          : renderSubPill(node, { depth });
        return isRoot
          ? div().id(`root-${node.id}`).flex_none()
              .on_size_change((size) => { this.rootWidths[node.id] = size.width; })
              .child(leaf)
          : leaf;
      }

      // Group capsule: depth 0 is an outer coordinator tray; depth >= 1 is a nested sub-coordinator capsule.
      const anyActive = node.hasActive;
      const containerH = isRoot ? 32 : depth === 1 ? 26 : 24;
      const containerPx = isRoot ? 3 : 2;
      const containerGap = isRoot ? 3 : 2;
      const containerRadius = isRoot ? 9 : 7;
      const containerBg = isRoot
        ? (anyActive ? withAlpha(t.raised, "55") : withAlpha(t.background, "66"))
        : (anyActive ? withAlpha(t.chrome, "dd") : withAlpha(t.chrome, "bb"));
      const containerBorder = isRoot
        ? (anyActive ? withAlpha(t.accent, "55") : t.border)
        : (anyActive ? withAlpha(t.border, "ff") : withAlpha(t.border, "bb"));

      const headPill = node.kind === "tab"
        ? renderTabPill(node, { inGroup: true, depth, isSubCoord: !isRoot })
        : renderSubPill(node, { depth });

      const connector = div()
        .flex().items_center().justify_center().flex_none()
        .px(isRoot ? 1 : 0).pb(1)
        .text_size(isRoot ? 12 : 10.5)
        .text_color(anyActive ? t.muted : t.dim)
        .child("›");

      return h_flex()
        .id(`group-${node.id}`)
        .h(containerH)
        .px(containerPx)
        .gap(containerGap)
        .rounded(containerRadius)
        .items_center()
        .flex_none()
        .bg(containerBg)
        .border(1)
        .border_color(containerBorder)
        .when(isRoot, (el) => el.on_size_change((size) => { this.rootWidths[node.id] = size.width; }))
        .child(headPill)
        .child(connector)
        .children(children.map((ch) => renderTreeItem(ch, depth + 1, true)));
    };

    const more = () => {
      const label = `${hidden.size} more ${hidden.size === 1 ? "tab" : "tabs"}${waiting ? `, ${waiting} ${waiting === 1 ? "needs" : "need"} you` : ""}`;
      return h_flex().id("tab-more").h(26).w(MORE).flex_none().gap(2).items_center().justify_center().rounded(6).cursor_pointer().text_size(11.5).font_semibold()
        .text_color(waiting ? t.blocked : t.muted).hover(s => s.bg(t.hover)).tooltip(label).accessibility_label(label)
        .on_mouse_down("left", stop)
        .on_click(() => openOverlay({ mod: "tab-overflow", kind: "popup", width: 320, height: Math.min(460, 68 + shown.length * 31),
          props: { tabs: Object.fromEntries(desiredTabIds.map((id, order) => [id, { ...drawn[id], order, hidden: hidden.has(id) }])) } }))
        .child(svg("mods/tab-bar/more.svg").size(12)).child(`+${hidden.size}`);
    };
    const root = layout(), sidebar = findNode(root, "sidebar"), w = window();
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(10, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 10;
    publishLayout(root);
    this.syncPanel(space, findNode(root, "panel"), findNode(root, "panel-body"), PANELS);
    return h_flex().size_full().min_w(0).px(10).pl(lightsPadding).gap(3).items_center()
      .bg(paneDrag && this.paneDrop?.over ? t.accent + "14" : t.chrome)
      .border_b(1)
      .border_color(paneDrag ? (this.paneDrop?.over ? t.accent : t.accent + "55") : t.border)
      .on_scroll_wheel(e => { if (Math.abs(e.delta.y) >= 1) run(e.delta.y > 0 ? "tab.prev" : "tab.next"); })
      .child(h_flex().id("tab-strip").flex_1().min_w(0).h_full().items_center().gap(GAP).overflow_hidden()
        .on_size_change((size, cx) => { if (this.stripWidth !== size.width) { this.stripWidth = size.width; this.measured(cx); } })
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
            const nextPaneDrop = this.computePaneDropTarget(localX, localY, visibleRoots, shown, drawn);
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
          const nextDrop = this.computeDropTarget(localX, localY, visibleRoots, shown, drawn);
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
            const finalDrop = this.computePaneDropTarget(localX, localY, visibleRoots, shown, drawn) ?? this.paneDrop;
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
        .children(visibleRoots.map((item) => renderTreeItem(item, 0, false)))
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
