// Local image caching and dimension parsing shared by image-strip/main.js and link.js.
import * as fs from "fs/promises";
import { appHome, exec, home } from "herdr";

export const IMG_EXT_RE = /\.(png|jpe?g|jfif|gif|webp|bmp|ico|svg|avif|heic|heif|tiff?)$/i;
const NATIVE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg"]);

function hashBytes(u8) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const step = u8.length > 65536 ? Math.floor(u8.length / 16384) : 1;
  for (let i = 0; i < u8.length; i += step) {
    const c = u8[i];
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  h1 = Math.imul(h1 ^ u8.length, 0x01000193) >>> 0;
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

function parseSvgDimensions(u8) {
  let text = "";
  const limit = Math.min(u8.length, 8192);
  for (let i = 0; i < limit; i++) text += String.fromCharCode(u8[i]);
  const vb = text.match(/\bviewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)\s*["']/i);
  const wm = text.match(/<svg\b[^>]*\bwidth\s*=\s*["']\s*([\d.]+)/i);
  const hm = text.match(/<svg\b[^>]*\bheight\s*=\s*["']\s*([\d.]+)/i);
  const width = (wm ? Math.round(Number(wm[1])) : 0) || (vb ? Math.round(Number(vb[1])) : 0);
  const height = (hm ? Math.round(Number(hm[1])) : 0) || (vb ? Math.round(Number(vb[2])) : 0);
  return { width, height };
}

export function parseImageDimensions(u8, ext) {
  if (!u8 || u8.length < 10) return { width: 0, height: 0 };
  if (ext === "svg") return parseSvgDimensions(u8);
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
  if (
    u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46 &&
    u8[8] === 0x57 && u8[9] === 0x45 && u8[10] === 0x42 && u8[11] === 0x50 && u8.length >= 30
  ) {
    const tag = String.fromCharCode(u8[12], u8[13], u8[14], u8[15]);
    if (tag === "VP8 ") return { width: u16le(26) & 0x3fff, height: u16le(28) & 0x3fff };
    if (tag === "VP8L" && u8.length >= 25) {
      const b0 = u8[21], b1 = u8[22], b2 = u8[23], b3 = u8[24];
      return {
        width: 1 + (((b1 & 0x3f) << 8) | b0),
        height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)),
      };
    }
    if (tag === "VP8X") {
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
      if (
        (m >= 0xc0 && m <= 0xc3) || (m >= 0xc5 && m <= 0xc7) ||
        (m >= 0xc9 && m <= 0xcb) || (m >= 0xcd && m <= 0xcf)
      ) {
        if (i + 6 < u8.length) return { width: u16be(i + 5), height: u16be(i + 3) };
      }
      i += len;
    }
  }
  return { width: 0, height: 0 };
}

export function resolveLocalPath(raw, cwd) {
  let p = String(raw || "").trim();
  if (!p) return null;
  if (p.startsWith("file://")) p = decodeURIComponent(p.slice(7));
  if (p === "~") p = home();
  else if (p.startsWith("~/")) p = `${home()}/${p.slice(2)}`;
  else if (!p.startsWith("/")) {
    if (!cwd) return null;
    p = `${cwd.replace(/\/+$/, "")}/${p}`;
  }
  return p;
}

export async function cacheLocalImage(absSource) {
  const bytes = await fs.readFile(absSource).catch(() => null);
  if (!bytes || !bytes.length) return null;
  const rawExt = (String(absSource).split(".").pop() || "png").toLowerCase();
  const dir = `${appHome()}/data/image-strip/thumbs`;
  await fs.mkdir(dir, { recursive: true });
  const hash = hashBytes(bytes);
  const name = String(absSource).split("/").pop() || "image";

  if (NATIVE_EXTS.has(rawExt)) {
    const ext = rawExt === "jpeg" ? "jpg" : rawExt;
    const fileName = `link-${hash}.${ext}`;
    const absPath = `${dir}/${fileName}`;
    if (!(await fs.exists(absPath))) await fs.writeFile(absPath, bytes);
    const { width, height } = parseImageDimensions(bytes, ext);
    return {
      kind: "image",
      url: absSource,
      path: absSource,
      name,
      relPath: `data/image-strip/thumbs/${fileName}`,
      absPath,
      width,
      height,
      bytes: bytes.length,
      alt: name,
      label: name,
    };
  }

  const outName = `link-${hash}.png`;
  const outAbs = `${dir}/${outName}`;
  if (!(await fs.exists(outAbs))) {
    const r = await exec("ffmpeg", ["-y", "-loglevel", "error", "-i", absSource, "-frames:v", "1", outAbs], {
      timeout: 15_000,
    }).catch(() => null);
    if (r?.code !== 0 || !(await fs.exists(outAbs))) return null;
  }
  const pngBytes = await fs.readFile(outAbs).catch(() => null);
  const { width, height } = parseImageDimensions(pngBytes, "png");
  return {
    kind: "image",
    url: absSource,
    path: absSource,
    name,
    relPath: `data/image-strip/thumbs/${outName}`,
    absPath: outAbs,
    width,
    height,
    bytes: bytes.length,
    alt: name,
    label: name,
  };
}
