// VS Code Source Control-style Changes panel with Material Icon Theme icons,
// Staged Changes / Changes sections, multi-lane Git Graph, hover popups,
// and opening diffs/commits in new Herdr tabs via file-view.
import { View, div, svg, image, PathBuilder } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Popover, Scrollbar, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { exec, theme, settings, props } from "herdr";
import { layoutLanes } from "./lanes.js";

const ANIM_H = { duration: 190, easing: "ease-out" };
const ANIM_O = { duration: 150, easing: "ease-out" };

import { isLightTheme, fileIcon } from "./lib/material-icons/icons.js";
import { openViewerTab } from "./lib/viewer-tabs.js";
import { GIT_READ, gitPull, location, publishChanges, refreshDue, resolveGitRepo, resolveGitRoot, watchRoot } from "./lib/workspace.js";

const repoScans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();

const key = () => { const { cwd, on } = location(); return JSON.stringify({ cwd, on }); };

export function parsePorcelainV2(stdout) {
  const tokens = stdout.split("\0");
  const staged = [], unstaged = [];
  let headHash = null, branch = null, upstream = null;
  const fieldAfter = (line, spaces) => {
    let pos = 0;
    for (let s = 0; s < spaces; s++) {
      pos = line.indexOf(" ", pos);
      if (pos < 0) return "";
      pos++;
    }
    return line.slice(pos);
  };
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry) continue;
    if (entry.startsWith("# ")) {
      if (entry.startsWith("# branch.oid ")) {
        const oid = entry.slice(13).trim();
        headHash = oid && oid !== "(initial)" ? oid : null;
      } else if (entry.startsWith("# branch.head ")) {
        const h = entry.slice(14).trim();
        branch = h && h !== "(detached)" ? h : null;
      } else if (entry.startsWith("# branch.upstream ")) {
        upstream = entry.slice(18).trim() || null;
      }
      continue;
    }
    const kind = entry[0];
    if (kind === "?") {
      const path = entry.slice(2);
      if (path) unstaged.push({ path, status: "U", fresh: true, staged: false });
    } else if (kind === "u") {
      const path = fieldAfter(entry, 10);
      if (path) unstaged.push({ path, status: "!", conflict: true, staged: false });
    } else if (kind === "1") {
      const x = entry[2], y = entry[3];
      const path = fieldAfter(entry, 8);
      if (!path) continue;
      if (x && x !== ".") staged.push({ path, from: null, status: x, fresh: false, staged: true });
      if (y && y !== ".") unstaged.push({ path, from: null, status: y, fresh: y === "A", staged: false });
    } else if (kind === "2") {
      const x = entry[2], y = entry[3];
      const path = fieldAfter(entry, 9);
      const from = tokens[++i] ?? null;
      if (!path) continue;
      if (x && x !== ".") staged.push({ path, from, status: x, fresh: false, staged: true });
      if (y && y !== ".") unstaged.push({ path, from, status: y, fresh: y === "A", staged: false });
    }
  }
  const byName = (a, b) => a.path.localeCompare(b.path);
  return { staged: staged.sort(byName), unstaged: unstaged.sort(byName), headHash, branch, upstream };
}

const STATUS_NAME = { M: "Modified", A: "Added", D: "Deleted", R: "Renamed", C: "Copied", U: "Untracked", "!": "Conflict" };

function statusColor(status, t) {
  if (status === "A" || status === "U" || status === "R" || status === "C") return t.ansi2;
  if (status === "D" || status === "!") return t.ansi1;
  return t.ansi3 ?? t.blocked;
}

const GRAPH_LOCAL_COLOR = "#eacd61";
const GRAPH_ROW_H = 26;
const GRAPH_LANE_W = 12;
const GRAPH_PAD_L = 9;
const GRAPH_MAX_LANES = 9;
const GRAPH_AVATAR = 16;
const GRAPH_AGO_W = 26;
const GRAPH_PAGE = 80;
const GRAPH_MAX = 600;
const WORK_SHA = "__work__";

const isOid = (s) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s || "");

function hashStr(text) {
  let h = 5381;
  const s = String(text ?? "");
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return h;
}

function authorInitials(name) {
  const words = String(name ?? "").replace(/[\[(<].*?[\])>]/g, " ").split("@")[0].split(/[\s._\-]+/).filter(Boolean);
  if (!words.length) return "?";
  const first = Array.from(words[0]), last = words.length > 1 ? Array.from(words[words.length - 1]) : [];
  return (first[0] + (last[0] ?? first[1] ?? "")).toUpperCase();
}

function compactAgo(seconds) {
  if (!seconds) return "";
  const s = Math.max(0, Date.now() / 1000 - seconds);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 14) return `${Math.floor(s / 86400)}d`;
  if (s < 86400 * 60) return `${Math.floor(s / (86400 * 7))}w`;
  if (s < 86400 * 365) return `${Math.floor(s / (86400 * 30))}mo`;
  return `${Math.floor(s / (86400 * 365))}y`;
}

function parseRefs(raw, mode, branch, upstream) {
  if (!raw) return [];
  const rawRefs = [];
  for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (part.endsWith("/HEAD")) continue;
    if (part.startsWith("HEAD -> ")) {
      rawRefs.push({ kind: "head", label: part.slice(8), current: true });
    } else if (part === "HEAD") {
      rawRefs.push({ kind: "head", label: "HEAD", current: true });
    } else if (part.startsWith("tag: ")) {
      rawRefs.push({ kind: "tag", label: part.slice(5), current: false });
    } else if (part.includes("/")) {
      rawRefs.push({ kind: "remote", label: part, current: false });
    } else {
      rawRefs.push({ kind: "branch", label: part, current: part === branch });
    }
  }
  // Collapse a local branch and its matching remote branch on the same commit into one synced pill.
  const remoteSet = new Set(rawRefs.filter((r) => r.kind === "remote").map((r) => r.label));
  const collapsedRemotes = new Set();
  const refs = [];
  for (const r of rawRefs) {
    if (r.kind === "head" || r.kind === "branch") {
      let matched = null;
      if (r.label === branch && upstream && remoteSet.has(upstream)) {
        matched = upstream;
      } else {
        for (const rem of remoteSet) {
          const slash = rem.indexOf("/");
          if (slash > 0 && rem.slice(slash + 1) === r.label) { matched = rem; break; }
        }
      }
      if (matched) collapsedRemotes.add(matched);
      refs.push({ ...r, synced: Boolean(matched) });
    }
  }
  for (const r of rawRefs) {
    if (r.kind === "remote" && !collapsedRemotes.has(r.label)) refs.push({ ...r, synced: false });
    else if (r.kind === "tag") refs.push({ ...r, synced: false });
  }
  refs.sort((a, b) => Number(Boolean(b.current)) - Number(Boolean(a.current)));
  if (mode === "auto") {
    return refs.filter((r) => r.current || r.kind === "head" || r.kind === "tag" || r.label === branch || (upstream && r.label === upstream));
  }
  return refs;
}

export default class Changes extends View {
  init(_props, cx) {
    this.staged = [];
    this.unstaged = [];
    this.message = "";
    this.isBare = false;
    this.branch = null;
    this.upstream = null;
    this.headHash = null;
    this.hovered = null;
    this.openMenu = null;
    this.ctxMenu = null;
    this._ctxPending = null;
    this.pendingDiscard = null; // { kind: "file", file } | { kind: "all" } | { kind: "stash-drop", stash } | { kind: "stash-clear", count }
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem("ui") || "{}"); } catch {}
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
    this.graphIndex = new Map();
    this.graphWidth = 1;
    this.graphLimit = GRAPH_PAGE;
    this.graphMore = false;
    this.graphLoadingMore = false;
    this.graphScroll = VirtualListScrollHandle.new();
    this.branchScroll = VirtualListScrollHandle.new();
    this.paths = new Map();
    this.panel = "changes";
    this.panelWidth = 392;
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
    this.refreshQueued = false;
    this.refreshQueuedForce = false;
    this.statusSig = "";
    this.refresh(cx);
    cx.timer.every(500, (cx) => this.refreshIfDue(cx));
  }

  // A small icon button at the end of a row; its click does not reach the row.
  rowButton(t, id, tip, icon, size, color, onClick) {
    return div().id(id).size(18).flex().items_center().justify_center().rounded(4)
      .hover((s) => s.bg(t.raised))
      .tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(svg(icon).size(size).text_color(color));
  }

  saveUi() {
    try {
      localStorage.setItem("ui", JSON.stringify({
        graphMode: this.graphMode,
        collapsed: this.collapsed,
      }));
    } catch {}
  }

  scheduleRefresh(cx, force = false) {
    this.refreshQueuedForce ||= force;
    if (this.refreshQueued) return;
    this.refreshQueued = true;
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      const runForce = this.refreshQueuedForce;
      this.refreshQueued = false;
      this.refreshQueuedForce = false;
      if (runForce) this.refresh(cx);
      else this.refreshIfDue(cx);
    });
  }

  refreshIfDue(cx) {
    if (refreshDue(this)) this.refresh(cx);
  }

  current(context) {
    return this.context === context && key() === context.key;
  }

  refresh(cx, force = false) {
    const { cwd, on } = location(), next = key();
    const visiting = next !== this.context?.key;
    const prevWatch = visiting ? this.context?.watch : null;
    if (visiting) {
      this.context = { key: next, on, dirtyAt: 0 };
      this.root = null;
      this.isBare = false;
      this.branch = null;
      this.upstream = null;
      this.headHash = null;
      this.staged = [];
      this.unstaged = [];
      this.message = "";
      this.input.set_value("");
      this.error = null;
      this.note = null;
      this.openMenu = null;
      this.ctxMenu = null;
      this._ctxPending = null;
      this.pendingDiscard = null;
      this.limited = false;
      this.extra = { graph: [], branches: [], remotes: [], stashes: [] };
      this.graphIndex = new Map();
      this.graphWidth = 1;
      this.graphLimit = GRAPH_PAGE;
      this.graphMore = false;
      this.graphLoadingMore = false;
      this.loading = false;
      this.refreshing = false;
      this.statusSig = "";
    }
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      prevWatch?.pending?.cancel();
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
      let changed = visiting || force;
      try {
        await cx.sleep(0);
        prevWatch?.pending?.cancel();
        if (!this.current(context)) return;
        const started = Date.now();
        const root = await resolveGitRoot(cwd, on, { force });
        if (!this.current(context)) return;
        if (!root) {
          const bareRoot = await resolveGitRepo(cwd, on);
          if (!this.current(context)) return;
          if (!bareRoot) {
            this.root = null; this.isBare = false; this.branch = null; this.upstream = null; this.headHash = null; this.staged = []; this.unstaged = [];
            this.error = "Not a git repository";
            this.statusSig = "";
            changed = true;
            publishChanges(context.key, null, 0);
            return;
          }
          const git = (args) => exec("git", [...GIT_READ, ...args], { cwd: bareRoot, on });
          const [headRes, refRes] = await Promise.all([
            git(["rev-parse", "--verify", "HEAD"]).catch(() => null),
            git(["symbolic-ref", "--short", "-q", "HEAD"]).catch(() => null),
          ]);
          if (!this.current(context)) return;
          const finished = Date.now(), duration = finished - started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          context.watchAt = finished + Math.max(1500, delay);
          context.pollAt = finished + Math.max(30000, delay);
          if (context.dirtyAt <= started) context.dirtyAt = 0;

          const headHash = headRes?.code === 0 ? (headRes.stdout.trim() || null) : null;
          const branch = refRes?.code === 0 ? (refRes.stdout.trim() || null) : null;
          const nextSig = `bare\0${bareRoot}\0${headHash ?? ""}\0${branch ?? ""}`;
          const bareChanged = nextSig !== this.statusSig;
          if (bareChanged || !this.root || !this.isBare) {
            this.statusSig = nextSig;
            this.root = bareRoot;
            this.on = on;
            this.isBare = true;
            this.hasHead = Boolean(headHash);
            this.headHash = headHash;
            this.branch = branch;
            this.upstream = null;
            this.staged = [];
            this.unstaged = [];
            this.limited = false;
            this.error = "Bare repository — open a worktree for changes";
            changed = true;
            publishChanges(context.key, null, 0);
            cx.notify();
          }
          if (bareChanged || force || visiting || !this.extra.graph.length) {
            for (const sec of ["graph", "branches", "remotes", "stashes"]) {
              if (!this.collapsed[sec]) {
                await this.loadSection(sec, context);
                changed = true;
              }
            }
          }
          return;
        }
        this.isBare = false;
        if (force) repoScans.delete(JSON.stringify([on, root]));
        const git = (args) => exec("git", [...GIT_READ, ...args], { cwd: root, on });
        watchRoot(this, root, context, cx);

        const statusRes = await git(["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"]);
        if (!this.current(context)) return;
        const finished = Date.now(), duration = finished - started;
        const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
        context.watchAt = finished + Math.max(1500, delay);
        context.pollAt = finished + Math.max(context.watch ? 30000 : 10000, delay);
        if (context.dirtyAt <= started) context.dirtyAt = 0;
        if (statusRes.code !== 0) throw new Error(statusRes.stderr);

        const nextSig = `${root}\0${statusRes.stdout}`;
        const statusChanged = nextSig !== this.statusSig;
        if (statusChanged || !this.root) {
          this.statusSig = nextSig;
          changed = true;
          const { staged, unstaged, headHash, branch, upstream } = parsePorcelainV2(statusRes.stdout);
          this.root = root;
          this.on = on;
          this.hasHead = Boolean(headHash);
          this.headHash = headHash;
          this.branch = branch;
          this.upstream = upstream;
          this.staged = staged.slice(0, 1000);
          this.unstaged = unstaged.slice(0, 1000);
          this.limited = staged.length > 1000 || unstaged.length > 1000;
          this.error = null;
          publishChanges(context.key, root, staged.length + unstaged.length);
          cx.notify();
        } else if (this.error) {
          this.error = null;
          changed = true;
        }

        if (statusChanged || force || visiting || !this.extra.graph.length) {
          for (const sec of ["graph", "branches", "remotes", "stashes"]) {
            if (!this.collapsed[sec]) {
              await this.loadSection(sec, context);
              changed = true;
            }
          }
        }
      } catch (e) {
        if (this.current(context)) {
          this.error = String(e);
          changed = true;
        }
      } finally {
        const wasRefreshing = this.refreshing;
        if (this.context === context) {
          this.loading = false;
          this.refreshing = false;
        }
        if (changed || wasRefreshing || !this.root) cx.notify();
      }
    });
  }

  async loadSection(section, context) {
    if (!this.root) return;
    const git = (args) => exec("git", [...GIT_READ, ...args], { cwd: this.root, on: this.on });
    if (section === "graph") {
      const revArgs = this.graphMode === "all"
        ? ["--branches", "--tags", "--remotes", ...(this.hasHead ? ["HEAD"] : [])]
        : this.upstream ? ["HEAD", this.upstream] : ["HEAD"];
      const localArgs = this.graphMode === "all"
        ? (this.hasHead ? ["--branches", "HEAD", "--not", "--remotes"] : ["--branches", "--not", "--remotes"])
        : this.upstream ? [`${this.upstream}..HEAD`] : ["HEAD", "--not", "--remotes"];
      const limit = this.graphLimit;
      const [r, localRes] = await Promise.all([
        git(["log", "--date-order", `-n${limit}`, "-z", "--format=%H%x1f%h%x1f%P%x1f%D%x1f%at%x1f%an%x1f%cr%x1f%cs%x1f%s", ...revArgs]),
        this.hasHead || this.graphMode === "all"
          ? git(["rev-list", "--date-order", "-n", "200", ...localArgs]).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (!this.current(context)) return;
      const localSet = new Set(localRes?.code === 0 ? localRes.stdout.split("\n").filter(Boolean) : []);
      const commits = [];
      if (r.code === 0) {
        for (const record of r.stdout.split("\0")) {
          const f = record.replace(/^\n/, "").split("\x1f");
          if (f.length < 9) continue;
          const [fullHash, hash, parentsRaw, refsRaw, timeRaw, author, when, date] = f;
          const subject = f.slice(8).join("\x1f");
          const parents = parentsRaw ? parentsRaw.split(" ").filter(Boolean) : [];
          if (!isOid(fullHash) || !parents.every(isOid)) continue;
          const refs = parseRefs(refsRaw, this.graphMode, this.branch, this.upstream);
          const isLocal = localSet.has(fullHash);
          const isHead = Boolean(this.headHash && fullHash === this.headHash);
          commits.push({
            sha: fullHash,
            fullHash,
            hash,
            parents,
            refs,
            time: Number(timeRaw) || 0,
            author,
            when,
            date,
            subject,
            isLocal,
            isHead,
            isMerge: parents.length > 1,
            isWork: false,
          });
        }
      }
      this.graphMore = commits.length >= limit && limit < GRAPH_MAX;
      const dirtyCount = this.staged.length + this.unstaged.length;
      if (dirtyCount > 0 && this.headHash) {
        commits.unshift({
          sha: WORK_SHA,
          fullHash: WORK_SHA,
          hash: "",
          parents: [this.headHash],
          loose: true,
          refs: [],
          time: 0,
          author: "",
          when: "",
          date: "",
          subject: `Uncommitted changes (${dirtyCount})`,
          isLocal: true,
          isHead: false,
          isMerge: false,
          isWork: true,
        });
      }
      const placed = layoutLanes(commits);
      this.graphWidth = Math.max(1, Math.min(placed.width, GRAPH_MAX_LANES));
      this.extra.graph = commits.map((c, i) => ({ ...c, laneRow: placed.rows[i] }));
      this.graphIndex = new Map(this.extra.graph.map((c) => [c.fullHash, c]));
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
      const r = await git(["stash", "list", "--format=%gd%x1f%gs%x1f%H%x1f%h%x1f%cr%x1f%an"]);
      if (!this.current(context)) return;
      this.extra.stashes = r.code === 0 ? r.stdout.split("\n").filter(Boolean).map((line) => {
        const [ref = "", msg = "", fullHash = "", hash = "", when = "", author = ""] = line.split("\x1f");
        return { ref, msg, fullHash, hash, when, author };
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
    this.graphLimit = GRAPH_PAGE;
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

  loadMoreGraph(cx) {
    if (this.graphLoadingMore || !this.graphMore || !this.root) return;
    this.graphLoadingMore = true;
    this.graphLimit = Math.min(GRAPH_MAX, this.graphLimit + GRAPH_PAGE);
    const context = this.context;
    cx.spawn(async (cx) => {
      try { await this.loadSection("graph", context); }
      catch {}
      finally {
        this.graphLoadingMore = false;
        cx.notify();
      }
    });
    cx.notify();
  }

  openFileTab(f) {
    if (!this.root || !f?.path) return;
    const name = f.path.split("/").pop();
    void openViewerTab(name, {
      kind: "file",
      root: this.root,
      path: f.path,
      on: this.on,
    });
  }

  openDiffTab(f) {
    if (!this.root || !f?.path) return;
    const base = f.path.split("/").pop();
    const name = `${base} (${f.staged ? "Staged" : "Diff"})`;
    void openViewerTab(name, {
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

  openCommitTab(c, color) {
    if (!this.root || !c?.fullHash || c.isWork) return;
    const name = `${c.hash} · ${c.subject.slice(0, 22)}`;
    void openViewerTab(name, {
      kind: "commit",
      root: this.root,
      hash: c.hash,
      fullHash: c.fullHash,
      subject: c.subject,
      author: c.author,
      when: c.when,
      color: color ?? GRAPH_LOCAL_COLOR,
      refs: c.refs,
      on: this.on,
    });
  }

  pull(cx, ...from) {
    const { root: cwd, on, isBare: bare, branch } = this;
    this.runGitAction([() => gitPull({ cwd, on, bare, branch, from })], cx);
  }

  // Each step is git's arguments, or a function that runs it and resolves to exec's result.
  runGitAction(steps, cx) {
    if (!this.root || this.busy || this.context?.key !== key()) return;
    const root = this.root, on = this.on, context = this.context;
    this.busy = true;
    this.note = null;
    cx.spawn(async (cx) => {
      try {
        for (const step of steps) {
          const r = typeof step === "function" ? await step() : await exec("git", step, { cwd: root, on });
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
  askConfirm(req, cx) {
    if (!this.root || this.busy) return;
    this.pendingDiscard = req;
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
    if (req.cmds?.length) {
      this.runGitAction(req.cmds, cx);
      return;
    }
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
      return;
    }
    if (req.kind === "stash-drop" && req.stash?.ref) {
      this.runGitAction([["stash", "drop", req.stash.ref]], cx);
      return;
    }
    if (req.kind === "stash-clear") {
      this.runGitAction([["stash", "clear"]], cx);
    }
  }
  openStashTab(s) {
    if (!this.root || !s?.fullHash) return;
    const label = s.msg ? s.msg.slice(0, 22) : s.ref;
    const name = `${s.ref} · ${label}`;
    void openViewerTab(name, {
      kind: "commit",
      root: this.root,
      hash: s.ref,
      fullHash: s.fullHash,
      subject: s.msg || s.ref,
      author: s.author || "Stash",
      when: s.when || "",
      color: GRAPH_LOCAL_COLOR,
      refs: [],
      on: this.on,
    });
  }
  stashPush(includeUntracked, cx) {
    if (this.staged.length + this.unstaged.length) this.stash(includeUntracked ? ["-u"] : [], [], cx);
  }
  stashStaged(cx) {
    if (this.staged.length) this.stash(["--staged"], [], cx);
  }
  stashFile(f, cx) {
    if (f?.path) this.stash(["-u"], ["--", f.path, ...(f.from && f.from !== f.path ? [f.from] : [])], cx);
  }
  stash(flags, paths, cx) {
    if (!this.root || this.busy) return;
    const msg = this.message.trim();
    if (this.collapsed.stashes) {
      this.collapsed.stashes = false;
      this.closingSections.delete("stashes");
      this.saveUi();
    }
    this.runGitAction([["stash", "push", ...flags, ...(msg ? ["-m", msg] : []), ...paths]], cx);
  }
  applyStash(ref, cx) { if (ref) this.runGitAction([["stash", "apply", ref]], cx); }
  popStash(ref, cx) { if (ref) this.runGitAction([["stash", "pop", ref]], cx); }
  askDropStash(s, cx) {
    if (!s?.ref || this.busy) return;
    this.pendingDiscard = { kind: "stash-drop", stash: s };
    cx.notify();
  }
  askClearStashes(cx) {
    if (!this.extra.stashes.length || this.busy) return;
    this.pendingDiscard = { kind: "stash-clear", count: this.extra.stashes.length };
    cx.notify();
  }
  checkoutBranch(name, cx) { this.runGitAction([["checkout", name]], cx); }
  pushBranch(b, cx) {
    if (!b?.name) return;
    const cmd = b.current && this.upstream ? ["push"] : ["push", "-u", "origin", b.name];
    this.runGitAction([cmd], cx);
  }
  mergeBranch(name, cx) { if (name) this.runGitAction([["merge", name]], cx); }
  askRebaseBranch(name, cx) {
    if (!name) return;
    this.askConfirm({
      title: `Rebase "${this.branch ?? "HEAD"}" onto "${name}"?`,
      detail: `Replays commits from the current branch onto ${name}.`,
      confirmLabel: "Rebase",
      cmds: [["rebase", name]],
    }, cx);
  }
  askDeleteBranch(name, force, cx) {
    if (!name) return;
    this.askConfirm({
      title: `${force ? "Force delete" : "Delete"} branch "${name}"?`,
      detail: force
        ? "Deletes the branch even if it has unmerged commits."
        : "Deletes the local branch (fails if it has unmerged commits).",
      confirmLabel: force ? "Force Delete" : "Delete Branch",
      cmds: [["branch", force ? "-D" : "-d", name]],
    }, cx);
  }
  askRemoveRemote(r, cx) {
    if (!r?.name) return;
    this.askConfirm({
      title: `Remove remote "${r.name}"?`,
      detail: r.url || "Removes this remote configuration from the repository.",
      confirmLabel: "Remove Remote",
      cmds: [["remote", "remove", r.name]],
    }, cx);
  }
  askRevertCommit(c, cx) {
    if (!c?.fullHash) return;
    this.askConfirm({
      title: `Revert commit ${c.hash}?`,
      detail: c.subject || c.fullHash,
      confirmLabel: "Revert",
      cmds: [["revert", "--no-edit", c.fullHash]],
    }, cx);
  }
  askResetCommit(c, mode, cx) {
    if (!c?.fullHash) return;
    const hard = mode === "hard";
    this.askConfirm({
      title: `Reset (${mode}) to ${c.hash}?`,
      detail: hard
        ? `Moves HEAD to ${c.hash} and discards all working tree and staged changes.`
        : `Moves HEAD to ${c.hash} and keeps changes staged.`,
      confirmLabel: hard ? "Reset Hard" : "Reset Soft",
      cmds: [["reset", `--${mode}`, c.fullHash]],
    }, cx);
  }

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
    const row = h_flex()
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
            this.rowButton(t, `open-${rowKey}`, "Open file", "mods/workspace-chrome/file-text.svg", 12, t.muted, (cx) => this.openFileTab(f))
          ))
          .when(!f.staged, (g) => g.child(
            this.rowButton(t, `discard-${rowKey}`, f.fresh ? "Delete untracked file" : "Discard changes", "mods/changes-panel/discard.svg", 12, t.muted, (cx) => this.askDiscardFile(f, cx))
          ))
          .child(
            this.rowButton(t, `act-${rowKey}`, f.staged ? "Unstage changes" : "Stage changes", `mods/workspace-chrome/${f.staged ? "minus" : "plus"}.svg`, 11, t.muted, (cx) => { if (f.staged) this.unstageFile(f.path, cx); else this.stageFile(f.path, cx); })
          )
      ))
      .child(div().w(14).flex_none().text_right().text_size(11).font_semibold().text_color(statusColor(f.status, t)).child(String(f.status ?? "")));

    const menuItems = [
      { label: "Open Changes", icon: "mods/workspace-chrome/git-compare.svg", local: true, onClick: () => this.openDiffTab(f) },
      ...(f.status !== "D" ? [{ label: "Open File", icon: "mods/workspace-chrome/file-text.svg", local: true, onClick: () => this.openFileTab(f) }] : []),
      { sep: true },
      f.staged
        ? { label: "Unstage Changes", icon: "mods/workspace-chrome/minus.svg", onClick: (cx) => this.unstageFile(f.path, cx) }
        : { label: "Stage Changes", icon: "mods/workspace-chrome/plus.svg", onClick: (cx) => this.stageFile(f.path, cx) },
      { label: "Stash Changes", icon: "mods/workspace-chrome/archive.svg", onClick: (cx) => this.stashFile(f, cx) },
      ...(!f.staged ? [{
        label: f.fresh ? "Delete Untracked File" : "Discard Changes",
        icon: "mods/changes-panel/discard.svg",
        danger: true,
        onClick: (cx) => this.askDiscardFile(f, cx),
      }] : []),
      { sep: true },
      { label: "Copy Relative Path", icon: "assets/octicons/copy.svg", local: true, onClick: (cx) => cx.write_to_clipboard(f.path) },
      { label: "Copy Full Path", icon: "assets/octicons/copy.svg", local: true, onClick: (cx) => cx.write_to_clipboard(`${this.root}/${f.path}`) },
    ];
    return this.renderContextMenu(`file-${rowKey}`, row, menuItems, t);
  }

  renderGroupHeader(id, label, count, actions, t, menuItems = null) {
    const collapsed = this.collapsed[id];
    const headerKey = `hdr:${id}`;
    const isHovered = this.hovered === headerKey;
    const row = h_flex()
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
          this.rowButton(t, `hdr-act-${id}-${a.id}`, a.tip, a.icon, a.size ?? 11, t.foreground, (cx) => a.onClick(cx))
        ))
      ))
      .child(div().px(6).h(17).flex().items_center().justify_center().rounded(9).bg(t.raised).text_size(10.5).font_semibold().text_color(t.foreground).child(String(count)));
    return menuItems ? this.renderContextMenu(`grp-${id}`, row, menuItems, t) : row;
  }

  graphColor(t, n) {
    const palette = [t.ansi4, t.ansi5, t.ansi2, t.ansi3, t.ansi6, t.ansi1, t.ansi12, t.ansi13].filter(Boolean);
    return palette[n % palette.length] ?? t.accent;
  }

  graphPath(x1, y1, x2, y2, loose) {
    const id = `${x1},${y1},${x2},${y2},${loose}`;
    let p = this.paths.get(id);
    if (!p) {
      const b = PathBuilder.stroke(1.5).move_to(x1, y1);
      if (x1 === x2) b.line_to(x2, y2);
      // Into a commit from above: leave straight down, arrive level.
      // Out of a commit to below: leave level, arrive straight down.
      else if (y1 === 0) b.cubic_bezier_to(x2, y2, x1, y2 * 0.7, x1, y2);
      else b.cubic_bezier_to(x2, y2, x2, y1, x2, y1 + (y2 - y1) * 0.3);
      if (loose) b.dash_array([2, 2]);
      p = b.build();
      if (this.paths.size > 4000) this.paths.clear();
      this.paths.set(id, p);
    }
    return p;
  }

  renderGraphCell(c, t) {
    const row = c.laneRow;
    const x = (lane) => GRAPH_PAD_L + Math.min(lane, GRAPH_MAX_LANES - 1) * GRAPH_LANE_W;
    const ys = [0, GRAPH_ROW_H / 2, GRAPH_ROW_H];
    const color = this.graphColor(t, row.color);
    const cx = x(row.lane);
    const width = GRAPH_PAD_L * 2 + (this.graphWidth - 1) * GRAPH_LANE_W;
    const el = div().relative().w(width).h(GRAPH_ROW_H).flex_none();
    for (const [a, ay, b, by, colIdx, loose] of row.lines) {
      el.child(
        window.paint_path(
          this.graphPath(x(a), ys[ay], x(b), ys[by], loose ? 1 : 0),
          this.graphColor(t, colIdx),
        ).absolute().top(0).left(0).size_full(),
      );
    }
    if (c.isHead) {
      el.child(div().absolute().left(cx - 5).top(GRAPH_ROW_H / 2 - 5).w(10).h(10).rounded(5).bg(t.background).border(2).border_color(color));
    } else if (c.isWork || c.isMerge) {
      el.child(div().absolute().left(cx - 4).top(GRAPH_ROW_H / 2 - 4).w(8).h(8).rounded(4).bg(t.background).border(1.5).border_color(color));
    } else {
      el.child(div().absolute().left(cx - 3.5).top(GRAPH_ROW_H / 2 - 3.5).w(7).h(7).rounded(3.5).bg(color));
    }
    return el;
  }

  renderAuthorAvatar(name, t) {
    const palette = [t.ansi4, t.ansi2, t.ansi5, t.ansi3, t.ansi6, t.ansi1, t.ansi12, t.ansi10, t.ansi13, t.ansi11, t.ansi14, t.ansi9].filter(Boolean);
    const color = palette[Math.abs(hashStr(name)) % palette.length] ?? t.muted;
    return div().flex_none().w(GRAPH_AVATAR).h(GRAPH_AVATAR).rounded(GRAPH_AVATAR / 2)
      .bg(color + "30").flex().items_center().justify_center()
      .text_size(8.5).font_semibold().text_color(color)
      .child(authorInitials(name));
  }

  renderRefPill(r, id, t, color) {
    const el = h_flex().id(id).flex_shrink(1).min_w(24).max_w(104).h(17).px(5).gap(3).items_center().rounded(4).text_size(10.5);
    if (r.kind === "tag") el.border_1().border_color(t.border).text_color(t.muted);
    else if (r.current) el.bg(color).text_color(t.background).font_semibold();
    else if (r.kind === "head" || r.kind === "branch") el.border_1().border_color(color).text_color(t.foreground);
    else el.border_1().border_color(t.border).text_color(t.muted);
    el.child(div().min_w(0).truncate().child(String(r.label ?? "")));
    if (r.synced) el.child(div().size(4).rounded(2).flex_none().bg(r.current ? t.background : color).opacity(0.8));
    return el;
  }

  nearGraphEnd() {
    if (!this.graphMore || this.graphLoadingMore) return false;
    const off = this.graphScroll?.offset?.();
    const vp = this.graphScroll?.viewport_size?.();
    const cs = this.graphScroll?.content_size?.();
    if (!off || !vp || !cs || !cs.height) return false;
    return off.y + vp.height >= cs.height - GRAPH_ROW_H * 6;
  }

  renderGraphRow(c, t, wide) {
    const row = h_flex().w(wide > 0 ? wide : "auto").max_w_full().min_w(0).overflow_hidden().h(GRAPH_ROW_H).flex_none()
      .pr(12).gap(6).items_center().cursor_pointer().hover((s) => s.bg(t.hover));
    const color = this.graphColor(t, c.laneRow.color);
    if (c.isWork) {
      const dirtyCount = this.staged.length + this.unstaged.length;
      return row
        .tooltip(`Uncommitted changes (${dirtyCount}) · Click to view diff`)
        .child(this.renderGraphCell(c, t))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(`Uncommitted changes (${dirtyCount})`));
    }

    const refTip = c.refs.length ? `\nRefs: ${c.refs.map((r) => r.label).join(", ")}` : "";
    const tip = `${c.author} · ${c.when}${c.isLocal ? " · Local" : ""}\n${c.subject}${refTip}\n${c.hash}${c.date ? ` · ${c.date}` : ""}\nClick to open · Right-click for actions`;

    return row
      .tooltip(tip)
      .child(this.renderGraphCell(c, t))
      .when(c.refs.length > 0, (el) => el.child(
        h_flex().flex_shrink(1).min_w(0).max_w("45%").gap(4).items_center().overflow_hidden()
          .children(c.refs.slice(0, 2).map((r, i) => this.renderRefPill(r, `ref-${c.hash}-${i}`, t, color)))
          .when(c.refs.length > 2, (e) => e.child(div().flex_none().text_size(10.5).text_color(t.dim).child(`+${c.refs.length - 2}`)))
      ))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(c.isMerge ? t.muted : t.foreground).child(String(c.subject ?? "")))
      .child(this.renderAuthorAvatar(c.author, t))
      .child(div().flex_none().min_w(GRAPH_AGO_W).flex().justify_end().text_size(10.5).text_color(t.dim).child(compactAgo(c.time)));
  }

  commitMenuItems(c, t) {
    const color = this.graphColor(t, c.laneRow.color);
    return [
      { label: "View Commit", icon: "mods/workspace-chrome/git-compare.svg", local: true, onClick: () => this.openCommitTab(c, color) },
      { label: "Copy Commit Hash", icon: "assets/octicons/copy.svg", local: true, onClick: (cx) => cx.write_to_clipboard(c.fullHash) },
      { label: "Copy Short Hash", icon: "assets/octicons/copy.svg", local: true, onClick: (cx) => cx.write_to_clipboard(c.hash) },
      { label: "Copy Commit Message", icon: "mods/workspace-chrome/file-text.svg", local: true, onClick: (cx) => cx.write_to_clipboard(c.subject) },
      { sep: true },
      { label: "Checkout Commit", icon: "mods/workspace-chrome/git-branch.svg", disabled: this.isBare || c.isHead, onClick: (cx) => this.runGitAction([["checkout", c.fullHash]], cx) },
      { label: "Cherry-Pick Commit", icon: "mods/workspace-chrome/plus.svg", disabled: this.isBare || c.isHead, onClick: (cx) => this.runGitAction([["cherry-pick", c.fullHash]], cx) },
      { label: "Revert Commit", icon: "mods/changes-panel/discard.svg", disabled: this.isBare, onClick: (cx) => this.askRevertCommit(c, cx) },
      { sep: true },
      { label: "Reset Soft to Commit", icon: "mods/workspace-chrome/clock.svg", disabled: this.isBare || c.isHead, onClick: (cx) => this.askResetCommit(c, "soft", cx) },
      { label: "Reset Hard to Commit", icon: "mods/changes-panel/discard.svg", danger: true, disabled: this.isBare || c.isHead, onClick: (cx) => this.askResetCommit(c, "hard", cx) },
    ];
  }

  branchMenuItems(b) {
    return [
      { label: "Checkout Branch", icon: "mods/workspace-chrome/check.svg", disabled: this.isBare || b.current, onClick: (cx) => this.checkoutBranch(b.name, cx) },
      { label: "Merge into Current", icon: "mods/workspace-chrome/git-branch.svg", disabled: this.isBare || b.current, onClick: (cx) => this.mergeBranch(b.name, cx) },
      { label: "Rebase Current onto Branch", icon: "mods/workspace-chrome/layers.svg", disabled: this.isBare || b.current, onClick: (cx) => this.askRebaseBranch(b.name, cx) },
      { sep: true },
      { label: "Push Branch", icon: "mods/workspace-chrome/git-compare.svg", onClick: (cx) => this.pushBranch(b, cx) },
      { label: "Copy Branch Name", icon: "assets/octicons/copy.svg", local: true, onClick: (cx) => cx.write_to_clipboard(b.name) },
      { sep: true },
      { label: "Delete Branch", icon: "mods/changes-panel/discard.svg", danger: true, disabled: b.current, onClick: (cx) => this.askDeleteBranch(b.name, false, cx) },
      { label: "Force Delete Branch", icon: "mods/changes-panel/discard.svg", danger: true, disabled: b.current, onClick: (cx) => this.askDeleteBranch(b.name, true, cx) },
    ];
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

    const graphHeaderRow = h_flex().id("acc-graph").h(28).flex_none().px(10).gap(6).items_center().cursor_pointer().hover((s) => s.bg(t.hover))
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
          .child(actionBtn("graph-pull", "⇣", "Pull (fast-forward only)", (cx) => this.pull(cx)))
          .child(actionBtn("graph-push", "↑", "Push to remote", (cx) => this.runGitAction([["push"]], cx)))
          .child(actionBtn("graph-refresh", "↻", "Refresh source control", (cx) => this.refresh(cx, true)))
      ));

    const graphHeaderMenu = [
      { label: "Fetch", icon: "mods/workspace-chrome/git-branch.svg", onClick: (cx) => this.runGitAction([["fetch"]], cx) },
      { label: "Pull (Fast-Forward)", icon: "mods/workspace-chrome/archive.svg", onClick: (cx) => this.pull(cx) },
      { label: "Push", icon: "mods/workspace-chrome/check.svg", onClick: (cx) => this.runGitAction([["push"]], cx) },
      { sep: true },
      { label: this.graphMode === "auto" ? "Show All Branches" : "Show Auto (HEAD & Upstream)", icon: "mods/workspace-chrome/layers.svg", local: true, onClick: (cx) => this.toggleGraphMode(cx) },
      { label: "Refresh", icon: "mods/changes-panel/refresh.svg", local: true, onClick: (cx) => this.refresh(cx, true) },
    ];

    const rows = this.extra.graph;
    const count = rows.length;
    const wide = this.graphScroll?.viewport_size?.().width || this.panelWidth;
    const listH = Math.max(40, targetH - (this.graphMore ? 26 : 0));

    return v_flex()
      .flex_none()
      .border_t(1).border_color(t.border)
      .child(this.renderContextMenu("hdr-graph", graphHeaderRow, graphHeaderMenu, t))
      .child(
        div().id("acc-wrap-graph").w_full().flex_none().overflow_hidden()
          .h(collapsed ? 0 : targetH)
          .opacity(collapsed ? 0 : 1)
          .transition("height", ANIM_H)
          .transition("opacity", ANIM_O)
          .when(showBody, (el) => el.child(
            v_flex().id("acc-body-graph").w_full().h(targetH)
              .child(
                count > 0
                  ? div().relative().w_full().h(listH)
                      .on_scroll_wheel((_e, cx) => { if (this.nearGraphEnd()) this.loadMoreGraph(cx); })
                      .child(
                        v_virtual_list("changes-graph", count, GRAPH_ROW_H, (i) => rows[i].fullHash, (range) => {
                          const out = [];
                          for (let i = range.start; i < Math.min(count, range.end); i++) {
                            out.push(this.renderGraphRow(rows[i], t, wide));
                          }
                          return out;
                        })
                          .track_scroll(this.graphScroll)
                          .size_full()
                          .on_item_click((sha, cx) => {
                            const c = this.graphIndex.get(sha);
                            if (!c) return;
                            if (c.isWork) {
                              if (this.collapsed.staged && this.staged.length > 0) this.collapsed.staged = false;
                              if (this.collapsed.changes && this.unstaged.length > 0) this.collapsed.changes = false;
                              const first = this.staged[0] ?? this.unstaged[0];
                              if (first) this.openDiffTab(first);
                              cx.notify();
                            } else {
                              this.openCommitTab(c, this.graphColor(t, c.laneRow.color));
                            }
                          })
                          .on_item_secondary_click((sha) => {
                            const c = this.graphIndex.get(sha);
                            if (c && !c.isWork) this._ctxPending = { kind: "commit", key: sha };
                          })
                      )
                      .child(Scrollbar.vertical("changes-graph").viewport_from_layout().absolute().inset_0())
                  : div().px(10).py(6).text_size(11.5).text_color(t.dim).child("No commits")
              )
              .when(this.graphMore, (list) => list.child(
                h_flex().id("graph-load-more").flex_none().h(26).px(10).items_center().border_t(1).border_color(t.border)
                  .text_size(11).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_e, cx) => this.loadMoreGraph(cx))
                  .child(this.graphLoadingMore ? "Loading more commits…" : `${rows.filter((c) => !c.isWork).length} commits shown · Load more`)
              ))
          ))
      );
  }

  buildMenuBox(id, menuItems, t, onDone) {
    return v_flex()
      .w(204)
      .p(4)
      .gap(1)
      .rounded(8)
      .bg(t.popover ?? t.raised)
      .border_1()
      .border_color(t.border)
      .shadow_lg()
      .text_size(12)
      .children(menuItems.map((item, i) => {
        if (item.sep) return div().mx(6).my(3).h(1).bg(t.border);
        const disabled = Boolean(item.disabled || (!item.local && this.busy));
        const color = disabled ? t.dim : item.danger ? t.ansi1 : t.foreground;
        const iconColor = disabled ? t.dim : item.danger ? t.ansi1 : t.muted;
        return h_flex()
          .id(`${id}-mi-${i}`)
          .h(28)
          .px(8)
          .gap(8)
          .rounded(6)
          .items_center()
          .text_color(color)
          .when(disabled, (el) => el.opacity(0.45))
          .when(!disabled, (el) => el
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              cx.stop_propagation();
              onDone();
              item.onClick(cx);
              cx.notify();
            }))
          .when(Boolean(item.icon), (el) => el.child(svg(item.icon).size(13).flex_none().text_color(iconColor)))
          .child(div().flex_1().truncate().child(item.label));
      }));
  }

  renderContextMenu(id, trigger, menuItems, t) {
    const isOpen = this.openMenu === id;
    const menu = isOpen ? this.buildMenuBox(id, menuItems, t, () => { this.openMenu = null; }) : div();

    return Popover.new(`pop-${id}`)
      .mouse_button("right")
      .anchor("right_center")
      .open(isOpen)
      .on_open_change((open, cx) => {
        const next = open ? id : (this.openMenu === id ? null : this.openMenu);
        if (next !== this.openMenu) {
          this.openMenu = next;
          if (next) this.ctxMenu = null;
          cx.notify();
        }
      })
      .trigger(trigger)
      .content(menu);
  }

  renderFloatingCtxMenu(t) {
    if (!this.ctxMenu) return null;
    const { kind, key: itemKey, x, y } = this.ctxMenu;
    let items = null;
    if (kind === "commit") {
      const c = this.graphIndex.get(itemKey);
      if (c && !c.isWork) items = this.commitMenuItems(c, t);
    } else if (kind === "branch") {
      const b = this.extra.branches.find((br) => br.name === itemKey);
      if (b) items = this.branchMenuItems(b);
    }
    if (!items) return null;
    const estH = items.reduce((h, it) => h + (it.sep ? 7 : 29), 12);
    const left = Math.max(8, Math.min(x, Math.max(8, this.panelWidth - 214)));
    const top = Math.max(8, Math.min(y, Math.max(8, this.panelHeight - estH - 8)));
    return div()
      .id("ctx-backdrop")
      .absolute()
      .inset_0()
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.ctxMenu = null; cx.notify(); })
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.ctxMenu = null; cx.notify(); })
      .child(
        div()
          .absolute()
          .left(left)
          .top(top)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_mouse_down("right", (_e, cx) => cx.stop_propagation())
          .child(this.buildMenuBox(`ctx-${kind}`, items, t, () => { this.ctxMenu = null; }))
      );
  }

  renderBottomSection(id, title, renderBody, bodyH, t, headerMenu = null, rawBody = false) {
    const collapsed = this.collapsed[id];
    const showBody = !collapsed || this.closingSections.has(id);
    const headerRow = h_flex().id(`acc-${id}`).h(28).flex_none().px(10).gap(6).items_center().cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.toggleSection(id, cx))
      .child(svg(`mods/workspace-chrome/chevron-${collapsed ? "right" : "down"}.svg`).size(12).flex_none().text_color(t.dim))
      .child(div().flex_1().text_size(12).font_medium().text_color(t.foreground).child(title));
    return v_flex().flex_none().border_t(1).border_color(t.border)
      .child(headerMenu ? this.renderContextMenu(`hdr-${id}`, headerRow, headerMenu, t) : headerRow)
      .child(
        div().id(`acc-wrap-${id}`).w_full().flex_none().overflow_hidden()
          .h(collapsed ? 0 : bodyH)
          .opacity(collapsed ? 0 : 1)
          .transition("height", ANIM_H)
          .transition("opacity", ANIM_O)
          .when(showBody, (el) => el.child(
            rawBody
              ? renderBody()
              : v_flex().id(`acc-body-${id}`).w_full().h(bodyH).overflow_y_scrollbar().px(10).pb(6).gap(2).children(renderBody())
          ))
      );
  }

  render(cx) {
    if (key() !== this.context?.key) this.scheduleRefresh(cx, true);
    else if (refreshDue(this)) this.scheduleRefresh(cx, false);
    const t = theme(), light = isLightTheme(t);
    const bare = props()?.bare === true;

    const total = this.staged.length + this.unstaged.length;
    const enabled = Boolean(!this.isBare && this.message.trim() && this.root && total > 0 && !this.busy && !this.loading);

    const stagedH = this.staged.length ? this.staged.length * 25 + (this.staged.length - 1) * 2 : 0;
    const changesH = this.unstaged.length ? this.unstaged.length * 25 + (this.unstaged.length - 1) * 2 : 0;
    const branchesH = Math.min(160, Math.max(26, this.extra.branches.length * 24 + Math.max(0, this.extra.branches.length - 1) * 2 + 8));
    const remotesH = Math.min(160, Math.max(26, this.extra.remotes.length * 24 + Math.max(0, this.extra.remotes.length - 1) * 2 + 8));
    const stashesH = Math.min(160, Math.max(26, this.extra.stashes.length * 24 + Math.max(0, this.extra.stashes.length - 1) * 2 + 8));

    const otherBottomH = 29 * 3
      + (this.collapsed.branches ? 0 : branchesH)
      + (this.collapsed.remotes ? 0 : remotesH)
      + (this.collapsed.stashes ? 0 : stashesH);
    const topChromeH = (bare ? 32 : 42) + (this.isBare ? 12 : 84) + (this.note ? 20 : 0) + (this.pendingDiscard ? 90 : 0);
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

    const branchHeaderMenu = [
      { label: "Fetch & Prune", icon: "mods/workspace-chrome/git-branch.svg", onClick: (cx) => this.runGitAction([["fetch", "--prune"]], cx) },
      { label: "Pull (Fast-Forward)", icon: "mods/workspace-chrome/archive.svg", onClick: (cx) => this.pull(cx) },
      { sep: true },
      { label: "Refresh", icon: "mods/changes-panel/refresh.svg", local: true, onClick: (cx) => this.refresh(cx, true) },
    ];

    const renderBranchBody = () => {
      const branches = this.extra.branches;
      if (!branches.length) return div().px(10).py(4).text_size(11.5).text_color(t.dim).child("No branches");
      const bWide = this.branchScroll?.viewport_size?.().width || this.panelWidth;
      return div().relative().w_full().h(branchesH)
        .child(
          v_virtual_list("changes-branches", branches.length, 24, (i) => branches[i].name, (range) => {
            const out = [];
            for (let i = range.start; i < Math.min(branches.length, range.end); i++) {
              const b = branches[i];
              out.push(
                h_flex().w(bWide > 0 ? bWide : "auto").max_w_full().min_w(0).h(24).px(12).gap(6).items_center().cursor_pointer().hover((s) => s.bg(t.hover))
                  .tooltip(b.current ? `Current branch: ${b.name}\nRight-click for actions` : `Checkout ${b.name}\nRight-click for actions`)
                  .child(svg("mods/workspace-chrome/git-branch.svg").size(12).flex_none().text_color(b.current ? t.accent : t.dim))
                  .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(b.current ? t.foreground : t.muted).when(b.current, (el) => el.font_semibold()).child(String(b.name ?? "")))
                  .when(b.current, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(12).flex_none().text_color(t.accent)))
              );
            }
            return out;
          })
            .track_scroll(this.branchScroll)
            .size_full()
            .on_item_click((name, cx) => {
              const b = this.extra.branches.find((br) => br.name === name);
              if (b && !b.current && !this.isBare) this.checkoutBranch(b.name, cx);
            })
            .on_item_secondary_click((name) => {
              this._ctxPending = { kind: "branch", key: name };
            })
        )
        .child(Scrollbar.vertical("changes-branches").viewport_from_layout().absolute().inset_0());
    };

    const remoteHeaderMenu = [
      { label: "Fetch All & Prune", icon: "mods/workspace-chrome/git-branch.svg", onClick: (cx) => this.runGitAction([["fetch", "--all", "--prune"]], cx) },
      { sep: true },
      { label: "Refresh", icon: "mods/changes-panel/refresh.svg", local: true, onClick: (cx) => this.refresh(cx, true) },
    ];

    const renderRemoteBody = () => this.extra.remotes.length
      ? this.extra.remotes.map((r) => {
          const row = h_flex().id(`remote-${r.name}`).h(24).px(6).gap(6).items_center().rounded(5).text_size(11.5).cursor_pointer().hover((s) => s.bg(t.hover))
            .tooltip(`${r.name}: ${r.url}\nRight-click for actions`)
            .child(div().flex_none().font_medium().text_color(t.foreground).child(String(r.name ?? "")))
            .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(String(r.url ?? "")));
          return this.renderContextMenu(`remote-${r.name}`, row, [
            { label: "Fetch from Remote", icon: "mods/workspace-chrome/git-branch.svg", onClick: (cx) => this.runGitAction([["fetch", r.name]], cx) },
            { label: "Fetch & Prune", icon: "mods/workspace-chrome/layers.svg", onClick: (cx) => this.runGitAction([["fetch", "--prune", r.name]], cx) },
            { label: "Pull Current Branch", icon: "mods/workspace-chrome/archive.svg", disabled: !this.branch, onClick: (cx) => this.pull(cx, r.name, this.branch) },
            { label: "Push Current Branch", icon: "mods/workspace-chrome/check.svg", disabled: !this.branch, onClick: (cx) => this.runGitAction([["push", r.name, this.branch]], cx) },
            { sep: true },
            { label: "Copy Remote URL", icon: "assets/octicons/copy.svg", local: true, onClick: (cx) => cx.write_to_clipboard(r.url) },
            { label: "Copy Remote Name", icon: "assets/octicons/copy.svg", local: true, onClick: (cx) => cx.write_to_clipboard(r.name) },
            { sep: true },
            { label: "Remove Remote", icon: "mods/changes-panel/discard.svg", danger: true, onClick: (cx) => this.askRemoveRemote(r, cx) },
          ], t);
        })
      : [div().py(4).text_size(11.5).text_color(t.dim).child("No remotes")];

    const stashHeaderMenu = [
      { label: "Stash Changes", icon: "mods/workspace-chrome/archive.svg", disabled: this.isBare || total === 0, onClick: (cx) => this.stashPush(false, cx) },
      { label: "Stash Including Untracked", icon: "mods/workspace-chrome/plus.svg", disabled: this.isBare || total === 0, onClick: (cx) => this.stashPush(true, cx) },
      ...(this.extra.stashes.length > 0 ? [
        { sep: true },
        { label: "Clear All Stashes", icon: "mods/changes-panel/discard.svg", danger: true, onClick: (cx) => this.askClearStashes(cx) },
      ] : []),
    ];

    const renderStashBody = () => this.extra.stashes.length
      ? this.extra.stashes.map((s) => {
          const row = h_flex()
            .id(`stash-${s.ref}`)
            .h(24)
            .px(6)
            .gap(6)
            .items_center()
            .rounded(5)
            .text_size(11.5)
            .cursor_pointer()
            .hover((st) => st.bg(t.hover))
            .tooltip(`${s.ref}: ${s.msg}\nClick to view · Right-click for actions`)
            .on_click(() => this.openStashTab(s))
            .child(div().flex_none().text_color(t.dim).child(String(s.ref ?? "")))
            .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(String(s.msg ?? "")));
          return this.renderContextMenu(`stash-${s.ref}`, row, [
            { label: "Apply Stash", icon: "mods/workspace-chrome/check.svg", disabled: this.isBare, onClick: (cx) => this.applyStash(s.ref, cx) },
            { label: "Pop Stash", icon: "mods/workspace-chrome/archive.svg", disabled: this.isBare, onClick: (cx) => this.popStash(s.ref, cx) },
            { label: "View Changes", icon: "mods/workspace-chrome/git-compare.svg", local: true, disabled: !s.fullHash, onClick: () => this.openStashTab(s) },
            { label: "Copy Stash Ref", icon: "assets/octicons/copy.svg", local: true, onClick: (cx) => cx.write_to_clipboard(s.ref) },
            { sep: true },
            { label: "Drop Stash", icon: "mods/changes-panel/discard.svg", danger: true, onClick: (cx) => this.askDropStash(s, cx) },
          ], t);
        })
      : [div().py(4).text_size(11.5).text_color(t.dim).child("No stashes")];

    const commitTip = this.staged.length > 0
      ? `Commit ${this.staged.length} staged file(s) on "${this.branch ?? "HEAD"}" (Ctrl+Enter)`
      : `Stage all ${this.unstaged.length} file(s) and commit on "${this.branch ?? "HEAD"}" (Ctrl+Enter)`;

    const floatingCtx = this.renderFloatingCtxMenu(t);

    return v_flex().id("changes").relative().size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, (el) => el.bg(t.chrome))
      .track_focus(this.handle)
      .on_mouse_down("right", (ev, cx) => {
        if (!this._ctxPending) return;
        const z = Number(settings()?.zoom) || 1;
        const pos = ev?.local_position ?? { x: 20, y: 20 };
        this.ctxMenu = { ...this._ctxPending, x: pos.x / z, y: pos.y / z };
        this._ctxPending = null;
        this.openMenu = null;
        cx.notify();
      })
      .on_size_change(({ width, height }, cx) => {
        const z = settings().zoom || 1;
        const nextH = Math.round(height / z);
        const nextW = Math.round(width / z);
        if ((nextH > 0 && Math.abs(nextH - this.panelHeight) > 4) || (nextW > 0 && Math.abs(nextW - this.panelWidth) > 4)) {
          if (nextH > 0) this.panelHeight = nextH;
          if (nextW > 0) this.panelWidth = nextW;
          cx.notify();
        }
      })
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.ctxMenu) { this.ctxMenu = null; cx.stop_propagation(); cx.notify(); }
        else if (e.key === "escape" && this.pendingDiscard) { this.cancelDiscard(cx); cx.stop_propagation(); }
        else if (e.key === "escape" && this.typing) { this.typing = false; this.handle.focus(); cx.stop_propagation(); cx.notify(); }
        else if (e.key === "enter" && this.typing && (e.modifiers?.control || e.modifiers?.platform)) { this.commit(cx); cx.stop_propagation(); }
      })
      // Panel header
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(14).gap(8).items_center()
        .when(bare, (el) => el.text_size(12.5))
        .when(!bare, (el) => el.border_b(1).border_color(t.border))
        .child((bare ? div().font_medium() : div().font_semibold()).child("Source Control"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(bare ? 12 : 11.5).text_color(t.dim).tooltip(this.root ?? "").child(String(this.isBare ? (this.branch ? `${this.branch} (bare)` : "bare") : (this.branch ?? this.root?.split(/[\\/]/).pop() ?? ""))))
        .child(div().id("changes-refresh").size(24).flex().items_center().justify_center().rounded(5).flex_none()
          .tooltip("Refresh source control")
          .when(!this.refreshing && !this.busy, (el) => el.cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => this.refresh(cx, true)))
          .when(Boolean(this.refreshing || this.busy), (el) => el.text_color(t.dim).opacity(0.45))
          .child(svg("mods/changes-panel/refresh.svg").size(14))))
      // Top commit input + full-width Commit button (hidden on bare repos; notes/confirmations stay visible)
      .child(v_flex().flex_none().px(10).pt(4).pb(this.isBare && !this.note && !this.pendingDiscard ? 0 : 8).gap(8)
        .when(!this.isBare, (box) => box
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
            .child(this.busy ? "Committing…" : "Commit")))
        .when(Boolean(this.note), (el) => el.child(div().text_size(11).text_color(t.ansi1).child(String(this.note ?? ""))))
        .when(Boolean(this.pendingDiscard), (el) => {
          const req = this.pendingDiscard;
          const untrackedCount = this.unstaged.filter((f) => f.fresh).length;
          const title = req.title ?? (req.kind === "file"
            ? (req.file.fresh
                ? `Delete untracked "${req.file.path.split("/").pop()}"?`
                : `Discard changes in "${req.file.path.split("/").pop()}"?`)
            : req.kind === "stash-drop"
              ? `Drop ${req.stash.ref}?`
              : req.kind === "stash-clear"
                ? `Clear all ${req.count} stash${req.count === 1 ? "" : "es"}?`
                : `Discard all ${this.unstaged.length} unstaged change${this.unstaged.length === 1 ? "" : "s"}?`);
          const detail = req.detail ?? (req.kind === "file"
            ? req.file.path
            : req.kind === "stash-drop"
              ? (req.stash.msg || "Permanently deletes this stash entry.")
              : req.kind === "stash-clear"
                ? "Permanently deletes every stash in this repository."
                : untrackedCount > 0
                  ? `Reverts tracked files and deletes ${untrackedCount} untracked file${untrackedCount === 1 ? "" : "s"}. Staged changes are kept.`
                  : "Reverts all unstaged changes. Staged changes are kept.");
          const confirmLabel = req.confirmLabel ?? (req.kind === "all"
            ? "Discard All"
            : req.kind === "stash-drop"
              ? "Drop Stash"
              : req.kind === "stash-clear"
                ? "Clear All"
                : req.file.fresh
                  ? "Delete"
                  : "Discard");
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
                .child(confirmLabel)));
        }))
      // Scrollable Staged Changes & Changes sections (smoothly yields height as Graph expands/collapses)
      .child(
        div().flex_1().min_h(0).overflow_hidden().child(
          v_flex().id("changes-list").size_full().overflow_y_scrollbar().px(4).pb(8).gap(2)
            .when(this.staged.length > 0, (g) => g
              .child(this.renderGroupHeader("staged", "Staged Changes", this.staged.length, [
                { id: "unstage-all", icon: "mods/workspace-chrome/minus.svg", tip: "Unstage all changes", onClick: (cx) => this.unstageAll(cx) },
              ], t, [
                { label: "Unstage All Changes", icon: "mods/workspace-chrome/minus.svg", onClick: (cx) => this.unstageAll(cx) },
                { label: "Stash Staged Changes", icon: "mods/workspace-chrome/archive.svg", onClick: (cx) => this.stashStaged(cx) },
              ]))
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
                { id: "discard-all", icon: "mods/changes-panel/discard.svg", size: 12, tip: "Discard all changes", onClick: (cx) => this.askDiscardAll(cx) },
                { id: "stage-all", icon: "mods/workspace-chrome/plus.svg", tip: "Stage all changes", onClick: (cx) => this.stageAll(cx) },
              ], t, [
                { label: "Stage All Changes", icon: "mods/workspace-chrome/plus.svg", onClick: (cx) => this.stageAll(cx) },
                { label: "Stash Changes", icon: "mods/workspace-chrome/archive.svg", onClick: (cx) => this.stashPush(false, cx) },
                { label: "Stash Including Untracked", icon: "mods/workspace-chrome/plus.svg", onClick: (cx) => this.stashPush(true, cx) },
                { sep: true },
                { label: "Discard All Changes", icon: "mods/changes-panel/discard.svg", danger: true, onClick: (cx) => this.askDiscardAll(cx) },
              ]))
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
              .child(this.error || (this.root ? "No uncommitted changes" : this.loading ? "Loading changes…" : "No folder"))))
            .when(this.limited, (g) => g.child(div().px(10).py(4).text_size(11).text_color(t.dim).child("Showing the first 1,000 changed files per group")))
        )
      )
      // Bottom collapsible sections matching VS Code Source Control
      .when(Boolean(this.root), (el) => el
        .child(this.renderGraphSection(t, graphTargetH))
        .child(this.renderBottomSection("branches", "Branches", renderBranchBody, branchesH, t, branchHeaderMenu, true))
        .child(this.renderBottomSection("remotes", "Remotes", renderRemoteBody, remotesH, t, remoteHeaderMenu))
        .child(this.renderBottomSection("stashes", "Stashes", renderStashBody, stashesH, t, stashHeaderMenu)))
      .when(Boolean(floatingCtx), (el) => el.child(floatingCtx));
  }
}
