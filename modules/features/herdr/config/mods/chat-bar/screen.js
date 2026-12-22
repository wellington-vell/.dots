// Terminal screen parser for chat-bar (`hc read --json` text).
// Extracts active questions + numbered choices for blocked agents,
// and a concise final-reply summary for finished (done) agents.

const RULE = /^[\s─━═╌┄┈┅┉\-_╭╮╰╯┌┐└┘]+$/;
const STATUS_RULE = /^\s*[─━═]{8,}.*[─━═]{2,}\s*$/;
const OPTION = /^(?:[❯›>▶▸→]\s*)?(\d)[.)]\s+(.+)$/;
const CHECKBOX = /^(?:\[( |x|X|✓|✔)\]|([☐□◻☑☒]))\s+/;
const WRITE_IN_OPEN = /^\s*Your answer:/i;

const clean = (l) =>
  l.replace(/\u00a0/g, " ")
    .replace(/^\s*[│┃║]\s?/, "")
    .replace(/\s*[│┃║]\s*$/, "")
    .replace(/\s+$/, "");

const isRule = (l) => {
  const t = l.trim();
  return (t.length >= 3 && RULE.test(t)) || STATUS_RULE.test(t);
};

// Agent TUI chrome lines that shouldn't appear in notification summaries.
const CHROME = /\(ctrl\+o to expand\)/i;
const STATUS_LINE = /^\s*(?:[○●▸▹⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣟⣯⣷⣾⣽⣻⢿⡿]\s*(?:Thought for|Ran |Explored |Edited |Read |Wrote |Searched |Thinking|Updated |Created |Deleted )|└\s*Tip:|⎿\s*Tip:|esc to cancel|shift\+tab|ctrl\+)/i;
const PROMPT_ONLY = /^\s*[>❯›]\s*$/;
const USER_PROMPT = /^\s*[>❯]\s+\S/;

// AskUserQuestion's header line: "◻ Import cache", or "←  ☒ Storage  ☐ Tests  ✔ Submit  →".
const HEADER = /^(?:←\s*)?[☐◻□☒✔]\s/;
const headerOf = (l) => l.trim().match(/[☐◻□]\s+(.+?)(?=\s{2,}|\s*[☒✔→]|$)/)?.[1];
// Antigravity's ask_question header: "Question 1/1: <question text>".
const AGY_Q = /^Question\s+(\d+\/\d+):\s*(.*)$/i;
// Options that only open the agent's own free input: the inline reply field already handles that.
const FREE = /^(?:type something\.?|chat about this|write-in(?:\.\.\.|…)?|other(?:\.\.\.|…)?)$/i;
// Explicit submit/advance choice shown at the bottom of multi-select prompts (e.g. Claude Code).
const SUBMIT = /^(?:submit(?:\s+all|\s+answers)?|next|continue|done)$/i;

const option = (key, rawText) => {
  let text = rawText;
  let checked;
  const cb = text.match(CHECKBOX);
  if (cb) {
    const mark = cb[1] ?? cb[2];
    checked = mark !== " " && mark !== "☐" && mark !== "□" && mark !== "◻";
    text = text.slice(cb[0].length).trim();
  }
  const label = text.replace(/^\(recommended\)\s*/i, "").replace(/\s*\(recommended\)$/i, "").trim();
  const recommended = label !== text;
  const free = FREE.test(label);
  return {
    key,
    label,
    ...(checked !== undefined && { checked }),
    ...(recommended && { recommended: true }),
    ...(free && { free: true }),
    ...(checked === undefined && !free && SUBMIT.test(label) && { _submit: true }),
  };
};

function tail(lines, max) {
  const out = [];
  for (const l of lines) {
    if (isRule(l)) continue;
    if (!l.trim() && (!out.length || !out[out.length - 1].trim())) continue;
    out.push(l);
  }
  while (out.length && !out[out.length - 1].trim()) out.pop();
  const kept = out.slice(-max);
  while (kept.length && !kept[0].trim()) kept.shift();
  const indent = Math.min(...kept.filter((l) => l.trim()).map((l) => l.match(/^ */)[0].length));
  return kept.map((l) => l.slice(Number.isFinite(indent) ? indent : 0));
}

// Claude Code's permission headers and what the card asks for each.
const HEADERS = {
  "Bash command": "Run this command?",
  "Edit file": "Edit this file?",
  "Create file": "Create this file?",
  "Write file": "Write this file?",
  "Read file": "Read this file?",
  "Fetch": "Fetch this page?",
  "Web search": "Search the web?",
  "Tool use": "Use this tool?",
};
const PLAN = /keep planning|auto-accept|manually approve/i;

const cap = (ls) => (ls.length > 4 ? [...ls.slice(0, 4), "…"] : ls).join("\n");

export function cardFor(above, options) {
  const lines = above.map((l) => l.trim());
  const qi = lines.findLastIndex((l) => l);
  const question = lines[qi] ?? "";
  if (/would you like to proceed\?/i.test(question) || options.some((o) => PLAN.test(o.label))) {
    const head = lines.slice(0, qi).findLast((l) => /^#{1,3}\s/.test(l));
    return { kind: "plan", title: "Approve the plan?", snippet: head ? head.replace(/^#+\s*/, "") : null, note: null };
  }
  if (!/^(do you want|allow|would you like)/i.test(question) || !/^yes\b/i.test(options[0]?.label ?? "")) return null;
  const hi = lines.slice(0, qi).findLastIndex((l) => l in HEADERS);
  const file = question.match(/(?:make this edit to|create|write to|read) (.+?)\?$/i)?.[1];
  if (hi < 0) return { kind: "permission", title: question, snippet: file ?? null, note: null };
  const groups = [[]];
  for (const l of lines.slice(hi + 1, qi)) {
    if (!l || isRule(l)) { if (groups.at(-1).length) groups.push([]); continue; }
    groups.at(-1).push(l);
  }
  const [first = [], second] = groups.filter((g) => g.length);
  const title = HEADERS[lines[hi]];
  if (file) return { kind: "permission", title, snippet: first[0] ?? file, note: null };
  if (first.length === 1 && second?.length && lines[hi] === "Bash command") {
    return { kind: "permission", title, snippet: cap(second), note: first[0] };
  }
  if (first.length < 2) return { kind: "permission", title, snippet: first[0] ?? null, note: null };
  return { kind: "permission", title, snippet: cap(first.slice(0, -1)), note: first.at(-1) };
}

function cutInputBox(lines) {
  const start = Math.max(0, lines.length - 14);
  const rules = [];
  for (let i = start; i < lines.length; i++) {
    if (isRule(lines[i])) rules.push(i);
  }
  if (rules.length >= 2) return rules[rules.length - 2];
  for (let i = lines.length - 1; i >= start; i--) {
    if (PROMPT_ONLY.test(lines[i])) {
      return i > 0 && isRule(lines[i - 1]) ? i - 1 : i;
    }
  }
  return rules.length === 1 && rules[0] >= lines.length - 5 ? rules[0] : lines.length;
}

export function parseScreen(text, max = 12) {
  const lines = (text ?? "").split("\n").map(clean).filter((l) => !CHROME.test(l));
  let end = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (OPTION.test(lines[i].trim())) { end = i; break; }
  }
  if (end >= 0) {
    const options = [];
    let start = end;
    const indentOf = (l) => l.match(/^ */)[0].length;
    const optIndent = indentOf(lines[end].replace(/^(\s*)[❯›>▶▸→]\s*/, "$1"));
    for (let i = end; i >= 0; i--) {
      const m = lines[i].trim().match(OPTION);
      if (m) { options.unshift(option(m[1], m[2].trim())); start = i; }
      else if (lines[i].trim() && !isRule(lines[i]) && indentOf(lines[i]) <= optIndent) break;
    }
    if (options[0]?.key === "1") {
      const multi = options.some((o) => typeof o.checked === "boolean");
      const finalOptions = options.map(({ _submit, ...o }) => (multi && _submit ? { ...o, submit: true } : o));
      const writeInOpen = lines.slice(start).some((l) => WRITE_IN_OPEN.test(l));
      const flags = { ...(multi && { multi: true }), ...(writeInOpen && { writeInOpen: true }) };
      const above = lines.slice(0, start);
      const card = cardFor(above, finalOptions);
      const agyIdx = above.findLastIndex((l) => AGY_Q.test(l.trim()));
      if (agyIdx >= 0) {
        const m = above[agyIdx].trim().match(AGY_Q);
        const qHead = m[2].replace(/\s*[·•]\s*esc to (?:discard|cancel|skip).*$/i, "").trim();
        const qLines = [qHead, ...above.slice(agyIdx + 1)].filter((l) => l.trim());
        return { header: `Question ${m[1]}`, lines: tail(qLines, 40), options: finalOptions, ...flags, ...(card && { card }) };
      }
      const hi = above.findLastIndex((l) => HEADER.test(l.trim()));
      const header = hi >= 0 ? headerOf(above[hi]) : undefined;
      if (header) return { header, lines: tail(above.slice(hi + 1), 40), options: finalOptions, ...flags, ...(card && { card }) };
      return { lines: tail(above, Math.max(4, max - finalOptions.length)), options: finalOptions, ...flags, ...(card && { card }) };
    }
  }
  const cut = cutInputBox(lines);
  const body = lines.slice(0, cut).filter((l) => !STATUS_LINE.test(l) && !PROMPT_ONLY.test(l));
  return { lines: tail(body, max), options: [] };
}

// Concise summary of the agent's last message when status === "done".
export function parseDoneScreen(text, maxChars = 220) {
  const raw = (text ?? "").split("\n").map(clean);
  const cut = cutInputBox(raw);
  const slice = raw.slice(0, cut);
  const collected = [];
  for (let i = slice.length - 1; i >= 0; i--) {
    const l = slice[i];
    const tr = l.trim();
    if (!tr) {
      if (collected.length) collected.unshift("");
      continue;
    }
    if (CHROME.test(l) || STATUS_LINE.test(l) || PROMPT_ONLY.test(l)) {
      if (collected.some((x) => x.trim())) break;
      continue;
    }
    if (/^(?:Tip|Note|Important|Warning|Caution)$/i.test(tr)) continue;
    if (USER_PROMPT.test(l) || isRule(l)) {
      if (collected.some((x) => x.trim())) break;
      continue;
    }
    collected.unshift(l);
    if (collected.length >= 24) break;
  }
  const paras = paragraphs(tail(collected, 16))
    .map((p) => p.replace(/^\s*(?:[-*•⏺]|#{1,3})\s+/, "").trim())
    .filter((p) => p && !/^(?:Tip|Note|Important|Warning)$/i.test(p));
  const joined = paras.join(" ").replace(/\s+/g, " ").trim();
  if (!joined) return { summary: "", lines: [], options: [] };
  const last = paras.at(-1) ?? "";
  const asksQuestion = /\?\s*$/.test(last);
  const source = asksQuestion && joined.length > maxChars ? last.replace(/\s+/g, " ").trim() : joined;
  const flags = asksQuestion ? { asksQuestion: true } : {};
  if (source.length <= maxChars) return { summary: source, lines: paras, options: [], ...flags };
  const clipped = source.slice(0, maxChars).replace(/\s+\S*$/, "").trim();
  return { summary: `${clipped || source.slice(0, maxChars)}…`, lines: paras, options: [], ...flags };
}

export function nextScreen(cached, read) {
  const what = (s) => JSON.stringify([
    s.header ?? null,
    s.summary ?? null,
    s.lines,
    s.options,
    s.card ?? null,
    Boolean(s.multi),
    Boolean(s.writeInOpen),
    Boolean(s.asksQuestion),
  ]);
  if (read.error || (!read.lines.length && !read.options.length && !read.summary) || what(read) === what(cached)) return cached;
  return read;
}

export const codey = (l) => /^\s{2,}\S/.test(l) || /^\$ /.test(l.trim()) || /^[^\s]*[/\\][^\s]*$/.test(l.trim());

export function paragraphs(lines) {
  const out = [];
  for (const l of lines) {
    const prev = out.at(-1);
    if (prev?.trim() && l.trim() && !codey(prev) && !codey(l) && !/^\s*(?:[-*•⏺⎿✻]|\d+[.)])\s/.test(l)) {
      out[out.length - 1] = `${prev} ${l.trim()}`;
    } else {
      out.push(l);
    }
  }
  return out;
}
