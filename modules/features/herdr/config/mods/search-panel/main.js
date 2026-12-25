// Project-wide search panel for Herdr (Ctrl+Shift+F), backed by ripgrep (`rg --json`).
// Groups results by file with Material Icon Theme icons and opens matches at the exact line in file-view.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { exec, theme, props, nextCommand, shared } from "herdr";
import { isLightTheme, fileIcon } from "./lib/material-icons/icons.js";
import { openViewerTab } from "./lib/viewer-tabs.js";
import { searchRoot, searchRootName } from "./lib/git.js";
import { location } from "./lib/workspace.js";

const MAX_MATCHES = 500;
const MAX_FILES = 200;

// Convert UTF-8 byte offset (from rg --json) to JS UTF-16 code unit offset.
function byteOffsetToUtf16(str, byteTarget) {
  let bytes = 0, i = 0;
  while (i < str.length && bytes < byteTarget) {
    const cp = str.codePointAt(i);
    if (cp <= 0x7f) bytes += 1;
    else if (cp <= 0x7ff) bytes += 2;
    else if (cp <= 0xffff) bytes += 3;
    else bytes += 4;
    i += cp > 0xffff ? 2 : 1;
  }
  return i;
}

function parseRgJson(stdout) {
  const byFile = new Map();
  let totalMatches = 0;
  let truncated = false;

  for (const rawLine of stdout.split("\n")) {
    if (!rawLine) continue;
    let msg;
    try { msg = JSON.parse(rawLine); } catch { continue; }
    if (msg.type !== "match") continue;

    if (totalMatches >= MAX_MATCHES) { truncated = true; break; }
    const d = msg.data;
    const rawPath = d?.path?.text;
    const lineTextRaw = d?.lines?.text;
    if (!rawPath || typeof lineTextRaw !== "string") continue;

    const path = rawPath.startsWith("./") ? rawPath.slice(2) : rawPath;
    let group = byFile.get(path);
    if (!group) {
      if (byFile.size >= MAX_FILES) { truncated = true; continue; }
      const slash = path.lastIndexOf("/");
      group = {
        path,
        name: slash >= 0 ? path.slice(slash + 1) : path,
        dir: slash >= 0 ? path.slice(0, slash) : "",
        matches: [],
      };
      byFile.set(path, group);
    }

    const lineText = lineTextRaw.replace(/\r?\n$/, "");
    const leadMatch = /^[ \t]*/.exec(lineText);
    const trimLead = leadMatch ? leadMatch[0].length : 0;
    const display = lineText.slice(trimLead);

    const ranges = [];
    for (const sm of d.submatches ?? []) {
      const s = Math.max(0, byteOffsetToUtf16(lineText, sm.start) - trimLead);
      const e = Math.max(s, byteOffsetToUtf16(lineText, sm.end) - trimLead);
      if (e > s) ranges.push([s, e]);
    }

    group.matches.push({
      line: d.line_number ?? 1,
      text: display.length > 260 ? display.slice(0, 260) + "…" : display,
      ranges,
    });
    totalMatches++;
  }

  return { files: [...byFile.values()], totalMatches, truncated };
}

function openMatchInViewer(root, on, path, line, query) {
  if (!root || !path) return;
  const name = path.split("/").pop();
  void openViewerTab(
    name,
    { kind: "file", root, path, on, line, query },
    { jump: { line, query } },
  );
}

function renderHighlightedSnippet(text, ranges, t) {
  if (!ranges || ranges.length === 0) {
    return div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(text || " ");
  }
  const parts = [];
  let cursor = 0;
  for (const [rawS, rawE] of ranges) {
    const s = Math.min(text.length, rawS);
    const e = Math.min(text.length, rawE);
    if (s > cursor) parts.push({ text: text.slice(cursor, s), hi: false });
    if (e > s) parts.push({ text: text.slice(s, e), hi: true });
    cursor = Math.max(cursor, e);
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), hi: false });

  return h_flex().flex_1().min_w(0).overflow_hidden().items_center().text_size(12).children(
    parts.map((p) =>
      p.hi
        ? div().flex_none().px(2).rounded(2).bg((t.ansi3 ?? "#f9e2af") + "40").text_color(t.foreground).font_semibold().child(p.text)
        : div().flex_none().text_color(t.muted).child(p.text)
    )
  );
}

export default class Search extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.query = "";
    this.glob = "";
    this.matchCase = false;
    this.wholeWord = false;
    this.useRegex = false;
    this.showGlob = false;
    this.loading = false;
    this.error = null;
    this.files = [];
    this.totalMatches = 0;
    this.truncated = false;
    this.collapsed = new Set();
    this.seq = 0;
    this.debounceSeq = 0;
    this.lastFocusTs = 0;
    this.root = null;
    this.on = null;
    this.rootKey = "";
    this.scroll = VirtualListScrollHandle.new();

    this.queryInput = InputState.new({ placeholder: "Search in project…" });
    this.queryInput.on("change", (_e, cx) => {
      this.query = this.queryInput.value();
      this.scheduleSearch(cx);
    });
    this.queryInput.on("submit", (_e, cx) => {
      this.query = this.queryInput.value();
      this.runSearch(cx);
    });

    this.globInput = InputState.new({ placeholder: "Files to include (e.g. *.nix, !*.lock)" });
    this.globInput.on("change", (_e, cx) => {
      this.glob = this.globInput.value();
      this.scheduleSearch(cx);
    });
    this.globInput.on("submit", (_e, cx) => {
      this.glob = this.globInput.value();
      this.runSearch(cx);
    });

    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "focus") this.focusQuery(cx);
        cx.notify();
      }
    });
  }

  close() {
    try { this.queryInput?.release(); } catch {}
    try { this.globInput?.release(); } catch {}
    try { this.scroll?.release(); } catch {}
  }

  focusQuery(cx) {
    const val = this.queryInput.value();
    this.queryInput.focus();
    if (val) this.queryInput.set_selected_range({ start: 0, end: val.length });
    cx.notify();
  }

  clearResults(cx) {
    this.seq++;
    this.loading = false;
    this.error = null;
    this.files = [];
    this.totalMatches = 0;
    this.truncated = false;
    cx.notify();
  }

  scheduleSearch(cx) {
    const d = ++this.debounceSeq;
    const q = this.query.trim();
    if (!q) {
      this.clearResults(cx);
      return;
    }
    if (q.length < 2 && !this.useRegex) {
      cx.notify();
      return;
    }
    cx.timer.after(180, (cx) => {
      if (this.debounceSeq === d) this.runSearch(cx);
    });
  }

  // In a bare hub, a search then moves `root` to its worktree.
  moveTo(loc) {
    const key = JSON.stringify([loc.cwd, loc.on]);
    if (key === this.rootKey) return false;
    this.root = loc.cwd;
    this.on = loc.on;
    this.rootKey = key;
    return true;
  }

  runSearch(cx) {
    const q = this.query;
    const loc = location();
    this.moveTo(loc);

    if (!q || !q.trim()) {
      this.clearResults(cx);
      return;
    }
    if (!loc.cwd) {
      this.error = "No project folder";
      this.loading = false;
      cx.notify();
      return;
    }

    const seq = ++this.seq;
    this.loading = true;
    this.error = null;
    cx.notify();

    const args = [
      "--json",
      "--line-number",
      "--column",
      "--color", "never",
      "--max-count", "50",
      "--max-filesize", "1M",
      "--glob", "!.git/**",
    ];
    if (!this.matchCase) args.push("-i");
    if (this.wholeWord) args.push("-w");
    if (!this.useRegex) args.push("-F");
    for (const part of this.glob.split(",")) {
      const g = part.trim();
      if (g) args.push("--glob", g);
    }
    args.push("--", q, ".");

    cx.spawn(async (cx) => {
      try {
        const root = await searchRoot(loc.cwd, loc.on);
        if (this.seq !== seq) return;
        const r = await exec("rg", args, { cwd: root, on: loc.on });
        if (this.seq !== seq) return;
        this.root = root;
        // rg exit codes: 0 = matches found, 1 = no matches, 2 = error (may still include matches in stdout)
        if (r.code === 1) {
          this.files = [];
          this.totalMatches = 0;
          this.truncated = false;
          this.error = null;
        } else if (r.code === 0 || (r.code === 2 && r.stdout && r.stdout.includes('"type":"match"'))) {
          const parsed = parseRgJson(r.stdout);
          this.files = parsed.files;
          this.totalMatches = parsed.totalMatches;
          this.truncated = parsed.truncated;
          this.error = null;
        } else {
          this.error = (r.stderr || "Search failed").trim().split("\n")[0];
          this.files = [];
          this.totalMatches = 0;
          this.truncated = false;
        }
      } catch (e) {
        if (this.seq === seq) {
          this.error = String(e);
          this.files = [];
          this.totalMatches = 0;
          this.truncated = false;
        }
      } finally {
        if (this.seq === seq) this.loading = false;
        cx.notify();
      }
    });
  }

  toggleOpt(field, cx) {
    this[field] = !this[field];
    if (this.query.trim()) this.runSearch(cx);
    else cx.notify();
  }

  toggleFile(path, cx) {
    if (this.collapsed.has(path)) this.collapsed.delete(path);
    else this.collapsed.add(path);
    cx.notify();
  }

  collapseAll(cx) {
    if (this.collapsed.size >= this.files.length) this.collapsed.clear();
    else for (const f of this.files) this.collapsed.add(f.path);
    cx.notify();
  }

  render(cx) {
    const loc = location();
    if (this.moveTo(loc) && this.query.trim()) cx.timer.after(0, (cx) => this.runSearch(cx));

    const focusTs = shared("hub.search.focus");
    if (typeof focusTs === "number" && focusTs !== this.lastFocusTs) {
      this.lastFocusTs = focusTs;
      cx.timer.after(0, (cx) => this.focusQuery(cx));
    }

    const t = theme();
    const light = isLightTheme(t);
    const bare = props()?.bare === true;
    const rootName = searchRootName(this.root, loc.cwd);

    const toggleBtn = (id, label, tip, active, onClick) => div()
      .id(id)
      .px(6)
      .h(22)
      .flex()
      .items_center()
      .justify_center()
      .rounded(4)
      .cursor_pointer()
      .border_1()
      .border_color(active ? t.accent : t.border)
      .bg(active ? t.selected : t.raised)
      .text_size(11)
      .text_color(active ? t.accent : t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tip)
      .on_click((_e, cx) => onClick(cx))
      .child(label);

    const entries = [];
    const sizes = [];
    for (const file of this.files) {
      const isClosed = this.collapsed.has(file.path);
      entries.push({ kind: "file", key: `sf-${file.path}`, file, isClosed });
      sizes.push(27);
      if (!isClosed) {
        for (let i = 0; i < file.matches.length; i++) {
          const m = file.matches[i];
          entries.push({ kind: "match", key: `sm-${file.path}-${m.line}-${i}`, file, m });
          sizes.push(25);
        }
      }
    }

    // Drawn during layout, where Herdr refuses handlers: the list's on_item_click opens and folds.
    const renderEntry = (entry) => {
      if (entry.kind === "file") {
        const { file, isClosed } = entry;
        const iconPath = fileIcon(file.name, light, file.path);
        return div().w_full().h(27).pb(1).px(6).child(
          h_flex()
            .w_full()
            .h(26)
            .px(8)
            .gap(6)
            .items_center()
            .rounded(6)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .tooltip(file.path)
            .child(svg(`mods/files/chevron-${isClosed ? "right" : "down"}.svg`).size(11).flex_none().text_color(t.dim))
            .child(image(iconPath).size(15).flex_none())
            .child(div().flex_none().text_size(12.5).font_medium().text_color(t.foreground).child(file.name))
            .when(Boolean(file.dir), (el) => el.child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(file.dir)))
            .when(!file.dir, (el) => el.child(div().flex_1()))
            .child(div().px(5).h(16).flex().items_center().rounded(8).bg(t.raised).text_size(10.5).text_color(t.dim).child(String(file.matches.length))),
        );
      }
      const { file, m } = entry;
      return div().w_full().h(25).pb(1).px(6).child(
        h_flex()
          .w_full()
          .h(24)
          .pl(28)
          .pr(8)
          .gap(8)
          .items_center()
          .rounded(5)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .child(div().w(34).flex_none().text_right().text_size(11).text_color(t.dim).child(String(m.line)))
          .child(renderHighlightedSnippet(m.text, m.ranges, t)),
      );
    };

    const summary = this.loading
      ? "Searching…"
      : !this.query.trim()
        ? ""
        : this.totalMatches === 0
          ? "No results"
          : `${this.totalMatches}${this.truncated ? "+" : ""} results in ${this.files.length} ${this.files.length === 1 ? "file" : "files"}`;

    return v_flex().id("search-panel").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .track_focus(this.handle)
      .when(!bare, (el) => el.bg(t.chrome))
      .on_key_down((ev, cx) => {
        if (ev.key === "escape") {
          this.queryInput.blur();
          this.globInput.blur();
          cx.stop_propagation();
          cx.notify();
        }
      })
      // Header
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(14).gap(8).items_center()
        .when(bare, (el) => el.text_size(12.5))
        .when(!bare, (el) => el.border_b(1).border_color(t.border))
        .child((bare ? div().font_medium() : div().font_semibold()).child("Search"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(bare ? 12.5 : 12).text_color(t.dim).tooltip(this.root ?? "").child(rootName))
        .when(this.files.length > 0, (el) => el.child(
          div().id("search-collapse-all").size(24).flex().items_center().justify_center().rounded(5).flex_none()
            .cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip(this.collapsed.size >= this.files.length ? "Expand all files" : "Collapse all files")
            .on_click((_e, cx) => this.collapseAll(cx))
            .child(svg("assets/icons/collapse-all.svg").size(14))
        )))
      // Search controls
      .child(v_flex().flex_none().px(10).py(8).gap(6).border_b(1).border_color(t.border)
        .child(h_flex().h(30).px(8).gap(6).items_center().rounded(7).border_1().border_color(t.border).bg(t.chrome)
          .child(svg("mods/workspace-chrome/search.svg").size(13).flex_none().text_color(t.dim))
          .child(Input.new(this.queryInput).flex_1().min_w(0).h_full().text_size(12.5).text_color(t.foreground))
          .when(Boolean(this.query), (el) => el.child(
            div().id("search-clear").flex_none().px(4).rounded(4).text_size(12).text_color(t.dim)
              .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => { this.query = ""; this.queryInput.set_value(""); this.runSearch(cx); })
              .child("×")
          )))
        .child(h_flex().gap(5).items_center()
          .child(toggleBtn("s-case", "Aa", "Match Case", this.matchCase, (cx) => this.toggleOpt("matchCase", cx)))
          .child(toggleBtn("s-word", "ab", "Match Whole Word", this.wholeWord, (cx) => this.toggleOpt("wholeWord", cx)))
          .child(toggleBtn("s-regex", ".*", "Use Regular Expression", this.useRegex, (cx) => this.toggleOpt("useRegex", cx)))
          .child(toggleBtn("s-glob", "…", "Files to include / exclude", this.showGlob || Boolean(this.glob), (cx) => { this.showGlob = !this.showGlob; cx.notify(); }))
          .child(div().flex_1())
          .when(Boolean(summary), (el) => el.child(div().text_size(11).text_color(t.dim).child(summary))))
        .when(this.showGlob, (el) => el.child(
          h_flex().h(28).px(8).gap(6).items_center().rounded(6).border_1().border_color(t.border).bg(t.chrome)
            .child(Input.new(this.globInput).flex_1().min_w(0).h_full().text_size(12).text_color(t.foreground))
        )))
      // Results list (virtualized so 500 matches only build visible rows)
      .child(
        entries.length > 0 && !this.error
          ? div().relative().flex_1().min_h(0).w_full().py(6)
              .child(
                v_virtual_list("search-results", entries.length, sizes, (i) => entries[i].key, (range) => {
                  const out = [];
                  for (let i = range.start; i < Math.min(entries.length, range.end); i++) {
                    out.push(renderEntry(entries[i]));
                  }
                  return out;
                })
                  .track_scroll(this.scroll)
                  .size_full()
                  .on_item_click((key, cx) => {
                    const entry = entries.find((e) => e.key === key);
                    if (entry?.kind === "file") this.toggleFile(entry.file.path, cx);
                    else if (entry) openMatchInViewer(this.root, this.on, entry.file.path, entry.m.line, this.useRegex ? "" : this.query);
                  }),
              )
              .child(Scrollbar.vertical("search-results").viewport_from_layout().absolute().inset_0())
          : v_flex().id("search-results").flex_1().min_h(0).p(6)
              .when(Boolean(this.error), (el) => el.child(div().p(10).text_size(12).text_color(t.ansi1).child(this.error)))
              .when(!this.error, (el) => el.child(
                div().p(12).text_size(12).text_color(t.dim)
                  .child(this.loading ? "Searching…" : this.query.trim() ? "No results found" : "Type to search across project files (Ctrl+Shift+F)"),
              )),
      );
  }
}
