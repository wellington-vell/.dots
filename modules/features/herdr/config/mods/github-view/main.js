// Full-tab GitHub Issue & PR viewer styled after GitHub Primer (Dark & Light Default).
// Features: sticky GitHub PR/issue header, full GFM rendering (inline code pills, bordered zebra
// tables, collapsible <details>/<summary>, bat 24-bit highlighted code blocks with Copy button,
// smart PR/issue/comment links with Octicons, task lists, GitHub alerts, reactions, user avatars),
// authenticated private-repo images (with side-by-side lightbox), inline animated-WebP video
// playback via ffmpeg, CI checks, review threads, and PR diff inspection.

import { div, image, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, VirtualListScrollHandle, InputState } from "gpui-base";
import { spaces, panes, theme, settings, props, closeOverlay, shared, checking } from "herdr";
import { parseRichBody } from "./lib/rich/media.js";
import { prewarmBlocks } from "./lib/rich/markdown.js";
import { ghTheme } from "./theme.js";
import { RichView } from "./lib/rich/view.js";
import { ago, openExternal as openUrl } from "./lib/rich/util.js";
import { ghTabs, ghTabKey, ghOpenRequests, ghItemOpenKey, openGhTab, openGhInsightsTab, openLinearTab } from "./lib/issue-tabs.js";
import { openViewerTab } from "./lib/viewer-tabs.js";
import { published } from "./lib/published.js";
import { REOPEN_FRESH_MS, prefetchGhItem, ghPrefetchKey } from "./lib/gh-prefetch.js";
import { execGh } from "./lib/gh-client.js";
import { countChecks, mutationReader, togglePin } from "./lib/github-store.js";
import { findAgents, lastKnownAgents, openAgentPicker } from "./lib/agent-launcher.js";
import { rebuildNixos } from "./lib/nixos.js";
import { InsightsView } from "./insights.js";
import { formatRoleBadge, formatCommitDate, ICON, fmtNum, ghPickerViews } from "./format.js";
import { Api } from "./api.js";
import { FilesTab } from "./files-tab.js";
import { SidebarEdit } from "./sidebar-edit.js";
import { Sidebar } from "./sidebar.js";
import { MergeBox } from "./merge-box.js";
import { Conversation } from "./conversation.js";
import { AgentTasks } from "./agent-tasks.js";

const ghCompare = globalThis[Symbol.for("herdr.ghComparePick.v1")] ??= { pick: null };
let ghViewSeq = 1;

// How RichView draws this viewer's media and markdown: names, sizes and palette keys.
const RICH = {
  mod: "github-view", compare: ghCompare, r: 6, soft: "border", dim: "fgMuted", primary: "openBg",
  tagBg: "branchBg", tagFg: "branchFg", stageBg: "#010409", loadW: 420, loadH: 44, maxImageH: 540,
  maxVideoW: 820, maxVideoH: 500, barH: 4, compareLabel: "Compare (Alt+Click)",
  emptyText: "No description provided.", emptyItalic: true,
};

// herdr-perf finds the class by this shape: `extends` one name.
const Base = AgentTasks(Conversation(MergeBox(Sidebar(SidebarEdit(FilesTab(Api(RichView)))))));
export default class GhView extends Base {
  init(initialProps, cx) {
    this.p = initialProps ?? props() ?? {};
    if (this.p?.kind === "insights") {
      this.insights = new InsightsView();
      this.insights.init(this.p, cx);
      return;
    }
    this.insights = null;
    if (this.p?.role === "stack-menu") {
      this.handle = cx.focus_handle();
    if (this.p?.overlay) this.handle.focus();
      this.handle.focus();
      return;
    }
    if (this.p?.role === "agent-action-menu") {
      // Its old place: herdr-perf, which is in a repository of its own, still asks for it here.
      const { overlay, menuTitle: title, ...rest } = this.p;
      if (overlay) closeOverlay(overlay);
      openAgentPicker({ ...rest, title });
      return;
    }
    if (this.p?.role === "sidebar-picker") {
      this.handle = cx.focus_handle();
    if (this.p?.overlay) this.handle.focus();
      this.pickerQuery = "";
      this.lockReason = "";
      const ph = {
        labels: "Filter labels…",
        assignees: "Filter people…",
        reviewers: "Filter reviewers…",
        projects: "Filter projects…",
        milestone: "Filter milestones…",
        issueType: "Filter types…",
        fields: "Filter fields…",
        issueField: this.p?.field?.kind === "date" ? "YYYY-MM-DD" : this.p?.field?.kind === "number" ? "Enter number…" : this.p?.field?.kind === "text" ? "Enter value…" : "Filter options…",
        projectField: this.p?.field?.kind === "date" ? "YYYY-MM-DD" : this.p?.field?.kind === "number" ? "Enter number…" : this.p?.field?.kind === "text" ? "Enter value…" : "Choose an option",
        createSubIssue: "Sub-issue title…",
        addSubIssue: "Filter existing issues…",
        development: this.p?.isPr ? "Filter issues…" : "Filter pull requests…",
      }[this.p?.kind] || "Filter…";
      const initVal = (this.p?.kind === "issueField" || this.p?.kind === "projectField") && this.p?.field?.kind !== "single_select"
        ? String(this.p?.field?.rawValue ?? this.p?.field?.value ?? "")
        : "";
      this.pickerQuery = initVal;
      this.subBodyQuery = "";
      this.subTypeId = "";
      this.pickerInput = InputState.new({ value: initVal, placeholder: ph });
      this.pickerInput.on("change", (_e, cx2) => {
        this.pickerQuery = this.pickerInput.value();
        cx2.notify();
      });
      if (this.p?.kind === "createSubIssue") {
        this.subBodyInput = InputState.new({ value: "", placeholder: "Optional description…" });
        this.subBodyInput.on("change", (_e, cx2) => {
          this.subBodyQuery = this.subBodyInput.value();
          cx2.notify();
        });
      }
      if (this.p?.kind === "lock" || this.p?.kind === "subIssueMenu") {
        this.handle.focus();
      } else {
        cx.timer.after(15, () => { try { this.pickerInput.focus(); } catch {} });
      }
      return;
    }
    this.viewId = `ghv-${Date.now()}-${ghViewSeq++}`;
    this.newMutations = mutationReader();
    const initOpenKey = ghItemOpenKey(this.p?.repoName, this.p?.kind, this.p?.number);
    this.lastOpenReqAt = (initOpenKey && ghOpenRequests.get(initOpenKey)?.at) || 0;
    this._cachedSnap = null;
    this.prefetchSeq = 0;
    this.prefetchKey = "";
    ghPickerViews.set(this.viewId, this);
    this._pendingActions = [];
    this.handle = cx.focus_handle();
    if (this.p?.overlay) this.handle.focus();
    this.convScroll = ScrollHandle.new();
    this.commitsScroll = ScrollHandle.new();
    this.filesScroll = VirtualListScrollHandle.new();
    this.width = 960;
    this.tab = "conversation"; // "conversation" | "commits" | "files"
    this.loading = false;
    this.error = null;
    this.issue = null;
    this.pr = null;
    this.prMeta = null;
    this.prStack = null;
    this.stackExpanded = true;
    this.mentions = [];
    this.mentionsExpanded = false;
    this.repoId = "";
    this.parentIssue = null;
    this.subIssues = [];
    this.subIssuesSummary = { total: 0, completed: 0, percentCompleted: 0 };
    this.subIssuesExpanded = true;
    this.stackMergeStatus = "";
    this.repoMergeMeta = null;
    this.sidebar = null;
    this.linearIssues = [];
    this.viewerLogin = "";
    this.subToggling = false;
    this.requestingReviewers = new Set();
    this.pickerBusy = new Set();
    this.repoOptions = null;
    this.repoOptionsLoading = false;
    this.commits = [];
    this.commitsTotalCount = 0;
    this.expandedCommits = new Set();
    this.expandedCommitGroups = new Set();
    this.expandedMentionGroups = new Set();
    this.expandedProjects = new Set();
    this.collapseAnims = new Map();
    this.collapseHeights = new Map();
    this.collapseAnimSeq = 0;
    this.mergeMethod = "merge";
    this.showMergeMenu = false;
    this.mergeConfirming = false;
    this.mergeDeleteBranch = true;
    this.mergeAdminBypass = false;
    this.merging = false;
    this.reverting = false;
    this.branchBusy = null;
    this.updatingBranch = false;
    this.markingReady = false;
    this.mergeError = null;
    this.knownAgentsList = lastKnownAgents();
    this.conflictFiles = null;
    this.conflictFilesLoading = false;
    this.showAllConflictFiles = false;
    this.bodyParsed = { blocks: [], mediaList: [], htmlLinks: new Map() };
    this.timeline = [];
    this.showChecks = false;
    this.diffLoading = false;
    this.diffLoaded = false;
    this.diffMap = null;
    this.diffError = null;
    this.restPrFiles = null;
    this.fileDiffLoading = new Set();
    this.fileDiffFailed = new Set();
    this.openFiles = new Set();
    this.expandedDirs = new Set();
    this.filesViewMode = (() => {
      try { return localStorage.getItem("ghViewFilesMode") === "flat" ? "flat" : "tree"; } catch { return "tree"; }
    })();
    this.filesFilterQuery = "";
    this.filesFilterFocused = false;
    this.filesFilterInput = InputState.new({ value: "", placeholder: "Filter files…" });
    this.filesFilterInput.on("change", (_e, cx2) => {
      const next = this.filesFilterInput.value();
      if (next !== this.filesFilterQuery) {
        this.filesFilterQuery = next;
        this.invalidateFilesRows();
        cx2.notify();
      }
    });
    this.filesFilterInput.on("focus", (_e, cx2) => {
      this.filesFilterFocused = true;
      cx2.notify();
    });
    this.filesFilterInput.on("blur", (_e, cx2) => {
      this.filesFilterFocused = false;
      cx2.notify();
    });
    this._filesRowsVersion = 0;
    this._filesLayoutCache = null;
    this._filesTreeCache = null;
    this.collapsedThreads = new Set();
    if (!this.initRich(cx)) return;
    cx.spawn(async (cx) => {
      const list = await findAgents();
      if (list) {
        this.knownAgentsList = list;
        cx.notify();
      }
    });
    this.load(cx);
  }

  close() {
    if (this.insights) {
      this.insights.close();
      return;
    }
    if (this.viewId) ghPickerViews.delete(this.viewId);
    this.convScroll?.release();
    this.commitsScroll?.release();
    this.filesScroll?.release();
    this.filesFilterInput?.release();
    this.pickerInput?.release();
    this.subBodyInput?.release();
  }

  toggleCollapsible(key, currentOpen, setOpen, cx) {
    const nextOpen = !currentOpen;
    setOpen(nextOpen);
    const curAnim = this.collapseAnims.get(key);
    const from = curAnim ? curAnim.progress : (currentOpen ? 1 : 0);
    const to = nextOpen ? 1 : 0;
    const seq = ++this.collapseAnimSeq;
    const duration = nextOpen ? 185 : 155;
    const start = Date.now();
    this.collapseAnims.set(key, { seq, from, to, progress: from });
    cx.notify();

    const step = (cx2) => {
      const a = this.collapseAnims.get(key);
      if (!a || a.seq !== seq) return;
      const t = Math.min(1, (Date.now() - start) / duration);
      const ease = 1 - (1 - t) ** 3;
      a.progress = from + (to - from) * ease;
      if (t >= 1) {
        this.collapseAnims.delete(key);
        cx2.notify();
        return;
      }
      cx2.notify();
      cx2.timer.after(16, step);
    };
    cx.timer.after(16, step);
  }

  wrapCollapsible(key, isOpen, buildBody, estHeight = 140) {
    const anim = this.collapseAnims?.get(key);
    if (!isOpen && !anim) return null;
    const progress = anim ? anim.progress : 1;
    const natH = this.collapseHeights?.get(key) || estHeight;
    const inner = div().w_full()
      .on_size_change(({ height }, cx2) => {
        const z = Number(settings()?.zoom) || 1;
        const h = Math.ceil((height || 0) / z);
        if (h > 4 && Math.abs(h - (this.collapseHeights?.get(key) || 0)) > 2) {
          this.collapseHeights.set(key, h);
          if (this.collapseAnims?.has(key)) cx2.notify();
        }
      })
      .child(buildBody());
    if (!anim) return inner;
    return div().w_full().overflow_hidden()
      .h(Math.max(0, Math.round(natH * progress)))
      .opacity(Math.max(0, Math.min(1, progress * 1.15)))
      .child(inner);
  }

  get rich() { return RICH; }
  palette() { return ghTheme(theme()); }

  resolveLocalRepo(repoName) {
    const slug = String(repoName || "").toLowerCase();
    if (!slug) return this.p?.repo || null;
    if (this.p?.repo && String(this.p?.repoName || "").toLowerCase() === slug) return this.p.repo;
    const gh = published("hub.github");
    for (const entry of Object.values(gh?.repos ?? {})) {
      if (String(entry?.name || "").toLowerCase() === slug && entry.repo) return entry.repo;
    }
    return null;
  }

  openCommit(cm) {
    if (!cm) return;
    const urlStr = String(cm.url || "");
    const urlMatch = urlStr.match(/^https?:\/\/github\.com\/([^/\s#?]+\/[^/\s#?]+)\/(?:commit|pull\/\d+\/commits)\/([0-9a-f]{7,40})(?:[/?#].*)?$/i);
    const repoName = cm.repoName || urlMatch?.[1] || this.p?.repoName || "";
    const fullHash = cm.oid || urlMatch?.[2] || "";
    if (!fullHash) {
      if (urlStr) openUrl(urlStr);
      return;
    }
    const root = this.resolveLocalRepo(repoName);
    if (!root && !repoName) {
      if (urlStr) openUrl(urlStr);
      return;
    }
    const hash = cm.shortOid || fullHash.slice(0, 7);
    const subject = String(cm.headline || "");
    const author = Array.isArray(cm.authors)
      ? cm.authors.map((a) => a?.login || a?.name).filter(Boolean).join(", ")
      : String(cm.author || "");
    const when = cm.at ? ago(cm.at) : (cm.committedDate ? formatCommitDate(cm.committedDate) : "");
    const name = subject ? `${hash} · ${subject.slice(0, 22)}` : hash;
    void openViewerTab(name, {
      kind: "commit",
      root: root || null,
      repoName,
      hash,
      fullHash,
      subject,
      author,
      when,
      url: urlStr || (repoName ? `https://github.com/${repoName}/commit/${fullHash}` : ""),
    });
  }

  openLink(url) {
    if (!url) return;
    const raw = String(url);
    const commitM = raw.match(/^https?:\/\/github\.com\/([^/\s#?]+\/[^/\s#?]+)\/(?:commit|pull\/\d+\/commits)\/([0-9a-f]{7,40})(?:[/?#].*)?$/i);
    if (commitM) {
      this.openCommit({ repoName: commitM[1], oid: commitM[2], url: raw });
      return;
    }
    const ghM = raw.match(/^https?:\/\/github\.com\/([^/\s#?]+\/[^/\s#?]+)\/(pull|issues)\/(\d+)(?:[/?#].*)?$/i);
    if (ghM) {
      const repoName = ghM[1];
      const kind = ghM[2].toLowerCase() === "pull" ? "pr" : "issue";
      const number = Number(ghM[3]);
      let repo = this.resolveLocalRepo(repoName);
      let title = "";
      const gh = published("hub.github");
      for (const entry of Object.values(gh?.repos ?? {})) {
        if (String(entry?.name || "").toLowerCase() !== repoName.toLowerCase()) continue;
        if (!repo && entry.repo) repo = entry.repo;
        const list = kind === "pr" ? (entry.prs ?? []) : (entry.issues ?? []);
        const hit = list.find((x) => Number(x?.number) === number);
        if (hit?.title) title = hit.title;
        break;
      }
      openGhTab(kind, { repoName, repo, number, title: title || `${repoName}#${number}`, url: raw });
      return;
    }
    const blobM = raw.match(/^https?:\/\/github\.com\/([^/\s#?]+\/[^/\s#?]+)\/blob\/[^/\s#?]+\/([^#?]+)(?:#L(\d+)(?:-L(\d+))?)?/i);
    if (blobM) {
      const root = this.resolveLocalRepo(blobM[1]);
      if (root) {
        let relPath = blobM[2];
        try { relPath = decodeURIComponent(relPath); } catch {}
        const name = relPath.split("/").pop() || relPath;
        const line = blobM[3] ? Number(blobM[3]) : null;
        void openViewerTab(name, { kind: "file", root, path: relPath }, line ? { jump: { line } } : {});
        return;
      }
    }
    const linM = raw.match(/^https?:\/\/linear\.app\/[^/\s#?]+\/issue\/([A-Z][A-Z0-9]*-\d+)(?:\/[^\s#?]*)?/i);
    if (linM) {
      openLinearTab({ identifier: linM[1].toUpperCase(), url: raw });
      return;
    }
    return openUrl(raw);
  }
  lightboxTitle() { return this.p?.repoName && this.p?.number ? `${this.p.repoName} #${this.p.number}` : ""; }
  commentBodies() {
    return this.timeline.flatMap((t) => [
      t.parsed,
      ...(t.kind === "review" ? (t.threads ?? []).flatMap((th) => th.comments ?? []) : t.kind === "thread" ? t.comments ?? [] : []).map((c) => c.parsed),
    ]);
  }

  registerTab() {
    const space = spaces().find((s) => s.active);
    const activeTab = space?.tabs?.find((t) => t.active);
    const k = ghTabKey(space?.id ?? "", this.p);
    if (k && activeTab && panes().some((pn) => pn.tab === activeTab.id && pn.mod === "github-view")) {
      ghTabs.set(k, activeTab.id);
    }
  }

  toggleTaskCheckbox(target, markerOffset, nextChecked, cx) {
    if (!target || typeof target.getBody !== "function" || !target.endpoint) return;
    const prevBody = target.getBody();
    if (typeof prevBody !== "string" || markerOffset < 0 || markerOffset >= prevBody.length) return;
    const curChar = prevBody[markerOffset];
    if (curChar !== " " && curChar !== "x" && curChar !== "X") return;

    const nextBody = prevBody.slice(0, markerOffset) + (nextChecked ? "x" : " ") + prevBody.slice(markerOffset + 1);
    const prevParsed = target.getParsed();
    const nextParsed = parseRichBody(nextBody, target.bodyHtml || "", this.p?.repoName || "");
    const baseCtx = this.makeLinkCtx(nextParsed);
    prewarmBlocks(nextParsed.blocks, baseCtx);

    target.setBody(nextBody, nextParsed);
    this.taskError = null;
    cx.notify();

    const seq = this.seq;
    const method = target.method || "PATCH";
    const touch = this.cacheTouch();
    cx.spawn(async (cx) => {
      const res = await execGh(["api", "-X", method, target.endpoint, "--input", "-"], { input: { body: nextBody }, cwd: this.p?.repo, timeout: 20_000 });
      if (res?.code === 0) touch();
      if (this.seq !== seq) return;
      if (!res || res.code !== 0) {
        target.setBody(prevBody, prevParsed);
        this.taskError = `Couldn't update checkbox: ${(res?.stderr || "permission denied or API error").trim().split("\n")[0].slice(0, 120)}`;
        cx.notify();
        cx.timer.after(4500, (cx2) => {
          this.taskError = null;
          cx2.notify();
        });
      }
    });
  }

  scheduleHoverPrefetch(kind, item, cx, delayMs = 120) {
    if (checking() || !item?.repoName || !item?.number) return;
    const key = ghPrefetchKey(item.repoName, kind, item.number);
    if (!key) return;
    const seq = ++this.prefetchSeq;
    this.prefetchKey = key;
    const target = {
      kind: kind === "pr" ? "pr" : "issue",
      repoName: item.repoName,
      number: Number(item.number),
      repo: item.repo || null,
    };
    cx.timer.after(delayMs, () => {
      if (this.prefetchSeq !== seq || this.prefetchKey !== key) return;
      prefetchGhItem(target);
    });
  }

  cancelHoverPrefetch(key = "") {
    if (!key || this.prefetchKey === key) {
      this.prefetchSeq++;
      this.prefetchKey = "";
    }
  }

  makeLinkCtx(parsed) {
    const state = this.pr?.state || (this.issue?.state || "open").toUpperCase();
    return {
      repoName: this.p?.repoName || "",
      number: this.p?.number || null,
      title: this.issue?.title || this.p?.title || "",
      state,
      isDraft: Boolean(this.pr?.isDraft),
      htmlLinks: parsed?.htmlLinks || new Map(),
      refDefs: parsed?.refDefs || null,
      footnoteIndex: parsed?.blocks?.footnoteIndex || null,
    };
  }

  // A pull request changed in another view: this one, or another of its stack.
  showMutation(mut, cx) {
    if (mut.sourceViewId === this.viewId || mut.fromLiveLoad || mut.kind !== "pr" || this.p?.kind !== "pr") return;
    if (String(mut.repoName).toLowerCase() !== String(this.p.repoName || "").toLowerCase()) return;
    const changed = (n) => mut.numbers.includes(Number(n));
    const self = changed(this.p.number), merged = mut.state === "MERGED", hasDraft = typeof mut.draft === "boolean";
    const inStack = Boolean(this.prStack?.entries?.some((e) => changed(e.number)));
    if (!self && !inStack) return;
    if (self && merged) {
      if (this.pr) this.pr.state = "MERGED";
      if (this.issue) this.issue.state = "closed";
      if (this.prMeta) Object.assign(this.prMeta, { merged: true, mergedAt: new Date().toISOString() });
    } else if (self && hasDraft) {
      if (this.pr) this.pr.isDraft = mut.draft;
      for (const it of [this.pr, this.prMeta]) if (!mut.draft && it?.mergeStateStatus === "DRAFT") it.mergeStateStatus = "UNKNOWN";
    }
    const now = merged ? { state: "MERGED" } : hasDraft ? { isDraft: mut.draft } : null;
    if (inStack && now) this.prStack = { ...this.prStack, entries: this.prStack.entries.map((e) => (changed(e.number) ? { ...e, ...now } : e)) };
    cx.timer.after(0, (cx2) => this.load(cx2, {
      force: true,
      ...(merged ? { expectMergedNums: mut.numbers } : {}),
      ...(self && hasDraft ? { expectDraft: mut.draft } : {}),
    }));
  }

  // The pull requests that close this issue, as in hub.github's lists.
  linkedPrRefs() {
    return (this.sidebar?.linkedPrs ?? []).map((pr) => ({
      number: Number(pr.number),
      title: String(pr.title || ""),
      state: String(pr.state || "OPEN").toUpperCase(),
      draft: Boolean(pr.isDraft),
      url: String(pr.url || ""),
    }));
  }

  togglePin(isPr, cx) {
    const slug = String(this.p?.repoName || "").toLowerCase();
    const num = Number(this.p?.number);
    if (!slug || !Number.isFinite(num) || num <= 0) return;
    const kind = isPr ? "pr" : "issue";
    const issue = this.issue ?? {}, pr = this.pr ?? {};
    togglePin(slug, kind, {
      number: num,
      title: issue.title ?? this.p?.title,
      url: issue.html_url ?? this.p?.url,
      state: pr.state || issue.state,
      author: issue.user?.login,
      assignees: (issue.assignees ?? []).map((u) => u?.login).filter(Boolean),
      labels: (issue.labels ?? []).map((l) => ({ name: l.name, color: l.color ?? "" })),
      updatedAt: Date.parse(issue.updated_at || "") || Date.now(),
      comments: issue.comments,
      linkedPrs: isPr ? [] : this.linkedPrRefs(),
      draft: pr.isDraft,
      branch: pr.headRefName,
      base: pr.baseRefName,
      additions: pr.additions,
      deletions: pr.deletions,
      review: pr.reviewDecision,
      ...countChecks({ nodes: pr.statusCheckRollup ?? [] }),
      stack: this.prStack ? { number: this.prStack.number, size: this.prStack.size, position: this.prStack.position } : null,
    });
    cx.notify();
  }

  render(cx) {
    if (this.insights) return this.insights.render(cx);
    if (this.p?.role === "agent-action-menu") return div();
    if (this.p?.role === "stack-menu") return this.renderStackMenuPopup();
    if (this.p?.role === "sidebar-picker") return this.renderSidebarPickerPopup(cx);
    shared("hub.ghView.sidebarTick");
    shared("hub.ghView.openTick");
    this.drainSidebarActions(cx);
    const openKey = ghItemOpenKey(this.p?.repoName, this.p?.kind, this.p?.number);
    const openReq = openKey ? ghOpenRequests.get(openKey) : null;
    if (openReq && typeof openReq.at === "number" && openReq.at > this.lastOpenReqAt) {
      this.lastOpenReqAt = openReq.at;
      cx.timer.after(0, (cx2) => this.load(cx2, { maxAgeMs: REOPEN_FRESH_MS }));
    }
    for (const mut of this.newMutations()) this.showMutation(mut, cx);
    const gh = ghTheme(theme());
    const mono = settings().font_family ?? "JetBrains Mono";
    const p = this.p;
    const isPr = p.kind === "pr" || Boolean(this.issue?.pull_request);
    const state = this.pr?.state || (this.issue?.state || "open").toUpperCase();
    const isDraft = Boolean(this.pr?.isDraft);

    const statePill = isPr
      ? (isDraft ? { label: "Draft", bg: gh.draftBg, fg: gh.draftFg, icon: ICON.prDraft }
        : state === "MERGED" ? { label: "Merged", bg: gh.mergedBg, fg: gh.mergedFg, icon: ICON.prMerged }
        : state === "CLOSED" ? { label: "Closed", bg: gh.closedBg, fg: gh.closedFg, icon: ICON.prClosed }
        : { label: "Open", bg: gh.openBg, fg: gh.openFg, icon: ICON.prOpen })
      : (state === "CLOSED"
        ? { label: "Closed", bg: gh.mergedBg, fg: gh.mergedFg, icon: ICON.issueClosed }
        : { label: "Open", bg: gh.openBg, fg: gh.openFg, icon: ICON.issueOpen });

    const showSidebar = this.tab === "conversation" && Boolean(this.issue);
    const wideSidebar = showSidebar && this.width >= 900;
    const sidebarW = 280;
    const sidebarGap = 24;
    const maxPageW = wideSidebar ? 1280 : 1012;
    const availPageW = Math.min(Math.max(360, this.width - 48), maxPageW);
    const contentW = wideSidebar ? Math.max(360, availPageW - sidebarW - sidebarGap) : availPageW;
    const showAvatars = contentW >= 640;
    const title = this.issue?.title ?? p.title ?? `#${p.number ?? ""}`;
    const labels = this.issue?.labels ?? [];
    const checks = this.pr?.statusCheckRollup ?? [];
    const failedChecks = checks.filter((c) => ["FAILURE", "CANCELLED", "TIMED_OUT", "ERROR"].includes((c.conclusion || c.state || "").toUpperCase()));
    const pendingChecks = checks.filter((c) => (c.__typename === "CheckRun" && (c.status || "").toUpperCase() !== "COMPLETED") || (c.state || "").toUpperCase() === "PENDING");
    const passedChecks = checks.length - failedChecks.length - pendingChecks.length;
    const commitCount = this.commitsTotalCount || (Array.isArray(this.pr?.commits) ? this.pr.commits.length : 0);

    const convCount = this.timeline.reduce((n, item) => {
      if (item.kind === "commit_group" || item.kind === "stack_event" || item.kind === "timeline_event" || item.kind === "mention_group") return n;
      if (item.kind === "review") return n + (item.parsed.blocks.length > 0 ? 1 : 0) + (item.threads ?? []).reduce((s, th) => s + th.comments.length, 0);
      if (item.kind === "thread") return n + item.comments.length;
      return n + 1;
    }, 0);

    const headerBtn = (id, label, onClick, iconPath = null, active = false) =>
      h_flex().id(id).flex_none().px(10).h(28).gap(6).items_center().rounded(6)
        .bg(gh.raised).border_1().border_color(active ? gh.link : gh.border)
        .cursor_pointer().hover((s) => s.bg(gh.hover))
        .text_size(12).font_medium().text_color(active ? gh.link : gh.fg)
        .on_click((_e, cx2) => onClick(cx2))
        .when(Boolean(iconPath), (el) => el.child(svg(iconPath).size(13).text_color(active ? gh.link : gh.fgMuted)))
        .when(Boolean(label), (el) => el.child(label));

    const pinnedMap = shared("hub.github.pinned");
    const repoPinned = p.repoName && pinnedMap && typeof pinnedMap === "object"
      ? pinnedMap[String(p.repoName).toLowerCase()]
      : null;
    const isPinnedItem = Boolean(
      Array.isArray(repoPinned) &&
      repoPinned.some((x) => x && x.kind === (isPr ? "pr" : "issue") && Number(x.number) === Number(p.number))
    );

    const navTab = (id, iconPath, label, count) => {
      const on = this.tab === id;
      return h_flex().id(`gtab-${id}`).h(38).px(12).gap(6).items_center().cursor_pointer()
        .border_b(2).border_color(on ? gh.tabUnderline : "#00000000")
        .hover((s) => s.bg(`${gh.hover}80`))
        .on_click((_e, cx2) => {
          this.tab = id;
          if (id === "files") this.loadDiff(cx2);
          cx2.notify();
        })
        .child(svg(iconPath).size(14).text_color(on ? gh.fgStrong : gh.fgMuted))
        .child(div().text_size(13).text_color(on ? gh.fgStrong : gh.fgMuted).when(on, (el) => el.font_semibold()).child(label))
        .when(count != null, (el) => el.child(
          div().px(6).py(1).rounded(10).bg(gh.counterBg).text_size(11).font_medium().text_color(gh.fgMuted).child(String(count))
        ));
    };

    const labelPill = (l, key) => {
      const hex = l.color && /^[0-9a-f]{6}$/i.test(l.color) ? `#${l.color}` : null;
      const el = key ? div().id(key) : div();
      return el.px(8).py(1.5).rounded(12).text_size(11.5).font_medium()
        .bg(hex ? `${hex}26` : gh.raised).border_1().border_color(hex ? `${hex}66` : gh.border).text_color(hex ?? gh.fgMuted)
        .child(l.name);
    };

    const branchPill = (name) =>
      div().flex_none().px(6).py(1).rounded(6).bg(gh.branchBg)
        .font_family(mono).text_size(11.5).text_color(gh.branchFg).child(name);

    const picked = ghCompare.pick;
    const branchCopied = this.copiedKey === "hdr-branch";
    const issueAuthor = this.issue?.user?.login ?? "";
    const prMergeable = String(this.prMeta?.mergeable || this.pr?.mergeable || "UNKNOWN").toUpperCase();
    const prMergeState = String(this.prMeta?.mergeStateStatus || this.pr?.mergeStateStatus || "UNKNOWN").toUpperCase();
    const prHasConflicts = isPr && Boolean(this.pr) && state === "OPEN" && (prMergeable === "CONFLICTING" || prMergeState === "DIRTY");
    const navConflictFilesHint = this.conflictFiles?.length
      ? `: ${this.conflictFiles.slice(0, 3).join(", ")}${this.conflictFiles.length > 3 ? ` +${this.conflictFiles.length - 3}` : ""}`
      : "";
    const navResolveBtn = prHasConflicts
      ? h_flex().id("ghv-nav-resolve").flex_none().h(26).px(7).gap(4).items_center().rounded(6)
          .bg(gh.delBg).border_1().border_color(`${gh.delFg}66`)
          .cursor_pointer().hover((s) => s.bg(`${gh.delFg}38`))
          .tooltip(`Resolve conflicts${navConflictFilesHint}`)
          .on_click(() => this.openAgentActionMenu("conflict"))
          .child(svg(ICON.alert).size(13).flex_none().text_color(gh.delFg))
          .child(svg(ICON.chevronDown).size(11).flex_none().text_color(gh.delFg))
      : null;
    const navReviewBtn = isPr && Boolean(this.pr)
      ? this.renderHeaderAgentButton(
          "ghv-nav-review",
          "review",
          this.width >= 760 ? "Code review" : "",
          `Review PR #${p.number ?? ""}`,
          "Choose agent to review PR",
          gh,
          cx,
        )
      : null;
    const navIssueWorkBtn = !isPr && Boolean(this.issue)
      ? this.renderHeaderAgentButton(
          "ghv-nav-work",
          "issue",
          this.width >= 560 ? "Work on issue" : "",
          `Work on issue #${p.number ?? ""}`,
          "Choose agent to work on issue",
          gh,
          cx,
        )
      : null;

    const overlayId = this.p?.overlay ?? props()?.overlay ?? null;
    return v_flex().id("gh-view").size_full().min_h(0).overflow_hidden().bg(gh.canvas).text_color(gh.fg).text_size(14)
      .track_focus(this.handle)
      .on_key_down((ev, cx) => {
        if (ev.key === "escape") {
          if (ghCompare.pick) {
            ghCompare.pick = null;
            cx.stop_propagation();
            cx.notify();
          } else if ((this.showMergeMenu || this.mergeConfirming) && !this.merging) {
            this.showMergeMenu = false;
            this.mergeConfirming = false;
            cx.stop_propagation();
            cx.notify();
          } else if (this.tab === "files" && (this.filesFilterQuery || this.filesFilterFocused)) {
            this.filesFilterQuery = "";
            this.filesFilterFocused = false;
            try { this.filesFilterInput?.set_value(""); this.filesFilterInput?.blur(); } catch {}
            this.invalidateFilesRows();
            cx.stop_propagation();
            cx.notify();
          } else if (overlayId) {
            closeOverlay(overlayId);
            cx.stop_propagation();
          }
        }
      })
      .on_size_change(({ width }, cx) => {
        const next = Math.round(width / settings().zoom);
        if (Math.abs(next - this.width) > 4) { this.width = next; cx.notify(); }
      })
      // -----------------------------------------------------------------------
      // Sticky GitHub PR / Issue Header (matches Image 2 top bar!)
      // -----------------------------------------------------------------------
      .child(v_flex().flex_none().w_full().bg(gh.canvas).border_b(1).border_color(gh.borderMuted)
        // Row 1: Solid state pill + Title #number + branch merge line + actions
        .child(h_flex().w_full().px(18).py(10).gap(12).items_center()
          // Solid green/purple/red state pill with Octicon
          .child(h_flex().flex_none().px(12).h(30).gap(6).items_center().rounded(15).bg(statePill.bg)
            .child(svg(statePill.icon).size(15).text_color(statePill.fg))
            .child(div().text_size(13).font_semibold().text_color(statePill.fg).child(statePill.label)))
          // Title + subline (PR merge summary or issue author)
          .child(v_flex().flex_1().min_w(0).gap(3)
            .child(h_flex().w_full().gap(6).items_baseline()
              .child(div().min_w(0).truncate().text_size(14.5).font_semibold().text_color(gh.fgStrong).child(title))
              .child(div().flex_none().text_size(14.5).text_color(gh.fgMuted).child(`#${p.number ?? ""}`)))
            .child(h_flex().w_full().gap(6).items_center().flex_wrap().text_size(12).text_color(gh.fgMuted)
              .when(isPr && Boolean(this.prStack), (el) => el
                .child(h_flex().id("ghv-hdr-stack").flex_none().px(6).py(1).gap(4).items_center().rounded(5)
                  .cursor_pointer().hover((s) => s.bg(gh.hover).text_color(gh.fgStrong))
                  .tooltip(`Stack #${this.prStack.number} (${this.prStack.position} of ${this.prStack.size}) — click to view stack`)
                  .on_click(() => this.openStackMenu())
                  .child(svg(ICON.stack).size(12).flex_none().text_color(gh.fgMuted))
                  .child(div().font_medium().text_color(gh.fg).child(`${this.prStack.position}/${this.prStack.size}`))
                  .child(svg(ICON.chevronDown).size(11).flex_none().text_color(gh.fgMuted)))
                .child(div().text_color(gh.border).child("|")))
              .when(checks.length > 0, (el) => el.child(
                h_flex().id("ghv-hdr-chk").flex_none().gap(4).items_center().cursor_pointer()
                  .text_color(failedChecks.length ? gh.delFg : pendingChecks.length ? gh.warnFg : gh.fgMuted)
                  .on_click((_e, cx2) => { this.tab = "conversation"; this.showChecks = !this.showChecks; cx2.notify(); })
                  .child(div().child(failedChecks.length ? "✗" : pendingChecks.length ? "●" : "✓"))
                  .child(div().child(`${passedChecks}/${checks.length}`))
              ).child(div().text_color(gh.border).child("|")))
              .when(Boolean(issueAuthor), (el) => el.child(
                div().id("ghv-hdr-author").font_semibold().text_color(gh.fgMuted).underline().cursor_pointer()
                  .hover((s) => s.text_color(gh.link))
                  .on_click(() => openUrl(`https://github.com/${issueAuthor}`))
                  .child(issueAuthor)
              ))
              .when(isPr && Boolean(this.pr?.headRefName), (el) => el
                .child(div().child(
                  state === "MERGED"
                    ? `merged ${commitCount ? `${commitCount} commit${commitCount === 1 ? "" : "s"} ` : ""}into`
                    : `wants to merge ${commitCount ? `${commitCount} commit${commitCount === 1 ? "" : "s"} ` : ""}into`
                ))
                .child(branchPill(this.pr.baseRefName))
                .child(div().child("from"))
                .child(branchPill(this.pr.headRefName))
                .child(div().id("ghv-copy-branch").size(22).rounded(5).flex().items_center().justify_center()
                  .cursor_pointer().hover((s) => s.bg(gh.hover))
                  .tooltip(branchCopied ? "Branch copied!" : `Copy branch: ${this.pr.headRefName}`)
                  .on_click((_e, cx2) => this.copyWithFeedback("hdr-branch", this.pr.headRefName, cx2))
                  .child(svg(branchCopied ? ICON.check : ICON.copy).size(13).text_color(branchCopied ? gh.openIcon : gh.fgMuted))))
              .when(!isPr && Boolean(this.issue), (el) => el
                .child(div().child(`opened ${ago(this.issue.created_at)} · ${convCount} comment${convCount === 1 ? "" : "s"}`)))))
          // Right controls
          .child(h_flex().flex_none().gap(6).items_center()
            .when(Boolean(p.repoName && p.number), (el) => el.child(
              headerBtn("ghv-pin", isPinnedItem ? "Pinned" : "Pin", (cx2) => this.togglePin(isPr, cx2), "mods/workspace-chrome/pin.svg", isPinnedItem)
                .tooltip(isPinnedItem ? `Unpin ${isPr ? "PR" : "issue"}` : `Pin ${isPr ? "PR" : "issue"} in GitHub panel`)
            ))
            .when(this.isDotsRepo(), (el) => el.child(
              headerBtn("ghv-rebuild", "Pull & Rebuild", () => { if (overlayId) closeOverlay(overlayId); rebuildNixos(this.p?.repo); }, "mods/workspace-chrome/terminal.svg")
            ))
            .when(Boolean(p.repoName), (el) => el.child(
              headerBtn("ghv-insights", "Insights", () => openGhInsightsTab({ name: p.repoName, repo: p.repo }), ICON.table)
            ))
            .when(Boolean(this.issue?.html_url || p.url), (el) => el.child(
              headerBtn("ghv-web", "Open in Browser", () => openUrl(this.issue?.html_url || p.url), ICON.external)
            ))
            .child(headerBtn("ghv-reload", this.loading ? null : "↻", (cx2) => this.load(cx2, { force: true })).w(34).px(0).justify_center()
              .tooltip(this.loading ? "Updating from GitHub…" : "Update from GitHub")
              .when(this.loading, (el) => el.child(svg("mods/workspace-chrome/spinner.svg").size(13).flex_none().text_color(gh.link).spin(900))))
            .when(Boolean(overlayId), (el) => el.child(
              headerBtn("ghv-close", "×", () => closeOverlay(overlayId)).tooltip("Close (Esc)")
            ))))
        // Row 2: GitHub Navigation Tabs + Repo + Diff stat
        .child(h_flex().w_full().px(18).gap(6).items_center().bg(gh.surface).border_t(1).border_color(gh.borderSubtle)
          .when(isPr && Boolean(this.pr), (el) => el
            .child(navTab("conversation", ICON.discussion, "Conversation", convCount))
            .child(navTab("commits", ICON.commit, "Commits", commitCount))
            .child(navTab("files", ICON.fileDiff, "Files changed", this.pr.changedFiles ?? this.pr.files?.length ?? 0)))
          .when(!isPr || !this.pr, (el) => el
            .child(div().py(8).text_size(12.5).text_color(gh.fgMuted).child(String(p.repoName ?? ""))))
          .child(div().flex_1())
          .when(isPr && Boolean(this.pr), (el) => el
            .child(div().text_size(12).text_color(gh.fgMuted).mr(10).child(String(p.repoName ?? "")))
            .child(h_flex().gap(6).text_size(12).font_semibold()
              .child(div().text_color(gh.addFg).child(`+${fmtNum(this.pr.additions)}`))
              .child(div().text_color(gh.delFg).child(`−${fmtNum(this.pr.deletions)}`)))
            .when(Boolean(navReviewBtn), (rb) => rb.child(div().ml(10).child(navReviewBtn)))
            .when(Boolean(navResolveBtn), (rb) => rb.child(div().ml(6).child(navResolveBtn))))
          .when(!isPr && Boolean(navIssueWorkBtn), (el) => el
            .child(navIssueWorkBtn))))
      // -----------------------------------------------------------------------
      // Main Scrollable Body
      // -----------------------------------------------------------------------
      .child(div().flex_1().min_h(0).w_full().overflow_hidden().child(
        this.tab === "files" && Boolean(this.issue) && !this.error
          ? this.renderFilesBody(gh, mono, maxPageW, title, p, labels, wideSidebar, labelPill, cx)
          : v_flex().id(this.tab === "commits" ? "gh-view-scroll-commits" : "gh-view-scroll-conv")
              .size_full().overflow_y_scrollbar()
              .track_scroll(this.tab === "commits" ? this.commitsScroll : this.convScroll)
              .px(24).py(20).gap(16).items_center()
            .when(this.loading && !this.issue, (el) => el.child(div().p(24).text_color(gh.fgMuted).child("Loading from GitHub…")))
            .when(Boolean(this.error), (el) => el.child(
              div().p(14).w_full().max_w(maxPageW).rounded(6).bg(gh.delBg).border_1().border_color(gh.delFg)
                .text_color(gh.delFg).child(`Couldn't load: ${this.error}`)
            ))
            .when(Boolean(this.issue), (el) => el
              // Full page title + labels header (when scrolled to top)
              .child(v_flex().flex_none().w_full().max_w(maxPageW).gap(8).pb(12).border_b(1).border_color(gh.borderMuted)
                .when(!isPr && Boolean(this.parentIssue), (el) => {
                  const par = this.parentIssue;
                  const sameRepo = String(par.repoName || "").toLowerCase() === String(p.repoName || "").toLowerCase();
                  const closed = par.state === "CLOSED";
                  const parPfKey = ghPrefetchKey(par.repoName, "issue", par.number);
                  return el.child(h_flex().id("ghv-parent-crumb").gap(6).items_center().text_size(12).text_color(gh.fgMuted)
                    .cursor_pointer().hover((s) => s.text_color(gh.link))
                    .on_hover((over, cx2) => over
                      ? this.scheduleHoverPrefetch("issue", { repoName: par.repoName, repo: sameRepo ? (this.p?.repo || null) : null, number: par.number }, cx2)
                      : this.cancelHoverPrefetch(parPfKey))
                    .on_click(() => openGhTab("issue", {
                      repoName: par.repoName,
                      repo: sameRepo ? (this.p?.repo || null) : null,
                      number: par.number,
                      title: par.title,
                      url: par.url,
                    }))
                    .child(svg(closed ? ICON.issueClosed : ICON.issueOpen).size(13).flex_none().text_color(closed ? gh.mergedIcon : gh.openIcon))
                    .child(div().truncate().font_medium().child(par.title))
                    .child(div().flex_none().child(`#${par.number}`)));
                })
                .child(h_flex().w_full().gap(8).flex_wrap().items_baseline()
                  .child(div().text_size(24).font_semibold().line_height(1.25).text_color(gh.fgStrong).child(title))
                  .child(div().text_size(24).text_color(gh.fgMuted).child(`#${p.number ?? ""}`)))
                .when(labels.length > 0 && !wideSidebar, (x) => x.child(h_flex().gap(6).flex_wrap().children(labels.map((l, i) => labelPill(l, `ghvl-${i}`))))))
              // Conversation tab (two-column with GitHub sidebar when wide, stacked when narrow)
              .when(this.tab === "conversation", (conv) => {
            const timelineCol = v_flex().min_w(0).w_full().gap(0)
              .when(wideSidebar, (el) => el.flex_1())
              .when(!wideSidebar, (el) => el.flex_none())
            // Issue / PR description card
            .child(div().flex_none().w_full().child(
              this.renderCommentCard({
                id: "body",
                author: issueAuthor,
                avatarUrl: this.issue.user?.avatar_url || "",
                badge: formatRoleBadge(this.issue.author_association, true),
                isAuthor: true,
                actionText: "commented",
                at: this.issue.created_at,
                rawBody: this.issue.body || "",
                parsed: this.bodyParsed,
                reactions: this.issue.reactions || null,
                url: this.issue.html_url || p.url,
                taskTarget: p.repoName && p.number ? {
                  endpoint: `repos/${p.repoName}/issues/${p.number}`,
                  method: "PATCH",
                  bodyHtml: this.issue.body_html || "",
                  getBody: () => this.issue?.body || "",
                  getParsed: () => this.bodyParsed,
                  setBody: (nextBody, nextParsed) => {
                    if (this.issue) this.issue.body = nextBody;
                    this.bodyParsed = nextParsed;
                  },
                } : null,
              }, contentW, gh, cx, showAvatars)
            ))
            // "Sub-issues" collapsible card (Issues with sub-issues)
            .when(!isPr && (this.subIssues?.length ?? 0) > 0, (el) => el.child(
              this.renderSubIssuesCard(gh, showAvatars, cx)
            ))
            // "Mentioned in N" collapsible cross-references card (matches GitHub Issues/PRs UI)
            .when((this.mentions?.length ?? 0) > 0, (el) => el.child(
              this.renderMentionsCard(gh, showAvatars, cx)
            ))
            // "Comments" section header above activity & comments timeline
            .when(this.timeline.length > 0, (el) => el.child(
              div().id("ghv-comments-hdr").flex_none().w_full().pt(18).pb(6)
                .when(showAvatars, (d) => d.pl(48))
                .text_size(15).font_semibold().text_color(gh.fgStrong)
                .child("Comments")
            ))
            // Commits, Activity Events, Comments, Reviews, and nested Review Threads timeline
            .children(this.timeline.map((item, idx) => {
              const prevItem = idx > 0 ? this.timeline[idx - 1] : null;
              const prevEndedLine = prevItem?.kind === "timeline_event" && prevItem.eventType === "merged";
              const showConn = idx > 0;
              const connector = prevEndedLine
                ? div().flex_none().w_full().h(10)
                : div().flex_none().w_full().pl(showAvatars ? 64 : 24).h(16)
                    .child(div().w(2).h_full().bg(gh.borderMuted));
              if (item.kind === "commit_group") {
                return v_flex().id(`${item.id}-wrap`).flex_none().w_full()
                  .when(showConn, (el) => el.child(connector))
                  .child(this.renderCommitGroup(item, showAvatars, gh, mono, cx));
              }
              if (item.kind === "stack_event") {
                return v_flex().id(`${item.id}-wrap`).flex_none().w_full()
                  .when(showConn, (el) => el.child(connector))
                  .child(this.renderStackEvent(item, showAvatars, gh));
              }
              if (item.kind === "mention_group") {
                return v_flex().id(`${item.id}-wrap`).flex_none().w_full()
                  .when(showConn, (el) => el.child(connector))
                  .child(this.renderMentionGroup(item, showAvatars, gh, mono, isPr, cx));
              }
              if (item.kind === "timeline_event") {
                return v_flex().id(`${item.id}-wrap`).flex_none().w_full()
                  .when(showConn, (el) => el.child(connector))
                  .child(this.renderTimelineEvent(item, showAvatars, gh, mono, isPr, cx));
              }
              if (item.kind === "thread") {
                return v_flex().id(`${item.id}-wrap`).flex_none().w_full()
                  .when(showConn, (el) => el.child(connector))
                  .child(div().w_full().when(showAvatars, (el) => el.pl(48))
                    .child(this.renderThreadCard(item, showAvatars ? contentW - 48 : contentW, gh, cx)));
              }
              if (item.kind === "review") {
                const revColor = item.state === "APPROVED" ? gh.addFg : item.state === "CHANGES_REQUESTED" ? gh.delFg : gh.fgMuted;
                const revBg = item.state === "APPROVED" ? gh.addBg : item.state === "CHANGES_REQUESTED" ? gh.delBg : gh.raised;
                const actionText = item.state === "APPROVED" ? "approved these changes"
                  : item.state === "CHANGES_REQUESTED" ? "requested changes"
                  : item.parsed.blocks.length > 0 ? "left a comment"
                  : "reviewed";
                const hasBody = item.parsed.blocks.length > 0;
                const showReviewCard = hasBody || item.state !== "COMMENTED";
                const threads = item.threads ?? [];
                return v_flex().id(item.id).flex_none().w_full()
                  .when(showConn, (el) => el.child(connector))
                  .child(v_flex().flex_none().w_full().gap(10)
                    .when(showReviewCard && hasBody, (el) => el.child(
                      this.renderCommentCard({
                        id: `${item.id}-card`,
                        author: item.author,
                        avatarUrl: item.avatarUrl,
                        badge: item.badge,
                        isAuthor: item.isAuthor,
                        at: item.at,
                        rawBody: item.rawBody,
                        parsed: item.parsed,
                        reactions: null,
                        url: item.url,
                        collapsible: true,
                        taskTarget: item.dbId && p.repoName && p.number ? {
                          endpoint: `repos/${p.repoName}/pulls/${p.number}/reviews/${item.dbId}`,
                          method: "PUT",
                          bodyHtml: item.bodyHtml,
                          getBody: () => item.rawBody,
                          getParsed: () => item.parsed,
                          setBody: (nextBody, nextParsed) => { item.rawBody = nextBody; item.parsed = nextParsed; },
                        } : null,
                        headerExtra: h_flex().gap(8).items_center()
                          .when(item.state !== "COMMENTED", (r) => r.child(
                            div().px(7).py(1).rounded(12).bg(revBg).border_1().border_color(`${revColor}66`)
                              .text_size(11).font_semibold().text_color(revColor)
                              .child(item.state.replace(/_/g, " ").toLowerCase())
                          ))
                          .when(item.state === "COMMENTED", (r) => r.child(div().text_color(gh.fgMuted).child(actionText)))
                          .child(div().text_color(gh.fgMuted).child(ago(item.at))),
                      }, contentW, gh, cx, showAvatars)
                    ))
                    .when(showReviewCard && !hasBody, (el) => el.child(
                      h_flex().px(4).gap(8).items_center().text_size(13)
                        .when(showAvatars, (x) => x.child(this.renderAvatar(item.author, item.avatarUrl, gh, 26)))
                        .child(div().font_semibold().text_color(gh.fgStrong).child(item.author))
                        .child(div().px(8).py(1).rounded(12).bg(revBg).border_1().border_color(`${revColor}66`)
                          .text_size(11).font_semibold().text_color(revColor)
                          .child(item.state.replace(/_/g, " ").toLowerCase()))
                        .child(div().text_color(gh.fgMuted).child(ago(item.at)))
                    ))
                    .when(!showReviewCard && threads.length > 0, (el) => el.child(
                      h_flex().flex_none().px(4).gap(8).items_center().text_size(12.5).text_color(gh.fgMuted)
                        .child(this.renderAvatar(item.author, item.avatarUrl, gh, 24))
                        .child(div().font_semibold().text_color(gh.fgStrong).child(item.author))
                        .child(div().child("reviewed"))
                        .child(div().child(ago(item.at)))
                    ))
                    .when(threads.length > 0, (el) => el.child(
                      v_flex().flex_none().w_full().pl(showAvatars ? 48 : 16).gap(10)
                        .child(v_flex().flex_none().w_full().pl(14).border_l(2).border_color(gh.borderMuted).gap(10)
                          .children(threads.map((th) => this.renderThreadCard(th, contentW - (showAvatars ? 64 : 32), gh, cx))))
                    )));
              }
              return v_flex().id(`${item.id}-wrap`).flex_none().w_full()
                .when(showConn, (el) => el.child(connector))
                .child(this.renderCommentCard({
                  ...item,
                  collapsible: true,
                  taskTarget: item.dbId && p.repoName ? {
                    endpoint: `repos/${p.repoName}/issues/comments/${item.dbId}`,
                    method: "PATCH",
                    bodyHtml: item.bodyHtml,
                    getBody: () => item.rawBody,
                    getParsed: () => item.parsed,
                    setBody: (nextBody, nextParsed) => { item.rawBody = nextBody; item.parsed = nextParsed; },
                  } : null,
                }, contentW, gh, cx, showAvatars));
            }))
            // PR Mergeability, Conflicts, CI Checks, and Merge Action Box
            .when(isPr && Boolean(this.pr), (el) => el.child(
              this.renderMergeBox(gh, mono, showAvatars, checks, failedChecks, pendingChecks, cx)
            ));

            if (wideSidebar) {
              return conv.child(
                h_flex().flex_none().w_full().max_w(maxPageW).gap(sidebarGap).items_start()
                  .child(timelineCol)
                  .child(this.renderSidebar(isPr, gh, mono, cx, false))
              );
            }
            return conv.child(
              v_flex().flex_none().w_full().max_w(maxPageW).gap(0)
                .child(timelineCol)
                .child(this.renderSidebar(isPr, gh, mono, cx, true))
            );
          })
              // Commits tab
              .when(this.tab === "commits", (cm) => cm.child(this.renderCommitsTab(gh, cx))))))
      // Subtle transient error banner if a task checkbox API mutation fails
      .when(Boolean(this.taskError), (el) => el.child(
        h_flex().id("ghv-task-err").flex_none().w_full().px(16).py(8).gap(10).items_center()
          .bg(gh.delBg).border_t(1).border_color(gh.delFg)
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(gh.delFg).child(this.taskError))
          .child(div().id("ghv-task-err-x").px(6).py(2).rounded(4).text_size(11.5).text_color(gh.delFg).cursor_pointer()
            .on_click((_e, cx2) => { this.taskError = null; cx2.notify(); }).child("✕"))
      ))
      // Bottom compare status bar when 1st image has been Alt+Clicked
      .when(Boolean(picked), (el) => el.child(
        h_flex().id("ghv-compare-bar").h(44).flex_none().w_full().px(16).gap(10).items_center()
          .bg(gh.surface).border_t(1).border_color(gh.accent)
          .when(Boolean(picked.relPath), (b) => b.child(
            div().flex_none().w(36).h(26).rounded(4).overflow_hidden().border_1().border_color(gh.accent).bg("#000000")
              .child(image(picked.relPath).w(36).h(26).flex_none())
          ))
          .child(div().flex_none().px(7).py(2).rounded(5).bg(gh.accent)
            .text_size(10.5).font_semibold().text_color(gh.accentFg)
            .child("1 / 2"))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(gh.fgStrong)
            .child(`${picked.label ? `"${picked.label}" selected — ` : ""}Click (or Alt+Click) a 2nd image to open side-by-side full screen`))
          .child(headerBtn("ghv-cmp-solo", "Open solo", (cx2) => {
            const p0 = ghCompare.pick;
            ghCompare.pick = null;
            cx2.notify();
            if (p0) this.openLightbox([p0]);
          }))
          .child(headerBtn("ghv-cmp-cancel", "Cancel (Esc)", (cx2) => {
            ghCompare.pick = null;
            cx2.notify();
          }))
      ));
  }
}
