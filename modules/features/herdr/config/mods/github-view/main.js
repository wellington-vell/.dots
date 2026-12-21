// Full-tab GitHub Issue & PR viewer styled after GitHub Primer (Dark & Light Default).
// Features: sticky GitHub PR/issue header, full GFM rendering (inline code pills, bordered zebra
// tables, collapsible <details>/<summary>, bat 24-bit highlighted code blocks with Copy button,
// smart PR/issue/comment links with Octicons, task lists, GitHub alerts, reactions, user avatars),
// authenticated private-repo images (with side-by-side lightbox), inline animated-WebP video
// playback via ffmpeg, CI checks, review threads, and PR diff inspection.

import { div, image, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, InputState, Input } from "gpui-base";
import { spaces, panes, exec, run, knownAgents, theme, settings, props, openOverlay, closeOverlay, shared, setShared } from "herdr";
import { parseRichBody, } from "./lib/rich/media.js";
import { prewarmBlocks, estimateBlocksHeight } from "./lib/rich/markdown.js";
import { highlightCode, getCachedHighlight } from "./lib/rich/highlight.js";
import { ghTheme } from "./theme.js";
import Lightbox from "./lib/rich/lightbox.js";
import { RichView } from "./lib/rich/view.js";
import { ago, openExternal as openUrl } from "./lib/rich/util.js";
import { ghTabs, ghTabKey, openGhTab } from "./lib/issue-tabs.js";

const ghCompare = globalThis[Symbol.for("herdr.ghComparePick.v1")] ??= { pick: null };
const ghExpandedComments = globalThis[Symbol.for("herdr.ghExpandedComments.v1")] ??= new Map();
const ghRepoOptsCache = globalThis[Symbol.for("herdr.ghRepoOpts.v1")] ??= new Map();
const ghPickerViews = globalThis[Symbol.for("herdr.ghPickerViews.v1")] ??= new Map();
let ghViewSeq = 1;

const ICON = {
  prOpen: "assets/octicons/git-pull-request.svg",
  prMerged: "assets/octicons/git-merge.svg",
  prClosed: "assets/octicons/git-pull-request-closed.svg",
  prDraft: "assets/octicons/git-pull-request-draft.svg",
  issueOpen: "assets/octicons/issue-opened.svg",
  issueClosed: "assets/octicons/issue-closed.svg",
  copy: "assets/octicons/copy.svg",
  check: "assets/octicons/check.svg",
  smiley: "assets/octicons/smiley.svg",
  discussion: "assets/octicons/comment-discussion.svg",
  file: "assets/octicons/file.svg",
  fileDiff: "assets/octicons/file-diff.svg",
  external: "assets/octicons/link-external.svg",
  commit: "assets/octicons/git-commit.svg",
  repoPush: "assets/octicons/repo-push.svg",
  alert: "assets/octicons/alert.svg",
  x: "assets/octicons/x.svg",
  chevronDown: "assets/octicons/chevron-down.svg",
  chevronUp: "assets/octicons/chevron-up.svg",
  gear: "assets/octicons/gear.svg",
  bell: "assets/octicons/bell.svg",
  bellSlash: "assets/octicons/bell-slash.svg",
  lock: "assets/octicons/lock.svg",
  unlock: "assets/octicons/unlock.svg",
  gitBranch: "assets/octicons/git-branch.svg",
  stack: "assets/octicons/stack.svg",
};

const REACTION_MAP = [
  ["+1", "👍"],
  ["-1", "👎"],
  ["laugh", "😄"],
  ["hooray", "🎉"],
  ["confused", "😕"],
  ["heart", "❤️"],
  ["rocket", "🚀"],
  ["eyes", "👀"],
];

function fmtNum(n) {
  return Number(n || 0).toLocaleString("en-US");
}

function formatRoleBadge(association, isAuthor) {
  if (isAuthor) return "Author";
  const a = String(association || "").toUpperCase();
  if (!a || a === "NONE") return "";
  return a.charAt(0) + a.slice(1).toLowerCase().replace(/_/g, " ");
}

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatCommitDate(isoOrMs) {
  const ms = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs || "");
  if (!ms) return "Unknown date";
  const d = new Date(ms);
  return `${MONTHS_SHORT[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}

const PR_DETAILS_QUERY = `query($owner:String!, $name:String!, $num:Int!) {
  viewer { login }
  repository(owner:$owner, name:$name) {
    mergeCommitAllowed
    squashMergeAllowed
    rebaseMergeAllowed
    deleteBranchOnMerge
    viewerPermission
    pullRequest(number:$num) {
      id
      locked
      activeLockReason
      viewerSubscription
      viewerCanSubscribe
      mergeable
      mergeStateStatus
      canBeRebased
      viewerCanUpdateBranch
      baseRef { target { oid } }
      headRefOid
      isCrossRepository
      merged
      mergedAt
      mergedBy { login avatarUrl }
      assignees(first: 20) {
        nodes { login avatarUrl }
      }
      reviewRequests(first: 20) {
        nodes {
          requestedReviewer {
            __typename
            ... on User { login avatarUrl }
            ... on Team { name slug avatarUrl }
            ... on Bot { login avatarUrl }
          }
        }
      }
      latestReviews(first: 30) {
        nodes {
          state
          author { login avatarUrl }
        }
      }
      suggestedReviewers {
        isAuthor
        isCommenter
        reviewer { login avatarUrl }
      }
      milestone {
        id
        number
        title
        url
        state
        progressPercentage
        openIssueCount
        closedIssueCount
      }
      projectItems(first: 10) {
        nodes {
          id
          project { id title url }
          fieldValueByName(name: "Status") {
            ... on ProjectV2ItemFieldSingleSelectValue { name color }
          }
        }
      }
      closingIssuesReferences(first: 20) {
        nodes {
          id
          number
          title
          state
          url
          repository { nameWithOwner }
        }
      }
      participants(first: 30) {
        totalCount
        nodes { login avatarUrl }
      }
      commits(first: 100) {
        totalCount
        nodes {
          commit {
            oid
            abbreviatedOid
            messageHeadline
            messageBody
            committedDate
            commitUrl
            statusCheckRollup { state }
            authors(first: 5) {
              nodes {
                name
                email
                user { login avatarUrl }
                avatarUrl
              }
            }
          }
        }
      }
      reviewThreads(first:100) {
        nodes {
          id isResolved isOutdated startLine line
          resolvedBy { login }
          comments(first:1) { nodes { databaseId } }
        }
      }
      stackEntry { position }
      stack {
        id
        number
        size
        baseRefName
        entries(first: 50) {
          nodes {
            position
            pullRequest {
              number
              title
              state
              isDraft
              headRefName
              baseRefName
              mergeable
              mergeStateStatus
              reviewDecision
              url
              commits(last: 1) {
                nodes {
                  commit {
                    statusCheckRollup { state }
                  }
                }
              }
            }
          }
        }
      }
      timelineItems(first: 50, itemTypes: [ADDED_TO_STACK_EVENT, REMOVED_FROM_STACK_EVENT]) {
        nodes {
          __typename
          ... on AddedToStackEvent {
            id
            createdAt
            stackNumber
            actor { login avatarUrl }
          }
          ... on RemovedFromStackEvent {
            id
            createdAt
            stackNumber
            actor { login avatarUrl }
          }
        }
      }
    }
  }
}`;

const ISSUE_DETAILS_QUERY = `query($owner:String!, $name:String!, $num:Int!) {
  viewer { login }
  repository(owner:$owner, name:$name) {
    viewerPermission
    issue(number:$num) {
      id
      locked
      activeLockReason
      viewerSubscription
      viewerCanSubscribe
      assignees(first: 20) {
        nodes { login avatarUrl }
      }
      milestone {
        id
        number
        title
        url
        state
        progressPercentage
        openIssueCount
        closedIssueCount
      }
      projectItems(first: 10) {
        nodes {
          id
          project { id title url }
          fieldValueByName(name: "Status") {
            ... on ProjectV2ItemFieldSingleSelectValue { name color }
          }
        }
      }
      closedByPullRequestsReferences(first: 20) {
        nodes {
          id
          number
          title
          state
          isDraft
          url
          repository { nameWithOwner }
        }
      }
      linkedBranches(first: 10) {
        nodes {
          ref { name }
        }
      }
      participants(first: 30) {
        totalCount
        nodes { login avatarUrl }
      }
    }
  }
}`;

const UPDATE_SUBSCRIPTION_MUTATION = `mutation($id:ID!, $state:SubscriptionState!) {
  updateSubscription(input:{ subscribableId:$id, state:$state }) {
    subscribable { viewerSubscription }
  }
}`;

const REPO_OPTIONS_QUERY = `query($owner:String!, $name:String!) {
  repository(owner:$owner, name:$name) {
    labels(first: 100, orderBy: { field: NAME, direction: ASC }) {
      nodes { id name color description }
    }
    assignableUsers(first: 100) {
      nodes { id login name avatarUrl }
    }
    milestones(first: 50, states: [OPEN], orderBy: { field: DUE_DATE, direction: ASC }) {
      nodes { id number title url state progressPercentage openIssueCount closedIssueCount }
    }
    projectsV2(first: 30, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes { id title url closed }
    }
    owner {
      ... on Organization {
        projectsV2(first: 30, orderBy: { field: UPDATED_AT, direction: DESC }) {
          nodes { id title url closed }
        }
      }
    }
    issues(first: 50, states: [OPEN], orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes { id number title state url repository { nameWithOwner } }
    }
    pullRequests(first: 50, states: [OPEN], orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes { id number title state isDraft url repository { nameWithOwner } }
    }
  }
}`;

const ADD_PROJECT_ITEM_MUTATION = `mutation($projectId:ID!, $contentId:ID!) {
  addProjectV2ItemById(input:{ projectId:$projectId, contentId:$contentId }) {
    item { id }
  }
}`;

const DELETE_PROJECT_ITEM_MUTATION = `mutation($projectId:ID!, $itemId:ID!) {
  deleteProjectV2Item(input:{ projectId:$projectId, itemId:$itemId }) {
    deletedItemId
  }
}`;

const ADD_CLOSE_ISSUE_REF_MUTATION = `mutation($issueId:ID!, $prId:ID!) {
  addCloseIssueReferences(input:{ issueId:$issueId, pullRequestIds:[$prId] }) {
    issue { id }
  }
}`;

const REMOVE_CLOSE_ISSUE_REF_MUTATION = `mutation($issueId:ID!, $prId:ID!) {
  removeCloseIssueReferences(input:{ issueId:$issueId, pullRequestIds:[$prId] }) {
    issue { id }
  }
}`;

const LOCK_LOCKABLE_MUTATION = `mutation($id:ID!, $reason:LockReason) {
  lockLockable(input:{ lockableId:$id, lockReason:$reason }) {
    lockedRecord { locked activeLockReason }
  }
}`;

const UNLOCK_LOCKABLE_MUTATION = `mutation($id:ID!) {
  unlockLockable(input:{ lockableId:$id }) {
    unlockedRecord { locked }
  }
}`;

const PR_MERGE_STATE_QUERY = `query($owner:String!, $name:String!, $num:Int!) {
  repository(owner:$owner, name:$name) {
    pullRequest(number:$num) {
      mergeable
      mergeStateStatus
      canBeRebased
      viewerCanUpdateBranch
      baseRef { target { oid } }
      headRefOid
    }
  }
}`;

function parseDiffHunkSnippet(diffHunk, startLine, endLine, side = "RIGHT") {
  if (!diffHunk) return [];
  const raw = String(diffHunk).split("\n");
  const hdr = raw[0]?.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
  let oldLn = hdr ? Number(hdr[1]) : 1;
  let newLn = hdr ? Number(hdr[2]) : 1;
  const rows = [];
  for (let i = hdr ? 1 : 0; i < raw.length; i++) {
    const line = raw[i];
    if (!line && i === raw.length - 1) continue;
    if (line.startsWith("\\")) continue;
    if (line.startsWith("+")) {
      rows.push({ kind: "add", oldNum: null, newNum: newLn++, sign: "+", text: line.slice(1) });
    } else if (line.startsWith("-")) {
      rows.push({ kind: "del", oldNum: oldLn++, newNum: null, sign: "-", text: line.slice(1) });
    } else {
      rows.push({ kind: "ctx", oldNum: oldLn++, newNum: newLn++, sign: " ", text: line.startsWith(" ") ? line.slice(1) : line });
    }
  }
  if (!rows.length) return [];
  let count = 4;
  if (startLine && endLine && endLine >= startLine) {
    count = Math.min(12, Math.max(4, endLine - startLine + 1));
  }
  return rows.slice(-count).map((r) => ({
    ...r,
    num: side === "LEFT" ? (r.oldNum ?? r.newNum) : (r.newNum ?? r.oldNum),
  }));
}

function parseDiffByFile(rawDiff) {
  const map = new Map();
  if (!rawDiff) return map;
  let cur = null, lines = [];
  const flush = () => { if (cur) map.set(cur, lines); };
  for (const line of rawDiff.split("\n")) {
    const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (m) {
      flush();
      cur = m[2];
      lines = [];
      continue;
    }
    if (cur) lines.push(line);
  }
  flush();
  return map;
}

const runnableAgents = (list) => list.filter((a) => a?.installed && a?.run?.length);

// How RichView draws this viewer's media and markdown: names, sizes and palette keys.
const RICH = {
  mod: "github-view", compare: ghCompare, r: 6, soft: "border", dim: "fgMuted", primary: "openBg",
  tagBg: "branchBg", tagFg: "branchFg", stageBg: "#010409", loadW: 420, loadH: 44, maxImageH: 540,
  maxVideoW: 820, maxVideoH: 500, barH: 4, compareLabel: "Compare (Alt+Click)",
  emptyText: "No description provided.", emptyItalic: true,
};

export default class GhView extends RichView {
  init(initialProps, cx) {
    this.p = initialProps ?? props() ?? {};
    if (this.p?.role === "lightbox") {
      this.lightbox = new Lightbox();
      this.lightbox.init(this.p, cx);
      return;
    }
    if (this.p?.role === "conflict-agent-menu" || this.p?.role === "stack-menu") {
      this.lightbox = null;
      this.handle = cx.focus_handle();
      this.handle.focus();
      return;
    }
    if (this.p?.role === "sidebar-picker") {
      this.lightbox = null;
      this.handle = cx.focus_handle();
      this.pickerQuery = "";
      this.lockReason = "";
      const ph = {
        labels: "Filter labels…",
        assignees: "Filter people…",
        reviewers: "Filter reviewers…",
        projects: "Filter projects…",
        milestone: "Filter milestones…",
        development: this.p?.isPr ? "Filter issues…" : "Filter pull requests…",
      }[this.p?.kind] || "Filter…";
      this.pickerInput = InputState.new({ value: "", placeholder: ph });
      this.pickerInput.on("change", (_e, cx2) => {
        this.pickerQuery = this.pickerInput.value();
        cx2.notify();
      });
      if (this.p?.kind === "lock") {
        this.handle.focus();
      } else {
        cx.timer.after(15, () => { try { this.pickerInput.focus(); } catch {} });
      }
      return;
    }
    this.lightbox = null;
    this.viewId = `ghv-${Date.now()}-${ghViewSeq++}`;
    ghPickerViews.set(this.viewId, this);
    this._pendingActions = [];
    this.handle = cx.focus_handle();
    this.convScroll = ScrollHandle.new();
    this.commitsScroll = ScrollHandle.new();
    this.filesScroll = ScrollHandle.new();
    this.width = 960;
    this.tab = "conversation"; // "conversation" | "commits" | "files"
    this.loading = false;
    this.error = null;
    this.issue = null;
    this.pr = null;
    this.prMeta = null;
    this.prStack = null;
    this.stackExpanded = true;
    this.stackMergeStatus = "";
    this.repoMergeMeta = null;
    this.sidebar = null;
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
    this.mergeMethod = "merge";
    this.showMergeMenu = false;
    this.mergeConfirming = false;
    this.mergeDeleteBranch = false;
    this.mergeAdminBypass = false;
    this.merging = false;
    this.updatingBranch = false;
    this.markingReady = false;
    this.mergeError = null;
    this.conflictAgentKey = (() => {
      try { return localStorage.getItem("conflictAgent") || "claude"; } catch { return "claude"; }
    })();
    const initMachine = spaces().find((s) => s.active)?.machine ?? null;
    this.knownAgentsList = runnableAgents(shared("new-menu.agents")?.[initMachine ?? ""] ?? []);
    this.conflictFiles = null;
    this.conflictFilesLoading = false;
    this.showAllConflictFiles = false;
    this.bodyParsed = { blocks: [], mediaList: [], htmlLinks: new Map() };
    this.timeline = [];
    this.showChecks = false;
    this.diffLoading = false;
    this.diffMap = null;
    this.openFiles = new Set();
    this.collapsedThreads = new Set();
    if (!this.initRich(cx)) return;
    cx.spawn(async (cx) => {
      const machine = spaces().find((s) => s.active)?.machine ?? null;
      const list = await knownAgents({ on: machine }).catch(() => null);
      if (Array.isArray(list)) {
        this.knownAgentsList = runnableAgents(list);
        cx.notify();
      }
    });
    this.load(cx);
  }

  close() {
    if (this.viewId) ghPickerViews.delete(this.viewId);
    this.convScroll?.release();
    this.commitsScroll?.release();
    this.filesScroll?.release();
    this.pickerInput?.release();
  }

  bumpSidebarTick(cx) {
    setShared("hub.ghView.sidebarTick", Date.now());
    cx?.notify();
  }

  enqueueSidebarAction(fn) {
    if (!this._pendingActions) this._pendingActions = [];
    this._pendingActions.push(fn);
    setShared("hub.ghView.sidebarTick", Date.now());
  }

  drainSidebarActions(cx) {
    if (!this._pendingActions?.length) return;
    const queue = this._pendingActions.splice(0, this._pendingActions.length);
    for (const fn of queue) {
      try { fn(cx); } catch {}
    }
  }

  get rich() { return RICH; }
  palette() { return ghTheme(theme()); }
  openLink(url) { return openUrl(url); }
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
    const payload = JSON.stringify({ body: nextBody });
    cx.spawn(async (cx) => {
      const res = await exec("sh", [
        "-c",
        'printf "%s" "$1" | gh api -X "$2" "$3" --input - >/dev/null',
        "sh",
        payload,
        method,
        target.endpoint,
      ], { cwd: this.p?.repo || undefined, timeout: 20_000 }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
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

  load(cx) {
    const p = this.p;
    if (!p?.repoName || !p?.number) return;
    this.loading = true;
    this.error = null;
    this.mergeConfirming = false;
    this.showMergeMenu = false;
    this.expandedCommitGroups.clear();
    this.conflictFiles = null;
    this.conflictFilesLoading = false;
    this.showAllConflictFiles = false;
    this.mergeError = null;
    const seq = (this.seq = (this.seq ?? 0) + 1);
    const [owner, repo] = p.repoName.split("/");
    const isPr = p.kind === "pr";
    const gh = (args) => exec("gh", args, { cwd: p.repo || undefined, timeout: 30_000 });

    cx.spawn(async (cx) => {
      try {
        const [tokenRes, issueRes, commentsRes, prRes, reviewsRes, reviewCommentsRes, detailsRes] = await Promise.all([
          gh(["auth", "token"]).catch(() => null),
          gh(["api", `repos/${owner}/${repo}/issues/${p.number}`, "-H", "Accept: application/vnd.github.full+json"]),
          gh(["api", "--paginate", "--slurp", `repos/${owner}/${repo}/issues/${p.number}/comments?per_page=100`, "-H", "Accept: application/vnd.github.full+json"]).catch(() => null),
          isPr
            ? gh(["pr", "view", String(p.number), "--repo", p.repoName, "--json",
                "state,isDraft,headRefName,baseRefName,additions,deletions,changedFiles,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,files,commits,mergedAt,mergedBy"]).catch(() => null)
            : Promise.resolve(null),
          isPr
            ? gh(["api", "--paginate", "--slurp", `repos/${owner}/${repo}/pulls/${p.number}/reviews?per_page=100`, "-H", "Accept: application/vnd.github.full+json"]).catch(() => null)
            : Promise.resolve(null),
          isPr
            ? gh(["api", "--paginate", "--slurp", `repos/${owner}/${repo}/pulls/${p.number}/comments?per_page=100`, "-H", "Accept: application/vnd.github.full+json"]).catch(() => null)
            : Promise.resolve(null),
          isPr
            ? gh(["api", "graphql", "-f", `owner=${owner}`, "-f", `name=${repo}`, "-F", `num=${p.number}`, "-f", `query=${PR_DETAILS_QUERY}`]).catch(() => null)
            : gh(["api", "graphql", "-f", `owner=${owner}`, "-f", `name=${repo}`, "-F", `num=${p.number}`, "-f", `query=${ISSUE_DETAILS_QUERY}`]).catch(() => null),
        ]);
        if (this.seq !== seq) return;
        if (issueRes.code !== 0) throw new Error((issueRes.stderr || `gh exited ${issueRes.code}`).trim().split("\n")[0]);

        const token = tokenRes?.code === 0 ? tokenRes.stdout.trim() : "";
        const issue = JSON.parse(issueRes.stdout || "{}");
        const comments = commentsRes?.code === 0 ? JSON.parse(commentsRes.stdout || "[]").flat() : [];
        const pr = prRes?.code === 0 ? JSON.parse(prRes.stdout || "null") : null;
        const restReviews = reviewsRes?.code === 0 ? JSON.parse(reviewsRes.stdout || "[]").flat() : [];
        const reviewComments = reviewCommentsRes?.code === 0 ? JSON.parse(reviewCommentsRes.stdout || "[]").flat() : [];
        const threadMeta = new Map();
        let repoMergeMeta = null;
        let prMeta = null;
        let prStack = null;
        const stackEvents = [];
        let commits = [];
        let commitsTotalCount = 0;
        let viewerLogin = "";
        let gqlNode = null;

        if (detailsRes?.stdout) {
          try {
            const gqlData = JSON.parse(detailsRes.stdout || "{}")?.data;
            viewerLogin = gqlData?.viewer?.login || "";
            const repoNode = gqlData?.repository;
            const prNode = repoNode?.pullRequest;
            const issueNode = repoNode?.issue;
            gqlNode = isPr ? prNode : issueNode;
            if (repoNode && isPr) {
              repoMergeMeta = {
                mergeCommitAllowed: repoNode.mergeCommitAllowed !== false,
                squashMergeAllowed: Boolean(repoNode.squashMergeAllowed),
                rebaseMergeAllowed: Boolean(repoNode.rebaseMergeAllowed),
                deleteBranchOnMerge: Boolean(repoNode.deleteBranchOnMerge),
                viewerPermission: String(repoNode.viewerPermission || "").toUpperCase(),
              };
            }
            if (prNode) {
              prMeta = {
                mergeable: String(prNode.mergeable || pr?.mergeable || "UNKNOWN").toUpperCase(),
                mergeStateStatus: String(prNode.mergeStateStatus || pr?.mergeStateStatus || "UNKNOWN").toUpperCase(),
                canBeRebased: Boolean(prNode.canBeRebased),
                viewerCanUpdateBranch: Boolean(prNode.viewerCanUpdateBranch),
                baseRefTipOid: prNode.baseRef?.target?.oid || "",
                headRefOid: prNode.headRefOid || "",
                isCrossRepository: Boolean(prNode.isCrossRepository),
                merged: Boolean(prNode.merged),
                mergedAt: prNode.mergedAt || pr?.mergedAt || null,
                mergedBy: prNode.mergedBy || pr?.mergedBy || null,
              };
              const cConn = prNode.commits;
              commitsTotalCount = Number(cConn?.totalCount || 0);
              for (const n of cConn?.nodes ?? []) {
                const cm = n?.commit;
                if (!cm?.oid) continue;
                const authors = (cm.authors?.nodes ?? []).map((a) => ({
                  login: a?.user?.login || "",
                  name: a?.name || a?.user?.login || "unknown",
                  avatarUrl: a?.user?.avatarUrl || a?.avatarUrl || "",
                }));
                commits.push({
                  oid: cm.oid,
                  shortOid: cm.abbreviatedOid || cm.oid.slice(0, 7),
                  headline: cm.messageHeadline || "(no commit message)",
                  body: String(cm.messageBody || "").trim(),
                  at: Date.parse(cm.committedDate || "") || 0,
                  committedDate: cm.committedDate || "",
                  url: cm.commitUrl || `https://github.com/${p.repoName}/commit/${cm.oid}`,
                  statusState: cm.statusCheckRollup?.state ? String(cm.statusCheckRollup.state).toUpperCase() : null,
                  authors,
                });
              }
              const nodes = prNode.reviewThreads?.nodes ?? [];
              for (const n of nodes) {
                const rootDbId = n?.comments?.nodes?.[0]?.databaseId;
                if (rootDbId) {
                  threadMeta.set(rootDbId, {
                    isResolved: Boolean(n.isResolved),
                    isOutdated: Boolean(n.isOutdated),
                    resolvedBy: n.resolvedBy?.login ?? "",
                    startLine: n.startLine ?? null,
                    line: n.line ?? null,
                  });
                }
              }
              if (prNode.stack?.entries?.nodes?.length) {
                const entries = (prNode.stack.entries.nodes ?? [])
                  .filter((e) => e?.pullRequest?.number)
                  .map((e) => {
                    const prItem = e.pullRequest;
                    const rollupState = prItem.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;
                    return {
                      position: Number(e.position || 0),
                      number: Number(prItem.number),
                      title: prItem.title || `#${prItem.number}`,
                      state: String(prItem.state || "OPEN").toUpperCase(),
                      isDraft: Boolean(prItem.isDraft),
                      headRefName: prItem.headRefName || "",
                      baseRefName: prItem.baseRefName || "",
                      mergeable: String(prItem.mergeable || "UNKNOWN").toUpperCase(),
                      mergeStateStatus: String(prItem.mergeStateStatus || "UNKNOWN").toUpperCase(),
                      reviewDecision: String(prItem.reviewDecision || "").toUpperCase(),
                      statusState: rollupState ? String(rollupState).toUpperCase() : null,
                      url: prItem.url || `https://github.com/${p.repoName}/pull/${prItem.number}`,
                    };
                  })
                  .sort((a, b) => a.position - b.position);
                if (entries.length) {
                  const curPos = Number(prNode.stackEntry?.position)
                    || entries.find((e) => e.number === Number(p.number))?.position
                    || entries.length;
                  prStack = {
                    id: prNode.stack.id || "",
                    number: Number(prNode.stack.number || 0),
                    size: Number(prNode.stack.size || entries.length),
                    position: curPos,
                    baseRefName: prNode.stack.baseRefName || entries[0]?.baseRefName || "main",
                    entries,
                  };
                }
              }
              for (const ev of prNode.timelineItems?.nodes ?? []) {
                if (ev?.__typename !== "AddedToStackEvent" && ev?.__typename !== "RemovedFromStackEvent") continue;
                stackEvents.push({
                  id: `sev-${ev.id || `${ev.__typename}-${ev.createdAt}`}`,
                  kind: "stack_event",
                  action: ev.__typename === "AddedToStackEvent" ? "added" : "removed",
                  stackNumber: Number(ev.stackNumber || prStack?.number || 0),
                  actor: ev.actor?.login || "unknown",
                  avatarUrl: ev.actor?.avatarUrl || "",
                  at: Date.parse(ev.createdAt || "") || 0,
                });
              }
            }
          } catch {}
        }

        // Build right-sidebar metadata (Reviewers, Assignees, Projects, Milestone, Development, Notifications, Participants, Lock)
        const issueAuthor = issue.user?.login ?? "";
        const reviewerMap = new Map();
        if (isPr && gqlNode) {
          for (const rv of gqlNode.latestReviews?.nodes ?? []) {
            const login = rv?.author?.login;
            if (!login || login === issueAuthor) continue;
            reviewerMap.set(login.toLowerCase(), {
              login,
              avatarUrl: rv.author?.avatarUrl || "",
              state: String(rv.state || "COMMENTED").toUpperCase(),
              isTeam: false,
            });
          }
          for (const rq of gqlNode.reviewRequests?.nodes ?? []) {
            const target = rq?.requestedReviewer;
            if (!target) continue;
            const isTeam = target.__typename === "Team";
            const login = isTeam ? (target.name || target.slug || "") : (target.login || "");
            if (!login) continue;
            reviewerMap.set((isTeam ? `team:${target.slug || login}` : login).toLowerCase(), {
              login,
              avatarUrl: target.avatarUrl || "",
              state: "PENDING",
              isTeam,
            });
          }
        }
        const reviewers = [...reviewerMap.values()];
        const suggestedReviewers = [];
        if (isPr && Array.isArray(gqlNode?.suggestedReviewers)) {
          const seenSug = new Set();
          for (const s of gqlNode.suggestedReviewers) {
            const login = s?.reviewer?.login;
            if (!login || login === issueAuthor) continue;
            const k = login.toLowerCase();
            if (reviewerMap.has(k) || seenSug.has(k)) continue;
            seenSug.add(k);
            suggestedReviewers.push({
              login,
              avatarUrl: s.reviewer?.avatarUrl || "",
              isAuthor: Boolean(s.isAuthor),
              isCommenter: Boolean(s.isCommenter),
            });
          }
        }
        const assignees = (gqlNode?.assignees?.nodes ?? []).length
          ? gqlNode.assignees.nodes.filter((a) => a?.login).map((a) => ({ login: a.login, avatarUrl: a.avatarUrl || "" }))
          : (issue.assignees ?? []).filter((a) => a?.login).map((a) => ({ login: a.login, avatarUrl: a.avatar_url || "" }));
        const projects = (gqlNode?.projectItems?.nodes ?? [])
          .filter((it) => it?.project?.title)
          .map((it) => ({
            id: it.id,
            projectId: it.project.id || "",
            title: it.project.title,
            url: it.project.url || "",
            status: it.fieldValueByName?.name || "",
          }));
        const milestone = gqlNode?.milestone
          ? {
              id: gqlNode.milestone.id || "",
              number: Number(gqlNode.milestone.number || 0),
              title: gqlNode.milestone.title || "",
              url: gqlNode.milestone.url || "",
              state: String(gqlNode.milestone.state || "OPEN").toUpperCase(),
              progress: Number(gqlNode.milestone.progressPercentage || 0),
              openCount: Number(gqlNode.milestone.openIssueCount || 0),
              closedCount: Number(gqlNode.milestone.closedIssueCount || 0),
            }
          : issue.milestone?.title
            ? {
                id: issue.milestone.node_id || "",
                number: Number(issue.milestone.number || 0),
                title: issue.milestone.title,
                url: issue.milestone.html_url || "",
                state: String(issue.milestone.state || "open").toUpperCase(),
                progress: (issue.milestone.open_issues + issue.milestone.closed_issues) > 0
                  ? Math.round((issue.milestone.closed_issues / (issue.milestone.open_issues + issue.milestone.closed_issues)) * 100)
                  : 0,
                openCount: Number(issue.milestone.open_issues || 0),
                closedCount: Number(issue.milestone.closed_issues || 0),
              }
            : null;
        const closingIssues = isPr
          ? (gqlNode?.closingIssuesReferences?.nodes ?? []).filter((n) => n?.number).map((n) => ({
              id: n.id || "",
              number: n.number,
              title: n.title || `#${n.number}`,
              state: String(n.state || "OPEN").toUpperCase(),
              url: n.url || "",
              repoName: n.repository?.nameWithOwner || p.repoName,
            }))
          : [];
        const linkedPrs = !isPr
          ? (gqlNode?.closedByPullRequestsReferences?.nodes ?? []).filter((n) => n?.number).map((n) => ({
              id: n.id || "",
              number: n.number,
              title: n.title || `#${n.number}`,
              state: String(n.state || "OPEN").toUpperCase(),
              isDraft: Boolean(n.isDraft),
              url: n.url || "",
              repoName: n.repository?.nameWithOwner || p.repoName,
            }))
          : [];
        const linkedBranches = !isPr
          ? (gqlNode?.linkedBranches?.nodes ?? []).map((n) => n?.ref?.name).filter(Boolean)
          : [];
        const participantsList = (gqlNode?.participants?.nodes ?? []).length
          ? gqlNode.participants.nodes.filter((u) => u?.login).map((u) => ({ login: u.login, avatarUrl: u.avatarUrl || "" }))
          : issue.user?.login
            ? [{ login: issue.user.login, avatarUrl: issue.user.avatar_url || "" }]
            : [];
        const participantsTotal = Number(gqlNode?.participants?.totalCount || participantsList.length);
        const sidebar = {
          nodeId: gqlNode?.id || issue.node_id || "",
          locked: Boolean(gqlNode?.locked ?? issue.locked),
          activeLockReason: gqlNode?.activeLockReason || issue.active_lock_reason || "",
          viewerSubscription: String(gqlNode?.viewerSubscription || "").toUpperCase(),
          viewerCanSubscribe: gqlNode?.viewerCanSubscribe !== false,
          reviewers,
          suggestedReviewers,
          assignees,
          projects,
          milestone,
          closingIssues,
          linkedPrs,
          linkedBranches,
          participants: participantsList,
          participantsTotal,
        };

        // Fall back to `gh pr view` commits / mergeability if GraphQL was unavailable
        if (isPr && !prMeta && pr) {
          prMeta = {
            mergeable: String(pr.mergeable || "UNKNOWN").toUpperCase(),
            mergeStateStatus: String(pr.mergeStateStatus || "UNKNOWN").toUpperCase(),
            canBeRebased: false,
            viewerCanUpdateBranch: false,
            headRefOid: pr.commits?.length ? pr.commits[pr.commits.length - 1].oid || "" : "",
            isCrossRepository: false,
            merged: String(pr.state || "").toUpperCase() === "MERGED",
            mergedAt: pr.mergedAt || null,
            mergedBy: pr.mergedBy || null,
          };
        }
        if (isPr && !commits.length && Array.isArray(pr?.commits) && pr.commits.length) {
          commits = pr.commits.map((cm) => ({
            oid: cm.oid || "",
            shortOid: (cm.oid || "").slice(0, 7),
            headline: cm.messageHeadline || "(no commit message)",
            body: String(cm.messageBody || "").trim(),
            at: Date.parse(cm.committedDate || cm.authoredDate || "") || 0,
            committedDate: cm.committedDate || cm.authoredDate || "",
            url: cm.oid ? `https://github.com/${p.repoName}/commit/${cm.oid}` : "",
            statusState: null,
            authors: (cm.authors ?? []).map((a) => ({
              login: a?.login || "",
              name: a?.name || a?.login || "unknown",
              avatarUrl: "",
            })),
          }));
          commitsTotalCount = commits.length;
        }
        if (!commitsTotalCount) commitsTotalCount = commits.length;

        const avatarUrls = new Set();
        if (issue.user?.avatar_url) avatarUrls.add(issue.user.avatar_url);
        if (prMeta?.mergedBy?.avatarUrl) avatarUrls.add(prMeta.mergedBy.avatarUrl);
        for (const u of [...sidebar.reviewers, ...sidebar.suggestedReviewers, ...sidebar.assignees, ...sidebar.participants]) {
          if (u?.avatarUrl) avatarUrls.add(u.avatarUrl);
        }
        for (const cm of commits) {
          for (const a of cm.authors ?? []) {
            if (a.avatarUrl) avatarUrls.add(a.avatarUrl);
          }
        }
        for (const ev of stackEvents) {
          if (ev.avatarUrl) avatarUrls.add(ev.avatarUrl);
        }

        const bodyParsed = parseRichBody(issue.body || "", issue.body_html || "", p.repoName);
        const allMedia = new Map();
        for (const m of bodyParsed.mediaList) allMedia.set(m.url, m);

        const timeline = [];
        for (const c of comments) {
          if (c.user?.avatar_url) avatarUrls.add(c.user.avatar_url);
          const parsed = parseRichBody(c.body || "", c.body_html || "", p.repoName);
          for (const m of parsed.mediaList) if (!allMedia.has(m.url)) allMedia.set(m.url, m);
          const author = c.user?.login ?? "unknown";
          timeline.push({
            id: `c-${c.id}`,
            dbId: c.id,
            kind: "comment",
            author,
            avatarUrl: c.user?.avatar_url || "",
            isAuthor: author === issueAuthor,
            badge: formatRoleBadge(c.author_association, author === issueAuthor),
            at: Date.parse(c.created_at || "") || 0,
            rawBody: c.body || "",
            bodyHtml: c.body_html || "",
            parsed,
            reactions: c.reactions || null,
            url: c.html_url,
          });
        }

        // Group inline review comments into threads (root + replies via in_reply_to_id) with diff hunks.
        const rcById = new Map(reviewComments.map((c) => [c.id, c]));
        const rootOf = (c) => {
          let cur = c;
          const seen = new Set();
          while (cur?.in_reply_to_id && rcById.has(cur.in_reply_to_id) && !seen.has(cur.id)) {
            seen.add(cur.id);
            cur = rcById.get(cur.in_reply_to_id);
          }
          return cur;
        };

        const threadsByRoot = new Map();
        for (const rc of reviewComments) {
          if (rc.user?.avatar_url) avatarUrls.add(rc.user.avatar_url);
          const root = rootOf(rc);
          if (!root) continue;
          let th = threadsByRoot.get(root.id);
          if (!th) {
            const meta = threadMeta.get(root.id) ?? {};
            const line = root.line || root.original_line || meta.line || null;
            const startLine = root.start_line || root.original_start_line || meta.startLine || null;
            th = {
              id: `th-${root.id}`,
              kind: "thread",
              reviewId: root.pull_request_review_id ?? null,
              path: root.path || "",
              line,
              startLine,
              subjectType: root.subject_type || "line",
              hunk: parseDiffHunkSnippet(root.diff_hunk, startLine, line, root.side || "RIGHT"),
              isResolved: Boolean(meta.isResolved),
              isOutdated: Boolean(meta.isOutdated || (root.line == null && root.original_line != null)),
              resolvedBy: meta.resolvedBy || "",
              at: Date.parse(root.created_at || "") || 0,
              comments: [],
            };
            threadsByRoot.set(root.id, th);
          }
          const parsed = parseRichBody(rc.body || "", rc.body_html || "", p.repoName);
          for (const m of parsed.mediaList) if (!allMedia.has(m.url)) allMedia.set(m.url, m);
          const author = rc.user?.login ?? "unknown";
          th.comments.push({
            id: `rc-${rc.id}`,
            dbId: rc.id,
            author,
            avatarUrl: rc.user?.avatar_url || "",
            isAuthor: author === issueAuthor,
            badge: formatRoleBadge(rc.author_association, author === issueAuthor),
            at: Date.parse(rc.created_at || "") || 0,
            rawBody: rc.body || "",
            bodyHtml: rc.body_html || "",
            parsed,
            reactions: rc.reactions || null,
            url: rc.html_url,
          });
        }
        const collapsedThreads = new Set();
        const threadsByReview = new Map();
        const orphanThreads = [];
        for (const th of threadsByRoot.values()) {
          th.comments.sort((a, b) => a.at - b.at);
          if (th.isResolved) collapsedThreads.add(th.id);
          if (th.reviewId != null) {
            if (!threadsByReview.has(th.reviewId)) threadsByReview.set(th.reviewId, []);
            threadsByReview.get(th.reviewId).push(th);
          } else {
            orphanThreads.push(th);
          }
        }

        const matchedReviewIds = new Set();
        for (const r of restReviews) {
          if (r.user?.avatar_url) avatarUrls.add(r.user.avatar_url);
          const threads = threadsByReview.get(r.id) ?? [];
          const hasBody = Boolean(r.body?.trim());
          const state = String(r.state || "COMMENTED").toUpperCase();
          if (!hasBody && state === "COMMENTED" && !threads.length) continue;
          matchedReviewIds.add(r.id);
          const parsed = hasBody ? parseRichBody(r.body || "", r.body_html || "", p.repoName) : { blocks: [], mediaList: [], htmlLinks: new Map(), refDefs: new Map() };
          for (const m of parsed.mediaList) if (!allMedia.has(m.url)) allMedia.set(m.url, m);
          threads.sort((a, b) => a.at - b.at);
          const author = r.user?.login ?? "unknown";
          timeline.push({
            id: `rev-${r.id}`,
            dbId: r.id,
            kind: "review",
            state,
            author,
            avatarUrl: r.user?.avatar_url || "",
            isAuthor: author === issueAuthor,
            badge: formatRoleBadge(r.author_association, author === issueAuthor),
            at: Date.parse(r.submitted_at || "") || (threads[0]?.at ?? 0),
            rawBody: r.body || "",
            bodyHtml: r.body_html || "",
            parsed,
            threads,
            url: r.html_url || issue.html_url,
          });
        }
        for (const [revId, list] of threadsByReview.entries()) {
          if (!matchedReviewIds.has(revId)) orphanThreads.push(...list);
        }
        for (const th of orphanThreads) timeline.push(th);
        for (const cm of commits) {
          timeline.push({
            id: `cm-${cm.oid}`,
            kind: "commit",
            commit: cm,
            at: cm.at,
          });
        }
        for (const ev of stackEvents) {
          timeline.push(ev);
        }
        timeline.sort((a, b) => a.at - b.at);

        // Collapse consecutive commits in the timeline into GitHub-style commit groups.
        const groupedTimeline = [];
        for (const item of timeline) {
          if (item.kind === "commit") {
            const prev = groupedTimeline[groupedTimeline.length - 1];
            if (prev && prev.kind === "commit_group") {
              prev.commits.push(item.commit);
              prev.at = Math.max(prev.at, item.at);
            } else {
              groupedTimeline.push({
                id: `cg-${item.commit.oid}`,
                kind: "commit_group",
                commits: [item.commit],
                at: item.at,
              });
            }
          } else {
            groupedTimeline.push(item);
          }
        }

        this.issue = issue;
        this.pr = pr;
        this.prMeta = prMeta;
        this.prStack = prStack;
        this.repoMergeMeta = repoMergeMeta;
        this.sidebar = sidebar;
        this.viewerLogin = viewerLogin;
        this.commits = commits;
        this.commitsTotalCount = commitsTotalCount;
        const allowedMethods = this.getAllowedMergeMethods();
        if (allowedMethods.length && !allowedMethods.some((m) => m.id === this.mergeMethod)) {
          this.mergeMethod = allowedMethods[0].id;
        }
        this.bodyParsed = bodyParsed;
        this.timeline = groupedTimeline;
        this.collapsedThreads = collapsedThreads;

        // Prewarm inline token caches outside render() so render() never parses markdown.
        const yieldTick = () => new Promise((r) => cx.timer.after(0, () => r()));
        const ghPalette = ghTheme(theme());
        const codeQueue = [];
        const mermaidQueue = [];
        const collectCode = (blocks) => {
          for (const b of blocks ?? []) {
            if (b.type === "code" && b.lang) codeQueue.push({ code: b.code, lang: b.lang });
            else if (b.type === "mermaid") mermaidQueue.push(b.code);
            else if (b.type === "blockquote") collectCode(b.blocks);
            else if (b.type === "details" && b.open) collectCode(b.blocks);
            else if (b.type === "list") for (const it of b.items ?? []) collectCode(it.children);
          }
        };
        const hunkLang = (path) => {
          const ext = String(path || "").split(".").pop()?.toLowerCase() || "";
          return ext && ext !== path?.toLowerCase() ? ext : "";
        };
        const collectThreadHunk = (th) => {
          if (!th?.hunk?.length) return;
          const lang = hunkLang(th.path);
          if (!lang) return;
          codeQueue.push({ code: th.hunk.map((r) => r.text).join("\n"), lang });
        };
        const baseCtx = {
          repoName: this.p?.repoName || "",
          number: this.p?.number || null,
          title: issue.title || this.p?.title || "",
          state: pr?.state || (issue.state || "open").toUpperCase(),
          isDraft: Boolean(pr?.isDraft),
        };
        const ctxFor = (parsed) => ({
          ...baseCtx,
          htmlLinks: parsed?.htmlLinks || new Map(),
          refDefs: parsed?.refDefs || null,
          footnoteIndex: parsed?.blocks?.footnoteIndex || null,
        });
        prewarmBlocks(bodyParsed.blocks, ctxFor(bodyParsed));
        collectCode(bodyParsed.blocks);
        for (const item of groupedTimeline) {
          if (item.kind === "commit_group" || item.kind === "stack_event") continue;
          await yieldTick();
          if (this.seq !== seq) return;
          if (item.parsed) {
            prewarmBlocks(item.parsed.blocks, ctxFor(item.parsed));
            collectCode(item.parsed.blocks);
          }
          if (item.kind === "review") {
            for (const th of item.threads ?? []) {
              if (collapsedThreads.has(th.id)) continue;
              collectThreadHunk(th);
              for (const c of th.comments ?? []) {
                prewarmBlocks(c.parsed.blocks, ctxFor(c.parsed));
                collectCode(c.parsed.blocks);
              }
            }
          } else if (item.kind === "thread" && !collapsedThreads.has(item.id)) {
            collectThreadHunk(item);
            for (const c of item.comments ?? []) {
              prewarmBlocks(c.parsed.blocks, ctxFor(c.parsed));
              collectCode(c.parsed.blocks);
            }
          }
        }

        this.loading = false;
        cx.notify();

        // If GitHub hasn't finished computing mergeability yet, poll briefly in background.
        const prStateUpper = String(pr?.state || (issue.state || "open")).toUpperCase();
        const loadedConflicts = prMeta?.mergeable === "CONFLICTING" || prMeta?.mergeStateStatus === "DIRTY";
        if (isPr && prStateUpper === "OPEN" && prMeta?.mergeable === "UNKNOWN") {
          this.pollMergeability(seq, owner, repo, p.number, cx);
        } else if (isPr && prStateUpper === "OPEN" && loadedConflicts) {
          this.loadConflictFiles(seq, cx);
        }

        // Render Mermaid diagrams asynchronously in background.
        if (mermaidQueue.length) {
          for (const mCode of mermaidQueue) {
            this.requestMermaid(mCode, ghPalette.isLight, cx);
          }
        }

        // Highlight visible code blocks asynchronously in background via bat.
        if (codeQueue.length) {
          cx.spawn(async (cx) => {
            for (const c of codeQueue) {
              if (this.seq !== seq) return;
              const res = await highlightCode(c.code, c.lang, ghPalette.batTheme).catch(() => null);
              if (res && this.seq === seq) cx.notify();
            }
          });
        }

        this.loadAvatars(avatarUrls, seq, cx);
        await this.loadMedia(allMedia.values(), token, seq, cx);
      } catch (e) {
        if (this.seq === seq) {
          this.error = String(e?.message ?? e);
          this.loading = false;
          cx.notify();
        }
      }
    });
  }

  pollMergeability(seq, owner, repo, number, cx) {
    cx.spawn(async (cx) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        await new Promise((r) => cx.timer.after(2500, () => r()));
        if (this.seq !== seq) return;
        if (this.prMeta?.mergeable && this.prMeta.mergeable !== "UNKNOWN") return;
        const res = await exec("gh", [
          "api", "graphql",
          "-f", `owner=${owner}`,
          "-f", `name=${repo}`,
          "-F", `num=${number}`,
          "-f", `query=${PR_MERGE_STATE_QUERY}`,
        ], { timeout: 15_000 }).catch(() => null);
        if (this.seq !== seq) return;
        if (res?.code === 0) {
          try {
            const prNode = JSON.parse(res.stdout || "{}")?.data?.repository?.pullRequest;
            if (prNode) {
              this.prMeta = {
                ...(this.prMeta ?? {}),
                mergeable: String(prNode.mergeable || "UNKNOWN").toUpperCase(),
                mergeStateStatus: String(prNode.mergeStateStatus || "UNKNOWN").toUpperCase(),
                canBeRebased: Boolean(prNode.canBeRebased),
                viewerCanUpdateBranch: Boolean(prNode.viewerCanUpdateBranch),
                baseRefTipOid: prNode.baseRef?.target?.oid || this.prMeta?.baseRefTipOid || "",
                headRefOid: prNode.headRefOid || this.prMeta?.headRefOid || "",
              };
              if (this.pr) {
                this.pr.mergeable = this.prMeta.mergeable;
                this.pr.mergeStateStatus = this.prMeta.mergeStateStatus;
              }
              cx.notify();
              if (this.prMeta.mergeable === "CONFLICTING" || this.prMeta.mergeStateStatus === "DIRTY") {
                this.loadConflictFiles(seq, cx);
                return;
              }
              if (this.prMeta.mergeable !== "UNKNOWN") return;
            }
          } catch {}
        }
      }
    });
  }

  getAllowedMergeMethods() {
    const meta = this.repoMergeMeta;
    const all = [
      {
        id: "merge",
        flag: "--merge",
        label: "Merge pull request",
        confirmLabel: "Confirm merge",
        shortDesc: "Create a merge commit",
        desc: "All commits from this branch will be added to the base branch via a merge commit.",
        allowed: meta ? Boolean(meta.mergeCommitAllowed) : true,
      },
      {
        id: "squash",
        flag: "--squash",
        label: "Squash and merge",
        confirmLabel: "Confirm squash and merge",
        shortDesc: "Squash and merge",
        desc: "The commits from this branch will be combined into one commit in the base branch.",
        allowed: meta ? Boolean(meta.squashMergeAllowed) : true,
      },
      {
        id: "rebase",
        flag: "--rebase",
        label: "Rebase and merge",
        confirmLabel: "Confirm rebase and merge",
        shortDesc: "Rebase and merge",
        desc: "The commits from this branch will be rebased and added to the base branch.",
        allowed: meta ? Boolean(meta.rebaseMergeAllowed) : true,
      },
    ];
    const allowed = all.filter((m) => m.allowed);
    return allowed.length ? allowed : [all[0]];
  }

  mergePr(cx) {
    if (this.merging || !this.p?.repoName || !this.p?.number) return;
    const allowed = this.getAllowedMergeMethods();
    const method = allowed.find((m) => m.id === this.mergeMethod) ?? allowed[0];
    if (!method) return;

    this.merging = true;
    this.mergeError = null;
    this.showMergeMenu = false;
    cx.notify();

    const seq = this.seq;
    const num = String(this.p.number);
    const repoName = this.p.repoName;
    const headRef = this.pr?.headRefName || "";
    const headOid = this.prMeta?.headRefOid || "";
    const shouldDeleteRemote = Boolean(
      this.mergeDeleteBranch &&
      !this.repoMergeMeta?.deleteBranchOnMerge &&
      !this.prMeta?.isCrossRepository &&
      headRef
    );
    const args = ["pr", "merge", num, "--repo", repoName, method.flag];
    if (this.mergeAdminBypass) args.push("--admin");
    if (headOid) args.push("--match-head-commit", headOid);

    cx.spawn(async (cx) => {
      // Run from /tmp so `gh pr merge` never modifies or checks out branches in the local repo.
      const res = await exec("gh", args, { cwd: "/tmp", timeout: 30_000 })
        .catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      if (this.seq !== seq) return;
      if (!res || res.code !== 0) {
        const msg = (res?.stderr || res?.stdout || "Failed to merge pull request").trim().split("\n")[0];
        this.merging = false;
        this.mergeError = msg.slice(0, 220);
        cx.notify();
        return;
      }
      if (shouldDeleteRemote) {
        const [owner, repo] = repoName.split("/");
        const encodedRef = headRef.split("/").map((seg) => encodeURIComponent(seg)).join("/");
        await exec("gh", ["api", "-X", "DELETE", `repos/${owner}/${repo}/git/refs/heads/${encodedRef}`], {
          cwd: "/tmp",
          timeout: 15_000,
        }).catch(() => null);
      }
      if (this.seq !== seq) return;
      // Optimistically mark merged before load(cx) so the Merge button never flashes back enabled while reloading.
      if (this.pr) this.pr.state = "MERGED";
      if (this.issue) this.issue.state = "closed";
      if (this.prMeta) {
        this.prMeta.merged = true;
        this.prMeta.mergedAt = new Date().toISOString();
      }
      this.merging = false;
      this.mergeConfirming = false;
      this.mergeAdminBypass = false;
      this.mergeDeleteBranch = false;
      const now = Date.now();
      setShared("hub.github.mutated", {
        at: now,
        repoName,
        repo: this.p?.repo || null,
        number: Number(this.p.number),
        kind: "pr",
        state: "MERGED",
      });
      setShared("hub.github.request", now);
      this.load(cx);
    });
  }

  getStackEntryVisual(entry, gh) {
    const st = String(entry.state || "OPEN").toUpperCase();
    const isDraft = Boolean(entry.isDraft);
    const hasConflicts = entry.mergeable === "CONFLICTING" || entry.mergeStateStatus === "DIRTY";
    const isBlocked = entry.mergeStateStatus === "BLOCKED";
    const isUnknown = entry.mergeable === "UNKNOWN" && !hasConflicts;
    const checksFailed = entry.statusState === "FAILURE" || entry.statusState === "ERROR";
    const checksPending = entry.statusState === "PENDING" || entry.statusState === "EXPECTED";
    const changesReq = entry.reviewDecision === "CHANGES_REQUESTED";
    const reviewReq = entry.reviewDecision === "REVIEW_REQUIRED";
    const approved = entry.reviewDecision === "APPROVED";

    const icon = st === "MERGED" ? ICON.prMerged
      : st === "CLOSED" ? ICON.prClosed
      : isDraft ? ICON.prDraft
      : ICON.prOpen;
    const iconColor = st === "MERGED" ? gh.mergedIcon
      : st === "CLOSED" ? gh.closedIcon
      : isDraft ? gh.draftIcon
      : gh.openIcon;

    let pill = null;
    if (st === "MERGED") pill = { label: "Merged", fg: gh.mergedIcon, bg: `${gh.mergedBg}26`, border: `${gh.mergedBg}66` };
    else if (st === "CLOSED") pill = { label: "Closed", fg: gh.closedIcon, bg: gh.delBg, border: `${gh.delFg}66` };
    else if (isDraft) pill = { label: "Draft", fg: gh.fgMuted, bg: gh.raised, border: gh.border };
    else if (hasConflicts) pill = { label: "Conflicts", fg: gh.delFg, bg: gh.delBg, border: `${gh.delFg}66` };
    else if (changesReq) pill = { label: "Changes requested", fg: gh.delFg, bg: gh.delBg, border: `${gh.delFg}66` };
    else if (checksFailed) pill = { label: "Checks failed", fg: gh.delFg, bg: gh.delBg, border: `${gh.delFg}66` };
    else if (reviewReq) pill = { label: "Review required", fg: gh.warnFg, bg: gh.warnBg, border: `${gh.warnFg}66` };
    else if (isBlocked) pill = { label: "Blocked", fg: gh.delFg, bg: gh.delBg, border: `${gh.delFg}66` };
    else if (checksPending) pill = { label: "Checks pending", fg: gh.warnFg, bg: gh.warnBg, border: `${gh.warnFg}66` };
    else if (isUnknown) pill = { label: "Checking", fg: gh.warnFg, bg: gh.warnBg, border: `${gh.warnFg}66` };
    else if (approved) pill = { label: "Approved", fg: gh.addFg, bg: gh.addBg, border: `${gh.addFg}66` };
    else pill = { label: "Open", fg: gh.addFg, bg: gh.addBg, border: `${gh.addFg}66` };

    const blocksMerge = st === "CLOSED" || (st === "OPEN" && (
      isDraft || hasConflicts || changesReq || reviewReq || isBlocked || checksFailed
    ));
    const checkingMerge = st === "OPEN" && !blocksMerge && isUnknown;
    return { icon, iconColor, pill, blocksMerge, checkingMerge };
  }

  mergeStack(cx) {
    if (this.merging || !this.p?.repoName || !this.p?.number || !this.prStack) return;
    const allowed = this.getAllowedMergeMethods();
    const method = allowed.find((m) => m.id === this.mergeMethod) ?? allowed[0];
    if (!method) return;

    this.merging = true;
    this.stackMergeStatus = "Submitting stack merge…";
    this.mergeError = null;
    this.showMergeMenu = false;
    cx.notify();

    const seq = this.seq;
    const [owner, repo] = this.p.repoName.split("/");
    const num = String(this.p.number);
    const repoName = this.p.repoName;
    const sleep = (ms) => new Promise((r) => cx.timer.after(ms, () => r()));

    cx.spawn(async (cx) => {
      const putRes = await exec("gh", [
        "api", "-X", "PUT",
        `repos/${owner}/${repo}/pulls/${num}/merge-async`,
        "-f", `merge_method=${method.id}`,
      ], { cwd: "/tmp", timeout: 30_000 })
        .catch((e) => ({ code: 1, stderr: String(e?.message ?? e), stdout: "" }));
      if (this.seq !== seq) return;

      let parsed = null;
      try { parsed = JSON.parse(putRes?.stdout || "null"); } catch {}

      let uuid = parsed?.uuid || "";
      let finalStatus = String(parsed?.status || "").toLowerCase();

      if ((!putRes || putRes.code !== 0) && !uuid) {
        const msg = parsed?.message || (putRes?.stderr || putRes?.stdout || "Failed to merge stack").trim().split("\n")[0];
        this.merging = false;
        this.stackMergeStatus = "";
        this.mergeError = String(msg).slice(0, 220);
        cx.notify();
        return;
      }

      if (uuid && finalStatus !== "merged" && finalStatus !== "enqueued" && finalStatus !== "failed") {
        this.stackMergeStatus = "Merging stack…";
        cx.notify();
        for (let i = 0; i < 40; i++) {
          await sleep(1500);
          if (this.seq !== seq) return;
          const pollRes = await exec("gh", [
            "api", `repos/${owner}/${repo}/pulls/${num}/merge-async/${encodeURIComponent(uuid)}`,
          ], { cwd: "/tmp", timeout: 20_000 }).catch(() => null);
          if (this.seq !== seq) return;
          if (!pollRes || pollRes.code !== 0) continue;
          let st = null;
          try { st = JSON.parse(pollRes.stdout || "null"); } catch {}
          if (!st) continue;
          finalStatus = String(st.status || "").toLowerCase();
          if (finalStatus === "merged" || finalStatus === "enqueued") {
            parsed = st;
            break;
          }
          if (finalStatus === "failed") {
            const msg = st.message || st.error || st.failure_reason || "Stack merge failed";
            this.merging = false;
            this.stackMergeStatus = "";
            this.mergeError = String(msg).slice(0, 220);
            cx.notify();
            return;
          }
        }
      }

      if (finalStatus === "failed") {
        const msg = parsed?.message || parsed?.error || "Stack merge failed";
        this.merging = false;
        this.stackMergeStatus = "";
        this.mergeError = String(msg).slice(0, 220);
        cx.notify();
        return;
      }

      if (finalStatus === "merged") {
        if (this.pr) this.pr.state = "MERGED";
        if (this.issue) this.issue.state = "closed";
        if (this.prMeta) {
          this.prMeta.merged = true;
          this.prMeta.mergedAt = new Date().toISOString();
        }
      }
      this.merging = false;
      this.stackMergeStatus = "";
      this.mergeConfirming = false;
      this.mergeAdminBypass = false;
      this.mergeDeleteBranch = false;
      const now = Date.now();
      setShared("hub.github.mutated", {
        at: now,
        repoName,
        repo: this.p?.repo || null,
        number: Number(this.p.number),
        kind: "pr",
        state: finalStatus === "merged" ? "MERGED" : "OPEN",
      });
      setShared("hub.github.request", now);
      this.load(cx);
    });
  }

  openStackMenu() {
    const stack = this.prStack;
    if (!stack?.entries?.length) return;
    const count = stack.entries.length;
    const height = Math.min(420, 74 + count * 46);
    openOverlay({
      mod: "github-view",
      kind: "popup",
      at: "pointer",
      width: 380,
      height,
      props: {
        role: "stack-menu",
        repoName: this.p?.repoName || "",
        repo: this.p?.repo || null,
        currentNumber: Number(this.p?.number || 0),
        stack,
      },
    });
  }

  renderStackMenuPopup() {
    const gh = ghTheme(theme());
    const mono = settings().font_family ?? "JetBrains Mono";
    const stack = this.p?.stack;
    const repoName = this.p?.repoName || "";
    const repo = this.p?.repo || null;
    const currentNumber = Number(this.p?.currentNumber || 0);
    const closeMe = () => closeOverlay(this.p?.overlay ?? props()?.overlay);
    const ordered = [...(stack?.entries ?? [])].sort((a, b) => b.position - a.position);

    return v_flex()
      .id("ghv-stack-menu-popup")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          closeMe();
          cx.stop_propagation();
        }
      })
      .size_full()
      .bg(gh.surface)
      .text_color(gh.fg)
      .child(h_flex().flex_none().w_full().px(12).py(8).gap(6).items_center()
        .bg(gh.raised).border_b(1).border_color(gh.borderSubtle)
        .child(svg(ICON.stack).size(13).flex_none().text_color(gh.fgMuted))
        .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(gh.fgStrong)
          .child(stack?.number ? `Stack #${stack.number}` : "Pull request stack"))
        .when(Boolean(stack?.number && repoName), (el) => el.child(
          div().id("ghv-sm-ext").size(22).rounded(4).flex().items_center().justify_center()
            .cursor_pointer().hover((s) => s.bg(gh.hover)).tooltip("Open stack on GitHub")
            .on_click(() => {
              closeMe();
              openUrl(`https://github.com/${repoName}/stacks/${stack.number}`);
            })
            .child(svg(ICON.external).size(12).text_color(gh.fgMuted))
        )))
      .child(v_flex().flex_1().min_h(0).w_full().overflow_y_scrollbar()
        .children(ordered.map((entry) => {
          const isCur = entry.number === currentNumber;
          const vis = this.getStackEntryVisual(entry, gh);
          return h_flex().id(`ghv-sm-${entry.number}`).flex_none().w_full().px(12).py(8).gap(8).items_start()
            .border_l(3).border_color(isCur ? gh.accent : "#00000000")
            .when(isCur, (el) => el.bg(`${gh.raised}cc`))
            .when(!isCur, (el) => el.cursor_pointer().hover((s) => s.bg(gh.hover))
              .on_click(() => {
                closeMe();
                openGhTab("pr", {
                  repoName,
                  repo,
                  number: entry.number,
                  title: entry.title,
                  url: entry.url,
                });
              }))
            .child(div().flex_none().pt(2).child(svg(vis.icon).size(14).text_color(vis.iconColor)))
            .child(v_flex().flex_1().min_w(0).gap(2)
              .child(div().truncate().text_size(12.5).font_semibold().text_color(isCur ? gh.fgStrong : gh.fg).child(entry.title))
              .child(h_flex().gap(5).items_center().text_size(11).text_color(gh.fgMuted)
                .child(div().flex_none().child(`#${entry.number}`))
                .when(Boolean(entry.headRefName), (b) => b
                  .child(div().flex_none().child("·"))
                  .child(div().min_w(0).truncate().font_family(mono).text_size(10.5).child(entry.headRefName)))))
            .when(Boolean(vis.pill), (el) => el.child(
              div().flex_none().px(6).py(1).rounded(10).border_1()
                .bg(vis.pill.bg).border_color(vis.pill.border)
                .text_size(10.5).font_medium().text_color(vis.pill.fg)
                .child(vis.pill.label)
            ));
        }))
        .child(h_flex().flex_none().w_full().px(15).py(7).gap(8).items_center()
          .border_t(1).border_color(gh.borderSubtle)
          .child(div().size(8).rounded(4).border_1().border_color(gh.fgMuted))
          .child(div().px(6).py(1).rounded(5).bg(gh.raised).border_1().border_color(gh.borderMuted)
            .font_family(mono).text_size(11).text_color(gh.fgMuted)
            .child(stack?.baseRefName || "main"))));
  }

  markReadyForReview(cx) {
    if (this.markingReady || !this.p?.repoName || !this.p?.number) return;
    this.markingReady = true;
    this.mergeError = null;
    cx.notify();
    const seq = this.seq;
    cx.spawn(async (cx) => {
      const res = await exec("gh", ["pr", "ready", String(this.p.number), "--repo", this.p.repoName], {
        cwd: "/tmp",
        timeout: 20_000,
      }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      if (this.seq !== seq) return;
      this.markingReady = false;
      if (!res || res.code !== 0) {
        this.mergeError = (res?.stderr || "Couldn't mark PR ready for review").trim().split("\n")[0].slice(0, 200);
        cx.notify();
        return;
      }
      if (this.pr) this.pr.isDraft = false;
      const now = Date.now();
      setShared("hub.github.mutated", {
        at: now,
        repoName: this.p.repoName,
        repo: this.p?.repo || null,
        number: Number(this.p.number),
        kind: "pr",
        draft: false,
      });
      setShared("hub.github.request", now);
      this.load(cx);
    });
  }

  updatePrBranch(cx) {
    if (this.updatingBranch || !this.p?.repoName || !this.p?.number) return;
    this.updatingBranch = true;
    this.mergeError = null;
    cx.notify();
    const seq = this.seq;
    cx.spawn(async (cx) => {
      const res = await exec("gh", ["pr", "update-branch", String(this.p.number), "--repo", this.p.repoName], {
        cwd: "/tmp",
        timeout: 30_000,
      }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      if (this.seq !== seq) return;
      this.updatingBranch = false;
      if (!res || res.code !== 0) {
        this.mergeError = (res?.stderr || "Couldn't update branch").trim().split("\n")[0].slice(0, 200);
        cx.notify();
        return;
      }
      setShared("hub.github.request", Date.now());
      this.load(cx);
    });
  }

  getConflictAgents() {
    if (this.knownAgentsList?.length) return this.knownAgentsList;
    return [{
      key: "claude",
      name: "Claude Code",
      icon: "icons/claude.svg",
      tint: false,
      run: ["claude"],
      installed: true,
    }];
  }

  getSelectedConflictAgent() {
    const list = this.getConflictAgents();
    const pref = shared("hub.ghView.conflictAgent") || this.conflictAgentKey;
    return list.find((a) => a.key === pref)
      ?? list.find((a) => a.key === "claude")
      ?? list[0];
  }

  resolveRepoFolder(space) {
    if (this.p?.repo) return this.p.repo;
    const gh = shared("hub.github");
    const slug = String(this.p?.repoName || "").toLowerCase();
    if (slug && gh?.repos) {
      for (const entry of Object.values(gh.repos)) {
        if (String(entry?.name || "").toLowerCase() === slug && entry.repo) {
          return entry.repo;
        }
      }
    }
    const mapped = space?.id ? gh?.spaceRepos?.[space.id] : null;
    if (mapped) return mapped;
    const tabIds = new Set((space?.tabs ?? []).map((t) => t.id));
    const paneCwd = panes().find((pn) => tabIds.has(pn.tab) && pn.cwd)?.cwd;
    return paneCwd || space?.folder || undefined;
  }

  loadConflictFiles(seq, cx) {
    const space = spaces().find((s) => s.active);
    const repoDir = this.resolveRepoFolder(space);
    const baseRef = this.pr?.baseRefName || "main";
    const headRef = this.pr?.headRefName || "";
    const baseOid = this.prMeta?.baseRefTipOid || "";
    const headOid = this.prMeta?.headRefOid || "";
    const num = this.p?.number;
    if (!repoDir || !num) return;

    this.conflictFilesLoading = true;
    this.conflictFiles = null;
    cx.notify();

    const git = (args, timeout = 20_000) =>
      exec("git", ["-C", repoDir, ...args], { timeout }).catch(() => null);
    const hasCommit = async (ref) => {
      if (!ref) return false;
      const r = await git(["cat-file", "-e", `${ref}^{commit}`], 5_000);
      return r?.code === 0;
    };

    cx.spawn(async (cx) => {
      try {
        const isRepo = await git(["rev-parse", "--git-dir"], 5_000);
        if (this.seq !== seq || !isRepo || isRepo.code !== 0) return;

        let left = baseOid;
        let right = headOid;

        if (left && right) {
          const [hasLeft, hasRight] = await Promise.all([hasCommit(left), hasCommit(right)]);
          if (this.seq !== seq) return;
          if (!hasLeft || !hasRight) {
            await git(["fetch", "--no-tags", "--quiet", "origin", `refs/heads/${baseRef}`, `refs/pull/${num}/head`], 30_000);
            if (this.seq !== seq) return;
          }
        }

        const [leftOk, rightOk] = await Promise.all([hasCommit(left), hasCommit(right)]);
        if (this.seq !== seq) return;

        if (!leftOk || !rightOk) {
          const fbLeft = `origin/${baseRef}`;
          const fbRight = headRef ? `origin/${headRef}` : "";
          const [fbLeftOk, fbRightOk] = await Promise.all([hasCommit(fbLeft), hasCommit(fbRight)]);
          if (this.seq !== seq) return;
          if (!fbLeftOk || !fbRightOk) return;
          left = fbLeft;
          right = fbRight;
        }

        const mt = await git([
          "-c", "core.quotePath=false",
          "merge-tree", "--write-tree", "--name-only", "--no-messages",
          left, right,
        ], 20_000);
        if (this.seq !== seq || !mt) return;
        if (mt.code === 1) {
          const lines = String(mt.stdout || "").split("\n").map((l) => l.trim()).filter(Boolean);
          this.conflictFiles = [...new Set(lines.slice(1))];
        } else if (mt.code === 0) {
          this.conflictFiles = [];
        }
      } finally {
        if (this.seq === seq) {
          this.conflictFilesLoading = false;
          cx.notify();
        }
      }
    });
  }

  buildConflictLaunchSpec() {
    const space = spaces().find((s) => s.active);
    const folder = this.resolveRepoFolder(space);
    const num = this.p?.number;
    const repoName = this.p?.repoName || "";
    const headRef = this.pr?.headRefName || "";
    const baseRef = this.pr?.baseRefName || "main";
    const prTitle = this.issue?.title || this.p?.title || "";
    const prUrl = this.issue?.html_url || this.p?.url || (repoName ? `https://github.com/${repoName}/pull/${num}` : "");
    const isCrossRepo = Boolean(this.prMeta?.isCrossRepository);
    const conflictList = this.conflictFiles?.length
      ? `Conflicting file${this.conflictFiles.length === 1 ? "" : "s"}: ${this.conflictFiles.join(", ")}.`
      : null;

    const task = [
      `Resolve the merge conflicts on PR #${num}${repoName ? ` in ${repoName}` : ""}${prTitle ? ` ("${prTitle}")` : ""}${prUrl ? ` (${prUrl})` : ""}.`,
      headRef
        ? `Head branch: ${headRef}, base branch: ${baseRef}${isCrossRepo ? " (cross-repo PR)" : ""}.`
        : `Base branch: ${baseRef}.`,
      conflictList,
      `Check git status and the current branch first; if the working tree has uncommitted changes or another branch is active, use a temporary git worktree (and clean it up afterward) so existing work is not disturbed.`,
      isCrossRepo
        ? `Fetch origin/${baseRef}, check out PR #${num} via gh pr checkout ${num}, and merge origin/${baseRef} into it.`
        : `Fetch origin/${baseRef} and origin/${headRef}, check out ${headRef} up to date with origin/${headRef}, and merge origin/${baseRef} into ${headRef}.`,
      `Inspect both sides of every conflict carefully to preserve intent, resolve all conflicts cleanly, run relevant checks/tests for the affected files, commit the merge resolution, and push to update the PR (ask before any force-push or destructive git action).`,
    ].filter(Boolean).join(" ");

    return { space: space?.id, name: `resolve #${num}`, folder, task };
  }

  resolveConflictsWithAgent(agent, cx) {
    if (!this.pr || !this.p?.number) return;
    const chosen = agent ?? this.getSelectedConflictAgent();
    if (!chosen?.run?.length) return;
    this.conflictAgentKey = chosen.key;
    try { localStorage.setItem("conflictAgent", chosen.key); } catch {}
    setShared("hub.ghView.conflictAgent", chosen.key);

    const launch = this.buildConflictLaunchSpec();
    run("tab.new", {
      space: launch.space,
      name: launch.name,
      folder: launch.folder,
      argv: chosen.run,
      task: launch.task,
    });
    cx.notify();
  }

  openConflictAgentMenu() {
    if (!this.pr || !this.p?.number) return;
    const conflictAgents = this.getConflictAgents();
    if (conflictAgents.length <= 1) return;
    const chosen = this.getSelectedConflictAgent();
    const launch = this.buildConflictLaunchSpec();
    const height = Math.min(360, 40 + conflictAgents.length * 31);
    openOverlay({
      mod: "github-view",
      kind: "popup",
      at: "pointer",
      width: 230,
      height,
      props: {
        role: "conflict-agent-menu",
        agents: conflictAgents.map((a) => ({
          key: a.key,
          name: a.name,
          icon: a.icon,
          tint: Boolean(a.tint),
          run: a.run,
        })),
        selectedKey: chosen?.key || "",
        launch,
      },
    });
  }

  renderResolveConflictButton(idPrefix, gh, cx, compact = false) {
    const conflictAgents = this.getConflictAgents();
    const chosenAgent = this.getSelectedConflictAgent();
    if (!chosenAgent) return null;
    const h = compact ? 26 : 30;
    const px = compact ? 9 : 11;
    const iconSz = compact ? 13 : 14;
    const textSz = compact ? 12 : 12.5;
    const ddW = compact ? 24 : 26;
    const filesHint = this.conflictFiles?.length
      ? ` (${this.conflictFiles.slice(0, 3).join(", ")}${this.conflictFiles.length > 3 ? ` +${this.conflictFiles.length - 3}` : ""})`
      : "";
    const agentIcon = (a, sz) => !a?.icon ? null
      : a.tint
        ? svg(a.icon).size(sz).flex_none().text_color(gh.fg)
        : image(a.icon).size(sz).flex_none();

    return h_flex().flex_none().rounded(6).overflow_hidden().border_1().border_color(gh.border)
      .child(h_flex().id(`${idPrefix}-resolve`).px(px).h(h).gap(6).items_center()
        .bg(gh.raised).cursor_pointer().hover((s) => s.bg(gh.hover))
        .tooltip(`Open ${chosenAgent.name} to resolve conflicts on #${this.p?.number ?? ""}${filesHint}`)
        .on_click((_e, cx2) => this.resolveConflictsWithAgent(chosenAgent, cx2))
        .when(Boolean(chosenAgent.icon), (ic) => ic.child(agentIcon(chosenAgent, iconSz)))
        .child(div().text_size(textSz).font_semibold().text_color(gh.fgStrong).child(`Resolve with ${chosenAgent.name}`)))
      .when(conflictAgents.length > 1, (sp) => sp.child(
        div().id(`${idPrefix}-resolve-dd`).w(ddW).h(h).flex().items_center().justify_center()
          .border_l(1).border_color(gh.border).bg(gh.raised)
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .tooltip("Choose agent to resolve conflicts")
          .on_click(() => this.openConflictAgentMenu())
          .child(svg(ICON.chevronDown).size(13).text_color(gh.fgMuted))
      ));
  }

  renderConflictAgentPopup() {
    const t = theme();
    const list = Array.isArray(this.p?.agents) ? this.p.agents : [];
    const selectedKey = this.p?.selectedKey || "";
    const launch = this.p?.launch || null;
    const agentIcon = (a, sz = 14) => !a?.icon ? null
      : a.tint
        ? svg(a.icon).size(sz).flex_none().text_color(t.foreground)
        : image(a.icon).size(sz).flex_none();

    return v_flex()
      .id("ghv-conflict-agent-popup")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          closeOverlay(this.p?.overlay ?? props()?.overlay);
          cx.stop_propagation();
        }
      })
      .size_full()
      .p(5)
      .bg(t.popover ?? t.chrome)
      .text_size(12.8)
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Resolve conflicts with…"))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar()
        .children(list.map((a) => {
          const selected = a.key === selectedKey;
          return h_flex()
            .id(`ghv-cap-${a.key}`)
            .h(31)
            .px(8)
            .gap(9)
            .rounded(7)
            .items_center()
            .flex_none()
            .cursor_pointer()
            .text_color(t.foreground)
            .hover((s) => s.bg(t.hover))
            .on_click(() => {
              try { localStorage.setItem("conflictAgent", a.key); } catch {}
              setShared("hub.ghView.conflictAgent", a.key);
              closeOverlay(this.p?.overlay ?? props()?.overlay);
              if (launch && a.run?.length) {
                run("tab.new", {
                  space: launch.space,
                  name: launch.name,
                  folder: launch.folder,
                  argv: a.run,
                  task: launch.task,
                });
              }
            })
            .when(Boolean(a.icon), (ic) => ic.child(agentIcon(a, 14)))
            .child(div().flex_1().min_w(0).truncate().child(a.name))
            .when(selected, (el) => el.child(svg(ICON.check).size(13).flex_none().text_color(t.foreground)));
        })));
  }

  loadDiff(cx) {
    if (this.diffMap || this.diffLoading || !this.p?.repoName || !this.p?.number) return;
    this.diffLoading = true;
    cx.notify();
    const seq = this.seq;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("gh", ["pr", "diff", String(this.p.number), "--repo", this.p.repoName], { cwd: this.p.repo || undefined, timeout: 30_000 });
        if (this.seq !== seq) return;
        if (r.code === 0) this.diffMap = parseDiffByFile(r.stdout || "");
      } finally {
        if (this.seq === seq) {
          this.diffLoading = false;
          cx.notify();
        }
      }
    });
  }

  renderAvatar(author, avatarUrl, gh, size = 34) {
    const rel = avatarUrl ? this.avatars.get(avatarUrl) : null;
    const initial = String(author || "?").charAt(0).toUpperCase();
    const r = Math.round(size / 2);
    if (rel) {
      const inner = Math.max(8, size - 2);
      return div().flex_none().size(size).rounded(r).overflow_hidden()
        .border_1().border_color(gh.borderMuted).bg(gh.surface)
        .flex().items_center().justify_center()
        .child(image(rel).size(inner).rounded(Math.round(inner / 2)).flex_none());
    }
    return div().flex_none().size(size).rounded(r).flex().items_center().justify_center()
      .border_1().border_color(gh.border).bg(gh.raised)
      .text_size(Math.round(size * 0.42)).font_semibold().text_color(gh.fgMuted)
      .child(initial);
  }

  renderReactions(reactions, url, idPrefix, gh) {
    const active = [];
    if (reactions) {
      for (const [key, emoji] of REACTION_MAP) {
        const count = Number(reactions[key] || 0);
        if (count > 0) active.push({ key, emoji, count });
      }
    }
    return h_flex().flex_none().pt(4).gap(6).flex_wrap().items_center()
      .child(
        div().id(`${idPrefix}-rx-add`).size(26).rounded(13).flex().items_center().justify_center()
          .bg(gh.surface).border_1().border_color(gh.border)
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .tooltip("React on GitHub")
          .on_click(() => openUrl(url))
          .child(svg(ICON.smiley).size(14).text_color(gh.fgMuted))
      )
      .children(active.map((r) =>
        h_flex().id(`${idPrefix}-rx-${r.key}`).h(26).px(9).gap(5).items_center().rounded(13)
          .bg(gh.surface).border_1().border_color(gh.border)
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .on_click(() => openUrl(url))
          .child(div().text_size(12.5).child(r.emoji))
          .child(div().text_size(11.5).font_medium().text_color(gh.fgMuted).child(String(r.count)))
      ));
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

  renderCommentCard({ id, author, avatarUrl, badge, isAuthor, actionText = "commented", at, rawBody, parsed, reactions, url, headerExtra, taskTarget = null, collapsible = false }, maxWidth, gh, cx, showAvatar = true) {
    const cardW = showAvatar ? Math.max(300, maxWidth - 48) : maxWidth;
    const copyId = `${id}-cpmd`;
    const isCopied = this.copiedKey === copyId;
    const expandKey = `${this.p?.repoName || ""}#${this.p?.number || ""}:${id}`;
    const estH = collapsible ? estimateBlocksHeight(parsed?.blocks) : 0;
    const isTall = collapsible && estH > 680;
    const isExpanded = !isTall || Boolean(ghExpandedComments.get(expandKey));
    const blockLimit = isTall && !isExpanded ? 8 : null;

    const card = v_flex().id(id).flex_1().min_w(0).rounded(6).border_1()
      .border_color(isAuthor ? gh.authorBorder : gh.border).bg(gh.canvas).overflow_hidden()
      // Card header bar (GitHub Primer comment header)
      .child(h_flex().flex_none().px(16).py(9).gap(8).items_center()
        .bg(isAuthor ? gh.authorHeaderBg : gh.surface)
        .border_b(1).border_color(isAuthor ? gh.authorBorder : gh.border)
        .text_size(13)
        .when(!showAvatar, (el) => el.child(this.renderAvatar(author, avatarUrl, gh, 22)))
        .child(div().font_semibold().text_color(gh.fgStrong).child(author || ""))
        .when(Boolean(headerExtra), (el) => el.child(headerExtra))
        .when(!headerExtra, (el) => el.child(div().text_color(gh.fgMuted).child(`${actionText} ${ago(at)}`)))
        .child(div().flex_1())
        .when(Boolean(badge), (el) => el.child(
          div().px(8).py(1).rounded(12).border_1().border_color(isAuthor ? gh.authorBorder : gh.border)
            .text_size(11).font_medium().text_color(gh.fgMuted).child(badge)
        ))
        .when(Boolean(rawBody), (el) => el.child(
          div().id(copyId).size(24).rounded(5).flex().items_center().justify_center()
            .cursor_pointer().hover((s) => s.bg(gh.hover))
            .tooltip(isCopied ? "Markdown copied!" : "Copy markdown")
            .on_click((_e, cx2) => this.copyWithFeedback(copyId, rawBody, cx2))
            .child(svg(isCopied ? ICON.check : ICON.copy).size(13).text_color(isCopied ? gh.openIcon : gh.fgMuted))
        )))
      // Card body + optional collapse toggle + reactions footer
      .child(v_flex().flex_none().w_full().min_w(0).px(16).py(16).gap(12)
        .child(
          v_flex().w_full().min_w(0).gap(12)
            .when(isTall && !isExpanded, (el) => el.max_h(340).overflow_hidden())
            .children(this.renderBlocks(parsed, cardW - 32, id, gh, cx, taskTarget, blockLimit))
        )
        .when(isTall, (el) => el.child(
          h_flex().w_full().pt(4).border_t(1).border_color(gh.borderSubtle).items_center().justify_center()
            .child(
              div().id(`${id}-exp`).px(12).py(4).rounded(6).bg(gh.surface).border_1().border_color(gh.border)
                .text_size(12).font_medium().text_color(gh.link).cursor_pointer().hover((s) => s.bg(gh.hover))
                .on_click((_e, cx2) => {
                  ghExpandedComments.set(expandKey, !isExpanded);
                  cx2.notify();
                })
                .child(isExpanded ? "Show less" : "Show full comment")
            )
        ))
        .child(this.renderReactions(reactions, url, id, gh)));

    if (!showAvatar) return card;
    return h_flex().id(`${id}-row`).flex_none().w_full().gap(14).items_start()
      .child(div().pt(2).child(this.renderAvatar(author, avatarUrl, gh, 34)))
      .child(card);
  }

  renderThreadCard(th, maxWidth, gh, cx) {
    const collapsed = this.collapsedThreads.has(th.id);
    const mono = settings().font_family ?? "JetBrains Mono";
    const loc = th.subjectType === "file"
      ? "file"
      : th.startLine && th.line && th.startLine !== th.line
        ? `:${th.startLine}–${th.line}`
        : th.line ? `:${th.line}` : "";

    return v_flex().id(th.id).flex_none().w_full().rounded(6).border_1().border_color(gh.border).bg(gh.canvas).overflow_hidden()
      // Collapsible file header
      .child(h_flex().id(`${th.id}-hdr`).flex_none().px(14).py(9).gap(8).items_center().bg(gh.surface)
        .when(!collapsed, (el) => el.border_b(1).border_color(gh.border))
        .cursor_pointer().hover((s) => s.bg(gh.hover))
        .on_click((_e, cx) => {
          if (this.collapsedThreads.has(th.id)) {
            this.collapsedThreads.delete(th.id);
            const ext = String(th.path || "").split(".").pop()?.toLowerCase() || "";
            if (ext && th.hunk?.length) {
              this.requestHighlight(th.hunk.map((r) => r.text).join("\n"), ext, gh.batTheme, cx);
            }
          } else {
            this.collapsedThreads.add(th.id);
          }
          cx.notify();
        })
        .child(div().flex_none().w(12).text_size(11).text_color(gh.fgMuted).child(collapsed ? "▸" : "▾"))
        .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(12).text_color(gh.fgStrong).child(th.path || "File"))
        .when(Boolean(loc), (el) => el.child(div().flex_none().px(6).py(1).rounded(5).bg(gh.codeBg).font_family(mono).text_size(11).text_color(gh.fgMuted).child(loc)))
        .when(th.isOutdated, (el) => el.child(div().flex_none().px(7).py(1).rounded(12).bg(gh.warnBg).border_1().border_color(`${gh.warnFg}66`).text_size(10.5).font_medium().text_color(gh.warnFg).child("Outdated")))
        .when(th.isResolved, (el) => el.child(div().flex_none().px(7).py(1).rounded(12).bg(gh.addBg).border_1().border_color(`${gh.addFg}66`).text_size(10.5).font_medium().text_color(gh.addFg).child("Resolved")))
        .when(collapsed, (el) => el.child(div().flex_none().text_size(11.5).text_color(gh.fgMuted)
          .child(`${th.comments.length} comment${th.comments.length === 1 ? "" : "s"}`))))
      // Diff hunk snippet (with bat syntax highlighting matching GitHub!)
      .when(!collapsed && th.hunk.length > 0, (el) => {
        const ext = String(th.path || "").split(".").pop()?.toLowerCase() || "";
        const hunkCode = th.hunk.map((r) => r.text).join("\n");
        const hi = ext ? getCachedHighlight(hunkCode, ext, gh.batTheme) : null;
        return el.child(
          v_flex().flex_none().w_full().py(4).bg(gh.surface).border_b(1).border_color(gh.border).font_family(mono).text_size(12)
            .children(th.hunk.map((row, ri) => {
              const isAdd = row.kind === "add";
              const isDel = row.kind === "del";
              const spans = hi?.lines?.[ri];
              const codeEl = spans?.length
                ? h_flex().flex_1().min_w(0).overflow_hidden().items_center().children(
                    spans.map((sp) => {
                      let sEl = div().whitespace_nowrap().text_color(sp.color || (isAdd || isDel ? gh.fgStrong : gh.fgMuted));
                      if (sp.bold) sEl = sEl.font_bold();
                      if (sp.italic) sEl = sEl.italic();
                      return sEl.child(sp.text);
                    })
                  )
                : div().flex_1().min_w(0).text_color(isAdd || isDel ? gh.fgStrong : gh.fgMuted).child(row.text || " ");
              return h_flex().id(`${th.id}-hk-${ri}`).w_full().px(10).py(1.5).gap(8).items_start()
                .when(isAdd, (x) => x.bg(gh.addBg))
                .when(isDel, (x) => x.bg(gh.delBg))
                .child(div().flex_none().w(38).text_right().text_size(11).text_color(gh.fgSubtle).child(row.num != null ? String(row.num) : ""))
                .child(div().flex_none().w(10).text_color(isAdd ? gh.addFg : isDel ? gh.delFg : gh.fgMuted).child(row.sign))
                .child(codeEl);
            }))
        );
      })
      // Thread comments (GitHub-style avatar gutter with vertical connector line between replies!)
      .when(!collapsed, (el) => el.child(
        v_flex().flex_none().w_full().pt(14).pb(6).children(th.comments.map((c, ci) => {
          const isLast = ci === th.comments.length - 1;
          return h_flex().id(c.id).flex_none().w_full().px(16).gap(12).items_stretch()
            .child(v_flex().flex_none().w(28).items_center()
              .child(this.renderAvatar(c.author, c.avatarUrl, gh, 28))
              .when(!isLast, (l) => l.child(
                div().flex_1().w(2).my(4).bg(gh.borderMuted)
              )))
            .child(v_flex().flex_1().min_w(0).pb(isLast ? 10 : 18).gap(8)
              .child(h_flex().w_full().h(28).gap(8).items_center().text_size(13)
                .child(div().font_semibold().text_color(gh.fgStrong).child(c.author))
                .child(div().text_size(12.5).text_color(gh.fgMuted).child(ago(c.at)))
                .child(div().flex_1())
                .when(Boolean(c.badge), (b) => b.child(
                  div().px(8).py(1).rounded(12).border_1().border_color(gh.border)
                    .text_size(11).font_medium().text_color(gh.fgMuted).child(c.badge)
                )))
              .when(c.parsed.blocks.length > 0, (b) => b.child(
                v_flex().flex_none().w_full().min_w(0).gap(10).children(
                  this.renderBlocks(c.parsed, maxWidth - 72, c.id, gh, cx, c.dbId && this.p?.repoName ? {
                    endpoint: `repos/${this.p.repoName}/pulls/comments/${c.dbId}`,
                    method: "PATCH",
                    bodyHtml: c.bodyHtml,
                    getBody: () => c.rawBody,
                    getParsed: () => c.parsed,
                    setBody: (nextBody, nextParsed) => { c.rawBody = nextBody; c.parsed = nextParsed; },
                  } : null)
                )
              ))
              .child(this.renderReactions(c.reactions, c.url, c.id, gh)));
        }))
      ));
  }

  renderCommitStatusIcon(statusState, gh) {
    if (!statusState) return null;
    const s = String(statusState).toUpperCase();
    if (s === "SUCCESS") return div().flex_none().text_size(12).font_bold().text_color(gh.addFg).tooltip("Checks passed").child("✓");
    if (s === "FAILURE" || s === "ERROR") return div().flex_none().text_size(12).font_bold().text_color(gh.delFg).tooltip("Checks failed").child("✗");
    if (s === "PENDING" || s === "EXPECTED") return div().flex_none().text_size(11).text_color(gh.warnFg).tooltip("Checks pending").child("●");
    return null;
  }

  renderCommitAvatars(authors, gh, size = 18) {
    const list = (authors ?? []).slice(0, 3);
    if (!list.length) return null;
    return h_flex().flex_none().gap(3).items_center()
      .children(list.map((a) => this.renderAvatar(a.login || a.name, a.avatarUrl, gh, size)));
  }

  renderStackEvent(ev, showAvatars, gh) {
    const iconColPad = showAvatars ? 51 : 11;
    const repoName = this.p?.repoName || "";
    const verb = ev.action === "removed"
      ? "removed this pull request from"
      : "added this pull request to";
    const stackUrl = ev.stackNumber && repoName
      ? `https://github.com/${repoName}/stacks/${ev.stackNumber}`
      : "";
    return h_flex().id(ev.id).flex_none().w_full().pl(iconColPad).pr(4).py(4).gap(10).items_center()
      .child(div().flex_none().size(28).rounded(14).bg(gh.raised).border_1().border_color(gh.borderMuted)
        .flex().items_center().justify_center()
        .child(svg(ICON.stack).size(14).text_color(gh.fgMuted)))
      .child(h_flex().flex_1().min_w(0).gap(6).items_center().flex_wrap().text_size(13).text_color(gh.fgMuted)
        .child(this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20))
        .child(div().font_semibold().text_color(gh.fgStrong)
          .cursor_pointer().hover((s) => s.text_color(gh.link).underline())
          .on_click(() => openUrl(`https://github.com/${ev.actor}`))
          .child(ev.actor))
        .child(div().child(verb))
        .when(Boolean(ev.stackNumber), (el) => el.child(
          div().font_medium().text_color(gh.fg).underline()
            .when(Boolean(stackUrl), (u) => u.cursor_pointer().hover((s) => s.text_color(gh.link))
              .on_click(() => openUrl(stackUrl)))
            .child(`stack #${ev.stackNumber}`)
        ))
        .when(!ev.stackNumber, (el) => el.child(div().child("a stack")))
        .when(Boolean(ev.at), (el) => el.child(div().child(ago(ev.at)))));
  }

  renderCommitGroup(group, showAvatars, gh, mono, cx) {
    const commits = group.commits ?? [];
    if (!commits.length) return div();
    const authorNames = [];
    const seenAuthors = new Set();
    for (const cm of commits) {
      const a0 = cm.authors?.[0];
      const name = a0?.login || a0?.name || "unknown";
      if (!seenAuthors.has(name)) {
        seenAuthors.add(name);
        authorNames.push(name);
      }
    }
    const primaryAuthor = authorNames[0] || "unknown";
    const othersSuffix = authorNames.length > 1 ? " and others" : "";
    const countLabel = `${commits.length} commit${commits.length === 1 ? "" : "s"}`;
    const railPad = showAvatars ? 64 : 24;
    const iconColPad = showAvatars ? 51 : 11;
    const commitIconPad = showAvatars ? 57 : 17;
    const groupExpanded = this.expandedCommitGroups.has(group.id);
    const toggleGroup = (cx2) => {
      if (this.expandedCommitGroups.has(group.id)) this.expandedCommitGroups.delete(group.id);
      else this.expandedCommitGroups.add(group.id);
      cx2.notify();
    };

    return v_flex().id(group.id).flex_none().w_full()
      // Header row aligned with vertical timeline rail (click to expand/collapse)
      .child(h_flex().id(`${group.id}-hdr`).w_full().pl(iconColPad).pr(4).py(4).gap(10).items_center().cursor_pointer()
        .on_click((_e, cx2) => toggleGroup(cx2))
        .child(div().flex_none().size(28).rounded(14).bg(gh.raised).border_1().border_color(gh.borderMuted)
          .flex().items_center().justify_center()
          .child(svg(ICON.repoPush).size(14).text_color(gh.fgMuted)))
        .child(h_flex().flex_1().min_w(0).gap(5).items_center().flex_wrap().text_size(13).text_color(gh.fgMuted)
          .child(div().font_semibold().text_color(gh.fgStrong).child(primaryAuthor))
          .when(Boolean(othersSuffix), (el) => el.child(div().child(othersSuffix)))
          .child(div().child(`added ${countLabel}`))
          .when(Boolean(group.at), (el) => el.child(div().child(ago(group.at)))))
        .child(h_flex().id(`${group.id}-toggle`).flex_none().px(8).h(24).gap(5).items_center().rounded(6)
          .bg(gh.raised).border_1().border_color(gh.border)
          .cursor_pointer().hover((s) => s.bg(gh.hover).text_color(gh.fgStrong))
          .text_size(11.5).font_medium().text_color(gh.fgMuted)
          .child(div().text_size(10).child(groupExpanded ? "▾" : "▸"))
          .child(groupExpanded ? "Hide commits" : "Show commits")))
      // Commit rows (collapsed by default)
      .when(groupExpanded, (el) => el.children(commits.map((cm, ci) => {
        const copyId = `cm-cp-${cm.oid}`;
        const isCopied = this.copiedKey === copyId;
        const isExpanded = this.expandedCommits.has(cm.oid);
        const statusEl = this.renderCommitStatusIcon(cm.statusState, gh);
        const avatarsEl = this.renderCommitAvatars(cm.authors, gh, 18);
        return v_flex().id(`${group.id}-c${ci}`).flex_none().w_full()
          .child(div().flex_none().w_full().pl(railPad).h(6).child(div().w(2).h_full().bg(gh.borderMuted)))
          .child(h_flex().w_full().pl(commitIconPad).pr(4).py(3).gap(10).items_center()
            .child(div().flex_none().w(16).flex().items_center().justify_center()
              .child(svg(ICON.commit).size(15).text_color(gh.fgMuted)))
            .when(Boolean(avatarsEl), (el) => el.child(avatarsEl))
            .child(h_flex().flex_1().min_w(0).gap(6).items_center()
              .child(div().id(`${group.id}-msg-${ci}`).min_w(0).truncate()
                .font_family(mono).text_size(12.5).text_color(gh.fgMuted)
                .cursor_pointer().hover((s) => s.text_color(gh.link).underline())
                .tooltip(cm.headline)
                .on_click(() => openUrl(cm.url))
                .child(cm.headline))
              .when(Boolean(cm.body), (el) => el.child(
                div().id(`${group.id}-more-${ci}`).flex_none().px(5).py(0.5).rounded(4)
                  .bg(gh.raised).border_1().border_color(gh.borderMuted)
                  .text_size(10.5).font_semibold().text_color(gh.fgMuted)
                  .cursor_pointer().hover((s) => s.bg(gh.hover).text_color(gh.fgStrong))
                  .tooltip(isExpanded ? "Hide commit details" : "Show commit details")
                  .on_click((_e, cx2) => {
                    if (this.expandedCommits.has(cm.oid)) this.expandedCommits.delete(cm.oid);
                    else this.expandedCommits.add(cm.oid);
                    cx2.notify();
                  })
                  .child("…")
              )))
            .child(h_flex().flex_none().gap(6).items_center()
              .when(Boolean(statusEl), (el) => el.child(statusEl))
              .child(div().id(copyId).size(22).rounded(5).flex().items_center().justify_center()
                .cursor_pointer().hover((s) => s.bg(gh.hover))
                .tooltip(isCopied ? "SHA copied!" : `Copy full SHA: ${cm.oid}`)
                .on_click((_e, cx2) => this.copyWithFeedback(copyId, cm.oid, cx2))
                .child(svg(isCopied ? ICON.check : ICON.copy).size(12).text_color(isCopied ? gh.openIcon : gh.fgMuted)))
              .child(div().id(`${group.id}-sha-${ci}`).flex_none().font_family(mono).text_size(12).text_color(gh.fgMuted)
                .cursor_pointer().hover((s) => s.text_color(gh.link).underline())
                .tooltip(`Open commit ${cm.shortOid} on GitHub`)
                .on_click(() => openUrl(cm.url))
                .child(cm.shortOid))))
          .when(isExpanded && Boolean(cm.body), (el) => el.child(
            div().w_full().pl(showAvatars ? 84 : 44).pr(4).pt(4).pb(2)
              .child(div().w_full().px(12).py(8).rounded(6).bg(gh.surface).border_1().border_color(gh.borderMuted)
                .font_family(mono).text_size(12).line_height(1.45).text_color(gh.fgMuted)
                .child(cm.body))
          ));
      })));
  }

  renderCommitsTab(gh, cx) {
    const commits = this.commits ?? [];
    const mono = settings().font_family ?? "JetBrains Mono";
    if (!commits.length) return div().p(24).text_color(gh.fgMuted).child("No commits");

    // Group commits by date preserving chronological order
    const dayGroups = [];
    for (const cm of commits) {
      const label = formatCommitDate(cm.committedDate || cm.at);
      const prev = dayGroups[dayGroups.length - 1];
      if (prev && prev.label === label) prev.commits.push(cm);
      else dayGroups.push({ label, commits: [cm] });
    }

    return v_flex().flex_none().w_full().max_w(1012).gap(16)
      .when(this.commitsTotalCount > commits.length, (el) => el.child(
        div().px(12).py(8).rounded(6).bg(gh.surface).border_1().border_color(gh.borderMuted)
          .text_size(12).text_color(gh.fgMuted)
          .child(`Showing first ${commits.length} of ${this.commitsTotalCount} commits (open in browser to view all).`)
      ))
      .children(dayGroups.map((dg, gi) =>
        v_flex().id(`cmday-${gi}`).flex_none().w_full().gap(8)
          .child(h_flex().gap(8).items_center().text_size(13).text_color(gh.fgMuted)
            .child(svg(ICON.commit).size(15).text_color(gh.fgMuted))
            .child(div().font_medium().child(`Commits on ${dg.label}`)))
          .child(v_flex().flex_none().w_full().rounded(6).border_1().border_color(gh.border).bg(gh.canvas).overflow_hidden()
            .children(dg.commits.map((cm, ci) => {
              const copyId = `cmtab-cp-${cm.oid}`;
              const isCopied = this.copiedKey === copyId;
              const isExpanded = this.expandedCommits.has(`tab:${cm.oid}`);
              const statusEl = this.renderCommitStatusIcon(cm.statusState, gh);
              const avatarsEl = this.renderCommitAvatars(cm.authors, gh, 20);
              const authorLabel = (cm.authors ?? []).map((a) => a.login || a.name).filter(Boolean).join(", ") || "unknown";
              return v_flex().id(`cmtab-${gi}-${ci}`).flex_none().w_full().px(16).py(12).gap(6)
                .when(ci > 0, (el) => el.border_t(1).border_color(gh.borderMuted))
                .hover((s) => s.bg(`${gh.surface}80`))
                .child(h_flex().w_full().gap(10).items_center()
                  .child(v_flex().flex_1().min_w(0).gap(4)
                    .child(h_flex().w_full().gap(8).items_center()
                      .child(div().id(`cmtab-hl-${gi}-${ci}`).min_w(0).truncate()
                        .text_size(13.5).font_semibold().text_color(gh.fgStrong)
                        .cursor_pointer().hover((s) => s.text_color(gh.link).underline())
                        .on_click(() => openUrl(cm.url))
                        .child(cm.headline))
                      .when(Boolean(cm.body), (el) => el.child(
                        div().id(`cmtab-more-${gi}-${ci}`).flex_none().px(6).py(1).rounded(4)
                          .bg(gh.raised).border_1().border_color(gh.borderMuted)
                          .text_size(10.5).font_semibold().text_color(gh.fgMuted)
                          .cursor_pointer().hover((s) => s.bg(gh.hover).text_color(gh.fgStrong))
                          .on_click((_e, cx2) => {
                            const k = `tab:${cm.oid}`;
                            if (this.expandedCommits.has(k)) this.expandedCommits.delete(k);
                            else this.expandedCommits.add(k);
                            cx2.notify();
                          })
                          .child("…")
                      )))
                    .child(h_flex().gap(6).items_center().text_size(12).text_color(gh.fgMuted)
                      .when(Boolean(avatarsEl), (el) => el.child(avatarsEl))
                      .child(div().font_semibold().text_color(gh.fg).child(authorLabel))
                      .when(Boolean(cm.at), (el) => el.child(div().child(`committed ${ago(cm.at)}`)))))
                  .child(h_flex().flex_none().gap(6).items_center()
                    .when(Boolean(statusEl), (el) => el.child(statusEl))
                    .child(h_flex().flex_none().rounded(6).border_1().border_color(gh.border).bg(gh.raised).overflow_hidden()
                      .child(div().id(copyId).px(7).h(26).flex().items_center().justify_center()
                        .cursor_pointer().hover((s) => s.bg(gh.hover))
                        .tooltip(isCopied ? "SHA copied!" : `Copy full SHA: ${cm.oid}`)
                        .on_click((_e, cx2) => this.copyWithFeedback(copyId, cm.oid, cx2))
                        .child(svg(isCopied ? ICON.check : ICON.copy).size(12).text_color(isCopied ? gh.openIcon : gh.fgMuted)))
                      .child(div().id(`cmtab-sha-${gi}-${ci}`).px(8).h(26).flex().items_center().justify_center()
                        .border_l(1).border_color(gh.border)
                        .font_family(mono).text_size(12).text_color(gh.link)
                        .cursor_pointer().hover((s) => s.bg(gh.hover))
                        .on_click(() => openUrl(cm.url))
                        .child(cm.shortOid)))))
                .when(isExpanded && Boolean(cm.body), (el) => el.child(
                  div().mt(4).px(12).py(8).rounded(6).bg(gh.surface).border_1().border_color(gh.borderMuted)
                    .font_family(mono).text_size(12).line_height(1.45).text_color(gh.fgMuted)
                    .child(cm.body)
                ));
            })))
      ));
  }

  renderMergeBox(gh, mono, showAvatars, checks, failedChecks, pendingChecks, cx) {
    if (!this.pr) return null;
    const state = String(this.pr.state || (this.issue?.state || "open")).toUpperCase();
    const isDraft = Boolean(this.pr.isDraft);
    const baseRef = this.pr.baseRefName || "main";
    const headRef = this.pr.headRefName || "";
    const mergeable = String(this.prMeta?.mergeable || this.pr.mergeable || "UNKNOWN").toUpperCase();
    const mergeStateStatus = String(this.prMeta?.mergeStateStatus || this.pr.mergeStateStatus || "UNKNOWN").toUpperCase();
    const reviewDecision = String(this.pr.reviewDecision || "").toUpperCase();
    const viewerPermission = String(this.repoMergeMeta?.viewerPermission || "").toUpperCase();
    const hasWriteAccess = !viewerPermission || !["READ", "NONE"].includes(viewerPermission);
    const isAdmin = viewerPermission === "ADMIN";
    const hasConflicts = mergeable === "CONFLICTING" || mergeStateStatus === "DIRTY";
    const isUnknown = mergeable === "UNKNOWN" && !hasConflicts;
    const isBehind = mergeStateStatus === "BEHIND";
    const isBlocked = mergeStateStatus === "BLOCKED";
    const isUnstable = mergeStateStatus === "UNSTABLE";
    const stack = this.prStack;
    const isInStack = Boolean(stack?.entries?.length);
    const currentNum = Number(this.p?.number || 0);
    const downstackAll = isInStack ? stack.entries.filter((e) => e.position <= stack.position) : [];
    const downstackOpen = downstackAll.filter((e) => e.state === "OPEN");
    const stackVisuals = isInStack ? stack.entries.map((e) => ({ entry: e, vis: this.getStackEntryVisual(e, gh) })) : [];
    const downstackBlocked = isInStack && (
      isDraft || hasConflicts || isBlocked || failedChecks.length > 0 || reviewDecision === "CHANGES_REQUESTED" || reviewDecision === "REVIEW_REQUIRED"
      || downstackAll.some((e) => this.getStackEntryVisual(e, gh).blocksMerge)
    );
    const downstackChecking = isInStack && !downstackBlocked && (
      isUnknown || downstackAll.some((e) => this.getStackEntryVisual(e, gh).checkingMerge)
    );
    const stackReadyClean = isInStack && state === "OPEN" && !downstackBlocked && !downstackChecking && downstackOpen.length > 0;

    const isReadyClean = isInStack
      ? stackReadyClean
      : (state === "OPEN" && !isDraft && mergeable === "MERGEABLE" && !hasConflicts && !isBlocked && failedChecks.length === 0 && reviewDecision !== "CHANGES_REQUESTED");

    const allowedMethods = this.getAllowedMergeMethods();
    const activeMethod = allowedMethods.find((m) => m.id === this.mergeMethod) ?? allowedMethods[0];
    const canMerge = isInStack
      ? (stackReadyClean && !this.merging && hasWriteAccess)
      : (state === "OPEN" && !isDraft && !hasConflicts && !isUnknown && !this.merging && hasWriteAccess && (!isBlocked || this.mergeAdminBypass));

    const gutterBg = state === "MERGED" ? gh.mergedBg
      : state === "CLOSED" ? gh.closedBg
      : isDraft ? gh.draftBg
      : hasConflicts ? gh.closedBg
      : isReadyClean ? gh.openBg
      : gh.raised;
    const gutterIcon = state === "CLOSED" ? ICON.prClosed
      : isDraft ? ICON.prDraft
      : hasConflicts ? ICON.alert
      : ICON.prMerged;
    const gutterIconFg = (state === "MERGED" || state === "CLOSED" || isDraft || hasConflicts || isReadyClean) ? "#ffffff" : gh.fgMuted;

    const cardBorder = state === "MERGED" ? gh.mergedBg
      : state === "CLOSED" ? gh.border
      : hasConflicts ? gh.delFg
      : isReadyClean ? gh.openBg
      : gh.border;

    const statusBadge = (bg, iconPath, iconColor, borderColor = null) =>
      div().flex_none().size(28).rounded(14).bg(bg)
        .when(Boolean(borderColor), (el) => el.border_1().border_color(borderColor))
        .flex().items_center().justify_center()
        .child(svg(iconPath).size(15).text_color(iconColor));

    const rows = [];

    // 1. Review decision row (OPEN PRs when branch protection / reviews apply)
    if (state === "OPEN" && reviewDecision) {
      const rv = reviewDecision === "APPROVED"
        ? { bg: gh.openBg, icon: ICON.check, fg: "#ffffff", title: "Changes approved", sub: "Reviewers approved these changes." }
        : reviewDecision === "CHANGES_REQUESTED"
          ? { bg: gh.closedBg, icon: ICON.x, fg: "#ffffff", title: "Changes requested", sub: "Reviewers requested changes before merging." }
          : { bg: gh.raised, icon: ICON.alert, fg: gh.warnFg, border: gh.border, title: "Review required", sub: "At least 1 approving review is required by reviewers with write access." };
      rows.push(
        h_flex().id("ghv-mb-review").w_full().px(16).py(12).gap(12).items_center()
          .child(statusBadge(rv.bg, rv.icon, rv.fg, rv.border))
          .child(v_flex().flex_1().min_w(0).gap(2)
            .child(div().text_size(13.5).font_semibold().text_color(gh.fgStrong).child(rv.title))
            .child(div().text_size(12.5).text_color(gh.fgMuted).child(rv.sub)))
      );
    }

    // 2. CI checks row (expandable, integrated into merge box like GitHub)
    if (checks.length > 0) {
      const chkTitle = failedChecks.length
        ? `${failedChecks.length} of ${checks.length} checks failed`
        : pendingChecks.length
          ? `${pendingChecks.length} of ${checks.length} checks in progress`
          : `All ${checks.length} checks have passed`;
      const chkSub = failedChecks.length
        ? `${failedChecks.length} failing, ${checks.length - failedChecks.length - pendingChecks.length} successful`
        : pendingChecks.length
          ? `${pendingChecks.length} pending, ${checks.length - failedChecks.length - pendingChecks.length} successful`
          : `${checks.length} successful check${checks.length === 1 ? "" : "s"}`;
      rows.push(
        v_flex().id("ghv-mb-checks").w_full()
          .child(h_flex().id("ghv-checks-toggle").w_full().px(16).py(12).gap(12).items_center()
            .cursor_pointer().hover((s) => s.bg(gh.surface))
            .on_click((_e, cx2) => { this.showChecks = !this.showChecks; cx2.notify(); })
            .child(failedChecks.length
              ? statusBadge(gh.closedBg, ICON.x, "#ffffff")
              : pendingChecks.length
                ? div().flex_none().size(28).rounded(14).bg(gh.warnBg).border_1().border_color(`${gh.warnFg}66`)
                    .flex().items_center().justify_center()
                    .child(div().size(10).rounded(5).bg(gh.warnFg))
                : statusBadge(gh.openBg, ICON.check, "#ffffff"))
            .child(v_flex().flex_1().min_w(0).gap(2)
              .child(div().text_size(13.5).font_semibold().text_color(gh.fgStrong).child(chkTitle))
              .child(div().text_size(12.5).text_color(gh.fgMuted).child(chkSub)))
            .child(div().flex_none().text_size(12).font_medium().text_color(gh.link)
              .child(this.showChecks ? "Hide all checks" : "Show all checks")))
          .when(this.showChecks, (list) => list.child(
            v_flex().w_full().border_t(1).border_color(gh.borderSubtle).bg(gh.surface).children(
              checks.map((c, ci) => {
                const res = (c.conclusion || c.state || "").toUpperCase();
                const bad = ["FAILURE", "CANCELLED", "TIMED_OUT", "ERROR"].includes(res);
                const pend = (c.__typename === "CheckRun" && (c.status || "").toUpperCase() !== "COMPLETED") || res === "PENDING";
                const url = c.detailsUrl || c.targetUrl;
                return h_flex().id(`chk-${ci}`).px(16).py(8).gap(10).items_center().text_size(12.5)
                  .when(ci > 0, (x) => x.border_t(1).border_color(gh.borderSubtle))
                  .when(Boolean(url), (u) => u.cursor_pointer().hover((s) => s.bg(gh.hover)).on_click(() => openUrl(url)))
                  .child(div().w(14).font_bold().text_color(bad ? gh.delFg : pend ? gh.warnFg : gh.addFg).child(bad ? "✗" : pend ? "●" : "✓"))
                  .child(div().flex_1().min_w(0).truncate().text_color(gh.fgStrong).child(c.name || c.context || "check"))
                  .child(div().text_size(11.5).text_color(gh.fgMuted).child((c.conclusion || c.status || c.state || "").toLowerCase()));
              })
            )
          ))
      );
    }

    // 3. Draft notice row
    if (state === "OPEN" && isDraft) {
      rows.push(
        h_flex().id("ghv-mb-draft").w_full().px(16).py(12).gap(12).items_center()
          .child(statusBadge(gh.draftBg, ICON.prDraft, "#ffffff"))
          .child(v_flex().flex_1().min_w(0).gap(2)
            .child(div().text_size(13.5).font_semibold().text_color(gh.fgStrong).child("This pull request is still a work in progress"))
            .child(div().text_size(12.5).text_color(gh.fgMuted).child("Draft pull requests cannot be merged.")))
          .when(hasWriteAccess, (el) => el.child(
            div().id("ghv-mb-ready").flex_none().px(12).py(6).rounded(6)
              .bg(gh.raised).border_1().border_color(gh.border)
              .text_size(12.5).font_semibold().text_color(gh.fg)
              .when(!this.markingReady, (b) => b.cursor_pointer().hover((s) => s.bg(gh.hover)).on_click((_e, cx2) => this.markReadyForReview(cx2)))
              .when(this.markingReady, (b) => b.opacity(0.6))
              .child(this.markingReady ? "Updating…" : "Ready for review")
          ))
      );
    }

    // 4. Mergeability / Conflicts status row (OPEN) or Merged/Closed status row
    if (state === "OPEN") {
      if (hasConflicts) {
        const resolveBtn = this.renderResolveConflictButton("ghv-mb", gh, cx, false);
        const allConflictFiles = this.conflictFiles ?? [];
        const maxInlineFiles = 8;
        const visibleConflictFiles = this.showAllConflictFiles
          ? allConflictFiles
          : allConflictFiles.slice(0, maxInlineFiles);
        const hiddenConflictCount = Math.max(0, allConflictFiles.length - visibleConflictFiles.length);
        const prFileSet = new Set((this.pr?.files ?? []).map((f) => f.path));

        rows.push(
          v_flex().id("ghv-mb-conflict").w_full()
            .child(h_flex().w_full().px(16).py(12).gap(12).items_start()
              .child(div().pt(2).child(statusBadge(gh.closedBg, ICON.x, "#ffffff")))
              .child(v_flex().flex_1().min_w(0).gap(2)
                .child(div().text_size(13.5).font_semibold().text_color(gh.fgStrong).child("This branch has conflicts that must be resolved"))
                .child(div().text_size(12.5).text_color(gh.fgMuted).child(`Resolve conflicts before merging into ${baseRef}.`))
                .when(this.conflictFilesLoading, (el) => el.child(
                  div().pt(6).text_size(12).text_color(gh.fgSubtle).child("Checking conflicting files…")
                ))
                .when(!this.conflictFilesLoading && visibleConflictFiles.length > 0, (el) => el.child(
                  v_flex().pt(8).gap(5)
                    .children(visibleConflictFiles.map((filePath, ci) => {
                      const inPrFiles = prFileSet.has(filePath);
                      const copyKey = `cf-${ci}`;
                      const isCopied = this.copiedKey === copyKey;
                      return h_flex().id(`ghv-cf-${ci}`).gap(7).items_center().cursor_pointer()
                        .tooltip(isCopied ? "Path copied!" : inPrFiles ? "Open in Files changed" : "Copy file path")
                        .on_click((_e, cx2) => {
                          if (inPrFiles) {
                            this.tab = "files";
                            this.openFiles.add(filePath);
                            this.loadDiff(cx2);
                            cx2.notify();
                          } else {
                            this.copyWithFeedback(copyKey, filePath, cx2);
                          }
                        })
                        .child(svg(ICON.file).size(14).flex_none().text_color(gh.fgMuted))
                        .child(div().min_w(0).truncate().font_family(mono).text_size(12.5).text_color(gh.fg)
                          .hover((s) => s.text_color(gh.link).underline())
                          .child(filePath));
                    }))
                    .when(hiddenConflictCount > 0 || (this.showAllConflictFiles && allConflictFiles.length > maxInlineFiles), (more) => more.child(
                      div().id("ghv-cf-more").pt(2).text_size(12).font_medium().text_color(gh.link)
                        .cursor_pointer().hover((s) => s.underline())
                        .on_click((_e, cx2) => {
                          this.showAllConflictFiles = !this.showAllConflictFiles;
                          cx2.notify();
                        })
                        .child(this.showAllConflictFiles
                          ? "Show fewer conflicting files"
                          : `Show ${hiddenConflictCount} more conflicting file${hiddenConflictCount === 1 ? "" : "s"}`)
                    ))
                )))
              .when(Boolean(resolveBtn), (el) => el.child(resolveBtn)))
        );
      } else if (!isInStack && isUnknown) {
        rows.push(
          h_flex().id("ghv-mb-checking").w_full().px(16).py(12).gap(12).items_center()
            .child(div().flex_none().size(28).rounded(14).bg(gh.warnBg).border_1().border_color(`${gh.warnFg}66`)
              .flex().items_center().justify_center()
              .child(div().size(10).rounded(5).bg(gh.warnFg)))
            .child(v_flex().flex_1().min_w(0).gap(2)
              .child(div().text_size(13.5).font_semibold().text_color(gh.fgStrong).child("Checking for ability to merge automatically…"))
              .child(div().text_size(12.5).text_color(gh.fgMuted).child("Hang in there while we check the branch's status.")))
        );
      } else if (!isInStack) {
        const sub = isBehind
          ? `This branch is out-of-date with ${baseRef}.`
          : isBlocked
            ? "Merging is blocked by branch protection rules."
            : isUnstable
              ? "Merging can be performed automatically, though some checks did not succeed."
              : "Merging can be performed automatically.";
        rows.push(
          h_flex().id("ghv-mb-clean").w_full().px(16).py(12).gap(12).items_center()
            .child(statusBadge(gh.openBg, ICON.check, "#ffffff"))
            .child(v_flex().flex_1().min_w(0).gap(2)
              .child(div().text_size(13.5).font_semibold().text_color(gh.fgStrong).child("No conflicts with base branch"))
              .child(div().text_size(12.5).text_color(gh.fgMuted).child(sub)))
            .when(isBehind && Boolean(this.prMeta?.viewerCanUpdateBranch), (el) => el.child(
              div().id("ghv-mb-update").flex_none().px(12).py(6).rounded(6)
                .bg(gh.raised).border_1().border_color(gh.border)
                .text_size(12.5).font_semibold().text_color(gh.fg)
                .when(!this.updatingBranch, (b) => b.cursor_pointer().hover((s) => s.bg(gh.hover)).on_click((_e, cx2) => this.updatePrBranch(cx2)))
                .when(this.updatingBranch, (b) => b.opacity(0.6))
                .child(this.updatingBranch ? "Updating…" : "Update branch")
            ))
        );
      }
    } else if (state === "MERGED") {
      const mergedBy = this.prMeta?.mergedBy?.login || this.pr?.mergedBy?.login || "";
      const mergedAt = this.prMeta?.mergedAt || this.pr?.mergedAt || "";
      rows.push(
        h_flex().id("ghv-mb-merged").w_full().px(16).py(14).gap(12).items_center()
          .child(statusBadge(gh.mergedBg, ICON.prMerged, "#ffffff"))
          .child(v_flex().flex_1().min_w(0).gap(2)
            .child(div().text_size(13.5).font_semibold().text_color(gh.fgStrong).child("Pull request successfully merged and closed"))
            .child(div().text_size(12.5).text_color(gh.fgMuted).child(
              `Merged${mergedBy ? ` by ${mergedBy}` : ""}${mergedAt ? ` ${ago(mergedAt)}` : ""} into ${baseRef}.`
            )))
      );
    } else if (state === "CLOSED") {
      rows.push(
        h_flex().id("ghv-mb-closed").w_full().px(16).py(14).gap(12).items_center()
          .child(statusBadge(gh.closedBg, ICON.prClosed, "#ffffff"))
          .child(v_flex().flex_1().min_w(0).gap(2)
            .child(div().text_size(13.5).font_semibold().text_color(gh.fgStrong).child("Closed with unmerged commits"))
            .child(div().text_size(12.5).text_color(gh.fgMuted).child("This pull request is closed.")))
      );
    }

    // 4b. Stacked PRs status & stack tree row (GitHub native Stacks)
    if (isInStack) {
      const orderedStack = [...stackVisuals].sort((a, b) => b.entry.position - a.entry.position);
      const repoName = this.p?.repoName || "";
      const stackUrl = stack.number && repoName ? `https://github.com/${repoName}/stacks/${stack.number}` : "";
      const stHeader = state !== "OPEN"
        ? {
            badge: statusBadge(state === "MERGED" ? gh.mergedBg : gh.raised, ICON.stack, state === "MERGED" ? "#ffffff" : gh.fgMuted, state === "MERGED" ? null : gh.border),
            title: stack.number ? `Stack #${stack.number}` : "Pull request stack",
            sub: `${stack.size} pull request${stack.size === 1 ? "" : "s"} targeting ${stack.baseRefName}.`,
          }
        : downstackBlocked
          ? {
              badge: statusBadge(gh.closedBg, ICON.stack, "#ffffff"),
              title: "Unable to merge as a stack",
              sub: "Some of the pull requests in this stack cannot be merged.",
            }
          : downstackChecking
            ? {
                badge: div().flex_none().size(28).rounded(14).bg(gh.warnBg).border_1().border_color(`${gh.warnFg}66`)
                  .flex().items_center().justify_center()
                  .child(svg(ICON.stack).size(15).text_color(gh.warnFg)),
                title: "Checking stack mergeability…",
                sub: "Hang in there while we check the pull requests in this stack.",
              }
            : {
                badge: statusBadge(gh.openBg, ICON.stack, "#ffffff"),
                title: "Ready to merge as a stack",
                sub: downstackOpen.length === stack.size
                  ? `All ${downstackOpen.length} pull request${downstackOpen.length === 1 ? "" : "s"} in this stack can be merged.`
                  : `${downstackOpen.length} pull request${downstackOpen.length === 1 ? "" : "s"} up to #${currentNum} can be merged as a stack.`,
              };

      rows.push(
        v_flex().id("ghv-mb-stack").w_full()
          .child(h_flex().id("ghv-mb-stack-toggle").w_full().px(16).py(12).gap(12).items_center()
            .cursor_pointer().hover((s) => s.bg(gh.surface))
            .on_click((_e, cx2) => { this.stackExpanded = !this.stackExpanded; cx2.notify(); })
            .child(stHeader.badge)
            .child(v_flex().flex_1().min_w(0).gap(2)
              .child(div().text_size(13.5).font_semibold().text_color(gh.fgStrong).child(stHeader.title))
              .child(div().text_size(12.5).text_color(gh.fgMuted).child(stHeader.sub)))
            .when(state === "OPEN" && isBehind && Boolean(this.prMeta?.viewerCanUpdateBranch), (el) => el.child(
              div().id("ghv-mb-update").flex_none().px(12).py(6).rounded(6)
                .bg(gh.raised).border_1().border_color(gh.border)
                .text_size(12.5).font_semibold().text_color(gh.fg)
                .when(!this.updatingBranch, (b) => b.cursor_pointer().hover((s) => s.bg(gh.hover))
                  .on_click((e, cx2) => { cx2.stop_propagation(); this.updatePrBranch(cx2); }))
                .when(this.updatingBranch, (b) => b.opacity(0.6))
                .child(this.updatingBranch ? "Updating…" : "Update branch")
            ))
            .child(div().flex_none().size(24).rounded(4).flex().items_center().justify_center()
              .child(svg(this.stackExpanded ? ICON.chevronDown : ICON.chevronUp).size(14).text_color(gh.fgMuted))))
          .when(this.stackExpanded, (body) => body.child(
            v_flex().w_full().px(16).pb(14).gap(8)
              .when(Boolean(stack.number), (lbl) => lbl.child(
                div().id("ghv-mb-stack-link").text_size(12).font_medium().text_color(gh.fgMuted).underline()
                  .when(Boolean(stackUrl), (u) => u.cursor_pointer().hover((s) => s.text_color(gh.link))
                    .on_click(() => openUrl(stackUrl)))
                  .child(`Stack #${stack.number}`)
              ))
              .child(v_flex().w_full().rounded(6).border_1().border_color(gh.borderMuted).bg(gh.canvas).overflow_hidden()
                .children(orderedStack.map(({ entry, vis }) => {
                  const isCur = entry.number === currentNum;
                  const inMergeRange = entry.position <= stack.position && entry.state === "OPEN";
                  return h_flex().id(`ghv-st-${entry.number}`).w_full().items_stretch()
                    .border_l(3).border_color(isCur ? gh.accent : "#00000000")
                    .when(isCur, (el) => el.bg(gh.surface))
                    .when(!isCur, (el) => el.cursor_pointer().hover((s) => s.bg(gh.hover))
                      .on_click(() => openGhTab("pr", {
                        repoName,
                        repo: this.p?.repo || null,
                        number: entry.number,
                        title: entry.title,
                        url: entry.url,
                      })))
                    // Vertical stack rail (icon + connector line to lower PR / base branch)
                    .child(v_flex().flex_none().w(34).pt(10).items_center()
                      .child(svg(vis.icon).size(15).flex_none().text_color(vis.iconColor))
                      .child(div().flex_1().w(1.5).mt(4).bg(gh.borderMuted)))
                    // PR title + #number · head branch
                    .child(v_flex().flex_1().min_w(0).py(9).pr(10).gap(2)
                      .child(div().truncate().text_size(13)
                        .when(isCur, (t) => t.font_semibold().text_color(gh.fgStrong))
                        .when(!isCur, (t) => t.font_medium().text_color(inMergeRange ? gh.fgStrong : gh.fg))
                        .child(entry.title))
                      .child(h_flex().gap(5).items_center().text_size(11.5).text_color(gh.fgMuted)
                        .child(div().flex_none().child(`#${entry.number}`))
                        .when(Boolean(entry.headRefName), (b) => b
                          .child(div().flex_none().child("·"))
                          .child(div().min_w(0).truncate().font_family(mono).text_size(11).child(entry.headRefName)))))
                    // Status pill on the right
                    .when(Boolean(vis.pill), (el) => el.child(
                      h_flex().flex_none().pr(12).items_center()
                        .child(div().px(8).py(2).rounded(6).border_1()
                          .bg(vis.pill.bg).border_color(vis.pill.border)
                          .text_size(11).font_medium().text_color(vis.pill.fg)
                          .child(vis.pill.label))
                    ));
                }))
                // Base branch row at bottom of stack (○ main)
                .child(h_flex().id("ghv-st-base").w_full().pl(3).py(8).items_center()
                  .child(div().flex_none().w(34).flex().items_center().justify_center()
                    .child(div().size(8).rounded(4).border_1().border_color(gh.fgMuted)))
                  .child(div().px(6).py(1).rounded(5).bg(gh.raised).border_1().border_color(gh.borderMuted)
                    .font_family(mono).text_size(11.5).text_color(gh.fgMuted)
                    .child(stack.baseRefName || baseRef))))
          ))
      );
    }

    // 5. Merge action footer (for OPEN PRs)
    if (state === "OPEN") {
      const stackMergeCount = downstackOpen.length;
      const disabledReason = isInStack
        ? (downstackBlocked ? "Some pull requests in this stack cannot be merged."
          : downstackChecking ? "Waiting for stack mergeability check…"
          : !hasWriteAccess ? "Only those with write access can merge pull requests."
          : `Merges ${stackMergeCount} pull request${stackMergeCount === 1 ? "" : "s"} into ${stack.baseRefName || baseRef} atomically.`)
        : (isDraft ? "Mark as ready for review to merge."
          : hasConflicts ? "Resolve conflicts to enable merging."
          : isUnknown ? "Waiting for mergeability check…"
          : !hasWriteAccess ? "Only those with write access can merge pull requests."
          : isBlocked && !this.mergeAdminBypass ? "Merging is blocked by repository rules."
          : "You can also merge this with the command line.");

      const canDeleteRemote = Boolean(!isInStack && headRef && !this.repoMergeMeta?.deleteBranchOnMerge && !this.prMeta?.isCrossRepository);
      const mergeBtnLabel = isInStack
        ? (activeMethod.id === "squash" ? "Squash and merge stack"
          : activeMethod.id === "rebase" ? "Rebase and merge stack"
          : "Merge stack")
        : activeMethod.label;
      const mergeConfirmTitle = isInStack
        ? `Confirm ${mergeBtnLabel.toLowerCase()} #${stack.number || currentNum}`
        : `${activeMethod.confirmLabel} #${this.p?.number ?? ""}`;
      const mergeTargetRef = isInStack ? (stack.baseRefName || baseRef) : baseRef;
      const stackMergeListHint = isInStack
        ? `Will atomically merge ${downstackOpen.map((e) => `#${e.number}`).join(" → ")} into ${mergeTargetRef}.`
        : activeMethod.desc;

      rows.push(
        v_flex().id("ghv-mb-actions").w_full().px(16).py(14).gap(10).bg(gh.surface)
          // Admin bypass option when branch protections block normal merge (not supported for stacks)
          .when(!isInStack && isBlocked && isAdmin && !isDraft && !hasConflicts, (el) => el.child(
            h_flex().id("ghv-mb-admin").gap(8).items_center()
              .when(!this.merging, (b) => b.cursor_pointer().on_click((_e, cx2) => { this.mergeAdminBypass = !this.mergeAdminBypass; cx2.notify(); }))
              .when(this.merging, (b) => b.opacity(0.6))
              .child(div().flex_none().size(15).rounded(3).border_1()
                .border_color(this.mergeAdminBypass ? gh.accent : gh.border)
                .bg(this.mergeAdminBypass ? gh.accent : gh.canvas)
                .flex().items_center().justify_center()
                .when(this.mergeAdminBypass, (c) => c.child(svg(ICON.check).size(11).text_color("#ffffff"))))
              .child(div().text_size(12).text_color(gh.fgMuted).child("Merge without waiting for requirements to be met (bypass branch protections)"))
          ))
          // Standard merge button bar
          .when(!this.mergeConfirming, (el) => el.child(
            v_flex().w_full().gap(8)
              .child(h_flex().w_full().gap(12).items_center().flex_wrap()
                .child(h_flex().flex_none().rounded(6).overflow_hidden()
                  .border_1().border_color(canMerge ? gh.openBg : gh.border)
                  .child(h_flex().id("ghv-merge-btn").px(14).h(32).gap(7).items_center().justify_center()
                    .bg(canMerge ? gh.openBg : gh.raised)
                    .text_size(13).font_semibold().text_color(canMerge ? "#ffffff" : gh.fgSubtle)
                    .when(canMerge, (b) => b.cursor_pointer().hover((s) => s.opacity(0.9))
                      .on_click((_e, cx2) => {
                        this.mergeConfirming = true;
                        this.showMergeMenu = false;
                        this.mergeError = null;
                        cx2.notify();
                      }))
                    .when(!canMerge, (b) => b.tooltip(disabledReason))
                    .child(div().child(mergeBtnLabel))
                    .when(isInStack, (c) => c.child(
                      div().px(6).py(0.5).rounded(10)
                        .bg(canMerge ? "#ffffff29" : gh.counterBg)
                        .text_size(11).font_semibold().text_color(canMerge ? "#ffffff" : gh.fgSubtle)
                        .child(String(stackMergeCount))
                    )))
                  .when(allowedMethods.length > 1, (sp) => sp.child(
                    div().id("ghv-merge-dd").w(28).h(32).flex().items_center().justify_center()
                      .border_l(1).border_color(canMerge ? "#ffffff33" : gh.border)
                      .bg(canMerge ? gh.openBg : gh.raised)
                      .when(canMerge, (b) => b.cursor_pointer().hover((s) => s.opacity(0.9))
                        .on_click((_e, cx2) => { this.showMergeMenu = !this.showMergeMenu; cx2.notify(); }))
                      .child(svg(ICON.chevronDown).size(14).text_color(canMerge ? "#ffffff" : gh.fgSubtle))
                  )))
                .when(!isInStack || canMerge || !downstackBlocked, (hint) => hint.child(
                  div().flex_1().min_w(0).text_size(12.5).text_color(gh.fgMuted).child(disabledReason)
                )))
              // Inline merge strategy selector when dropdown is open
              .when(this.showMergeMenu && allowedMethods.length > 1, (menu) => menu.child(
                v_flex().id("ghv-merge-menu").w_full().max_w(420).rounded(6).border_1().border_color(gh.border).bg(gh.canvas).overflow_hidden()
                  .children(allowedMethods.map((m, mi) => {
                    const selected = m.id === activeMethod.id;
                    return h_flex().id(`ghv-mm-${m.id}`).w_full().px(12).py(9).gap(10).items_start()
                      .when(mi > 0, (x) => x.border_t(1).border_color(gh.borderSubtle))
                      .cursor_pointer().hover((s) => s.bg(gh.hover))
                      .on_click((_e, cx2) => {
                        this.mergeMethod = m.id;
                        this.showMergeMenu = false;
                        cx2.notify();
                      })
                      .child(div().flex_none().w(14).pt(2)
                        .when(selected, (c) => c.child(svg(ICON.check).size(13).text_color(gh.fgStrong))))
                      .child(v_flex().flex_1().min_w(0).gap(2)
                        .child(div().text_size(12.5).font_semibold().text_color(gh.fgStrong).child(m.shortDesc))
                        .child(div().text_size(11.5).text_color(gh.fgMuted).child(m.desc)));
                  }))
              ))
          ))
          // Inline confirmation panel (matches GitHub 2-step merge flow)
          .when(this.mergeConfirming, (el) => el.child(
            v_flex().id("ghv-merge-confirm").w_full().p(12).gap(10).rounded(6).bg(gh.canvas).border_1().border_color(gh.border)
              .child(v_flex().gap(2)
                .child(h_flex().gap(6).items_center().flex_wrap().text_size(13).font_semibold().text_color(gh.fgStrong)
                  .child(div().child(mergeConfirmTitle))
                  .child(div().text_color(gh.fgMuted).font_normal().child("into"))
                  .child(div().px(6).py(1).rounded(5).bg(gh.branchBg).font_family(mono).text_size(11.5).text_color(gh.branchFg).child(mergeTargetRef)))
                .child(div().text_size(12).text_color(gh.fgMuted).child(stackMergeListHint)))
              .when(canDeleteRemote, (del) => del.child(
                h_flex().id("ghv-mb-delbr").gap(8).items_center()
                  .when(!this.merging, (b) => b.cursor_pointer().on_click((_e, cx2) => { this.mergeDeleteBranch = !this.mergeDeleteBranch; cx2.notify(); }))
                  .when(this.merging, (b) => b.opacity(0.6))
                  .child(div().flex_none().size(15).rounded(3).border_1()
                    .border_color(this.mergeDeleteBranch ? gh.accent : gh.border)
                    .bg(this.mergeDeleteBranch ? gh.accent : gh.canvas)
                    .flex().items_center().justify_center()
                    .when(this.mergeDeleteBranch, (c) => c.child(svg(ICON.check).size(11).text_color("#ffffff"))))
                  .child(div().text_size(12).text_color(gh.fgMuted).child(`Delete branch ${headRef} after merging`))
              ))
              .when(!isInStack && Boolean(this.repoMergeMeta?.deleteBranchOnMerge), (note) => note.child(
                div().text_size(11.5).text_color(gh.fgMuted).child("Head branch will be deleted automatically by repository settings.")
              ))
              .child(h_flex().gap(8).items_center()
                .child(div().id("ghv-merge-go").px(14).h(32).rounded(6).flex().items_center().justify_center()
                  .bg(gh.openBg).border_1().border_color(gh.openBg)
                  .text_size(13).font_semibold().text_color("#ffffff")
                  .when(!this.merging, (b) => b.cursor_pointer().hover((s) => s.opacity(0.9))
                    .on_click((_e, cx2) => (isInStack ? this.mergeStack(cx2) : this.mergePr(cx2))))
                  .when(this.merging, (b) => b.opacity(0.65))
                  .child(this.merging ? (this.stackMergeStatus || "Merging…") : (isInStack ? `Confirm ${mergeBtnLabel.toLowerCase()}` : activeMethod.confirmLabel)))
                .child(div().id("ghv-merge-cancel").px(12).h(32).rounded(6).flex().items_center().justify_center()
                  .bg(gh.raised).border_1().border_color(gh.border)
                  .text_size(13).font_medium().text_color(gh.fg)
                  .when(!this.merging, (b) => b.cursor_pointer().hover((s) => s.bg(gh.hover))
                    .on_click((_e, cx2) => { this.mergeConfirming = false; this.mergeError = null; cx2.notify(); }))
                  .when(this.merging, (b) => b.opacity(0.5))
                  .child("Cancel")))
          ))
          // Error banner if merge / ready / update fails
          .when(Boolean(this.mergeError), (el) => el.child(
            h_flex().id("ghv-merge-err").w_full().px(12).py(8).gap(8).items_center().rounded(6)
              .bg(gh.delBg).border_1().border_color(gh.delFg)
              .child(div().flex_1().min_w(0).text_size(12).text_color(gh.delFg).child(this.mergeError))
              .child(div().id("ghv-merge-err-x").px(6).py(2).rounded(4).text_size(11.5).text_color(gh.delFg).cursor_pointer()
                .on_click((_e, cx2) => { this.mergeError = null; cx2.notify(); }).child("✕"))
          ))
      );
    }

    const card = v_flex().id("ghv-merge-box").flex_1().min_w(0).rounded(6)
      .border_1().border_color(cardBorder).bg(gh.canvas).overflow_hidden()
      .children(rows.map((row, ri) =>
        div().w_full().when(ri > 0, (el) => el.border_t(1).border_color(gh.borderMuted)).child(row)
      ));

    const connector = div().flex_none().w_full().pl(showAvatars ? 64 : 24).h(20)
      .child(div().w(2).h_full().bg(gh.borderMuted));

    if (!showAvatars) {
      return v_flex().id("ghv-merge-wrap").flex_none().w_full()
        .child(connector)
        .child(card);
    }
    return v_flex().id("ghv-merge-wrap").flex_none().w_full()
      .child(connector)
      .child(h_flex().w_full().gap(14).items_start()
        .child(div().flex_none().size(34).rounded(6).bg(gutterBg)
          .when(gutterBg === gh.raised, (el) => el.border_1().border_color(gh.border))
          .flex().items_center().justify_center()
          .child(svg(gutterIcon).size(17).text_color(gutterIconFg)))
        .child(card));
  }

  flashSidebarError(msg, cx) {
    this.taskError = String(msg || "GitHub API error").trim().split("\n")[0].slice(0, 160);
    cx.notify();
    cx.timer.after(4500, (cx2) => {
      if (this.taskError) {
        this.taskError = null;
        cx2.notify();
      }
    });
  }

  ensureRepoOptions(cx, force = false) {
    const slug = this.p?.repoName;
    if (!slug) return;
    if (!force) {
      const cached = ghRepoOptsCache.get(slug);
      if (cached) {
        this.repoOptions = cached;
        return;
      }
    }
    if (this.repoOptionsLoading) return;
    const [owner, repo] = slug.split("/");
    if (!owner || !repo) return;
    this.repoOptionsLoading = true;
    cx.notify();
    const seq = this.seq;
    cx.spawn(async (cx) => {
      const res = await exec("gh", [
        "api", "graphql",
        "-f", `owner=${owner}`,
        "-f", `name=${repo}`,
        "-f", `query=${REPO_OPTIONS_QUERY}`,
      ], { cwd: "/tmp", timeout: 20_000 }).catch(() => null);
      if (this.seq !== seq) return;
      this.repoOptionsLoading = false;
      if (res?.stdout) {
        try {
          const r = JSON.parse(res.stdout || "{}")?.data?.repository;
          if (r) {
            const projSeen = new Set();
            const projects = [];
            for (const pNode of [...(r.projectsV2?.nodes ?? []), ...(r.owner?.projectsV2?.nodes ?? [])]) {
              if (!pNode?.id || pNode.closed || projSeen.has(pNode.id)) continue;
              projSeen.add(pNode.id);
              projects.push({ id: pNode.id, title: pNode.title || "Project", url: pNode.url || "" });
            }
            const opts = {
              labels: (r.labels?.nodes ?? []).filter((l) => l?.name).map((l) => ({
                id: l.id || "",
                name: l.name,
                color: l.color || "",
                description: l.description || "",
              })),
              users: (r.assignableUsers?.nodes ?? []).filter((u) => u?.login).map((u) => ({
                id: u.id || "",
                login: u.login,
                name: u.name || "",
                avatarUrl: u.avatarUrl || "",
              })),
              milestones: (r.milestones?.nodes ?? []).filter((m) => m?.title).map((m) => ({
                id: m.id || "",
                number: Number(m.number || 0),
                title: m.title,
                url: m.url || "",
                state: String(m.state || "OPEN").toUpperCase(),
                progress: Number(m.progressPercentage || 0),
                openCount: Number(m.openIssueCount || 0),
                closedCount: Number(m.closedIssueCount || 0),
              })),
              projects,
              issues: (r.issues?.nodes ?? []).filter((i) => i?.id && i?.number).map((i) => ({
                id: i.id,
                number: i.number,
                title: i.title || `#${i.number}`,
                state: String(i.state || "OPEN").toUpperCase(),
                url: i.url || "",
                repoName: i.repository?.nameWithOwner || slug,
              })),
              prs: (r.pullRequests?.nodes ?? []).filter((pr) => pr?.id && pr?.number).map((pr) => ({
                id: pr.id,
                number: pr.number,
                title: pr.title || `#${pr.number}`,
                state: String(pr.state || "OPEN").toUpperCase(),
                isDraft: Boolean(pr.isDraft),
                url: pr.url || "",
                repoName: pr.repository?.nameWithOwner || slug,
              })),
            };
            ghRepoOptsCache.set(slug, opts);
            this.repoOptions = opts;
            const userAvatars = opts.users.map((u) => u.avatarUrl).filter(Boolean);
            if (userAvatars.length) {
              this.loadAvatars(userAvatars, seq, cx);
              cx.timer.after(600, () => setShared("hub.ghView.sidebarTick", Date.now()));
            }
          }
        } catch {}
      }
      this.bumpSidebarTick(cx);
    });
  }

  openSidebarPicker(kind, cx) {
    if (kind !== "lock") this.ensureRepoOptions(cx);
    const isPr = this.p?.kind === "pr" || Boolean(this.issue?.pull_request);
    const locked = Boolean(this.sidebar?.locked ?? this.issue?.locked);
    openOverlay({
      mod: "github-view",
      kind: "popup",
      at: "pointer",
      width: kind === "lock" ? 290 : 304,
      height: kind === "lock" ? (locked ? 136 : 210) : 352,
      props: {
        role: "sidebar-picker",
        viewId: this.viewId,
        kind,
        isPr,
      },
    });
  }

  toggleLabel(label, cx) {
    const slug = this.p?.repoName;
    const num = this.p?.number;
    if (!slug || !num || !this.issue || !label?.name) return;
    const busyKey = `lbl:${label.name.toLowerCase()}`;
    if (this.pickerBusy.has(busyKey)) return;
    const prevLabels = [...(this.issue.labels ?? [])];
    const has = prevLabels.some((l) => String(l.name || "").toLowerCase() === label.name.toLowerCase());
    this.issue.labels = has
      ? prevLabels.filter((l) => String(l.name || "").toLowerCase() !== label.name.toLowerCase())
      : [...prevLabels, { name: label.name, color: label.color || "", description: label.description || "" }];
    this.pickerBusy.add(busyKey);
    cx.notify();
    const seq = this.seq;
    const [owner, repo] = slug.split("/");
    const args = has
      ? ["api", "-X", "DELETE", `repos/${owner}/${repo}/issues/${num}/labels/${encodeURIComponent(label.name)}`]
      : ["api", "-X", "POST", `repos/${owner}/${repo}/issues/${num}/labels`, "-f", `labels[]=${label.name}`];
    cx.spawn(async (cx) => {
      const res = await exec("gh", args, { cwd: "/tmp", timeout: 15_000 }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      if (this.seq !== seq) return;
      this.pickerBusy.delete(busyKey);
      if (!res || res.code !== 0) {
        if (this.issue) this.issue.labels = prevLabels;
        this.flashSidebarError(`Couldn't ${has ? "remove" : "add"} label "${label.name}": ${res?.stderr || "permission denied"}`, cx);
        setShared("hub.ghView.sidebarTick", Date.now());
        return;
      }
      setShared("hub.github.request", Date.now());
      this.bumpSidebarTick(cx);
    });
  }

  toggleAssignee(user, cx) {
    const slug = this.p?.repoName;
    const num = this.p?.number;
    if (!slug || !num || !this.sidebar || !user?.login) return;
    const login = user.login;
    const busyKey = `asg:${login.toLowerCase()}`;
    if (this.pickerBusy.has(busyKey)) return;
    const prev = [...(this.sidebar.assignees ?? [])];
    const has = prev.some((a) => a.login.toLowerCase() === login.toLowerCase());
    this.sidebar.assignees = has
      ? prev.filter((a) => a.login.toLowerCase() !== login.toLowerCase())
      : [...prev, { login, avatarUrl: user.avatarUrl || "" }];
    this.pickerBusy.add(busyKey);
    cx.notify();
    const seq = this.seq;
    const [owner, repo] = slug.split("/");
    const args = has
      ? ["api", "-X", "DELETE", `repos/${owner}/${repo}/issues/${num}/assignees`, "-f", `assignees[]=${login}`]
      : ["api", "-X", "POST", `repos/${owner}/${repo}/issues/${num}/assignees`, "-f", `assignees[]=${login}`];
    cx.spawn(async (cx) => {
      const res = await exec("gh", args, { cwd: "/tmp", timeout: 15_000 }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      if (this.seq !== seq) return;
      this.pickerBusy.delete(busyKey);
      if (!res || res.code !== 0) {
        if (this.sidebar) this.sidebar.assignees = prev;
        this.flashSidebarError(`Couldn't update assignee ${login}: ${res?.stderr || "permission denied"}`, cx);
        setShared("hub.ghView.sidebarTick", Date.now());
        return;
      }
      setShared("hub.github.request", Date.now());
      this.bumpSidebarTick(cx);
    });
  }

  toggleReviewer(user, cx) {
    const slug = this.p?.repoName;
    const num = this.p?.number;
    if (!slug || !num || !this.sidebar || !user?.login) return;
    const login = user.login;
    const busyKey = `rev:${login.toLowerCase()}`;
    if (this.pickerBusy.has(busyKey)) return;
    const prevRevs = [...(this.sidebar.reviewers ?? [])];
    const prevSugs = [...(this.sidebar.suggestedReviewers ?? [])];
    const existing = prevRevs.find((r) => !r.isTeam && r.login.toLowerCase() === login.toLowerCase());
    const removingPending = existing?.state === "PENDING";
    if (removingPending) {
      this.sidebar.reviewers = prevRevs.filter((r) => r.login.toLowerCase() !== login.toLowerCase());
    } else {
      this.sidebar.suggestedReviewers = prevSugs.filter((s) => s.login.toLowerCase() !== login.toLowerCase());
      this.sidebar.reviewers = existing
        ? prevRevs.map((r) => (r.login.toLowerCase() === login.toLowerCase() ? { ...r, state: "PENDING" } : r))
        : [...prevRevs, { login, avatarUrl: user.avatarUrl || "", state: "PENDING", isTeam: false }];
    }
    this.pickerBusy.add(busyKey);
    cx.notify();
    const seq = this.seq;
    const [owner, repo] = slug.split("/");
    const args = removingPending
      ? ["api", "-X", "DELETE", `repos/${owner}/${repo}/pulls/${num}/requested_reviewers`, "-f", `reviewers[]=${login}`]
      : ["api", "-X", "POST", `repos/${owner}/${repo}/pulls/${num}/requested_reviewers`, "-f", `reviewers[]=${login}`];
    cx.spawn(async (cx) => {
      const res = await exec("gh", args, { cwd: "/tmp", timeout: 15_000 }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      if (this.seq !== seq) return;
      this.pickerBusy.delete(busyKey);
      if (!res || res.code !== 0) {
        if (this.sidebar) {
          this.sidebar.reviewers = prevRevs;
          this.sidebar.suggestedReviewers = prevSugs;
        }
        this.flashSidebarError(`Couldn't ${removingPending ? "remove" : "request"} reviewer ${login}: ${res?.stderr || "permission denied"}`, cx);
        setShared("hub.ghView.sidebarTick", Date.now());
        return;
      }
      this.bumpSidebarTick(cx);
    });
  }

  toggleProject(proj, cx) {
    const sb = this.sidebar;
    if (!sb?.nodeId || !proj?.id) return;
    const busyKey = `prj:${proj.id}`;
    if (this.pickerBusy.has(busyKey)) return;
    const prev = [...(sb.projects ?? [])];
    const existing = prev.find((p) => p.projectId === proj.id);
    if (existing) {
      sb.projects = prev.filter((p) => p.projectId !== proj.id);
    } else {
      sb.projects = [...prev, { id: "", projectId: proj.id, title: proj.title, url: proj.url || "", status: "" }];
    }
    this.pickerBusy.add(busyKey);
    cx.notify();
    const seq = this.seq;
    const args = existing
      ? ["api", "graphql", "-f", `projectId=${proj.id}`, "-f", `itemId=${existing.id}`, "-f", `query=${DELETE_PROJECT_ITEM_MUTATION}`]
      : ["api", "graphql", "-f", `projectId=${proj.id}`, "-f", `contentId=${sb.nodeId}`, "-f", `query=${ADD_PROJECT_ITEM_MUTATION}`];
    cx.spawn(async (cx) => {
      const res = await exec("gh", args, { cwd: "/tmp", timeout: 15_000 }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      if (this.seq !== seq) return;
      this.pickerBusy.delete(busyKey);
      if (!res || res.code !== 0) {
        sb.projects = prev;
        this.flashSidebarError(`Couldn't ${existing ? "remove from" : "add to"} project "${proj.title}": ${res?.stderr || "permission denied"}`, cx);
        setShared("hub.ghView.sidebarTick", Date.now());
        return;
      }
      if (!existing) {
        try {
          const itemId = JSON.parse(res.stdout || "{}")?.data?.addProjectV2ItemById?.item?.id;
          if (itemId) {
            sb.projects = sb.projects.map((p) => (p.projectId === proj.id ? { ...p, id: itemId } : p));
          }
        } catch {}
      }
      this.bumpSidebarTick(cx);
    });
  }

  selectMilestone(ms, cx) {
    const slug = this.p?.repoName;
    const num = this.p?.number;
    if (!slug || !num || !this.sidebar) return;
    const busyKey = "ms";
    if (this.pickerBusy.has(busyKey)) return;
    const prev = this.sidebar.milestone;
    const clearing = !ms || (prev && prev.number === ms.number);
    this.sidebar.milestone = clearing ? null : ms;
    this.pickerBusy.add(busyKey);
    this.bumpSidebarTick(cx);
    const seq = this.seq;
    const [owner, repo] = slug.split("/");
    cx.spawn(async (cx) => {
      const res = clearing
        ? await exec("sh", ["-c", 'printf \'{"milestone":null}\' | gh api -X PATCH "$1" --input - >/dev/null', "sh", `repos/${owner}/${repo}/issues/${num}`], { cwd: "/tmp", timeout: 15_000 }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }))
        : await exec("gh", ["api", "-X", "PATCH", `repos/${owner}/${repo}/issues/${num}`, "-F", `milestone=${ms.number}`], { cwd: "/tmp", timeout: 15_000 }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      if (this.seq !== seq) return;
      this.pickerBusy.delete(busyKey);
      if (!res || res.code !== 0) {
        if (this.sidebar) this.sidebar.milestone = prev;
        this.flashSidebarError(`Couldn't update milestone: ${res?.stderr || "permission denied"}`, cx);
        setShared("hub.ghView.sidebarTick", Date.now());
        return;
      }
      this.bumpSidebarTick(cx);
    });
  }

  toggleDevelopmentLink(target, isPr, cx) {
    const sb = this.sidebar;
    if (!sb?.nodeId || !target?.id) return;
    const busyKey = `dev:${target.id}`;
    if (this.pickerBusy.has(busyKey)) return;
    const listKey = isPr ? "closingIssues" : "linkedPrs";
    const prev = [...(sb[listKey] ?? [])];
    const has = prev.some((x) => x.number === target.number && x.repoName === target.repoName);
    sb[listKey] = has
      ? prev.filter((x) => !(x.number === target.number && x.repoName === target.repoName))
      : [...prev, target];
    this.pickerBusy.add(busyKey);
    this.bumpSidebarTick(cx);
    const seq = this.seq;
    const issueId = isPr ? target.id : sb.nodeId;
    const prId = isPr ? sb.nodeId : target.id;
    const query = has ? REMOVE_CLOSE_ISSUE_REF_MUTATION : ADD_CLOSE_ISSUE_REF_MUTATION;
    cx.spawn(async (cx) => {
      const res = await exec("gh", [
        "api", "graphql",
        "-f", `issueId=${issueId}`,
        "-f", `prId=${prId}`,
        "-f", `query=${query}`,
      ], { cwd: "/tmp", timeout: 15_000 }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      if (this.seq !== seq) return;
      this.pickerBusy.delete(busyKey);
      if (!res || res.code !== 0) {
        sb[listKey] = prev;
        this.flashSidebarError(`Couldn't ${has ? "unlink" : "link"} #${target.number}: ${res?.stderr || "permission denied"}`, cx);
        setShared("hub.ghView.sidebarTick", Date.now());
        return;
      }
      this.bumpSidebarTick(cx);
    });
  }

  toggleLockConversation(lockReason, cx) {
    const sb = this.sidebar;
    if (!sb?.nodeId || this.pickerBusy.has("lock")) return;
    const prevLocked = Boolean(sb.locked);
    const prevReason = sb.activeLockReason || "";
    const nextLocked = !prevLocked;
    const reason = nextLocked ? (lockReason || "") : "";
    sb.locked = nextLocked;
    sb.activeLockReason = reason;
    this.pickerBusy.add("lock");
    this.bumpSidebarTick(cx);
    const seq = this.seq;
    const args = nextLocked
      ? (reason
          ? ["api", "graphql", "-f", `id=${sb.nodeId}`, "-f", `reason=${reason}`, "-f", `query=${LOCK_LOCKABLE_MUTATION}`]
          : ["api", "graphql", "-f", `id=${sb.nodeId}`, "-f", `query=${LOCK_LOCKABLE_MUTATION}`])
      : ["api", "graphql", "-f", `id=${sb.nodeId}`, "-f", `query=${UNLOCK_LOCKABLE_MUTATION}`];
    cx.spawn(async (cx) => {
      const res = await exec("gh", args, { cwd: "/tmp", timeout: 15_000 }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      if (this.seq !== seq) return;
      this.pickerBusy.delete("lock");
      if (!res || res.code !== 0) {
        sb.locked = prevLocked;
        sb.activeLockReason = prevReason;
        this.flashSidebarError(`Couldn't ${nextLocked ? "lock" : "unlock"} conversation: ${res?.stderr || "permission denied"}`, cx);
        setShared("hub.ghView.sidebarTick", Date.now());
        return;
      }
      this.bumpSidebarTick(cx);
    });
  }

  toggleSubscription(cx) {
    const sb = this.sidebar;
    if (!sb?.nodeId || this.subToggling) return;
    const prev = sb.viewerSubscription || "SUBSCRIBED";
    const next = prev === "SUBSCRIBED" ? "UNSUBSCRIBED" : "SUBSCRIBED";
    sb.viewerSubscription = next;
    this.subToggling = true;
    cx.notify();
    const seq = this.seq;
    cx.spawn(async (cx) => {
      const res = await exec("gh", [
        "api", "graphql",
        "-f", `id=${sb.nodeId}`,
        "-f", `state=${next}`,
        "-f", `query=${UPDATE_SUBSCRIPTION_MUTATION}`,
      ], { cwd: "/tmp", timeout: 15_000 }).catch(() => null);
      if (this.seq !== seq) return;
      this.subToggling = false;
      if (!res || res.code !== 0) {
        sb.viewerSubscription = prev;
        this.flashSidebarError("Couldn't update notification subscription", cx);
        return;
      }
      try {
        const updated = JSON.parse(res.stdout || "{}")?.data?.updateSubscription?.subscribable?.viewerSubscription;
        if (updated) sb.viewerSubscription = String(updated).toUpperCase();
      } catch {}
      cx.notify();
    });
  }

  requestSuggestedReviewer(sug, cx) {
    const login = sug?.login;
    if (!login || !this.p?.repoName || !this.p?.number || this.requestingReviewers.has(login)) return;
    this.requestingReviewers.add(login);
    cx.notify();
    const seq = this.seq;
    cx.spawn(async (cx) => {
      const res = await exec("gh", [
        "pr", "edit", String(this.p.number),
        "--repo", this.p.repoName,
        "--add-reviewer", login,
      ], { cwd: "/tmp", timeout: 20_000 }).catch(() => null);
      if (this.seq !== seq) return;
      this.requestingReviewers.delete(login);
      if (!res || res.code !== 0) {
        this.flashSidebarError(`Couldn't request review from ${login}`, cx);
        return;
      }
      if (this.sidebar) {
        this.sidebar.suggestedReviewers = (this.sidebar.suggestedReviewers ?? []).filter((s) => s.login !== login);
        if (!(this.sidebar.reviewers ?? []).some((r) => r.login.toLowerCase() === login.toLowerCase())) {
          this.sidebar.reviewers = [
            ...(this.sidebar.reviewers ?? []),
            { login, avatarUrl: sug.avatarUrl || "", state: "PENDING", isTeam: false },
          ];
        }
      }
      cx.notify();
    });
  }

  renderSidebarPickerPopup(cx) {
    shared("hub.ghView.sidebarTick");
    const gh = ghTheme(theme());
    const host = ghPickerViews.get(this.p?.viewId);
    const kind = this.p?.kind;
    const isPr = Boolean(this.p?.isPr);
    const closeMe = () => closeOverlay(this.p?.overlay ?? props()?.overlay);

    if (!host) {
      return v_flex().id("ghsb-pop-empty").size_full().p(14).bg(gh.surface).text_size(12).text_color(gh.fgMuted)
        .child("Panel closed.");
    }

    const q = String(this.pickerQuery || "").trim().toLowerCase();
    const opts = host.repoOptions;
    const sb = host.sidebar;
    const issueAuthor = String(host.issue?.user?.login || "").toLowerCase();

    // Lock / Unlock confirmation floating popup
    if (kind === "lock") {
      const locked = Boolean(sb?.locked ?? host.issue?.locked);
      const lockReasons = [
        ["", "No reason"],
        ["OFF_TOPIC", "Off-topic"],
        ["TOO_HEATED", "Too heated"],
        ["RESOLVED", "Resolved"],
        ["SPAM", "Spam"],
      ];
      return v_flex().id("ghsb-pop-lock").size_full().bg(gh.surface).text_color(gh.fg)
        .track_focus(this.handle)
        .on_key_down((ev, cx2) => {
          if (ev.key === "escape") { closeMe(); cx2.stop_propagation(); }
        })
        .child(h_flex().flex_none().w_full().px(12).py(8).gap(6).items_center()
          .bg(gh.raised).border_b(1).border_color(gh.borderSubtle)
          .child(svg(locked ? ICON.unlock : ICON.lock).size(13).flex_none().text_color(gh.fgMuted))
          .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(gh.fgStrong)
            .child(locked ? "Unlock conversation" : "Lock conversation"))
          .child(div().id("ghsb-pop-lock-x").size(20).rounded(4).flex().items_center().justify_center()
            .cursor_pointer().hover((s) => s.bg(gh.hover)).on_click(() => closeMe())
            .child(svg(ICON.x).size(12).text_color(gh.fgMuted))))
        .child(v_flex().flex_1().w_full().p(12).gap(10)
          .when(!locked, (rEl) => rEl
            .child(div().text_size(11.5).text_color(gh.fgMuted).child("Optionally choose a reason for locking:"))
            .child(h_flex().w_full().gap(5).flex_wrap().children(lockReasons.map(([val, lbl]) => {
              const on = this.lockReason === val;
              return div().id(`ghsb-lr-${val || "none"}`).px(8).py(3).rounded(5).border_1()
                .border_color(on ? gh.accent : gh.border)
                .bg(on ? gh.branchBg : gh.raised)
                .text_size(11.5).font_medium().text_color(on ? gh.link : gh.fgMuted)
                .cursor_pointer().hover((s) => s.bg(gh.hover))
                .on_click((_e, cx2) => { this.lockReason = val; cx2.notify(); })
                .child(lbl);
            }))))
          .when(locked, (uEl) => uEl.child(
            div().text_size(12).line_height(1.4).text_color(gh.fgMuted)
              .child("Everyone will be able to comment on this thread again.")
          ))
          .child(div().flex_1())
          .child(h_flex().w_full().gap(8).items_center().justify_end()
            .child(div().id("ghsb-lock-cancel").px(10).py(5).rounded(5)
              .bg(gh.raised).border_1().border_color(gh.border)
              .text_size(12).font_medium().text_color(gh.fg)
              .cursor_pointer().hover((s) => s.bg(gh.hover))
              .on_click(() => closeMe())
              .child("Cancel"))
            .child(div().id("ghsb-lock-go").px(12).py(5).rounded(5)
              .bg(locked ? gh.openBg : gh.closedBg)
              .text_size(12).font_semibold().text_color("#ffffff")
              .cursor_pointer().hover((s) => s.opacity(0.9))
              .on_click(() => {
                const reason = this.lockReason;
                host.enqueueSidebarAction((hCx) => host.toggleLockConversation(reason, hCx));
                closeMe();
              })
              .child(locked ? "Unlock" : "Lock"))));
    }

    const pickerFrame = (headerTitle, rows, emptyMsg) =>
      v_flex().id(`ghsb-pop-${kind}`).size_full().min_h(0).bg(gh.surface).text_color(gh.fg)
        .track_focus(this.handle)
        .on_key_down((ev, cx2) => {
          if (ev.key === "escape") { closeMe(); cx2.stop_propagation(); }
        })
        // Header + refresh + close
        .child(h_flex().flex_none().w_full().px(12).py(8).gap(6).items_center()
          .border_b(1).border_color(gh.borderSubtle).bg(gh.raised)
          .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(gh.fgStrong).child(headerTitle))
          .child(div().id(`ghsb-pop-${kind}-ref`).size(22).rounded(4).flex().items_center().justify_center()
            .cursor_pointer().hover((s) => s.bg(gh.hover)).tooltip("Refresh options")
            .text_size(12).text_color(gh.fgMuted)
            .on_click(() => host.enqueueSidebarAction((hCx) => host.ensureRepoOptions(hCx, true)))
            .child("↻"))
          .child(div().id(`ghsb-pop-${kind}-x`).size(22).rounded(4).flex().items_center().justify_center()
            .cursor_pointer().hover((s) => s.bg(gh.hover)).tooltip("Close (Esc)")
            .on_click(() => closeMe())
            .child(svg(ICON.x).size(12).text_color(gh.fgMuted))))
        // Filter input
        .child(div().flex_none().w_full().p(8).border_b(1).border_color(gh.borderSubtle)
          .child(div().w_full().h(28).px(8).rounded(6).bg(gh.canvas).border_1().border_color(gh.border)
            .flex().items_center()
            .on_mouse_down("left", (_e, cx2) => { try { this.pickerInput.focus(); } catch {} cx2.stop_propagation(); })
            .child(Input.new(this.pickerInput).flex_1().min_w(0).h_full().text_size(12).text_color(gh.fg))))
        // Full-height scrollable options list
        .child(
          rows.length > 0
            ? v_flex().id(`ghsb-pop-${kind}-list`).flex_1().min_h(0).w_full().overflow_y_scrollbar().py(4)
                .children(rows)
            : div().flex_1().w_full().px(12).py(16).text_size(12).text_color(gh.fgMuted)
                .child(host.repoOptionsLoading && !opts ? "Loading from GitHub…" : emptyMsg)
        );

    if (kind === "labels") {
      const activeSet = new Set((host.issue?.labels ?? []).map((l) => String(l.name || "").toLowerCase()));
      const list = (opts?.labels ?? [])
        .filter((l) => !q || l.name.toLowerCase().includes(q) || l.description.toLowerCase().includes(q))
        .sort((a, b) => Number(activeSet.has(b.name.toLowerCase())) - Number(activeSet.has(a.name.toLowerCase())));
      const rows = list.map((l, idx) => {
        const selected = activeSet.has(l.name.toLowerCase());
        const busy = host.pickerBusy.has(`lbl:${l.name.toLowerCase()}`);
        const hex = l.color && /^[0-9a-f]{6}$/i.test(l.color) ? `#${l.color}` : gh.fgMuted;
        return h_flex().id(`ghsb-pkl-${idx}`).flex_none().w_full().px(12).py(7).gap(8).items_start()
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .when(busy, (el) => el.opacity(0.55))
          .on_click(() => host.enqueueSidebarAction((hCx) => host.toggleLabel(l, hCx)))
          .child(div().flex_none().w(14).pt(2).when(selected, (c) => c.child(svg(ICON.check).size(12).text_color(gh.fgStrong))))
          .child(div().flex_none().mt(3).size(11).rounded(6).bg(hex))
          .child(v_flex().flex_1().min_w(0).gap(1)
            .child(div().truncate().text_size(12.5).font_semibold().text_color(gh.fgStrong).child(l.name))
            .when(Boolean(l.description), (d) => d.child(div().truncate().text_size(11).text_color(gh.fgMuted).child(l.description))));
      });
      return pickerFrame("Apply labels to this thread", rows, q ? "No matching labels" : "No labels in repository");
    }

    if (kind === "assignees") {
      const activeSet = new Set((sb?.assignees ?? []).map((a) => a.login.toLowerCase()));
      const list = (opts?.users ?? [])
        .filter((u) => !q || u.login.toLowerCase().includes(q) || u.name.toLowerCase().includes(q))
        .sort((a, b) => Number(activeSet.has(b.login.toLowerCase())) - Number(activeSet.has(a.login.toLowerCase())));
      const rows = list.map((u, idx) => {
        const selected = activeSet.has(u.login.toLowerCase());
        const busy = host.pickerBusy.has(`asg:${u.login.toLowerCase()}`);
        return h_flex().id(`ghsb-pka-${idx}`).flex_none().w_full().px(12).py(7).gap(8).items_center()
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .when(busy, (el) => el.opacity(0.55))
          .on_click(() => host.enqueueSidebarAction((hCx) => host.toggleAssignee(u, hCx)))
          .child(div().flex_none().w(14).when(selected, (c) => c.child(svg(ICON.check).size(12).text_color(gh.fgStrong))))
          .child(host.renderAvatar(u.login, u.avatarUrl, gh, 20))
          .child(v_flex().flex_1().min_w(0).gap(0.5)
            .child(div().truncate().text_size(12.5).font_semibold().text_color(gh.fgStrong).child(u.login))
            .when(Boolean(u.name && u.name !== u.login), (n) => n.child(div().truncate().text_size(11).text_color(gh.fgMuted).child(u.name))));
      });
      return pickerFrame("Assign up to 10 people", rows, q ? "No matching users" : "No assignable users");
    }

    if (kind === "reviewers") {
      const revByLogin = new Map((sb?.reviewers ?? []).filter((r) => !r.isTeam).map((r) => [r.login.toLowerCase(), r]));
      const list = (opts?.users ?? [])
        .filter((u) => u.login.toLowerCase() !== issueAuthor)
        .filter((u) => !q || u.login.toLowerCase().includes(q) || u.name.toLowerCase().includes(q))
        .sort((a, b) => Number(revByLogin.has(b.login.toLowerCase())) - Number(revByLogin.has(a.login.toLowerCase())));
      const rows = list.map((u, idx) => {
        const rev = revByLogin.get(u.login.toLowerCase());
        const isPending = rev?.state === "PENDING";
        const busy = host.pickerBusy.has(`rev:${u.login.toLowerCase()}`);
        return h_flex().id(`ghsb-pkr-${idx}`).flex_none().w_full().px(12).py(7).gap(8).items_center()
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .when(busy, (el) => el.opacity(0.55))
          .on_click(() => host.enqueueSidebarAction((hCx) => host.toggleReviewer(u, hCx)))
          .child(div().flex_none().w(14).when(isPending, (c) => c.child(svg(ICON.check).size(12).text_color(gh.fgStrong))))
          .child(host.renderAvatar(u.login, u.avatarUrl, gh, 20))
          .child(v_flex().flex_1().min_w(0).gap(0.5)
            .child(div().truncate().text_size(12.5).font_semibold().text_color(gh.fgStrong).child(u.login))
            .when(Boolean(u.name && u.name !== u.login), (n) => n.child(div().truncate().text_size(11).text_color(gh.fgMuted).child(u.name))))
          .when(Boolean(rev && !isPending), (el) => el.child(
            div().flex_none().text_size(10.5).text_color(gh.fgMuted).child("Re-request")
          ));
      });
      return pickerFrame("Request reviewers", rows, q ? "No matching reviewers" : "No eligible reviewers");
    }

    if (kind === "projects") {
      const activeSet = new Set((sb?.projects ?? []).map((p) => p.projectId));
      const list = (opts?.projects ?? [])
        .filter((p) => !q || p.title.toLowerCase().includes(q))
        .sort((a, b) => Number(activeSet.has(b.id)) - Number(activeSet.has(a.id)));
      const rows = list.map((p, idx) => {
        const selected = activeSet.has(p.id);
        const busy = host.pickerBusy.has(`prj:${p.id}`);
        return h_flex().id(`ghsb-pkp-${idx}`).flex_none().w_full().px(12).py(7).gap(8).items_center()
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .when(busy, (el) => el.opacity(0.55))
          .on_click(() => host.enqueueSidebarAction((hCx) => host.toggleProject(p, hCx)))
          .child(div().flex_none().w(14).when(selected, (c) => c.child(svg(ICON.check).size(12).text_color(gh.fgStrong))))
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(gh.fgStrong).child(p.title));
      });
      return pickerFrame("Projects", rows, q ? "No matching projects" : "No open projects");
    }

    if (kind === "milestone") {
      const activeNum = sb?.milestone?.number || 0;
      const list = (opts?.milestones ?? []).filter((m) => !q || m.title.toLowerCase().includes(q));
      const rows = [];
      if (activeNum && !q) {
        rows.push(
          h_flex().id("ghsb-pkm-clear").flex_none().w_full().px(12).py(7).gap(8).items_center()
            .border_b(1).border_color(gh.borderSubtle)
            .cursor_pointer().hover((s) => s.bg(gh.hover))
            .on_click(() => {
              host.enqueueSidebarAction((hCx) => host.selectMilestone(null, hCx));
              closeMe();
            })
            .child(div().flex_none().w(14).child(svg(ICON.x).size(12).text_color(gh.fgMuted)))
            .child(div().text_size(12).text_color(gh.fgMuted).child("Clear milestone"))
        );
      }
      list.forEach((m, idx) => {
        const selected = m.number === activeNum;
        rows.push(
          h_flex().id(`ghsb-pkm-${idx}`).flex_none().w_full().px(12).py(7).gap(8).items_center()
            .cursor_pointer().hover((s) => s.bg(gh.hover))
            .on_click(() => {
              host.enqueueSidebarAction((hCx) => host.selectMilestone(m, hCx));
              closeMe();
            })
            .child(div().flex_none().w(14).when(selected, (c) => c.child(svg(ICON.check).size(12).text_color(gh.fgStrong))))
            .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(gh.fgStrong).child(m.title))
            .child(div().flex_none().text_size(11).text_color(gh.fgMuted).child(`${Math.round(m.progress)}%`))
        );
      });
      return pickerFrame("Set milestone", rows, q ? "No matching milestones" : "No open milestones");
    }

    if (kind === "development") {
      const existing = isPr ? (sb?.closingIssues ?? []) : (sb?.linkedPrs ?? []);
      const linkedNums = new Set(existing.map((x) => `${x.repoName}#${x.number}`));
      const poolMap = new Map();
      for (const x of existing) if (x.id) poolMap.set(`${x.repoName}#${x.number}`, x);
      for (const x of (isPr ? (opts?.issues ?? []) : (opts?.prs ?? []))) {
        const k = `${x.repoName}#${x.number}`;
        if (!poolMap.has(k)) poolMap.set(k, x);
      }
      const list = [...poolMap.values()]
        .filter((x) => !q || String(x.number).includes(q) || x.title.toLowerCase().includes(q))
        .sort((a, b) => Number(linkedNums.has(`${b.repoName}#${b.number}`)) - Number(linkedNums.has(`${a.repoName}#${a.number}`)));
      const rows = list.map((item, idx) => {
        const selected = linkedNums.has(`${item.repoName}#${item.number}`);
        const busy = host.pickerBusy.has(`dev:${item.id}`);
        const icon = isPr
          ? (item.state === "CLOSED" ? ICON.issueClosed : ICON.issueOpen)
          : (item.isDraft ? ICON.prDraft : item.state === "MERGED" ? ICON.prMerged : item.state === "CLOSED" ? ICON.prClosed : ICON.prOpen);
        const color = isPr
          ? (item.state === "CLOSED" ? gh.mergedIcon : gh.openIcon)
          : (item.isDraft ? gh.draftIcon : item.state === "MERGED" ? gh.mergedIcon : item.state === "CLOSED" ? gh.closedIcon : gh.openIcon);
        return h_flex().id(`ghsb-pkd-${idx}`).flex_none().w_full().px(12).py(7).gap(7).items_start()
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .when(busy, (el) => el.opacity(0.55))
          .on_click(() => host.enqueueSidebarAction((hCx) => host.toggleDevelopmentLink(item, isPr, hCx)))
          .child(div().flex_none().w(14).pt(1).when(selected, (c) => c.child(svg(ICON.check).size(12).text_color(gh.fgStrong))))
          .child(div().flex_none().pt(1).child(svg(icon).size(13.5).text_color(color)))
          .child(v_flex().flex_1().min_w(0).gap(1)
            .child(div().truncate().text_size(12.5).font_semibold().text_color(gh.fgStrong).child(item.title))
            .child(div().text_size(11).text_color(gh.fgMuted).child(`#${item.number}`)));
      });
      return pickerFrame(isPr ? "Link an issue" : "Link a pull request", rows, q ? "No matches" : (isPr ? "No open issues" : "No open pull requests"));
    }

    return div();
  }

  renderSidebar(isPr, gh, mono, cx, stacked = false) {
    const sb = this.sidebar;
    const url = this.issue?.html_url || this.p?.url || "";
    const labels = this.issue?.labels ?? [];
    const issueAuthor = this.issue?.user?.login ?? "";
    const reviewers = sb?.reviewers ?? [];
    const suggested = sb?.suggestedReviewers ?? [];
    const assignees = sb?.assignees ?? (this.issue?.assignees ?? []).map((a) => ({ login: a.login, avatarUrl: a.avatar_url || "" }));
    const projects = sb?.projects ?? [];
    const milestone = sb?.milestone ?? null;
    const closingIssues = sb?.closingIssues ?? [];
    const linkedPrs = sb?.linkedPrs ?? [];
    const linkedBranches = sb?.linkedBranches ?? [];
    const participants = sb?.participants ?? (issueAuthor ? [{ login: issueAuthor, avatarUrl: this.issue?.user?.avatar_url || "" }] : []);
    const participantsTotal = sb?.participantsTotal || participants.length;
    const locked = Boolean(sb?.locked ?? this.issue?.locked);
    const lockReason = sb?.activeLockReason || this.issue?.active_lock_reason || "";
    const subState = sb?.viewerSubscription || "";
    const isSubscribed = subState === "SUBSCRIBED";
    const isAuthorViewer = Boolean(this.viewerLogin && issueAuthor && this.viewerLogin.toLowerCase() === issueAuthor.toLowerCase());
    const lockBusy = this.pickerBusy.has("lock");

    const section = (id, title, bodyEl, opts = {}) => {
      const { first = false, last = false, rightEl = null, pickerKind = null } = opts;
      return v_flex().id(`ghsb-${id}`).flex_none().w_full()
        .pt(first ? 0 : 14).pb(last ? 0 : 14).gap(8)
        .when(!last, (el) => el.border_b(1).border_color(gh.borderMuted))
        .child(h_flex().id(`ghsb-${id}-hdr`).w_full().items_center().justify_between().gap(8)
          .when(Boolean(pickerKind), (el) => el.cursor_pointer().on_click((_e, cx2) => this.openSidebarPicker(pickerKind, cx2)))
          .child(div().text_size(12).font_semibold().text_color(gh.fgMuted)
            .when(Boolean(pickerKind), (el) => el.hover((s) => s.text_color(gh.link)))
            .child(title))
          .when(Boolean(rightEl), (el) => el.child(rightEl))
          .when(!rightEl && Boolean(pickerKind), (el) => el.child(
            div().id(`ghsb-${id}-gear`).size(20).rounded(4).flex().items_center().justify_center()
              .hover((s) => s.bg(gh.hover))
              .tooltip(`Edit ${title.toLowerCase()}`)
              .child(svg(ICON.gear).size(14).text_color(gh.fgMuted))
          )))
        .child(bodyEl);
    };

    const labelPill = (l, key) => {
      const hex = l.color && /^[0-9a-f]{6}$/i.test(l.color) ? `#${l.color}` : null;
      return div().id(key).px(8).py(1.5).rounded(12).text_size(11.5).font_medium()
        .bg(hex ? `${hex}26` : gh.raised).border_1().border_color(hex ? `${hex}66` : gh.border).text_color(hex ?? gh.fgMuted)
        .child(l.name);
    };

    const reviewStateIcon = (st) => {
      if (st === "APPROVED") return div().flex_none().tooltip("Approved").child(svg(ICON.check).size(14).text_color(gh.addFg));
      if (st === "CHANGES_REQUESTED") return div().flex_none().tooltip("Changes requested").child(svg(ICON.x).size(14).text_color(gh.delFg));
      if (st === "PENDING") return div().flex_none().size(8).rounded(4).bg(gh.warnFg).tooltip("Awaiting requested review");
      return div().flex_none().tooltip("Commented").child(svg(ICON.discussion).size(13).text_color(gh.fgMuted));
    };

    const userRow = (id, u, rightEl = null) =>
      h_flex().id(id).w_full().gap(8).items_center()
        .child(h_flex().flex_1().min_w(0).gap(8).items_center()
          .when(!u.isTeam, (el) => el.cursor_pointer().on_click(() => openUrl(`https://github.com/${u.login}`)))
          .child(this.renderAvatar(u.login, u.avatarUrl, gh, 20))
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(gh.fgStrong)
            .when(!u.isTeam, (el) => el.hover((s) => s.text_color(gh.link)))
            .child(u.login)))
        .when(Boolean(rightEl), (el) => el.child(rightEl));

    const devItemIcon = (item, kind) => {
      if (kind === "issue") {
        const closed = item.state === "CLOSED";
        return svg(closed ? ICON.issueClosed : ICON.issueOpen).size(15).flex_none()
          .text_color(closed ? gh.mergedIcon : gh.openIcon);
      }
      const icon = item.isDraft ? ICON.prDraft : item.state === "MERGED" ? ICON.prMerged : item.state === "CLOSED" ? ICON.prClosed : ICON.prOpen;
      const color = item.isDraft ? gh.draftIcon : item.state === "MERGED" ? gh.mergedIcon : item.state === "CLOSED" ? gh.closedIcon : gh.openIcon;
      return svg(icon).size(15).flex_none().text_color(color);
    };

    const openLinkedItem = (kind, item) => {
      openGhTab(kind, {
        repo: item.repoName === this.p?.repoName ? this.p?.repo : null,
        repoName: item.repoName,
        number: item.number,
        title: item.title,
        url: item.url,
      });
    };

    const subReason = isSubscribed
      ? (isAuthorViewer
          ? "You're receiving notifications because you authored the thread."
          : "You're receiving notifications because you're subscribed to this thread.")
      : "You're not receiving notifications from this thread.";

    return v_flex().id("gh-sidebar")
      .when(!stacked, (el) => el.w(280).flex_none())
      .when(stacked, (el) => el.w_full().pt(16).mt(8).border_t(1).border_color(gh.borderMuted))
      // 1. Reviewers (PRs only)
      .when(isPr, (el) => el.child(section("reviewers", "Reviewers",
        v_flex().w_full().gap(8)
          .when(reviewers.length > 0, (rEl) => rEl.child(
            v_flex().w_full().gap(7).children(reviewers.map((r, ri) =>
              userRow(`ghsb-rev-${ri}`, r, reviewStateIcon(r.state))
            ))
          ))
          .when(suggested.length > 0, (sEl) => sEl.child(
            v_flex().w_full().gap(6).when(reviewers.length > 0, (x) => x.pt(4))
              .child(div().text_size(11.5).text_color(gh.fgMuted).child("Suggestions"))
              .children(suggested.slice(0, 5).map((sug, si) => {
                const busy = this.requestingReviewers.has(sug.login);
                return userRow(`ghsb-sug-${si}`, sug,
                  div().id(`ghsb-req-${si}`).flex_none().text_size(12).font_medium()
                    .text_color(busy ? gh.fgMuted : gh.link)
                    .when(!busy, (b) => b.cursor_pointer().hover((s) => s.underline())
                      .on_click((_e, cx2) => this.requestSuggestedReviewer(sug, cx2)))
                    .child(busy ? "Requesting…" : "Request")
                );
              }))
          ))
          .when(reviewers.length === 0 && suggested.length === 0, (empty) => empty.child(
            div().text_size(12).text_color(gh.fgMuted).child("No reviews")
          )),
        { first: true, pickerKind: "reviewers" }
      )))
      // 2. Assignees
      .child(section("assignees", "Assignees",
        assignees.length > 0
          ? v_flex().w_full().gap(7).children(assignees.map((a, ai) => userRow(`ghsb-asg-${ai}`, a)))
          : h_flex().gap(0).items_center().text_size(12).text_color(gh.fgMuted)
              .child(div().child(this.viewerLogin ? "No one—" : "No one assigned"))
              .when(Boolean(this.viewerLogin), (el) => el.child(
                div().id("ghsb-assign-self").cursor_pointer().text_color(gh.fgMuted)
                  .hover((s) => s.text_color(gh.link).underline())
                  .on_click((_e, cx2) => this.toggleAssignee({ login: this.viewerLogin, avatarUrl: "" }, cx2))
                  .child("assign yourself")
              )),
        { first: !isPr, pickerKind: "assignees" }
      ))
      // 3. Labels
      .child(section("labels", "Labels",
        labels.length > 0
          ? h_flex().w_full().gap(6).flex_wrap().children(labels.map((l, li) => labelPill(l, `ghsb-lbl-${li}`)))
          : div().text_size(12).text_color(gh.fgMuted).child("None yet"),
        { pickerKind: "labels" }
      ))
      // 4. Projects
      .child(section("projects", "Projects",
        projects.length > 0
          ? v_flex().w_full().gap(6).children(projects.map((pr, pi) =>
              h_flex().id(`ghsb-prj-${pi}`).w_full().px(8).py(6).gap(6).items_center().rounded(6)
                .bg(gh.surface).border_1().border_color(gh.borderSubtle)
                .when(Boolean(pr.url), (x) => x.cursor_pointer().hover((s) => s.bg(gh.hover)).on_click(() => openUrl(pr.url)))
                .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(gh.fgStrong).child(pr.title))
                .when(Boolean(pr.status), (x) => x.child(
                  div().flex_none().px(6).py(1).rounded(10).bg(gh.raised).border_1().border_color(gh.border)
                    .text_size(10.5).text_color(gh.fgMuted).child(pr.status)
                ))
            ))
          : div().text_size(12).text_color(gh.fgMuted).child("None yet"),
        { pickerKind: "projects" }
      ))
      // 5. Milestone
      .child(section("milestone", "Milestone",
        milestone
          ? v_flex().w_full().gap(6)
              .child(div().w_full().h(6).rounded(3).bg(gh.raised).overflow_hidden()
                .child(div().h_full().w(`${Math.max(0, Math.min(100, Math.round(milestone.progress)))}%`).bg(gh.openBg)))
              .child(div().id("ghsb-ms-link").text_size(12.5).font_semibold().text_color(gh.fgStrong)
                .when(Boolean(milestone.url), (x) => x.cursor_pointer().hover((s) => s.text_color(gh.link).underline()).on_click(() => openUrl(milestone.url)))
                .child(milestone.title))
          : div().text_size(12).text_color(gh.fgMuted).child("No milestone"),
        { pickerKind: "milestone" }
      ))
      // 6. Development
      .child(section("development", "Development",
        isPr
          ? v_flex().w_full().gap(8)
              .child(div().w_full().text_size(12).line_height(1.4).text_color(gh.fgMuted)
                .child("Successfully merging this pull request may close these issues."))
              .when(closingIssues.length > 0, (list) => list.child(
                v_flex().w_full().gap(6).children(closingIssues.map((ci, idx) =>
                  h_flex().id(`ghsb-dev-i-${idx}`).w_full().gap(7).items_start().cursor_pointer()
                    .tooltip(`${ci.repoName}#${ci.number}`)
                    .on_click(() => openLinkedItem("issue", ci))
                    .child(div().pt(1).flex_none().child(devItemIcon(ci, "issue")))
                    .child(div().flex_1().min_w(0).text_size(12.5).font_semibold().line_height(1.35).text_color(gh.fgStrong)
                      .hover((s) => s.text_color(gh.link).underline())
                      .child(ci.title))
                ))
              ))
              .when(closingIssues.length === 0, (empty) => empty.child(
                div().text_size(12).text_color(gh.fgMuted).child("None yet")
              ))
          : v_flex().w_full().gap(7)
              .when(linkedPrs.length > 0, (list) => list.child(
                v_flex().w_full().gap(6).children(linkedPrs.map((lp, idx) =>
                  h_flex().id(`ghsb-dev-p-${idx}`).w_full().gap(7).items_start().cursor_pointer()
                    .tooltip(`${lp.repoName}#${lp.number}`)
                    .on_click(() => openLinkedItem("pr", lp))
                    .child(div().pt(1).flex_none().child(devItemIcon(lp, "pr")))
                    .child(div().flex_1().min_w(0).text_size(12.5).font_semibold().line_height(1.35).text_color(gh.fgStrong)
                      .hover((s) => s.text_color(gh.link).underline())
                      .child(lp.title))
                ))
              ))
              .when(linkedBranches.length > 0, (list) => list.child(
                v_flex().w_full().gap(5).children(linkedBranches.map((br, idx) =>
                  h_flex().id(`ghsb-dev-b-${idx}`).w_full().gap(6).items_center()
                    .child(svg(ICON.gitBranch).size(13).flex_none().text_color(gh.fgMuted))
                    .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(11.5).text_color(gh.fg).child(br))
                ))
              ))
              .when(linkedPrs.length === 0 && linkedBranches.length === 0, (empty) => empty.child(
                div().text_size(12).text_color(gh.fgMuted).child("No branches or pull requests")
              )),
        { pickerKind: "development" }
      ))
      // 7. Notifications
      .child(section("notifications", "Notifications",
        v_flex().w_full().gap(8)
          .child(h_flex().id("ghsb-sub-btn").w_full().h(30).px(12).gap(6).items_center().justify_center().rounded(6)
            .bg(gh.raised).border_1().border_color(gh.border)
            .text_size(12.5).font_semibold().text_color(gh.fgStrong)
            .when(Boolean(sb?.nodeId) && sb?.viewerCanSubscribe !== false && !this.subToggling, (b) =>
              b.cursor_pointer().hover((s) => s.bg(gh.hover)).on_click((_e, cx2) => this.toggleSubscription(cx2))
            )
            .when(this.subToggling, (b) => b.opacity(0.6))
            .child(svg(isSubscribed ? ICON.bellSlash : ICON.bell).size(14).text_color(gh.fgMuted))
            .child(this.subToggling ? "Updating…" : isSubscribed ? "Unsubscribe" : "Subscribe"))
          .child(div().w_full().text_size(11.5).line_height(1.4).text_color(gh.fgMuted).child(subReason)),
        {
          rightEl: url
            ? div().id("ghsb-notif-custom").text_size(11.5).text_color(gh.fgMuted)
                .cursor_pointer().hover((s) => s.text_color(gh.link))
                .on_click(() => openUrl(url))
                .child("Customize")
            : null,
        }
      ))
      // 8. Participants
      .child(section("participants", `${participantsTotal} participant${participantsTotal === 1 ? "" : "s"}`,
        h_flex().w_full().gap(6).flex_wrap().items_center().children(
          participants.slice(0, 24).map((u, idx) =>
            div().id(`ghsb-part-${idx}`).cursor_pointer().tooltip(u.login)
              .on_click(() => openUrl(`https://github.com/${u.login}`))
              .child(this.renderAvatar(u.login, u.avatarUrl, gh, 26))
          )
        )
      ))
      // 9. Lock conversation footer (opens floating confirm popup)
      .child(v_flex().id("ghsb-lock-wrap").flex_none().w_full().pt(14).gap(6)
        .child(h_flex().id("ghsb-lock").gap(7).items_center()
          .when(Boolean(sb?.nodeId) && !lockBusy, (x) => x.cursor_pointer().on_click((_e, cx2) => this.openSidebarPicker("lock", cx2)))
          .when(lockBusy, (x) => x.opacity(0.6))
          .child(svg(locked ? ICON.unlock : ICON.lock).size(14).flex_none().text_color(gh.fgMuted))
          .child(div().text_size(12.5).font_semibold().text_color(gh.fgStrong)
            .hover((s) => s.text_color(gh.link))
            .child(lockBusy ? "Updating…" : locked ? "Unlock conversation" : "Lock conversation")))
        .when(locked && Boolean(lockReason), (el) => el.child(
          div().text_size(11.5).text_color(gh.fgMuted).child(`Locked as ${String(lockReason).toLowerCase().replace(/_/g, " ")}`)
        )));
  }

  renderFilesTab(gh, cx) {
    const files = this.pr?.files ?? [];
    if (!files.length) return div().p(24).text_color(gh.fgMuted).child("No changed files");

    return v_flex().flex_none().w_full().max_w(1012).gap(10).children(files.map((f, idx) => {
      const open = this.openFiles.has(f.path);
      const diffLines = this.diffMap?.get(f.path) ?? null;
      const badge = f.changeType === "ADDED" ? ["A", gh.addFg]
        : f.changeType === "DELETED" ? ["D", gh.delFg]
        : f.changeType === "RENAMED" ? ["R", gh.link]
        : ["M", gh.warnFg];
      return v_flex().id(`prf-${idx}`).flex_none().w_full().rounded(6).border_1().border_color(gh.border).bg(gh.canvas).overflow_hidden()
        .child(h_flex().id(`prfh-${idx}`).px(14).py(9).gap(8).items_center().bg(gh.surface).cursor_pointer().hover((s) => s.bg(gh.hover))
          .on_click((_e, cx) => {
            if (open) this.openFiles.delete(f.path);
            else { this.openFiles.add(f.path); this.loadDiff(cx); }
            cx.notify();
          })
          .child(div().flex_none().w(12).text_size(11).text_color(gh.fgMuted).child(open ? "▾" : "▸"))
          .child(div().w(16).flex_none().text_size(11).font_semibold().text_color(badge[1]).child(badge[0]))
          .child(div().flex_1().min_w(0).truncate().font_family(settings().font_family ?? "JetBrains Mono").text_size(12.5).text_color(gh.fgStrong).child(f.path))
          .when(f.additions > 0, (el) => el.child(div().flex_none().text_size(12).font_semibold().text_color(gh.addFg).child(`+${f.additions}`)))
          .when(f.deletions > 0, (el) => el.child(div().flex_none().text_size(12).font_semibold().text_color(gh.delFg).child(`−${f.deletions}`))))
        .when(open, (el) => el.child(
          v_flex().border_t(1).border_color(gh.border).bg(gh.canvas).py(4).font_family(settings().font_family ?? "JetBrains Mono").text_size(12)
            .when(this.diffLoading && !diffLines, (d) => d.child(div().px(14).py(10).text_color(gh.fgMuted).child("Loading diff…")))
            .when(!this.diffLoading && !diffLines, (d) => d.child(div().px(14).py(10).text_color(gh.fgMuted).child("No text diff available")))
            .when(Boolean(diffLines), (d) => d.children(diffLines.slice(0, 400).map((line, li) => {
              const isAdd = line.startsWith("+") && !line.startsWith("+++");
              const isDel = line.startsWith("-") && !line.startsWith("---");
              const isHunk = line.startsWith("@@");
              return div().id(`dl-${idx}-${li}`).w_full().px(14).py(1.5)
                .when(isAdd, (x) => x.bg(gh.addBg).text_color(gh.fgStrong))
                .when(isDel, (x) => x.bg(gh.delBg).text_color(gh.fgStrong))
                .when(isHunk, (x) => x.bg(gh.branchBg).text_color(gh.branchFg))
                .when(!isAdd && !isDel && !isHunk, (x) => x.text_color(gh.fgMuted))
                .child(line || " ");
            })))
            .when((diffLines?.length ?? 0) > 400, (d) => d.child(div().px(14).py(8).text_color(gh.fgMuted).child(`… ${diffLines.length - 400} more lines (open in browser for full diff)`)))
        ));
    }));
  }

  render(cx) {
    if (this.lightbox) return this.lightbox.render(cx);
    if (this.p?.role === "conflict-agent-menu") return this.renderConflictAgentPopup();
    if (this.p?.role === "stack-menu") return this.renderStackMenuPopup();
    if (this.p?.role === "sidebar-picker") return this.renderSidebarPickerPopup(cx);
    shared("hub.ghView.sidebarTick");
    this.drainSidebarActions(cx);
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
      if (item.kind === "commit_group" || item.kind === "stack_event") return n;
      if (item.kind === "review") return n + (item.parsed.blocks.length > 0 ? 1 : 0) + (item.threads ?? []).reduce((s, th) => s + th.comments.length, 0);
      if (item.kind === "thread") return n + item.comments.length;
      return n + 1;
    }, 0);

    const headerBtn = (id, label, onClick, iconPath = null) =>
      h_flex().id(id).flex_none().px(10).h(28).gap(6).items_center().rounded(6)
        .bg(gh.raised).border_1().border_color(gh.border)
        .cursor_pointer().hover((s) => s.bg(gh.hover))
        .text_size(12).font_medium().text_color(gh.fg)
        .on_click((_e, cx2) => onClick(cx2))
        .when(Boolean(iconPath), (el) => el.child(svg(iconPath).size(13).text_color(gh.fgMuted)))
        .when(Boolean(label), (el) => el.child(label));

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
      return div().id(key).px(8).py(1.5).rounded(12).text_size(11.5).font_medium()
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
    const navConflictAgents = prHasConflicts ? this.getConflictAgents() : [];
    const navConflictFilesHint = this.conflictFiles?.length
      ? `: ${this.conflictFiles.slice(0, 3).join(", ")}${this.conflictFiles.length > 3 ? ` +${this.conflictFiles.length - 3}` : ""}`
      : "";
    const navResolveBtn = prHasConflicts
      ? h_flex().id("ghv-nav-resolve").flex_none().h(26).px(7).gap(4).items_center().rounded(6)
          .bg(gh.delBg).border_1().border_color(`${gh.delFg}66`)
          .cursor_pointer().hover((s) => s.bg(`${gh.delFg}38`))
          .tooltip(`Resolve conflicts${navConflictFilesHint}`)
          .on_click((_e, cx2) => {
            if (navConflictAgents.length > 1) this.openConflictAgentMenu();
            else this.resolveConflictsWithAgent(navConflictAgents[0], cx2);
          })
          .child(svg(ICON.alert).size(13).flex_none().text_color(gh.delFg))
          .when(navConflictAgents.length > 1, (el) => el.child(svg(ICON.chevronDown).size(11).flex_none().text_color(gh.delFg)))
      : null;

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
                div().font_semibold().text_color(gh.fgMuted).underline().cursor_pointer()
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
            .when(Boolean(this.issue?.html_url || p.url), (el) => el.child(
              headerBtn("ghv-web", "Open in Browser", () => openUrl(this.issue?.html_url || p.url), ICON.external)
            ))
            .child(headerBtn("ghv-reload", "↻", (cx2) => this.load(cx2)))))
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
            .when(Boolean(navResolveBtn), (rb) => rb.child(div().ml(10).child(navResolveBtn))))))
      // -----------------------------------------------------------------------
      // Main Scrollable Body
      // -----------------------------------------------------------------------
      .child(div().flex_1().min_h(0).w_full().overflow_hidden().child(
        v_flex().id(this.tab === "files" ? "gh-view-scroll-files" : this.tab === "commits" ? "gh-view-scroll-commits" : "gh-view-scroll-conv")
          .size_full().overflow_y_scrollbar()
          .track_scroll(this.tab === "files" ? this.filesScroll : this.tab === "commits" ? this.commitsScroll : this.convScroll)
          .px(24).py(20).gap(16).items_center()
        .when(this.loading && !this.issue, (el) => el.child(div().p(24).text_color(gh.fgMuted).child("Loading from GitHub…")))
        .when(Boolean(this.error), (el) => el.child(
          div().p(14).w_full().max_w(maxPageW).rounded(6).bg(gh.delBg).border_1().border_color(gh.delFg)
            .text_color(gh.delFg).child(`Couldn't load: ${this.error}`)
        ))
        .when(Boolean(this.issue), (el) => el
          // Full page title + labels header (when scrolled to top)
          .child(v_flex().flex_none().w_full().max_w(maxPageW).gap(8).pb(12).border_b(1).border_color(gh.borderMuted)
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
            // Commits, Comments, Reviews, and nested Review Threads timeline
            .children(this.timeline.map((item) => {
              const connector = div().flex_none().w_full().pl(showAvatars ? 64 : 24).h(20)
                .child(div().w(2).h_full().bg(gh.borderMuted));
              if (item.kind === "commit_group") {
                return v_flex().id(`${item.id}-wrap`).flex_none().w_full()
                  .child(connector)
                  .child(this.renderCommitGroup(item, showAvatars, gh, mono, cx));
              }
              if (item.kind === "stack_event") {
                return v_flex().id(`${item.id}-wrap`).flex_none().w_full()
                  .child(connector)
                  .child(this.renderStackEvent(item, showAvatars, gh));
              }
              if (item.kind === "thread") {
                return v_flex().id(`${item.id}-wrap`).flex_none().w_full()
                  .child(connector)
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
                  .child(connector)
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
                .child(connector)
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
          .when(this.tab === "commits", (cm) => cm.child(this.renderCommitsTab(gh, cx)))
          // Files Changed tab
          .when(this.tab === "files", (f) => f.child(this.renderFilesTab(gh, cx))))))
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
