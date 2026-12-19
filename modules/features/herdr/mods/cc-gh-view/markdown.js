// GitHub Flavored Markdown (GFM) block + inline parser and GPUI Primer renderer.
// Optimized for QuickJS render budgets: caches inline parses, merges plain text runs
// into compact wrap phrases, inherits typography on row containers, and paginates huge
// code blocks while keeping Copy 100% full-content.

import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { getCachedHighlight } from "./highlight.js";

const ICON = {
  prOpen: "mods/cc-gh-view/icons/git-pull-request.svg",
  prMerged: "mods/cc-gh-view/icons/git-merge.svg",
  prClosed: "mods/cc-gh-view/icons/git-pull-request-closed.svg",
  prDraft: "mods/cc-gh-view/icons/git-pull-request-draft.svg",
  issueOpen: "mods/cc-gh-view/icons/issue-opened.svg",
  issueClosed: "mods/cc-gh-view/icons/issue-closed.svg",
  copy: "mods/cc-gh-view/icons/copy.svg",
  check: "mods/cc-gh-view/icons/check.svg",
};

const inlineClusterCache = globalThis[Symbol.for("herdr.ghInlineCache.v2")] ??= new Map();

export function unescapeHtml(s) {
  return String(s || "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ");
}

function stripTags(html) {
  return unescapeHtml(String(html || "").replace(/<[^>]+>/g, ""));
}

// Extracts GitHub's server-rendered links from body_html (issue/PR links, commit SHAs, etc.)
export function extractHtmlLinkMap(bodyHtml) {
  const map = new Map();
  if (!bodyHtml) return map;
  const html = String(bodyHtml);
  for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const attrs = m[1] || "";
    const hrefM = attrs.match(/\bhref="([^"]+)"/i);
    if (!hrefM) continue;
    const href = unescapeHtml(hrefM[1]);
    const label = stripTags(m[2]).replace(/\s+/g, " ").trim();
    const hoverM = attrs.match(/\bdata-hovercard-type="([^"]+)"/i);
    const clsM = attrs.match(/\bclass="([^"]+)"/i);
    const cls = clsM ? clsM[1] : "";
    const isCommit = /\bcommit-link\b/.test(cls);
    const isIssueLink = /\bissue-link\b/.test(cls);
    const hovercardType = hoverM ? hoverM[1] : (isCommit ? "commit" : "");
    if (label && (isIssueLink || isCommit || hovercardType)) {
      map.set(href, { label, hovercardType, isCommit, isIssueLink });
    }
  }
  return map;
}

// ---------------------------------------------------------------------------
// Block-level GFM parser
// ---------------------------------------------------------------------------

const isTableLine = (line) => /^\s*\|.*\|\s*$/.test(line) || (line.includes("|") && !/^\s*$/.test(line));
const isTableSep = (line) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);

function splitTableRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  const cells = [];
  let cur = "", inCode = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\" && s[i + 1] === "|") { cur += "|"; i++; continue; }
    if (ch === "`") { inCode = !inCode; cur += ch; continue; }
    if (ch === "|" && !inCode) { cells.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableAligns(sepLine) {
  return splitTableRow(sepLine).map((c) => {
    const left = c.startsWith(":");
    const right = c.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    return "left";
  });
}

function isHrLine(line) {
  const s = line.trim();
  return /^(-{3,}|\*{3,}|_{3,})$/.test(s) || /^([*-_])(\s+\1){2,}$/.test(s);
}

function matchListItem(line) {
  const m = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
  if (!m) return null;
  const indent = m[1].replace(/\t/g, "  ").length;
  const rawMarker = m[2];
  const ordered = /^\d/.test(rawMarker);
  let rest = m[3];
  let checked = null;
  const taskM = rest.match(/^\[([ xX])\]\s+(.*)$/);
  if (taskM) {
    checked = taskM[1].toLowerCase() === "x";
    rest = taskM[2];
  }
  return { indent, ordered, marker: ordered ? rawMarker : "•", checked, text: rest };
}

function matchFence(line) {
  const m = line.match(/^\s*(`{3,}|~{3,})\s*(.*)$/);
  if (!m) return null;
  return { char: m[1][0], len: m[1].length, info: (m[2] || "").trim() };
}

function isClosingFence(line, fence) {
  const m = line.match(/^\s*(`{3,}|~{3,})\s*$/);
  return Boolean(m && m[1][0] === fence.char && m[1].length >= fence.len);
}

export function parseMarkdownBlocks(markdown, hooks = null) {
  const lines = String(markdown || "").replace(/\r\n/g, "\n").split("\n");
  const blocks = [];
  let i = 0;

  const isBlockBoundary = (idx) => {
    if (idx >= lines.length) return true;
    const l = lines[idx];
    if (!l.trim()) return true;
    if (matchFence(l)) return true;
    if (/^\s*#{1,6}\s+/.test(l)) return true;
    if (isHrLine(l)) return true;
    if (/^\s*>\s?/.test(l)) return true;
    if (matchListItem(l)) return true;
    if (/^\s*<details\b/i.test(l)) return true;
    if (/^\s*<\/details>/i.test(l)) return true;
    if (idx + 1 < lines.length && isTableLine(l) && isTableSep(lines[idx + 1])) return true;
    if (hooks?.isMediaLine?.(l)) return true;
    return false;
  };

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) { i++; continue; }

    if (trimmed.startsWith("<!--")) {
      let end = i;
      while (end < lines.length && !lines[end].includes("-->")) end++;
      i = end + 1;
      continue;
    }

    // 1. Collapsible <details> ... <summary>...</summary> ... </details>
    const detOpenM = trimmed.match(/^<details\b([^>]*)>([\s\S]*)$/i);
    if (detOpenM) {
      const openAttr = /\bopen\b/i.test(detOpenM[1] || "");
      let depth = 1;
      const collected = [];
      const remainder = detOpenM[2] || "";
      if (remainder) collected.push(remainder);

      depth += (remainder.match(/<details\b/gi) || []).length - (remainder.match(/<\/details>/gi) || []).length;

      let j = i + 1;
      let inF = null;
      while (j < lines.length && depth > 0) {
        const cur = lines[j];
        if (!inF) {
          const fm = matchFence(cur);
          if (fm) { inF = fm; collected.push(cur); j++; continue; }
          depth += (cur.match(/<details\b/gi) || []).length - (cur.match(/<\/details>/gi) || []).length;
          if (depth <= 0) {
            const beforeClose = cur.replace(/<\/details>[\s\S]*$/i, "");
            if (beforeClose.trim()) collected.push(beforeClose);
            j++;
            break;
          }
        } else if (isClosingFence(cur, inF)) {
          inF = null;
        }
        collected.push(cur);
        j++;
      }

      let inner = collected.join("\n").replace(/<\/details>\s*$/i, "").trim();
      let summary = "Details";
      const sumM = inner.match(/<summary\b[^>]*>([\s\S]*?)<\/summary>/i);
      if (sumM) {
        summary = sumM[1].replace(/\s+/g, " ").trim() || "Details";
        inner = inner.slice(0, sumM.index) + inner.slice(sumM.index + sumM[0].length);
      }
      const childBlocks = parseMarkdownBlocks(inner.trim(), hooks);
      blocks.push({ type: "details", open: openAttr, summary, blocks: childBlocks });
      i = j;
      continue;
    }

    // 2. Fenced code block
    const fence = matchFence(line);
    if (fence) {
      const codeLines = [];
      let j = i + 1;
      while (j < lines.length && !isClosingFence(lines[j], fence)) {
        codeLines.push(lines[j]);
        j++;
      }
      blocks.push({ type: "code", lang: fence.info.split(/\s+/)[0] || "", code: codeLines.join("\n") });
      i = j < lines.length ? j + 1 : j;
      continue;
    }

    // 3. Heading
    const headM = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (headM) {
      blocks.push({ type: "heading", level: headM[1].length, text: headM[2].trim() });
      i++;
      continue;
    }

    // 4. Horizontal rule
    if (isHrLine(line)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }

    // 5. GFM Table (or media comparison grid)
    if (i + 1 < lines.length && isTableLine(line) && isTableSep(lines[i + 1])) {
      let end = i + 2;
      while (end < lines.length && lines[end].trim() && isTableLine(lines[end]) && !matchFence(lines[end])) {
        end++;
      }
      const tableLines = lines.slice(i, end);
      const mediaGrid = hooks?.tryMediaTable?.(tableLines);
      if (mediaGrid) {
        blocks.push(mediaGrid);
      } else {
        const headers = splitTableRow(tableLines[0]);
        const aligns = parseTableAligns(tableLines[1]);
        const rows = tableLines.slice(2).map((l) => {
          const cells = splitTableRow(l);
          while (cells.length < headers.length) cells.push("");
          return cells.slice(0, headers.length);
        });
        blocks.push({ type: "table", headers, aligns, rows });
      }
      i = end;
      continue;
    }

    // 6. Media hook
    if (hooks?.tryMediaLine) {
      const res = hooks.tryMediaLine(line);
      if (res) {
        if (res.cleaned) blocks.push({ type: "paragraph", text: res.cleaned });
        if (res.mediaBlock) blocks.push(res.mediaBlock);
        i++;
        continue;
      }
    }

    // 7. Blockquote / GitHub Alert
    if (/^\s*>\s?/.test(line)) {
      const qLines = [];
      let j = i;
      while (j < lines.length && /^\s*>\s?/.test(lines[j])) {
        qLines.push(lines[j].replace(/^\s*>\s?/, ""));
        j++;
      }
      let alert = null;
      const alertM = (qLines[0] || "").trim().match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]$/i);
      if (alertM) {
        alert = alertM[1].toUpperCase();
        qLines.shift();
      }
      blocks.push({ type: "blockquote", alert, blocks: parseMarkdownBlocks(qLines.join("\n"), hooks) });
      i = j;
      continue;
    }

    // 8. Lists
    const firstLi = matchListItem(line);
    if (firstLi) {
      const baseIndent = firstLi.indent;
      const ordered = firstLi.ordered;
      const items = [];
      let j = i;
      while (j < lines.length) {
        const li = matchListItem(lines[j]);
        if (!li || li.indent !== baseIndent || li.ordered !== ordered) break;
        const itemTextLines = [li.text];
        const nestedLines = [];
        j++;
        while (j < lines.length) {
          const nxt = lines[j];
          if (!nxt.trim()) {
            let peek = j + 1;
            while (peek < lines.length && !lines[peek].trim()) peek++;
            if (peek < lines.length) {
              const pLi = matchListItem(lines[peek]);
              if (pLi && pLi.indent === baseIndent && pLi.ordered === ordered) {
                j = peek;
                break;
              }
              const lead = lines[peek].match(/^(\s*)/)[1].replace(/\t/g, "  ").length;
              if (lead > baseIndent) {
                nestedLines.push("");
                j++;
                continue;
              }
            }
            break;
          }
          const subLi = matchListItem(nxt);
          if (subLi && subLi.indent === baseIndent) break;
          if (subLi && subLi.indent > baseIndent) {
            nestedLines.push(nxt.slice(Math.min(nxt.length, baseIndent + 2)));
            j++;
            continue;
          }
          const lead = nxt.match(/^(\s*)/)[1].replace(/\t/g, "  ").length;
          if (lead >= baseIndent + 2) {
            if (nestedLines.length || matchFence(nxt) || /^\s*>\s?/.test(nxt)) {
              nestedLines.push(nxt.slice(Math.min(nxt.length, baseIndent + 2)));
            } else {
              itemTextLines.push(nxt.trim());
            }
            j++;
            continue;
          }
          if (isBlockBoundary(j)) break;
          itemTextLines.push(nxt.trim());
          j++;
        }
        items.push({
          marker: li.marker,
          checked: li.checked,
          text: itemTextLines.join(" "),
          children: nestedLines.length ? parseMarkdownBlocks(nestedLines.join("\n"), hooks) : [],
        });
      }
      blocks.push({ type: "list", ordered, items });
      i = j;
      continue;
    }

    // 9. Paragraph
    const pLines = [];
    while (i < lines.length && !isBlockBoundary(i)) {
      pLines.push(lines[i]);
      i++;
    }
    if (pLines.length) {
      blocks.push({ type: "paragraph", text: pLines.join("\n").trim() });
    } else {
      const fallback = lines[i]?.trim();
      if (fallback && !/^<\/details>$/i.test(fallback)) {
        blocks.push({ type: "paragraph", text: fallback });
      }
      i++;
    }
  }

  return blocks;
}

// ---------------------------------------------------------------------------
// Inline GFM tokenizer
// ---------------------------------------------------------------------------

function findMatchingParen(str, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < str.length; i++) {
    if (str[i] === "\\" && i + 1 < str.length) { i++; continue; }
    if (str[i] === "(") depth++;
    else if (str[i] === ")") {
      depth--;
      if (depth === 0) return i;
    } else if (/\s/.test(str[i]) && depth === 1) {
      return -1;
    }
  }
  return -1;
}

function findMatchingBracket(str, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < str.length; i++) {
    if (str[i] === "\\" && i + 1 < str.length) { i++; continue; }
    if (str[i] === "`") {
      const end = str.indexOf("`", i + 1);
      if (end !== -1) { i = end; continue; }
    }
    if (str[i] === "[") depth++;
    else if (str[i] === "]") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function trimBareUrl(raw) {
  let url = raw;
  let trailing = "";
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (/[.,;:!?]/.test(last)) {
      trailing = last + trailing;
      url = url.slice(0, -1);
    } else if (last === ")" && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length) {
      trailing = last + trailing;
      url = url.slice(0, -1);
    } else if (last === "]" && (url.match(/\[/g) || []).length < (url.match(/\]/g) || []).length) {
      trailing = last + trailing;
      url = url.slice(0, -1);
    } else {
      break;
    }
  }
  return { url, trailing };
}

function resolveSmartLink(url, explicitLabel, ctx) {
  const htmlMeta = ctx?.htmlLinks?.get(url);

  if (!explicitLabel && ctx?.repoName && ctx?.number) {
    const escapedRepo = ctx.repoName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const selfRe = new RegExp(`^https?:\\/\\/github\\.com\\/${escapedRepo}\\/(pull|issues)\\/${ctx.number}(?:#([^\\s]+))?$`, "i");
    const m = url.match(selfRe);
    if (m) {
      const isPull = m[1].toLowerCase() === "pull";
      const hash = m[2] || "";
      const suffix = hash.startsWith("discussion_r") || hash.startsWith("issuecomment-") || hash.startsWith("pullrequestreview-")
        ? " (comment)"
        : "";
      const titlePart = ctx.title ? `${ctx.title} ` : "";
      const iconKind = isPull
        ? (ctx.isDraft ? "prDraft" : ctx.state === "MERGED" ? "prMerged" : ctx.state === "CLOSED" ? "prClosed" : "prOpen")
        : (ctx.state === "CLOSED" ? "issueClosed" : "issueOpen");
      return { label: `${titlePart}#${ctx.number}${suffix}`, url, iconKind, isCommit: false };
    }
  }

  if (!explicitLabel && htmlMeta) {
    const iconKind = htmlMeta.hovercardType === "pull_request"
      ? "prOpen"
      : htmlMeta.hovercardType === "issue"
        ? "issueOpen"
        : null;
    return { label: htmlMeta.label, url, iconKind, isCommit: Boolean(htmlMeta.isCommit) };
  }

  if (!explicitLabel) {
    const ghRefM = url.match(/^https?:\/\/github\.com\/([^/]+\/[^/]+)\/(pull|issues)\/(\d+)(?:#([^\s]+))?$/i);
    if (ghRefM) {
      const sameRepo = ctx?.repoName && ghRefM[1].toLowerCase() === ctx.repoName.toLowerCase();
      const isPull = ghRefM[2].toLowerCase() === "pull";
      const hash = ghRefM[4] || "";
      const suffix = hash.startsWith("discussion_r") || hash.startsWith("issuecomment-") ? " (comment)" : "";
      return {
        label: `${sameRepo ? "" : ghRefM[1]}#${ghRefM[3]}${suffix}`,
        url,
        iconKind: isPull ? "prOpen" : "issueOpen",
        isCommit: false,
      };
    }
    const ghCommitM = url.match(/^https?:\/\/github\.com\/([^/]+\/[^/]+)\/commit\/([0-9a-f]{7,40})$/i);
    if (ghCommitM) {
      return { label: ghCommitM[2].slice(0, 7), url, iconKind: null, isCommit: true };
    }
  }

  return { label: explicitLabel || url, url, iconKind: null, isCommit: false };
}

export function parseInline(text, ctx = {}, style = { bold: false, italic: false, strike: false }) {
  const s = String(text || "");
  const tokens = [];
  let buf = "";

  const flushText = () => {
    if (!buf) return;
    tokens.push({ kind: "text", text: unescapeHtml(buf), ...style });
    buf = "";
  };

  let i = 0;
  while (i < s.length) {
    const ch = s[i];

    if (ch === "\n") {
      if (buf.endsWith("  ")) {
        buf = buf.slice(0, -2);
        flushText();
        tokens.push({ kind: "br" });
      } else {
        buf += " ";
      }
      i++;
      continue;
    }

    if (ch === "\\" && i + 1 < s.length && /[\\`*_{}[\]()#+\-.!~|<>]/.test(s[i + 1])) {
      buf += s[i + 1];
      i += 2;
      continue;
    }

    if (ch === "`") {
      let ticks = 1;
      while (s[i + ticks] === "`") ticks++;
      const delim = "`".repeat(ticks);
      const end = s.indexOf(delim, i + ticks);
      if (end !== -1) {
        flushText();
        let codeText = s.slice(i + ticks, end);
        if (ticks > 1 && codeText.startsWith(" ") && codeText.endsWith(" ") && codeText.trim()) {
          codeText = codeText.slice(1, -1);
        }
        tokens.push({ kind: "code", text: codeText, ...style });
        i = end + ticks;
        continue;
      }
    }

    if (ch === "<") {
      const rest = s.slice(i);
      const brM = rest.match(/^<br\s*\/?>/i);
      if (brM) { flushText(); tokens.push({ kind: "br" }); i += brM[0].length; continue; }
      const codeTagM = rest.match(/^<code\b[^>]*>([\s\S]*?)<\/code>/i);
      if (codeTagM) { flushText(); tokens.push({ kind: "code", text: unescapeHtml(codeTagM[1]), ...style }); i += codeTagM[0].length; continue; }
      const kbdM = rest.match(/^<kbd\b[^>]*>([\s\S]*?)<\/kbd>/i);
      if (kbdM) { flushText(); tokens.push({ kind: "kbd", text: unescapeHtml(kbdM[1]), ...style }); i += kbdM[0].length; continue; }
      const strongM = rest.match(/^<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/i);
      if (strongM) { flushText(); tokens.push(...parseInline(strongM[2], ctx, { ...style, bold: true })); i += strongM[0].length; continue; }
      const emM = rest.match(/^<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/i);
      if (emM) { flushText(); tokens.push(...parseInline(emM[2], ctx, { ...style, italic: true })); i += emM[0].length; continue; }
      const delM = rest.match(/^<(del|s)\b[^>]*>([\s\S]*?)<\/\1>/i);
      if (delM) { flushText(); tokens.push(...parseInline(delM[2], ctx, { ...style, strike: true })); i += delM[0].length; continue; }
      const aM = rest.match(/^<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
      if (aM) {
        flushText();
        const url = unescapeHtml(aM[1]);
        const label = stripTags(aM[2]).trim() || url;
        tokens.push({ kind: "link", ...resolveSmartLink(url, label, ctx), ...style });
        i += aM[0].length;
        continue;
      }
      const autoM = rest.match(/^<(https?:\/\/[^>\s]+)>/i);
      if (autoM) { flushText(); tokens.push({ kind: "link", ...resolveSmartLink(autoM[1], null, ctx), ...style }); i += autoM[0].length; continue; }
      const spanM = rest.match(/^<(sub|sup|span|ins)\b[^>]*>([\s\S]*?)<\/\1>/i);
      if (spanM) { flushText(); tokens.push(...parseInline(spanM[2], ctx, style)); i += spanM[0].length; continue; }
    }

    if (ch === "[") {
      const closeB = findMatchingBracket(s, i);
      if (closeB !== -1 && s[closeB + 1] === "(") {
        const closeP = findMatchingParen(s, closeB + 1);
        if (closeP !== -1) {
          const rawLabel = s.slice(i + 1, closeB);
          const rawUrl = s.slice(closeB + 2, closeP).trim().replace(/^<|>$/g, "");
          if (/^(https?:|mailto:|#)/i.test(rawUrl)) {
            flushText();
            const cleanLabel = rawLabel.replace(/`/g, "").replace(/\*\*([^*]+)\*\*/g, "$1").trim() || rawUrl;
            tokens.push({ kind: "link", ...resolveSmartLink(rawUrl, cleanLabel, ctx), ...style });
            i = closeP + 1;
            continue;
          }
        }
      }
    }

    if (s.startsWith("***", i)) {
      const end = s.indexOf("***", i + 3);
      if (end !== -1 && end > i + 3) {
        flushText();
        tokens.push(...parseInline(s.slice(i + 3, end), ctx, { ...style, bold: true, italic: true }));
        i = end + 3;
        continue;
      }
    }

    if (s.startsWith("**", i)) {
      const end = s.indexOf("**", i + 2);
      if (end !== -1 && end > i + 2) {
        flushText();
        tokens.push(...parseInline(s.slice(i + 2, end), ctx, { ...style, bold: true }));
        i = end + 2;
        continue;
      }
    }

    if (s.startsWith("__", i) && (i === 0 || !/[a-zA-Z0-9]/.test(s[i - 1]))) {
      const end = s.indexOf("__", i + 2);
      if (end !== -1 && end > i + 2 && (end + 2 >= s.length || !/[a-zA-Z0-9]/.test(s[end + 2]))) {
        flushText();
        tokens.push(...parseInline(s.slice(i + 2, end), ctx, { ...style, bold: true }));
        i = end + 2;
        continue;
      }
    }

    if (s.startsWith("~~", i)) {
      const end = s.indexOf("~~", i + 2);
      if (end !== -1 && end > i + 2) {
        flushText();
        tokens.push(...parseInline(s.slice(i + 2, end), ctx, { ...style, strike: true }));
        i = end + 2;
        continue;
      }
    }

    if (ch === "*" && s[i + 1] && s[i + 1] !== "*" && !/\s/.test(s[i + 1])) {
      let end = -1;
      for (let k = i + 1; k < s.length; k++) {
        if (s[k] === "`") {
          const ce = s.indexOf("`", k + 1);
          if (ce !== -1) { k = ce; continue; }
        }
        if (s[k] === "*" && s[k - 1] !== "*" && s[k + 1] !== "*" && !/\s/.test(s[k - 1])) {
          end = k;
          break;
        }
      }
      if (end !== -1) {
        flushText();
        tokens.push(...parseInline(s.slice(i + 1, end), ctx, { ...style, italic: true }));
        i = end + 1;
        continue;
      }
    }

    if (ch === "_" && s[i + 1] && s[i + 1] !== "_" && !/\s/.test(s[i + 1]) && (i === 0 || !/[a-zA-Z0-9]/.test(s[i - 1]))) {
      let end = -1;
      for (let k = i + 1; k < s.length; k++) {
        if (s[k] === "_" && s[k - 1] !== "_" && s[k + 1] !== "_" && !/\s/.test(s[k - 1]) && (k + 1 >= s.length || !/[a-zA-Z0-9]/.test(s[k + 1]))) {
          end = k;
          break;
        }
      }
      if (end !== -1) {
        flushText();
        tokens.push(...parseInline(s.slice(i + 1, end), ctx, { ...style, italic: true }));
        i = end + 1;
        continue;
      }
    }

    if ((s.startsWith("https://", i) || s.startsWith("http://", i)) && (i === 0 || /[\s([{"']/.test(s[i - 1]))) {
      const urlM = s.slice(i).match(/^https?:\/\/[^\s<>]+/i);
      if (urlM) {
        const { url, trailing } = trimBareUrl(urlM[0]);
        flushText();
        tokens.push({ kind: "link", ...resolveSmartLink(url, null, ctx), ...style });
        if (trailing) buf += trailing;
        i += urlM[0].length;
        continue;
      }
    }

    if (ch === "@" && (i === 0 || !/[a-zA-Z0-9_./-]/.test(s[i - 1]))) {
      const mM = s.slice(i).match(/^@([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?)/);
      if (mM) {
        flushText();
        tokens.push({ kind: "mention", text: mM[0], url: `https://github.com/${mM[1]}`, ...style });
        i += mM[0].length;
        continue;
      }
    }

    buf += ch;
    i++;
  }

  flushText();
  return tokens;
}

// ---------------------------------------------------------------------------
// Pre-grouped phrase clustering (keeps GPUI element count 5x-10x lower while
// preserving natural word wrapping and gluing punctuation to inline code pills!)
// ---------------------------------------------------------------------------

function chunkWords(words, maxChars) {
  const out = [];
  let cur = "";
  for (const w of words) {
    if (!cur) {
      cur = w;
    } else if (cur.length + 1 + w.length <= maxChars) {
      cur += " " + w;
    } else {
      out.push(cur);
      cur = w;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function buildLineClusters(lineTokens, phraseMax = 22) {
  // Fast path: single plain text token -> 1 single native-wrapping div!
  if (lineTokens.length === 1 && lineTokens[0].kind === "text") {
    return { singlePlain: lineTokens[0], clusters: null };
  }

  const parts = [];
  for (const tok of lineTokens) {
    if (tok.kind === "text") {
      const leadingSpace = /^\s/.test(tok.text);
      const trailingSpace = /\s$/.test(tok.text);
      const words = tok.text.trim().split(/\s+/).filter(Boolean);
      if (!words.length) {
        if (parts.length > 0) parts[parts.length - 1].spaceAfter = true;
        continue;
      }
      if (leadingSpace && parts.length > 0) parts[parts.length - 1].spaceAfter = true;

      // Keep the first word separate if glued to a previous non-text token,
      // and the last word separate if glued to a following non-text token.
      let startIdx = 0;
      let endIdx = words.length;
      if (!leadingSpace && parts.length > 0 && !parts[parts.length - 1].spaceAfter) {
        parts.push({
          atom: { kind: "text", text: words[0], bold: tok.bold, italic: tok.italic, strike: tok.strike },
          spaceBefore: false,
          spaceAfter: words.length > 1 || trailingSpace,
        });
        startIdx = 1;
      }
      let tailWord = null;
      if (!trailingSpace && endIdx > startIdx) {
        tailWord = words[endIdx - 1];
        endIdx--;
      }
      if (endIdx > startIdx) {
        const chunks = chunkWords(words.slice(startIdx, endIdx), phraseMax);
        chunks.forEach((ch, ci) => {
          parts.push({
            atom: { kind: "text", text: ch, bold: tok.bold, italic: tok.italic, strike: tok.strike },
            spaceBefore: ci === 0 ? leadingSpace : true,
            spaceAfter: ci < chunks.length - 1 || Boolean(tailWord) || trailingSpace,
          });
        });
      }
      if (tailWord !== null) {
        parts.push({
          atom: { kind: "text", text: tailWord, bold: tok.bold, italic: tok.italic, strike: tok.strike },
          spaceBefore: endIdx > startIdx || startIdx > 0 || leadingSpace,
          spaceAfter: false,
        });
      }
    } else if (tok.kind === "link") {
      const words = tok.label.split(/\s+/).filter(Boolean);
      const chunks = chunkWords(words, Math.max(16, phraseMax));
      chunks.forEach((ch, ci) => {
        parts.push({
          atom: {
            kind: "linkWord",
            text: ch,
            url: tok.url,
            iconKind: ci === 0 ? tok.iconKind : null,
            isCommit: tok.isCommit,
            bold: tok.bold,
            italic: tok.italic,
          },
          spaceBefore: ci > 0,
          spaceAfter: ci < chunks.length - 1,
        });
      });
    } else {
      parts.push({ atom: tok, spaceBefore: false, spaceAfter: false });
    }
  }

  const clusters = [];
  let cur = null;
  for (const part of parts) {
    if (!cur || part.spaceBefore || cur.spaceAfter) {
      cur = { atoms: [part.atom], spaceAfter: part.spaceAfter };
      clusters.push(cur);
    } else {
      cur.atoms.push(part.atom);
      cur.spaceAfter = part.spaceAfter;
    }
  }
  return { singlePlain: null, clusters };
}

function getCachedInlineLines(rawText, ctx, phraseMax) {
  const key = `${ctx?.repoName || ""}:${ctx?.number || ""}:${ctx?.state || ""}:${phraseMax}:${rawText}`;
  let cached = inlineClusterCache.get(key);
  if (cached) return cached;

  const tokens = parseInline(rawText, ctx);
  const rawLines = [[]];
  for (const tok of tokens) {
    if (tok.kind === "br") rawLines.push([]);
    else rawLines[rawLines.length - 1].push(tok);
  }
  cached = rawLines.map((ln) => buildLineClusters(ln, phraseMax));
  if (inlineClusterCache.size > 4000) inlineClusterCache.clear();
  inlineClusterCache.set(key, cached);
  return cached;
}

function iconColorFor(iconKind, gh) {
  if (iconKind === "prOpen" || iconKind === "issueOpen") return gh.openIcon;
  if (iconKind === "prMerged") return gh.mergedIcon;
  if (iconKind === "prClosed" || iconKind === "issueClosed") return gh.closedIcon;
  return gh.draftIcon;
}

function renderInlineAtom(atom, opts) {
  const { gh, mono, fontSize, forceBold, openUrl, idBase, idx } = opts;

  if (atom.kind === "code") {
    const codeSize = Math.max(11, fontSize - 1.5);
    let el = div().px(5).py(1).rounded(5).bg(gh.codeBg)
      .font_family(mono).text_size(codeSize).line_height(1.25)
      .text_color(atom.bold || forceBold ? gh.fgStrong : gh.fg);
    if (atom.bold || forceBold) el = el.font_semibold();
    if (atom.italic) el = el.italic();
    if (atom.strike) el = el.line_through();
    if (atom.text.length <= 32) el = el.whitespace_nowrap();
    return el.child(atom.text);
  }

  if (atom.kind === "kbd") {
    return div().px(5).py(1).rounded(5).bg(gh.surface).border_1().border_color(gh.border)
      .font_family(mono).text_size(Math.max(10.5, fontSize - 2)).line_height(1.2)
      .text_color(gh.fgStrong).whitespace_nowrap().child(atom.text);
  }

  if (atom.kind === "mention") {
    return div().id(`${idBase}-m${idx}`).font_semibold().text_color(gh.fgStrong)
      .cursor_pointer().hover((s) => s.underline()).whitespace_nowrap()
      .on_click(() => openUrl?.(atom.url))
      .child(atom.text);
  }

  if (atom.kind === "linkWord") {
    let textEl = div().text_color(gh.link).underline();
    if (atom.isCommit) textEl = textEl.font_family(mono).text_size(Math.max(11, fontSize - 1.5));
    if (atom.bold || forceBold) textEl = textEl.font_semibold();
    if (atom.italic) textEl = textEl.italic();
    if (atom.text.length <= 32) textEl = textEl.whitespace_nowrap();
    textEl = textEl.child(atom.text);

    if (atom.iconKind && ICON[atom.iconKind]) {
      return h_flex().id(`${idBase}-l${idx}`).gap(4).items_center().cursor_pointer()
        .on_click(() => openUrl?.(atom.url))
        .child(svg(ICON[atom.iconKind]).size(Math.round(fontSize)).flex_none().text_color(iconColorFor(atom.iconKind, gh)))
        .child(textEl);
    }
    return div().id(`${idBase}-l${idx}`).cursor_pointer().on_click(() => openUrl?.(atom.url)).child(textEl);
  }

  // Plain or styled text chunk (inherits fontSize, lineH, baseColor from row container!)
  let el = div();
  if (atom.bold && !forceBold) el = el.font_bold().text_color(gh.fgStrong);
  if (atom.italic) el = el.italic();
  if (atom.strike) el = el.line_through();
  if (atom.text.length <= 34) el = el.whitespace_nowrap();
  return el.child(atom.text);
}

export function prewarmBlocks(blocks, ctx, phraseMax = 24) {
  if (!blocks) return;
  for (const b of blocks) {
    if (b.type === "paragraph" || b.type === "heading") {
      getCachedInlineLines(b.text, ctx, phraseMax);
    } else if (b.type === "list") {
      for (const it of b.items) {
        getCachedInlineLines(it.text, ctx, phraseMax);
        if (it.children?.length) prewarmBlocks(it.children, ctx, phraseMax);
      }
    } else if (b.type === "table") {
      for (const h of b.headers) getCachedInlineLines(h, ctx, 18);
      for (const r of b.rows) for (const c of r) getCachedInlineLines(c, ctx, 18);
    } else if (b.type === "blockquote") {
      prewarmBlocks(b.blocks, ctx, phraseMax);
    } else if (b.type === "details") {
      getCachedInlineLines(b.summary, ctx, phraseMax);
      if (b.open) prewarmBlocks(b.blocks, ctx, phraseMax);
    }
  }
}

export function renderInlineText(rawText, opts) {
  const {
    gh,
    mono = "JetBrains Mono",
    fontSize = 14,
    lineH = 1.5,
    baseColor = gh.fg,
    forceBold = false,
    ctx = {},
    openUrl,
    idBase = "in",
    align = "left",
    phraseMax = 24,
  } = opts;

  if (!rawText) return div();
  const lines = getCachedInlineLines(rawText, ctx, phraseMax);
  const wordGap = Math.max(3, Math.round(fontSize * 0.28));
  let atomSeq = 0;

  const renderLine = (ln, li) => {
    // Fast path: 1 single GPUI element with native Rust text wrapping!
    if (ln.singlePlain) {
      const p = ln.singlePlain;
      let el = div().w_full().text_size(fontSize).line_height(lineH)
        .text_color(p.bold || forceBold ? gh.fgStrong : baseColor);
      if (p.bold || forceBold) el = el.font_bold();
      if (p.italic) el = el.italic();
      if (p.strike) el = el.line_through();
      if (align === "center") el = el.text_center();
      else if (align === "right") el = el.text_right();
      return el.child(p.text);
    }

    const clusters = ln.clusters;
    if (!clusters || !clusters.length) return div().h(Math.round(fontSize * 0.8));

    let row = h_flex().w_full().flex_wrap().items_center().gap_x(wordGap).gap_y(3)
      .text_size(fontSize).line_height(lineH).text_color(forceBold ? gh.fgStrong : baseColor);
    if (forceBold) row = row.font_bold();
    if (align === "center") row = row.justify_center();
    else if (align === "right") row = row.justify_end();

    for (let ci = 0; ci < clusters.length; ci++) {
      const cl = clusters[ci];
      if (cl.atoms.length === 1) {
        row = row.child(renderInlineAtom(cl.atoms[0], {
          gh, mono, fontSize, forceBold, openUrl, idBase, idx: atomSeq++,
        }));
      } else {
        let group = h_flex().items_center();
        for (const atom of cl.atoms) {
          group = group.child(renderInlineAtom(atom, {
            gh, mono, fontSize, forceBold, openUrl, idBase, idx: atomSeq++,
          }));
        }
        row = row.child(group);
      }
    }
    return row;
  };

  if (lines.length === 1) return renderLine(lines[0], 0);
  return v_flex().w_full().gap(4).children(lines.map((ln, li) => renderLine(ln, li)));
}

// ---------------------------------------------------------------------------
// Block Renderer
// ---------------------------------------------------------------------------

function estimateColumnWeights(headers, rows) {
  const cols = headers.length;
  const maxLens = headers.map((h) => Math.max(4, String(h || "").length));
  for (const row of rows) {
    for (let c = 0; c < cols; c++) {
      const plain = String(row[c] || "").replace(/[`*_~[\]()]/g, "");
      maxLens[c] = Math.max(maxLens[c], Math.min(plain.length, 240));
    }
  }
  const weights = maxLens.map((len) => Math.max(10, Math.round(Math.pow(len, 0.72) * 10)));
  const total = weights.reduce((a, b) => a + b, 0) || 1;
  return weights.map((w) => w / total);
}

const ALERT_META = {
  NOTE: { label: "Note", colorKey: "alertNote" },
  TIP: { label: "Tip", colorKey: "alertTip" },
  IMPORTANT: { label: "Important", colorKey: "alertImportant" },
  WARNING: { label: "Warning", colorKey: "alertWarning" },
  CAUTION: { label: "Caution", colorKey: "alertCaution" },
};

const CODE_LINE_CAP = 120;

export function renderMarkdownBlocks(blocks, opts) {
  const {
    gh,
    mono = "JetBrains Mono",
    contentW = 860,
    scopeId = "md",
    ctx = {},
    openUrl,
    renderMediaBlock,
    renderMediaGridBlock,
    openDetails,
    toggleDetails,
    expandedCode,
    toggleExpandCode,
    copiedKey,
    onCopyCode,
    requestHighlight,
  } = opts;

  if (!blocks || !blocks.length) return [];

  return blocks.map((b, idx) => {
    const id = `${scopeId}-b${idx}`;

    // 1. Heading
    if (b.type === "heading") {
      const sizes = { 1: 24, 2: 20, 3: 17, 4: 15, 5: 13.5, 6: 13 };
      const sz = sizes[b.level] ?? 15;
      const hasBorder = b.level <= 2;
      return div().id(id).flex_none().w_full().pt(idx === 0 ? 0 : b.level <= 2 ? 10 : 8)
        .when(hasBorder, (el) => el.pb(7).border_b(1).border_color(gh.borderMuted))
        .child(renderInlineText(b.text, {
          gh, mono, fontSize: sz, lineH: 1.3, baseColor: gh.fgStrong, forceBold: true, ctx, openUrl, idBase: id,
        }));
    }

    // 2. Paragraph
    if (b.type === "paragraph") {
      return div().id(id).flex_none().w_full().child(
        renderInlineText(b.text, {
          gh, mono, fontSize: 14, lineH: 1.55, baseColor: gh.fg, ctx, openUrl, idBase: id,
        })
      );
    }

    // 3. Horizontal Rule
    if (b.type === "hr") {
      return div().id(id).flex_none().w_full().py(6)
        .child(div().w_full().h(2).rounded(1).bg(gh.borderMuted));
    }

    // 4. Fenced Code Block (GitHub surface + bat 24-bit highlighting + Copy button)
    if (b.type === "code") {
      const hi = getCachedHighlight(b.code, b.lang, gh.batTheme);
      if (!hi && b.lang && requestHighlight) {
        requestHighlight(b.code, b.lang, gh.batTheme);
      }
      const isCopied = copiedKey === id;
      const showAll = Boolean(expandedCode?.has(id));
      const limit = showAll ? 400 : CODE_LINE_CAP;
      const plainLines = b.code.split("\n");
      const totalLines = hi ? hi.totalLines : plainLines.length;
      const visibleCount = Math.min(hi ? hi.lines.length : plainLines.length, limit);

      const renderedLines = [];
      if (hi) {
        for (let li = 0; li < visibleCount; li++) {
          const spans = hi.lines[li];
          if (!spans.length) {
            renderedLines.push(div().min_h(19).child(" "));
          } else if (spans.length === 1 && !spans[0].bold && !spans[0].italic) {
            renderedLines.push(div().min_h(19).whitespace_nowrap().text_color(spans[0].color || gh.fg).child(spans[0].text));
          } else {
            renderedLines.push(h_flex().min_h(19).items_center().children(
              spans.map((sp) => {
                let sEl = div().whitespace_nowrap().text_color(sp.color || gh.fg);
                if (sp.bold) sEl = sEl.font_bold();
                if (sp.italic) sEl = sEl.italic();
                return sEl.child(sp.text);
              })
            ));
          }
        }
      } else {
        for (let li = 0; li < visibleCount; li++) {
          renderedLines.push(div().min_h(19).whitespace_nowrap().child(plainLines[li] || " "));
        }
      }

      return div().id(id).flex_none().w_full().relative().rounded(6)
        .bg(gh.codeBlockBg).border_1().border_color(gh.borderSubtle).overflow_hidden()
        .child(
          div().id(`${id}-scroll`).w_full().overflow_x_scroll().px(16).py(14).pr(48)
            .font_family(mono).text_size(12.5).line_height(1.45).text_color(gh.fg)
            .child(v_flex().min_w_full().children(renderedLines)
              .when(totalLines > visibleCount, (el) => el.child(
                h_flex().pt(8).gap(8).items_center()
                  .child(div().text_size(11.5).text_color(gh.fgMuted).child(`Showing ${visibleCount} of ${totalLines} lines`))
                  .when(!showAll && totalLines <= 400, (btn) => btn.child(
                    div().id(`${id}-more`).px(8).py(2).rounded(5).bg(gh.raised).border_1().border_color(gh.border)
                      .text_size(11.5).text_color(gh.link).cursor_pointer().hover((s) => s.bg(gh.hover))
                      .on_click((_e, cx) => toggleExpandCode?.(id, cx))
                      .child("Show more")
                  ))
                  .child(div().text_size(11.5).text_color(gh.fgSubtle).child("(Copy button copies full snippet)"))
              )))
        )
        .child(
          div().id(`${id}-copy`).absolute().top(8).right(8)
            .size(30).flex().items_center().justify_center().rounded(6)
            .bg(gh.raised).border_1().border_color(isCopied ? gh.openIcon : gh.border)
            .cursor_pointer().hover((s) => s.bg(gh.hover))
            .tooltip(isCopied ? "Copied!" : "Copy")
            .on_click((_e, cx) => onCopyCode?.(id, b.code, cx))
            .child(svg(isCopied ? ICON.check : ICON.copy).size(15).text_color(isCopied ? gh.openIcon : gh.fgMuted))
        );
    }

    // 5. Collapsible <details><summary>
    if (b.type === "details") {
      const detKey = `${scopeId}-det-${idx}`;
      const isOpen = openDetails?.has(detKey) ? openDetails.get(detKey) : Boolean(b.open);
      return v_flex().id(id).flex_none().w_full().gap(8)
        .child(
          h_flex().id(`${id}-sum`).flex_none().w_full().py(3).gap(7).items_center().cursor_pointer()
            .on_click((_e, cx) => toggleDetails?.(detKey, b.open, cx, b.blocks))
            .child(div().flex_none().w(12).text_size(11).text_color(gh.fgMuted).child(isOpen ? "▾" : "▸"))
            .child(div().flex_1().min_w(0).child(
              renderInlineText(b.summary, {
                gh, mono, fontSize: 14, lineH: 1.45, baseColor: gh.fg, ctx, openUrl, idBase: `${id}-sm`,
              })
            ))
        )
        .when(isOpen && b.blocks.length > 0, (el) => el.child(
          v_flex().flex_none().w_full().pl(16).gap(10).border_l(2).border_color(gh.borderMuted)
            .children(renderMarkdownBlocks(b.blocks, { ...opts, contentW: Math.max(200, contentW - 20), scopeId: `${id}-in` }))
        ));
    }

    // 6. GFM Table (bordered grid, zebra rows, proportional columns)
    if (b.type === "table") {
      const colWeights = estimateColumnWeights(b.headers, b.rows);
      const innerW = Math.max(320, contentW - 2);
      const colWidths = colWeights.map((w) => Math.max(68, Math.floor(innerW * w)));
      const sumW = colWidths.reduce((a, c) => a + c, 0);
      if (sumW > innerW && colWidths.length > 0) {
        const scale = innerW / sumW;
        for (let c = 0; c < colWidths.length; c++) colWidths[c] = Math.max(54, Math.floor(colWidths[c] * scale));
      }

      const renderRow = (cells, rowIdx, isHeader) =>
        h_flex().w_full().items_stretch()
          .bg(isHeader ? gh.canvas : (rowIdx % 2 === 1 ? gh.surface : gh.canvas))
          .when(!isHeader, (el) => el.border_t(1).border_color(gh.border))
          .children(cells.map((cellText, ci) =>
            div().w(colWidths[ci]).min_w(54).px(12).py(isHeader ? 8 : 9)
              .when(ci > 0, (el) => el.border_l(1).border_color(gh.border))
              .child(renderInlineText(cellText, {
                gh,
                mono,
                fontSize: 13.5,
                lineH: 1.5,
                baseColor: isHeader ? gh.fgStrong : gh.fg,
                forceBold: isHeader,
                ctx,
                openUrl,
                idBase: `${id}-t${isHeader ? "h" : rowIdx}-${ci}`,
                align: b.aligns?.[ci] || "left",
                phraseMax: 18,
              }))
          ));

      return v_flex().id(id).flex_none().w_full().rounded(6).border_1().border_color(gh.border).overflow_hidden().bg(gh.canvas)
        .child(renderRow(b.headers, 0, true))
        .children(b.rows.map((row, ri) => renderRow(row, ri, false)));
    }

    // 7. Lists
    if (b.type === "list") {
      return v_flex().id(id).flex_none().w_full().pl(6).gap(6)
        .children(b.items.map((item, li) => {
          const itemId = `${id}-li-${li}`;
          const isTask = item.checked !== null && item.checked !== undefined;
          let markerEl;
          if (isTask) {
            markerEl = div().flex_none().mt(3).size(15).rounded(3).flex().items_center().justify_center()
              .border_1().border_color(item.checked ? gh.link : gh.border)
              .bg(item.checked ? gh.link : gh.canvas)
              .when(item.checked, (el) => el.child(svg(ICON.check).size(11).text_color("#ffffff")));
          } else if (b.ordered) {
            markerEl = div().flex_none().min_w(20).text_size(14).line_height(1.55).text_color(gh.fgMuted).child(item.marker);
          } else {
            markerEl = div().flex_none().w(14).text_size(15).line_height(1.45).text_color(gh.fg).child("•");
          }

          return v_flex().flex_none().w_full().gap(6)
            .child(
              h_flex().w_full().gap(6).items_start()
                .child(markerEl)
                .child(div().flex_1().min_w(0).child(
                  renderInlineText(item.text, {
                    gh, mono, fontSize: 14, lineH: 1.55, baseColor: gh.fg, ctx, openUrl, idBase: itemId,
                  })
                ))
            )
            .when(item.children?.length > 0, (el) => el.child(
              v_flex().flex_none().w_full().pl(20).gap(6)
                .children(renderMarkdownBlocks(item.children, { ...opts, contentW: Math.max(200, contentW - 24), scopeId: `${itemId}-s` }))
            ));
        }));
    }

    // 8. Blockquote / GitHub Alert
    if (b.type === "blockquote") {
      const alertInfo = b.alert ? ALERT_META[b.alert] : null;
      const barColor = alertInfo ? gh[alertInfo.colorKey] : gh.border;
      return v_flex().id(id).flex_none().w_full().pl(14).py(2).gap(6).border_l(3).border_color(barColor)
        .when(Boolean(alertInfo), (el) => el.child(
          div().text_size(13.5).font_semibold().text_color(barColor).child(alertInfo.label)
        ))
        .children(renderMarkdownBlocks(b.blocks, {
          ...opts,
          contentW: Math.max(200, contentW - 18),
          scopeId: `${id}-q`,
        }));
    }

    // 9. Standalone Media / Media Comparison Grid
    if (b.type === "media" && renderMediaBlock) return renderMediaBlock(b, idx, id);
    if (b.type === "media_grid" && renderMediaGridBlock) return renderMediaGridBlock(b, idx, id);

    return div();
  });
}
