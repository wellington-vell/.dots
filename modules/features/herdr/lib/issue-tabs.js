// Tabs that show a GitHub PR or issue (github-view) or a Linear issue (linear-view).
// A space holds one tab per item: opening it again selects the tab it already has.
import { spaces, panes, run } from "herdr";

export const ghTabs = globalThis[Symbol.for("herdr.ghTabs.v1")] ??= new Map();
export const linearTabs = globalThis[Symbol.for("herdr.linearTabs.v1")] ??= new Map();

export const ghTabKey = (spaceId, p) =>
  p?.kind === "insights" && p?.repoName
    ? `${spaceId}:${p.repoName}:insights`
    : p?.repoName && p?.number
      ? `${spaceId}:${p.repoName}:${p.kind || "issue"}:${p.number}`
      : null;
export const linearTabKey = (spaceId, identifier) => (identifier ? `${spaceId}:${String(identifier).toUpperCase()}` : null);

// `named` recognizes a tab restored from an earlier session, which the registry has not seen.
function openTab(tabs, key, mod, name, named, tabProps) {
  const space = spaces().find((s) => s.active);
  const spaceTabs = space?.tabs ?? [];
  const tabKey = key(space?.id ?? "");
  const allPanes = panes();
  const known = tabKey ? tabs.get(tabKey) : null;
  const tab = spaceTabs.find((t) => t.id === known)
    ?? spaceTabs.find((t) => named(t.name) && allPanes.some((p) => p.tab === t.id && p.mod === mod));
  if (!tab) return run("tab.new", { name, space: space?.id, mod, props: tabProps });
  if (tabKey) tabs.set(tabKey, tab.id);
  run("tab.select", { id: tab.id });
}

// kind is "pr" or "issue"; item.repo is the local checkout, when there is one.
export function openGhTab(kind, item) {
  const repoName = item.repoName || "", { number, title, url } = item;
  const name = `#${number} · ${String(title || "").slice(0, 22)}`;
  openTab(ghTabs, (spaceId) => `${spaceId}:${repoName}:${kind}:${number}`, "github-view", name, (n) => n === name,
    { kind, repo: item.repo || null, repoName, number, title, url });
}

export function openGhInsightsTab(entry) {
  if (!entry?.name) return;
  const repoName = entry.name;
  const short = repoName.includes("/") ? repoName.split("/")[1] : repoName;
  const name = `Insights · ${short}`;
  openTab(
    ghTabs,
    (spaceId) => `${spaceId}:${repoName}:insights`,
    "github-view",
    name,
    (n) => n === name || n.startsWith("Insights · "),
    { kind: "insights", repo: entry.repo || null, repoName, title: `${repoName} Insights` },
  );
}

export function openLinearTab(issue) {
  if (!issue?.identifier) return;
  const name = `${issue.identifier}${issue.title ? ` · ${String(issue.title).slice(0, 22)}` : ""}`;
  openTab(linearTabs, (spaceId) => linearTabKey(spaceId, issue.identifier), "linear-view", name,
    (n) => n === name || n.startsWith(`${issue.identifier} ·`), {
      identifier: issue.identifier,
      title: issue.title || "",
      url: issue.url || "",
      team: issue.team || "",
      state: issue.state || "",
      stateType: issue.stateType || "",
      priority: issue.priority || 0,
      assignee: issue.assignee || "",
      branchName: issue.branchName || "",
    });
}
