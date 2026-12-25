// GitHub Flavored Markdown (GFM) block + inline parser and GPUI Primer renderer.
// Supports: headings (ATX & Setext), paragraphs, hard breaks (spaces / \ / <br>),
// inline & reference links/images, GitHub reference autolinks (#123, GH-123, owner/repo#123,
// commit SHAs, @user & @org/team), :emoji: shortcodes, single/double-tilde strike, <sup>/<sub>,
// <kbd>, bordered GFM tables with Copy, collapsible <details>, nested lists + interactive task
// checkboxes with source offsets, blockquotes + GitHub Alerts with Primer Octicons, footnotes,
// fenced & indented code blocks with bat 24-bit highlighting + language header + Wrap + Copy,
// Mermaid diagrams, and LaTeX math ($...$, $$...$$, ```math).

import { div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { getCachedHighlight } from "./highlight.js";
import { expandGithubEmojiAliases } from "./emoji.js";
import { formatLatexMath, getCachedMermaid } from "./diagrams.js";
import { below, drawNear } from "./near.js";

const ICON = {
  prOpen: "assets/octicons/git-pull-request.svg",
  prMerged: "assets/octicons/git-merge.svg",
  prClosed: "assets/octicons/git-pull-request-closed.svg",
  prDraft: "assets/octicons/git-pull-request-draft.svg",
  issueOpen: "assets/octicons/issue-opened.svg",
  issueClosed: "assets/octicons/issue-closed.svg",
  copy: "assets/octicons/copy.svg",
  check: "assets/octicons/check.svg",
  alertNote: "assets/octicons/info.svg",
  alertTip: "assets/octicons/light-bulb.svg",
  alertImportant: "assets/octicons/report.svg",
  alertWarning: "assets/octicons/alert.svg",
  alertCaution: "assets/octicons/stop.svg",
};

const inlineClusterCache = globalThis[Symbol.for("herdr.ghInlineCache.v4")] ??= new Map();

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
// Reference definitions & footnote pre-pass
// ---------------------------------------------------------------------------

function matchFence(line) {
  const m = line.match(/^\s*(`{3,}|~{3,})\s*(.*)$/);
  if (!m) return null;
  // Backtick fence info string cannot contain backticks (CommonMark) -> inline code, not fence.
  if (m[1][0] === "`" && m[2].includes("`")) return null;
  return { char: m[1][0], len: m[1].length, info: (m[2] || "").trim() };
}

function isClosingFence(line, fence) {
  const m = line.match(/^\s*(`{3,}|~{3,})\s*$/);
  return Boolean(m && m[1][0] === fence.char && m[1].length >= fence.len);
}

const REF_DEF_RE = /^[ ]{0,3}\[(?!\^)([^\]]{1,500})\]:[ \t]*<?([^\s>]+)>?(?:[ \t]+(?:"([^"]*)"|'([^']*)'|\(([^)]*)\)))?[ \t]*$/;
const FN_DEF_RE = /^[ ]{0,3}\[\^([^\s\]]+)\]:[ \t]*(.*)$/;

export function extractReferenceDefinitions(markdown) {
  const defs = new Map();
  const lines = String(markdown || "").replace(/\r\n/g, "\n").split("\n");
  let inF = null;
  for (const line of lines) {
    if (inF) {
      if (isClosingFence(line, inF)) inF = null;
      continue;
    }
    const fm = matchFence(line);
    if (fm) { inF = fm; continue; }
    const m = line.match(REF_DEF_RE);
    if (m) {
      const key = m[1].trim().replace(/\s+/g, " ").toLowerCase();
      if (key && !defs.has(key)) {
        defs.set(key, { url: unescapeHtml(m[2]), title: m[3] ?? m[4] ?? m[5] ?? "" });
      }
    }
  }
  return defs;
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

export function serializeTableMarkdown(headers, aligns, rows) {
  const esc = (s) => String(s || "").replace(/\|/g, "\\|").replace(/\n/g, " ");
  const hdr = `| ${headers.map(esc).join(" | ")} |`;
  const sep = `| ${headers.map((_, i) => {
    const a = aligns?.[i] || "left";
    return a === "center" ? ":---:" : a === "right" ? "---:" : "---";
  }).join(" | ")} |`;
  const body = rows.map((r) => `| ${r.map(esc).join(" | ")} |`);
  return [hdr, sep, ...body].join("\n");
}

function isHrLine(line) {
  const s = line.trim();
  return /^(-{3,}|\*{3,}|_{3,})$/.test(s) || /^([*-_])(\s+\1){2,}$/.test(s);
}

function isSetextUnderline(line) {
  const m = line.match(/^[ ]{0,3}(=+|-+)[ \t]*$/);
  return m ? (m[1][0] === "=" ? 1 : 2) : 0;
}

function isIndentedCodeLine(line) {
  return /^(?: {4}|\t)/.test(line) && line.trim().length > 0;
}

function stripIndent4(line) {
  if (line.startsWith("\t")) return line.slice(1);
  if (line.startsWith("    ")) return line.slice(4);
  return line.replace(/^[ \t]{1,4}/, "");
}

function matchListItem(line, lineOffset = null) {
  const m = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
  if (!m) return null;
  const indent = m[1].replace(/\t/g, "  ").length;
  const rawMarker = m[2];
  const ordered = /^\d/.test(rawMarker);
  let rest = m[3];
  let checked = null;
  let markerOffset = null;
  const taskM = rest.match(/^\[([ xX])\](?:\s+(.*)|$)/);
  if (taskM) {
    checked = taskM[1].toLowerCase() === "x";
    if (lineOffset !== null && lineOffset !== undefined) {
      const restStart = line.length - rest.length;
      markerOffset = lineOffset + restStart + 1; // points directly at ' ', 'x', or 'X'
    }
    rest = taskM[2] ?? "";
  }
  return { indent, ordered, marker: ordered ? rawMarker : "•", checked, markerOffset, text: rest };
}

function splitLinesWithOffsets(markdown) {
  const src = String(markdown || "");
  const out = [];
  let pos = 0;
  while (pos <= src.length) {
    const nl = src.indexOf("\n", pos);
    if (nl === -1) {
      const raw = src.slice(pos);
      out.push({ text: raw.endsWith("\r") ? raw.slice(0, -1) : raw, offset: pos });
      break;
    }
    const raw = src.slice(pos, nl);
    out.push({ text: raw.endsWith("\r") ? raw.slice(0, -1) : raw, offset: pos });
    pos = nl + 1;
  }
  return out;
}

function parseSimpleHtmlBlock(lines, startIdx, hooks) {
  const first = (lines[startIdx] || "").trim();

  // <hr> / <hr/>
  if (/^<hr\b[^>]*\/?>$/i.test(first)) {
    return { nextIdx: startIdx + 1, blocks: [{ type: "hr" }] };
  }

  // <h1..6>...</h1..6> (single or up to 4 lines)
  const hOpen = first.match(/^<h([1-6])\b[^>]*>([\s\S]*)$/i);
  if (hOpen) {
    const level = Number(hOpen[1]);
    const closeRe = new RegExp(`<\\/h${level}\\s*>`, "i");
    let j = startIdx;
    const parts = [hOpen[2]];
    while (j < Math.min(lines.length, startIdx + 5) && !closeRe.test(parts[parts.length - 1])) {
      j++;
      if (j < lines.length) parts.push(lines[j]);
    }
    const joined = parts.join(" ");
    if (closeRe.test(joined)) {
      const inner = joined.replace(closeRe, "").trim();
      return { nextIdx: j + 1, blocks: [{ type: "heading", level, text: inner }] };
    }
  }

  // <pre>...</pre>
  if (/^<pre\b/i.test(first)) {
    let j = startIdx;
    const maxEnd = Math.min(lines.length, startIdx + 200);
    while (j < maxEnd && !/<\/pre\s*>/i.test(lines[j])) j++;
    if (j < maxEnd && /<\/pre\s*>/i.test(lines[j])) {
      const raw = lines.slice(startIdx, j + 1).join("\n");
      const codeM = raw.match(/<pre\b[^>]*>\s*(?:<code\b([^>]*)>)?([\s\S]*?)(?:<\/code>\s*)?<\/pre\s*>/i);
      if (codeM) {
        const clsM = (codeM[1] || "").match(/language-([a-z0-9_+-]+)/i);
        const code = unescapeHtml(codeM[2]).replace(/^\n/, "").replace(/\n$/, "");
        return { nextIdx: j + 1, blocks: [{ type: "code", lang: clsM?.[1] || "", code }] };
      }
    }
  }

  // <blockquote>...</blockquote>
  if (/^<blockquote\b/i.test(first)) {
    let j = startIdx;
    const maxEnd = Math.min(lines.length, startIdx + 100);
    while (j < maxEnd && !/<\/blockquote\s*>/i.test(lines[j])) j++;
    if (j < maxEnd && /<\/blockquote\s*>/i.test(lines[j])) {
      const raw = lines.slice(startIdx, j + 1).join("\n");
      const inner = raw.replace(/^[\s\S]*?<blockquote\b[^>]*>/i, "").replace(/<\/blockquote\s*>[\s\S]*$/i, "").trim();
      return {
        nextIdx: j + 1,
        blocks: [{ type: "blockquote", alert: null, blocks: parseMarkdownBlocks(inner, hooks, { trackOffsets: false }) }],
      };
    }
  }

  // <ul>...</ul> or <ol>...</ol>
  const listOpen = first.match(/^<(ul|ol)\b/i);
  if (listOpen) {
    const tag = listOpen[1].toLowerCase();
    const closeRe = new RegExp(`<\\/${tag}\\s*>`, "i");
    let j = startIdx;
    const maxEnd = Math.min(lines.length, startIdx + 120);
    while (j < maxEnd && !closeRe.test(lines[j])) j++;
    if (j < maxEnd && closeRe.test(lines[j])) {
      const raw = lines.slice(startIdx, j + 1).join("\n");
      const items = [];
      let num = 1;
      for (const liM of raw.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li\s*>/gi)) {
        const inner = liM[1].replace(/<\/?p\b[^>]*>/gi, " ").replace(/\s+/g, " ").trim();
        items.push({
          marker: tag === "ol" ? `${num++}.` : "•",
          checked: null,
          markerOffset: null,
          text: inner,
          children: [],
        });
      }
      if (items.length) {
        return { nextIdx: j + 1, blocks: [{ type: "list", ordered: tag === "ol", items }] };
      }
    }
  }

  // Simple <div align="...">...</div> or <p align="...">...</p> or <center>...</center>
  const wrapOpen = first.match(/^<(div|p|center)\b([^>]*)>([\s\S]*)$/i);
  if (wrapOpen) {
    const tag = wrapOpen[1].toLowerCase();
    const closeRe = new RegExp(`<\\/${tag}\\s*>`, "i");
    const openRe = new RegExp(`<${tag}\\b`, "gi");
    const closeAllRe = new RegExp(`<\\/${tag}\\s*>`, "gi");
    let depth = 0;
    let j = startIdx;
    const maxEnd = Math.min(lines.length, startIdx + 60);
    for (; j < maxEnd; j++) {
      depth += (lines[j].match(openRe) || []).length - (lines[j].match(closeAllRe) || []).length;
      if (depth <= 0) break;
    }
    if (depth === 0 && j < maxEnd && closeRe.test(lines[j])) {
      const raw = lines.slice(startIdx, j + 1).join("\n");
      const inner = raw.replace(new RegExp(`^\\s*<${tag}\\b[^>]*>`, "i"), "")
        .replace(new RegExp(`<\\/${tag}\\s*>\\s*$`, "i"), "").trim();
      if (inner) {
        return { nextIdx: j + 1, blocks: parseMarkdownBlocks(inner, hooks, { trackOffsets: false }) };
      }
      return { nextIdx: j + 1, blocks: [] };
    }
  }

  return null;
}

export function parseMarkdownBlocks(markdown, hooks = null, opts = {}) {
  const trackOffsets = opts.trackOffsets !== false;
  const lineEntries = splitLinesWithOffsets(markdown);
  const lines = lineEntries.map((e) => e.text);
  const lineOffset = (idx) => (trackOffsets ? lineEntries[idx]?.offset ?? null : null);

  // Collect footnote definitions only at top level.
  const collectFootnotes = !opts._nested;
  const footnoteDefs = new Map();
  const blocks = [];
  let i = 0;

  const isBlockBoundary = (idx) => {
    if (idx >= lines.length) return true;
    const l = lines[idx];
    if (!l.trim()) return true;
    if (matchFence(l)) return true;
    if (/^\s*\$\$/.test(l)) return true;
    if (/^\s*#{1,6}\s+/.test(l)) return true;
    if (isHrLine(l)) return true;
    if (/^\s*>\s?/.test(l)) return true;
    if (matchListItem(l)) return true;
    if (/^\s*<details\b/i.test(l)) return true;
    if (/^\s*<\/details>/i.test(l)) return true;
    if (REF_DEF_RE.test(l)) return true;
    if (collectFootnotes && FN_DEF_RE.test(l)) return true;
    if (/^\s*<(?:h[1-6]|pre|blockquote|ul|ol|hr|div|center)\b/i.test(l)) return true;
    if (hooks?.isMultiLineMediaStart?.(l)) return true;
    if (idx + 1 < lines.length && isTableLine(l) && isTableSep(lines[idx + 1])) return true;
    if (hooks?.isMediaLine?.(l)) return true;
    return false;
  };

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) { i++; continue; }

    // HTML comments
    if (trimmed.startsWith("<!--")) {
      let end = i;
      while (end < lines.length && !lines[end].includes("-->")) end++;
      i = end + 1;
      continue;
    }

    // Reference link/image definitions (already extracted into refDefs)
    if (REF_DEF_RE.test(line)) {
      i++;
      continue;
    }

    // Footnote definitions: [^label]: content (with indented continuation lines)
    if (collectFootnotes) {
      const fnM = line.match(FN_DEF_RE);
      if (fnM) {
        const key = fnM[1].toLowerCase();
        const bodyLines = [fnM[2]];
        let j = i + 1;
        while (j < lines.length) {
          if (!lines[j].trim()) {
            let peek = j + 1;
            while (peek < lines.length && !lines[peek].trim()) peek++;
            if (peek < lines.length && /^(?: {2,}|\t)/.test(lines[peek])) {
              bodyLines.push("");
              j++;
              continue;
            }
            break;
          }
          if (/^(?: {2,}|\t)/.test(lines[j])) {
            bodyLines.push(lines[j].replace(/^(?: {2,4}|\t)/, ""));
            j++;
          } else {
            break;
          }
        }
        if (!footnoteDefs.has(key)) {
          footnoteDefs.set(key, { label: fnM[1], raw: bodyLines.join("\n").trim() });
        }
        i = j;
        continue;
      }
    }

    // 1. Multi-line media / HTML table hook (<picture>, <video>, <table>)
    if (hooks?.tryMultiLineBlock && hooks?.isMultiLineMediaStart?.(line)) {
      const res = hooks.tryMultiLineBlock(lines, i);
      if (res) {
        if (res.block) blocks.push(res.block);
        i = res.nextIdx;
        continue;
      }
    }

    // 2. Collapsible <details> ... <summary>...</summary> ... </details>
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
      const childBlocks = parseMarkdownBlocks(inner.trim(), hooks, { trackOffsets: false, _nested: true });
      blocks.push({ type: "details", open: openAttr, summary, blocks: childBlocks });
      i = j;
      continue;
    }

    // 3. Display math block: $$ ... $$
    if (/^\s*\$\$/.test(line)) {
      const singleM = trimmed.match(/^\$\$(.+?)\$\$$/);
      if (singleM) {
        blocks.push({ type: "math", tex: singleM[1].trim() });
        i++;
        continue;
      }
      const mathLines = [];
      const afterOpen = trimmed.slice(2).trim();
      if (afterOpen) mathLines.push(afterOpen);
      let j = i + 1;
      while (j < lines.length && !/^\s*\$\$\s*$/.test(lines[j])) {
        if (lines[j].trim().endsWith("$$")) {
          const before = lines[j].trim().slice(0, -2).trim();
          if (before) mathLines.push(before);
          break;
        }
        mathLines.push(lines[j]);
        j++;
      }
      blocks.push({ type: "math", tex: mathLines.join("\n").trim() });
      i = j < lines.length ? j + 1 : j;
      continue;
    }

    // 4. Fenced code block (including ```mermaid and ```math)
    const fence = matchFence(line);
    if (fence) {
      const codeLines = [];
      let j = i + 1;
      while (j < lines.length && !isClosingFence(lines[j], fence)) {
        codeLines.push(lines[j]);
        j++;
      }
      const infoParts = fence.info.split(/\s+/);
      const lang = (infoParts[0] || "").toLowerCase();
      const meta = infoParts.slice(1).join(" ").trim();
      const titleM = meta.match(/\btitle=["']?([^"'\s]+)["']?/i);
      const codeStr = codeLines.join("\n");
      if (lang === "mermaid") {
        blocks.push({ type: "mermaid", code: codeStr });
      } else if (lang === "math" || lang === "latex" || lang === "tex") {
        blocks.push({ type: "math", tex: codeStr.trim() });
      } else {
        blocks.push({ type: "code", lang: infoParts[0] || "", title: titleM?.[1] || "", code: codeStr });
      }
      i = j < lines.length ? j + 1 : j;
      continue;
    }

    // 5. Indented code block (4 spaces or tab at block level)
    if (isIndentedCodeLine(line)) {
      const codeLines = [];
      let j = i;
      while (j < lines.length && (isIndentedCodeLine(lines[j]) || !lines[j].trim())) {
        codeLines.push(lines[j].trim() ? stripIndent4(lines[j]) : "");
        j++;
      }
      while (codeLines.length && !codeLines[codeLines.length - 1]) codeLines.pop();
      if (codeLines.length) {
        blocks.push({ type: "code", lang: "", title: "", code: codeLines.join("\n") });
        i = j;
        continue;
      }
    }

    // 6. ATX Heading
    const headM = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (headM) {
      blocks.push({ type: "heading", level: headM[1].length, text: headM[2].trim() });
      i++;
      continue;
    }

    // 7. Horizontal rule
    if (isHrLine(line)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }

    // 8. GFM Table (or media comparison grid)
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

    // 9. Simple raw HTML blocks (<h1..6>, <pre>, <blockquote>, <ul>/<ol>, <hr>, <div>/<center>/<p>)
    if (/^\s*<(?:h[1-6]|pre|blockquote|ul|ol|hr|div|center|p)\b/i.test(line)) {
      const htmlRes = parseSimpleHtmlBlock(lines, i, hooks);
      if (htmlRes) {
        blocks.push(...htmlRes.blocks);
        i = htmlRes.nextIdx;
        continue;
      }
    }

    // 10. Media hook (single-line)
    if (hooks?.tryMediaLine) {
      const res = hooks.tryMediaLine(line);
      if (res) {
        if (res.cleaned) blocks.push({ type: "paragraph", text: res.cleaned });
        if (res.mediaBlock) blocks.push(res.mediaBlock);
        i++;
        continue;
      }
    }

    // 11. Blockquote / GitHub Alert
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
      blocks.push({
        type: "blockquote",
        alert,
        blocks: parseMarkdownBlocks(qLines.join("\n"), hooks, { trackOffsets: false, _nested: true }),
      });
      i = j;
      continue;
    }

    // 12. Lists (with exact task markerOffset when top-level!)
    const firstLi = matchListItem(line, lineOffset(i));
    if (firstLi) {
      const baseIndent = firstLi.indent;
      const ordered = firstLi.ordered;
      const items = [];
      let j = i;
      while (j < lines.length) {
        const li = matchListItem(lines[j], lineOffset(j));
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
          markerOffset: li.markerOffset,
          text: itemTextLines.join(" "),
          children: nestedLines.length
            ? parseMarkdownBlocks(nestedLines.join("\n"), hooks, { trackOffsets: false, _nested: true })
            : [],
        });
      }
      blocks.push({ type: "list", ordered, items });
      i = j;
      continue;
    }

    // 13. Paragraph (with Setext heading detection: line(s) followed by === or ---)
    const pLines = [];
    let setextLevel = 0;
    while (i < lines.length) {
      if (pLines.length > 0) {
        const sl = isSetextUnderline(lines[i]);
        if (sl > 0) {
          setextLevel = sl;
          i++;
          break;
        }
      }
      if (isBlockBoundary(i)) break;
      pLines.push(lines[i]);
      i++;
    }
    if (pLines.length) {
      if (setextLevel > 0) {
        blocks.push({ type: "heading", level: setextLevel, text: pLines.join(" ").trim() });
      } else {
        blocks.push({ type: "paragraph", text: pLines.join("\n").trim() });
      }
    } else {
      const fallback = lines[i]?.trim();
      if (fallback && !/^<\/details>$/i.test(fallback)) {
        blocks.push({ type: "paragraph", text: fallback });
      }
      i++;
    }
  }

  // Append GFM Footnotes section at bottom if any defined footnotes were cited in text.
  if (collectFootnotes && footnoteDefs.size > 0) {
    const fnIndex = new Map();
    const citedOrder = [];
    const scanText = (txt) => {
      if (!txt || !txt.includes("[^")) return;
      for (const m of String(txt).matchAll(/\[\^([^\s\]]+)\](?!:)/g)) {
        const key = m[1].toLowerCase();
        if (footnoteDefs.has(key) && !fnIndex.has(key)) {
          fnIndex.set(key, citedOrder.length + 1);
          citedOrder.push(key);
        }
      }
    };
    const walkBlocks = (bs) => {
      for (const b of bs) {
        if (b.type === "paragraph" || b.type === "heading") scanText(b.text);
        else if (b.type === "list") {
          for (const it of b.items) { scanText(it.text); walkBlocks(it.children || []); }
        } else if (b.type === "table") {
          b.headers.forEach(scanText);
          b.rows.forEach((r) => r.forEach(scanText));
        } else if (b.type === "blockquote" || b.type === "details") {
          if (b.summary) scanText(b.summary);
          walkBlocks(b.blocks || []);
        }
      }
    };
    walkBlocks(blocks);

    if (citedOrder.length > 0) {
      blocks.footnoteIndex = fnIndex;
      blocks.push({
        type: "footnotes",
        items: citedOrder.map((key, idx) => {
          const def = footnoteDefs.get(key);
          return {
            num: idx + 1,
            label: def.label,
            blocks: parseMarkdownBlocks(def.raw, hooks, { trackOffsets: false, _nested: true }),
          };
        }),
      });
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

// GitHub plain-text reference autolinks:
// #123, GH-123, repo#123, owner/repo#123, commit SHAs (7-40 hex with >=1 a-f, optional repo@),
// and @user / @org/team.
// Anchor on the rare trigger characters (#, @, GH-, 7+ hex) instead of scanning an optional
// repo qualifier at every word start, which backtracks heavily in QuickJS.
const GH_REF_CANDIDATE = /#\d|@|GH-\d|[a-f\d]{7}/i;
const GH_REF_TRIGGER_RE =
  /#([1-9]\d*)(?!\w)|@([a-z\d](?:[a-z\d-]*[a-z\d])?(?:\/[a-z\d][a-z\d-]*)?)(?!\w)|GH-([1-9]\d*)(?!\w)|([a-f\d]{7,40})(?![\w/\\@-]|\.{1,3}\w|#[1-9]\d*(?!\w))/gi;
const GH_PREV_BAD_RE = /[\w./\\-]/;
const GH_QUAL_RE = /^(?:[\w.-]+\/[\w.-]+|[\w-]+)$/;
const GH_SHA_FULL_RE = /^[a-f\d]{7,40}$/i;
const GH_SHA_BAD_NEXT_RE = /^[\w/\\@-]|^\.{1,3}\w/;

function findRepoQualifier(str, symIdx, minIdx) {
  let start = symIdx;
  while (start > 0 && GH_PREV_BAD_RE.test(str[start - 1])) start--;
  if (start === symIdx || start < minIdx) return null;
  const qual = str.slice(start, symIdx);
  return GH_QUAL_RE.test(qual) ? { qual, start } : null;
}

function emitTextWithGitHubRefs(rawText, ctx, style, outTokens) {
  const expanded = expandGithubEmojiAliases(unescapeHtml(rawText));
  if (!ctx?.repoName || !GH_REF_CANDIDATE.test(expanded)) {
    if (expanded) outTokens.push({ kind: "text", text: expanded, ...style });
    return;
  }
  const [owner, repo] = String(ctx.repoName).split("/");
  if (!owner || !repo) {
    if (expanded) outTokens.push({ kind: "text", text: expanded, ...style });
    return;
  }
  const resolveRepo = (qual) =>
    qual?.includes("/") ? qual : qual ? `${owner}/${qual}` : `${owner}/${repo}`;

  let last = 0;
  for (const m of expanded.matchAll(GH_REF_TRIGGER_RE)) {
    const [rawMatch, num, atBody, ghNum, bareSha] = m;
    let start = m.index;
    const end = m.index + rawMatch.length;
    let issueRepo = null;
    let commitRepo = null;
    let sha = bareSha || null;
    let mention = null;

    if (num) {
      const prevBad = start > 0 && GH_PREV_BAD_RE.test(expanded[start - 1]);
      if (prevBad) {
        const q = findRepoQualifier(expanded, start, last);
        if (!q) continue;
        issueRepo = q.qual;
        start = q.start;
      }
    } else if (atBody) {
      const prevBad = start > 0 && GH_PREV_BAD_RE.test(expanded[start - 1]);
      if (prevBad) {
        const q = findRepoQualifier(expanded, start, last);
        if (!q || !GH_SHA_FULL_RE.test(atBody) || !/[a-f]/i.test(atBody)) continue;
        if (GH_SHA_BAD_NEXT_RE.test(expanded.slice(end, end + 4))) continue;
        commitRepo = q.qual;
        sha = atBody;
        start = q.start;
      } else {
        mention = atBody;
      }
    } else if (ghNum) {
      if (start > 0 && GH_PREV_BAD_RE.test(expanded[start - 1])) continue;
    } else if (sha) {
      if ((start > 0 && GH_PREV_BAD_RE.test(expanded[start - 1])) || !/[a-f]/i.test(sha)) continue;
    }

    const matched = start === m.index ? rawMatch : expanded.slice(start, end);
    if (start > last) {
      outTokens.push({ kind: "text", text: expanded.slice(last, start), ...style });
    }
    if (num || ghNum) {
      const targetRepo = resolveRepo(issueRepo);
      const n = num ?? ghNum;
      const url = `https://github.com/${targetRepo}/issues/${n}`;
      const isSelf = targetRepo.toLowerCase() === ctx.repoName.toLowerCase() && Number(n) === Number(ctx.number);
      const iconKind = isSelf
        ? (ctx.isDraft ? "prDraft" : ctx.state === "MERGED" ? "prMerged" : ctx.state === "CLOSED" ? "prClosed" : "prOpen")
        : null;
      outTokens.push({ kind: "link", label: matched, url, iconKind, isCommit: false, ...style });
    } else if (sha) {
      const targetRepo = resolveRepo(commitRepo);
      const shortLabel = `${commitRepo ? `${commitRepo}@` : ""}${sha.slice(0, 7)}`;
      outTokens.push({
        kind: "link",
        label: shortLabel,
        url: `https://github.com/${targetRepo}/commit/${sha}`,
        iconKind: null,
        isCommit: true,
        ...style,
      });
    } else if (mention) {
      const [org, team] = mention.split("/");
      outTokens.push({
        kind: "mention",
        text: matched,
        url: team ? `https://github.com/orgs/${org}/teams/${team}` : `https://github.com/${mention}`,
        ...style,
      });
    }
    last = end;
  }
  if (last < expanded.length) {
    outTokens.push({ kind: "text", text: expanded.slice(last), ...style });
  }
}

const DEFAULT_STYLE = { bold: false, italic: false, strike: false, sup: false, sub: false };
const INLINE_SPECIAL_RE = /[\n\\`$<\[\]*_~]|https?:\/\//g;

// Where the single ~ or * at `i` is closed again, skipping code. -1 when it is not.
function closingMark(s, i) {
  const ch = s[i];
  for (let k = i + 1; k < s.length; k++) {
    if (s[k] === "`") {
      const ce = s.indexOf("`", k + 1);
      if (ce !== -1) { k = ce; continue; }
    }
    if (s[k] === ch && s[k - 1] !== ch && s[k + 1] !== ch && !/\s/.test(s[k - 1])) return k;
  }
  return -1;
}

export function parseInline(text, ctx = {}, style = DEFAULT_STYLE) {
  const s = String(text || "");
  const tokens = [];
  let buf = "";

  const flushText = () => {
    if (!buf) return;
    emitTextWithGitHubRefs(buf, ctx, style, tokens);
    buf = "";
  };

  let i = 0;
  while (i < s.length) {
    INLINE_SPECIAL_RE.lastIndex = i;
    const hit = INLINE_SPECIAL_RE.exec(s);
    if (!hit) {
      buf += s.slice(i);
      break;
    }
    const nextIdx = hit.index;
    if (nextIdx > i) {
      buf += s.slice(i, nextIdx);
      i = nextIdx;
    }
    const ch = s[i];

    // Newline (hard break via 2 trailing spaces OR trailing backslash)
    if (ch === "\n") {
      if (buf.endsWith("  ")) {
        buf = buf.slice(0, -2);
        flushText();
        tokens.push({ kind: "br" });
      } else if (buf.endsWith("\\")) {
        buf = buf.slice(0, -1);
        flushText();
        tokens.push({ kind: "br" });
      } else {
        buf += " ";
      }
      i++;
      continue;
    }

    // Inline LaTeX math: \( ... \)
    if (ch === "\\" && s[i + 1] === "(") {
      const end = s.indexOf("\\)", i + 2);
      if (end !== -1 && end > i + 2) {
        const expr = s.slice(i + 2, end).trim();
        if (expr) {
          flushText();
          tokens.push({ kind: "math", text: formatLatexMath(expr), raw: expr, ...style });
          i = end + 2;
          continue;
        }
      }
    }

    // Backslash escape
    if (ch === "\\" && i + 1 < s.length && /[\\`*_{}[\]()#+\-.!~|<>$]/.test(s[i + 1])) {
      buf += s[i + 1];
      i += 2;
      continue;
    }

    // Inline code span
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

    // Inline LaTeX math: $expr$ (not $$ and not currency like "$5 and $10")
    if (ch === "$" && s[i + 1] && s[i + 1] !== "$" && !/\s/.test(s[i + 1])) {
      let end = -1;
      for (let k = i + 1; k < s.length; k++) {
        if (s[k] === "\\" && k + 1 < s.length) { k++; continue; }
        if (s[k] === "\n") break;
        if (s[k] === "$" && s[k + 1] !== "$" && !/\s/.test(s[k - 1])) {
          // Reject "$5 ... $10" where closing $ is immediately followed by a digit.
          if (!/\d/.test(s[k + 1] || "")) end = k;
          break;
        }
      }
      if (end !== -1) {
        const expr = s.slice(i + 1, end);
        // Heuristic: must contain a math-ish symbol or single identifier, not plain prose with spaces only.
        if (/[\\^_{}=+\-*/<>()]|^[a-zA-Z0-9]+$/.test(expr)) {
          flushText();
          tokens.push({ kind: "math", text: formatLatexMath(expr), raw: expr, ...style });
          i = end + 1;
          continue;
        }
      }
    }

    // Inline HTML tags
    if (ch === "<" && i + 1 < s.length && /[a-zA-Z]/.test(s[i + 1]) && s.indexOf(">", i + 2) !== -1) {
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
      const supM = rest.match(/^<sup\b[^>]*>([\s\S]*?)<\/sup>/i);
      if (supM) { flushText(); tokens.push(...parseInline(supM[1], ctx, { ...style, sup: true })); i += supM[0].length; continue; }
      const subM = rest.match(/^<sub\b[^>]*>([\s\S]*?)<\/sub>/i);
      if (subM) { flushText(); tokens.push(...parseInline(subM[1], ctx, { ...style, sub: true })); i += subM[0].length; continue; }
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
      const spanM = rest.match(/^<(span|ins|mark)\b[^>]*>([\s\S]*?)<\/\1>/i);
      if (spanM) { flushText(); tokens.push(...parseInline(spanM[2], ctx, style)); i += spanM[0].length; continue; }
    }

    // Footnote reference: [^label]
    if (ch === "[" && s[i + 1] === "^") {
      const closeB = s.indexOf("]", i + 2);
      if (closeB !== -1 && s[closeB + 1] !== ":") {
        const label = s.slice(i + 2, closeB);
        if (label && !/\s/.test(label)) {
          const num = ctx?.footnoteIndex?.get(label.toLowerCase());
          if (num != null) {
            flushText();
            tokens.push({ kind: "footnote", num, label, ...style });
            i = closeB + 1;
            continue;
          }
        }
      }
    }

    // Markdown inline link [label](url) OR reference link [label][ref] / [label][] / [ref]
    if (ch === "[") {
      const closeB = findMatchingBracket(s, i);
      if (closeB !== -1) {
        const rawLabel = s.slice(i + 1, closeB);
        const cleanLabel = expandGithubEmojiAliases(
          rawLabel.replace(/`/g, "").replace(/\*\*([^*]+)\*\*/g, "$1").trim()
        );
        // Inline [label](url)
        if (s[closeB + 1] === "(") {
          const closeP = findMatchingParen(s, closeB + 1);
          if (closeP !== -1) {
            const rawUrl = s.slice(closeB + 2, closeP).trim().replace(/^<|>$/g, "");
            if (/^(https?:|mailto:|#)/i.test(rawUrl)) {
              flushText();
              tokens.push({ kind: "link", ...resolveSmartLink(rawUrl, cleanLabel || rawUrl, ctx), ...style });
              i = closeP + 1;
              continue;
            }
          }
        }
        // Reference [label][ref] or [label][]
        if (ctx?.refDefs?.size > 0 && s[closeB + 1] === "[") {
          const closeR = findMatchingBracket(s, closeB + 1);
          if (closeR !== -1) {
            const refKey = (s.slice(closeB + 2, closeR) || rawLabel).trim().replace(/\s+/g, " ").toLowerCase();
            const def = ctx.refDefs.get(refKey);
            if (def?.url) {
              flushText();
              tokens.push({ kind: "link", ...resolveSmartLink(def.url, cleanLabel || def.url, ctx), ...style });
              i = closeR + 1;
              continue;
            }
          }
        }
        // Shortcut reference [ref]
        if (ctx?.refDefs?.size > 0 && s[closeB + 1] !== "(" && s[closeB + 1] !== "[") {
          const refKey = rawLabel.trim().replace(/\s+/g, " ").toLowerCase();
          const def = ctx.refDefs.get(refKey);
          if (def?.url) {
            flushText();
            tokens.push({ kind: "link", ...resolveSmartLink(def.url, cleanLabel || def.url, ctx), ...style });
            i = closeB + 1;
            continue;
          }
        }
      }
    }

    // Bold + Italic ***...***
    if (s.startsWith("***", i)) {
      const end = s.indexOf("***", i + 3);
      if (end !== -1 && end > i + 3) {
        flushText();
        tokens.push(...parseInline(s.slice(i + 3, end), ctx, { ...style, bold: true, italic: true }));
        i = end + 3;
        continue;
      }
    }

    // Bold **...**
    if (s.startsWith("**", i)) {
      const end = s.indexOf("**", i + 2);
      if (end !== -1 && end > i + 2) {
        flushText();
        tokens.push(...parseInline(s.slice(i + 2, end), ctx, { ...style, bold: true }));
        i = end + 2;
        continue;
      }
    }

    // Bold __...__
    if (s.startsWith("__", i) && (i === 0 || !/[a-zA-Z0-9]/.test(s[i - 1]))) {
      const end = s.indexOf("__", i + 2);
      if (end !== -1 && end > i + 2 && (end + 2 >= s.length || !/[a-zA-Z0-9]/.test(s[end + 2]))) {
        flushText();
        tokens.push(...parseInline(s.slice(i + 2, end), ctx, { ...style, bold: true }));
        i = end + 2;
        continue;
      }
    }

    // Double-tilde strikethrough ~~...~~
    if (s.startsWith("~~", i)) {
      const end = s.indexOf("~~", i + 2);
      if (end !== -1 && end > i + 2) {
        flushText();
        tokens.push(...parseInline(s.slice(i + 2, end), ctx, { ...style, strike: true }));
        i = end + 2;
        continue;
      }
    }

    // Single-tilde strikethrough ~...~ (GFM)
    if (ch === "~" && s[i + 1] && s[i + 1] !== "~" && !/\s/.test(s[i + 1]) && (i === 0 || s[i - 1] !== "~")) {
      const end = closingMark(s, i);
      if (end !== -1) {
        flushText();
        tokens.push(...parseInline(s.slice(i + 1, end), ctx, { ...style, strike: true }));
        i = end + 1;
        continue;
      }
    }

    // Italic *...*
    if (ch === "*" && s[i + 1] && s[i + 1] !== "*" && !/\s/.test(s[i + 1])) {
      const end = closingMark(s, i);
      if (end !== -1) {
        flushText();
        tokens.push(...parseInline(s.slice(i + 1, end), ctx, { ...style, italic: true }));
        i = end + 1;
        continue;
      }
    }

    // Italic _..._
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

    // Bare HTTP(S) URL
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

    buf += ch;
    i++;
  }

  flushText();
  return tokens;
}

// ---------------------------------------------------------------------------
// Pre-grouped phrase clustering
// ---------------------------------------------------------------------------

function splitBreakableWord(word, maxLen = 24) {
  const s = String(word || "");
  if (s.length <= maxLen) return [s];
  const rawParts = s.match(/[^/\-_= &?.,;:|]+[/\-_=&?.,;:|]*|[/\-_=&?.,;:|]+/g) || [s];
  const out = [];
  let cur = "";
  for (const part of rawParts) {
    if (part.length <= maxLen) {
      if (!cur) cur = part;
      else if (cur.length + part.length <= maxLen) cur += part;
      else { out.push(cur); cur = part; }
    } else {
      if (cur) { out.push(cur); cur = ""; }
      for (let i = 0; i < part.length; i += maxLen) {
        out.push(part.slice(i, i + maxLen));
      }
    }
  }
  if (cur) out.push(cur);
  return out.length ? out : [s];
}

function splitInlinePillSegments(text, maxLen = 22) {
  const s = String(text || "");
  if (!s) return [""];
  const runs = s.match(/\S+\s*|\s+/g);
  if (!runs || (runs.length === 1 && s.length <= maxLen)) return [s];
  const out = [];
  for (const run of runs) {
    const m = run.match(/^(\S+)(\s*)$/);
    if (!m) {
      if (out.length) out[out.length - 1] += run;
      else out.push(run);
      continue;
    }
    const [, core, trail] = m;
    if (core.length <= maxLen) {
      out.push(run);
    } else {
      const pieces = splitBreakableWord(core, maxLen);
      for (let pi = 0; pi < pieces.length; pi++) {
        out.push(pi === pieces.length - 1 ? pieces[pi] + trail : pieces[pi]);
      }
    }
  }
  return out.length ? out : [s];
}

function chunkWords(words, maxChars) {
  const out = [];
  let cur = "";
  for (const w of words) {
    if (!cur) cur = w;
    else if (cur.length + 1 + w.length <= maxChars) cur += " " + w;
    else { out.push(cur); cur = w; }
  }
  if (cur) out.push(cur);
  return out;
}

function pushBreakableTextChunk(parts, text, st, spaceBefore, spaceAfter, maxWordLen) {
  if (text.length <= maxWordLen || text.includes(" ")) {
    parts.push({
      atom: { kind: "text", text, ...st },
      spaceBefore,
      breakAfter: spaceAfter,
      gapAfter: spaceAfter,
    });
    return;
  }
  const pieces = splitBreakableWord(text, maxWordLen);
  for (let pi = 0; pi < pieces.length; pi++) {
    const isLast = pi === pieces.length - 1;
    parts.push({
      atom: { kind: "text", text: pieces[pi], ...st },
      spaceBefore: pi === 0 ? spaceBefore : false,
      breakAfter: !isLast || spaceAfter,
      gapAfter: isLast ? spaceAfter : false,
    });
  }
}

function buildLineClusters(lineTokens, phraseMax = 22) {
  if (lineTokens.length === 1 && lineTokens[0].kind === "text" && !lineTokens[0].sup && !lineTokens[0].sub) {
    return { singlePlain: lineTokens[0], clusters: null };
  }

  const maxWordLen = Math.max(20, phraseMax);
  const parts = [];
  for (const tok of lineTokens) {
    if (tok.kind === "text") {
      const leadingSpace = /^\s/.test(tok.text);
      const trailingSpace = /\s$/.test(tok.text);
      const words = tok.text.trim().split(/\s+/).filter(Boolean);
      if (!words.length) {
        if (parts.length > 0) {
          parts[parts.length - 1].breakAfter = true;
          parts[parts.length - 1].gapAfter = true;
        }
        continue;
      }
      if (leadingSpace && parts.length > 0) {
        parts[parts.length - 1].breakAfter = true;
        parts[parts.length - 1].gapAfter = true;
      }

      let startIdx = 0;
      let endIdx = words.length;
      const st = { bold: tok.bold, italic: tok.italic, strike: tok.strike, sup: tok.sup, sub: tok.sub };
      if (!leadingSpace && parts.length > 0 && !parts[parts.length - 1].breakAfter) {
        pushBreakableTextChunk(parts, words[0], st, false, words.length > 1 || trailingSpace, maxWordLen);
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
          pushBreakableTextChunk(
            parts,
            ch,
            st,
            ci === 0 ? leadingSpace : true,
            ci < chunks.length - 1 || Boolean(tailWord) || trailingSpace,
            maxWordLen
          );
        });
      }
      if (tailWord !== null) {
        pushBreakableTextChunk(
          parts,
          tailWord,
          st,
          endIdx > startIdx || startIdx > 0 || leadingSpace,
          false,
          maxWordLen
        );
      }
    } else if (tok.kind === "link") {
      const words = tok.label.split(/\s+/).filter(Boolean);
      const chunks = chunkWords(words, Math.max(16, phraseMax));
      let emitted = 0;
      chunks.forEach((ch, ci) => {
        const pieces = ch.length > maxWordLen && !ch.includes(" ")
          ? splitBreakableWord(ch, maxWordLen)
          : [ch];
        pieces.forEach((pc, pi) => {
          const isLastPiece = pi === pieces.length - 1;
          const hasNextChunk = ci < chunks.length - 1;
          parts.push({
            atom: {
              kind: "linkWord",
              text: pc,
              url: tok.url,
              iconKind: emitted === 0 ? tok.iconKind : null,
              isCommit: tok.isCommit,
              bold: tok.bold,
              italic: tok.italic,
            },
            spaceBefore: pi === 0 ? ci > 0 : false,
            breakAfter: !isLastPiece || hasNextChunk,
            gapAfter: isLastPiece && hasNextChunk,
          });
          emitted++;
        });
      });
    } else if (tok.kind === "code" || tok.kind === "math") {
      const segs = splitInlinePillSegments(tok.text, Math.min(24, Math.max(16, phraseMax)));
      for (let si = 0; si < segs.length; si++) {
        const isFirst = si === 0;
        const isLast = si === segs.length - 1;
        const edge = isFirst && isLast ? "both" : isFirst ? "start" : isLast ? "end" : "mid";
        parts.push({
          atom: { ...tok, text: segs[si], codeEdge: edge },
          spaceBefore: false,
          breakAfter: !isLast,
          gapAfter: false,
        });
      }
    } else {
      parts.push({ atom: tok, spaceBefore: false, breakAfter: false, gapAfter: false });
    }
  }

  const clusters = [];
  let cur = null;
  for (const part of parts) {
    if (!cur || part.spaceBefore || cur.breakAfter) {
      cur = { atoms: [part.atom], breakAfter: part.breakAfter, gapAfter: part.gapAfter };
      clusters.push(cur);
    } else {
      cur.atoms.push(part.atom);
      cur.breakAfter = part.breakAfter;
      cur.gapAfter = part.gapAfter;
    }
  }
  return { singlePlain: null, clusters };
}

function getCachedInlineLines(rawText, ctx, phraseMax) {
  const fnCount = ctx?.footnoteIndex?.size || 0;
  const refCount = ctx?.refDefs?.size || 0;
  const key = `${ctx?.repoName || ""}:${ctx?.number || ""}:${ctx?.state || ""}:${fnCount}:${refCount}:${phraseMax}:${rawText}`;
  let cached = inlineClusterCache.get(key);
  if (cached) return cached;

  const tokens = parseInline(rawText, ctx);
  const rawLines = [[]];
  for (const tok of tokens) {
    if (tok.kind === "br") rawLines.push([]);
    else rawLines[rawLines.length - 1].push(tok);
  }
  cached = rawLines.map((ln) => buildLineClusters(ln, phraseMax));
  if (inlineClusterCache.size >= 4000) {
    let drop = 1000;
    for (const k of inlineClusterCache.keys()) {
      inlineClusterCache.delete(k);
      if (--drop <= 0) break;
    }
  }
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
  const { gh, mono, fontSize, forceBold, openUrl, idBase, idx, nowrapMax = 28 } = opts;

  if (atom.kind === "code") {
    const codeSize = Math.max(11, fontSize - 1.5);
    const edge = atom.codeEdge || "both";
    const nowrap = atom.text.length <= nowrapMax;
    let el = div().py(1).bg(gh.codeBg)
      .font_family(mono).text_size(codeSize).line_height(1.25)
      .text_color(atom.bold || forceBold ? gh.fgStrong : gh.fg);
    if (edge === "both") el = el.px(5).rounded(5);
    else if (edge === "start") el = el.pl(5).rounded_l(5);
    else if (edge === "end") el = el.pr(5).rounded_r(5);
    if (atom.bold || forceBold) el = el.font_semibold();
    if (atom.italic) el = el.italic();
    if (atom.strike) el = el.line_through();
    el = nowrap ? el.flex_none().whitespace_nowrap() : el.max_w_full().min_w(0);
    return el.child(atom.text);
  }

  if (atom.kind === "math") {
    const edge = atom.codeEdge || "both";
    const nowrap = atom.text.length <= nowrapMax;
    let el = div().py(1).bg(`${gh.branchBg}`)
      .text_size(Math.max(12, fontSize - 0.5)).italic().text_color(gh.fgStrong);
    if (edge === "both") el = el.px(5).rounded(4);
    else if (edge === "start") el = el.pl(5).rounded_l(4);
    else if (edge === "end") el = el.pr(5).rounded_r(4);
    el = nowrap ? el.flex_none().whitespace_nowrap() : el.max_w_full().min_w(0);
    return el.child(atom.text);
  }

  if (atom.kind === "footnote") {
    return div().flex_none().px(4).py(0.5).mb(5).rounded(4).bg(gh.branchBg)
      .text_size(Math.max(9.5, Math.round(fontSize * 0.72))).font_semibold().text_color(gh.link)
      .whitespace_nowrap().child(`[${atom.num}]`);
  }

  if (atom.kind === "kbd") {
    return div().flex_none().px(5).py(1).rounded(5).bg(gh.surface).border_1().border_color(gh.border)
      .font_family(mono).text_size(Math.max(10.5, fontSize - 2)).line_height(1.2)
      .text_color(gh.fgStrong).whitespace_nowrap().child(atom.text);
  }

  if (atom.kind === "mention") {
    return div().id(`${idBase}-m${idx}`).flex_none().font_semibold().text_color(gh.fgStrong)
      .cursor_pointer().hover((s) => s.underline()).whitespace_nowrap()
      .on_click(() => openUrl?.(atom.url))
      .child(atom.text);
  }

  if (atom.kind === "linkWord") {
    const nowrap = atom.text.length <= nowrapMax;
    let textEl = div().text_color(gh.link).underline();
    if (atom.isCommit) textEl = textEl.font_family(mono).text_size(Math.max(11, fontSize - 1.5));
    if (atom.bold || forceBold) textEl = textEl.font_semibold();
    if (atom.italic) textEl = textEl.italic();
    textEl = nowrap ? textEl.flex_none().whitespace_nowrap() : textEl.max_w_full().min_w(0);
    textEl = textEl.child(atom.text);

    if (atom.iconKind && ICON[atom.iconKind]) {
      return h_flex().id(`${idBase}-l${idx}`).when(nowrap, (x) => x.flex_none()).when(!nowrap, (x) => x.max_w_full().min_w(0))
        .gap(4).items_center().cursor_pointer()
        .on_click(() => openUrl?.(atom.url))
        .child(svg(ICON[atom.iconKind]).size(Math.round(fontSize)).flex_none().text_color(iconColorFor(atom.iconKind, gh)))
        .child(textEl);
    }
    return div().id(`${idBase}-l${idx}`).when(nowrap, (x) => x.flex_none()).when(!nowrap, (x) => x.max_w_full().min_w(0))
      .cursor_pointer().on_click(() => openUrl?.(atom.url)).child(textEl);
  }

  // Plain or styled text chunk
  const nowrap = atom.text.length <= nowrapMax;
  let el = div();
  if (atom.bold && !forceBold) el = el.font_bold().text_color(gh.fgStrong);
  if (atom.italic) el = el.italic();
  if (atom.strike) el = el.line_through();
  if (atom.sup) el = el.text_size(Math.max(10, Math.round(fontSize * 0.78))).mb(5);
  else if (atom.sub) el = el.text_size(Math.max(10, Math.round(fontSize * 0.78))).mt(5);
  el = nowrap ? el.flex_none().whitespace_nowrap() : el.max_w_full().min_w(0);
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
      measureColumns(b);
      for (const h of b.headers) getCachedInlineLines(h, ctx, 18);
      for (const r of b.rows) for (const c of r) getCachedInlineLines(c, ctx, 18);
    } else if (b.type === "blockquote") {
      prewarmBlocks(b.blocks, ctx, phraseMax);
    } else if (b.type === "details") {
      getCachedInlineLines(b.summary, ctx, phraseMax);
      if (b.open) prewarmBlocks(b.blocks, ctx, phraseMax);
    } else if (b.type === "footnotes") {
      for (const fn of b.items) prewarmBlocks(fn.blocks, ctx, phraseMax);
    } else if (b.type === "media_grid") {
      for (const r of b.rows ?? []) for (const c of r) if (c?.text) getCachedInlineLines(c.text, ctx, phraseMax);
    }
  }
}

// Estimates vertical pixel height of parsed blocks (used for collapsing very tall comments, and for
// what is too far away to draw).
const blockHeights = new WeakMap();
function estimateBlockHeight(b) {
  let h = blockHeights.get(b);
  if (h === undefined) blockHeights.set(b, h = guessBlockHeight(b));
  return h;
}

const estimateItemHeight = (it) =>
  Math.max(24, Math.ceil((it.text?.length || 1) / 82) * 22) + (it.children?.length ? estimateBlocksHeight(it.children) : 0);

function guessBlockHeight(b) {
  if (b.type === "heading") return b.level <= 2 ? 44 : 32;
  if (b.type === "paragraph") return Math.max(24, Math.ceil((b.text?.length || 1) / 88) * 22);
  if (b.type === "hr") return 16;
  if (b.type === "code") return Math.min(40, (b.code?.split("\n").length || 1)) * 19 + 46;
  if (b.type === "mermaid") return 280;
  if (b.type === "math") return 64;
  if (b.type === "table") return (b.rows.length + 1) * 44;
  if (b.type === "details") return b.open ? 32 + estimateBlocksHeight(b.blocks) : 32;
  if (b.type === "list") return (b.items ?? []).reduce((h, it) => h + estimateItemHeight(it), 0);
  if (b.type === "blockquote") return 24 + estimateBlocksHeight(b.blocks);
  if (b.type === "media") return 260;
  if (b.type === "media_grid") return 34 + b.rows.length * 200;
  if (b.type === "footnotes") return 28 + b.items.length * 26;
  return 0;
}

export function estimateBlocksHeight(blocks) {
  let h = 0;
  for (const b of blocks ?? []) h += estimateBlockHeight(b) + 10;
  return h;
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
    nowrapMax = 28,
  } = opts;

  if (!rawText) return div();
  const lines = getCachedInlineLines(rawText, ctx, phraseMax);
  const wordGap = Math.max(3, Math.round(fontSize * 0.28));
  let atomSeq = 0;

  const renderLine = (ln) => {
    if (ln.singlePlain) {
      const p = ln.singlePlain;
      let el = div().w_full().min_w(0).text_size(fontSize).line_height(lineH)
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

    let row = h_flex().w_full().min_w(0).flex_wrap().items_center().gap_y(3)
      .text_size(fontSize).line_height(lineH).text_color(forceBold ? gh.fgStrong : baseColor);
    if (forceBold) row = row.font_bold();
    if (align === "center") row = row.justify_center();
    else if (align === "right") row = row.justify_end();

    for (let ci = 0; ci < clusters.length; ci++) {
      const cl = clusters[ci];
      const addGap = cl.gapAfter && ci < clusters.length - 1;
      let itemEl;
      if (cl.atoms.length === 1) {
        itemEl = renderInlineAtom(cl.atoms[0], {
          gh, mono, fontSize, forceBold, openUrl, idBase, idx: atomSeq++, nowrapMax,
        });
      } else {
        const groupLen = cl.atoms.reduce((n, a) => n + String(a.text || "").length, 0);
        let group = h_flex().items_center().when(groupLen <= nowrapMax, (x) => x.flex_none()).when(groupLen > nowrapMax, (x) => x.flex_wrap().max_w_full().min_w(0));
        for (const atom of cl.atoms) {
          group = group.child(renderInlineAtom(atom, {
            gh, mono, fontSize, forceBold, openUrl, idBase, idx: atomSeq++, nowrapMax,
          }));
        }
        itemEl = group;
      }
      if (addGap) itemEl = itemEl.mr(wordGap);
      row = row.child(itemEl);
    }
    return row;
  };

  if (lines.length === 1) return renderLine(lines[0]);
  return v_flex().w_full().min_w(0).gap(4).children(lines.map((ln) => renderLine(ln)));
}

// ---------------------------------------------------------------------------
// Block Renderer
// ---------------------------------------------------------------------------

function stripInlineMarkdown(s) {
  return String(s || "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/\\([\\`*_{}[\]()#+\-.!~|])/g, "$1")
    .replace(/[*_~]/g, "")
    .trim();
}

function measureTableCell(raw, isHeader) {
  const s = String(raw || "").trim();
  if (!s) return { minPx: 40, idealPx: 40 };
  const charPx = isHeader ? 8.2 : 7.8;
  const codeCharPx = 7.5;
  const subLines = s.split(/<br\s*\/?>/i);
  let maxTokenPx = 0;
  let maxLinePx = 0;

  for (const sub of subLines) {
    let linePx = 0;
    const parts = sub.split(/(`[^`]+`)/g);
    for (const part of parts) {
      if (!part) continue;
      if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
        const code = part.slice(1, -1);
        if (code.length <= 24) {
          const w = code.length * codeCharPx + 12;
          maxTokenPx = Math.max(maxTokenPx, w);
          linePx += w + 4;
        } else {
          for (const tok of code.split(/\s+/).filter(Boolean)) {
            const w = Math.min(tok.length, 24) * codeCharPx + 12;
            maxTokenPx = Math.max(maxTokenPx, w);
          }
          linePx += code.length * codeCharPx + 14;
        }
      } else {
        const plain = stripInlineMarkdown(part);
        if (!plain) continue;
        for (const word of plain.split(/\s+/).filter(Boolean)) {
          const w = Math.min(word.length, 24) * charPx;
          maxTokenPx = Math.max(maxTokenPx, w);
        }
        linePx += plain.length * charPx;
      }
    }
    maxLinePx = Math.max(maxLinePx, linePx);
  }

  return {
    minPx: Math.ceil(maxTokenPx),
    idealPx: Math.ceil(maxLinePx),
  };
}

// The narrowest and the best width of each column. Reads every cell, so it is kept with the table.
const tableColumns = new WeakMap();
function measureColumns(table) {
  const known = tableColumns.get(table);
  if (known) return known;
  const { headers, rows } = table;
  const cols = Math.max(headers.length, 1);
  const cellPx = cols >= 6 ? 11 : 12;
  const pad = cellPx * 2 + 8;
  const maxColIdeal = cols >= 6 ? 230 : 340;
  const maxColMin = cols >= 6 ? 200 : 240;

  const minWidths = [];
  const idealWidths = [];

  for (let c = 0; c < cols; c++) {
    const hm = measureTableCell(headers[c], true);
    let colMin = hm.minPx;
    let colIdeal = Math.min(hm.idealPx, maxColIdeal);
    for (const row of rows) {
      const cm = measureTableCell(row[c], false);
      colMin = Math.max(colMin, cm.minPx);
      colIdeal = Math.max(colIdeal, cm.idealPx);
    }
    const minW = Math.max(68, Math.min(maxColMin, colMin + pad));
    const idealW = Math.max(minW, Math.min(maxColIdeal, colIdeal + pad));
    minWidths.push(minW);
    idealWidths.push(idealW);
  }
  const measured = { cols, cellPx, minWidths, idealWidths };
  tableColumns.set(table, measured);
  return measured;
}

function computeTableLayout(table, contentW) {
  const { cols, cellPx, minWidths, idealWidths } = measureColumns(table);
  const availW = Math.max(320, contentW - 2);

  const sumMin = minWidths.reduce((a, b) => a + b, 0);
  const sumIdeal = idealWidths.reduce((a, b) => a + b, 0);

  // Case 1: Fits comfortably at ideal widths
  if (sumIdeal <= availW) {
    // Keep narrow 2-column tables crisp; expand wider tables to fill availW cleanly
    if (cols <= 2 && sumIdeal < availW * 0.72) {
      return { colWidths: idealWidths, totalW: sumIdeal, needsScroll: false, cellPx };
    }
    const extra = availW - sumIdeal;
    const colWidths = idealWidths.map((w) => w + Math.floor((extra * w) / (sumIdeal || 1)));
    let rem = availW - colWidths.reduce((a, b) => a + b, 0);
    for (let i = 0; rem > 0 && i < cols; i++, rem--) colWidths[i]++;
    return { colWidths, totalW: availW, needsScroll: false, cellPx };
  }

  // Case 2: Fits cleanly inside availW without breaking words if prose columns wrap
  if (sumMin <= availW) {
    const extra = availW - sumMin;
    const spread = Math.max(1, sumIdeal - sumMin);
    const colWidths = minWidths.map((w, i) => w + Math.floor((extra * (idealWidths[i] - w)) / spread));
    let rem = availW - colWidths.reduce((a, b) => a + b, 0);
    for (let i = 0; rem > 0 && i < cols; i++, rem--) colWidths[i]++;
    return { colWidths, totalW: availW, needsScroll: false, cellPx };
  }

  // Case 3: Wide table — preserve readable column widths and scroll horizontally
  const scrollIdealCap = cols >= 7 ? 210 : 250;
  const colWidths = minWidths.map((w, i) => Math.max(w, Math.min(idealWidths[i], scrollIdealCap)));
  const totalW = colWidths.reduce((a, b) => a + b, 0);
  return { colWidths, totalW, needsScroll: true, cellPx };
}

const ALERT_META = {
  NOTE: { label: "Note", colorKey: "alertNote", icon: ICON.alertNote },
  TIP: { label: "Tip", colorKey: "alertTip", icon: ICON.alertTip },
  IMPORTANT: { label: "Important", colorKey: "alertImportant", icon: ICON.alertImportant },
  WARNING: { label: "Warning", colorKey: "alertWarning", icon: ICON.alertWarning },
  CAUTION: { label: "Caution", colorKey: "alertCaution", icon: ICON.alertCaution },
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
    wrappedCode,
    toggleWrapCode,
    mermaidSourceMode,
    toggleMermaidMode,
    onOpenMermaidLightbox,
    zoom = 1,
    tableScrollX,
    tableDrag,
    onSetTableScroll,
    onScrollTableBy,
    onStartTableDrag,
    onEndTableDrag,
    copiedKey,
    onCopyCode,
    onToggleTask,
    requestHighlight,
    near = null, // where the blocks are in a scrolled column (near.js); without it all are drawn
    gap = 10,    // between the blocks, as the caller lays them out
  } = opts;

  if (!blocks || !blocks.length) return [];

  const borderSubtle = gh.borderSubtle || gh.borderMuted || gh.border;

  const drawBlock = (b, idx, at) => {
    const id = `${scopeId}-b${idx}`;

    // 1. Heading
    if (b.type === "heading") {
      const sizes = { 1: 24, 2: 20, 3: 17, 4: 15, 5: 13.5, 6: 13 };
      const sz = sizes[b.level] ?? 15;
      const hasBorder = b.level <= 2;
      return div().id(id).flex_none().w_full().min_w(0).pt(idx === 0 ? 0 : b.level <= 2 ? 10 : 8)
        .when(hasBorder, (el) => el.pb(7).border_b(1).border_color(gh.borderMuted))
        .child(renderInlineText(b.text, {
          gh, mono, fontSize: sz, lineH: 1.3, baseColor: gh.fgStrong, forceBold: true, ctx, openUrl, idBase: id,
        }));
    }

    // 2. Paragraph
    if (b.type === "paragraph") {
      return div().id(id).flex_none().w_full().min_w(0).child(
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

    // 4. Display LaTeX Math Block
    if (b.type === "math") {
      const isCopied = copiedKey === id;
      const formatted = formatLatexMath(b.tex);
      return div().id(id).flex_none().w_full().relative().rounded(6)
        .bg(gh.codeBlockBg).border_1().border_color(borderSubtle).px(20).py(14).pr(48)
        .child(
          v_flex().w_full().items_center().gap(4).children(
            formatted.split("\n").map((ln, li) =>
              div().id(`${id}-ml-${li}`).text_size(16).italic().line_height(1.5).text_color(gh.fgStrong).text_center().child(ln || " ")
            )
          )
        )
        .child(
          div().id(`${id}-copy`).absolute().top(8).right(8)
            .size(26).flex().items_center().justify_center().rounded(5)
            .bg(gh.raised).border_1().border_color(isCopied ? gh.openIcon : gh.border)
            .cursor_pointer().hover((s) => s.bg(gh.hover))
            .tooltip(isCopied ? "LaTeX copied!" : "Copy LaTeX")
            .on_click((_e, cx) => onCopyCode?.(id, b.tex, cx))
            .child(svg(isCopied ? ICON.check : ICON.copy).size(13).text_color(isCopied ? gh.openIcon : gh.fgMuted))
        );
    }

    // 5. Mermaid Diagram Block
    if (b.type === "mermaid") {
      const mmd = getCachedMermaid(b.code, gh.isLight);
      const showSource = Boolean(mermaidSourceMode?.has(id)) || mmd?.status === "error";
      const isCopied = copiedKey === id;
      const wCap = Math.max(220, contentW - 28);

      let bodyEl;
      if (!showSource && mmd?.status === "ready") {
        let drawW = Math.min(wCap, mmd.width || 720);
        let drawH = Math.max(80, Math.round(drawW * ((mmd.height || 360) / (mmd.width || 720))));
        if (drawH > 520) {
          drawH = 520;
          drawW = Math.max(120, Math.round(drawH * ((mmd.width || 720) / (mmd.height || 360))));
        }
        bodyEl = div().id(`${id}-svg`).w_full().p(14).flex().justify_center().cursor_pointer()
          .tooltip("Click to open diagram in lightbox")
          .on_click(() => onOpenMermaidLightbox?.(mmd))
          .child(image(mmd.relPath).w(drawW).h(drawH).flex_none());
      } else if (!showSource && !mmd) {
        bodyEl = div().px(16).py(18).text_size(12.5).text_color(gh.fgMuted).child("Rendering Mermaid diagram…");
      } else {
        bodyEl = div().id(`${id}-src`).w_full().overflow_x_scroll().px(16).py(12)
          .font_family(mono).text_size(12.5).line_height(1.45).text_color(gh.fg)
          .child(v_flex().min_w_full().children(
            b.code.split("\n").map((ln) => div().min_h(19).whitespace_nowrap().child(ln || " "))
          ));
      }

      return v_flex().id(id).flex_none().w_full().rounded(6)
        .bg(gh.codeBlockBg).border_1().border_color(borderSubtle).overflow_hidden()
        .child(
          h_flex().w_full().px(12).py(6).gap(8).items_center().bg(gh.surface).border_b(1).border_color(borderSubtle)
            .child(div().font_family(mono).text_size(11.5).font_medium().text_color(gh.fgMuted).child("mermaid"))
            .when(mmd?.status === "error", (el) => el.child(
              div().text_size(11).text_color(gh.fgSubtle).child("(source fallback)")
            ))
            .child(div().flex_1())
            .when(mmd?.status !== "error", (el) => el.child(
              div().id(`${id}-toggle`).px(8).py(2).rounded(5).bg(gh.raised).border_1().border_color(gh.border)
                .text_size(11).font_medium().text_color(gh.fg).cursor_pointer().hover((s) => s.bg(gh.hover))
                .on_click((_e, cx) => toggleMermaidMode?.(id, cx))
                .child(showSource ? "Diagram" : "Source")
            ))
            .child(
              div().id(`${id}-copy`).size(24).flex().items_center().justify_center().rounded(5)
                .bg(gh.raised).border_1().border_color(isCopied ? gh.openIcon : gh.border)
                .cursor_pointer().hover((s) => s.bg(gh.hover))
                .tooltip(isCopied ? "Copied!" : "Copy Mermaid source")
                .on_click((_e, cx) => onCopyCode?.(id, b.code, cx))
                .child(svg(isCopied ? ICON.check : ICON.copy).size(13).text_color(isCopied ? gh.openIcon : gh.fgMuted))
            )
        )
        .child(bodyEl);
    }

    // 6. Fenced / Indented Code Block (header with language/title, Wrap toggle, Copy, bat 24-bit highlighting)
    if (b.type === "code") {
      const hi = getCachedHighlight(b.code, b.lang, gh.batTheme);
      if (!hi && b.lang && requestHighlight) {
        requestHighlight(b.code, b.lang, gh.batTheme);
      }
      const isCopied = copiedKey === id;
      const isWrapped = Boolean(wrappedCode?.has(id));
      const showAll = Boolean(expandedCode?.has(id));
      const limit = showAll ? 400 : CODE_LINE_CAP;
      const plainLines = b.code.split("\n");
      const totalLines = hi ? hi.totalLines : plainLines.length;
      const visibleCount = Math.min(hi ? hi.lines.length : plainLines.length, limit);
      const headerLabel = b.title || b.lang || "";

      const renderedLines = [];
      if (hi) {
        for (let li = 0; li < visibleCount; li++) {
          const spans = hi.lines[li];
          if (!spans.length) {
            renderedLines.push(div().min_h(19).child(" "));
          } else if (spans.length === 1 && !spans[0].bold && !spans[0].italic) {
            renderedLines.push(
              div().min_h(19).when(isWrapped, (x) => x.w_full().min_w(0)).when(!isWrapped, (x) => x.whitespace_nowrap()).text_color(spans[0].color || gh.fg).child(spans[0].text)
            );
          } else {
            renderedLines.push(
              h_flex().min_h(19).items_center().when(isWrapped, (x) => x.w_full().min_w(0).flex_wrap()).children(
                spans.map((sp) => {
                  let sEl = div().when(isWrapped, (x) => x.max_w_full().min_w(0)).when(!isWrapped, (x) => x.whitespace_nowrap()).text_color(sp.color || gh.fg);
                  if (sp.bold) sEl = sEl.font_bold();
                  if (sp.italic) sEl = sEl.italic();
                  return sEl.child(sp.text);
                })
              )
            );
          }
        }
      } else {
        for (let li = 0; li < visibleCount; li++) {
          renderedLines.push(
            div().min_h(19).when(isWrapped, (x) => x.w_full().min_w(0)).when(!isWrapped, (x) => x.whitespace_nowrap()).child(plainLines[li] || " ")
          );
        }
      }

      const codeBody = div().id(`${id}-scroll`).w_full()
        .when(!isWrapped, (x) => x.overflow_x_scroll())
        .px(16).py(12).when(!headerLabel, (x) => x.pr(48))
        .font_family(mono).text_size(12.5).line_height(1.45).text_color(gh.fg)
        .child(v_flex().w_full().children(renderedLines)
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
          )));

      if (headerLabel) {
        return v_flex().id(id).flex_none().w_full().rounded(6)
          .bg(gh.codeBlockBg).border_1().border_color(borderSubtle).overflow_hidden()
          .child(
            h_flex().w_full().px(12).py(5).gap(6).items_center().bg(gh.surface).border_b(1).border_color(borderSubtle)
              .child(div().font_family(mono).text_size(11).font_medium().text_color(gh.fgMuted).child(headerLabel))
              .child(div().flex_1())
              .child(
                div().id(`${id}-wrap`).px(7).py(1.5).rounded(4)
                  .bg(isWrapped ? gh.branchBg : gh.raised).border_1().border_color(isWrapped ? gh.link : gh.border)
                  .text_size(10.5).font_medium().text_color(isWrapped ? gh.link : gh.fgMuted)
                  .cursor_pointer().hover((s) => s.bg(gh.hover))
                  .tooltip(isWrapped ? "Disable line wrap" : "Wrap long lines")
                  .on_click((_e, cx) => toggleWrapCode?.(id, cx))
                  .child("Wrap")
              )
              .child(
                div().id(`${id}-copy`).size(24).flex().items_center().justify_center().rounded(5)
                  .bg(gh.raised).border_1().border_color(isCopied ? gh.openIcon : gh.border)
                  .cursor_pointer().hover((s) => s.bg(gh.hover))
                  .tooltip(isCopied ? "Copied!" : "Copy")
                  .on_click((_e, cx) => onCopyCode?.(id, b.code, cx))
                  .child(svg(isCopied ? ICON.check : ICON.copy).size(13).text_color(isCopied ? gh.openIcon : gh.fgMuted))
              )
          )
          .child(codeBody);
      }

      return div().id(id).flex_none().w_full().relative().rounded(6)
        .bg(gh.codeBlockBg).border_1().border_color(borderSubtle).overflow_hidden()
        .child(codeBody)
        .child(
          h_flex().absolute().top(8).right(8).gap(4).items_center()
            .child(
              div().id(`${id}-wrap`).px(6).h(26).flex().items_center().justify_center().rounded(5)
                .bg(isWrapped ? gh.branchBg : gh.raised).border_1().border_color(isWrapped ? gh.link : gh.border)
                .text_size(10.5).font_medium().text_color(isWrapped ? gh.link : gh.fgMuted)
                .cursor_pointer().hover((s) => s.bg(gh.hover))
                .tooltip(isWrapped ? "Disable line wrap" : "Wrap long lines")
                .on_click((_e, cx) => toggleWrapCode?.(id, cx))
                .child("Wrap")
            )
            .child(
              div().id(`${id}-copy`).size(26).flex().items_center().justify_center().rounded(5)
                .bg(gh.raised).border_1().border_color(isCopied ? gh.openIcon : gh.border)
                .cursor_pointer().hover((s) => s.bg(gh.hover))
                .tooltip(isCopied ? "Copied!" : "Copy")
                .on_click((_e, cx) => onCopyCode?.(id, b.code, cx))
                .child(svg(isCopied ? ICON.check : ICON.copy).size(13.5).text_color(isCopied ? gh.openIcon : gh.fgMuted))
            )
        );
    }

    // 7. Collapsible <details><summary>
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
            .children(renderMarkdownBlocks(b.blocks, { ...opts, contentW: Math.max(200, contentW - 20), scopeId: `${id}-in`, near: below(at, 36), gap: 10 }))
        ));
    }

    // 8. GFM Table (bordered grid, zebra rows, natural column widths + horizontal scroll when wide, Copy as Markdown)
    if (b.type === "table") {
      const { colWidths, totalW, needsScroll, cellPx } = computeTableLayout(b, contentW);
      const tblCopyId = `${id}-tblcp`;
      const isCopied = copiedKey === tblCopyId;

      const renderRow = (cells, rowIdx, isHeader) =>
        h_flex().id(`${id}-r${isHeader ? "h" : rowIdx}`).w(totalW).flex_none().items_stretch()
          .bg(isHeader ? gh.surface : (rowIdx % 2 === 1 ? gh.surface : gh.canvas))
          .when(!isHeader && rowIdx > 0, (el) => el.border_t(1).border_color(gh.borderMuted))
          .when(isHeader, (el) => el.border_b(1).border_color(gh.border))
          .children(cells.map((cellText, ci) => {
            const cw = colWidths[ci] ?? 100;
            const innerCellW = Math.max(40, cw - cellPx * 2);
            const cellNowrapMax = Math.max(8, Math.floor(innerCellW / 7.8));
            return div().w(cw).flex_none().overflow_hidden().px(cellPx).py(isHeader ? 8 : 8)
              .when(ci > 0, (el) => el.border_l(1).border_color(gh.borderMuted))
              .child(renderInlineText(cellText, {
                gh,
                mono,
                fontSize: isHeader ? 12.5 : 13,
                lineH: 1.45,
                baseColor: isHeader ? gh.fgStrong : gh.fg,
                forceBold: isHeader,
                ctx,
                openUrl,
                idBase: `${id}-t${isHeader ? "h" : rowIdx}-${ci}`,
                align: b.aligns?.[ci] || "left",
                phraseMax: 18,
                nowrapMax: cellNowrapMax,
              }));
          }));

      const tableGrid = v_flex().w(totalW).flex_none().bg(gh.canvas)
        .child(renderRow(b.headers, 0, true))
        .children(drawNear(below(at, 36), b.rows, {
          key: (_row, ri) => `${id}-r${ri}`, guess: () => 40, draw: (row, ri) => renderRow(row, ri, false),
        }));

      const viewW = Math.max(240, contentW - 2);
      const maxScroll = needsScroll ? Math.max(0, totalW - viewW) : 0;
      const scrollX = needsScroll ? Math.max(0, Math.min(maxScroll, tableScrollX?.get(id) ?? 0)) : 0;
      const trackPad = 4;
      const trackW = Math.max(60, viewW - trackPad * 2);
      const thumbW = needsScroll ? Math.max(36, Math.min(trackW, Math.round(trackW * (viewW / Math.max(1, totalW))))) : trackW;
      const thumbMaxLeft = Math.max(1, trackW - thumbW);
      const thumbLeft = maxScroll > 0 ? Math.round((scrollX / maxScroll) * thumbMaxLeft) : 0;
      const canLeft = scrollX > 0;
      const canRight = scrollX < maxScroll;
      const scrollStep = Math.max(160, Math.round(viewW * 0.45));

      const applyTrackLocalX = (localX, cx) => {
        const pos = Math.max(0, Math.min(thumbMaxLeft, localX - trackPad - thumbW / 2));
        onSetTableScroll?.(id, (pos / thumbMaxLeft) * maxScroll, maxScroll, cx);
      };

      const isDraggingThis = Boolean(tableDrag && tableDrag.id === id);
      const isActiveDrag = Boolean(isDraggingThis && (tableDrag.mode === "track" || tableDrag.moved));

      const stepBtn = (btnId, label, enabled, delta) =>
        div().id(btnId).px(7).py(1.5).rounded(4).border_1()
          .border_color(enabled ? gh.border : borderSubtle)
          .bg(enabled ? gh.raised : gh.surface)
          .text_size(11).font_semibold()
          .text_color(enabled ? gh.fg : gh.fgSubtle)
          .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(gh.hover))
            .on_click((_e, cx) => onScrollTableBy?.(id, delta, maxScroll, cx)))
          .when(!enabled, (el) => el.opacity(0.45))
          .child(label);

      return v_flex().id(id).flex_none().w_full().gap(4)
        .when(needsScroll, (el) => el
          .on_window_mouse_move((ev, cx) => {
            if (!tableDrag || tableDrag.id !== id) return;
            if (ev.pressed_button !== "left") { onEndTableDrag?.(cx); return; }
            const ptrX = (ev.position?.x ?? 0) / zoom;
            if (tableDrag.mode === "content") {
              const dx = ptrX - tableDrag.startX;
              if (!tableDrag.moved && Math.abs(dx) < 4) return;
              if (!tableDrag.moved) tableDrag.moved = true;
              onSetTableScroll?.(id, tableDrag.startScroll - dx, maxScroll, cx);
            } else if (tableDrag.mode === "track") {
              applyTrackLocalX(ptrX - tableDrag.trackOriginX, cx);
            }
          })
          .on_window_mouse_up("left", (_ev, cx) => { if (tableDrag?.id === id) onEndTableDrag?.(cx); }))
        .child(
          v_flex().relative()
            .when(needsScroll, (el) => el.w_full())
            .when(!needsScroll, (el) => el.w(totalW + 2).max_w_full())
            .rounded(6).border_1().border_color(gh.border).overflow_hidden().bg(gh.canvas)
            .child(
              needsScroll
                ? div().id(`${id}-vp`).w_full().overflow_hidden().bg(gh.canvas)
                    .when(isActiveDrag, (x) => x.cursor_grabbing())
                    .on_scroll_wheel((ev, cx) => {
                      const dxRaw = ev.delta_lines?.x ? ev.delta_lines.x * 48 : (ev.delta?.x ?? 0);
                      const dyRaw = ev.delta_lines?.y ? ev.delta_lines.y * 56 : (ev.delta?.y ?? 0);
                      if (Math.abs(dxRaw) > 0.5) {
                        cx.stop_propagation();
                        onScrollTableBy?.(id, -dxRaw, maxScroll, cx);
                      } else if (ev.modifiers?.shift && Math.abs(dyRaw) > 0.5) {
                        cx.stop_propagation();
                        onScrollTableBy?.(id, -dyRaw, maxScroll, cx);
                      }
                    })
                    .on_mouse_down("left", (ev) => {
                      onStartTableDrag?.({ id, mode: "content", moved: false, startX: (ev.position?.x ?? 0) / zoom, startScroll: scrollX });
                    })
                    .child(div().w(totalW).flex_none().ml(-scrollX).child(tableGrid))
                : tableGrid
            )
            .when(needsScroll, (el) => el.child(
              div().id(`${id}-track`).w_full().h(14).px(trackPad).py(3)
                .bg(gh.surface).border_t(1).border_color(borderSubtle)
                .cursor_pointer()
                .on_mouse_down("left", (ev, cx) => {
                  cx.stop_propagation();
                  const posX = (ev.position?.x ?? 0) / zoom;
                  const localX = ev.local_position ? ev.local_position.x / zoom : 0;
                  const trackOriginX = posX - localX;
                  onStartTableDrag?.({ id, mode: "track", moved: true, trackOriginX }, cx);
                  applyTrackLocalX(localX, cx);
                })
                .child(
                  div().h(8).w(thumbW).ml(thumbLeft).rounded(4)
                    .bg(isDraggingThis && tableDrag.mode === "track" ? gh.fgMuted : gh.border)
                    .hover((s) => s.bg(gh.fgMuted))
                )
            ))
            .when(isActiveDrag, (el) => el.child(
              div().id(`${id}-drag-shield`).absolute().inset_0().cursor_grabbing()
                .on_click((_e, cx) => cx.stop_propagation())
            ))
        )
        .child(
          h_flex().w_full().gap(6).items_center()
            .when(needsScroll, (el) => el
              .child(stepBtn(`${id}-sl`, "◀", canLeft, -scrollStep))
              .child(stepBtn(`${id}-sr`, "▶", canRight, scrollStep))
              .child(div().text_size(11).text_color(gh.fgSubtle).child("Shift+Scroll or drag bar")))
            .child(div().flex_1())
            .child(
              h_flex().id(tblCopyId).px(7).py(2).gap(4).items_center().rounded(4)
                .cursor_pointer().hover((s) => s.bg(gh.hover))
                .text_size(11).text_color(isCopied ? gh.openIcon : gh.fgSubtle)
                .tooltip("Copy table as Markdown")
                .on_click((_e, cx) => onCopyCode?.(tblCopyId, serializeTableMarkdown(b.headers, b.aligns, b.rows), cx))
                .child(svg(isCopied ? ICON.check : ICON.copy).size(11.5).text_color(isCopied ? gh.openIcon : gh.fgSubtle))
                .child(isCopied ? "Copied" : "Copy table")
            )
        );
    }

    // 9. Lists (including interactive task checkboxes)
    if (b.type === "list") {
      return v_flex().id(id).flex_none().w_full().pl(6).gap(6)
        .children(drawNear(at, b.items, { gap: 6, key: (_item, li) => `${id}-li-${li}`, guess: estimateItemHeight, draw: (item, li, itemAt) => {
          const itemId = `${id}-li-${li}`;
          const isTask = item.checked !== null && item.checked !== undefined;
          const canToggle = isTask && typeof onToggleTask === "function" && item.markerOffset != null;
          let markerEl;
          if (isTask) {
            markerEl = div().id(`${itemId}-chk`).flex_none().mt(3).size(15).rounded(3).flex().items_center().justify_center()
              .border_1().border_color(item.checked ? gh.link : gh.border)
              .bg(item.checked ? gh.link : gh.canvas)
              .when(canToggle, (el) => el.cursor_pointer().hover((s) => s.border_color(gh.link))
                .tooltip(item.checked ? "Uncheck task on GitHub" : "Check task on GitHub")
                .on_click((_e, cx) => onToggleTask(item.markerOffset, !item.checked, cx)))
              .when(item.checked, (el) => el.child(svg(ICON.check).size(11).text_color("#ffffff")));
          } else if (b.ordered) {
            markerEl = div().flex_none().min_w(20).text_size(14).line_height(1.55).text_color(gh.fgMuted).child(item.marker);
          } else {
            markerEl = div().flex_none().w(14).text_size(15).line_height(1.45).text_color(gh.fg).child("•");
          }

          return v_flex().id(itemId).flex_none().w_full().gap(6)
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
                .children(renderMarkdownBlocks(item.children, { ...opts, contentW: Math.max(200, contentW - 24), scopeId: `${itemId}-s`, near: below(itemAt, 28), gap: 6 }))
            ));
        } }));
    }

    // 10. Blockquote / GitHub Alert (with Primer Octicon!)
    if (b.type === "blockquote") {
      const alertInfo = b.alert ? ALERT_META[b.alert] : null;
      const barColor = (alertInfo && gh[alertInfo.colorKey]) || gh.border;
      return v_flex().id(id).flex_none().w_full().pl(14).py(2).gap(6).border_l(3).border_color(barColor)
        .when(Boolean(alertInfo), (el) => el.child(
          h_flex().gap(7).items_center()
            .child(svg(alertInfo.icon).size(15).flex_none().text_color(barColor))
            .child(div().text_size(13.5).font_semibold().text_color(barColor).child(alertInfo.label))
        ))
        .children(renderMarkdownBlocks(b.blocks, {
          ...opts,
          contentW: Math.max(200, contentW - 18),
          scopeId: `${id}-q`,
          near: below(at, alertInfo ? 28 : 2),
          gap: 6,
        }));
    }

    // 11. GFM Footnotes section
    if (b.type === "footnotes") {
      return v_flex().id(id).flex_none().w_full().pt(10).mt(4).gap(6)
        .border_t(1).border_color(gh.borderMuted)
        .child(div().text_size(11.5).font_semibold().text_color(gh.fgMuted).child("Footnotes"))
        .children(b.items.map((fn, fi) =>
          h_flex().id(`${id}-fn-${fi}`).w_full().gap(8).items_start()
            .child(div().flex_none().min_w(20).text_size(12).font_semibold().text_color(gh.link).child(`${fn.num}.`))
            .child(v_flex().flex_1().min_w(0).gap(4).children(
              renderMarkdownBlocks(fn.blocks, { ...opts, contentW: Math.max(200, contentW - 32), scopeId: `${id}-fn${fi}`, near: below(at, 28), gap: 4 })
            ))
        ));
    }

    // 12. Standalone Media / Media Comparison Grid / Custom Blocks
    if (b.type === "media" && renderMediaBlock) return renderMediaBlock(b, idx, id);
    if (b.type === "media_grid" && renderMediaGridBlock) return renderMediaGridBlock(b, idx, id, at);
    if (opts.renderCustomBlock) {
      const custom = opts.renderCustomBlock(b, idx, id);
      if (custom) return custom;
    }

    return div();
  };

  return drawNear(near, blocks, { gap, key: (_b, idx) => `${scopeId}-b${idx}`, guess: estimateBlockHeight, draw: drawBlock });
}
