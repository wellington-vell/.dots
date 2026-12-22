// Terminal link handler: Ctrl-clicking a Linear issue URL opens it inside Herdr's linear-view.
import { shared } from "herdr";
import { openLinearTab } from "./lib/issue-tabs.js";

const LINEAR_URL = /^https?:\/\/linear\.app\/[^/\s]+\/issue\/([A-Za-z][A-Za-z0-9]*-\d+)/i;

export function handleLink(click) {
  const url = click?.link?.kind === "url" ? String(click.link.url || "") : "";
  const m = url.match(LINEAR_URL);
  if (!m) return "pass";

  const identifier = m[1].toUpperCase();
  const cached = (shared("hub.linear")?.issues ?? []).find(
    (i) => String(i?.identifier || "").toUpperCase() === identifier,
  );
  openLinearTab(cached ? { ...cached, url: cached.url || url } : { identifier, url });
  return "handled";
}
