// "How it's going" workspace & daily pulse:
// - Compact right-side panel on the rail with live agents, today/7d git commits & dirty repos,
//   open/failing PRs, Linear in-progress tickets, API quota pace, and 1-click AI Briefing.
// - Full-tab dashboard (props.dashboard = true) modeled on Machine & Agent Insights.

import * as fs from "fs/promises";
import { View } from "gpui-kit";
import { ScrollHandle } from "gpui-base";
import {
  spaces,
  panes,
  agents,
  shared,
  setShared,
  theme,
  run,
  exec,
  hc,
  notify,
  props,
  window,
  checking,
  knownAgents,
  openOverlay,
  watchFolder,
} from "herdr";
import { published } from "./lib/published.js";
import { openGhTab, openLinearTab } from "./lib/issue-tabs.js";
import { openViewerTab } from "./lib/viewer-tabs.js";
import { GIT_READ, panelHidden } from "./lib/workspace.js";
import { publishUiContext } from "./lib/ui-context.js";
import {
  coordinatorDataDir,
  emptyCoordinatorFeed,
  readCoordinatorFeedRaw,
  mutateCoordinatorFeed,
  summarizeCoordinatorBadge,
} from "./lib/coordinator-feed.js";
import {
  analyzePulse,
  buildPulseBriefingTask,
  renderPulseSidePanel,
  renderPulseDashboard,
} from "./pulse.js";

const GIT_CACHE_KEY = Symbol.for("herdr.pulseGit.v1");
const COORD_CACHE_KEY = Symbol.for("herdr.pulseCoord.v1");
const SCAN_TTL_MS = 45_000;
const EXAMPLE_PULSE_CMD = 'herdr-pulse post --domain "my-task" --status flowing --progress 1/3 --summary "Started implementation" --next "Run tests"';

function gitCache() {
  return (globalThis[GIT_CACHE_KEY] ??= {
    today: { repos: [], at: 0, loading: false },
    "7d": { repos: [], at: 0, loading: false },
  });
}

function coordCache() {
  return (globalThis[COORD_CACHE_KEY] ??= {
    data: emptyCoordinatorFeed(),
    raw: null,
    initialized: false,
    badgeSig: "",
    polling: false,
  });
}

function countPorcelain(stdout) {
  const tokens = String(stdout || "").split("\0");
  let count = 0;
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0], y = entry[1];
    if (x === "R" || x === "C" || y === "R" || y === "C") i++;
    count++;
  }
  return count;
}

async function scanRepo(folder, on, timeframe) {
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder, on, timeout: 6000 }).catch(() => null);
  if (!top || top.code !== 0) return null;
  const root = top.stdout.trim();
  if (!root) return null;
  const sinceArg = timeframe === "7d" ? "--since=7 days ago" : "--since=midnight";

  const [branchRes, statusRes, logRes, numstatRes] = await Promise.all([
    exec("git", [...GIT_READ, "rev-parse", "--abbrev-ref", "HEAD"], { cwd: root, on, timeout: 6000 }).catch(() => null),
    exec("git", [...GIT_READ, "status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: root, on, timeout: 6000 }).catch(() => null),
    exec("git", [...GIT_READ, "log", sinceArg, "-n", "60", "--format=%H%x1f%h%x1f%ct%x1f%cr%x1f%an%x1f%s"], { cwd: root, on, timeout: 8000 }).catch(() => null),
    exec("git", [...GIT_READ, "log", sinceArg, "-n", "60", "--numstat", "--format="], { cwd: root, on, timeout: 8000 }).catch(() => null),
  ]);

  const branch = branchRes?.code === 0 ? branchRes.stdout.trim() : "";
  const dirty = statusRes?.code === 0 ? countPorcelain(statusRes.stdout) : 0;

  const recent = [];
  const commitTimestamps = [];
  if (logRes?.code === 0 && logRes.stdout) {
    for (const line of logRes.stdout.split("\n")) {
      if (!line.trim()) continue;
      const [fullHash, hash, ct, when, author, subject] = line.split("\x1f");
      if (!hash) continue;
      const ts = Number(ct) || 0;
      if (ts > 0) commitTimestamps.push(ts);
      recent.push({ fullHash, hash, ts, when: when || "", author: author || "", subject: subject || "" });
    }
  }

  let additions = 0;
  let deletions = 0;
  if (numstatRes?.code === 0 && numstatRes.stdout) {
    for (const line of numstatRes.stdout.split("\n")) {
      const m = /^(\d+)\t(\d+)\t/.exec(line);
      if (m) {
        additions += Number(m[1]) || 0;
        deletions += Number(m[2]) || 0;
      }
    }
  }

  return {
    root,
    name: root.split(/[\\/]/).filter(Boolean).pop() || root,
    on: on ?? null,
    branch,
    dirty,
    commits: recent.length,
    additions,
    deletions,
    commitTimestamps,
    recent,
  };
}

export default class PulsePanel extends View {
  init(initialProps, cx) {
    const p = initialProps ?? props() ?? {};
    this.isDashboard = Boolean(p.dashboard);
    this.scroll = this.isDashboard ? ScrollHandle.new() : null;
    this.timeframe = localStorage.getItem("pulse.timeframe") === "7d" ? "7d" : "today";
    this.reviewAgents = [];
    this.scanSeq = 0;
    this._closed = false;
    this._coordWatch = null;

    if (!checking()) {
      this.startCoordinatorWatch(cx);
      this.maybeScanGit(cx, false);
      cx.timer.every(5_000, (cx2) => this.refreshCoordinators(cx2, false));
      cx.timer.every(30_000, (cx2) => this.tick(cx2));
      cx.spawn(async (cx2) => {
        const machine = spaces().find((s) => s.active)?.machine ?? null;
        const list = await knownAgents({ on: machine }).catch(() => null);
        if (Array.isArray(list)) {
          this.reviewAgents = list.filter((a) => a?.installed && a?.run?.length && a.key !== "opencode");
          cx2.notify();
        }
      });
    }
  }

  publishBadge(data) {
    const cache = coordCache();
    const badge = summarizeCoordinatorBadge(data);
    const sig = `${badge.unread}|${badge.urgent}|${badge.total}`;
    if (cache.badgeSig === sig) return;
    cache.badgeSig = sig;
    setShared("hub.pulse.badge", badge);
  }

  startCoordinatorWatch(cx) {
    this.refreshCoordinators(cx, true);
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
          await this.refreshCoordinatorsAsync(cx2, true);
        }
      }
    });
  }

  refreshCoordinators(cx, force = false) {
    if (checking() || this._closed) return;
    const cache = coordCache();
    if (cache.polling) return;
    cx.spawn(async (cx2) => this.refreshCoordinatorsAsync(cx2, force));
  }

  async refreshCoordinatorsAsync(cx, force = false) {
    if (checking() || this._closed) return;
    const cache = coordCache();
    if (cache.polling) return;
    cache.polling = true;
    try {
      const { raw, data } = await readCoordinatorFeedRaw();
      if (this._closed) return;
      if (!force && cache.initialized && raw === cache.raw) return;
      cache.data = data;
      cache.raw = raw;
      cache.initialized = true;
      this.publishBadge(data);
      cx.notify();
    } finally {
      cache.polling = false;
    }
  }

  focusCoordinator(c) {
    if (c?.terminal) {
      run("agent.focus", { terminal: c.terminal });
      return;
    }
    if (c?.cwd) {
      const sp = spaces().find((s) => s.folder && (c.cwd === s.folder || c.cwd.startsWith(`${s.folder}/`)));
      if (sp) run("space.select", { id: sp.id });
    }
  }

  ackCoordinator(id, cx) {
    const cache = coordCache();
    cx.spawn(async (cx2) => {
      const next = await mutateCoordinatorFeed((d) => {
        if (d.coordinators[id]) d.coordinators[id].ackedAt = Date.now();
      }, cache.data);
      cache.data = next;
      cache.raw = JSON.stringify(next, null, 2) + "\n";
      this.publishBadge(next);
      cx2.notify();
    });
  }

  ackAllCoordinators(cx) {
    const cache = coordCache();
    cx.spawn(async (cx2) => {
      const now = Date.now();
      const next = await mutateCoordinatorFeed((d) => {
        for (const c of Object.values(d.coordinators)) c.ackedAt = now;
      }, cache.data);
      cache.data = next;
      cache.raw = JSON.stringify(next, null, 2) + "\n";
      this.publishBadge(next);
      cx2.notify();
    });
  }

  dismissCoordinator(id, cx) {
    const cache = coordCache();
    cx.spawn(async (cx2) => {
      const next = await mutateCoordinatorFeed((d) => {
        delete d.coordinators[id];
      }, cache.data);
      cache.data = next;
      cache.raw = JSON.stringify(next, null, 2) + "\n";
      this.publishBadge(next);
      cx2.notify();
    });
  }

  answerCoordinator(c, choice, cx) {
    const cache = coordCache();
    cx.spawn(async (cx2) => {
      if (c?.terminal) {
        await hc(["send", c.terminal, choice]).catch(() => null);
      }
      const now = Date.now();
      const next = await mutateCoordinatorFeed((d) => {
        const cur = d.coordinators[c.id];
        if (cur) {
          cur.answered = { choice, at: now };
          cur.ackedAt = now;
          if (cur.status === "blocked") cur.status = "flowing";
        }
      }, cache.data);
      cache.data = next;
      cache.raw = JSON.stringify(next, null, 2) + "\n";
      this.publishBadge(next);
      notify({ title: `Sent to ${c.domain}`, body: choice, level: "success", timeout: 2500 });
      cx2.notify();
    });
  }

  close() {
    this._closed = true;
    if (this._coordWatch) {
      this._coordWatch.cancel();
      this._coordWatch = null;
    }
    try { this.scroll?.release(); } catch {}
  }

  isShown() {
    if (window()?.visible === false) return false;
    return this.isDashboard || !panelHidden("pulse");
  }

  tick(cx) {
    if (!this.isShown()) return;
    this.maybeScanGit(cx, false);
    cx.notify();
  }

  maybeScanGit(cx, force = false, knownSpaces = null, knownPanes = null) {
    if (checking()) return;
    const tf = this.timeframe;
    const slot = gitCache()[tf];
    if (slot.loading) return;
    if (!force && slot.at > 0 && Date.now() - slot.at < SCAN_TTL_MS) return;
    if (!force && !this.isShown()) return;

    const allSpaces = knownSpaces ?? spaces();
    const allPanes = knownPanes ?? panes();
    const seen = new Set();
    const targets = [];
    for (const sp of allSpaces) {
      const tabIds = new Set((sp?.tabs ?? []).map((tb) => tb.id));
      const folder = sp?.folder || allPanes.find((pn) => tabIds.has(pn.tab) && pn.cwd)?.cwd;
      if (!folder) continue;
      const k = `${sp.machine ?? ""}:${folder}`;
      if (seen.has(k)) continue;
      seen.add(k);
      targets.push({ folder, on: sp.machine ?? null });
    }

    slot.loading = true;
    const seq = ++this.scanSeq;
    cx.notify();

    cx.spawn(async (cx2) => {
      try {
        const raw = await Promise.all(targets.slice(0, 12).map((t) => scanRepo(t.folder, t.on, tf)));
        if (this.scanSeq !== seq) return;
        const byRoot = new Map();
        for (const r of raw) {
          if (!r) continue;
          const rk = `${r.on ?? ""}:${r.root}`;
          if (!byRoot.has(rk)) byRoot.set(rk, r);
        }
        slot.repos = [...byRoot.values()].sort((a, b) => b.commits - a.commits || b.dirty - a.dirty || a.name.localeCompare(b.name));
        slot.at = Date.now();
      } finally {
        slot.loading = false;
        cx2.notify();
      }
    });
  }

  setTimeframe(tf, cx) {
    if (tf !== "today" && tf !== "7d") return;
    if (this.timeframe === tf) return;
    this.timeframe = tf;
    localStorage.setItem("pulse.timeframe", tf);
    this.maybeScanGit(cx, false);
    cx.notify();
  }

  selectedReviewAgent() {
    const cfg = shared("hub.ghView.agentConfig");
    const want = String(cfg?.agent || shared("hub.ghView.conflictAgent") || "claude").toLowerCase();
    const list = this.reviewAgents ?? [];
    if (list.length) {
      return list.find((a) => String(a.key || "").toLowerCase() === want) ?? list[0];
    }
    return { key: "claude", name: "Claude Code", run: ["claude"] };
  }

  briefingLaunchSpec(analysis) {
    const space = spaces().find((s) => s.active);
    const tabIds = new Set((space?.tabs ?? []).map((tb) => tb.id));
    const paneCwd = panes().find((pn) => tabIds.has(pn.tab) && pn.cwd)?.cwd;
    return {
      space: space?.id,
      name: `briefing · ${analysis.timeframe}`,
      folder: paneCwd || space?.folder,
      task: buildPulseBriefingTask(analysis),
    };
  }

  launchBriefing(analysis) {
    const chosen = this.selectedReviewAgent();
    const launch = this.briefingLaunchSpec(analysis);
    const argv = Array.isArray(chosen?.run) && chosen.run.length ? chosen.run : ["claude"];
    run("tab.new", {
      space: launch.space,
      name: launch.name,
      folder: launch.folder,
      argv,
      task: launch.task,
    });
  }

  openBriefingMenu(analysis) {
    const list = this.reviewAgents ?? [];
    if (!list.length) {
      this.launchBriefing(analysis);
      return;
    }
    const chosen = this.selectedReviewAgent();
    const cfg = shared("hub.ghView.agentConfig") ?? { agent: chosen?.key || "claude", models: {}, efforts: {} };
    const launch = this.briefingLaunchSpec(analysis);
    openOverlay({
      mod: "github-view",
      kind: "popup",
      at: "pointer",
      width: 340,
      height: 410,
      props: {
        role: "agent-action-menu",
        menuTitle: "Generate How It's Going Briefing with…",
        actionLabel: "Start briefing",
        agents: list.map((a) => ({
          key: a.key,
          name: a.name,
          icon: a.icon,
          tint: Boolean(a.tint),
          run: a.run,
        })),
        selectedKey: chosen?.key || "",
        agentConfig: cfg,
        launch,
      },
    });
  }

  openDashboardTab() {
    const space = spaces().find((s) => s.active);
    const spaceTabs = space?.tabs ?? [];
    const allPanes = panes();
    const existing = spaceTabs.find((tb) =>
      tb.name === "How it's going" && allPanes.some((p) => p.tab === tb.id && p.mod === "pulse-panel"),
    );
    if (existing) return run("tab.select", { id: existing.id });
    run("tab.new", { name: "How it's going", space: space?.id, mod: "pulse-panel", props: { dashboard: true } });
  }

  openCommit(c) {
    if (!c?.repoRoot || !c?.fullHash) return;
    const name = `${c.hash} · ${(c.subject || "").slice(0, 22)}`;
    void openViewerTab(name, {
      kind: "commit",
      root: c.repoRoot,
      hash: c.hash,
      fullHash: c.fullHash,
      subject: c.subject,
      author: c.author,
      when: c.when,
      on: c.on ?? null,
    });
  }

  render(cx) {
    const t = theme();
    const allSpaces = spaces();
    const allPanes = panes();
    const allAgents = agents();
    const github = published("hub.github");
    const linear = published("hub.linear");
    const usage = shared("hub.usage");
    const snippets = shared("hub.snippets");
    const dismissed = shared("hub.inbox.dismissed");
    const git = gitCache()[this.timeframe];

    // Kick off initial scan once panel becomes visible.
    if (!checking() && git.at === 0 && !git.loading && this.isShown()) {
      this.maybeScanGit(cx, false, allSpaces, allPanes);
    }

    const analysis = analyzePulse({
      spaces: allSpaces,
      panes: allPanes,
      agents: allAgents,
      github,
      linear,
      usage,
      snippets,
      dismissed,
      git,
      coordinators: coordCache().data,
      timeframe: this.timeframe,
    });

    publishUiContext("pulse", {
      timeframe: analysis.timeframe,
      mood: analysis.mood,
      headline: analysis.headline,
      coordinators: analysis.coordinators.list.length,
      coordinatorsUnread: analysis.coordinators.unread.length,
      coordinatorsUrgent: analysis.coordinators.urgent.length,
      agentsWorking: analysis.agents.working.length,
      agentsBlocked: analysis.agents.blocked.length,
      agentsDone: analysis.agents.done.length,
      commits: analysis.git.totalCommits,
      dirtyFiles: analysis.git.totalDirtyFiles,
      failingPrs: analysis.github.failingPrs.length,
      reviews: analysis.github.reviews.length,
      linearInProgress: analysis.linear.inProgress.length,
    });

    const reviewAgent = this.selectedReviewAgent();
    const common = {
      analysis,
      t,
      onTimeframe: (tf, cx2) => this.setTimeframe(tf, cx2),
      onRefresh: (cx2) => { this.refreshCoordinators(cx2, true); this.maybeScanGit(cx2, true); },
      onBriefing: () => this.launchBriefing(analysis),
      onBriefingMenu: this.reviewAgents.length ? () => this.openBriefingMenu(analysis) : null,
      reviewAgent,
      onFocusAgent: (address) => run("agent.focus", { terminal: address }),
      onSelectSpace: (id) => run("space.select", { id }),
      onOpenPr: (p) => openGhTab("pr", { ...p, repoName: p.repoName || p.repo }),
      onOpenLinear: (iss) => openLinearTab(iss),
      onOpenCommit: (c) => this.openCommit(c),
      onFocusCoordinator: (c) => this.focusCoordinator(c),
      onAckCoordinator: (id, cx2) => this.ackCoordinator(id, cx2),
      onAckAllCoordinators: (cx2) => this.ackAllCoordinators(cx2),
      onDismissCoordinator: (id, cx2) => this.dismissCoordinator(id, cx2),
      onAnswerCoordinator: (c, opt, cx2) => this.answerCoordinator(c, opt, cx2),
      onCopyHint: (cx2) => {
        try { cx2.write_to_clipboard(EXAMPLE_PULSE_CMD); } catch {}
        notify({ title: "Copied command", body: EXAMPLE_PULSE_CMD, level: "info", timeout: 2000 });
      },
    };

    if (this.isDashboard) {
      return renderPulseDashboard({ ...common, scroll: this.scroll });
    }
    return renderPulseSidePanel({
      ...common,
      onExpand: () => this.openDashboardTab(),
    });
  }
}
