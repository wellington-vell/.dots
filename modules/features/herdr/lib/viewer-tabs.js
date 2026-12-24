// Canonical file-view dialog opener (shared across files-panel, changes-panel,
// quick-open, search-panel, github-view, and file-view).
//
// Files, Markdown, HTML, diffs, and commits open in a centered dialog overlay
// (matching pr-autoreview) so reading/inspecting them never clutters the tab bar.

import { spaces, openOverlay, setShared } from "herdr";

const VIEWER_OVERLAY = { kind: "dialog", width: 0.86, height: 0.88 };

export function normPath(p) {
  const str = String(p || "");
  if (!str) return "";
  const abs = str.startsWith("/");
  const parts = [];
  for (const part of str.split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return (abs ? "/" : "") + parts.join("/");
}

export function viewerResourceKey(spaceId, p) {
  if (!p) return null;
  const sid = spaceId ?? "";
  const on = p.on ?? "";
  if (p.kind === "commit") {
    const scope = p.root ? normPath(p.root) : String(p.repoName || "").toLowerCase();
    if (!scope || !p.fullHash) return null;
    return `${sid}:commit:${on}:${scope}:${p.fullHash}`;
  }
  if (!p.root) return null;
  const root = normPath(p.root);
  const rel = normPath(p.path || "");
  if (p.kind === "diff") return `${sid}:diff:${on}:${root}:${rel}:${p.staged ? 1 : 0}`;
  return `${sid}:file:${on}:${root}:${rel}`;
}

export async function hydrateViewerTabs() {
  return {};
}

export async function openViewerTab(name, viewerProps, options = {}) {
  const space = spaces().find((s) => (options.space ? s.id === options.space : s.active));
  const spaceId = space?.id ?? options.space ?? null;
  const fullProps = { ...viewerProps, ...(spaceId ? { space: spaceId } : {}), ...(name ? { title: viewerProps?.title || name } : {}) };
  const key = viewerResourceKey(spaceId ?? "", fullProps);
  if (!key) return null;

  if (options.jump) {
    setShared("hub.viewer.jump", { key, ...options.jump, ts: Date.now() });
  }

  return openOverlay({
    mod: "file-view",
    ...VIEWER_OVERLAY,
    props: fullProps,
  });
}
