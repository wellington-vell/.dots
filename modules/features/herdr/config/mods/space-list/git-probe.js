// Part of the space list (main.js): each space's branch and how far it is from its remote, kept up to date.

import * as fs from "fs/promises";
import { watchFolder, exec, notify, machines, window } from "herdr";
import { probeGitRepo, repoName, isLinkedWorktree } from "./lib/git.js";
import { gitPull, gitPush } from "./lib/git-sync.js";
import { where, pinKey } from "./look.js";

// Changes made outside Herdr (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK = 60000;

const FALLBACK_WATCHED = 120000;
const WATCH_DEBOUNCE = 1500;

// Places looked at together (two git runs each). All at once, a few hundred spaces
// run out of the app's open files (256 when started from the Dock on macOS) or
// past a machine core's 16 running execs, and those spaces wait for FALLBACK.
const AT_ONCE = 6;

export function parseTrackCounts(stdout) {
  const s = String(stdout ?? "");
  const ahead = Number(/ahead\s+(\d+)/.exec(s)?.[1] ?? 0);
  const behind = Number(/behind\s+(\d+)/.exec(s)?.[1] ?? 0);
  return [ahead, behind];
}

function sameGitInfo(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.name === b.name && a.branch === b.branch && a.head === b.head && a.ahead === b.ahead
    && a.behind === b.behind && a.repo === b.repo && a.linked === b.linked
    && Boolean(a.bare) === Boolean(b.bare);
}

const GIT_REF_CHANGE_RE = /^(?:HEAD|packed-refs|FETCH_HEAD|config|refs(?:\/|$)|worktrees\/[^/]+\/HEAD$)/;

export function isRelevantGitChange(paths, repo) {
  if (!Array.isArray(paths) || !paths.length) return true;
  const prefix = repo ? `${repo.replace(/\/+$/, "")}/` : "";
  for (const raw of paths) {
    if (typeof raw !== "string" || !raw) continue;
    let rel = prefix && raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
    if (rel.startsWith(".git/")) rel = rel.slice(5);
    if (GIT_REF_CHANGE_RE.test(rel)) return true;
  }
  return false;
}

async function readLocalHead(gitDir) {
  if (!gitDir) return null;
  try {
    const raw = (await fs.readFile(`${gitDir}/HEAD`, "utf8")).trim();
    if (!raw) return null;
    if (raw.startsWith("ref:")) return { ok: true, fullRef: raw.slice(4).trim() };
    if (/^[0-9a-f]{40,64}$/i.test(raw)) return { ok: true, fullRef: "" };
  } catch {}
  return null;
}

// What a branch's ahead/behind depends on: where it and its upstream are, and the config that says which
// that is. null when the files can't tell (another machine, outside the home folder, a branch without commits).
async function refState(repo, fullRef, upstream) {
  const read = (path) => fs.readFile(`${repo}/${path}`, "utf8").catch(() => null);
  const [config, packed, ...loose] = await Promise.all(["config", "packed-refs", fullRef, ...(upstream ? [upstream] : [])].map(read));
  const [head, up] = loose.map((text, i) => {
    const sha = text?.trim() || packed?.split("\n").find((l) => l.endsWith(` ${[fullRef, upstream][i]}`))?.split(" ")[0];
    return /^[0-9a-f]{40,64}$/.test(sha ?? "") ? sha : null;
  });
  return config && head ? JSON.stringify([config, head, up ?? null]) : null;
}

// repo and full ref -> { upstream, state, counts } of the last answer.
const tracked = new Map();

export const GitProbe = (Base) => class extends Base {
  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), those on
  // a machine that is back, and repos in view whose fallback is due.
  due(now, sp, ps) {
    // Moved there: what it knew of that place may be old.
    const at = {};
    for (const s of sp) at[s.id] = where(s, ps);
    const keys = new Set(Object.values(at).filter((k) => JSON.parse(k)[1]));
    for (const p of this.pinnedList()) {
      const k = pinKey(p.machine, p.folder);
      if (JSON.parse(k)[1]) keys.add(k);
    }
    for (const k of Object.keys(this.git)) if (!keys.has(k)) {
      delete this.git[k];
      delete this.checked[k];
      this.unsure.delete(k);
    }
    const repos = new Set(Object.values(this.git).filter(Boolean).map((g) => g.repo));
    for (const [repo, pending] of this.watching) if (!repos.has(JSON.stringify([null, repo]))) {
      this.watching.delete(repo);
      pending.cancel();
    }
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const spaceOf = {};
    for (const s of sp) for (const t of s.tabs ?? []) spaceOf[t.id] = s;
    const busy = {};
    for (const p of ps) {
      if (!p.terminal || !spaceOf[p.tab]) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[spaceOf[p.tab].id], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    for (const m of machines()) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) for (const k of keys) if (JSON.parse(k)[0] === m.name) due.add(k);
      this.ready[m.name] = ready;
    }
    if (window().active) {
      for (const k of keys) {
        const g = this.git[k];
        const asks = g || this.unsure.has(k);
        if (!asks || this.folded.has(JSON.parse(k)[0])) continue;
        const watched = Boolean(g?._repo && !JSON.parse(k)[0] && this.watching.has(g._repo));
        if (now - (this.checked[k] ?? 0) > (watched ? FALLBACK_WATCHED : FALLBACK)) due.add(k);
      }
    }
    return due;
  }

  // `key` and the other places in its repo (a commit there moves their ahead/behind).
  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  // One look at a time, each place once however often it was asked for meanwhile.
  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      let anyChanged = false;
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(AT_ONCE, keys.length) }, async () => {
          while (next < keys.length) {
            if (await this.check(keys[next++], cx)) anyChanged = true;
          }
        }));
      }
      this.refreshing = false;
      if (anyChanged) cx.notify();
    });
  }

  // [ahead, behind] of a full ref against its upstream. Git is asked again only when one of them moved.
  async track(fullRef, cwd, on, repo) {
    if (!fullRef) return [0, 0];
    const key = `${repo}\0${fullRef}`, known = on ? null : tracked.get(key);
    // Read before asking: a ref that moves meanwhile makes the next look ask again.
    const state = on ? null : await refState(repo, fullRef, known?.upstream);
    if (state && known?.state === state) return known.counts;
    const r = await exec("git", ["--no-optional-locks", "for-each-ref", "--format=%(upstream:track,nobracket)%09%(upstream)", fullRef], { cwd, on });
    if (r.code !== 0) return [0, 0];
    const [track, upstream = ""] = r.stdout.trimEnd().split("\t");
    const counts = parseTrackCounts(track);
    if (!on) {
      if (tracked.size > 256) tracked.clear();
      // The first time, the state was read without knowing the upstream.
      tracked.set(key, { upstream, counts, state: known?.upstream === upstream ? state : null });
    }
    return counts;
  }

  // One place's git: branch, ahead/behind, its repo.
  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    const hadKey = key in this.git;
    const prev = this.git[key] ?? null;
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      let top = prev?._top ?? null;
      let repo = prev?._repo ?? null;
      let gitDir = prev?._gitDir ?? null;
      let fullRef = null;

      if (prev?.bare && repo) {
        const localHead = !on && gitDir ? await readLocalHead(gitDir) : null;
        if (localHead?.ok) {
          const [ahead, behind] = await this.track(localHead.fullRef, cwd, on, repo);
          const info = { ...prev, head: localHead.fullRef.replace(/^refs\/heads\//, "") || null, ahead, behind };
          this.git[key] = info;
          if (!on) this.watch(repo, cx);
          return !hadKey || !sameGitInfo(prev, info);
        }
        repo = null;
        gitDir = null;
      }

      if (top && repo) {
        const localHead = !on && gitDir ? await readLocalHead(gitDir) : null;
        if (localHead?.ok) {
          fullRef = localHead.fullRef;
        } else {
          const branchRes = await exec("git", ["--no-optional-locks", "symbolic-ref", "-q", "HEAD"], { cwd, on });
          if (branchRes.code === 0) fullRef = branchRes.stdout.trim();
          else if (branchRes.code === 1) fullRef = "";
          else {
            top = null;
            repo = null;
            gitDir = null;
          }
        }
      }

      if (!top || !repo) {
        // Ref-only read avoids scanning the worktree or waking its index watch.
        const found = await probeGitRepo(cwd, on);
        if (found.none || found.unsure) {
          if (found.unsure) {
            this.unsure.add(key);
            this.git[key] ??= null;
          } else {
            this.git[key] = null;
          }
          return !hadKey || prev !== this.git[key];
        }
        ({ top, repo, gitDir } = found);
        if (found.bare) {
          const headRes = await exec("git", ["--no-optional-locks", "symbolic-ref", "-q", "HEAD"], { cwd, on });
          const headRef = headRes.code === 0 ? headRes.stdout.trim() : "";
          const [ahead, behind] = await this.track(headRef, cwd, on, repo);
          const info = {
            name: repoName(repo),
            branch: null,
            head: headRef.replace(/^refs\/heads\//, "") || null,
            ahead,
            behind,
            repo: JSON.stringify([on, repo]),
            linked: false,
            bare: true,
            _top: null,
            _repo: repo,
            _gitDir: gitDir,
          };
          this.git[key] = info;
          if (!on) this.watch(repo, cx);
          return !hadKey || !sameGitInfo(prev, info);
        }
      }

      if (fullRef === null) {
        const localHead = !on && gitDir ? await readLocalHead(gitDir) : null;
        if (localHead?.ok) {
          fullRef = localHead.fullRef;
        } else {
          const branchRes = await exec("git", ["--no-optional-locks", "symbolic-ref", "-q", "HEAD"], { cwd, on });
          fullRef = branchRes.code === 0 ? branchRes.stdout.trim() : "";
        }
      }
      const [ahead, behind] = await this.track(fullRef, cwd, on, repo);
      const name = repoName(repo);
      const info = {
        name,
        branch: fullRef ? fullRef.replace(/^refs\/heads\//, "") : "(detached)",
        ahead,
        behind,
        repo: JSON.stringify([on, repo]),
        linked: isLinkedWorktree({ top, repo }),
        _top: top,
        _repo: repo,
        _gitDir: gitDir,
      };
      this.git[key] = info;
      if (!on) this.watch(repo, cx);
      return !hadKey || !sameGitInfo(prev, info);
    } catch {
      // Couldn't ask (the machine is away): keep what it showed, look again later.
      this.git[key] ??= null;
      this.unsure.add(key);
      return !hadKey;
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    const pending = watchFolder(repo);
    this.watching.set(repo, pending);
    cx.spawn(async (cx) => {
      let current = pending;
      try {
        for (;;) {
          const paths = await current;
          if (this.watching.get(repo) !== current) return;
          const mine = JSON.stringify([null, repo]);
          const hasKeys = Object.keys(this.git).some((k) => this.git[k]?.repo === mine);
          if (!hasKeys) break;
          if (isRelevantGitChange(paths, repo)) {
            const seq = (this.watchTimers.get(repo) ?? 0) + 1;
            this.watchTimers.set(repo, seq);
            cx.timer.after(WATCH_DEBOUNCE, (cx2) => {
              if (this.watchTimers.get(repo) !== seq) return;
              const keys = Object.keys(this.git).filter((k) => this.git[k]?.repo === mine);
              if (keys.length) this.refreshGit(keys, cx2);
            });
          }
          current = watchFolder(repo);
          this.watching.set(repo, current);
        }
      } catch {}
      if (this.watching.get(repo) === current) this.watching.delete(repo);
    });
  }

  syncGit(key, action, label, g, cx) {
    if (!key || this.gitSyncing.has(key)) return;
    const [on, cwd] = JSON.parse(key);
    if (!cwd) return;
    const branch = g?.branch || g?.head || "branch";
    const count = action === "pull" ? (g?.behind ?? 0) : (g?.ahead ?? 0);
    this.gitSyncing.set(key, action);
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const res = await (action === "pull"
          ? gitPull({ cwd, on, bare: g?.bare, branch: g?.head })
          : gitPush({ cwd, on }))
          .catch((e) => ({ code: 1, stdout: "", stderr: String(e?.message ?? e) }));
        if (res.code === 0) {
          notify({
            title: `${action === "pull" ? "Pulled" : "Pushed"} ${label}`,
            body: `${branch}${count > 0 ? ` (${count} commit${count === 1 ? "" : "s"})` : ""}`,
            level: "success",
            timeout: 3500,
          });
        } else {
          const rawErr = String(res.stderr || res.stdout || `git ${action} failed`).trim();
          const lines = rawErr.split("\n").map((l) => l.trim()).filter(Boolean);
          const pick = lines.find((l) => /^(fatal|error):/i.test(l)) ?? lines[0] ?? `git ${action} failed`;
          notify({
            title: `${action === "pull" ? "Pull" : "Push"} failed · ${label}`,
            body: pick.slice(0, 180),
            level: "error",
            timeout: 6000,
          });
        }
      } finally {
        this.gitSyncing.delete(key);
        const allKeys = new Set([...Object.keys(this.git), key]);
        this.refreshGit(this.sameRepo(key, allKeys), cx);
        cx.notify();
      }
    });
  }
};
