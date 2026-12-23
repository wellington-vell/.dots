// Thin JS client for ~/.config/herdr-app/tools/gh-cache.py (SQLite + FTS5 local cache).
import { exec, appHome, shared, setShared } from "herdr";

function scriptPath() {
  return `${appHome()}/tools/gh-cache.py`;
}

async function runCache(args, opts = {}) {
  const res = await exec("python3", [scriptPath(), ...args], {
    cwd: opts.cwd || undefined,
    timeout: opts.timeout ?? 45_000,
  }).catch((e) => ({ code: 1, stdout: "", stderr: String(e?.message ?? e) }));
  if (res.code !== 0) {
    let err = (res.stderr || res.stdout || `gh-cache exited ${res.code}`).trim().split("\n")[0];
    try {
      const parsed = JSON.parse(res.stdout || "{}");
      if (parsed?.error) err = parsed.error;
    } catch {}
    return { ok: false, error: err.slice(0, 160) };
  }
  try {
    return JSON.parse(res.stdout || "{}");
  } catch (e) {
    return { ok: false, error: `Invalid gh-cache JSON: ${String(e?.message ?? e).slice(0, 120)}` };
  }
}

export async function ghCacheSnapshot(slug, opts = {}) {
  const args = [
    "snapshot",
    "--repo", slug,
    "--page-size", String(opts.pageSize || 30),
  ];
  if (opts.space) args.push("--space", opts.space);
  if (opts.spaceName) args.push("--space-name", opts.spaceName);
  if (opts.repoPath) args.push("--repo-path", opts.repoPath);
  return runCache(args, { cwd: opts.cwd, timeout: opts.timeout ?? 5_000 });
}

export async function ghCacheSync(slug, opts = {}) {
  const args = [
    "sync",
    "--repo", slug,
    "--mode", opts.mode || "incremental",
    "--page-size", String(opts.pageSize || 30),
  ];
  if (opts.maxAge) args.push("--max-age", String(opts.maxAge));
  if (opts.maxPages) args.push("--max-pages", String(opts.maxPages));
  if (opts.nonBlocking) args.push("--non-blocking");
  if (opts.space) args.push("--space", opts.space);
  if (opts.spaceName) args.push("--space-name", opts.spaceName);
  if (opts.repoPath) args.push("--repo-path", opts.repoPath);
  return runCache(args, { cwd: opts.cwd, timeout: opts.timeout ?? 60_000 });
}

export async function ghCacheBackfill(slug, opts = {}) {
  const args = [
    "sync",
    "--repo", slug,
    "--mode", "backfill",
    "--max-pages", String(opts.maxPages || 15),
  ];
  return runCache(args, { cwd: opts.cwd, timeout: opts.timeout ?? 120_000 });
}

export async function ghCacheQuery(slug, opts = {}) {
  const args = [
    "query",
    "--repo", slug,
    "--tab", opts.tab || "prs",
    "--q", opts.q || "",
    "--page", String(opts.page || 1),
    "--page-size", String(opts.pageSize || 30),
  ];
  if (opts.space) args.push("--space", opts.space);
  if (opts.spaceName) args.push("--space-name", opts.spaceName);
  if (opts.repoPath) args.push("--repo-path", opts.repoPath);
  return runCache(args, { cwd: opts.cwd, timeout: opts.timeout ?? 10_000 });
}

export async function ghCacheUpsert(slug, numbers, opts = {}) {
  const nums = (Array.isArray(numbers) ? numbers : [numbers])
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (!nums.length) return { ok: true, updated: [] };
  return runCache(["upsert", "--repo", slug, ...nums.map(String)], {
    cwd: opts.cwd,
    timeout: opts.timeout ?? 25_000,
  });
}

// Items just edited on GitHub. status-bar refreshes them in the cache with ghCacheUpsert, one batch
// at a time, and redraws the panel and Insights from it.
export function ghCacheTouch(slug, numbers, repo = null) {
  const nums = [...new Set(numbers.map(Number))].filter((n) => Number.isFinite(n) && n > 0);
  if (slug && nums.length) setShared("hub.github.edited", [...(shared("hub.github.edited") ?? []), { repoName: slug, repo, numbers: nums }].slice(-50));
}

export async function ghCacheGet(slug, number, opts = {}) {
  const num = Number(number);
  if (!slug || !Number.isFinite(num) || num <= 0) return { ok: true, found: false };
  return runCache(["get", "--repo", slug, String(num)], {
    cwd: opts.cwd,
    timeout: opts.timeout ?? 6_000,
  });
}

function insightsArgs(slug, opts) {
  const args = [
    "insights",
    "--repo", slug,
    "--days", String(opts.days ?? 30),
  ];
  if (opts.author) args.push("--author", opts.author);
  if (opts.label) args.push("--label", opts.label);
  if (opts.cwd) args.push("--cwd", opts.cwd);
  return args;
}

export async function ghCacheInsights(slug, opts = {}) {
  return runCache(insightsArgs(slug, opts), { cwd: opts.cwd, timeout: opts.timeout ?? 20_000 });
}

// The same figures as a Markdown report. Throws when there is none.
export async function ghCacheInsightsReport(slug, opts = {}) {
  const res = await exec("python3", [scriptPath(), ...insightsArgs(slug, opts), "--markdown"], { cwd: opts.cwd || undefined, timeout: 20_000 });
  if (res.code !== 0 || !res.stdout) throw new Error((res.stderr || `gh-cache exited ${res.code}`).trim().split("\n").at(-1).slice(0, 160));
  return res.stdout;
}
