// Part of the changes panel (main.js): what it does to the repository, and the questions before what can't be undone.

import { exec } from "herdr";
import { gitPull, gitPush } from "./lib/git-sync.js";

export const GitOps = (Base) => class extends Base {
  pull(cx, ...from) {
    const { root: cwd, on, isBare: bare, branch } = this;
    this.runGitAction([() => gitPull({ cwd, on, bare, branch, from })], cx);
  }

  push(cx, args = []) {
    const { root: cwd, on } = this;
    this.runGitAction([() => gitPush({ cwd, on, args })], cx);
  }

  // Shows what went wrong, until the next action here or until the branch moves on (branchSeen).
  fail(text) {
    this.note = text;
    this.noteAt = Date.now();
    this.noteBranch = null;
  }

  // `state`: the branch as a refresh begun at `started` found it. The first one after the failure is
  // what it left behind (a pull that can't fast-forward has still fetched); a later one that differs
  // means it was dealt with, here or in a terminal.
  branchSeen(state, started) {
    if (!this.note || started < this.noteAt) return false;
    if (this.noteBranch === null) this.noteBranch = state;
    if (this.noteBranch === state) return false;
    this.note = null;
    return true;
  }

  // Each step is git's arguments, or a function that runs it and resolves to exec's result.
  runGitAction(steps, cx) {
    if (!this.root || this.busy || !this.context || !this.current(this.context)) return;
    const root = this.root, on = this.on, context = this.context;
    this.busy = true;
    this.note = null;
    cx.spawn(async (cx) => {
      try {
        for (const step of steps) {
          const r = typeof step === "function" ? await step() : await exec("git", step, { cwd: root, on });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        }
      } catch (e) {
        if (this.current(context)) this.fail(String(e));
      } finally {
        this.busy = false;
        this.refresh(cx, true);
        cx.notify();
      }
    });
    cx.notify();
  }

  stageFile(path, cx) { this.runGitAction([["add", "--", path]], cx); }

  stageAll(cx) { this.runGitAction([["add", "-A"]], cx); }

  unstageFile(path, cx) {
    const cmd = this.hasHead ? ["restore", "--staged", "--", path] : ["rm", "--cached", "--", path];
    this.runGitAction([cmd], cx);
  }

  unstageAll(cx) {
    const cmd = this.hasHead ? ["reset", "HEAD", "--"] : ["rm", "-r", "--cached", "."];
    this.runGitAction([cmd], cx);
  }

  askDiscardFile(f, cx) {
    if (!f || f.staged || this.busy) return;
    this.pendingDiscard = { kind: "file", file: f };
    cx.notify();
  }

  askDiscardAll(cx) {
    if (!this.unstaged.length || this.busy) return;
    this.pendingDiscard = { kind: "all" };
    cx.notify();
  }

  askConfirm(req, cx) {
    if (!this.root || this.busy) return;
    this.pendingDiscard = req;
    cx.notify();
  }

  cancelDiscard(cx) {
    if (!this.pendingDiscard) return;
    this.pendingDiscard = null;
    cx.notify();
  }

  confirmDiscard(cx) {
    const req = this.pendingDiscard;
    this.pendingDiscard = null;
    if (!req || !this.root || this.busy) { cx.notify(); return; }
    if (req.cmds?.length) {
      this.runGitAction(req.cmds, cx);
      return;
    }
    if (req.kind === "file") {
      const f = req.file;
      if (!f || f.staged) { cx.notify(); return; }
      const cmds = f.fresh
        ? [["clean", "-fd", "--", f.path]]
        : f.status === "A"
          ? [["rm", "-f", "--", f.path]]
          : [["restore", "--worktree", "--", f.path]];
      this.runGitAction(cmds, cx);
      return;
    }
    if (req.kind === "all") {
      const cmds = [];
      if (this.unstaged.some((f) => !f.fresh)) cmds.push(["restore", "--worktree", "--", "."]);
      if (this.unstaged.some((f) => f.fresh)) cmds.push(["clean", "-fd"]);
      if (cmds.length) this.runGitAction(cmds, cx);
      else cx.notify();
      return;
    }
    if (req.kind === "stash-drop" && req.stash?.ref) {
      this.runGitAction([["stash", "drop", req.stash.ref]], cx);
      return;
    }
    if (req.kind === "stash-clear") {
      this.runGitAction([["stash", "clear"]], cx);
    }
  }

  stashPush(includeUntracked, cx) {
    if (this.staged.length + this.unstaged.length) this.stash(includeUntracked ? ["-u"] : [], [], cx);
  }

  stashStaged(cx) {
    if (this.staged.length) this.stash(["--staged"], [], cx);
  }

  stashFile(f, cx) {
    if (f?.path) this.stash(["-u"], ["--", f.path, ...(f.from && f.from !== f.path ? [f.from] : [])], cx);
  }

  stash(flags, paths, cx) {
    if (!this.root || this.busy) return;
    const msg = this.message.trim();
    if (this.collapsed.stashes) {
      this.collapsed.stashes = false;
      this.closingSections.delete("stashes");
      this.saveUi();
    }
    this.runGitAction([["stash", "push", ...flags, ...(msg ? ["-m", msg] : []), ...paths]], cx);
  }

  applyStash(ref, cx) { if (ref) this.runGitAction([["stash", "apply", ref]], cx); }

  popStash(ref, cx) { if (ref) this.runGitAction([["stash", "pop", ref]], cx); }

  askDropStash(s, cx) {
    if (!s?.ref || this.busy) return;
    this.pendingDiscard = { kind: "stash-drop", stash: s };
    cx.notify();
  }

  askClearStashes(cx) {
    if (!this.extra.stashes.length || this.busy) return;
    this.pendingDiscard = { kind: "stash-clear", count: this.extra.stashes.length };
    cx.notify();
  }

  checkoutBranch(name, cx) { this.runGitAction([["checkout", name]], cx); }

  pushBranch(b, cx) {
    if (!b?.name) return;
    this.push(cx, b.current && this.upstream ? [] : ["-u", "origin", b.name]);
  }

  mergeBranch(name, cx) { if (name) this.runGitAction([["merge", name]], cx); }

  askRebaseBranch(name, cx) {
    if (!name) return;
    this.askConfirm({
      title: `Rebase "${this.branch ?? "HEAD"}" onto "${name}"?`,
      detail: `Replays commits from the current branch onto ${name}.`,
      confirmLabel: "Rebase",
      cmds: [["rebase", name]],
    }, cx);
  }

  askDeleteBranch(name, force, cx) {
    if (!name) return;
    this.askConfirm({
      title: `${force ? "Force delete" : "Delete"} branch "${name}"?`,
      detail: force
        ? "Deletes the branch even if it has unmerged commits."
        : "Deletes the local branch (fails if it has unmerged commits).",
      confirmLabel: force ? "Force Delete" : "Delete Branch",
      cmds: [["branch", force ? "-D" : "-d", name]],
    }, cx);
  }

  askRemoveRemote(r, cx) {
    if (!r?.name) return;
    this.askConfirm({
      title: `Remove remote "${r.name}"?`,
      detail: r.url || "Removes this remote configuration from the repository.",
      confirmLabel: "Remove Remote",
      cmds: [["remote", "remove", r.name]],
    }, cx);
  }

  askRevertCommit(c, cx) {
    if (!c?.fullHash) return;
    this.askConfirm({
      title: `Revert commit ${c.hash}?`,
      detail: c.subject || c.fullHash,
      confirmLabel: "Revert",
      cmds: [["revert", "--no-edit", c.fullHash]],
    }, cx);
  }

  askResetCommit(c, mode, cx) {
    if (!c?.fullHash) return;
    const hard = mode === "hard";
    this.askConfirm({
      title: `Reset (${mode}) to ${c.hash}?`,
      detail: hard
        ? `Moves HEAD to ${c.hash} and discards all working tree and staged changes.`
        : `Moves HEAD to ${c.hash} and keeps changes staged.`,
      confirmLabel: hard ? "Reset Hard" : "Reset Soft",
      cmds: [["reset", `--${mode}`, c.fullHash]],
    }, cx);
  }

  commit(cx) {
    const message = this.message.trim();
    if (!message || !this.root || this.busy || this.loading || !this.context || !this.current(this.context)) return;
    const hasChanges = this.staged.length > 0 || this.unstaged.length > 0;
    if (!hasChanges) return;
    const root = this.root, on = this.on, context = this.context;
    const cmds = this.staged.length > 0 ? [["commit", "-m", message]] : [["add", "-A"], ["commit", "-m", message]];
    this.busy = true;
    this.note = null;
    cx.spawn(async (cx) => {
      try {
        for (const args of cmds) {
          const r = await exec("git", args, { cwd: root, on });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        }
        if (this.current(context)) {
          this.message = "";
          this.input.set_value("");
        }
      } catch (e) {
        if (this.current(context)) this.fail(`Commit failed: ${e}`);
      } finally {
        this.busy = false;
        this.refresh(cx, true);
        cx.notify();
      }
    });
    cx.notify();
  }
};
