// GitHub PRs and Issues panel for the active space's repository.
// Instant local filtering + live debounced GitHub GraphQL search, quick filter chips,
// clickable labels, floating qualifier auto-suggest, and full cursor pagination.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, InputState, Input } from "gpui-base";
import { spaces, panes, focused, shared, setShared, theme, run, exec, knownAgents, checking, props, openOverlay, } from "herdr";
import { spaceCwd } from "./lib/workspace.js";
import { published } from "./lib/published.js";
import { openGhTab, openGhInsightsTab } from "./lib/issue-tabs.js";
import { renderSettingsPicker } from "./lib/settings-picker.js";
import { ghCacheQuery } from "./lib/gh-cache.js";
import { prefetchGhItem, ghPrefetchKey } from "./lib/gh-prefetch.js";
import {
  TRANSIENT_ERROR,
  GH_META_QUERY,
  GH_PR_PAGE_QUERY,
  GH_ISSUE_PAGE_QUERY,
  GH_SEARCH_QUERY,
  countChecks,
  normalizeQuery,
  isDefaultView,
  buildSearchQuery,
  parseFilterQuery,
  matchesLocal,
  toggleLabelInQuery,
  shouldAutoSuggest,
  getSuggestions,
  applySuggestion,
} from "./filter.js";

const SEARCH_TTL_MS = 3 * 60_000;
const DEBOUNCE_MS = 320;
const CACHE_DEBOUNCE_MS = 45;

async function execGh(args, cwd, timeout = 25_000) {
  let res = await exec("gh", args, { cwd, timeout });
  if (res.code !== 0 && TRANSIENT_ERROR.test(res.stderr || res.stdout || "")) {
    res = await exec("gh", args, { cwd, timeout });
  }
  return res;
}

function mapPrNode(p, space, entry) {
  const contexts = p.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts ?? null;
  return {
    kind: "pr",
    space: space?.id ?? "", spaceName: space?.name ?? "", repo: entry.repo, repoName: entry.name,
    number: p.number, title: p.title, url: p.url,
    state: String(p.state || "OPEN").toUpperCase(),
    draft: Boolean(p.isDraft),
    branch: p.headRefName ?? "", base: p.baseRefName ?? "",
    author: p.author?.login ?? "",
    assignees: (p.assignees?.nodes ?? []).map((u) => u?.login).filter(Boolean),
    reviewRequests: (p.reviewRequests?.nodes ?? []).map((r) => r?.requestedReviewer?.login).filter(Boolean),
    labels: (p.labels?.nodes ?? []).map((l) => ({ name: l.name, color: l.color ?? "" })),
    additions: Number(p.additions) || 0, deletions: Number(p.deletions) || 0,
    updatedAt: p.updatedAt ? Date.parse(p.updatedAt) : 0,
    review: p.reviewDecision ?? "",
    stack: p.stack?.size ? { number: Number(p.stack.number || 0), size: Number(p.stack.size), position: Number(p.stackEntry?.position || 0) } : null,
    ...countChecks(contexts),
  };
}

function linkedPrRank(pr) {
  const st = String(pr?.state || "OPEN").toUpperCase();
  const tier = st === "OPEN" && !pr?.draft ? 0 : st === "OPEN" ? 1 : st === "MERGED" ? 2 : 3;
  return tier * 1e9 - (Number(pr?.number) || 0);
}

function normalizeLinkedPrs(nodes) {
  const seen = new Map();
  for (const p of nodes ?? []) {
    const num = Number(p?.number);
    if (!Number.isFinite(num) || num <= 0) continue;
    seen.set(num, {
      number: num,
      title: String(p.title || ""),
      state: String(p.state || "OPEN").toUpperCase(),
      draft: Boolean(p.isDraft ?? p.draft),
      url: String(p.url || ""),
    });
  }
  return [...seen.values()].sort((a, b) => linkedPrRank(a) - linkedPrRank(b));
}

function activeLinkedPrs(item) {
  const list = Array.isArray(item?.linkedPrs) ? item.linkedPrs : [];
  return list
    .filter((pr) => {
      const st = String(pr?.state || "OPEN").toUpperCase();
      return st === "OPEN" || st === "MERGED";
    })
    .sort((a, b) => linkedPrRank(a) - linkedPrRank(b));
}

function pinSnapshot(item, kind) {
  const k = kind ?? item.kind ?? "issue";
  const base = {
    kind: k,
    number: Number(item.number),
    title: String(item.title || ""),
    url: String(item.url || ""),
    state: String(item.state || "OPEN").toUpperCase(),
    author: String(item.author || ""),
    assignees: Array.isArray(item.assignees) ? item.assignees : [],
    labels: Array.isArray(item.labels) ? item.labels.slice(0, 10) : [],
    updatedAt: Number(item.updatedAt) || 0,
    pinnedAt: Date.now(),
  };
  if (k === "pr") {
    return {
      ...base,
      draft: Boolean(item.draft),
      branch: String(item.branch || ""),
      base: String(item.base || ""),
      additions: Number(item.additions) || 0,
      deletions: Number(item.deletions) || 0,
      review: String(item.review || ""),
      ci: String(item.ci || "none"),
      checks: item.checks ?? null,
      failed: Array.isArray(item.failed) ? item.failed : [],
      stack: item.stack ?? null,
    };
  }
  return {
    ...base,
    comments: Number(item.comments) || 0,
    linkedPrs: Array.isArray(item.linkedPrs) ? item.linkedPrs.slice(0, 5) : [],
  };
}

function pinnedForRepo(pinnedAll, slug, kind) {
  if (!slug || !pinnedAll || typeof pinnedAll !== "object") return [];
  const list = pinnedAll[String(slug).toLowerCase()];
  if (!Array.isArray(list)) return [];
  return list.filter((p) => p && p.kind === kind && Number.isFinite(Number(p.number)));
}

function mapIssueNode(i, space, entry) {
  const linkedPrs = normalizeLinkedPrs(i.closedByPullRequestsReferences?.nodes);
  return {
    kind: "issue",
    space: space?.id ?? "", spaceName: space?.name ?? "", repo: entry.repo, repoName: entry.name,
    number: i.number, title: i.title, url: i.url,
    state: String(i.state || "OPEN").toUpperCase(),
    author: i.author?.login ?? "",
    assignees: (i.assignees?.nodes ?? []).map((u) => u?.login).filter(Boolean),
    labels: (i.labels?.nodes ?? []).map((l) => ({ name: l.name, color: l.color ?? "" })),
    comments: Number(i.comments?.totalCount) || 0,
    updatedAt: i.updatedAt ? Date.parse(i.updatedAt) : 0,
    ...(linkedPrs.length ? { linkedPrs } : {}),
  };
}

function ago(ms) {
  if (!ms) return "";
  const m = Math.floor((Date.now() - ms) / 60_000);
  return m < 1 ? "now" : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
}

function activeCwd(space) {
  const f = focused();
  const all = panes();
  const tabIds = new Set((space?.tabs ?? []).map((t) => t.id));
  const pane = f?.pane ? all.find((p) => p.pane === f.pane) : null;
  const paneInSpace = pane && (!space?.id || tabIds.has(pane.tab)) ? pane : null;
  const spacePaneCwd = all.find((p) => tabIds.has(p.tab) && p.cwd)?.cwd;
  const liveCwd = paneInSpace?.cwd || (paneInSpace ? f?.cwd : null) || spacePaneCwd || f?.cwd;
  if (space?.id && liveCwd) spaceCwd.set(space.id, liveCwd);
  return liveCwd || (space?.id ? spaceCwd.get(space.id) : null) || space?.folder || null;
}

function resolveRepoForSpace(gh, space) {
  const repos = gh?.repos ?? {};
  const cwd = activeCwd(space);
  if (cwd) {
    let best = null;
    for (const [root, entry] of Object.entries(repos)) {
      if ((cwd === root || cwd.startsWith(`${root}/`)) && (!best || root.length > best.repo.length)) {
        best = entry;
      }
    }
    if (best) return { entry: best, cwd, matchedByCwd: true };
  }
  const mapped = space?.id ? gh?.spaceRepos?.[space.id] : null;
  const fallback = mapped && repos[mapped] ? repos[mapped] : null;
  return { entry: fallback, cwd, matchedByCwd: false };
}

const openUrl = (url) => url && exec("xdg-open", [url]);

export default class GitHub extends View {
  init(_props, cx) {
    this.isPicker = Boolean(props()?.picker);
    this.handle = cx.focus_handle();
    this.optimistic = {};
    if (this.isPicker) return;

    const savedTab = localStorage.getItem("filter");
    this.tab = savedTab === "issues" ? "issues" : "prs";
    this.claude = ["claude"];
    this.lastAsked = 0;
    this.lastAskedCwd = null;
    this.scroll = ScrollHandle.new();
    // Per-repo pagination & search cache keyed by entry.repo
    this.cache = new Map();
    // Per-repo autocomplete metadata (labels, assignableUsers, milestones, branches, viewer)
    this.meta = new Map();
    this.metaLoading = new Set();

    // Per-tab search query (input starts clean/empty!)
    this.query = { prs: "", issues: "" };

    this.inputFocused = false;
    this.suggestOpen = false;
    this.suggestForce = false;
    this.suggestIdx = 0;
    this.suggestPicked = false;
    this.debounceSeq = 0;
    this.cursorIdx = -1;
    this.lastShownItems = [];
    this.showTop = false;
    this.scrollCheckPending = false;
    this.lastFocusTs = shared("hub.github.focus") ?? 0;
    this.lastMutatedAt = shared("hub.github.mutated")?.at ?? 0;
    this.lastGhReq = shared("hub.github.request") ?? 0;
    this._lastEntry = null;
    this._lastSpace = null;
    this._lastState = null;
    this._lastRepo = null;
    this._lastSug = { tok: null, kind: "none", items: [] };
    this._scheduledEnsureKey = "";
    this.prefetchSeq = 0;
    this.prefetchKey = "";

    this.input = InputState.new({
      value: "",
      placeholder: "Search #123, title, branch, label:…",
    });
    this.input.on("focus", (_e, cx) => {
      this.inputFocused = true;
      this.cursorIdx = -1;
      const cur = this.query[this.tab] ?? "";
      this.suggestOpen = shouldAutoSuggest(cur, this.cursorPos(cur));
      this.suggestForce = false;
      this.suggestIdx = 0;
      this.suggestPicked = false;
      cx.notify();
    });
    this.input.on("blur", (_e, cx) => {
      this.inputFocused = false;
      cx.timer.after(120, (cx) => {
        if (!this.inputFocused) {
          this.suggestOpen = false;
          this.suggestForce = false;
          this.suggestPicked = false;
          cx.notify();
        }
      });
    });
    this.input.on("change", (_e, cx) => {
      const val = this.input.value();
      this.query[this.tab] = val;
      this.suggestForce = false;
      this.suggestOpen = shouldAutoSuggest(val, this.cursorPos(val));
      this.suggestIdx = 0;
      this.suggestPicked = false;
      this.cursorIdx = -1;
      this.scroll.scroll_to_item(0);
      this.scheduleRemoteSearch(cx);
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => {
      const sug = this.computeSuggestions();
      const picked = this.suggestOpen && sug.items[this.suggestIdx];
      if (picked && (this.suggestPicked || sug.kind === "key")) {
        this.acceptSuggestion(sug.tok, picked, picked.complete, cx);
        return;
      }
      if (!this.suggestOpen && this.cursorIdx >= 0 && this.lastShownItems[this.cursorIdx]) {
        const item = this.lastShownItems[this.cursorIdx];
        openGhTab(item.kind ?? (this.tab === "prs" ? "pr" : "issue"), item);
        return;
      }
      this.suggestOpen = false;
      this.suggestForce = false;
      this.suggestPicked = false;
      this.debounceSeq++;
      this.triggerRemoteSearch(1, cx, { force: true });
      cx.notify();
    });

    if (checking()) return;
    cx.timer.every(60_000, (cx) => cx.notify());
    cx.spawn(async () => {
      const found = (await knownAgents().catch(() => [])).find((a) => a.key === "claude");
      if (found?.run?.length) this.claude = found.run;
    });
  }

  close() {
    try { this.input?.release(); } catch {}
    try { this.scroll?.release(); } catch {}
  }

  focusSearch(cx) {
    const apply = () => {
      const val = this.input.value();
      try {
        this.input.focus();
        if (val) this.input.set_selected_range({ start: 0, end: val.length });
      } catch {}
    };
    apply();
    cx.timer.after(50, () => apply());
    this.inputFocused = true;
    cx.notify();
  }

  cursorPos(text) {
    let cursor = text.length;
    try {
      const sel = this.input.selected_range();
      if (sel && Number.isFinite(sel.end)) cursor = sel.end;
    } catch {}
    return cursor;
  }

  effectiveMeta(entry) {
    const fetched = (entry?.name ? this.meta.get(entry.name) : null) ?? entry?.cacheMeta ?? null;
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
    if (entry?.cacheMeta) {
      this.meta.set(slug, entry.cacheMeta);
      return;
    }
    const [owner, name] = slug.split("/");
    if (!owner || !name) return;
    this.metaLoading.add(slug);
    cx.spawn(async (cx) => {
      try {
        const res = await execGh([
          "api", "graphql",
          "-f", `owner=${owner}`,
          "-f", `name=${name}`,
          "-f", `query=${GH_META_QUERY}`,
        ], entry.repo, 20_000);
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
    const text = this.query[this.tab] ?? "";
    const cursor = this.cursorPos(text);
    return getSuggestions(text, cursor, this.tab, this.effectiveMeta(this._lastEntry), this.suggestForce);
  }

  acceptSuggestion(tok, item, autoRun, cx) {
    if (!tok || !item) return;
    const cur = this.query[this.tab] ?? "";
    const { text, cursor } = applySuggestion(cur, tok, item);
    this.query[this.tab] = text;
    this.input.set_value(text);
    try { this.input.set_selected_range({ start: cursor, end: cursor }); } catch {}
    this.input.focus();
    this.inputFocused = true;
    this.suggestIdx = 0;
    this.suggestPicked = false;
    this.suggestForce = false;
    // If accepting a key (`label:`), immediately show its value suggestions!
    this.suggestOpen = !item.complete;
    this.scroll.scroll_to_item(0);
    if (item.complete) {
      this.debounceSeq++;
      if (autoRun) this.triggerRemoteSearch(1, cx);
      else this.scheduleRemoteSearch(cx);
    }
    cx.notify();
  }

  toggleQualifierMenu(cx) {
    if (this.suggestOpen && this.suggestForce) {
      this.suggestOpen = false;
      this.suggestForce = false;
      this.suggestPicked = false;
      cx.notify();
      return;
    }
    this.input.focus();
    this.inputFocused = true;
    this.suggestForce = true;
    this.suggestOpen = true;
    this.suggestIdx = 0;
    this.suggestPicked = false;
    cx.notify();
  }

  switchTab(nextTab, cx) {
    if (nextTab === this.tab) return;
    this.query[this.tab] = this.input.value();
    this.tab = nextTab;
    localStorage.setItem("filter", nextTab);
    const val = this.query[nextTab] ?? "";
    this.input.set_value(val);
    try { this.input.set_selected_range({ start: val.length, end: val.length }); } catch {}
    this.suggestOpen = false;
    this.suggestForce = false;
    this.suggestIdx = 0;
    this.suggestPicked = false;
    this.cursorIdx = -1;
    this.scroll.scroll_to_item(0);
    this.showTop = false;
    if (!isDefaultView(val)) {
      this.triggerRemoteSearch(1, cx);
    }
    cx.notify();
  }

  toggleLabelFilter(labelName, cx) {
    const next = toggleLabelInQuery(this.query[this.tab], labelName);
    this.query[this.tab] = next;
    this.input.set_value(next);
    this.suggestOpen = false;
    this.suggestForce = false;
    this.cursorIdx = -1;
    this.scroll.scroll_to_item(0);
    this.debounceSeq++;
    if (!isDefaultView(next)) {
      this.triggerRemoteSearch(1, cx);
    }
    cx.notify();
  }

  clearSearchText(cx) {
    this.query[this.tab] = "";
    this.input.set_value("");
    this.suggestOpen = false;
    this.suggestForce = false;
    this.suggestIdx = 0;
    this.suggestPicked = false;
    this.cursorIdx = -1;
    this.debounceSeq++;
    if (this._lastState) {
      this._lastState.page[this.tab] = 1;
      this._lastState.error = null;
    }
    this.scroll.scroll_to_item(0);
    cx.notify();
  }

  resetAllFilters(cx) {
    this.clearSearchText(cx);
  }

  scheduleRemoteSearch(cx) {
    const seq = ++this.debounceSeq;
    const tab = this.tab;
    const q = normalizeQuery(this.query[tab]);
    if (isDefaultView(q)) return;
    // Wait for a value if the user just typed a bare qualifier like `label:` or `author:`.
    if (/(?:^|\s)-?[a-z-]+:$/i.test(q)) return;
    const delay = this._lastEntry?.cacheBacked ? CACHE_DEBOUNCE_MS : DEBOUNCE_MS;
    cx.timer.after(delay, (cx) => {
      if (this.debounceSeq !== seq || this.tab !== tab) return;
      this.triggerRemoteSearch(1, cx);
    });
  }

  triggerRemoteSearch(targetPage, cx, opts = {}) {
    const entry = this._lastEntry;
    const state = this._lastState;
    const space = this._lastSpace;
    if (!entry?.name || !state || checking()) return;
    const tab = this.tab;
    const q = this.query[tab];
    if (isDefaultView(q)) return;
    this.fetchSearchPage(targetPage, tab, q, entry, state, space, cx, opts);
  }

  // Updates page 1 in place on background syncs without wiping search cache or current page.
  getRepoState(entry, syncAt) {
    if (!entry?.repo) return null;
    const key = entry.repo;
    const prev = this.cache.get(key);
    const pageSize = Number(entry.pageSize) || 30;
    const prList = entry.prs ?? [];
    const issList = entry.issues ?? [];
    const prTotal = Number.isFinite(Number(entry.prTotal)) ? Number(entry.prTotal) : prList.length;
    const issTotal = Number.isFinite(Number(entry.issueTotal)) ? Number(entry.issueTotal) : issList.length;

    if (!prev) {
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
        // Map<searchKey, { pages, cursors, hasMore, total, page, loadingPage, error, fetchedAt, seq }>
        searches: new Map(),
        loadingPage: null,
        error: null,
      };
      this.cache.set(key, state);
      return state;
    }

    if (prev.syncAt !== syncAt) {
      prev.syncAt = syncAt;
      prev.pageSize = pageSize;
      const keepPr = Boolean(entry.error && prList.length === 0 && prev.pr.pages[0]?.length > 0);
      if (!keepPr) {
        prev.pr.pages[0] = prList;
        prev.pr.cursors[1] = entry.prPageInfo?.endCursor ?? null;
        prev.pr.total = prTotal;
        if (prev.page.prs === 1) {
          prev.pr.pages.length = 1;
          prev.pr.cursors.length = 2;
          prev.pr.hasMore = Boolean(entry.prPageInfo?.hasNextPage);
        }
      }
      const keepIss = Boolean(entry.error && issList.length === 0 && prev.issue.pages[0]?.length > 0);
      if (!keepIss) {
        prev.issue.pages[0] = issList;
        prev.issue.cursors[1] = entry.issuePageInfo?.endCursor ?? null;
        prev.issue.total = issTotal;
        if (prev.page.issues === 1) {
          prev.issue.pages.length = 1;
          prev.issue.cursors.length = 2;
          prev.issue.hasMore = Boolean(entry.issuePageInfo?.hasNextPage);
        }
      }
      // Mark cached remote searches stale so active filters (e.g. `-is:draft`) revalidate on sync.
      for (const sb of prev.searches.values()) {
        sb.fetchedAt = 0;
        sb.invalidatedAt = syncAt || Date.now();
      }
    }
    return prev;
  }

  schedulePrefetch(kind, item, cx, delayMs = 120) {
    const repoName = item?.repoName || this._lastEntry?.name || "";
    if (checking() || !repoName || !item?.number) return;
    const key = ghPrefetchKey(repoName, kind, item.number);
    if (!key) return;
    const seq = ++this.prefetchSeq;
    this.prefetchKey = key;
    const target = {
      kind: kind === "pr" ? "pr" : "issue",
      repoName,
      number: Number(item.number),
      repo: item.repo || this._lastEntry?.repo || null,
    };
    cx.timer.after(delayMs, () => {
      if (this.prefetchSeq !== seq || this.prefetchKey !== key) return;
      prefetchGhItem(target);
    });
  }

  cancelPrefetch(key = "") {
    if (!key || this.prefetchKey === key) {
      this.prefetchSeq++;
      this.prefetchKey = "";
    }
  }

  applyMutation(mut, gh, pinnedAll) {
    if (!mut || (mut.number == null && !Array.isArray(mut.numbers))) return;
    const nums = new Set(
      (Array.isArray(mut.numbers) && mut.numbers.length ? mut.numbers : [mut.number])
        .map((n) => Number(n))
        .filter((n) => Number.isFinite(n) && n > 0),
    );
    if (!nums.size) return;
    const slug = String(mut.repoName || "").toLowerCase();
    const isClosedOrMerged = mut.state === "MERGED" || mut.state === "CLOSED";
    const patchFields = mut.patch && typeof mut.patch === "object" ? mut.patch : null;
    const applyPatch = (item) => {
      if (!nums.has(Number(item?.number))) return item;
      const next = { ...item };
      if (mut.state) next.state = mut.state;
      if (typeof mut.draft === "boolean") next.draft = mut.draft;
      if (patchFields) {
        if (typeof patchFields.title === "string" && patchFields.title) next.title = patchFields.title;
        if (typeof patchFields.state === "string" && patchFields.state) next.state = patchFields.state;
        if (typeof patchFields.draft === "boolean") next.draft = patchFields.draft;
        if (Number.isFinite(Number(patchFields.comments))) next.comments = Number(patchFields.comments);
        if (Array.isArray(patchFields.labels)) next.labels = patchFields.labels;
        if (Number.isFinite(Number(patchFields.updatedAt)) && patchFields.updatedAt > 0) next.updatedAt = Number(patchFields.updatedAt);
        if (Array.isArray(patchFields.linkedPrs)) next.linkedPrs = patchFields.linkedPrs;
      }
      return next;
    };
    const patchLinked = (item) => {
      if (!Array.isArray(item?.linkedPrs) || !item.linkedPrs.some((pr) => nums.has(Number(pr?.number)))) return item;
      return {
        ...item,
        linkedPrs: item.linkedPrs.map((pr) => {
          if (!nums.has(Number(pr?.number))) return pr;
          if (isClosedOrMerged) return { ...pr, state: mut.state };
          if (typeof mut.draft === "boolean") return { ...pr, draft: mut.draft };
          return pr;
        }),
      };
    };
    const matchRepos = new Set();
    if (mut.repo) matchRepos.add(mut.repo);
    if (slug && gh?.repos) {
      for (const [repoPath, entry] of Object.entries(gh.repos)) {
        if (String(entry?.name || "").toLowerCase() === slug) matchRepos.add(repoPath);
      }
    }
    for (const [repoPath, st] of this.cache.entries()) {
      if (matchRepos.size > 0 && !matchRepos.has(repoPath)) continue;
      if (mut.kind === "pr") {
        let removedFromPr = 0;
        for (let pi = 0; pi < st.pr.pages.length; pi++) {
          const before = st.pr.pages[pi].length;
          if (isClosedOrMerged) {
            st.pr.pages[pi] = st.pr.pages[pi].filter((item) => !nums.has(Number(item?.number)));
            removedFromPr += before - st.pr.pages[pi].length;
          } else {
            st.pr.pages[pi] = st.pr.pages[pi].map(applyPatch);
          }
        }
        if (removedFromPr > 0) st.pr.total = Math.max(0, st.pr.total - removedFromPr);

        for (let pi = 0; pi < st.issue.pages.length; pi++) {
          st.issue.pages[pi] = st.issue.pages[pi].map(patchLinked);
        }

        for (const [sKey, sb] of st.searches.entries()) {
          if (sKey.startsWith("issues:")) {
            for (let pi = 0; pi < sb.pages.length; pi++) {
              sb.pages[pi] = sb.pages[pi].map(patchLinked);
            }
            continue;
          }
          if (!sKey.startsWith("prs:")) continue;
          const expectsOpen = /(?:^|\s)is:open\b/i.test(sKey) && !/(?:^|\s)is:(?:closed|merged)\b/i.test(sKey);
          let removedFromSearch = 0;
          for (let pi = 0; pi < sb.pages.length; pi++) {
            const before = sb.pages[pi].length;
            if (isClosedOrMerged && expectsOpen) {
              sb.pages[pi] = sb.pages[pi].filter((item) => !nums.has(Number(item?.number)));
              removedFromSearch += before - sb.pages[pi].length;
            } else {
              sb.pages[pi] = sb.pages[pi].map(applyPatch);
            }
          }
          if (removedFromSearch > 0) sb.total = Math.max(0, sb.total - removedFromSearch);
          if (!mut.fromLiveLoad) {
            sb.fetchedAt = 0;
            sb.invalidatedAt = mut.at || Date.now();
          }
        }
      } else if (mut.kind === "issue") {
        let removedFromIssue = 0;
        for (let pi = 0; pi < st.issue.pages.length; pi++) {
          const before = st.issue.pages[pi].length;
          if (isClosedOrMerged) {
            st.issue.pages[pi] = st.issue.pages[pi].filter((item) => !nums.has(Number(item?.number)));
            removedFromIssue += before - st.issue.pages[pi].length;
          } else {
            st.issue.pages[pi] = st.issue.pages[pi].map(applyPatch);
          }
        }
        if (removedFromIssue > 0) st.issue.total = Math.max(0, st.issue.total - removedFromIssue);

        for (const [sKey, sb] of st.searches.entries()) {
          if (!sKey.startsWith("issues:")) continue;
          const expectsOpen = /(?:^|\s)is:open\b/i.test(sKey) && !/(?:^|\s)is:closed\b/i.test(sKey);
          let removedFromSearch = 0;
          for (let pi = 0; pi < sb.pages.length; pi++) {
            const before = sb.pages[pi].length;
            if (isClosedOrMerged && expectsOpen) {
              sb.pages[pi] = sb.pages[pi].filter((item) => !nums.has(Number(item?.number)));
              removedFromSearch += before - sb.pages[pi].length;
            } else {
              sb.pages[pi] = sb.pages[pi].map(applyPatch);
            }
          }
          if (removedFromSearch > 0) sb.total = Math.max(0, sb.total - removedFromSearch);
          if (!mut.fromLiveLoad) {
            sb.fetchedAt = 0;
            sb.invalidatedAt = mut.at || Date.now();
          }
        }
      }
    }
    if (slug && pinnedAll && Array.isArray(pinnedAll[slug])) {
      let changed = false;
      const nextList = pinnedAll[slug].map((p) => {
        if (mut.kind === p.kind && nums.has(Number(p.number))) {
          const next = applyPatch(p);
          if (JSON.stringify(next) !== JSON.stringify(p)) { changed = true; return next; }
        }
        if (mut.kind === "pr" && p.kind === "issue") {
          const next = patchLinked(p);
          if (next !== p) { changed = true; return next; }
        }
        return p;
      });
      if (changed) setShared("hub.github.pinned", { ...pinnedAll, [slug]: nextList });
    }
  }

  findLiveItem(kind, number, state) {
    if (!state) return null;
    const num = Number(number);
    const bucket = kind === "pr" ? state.pr : state.issue;
    for (const page of bucket.pages) {
      const hit = page.find((it) => Number(it?.number) === num);
      if (hit) return hit;
    }
    const prefix = kind === "pr" ? "prs:" : "issues:";
    for (const [k, sb] of state.searches) {
      if (!k.startsWith(prefix)) continue;
      for (const page of sb.pages) {
        const hit = page.find((it) => Number(it?.number) === num);
        if (hit) return hit;
      }
    }
    return null;
  }

  hydratePinned(pin, entry, space, state) {
    const live = this.findLiveItem(pin.kind, pin.number, state);
    if (live) return live;
    return {
      ...pin,
      space: space?.id ?? "",
      spaceName: space?.name ?? "",
      repo: entry?.repo ?? "",
      repoName: entry?.name ?? "",
    };
  }

  togglePin(item, kind, entry, cx) {
    const slug = String(entry?.name || item?.repoName || "").toLowerCase();
    const num = Number(item?.number);
    if (!slug || !Number.isFinite(num) || num <= 0) return;
    const k = kind ?? item.kind ?? (this.tab === "prs" ? "pr" : "issue");
    const raw = shared("hub.github.pinned");
    const all = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    const list = Array.isArray(all[slug]) ? all[slug] : [];
    const idx = list.findIndex((p) => p && p.kind === k && Number(p.number) === num);
    const nextList = idx >= 0
      ? list.filter((_, i) => i !== idx)
      : [...list, pinSnapshot(item, k)];
    const nextAll = { ...all };
    if (nextList.length) nextAll[slug] = nextList;
    else delete nextAll[slug];
    setShared("hub.github.pinned", nextAll);
    cx.notify();
  }

  // Pool of locally known items for instant 0ms client-side filtering while typing or waiting on GitHub.
  localMatches(tab, rawQuery, state, entry, pinnedItems = []) {
    if (!state) return [];
    const seen = new Map();
    const bucket = tab === "prs" ? state.pr : state.issue;
    for (const page of bucket.pages) {
      for (const item of page) {
        if (item?.number != null && !seen.has(item.number)) seen.set(item.number, item);
      }
    }
    // Also include previously fetched search items for this tab (e.g. closed/merged items already cached).
    const prefix = `${tab}:`;
    for (const [k, sb] of state.searches) {
      if (!k.startsWith(prefix)) continue;
      for (const page of sb.pages) {
        for (const item of page) {
          if (item?.number != null && !seen.has(item.number)) seen.set(item.number, item);
        }
      }
    }
    for (const item of pinnedItems) {
      if (item?.number != null && !seen.has(item.number)) seen.set(item.number, item);
    }
    const parsed = parseFilterQuery(rawQuery);
    const viewer = this.effectiveMeta(entry).viewer;
    const matched = [];
    for (const item of seen.values()) {
      if (matchesLocal(item, tab, parsed, { viewer })) matched.push(item);
    }
    matched.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || (b.number || 0) - (a.number || 0));
    return matched;
  }

  fetchSearchPage(targetPage, tab, rawQuery, entry, state, space, cx, opts = {}) {
    if (!entry?.name || !state) return;
    const fullQ = buildSearchQuery(entry.name, tab, rawQuery);
    const sKey = `${tab}:${fullQ}`;
    let bucket = state.searches.get(sKey);
    const stale = Boolean(bucket && bucket.pages.length > 0 && (!bucket.fetchedAt || Date.now() - bucket.fetchedAt > SEARCH_TTL_MS));

    if (!bucket) {
      bucket = {
        pages: [], cursors: [null], hasMore: true, total: 0, page: 1,
        loadingPage: null, error: null, fetchedAt: 0, seq: 0,
      };
      state.searches.set(sKey, bucket);
    } else if ((opts.force || stale) && targetPage === 1 && bucket.loadingPage === null) {
      // Stale-while-revalidate: keep existing pages visible while refetching page 1 cleanly!
      bucket.cursors = [null];
      bucket.hasMore = true;
    }

    const page = Math.max(1, targetPage);
    const refreshingPage1 = Boolean((opts.force || stale) && page === 1 && bucket.pages.length > 0);

    if (bucket.loadingPage !== null) return;
    if (!refreshingPage1 && bucket.pages[page - 1]) {
      bucket.page = page;
      bucket.error = null;
      this.scroll.scroll_to_item(0);
      cx.notify();
      return;
    }
    if (!refreshingPage1 && !bucket.hasMore && !entry.cacheBacked) return;

    const seq = ++bucket.seq;
    bucket.loadingPage = page;
    bucket.error = null;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        if (entry.cacheBacked && !opts.remoteOnly) {
          const cached = await ghCacheQuery(entry.name, {
            tab,
            q: rawQuery,
            page,
            pageSize: state.pageSize,
            space: space?.id ?? "",
            spaceName: space?.name ?? "",
            repoPath: entry.repo,
            cwd: entry.repo,
          });
          if (bucket.seq !== seq) return;
          if (cached?.ok && !cached.notInitialized) {
            const total = Number(cached.total) || 0;
            const shouldFallbackRemote = Boolean(
              !cached.backfillDone && ((total === 0 && !opts.skipFallback) || opts.force),
            );
            if (!shouldFallbackRemote) {
              const nextPages = refreshingPage1 ? [] : [...bucket.pages];
              nextPages[page - 1] = Array.isArray(cached.items) ? cached.items : [];
              bucket.pages = nextPages;
              bucket.hasMore = Boolean(cached.hasMore);
              bucket.total = total;
              bucket.source = "sqlite";
              bucket.fetchedAt = Date.now();
              bucket.page = Math.min(page, Math.max(1, Math.ceil((total || 1) / state.pageSize)));
              bucket.error = null;
              if (!refreshingPage1) this.scroll.scroll_to_item(0);
              return;
            }
          }
        }

        const nextPages = refreshingPage1 ? [] : [...bucket.pages];
        const nextCursors = refreshingPage1 ? [null] : [...bucket.cursors];
        let hasMore = refreshingPage1 ? true : bucket.hasMore;
        let total = bucket.total;

        while (bucket.seq === seq && nextPages.length < page && hasMore) {
          const after = nextCursors[nextPages.length];
          const args = [
            "api", "graphql",
            "-f", `q=${fullQ}`,
            "-F", `first=${state.pageSize}`,
            "-f", `query=${GH_SEARCH_QUERY}`,
          ];
          if (after) args.push("-f", `after=${after}`);
          const res = await execGh(args, entry.repo, 25_000);
          if (res.code !== 0) throw new Error((res.stderr || "gh search failed").trim().split("\n")[0]);
          const parsed = JSON.parse(res.stdout || "{}");
          const s = parsed?.data?.search;
          if (!s) throw new Error(parsed?.errors?.[0]?.message || "Empty search response");

          const items = (s.nodes ?? []).filter(Boolean).map((n) =>
            n.__typename === "PullRequest" ? mapPrNode(n, space, entry) : mapIssueNode(n, space, entry),
          );
          nextPages.push(items);
          nextCursors[nextPages.length] = s.pageInfo?.endCursor ?? null;
          hasMore = Boolean(s.pageInfo?.hasNextPage);
          total = Number(s.issueCount) || 0;
        }
        if (bucket.seq !== seq) return;
        bucket.pages = nextPages;
        bucket.cursors = nextCursors;
        bucket.hasMore = hasMore;
        bucket.total = total;
        bucket.source = "github";
        bucket.fetchedAt = Date.now();
        bucket.page = Math.min(page, Math.max(1, bucket.pages.length));
        bucket.error = null;
        if (!refreshingPage1) this.scroll.scroll_to_item(0);
      } catch (e) {
        if (bucket.seq === seq) {
          bucket.error = String(e?.message ?? e).slice(0, 140);
        }
      } finally {
        if (bucket.seq === seq) {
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
    const res = await execGh([
      "api", "graphql",
      "-f", `owner=${owner}`,
      "-f", `name=${name}`,
      "-F", `first=${state.pageSize}`,
      "-f", `after=${cursor}`,
      "-f", `query=${query}`,
    ], entry.repo, 25_000);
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
    const tab = this.tab;
    if (!isDefaultView(this.query[tab])) {
      this.fetchSearchPage(targetPage, tab, this.query[tab], entry, state, space, cx);
      return;
    }

    if (state.loadingPage !== null) return;
    const kind = tab === "prs" ? "pr" : "issue";
    const bucket = state[kind];
    const page = Math.max(1, targetPage);

    if (bucket.pages[page - 1]) {
      state.page[tab] = page;
      state.error = null;
      this.cursorIdx = -1;
      this.scroll.scroll_to_item(0);
      cx.notify();
      return;
    }
    if (!bucket.hasMore && !entry.cacheBacked) return;

    state.loadingPage = page;
    state.error = null;
    const syncAt = state.syncAt;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        if (entry.cacheBacked && entry.name) {
          const res = await ghCacheQuery(entry.name, {
            tab,
            q: "",
            page,
            pageSize: state.pageSize,
            space: space?.id ?? "",
            spaceName: space?.name ?? "",
            repoPath: entry.repo,
            cwd: entry.repo,
          });
          if (state.syncAt !== syncAt) return;
          if (res?.ok && !res.notInitialized) {
            bucket.pages[page - 1] = Array.isArray(res.items) ? res.items : [];
            bucket.hasMore = Boolean(res.hasMore);
            if (Number.isFinite(Number(res.total))) bucket.total = Number(res.total);
            state.page[tab] = page;
            this.cursorIdx = -1;
            this.scroll.scroll_to_item(0);
            return;
          }
        }
        while (state.syncAt === syncAt && bucket.pages.length < page && bucket.hasMore) {
          const ok = await this.fetchBucketNext(kind, entry, state, space);
          if (!ok) break;
        }
        if (state.syncAt !== syncAt) return;
        state.page[tab] = Math.min(page, Math.max(1, bucket.pages.length));
        this.cursorIdx = -1;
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

  manualRefresh(cx) {
    const now = Date.now();
    if (this._lastState) {
      for (const sb of this._lastState.searches.values()) {
        sb.fetchedAt = 0;
        sb.invalidatedAt = now;
      }
    }
    this.lastGhReq = now;
    setShared("hub.github.request", now);
    if (!isDefaultView(this.query[this.tab])) {
      this.triggerRemoteSearch(1, cx, { force: true });
    }
    cx.notify();
  }

  scheduleScrollCheck(cx) {
    if (this.scrollCheckPending) return;
    this.scrollCheckPending = true;
    cx.timer.after(80, (cx) => {
      this.scrollCheckPending = false;
      const next = (this.scroll?.offset?.()?.y ?? 0) > 220;
      if (next !== this.showTop) {
        this.showTop = next;
        cx.notify();
      }
    });
  }

  fixCi(p) {
    const failedUrl = p.failed?.[0]?.url ?? (p.url ? `${p.url}/checks` : "");
    run("tab.new", { space: p.space, name: `fix CI #${p.number}`, folder: p.repo, argv: this.claude, task: `/fix-ci ${failedUrl}` });
  }

  render(cx) {
    const t = theme();
    if (this.isPicker) return renderSettingsPicker(this, t, {
      key: "github", name: "GitHub", defaults: { enabled: true, everyMin: 5, reviews: "direct" },
      choices: [
        { id: "everyMin", label: "Check every", options: [3, 5, 10].map((m) => ({ id: m, label: `${m} min` })) },
        { id: "reviews", label: "Review requests", options: [{ id: "direct", label: "Asked of me" }, { id: "all", label: "Incl. teams" }] },
      ],
    });

    const focusTs = shared("hub.github.focus");
    if (typeof focusTs === "number" && focusTs !== this.lastFocusTs) {
      this.lastFocusTs = focusTs;
      cx.timer.after(0, (cx2) => this.focusSearch(cx2));
    }
    const space = spaces().find((s) => s.active);
    const gh = published("hub.github") ?? {};
    const { entry, cwd, matchedByCwd } = resolveRepoForSpace(gh, space);
    const state = this.getRepoState(entry, gh.at ?? 0);
    this._lastEntry = entry;
    this._lastSpace = space;
    this._lastState = state;
    if (entry) this.ensureMeta(entry, cx);

    const mut = shared("hub.github.mutated");
    const pinnedAll = shared("hub.github.pinned") ?? {};
    const hasNewMut = Boolean(mut && typeof mut.at === "number" && mut.at > this.lastMutatedAt);
    if (hasNewMut) {
      this.lastMutatedAt = mut.at;
      this.applyMutation(mut, gh, pinnedAll);
    }
    const ghReq = shared("hub.github.request") ?? 0;
    const hasExtReq = typeof ghReq === "number" && ghReq > this.lastGhReq;
    if (hasExtReq) {
      this.lastGhReq = ghReq;
      if (state) {
        for (const s of state.searches.values()) {
          s.fetchedAt = 0;
          s.invalidatedAt = ghReq;
        }
      }
    }

    const tab = this.tab;
    const itemKind = tab === "prs" ? "pr" : "issue";
    const pinnedRaw = entry?.name ? pinnedForRepo(pinnedAll, entry.name, itemKind) : [];
    const pinnedNums = new Set(pinnedRaw.map((p) => Number(p.number)));
    const pinnedItems = pinnedRaw.map((p) => this.hydratePinned(p, entry, space, state));
    const rawQuery = this.query[tab] ?? "";
    const isFiltered = !isDefaultView(rawQuery);

    const pageSize = state?.pageSize ?? 30;
    const prTotal = state?.pr.total ?? 0;
    const issTotal = state?.issue.total ?? 0;

    const repoChanged = (entry?.repo ?? null) !== this._lastRepo;
    this._lastRepo = entry?.repo ?? null;

    // Schedule an async remote search only when switching to another repo or when a cached search is stale.
    // While typing, scheduleRemoteSearch() handles the 320ms debounce so we don't fire on every keystroke.
    // Never call fetchSearchPage / cx.notify() synchronously inside render()!
    let sb = null;
    let searchKey = "";
    if (isFiltered && entry?.name && state) {
      searchKey = `${tab}:${buildSearchQuery(entry.name, tab, rawQuery)}`;
      sb = state.searches.get(searchKey) ?? null;
      const stale = Boolean(sb && sb.pages.length > 0 && (!sb.fetchedAt || Date.now() - sb.fetchedAt > SEARCH_TTL_MS));
      const ensureId = `${entry.repo}|${searchKey}|${stale ? `stale:${state.syncAt}:${sb?.invalidatedAt ?? 0}` : "fresh"}`;
      if (((repoChanged && !sb) || stale) && !checking() && this._scheduledEnsureKey !== ensureId) {
        this._scheduledEnsureKey = ensureId;
        const capTab = tab, capQ = rawQuery;
        // Brief delay after mutations so GitHub's search index reflects the merged/updated PR.
        const delayMs = hasNewMut ? 1200 : 0;
        cx.timer.after(delayMs, (cx2) => {
          if (this._lastEntry?.repo === entry.repo && this.tab === capTab && this.query[capTab] === capQ) {
            this.fetchSearchPage(1, capTab, capQ, entry, state, space, cx2, { force: stale });
          }
        });
      }
    } else {
      this._scheduledEnsureKey = "";
    }

    let items = [];
    let activeTotal = tab === "prs" ? prTotal : issTotal;
    let totalPages = Math.max(1, Math.ceil(activeTotal / pageSize));
    let curPage = 1;
    let loadingPage = state?.loadingPage ?? null;
    let pageError = state?.error ?? null;
    let hasMoreNext = false;
    let isLocalPreview = false;
    let remoteSearching = false;
    let pendingDebounce = false;

    if (entry && state) {
      if (isFiltered) {
        const hasRemote = Boolean(sb && sb.pages.length > 0);
        remoteSearching = Boolean(sb && sb.loadingPage !== null);
        pendingDebounce = Boolean(!sb && !/(?:^|\s)-?[a-z-]+:$/i.test(normalizeQuery(rawQuery)));
        pageError = sb?.error ?? null;

        if (hasRemote) {
          activeTotal = sb.total;
          totalPages = Math.max(1, Math.ceil(activeTotal / pageSize));
          curPage = Math.min(sb.page ?? 1, totalPages);
          items = sb.pages[curPage - 1] ?? [];
          loadingPage = sb.loadingPage;
          hasMoreNext = curPage < sb.pages.length || sb.hasMore;
        } else {
          // Instant 0ms local matches while GitHub responds!
          isLocalPreview = true;
          items = this.localMatches(tab, rawQuery, state, entry, pinnedItems);
          activeTotal = items.length;
          totalPages = 1;
          curPage = 1;
          loadingPage = sb?.loadingPage ?? null;
          hasMoreNext = false;
        }
      } else {
        const bucket = tab === "prs" ? state.pr : state.issue;
        activeTotal = bucket.total;
        totalPages = Math.max(1, Math.ceil(activeTotal / pageSize));
        curPage = Math.min(state.page[tab] ?? 1, totalPages);
        items = bucket.pages[curPage - 1] ?? [];
        hasMoreNext = curPage < bucket.pages.length || bucket.hasMore;
      }
    }

    const showPinnedSection = Boolean(!isFiltered && curPage === 1 && pinnedItems.length > 0);
    const displayPinned = showPinnedSection ? pinnedItems : [];
    const displayRest = showPinnedSection
      ? items.filter((it) => !pinnedNums.has(Number(it?.number)))
      : isFiltered && pinnedNums.size > 0
        ? [
            ...items.filter((it) => pinnedNums.has(Number(it?.number))),
            ...items.filter((it) => !pinnedNums.has(Number(it?.number))),
          ]
        : items;

    const shownItems = [...displayPinned, ...displayRest];
    this.lastShownItems = shownItems;
    if (this.cursorIdx >= shownItems.length) this.cursorIdx = shownItems.length - 1;

    // Active labels from query so matching label pills highlight on rows.
    const activeLabels = new Set(
      parseFilterQuery(rawQuery).qualifiers
        .filter((q) => !q.neg && q.key === "label" && q.val)
        .map((q) => q.lower),
    );

    const sug = this.inputFocused && this.suggestOpen ? this.computeSuggestions() : { tok: null, kind: "none", items: [] };
    this._lastSug = sug;
    if (this.suggestIdx >= sug.items.length) this.suggestIdx = 0;

    // If we switched into a space or folder whose repo isn't loaded yet, ask status-bar once.
    if (matchedByCwd) this.lastAskedCwd = null;
    if (space && !gh.running && Date.now() - this.lastAsked > 10_000 && shared("hub.settings")?.github?.enabled !== false) {
      if (!entry) {
        this.lastAsked = Date.now();
        this.lastAskedCwd = cwd;
        setShared("hub.github.request", this.lastAsked);
      } else if (!matchedByCwd && cwd && cwd !== this.lastAskedCwd) {
        this.lastAsked = Date.now();
        this.lastAskedCwd = cwd;
        setShared("hub.github.request", this.lastAsked);
      }
    }

    const stop = (_e, cx) => cx.stop_propagation();

    const tabChip = (id, label, count) => {
      const on = tab === id;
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
      const active = activeLabels.has(String(l.name || "").toLowerCase());
      return div().id(key).px(6).py(1).rounded(8).text_size(10).font_medium().cursor_pointer()
        .bg(hex ? `${hex}${active ? "44" : "26"}` : (active ? t.selected : t.raised))
        .border_1().border_color(active ? (hex ?? t.accent) : (hex ? `${hex}66` : t.border))
        .text_color(hex ?? t.muted)
        .tooltip(active ? `Remove label:${l.name}` : `Filter by label:${l.name}`)
        .on_mouse_down("left", stop)
        .on_click((_e, cx) => { cx.stop_propagation(); this.toggleLabelFilter(l.name, cx); })
        .child(l.name);
    };

    const ciText = (p) => {
      const c = p.checks;
      if (p.ci === "fail") return c?.fail ? `✗ ${c.fail}` : "✗ CI";
      if (p.ci === "pending") return c?.pending ? `⋯ ${c.pending}` : "⋯ CI";
      if (p.ci === "pass") return c?.pass ? `✓ ${c.pass}` : "✓ CI";
      return "";
    };

    const pinBtn = (item, kind, isPinned) =>
      div()
        .id(`gh-pin-${kind === "pr" ? "pr" : "iss"}-${item.number}`)
        .size(18)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .rounded(4)
        .cursor_pointer()
        .text_color(isPinned ? t.accent : t.dim)
        .when(!isPinned, (el) => el.opacity(0.35))
        .hover((s) => s.opacity(1).bg(t.raised).text_color(isPinned ? t.accent : t.foreground))
        .tooltip(isPinned ? `Unpin ${kind === "pr" ? "PR" : "issue"}` : `Pin ${kind === "pr" ? "PR" : "issue"} to top`)
        .on_mouse_down("left", stop)
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.togglePin(item, kind, entry, cx);
        })
        .child(svg("mods/workspace-chrome/pin.svg").size(11));

    const prRow = (p, idx) => {
      const ciTone = p.ci === "fail" ? t.blocked : p.ci === "pass" ? t.done : p.ci === "pending" ? t.working : null;
      const ciGlyph = ciText(p);
      const reviewLabel = p.review === "APPROVED" ? "approved" : p.review === "CHANGES_REQUESTED" ? "changes req" : "";
      const st = String(p.state || "OPEN").toUpperCase();
      const badge = st === "MERGED" ? ["MERGED", t.ansi5 ?? t.accent]
        : st === "CLOSED" ? ["CLOSED", t.blocked]
        : p.draft ? ["DRAFT", t.dim]
        : ["PR", t.accent];
      const selected = idx === this.cursorIdx;
      const isPinned = pinnedNums.has(Number(p.number));
      const pfKey = ghPrefetchKey(p.repoName, "pr", p.number);
      return v_flex().id(`gh-pr-${p.number}`).relative().flex_none().w_full().px(14).py(9).gap(4).border_b(1).border_color(t.border).cursor_pointer()
        .when(isPinned && !selected, (el) => el.bg(`${t.accent}0f`).child(div().absolute().left(0).top(0).bottom(0).w(2).bg(`${t.accent}88`)))
        .when(selected, (el) => el.bg(t.selected).child(div().absolute().left(0).top(0).bottom(0).w(2).bg(t.accent)))
        .hover((s) => s.bg(t.hover))
        .on_hover((over, cx2) => over ? this.schedulePrefetch("pr", p, cx2) : this.cancelPrefetch(pfKey))
        .on_click(() => openGhTab("pr", p))
        .child(h_flex().gap(6).items_center()
          .child(div().flex_none().px(5).py(1).rounded(4).bg(t.raised).text_size(9.5).font_semibold()
            .text_color(badge[1]).child(badge[0]))
          .when(Boolean(p.stack?.size), (el) => el.child(
            h_flex().flex_none().px(5).py(1).gap(3).items_center().rounded(4).bg(t.raised)
              .text_size(9.5).font_semibold().text_color(t.muted)
              .tooltip(p.stack.number ? `Stack #${p.stack.number} (${p.stack.position || "?"}/${p.stack.size})` : `Stack (${p.stack.position || "?"}/${p.stack.size})`)
              .child(svg("assets/octicons/stack.svg").size(10).flex_none().text_color(t.muted))
              .child(`${p.stack.position || "?"}/${p.stack.size}`)
          ))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(`#${p.number}`))
          .child(div().flex_1().min_w(0).truncate().font_medium().child(p.title))
          .child(pinBtn(p, "pr", isPinned))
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
          p.labels.slice(0, 5).map((l, i) => labelPill(l, `gh-prl-${p.number}-${i}`)),
        )))
        .when(Boolean(p.snippet), (el) => el.child(
          div().w_full().truncate().text_size(10.5).text_color(t.dim).child(p.snippet),
        ))
        .when(p.ci === "fail" && st === "OPEN", (el) => el.child(h_flex().pt(2).gap(6)
          .child(button(`gh-fix-${p.number}`, "Fix CI", true, () => this.fixCi(p)))
          .child(button(`gh-log-${p.number}`, "Logs", false, () => openUrl(p.failed?.[0]?.url ?? `${p.url}/checks`)))));
    };

    const issueRow = (i, idx) => {
      const closed = String(i.state || "OPEN").toUpperCase() === "CLOSED";
      const selected = idx === this.cursorIdx;
      const isPinned = pinnedNums.has(Number(i.number));
      const linked = activeLinkedPrs(i);
      const primaryPr = linked[0] ?? null;
      const prIcon = primaryPr
        ? (primaryPr.state === "MERGED"
          ? "assets/octicons/git-merge.svg"
          : primaryPr.draft
            ? "assets/octicons/git-pull-request-draft.svg"
            : "assets/octicons/git-pull-request.svg")
        : "";
      const prColor = primaryPr
        ? (primaryPr.state === "MERGED"
          ? (t.ansi5 ?? t.accent)
          : primaryPr.draft
            ? t.dim
            : t.accent)
        : t.accent;
      const prLabel = primaryPr
        ? (linked.length > 1 ? `#${primaryPr.number} +${linked.length - 1}` : `#${primaryPr.number}`)
        : "";
      const prTip = linked.length
        ? `${linked.map((pr) => `PR #${pr.number} (${pr.draft && pr.state === "OPEN" ? "DRAFT" : pr.state})${pr.title ? `: ${pr.title}` : ""}`).join("\n")}\nClick to open PR`
        : "";
      const pfKey = ghPrefetchKey(i.repoName, "issue", i.number);
      const prPfKey = primaryPr ? ghPrefetchKey(i.repoName, "pr", primaryPr.number) : "";
      return v_flex().id(`gh-iss-${i.number}`).relative().flex_none().w_full().px(14).py(9).gap(4).border_b(1).border_color(t.border).cursor_pointer()
        .when(isPinned && !selected, (el) => el.bg(`${t.accent}0f`).child(div().absolute().left(0).top(0).bottom(0).w(2).bg(`${t.accent}88`)))
        .when(selected, (el) => el.bg(t.selected).child(div().absolute().left(0).top(0).bottom(0).w(2).bg(t.accent)))
        .hover((s) => s.bg(t.hover))
        .on_hover((over, cx2) => over ? this.schedulePrefetch("issue", i, cx2) : this.cancelPrefetch(pfKey))
        .on_click(() => openGhTab("issue", i))
        .child(h_flex().gap(6).items_center()
          .child(div().flex_none().px(5).py(1).rounded(4).bg(t.raised).text_size(9.5).font_semibold()
            .text_color(closed ? (t.ansi5 ?? t.blocked) : t.done).child(closed ? "CLOSED" : "ISSUE"))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(`#${i.number}`))
          .child(div().flex_1().min_w(0).truncate().font_medium().child(i.title))
          .when(Boolean(primaryPr), (el) => el.child(
            h_flex().id(`gh-iss-pr-${i.number}`).flex_none().px(5).py(1).gap(3).items_center().rounded(4)
              .bg(t.raised).border_1().border_color(t.border)
              .text_size(9.5).font_semibold().text_color(prColor).cursor_pointer()
              .hover((s) => s.border_color(prColor))
              .on_hover((over, cx2) => over
                ? this.schedulePrefetch("pr", { ...primaryPr, repo: i.repo, repoName: i.repoName }, cx2)
                : this.cancelPrefetch(prPfKey))
              .tooltip(prTip)
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => {
                cx.stop_propagation();
                openGhTab("pr", {
                  ...primaryPr,
                  kind: "pr",
                  repo: i.repo,
                  repoName: i.repoName,
                  space: i.space,
                  spaceName: i.spaceName,
                });
              })
              .child(svg(prIcon).size(10).flex_none().text_color(prColor))
              .child(prLabel),
          ))
          .child(pinBtn(i, "issue", isPinned))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(ago(i.updatedAt))))
        .child(h_flex().gap(8).items_center().text_size(11).text_color(t.muted)
          .when(Boolean(i.author), (el) => el.child(div().flex_none().child(i.author)))
          .when(i.comments > 0, (el) => el.child(div().flex_none().text_color(t.dim).child(`${i.comments} comment${i.comments === 1 ? "" : "s"}`))))
        .when((i.labels ?? []).length > 0, (el) => el.child(h_flex().gap(4).flex_wrap().children(
          i.labels.slice(0, 5).map((l, idxL) => labelPill(l, `gh-isl-${i.number}-${idxL}`)),
        )))
        .when(Boolean(i.snippet), (el) => el.child(
          div().w_full().truncate().text_size(10.5).text_color(t.dim).child(i.snippet),
        ));
    };

    const drawItem = (item, idx) => ((item.kind ?? itemKind) === "pr" ? prRow(item, idx) : issueRow(item, idx));
    const rows = [];
    if (displayPinned.length > 0) {
      rows.push(
        h_flex().id("gh-pinned-hdr").h(24).flex_none().w_full().px(14).gap(6).items_center()
          .bg(`${t.accent}18`).border_b(1).border_color(t.border).text_size(10.5).font_medium().text_color(t.accent)
          .child(svg("mods/workspace-chrome/pin.svg").size(10).flex_none().text_color(t.accent))
          .child(`Pinned · ${displayPinned.length}`),
      );
      for (let i = 0; i < displayPinned.length; i++) rows.push(drawItem(displayPinned[i], i));
      if (displayRest.length > 0) {
        rows.push(
          h_flex().id("gh-all-hdr").h(22).flex_none().w_full().px(14).items_center()
            .bg(t.raised).border_b(1).border_color(t.border).text_size(10).font_medium().text_color(t.dim)
            .child(tab === "prs" ? "Pull requests" : "Issues"),
        );
      }
    }
    for (let i = 0; i < displayRest.length; i++) rows.push(drawItem(displayRest[i], displayPinned.length + i));

    const sync = gh.running ? "checking…" : gh.at ? ago(gh.at) : "";
    const cacheTip = entry?.cacheBacked
      ? `SQLite cache: ${entry.totalIndexed ?? 0} items, ${entry.commentsIndexed ?? 0} comments${entry.backfillDone ? " (full history)" : " (indexing history…)"}`
      : "Refresh GitHub";
    const repoLabel = entry?.name ?? space?.name ?? "";

    const searchingAny = remoteSearching || pendingDebounce;

    const emptyText = searchingAny && isLocalPreview
      ? "Searching GitHub…"
      : gh.running && !entry
        ? "Loading GitHub issues & PRs…"
        : !entry
          ? "No GitHub repository in this space"
          : entry.error
            ? entry.error
            : isFiltered
              ? `No ${tab === "prs" ? "PRs" : "issues"} match your filter`
              : tab === "prs"
                ? `No open PRs in ${entry.name}`
                : `No open issues in ${entry.name}`;

    const rangeHint = activeTotal > 0 && items.length > 0
      ? `${(curPage - 1) * pageSize + 1}–${(curPage - 1) * pageSize + items.length}`
      : "";
    const canPrev = curPage > 1 && loadingPage === null;
    const canNext = curPage < totalPages && hasMoreNext && loadingPage === null;
    // Only show pagination bar when there are actually multiple pages (never flash a disabled bar on 1-page searches!)
    const showPager = Boolean(entry && state && !isLocalPreview && (totalPages > 1 || (loadingPage !== null && loadingPage > 1)));

    const resultBadge = !isFiltered ? ""
      : isLocalPreview && searchingAny
        ? (items.length > 0 ? `${items.length} local · syncing…` : "searching…")
        : isLocalPreview
          ? `${items.length} local`
          : remoteSearching
            ? `${activeTotal} · updating…`
            : sb?.source === "sqlite"
              ? `${activeTotal} · db`
              : `${activeTotal} found`;

    const showSuggest = this.inputFocused && this.suggestOpen && sug.items.length > 0;

    return v_flex().id("github-panel").size_full().min_h(0).overflow_hidden().bg(t.chrome).text_color(t.foreground).text_size(13)
      .track_focus(this.handle)
      .on_key_down((ev, cx) => {
        const k = (ev.key ?? "").toLowerCase();
        const mod = Boolean(ev.modifiers?.control || ev.modifiers?.platform);

        if (this.inputFocused) {
          const list = this._lastSug?.items ?? [];
          if (mod && k === "space") {
            cx.stop_propagation();
            this.toggleQualifierMenu(cx);
            return;
          }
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
              this.suggestForce = false;
              this.suggestPicked = false;
              cx.stop_propagation();
              cx.notify();
              return;
            }
          } else if ((k === "down" || (mod && k === "n")) && this.lastShownItems.length > 0) {
            this.cursorIdx = this.cursorIdx < 0 ? 0 : Math.min(this.lastShownItems.length - 1, this.cursorIdx + 1);
            this.scroll.scroll_to_item(this.cursorIdx);
            cx.stop_propagation();
            cx.notify();
            return;
          } else if ((k === "up" || (mod && k === "p")) && this.lastShownItems.length > 0) {
            this.cursorIdx = this.cursorIdx <= 0 ? -1 : this.cursorIdx - 1;
            if (this.cursorIdx >= 0) this.scroll.scroll_to_item(this.cursorIdx);
            cx.stop_propagation();
            cx.notify();
            return;
          } else if (k === "tab") {
            cx.stop_propagation();
            this.toggleQualifierMenu(cx);
            return;
          } else if (k === "escape") {
            cx.stop_propagation();
            if (this.cursorIdx >= 0) {
              this.cursorIdx = -1;
              cx.notify();
            } else if (this.query[this.tab]) {
              this.clearSearchText(cx);
            } else {
              this.input.blur();
              cx.notify();
            }
            return;
          }
          return;
        }

        // List keyboard navigation when input is not focused
        if (k === "down" && this.lastShownItems.length > 0) {
          this.cursorIdx = Math.min(this.lastShownItems.length - 1, this.cursorIdx + 1);
          this.scroll.scroll_to_item(this.cursorIdx);
          const curItem = this.lastShownItems[this.cursorIdx];
          if (curItem) this.schedulePrefetch(curItem.kind ?? (tab === "prs" ? "pr" : "issue"), curItem, cx);
          cx.stop_propagation();
          cx.notify();
        } else if (k === "up" && this.lastShownItems.length > 0) {
          this.cursorIdx = Math.max(0, this.cursorIdx - 1);
          this.scroll.scroll_to_item(this.cursorIdx);
          const curItem = this.lastShownItems[this.cursorIdx];
          if (curItem) this.schedulePrefetch(curItem.kind ?? (tab === "prs" ? "pr" : "issue"), curItem, cx);
          cx.stop_propagation();
          cx.notify();
        } else if (k === "enter" && this.cursorIdx >= 0 && this.lastShownItems[this.cursorIdx]) {
          const item = this.lastShownItems[this.cursorIdx];
          openGhTab(item.kind ?? (tab === "prs" ? "pr" : "issue"), item);
          cx.stop_propagation();
        } else if (k === "/" && !mod) {
          this.input.focus();
          cx.stop_propagation();
        } else if (k === "escape" && isFiltered) {
          this.resetAllFilters(cx);
          cx.stop_propagation();
        }
      })
      // Header + PRs/Issues tabs + Search bar + Quick filter chips
      .child(v_flex().flex_none().px(14).pt(10).pb(8).gap(7).border_b(1).border_color(t.border)
        .child(h_flex().gap(8).items_center()
          .child(div().font_semibold().child("GitHub"))
          .when(Boolean(repoLabel), (el) => el.child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(repoLabel)))
          .when(!repoLabel, (el) => el.child(div().flex_1()))
          .child(div().id("gh-refresh").flex_none().text_size(11).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
            .tooltip(cacheTip)
            .on_click((_e, cx) => this.manualRefresh(cx))
            .child(entry?.backfilling ? `${sync ? `${sync} · ` : ""}indexing…` : sync ? `${sync} · refresh` : "refresh"))
          .child(div().id("gh-settings").size(20).flex_none().flex().items_center().justify_center().rounded(4).cursor_pointer()
            .text_color(t.dim).hover((s) => s.bg(t.raised).text_color(t.foreground))
            .tooltip("GitHub settings")
            .on_mouse_down("left", stop)
            .on_click((_e, cx) => {
              cx.stop_propagation();
              openOverlay({ mod: "github-panel", kind: "popup", width: 260, height: 204, props: { picker: true } });
            })
            .child(svg("mods/workspace-chrome/settings.svg").size(12))))
        .child(h_flex().gap(5).items_center()
          .child(tabChip("prs", "PRs", prTotal))
          .child(tabChip("issues", "Issues", issTotal))
          .when(Boolean(entry?.name), (el) => el.child(
            h_flex().id("gf-insights").h(24).px(9).gap(4).items_center().rounded(12).text_size(11.5).border_1().cursor_pointer()
              .border_color(t.border).bg(t.background).text_color(t.muted)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip(`Open ${entry.name} Insights`)
              .on_click(() => openGhInsightsTab(entry))
              .child(svg("assets/octicons/table.svg").size(11).flex_none().text_color(t.dim))
              .child("Insights"),
          ))
          .when(Boolean(resultBadge), (el) => el
            .child(div().flex_1())
            .child(h_flex().flex_none().gap(5).items_center()
              .when(remoteSearching, (s) => s.child(svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.accent).spin(900)))
              .child(div().text_size(10.5).text_color(remoteSearching ? t.muted : t.accent).child(resultBadge)))))
        // Search input box
        .child(h_flex().id("gh-filter-box").h(30).px(8).gap(6).items_center().rounded(7).border_1()
          .border_color(this.inputFocused ? t.accent : t.border).bg(t.background)
          .on_mouse_down("left", (_e, cx) => { try { this.input.focus(); } catch {} cx.stop_propagation(); })
          .child(remoteSearching
            ? svg("mods/workspace-chrome/spinner.svg").size(13).flex_none().text_color(t.accent).spin(900)
            : svg("mods/workspace-chrome/search.svg").size(13).flex_none().text_color(this.inputFocused ? t.accent : t.dim))
          .child(Input.new(this.input).flex_1().min_w(0).h_full().text_size(12).text_color(t.foreground))
          .when(Boolean(rawQuery), (el) => el.child(
            div().id("gh-filter-clear").flex_none().px(4).py(1).rounded(4).text_size(11).text_color(t.dim)
              .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip("Clear search (Esc)")
              .on_mouse_down("left", (ev, cx) => { cx.stop_propagation(); this.clearSearchText(cx); })
              .child("×"),
          ))))
      .when(Boolean(gh.error || (rows.length > 0 && entry?.error)), (el) => el.child(v_flex().flex_none().px(14).py(8).gap(2).bg(t.raised).border_b(1).border_color(t.border)
        .child(div().text_size(12).text_color(t.blocked).child(`GitHub: ${gh.error || entry?.error}`))))
      .when(Boolean(pageError), (el) => el.child(h_flex().flex_none().px(14).py(6).gap(8).items_center().bg(t.raised).border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(TRANSIENT_ERROR.test(pageError) ? t.muted : t.blocked)
          .child(TRANSIENT_ERROR.test(pageError) ? "GitHub didn't respond in time — showing local matches." : pageError))
        .child(div().id("gh-retry-search").flex_none().px(6).py(1).rounded(4).border_1().border_color(t.border).bg(t.background)
          .text_size(10.5).text_color(t.foreground).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.triggerRemoteSearch(1, cx, { force: true })).child("Retry"))))
      // Results list + floating auto-suggest overlay + Back-to-top button
      .child(div().flex_1().min_h(0).w_full().relative().overflow_hidden()
        .child(
          v_flex().id("github-list").size_full().overflow_y_scrollbar().track_scroll(this.scroll)
            .on_scroll_wheel((_e, cx) => this.scheduleScrollCheck(cx))
            .children(rows)
            .when(rows.length === 0, (el) => el.child(
              v_flex().p(24).gap(10).items_center()
                .when(searchingAny && isLocalPreview, (s) => s.child(svg("mods/workspace-chrome/spinner.svg").size(16).text_color(t.accent).spin(900)))
                .child(div().text_center().text_size(12).text_color(t.dim).child(emptyText))
                .when(isFiltered && !searchingAny, (s) => s.child(
                  button("gh-empty-reset", "Reset filters", false, () => this.resetAllFilters(cx)),
                )),
            )),
        )
        // Floating context-aware auto-suggest overlay (never shifts list layout!)
        .when(showSuggest, (el) => el.child(
          v_flex().id("gh-suggest").absolute().top(4).left(10).right(10).rounded(8).overflow_hidden()
            .bg(t.popover ?? t.chrome).border_1().border_color(t.accent)
            .child(h_flex().px(10).py(5).items_center().justify_between().border_b(1).border_color(t.border).bg(t.raised)
              .text_size(10).text_color(t.dim)
              .child(sug.kind === "key" ? "Qualifiers" : "Suggestions")
              .child("↑↓ select · Tab complete · Enter search"))
            .children(sug.items.map((item, idx) => {
              const active = idx === this.suggestIdx;
              return h_flex().id(`gh-sug-${idx}`).px(10).py(5).gap(7).items_center().cursor_pointer()
                .bg(active ? t.selected : (t.popover ?? t.chrome))
                .hover((s) => s.bg(t.hover))
                .on_mouse_down("left", (ev, cx) => {
                  cx.stop_propagation();
                  this.acceptSuggestion(sug.tok, item, item.complete, cx);
                })
                .when(Boolean(item.color), (c) => c.child(div().size(8).rounded(4).flex_none().bg(item.color)))
                .child(div().flex_none().text_size(11.5).font_medium().text_color(active ? t.foreground : t.accent).child(item.label))
                .when(Boolean(item.desc), (d) => d.child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(item.desc)));
            })),
        ))
        // Floating back-to-top pill
        .when(this.showTop && rows.length > 0 && !showSuggest, (el) => el.child(
          h_flex().id("gh-scroll-top").absolute().right(12).bottom(10).h(24).px(8).gap(4).items_center().rounded(12)
            .bg(t.raised).border_1().border_color(t.border).text_size(11).text_color(t.muted).cursor_pointer()
            .hover((s) => s.bg(t.hover).text_color(t.foreground).border_color(t.accent))
            .tooltip("Back to top")
            .on_mouse_down("left", stop)
            .on_click((_e, cx) => { cx.stop_propagation(); this.scroll.scroll_to_item(0); this.showTop = false; cx.notify(); })
            .child("↑ Top"),
        )))
      // Pagination footer bar (only when multiple pages exist)
      .when(showPager, (el) => el.child(
        h_flex().id("gh-pager").h(36).flex_none().w_full().px(10).gap(6).items_center()
          .bg(t.chrome).border_t(1).border_color(t.border)
          .when(curPage > 2, (b) => b.child(pageBtn("gh-pg-first", "« 1", loadingPage === null, (cx) => this.goToPage(1, entry, state, space, cx))))
          .child(pageBtn("gh-pg-prev", "← Prev", canPrev, (cx) => this.goToPage(curPage - 1, entry, state, space, cx)))
          .child(div().flex_1().min_w(0).text_center().truncate().text_size(11).text_color(t.dim)
            .child(loadingPage !== null
              ? `Loading p.${loadingPage}…`
              : rangeHint
                ? `${curPage} / ${totalPages} · ${rangeHint}`
                : `Page ${curPage} / ${totalPages}`))
          .child(pageBtn("gh-pg-next", "Next →", canNext, (cx) => this.goToPage(curPage + 1, entry, state, space, cx))),
      ));
  }
}
