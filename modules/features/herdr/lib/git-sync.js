// `git pull` and `git push`, the same from every panel.
import { exec } from "herdr";
import { GIT_READ, pickHubWorktree } from "./git.js";
import { requestGithubSync } from "./github-store.js";

// Where `git pull` can run for a bare hub: it needs a work tree, so the one that
// has the hub's branch checked out. Throws when there is none.
async function barePullFolder(cwd, on, branch) {
  const r = await exec("git", [...GIT_READ, "worktree", "list", "--porcelain"], { cwd, on });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
  const folder = pickHubWorktree(r.stdout, branch);
  if (!folder) throw new Error(`No worktree has ${branch || "a branch"} checked out: open one to pull`);
  return folder;
}

// The one `git pull` every panel runs: fast-forward only, `from` an optional
// [remote, branch]. A bare hub pulls in the worktree on `branch`, the hub's own.
// Resolves to exec's result; throws when a bare hub has nowhere to pull.
export async function gitPull({ cwd, on = null, bare = false, branch = null, from = [] }) {
  const folder = bare ? await barePullFolder(cwd, on, branch) : cwd;
  return exec("git", ["pull", "--ff-only", ...from], { cwd: folder, on, timeout: 60_000 });
}

// `git push`, `args` its optional arguments. GitHub's lists are asked for again once it went through.
// Resolves to exec's result.
export async function gitPush({ cwd, on = null, args = [] }) {
  const r = await exec("git", ["push", ...args], { cwd, on, timeout: 60_000 });
  if (r.code === 0) requestGithubSync();
  return r;
}
