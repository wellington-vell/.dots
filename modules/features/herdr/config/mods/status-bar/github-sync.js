// GitHub's half of what status-bar fetches: which repositories the open spaces are in, their issues and
// pull requests (through the local cache, lib/gh-cache.js) and the review requests, as "hub.github".

import * as fs from "fs/promises";
import { spaces, panes, focused, exec, shared, checking, notify } from "herdr";
import { execGh } from "./lib/gh-client.js";
import { ghCacheSnapshot, ghCacheSync, ghCacheBackfill, ghCacheUpsert } from "./lib/gh-cache.js";
import { githubSyncRequest, mutationReader } from "./lib/github-store.js";
import { publish } from "./lib/published.js";
import { resolveGitRepo } from "./lib/git.js";
import { spaceCwd } from "./lib/workspace.js";
import { same } from "./same.js";

const REVIEWS_EVERY = 5 * 60_000;
const GH_PAGE_SIZE = 30;
const SLUG_CACHE_TTL = 15 * 60_000;
const gitSlugCache = globalThis[Symbol.for("herdr.gitSlugs.v1")] ??= new Map();

function parseOriginUrlFromGitConfig(text) {
  if (!text) return null;
  let inOrigin = false;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      inOrigin = /^\[remote\s+"origin"\]$/i.test(line);
      continue;
    }
    if (inOrigin) {
      const m = /^url\s*=\s*(.+)$/.exec(line);
      if (m) return m[1].trim();
    }
  }
  return null;
}

async function readLocalOriginUrl(repo) {
  try {
    let gitDir = `${repo}/.git`;
    const dotGit = await fs.readFile(gitDir, "utf8").catch(() => null);
    if (dotGit) {
      const m = /^gitdir:\s*(.+)$/m.exec(dotGit);
      if (m) {
        const target = m[1].trim();
        gitDir = target.startsWith("/") ? target : `${repo}/${target}`;
        const common = await fs.readFile(`${gitDir}/commondir`, "utf8").catch(() => null);
        if (common?.trim()) {
          const c = common.trim();
          gitDir = c.startsWith("/") ? c : `${gitDir}/${c}`;
        }
      }
    }
    let cfg = await fs.readFile(`${gitDir}/config`, "utf8").catch(() => null);
    if (cfg === null) {
      const head = await fs.readFile(`${repo}/HEAD`, "utf8").catch(() => null);
      if (head) cfg = await fs.readFile(`${repo}/config`, "utf8").catch(() => null);
    }
    if (cfg === null) return { read: false, url: null };
    return { read: true, url: parseOriginUrlFromGitConfig(cfg) };
  } catch {
    return { read: false, url: null };
  }
}

function stableRepoSnapshot(entry) {
  if (!entry) return null;
  const { syncedAt: _s, ...rest } = entry;
  return rest;
}

// The active space comes first in it, so the order changes with the space.
const sameSpaceRepos = (a, b) => same(Object.entries(a ?? {}).sort(), Object.entries(b ?? {}).sort());

function reposContentSame(prevRepos, nextRepos) {
  const prevKeys = Object.keys(prevRepos ?? {}).sort();
  const nextKeys = Object.keys(nextRepos ?? {}).sort();
  if (prevKeys.length !== nextKeys.length) return false;
  for (let i = 0; i < prevKeys.length; i++) {
    const k = prevKeys[i];
    if (k !== nextKeys[i]) return false;
    if (!same(stableRepoSnapshot(prevRepos[k]), stableRepoSnapshot(nextRepos[k]))) return false;
  }
  return true;
}

function parseGithubSlug(remoteUrl) {
  const m = String(remoteUrl || "").trim().match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/i);
  return m ? m[1] : null;
}

export class GithubSync {
  // `settings()` gives the current settings (settings.js).
  constructor(settings) {
    this.settings = settings;
    this.roots = {};
    this.slugs = {};
    this.backfilling = new Set();
    this.edited = new Map(); // owner/name -> items waiting for writeThrough
    this.wrote = new Map();  // owner/name -> when writeThrough last redrew it
    this.busy = false;
    this.ghGen = 0;
    this.refreshQueued = false;
    this.lastRun = 0;
    this.reviewsAt = 0;
    this.reviewsLoaded = false;
    this.handled = githubSyncRequest();
    this.newMutations = mutationReader();
  }

  tick(cx, { enabled, everyMin }, now) {
    if (enabled && now - this.lastRun >= everyMin * 60_000) this.refresh(cx, false);
  }

  // In render(): what the other mods asked for since the last one.
  requests(cx) {
    const asked = githubSyncRequest();
    if (asked > this.handled) { this.handled = asked; this.refresh(cx, true); }
    for (const mut of this.newMutations()) this.writeThrough(mut, cx);
  }

  // Refreshes items edited on GitHub in the local cache, and what is drawn from it. A repository's
  // edits go one batch at a time, so that an older answer never lands on top of a newer one.
  writeThrough({ repoName, repo, numbers, fromLiveLoad }, cx) {
    if (!repoName || checking()) return;
    const key = repoName.toLowerCase();
    const waiting = this.edited.get(key);
    const batch = waiting ?? { numbers: new Set(), redraw: false };
    for (const n of numbers) batch.numbers.add(n);
    // An item that was only opened has nothing the panel didn't already take from the edit's `patch`.
    batch.redraw ||= !fromLiveLoad;
    if (waiting) return;
    this.edited.set(key, batch);
    cx.spawn(async () => {
      await cx.sleep(0);
      try {
        while (batch.numbers.size) {
          const nums = [...batch.numbers];
          const draw = batch.redraw;
          batch.numbers.clear();
          batch.redraw = false;
          const res = await ghCacheUpsert(repoName, nums, { cwd: repo || undefined });
          if (!res?.ok || !draw) continue;
          this.wrote.set(key, Date.now());
          await this.redrawRepo(repoName);
        }
      } finally {
        this.edited.delete(key);
      }
    });
  }

  // Publishes a repository again from the cache, without asking GitHub.
  async redrawRepo(slug) {
    const ofSlug = (gh) => Object.values(gh?.repos ?? {}).filter((e) => String(e?.name || "").toLowerCase() === slug.toLowerCase());
    const [first] = ofSlug(shared("hub.github"));
    if (!first) return;
    const snap = await ghCacheSnapshot(slug, { pageSize: GH_PAGE_SIZE, repoPath: first.repo, cwd: first.repo });
    if (!snap?.ok || snap.notInitialized) return;
    const gh = shared("hub.github");
    const names = new Map(spaces().map((s) => [s.id, s.name]));
    const repos = { ...gh.repos };
    for (const { repo } of ofSlug(gh)) {
      const space = Object.entries(gh.spaceRepos ?? {}).find(([, r]) => r === repo)?.[0] ?? "";
      repos[repo] = this.buildRepoEntry({ repo, space, spaceName: names.get(space) ?? "" }, slug, snap, { error: gh.repos[repo].error });
    }
    publish("hub.github", { ...gh, repos, prs: this.dedupedPrs(repos), at: Math.max(Date.now(), (gh.at ?? 0) + 1) });
  }

  async repoOf(cwd) {
    if (!cwd) return null;
    if (!(cwd in this.roots)) {
      this.roots[cwd] = await resolveGitRepo(cwd, null, { timeout: 8_000 });
    }
    return this.roots[cwd];
  }

  async slugOf(repo) {
    if (!(repo in this.slugs)) {
      const cached = gitSlugCache.get(repo);
      if (cached && Date.now() - cached.at < SLUG_CACHE_TTL) {
        this.slugs[repo] = cached.slug;
        return cached.slug;
      }
      const local = await readLocalOriginUrl(repo);
      let originUrl = local.read ? local.url : null;
      if (!local.read) {
        const r = await exec("git", ["--no-optional-locks", "remote", "get-url", "origin"], { cwd: repo, timeout: 8_000 }).catch(() => null);
        originUrl = r?.code === 0 ? r.stdout.trim() : null;
      }
      let slug = originUrl ? parseGithubSlug(originUrl) : null;
      if (!slug && originUrl) {
        // Only fall back to `gh repo view` when an origin remote exists (e.g. GHE or SSH alias),
        // skipping pure local repos that have no origin remote at all.
        const rv = await execGh(["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"], { cwd: repo, timeout: 15_000 });
        if (rv.code === 0 && rv.stdout.trim()) slug = rv.stdout.trim();
      }
      if (gitSlugCache.size > 128) gitSlugCache.clear();
      gitSlugCache.set(repo, { slug, at: Date.now() });
      this.slugs[repo] = slug;
    }
    return this.slugs[repo];
  }

  // Collect git roots per open local space (active space first, using live pane cwds before space.folder).
  // `spaceRepos[spaceId]` picks the active/primary root; additional distinct roots from other tabs
  // (e.g. git worktrees in the same space) are also tracked so tab switches never drop the cached list.
  async repoTargets() {
    const allPanes = panes(), f = focused();
    const ordered = [...spaces()].filter((s) => !s.machine).sort((a, b) => Number(b.active) - Number(a.active));
    const spaceRepos = {};
    const byRepo = new Map();
    for (const s of ordered) {
      const tabIds = new Set(s.tabs.map((t) => t.id));
      const candidates = [];
      if (s.active && f?.pane) {
        const fp = allPanes.find((p) => p.pane === f.pane);
        if (fp?.cwd && tabIds.has(fp.tab)) candidates.push(fp.cwd);
      }
      if (s.active && f?.cwd) candidates.push(f.cwd);
      for (const p of allPanes) if (tabIds.has(p.tab) && p.cwd) candidates.push(p.cwd);
      if (spaceCwd.get(s.id)) candidates.push(spaceCwd.get(s.id));
      if (s.folder) candidates.push(s.folder);
      for (const cwd of [...new Set(candidates)]) {
        const repo = await this.repoOf(cwd);
        if (!repo) continue;
        if (!spaceRepos[s.id]) spaceRepos[s.id] = repo;
        if (!byRepo.has(repo)) byRepo.set(repo, { repo, space: s.id, spaceName: s.name });
      }
    }
    return { spaceRepos, targets: [...byRepo.values()] };
  }

  buildRepoEntry(target, slug, payload, { error = null } = {}) {
    const remap = (items) => (Array.isArray(items) ? items : []).map((it) => (
      it && (it.repo !== target.repo || it.space !== target.space || it.spaceName !== target.spaceName)
        ? { ...it, repo: target.repo, space: target.space, spaceName: target.spaceName }
        : it
    ));
    const prs = remap(payload.prs);
    const issues = remap(payload.issues);
    const backfillDone = Boolean(payload.backfillDone);
    return {
      repo: target.repo,
      name: slug,
      prs,
      issues,
      prTotal: Number(payload.prTotal) || prs.length,
      issueTotal: Number(payload.issueTotal) || issues.length,
      prPageInfo: payload.prPageInfo ?? {
        hasNextPage: Boolean(payload.prHasMore),
        endCursor: null,
      },
      issuePageInfo: payload.issuePageInfo ?? {
        hasNextPage: Boolean(payload.issueHasMore),
        endCursor: null,
      },
      pageSize: Number(payload.pageSize) || GH_PAGE_SIZE,
      cacheBacked: payload.cacheBacked !== false,
      totalIndexed: Number(payload.totalIndexed) || (prs.length + issues.length),
      commentsIndexed: Number(payload.commentsIndexed) || 0,
      backfillDone,
      backfilling: !backfillDone || this.backfilling.has(slug),
      cacheMeta: payload.meta ?? payload.cacheMeta ?? null,
      syncedAt: Number(payload.syncedAt) || Date.now(),
      error,
    };
  }

  dedupedPrs(repos) {
    const seenSlugs = new Set();
    const out = [];
    for (const entry of Object.values(repos)) {
      if (!entry?.prs?.length) continue;
      const key = String(entry.name || entry.repo || "").toLowerCase();
      if (key && seenSlugs.has(key)) continue;
      if (key) seenSlugs.add(key);
      out.push(...entry.prs);
    }
    return out;
  }

  scheduleBackfill(slug, repoPath, cx) {
    if (!slug || this.backfilling.has(slug) || checking()) return;
    this.backfilling.add(slug);
    cx.spawn(async (cx) => {
      try {
        for (let round = 0; round < 60; round++) {
          const res = await ghCacheBackfill(slug, { cwd: repoPath, maxPages: 3 });
          if (!res?.ok || res.busy) break;
          const cur = shared("hub.github");
          if (cur?.repos?.[repoPath]) {
            const entry = cur.repos[repoPath];
            const prevIdx = Number(entry.totalIndexed || 0);
            const prevCom = Number(entry.commentsIndexed || 0);
            const nextEntry = {
              ...entry,
              totalIndexed: prevIdx + Number(res.addedPrs || 0) + Number(res.addedIssues || 0),
              commentsIndexed: prevCom + Number(res.addedComments || 0),
              backfillDone: Boolean(res.backfillDone),
              backfilling: !res.backfillDone,
            };
            publish("hub.github", {
              ...cur,
              at: res.backfillDone ? Date.now() : cur.at,
              repos: { ...cur.repos, [repoPath]: nextEntry },
            });
          }
          if (res.backfillDone) break;
        }
      } catch {} finally {
        this.backfilling.delete(slug);
        const cur = shared("hub.github");
        if (cur?.repos?.[repoPath]?.backfilling) {
          publish("hub.github", {
            ...cur,
            repos: { ...cur.repos, [repoPath]: { ...cur.repos[repoPath], backfilling: false } },
          });
        }
        cx.notify();
      }
    });
  }

  // Asks GitHub for what changed in every open space's repository. `forceReviews`: somebody asked,
  // so review requests too, and again afterwards when one is under way.
  refresh(cx, forceReviews) {
    if (this.busy && Date.now() - this.lastRun < 90_000) {
      if (forceReviews) this.refreshQueued = true;
      return;
    }
    this.busy = true;
    const gen = ++this.ghGen;
    const started = this.lastRun = Date.now();
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      const prev = shared("hub.github") ?? {};
      const announceRunning = Boolean(forceReviews) || !prev.at || Object.keys(prev.repos ?? {}).length === 0;
      if (announceRunning) publish("hub.github", { ...prev, running: true });
      try {
        const { spaceRepos, targets } = await this.repoTargets();
        if (gen !== this.ghGen) return;

        // Resolve GitHub slugs once and group worktrees sharing the same owner/repo.
        const slugGroups = new Map(); // lowerSlug -> { slug, targets: [] }
        const noSlugTargets = [];
        await Promise.all(targets.map(async (t) => {
          const slug = await this.slugOf(t.repo);
          if (!slug) {
            noSlugTargets.push(t);
            return;
          }
          const key = slug.toLowerCase();
          let grp = slugGroups.get(key);
          if (!grp) slugGroups.set(key, grp = { slug, targets: [] });
          grp.targets.push(t);
        }));
        if (gen !== this.ghGen) return;

        // Cache-first hydration: publish cached SQLite data right away (no network, no sync lock)
        // so the list stays visible immediately on startup, reload, or worktree/space switch while updating.
        const prevRepos = prev.repos ?? {};
        const prevBySlug = new Map();
        for (const entry of Object.values(prevRepos)) {
          const k = String(entry?.name || "").toLowerCase();
          if (k && !prevBySlug.has(k) && (entry.cacheBacked || entry.prs?.length || entry.issues?.length)) {
            prevBySlug.set(k, entry);
          }
        }

        const cachedRepos = {};
        let hydratedAny = false;
        let maxHydratedAt = 0;

        await Promise.all([...slugGroups.entries()].map(async ([key, grp]) => {
          const hasAllInPrev = grp.targets.every((t) => {
            const p = prevRepos[t.repo];
            return p && !p.error && (p.cacheBacked || p.prs?.length || p.issues?.length);
          });
          if (hasAllInPrev) {
            for (const t of grp.targets) cachedRepos[t.repo] = prevRepos[t.repo];
            return;
          }
          const inMem = prevBySlug.get(key);
          if (inMem) {
            for (const t of grp.targets) {
              cachedRepos[t.repo] = prevRepos[t.repo] && !prevRepos[t.repo].error
                ? prevRepos[t.repo]
                : this.buildRepoEntry(t, grp.slug, inMem, { error: null });
            }
            hydratedAny = true;
            maxHydratedAt = Math.max(maxHydratedAt, Number(inMem.syncedAt) || 0);
            return;
          }
          const primary = grp.targets[0];
          const snap = await ghCacheSnapshot(grp.slug, {
            pageSize: GH_PAGE_SIZE,
            space: primary.space,
            spaceName: primary.spaceName,
            repoPath: primary.repo,
            cwd: primary.repo,
          }).catch(() => null);
          if (snap?.ok && !snap.notInitialized) {
            for (const t of grp.targets) {
              cachedRepos[t.repo] = this.buildRepoEntry(t, grp.slug, snap, { error: null });
            }
            hydratedAny = true;
            maxHydratedAt = Math.max(maxHydratedAt, Number(snap.syncedAt) || 0);
          }
        }));
        if (gen !== this.ghGen) return;

        const spaceMapChanged = Object.entries(spaceRepos).some(([sid, r]) => prev.spaceRepos?.[sid] !== r);
        if (hydratedAny || spaceMapChanged) {
          const earlyRepos = { ...prevRepos, ...cachedRepos };
          const earlySpaceRepos = { ...(prev.spaceRepos ?? {}), ...spaceRepos };
          const earlyAt = hydratedAny ? Math.max(Date.now(), (prev.at ?? 0) + 1, maxHydratedAt) : (prev.at ?? 0);
          publish("hub.github", {
            ...prev,
            repos: earlyRepos,
            spaceRepos: earlySpaceRepos,
            prs: this.dedupedPrs(earlyRepos),
            at: earlyAt,
            running: true,
          });
        }

        const repos = {};
        for (const t of noSlugTargets) {
          repos[t.repo] = { repo: t.repo, name: null, prs: [], issues: [], prTotal: 0, issueTotal: 0, prPageInfo: null, issuePageInfo: null, pageSize: GH_PAGE_SIZE, error: "No GitHub remote found" };
        }
        const needsBackfill = [];

        const syncPromise = Promise.all([...slugGroups.values()].map(async (grp) => {
          const primary = grp.targets[0];
          const syncRes = await ghCacheSync(grp.slug, {
            mode: "incremental",
            pageSize: GH_PAGE_SIZE,
            space: primary.space,
            spaceName: primary.spaceName,
            repoPath: primary.repo,
            cwd: primary.repo,
          });

          if (!syncRes?.ok) {
            const err = String(syncRes?.error || "gh-cache sync failed").slice(0, 140);
            for (const t of grp.targets) {
              const fallback = cachedRepos[t.repo] ?? prevRepos[t.repo];
              repos[t.repo] = fallback && (fallback.cacheBacked || fallback.prs?.length || fallback.issues?.length)
                ? { ...fallback, error: err }
                : { repo: t.repo, name: grp.slug, prs: [], issues: [], prTotal: 0, issueTotal: 0, prPageInfo: null, issuePageInfo: null, pageSize: GH_PAGE_SIZE, error: err };
            }
            return;
          }

          if (!syncRes.backfillDone) needsBackfill.push({ slug: grp.slug, repo: primary.repo });
          for (const t of grp.targets) {
            repos[t.repo] = this.buildRepoEntry(t, grp.slug, syncRes, { error: null });
          }
        }));

        let reviews = prev.reviews ?? [];
        let reviewsError = null;
        const reviewsPromise = (forceReviews || Date.now() - this.reviewsAt >= REVIEWS_EVERY)
          ? (async () => {
              try {
                const scope = this.settings().github.reviews === "all" ? "--review-requested=@me" : "user-review-requested:@me";
                const r = await execGh(["search", "prs", scope, "--state=open", "--json", "number,title,url,repository,author", "--limit", "20"], { timeout: 20_000 });
                if (r.code !== 0) throw new Error(r.stderr.trim().split("\n")[0] || "gh search failed");
                return JSON.parse(r.stdout || "[]");
              } catch (e) {
                reviewsError = String(e?.message ?? e).slice(0, 120);
                return null;
              }
            })()
          : Promise.resolve(undefined);

        const [, rawReviews] = await Promise.all([syncPromise, reviewsPromise]);
        if (gen !== this.ghGen) return;

        if (Array.isArray(rawReviews)) {
          const repoBySlug = new Map(Object.values(repos).filter((x) => x.name).map((x) => [x.name.toLowerCase(), x.repo]));
          reviews = rawReviews.map((x) => {
            const slug = x.repository?.nameWithOwner ?? "";
            return {
              number: x.number,
              title: x.title,
              url: x.url,
              repo: slug,
              repoPath: repoBySlug.get(slug.toLowerCase()) ?? null,
              author: x.author?.login ?? "",
            };
          });
          const prevUrls = new Set((prev.reviews ?? []).map((x) => x.url));
          if (this.reviewsLoaded) {
            for (const rev of reviews) {
              if (rev.url && !prevUrls.has(rev.url)) {
                notify({
                  title: `Review requested · #${rev.number}`,
                  body: `${rev.repo} · ${rev.title}`,
                  level: "info",
                  timeout: 6000,
                });
              }
            }
          }
          this.reviewsLoaded = true;
          this.reviewsAt = Date.now();
        }
        const curGh = shared("hub.github") ?? prev;
        const dataUnchanged = !curGh.running
          && (curGh.error ?? null) === (reviewsError ?? null)
          && sameSpaceRepos(curGh.spaceRepos, spaceRepos)
          && same(curGh.reviews ?? [], reviews)
          && reposContentSame(curGh.repos, repos);
        if (!dataUnchanged) {
          const nextAt = Math.max(Date.now(), (curGh.at ?? 0) + 1);
          const next = { repos, spaceRepos, prs: this.dedupedPrs(repos), reviews, at: nextAt, running: false, error: reviewsError };
          publish("hub.github", next);
        }
        // An edit may have reached the cache after this sync read it.
        for (const [slug, at] of this.wrote) if (at >= started) await this.redrawRepo(slug);
        this.wrote.clear();
        for (const item of needsBackfill) {
          this.scheduleBackfill(item.slug, item.repo, cx);
        }
      } catch (e) {
        if (gen !== this.ghGen) return;
        const error = String(e?.message ?? e).slice(0, 120);
        publish("hub.github", { ...(shared("hub.github") ?? {}), running: false, error });
      } finally {
        if (gen === this.ghGen) {
          this.busy = false;
          if (this.refreshQueued) {
            this.refreshQueued = false;
            cx.timer.after(0, (cx2) => this.refresh(cx2, true));
          }
          cx.notify();
        }
      }
    });
  }
}
