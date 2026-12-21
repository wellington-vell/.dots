// Full-tab GitHub Issue & PR viewer styled after GitHub Primer (Dark & Light Default).
// Features: sticky GitHub PR/issue header, full GFM rendering (inline code pills, bordered zebra
// tables, collapsible <details>/<summary>, bat 24-bit highlighted code blocks with Copy button,
// smart PR/issue/comment links with Octicons, task lists, GitHub alerts, reactions, user avatars),
// authenticated private-repo images (with side-by-side lightbox), inline animated-WebP video
// playback via ffmpeg, CI checks, review threads, and PR diff inspection.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, exec, run, knownAgents, theme, settings, props, checking, openOverlay, closeOverlay, nextCommand, shared, setShared } from "herdr";
import { parseRichBody, fetchMedia, fetchAvatar, prepareVideoClip } from "./media.js";
import { renderMarkdownBlocks, renderInlineText, prewarmBlocks, estimateBlocksHeight } from "./markdown.js";
import { highlightCode, highlightKey, getCachedHighlight } from "./highlight.js";
import { renderMermaidDiagram, mermaidKey } from "./diagrams.js";
import { ghTheme } from "./theme.js";
import Lightbox from "./lightbox.js";

const ghTabs = globalThis[Symbol.for("herdr.ghTabs.v1")] ??= new Map();
const ghCompare = globalThis[Symbol.for("herdr.ghComparePick.v1")] ??= { pick: null };
const ghExpandedComments = globalThis[Symbol.for("herdr.ghExpandedComments.v1")] ??= new Map();

const ICON = {
  prOpen: "mods/cc-gh-view/icons/git-pull-request.svg",
  prMerged: "mods/cc-gh-view/icons/git-merge.svg",
  prClosed: "mods/cc-gh-view/icons/git-pull-request-closed.svg",
  prDraft: "mods/cc-gh-view/icons/git-pull-request-draft.svg",
  issueOpen: "mods/cc-gh-view/icons/issue-opened.svg",
  issueClosed: "mods/cc-gh-view/icons/issue-closed.svg",
  copy: "mods/cc-gh-view/icons/copy.svg",
  check: "mods/cc-gh-view/icons/check.svg",
  smiley: "mods/cc-gh-view/icons/smiley.svg",
  discussion: "mods/cc-gh-view/icons/comment-discussion.svg",
  file: "mods/cc-gh-view/icons/file.svg",
  fileDiff: "mods/cc-gh-view/icons/file-diff.svg",
  external: "mods/cc-gh-view/icons/link-external.svg",
  commit: "mods/cc-gh-view/icons/git-commit.svg",
  repoPush: "mods/cc-gh-view/icons/repo-push.svg",
  alert: "mods/cc-gh-view/icons/alert.svg",
  x: "mods/cc-gh-view/icons/x.svg",
  chevronDown: "mods/cc-gh-view/icons/chevron-down.svg",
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

function cleanImageLabel(alt, headerLabel, url) {
  const a = String(alt || "").trim();
  const h = String(headerLabel || "").trim();
  const genericAlt = !a || /^(image|screenshot|img|capture|foto|photo|screen\s*shot.*)$/i.test(a);
  if (h && genericAlt) return h;
  if (h && a && h.toLowerCase() !== a.toLowerCase()) return `${h} — ${a}`;
  if (a) return a;
  if (h) return h;
  const raw = String(url || "").split("?")[0].split("/").pop() || "";
  if (!raw || raw.length > 44) return "";
  try { return decodeURIComponent(raw); } catch { return raw; }
}

function ghTabKey(spaceId, p) {
  if (!p?.repoName || !p?.number) return null;
  return `${spaceId}:${p.repoName}:${p.kind || "issue"}:${p.number}`;
}

function ago(isoOrMs) {
  const ms = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs || "");
  if (!ms) return "";
  const m = Math.floor((Date.now() - ms) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  if (m < 1440) return `${Math.floor(m / 60)}h ago`;
  return `${Math.floor(m / 1440)}d ago`;
}

function fmtDur(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60), r = s % 60;
  return `${m}:${String(r).padStart(2, "0")}`;
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString("en-US");
}

function formatRoleBadge(association, isAuthor) {
  if (isAuthor) return "Author";
  const a = String(association || "").toUpperCase();
  if (!a || a === "NONE") return "";
  return a.charAt(0) + a.slice(1).toLowerCase().replace(/_/g, " ");
}

const openUrl = (url) => url && exec("xdg-open", [url]);

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatCommitDate(isoOrMs) {
  const ms = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs || "");
  if (!ms) return "Unknown date";
  const d = new Date(ms);
  return `${MONTHS_SHORT[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}

const PR_DETAILS_QUERY = `query($owner:String!, $name:String!, $num:Int!) {
  repository(owner:$owner, name:$name) {
    mergeCommitAllowed
    squashMergeAllowed
    rebaseMergeAllowed
    deleteBranchOnMerge
    viewerPermission
    pullRequest(number:$num) {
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
    }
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

export default class GhView extends View {
  init(initialProps, cx) {
    this.p = initialProps ?? props() ?? {};
    if (this.p?.role === "lightbox") {
      this.lightbox = new Lightbox();
      this.lightbox.init(this.p, cx);
      return;
    }
    if (this.p?.role === "conflict-agent-menu") {
      this.lightbox = null;
      this.handle = cx.focus_handle();
      this.handle.focus();
      return;
    }
    this.lightbox = null;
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
    this.repoMergeMeta = null;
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
    this.knownAgentsList = (shared("new-menu.agents")?.[initMachine ?? ""] ?? []).filter((a) => a?.installed && a?.run?.length);
    this.conflictFiles = null;
    this.conflictFilesLoading = false;
    this.showAllConflictFiles = false;
    this.bodyParsed = { blocks: [], mediaList: [], htmlLinks: new Map() };
    this.timeline = [];
    this.media = new Map();       // url -> { status: "loading"|"ready"|"error", data?, error? }
    this.avatars = new Map();     // avatar_url -> relPath
    this.playing = new Set();     // url -> currently playing inline animated WebP
    this.ended = new Set();       // url -> finished playing once (frozen on final frame)
    this.looping = new Set();     // url -> user explicitly opted into looping
    this.playStarted = new Map(); // url -> ms timestamp when current inline playback started
    this.converting = new Set();  // url -> currently running ffmpeg clip conversion
    this._imgDownAlt = false;
    this.showChecks = false;
    this.diffLoading = false;
    this.diffMap = null;
    this.openFiles = new Set();
    this.collapsedThreads = new Set();
    this.openDetails = new Map(); // detKey -> boolean (overrides default open attr)
    this.expandedCode = new Set();
    this.wrappedCode = new Set();
    this.mermaidSourceMode = new Set();
    this.copiedKey = null;
    this.taskError = null;
    this._hiRequested = new Set();
    this._mmdRequested = new Set();
    this.registerTab();
    if (checking()) return;
    cx.timer.every(120, (cx) => {
      if (this.playing.size === 0) return;
      const now = Date.now();
      for (const url of [...this.playing]) {
        const m = this.media.get(url)?.data;
        const clipDur = Math.min(m?.duration || 0, 60);
        const started = this.playStarted.get(url) ?? 0;
        if (clipDur > 0 && started > 0 && (now - started) / 1000 >= clipDur) {
          if (this.looping.has(url)) {
            this.restartVideo(url, m, cx);
          } else {
            this.playing.delete(url);
            this.playStarted.delete(url);
            this.ended.add(url);
          }
        }
      }
      cx.notify();
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "focus") this.handle.focus();
      }
    });
    cx.spawn(async (cx) => {
      const machine = spaces().find((s) => s.active)?.machine ?? null;
      const list = await knownAgents({ on: machine }).catch(() => null);
      if (Array.isArray(list)) {
        this.knownAgentsList = list.filter((a) => a?.installed && a?.run?.length);
        cx.notify();
      }
    });
    this.load(cx);
  }

  close() {
    this.convScroll?.release();
    this.commitsScroll?.release();
    this.filesScroll?.release();
  }

  registerTab() {
    const space = spaces().find((s) => s.active);
    const activeTab = space?.tabs?.find((t) => t.active);
    const k = ghTabKey(space?.id ?? "", this.p);
    if (k && activeTab && panes().some((pn) => pn.tab === activeTab.id && pn.mod === "cc-gh-view")) {
      ghTabs.set(k, activeTab.id);
    }
  }

  copyWithFeedback(key, text, cx) {
    if (!text) return;
    cx.write_to_clipboard(String(text));
    this.copiedKey = key;
    cx.notify();
    cx.timer.after(1500, (cx) => {
      if (this.copiedKey === key) {
        this.copiedKey = null;
        cx.notify();
      }
    });
  }

  requestHighlight(code, lang, batTheme, cx) {
    const key = highlightKey(code, lang, batTheme);
    if (this._hiRequested.has(key)) return;
    this._hiRequested.add(key);
    const seq = this.seq;
    cx.spawn(async (cx) => {
      const res = await highlightCode(code, lang, batTheme);
      if (res && this.seq === seq) cx.notify();
    });
  }

  requestMermaid(code, isLight, cx) {
    const key = mermaidKey(code, isLight);
    if (this._mmdRequested.has(key)) return;
    this._mmdRequested.add(key);
    const seq = this.seq;
    cx.spawn(async (cx) => {
      const res = await renderMermaidDiagram(code, isLight);
      if (res && this.seq === seq) cx.notify();
    });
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

  toggleDetails(detKey, defaultOpen, cx, innerBlocks = null) {
    const cur = this.openDetails.has(detKey) ? this.openDetails.get(detKey) : Boolean(defaultOpen);
    const next = !cur;
    this.openDetails.set(detKey, next);
    if (next && innerBlocks?.length) {
      const ghPalette = ghTheme(theme());
      const walk = (bs) => {
        for (const b of bs ?? []) {
          if (b.type === "code" && b.lang) this.requestHighlight(b.code, b.lang, ghPalette.batTheme, cx);
          else if (b.type === "mermaid") this.requestMermaid(b.code, ghPalette.isLight, cx);
          else if (b.type === "blockquote") walk(b.blocks);
          else if (b.type === "list") for (const it of b.items ?? []) walk(it.children);
        }
      };
      walk(innerBlocks);
    }
    cx.notify();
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
            : Promise.resolve(null),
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
        let commits = [];
        let commitsTotalCount = 0;

        if (detailsRes?.code === 0) {
          try {
            const repoNode = JSON.parse(detailsRes.stdout || "{}")?.data?.repository;
            const prNode = repoNode?.pullRequest;
            if (repoNode) {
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
            }
          } catch {}
        }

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

        const issueAuthor = issue.user?.login ?? "";
        const avatarUrls = new Set();
        if (issue.user?.avatar_url) avatarUrls.add(issue.user.avatar_url);
        if (prMeta?.mergedBy?.avatarUrl) avatarUrls.add(prMeta.mergedBy.avatarUrl);
        for (const cm of commits) {
          for (const a of cm.authors ?? []) {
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
        this.repoMergeMeta = repoMergeMeta;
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
          if (item.kind === "commit_group") continue;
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

        // Fetch GitHub avatars in background (cached locally).
        const avList = [...avatarUrls].filter((u) => !this.avatars.has(u));
        if (avList.length) {
          cx.spawn(async (cx) => {
            await Promise.all(avList.map(async (u) => {
              const rel = await fetchAvatar(u).catch(() => null);
              if (rel && this.seq === seq) {
                this.avatars.set(u, rel);
                cx.notify();
              }
            }));
          });
        }

        // Download & prepare media with concurrency limit of 4 so images/posters pop in progressively.
        const queue = [...allMedia.values()];
        for (const item of queue) {
          if (!this.media.has(item.url)) this.media.set(item.url, { status: "loading" });
        }
        if (queue.length) cx.notify();

        const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
          while (queue.length && this.seq === seq) {
            const item = queue.shift();
            try {
              const data = await fetchMedia(item, token);
              if (this.seq !== seq) return;
              this.media.set(item.url, { status: "ready", data });
              cx.notify();
              if (data.kind === "video" && data.duration > 0 && data.duration <= 60 && !data.clipRel) {
                this.startVideoClip(item.url, data, seq, cx, false);
              }
            } catch (e) {
              if (this.seq !== seq) return;
              this.media.set(item.url, { status: "error", error: String(e?.message ?? e).slice(0, 140) });
              cx.notify();
            }
          }
        });
        await Promise.all(workers);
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
      setShared("cc.github.mutated", {
        at: now,
        repoName,
        repo: this.p?.repo || null,
        number: Number(this.p.number),
        kind: "pr",
        state: "MERGED",
      });
      setShared("cc.github.request", now);
      this.load(cx);
    });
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
      setShared("cc.github.mutated", {
        at: now,
        repoName: this.p.repoName,
        repo: this.p?.repo || null,
        number: Number(this.p.number),
        kind: "pr",
        draft: false,
      });
      setShared("cc.github.request", now);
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
      setShared("cc.github.request", Date.now());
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
    const pref = shared("cc.ghView.conflictAgent") || this.conflictAgentKey;
    return list.find((a) => a.key === pref)
      ?? list.find((a) => a.key === "claude")
      ?? list[0];
  }

  resolveRepoFolder(space) {
    if (this.p?.repo) return this.p.repo;
    const gh = shared("cc.github");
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
    setShared("cc.ghView.conflictAgent", chosen.key);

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
      mod: "cc-gh-view",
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
              setShared("cc.ghView.conflictAgent", a.key);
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

  startVideoClip(url, data, seq, cx, autoPlay = true) {
    if (data.clipRel) {
      if (autoPlay) {
        this.ended.delete(url);
        this.playing.add(url);
        this.playStarted.set(url, Date.now());
      }
      cx.notify();
      return;
    }
    if (this.converting.has(url)) {
      if (autoPlay) this._playAfterConvert = (this._playAfterConvert ?? new Set()).add(url);
      return;
    }
    if (autoPlay) (this._playAfterConvert ??= new Set()).add(url);
    this.converting.add(url);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const updated = await prepareVideoClip(data);
        if (this.seq !== seq) return;
        this.media.set(url, { status: "ready", data: updated });
        if (this._playAfterConvert?.has(url)) {
          this._playAfterConvert.delete(url);
          this.ended.delete(url);
          this.playing.add(url);
          this.playStarted.set(url, Date.now());
        }
      } catch (e) {
        if (this.seq !== seq) return;
        this._playAfterConvert?.delete(url);
        const cur = this.media.get(url);
        if (cur?.data) this.media.set(url, { status: "ready", data: { ...cur.data, clipError: String(e?.message ?? e).slice(0, 120) } });
      } finally {
        this.converting.delete(url);
        cx.notify();
      }
    });
  }

  toggleVideo(url, data, cx) {
    if (this.playing.has(url)) {
      this.playing.delete(url);
      this.playStarted.delete(url);
      cx.notify();
      return;
    }
    this.ended.delete(url);
    this.startVideoClip(url, data, this.seq, cx, true);
  }

  restartVideo(url, data, cx) {
    this.ended.delete(url);
    if (!data?.clipRel) {
      this.startVideoClip(url, data, this.seq, cx, true);
      return;
    }
    this.playing.delete(url);
    this.playStarted.delete(url);
    cx.notify();
    cx.timer.after(40, (cx) => {
      this.ended.delete(url);
      this.playing.add(url);
      this.playStarted.set(url, Date.now());
      cx.notify();
    });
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

  makeImageEntry(item, m, headerLabel = "") {
    if (m.kind === "video") {
      return {
        kind: "video",
        url: item.url,
        relPath: m.posterRel || m.clipRel,
        posterRel: m.posterRel || null,
        endRel: m.endRel || m.posterRel || null,
        clipRel: m.clipRel || null,
        absPath: m.absPath,
        width: m.width,
        height: m.height,
        duration: m.duration || 0,
        hasAudio: Boolean(m.hasAudio),
        alt: item.alt || "",
        label: cleanImageLabel(item.alt, headerLabel, item.url),
      };
    }
    return {
      kind: "image",
      url: item.url,
      relPath: m.relPath,
      absPath: m.absPath,
      width: m.width,
      height: m.height,
      alt: item.alt || "",
      label: cleanImageLabel(item.alt, headerLabel, item.url),
    };
  }

  collectReadyImages() {
    const out = [];
    const seen = new Set();
    const visitBlocks = (blocks) => {
      for (const b of blocks ?? []) {
        if (b.type === "media") {
          for (const item of b.items ?? []) {
            if (seen.has(item.url)) continue;
            const e = this.media.get(item.url);
            if (e?.status === "ready" && (e.data?.kind === "image" || (e.data?.kind === "video" && (e.data.clipRel || e.data.posterRel)))) {
              seen.add(item.url);
              out.push(this.makeImageEntry(item, e.data, ""));
            }
          }
        } else if (b.type === "media_grid") {
          for (const row of b.rows ?? []) {
            row.forEach((cell, ci) => {
              const hdr = b.headers?.[ci] ?? "";
              for (const item of cell.media ?? []) {
                if (seen.has(item.url)) continue;
                const e = this.media.get(item.url);
                if (e?.status === "ready" && (e.data?.kind === "image" || (e.data?.kind === "video" && (e.data.clipRel || e.data.posterRel)))) {
                  seen.add(item.url);
                  out.push(this.makeImageEntry(item, e.data, hdr));
                }
              }
            });
          }
        } else if (b.type === "details" || b.type === "blockquote") {
          visitBlocks(b.blocks);
        } else if (b.type === "list") {
          for (const li of b.items ?? []) visitBlocks(li.children);
        }
      }
    };
    visitBlocks(this.bodyParsed?.blocks);
    for (const t of this.timeline) {
      if (t.parsed) visitBlocks(t.parsed.blocks);
      if (t.kind === "review") {
        for (const th of t.threads ?? []) {
          for (const c of th.comments ?? []) visitBlocks(c.parsed?.blocks);
        }
      } else if (t.kind === "thread") {
        for (const c of t.comments ?? []) visitBlocks(c.parsed?.blocks);
      }
    }
    return out;
  }

  openLightbox(items) {
    const chosen = (items ?? []).filter((x) => x?.relPath).slice(0, 2);
    if (!chosen.length) return;
    const gallery = this.collectReadyImages();
    const seen = new Set(gallery.map((g) => g.url || g.relPath));
    for (const c of chosen) {
      const k = c.url || c.relPath;
      if (!seen.has(k)) {
        seen.add(k);
        gallery.unshift(c);
      }
    }
    const contextTitle = this.p?.repoName && this.p?.number ? `${this.p.repoName} #${this.p.number}` : "";
    openOverlay({
      mod: "cc-gh-view",
      kind: "dialog",
      frame: "none",
      width: 1,
      height: 1,
      props: { role: "lightbox", items: chosen, gallery, contextTitle },
    });
  }

  handleImageClick(entry, alt, cx) {
    const picked = ghCompare.pick;
    if (alt) {
      if (!picked) {
        ghCompare.pick = entry;
        this.handle.focus();
        cx.notify();
        return;
      }
      if (picked.url === entry.url) {
        ghCompare.pick = null;
        cx.notify();
        return;
      }
      ghCompare.pick = null;
      cx.notify();
      this.openLightbox([picked, entry]);
      return;
    }
    if (picked && picked.url !== entry.url) {
      ghCompare.pick = null;
      cx.notify();
      this.openLightbox([picked, entry]);
      return;
    }
    if (picked) {
      ghCompare.pick = null;
      cx.notify();
    }
    this.openLightbox([entry]);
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

  renderMediaItem(rawItem, maxWidth, idPrefix, gh, cx, headerLabel = "") {
    if (!rawItem) return null;
    if (rawItem.themeOnly === "dark" && gh.isLight) return null;
    if (rawItem.themeOnly === "light" && !gh.isLight) return null;
    const item = gh.isLight ? (rawItem.light || rawItem) : (rawItem.dark || rawItem);
    const entry = this.media.get(item.url);
    const wCap = Math.max(160, Math.floor(maxWidth));

    if (!entry || entry.status === "loading") {
      return h_flex().id(`${idPrefix}-load`).w(Math.min(wCap, 420)).h(44).px(12).gap(8).items_center().rounded(6)
        .bg(gh.surface).border_1().border_color(gh.border).text_size(12).text_color(gh.fgMuted)
        .child(`Loading ${item.hint === "video" ? "video" : "media"}${item.alt ? `: ${item.alt}` : "…"}`);
    }

    if (entry.status === "error") {
      return h_flex().id(`${idPrefix}-err`).w_full().px(12).py(8).gap(8).items_center().rounded(6)
        .bg(gh.surface).border_1().border_color(gh.border).text_size(12)
        .child(div().flex_1().min_w(0).truncate().text_color(gh.fgMuted).child(`${item.alt || "Media"} (${entry.error})`))
        .child(div().id(`${idPrefix}-ext`).flex_none().px(8).py(3).rounded(6).bg(gh.raised).border_1().border_color(gh.border)
          .text_color(gh.fg).cursor_pointer().hover((s) => s.bg(gh.hover))
          .on_click(() => openUrl(item.url)).child("Open in browser"));
    }

    const m = entry.data;

    if (m.kind === "image") {
      let drawW = Math.min(wCap, m.width);
      let drawH = Math.max(24, Math.round(drawW * (m.height / m.width)));
      const maxH = 540;
      if (drawH > maxH) {
        drawH = maxH;
        drawW = Math.max(48, Math.round(drawH * (m.width / m.height)));
      }
      const imgEntry = this.makeImageEntry(item, m, headerLabel);
      const picked = ghCompare.pick;
      const isPicked = Boolean(picked && picked.url === item.url);
      const hasOtherPick = Boolean(picked && picked.url !== item.url);
      const tip = isPicked
        ? "Selected (1/2) — Alt+Click to cancel · Click to open full screen"
        : hasOtherPick
          ? "Click to open side-by-side full screen with #1"
          : "Click: full screen · Alt+Click: select for side-by-side full screen";

      return v_flex().id(`${idPrefix}-imgbox`).flex_none().gap(4).items_start()
        .child(div().id(`${idPrefix}-img`).flex_none().relative().rounded(6).overflow_hidden().bg(gh.surface).cursor_pointer()
          .when(isPicked, (el) => el.border_2().border_color(gh.accent))
          .when(!isPicked, (el) => el.border_1().border_color(gh.border).hover((s) => s.border_color(gh.accent)))
          .tooltip(tip)
          .on_mouse_down("left", (ev) => { this._imgDownAlt = Boolean(ev?.modifiers?.alt); })
          .on_click((ev, cx) => {
            const alt = Boolean(ev?.modifiers?.alt || this._imgDownAlt);
            this._imgDownAlt = false;
            this.handleImageClick(imgEntry, alt, cx);
          })
          .child(image(m.relPath).w(drawW).h(drawH).flex_none())
          .when(isPicked, (el) => el.child(
            div().absolute().top(8).left(8).px(8).py(3).rounded(6).bg(gh.accent)
              .text_size(11).font_semibold().text_color(gh.accentFg)
              .child("1 · Compare")
          )))
        .child(h_flex().gap(10).items_center().text_size(11).text_color(gh.fgMuted)
          .when(Boolean(item.alt), (el) => el.child(div().truncate().child(item.alt)))
          .child(div().child(`${m.width}×${m.height}`))
          .child(div().id(`${idPrefix}-cmp`).cursor_pointer()
            .text_color(isPicked ? gh.link : gh.fgMuted)
            .hover((s) => s.text_color(gh.fgStrong))
            .on_click((_e, cx) => this.handleImageClick(imgEntry, true, cx))
            .child(isPicked ? "Cancel compare" : hasOtherPick ? "Compare with #1" : "Compare (Alt+Click)"))
          .child(div().id(`${idPrefix}-open`).cursor_pointer().hover((s) => s.text_color(gh.fgStrong))
            .on_click(() => exec("xdg-open", [m.absPath])).child("External")));
    }

    // Video player card
    const playing = this.playing.has(item.url) && Boolean(m.clipRel);
    const ended = !playing && this.ended.has(item.url);
    const isLoop = this.looping.has(item.url);
    const converting = this.converting.has(item.url);
    const wantPlay = Boolean(this._playAfterConvert?.has(item.url));
    let drawW = Math.min(wCap, Math.min(820, m.width));
    let drawH = Math.max(80, Math.round(drawW * (m.height / m.width)));
    if (drawH > 500) {
      drawH = 500;
      drawW = Math.max(120, Math.round(drawH * (m.width / m.height)));
    }
    const visualRel = playing ? m.clipRel : ended ? (m.endRel || m.posterRel) : m.posterRel;
    const vidLabel = cleanImageLabel(item.alt, headerLabel, item.url) || "Video";
    const clipDur = Math.min(m.duration || 0, 60);
    const startedAt = this.playStarted.get(item.url) ?? 0;
    const elapsedSec = playing && clipDur > 0 && startedAt > 0
      ? Math.min(clipDur, (Date.now() - startedAt) / 1000)
      : ended ? clipDur : 0;
    const progressW = clipDur > 0
      ? Math.max(0, Math.min(drawW, Math.round((elapsedSec / clipDur) * drawW)))
      : 0;

    const vidLightboxEntry = (m.clipRel || m.posterRel)
      ? this.makeImageEntry(item, m, headerLabel)
      : null;
    const picked = ghCompare.pick;
    const isPicked = Boolean(picked && picked.url === item.url);
    const hasOtherPick = Boolean(picked && picked.url !== item.url);

    const btn = (id, label, primary, onClick) => div().id(id).flex_none().px(8).py(3).rounded(6).text_size(11).font_medium().border_1().cursor_pointer()
      .border_color(primary ? gh.openBg : gh.border).bg(primary ? gh.openBg : gh.raised).text_color(primary ? "#ffffff" : gh.fg)
      .hover((s) => s.opacity(0.88)).on_click((_e, cx) => onClick(cx)).child(label);

    return v_flex().id(`${idPrefix}-vidbox`).flex_none().w(drawW + 2).rounded(6).overflow_hidden()
      .when(isPicked, (el) => el.border_2().border_color(gh.accent))
      .when(!isPicked, (el) => el.border_1().border_color(gh.border))
      .bg(gh.surface)
      .child(h_flex().px(10).py(6).gap(8).items_center().border_b(1).border_color(gh.border).bg(gh.surface)
        .child(div().flex_none().px(5).py(1).rounded(4).bg(gh.branchBg).text_size(9.5).font_semibold().text_color(gh.branchFg).child("VIDEO"))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).font_medium().text_color(gh.fgStrong).child(vidLabel))
        .when(m.width > 0 && m.height > 0, (el) => el.child(div().flex_none().text_size(10.5).text_color(gh.fgMuted).child(`${m.width}×${m.height}`)))
        .when(converting && !wantPlay, (el) => el.child(div().flex_none().text_size(10).text_color(gh.fgMuted).child("buffering…"))))
      .child(div().id(`${idPrefix}-stage`).flex_none().relative().w(drawW).h(drawH).bg("#010409").cursor_pointer()
        .tooltip(playing ? "Click to stop" : ended ? "Click to replay" : "Click to play inline")
        .on_click((_e, cx) => this.toggleVideo(item.url, m, cx))
        .when(Boolean(visualRel), (el) => el.child(image(visualRel).w(drawW).h(drawH).flex_none()))
        .when(!visualRel, (el) => el.flex().items_center().justify_center().text_size(12).text_color(gh.fgMuted).child("Video ready — click Play or Open in VLC"))
        .when(!playing, (el) => el.child(
          div().absolute().inset_0().flex().items_center().justify_center().bg("#00000044")
            .child(div().px(14).py(7).rounded(20).bg("#000000cc").border_1().border_color("#ffffff33")
              .text_size(12.5).font_semibold().text_color("#ffffff")
              .child(converting && wantPlay ? "Preparing playback…" : ended ? "↺  Replay" : "▶  Play"))
        ))
        .when(isPicked, (el) => el.child(
          div().absolute().top(8).left(8).px(8).py(3).rounded(6).bg(gh.accent)
            .text_size(11).font_semibold().text_color(gh.accentFg)
            .child("1 · Compare")
        )))
      .child(div().flex_none().w(drawW).h(4).bg(gh.canvas)
        .when(progressW > 0, (el) => el.child(div().w(progressW).h(4).bg(gh.accent))))
      .child(h_flex().px(10).py(7).gap(6).items_center().border_t(1).border_color(gh.border).bg(gh.surface)
        .child(btn(`${idPrefix}-play`, converting && wantPlay ? "Preparing…" : playing ? "⏹ Stop" : ended ? "↺ Replay" : "▶ Play", !playing, (cx) => this.toggleVideo(item.url, m, cx)))
        .when(playing, (el) => el.child(btn(`${idPrefix}-rst`, "↺", false, (cx) => this.restartVideo(item.url, m, cx))))
        .child(btn(`${idPrefix}-loop`, isLoop ? "Loop: ON" : "Loop", isLoop, (cx) => {
          if (this.looping.has(item.url)) this.looping.delete(item.url);
          else this.looping.add(item.url);
          cx.notify();
        }))
        .when(m.duration > 0, (el) => el.child(div().flex_none().text_size(11).text_color(gh.fgMuted).child(
          playing || ended
            ? `${fmtDur(elapsedSec)} / ${fmtDur(clipDur)}${m.duration > 60 ? ` (${fmtDur(m.duration)} total)` : ""}`
            : `0:00 / ${fmtDur(clipDur)}${m.duration > 60 ? ` (${fmtDur(m.duration)} total)` : ""}`
        )))
        .when(m.hasAudio, (el) => el.child(div().flex_none().px(5).py(1).rounded(4).bg(gh.raised).text_size(10).text_color(gh.fgMuted).child("audio in VLC")))
        .child(div().flex_1())
        .when(Boolean(vidLightboxEntry), (el) => el
          .child(btn(`${idPrefix}-cmp`, isPicked ? "Cancel" : hasOtherPick ? "Compare #1" : "Compare", false, (cx) => this.handleImageClick(vidLightboxEntry, true, cx)))
          .child(btn(`${idPrefix}-fs`, "⤢", false, () => this.openLightbox([vidLightboxEntry]))))
        .child(btn(`${idPrefix}-vlc`, "VLC", false, () => exec("vlc", [m.absPath])))
        .child(btn(`${idPrefix}-web`, "Browser", false, () => openUrl(item.url))))
      .when(Boolean(m.clipError), (el) => el.child(div().px(10).pb(6).text_size(11).text_color(gh.delFg).child(m.clipError)));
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

  renderBlocks(parsed, contentW, scopeId, gh, cx, taskTarget = null, blockLimit = null) {
    const allBlocks = parsed?.blocks ?? [];
    if (!allBlocks.length) return [div().text_size(13.5).italic().text_color(gh.fgMuted).child("No description provided.")];
    const blocks = blockLimit != null ? allBlocks.slice(0, blockLimit) : allBlocks;
    const mono = settings().font_family ?? "JetBrains Mono";
    const ctx = this.makeLinkCtx(parsed);

    return renderMarkdownBlocks(blocks, {
      gh,
      mono,
      contentW,
      scopeId,
      ctx,
      openUrl,
      openDetails: this.openDetails,
      toggleDetails: (detKey, defOpen, cx2, innerBlocks) => this.toggleDetails(detKey, defOpen, cx2, innerBlocks),
      expandedCode: this.expandedCode,
      toggleExpandCode: (codeId, cx2) => {
        if (this.expandedCode.has(codeId)) this.expandedCode.delete(codeId);
        else this.expandedCode.add(codeId);
        cx2.notify();
      },
      wrappedCode: this.wrappedCode,
      toggleWrapCode: (codeId, cx2) => {
        if (this.wrappedCode.has(codeId)) this.wrappedCode.delete(codeId);
        else this.wrappedCode.add(codeId);
        cx2.notify();
      },
      mermaidSourceMode: this.mermaidSourceMode,
      toggleMermaidMode: (mmdId, cx2) => {
        if (this.mermaidSourceMode.has(mmdId)) this.mermaidSourceMode.delete(mmdId);
        else this.mermaidSourceMode.add(mmdId);
        cx2.notify();
      },
      onOpenMermaidLightbox: (mmd) => {
        if (!mmd?.relPath) return;
        this.openLightbox([{
          kind: "image",
          url: mmd.relPath,
          relPath: mmd.relPath,
          absPath: mmd.absPath,
          width: mmd.width || 720,
          height: mmd.height || 360,
          alt: "Mermaid diagram",
          label: "Mermaid diagram",
        }]);
      },
      copiedKey: this.copiedKey,
      onCopyCode: (key, code, cx2) => this.copyWithFeedback(key, code, cx2),
      onToggleTask: taskTarget
        ? (markerOffset, nextChecked, cx2) => this.toggleTaskCheckbox(taskTarget, markerOffset, nextChecked, cx2)
        : null,
      requestHighlight: null,
      renderMediaBlock: (b, idx, id) => {
        const rendered = b.items.map((item, j) => this.renderMediaItem(item, contentW, `${id}-m${j}`, gh, cx)).filter(Boolean);
        return rendered.length ? v_flex().id(id).flex_none().w_full().gap(10).children(rendered) : div();
      },
      renderMediaGridBlock: (b, idx, id) => {
        const cols = Math.max(b.headers.length, ...b.rows.map((r) => r.length), 1);
        const cellW = Math.max(160, Math.floor((contentW - 24 - (cols - 1) * 12) / cols));
        const hasHeaders = b.headers.some((h) => String(h || "").trim().length > 0);
        return v_flex().id(id).flex_none().w_full().rounded(6).border_1().border_color(gh.border).overflow_hidden().bg(gh.canvas)
          .when(hasHeaders, (el) => el.child(
            h_flex().w_full().px(12).py(7).gap(12).border_b(1).border_color(gh.border).bg(gh.surface)
              .children(b.headers.map((h, ci) => div().id(`${id}-gh-${ci}`).flex_1().min_w(0).text_size(12.5).font_semibold().text_color(gh.fgStrong).child(h)))
          ))
          .children(b.rows.map((row, ri) =>
            h_flex().id(`${id}-gr-${ri}`).w_full().p(10).gap(12).items_start()
              .when(ri > 0, (el) => el.border_t(1).border_color(gh.border))
              .children(row.map((cell, ci) => {
                const mediaEls = cell.media
                  .map((item, mi) => this.renderMediaItem(item, cellW, `${id}-gc-${ri}-${ci}-${mi}`, gh, cx, b.headers?.[ci] ?? ""))
                  .filter(Boolean);
                return v_flex().id(`${id}-gc-${ri}-${ci}`).flex_1().min_w(0).gap(6)
                  .children(mediaEls)
                  .when(Boolean(cell.text), (el) => el.child(
                    renderInlineText(cell.text, { gh, mono, fontSize: 12.5, lineH: 1.45, baseColor: gh.fgMuted, ctx, openUrl, idBase: `${id}-gt-${ri}-${ci}` })
                  ));
              }))
          ));
      },
    });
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
      .child(v_flex().flex_none().px(16).py(16).gap(12)
        .child(
          v_flex().w_full().gap(12)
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
                v_flex().flex_none().gap(10).children(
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
    const isReadyClean = state === "OPEN" && !isDraft && mergeable === "MERGEABLE" && !hasConflicts && !isBlocked && failedChecks.length === 0 && reviewDecision !== "CHANGES_REQUESTED";

    const allowedMethods = this.getAllowedMergeMethods();
    const activeMethod = allowedMethods.find((m) => m.id === this.mergeMethod) ?? allowedMethods[0];
    const canMerge = state === "OPEN" && !isDraft && !hasConflicts && !isUnknown && !this.merging && hasWriteAccess && (!isBlocked || this.mergeAdminBypass);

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
      } else if (isUnknown) {
        rows.push(
          h_flex().id("ghv-mb-checking").w_full().px(16).py(12).gap(12).items_center()
            .child(div().flex_none().size(28).rounded(14).bg(gh.warnBg).border_1().border_color(`${gh.warnFg}66`)
              .flex().items_center().justify_center()
              .child(div().size(10).rounded(5).bg(gh.warnFg)))
            .child(v_flex().flex_1().min_w(0).gap(2)
              .child(div().text_size(13.5).font_semibold().text_color(gh.fgStrong).child("Checking for ability to merge automatically…"))
              .child(div().text_size(12.5).text_color(gh.fgMuted).child("Hang in there while we check the branch's status.")))
        );
      } else {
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

    // 5. Merge action footer (for OPEN PRs)
    if (state === "OPEN") {
      const disabledReason = isDraft ? "Mark as ready for review to merge."
        : hasConflicts ? "Resolve conflicts to enable merging."
        : isUnknown ? "Waiting for mergeability check…"
        : !hasWriteAccess ? "Only those with write access can merge pull requests."
        : isBlocked && !this.mergeAdminBypass ? "Merging is blocked by repository rules."
        : "You can also merge this with the command line.";

      const canDeleteRemote = Boolean(headRef && !this.repoMergeMeta?.deleteBranchOnMerge && !this.prMeta?.isCrossRepository);

      rows.push(
        v_flex().id("ghv-mb-actions").w_full().px(16).py(14).gap(10).bg(gh.surface)
          // Admin bypass option when branch protections block normal merge
          .when(isBlocked && isAdmin && !isDraft && !hasConflicts, (el) => el.child(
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
                  .child(div().id("ghv-merge-btn").px(14).h(32).flex().items_center().justify_center()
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
                    .child(activeMethod.label))
                  .when(allowedMethods.length > 1, (sp) => sp.child(
                    div().id("ghv-merge-dd").w(28).h(32).flex().items_center().justify_center()
                      .border_l(1).border_color(canMerge ? "#ffffff33" : gh.border)
                      .bg(canMerge ? gh.openBg : gh.raised)
                      .when(canMerge, (b) => b.cursor_pointer().hover((s) => s.opacity(0.9))
                        .on_click((_e, cx2) => { this.showMergeMenu = !this.showMergeMenu; cx2.notify(); }))
                      .child(svg(ICON.chevronDown).size(14).text_color(canMerge ? "#ffffff" : gh.fgSubtle))
                  )))
                .child(div().flex_1().min_w(0).text_size(12.5).text_color(gh.fgMuted).child(disabledReason)))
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
                  .child(div().child(`${activeMethod.confirmLabel} #${this.p?.number ?? ""}`))
                  .child(div().text_color(gh.fgMuted).font_normal().child("into"))
                  .child(div().px(6).py(1).rounded(5).bg(gh.branchBg).font_family(mono).text_size(11.5).text_color(gh.branchFg).child(baseRef)))
                .child(div().text_size(12).text_color(gh.fgMuted).child(activeMethod.desc)))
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
              .when(Boolean(this.repoMergeMeta?.deleteBranchOnMerge), (note) => note.child(
                div().text_size(11.5).text_color(gh.fgMuted).child("Head branch will be deleted automatically by repository settings.")
              ))
              .child(h_flex().gap(8).items_center()
                .child(div().id("ghv-merge-go").px(14).h(32).rounded(6).flex().items_center().justify_center()
                  .bg(gh.openBg).border_1().border_color(gh.openBg)
                  .text_size(13).font_semibold().text_color("#ffffff")
                  .when(!this.merging, (b) => b.cursor_pointer().hover((s) => s.opacity(0.9)).on_click((_e, cx2) => this.mergePr(cx2)))
                  .when(this.merging, (b) => b.opacity(0.65))
                  .child(this.merging ? "Merging…" : activeMethod.confirmLabel))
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

    const maxPageW = 1012;
    const contentW = Math.min(Math.max(360, this.width - 48), maxPageW);
    const showAvatars = contentW >= 640;
    const title = this.issue?.title ?? p.title ?? `#${p.number ?? ""}`;
    const labels = this.issue?.labels ?? [];
    const checks = this.pr?.statusCheckRollup ?? [];
    const failedChecks = checks.filter((c) => ["FAILURE", "CANCELLED", "TIMED_OUT", "ERROR"].includes((c.conclusion || c.state || "").toUpperCase()));
    const pendingChecks = checks.filter((c) => (c.__typename === "CheckRun" && (c.status || "").toUpperCase() !== "COMPLETED") || (c.state || "").toUpperCase() === "PENDING");
    const passedChecks = checks.length - failedChecks.length - pendingChecks.length;
    const commitCount = this.commitsTotalCount || (Array.isArray(this.pr?.commits) ? this.pr.commits.length : 0);

    const convCount = this.timeline.reduce((n, item) => {
      if (item.kind === "commit_group") return n;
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
            .when(labels.length > 0, (x) => x.child(h_flex().gap(6).flex_wrap().children(labels.map((l, i) => labelPill(l, `ghvl-${i}`))))))
          // Conversation tab
          .when(this.tab === "conversation", (conv) => conv
            .child(v_flex().flex_none().w_full().max_w(maxPageW).gap(0)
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
            ))))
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
