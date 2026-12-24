// Full-tab Linear Issue viewer with a Linear-native UI:
// - Neutral obsidian/charcoal Linear palette + Linear indigo accent (dark & light)
// - Minimal single-row breadcrumb bar (Team › Parent › Identifier)
// - Two-column layout: borderless document-style title & description + threaded Activity comments
//   on the left, and a dedicated Properties inspector sidebar on the right
// - Reuses only the low-level rendering primitives (markdown, media, highlight, diagrams, lightbox).

import { div, image, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, exec, theme, settings, props, run, closeOverlay } from "herdr";
import { parseRichBody, } from "./lib/rich/media.js";
import { prewarmBlocks, estimateBlocksHeight } from "./lib/rich/markdown.js";
import { highlightKey } from "./lib/rich/highlight.js";
import { mermaidKey } from "./lib/rich/diagrams.js";
import Lightbox from "./lib/rich/lightbox.js";
import { RichView } from "./lib/rich/view.js";
import { ago, isLightHex, openExternal as openExternalUrl } from "./lib/rich/util.js";
import { linearCacheGet, linearCacheUpsert } from "./lib/linear-cache.js";
import { linearTabs, linearTabKey, openGhTab, openLinearTab } from "./lib/issue-tabs.js";

const linearCompare = globalThis[Symbol.for("herdr.linearComparePick.v1")] ??= { pick: null };
const linearExpandedComments = globalThis[Symbol.for("herdr.linearExpandedComments.v1")] ??= new Map();

const ICON = {
  copy: "assets/octicons/copy.svg",
  check: "assets/octicons/check.svg",
  external: "assets/octicons/link-external.svg",
  issueOpen: "assets/octicons/issue-opened.svg",
  prOpen: "assets/octicons/git-pull-request.svg",
  branch: "mods/workspace-chrome/git-branch.svg",
};

// Linear color tokens (Obsidian Dark & Crisp Neutral Light) — distinct from GitHub Primer.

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

function openGhTabFromUrl(url, fallbackTitle = "") {
  const m = String(url || "").match(/^https?:\/\/github\.com\/([^/]+\/[^/]+)\/(pull|issues)\/(\d+)(?:[/?#].*)?$/i);
  if (!m) return false;
  openGhTab(m[2].toLowerCase() === "pull" ? "pr" : "issue", { repoName: m[1], number: Number(m[3]), title: fallbackTitle || `${m[1]}#${m[3]}`, url });
  return true;
}

function openSmartUrl(url, titleHint = "") {
  if (!url) return;
  const linM = String(url).match(/^https?:\/\/linear\.app\/[^/]+\/issue\/([A-Z][A-Z0-9]*-\d+)(?:\/[^\s#?]*)?/i);
  if (linM) {
    openLinearTab({ identifier: linM[1].toUpperCase(), title: titleHint, url });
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

// How RichView draws this viewer's media and markdown: names, sizes and palette keys.
const RICH = {
  mod: "linear-view", compare: linearCompare, r: 8, soft: "borderSubtle", dim: "fgSubtle", primary: "accent",
  tagBg: "accentSoft", tagFg: "link", stageBg: "#090a0c", loadW: 380, loadH: 42, maxImageH: 500,
  maxVideoW: 720, maxVideoH: 460, barH: 3, compareLabel: "Compare",
  emptyText: "No description", emptyItalic: false,
};

export default class LinearView extends RichView {
  init(initialProps, cx) {
    this.p = initialProps ?? props() ?? {};
    if (this.p?.role === "lightbox") {
      this.lightbox = new Lightbox();
      this.lightbox.init(this.p, cx);
      return;
    }
    this.lightbox = null;
    this.handle = cx.focus_handle();
    if (this.p?.overlay) this.handle.focus();
    this.scroll = ScrollHandle.new();
    this.sideScroll = ScrollHandle.new();
    this.width = 960;
    this.loading = false;
    this.error = null;
    this.issue = null;
    this.bodyParsed = { blocks: [], mediaList: [], htmlLinks: new Map() };
    this.comments = [];
    this.github = [];      // PRs and issues the local cache links to this issue
    this.cachedAt = null;  // when the copy on screen was synced, or null once Linear answered
    if (!this.initRich(cx)) return;
    this.load(cx);
  }

  close() {
    this.scroll?.release();
    this.sideScroll?.release();
  }

  get rich() { return RICH; }
  palette() { return linearTheme(theme()); }
  openLink(url) { return openSmartUrl(url); }
  lightboxTitle() {
    const id = this.issue?.identifier || this.p?.identifier || "";
    return id ? `${id}${this.issue?.title ? ` · ${this.issue.title}` : ""}` : "";
  }
  commentBodies() { return this.comments.flatMap((c) => [c.parsed, ...(c.replies ?? []).map((r) => r.parsed)]); }

  registerTab() {
    const space = spaces().find((s) => s.active);
    const activeTab = space?.tabs?.find((t) => t.active);
    const k = linearTabKey(space?.id ?? "", this.p?.identifier);
    if (k && activeTab && panes().some((pn) => pn.tab === activeTab.id && pn.mod === "linear-view")) {
      linearTabs.set(k, activeTab.id);
    }
  }

  toggleTaskCheckbox(target, markerOffset, nextChecked, cx) {
    if (!target || typeof target.getBody !== "function" || !target.id) return;
    // The whole text is sent back, so ticking a box in an old copy would undo newer edits.
    if (this.cachedAt !== null) return;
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
    const identifier = this.issue?.identifier;
    const isComment = target.kind === "comment";
    const mutation = isComment ? UPDATE_COMMENT_BODY_MUTATION : UPDATE_ISSUE_DESC_MUTATION;
    const vars = isComment ? { id: target.id, body: nextBody } : { id: target.id, description: nextBody };
    cx.spawn(async (cx) => {
      const res = await exec("linear", [
        "api", "--no-input", "--variables-json", JSON.stringify(vars), mutation,
      ], { timeout: 20_000 }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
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
      if (ok && identifier) void linearCacheUpsert(identifier);
      if (this.seq !== seq) return;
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

  load(cx) {
    const id = this.p?.identifier;
    if (!id) return;
    this.loading = true;
    this.error = null;
    const seq = (this.seq = (this.seq ?? 0) + 1);
    cx.notify();

    cx.spawn(async (cx) => {
      // The local copy is on screen while Linear answers, and stays if it can't.
      let cachedMedia = [];
      const cachedPromise = linearCacheGet(id).then((cached) => {
        if (this.seq !== seq || !cached.found) return null;
        this.github = cached.github ?? [];
        if (!this.issue) {
          this.cachedAt = cached.syncedAt || 0;
          cachedMedia = this.show(cached.issue, cached.issue.comments?.nodes ?? [], seq, cx);
        } else cx.notify();
        return cached.issue;
      }).catch(() => null);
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

        const comments = [...commentById.values()];
        this.cachedAt = null;
        this.loading = false;
        const media = this.show(issue, comments, seq, cx);
        void cachedPromise.then((cached) => {
          const known = cached?.updatedAt === issue.updatedAt && cached.comments?.nodes?.length === comments.length;
          if (!known) return linearCacheUpsert(id);
        });
        await this.loadMedia(media, token, seq, cx);
      } catch (e) {
        await cachedPromise;
        if (this.seq === seq) {
          this.error = String(e?.message ?? e);
          this.loading = false;
          cx.notify();
          if (this.cachedAt !== null) await this.loadMedia(cachedMedia, "", seq, cx); // those already downloaded
        }
      }
    });
  }

  // Puts an issue on screen, and returns the images and videos in it.
  show(issue, commentNodes, seq, cx) {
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

    const rawComments = [...commentNodes].sort((a, b) =>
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

    cx.notify();

    if (mermaidQueue.length) {
      for (const mCode of mermaidQueue) this.requestMermaid(mCode, ln.isLight, cx);
    }

    this.highlightAll(codeQueue, ln.batTheme, seq, cx);
    this.loadAvatars(avatarUrls, seq, cx);
    return allMedia.values();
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
            .on_click(() => openLinearTab({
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
            .on_click(() => openLinearTab({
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
    const attached = issue?.attachments?.nodes ?? [];
    const attachedUrls = new Set(attached.map((a) => a.url));
    const attachments = [...attached, ...this.github.filter((g) => g.url && !attachedUrls.has(g.url)).map((g) => ({
      id: `${g.repoName}-${g.number}`, title: g.title, url: g.url,
      subtitle: [`${g.repoName}#${g.number}`, g.draft && g.state === "OPEN" ? "draft" : g.state.toLowerCase()].filter(Boolean).join(" · "),
    }))];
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

    const overlayId = this.p?.overlay ?? props()?.overlay ?? null;
    return v_flex().id("linear-view").size_full().min_h(0).overflow_hidden().bg(ln.canvas).text_color(ln.fg).text_size(14)
      .track_focus(this.handle)
      .on_key_down((ev, cx) => {
        if (ev.key === "escape") {
          if (linearCompare.pick) {
            linearCompare.pick = null;
            cx.stop_propagation();
            cx.notify();
          } else if (overlayId) {
            closeOverlay(overlayId);
            cx.stop_propagation();
          }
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
              .on_click(() => openLinearTab({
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
          .child(ghostBtn("linv-reload", "↻", (cx2) => this.load(cx2)))
          .when(Boolean(overlayId), (el) => el.child(ghostBtn("linv-close", "×", () => closeOverlay(overlayId)).tooltip("Close (Esc)")))))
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
                .text_color(ln.delFg).child(this.cachedAt !== null ? `Couldn't reach Linear, so this is the copy from ${ago(this.cachedAt) || "an earlier sync"}: ${this.error}` : `Couldn't load: ${this.error}`)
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
