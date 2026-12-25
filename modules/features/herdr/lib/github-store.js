// What the mods tell each other about GitHub, beyond the lists status-bar publishes as "hub.github":
// edits to pass on, a refresh to ask for, and the pinned issues and pull requests.
import { shared, setShared } from "herdr";
import { publish, published } from "./published.js";

// Asks status-bar for everything again. Returns the request's time, for a caller that watches it too.
export function requestGithubSync() {
  const at = Date.now();
  setShared("hub.github.request", at);
  return at;
}
export const githubSyncRequest = () => shared("hub.github.request") ?? 0;

const sameSlug = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();

// The entry of hub.github for the place being worked in: the closest repository around `cwd`, or else
// the one status-bar found for the space. `byCwd` says which.
export function findGithubRepo(gh, { cwd = null, space = null } = {}) {
  const repos = gh?.repos ?? {};
  let root = null;
  if (cwd) {
    for (const at of Object.keys(repos)) {
      if ((cwd === at || cwd.startsWith(`${at}/`)) && at.length > (root?.length ?? 0)) root = at;
    }
  }
  if (root) return { entry: repos[root], byCwd: true };
  return { entry: repos[space ? gh?.spaceRepos?.[space] : null] ?? null, byCwd: false };
}

// The local folder of an "owner/name", when a space has it open.
export const localRepoOf = (slug) =>
  (slug && Object.values(published("hub.github")?.repos ?? {}).find((e) => e?.repo && sameSlug(e.name, slug))?.repo) || null;

// Edits, one queue for every kind. Each is { id, at, repoName, repo, numbers, ... } and stays for a
// while, so each reader keeps its own place (see mutationReader) and none can lose another's.
//   kind, state, draft, patch   what is known to be new, for open views to show at once
//   sourceViewId                the view that made it, and already shows it
//   fromLiveLoad                nobody edited anything: a view loaded something newer than the lists
const MUTATIONS = "hub.github.mutations";
const MAX_MUTATIONS = 50;
let made = 0;

export function publishMutation({ repoName, repo = null, number, numbers = [number], ...rest }) {
  const nums = [...new Set((numbers ?? []).map(Number))].filter((n) => Number.isFinite(n) && n > 0);
  if (!repoName || !nums.length) return null;
  const queue = published(MUTATIONS) ?? [];
  const at = Math.max(Date.now(), queue.at(-1)?.at ?? 0);
  const id = `${at}-${++made}-${Math.random().toString(36).slice(2, 8)}`;
  publish(MUTATIONS, [...queue, { id, at, repoName, repo, numbers: nums, ...rest }].slice(-MAX_MUTATIONS));
  return id;
}

// Reading it in render() redraws the mod for each edit. Returns a function that gives the edits published since it was last called, oldest first.
export function mutationReader() {
  let last = (published(MUTATIONS) ?? []).at(-1);
  return () => {
    const queue = published(MUTATIONS) ?? [];
    if (queue.at(-1)?.id === last?.id) return [];
    const seen = last ? queue.findIndex((m) => m.id === last.id) : -1;
    // Its place fell off the end: everything still there that is not older.
    const fresh = seen >= 0 ? queue.slice(seen + 1) : queue.filter((m) => m.at >= (last?.at ?? 0));
    last = queue.at(-1);
    return fresh;
  };
}

// An item with an edit applied to it.
export function applyMutation(item, { state, draft, patch }) {
  const next = { ...item };
  if (state) next.state = state;
  if (typeof draft === "boolean") next.draft = draft;
  if (patch && typeof patch === "object") {
    if (typeof patch.title === "string" && patch.title) next.title = patch.title;
    if (typeof patch.state === "string" && patch.state) next.state = patch.state;
    if (typeof patch.draft === "boolean") next.draft = patch.draft;
    if (Number.isFinite(Number(patch.comments))) next.comments = Number(patch.comments);
    if (Array.isArray(patch.labels)) next.labels = patch.labels;
    if (Number.isFinite(Number(patch.updatedAt)) && patch.updatedAt > 0) next.updatedAt = Number(patch.updatedAt);
    if (Array.isArray(patch.linkedPrs)) next.linkedPrs = patch.linkedPrs;
  }
  return next;
}

// An issue whose linked pull requests had that edit. The same object when it links to none of them.
export function applyLinkedMutation(item, { numbers, state, draft }) {
  if (!Array.isArray(item?.linkedPrs) || !item.linkedPrs.some((pr) => numbers.includes(Number(pr?.number)))) return item;
  const closed = state === "MERGED" || state === "CLOSED";
  return {
    ...item,
    linkedPrs: item.linkedPrs.map((pr) => {
      if (!numbers.includes(Number(pr?.number))) return pr;
      if (closed) return { ...pr, state };
      return typeof draft === "boolean" ? { ...pr, draft } : pr;
    }),
  };
}

// Pins, by lower-case "owner/name": what is needed to draw one before, or without, its live copy.
const PINNED = "hub.github.pinned";
export function readPins() {
  const all = shared(PINNED);
  return all && typeof all === "object" && !Array.isArray(all) ? all : {};
}

function pinSnapshot(item, kind) {
  const k = kind ?? item.kind ?? "issue";
  const base = {
    kind: k,
    number: Number(item.number),
    title: String(item.title || ""),
    url: String(item.url || ""),
    state: String(item.state || "OPEN").toUpperCase(),
    author: String(item.author || ""),
    assignees: Array.isArray(item.assignees) ? item.assignees : [],
    labels: Array.isArray(item.labels) ? item.labels.slice(0, 10) : [],
    updatedAt: Number(item.updatedAt) || 0,
    pinnedAt: Date.now(),
  };
  if (k === "pr") {
    return {
      ...base,
      draft: Boolean(item.draft),
      branch: String(item.branch || ""),
      base: String(item.base || ""),
      additions: Number(item.additions) || 0,
      deletions: Number(item.deletions) || 0,
      review: String(item.review || ""),
      ci: String(item.ci || "none"),
      checks: item.checks ?? null,
      failed: Array.isArray(item.failed) ? item.failed : [],
      stack: item.stack ?? null,
    };
  }
  return {
    ...base,
    comments: Number(item.comments) || 0,
    linkedPrs: Array.isArray(item.linkedPrs) ? item.linkedPrs.slice(0, 5) : [],
  };
}

export function pinnedForRepo(pinnedAll, slug, kind) {
  if (!slug || !pinnedAll || typeof pinnedAll !== "object") return [];
  const list = pinnedAll[String(slug).toLowerCase()];
  if (!Array.isArray(list)) return [];
  return list.filter((p) => p && p.kind === kind && Number.isFinite(Number(p.number)));
}

export const isPinned = (pins, slug, kind, number) => pinnedForRepo(pins, slug, kind).some((p) => Number(p.number) === Number(number));

// `item` is as in hub.github's lists.
export function togglePin(slug, kind, item) {
  const key = String(slug || "").toLowerCase(), num = Number(item?.number);
  if (!key || !Number.isFinite(num) || num <= 0) return;
  const all = readPins(), list = Array.isArray(all[key]) ? all[key] : [];
  const kept = list.filter((p) => !(p && p.kind === kind && Number(p.number) === num));
  const next = kept.length < list.length ? kept : [...list, pinSnapshot(item, kind)];
  const { [key]: _was, ...others } = all;
  setShared(PINNED, next.length ? { ...others, [key]: next } : others);
}

// Brings the pins up to date with an edit.
export function updatePins(mut) {
  const key = String(mut.repoName || "").toLowerCase(), all = readPins();
  if (!Array.isArray(all[key])) return;
  const next = all[key].map((p) => (
    mut.kind === p.kind && mut.numbers.includes(Number(p.number)) ? applyMutation(p, mut)
      : mut.kind === "pr" && p.kind === "issue" ? applyLinkedMutation(p, mut) : p));
  if (JSON.stringify(next) !== JSON.stringify(all[key])) setShared(PINNED, { ...all, [key]: next });
}

const CHECK_PASS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const CHECK_FAIL = new Set(["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE", "ERROR"]);

// The state of a pull request's checks, from any of the shapes GitHub gives them in.
export function countChecks(contexts) {
  const counts = { pass: 0, fail: 0, pending: 0 };
  if (!contexts) return { ci: "none", checks: counts, failed: [] };
  // Support both lightweight *CountsByState and legacy contexts.nodes shape.
  const byState = [
    ...(contexts.checkRunCountsByState ?? []),
    ...(contexts.statusContextCountsByState ?? []),
  ];
  if (byState.length > 0) {
    for (const { state, count } of byState) {
      if (!count) continue;
      const st = String(state || "").toUpperCase();
      counts[CHECK_PASS.has(st) ? "pass" : CHECK_FAIL.has(st) ? "fail" : "pending"] += count;
    }
    const ci = counts.fail > 0 ? "fail" : counts.pending > 0 ? "pending" : counts.pass > 0 ? "pass" : "none";
    return { ci, checks: counts, failed: [] };
  }
  const nodes = contexts.nodes ?? [];
  if (!nodes.length) return { ci: "none", checks: counts, failed: [] };
  const failed = [];
  for (const c of nodes) {
    const result = (c.conclusion || c.state || "").toUpperCase();
    if (CHECK_FAIL.has(result)) {
      counts.fail++;
      failed.push({ name: c.name || c.context || "check", url: c.detailsUrl || c.targetUrl || null });
    } else if ((c.__typename === "CheckRun" && (c.status || "").toUpperCase() !== "COMPLETED") || result === "PENDING" || result === "EXPECTED") {
      counts.pending++;
    } else {
      counts.pass++;
    }
  }
  const ci = counts.fail > 0 ? "fail" : counts.pending > 0 ? "pending" : counts.pass > 0 ? "pass" : "none";
  return { ci, checks: counts, failed };
}
