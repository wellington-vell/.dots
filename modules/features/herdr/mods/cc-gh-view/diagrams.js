// Mermaid diagram renderer (cached SVG via local mmdc or mermaid.ink) and pure-JS LaTeX math formatter.

import * as fs from "fs/promises";
import { exec, appHome } from "herdr";

const mermaidCache = globalThis[Symbol.for("herdr.ghMermaidCache.v1")] ??= new Map();
const mermaidInFlight = globalThis[Symbol.for("herdr.ghMermaidFlight.v1")] ??= new Map();

function hashStr(s) {
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

async function pathExists(p) {
  try {
    if (typeof fs.exists === "function") return Boolean(await fs.exists(p));
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

export function mermaidKey(code, isLight) {
  return `mmd-${isLight ? "light" : "dark"}-${hashStr(String(code || "").trim())}`;
}

export function getCachedMermaid(code, isLight) {
  return mermaidCache.get(mermaidKey(code, isLight)) ?? null;
}

function parseSvgDims(svgText) {
  const vb = svgText.match(/viewBox=["'][\d.\s-]+?\s+([\d.]+)\s+([\d.]+)["']/i);
  if (vb) {
    const w = Math.round(Number(vb[1])) || 0;
    const h = Math.round(Number(vb[2])) || 0;
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  const wm = svgText.match(/\bwidth=["']([\d.]+)/i);
  const hm = svgText.match(/\bheight=["']([\d.]+)/i);
  return {
    width: Math.max(200, Math.round(Number(wm?.[1]) || 720)),
    height: Math.max(120, Math.round(Number(hm?.[1]) || 360)),
  };
}

// Base64URL encoding for mermaid.ink without relying on Node Buffer.
const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
function toBase64Url(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    let cp = str.codePointAt(i);
    if (cp > 0xffff) i++;
    if (cp < 0x80) bytes.push(cp);
    else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64_CHARS[a >> 2];
    out += B64_CHARS[((a & 3) << 4) | (b >> 4)];
    if (i + 1 < bytes.length) out += B64_CHARS[((b & 15) << 2) | (c >> 6)];
    if (i + 2 < bytes.length) out += B64_CHARS[c & 63];
  }
  return out;
}

export async function renderMermaidDiagram(code, isLight) {
  const src = String(code || "").trim();
  if (!src) return null;
  const key = mermaidKey(src, isLight);
  if (mermaidCache.has(key)) return mermaidCache.get(key);
  if (mermaidInFlight.has(key)) return mermaidInFlight.get(key);

  const dir = `${appHome()}/data/cc-gh-media`;
  const relDir = "data/cc-gh-media";
  const svgPath = `${dir}/${key}.svg`;
  const relPath = `${relDir}/${key}.svg`;

  const job = (async () => {
    try {
      if (await pathExists(svgPath)) {
        const text = await fs.readFile(svgPath, "utf8");
        if (text.includes("<svg")) {
          const dims = parseSvgDims(text);
          const res = { status: "ready", relPath, absPath: svgPath, ...dims };
          mermaidCache.set(key, res);
          return res;
        }
      }

      await fs.mkdir(dir, { recursive: true });
      const tmpPath = `${dir}/${key}.tmp.svg`;

      // Try mermaid.ink SVG endpoint (respects dark/default theme).
      const payload = JSON.stringify({
        code: src,
        mermaid: { theme: isLight ? "default" : "dark" },
      });
      const encoded = toBase64Url(payload);
      const url = `https://mermaid.ink/svg/${encoded}?bgColor=${isLight ? "ffffff" : "0d1117"}`;

      const dl = await exec("curl", [
        "-fsSL", "--max-time", "20", "--max-filesize", "5242880",
        "-o", tmpPath, url,
      ], { timeout: 22_000 }).catch(() => null);

      if (dl?.code === 0 && await pathExists(tmpPath)) {
        const text = await fs.readFile(tmpPath, "utf8").catch(() => "");
        if (text.includes("<svg")) {
          await exec("mv", ["-f", tmpPath, svgPath]).catch(() => {});
          const dims = parseSvgDims(text);
          const res = { status: "ready", relPath, absPath: svgPath, ...dims };
          mermaidCache.set(key, res);
          return res;
        }
      }
      await exec("rm", ["-f", tmpPath]).catch(() => {});
      const errRes = { status: "error", error: "Could not render Mermaid diagram" };
      mermaidCache.set(key, errRes);
      return errRes;
    } catch (e) {
      const errRes = { status: "error", error: String(e?.message ?? e).slice(0, 100) };
      mermaidCache.set(key, errRes);
      return errRes;
    } finally {
      mermaidInFlight.delete(key);
    }
  })();

  mermaidInFlight.set(key, job);
  return job;
}

// ---------------------------------------------------------------------------
// Pure-JS LaTeX Math -> Unicode formatter (instant, zero external deps)
// ---------------------------------------------------------------------------

const LATEX_SYMBOLS = {
  // Greek lowercase
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε",
  zeta: "ζ", eta: "η", theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ",
  lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π", varpi: "ϖ", rho: "ρ",
  sigma: "σ", varsigma: "ς", tau: "τ", upsilon: "υ", phi: "φ", varphi: "ϕ",
  chi: "χ", psi: "ψ", omega: "ω",
  // Greek uppercase
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π",
  Sigma: "Σ", Upsilon: "Υ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
  // Operators & relations
  times: "×", cdot: "·", div: "÷", pm: "±", mp: "∓", ast: "∗", star: "⋆", circ: "∘", bullet: "•",
  le: "≤", leq: "≤", ge: "≥", geq: "≥", ne: "≠", neq: "≠", approx: "≈", equiv: "≡",
  sim: "∼", simeq: "≃", cong: "≅", propto: "∝", ll: "≪", gg: "≫",
  in: "∈", notin: "∉", ni: "∋", subset: "⊂", supset: "⊃", subseteq: "⊆", supseteq: "⊇",
  cup: "∪", cap: "∩", setminus: "∖", emptyset: "∅", varnothing: "∅",
  land: "∧", lor: "∨", lnot: "¬", neg: "¬", forall: "∀", exists: "∃", nexists: "∄",
  therefore: "∴", because: "∵", implies: "⟹", iff: "⟺",
  to: "→", rightarrow: "→", leftarrow: "←", leftrightarrow: "↔", mapsto: "↦",
  Rightarrow: "⇒", Leftarrow: "⇐", Leftrightarrow: "⇔", uparrow: "↑", downarrow: "↓",
  sum: "∑", prod: "∏", coprod: "∐", int: "∫", iint: "∬", iiint: "∭", oint: "∮",
  partial: "∂", nabla: "∇", infty: "∞", aleph: "ℵ", hbar: "ℏ", ell: "ℓ",
  Re: "ℜ", Im: "ℑ", wp: "℘", angle: "∠", perp: "⊥", parallel: "∥", degree: "°",
  dots: "…", ldots: "…", cdots: "⋯", vdots: "⋮", ddots: "⋱",
  langle: "⟨", rangle: "⟩", lfloor: "⌊", rfloor: "⌋", lceil: "⌈", rceil: "⌉",
  mid: "∣", quad: "  ", qquad: "    ",
};

const SUP_MAP = {
  "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹",
  "+": "⁺", "-": "⁻", "=": "⁼", "(": "⁽", ")": "⁾",
  a: "ᵃ", b: "ᵇ", c: "ᶜ", d: "ᵈ", e: "ᵉ", f: "ᶠ", g: "ᵍ", h: "ʰ", i: "ⁱ", j: "ʲ", k: "ᵏ",
  l: "ˡ", m: "ᵐ", n: "ⁿ", o: "ᵒ", p: "ᵖ", r: "ʳ", s: "ˢ", t: "ᵗ", u: "ᵘ", v: "ᵛ", w: "ʷ",
  x: "ˣ", y: "ʸ", z: "ᶻ", T: "ᵀ",
};

const SUB_MAP = {
  "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄", "5": "₅", "6": "₆", "7": "₇", "8": "₈", "9": "₉",
  "+": "₊", "-": "₋", "=": "₌", "(": "₍", ")": "₎",
  a: "ₐ", e: "ₑ", h: "ₕ", i: "ᵢ", j: "ⱼ", k: "ₖ", l: "ₗ", m: "ₘ", n: "ₙ",
  o: "ₒ", p: "ₚ", r: "ᵣ", s: "ₛ", t: "ₜ", u: "ᵤ", v: "ᵥ", x: "ₓ",
};

function readBraceGroup(str, start) {
  if (str[start] !== "{") return null;
  let depth = 0;
  for (let i = start; i < str.length; i++) {
    if (str[i] === "\\" && i + 1 < str.length) { i++; continue; }
    if (str[i] === "{") depth++;
    else if (str[i] === "}") {
      depth--;
      if (depth === 0) return { content: str.slice(start + 1, i), end: i + 1 };
    }
  }
  return null;
}

function mapScript(str, table, fallbackPrefix) {
  const clean = str.trim();
  if (!clean) return "";
  let mapped = "";
  for (const ch of clean) {
    if (table[ch]) mapped += table[ch];
    else return `${fallbackPrefix}(${clean})`;
  }
  return mapped;
}

export function formatLatexMath(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";

  // Strip sizing/layout commands that don't affect Unicode math text.
  s = s.replace(/\\(?:left|right|big|Big|bigg|Bigg|displaystyle|textstyle)\b/g, "");
  s = s.replace(/\\,|\\;|\\:|\\!/g, " ");
  s = s.replace(/\\\\/g, "\n");

  // Resolve \frac{a}{b}, \sqrt{x}, \text{...}, \mathrm{...}, etc. iteratively.
  const replaceCmd2 = (str, cmd, fn) => {
    const token = `\\${cmd}`;
    let out = "";
    let i = 0;
    while (i < str.length) {
      const at = str.indexOf(token, i);
      if (at === -1) { out += str.slice(i); break; }
      const afterCmd = at + token.length;
      if (/[a-zA-Z]/.test(str[afterCmd] || "")) {
        out += str.slice(i, afterCmd);
        i = afterCmd;
        continue;
      }
      out += str.slice(i, at);
      let p = afterCmd;
      while (str[p] === " ") p++;
      const g1 = readBraceGroup(str, p);
      if (!g1) { out += token; i = afterCmd; continue; }
      p = g1.end;
      while (str[p] === " ") p++;
      const g2 = readBraceGroup(str, p);
      if (!g2) { out += token; i = afterCmd; continue; }
      out += fn(formatLatexMath(g1.content), formatLatexMath(g2.content));
      i = g2.end;
    }
    return out;
  };

  const replaceCmd1 = (str, cmd, fn) => {
    const token = `\\${cmd}`;
    let out = "";
    let i = 0;
    while (i < str.length) {
      const at = str.indexOf(token, i);
      if (at === -1) { out += str.slice(i); break; }
      const afterCmd = at + token.length;
      if (/[a-zA-Z]/.test(str[afterCmd] || "")) {
        out += str.slice(i, afterCmd);
        i = afterCmd;
        continue;
      }
      out += str.slice(i, at);
      let p = afterCmd;
      while (str[p] === " ") p++;
      // Optional [n] for \sqrt[n]{x}
      let opt = "";
      if (cmd === "sqrt" && str[p] === "[") {
        const close = str.indexOf("]", p + 1);
        if (close !== -1) { opt = str.slice(p + 1, close); p = close + 1; while (str[p] === " ") p++; }
      }
      const g1 = readBraceGroup(str, p);
      if (!g1) { out += token; i = afterCmd; continue; }
      out += fn(formatLatexMath(g1.content), opt);
      i = g1.end;
    }
    return out;
  };

  s = replaceCmd2(s, "frac", (a, b) => {
    const aa = a.length > 2 && /[+\-\s]/.test(a) ? `(${a})` : a;
    const bb = b.length > 2 && /[+\-\s]/.test(b) ? `(${b})` : b;
    return `${aa}/${bb}`;
  });
  s = replaceCmd2(s, "dfrac", (a, b) => `(${a})/(${b})`);
  s = replaceCmd2(s, "binom", (a, b) => `C(${a}, ${b})`);
  s = replaceCmd1(s, "sqrt", (a, opt) => `${opt ? mapScript(opt, SUP_MAP, "^") : ""}√(${a})`);
  for (const textCmd of ["text", "textrm", "mathrm", "mathbf", "mathit", "mathsf", "mathtt", "mathbb", "mathcal", "operatorname", "boldsymbol"]) {
    s = replaceCmd1(s, textCmd, (a) => a);
  }
  s = replaceCmd1(s, "hat", (a) => `${a}\u0302`);
  s = replaceCmd1(s, "bar", (a) => `${a}\u0304`);
  s = replaceCmd1(s, "overline", (a) => `${a}\u0304`);
  s = replaceCmd1(s, "vec", (a) => `${a}\u20D7`);

  // Replace \symbol macros.
  s = s.replace(/\\([a-zA-Z]+)/g, (full, name) => {
    if (LATEX_SYMBOLS[name]) return LATEX_SYMBOLS[name];
    // Common math functions stay readable without backslash: \sin, \cos, \log, \lim, \max, \min, \exp, \det, \arg
    if (/^(?:sin|cos|tan|cot|sec|csc|arcsin|arccos|arctan|sinh|cosh|tanh|log|ln|lg|exp|lim|sup|inf|max|min|arg|deg|det|dim|gcd|hom|ker|Pr|mod)$/.test(name)) {
      return name;
    }
    return full;
  });

  // Escaped braces / percent / spaces.
  s = s.replace(/\\([{}_%$&#])/g, "$1");

  // Superscripts & subscripts: ^{...}, _{...}, ^x, _x
  let res = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if ((ch === "^" || ch === "_") && i + 1 < s.length) {
      const table = ch === "^" ? SUP_MAP : SUB_MAP;
      if (s[i + 1] === "{") {
        const g = readBraceGroup(s, i + 1);
        if (g) {
          res += mapScript(g.content, table, ch);
          i = g.end - 1;
          continue;
        }
      } else if (!/\s/.test(s[i + 1])) {
        res += mapScript(s[i + 1], table, ch);
        i++;
        continue;
      }
    }
    res += ch;
  }

  return res.replace(/[ \t]+/g, " ").trim();
}
