// Full-tab GitHub Issue & PR viewer styled after GitHub Primer (Dark & Light Default).
// Features: sticky GitHub PR/issue header, full GFM rendering (inline code pills, bordered zebra
// tables, collapsible <details>/<summary>, bat 24-bit highlighted code blocks with Copy button,
// smart PR/issue/comment links with Octicons, task lists, GitHub alerts, reactions, user avatars),
// authenticated private-repo images (with side-by-side lightbox), inline animated-WebP video
// playback via ffmpeg, CI checks, review threads, and PR diff inspection.

import { div, image, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, Scrollbar, v_virtual_list, VirtualListScrollHandle, InputState, Input } from "gpui-base";
import { spaces, panes, exec, run, knownAgents, theme, settings, props, openOverlay, closeOverlay, shared, setShared, checking } from "herdr";
import { parseRichBody, } from "./lib/rich/media.js";
import { prewarmBlocks, estimateBlocksHeight } from "./lib/rich/markdown.js";
import { getCachedHighlight } from "./lib/rich/highlight.js";
import { ghTheme } from "./theme.js";
import Lightbox from "./lib/rich/lightbox.js";
import { RichView } from "./lib/rich/view.js";
import { ago, openExternal as openUrl } from "./lib/rich/util.js";
import { ghTabs, ghTabKey, ghOpenRequests, ghItemOpenKey, openGhTab, openGhInsightsTab, openLinearTab } from "./lib/issue-tabs.js";
import { openViewerTab } from "./lib/viewer-tabs.js";
import { published } from "./lib/published.js";
import { ghCacheGet, ghCacheTouch } from "./lib/gh-cache.js";
import { linearCacheLinks, linearEnabled } from "./lib/linear-cache.js";
import {
  REOPEN_FRESH_MS,
  getFreshPrefetch,
  prefetchGhItem,
  fetchOrReuseGhItem,
  invalidateGhPrefetch,
  ghPrefetchKey,
} from "./lib/gh-prefetch.js";
import { openTabOrSpace, rebuildNixos } from "./lib/workspace.js";
import { folderIcon, fileIcon } from "./lib/material-icons/icons.js";
import { buildFileTree, flattenFileTree, ancestorDirPaths, formatRenameFrom } from "./file-tree.js";
import { InsightsView } from "./insights.js";

const ghCompare = globalThis[Symbol.for("herdr.ghComparePick.v1")] ??= { pick: null };
const ghExpandedComments = globalThis[Symbol.for("herdr.ghExpandedComments.v1")] ??= new Map();
const ghRepoOptsCache = globalThis[Symbol.for("herdr.ghRepoOpts.v1")] ??= new Map();
const ghPickerViews = globalThis[Symbol.for("herdr.ghPickerViews.v1")] ??= new Map();
const ghAgentModelsCache = globalThis[Symbol.for("herdr.ghAgentModels.v1")] ??= new Map();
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
  person: "assets/octicons/person.svg",
  tag: "assets/octicons/tag.svg",
  pencil: "assets/octicons/pencil.svg",
  milestone: "assets/octicons/milestone.svg",
  eye: "assets/octicons/eye.svg",
  table: "assets/octicons/table.svg",
  plusCircle: "assets/octicons/plus-circle.svg",
};

const GH_NAMED_COLOR = {
  GRAY: { dark: "#8b949e", light: "#59636e" },
  BLUE: { dark: "#4493f8", light: "#0969da" },
  GREEN: { dark: "#3fb950", light: "#1a7f37" },
  YELLOW: { dark: "#d29922", light: "#9a6700" },
  ORANGE: { dark: "#db6d28", light: "#bc4c00" },
  RED: { dark: "#f85149", light: "#cf222e" },
  PINK: { dark: "#db61a2", light: "#bf3989" },
  PURPLE: { dark: "#a371f7", light: "#8250df" },
};

function ghNamedHex(color, isLight = false) {
  const c = String(color || "").toUpperCase();
  if (/^#?[0-9A-F]{6}$/.test(c)) return c.startsWith("#") ? c : `#${c}`;
  const entry = GH_NAMED_COLOR[c];
  if (!entry) return null;
  return isLight ? entry.light : entry.dark;
}

function formatIsoDate(iso) {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return String(iso || "");
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const mon = months[Number(m[2]) - 1];
  if (!mon) return String(iso || "");
  return `${mon} ${Number(m[3])}, ${m[1]}`;
}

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
    issueTypes(first: 25) {
      nodes { id name color description isEnabled }
    }
    projectsV2(first: 30, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes { id title url closed }
    }
    owner {
      ... on Organization {
        projectsV2(first: 30, orderBy: { field: UPDATED_AT, direction: DESC }) {
          nodes { id title url closed }
        }
        issueFields(first: 25) {
          nodes {
            __typename
            ... on IssueFieldSingleSelect { id name options { id name color } }
            ... on IssueFieldDate { id name }
            ... on IssueFieldText { id name }
            ... on IssueFieldNumber { id name }
          }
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

const UPDATE_ISSUE_TYPE_MUTATION = `mutation($issueId:ID!, $issueTypeId:ID) {
  updateIssueIssueType(input:{ issueId:$issueId, issueTypeId:$issueTypeId }) {
    issue { issueType { id name color description } }
  }
}`;

const SET_ISSUE_FIELD_VALUE_MUTATION = `mutation($issueId:ID!, $issueFields:[IssueFieldCreateOrUpdateInput!]!) {
  setIssueFieldValue(input:{ issueId:$issueId, issueFields:$issueFields }) {
    issue { id }
  }
}`;

const UPDATE_PROJECT_FIELD_MUTATION = `mutation($projectId:ID!, $itemId:ID!, $fieldId:ID!, $value:ProjectV2FieldValue!) {
  updateProjectV2ItemFieldValue(input:{ projectId:$projectId, itemId:$itemId, fieldId:$fieldId, value:$value }) {
    projectV2Item { id }
  }
}`;

const CLEAR_PROJECT_FIELD_MUTATION = `mutation($projectId:ID!, $itemId:ID!, $fieldId:ID!) {
  clearProjectV2ItemFieldValue(input:{ projectId:$projectId, itemId:$itemId, fieldId:$fieldId }) {
    projectV2Item { id }
  }
}`;

const CREATE_SUB_ISSUE_MUTATION = `mutation($input:CreateIssueInput!) {
  createIssue(input:$input) {
    issue {
      id
      number
      title
      state
      url
      issueType { name color }
      repository { nameWithOwner }
    }
  }
}`;

const ADD_SUB_ISSUE_MUTATION = `mutation($issueId:ID!, $subIssueId:ID!) {
  addSubIssue(input:{ issueId:$issueId, subIssueId:$subIssueId }) {
    subIssue {
      id
      number
      title
      state
      url
      issueType { name color }
      repository { nameWithOwner }
    }
  }
}`;

const REMOVE_SUB_ISSUE_MUTATION = `mutation($issueId:ID!, $subIssueId:ID!) {
  removeSubIssue(input:{ issueId:$issueId, subIssueId:$subIssueId }) {
    subIssue { id }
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

function unquoteGitPath(p) {
  if (!p || p.length < 2 || !p.startsWith('"') || !p.endsWith('"')) return p;
  return p.slice(1, -1).replace(/\\(["\\tnr])/g, (_, ch) => (
    ch === "t" ? "\t" : ch === "n" ? "\n" : ch === "r" ? "\r" : ch
  ));
}

function parseDiffByFile(rawDiff) {
  const map = new Map();
  if (!rawDiff) return map;
  let cur = null, lines = [];
  const flush = () => { if (cur) map.set(cur, lines); };
  for (const line of rawDiff.split("\n")) {
    const m = line.match(/^diff --git ("a\/(?:[^"\\]|\\.)+"|a\/.+?) ("b\/(?:[^"\\]|\\.)+"|b\/.+)$/);
    if (m) {
      flush();
      const bPath = unquoteGitPath(m[2]);
      cur = bPath.startsWith("b/") ? bPath.slice(2) : bPath;
      lines = [];
      continue;
    }
    if (cur) lines.push(line);
  }
  flush();
  return map;
}

const FILES_HEADER_H = 38;
const FILES_HEADER_GAP = 10;
const FILES_TREE_DIR_H = 32;
const FILES_TREE_FILE_H = 34;
const FILES_TREE_GAP = 3;
const FILES_TREE_TOP_GAP = 8;
const FILES_TREE_INDENT_PX = 18;
const FILES_TREE_MAX_DEPTH = 8;
const FILES_DIFF_LINE_H = 20;

function filesEntryTopGap(mode, entries, idx) {
  if (idx === 0) return 0;
  if (mode !== "tree") return FILES_HEADER_GAP;
  const cur = entries[idx];
  const prev = entries[idx - 1];
  if (cur.depth === 0 && (cur.kind === "dir" || prev.depth > 0)) return FILES_TREE_TOP_GAP;
  return FILES_TREE_GAP;
}

function filesEntryHeight(mode, entries, idx) {
  const topGap = filesEntryTopGap(mode, entries, idx);
  if (mode !== "tree") return FILES_HEADER_H + topGap;
  return (entries[idx].kind === "dir" ? FILES_TREE_DIR_H : FILES_TREE_FILE_H) + topGap;
}

function filesIndentPx(mode, depth) {
  if (mode !== "tree") return 0;
  return Math.min(Math.max(0, Number(depth) || 0), FILES_TREE_MAX_DEPTH) * FILES_TREE_INDENT_PX;
}

function renderTreeGuides(depth, gh) {
  const n = Math.min(Math.max(0, Number(depth) || 0), FILES_TREE_MAX_DEPTH);
  if (n === 0) return [];
  const cols = [];
  for (let d = 0; d < n; d++) {
    cols.push(
      div().w(FILES_TREE_INDENT_PX).h_full().flex_none().pl(7)
        .child(div().w(1).h_full().bg(gh.borderSubtle))
    );
  }
  return cols;
}

function estimateWrappedLines(text, availPx, charPx) {
  const maxChars = Math.max(8, Math.floor(availPx / charPx));
  const str = String(text || "");
  if (!str || str.length <= maxChars) return 1;
  let lines = 1, col = 0;
  for (const word of str.split(/\s+/)) {
    if (!word) continue;
    const w = word.length;
    if (col === 0) {
      if (w > maxChars) {
        lines += Math.floor((w - 1) / maxChars);
        col = ((w - 1) % maxChars) + 1;
      } else {
        col = w;
      }
    } else if (col + 1 + w <= maxChars) {
      col += 1 + w;
    } else {
      lines++;
      if (w > maxChars) {
        lines += Math.floor((w - 1) / maxChars);
        col = ((w - 1) % maxChars) + 1;
      } else {
        col = w;
      }
    }
  }
  return Math.max(1, lines);
}

function wrapDiffLine(raw, maxCols) {
  const s = raw || " ";
  const capped = s.length > 2000 ? `${s.slice(0, 2000)}…` : s;
  if (capped.length <= maxCols) return [capped];
  const out = [];
  for (let i = 0; i < capped.length; i += maxCols) {
    out.push(capped.slice(i, i + maxCols));
  }
  return out;
}

function normalizeRestPrFile(item) {
  const status = String(item?.status || "modified").toLowerCase();
  const changeType = status === "added" ? "ADDED"
    : status === "removed" ? "DELETED"
    : status === "renamed" ? "RENAMED"
    : status === "copied" ? "COPIED"
    : "MODIFIED";
  const additions = Number(item?.additions) || 0;
  const deletions = Number(item?.deletions) || 0;
  return {
    path: String(item?.filename || ""),
    previousPath: item?.previous_filename ? String(item.previous_filename) : null,
    additions,
    deletions,
    changes: Number(item?.changes) || (additions + deletions),
    changeType,
    status,
    hasPatch: typeof item?.patch === "string" && item.patch.length > 0,
  };
}

const runnableAgents = (list) => list.filter((a) => a?.installed && a?.run?.length && a.key !== "opencode");

const AGENT_MODELS_TTL = 5 * 60 * 1000;
const EFFORT_ORDER = ["none", "low", "medium", "high", "xhigh", "max"];
const EFFORT_LABELS = {
  "": "Default",
  none: "None",
  low: "Low",
  medium: "Med",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};
const AGENT_EFFORTS = {
  claude: ["low", "medium", "high", "xhigh", "max"],
  antigravity: ["none", "low", "medium", "high", "xhigh", "max"],
  grok: ["low", "medium", "high", "xhigh", "max"],
  codex: ["low", "medium", "high", "xhigh"],
};
const CLAUDE_ALIAS_MODELS = [
  { id: "opus", canonicalId: "claude-opus-5-6", label: "Opus 5.6", note: "opus" },
  { id: "fable", canonicalId: "claude-fable-5-2", label: "Fable 5.2", note: "fable" },
  { id: "sonnet", canonicalId: "claude-sonnet-5-6", label: "Sonnet 5.6", note: "sonnet" },
  { id: "haiku", canonicalId: "claude-haiku-5-5", label: "Haiku 5.5", note: "haiku" },
];
const AGY_DEFAULT_MODELS = [
  {
    id: "Gemini Neon",
    label: "Gemini Neon",
    defaultVariantId: "gemini-4-neon-high",
    variants: { low: "gemini-4-neon-low", medium: "gemini-4-neon-medium", high: "gemini-4-neon-high", xhigh: "gemini-4-neon-xhigh" },
    efforts: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "Gemini Carbon",
    label: "Gemini Carbon",
    defaultVariantId: "gemini-4-carbon-medium",
    variants: { low: "gemini-4-carbon-low", medium: "gemini-4-carbon-medium", high: "gemini-4-carbon-high" },
    efforts: ["low", "medium", "high"],
  },
  {
    id: "Gemini Helium",
    label: "Gemini Helium",
    defaultVariantId: "gemini-helium-high",
    variants: { low: "gemini-helium-low", medium: "gemini-helium-medium", high: "gemini-helium-high", xhigh: "gemini-helium-xhigh" },
    efforts: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "Gemini Hydrogen",
    label: "Gemini Hydrogen",
    defaultVariantId: "gemini-4-hydrogen-high",
    variants: { low: "gemini-4-hydrogen-low", medium: "gemini-4-hydrogen-medium", high: "gemini-4-hydrogen-high", xhigh: "gemini-4-hydrogen-xhigh" },
    efforts: ["low", "medium", "high", "xhigh"],
  },
  { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", note: "neon", variants: null, efforts: null },
  { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)", note: "carbon", variants: null, efforts: null },
  {
    id: "Claude Opus 5.5",
    label: "Claude Opus 5.5",
    defaultVariantId: "claude-opus-5-5-high",
    variants: { low: "claude-opus-5-5-low", medium: "claude-opus-5-5-medium", high: "claude-opus-5-5-high" },
    efforts: ["low", "medium", "high"],
  },
  {
    id: "Claude Sonnet 5.5",
    label: "Claude Sonnet 5.5",
    defaultVariantId: "claude-sonnet-5-5-high",
    variants: { low: "claude-sonnet-5-5-low", medium: "claude-sonnet-5-5-medium", high: "claude-sonnet-5-5-high" },
    efforts: ["low", "medium", "high"],
  },
];
const agentSupportsModel = (key) => ["claude", "antigravity", "grok", "codex"].includes(key);

function formatClaudeModelLabel(id) {
  const m = String(id || "").match(/^claude-(opus|fable|sonnet|haiku)-(\d+)(?:-(\d+))?(?:-(.+))?$/i);
  if (!m) return String(id || "");
  const fam = m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase();
  const ver = m[3] ? `${m[2]}.${m[3]}` : m[2];
  return m[4] ? `${fam} ${ver} (${m[4]})` : `${fam} ${ver}`;
}

function defaultModelsForAgent(agentKey) {
  if (agentKey === "claude") return CLAUDE_ALIAS_MODELS.map((m, idx) => ({ ...m, isDefault: idx === 0 }));
  if (agentKey === "antigravity") return AGY_DEFAULT_MODELS.map((m) => ({ ...m, variants: m.variants ? { ...m.variants } : null, efforts: m.efforts ? [...m.efforts] : null }));
  return [];
}

function loadStoredAgentConfig() {
  const fromShared = shared("hub.ghView.agentConfig");
  if (fromShared && typeof fromShared === "object") {
    return {
      agent: fromShared.agent || shared("hub.ghView.conflictAgent") || "claude",
      models: { ...(fromShared.models ?? {}) },
      efforts: { ...(fromShared.efforts ?? {}) },
    };
  }
  let parsed = null;
  try { parsed = JSON.parse(localStorage.getItem("ghViewAgentConfig") || "null"); } catch {}
  let fallbackAgent = "claude";
  try { fallbackAgent = localStorage.getItem("conflictAgent") || "claude"; } catch {}
  return {
    agent: parsed?.agent || shared("hub.ghView.conflictAgent") || fallbackAgent,
    models: parsed?.models && typeof parsed.models === "object" ? { ...parsed.models } : {},
    efforts: parsed?.efforts && typeof parsed.efforts === "object" ? { ...parsed.efforts } : {},
  };
}

function saveStoredAgentConfig(cfg) {
  const clean = {
    agent: cfg?.agent || "claude",
    models: { ...(cfg?.models ?? {}) },
    efforts: { ...(cfg?.efforts ?? {}) },
  };
  try { localStorage.setItem("ghViewAgentConfig", JSON.stringify(clean)); } catch {}
  try { localStorage.setItem("conflictAgent", clean.agent); } catch {}
  setShared("hub.ghView.agentConfig", clean);
  setShared("hub.ghView.conflictAgent", clean.agent);
  return clean;
}

export function parseAgyModels(stdout) {
  const groups = new Map();
  const ordered = [];
  const stripAnsi = (s) => String(s || "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  for (const rawLine of String(stdout || "").split("\n")) {
    const line = stripAnsi(rawLine.split("\r").pop() || "").trim();
    if (!line) continue;
    let id = "", rawLabel = "";
    const tab = line.indexOf("\t");
    if (tab > 0) {
      id = line.slice(0, tab).trim();
      rawLabel = line.slice(tab + 1).trim();
    } else {
      const sp = line.match(/^(\S+)\s{2,}(.+)$/);
      if (!sp) continue;
      id = sp[1].trim();
      rawLabel = sp[2].trim();
    }
    if (!id || !rawLabel) continue;
    const m = rawLabel.match(/^(.*?)\s*\((none|low|medium|high|xhigh|max)\)$/i);
    if (m) {
      const baseLabel = m[1].trim();
      const eff = m[2].toLowerCase();
      let g = groups.get(baseLabel);
      if (!g) {
        g = { id: baseLabel, label: baseLabel, defaultVariantId: id, variants: {}, efforts: [] };
        groups.set(baseLabel, g);
        ordered.push(g);
      }
      g.variants[eff] = id;
      if (!g.efforts.includes(eff)) g.efforts.push(eff);
    } else {
      ordered.push({ id, label: rawLabel, variants: null, efforts: null });
    }
  }
  for (const item of ordered) {
    if (item.efforts) {
      item.efforts.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
    }
  }
  return ordered;
}

export function parseGrokModels(stdout) {
  const items = [];
  const seen = new Set();
  for (const rawLine of String(stdout || "").split("\n")) {
    const m = rawLine.match(/^\s*([*-])\s+(\S+)(?:\s+\((default)\))?/i);
    if (!m) continue;
    const id = m[2].trim();
    if (!id || id.toLowerCase() === "default" || seen.has(id)) continue;
    seen.add(id);
    items.push({ id, label: id, isDefault: Boolean(m[3] || m[1] === "*") });
  }
  return items;
}

async function fetchModelsForAgent(agentKey) {
  if (agentKey === "antigravity") {
    const r = await exec("agy", ["models"], { cwd: "/tmp", timeout: 15_000 }).catch(() => null);
    const parsed = r?.code === 0 ? parseAgyModels(r.stdout) : [];
    return parsed.length ? parsed : defaultModelsForAgent("antigravity");
  }
  if (agentKey === "grok") {
    const r = await exec("grok", ["models"], { cwd: "/tmp", timeout: 15_000 }).catch(() => null);
    return r?.code === 0 ? parseGrokModels(r.stdout) : [];
  }
  if (agentKey === "claude") {
    const list = CLAUDE_ALIAS_MODELS.map((m) => ({ ...m }));
    const seen = new Set(list.flatMap((m) => [m.id, m.canonicalId].filter(Boolean)));
    let hasExplicitDefault = false;
    const r = await exec("sh", ["-c", 'cat "$HOME/.claude/settings.json" 2>/dev/null || true'], { cwd: "/tmp", timeout: 5_000 }).catch(() => null);
    if (r?.code === 0 && r.stdout?.trim()) {
      try {
        const cfg = JSON.parse(r.stdout);
        const defModel = typeof cfg?.model === "string" ? cfg.model.trim() : "";
        if (defModel) {
          const hit = list.find((m) => m.id === defModel || m.canonicalId === defModel);
          if (hit) {
            hit.isDefault = true;
            hasExplicitDefault = true;
          } else if (!seen.has(defModel)) {
            seen.add(defModel);
            list.push({ id: defModel, label: formatClaudeModelLabel(defModel), note: defModel, isDefault: true });
            hasExplicitDefault = true;
          }
        }
        if (cfg?.modelSettings && typeof cfg.modelSettings === "object") {
          for (const k of Object.keys(cfg.modelSettings)) {
            if (k && !seen.has(k)) {
              seen.add(k);
              const lbl = formatClaudeModelLabel(k);
              list.push({ id: k, label: lbl, note: lbl !== k ? k : "" });
            }
          }
        }
      } catch {}
    }
    if (!hasExplicitDefault && list.length) list[0].isDefault = true;
    return list;
  }
  return [];
}

function resolveAgentSelection(agent, cfg, cachedModels = null) {
  const key = agent?.key || "";
  const baseRun = Array.isArray(agent?.run) ? [...agent.run] : [];
  const rawModel = cfg?.models?.[key] ?? null;
  const modelId = typeof rawModel === "string" ? rawModel : (rawModel?.id || "");
  const savedLabel = typeof rawModel === "object" && rawModel?.label ? rawModel.label : modelId;
  const savedResolvedId = typeof rawModel === "object" && rawModel?.resolvedId ? rawModel.resolvedId : "";
  const effort = String(cfg?.efforts?.[key] || "");
  const pool = Array.isArray(cachedModels) && cachedModels.length ? cachedModels : defaultModelsForAgent(key);
  const modelEntry = modelId ? pool.find((m) => m.id === modelId || m.canonicalId === modelId) : null;
  const modelLabel = modelEntry?.label || savedLabel || "";

  let argv = baseRun;
  if (key === "antigravity") {
    if (modelEntry?.variants) {
      if (effort && modelEntry.variants[effort]) {
        argv = [...baseRun, "--model", modelEntry.variants[effort]];
      } else if (effort) {
        argv = [...baseRun, "--model", modelEntry.defaultVariantId, "--effort", effort];
      } else {
        argv = [...baseRun, "--model", modelEntry.defaultVariantId];
      }
    } else if (modelId) {
      const targetId = savedResolvedId || modelId;
      const alreadyHasEffort = Boolean(effort && targetId.toLowerCase().endsWith(`-${effort.toLowerCase()}`));
      argv = [...baseRun, "--model", targetId, ...(effort && !alreadyHasEffort ? ["--effort", effort] : [])];
    } else if (effort) {
      argv = [...baseRun, "--effort", effort];
    }
  } else if (key === "claude" || key === "grok") {
    argv = [...baseRun, ...(modelId ? ["--model", modelId] : []), ...(effort ? ["--effort", effort] : [])];
  } else if (key === "codex") {
    argv = [...baseRun, ...(modelId ? ["--model", modelId] : []), ...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : [])];
  }

  const parts = [];
  if (modelLabel) parts.push(modelLabel);
  if (effort) parts.push(EFFORT_LABELS[effort] ?? effort);
  return {
    argv,
    modelId,
    modelLabel,
    effort,
    summary: parts.join(" · "),
  };
}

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
    if (this.p?.kind === "insights") {
      this.lightbox = null;
      this.insights = new InsightsView();
      this.insights.init(this.p, cx);
      return;
    }
    this.insights = null;
    if (this.p?.role === "stack-menu") {
      this.lightbox = null;
      this.handle = cx.focus_handle();
    if (this.p?.overlay) this.handle.focus();
      this.handle.focus();
      return;
    }
    if (this.p?.role === "conflict-agent-menu" || this.p?.role === "agent-action-menu") {
      this.lightbox = null;
      this.handle = cx.focus_handle();
    if (this.p?.overlay) this.handle.focus();
      this.handle.focus();
      const cfg = this.p?.agentConfig ? {
        agent: this.p.agentConfig.agent || this.p?.selectedKey || "claude",
        models: { ...(this.p.agentConfig.models ?? {}) },
        efforts: { ...(this.p.agentConfig.efforts ?? {}) },
      } : loadStoredAgentConfig();
      const agents = Array.isArray(this.p?.agents) ? this.p.agents : [];
      const initKey = agents.some((a) => a.key === (this.p?.selectedKey || cfg.agent))
        ? (this.p?.selectedKey || cfg.agent)
        : (agents[0]?.key || "claude");
      this.pickAgentKey = initKey;
      this.pickConfig = { ...cfg, agent: initKey };
      this.ensureAgentModels(initKey, cx);
      return;
    }
    if (this.p?.role === "sidebar-picker") {
      this.lightbox = null;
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
    this.lightbox = null;
    this.viewId = `ghv-${Date.now()}-${ghViewSeq++}`;
    this.lastMutatedAt = shared("hub.github.mutated")?.at ?? 0;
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

  bumpSidebarTick(cx) {
    setShared("hub.ghView.sidebarTick", Date.now());
    cx?.notify();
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

  // Marks this item as edited on GitHub, and the `also` ones of the same repository. Bound to the item
  // on screen now, which may be another one by the time GitHub answers.
  cacheTouch() {
    const { repoName, repo, number } = this.p ?? {};
    const same = (x) => !x.repoName || x.repoName.toLowerCase() === String(repoName).toLowerCase();
    return (also = []) => ghCacheTouch(repoName, [number, ...also.filter(same).map((x) => x.number)], repo || null);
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
    const touch = this.cacheTouch();
    cx.spawn(async (cx) => {
      const res = await exec("sh", [
        "-c",
        'printf "%s" "$1" | gh api -X "$2" "$3" --input - >/dev/null',
        "sh",
        payload,
        method,
        target.endpoint,
      ], { cwd: this.p?.repo || undefined, timeout: 20_000 }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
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

  load(cx, opts = {}) {
    const p = this.p;
    if (!p?.repoName || !p?.number) return;
    const expectMergedNums = Array.isArray(opts?.expectMergedNums) && opts.expectMergedNums.length
      ? opts.expectMergedNums.map(Number).filter((n) => Number.isFinite(n) && n > 0)
      : null;
    const expectDraft = typeof opts?.expectDraft === "boolean" ? opts.expectDraft : null;
    const retryCount = Number(opts?.retryCount || 0);
    const forceFetch = Boolean(opts?.force || expectMergedNums || expectDraft !== null);
    const maxAgeMs = opts?.maxAgeMs;
    if (forceFetch) invalidateGhPrefetch(p.repoName, p.kind, p.number);
    this.loading = true;
    this.error = null;
    this.mergeConfirming = false;
    this.showMergeMenu = false;
    this.expandedCommitGroups.clear();
    this.expandedMentionGroups.clear();
    this.conflictFiles = null;
    this.conflictFilesLoading = false;
    this.showAllConflictFiles = false;
    this.mergeError = null;
    this.diffLoading = false;
    this.diffLoaded = false;
    this.diffMap = null;
    this.diffError = null;
    this.restPrFiles = null;
    this.fileDiffLoading.clear();
    this.fileDiffFailed.clear();
    this.invalidateFilesRows();
    const seq = (this.seq = (this.seq ?? 0) + 1);
    const [owner, repo] = p.repoName.split("/");
    const isPr = p.kind === "pr";
    const hasWarmPrefetch = !forceFetch && Boolean(getFreshPrefetch(p.repoName, p.kind, p.number, maxAgeMs));

    // Stale-while-revalidate: paint immediately from local SQLite cache (~25ms)
    // unless hover-prefetch already has a fresh live bundle ready.
    if (!this.issue && !hasWarmPrefetch && !checking()) {
      cx.spawn(async (cxCache) => {
        try {
          const cached = await ghCacheGet(p.repoName, p.number, { cwd: p.repo || undefined });
          if (this.seq !== seq || this.issue || !cached?.ok || !cached.found || !cached.item) return;
          const it = cached.item;
          this._cachedSnap = {
            title: String(it.title || ""),
            state: String(it.state || "OPEN").toUpperCase(),
            draft: Boolean(it.draft),
            comments: Array.isArray(cached.comments) ? cached.comments.length : Number(it.comments || 0),
            updatedAt: Date.parse(it.updatedAt || "") || 0,
            labelsKey: (Array.isArray(it.labels) ? it.labels : []).map((l) => l?.name || "").sort().join("|"),
          };
          const itemIsPr = isPr || it.kind === "pr";
          const cIssue = {
            number: it.number,
            title: it.title || p.title || `#${it.number}`,
            body: it.body || "",
            body_html: "",
            state: String(it.state || "OPEN").toLowerCase() === "open" ? "open" : "closed",
            html_url: it.url || p.url || "",
            created_at: it.createdAt || "",
            updated_at: it.updatedAt || "",
            closed_at: it.closedAt || null,
            locked: Boolean(it.locked),
            user: { login: it.author || "", avatar_url: "" },
            labels: Array.isArray(it.labels) ? it.labels : [],
            assignees: (it.assignees ?? []).map((login) => ({ login, avatar_url: "" })),
            milestone: it.milestone ? { title: it.milestone } : null,
            ...(itemIsPr ? { pull_request: { url: it.url || "" } } : {}),
          };
          const cPr = itemIsPr
            ? {
                state: String(it.state || "OPEN").toUpperCase(),
                isDraft: Boolean(it.draft),
                headRefName: it.branch || "",
                baseRefName: it.base || "",
                additions: Number(it.additions) || 0,
                deletions: Number(it.deletions) || 0,
                changedFiles: 0,
                reviewDecision: it.reviewDecision || "",
                statusCheckRollup: [],
                files: [],
                commits: [],
                mergedAt: it.mergedAt || null,
                mergedBy: null,
              }
            : null;
          const cBody = parseRichBody(cIssue.body, "", p.repoName);
          const cAuthor = cIssue.user.login;
          const cTimeline = (cached.comments ?? []).map((cm, idx) => {
            const au = cm.author || "unknown";
            return {
              id: `cache-c-${cm.id || idx}`,
              dbId: cm.id || idx,
              kind: "comment",
              author: au,
              avatarUrl: "",
              isAuthor: au === cAuthor,
              badge: au === cAuthor ? "Author" : "",
              at: Date.parse(cm.createdAt || "") || 0,
              rawBody: cm.body || "",
              bodyHtml: "",
              parsed: parseRichBody(cm.body || "", "", p.repoName),
              reactions: null,
              url: cIssue.html_url,
            };
          });
          // Prewarm inline token caches before notifying so render() never parses markdown.
          const cBaseCtx = {
            repoName: p.repoName || "",
            number: p.number || null,
            title: cIssue.title || p.title || "",
            state: cPr?.state || (cIssue.state || "open").toUpperCase(),
            isDraft: Boolean(cPr?.isDraft),
          };
          const cCtxFor = (parsed) => ({
            ...cBaseCtx,
            htmlLinks: parsed?.htmlLinks || new Map(),
            refDefs: parsed?.refDefs || null,
            footnoteIndex: parsed?.blocks?.footnoteIndex || null,
          });
          const yieldCacheTick = () => new Promise((r) => cxCache.timer.after(0, () => r()));
          let sliceStart = Date.now();
          prewarmBlocks(cBody.blocks, cCtxFor(cBody));
          for (const item of cTimeline) {
            if (Date.now() - sliceStart >= 12) {
              await yieldCacheTick();
              if (this.seq !== seq || this.issue) return;
              sliceStart = Date.now();
            }
            if (item.parsed) prewarmBlocks(item.parsed.blocks, cCtxFor(item.parsed));
          }
          if (this.seq !== seq || this.issue) return;
          this.issue = cIssue;
          if (cPr) {
            this.pr = cPr;
            this.prMeta = {
              id: "",
              mergeable: "UNKNOWN",
              mergeStateStatus: "UNKNOWN",
              merged: cPr.state === "MERGED",
              mergedAt: cPr.mergedAt,
              mergedBy: null,
            };
          }
          if (cached.parent) this.parentIssue = cached.parent;
          if (Array.isArray(cached.subIssues) && cached.subIssues.length) {
            this.subIssues = cached.subIssues;
          }
          if (it.subTotal > 0 || (cached.subIssues?.length ?? 0) > 0) {
            const tot = Math.max(Number(it.subTotal || 0), cached.subIssues?.length ?? 0);
            const cmp = Number(it.subCompleted || 0);
            this.subIssuesSummary = {
              total: tot,
              completed: cmp,
              percentCompleted: tot > 0 ? Math.round((cmp / tot) * 100) : 0,
            };
          }
          this.bodyParsed = cBody;
          this.timeline = cTimeline;
          cxCache.notify();
        } catch {}
      });
    }

    cx.spawn(async (cx) => {
      try {
        const { tokenRes, issueRes, commentsRes, prRes, reviewsRes, reviewCommentsRes, detailsRes } =
          await fetchOrReuseGhItem(
            { repoName: p.repoName, number: p.number, kind: isPr ? "pr" : "issue", repo: p.repo || null },
            { force: forceFetch, maxAgeMs },
          );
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
        const timelineEvents = [];
        const mentionsMap = new Map();
        let commits = [];
        let commitsTotalCount = 0;
        let viewerLogin = "";
        let repoId = "";
        let gqlNode = null;

        if (detailsRes?.stdout) {
          try {
            const gqlData = JSON.parse(detailsRes.stdout || "{}")?.data;
            viewerLogin = gqlData?.viewer?.login || "";
            const repoNode = gqlData?.repository;
            repoId = repoNode?.id || "";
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
                id: prNode.id || "",
                mergeable: String(prNode.mergeable || pr?.mergeable || "UNKNOWN").toUpperCase(),
                mergeStateStatus: String(prNode.mergeStateStatus || pr?.mergeStateStatus || "UNKNOWN").toUpperCase(),
                canBeRebased: Boolean(prNode.canBeRebased),
                viewerCanUpdateBranch: Boolean(prNode.viewerCanUpdateBranch),
                baseRefTipOid: prNode.baseRef?.target?.oid || "",
                headRefExists: Boolean(prNode.headRef?.name),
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
            }
            const rawTimelineNodes = gqlNode?.timelineItems?.nodes ?? [];
            const mergedTimes = rawTimelineNodes
              .filter((ev) => ev?.__typename === "MergedEvent")
              .map((ev) => Date.parse(ev.createdAt || "") || 0);
            for (const ev of rawTimelineNodes) {
              const tn = ev?.__typename;
              if (!tn) continue;
              const at = Date.parse(ev.createdAt || "") || 0;
              const actor = ev.actor?.login || "unknown";
              const avatarUrl = ev.actor?.avatarUrl || "";
              if (tn === "AddedToStackEvent" || tn === "RemovedFromStackEvent") {
                stackEvents.push({
                  id: `sev-${ev.id || `${tn}-${ev.createdAt}`}`,
                  kind: "stack_event",
                  action: tn === "AddedToStackEvent" ? "added" : "removed",
                  stackNumber: Number(ev.stackNumber || prStack?.number || 0),
                  actor,
                  avatarUrl,
                  at,
                });
                continue;
              }
              if (tn === "CrossReferencedEvent") {
                const src = ev.source;
                if (!src?.number) continue;
                const srcKind = src.__typename === "PullRequest" ? "pr" : "issue";
                const srcRepo = src.repository?.nameWithOwner || p.repoName;
                const key = `${srcKind}:${srcRepo.toLowerCase()}#${src.number}`;
                const prev = mentionsMap.get(key);
                const entry = {
                  id: ev.id || key,
                  kind: srcKind,
                  number: Number(src.number),
                  title: src.title || `#${src.number}`,
                  state: String(src.state || "OPEN").toUpperCase(),
                  isDraft: Boolean(src.isDraft),
                  url: src.url || `https://github.com/${srcRepo}/${srcKind === "pr" ? "pull" : "issues"}/${src.number}`,
                  repoName: srcRepo,
                  willCloseTarget: Boolean(ev.willCloseTarget || prev?.willCloseTarget),
                  at: Math.max(at, prev?.at || 0),
                };
                mentionsMap.set(key, entry);
                timelineEvents.push({
                  id: `tev-${ev.id || `${tn}-${key}`}`,
                  kind: "timeline_event",
                  eventType: "cross_referenced",
                  actor,
                  avatarUrl,
                  at,
                  source: { ...entry, willCloseTarget: Boolean(ev.willCloseTarget) },
                });
                continue;
              }
              if (tn === "ReferencedEvent") {
                if (!ev.commit?.oid) continue;
                timelineEvents.push({
                  id: `tev-${ev.id || `${tn}-${ev.commit.oid}`}`,
                  kind: "timeline_event",
                  eventType: "referenced",
                  actor,
                  avatarUrl,
                  at,
                  commit: {
                    oid: ev.commit.oid,
                    shortOid: ev.commit.abbreviatedOid || ev.commit.oid.slice(0, 7),
                    headline: ev.commit.messageHeadline || "(commit)",
                    body: String(ev.commit.messageBody || "").trim(),
                    repoName: ev.commitRepository?.nameWithOwner || p.repoName,
                    url: ev.commit.commitUrl || `https://github.com/${ev.commitRepository?.nameWithOwner || p.repoName}/commit/${ev.commit.oid}`,
                  },
                });
                continue;
              }
              if (tn === "AssignedEvent" || tn === "UnassignedEvent") {
                const target = ev.assignee?.login || "";
                if (!target) continue;
                timelineEvents.push({
                  id: `tev-${ev.id || `${tn}-${ev.createdAt}-${target}`}`,
                  kind: "timeline_event",
                  eventType: tn === "AssignedEvent" ? "assigned" : "unassigned",
                  actor,
                  avatarUrl,
                  target,
                  targetAvatarUrl: ev.assignee?.avatarUrl || "",
                  at,
                });
                continue;
              }
              if (tn === "LabeledEvent" || tn === "UnlabeledEvent") {
                if (!ev.label?.name) continue;
                timelineEvents.push({
                  id: `tev-${ev.id || `${tn}-${ev.createdAt}-${ev.label.name}`}`,
                  kind: "timeline_event",
                  eventType: tn === "LabeledEvent" ? "labeled" : "unlabeled",
                  actor,
                  avatarUrl,
                  label: { name: ev.label.name, color: ev.label.color || "" },
                  at,
                });
                continue;
              }
              if (tn === "ClosedEvent") {
                if (isPr && mergedTimes.some((mt) => Math.abs(at - mt) <= 5000)) continue;
                timelineEvents.push({
                  id: `tev-${ev.id || `${tn}-${ev.createdAt}`}`,
                  kind: "timeline_event",
                  eventType: "closed",
                  actor,
                  avatarUrl,
                  stateReason: String(ev.stateReason || "").toUpperCase(),
                  at,
                });
                continue;
              }
              if (tn === "ReopenedEvent") {
                timelineEvents.push({
                  id: `tev-${ev.id || `${tn}-${ev.createdAt}`}`,
                  kind: "timeline_event",
                  eventType: "reopened",
                  actor,
                  avatarUrl,
                  at,
                });
                continue;
              }
              if (tn === "MergedEvent") {
                timelineEvents.push({
                  id: `tev-${ev.id || `${tn}-${ev.createdAt}`}`,
                  kind: "timeline_event",
                  eventType: "merged",
                  actor,
                  avatarUrl,
                  mergeRefName: ev.mergeRefName || pr?.baseRefName || "main",
                  commitOid: ev.commit?.oid || "",
                  commitShort: ev.commit?.abbreviatedOid || "",
                  commitUrl: ev.commit?.commitUrl || "",
                  at,
                });
                continue;
              }
              if (tn === "HeadRefDeletedEvent" || tn === "HeadRefRestoredEvent") {
                timelineEvents.push({
                  id: `tev-${ev.id || `${tn}-${ev.createdAt}`}`,
                  kind: "timeline_event",
                  eventType: tn === "HeadRefDeletedEvent" ? "head_ref_deleted" : "head_ref_restored",
                  actor,
                  avatarUrl,
                  headRefName: ev.headRefName || pr?.headRefName || "",
                  at,
                });
                continue;
              }
              if (tn === "ReadyForReviewEvent" || tn === "ConvertToDraftEvent") {
                timelineEvents.push({
                  id: `tev-${ev.id || `${tn}-${ev.createdAt}`}`,
                  kind: "timeline_event",
                  eventType: tn === "ReadyForReviewEvent" ? "ready_for_review" : "convert_to_draft",
                  actor,
                  avatarUrl,
                  at,
                });
                continue;
              }
              if (tn === "ReviewRequestedEvent" || tn === "ReviewRequestRemovedEvent") {
                const rr = ev.requestedReviewer;
                const target = rr?.__typename === "Team" ? (rr.name || rr.slug || "") : (rr?.login || "");
                if (!target) continue;
                timelineEvents.push({
                  id: `tev-${ev.id || `${tn}-${ev.createdAt}-${target}`}`,
                  kind: "timeline_event",
                  eventType: tn === "ReviewRequestedEvent" ? "review_requested" : "review_request_removed",
                  actor,
                  avatarUrl,
                  target,
                  at,
                });
                continue;
              }
              if (tn === "MilestonedEvent" || tn === "DemilestonedEvent") {
                if (!ev.milestoneTitle) continue;
                timelineEvents.push({
                  id: `tev-${ev.id || `${tn}-${ev.createdAt}`}`,
                  kind: "timeline_event",
                  eventType: tn === "MilestonedEvent" ? "milestoned" : "demilestoned",
                  actor,
                  avatarUrl,
                  milestoneTitle: ev.milestoneTitle,
                  at,
                });
                continue;
              }
              if (tn === "RenamedTitleEvent") {
                timelineEvents.push({
                  id: `tev-${ev.id || `${tn}-${ev.createdAt}`}`,
                  kind: "timeline_event",
                  eventType: "renamed",
                  actor,
                  avatarUrl,
                  previousTitle: ev.previousTitle || "",
                  currentTitle: ev.currentTitle || "",
                  at,
                });
                continue;
              }
              if (tn === "LockedEvent" || tn === "UnlockedEvent") {
                timelineEvents.push({
                  id: `tev-${ev.id || `${tn}-${ev.createdAt}`}`,
                  kind: "timeline_event",
                  eventType: tn === "LockedEvent" ? "locked" : "unlocked",
                  actor,
                  avatarUrl,
                  lockReason: ev.lockReason || "",
                  at,
                });
              }
            }
          } catch {}
        }
        const mentions = [...mentionsMap.values()].sort((a, b) => (b.at || 0) - (a.at || 0));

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
        const issueType = !isPr && gqlNode?.issueType?.name
          ? {
              id: gqlNode.issueType.id || "",
              name: gqlNode.issueType.name,
              color: String(gqlNode.issueType.color || "GRAY").toUpperCase(),
              description: gqlNode.issueType.description || "",
            }
          : null;
        const issueFields = !isPr
          ? (gqlNode?.issueFieldValues?.nodes ?? [])
              .map((fv) => {
                const tn = fv?.__typename;
                const f = fv?.field;
                if (!f?.id || !f?.name) return null;
                if (tn === "IssueFieldSingleSelectValue") {
                  return {
                    id: f.id,
                    valueId: fv.id || "",
                    name: f.name,
                    kind: "single_select",
                    optionId: fv.optionId || "",
                    value: fv.name || "",
                    rawValue: fv.name || "",
                    color: String(fv.color || "GRAY").toUpperCase(),
                    options: (f.options ?? []).map((o) => ({
                      id: o.id,
                      name: o.name,
                      color: String(o.color || "GRAY").toUpperCase(),
                    })),
                  };
                }
                if (tn === "IssueFieldDateValue") {
                  return {
                    id: f.id,
                    valueId: fv.id || "",
                    name: f.name,
                    kind: "date",
                    value: formatIsoDate(fv.value),
                    rawValue: String(fv.value || "").slice(0, 10),
                  };
                }
                if (tn === "IssueFieldNumberValue") {
                  return {
                    id: f.id,
                    valueId: fv.id || "",
                    name: f.name,
                    kind: "number",
                    value: fv.value != null ? String(fv.value) : "",
                    rawValue: fv.value != null ? String(fv.value) : "",
                  };
                }
                if (tn === "IssueFieldTextValue") {
                  return {
                    id: f.id,
                    valueId: fv.id || "",
                    name: f.name,
                    kind: "text",
                    value: String(fv.value || ""),
                    rawValue: String(fv.value || ""),
                  };
                }
                return null;
              })
              .filter(Boolean)
              .sort((a, b) => {
                const rank = (k) => (k === "single_select" ? 0 : k === "date" ? 1 : 2);
                return rank(a.kind) - rank(b.kind);
              })
          : [];
        const issueFieldNames = new Set(issueFields.map((f) => f.name.toLowerCase()));
        const projects = (gqlNode?.projectItems?.nodes ?? [])
          .filter((it) => it?.project?.title)
          .map((it) => {
            const valByFieldId = new Map();
            for (const fv of it.fieldValues?.nodes ?? []) {
              const fid = fv?.field?.id;
              if (!fid) continue;
              if (fv.__typename === "ProjectV2ItemFieldSingleSelectValue") {
                valByFieldId.set(fid, { kind: "single_select", value: fv.name || "", rawValue: fv.name || "", color: String(fv.color || "GRAY").toUpperCase(), optionId: fv.optionId || "" });
              } else if (fv.__typename === "ProjectV2ItemFieldDateValue") {
                valByFieldId.set(fid, { kind: "date", value: formatIsoDate(fv.date), rawValue: String(fv.date || "").slice(0, 10) });
              } else if (fv.__typename === "ProjectV2ItemFieldNumberValue") {
                valByFieldId.set(fid, { kind: "number", value: fv.number != null ? String(fv.number) : "", rawValue: fv.number != null ? String(fv.number) : "" });
              } else if (fv.__typename === "ProjectV2ItemFieldTextValue") {
                valByFieldId.set(fid, { kind: "text", value: fv.text || "", rawValue: fv.text || "" });
              } else if (fv.__typename === "ProjectV2ItemFieldIterationValue") {
                valByFieldId.set(fid, { kind: "iteration", value: fv.title || "", rawValue: fv.title || "" });
              }
            }
            const skipTypes = new Set(["TITLE", "ASSIGNEES", "LABELS", "LINKED_PULL_REQUESTS", "REPOSITORY", "MILESTONE", "REVIEWERS", "TRACKED_BY", "TRACKS", "PARENT_ISSUE", "SUB_ISSUES_PROGRESS", "ISSUE_TYPE", "CREATED", "UPDATED", "CLOSED"]);
            let statusField = null;
            const extraFields = [];
            for (const fld of it.project.fields?.nodes ?? []) {
              if (!fld?.id || !fld?.name) continue;
              const lowerName = fld.name.toLowerCase();
              if (fld.__typename === "ProjectV2SingleSelectField") {
                const cur = valByFieldId.get(fld.id) ?? null;
                const entry = {
                  id: fld.id,
                  name: fld.name,
                  kind: "single_select",
                  value: cur?.value || "",
                  rawValue: cur?.rawValue || "",
                  color: cur?.color || "GRAY",
                  optionId: cur?.optionId || "",
                  options: (fld.options ?? []).map((o) => ({ id: o.id, name: o.name, color: String(o.color || "GRAY").toUpperCase() })),
                };
                if (lowerName === "status" && !statusField) statusField = entry;
                else if (!issueFieldNames.has(lowerName) && (entry.options.length > 0 || entry.value)) extraFields.push(entry);
              } else if (fld.__typename === "ProjectV2Field" && !skipTypes.has(String(fld.dataType || "").toUpperCase())) {
                if (issueFieldNames.has(lowerName)) continue;
                const cur = valByFieldId.get(fld.id) ?? null;
                extraFields.push({
                  id: fld.id,
                  name: fld.name,
                  kind: String(fld.dataType || "TEXT").toLowerCase(),
                  value: cur?.value || "",
                  rawValue: cur?.rawValue || "",
                });
              } else if (fld.__typename === "ProjectV2IterationField") {
                if (issueFieldNames.has(lowerName)) continue;
                const cur = valByFieldId.get(fld.id) ?? null;
                extraFields.push({
                  id: fld.id,
                  name: fld.name,
                  kind: "iteration",
                  value: cur?.value || "",
                  rawValue: cur?.rawValue || "",
                });
              }
            }
            return {
              id: it.id,
              projectId: it.project.id || "",
              title: it.project.title,
              url: it.project.url || "",
              status: statusField?.value || "",
              statusField,
              extraFields,
            };
          });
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
        const parentIssue = !isPr && gqlNode?.parent?.number
          ? {
              id: gqlNode.parent.id || "",
              number: Number(gqlNode.parent.number),
              title: gqlNode.parent.title || `#${gqlNode.parent.number}`,
              state: String(gqlNode.parent.state || "OPEN").toUpperCase(),
              url: gqlNode.parent.url || "",
              repoName: gqlNode.parent.repository?.nameWithOwner || p.repoName,
            }
          : null;
        const subIssues = !isPr
          ? (gqlNode?.subIssues?.nodes ?? [])
              .filter((s) => s?.number)
              .map((s) => ({
                id: s.id || "",
                number: Number(s.number),
                title: s.title || `#${s.number}`,
                state: String(s.state || "OPEN").toUpperCase(),
                url: s.url || "",
                repoName: s.repository?.nameWithOwner || p.repoName,
                issueType: s.issueType?.name ? { name: s.issueType.name, color: String(s.issueType.color || "GRAY").toUpperCase() } : null,
                assignees: (s.assignees?.nodes ?? []).filter((a) => a?.login).map((a) => ({ login: a.login, avatarUrl: a.avatarUrl || "" })),
              }))
          : [];
        const subIssuesSummary = !isPr && gqlNode?.subIssuesSummary
          ? {
              total: Number(gqlNode.subIssuesSummary.total || subIssues.length),
              completed: Number(gqlNode.subIssuesSummary.completed || 0),
              percentCompleted: Number(gqlNode.subIssuesSummary.percentCompleted || 0),
            }
          : { total: subIssues.length, completed: subIssues.filter((s) => s.state === "CLOSED").length, percentCompleted: 0 };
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
          issueType,
          issueFields,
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
        for (const ev of [...stackEvents, ...timelineEvents]) {
          if (ev.avatarUrl) avatarUrls.add(ev.avatarUrl);
          if (ev.targetAvatarUrl) avatarUrls.add(ev.targetAvatarUrl);
        }
        for (const sub of subIssues) {
          for (const a of sub.assignees ?? []) {
            if (a.avatarUrl) avatarUrls.add(a.avatarUrl);
          }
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
        for (const ev of [...stackEvents, ...timelineEvents]) {
          timeline.push(ev);
        }
        timeline.sort((a, b) => a.at - b.at);

        // Collapse consecutive commits into commit_group and consecutive cross-references/commit-references by the same actor into mention_group.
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
          } else if (item.kind === "timeline_event" && (item.eventType === "referenced" || item.eventType === "cross_referenced")) {
            const isClosingLink = item.eventType === "cross_referenced" && Boolean(item.source?.willCloseTarget);
            const refEntry = item.eventType === "referenced"
              ? { kind: "commit", key: `cm:${item.commit.oid}`, commit: item.commit, at: item.at }
              : { kind: item.source.kind, key: `${item.source.kind}:${item.source.repoName.toLowerCase()}#${item.source.number}`, source: item.source, at: item.at };
            const prev = groupedTimeline[groupedTimeline.length - 1];
            if (!isClosingLink && prev && prev.kind === "mention_group" && !prev.willClose && prev.actor.toLowerCase() === item.actor.toLowerCase()) {
              if (!prev.seenKeys.has(refEntry.key)) {
                prev.seenKeys.add(refEntry.key);
                prev.entries.push(refEntry);
              }
              prev.at = Math.max(prev.at, item.at);
            } else {
              groupedTimeline.push({
                id: `mg-${item.id}`,
                kind: "mention_group",
                willClose: isClosingLink,
                actor: item.actor,
                avatarUrl: item.avatarUrl,
                entries: [refEntry],
                seenKeys: new Set([refEntry.key]),
                at: item.at,
              });
            }
          } else {
            groupedTimeline.push(item);
          }
        }

        let needsStateRetry = false;
        if (isPr && expectMergedNums?.length) {
          const expectSet = new Set(expectMergedNums);
          const curNum = Number(p.number);
          const nowIso = new Date().toISOString();
          if (expectSet.has(curNum) && String(pr?.state || "").toUpperCase() !== "MERGED") {
            needsStateRetry = true;
            if (pr) pr.state = "MERGED";
            if (issue) issue.state = "closed";
            if (prMeta) {
              prMeta.merged = true;
              if (!prMeta.mergedAt) prMeta.mergedAt = nowIso;
            }
          }
          if (prStack?.entries?.length) {
            let stackStale = false;
            const nextEntries = prStack.entries.map((e) => {
              if (expectSet.has(Number(e.number)) && e.state !== "MERGED") {
                stackStale = true;
                return { ...e, state: "MERGED" };
              }
              return e;
            });
            if (stackStale) {
              needsStateRetry = true;
              prStack = { ...prStack, entries: nextEntries };
            }
          }
        }
        if (isPr && expectDraft !== null) {
          const curNum = Number(p.number);
          if (pr && Boolean(pr.isDraft) !== expectDraft) {
            needsStateRetry = true;
            pr.isDraft = expectDraft;
          }
          if (!expectDraft && prMeta?.mergeStateStatus === "DRAFT") {
            needsStateRetry = true;
            prMeta.mergeStateStatus = "UNKNOWN";
          }
          if (!expectDraft && pr?.mergeStateStatus === "DRAFT") {
            needsStateRetry = true;
            pr.mergeStateStatus = "UNKNOWN";
          }
          if (prStack?.entries?.length) {
            let stackStale = false;
            const nextEntries = prStack.entries.map((e) => {
              if (Number(e.number) === curNum && Boolean(e.isDraft) !== expectDraft) {
                stackStale = true;
                return { ...e, isDraft: expectDraft };
              }
              return e;
            });
            if (stackStale) {
              needsStateRetry = true;
              prStack = { ...prStack, entries: nextEntries };
            }
          }
        }

        // Prewarm inline token caches BEFORE assigning state or calling setShared()
        // so an intervening redraw can never cold-parse markdown inside render().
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
        let sliceStart = Date.now();
        prewarmBlocks(bodyParsed.blocks, ctxFor(bodyParsed));
        collectCode(bodyParsed.blocks);
        for (const item of groupedTimeline) {
          if (item.kind === "commit_group" || item.kind === "stack_event" || item.kind === "timeline_event" || item.kind === "mention_group") continue;
          if (Date.now() - sliceStart >= 12) {
            await yieldTick();
            if (this.seq !== seq) return;
            sliceStart = Date.now();
          }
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
        if (this.seq !== seq) return;

        this.issue = issue;
        this.pr = pr && this.restPrFiles?.length
          ? { ...pr, files: this.restPrFiles }
          : pr;
        this.invalidateFilesRows();
        this.prMeta = prMeta;
        this.prStack = prStack;
        this.mentions = mentions;
        this.repoId = repoId;
        this.parentIssue = parentIssue;
        this.subIssues = subIssues;
        this.subIssuesSummary = subIssuesSummary;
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

        // Propagate fresh live state back to github-panel and local gh-cache when changed.
        if (!checking() && issue && Number(issue.number) > 0) {
          const liveState = String(pr?.state || (issue.state || "open")).toUpperCase();
          const liveDraft = isPr ? Boolean(pr?.isDraft) : false;
          const liveLabels = Array.isArray(issue.labels)
            ? issue.labels.map((l) => ({ name: l?.name || "", color: l?.color || "" })).filter((l) => l.name)
            : [];
          const liveUpdatedAt = Date.parse(issue.updated_at || "") || 0;
          const liveComments = Array.isArray(comments) ? comments.length : Number(issue.comments || 0);
          const liveSnap = {
            title: String(issue.title || ""),
            state: liveState,
            draft: liveDraft,
            comments: liveComments,
            updatedAt: liveUpdatedAt,
            labelsKey: liveLabels.map((l) => l.name).sort().join("|"),
          };
          const prevSnap = this._cachedSnap;
          const changed = !prevSnap
            || prevSnap.title !== liveSnap.title
            || prevSnap.state !== liveSnap.state
            || prevSnap.draft !== liveSnap.draft
            || prevSnap.comments !== liveSnap.comments
            || prevSnap.labelsKey !== liveSnap.labelsKey
            || (liveSnap.updatedAt > 0 && liveSnap.updatedAt > prevSnap.updatedAt);
          this._cachedSnap = liveSnap;
          if (changed) {
            const linkedPrs = !isPr && Array.isArray(sidebar?.development)
              ? sidebar.development.map((prRef) => ({
                  number: Number(prRef.number),
                  title: String(prRef.title || ""),
                  state: String(prRef.state || "OPEN").toUpperCase(),
                  draft: Boolean(prRef.isDraft),
                  url: String(prRef.url || ""),
                }))
              : undefined;
            const at = Date.now();
            this.lastMutatedAt = at;
            setShared("hub.github.mutated", {
              at,
              sourceViewId: this.viewId,
              fromLiveLoad: true,
              kind: isPr ? "pr" : "issue",
              repoName: p.repoName,
              repo: p.repo || null,
              number: Number(p.number),
              state: liveState,
              ...(isPr ? { draft: liveDraft } : {}),
              patch: {
                title: liveSnap.title,
                state: liveState,
                ...(isPr ? { draft: liveDraft } : {}),
                comments: liveComments,
                labels: liveLabels,
                updatedAt: liveUpdatedAt,
                ...(linkedPrs ? { linkedPrs } : {}),
              },
            });
          }
        }

        this.loadLinearIssues(seq, cx);

        this.loading = false;
        cx.notify();

        if (isPr && this.tab === "files" && !this.diffLoaded && !this.diffLoading) {
          this.loadDiff(cx);
        }

        // If GitHub's read replicas haven't caught up with a just-completed merge or ready-for-review yet, retry quietly once or twice.
        if (needsStateRetry && retryCount < 2) {
          cx.timer.after(2000, (cx2) => {
            if (this.seq === seq) {
              this.load(cx2, {
                force: true,
                ...(expectMergedNums ? { expectMergedNums } : {}),
                ...(expectDraft !== null ? { expectDraft } : {}),
                retryCount: retryCount + 1,
              });
            }
          });
        }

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
        this.highlightAll(codeQueue, ghPalette.batTheme, seq, cx);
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

  // The Linear issues this item belongs to, for the sidebar.
  loadLinearIssues(seq, cx) {
    if (checking() || !linearEnabled()) return;
    const { repoName, number, kind } = this.p;
    const closes = (this.sidebar?.closingIssues ?? []).filter((i) => i.repoName === repoName).map((i) => i.number);
    const text = kind === "pr" ? [this.pr?.headRefName, this.issue?.title, this.issue?.body].filter(Boolean).join("\n") : "";
    cx.spawn(async (cx) => {
      const res = await linearCacheLinks(repoName, number, { text, closes });
      if (this.seq !== seq || !res.ok) return;
      this.linearIssues = res.issues ?? [];
      cx.notify();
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
      this.mergeDeleteBranch = true;
      const curNum = Number(this.p.number);
      const now = Date.now();
      cx.notify();
      setShared("hub.github.mutated", {
        at: now,
        repoName,
        repo: this.p?.repo || null,
        number: curNum,
        numbers: [curNum],
        kind: "pr",
        state: "MERGED",
        sourceViewId: this.viewId,
      });
      setShared("hub.github.request", now);
      this.load(cx, { expectMergedNums: [curNum] });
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
    const curNum = Number(this.p.number);
    const num = String(curNum);
    const repoName = this.p.repoName;
    const downstackNums = (this.prStack?.entries ?? [])
      .filter((e) => e.position <= (this.prStack?.position ?? 0) && e.state === "OPEN")
      .map((e) => Number(e.number))
      .filter((n) => Number.isFinite(n) && n > 0);
    const mergedNums = [...new Set(downstackNums.length ? downstackNums : [curNum])];
    const sleep = (ms) => new Promise((r) => cx.timer.after(ms, () => r()));
    const extractErr = (obj, fallback) =>
      obj?.details?.message || obj?.message || obj?.error || obj?.failure_reason || fallback;
    const isMergedStatus = (s) => s === "merged" || s === "completed";
    const isTerminalStatus = (s) => isMergedStatus(s) || s === "enqueued" || s === "failed";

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

      // GitHub's merge-async returns `{ status: "pending", details: { uuid, message, ... } }`.
      let uuid = parsed?.details?.uuid || parsed?.uuid || "";
      let finalStatus = String(parsed?.status || "").toLowerCase();

      if ((!putRes || putRes.code !== 0) && !uuid) {
        const msg = extractErr(parsed, (putRes?.stderr || putRes?.stdout || "Failed to merge stack").trim().split("\n")[0]);
        this.merging = false;
        this.stackMergeStatus = "";
        this.mergeError = String(msg).slice(0, 220);
        cx.notify();
        return;
      }

      if (uuid && !isTerminalStatus(finalStatus)) {
        this.stackMergeStatus = "Merging stack…";
        cx.notify();
        for (let i = 0; i < 40; i++) {
          await sleep(i === 0 ? 800 : 1200);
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
          if (isMergedStatus(finalStatus) || finalStatus === "enqueued") {
            parsed = st;
            break;
          }
          if (finalStatus === "failed") {
            const msg = extractErr(st, "Stack merge failed");
            this.merging = false;
            this.stackMergeStatus = "";
            this.mergeError = String(msg).slice(0, 220);
            cx.notify();
            return;
          }
        }
      }

      // Fallback: if the async payload lacked a UUID or polling did not reach a terminal state,
      // check the PR state directly so we don't reload while GitHub is still merging the stack.
      if (!isTerminalStatus(finalStatus)) {
        this.stackMergeStatus = "Waiting for merge confirmation…";
        cx.notify();
        for (let i = 0; i < 10; i++) {
          await sleep(i === 0 ? 800 : 1200);
          if (this.seq !== seq) return;
          const chkRes = await exec("gh", [
            "pr", "view", num, "--repo", repoName, "--json", "state",
          ], { cwd: "/tmp", timeout: 15_000 }).catch(() => null);
          if (this.seq !== seq) return;
          if (chkRes?.code === 0) {
            try {
              const st = String(JSON.parse(chkRes.stdout || "{}")?.state || "").toUpperCase();
              if (st === "MERGED") {
                finalStatus = "merged";
                break;
              }
            } catch {}
          }
        }
      }

      if (finalStatus === "failed") {
        const msg = extractErr(parsed, "Stack merge failed");
        this.merging = false;
        this.stackMergeStatus = "";
        this.mergeError = String(msg).slice(0, 220);
        cx.notify();
        return;
      }

      const merged = isMergedStatus(finalStatus);
      if (merged) {
        const mergedSet = new Set(mergedNums);
        const nowIso = new Date().toISOString();
        if (this.pr) this.pr.state = "MERGED";
        if (this.issue) this.issue.state = "closed";
        if (this.prMeta) {
          this.prMeta.merged = true;
          this.prMeta.mergedAt = nowIso;
        }
        if (this.prStack?.entries?.length) {
          this.prStack = {
            ...this.prStack,
            entries: this.prStack.entries.map((e) =>
              mergedSet.has(Number(e.number)) ? { ...e, state: "MERGED" } : e
            ),
          };
        }
      }
      this.merging = false;
      this.stackMergeStatus = "";
      this.mergeConfirming = false;
      this.mergeAdminBypass = false;
      this.mergeDeleteBranch = true;
      cx.notify();
      const now = Date.now();
      setShared("hub.github.mutated", {
        at: now,
        repoName,
        repo: this.p?.repo || null,
        number: curNum,
        numbers: mergedNums,
        kind: "pr",
        state: merged ? "MERGED" : "OPEN",
        sourceViewId: this.viewId,
      });
      setShared("hub.github.request", now);
      this.load(cx, merged ? { expectMergedNums: mergedNums } : { force: true });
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

  // Runs a branch button's command. `flag` marks it under way, and its error shows in the merge box.
  // `done(answer)` may return false for an answer that is no good.
  runPrAction(cx, flag, args, { busy = true, timeout = 20_000, failed, done, loadOpts }) {
    this[flag] = busy;
    this.mergeError = null;
    cx.notify();
    const seq = this.seq;
    cx.spawn(async (cx) => {
      const res = await exec("gh", args, { cwd: "/tmp", timeout }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      if (this.seq !== seq) return;
      this[flag] = null;
      let answer = null;
      try { answer = JSON.parse(res?.stdout || "null"); } catch {}
      if (!res || res.code !== 0 || done?.(answer) === false) {
        const said = answer?.errors?.[0]?.message || answer?.message;
        this.mergeError = String(said || res?.stderr || failed).trim().split("\n")[0].slice(0, 200);
        cx.notify();
        return;
      }
      cx.notify();
      setShared("hub.github.request", Date.now());
      this.load(cx, { force: true, ...(loadOpts ?? {}) });
    });
  }

  markReadyForReview(cx) {
    if (this.markingReady || !this.p?.repoName || !this.p?.number) return;
    const curNum = Number(this.p.number);
    this.runPrAction(cx, "markingReady", ["pr", "ready", String(this.p.number), "--repo", this.p.repoName], {
      failed: "Couldn't mark PR ready for review",
      loadOpts: { expectDraft: false },
      done: () => {
        if (this.pr) {
          this.pr.isDraft = false;
          if (this.pr.mergeStateStatus === "DRAFT") this.pr.mergeStateStatus = "UNKNOWN";
        }
        if (this.prMeta?.mergeStateStatus === "DRAFT") this.prMeta.mergeStateStatus = "UNKNOWN";
        if (this.prStack?.entries?.length) {
          this.prStack = {
            ...this.prStack,
            entries: this.prStack.entries.map((e) =>
              Number(e.number) === curNum ? { ...e, isDraft: false } : e
            ),
          };
        }
        setShared("hub.github.mutated", {
          at: Date.now(),
          repoName: this.p.repoName,
          repo: this.p?.repo || null,
          number: curNum,
          numbers: [curNum],
          kind: "pr",
          draft: false,
          sourceViewId: this.viewId,
        });
      },
    });
  }

  updatePrBranch(cx) {
    if (this.updatingBranch || !this.p?.repoName || !this.p?.number) return;
    this.runPrAction(cx, "updatingBranch", ["pr", "update-branch", String(this.p.number), "--repo", this.p.repoName], {
      timeout: 30_000,
      failed: "Couldn't update branch",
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
    const cfg = loadStoredAgentConfig();
    const pref = cfg.agent || this.conflictAgentKey;
    return list.find((a) => a.key === pref)
      ?? list.find((a) => a.key === "claude")
      ?? list[0];
  }

  ensureAgentModels(agentKey, cx) {
    if (!agentSupportsModel(agentKey)) return;
    const cached = ghAgentModelsCache.get(agentKey);
    if (cached && (cached.loading || (Date.now() - cached.at < AGENT_MODELS_TTL && cached.models.length > 0))) {
      return;
    }
    const seed = cached?.models?.length ? cached.models : defaultModelsForAgent(agentKey);
    ghAgentModelsCache.set(agentKey, { models: seed, at: cached?.at ?? 0, loading: true });
    cx.spawn(async (cx) => {
      const models = await fetchModelsForAgent(agentKey).catch(() => []);
      ghAgentModelsCache.set(agentKey, {
        models: models.length ? models : seed,
        at: Date.now(),
        loading: false,
      });
      cx.notify();
    });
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

  // `subject` is how a task names this issue or pull request: number, repository, title and link.
  launchBasics(path) {
    const space = spaces().find((s) => s.active);
    const num = this.p?.number;
    const repoName = this.p?.repoName || "";
    const title = this.issue?.title || this.p?.title || "";
    const url = this.issue?.html_url || this.p?.url || (repoName ? `https://github.com/${repoName}/${path}/${num}` : "");
    const subject = `#${num}${repoName ? ` in ${repoName}` : ""}${title ? ` ("${title}")` : ""}${url ? ` (${url})` : ""}`;
    return { num, repoName, subject, launch: { space: space?.id, folder: this.resolveRepoFolder(space) } };
  }

  buildConflictLaunchSpec() {
    const { num, subject, launch } = this.launchBasics("pull");
    const headRef = this.pr?.headRefName || "";
    const baseRef = this.pr?.baseRefName || "main";
    const isCrossRepo = Boolean(this.prMeta?.isCrossRepository);
    const conflictList = this.conflictFiles?.length
      ? `Conflicting file${this.conflictFiles.length === 1 ? "" : "s"}: ${this.conflictFiles.join(", ")}.`
      : null;

    const task = [
      `Resolve the merge conflicts on PR ${subject}.`,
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

    return { ...launch, name: `resolve #${num}`, task, menuTitle: "Resolve conflicts with…", actionLabel: "Resolve conflicts" };
  }

  buildReviewLaunchSpec() {
    const { num, repoName, subject, launch } = this.launchBasics("pull");
    const headRef = this.pr?.headRefName || "";
    const baseRef = this.pr?.baseRefName || "main";
    const changedFiles = this.pr?.changedFiles ?? this.pr?.files?.length ?? 0;
    const diffSummary = this.pr
      ? `Diff summary: ${changedFiles} file${changedFiles === 1 ? "" : "s"} changed (+${this.pr.additions ?? 0} / -${this.pr.deletions ?? 0}).`
      : null;
    const stackInfo = this.prStack
      ? `This PR is part of GitHub Stack #${this.prStack.number} (position ${this.prStack.position}/${this.prStack.size}, base ${this.prStack.baseRefName}).`
      : null;

    const task = [
      `Perform a thorough code review of PR ${subject}.`,
      headRef ? `Head branch: ${headRef}, base branch: ${baseRef}.` : null,
      diffSummary,
      stackInfo,
      `Inspect the PR description, existing discussion/review comments, and full diff using \`gh pr view ${num}${repoName ? ` --repo ${repoName}` : ""} --comments\` and \`gh pr diff ${num}${repoName ? ` --repo ${repoName}` : ""}\`, plus read surrounding files in the repository as needed without modifying the working tree or switching branches.`,
      `Focus on correctness, bugs, edge cases, regressions, security, performance, maintainability, and test coverage.`,
      `Present a clear, structured review grouped by severity with exact file:line references and concrete suggestions. Do not post comments or submit a GitHub review unless asked.`,
    ].filter(Boolean).join(" ");

    return { ...launch, name: `review #${num}`, task, menuTitle: "Review PR with…", actionLabel: "Start review" };
  }

  buildIssueLaunchSpec() {
    const { num, repoName, subject, launch } = this.launchBasics("issues");
    const labels = (this.issue?.labels ?? []).map((l) => l?.name).filter(Boolean);
    const labelLine = labels.length ? `Labels: ${labels.join(", ")}.` : null;
    const milestoneLine = this.sidebar?.milestone?.title ? `Milestone: ${this.sidebar.milestone.title}.` : null;
    const linkedPrs = (this.sidebar?.linkedPrs ?? []).map((pr) => `#${pr.number}`).filter(Boolean);
    const linkedLine = linkedPrs.length ? `Linked PRs: ${linkedPrs.join(", ")}.` : null;

    const task = [
      `Work on GitHub issue ${subject}.`,
      labelLine,
      milestoneLine,
      linkedLine,
      `Read the full issue body and all comments via \`gh issue view ${num}${repoName ? ` --repo ${repoName}` : ""} --comments\`, then explore the relevant codebase.`,
      `Check \`git status\` and the current branch first; if the working tree has unrelated uncommitted changes or another active branch, avoid disturbing existing work (ask or use a clean branch/worktree).`,
      `Understand the requirements thoroughly (ask if anything is ambiguous), plan and implement the changes cleanly, and run relevant checks/tests to verify.`,
    ].filter(Boolean).join(" ");

    return { ...launch, name: `issue #${num}`, task, menuTitle: "Work on issue with…", actionLabel: "Work on issue" };
  }

  buildAgentActionLaunchSpec(action) {
    if (action === "review") return this.pr && this.p?.number ? this.buildReviewLaunchSpec() : null;
    if (action === "issue") return this.issue && this.p?.number ? this.buildIssueLaunchSpec() : null;
    return this.pr && this.p?.number ? this.buildConflictLaunchSpec() : null;
  }

  launchAgentAction(action, agent, cx) {
    const launch = this.buildAgentActionLaunchSpec(action);
    if (!launch) return;
    const chosen = agent ?? this.getSelectedConflictAgent();
    if (!chosen?.run?.length) return;
    const cfg = loadStoredAgentConfig();
    cfg.agent = chosen.key;
    this.conflictAgentKey = chosen.key;
    saveStoredAgentConfig(cfg);
    const cachedModels = ghAgentModelsCache.get(chosen.key)?.models ?? null;
    const { argv } = resolveAgentSelection(chosen, cfg, cachedModels);

    const overlayId = this.p?.overlay ?? props()?.overlay ?? null;
    if (overlayId) closeOverlay(overlayId);
    openTabOrSpace({
      space: launch.space,
      spaceName: launch.spaceName,
      createSpace: launch.createSpace,
      machine: launch.machine,
      name: launch.name,
      folder: launch.folder,
      argv,
      task: launch.task,
    });
    cx.notify();
  }

  resolveConflictsWithAgent(agent, cx) {
    this.launchAgentAction("conflict", agent, cx);
  }

  openAgentActionMenu(action) {
    const launch = this.buildAgentActionLaunchSpec(action);
    if (!launch) return;
    const agents = this.getConflictAgents();
    if (!agents.length) return;
    const chosen = this.getSelectedConflictAgent();
    const cfg = loadStoredAgentConfig();
    openOverlay({
      mod: "github-view",
      kind: "popup",
      at: "pointer",
      width: 340,
      height: 410,
      props: {
        role: "agent-action-menu",
        menuTitle: launch.menuTitle,
        actionLabel: launch.actionLabel,
        agents: agents.map((a) => ({
          key: a.key,
          name: a.name,
          icon: a.icon,
          tint: Boolean(a.tint),
          run: a.run,
        })),
        selectedKey: chosen?.key || "",
        agentConfig: cfg,
        launch,
        parentOverlay: this.p?.overlay ?? props()?.overlay ?? null,
      },
    });
  }

  openConflictAgentMenu() {
    this.openAgentActionMenu("conflict");
  }

  renderHeaderAgentButton(idPrefix, action, label, tipPrefix, chooseTip, gh, cx) {
    const chosenAgent = this.getSelectedConflictAgent();
    if (!chosenAgent) return null;
    const cfg = loadStoredAgentConfig();
    const cachedModels = ghAgentModelsCache.get(chosenAgent.key)?.models ?? null;
    const sel = resolveAgentSelection(chosenAgent, cfg, cachedModels);
    const cfgHint = sel.summary ? ` (${sel.summary})` : "";
    const agentIcon = (a, sz) => !a?.icon ? null
      : a.tint
        ? svg(a.icon).size(sz).flex_none().text_color(gh.fg)
        : image(a.icon).size(sz).flex_none();

    return h_flex().flex_none().rounded(6).overflow_hidden().border_1().border_color(gh.border)
      .child(h_flex().id(`${idPrefix}-go`).px(label ? 8 : 7).h(26).gap(5).items_center()
        .bg(gh.raised).cursor_pointer().hover((s) => s.bg(gh.hover))
        .tooltip(`${tipPrefix} with ${chosenAgent.name}${cfgHint}`)
        .on_click((_e, cx2) => this.launchAgentAction(action, chosenAgent, cx2))
        .when(Boolean(chosenAgent.icon), (ic) => ic.child(agentIcon(chosenAgent, 13)))
        .when(Boolean(label), (lbl) => lbl.child(div().text_size(12).font_medium().text_color(gh.fgStrong).child(label))))
      .child(
        div().id(`${idPrefix}-dd`).w(22).h(26).flex().items_center().justify_center()
          .border_l(1).border_color(gh.border).bg(gh.raised)
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .tooltip(`${chooseTip} (provider, model & effort)`)
          .on_click(() => this.openAgentActionMenu(action))
          .child(svg(ICON.chevronDown).size(11).text_color(gh.fgMuted))
      );
  }

  renderResolveConflictButton(idPrefix, gh, cx, compact = false) {
    const chosenAgent = this.getSelectedConflictAgent();
    if (!chosenAgent) return null;
    const cfg = loadStoredAgentConfig();
    const cachedModels = ghAgentModelsCache.get(chosenAgent.key)?.models ?? null;
    const sel = resolveAgentSelection(chosenAgent, cfg, cachedModels);
    const cfgHint = sel.summary ? ` [${sel.summary}]` : "";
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
        .tooltip(`Open ${chosenAgent.name}${cfgHint} to resolve conflicts on #${this.p?.number ?? ""}${filesHint}`)
        .on_click((_e, cx2) => this.resolveConflictsWithAgent(chosenAgent, cx2))
        .when(Boolean(chosenAgent.icon), (ic) => ic.child(agentIcon(chosenAgent, iconSz)))
        .child(div().text_size(textSz).font_semibold().text_color(gh.fgStrong).child(`Resolve with ${chosenAgent.name}`)))
      .child(
        div().id(`${idPrefix}-resolve-dd`).w(ddW).h(h).flex().items_center().justify_center()
          .border_l(1).border_color(gh.border).bg(gh.raised)
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .tooltip("Choose provider, model & effort")
          .on_click(() => this.openConflictAgentMenu())
          .child(svg(ICON.chevronDown).size(13).text_color(gh.fgMuted))
      );
  }

  renderConflictAgentPopup(cx) {
    const t = theme();
    const list = Array.isArray(this.p?.agents) ? this.p.agents : [];
    const launch = this.p?.launch || null;
    const closeMe = () => closeOverlay(this.p?.overlay ?? props()?.overlay);
    const activeKey = this.pickAgentKey || this.p?.selectedKey || list[0]?.key || "claude";
    const activeAgent = list.find((a) => a.key === activeKey) ?? list[0] ?? null;
    const cfg = this.pickConfig ?? loadStoredAgentConfig();
    const cacheEntry = ghAgentModelsCache.get(activeKey);
    const models = cacheEntry?.models?.length ? cacheEntry.models : defaultModelsForAgent(activeKey);
    const modelsLoading = Boolean(cacheEntry?.loading);
    const defaultModel = models.find((m) => m.isDefault) ?? null;
    const supportsModels = agentSupportsModel(activeKey);

    const rawModel = cfg.models?.[activeKey] ?? null;
    const curModelId = typeof rawModel === "string" ? rawModel : (rawModel?.id || "");
    const curModelEntry = curModelId ? models.find((m) => m.id === curModelId) : null;
    const effortList = activeKey === "antigravity" && curModelEntry?.efforts?.length
      ? curModelEntry.efforts
      : (AGENT_EFFORTS[activeKey] ?? []);
    const curEffort = String(cfg.efforts?.[activeKey] || "");
    const effectiveEffort = curEffort && effortList.includes(curEffort) ? curEffort : "";
    const previewCfg = {
      ...cfg,
      agent: activeKey,
      efforts: { ...(cfg.efforts ?? {}), [activeKey]: effectiveEffort },
    };
    const resolved = activeAgent ? resolveAgentSelection(activeAgent, previewCfg, models) : { argv: [], summary: "" };

    const updateModelEntry = (modelObj, effVal) => {
      const nextModels = { ...(this.pickConfig?.models ?? {}) };
      if (!modelObj) {
        delete nextModels[activeKey];
      } else {
        let resolvedId = modelObj.id;
        if (activeKey === "antigravity" && modelObj.variants) {
          resolvedId = (effVal && modelObj.variants[effVal]) || modelObj.defaultVariantId || modelObj.id;
        }
        nextModels[activeKey] = { id: modelObj.id, label: modelObj.label || modelObj.id, resolvedId };
      }
      this.pickConfig = { ...(this.pickConfig ?? cfg), agent: activeKey, models: nextModels };
    };

    const launchNow = () => {
      if (!activeAgent) return;
      const finalCfg = {
        agent: activeKey,
        models: { ...(this.pickConfig?.models ?? {}) },
        efforts: { ...(this.pickConfig?.efforts ?? {}), [activeKey]: effectiveEffort },
      };
      if (activeKey === "antigravity" && curModelEntry?.variants) {
        finalCfg.models[activeKey] = {
          id: curModelEntry.id,
          label: curModelEntry.label,
          resolvedId: (effectiveEffort && curModelEntry.variants[effectiveEffort]) || curModelEntry.defaultVariantId,
        };
      }
      saveStoredAgentConfig(finalCfg);
      const { argv } = resolveAgentSelection(activeAgent, finalCfg, models);
      closeMe();
      if (this.p?.parentOverlay) closeOverlay(this.p.parentOverlay);
      if (launch && argv.length) {
        openTabOrSpace({
          space: launch.space,
          spaceName: launch.spaceName,
          createSpace: launch.createSpace,
          machine: launch.machine,
          name: launch.name,
          folder: launch.folder,
          argv,
          task: launch.task,
        });
      }
    };

    const agentIcon = (a, sz = 14) => !a?.icon ? null
      : a.tint
        ? svg(a.icon).size(sz).flex_none().text_color(t.foreground)
        : image(a.icon).size(sz).flex_none();
    const accentBg = t.accent ?? t.solid;
    const accentFg = t.accent_foreground ?? t.solid_foreground ?? "#ffffff";
    const sectionLbl = (txt) => div().px(4).pb(4).text_size(11).font_semibold().text_color(t.dim).child(txt);

    return v_flex()
      .id("ghv-conflict-agent-popup")
      .track_focus(this.handle)
      .on_key_down((e, cx2) => {
        if (e.key === "escape") {
          closeMe();
          cx2.stop_propagation();
        } else if (e.key === "enter") {
          launchNow();
          cx2.stop_propagation();
        }
      })
      .size_full()
      .bg(t.popover ?? t.chrome)
      .text_color(t.foreground)
      .text_size(12.5)
      // Header
      .child(h_flex().flex_none().px(12).py(9).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().child(this.p?.menuTitle || "Choose agent…"))
        .child(div().text_size(10.5).text_color(t.dim).child("Esc")))
      // Body: Provider + Model + Effort
      .child(v_flex().flex_1().min_h(0).p(10).gap(10)
        // 1. Provider selector
        .child(v_flex().flex_none().gap(2)
          .child(sectionLbl("Provider"))
          .child(h_flex().gap(5).flex_wrap()
            .children(list.map((a) => {
              const on = a.key === activeKey;
              return h_flex()
                .id(`ghv-cap-${a.key}`)
                .h(28)
                .px(8)
                .gap(6)
                .rounded(6)
                .items_center()
                .flex_none()
                .cursor_pointer()
                .border_1()
                .border_color(on ? accentBg : t.border)
                .bg(on ? (t.selected ?? t.raised) : (t.raised ?? t.background))
                .text_color(on ? t.foreground : t.muted)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx2) => {
                  this.pickAgentKey = a.key;
                  this.pickConfig = { ...(this.pickConfig ?? cfg), agent: a.key };
                  this.ensureAgentModels(a.key, cx2);
                  cx2.notify();
                })
                .when(Boolean(a.icon), (ic) => ic.child(agentIcon(a, 13)))
                .child(div().text_size(12).font_medium().child(a.name));
            }))))
        // 2. Model selector
        .child(v_flex().flex_1().min_h(0).gap(2)
          .child(h_flex().items_center().justify_between()
            .child(sectionLbl("Model"))
            .when(modelsLoading, (el) => el.child(div().pb(4).pr(4).text_size(10.5).text_color(t.dim).child("Loading…"))))
          .when(!supportsModels, (el) => el.child(
            div().px(8).py(10).rounded(6).bg(t.background ?? t.chrome).border_1().border_color(t.border)
              .text_size(11.5).text_color(t.dim)
              .child(`Model & effort are configured inside ${activeAgent?.name || "this agent"}.`)
          ))
          .when(supportsModels, (el) => el.child(
            v_flex().id("ghv-cap-models").flex_1().min_h(0).p(3).gap(1).rounded(7)
              .bg(t.background ?? t.chrome).border_1().border_color(t.border).overflow_y_scrollbar()
              // Default option
              .child(h_flex().id("ghv-cap-m-default").h(27).px(8).gap(8).rounded(5).items_center().flex_none()
                .cursor_pointer()
                .bg(!curModelId ? (t.selected ?? t.raised) : "#00000000")
                .text_color(!curModelId ? t.foreground : t.muted)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx2) => {
                  updateModelEntry(null, effectiveEffort);
                  cx2.notify();
                })
                .child(div().flex_1().min_w(0).truncate().text_size(12).font_medium().child("Default"))
                .child(div().text_size(10.5).text_color(t.dim).child(defaultModel ? (defaultModel.label || defaultModel.id) : "CLI default"))
                .when(!curModelId, (c) => c.child(svg(ICON.check).size(12).flex_none().text_color(t.foreground))))
              // Discovered / available models
              .children(models.map((m, mi) => {
                const on = curModelId === m.id;
                const meta = m.isDefault ? "default"
                  : m.note ? m.note
                  : m.efforts?.length ? m.efforts.map((e) => EFFORT_LABELS[e] ?? e).join("/") : "";
                return h_flex().id(`ghv-cap-m-${mi}`).h(27).px(8).gap(8).rounded(5).items_center().flex_none()
                  .cursor_pointer()
                  .bg(on ? (t.selected ?? t.raised) : "#00000000")
                  .text_color(on ? t.foreground : t.muted)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_e, cx2) => {
                    const nextEff = m.efforts?.length && effectiveEffort && !m.efforts.includes(effectiveEffort) ? "" : effectiveEffort;
                    if (nextEff !== effectiveEffort) {
                      this.pickConfig = { ...(this.pickConfig ?? cfg), efforts: { ...(this.pickConfig?.efforts ?? {}), [activeKey]: nextEff } };
                    }
                    updateModelEntry(m, nextEff);
                    cx2.notify();
                  })
                  .child(div().flex_1().min_w(0).truncate().text_size(12).when(on, (x) => x.font_medium()).child(m.label || m.id))
                  .when(Boolean(meta), (x) => x.child(div().flex_none().text_size(10.5).text_color(t.dim).child(meta)))
                  .when(on, (c) => c.child(svg(ICON.check).size(12).flex_none().text_color(t.foreground)));
              }))
          )))
        // 3. Effort selector
        .when(effortList.length > 0, (el) => el.child(
          v_flex().flex_none().gap(2)
            .child(sectionLbl("Effort"))
            .child(h_flex().p(2).gap(2).rounded(7).bg(t.background ?? t.chrome).border_1().border_color(t.border)
              .children(["", ...effortList].map((eff) => {
                const on = effectiveEffort === eff;
                return div()
                  .id(`ghv-cap-eff-${eff || "default"}`)
                  .flex_1()
                  .h(25)
                  .px(4)
                  .rounded(5)
                  .flex()
                  .items_center()
                  .justify_center()
                  .cursor_pointer()
                  .text_size(11.5)
                  .when(on, (x) => x.bg(t.selected ?? t.raised).text_color(t.foreground).font_semibold())
                  .when(!on, (x) => x.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
                  .on_click((_e, cx2) => {
                    const nextEfforts = { ...(this.pickConfig?.efforts ?? {}), [activeKey]: eff };
                    this.pickConfig = { ...(this.pickConfig ?? cfg), agent: activeKey, efforts: nextEfforts };
                    if (curModelEntry) updateModelEntry(curModelEntry, eff);
                    cx2.notify();
                  })
                  .child(EFFORT_LABELS[eff] ?? eff);
              })))
        )))
      // Footer: active summary + Launch button
      .child(h_flex().flex_none().px(12).py(9).gap(8).items_center().border_t(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim)
          .child(resolved.summary ? `${activeAgent?.name || activeKey} · ${resolved.summary}` : `${activeAgent?.name || activeKey} · Default`))
        .child(h_flex().id("ghv-cap-go").flex_none().h(28).px(12).gap(6).items_center().rounded(6)
          .bg(accentBg).text_color(accentFg).text_size(12).font_semibold()
          .cursor_pointer().hover((s) => s.opacity(0.9))
          .on_click(() => launchNow())
          .child(this.p?.actionLabel || "Launch")));
  }

  invalidateFilesRows() {
    this._filesRowsVersion = (this._filesRowsVersion ?? 0) + 1;
    this._filesLayoutCache = null;
  }

  loadDiff(cx, opts = {}) {
    if (!this.p?.repoName || !this.p?.number) return;
    if (opts.force) {
      this.diffLoaded = false;
      this.diffError = null;
    }
    if (this.diffLoaded || this.diffLoading) return;
    const [owner, repo] = String(this.p.repoName).split("/");
    if (!owner || !repo) return;
    this.diffLoading = true;
    this.diffError = null;
    this.invalidateFilesRows();
    cx.notify();
    const seq = this.seq;
    cx.spawn(async (cx) => {
      try {
        if (!this.diffMap) this.diffMap = new Map();
        const allFiles = [];
        const seenPaths = new Set();
        let pageError = null;
        for (let page = 1; page <= 30; page++) {
          const r = await exec("gh", [
            "api",
            `repos/${owner}/${repo}/pulls/${this.p.number}/files?per_page=100&page=${page}`,
          ], { cwd: this.p.repo || undefined, timeout: 30_000 }).catch((e) => ({ code: 1, stdout: "", stderr: String(e?.message ?? e) }));
          if (this.seq !== seq) return;
          if (!r || r.code !== 0) {
            let answer = null;
            try { answer = JSON.parse(r?.stdout || "null"); } catch {}
            const said = answer?.errors?.[0]?.message || answer?.message;
            pageError = String(said || r?.stderr || "Couldn't load pull request diff").trim().split("\n")[0].slice(0, 200);
            break;
          }
          let items = null;
          try { items = JSON.parse(r.stdout || "null"); } catch {}
          if (!Array.isArray(items)) {
            pageError = "Unexpected response from GitHub files API";
            break;
          }
          const needLocal = [];
          for (const item of items) {
            const nf = normalizeRestPrFile(item);
            if (!nf.path || seenPaths.has(nf.path)) continue;
            seenPaths.add(nf.path);
            allFiles.push(nf);
            if (nf.hasPatch) {
              this.diffMap.set(nf.path, String(item.patch).split("\n"));
            } else if (this.openFiles.has(nf.path) && (nf.additions > 0 || nf.deletions > 0)) {
              needLocal.push(nf);
            }
          }
          if (allFiles.length) {
            this.restPrFiles = allFiles.slice();
            if (this.pr) this.pr = { ...this.pr, files: this.restPrFiles };
          }
          this.invalidateFilesRows();
          cx.notify();
          for (const nf of needLocal) this.loadFileDiffLocal(nf, cx);
          if (items.length < 100) break;
        }
        if (this.seq !== seq) return;
        if (pageError) {
          this.diffError = pageError;
          if (!allFiles.length) {
            const fb = await exec("gh", ["pr", "diff", String(this.p.number), "--repo", this.p.repoName], {
              cwd: this.p.repo || undefined,
              timeout: 30_000,
            }).catch(() => null);
            if (this.seq !== seq) return;
            if (fb?.code === 0) {
              this.diffMap = parseDiffByFile(fb.stdout || "");
              this.diffError = null;
              this.diffLoaded = true;
            }
          }
        } else {
          this.diffLoaded = true;
        }
      } finally {
        if (this.seq === seq) {
          this.diffLoading = false;
          this.invalidateFilesRows();
          cx.notify();
        }
      }
    });
  }

  loadFileDiffLocal(file, cx) {
    const repoDir = this.p?.repo;
    const path = file?.path;
    if (!repoDir || !path || this.diffMap?.has(path) || this.fileDiffLoading.has(path) || this.fileDiffFailed.has(path)) return;
    const left = this.prMeta?.baseRefTipOid || (this.pr?.baseRefName ? `origin/${this.pr.baseRefName}` : "");
    const right = this.prMeta?.headRefOid || (this.pr?.headRefName ? `origin/${this.pr.headRefName}` : "");
    if (!left || !right) return;
    this.fileDiffLoading.add(path);
    this.invalidateFilesRows();
    cx.notify();
    const seq = this.seq;
    const paths = file.previousPath && file.previousPath !== path ? [file.previousPath, path] : [path];
    cx.spawn(async (cx) => {
      try {
        const r = await exec("git", [
          "-C", repoDir,
          "-c", "core.quotePath=false",
          "diff", "--no-color",
          `${left}...${right}`,
          "--",
          ...paths,
        ], { timeout: 10_000 }).catch(() => null);
        if (this.seq !== seq) return;
        const parsed = r?.code === 0 ? parseDiffByFile(String(r.stdout || "").replace(/\n$/, "")) : null;
        const lines = parsed?.get(path) ?? null;
        const firstHunk = lines ? lines.findIndex((l) => l.startsWith("@@")) : -1;
        if (lines && firstHunk >= 0) {
          if (!this.diffMap) this.diffMap = new Map();
          this.diffMap.set(path, lines.slice(firstHunk));
        } else {
          this.fileDiffFailed.add(path);
        }
      } finally {
        if (this.seq === seq) {
          this.fileDiffLoading.delete(path);
          this.invalidateFilesRows();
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

  renderReactions(reactions, url, idPrefix, gh, padTop = true) {
    const active = [];
    if (reactions) {
      for (const [key, emoji] of REACTION_MAP) {
        const count = Number(reactions[key] || 0);
        if (count > 0) active.push({ key, emoji, count });
      }
    }
    if (!active.length) return null;
    return h_flex().flex_none().when(padTop, (el) => el.pt(4)).gap(6).flex_wrap().items_center()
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

  renderCommentCard({ id, author, avatarUrl, badge, isAuthor, actionText = "commented", at, rawBody, parsed, reactions, url, headerExtra, taskTarget = null, collapsible = false, footerLeft = null }, maxWidth, gh, cx, showAvatar = true) {
    const cardW = showAvatar ? Math.max(300, maxWidth - 48) : maxWidth;
    const copyId = `${id}-cpmd`;
    const isCopied = this.copiedKey === copyId;
    const expandKey = `${this.p?.repoName || ""}#${this.p?.number || ""}:${id}`;
    const estH = collapsible ? estimateBlocksHeight(parsed?.blocks) : 0;
    const isTall = collapsible && estH > 680;
    const isExpanded = !isTall || Boolean(ghExpandedComments.get(expandKey));
    const blockLimit = isTall && !isExpanded ? 8 : null;

    const rxEl = this.renderReactions(reactions, url, id, gh, !footerLeft);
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
        .when(Boolean(footerLeft || rxEl), (el) => el.child(
          footerLeft
            ? h_flex().flex_none().pt(4).gap(8).flex_wrap().items_center()
                .child(footerLeft)
                .when(Boolean(rxEl), (x) => x.child(rxEl))
            : rxEl
        )));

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
    const thKey = `th:${th.id}`;
    const threadBody = this.wrapCollapsible(thKey, !collapsed, () => {
      const ext = String(th.path || "").split(".").pop()?.toLowerCase() || "";
      const hunkCode = th.hunk.map((r) => r.text).join("\n");
      const hi = ext && th.hunk.length > 0 ? getCachedHighlight(hunkCode, ext, gh.batTheme) : null;
      return v_flex().flex_none().w_full()
        .when(th.hunk.length > 0, (el) => el.child(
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
        ))
        .child(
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
                .when(Boolean(this.renderReactions(c.reactions, c.url, c.id, gh)), (rEl) => rEl.child(
                  this.renderReactions(c.reactions, c.url, c.id, gh)
                )));
          }))
        );
    }, (th.hunk?.length || 0) * 20 + (th.comments?.length || 1) * 90);

    return v_flex().id(th.id).flex_none().w_full().rounded(6).border_1().border_color(gh.border).bg(gh.canvas).overflow_hidden()
      // Collapsible file header
      .child(h_flex().id(`${th.id}-hdr`).flex_none().px(14).py(9).gap(8).items_center().bg(gh.surface)
        .when(Boolean(threadBody), (el) => el.border_b(1).border_color(gh.border))
        .cursor_pointer().hover((s) => s.bg(gh.hover))
        .on_click((_e, cx2) => {
          this.toggleCollapsible(thKey, !collapsed, (nextOpen) => {
            if (nextOpen) {
              this.collapsedThreads.delete(th.id);
              const ext = String(th.path || "").split(".").pop()?.toLowerCase() || "";
              if (ext && th.hunk?.length) {
                this.requestHighlight(th.hunk.map((r) => r.text).join("\n"), ext, gh.batTheme, cx2);
              }
            } else {
              this.collapsedThreads.add(th.id);
            }
          }, cx2);
        })
        .child(div().flex_none().w(12).text_size(11).text_color(gh.fgMuted).child(collapsed ? "▸" : "▾"))
        .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(12).text_color(gh.fgStrong).child(th.path || "File"))
        .when(Boolean(loc), (el) => el.child(div().flex_none().px(6).py(1).rounded(5).bg(gh.codeBg).font_family(mono).text_size(11).text_color(gh.fgMuted).child(loc)))
        .when(th.isOutdated, (el) => el.child(div().flex_none().px(7).py(1).rounded(12).bg(gh.warnBg).border_1().border_color(`${gh.warnFg}66`).text_size(10.5).font_medium().text_color(gh.warnFg).child("Outdated")))
        .when(th.isResolved, (el) => el.child(div().flex_none().px(7).py(1).rounded(12).bg(gh.addBg).border_1().border_color(`${gh.addFg}66`).text_size(10.5).font_medium().text_color(gh.addFg).child("Resolved")))
        .when(collapsed, (el) => el.child(div().flex_none().text_size(11.5).text_color(gh.fgMuted)
          .child(`${th.comments.length} comment${th.comments.length === 1 ? "" : "s"}`))))
      .when(Boolean(threadBody), (el) => el.child(threadBody));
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

  renderSubIssuesCard(gh, showAvatars, cx) {
    const list = this.subIssues ?? [];
    if (!list.length) return null;
    const curRepo = String(this.p?.repoName || "").toLowerCase();
    const total = Math.max(list.length, this.subIssuesSummary?.total || 0);
    const completed = list.filter((s) => s.state === "CLOSED").length;
    const pct = total > 0 ? Math.round((completed / total) * 100) : 0;

    const subBody = this.wrapCollapsible("subissues", this.subIssuesExpanded, () =>
      v_flex().w_full().children(list.map((s, idx) => {
        const closed = s.state === "CLOSED";
        const sameRepo = String(s.repoName || "").toLowerCase() === curRepo;
        const refText = sameRepo ? `#${s.number}` : `${s.repoName}#${s.number}`;
        const tHex = s.issueType ? ghNamedHex(s.issueType.color, gh.isLight) : null;
        const busy = this.pickerBusy.has(`subrm:${s.id}`);
        const subPfKey = ghPrefetchKey(s.repoName, "issue", s.number);
        return h_flex().id(`ghv-sub-${idx}`).w_full().px(14).py(9).gap(9).items_center()
          .border_t(1).border_color(gh.borderSubtle)
          .when(busy, (el) => el.opacity(0.5))
          .cursor_pointer().hover((s2) => s2.bg(gh.surface))
          .on_hover((over, cx2) => over
            ? this.scheduleHoverPrefetch("issue", { repoName: s.repoName, repo: sameRepo ? (this.p?.repo || null) : null, number: s.number }, cx2)
            : this.cancelHoverPrefetch(subPfKey))
          .on_click(() => openGhTab("issue", {
            repoName: s.repoName,
            repo: sameRepo ? (this.p?.repo || null) : null,
            number: s.number,
            title: s.title,
            url: s.url,
          }))
          .child(svg(closed ? ICON.issueClosed : ICON.issueOpen).size(15).flex_none().text_color(closed ? gh.mergedIcon : gh.openIcon))
          .child(h_flex().flex_1().min_w(0).gap(6).items_center().flex_wrap()
            .child(div().min_w(0).truncate().text_size(13).font_medium().text_color(gh.fgStrong).child(s.title))
            .child(div().flex_none().text_size(12.5).text_color(gh.fgMuted).child(refText))
            .when(Boolean(s.issueType), (el) => el.child(
              div().flex_none().px(7).py(0.5).rounded(12).border_1()
                .bg(tHex ? `${tHex}22` : gh.raised).border_color(tHex ? `${tHex}88` : gh.border)
                .text_size(10.5).font_semibold().text_color(tHex ?? gh.fgMuted)
                .child(s.issueType.name)
            )))
          .when((s.assignees?.length ?? 0) > 0, (el) => el.child(
            h_flex().flex_none().gap(3).items_center().children(
              s.assignees.slice(0, 3).map((a) => this.renderAvatar(a.login, a.avatarUrl, gh, 18))
            )
          ))
          .when(Boolean(s.id), (el) => el.child(
            div().id(`ghv-sub-rm-${idx}`).size(22).rounded(4).flex().items_center().justify_center()
              .cursor_pointer().hover((x) => x.bg(gh.hover))
              .tooltip("Remove sub-issue")
              .on_click((_e, cx2) => { cx2.stop_propagation(); this.removeSubIssue(s, cx2); })
              .child(svg(ICON.x).size(12).text_color(gh.fgMuted))
          ));
      })), list.length * 40);

    return div().id("ghv-subissues-wrap").flex_none().w_full().pt(14).when(showAvatars, (el) => el.pl(48))
      .child(v_flex().id("ghv-subissues").w_full().rounded(6).border_1().border_color(gh.borderMuted).bg(gh.canvas).overflow_hidden()
        .child(h_flex().id("ghv-subissues-hdr").w_full().px(14).py(10).gap(8).items_center()
          .cursor_pointer().hover((s) => s.bg(gh.surface))
          .on_click((_e, cx2) => this.toggleCollapsible("subissues", this.subIssuesExpanded, (v) => { this.subIssuesExpanded = v; }, cx2))
          .child(svg(this.subIssuesExpanded ? ICON.chevronDown : ICON.chevronUp).size(14).flex_none().text_color(gh.fgMuted))
          .child(div().text_size(13).font_semibold().text_color(gh.fgStrong).child("Sub-issues"))
          .child(div().px(6).py(0.5).rounded(10).bg(gh.counterBg).text_size(11).font_semibold().text_color(gh.fgMuted).child(`${completed} of ${total}`))
          .child(div().w(64).h(5).rounded(3).bg(gh.raised).overflow_hidden()
            .child(div().h_full().w(`${pct}%`).bg(gh.mergedBg)))
          .child(div().flex_1())
          .child(h_flex().id("ghv-subissues-add").px(7).h(22).gap(4).items_center().rounded(5)
            .bg(gh.raised).border_1().border_color(gh.border)
            .cursor_pointer().hover((s) => s.bg(gh.hover))
            .tooltip("Create sub-issue")
            .on_click((_e, cx2) => { cx2.stop_propagation(); this.openSidebarPicker("createSubIssue", cx2); })
            .child(svg(ICON.plusCircle).size(12).text_color(gh.fgMuted))
            .child(div().text_size(11.5).font_medium().text_color(gh.fg).child("Add"))))
        .when(Boolean(subBody), (el) => el.child(subBody)));
  }

  mentionParts(m, gh) {
    const [icon, color] = m.kind === "pr"
      ? (m.state === "MERGED" ? [ICON.prMerged, gh.mergedIcon] : m.state === "CLOSED" ? [ICON.prClosed, gh.closedIcon] : m.isDraft ? [ICON.prDraft, gh.draftIcon] : [ICON.prOpen, gh.openIcon])
      : (m.state === "CLOSED" ? [ICON.issueClosed, gh.mergedIcon] : [ICON.issueOpen, gh.openIcon]);
    const sameRepo = String(m.repoName || "").toLowerCase() === String(this.p?.repoName || "").toLowerCase();
    return {
      icon, color,
      refText: sameRepo ? `#${m.number}` : `${m.repoName}#${m.number}`,
      open: () => openGhTab(m.kind, {
        repoName: m.repoName,
        repo: sameRepo ? (this.p?.repo || null) : null,
        number: m.number,
        title: m.title,
        url: m.url,
      }),
    };
  }

  renderMentionsCard(gh, showAvatars, cx) {
    const list = this.mentions ?? [];
    if (!list.length) return null;
    const curRepo = String(this.p?.repoName || "").toLowerCase();
    const mentionsBody = this.wrapCollapsible("mentions", this.mentionsExpanded, () =>
      v_flex().w_full().children(list.map((m, idx) => {
        const { icon, color, refText, open } = this.mentionParts(m, gh);
        return h_flex().id(`ghv-mention-${idx}`).w_full().px(14).py(10).gap(10).items_center()
          .border_t(1).border_color(gh.borderSubtle)
          .cursor_pointer().hover((s) => s.bg(gh.surface))
          .on_click(open)
          .child(svg(icon).size(15).flex_none().text_color(color))
          .child(h_flex().flex_1().min_w(0).gap(6).items_center().flex_wrap()
            .child(div().min_w(0).truncate().text_size(13).font_medium().text_color(gh.fgStrong).child(m.title))
            .child(div().flex_none().text_size(13).text_color(gh.fgMuted).child(refText))
            .when(m.willCloseTarget, (el) => el.child(
              div().flex_none().px(7).py(1).rounded(12).border_1().border_color(gh.border)
                .bg(gh.surface).text_size(11).font_medium().text_color(gh.fgMuted)
                .child("Closes this issue")
            )))
          .when(Boolean(m.at), (el) => el.child(
            div().flex_none().text_size(12).text_color(gh.fgMuted).child(ago(m.at))
          ));
      })), list.length * 40);

    return div().id("ghv-mentions-wrap").flex_none().w_full().pt(14).when(showAvatars, (el) => el.pl(48))
      .child(v_flex().id("ghv-mentions").w_full().rounded(6).border_1().border_color(gh.borderMuted).bg(gh.canvas).overflow_hidden()
        .child(h_flex().id("ghv-mentions-hdr").w_full().px(14).py(10).gap(8).items_center()
          .cursor_pointer().hover((s) => s.bg(gh.surface))
          .on_click((_e, cx2) => this.toggleCollapsible("mentions", this.mentionsExpanded, (v) => { this.mentionsExpanded = v; }, cx2))
          .child(svg(this.mentionsExpanded ? ICON.chevronDown : ICON.chevronUp).size(14).flex_none().text_color(gh.fgMuted))
          .child(div().text_size(13).font_semibold().text_color(gh.fgStrong).child("Mentioned in"))
          .child(div().px(6).py(0.5).rounded(10).bg(gh.counterBg).text_size(11).font_semibold().text_color(gh.fgMuted).child(String(list.length))))
        .when(Boolean(mentionsBody), (el) => el.child(mentionsBody)));
  }

  renderTimelineEvent(ev, showAvatars, gh, mono, isPr, cx) {
    const iconColPad = showAvatars ? 51 : 11;
    let actorIdx = 0;
    const actorLink = (login) =>
      div().id(`${ev.id}-actor-${actorIdx++}`).font_semibold().text_color(gh.fgStrong)
        .cursor_pointer().hover((s) => s.text_color(gh.link).underline())
        .on_click(() => openUrl(`https://github.com/${login}`))
        .child(login);
    const badge = (iconPath, iconFg = gh.fgMuted, bg = gh.raised, border = gh.borderMuted) =>
      div().flex_none().size(28).rounded(14).bg(bg)
        .when(Boolean(border), (el) => el.border_1().border_color(border))
        .flex().items_center().justify_center()
        .child(svg(iconPath).size(14).text_color(iconFg));

    const t = ev.eventType;
    let iconBadge = badge(ICON.commit);
    let content = [];

    if (t === "assigned" || t === "unassigned") {
      iconBadge = badge(ICON.person);
      const self = ev.target && ev.target.toLowerCase() === ev.actor.toLowerCase();
      content = [
        this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20),
        actorLink(ev.actor),
        div().child(
          t === "assigned"
            ? (self ? "self-assigned this" : "assigned")
            : (self ? "removed their assignment" : "unassigned")
        ),
        ...(!self && ev.target ? [actorLink(ev.target)] : []),
      ];
    } else if (t === "labeled" || t === "unlabeled") {
      iconBadge = badge(ICON.tag);
      const hex = ev.label?.color && /^[0-9a-f]{6}$/i.test(ev.label.color) ? `#${ev.label.color}` : null;
      content = [
        this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20),
        actorLink(ev.actor),
        div().child(t === "labeled" ? "added" : "removed"),
        div().px(8).py(1).rounded(12).text_size(11.5).font_medium()
          .bg(hex ? `${hex}26` : gh.raised).border_1().border_color(hex ? `${hex}66` : gh.border).text_color(hex ?? gh.fgMuted)
          .child(ev.label?.name || ""),
      ];
    } else if (t === "referenced" && ev.commit) {
      const cm = ev.commit;
      const expKey = `ref:${cm.oid}:${ev.id}`;
      const isExpanded = this.expandedCommits.has(expKey);
      return v_flex().id(ev.id).flex_none().w_full().gap(4)
        .child(h_flex().w_full().pl(iconColPad).pr(4).py(4).gap(10).items_center()
          .child(badge(ICON.commit))
          .child(h_flex().flex_1().min_w(0).gap(6).items_center().flex_wrap().text_size(13).text_color(gh.fgMuted)
            .child(this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20))
            .child(actorLink(ev.actor))
            .child(div().child(`added a commit that references this ${isPr ? "pull request" : "issue"}`))
            .when(Boolean(ev.at), (el) => el.child(div().child(ago(ev.at))))))
        .child(h_flex().w_full().pl(iconColPad + 38).pr(4).gap(8).items_center()
          .child(h_flex().flex_1().min_w(0).gap(6).items_center()
            .child(div().id(`${ev.id}-hl`).min_w(0).truncate()
              .font_family(mono).text_size(12).text_color(gh.fgMuted)
              .cursor_pointer().hover((s) => s.text_color(gh.link).underline())
              .tooltip(cm.headline)
              .on_click(() => this.openCommit(cm))
              .child(cm.headline))
            .when(Boolean(cm.body), (el) => el.child(
              div().id(`${ev.id}-more`).flex_none().px(5).py(0.5).rounded(4)
                .bg(gh.raised).border_1().border_color(gh.borderMuted)
                .text_size(10.5).font_semibold().text_color(gh.fgMuted)
                .cursor_pointer().hover((s) => s.bg(gh.hover).text_color(gh.fgStrong))
                .on_click((_e, cx2) => {
                  if (this.expandedCommits.has(expKey)) this.expandedCommits.delete(expKey);
                  else this.expandedCommits.add(expKey);
                  cx2.notify();
                })
                .child("…")
            )))
          .child(div().id(`${ev.id}-sha`).flex_none().font_family(mono).text_size(12).text_color(gh.fgMuted)
            .cursor_pointer().hover((s) => s.text_color(gh.link).underline())
            .on_click(() => this.openCommit(cm))
            .child(cm.shortOid)))
        .when(isExpanded && Boolean(cm.body), (el) => el.child(
          div().w_full().pl(iconColPad + 38).pr(4).pt(2)
            .child(div().w_full().px(12).py(8).rounded(6).bg(gh.surface).border_1().border_color(gh.borderMuted)
              .font_family(mono).text_size(12).line_height(1.45).text_color(gh.fgMuted)
              .child(cm.body))
        ));
    } else if (t === "closed") {
      const notPlanned = ev.stateReason === "NOT_PLANNED";
      const completed = ev.stateReason === "COMPLETED";
      iconBadge = isPr
        ? badge(ICON.prClosed, "#ffffff", gh.closedBg, null)
        : badge(ICON.issueClosed, "#ffffff", notPlanned ? gh.draftBg : gh.mergedBg, null);
      content = [
        this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20),
        actorLink(ev.actor),
        div().child(notPlanned ? "closed this as not planned" : completed ? "closed this as completed" : "closed this"),
      ];
    } else if (t === "reopened") {
      iconBadge = badge(isPr ? ICON.prOpen : ICON.issueOpen, "#ffffff", gh.openBg, null);
      content = [
        this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20),
        actorLink(ev.actor),
        div().child("reopened this"),
      ];
    } else if (t === "merged") {
      const viewerPermission = String(this.repoMergeMeta?.viewerPermission || "").toUpperCase();
      const hasWriteAccess = !viewerPermission || !["READ", "NONE"].includes(viewerPermission);
      const prState = String(this.pr?.state || this.issue?.state || "").toUpperCase();
      const canRevert = isPr && prState === "MERGED" && hasWriteAccess && Boolean(this.prMeta?.id);
      return v_flex().id(ev.id).flex_none().w_full()
        .child(h_flex().w_full().pl(iconColPad).pr(4).py(6).gap(10).items_center()
          .child(badge(ICON.prMerged, "#ffffff", gh.mergedBg, null))
          .child(h_flex().flex_1().min_w(0).gap(6).items_center().flex_wrap().text_size(13).text_color(gh.fgMuted)
            .child(this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20))
            .child(actorLink(ev.actor))
            .child(div().child("merged commit"))
            .when(Boolean(ev.commitShort), (el) => el.child(
              div().id(`${ev.id}-sha`).font_family(mono).font_semibold().text_size(12).text_color(gh.fgStrong)
                .when(Boolean(ev.commitOid || ev.commitUrl), (c) => c.cursor_pointer().hover((s) => s.text_color(gh.link).underline())
                  .on_click(() => this.openCommit({
                    oid: ev.commitOid,
                    shortOid: ev.commitShort,
                    headline: this.p?.number ? `Merge pull request #${this.p.number}` : "",
                    author: ev.actor,
                    at: ev.at,
                    url: ev.commitUrl,
                  })))
                .child(ev.commitShort)
            ))
            .child(div().child("into"))
            .child(div().px(6).py(1).rounded(5).bg(gh.branchBg).font_family(mono).text_size(11.5).text_color(gh.branchFg).child(ev.mergeRefName || "main"))
            .when(Boolean(ev.at), (el) => el.child(div().child(ago(ev.at)))))
          .when(canRevert, (el) => el.child(
            h_flex().id(`${ev.id}-revert`).flex_none().h(28).px(12).rounded(6)
              .bg(gh.raised).border_1().border_color(gh.border)
              .text_size(12).font_semibold().text_color(gh.fg).items_center()
              .tooltip("Create a new pull request to revert these changes")
              .when(!this.reverting, (b) => b.cursor_pointer().hover((s) => s.bg(gh.hover)).on_click((_e, cx2) => this.revertPullRequest(cx2)))
              .when(this.reverting, (b) => b.opacity(0.6))
              .child(this.reverting ? "Reverting…" : "Revert")
          )))
        .child(div().w_full().mt(4).h(2).bg(gh.borderMuted));
    } else if (t === "head_ref_deleted" || t === "head_ref_restored") {
      const viewerPermission = String(this.repoMergeMeta?.viewerPermission || "").toUpperCase();
      const hasWriteAccess = !viewerPermission || !["READ", "NONE"].includes(viewerPermission);
      const branch = ev.headRefName || this.pr?.headRefName || "";
      const lastDeletedId = t === "head_ref_deleted"
        ? ([...this.timeline].reverse().find((x) => x.kind === "timeline_event" && x.eventType === "head_ref_deleted")?.id ?? null)
        : null;
      const canRestore = t === "head_ref_deleted"
        && ev.id === lastDeletedId
        && Boolean(branch)
        && Boolean(this.prMeta?.headRefOid)
        && !this.prMeta?.headRefExists
        && !this.prMeta?.isCrossRepository
        && hasWriteAccess;
      return v_flex().id(ev.id).flex_none().w_full()
        .child(h_flex().w_full().pl(iconColPad).pr(4).py(6).gap(10).items_center()
          .child(badge(ICON.gitBranch))
          .child(h_flex().flex_1().min_w(0).gap(6).items_center().flex_wrap().text_size(13).text_color(gh.fgMuted)
            .child(this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20))
            .child(actorLink(ev.actor))
            .child(div().child(t === "head_ref_deleted" ? "deleted the" : "restored the"))
            .when(Boolean(branch), (el) => el.child(
              div().px(6).py(1).rounded(5).bg(gh.branchBg).font_family(mono).text_size(11.5).text_color(gh.branchFg).child(branch)
            ))
            .child(div().child("branch"))
            .when(Boolean(ev.at), (el) => el.child(div().child(ago(ev.at)))))
          .when(canRestore, (el) => el.child(
            h_flex().id(`${ev.id}-restore`).flex_none().h(28).px(12).rounded(6)
              .bg(gh.raised).border_1().border_color(gh.border)
              .text_size(12).font_semibold().text_color(gh.fg).items_center()
              .tooltip(`Restore ${branch} at ${String(this.prMeta.headRefOid).slice(0, 7)}`)
              .when(!this.branchBusy, (b) => b.cursor_pointer().hover((s) => s.bg(gh.hover)).on_click((_e, cx2) => this.restoreHeadBranch(branch, cx2)))
              .when(Boolean(this.branchBusy), (b) => b.opacity(0.6))
              .child(this.branchBusy === "restore" ? "Restoring…" : "Restore branch")
          )))
        .when(t === "head_ref_deleted", (el) => el.child(div().w_full().pl(showAvatars ? 48 : 0).mt(2).child(div().w_full().h(1).bg(gh.borderSubtle))));
    } else if (t === "ready_for_review" || t === "convert_to_draft") {
      iconBadge = badge(t === "ready_for_review" ? ICON.eye : ICON.prDraft);
      content = [
        this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20),
        actorLink(ev.actor),
        div().child(t === "ready_for_review" ? "marked this pull request as ready for review" : "marked this pull request as draft"),
      ];
    } else if (t === "review_requested" || t === "review_request_removed") {
      iconBadge = badge(ICON.eye);
      content = [
        this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20),
        actorLink(ev.actor),
        div().child(t === "review_requested" ? "requested a review from" : "removed review request for"),
        actorLink(ev.target),
      ];
    } else if (t === "milestoned" || t === "demilestoned") {
      iconBadge = badge(ICON.milestone);
      content = [
        this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20),
        actorLink(ev.actor),
        div().child(t === "milestoned" ? "added this to the" : "removed this from the"),
        div().font_semibold().text_color(gh.fgStrong).child(ev.milestoneTitle),
        div().child("milestone"),
      ];
    } else if (t === "renamed") {
      iconBadge = badge(ICON.pencil);
      content = [
        this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20),
        actorLink(ev.actor),
        div().child("changed the title"),
        div().text_color(gh.fgSubtle).child(ev.previousTitle),
        div().child("→"),
        div().font_semibold().text_color(gh.fgStrong).child(ev.currentTitle),
      ];
    } else if (t === "locked" || t === "unlocked") {
      iconBadge = badge(t === "locked" ? ICON.lock : ICON.unlock);
      const reason = ev.lockReason ? ` as ${String(ev.lockReason).toLowerCase().replace(/_/g, " ")}` : "";
      content = [
        this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20),
        actorLink(ev.actor),
        div().child(t === "locked" ? `locked${reason} and limited conversation to collaborators` : "unlocked this conversation"),
      ];
    } else {
      return div();
    }

    return h_flex().id(ev.id).flex_none().w_full().pl(iconColPad).pr(4).py(4).gap(10).items_center()
      .child(iconBadge)
      .child(h_flex().flex_1().min_w(0).gap(6).items_center().flex_wrap().text_size(13).text_color(gh.fgMuted)
        .children(content)
        .when(Boolean(ev.at), (el) => el.child(div().child(ago(ev.at)))));
  }

  renderMentionGroup(group, showAvatars, gh, mono, isPr, cx) {
    const entries = group.entries ?? [];
    if (!entries.length) return div();
    const iconColPad = showAvatars ? 51 : 11;
    const curRepo = String(this.p?.repoName || "").toLowerCase();
    const prs = entries.filter((e) => e.kind === "pr");
    const issues = entries.filter((e) => e.kind === "issue");
    const commits = entries.filter((e) => e.kind === "commit");
    const singleCommitOnly = entries.length === 1 && commits.length === 1;
    const parts = [];
    if (prs.length) parts.push(`${prs.length} pull request${prs.length === 1 ? "" : "s"}`);
    if (issues.length) parts.push(`${issues.length} issue${issues.length === 1 ? "" : "s"}`);
    if (commits.length) parts.push(`${commits.length} commit${commits.length === 1 ? "" : "s"}`);
    const summaryText = group.willClose
      ? `linked a pull request that will close this ${isPr ? "pull request" : "issue"}`
      : singleCommitOnly
        ? `added a commit that references this ${isPr ? "pull request" : "issue"}`
        : `mentioned this in ${parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0]}`;
    const expanded = this.expandedMentionGroups.has(group.id);
    const mgKey = `mg:${group.id}`;
    const toggle = (cx2) => this.toggleCollapsible(mgKey, expanded, (nextOpen) => {
      if (nextOpen) this.expandedMentionGroups.add(group.id);
      else this.expandedMentionGroups.delete(group.id);
    }, cx2);
    const ordered = [...prs, ...issues, ...commits];
    const mgBody = this.wrapCollapsible(mgKey, expanded, () =>
      v_flex().w_full().pl(iconColPad + 38).pr(4).pt(2).gap(6).children(ordered.map((en, idx) => {
        if (en.kind === "commit") {
          const cm = en.commit;
          const expKey = `mg:${group.id}:${cm.oid}`;
          const isBodyOpen = this.expandedCommits.has(expKey);
          const cmBody = cm.body ? this.wrapCollapsible(`cmb:${expKey}`, isBodyOpen, () =>
            div().w_full().pl(22)
              .child(div().w_full().px(12).py(8).rounded(6).bg(gh.surface).border_1().border_color(gh.borderMuted)
                .font_family(mono).text_size(12).line_height(1.45).text_color(gh.fgMuted)
                .child(cm.body)), 64) : null;
          return v_flex().id(`${group.id}-i${idx}`).w_full().gap(4)
            .child(h_flex().w_full().gap(8).items_center()
              .child(svg(ICON.commit).size(14).flex_none().text_color(gh.fgMuted))
              .child(h_flex().flex_1().min_w(0).gap(6).items_center()
                .child(div().id(`${group.id}-hl-${idx}`).min_w(0).truncate()
                  .font_family(mono).text_size(12.5).text_color(gh.fgStrong)
                  .cursor_pointer().hover((s) => s.text_color(gh.link).underline())
                  .tooltip(cm.headline)
                  .on_click(() => this.openCommit(cm))
                  .child(cm.headline))
                .when(Boolean(cm.body), (el) => el.child(
                  div().id(`${group.id}-more-${idx}`).flex_none().px(5).py(0.5).rounded(4)
                    .bg(gh.raised).border_1().border_color(gh.borderMuted)
                    .text_size(10.5).font_semibold().text_color(gh.fgMuted)
                    .cursor_pointer().hover((s) => s.bg(gh.hover).text_color(gh.fgStrong))
                    .on_click((_e, cx2) => this.toggleCollapsible(`cmb:${expKey}`, isBodyOpen, (v) => {
                      if (v) this.expandedCommits.add(expKey);
                      else this.expandedCommits.delete(expKey);
                    }, cx2))
                    .child("…")
                )))
              .child(div().id(`${group.id}-sha-${idx}`).flex_none().font_family(mono).text_size(12).text_color(gh.fgMuted)
                .cursor_pointer().hover((s) => s.text_color(gh.link).underline())
                .on_click(() => this.openCommit(cm))
                .child(cm.shortOid)))
            .when(Boolean(cmBody), (el) => el.child(cmBody));
        }
        const m = en.source;
        const { icon, color, refText, open } = this.mentionParts(m, gh);
        return h_flex().id(`${group.id}-i${idx}`).w_full().gap(8).items_center()
          .cursor_pointer()
          .on_click(open)
          .child(svg(icon).size(14).flex_none().text_color(color))
          .child(h_flex().flex_1().min_w(0).gap(6).items_center().flex_wrap()
            .child(div().min_w(0).truncate().text_size(13).font_medium().text_color(gh.fgStrong)
              .hover((s) => s.text_color(gh.link).underline())
              .child(m.title))
            .child(div().flex_none().text_size(13).text_color(gh.fgMuted).child(refText))
            .when(m.willCloseTarget, (el) => el.child(
              div().flex_none().px(7).py(1).rounded(12).border_1().border_color(gh.border)
                .bg(gh.surface).text_size(11).font_medium().text_color(gh.fgMuted)
                .child("Closes this issue")
            )));
      })), ordered.length * 28 + 8);

    return v_flex().id(group.id).flex_none().w_full().gap(4)
      .child(h_flex().id(`${group.id}-hdr`).w_full().pl(iconColPad).pr(4).py(4).gap(10).items_center().cursor_pointer()
        .on_click((_e, cx2) => toggle(cx2))
        .child(div().flex_none().size(28).rounded(14).bg(gh.raised).border_1().border_color(gh.borderMuted)
          .flex().items_center().justify_center()
          .child(svg(singleCommitOnly ? ICON.commit : ICON.external).size(14).text_color(gh.fgMuted)))
        .child(h_flex().flex_1().min_w(0).gap(6).items_center().flex_wrap().text_size(13).text_color(gh.fgMuted)
          .child(this.renderAvatar(group.actor, group.avatarUrl, gh, 20))
          .child(div().id(`${group.id}-actor`).font_semibold().text_color(gh.fgStrong)
            .cursor_pointer().hover((s) => s.text_color(gh.link).underline())
            .on_click((_e, cx2) => { cx2.stop_propagation(); openUrl(`https://github.com/${group.actor}`); })
            .child(group.actor))
          .child(div().child(summaryText))
          .when(Boolean(group.at), (el) => el.child(div().child(ago(group.at)))))
        .child(h_flex().id(`${group.id}-toggle`).flex_none().px(8).h(24).gap(5).items_center().rounded(6)
          .bg(gh.raised).border_1().border_color(gh.border)
          .cursor_pointer().hover((s) => s.bg(gh.hover).text_color(gh.fgStrong))
          .text_size(11.5).font_medium().text_color(gh.fgMuted)
          .child(div().text_size(10).child(expanded ? "▾" : "▸"))
          .child(expanded ? "Hide" : `Show ${entries.length}`)))
      .when(Boolean(mgBody), (el) => el.child(mgBody));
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
        .child(div().id(`${ev.id}-actor`).font_semibold().text_color(gh.fgStrong)
          .cursor_pointer().hover((s) => s.text_color(gh.link).underline())
          .on_click(() => openUrl(`https://github.com/${ev.actor}`))
          .child(ev.actor))
        .child(div().child(verb))
        .when(Boolean(ev.stackNumber), (el) => el.child(
          div().id(`${ev.id}-stack`).font_medium().text_color(gh.fg).underline()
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
    const cgKey = `cg:${group.id}`;
    const toggleGroup = (cx2) => this.toggleCollapsible(cgKey, groupExpanded, (nextOpen) => {
      if (nextOpen) this.expandedCommitGroups.add(group.id);
      else this.expandedCommitGroups.delete(group.id);
    }, cx2);
    const cgBody = this.wrapCollapsible(cgKey, groupExpanded, () =>
      v_flex().w_full().children(commits.map((cm, ci) => {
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
                .on_click(() => this.openCommit(cm))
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
                .tooltip(`View commit ${cm.shortOid} in Herdr`)
                .on_click(() => this.openCommit(cm))
                .child(cm.shortOid))))
          .when(isExpanded && Boolean(cm.body), (el) => el.child(
            div().w_full().pl(showAvatars ? 84 : 44).pr(4).pt(4).pb(2)
              .child(div().w_full().px(12).py(8).rounded(6).bg(gh.surface).border_1().border_color(gh.borderMuted)
                .font_family(mono).text_size(12).line_height(1.45).text_color(gh.fgMuted)
                .child(cm.body))
          ));
      })), commits.length * 34);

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
      // Commit rows (collapsed by default, smooth slide animation)
      .when(Boolean(cgBody), (el) => el.child(cgBody));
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
                        .on_click(() => this.openCommit(cm))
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
                        .on_click(() => this.openCommit(cm))
                        .child(cm.shortOid)))))
                .when(isExpanded && Boolean(cm.body), (el) => el.child(
                  div().mt(4).px(12).py(8).rounded(6).bg(gh.surface).border_1().border_color(gh.borderMuted)
                    .font_family(mono).text_size(12).line_height(1.45).text_color(gh.fgMuted)
                    .child(cm.body)
                ));
            })))
      ));
  }

  revertPullRequest(cx) {
    const p = this.p;
    const prId = this.prMeta?.id;
    if (!p?.repoName || !prId || this.reverting) return;
    const mutation = `mutation($id:ID!) {
      revertPullRequest(input:{ pullRequestId:$id }) {
        revertPullRequest { number title url }
      }
    }`;
    this.runPrAction(cx, "reverting", ["api", "graphql", "-f", `id=${prId}`, "-f", `query=${mutation}`], {
      timeout: 30_000,
      failed: "Could not create revert pull request",
      done: (answer) => {
        const rev = answer?.data?.revertPullRequest?.revertPullRequest;
        if (!rev?.number) return false;
        openGhTab("pr", {
          repoName: p.repoName,
          repo: p.repo || null,
          number: Number(rev.number),
          title: rev.title || `Revert #${p.number}`,
          url: rev.url || `https://github.com/${p.repoName}/pull/${rev.number}`,
        });
      },
    });
  }

  restoreHeadBranch(branchName, cx) {
    const p = this.p;
    const sha = this.prMeta?.headRefOid;
    if (!p?.repoName || !branchName || !sha || this.branchBusy) return;
    this.runPrAction(cx, "branchBusy", [
      "api", "-X", "POST", `repos/${p.repoName}/git/refs`,
      "-f", `ref=refs/heads/${branchName}`,
      "-f", `sha=${sha}`,
    ], { busy: "restore", failed: `Could not restore branch ${branchName}` });
  }

  deleteHeadBranch(branchName, cx) {
    const p = this.p;
    if (!p?.repoName || !branchName || this.branchBusy) return;
    const refPath = branchName.split("/").map(encodeURIComponent).join("/");
    this.runPrAction(cx, "branchBusy", ["api", "-X", "DELETE", `repos/${p.repoName}/git/refs/heads/${refPath}`],
      { busy: "delete", failed: `Could not delete branch ${branchName}` });
  }

  isDotsRepo() {
    return /(?:^|\/)\.dots$/i.test(String(this.p?.repoName || ""))
      || /(?:^|\/)\.dots$/i.test(String(this.p?.repo || ""));
  }

  renderMergeError(gh) {
    return h_flex().id("ghv-merge-err").w_full().px(12).py(8).gap(8).items_center().rounded(6)
      .bg(gh.delBg).border_1().border_color(gh.delFg)
      .child(div().flex_1().min_w(0).text_size(12).text_color(gh.delFg).child(this.mergeError))
      .child(div().id("ghv-merge-err-x").px(6).py(2).rounded(4).text_size(11.5).text_color(gh.delFg).cursor_pointer()
        .on_click((_e, cx2) => { this.mergeError = null; cx2.notify(); }).child("✕"));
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
      const checksBody = this.wrapCollapsible("checks", this.showChecks, () =>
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
        ), checks.length * 36);
      rows.push(
        v_flex().id("ghv-mb-checks").w_full()
          .child(h_flex().id("ghv-checks-toggle").w_full().px(16).py(12).gap(12).items_center()
            .cursor_pointer().hover((s) => s.bg(gh.surface))
            .on_click((_e, cx2) => this.toggleCollapsible("checks", this.showChecks, (v) => { this.showChecks = v; }, cx2))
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
          .when(Boolean(checksBody), (el) => el.child(checksBody))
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
                            this.jumpToChangedFile(filePath, cx2);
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
      const headExists = Boolean(this.prMeta?.headRefExists);
      const canDeleteBranch = headExists && Boolean(headRef) && !this.prMeta?.isCrossRepository && hasWriteAccess;
      const mergedSub = canDeleteBranch
        ? `You're all set — the ${headRef} branch can be safely deleted.`
        : "You're all set — the branch has been merged.";
      rows.push(
        v_flex().id("ghv-mb-merged").w_full().px(16).py(14).gap(10)
          .child(h_flex().w_full().gap(12).items_center()
            .when(!showAvatars, (el) => el.child(statusBadge(gh.mergedBg, ICON.prMerged, "#ffffff")))
            .child(v_flex().flex_1().min_w(0).gap(3)
              .child(div().text_size(14).font_semibold().text_color(gh.fgStrong).child("Pull request successfully merged and closed"))
              .child(div().text_size(12.5).text_color(gh.fgMuted).child(mergedSub)))
            .when(canDeleteBranch || this.isDotsRepo(), (el) => el.child(
              h_flex().flex_none().gap(8).items_center()
                .when(canDeleteBranch, (b) => b.child(
                  h_flex().id("ghv-mb-del-branch").flex_none().h(28).px(12).rounded(6)
                    .bg(gh.raised).border_1().border_color(gh.border)
                    .text_size(12).font_semibold().text_color(gh.fg).items_center()
                    .tooltip(`Delete remote branch ${headRef}`)
                    .when(!this.branchBusy, (btn) => btn.cursor_pointer().hover((s) => s.bg(gh.hover)).on_click((_e, cx2) => this.deleteHeadBranch(headRef, cx2)))
                    .when(Boolean(this.branchBusy), (btn) => btn.opacity(0.6))
                    .child(this.branchBusy === "delete" ? "Deleting…" : "Delete branch")
                ))
                .when(this.isDotsRepo(), (b) => b.child(
                  h_flex().id("ghv-mb-rebuild").flex_none().h(28).px(12).gap(6).rounded(6)
                    .bg(gh.raised).border_1().border_color(gh.border)
                    .text_size(12).font_semibold().text_color(gh.fg).items_center()
                    .cursor_pointer().hover((s) => s.bg(gh.hover))
                    .tooltip("Open a new terminal in .dots and run git pull --ff-only && sudo nixos-rebuild switch --flake .#$(hostname)")
                    .on_click(() => rebuildNixos(this.p?.repo))
                    .child(svg("mods/workspace-chrome/terminal.svg").size(12).flex_none().text_color(gh.fgMuted))
                    .child("Pull & Rebuild")
                ))
            )))
          .when(Boolean(this.mergeError), (el) => el.child(this.renderMergeError(gh)))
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

      const stackBody = this.wrapCollapsible("stack", this.stackExpanded, () =>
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
                .child(v_flex().flex_none().w(34).pt(10).items_center()
                  .child(svg(vis.icon).size(15).flex_none().text_color(vis.iconColor))
                  .child(div().flex_1().w(1.5).mt(4).bg(gh.borderMuted)))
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
                .when(Boolean(vis.pill), (el) => el.child(
                  h_flex().flex_none().pr(12).items_center()
                    .child(div().px(8).py(2).rounded(6).border_1()
                      .bg(vis.pill.bg).border_color(vis.pill.border)
                      .text_size(11).font_medium().text_color(vis.pill.fg)
                      .child(vis.pill.label))
                ));
            }))
            .child(h_flex().id("ghv-st-base").w_full().pl(3).py(8).items_center()
              .child(div().flex_none().w(34).flex().items_center().justify_center()
                .child(div().size(8).rounded(4).border_1().border_color(gh.fgMuted)))
              .child(div().px(6).py(1).rounded(5).bg(gh.raised).border_1().border_color(gh.borderMuted)
                .font_family(mono).text_size(11.5).text_color(gh.fgMuted)
                .child(stack.baseRefName || baseRef)))), orderedStack.length * 52 + 64);

      rows.push(
        v_flex().id("ghv-mb-stack").w_full()
          .child(h_flex().id("ghv-mb-stack-toggle").w_full().px(16).py(12).gap(12).items_center()
            .cursor_pointer().hover((s) => s.bg(gh.surface))
            .on_click((_e, cx2) => this.toggleCollapsible("stack", this.stackExpanded, (v) => { this.stackExpanded = v; }, cx2))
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
          .when(Boolean(stackBody), (el) => el.child(stackBody))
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
          .when(Boolean(this.mergeError), (el) => el.child(this.renderMergeError(gh)))
      );
    }

    const card = v_flex().id("ghv-merge-box").flex_1().min_w(0).rounded(6)
      .border_1().border_color(cardBorder).bg(gh.canvas).overflow_hidden()
      .children(rows.map((row, ri) =>
        div().w_full().when(ri > 0, (el) => el.border_t(1).border_color(gh.borderMuted)).child(row)
      ));

    const connector = state === "MERGED"
      ? div().flex_none().w_full().h(12)
      : div().flex_none().w_full().pl(showAvatars ? 64 : 24).h(20)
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
              issueTypes: (r.issueTypes?.nodes ?? [])
                .filter((t) => t?.id && t?.name && t.isEnabled !== false)
                .map((t) => ({
                  id: t.id,
                  name: t.name,
                  color: String(t.color || "GRAY").toUpperCase(),
                  description: t.description || "",
                })),
              issueFields: (r.owner?.issueFields?.nodes ?? [])
                .map((f) => {
                  if (!f?.id || !f?.name) return null;
                  if (f.__typename === "IssueFieldSingleSelect") {
                    return {
                      id: f.id,
                      name: f.name,
                      kind: "single_select",
                      options: (f.options ?? []).map((o) => ({ id: o.id, name: o.name, color: String(o.color || "GRAY").toUpperCase() })),
                    };
                  }
                  if (f.__typename === "IssueFieldDate") return { id: f.id, name: f.name, kind: "date" };
                  if (f.__typename === "IssueFieldNumber") return { id: f.id, name: f.name, kind: "number" };
                  if (f.__typename === "IssueFieldText") return { id: f.id, name: f.name, kind: "text" };
                  return null;
                })
                .filter(Boolean),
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

  openSidebarPicker(kind, cx, extraProps = {}) {
    if (kind !== "lock" && kind !== "projectField" && kind !== "subIssueMenu") this.ensureRepoOptions(cx);
    const isPr = this.p?.kind === "pr" || Boolean(this.issue?.pull_request);
    const locked = Boolean(this.sidebar?.locked ?? this.issue?.locked);
    const isScalarField = (kind === "issueField" || kind === "projectField") && extraProps?.field?.kind !== "single_select";
    const width = kind === "subIssueMenu" ? 230 : kind === "createSubIssue" ? 390 : kind === "lock" ? 290 : 304;
    const height = kind === "subIssueMenu" ? 78
      : kind === "createSubIssue" ? 266
      : kind === "lock" ? (locked ? 136 : 210)
      : isScalarField ? 154
      : 352;
    openOverlay({
      mod: "github-view",
      kind: "popup",
      at: "pointer",
      width,
      height,
      props: {
        role: "sidebar-picker",
        viewId: this.viewId,
        kind,
        isPr,
        ...extraProps,
      },
    });
  }

  // Sends a sidebar edit that is already on screen, and takes it back with `undo` if GitHub refuses.
  // `body` goes to GraphQL as JSON, for values `gh -f` can't pass; its errors come inside a good answer.
  // `done(answer)` may return false for an answer that is no good either.
  // `also(answer)` lists other items the edit changed, to refresh in the local cache with this one.
  sendEdit(cx, busyKey, { command, body, failed, undo, done, also, timeout = 15_000 }) {
    this.pickerBusy.add(busyKey);
    const touch = this.cacheTouch();
    const seq = this.seq;
    const [name, ...args] = body ? ["sh", "-c", 'printf "%s" "$1" | gh api graphql --input -', "sh", JSON.stringify(body)] : command;
    cx.spawn(async (cx) => {
      const res = await exec(name, args, { cwd: "/tmp", timeout }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      let answer = null;
      try { answer = JSON.parse(res?.stdout || "null"); } catch {}
      const refused = body ? answer?.errors?.[0]?.message || "" : "";
      if (res?.code === 0 && !refused) touch(also?.(answer));
      if (this.seq !== seq) return;
      this.pickerBusy.delete(busyKey);
      if (!res || res.code !== 0 || refused || done?.(answer) === false) {
        undo?.();
        this.flashSidebarError(`${failed}: ${refused || res?.stderr || "permission denied"}`, cx);
        setShared("hub.ghView.sidebarTick", Date.now());
        return;
      }
      invalidateGhPrefetch(this.p?.repoName, this.p?.kind, this.p?.number);
      this.bumpSidebarTick(cx);
    });
  }

  setSubIssues(list) {
    this.subIssues = list;
    this.subIssuesSummary = { total: list.length, completed: list.filter((s) => s.state === "CLOSED").length, percentCompleted: 0 };
  }

  createSubIssue(title, body, issueTypeId, cx) {
    const parentId = this.sidebar?.nodeId;
    const repoId = this.repoId;
    const cleanTitle = String(title || "").trim();
    if (!parentId || !repoId || !cleanTitle || this.pickerBusy.has("subcreate")) return;
    const input = { repositoryId: repoId, title: cleanTitle, parentIssueId: parentId };
    if (String(body || "").trim()) input.body = String(body).trim();
    if (issueTypeId) input.issueTypeId = issueTypeId;
    this.sendEdit(cx, "subcreate", {
      body: { query: CREATE_SUB_ISSUE_MUTATION, variables: { input } },
      timeout: 20_000,
      failed: "Couldn't create sub-issue",
      done: (answer) => {
        const created = answer?.data?.createIssue?.issue;
        if (!created?.number) return false;
        this.setSubIssues([
          ...(this.subIssues ?? []),
          {
            id: created.id || "",
            number: Number(created.number),
            title: created.title || cleanTitle,
            state: String(created.state || "OPEN").toUpperCase(),
            url: created.url || "",
            repoName: created.repository?.nameWithOwner || this.p?.repoName || "",
            issueType: created.issueType?.name ? { name: created.issueType.name, color: String(created.issueType.color || "GRAY").toUpperCase() } : null,
            assignees: [],
          },
        ]);
        this.subIssuesExpanded = true;
      },
      also: (answer) => [answer?.data?.createIssue?.issue ?? {}],
    });
    this.bumpSidebarTick(cx);
  }

  addExistingSubIssue(target, cx) {
    const parentId = this.sidebar?.nodeId;
    if (!parentId || !target?.id) return;
    const busyKey = `subadd:${target.id}`;
    if (this.pickerBusy.has(busyKey)) return;
    if ((this.subIssues ?? []).some((s) => s.id === target.id || (s.number === target.number && s.repoName === target.repoName))) return;
    const prev = [...(this.subIssues ?? [])];
    this.setSubIssues([
      ...prev,
      {
        id: target.id,
        number: Number(target.number),
        title: target.title || `#${target.number}`,
        state: String(target.state || "OPEN").toUpperCase(),
        url: target.url || "",
        repoName: target.repoName || this.p?.repoName || "",
        issueType: null,
        assignees: [],
      },
    ]);
    this.subIssuesExpanded = true;
    this.sendEdit(cx, busyKey, {
      body: { query: ADD_SUB_ISSUE_MUTATION, variables: { issueId: parentId, subIssueId: target.id } },
      failed: `Couldn't link sub-issue #${target.number}`,
      also: () => [target],
      undo: () => this.setSubIssues(prev),
      done: (answer) => {
        const type = answer?.data?.addSubIssue?.subIssue?.issueType;
        if (type?.name) {
          this.subIssues = this.subIssues.map((s) => s.id === target.id ? { ...s, issueType: { name: type.name, color: String(type.color || "GRAY").toUpperCase() } } : s);
        }
      },
    });
    this.bumpSidebarTick(cx);
  }

  removeSubIssue(sub, cx) {
    const parentId = this.sidebar?.nodeId;
    if (!parentId || !sub?.id) return;
    const busyKey = `subrm:${sub.id}`;
    if (this.pickerBusy.has(busyKey)) return;
    const prev = [...(this.subIssues ?? [])];
    this.setSubIssues(prev.filter((s) => s.id !== sub.id));
    this.sendEdit(cx, busyKey, {
      body: { query: REMOVE_SUB_ISSUE_MUTATION, variables: { issueId: parentId, subIssueId: sub.id } },
      failed: `Couldn't remove sub-issue #${sub.number}`,
      also: () => [sub],
      undo: () => this.setSubIssues(prev),
    });
    this.bumpSidebarTick(cx);
  }

  setIssueType(typeObj, cx) {
    const sb = this.sidebar;
    if (!sb?.nodeId || this.pickerBusy.has("issueType")) return;
    const prev = sb.issueType;
    const clearing = !typeObj || (prev && prev.id === typeObj.id);
    sb.issueType = clearing ? null : typeObj;
    this.sendEdit(cx, "issueType", {
      body: { query: UPDATE_ISSUE_TYPE_MUTATION, variables: { issueId: sb.nodeId, issueTypeId: clearing ? null : typeObj.id } },
      failed: "Couldn't update issue type",
      undo: () => { sb.issueType = prev; },
    });
    this.bumpSidebarTick(cx);
  }

  setIssueField(fieldDef, nextVal, cx) {
    const sb = this.sidebar;
    if (!sb?.nodeId || !fieldDef?.id) return;
    const busyKey = `ifld:${fieldDef.id}`;
    if (this.pickerBusy.has(busyKey)) return;
    const prevFields = [...(sb.issueFields ?? [])];
    const clearing = nextVal == null || nextVal === "";
    const inputObj = { fieldId: fieldDef.id };
    let nextEntry = null;
    if (clearing) {
      inputObj.delete = true;
    } else if (fieldDef.kind === "single_select") {
      inputObj.singleSelectOptionId = nextVal.id;
      nextEntry = {
        id: fieldDef.id,
        name: fieldDef.name,
        kind: "single_select",
        optionId: nextVal.id,
        value: nextVal.name,
        rawValue: nextVal.name,
        color: nextVal.color || "GRAY",
        options: fieldDef.options ?? [],
      };
    } else if (fieldDef.kind === "date") {
      const raw = String(nextVal).trim();
      inputObj.dateValue = raw;
      nextEntry = { id: fieldDef.id, name: fieldDef.name, kind: "date", value: formatIsoDate(raw), rawValue: raw };
    } else if (fieldDef.kind === "number") {
      const num = Number(nextVal);
      if (!Number.isFinite(num)) return;
      inputObj.numberValue = num;
      nextEntry = { id: fieldDef.id, name: fieldDef.name, kind: "number", value: String(num), rawValue: String(num) };
    } else {
      const txt = String(nextVal);
      inputObj.textValue = txt;
      nextEntry = { id: fieldDef.id, name: fieldDef.name, kind: "text", value: txt, rawValue: txt };
    }

    const without = prevFields.filter((f) => f.id !== fieldDef.id);
    sb.issueFields = nextEntry
      ? [...without, nextEntry].sort((a, b) => {
          const rank = (k) => (k === "single_select" ? 0 : k === "date" ? 1 : 2);
          return rank(a.kind) - rank(b.kind);
        })
      : without;
    this.sendEdit(cx, busyKey, {
      body: { query: SET_ISSUE_FIELD_VALUE_MUTATION, variables: { issueId: sb.nodeId, issueFields: [inputObj] } },
      failed: `Couldn't update ${fieldDef.name}`,
      undo: () => { sb.issueFields = prevFields; },
    });
    this.bumpSidebarTick(cx);
  }

  setProjectField(projectItem, fieldDef, nextVal, cx) {
    const sb = this.sidebar;
    if (!sb?.projects || !projectItem?.id || !projectItem?.projectId || !fieldDef?.id) return;
    const busyKey = `pfld:${projectItem.id}:${fieldDef.id}`;
    if (this.pickerBusy.has(busyKey)) return;
    const targetProj = sb.projects.find((p) => p.id === projectItem.id);
    if (!targetProj) return;
    const isStatus = targetProj.statusField?.id === fieldDef.id;
    const targetFld = isStatus
      ? targetProj.statusField
      : (targetProj.extraFields ?? []).find((f) => f.id === fieldDef.id);
    if (!targetFld) return;

    const prevSnap = { value: targetFld.value, rawValue: targetFld.rawValue, color: targetFld.color, optionId: targetFld.optionId };
    let clearing = nextVal == null || nextVal === "";
    let gqlValue = null;

    if (targetFld.kind === "single_select") {
      if (!clearing && targetFld.optionId && targetFld.optionId === nextVal.id) clearing = true;
      targetFld.value = clearing ? "" : nextVal.name;
      targetFld.rawValue = clearing ? "" : nextVal.name;
      targetFld.color = clearing ? "GRAY" : (nextVal.color || "GRAY");
      targetFld.optionId = clearing ? "" : nextVal.id;
      if (!clearing) gqlValue = { singleSelectOptionId: nextVal.id };
    } else if (targetFld.kind === "number") {
      if (!clearing) {
        const num = Number(nextVal);
        if (!Number.isFinite(num)) return;
        targetFld.value = String(num);
        targetFld.rawValue = String(num);
        gqlValue = { number: num };
      } else {
        targetFld.value = "";
        targetFld.rawValue = "";
      }
    } else if (targetFld.kind === "date") {
      if (!clearing) {
        const raw = String(nextVal).trim();
        targetFld.value = formatIsoDate(raw);
        targetFld.rawValue = raw;
        gqlValue = { date: raw };
      } else {
        targetFld.value = "";
        targetFld.rawValue = "";
      }
    } else {
      if (!clearing) {
        const txt = String(nextVal);
        targetFld.value = txt;
        targetFld.rawValue = txt;
        gqlValue = { text: txt };
      } else {
        targetFld.value = "";
        targetFld.rawValue = "";
      }
    }
    if (isStatus) targetProj.status = targetFld.value;
    const ids = { projectId: projectItem.projectId, itemId: projectItem.id, fieldId: fieldDef.id };
    this.sendEdit(cx, busyKey, {
      body: clearing
        ? { query: CLEAR_PROJECT_FIELD_MUTATION, variables: ids }
        : { query: UPDATE_PROJECT_FIELD_MUTATION, variables: { ...ids, value: gqlValue } },
      failed: `Couldn't update ${fieldDef.name}`,
      undo: () => {
        Object.assign(targetFld, prevSnap);
        if (isStatus) targetProj.status = prevSnap.value;
      },
    });
    this.bumpSidebarTick(cx);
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
    this.sendEdit(cx, busyKey, {
      command: has
        ? ["gh", "api", "-X", "DELETE", `repos/${slug}/issues/${num}/labels/${encodeURIComponent(label.name)}`]
        : ["gh", "api", "-X", "POST", `repos/${slug}/issues/${num}/labels`, "-f", `labels[]=${label.name}`],
      failed: `Couldn't ${has ? "remove" : "add"} label "${label.name}"`,
      undo: () => { if (this.issue) this.issue.labels = prevLabels; },
    });
    cx.notify();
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
    this.sendEdit(cx, busyKey, {
      command: ["gh", "api", "-X", has ? "DELETE" : "POST", `repos/${slug}/issues/${num}/assignees`, "-f", `assignees[]=${login}`],
      failed: `Couldn't update assignee ${login}`,
      undo: () => { if (this.sidebar) this.sidebar.assignees = prev; },
    });
    cx.notify();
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
    this.sendEdit(cx, busyKey, {
      command: ["gh", "api", "-X", removingPending ? "DELETE" : "POST", `repos/${slug}/pulls/${num}/requested_reviewers`, "-f", `reviewers[]=${login}`],
      failed: `Couldn't ${removingPending ? "remove" : "request"} reviewer ${login}`,
      undo: () => {
        if (!this.sidebar) return;
        this.sidebar.reviewers = prevRevs;
        this.sidebar.suggestedReviewers = prevSugs;
      },
    });
    cx.notify();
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
    this.sendEdit(cx, busyKey, {
      command: ["gh", "api", "graphql", "-f", `projectId=${proj.id}`, ...(existing
        ? ["-f", `itemId=${existing.id}`, "-f", `query=${DELETE_PROJECT_ITEM_MUTATION}`]
        : ["-f", `contentId=${sb.nodeId}`, "-f", `query=${ADD_PROJECT_ITEM_MUTATION}`])],
      failed: `Couldn't ${existing ? "remove from" : "add to"} project "${proj.title}"`,
      undo: () => { sb.projects = prev; },
      done: (answer) => {
        const itemId = answer?.data?.addProjectV2ItemById?.item?.id;
        if (itemId) sb.projects = sb.projects.map((p) => (p.projectId === proj.id ? { ...p, id: itemId } : p));
      },
    });
    cx.notify();
  }

  selectMilestone(ms, cx) {
    const slug = this.p?.repoName;
    const num = this.p?.number;
    if (!slug || !num || !this.sidebar || this.pickerBusy.has("ms")) return;
    const prev = this.sidebar.milestone;
    const clearing = !ms || (prev && prev.number === ms.number);
    this.sidebar.milestone = clearing ? null : ms;
    const path = `repos/${slug}/issues/${num}`;
    this.sendEdit(cx, "ms", {
      command: clearing
        ? ["sh", "-c", 'printf \'{"milestone":null}\' | gh api -X PATCH "$1" --input - >/dev/null', "sh", path]
        : ["gh", "api", "-X", "PATCH", path, "-F", `milestone=${ms.number}`],
      failed: "Couldn't update milestone",
      undo: () => { if (this.sidebar) this.sidebar.milestone = prev; },
    });
    this.bumpSidebarTick(cx);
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
    this.sendEdit(cx, busyKey, {
      command: ["gh", "api", "graphql",
        "-f", `issueId=${isPr ? target.id : sb.nodeId}`,
        "-f", `prId=${isPr ? sb.nodeId : target.id}`,
        "-f", `query=${has ? REMOVE_CLOSE_ISSUE_REF_MUTATION : ADD_CLOSE_ISSUE_REF_MUTATION}`],
      failed: `Couldn't ${has ? "unlink" : "link"} #${target.number}`,
      also: () => [target],
      undo: () => { sb[listKey] = prev; },
    });
    this.bumpSidebarTick(cx);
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
    this.sendEdit(cx, "lock", {
      command: ["gh", "api", "graphql", "-f", `id=${sb.nodeId}`, ...(reason ? ["-f", `reason=${reason}`] : []),
        "-f", `query=${nextLocked ? LOCK_LOCKABLE_MUTATION : UNLOCK_LOCKABLE_MUTATION}`],
      failed: `Couldn't ${nextLocked ? "lock" : "unlock"} conversation`,
      undo: () => { sb.locked = prevLocked; sb.activeLockReason = prevReason; },
    });
    this.bumpSidebarTick(cx);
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
      invalidateGhPrefetch(this.p?.repoName, this.p?.kind, this.p?.number);
      cx.notify();
    });
  }

  requestSuggestedReviewer(sug, cx) {
    const login = sug?.login;
    if (!login || !this.p?.repoName || !this.p?.number || this.requestingReviewers.has(login)) return;
    this.requestingReviewers.add(login);
    const touch = this.cacheTouch();
    cx.notify();
    const seq = this.seq;
    cx.spawn(async (cx) => {
      const res = await exec("gh", [
        "pr", "edit", String(this.p.number),
        "--repo", this.p.repoName,
        "--add-reviewer", login,
      ], { cwd: "/tmp", timeout: 20_000 }).catch(() => null);
      if (res?.code === 0) touch();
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
      invalidateGhPrefetch(this.p?.repoName, this.p?.kind, this.p?.number);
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

    // Editor of one date, number or text field. `p` keeps the ids of the two kinds of field apart.
    const scalarEditor = (p, title, filled, set) => {
      const saveScalar = () => {
        const val = String(this.pickerQuery || "").trim();
        host.enqueueSidebarAction((hCx) => set(val || null, hCx));
        closeMe();
      };
      return v_flex().id(`ghsb-pop-${p}scalar`).size_full().bg(gh.surface).text_color(gh.fg)
        .track_focus(this.handle)
        .on_key_down((ev, cx2) => {
          if (ev.key === "escape") { closeMe(); cx2.stop_propagation(); }
          else if (ev.key === "enter") { saveScalar(); cx2.stop_propagation(); }
        })
        .child(h_flex().flex_none().w_full().px(12).py(8).gap(6).items_center()
          .bg(gh.raised).border_b(1).border_color(gh.borderSubtle)
          .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(gh.fgStrong).child(title))
          .child(div().id(`ghsb-pop-${p}sc-x`).size(20).rounded(4).flex().items_center().justify_center()
            .cursor_pointer().hover((s) => s.bg(gh.hover)).on_click(() => closeMe())
            .child(svg(ICON.x).size(12).text_color(gh.fgMuted))))
        .child(v_flex().flex_1().w_full().p(12).gap(10)
          .child(h_flex().w_full().h(30).px(8).rounded(6).items_center().bg(gh.canvas).border_1().border_color(gh.border)
            .on_mouse_down("left", (_e, cx2) => { try { this.pickerInput.focus(); } catch {} cx2.stop_propagation(); })
            .child(Input.new(this.pickerInput).flex_1().min_w(0).h_full().text_size(12.5).text_color(gh.fg)))
          .child(h_flex().w_full().gap(8).justify_end()
            .when(filled, (el) => el.child(
              div().id(`ghsb-${p}sc-clr`).px(10).h(28).rounded(6).flex().items_center().justify_center()
                .bg(gh.raised).border_1().border_color(gh.border).text_size(12).text_color(gh.fgMuted)
                .cursor_pointer().hover((s) => s.bg(gh.hover))
                .on_click(() => {
                  host.enqueueSidebarAction((hCx) => set(null, hCx));
                  closeMe();
                })
                .child("Clear")
            ))
            .child(div().id(`ghsb-${p}sc-save`).px(12).h(28).rounded(6).flex().items_center().justify_center()
              .bg(gh.openBg).text_size(12).font_semibold().text_color("#ffffff")
              .cursor_pointer().hover((s) => s.opacity(0.9))
              .on_click(() => saveScalar())
              .child("Save"))));
    };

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

    if (kind === "issueType") {
      const curId = sb?.issueType?.id || "";
      const list = (opts?.issueTypes ?? []).filter((t) => !q || t.name.toLowerCase().includes(q) || (t.description || "").toLowerCase().includes(q));
      const busy = host.pickerBusy.has("issueType");
      const rows = list.map((it, idx) => {
        const selected = it.id === curId;
        const hex = ghNamedHex(it.color, gh.isLight);
        return h_flex().id(`ghsb-pktype-${idx}`).flex_none().w_full().px(12).py(7).gap(8).items_start()
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .when(busy, (el) => el.opacity(0.55))
          .on_click(() => {
            host.enqueueSidebarAction((hCx) => host.setIssueType(it, hCx));
            closeMe();
          })
          .child(div().flex_none().w(14).pt(2).when(selected, (c) => c.child(svg(ICON.check).size(12).text_color(gh.fgStrong))))
          .child(v_flex().flex_1().min_w(0).gap(2)
            .child(div().self_start().px(8).py(1).rounded(12).border_1()
              .bg(hex ? `${hex}22` : gh.raised).border_color(hex ? `${hex}88` : gh.border)
              .text_size(11.5).font_semibold().text_color(hex ?? gh.fg)
              .child(it.name))
            .when(Boolean(it.description), (d) => d.child(div().truncate().text_size(11).text_color(gh.fgMuted).child(it.description))));
      });
      if (curId && !q) {
        rows.unshift(
          h_flex().id("ghsb-pktype-clear").flex_none().w_full().px(12).py(7).gap(8).items_center()
            .border_b(1).border_color(gh.borderSubtle).cursor_pointer().hover((s) => s.bg(gh.hover))
            .on_click(() => {
              host.enqueueSidebarAction((hCx) => host.setIssueType(null, hCx));
              closeMe();
            })
            .child(svg(ICON.x).size(12).text_color(gh.fgMuted))
            .child(div().text_size(12).text_color(gh.fgMuted).child("Clear type"))
        );
      }
      return pickerFrame("Change type", rows, q ? "No matching types" : "No issue types available");
    }

    if (kind === "fields") {
      const curMap = new Map((sb?.issueFields ?? []).map((f) => [f.id, f]));
      const defs = (opts?.issueFields ?? []).length ? opts.issueFields : (sb?.issueFields ?? []);
      const list = defs.filter((f) => !q || f.name.toLowerCase().includes(q));
      const rows = list.map((f, idx) => {
        const cur = curMap.get(f.id) ?? null;
        const merged = cur ? { ...f, ...cur, options: f.options ?? cur.options } : f;
        const hex = cur?.kind === "single_select" ? ghNamedHex(cur.color, gh.isLight) : null;
        return h_flex().id(`ghsb-pkf-${idx}`).flex_none().w_full().px(12).py(8).gap(8).items_center()
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .on_click(() => {
            closeMe();
            host.enqueueSidebarAction((hCx) => host.openSidebarPicker("issueField", hCx, { field: merged }));
          })
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(gh.fgStrong).child(f.name))
          .when(Boolean(cur?.value) && cur.kind === "single_select", (el) => el.child(
            div().flex_none().px(7).py(1).rounded(12).border_1()
              .bg(hex ? `${hex}22` : gh.raised).border_color(hex ? `${hex}88` : gh.border)
              .text_size(11).font_medium().text_color(hex ?? gh.fg).child(cur.value)
          ))
          .when(Boolean(cur?.value) && cur.kind !== "single_select", (el) => el.child(
            div().flex_none().text_size(11.5).text_color(gh.fgMuted).child(cur.value)
          ))
          .when(!cur?.value, (el) => el.child(
            div().flex_none().text_size(11).text_color(gh.fgSubtle).child("Unset")
          ));
      });
      return pickerFrame("Edit fields", rows, q ? "No matching fields" : "No issue fields configured");
    }

    if (kind === "issueField") {
      const fProp = this.p?.field;
      const liveDef = (opts?.issueFields ?? []).find((x) => x.id === fProp?.id) ?? fProp;
      const liveVal = (sb?.issueFields ?? []).find((x) => x.id === fProp?.id) ?? null;
      const field = liveDef ? { ...liveDef, ...(liveVal ?? {}), options: liveDef.options ?? liveVal?.options ?? fProp?.options ?? [] } : null;
      if (!field) return div();
      const busy = host.pickerBusy.has(`ifld:${field.id}`);

      if (field.kind === "single_select") {
        const curOptId = liveVal?.optionId || "";
        const list = (field.options ?? []).filter((o) => !q || o.name.toLowerCase().includes(q));
        const rows = list.map((o, idx) => {
          const selected = o.id === curOptId;
          const hex = ghNamedHex(o.color, gh.isLight);
          return h_flex().id(`ghsb-pkfo-${idx}`).flex_none().w_full().px(12).py(7).gap(8).items_center()
            .cursor_pointer().hover((s) => s.bg(gh.hover))
            .when(busy, (el) => el.opacity(0.55))
            .on_click(() => {
              host.enqueueSidebarAction((hCx) => host.setIssueField(field, selected ? null : o, hCx));
              closeMe();
            })
            .child(div().flex_none().w(14).when(selected, (c) => c.child(svg(ICON.check).size(12).text_color(gh.fgStrong))))
            .child(div().px(8).py(1).rounded(12).border_1()
              .bg(hex ? `${hex}22` : gh.raised).border_color(hex ? `${hex}88` : gh.border)
              .text_size(11.5).font_semibold().text_color(hex ?? gh.fg)
              .child(o.name));
        });
        if (curOptId && !q) {
          rows.unshift(
            h_flex().id("ghsb-pkfo-clear").flex_none().w_full().px(12).py(7).gap(8).items_center()
              .border_b(1).border_color(gh.borderSubtle).cursor_pointer().hover((s) => s.bg(gh.hover))
              .on_click(() => {
                host.enqueueSidebarAction((hCx) => host.setIssueField(field, null, hCx));
                closeMe();
              })
              .child(svg(ICON.x).size(12).text_color(gh.fgMuted))
              .child(div().text_size(12).text_color(gh.fgMuted).child(`Clear ${field.name}`))
          );
        }
        return pickerFrame(`Set ${field.name}`, rows, "No options");
      }

      return scalarEditor("", `Edit ${field.name}`, Boolean(liveVal?.value), (val, hCx) => host.setIssueField(field, val, hCx));
    }

    if (kind === "projectField") {
      const pItem = this.p?.projectItem;
      const fld = this.p?.field;
      if (!pItem || !fld) return div();
      const liveProj = (sb?.projects ?? []).find((x) => x.id === pItem.id) ?? pItem;
      const liveFld = liveProj.statusField?.id === fld.id
        ? liveProj.statusField
        : (liveProj.extraFields ?? []).find((x) => x.id === fld.id) ?? fld;
      const busy = host.pickerBusy.has(`pfld:${liveProj.id}:${liveFld.id}`);

      if (liveFld.kind === "single_select") {
        const curOptId = liveFld.optionId || "";
        const list = (liveFld.options ?? []).filter((o) => !q || o.name.toLowerCase().includes(q));
        const rows = list.map((o, idx) => {
          const selected = o.id === curOptId;
          const hex = ghNamedHex(o.color, gh.isLight);
          return h_flex().id(`ghsb-pkpf-${idx}`).flex_none().w_full().px(12).py(8).gap(9).items_center()
            .cursor_pointer().hover((s) => s.bg(gh.hover))
            .when(busy, (el) => el.opacity(0.55))
            .on_click(() => {
              host.enqueueSidebarAction((hCx) => host.setProjectField(liveProj, liveFld, o, hCx));
              closeMe();
            })
            .child(div().flex_none().size(12).rounded(6).border_2().border_color(hex ?? gh.fgMuted)
              .when(selected, (c) => c.bg(hex ?? gh.accent)))
            .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_medium().text_color(gh.fgStrong).child(o.name))
            .when(selected, (c) => c.child(svg(ICON.check).size(12).flex_none().text_color(gh.fgStrong)));
        });
        if (curOptId && !q) {
          rows.unshift(
            h_flex().id("ghsb-pkpf-clear").flex_none().w_full().px(12).py(7).gap(8).items_center()
              .border_b(1).border_color(gh.borderSubtle).cursor_pointer().hover((s) => s.bg(gh.hover))
              .on_click(() => {
                host.enqueueSidebarAction((hCx) => host.setProjectField(liveProj, liveFld, null, hCx));
                closeMe();
              })
              .child(svg(ICON.x).size(12).text_color(gh.fgMuted))
              .child(div().text_size(12).text_color(gh.fgMuted).child(`Clear ${liveFld.name}`))
          );
        }
        return pickerFrame(`Select ${liveFld.name.toLowerCase()}`, rows, "No options");
      }

      return scalarEditor("p", `${liveProj.title} · ${liveFld.name}`, Boolean(liveFld.value), (val, hCx) => host.setProjectField(liveProj, liveFld, val, hCx));
    }

    if (kind === "subIssueMenu") {
      return v_flex().id("ghsb-pop-subm").size_full().p(5).gap(2).bg(gh.surface).text_color(gh.fg)
        .track_focus(this.handle)
        .on_key_down((ev, cx2) => {
          if (ev.key === "escape") { closeMe(); cx2.stop_propagation(); }
        })
        .child(h_flex().id("ghsb-subm-create").h(32).px(10).gap(8).rounded(6).items_center()
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .on_click(() => {
            closeMe();
            host.enqueueSidebarAction((hCx) => host.openSidebarPicker("createSubIssue", hCx));
          })
          .child(svg(ICON.plusCircle).size(14).flex_none().text_color(gh.fgMuted))
          .child(div().flex_1().text_size(12.5).font_medium().text_color(gh.fgStrong).child("Create sub-issue")))
        .child(h_flex().id("ghsb-subm-add").h(32).px(10).gap(8).rounded(6).items_center()
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .on_click(() => {
            closeMe();
            host.enqueueSidebarAction((hCx) => host.openSidebarPicker("addSubIssue", hCx));
          })
          .child(svg(ICON.issueOpen).size(14).flex_none().text_color(gh.fgMuted))
          .child(div().flex_1().text_size(12.5).font_medium().text_color(gh.fgStrong).child("Add existing issue")));
    }

    if (kind === "createSubIssue") {
      const types = opts?.issueTypes ?? [];
      const titleVal = String(this.pickerQuery || "").trim();
      const busy = host.pickerBusy.has("subcreate");
      const submit = () => {
        if (!titleVal || busy) return;
        const bodyVal = this.subBodyQuery || "";
        const typeId = this.subTypeId || "";
        host.enqueueSidebarAction((hCx) => host.createSubIssue(titleVal, bodyVal, typeId, hCx));
        closeMe();
      };
      return v_flex().id("ghsb-pop-csub").size_full().bg(gh.surface).text_color(gh.fg)
        .track_focus(this.handle)
        .on_key_down((ev, cx2) => {
          if (ev.key === "escape") { closeMe(); cx2.stop_propagation(); }
          else if (ev.key === "enter") { submit(); cx2.stop_propagation(); }
        })
        .child(h_flex().flex_none().w_full().px(12).py(8).gap(6).items_center()
          .bg(gh.raised).border_b(1).border_color(gh.borderSubtle)
          .child(svg(ICON.plusCircle).size(13).flex_none().text_color(gh.fgMuted))
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(gh.fgStrong)
            .child(`Create sub-issue for #${host.p?.number ?? ""}`))
          .child(div().id("ghsb-csub-x").size(20).rounded(4).flex().items_center().justify_center()
            .cursor_pointer().hover((s) => s.bg(gh.hover)).on_click(() => closeMe())
            .child(svg(ICON.x).size(12).text_color(gh.fgMuted))))
        .child(v_flex().flex_1().w_full().p(12).gap(10)
          .child(v_flex().w_full().gap(4)
            .child(div().text_size(11.5).font_semibold().text_color(gh.fgMuted).child("Title"))
            .child(h_flex().w_full().h(30).px(8).rounded(6).items_center().bg(gh.canvas).border_1().border_color(gh.border)
              .on_mouse_down("left", (_e, cx2) => { try { this.pickerInput.focus(); } catch {} cx2.stop_propagation(); })
              .child(Input.new(this.pickerInput).flex_1().min_w(0).h_full().text_size(12.5).text_color(gh.fg))))
          .when(Boolean(this.subBodyInput), (el) => el.child(
            v_flex().w_full().gap(4)
              .child(div().text_size(11.5).font_semibold().text_color(gh.fgMuted).child("Description"))
              .child(h_flex().w_full().h(30).px(8).rounded(6).items_center().bg(gh.canvas).border_1().border_color(gh.border)
                .on_mouse_down("left", (_e, cx2) => { try { this.subBodyInput.focus(); } catch {} cx2.stop_propagation(); })
                .child(Input.new(this.subBodyInput).flex_1().min_w(0).h_full().text_size(12).text_color(gh.fg)))
          ))
          .when(types.length > 0, (el) => el.child(
            v_flex().w_full().gap(5)
              .child(div().text_size(11.5).font_semibold().text_color(gh.fgMuted).child("Type (optional)"))
              .child(h_flex().w_full().gap(6).flex_wrap().children(types.map((it, idx) => {
                const on = this.subTypeId === it.id;
                const hex = ghNamedHex(it.color, gh.isLight);
                return div().id(`ghsb-csub-t-${idx}`).px(8).py(1.5).rounded(12).border_1()
                  .bg(on ? (hex ? `${hex}38` : gh.hover) : (hex ? `${hex}14` : gh.raised))
                  .border_color(on ? (hex ?? gh.accent) : (hex ? `${hex}66` : gh.border))
                  .text_size(11.5).font_semibold().text_color(hex ?? gh.fg)
                  .cursor_pointer().hover((s) => s.opacity(0.9))
                  .on_click((_e, cx2) => { this.subTypeId = on ? "" : it.id; cx2.notify(); })
                  .child(it.name);
              })))
          ))
          .child(div().flex_1())
          .child(h_flex().w_full().gap(8).justify_end()
            .child(div().id("ghsb-csub-cancel").px(10).h(28).rounded(6).flex().items_center().justify_center()
              .bg(gh.raised).border_1().border_color(gh.border).text_size(12).text_color(gh.fg)
              .cursor_pointer().hover((s) => s.bg(gh.hover))
              .on_click(() => closeMe())
              .child("Cancel"))
            .child(div().id("ghsb-csub-go").px(12).h(28).rounded(6).flex().items_center().justify_center()
              .bg(titleVal ? gh.openBg : gh.raised)
              .border_1().border_color(titleVal ? gh.openBg : gh.border)
              .text_size(12).font_semibold().text_color(titleVal ? "#ffffff" : gh.fgSubtle)
              .when(Boolean(titleVal) && !busy, (b) => b.cursor_pointer().hover((s) => s.opacity(0.9)).on_click(() => submit()))
              .child(busy ? "Creating…" : "Create sub-issue"))));
    }

    if (kind === "addSubIssue") {
      const selfNum = Number(host.p?.number || 0);
      const linkedIds = new Set((host.subIssues ?? []).map((s) => s.id));
      const linkedNums = new Set((host.subIssues ?? []).map((s) => s.number));
      const list = (opts?.issues ?? [])
        .filter((it) => it.number !== selfNum)
        .filter((it) => !q || String(it.number).includes(q) || it.title.toLowerCase().includes(q))
        .sort((a, b) => Number(linkedIds.has(b.id) || linkedNums.has(b.number)) - Number(linkedIds.has(a.id) || linkedNums.has(a.number)));
      const rows = list.map((it, idx) => {
        const linked = linkedIds.has(it.id) || linkedNums.has(it.number);
        const busy = host.pickerBusy.has(`subadd:${it.id}`) || host.pickerBusy.has(`subrm:${it.id}`);
        const closed = it.state === "CLOSED";
        return h_flex().id(`ghsb-pkas-${idx}`).flex_none().w_full().px(12).py(7).gap(7).items_start()
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .when(busy, (el) => el.opacity(0.55))
          .on_click(() => {
            host.enqueueSidebarAction((hCx) => (linked ? host.removeSubIssue(it, hCx) : host.addExistingSubIssue(it, hCx)));
            closeMe();
          })
          .child(div().flex_none().w(14).pt(1).when(linked, (c) => c.child(svg(ICON.check).size(12).text_color(gh.fgStrong))))
          .child(div().flex_none().pt(1).child(svg(closed ? ICON.issueClosed : ICON.issueOpen).size(13.5).text_color(closed ? gh.mergedIcon : gh.openIcon)))
          .child(v_flex().flex_1().min_w(0).gap(1)
            .child(div().truncate().text_size(12.5).font_semibold().text_color(gh.fgStrong).child(it.title))
            .child(div().text_size(11).text_color(gh.fgMuted).child(`#${it.number}`)));
      });
      return pickerFrame("Add existing sub-issue", rows, q ? "No matching issues" : "No open issues available");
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
    const issueType = sb?.issueType ?? null;
    const issueFields = sb?.issueFields ?? [];
    const showFieldsSection = !isPr && (issueFields.length > 0 || (this.repoOptions?.issueFields?.length ?? 0) > 0);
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
      const el = key ? div().id(key) : div();
      return el.px(8).py(1.5).rounded(12).text_size(11.5).font_medium()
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
      // 3b. Type (GitHub Issue Types — Issues only)
      .when(!isPr, (el) => {
        const typeHex = issueType ? ghNamedHex(issueType.color, gh.isLight) : null;
        return el.child(section("type", "Type",
          issueType
            ? h_flex().w_full().items_center().child(
                div().id("ghsb-type-pill").px(9).py(2).rounded(12).border_1()
                  .bg(typeHex ? `${typeHex}22` : gh.raised)
                  .border_color(typeHex ? `${typeHex}88` : gh.border)
                  .text_size(12).font_semibold().text_color(typeHex ?? gh.fg)
                  .cursor_pointer().hover((s) => s.opacity(0.85))
                  .on_click((_e, cx2) => this.openSidebarPicker("issueType", cx2))
                  .child(issueType.name)
              )
            : div().text_size(12).text_color(gh.fgMuted).child("No type"),
          { pickerKind: "issueType" }
        ));
      })
      // 3c. Fields (GitHub Issue Fields — Issues only)
      .when(showFieldsSection, (el) => el.child(section("fields", "Fields",
        issueFields.length > 0
          ? v_flex().w_full().gap(9).children(issueFields.map((fld, fi) => {
              const hex = fld.kind === "single_select" ? ghNamedHex(fld.color, gh.isLight) : null;
              return h_flex().id(`ghsb-fld-${fi}`).w_full().gap(8).items_center()
                .cursor_pointer().rounded(5)
                .hover((s) => s.bg(gh.surface))
                .on_click((_e, cx2) => this.openSidebarPicker("issueField", cx2, { field: fld }))
                .child(div().w(104).flex_none().truncate().text_size(12).text_color(gh.fgMuted).child(fld.name))
                .child(h_flex().flex_1().min_w(0).items_center()
                  .when(fld.kind === "single_select", (x) => x.child(
                    div().px(9).py(1.5).rounded(12).border_1()
                      .bg(hex ? `${hex}22` : gh.raised)
                      .border_color(hex ? `${hex}88` : gh.border)
                      .text_size(11.5).font_semibold().text_color(hex ?? gh.fg)
                      .child(fld.value)
                  ))
                  .when(fld.kind !== "single_select", (x) => x.child(
                    div().truncate().text_size(12.5).text_color(gh.fgStrong).child(fld.value)
                  )));
            }))
          : div().text_size(12).text_color(gh.fgMuted).child("No fields set"),
        { pickerKind: "fields" }
      )))
      // 4. Projects
      .child(section("projects", "Projects",
        projects.length > 0
          ? v_flex().w_full().gap(8).children(projects.map((pr, pi) => {
              const sf = pr.statusField;
              const statusHex = sf?.value ? ghNamedHex(sf.color, gh.isLight) : null;
              const extra = pr.extraFields ?? [];
              const expanded = this.expandedProjects.has(pr.id);
              const prjKey = `prj:${pr.id}`;
              const prjExtraBody = extra.length > 0 ? this.wrapCollapsible(prjKey, expanded, () =>
                v_flex().w_full().p(6).gap(2).border_t(1).border_color(gh.borderSubtle).bg(gh.canvas)
                  .children(extra.map((ef, ei) => {
                    const efHex = ef.kind === "single_select" && ef.value ? ghNamedHex(ef.color, gh.isLight) : null;
                    const editable = (ef.kind === "single_select" && (ef.options?.length ?? 0) > 0)
                      || ef.kind === "number" || ef.kind === "date" || ef.kind === "text";
                    const placeholder = ef.kind === "single_select" ? "Choose an option"
                      : ef.kind === "number" ? "Enter number…"
                      : ef.kind === "date" ? "Enter date…"
                      : ef.kind === "text" ? "Enter text…"
                      : "—";
                    return h_flex().id(`ghsb-prj-ef-${pi}-${ei}`).w_full().px(6).py(6).gap(8).items_center().rounded(5)
                      .when(editable, (x) => x.cursor_pointer().hover((s) => s.bg(gh.surface))
                        .on_click((_e, cx2) => this.openSidebarPicker("projectField", cx2, { projectItem: pr, field: ef })))
                      .child(div().w(78).flex_none().truncate().text_size(12).text_color(gh.fgMuted).child(ef.name))
                      .child(h_flex().flex_1().min_w(0).items_center()
                        .when(ef.kind === "single_select" && Boolean(ef.value), (x) => x.child(
                          div().px(8).py(1).rounded(12).border_1()
                            .bg(efHex ? `${efHex}22` : gh.raised).border_color(efHex ? `${efHex}88` : gh.border)
                            .text_size(11.5).font_semibold().text_color(efHex ?? gh.fg).child(ef.value)
                        ))
                        .when(!(ef.kind === "single_select" && Boolean(ef.value)), (x) => x.child(
                          div().truncate().text_size(12).text_color(ef.value ? gh.fgStrong : gh.fgSubtle).child(ef.value || placeholder)
                        )));
                  })), extra.length * 34 + 14) : null;
              return v_flex().id(`ghsb-prj-${pi}`).w_full().rounded(6).overflow_hidden()
                .bg(gh.canvas).border_1().border_color(gh.borderMuted)
                // Top row: table icon + project title
                .child(h_flex().id(`ghsb-prj-hdr-${pi}`).w_full().px(10).py(8).gap(8).items_center()
                  .when(Boolean(pr.url), (x) => x.cursor_pointer().hover((s) => s.bg(gh.surface)).on_click(() => openUrl(pr.url)))
                  .child(svg(ICON.table).size(14).flex_none().text_color(gh.fgMuted))
                  .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(gh.fgStrong).child(pr.title)))
                // Status row (interactive pill + expand chevron for additional project fields)
                .when(Boolean(sf) || extra.length > 0, (el) => el.child(
                  h_flex().id(`ghsb-prj-st-${pi}`).w_full().px(10).pb(9).pt(1).gap(8).items_center()
                    .when(Boolean(sf), (sEl) => sEl
                      .child(div().w(74).flex_none().text_size(12).text_color(gh.fgMuted).child(sf.name))
                      .child(h_flex().id(`ghsb-prj-stbtn-${pi}`).px(9).py(1.5).gap(5).items_center().rounded(12).border_1()
                        .bg(statusHex ? `${statusHex}22` : gh.raised)
                        .border_color(statusHex ? `${statusHex}88` : gh.border)
                        .cursor_pointer().hover((s) => s.opacity(0.85))
                        .tooltip(`Change ${sf.name}`)
                        .on_click((_e, cx2) => this.openSidebarPicker("projectField", cx2, { projectItem: pr, field: sf }))
                        .child(div().text_size(11.5).font_semibold().text_color(statusHex ?? gh.fgMuted).child(sf.value || "No status"))
                        .child(svg(ICON.chevronDown).size(10).flex_none().text_color(statusHex ?? gh.fgMuted))))
                    .child(div().flex_1())
                    .when(extra.length > 0, (exEl) => exEl.child(
                      div().id(`ghsb-prj-exp-${pi}`).size(22).rounded(4).flex().items_center().justify_center()
                        .cursor_pointer().hover((s) => s.bg(gh.hover))
                        .tooltip(expanded ? "Hide project fields" : "Show project fields")
                        .on_click((_e, cx2) => this.toggleCollapsible(prjKey, expanded, (v) => {
                          if (v) this.expandedProjects.add(pr.id);
                          else this.expandedProjects.delete(pr.id);
                        }, cx2))
                        .child(svg(expanded ? ICON.chevronUp : ICON.chevronDown).size(12).text_color(gh.fgMuted))
                    ))
                ))
                // Expanded custom ProjectV2 fields (smooth slide animation)
                .when(Boolean(prjExtraBody), (el) => el.child(prjExtraBody));
            }))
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
      .when(this.linearIssues.length > 0, (el) => el.child(section("linear", "Linear",
        v_flex().w_full().gap(6).children(this.linearIssues.map((li) =>
          h_flex().id(`ghsb-lin-${li.identifier}`).w_full().gap(7).items_start().cursor_pointer()
            .tooltip(`${li.identifier} · ${li.state}`)
            .on_click(() => openLinearTab(li))
            .child(div().flex_none().text_size(11.5).line_height(1.45).text_color(gh.fgMuted).child(li.identifier))
            .child(div().flex_1().min_w(0).text_size(12.5).font_semibold().line_height(1.35).text_color(gh.fgStrong)
              .hover((s) => s.text_color(gh.link).underline())
              .child(li.title))
        ))
      )))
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

  fileEmptyReason(f) {
    if (f.changeType === "RENAMED" && !f.additions && !f.deletions) {
      return f.previousPath ? `File renamed without changes (from ${f.previousPath})` : "File renamed without changes";
    }
    if (this.diffError && f.hasPatch === undefined && !this.diffMap?.has(f.path)) {
      return `Couldn't load diff: ${this.diffError}`;
    }
    if (!f.additions && !f.deletions) {
      if (f.changeType === "ADDED") return "Empty file added";
      if (f.changeType === "DELETED") return "Empty file deleted";
      return "No text diff available (binary or mode-only change)";
    }
    return "Diff too large to load via GitHub API (open in browser for full diff)";
  }

  setFilesViewMode(mode, cx) {
    const next = mode === "flat" ? "flat" : "tree";
    if (this.filesViewMode === next) return;
    this.filesViewMode = next;
    try { localStorage.setItem("ghViewFilesMode", next); } catch {}
    this.invalidateFilesRows();
    cx.notify();
  }

  getFilesTree(files, query) {
    const q = String(query || "").trim();
    const cache = this._filesTreeCache;
    if (cache && cache.files === files && cache.query === q) return cache.tree;
    const tree = buildFileTree(files, q);
    this._filesTreeCache = { files, query: q, tree };
    return tree;
  }

  findFileRowIndex(layout, filePath) {
    if (!layout || !filePath) return -1;
    const entryIdx = layout.fileEntryIndexByPath?.get(filePath);
    if (entryIdx === undefined) return -1;
    let extraBefore = 0;
    for (const span of layout.openSpans ?? []) {
      if (span.entryIdx < entryIdx) extraBefore = span.extraAfter;
      else break;
    }
    return 1 + entryIdx + extraBefore;
  }

  jumpToChangedFile(filePath, cx) {
    this.tab = "files";
    const q = String(this.filesFilterQuery || "").trim().toLowerCase();
    if (q && !String(filePath || "").toLowerCase().includes(q)) {
      this.filesFilterQuery = "";
      try { this.filesFilterInput?.set_value(""); } catch {}
    }
    for (const anc of ancestorDirPaths(filePath)) this.expandedDirs.add(anc);
    this.openFiles.add(filePath);
    this.invalidateFilesRows();
    this.loadDiff(cx);
    const f = (this.pr?.files ?? []).find((x) => x.path === filePath);
    if (f && !this.diffMap?.has(filePath) && f.hasPatch === false && (f.additions > 0 || f.deletions > 0)) {
      this.loadFileDiffLocal(f, cx);
    }
    const layout = this.getFilesLayout();
    const rowIdx = this.findFileRowIndex(layout, filePath);
    if (rowIdx >= 0) this.filesScroll?.scroll_to_item(rowIdx, "top");
    cx.notify();
  }

  getFilesLayout(opts = {}) {
    const files = this.pr?.files ?? [];
    const totalExpected = Number(this.pr?.changedFiles || 0);
    const width = Math.max(360, Number(this.width) || 960);
    const maxPageW = Number(opts.maxPageW) || 1012;
    const wideSidebar = Boolean(opts.wideSidebar);
    const title = String(opts.title ?? this.issue?.title ?? this.p?.title ?? "");
    const numberStr = String(opts.number ?? this.p?.number ?? "");
    const labels = Array.isArray(opts.labels) ? opts.labels : (this.issue?.labels ?? []);
    const labelsKey = wideSidebar ? "" : labels.map((l) => l?.name || "").join("|");
    const mode = this.filesViewMode === "flat" ? "flat" : "tree";
    const filterQuery = String(this.filesFilterQuery || "").trim();

    const cache = this._filesLayoutCache;
    if (
      cache &&
      cache.files === files &&
      cache.version === this._filesRowsVersion &&
      cache.totalExpected === totalExpected &&
      cache.width === width &&
      cache.maxPageW === maxPageW &&
      cache.title === title &&
      cache.numberStr === numberStr &&
      cache.labelsKey === labelsKey &&
      cache.mode === mode &&
      cache.filterQuery === filterQuery
    ) {
      return cache;
    }

    const availPageW = Math.min(Math.max(360, width - 48), maxPageW);
    const availCardW = Math.min(Math.max(360, width - 48), 1012);
    const baseDiffInnerW = Math.max(200, availCardW - 30);

    const titleLines = estimateWrappedLines(`${title} #${numberStr}`, availPageW, 14.5);
    let labelRows = 0;
    if (labels.length > 0 && !wideSidebar) {
      labelRows = 1;
      let rowW = 0;
      for (const l of labels) {
        const pillW = Math.ceil((String(l?.name || "").length * 7.2) + 22);
        if (rowW > 0 && rowW + 6 + pillW > availPageW) {
          labelRows++;
          rowW = pillW;
        } else {
          rowW = rowW > 0 ? rowW + 6 + pillW : pillW;
        }
      }
    }
    const titleHeight = 20 + 16 + 13 + titleLines * 32 + (labelRows > 0 ? 8 + labelRows * 24 + (labelRows - 1) * 6 : 0);

    if (!files.length) {
      const emptyRow = this.diffLoading
        ? { kind: "empty", key: "empty:loading", text: "Loading changed files…", height: 68 }
        : !this.diffError
          ? { kind: "empty", key: "empty:none", text: "No changed files", height: 68 }
          : null;
      const itemSizes = emptyRow ? [titleHeight, emptyRow.height, 20] : [titleHeight, 20];
      const layout = {
        files,
        version: this._filesRowsVersion,
        totalExpected,
        width,
        maxPageW,
        title,
        numberStr,
        labelsKey,
        mode,
        filterQuery,
        titleHeight,
        entries: [],
        fileEntryIndexByPath: new Map(),
        allDirPaths: [],
        folderCount: 0,
        visibleDirCount: 0,
        openDirCount: 0,
        matchedCount: 0,
        totalCount: 0,
        emptyRow,
        openSpans: [],
        filesEndRow: 1,
        statusRow: -1,
        statusText: "",
        statusKey: "",
        statusHeight: 0,
        totalRows: itemSizes.length,
        itemSizes,
      };
      this._filesLayoutCache = layout;
      return layout;
    }

    const tree = this.getFilesTree(files, filterQuery);
    let entries;
    let fileEntryIndexByPath;
    let visibleDirCount = 0;
    let openDirCount = 0;

    if (mode === "tree") {
      const flat = flattenFileTree(tree, this.expandedDirs, { forceExpand: Boolean(filterQuery) });
      entries = flat.entries;
      fileEntryIndexByPath = flat.fileEntryIndexByPath;
      visibleDirCount = flat.visibleDirCount;
      openDirCount = flat.openDirCount;
    } else {
      entries = [];
      fileEntryIndexByPath = new Map();
      for (const { file, fileIdx } of tree.matched) {
        const idx = entries.length;
        const filePath = file.path || "";
        if (!fileEntryIndexByPath.has(filePath)) fileEntryIndexByPath.set(filePath, idx);
        entries.push({
          kind: "file",
          key: `fh:${fileIdx}:${filePath}`,
          file,
          fileIdx,
          name: filePath,
          depth: 0,
        });
      }
    }

    if (!entries.length) {
      const emptyRow = {
        kind: "empty",
        key: "empty:filtered",
        text: `No files match “${filterQuery}”`,
        height: 68,
      };
      const itemSizes = [titleHeight, emptyRow.height, 20];
      const layout = {
        files,
        version: this._filesRowsVersion,
        totalExpected,
        width,
        maxPageW,
        title,
        numberStr,
        labelsKey,
        mode,
        filterQuery,
        titleHeight,
        entries,
        fileEntryIndexByPath,
        allDirPaths: tree.allDirPaths,
        folderCount: tree.folderCount,
        visibleDirCount: 0,
        openDirCount: 0,
        matchedCount: tree.matchedCount,
        totalCount: tree.totalCount,
        emptyRow,
        openSpans: [],
        filesEndRow: 1,
        statusRow: -1,
        statusText: "",
        statusKey: "",
        statusHeight: 0,
        totalRows: itemSizes.length,
        itemSizes,
      };
      this._filesLayoutCache = layout;
      return layout;
    }

    const openSpans = [];
    if (this.openFiles.size > 0) {
      const openEntryIndices = [];
      for (const path of this.openFiles) {
        const idx = fileEntryIndexByPath.get(path);
        if (idx !== undefined) openEntryIndices.push(idx);
      }
      openEntryIndices.sort((a, b) => a - b);

      let extraBefore = 0;
      for (const entryIdx of openEntryIndices) {
        const entry = entries[entryIdx];
        const f = entry.file;
        const fileIdx = entry.fileIdx;
        const path = f.path || "";
        const depth = mode === "tree" ? entry.depth : 0;
        const indentPx = filesIndentPx(mode, depth);
        const diffInnerW = Math.max(200, availCardW - indentPx - 30);
        const diffMaxCols = Math.max(24, Math.floor(diffInnerW / 7.6));
        const diffLines = this.diffMap?.get(path) ?? null;
        const fileLoading = (this.diffLoading && f.hasPatch === undefined) || this.fileDiffLoading.has(path);
        let bodyCount = 1;
        let displayLines = null;
        let hasMore = false;
        let msgKind = null;
        let msgText = "";
        let msgHeight = 0;
        let moreText = "";
        let moreHeight = 0;
        if (fileLoading && !diffLines) {
          msgKind = "loading";
          msgText = "Loading diff…";
        } else if (!fileLoading && !diffLines) {
          msgKind = "empty";
          msgText = this.fileEmptyReason(f);
        } else if (diffLines) {
          const shownRaw = Math.min(diffLines.length, 400);
          hasMore = diffLines.length > 400;
          if (shownRaw === 0) {
            msgKind = "nodiff";
            msgText = this.fileEmptyReason(f);
          } else {
            displayLines = [];
            for (let li = 0; li < shownRaw; li++) {
              const raw = diffLines[li] || " ";
              const isAdd = raw.startsWith("+") && !raw.startsWith("+++");
              const isDel = raw.startsWith("-") && !raw.startsWith("---");
              const isHunk = raw.startsWith("@@");
              const lineKind = isAdd ? "add" : isDel ? "del" : isHunk ? "hunk" : "ctx";
              const segs = wrapDiffLine(raw, diffMaxCols);
              for (let si = 0; si < segs.length; si++) {
                displayLines.push({ text: segs[si], lineKind, rawIdx: li, segIdx: si });
              }
            }
            if (hasMore) {
              moreText = `… ${diffLines.length - 400} more lines (open in browser for full diff)`;
              const ml = estimateWrappedLines(moreText, diffInnerW, 7.6);
              moreHeight = 16 + ml * 18 + 1;
            }
            bodyCount = displayLines.length + (hasMore ? 1 : 0);
          }
        }
        if (msgText) {
          const ml = estimateWrappedLines(msgText, diffInnerW, 7.6);
          msgHeight = 20 + ml * 18 + 1;
        }
        const headerRow = 1 + entryIdx + extraBefore;
        extraBefore += bodyCount;
        openSpans.push({
          entryIdx,
          entry,
          fileIdx,
          path,
          file: f,
          depth,
          headerRow,
          bodyCount,
          extraAfter: extraBefore,
          diffLines,
          displayLines,
          hasMore,
          msgKind,
          msgText,
          msgHeight,
          moreText,
          moreHeight,
        });
      }
    }

    const totalExtra = openSpans.length ? openSpans[openSpans.length - 1].extraAfter : 0;
    const filesEndRow = 1 + entries.length + totalExtra;
    let statusText = "";
    let statusKey = "";
    let statusHeight = 0;
    if (this.diffLoading && files.length > 0) {
      statusKey = "status:loading";
      statusText = totalExpected > files.length
        ? `Loading more files… (${fmtNum(files.length)} / ${fmtNum(totalExpected)})`
        : `Loading diffs… (${fmtNum(files.length)} files)`;
    } else if (!this.diffLoading && this.diffLoaded && files.length >= 3000 && totalExpected > files.length) {
      statusKey = "status:limit";
      statusText = `Showing first ${fmtNum(files.length)} of ${fmtNum(totalExpected)} files (GitHub API limit — open in browser for the rest)`;
    }
    if (statusText) {
      const sl = estimateWrappedLines(statusText, baseDiffInnerW, 7.6);
      statusHeight = 10 + 16 + sl * 18;
    }
    const statusRow = statusText ? filesEndRow : -1;
    const totalRows = filesEndRow + (statusText ? 1 : 0) + 1; // + bottom spacer

    const itemSizes = new Array(totalRows);
    itemSizes[0] = titleHeight;
    let spanCursor = 0;
    let rowCursor = 1;
    for (let entryIdx = 0; entryIdx < entries.length; entryIdx++) {
      itemSizes[rowCursor++] = filesEntryHeight(mode, entries, entryIdx);
      if (spanCursor < openSpans.length && openSpans[spanCursor].entryIdx === entryIdx) {
        const span = openSpans[spanCursor++];
        if (span.msgText) {
          itemSizes[rowCursor++] = span.msgHeight;
        } else {
          const n = span.displayLines.length;
          for (let j = 0; j < n; j++) {
            const firstLine = j === 0;
            const last = !span.hasMore && j === n - 1;
            itemSizes[rowCursor++] = FILES_DIFF_LINE_H + (firstLine ? 4 : 0) + (last ? 5 : 0);
          }
          if (span.hasMore) {
            itemSizes[rowCursor++] = span.moreHeight;
          }
        }
      }
    }
    if (statusRow >= 0) itemSizes[rowCursor++] = statusHeight;
    itemSizes[rowCursor++] = 20;

    const layout = {
      files,
      version: this._filesRowsVersion,
      totalExpected,
      width,
      maxPageW,
      title,
      numberStr,
      labelsKey,
      mode,
      filterQuery,
      titleHeight,
      entries,
      fileEntryIndexByPath,
      allDirPaths: tree.allDirPaths,
      folderCount: tree.folderCount,
      visibleDirCount,
      openDirCount,
      matchedCount: tree.matchedCount,
      totalCount: tree.totalCount,
      emptyRow: null,
      openSpans,
      filesEndRow,
      statusRow,
      statusText,
      statusKey,
      statusHeight,
      totalRows,
      itemSizes,
    };
    this._filesLayoutCache = layout;
    return layout;
  }

  resolveFilesEntryRow(layout, entryIdx, open) {
    const entry = layout.entries[entryIdx];
    const topGap = filesEntryTopGap(layout.mode, layout.entries, entryIdx);
    const height = filesEntryHeight(layout.mode, layout.entries, entryIdx);
    if (entry.kind === "dir") {
      return {
        kind: "dir-row",
        key: entry.key,
        path: entry.path,
        name: entry.name,
        leafName: entry.leafName,
        depth: entry.depth,
        open: entry.open,
        fileCount: entry.fileCount,
        additions: entry.additions,
        deletions: entry.deletions,
        topGap,
        height,
      };
    }
    return {
      kind: "file-header",
      key: entry.key,
      file: entry.file,
      name: entry.name,
      depth: layout.mode === "tree" ? entry.depth : 0,
      treeMode: layout.mode === "tree",
      open,
      first: entryIdx === 0,
      topGap,
      height,
    };
  }

  resolveFilesRow(layout, rowIndex) {
    if (rowIndex === 0) return { kind: "title", key: "title", height: layout.titleHeight };
    if (rowIndex === layout.totalRows - 1) return { kind: "spacer", key: "bottom-pad", height: 20 };
    if (layout.emptyRow) return layout.emptyRow;
    if (rowIndex === layout.statusRow) return { kind: "status", key: layout.statusKey, text: layout.statusText, height: layout.statusHeight };

    const spans = layout.openSpans;
    if (!spans.length) {
      return this.resolveFilesEntryRow(layout, rowIndex - 1, false);
    }

    // Binary search for last open span with span.headerRow <= rowIndex
    let lo = 0, hi = spans.length - 1, hit = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (spans[mid].headerRow <= rowIndex) { hit = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    if (hit < 0) {
      return this.resolveFilesEntryRow(layout, rowIndex - 1, false);
    }
    const span = spans[hit];
    if (rowIndex === span.headerRow) {
      return this.resolveFilesEntryRow(layout, span.entryIdx, true);
    }
    if (rowIndex <= span.headerRow + span.bodyCount) {
      const offset = rowIndex - span.headerRow - 1;
      if (span.msgText) {
        return {
          kind: "file-msg",
          key: `fm:${span.fileIdx}:${span.msgKind}`,
          text: span.msgText,
          depth: span.depth,
          treeMode: layout.mode === "tree",
          last: true,
          compact: false,
          height: span.msgHeight,
        };
      }
      if (offset < span.displayLines.length) {
        const seg = span.displayLines[offset];
        const firstLine = offset === 0;
        const last = !span.hasMore && offset === span.displayLines.length - 1;
        return {
          kind: "diff-line",
          key: seg.segIdx === 0 ? `dl:${span.fileIdx}:${seg.rawIdx}` : `dl:${span.fileIdx}:${seg.rawIdx}:${seg.segIdx}`,
          text: seg.text,
          lineKind: seg.lineKind,
          depth: span.depth,
          treeMode: layout.mode === "tree",
          firstLine,
          last,
          height: FILES_DIFF_LINE_H + (firstLine ? 4 : 0) + (last ? 5 : 0),
        };
      }
      return {
        kind: "file-msg",
        key: `fm:${span.fileIdx}:more`,
        text: span.moreText,
        depth: span.depth,
        treeMode: layout.mode === "tree",
        last: true,
        compact: true,
        height: span.moreHeight,
      };
    }
    return this.resolveFilesEntryRow(layout, rowIndex - 1 - span.extraAfter, false);
  }

  filesRowKey(layout, rowIndex) {
    if (rowIndex === 0) return "title";
    if (rowIndex === layout.totalRows - 1) return "bottom-pad";
    if (layout.emptyRow) return layout.emptyRow.key;
    if (rowIndex === layout.statusRow) return layout.statusKey;
    const spans = layout.openSpans;
    if (!spans.length) {
      return layout.entries[rowIndex - 1]?.key || `fe:${rowIndex - 1}`;
    }
    let lo = 0, hi = spans.length - 1, hit = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (spans[mid].headerRow <= rowIndex) { hit = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    if (hit < 0) {
      return layout.entries[rowIndex - 1]?.key || `fe:${rowIndex - 1}`;
    }
    const span = spans[hit];
    if (rowIndex === span.headerRow) return span.entry.key;
    if (rowIndex <= span.headerRow + span.bodyCount) {
      const offset = rowIndex - span.headerRow - 1;
      if (span.msgText) return `fm:${span.fileIdx}:${span.msgKind}`;
      if (offset < span.displayLines.length) {
        const seg = span.displayLines[offset];
        return seg.segIdx === 0 ? `dl:${span.fileIdx}:${seg.rawIdx}` : `dl:${span.fileIdx}:${seg.rawIdx}:${seg.segIdx}`;
      }
      return `fm:${span.fileIdx}:more`;
    }
    const entryIdx = rowIndex - 1 - span.extraAfter;
    return layout.entries[entryIdx]?.key || `fe:${entryIdx}`;
  }

  onFilesRowClick(key, cx) {
    if (!key) return;
    if (key.startsWith("fd:")) {
      const dirPath = key.slice(3);
      if (!dirPath || String(this.filesFilterQuery || "").trim()) return;
      if (this.expandedDirs.has(dirPath)) {
        this.expandedDirs.delete(dirPath);
      } else {
        for (const anc of ancestorDirPaths(dirPath)) this.expandedDirs.add(anc);
        this.expandedDirs.add(dirPath);
      }
      this.invalidateFilesRows();
      cx.notify();
      return;
    }
    if (!key.startsWith("fh:")) return;
    const files = this.pr?.files ?? [];
    const sep = key.indexOf(":", 3);
    let f = null;
    if (sep > 3) {
      const idx = Number(key.slice(3, sep));
      if (Number.isInteger(idx) && idx >= 0 && idx < files.length) f = files[idx];
    }
    if (!f) {
      const path = sep > 3 ? key.slice(sep + 1) : key.slice(3);
      f = files.find((x) => x.path === path) ?? null;
    }
    if (!f) return;
    const path = f.path;
    if (this.openFiles.has(path)) {
      this.openFiles.delete(path);
    } else {
      this.openFiles.add(path);
      this.loadDiff(cx);
      if (!this.diffMap?.has(path) && f.hasPatch === false && (f.additions > 0 || f.deletions > 0)) {
        this.loadFileDiffLocal(f, cx);
      }
    }
    this.invalidateFilesRows();
    cx.notify();
  }

  renderFilesRow(row, gh, mono, maxPageW, title, p, labels, wideSidebar, labelPill) {
    if (row.kind === "title") {
      return div().w_full().h(row.height).overflow_hidden().flex().justify_center().px(24).pt(20).pb(16).child(
        v_flex().w_full().max_w(maxPageW).gap(8).pb(12).border_b(1).border_color(gh.borderMuted)
          .child(h_flex().w_full().gap(8).flex_wrap().items_baseline()
            .child(div().text_size(24).font_semibold().line_height(1.25).text_color(gh.fgStrong).child(title))
            .child(div().text_size(24).text_color(gh.fgMuted).child(`#${p.number ?? ""}`)))
          .when(labels.length > 0 && !wideSidebar, (x) => x.child(h_flex().gap(6).flex_wrap().children(labels.map((l) => labelPill(l, null)))))
      );
    }
    if (row.kind === "spacer") {
      return div().w_full().h(row.height);
    }
    if (row.kind === "empty") {
      return div().w_full().h(row.height).flex().justify_center().px(24).child(
        div().w_full().max_w(1012).h_full().p(24).text_color(gh.fgMuted).child(row.text)
      );
    }
    if (row.kind === "status") {
      return div().w_full().h(row.height).flex().justify_center().px(24).pt(10).child(
        div().w_full().max_w(1012).h_full().px(14).py(8).text_size(12).text_color(gh.fgMuted).child(row.text)
      );
    }
    if (row.kind === "dir-row") {
      const guides = renderTreeGuides(row.depth, gh);
      const iconPath = folderIcon(row.leafName, row.open, gh.isLight);
      return div().w_full().h(row.height).flex().justify_center().px(24).child(
        h_flex().w_full().max_w(1012).h_full()
          .when(guides.length > 0, (el) => el.children(guides))
          .child(
            div().flex_1().min_w(0).h_full().when(row.topGap > 0, (el) => el.pt(row.topGap)).child(
              h_flex().w_full().h(FILES_TREE_DIR_H).px(8).gap(7).items_center().rounded(6)
                .cursor_pointer().hover((s) => s.bg(gh.hover))
                .child(svg(row.open ? "mods/files/chevron-down.svg" : "mods/files/chevron-right.svg").size(12).flex_none().text_color(gh.fgMuted))
                .child(image(iconPath).size(16).flex_none())
                .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(12.5).font_medium().text_color(gh.fgStrong).child(row.name))
                .child(div().flex_none().px(6).py(1).rounded(10).bg(gh.counterBg).text_size(11).text_color(gh.fgMuted).child(String(row.fileCount)))
                .when(row.additions > 0, (el) => el.child(div().flex_none().text_size(11.5).font_medium().text_color(gh.addFg).child(`+${fmtNum(row.additions)}`)))
                .when(row.deletions > 0, (el) => el.child(div().flex_none().text_size(11.5).font_medium().text_color(gh.delFg).child(`−${fmtNum(row.deletions)}`)))
            )
          )
      );
    }
    if (row.kind === "file-header") {
      const f = row.file;
      const badge = f.changeType === "ADDED" ? ["A", gh.addFg]
        : f.changeType === "DELETED" ? ["D", gh.delFg]
        : f.changeType === "RENAMED" ? ["R", gh.link]
        : f.changeType === "COPIED" ? ["C", gh.link]
        : ["M", gh.warnFg];
      const baseName = row.treeMode ? row.name : (f.path?.split("/").pop() || f.path || "");
      const iconPath = fileIcon(baseName, gh.isLight, f.path || "");
      if (row.treeMode) {
        const guides = renderTreeGuides(row.depth, gh);
        const renameFrom = f.previousPath ? formatRenameFrom(f) : "";
        return div().w_full().h(row.height).flex().justify_center().px(24).child(
          h_flex().w_full().max_w(1012).h_full()
            .when(guides.length > 0, (el) => el.children(guides))
            .child(
              div().flex_1().min_w(0).h_full().when(row.topGap > 0, (el) => el.pt(row.topGap)).child(
                h_flex().w_full().h(FILES_TREE_FILE_H).px(10).gap(7).items_center().bg(gh.surface)
                  .border_1().border_color(gh.borderMuted)
                  .when(!row.open, (el) => el.rounded(6))
                  .when(row.open, (el) => el.rounded_t(6))
                  .cursor_pointer().hover((s) => s.bg(gh.hover))
                  .child(div().flex_none().w(12).text_size(11).text_color(gh.fgMuted).child(row.open ? "▾" : "▸"))
                  .child(div().w(14).flex_none().text_size(11).font_semibold().text_color(badge[1]).child(badge[0]))
                  .child(image(iconPath).size(15).flex_none())
                  .child(
                    h_flex().flex_1().min_w(0).gap(6).items_center().overflow_hidden()
                      .child(div().min_w(0).truncate().font_family(mono).text_size(12.5).text_color(gh.fgStrong).child(row.name))
                      .when(Boolean(renameFrom), (el) => el.child(
                        div().min_w(0).truncate().font_family(mono).text_size(11.5).text_color(gh.fgMuted).child(`← ${renameFrom}`)
                      ))
                  )
                  .when(f.additions > 0, (el) => el.child(div().flex_none().text_size(12).font_semibold().text_color(gh.addFg).child(`+${f.additions}`)))
                  .when(f.deletions > 0, (el) => el.child(div().flex_none().text_size(12).font_semibold().text_color(gh.delFg).child(`−${f.deletions}`)))
              )
            )
        );
      }
      return div().w_full().h(row.height).flex().justify_center().px(24).when(row.topGap > 0, (el) => el.pt(row.topGap)).child(
        h_flex().w_full().max_w(1012).h(FILES_HEADER_H).px(14).gap(8).items_center().bg(gh.surface)
          .border_1().border_color(gh.border)
          .when(!row.open, (el) => el.rounded(6))
          .when(row.open, (el) => el.rounded_t(6))
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .child(div().flex_none().w(12).text_size(11).text_color(gh.fgMuted).child(row.open ? "▾" : "▸"))
          .child(div().w(16).flex_none().text_size(11).font_semibold().text_color(badge[1]).child(badge[0]))
          .child(image(iconPath).size(15).flex_none())
          .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(12.5).text_color(gh.fgStrong)
            .child(f.previousPath ? `${f.previousPath} → ${f.path}` : f.path))
          .when(f.additions > 0, (el) => el.child(div().flex_none().text_size(12).font_semibold().text_color(gh.addFg).child(`+${f.additions}`)))
          .when(f.deletions > 0, (el) => el.child(div().flex_none().text_size(12).font_semibold().text_color(gh.delFg).child(`−${f.deletions}`)))
      );
    }
    if (row.kind === "file-msg") {
      const guides = row.treeMode ? renderTreeGuides(row.depth, gh) : [];
      const cardBorder = row.treeMode ? gh.borderMuted : gh.border;
      return div().w_full().h(row.height).flex().justify_center().px(24).child(
        h_flex().w_full().max_w(1012).h_full()
          .when(guides.length > 0, (el) => el.children(guides))
          .child(
            div().flex_1().min_w(0).h_full().bg(gh.canvas).border_l(1).border_r(1).border_color(cardBorder)
              .when(row.last, (el) => el.border_b(1).rounded_b(6))
              .px(14).py(row.compact ? 8 : 10).font_family(mono).text_size(12).text_color(gh.fgMuted)
              .child(row.text)
          )
      );
    }
    // kind === "diff-line"
    const guides = row.treeMode ? renderTreeGuides(row.depth, gh) : [];
    const cardBorder = row.treeMode ? gh.borderMuted : gh.border;
    return div().w_full().h(row.height).flex().justify_center().px(24).child(
      h_flex().w_full().max_w(1012).h_full()
        .when(guides.length > 0, (el) => el.children(guides))
        .child(
          div().flex_1().min_w(0).h_full().bg(gh.canvas).border_l(1).border_r(1).border_color(cardBorder)
            .when(row.firstLine, (el) => el.pt(4))
            .when(row.last, (el) => el.pb(4).border_b(1).rounded_b(6))
            .child(
              div().w_full().h(FILES_DIFF_LINE_H).px(14).flex().items_center().overflow_hidden().whitespace_nowrap()
                .font_family(mono).text_size(12)
                .when(row.lineKind === "add", (x) => x.bg(gh.addBg).text_color(gh.fgStrong))
                .when(row.lineKind === "del", (x) => x.bg(gh.delBg).text_color(gh.fgStrong))
                .when(row.lineKind === "hunk", (x) => x.bg(gh.branchBg).text_color(gh.branchFg))
                .when(row.lineKind === "ctx", (x) => x.text_color(gh.fgMuted))
                .child(row.text)
            )
        )
    );
  }

  renderFilesToolbar(layout, gh) {
    const isTree = layout.mode === "tree";
    const hasFilter = Boolean(layout.filterQuery);
    const totalFiles = layout.totalCount;
    const summaryText = hasFilter
      ? `${fmtNum(layout.matchedCount)} of ${fmtNum(totalFiles)} ${totalFiles === 1 ? "file" : "files"}`
      : isTree && layout.folderCount > 0
        ? `${fmtNum(totalFiles)} ${totalFiles === 1 ? "file" : "files"} · ${fmtNum(layout.folderCount)} ${layout.folderCount === 1 ? "folder" : "folders"}`
        : `${fmtNum(totalFiles)} ${totalFiles === 1 ? "file" : "files"}`;
    const allCollapsed = layout.visibleDirCount > 0 && layout.openDirCount === 0;

    return div().flex_none().w_full().flex().justify_center().px(24).py(8)
      .bg(gh.canvas).border_b(1).border_color(gh.borderSubtle)
      .child(
        h_flex().w_full().max_w(1012).gap(8).items_center()
          .child(
            h_flex().id("ghv-files-filter-box").w(240).min_w(130).h(28).px(8).gap(6).items_center().rounded(6)
              .bg(gh.surface).border_1().border_color(this.filesFilterFocused ? gh.accent : gh.border)
              .on_mouse_down("left", (_e, cx2) => { try { this.filesFilterInput?.focus(); } catch {} cx2.stop_propagation(); })
              .child(svg("mods/workspace-chrome/search.svg").size(12).flex_none().text_color(this.filesFilterFocused ? gh.accent : gh.fgMuted))
              .child(Input.new(this.filesFilterInput).flex_1().min_w(0).h_full().text_size(12).text_color(gh.fg))
              .when(Boolean(this.filesFilterQuery), (el) => el.child(
                div().id("ghv-files-filter-clear").flex_none().px(3).rounded(4).text_size(12).text_color(gh.fgMuted)
                  .cursor_pointer().hover((s) => s.bg(gh.hover).text_color(gh.fgStrong))
                  .tooltip("Clear filter")
                  .on_mouse_down("left", (_e, cx2) => {
                    cx2.stop_propagation();
                    this.filesFilterQuery = "";
                    try { this.filesFilterInput?.set_value(""); } catch {}
                    this.invalidateFilesRows();
                    cx2.notify();
                  })
                  .child("×")
              ))
          )
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(gh.fgMuted).child(summaryText))
          .when(this.openFiles.size > 0, (el) => el.child(
            div().id("ghv-files-close-diffs").flex_none().h(26).px(8).rounded(6)
              .flex().items_center().bg(gh.surface).border_1().border_color(gh.border)
              .text_size(11.5).font_medium().text_color(gh.fg)
              .cursor_pointer().hover((s) => s.bg(gh.hover))
              .tooltip("Collapse all expanded diffs")
              .on_click((_e, cx2) => {
                this.openFiles.clear();
                this.invalidateFilesRows();
                cx2.notify();
              })
              .child(`Collapse diffs (${this.openFiles.size})`)
          ))
          .when(isTree && layout.folderCount > 0 && !hasFilter, (el) => el.child(
            div().id("ghv-files-toggle-folders").flex_none().h(26).px(8).rounded(6)
              .flex().items_center().gap(5).bg(gh.surface).border_1().border_color(gh.border)
              .text_size(11.5).font_medium().text_color(gh.fg)
              .cursor_pointer().hover((s) => s.bg(gh.hover))
              .tooltip(allCollapsed ? "Expand all folders" : "Collapse all folders")
              .on_click((_e, cx2) => {
                if (allCollapsed) this.expandedDirs = new Set(layout.allDirPaths);
                else this.expandedDirs.clear();
                this.invalidateFilesRows();
                cx2.notify();
              })
              .child(svg("assets/icons/collapse-all.svg").size(12).text_color(gh.fgMuted))
              .child(allCollapsed ? "Expand all" : "Collapse all")
          ))
          .child(
            h_flex().flex_none().h(26).rounded(6).overflow_hidden().border_1().border_color(gh.border).bg(gh.surface)
              .child(
                div().id("ghv-files-mode-tree").h_full().px(9).flex().items_center()
                  .text_size(11.5).font_medium().cursor_pointer()
                  .bg(isTree ? gh.raised : gh.surface)
                  .text_color(isTree ? gh.fgStrong : gh.fgMuted)
                  .when(!isTree, (s) => s.hover((h) => h.bg(gh.hover).text_color(gh.fg)))
                  .on_click((_e, cx2) => this.setFilesViewMode("tree", cx2))
                  .child("Tree")
              )
              .child(div().w(1).h_full().bg(gh.borderMuted))
              .child(
                div().id("ghv-files-mode-flat").h_full().px(9).flex().items_center()
                  .text_size(11.5).font_medium().cursor_pointer()
                  .bg(!isTree ? gh.raised : gh.surface)
                  .text_color(!isTree ? gh.fgStrong : gh.fgMuted)
                  .when(isTree, (s) => s.hover((h) => h.bg(gh.hover).text_color(gh.fg)))
                  .on_click((_e, cx2) => this.setFilesViewMode("flat", cx2))
                  .child("Flat")
              )
          )
      );
  }

  renderFilesBody(gh, mono, maxPageW, title, p, labels, wideSidebar, labelPill, cx) {
    const layout = this.getFilesLayout({ maxPageW, title, number: p?.number, labels, wideSidebar });
    return v_flex().id("gh-view-scroll-files").size_full().min_h(0)
      .when(Boolean(this.diffError), (el) => el.child(
        div().flex_none().w_full().flex().justify_center().px(24).pt(16).child(
          h_flex().id("ghv-diff-error").w_full().max_w(1012).px(14).py(10).gap(10).items_center().rounded(6)
            .bg(gh.delBg).border_1().border_color(gh.delFg)
            .child(div().flex_1().min_w(0).text_size(12.5).text_color(gh.delFg).child(`Couldn't load diff: ${this.diffError}`))
            .child(div().id("ghv-diff-retry").flex_none().px(10).py(4).rounded(5)
              .bg(gh.surface).border_1().border_color(gh.border).text_size(12).font_medium().text_color(gh.fgStrong)
              .cursor_pointer().hover((s) => s.bg(gh.hover))
              .on_click((_e, cx2) => this.loadDiff(cx2, { force: true }))
              .child("Retry"))
        )
      ))
      .when(layout.totalCount > 0, (el) => el.child(this.renderFilesToolbar(layout, gh)))
      .child(
        v_flex().relative().flex_1().min_h(0).w_full()
          .child(
            v_virtual_list(
              "gh-view-files-list",
              layout.totalRows,
              layout.itemSizes,
              (i) => this.filesRowKey(layout, i),
              (range) => {
                const out = [];
                const end = Math.min(layout.totalRows, range.end);
                for (let i = range.start; i < end; i++) {
                  out.push(this.renderFilesRow(this.resolveFilesRow(layout, i), gh, mono, maxPageW, title, p, labels, wideSidebar, labelPill));
                }
                return out;
              },
            )
              .track_scroll(this.filesScroll)
              .size_full()
              .on_item_click((key, cx2) => this.onFilesRowClick(key, cx2))
          )
          .child(Scrollbar.vertical("gh-view-files-list").viewport_from_layout().absolute().inset_0())
      );
  }

  togglePin(isPr, cx) {
    const slug = String(this.p?.repoName || "").toLowerCase();
    const num = Number(this.p?.number);
    if (!slug || !Number.isFinite(num) || num <= 0) return;
    const kind = isPr ? "pr" : "issue";
    const raw = shared("hub.github.pinned");
    const all = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    const list = Array.isArray(all[slug]) ? all[slug] : [];
    const idx = list.findIndex((x) => x && x.kind === kind && Number(x.number) === num);
    let nextList;
    if (idx >= 0) {
      nextList = list.filter((_, i) => i !== idx);
    } else {
      const state = this.pr?.state || (this.issue?.state || "open").toUpperCase();
      const labels = (this.issue?.labels ?? []).slice(0, 10).map((l) => ({ name: l.name, color: l.color ?? "" }));
      const base = {
        kind,
        number: num,
        title: String(this.issue?.title ?? this.p?.title ?? ""),
        url: String(this.issue?.html_url ?? this.p?.url ?? ""),
        state: String(state).toUpperCase(),
        author: String(this.issue?.user?.login ?? ""),
        assignees: (this.issue?.assignees ?? []).map((u) => u?.login).filter(Boolean),
        labels,
        updatedAt: Date.parse(this.issue?.updated_at || "") || Date.now(),
        pinnedAt: Date.now(),
      };
      const snap = isPr
        ? {
            ...base,
            draft: Boolean(this.pr?.isDraft),
            branch: String(this.pr?.headRefName ?? ""),
            base: String(this.pr?.baseRefName ?? ""),
            additions: Number(this.pr?.additions) || 0,
            deletions: Number(this.pr?.deletions) || 0,
            review: String(this.pr?.reviewDecision ?? ""),
            ci: "none",
            checks: null,
            failed: [],
            stack: this.prStack ? { number: this.prStack.number, size: this.prStack.size, position: this.prStack.position } : null,
          }
        : {
            ...base,
            comments: Number(this.issue?.comments) || 0,
            linkedPrs: (this.sidebar?.devPrs ?? []).slice(0, 5).map((pr) => ({
              number: Number(pr.number),
              title: String(pr.title || ""),
              state: String(pr.state || "OPEN").toUpperCase(),
              draft: Boolean(pr.isDraft),
              url: String(pr.url || ""),
            })),
          };
      nextList = [...list, snap];
    }
    const nextAll = { ...all };
    if (nextList.length) nextAll[slug] = nextList;
    else delete nextAll[slug];
    setShared("hub.github.pinned", nextAll);
    cx.notify();
  }

  render(cx) {
    if (this.lightbox) return this.lightbox.render(cx);
    if (this.insights) return this.insights.render(cx);
    if (this.p?.role === "conflict-agent-menu" || this.p?.role === "agent-action-menu") return this.renderConflictAgentPopup(cx);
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
    const mut = shared("hub.github.mutated");
    if (mut && typeof mut.at === "number" && mut.at > this.lastMutatedAt) {
      this.lastMutatedAt = mut.at;
      if (
        mut.sourceViewId !== this.viewId &&
        !mut.fromLiveLoad &&
        mut.kind === "pr" &&
        this.p?.kind === "pr" &&
        String(mut.repoName || "").toLowerCase() === String(this.p?.repoName || "").toLowerCase()
      ) {
        const nums = new Set(
          (Array.isArray(mut.numbers) && mut.numbers.length ? mut.numbers : [mut.number])
            .map(Number)
            .filter((n) => Number.isFinite(n) && n > 0),
        );
        const curNum = Number(this.p?.number || 0);
        const affectsSelf = nums.has(curNum);
        const affectsStack = Boolean(this.prStack?.entries?.some((e) => nums.has(Number(e.number))));
        if (affectsSelf || affectsStack) {
          if (mut.state === "MERGED") {
            const nowIso = new Date().toISOString();
            if (affectsSelf) {
              if (this.pr) this.pr.state = "MERGED";
              if (this.issue) this.issue.state = "closed";
              if (this.prMeta) {
                this.prMeta.merged = true;
                this.prMeta.mergedAt = nowIso;
              }
            }
            if (affectsStack && this.prStack?.entries?.length) {
              this.prStack = {
                ...this.prStack,
                entries: this.prStack.entries.map((e) =>
                  nums.has(Number(e.number)) ? { ...e, state: "MERGED" } : e
                ),
              };
            }
          } else if (typeof mut.draft === "boolean") {
            if (affectsSelf && this.pr) {
              this.pr.isDraft = mut.draft;
              if (!mut.draft && this.pr.mergeStateStatus === "DRAFT") this.pr.mergeStateStatus = "UNKNOWN";
            }
            if (affectsSelf && !mut.draft && this.prMeta?.mergeStateStatus === "DRAFT") {
              this.prMeta.mergeStateStatus = "UNKNOWN";
            }
            if (affectsStack && this.prStack?.entries?.length) {
              this.prStack = {
                ...this.prStack,
                entries: this.prStack.entries.map((e) =>
                  nums.has(Number(e.number)) ? { ...e, isDraft: mut.draft } : e
                ),
              };
            }
          }
          const expectMergedNums = mut.state === "MERGED" ? [...nums] : null;
          const expectDraft = affectsSelf && typeof mut.draft === "boolean" ? mut.draft : null;
          cx.timer.after(0, (cx2) => this.load(cx2, {
            force: true,
            ...(expectMergedNums ? { expectMergedNums } : {}),
            ...(expectDraft !== null ? { expectDraft } : {}),
          }));
        }
      }
    }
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
          .on_click(() => this.openConflictAgentMenu())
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
            .child(headerBtn("ghv-reload", this.loading && this.issue ? "↻ …" : "↻", (cx2) => this.load(cx2, { force: true })))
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
