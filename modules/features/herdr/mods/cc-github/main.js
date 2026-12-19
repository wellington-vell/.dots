// GitHub PRs and Issues panel for the active space's repository, with GitHub-style filter input,
// context-aware auto-suggest (qualifiers, labels, users, milestones, branches), and full cursor pagination.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, InputState, Input } from "gpui-base";
import { spaces, panes, focused, shared, setShared, theme, run, exec, knownAgents, checking } from "herdr";
import {
  DEFAULT_QUERY,
  GH_META_QUERY,
  GH_PR_PAGE_QUERY,
  GH_ISSUE_PAGE_QUERY,
  GH_SEARCH_QUERY,
  normalizeQuery,
  isDefaultOpenQuery,
  buildSearchQuery,
  getSuggestions,
  applySuggestion,
} from "./filter.js";

const spaceCwd = globalThis[Symbol.for("herdr.spaceCwd.v1")] ??= new Map();
const ghTabs = globalThis[Symbol.for("herdr.ghTabs.v1")] ??= new Map();
const FAILED = new Set(["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "ERROR", "STARTUP_FAILURE"]);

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

function mapPrNode(p, space, entry) {
  const rollup = p.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? [];
  return {
    kind: "pr",
    space: space?.id ?? "", spaceName: space?.name ?? "", repo: entry.repo, repoName: entry.name,
    number: p.number, title: p.title, url: p.url,
    state: String(p.state || "OPEN").toUpperCase(),
    draft: Boolean(p.isDraft),
    branch: p.headRefName ?? "", base: p.baseRefName ?? "",
    author: p.author?.login ?? "",
    labels: (p.labels?.nodes ?? []).map((l) => ({ name: l.name, color: l.color ?? "" })),
    additions: Number(p.additions) || 0, deletions: Number(p.deletions) || 0,
    updatedAt: p.updatedAt ? Date.parse(p.updatedAt) : 0,
    review: p.reviewDecision ?? "",
    ...ciState(rollup),
  };
}

function mapIssueNode(i, space, entry) {
  return {
    kind: "issue",
    space: space?.id ?? "", spaceName: space?.name ?? "", repo: entry.repo, repoName: entry.name,
    number: i.number, title: i.title, url: i.url,
    state: String(i.state || "OPEN").toUpperCase(),
    author: i.author?.login ?? "",
    labels: (i.labels?.nodes ?? []).map((l) => ({ name: l.name, color: l.color ?? "" })),
    comments: Number(i.comments?.totalCount) || 0,
    updatedAt: i.updatedAt ? Date.parse(i.updatedAt) : 0,
  };
}

function openGhTab(kind, item) {
  const space = spaces().find((s) => s.active);
  const spaceTabs = space?.tabs ?? [];
  const repoName = item.repoName || "";
  const tabKey = `${space?.id ?? ""}:${repoName}:${kind}:${item.number}`;
  const existingId = ghTabs.get(tabKey);
  if (existingId && spaceTabs.some((t) => t.id === existingId)) {
    run("tab.select", { id: existingId });
    return;
  }
  const name = `#${item.number} · ${String(item.title || "").slice(0, 22)}`;
  const allPanes = panes();
  const byName = spaceTabs.find((t) => t.name === name && allPanes.some((p) => p.tab === t.id && p.mod === "cc-gh-view"));
  if (byName) {
    ghTabs.set(tabKey, byName.id);
    run("tab.select", { id: byName.id });
    return;
  }
  run("tab.new", {
    name,
    space: space?.id,
    mod: "cc-gh-view",
    props: { kind, repo: item.repo || null, repoName, number: item.number, title: item.title, url: item.url },
  });
}

function ago(ms) {
  if (!ms) return "";
  const m = Math.floor((Date.now() - ms) / 60_000);
  return m < 1 ? "now" : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
}

function activeCwd(space) {
  const f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const tabIds = new Set((space?.tabs ?? []).map((t) => t.id));
  const spacePaneCwd = panes().find((p) => tabIds.has(p.tab) && p.cwd)?.cwd;
  const liveCwd = pane?.cwd || f?.cwd || spacePaneCwd;
  if (space?.id && liveCwd) spaceCwd.set(space.id, liveCwd);
  return liveCwd || (space?.id ? spaceCwd.get(space.id) : null) || space?.folder || null;
}

function repoForSpace(gh, space) {
  const repos = gh?.repos ?? {};
  const cwd = activeCwd(space);
  if (cwd) {
    let best = null;
    for (const [root, entry] of Object.entries(repos)) {
      if ((cwd === root || cwd.startsWith(`${root}/`)) && (!best || root.length > best.repo.length)) {
        best = entry;
      }
    }
    return best;
  }
  const mapped = space?.id ? gh?.spaceRepos?.[space.id] : null;
  return mapped && repos[mapped] ? repos[mapped] : null;
}

const openUrl = (url) => url && exec("xdg-open", [url]);

export default class GitHub extends View {
  init(_props, cx) {
    const savedTab = localStorage.getItem("filter");
    this.tab = savedTab === "issues" ? "issues" : "prs";
    this.claude = ["claude"];
    this.lastAsked = 0;
    this.handle = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    // Per-repo pagination & search cache keyed by entry.repo
    this.cache = new Map();
    // Per-repo autocomplete metadata (labels, assignableUsers, milestones, branches, viewer)
    this.meta = new Map();
    this.metaLoading = new Set();

    // Per-tab filter queries (trailing space lets auto-suggest show qualifiers immediately on focus)
    this.draft = { prs: `${DEFAULT_QUERY} `, issues: `${DEFAULT_QUERY} ` };
    this.applied = { prs: DEFAULT_QUERY, issues: DEFAULT_QUERY };

    this.inputFocused = false;
    this.suggestOpen = false;
    this.suggestIdx = 0;
    this.suggestPicked = false;
    this._lastEntry = null;
    this._lastSpace = null;
    this._lastState = null;
    this._lastSug = { tok: null, items: [] };

    this.input = InputState.new({
      value: this.draft[this.tab],
      placeholder: "Filter (e.g. is:open author:@me label:bug)…",
    });
    this.input.on("focus", (_e, cx) => {
      this.inputFocused = true;
      this.suggestOpen = true;
      this.suggestIdx = 0;
      this.suggestPicked = false;
      cx.notify();
    });
    this.input.on("blur", (_e, cx) => {
      this.inputFocused = false;
      cx.timer.after(140, (cx) => {
        if (!this.inputFocused) {
          this.suggestOpen = false;
          this.suggestPicked = false;
          cx.notify();
        }
      });
    });
    this.input.on("change", (_e, cx) => {
      this.draft[this.tab] = this.input.value();
      this.suggestOpen = true;
      this.suggestIdx = 0;
      this.suggestPicked = false;
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => {
      const sug = this.computeSuggestions();
      if (this.suggestOpen && this.suggestPicked && sug.items[this.suggestIdx]) {
        this.acceptSuggestion(sug.tok, sug.items[this.suggestIdx], false, cx);
        return;
      }
      this.suggestOpen = false;
      this.suggestPicked = false;
      this.applyFilter(cx);
    });

    if (checking()) return;
    cx.timer.every(60_000, (cx) => cx.notify());
    cx.spawn(async () => {
      const found = (await knownAgents().catch(() => [])).find((a) => a.key === "claude");
      if (found?.run?.length) this.claude = found.run;
    });
  }

  effectiveMeta(entry) {
    const fetched = entry?.name ? this.meta.get(entry.name) : null;
    const labelMap = new Map();
    const userMap = new Map();
    const branchSet = new Set();
    for (const l of fetched?.labels ?? []) labelMap.set(l.name.toLowerCase(), l);
    for (const u of fetched?.users ?? []) userMap.set(u.login.toLowerCase(), u);
    for (const b of fetched?.branches ?? []) branchSet.add(b);
    for (const p of entry?.prs ?? []) {
      if (p.author && !userMap.has(p.author.toLowerCase())) userMap.set(p.author.toLowerCase(), { login: p.author, name: "" });
      if (p.branch) branchSet.add(p.branch);
      if (p.base) branchSet.add(p.base);
      for (const l of p.labels ?? []) if (!labelMap.has(l.name.toLowerCase())) labelMap.set(l.name.toLowerCase(), l);
    }
    for (const i of entry?.issues ?? []) {
      if (i.author && !userMap.has(i.author.toLowerCase())) userMap.set(i.author.toLowerCase(), { login: i.author, name: "" });
      for (const l of i.labels ?? []) if (!labelMap.has(l.name.toLowerCase())) labelMap.set(l.name.toLowerCase(), l);
    }
    return {
      viewer: fetched?.viewer ?? "",
      labels: [...labelMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
      users: [...userMap.values()].sort((a, b) => a.login.localeCompare(b.login)),
      milestones: fetched?.milestones ?? [],
      branches: [...branchSet].sort(),
    };
  }

  ensureMeta(entry, cx) {
    const slug = entry?.name;
    if (!slug || this.meta.has(slug) || this.metaLoading.has(slug) || checking()) return;
    const [owner, name] = slug.split("/");
    if (!owner || !name) return;
    this.metaLoading.add(slug);
    cx.spawn(async (cx) => {
      try {
        const res = await exec("gh", [
          "api", "graphql",
          "-f", `owner=${owner}`,
          "-f", `name=${name}`,
          "-f", `query=${GH_META_QUERY}`,
        ], { cwd: entry.repo, timeout: 20_000 });
        if (res.code === 0) {
          const data = JSON.parse(res.stdout || "{}")?.data;
          const r = data?.repository;
          if (r) {
            this.meta.set(slug, {
              viewer: data?.viewer?.login ?? "",
              labels: (r.labels?.nodes ?? []).map((l) => ({ name: l.name, color: l.color ?? "" })),
              users: (r.assignableUsers?.nodes ?? []).map((u) => ({ login: u.login, name: u.name ?? "" })),
              milestones: (r.milestones?.nodes ?? []).map((m) => ({ title: m.title })),
              branches: (r.refs?.nodes ?? []).map((b) => b.name),
            });
            cx.notify();
          }
        }
      } catch {} finally {
        this.metaLoading.delete(slug);
      }
    });
  }

  computeSuggestions() {
    const text = this.draft[this.tab] ?? "";
    let cursor = text.length;
    try {
      const sel = this.input.selected_range();
      if (sel && Number.isFinite(sel.end)) cursor = sel.end;
    } catch {}
    return getSuggestions(text, cursor, this.tab, this.effectiveMeta(this._lastEntry));
  }

  acceptSuggestion(tok, item, autoRun, cx) {
    if (!tok || !item) return;
    const cur = this.draft[this.tab] ?? "";
    const { text, cursor } = applySuggestion(cur, tok, item);
    this.draft[this.tab] = text;
    this.input.set_value(text);
    try { this.input.set_selected_range({ start: cursor, end: cursor }); } catch {}
    this.input.focus();
    this.inputFocused = true;
    this.suggestIdx = 0;
    this.suggestPicked = false;
    this.suggestOpen = !autoRun || !item.complete;
    if (autoRun && item.complete) {
      this.applyFilter(cx);
    } else {
      cx.notify();
    }
  }

  switchTab(nextTab, cx) {
    if (nextTab === this.tab) return;
    this.draft[this.tab] = this.input.value();
    this.tab = nextTab;
    localStorage.setItem("filter", nextTab);
    const val = this.draft[nextTab];
    this.input.set_value(val);
    try { this.input.set_selected_range({ start: val.length, end: val.length }); } catch {}
    this.suggestOpen = false;
    this.suggestIdx = 0;
    this.suggestPicked = false;
    this.scroll.scroll_to_item(0);
    // If the destination tab has an active non-default search not yet fetched for the current repo, trigger it.
    if (!isDefaultOpenQuery(this.applied[nextTab]) && this._lastEntry && this._lastState) {
      this.ensureSearchLoaded(this._lastEntry, this._lastState, this._lastSpace, cx);
    }
    cx.notify();
  }

  resetFilter(cx) {
    this.draft[this.tab] = `${DEFAULT_QUERY} `;
    this.applied[this.tab] = DEFAULT_QUERY;
    this.input.set_value(this.draft[this.tab]);
    try { this.input.set_selected_range({ start: this.draft[this.tab].length, end: this.draft[this.tab].length }); } catch {}
    this.suggestOpen = false;
    this.suggestIdx = 0;
    this.suggestPicked = false;
    if (this._lastState) {
      this._lastState.page[this.tab] = 1;
      this._lastState.error = null;
    }
    this.scroll.scroll_to_item(0);
    cx.notify();
  }

  applyFilter(cx) {
    const q = normalizeQuery(this.input.value());
    this.applied[this.tab] = q;
    this.draft[this.tab] = q ? `${q} ` : "";
    if (this._lastState) {
      this._lastState.error = null;
      this._lastState.page[this.tab] = 1;
    }
    this.scroll.scroll_to_item(0);
    if (!isDefaultOpenQuery(q) && this._lastEntry && this._lastState) {
      this.fetchSearchPage(1, q, this._lastEntry, this._lastState, this._lastSpace, cx);
    } else {
      cx.notify();
    }
  }

  getRepoState(entry, syncAt) {
    if (!entry?.repo) return null;
    const key = entry.repo;
    const prev = this.cache.get(key);
    const pageSize = Number(entry.pageSize) || 30;
    const prList = entry.prs ?? [];
    const issList = entry.issues ?? [];
    const prTotal = Number.isFinite(Number(entry.prTotal)) ? Number(entry.prTotal) : prList.length;
    const issTotal = Number.isFinite(Number(entry.issueTotal)) ? Number(entry.issueTotal) : issList.length;

    if (!prev || prev.syncAt !== syncAt) {
      const state = {
        syncAt,
        pageSize,
        page: { prs: 1, issues: 1 },
        pr: {
          pages: [prList],
          cursors: [null, entry.prPageInfo?.endCursor ?? null],
          hasMore: Boolean(entry.prPageInfo?.hasNextPage),
          total: prTotal,
        },
        issue: {
          pages: [issList],
          cursors: [null, entry.issuePageInfo?.endCursor ?? null],
          hasMore: Boolean(entry.issuePageInfo?.hasNextPage),
          total: issTotal,
        },
        // Map<searchKey, { pages, cursors, hasMore, total, page, loadingPage, error }>
        searches: new Map(),
        loadingPage: null,
        error: null,
      };
      this.cache.set(key, state);
      return state;
    }
    return prev;
  }

  ensureSearchLoaded(entry, state, space, cx) {
    const q = this.applied[this.tab];
    if (isDefaultOpenQuery(q) || !entry?.name) return;
    const fullQ = buildSearchQuery(entry.name, this.tab, q);
    const sKey = `${this.tab}:${fullQ}`;
    if (!state.searches.has(sKey)) {
      this.fetchSearchPage(1, q, entry, state, space, cx);
    }
  }

  fetchSearchPage(targetPage, rawQuery, entry, state, space, cx) {
    if (!entry?.name || !state) return;
    const tab = this.tab;
    const fullQ = buildSearchQuery(entry.name, tab, rawQuery);
    const sKey = `${tab}:${fullQ}`;
    let bucket = state.searches.get(sKey);
    if (!bucket) {
      bucket = { pages: [], cursors: [null], hasMore: true, total: 0, page: 1, loadingPage: null, error: null };
      state.searches.set(sKey, bucket);
    }
    if (bucket.loadingPage !== null) return;
    const page = Math.max(1, targetPage);

    if (page <= bucket.pages.length) {
      bucket.page = page;
      bucket.error = null;
      this.scroll.scroll_to_item(0);
      cx.notify();
      return;
    }
    if (!bucket.hasMore) return;

    bucket.loadingPage = page;
    bucket.error = null;
    const syncAt = state.syncAt;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        while (state.syncAt === syncAt && bucket.pages.length < page && bucket.hasMore) {
          const after = bucket.cursors[bucket.pages.length];
          const args = [
            "api", "graphql",
            "-f", `q=${fullQ}`,
            "-F", `first=${state.pageSize}`,
            "-f", `query=${GH_SEARCH_QUERY}`,
          ];
          if (after) args.push("-f", `after=${after}`);
          const res = await exec("gh", args, { cwd: entry.repo, timeout: 25_000 });
          if (res.code !== 0) throw new Error((res.stderr || "gh search failed").trim().split("\n")[0]);
          const parsed = JSON.parse(res.stdout || "{}");
          const s = parsed?.data?.search;
          if (!s) throw new Error(parsed?.errors?.[0]?.message || "Empty search response");

          const items = (s.nodes ?? []).filter(Boolean).map((n) =>
            n.__typename === "PullRequest" ? mapPrNode(n, space, entry) : mapIssueNode(n, space, entry)
          );
          bucket.pages.push(items);
          bucket.cursors[bucket.pages.length] = s.pageInfo?.endCursor ?? null;
          bucket.hasMore = Boolean(s.pageInfo?.hasNextPage);
          bucket.total = Number(s.issueCount) || 0;
        }
        if (state.syncAt !== syncAt) return;
        bucket.page = Math.min(page, Math.max(1, bucket.pages.length));
        this.scroll.scroll_to_item(0);
      } catch (e) {
        if (state.syncAt === syncAt) bucket.error = String(e?.message ?? e).slice(0, 140);
      } finally {
        if (state.syncAt === syncAt) {
          bucket.loadingPage = null;
          cx.notify();
        }
      }
    });
  }

  async fetchBucketNext(kind, entry, state, space) {
    const bucket = state[kind];
    if (!bucket || !bucket.hasMore) return false;
    const cursor = bucket.cursors[bucket.pages.length];
    if (!cursor || !entry.name) return false;
    const [owner, name] = entry.name.split("/");
    const query = kind === "pr" ? GH_PR_PAGE_QUERY : GH_ISSUE_PAGE_QUERY;
    const res = await exec("gh", [
      "api", "graphql",
      "-f", `owner=${owner}`,
      "-f", `name=${name}`,
      "-F", `first=${state.pageSize}`,
      "-f", `after=${cursor}`,
      "-f", `query=${query}`,
    ], { cwd: entry.repo, timeout: 25_000 });
    if (res.code !== 0) throw new Error((res.stderr || "gh api graphql failed").trim().split("\n")[0]);
    const parsed = JSON.parse(res.stdout || "{}");
    const conn = kind === "pr" ? parsed?.data?.repository?.pullRequests : parsed?.data?.repository?.issues;
    if (!conn) throw new Error(parsed?.errors?.[0]?.message || "Empty GitHub response");

    const items = kind === "pr"
      ? (conn.nodes ?? []).map((p) => mapPrNode(p, space, entry))
      : (conn.nodes ?? []).map((i) => mapIssueNode(i, space, entry));

    bucket.pages.push(items);
    bucket.cursors[bucket.pages.length] = conn.pageInfo?.endCursor ?? null;
    bucket.hasMore = Boolean(conn.pageInfo?.hasNextPage);
    if (Number.isFinite(Number(conn.totalCount))) bucket.total = Number(conn.totalCount);
    return true;
  }

  goToPage(targetPage, entry, state, space, cx) {
    if (!state) return;
    const appliedQ = this.applied[this.tab];
    if (!isDefaultOpenQuery(appliedQ)) {
      this.fetchSearchPage(targetPage, appliedQ, entry, state, space, cx);
      return;
    }

    if (state.loadingPage !== null) return;
    const kind = this.tab === "prs" ? "pr" : "issue";
    const bucket = state[kind];
    const page = Math.max(1, targetPage);

    if (page <= bucket.pages.length) {
      state.page[this.tab] = page;
      state.error = null;
      this.scroll.scroll_to_item(0);
      cx.notify();
      return;
    }
    if (!bucket.hasMore) return;

    state.loadingPage = page;
    state.error = null;
    const syncAt = state.syncAt;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        while (state.syncAt === syncAt && bucket.pages.length < page && bucket.hasMore) {
          const ok = await this.fetchBucketNext(kind, entry, state, space);
          if (!ok) break;
        }
        if (state.syncAt !== syncAt) return;
        state.page[this.tab] = Math.min(page, Math.max(1, bucket.pages.length));
        this.scroll.scroll_to_item(0);
      } catch (e) {
        if (state.syncAt === syncAt) state.error = String(e?.message ?? e).slice(0, 120);
      } finally {
        if (state.syncAt === syncAt) {
          state.loadingPage = null;
          cx.notify();
        }
      }
    });
  }

  fixCi(p) {
    const failed = p.failed?.[0];
    run("tab.new", { space: p.space, name: `fix CI #${p.number}`, folder: p.repo, argv: this.claude, task: `/fix-ci ${failed?.url ?? p.url}` });
  }

  render(cx) {
    const t = theme();
    const space = spaces().find((s) => s.active);
    const gh = shared("cc.github") ?? {};
    const entry = repoForSpace(gh, space);
    const state = this.getRepoState(entry, gh.at ?? 0);
    this._lastEntry = entry;
    this._lastSpace = space;
    this._lastState = state;
    if (entry) this.ensureMeta(entry, cx);

    const pageSize = state?.pageSize ?? 30;
    const prTotal = state?.pr.total ?? 0;
    const issTotal = state?.issue.total ?? 0;
    const appliedQ = this.applied[this.tab];
    const isFiltered = !isDefaultOpenQuery(appliedQ);

    if (isFiltered && entry && state) {
      const sKey = `${this.tab}:${buildSearchQuery(entry.name, this.tab, appliedQ)}`;
      if (!state.searches.has(sKey) && !checking()) {
        this.fetchSearchPage(1, appliedQ, entry, state, space, cx);
      }
    }

    let items = [];
    let activeTotal = this.tab === "prs" ? prTotal : issTotal;
    let totalPages = Math.max(1, Math.ceil(activeTotal / pageSize));
    let curPage = 1;
    let loadingPage = state?.loadingPage ?? null;
    let pageError = state?.error ?? null;
    let hasMoreNext = false;

    if (entry && state) {
      if (isFiltered) {
        const sKey = `${this.tab}:${buildSearchQuery(entry.name, this.tab, appliedQ)}`;
        const sb = state.searches.get(sKey);
        activeTotal = sb?.total ?? 0;
        totalPages = Math.max(1, Math.ceil(activeTotal / pageSize));
        curPage = Math.min(sb?.page ?? 1, totalPages);
        items = sb?.pages[curPage - 1] ?? [];
        loadingPage = sb?.loadingPage ?? null;
        pageError = sb?.error ?? null;
        hasMoreNext = Boolean(sb && (curPage < sb.pages.length || sb.hasMore));
      } else {
        const bucket = this.tab === "prs" ? state.pr : state.issue;
        activeTotal = bucket.total;
        totalPages = Math.max(1, Math.ceil(activeTotal / pageSize));
        curPage = Math.min(state.page[this.tab] ?? 1, totalPages);
        items = bucket.pages[curPage - 1] ?? [];
        hasMoreNext = curPage < bucket.pages.length || bucket.hasMore;
      }
    }

    const sug = this.inputFocused && this.suggestOpen ? this.computeSuggestions() : { tok: null, items: [] };
    this._lastSug = sug;
    if (this.suggestIdx >= sug.items.length) this.suggestIdx = 0;

    // If we switched into a space whose repo isn't loaded yet, ask cc-status once.
    if (space && !entry && !gh.running && Date.now() - this.lastAsked > 10_000 && shared("cc.settings")?.github?.enabled !== false) {
      this.lastAsked = Date.now();
      setShared("cc.github.request", this.lastAsked);
    }

    const stop = (_e, cx) => cx.stop_propagation();

    const tabChip = (id, label, count) => {
      const on = this.tab === id;
      return h_flex().id(`gf-${id}`).h(24).px(9).gap(5).items_center().rounded(12).text_size(11.5).border_1().cursor_pointer()
        .border_color(on ? t.input : t.border).bg(on ? t.selected : t.background).text_color(on ? t.foreground : t.muted)
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.switchTab(id, cx))
        .child(label).child(div().text_color(t.dim).child(String(count)));
    };

    const button = (id, label, primary, action) => div().id(id).flex_none().px(8).py(2).rounded(5).text_size(11).font_medium().border_1().cursor_pointer()
      .border_color(primary ? t.solid : t.border).bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
      .hover((s) => s.opacity(0.85)).on_mouse_down("left", stop)
      .on_click((_e, cx) => { cx.stop_propagation(); action(); }).child(label);

    const pageBtn = (id, label, enabled, onClick) => div().id(id).flex_none().px(8).h(24).flex().items_center().rounded(5).border_1().text_size(11).font_medium()
      .border_color(t.border).bg(enabled ? t.raised : t.background)
      .text_color(enabled ? t.foreground : t.dim)
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => onClick(cx)))
      .when(!enabled, (el) => el.opacity(0.5))
      .child(label);

    const labelPill = (l, key) => {
      const hex = l.color && /^[0-9a-f]{6}$/i.test(l.color) ? `#${l.color}` : null;
      return div().id(key).px(6).py(1).rounded(8).text_size(10).font_medium()
        .bg(hex ? `${hex}26` : t.raised)
        .border_1().border_color(hex ? `${hex}66` : t.border)
        .text_color(hex ?? t.muted)
        .child(l.name);
    };

    const prRow = (p) => {
      const ciTone = p.ci === "fail" ? t.blocked : p.ci === "pass" ? t.done : p.ci === "pending" ? t.working : null;
      const ciGlyph = p.ci === "fail" ? "✗ CI" : p.ci === "pass" ? "✓ CI" : p.ci === "pending" ? "⋯ CI" : "";
      const reviewLabel = p.review === "APPROVED" ? "approved" : p.review === "CHANGES_REQUESTED" ? "changes req" : "";
      const st = String(p.state || "OPEN").toUpperCase();
      const badge = st === "MERGED" ? ["MERGED", t.ansi5 ?? t.accent]
        : st === "CLOSED" ? ["CLOSED", t.blocked]
        : p.draft ? ["DRAFT", t.dim]
        : ["PR", t.accent];
      return v_flex().id(`gh-pr-${p.number}`).flex_none().w_full().px(14).py(9).gap(4).border_b(1).border_color(t.border).cursor_pointer()
        .hover((s) => s.bg(t.hover)).on_click(() => openGhTab("pr", p))
        .child(h_flex().gap(6).items_center()
          .child(div().flex_none().px(5).py(1).rounded(4).bg(t.raised).text_size(9.5).font_semibold()
            .text_color(badge[1]).child(badge[0]))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(`#${p.number}`))
          .child(div().flex_1().min_w(0).truncate().font_medium().child(p.title))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(ago(p.updatedAt))))
        .child(h_flex().gap(8).items_center().text_size(11).text_color(t.muted)
          .when(Boolean(p.author), (el) => el.child(div().flex_none().child(p.author)))
          .when(Boolean(p.branch), (el) => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(p.branch)))
          .when(p.additions > 0 || p.deletions > 0, (el) => el.child(h_flex().flex_none().gap(4)
            .child(div().text_color(t.done).child(`+${p.additions}`))
            .child(div().text_color(t.blocked).child(`−${p.deletions}`))))
          .when(Boolean(ciGlyph), (el) => el.child(div().flex_none().text_color(ciTone).child(ciGlyph)))
          .when(Boolean(reviewLabel), (el) => el.child(div().flex_none().text_color(p.review === "APPROVED" ? t.done : t.working).child(reviewLabel))))
        .when((p.labels ?? []).length > 0, (el) => el.child(h_flex().gap(4).flex_wrap().children(
          p.labels.slice(0, 4).map((l, i) => labelPill(l, `gh-prl-${p.number}-${i}`))
        )))
        .when(p.ci === "fail" && st === "OPEN", (el) => el.child(h_flex().pt(2).gap(6)
          .child(button(`gh-fix-${p.number}`, "Fix CI", true, () => this.fixCi(p)))
          .child(button(`gh-log-${p.number}`, "Logs", false, () => openUrl(p.failed?.[0]?.url ?? p.url)))));
    };

    const issueRow = (i) => {
      const closed = String(i.state || "OPEN").toUpperCase() === "CLOSED";
      return v_flex().id(`gh-iss-${i.number}`).flex_none().w_full().px(14).py(9).gap(4).border_b(1).border_color(t.border).cursor_pointer()
        .hover((s) => s.bg(t.hover)).on_click(() => openGhTab("issue", i))
        .child(h_flex().gap(6).items_center()
          .child(div().flex_none().px(5).py(1).rounded(4).bg(t.raised).text_size(9.5).font_semibold()
            .text_color(closed ? (t.ansi5 ?? t.blocked) : t.done).child(closed ? "CLOSED" : "ISSUE"))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(`#${i.number}`))
          .child(div().flex_1().min_w(0).truncate().font_medium().child(i.title))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(ago(i.updatedAt))))
        .child(h_flex().gap(8).items_center().text_size(11).text_color(t.muted)
          .when(Boolean(i.author), (el) => el.child(div().flex_none().child(i.author)))
          .when(i.comments > 0, (el) => el.child(div().flex_none().text_color(t.dim).child(`${i.comments} comment${i.comments === 1 ? "" : "s"}`))))
        .when((i.labels ?? []).length > 0, (el) => el.child(h_flex().gap(4).flex_wrap().children(
          i.labels.slice(0, 4).map((l, idx) => labelPill(l, `gh-isl-${i.number}-${idx}`))
        )));
    };

    const rows = items.map((item) => ((item.kind ?? (this.tab === "prs" ? "pr" : "issue")) === "pr" ? prRow(item) : issueRow(item)));

    const sync = gh.running ? "checking…" : gh.at ? ago(gh.at) : "";
    const refresh = () => setShared("cc.github.request", Date.now());
    const repoLabel = entry?.name ?? space?.name ?? "";

    const emptyText = loadingPage !== null
      ? "Searching GitHub…"
      : gh.running && !entry
        ? "Loading GitHub issues & PRs…"
        : !entry
          ? "No GitHub repository in this space"
          : entry.error
            ? entry.error
            : isFiltered
              ? `No ${this.tab === "prs" ? "PRs" : "issues"} match "${appliedQ}"`
              : this.tab === "prs"
                ? `No open PRs in ${entry.name}`
                : `No open issues in ${entry.name}`;

    const rangeHint = activeTotal > 0 && items.length > 0
      ? `${(curPage - 1) * pageSize + 1}–${(curPage - 1) * pageSize + items.length}`
      : "";
    const canPrev = curPage > 1 && loadingPage === null;
    const canNext = curPage < totalPages && hasMoreNext && loadingPage === null;
    const showPager = Boolean(entry && state && (totalPages > 1 || loadingPage !== null));
    const draftDiffers = normalizeQuery(this.draft[this.tab]) !== DEFAULT_QUERY || isFiltered;

    return v_flex().id("cc-github").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      .track_focus(this.handle)
      .on_key_down((ev, cx) => {
        if (!this.inputFocused) return;
        const k = ev.key;
        const list = this._lastSug?.items ?? [];
        if (this.suggestOpen && list.length > 0) {
          if (k === "down") {
            this.suggestIdx = (this.suggestIdx + 1) % list.length;
            this.suggestPicked = true;
            cx.stop_propagation();
            cx.notify();
            return;
          }
          if (k === "up") {
            this.suggestIdx = (this.suggestIdx - 1 + list.length) % list.length;
            this.suggestPicked = true;
            cx.stop_propagation();
            cx.notify();
            return;
          }
          if (k === "tab") {
            cx.stop_propagation();
            this.acceptSuggestion(this._lastSug.tok, list[this.suggestIdx], false, cx);
            return;
          }
          if (k === "escape") {
            this.suggestOpen = false;
            this.suggestPicked = false;
            cx.stop_propagation();
            cx.notify();
            return;
          }
        } else if (k === "escape") {
          this.input.blur();
          cx.stop_propagation();
          cx.notify();
        }
      })
      // Header + PRs/Issues tabs + GitHub filter input + auto-suggest
      .child(v_flex().flex_none().px(14).pt(10).pb(8).gap(8).border_b(1).border_color(t.border)
        .child(h_flex().gap(8).items_center()
          .child(div().font_semibold().child("GitHub"))
          .when(Boolean(repoLabel), (el) => el.child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(repoLabel)))
          .when(!repoLabel, (el) => el.child(div().flex_1()))
          .child(div().id("cc-gh-refresh").flex_none().text_size(11).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
            .on_click(() => refresh()).child(sync ? `${sync} · refresh` : "refresh")))
        .child(h_flex().gap(5).items_center()
          .child(tabChip("prs", "PRs", prTotal))
          .child(tabChip("issues", "Issues", issTotal))
          .when(isFiltered, (el) => el
            .child(div().flex_1())
            .child(div().flex_none().text_size(11).text_color(t.accent).child(loadingPage !== null ? "…" : `${activeTotal} found`))))
        // GitHub filter input
        .child(h_flex().id("cc-gh-filter-box").h(30).px(8).gap(6).items_center().rounded(7).border_1()
          .border_color(this.inputFocused ? t.accent : t.border).bg(t.chrome)
          .child(svg("mods/workspace-chrome/search.svg").size(13).flex_none().text_color(t.dim))
          .child(Input.new(this.input).flex_1().min_w(0).h_full().text_size(12).text_color(t.foreground))
          .when(draftDiffers, (el) => el.child(
            div().id("cc-gh-filter-reset").flex_none().px(4).py(1).rounded(4).text_size(11).text_color(t.dim)
              .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip("Reset filter to is:open")
              .on_mouse_down("left", (ev, cx) => { cx.stop_propagation(); this.resetFilter(cx); })
              .child("×")
          )))
        // Context-aware auto-suggest dropdown
        .when(this.inputFocused && this.suggestOpen && sug.items.length > 0, (el) => el.child(
          v_flex().id("cc-gh-suggest").flex_none().w_full().rounded(7).overflow_hidden()
            .bg(t.popover ?? t.chrome).border_1().border_color(t.border)
            .child(h_flex().px(9).py(4).items_center().justify_between().border_b(1).border_color(t.border).bg(t.chrome)
              .text_size(10).text_color(t.dim)
              .child(sug.kind === "key" ? "Filter qualifiers" : "Suggestions")
              .child("Tab complete · Enter search"))
            .children(sug.items.map((item, idx) => {
              const active = idx === this.suggestIdx;
              return h_flex().id(`gh-sug-${idx}`).px(9).py(5).gap(7).items_center().cursor_pointer()
                .bg(active ? t.selected : (t.popover ?? t.chrome))
                .hover((s) => s.bg(t.hover))
                .on_mouse_down("left", (ev, cx) => {
                  cx.stop_propagation();
                  this.acceptSuggestion(sug.tok, item, item.complete, cx);
                })
                .when(Boolean(item.color), (c) => c.child(div().size(8).rounded(4).flex_none().bg(item.color)))
                .child(div().flex_none().text_size(11.5).font_medium().text_color(active ? t.foreground : t.accent).child(item.label))
                .when(Boolean(item.desc), (d) => d.child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(item.desc)));
            }))
        )))
      .when(Boolean(gh.error), (el) => el.child(v_flex().flex_none().px(14).py(8).gap(2).bg(t.raised).border_b(1).border_color(t.border)
        .child(div().text_size(12).text_color(t.blocked).child(`GitHub: ${gh.error}`))))
      .when(Boolean(pageError), (el) => el.child(v_flex().flex_none().px(14).py(6).bg(t.raised).border_b(1).border_color(t.border)
        .child(div().text_size(11.5).text_color(t.blocked).child(pageError))))
      // Results list
      .child(div().flex_1().min_h(0).w_full().overflow_hidden().child(
        v_flex().id("cc-github-list").size_full().overflow_y_scrollbar().track_scroll(this.scroll)
          .children(rows)
          .when(rows.length === 0, (el) => el.child(div().p(24).text_center().text_size(12).text_color(t.dim).child(emptyText)))
      ))
      // Pagination footer bar
      .when(showPager, (el) => el.child(
        h_flex().id("cc-gh-pager").h(38).flex_none().w_full().px(10).gap(6).items_center()
          .bg(t.chrome).border_t(1).border_color(t.border)
          .when(curPage > 2, (b) => b.child(pageBtn("gh-pg-first", "« 1", loadingPage === null, (cx) => this.goToPage(1, entry, state, space, cx))))
          .child(pageBtn("gh-pg-prev", "← Prev", canPrev, (cx) => this.goToPage(curPage - 1, entry, state, space, cx)))
          .child(div().flex_1().min_w(0).text_center().truncate().text_size(11).text_color(t.dim)
            .child(loadingPage !== null
              ? `Loading p.${loadingPage}…`
              : rangeHint
                ? `${curPage} / ${totalPages} · ${rangeHint}`
                : `Page ${curPage} / ${totalPages}`))
          .child(pageBtn("gh-pg-next", "Next →", canNext, (cx) => this.goToPage(curPage + 1, entry, state, space, cx)))
      ));
  }
}
