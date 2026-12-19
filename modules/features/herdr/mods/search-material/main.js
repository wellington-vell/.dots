// Project-wide search panel for Herdr (Ctrl+Shift+F), backed by ripgrep (`rg --json`).
// Groups results by file with Material Icon Theme icons and opens matches at the exact line in viewer-material.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { spaces, panes, focused, exec, theme, props, run, nextCommand, shared, setShared } from "herdr";
import { isLightTheme, fileIcon } from "./icons.js";

const spaceCwd = globalThis[Symbol.for("herdr.spaceCwd.v1")] ??= new Map();
const viewerTabs = globalThis[Symbol.for("herdr.viewerTabs.v1")] ??= new Map();

const MAX_MATCHES = 500;
const MAX_FILES = 200;

function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  const liveCwd = pane?.cwd || f?.cwd;
  if (space?.id && liveCwd) spaceCwd.set(space.id, liveCwd);
  const cwd = liveCwd || (space?.id ? spaceCwd.get(space.id) : null) || space?.folder;
  return { cwd, on, space: space?.id };
}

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
  const space = spaces().find((s) => s.active);
  const spaceTabs = space?.tabs ?? [];
  const name = path.split("/").pop();
  const tabKey = `${space?.id ?? ""}:file:${root}:${path}`;
  const ts = Date.now();

  setShared("viewer.jump", { key: tabKey, line, query, ts });

  const existingId = viewerTabs.get(tabKey);
  if (existingId && spaceTabs.some((t) => t.id === existingId)) {
    run("tab.select", { id: existingId });
    return;
  }
  const allPanes = panes();
  const byName = spaceTabs.find((t) => t.name === name && allPanes.some((p) => p.tab === t.id && p.mod === "viewer-material"));
  if (byName) {
    viewerTabs.set(tabKey, byName.id);
    run("tab.select", { id: byName.id });
    return;
  }
  run("tab.new", {
    name,
    space: space?.id,
    mod: "viewer-material",
    props: { kind: "file", root, path, on, line, query },
  });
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
  }

  focusQuery(cx) {
    const val = this.queryInput.value();
    this.queryInput.focus();
    if (val) this.queryInput.set_selected_range({ start: 0, end: val.length });
    cx.notify();
  }

  scheduleSearch(cx) {
    const d = ++this.debounceSeq;
    const q = this.query.trim();
    if (!q) {
      this.seq++;
      this.loading = false;
      this.error = null;
      this.files = [];
      this.totalMatches = 0;
      this.truncated = false;
      cx.notify();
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

  runSearch(cx) {
    const q = this.query;
    const loc = location();
    this.root = loc.cwd;
    this.on = loc.on;
    this.rootKey = JSON.stringify([loc.cwd, loc.on]);

    if (!q || !q.trim()) {
      this.seq++;
      this.loading = false;
      this.error = null;
      this.files = [];
      this.totalMatches = 0;
      this.truncated = false;
      cx.notify();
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
        const r = await exec("rg", args, { cwd: loc.cwd, on: loc.on });
        if (this.seq !== seq) return;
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
    const nextKey = JSON.stringify([loc.cwd, loc.on]);
    if (nextKey !== this.rootKey) {
      this.root = loc.cwd;
      this.on = loc.on;
      this.rootKey = nextKey;
      if (this.query.trim()) cx.timer.after(0, (cx) => this.runSearch(cx));
    }

    const focusTs = shared("cc.search.focus");
    if (typeof focusTs === "number" && focusTs !== this.lastFocusTs) {
      this.lastFocusTs = focusTs;
      cx.timer.after(0, (cx) => this.focusQuery(cx));
    }

    const t = theme();
    const light = isLightTheme(t);
    const bare = props()?.bare === true;
    const rootName = this.root?.split(/[\\/]/).pop() ?? "";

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

    const rows = [];
    for (const file of this.files) {
      const isClosed = this.collapsed.has(file.path);
      const iconPath = fileIcon(file.name, light, file.path);
      rows.push(
        h_flex()
          .id(`sf-${file.path}`)
          .h(26)
          .flex_none()
          .px(8)
          .gap(6)
          .items_center()
          .rounded(6)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .tooltip(file.path)
          .on_click((_e, cx) => this.toggleFile(file.path, cx))
          .child(svg(`mods/files/chevron-${isClosed ? "right" : "down"}.svg`).size(11).flex_none().text_color(t.dim))
          .child(image(iconPath).size(15).flex_none())
          .child(div().flex_none().text_size(12.5).font_medium().text_color(t.foreground).child(file.name))
          .when(Boolean(file.dir), (el) => el.child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(file.dir)))
          .when(!file.dir, (el) => el.child(div().flex_1()))
          .child(div().px(5).h(16).flex().items_center().rounded(8).bg(t.raised).text_size(10.5).text_color(t.dim).child(String(file.matches.length)))
      );
      if (!isClosed) {
        for (let i = 0; i < file.matches.length; i++) {
          const m = file.matches[i];
          rows.push(
            h_flex()
              .id(`sm-${file.path}-${m.line}-${i}`)
              .h(24)
              .flex_none()
              .pl(28)
              .pr(8)
              .gap(8)
              .items_center()
              .rounded(5)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click(() => openMatchInViewer(this.root, this.on, file.path, m.line, this.useRegex ? "" : this.query))
              .child(div().w(34).flex_none().text_right().text_size(11).text_color(t.dim).child(String(m.line)))
              .child(renderHighlightedSnippet(m.text, m.ranges, t))
          );
        }
      }
    }

    const summary = this.loading
      ? "Searching…"
      : !this.query.trim()
        ? ""
        : this.totalMatches === 0
          ? "No results"
          : `${this.totalMatches}${this.truncated ? "+" : ""} results in ${this.files.length} ${this.files.length === 1 ? "file" : "files"}`;

    return v_flex().id("search-panel").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .track_focus(this.handle)
      .when(!bare, (el) => el.rounded(10).bg(t.background).border_1().border_color(t.border))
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
            .child(svg("mods/files-material/collapse-all.svg").size(14))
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
      // Results list
      .child(v_flex().id("search-results").flex_1().min_h(0).overflow_y_scrollbar().p(6).gap(1)
        .children(rows)
        .when(Boolean(this.error), (el) => el.child(div().p(10).text_size(12).text_color(t.ansi1).child(this.error)))
        .when(!this.error && rows.length === 0, (el) => el.child(
          div().p(12).text_size(12).text_color(t.dim)
            .child(this.loading ? "Searching…" : this.query.trim() ? "No results found" : "Type to search across project files (Ctrl+Shift+F)")
        )));
  }
}
