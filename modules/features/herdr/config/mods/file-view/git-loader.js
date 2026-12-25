// Part of the viewer (main.js): reading a file, a diff or a commit into rows, and staging it.

import { EditorState } from "gpui-base";
import { theme, exec, readTextFile } from "herdr";
import { isLightTheme } from "./lib/material-icons/icons.js";
import { execGh } from "./lib/gh-client.js";
import { GIT_READ_SH, GIT_READ } from "./lib/git.js";
import { parseAnsi } from "./lib/rich/highlight.js";
import { isMarkdownPath, isSvgPath, under, isRasterImagePath, isHtmlPath } from "./files.js";

const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", cjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
const countLines = (text) => text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));
const BASE16 = ["#1e1e2e","#f38ba8","#a6e3a1","#f9e2af","#89b4fa","#cba6f7","#94e2d5","#bac2de","#585b70","#f38ba8","#a6e3a1","#f9e2af","#89b4fa","#cba6f7","#94e2d5","#cdd6f4"];

// bat's output as per-line spans plus each line's plain text.
function parseAnsiLines(raw, maxLines = 5000) {
  const { lines, totalLines, truncated } = parseAnsi(raw, maxLines, BASE16);
  const out = lines.map((spans) => ({ spans, plain: spans.map((x) => x.text).join("") }));
  if (truncated) {
    out.push({ spans: [{ text: `… (${totalLines - maxLines} more lines truncated)`, color: null, bold: false, italic: true }], plain: "… (truncated)" });
  }
  return { lines: out, totalLines };
}

function parseCommitHeaderMeta(lines) {
  let author = "", when = "", subject = "", inMsg = false;
  for (let i = 0; i < Math.min(lines.length, 40); i++) {
    const line = lines[i];
    if (line === "---" || line.startsWith("diff --git ")) break;
    if (!inMsg) {
      if (!author && /^(?:Author|From):\s+(.+)/i.test(line)) {
        author = line.replace(/^(?:Author|From):\s+/i, "").replace(/\s*<[^>]*>\s*$/, "").replace(/^"(.*)"$/, "$1").trim();
      } else if (!when && /^Date:\s+(.+)/i.test(line)) {
        when = line.replace(/^Date:\s+/i, "").trim();
      } else if (!subject && /^Subject:\s+(.+)/i.test(line)) {
        subject = line.replace(/^Subject:\s+/i, "").replace(/^\[PATCH[^\]]*\]\s*/i, "").trim();
      } else if (line === "" && (author || when)) {
        inMsg = true;
      }
    } else if (!subject && line.trim()) {
      subject = line.trim();
      break;
    }
  }
  return { author, when, subject };
}

function diffRows(lines, newHi, oldHi) {
  let old = 0, next = 0;
  return lines.map((line) => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (match) { old = +match[1]; next = +match[2]; return { kind: "@", text: line }; }
    const kind = line[0];
    if (kind === "-") {
      const n = old++;
      const hi = oldHi?.[n - 1];
      return { kind, number: n, text: hi ? hi.plain : (untab(line.slice(1)) || " "), spans: hi?.spans ?? null };
    }
    if (kind === "+") {
      const n = next++;
      const hi = newHi?.[n - 1];
      return { kind, number: n, text: hi ? hi.plain : (untab(line.slice(1)) || " "), spans: hi?.spans ?? null };
    }
    if (kind === " ") {
      old++;
      const n = next++;
      const hi = newHi?.[n - 1];
      return { kind, number: n, text: hi ? hi.plain : (untab(line.slice(1)) || " "), spans: hi?.spans ?? null };
    }
    return { kind: "", text: line };
  });
}

export const GitLoader = (Base) => class extends Base {
  async highlightFile(fullPath, batTheme, cwd, on) {
    const r = await exec("env", ["COLORTERM=truecolor", "bat", "--color=always", "--style=plain", "--paging=never", "--tabs=4", "--theme", batTheme, "--", fullPath], { cwd, on }).catch(() => null);
    if (!r || r.code !== 0 || r.stdout.includes("\0")) return null;
    return parseAnsiLines(r.stdout);
  }

  async highlightGitRef(refSpec, fileName, batTheme, cwd, on) {
    const r = await exec("sh", ["-c", `${GIT_READ_SH} show "$1" 2>/dev/null | COLORTERM=truecolor bat --color=always --style=plain --paging=never --tabs=4 --theme "$2" --file-name "$3" -`, "hi", refSpec, batTheme, fileName], { cwd, on }).catch(() => null);
    if (!r || r.code !== 0 || !r.stdout || r.stdout.includes("\0")) return null;
    return parseAnsiLines(r.stdout).lines;
  }

  load(cx) {
    const p = this.p;
    if (!p?.root && !(p?.kind === "commit" && p?.repoName)) return;
    this.loading = true;
    this.error = null;
    this.commitMeta = null;
    const seq = (this.seq = (this.seq ?? 0) + 1);
    if (p.kind !== "commit" && isRasterImagePath(p.path)) {
      this.loadImagePreview(cx);
      return;
    }
    const batTheme = isLightTheme(theme()) ? "Catppuccin Latte" : "Catppuccin Mocha";
    if (this.svgPreview && isSvgPath(p.path)) this.loadSvgPreview(cx);
    if (this.mdPreview && p.kind === "file" && isMarkdownPath(p.path)) this.loadMarkdownPreview(cx);
    if (this.htmlPreview && p.kind === "file" && isHtmlPath(p.path)) this.loadHtmlPreview(cx);

    cx.spawn(async (cx) => {
      try {
        if (p.kind === "file") {
          const fullPath = under(p.root, p.path);
          const hi = await this.highlightFile(fullPath, batTheme, p.root, p.on);
          if (this.seq !== seq) return;
          if (hi) {
            this.code?.release();
            this.code = null;
            this.lineCount = hi.totalLines;
            this.setRows(hi.lines.map((l, i) => ({ kind: "code", number: i + 1, text: l.plain || " ", spans: l.spans })));
          } else {
            const text = await readTextFile(fullPath, { on: p.on });
            if (this.seq !== seq) return;
            this.code?.release();
            this.code = null;
            this.setRows([]);
            if (text === null) { this.error = "This file is no longer available"; return; }
            if (text.includes("\0")) { this.error = "Binary file · no text preview"; return; }
            this.lineCount = countLines(text);
            const t = theme(), ext = p.path.includes(".") ? p.path.split(".").pop().toLowerCase() : "txt";
            this.code = EditorState.new({
              language: LANG[ext] ?? ext,
              readonly: true,
              value: text.length > 400000 ? text.slice(0, 400000) + "\n… (file truncated)" : text,
              syntax: {
                keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4,
                type: t.ansi3, number: t.ansi1, constant: t.ansi6, variable: t.foreground,
                operator: t.ansi6, punctuation: t.muted, boolean: t.ansi1,
              },
            });
          }
        } else if (p.kind === "diff") {
          const git = (args) => exec("git", [...GIT_READ, ...args], { cwd: p.root, on: p.on });
          const fullPath = under(p.root, p.path);
          const headRes = await git(["rev-parse", "--verify", "HEAD"]).catch(() => null);
          const hasHead = headRes?.code === 0;
          let lines, add = 0, del = 0, newHi = null, oldHi = null;

          if (!this.staged && (p.fresh || (!hasHead && p.status === "A"))) {
            const [text, hi] = await Promise.all([
              readTextFile(fullPath, { on: p.on }).catch(() => null),
              this.highlightFile(fullPath, batTheme, p.root, p.on),
            ]);
            if (this.seq !== seq) return;
            if (text === null) lines = ["Cannot preview this file (binary, too large, or unreadable)"];
            else if (text.includes("\0")) lines = ["Binary file · no text diff"];
            else {
              add = countLines(text);
              newHi = hi?.lines ?? null;
              lines = [`@@ -0,0 +1,${add} @@`, ...text.slice(0, 400000).replace(/\n$/, "").split("\n").slice(0, 2000).map((l) => `+${l}`)];
            }
          } else {
            const paths = p.from ? [p.from, p.path] : [p.path];
            const oldSpec = `${this.staged ? "HEAD" : ""}:${p.from || p.path}`;
            const [r, newRes, oldRes] = await Promise.all([
              git(["diff", ...(this.staged ? ["--cached"] : []), "--no-ext-diff", "--no-textconv", "--no-color", "--", ...paths]),
              this.staged
                ? this.highlightGitRef(`:${p.path}`, p.path, batTheme, p.root, p.on)
                : this.highlightFile(fullPath, batTheme, p.root, p.on).then((res) => res?.lines ?? null),
              hasHead ? this.highlightGitRef(oldSpec, p.from || p.path, batTheme, p.root, p.on) : Promise.resolve(null),
            ]);
            if (this.seq !== seq) return;
            if (r.code !== 0) throw new Error(r.stderr);
            newHi = newRes;
            oldHi = oldRes;
            const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
            lines = first < 0 ? ["No text diff available"] : all.slice(first);
            for (const l of lines) {
              if (l.startsWith("+") && !l.startsWith("+++")) add++;
              else if (l.startsWith("-") && !l.startsWith("---")) del++;
            }
          }
          this.add = add;
          this.del = del;
          this.setRows(diffRows(lines.slice(0, 2000).map((line) => line.length > 4000 ? line.slice(0, 4000) + "… (line truncated)" : line), newHi, oldHi));
        } else if (p.kind === "commit") {
          let rawRes = null, hiRes = null;
          if (p.root) {
            [rawRes, hiRes] = await Promise.all([
              exec("git", [...GIT_READ, "show", "--no-color", "--stat", "-p", "--first-parent", p.fullHash], { cwd: p.root, on: p.on }),
              exec("sh", ["-c", `${GIT_READ_SH} show --no-color --stat -p --first-parent "$1" | COLORTERM=truecolor bat --color=always --style=plain --paging=never --tabs=4 --theme "$2" --language diff -`, "hi-commit", p.fullHash, batTheme], { cwd: p.root, on: p.on }).catch(() => null),
            ]);
            if (this.seq !== seq) return;
          }
          if ((!rawRes || rawRes.code !== 0) && p.repoName) {
            rawRes = await execGh(["api", "-H", "Accept: application/vnd.github.patch", `repos/${p.repoName}/commits/${p.fullHash}`], { timeout: 20_000 });
            if (this.seq !== seq) return;
            if (rawRes?.code === 0 && rawRes.stdout && rawRes.stdout.length <= 64_000) {
              hiRes = await exec("sh", ["-c", 'printf "%s" "$1" | COLORTERM=truecolor bat --color=always --style=plain --paging=never --tabs=4 --theme "$2" --language diff -', "hi-gh-commit", rawRes.stdout, batTheme], { timeout: 10_000 }).catch(() => null);
              if (this.seq !== seq) return;
            }
          }
          if (!rawRes || rawRes.code !== 0) throw new Error(rawRes?.stderr || "Cannot load commit");
          const rawLines = rawRes.stdout.replace(/\n$/, "").split("\n");
          this.commitMeta = parseCommitHeaderMeta(rawLines);
          let add = 0, del = 0;
          for (const l of rawLines) {
            if (l.startsWith("+") && !l.startsWith("+++")) add++;
            else if (l.startsWith("-") && !l.startsWith("---")) del++;
          }
          this.add = add;
          this.del = del;
          const hiLines = hiRes?.code === 0 ? parseAnsiLines(hiRes.stdout, 2000).lines : null;
          const rows = diffRows(rawLines.slice(0, 2000).map((line) => line.length > 4000 ? line.slice(0, 4000) + "… (line truncated)" : line), null, null);
          if (hiLines) {
            for (let i = 0; i < rows.length && i < hiLines.length; i++) {
              if (rows[i].kind !== "@") rows[i].spans = hiLines[i].spans;
            }
          }
          this.setRows(rows);
        }
      } catch (e) {
        if (this.seq === seq) this.error = String(e);
      } finally {
        if (this.seq === seq) this.loading = false;
        cx.notify();
      }
    });
  }

  toggleStage(cx) {
    if (this.busy || !this.p?.root || !this.p?.path) return;
    const p = this.p;
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        const headRes = await exec("git", [...GIT_READ, "rev-parse", "--verify", "HEAD"], { cwd: p.root, on: p.on }).catch(() => null);
        const hasHead = headRes?.code === 0;
        const args = this.staged
          ? (hasHead ? ["restore", "--staged", "--", p.path] : ["rm", "--cached", "--", p.path])
          : ["add", "--", p.path];
        const r = await exec("git", args, { cwd: p.root, on: p.on });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        this.staged = !this.staged;
        this.load(cx);
      } catch (e) {
        this.error = String(e);
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
    cx.notify();
  }
};
