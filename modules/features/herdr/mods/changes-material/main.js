// VS Code Source Control-style Changes panel with Material Icon Theme icons,
// Staged Changes / Changes sections, multi-lane Git Graph, hover popups,
// and opening diffs/commits in new Herdr tabs via viewer-material.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, HoverCard } from "gpui-base";
import { spaces, panes, focused, exec, watchFolder, theme, settings, window, props, run, shared, setShared } from "herdr";

const ANIM_H = { duration: 190, easing: "ease-out" };
const ANIM_O = { duration: 150, easing: "ease-out" };

function publishChanges(contextKey, root, count) {
  const prev = shared("cc.changes");
  if (prev?.key !== contextKey || prev?.count !== count) {
    setShared("cc.changes", { key: contextKey, root, count });
  }
}
import { isLightTheme, fileIcon } from "./icons.js";

const repoScans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();
const spaceCwd = globalThis[Symbol.for("herdr.spaceCwd.v1")] ??= new Map();
const viewerTabs = globalThis[Symbol.for("herdr.viewerTabs.v1")] ??= new Map();

function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  const liveCwd = pane?.cwd || f?.cwd;
  if (space?.id && liveCwd) spaceCwd.set(space.id, liveCwd);
  const cwd = liveCwd || (space?.id ? spaceCwd.get(space.id) : null) || space?.folder;
  return { cwd, on };
}
const key = () => JSON.stringify(location());
// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];

function openViewerTab(name, tabKey, viewerProps) {
  const space = spaces().find((s) => s.active);
  const spaceTabs = space?.tabs ?? [];
  const existingId = viewerTabs.get(tabKey);
  if (existingId && spaceTabs.some((t) => t.id === existingId)) {
    run("tab.select", { id: existingId });
    return;
  }
  const allPanes = panes();
  const byName = spaceTabs.find((t) => t.name === name && allPanes.some((p) => p.tab === t.id && p.mod === "viewer-material"));
  if (byName) {
    viewerTabs.set(tabKey, byName.id);
    run("tab.select", { id: byName.id });
    return;
  }
  run("tab.new", { name, space: space?.id, mod: "viewer-material", props: viewerProps });
}

function parsePorcelain(stdout) {
  const tokens = stdout.split("\0");
  const staged = [], unstaged = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0], y = entry[1], path = entry.slice(3);
    let from = null;
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      from = tokens[++i] ?? null;
    }
    if (x === "?" && y === "?") {
      unstaged.push({ path, status: "U", fresh: true, staged: false });
      continue;
    }
    if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) {
      unstaged.push({ path, status: "!", conflict: true, staged: false });
      continue;
    }
    if (x !== " ") {
      staged.push({ path, from, status: x, fresh: false, staged: true });
    }
    if (y !== " ") {
      unstaged.push({ path, from, status: y, fresh: y === "A", staged: false });
    }
  }
  const byName = (a, b) => a.path.localeCompare(b.path);
  return { staged: staged.sort(byName), unstaged: unstaged.sort(byName) };
}

const STATUS_NAME = { M: "Modified", A: "Added", D: "Deleted", R: "Renamed", C: "Copied", U: "Untracked", "!": "Conflict" };

function statusColor(status, t) {
  if (status === "A" || status === "U" || status === "R" || status === "C") return t.ansi2;
  if (status === "D" || status === "!") return t.ansi1;
  return t.ansi3 ?? t.blocked;
}

// VS Code-inspired multi-lane git graph colors (lane 0 = blue, then green, purple, teal, pink, orange, soft blue).
// Gold/yellow is reserved for local commits not yet on remote.
const GRAPH_LOCAL_COLOR = "#eacd61";
const GRAPH_COLORS = ["#4fc1ff", "#a6e22e", "#c678dd", "#2ec4b6", "#f07178", "#ff8c42", "#61afef"];
const GRAPH_ROW_H = 24;
const GRAPH_MID_Y = 12;
const GRAPH_LANE_W = 12;
const GRAPH_PAD_L = 8;
const GRAPH_RADIUS = 6;
const laneX = (col) => GRAPH_PAD_L + col * GRAPH_LANE_W + 6;

function parseRefs(raw, mode, branch, upstream) {
  if (!raw) return [];
  const refs = [];
  for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (part.endsWith("/HEAD")) continue;
    if (part.startsWith("HEAD -> ")) {
      refs.push({ kind: "head", label: part.slice(8) });
    } else if (part === "HEAD") {
      refs.push({ kind: "head", label: "HEAD" });
    } else if (part.startsWith("tag: ")) {
      refs.push({ kind: "tag", label: part.slice(5) });
    } else if (part.includes("/")) {
      refs.push({ kind: "remote", label: part });
    } else {
      refs.push({ kind: "branch", label: part });
    }
  }
  if (mode === "auto") {
    return refs.filter((r) => r.kind === "head" || r.kind === "tag" || r.label === branch || (upstream && r.label === upstream));
  }
  return refs.slice(0, 3);
}

function buildGraph(commits) {
  const lanes = [];
  let colorIdx = 0;
  const nextColor = () => GRAPH_COLORS[colorIdx++ % GRAPH_COLORS.length];
  const allocLane = () => {
    const free = lanes.indexOf(null);
    return free >= 0 ? free : lanes.length;
  };

  return commits.map((c) => {
    const isLocal = Boolean(c.isLocal);
    const matching = [];
    for (let i = 0; i < lanes.length; i++) {
      if (lanes[i]?.hash === c.fullHash) matching.push(i);
    }

    let col, color, incomingColor, hasIncoming;
    const incoming = [];
    if (matching.length > 0) {
      col = matching[0];
      incomingColor = lanes[col].color;
      hasIncoming = true;
      if (isLocal) {
        color = GRAPH_LOCAL_COLOR;
      } else {
        const remoteMatch = matching.find((i) => !lanes[i].isLocal);
        const savedRemote = matching.map((i) => lanes[i].remoteColor).find(Boolean);
        color = remoteMatch !== undefined ? lanes[remoteMatch].color : (savedRemote ?? nextColor());
      }
      for (const extraCol of matching.slice(1)) {
        incoming.push({ from: extraCol, to: col, color: lanes[extraCol].color });
        lanes[extraCol] = null;
      }
    } else {
      col = allocLane();
      color = isLocal ? GRAPH_LOCAL_COLOR : nextColor();
      incomingColor = color;
      lanes[col] = { hash: c.fullHash, color, isLocal };
      hasIncoming = false;
    }

    const passThrough = [];
    for (let i = 0; i < lanes.length; i++) {
      if (i !== col && lanes[i]) passThrough.push({ col: i, color: lanes[i].color });
    }

    let hasDown = false;
    const outgoing = [];
    const parents = c.parents;
    if (parents.length === 0) {
      lanes[col] = null;
    } else {
      const p0 = parents[0];
      const existingP0 = lanes.findIndex((l, idx) => idx !== col && l?.hash === p0);
      if (existingP0 >= 0) {
        if (!isLocal && lanes[existingP0].isLocal && !lanes[existingP0].remoteColor) {
          lanes[existingP0].remoteColor = color;
        }
        outgoing.push({ from: col, to: existingP0, color });
        lanes[col] = null;
      } else {
        lanes[col] = { hash: p0, color, isLocal };
        hasDown = true;
      }

      for (const p of parents.slice(1)) {
        const existingP = lanes.findIndex((l) => l?.hash === p);
        if (existingP >= 0) {
          let edgeColor;
          if (isLocal) {
            edgeColor = GRAPH_LOCAL_COLOR;
          } else if (lanes[existingP].isLocal) {
            lanes[existingP].remoteColor ??= nextColor();
            edgeColor = lanes[existingP].remoteColor;
          } else {
            edgeColor = lanes[existingP].color;
          }
          outgoing.push({ from: col, to: existingP, color: edgeColor });
        } else {
          const targetCol = allocLane();
          const branchColor = isLocal ? GRAPH_LOCAL_COLOR : nextColor();
          lanes[targetCol] = { hash: p, color: branchColor, isLocal };
          outgoing.push({ from: col, to: targetCol, color: branchColor });
        }
      }
    }

    while (lanes.length > 0 && lanes[lanes.length - 1] === null) lanes.pop();

    let maxCol = col;
    for (const p of passThrough) if (p.col > maxCol) maxCol = p.col;
    for (const e of incoming) if (e.from > maxCol) maxCol = e.from;
    for (const e of outgoing) if (e.to > maxCol) maxCol = e.to;

    return {
      ...c,
      col,
      color,
      incomingColor,
      isLocal,
      isMerge: parents.length > 1,
      hasIncoming,
      hasDown,
      passThrough,
      incoming,
      outgoing,
      maxCol,
    };
  });
}

function renderGraphLanes(row, t) {
  const width = (row.maxCol + 1) * GRAPH_LANE_W + GRAPH_PAD_L + 4;
  const cx = laneX(row.col);
  const children = [];

  for (const p of row.passThrough) {
    children.push(div().absolute().left(laneX(p.col) - 1).top(0).w(2).h(GRAPH_ROW_H).bg(p.color));
  }
  if (row.hasIncoming) {
    children.push(div().absolute().left(cx - 1).top(0).w(2).h(GRAPH_MID_Y).bg(row.incomingColor ?? row.color));
  }
  if (row.hasDown) {
    children.push(div().absolute().left(cx - 1).top(GRAPH_MID_Y).w(2).h(GRAPH_ROW_H - GRAPH_MID_Y).bg(row.color));
  }

  for (const e of row.incoming) {
    const fx = laneX(e.from), tx = laneX(e.to);
    if (fx > tx) {
      children.push(div().absolute().left(tx).top(0).w(fx - tx + 1).h(GRAPH_MID_Y + 1).border_b_2().border_r_2().rounded_br(GRAPH_RADIUS).border_color(e.color));
    } else if (fx < tx) {
      children.push(div().absolute().left(fx - 1).top(0).w(tx - fx + 1).h(GRAPH_MID_Y + 1).border_b_2().border_l_2().rounded_bl(GRAPH_RADIUS).border_color(e.color));
    }
  }

  for (const e of row.outgoing) {
    const fx = laneX(e.from), tx = laneX(e.to);
    if (tx > fx) {
      children.push(div().absolute().left(fx).top(GRAPH_MID_Y - 1).w(tx - fx + 1).h(GRAPH_ROW_H - GRAPH_MID_Y + 1).border_t_2().border_r_2().rounded_tr(GRAPH_RADIUS).border_color(e.color));
    } else if (tx < fx) {
      children.push(div().absolute().left(tx - 1).top(GRAPH_MID_Y - 1).w(fx - tx + 1).h(GRAPH_ROW_H - GRAPH_MID_Y + 1).border_t_2().border_l_2().rounded_tl(GRAPH_RADIUS).border_color(e.color));
    }
  }

  if (row.isMerge) {
    children.push(
      div().absolute().left(cx - 5).top(GRAPH_MID_Y - 5).size(10).rounded(5).bg(t.background).border_2().border_color(row.color).flex().items_center().justify_center()
        .child(div().size(4).rounded(2).bg(row.color))
    );
  } else if (row.isHead) {
    children.push(
      div().absolute().left(cx - 6).top(GRAPH_MID_Y - 6).size(12).rounded(6).bg(t.background).flex().items_center().justify_center()
        .child(div().size(10).rounded(5).bg(t.background).border_2().border_color(row.color))
    );
  } else {
    children.push(
      div().absolute().left(cx - 5).top(GRAPH_MID_Y - 5).size(10).rounded(5).bg(t.background).flex().items_center().justify_center()
        .child(div().size(7).rounded(4).bg(row.color))
    );
  }

  return div().relative().w(width).h(GRAPH_ROW_H).flex_none().children(children);
}

export default class Changes extends View {
  init(_props, cx) {
    this.staged = [];
    this.unstaged = [];
    this.message = "";
    this.branch = null;
    this.upstream = null;
    this.headHash = null;
    this.hovered = null;
    this.pendingDiscard = null; // { kind: "file", file } | { kind: "all" }
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem("changes-material.ui") || "{}"); } catch {}
    this.graphMode = saved.graphMode === "all" ? "all" : "auto";
    this.collapsed = {
      staged: false,
      changes: false,
      graph: false,
      branches: true,
      remotes: true,
      stashes: true,
      ...(saved.collapsed || {}),
    };
    this.extra = { graph: [], branches: [], remotes: [], stashes: [] };
    this.panelHeight = 720;
    this.closingSections = new Set();
    this._closeSeq = {};
    this.handle = cx.focus_handle();
    this.input = InputState.new({ placeholder: "Message (Ctrl+Enter to commit)" });
    this.input.on("change", (_e, cx) => {
      const hadMessage = Boolean(this.message.trim());
      this.message = this.input.value();
      if (hadMessage !== Boolean(this.message.trim())) cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.commit(cx));
    this.input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    this.refresh(cx);
    cx.timer.every(500, (cx) => this.refreshIfDue(cx));
  }

  saveUi() {
    try {
      localStorage.setItem("changes-material.ui", JSON.stringify({
        graphMode: this.graphMode,
        collapsed: this.collapsed,
      }));
    } catch {}
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading || this.busy) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async (cx) => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  current(context) {
    return this.context === context && key() === context.key;
  }

  refresh(cx, force = false) {
    const { cwd, on } = location(), next = key();
    const visiting = next !== this.context?.key;
    if (visiting) {
      this.context?.watch?.pending?.cancel();
      this.context = { key: next, on, dirtyAt: 0 };
      this.root = null;
      this.branch = null;
      this.upstream = null;
      this.headHash = null;
      this.staged = [];
      this.unstaged = [];
      this.message = "";
      this.input.set_value("");
      this.error = null;
      this.note = null;
      this.pendingDiscard = null;
      this.limited = false;
      this.extra = { graph: [], branches: [], remotes: [], stashes: [] };
      this.loading = false;
      this.refreshing = false;
    }
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading || this.busy) {
      if (force) {
        context.catchUp = true;
        context.dirtyAt = now + 1;
      }
      return;
    }
    if (force || (context.catchUp && !context.dirtyAt)) context.dirtyAt = now + 1;
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    if (force) {
      this.refreshing = true;
      cx.notify();
    }
    cx.spawn(async (cx) => {
      try {
        const started = Date.now();
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
        if (!this.current(context)) return;
        if (top.code !== 0) {
          this.root = null; this.branch = null; this.upstream = null; this.headHash = null; this.staged = []; this.unstaged = [];
          this.error = "Not a git repository";
          publishChanges(context.key, null, 0);
          return;
        }
        const root = top.stdout.trim();
        if (force) repoScans.delete(JSON.stringify([on, root]));
        const git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
        this.watch(root, context, cx);

        const [statusRes, branchRes, upstreamRes, headRes] = await Promise.all([
          git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
          git(["symbolic-ref", "--short", "HEAD"]).catch(() => null),
          git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]).catch(() => null),
          git(["rev-parse", "--verify", "HEAD"]).catch(() => null),
        ]);
        if (!this.current(context)) return;
        const finished = Date.now(), duration = finished - started;
        const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
        context.watchAt = finished + delay;
        context.pollAt = finished + Math.max(10000, delay);
        if (context.dirtyAt <= started) context.dirtyAt = 0;
        if (statusRes.code !== 0) throw new Error(statusRes.stderr);

        const branch = branchRes?.code === 0 ? branchRes.stdout.trim() : null;
        const upstream = upstreamRes?.code === 0 ? upstreamRes.stdout.trim() : null;
        const headHash = headRes?.code === 0 ? headRes.stdout.trim() : null;
        const hasHead = Boolean(headHash);
        const { staged, unstaged } = parsePorcelain(statusRes.stdout);

        this.root = root;
        this.on = on;
        this.hasHead = hasHead;
        this.headHash = headHash;
        this.branch = branch;
        this.upstream = upstream;
        this.staged = staged.slice(0, 1000);
        this.unstaged = unstaged.slice(0, 1000);
        this.limited = staged.length > 1000 || unstaged.length > 1000;
        this.error = null;
        publishChanges(context.key, root, staged.length + unstaged.length);
        cx.notify();

        for (const sec of ["graph", "branches", "remotes", "stashes"]) {
          if (!this.collapsed[sec]) await this.loadSection(sec, context);
        }
      } catch (e) {
        if (this.current(context)) this.error = String(e);
      } finally {
        if (this.context === context) {
          this.loading = false;
          this.refreshing = false;
        }
        cx.notify();
      }
    });
  }

  async loadSection(section, context) {
    if (!this.root) return;
    const git = (args) => exec("git", [...READ, ...args], { cwd: this.root, on: this.on });
    if (section === "graph") {
      const revArgs = this.graphMode === "all"
        ? ["--all"]
        : this.upstream ? ["HEAD", this.upstream] : ["HEAD"];
      const localArgs = this.graphMode === "all"
        ? (this.hasHead ? ["--branches", "HEAD", "--not", "--remotes"] : ["--branches", "--not", "--remotes"])
        : this.upstream ? [`${this.upstream}..HEAD`] : ["HEAD", "--not", "--remotes"];
      const [r, localRes] = await Promise.all([
        git(["log", "--topo-order", "-n", "60", "--pretty=format:%H%x1f%h%x1f%P%x1f%D%x1f%s%x1f%an%x1f%cr%x1f%cs", ...revArgs]),
        this.hasHead || this.graphMode === "all"
          ? git(["rev-list", "--topo-order", "-n", "200", ...localArgs]).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (!this.current(context)) return;
      const localSet = new Set(localRes?.code === 0 ? localRes.stdout.split("\n").filter(Boolean) : []);
      const commits = r.code === 0 ? r.stdout.split("\n").filter(Boolean).map((line) => {
        const [fullHash = "", hash = "", parentsRaw = "", refsRaw = "", subject = "", author = "", when = "", date = ""] = line.split("\x1f");
        const parents = parentsRaw ? parentsRaw.split(" ").filter(Boolean) : [];
        const refs = parseRefs(refsRaw, this.graphMode, this.branch, this.upstream);
        const isLocal = localSet.has(fullHash);
        const isHead = Boolean(this.headHash && fullHash === this.headHash);
        return { fullHash, hash, parents, refs, subject, author, when, date, isLocal, isHead };
      }).filter((c) => c.fullHash && c.hash) : [];
      this.extra.graph = buildGraph(commits);
    } else if (section === "branches") {
      const r = await git(["branch", "--format=%(HEAD)\t%(refname:short)"]);
      if (!this.current(context)) return;
      this.extra.branches = r.code === 0 ? r.stdout.split("\n").filter(Boolean).map((line) => {
        const [head = "", name = ""] = line.split("\t");
        return { current: head === "*", name };
      }).filter((b) => b.name) : [];
    } else if (section === "remotes") {
      const r = await git(["remote", "-v"]);
      if (!this.current(context)) return;
      const seen = new Map();
      if (r.code === 0) for (const line of r.stdout.split("\n").filter(Boolean)) {
        const [name = "", url = ""] = line.split(/\s+/);
        if (name && url && !seen.has(name)) seen.set(name, url);
      }
      this.extra.remotes = [...seen.entries()].map(([name, url]) => ({ name, url }));
    } else if (section === "stashes") {
      const r = await git(["stash", "list", "--format=%gd%x1f%gs"]);
      if (!this.current(context)) return;
      this.extra.stashes = r.code === 0 ? r.stdout.split("\n").filter(Boolean).map((line) => {
        const [ref = "", msg = ""] = line.split("\x1f");
        return { ref, msg };
      }).filter((s) => s.ref) : [];
    }
  }

  toggleSection(section, cx) {
    const nextCollapsed = !this.collapsed[section];
    this.collapsed[section] = nextCollapsed;
    this.saveUi();
    const seq = (this._closeSeq[section] = (this._closeSeq[section] ?? 0) + 1);
    if (nextCollapsed) {
      this.closingSections.add(section);
      cx.timer.after(ANIM_H.duration + 25, (cx2) => {
        if (this._closeSeq[section] === seq) {
          this.closingSections.delete(section);
          cx2.notify();
        }
      });
    } else {
      this.closingSections.delete(section);
      if (["graph", "branches", "remotes", "stashes"].includes(section)) {
        const context = this.context;
        cx.spawn(async (cx) => {
          try { await this.loadSection(section, context); }
          catch {}
          cx.notify();
        });
      }
    }
    cx.notify();
  }

  toggleGraphMode(cx) {
    this.graphMode = this.graphMode === "auto" ? "all" : "auto";
    if (this.collapsed.graph) this.collapsed.graph = false;
    this.saveUi();
    const context = this.context;
    cx.spawn(async (cx) => {
      try { await this.loadSection("graph", context); }
      catch {}
      cx.notify();
    });
    cx.notify();
  }

  openFileTab(f) {
    if (!this.root || !f?.path) return;
    const space = spaces().find((s) => s.active);
    const name = f.path.split("/").pop();
    const tabKey = `${space?.id ?? ""}:file:${this.root}:${f.path}`;
    openViewerTab(name, tabKey, {
      kind: "file",
      root: this.root,
      path: f.path,
      on: this.on,
    });
  }

  openDiffTab(f) {
    if (!this.root || !f?.path) return;
    const space = spaces().find((s) => s.active);
    const base = f.path.split("/").pop();
    const name = `${base} (${f.staged ? "Staged" : "Diff"})`;
    const tabKey = `${space?.id ?? ""}:diff:${this.root}:${f.path}:${f.staged ? 1 : 0}`;
    openViewerTab(name, tabKey, {
      kind: "diff",
      root: this.root,
      path: f.path,
      from: f.from ?? null,
      staged: f.staged,
      status: f.status,
      fresh: Boolean(f.fresh),
      on: this.on,
    });
  }

  openCommitTab(c) {
    if (!this.root || !c?.fullHash) return;
    const space = spaces().find((s) => s.active);
    const name = `${c.hash} · ${c.subject.slice(0, 22)}`;
    const tabKey = `${space?.id ?? ""}:commit:${this.root}:${c.fullHash}`;
    openViewerTab(name, tabKey, {
      kind: "commit",
      root: this.root,
      hash: c.hash,
      fullHash: c.fullHash,
      subject: c.subject,
      author: c.author,
      when: c.when,
      color: c.color,
      refs: c.refs,
      on: this.on,
    });
  }

  runGitAction(argsList, cx) {
    if (!this.root || this.busy || this.context?.key !== key()) return;
    const root = this.root, on = this.on, context = this.context;
    this.busy = true;
    this.note = null;
    cx.spawn(async (cx) => {
      try {
        for (const args of argsList) {
          const r = await exec("git", args, { cwd: root, on });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        }
      } catch (e) {
        if (this.current(context)) this.note = String(e);
      } finally {
        this.busy = false;
        this.refresh(cx, true);
        cx.notify();
      }
    });
    cx.notify();
  }

  stageFile(path, cx) { this.runGitAction([["add", "--", path]], cx); }
  stageAll(cx) { this.runGitAction([["add", "-A"]], cx); }
  unstageFile(path, cx) {
    const cmd = this.hasHead ? ["restore", "--staged", "--", path] : ["rm", "--cached", "--", path];
    this.runGitAction([cmd], cx);
  }
  unstageAll(cx) {
    const cmd = this.hasHead ? ["reset", "HEAD", "--"] : ["rm", "-r", "--cached", "."];
    this.runGitAction([cmd], cx);
  }
  askDiscardFile(f, cx) {
    if (!f || f.staged || this.busy) return;
    this.pendingDiscard = { kind: "file", file: f };
    cx.notify();
  }
  askDiscardAll(cx) {
    if (!this.unstaged.length || this.busy) return;
    this.pendingDiscard = { kind: "all" };
    cx.notify();
  }
  cancelDiscard(cx) {
    if (!this.pendingDiscard) return;
    this.pendingDiscard = null;
    cx.notify();
  }
  confirmDiscard(cx) {
    const req = this.pendingDiscard;
    this.pendingDiscard = null;
    if (!req || !this.root || this.busy) { cx.notify(); return; }
    if (req.kind === "file") {
      const f = req.file;
      if (!f || f.staged) { cx.notify(); return; }
      const cmds = f.fresh
        ? [["clean", "-fd", "--", f.path]]
        : f.status === "A"
          ? [["rm", "-f", "--", f.path]]
          : [["restore", "--worktree", "--", f.path]];
      this.runGitAction(cmds, cx);
      return;
    }
    if (req.kind === "all") {
      const cmds = [];
      if (this.unstaged.some((f) => !f.fresh)) cmds.push(["restore", "--worktree", "--", "."]);
      if (this.unstaged.some((f) => f.fresh)) cmds.push(["clean", "-fd"]);
      if (cmds.length) this.runGitAction(cmds, cx);
      else cx.notify();
    }
  }
  checkoutBranch(name, cx) { this.runGitAction([["checkout", name]], cx); }

  commit(cx) {
    const message = this.message.trim();
    if (!message || !this.root || this.busy || this.loading || this.context?.key !== key()) return;
    const hasChanges = this.staged.length > 0 || this.unstaged.length > 0;
    if (!hasChanges) return;
    const root = this.root, on = this.on, context = this.context;
    const cmds = this.staged.length > 0 ? [["commit", "-m", message]] : [["add", "-A"], ["commit", "-m", message]];
    this.busy = true;
    this.note = null;
    cx.spawn(async (cx) => {
      try {
        for (const args of cmds) {
          const r = await exec("git", args, { cwd: root, on });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        }
        if (this.current(context)) {
          this.message = "";
          this.input.set_value("");
        }
      } catch (e) {
        if (this.current(context)) this.note = `Commit failed: ${e}`;
      } finally {
        this.busy = false;
        this.refresh(cx, true);
        cx.notify();
      }
    });
    cx.notify();
  }

  renderFileRow(f, t, light) {
    const parts = f.path.split("/");
    const name = parts.pop();
    const dir = parts.join("/");
    const rowKey = `${f.staged ? "s" : "u"}:${f.path}`;
    const isHovered = this.hovered === rowKey;
    const statusLabel = STATUS_NAME[f.status] ?? f.status;
    return h_flex()
      .id(`row-${rowKey}`)
      .h(25)
      .flex_none()
      .pl(18)
      .pr(10)
      .gap(6)
      .items_center()
      .rounded(5)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .tooltip(`${f.path} · ${statusLabel} (${f.staged ? "Staged" : "Unstaged"})`)
      .on_hover((h, cx) => {
        const next = h ? rowKey : (this.hovered === rowKey ? null : this.hovered);
        if (next !== this.hovered) { this.hovered = next; cx.notify(); }
      })
      .on_click(() => this.openDiffTab(f))
      .child(image(fileIcon(name, light, f.path)).size(16).flex_none())
      .child(h_flex().flex_1().min_w(0).gap(6).items_center()
        .child(div().flex_none().max_w(200).truncate().text_size(12.5).text_color(f.status === "D" ? t.dim : t.foreground).child(String(name ?? "")))
        .when(Boolean(dir), (el) => el.child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(dir))))
      .when(isHovered, (el) => el.child(
        h_flex()
          .flex_none()
          .gap(2)
          .items_center()
          .when(f.status !== "D", (g) => g.child(
            div()
              .id(`open-${rowKey}`)
              .size(18)
              .flex()
              .items_center()
              .justify_center()
              .rounded(4)
              .hover((s) => s.bg(t.raised))
              .tooltip("Open file")
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.openFileTab(f);
              })
              .child(svg("mods/workspace-chrome/file-text.svg").size(12).text_color(t.muted))
          ))
          .when(!f.staged, (g) => g.child(
            div()
              .id(`discard-${rowKey}`)
              .size(18)
              .flex()
              .items_center()
              .justify_center()
              .rounded(4)
              .hover((s) => s.bg(t.raised))
              .tooltip(f.fresh ? "Delete untracked file" : "Discard changes")
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.askDiscardFile(f, cx);
              })
              .child(svg("mods/changes-material/discard.svg").size(12).text_color(t.muted))
          ))
          .child(
            div()
              .id(`act-${rowKey}`)
              .size(18)
              .flex()
              .items_center()
              .justify_center()
              .rounded(4)
              .hover((s) => s.bg(t.raised))
              .tooltip(f.staged ? "Unstage changes" : "Stage changes")
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => {
                cx.stop_propagation();
                if (f.staged) this.unstageFile(f.path, cx);
                else this.stageFile(f.path, cx);
              })
              .child(svg(`mods/workspace-chrome/${f.staged ? "minus" : "plus"}.svg`).size(11).text_color(t.muted))
          )
      ))
      .child(div().w(14).flex_none().text_right().text_size(11).font_semibold().text_color(statusColor(f.status, t)).child(String(f.status ?? "")));
  }

  renderGroupHeader(id, label, count, actions, t) {
    const collapsed = this.collapsed[id];
    const headerKey = `hdr:${id}`;
    const isHovered = this.hovered === headerKey;
    return h_flex()
      .id(`section-${id}`)
      .h(26)
      .flex_none()
      .px(8)
      .gap(6)
      .items_center()
      .rounded(5)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_hover((h, cx) => {
        const next = h ? headerKey : (this.hovered === headerKey ? null : this.hovered);
        if (next !== this.hovered) { this.hovered = next; cx.notify(); }
      })
      .on_click((_e, cx) => this.toggleSection(id, cx))
      .child(svg(`mods/workspace-chrome/chevron-${collapsed ? "right" : "down"}.svg`).size(12).flex_none().text_color(t.dim))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).font_medium().child(label))
      .when(isHovered && actions.length > 0, (el) => el.child(
        h_flex().flex_none().gap(2).items_center().children(actions.map((a) =>
          div()
            .id(`hdr-act-${id}-${a.id}`)
            .size(18)
            .flex()
            .items_center()
            .justify_center()
            .rounded(4)
            .hover((s) => s.bg(t.raised))
            .tooltip(a.tip)
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { cx.stop_propagation(); a.onClick(cx); })
            .child(svg(a.icon).size(a.size ?? 11).text_color(t.foreground))
        ))
      ))
      .child(div().px(6).h(17).flex().items_center().justify_center().rounded(9).bg(t.raised).text_size(10.5).font_semibold().text_color(t.foreground).child(String(count)));
  }

  renderGraphRow(c, t) {
    const trigger = h_flex()
      .id(`commit-${c.fullHash}`)
      .w_full()
      .h(GRAPH_ROW_H)
      .flex_none()
      .pr(8)
      .gap(4)
      .items_center()
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click(() => this.openCommitTab(c))
      .child(renderGraphLanes(c, t))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(String(c.subject ?? "")))
      .when(c.refs.length > 0, (el) => el.child(
        h_flex().flex_none().gap(4).items_center().children(c.refs.map((r, i) =>
          h_flex()
            .id(`ref-${c.hash}-${i}`)
            .h(17)
            .px(6)
            .gap(3)
            .items_center()
            .rounded(9)
            .bg(r.kind === "tag" ? t.raised : c.color)
            .when(r.kind === "tag", (b) => b.border_1().border_color(t.border))
            .child(div().text_size(10.5).font_semibold().text_color(r.kind === "tag" ? t.foreground : "#0d1117").child(String(r.label ?? "")))
        ))
      ));

    const card = v_flex()
      .w(320)
      .p(10)
      .gap(6)
      .rounded(8)
      .bg(t.popover ?? t.raised)
      .border_1()
      .border_color(t.border)
      .shadow_lg()
      .text_color(t.foreground)
      .child(h_flex().gap(6).items_center()
        .child(div().size(8).rounded(4).flex_none().bg(c.color))
        .child(div().font_semibold().text_size(11.5).text_color(t.foreground).child(String(c.author ?? "")))
        .when(c.isLocal, (el) => el.child(
          div().px(5).h(16).flex().items_center().rounded(4).bg(GRAPH_LOCAL_COLOR + "26")
            .text_size(10).font_semibold().text_color(GRAPH_LOCAL_COLOR).child("Local")
        ))
        .child(div().flex_1())
        .child(div().text_size(11).text_color(t.dim).child(String(c.when ?? ""))))
      .child(div().text_size(12).text_color(t.foreground).child(String(c.subject ?? "")))
      .when(c.refs.length > 0, (el) => el.child(
        h_flex().gap(4).flex_wrap().children(c.refs.map((r, i) =>
          div().id(`href-${c.hash}-${i}`).h(17).px(6).flex().items_center().rounded(9)
            .bg(r.kind === "tag" ? t.raised : c.color)
            .text_size(10.5).font_semibold().text_color(r.kind === "tag" ? t.foreground : "#0d1117")
            .child(String(r.label ?? ""))
        ))
      ))
      .child(h_flex().pt(4).border_t(1).border_color(t.border).gap(8).items_center().text_size(11).text_color(t.dim)
        .child(div().font_medium().text_color(t.muted).child(String(c.hash ?? "")))
        .when(Boolean(c.date), (el) => el.child(div().child(String(c.date))))
        .child(div().flex_1())
        .child(div().child("Click to open in tab")));

    return HoverCard.new(`hc-${c.fullHash}`)
      .anchor("bottom_left")
      .open_delay(350)
      .close_delay(120)
      .trigger(trigger)
      .content(card);
  }

  renderGraphSection(t, targetH) {
    const collapsed = this.collapsed.graph;
    const showBody = !collapsed || this.closingSections.has("graph");
    const actionBtn = (id, label, tip, onClick) => div()
      .id(id)
      .h(20)
      .px(5)
      .flex()
      .items_center()
      .justify_center()
      .rounded(4)
      .text_size(11)
      .text_color(t.muted)
      .hover((s) => s.bg(t.raised).text_color(t.foreground))
      .tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(label);

    const modeTip = this.graphMode === "auto"
      ? "Graph: Auto (HEAD & upstream) — click to show all branches"
      : "Graph: All branches — click for Auto";

    return v_flex()
      .flex_none()
      .border_t(1).border_color(t.border)
      .child(h_flex().id("acc-graph").h(28).flex_none().px(10).gap(6).items_center().cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.toggleSection("graph", cx))
        .child(svg(`mods/workspace-chrome/chevron-${collapsed ? "right" : "down"}.svg`).size(12).flex_none().text_color(t.dim))
        .child(div().flex_1().text_size(12).font_medium().text_color(t.foreground).child("Graph"))
        .when(!collapsed, (el) => el.child(
          h_flex().flex_none().gap(2).items_center()
            .child(h_flex().id("graph-mode").h(20).px(5).gap(3).items_center().rounded(4).text_size(11).text_color(t.muted).hover((s) => s.bg(t.raised).text_color(t.foreground))
              .tooltip(modeTip)
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => { cx.stop_propagation(); this.toggleGraphMode(cx); })
              .child(svg("mods/workspace-chrome/git-branch.svg").size(11).text_color(t.muted))
              .child(this.graphMode === "auto" ? "Auto" : "All"))
            .child(actionBtn("graph-fetch", "↓", "Fetch from remote", (cx) => this.runGitAction([["fetch"]], cx)))
            .child(actionBtn("graph-pull", "⇣", "Pull (fast-forward only)", (cx) => this.runGitAction([["pull", "--ff-only"]], cx)))
            .child(actionBtn("graph-push", "↑", "Push to remote", (cx) => this.runGitAction([["push"]], cx)))
            .child(actionBtn("graph-refresh", "↻", "Refresh source control", (cx) => this.refresh(cx, true)))
        )))
      .child(
        div().id("acc-wrap-graph").w_full().flex_none().overflow_hidden()
          .h(collapsed ? 0 : targetH)
          .opacity(collapsed ? 0 : 1)
          .transition("height", ANIM_H)
          .transition("opacity", ANIM_O)
          .when(showBody, (el) => el.child(
            v_flex().id("acc-body-graph").w_full().h(targetH).overflow_y_scrollbar().pb(4)
              .children(this.extra.graph.length
                ? this.extra.graph.map((c) => this.renderGraphRow(c, t))
                : [div().px(10).py(6).text_size(11.5).text_color(t.dim).child("No commits")])
          ))
      );
  }

  renderBottomSection(id, title, body, bodyH, t) {
    const collapsed = this.collapsed[id];
    const showBody = !collapsed || this.closingSections.has(id);
    return v_flex().flex_none().border_t(1).border_color(t.border)
      .child(h_flex().id(`acc-${id}`).h(28).flex_none().px(10).gap(6).items_center().cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.toggleSection(id, cx))
        .child(svg(`mods/workspace-chrome/chevron-${collapsed ? "right" : "down"}.svg`).size(12).flex_none().text_color(t.dim))
        .child(div().text_size(12).font_medium().text_color(t.foreground).child(title)))
      .child(
        div().id(`acc-wrap-${id}`).w_full().flex_none().overflow_hidden()
          .h(collapsed ? 0 : bodyH)
          .opacity(collapsed ? 0 : 1)
          .transition("height", ANIM_H)
          .transition("opacity", ANIM_O)
          .when(showBody, (el) => el.child(
            v_flex().id(`acc-body-${id}`).w_full().h(bodyH).overflow_y_scrollbar().px(10).pb(6).gap(2).children(body)
          ))
      );
  }

  render(cx) {
    if (key() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const t = theme(), light = isLightTheme(t);
    const bare = props()?.bare === true;

    const total = this.staged.length + this.unstaged.length;
    const enabled = Boolean(this.message.trim() && this.root && total > 0 && !this.busy && !this.loading);

    const stagedH = this.staged.length ? this.staged.length * 25 + (this.staged.length - 1) * 2 : 0;
    const changesH = this.unstaged.length ? this.unstaged.length * 25 + (this.unstaged.length - 1) * 2 : 0;
    const branchesH = Math.min(160, Math.max(26, this.extra.branches.length * 24 + Math.max(0, this.extra.branches.length - 1) * 2 + 8));
    const remotesH = Math.min(160, Math.max(26, this.extra.remotes.length * 22 + Math.max(0, this.extra.remotes.length - 1) * 2 + 8));
    const stashesH = Math.min(160, Math.max(26, this.extra.stashes.length * 22 + Math.max(0, this.extra.stashes.length - 1) * 2 + 8));

    const otherBottomH = 29 * 3
      + (this.collapsed.branches ? 0 : branchesH)
      + (this.collapsed.remotes ? 0 : remotesH)
      + (this.collapsed.stashes ? 0 : stashesH);
    const topChromeH = (bare ? 32 : 42) + 84 + (this.note ? 20 : 0) + (this.pendingDiscard ? 90 : 0);
    const availBelowTop = Math.max(160, this.panelHeight - topChromeH - otherBottomH - 29);
    const changesDesiredH = total === 0
      ? 34
      : Math.min(
          Math.round(availBelowTop * 0.48),
          (this.staged.length ? 28 + (this.collapsed.staged ? 0 : stagedH) : 0)
            + (this.unstaged.length ? 28 + (this.collapsed.changes ? 0 : changesH) : 0)
            + 12
        );
    const graphMaxH = Math.max(120, availBelowTop - changesDesiredH);
    const graphContentH = Math.max(36, this.extra.graph.length * GRAPH_ROW_H + 8);
    const graphTargetH = total === 0 ? graphMaxH : Math.min(Math.max(140, graphContentH), graphMaxH);

    const showStagedRows = !this.collapsed.staged || this.closingSections.has("staged");
    const showChangesRows = !this.collapsed.changes || this.closingSections.has("changes");

    const branchBody = this.extra.branches.length
      ? this.extra.branches.map((b) => h_flex().id(`branch-${b.name}`).h(24).px(6).gap(6).items_center().rounded(5).cursor_pointer().hover((s) => s.bg(t.hover))
          .tooltip(b.current ? `Current branch: ${b.name}` : `Checkout ${b.name}`)
          .on_click((_e, cx) => !b.current && this.checkoutBranch(b.name, cx))
          .child(svg("mods/workspace-chrome/git-branch.svg").size(12).flex_none().text_color(b.current ? t.accent : t.dim))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(b.current ? t.foreground : t.muted).when(b.current, (el) => el.font_semibold()).child(String(b.name ?? "")))
          .when(b.current, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(12).flex_none().text_color(t.accent))))
      : [div().py(4).text_size(11.5).text_color(t.dim).child("No branches")];

    const remoteBody = this.extra.remotes.length
      ? this.extra.remotes.map((r) => h_flex().id(`remote-${r.name}`).h(22).gap(6).items_center().text_size(11.5)
          .tooltip(`${r.name}: ${r.url}`)
          .child(div().flex_none().font_medium().text_color(t.foreground).child(String(r.name ?? "")))
          .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(String(r.url ?? ""))))
      : [div().py(4).text_size(11.5).text_color(t.dim).child("No remotes")];

    const stashBody = this.extra.stashes.length
      ? this.extra.stashes.map((s) => h_flex().id(`stash-${s.ref}`).h(22).gap(6).items_center().text_size(11.5)
          .tooltip(`${s.ref}: ${s.msg}`)
          .child(div().flex_none().text_color(t.dim).child(String(s.ref ?? "")))
          .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(String(s.msg ?? ""))))
      : [div().py(4).text_size(11.5).text_color(t.dim).child("No stashes")];

    const commitTip = this.staged.length > 0
      ? `Commit ${this.staged.length} staged file(s) on "${this.branch ?? "HEAD"}"`
      : `Stage all ${this.unstaged.length} file(s) and commit on "${this.branch ?? "HEAD"}"`;

    return v_flex().id("changes").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, (el) => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .track_focus(this.handle)
      .on_size_change(({ height }, cx) => {
        const next = Math.round(height / (settings().zoom || 1));
        if (next > 0 && Math.abs(next - this.panelHeight) > 4) {
          this.panelHeight = next;
          cx.notify();
        }
      })
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.pendingDiscard) { this.cancelDiscard(cx); cx.stop_propagation(); }
        else if (e.key === "escape" && this.typing) { this.typing = false; this.handle.focus(); cx.stop_propagation(); cx.notify(); }
        else if (e.key === "enter" && this.typing && (e.modifiers?.control || e.modifiers?.platform)) { this.commit(cx); cx.stop_propagation(); }
      })
      // Panel header
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(14).gap(8).items_center()
        .when(bare, (el) => el.text_size(12.5))
        .when(!bare, (el) => el.border_b(1).border_color(t.border))
        .child((bare ? div().font_medium() : div().font_semibold()).child("Source Control"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(bare ? 12 : 11.5).text_color(t.dim).tooltip(this.root ?? "").child(String(this.branch ?? this.root?.split(/[\\/]/).pop() ?? "")))
        .child(div().id("changes-refresh").size(24).flex().items_center().justify_center().rounded(5).flex_none()
          .tooltip("Refresh source control")
          .when(!this.refreshing && !this.busy, (el) => el.cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => this.refresh(cx, true)))
          .when(Boolean(this.refreshing || this.busy), (el) => el.text_color(t.dim).opacity(0.45))
          .child(svg("mods/changes-material/refresh.svg").size(14))))
      // Top commit input + full-width Commit button
      .child(v_flex().flex_none().px(10).pt(4).pb(8).gap(8)
        .child(div().id("commit-message").w_full().h(32).px(10).flex().items_center().rounded(6).bg(t.input ?? t.raised).border_1().border_color(this.typing ? t.accent : t.border).cursor_text()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(this.input).h_full().text_size(12).text_color(t.foreground)))
        .child(h_flex().id("commit").w_full().h(30).gap(6).items_center().justify_center().rounded(6)
          .bg(enabled ? t.accent : t.raised)
          .border_1().border_color(enabled ? t.accent : t.border)
          .text_color(enabled ? (t.accent_foreground ?? t.solid_foreground) : t.muted)
          .text_size(12.5).font_medium()
          .tooltip(commitTip)
          .when(enabled, (e) => e.cursor_pointer())
          .on_click((_e, cx) => this.commit(cx))
          .child(svg("mods/workspace-chrome/check.svg").size(13).flex_none().text_color(enabled ? (t.accent_foreground ?? t.solid_foreground) : t.muted))
          .child(this.busy ? "Committing…" : "Commit"))
        .when(Boolean(this.note), (el) => el.child(div().text_size(11).text_color(t.ansi1).child(String(this.note ?? ""))))
        .when(Boolean(this.pendingDiscard), (el) => {
          const req = this.pendingDiscard;
          const untrackedCount = this.unstaged.filter((f) => f.fresh).length;
          const title = req.kind === "file"
            ? (req.file.fresh
                ? `Delete untracked "${req.file.path.split("/").pop()}"?`
                : `Discard changes in "${req.file.path.split("/").pop()}"?`)
            : `Discard all ${this.unstaged.length} unstaged change${this.unstaged.length === 1 ? "" : "s"}?`;
          const detail = req.kind === "file"
            ? req.file.path
            : untrackedCount > 0
              ? `Reverts tracked files and deletes ${untrackedCount} untracked file${untrackedCount === 1 ? "" : "s"}. Staged changes are kept.`
              : "Reverts all unstaged changes. Staged changes are kept.";
          return v_flex().id("discard-confirm").w_full().p(8).gap(6).rounded(6).bg(t.raised).border_1().border_color(t.ansi1)
            .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child(title))
            .child(div().text_size(10.5).text_color(t.muted).truncate().child(detail))
            .child(h_flex().gap(6).justify_end()
              .child(div().id("discard-cancel").px(8).py(3).rounded(5).bg(t.background).border_1().border_color(t.border)
                .text_size(11).text_color(t.foreground).cursor_pointer().hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => this.cancelDiscard(cx)).child("Cancel"))
              .child(div().id("discard-ok").px(8).py(3).rounded(5).bg(t.ansi1).border_1().border_color(t.ansi1)
                .text_size(11).font_semibold().text_color("#ffffff").cursor_pointer().hover((s) => s.opacity(0.88))
                .on_click((_e, cx) => this.confirmDiscard(cx))
                .child(req.kind === "all" ? "Discard All" : req.file.fresh ? "Delete" : "Discard")));
        }))
      // Scrollable Staged Changes & Changes sections (smoothly yields height as Graph expands/collapses)
      .child(
        div().flex_1().min_h(0).overflow_hidden().child(
          v_flex().id("changes-list").size_full().overflow_y_scrollbar().px(4).pb(8).gap(2)
            .when(this.staged.length > 0, (g) => g
              .child(this.renderGroupHeader("staged", "Staged Changes", this.staged.length, [
                { id: "unstage-all", icon: "mods/workspace-chrome/minus.svg", tip: "Unstage all changes", onClick: (cx) => this.unstageAll(cx) },
              ], t))
              .child(
                div().id("sec-body-staged").w_full().flex_none().overflow_hidden()
                  .h(this.collapsed.staged ? 0 : stagedH)
                  .opacity(this.collapsed.staged ? 0 : 1)
                  .transition("height", ANIM_H)
                  .transition("opacity", ANIM_O)
                  .when(showStagedRows, (list) => list.child(
                    v_flex().w_full().gap(2).children(this.staged.map((f) => this.renderFileRow(f, t, light)))
                  ))
              ))
            .when(this.unstaged.length > 0, (g) => g
              .child(this.renderGroupHeader("changes", "Changes", this.unstaged.length, [
                { id: "discard-all", icon: "mods/changes-material/discard.svg", size: 12, tip: "Discard all changes", onClick: (cx) => this.askDiscardAll(cx) },
                { id: "stage-all", icon: "mods/workspace-chrome/plus.svg", tip: "Stage all changes", onClick: (cx) => this.stageAll(cx) },
              ], t))
              .child(
                div().id("sec-body-changes").w_full().flex_none().overflow_hidden()
                  .h(this.collapsed.changes ? 0 : changesH)
                  .opacity(this.collapsed.changes ? 0 : 1)
                  .transition("height", ANIM_H)
                  .transition("opacity", ANIM_O)
                  .when(showChangesRows, (list) => list.child(
                    v_flex().w_full().gap(2).children(this.unstaged.map((f) => this.renderFileRow(f, t, light)))
                  ))
              ))
            .when(total === 0, (g) => g.child(div().px(10).py(8).text_size(12).text_color(t.dim)
              .child(this.error || (this.loading ? "Loading changes…" : this.root ? "No uncommitted changes" : "No folder"))))
            .when(this.limited, (g) => g.child(div().px(10).py(4).text_size(11).text_color(t.dim).child("Showing the first 1,000 changed files per group")))
        )
      )
      // Bottom collapsible sections matching VS Code Source Control
      .when(Boolean(this.root), (el) => el
        .child(this.renderGraphSection(t, graphTargetH))
        .child(this.renderBottomSection("branches", "Branches", branchBody, branchesH, t))
        .child(this.renderBottomSection("remotes", "Remotes", remoteBody, remotesH, t))
        .child(this.renderBottomSection("stashes", "Stashes", stashBody, stashesH, t)));
  }
}
