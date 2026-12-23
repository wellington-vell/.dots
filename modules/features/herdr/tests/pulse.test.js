// Tests for the "How it's going" workspace & daily pulse panel + full-tab dashboard.
import { test } from "node:test";
import assert from "node:assert/strict";
import { analyzePulse, buildPulseBriefingTask } from "../config/mods/pulse-panel/pulse.js";
import { getUiContext, resetUiContext } from "../lib/ui-context.js";
import { mount, flush } from "./support/mount.js";
import { workspace, NOW } from "./support/fixture.js";
import { texts, byId, click } from "./support/fake-gpui.js";
import { log, state } from "./support/fake-herdr.js";

const COORD_FILE = "/home/me/.config/herdr-app/data/coordinator-updates.json";

test("pulse: synthesizes blocked, shipping, and calm moods from workspace signals", () => {
  const base = workspace({ spaceCount: 2, agentCount: 4, prCount: 4, issueCount: 4 });
  const aBlocked = analyzePulse({
    spaces: base.spaces,
    panes: base.panes,
    agents: base.agents,
    github: base.shared["hub.github"],
    linear: base.shared["hub.linear"],
    usage: base.shared["hub.usage"],
    git: {
      repos: [{
        root: "/home/me/src/r0",
        name: "r0",
        branch: "main",
        dirty: 3,
        commits: 5,
        additions: 140,
        deletions: 25,
        commitTimestamps: [Math.floor((NOW - 1800_000) / 1000)],
        recent: [{ fullHash: "abcdef1234", hash: "abcdef1", ts: Math.floor((NOW - 1800_000) / 1000), when: "30m ago", author: "Me", subject: "feat: pulse panel" }],
      }],
      at: NOW,
    },
    timeframe: "today",
    now: NOW,
  });

  assert.equal(aBlocked.mood, "blocked");
  assert.ok(aBlocked.headline.includes("Needs attention"));
  assert.equal(aBlocked.git.totalCommits, 5);
  assert.equal(aBlocked.git.totalDirtyFiles, 3);
  assert.equal(aBlocked.github.failingPrs.length, 1);
  assert.equal(aBlocked.quota.tightest.used, 61);
  assert.equal(aBlocked.git.buckets.length, 12);

  const task = buildPulseBriefingTask(aBlocked);
  assert.ok(task.includes("feat: pulse panel"));
  assert.ok(task.includes("CI FAIL"));
  assert.ok(task.includes("Linear issues in progress"));

  // Calm workspace with no blockers, no agents, no commits
  const aCalm = analyzePulse({
    spaces: base.spaces,
    panes: [],
    agents: [],
    github: { prs: [], reviews: [] },
    linear: { issues: [] },
    usage: {},
    git: { repos: [], at: NOW },
    timeframe: "7d",
    now: NOW,
  });
  assert.equal(aCalm.mood, "calm");
  assert.ok(aCalm.headline.includes("Calm workspace"));
  assert.equal(aCalm.git.buckets.length, 7);
});

test("pulse-panel: side panel expands to full-tab dashboard, toggles timeframe, and launches briefing", async () => {
  resetUiContext();
  delete globalThis[Symbol.for("herdr.pulseGit.v1")];
  const base = workspace();
  base.shared["hub.layout"] = { name: "hub", panels: ["inbox", "pulse"], narrow: false, panelOpen: true, panel: "pulse" };
  base.shared.layout = "hub";
  const m = await mount("pulse-panel", {
    over: {
      ...base,
      exec: (cmd, args) => {
        if (cmd === "git" && args.includes("--show-toplevel")) return { code: 0, stdout: "/home/me/src/r0\n", stderr: "" };
        if (cmd === "git" && args.includes("--abbrev-ref")) return { code: 0, stdout: "main\n", stderr: "" };
        if (cmd === "git" && args.includes("--porcelain=v1")) return { code: 0, stdout: " M a.js\0?? b.js\0", stderr: "" };
        if (cmd === "git" && args.some((a) => a.startsWith("--format=%H"))) {
          const ts = Math.floor((NOW - 1200_000) / 1000);
          return { code: 0, stdout: `1234567890abcdef\x1f1234567\x1f${ts}\x1f20m ago\x1fMe\x1fship pulse\n`, stderr: "" };
        }
        if (cmd === "git" && args.includes("--numstat")) return { code: 0, stdout: "42\t7\tsrc/app.js\n", stderr: "" };
        return { code: 1, stdout: "", stderr: "" };
      },
    },
  });
  await flush();
  let tree = m.render();
  const out = texts(tree);
  assert.ok(out.includes("How it's going"));
  assert.ok(out.includes("ship pulse"));
  assert.equal(getUiContext().sections.pulse.timeframe, "today");

  // Switch timeframe to 7d
  click(tree, "ps-tf-7d", m.cx);
  await flush();
  assert.equal(m.view.timeframe, "7d");

  // Click expand -> opens full-tab dashboard
  log.run.length = 0;
  click(m.render(), "pulse-expand", m.cx);
  const tabCall = log.run.find(([cmd]) => cmd === "tab.new");
  assert.ok(tabCall, "expected tab.new for full-tab dashboard");
  assert.equal(tabCall[1].mod, "pulse-panel");
  assert.equal(tabCall[1].props.dashboard, true);

  // Click briefing -> launches an agent tab with briefing task
  log.run.length = 0;
  click(m.render(), "ps-briefing", m.cx);
  const briefCall = log.run.find(([cmd]) => cmd === "tab.new");
  assert.ok(briefCall, "expected tab.new for AI briefing");
  assert.ok(briefCall[1].task.includes("standup summary"));
});

test("pulse-panel: full-tab dashboard renders all Insights-style sections", async () => {
  const m = await mount("pulse-panel", { props: { dashboard: true } });
  await flush();
  const tree = m.render();
  assert.ok(byId(tree, "pulse-dashboard"));
  assert.ok(byId(tree, "pd-diagnosis"));
  assert.ok(byId(tree, "pd-spaces"));
  assert.ok(byId(tree, "pd-agents"));
  assert.ok(byId(tree, "pd-commits"));
  assert.ok(byId(tree, "pd-work"));
  assert.ok(byId(tree, "pd-quota"));
});

test("pulse: coordinator urgent asks and unread reports drive diagnosis and briefing", () => {
  const base = workspace({ spaceCount: 1, agentCount: 0, prCount: 0, issueCount: 0 });
  const aUrgent = analyzePulse({
    spaces: base.spaces,
    panes: [],
    agents: [],
    github: { prs: [], reviews: [] },
    linear: { issues: [] },
    usage: {},
    git: { repos: [], at: NOW },
    coordinators: {
      version: 1,
      updatedAt: NOW - 60_000,
      coordinators: {
        c1: {
          id: "c1",
          domain: "my-game",
          terminal: "t-coord-1",
          status: "blocked",
          summary: "Need call on export format",
          ask: "Default to GLTF or USDZ?",
          options: ["GLTF (Recommended)", "USDZ"],
          updatedAt: NOW - 60_000,
          ackedAt: 0,
        },
      },
      feed: [],
    },
    timeframe: "today",
    now: NOW,
  });

  assert.equal(aUrgent.mood, "blocked");
  assert.ok(aUrgent.headline.includes("Coordinator needs you"));
  assert.ok(aUrgent.headline.includes("my-game"));
  assert.equal(aUrgent.coordinators.urgent.length, 1);
  assert.equal(aUrgent.coordinators.unread.length, 1);

  const task = buildPulseBriefingTask(aUrgent);
  assert.ok(task.includes("Coordinator reports"));
  assert.ok(task.includes("my-game"));
  assert.ok(task.includes("Default to GLTF or USDZ?"));
});

test("pulse-panel: renders coordinator cards, sends 1-click option replies via hc, acks, dismisses, and publishes rail badge", async () => {
  resetUiContext();
  delete globalThis[Symbol.for("herdr.pulseGit.v1")];
  delete globalThis[Symbol.for("herdr.pulseCoord.v1")];

  const base = workspace({ spaceCount: 1, agentCount: 0, prCount: 0, issueCount: 0 });
  base.shared["hub.layout"] = { name: "hub", panels: ["inbox", "pulse"], narrow: false, panelOpen: true, panel: "pulse" };
  base.shared.layout = "hub";

  const seed = {
    version: 1,
    updatedAt: NOW - 30_000,
    coordinators: {
      c1: {
        id: "c1",
        domain: "my-game",
        terminal: "term-c1",
        cwd: "/home/me/src/my-game",
        status: "blocked",
        summary: "Need call on export format",
        next: "Resume asset pipeline",
        progress: { done: 2, total: 4, pct: 50 },
        delegates: 2,
        ask: "Default to GLTF or USDZ?",
        options: ["GLTF (Recommended)", "USDZ"],
        notify: true,
        ackedAt: 0,
        answered: null,
        updatedAt: NOW - 30_000,
      },
      c2: {
        id: "c2",
        domain: "sepro · epico 3D",
        terminal: "term-c2",
        cwd: "/home/me/src/sepro",
        status: "shipping",
        summary: "P&ID parser merged",
        next: "Waiting on CI",
        progress: { done: 3, total: 5, pct: 60 },
        delegates: 1,
        ask: null,
        options: [],
        notify: false,
        ackedAt: 0,
        answered: null,
        updatedAt: NOW - 10_000,
      },
    },
    feed: [
      { id: "e1", coordId: "c1", domain: "my-game", status: "blocked", summary: "Need call on export format", at: NOW - 30_000 },
    ],
  };

  const m = await mount("pulse-panel", {
    over: {
      ...base,
      files: { [COORD_FILE]: JSON.stringify(seed) },
      exec: (cmd) => (cmd === "hc" ? { code: 0, stdout: "", stderr: "" } : { code: 1, stdout: "", stderr: "" }),
    },
  });
  await flush();

  let tree = m.render();
  let out = texts(tree);
  assert.ok(out.includes("my-game"));
  assert.ok(out.includes("Default to GLTF or USDZ?"));
  assert.ok(out.includes("GLTF (Recommended)"));
  assert.ok(out.includes("sepro · epico 3D"));
  assert.deepEqual(state.shared["hub.pulse.badge"], { total: 2, unread: 2, urgent: 1 });

  // Click 1-click option 0 on c1 -> sends via `hc send term-c1 "GLTF (Recommended)"`
  log.exec.length = 0;
  click(tree, "ps-copt-c1-0", m.cx);
  await flush();
  const hcCall = log.exec.find(([cmd, args]) => cmd === "hc" && args[0] === "send");
  assert.ok(hcCall, "expected hc send call");
  assert.deepEqual(hcCall[1], ["send", "term-c1", "GLTF (Recommended)"]);

  tree = m.render();
  out = texts(tree);
  assert.ok(out.some((s) => s.includes("✓ Replied: GLTF (Recommended)")));
  assert.deepEqual(state.shared["hub.pulse.badge"], { total: 2, unread: 1, urgent: 0 });

  // Ack c2 -> unread drops to 0
  click(tree, "ps-cack-c2", m.cx);
  await flush();
  assert.deepEqual(state.shared["hub.pulse.badge"], { total: 2, unread: 0, urgent: 0 });

  // Dismiss c2 -> total drops to 1 and card disappears
  click(m.render(), "ps-cdel-c2", m.cx);
  await flush();
  assert.deepEqual(state.shared["hub.pulse.badge"], { total: 1, unread: 0, urgent: 0 });
  assert.ok(!texts(m.render()).includes("sepro · epico 3D"));
});

test("panel-rail: renders unread coordinator badge on rail-pulse and toasts on new urgent updates", async () => {
  const over = workspace({ prCount: 0, issueCount: 0 });
  const m = await mount("panel-rail", { over });
  await flush();
  assert.deepEqual(state.shared["hub.pulse.badge"], { total: 0, unread: 0, urgent: 0 });
  assert.equal(log.notified.length, 0);

  // New coordinator update arrives on disk and watchFolder notifies
  state.files[COORD_FILE] = JSON.stringify({
    version: 1,
    updatedAt: NOW,
    coordinators: {
      c1: {
        id: "c1",
        domain: "my-game",
        terminal: "term-c1",
        status: "blocked",
        summary: "Need call on export format",
        ask: "Default to GLTF or USDZ?",
        options: ["GLTF (Recommended)", "USDZ"],
        notify: true,
        ackedAt: 0,
        answered: null,
        updatedAt: NOW,
      },
      c2: {
        id: "c2",
        domain: "sepro",
        status: "shipping",
        summary: "Merged parser",
        notify: false,
        ackedAt: 0,
        updatedAt: NOW,
      },
    },
    feed: [],
  });
  const watcher = state.watches.find((w) => w.path.endsWith("/data"));
  assert.ok(watcher, "expected watchFolder on appHome/data");
  watcher.change([COORD_FILE]);
  await flush();

  assert.deepEqual(state.shared["hub.pulse.badge"], { total: 2, unread: 2, urgent: 1 });
  assert.equal(log.notified.length, 1);
  assert.ok(log.notified[0].title.includes("my-game"));
  assert.equal(log.notified[0].action.name, "tab-bar.pulse");

  const drawn = m.render();
  const pulseBtn = byId(drawn, "rail-pulse");
  assert.ok(pulseBtn);
  assert.deepEqual(texts({ $: pulseBtn }), ["2"]);
  const tip = pulseBtn.calls.find(([n]) => n === "tooltip")?.[1]?.[0] ?? "";
  assert.ok(tip.includes("2 coordinator updates"), tip);
  assert.ok(tip.includes("1 needs input"), tip);
});
