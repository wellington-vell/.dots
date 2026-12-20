// The side-panel buttons, as a rail on the window's right edge beside where the panel opens.
// cc-tabs owns the panels: a click here sends it the same command its keys do.

import { View, div, svg } from "gpui-kit";
import { v_flex } from "gpui-base";
import { agents, spaces, panes, focused, exec, watchFolder, window, checking, run, theme, shared, setShared, layout, keys } from "herdr";

const spaceCwd = globalThis[Symbol.for("herdr.spaceCwd.v1")] ??= new Map();
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];

const KEY_LABEL = { escape: "Esc", enter: "Enter", space: "Space", tab: "Tab", backspace: "Backspace", up: "↑", down: "↓", left: "←", right: "→" };
function formatKey(spec) {
  if (!spec) return "";
  const mac = window()?.platform === "macos";
  const mod = { cmd: mac ? "⌘" : "Ctrl+", ctrl: mac ? "⌃" : "Ctrl+", shift: mac ? "⇧" : "Shift+", alt: mac ? "⌥" : "Alt+", option: mac ? "⌥" : "Alt+" };
  const parts = spec.endsWith("--") ? [...spec.slice(0, -2).split("-"), "-"] : spec.split("-");
  return parts.map((p) => {
    const lo = p.toLowerCase();
    return mod[lo] ?? KEY_LABEL[lo] ?? (p.length === 1 ? p.toUpperCase() : p[0].toUpperCase() + p.slice(1));
  }).join("");
}
function keyFor(action, section = "global") {
  const b = keys().find((k) => k.section === section && k.action === action);
  return formatKey(b?.keys);
}

const PANELS = [
  { id: "inbox", label: "Inbox", action: "cc-tabs.inbox", icon: "mods/cc-tabs/inbox.svg" },
  { id: "github", label: "GitHub (Issues & PRs)", action: "cc-tabs.github", icon: "mods/cc-tabs/github.svg" },
  { id: "linear", label: "Linear", action: "cc-tabs.linear", icon: "mods/cc-tabs/linear.svg" },
  { id: "files", label: "Files", action: "cc-tabs.files", icon: "mods/files/file.svg" },
  { id: "search", label: "Search", action: "cc-tabs.search-open", icon: "mods/workspace-chrome/search.svg" },
  { id: "changes", label: "Changes", action: "cc-tabs.changes", icon: "mods/changes/changes.svg" },
];

function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  const liveCwd = pane?.cwd || f?.cwd;
  if (space?.id && liveCwd) spaceCwd.set(space.id, liveCwd);
  const cwd = liveCwd || (space?.id ? spaceCwd.get(space.id) : null) || space?.folder;
  return { cwd, on };
}
const locKey = () => JSON.stringify(location());

function countPorcelain(stdout) {
  const tokens = stdout.split("\0");
  let count = 0;
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0], y = entry[1];
    if (x === "R" || x === "C" || y === "R" || y === "C") i++;
    if ((x === "?" && y === "?") || x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) {
      count++;
      continue;
    }
    if (x !== " ") count++;
    if (y !== " ") count++;
  }
  return count;
}

function publishChanges(key, root, count) {
  const prev = shared("cc.changes");
  if (prev?.key !== key || prev?.count !== count) {
    setShared("cc.changes", { key, root, count });
  }
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// Keep in step with cc-inbox's sections.
const inboxCount = () =>
  agents().filter((a) => a.status === "blocked" || (a.status === "done" && shared("cc.inbox.dismissed")?.[a.address] !== (a.since ?? a.seq))).length +
  (shared("cc.github")?.prs ?? []).filter((p) => p.ci === "fail").length +
  (shared("cc.github")?.reviews ?? []).length;

export default class Rail extends View {
  init(_props, cx) {
    this.context = null;
    this.loading = false;
    this.windowActive = true;
    if (checking()) return;
    this.refreshChanges(cx);
    cx.timer.every(500, (cx) => this.refreshIfDue(cx));
  }

  current(context) {
    return this.context === context && locKey() === context.key;
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async (cx) => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refreshChanges(cx);
  }

  refreshChanges(cx) {
    const { cwd, on } = location(), next = locKey();
    if (next !== this.context?.key) {
      this.context?.watch?.pending?.cancel();
      this.context = { key: next, on, dirtyAt: 0 };
      this.loading = false;
    }
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      publishChanges(context.key, null, 0);
      return;
    }
    if (this.loading) return;
    if (context.catchUp && !context.dirtyAt) context.dirtyAt = now + 1;
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const started = Date.now();
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
        if (!this.current(context)) return;
        if (top.code !== 0) {
          publishChanges(context.key, null, 0);
          return;
        }
        const root = top.stdout.trim();
        this.watch(root, context, cx);
        const statusRes = await exec("git", [...READ, "status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: root, on });
        if (!this.current(context)) return;
        const finished = Date.now(), duration = finished - started;
        const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
        context.watchAt = finished + delay;
        context.pollAt = finished + Math.max(10000, delay);
        if (context.dirtyAt <= started) context.dirtyAt = 0;
        if (statusRes.code !== 0) return;
        publishChanges(context.key, root, countPorcelain(statusRes.stdout));
      } catch {
      } finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  render(cx) {
    if (!checking()) {
      if (locKey() !== this.context?.key) this.refreshChanges(cx);
      else this.refreshIfDue(cx);
    }
    const t = theme();
    const root = layout(), panel = find(root, "panel"), body = find(root, "panel-body");
    const count = inboxCount();
    const ch = shared("cc.changes");
    const changesCount = ch?.key === locKey() ? (ch.count ?? 0) : 0;
    const st = shared("cc.settings") ?? {};
    const panelOpen = Boolean(panel && !panel.hidden);
    const closeKey = keyFor("cc-tabs.panel-toggle") || keyFor("cc-tabs.panel-close");
    const closeTip = closeKey ? `Close panel (${closeKey})` : "Close panel";
    const button = ({ id, label, action, icon }) => {
      const on = panelOpen && body?.active === id;
      const badge = id === "inbox" ? count : id === "changes" ? changesCount : 0;
      const counted = badge > 0;
      const badgeText = badge > 99 ? "99+" : String(badge);
      const badgeColor = id === "inbox" ? t.blocked : t.accent;
      const shortcut = keyFor(action);
      const title = shortcut ? `${label} (${shortcut})` : label;
      const name = !counted ? title
        : id === "inbox" ? `${title} · ${badge} waiting`
        : `${title} · ${badge} modified`;
      return v_flex().id(`rail-${id}`).w(30).py(7).gap(3).flex_none().items_center().rounded(6)
        .bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted).hover(s => s.bg(t.hover))
        .tooltip(name).accessibility_label(name)
        .on_click(() => run(`cc-tabs.${id}`))
        .child(svg(icon).size(16))
        .when(counted, el => el.child(div().text_size(10.5).font_semibold().text_color(badgeColor).child(badgeText)));
    };
    return v_flex().size_full().py(8).gap(4).items_center().bg(t.chrome)
      .children(PANELS.filter((p) =>
        (p.id !== "linear" || st.linear?.enabled !== false) &&
        (p.id !== "github" || st.github?.enabled !== false)
      ).map(button))
      .child(div().flex_1())
      .when(panelOpen, (el) => el.child(
        v_flex().id("rail-close-panel").w(30).h(28).flex_none().items_center().justify_center().rounded(6).cursor_pointer()
          .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip(closeTip).accessibility_label(closeTip)
          .on_click(() => run("cc-tabs.panel-close"))
          .child(svg("mods/workspace-chrome/x.svg").size(14))
      ));
  }
}
