// Status bar, and the layout's only fetcher: other cc-* mods read what it writes to shared state.

import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, agents, panes, focused, theme, run, exec, hc, keys, window, shared, setShared, home, appHome, notify, nextCommand, openOverlay, checking } from "herdr";
import * as fs from "fs/promises";
import { USAGE_EVERY, claudeUsage, antigravityUsage, backoff } from "./usage.js";
import { WINDOW, sample } from "./system.js";
import { withDefaults, patch, loadSettings, saveSettings, inHours } from "./settings.js";

const spaceCwd = globalThis[Symbol.for("herdr.spaceCwd.v1")] ??= new Map();

async function needsAuth(name) {
  try { return Object.keys(JSON.parse(await fs.readFile(`${home()}/.claude/mcp-needs-auth-cache.json`, "utf8"))).some((k) => k.includes(name)); }
  catch { return false; }
}

// Linear goes through the claude.ai connector in a headless claude run, fetching all open issues across all teams.
const LINEAR_TIMEOUT = 240_000;
const LINEAR_READ = ["ToolSearch", "mcp__claude_ai_Linear__list_issues", "mcp__claude_ai_Linear__get_issue", "mcp__claude_ai_Linear__list_teams", "mcp__claude_ai_Linear__get_user", "mcp__claude_ai_Linear__whoami"];
const LINEAR_WRITE = ["ToolSearch", "mcp__claude_ai_Linear__get_issue", "mcp__claude_ai_Linear__list_issue_statuses", "mcp__claude_ai_Linear__save_issue"];
const LINEAR_SCHEMA = JSON.stringify({
  type: "object", required: ["teams", "issues", "error", "connected"],
  properties: {
    error: { type: "string" }, connected: { type: "boolean" },
    teams: { type: "array", items: { type: "string" } },
    issues: { type: "array", items: { type: "object", required: ["identifier", "title", "team", "state", "stateType", "url"], properties: {
      identifier: { type: "string" }, title: { type: "string" }, team: { type: "string" },
      state: { type: "string" }, stateType: { type: "string" }, priority: { type: "number" },
      assignee: { type: "string" }, url: { type: "string" }, branchName: { type: "string" },
      description: { type: "string" }, cycle: { type: "string" }, project: { type: "string" } } } },
  },
});
const LINEAR_PROMPT = `List every open Linear issue across ALL teams in my workspace (every issue whose status type is NOT completed and NOT canceled, regardless of assignee — include unassigned issues and issues across every team).
Load the Linear tools with ToolSearch first: call list_teams, then call list_issues for each team (paginating if needed so no open issue is missed).
Return teams: array of all team names.
For each issue: identifier, title, team (team name), state (status name), stateType (backlog, unstarted, started or triage), priority number (0 none, 1 urgent, 2 high, 3 medium, 4 low), assignee (assignee display name, or "" if unassigned), url, gitBranchName as branchName, the first 600 characters of the description, cycle name, project name.
Read only: never create, change or comment on anything.
connected: false when no Linear tools are available or they say I need to sign in; then return empty lists.
If the Linear tools are there but keep failing, return empty lists and one short reason in error; otherwise error is "".`;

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
        author { login }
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
        labels(first:10) { nodes { name color } }
        comments { totalCount }
      }
    }
  }
}`;

function ago(ms) {
  const m = Math.floor((Date.now() - ms) / 60_000);
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : `${Math.floor(m / 60)}h ago`;
}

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

export default class CcStatus extends View {
  init(_props, cx) {
    this.roots = {};
    this.slugs = {};
    this.busy = false;
    this.lastRun = 0;
    this.reviewsAt = 0;
    this.error = null;
    this.reading = new Set();
    this.linearBusy = false;
    this.handled = {
      request: shared("cc.linear.request") ?? 0,
      move: shared("cc.linear.move")?.at ?? 0,
      githubRequest: shared("cc.github.request") ?? 0,
      usage: shared("cc.usage.request") ?? 0,
      settings: shared("cc.settings.update")?.at ?? 0,
    };
    this.settings = withDefaults({});
    this.settingsPath = `${appHome()}/command-center.json`;
    if (checking()) return;
    cx.spawn(async (cx) => {
      await this.readSettings();
      this.tick(cx);
      this.readSystem(cx);
    });
    cx.timer.every(60_000, (cx) => this.tick(cx));
    cx.timer.every((WINDOW + 1) * 1000, (cx) => this.readSystem(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "linear") this.linear(cx, true);
        if (c === "github") this.refresh(cx, true);
        if (c === "usage") this.usage(cx, true);
        if (c === "settings") openOverlay({ mod: "cc-settings", kind: "dialog", width: 640, height: 0.78 });
        cx.notify();
      }
    });
  }

  usage(cx, forced = false) {
    const now = Date.now();
    this.usageState ??= { next: 0, failures: 0, last: 0 };
    const u = this.usageState;
    if (this.usageBusy || (forced ? now - u.last < 15_000 : now < u.next)) return;
    this.usageBusy = true;
    u.last = now;
    u.next = now + USAGE_EVERY;
    cx.spawn(async (cx) => {
      const prev = shared("cc.usage") ?? {};
      const out = { ...prev };
      const tasks = [
        this.settings.usage.claude
          ? claudeUsage().then(
              (windows) => { out.claude = { windows, at: Date.now(), error: null }; u.failures = 0; },
              (e) => {
                u.failures = Math.min(u.failures + 1, 8);
                u.next = Date.now() + backoff(u.failures, e.retryAfter);
                out.claude = { ...(prev.claude ?? {}), error: String(e?.message ?? e).slice(0, 120) };
              }
            )
          : Promise.resolve().then(() => { out.claude = null; }),
        this.settings.usage.antigravity
          ? antigravityUsage().then(
              (windows) => { out.antigravity = { windows, at: Date.now(), error: null }; },
              (e) => { out.antigravity = { ...(prev.antigravity ?? {}), error: String(e?.message ?? e).slice(0, 120) }; }
            )
          : Promise.resolve().then(() => { out.antigravity = null; }),
      ];
      await Promise.all(tasks);
      if (!same(out, prev)) setShared("cc.usage", out);
      this.usageBusy = false;
      cx.notify();
    });
  }

  readSystem(cx) {
    if (this.sampling || checking() || window()?.visible === false) return;
    this.sampling = true;
    cx.spawn(async (cx) => {
      const next = await sample().catch(() => null);
      this.sampling = false;
      if (!same(next, this.system ?? null)) { this.system = next; cx.notify(); }
    });
  }

  async readSettings() {
    const { settings, error } = await loadSettings(this.settingsPath);
    this.settingsError = error;
    if (!same(settings, this.settings) || !shared("cc.settings")) { this.settings = settings; this.publishSettings(); }
  }

  publishSettings() {
    const next = { ...this.settings, roots: this.settings.repoRoots ?? this.autoRoots ?? [], file: this.settingsPath, fileError: this.settingsError ?? null };
    if (!same(next, shared("cc.settings"))) setShared("cc.settings", next);
  }

  async findAutoRoots() {
    const parents = new Set();
    for (const s of spaces()) {
      if (s.machine) continue;
      const tabIds = new Set(s.tabs.map((t) => t.id));
      for (const p of panes().filter((x) => tabIds.has(x.tab) && x.cwd)) {
        const repo = await this.repoOf(p.cwd);
        if (repo) parents.add(repo.replace(/\/[^/]+$/, ""));
      }
    }
    const roots = [...parents].sort();
    if (!same(roots, this.autoRoots)) { this.autoRoots = roots; this.publishSettings(); }
  }

  tick(cx) {
    const st = this.settings, now = Date.now(), hour = new Date().getHours();
    cx.spawn(async () => { await this.readSettings(); if (!st.repoRoots) await this.findAutoRoots(); });
    this.usage(cx);
    if (st.github.enabled && now - this.lastRun >= st.github.everyMin * 60_000) this.refresh(cx, false);
    const l = shared("cc.linear") ?? {};
    const linearStale = !Array.isArray(l.teams) || now - Math.max(l.at ?? 0, l.failedAt ?? 0, this.linearStarted ?? 0) >= st.linear.everyMin * 60_000;
    if (st.linear.enabled && !l.notConnected && inHours(hour, st.linear.hours) && linearStale) this.linear(cx);
    cx.notify();
  }

  claude(prompt, tools, extra, timeout, model = "haiku", budget = "0.5") {
    const dir = `${appHome()}/data/cc-claude`;
    return exec("mkdir", ["-p", dir]).then(() => exec("claude", [
      "-p", prompt, "--model", model, "--tools", "ToolSearch", "--allowedTools", tools.join(","),
      "--output-format", "json", "--no-session-persistence", "--max-budget-usd", budget, ...extra,
    ], { cwd: dir, timeout }));
  }

  linear(cx, forced = false) {
    if (this.linearBusy) return;
    this.linearBusy = true;
    this.linearStarted = Date.now();
    cx.spawn(async (cx) => {
      const prev = shared("cc.linear") ?? {};
      if (!forced && await needsAuth("Linear")) {
        setShared("cc.linear", { ...prev, running: false, notConnected: true, error: null, failedAt: Date.now() });
        this.linearBusy = false;
        return;
      }
      setShared("cc.linear", { ...prev, running: true });
      try {
        const r = await this.claude(LINEAR_PROMPT, LINEAR_READ, ["--json-schema", LINEAR_SCHEMA], LINEAR_TIMEOUT, this.settings.linear.model);
        const out = JSON.parse(r.stdout || "{}");
        const s = out.structured_output;
        if (!s) throw new Error(String(out.result || r.stderr || `claude exited ${r.code}`).split("\n")[0]);
        if (s.connected === false) setShared("cc.linear", { ...prev, running: false, notConnected: true, error: null, failedAt: Date.now() });
        else if (s.error) setShared("cc.linear", { ...prev, running: false, notConnected: false, error: s.error, failedAt: Date.now() });
        else setShared("cc.linear", { teams: s.teams ?? [], issues: s.issues ?? [], at: Date.now(), running: false, notConnected: false, error: null });
      } catch (e) {
        setShared("cc.linear", { ...prev, running: false, error: String(e?.message ?? e).slice(0, 160), failedAt: Date.now() });
      } finally {
        this.linearBusy = false;
        cx.notify();
      }
    });
  }

  moveToStarted(cx, identifier) {
    cx.spawn(async (cx) => {
      const prompt = `Move Linear issue ${identifier} to its team's "In Progress" state (or the team's first state of type started). Change nothing else: no comments, no other fields. Reply with one short sentence.`;
      const r = await this.claude(prompt, LINEAR_WRITE, [], 180_000).catch((e) => ({ code: 1, stdout: "", stderr: String(e) }));
      let ok = r.code === 0, text = "";
      try { const o = JSON.parse(r.stdout); ok = ok && !o.is_error; text = o.result ?? ""; } catch { ok = false; }
      notify({ title: ok ? `${identifier} moved to In Progress` : `Couldn't move ${identifier}`, body: ok ? undefined : (text || r.stderr || "").slice(0, 160), level: ok ? "success" : "warning" });
      this.linear(cx, true);
    });
  }

  syncRequests(cx) {
    const up = shared("cc.settings.update");
    if (up?.at > this.handled.settings) {
      this.handled.settings = up.at;
      const next = patch(this.settings, up.patch);
      cx.spawn(async () => {
        try { await saveSettings(this.settingsPath, next); this.settings = next; this.settingsError = null; }
        catch (e) { this.settingsError = String(e?.message ?? e); }
        this.publishSettings();
        if (!next.repoRoots) await this.findAutoRoots();
      });
    }
    const request = shared("cc.linear.request") ?? 0, move = shared("cc.linear.move");
    if (request > this.handled.request) { this.handled.request = request; this.linear(cx, true); }
    if (move?.at > this.handled.move) { this.handled.move = move.at; this.moveToStarted(cx, move.identifier); }
    const ghReq = shared("cc.github.request") ?? 0;
    if (ghReq > this.handled.githubRequest) { this.handled.githubRequest = ghReq; this.refresh(cx, true); }
    const ureq = shared("cc.usage.request") ?? 0;
    if (ureq > this.handled.usage) { this.handled.usage = ureq; this.usage(cx, true); }
  }

  async repoOf(cwd) {
    if (!cwd) return null;
    if (!(cwd in this.roots)) {
      const r = await exec("git", ["--no-optional-locks", "rev-parse", "--show-toplevel"], { cwd }).catch(() => null);
      this.roots[cwd] = r?.code === 0 ? r.stdout.trim() : null;
    }
    return this.roots[cwd];
  }

  async slugOf(repo) {
    if (!(repo in this.slugs)) {
      const r = await exec("git", ["--no-optional-locks", "remote", "get-url", "origin"], { cwd: repo }).catch(() => null);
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
    if (this.busy) return;
    this.busy = true;
    this.lastRun = Date.now();
    cx.spawn(async (cx) => {
      const prev = shared("cc.github") ?? {};
      setShared("cc.github", { ...prev, running: true });
      try {
        const { spaceRepos, targets } = await this.repoTargets();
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
              labels: (p.labels?.nodes ?? []).map((l) => ({ name: l.name, color: l.color ?? "" })),
              additions: Number(p.additions) || 0, deletions: Number(p.deletions) || 0,
              updatedAt: p.updatedAt ? Date.parse(p.updatedAt) : 0,
              review: p.reviewDecision ?? "",
              ...ciState(rollup),
            };
          });
          const issues = (issConn.nodes ?? []).map((i) => ({
            space: t.space, spaceName: t.spaceName, repo: t.repo, repoName: slug,
            number: i.number, title: i.title, url: i.url,
            author: i.author?.login ?? "",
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
          reviews = JSON.parse(r.stdout || "[]").map((x) => ({ number: x.number, title: x.title, url: x.url, repo: x.repository?.nameWithOwner ?? "", author: x.author?.login ?? "" }));
          this.reviewsAt = Date.now();
        }
        const next = { repos, spaceRepos, prs: allPrs, reviews, at: Date.now(), running: false, error: null };
        setShared("cc.github", next);
        this.error = null;
      } catch (e) {
        const error = String(e?.message ?? e).slice(0, 120);
        this.error = error;
        setShared("cc.github", { ...(shared("cc.github") ?? {}), running: false, error });
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  syncSnippets(cx) {
    const blocked = new Set(agents().filter((a) => a.status === "blocked").map((a) => a.address));
    const stored = shared("cc.snippets") ?? {};
    const kept = Object.fromEntries(Object.entries(stored).filter(([k]) => blocked.has(k)));
    if (!same(kept, stored)) setShared("cc.snippets", kept);
    for (const address of blocked) {
      if (address in kept || this.reading.has(address)) continue;
      this.reading.add(address);
      cx.spawn(async () => {
        const r = await hc(["read", address, "--lines", "0"]).catch(() => null);
        this.reading.delete(address);
        if (r?.code === 0) setShared("cc.snippets", { ...(shared("cc.snippets") ?? {}), [address]: snippet(r.stdout) });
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
    const t = theme();
    const space = spaces().find((s) => s.active);
    const list = agents();
    const needs = list.filter((a) => a.status === "blocked").length;
    const label = (icon, text) => h_flex().gap(6).items_center().child(svg(`mods/workspace-chrome/${icon}.svg`).size(13)).child(text);
    const gh = shared("cc.github") ?? {};
    const sync = this.error ? `GitHub: ${this.error}` : this.busy || gh.running ? "GitHub: checking…" : (gh.at || this.lastRun) ? `GitHub ${ago(gh.at || this.lastRun)}` : "GitHub";
    const lin = shared("cc.linear") ?? {};
    const linSync = lin.running ? "Linear: checking…" : lin.notConnected ? "Linear: not connected" : lin.error ? "Linear: failed" : lin.at ? `Linear ${ago(lin.at)}` : "Linear";
    const st = this.settings;
    const sys = this.system;
    const level = (hot, warm) => (hot ? t.blocked : warm ? t.working : t.muted);
    const meter = (id, name, value, color, tip) => h_flex().id(`sys-${id}`).gap(4).items_center().tooltip(tip)
      .child(div().text_size(10.5).text_color(t.dim).child(name))
      .child(div().min_w(24).text_color(color).child(`${value}%`));
    return h_flex().size_full().px(14).gap(16).items_center().bg(t.chrome).border_t(1).border_color(t.border).text_size(11.8).text_color(t.muted)
      .child(label(space?.machine ? "server" : "monitor", space?.machine ?? "This computer"))
      .when(Boolean(space?.branch), (el) => el.child(label("branch", space.branch)))
      .child(h_flex().gap(6).items_center().child(div().size(6).rounded(3).bg(t.dim)).child(`${list.length} agents`)
        .when(needs > 0, (el) => el.child(div().text_color(t.blocked).child(`· ${needs} needs you`))))
      .child(div().flex_1())
      .when(Boolean(sys), (el) => el
        .child(meter("cpu", "CPU", sys.cpu, level(sys.cpu >= 90, sys.cpu >= 70), `All cores, averaged over the last ${WINDOW} seconds`))
        .child(meter("ram", "RAM", sys.ram, level(sys.pressure >= 4, sys.pressure >= 2),
          `${sys.usedGb.toFixed(1)} of ${Math.round(sys.totalGb)} GB in use · memory pressure ${sys.pressure >= 4 ? "critical" : sys.pressure >= 2 ? "high" : "normal"}`)))
      .when(Boolean(sys), (el) => el.child(div().w(1).h(12).bg(t.border)))
      .when(st.linear.enabled, (el) => el.child(div().id("cc-linear-sync").cursor_pointer().text_color(lin.error || lin.notConnected ? t.blocked : t.dim).hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => { this.linear(cx, true); cx.notify(); }).child(linSync)))
      .when(st.github.enabled, (el) => el.child(div().id("cc-sync").cursor_pointer().text_color(this.error ? t.blocked : t.dim).hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => { this.refresh(cx, true); cx.notify(); }).child(sync)))
      .child(div().id("cc-settings").cursor_pointer().text_color(this.settingsError ? t.blocked : t.dim).hover((s) => s.text_color(t.foreground))
        .on_click(() => openOverlay({ mod: "cc-settings", kind: "dialog", width: 640, height: 0.78 }))
        .child(this.settingsError ? "Settings: file has an error" : "Settings"))
      .child(div().id("palette").cursor_pointer().text_color(t.dim).on_click(() => run("app.palette")).child(this.hint()));
  }
}
