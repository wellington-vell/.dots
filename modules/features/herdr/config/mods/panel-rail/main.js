// The side-panel buttons, as a rail on the window's right edge beside where the panel opens.
// tab-bar owns the panels: a click here sends it the same command its keys do.

import { View, div, svg } from "gpui-kit";
import { v_flex } from "gpui-base";
import { agents, exec, checking, run, theme, shared, setShared, layout, } from "herdr";
import { published } from "./lib/published.js";
import { location, shortcuts, findNode, refreshDue, watchRoot } from "./lib/workspace.js";

const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];

const PANELS = [
  { id: "inbox", label: "Inbox", action: "tab-bar.inbox", icon: "mods/panel-rail/inbox.svg" },
  { id: "github", label: "GitHub (Issues & PRs)", action: "tab-bar.github", icon: "mods/panel-rail/github.svg" },
  { id: "linear", label: "Linear", action: "tab-bar.linear", icon: "mods/panel-rail/linear.svg" },
  { id: "files", label: "Files", action: "tab-bar.files", icon: "mods/files/file.svg" },
  { id: "search", label: "Search", action: "tab-bar.search-open", icon: "mods/workspace-chrome/search.svg" },
  { id: "changes", label: "Changes", action: "tab-bar.changes", icon: "mods/changes/changes.svg" },
];

const locKey = () => { const { cwd, on } = location(); return JSON.stringify({ cwd, on }); };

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
  const prev = shared("hub.changes");
  if (prev?.key !== key || prev?.count !== count) {
    setShared("hub.changes", { key, root, count });
  }
}

// Keep in step with inbox-panel's sections.
function inboxCount() {
  const dismissed = shared("hub.inbox.dismissed") ?? {}, gh = published("hub.github");
  return agents().filter((a) => a.status === "blocked" || (a.status === "done" && dismissed[a.address] !== (a.since ?? a.seq))).length +
    (gh?.prs ?? []).filter((p) => p.ci === "fail").length +
    (gh?.reviews ?? []).length;
}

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

  refreshIfDue(cx) {
    if (refreshDue(this)) this.refreshChanges(cx);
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
        watchRoot(this, root, context, cx);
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
    const here = locKey();
    if (!checking()) {
      if (here !== this.context?.key) this.refreshChanges(cx);
      else this.refreshIfDue(cx);
    }
    const t = theme();
    const root = layout(), panel = findNode(root, "panel"), body = findNode(root, "panel-body");
    const count = inboxCount();
    const ch = shared("hub.changes");
    const changesCount = ch?.key === here ? (ch.count ?? 0) : 0;
    const st = shared("hub.settings") ?? {};
    const { keyFor } = shortcuts();
    const panelOpen = Boolean(panel && !panel.hidden);
    const closeKey = keyFor("tab-bar.panel-toggle") || keyFor("tab-bar.panel-close");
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
        .on_click(() => run(`tab-bar.${id}`))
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
          .on_click(() => run("tab-bar.panel-close"))
          .child(svg("mods/workspace-chrome/x.svg").size(14))
      ));
  }
}
