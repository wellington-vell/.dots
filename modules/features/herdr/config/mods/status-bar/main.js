// Status bar, and the layout's only fetcher: the other mods read what it writes to shared state.

import * as fs from "fs/promises";
import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, agents, panes, focused, theme, run, exec, hc, keys, window, shared, setShared, appHome, nextCommand, openOverlay, checking, notify } from "herdr";
import { USAGE_EVERY, claudeCredsSnapshot, claudeUsage, grokUsage, antigravityUsage, backoff } from "./usage.js";
import { WINDOW, sample } from "./system.js";
import { withDefaults, patch, loadSettings, saveSettings } from "./settings.js";
import { publishTerminals, rebuildNixos, resolveGitRepo, spaceCwd } from "./lib/workspace.js";
import { hydrateTelemetry, publishReading, recordTelemetry, serializeTelemetry } from "./lib/system-feed.js";
import { publish } from "./lib/published.js";
import { ghCacheSnapshot, ghCacheSync, ghCacheBackfill, ghCacheUpsert } from "./lib/gh-cache.js";
import { linearCacheSnapshot, linearCacheSync } from "./lib/linear-cache.js";
import { runSmoothTerminalJump } from "./lib/terminal-jump.js";

const REVIEWS_EVERY = 5 * 60_000;
const GH_PAGE_SIZE = 30;
const SYSTEM_ACTIVE_MS = 15_000;
const SYSTEM_INACTIVE_MS = 45_000;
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

function snippet(text) {
  const lines = (text ?? "").split("\n")
    .map((l) => l.replace(/[│─╭╮╰╯┌┐└┘├┤┬┴┼═║▔▁▏▕]/g, " ").replace(/\s+/g, " ").trim())
    .filter((l) => /[\p{L}\p{N}]/u.test(l));
  const asked = lines.slice(-8).findLastIndex((l) => l.endsWith("?"));
  return (asked >= 0 ? lines.slice(-8).slice(asked) : lines.slice(-4)).join(" · ").slice(0, 240);
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const MODIFIER_KEYS = new Set([
  "shift", "control", "ctrl", "alt", "option", "super", "cmd", "meta", "platform", "function", "capslock",
]);

export default class CcStatus extends View {
  init(_props, cx) {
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
    this.error = null;
    this.reading = new Set();
    this.linearBusy = false;
    this.prefix = null;
    this.prefixWatchRunning = false;
    this.prefixHandle = cx.focus_handle();
    this.jumpGen = 0;
    this.handled = {
      request: shared("hub.linear.request") ?? 0,
      githubRequest: shared("hub.github.request") ?? 0,
      githubMutated: shared("hub.github.mutated")?.at ?? 0,
      usage: shared("hub.usage.request") ?? 0,
      settings: shared("hub.settings.update")?.at ?? 0,
    };
    this.settings = withDefaults({});
    this.settingsPath = `${appHome()}/hub.json`;
    this.telemetrySavedAt = 0;
    this.lastSystemAt = 0;
    try {
      const saved = JSON.parse(localStorage.getItem("telemetry.v1") || "null");
      if (saved) hydrateTelemetry(saved);
    } catch {}
    if (checking()) return;
    cx.spawn(async (cx) => {
      await this.readSettings();
      this.tick(cx);
      this.readSystem(cx);
    });
    cx.timer.every(60_000, (cx) => this.tick(cx));
    cx.timer.every(10_000, (cx) => this.checkClaudeCreds(cx));
    cx.timer.every(SYSTEM_ACTIVE_MS, (cx) => this.readSystem(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "linear") this.linear(cx, true);
        if (c === "github") this.refresh(cx, true);
        if (c === "refresh-all") {
          const what = [];
          if (this.settings.github.enabled) { this.refresh(cx, true); what.push("GitHub"); }
          if (this.settings.linear.enabled) { this.linear(cx, true); what.push("Linear"); }
          if (what.length) notify({ title: `Refreshing ${what.join(" & ")}`, level: "info", timeout: 2000 });
        }
        if (c === "usage") this.usage(cx, true);
        if (c === "nixos-rebuild") rebuildNixos();
        if (c === "settings") openOverlay({ mod: "settings-dialog", kind: "dialog", width: 640, height: 0.78 });
        if (c === "scroll-jump") {
          const job = shared("terminal-search.jump");
          if (job?.terminalId) {
            this.jumpGen += 1;
            cx.spawn((cx2) => runSmoothTerminalJump(job, cx2, () => this.jumpGen));
          }
        }
        if (c === "prefix-space" || c === "prefix-b") {
          const key = c === "prefix-space" ? "ctrl-space" : "ctrl-b";
          if (this.prefix) {
            const sendKey = this.prefix.key === key ? key : null;
            const prev = this.exitPrefix(cx, { restore: true });
            if (sendKey) run("terminal.send_key", { keys: sendKey, ...(prev?.terminal ? { terminal: prev.terminal } : {}) });
          } else {
            this.enterPrefix(key, cx);
          }
        }
        cx.notify();
      }
    });
  }

  enterPrefix(key, cx) {
    const f = focused();
    this.prefix = {
      key,
      at: Date.now(),
      pane: f?.pane ?? null,
      terminal: f?.terminal ?? null,
    };
    this.prefixHandle.focus();
    this.watchPrefixBlur(cx);
    cx.notify();
  }

  watchPrefixBlur(cx) {
    if (this.prefixWatchRunning) return;
    this.prefixWatchRunning = true;
    const poll = (cx) => {
      if (!this.prefix) {
        this.prefixWatchRunning = false;
        return;
      }
      if (Date.now() - this.prefix.at > 150 && !this.prefixHandle.is_focused()) {
        this.prefix = null;
        this.prefixWatchRunning = false;
        cx.notify();
        return;
      }
      cx.timer.after(150, poll);
    };
    cx.timer.after(200, poll);
  }

  exitPrefix(cx, { restore = true } = {}) {
    const prev = this.prefix;
    this.prefix = null;
    if (restore && prev) {
      if (prev.pane) run("pane.focus", { pane: prev.pane });
      else if (prev.terminal) run("pane.focus", { terminal: prev.terminal });
    }
    cx.notify();
    return prev;
  }

  onPrefixKey(ev, cx) {
    if (!this.prefix) return;
    const k = (ev?.key ?? "").toLowerCase();
    if (!k || MODIFIER_KEYS.has(k)) return;

    cx.stop_propagation();
    const m = ev.modifiers ?? {};
    const plain = !m.control && !m.alt && !m.platform;
    const prev = this.exitPrefix(cx, { restore: true });
    const paneArg = prev?.pane ? { pane: prev.pane } : undefined;

    if (k === "escape") return;
    if (plain && (k === "?" || ev.key_char === "?" || (k === "/" && m.shift))) {
      run("app.help");
      return;
    }
    if (!plain) return;

    if (!m.shift) {
      if (k === "h") run("pane.split", { direction: "down", ...paneArg });
      else if (k === "v") run("pane.split", { direction: "right", ...paneArg });
      else if (k === "x") run("pane.close", paneArg);
      else if (k === "z") run("pane.zoom", paneArg);
      else if (k === "r") run("tab.rename");
      else if (k === "c") run("tab.new");
      else if (k === "k") run("tab.close");
      else if (k === "n") run("tab.next");
      else if (k === "p") run("tab.prev");
      else if (/^[1-9]$/.test(k)) run("tab.select", { index: Number(k) });
    } else {
      if (k === "r") run("space.rename");
      else if (k === "c") run("space.new");
      else if (k === "k") run("space.close");
      else if (k === "p") run("space-list.prev");
      else if (k === "n") run("space-list.next");
    }
  }

  checkClaudeCreds(cx) {
    const p = this.usageState?.claude;
    if (!this.settings.usage.claude || !p?.waitingAuth || p.busy || this.credsChecking) return;
    this.credsChecking = true;
    cx.spawn(async (cx) => {
      try {
        const snap = await claudeCredsSnapshot();
        if (snap?.valid && snap.sig !== p.failedSig) {
          p.waitingAuth = false;
          p.failures = 0;
          p.next = 0;
          this.usage(cx, false, { only: "claude", immediate: true });
        }
      } finally {
        this.credsChecking = false;
      }
    });
  }

  usage(cx, forced = false, { only = null, immediate = false } = {}) {
    const now = Date.now();
    this.usageState ??= {
      claude: { next: 0, failures: 0, last: 0, busy: false, waitingAuth: false, failedSig: null },
      grok: { next: 0, failures: 0, last: 0, busy: false },
      antigravity: { next: 0, failures: 0, last: 0, busy: false },
    };
    const providers = [
      ["claude", claudeUsage],
      ["grok", grokUsage],
      ["antigravity", antigravityUsage],
    ];

    const prev = shared("hub.usage") ?? {};
    let cleared = false;
    const clearedOut = { ...prev };
    const toRun = [];

    for (const [key, fetchFn] of providers) {
      if (only && key !== only) continue;
      const p = this.usageState[key];
      if (!this.settings.usage[key]) {
        if (clearedOut[key] !== null) { clearedOut[key] = null; cleared = true; }
        if (key === "claude") { p.waitingAuth = false; p.failedSig = null; }
        continue;
      }
      if (p.busy) continue;
      const ready = immediate || (forced ? now - p.last >= 3_000 : now >= p.next);
      if (!ready) continue;
      p.busy = true;
      p.last = now;
      p.next = now + USAGE_EVERY;
      toRun.push([key, fetchFn, p]);
    }

    if (cleared) setShared("hub.usage", clearedOut);
    if (!toRun.length) return;

    cx.spawn(async (cx) => {
      await cx.sleep(0);
      const results = await Promise.all(toRun.map(async ([key, fetchFn, p]) => {
        try {
          const windows = await fetchFn();
          p.failures = 0;
          if (key === "claude") { p.waitingAuth = false; p.failedSig = null; }
          return [key, { windows, at: Date.now(), error: null, errorTip: null, errorSoft: false }];
        } catch (e) {
          p.failures = Math.min(p.failures + 1, 8);
          p.next = Date.now() + backoff(p.failures, e?.retryAfter);
          if (key === "claude") {
            p.waitingAuth = Boolean(e?.auth);
            p.failedSig = e?.auth ? (e?.credSig ?? null) : null;
          }
          return [key, {
            error: String(e?.message ?? e).slice(0, 120),
            errorTip: e?.tip ? String(e.tip).slice(0, 240) : null,
            errorSoft: Boolean(e?.soft),
            isError: true,
          }];
        } finally {
          p.busy = false;
        }
      }));

      const latest = shared("hub.usage") ?? {};
      const out = { ...latest };
      for (const [key, res] of results) {
        if (!this.settings.usage[key]) { out[key] = null; continue; }
        if (res.isError) {
          out[key] = { ...(latest[key] ?? {}), error: res.error, errorTip: res.errorTip, errorSoft: res.errorSoft };
        } else {
          const prevEntry = latest[key];
          const unchanged = prevEntry && !prevEntry.error && !prevEntry.errorTip && !prevEntry.errorSoft
            && same(prevEntry.windows, res.windows);
          out[key] = unchanged ? prevEntry : res;
        }
      }
      if (!same(out, latest)) setShared("hub.usage", out);
      cx.notify();
    });
  }

  readSystem(cx) {
    const win = window();
    if (this.sampling || checking() || win?.visible === false) return;
    const now = Date.now();
    if (win?.active === false && this.lastSystemAt && now - this.lastSystemAt < SYSTEM_INACTIVE_MS) return;
    this.sampling = true;
    this.lastSystemAt = now;
    cx.spawn(async () => {
      const next = await sample().catch(() => null);
      this.sampling = false;
      const published = next ? { ...next, window: next.window ?? WINDOW } : null;
      const readingChanged = !same(published, this.system ?? null);
      if (readingChanged) {
        this.system = published;
        publishReading(published, { notify: !published });
      }
      if (published) {
        recordTelemetry(published, agents());
        if (Date.now() - this.telemetrySavedAt >= 60_000) {
          this.telemetrySavedAt = Date.now();
          try { localStorage.setItem("telemetry.v1", JSON.stringify(serializeTelemetry())); } catch {}
        }
      }
    });
  }

  async readSettings() {
    const { settings, error } = await loadSettings(this.settingsPath);
    this.settingsError = error;
    if (!same(settings, this.settings) || !shared("hub.settings")) { this.settings = settings; this.publishSettings(); }
  }

  publishSettings() {
    const next = { ...this.settings, file: this.settingsPath, fileError: this.settingsError ?? null };
    if (!same(next, shared("hub.settings"))) setShared("hub.settings", next);
  }

  tick(cx) {
    const st = this.settings, now = Date.now();
    cx.spawn(async () => { await this.readSettings(); });
    if (window()?.visible !== false) this.usage(cx);
    if (st.github.enabled && now - this.lastRun >= st.github.everyMin * 60_000) this.refresh(cx, false);
    const l = shared("hub.linear") ?? {};
    const linearStale = !Array.isArray(l.teams) || now - Math.max(l.at ?? 0, l.failedAt ?? 0, this.linearStarted ?? 0) >= st.linear.everyMin * 60_000;
    if (st.linear.enabled && !l.notConnected && linearStale) this.linear(cx);
    cx.notify();
  }

  // Linear's issues are kept in a local cache; what that has is shown while Linear is asked for the rest.
  linear(cx, forced = false) {
    if (this.linearBusy) return;
    this.linearBusy = true;
    this.linearStarted = Date.now();
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      let last = shared("hub.linear") ?? {};
      const read = (res) => ({ teams: res.teams, issues: res.issues, at: res.syncedAt, notConnected: false, error: null });
      const announceRunning = forced || !last.at || !Array.isArray(last.teams);
      if (announceRunning) publish("hub.linear", { ...last, running: true, error: null });
      try {
        if (!last.at) {
          const cached = await linearCacheSnapshot();
          if (cached.ok && !cached.notInitialized) publish("hub.linear", last = { ...read(cached), running: true });
        }
        const res = await linearCacheSync();
        if (res.notConnected) {
          publish("hub.linear", { ...last, running: false, notConnected: true, error: null, failedAt: Date.now() });
          return;
        }
        if (!res.ok) throw new Error(res.error);
        if (res.notInitialized) throw new Error("another sync is under way");
        const fresh = read(res);
        const unchanged = !announceRunning && !last.error && !last.notConnected
          && same(last.teams, fresh.teams) && same(last.issues, fresh.issues);
        if (!unchanged) publish("hub.linear", { ...fresh, running: false });
      } catch (e) {
        publish("hub.linear", { ...last, running: false, error: String(e?.message ?? e).slice(0, 160), failedAt: Date.now() });
      } finally {
        this.linearBusy = false;
        cx.notify();
      }
    });
  }

  // Refreshes items edited on GitHub in the local cache, and what is drawn from it. A repository's
  // edits go one batch at a time, so that an older answer never lands on top of a newer one.
  writeThrough({ repoName, repo, numbers }, cx, { redraw = true } = {}) {
    if (!repoName || checking()) return;
    const key = repoName.toLowerCase();
    const waiting = this.edited.get(key);
    const batch = waiting ?? { numbers: new Set(), redraw: false };
    for (const n of numbers) batch.numbers.add(n);
    batch.redraw ||= redraw;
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

  syncRequests(cx) {
    const up = shared("hub.settings.update");
    if (up?.at > this.handled.settings) {
      this.handled.settings = up.at;
      const next = patch(this.settings, up.patch);
      this.settings = next;
      this.publishSettings();
      if (up.patch?.usage) {
        const usagePatch = up.patch.usage;
        for (const [k, enabled] of Object.entries(usagePatch)) {
          if (enabled && this.usageState?.[k]) this.usageState[k].next = 0;
        }
        this.usage(cx, false, { immediate: true });
      }
      if (up.patch?.github && next.github.enabled) {
        this.refresh(cx, Boolean(up.patch.github.reviews));
      }
      if (up.patch?.linear?.enabled && next.linear.enabled) {
        this.linear(cx, true);
      }
      cx.spawn(async () => {
        try { await saveSettings(this.settingsPath, next); this.settingsError = null; }
        catch (e) { this.settingsError = String(e?.message ?? e); }
        this.publishSettings();
      });
    }
    const request = shared("hub.linear.request") ?? 0;
    if (request > this.handled.request) { this.handled.request = request; this.linear(cx, true); }
    const ghReq = shared("hub.github.request") ?? 0;
    if (ghReq > this.handled.githubRequest) { this.handled.githubRequest = ghReq; this.refresh(cx, true); }
    const ghMut = shared("hub.github.mutated");
    if (ghMut && typeof ghMut.at === "number" && ghMut.at > this.handled.githubMutated) {
      this.handled.githubMutated = ghMut.at;
      const nums = Array.isArray(ghMut.numbers) && ghMut.numbers.length ? ghMut.numbers : [ghMut.number];
      // An item that was only opened has nothing the panel didn't already take from `patch`.
      this.writeThrough({ repoName: ghMut.repoName, repo: ghMut.repo, numbers: nums }, cx, { redraw: !ghMut.fromLiveLoad });
    }
    const edited = shared("hub.github.edited");
    if (edited?.length) {
      setShared("hub.github.edited", []);
      for (const e of edited) this.writeThrough(e, cx);
    }
    const ureq = shared("hub.usage.request") ?? 0;
    if (ureq > this.handled.usage) { this.handled.usage = ureq; this.usage(cx, true); }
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
        const rv = await exec("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"], { cwd: repo, timeout: 15_000 }).catch(() => null);
        if (rv?.code === 0 && rv.stdout.trim()) slug = rv.stdout.trim();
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
                const scope = this.settings.github.reviews === "all" ? "--review-requested=@me" : "user-review-requested:@me";
                const r = await exec("gh", ["search", "prs", scope, "--state=open", "--json", "number,title,url,repository,author", "--limit", "20"], { timeout: 20_000 });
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
          && same(curGh.spaceRepos ?? {}, spaceRepos)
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
        this.error = reviewsError;
        for (const item of needsBackfill) {
          this.scheduleBackfill(item.slug, item.repo, cx);
        }
      } catch (e) {
        if (gen !== this.ghGen) return;
        const error = String(e?.message ?? e).slice(0, 120);
        this.error = error;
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

  syncSnippets(cx) {
    const blocked = new Set(agents().filter((a) => a.status === "blocked").map((a) => a.address));
    const stored = shared("hub.snippets") ?? {};
    const kept = Object.fromEntries(Object.entries(stored).filter(([k]) => blocked.has(k)));
    if (!same(kept, stored)) setShared("hub.snippets", kept);
    for (const address of blocked) {
      if (address in kept || this.reading.has(address)) continue;
      this.reading.add(address);
      cx.spawn(async () => {
        await cx.sleep(0);
        const r = await hc(["read", address, "--lines", "0"]).catch(() => null);
        this.reading.delete(address);
        if (r?.code === 0) setShared("hub.snippets", { ...(shared("hub.snippets") ?? {}), [address]: snippet(r.stdout) });
      });
    }
  }

  hint() {
    const mac = window()?.platform === "macos";
    const mod = { cmd: mac ? "⌘" : "Ctrl+", ctrl: mac ? "⌃" : "Ctrl+", shift: mac ? "⇧" : "Shift+", alt: mac ? "⌥" : "Alt+", option: mac ? "⌥" : "Alt+" };
    const b = keys().find((k) => k.section === "global" && k.action === "app.palette");
    const parts = b && b.keys.endsWith("--") ? [...b.keys.slice(0, -2).split("-"), "-"] : b?.keys.split("-");
    const key = parts && parts.map((p) => mod[p.toLowerCase()] ?? p.toUpperCase()).join("");
    return key ? `${key}  commands` : "commands";
  }

  render(cx) {
    this.syncSnippets(cx);
    this.syncRequests(cx);
    publishTerminals();
    if (this.prefix && Date.now() - this.prefix.at > 150 && !this.prefixHandle.is_focused()) {
      this.prefix = null;
    }
    const t = theme();
    const space = spaces().find((s) => s.active);
    const activeTab = space?.tabs?.find((tb) => tb.active);
    const zoomed = Boolean(activeTab?.zoomed);
    const prefixActive = Boolean(this.prefix);
    const list = agents();
    const needs = list.filter((a) => a.status === "blocked").length;
    const hint = this.hint();
    const label = (icon, text) => h_flex().gap(6).items_center().child(svg(`mods/workspace-chrome/${icon}.svg`).size(13)).child(text);
    return h_flex()
      .id("status-bar")
      .track_focus(this.prefixHandle)
      .on_key_down((ev, cx) => this.onPrefixKey(ev, cx))
      .size_full().px(14).gap(16).items_center().bg(t.chrome).border_t(1).border_color(prefixActive ? t.accent : t.border).text_size(11.8).text_color(t.muted)
      .child(label(space?.machine ? "server" : "monitor", space?.machine ?? "This computer"))
      .when(Boolean(space?.branch), (el) => el.child(label("branch", space.branch)))
      .child(h_flex().gap(6).items_center().child(div().size(6).rounded(3).bg(t.dim)).child(`${list.length} agents`)
        .when(needs > 0, (el) => el.child(div().text_color(t.blocked).child(`· ${needs} needs you`))))
      .child(
        h_flex().flex_1().min_w(0).gap(8).items_center().overflow_hidden()
          .when(prefixActive, (el) => el.child(
            h_flex().id("prefix-indicator").min_w(0).gap(8).items_center().cursor_pointer()
              .tooltip("Tmux prefix active — press a command key, repeat prefix to send it, or Esc to cancel")
              .on_click((_e, cx) => this.exitPrefix(cx, { restore: true }))
              .child(div().flex_none().px(6).py(1).rounded(4).bg(t.accent).text_color(t.accent_foreground).text_size(10.5).font_semibold().child("PREFIX"))
              .child(div().min_w(0).truncate().text_size(11).text_color(t.muted).child("h/v split · x close · z zoom · c/k/r/n/p tab · C/K/R/P/N space · ? help")),
          ))
          .when(zoomed, (el) => el.child(
            div().id("zoom-indicator").flex_none().px(6).py(1).rounded(4).bg(t.raised).border(1).border_color(t.accent).text_color(t.accent).text_size(10.5).font_semibold()
              .cursor_pointer().tooltip("Pane zoomed — click or press <prefix> z to unzoom")
              .on_click(() => run("pane.zoom"))
              .child("ZOOM"),
          )),
      )
      .child(div().id("palette").cursor_pointer().text_color(t.dim).hover((s) => s.text_color(t.foreground))
        .tooltip(`Command palette (${hint.replace(/\s+commands$/, "")})`)
        .on_click(() => run("app.palette")).child(hint));
  }
}
