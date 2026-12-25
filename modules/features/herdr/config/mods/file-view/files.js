// Kinds of files, their bytes and the colors of their previews.

import * as fs from "fs/promises";
import { home, exec, appHome } from "herdr";
import { hashBytes, parseImageDimensions } from "./lib/images.js";
import { hashStr } from "./lib/rich/util.js";

export const under = (root, path) => `${root.endsWith("/") ? root : root + "/"}${path}`;
export const isSvgPath = (path) => Boolean(path && /\.svg$/i.test(String(path)));
export const isMarkdownPath = (path) => Boolean(path && /\.(?:md|markdown|mdx)$/i.test(String(path)));
export const isHtmlPath = (path) => Boolean(path && /\.html?$/i.test(String(path)));
const RASTER_IMG_RE = /\.(png|jpe?g|jfif|gif|webp|bmp|ico|avif|heic|heif|tiff?|tga|pbm|pgm|ppm|qoi|jxl)$/i;
const NATIVE_IMG_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp"]);
export const isRasterImagePath = (path) => Boolean(path && RASTER_IMG_RE.test(String(path)));

export function decodeBase64(b64) {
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

export async function readLocalBytes(absPath) {
  const h = home();
  if (absPath === h || absPath.startsWith(h + "/")) {
    try {
      return await fs.readFile(absPath);
    } catch {}
  }
  const r = await exec("sh", ["-c", 'base64 < "$1" | tr -d "\\n"', "sh", absPath], { timeout: 15_000 }).catch(() => null);
  return r?.code === 0 && r.stdout ? decodeBase64(r.stdout) : null;
}

export async function cacheRasterImage(bytes, filePath, tag) {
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

export async function cacheSvgPreview(text, tag) {
  const s = String(text || "").trim();
  if (!s || !/<svg\b/i.test(s)) return null;
  const dir = `${appHome()}/data/viewer-svg-preview`;
  await fs.mkdir(dir, { recursive: true });
  const fileName = `${tag}-${hashStr(s)}.svg`;
  const absPath = `${dir}/${fileName}`;
  await fs.writeFile(absPath, s, "utf8");
  return { relPath: `data/viewer-svg-preview/${fileName}`, ...parseSvgMeta(s) };
}

function withAlpha(hex, aa) {
  const s = String(hex || "");
  return /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(s) ? s.slice(0, 7) + aa : s;
}

export function mdPalette(t, light) {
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
