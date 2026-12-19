// Cached 24-bit syntax highlighting for fenced code blocks using `bat`.
// Returns merged per-line color spans compatible with GPUI div rendering.

import * as fs from "fs/promises";
import { exec, appHome } from "herdr";

const cache = globalThis[Symbol.for("herdr.ghHighlight.v1")] ??= new Map();
const inflight = globalThis[Symbol.for("herdr.ghHighlightPending.v1")] ??= new Map();

const LANG_MAP = {
  ts: "ts",
  typescript: "ts",
  tsx: "tsx",
  mts: "ts",
  cts: "ts",
  js: "js",
  javascript: "js",
  jsx: "jsx",
  mjs: "js",
  cjs: "js",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  shell: "bash",
  console: "bash",
  py: "python",
  python: "python",
  rs: "rust",
  rust: "rust",
  go: "go",
  golang: "go",
  nix: "nix",
  json: "json",
  jsonc: "json",
  json5: "json",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  md: "md",
  markdown: "md",
  sql: "sql",
  html: "html",
  xml: "xml",
  svg: "xml",
  css: "css",
  scss: "scss",
  diff: "diff",
  patch: "diff",
  dockerfile: "Dockerfile",
  docker: "Dockerfile",
  c: "c",
  cpp: "cpp",
  "c++": "cpp",
  h: "c",
  hpp: "cpp",
  java: "java",
  kt: "kotlin",
  kotlin: "kotlin",
  rb: "ruby",
  ruby: "ruby",
  php: "php",
  lua: "lua",
  zig: "zig",
  graphql: "graphql",
  gql: "graphql",
  prisma: "prisma",
  ini: "ini",
  env: "bash",
  dotenv: "bash",
  txt: "txt",
  text: "txt",
};

const hex2 = (n) => Math.max(0, Math.min(255, Number(n) || 0)).toString(16).padStart(2, "0");

function hashStr(str) {
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

function ansi256(n) {
  if (n < 16) {
    const base = [
      "#0d1117", "#ff7b72", "#7ee787", "#ffa657", "#79c0ff", "#d2a8ff", "#a5d6ff", "#e6edf3",
      "#8b949e", "#ff7b72", "#7ee787", "#ffa657", "#79c0ff", "#d2a8ff", "#a5d6ff", "#f0f6fc",
    ];
    return base[n] ?? "#e6edf3";
  }
  if (n < 232) {
    const i = n - 16, r = Math.floor(i / 36), g = Math.floor((i % 36) / 6), b = i % 6;
    const ch = (v) => (v === 0 ? 0 : 55 + v * 40);
    return `#${hex2(ch(r))}${hex2(ch(g))}${hex2(ch(b))}`;
  }
  const v = 8 + (n - 232) * 10;
  return `#${hex2(v)}${hex2(v)}${hex2(v)}`;
}

function parseAnsi(raw, maxLines = 600) {
  const cleaned = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  const rawLines = cleaned.split("\n");
  const slice = rawLines.length > maxLines ? rawLines.slice(0, maxLines) : rawLines;
  const sgr = /\x1b\[([0-9;]*)m/g;
  let color = null, bold = false, italic = false;

  const lines = slice.map((line) => {
    const spans = [];
    let last = 0, m;
    sgr.lastIndex = 0;
    const push = (seg) => {
      if (!seg) return;
      const prev = spans[spans.length - 1];
      if (prev && prev.color === color && prev.bold === bold && prev.italic === italic) {
        prev.text += seg;
      } else {
        spans.push({ text: seg, color, bold, italic });
      }
    };
    while ((m = sgr.exec(line)) !== null) {
      if (m.index > last) push(line.slice(last, m.index));
      const codes = m[1] ? m[1].split(";").map(Number) : [0];
      for (let i = 0; i < codes.length; i++) {
        const c = codes[i];
        if (c === 0) { color = null; bold = false; italic = false; }
        else if (c === 1) bold = true;
        else if (c === 3) italic = true;
        else if (c === 22) bold = false;
        else if (c === 23) italic = false;
        else if (c === 39) color = null;
        else if (c === 38 && codes[i + 1] === 2 && i + 4 < codes.length) {
          color = `#${hex2(codes[i + 2])}${hex2(codes[i + 3])}${hex2(codes[i + 4])}`;
          i += 4;
        } else if (c === 38 && codes[i + 1] === 5 && i + 2 < codes.length) {
          color = ansi256(codes[i + 2]);
          i += 2;
        }
      }
      last = sgr.lastIndex;
    }
    if (last < line.length) push(line.slice(last));
    return spans;
  });

  return { lines, totalLines: rawLines.length, truncated: rawLines.length > maxLines };
}

export function normalizeLang(raw) {
  const token = String(raw || "").trim().toLowerCase().split(/[\s,{]/)[0];
  if (!token) return "";
  return LANG_MAP[token] ?? token;
}

export function highlightKey(code, lang, batTheme) {
  const l = normalizeLang(lang) || "txt";
  return `${batTheme}:${l}:${hashStr(code)}`;
}

export function getCachedHighlight(code, lang, batTheme) {
  return cache.get(highlightKey(code, lang, batTheme)) ?? null;
}

export async function highlightCode(code, lang, batTheme) {
  const norm = normalizeLang(lang);
  const key = highlightKey(code, lang, batTheme);
  if (cache.has(key)) return cache.get(key);
  if (!norm || norm === "txt" || !code) return null;
  if (inflight.has(key)) return inflight.get(key);

  const p = (async () => {
    try {
      let r;
      if (code.length <= 32_000) {
        r = await exec("sh", [
          "-c",
          'printf "%s" "$1" | COLORTERM=truecolor bat --color=always --style=plain --paging=never --tabs=2 --theme "$2" --language "$3" -',
          "hi",
          code,
          batTheme,
          norm,
        ], { timeout: 8_000 });
      } else {
        const dir = `${appHome()}/data/cc-gh-media`;
        await fs.mkdir(dir, { recursive: true });
        const tmp = `${dir}/hi-${hashStr(key)}.tmp`;
        await fs.writeFile(tmp, code, "utf8");
        try {
          r = await exec("env", [
            "COLORTERM=truecolor",
            "bat",
            "--color=always",
            "--style=plain",
            "--paging=never",
            "--tabs=2",
            "--theme", batTheme,
            "--language", norm,
            "--", tmp,
          ], { timeout: 10_000 });
        } finally {
          await fs.unlink(tmp).catch(() => {});
        }
      }
      if (!r || r.code !== 0 || !r.stdout) return null;
      const parsed = parseAnsi(r.stdout);
      cache.set(key, parsed);
      return parsed;
    } catch {
      return null;
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, p);
  return p;
}
