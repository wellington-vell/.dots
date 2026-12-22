// Terminal link handler: Ctrl-clicking a GitHub issue or PR URL opens it inside Herdr's github-view.
import { shared } from "herdr";
import { openGhTab } from "./lib/issue-tabs.js";

const GH_URL = /^https?:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/(issues|pull)\/(\d+)/i;

export function handleLink(click) {
  const url = click?.link?.kind === "url" ? String(click.link.url || "") : "";
  const m = url.match(GH_URL);
  if (!m) return "pass";

  const repoName = m[1];
  const kind = m[2].toLowerCase() === "pull" ? "pr" : "issue";
  const number = Number(m[3]);
  if (!Number.isFinite(number) || number <= 0) return "pass";

  const gh = shared("hub.github") ?? {};
  let repo = null;
  let title = `${repoName}#${number}`;

  for (const entry of Object.values(gh.repos ?? {})) {
    if (!entry?.name || entry.name.toLowerCase() !== repoName.toLowerCase()) continue;
    repo = entry.repo ?? null;
    const list = kind === "pr" ? (entry.prs ?? []) : (entry.issues ?? []);
    const hit = list.find((x) => Number(x?.number) === number);
    if (hit?.title) title = hit.title;
    break;
  }

  openGhTab(kind, {
    repoName,
    repo,
    number,
    title,
    url: `https://github.com/${repoName}/${kind === "pr" ? "pull" : "issues"}/${number}`,
  });
  return "handled";
}
