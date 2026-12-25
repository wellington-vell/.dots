// Dialog openers for GitHub PRs/issues/insights (github-view) and Linear issues (linear-view).
// Opens as centered overlays (matching autopilot) so viewing items never clutters the tab bar.
import { openOverlay, setShared } from "herdr";

const DIALOG = { kind: "dialog", width: 0.86, height: 0.88 };
// Taller, so that the sidebar of a pull request or an issue fits without scrolling.
const ITEM_DIALOG = { ...DIALOG, height: 0.97 };

export const ghTabs = globalThis[Symbol.for("herdr.ghTabs.v1")] ??= new Map();
export const ghOpenRequests = globalThis[Symbol.for("herdr.ghOpenRequests.v1")] ??= new Map();
export const linearTabs = globalThis[Symbol.for("herdr.linearTabs.v1")] ??= new Map();

export const ghItemOpenKey = (repoName, kind, number) =>
  repoName && number ? `${String(repoName).toLowerCase()}:${kind === "pr" ? "pr" : "issue"}:${Number(number)}` : "";

export const ghTabKey = (spaceId, p) =>
  p?.kind === "insights" && p?.repoName
    ? `${spaceId}:${p.repoName}:insights`
    : p?.repoName && p?.number
      ? `${spaceId}:${p.repoName}:${p.kind || "issue"}:${p.number}`
      : null;
export const linearTabKey = (spaceId, identifier) => (identifier ? `${spaceId}:${String(identifier).toUpperCase()}` : null);

// kind is "pr" or "issue"; item.repo is the local checkout, when there is one.
export function openGhTab(kind, item) {
  const repoName = item.repoName || "", { number, title, url } = item;
  const reqKey = ghItemOpenKey(repoName, kind, number);
  const now = Date.now();
  if (reqKey) ghOpenRequests.set(reqKey, { at: now, kind, repoName, number: Number(number) });
  setShared("hub.ghView.openTick", now);
  return openOverlay({
    mod: "github-view",
    ...ITEM_DIALOG,
    props: { kind, repo: item.repo || null, repoName, number, title, url },
  });
}

export function openGhInsightsTab(entry) {
  if (!entry?.name) return null;
  const repoName = entry.name;
  return openOverlay({
    mod: "github-view",
    ...DIALOG,
    props: { kind: "insights", repo: entry.repo || null, repoName, title: `${repoName} Insights` },
  });
}

export function openLinearTab(issue) {
  if (!issue?.identifier) return null;
  return openOverlay({
    mod: "linear-view",
    ...DIALOG,
    props: {
      identifier: issue.identifier,
      title: issue.title || "",
      url: issue.url || "",
      team: issue.team || "",
      state: issue.state || "",
      stateType: issue.stateType || "",
      priority: issue.priority || 0,
      assignee: issue.assignee || "",
      branchName: issue.branchName || "",
    },
  });
}
