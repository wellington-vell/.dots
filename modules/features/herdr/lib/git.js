// What the mods ask git: where a repository is, which worktree stands for a bare hub, and what changed.
import { exec, shared, window } from "herdr";

// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
export const GIT_READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
// The same for a command line run through `sh -c`.
export const GIT_READ_SH = `git ${GIT_READ.join(" ")}`;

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

// A repository's name from its git common dir: its hub folder's, or a standalone bare repo's own.
export function repoName(commonDir) {
  const root = bareHubRoot(commonDir) ?? "", name = root.split("/").pop();
  return root === String(commonDir).replace(/\/+$/, "") ? name.replace(/\.git$/, "") : name;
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

// What `cwd` is in: { top, repo, gitDir, bare }, with `repo` the git common dir and `top` null in a bare
// hub. { none: true } outside a repository, { unsure: true } when git could not say.
const revParse = (cwd, on, ...what) =>
  exec("git", ["--no-optional-locks", "rev-parse", "--path-format=absolute", ...what], { cwd, on });
const lineOf = (r) => r.stdout.replace(/\n$/, "");
const refusal = (stderr) => (/not a git repository/i.test(stderr ?? "") || BARE_WORKTREE_RE.test(stderr ?? "") ? { none: true } : { unsure: true });

export async function probeGitRepo(cwd, on = null) {
  const all = await revParse(cwd, on, "--show-toplevel", "--git-common-dir", "--git-dir");
  if (all.code !== 0) {
    if (BARE_WORKTREE_RE.test(all.stderr ?? "")) {
      const r = await revParse(cwd, on, "--git-common-dir", "--git-dir");
      const [repo, gitDir] = r.code === 0 ? lineOf(r).split("\n").map((l) => l.trim()) : [];
      if (repo) return { top: null, repo, gitDir: gitDir || repo, bare: true };
    }
    return refusal(all.stderr);
  }
  const lines = lineOf(all).split("\n");
  if (lines.length === 3 && lines.every(Boolean)) return { top: lines[0], repo: lines[1], gitDir: lines[2], bare: false };
  // A path with a newline in it: ask for one at a time.
  const [top, common] = await Promise.all([revParse(cwd, on, "--show-toplevel"), revParse(cwd, on, "--git-common-dir")]);
  const failed = [top, common].find((r) => r.code !== 0);
  return failed ? refusal(failed.stderr) : { top: lineOf(top), repo: lineOf(common), gitDir: null, bare: false };
}

// Whether a worktree is one added to the repository, not the one that holds its .git.
export const isLinkedWorktree = ({ top, repo }) => repo !== `${top}/.git`;

// The worktrees of `git worktree list --porcelain`, without the bare repo and those whose folder is gone.
export function parseWorktrees(porcelain) {
  return String(porcelain || "").split(/\n\n+/).flatMap((block) => {
    const lines = block.split("\n");
    const field = (name) => lines.find((l) => l.startsWith(`${name} `))?.slice(name.length + 1);
    const path = field("worktree");
    if (!path || lines.includes("bare") || lines.some((l) => /^prunable(?: |$)/.test(l))) return [];
    return [{ path, branch: field("branch")?.replace(/^refs\/heads\//, "") ?? null }];
  });
}

// The worktree that stands for a bare hub: the one on the hub's own branch, or null. With `any`,
// for what works from every worktree, another one will do.
export function pickHubWorktree(porcelain, branch, { any = false } = {}) {
  const trees = parseWorktrees(porcelain), on = (name) => trees.find((t) => name && t.branch === name);
  return (on(branch) ?? (any ? on("main") ?? on("master") ?? trees[0] : null))?.path ?? null;
}

// The same from a folder in the hub. null when `cwd` is in no repository, too.
export async function hubWorktree(cwd, on = null, { any = false } = {}) {
  const hub = await resolveGitRepo(cwd, on);
  if (!hub) return null;
  const git = (args) => exec("git", [...GIT_READ, ...args], { cwd: hub, on, timeout: 8_000 }).catch(() => null);
  const [head, list] = await Promise.all([git(["symbolic-ref", "--short", "-q", "HEAD"]), git(["worktree", "list", "--porcelain"])]);
  return list?.code === 0 ? pickHubWorktree(list.stdout, head?.code === 0 ? head.stdout.trim() : null, { any }) : null;
}

// Where to look for a project's files from `cwd`: there, but in a bare hub in the worktree that stands
// for it. The hub itself has no .gitignore, and holds every worktree and its caches.
const SEARCH_ROOT_TTL = 60_000;
const searchRoots = new Map();
export async function searchRoot(cwd, on = null) {
  if (!cwd) return cwd;
  const key = JSON.stringify([on ?? null, cwd]), hit = searchRoots.get(key);
  if (hit && Date.now() - hit.at < SEARCH_ROOT_TTL) return hit.root;
  let root = cwd;
  try {
    if (!(await resolveGitRoot(cwd, on)) && (await probeGitRepo(cwd, on)).bare) root = await hubWorktree(cwd, on, { any: true }) ?? cwd;
  } catch { return cwd; }
  if (searchRoots.size > 64) searchRoots.clear();
  searchRoots.set(key, { root, at: Date.now() });
  return root;
}

// What to call it: `hub/worktree` when it isn't the folder itself.
export function searchRootName(root, cwd) {
  const base = (p) => String(p ?? "").split(/[\\/]/).pop();
  return root && cwd && root !== cwd ? `${base(cwd)}/${base(root)}` : base(root);
}

// `git status` of a repository, one run for every panel that asks around the same time. Only plain
// data and the task's own is_done() are shared: the panels are separate copies in one VM.
const statusScans = globalThis[Symbol.for("herdr.repoStatus.v3")] ??= new Map();
const statusKey = (root, on) => JSON.stringify([on ?? null, root]);

// For after a change the scans can't have seen, or a refresh the user asked for.
export const invalidateRepoStatus = (root, on = null) => statusScans.delete(statusKey(root, on));

// Resolves to a scan, { status (exec's result), error, started, watchAt, pollAt }, that began at or
// after `after`; one a little older will do unless `urgent`. A `visiting` caller doesn't wait for an
// older scan still under way. null once current() is false, or while the window is in the
// background without `allowInactive`.
export async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = statusKey(root, on), now = Date.now();
  for (const [key, scan] of statusScans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) statusScans.delete(key);
  }
  while (current()) {
    let scan = statusScans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async (cx) => {
        await cx.sleep(25);
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await exec("git", [...GIT_READ, "status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + Math.max(1500, delay);
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && statusScans.get(repo) === next) statusScans.delete(repo);
        }
      });
      statusScans.set(repo, next);
      scan = next;
    }
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue;
    return scan;
  }
  return null;
}

// The entries of `git status --porcelain=v1 -z`: { xy, path, from }, `from` the old path of a rename or copy.
export function parseStatus(stdout) {
  const tokens = String(stdout || "").split("\0"), out = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].length < 4) continue;
    const xy = tokens[i].slice(0, 2);
    out.push({ xy, path: tokens[i].slice(3), from: /[RC]/.test(xy) ? tokens[++i] ?? null : null });
  }
  return out;
}

// How many changes those are, as Source Control counts them: a file changed both in the index and
// in the worktree counts twice, an untracked or conflicted one once.
export const countStatus = (stdout) => parseStatus(stdout).reduce((n, { xy }) =>
  n + (xy === "??" || xy.includes("U") || xy === "AA" || xy === "DD" ? 1 : Number(xy[0] !== " ") + Number(xy[1] !== " ")), 0);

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
