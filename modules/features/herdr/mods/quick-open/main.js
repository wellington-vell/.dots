// VS Code-style Quick Open overlay (Ctrl+E): fuzzy file finder for the active space's project.
// Lists files via `rg --files` (respecting .gitignore), ranks recently opened files first,
// supports `file:line` jump syntax, and opens matches in viewer-material tabs.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { spaces, panes, focused, exec, theme, props, run, closeOverlay, setShared } from "herdr";
import { isLightTheme, fileIcon } from "./icons.js";

const spaceCwd = globalThis[Symbol.for("herdr.spaceCwd.v1")] ??= new Map();
const viewerTabs = globalThis[Symbol.for("herdr.viewerTabs.v1")] ??= new Map();
const MAX_SHOWN = 60;

function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  const liveCwd = pane?.cwd || f?.cwd;
  if (space?.id && liveCwd) spaceCwd.set(space.id, liveCwd);
  const cwd = liveCwd || (space?.id ? spaceCwd.get(space.id) : null) || space?.folder;
  return { cwd, on, space: space?.id };
}

function readRecent(root) {
  if (!root) return [];
  try {
    const all = JSON.parse(localStorage.getItem("quickOpen.recent") ?? "{}");
    return Array.isArray(all[root]) ? all[root] : [];
  } catch {
    return [];
  }
}

function recordRecent(root, path) {
  if (!root || !path) return;
  try {
    const all = JSON.parse(localStorage.getItem("quickOpen.recent") ?? "{}");
    const prev = Array.isArray(all[root]) ? all[root] : [];
    all[root] = [path, ...prev.filter((p) => p !== path)].slice(0, 30);
    localStorage.setItem("quickOpen.recent", JSON.stringify(all));
  } catch {}
}

// Fuzzy subsequence match with VS Code-like scoring (filename, boundary, and contiguous bonuses).
function fuzzyScore(text, query) {
  if (!query) return { score: 0, indices: [] };
  const tLow = text.toLowerCase();
  const qLow = query.toLowerCase();
  const slash = text.lastIndexOf("/");
  const nameStart = slash + 1;

  // Fast check: exact or substring match on filename gets a big boost.
  const nameLow = tLow.slice(nameStart);
  const nameIdx = nameLow.indexOf(qLow);
  if (nameIdx >= 0) {
    const start = nameStart + nameIdx;
    const indices = [];
    for (let i = 0; i < qLow.length; i++) indices.push(start + i);
    const exactBonus = nameLow === qLow ? 400 : nameIdx === 0 ? 250 : 140;
    return { score: 500 + exactBonus - text.length * 0.1, indices };
  }

  // Substring match anywhere in path.
  const pathIdx = tLow.indexOf(qLow);
  if (pathIdx >= 0) {
    const indices = [];
    for (let i = 0; i < qLow.length; i++) indices.push(pathIdx + i);
    return { score: 300 - text.length * 0.1, indices };
  }

  // Fuzzy subsequence match.
  const indices = [];
  let qi = 0, score = 0, prevMatch = -2;
  for (let i = 0; i < tLow.length && qi < qLow.length; i++) {
    if (tLow[i] === qLow[qi]) {
      indices.push(i);
      score += 10;
      if (i === prevMatch + 1) score += 12; // consecutive bonus
      if (i === 0 || i === nameStart || "/-_ .".includes(text[i - 1])) score += 15; // word boundary
      if (i >= nameStart) score += 8; // filename bonus
      prevMatch = i;
      qi++;
    }
  }
  if (qi < qLow.length) return null;
  return { score: score - text.length * 0.15, indices };
}

function parseQuery(raw) {
  const trimmed = (raw ?? "").trim();
  const m = /^(.*?):(\d+)$/.exec(trimmed);
  if (m) return { q: m[1].trim(), line: Math.max(1, Number(m[2])) };
  return { q: trimmed, line: null };
}

function openFileInViewer(root, on, path, line) {
  if (!root || !path) return;
  recordRecent(root, path);
  const space = spaces().find((s) => s.active);
  const spaceTabs = space?.tabs ?? [];
  const name = path.split("/").pop();
  const tabKey = `${space?.id ?? ""}:file:${root}:${path}`;

  if (line) {
    setShared("viewer.jump", { key: tabKey, line, query: "", ts: Date.now() });
  }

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
    props: { kind: "file", root, path, on, ...(line ? { line } : {}) },
  });
}

function renderMatchedText(text, indexSet, offset, baseColor, hiColor) {
  if (!indexSet || indexSet.size === 0) {
    return div().flex_none().text_color(baseColor).child(text);
  }
  const parts = [];
  let cur = "", curHi = false;
  for (let i = 0; i < text.length; i++) {
    const hi = indexSet.has(offset + i);
    if (i > 0 && hi !== curHi) {
      parts.push({ text: cur, hi: curHi });
      cur = "";
    }
    cur += text[i];
    curHi = hi;
  }
  if (cur) parts.push({ text: cur, hi: curHi });
  return h_flex().flex_none().items_center().children(
    parts.map((p) =>
      p.hi
        ? div().flex_none().text_color(hiColor).font_semibold().child(p.text)
        : div().flex_none().text_color(baseColor).child(p.text)
    )
  );
}

export default class QuickOpen extends View {
  init(_props, cx) {
    const loc = location();
    this.root = loc.cwd;
    this.on = loc.on;
    this.rawQuery = "";
    this.allFiles = [];
    this.recent = readRecent(this.root);
    this.filtered = [];
    this.at = 0;
    this.loading = true;
    this.error = null;
    this.scroll = ScrollHandle.new();
    this.handle = cx.focus_handle();

    this.input = InputState.new({ placeholder: "Go to file… (e.g. boot.nix or boot.nix:8)" });
    this.input.on("change", (_e, cx) => {
      this.rawQuery = this.input.value();
      this.at = 0;
      this.recompute();
      this.scroll.scroll_to_item(0);
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => {
      this.openSelected(cx);
    });
    this.input.focus();
    cx.timer.after(40, () => this.input.focus());

    this.loadFiles(cx);
  }

  close() {
    try { this.input?.release(); } catch {}
    try { this.scroll?.release(); } catch {}
  }

  dismiss() {
    closeOverlay(props().overlay);
  }

  loadFiles(cx) {
    if (!this.root) {
      this.loading = false;
      this.error = "No project folder";
      return;
    }
    cx.spawn(async (cx) => {
      try {
        const r = await exec("rg", ["--files", "--hidden", "--glob", "!.git/**", "--color", "never"], { cwd: this.root, on: this.on });
        if (r.code !== 0 && !r.stdout) {
          this.error = (r.stderr || "Cannot list project files").trim().split("\n")[0];
        } else {
          const list = r.stdout
            .split("\n")
            .filter(Boolean)
            .map((p) => (p.startsWith("./") ? p.slice(2) : p));
          this.allFiles = list;
          this.recompute();
        }
      } catch (e) {
        this.error = String(e);
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  recompute() {
    const { q } = parseQuery(this.rawQuery);
    const recentRank = new Map(this.recent.map((p, i) => [p, i]));

    if (!q) {
      const existing = new Set(this.allFiles);
      const top = this.recent.filter((p) => existing.has(p));
      const topSet = new Set(top);
      const rest = this.allFiles.filter((p) => !topSet.has(p)).slice(0, MAX_SHOWN - top.length);
      this.filtered = [...top, ...rest].slice(0, MAX_SHOWN).map((path) => {
        const slash = path.lastIndexOf("/");
        return {
          path,
          name: slash >= 0 ? path.slice(slash + 1) : path,
          dir: slash >= 0 ? path.slice(0, slash) : "",
          recent: topSet.has(path),
          indexSet: null,
        };
      });
      return;
    }

    const scored = [];
    for (const path of this.allFiles) {
      const m = fuzzyScore(path, q);
      if (!m) continue;
      const rIdx = recentRank.get(path);
      const bonus = rIdx !== undefined ? Math.max(5, 40 - rIdx) : 0;
      scored.push({ path, score: m.score + bonus, indices: m.indices, recent: rIdx !== undefined });
    }
    scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
    this.filtered = scored.slice(0, MAX_SHOWN).map((item) => {
      const slash = item.path.lastIndexOf("/");
      return {
        path: item.path,
        name: slash >= 0 ? item.path.slice(slash + 1) : item.path,
        dir: slash >= 0 ? item.path.slice(0, slash) : "",
        recent: item.recent,
        indexSet: new Set(item.indices),
      };
    });
    if (this.at >= this.filtered.length) this.at = Math.max(0, this.filtered.length - 1);
  }

  move(delta, cx) {
    if (!this.filtered.length) return;
    this.at = (this.at + delta + this.filtered.length) % this.filtered.length;
    this.scroll.scroll_to_item(this.at);
    cx.notify();
  }

  openItem(item) {
    if (!item) return;
    const { line } = parseQuery(this.rawQuery);
    this.dismiss();
    openFileInViewer(this.root, this.on, item.path, line);
  }

  openSelected() {
    this.openItem(this.filtered[this.at]);
  }

  render() {
    const t = theme();
    const light = isLightTheme(t);
    const rootName = this.root?.split(/[\\/]/).pop() ?? "";
    const { line } = parseQuery(this.rawQuery);

    return v_flex()
      .id("quick-open")
      .track_focus(this.handle)
      .size_full()
      .min_h(0)
      .bg(t.popover ?? t.chrome)
      .text_color(t.foreground)
      .text_size(13)
      .on_key_down((ev, cx) => {
        const k = (ev.key ?? "").toLowerCase();
        const mod = Boolean(ev.modifiers?.control || ev.modifiers?.platform);
        const shift = Boolean(ev.modifiers?.shift);
        if (k === "escape") {
          cx.stop_propagation();
          this.dismiss();
          return;
        }
        if (k === "down" || (mod && k === "n") || (k === "tab" && !shift)) {
          cx.stop_propagation();
          this.move(1, cx);
          return;
        }
        if (k === "up" || (mod && k === "p") || (k === "tab" && shift)) {
          cx.stop_propagation();
          this.move(-1, cx);
          return;
        }
      })
      // Input bar
      .child(h_flex().h(44).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(svg("mods/workspace-chrome/search.svg").size(14).flex_none().text_color(t.accent))
        .child(Input.new(this.input).flex_1().min_w(0).h(30).text_size(13).text_color(t.foreground))
        .when(line !== null, (el) => el.child(
          div().px(6).h(20).flex().items_center().rounded(4).bg(t.selected).text_size(11).text_color(t.accent).child(`:${line}`)
        ))
        .when(Boolean(rootName), (el) => el.child(
          div().flex_none().text_size(11).text_color(t.dim).child(rootName)
        )))
      // Results list
      .child(v_flex().id("qo-list").track_scroll(this.scroll).flex_1().min_h(0).overflow_y_scrollbar().p(6).gap(1)
        .children(this.filtered.map((item, idx) => {
          const active = idx === this.at;
          const nameOffset = item.dir ? item.dir.length + 1 : 0;
          return h_flex()
            .id(`qo-${idx}`)
            .h(30)
            .flex_none()
            .px(10)
            .gap(8)
            .items_center()
            .rounded(6)
            .cursor_pointer()
            .when(active, (el) => el.bg(t.selected))
            .hover((s) => s.bg(active ? t.selected : t.hover))
            .on_click(() => this.openItem(item))
            .child(image(fileIcon(item.name, light, item.path)).size(16).flex_none())
            .child(renderMatchedText(item.name, item.indexSet, nameOffset, t.foreground, t.accent))
            .when(Boolean(item.dir), (el) => el.child(
              h_flex().flex_1().min_w(0).overflow_hidden().items_center().text_size(11.5)
                .child(renderMatchedText(item.dir, item.indexSet, 0, t.dim, t.accent))
            ))
            .when(!item.dir, (el) => el.child(div().flex_1()))
            .when(item.recent && !this.rawQuery.trim(), (el) => el.child(
              div().flex_none().text_size(10.5).text_color(t.dim).child("recent")
            ));
        }))
        .when(Boolean(this.error), (el) => el.child(div().p(12).text_size(12).text_color(t.ansi1).child(this.error)))
        .when(!this.error && this.filtered.length === 0, (el) => el.child(
          div().p(14).text_size(12).text_color(t.dim).child(this.loading ? "Indexing files…" : "No matching files")
        )))
      // Footer hint
      .child(h_flex().h(26).flex_none().px(12).gap(12).items_center().border_t(1).border_color(t.border).bg(t.chrome).text_size(10.5).text_color(t.dim)
        .child("↑↓ navigate")
        .child("Enter open")
        .child(":line jump")
        .child("Esc close")
        .child(div().flex_1())
        .when(!this.loading && this.allFiles.length > 0, (el) => el.child(`${this.allFiles.length} files`)));
  }
}
