// How spaces and agents are described, in the list and in the rail.

import { svg, image } from "gpui-kit";
import { normPath } from "./icons.js";

const firstPanes = new WeakMap(); // a panes() result -> tab -> its first pane with a folder

// Where a space is now: its first terminal's live folder, else where it was made.
// `ps`: panes(), read once by the caller (each read copies every pane).
export function place(s, ps) {
  let byTab = firstPanes.get(ps);
  if (!byTab) {
    firstPanes.set(ps, byTab = new Map());
    ps.forEach((p, i) => { if (p.cwd && !byTab.has(p.tab)) byTab.set(p.tab, { i, cwd: p.cwd }); });
  }
  let first = null;
  for (const c of s.tabs ?? []) {
    const p = byTab.get(c.id);
    if (p && (!first || p.i < first.i)) first = p;
  }
  return first?.cwd || s.folder;
}

export const where = (s, ps) => JSON.stringify([s.machine ?? null, normPath(place(s, ps))]);
export const pinKey = (machine, folder) => JSON.stringify([machine ?? null, normPath(folder)]);
export const shortAddress = (addr) => (addr && addr.includes("/") ? addr.slice(addr.indexOf("/") + 1) : (addr ?? ""));
export const RAIL_SAYS = { working: "working", blocked: "needs you", done: "done", idle: "idle" };

export function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

export function kidStatus(k, listed) {
  if (k.kind === "record") return k.status === "error" ? "blocked" : k.status;
  if (listed.has(k.address)) return listed.get(k.address);
  const s = k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
}

export function recordTooltip(k, st) {
  return [k.name, k.detail, k.progress != null ? `${k.progress}%` : null, RAIL_SAYS[st] ?? st].filter(Boolean).join(" · ");
}

export function agentProgramIcon(p, size, color, dimColor) {
  if (!p?.icon) return svg("mods/workspace-chrome/layers.svg").size(12).flex_none().text_color(dimColor);
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

const ghPrIndexCache = new WeakMap();

function getGhPrIndex(gh) {
  let idx = ghPrIndexCache.get(gh);
  if (idx) return idx;
  const byRepo = new Map();
  for (const [repoPath, entry] of Object.entries(gh.repos ?? {})) {
    const m = new Map();
    for (const p of entry?.prs ?? []) {
      if (p?.branch && !m.has(p.branch) && (!repoPath || p.repo === repoPath)) m.set(p.branch, p);
    }
    byRepo.set(repoPath, m);
  }
  const fallback = new Map();
  for (const p of gh.prs ?? []) {
    if (p?.branch && !fallback.has(p.branch)) fallback.set(p.branch, p);
  }
  idx = { byRepo, fallback };
  ghPrIndexCache.set(gh, idx);
  return idx;
}

export function spacePullRequest(w, g, gh) {
  if (!gh || !g?.branch) return null;
  const repoPath = gh.spaceRepos?.[w.id];
  const idx = getGhPrIndex(gh);
  const byRepo = repoPath ? idx.byRepo.get(repoPath) : null;
  if (byRepo && byRepo.size > 0) return byRepo.get(g.branch) ?? null;
  const pr = idx.fallback.get(g.branch) ?? null;
  if (pr && (!repoPath || pr.repo === repoPath)) return pr;
  if (!repoPath) return null;
  const prs = gh.prs || [];
  return prs.find((p) => p.branch === g.branch && p.repo === repoPath) ?? null;
}

export function prLook(pr, t) {
  if (pr.draft) return { icon: "assets/octicons/git-pull-request-draft.svg", color: t.dim, label: "draft" };
  if (pr.ci === "fail") return { icon: "assets/octicons/git-pull-request.svg", color: t.ansi1, label: "checks failed" };
  if (pr.review === "CHANGES_REQUESTED") return { icon: "assets/octicons/git-pull-request.svg", color: t.ansi3, label: "changes requested" };
  return { icon: "assets/octicons/git-pull-request.svg", color: t.ansi2, label: "open" };
}

export function sameAgentOver(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind && a.address === b.address && a.space === b.space && a.pinned === b.pinned && a.after === b.after;
}
