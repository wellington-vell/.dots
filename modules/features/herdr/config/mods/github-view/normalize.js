// Turns GitHub's answers into what the viewer draws. Nothing here reads or changes the view.
//
// `p` is the viewer's { repoName, number, title, url }; `isPr` whether it shows a pull request.

import { parseRichBody } from "./lib/rich/media.js";
import { formatIsoDate, formatRoleBadge } from "./format.js";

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

// Parses `bodies` ([markdown, html] pairs) a few at a time, as Herdr cuts off a task that is busy for too
// long without a word. Returns the `parse` that fromCache() and buildConversation() take.
export async function parseAhead(bodies, repoName, pause) {
  const done = new Map();
  const parse = (markdown, html) => {
    const key = `${markdown}\0${html}`;
    let parsed = done.get(key);
    if (!parsed) done.set(key, parsed = parseRichBody(markdown, html, repoName));
    return parsed;
  };
  let start = Date.now();
  for (const [markdown, html] of bodies) {
    if (Date.now() - start >= 12) {
      await pause();
      start = Date.now();
    }
    parse(markdown || "", html || "");
  }
  if (Date.now() - start >= 12) await pause();
  return parse;
}

// The item as the local cache has it (gh-cache get), shown until GitHub answers.
export function fromCache(cached, p, isPr, parse = (markdown, html) => parseRichBody(markdown, html, p.repoName)) {
  const it = cached.item;
  const snap = {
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
  const cBody = parse(cIssue.body, "");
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
      parsed: parse(cm.body || "", ""),
      reactions: null,
      url: cIssue.html_url,
    };
  });
  return { snap, issue: cIssue, pr: cPr, body: cBody, timeline: cTimeline };
}

// The GraphQL answer about the item (`stdout`), with `pr` from `gh pr view` for what it lacks. What
// could be read before something unexpected is kept.
export function readDetails(stdout, { p, isPr, pr }) {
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

  if (stdout) {
    try {
      const gqlData = JSON.parse(stdout || "{}")?.data;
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

  return { node: gqlNode, viewerLogin, repoId, repoMergeMeta, prMeta, prStack, threadMeta, stackEvents, timelineEvents, mentions, commits, commitsTotalCount };
}

// What the right sidebar shows, and an issue's parent and sub-issues. `gqlNode` may be null: `issue`,
// from the REST API, has some of it.
export function readSidebar(gqlNode, { issue, p, isPr }) {
  const issueAuthor = issue.user?.login ?? "";
  // Build right-sidebar metadata (Reviewers, Assignees, Projects, Milestone, Development, Notifications, Participants, Lock)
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
  return { sidebar, parentIssue, subIssues, subIssuesSummary };
}

// Comments, reviews with their threads, commits and events in one timeline, by date; and the images
// and avatars in it to load.
export function buildConversation({ issue, comments, restReviews, reviewComments, details, sidebar, subIssues, p, parse = (markdown, html) => parseRichBody(markdown, html, p.repoName) }) {
  const { prMeta, commits, threadMeta, stackEvents, timelineEvents } = details;
  const issueAuthor = issue.user?.login ?? "";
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

  const bodyParsed = parse(issue.body || "", issue.body_html || "");
  const allMedia = new Map();
  for (const m of bodyParsed.mediaList) allMedia.set(m.url, m);

  const timeline = [];
  for (const c of comments) {
    if (c.user?.avatar_url) avatarUrls.add(c.user.avatar_url);
    const parsed = parse(c.body || "", c.body_html || "");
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
    const parsed = parse(rc.body || "", rc.body_html || "");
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
    const parsed = hasBody ? parse(r.body || "", r.body_html || "") : { blocks: [], mediaList: [], htmlLinks: new Map(), refDefs: new Map() };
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
  return { bodyParsed, timeline: groupedTimeline, collapsedThreads, allMedia, avatarUrls };
}

// GitHub's read replicas can lag behind a merge, or a pull request marked ready, that just went
// through. Applies what is known to be so (`pr`, `issue` and `prMeta` in place) and says whether the
// answer was behind.
export function applyExpected({ issue, pr, prMeta, prStack, p, expectMergedNums, expectDraft }) {
  let needsStateRetry = false;
  if (expectMergedNums?.length) {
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
  if (expectDraft !== null) {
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
  return { prStack, needsStateRetry };
}
