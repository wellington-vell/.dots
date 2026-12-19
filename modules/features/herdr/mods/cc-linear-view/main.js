// Full-tab Linear Issue viewer with a Linear-native UI:
// - Neutral obsidian/charcoal Linear palette + Linear indigo accent (dark & light)
// - Minimal single-row breadcrumb bar (Team › Parent › Identifier)
// - Two-column layout: borderless document-style title & description + threaded Activity comments
//   on the left, and a dedicated Properties inspector sidebar on the right
// - Reuses only the low-level rendering primitives (markdown, media, highlight, diagrams, lightbox).

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, exec, theme, settings, props, checking, run, openOverlay, nextCommand } from "herdr";
import { parseRichBody, fetchMedia, fetchAvatar, prepareVideoClip } from "./media.js";
import { renderMarkdownBlocks, renderInlineText, prewarmBlocks, estimateBlocksHeight } from "./markdown.js";
import { highlightCode, highlightKey } from "./highlight.js";
import { renderMermaidDiagram, mermaidKey } from "./diagrams.js";
import Lightbox from "./lightbox.js";

const linearTabs = globalThis[Symbol.for("herdr.linearTabs.v1")] ??= new Map();
const ghTabs = globalThis[Symbol.for("herdr.ghTabs.v1")] ??= new Map();
const linearCompare = globalThis[Symbol.for("herdr.linearComparePick.v1")] ??= { pick: null };
const linearExpandedComments = globalThis[Symbol.for("herdr.linearExpandedComments.v1")] ??= new Map();

const ICON = {
  copy: "mods/cc-gh-view/icons/copy.svg",
  check: "mods/cc-gh-view/icons/check.svg",
  external: "mods/cc-gh-view/icons/link-external.svg",
  issueOpen: "mods/cc-gh-view/icons/issue-opened.svg",
  prOpen: "mods/cc-gh-view/icons/git-pull-request.svg",
  branch: "mods/workspace-chrome/git-branch.svg",
};

// Linear color tokens (Obsidian Dark & Crisp Neutral Light) — distinct from GitHub Primer.
function isLightHex(hex) {
  const m = String(hex || "").match(/^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i);
  if (!m) return false;
  const r = parseInt(m[1], 16), g = parseInt(m[2], 16), b = parseInt(m[3], 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) > 150;
}

const LINEAR_DARK = {
  isLight: false,
  canvas: "#0f1012",
  sidebar: "#121316",
  surface: "#16171b",
  surfaceAlt: "#141519",
  raised: "#1e2025",
  hover: "#24262c",
  border: "#2c2e35",
  borderMuted: "#24262c",
  borderSubtle: "#1f2127",
  fg: "#d8dce3",
  fgStrong: "#f4f5f8",
  fgMuted: "#8a8f98",
  fgSubtle: "#62666f",
  link: "#7c86f5",
  linkHover: "#979ff9",
  codeBg: "#1f2128",
  codeBlockBg: "#141519",
  branchBg: "#5e6ad222",
  branchFg: "#8f98f8",
  accent: "#5e6ad2",
  accentSoft: "#5e6ad224",
  accentFg: "#ffffff",
  openBg: "#4cb782",
  openFg: "#ffffff",
  openIcon: "#4cb782",
  mergedIcon: "#8b7cf6",
  closedIcon: "#e5534b",
  draftIcon: "#8a8f98",
  addFg: "#4cb782",
  addBg: "#4cb78222",
  delFg: "#e5534b",
  delBg: "#e5534b22",
  warnFg: "#f2994a",
  warnBg: "#f2994a22",
  urgentFg: "#eb5757",
  urgentBg: "#eb575722",
  batTheme: "TwoDark",
};

const LINEAR_LIGHT = {
  isLight: true,
  canvas: "#ffffff",
  sidebar: "#fafafa",
  surface: "#f7f8f9",
  surfaceAlt: "#f4f5f7",
  raised: "#eff0f3",
  hover: "#e9eaee",
  border: "#dfe1e6",
  borderMuted: "#e6e8ec",
  borderSubtle: "#eceef2",
  fg: "#282a30",
  fgStrong: "#111215",
  fgMuted: "#5e626d",
  fgSubtle: "#8a8f98",
  link: "#5e6ad2",
  linkHover: "#4854c5",
  codeBg: "#f1f2f5",
  codeBlockBg: "#f7f8fa",
  branchBg: "#5e6ad218",
  branchFg: "#4854c5",
  accent: "#5e6ad2",
  accentSoft: "#5e6ad218",
  accentFg: "#ffffff",
  openBg: "#26a269",
  openFg: "#ffffff",
  openIcon: "#26a269",
  mergedIcon: "#6c5ce7",
  closedIcon: "#d63031",
  draftIcon: "#6c707a",
  addFg: "#26a269",
  addBg: "#26a2691a",
  delFg: "#d63031",
  delBg: "#d630311a",
  warnFg: "#c96f16",
  warnBg: "#f2994a1f",
  urgentFg: "#d63031",
  urgentBg: "#d630311a",
  batTheme: "GitHub",
};

function linearTheme(herdrTheme) {
  return isLightHex(herdrTheme?.background) ? LINEAR_LIGHT : LINEAR_DARK;
}

const LINEAR_ISSUE_QUERY = `query($id: String!, $after: String) {
  issue(id: $id) {
    id identifier title url branchName description priority priorityLabel
    createdAt updatedAt dueDate estimate
    team { id name key color }
    state { id name type color }
    creator { name displayName avatarUrl }
    assignee { name displayName avatarUrl }
    labels { nodes { id name color } }
    project { name color }
    cycle { name number }
    parent { identifier title url state { name type color } }
    children(first: 50) {
      nodes {
        identifier title url priority priorityLabel
        state { name type color }
        assignee { name displayName }
      }
    }
    attachments(first: 50) {
      nodes { id title subtitle url sourceType }
    }
    comments(first: 250, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id body createdAt updatedAt
        user { name displayName avatarUrl }
        externalUser { name avatarUrl }
        parent { id }
        reactions { id emoji user { name } }
      }
    }
  }
}`;

const UPDATE_ISSUE_DESC_MUTATION = `mutation($id: String!, $description: String!) {
  issueUpdate(id: $id, input: { description: $description }) { success }
}`;

const UPDATE_COMMENT_BODY_MUTATION = `mutation($id: String!, $body: String!) {
  commentUpdate(id: $id, input: { body: $body }) { success }
}`;

const PRIORITY_META = {
  0: { label: "No priority", bars: 0 },
  1: { label: "Urgent", urgent: true },
  2: { label: "High", bars: 3 },
  3: { label: "Medium", bars: 2 },
  4: { label: "Low", bars: 1 },
};

function cleanImageLabel(alt, headerLabel, url) {
  const a = String(alt || "").trim();
  const h = String(headerLabel || "").trim();
  const genericAlt = !a || /^(image|screenshot|img|capture|foto|photo|screen\s*shot.*)$/i.test(a);
  if (h && genericAlt) return h;
  if (h && a && h.toLowerCase() !== a.toLowerCase()) return `${h} — ${a}`;
  if (a) return a;
  if (h) return h;
  const raw = String(url || "").split("?")[0].split("/").pop() || "";
  if (!raw || raw.length > 44) return "";
  try { return decodeURIComponent(raw); } catch { return raw; }
}

function linearTabKey(spaceId, identifier) {
  if (!identifier) return null;
  return `${spaceId}:${String(identifier).toUpperCase()}`;
}

function ago(isoOrMs) {
  const ms = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs || "");
  if (!ms) return "";
  const m = Math.floor((Date.now() - ms) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  if (m < 1440) return `${Math.floor(m / 60)}h ago`;
  return `${Math.floor(m / 1440)}d ago`;
}

function fmtDur(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60), r = s % 60;
  return `${m}:${String(r).padStart(2, "0")}`;
}

function normalizeHex(color) {
  const c = String(color || "").trim();
  if (/^#[0-9a-f]{6}$/i.test(c)) return c;
  if (/^[0-9a-f]{6}$/i.test(c)) return `#${c}`;
  return null;
}

function linkOf(issue, allPanes, allSpaces) {
  if (!issue?.identifier) return null;
  const id = issue.identifier.toLowerCase();
  const pane = allPanes.find((p) => p.branch && (p.branch === issue.branchName || p.branch.toLowerCase().includes(id)));
  if (!pane) return null;
  const space = allSpaces.find((s) => s.tabs.some((t) => t.id === pane.tab));
  const tab = space?.tabs.find((t) => t.id === pane.tab);
  return space && tab ? { space, tab, branch: pane.branch } : null;
}

// Convert Linear's collapsible sections (`+++ [Title]\n...\n+++`) into HTML <details>
// outside fenced code blocks so markdown.js renders them interactively.
function preprocessLinearMarkdown(md) {
  const src = String(md || "");
  if (!src.includes("+++")) return src;
  const lines = src.split("\n");
  const out = [];
  let inFence = false;
  let fenceChar = "";
  let inSection = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceM = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceM) {
      if (!inFence) { inFence = true; fenceChar = fenceM[1][0]; }
      else if (fenceM[1][0] === fenceChar) { inFence = false; fenceChar = ""; }
      out.push(line);
      continue;
    }
    if (!inFence) {
      const openM = line.match(/^\s*\+\+\+\s+\[(.+?)\]\s*$/);
      if (openM && !inSection) {
        inSection = true;
        out.push(`<details><summary>${openM[1]}</summary>`);
        continue;
      }
      if (/^\s*\+\+\+\s*$/.test(line) && inSection) {
        inSection = false;
        out.push("</details>");
        continue;
      }
    }
    out.push(line);
  }
  if (inSection) out.push("</details>");
  return out.join("\n");
}

function openExternalUrl(url) {
  if (url) exec("xdg-open", [url]);
}

function openLinearIssueTab(issue) {
  if (!issue?.identifier) return;
  const space = spaces().find((s) => s.active);
  const spaceTabs = space?.tabs ?? [];
  const key = linearTabKey(space?.id ?? "", issue.identifier);
  const existingId = key ? linearTabs.get(key) : null;
  if (existingId && spaceTabs.some((t) => t.id === existingId)) {
    run("tab.select", { id: existingId });
    return;
  }
  const titlePart = issue.title ? ` · ${String(issue.title).slice(0, 22)}` : "";
  const name = `${issue.identifier}${titlePart}`;
  const allPanes = panes();
  const byName = spaceTabs.find((t) => (t.name === name || t.name.startsWith(`${issue.identifier} ·`)) && allPanes.some((p) => p.tab === t.id && p.mod === "cc-linear-view"));
  if (byName) {
    if (key) linearTabs.set(key, byName.id);
    run("tab.select", { id: byName.id });
    return;
  }
  run("tab.new", {
    name,
    space: space?.id,
    mod: "cc-linear-view",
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

function openGhTabFromUrl(url, fallbackTitle = "") {
  const m = String(url || "").match(/^https?:\/\/github\.com\/([^/]+\/[^/]+)\/(pull|issues)\/(\d+)(?:[/?#].*)?$/i);
  if (!m) return false;
  const repoName = m[1];
  const kind = m[2].toLowerCase() === "pull" ? "pr" : "issue";
  const number = Number(m[3]);
  const space = spaces().find((s) => s.active);
  const spaceTabs = space?.tabs ?? [];
  const tabKey = `${space?.id ?? ""}:${repoName}:${kind}:${number}`;
  const existingId = ghTabs.get(tabKey);
  if (existingId && spaceTabs.some((t) => t.id === existingId)) {
    run("tab.select", { id: existingId });
    return true;
  }
  const cleanTitle = fallbackTitle || `${repoName}#${number}`;
  const name = `#${number} · ${String(cleanTitle).slice(0, 22)}`;
  const allPanes = panes();
  const byName = spaceTabs.find((t) => t.name === name && allPanes.some((p) => p.tab === t.id && p.mod === "cc-gh-view"));
  if (byName) {
    ghTabs.set(tabKey, byName.id);
    run("tab.select", { id: byName.id });
    return true;
  }
  run("tab.new", {
    name,
    space: space?.id,
    mod: "cc-gh-view",
    props: { kind, repo: null, repoName, number, title: cleanTitle, url },
  });
  return true;
}

function openSmartUrl(url, titleHint = "") {
  if (!url) return;
  const linM = String(url).match(/^https?:\/\/linear\.app\/[^/]+\/issue\/([A-Z][A-Z0-9]*-\d+)(?:\/[^\s#?]*)?/i);
  if (linM) {
    openLinearIssueTab({ identifier: linM[1].toUpperCase(), title: titleHint, url });
    return;
  }
  if (openGhTabFromUrl(url, titleHint)) return;
  openExternalUrl(url);
}

function groupReactions(reactions) {
  const counts = new Map();
  for (const r of reactions ?? []) {
    if (!r?.emoji) continue;
    const prev = counts.get(r.emoji) ?? { emoji: r.emoji, count: 0, users: [] };
    prev.count += 1;
    if (r.user?.name) prev.users.push(r.user.name);
    counts.set(r.emoji, prev);
  }
  return [...counts.values()];
}

function formatDueDate(dueDate, stateType) {
  if (!dueDate) return null;
  const m = String(dueDate).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return { text: String(dueDate), overdue: false };
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const y = Number(m[1]), mo = Number(m[2]) - 1, d = Number(m[3]);
  const done = stateType === "completed" || stateType === "canceled";
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const due = new Date(y, mo, d);
  const overdue = !done && due.getTime() < today.getTime();
  return { text: `${months[mo] ?? m[2]} ${d}, ${y}`, overdue };
}

function stateGlyph(state, ln, size = 13) {
  const hex = normalizeHex(state?.color) || (
    state?.type === "completed" ? ln.accent
      : state?.type === "canceled" ? ln.fgSubtle
        : state?.type === "started" ? "#f2c94c"
          : ln.fgMuted
  );
  const type = state?.type || "";
  if (type === "completed") {
    return div().flex_none().size(size).rounded(size).bg(hex)
      .flex().items_center().justify_center()
      .child(svg(ICON.check).size(Math.max(8, size - 4)).text_color("#ffffff"));
  }
  if (type === "canceled") {
    return div().flex_none().size(size).rounded(size).border(1.5).border_color(hex)
      .flex().items_center().justify_center()
      .text_size(9).font_bold().text_color(hex).child("×");
  }
  if (type === "started") {
    return div().flex_none().size(size).rounded(size).border(1.5).border_color(hex)
      .flex().items_center().justify_center()
      .child(div().size(Math.max(5, Math.round(size * 0.48))).rounded(size).bg(hex));
  }
  if (type === "backlog") {
    return div().flex_none().size(size).rounded(size).border_1().border_color(hex).opacity(0.75);
  }
  return div().flex_none().size(size).rounded(size).border(1.5).border_color(hex);
}

function priorityIcon(priority, ln) {
  const meta = PRIORITY_META[priority] ?? PRIORITY_META[0];
  if (meta.urgent) {
    return div().flex_none().size(14).rounded(3).bg(ln.urgentFg)
      .flex().items_center().justify_center()
      .text_size(10).font_bold().text_color("#ffffff").child("!");
  }
  const bars = meta.bars ?? 0;
  const activeColor = priority === 2 ? ln.warnFg : priority === 3 ? ln.fg : ln.fgMuted;
  return h_flex().flex_none().h(12).gap(1.5).items_end()
    .child(div().w(2.5).h(4).rounded(1).bg(bars >= 1 ? activeColor : ln.border))
    .child(div().w(2.5).h(7).rounded(1).bg(bars >= 2 ? activeColor : ln.border))
    .child(div().w(2.5).h(10).rounded(1).bg(bars >= 3 ? activeColor : ln.border));
}

export default class LinearView extends View {
  init(initialProps, cx) {
    this.p = initialProps ?? props() ?? {};
    if (this.p?.role === "lightbox") {
      this.lightbox = new Lightbox();
      this.lightbox.init(this.p, cx);
      return;
    }
    this.lightbox = null;
    this.handle = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.sideScroll = ScrollHandle.new();
    this.width = 960;
    this.loading = false;
    this.error = null;
    this.issue = null;
    this.bodyParsed = { blocks: [], mediaList: [], htmlLinks: new Map() };
    this.comments = [];
    this.media = new Map();
    this.avatars = new Map();
    this.playing = new Set();
    this.ended = new Set();
    this.looping = new Set();
    this.playStarted = new Map();
    this.converting = new Set();
    this._imgDownAlt = false;
    this.openDetails = new Map();
    this.expandedCode = new Set();
    this.wrappedCode = new Set();
    this.mermaidSourceMode = new Set();
    this.copiedKey = null;
    this.taskError = null;
    this._hiRequested = new Set();
    this._mmdRequested = new Set();
    this.registerTab();
    if (checking()) return;
    cx.timer.every(120, (cx) => {
      if (this.playing.size === 0) return;
      const now = Date.now();
      for (const url of [...this.playing]) {
        const m = this.media.get(url)?.data;
        const clipDur = Math.min(m?.duration || 0, 60);
        const started = this.playStarted.get(url) ?? 0;
        if (clipDur > 0 && started > 0 && (now - started) / 1000 >= clipDur) {
          if (this.looping.has(url)) {
            this.restartVideo(url, m, cx);
          } else {
            this.playing.delete(url);
            this.playStarted.delete(url);
            this.ended.add(url);
          }
        }
      }
      cx.notify();
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "focus") this.handle.focus();
      }
    });
    this.load(cx);
  }

  close() {
    this.scroll?.release();
    this.sideScroll?.release();
  }

  registerTab() {
    const space = spaces().find((s) => s.active);
    const activeTab = space?.tabs?.find((t) => t.active);
    const k = linearTabKey(space?.id ?? "", this.p?.identifier);
    if (k && activeTab && panes().some((pn) => pn.tab === activeTab.id && pn.mod === "cc-linear-view")) {
      linearTabs.set(k, activeTab.id);
    }
  }

  copyWithFeedback(key, text, cx) {
    if (!text) return;
    cx.write_to_clipboard(String(text));
    this.copiedKey = key;
    cx.notify();
    cx.timer.after(1500, (cx) => {
      if (this.copiedKey === key) {
        this.copiedKey = null;
        cx.notify();
      }
    });
  }

  requestHighlight(code, lang, batTheme, cx) {
    const key = highlightKey(code, lang, batTheme);
    if (this._hiRequested.has(key)) return;
    this._hiRequested.add(key);
    const seq = this.seq;
    cx.spawn(async (cx) => {
      const res = await highlightCode(code, lang, batTheme);
      if (res && this.seq === seq) cx.notify();
    });
  }

  requestMermaid(code, isLight, cx) {
    const key = mermaidKey(code, isLight);
    if (this._mmdRequested.has(key)) return;
    this._mmdRequested.add(key);
    const seq = this.seq;
    cx.spawn(async (cx) => {
      const res = await renderMermaidDiagram(code, isLight);
      if (res && this.seq === seq) cx.notify();
    });
  }

  toggleTaskCheckbox(target, markerOffset, nextChecked, cx) {
    if (!target || typeof target.getBody !== "function" || !target.id) return;
    const prevBody = target.getBody();
    if (preprocessLinearMarkdown(prevBody) !== prevBody) return;
    if (typeof prevBody !== "string" || markerOffset < 0 || markerOffset >= prevBody.length) return;
    const curChar = prevBody[markerOffset];
    if (curChar !== " " && curChar !== "x" && curChar !== "X") return;

    const nextBody = prevBody.slice(0, markerOffset) + (nextChecked ? "x" : " ") + prevBody.slice(markerOffset + 1);
    const prevParsed = target.getParsed();
    const nextParsed = parseRichBody(nextBody, "", "");
    prewarmBlocks(nextParsed.blocks, this.makeLinkCtx(nextParsed));

    target.setBody(nextBody, nextParsed);
    this.taskError = null;
    cx.notify();

    const seq = this.seq;
    const isComment = target.kind === "comment";
    const mutation = isComment ? UPDATE_COMMENT_BODY_MUTATION : UPDATE_ISSUE_DESC_MUTATION;
    const vars = isComment ? { id: target.id, body: nextBody } : { id: target.id, description: nextBody };
    cx.spawn(async (cx) => {
      const res = await exec("linear", [
        "api", "--no-input", "--variables-json", JSON.stringify(vars), mutation,
      ], { timeout: 20_000 }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      if (this.seq !== seq) return;
      let ok = Boolean(res && res.code === 0);
      let errMsg = (res?.stderr || res?.stdout || "Linear API error").trim().split("\n")[0];
      if (ok) {
        try {
          const parsed = JSON.parse(res.stdout || "{}");
          if (parsed?.errors?.length) {
            ok = false;
            errMsg = String(parsed.errors[0]?.message || "Linear API error").split("\n")[0];
          }
        } catch {}
      }
      if (!ok) {
        target.setBody(prevBody, prevParsed);
        this.taskError = `Couldn't update checkbox: ${errMsg.slice(0, 120)}`;
        cx.notify();
        cx.timer.after(4500, (cx2) => {
          this.taskError = null;
          cx2.notify();
        });
      }
    });
  }

  toggleDetails(detKey, defaultOpen, cx, innerBlocks = null) {
    const cur = this.openDetails.has(detKey) ? this.openDetails.get(detKey) : Boolean(defaultOpen);
    const next = !cur;
    this.openDetails.set(detKey, next);
    if (next && innerBlocks?.length) {
      const ln = linearTheme(theme());
      const walk = (bs) => {
        for (const b of bs ?? []) {
          if (b.type === "code" && b.lang) this.requestHighlight(b.code, b.lang, ln.batTheme, cx);
          else if (b.type === "mermaid") this.requestMermaid(b.code, ln.isLight, cx);
          else if (b.type === "blockquote") walk(b.blocks);
          else if (b.type === "list") for (const it of b.items ?? []) walk(it.children);
        }
      };
      walk(innerBlocks);
    }
    cx.notify();
  }

  load(cx) {
    const id = this.p?.identifier;
    if (!id) return;
    this.loading = true;
    this.error = null;
    const seq = (this.seq = (this.seq ?? 0) + 1);
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const tokenPromise = exec("linear", ["auth", "token", "--no-input"], { timeout: 10_000 }).catch(() => null);
        let issue = null;
        const commentById = new Map();
        let after = null;
        for (let page = 0; page < 10; page++) {
          const vars = after ? { id, after } : { id };
          const r = await exec("linear", [
            "api", "--no-input", "--variables-json", JSON.stringify(vars), LINEAR_ISSUE_QUERY,
          ], { timeout: 30_000 });
          if (this.seq !== seq) return;
          if (r.code === 4) throw new Error("Linear CLI not authenticated — run `linear auth login`");
          if (r.code !== 0) throw new Error((r.stderr || r.stdout || `linear exited ${r.code}`).trim().split("\n")[0].slice(0, 180));
          const parsed = JSON.parse(r.stdout || "{}");
          if (parsed?.errors?.length) throw new Error(String(parsed.errors[0]?.message || "Linear API error").split("\n")[0].slice(0, 180));
          const node = parsed?.data?.issue;
          if (!node) throw new Error(`Issue ${id} not found`);
          if (page === 0) issue = node;
          const conn = node.comments ?? {};
          for (const c of conn.nodes ?? []) {
            if (c?.id) commentById.set(c.id, c);
          }
          if (!conn.pageInfo?.hasNextPage || !conn.pageInfo?.endCursor) break;
          after = conn.pageInfo.endCursor;
        }
        const tokenRes = await tokenPromise;
        if (this.seq !== seq) return;
        const token = tokenRes?.code === 0 ? tokenRes.stdout.trim() : "";

        const ln = linearTheme(theme());
        const allMedia = new Map();
        const avatarUrls = new Set();
        const codeQueue = [];
        const codeSeen = new Set();
        const mermaidQueue = [];
        const mermaidSeen = new Set();

        const addMedia = (list) => {
          for (const m of list ?? []) {
            if (m?.url && !allMedia.has(m.url)) allMedia.set(m.url, m);
          }
        };
        const collectCode = (blocks) => {
          for (const b of blocks ?? []) {
            if (b.type === "code" && b.lang) {
              const k = highlightKey(b.code, b.lang, ln.batTheme);
              if (!codeSeen.has(k)) { codeSeen.add(k); codeQueue.push({ code: b.code, lang: b.lang }); }
            } else if (b.type === "mermaid" && b.code) {
              const k = mermaidKey(b.code, ln.isLight);
              if (!mermaidSeen.has(k)) { mermaidSeen.add(k); mermaidQueue.push(b.code); }
            } else if (b.type === "blockquote") {
              collectCode(b.blocks);
            } else if (b.type === "details" && b.open) {
              collectCode(b.blocks);
            } else if (b.type === "list") {
              for (const li of b.items ?? []) collectCode(li.children);
            }
          }
        };

        if (issue.creator?.avatarUrl) avatarUrls.add(issue.creator.avatarUrl);
        if (issue.assignee?.avatarUrl) avatarUrls.add(issue.assignee.avatarUrl);

        const rawDesc = issue.description ?? "";
        const bodyParsed = parseRichBody(preprocessLinearMarkdown(rawDesc), "", "");
        addMedia(bodyParsed.mediaList);

        const rawComments = [...commentById.values()].sort((a, b) =>
          String(a.createdAt || "").localeCompare(String(b.createdAt || ""))
        );
        const mappedComments = rawComments.map((c) => {
          const author = c.user?.name || c.user?.displayName || c.externalUser?.name || "Someone";
          const avatarUrl = c.user?.avatarUrl || c.externalUser?.avatarUrl || "";
          if (avatarUrl) avatarUrls.add(avatarUrl);
          const rawBody = c.body ?? "";
          const parsed = parseRichBody(preprocessLinearMarkdown(rawBody), "", "");
          addMedia(parsed.mediaList);
          return {
            id: c.id,
            parentId: c.parent?.id || null,
            author,
            avatarUrl,
            at: c.createdAt,
            rawBody,
            parsed,
            reactions: groupReactions(c.reactions),
            replies: [],
          };
        });

        const byId = new Map(mappedComments.map((c) => [c.id, c]));
        const topLevel = [];
        for (const c of mappedComments) {
          if (c.parentId && byId.has(c.parentId)) {
            byId.get(c.parentId).replies.push(c);
          } else {
            topLevel.push(c);
          }
        }

        this.issue = issue;
        this.bodyParsed = bodyParsed;
        this.comments = topLevel;

        prewarmBlocks(bodyParsed.blocks, this.makeLinkCtx(bodyParsed));
        collectCode(bodyParsed.blocks);
        for (const c of mappedComments) {
          prewarmBlocks(c.parsed.blocks, this.makeLinkCtx(c.parsed));
          collectCode(c.parsed.blocks);
        }

        this.loading = false;
        cx.notify();

        if (mermaidQueue.length) {
          for (const mCode of mermaidQueue) this.requestMermaid(mCode, ln.isLight, cx);
        }

        if (codeQueue.length) {
          cx.spawn(async (cx) => {
            for (const c of codeQueue) {
              if (this.seq !== seq) return;
              const res = await highlightCode(c.code, c.lang, ln.batTheme).catch(() => null);
              if (res && this.seq === seq) cx.notify();
            }
          });
        }

        const avList = [...avatarUrls].filter((u) => !this.avatars.has(u));
        if (avList.length) {
          cx.spawn(async (cx) => {
            await Promise.all(avList.map(async (u) => {
              const rel = await fetchAvatar(u).catch(() => null);
              if (rel && this.seq === seq) {
                this.avatars.set(u, rel);
                cx.notify();
              }
            }));
          });
        }

        const queue = [...allMedia.values()];
        for (const item of queue) {
          if (!this.media.has(item.url)) this.media.set(item.url, { status: "loading" });
        }
        if (queue.length) cx.notify();

        const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
          while (queue.length && this.seq === seq) {
            const item = queue.shift();
            try {
              const data = await fetchMedia(item, token);
              if (this.seq !== seq) return;
              this.media.set(item.url, { status: "ready", data });
              cx.notify();
              if (data.kind === "video" && data.duration > 0 && data.duration <= 60 && !data.clipRel) {
                this.startVideoClip(item.url, data, seq, cx, false);
              }
            } catch (e) {
              if (this.seq !== seq) return;
              this.media.set(item.url, { status: "error", error: String(e?.message ?? e).slice(0, 140) });
              cx.notify();
            }
          }
        });
        await Promise.all(workers);
      } catch (e) {
        if (this.seq === seq) {
          this.error = String(e?.message ?? e);
          this.loading = false;
          cx.notify();
        }
      }
    });
  }

  startVideoClip(url, data, seq, cx, autoPlay = true) {
    if (data.clipRel) {
      if (autoPlay) {
        this.ended.delete(url);
        this.playing.add(url);
        this.playStarted.set(url, Date.now());
      }
      cx.notify();
      return;
    }
    if (this.converting.has(url)) {
      if (autoPlay) this._playAfterConvert = (this._playAfterConvert ?? new Set()).add(url);
      return;
    }
    if (autoPlay) (this._playAfterConvert ??= new Set()).add(url);
    this.converting.add(url);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const updated = await prepareVideoClip(data);
        if (this.seq !== seq) return;
        this.media.set(url, { status: "ready", data: updated });
        if (this._playAfterConvert?.has(url)) {
          this._playAfterConvert.delete(url);
          this.ended.delete(url);
          this.playing.add(url);
          this.playStarted.set(url, Date.now());
        }
      } catch (e) {
        if (this.seq !== seq) return;
        this._playAfterConvert?.delete(url);
        const cur = this.media.get(url);
        if (cur?.data) this.media.set(url, { status: "ready", data: { ...cur.data, clipError: String(e?.message ?? e).slice(0, 120) } });
      } finally {
        this.converting.delete(url);
        cx.notify();
      }
    });
  }

  toggleVideo(url, data, cx) {
    if (this.playing.has(url)) {
      this.playing.delete(url);
      this.playStarted.delete(url);
      cx.notify();
      return;
    }
    this.ended.delete(url);
    this.startVideoClip(url, data, this.seq, cx, true);
  }

  restartVideo(url, data, cx) {
    this.ended.delete(url);
    if (!data?.clipRel) {
      this.startVideoClip(url, data, this.seq, cx, true);
      return;
    }
    this.playing.delete(url);
    this.playStarted.delete(url);
    cx.notify();
    cx.timer.after(40, (cx) => {
      this.ended.delete(url);
      this.playing.add(url);
      this.playStarted.set(url, Date.now());
      cx.notify();
    });
  }

  makeImageEntry(item, m, headerLabel = "") {
    if (m.kind === "video") {
      return {
        kind: "video",
        url: item.url,
        relPath: m.posterRel || m.clipRel,
        posterRel: m.posterRel || null,
        endRel: m.endRel || m.posterRel || null,
        clipRel: m.clipRel || null,
        absPath: m.absPath,
        width: m.width,
        height: m.height,
        duration: m.duration || 0,
        hasAudio: Boolean(m.hasAudio),
        alt: item.alt || "",
        label: cleanImageLabel(item.alt, headerLabel, item.url),
      };
    }
    return {
      kind: "image",
      url: item.url,
      relPath: m.relPath,
      absPath: m.absPath,
      width: m.width,
      height: m.height,
      alt: item.alt || "",
      label: cleanImageLabel(item.alt, headerLabel, item.url),
    };
  }

  collectReadyImages() {
    const out = [];
    const seen = new Set();
    const visitBlocks = (blocks) => {
      for (const b of blocks ?? []) {
        if (b.type === "media") {
          for (const item of b.items ?? []) {
            if (seen.has(item.url)) continue;
            const e = this.media.get(item.url);
            if (e?.status === "ready" && (e.data?.kind === "image" || (e.data?.kind === "video" && (e.data.clipRel || e.data.posterRel)))) {
              seen.add(item.url);
              out.push(this.makeImageEntry(item, e.data, ""));
            }
          }
        } else if (b.type === "media_grid") {
          for (const row of b.rows ?? []) {
            row.forEach((cell, ci) => {
              const hdr = b.headers?.[ci] ?? "";
              for (const item of cell.media ?? []) {
                if (seen.has(item.url)) continue;
                const e = this.media.get(item.url);
                if (e?.status === "ready" && (e.data?.kind === "image" || (e.data?.kind === "video" && (e.data.clipRel || e.data.posterRel)))) {
                  seen.add(item.url);
                  out.push(this.makeImageEntry(item, e.data, hdr));
                }
              }
            });
          }
        } else if (b.type === "details" || b.type === "blockquote") {
          visitBlocks(b.blocks);
        } else if (b.type === "list") {
          for (const li of b.items ?? []) visitBlocks(li.children);
        }
      }
    };
    visitBlocks(this.bodyParsed?.blocks);
    for (const c of this.comments) {
      visitBlocks(c.parsed?.blocks);
      for (const r of c.replies ?? []) visitBlocks(r.parsed?.blocks);
    }
    return out;
  }

  openLightbox(items) {
    const chosen = (items ?? []).filter((x) => x?.relPath).slice(0, 2);
    if (!chosen.length) return;
    const gallery = this.collectReadyImages();
    const seen = new Set(gallery.map((g) => g.url || g.relPath));
    for (const c of chosen) {
      const k = c.url || c.relPath;
      if (!seen.has(k)) {
        seen.add(k);
        gallery.unshift(c);
      }
    }
    const id = this.issue?.identifier || this.p?.identifier || "";
    const contextTitle = id ? `${id}${this.issue?.title ? ` · ${this.issue.title}` : ""}` : "";
    openOverlay({
      mod: "cc-linear-view",
      kind: "dialog",
      frame: "none",
      width: 1,
      height: 1,
      props: { role: "lightbox", items: chosen, gallery, contextTitle },
    });
  }

  handleImageClick(entry, alt, cx) {
    const picked = linearCompare.pick;
    if (alt) {
      if (!picked) {
        linearCompare.pick = entry;
        this.handle.focus();
        cx.notify();
        return;
      }
      if (picked.url === entry.url) {
        linearCompare.pick = null;
        cx.notify();
        return;
      }
      linearCompare.pick = null;
      cx.notify();
      this.openLightbox([picked, entry]);
      return;
    }
    if (picked && picked.url !== entry.url) {
      linearCompare.pick = null;
      cx.notify();
      this.openLightbox([picked, entry]);
      return;
    }
    if (picked) {
      linearCompare.pick = null;
      cx.notify();
    }
    this.openLightbox([entry]);
  }

  renderAvatar(author, avatarUrl, ln, size = 20) {
    const rel = avatarUrl ? this.avatars.get(avatarUrl) : null;
    const initial = String(author || "?").charAt(0).toUpperCase();
    const r = Math.round(size / 2);
    if (rel) {
      const inner = Math.max(8, size - 2);
      return div().flex_none().size(size).rounded(r).overflow_hidden()
        .border_1().border_color(ln.border).bg(ln.surface)
        .flex().items_center().justify_center()
        .child(image(rel).size(inner).rounded(Math.round(inner / 2)).flex_none());
    }
    return div().flex_none().size(size).rounded(r).flex().items_center().justify_center()
      .bg(ln.accentSoft).border_1().border_color(`${ln.accent}55`)
      .text_size(Math.max(9, Math.round(size * 0.48))).font_semibold().text_color(ln.link)
      .child(initial);
  }

  renderReactions(reactions, url, idPrefix, ln) {
    const list = reactions ?? [];
    if (!list.length) return div();
    return h_flex().flex_none().pt(4).gap(5).flex_wrap().items_center()
      .children(list.map((r, idx) =>
        h_flex().id(`${idPrefix}-rx-${idx}`).h(24).px(8).gap(4).items_center().rounded(12)
          .bg(ln.raised).border_1().border_color(ln.border)
          .cursor_pointer().hover((s) => s.bg(ln.hover))
          .tooltip(r.users?.length ? r.users.join(", ") : "Open in Linear")
          .on_click(() => openExternalUrl(url))
          .child(div().text_size(12).child(r.emoji))
          .child(div().text_size(11).font_medium().text_color(ln.fgMuted).child(String(r.count)))
      ));
  }

  renderMediaItem(rawItem, maxWidth, idPrefix, ln, cx, headerLabel = "") {
    if (!rawItem) return null;
    if (rawItem.themeOnly === "dark" && ln.isLight) return null;
    if (rawItem.themeOnly === "light" && !ln.isLight) return null;
    const item = ln.isLight ? (rawItem.light || rawItem) : (rawItem.dark || rawItem);
    const entry = this.media.get(item.url);
    const wCap = Math.max(160, Math.floor(maxWidth));

    if (!entry || entry.status === "loading") {
      return h_flex().id(`${idPrefix}-load`).w(Math.min(wCap, 380)).h(42).px(12).gap(8).items_center().rounded(8)
        .bg(ln.surface).border_1().border_color(ln.borderSubtle).text_size(12).text_color(ln.fgMuted)
        .child(`Loading ${item.hint === "video" ? "video" : "media"}${item.alt ? `: ${item.alt}` : "…"}`);
    }

    if (entry.status === "error") {
      return h_flex().id(`${idPrefix}-err`).w_full().px(12).py(8).gap(8).items_center().rounded(8)
        .bg(ln.surface).border_1().border_color(ln.borderSubtle).text_size(12)
        .child(div().flex_1().min_w(0).truncate().text_color(ln.fgMuted).child(`${item.alt || "Media"} (${entry.error})`))
        .child(div().id(`${idPrefix}-ext`).flex_none().px(8).py(3).rounded(6).bg(ln.raised).border_1().border_color(ln.border)
          .text_color(ln.fg).cursor_pointer().hover((s) => s.bg(ln.hover))
          .on_click(() => openExternalUrl(item.url)).child("Open in browser"));
    }

    const m = entry.data;

    if (m.kind === "image") {
      let drawW = Math.min(wCap, m.width);
      let drawH = Math.max(24, Math.round(drawW * (m.height / m.width)));
      const maxH = 500;
      if (drawH > maxH) {
        drawH = maxH;
        drawW = Math.max(48, Math.round(drawH * (m.width / m.height)));
      }
      const imgEntry = this.makeImageEntry(item, m, headerLabel);
      const picked = linearCompare.pick;
      const isPicked = Boolean(picked && picked.url === item.url);
      const hasOtherPick = Boolean(picked && picked.url !== item.url);
      const tip = isPicked
        ? "Selected (1/2) — Alt+Click to cancel · Click to open full screen"
        : hasOtherPick
          ? "Click to open side-by-side full screen with #1"
          : "Click: full screen · Alt+Click: select for side-by-side full screen";

      return v_flex().id(`${idPrefix}-imgbox`).flex_none().gap(4).items_start()
        .child(div().id(`${idPrefix}-img`).flex_none().relative().rounded(8).overflow_hidden().bg(ln.surface).cursor_pointer()
          .when(isPicked, (el) => el.border_2().border_color(ln.accent))
          .when(!isPicked, (el) => el.border_1().border_color(ln.border).hover((s) => s.border_color(ln.accent)))
          .tooltip(tip)
          .on_mouse_down("left", (ev) => { this._imgDownAlt = Boolean(ev?.modifiers?.alt); })
          .on_click((ev, cx) => {
            const alt = Boolean(ev?.modifiers?.alt || this._imgDownAlt);
            this._imgDownAlt = false;
            this.handleImageClick(imgEntry, alt, cx);
          })
          .child(image(m.relPath).w(drawW).h(drawH).flex_none())
          .when(isPicked, (el) => el.child(
            div().absolute().top(8).left(8).px(8).py(3).rounded(6).bg(ln.accent)
              .text_size(11).font_semibold().text_color(ln.accentFg)
              .child("1 · Compare")
          )))
        .child(h_flex().gap(10).items_center().text_size(11).text_color(ln.fgSubtle)
          .when(Boolean(item.alt), (el) => el.child(div().truncate().child(item.alt)))
          .child(div().child(`${m.width}×${m.height}`))
          .child(div().id(`${idPrefix}-cmp`).cursor_pointer()
            .text_color(isPicked ? ln.link : ln.fgSubtle)
            .hover((s) => s.text_color(ln.fgStrong))
            .on_click((_e, cx) => this.handleImageClick(imgEntry, true, cx))
            .child(isPicked ? "Cancel compare" : hasOtherPick ? "Compare with #1" : "Compare"))
          .child(div().id(`${idPrefix}-open`).cursor_pointer().hover((s) => s.text_color(ln.fgStrong))
            .on_click(() => exec("xdg-open", [m.absPath])).child("External")));
    }

    // Video player card
    const playing = this.playing.has(item.url) && Boolean(m.clipRel);
    const ended = !playing && this.ended.has(item.url);
    const isLoop = this.looping.has(item.url);
    const converting = this.converting.has(item.url);
    const wantPlay = Boolean(this._playAfterConvert?.has(item.url));
    let drawW = Math.min(wCap, Math.min(720, m.width));
    let drawH = Math.max(80, Math.round(drawW * (m.height / m.width)));
    if (drawH > 460) {
      drawH = 460;
      drawW = Math.max(120, Math.round(drawH * (m.width / m.height)));
    }
    const visualRel = playing ? m.clipRel : ended ? (m.endRel || m.posterRel) : m.posterRel;
    const vidLabel = cleanImageLabel(item.alt, headerLabel, item.url) || "Video";
    const clipDur = Math.min(m.duration || 0, 60);
    const startedAt = this.playStarted.get(item.url) ?? 0;
    const elapsedSec = playing && clipDur > 0 && startedAt > 0
      ? Math.min(clipDur, (Date.now() - startedAt) / 1000)
      : ended ? clipDur : 0;
    const progressW = clipDur > 0
      ? Math.max(0, Math.min(drawW, Math.round((elapsedSec / clipDur) * drawW)))
      : 0;

    const vidLightboxEntry = (m.clipRel || m.posterRel)
      ? this.makeImageEntry(item, m, headerLabel)
      : null;
    const picked = linearCompare.pick;
    const isPicked = Boolean(picked && picked.url === item.url);
    const hasOtherPick = Boolean(picked && picked.url !== item.url);

    const btn = (id, label, primary, onClick) => div().id(id).flex_none().px(8).py(3).rounded(6).text_size(11).font_medium().border_1().cursor_pointer()
      .border_color(primary ? ln.accent : ln.border).bg(primary ? ln.accent : ln.raised).text_color(primary ? "#ffffff" : ln.fg)
      .hover((s) => s.opacity(0.88)).on_click((_e, cx) => onClick(cx)).child(label);

    return v_flex().id(`${idPrefix}-vidbox`).flex_none().w(drawW + 2).rounded(8).overflow_hidden()
      .when(isPicked, (el) => el.border_2().border_color(ln.accent))
      .when(!isPicked, (el) => el.border_1().border_color(ln.border))
      .bg(ln.surface)
      .child(h_flex().px(10).py(6).gap(8).items_center().border_b(1).border_color(ln.borderSubtle).bg(ln.surface)
        .child(div().flex_none().px(5).py(1).rounded(4).bg(ln.accentSoft).text_size(9.5).font_semibold().text_color(ln.link).child("VIDEO"))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).font_medium().text_color(ln.fgStrong).child(vidLabel))
        .when(m.width > 0 && m.height > 0, (el) => el.child(div().flex_none().text_size(10.5).text_color(ln.fgSubtle).child(`${m.width}×${m.height}`)))
        .when(converting && !wantPlay, (el) => el.child(div().flex_none().text_size(10).text_color(ln.fgSubtle).child("buffering…"))))
      .child(div().id(`${idPrefix}-stage`).flex_none().relative().w(drawW).h(drawH).bg("#090a0c").cursor_pointer()
        .tooltip(playing ? "Click to stop" : ended ? "Click to replay" : "Click to play inline")
        .on_click((_e, cx) => this.toggleVideo(item.url, m, cx))
        .when(Boolean(visualRel), (el) => el.child(image(visualRel).w(drawW).h(drawH).flex_none()))
        .when(!visualRel, (el) => el.flex().items_center().justify_center().text_size(12).text_color(ln.fgMuted).child("Video ready — click Play or Open in VLC"))
        .when(!playing, (el) => el.child(
          div().absolute().inset_0().flex().items_center().justify_center().bg("#00000044")
            .child(div().px(14).py(7).rounded(20).bg("#000000cc").border_1().border_color("#ffffff33")
              .text_size(12.5).font_semibold().text_color("#ffffff")
              .child(converting && wantPlay ? "Preparing playback…" : ended ? "↺  Replay" : "▶  Play"))
        ))
        .when(isPicked, (el) => el.child(
          div().absolute().top(8).left(8).px(8).py(3).rounded(6).bg(ln.accent)
            .text_size(11).font_semibold().text_color(ln.accentFg)
            .child("1 · Compare")
        )))
      .child(div().flex_none().w(drawW).h(3).bg(ln.canvas)
        .when(progressW > 0, (el) => el.child(div().w(progressW).h(3).bg(ln.accent))))
      .child(h_flex().px(10).py(7).gap(6).items_center().border_t(1).border_color(ln.borderSubtle).bg(ln.surface)
        .child(btn(`${idPrefix}-play`, converting && wantPlay ? "Preparing…" : playing ? "⏹ Stop" : ended ? "↺ Replay" : "▶ Play", !playing, (cx) => this.toggleVideo(item.url, m, cx)))
        .when(playing, (el) => el.child(btn(`${idPrefix}-rst`, "↺", false, (cx) => this.restartVideo(item.url, m, cx))))
        .child(btn(`${idPrefix}-loop`, isLoop ? "Loop: ON" : "Loop", isLoop, (cx) => {
          if (this.looping.has(item.url)) this.looping.delete(item.url);
          else this.looping.add(item.url);
          cx.notify();
        }))
        .when(m.duration > 0, (el) => el.child(div().flex_none().text_size(11).text_color(ln.fgMuted).child(
          playing || ended
            ? `${fmtDur(elapsedSec)} / ${fmtDur(clipDur)}${m.duration > 60 ? ` (${fmtDur(m.duration)} total)` : ""}`
            : `0:00 / ${fmtDur(clipDur)}${m.duration > 60 ? ` (${fmtDur(m.duration)} total)` : ""}`
        )))
        .when(m.hasAudio, (el) => el.child(div().flex_none().px(5).py(1).rounded(4).bg(ln.raised).text_size(10).text_color(ln.fgMuted).child("audio in VLC")))
        .child(div().flex_1())
        .when(Boolean(vidLightboxEntry), (el) => el
          .child(btn(`${idPrefix}-cmp`, isPicked ? "Cancel" : hasOtherPick ? "Compare #1" : "Compare", false, (cx) => this.handleImageClick(vidLightboxEntry, true, cx)))
          .child(btn(`${idPrefix}-fs`, "⤢", false, () => this.openLightbox([vidLightboxEntry]))))
        .child(btn(`${idPrefix}-vlc`, "VLC", false, () => exec("vlc", [m.absPath])))
        .child(btn(`${idPrefix}-web`, "Browser", false, () => openExternalUrl(item.url))))
      .when(Boolean(m.clipError), (el) => el.child(div().px(10).pb(6).text_size(11).text_color(ln.delFg).child(m.clipError)));
  }

  makeLinkCtx(parsed) {
    return {
      repoName: "",
      number: null,
      title: this.issue?.title || this.p?.title || "",
      state: this.issue?.state?.type || "",
      isDraft: false,
      htmlLinks: parsed?.htmlLinks || new Map(),
      refDefs: parsed?.refDefs || null,
      footnoteIndex: parsed?.blocks?.footnoteIndex || null,
    };
  }

  renderBlocks(parsed, contentW, scopeId, ln, cx, taskTarget = null, blockLimit = null, emptyText = "No description") {
    const allBlocks = parsed?.blocks ?? [];
    if (!allBlocks.length) return [div().text_size(13.5).text_color(ln.fgSubtle).child(emptyText)];
    const blocks = blockLimit != null ? allBlocks.slice(0, blockLimit) : allBlocks;
    const mono = settings().font_family ?? "JetBrains Mono";
    const ctx = this.makeLinkCtx(parsed);

    return renderMarkdownBlocks(blocks, {
      gh: ln,
      mono,
      contentW,
      scopeId,
      ctx,
      openUrl: (u) => openSmartUrl(u),
      openDetails: this.openDetails,
      toggleDetails: (detKey, defOpen, cx2, innerBlocks) => this.toggleDetails(detKey, defOpen, cx2, innerBlocks),
      expandedCode: this.expandedCode,
      toggleExpandCode: (codeId, cx2) => {
        if (this.expandedCode.has(codeId)) this.expandedCode.delete(codeId);
        else this.expandedCode.add(codeId);
        cx2.notify();
      },
      wrappedCode: this.wrappedCode,
      toggleWrapCode: (codeId, cx2) => {
        if (this.wrappedCode.has(codeId)) this.wrappedCode.delete(codeId);
        else this.wrappedCode.add(codeId);
        cx2.notify();
      },
      mermaidSourceMode: this.mermaidSourceMode,
      toggleMermaidMode: (mmdId, cx2) => {
        if (this.mermaidSourceMode.has(mmdId)) this.mermaidSourceMode.delete(mmdId);
        else this.mermaidSourceMode.add(mmdId);
        cx2.notify();
      },
      onOpenMermaidLightbox: (mmd) => {
        if (!mmd?.relPath) return;
        this.openLightbox([{
          kind: "image",
          url: mmd.relPath,
          relPath: mmd.relPath,
          absPath: mmd.absPath,
          width: mmd.width || 720,
          height: mmd.height || 360,
          alt: "Mermaid diagram",
          label: "Mermaid diagram",
        }]);
      },
      copiedKey: this.copiedKey,
      onCopyCode: (key, code, cx2) => this.copyWithFeedback(key, code, cx2),
      onToggleTask: taskTarget
        ? (markerOffset, nextChecked, cx2) => this.toggleTaskCheckbox(taskTarget, markerOffset, nextChecked, cx2)
        : null,
      requestHighlight: null,
      renderMediaBlock: (b, idx, id) => {
        const rendered = b.items.map((item, j) => this.renderMediaItem(item, contentW, `${id}-m${j}`, ln, cx)).filter(Boolean);
        return rendered.length ? v_flex().id(id).flex_none().w_full().gap(10).children(rendered) : div();
      },
      renderMediaGridBlock: (b, idx, id) => {
        const cols = Math.max(b.headers.length, ...b.rows.map((r) => r.length), 1);
        const cellW = Math.max(160, Math.floor((contentW - 24 - (cols - 1) * 12) / cols));
        const hasHeaders = b.headers.some((h) => String(h || "").trim().length > 0);
        return v_flex().id(id).flex_none().w_full().rounded(8).border_1().border_color(ln.border).overflow_hidden().bg(ln.canvas)
          .when(hasHeaders, (el) => el.child(
            h_flex().w_full().px(12).py(7).gap(12).border_b(1).border_color(ln.border).bg(ln.surface)
              .children(b.headers.map((h, ci) => div().id(`${id}-gh-${ci}`).flex_1().min_w(0).text_size(12.5).font_semibold().text_color(ln.fgStrong).child(h)))
          ))
          .children(b.rows.map((row, ri) =>
            h_flex().id(`${id}-gr-${ri}`).w_full().p(10).gap(12).items_start()
              .when(ri > 0, (el) => el.border_t(1).border_color(ln.border))
              .children(row.map((cell, ci) => {
                const mediaEls = cell.media
                  .map((item, mi) => this.renderMediaItem(item, cellW, `${id}-gc-${ri}-${ci}-${mi}`, ln, cx, b.headers?.[ci] ?? ""))
                  .filter(Boolean);
                return v_flex().id(`${id}-gc-${ri}-${ci}`).flex_1().min_w(0).gap(6)
                  .children(mediaEls)
                  .when(Boolean(cell.text), (el) => el.child(
                    renderInlineText(cell.text, { gh: ln, mono, fontSize: 12.5, lineH: 1.45, baseColor: ln.fgMuted, ctx, openUrl: (u) => openSmartUrl(u), idBase: `${id}-gt-${ri}-${ci}` })
                  ));
              }))
          ));
      },
    });
  }

  // Linear-style flat comment card: inline avatar + author + timestamp, no GitHub header band.
  renderActivityComment(c, maxWidth, url, ln, cx) {
    const id = `c-${c.id}`;
    const copyId = `${id}-cpmd`;
    const isCopied = this.copiedKey === copyId;
    const expandKey = `${this.issue?.identifier || this.p?.identifier || ""}:${id}`;
    const estH = estimateBlocksHeight(c.parsed?.blocks);
    const isTall = estH > 680;
    const isExpanded = !isTall || Boolean(linearExpandedComments.get(expandKey));
    const blockLimit = isTall && !isExpanded ? 8 : null;
    const replies = c.replies ?? [];

    return v_flex().id(id).flex_none().w_full().rounded(8).border_1().border_color(ln.borderSubtle).bg(ln.surface).overflow_hidden()
      .child(v_flex().px(15).py(13).gap(10)
        // Inline author row
        .child(h_flex().gap(8).items_center().text_size(12.5)
          .child(this.renderAvatar(c.author, c.avatarUrl, ln, 20))
          .child(div().font_semibold().text_color(ln.fgStrong).child(c.author))
          .child(div().text_size(12).text_color(ln.fgSubtle).child(ago(c.at)))
          .child(div().flex_1())
          .when(Boolean(c.rawBody), (el) => el.child(
            div().id(copyId).size(22).rounded(5).flex().items_center().justify_center()
              .cursor_pointer().hover((s) => s.bg(ln.hover))
              .tooltip(isCopied ? "Copied!" : "Copy markdown")
              .on_click((_e, cx2) => this.copyWithFeedback(copyId, c.rawBody, cx2))
              .child(svg(isCopied ? ICON.check : ICON.copy).size(12).text_color(isCopied ? ln.openIcon : ln.fgSubtle))
          )))
        // Body
        .child(v_flex().w_full().pl(28).gap(10)
          .child(
            v_flex().w_full().gap(10)
              .when(isTall && !isExpanded, (el) => el.max_h(320).overflow_hidden())
              .children(this.renderBlocks(c.parsed, maxWidth - 62, id, ln, cx, {
                kind: "comment",
                id: c.id,
                getBody: () => c.rawBody,
                getParsed: () => c.parsed,
                setBody: (nextBody, nextParsed) => { c.rawBody = nextBody; c.parsed = nextParsed; },
              }, blockLimit, ""))
          )
          .when(isTall, (el) => el.child(
            div().id(`${id}-exp`).pt(2).text_size(12).font_medium().text_color(ln.link).cursor_pointer()
              .hover((s) => s.text_color(ln.linkHover))
              .on_click((_e, cx2) => {
                linearExpandedComments.set(expandKey, !isExpanded);
                cx2.notify();
              })
              .child(isExpanded ? "Show less" : "Show full comment")
          ))
          .child(this.renderReactions(c.reactions, url, id, ln))))
      // Threaded replies
      .when(replies.length > 0, (el) => el.child(
        v_flex().w_full().border_t(1).border_color(ln.borderSubtle).bg(ln.surfaceAlt).px(15).py(10).gap(12)
          .children(replies.map((r) => {
            const rCopyId = `${r.id}-cpmd`;
            const rCopied = this.copiedKey === rCopyId;
            return v_flex().id(`r-${r.id}`).w_full().pl(12).border_l(2).border_color(ln.border).gap(6)
              .child(h_flex().gap(7).items_center().text_size(12)
                .child(this.renderAvatar(r.author, r.avatarUrl, ln, 18))
                .child(div().font_semibold().text_color(ln.fgStrong).child(r.author))
                .child(div().text_size(11.5).text_color(ln.fgSubtle).child(ago(r.at)))
                .child(div().flex_1())
                .when(Boolean(r.rawBody), (x) => x.child(
                  div().id(rCopyId).size(20).rounded(4).flex().items_center().justify_center()
                    .cursor_pointer().hover((s) => s.bg(ln.hover))
                    .tooltip(rCopied ? "Copied!" : "Copy markdown")
                    .on_click((_e, cx2) => this.copyWithFeedback(rCopyId, r.rawBody, cx2))
                    .child(svg(rCopied ? ICON.check : ICON.copy).size(11).text_color(rCopied ? ln.openIcon : ln.fgSubtle))
                )))
              .child(v_flex().w_full().pl(25).gap(8)
                .children(this.renderBlocks(r.parsed, maxWidth - 78, `r-${r.id}`, ln, cx, {
                  kind: "comment",
                  id: r.id,
                  getBody: () => r.rawBody,
                  getParsed: () => r.parsed,
                  setBody: (nextBody, nextParsed) => { r.rawBody = nextBody; r.parsed = nextParsed; },
                }, null, ""))
                .child(this.renderReactions(r.reactions, url, `r-${r.id}`, ln)));
          }))
      ));
  }

  renderSubIssues(children, ln) {
    if (!children.length) return div();
    const doneCount = children.filter((c) => c.state?.type === "completed").length;
    return v_flex().id("lin-subissues").flex_none().w_full().gap(8)
      .child(h_flex().gap(8).items_center()
        .child(div().text_size(12.5).font_semibold().text_color(ln.fgMuted).child("Sub-issues"))
        .child(div().px(6).py(0.5).rounded(10).bg(ln.raised).text_size(11).font_medium().text_color(ln.fgSubtle).child(`${doneCount}/${children.length}`)))
      .child(v_flex().w_full().rounded(8).border_1().border_color(ln.borderSubtle).bg(ln.surface).overflow_hidden()
        .children(children.map((ch, idx) => {
          const assignee = ch.assignee?.name || ch.assignee?.displayName || "";
          return h_flex().id(`lin-ch-${ch.identifier || idx}`).w_full().px(12).py(8).gap(9).items_center()
            .when(idx > 0, (el) => el.border_t(1).border_color(ln.borderSubtle))
            .cursor_pointer().hover((s) => s.bg(ln.hover))
            .on_click(() => openLinearIssueTab({
              identifier: ch.identifier,
              title: ch.title,
              url: ch.url,
              state: ch.state?.name || "",
              stateType: ch.state?.type || "",
              priority: ch.priority || 0,
              assignee,
            }))
            .child(stateGlyph(ch.state, ln, 13))
            .child(div().flex_none().text_size(11.5).text_color(ln.fgSubtle).child(ch.identifier))
            .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(ln.fgStrong).child(ch.title))
            .when(ch.priority > 0, (el) => el.child(priorityIcon(ch.priority, ln)))
            .when(Boolean(assignee), (el) => el.child(div().flex_none().text_size(11.5).text_color(ln.fgSubtle).child(assignee)));
        })));
  }

  renderResources(attachments, ln) {
    if (!attachments.length) return div();
    return v_flex().id("lin-resources").flex_none().w_full().gap(8)
      .child(h_flex().gap(8).items_center()
        .child(div().text_size(12.5).font_semibold().text_color(ln.fgMuted).child("Resources"))
        .child(div().px(6).py(0.5).rounded(10).bg(ln.raised).text_size(11).font_medium().text_color(ln.fgSubtle).child(String(attachments.length))))
      .child(v_flex().w_full().gap(6)
        .children(attachments.map((att, idx) => {
          const isGh = /^https?:\/\/github\.com\/[^/]+\/[^/]+\/(pull|issues)\/\d+/i.test(att.url || "");
          const isPr = /\/pull\/\d+/i.test(att.url || "");
          return h_flex().id(`lin-att-${att.id || idx}`).w_full().px(12).py(8).gap(10).items_center()
            .rounded(8).border_1().border_color(ln.borderSubtle).bg(ln.surface)
            .cursor_pointer().hover((s) => s.bg(ln.hover).border_color(ln.border))
            .on_click(() => openSmartUrl(att.url, att.title))
            .child(svg(isGh ? (isPr ? ICON.prOpen : ICON.issueOpen) : ICON.external).size(14).flex_none()
              .text_color(isGh ? ln.openIcon : ln.fgMuted))
            .child(v_flex().flex_1().min_w(0).gap(1)
              .child(div().truncate().text_size(12.5).font_medium().text_color(ln.fgStrong).child(att.title || att.url))
              .when(Boolean(att.subtitle), (el) => el.child(div().truncate().text_size(11).text_color(ln.fgSubtle).child(att.subtitle))))
            .when(isGh, (el) => el.child(div().flex_none().px(7).py(1).rounded(10).bg(ln.accentSoft).text_size(10.5).font_medium().text_color(ln.link).child("Open tab")))
            .child(div().id(`lin-att-ext-${att.id || idx}`).flex_none().size(22).rounded(5).flex().items_center().justify_center()
              .hover((s) => s.bg(ln.raised)).tooltip("Open in Browser")
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => { cx.stop_propagation(); openExternalUrl(att.url); })
              .child(svg(ICON.external).size(12).text_color(ln.fgSubtle)));
        })));
  }

  renderPropertiesPanel({ issue, identifier, url, stateObj, priority, assigneeName, assigneeAvatar, creatorName, creatorAvatar, labels, due, projectName, projectColor, cycleLabel, branchName, link, mono, ln, cx }) {
    const propRow = (label, valueEl) =>
      h_flex().w_full().py(5).gap(10).items_start()
        .child(div().w(74).flex_none().pt(1).text_size(12).text_color(ln.fgSubtle).child(label))
        .child(div().flex_1().min_w(0).child(valueEl));

    const iconAction = (id, iconPath, tip, active, onClick) =>
      div().id(id).size(24).rounded(5).flex().items_center().justify_center()
        .cursor_pointer().hover((s) => s.bg(ln.hover))
        .tooltip(tip)
        .on_click((_e, cx2) => onClick(cx2))
        .child(svg(iconPath).size(12.5).text_color(active ? ln.openIcon : ln.fgMuted));

    const labelChip = (l, key) => {
      const hex = normalizeHex(l.color) || ln.fgMuted;
      return h_flex().id(key).px(7).py(2).gap(5).items_center().rounded(12)
        .bg(ln.raised).border_1().border_color(ln.border)
        .child(div().size(6).rounded(3).flex_none().bg(hex))
        .child(div().text_size(11.5).text_color(ln.fg).child(l.name));
    };

    const urlCopied = this.copiedKey === "prop-url";
    const idCopied = this.copiedKey === "prop-id";
    const branchCopied = this.copiedKey === "prop-branch";
    const priMeta = PRIORITY_META[priority] ?? PRIORITY_META[0];

    return v_flex().id("lin-props-sidebar").w(256).flex_none().h_full().min_h(0)
      .border_l(1).border_color(ln.borderSubtle).bg(ln.sidebar)
      .child(v_flex().id("lin-props-scroll").size_full().overflow_y_scrollbar().track_scroll(this.sideScroll)
        .px(16).py(16).gap(6)
        // Header + quick copy icons
        .child(h_flex().pb(6).items_center().justify_between()
          .child(div().text_size(11.5).font_semibold().text_color(ln.fgSubtle).child("Properties"))
          .child(h_flex().gap(2).items_center()
            .when(Boolean(url), (el) => el.child(iconAction("prop-cp-url", urlCopied ? ICON.check : ICON.external, urlCopied ? "URL copied!" : "Copy issue URL", urlCopied, (cx2) => this.copyWithFeedback("prop-url", url, cx2))))
            .when(Boolean(identifier), (el) => el.child(iconAction("prop-cp-id", idCopied ? ICON.check : ICON.copy, idCopied ? "ID copied!" : `Copy ${identifier}`, idCopied, (cx2) => this.copyWithFeedback("prop-id", identifier, cx2))))
            .when(Boolean(branchName), (el) => el.child(iconAction("prop-cp-br", branchCopied ? ICON.check : ICON.branch, branchCopied ? "Branch copied!" : `Copy branch: ${branchName}`, branchCopied, (cx2) => this.copyWithFeedback("prop-branch", branchName, cx2))))))
        // Status
        .child(propRow("Status", h_flex().gap(7).items_center()
          .child(stateGlyph(stateObj, ln, 13))
          .child(div().text_size(12.5).font_medium().text_color(ln.fgStrong).child(stateObj?.name || "Unknown"))))
        // Priority
        .child(propRow("Priority", h_flex().gap(7).items_center()
          .child(priorityIcon(priority, ln))
          .child(div().text_size(12.5).text_color(priority === 1 ? ln.urgentFg : priority > 0 ? ln.fgStrong : ln.fgSubtle)
            .when(priority === 1, (el) => el.font_medium())
            .child(issue?.priorityLabel || priMeta.label))))
        // Assignee
        .child(propRow("Assignee", assigneeName
          ? h_flex().gap(7).items_center()
              .child(this.renderAvatar(assigneeName, assigneeAvatar, ln, 18))
              .child(div().truncate().text_size(12.5).text_color(ln.fgStrong).child(assigneeName))
          : div().text_size(12.5).text_color(ln.fgSubtle).child("Unassigned")))
        // Creator
        .when(Boolean(creatorName), (el) => el.child(propRow("Creator",
          h_flex().gap(7).items_center()
            .child(this.renderAvatar(creatorName, creatorAvatar, ln, 18))
            .child(div().truncate().text_size(12.5).text_color(ln.fg).child(creatorName)))))
        // Labels
        .when(labels.length > 0, (el) => el.child(
          v_flex().w_full().py(6).gap(6)
            .child(div().text_size(12).text_color(ln.fgSubtle).child("Labels"))
            .child(h_flex().gap(5).flex_wrap().children(labels.map((l, i) => labelChip(l, `lin-lbl-${i}`))))
        ))
        // Due date
        .when(Boolean(due), (el) => el.child(propRow("Due date",
          div().text_size(12.5).font_medium()
            .text_color(due.overdue ? ln.urgentFg : ln.fg)
            .child(due.text))))
        // Project
        .when(Boolean(projectName), (el) => el.child(propRow("Project",
          h_flex().gap(6).items_center()
            .child(div().size(8).rounded(2).flex_none().bg(projectColor || ln.accent))
            .child(div().truncate().text_size(12.5).text_color(ln.fg).child(projectName)))))
        // Cycle
        .when(Boolean(cycleLabel), (el) => el.child(propRow("Cycle",
          div().text_size(12.5).text_color(ln.fg).child(cycleLabel))))
        // Estimate
        .when(issue?.estimate != null, (el) => el.child(propRow("Estimate",
          div().text_size(12.5).text_color(ln.fg).child(`${issue.estimate} pts`))))
        // Parent
        .when(Boolean(issue?.parent), (el) => el.child(propRow("Parent",
          h_flex().id("prop-parent").gap(6).items_center().cursor_pointer()
            .hover((s) => s.text_color(ln.link))
            .on_click(() => openLinearIssueTab({
              identifier: issue.parent.identifier,
              title: issue.parent.title,
              url: issue.parent.url,
              state: issue.parent.state?.name || "",
              stateType: issue.parent.state?.type || "",
            }))
            .child(stateGlyph(issue.parent.state, ln, 11))
            .child(div().truncate().text_size(12).font_medium().text_color(ln.link).child(issue.parent.identifier)))))
        // Git branch
        .when(Boolean(branchName), (el) => el.child(
          v_flex().w_full().pt(8).gap(5).border_t(1).border_color(ln.borderSubtle)
            .child(div().text_size(11.5).text_color(ln.fgSubtle).child("Git branch"))
            .child(h_flex().id("prop-branch-chip").px(8).py(5).gap(6).items_center().rounded(6)
              .bg(ln.raised).border_1().border_color(ln.border)
              .cursor_pointer().hover((s) => s.bg(ln.hover))
              .tooltip(branchCopied ? "Branch copied!" : `Click to copy: ${branchName}`)
              .on_click((_e, cx2) => this.copyWithFeedback("prop-branch", branchName, cx2))
              .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(11).text_color(ln.fgMuted).child(branchName))
              .child(svg(branchCopied ? ICON.check : ICON.copy).size(11).flex_none().text_color(branchCopied ? ln.openIcon : ln.fgSubtle)))
        ))
        // Active Herdr tab on this branch
        .when(Boolean(link), (el) => el.child(
          v_flex().w_full().pt(6).gap(5)
            .child(div().text_size(11.5).text_color(ln.fgSubtle).child("Active tab"))
            .child(h_flex().id("prop-jump-tab").px(8).py(5).gap(6).items_center().rounded(6)
              .bg(ln.addBg).border_1().border_color(`${ln.addFg}55`)
              .cursor_pointer().hover((s) => s.opacity(0.88))
              .on_click(() => { run("space.select", { id: link.space.id }); run("tab.select", { id: link.tab.id }); })
              .child(div().size(6).rounded(3).flex_none().bg(ln.addFg))
              .child(div().flex_1().min_w(0).truncate().text_size(11.5).font_medium().text_color(ln.addFg).child(`${link.space.name} › ${link.tab.name}`)))
        ))
        // Timestamps footer
        .when(Boolean(issue?.createdAt || issue?.updatedAt), (el) => el.child(
          v_flex().w_full().pt(10).mt(4).gap(3).border_t(1).border_color(ln.borderSubtle).text_size(11).text_color(ln.fgSubtle)
            .when(Boolean(issue?.createdAt), (x) => x.child(div().child(`Created ${ago(issue.createdAt)}`)))
            .when(Boolean(issue?.updatedAt), (x) => x.child(div().child(`Updated ${ago(issue.updatedAt)}`)))
        )));
  }

  renderCompactProperties({ stateObj, priority, issue, assigneeName, assigneeAvatar, labels, due, link, ln }) {
    const priMeta = PRIORITY_META[priority] ?? PRIORITY_META[0];
    return h_flex().w_full().pb(12).gap(8).items_center().flex_wrap().border_b(1).border_color(ln.borderSubtle).text_size(12)
      .child(h_flex().px(8).py(3).gap(6).items_center().rounded(6).bg(ln.surface).border_1().border_color(ln.borderSubtle)
        .child(stateGlyph(stateObj, ln, 12))
        .child(div().font_medium().text_color(ln.fgStrong).child(stateObj?.name || "Open")))
      .when(priority > 0, (el) => el.child(
        h_flex().px(8).py(3).gap(6).items_center().rounded(6).bg(ln.surface).border_1().border_color(ln.borderSubtle)
          .child(priorityIcon(priority, ln))
          .child(div().text_color(priority === 1 ? ln.urgentFg : ln.fg).child(issue?.priorityLabel || priMeta.label))
      ))
      .when(Boolean(assigneeName), (el) => el.child(
        h_flex().px(8).py(3).gap(6).items_center().rounded(6).bg(ln.surface).border_1().border_color(ln.borderSubtle)
          .child(this.renderAvatar(assigneeName, assigneeAvatar, ln, 16))
          .child(div().text_color(ln.fg).child(assigneeName))
      ))
      .when(Boolean(due), (el) => el.child(
        div().px(8).py(3).rounded(6).bg(due.overdue ? ln.urgentBg : ln.surface).border_1().border_color(ln.borderSubtle)
          .text_color(due.overdue ? ln.urgentFg : ln.fgMuted).child(`Due ${due.text}`)
      ))
      .children(labels.map((l, i) => {
        const hex = normalizeHex(l.color) || ln.fgMuted;
        return h_flex().id(`lin-clbl-${i}`).px(7).py(2.5).gap(5).items_center().rounded(12)
          .bg(ln.raised).border_1().border_color(ln.border)
          .child(div().size(6).rounded(3).bg(hex))
          .child(div().text_size(11.5).text_color(ln.fg).child(l.name));
      }))
      .when(Boolean(link), (el) => el.child(
        h_flex().id("lin-cjump").px(8).py(3).gap(5).items_center().rounded(6).bg(ln.addBg).border_1().border_color(`${ln.addFg}55`)
          .cursor_pointer().on_click(() => { run("space.select", { id: link.space.id }); run("tab.select", { id: link.tab.id }); })
          .child(div().size(6).rounded(3).bg(ln.addFg))
          .child(div().text_size(11.5).text_color(ln.addFg).child(`${link.space.name} › ${link.tab.name}`))
      ));
  }

  render(cx) {
    if (this.lightbox) return this.lightbox.render(cx);

    const ln = linearTheme(theme());
    const mono = settings().font_family ?? "JetBrains Mono";
    const p = this.p ?? {};
    const issue = this.issue;
    const identifier = issue?.identifier || p.identifier || "";
    const title = issue?.title || p.title || identifier || "Linear Issue";
    const url = issue?.url || p.url || "";
    const stateObj = issue?.state ?? (p.state ? { name: p.state, type: p.stateType || "" } : null);
    const creatorName = issue?.creator?.name || issue?.creator?.displayName || "";
    const creatorAvatar = issue?.creator?.avatarUrl || "";
    const assigneeName = issue?.assignee?.name || issue?.assignee?.displayName || p.assignee || "";
    const assigneeAvatar = issue?.assignee?.avatarUrl || "";
    const teamName = issue?.team?.name || p.team || "";
    const teamColor = normalizeHex(issue?.team?.color);
    const branchName = issue?.branchName || p.branchName || "";
    const priority = issue?.priority ?? p.priority ?? 0;
    const labels = issue?.labels?.nodes ?? [];
    const attachments = issue?.attachments?.nodes ?? [];
    const children = issue?.children?.nodes ?? [];
    const due = formatDueDate(issue?.dueDate, issue?.state?.type);
    const cycleLabel = issue?.cycle?.name || (issue?.cycle?.number != null ? `Cycle ${issue.cycle.number}` : "");
    const projectName = issue?.project?.name || "";
    const projectColor = normalizeHex(issue?.project?.color);
    const totalComments = this.comments.reduce((acc, c) => acc + 1 + (c.replies?.length ?? 0), 0);

    const link = linkOf({ identifier, branchName }, panes(), spaces());
    const twoCol = this.width >= 780;
    const mainMaxW = 760;
    const mainAvailW = twoCol ? this.width - 256 : this.width;
    const contentW = Math.min(mainMaxW, Math.max(320, mainAvailW - (twoCol ? 72 : 44)));

    const ghostBtn = (id, label, onClick, iconPath = null) =>
      h_flex().id(id).flex_none().px(8).h(26).gap(6).items_center().rounded(6)
        .bg(ln.surface).border_1().border_color(ln.borderSubtle)
        .cursor_pointer().hover((s) => s.bg(ln.hover).border_color(ln.border))
        .text_size(12).font_medium().text_color(ln.fgMuted)
        .on_click((_e, cx2) => onClick(cx2))
        .when(Boolean(iconPath), (el) => el.child(svg(iconPath).size(12.5).text_color(ln.fgMuted)))
        .when(Boolean(label), (el) => el.child(label));

    const picked = linearCompare.pick;
    const idCopied = this.copiedKey === "hdr-id";
    const descCopied = this.copiedKey === "desc-cp";

    return v_flex().id("linear-view").size_full().min_h(0).overflow_hidden().bg(ln.canvas).text_color(ln.fg).text_size(14)
      .track_focus(this.handle)
      .on_key_down((ev, cx) => {
        if (ev.key === "escape" && linearCompare.pick) {
          linearCompare.pick = null;
          cx.stop_propagation();
          cx.notify();
        }
      })
      .on_size_change(({ width }, cx) => {
        const next = Math.round(width / settings().zoom);
        if (Math.abs(next - this.width) > 4) { this.width = next; cx.notify(); }
      })
      // -----------------------------------------------------------------------
      // Minimal Linear Top Breadcrumb Bar
      // -----------------------------------------------------------------------
      .child(h_flex().flex_none().w_full().h(42).px(18).gap(8).items_center()
        .bg(ln.canvas).border_b(1).border_color(ln.borderSubtle)
        // Left breadcrumb: Team › [Parent ›] Identifier
        .child(h_flex().flex_1().min_w(0).gap(7).items_center().text_size(12.5)
          .when(Boolean(teamName), (el) => el
            .child(div().size(8).rounded(2).flex_none().bg(teamColor || ln.accent))
            .child(div().flex_none().text_color(ln.fgMuted).child(teamName))
            .child(div().flex_none().text_color(ln.fgSubtle).child("›")))
          .when(Boolean(issue?.parent), (el) => el
            .child(div().id("lin-bc-parent").flex_none().text_color(ln.fgMuted).cursor_pointer()
              .hover((s) => s.text_color(ln.fgStrong))
              .on_click(() => openLinearIssueTab({
                identifier: issue.parent.identifier,
                title: issue.parent.title,
                url: issue.parent.url,
                state: issue.parent.state?.name || "",
                stateType: issue.parent.state?.type || "",
              }))
              .child(issue.parent.identifier))
            .child(div().flex_none().text_color(ln.fgSubtle).child("›")))
          .child(h_flex().id("lin-bc-id").flex_none().px(6).py(2).gap(5).items_center().rounded(5)
            .cursor_pointer().hover((s) => s.bg(ln.hover))
            .tooltip(idCopied ? "Identifier copied!" : `Click to copy ${identifier}`)
            .on_click((_e, cx2) => this.copyWithFeedback("hdr-id", identifier, cx2))
            .child(div().font_semibold().text_color(ln.fgStrong).child(identifier))
            .when(idCopied, (x) => x.child(svg(ICON.check).size(11).text_color(ln.openIcon)))))
        // Right subtle actions
        .child(h_flex().flex_none().gap(6).items_center()
          .when(Boolean(url), (el) => el.child(ghostBtn("linv-web", "Open in Linear", () => openExternalUrl(url), ICON.external)))
          .child(ghostBtn("linv-reload", "↻", (cx2) => this.load(cx2)))))
      // -----------------------------------------------------------------------
      // Main Two-Column Content Area
      // -----------------------------------------------------------------------
      .child(h_flex().flex_1().min_h(0).w_full().overflow_hidden()
        // Left scrollable document column
        .child(div().flex_1().min_w(0).h_full().overflow_hidden().child(
          v_flex().id("linear-view-scroll").size_full().overflow_y_scrollbar().track_scroll(this.scroll)
            .px(twoCol ? 36 : 22).py(26).gap(20).items_center()
            .when(this.loading && !issue, (el) => el.child(div().p(24).text_color(ln.fgMuted).child("Loading from Linear…")))
            .when(Boolean(this.error), (el) => el.child(
              div().p(14).w_full().max_w(mainMaxW).rounded(8).bg(ln.delBg).border_1().border_color(ln.delFg)
                .text_color(ln.delFg).child(`Couldn't load: ${this.error}`)
            ))
            .when(Boolean(issue), (el) => el
              .child(v_flex().flex_none().w_full().max_w(mainMaxW).gap(22)
                // Narrow fallback compact properties strip
                .when(!twoCol, (x) => x.child(this.renderCompactProperties({
                  stateObj, priority, issue, assigneeName, assigneeAvatar, labels, due, link, ln,
                })))
                // Borderless Linear-style Title + Description
                .child(v_flex().w_full().gap(14)
                  .child(h_flex().w_full().gap(12).items_start()
                    .child(div().flex_1().min_w(0).text_size(22).font_semibold().line_height(1.3).text_color(ln.fgStrong).child(title))
                    .when(Boolean(issue.description), (x) => x.child(
                      div().id("lin-desc-copy").flex_none().mt(3).size(26).rounded(6).flex().items_center().justify_center()
                        .cursor_pointer().hover((s) => s.bg(ln.hover))
                        .tooltip(descCopied ? "Description copied!" : "Copy description markdown")
                        .on_click((_e, cx2) => this.copyWithFeedback("desc-cp", issue.description, cx2))
                        .child(svg(descCopied ? ICON.check : ICON.copy).size(13).text_color(descCopied ? ln.openIcon : ln.fgSubtle))
                    )))
                  .child(v_flex().w_full().gap(12).children(
                    this.renderBlocks(this.bodyParsed, contentW, "desc", ln, cx, issue.id ? {
                      kind: "issue",
                      id: issue.id,
                      getBody: () => this.issue?.description || "",
                      getParsed: () => this.bodyParsed,
                      setBody: (nextBody, nextParsed) => {
                        if (this.issue) this.issue.description = nextBody;
                        this.bodyParsed = nextParsed;
                      },
                    } : null, null, "No description provided.")
                  )))
                // Sub-issues
                .when(children.length > 0, (x) => x.child(this.renderSubIssues(children, ln)))
                // Resources / attachments
                .when(attachments.length > 0, (x) => x.child(this.renderResources(attachments, ln)))
                // Activity / Comments section
                .child(v_flex().w_full().pt(20).gap(12).border_t(1).border_color(ln.borderSubtle)
                  .child(h_flex().w_full().items_center().gap(8)
                    .child(div().text_size(13).font_semibold().text_color(ln.fgStrong).child("Activity"))
                    .when(totalComments > 0, (x) => x.child(
                      div().px(6).py(0.5).rounded(10).bg(ln.raised).text_size(11).font_medium().text_color(ln.fgSubtle).child(String(totalComments))
                    ))
                    .child(div().flex_1())
                    .when(Boolean(creatorName && issue.createdAt), (x) => x.child(
                      div().text_size(11.5).text_color(ln.fgSubtle).child(`${creatorName} created ${ago(issue.createdAt)}`)
                    )))
                  .when(this.comments.length === 0, (x) => x.child(
                    div().py(6).text_size(12.5).text_color(ln.fgSubtle).child("No comments yet.")
                  ))
                  .children(this.comments.map((c) => this.renderActivityComment(c, contentW, url, ln, cx)))))))
        )
        // Right Linear Properties sidebar (desktop wide mode)
        .when(twoCol && Boolean(issue), (el) => el.child(
          this.renderPropertiesPanel({
            issue, identifier, url, stateObj, priority, assigneeName, assigneeAvatar,
            creatorName, creatorAvatar, labels, due, projectName, projectColor,
            cycleLabel, branchName, link, mono, ln, cx,
          })
        )))
      // Transient error banner for task checkbox updates
      .when(Boolean(this.taskError), (el) => el.child(
        h_flex().id("linv-task-err").flex_none().w_full().px(16).py(8).gap(10).items_center()
          .bg(ln.delBg).border_t(1).border_color(ln.delFg)
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(ln.delFg).child(this.taskError))
          .child(div().id("linv-task-err-x").px(6).py(2).rounded(4).text_size(11.5).text_color(ln.delFg).cursor_pointer()
            .on_click((_e, cx2) => { this.taskError = null; cx2.notify(); }).child("✕"))
      ))
      // Bottom compare bar when 1st image has been Alt+Clicked
      .when(Boolean(picked), (el) => el.child(
        h_flex().id("linv-compare-bar").h(44).flex_none().w_full().px(16).gap(10).items_center()
          .bg(ln.surface).border_t(1).border_color(ln.accent)
          .when(Boolean(picked.relPath), (b) => b.child(
            div().flex_none().w(36).h(26).rounded(4).overflow_hidden().border_1().border_color(ln.accent).bg("#000000")
              .child(image(picked.relPath).w(36).h(26).flex_none())
          ))
          .child(div().flex_none().px(7).py(2).rounded(5).bg(ln.accent)
            .text_size(10.5).font_semibold().text_color(ln.accentFg)
            .child("1 / 2"))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(ln.fgStrong)
            .child(`${picked.label ? `"${picked.label}" selected — ` : ""}Click (or Alt+Click) a 2nd image to open side-by-side full screen`))
          .child(ghostBtn("linv-cmp-solo", "Open solo", (cx2) => {
            const p0 = linearCompare.pick;
            linearCompare.pick = null;
            cx2.notify();
            if (p0) this.openLightbox([p0]);
          }))
          .child(ghostBtn("linv-cmp-cancel", "Cancel (Esc)", (cx2) => {
            linearCompare.pick = null;
            cx2.notify();
          }))
      ));
  }
}
