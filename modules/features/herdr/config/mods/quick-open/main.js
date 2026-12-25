// VS Code-style Quick Open overlay (Ctrl+E): fuzzy file finder for the active space's project.
// Lists files via `rg --files` (respecting .gitignore), ranks recently opened files first,
// supports `file:line` jump syntax, and opens matches in file-view tabs.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { exec, theme, props, closeOverlay, shared, setShared, checking } from "herdr";
import { isLightTheme, fileIcon } from "./lib/material-icons/icons.js";
import { openViewerTab } from "./lib/viewer-tabs.js";
import { openGhTab, openGhInsightsTab, openLinearTab } from "./lib/issue-tabs.js";
import { linearCacheSearch, linearEnabled } from "./lib/linear-cache.js";
import { published } from "./lib/published.js";
import { findGithubRepo } from "./lib/github-store.js";
import { ghCacheQuery } from "./lib/gh-cache.js";
import { searchRoot, searchRootName } from "./lib/git.js";
import { location } from "./lib/workspace.js";

const MAX_SHOWN = 60;
const LINEAR_ID = /^[a-z][a-z0-9]*-\d+$/i;
const RECENT_KEY = "hub.quickOpen.recent";

function readRecent(root) {
  if (!root) return [];
  try {
    const all = shared(RECENT_KEY);
    const list = all && typeof all === "object" ? all[root] : null;
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function recordRecent(root, path) {
  if (!root || !path) return;
  try {
    const raw = shared(RECENT_KEY);
    const all = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
    const prev = Array.isArray(all[root]) ? all[root] : [];
    all[root] = [path, ...prev.filter((p) => p !== path)].slice(0, 30);
    setShared(RECENT_KEY, all);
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
  if (!root || !path) return Promise.resolve(null);
  recordRecent(root, path);
  const name = path.split("/").pop();
  return openViewerTab(
    name,
    { kind: "file", root, path, on, ...(line ? { line } : {}) },
    line ? { jump: { line, query: "" } } : {},
  );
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
    this.cwd = loc.cwd;
    this.root = loc.cwd; // or, in a bare hub, its worktree once loadFiles() knows it
    this.space = loc.space;
    this.on = loc.on;
    this.rawQuery = "";
    this.allFiles = [];
    this.matched = null; // the files the last query matched
    this.recent = readRecent(this.root);
    this.filtered = [];
    this.ghItems = [];
    this.linearHit = null; // the Linear issue whose identifier was typed, listed above the files
    this.ghLoading = false;
    this.ghSeq = 0;
    this.ghDebounceSeq = 0;
    this.at = 0;
    this.loading = true;
    this.opening = false;
    this.error = null;
    this.scroll = ScrollHandle.new();
    this.handle = cx.focus_handle();

    this.input = InputState.new({ placeholder: "Go to file… (boot.nix:8) # for issues & PRs, or ENG-123" });
    this.input.on("change", (_e, cx) => {
      this.rawQuery = this.input.value();
      this.at = 0;
      if (this.isGhMode()) {
        this.scheduleGhSearch(cx);
      } else {
        this.recompute();
        this.lookUpLinear(cx);
      }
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
        this.root = await searchRoot(this.cwd, this.on);
        this.recent = readRecent(this.root);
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

    // What a longer query matches, its beginning matched too: typing on only looks at those again.
    const low = q.toLowerCase(), last = this.matched;
    const from = last?.of === this.allFiles && low.startsWith(last.q) ? last.paths : this.allFiles;
    const scored = [], paths = [];
    for (const path of from) {
      const m = fuzzyScore(path, q);
      if (!m) continue;
      paths.push(path);
      const rIdx = recentRank.get(path);
      const bonus = rIdx !== undefined ? Math.max(5, 40 - rIdx) : 0;
      scored.push({ path, score: m.score + bonus, indices: m.indices, recent: rIdx !== undefined });
    }
    this.matched = { of: this.allFiles, q: low, paths };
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

  isGhMode() {
    return (this.rawQuery ?? "").trimStart().startsWith("#");
  }

  // `ENG-123` may name a Linear issue as well as part of a file.
  lookUpLinear(cx) {
    const id = this.rawQuery.trim();
    this.linearHit = null;
    if (!LINEAR_ID.test(id) || checking() || !linearEnabled()) return;
    cx.spawn(async (cx2) => {
      const res = await linearCacheSearch(id, 1);
      const hit = res.items?.[0];
      if (this.rawQuery.trim() !== id || hit?.identifier.toUpperCase() !== id.toUpperCase()) return;
      this.linearHit = { qoKind: "linear", issue: hit };
      if (this.at > 0) this.at++; // the row chosen meanwhile moved down one
      cx2.notify();
    });
  }

  scheduleGhSearch(cx) {
    const dseq = ++this.ghDebounceSeq;
    const raw = (this.rawQuery ?? "").trimStart().slice(1).trim();
    const entry = findGithubRepo(published("hub.github"), { cwd: this.cwd, space: this.space }).entry;
    if ((!entry?.name && !linearEnabled()) || checking()) {
      this.ghItems = [];
      this.ghLoading = false;
      return;
    }
    this.ghLoading = true;
    cx.timer.after(35, (cx2) => {
      if (this.ghDebounceSeq !== dseq || !this.isGhMode()) return;
      this.runGhSearch(entry, raw, cx2);
    });
  }

  runGhSearch(entry, raw, cx) {
    const seq = ++this.ghSeq;
    const low = raw.toLowerCase();
    const wantsInsights = low === "insights" || (low.length >= 2 && "insights".startsWith(low));
    const q = raw
      ? (/(?:^|\s)-?(?:is|state):/i.test(raw) ? raw : `is:all ${raw}`)
      : "is:open";

    cx.spawn(async (cx2) => {
      try {
        // Linear's issues follow GitHub's, for words only: `label:` and the like mean GitHub's.
        const [res, linear] = await Promise.all([
          entry?.name ? ghCacheQuery(entry.name, {
            tab: "all",
            q,
            page: 1,
            pageSize: 25,
            repoPath: entry.repo,
            cwd: entry.repo,
          }) : null,
          raw && !/^\d+$/.test(raw) && !/(?:^|\s)-?[a-z-]+:/i.test(raw) && linearEnabled() ? linearCacheSearch(raw, 10) : null,
        ]);
        if (this.ghSeq !== seq) return;
        const list = [];
        if (wantsInsights && entry?.name) {
          list.push({
            qoKind: "gh-insights",
            entry,
            title: `Insights · ${entry.name}`,
          });
        }
        if (res?.ok && Array.isArray(res.items)) {
          for (const it of res.items) {
            list.push({ qoKind: "gh-item", item: it });
          }
        }
        const found = (linear?.items ?? []).map((issue) => ({ qoKind: "linear", issue }));
        if (LINEAR_ID.test(raw)) list.unshift(...found);
        else list.push(...found);
        this.ghItems = list;
        if (this.at >= this.ghItems.length) this.at = Math.max(0, this.ghItems.length - 1);
      } catch {
        if (this.ghSeq === seq) this.ghItems = [];
      } finally {
        if (this.ghSeq === seq) {
          this.ghLoading = false;
          cx2.notify();
        }
      }
    });
  }

  activeList() {
    return this.isGhMode() ? this.ghItems : this.linearHit ? [this.linearHit, ...this.filtered] : this.filtered;
  }

  move(delta, cx) {
    const list = this.activeList();
    if (!list.length) return;
    this.at = (this.at + delta + list.length) % list.length;
    this.scroll.scroll_to_item(this.at);
    cx.notify();
  }

  openItem(item, cx) {
    if (!item || this.opening) return;
    this.opening = true;
    if (item.qoKind === "gh-insights") {
      this.dismiss();
      openGhInsightsTab(item.entry);
      return;
    }
    if (item.qoKind === "linear") {
      this.dismiss();
      openLinearTab(item.issue);
      return;
    }
    if (item.qoKind === "gh-item") {
      this.dismiss();
      openGhTab(item.item.kind || "issue", item.item);
      return;
    }
    const { line } = parseQuery(this.rawQuery);
    this.dismiss();
    void openFileInViewer(this.root, this.on, item.path, line);
  }

  openSelected(cx) {
    this.openItem(this.activeList()[this.at], cx);
  }

  render() {
    const t = theme();
    const light = isLightTheme(t);
    const rootName = searchRootName(this.root, this.cwd);
    const { line } = parseQuery(this.rawQuery);

    const ghMode = this.isGhMode();
    const ghEntry = ghMode ? findGithubRepo(published("hub.github"), { cwd: this.cwd }).entry : null;
    const shown = this.activeList();

    const ghRowIcon = (it) => {
      const st = String(it.state || "OPEN").toUpperCase();
      if (it.kind === "pr") {
        if (st === "MERGED") return { icon: "assets/octicons/git-merge.svg", color: t.ansi5 ?? t.accent };
        if (st === "CLOSED") return { icon: "assets/octicons/git-pull-request-closed.svg", color: t.ansi1 ?? t.blocked };
        return { icon: "assets/octicons/git-pull-request.svg", color: t.accent };
      }
      return st === "CLOSED"
        ? { icon: "assets/octicons/issue-closed.svg", color: t.ansi5 ?? t.dim }
        : { icon: "assets/octicons/issue-opened.svg", color: t.ansi2 ?? t.done };
    };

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
        if (k === "enter" || k === "kp_enter") {
          cx.stop_propagation();
          this.openSelected(cx);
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
        .children(shown.map((item, idx) => {
          const active = idx === this.at;
          if (item.qoKind === "gh-insights") {
            return h_flex().id(`qo-${idx}`).h(32).flex_none().px(10).gap(8).items_center().rounded(6).cursor_pointer()
              .when(active, (el) => el.bg(t.selected))
              .hover((s) => s.bg(active ? t.selected : t.hover))
              .on_click((_e, cx) => this.openItem(item, cx))
              .child(svg("assets/octicons/table.svg").size(14).flex_none().text_color(t.accent))
              .child(div().flex_1().min_w(0).truncate().font_medium().text_color(t.foreground).child(item.title))
              .child(div().flex_none().text_size(10.5).text_color(t.dim).child("dashboard"));
          }
          if (item.qoKind === "gh-item") {
            const it = item.item;
            const ic = ghRowIcon(it);
            const st = String(it.state || "OPEN").toUpperCase();
            return h_flex().id(`qo-${idx}`).h(32).flex_none().px(10).gap(8).items_center().rounded(6).cursor_pointer()
              .when(active, (el) => el.bg(t.selected))
              .hover((s) => s.bg(active ? t.selected : t.hover))
              .on_click((_e, cx) => this.openItem(item, cx))
              .child(svg(ic.icon).size(14).flex_none().text_color(ic.color))
              .child(div().flex_none().text_size(11.5).text_color(t.dim).child(`#${it.number}`))
              .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(it.title))
              .when(Boolean(it.author), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(it.author)))
              .child(div().flex_none().px(5).py(1).rounded(4).bg(t.raised).text_size(9.5).font_semibold().text_color(ic.color).child(st));
          }
          if (item.qoKind === "linear") {
            const li = item.issue;
            return h_flex().id(`qo-${idx}`).h(32).flex_none().px(10).gap(8).items_center().rounded(6).cursor_pointer()
              .when(active, (el) => el.bg(t.selected))
              .hover((s) => s.bg(active ? t.selected : t.hover))
              .on_click((_e, cx) => this.openItem(item, cx))
              .child(svg("assets/icons/linear.svg").size(14).flex_none().text_color(t.accent))
              .child(div().flex_none().text_size(11.5).text_color(t.dim).child(li.identifier))
              .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(li.title))
              .when(Boolean(li.assignee), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(li.assignee)))
              .child(div().flex_none().px(5).py(1).rounded(4).bg(t.raised).text_size(9.5).font_semibold().text_color(t.muted).child(li.state));
          }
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
            .on_click((_e, cx) => this.openItem(item, cx))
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
        .when(Boolean(this.error) && !ghMode, (el) => el.child(div().p(12).text_size(12).text_color(t.ansi1).child(this.error)))
        .when((!this.error || ghMode) && shown.length === 0, (el) => el.child(
          div().p(14).text_size(12).text_color(t.dim).child(
            ghMode
              ? (!ghEntry?.name && !linearEnabled() ? "No GitHub repository in this space" : this.ghLoading ? "Searching the local cache…" : "No matching issues or PRs")
              : (this.loading ? "Indexing files…" : "No matching files"),
          ),
        )))
      // Footer hint
      .child(h_flex().h(26).flex_none().px(12).gap(12).items_center().border_t(1).border_color(t.border).bg(t.chrome).text_size(10.5).text_color(t.dim)
        .child("↑↓ navigate")
        .child("Enter open")
        .child(ghMode ? "#insights · #123 · label:…" : ":line · # issues/PRs · ENG-123")
        .child("Esc close")
        .child(div().flex_1())
        .when(ghMode && Boolean(ghEntry?.name), (el) => el.child(`${ghEntry.totalIndexed ?? 0} cached`))
        .when(!ghMode && !this.loading && this.allFiles.length > 0, (el) => el.child(`${this.allFiles.length} files`)));
  }
}
