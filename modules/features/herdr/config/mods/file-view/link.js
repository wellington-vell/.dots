// Terminal link handler: Ctrl-clicking a Markdown or HTML file path opens it inside Herdr's file-view tab.
import { exec, home, spaces } from "herdr";
import { normPath, openViewerTab } from "./lib/viewer-tabs.js";

const VIEWABLE_EXT_RE = /\.(?:md|markdown|mdx|html?)$/i;

function resolvePath(raw, cwd) {
  let p = String(raw || "").trim();
  if (!p) return null;
  if (p.startsWith("file://")) {
    p = p.replace(/^file:\/\/(?:localhost)?/i, "");
    try { p = decodeURIComponent(p); } catch {}
  }
  if (p === "~") p = home();
  else if (p.startsWith("~/")) p = `${home()}/${p.slice(2)}`;
  else if (!p.startsWith("/")) {
    if (!cwd) return null;
    p = `${String(cwd).replace(/\/+$/, "")}/${p}`;
  }
  return normPath(p);
}

function splitRootAndRel(absPath, spaceFolder) {
  const folder = spaceFolder ? normPath(spaceFolder) : "";
  if (folder && folder !== "/" && absPath.startsWith(folder + "/")) {
    return { root: folder, rel: absPath.slice(folder.length + 1) };
  }
  const idx = absPath.lastIndexOf("/");
  if (idx <= 0) return { root: "/", rel: absPath.replace(/^\/+/, "") };
  return { root: absPath.slice(0, idx), rel: absPath.slice(idx + 1) };
}

export async function handleLink(click) {
  if (click?.link?.kind !== "file") return "pass";

  const candidate = click.link.path || String(click.link.raw || "").replace(/(?:#L\d+(?:-\d+)?|:\d+(?::\d+|-\d+)?)$/i, "");
  if (!candidate || !VIEWABLE_EXT_RE.test(String(candidate))) return "pass";

  const machine = click.source?.machine ?? null;
  const abs = resolvePath(candidate, click.source?.cwd);
  if (!abs) return "pass";

  if (!machine) {
    const res = await exec("test", ["-f", abs], { timeout: 2000 }).catch(() => null);
    if (res?.code !== 0) return "pass";
  }

  const space = spaces().find((s) => (click.source?.space ? s.id === click.source.space : s.active));
  const { root, rel } = splitRootAndRel(abs, space?.folder);
  const name = abs.split("/").pop() || rel;
  const line = typeof click.link.line === "number" && click.link.line > 0 ? click.link.line : null;

  await openViewerTab(
    name,
    {
      kind: "file",
      root,
      path: rel,
      on: machine,
      ...(line ? { line } : {}),
    },
    {
      space: space?.id,
      ...(line ? { jump: { line } } : {}),
    },
  );
  return "handled";
}
