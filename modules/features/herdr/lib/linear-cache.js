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
