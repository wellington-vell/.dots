// Status bar, and the layout's only fetcher: the other mods read what it writes to shared state.

import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, agents, panes, focused, theme, run, exec, hc, home, keys, window, shared, setShared, appHome, nextCommand, openOverlay, checking, notify } from "herdr";
import { USAGE_EVERY, claudeCredsSnapshot, claudeUsage, grokUsage, antigravityUsage, backoff } from "./usage.js";
import { WINDOW, sample } from "./system.js";
import { withDefaults, patch, loadSettings, saveSettings } from "./settings.js";
import { spaceCwd } from "./lib/workspace.js";

// Linear goes through the linear CLI (`linear api`), fetching all open issues across all teams.
const LINEAR_TIMEOUT = 30_000;
const LINEAR_SYNC_QUERY = `query($after: String) {
  teams(first: 100) { nodes { name } }
  issues(first: 100, after: $after, filter: { state: { type: { nin: ["completed", "canceled"] } } }) {
    pageInfo { hasNextPage endCursor }
    nodes {
      identifier title url branchName description priority
      team { name }
      state { name type }
      assignee { name displayName }
      cycle { name number }
      project { name }
    }
  }
}`;

const REVIEWS_EVERY = 5 * 60_000;
const GH_PAGE_SIZE = 30;
const FAILED = new Set(["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "ERROR", "STARTUP_FAILURE"]);

const GH_REPO_QUERY = `query($owner:String!, $name:String!, $first:Int!) {
  repository(owner:$owner, name:$name) {
    pullRequests(states:OPEN, first:$first, orderBy:{field:CREATED_AT, direction:DESC}) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
        number title url isDraft headRefName baseRefName additions deletions updatedAt reviewDecision
        stackEntry { position }
        stack { number size }
        author { login }
        assignees(first:10) { nodes { login } }
        reviewRequests(first:10) { nodes { requestedReviewer { ... on User { login } } } }
        labels(first:10) { nodes { name color } }
        commits(last:1) { nodes { commit { statusCheckRollup { contexts(first:50) { nodes {
          __typename
          ... on CheckRun { name status conclusion detailsUrl }
          ... on StatusContext { context state targetUrl }
        } } } } } }
      }
    }
    issues(states:OPEN, first:$first, orderBy:{field:CREATED_AT, direction:DESC}) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
        number title url updatedAt
        author { login }
        assignees(first:10) { nodes { login } }
        labels(first:10) { nodes { name color } }
        comments { totalCount }
      }
    }
  }
}`;

function ciState(rollup) {
  if (!rollup?.length) return { ci: "none", failed: [] };
  const failed = [];
  let pending = false;
  for (const c of rollup) {
    const result = (c.conclusion || c.state || "").toUpperCase();
    if (FAILED.has(result)) failed.push({ name: c.name || c.context || "check", url: c.detailsUrl || c.targetUrl || null });
    else if ((c.__typename === "CheckRun" && (c.status || "").toUpperCase() !== "COMPLETED") || result === "PENDING" || result === "EXPECTED") pending = true;
  }
  return { ci: failed.length ? "fail" : pending ? "pending" : "pass", failed };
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
    this.handled = {
      request: shared("hub.linear.request") ?? 0,
      githubRequest: shared("hub.github.request") ?? 0,
      usage: shared("hub.usage.request") ?? 0,
      settings: shared("hub.settings.update")?.at ?? 0,
    };
    this.settings = withDefaults({});
    this.settingsPath = `${appHome()}/hub.json`;
    if (checking()) return;
    cx.spawn(async (cx) => {
      await this.readSettings();
      this.tick(cx);
      this.readSystem(cx);
    });
    cx.timer.every(60_000, (cx) => this.tick(cx));
    cx.timer.every(10_000, (cx) => this.checkClaudeCreds(cx));
    cx.timer.every((WINDOW + 1) * 1000, (cx) => this.readSystem(cx));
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
        if (c === "nixos-rebuild") {
          const norm = (s) => String(s || "").replace(/\/+$/, "");
          const folder = `${norm(home())}/.dots`;
          const space = spaces().find((s) => !s.machine && (norm(s.folder) === folder || s.name === ".dots")) ?? null;
          run("tab.new", {
            name: "NixOS Rebuild",
            ...(space ? { space: space.id } : {}),
            folder,
            argv: [
              "bash",
              "-c",
              'printf "\\033[1;36m==> Pulling & rebuilding NixOS (.#$(hostname))...\\033[0m\\n" && git pull --ff-only && sudo nixos-rebuild switch --flake ".#$(hostname)"',
            ],
          });
        }
        if (c === "settings") openOverlay({ mod: "settings-dialog", kind: "dialog", width: 640, height: 0.78 });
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
          out[key] = res;
        }
      }
      if (!same(out, latest)) setShared("hub.usage", out);
      cx.notify();
    });
  }

  readSystem(cx) {
    if (this.sampling || checking() || window()?.visible === false) return;
    this.sampling = true;
    cx.spawn(async (cx) => {
      const next = await sample().catch(() => null);
      this.sampling = false;
      const published = next ? { ...next, window: WINDOW } : null;
      if (!same(published, this.system ?? null)) {
        this.system = published;
        setShared("hub.system", published);
        cx.notify();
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
    this.usage(cx);
    if (st.github.enabled && now - this.lastRun >= st.github.everyMin * 60_000) this.refresh(cx, false);
    const l = shared("hub.linear") ?? {};
    const linearStale = !Array.isArray(l.teams) || now - Math.max(l.at ?? 0, l.failedAt ?? 0, this.linearStarted ?? 0) >= st.linear.everyMin * 60_000;
    if (st.linear.enabled && !l.notConnected && linearStale) this.linear(cx);
    cx.notify();
  }

  linear(cx, _forced = false) {
    if (this.linearBusy) return;
    this.linearBusy = true;
    this.linearStarted = Date.now();
    cx.spawn(async (cx) => {
      const prev = shared("hub.linear") ?? {};
      setShared("hub.linear", { ...prev, running: true, error: null });
      try {
        let teams = [];
        const issues = [];
        let after = null;
        for (let page = 0; page < 20; page++) {
          const args = ["api", "--no-input"];
          if (after) args.push("--variables-json", JSON.stringify({ after }));
          args.push(LINEAR_SYNC_QUERY);
          const r = await exec("linear", args, { timeout: LINEAR_TIMEOUT });
          if (r.code === 4) {
            setShared("hub.linear", { ...prev, running: false, notConnected: true, error: null, failedAt: Date.now() });
            return;
          }
          if (r.code !== 0) {
            const msg = (r.stderr || r.stdout || `linear exited ${r.code}`).trim().split("\n")[0];
            throw new Error(msg);
          }
          const parsed = JSON.parse(r.stdout || "{}");
          if (parsed?.errors?.length) throw new Error(String(parsed.errors[0]?.message || "Linear API error").split("\n")[0]);
          const data = parsed?.data;
          if (!data) throw new Error("Empty response from linear api");
          if (page === 0) teams = (data.teams?.nodes ?? []).map((t) => t.name).filter(Boolean);
          const conn = data.issues ?? {};
          for (const n of conn.nodes ?? []) {
            issues.push({
              identifier: n.identifier ?? "",
              title: n.title ?? "",
              team: n.team?.name ?? "",
              state: n.state?.name ?? "",
              stateType: n.state?.type ?? "",
              priority: Number(n.priority) || 0,
              assignee: n.assignee?.name || n.assignee?.displayName || "",
              url: n.url ?? "",
              branchName: n.branchName ?? "",
              description: (n.description ?? "").slice(0, 600),
              cycle: n.cycle?.name || (n.cycle?.number != null ? `Cycle ${n.cycle.number}` : ""),
              project: n.project?.name ?? "",
            });
          }
          if (!conn.pageInfo?.hasNextPage || !conn.pageInfo?.endCursor) break;
          after = conn.pageInfo.endCursor;
        }
        setShared("hub.linear", { teams, issues, at: Date.now(), running: false, notConnected: false, error: null });
      } catch (e) {
        setShared("hub.linear", { ...prev, running: false, error: String(e?.message ?? e).slice(0, 160), failedAt: Date.now() });
      } finally {
        this.linearBusy = false;
        cx.notify();
      }
    });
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
    const ureq = shared("hub.usage.request") ?? 0;
    if (ureq > this.handled.usage) { this.handled.usage = ureq; this.usage(cx, true); }
  }

  async repoOf(cwd) {
    if (!cwd) return null;
    if (!(cwd in this.roots)) {
      const r = await exec("git", ["--no-optional-locks", "rev-parse", "--show-toplevel"], { cwd, timeout: 8_000 }).catch(() => null);
      this.roots[cwd] = r?.code === 0 ? r.stdout.trim() : null;
    }
    return this.roots[cwd];
  }

  async slugOf(repo) {
    if (!(repo in this.slugs)) {
      const r = await exec("git", ["--no-optional-locks", "remote", "get-url", "origin"], { cwd: repo, timeout: 8_000 }).catch(() => null);
      let slug = r?.code === 0 ? parseGithubSlug(r.stdout) : null;
      if (!slug) {
        const rv = await exec("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"], { cwd: repo, timeout: 15_000 }).catch(() => null);
        if (rv?.code === 0 && rv.stdout.trim()) slug = rv.stdout.trim();
      }
      this.slugs[repo] = slug;
    }
    return this.slugs[repo];
  }

  // One repo target per open local space (active space first, using live pane cwds before space.folder).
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
        if (fp?.cwd) candidates.push(fp.cwd);
      }
      if (s.active && f?.cwd) candidates.push(f.cwd);
      for (const p of allPanes) if (tabIds.has(p.tab) && p.cwd) candidates.push(p.cwd);
      if (spaceCwd.get(s.id)) candidates.push(spaceCwd.get(s.id));
      if (s.folder) candidates.push(s.folder);
      let repo = null;
      for (const cwd of [...new Set(candidates)]) {
        repo = await this.repoOf(cwd);
        if (repo) break;
      }
      if (!repo) continue;
      spaceRepos[s.id] = repo;
      if (!byRepo.has(repo)) byRepo.set(repo, { repo, space: s.id, spaceName: s.name });
    }
    return { spaceRepos, targets: [...byRepo.values()] };
  }

  refresh(cx, forceReviews) {
    if (this.busy && Date.now() - this.lastRun < 90_000) {
      if (forceReviews) this.refreshQueued = true;
      return;
    }
    this.busy = true;
    const gen = ++this.ghGen;
    this.lastRun = Date.now();
    cx.spawn(async (cx) => {
      const prev = shared("hub.github") ?? {};
      setShared("hub.github", { ...prev, running: true });
      try {
        const { spaceRepos, targets } = await this.repoTargets();
        if (gen !== this.ghGen) return;
        const repos = {};
        const allPrs = [];

        await Promise.all(targets.map(async (t) => {
          const slug = await this.slugOf(t.repo);
          if (!slug) {
            repos[t.repo] = { repo: t.repo, name: null, prs: [], issues: [], prTotal: 0, issueTotal: 0, prPageInfo: null, issuePageInfo: null, pageSize: GH_PAGE_SIZE, error: "No GitHub remote found" };
            return;
          }
          const [owner, name] = slug.split("/");
          const gqlRes = await exec("gh", [
            "api", "graphql",
            "-f", `owner=${owner}`,
            "-f", `name=${name}`,
            "-F", `first=${GH_PAGE_SIZE}`,
            "-f", `query=${GH_REPO_QUERY}`,
          ], { cwd: t.repo, timeout: 30_000 }).catch((e) => ({ code: 1, stderr: String(e), stdout: "" }));

          if (gqlRes.code !== 0) {
            const err = (gqlRes.stderr || "gh api graphql failed").trim().split("\n")[0].slice(0, 140);
            repos[t.repo] = { repo: t.repo, name: slug, prs: [], issues: [], prTotal: 0, issueTotal: 0, prPageInfo: null, issuePageInfo: null, pageSize: GH_PAGE_SIZE, error: err };
            return;
          }

          const parsed = JSON.parse(gqlRes.stdout || "{}");
          const repoData = parsed?.data?.repository;
          if (!repoData) {
            const err = (parsed?.errors?.[0]?.message || "Repository not found").slice(0, 140);
            repos[t.repo] = { repo: t.repo, name: slug, prs: [], issues: [], prTotal: 0, issueTotal: 0, prPageInfo: null, issuePageInfo: null, pageSize: GH_PAGE_SIZE, error: err };
            return;
          }

          const prConn = repoData.pullRequests ?? {};
          const issConn = repoData.issues ?? {};
          const prs = (prConn.nodes ?? []).map((p) => {
            const rollup = p.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? [];
            return {
              space: t.space, spaceName: t.spaceName, repo: t.repo, repoName: slug,
              number: p.number, title: p.title, url: p.url, draft: Boolean(p.isDraft),
              branch: p.headRefName ?? "", base: p.baseRefName ?? "",
              author: p.author?.login ?? "",
              assignees: (p.assignees?.nodes ?? []).map((u) => u?.login).filter(Boolean),
              reviewRequests: (p.reviewRequests?.nodes ?? []).map((r) => r?.requestedReviewer?.login).filter(Boolean),
              labels: (p.labels?.nodes ?? []).map((l) => ({ name: l.name, color: l.color ?? "" })),
              additions: Number(p.additions) || 0, deletions: Number(p.deletions) || 0,
              updatedAt: p.updatedAt ? Date.parse(p.updatedAt) : 0,
              review: p.reviewDecision ?? "",
              stack: p.stack?.size ? { number: Number(p.stack.number || 0), size: Number(p.stack.size), position: Number(p.stackEntry?.position || 0) } : null,
              ...ciState(rollup),
            };
          });
          const issues = (issConn.nodes ?? []).map((i) => ({
            space: t.space, spaceName: t.spaceName, repo: t.repo, repoName: slug,
            number: i.number, title: i.title, url: i.url,
            author: i.author?.login ?? "",
            assignees: (i.assignees?.nodes ?? []).map((u) => u?.login).filter(Boolean),
            labels: (i.labels?.nodes ?? []).map((l) => ({ name: l.name, color: l.color ?? "" })),
            comments: Number(i.comments?.totalCount) || 0,
            updatedAt: i.updatedAt ? Date.parse(i.updatedAt) : 0,
          }));

          repos[t.repo] = {
            repo: t.repo,
            name: slug,
            prs,
            issues,
            prTotal: Number(prConn.totalCount) || prs.length,
            issueTotal: Number(issConn.totalCount) || issues.length,
            prPageInfo: {
              hasNextPage: Boolean(prConn.pageInfo?.hasNextPage),
              endCursor: prConn.pageInfo?.endCursor ?? null,
            },
            issuePageInfo: {
              hasNextPage: Boolean(issConn.pageInfo?.hasNextPage),
              endCursor: issConn.pageInfo?.endCursor ?? null,
            },
            pageSize: GH_PAGE_SIZE,
            error: null,
          };
          allPrs.push(...prs);
        }));

        let reviews = prev.reviews ?? [];
        if (forceReviews || Date.now() - this.reviewsAt >= REVIEWS_EVERY) {
          const scope = this.settings.github.reviews === "all" ? "--review-requested=@me" : "user-review-requested:@me";
          const r = await exec("gh", ["search", "prs", scope, "--state=open", "--json", "number,title,url,repository,author", "--limit", "20"], { timeout: 20_000 });
          if (r.code !== 0) throw new Error(r.stderr.trim().split("\n")[0] || "gh search failed");
          const repoBySlug = new Map(Object.values(repos).filter((x) => x.name).map((x) => [x.name.toLowerCase(), x.repo]));
          reviews = JSON.parse(r.stdout || "[]").map((x) => {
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
        if (gen !== this.ghGen) return;
        const next = { repos, spaceRepos, prs: allPrs, reviews, at: Date.now(), running: false, error: null };
        setShared("hub.github", next);
        this.error = null;
      } catch (e) {
        if (gen !== this.ghGen) return;
        const error = String(e?.message ?? e).slice(0, 120);
        this.error = error;
        setShared("hub.github", { ...(shared("hub.github") ?? {}), running: false, error });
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
        .tooltip(`Command palette (${this.hint().replace(/\s+commands$/, "")})`)
        .on_click(() => run("app.palette")).child(this.hint()));
  }
}
