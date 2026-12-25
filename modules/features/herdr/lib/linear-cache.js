// Thin JS client for ~/.config/herdr-app/tools/linear-cache.py (SQLite + FTS5 cache of Linear).
import { exec, appHome, shared } from "herdr";

export const linearEnabled = () => shared("hub.settings")?.linear?.enabled !== false;

async function runCache(args, timeout) {
  const res = await exec("python3", [`${appHome()}/tools/linear-cache.py`, ...args], { timeout })
    .catch((e) => ({ code: 1, stdout: "", stderr: String(e?.message ?? e) }));
  let answer = null;
  try { answer = JSON.parse(res.stdout || "null"); } catch {}
  if (res.code === 0 && answer) return answer;
  const error = answer?.error || (res.stderr || `linear-cache exited ${res.code}`).trim().split("\n").at(-1);
  return { ok: false, error: String(error).slice(0, 160), notConnected: Boolean(answer?.notConnected) };
}

// Teams and open issues, as shared "hub.linear" holds them: from the cache, and after asking Linear.
export const linearCacheSnapshot = () => runCache(["snapshot"], 5_000);
export const linearCacheSync = () => runCache(["sync"], 180_000);
export const linearCacheUpsert = (identifier) => runCache(["upsert", identifier], 40_000);
export const linearCacheGet = (identifier) => runCache(["get", identifier], 6_000);
export const linearCacheSearch = (q, limit = 15) => runCache(["search", "--json", "--limit", String(limit), "--", q], 6_000);

// The Linear issues of a GitHub PR or issue. `text` is where identifiers may be written (branch, title,
// body) and `closes` the GitHub issues it closes: what the caller knows and the cache may not yet.
export const linearCacheLinks = (repoName, number, { text = "", closes = [] } = {}) =>
  runCache(["links", "--repo", repoName, "--text", text.slice(0, 20_000), "--closes", closes.join(","), String(number)], 6_000);

// Whether work on branch `branch` is work on `issue`: Linear's own name for it, or one that carries the
// identifier as "sep-57-…". Upper and lower case are the same.
export function branchHasIssue(branch, issue) {
  const b = String(branch || "").toLowerCase(), id = String(issue?.identifier || "").toLowerCase();
  return Boolean(b && id) && (b === String(issue.branchName || "").toLowerCase() || b.includes(id));
}

// Where an issue is being worked on: the first pane on its branch, as { space, tab, branch }, or null.
export function linkOf(issue, allPanes, allSpaces) {
  const pane = allPanes.find((p) => branchHasIssue(p.branch, issue));
  const space = pane && allSpaces.find((s) => s.tabs.some((t) => t.id === pane.tab));
  return space ? { space, tab: space.tabs.find((t) => t.id === pane.tab), branch: pane.branch } : null;
}

// The other way round: the identifier of the issue these branches work on, or null. One named by
// Linear wins over one that merely carries an identifier. `issues` is indexed once, as it is shared.
const issueIndexes = new WeakMap();
export function issueOfBranches(branches, issues) {
  const names = branches.filter(Boolean).map((b) => b.toLowerCase());
  if (!issues?.length || !names.length) return null;
  let index = issueIndexes.get(issues);
  if (!index) {
    const known = issues.filter((i) => i?.identifier);
    index = { byBranch: new Map(), ids: known.map((i) => [i.identifier.toLowerCase(), i.identifier]) };
    for (const i of known) {
      const own = (i.branchName ?? "").toLowerCase();
      if (own && !index.byBranch.has(own)) index.byBranch.set(own, i.identifier);
    }
    issueIndexes.set(issues, index);
  }
  for (const b of names) if (index.byBranch.has(b)) return index.byBranch.get(b);
  return index.ids.find(([id]) => names.some((b) => b.includes(id)))?.[1] ?? null;
}
