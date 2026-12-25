// Part of the viewer (main.js): loading the issue or pull request, and what a pull request's buttons do on GitHub.

import { theme, spaces, exec, checking } from "herdr";
import { prewarmBlocks } from "./lib/rich/markdown.js";
import { ghTheme } from "./theme.js";
import { openGhTab } from "./lib/issue-tabs.js";
import { ghCacheGet } from "./lib/gh-cache.js";
import { linearCacheLinks, linearEnabled } from "./lib/linear-cache.js";
import { invalidateGhPrefetch, getFreshPrefetch, fetchOrReuseGhItem } from "./lib/gh-prefetch.js";
import { execGh, ghError } from "./lib/gh-client.js";
import { publishMutation, requestGithubSync } from "./lib/github-store.js";
import { readDetails, applyExpected, buildConversation, parseAhead, readSidebar, fromCache } from "./normalize.js";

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

export const Api = (Base) => class extends Base {
  // Marks this item as edited on GitHub, and the `also` ones of the same repository. Bound to the item
  // on screen now, which may be another one by the time GitHub answers.
  cacheTouch() {
    const { repoName, repo, number } = this.p ?? {};
    const same = (x) => !x.repoName || x.repoName.toLowerCase() === String(repoName).toLowerCase();
    return (also = []) => publishMutation({ repoName, repo: repo || null, numbers: [number, ...also.filter(same).map((x) => x.number)] });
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
    cx.notify(); // turns the reload button's spinner on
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
          const yieldCacheTick = () => new Promise((r) => cxCache.timer.after(0, () => r()));
          const parse = await parseAhead([[it.body], ...(cached.comments ?? []).map((c) => [c.body])], p.repoName, yieldCacheTick);
          if (this.seq !== seq || this.issue) return;
          const { snap, issue: cIssue, pr: cPr, body: cBody, timeline: cTimeline } = fromCache(cached, p, isPr, parse);
          this._cachedSnap = snap;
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
          // The images seen before, without waiting for GitHub.
          await this.showSavedMedia([cBody, ...cTimeline.map((item) => item.parsed)].flatMap((parsed) => parsed?.mediaList ?? []), seq, cxCache);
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
        const details = readDetails(detailsRes?.stdout, { p, isPr, pr });
        const { node, viewerLogin, repoId, repoMergeMeta, prMeta, mentions, commits, commitsTotalCount } = details;
        const { sidebar, parentIssue, subIssues, subIssuesSummary } = readSidebar(node, { issue, p, isPr });
        const yieldTick = () => new Promise((r) => cx.timer.after(0, () => r()));
        const parse = await parseAhead([issue, ...comments, ...restReviews, ...reviewComments].map((x) => [x.body, x.body_html]), p.repoName, yieldTick);
        if (this.seq !== seq) return;
        const { bodyParsed, timeline, collapsedThreads, allMedia, avatarUrls } =
          buildConversation({ issue, comments, restReviews, reviewComments, details, sidebar, subIssues, p, parse });
        const { prStack, needsStateRetry } = isPr
          ? applyExpected({ issue, pr, prMeta, prStack: details.prStack, p, expectMergedNums, expectDraft })
          : { prStack: null, needsStateRetry: false };

        // Prewarm inline token caches BEFORE assigning state or calling setShared()
        // so an intervening redraw can never cold-parse markdown inside render().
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
        for (const item of timeline) {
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
        this.timeline = timeline;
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
            publishMutation({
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
                ...(!isPr && this.sidebar ? { linkedPrs: this.linkedPrRefs() } : {}),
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

        // If GitHub hasn't finished computing mergeability yet, ask again in background until it has.
        const prStateUpper = String(pr?.state || (issue.state || "open")).toUpperCase();
        const loadedConflicts = prMeta?.mergeable === "CONFLICTING" || prMeta?.mergeStateStatus === "DIRTY";
        const mergeable = String(prMeta?.mergeable || pr?.mergeable || "UNKNOWN").toUpperCase();
        if (isPr && prStateUpper === "OPEN" && mergeable === "UNKNOWN") {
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

  // GitHub starts working it out when first asked, and may need a minute. Each question starts a
  // program, so they get further apart; the last ones are a minute apart, some 25 minutes in all.
  pollMergeability(seq, owner, repo, number, cx) {
    const waits = [1500, 2500, 2500, 5000, 5000, 10_000, 15_000, 30_000];
    cx.spawn(async (cx) => {
      for (let attempt = 0; attempt < 30; attempt++) {
        await new Promise((r) => cx.timer.after(waits[attempt] ?? 60_000, () => r()));
        if (this.seq !== seq || this.closed) return;
        if (this.prMeta?.mergeable && this.prMeta.mergeable !== "UNKNOWN") return;
        const res = await execGh([
          "api", "graphql",
          "-f", `owner=${owner}`,
          "-f", `name=${repo}`,
          "-F", `num=${number}`,
          "-f", `query=${PR_MERGE_STATE_QUERY}`,
        ], { timeout: 15_000 });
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
      const res = await execGh(args, { cwd: "/tmp", timeout: 30_000, write: true });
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
        await execGh(["api", "-X", "DELETE", `repos/${owner}/${repo}/git/refs/heads/${encodedRef}`], { cwd: "/tmp", timeout: 15_000, write: true });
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
      cx.notify();
      publishMutation({
        repoName,
        repo: this.p?.repo || null,
        number: curNum,
        kind: "pr",
        state: "MERGED",
        sourceViewId: this.viewId,
      });
      requestGithubSync();
      this.load(cx, { expectMergedNums: [curNum] });
    });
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
      const putRes = await execGh([
        "api", "-X", "PUT",
        `repos/${owner}/${repo}/pulls/${num}/merge-async`,
        "-f", `merge_method=${method.id}`,
      ], { cwd: "/tmp", timeout: 30_000, write: true });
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
          const pollRes = await execGh([
            "api", `repos/${owner}/${repo}/pulls/${num}/merge-async/${encodeURIComponent(uuid)}`,
          ], { cwd: "/tmp", timeout: 20_000 });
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
          const chkRes = await execGh([
            "pr", "view", num, "--repo", repoName, "--json", "state",
          ], { cwd: "/tmp", timeout: 15_000 });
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
      publishMutation({
        repoName,
        repo: this.p?.repo || null,
        numbers: mergedNums,
        kind: "pr",
        state: merged ? "MERGED" : "OPEN",
        sourceViewId: this.viewId,
      });
      requestGithubSync();
      this.load(cx, merged ? { expectMergedNums: mergedNums } : { force: true });
    });
  }

  // Runs a branch button's command. `flag` marks it under way, and its error shows in the merge box.
  // `done(answer)` may return false for an answer that is no good.
  runPrAction(cx, flag, args, { busy = true, timeout = 20_000, failed, done, loadOpts }) {
    this[flag] = busy;
    this.mergeError = null;
    cx.notify();
    const seq = this.seq;
    cx.spawn(async (cx) => {
      const res = await execGh(args, { cwd: "/tmp", timeout, write: true });
      if (this.seq !== seq) return;
      this[flag] = null;
      let answer = null;
      try { answer = JSON.parse(res?.stdout || "null"); } catch {}
      if (!res || res.code !== 0 || done?.(answer) === false) {
        this.mergeError = ghError(res, failed) ?? failed;
        cx.notify();
        return;
      }
      cx.notify();
      requestGithubSync();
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
        publishMutation({
          repoName: this.p.repoName,
          repo: this.p?.repo || null,
          number: curNum,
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
};
