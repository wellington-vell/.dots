// Terminal link handler: Ctrl-clicking a GitHub issue or PR URL opens it inside Herdr's github-view.
// Resolves titles (including closed/merged historical items) from the local SQLite cache first.
import { shared } from "herdr";
import { openGhTab } from "./lib/issue-tabs.js";
import { ghCacheGet } from "./lib/gh-cache.js";

const GH_URL = /^https?:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/(issues|pull)\/(\d+)/i;

export async function handleLink(click) {
  const url = click?.link?.kind === "url" ? String(click.link.url || "") : "";
  const m = url.match(GH_URL);
  if (!m) return "pass";

  const repoName = m[1];
  let kind = m[2].toLowerCase() === "pull" ? "pr" : "issue";
  const number = Number(m[3]);
  if (!Number.isFinite(number) || number <= 0) return "pass";

  const gh = shared("hub.github") ?? {};
  let repo = null;
  let title = "";

  for (const entry of Object.values(gh.repos ?? {})) {
    if (!entry?.name || entry.name.toLowerCase() !== repoName.toLowerCase()) continue;
    repo = entry.repo ?? null;
    const list = kind === "pr" ? (entry.prs ?? []) : (entry.issues ?? []);
    const hit = list.find((x) => Number(x?.number) === number);
    if (hit?.title) title = hit.title;
    break;
  }

  if (!title) {
    const cached = await ghCacheGet(repoName, number, { cwd: repo || undefined }).catch(() => null);
    if (cached?.ok && cached.found && cached.item) {
      if (cached.item.title) title = cached.item.title;
      if (cached.item.kind === "pr" || cached.item.kind === "issue") kind = cached.item.kind;
    }
  }

  openGhTab(kind, {
    repoName,
    repo,
    number,
    title: title || `${repoName}#${number}`,
    url: `https://github.com/${repoName}/${kind === "pr" ? "pull" : "issues"}/${number}`,
  });
  return "handled";
}
