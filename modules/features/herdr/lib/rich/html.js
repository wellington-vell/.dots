// Semantic HTML parser and block converter for Herdr's file-view HTML preview.
// Turns static HTML pages (reports, docs, image comparison galleries, tables, code)
// into structured blocks rendered natively in GPUI via renderMarkdownBlocks + custom
// nav and gallery renderers.

const NAMED_ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  mdash: "—", ndash: "–", hellip: "…", copy: "©", reg: "®", trade: "™",
  times: "×", divide: "÷", plusmn: "±", deg: "°", middot: "·", bull: "•",
  laquo: "«", raquo: "»", lsaquo: "‹", rsaquo: "›",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
  larr: "←", rarr: "→", uarr: "↑", darr: "↓", harr: "↔",
  check: "✓", cross: "✗", euro: "€", pound: "£", yen: "¥", sect: "§", para: "¶",
};

export function decodeHtmlEntities(str) {
  return String(str || "").replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (full, body) => {
    if (body[0] === "#") {
      const cp = body[1] === "x" || body[1] === "X"
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
      if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) {
        try { return String.fromCodePoint(cp); } catch { return full; }
      }
      return full;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? full;
  });
}

function escapeHtmlAttr(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtmlText(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// Escapes markdown inline triggers in plain HTML text nodes so renderInlineText
// never misinterprets literal characters like *, _, `, [, $, or <.
function escapeMarkdownText(str) {
  return String(str || "").replace(/[\\`*_~[\]$<]/g, (ch) => `\\${ch}`);
}

const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

const RAW_TEXT_TAGS = new Set(["script", "style", "title", "textarea"]);

const SKIP_TAGS = new Set([
  "head", "script", "style", "noscript", "template", "title", "meta", "link", "base",
]);

const BLOCK_TAGS = new Set([
  "address", "article", "aside", "blockquote", "body", "dd", "details", "dialog",
  "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer", "form",
  "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "html", "li", "main",
  "nav", "ol", "p", "pre", "section", "summary", "table", "tbody", "td",
  "tfoot", "th", "thead", "tr", "ul",
]);

const P_CLOSERS = new Set([
  "address", "article", "aside", "blockquote", "details", "dialog", "div", "dl",
  "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4",
  "h5", "h6", "header", "hr", "li", "main", "nav", "ol", "p", "pre", "section",
  "table", "ul",
]);

const HEAD_ONLY_TAGS = new Set(["title", "meta", "link", "style", "script", "base", "noscript"]);

function parseAttrs(raw) {
  const attrs = {};
  const re = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const key = m[1].toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? "";
    attrs[key] = decodeHtmlEntities(val);
  }
  return attrs;
}

// Lightweight fault-tolerant HTML tree builder (handles omitted optional end tags
// like <meta>, <p>, <li>, <tr>, <td>, </head>, <body>).
export function parseHtmlTree(html) {
  const src = String(html || "");
  const root = { type: "root", tag: "#root", attrs: {}, children: [] };
  const stack = [root];

  const top = () => stack[stack.length - 1];
  const pushText = (text) => {
    if (!text) return;
    const parent = top();
    const last = parent.children[parent.children.length - 1];
    if (last && last.type === "text") last.text += text;
    else parent.children.push({ type: "text", text });
  };

  const closeTag = (tag) => {
    for (let k = stack.length - 1; k >= 1; k--) {
      if (stack[k].tag === tag) {
        stack.length = k;
        return;
      }
    }
  };

  const autoCloseFor = (nextTag) => {
    if (top().tag === "head" && !HEAD_ONLY_TAGS.has(nextTag)) {
      stack.pop();
    }
    if (P_CLOSERS.has(nextTag)) {
      for (let k = stack.length - 1; k >= 1; k--) {
        const t = stack[k].tag;
        if (t === "p") { stack.length = k; break; }
        if (t === "table" || t === "td" || t === "th" || t === "li" || t === "blockquote" || t === "details") break;
      }
    }
    if (nextTag === "li") {
      for (let k = stack.length - 1; k >= 1; k--) {
        const t = stack[k].tag;
        if (t === "li") { stack.length = k; break; }
        if (t === "ul" || t === "ol") break;
      }
    } else if (nextTag === "dt" || nextTag === "dd") {
      for (let k = stack.length - 1; k >= 1; k--) {
        const t = stack[k].tag;
        if (t === "dt" || t === "dd") { stack.length = k; break; }
        if (t === "dl") break;
      }
    } else if (nextTag === "td" || nextTag === "th") {
      for (let k = stack.length - 1; k >= 1; k--) {
        const t = stack[k].tag;
        if (t === "td" || t === "th") { stack.length = k; break; }
        if (t === "tr" || t === "table") break;
      }
    } else if (nextTag === "tr") {
      for (let k = stack.length - 1; k >= 1; k--) {
        const t = stack[k].tag;
        if (t === "tr" || t === "td" || t === "th") {
          stack.length = k;
          if (t === "tr") break;
        } else if (t === "table" || t === "thead" || t === "tbody" || t === "tfoot") break;
      }
    } else if (nextTag === "thead" || nextTag === "tbody" || nextTag === "tfoot") {
      for (let k = stack.length - 1; k >= 1; k--) {
        const t = stack[k].tag;
        if (t === "thead" || t === "tbody" || t === "tfoot" || t === "tr" || t === "td" || t === "th") {
          stack.length = k;
        } else if (t === "table") break;
      }
    }
  };

  let i = 0;
  const n = src.length;
  while (i < n) {
    const lt = src.indexOf("<", i);
    if (lt === -1) {
      pushText(decodeHtmlEntities(src.slice(i)));
      break;
    }
    if (lt > i) {
      pushText(decodeHtmlEntities(src.slice(i, lt)));
    }

    // Comment
    if (src.startsWith("<!--", lt)) {
      const end = src.indexOf("-->", lt + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    // DOCTYPE / declaration / processing instruction
    if (src[lt + 1] === "!" || src[lt + 1] === "?") {
      const end = src.indexOf(">", lt + 2);
      i = end === -1 ? n : end + 1;
      continue;
    }

    // Closing tag
    if (src[lt + 1] === "/") {
      const m = src.slice(lt).match(/^<\/([a-zA-Z][a-zA-Z0-9:-]*)\s*>/);
      if (m) {
        closeTag(m[1].toLowerCase());
        i = lt + m[0].length;
        continue;
      }
      pushText("<");
      i = lt + 1;
      continue;
    }

    // Opening tag (quote-aware scan for closing ">")
    const nameM = src.slice(lt + 1).match(/^([a-zA-Z][a-zA-Z0-9:-]*)/);
    if (!nameM) {
      pushText("<");
      i = lt + 1;
      continue;
    }
    const tag = nameM[1].toLowerCase();
    let j = lt + 1 + nameM[0].length;
    let quote = null;
    while (j < n) {
      const ch = src[j];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        break;
      }
      j++;
    }
    if (j >= n) {
      pushText(decodeHtmlEntities(src.slice(lt)));
      break;
    }

    let attrRaw = src.slice(lt + 1 + nameM[0].length, j);
    const selfClosing = /\/\s*$/.test(attrRaw);
    if (selfClosing) attrRaw = attrRaw.replace(/\/\s*$/, "");
    const attrs = attrRaw.trim() ? parseAttrs(attrRaw) : {};
    i = j + 1;

    autoCloseFor(tag);
    const el = { type: "element", tag, attrs, children: [] };
    top().children.push(el);

    if (RAW_TEXT_TAGS.has(tag) && !selfClosing) {
      const closeRe = new RegExp(`</${tag}\\s*>`, "i");
      const rest = src.slice(i);
      const cm = closeRe.exec(rest);
      const rawContent = cm ? rest.slice(0, cm.index) : rest;
      if (rawContent) el.children.push({ type: "text", text: tag === "title" || tag === "textarea" ? decodeHtmlEntities(rawContent) : rawContent });
      i = cm ? i + cm.index + cm[0].length : n;
      continue;
    }

    if (!VOID_TAGS.has(tag) && !selfClosing) {
      stack.push(el);
    }
  }

  return root;
}

function parseGridColsExpr(expr) {
  const s = String(expr || "").trim();
  if (!s || s === "none") return null;
  const repM = s.match(/^repeat\(\s*(\d+)\s*,/i);
  if (repM) return Math.max(1, Math.min(6, Number(repM[1])));
  if (/^repeat\(\s*auto-(?:fit|fill)\s*,/i.test(s)) return 0; // auto-fit
  // Split whitespace at top-level (outside parentheses like minmax(...))
  let count = 0;
  let depth = 0;
  let inTok = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "(") { depth++; inTok = true; }
    else if (ch === ")") { depth = Math.max(0, depth - 1); }
    else if (depth === 0 && /\s/.test(ch)) {
      if (inTok) { count++; inTok = false; }
    } else {
      inTok = true;
    }
  }
  if (inTok) count++;
  return count > 0 ? Math.min(6, count) : null;
}

// Strips @media (...) { ... } blocks so mobile narrow-screen overrides (e.g. max-width: 900px)
// don't clobber the desktop multi-column grid layout.
function stripAtBlocks(css) {
  let out = "";
  let i = 0;
  const s = String(css || "").replace(/\/\*[\s\S]*?\*\//g, "");
  while (i < s.length) {
    if (s[i] === "@") {
      const brace = s.indexOf("{", i);
      const semi = s.indexOf(";", i);
      if (semi !== -1 && (brace === -1 || semi < brace)) {
        i = semi + 1;
        continue;
      }
      if (brace !== -1) {
        let depth = 1;
        let j = brace + 1;
        while (j < s.length && depth > 0) {
          if (s[j] === "{") depth++;
          else if (s[j] === "}") depth--;
          j++;
        }
        i = j;
        continue;
      }
    }
    out += s[i++];
  }
  return out;
}

function extractCssGridHints(root) {
  const byClass = new Map();
  const byId = new Map();
  const byTag = new Map();

  const collectStyles = (node, list) => {
    if (node.type !== "element" && node.type !== "root") return;
    if (node.tag === "style") {
      list.push(node.children.map((c) => c.text || "").join(""));
      return;
    }
    for (const c of node.children) collectStyles(c, list);
  };
  const styles = [];
  collectStyles(root, styles);

  const flat = stripAtBlocks(styles.join("\n"));
  for (const m of flat.matchAll(/([^{}]+)\{([^{}]+)\}/g)) {
    const selList = m[1].split(",").map((s) => s.trim()).filter(Boolean);
    const body = m[2];
    const gtcM = body.match(/\bgrid-template-columns\s*:\s*([^;]+)/i);
    const colM = !gtcM ? body.match(/\bcolumn-count\s*:\s*(\d+)/i) : null;
    const cols = gtcM ? parseGridColsExpr(gtcM[1]) : (colM ? Math.min(6, Number(colM[1])) : null);
    if (cols === null) continue;
    for (const sel of selList) {
      const clsM = sel.match(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)$/);
      if (clsM) { byClass.set(clsM[1], cols); continue; }
      const idM = sel.match(/#([a-zA-Z_-][a-zA-Z0-9_-]*)$/);
      if (idM) { byId.set(idM[1], cols); continue; }
      const tagM = sel.match(/^([a-zA-Z][a-zA-Z0-9-]*)$/);
      if (tagM) byTag.set(tagM[1].toLowerCase(), cols);
    }
  }
  return { byClass, byId, byTag };
}

function gridColsForNode(node, hints) {
  const style = node.attrs?.style || "";
  if (style) {
    const gtcM = style.match(/\bgrid-template-columns\s*:\s*([^;]+)/i);
    if (gtcM) {
      const c = parseGridColsExpr(gtcM[1]);
      if (c !== null) return c;
    }
  }
  if (node.attrs?.id && hints.byId.has(node.attrs.id)) {
    return hints.byId.get(node.attrs.id);
  }
  const classes = String(node.attrs?.class || "").split(/\s+/).filter(Boolean);
  for (const cls of classes) {
    if (hints.byClass.has(cls)) return hints.byClass.get(cls);
  }
  if (hints.byTag.has(node.tag)) return hints.byTag.get(node.tag);
  return null;
}

function isHiddenNode(node) {
  if (!node || node.type !== "element") return false;
  if (SKIP_TAGS.has(node.tag)) return true;
  if ("hidden" in node.attrs) return true;
  if (node.tag === "dialog" && !("open" in node.attrs)) return true;
  const style = node.attrs?.style || "";
  if (/\bdisplay\s*:\s*none\b/i.test(style)) return true;
  return false;
}

function plainTextOf(node) {
  if (!node) return "";
  if (node.type === "text") return node.text;
  if (node.type !== "element" || isHiddenNode(node)) return "";
  if (node.tag === "br") return "\n";
  return node.children.map(plainTextOf).join("");
}

function serializeInline(nodes) {
  let out = "";
  for (const node of nodes ?? []) {
    if (node.type === "text") {
      out += escapeMarkdownText(node.text.replace(/\s+/g, " "));
      continue;
    }
    if (node.type !== "element" || isHiddenNode(node)) continue;
    const tag = node.tag;
    if (tag === "br") { out += "<br>"; continue; }
    if (tag === "img") continue; // images are hoisted to gallery blocks
    if (tag === "code" || tag === "tt" || tag === "samp") {
      const inner = plainTextOf(node).replace(/\s+/g, " ").trim();
      if (inner) out += `<code>${escapeHtmlText(inner)}</code>`;
      continue;
    }
    if (tag === "kbd") {
      const inner = plainTextOf(node).replace(/\s+/g, " ").trim();
      if (inner) out += `<kbd>${escapeHtmlText(inner)}</kbd>`;
      continue;
    }
    if (tag === "select") {
      const opts = (node.children ?? [])
        .filter((c) => c.type === "element" && c.tag === "option" && !isHiddenNode(c))
        .map((c) => plainTextOf(c).replace(/\s+/g, " ").trim())
        .filter(Boolean);
      if (opts.length) out += ` <code>${escapeHtmlText(opts.join(" | "))}</code> `;
      continue;
    }
    if (tag === "button") {
      const label = plainTextOf(node).replace(/\s+/g, " ").trim();
      if (label) out += ` <code>${escapeHtmlText(label)}</code> `;
      continue;
    }
    if (tag === "a") {
      const href = String(node.attrs?.href || "").trim();
      const label = plainTextOf(node).replace(/\s+/g, " ").trim();
      if (href && label) {
        out += `<a href="${escapeHtmlAttr(href)}">${escapeHtmlText(label)}</a>`;
      } else if (label) {
        out += escapeMarkdownText(label);
      }
      continue;
    }
    const inner = serializeInline(node.children);
    if (!inner.trim()) continue;
    if (tag === "b" || tag === "strong") out += `<b>${inner}</b>`;
    else if (tag === "i" || tag === "em" || tag === "cite" || tag === "var") out += `<i>${inner}</i>`;
    else if (tag === "del" || tag === "s" || tag === "strike") out += `<del>${inner}</del>`;
    else if (tag === "sup") out += `<sup>${inner}</sup>`;
    else if (tag === "sub") out += `<sub>${inner}</sub>`;
    else out += inner;
  }
  return out;
}

function cleanInline(str) {
  return String(str || "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/^(?:<br>|\s)+|(?:<br>|\s)+$/g, "")
    .trim();
}

function findFirstTag(node, tagName) {
  if (!node || node.type !== "element" || isHiddenNode(node)) return null;
  if (node.tag === tagName) return node;
  for (const c of node.children) {
    const found = findFirstTag(c, tagName);
    if (found) return found;
  }
  return null;
}

function extractFigureItem(node) {
  if (!node || node.type !== "element" || isHiddenNode(node)) return null;
  if (node.tag === "img") {
    const src = String(node.attrs?.src || "").trim();
    if (!src) return null;
    const alt = String(node.attrs?.alt || "").trim();
    const caption = String(node.attrs?.title || "").trim() || alt;
    return { src, alt, caption, href: null };
  }
  if (node.tag === "picture") {
    const img = findFirstTag(node, "img");
    if (img) return extractFigureItem(img);
    const source = findFirstTag(node, "source");
    const srcset = String(source?.attrs?.srcset || "").trim().split(/\s+/)[0]?.replace(/,+$/, "");
    return srcset ? { src: srcset, alt: "", caption: "", href: null } : null;
  }
  if (node.tag === "a") {
    const meaningful = node.children.filter((c) => !(c.type === "text" && !c.text.trim()));
    if (meaningful.length === 1) {
      const inner = extractFigureItem(meaningful[0]);
      if (inner) return { ...inner, href: node.attrs?.href || null };
    }
    return null;
  }
  if (node.tag === "figure") {
    const img = findFirstTag(node, "img");
    const pic = !img ? findFirstTag(node, "picture") : null;
    const base = img ? extractFigureItem(img) : (pic ? extractFigureItem(pic) : null);
    if (!base) return null;
    const figcap = findFirstTag(node, "figcaption");
    const capText = figcap ? plainTextOf(figcap).replace(/\s+/g, " ").trim() : "";
    const link = findFirstTag(node, "a");
    return {
      src: base.src,
      alt: base.alt,
      caption: capText || base.caption || base.alt,
      href: link?.attrs?.href || base.href || null,
    };
  }
  return null;
}

function collectImgs(node, out) {
  if (!node || node.type !== "element" || isHiddenNode(node)) return;
  const fig = extractFigureItem(node);
  if (fig) { out.push(fig); return; }
  for (const c of node.children) collectImgs(c, out);
}

function collectNavLinks(node, out) {
  if (!node || node.type !== "element" || isHiddenNode(node)) return;
  if (node.tag === "a") {
    const href = String(node.attrs?.href || "").trim();
    const label = plainTextOf(node).replace(/\s+/g, " ").trim();
    if (href && label) out.push({ label, href });
    return;
  }
  for (const c of node.children) collectNavLinks(c, out);
}

function parseHtmlTableNode(node, registerMedia) {
  const trs = [];
  const collectTr = (n) => {
    if (!n || n.type !== "element" || isHiddenNode(n)) return;
    if (n.tag === "tr") { trs.push(n); return; }
    if (n.tag === "table" && n !== node) return;
    for (const c of n.children) collectTr(c);
  };
  collectTr(node);
  if (!trs.length) return null;

  const parsedRows = [];
  let hasImages = false;
  for (const tr of trs) {
    const cells = [];
    for (const c of tr.children) {
      if (c.type !== "element" || (c.tag !== "th" && c.tag !== "td")) continue;
      const imgs = [];
      collectImgs(c, imgs);
      if (imgs.length) hasImages = true;
      const text = cleanInline(serializeInline(c.children));
      const align = (c.attrs?.align || "").toLowerCase();
      cells.push({
        isHeader: c.tag === "th",
        align: ["left", "center", "right"].includes(align) ? align : "left",
        text,
        imgs,
      });
    }
    if (cells.length) parsedRows.push(cells);
  }
  if (!parsedRows.length) return null;

  const colCount = Math.max(...parsedRows.map((r) => r.length));
  if (hasImages) {
    const firstAllHeader = parsedRows[0].every((c) => c.isHeader);
    const headers = firstAllHeader ? parsedRows[0].map((c) => plainTextOfNodeText(c.text)) : [];
    const bodyRows = firstAllHeader ? parsedRows.slice(1) : parsedRows;
    const items = [];
    for (const row of bodyRows) {
      for (let ci = 0; ci < row.length; ci++) {
        const cell = row[ci];
        for (const img of cell.imgs) {
          const cap = img.caption || plainTextOfNodeText(cell.text) || headers[ci] || "";
          const entry = { ...img, caption: cap };
          registerMedia(entry);
          items.push(entry);
        }
      }
    }
    if (items.length) {
      return { type: "html_gallery", cols: Math.max(1, Math.min(4, colCount)), items };
    }
  }

  const headers = parsedRows[0].map((c) => c.text);
  const aligns = parsedRows[0].map((c) => c.align);
  while (headers.length < colCount) { headers.push(""); aligns.push("left"); }
  const rows = parsedRows.slice(1).map((r) => {
    const vals = r.map((c) => c.text);
    while (vals.length < colCount) vals.push("");
    return vals.slice(0, colCount);
  });
  return { type: "table", headers, aligns, rows };
}

function plainTextOfNodeText(s) {
  return String(s || "").replace(/<[^>]+>/g, "").replace(/\\([\\`*_~[\]$<])/g, "$1").trim();
}

export function parseHtmlDocument(html) {
  const tree = parseHtmlTree(html);
  const hints = extractCssGridHints(tree);

  // Extract <title>
  const titleNode = findTitle(tree);
  const title = titleNode ? titleNode.children.map((c) => c.text || "").join("").replace(/\s+/g, " ").trim() : "";

  const seenMedia = new Map();
  const mediaList = [];
  const registerMedia = (item) => {
    if (!item?.src) return item;
    if (!seenMedia.has(item.src)) {
      seenMedia.set(item.src, item);
      mediaList.push(item);
    }
    return item;
  };

  let hasGallery = false;

  const convertList = (listNode) => {
    const ordered = listNode.tag === "ol";
    const start = ordered && Number(listNode.attrs?.start) > 0 ? Number(listNode.attrs.start) : 1;
    const items = [];
    let num = start;
    for (const c of listNode.children) {
      if (c.type !== "element" || c.tag !== "li" || isHiddenNode(c)) continue;
      const inlineParts = [];
      const childBlocks = [];
      for (const lc of c.children) {
        if (lc.type === "element" && (lc.tag === "ul" || lc.tag === "ol" || lc.tag === "pre" || lc.tag === "blockquote" || lc.tag === "table" || lc.tag === "figure")) {
          childBlocks.push(...convertNode(lc));
        } else {
          inlineParts.push(lc);
        }
      }
      const text = cleanInline(serializeInline(inlineParts));
      if (!text && !childBlocks.length) continue;
      items.push({
        marker: ordered ? `${num++}.` : "-",
        checked: null,
        text: text || " ",
        children: childBlocks,
      });
    }
    return items.length ? [{ type: "list", ordered, start, items }] : [];
  };

  const convertChildren = (children) => {
    const blocks = [];
    let inlineBuf = [];

    const flushInline = () => {
      if (!inlineBuf.length) return;
      const imgs = [];
      for (const n of inlineBuf) {
        if (n.type === "element") collectImgs(n, imgs);
      }
      const text = cleanInline(serializeInline(inlineBuf));
      inlineBuf = [];
      if (text) blocks.push({ type: "paragraph", text });
      if (imgs.length) {
        imgs.forEach(registerMedia);
        const cols = imgs.length >= 2 ? Math.min(2, imgs.length) : 1;
        if (cols >= 2) hasGallery = true;
        blocks.push({ type: "html_gallery", cols, items: imgs });
      }
    };

    for (const child of children ?? []) {
      if (child.type === "text") {
        if (child.text.trim() || inlineBuf.length) inlineBuf.push(child);
        continue;
      }
      if (child.type !== "element" || isHiddenNode(child)) continue;

      if (BLOCK_TAGS.has(child.tag)) {
        flushInline();
        blocks.push(...convertNode(child));
      } else {
        inlineBuf.push(child);
      }
    }
    flushInline();
    return blocks;
  };

  const convertNode = (node) => {
    if (!node || node.type !== "element" || isHiddenNode(node)) return [];
    const tag = node.tag;

    // Navigation link bar
    if (tag === "nav") {
      const links = [];
      collectNavLinks(node, links);
      if (links.length) return [{ type: "html_nav", links }];
      return convertChildren(node.children);
    }

    // Headings h1..h6
    if (/^h[1-6]$/.test(tag)) {
      const text = cleanInline(serializeInline(node.children));
      return text ? [{ type: "heading", level: Number(tag[1]), text }] : [];
    }

    if (tag === "hr") return [{ type: "hr" }];

    // Preformatted / code block
    if (tag === "pre") {
      const codeEl = findFirstTag(node, "code");
      const raw = plainTextOf(codeEl || node).replace(/^\n+|\n+$/g, "");
      if (!raw) return [];
      const cls = String((codeEl || node).attrs?.class || "");
      const langM = cls.match(/\b(?:language|lang)-([a-z0-9_+-]+)\b/i);
      return [{ type: "code", lang: langM ? langM[1].toLowerCase() : "", code: raw }];
    }

    // Blockquote
    if (tag === "blockquote") {
      const inner = convertChildren(node.children);
      return inner.length ? [{ type: "blockquote", blocks: inner }] : [];
    }

    // Collapsible <details>
    if (tag === "details") {
      const summaryEl = node.children.find((c) => c.type === "element" && c.tag === "summary");
      const summary = summaryEl ? cleanInline(serializeInline(summaryEl.children)) : "Details";
      const rest = node.children.filter((c) => c !== summaryEl);
      const inner = convertChildren(rest);
      return [{ type: "details", summary: summary || "Details", open: "open" in node.attrs, blocks: inner }];
    }

    // Lists
    if (tag === "ul" || tag === "ol") return convertList(node);

    // Definition list <dl>
    if (tag === "dl") {
      const out = [];
      for (const c of node.children) {
        if (c.type !== "element" || isHiddenNode(c)) continue;
        if (c.tag === "dt") {
          const text = cleanInline(serializeInline(c.children));
          if (text) out.push({ type: "paragraph", text: `<b>${text}</b>` });
        } else if (c.tag === "dd") {
          out.push(...convertChildren(c.children));
        }
      }
      return out;
    }

    // Table
    if (tag === "table") {
      const tbl = parseHtmlTableNode(node, registerMedia);
      if (tbl?.type === "html_gallery" && tbl.cols >= 2) hasGallery = true;
      return tbl ? [tbl] : [];
    }

    // Single figure / image
    if (tag === "figure" || tag === "picture") {
      const item = extractFigureItem(node);
      if (item) {
        registerMedia(item);
        return [{ type: "html_gallery", cols: 1, items: [item] }];
      }
      return convertChildren(node.children);
    }

    // Paragraph (may contain inline images)
    if (tag === "p") {
      const imgs = [];
      collectImgs(node, imgs);
      const text = cleanInline(serializeInline(node.children));
      const out = [];
      if (text) out.push({ type: "paragraph", text });
      if (imgs.length) {
        imgs.forEach(registerMedia);
        const cols = imgs.length >= 2 ? Math.min(2, imgs.length) : 1;
        if (cols >= 2) hasGallery = true;
        out.push({ type: "html_gallery", cols, items: imgs });
      }
      return out;
    }

    // Check if this container is a figure/image gallery grid (e.g. <div class="g"><figure>...</div>)
    const meaningful = node.children.filter((c) => {
      if (c.type === "text") return Boolean(c.text.trim());
      return c.type === "element" && !isHiddenNode(c);
    });
    if (meaningful.length > 0) {
      const figItems = meaningful.map(extractFigureItem);
      if (figItems.every(Boolean)) {
        figItems.forEach(registerMedia);
        const cssCols = gridColsForNode(node, hints);
        const cols = cssCols === 0
          ? Math.min(3, figItems.length)
          : (cssCols ?? (figItems.length >= 2 ? Math.min(2, figItems.length) : 1));
        if (cols >= 2) hasGallery = true;
        return [{ type: "html_gallery", cols, items: figItems }];
      }
    }

    return convertChildren(node.children);
  };

  // Start from <body> if present, else root children
  const body = findBody(tree);
  const blocks = convertChildren(body ? body.children : tree.children);
  const isDynamic = detectDynamicHtml(tree);
  const hasInlineSvg = hasTag(body || tree, "svg");

  return { title, blocks, mediaList, hasGallery, isDynamic, hasInlineSvg };
}

const DOM_SCRIPT_RE = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|createElement|appendChild|replaceChildren|textContent|document\.write|createRoot|ReactDOM|hydrateRoot)\b/;

function detectDynamicHtml(node) {
  if (!node) return false;
  if (node.type === "element" && node.tag === "script") {
    if (node.attrs?.src) return true;
    const code = (node.children ?? []).map((c) => c.text || "").join("");
    if (DOM_SCRIPT_RE.test(code)) return true;
  }
  for (const c of node.children ?? []) {
    if (detectDynamicHtml(c)) return true;
  }
  return false;
}

function hasTag(node, tagName) {
  if (!node) return false;
  if (node.type === "element" && !isHiddenNode(node) && node.tag === tagName) return true;
  for (const c of node.children ?? []) {
    if (hasTag(c, tagName)) return true;
  }
  return false;
}

function findTitle(node) {
  if (!node) return null;
  if (node.type === "element" && node.tag === "title") return node;
  for (const c of node.children ?? []) {
    const found = findTitle(c);
    if (found) return found;
  }
  return null;
}

function findBody(node) {
  if (!node) return null;
  if (node.type === "element" && node.tag === "body") return node;
  for (const c of node.children ?? []) {
    const found = findBody(c);
    if (found) return found;
  }
  return null;
}
