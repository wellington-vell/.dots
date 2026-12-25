// The side-panel buttons, as a rail on the window's right edge beside where the panel opens.
// tab-bar owns the panels: a click here sends it the same command its keys do.
//
// Other modules add buttons below them with ~/.config/herdr-app/rail.json, a list of
// { id, label, icon, command, args?, badge? }: a click runs that app command. `badge` is a JSON
// file, { count, alert?, tip? }, that whoever owns the button keeps up to date.

import { View, div, svg } from "gpui-kit";
import { v_flex } from "gpui-base";
import { agents, appHome, checking, home, readTextFile, run, theme, shared } from "herdr";
import { published } from "./lib/published.js";
import { PANELS, closePanel, layoutNow, togglePanel } from "./lib/layout-feed.js";
import { changesState, countStatus, nextChanges, publishChanges, repoStatus, resolveGitRoot } from "./lib/git.js";
import { findGithubRepo } from "./lib/github-store.js";
import { inboxCount } from "./lib/inbox.js";
import { location } from "./lib/workspace.js";
import { shortcuts } from "./lib/shortcuts.js";
import { refreshDue, watchRoot } from "./lib/folder-watch.js";

const ICONS = {
  inbox: "mods/panel-rail/inbox.svg",
  github: "mods/panel-rail/github.svg",
  linear: "assets/icons/linear.svg",
  files: "mods/files/file.svg",
  search: "mods/workspace-chrome/search.svg",
  changes: "mods/changes/changes.svg",
};

const locKey = () => { const { cwd, on } = location(); return JSON.stringify({ cwd, on }); };

function githubCounts(gh, loc) {
  const { entry } = findGithubRepo(gh, loc);
  const prs = Number(entry?.prTotal ?? entry?.prs?.length ?? 0) || 0;
  const issues = Number(entry?.issueTotal ?? entry?.issues?.length ?? 0) || 0;
  return { prs, issues, total: prs + issues };
}

async function readJson(path) {
  try {
    return JSON.parse(await readTextFile(path.replace(/^~(?=\/)/, home())));
  } catch {
    return null;
  }
}

async function readExtra() {
  const listed = await readJson(`${appHome()}/rail.json`);
  const buttons = (Array.isArray(listed) ? listed : []).filter((b) => b?.id && b.label && b.icon && b.command);
  return Promise.all(buttons.map(async (b) => ({ ...b, badge: b.badge ? await readJson(b.badge) : null })));
}

export default class Rail extends View {
  init(_props, cx) {
    this.extra = [];
    this.context = null;
    this.loading = false;
    this.refreshQueued = false;
    this.refreshQueuedForce = false;
    this.windowActive = true;
    this.closed = false;
    if (checking()) return;
    this.scheduleRefresh(cx, true);
    cx.timer.every(500, (cx) => this.refreshIfDue(cx));
    this.refreshExtra(cx);
    cx.timer.every(5000, (cx) => this.refreshExtra(cx));
    cx.spawn(async (cx) => {
      while (!this.closed) {
        await nextChanges();
        if (this.closed) break;
        cx.notify();
      }
    });
  }

  close() {
    this.closed = true;
    this.context?.watch?.pending?.cancel();
  }

  refreshExtra(cx) {
    cx.spawn(async (cx) => {
      const extra = await readExtra();
      if (JSON.stringify(extra) === JSON.stringify(this.extra)) return;
      this.extra = extra;
      cx.notify();
    });
  }

  current(context) {
    return this.context === context && locKey() === context.key;
  }

  scheduleRefresh(cx, force = false) {
    this.refreshQueuedForce ||= force;
    if (this.refreshQueued) return;
    this.refreshQueued = true;
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      const runForce = this.refreshQueuedForce;
      this.refreshQueued = false;
      this.refreshQueuedForce = false;
      if (runForce) this.refreshChanges(cx, true);
      else this.refreshIfDue(cx);
    });
  }

  refreshIfDue(cx) {
    if (refreshDue(this)) this.refreshChanges(cx);
  }

  refreshChanges(cx, force = false) {
    const { cwd, on } = location(), next = locKey();
    const prevWatch = next !== this.context?.key ? this.context?.watch : null;
    if (next !== this.context?.key) {
      this.context = { key: next, on, dirtyAt: 0 };
      this.loading = false;
    }
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      prevWatch?.pending?.cancel();
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      publishChanges(context.key, null, 0);
      return;
    }
    const { panels, panelOpen, panel } = layoutNow();
    if (panelOpen && panel === "changes" && panels.includes("changes")) {
      prevWatch?.pending?.cancel();
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = context.watchAt = now + 10000;
      return;
    }
    if (this.loading) return;
    if (context.catchUp && !context.dirtyAt) context.dirtyAt = now + 1;
    const request = {
      after: context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting: force,
      urgent: force || context.catchUp,
      allowInactive: force,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        await cx.sleep(0);
        prevWatch?.pending?.cancel();
        if (!this.current(context)) return;
        const root = await resolveGitRoot(cwd, on);
        if (!this.current(context)) return;
        if (!root) {
          context.pollAt = Date.now() + 60_000;
          publishChanges(context.key, null, 0);
          return;
        }
        watchRoot(this, root, context, cx);
        const scan = await repoStatus(root, on, request, cx, () => this.context === context);
        if (!scan || !this.current(context)) return;
        const { status, started } = scan;
        context.lastStatus = started;
        context.watchAt = scan.watchAt;
        context.pollAt = context.watch ? Math.max(scan.pollAt, started + 30000) : scan.pollAt;
        if (context.dirtyAt <= started) context.dirtyAt = 0;
        if (status?.code === 0) publishChanges(context.key, root, countStatus(status.stdout));
      } catch {
      } finally {
        if (this.context === context) this.loading = false;
      }
    });
  }

  render(cx) {
    const loc = location();
    const here = JSON.stringify({ cwd: loc.cwd, on: loc.on });
    if (!checking()) {
      if (here !== this.context?.key) this.scheduleRefresh(cx, true);
      else if (refreshDue(this)) this.scheduleRefresh(cx, false);
    }
    const t = theme();
    const { panelOpen, panel } = layoutNow();
    const gh = published("hub.github");
    const lin = published("hub.linear");
    const count = inboxCount(agents(), gh);
    const ghCount = githubCounts(gh, loc);
    const linearCount = (lin?.issues ?? []).length;
    const ch = changesState();
    const changesCount = ch?.key === here ? (ch.count ?? 0) : 0;
    const st = shared("hub.settings") ?? {};
    const { keyFor } = shortcuts();
    const closeKey = keyFor("tab-bar.panel-toggle") || keyFor("tab-bar.panel-close");
    const closeTip = closeKey ? `Close panel (${closeKey})` : "Close panel";
    const button = ({ id, label, action }) => {
      const on = panelOpen && panel === id;
      const badge = id === "inbox" ? count
        : id === "github" ? ghCount.total
        : id === "linear" ? linearCount
        : id === "changes" ? changesCount
        : 0;
      const counted = badge > 0;
      const badgeText = badge > 99 ? "99+" : String(badge);
      const badgeColor = id === "inbox" ? t.blocked : t.accent;
      const shortcut = keyFor(action);
      const title = shortcut ? `${label} (${shortcut})` : label;
      const name = !counted ? title
        : id === "inbox" ? `${title} · ${badge} waiting`
        : id === "github" ? `${title} · ${ghCount.prs} PR${ghCount.prs === 1 ? "" : "s"}, ${ghCount.issues} issue${ghCount.issues === 1 ? "" : "s"}`
        : id === "linear" ? `${title} · ${badge} ${badge === 1 ? "issue" : "issues"}`
        : `${title} · ${badge} modified`;
      return v_flex().id(`rail-${id}`).w(30).py(7).gap(3).flex_none().items_center().rounded(6)
        .bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted).hover(s => s.bg(t.hover))
        .tooltip(name).accessibility_label(name)
        .on_click(() => togglePanel(id))
        .child(svg(ICONS[id]).size(16))
        .when(counted, el => el.child(div().text_size(10.5).font_semibold().text_color(badgeColor).child(badgeText)));
    };
    const extraButton = ({ id, label, icon, command, args, badge }) => {
      const n = Number(badge?.count) || 0;
      const name = badge?.tip ? `${label} · ${badge.tip}` : label;
      return v_flex().id(`rail-extra-${id}`).w(30).py(7).gap(3).flex_none().items_center().rounded(6)
        .bg(t.chrome).text_color(t.muted).hover((s) => s.bg(t.hover))
        .tooltip(name).accessibility_label(name)
        .on_click(() => run(command, args ?? {}))
        .child(svg(icon).size(16))
        .when(n > 0, (el) => el.child(div().text_size(10.5).font_semibold().text_color(badge.alert ? t.blocked : t.accent).child(n > 99 ? "99+" : String(n))));
    };
    return v_flex().size_full().py(8).gap(4).items_center().bg(t.chrome)
      .children(PANELS.filter((p) =>
        (p.id !== "linear" || st.linear?.enabled !== false) &&
        (p.id !== "github" || st.github?.enabled !== false)
      ).map(button))
      .children(this.extra.map(extraButton))
      .child(div().flex_1())
      .when(panelOpen, (el) => el.child(
        v_flex().id("rail-close-panel").w(30).h(28).flex_none().items_center().justify_center().rounded(6).cursor_pointer()
          .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip(closeTip).accessibility_label(closeTip)
          .on_click(() => closePanel())
          .child(svg("mods/workspace-chrome/x.svg").size(14))
      ));
  }
}
