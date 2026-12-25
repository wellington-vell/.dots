// Part of the viewer (main.js): the merge box and the menu of a stack.

import { svg, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { settings, theme, closeOverlay, openOverlay, props } from "herdr";
import { ghTheme } from "./theme.js";
import { openExternal as openUrl } from "./lib/rich/util.js";
import { openGhTab } from "./lib/issue-tabs.js";
import { rebuildNixos, isDotsRepo } from "./lib/nixos.js";
import { ICON } from "./format.js";

export const MergeBox = (Base) => class extends Base {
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

  isDotsRepo() { return isDotsRepo(this.p?.repoName) || isDotsRepo(this.p?.repo); }

  renderMergeError(gh) {
    return h_flex().id("ghv-merge-err").w_full().px(12).py(8).gap(8).items_center().rounded(6)
      .bg(gh.delBg).border_1().border_color(gh.delFg)
      .child(div().flex_1().min_w(0).text_size(12).text_color(gh.delFg).child(this.mergeError))
      .child(div().id("ghv-merge-err-x").px(6).py(2).rounded(4).text_size(11.5).text_color(gh.delFg).cursor_pointer()
        .on_click((_e, cx2) => { this.mergeError = null; cx2.notify(); }).child("✕"));
  }

  // `side`: the narrow copy that stays beside the conversation, where buttons go below their text.
  renderMergeBox(gh, mono, showAvatars, checks, failedChecks, pendingChecks, cx, side = false) {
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
    const textW = side ? 160 : 0;
    const wrap = (row) => (side ? row.flex_wrap() : row);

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
          .child(v_flex().flex_1().min_w(textW).gap(2)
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
          .child(wrap(h_flex().id("ghv-checks-toggle").w_full().px(16).py(12).gap(12).items_center())
            .cursor_pointer().hover((s) => s.bg(gh.surface))
            .on_click((_e, cx2) => this.toggleCollapsible("checks", this.showChecks, (v) => { this.showChecks = v; }, cx2))
            .child(failedChecks.length
              ? statusBadge(gh.closedBg, ICON.x, "#ffffff")
              : pendingChecks.length
                ? div().flex_none().size(28).rounded(14).bg(gh.warnBg).border_1().border_color(`${gh.warnFg}66`)
                    .flex().items_center().justify_center()
                    .child(div().size(10).rounded(5).bg(gh.warnFg))
                : statusBadge(gh.openBg, ICON.check, "#ffffff"))
            .child(v_flex().flex_1().min_w(textW).gap(2)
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
        wrap(h_flex().id("ghv-mb-draft").w_full().px(16).py(12).gap(12).items_center())
          .child(statusBadge(gh.draftBg, ICON.prDraft, "#ffffff"))
          .child(v_flex().flex_1().min_w(textW).gap(2)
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
            .child(wrap(h_flex().w_full().px(16).py(12).gap(12).items_start())
              .child(div().pt(2).child(statusBadge(gh.closedBg, ICON.x, "#ffffff")))
              .child(v_flex().flex_1().min_w(textW).gap(2)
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
            .child(v_flex().flex_1().min_w(textW).gap(2)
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
          wrap(h_flex().id("ghv-mb-clean").w_full().px(16).py(12).gap(12).items_center())
            .child(statusBadge(gh.openBg, ICON.check, "#ffffff"))
            .child(v_flex().flex_1().min_w(textW).gap(2)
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
          .child(wrap(h_flex().w_full().gap(12).items_center())
            .when(!showAvatars, (el) => el.child(statusBadge(gh.mergedBg, ICON.prMerged, "#ffffff")))
            .child(v_flex().flex_1().min_w(textW).gap(3)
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
          .child(v_flex().flex_1().min_w(textW).gap(2)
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
          .child(wrap(h_flex().id("ghv-mb-stack-toggle").w_full().px(16).py(12).gap(12).items_center())
            .cursor_pointer().hover((s) => s.bg(gh.surface))
            .on_click((_e, cx2) => this.toggleCollapsible("stack", this.stackExpanded, (v) => { this.stackExpanded = v; }, cx2))
            .child(stHeader.badge)
            .child(v_flex().flex_1().min_w(textW).gap(2)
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
              .child(div().flex_1().min_w(0).text_size(12).text_color(gh.fgMuted).child("Merge without waiting for requirements to be met (bypass branch protections)"))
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
                  div().flex_1().min_w(textW).text_size(12.5).text_color(gh.fgMuted).child(disabledReason)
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
                      .child(v_flex().flex_1().min_w(textW).gap(2)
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
                  .child(div().flex_1().min_w(0).text_size(12).text_color(gh.fgMuted).child(`Delete branch ${headRef} after merging`))
              ))
              .when(!isInStack && Boolean(this.repoMergeMeta?.deleteBranchOnMerge), (note) => note.child(
                div().text_size(11.5).text_color(gh.fgMuted).child("Head branch will be deleted automatically by repository settings.")
              ))
              .child(wrap(h_flex().gap(8).items_center())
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

    const card = (side ? v_flex().id("ghv-merge-side").flex_none().w_full() : v_flex().id("ghv-merge-box").flex_1().min_w(0)).rounded(6)
      .border_1().border_color(cardBorder).bg(gh.canvas).overflow_hidden()
      .children(rows.map((row, ri) =>
        div().w_full().when(ri > 0, (el) => el.border_t(1).border_color(gh.borderMuted)).child(row)
      ));

    if (side) return card;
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
};
