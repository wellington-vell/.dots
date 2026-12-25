// Tab viewer mod for Herdr: renders syntax-highlighted files, diffs, and commits in full tabs.
// Uses `bat` for rich 24-bit syntax highlighting across 200+ languages (including Nix, TS, Rust, Go),
// with automatic fallback to GPUI's built-in Editor when `bat` is unavailable.
// Supports VS Code-style word wrap (Alt+Z), horizontal scrollbar, Ctrl+F in-file search, and line jump.
import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, ScrollHandle, Scrollbar, v_virtual_list, VirtualListScrollHandle, InputState, Input } from "gpui-base";
import { watchFolder, theme, settings, props, spaces, nextCommand, shared, home, closeOverlay } from "herdr";
import { isLightTheme, fileIcon } from "./lib/material-icons/icons.js";
import { normPath, viewerResourceKey, openViewerTab } from "./lib/viewer-tabs.js";
import { openExternal } from "./lib/rich/util.js";
import { initBlocks } from "./lib/rich/blocks.js";
import { isMarkdownPath, isSvgPath, isHtmlPath, under, isRasterImagePath } from "./files.js";
import { GitLoader } from "./git-loader.js";
import { MarkdownPreview } from "./markdown-preview.js";
import { HtmlPreview } from "./html-preview.js";
import { MediaPreview } from "./media-preview.js";

const wideGlyph = /[\p{Ideographic}\p{Emoji_Presentation}\p{Extended_Pictographic}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]/gu;

function isWideCodePoint(cp) {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3ffff)
  );
}

function displayColumns(text) {
  let columns = text.length;
  for (const glyph of text.match(wideGlyph) ?? []) {
    if (glyph.length === 1) columns++;
  }
  return columns;
}

const rowHeight = (size) => Math.ceil(size * 1.65), charWidth = (size) => size * 0.63;

// Splits a plain string into visual line ranges [start, end) fitting maxCols,
// preferring whitespace / hyphen / slash boundaries like VS Code word wrap.
function computeWrapRanges(text, maxCols) {
  if (!text || text.length === 0) return [[0, 0]];
  const ranges = [];
  const minWordBreak = Math.max(8, Math.floor(maxCols * 0.4));
  let start = 0, i = 0, col = 0, lastBreak = -1, lastBreakCol = 0;

  while (i < text.length) {
    const cp = text.codePointAt(i);
    const step = cp > 0xffff ? 2 : 1;
    const w = isWideCodePoint(cp) ? 2 : 1;

    if (col + w > maxCols && i > start) {
      if (lastBreak > start && lastBreakCol >= minWordBreak) {
        ranges.push([start, lastBreak]);
        start = lastBreak;
        i = start;
      } else {
        ranges.push([start, i]);
        start = i;
      }
      col = 0;
      lastBreak = -1;
      lastBreakCol = 0;
      continue;
    }

    col += w;
    i += step;
    if (cp === 0x20 || cp === 0x09 || cp === 0x2d || cp === 0x2f) {
      lastBreak = i;
      lastBreakCol = col;
    }
  }
  if (start < text.length || ranges.length === 0) {
    ranges.push([start, text.length]);
  }
  return ranges;
}

function sliceSpans(spans, segStart, segEnd) {
  if (!spans || spans.length === 0 || segEnd <= segStart) return [];
  const out = [];
  let pos = 0;
  for (const s of spans) {
    const len = s.text.length;
    const sEnd = pos + len;
    if (sEnd > segStart && pos < segEnd) {
      const a = Math.max(0, segStart - pos);
      const b = Math.min(len, segEnd - pos);
      if (b > a) out.push({ text: s.text.slice(a, b), color: s.color, bold: s.bold, italic: s.italic });
    }
    pos = sEnd;
    if (pos >= segEnd) break;
  }
  return out;
}

// Overlays search match ranges onto syntax spans for a single visual row.
function applyMatchHighlights(spans, text, rowMatches, charStart, charEnd, activeMatchIdx) {
  const local = [];
  for (const m of rowMatches) {
    if (m.end <= charStart || m.start >= charEnd) continue;
    local.push({
      start: Math.max(0, m.start - charStart),
      end: Math.min(charEnd - charStart, m.end - charStart),
      active: m.idx === activeMatchIdx,
    });
  }
  if (local.length === 0) return spans;
  const base = spans && spans.length > 0 ? spans : [{ text: text || " ", color: null, bold: false, italic: false }];
  const out = [];
  let pos = 0, mi = 0;

  for (const s of base) {
    let cursor = 0;
    const len = s.text.length;
    while (cursor < len) {
      const absPos = pos + cursor;
      while (mi < local.length && local[mi].end <= absPos) mi++;
      if (mi >= local.length || local[mi].start >= pos + len) {
        out.push({ ...s, text: s.text.slice(cursor), match: null });
        break;
      }
      const m = local[mi];
      if (m.start > absPos) {
        const cut = m.start - pos;
        out.push({ ...s, text: s.text.slice(cursor, cut), match: null });
        cursor = cut;
      }
      const mEnd = Math.min(len, m.end - pos);
      if (mEnd > cursor) {
        out.push({ ...s, text: s.text.slice(cursor, mEnd), match: m.active ? "active" : "other" });
        cursor = mEnd;
      }
    }
    pos += len;
  }
  return out;
}

function shortHomePath(abs) {
  const s = String(abs || "");
  const h = home();
  return s === h ? "~" : s.startsWith(h + "/") ? "~" + s.slice(h.length) : s;
}

// herdr-perf finds the class by this shape: `extends` one name.
const Base = MediaPreview(HtmlPreview(MarkdownPreview(GitLoader(View))));
export default class Viewer extends Base {
  init(initialProps, cx) {
    this.p = initialProps ?? props() ?? {};
    this.code = null;
    this.rows = [];
    this.rowsVer = 0;
    this.displayRows = [];
    this.displayKey = "";
    this.longest = 0;
    this.gutterChars = 4;
    this.add = 0;
    this.del = 0;
    this.lineCount = 0;
    this.loading = false;
    this.reloadShown = false;
    this.busy = false;
    this.error = null;
    this.staged = Boolean(this.p.staged);
    this.wrap = localStorage.getItem("viewer.wrap") !== "0";
    this.viewportWidth = 0;

    // SVG icon/image preview toggle (open .svg files directly in preview unless jumping to a line/search match)
    this.svgPreview = this.p.kind === "file" && isSvgPath(this.p.path) && typeof this.p.line !== "number" && !this.p.query;
    this.svgData = null;
    this.svgLoading = false;
    this.svgError = null;
    this.svgBg = isLightTheme(theme()) ? "light" : "dark";
    this.svgSize = 128;
    this.svgMode = "auto"; // "auto" | "mono" | "color"

    // Rich Markdown preview toggle (open .md/.markdown/.mdx files rendered unless jumping to a line/search match)
    this.mdPreview = this.p.kind === "file" && isMarkdownPath(this.p.path) && typeof this.p.line !== "number" && !this.p.query;
    this.mdParsed = null;
    this.mdLoading = false;
    this.mdError = null;
    this.mdMedia = new Map();
    this.mdViewportW = 0;
    this.mdScroll = ScrollHandle.new();

    // Rich HTML preview toggle (open .html/.htm files rendered unless jumping to a line/search match)
    this.htmlPreview = this.p.kind === "file" && isHtmlPath(this.p.path) && typeof this.p.line !== "number" && !this.p.query;
    this.htmlParsed = null;
    this.htmlLoading = false;
    this.htmlError = null;
    this.htmlMedia = new Map();
    this.htmlFailed = new Set();
    this.htmlSnap = null;
    this.htmlSnapLoading = false;
    this.htmlSnapFailed = false;
    this.htmlViewMode = "auto"; // auto | snapshot | static
    this.htmlViewportW = 0;
    this.htmlScroll = ScrollHandle.new();
    initBlocks(this);

    // Raster image preview (.png, .jpg, .webp, .gif, .bmp, .ico, .avif, .heic, .tiff, ...)
    this.imgData = null;
    this.imgLoading = false;
    this.imgError = null;
    this.imgBg = isLightTheme(theme()) ? "light" : "dark"; // "dark" | "light" | "gray"
    this.imgZoom = "fit"; // "fit" | 0.5 | 1 | 2 | 4
    this.imgStage = { width: 0, height: 0 };

    // In-file search (Ctrl+F)
    this.findOpen = false;
    this.findCase = false;
    this.findQuery = typeof this.p.query === "string" ? this.p.query : "";
    this.matches = [];
    this.matchesByRow = new Map();
    this.matchIdx = -1;
    this.findInput = InputState.new({
      value: this.findQuery,
      placeholder: "Find in file… (Enter / Shift+Enter)",
    });
    this.findInput.on("change", (_e, cx) => this.updateSearch(this.findInput.value(), cx));
    this.findInput.on("submit", (ev, cx) => this.stepMatch(ev?.shift ? -1 : 1, cx));

    // Jump-to-line target (from project search or deep links)
    this.pendingLine = typeof this.p.line === "number" ? this.p.line : null;
    this.jumpLine = this.pendingLine;
    this.lastJumpTs = 0;

    this.vlistScroll = VirtualListScrollHandle.new();
    this.handle = cx.focus_handle();
    this.myKey = null;
    this.registerTab(cx);

    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "focus") this.handle.focus();
        else if (cmd === "find") this.openFind(cx);
        else if (cmd === "toggle_wrap") this.toggleWrap(cx);
        cx.notify();
      }
    });

    if (this.p?.overlay) this.handle.focus();
    this.load(cx);
    this.startWatch(cx);
  }

  close() {
    this.watching = false;
    try { this.watchPending?.cancel(); } catch {}
    try { this.code?.release(); } catch {}
    try { this.findInput?.release(); } catch {}
    try { this.vlistScroll?.release(); } catch {}
  }

  registerTab() {
    const spaceId = this.p?.space || spaces().find((s) => s.active)?.id || "";
    this.myKey = viewerResourceKey(spaceId, this.p);
  }

  startWatch(cx) {
    if (!this.p?.root || this.p?.on || this.p?.kind === "commit") return;
    const root = this.p.root;
    this.watching = true;
    cx.spawn(async (cx) => {
      try {
        while (this.watching) {
          this.watchPending = watchFolder(root);
          const changed = await this.watchPending;
          if (!this.watching) return;
          if (changed?.length) this.load(cx);
        }
      } catch {}
    });
  }

  // The reload button. A local file is read in a few ms, so its spinner stays long enough to be seen.
  // (load() itself doesn't redraw at the start: it also runs at every change in the folder.)
  reload(cx) {
    this.reloadShown = true;
    this.load(cx);
    cx.notify();
    cx.timer.after(450, (cx2) => { this.reloadShown = false; cx2.notify(); });
  }

  setRows(rows) {
    this.rows = rows;
    this.rowsVer++;
    this.displayKey = "";
    let longest = 0, maxNum = 0;
    for (const r of rows) {
      const cols = displayColumns(r.text || "");
      if (cols > longest) longest = cols;
      if ((r.number ?? 0) > maxNum) maxNum = r.number;
    }
    this.longest = longest;
    this.gutterChars = Math.max(4, String(maxNum).length);
    this.recomputeMatches(false);
  }

  recomputeMatches(resetIndex = true) {
    const q = this.findQuery;
    this.matches = [];
    this.matchesByRow = new Map();
    if (!q) {
      this.matchIdx = -1;
      return;
    }
    const needle = this.findCase ? q : q.toLowerCase();
    const nLen = needle.length;
    for (let r = 0; r < this.rows.length; r++) {
      const row = this.rows[r];
      if (row.kind === "@") continue;
      const text = row.text || "";
      const hay = this.findCase ? text : text.toLowerCase();
      let from = 0;
      while (from <= hay.length - nLen) {
        const idx = hay.indexOf(needle, from);
        if (idx < 0) break;
        const m = { idx: this.matches.length, rowIdx: r, start: idx, end: idx + nLen };
        this.matches.push(m);
        let arr = this.matchesByRow.get(r);
        if (!arr) { arr = []; this.matchesByRow.set(r, arr); }
        arr.push(m);
        from = idx + Math.max(1, nLen);
      }
    }
    if (this.matches.length === 0) {
      this.matchIdx = -1;
    } else if (resetIndex || this.matchIdx < 0 || this.matchIdx >= this.matches.length) {
      this.matchIdx = 0;
    }
  }

  ensureDisplayRows(size, isDiff) {
    const gw = this.gutter(size) + (isDiff ? 14 : 0);
    const maxCols = this.wrap && this.viewportWidth > 0
      ? Math.max(20, Math.floor((this.viewportWidth - gw - 28) / charWidth(size)))
      : 0;
    const key = `${this.rowsVer}|${this.wrap ? maxCols : 0}|${size}`;
    if (this.displayKey === key) return this.displayRows;
    this.displayKey = key;

    if (!this.wrap || maxCols <= 0) {
      this.displayRows = this.rows.map((row, idx) => ({
        ...row,
        sourceIdx: idx,
        charStart: 0,
        charEnd: (row.text || "").length,
        cont: false,
      }));
      return this.displayRows;
    }

    const out = [];
    for (let idx = 0; idx < this.rows.length; idx++) {
      const row = this.rows[idx];
      if (row.kind === "@") {
        out.push({ ...row, sourceIdx: idx, charStart: 0, charEnd: (row.text || "").length, cont: false });
        continue;
      }
      const text = row.text || "";
      if (displayColumns(text) <= maxCols) {
        out.push({ ...row, sourceIdx: idx, charStart: 0, charEnd: text.length, cont: false });
        continue;
      }
      const ranges = computeWrapRanges(text, maxCols);
      for (let s = 0; s < ranges.length; s++) {
        const [a, b] = ranges[s];
        out.push({
          kind: row.kind,
          number: s === 0 ? row.number : undefined,
          lineNumber: row.number,
          text: text.slice(a, b) || " ",
          spans: row.spans ? sliceSpans(row.spans, a, b) : null,
          sourceIdx: idx,
          charStart: a,
          charEnd: b,
          cont: s > 0,
        });
      }
    }
    this.displayRows = out;
    return out;
  }

  scrollToSource(sourceIdx, charOffset = 0) {
    if (!this.displayRows.length) return;
    let vis = this.displayRows.findIndex(
      (d) => d.sourceIdx === sourceIdx && charOffset >= d.charStart && (charOffset < d.charEnd || d.charStart === d.charEnd)
    );
    if (vis < 0) vis = this.displayRows.findIndex((d) => d.sourceIdx === sourceIdx);
    if (vis >= 0) this.vlistScroll.scroll_to_item(vis, "center");
  }

  scrollToLineNumber(lineNum) {
    if (!lineNum || !this.rows.length) return;
    const idx = this.rows.findIndex((r) => r.number === lineNum);
    if (idx >= 0) this.scrollToSource(idx, 0);
  }

  openFind(cx) {
    if (this.mdPreview) this.mdPreview = false;
    this.findOpen = true;
    const val = this.findInput.value();
    this.findInput.focus();
    if (val) this.findInput.set_selected_range({ start: 0, end: val.length });
    if (this.findQuery && this.matches.length > 0 && this.matchIdx >= 0) {
      const m = this.matches[this.matchIdx];
      this.scrollToSource(m.rowIdx, m.start);
    }
    cx.notify();
  }

  closeFind(cx) {
    this.findOpen = false;
    this.findInput.blur();
    this.handle.focus();
    cx.notify();
  }

  updateSearch(query, cx) {
    this.findQuery = query ?? "";
    this.recomputeMatches(true);
    if (this.matchIdx >= 0 && this.matches[this.matchIdx]) {
      const m = this.matches[this.matchIdx];
      this.scrollToSource(m.rowIdx, m.start);
    }
    cx.notify();
  }

  toggleFindCase(cx) {
    this.findCase = !this.findCase;
    this.recomputeMatches(true);
    if (this.matchIdx >= 0 && this.matches[this.matchIdx]) {
      const m = this.matches[this.matchIdx];
      this.scrollToSource(m.rowIdx, m.start);
    }
    cx.notify();
  }

  stepMatch(delta, cx) {
    if (!this.matches.length) return;
    this.matchIdx = (this.matchIdx + delta + this.matches.length) % this.matches.length;
    const m = this.matches[this.matchIdx];
    this.scrollToSource(m.rowIdx, m.start);
    cx.notify();
  }

  toggleWrap(cx) {
    this.wrap = !this.wrap;
    this.displayKey = "";
    localStorage.setItem("viewer.wrap", this.wrap ? "1" : "0");
    cx.notify();
  }

  checkPendingJump(size, isDiff, cx) {
    const j = shared("hub.viewer.jump");
    if (j && j.ts && j.ts !== this.lastJumpTs && j.key && j.key === this.myKey) {
      this.lastJumpTs = j.ts;
      this.jumpLine = typeof j.line === "number" ? j.line : null;
      this.pendingLine = this.jumpLine;
      const nextQuery = typeof j.query === "string" && j.query ? j.query : null;
      if (this.mdPreview && (this.jumpLine || nextQuery)) this.mdPreview = false;
      if (this.htmlPreview && (this.jumpLine || nextQuery)) this.htmlPreview = false;
      if (nextQuery) {
        this.findQuery = nextQuery;
        this.recomputeMatches(false);
        if (this.jumpLine) {
          const near = this.matches.findIndex((m) => this.rows[m.rowIdx]?.number === this.jumpLine);
          if (near >= 0) this.matchIdx = near;
        }
        cx.timer.after(0, (cx) => {
          this.findInput.set_value(nextQuery);
          cx.notify();
        });
      }
    }
    if (this.pendingLine && this.rows.length > 0) {
      const targetLine = this.pendingLine;
      this.pendingLine = null;
      this.ensureDisplayRows(size, isDiff);
      cx.timer.after(0, (cx) => {
        this.scrollToLineNumber(targetLine);
        cx.notify();
      });
    }
  }

  openSourceFile() {
    const p = this.p;
    if (!p?.root || !p?.path) return;
    const name = p.path.split("/").pop();
    void openViewerTab(name, { kind: "file", root: p.root, path: p.path, on: p.on }, p.space ? { space: p.space } : {});
  }

  gutter(size) { return Math.ceil(this.gutterChars * charWidth(size)) + 14; }

  renderSpans(spans, fallbackText, t) {
    if (!spans || spans.length === 0) return div().flex_1().min_w(0).child(fallbackText || " ");
    return h_flex().flex_1().min_w(0).items_center().children(
      spans.map((s) => {
        let el = div().flex_none().text_color(s.match === "active" ? "#11111b" : (s.color ?? t.foreground)).child(s.text);
        if (s.bold || s.match === "active") el = el.font_semibold();
        if (s.match === "active") el = el.bg(t.ansi3 ?? "#f9e2af").rounded(2);
        else if (s.match === "other") el = el.bg((t.ansi3 ?? "#f9e2af") + "38").rounded(2);
        return el;
      })
    );
  }

  renderRow(row, t, size, isDiff) {
    const height = rowHeight(size);
    if (row.kind === "@") {
      return div().w_full().px(14).h(height).flex_none().flex().items_center().truncate().bg(t.raised).text_color(t.dim).child(row.text);
    }
    const rowMatches = this.findQuery ? this.matchesByRow.get(row.sourceIdx) : null;
    const spans = rowMatches
      ? applyMatchHighlights(row.spans, row.text, rowMatches, row.charStart, row.charEnd, this.matchIdx)
      : row.spans;
    const hasActiveMatch = Boolean(rowMatches && this.matchIdx >= 0 && rowMatches.some((m) => m.idx === this.matchIdx));
    const isJumpRow = this.jumpLine !== null && (row.number === this.jumpLine || row.lineNumber === this.jumpLine);

    const sign = row.cont ? " " : (row.kind === "+" ? "+" : row.kind === "-" ? "−" : " ");
    const signColor = row.kind === "+" ? t.ansi2 : row.kind === "-" ? t.ansi1 : t.dim;
    return h_flex()
      .w_full()
      .h(height)
      .flex_none()
      .items_center()
      .when(row.kind === "+", (e) => e.bg(t.ansi2 + "1a"))
      .when(row.kind === "-", (e) => e.bg(t.ansi1 + "1a"))
      .when(row.kind === "code" && hasActiveMatch, (e) => e.bg((t.ansi3 ?? "#f9e2af") + "14"))
      .when(row.kind === "code" && !hasActiveMatch && isJumpRow, (e) => e.bg(t.accent + "20"))
      .child(div().w(this.gutter(size)).pr(12).flex_none().text_right().text_color(t.dim).child(row.number === undefined ? "" : String(row.number)))
      .when(isDiff, (e) => e.child(div().w(14).flex_none().text_color(signColor).child(sign)))
      .child(this.renderSpans(spans, row.text, t));
  }

  render(cx) {
    const p = this.p;
    const t = theme(), light = isLightTheme(t), font = settings(), size = font.font_size ?? 14;
    const zoom = font.zoom ?? 1;
    const name = p.path ? p.path.split("/").pop() : (p.hash ?? "");
    const isDiff = p.kind !== "file";
    const useVirtual = p.kind !== "file" || this.rows.length > 0;

    if (useVirtual) {
      this.checkPendingJump(size, isDiff, cx);
    }
    const displayRows = useVirtual ? this.ensureDisplayRows(size, isDiff) : [];
    const contentWidth = Math.max(
      this.viewportWidth || 400,
      Math.ceil(this.longest * charWidth(size)) + this.gutter(size) + (isDiff ? 14 : 0) + 48
    );

    const reloading = this.loading || this.reloadShown;
    const headerBtn = (id, label, tip, onClick, active = false) => div()
      .id(id)
      .px(8)
      .h(22)
      .flex()
      .items_center()
      .rounded(5)
      .bg(active ? t.selected : t.raised)
      .border_1()
      .border_color(active ? t.accent : t.border)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .text_size(11)
      .text_color(active ? t.accent : t.foreground)
      .tooltip(tip)
      .on_click((_e, cx) => onClick(cx))
      .child(label);

    const findCount = !this.findQuery
      ? ""
      : this.matches.length === 0
        ? "No results"
        : `${this.matchIdx + 1} / ${this.matches.length}`;
    const overlayId = this.p?.overlay ?? props()?.overlay ?? null;

    return v_flex().id("viewer").size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13)
      .track_focus(this.handle)
      .on_key_down((ev, cx) => {
        const mod = Boolean(ev.modifiers?.control || ev.modifiers?.platform);
        const shift = Boolean(ev.modifiers?.shift);
        const alt = Boolean(ev.modifiers?.alt);
        const k = (ev.key ?? "").toLowerCase();
        if (mod && !shift && !alt && k === "f") {
          cx.stop_propagation();
          if (this.mdPreview) this.mdPreview = false;
          if (this.htmlPreview) this.htmlPreview = false;
          this.openFind(cx);
          return;
        }
        if (alt && !mod && !shift && k === "z") {
          cx.stop_propagation();
          this.toggleWrap(cx);
          return;
        }
        if (k === "f3" && this.findQuery) {
          cx.stop_propagation();
          this.stepMatch(shift ? -1 : 1, cx);
          return;
        }
        if (k === "escape") {
          if (this.findOpen) {
            cx.stop_propagation();
            this.closeFind(cx);
          } else if (overlayId) {
            cx.stop_propagation();
            closeOverlay(overlayId);
          }
        }
      })
      // Header bar
      .child(h_flex().h(36).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .when(p.kind !== "commit", (el) => el.child(image(fileIcon(name, light, p.path ?? "")).size(16).flex_none()))
        .when(p.kind === "commit", (el) => el.child(div().size(9).rounded(5).flex_none().bg(p.color ?? t.accent)))
        .when(p.kind === "commit", (el) => el.child(div().flex_none().font_semibold().text_size(12.5).child(String(p.hash || String(p.fullHash ?? "").slice(0, 7)))))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_medium().text_color(p.kind === "commit" ? t.dim : t.foreground)
          .child(
            p.kind === "commit"
              ? ([p.author || this.commitMeta?.author, p.when || this.commitMeta?.when].filter(Boolean).join(" · ") || p.repoName || "")
              : (() => {
                  const spFolder = spaces().find((s) => s.id === p.space)?.folder;
                  const normRoot = p.root ? normPath(p.root) : "";
                  const normSp = spFolder ? normPath(spFolder) : "";
                  if (normRoot && normSp && normRoot !== normSp && !normRoot.startsWith(normSp + "/")) {
                    return shortHomePath(under(normRoot, p.path ?? ""));
                  }
                  return String(p.path ?? "");
                })()
          ))
        .when(p.kind === "file" && this.lineCount > 0, (el) => el.child(div().text_size(11).text_color(t.dim).child(`${this.lineCount} lines`)))
        .when(p.kind === "diff", (el) => el.child(
          div().px(6).h(19).flex().items_center().rounded(4).bg(t.raised).text_size(10.5).text_color(this.staged ? t.ansi2 : t.muted)
            .child(this.staged ? "Staged" : "Working Tree")
        ))
        .when(p.kind !== "file" && this.add > 0, (el) => el.child(div().text_size(11.5).text_color(t.ansi2).child(`+${this.add}`)))
        .when(p.kind !== "file" && this.del > 0, (el) => el.child(div().text_size(11.5).text_color(t.ansi1).child(`−${this.del}`)))
        .when(p.kind === "commit" && Boolean(p.url), (el) => el
          .child(headerBtn("v-commit-browser", "Browser", "Open commit on GitHub", () => openExternal(p.url))))
        .when(p.kind === "diff", (el) => el
          .child(headerBtn("v-open-file", "Open File", "Open file", () => this.openSourceFile()))
          .child(headerBtn("v-stage", this.staged ? "Unstage" : "Stage", this.staged ? "Unstage file" : "Stage file", (cx) => this.toggleStage(cx))))
        .when(p.kind !== "commit" && isSvgPath(p.path), (el) => el
          .child(headerBtn("v-svg-preview", "Preview", this.svgPreview ? "Show SVG source" : "Preview SVG icon", (cx) => this.toggleSvgPreview(cx), this.svgPreview)))
        .when(p.kind === "file" && isMarkdownPath(p.path), (el) => el
          .child(headerBtn("v-md-preview", "Preview", this.mdPreview ? "Show Markdown source" : "Render Markdown preview", (cx) => this.toggleMdPreview(cx), this.mdPreview)))
        .when(p.kind === "file" && isHtmlPath(p.path), (el) => el
          .child(headerBtn("v-html-preview", "Preview", this.htmlPreview ? "Show HTML source" : "Render HTML preview", (cx) => this.toggleHtmlPreview(cx), this.htmlPreview))
          .child(headerBtn("v-html-browser", "Browser", "Open in external browser", () => p.root && openExternal(under(p.root, p.path)))))
        .when(!(p.kind !== "commit" && isRasterImagePath(p.path)) && !(this.mdPreview && p.kind === "file" && isMarkdownPath(p.path)) && !(this.htmlPreview && p.kind === "file" && isHtmlPath(p.path)), (el) => el
          .child(headerBtn("v-find", "Find", "Find in file (Ctrl+F)", (cx) => this.findOpen ? this.closeFind(cx) : this.openFind(cx), this.findOpen))
          .child(headerBtn("v-wrap", "Wrap", this.wrap ? "Word wrap ON (Alt+Z to disable)" : "Word wrap OFF (Alt+Z to enable)", (cx) => this.toggleWrap(cx), this.wrap)))
        .child(headerBtn("v-reload", reloading ? svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.accent).spin(900) : "↻",
          reloading ? "Reloading…" : "Reload", (cx) => this.reload(cx)).w(28).px(0).justify_center())
        .when(Boolean(overlayId), (el) => el.child(headerBtn("v-close", "×", "Close (Esc)", () => closeOverlay(overlayId)))))
      // In-file find bar (Ctrl+F)
      .when(this.findOpen, (el) => el.child(
        h_flex().h(36).flex_none().px(14).gap(6).items_center().bg(t.chrome).border_b(1).border_color(t.border)
          .child(h_flex().flex_1().max_w(380).h(26).px(8).gap(6).items_center().rounded(6).border_1().border_color(t.accent).bg(t.background)
            .child(svg("mods/workspace-chrome/search.svg").size(12).flex_none().text_color(t.dim))
            .child(Input.new(this.findInput).flex_1().min_w(0).h_full().text_size(12).text_color(t.foreground)))
          .child(headerBtn("vf-case", "Aa", "Match Case", (cx) => this.toggleFindCase(cx), this.findCase))
          .when(Boolean(findCount), (cEl) => cEl.child(
            div().px(4).text_size(11).text_color(this.matches.length === 0 ? t.ansi1 : t.dim).child(findCount)
          ))
          .child(headerBtn("vf-prev", "↑", "Previous match (Shift+Enter)", (cx) => this.stepMatch(-1, cx)))
          .child(headerBtn("vf-next", "↓", "Next match (Enter)", (cx) => this.stepMatch(1, cx)))
          .child(headerBtn("vf-close", "×", "Close (Esc)", (cx) => this.closeFind(cx)))
      ))
      // Commit subject banner
      .when(p.kind === "commit" && Boolean((p.subject || this.commitMeta?.subject) || (Array.isArray(p.refs) && p.refs.length > 0)), (el) => el.child(
        h_flex().flex_none().px(14).py(8).gap(8).items_center().border_b(1).border_color(t.border)
          .child(div().flex_1().min_w(0).text_size(13).font_medium().text_color(t.foreground).child(String(p.subject || this.commitMeta?.subject || "")))
          .when(Array.isArray(p.refs) && p.refs.length > 0, (rEl) => rEl.child(
            h_flex().flex_none().gap(4).children(p.refs.map((r, i) =>
              div().id(`vref-${i}`).h(18).px(7).flex().items_center().rounded(9).bg(r.kind === "tag" ? t.raised : (p.color ?? t.accent))
                .text_size(11).font_semibold().text_color(r.kind === "tag" ? t.foreground : "#0d1117").child(String(r.label ?? ""))
            ))
          ))
      ))
      // Body: raster image preview, SVG preview, Markdown preview, HTML preview, bat-highlighted virtualized code/diff view, or fallback Editor
      .when(p.kind !== "commit" && isRasterImagePath(p.path), (el) => el.child(this.renderImagePreview(t)))
      .when(this.svgPreview && isSvgPath(p.path), (el) => el.child(this.renderSvgPreview(t, cx)))
      .when(this.mdPreview && p.kind === "file" && isMarkdownPath(p.path), (el) => el.child(this.renderMarkdownPreview(t, light, cx)))
      .when(this.htmlPreview && p.kind === "file" && isHtmlPath(p.path), (el) => el.child(this.renderHtmlPreview(t, light, cx)))
      .when(!(p.kind !== "commit" && isRasterImagePath(p.path)) && !(this.svgPreview && isSvgPath(p.path)) && !(this.mdPreview && p.kind === "file" && isMarkdownPath(p.path)) && !(this.htmlPreview && p.kind === "file" && isHtmlPath(p.path)) && !useVirtual, (el) => el.child(
        this.code
          ? Editor.new(this.code).font_family(font.font_family ?? "JetBrains Mono").text_size(size).flex_1().min_h(0)
          : div().p(16).text_color(t.dim).child(this.error || (this.loading ? "Loading…" : "Empty file"))
      ))
      .when(!(p.kind !== "commit" && isRasterImagePath(p.path)) && !(this.svgPreview && isSvgPath(p.path)) && !(this.mdPreview && p.kind === "file" && isMarkdownPath(p.path)) && !(this.htmlPreview && p.kind === "file" && isHtmlPath(p.path)) && useVirtual, (el) => el.child(
        this.error
          ? div().p(16).text_color(t.ansi1).child(String(this.error))
          : div().id("viewer-body").flex_1().min_h(0).relative().py(6).font_family(font.font_family ?? "JetBrains Mono").text_size(size)
              .on_mouse_down("left", () => this.handle.focus())
              .on_size_change((sz, cx) => {
                const w = Math.floor((sz?.width ?? 0) / zoom);
                if (w > 0 && Math.abs(w - this.viewportWidth) >= 2) {
                  this.viewportWidth = w;
                  cx.notify();
                }
              })
              .child(div().id("viewer-x").size_full().overflow_x_scroll()
                .child(div().w_full().when(!this.wrap, (d) => d.min_w(contentWidth)).h_full()
                  .child(v_virtual_list("viewer-lines", displayRows.length, rowHeight(size), (i) => `${displayRows[i]?.sourceIdx ?? i}:${displayRows[i]?.charStart ?? 0}`,
                    (range) => displayRows.slice(range.start, range.end).map((row) => this.renderRow(row, t, size, isDiff)))
                    .track_scroll(this.vlistScroll)
                    .size_full())))
              .child(Scrollbar.vertical("viewer-lines").viewport_from_layout().absolute().inset_0())
              .child(Scrollbar.horizontal("viewer-x").viewport_from_layout().mode(this.wrap ? "hover" : "always").absolute().inset_0())
      ));
  }
}
