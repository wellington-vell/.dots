// The side-panel buttons, as a rail on the window's right edge beside where the panel opens.
// tab-bar owns the panels: a click here sends it the same command its keys do.
//
// Other modules add buttons below them with ~/.config/herdr-app/rail.json, a list of
// { id, label, icon, command, args?, badge? }: a click runs that app command. `badge` is a JSON
// file, { count, alert?, tip? }, that whoever owns the button keeps up to date.

import { View, div, svg } from "gpui-kit";
import { v_flex } from "gpui-base";
import { agents, appHome, exec, checking, home, readTextFile, run, theme, shared } from "herdr";
import { published } from "./lib/published.js";
import { GIT_READ, changesState, location, nextChanges, publishChanges, resolveGitRoot, shortcuts, layoutNow, refreshDue, watchRoot } from "./lib/workspace.js";

const PANELS = [
  { id: "inbox", label: "Inbox", action: "tab-bar.inbox", icon: "mods/panel-rail/inbox.svg" },
  { id: "github", label: "GitHub (Issues & PRs)", action: "tab-bar.github", icon: "mods/panel-rail/github.svg" },
  { id: "linear", label: "Linear", action: "tab-bar.linear", icon: "assets/icons/linear.svg" },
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

// Keep in step with inbox-panel's sections.
function inboxCount(gh) {
  const dismissed = shared("hub.inbox.dismissed") ?? {};
  return agents().filter((a) => a.status === "blocked" || (a.status === "done" && dismissed[a.address] !== (a.since ?? a.seq))).length +
    (gh?.prs ?? []).filter((p) => p.ci === "fail").length +
    (gh?.reviews ?? []).length;
}

function githubCounts(gh, { cwd, space }) {
  const repos = gh?.repos ?? {};
  let entry = null;
  if (cwd) {
    for (const [root, candidate] of Object.entries(repos)) {
      if ((cwd === root || cwd.startsWith(`${root}/`)) && (!entry || root.length > entry.repo.length)) {
        entry = candidate;
      }
    }
  }
  if (!entry) {
    const mapped = space ? gh?.spaceRepos?.[space] : null;
    entry = mapped && repos[mapped] ? repos[mapped] : null;
  }
  if (!entry) return { prs: 0, issues: 0, total: 0 };
  const prs = Number(entry.prTotal ?? entry.prs?.length ?? 0) || 0;
  const issues = Number(entry.issueTotal ?? entry.issues?.length ?? 0) || 0;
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
      if (runForce) this.refreshChanges(cx);
      else this.refreshIfDue(cx);
    });
  }

  refreshIfDue(cx) {
    if (refreshDue(this)) this.refreshChanges(cx);
  }

  refreshChanges(cx) {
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
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        await cx.sleep(0);
        prevWatch?.pending?.cancel();
        if (!this.current(context)) return;
        const started = Date.now();
        const root = await resolveGitRoot(cwd, on);
        if (!this.current(context)) return;
        if (!root) {
          context.pollAt = Date.now() + 60_000;
          publishChanges(context.key, null, 0);
          return;
        }
        watchRoot(this, root, context, cx);
        const statusRes = await exec("git", [...GIT_READ, "status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: root, on });
        if (!this.current(context)) return;
        const finished = Date.now(), duration = finished - started;
        const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
        context.watchAt = finished + Math.max(1500, delay);
        context.pollAt = finished + Math.max(context.watch ? 30000 : 10000, delay);
        if (context.dirtyAt <= started) context.dirtyAt = 0;
        if (statusRes.code !== 0) return;
        publishChanges(context.key, root, countPorcelain(statusRes.stdout));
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
    const count = inboxCount(gh);
    const ghCount = githubCounts(gh, loc);
    const linearCount = (lin?.issues ?? []).length;
    const ch = changesState();
    const changesCount = ch?.key === here ? (ch.count ?? 0) : 0;
    const st = shared("hub.settings") ?? {};
    const { keyFor } = shortcuts();
    const closeKey = keyFor("tab-bar.panel-toggle") || keyFor("tab-bar.panel-close");
    const closeTip = closeKey ? `Close panel (${closeKey})` : "Close panel";
    const button = ({ id, label, action, icon }) => {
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
        .on_click(() => run(`tab-bar.${id}`))
        .child(svg(icon).size(16))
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
          .on_click(() => run("tab-bar.panel-close"))
          .child(svg("mods/workspace-chrome/x.svg").size(14))
      ));
  }
}
