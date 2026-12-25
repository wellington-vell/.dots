// Part of the viewer (main.js): giving an agent the issue, a review or a conflict to work on.

import { svg, div, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { shared, closeOverlay, spaces, panes, props } from "herdr";
import { loadAgentConfig, resolveAgentSelection, launchAgent, openAgentPicker, preferredAgent } from "./lib/agent-launcher.js";
import { ICON } from "./format.js";

export const AgentTasks = (Base) => class extends Base {
  getConflictAgents() {
    if (this.knownAgentsList?.length) return this.knownAgentsList;
    return [{ key: "claude", name: "Claude Code", icon: "icons/claude.svg", tint: false, run: ["claude"], installed: true }];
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
    if (!launch || !agent?.run?.length) return;
    const overlayId = this.p?.overlay ?? props()?.overlay ?? null;
    if (overlayId) closeOverlay(overlayId);
    launchAgent(agent, launch);
    cx.notify();
  }

  openAgentActionMenu(action) {
    const spec = this.buildAgentActionLaunchSpec(action);
    if (!spec) return;
    const { menuTitle: title, actionLabel, ...launch } = spec;
    openAgentPicker({ title, actionLabel, agents: this.getConflictAgents(), launch, parentOverlay: this.p?.overlay ?? props()?.overlay ?? null });
  }

  renderHeaderAgentButton(idPrefix, action, label, tipPrefix, chooseTip, gh, cx) {
    const chosenAgent = preferredAgent(this.getConflictAgents());
    if (!chosenAgent) return null;
    const sel = resolveAgentSelection(chosenAgent, loadAgentConfig());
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
    const chosenAgent = preferredAgent(this.getConflictAgents());
    if (!chosenAgent) return null;
    const sel = resolveAgentSelection(chosenAgent, loadAgentConfig());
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
        .on_click((_e, cx2) => this.launchAgentAction("conflict", chosenAgent, cx2))
        .when(Boolean(chosenAgent.icon), (ic) => ic.child(agentIcon(chosenAgent, iconSz)))
        .child(div().text_size(textSz).font_semibold().text_color(gh.fgStrong).child(`Resolve with ${chosenAgent.name}`)))
      .child(
        div().id(`${idPrefix}-resolve-dd`).w(ddW).h(h).flex().items_center().justify_center()
          .border_l(1).border_color(gh.border).bg(gh.raised)
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .tooltip("Choose provider, model & effort")
          .on_click(() => this.openAgentActionMenu("conflict"))
          .child(svg(ICON.chevronDown).size(13).text_color(gh.fgMuted))
      );
  }
};
