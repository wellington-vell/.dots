// What several mods ask about the workspace: where the user is, what a shortcut is called,
// and whether the sidebar is down to its rail.
import { spaces, panes, terminals, focused, layout, keys, window, home, shared, setShared, run, exec, watchFolder } from "herdr";

// The last directory seen in each space, for when nothing in it is focused.
export const spaceCwd = globalThis[Symbol.for("herdr.spaceCwd.v1")] ??= new Map();

// The directory and machine the user is working in.
export function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  const liveCwd = pane?.cwd || f?.cwd;
  if (space?.id && liveCwd) spaceCwd.set(space.id, liveCwd);
  const cwd = liveCwd || (space?.id ? spaceCwd.get(space.id) : null) || space?.folder;
  return { cwd, on, space: space?.id };
}

const KEY_LABEL = { escape: "Esc", enter: "Enter", space: "Space", tab: "Tab", backspace: "Backspace", up: "↑", down: "↓", left: "←", right: "→" };
function formatKey(spec, mac) {
  if (!spec) return "";
  const mod = { cmd: mac ? "⌘" : "Ctrl+", ctrl: mac ? "⌃" : "Ctrl+", shift: mac ? "⇧" : "Shift+", alt: mac ? "⌥" : "Alt+", option: mac ? "⌥" : "Alt+" };
  const parts = spec.endsWith("--") ? [...spec.slice(0, -2).split("-"), "-"] : spec.split("-");
  return parts.map((p) => {
    const lo = p.toLowerCase();
    return mod[lo] ?? KEY_LABEL[lo] ?? (p.length === 1 ? p.toUpperCase() : p[0].toUpperCase() + p.slice(1));
  }).join("");
}

// Looks up shortcuts as shown to the user ("Ctrl+Shift+P"). keys() copies every binding, so a
// render that names several calls this once and asks the result.
export function shortcuts() {
  const all = keys(), mac = window()?.platform === "macos";
  const byKey = new Map();
  for (const k of all) {
    const id = `${k.section}\0${k.action}`;
    if (!byKey.has(id)) byKey.set(id, k.keys);
  }
  const formatted = new Map();
  const keyFor = (action, section = "global") => {
    const id = `${section}\0${action}`;
    if (formatted.has(id)) return formatted.get(id);
    const val = formatKey(byKey.get(id), mac);
    formatted.set(id, val);
    return val;
  };
  const tipWithKey = (label, action, fallback = "") => {
    const k = (action ? keyFor(action) : "") || fallback;
    return k ? `${label} (${k})` : label;
  };
  const sidebarKey = () => keyFor("tab-bar.sidebar-rail") || keyFor("tab-bar.sidebar-toggle") || keyFor("layout.toggle:sidebar");
  return { keyFor, tipWithKey, sidebarKey };
}

export function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

// A mod that has read a value once, anywhere, redraws for every later change of it. layout() changes
// at each step of a panel's animation and terminals() with any title, so only tab-bar and status-bar
// read them, and publish the parts other mods use. setShared() ignores a value that did not change.

// Match the first visible tab frame, including the active child of a stack.
function paneFrame(node) {
  if (!node || node.hidden) return null;
  if (node.content?.tab && node.content.pane) return node.content.pane;
  let children = node.children ?? [];
  if (node.type === "stack") {
    const visible = children.filter(child => !child.hidden);
    children = [visible.find(child => child.id === node.active) ?? visible[0]];
  }
  for (const child of children) {
    const frame = paneFrame(child);
    if (frame) return frame;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const isNarrow = (px) => px < 160;

function layoutParts(root) {
  const panel = findNode(root, "panel"), body = findNode(root, "panel-body");
  return {
    name: shared("layout") ?? null,
    narrow: isNarrow(findNode(root, "sidebar")?.size?.px ?? Infinity),
    panels: (body?.children ?? []).map((c) => c.id),
    panelOpen: Boolean(panel && !panel.hidden),
    panel: body?.active ?? null,
    headerBelow: paneFrame(root)?.header?.position === "bottom",
  };
}
export const publishLayout = (root) => setShared("hub.layout", layoutParts(root));
export function publishNarrow(px) {
  const parts = shared("hub.layout");
  if (parts) setShared("hub.layout", { ...parts, narrow: isNarrow(px) });
}
export function layoutNow() {
  const parts = shared("hub.layout");
  return parts && parts.name === (shared("layout") ?? null) ? parts : layoutParts(layout()); // a layout without tab-bar
}

export function liveRecords(records) {
  if (!records || typeof records !== "object") return null;
  const out = {};
  let any = false;
  for (const [id, rec] of Object.entries(records)) {
    if (!rec || typeof rec !== "object") continue;
    const state = rec.state ?? rec.status ?? null;
    if (!state) continue;
    out[id] = {
      state,
      ...(rec.title ? { title: rec.title } : {}),
      ...(rec.msg ? { msg: rec.msg } : {}),
      ...(rec.app ? { app: rec.app } : {}),
      ...(rec.kind ? { kind: rec.kind } : {}),
      ...(typeof rec.progress === "number" ? { progress: rec.progress } : {}),
    };
    any = true;
  }
  return any ? out : null;
}

// Terminals that have a parent, a name of their own, or live child records (background shells/tasks), and their parents.
export function publishTerminals() {
  const all = terminals(), byAddress = new Map(all.map((k) => [k.address, k])), kept = new Set();
  for (const k of all) {
    if (k.state !== "live" || !(k.parent || k.name || k.template || liveRecords(k.records))) continue;
    for (let at = k; at && !kept.has(at); at = byAddress.get(at.parent)) kept.add(at);
  }
  setShared("hub.terminals", all.filter((k) => kept.has(k)).map(({ address, parent, state, status, name, template, program, records }) => {
    const recs = liveRecords(records);
    return {
      address, parent, state, name, template, program, status: parent ? status : null,
      ...(recs ? { records: recs } : {}),
    };
  }));
}
export const relatedTerminals = () => shared("hub.terminals") ?? terminals();

export function narrow() {
  const h = shared("hub.sidebar.hiding");
  return Boolean(h ? h.narrow : layoutNow().narrow);
}

// Whether side panel `id` is closed or behind another. Panels stay alive while hidden.
export function panelHidden(id) {
  const { panels, panelOpen, panel } = layoutNow();
  return panels.includes(id) && !(panelOpen && panel === id);
}

export const toggleSidebar = () => run("tab-bar.sidebar-rail");

// A panel that follows a folder keeps a `context` for the place it shows, and refreshes when
// the folder changes, every ten seconds, and when the window comes back.

// Whether it is time to refresh. `view` has context, loading and, when it runs commands, busy.
// With `panel`, its id in the layout, it waits while that panel is hidden and catches up once shown.
export function refreshDue(view) {
  const active = window()?.active !== false, context = view.context;
  const refocused = active && view.windowActive === false;
  view.windowActive = active;
  if (!context) return false;
  if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
  if (!active || view.loading || view.busy) return false;
  const now = Date.now();
  const due = context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt;
  return Boolean(due) && !(view.panel && panelHidden(view.panel));
}

// Marks the context dirty when something under `root` changes (local folders only).
export function watchRoot(view, root, context, cx) {
  if (context.on || context.watch?.root === root) return;
  context.watch?.pending?.cancel();
  const watch = { root };
  context.watch = watch;
  cx.spawn(async (cx) => {
    try {
      while (view.context === context && context.watch === watch) {
        watch.pending = watchFolder(root);
        const paths = await watch.pending;
        if (paths.length && context.watch === watch && view.current(context)) {
          context.dirtyAt = Date.now() + 1;
          view.refreshIfDue(cx);
        }
      }
    } catch {
      if (context.watch === watch) context.watch = null;
    }
  });
}

// The step a wheel or trackpad scroll makes through a stack of cards: 1, -1, or 0 while it adds up
// to `px`. `last` is an object kept between events.
export function wheelStep(last, e, px = 28) {
  const lines = e.delta_lines, { x = 0, y = 0 } = lines ?? e.delta ?? {}, now = Date.now();
  const moved = Math.abs(y) >= Math.abs(x) ? y : x;
  if (!moved || (lines && now - last.at < 50 && Math.sign(last.dir) === Math.sign(moved))) return 0;
  const sum = (now - last.at <= 220 && e.touch_phase !== "started" ? last.sum : 0) + moved;
  const step = lines || Math.abs(sum) >= px ? (moved < 0 ? 1 : -1) : 0;
  Object.assign(last, { at: now, dir: moved, sum: step ? 0 : sum });
  return step;
}

// Antigravity CLI (`agy`) rejects bare positional prompts and requires `--prompt-interactive`.
function normalizeAgentLaunch(argv, task) {
  if (!Array.isArray(argv) || !argv.length || !task) return { argv, task };
  const bin = String(argv[0] || "").replace(/^.*\//, "");
  if (
    bin === "agy"
    && !argv.includes("-i")
    && !argv.includes("--prompt-interactive")
    && !argv.includes("-p")
    && !argv.includes("--print")
  ) {
    return { argv: [...argv, "--prompt-interactive", task], task: undefined };
  }
  return { argv, task };
}

// Opens a tab in `spec.space`, or starts a new space when no space is open yet (or `spec.createSpace` is set).
export function openTabOrSpace(spec) {
  if (!spec) return;
  const { argv, task } = normalizeAgentLaunch(spec.argv, spec.task);
  if (spec.space) {
    run("tab.new", {
      space: spec.space,
      ...(spec.name ? { name: spec.name } : {}),
      ...(spec.folder ? { folder: spec.folder } : {}),
      ...(argv ? { argv } : {}),
      ...(task ? { task } : {}),
    });
    return;
  }
  if (spec.createSpace || !spaces().length) {
    run("space.new", {
      ...(spec.spaceName ? { name: spec.spaceName } : {}),
      ...(spec.folder ? { folder: spec.folder } : {}),
      ...(spec.name ? { tab: spec.name } : {}),
      ...(argv ? { argv } : {}),
      ...(task ? { task } : {}),
      ...(spec.machine !== undefined ? { machine: spec.machine } : {}),
    });
    return;
  }
  run("tab.new", {
    ...(spec.name ? { name: spec.name } : {}),
    ...(spec.folder ? { folder: spec.folder } : {}),
    ...(argv ? { argv } : {}),
    ...(task ? { task } : {}),
  });
}

// Opens a tab that pulls and rebuilds this machine's configuration, in its own space when there is one.
export function rebuildNixos(repo, space) {
  const norm = (s) => String(s || "").replace(/\/+$/, "");
  const folder = norm(repo) || `${norm(home())}/.dots`;
  space ??= spaces().find((s) => !s.machine && (norm(s.folder) === folder || s.name === ".dots"))?.id;
  openTabOrSpace({
    space,
    spaceName: ".dots",
    machine: "",
    name: "NixOS Rebuild",
    folder,
    argv: [
      "bash",
      "-c",
      'printf "\\033[1;36m==> Pulling & rebuilding NixOS (.#$(hostname))...\\033[0m\\n" && git pull --ff-only && sudo nixos-rebuild switch --flake ".#$(hostname)"',
    ],
  });
}

// An agent's title without the status glyphs its program puts in front.
export const cleanAgentTitle = (s) => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
export const GIT_READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];

// In-VM cache of git roots so panel-rail, changes-panel, files-panel, and status-bar
// don't re-spawn `git rev-parse` on every poll or folder-watch tick.
// Only plain cache objects are shared in globalThis; in-flight Promises stay module-local
// so hot-reloading one mod can never leave a dead Promise blocking another mod.
const GIT_ROOT_TTL = 5 * 60_000;
const GIT_ROOT_ERR_TTL = 60_000;
const BARE_WORKTREE_RE = /must be run in a work tree|bare repository/i;
const NON_REPO_RE = /not a git repository|no such file or directory|cannot change to/i;
delete globalThis[Symbol.for("herdr.gitRoots.v1")];
const gitRootCache = globalThis[Symbol.for("herdr.gitRoots.v2")] ??= new Map();
delete globalThis[Symbol.for("herdr.gitRootsPending.v1")];
const gitRootPending = new Map();

function resolveAbsPath(base, rel) {
  if (!rel) return null;
  if (rel.startsWith("/")) return rel.replace(/\/+$/, "") || "/";
  const parts = `${String(base || "").replace(/\/+$/, "")}/${rel}`.split("/");
  const out = [];
  for (const p of parts) {
    if (!p || p === ".") continue;
    if (p === "..") out.pop();
    else out.push(p);
  }
  return `/${out.join("/")}`;
}

// Repository hub root from a git common dir:
//   /proj/.git  -> /proj
//   /proj/.bare -> /proj
//   /proj.git   -> /proj.git
export function bareHubRoot(commonDir) {
  const dir = String(commonDir || "").replace(/\/+$/, "");
  if (!dir) return null;
  if (dir.endsWith("/.git")) return dir.slice(0, -5) || "/";
  if (dir.endsWith("/.bare")) return dir.slice(0, -6) || "/";
  return dir;
}

export function clearGitRoot(cwd, on = null) {
  if (!cwd) return;
  gitRootCache.delete(JSON.stringify([on ?? null, cwd]));
}

export async function resolveGitRoot(cwd, on = null, { force = false, timeout = 8_000, allowBare = false } = {}) {
  if (!cwd) return null;
  const cacheKey = JSON.stringify([on ?? null, cwd]);
  const pendingKey = JSON.stringify([on ?? null, cwd, Boolean(allowBare)]);
  const now = Date.now();
  let cached = null;
  if (!force) {
    cached = gitRootCache.get(cacheKey) ?? null;
    if (cached && now - cached.at < (cached.ttl ?? GIT_ROOT_TTL)) {
      if (!allowBare) return cached.worktree ?? null;
      if (!cached.barePending) return cached.repo ?? null;
    } else {
      cached = null;
    }
    const inflight = gitRootPending.get(pendingKey);
    if (inflight) return inflight;
  } else {
    gitRootCache.delete(cacheKey);
  }
  const p = (async () => {
    try {
      const store = (entry) => {
        if (gitRootCache.size > 256) gitRootCache.clear();
        gitRootCache.set(cacheKey, entry);
      };
      const resolveBare = async () => {
        const c = await exec("git", ["--no-optional-locks", "rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on, timeout });
        if (c?.code === 0) {
          const common = resolveAbsPath(cwd, c.stdout.trim());
          const repo = bareHubRoot(common);
          store({ worktree: null, repo, barePending: false, at: Date.now(), ttl: GIT_ROOT_TTL });
          return repo;
        }
        const ttl = NON_REPO_RE.test(c?.stderr ?? "") ? GIT_ROOT_TTL : GIT_ROOT_ERR_TTL;
        store({ worktree: null, repo: null, barePending: false, at: Date.now(), ttl });
        return null;
      };

      if (allowBare && cached?.barePending) {
        return await resolveBare();
      }

      const r = await exec("git", ["--no-optional-locks", "rev-parse", "--show-toplevel"], { cwd, on, timeout });
      if (r?.code === 0) {
        const root = r.stdout.trim() || null;
        store({ worktree: root, repo: root, barePending: false, at: Date.now(), ttl: GIT_ROOT_TTL });
        return root;
      }
      const stderr = r?.stderr ?? "";
      if (BARE_WORKTREE_RE.test(stderr)) {
        if (!allowBare) {
          store({ worktree: null, repo: null, barePending: true, at: Date.now(), ttl: GIT_ROOT_TTL });
          return null;
        }
        return await resolveBare();
      }
      const ttl = NON_REPO_RE.test(stderr) ? GIT_ROOT_TTL : GIT_ROOT_ERR_TTL;
      store({ worktree: null, repo: null, barePending: false, at: Date.now(), ttl });
      return null;
    } catch {
      return null;
    } finally {
      if (gitRootPending.get(pendingKey) === p) gitRootPending.delete(pendingKey);
    }
  })();
  gitRootPending.set(pendingKey, p);
  return p;
}

export function resolveGitRepo(cwd, on = null, opts = {}) {
  return resolveGitRoot(cwd, on, { ...opts, allowBare: true });
}

// The worktree with `branch` checked out, from `git worktree list --porcelain`.
function pickBranchWorktree(porcelain, branch) {
  if (!branch) return null;
  for (const block of String(porcelain || "").split("\n\n")) {
    const lines = block.split("\n");
    if (!lines.includes(`branch refs/heads/${branch}`)) continue;
    if (lines.some((l) => l === "prunable" || l.startsWith("prunable "))) continue;
    const path = lines.find((l) => l.startsWith("worktree "))?.slice(9);
    if (path) return path;
  }
  return null;
}

// The worktree that stands for a bare hub: the one on the hub's own branch. null when
// `cwd` is in no repository, or no worktree has that branch checked out.
export async function hubWorktree(cwd, on = null) {
  const hub = await resolveGitRepo(cwd, on);
  if (!hub) return null;
  const git = (args) => exec("git", [...GIT_READ, ...args], { cwd: hub, on, timeout: 8_000 }).catch(() => null);
  const [head, list] = await Promise.all([git(["symbolic-ref", "--short", "-q", "HEAD"]), git(["worktree", "list", "--porcelain"])]);
  return head?.code === 0 && list?.code === 0 ? pickBranchWorktree(list.stdout, head.stdout.trim()) : null;
}

// Where `git pull` can run for a bare hub: it needs a work tree, so the one that
// has the hub's branch checked out. Throws when there is none.
async function barePullFolder(cwd, on, branch) {
  const r = await exec("git", ["--no-optional-locks", "worktree", "list", "--porcelain"], { cwd, on });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
  const folder = pickBranchWorktree(r.stdout, branch);
  if (!folder) throw new Error(`No worktree has ${branch || "a branch"} checked out: open one to pull`);
  return folder;
}

// The one `git pull` every panel runs: fast-forward only, `from` an optional
// [remote, branch]. A bare hub pulls in the worktree on `branch`, the hub's own.
// Resolves to exec's result; throws when a bare hub has nowhere to pull.
export async function gitPull({ cwd, on = null, bare = false, branch = null, from = [] }) {
  const folder = bare ? await barePullFolder(cwd, on, branch) : cwd;
  return exec("git", ["pull", "--ff-only", ...from], { cwd: folder, on, timeout: 60_000 });
}

// How many files changed in the folder at `key`, for the badge on the Changes button.
// Handed over in-VM (like system-feed) so count updates only redraw panel-rail, not every mod.
const changesFeed = globalThis[Symbol.for("herdr.changesFeed.v1")] ??= { value: undefined, waiting: [] };

export function publishChanges(key, root, count) {
  const prev = changesFeed.value;
  if (prev?.key === key && prev?.root === root && prev?.count === count) return;
  changesFeed.value = { key, root, count };
  for (const wake of changesFeed.waiting.splice(0)) wake();
}

export function changesState() {
  return changesFeed.value !== undefined ? changesFeed.value : shared("hub.changes");
}

export function nextChanges() {
  return new Promise((resolve) => { changesFeed.waiting.push(resolve); });
}
