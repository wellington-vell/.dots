// Media extraction, authenticated GitHub download/cache, and ffmpeg video-to-WebP playback helper.
// Cached files live under ~/.config/herdr-app/data/cc-gh-media/ so GPUI's image("data/cc-gh-media/...")
// can render PNG/JPEG/GIF/SVG and play animated WebP clips natively on the GPU.

import * as fs from "fs/promises";
import { exec, appHome } from "herdr";
import { parseMarkdownBlocks, extractHtmlLinkMap, unescapeHtml } from "./markdown.js";

const MEDIA_EXT_RE = /\.(png|jpe?g|gif|webp|svg|mp4|mov|webm|m4v|mkv)(?:[?#].*)?$/i;
const VIDEO_EXT_RE = /\.(mp4|mov|webm|m4v|mkv)(?:[?#].*)?$/i;
const MD_VIDEO_LINK_RE = /(?<!!)\[[^\]]*\]\(https?:\/\/[^\s)]+\.(?:mp4|mov|webm|m4v|mkv)(?:[?#][^\s)]*)?\)/i;
const ATTACHMENT_RE = /https?:\/\/github\.com\/user-attachments\/assets\/([0-9a-f-]+)/i;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export function mediaKey(url) {
  // Strip ephemeral JWT tokens so signed private-user-images URLs reuse the same cache entry.
  const canon = String(url || "").replace(/([?&])jwt=[^&]+/gi, "$1").replace(/[?&]+$/, "");
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  for (let i = 0; i < canon.length; i++) {
    const c = canon.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

// Maps original markdown URLs (especially user-attachments/assets/<uuid>) to signed URLs from GitHub's body_html.
export function resolveHtmlMediaMap(bodyHtml) {
  const map = new Map();
  if (!bodyHtml) return map;
  const html = String(bodyHtml);

  // <video ... src="..."> and <source ... src="...">
  for (const m of html.matchAll(/<(?:video|source)\b[^>]*\bsrc="([^"]+)"[^>]*>/gi)) {
    const src = unescapeHtml(m[1]);
    map.set(src, { resolvedUrl: src, hint: "video" });
    const u = src.match(UUID_RE);
    if (u) map.set(`uuid:${u[0].toLowerCase()}`, { resolvedUrl: src, hint: "video" });
  }
  // <a href="orig">...<img src="signed">...</a>
  for (const m of html.matchAll(/<a\b[^>]*\bhref="([^"]+)"[^>]*>[\s\S]*?<img\b[^>]*\bsrc="([^"]+)"[^>]*>[\s\S]*?<\/a>/gi)) {
    const href = unescapeHtml(m[1]), src = unescapeHtml(m[2]);
    map.set(href, { resolvedUrl: src, hint: "image" });
    map.set(src, { resolvedUrl: src, hint: "image" });
    const u1 = href.match(UUID_RE), u2 = src.match(UUID_RE);
    if (u1) map.set(`uuid:${u1[0].toLowerCase()}`, { resolvedUrl: src, hint: "image" });
    if (u2) map.set(`uuid:${u2[0].toLowerCase()}`, { resolvedUrl: src, hint: "image" });
  }
  // Standalone <img ... src="...">
  for (const m of html.matchAll(/<img\b[^>]*\bsrc="([^"]+)"[^>]*>/gi)) {
    const src = unescapeHtml(m[1]);
    if (!map.has(src)) map.set(src, { resolvedUrl: src, hint: "image" });
    const u = src.match(UUID_RE);
    if (u && !map.has(`uuid:${u[0].toLowerCase()}`)) map.set(`uuid:${u[0].toLowerCase()}`, { resolvedUrl: src, hint: "image" });
  }
  return map;
}

function lookupResolved(url, htmlMap) {
  const direct = htmlMap.get(url);
  if (direct) return direct;
  const u = url.match(UUID_RE);
  if (u) {
    const byUuid = htmlMap.get(`uuid:${u[0].toLowerCase()}`);
    if (byUuid) return byUuid;
  }
  return { resolvedUrl: url, hint: VIDEO_EXT_RE.test(url) ? "video" : "unknown" };
}

function extractInlineMedia(text, htmlMap) {
  const items = [];
  let cleaned = text;

  // Linked markdown image: [![alt](imgUrl)](linkUrl)
  cleaned = cleaned.replace(/\[!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)\]\((https?:\/\/[^\s)]+)\)/g, (_m, alt, imgUrl) => {
    const res = lookupResolved(imgUrl, htmlMap);
    items.push({ url: imgUrl, resolvedUrl: res.resolvedUrl, alt: alt.trim(), hint: res.hint === "unknown" ? "image" : res.hint });
    return "";
  });

  // Markdown image: ![alt](url)
  cleaned = cleaned.replace(/!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g, (_m, alt, imgUrl) => {
    const res = lookupResolved(imgUrl, htmlMap);
    items.push({ url: imgUrl, resolvedUrl: res.resolvedUrl, alt: alt.trim(), hint: res.hint === "unknown" ? "image" : res.hint });
    return "";
  });

  // HTML <video ...>...</video>
  cleaned = cleaned.replace(/<video\b[^>]*>[\s\S]*?<\/video>|<video\b[^>]*\/?>/gi, (tag) => {
    const srcM = tag.match(/\bsrc=["']([^"']+)["']/i);
    if (srcM) {
      const url = unescapeHtml(srcM[1]);
      const res = lookupResolved(url, htmlMap);
      items.push({ url, resolvedUrl: res.resolvedUrl, alt: "", hint: "video" });
      return "";
    }
    return tag;
  });

  // HTML <img ...>
  cleaned = cleaned.replace(/<img\b[^>]*>/gi, (tag) => {
    const srcM = tag.match(/\bsrc=["']([^"']+)["']/i);
    if (!srcM) return tag;
    const url = unescapeHtml(srcM[1]);
    const altM = tag.match(/\balt=["']([^"']*)["']/i);
    const res = lookupResolved(url, htmlMap);
    items.push({ url, resolvedUrl: res.resolvedUrl, alt: altM ? unescapeHtml(altM[1]).trim() : "", hint: res.hint === "unknown" ? "image" : res.hint });
    return "";
  });

  // Markdown video links: [▶ antes.webm](https://...webm?raw=true)
  const videoLinkLabels = [];
  cleaned = cleaned.replace(/(?<!!)\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g, (full, label, linkUrl) => {
    const res = lookupResolved(linkUrl, htmlMap);
    if (!VIDEO_EXT_RE.test(linkUrl) && res.hint !== "video") return full;
    const cleanLabel = label.replace(/^[▶▸►\s]+/, "").trim();
    items.push({ url: linkUrl, resolvedUrl: res.resolvedUrl, alt: cleanLabel, hint: "video" });
    const marker = `__VIDLINK_${videoLinkLabels.length}__`;
    videoLinkLabels.push(cleanLabel);
    return marker;
  });

  if (videoLinkLabels.length) {
    const withoutMarkers = cleaned.replace(/__VIDLINK_\d+__/g, "").trim();
    if (!withoutMarkers) {
      cleaned = "";
    } else {
      cleaned = cleaned.replace(/__VIDLINK_(\d+)__/g, (_m, idx) => {
        const lbl = videoLinkLabels[Number(idx)];
        return lbl ? `**${lbl}**` : "";
      });
    }
  }

  return { cleaned: cleaned.trim(), items };
}

function splitTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((c) => c.trim());
}

// Splits GitHub markdown into rich GFM blocks (headings, paragraphs, tables, fenced code,
// collapsible <details>, lists, blockquotes, standalone media, and side-by-side media grids)
// plus extracts GitHub's resolved HTML links from body_html.
export function parseRichBody(markdown, bodyHtml) {
  const htmlMap = resolveHtmlMediaMap(bodyHtml);
  const htmlLinks = extractHtmlLinkMap(bodyHtml);
  const seenUrls = new Map();

  const registerMedia = (item) => {
    if (!item?.url) return item;
    if (!seenUrls.has(item.url)) seenUrls.set(item.url, item);
    return item;
  };

  const isBareMediaUrl = (line) => {
    const bareM = line.trim().match(/^(https?:\/\/\S+)$/);
    if (!bareM) return null;
    const url = bareM[1];
    if (ATTACHMENT_RE.test(url) || MEDIA_EXT_RE.test(url) || htmlMap.has(url)) return url;
    return null;
  };

  const hasInlineMedia = (line) =>
    /!\[[^\]]*\]\(https?:\/\/|<img\b|<video\b/i.test(line) || MD_VIDEO_LINK_RE.test(line);

  const hooks = {
    isMediaLine: (line) => Boolean(isBareMediaUrl(line) || hasInlineMedia(line)),
    tryMediaTable: (tableLines) => {
      const hasMedia = tableLines.slice(2).some((l) =>
        /!\[[^\]]*\]\(https?:\/\/|<img\b|<video\b|user-attachments\/assets\//i.test(l) || MD_VIDEO_LINK_RE.test(l)
      );
      if (!hasMedia) return null;
      const headers = splitTableRow(tableLines[0]);
      const rows = tableLines.slice(2).map((l) =>
        splitTableRow(l).map((cell) => {
          const { cleaned, items } = extractInlineMedia(cell, htmlMap);
          items.forEach(registerMedia);
          return { text: cleaned, media: items };
        })
      );
      return { type: "media_grid", headers, rows };
    },
    tryMediaLine: (line) => {
      const bareUrl = isBareMediaUrl(line);
      if (bareUrl) {
        const res = lookupResolved(bareUrl, htmlMap);
        const item = registerMedia({ url: bareUrl, resolvedUrl: res.resolvedUrl, alt: "", hint: res.hint });
        return { cleaned: "", mediaBlock: { type: "media", items: [item] } };
      }
      if (hasInlineMedia(line)) {
        const { cleaned, items } = extractInlineMedia(line, htmlMap);
        if (items.length) {
          items.forEach(registerMedia);
          return { cleaned, mediaBlock: { type: "media", items } };
        }
      }
      return null;
    },
  };

  const blocks = parseMarkdownBlocks(markdown, hooks);

  // Catch any <video> present only in body_html that wasn't matched in markdown.
  for (const [key, val] of htmlMap.entries()) {
    if (key.startsWith("uuid:") || val.hint !== "video") continue;
    const already = [...seenUrls.values()].some((m) => m.url === key || m.resolvedUrl === val.resolvedUrl);
    if (!already) {
      const item = registerMedia({ url: key, resolvedUrl: val.resolvedUrl, alt: "", hint: "video" });
      blocks.push({ type: "media", items: [item] });
    }
  }

  return { blocks, mediaList: [...seenUrls.values()], htmlLinks };
}

// Lightweight avatar downloader/cache for GitHub user avatars (32-64px PNG/JPEG).
export async function fetchAvatar(avatarUrl) {
  if (!avatarUrl) return null;
  const sizedUrl = avatarUrl.includes("?") ? `${avatarUrl}&s=72` : `${avatarUrl}?s=72`;
  const key = `av-${mediaKey(sizedUrl)}`;
  const dir = `${appHome()}/data/cc-gh-media`;
  const relDir = "data/cc-gh-media";
  for (const ext of ["png", "jpg", "webp"]) {
    const p = `${dir}/${key}.${ext}`;
    if (await exists(p)) return `${relDir}/${key}.${ext}`;
  }
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = `${dir}/${key}.dl.tmp`;
  const dl = await exec("sh", ["-c", FETCH_SCRIPT, "sh", sizedUrl, "0", tmpPath, ""], { timeout: 15_000 }).catch(() => null);
  if (!dl || dl.code !== 0) {
    await exec("rm", ["-f", tmpPath]).catch(() => {});
    return null;
  }
  const ct = (dl.stdout || "").trim().split("\n").pop() || "";
  const det = extFromContentType(ct, sizedUrl);
  const ext = det?.kind === "image" ? det.ext : "png";
  const finalPath = `${dir}/${key}.${ext}`;
  await exec("mv", ["-f", tmpPath, finalPath]).catch(() => {});
  return (await exists(finalPath)) ? `${relDir}/${key}.${ext}` : null;
}

function downloadTarget(url, resolvedUrl) {
  // Private repo blob/raw URLs -> raw.githubusercontent.com with GitHub Bearer token.
  const blobM = String(url).match(/^https?:\/\/github\.com\/([^/]+\/[^/]+)\/(?:blob|raw)\/([^?#]+)/i);
  if (blobM) {
    return { fetchUrl: `https://raw.githubusercontent.com/${blobM[1]}/${blobM[2]}`, useAuth: true };
  }
  const target = resolvedUrl || url;
  if (/private-user-images\.githubusercontent\.com|objects\.githubusercontent\.com|release-assets\.githubusercontent\.com/i.test(target)) {
    return { fetchUrl: target, useAuth: false };
  }
  if (/raw\.githubusercontent\.com|github\.com\/user-attachments\//i.test(target)) {
    return { fetchUrl: target, useAuth: true };
  }
  return { fetchUrl: target, useAuth: false };
}

async function exists(path) {
  try {
    if (typeof fs.exists === "function") return Boolean(await fs.exists(path));
    await fs.stat(path);
    return true;
  } catch {
    return false;
  }
}

const FETCH_SCRIPT = `
set -eu
URL="$1"
USE_AUTH="$2"
OUT="$3"
TOKEN="$4"

CT=""
if [ "$USE_AUTH" = "1" ] && [ -n "$TOKEN" ]; then
  CT=$(curl -fsSL --max-time 45 --max-filesize 52428800 -H "Authorization: Bearer $TOKEN" -w '%{content_type}' -o "$OUT" "$URL" 2>/dev/null) || CT=""
fi
if [ ! -s "$OUT" ]; then
  CT=$(curl -fsSL --max-time 45 --max-filesize 52428800 -w '%{content_type}' -o "$OUT" "$URL")
fi
printf '%s\\n' "$CT"
`;

function extFromContentType(ct, url) {
  const c = String(ct || "").toLowerCase().split(";")[0].trim();
  if (c === "image/png") return { kind: "image", ext: "png" };
  if (c === "image/jpeg" || c === "image/jpg") return { kind: "image", ext: "jpg" };
  if (c === "image/gif") return { kind: "image", ext: "gif" };
  if (c === "image/webp") return { kind: "image", ext: "webp" };
  if (c === "image/svg+xml") return { kind: "image", ext: "svg" };
  if (c === "video/mp4") return { kind: "video", ext: "mp4" };
  if (c === "video/webm") return { kind: "video", ext: "webm" };
  if (c === "audio/webm" && VIDEO_EXT_RE.test(String(url || ""))) return { kind: "video", ext: "webm" };
  if (c === "video/quicktime") return { kind: "video", ext: "mov" };
  if (c === "video/x-matroska") return { kind: "video", ext: "mkv" };
  if (c.startsWith("video/")) return { kind: "video", ext: "mp4" };
  if (c.startsWith("image/")) return { kind: "image", ext: "png" };
  const extM = String(url || "").match(/\.([a-z0-9]+)(?:[?#].*)?$/i);
  const e = extM ? extM[1].toLowerCase() : "";
  if (["mp4", "mov", "webm", "m4v", "mkv"].includes(e)) return { kind: "video", ext: e === "m4v" ? "mp4" : e };
  if (["png", "jpg", "jpeg", "gif", "webp", "svg"].includes(e)) return { kind: "image", ext: e === "jpeg" ? "jpg" : e };
  return null;
}

async function probeFile(path) {
  const r = await exec("ffprobe", [
    "-v", "error",
    "-show_entries", "format=format_name,duration",
    "-show_entries", "stream=codec_type,codec_name,width,height,nb_frames",
    "-of", "json",
    path,
  ], { timeout: 15_000 }).catch(() => null);
  if (!r || r.code !== 0) return null;
  try {
    const d = JSON.parse(r.stdout || "{}");
    const streams = d.streams ?? [];
    const v = streams.find((s) => s.codec_type === "video");
    const hasAudio = streams.some((s) => s.codec_type === "audio");
    const duration = Number(d.format?.duration) || 0;
    const formatName = String(d.format?.format_name || "");
    return { width: Number(v?.width) || 0, height: Number(v?.height) || 0, codec: v?.codec_name || "", formatName, duration, hasAudio };
  } catch {
    return null;
  }
}

async function extractEndFrame(finalPath, dir, relDir, key) {
  const endTmp = `${dir}/${key}.end.tmp.jpg`;
  const endPath = `${dir}/${key}.end.jpg`;
  const endRel = `${relDir}/${key}.end.jpg`;
  if (await exists(endPath)) return endRel;
  const res = await exec("ffmpeg", [
    "-y", "-v", "error", "-sseof", "-0.15", "-i", finalPath,
    "-frames:v", "1", "-vf", "scale='min(960,iw)':-2", "-q:v", "3", endTmp,
  ], { timeout: 20_000 }).catch(() => null);
  if (res?.code === 0 && await exists(endTmp)) {
    await exec("mv", ["-f", endTmp, endPath]).catch(() => {});
  }
  return (await exists(endPath)) ? endRel : null;
}

export async function fetchMedia(item, token) {
  const key = mediaKey(item.url);
  const dir = `${appHome()}/data/cc-gh-media`;
  const relDir = "data/cc-gh-media";
  const metaPath = `${dir}/${key}.json`;

  // Return cached entry if files still exist on disk.
  if (await exists(metaPath)) {
    try {
      const cached = JSON.parse(await fs.readFile(metaPath, "utf8"));
      if (cached.kind === "image" && cached.absPath && await exists(cached.absPath)) return cached;
      if (cached.kind === "video" && cached.absPath && await exists(cached.absPath) && await exists(`${appHome()}/${cached.posterRel}`)) {
        let dirty = false;
        // Invalidate older looping clip filenames so play-once clips are generated cleanly.
        if (cached.clipRel && (!cached.clipRel.endsWith(".clip1.webp") || !(await exists(`${appHome()}/${cached.clipRel}`)))) {
          cached.clipRel = null;
          dirty = true;
        }
        if (!cached.endRel || !(await exists(`${appHome()}/${cached.endRel}`))) {
          cached.endRel = await extractEndFrame(cached.absPath, dir, relDir, key);
          dirty = true;
        }
        if (dirty) await fs.writeFile(metaPath, JSON.stringify(cached)).catch(() => {});
        return cached;
      }
    } catch {}
  }

  await fs.mkdir(dir, { recursive: true });
  const tmpPath = `${dir}/${key}.dl.tmp`;
  const { fetchUrl, useAuth } = downloadTarget(item.url, item.resolvedUrl);
  const dl = await exec("sh", ["-c", FETCH_SCRIPT, "sh", fetchUrl, useAuth ? "1" : "0", tmpPath, token || ""], { timeout: 50_000 });
  if (dl.code !== 0) {
    await exec("rm", ["-f", tmpPath]).catch(() => {});
    throw new Error((dl.stderr || "download failed").trim().split("\n")[0].slice(0, 120));
  }

  const ct = (dl.stdout || "").trim().split("\n").pop() || "";
  if (/text\/html/i.test(ct)) {
    await exec("rm", ["-f", tmpPath]).catch(() => {});
    throw new Error("Received HTML instead of media (auth or link issue)");
  }

  let detected = extFromContentType(ct, item.url);
  const probe = await probeFile(tmpPath);

  if (!detected && probe) {
    const isVidContainer = /mp4|mov|m4a|3gp|matroska|webm|avi|flv/i.test(probe.formatName);
    if (isVidContainer || (probe.duration > 0.2 && !/gif|webp|png|jpeg|image2/i.test(probe.formatName))) {
      detected = { kind: "video", ext: /webm/i.test(probe.formatName) ? "webm" : "mp4" };
    } else if (probe.width > 0) {
      const ext = /png/i.test(probe.codec) ? "png" : /webp/i.test(probe.codec) ? "webp" : /gif/i.test(probe.codec) ? "gif" : "jpg";
      detected = { kind: "image", ext };
    }
  }
  if (!detected) detected = item.hint === "video" ? { kind: "video", ext: "mp4" } : { kind: "image", ext: "png" };

  // Reclassify octet-stream videos that came back with generic extension.
  if (detected.kind === "image" && probe && /mp4|mov|matroska|webm/i.test(probe.formatName)) {
    detected = { kind: "video", ext: /webm/i.test(probe.formatName) ? "webm" : "mp4" };
  }

  const finalPath = `${dir}/${key}.${detected.ext}`;
  await exec("mv", ["-f", tmpPath, finalPath]);

  if (detected.kind === "image") {
    let width = probe?.width || 0, height = probe?.height || 0;
    if (detected.ext === "svg" && (!width || !height)) {
      try {
        const svgText = await fs.readFile(finalPath, "utf8");
        const vb = svgText.match(/viewBox=["'][\d.\s-]+?\s+([\d.]+)\s+([\d.]+)["']/i);
        if (vb) { width = Number(vb[1]) || 800; height = Number(vb[2]) || 450; }
      } catch {}
    }
    const meta = {
      kind: "image",
      key,
      url: item.url,
      relPath: `${relDir}/${key}.${detected.ext}`,
      absPath: finalPath,
      width: width || 800,
      height: height || 450,
      ext: detected.ext,
    };
    await fs.writeFile(metaPath, JSON.stringify(meta));
    return meta;
  }

  // Video: extract poster (first frame) and end frame immediately.
  const posterTmp = `${dir}/${key}.poster.tmp.jpg`;
  const posterPath = `${dir}/${key}.poster.jpg`;
  const posterRel = `${relDir}/${key}.poster.jpg`;
  const posterRes = await exec("ffmpeg", [
    "-y", "-v", "error", "-i", finalPath,
    "-frames:v", "1", "-vf", "scale='min(960,iw)':-2", "-q:v", "3", posterTmp,
  ], { timeout: 20_000 }).catch(() => null);
  if (posterRes?.code === 0) await exec("mv", ["-f", posterTmp, posterPath]);
  const endRel = await extractEndFrame(finalPath, dir, relDir, key);

  const meta = {
    kind: "video",
    key,
    url: item.url,
    absPath: finalPath,
    posterRel: (await exists(posterPath)) ? posterRel : null,
    endRel,
    clipRel: null,
    width: probe?.width || 1280,
    height: probe?.height || 720,
    duration: probe?.duration || 0,
    hasAudio: Boolean(probe?.hasAudio),
  };
  await fs.writeFile(metaPath, JSON.stringify(meta));
  return meta;
}

// Transcodes a cached video into a smooth GPU-playable animated WebP clip (plays once, capped at 60s).
export async function prepareVideoClip(meta) {
  const dir = `${appHome()}/data/cc-gh-media`;
  const relDir = "data/cc-gh-media";
  const clipRel = `${relDir}/${meta.key}.clip1.webp`;
  const clipPath = `${dir}/${meta.key}.clip1.webp`;
  const clipTmp = `${dir}/${meta.key}.clip1.tmp.webp`;
  const metaPath = `${dir}/${meta.key}.json`;

  if (await exists(clipPath)) {
    const updated = { ...meta, clipRel };
    await fs.writeFile(metaPath, JSON.stringify(updated)).catch(() => {});
    return updated;
  }

  const r = await exec("ffmpeg", [
    "-y", "-v", "error",
    "-i", meta.absPath,
    "-t", "60",
    "-vf", "fps=15,scale='min(960,iw)':-2:flags=lanczos",
    "-c:v", "libwebp_anim",
    "-lossless", "0",
    "-compression_level", "3",
    "-q:v", "74",
    "-loop", "1",
    "-an",
    clipTmp,
  ], { timeout: 120_000 });

  if (r.code !== 0) {
    await exec("rm", ["-f", clipTmp]).catch(() => {});
    throw new Error((r.stderr || "ffmpeg clip conversion failed").trim().split("\n")[0].slice(0, 120));
  }

  await exec("mv", ["-f", clipTmp, clipPath]);
  const updated = { ...meta, clipRel };
  await fs.writeFile(metaPath, JSON.stringify(updated)).catch(() => {});
  return updated;
}
