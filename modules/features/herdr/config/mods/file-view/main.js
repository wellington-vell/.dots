// Tab viewer mod for Herdr: renders syntax-highlighted files, diffs, and commits in full tabs.
// Uses `bat` for rich 24-bit syntax highlighting across 200+ languages (including Nix, TS, Rust, Go),
// with automatic fallback to GPUI's built-in Editor when `bat` is unavailable.
// Supports VS Code-style word wrap (Alt+Z), horizontal scrollbar, Ctrl+F in-file search, and line jump.
import * as fs from "fs/promises";
import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, ScrollHandle, Scrollbar, v_virtual_list, VirtualListScrollHandle, InputState, Input } from "gpui-base";
import { exec, readTextFile, watchFolder, theme, settings, props, spaces, nextCommand, shared, appHome, checking, home, openOverlay } from "herdr";
import { isLightTheme, fileIcon } from "./lib/material-icons/icons.js";
import { normPath, viewerResourceKey, openViewerTab, hydrateViewerTabs } from "./lib/viewer-tabs.js";
import { parseAnsi, highlightCode, highlightKey } from "./lib/rich/highlight.js";
import { hashStr, openExternal } from "./lib/rich/util.js";
import { parseRichBody } from "./lib/rich/media.js";
import { renderMarkdownBlocks, prewarmBlocks } from "./lib/rich/markdown.js";
import { renderMermaidDiagram, mermaidKey } from "./lib/rich/diagrams.js";
import Lightbox from "./lib/rich/lightbox.js";

const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", cjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
const under = (root, path) => `${root.endsWith("/") ? root : root + "/"}${path}`;
const isSvgPath = (path) => Boolean(path && /\.svg$/i.test(String(path)));
const isMarkdownPath = (path) => Boolean(path && /\.(?:md|markdown|mdx)$/i.test(String(path)));
const RASTER_IMG_RE = /\.(png|jpe?g|jfif|gif|webp|bmp|ico|avif|heic|heif|tiff?|tga|pbm|pgm|ppm|qoi|jxl)$/i;
const NATIVE_IMG_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp"]);
const isRasterImagePath = (path) => Boolean(path && RASTER_IMG_RE.test(String(path)));
const countLines = (text) => text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;

function formatBytes(n) {
  const b = Number(n) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

function decodeBase64(b64) {
  const s = String(b64 || "").replace(/[^A-Za-z0-9+/=]/g, "");
  const lut = new Int16Array(128).fill(-1);
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (let i = 0; i < 64; i++) lut[chars.charCodeAt(i)] = i;
  const pad = s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0;
  const out = new Uint8Array(Math.max(0, ((s.length * 3) >> 2) - pad));
  let o = 0;
  for (let i = 0; i + 3 < s.length; i += 4) {
    const a = lut[s.charCodeAt(i)] ?? 0;
    const b = lut[s.charCodeAt(i + 1)] ?? 0;
    const c = lut[s.charCodeAt(i + 2)] ?? 0;
    const d = lut[s.charCodeAt(i + 3)] ?? 0;
    const n = (a << 18) | (b << 12) | ((c < 0 ? 0 : c) << 6) | (d < 0 ? 0 : d);
    if (o < out.length) out[o++] = (n >> 16) & 0xff;
    if (o < out.length) out[o++] = (n >> 8) & 0xff;
    if (o < out.length) out[o++] = n & 0xff;
  }
  return out;
}

function hashBytes(u8) {
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  const step = u8.length > 65536 ? Math.floor(u8.length / 16384) : 1;
  for (let i = 0; i < u8.length; i += step) {
    const c = u8[i];
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  h1 = Math.imul(h1 ^ u8.length, 0x01000193) >>> 0;
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

function parseImageDimensions(u8) {
  if (!u8 || u8.length < 12) return { width: 0, height: 0 };
  const u16be = (i) => (u8[i] << 8) | u8[i + 1];
  const u16le = (i) => u8[i] | (u8[i + 1] << 8);
  const u32be = (i) => ((u8[i] << 24) | (u8[i + 1] << 16) | (u8[i + 2] << 8) | u8[i + 3]) >>> 0;
  const i32le = (i) => (u8[i] | (u8[i + 1] << 8) | (u8[i + 2] << 16) | (u8[i + 3] << 24)) | 0;
  if (u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47 && u8.length >= 24) {
    return { width: u32be(16), height: u32be(20) };
  }
  if (u8[0] === 0x47 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x38) {
    return { width: u16le(6), height: u16le(8) };
  }
  if (u8[0] === 0x42 && u8[1] === 0x4d && u8.length >= 26) {
    return { width: Math.abs(i32le(18)), height: Math.abs(i32le(22)) };
  }
  if (u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46 &&
      u8[8] === 0x57 && u8[9] === 0x45 && u8[10] === 0x42 && u8[11] === 0x50 && u8.length >= 30) {
    const tag = String.fromCharCode(u8[12], u8[13], u8[14], u8[15]);
    if (tag === "VP8 " && u8.length >= 30) {
      return { width: u16le(26) & 0x3fff, height: u16le(28) & 0x3fff };
    }
    if (tag === "VP8L" && u8.length >= 25) {
      const b0 = u8[21], b1 = u8[22], b2 = u8[23], b3 = u8[24];
      return { width: 1 + (((b1 & 0x3f) << 8) | b0), height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)) };
    }
    if (tag === "VP8X" && u8.length >= 30) {
      return {
        width: 1 + (u8[24] | (u8[25] << 8) | (u8[26] << 16)),
        height: 1 + (u8[27] | (u8[28] << 8) | (u8[29] << 16)),
      };
    }
  }
  if (u8[0] === 0xff && u8[1] === 0xd8) {
    let i = 2;
    while (i + 9 < u8.length) {
      if (u8[i] !== 0xff) { i++; continue; }
      while (i < u8.length && u8[i] === 0xff) i++;
      if (i >= u8.length) break;
      const m = u8[i++];
      if (m === 0xd9 || m === 0xda) break;
      if (i + 1 >= u8.length) break;
      const len = u16be(i);
      if (len < 2 || i + len > u8.length) break;
      if ((m >= 0xc0 && m <= 0xc3) || (m >= 0xc5 && m <= 0xc7) || (m >= 0xc9 && m <= 0xcb) || (m >= 0xcd && m <= 0xcf)) {
        if (i + 6 < u8.length) return { width: u16be(i + 5), height: u16be(i + 3) };
      }
      i += len;
    }
  }
  return { width: 0, height: 0 };
}

async function readLocalBytes(absPath) {
  const h = home();
  if (absPath === h || absPath.startsWith(h + "/")) {
    try {
      return await fs.readFile(absPath);
    } catch {}
  }
  const r = await exec("sh", ["-c", 'base64 < "$1" | tr -d "\\n"', "sh", absPath], { timeout: 15_000 }).catch(() => null);
  return r?.code === 0 && r.stdout ? decodeBase64(r.stdout) : null;
}

async function cacheRasterImage(bytes, filePath, tag) {
  if (!bytes || !bytes.length) return null;
  const rawExt = (String(filePath || "").split(".").pop() || "png").toLowerCase();
  const dir = `${appHome()}/data/viewer-img-preview`;
  await fs.mkdir(dir, { recursive: true });
  const hash = hashBytes(bytes);
  const format = rawExt.toUpperCase();

  if (NATIVE_IMG_EXT.has(rawExt)) {
    const ext = rawExt === "jpeg" ? "jpg" : rawExt;
    const fileName = `${tag}-${hash}.${ext}`;
    const absPath = `${dir}/${fileName}`;
    if (!(await fs.exists(absPath))) await fs.writeFile(absPath, bytes);
    const { width, height } = parseImageDimensions(bytes);
    return { relPath: `data/viewer-img-preview/${fileName}`, width, height, bytes: bytes.length, format };
  }

  // Convert non-native formats (avif, heic, tiff, ico, bmp, tga, jxl, etc.) to PNG via ffmpeg.
  const outName = `${tag}-${hash}.png`;
  const outAbs = `${dir}/${outName}`;
  if (!(await fs.exists(outAbs))) {
    const tmpAbs = `${dir}/${tag}-${hash}.src.${rawExt}`;
    await fs.writeFile(tmpAbs, bytes);
    const r = await exec("ffmpeg", ["-y", "-loglevel", "error", "-i", tmpAbs, "-frames:v", "1", outAbs], { timeout: 15_000 }).catch(() => null);
    await fs.unlink(tmpAbs).catch(() => {});
    if (r?.code !== 0 || !(await fs.exists(outAbs))) {
      // Fallback for BMP/ICO which GPUI can decode directly when ffmpeg isn't available.
      if (rawExt === "bmp" || rawExt === "ico") {
        const fbName = `${tag}-${hash}.${rawExt}`;
        const fbAbs = `${dir}/${fbName}`;
        await fs.writeFile(fbAbs, bytes);
        const { width, height } = parseImageDimensions(bytes);
        return { relPath: `data/viewer-img-preview/${fbName}`, width, height, bytes: bytes.length, format };
      }
      return null;
    }
  }
  const pngBytes = await fs.readFile(outAbs).catch(() => null);
  const { width, height } = parseImageDimensions(pngBytes);
  return { relPath: `data/viewer-img-preview/${outName}`, width, height, bytes: bytes.length, format };
}

function parseSvgMeta(text) {
  const s = String(text || "");
  const vbM = s.match(/\bviewBox\s*=\s*["']\s*([-\d.]+)\s+([-\d.]+)\s+([\d.]+)\s+([\d.]+)\s*["']/i);
  const wM = s.match(/<svg\b[^>]*\bwidth\s*=\s*["']\s*([\d.]+)/i);
  const hM = s.match(/<svg\b[^>]*\bheight\s*=\s*["']\s*([\d.]+)/i);
  const vbW = vbM ? Number(vbM[3]) : 0;
  const vbH = vbM ? Number(vbM[4]) : 0;
  const width = (wM ? Number(wM[1]) : 0) || vbW || 24;
  const height = (hM ? Number(hM[1]) : 0) || vbH || 24;
  const viewBox = vbM ? `${vbM[1]} ${vbM[2]} ${vbM[3]} ${vbM[4]}` : "";
  const usesCurrentColor = /\bcurrentColor\b/i.test(s);
  return { width, height, viewBox, usesCurrentColor, bytes: s.length };
}

async function cacheSvgPreview(text, tag) {
  const s = String(text || "").trim();
  if (!s || !/<svg\b/i.test(s)) return null;
  const dir = `${appHome()}/data/viewer-svg-preview`;
  await fs.mkdir(dir, { recursive: true });
  const fileName = `${tag}-${hashStr(s)}.svg`;
  const absPath = `${dir}/${fileName}`;
  await fs.writeFile(absPath, s, "utf8");
  return { relPath: `data/viewer-svg-preview/${fileName}`, ...parseSvgMeta(s) };
}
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
const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));

const BASE16 = ["#1e1e2e","#f38ba8","#a6e3a1","#f9e2af","#89b4fa","#cba6f7","#94e2d5","#bac2de","#585b70","#f38ba8","#a6e3a1","#f9e2af","#89b4fa","#cba6f7","#94e2d5","#cdd6f4"];

// bat's output as per-line spans plus each line's plain text.
function parseAnsiLines(raw, maxLines = 5000) {
  const { lines, totalLines, truncated } = parseAnsi(raw, maxLines, BASE16);
  const out = lines.map((spans) => ({ spans, plain: spans.map((x) => x.text).join("") }));
  if (truncated) {
    out.push({ spans: [{ text: `… (${totalLines - maxLines} more lines truncated)`, color: null, bold: false, italic: true }], plain: "… (truncated)" });
  }
  return { lines: out, totalLines };
}

function diffRows(lines, newHi, oldHi) {
  let old = 0, next = 0;
  return lines.map((line) => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (match) { old = +match[1]; next = +match[2]; return { kind: "@", text: line }; }
    const kind = line[0];
    if (kind === "-") {
      const n = old++;
      const hi = oldHi?.[n - 1];
      return { kind, number: n, text: hi ? hi.plain : (untab(line.slice(1)) || " "), spans: hi?.spans ?? null };
    }
    if (kind === "+") {
      const n = next++;
      const hi = newHi?.[n - 1];
      return { kind, number: n, text: hi ? hi.plain : (untab(line.slice(1)) || " "), spans: hi?.spans ?? null };
    }
    if (kind === " ") {
      old++;
      const n = next++;
      const hi = newHi?.[n - 1];
      return { kind, number: n, text: hi ? hi.plain : (untab(line.slice(1)) || " "), spans: hi?.spans ?? null };
    }
    return { kind: "", text: line };
  });
}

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

function withAlpha(hex, aa) {
  const s = String(hex || "");
  return /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(s) ? s.slice(0, 7) + aa : s;
}

function mdPalette(t, light) {
  if (light) {
    return {
      isLight: true,
      canvas: t.background || "#ffffff",
      surface: t.chrome || "#f6f8fa",
      surfaceAlt: t.raised || "#f3f4f6",
      raised: t.raised || "#eff1f3",
      hover: t.hover || "#eaeef2",
      border: t.border || "#d0d7de",
      borderMuted: t.border || "#d8dee4",
      borderSubtle: t.border || "#eaeef2",
      fg: t.foreground || "#1f2328",
      fgStrong: t.foreground || "#1f2328",
      fgMuted: t.dim || "#59636e",
      fgSubtle: t.muted || "#6e7781",
      link: t.accent || "#0969da",
      linkHover: t.accent || "#0969da",
      codeBg: "#afb8c133",
      codeBlockBg: t.chrome || "#f6f8fa",
      branchBg: withAlpha(t.accent || "#0969da", "1a"),
      branchFg: t.accent || "#0969da",
      accent: t.accent || "#0969da",
      accentFg: "#ffffff",
      openIcon: t.ansi2 || "#1a7f37",
      mergedIcon: t.ansi5 || "#8250df",
      closedIcon: t.ansi1 || "#cf222e",
      draftIcon: t.dim || "#6e7781",
      addFg: t.ansi2 || "#1a7f37",
      delFg: t.ansi1 || "#cf222e",
      warnFg: t.ansi3 || "#9a6700",
      alertNote: t.accent || "#0969da",
      alertTip: t.ansi2 || "#1a7f37",
      alertImportant: t.ansi5 || "#8250df",
      alertWarning: t.ansi3 || "#9a6700",
      alertCaution: t.ansi1 || "#cf222e",
      batTheme: "Catppuccin Latte",
    };
  }
  return {
    isLight: false,
    canvas: t.background || "#0d1117",
    surface: t.chrome || "#161b22",
    surfaceAlt: t.raised || "#161b22",
    raised: t.raised || "#21262d",
    hover: t.hover || "#262c36",
    border: t.border || "#30363d",
    borderMuted: t.border || "#21262d",
    borderSubtle: t.border || "#262c36",
    fg: t.foreground || "#e6edf3",
    fgStrong: t.foreground || "#f0f6fc",
    fgMuted: t.dim || "#8b949e",
    fgSubtle: t.muted || "#6e7681",
    link: t.accent || "#58a6ff",
    linkHover: t.accent || "#79c0ff",
    codeBg: "#6e768133",
    codeBlockBg: t.chrome || "#161b22",
    branchBg: withAlpha(t.accent || "#58a6ff", "22"),
    branchFg: t.accent || "#58a6ff",
    accent: t.accent || "#58a6ff",
    accentFg: "#ffffff",
    openIcon: t.ansi2 || "#3fb950",
    mergedIcon: t.ansi5 || "#a371f7",
    closedIcon: t.ansi1 || "#f85149",
    draftIcon: t.dim || "#8b949e",
    addFg: t.ansi2 || "#3fb950",
    delFg: t.ansi1 || "#f85149",
    warnFg: t.ansi3 || "#d29922",
    alertNote: t.accent || "#4493f8",
    alertTip: t.ansi2 || "#3fb950",
    alertImportant: t.ansi5 || "#a371f7",
    alertWarning: t.ansi3 || "#d29922",
    alertCaution: t.ansi1 || "#f85149",
    batTheme: "Catppuccin Mocha",
  };
}

function shortHomePath(abs) {
  const s = String(abs || "");
  const h = home();
  return s === h ? "~" : s.startsWith(h + "/") ? "~" + s.slice(h.length) : s;
}

export default class Viewer extends View {
  init(initialProps, cx) {
    this.p = initialProps ?? props() ?? {};
    if (this.p?.role === "lightbox") {
      this.lightbox = new Lightbox();
      this.lightbox.init(this.p, cx);
      return;
    }
    this.lightbox = null;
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
    this.openDetails = new Map();
    this.expandedCode = new Set();
    this.wrappedCode = new Set();
    this.mermaidSourceMode = new Set();
    this.tableScrollX = new Map();
    this.tableDrag = null;
    this.copiedKey = null;
    this._hiRequested = new Set();
    this._mmdRequested = new Set();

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

  registerTab(cx) {
    const spaceId = this.p?.space || spaces().find((s) => s.active)?.id || "";
    this.myKey = viewerResourceKey(spaceId, this.p);
    if (!checking()) {
      cx.spawn(async (cx2) => {
        const reg = await hydrateViewerTabs();
        if (this.myKey && !Object.values(reg).some((e) => e?.key === this.myKey)) {
          cx2.timer.after(400, (cx3) => cx3.spawn(() => hydrateViewerTabs()));
        }
      });
    }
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

  toggleSvgPreview(cx) {
    if (!isSvgPath(this.p?.path)) return;
    this.svgPreview = !this.svgPreview;
    if (this.svgPreview && !this.svgData && !this.svgLoading) {
      this.loadSvgPreview(cx);
    }
    cx.notify();
  }

  toggleMdPreview(cx) {
    if (!isMarkdownPath(this.p?.path)) return;
    this.mdPreview = !this.mdPreview;
    if (this.mdPreview && this.findOpen) this.closeFind(cx);
    if (this.mdPreview && !this.mdParsed && !this.mdLoading) {
      this.loadMarkdownPreview(cx);
    }
    cx.notify();
  }

  copyWithFeedback(key, text, cx) {
    if (!text) return;
    cx.write_to_clipboard(String(text));
    this.copiedKey = key;
    cx.notify();
    cx.timer.after(1500, (cx2) => {
      if (this.copiedKey === key) {
        this.copiedKey = null;
        cx2.notify();
      }
    });
  }

  openMdLightbox(entry) {
    if (!entry?.relPath) return;
    openOverlay({
      mod: "file-view",
      kind: "dialog",
      frame: "none",
      width: 1,
      height: 1,
      props: {
        role: "lightbox",
        items: [entry],
        gallery: [entry],
        contextTitle: entry.label || this.p?.path || "Image",
      },
    });
  }

  openMarkdownLink(url) {
    const raw = String(url || "").trim();
    if (!raw || raw.startsWith("#")) return;
    if (/^(?:https?:|mailto:)/i.test(raw)) {
      openExternal(raw);
      return;
    }
    if (isMarkdownPath(raw.split("#")[0].split("?")[0]) && this.p?.root) {
      const clean = raw.split("#")[0].split("?")[0];
      const curFull = under(this.p.root, this.p.path || "");
      const curDir = curFull.slice(0, Math.max(0, curFull.lastIndexOf("/")));
      const abs = clean.startsWith("/") ? normPath(clean) : normPath(`${curDir}/${clean}`);
      const idx = abs.lastIndexOf("/");
      const root = idx <= 0 ? "/" : abs.slice(0, idx);
      const rel = idx <= 0 ? abs.replace(/^\/+/, "") : abs.slice(idx + 1);
      openViewerTab(rel, { kind: "file", root, path: rel, on: this.p.on ?? null }, { space: this.p.space });
      return;
    }
    openExternal(raw);
  }

  prewarmRichBlocks(blocks, pal, cx) {
    const walk = (list) => {
      for (const b of list ?? []) {
        if (b.type === "code" && b.code) {
          if (b.mermaid) {
            const k = mermaidKey(b.code, pal.isLight);
            if (!this._mmdRequested.has(k)) {
              this._mmdRequested.add(k);
              renderMermaidDiagram(b.code, pal.isLight).then((res) => { if (res) cx.notify(); }).catch(() => {});
            }
          } else {
            const k = highlightKey(b.code, b.lang || "txt", pal.batTheme);
            if (!this._hiRequested.has(k)) {
              this._hiRequested.add(k);
              highlightCode(b.code, b.lang || "txt", pal.batTheme).then((res) => { if (res) cx.notify(); }).catch(() => {});
            }
          }
        } else if (b.type === "details" || b.type === "blockquote") {
          walk(b.blocks);
        } else if (b.type === "list") {
          for (const li of b.items ?? []) walk(li.children);
        }
      }
    };
    walk(blocks);
  }

  loadMarkdownPreview(cx) {
    const p = this.p;
    if (!p?.root || p.kind !== "file" || !isMarkdownPath(p.path)) return;
    this.mdLoading = true;
    this.mdError = null;
    const seq = (this.mdSeq = (this.mdSeq ?? 0) + 1);
    const fullPath = under(p.root, p.path);
    const curDir = fullPath.slice(0, Math.max(0, fullPath.lastIndexOf("/")));
    const pal = mdPalette(theme(), isLightTheme(theme()));

    cx.spawn(async (cx) => {
      try {
        const text = await readTextFile(fullPath, { on: p.on }).catch(() => null);
        if (this.mdSeq !== seq) return;
        if (text === null) {
          this.mdParsed = null;
          this.mdError = "This file is no longer available";
          return;
        }
        const parsed = parseRichBody(text, null);
        prewarmBlocks(parsed.blocks, { refDefs: parsed.refDefs });
        this.mdParsed = parsed;
        this.mdMedia = new Map();
        if (!checking()) {
          this.prewarmRichBlocks(parsed.blocks, pal, cx);
          if (!p.on && Array.isArray(parsed.media) && parsed.media.length) {
            for (const item of parsed.media) {
              const u = String(item?.url || "").trim();
              if (!u || /^https?:\/\//i.test(u)) continue;
              const src = u.startsWith("file://")
                ? decodeURIComponent(u.slice(7))
                : u.startsWith("~/")
                  ? `${home()}/${u.slice(2)}`
                  : u.startsWith("/")
                    ? normPath(u)
                    : normPath(`${curDir}/${u}`);
              readLocalBytes(src).then(async (bytes) => {
                if (!bytes?.length || this.mdSeq !== seq) return;
                const info = await cacheRasterImage(bytes, src, "md");
                if (info && this.mdSeq === seq) {
                  this.mdMedia.set(u, { ...info, absPath: src, label: item.alt || src.split("/").pop() || "image" });
                  cx.notify();
                }
              }).catch(() => {});
            }
          }
        }
      } catch (e) {
        if (this.mdSeq !== seq) return;
        this.mdError = String(e?.message ?? e);
      } finally {
        if (this.mdSeq === seq) {
          this.mdLoading = false;
          cx.notify();
        }
      }
    });
  }

  renderMarkdownPreview(t, light, cx) {
    const pal = mdPalette(t, light);
    const zoom = settings().zoom || 1;
    const mono = settings().font_family ?? "JetBrains Mono";
    const availW = this.mdViewportW > 0 ? this.mdViewportW - 64 : 820;
    const contentW = Math.max(360, Math.min(880, availW));

    if (this.mdError) {
      return div().p(20).text_color(t.ansi1).child(this.mdError);
    }
    if (this.mdLoading && !this.mdParsed) {
      return div().p(20).text_color(t.dim).child("Rendering Markdown…");
    }

    const parsed = this.mdParsed;
    const blocks = parsed?.blocks ?? [];
    const ctx = { refDefs: parsed?.refDefs, htmlLinks: null };

    const rendered = blocks.length
      ? renderMarkdownBlocks(blocks, {
          gh: pal,
          mono,
          contentW,
          scopeId: "fv-md",
          ctx,
          openUrl: (u) => this.openMarkdownLink(u),
          openDetails: this.openDetails,
          toggleDetails: (detKey, defOpen, cx2, innerBlocks) => {
            const cur = this.openDetails.has(detKey) ? this.openDetails.get(detKey) : Boolean(defOpen);
            this.openDetails.set(detKey, !cur);
            if (!cur && innerBlocks) this.prewarmRichBlocks(innerBlocks, pal, cx2);
            cx2.notify();
          },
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
          zoom,
          tableScrollX: this.tableScrollX,
          tableDrag: this.tableDrag,
          onSetTableScroll: (tblId, nextX, maxScroll, cx2) => {
            const clamped = Math.max(0, Math.min(maxScroll, Math.round(nextX)));
            if ((this.tableScrollX.get(tblId) ?? 0) !== clamped) {
              this.tableScrollX.set(tblId, clamped);
              cx2.notify();
            }
          },
          onScrollTableBy: (tblId, deltaX, maxScroll, cx2) => {
            const cur = this.tableScrollX.get(tblId) ?? 0;
            const clamped = Math.max(0, Math.min(maxScroll, Math.round(cur + deltaX)));
            if (clamped !== cur) {
              this.tableScrollX.set(tblId, clamped);
              cx2.notify();
            }
          },
          onStartTableDrag: (dragState, cx2) => {
            this.tableDrag = dragState;
            if (cx2) cx2.notify();
          },
          onEndTableDrag: (cx2) => {
            if (!this.tableDrag) return;
            this.tableDrag = null;
            if (cx2) cx2.notify();
          },
          onOpenMermaidLightbox: (mmd) => {
            if (!mmd?.relPath) return;
            this.openMdLightbox({
              kind: "image",
              url: mmd.relPath,
              relPath: mmd.relPath,
              absPath: mmd.absPath,
              width: mmd.width || 720,
              height: mmd.height || 360,
              alt: "Mermaid diagram",
              label: "Mermaid diagram",
            });
          },
          copiedKey: this.copiedKey,
          onCopyCode: (key, code, cx2) => this.copyWithFeedback(key, code, cx2),
          onToggleTask: null,
          requestHighlight: null,
          renderMediaBlock: (b, _idx, id) => {
            const items = (b.items ?? []).map((item, j) => {
              const m = this.mdMedia.get(String(item?.url || "").trim());
              if (!m) {
                return div().id(`${id}-lnk-${j}`).text_size(12.5).text_color(pal.link).cursor_pointer()
                  .on_click(() => this.openMarkdownLink(item.url))
                  .child(item.alt ? `${item.alt} (${item.url})` : String(item.url || ""));
              }
              const maxW = Math.min(contentW, 760);
              const maxH = 480;
              const iw = Math.max(1, m.width || 640);
              const ih = Math.max(1, m.height || 360);
              const scale = Math.min(maxW / iw, maxH / ih, 1);
              const drawW = Math.max(32, Math.round(iw * scale));
              const drawH = Math.max(24, Math.round(ih * scale));
              return div().id(`${id}-img-${j}`).rounded(6).overflow_hidden().border_1().border_color(pal.border).cursor_pointer()
                .on_click(() => this.openMdLightbox({
                  kind: "image",
                  url: item.url,
                  relPath: m.relPath,
                  absPath: m.absPath,
                  width: m.width,
                  height: m.height,
                  alt: item.alt || "",
                  label: m.label,
                }))
                .child(image(m.relPath).w(drawW).h(drawH).flex_none());
            });
            return v_flex().id(id).flex_none().w_full().gap(10).children(items);
          },
          renderMediaGridBlock: () => div(),
        })
      : [div().text_size(13).text_color(pal.fgMuted).child("Empty Markdown file")];

    return div().id("viewer-md-wrap").flex_1().min_h(0).w_full().relative().bg(pal.canvas)
      .on_mouse_down("left", () => this.handle.focus())
      .on_size_change((sz, cx2) => {
        const w = Math.floor((sz?.width ?? 0) / zoom);
        if (w > 0 && Math.abs(w - this.mdViewportW) >= 4) {
          this.mdViewportW = w;
          cx2.notify();
        }
      })
      .child(
        div().id("viewer-md-scroll").size_full().overflow_y_scroll().track_scroll(this.mdScroll)
          .child(
            v_flex().w_full().items_center().px(28).py(24)
              .child(v_flex().w(contentW).max_w_full().gap(12).children(rendered))
          )
      )
      .child(Scrollbar.vertical("viewer-md-scroll").viewport_from_layout().absolute().inset_0());
  }

  loadSvgPreview(cx) {
    const p = this.p;
    if (!p?.root || !isSvgPath(p.path)) return;
    this.svgLoading = true;
    this.svgError = null;
    const seq = (this.svgSeq = (this.svgSeq ?? 0) + 1);
    const git = (args) => exec("git", [...READ, ...args], { cwd: p.root, on: p.on });
    const fullPath = under(p.root, p.path);

    cx.spawn(async (cx) => {
      try {
        let curText = null;
        let prevText = null;
        if (p.kind === "file") {
          curText = await readTextFile(fullPath, { on: p.on }).catch(() => null);
        } else if (p.kind === "diff") {
          const oldSpec = `${this.staged ? "HEAD" : ""}:${p.from || p.path}`;
          const [curRes, prevRes] = await Promise.all([
            this.staged
              ? git(["show", `:${p.path}`]).then((r) => (r.code === 0 ? r.stdout : null)).catch(() => null)
              : readTextFile(fullPath, { on: p.on }).catch(() => null),
            git(["show", oldSpec]).then((r) => (r.code === 0 ? r.stdout : null)).catch(() => null),
          ]);
          curText = curRes;
          prevText = prevRes && prevRes !== curRes ? prevRes : null;
        }
        if (this.svgSeq !== seq) return;
        const [current, previous] = await Promise.all([
          curText ? cacheSvgPreview(curText, "cur") : Promise.resolve(null),
          prevText ? cacheSvgPreview(prevText, "prev") : Promise.resolve(null),
        ]);
        if (this.svgSeq !== seq) return;
        if (!current && !previous) {
          this.svgData = null;
          this.svgError = "Could not parse valid <svg> content";
        } else {
          this.svgData = { current, previous };
        }
      } catch (e) {
        if (this.svgSeq === seq) this.svgError = String(e?.message ?? e);
      } finally {
        if (this.svgSeq === seq) {
          this.svgLoading = false;
          cx.notify();
        }
      }
    });
  }

  renderSvgGraphic(info, maxBox, color, forceMode) {
    const mode = forceMode === "auto" ? (info.usesCurrentColor ? "mono" : "color") : forceMode;
    const w = Math.max(1, info.width || 24);
    const h = Math.max(1, info.height || 24);
    const scale = Math.min(maxBox / w, maxBox / h);
    const drawW = Math.max(12, Math.round(w * scale));
    const drawH = Math.max(12, Math.round(h * scale));
    if (mode === "mono") {
      return svg(info.relPath).w(drawW).h(drawH).flex_none().text_color(color);
    }
    return image(info.relPath).w(drawW).h(drawH).flex_none();
  }

  renderSvgPreview(t, cx) {
    const isDarkBg = this.svgBg === "dark";
    const stageBg = isDarkBg ? "#0d1117" : "#ffffff";
    const stageFg = isDarkBg ? "#f0f6fc" : "#1f2328";
    const stageBorder = isDarkBg ? "#30363d" : "#d1d9e0";

    const pillBtn = (id, label, active, onClick) =>
      div().id(id).px(8).h(22).flex().items_center().rounded(5).cursor_pointer()
        .bg(active ? t.selected : t.raised)
        .border_1().border_color(active ? t.accent : t.border)
        .hover((s) => s.bg(t.hover))
        .text_size(11).text_color(active ? t.accent : t.foreground)
        .on_click((_e, cx2) => onClick(cx2))
        .child(label);

    const cur = this.svgData?.current ?? null;
    const prev = this.svgData?.previous ?? null;
    const primary = cur ?? prev;
    const effectiveMode = this.svgMode === "auto"
      ? (primary?.usesCurrentColor ? "mono" : "color")
      : this.svgMode;

    const renderCard = (info, label, keyPrefix) => {
      const boxSize = Math.max(this.svgSize + 48, 160);
      const sizes = [16, 24, 32, 48];
      const swatches = [
        { name: "Light on Dark", bg: "#0d1117", fg: "#f0f6fc", bd: "#30363d" },
        { name: "Dark on Light", bg: "#ffffff", fg: "#1f2328", bd: "#d1d9e0" },
        { name: "Accent", bg: "#0d1117", fg: t.accent, bd: "#30363d" },
        { name: "Success", bg: "#0d1117", fg: "#3fb950", bd: "#30363d" },
      ];

      return v_flex().id(`${keyPrefix}-card`).flex_none().gap(16).items_center()
        .when(Boolean(label), (el) => el.child(
          div().text_size(11.5).font_semibold().text_color(t.muted).child(label)
        ))
        .child(
          div().id(`${keyPrefix}-stage`).w(boxSize).h(boxSize).rounded(12)
            .bg(stageBg).border_1().border_color(stageBorder)
            .flex().items_center().justify_center()
            .child(this.renderSvgGraphic(info, this.svgSize, stageFg, this.svgMode))
        )
        .child(
          h_flex().px(14).py(10).gap(16).items_end().rounded(8).bg(stageBg).border_1().border_color(stageBorder)
            .children(sizes.map((sz) =>
              v_flex().items_center().gap(6)
                .child(div().h(48).flex().items_center().justify_center()
                  .child(this.renderSvgGraphic(info, sz, stageFg, this.svgMode)))
                .child(div().text_size(10).text_color(isDarkBg ? "#8b949e" : "#59636e").child(`${sz}px`))
            ))
        )
        .when(effectiveMode === "mono", (el) => el.child(
          h_flex().gap(8).items_center().children(swatches.map((sw, si) =>
            div().id(`${keyPrefix}-sw-${si}`).size(36).rounded(8).bg(sw.bg).border_1().border_color(sw.bd)
              .flex().items_center().justify_center().tooltip(sw.name)
              .child(this.renderSvgGraphic(info, 20, sw.fg, "mono"))
          ))
        ));
    };

    return v_flex().id("viewer-svg-preview").flex_1().min_h(0).w_full().overflow_hidden().bg(t.background)
      .child(h_flex().h(36).flex_none().px(14).gap(8).items_center().bg(t.chrome).border_b(1).border_color(t.border)
        .child(div().text_size(11).text_color(t.dim).child("Background"))
        .child(pillBtn("vsvg-bg-dark", "Dark", isDarkBg, (cx2) => { this.svgBg = "dark"; cx2.notify(); }))
        .child(pillBtn("vsvg-bg-light", "Light", !isDarkBg, (cx2) => { this.svgBg = "light"; cx2.notify(); }))
        .child(div().w(1).h(14).bg(t.border))
        .child(div().text_size(11).text_color(t.dim).child("Size"))
        .child(pillBtn("vsvg-sz-64", "64", this.svgSize === 64, (cx2) => { this.svgSize = 64; cx2.notify(); }))
        .child(pillBtn("vsvg-sz-128", "128", this.svgSize === 128, (cx2) => { this.svgSize = 128; cx2.notify(); }))
        .child(pillBtn("vsvg-sz-256", "256", this.svgSize === 256, (cx2) => { this.svgSize = 256; cx2.notify(); }))
        .child(div().w(1).h(14).bg(t.border))
        .child(pillBtn("vsvg-mode-mono", "Mono", effectiveMode === "mono", (cx2) => { this.svgMode = "mono"; cx2.notify(); }))
        .child(pillBtn("vsvg-mode-color", "Color", effectiveMode === "color", (cx2) => { this.svgMode = "color"; cx2.notify(); }))
        .child(div().flex_1())
        .when(Boolean(primary), (el) => el.child(
          div().text_size(11).text_color(t.dim).child(
            `${primary.width}×${primary.height}${primary.viewBox ? ` · viewBox="${primary.viewBox}"` : ""} · ${primary.bytes} B`
          )
        )))
      .child(
        v_flex().id("viewer-svg-stage").flex_1().min_h(0).w_full().overflow_y_scrollbar()
          .p(28).items_center().justify_center()
          .when(this.svgLoading && !primary, (el) => el.child(div().text_color(t.dim).child("Rendering SVG preview…")))
          .when(Boolean(this.svgError), (el) => el.child(div().text_color(t.ansi1).child(this.svgError)))
          .when(Boolean(primary), (el) => el.child(
            prev && cur
              ? h_flex().gap(28).flex_wrap().items_start().justify_center()
                  .child(renderCard(prev, "Before", "vsvg-prev"))
                  .child(renderCard(cur, "After", "vsvg-cur"))
              : renderCard(primary, prev && !cur ? "Deleted" : "", "vsvg-cur")
          ))
      );
  }

  checkPendingJump(size, isDiff, cx) {
    const j = shared("hub.viewer.jump");
    if (j && j.ts && j.ts !== this.lastJumpTs && j.key && j.key === this.myKey) {
      this.lastJumpTs = j.ts;
      this.jumpLine = typeof j.line === "number" ? j.line : null;
      this.pendingLine = this.jumpLine;
      const nextQuery = typeof j.query === "string" && j.query ? j.query : null;
      if (this.mdPreview && (this.jumpLine || nextQuery)) this.mdPreview = false;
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

  async highlightFile(fullPath, batTheme, cwd, on) {
    const r = await exec("env", ["COLORTERM=truecolor", "bat", "--color=always", "--style=plain", "--paging=never", "--tabs=4", "--theme", batTheme, "--", fullPath], { cwd, on }).catch(() => null);
    if (!r || r.code !== 0 || r.stdout.includes("\0")) return null;
    return parseAnsiLines(r.stdout);
  }

  async highlightGitRef(refSpec, fileName, batTheme, cwd, on) {
    const r = await exec("sh", ["-c", 'git --no-optional-locks -c core.fsmonitor=false show "$1" 2>/dev/null | COLORTERM=truecolor bat --color=always --style=plain --paging=never --tabs=4 --theme "$2" --file-name "$3" -', "hi", refSpec, batTheme, fileName], { cwd, on }).catch(() => null);
    if (!r || r.code !== 0 || !r.stdout || r.stdout.includes("\0")) return null;
    return parseAnsiLines(r.stdout).lines;
  }

  loadImagePreview(cx) {
    const p = this.p;
    if (!p?.root || !isRasterImagePath(p.path)) return;
    this.imgLoading = true;
    this.imgError = null;
    const seq = (this.imgSeq = (this.imgSeq ?? 0) + 1);
    const fullPath = under(p.root, p.path);

    const readWorktreeBytes = async () => {
      if (!p.on) return readLocalBytes(fullPath);
      const r = await exec("sh", ["-c", 'base64 < "$1" | tr -d "\\n"', "sh", fullPath], { cwd: p.root, on: p.on, timeout: 15_000 }).catch(() => null);
      return r?.code === 0 && r.stdout ? decodeBase64(r.stdout) : null;
    };

    const readGitBytes = async (spec) => {
      const r = await exec("sh", ["-c", 'git --no-optional-locks -c core.fsmonitor=false show "$1" 2>/dev/null | base64 | tr -d "\\n"', "sh", spec], { cwd: p.root, on: p.on, timeout: 15_000 }).catch(() => null);
      return r?.code === 0 && r.stdout ? decodeBase64(r.stdout) : null;
    };

    cx.spawn(async (cx) => {
      try {
        let curBytes = null;
        let prevBytes = null;
        if (p.kind === "file") {
          curBytes = await readWorktreeBytes();
        } else if (p.kind === "diff") {
          const oldSpec = `${this.staged ? "HEAD" : ""}:${p.from || p.path}`;
          const [c, pr] = await Promise.all([
            this.staged ? readGitBytes(`:${p.path}`) : readWorktreeBytes(),
            readGitBytes(oldSpec),
          ]);
          curBytes = c;
          prevBytes = pr;
        }
        if (this.imgSeq !== seq) return;
        const [current, previous] = await Promise.all([
          curBytes ? cacheRasterImage(curBytes, p.path, "cur") : Promise.resolve(null),
          prevBytes ? cacheRasterImage(prevBytes, p.from || p.path, "prev") : Promise.resolve(null),
        ]);
        if (this.imgSeq !== seq) return;
        if (!current && !previous) {
          this.imgData = null;
          this.imgError = "Could not load or decode this image";
        } else {
          this.imgData = { current, previous };
        }
      } catch (e) {
        if (this.imgSeq === seq) this.imgError = String(e?.message ?? e);
      } finally {
        if (this.imgSeq === seq) {
          this.imgLoading = false;
          this.loading = false;
          cx.notify();
        }
      }
    });
  }

  renderImagePreview(t) {
    const stageBg = this.imgBg === "dark" ? "#0d1117" : this.imgBg === "light" ? "#ffffff" : "#6e7681";
    const stageBorder = this.imgBg === "light" ? "#d1d9e0" : "#30363d";
    const zoom = settings().zoom || 1;

    const pillBtn = (id, label, active, onClick) =>
      div().id(id).px(8).h(22).flex().items_center().rounded(5).cursor_pointer()
        .bg(active ? t.selected : t.raised)
        .border_1().border_color(active ? t.accent : t.border)
        .hover((s) => s.bg(t.hover))
        .text_size(11).text_color(active ? t.accent : t.foreground)
        .on_click((_e, cx2) => onClick(cx2))
        .child(label);

    const cur = this.imgData?.current ?? null;
    const prev = this.imgData?.previous ?? null;
    const primary = cur ?? prev;
    const sideBySide = Boolean(prev && cur);

    const renderCard = (info, label, keyPrefix) => {
      const natW = info.width || 256;
      const natH = info.height || 256;
      let drawW, drawH;
      if (this.imgZoom === "fit") {
        const availW = Math.max(180, (this.imgStage.width || 720) - 88);
        const availH = Math.max(180, (this.imgStage.height || 520) - 104);
        const maxW = sideBySide ? Math.max(160, Math.floor((availW - 32) / 2)) : availW;
        const scale = Math.min(1, maxW / natW, availH / natH);
        drawW = Math.max(16, Math.round(natW * scale));
        drawH = Math.max(16, Math.round(natH * scale));
      } else {
        drawW = Math.max(16, Math.round(natW * this.imgZoom));
        drawH = Math.max(16, Math.round(natH * this.imgZoom));
      }

      return v_flex().id(`${keyPrefix}-card`).flex_none().gap(10).items_center()
        .when(Boolean(label), (el) => el.child(
          div().text_size(11.5).font_semibold().text_color(t.muted).child(label)
        ))
        .child(
          div().id(`${keyPrefix}-stage`).p(16).rounded(10)
            .bg(stageBg).border_1().border_color(stageBorder)
            .flex().items_center().justify_center()
            .child(image(info.relPath).w(drawW).h(drawH).flex_none())
        )
        .when(sideBySide && info.width > 0, (el) => el.child(
          div().text_size(10.5).text_color(t.dim).child(`${info.width}×${info.height} · ${formatBytes(info.bytes)}`)
        ));
    };

    const metaText = primary
      ? `${primary.width && primary.height ? `${primary.width}×${primary.height} px · ` : ""}${formatBytes(primary.bytes)} · ${primary.format}`
      : "";

    return v_flex().id("viewer-img-preview").flex_1().min_h(0).w_full().overflow_hidden().bg(t.background)
      .child(h_flex().h(36).flex_none().px(14).gap(8).items_center().bg(t.chrome).border_b(1).border_color(t.border)
        .child(div().text_size(11).text_color(t.dim).child("Background"))
        .child(pillBtn("vimg-bg-dark", "Dark", this.imgBg === "dark", (cx2) => { this.imgBg = "dark"; cx2.notify(); }))
        .child(pillBtn("vimg-bg-light", "Light", this.imgBg === "light", (cx2) => { this.imgBg = "light"; cx2.notify(); }))
        .child(pillBtn("vimg-bg-gray", "Gray", this.imgBg === "gray", (cx2) => { this.imgBg = "gray"; cx2.notify(); }))
        .child(div().w(1).h(14).bg(t.border))
        .child(div().text_size(11).text_color(t.dim).child("Zoom"))
        .child(pillBtn("vimg-z-fit", "Fit", this.imgZoom === "fit", (cx2) => { this.imgZoom = "fit"; cx2.notify(); }))
        .child(pillBtn("vimg-z-50", "50%", this.imgZoom === 0.5, (cx2) => { this.imgZoom = 0.5; cx2.notify(); }))
        .child(pillBtn("vimg-z-100", "100%", this.imgZoom === 1, (cx2) => { this.imgZoom = 1; cx2.notify(); }))
        .child(pillBtn("vimg-z-200", "200%", this.imgZoom === 2, (cx2) => { this.imgZoom = 2; cx2.notify(); }))
        .child(pillBtn("vimg-z-400", "400%", this.imgZoom === 4, (cx2) => { this.imgZoom = 4; cx2.notify(); }))
        .child(div().flex_1())
        .when(Boolean(metaText), (el) => el.child(div().text_size(11).text_color(t.dim).child(metaText))))
      .child(
        v_flex().id("viewer-img-stage").flex_1().min_h(0).w_full().overflow_y_scrollbar()
          .on_size_change((sz, cx2) => {
            const w = Math.floor((sz?.width ?? 0) / zoom);
            const h = Math.floor((sz?.height ?? 0) / zoom);
            if (w > 0 && h > 0 && (Math.abs(w - this.imgStage.width) >= 4 || Math.abs(h - this.imgStage.height) >= 4)) {
              this.imgStage = { width: w, height: h };
              cx2.notify();
            }
          })
          .p(28).items_center().justify_center()
          .when(this.imgLoading && !primary, (el) => el.child(div().text_color(t.dim).child("Loading image…")))
          .when(Boolean(this.imgError), (el) => el.child(div().text_color(t.ansi1).child(this.imgError)))
          .when(Boolean(primary), (el) => el.child(
            sideBySide
              ? h_flex().gap(28).flex_wrap().items_start().justify_center()
                  .child(renderCard(prev, "Before", "vimg-prev"))
                  .child(renderCard(cur, "After", "vimg-cur"))
              : renderCard(primary, prev && !cur ? "Deleted" : "", "vimg-cur")
          ))
      );
  }

  load(cx) {
    const p = this.p;
    if (!p?.root) return;
    this.loading = true;
    this.error = null;
    const seq = (this.seq = (this.seq ?? 0) + 1);
    if (p.kind !== "commit" && isRasterImagePath(p.path)) {
      this.loadImagePreview(cx);
      return;
    }
    const batTheme = isLightTheme(theme()) ? "Catppuccin Latte" : "Catppuccin Mocha";
    if (this.svgPreview && isSvgPath(p.path)) this.loadSvgPreview(cx);
    if (this.mdPreview && p.kind === "file" && isMarkdownPath(p.path)) this.loadMarkdownPreview(cx);

    cx.spawn(async (cx) => {
      try {
        if (p.kind === "file") {
          const fullPath = under(p.root, p.path);
          const hi = await this.highlightFile(fullPath, batTheme, p.root, p.on);
          if (this.seq !== seq) return;
          if (hi) {
            this.code?.release();
            this.code = null;
            this.lineCount = hi.totalLines;
            this.setRows(hi.lines.map((l, i) => ({ kind: "code", number: i + 1, text: l.plain || " ", spans: l.spans })));
          } else {
            const text = await readTextFile(fullPath, { on: p.on });
            if (this.seq !== seq) return;
            this.code?.release();
            this.code = null;
            this.setRows([]);
            if (text === null) { this.error = "This file is no longer available"; return; }
            if (text.includes("\0")) { this.error = "Binary file · no text preview"; return; }
            this.lineCount = countLines(text);
            const t = theme(), ext = p.path.includes(".") ? p.path.split(".").pop().toLowerCase() : "txt";
            this.code = EditorState.new({
              language: LANG[ext] ?? ext,
              readonly: true,
              value: text.length > 400000 ? text.slice(0, 400000) + "\n… (file truncated)" : text,
              syntax: {
                keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4,
                type: t.ansi3, number: t.ansi1, constant: t.ansi6, variable: t.foreground,
                operator: t.ansi6, punctuation: t.muted, boolean: t.ansi1,
              },
            });
          }
        } else if (p.kind === "diff") {
          const git = (args) => exec("git", [...READ, ...args], { cwd: p.root, on: p.on });
          const fullPath = under(p.root, p.path);
          const headRes = await git(["rev-parse", "--verify", "HEAD"]).catch(() => null);
          const hasHead = headRes?.code === 0;
          let lines, add = 0, del = 0, newHi = null, oldHi = null;

          if (!this.staged && (p.fresh || (!hasHead && p.status === "A"))) {
            const [text, hi] = await Promise.all([
              readTextFile(fullPath, { on: p.on }).catch(() => null),
              this.highlightFile(fullPath, batTheme, p.root, p.on),
            ]);
            if (this.seq !== seq) return;
            if (text === null) lines = ["Cannot preview this file (binary, too large, or unreadable)"];
            else if (text.includes("\0")) lines = ["Binary file · no text diff"];
            else {
              add = countLines(text);
              newHi = hi?.lines ?? null;
              lines = [`@@ -0,0 +1,${add} @@`, ...text.slice(0, 400000).replace(/\n$/, "").split("\n").slice(0, 2000).map((l) => `+${l}`)];
            }
          } else {
            const paths = p.from ? [p.from, p.path] : [p.path];
            const oldSpec = `${this.staged ? "HEAD" : ""}:${p.from || p.path}`;
            const [r, newRes, oldRes] = await Promise.all([
              git(["diff", ...(this.staged ? ["--cached"] : []), "--no-ext-diff", "--no-textconv", "--no-color", "--", ...paths]),
              this.staged
                ? this.highlightGitRef(`:${p.path}`, p.path, batTheme, p.root, p.on)
                : this.highlightFile(fullPath, batTheme, p.root, p.on).then((res) => res?.lines ?? null),
              hasHead ? this.highlightGitRef(oldSpec, p.from || p.path, batTheme, p.root, p.on) : Promise.resolve(null),
            ]);
            if (this.seq !== seq) return;
            if (r.code !== 0) throw new Error(r.stderr);
            newHi = newRes;
            oldHi = oldRes;
            const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
            lines = first < 0 ? ["No text diff available"] : all.slice(first);
            for (const l of lines) {
              if (l.startsWith("+") && !l.startsWith("+++")) add++;
              else if (l.startsWith("-") && !l.startsWith("---")) del++;
            }
          }
          this.add = add;
          this.del = del;
          this.setRows(diffRows(lines.slice(0, 2000).map((line) => line.length > 4000 ? line.slice(0, 4000) + "… (line truncated)" : line), newHi, oldHi));
        } else if (p.kind === "commit") {
          const [rawRes, hiRes] = await Promise.all([
            exec("git", [...READ, "show", "--no-color", "--stat", "-p", "--first-parent", p.fullHash], { cwd: p.root, on: p.on }),
            exec("sh", ["-c", 'git --no-optional-locks -c core.fsmonitor=false show --no-color --stat -p --first-parent "$1" | COLORTERM=truecolor bat --color=always --style=plain --paging=never --tabs=4 --theme "$2" --language diff -', "hi-commit", p.fullHash, batTheme], { cwd: p.root, on: p.on }).catch(() => null),
          ]);
          if (this.seq !== seq) return;
          if (rawRes.code !== 0) throw new Error(rawRes.stderr || "Cannot load commit");
          const rawLines = rawRes.stdout.replace(/\n$/, "").split("\n");
          let add = 0, del = 0;
          for (const l of rawLines) {
            if (l.startsWith("+") && !l.startsWith("+++")) add++;
            else if (l.startsWith("-") && !l.startsWith("---")) del++;
          }
          this.add = add;
          this.del = del;
          const hiLines = hiRes?.code === 0 ? parseAnsiLines(hiRes.stdout, 2000).lines : null;
          const rows = diffRows(rawLines.slice(0, 2000).map((line) => line.length > 4000 ? line.slice(0, 4000) + "… (line truncated)" : line), null, null);
          if (hiLines) {
            for (let i = 0; i < rows.length && i < hiLines.length; i++) {
              if (rows[i].kind !== "@") rows[i].spans = hiLines[i].spans;
            }
          }
          this.setRows(rows);
        }
      } catch (e) {
        if (this.seq === seq) this.error = String(e);
      } finally {
        if (this.seq === seq) this.loading = false;
        cx.notify();
      }
    });
  }

  toggleStage(cx) {
    if (this.busy || !this.p?.root || !this.p?.path) return;
    const p = this.p;
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        const headRes = await exec("git", [...READ, "rev-parse", "--verify", "HEAD"], { cwd: p.root, on: p.on }).catch(() => null);
        const hasHead = headRes?.code === 0;
        const args = this.staged
          ? (hasHead ? ["restore", "--staged", "--", p.path] : ["rm", "--cached", "--", p.path])
          : ["add", "--", p.path];
        const r = await exec("git", args, { cwd: p.root, on: p.on });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        this.staged = !this.staged;
        this.load(cx);
      } catch (e) {
        this.error = String(e);
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
    cx.notify();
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
    if (this.lightbox) return this.lightbox.render(cx);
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

    return v_flex().id("viewer").size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13)
      .track_focus(this.handle)
      .on_key_down((ev, cx) => {
        const mod = Boolean(ev.modifiers?.control || ev.modifiers?.platform);
        const shift = Boolean(ev.modifiers?.shift);
        const alt = Boolean(ev.modifiers?.alt);
        const k = (ev.key ?? "").toLowerCase();
        if (mod && !shift && !alt && k === "f") {
          cx.stop_propagation();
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
        if (k === "escape" && this.findOpen) {
          cx.stop_propagation();
          this.closeFind(cx);
        }
      })
      // Header bar
      .child(h_flex().h(36).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .when(p.kind !== "commit", (el) => el.child(image(fileIcon(name, light, p.path ?? "")).size(16).flex_none()))
        .when(p.kind === "commit", (el) => el.child(div().size(9).rounded(5).flex_none().bg(p.color ?? t.accent)))
        .when(p.kind === "commit", (el) => el.child(div().flex_none().font_semibold().text_size(12.5).child(String(p.hash ?? ""))))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_medium().text_color(p.kind === "commit" ? t.dim : t.foreground)
          .child(
            p.kind === "commit"
              ? `${p.author ?? ""} · ${p.when ?? ""}`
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
        .when(p.kind === "diff", (el) => el
          .child(headerBtn("v-open-file", "Open File", "Open file in a tab", () => this.openSourceFile()))
          .child(headerBtn("v-stage", this.staged ? "Unstage" : "Stage", this.staged ? "Unstage file" : "Stage file", (cx) => this.toggleStage(cx))))
        .when(p.kind !== "commit" && isSvgPath(p.path), (el) => el
          .child(headerBtn("v-svg-preview", "Preview", this.svgPreview ? "Show SVG source" : "Preview SVG icon", (cx) => this.toggleSvgPreview(cx), this.svgPreview)))
        .when(p.kind === "file" && isMarkdownPath(p.path), (el) => el
          .child(headerBtn("v-md-preview", "Preview", this.mdPreview ? "Show Markdown source" : "Render Markdown preview", (cx) => this.toggleMdPreview(cx), this.mdPreview)))
        .when(!(p.kind !== "commit" && isRasterImagePath(p.path)) && !(this.mdPreview && p.kind === "file" && isMarkdownPath(p.path)), (el) => el
          .child(headerBtn("v-find", "Find", "Find in file (Ctrl+F)", (cx) => this.findOpen ? this.closeFind(cx) : this.openFind(cx), this.findOpen))
          .child(headerBtn("v-wrap", "Wrap", this.wrap ? "Word wrap ON (Alt+Z to disable)" : "Word wrap OFF (Alt+Z to enable)", (cx) => this.toggleWrap(cx), this.wrap)))
        .child(headerBtn("v-reload", "↻", "Reload", (cx) => this.load(cx))))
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
      .when(p.kind === "commit", (el) => el.child(
        h_flex().flex_none().px(14).py(8).gap(8).items_center().border_b(1).border_color(t.border)
          .child(div().flex_1().min_w(0).text_size(13).font_medium().text_color(t.foreground).child(String(p.subject ?? "")))
          .when(Array.isArray(p.refs) && p.refs.length > 0, (rEl) => rEl.child(
            h_flex().flex_none().gap(4).children(p.refs.map((r, i) =>
              div().id(`vref-${i}`).h(18).px(7).flex().items_center().rounded(9).bg(r.kind === "tag" ? t.raised : (p.color ?? t.accent))
                .text_size(11).font_semibold().text_color(r.kind === "tag" ? t.foreground : "#0d1117").child(String(r.label ?? ""))
            ))
          ))
      ))
      // Body: raster image preview, SVG preview, Markdown preview, bat-highlighted virtualized code/diff view, or fallback Editor
      .when(p.kind !== "commit" && isRasterImagePath(p.path), (el) => el.child(this.renderImagePreview(t)))
      .when(this.svgPreview && isSvgPath(p.path), (el) => el.child(this.renderSvgPreview(t, cx)))
      .when(this.mdPreview && p.kind === "file" && isMarkdownPath(p.path), (el) => el.child(this.renderMarkdownPreview(t, light, cx)))
      .when(!(p.kind !== "commit" && isRasterImagePath(p.path)) && !(this.svgPreview && isSvgPath(p.path)) && !(this.mdPreview && p.kind === "file" && isMarkdownPath(p.path)) && !useVirtual, (el) => el.child(
        this.code
          ? Editor.new(this.code).font_family(font.font_family ?? "JetBrains Mono").text_size(size).flex_1().min_h(0)
          : div().p(16).text_color(t.dim).child(this.error || (this.loading ? "Loading…" : "Empty file"))
      ))
      .when(!(p.kind !== "commit" && isRasterImagePath(p.path)) && !(this.svgPreview && isSvgPath(p.path)) && !(this.mdPreview && p.kind === "file" && isMarkdownPath(p.path)) && useVirtual, (el) => el.child(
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
