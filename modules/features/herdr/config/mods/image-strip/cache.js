// Local image caching and dimension parsing shared by image-strip/main.js and link.js.
import * as fs from "fs/promises";
import { appHome, exec, home } from "herdr";
import { hashBytes, parseImageDimensions } from "./lib/images.js";

export { parseImageDimensions };

export const IMG_EXT_RE = /\.(png|jpe?g|jfif|gif|webp|bmp|ico|svg|avif|heic|heif|tiff?)$/i;
const NATIVE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg"]);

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

  const entry = (fileName, { width, height }) => ({
    kind: "image",
    url: absSource,
    path: absSource,
    name,
    relPath: `data/image-strip/thumbs/${fileName}`,
    absPath: `${dir}/${fileName}`,
    width,
    height,
    bytes: bytes.length,
    alt: name,
    label: name,
  });

  if (NATIVE_EXTS.has(rawExt)) {
    const ext = rawExt === "jpeg" ? "jpg" : rawExt;
    const fileName = `link-${hash}.${ext}`;
    const absPath = `${dir}/${fileName}`;
    if (!(await fs.exists(absPath))) await fs.writeFile(absPath, bytes);
    return entry(fileName, parseImageDimensions(bytes, ext));
  }

  const outName = `link-${hash}.png`;
  const outAbs = `${dir}/${outName}`;
  if (!(await fs.exists(outAbs))) {
    const r = await exec("ffmpeg", ["-y", "-loglevel", "error", "-i", absSource, "-frames:v", "1", outAbs], {
      timeout: 15_000,
    }).catch(() => null);
    if (r?.code !== 0 || !(await fs.exists(outAbs))) return null;
  }
  return entry(outName, parseImageDimensions(await fs.readFile(outAbs).catch(() => null), "png"));
}
