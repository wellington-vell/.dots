// The side-panel buttons, as a rail on the window's right edge beside where the panel opens.
// tab-bar owns the panels: a click here sends it the same command its keys do.

import * as fs from "fs/promises";
import { View, div, svg } from "gpui-kit";
import { v_flex } from "gpui-base";
import { agents, exec, checking, run, theme, shared, setShared, notify, watchFolder } from "herdr";
import { published } from "./lib/published.js";
import { GIT_READ, location, publishChanges, shortcuts, layoutNow, refreshDue, watchRoot } from "./lib/workspace.js";
import { coordinatorDataDir, readCoordinatorFeedRaw, summarizeCoordinatorBadge } from "./lib/coordinator-feed.js";

const PANELS = [
  { id: "inbox", label: "Inbox", action: "tab-bar.inbox", icon: "mods/panel-rail/inbox.svg" },
  { id: "pulse", label: "How it's going", action: "tab-bar.pulse", icon: "mods/panel-rail/pulse.svg" },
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

export default class Rail extends View {
  init(_props, cx) {
    this.context = null;
    this.loading = false;
    this.windowActive = true;
    this._closed = false;
    this._coordWatch = null;
    this._coordRaw = null;
    this._coordInitialized = false;
    this._coordToasted = new Map();
    this._coordBadgeSig = "";
    this._coordPolling = false;
    if (checking()) return;
    this.refreshChanges(cx);
    this.startCoordinatorWatch(cx);
    cx.timer.every(500, (cx) => this.refreshIfDue(cx));
    cx.timer.every(5000, (cx) => this.pollCoordinators(cx));
  }

  close() {
    this._closed = true;
    if (this._coordWatch) {
      this._coordWatch.cancel();
      this._coordWatch = null;
    }
  }

  startCoordinatorWatch(cx) {
    this.pollCoordinators(cx);
    const dir = coordinatorDataDir();
    if (!dir) return;
    cx.spawn(async (cx2) => {
      await fs.mkdir(dir, { recursive: true }).catch(() => {});
      while (!this._closed) {
        const w = watchFolder(dir);
        this._coordWatch = w;
        const changes = await w;
        if (this._coordWatch === w) this._coordWatch = null;
        if (this._closed) break;
        if (Array.isArray(changes) && changes.some((p) => String(p).includes("coordinator-updates.json"))) {
          await this.pollCoordinatorsAsync(cx2);
        }
      }
    });
  }

  pollCoordinators(cx) {
    if (checking() || this._closed || this._coordPolling) return;
    cx.spawn(async (cx2) => this.pollCoordinatorsAsync(cx2));
  }

  async pollCoordinatorsAsync(cx) {
    if (checking() || this._closed || this._coordPolling) return;
    this._coordPolling = true;
    try {
      const { raw, data } = await readCoordinatorFeedRaw();
      if (this._closed) return;
      if (this._coordInitialized && raw === this._coordRaw) return;
      const prevInit = this._coordInitialized;
      this._coordRaw = raw;
      this._coordInitialized = true;

      for (const c of Object.values(data.coordinators)) {
        const ts = Number(c?.updatedAt || 0);
        if (!prevInit) {
          this._coordToasted.set(c.id, ts);
          continue;
        }
        const last = this._coordToasted.get(c.id) ?? 0;
        if (ts > last) {
          this._coordToasted.set(c.id, ts);
          if (c.notify || c.ask || c.status === "blocked" || c.status === "error") {
            const level = c.status === "blocked" || c.status === "error" || c.ask
              ? "warning"
              : c.status === "done" || c.status === "shipping"
                ? "success"
                : "info";
            notify({
              title: `${c.domain} · ${String(c.status || "update").toUpperCase()}`,
              body: c.ask ? `${c.summary} — ${c.ask}` : c.summary,
              level,
              timeout: 6000,
              action: { name: "tab-bar.pulse" },
            });
          }
        }
      }

      const badge = summarizeCoordinatorBadge(data);
      const sig = `${badge.unread}|${badge.urgent}|${badge.total}`;
      if (sig !== this._coordBadgeSig) {
        this._coordBadgeSig = sig;
        setShared("hub.pulse.badge", badge);
        cx.notify();
      }
    } finally {
      this._coordPolling = false;
    }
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
        const statusRes = await exec("git", [...GIT_READ, "status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: root, on });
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
    const loc = location();
    const here = JSON.stringify({ cwd: loc.cwd, on: loc.on });
    if (!checking()) {
      if (here !== this.context?.key) this.refreshChanges(cx);
      else this.refreshIfDue(cx);
    }
    const t = theme();
    const { panelOpen, panel } = layoutNow();
    const gh = published("hub.github");
    const lin = published("hub.linear");
    const count = inboxCount(gh);
    const ghCount = githubCounts(gh, loc);
    const linearCount = (lin?.issues ?? []).length;
    const pulseBadge = shared("hub.pulse.badge");
    const pulseUnread = Number(pulseBadge?.unread ?? 0) || 0;
    const pulseUrgent = Number(pulseBadge?.urgent ?? 0) || 0;
    const ch = shared("hub.changes");
    const changesCount = ch?.key === here ? (ch.count ?? 0) : 0;
    const st = shared("hub.settings") ?? {};
    const { keyFor } = shortcuts();
    const closeKey = keyFor("tab-bar.panel-toggle") || keyFor("tab-bar.panel-close");
    const closeTip = closeKey ? `Close panel (${closeKey})` : "Close panel";
    const button = ({ id, label, action, icon }) => {
      const on = panelOpen && panel === id;
      const badge = id === "inbox" ? count
        : id === "pulse" ? pulseUnread
        : id === "github" ? ghCount.total
        : id === "linear" ? linearCount
        : id === "changes" ? changesCount
        : 0;
      const counted = badge > 0;
      const badgeText = badge > 99 ? "99+" : String(badge);
      const badgeColor = id === "inbox" || (id === "pulse" && pulseUrgent > 0) ? t.blocked : t.accent;
      const shortcut = keyFor(action);
      const title = shortcut ? `${label} (${shortcut})` : label;
      const name = !counted ? title
        : id === "inbox" ? `${title} · ${badge} waiting`
        : id === "pulse" ? `${title} · ${badge} coordinator update${badge === 1 ? "" : "s"}${pulseUrgent > 0 ? ` (${pulseUrgent} needs input)` : ""}`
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
