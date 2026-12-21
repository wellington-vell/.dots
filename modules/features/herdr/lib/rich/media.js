// Media extraction, authenticated GitHub download/cache (including legacy attachments & Git LFS),
// HTML <table> / <picture> / multi-line <video> parsing, and ffmpeg video-to-WebP playback helper.
// Cached files live under ~/.config/herdr-app/cache/rich-media/ so GPUI's image("cache/rich-media/...")
// can render PNG/JPEG/GIF/SVG and play animated WebP clips natively on the GPU.

import * as fs from "fs/promises";
import { exec, appHome } from "herdr";
import { parseMarkdownBlocks, extractHtmlLinkMap, extractReferenceDefinitions, unescapeHtml } from "./markdown.js";

const MEDIA_EXT_RE = /\.(png|jpe?g|gif|webp|avif|svg|mp4|mov|webm|m4v|mkv|ogv)(?:[?#].*)?$/i;
const VIDEO_EXT_RE = /\.(mp4|mov|webm|m4v|mkv|ogv)(?:[?#].*)?$/i;
const MD_VIDEO_LINK_RE = /(?<!!)\[[^\]]*\]\((?:https?:|\/\/|\/)[^\s)]+\.(?:mp4|mov|webm|m4v|mkv|ogv)(?:[?#][^\s)]*)?\)/i;
const ATTACHMENT_RE = /https?:\/\/(?:github\.com\/(?:user-attachments\/assets\/[\w-]+|[^/]+\/[^/]+\/assets\/\d+\/[\w-]+)|uploads\.linear\.app\/[\w-]+\/[\w-]+\/[\w-]+)/i;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export function normalizeGitHubMediaUrl(rawUrl, repoName = "") {
  const s = unescapeHtml(String(rawUrl || "").trim());
  if (!s) return "";
  if (/^\/\/(?![/\\])/.test(s)) return `https:${s}`;
  if (/^\/(?![/\\])/.test(s)) return `https://github.com${s}`;
  if (!/^[a-z][a-z\d+.-]*:/i.test(s) && repoName && !s.startsWith("#")) {
    // Repo-relative media path (e.g. "docs/demo.png")
    const clean = s.replace(/^\.\//, "");
    return `https://github.com/${repoName}/raw/HEAD/${clean}`;
  }
  return s;
}

function detectThemeHint(url) {
  const lower = String(url || "").toLowerCase();
  if (lower.endsWith("#gh-dark-mode-only")) return "dark";
  if (lower.endsWith("#gh-light-mode-only")) return "light";
  return null;
}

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
  for (const m of html.matchAll(/<(?:video|source)\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)) {
    const src = unescapeHtml(m[1]);
    map.set(src, { resolvedUrl: src, hint: "video" });
    const u = src.match(UUID_RE);
    if (u) map.set(`uuid:${u[0].toLowerCase()}`, { resolvedUrl: src, hint: "video" });
  }
  // <a href="orig">...<img src="signed">...</a>
  for (const m of html.matchAll(/<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>[\s\S]*?<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>[\s\S]*?<\/a>/gi)) {
    const href = unescapeHtml(m[1]), src = unescapeHtml(m[2]);
    map.set(href, { resolvedUrl: src, hint: "image" });
    map.set(src, { resolvedUrl: src, hint: "image" });
    const u1 = href.match(UUID_RE), u2 = src.match(UUID_RE);
    if (u1) map.set(`uuid:${u1[0].toLowerCase()}`, { resolvedUrl: src, hint: "image" });
    if (u2) map.set(`uuid:${u2[0].toLowerCase()}`, { resolvedUrl: src, hint: "image" });
  }
  // Standalone <img ... src="...">
  for (const m of html.matchAll(/<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)) {
    const src = unescapeHtml(m[1]);
    if (!map.has(src)) map.set(src, { resolvedUrl: src, hint: "image" });
    const u = src.match(UUID_RE);
    if (u && !map.has(`uuid:${u[0].toLowerCase()}`)) map.set(`uuid:${u[0].toLowerCase()}`, { resolvedUrl: src, hint: "image" });
  }
  // <source ... srcset="..."> inside <picture>
  for (const m of html.matchAll(/<source\b[^>]*\bsrcset=["']([^"']+)["'][^>]*>/gi)) {
    const firstUrl = unescapeHtml(m[1]).trim().split(/\s+/)[0]?.replace(/,+$/, "");
    if (!firstUrl) continue;
    if (!map.has(firstUrl)) map.set(firstUrl, { resolvedUrl: firstUrl, hint: "image" });
    const u = firstUrl.match(UUID_RE);
    if (u && !map.has(`uuid:${u[0].toLowerCase()}`)) map.set(`uuid:${u[0].toLowerCase()}`, { resolvedUrl: firstUrl, hint: "image" });
  }
  return map;
}

function lookupResolved(url, htmlMap) {
  const direct = htmlMap.get(url);
  if (direct) return direct;
  const stripped = String(url || "").replace(/#gh-(?:dark|light)-mode-only$/i, "");
  if (stripped !== url && htmlMap.has(stripped)) return htmlMap.get(stripped);
  const u = url.match(UUID_RE);
  if (u) {
    const byUuid = htmlMap.get(`uuid:${u[0].toLowerCase()}`);
    if (byUuid) return byUuid;
  }
  return { resolvedUrl: url, hint: VIDEO_EXT_RE.test(url) ? "video" : "unknown" };
}

function parseAttr(tag, attrName) {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'<>]+))`, "i");
  const m = tag.match(re);
  return m ? unescapeHtml(m[1] ?? m[2] ?? m[3] ?? "") : "";
}

// Parses a <picture>...</picture> block into a theme-aware media item (darkUrl / lightUrl / fallback url).
function parsePictureTag(html, htmlMap, repoName) {
  const clean = html.replace(/<!--[\s\S]*?-->/g, "");
  let darkUrl = null;
  let lightUrl = null;
  for (const m of clean.matchAll(/<source\b[^>]*>/gi)) {
    const tag = m[0];
    const mediaAttr = parseAttr(tag, "media");
    const schemeM = mediaAttr.match(/\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)/i);
    if (!schemeM) continue;
    const srcset = parseAttr(tag, "srcset");
    const first = srcset.trim().split(/\s+/)[0]?.replace(/,+$/, "") || "";
    if (!first) continue;
    const norm = normalizeGitHubMediaUrl(first, repoName);
    if (schemeM[1].toLowerCase() === "dark" && !darkUrl) darkUrl = norm;
    if (schemeM[1].toLowerCase() === "light" && !lightUrl) lightUrl = norm;
  }
  const imgM = clean.match(/<img\b[^>]*>/i);
  const fallbackRaw = imgM ? parseAttr(imgM[0], "src") : "";
  const alt = imgM ? parseAttr(imgM[0], "alt").trim() : "";
  const fallbackUrl = fallbackRaw ? normalizeGitHubMediaUrl(fallbackRaw, repoName) : (darkUrl || lightUrl || "");
  if (!fallbackUrl) return null;

  const makeEntry = (u) => {
    if (!u) return null;
    const res = lookupResolved(u, htmlMap);
    return { url: u, resolvedUrl: res.resolvedUrl, alt, hint: "image" };
  };
  const base = makeEntry(fallbackUrl);
  if (darkUrl) base.dark = makeEntry(darkUrl);
  if (lightUrl) base.light = makeEntry(lightUrl);
  return base;
}

function parseVideoHtml(html, htmlMap, repoName) {
  const clean = html.replace(/<!--[\s\S]*?-->/g, "");
  for (const m of clean.matchAll(/<(?:video|source)\b[^>]*>/gi)) {
    const src = parseAttr(m[0], "src");
    if (src) {
      const url = normalizeGitHubMediaUrl(src, repoName);
      if (/^https?:\/\//i.test(url)) {
        const res = lookupResolved(url, htmlMap);
        return { url, resolvedUrl: res.resolvedUrl, alt: "", hint: "video" };
      }
    }
  }
  return null;
}

function extractInlineMedia(text, htmlMap, refDefs = null, repoName = "") {
  const items = [];
  let cleaned = String(text || "");

  // 1. HTML <picture>...</picture>
  cleaned = cleaned.replace(/<picture\b[^>]*>[\s\S]*?<\/picture>/gi, (tag) => {
    const pic = parsePictureTag(tag, htmlMap, repoName);
    if (!pic) return tag;
    items.push(pic);
    return "";
  });

  // 2. Linked markdown image: [![alt](imgUrl)](linkUrl)
  cleaned = cleaned.replace(/\[!\[([^\]]*)\]\(([^\s)]+)(?:\s+"[^"]*")?\)\]\(([^\s)]+)\)/g, (_m, alt, imgUrl) => {
    const url = normalizeGitHubMediaUrl(imgUrl, repoName);
    const res = lookupResolved(url, htmlMap);
    items.push({
      url,
      resolvedUrl: res.resolvedUrl,
      alt: alt.trim(),
      hint: res.hint === "unknown" ? "image" : res.hint,
      themeOnly: detectThemeHint(imgUrl),
    });
    return "";
  });

  // 3. Markdown image: ![alt](url)
  cleaned = cleaned.replace(/!\[([^\]]*)\]\(([^\s)]+)(?:\s+"[^"]*")?\)/g, (_m, alt, imgUrl) => {
    const url = normalizeGitHubMediaUrl(imgUrl, repoName);
    if (!/^https?:\/\//i.test(url)) return _m;
    const res = lookupResolved(url, htmlMap);
    items.push({
      url,
      resolvedUrl: res.resolvedUrl,
      alt: alt.trim(),
      hint: res.hint === "unknown" ? "image" : res.hint,
      themeOnly: detectThemeHint(imgUrl),
    });
    return "";
  });

  // 4. Reference-style markdown image: ![alt][ref] or ![alt][]
  if (refDefs && refDefs.size > 0) {
    cleaned = cleaned.replace(/!\[([^\]]*)\]\[([^\]]*)\]/g, (full, alt, ref) => {
      const key = (ref || alt).trim().replace(/\s+/g, " ").toLowerCase();
      const def = refDefs.get(key);
      if (!def?.url) return full;
      const url = normalizeGitHubMediaUrl(def.url, repoName);
      if (!/^https?:\/\//i.test(url)) return full;
      const res = lookupResolved(url, htmlMap);
      items.push({
        url,
        resolvedUrl: res.resolvedUrl,
        alt: alt.trim(),
        hint: res.hint === "unknown" ? "image" : res.hint,
        themeOnly: detectThemeHint(def.url),
      });
      return "";
    });
  }

  // 5. HTML <video ...>...</video> (including child <source src="...">)
  cleaned = cleaned.replace(/<video\b[^>]*>[\s\S]*?<\/video>|<video\b[^>]*\/?>/gi, (tag) => {
    const vid = parseVideoHtml(tag, htmlMap, repoName);
    if (vid) { items.push(vid); return ""; }
    return tag;
  });

  // 6. HTML <img ...>
  cleaned = cleaned.replace(/<img\b[^>]*>/gi, (tag) => {
    const rawSrc = parseAttr(tag, "src");
    if (!rawSrc) return tag;
    const url = normalizeGitHubMediaUrl(rawSrc, repoName);
    if (!/^https?:\/\//i.test(url)) return tag;
    const alt = parseAttr(tag, "alt").trim();
    const res = lookupResolved(url, htmlMap);
    items.push({
      url,
      resolvedUrl: res.resolvedUrl,
      alt,
      hint: res.hint === "unknown" ? "image" : res.hint,
      themeOnly: detectThemeHint(rawSrc),
    });
    return "";
  });

  // 7. Markdown video links: [▶ antes.webm](https://...webm?raw=true) or [demo.mp4](https://uploads.linear.app/...)
  const videoLinkLabels = [];
  cleaned = cleaned.replace(/(?<!!)\[([^\]]*)\]\(([^\s)]+)\)/g, (full, label, rawUrl) => {
    const linkUrl = normalizeGitHubMediaUrl(rawUrl, repoName);
    if (!/^https?:\/\//i.test(linkUrl)) return full;
    const res = lookupResolved(linkUrl, htmlMap);
    const cleanLabel = label.replace(/^[▶▸►\s]+/, "").trim();
    if (!VIDEO_EXT_RE.test(linkUrl) && !(ATTACHMENT_RE.test(linkUrl) && VIDEO_EXT_RE.test(cleanLabel)) && res.hint !== "video") return full;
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

// Parses a raw HTML <table>...</table> block into either a media_grid (if any cell has media)
// or a regular GFM table block.
function parseHtmlTable(html, htmlMap, refDefs, repoName, registerMedia) {
  const rowMatches = [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)];
  if (!rowMatches.length) return null;

  const parsedRows = [];
  for (const rm of rowMatches) {
    const cells = [];
    for (const cm of rm[1].matchAll(/<(th|td)\b([^>]*)>([\s\S]*?)<\/\1>/gi)) {
      const isHeader = cm[1].toLowerCase() === "th";
      const attrs = cm[2] || "";
      const alignM = attrs.match(/\balign=["']?(left|center|right)["']?/i);
      const rawContent = cm[3].trim();
      cells.push({
        isHeader,
        align: alignM ? alignM[1].toLowerCase() : "left",
        raw: rawContent,
      });
    }
    if (cells.length) parsedRows.push(cells);
  }
  if (!parsedRows.length) return null;

  // Check if any cell contains media (<img>, <video>, <picture>, markdown image, or attachment URL).
  let hasMedia = false;
  const extractedRows = parsedRows.map((row) =>
    row.map((cell) => {
      let raw = cell.raw;
      // Also handle bare attachment/media URLs inside <td>
      const bareM = raw.trim().match(/^<(https?:\/\/[^>]+)>$/) || raw.trim().match(/^(https?:\/\/\S+)$/);
      if (bareM && (ATTACHMENT_RE.test(bareM[1]) || MEDIA_EXT_RE.test(bareM[1]) || htmlMap.has(bareM[1]))) {
        const url = normalizeGitHubMediaUrl(bareM[1], repoName);
        const res = lookupResolved(url, htmlMap);
        hasMedia = true;
        const item = { url, resolvedUrl: res.resolvedUrl, alt: "", hint: res.hint };
        return { isHeader: cell.isHeader, align: cell.align, text: "", media: [item] };
      }
      const { cleaned, items } = extractInlineMedia(raw, htmlMap, refDefs, repoName);
      if (items.length) hasMedia = true;
      // Clean leftover simple wrapper tags (<p>, <div>, <br>) inside table cells.
      const cleanText = cleaned
        .replace(/<\/?(?:p|div|center)\b[^>]*>/gi, " ")
        .replace(/\s+/g, " ")
        .trim();
      return { isHeader: cell.isHeader, align: cell.align, text: cleanText, media: items };
    })
  );

  const firstAllHeader = extractedRows[0].every((c) => c.isHeader);
  const colCount = Math.max(...extractedRows.map((r) => r.length));

  if (hasMedia) {
    for (const row of extractedRows) {
      for (const cell of row) cell.media.forEach(registerMedia);
    }
    const headers = firstAllHeader
      ? extractedRows[0].map((c) => c.text)
      : Array.from({ length: colCount }, () => "");
    const bodyRows = (firstAllHeader ? extractedRows.slice(1) : extractedRows).map((r) => {
      const padded = r.map((c) => ({ text: c.text, media: c.media }));
      while (padded.length < colCount) padded.push({ text: "", media: [] });
      return padded;
    });
    return { type: "media_grid", headers, rows: bodyRows };
  }

  // Regular HTML table -> standard GFM table block
  const headers = extractedRows[0].map((c) => c.text);
  const aligns = extractedRows[0].map((c) => c.align || "left");
  const rows = extractedRows.slice(1).map((r) => {
    const vals = r.map((c) => c.text);
    while (vals.length < headers.length) vals.push("");
    return vals.slice(0, headers.length);
  });
  return { type: "table", headers, aligns, rows };
}

// Splits GitHub markdown into rich GFM blocks (headings, paragraphs, tables, HTML tables,
// fenced/indented code, collapsible <details>, lists + task offsets, blockquotes + alerts,
// footnotes, math, mermaid, standalone media, <picture>, and side-by-side media grids)
// plus extracts GitHub's resolved HTML links from body_html.
export function parseRichBody(markdown, bodyHtml, repoName = "") {
  const htmlMap = resolveHtmlMediaMap(bodyHtml);
  const htmlLinks = extractHtmlLinkMap(bodyHtml);
  const refDefs = extractReferenceDefinitions(markdown);
  const seenUrls = new Map();

  const registerOne = (item) => {
    if (!item?.url) return item;
    if (!seenUrls.has(item.url)) seenUrls.set(item.url, item);
    return item;
  };
  const registerMedia = (item) => {
    if (!item) return item;
    registerOne(item);
    if (item.dark) registerOne(item.dark);
    if (item.light) registerOne(item.light);
    return item;
  };

  const isBareMediaUrl = (line) => {
    const bareM = line.trim().match(/^<?(https?:\/\/\S+?)>?$/);
    if (!bareM) return null;
    const url = bareM[1];
    if (ATTACHMENT_RE.test(url) || MEDIA_EXT_RE.test(url) || htmlMap.has(url)) return url;
    return null;
  };

  const hasInlineMedia = (line) =>
    /!\[[^\]]*\]\([^\s)]+\)|!\[[^\]]*\]\[[^\]]*\]|<img\b|<video\b|<picture\b/i.test(line) || MD_VIDEO_LINK_RE.test(line);

  const hooks = {
    refDefs,
    isMediaLine: (line) => Boolean(isBareMediaUrl(line) || hasInlineMedia(line)),
    isMultiLineMediaStart: (line) => /^\s*<(?:picture|video|table)\b/i.test(line),
    tryMultiLineBlock: (lines, startIdx) => {
      const first = lines[startIdx] || "";
      // 1. Multi-line <picture>...</picture>
      if (/^\s*<picture\b/i.test(first)) {
        const maxEnd = Math.min(lines.length, startIdx + 16);
        let j = startIdx;
        while (j < maxEnd && !/<\/picture>/i.test(lines[j])) j++;
        if (j < maxEnd && /<\/picture>/i.test(lines[j])) {
          const chunk = lines.slice(startIdx, j + 1).join("\n");
          const pic = parsePictureTag(chunk, htmlMap, repoName);
          if (pic) {
            registerMedia(pic);
            return { nextIdx: j + 1, block: { type: "media", items: [pic] } };
          }
        }
      }
      // 2. Multi-line <video>...</video> (supports nested <source src="...">)
      if (/^\s*<video\b/i.test(first)) {
        const maxEnd = Math.min(lines.length, startIdx + 16);
        let j = startIdx;
        while (j < maxEnd && !/<\/video>/i.test(lines[j])) j++;
        if (j < maxEnd && /<\/video>/i.test(lines[j])) {
          const chunk = lines.slice(startIdx, j + 1).join("\n");
          const vid = parseVideoHtml(chunk, htmlMap, repoName);
          if (vid) {
            registerMedia(vid);
            return { nextIdx: j + 1, block: { type: "media", items: [vid] } };
          }
        }
      }
      // 3. Raw HTML <table>...</table> (up to 80 lines)
      if (/^\s*<table\b/i.test(first)) {
        const maxEnd = Math.min(lines.length, startIdx + 80);
        let depth = 0;
        let j = startIdx;
        for (; j < maxEnd; j++) {
          const ln = lines[j];
          depth += (ln.match(/<table\b/gi) || []).length - (ln.match(/<\/table\s*>/gi) || []).length;
          if (depth <= 0) break;
        }
        if (depth === 0 && j < maxEnd && /<\/table\s*>/i.test(lines[j])) {
          const chunk = lines.slice(startIdx, j + 1).join("\n");
          const tbl = parseHtmlTable(chunk, htmlMap, refDefs, repoName, registerMedia);
          if (tbl) return { nextIdx: j + 1, block: tbl };
        }
      }
      return null;
    },
    tryMediaTable: (tableLines) => {
      const hasMedia = tableLines.slice(2).some((l) =>
        /!\[[^\]]*\]\([^\s)]+\)|!\[[^\]]*\]\[[^\]]*\]|<img\b|<video\b|<picture\b|user-attachments\/assets\/|\/assets\/\d+\/|uploads\.linear\.app\//i.test(l) || MD_VIDEO_LINK_RE.test(l)
      );
      if (!hasMedia) return null;
      const headers = splitTableRow(tableLines[0]);
      const rows = tableLines.slice(2).map((l) =>
        splitTableRow(l).map((cell) => {
          const { cleaned, items } = extractInlineMedia(cell, htmlMap, refDefs, repoName);
          items.forEach(registerMedia);
          return { text: cleaned, media: items };
        })
      );
      return { type: "media_grid", headers, rows };
    },
    tryMediaLine: (line) => {
      const bareUrl = isBareMediaUrl(line);
      if (bareUrl) {
        const url = normalizeGitHubMediaUrl(bareUrl, repoName);
        const res = lookupResolved(url, htmlMap);
        const item = registerMedia({
          url,
          resolvedUrl: res.resolvedUrl,
          alt: "",
          hint: res.hint,
          themeOnly: detectThemeHint(bareUrl),
        });
        return { cleaned: "", mediaBlock: { type: "media", items: [item] } };
      }
      if (hasInlineMedia(line)) {
        const { cleaned, items } = extractInlineMedia(line, htmlMap, refDefs, repoName);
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

  return { blocks, mediaList: [...seenUrls.values()], htmlLinks, refDefs };
}

// Lightweight avatar downloader/cache for GitHub and Linear user avatars (32-72px PNG/JPEG).
export async function fetchAvatar(avatarUrl) {
  if (!avatarUrl) return null;
  const isGhAvatar = /githubusercontent\.com|github\.com/i.test(avatarUrl);
  const sizedUrl = isGhAvatar
    ? (avatarUrl.includes("?") ? `${avatarUrl}&s=72` : `${avatarUrl}?s=72`)
    : avatarUrl;
  const key = `av-${mediaKey(sizedUrl)}`;
  const dir = `${appHome()}/cache/rich-media`;
  const relDir = "cache/rich-media";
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
  if (/raw\.githubusercontent\.com|media\.githubusercontent\.com|github\.com\/(?:user-attachments\/|[^/]+\/[^/]+\/assets\/\d+\/)|uploads\.linear\.app\//i.test(target)) {
    return { fetchUrl: target, useAuth: true };
  }
  return { fetchUrl: target, useAuth: false };
}

function gitHubLfsUrl(fetchUrl) {
  const m = String(fetchUrl || "").match(/^https:\/\/raw\.githubusercontent\.com(\/[^?#]+(?:\?[^#]*)?)/i);
  return m ? `https://media.githubusercontent.com/media${m[1]}` : null;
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
  rm -f "$OUT"
  CT=$(curl -fsSL --max-time 45 --max-filesize 52428800 -H "Authorization: Bearer $TOKEN" -w '%{content_type}' -o "$OUT" "$URL" 2>/dev/null) || CT=""
  if [ ! -s "$OUT" ]; then
    rm -f "$OUT"
    CT=$(curl -fsSL --max-time 45 --max-filesize 52428800 -H "Authorization: $TOKEN" -w '%{content_type}' -o "$OUT" "$URL" 2>/dev/null) || CT=""
  fi
fi
if [ ! -s "$OUT" ]; then
  rm -f "$OUT"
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
  if (["mp4", "mov", "webm", "m4v", "mkv", "ogv"].includes(e)) return { kind: "video", ext: e === "m4v" ? "mp4" : e };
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
  const dir = `${appHome()}/cache/rich-media`;
  const relDir = "cache/rich-media";
  const metaPath = `${dir}/${key}.json`;

  // Return cached entry if files still exist on disk.
  if (await exists(metaPath)) {
    try {
      const cached = JSON.parse(await fs.readFile(metaPath, "utf8"));
      if (cached.kind === "image" && cached.absPath && await exists(cached.absPath)) return cached;
      if (cached.kind === "video" && cached.absPath && await exists(cached.absPath) && await exists(`${appHome()}/${cached.posterRel}`)) {
        let dirty = false;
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
  let dl = await exec("sh", ["-c", FETCH_SCRIPT, "sh", fetchUrl, useAuth ? "1" : "0", tmpPath, token || ""], { timeout: 50_000 });
  if (dl.code !== 0) {
    await exec("rm", ["-f", tmpPath]).catch(() => {});
    throw new Error((dl.stderr || "download failed").trim().split("\n")[0].slice(0, 120));
  }

  let ct = (dl.stdout || "").trim().split("\n").pop() || "";

  // Git LFS fallback: raw.githubusercontent.com returns a text/plain LFS pointer -> fetch from media.githubusercontent.com.
  const lfsUrl = gitHubLfsUrl(fetchUrl);
  if (lfsUrl && /^text\/plain\b/i.test(ct)) {
    const head = await fs.readFile(tmpPath, "utf8").catch(() => "");
    if (head.startsWith("version https://git-lfs.github.com/spec/v1")) {
      const lfsDl = await exec("sh", ["-c", FETCH_SCRIPT, "sh", lfsUrl, "1", tmpPath, token || ""], { timeout: 50_000 }).catch(() => null);
      if (lfsDl?.code === 0) {
        ct = (lfsDl.stdout || "").trim().split("\n").pop() || ct;
      }
    }
  }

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
  const dir = `${appHome()}/cache/rich-media`;
  const relDir = "cache/rich-media";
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
