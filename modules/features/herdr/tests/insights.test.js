// Local telemetry collection and bottleneck insights (sidebar section + full-tab dashboard).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { setup, mount } from "./support/mount.js";
import { NOW } from "./support/fixture.js";
import { log, state } from "./support/fake-herdr.js";
import { byId, click, texts } from "./support/fake-gpui.js";
import { classifyDevTool, hydrateTelemetry, publishReading, recordTelemetry, resetTelemetry, serializeTelemetry, summarizeDevTools, telemetrySnapshot } from "../lib/system-feed.js";
import { analyzeBottlenecks, buildInsightsReviewTask } from "../config/mods/usage-meter/insights.js";

const agent = (address, status, key = "claude", name = "Claude Code") => ({
  address,
  status,
  program: { key, name },
});

beforeEach(() => {
  setup();
  resetTelemetry(NOW);
});

test("telemetry: recordTelemetry tracks concurrency buckets, programs, and rollups without setShared", () => {
  const beforeShared = log.setShared.length;
  recordTelemetry({ cpu: 12, ram: 42, usedGb: 13.4, totalGb: 32, pressure: 1, cpuTemp: 48, disk: 50, window: 4 }, [
    agent("a1", "idle"),
  ], NOW + 1000);
  recordTelemetry({ cpu: 86, ram: 88, usedGb: 28.2, totalGb: 32, pressure: 4, cpuTemp: 84, disk: 50, window: 4 }, [
    agent("a1", "working", "claude", "Claude Code"),
    agent("a2", "working", "claude", "Claude Code"),
    agent("a3", "working", "antigravity", "Antigravity"),
    agent("a4", "blocked", "antigravity", "Antigravity"),
  ], NOW + 5000);

  assert.equal(log.setShared.length, beforeShared, "recording telemetry never triggers global setShared redraws");
  const { history, rollups } = telemetrySnapshot();
  assert.equal(history.length, 2);
  assert.equal(rollups.samples, 2);
  assert.equal(rollups.workingSamples, 1);
  assert.equal(rollups.idleSamples, 1);
  assert.equal(rollups.peaks.cpu, 86);
  assert.equal(rollups.peaks.working, 3);
  assert.equal(rollups.hits.ramHot, 1);
  assert.equal(rollups.hits.cpuWarn, 1);
  assert.equal(rollups.byConcurrency["0"].samples, 1);
  assert.equal(rollups.byConcurrency["3+"].samples, 1);
  assert.equal(rollups.byProgram.claude.workingTicks, 2);
  assert.equal(rollups.byProgram.antigravity.blockedTicks, 1);

  // Serialization & hydration round-trip
  const saved = serializeTelemetry();
  resetTelemetry(NOW + 10_000);
  assert.equal(telemetrySnapshot().rollups.samples, 0);
  // Reset hydrated flag only via fresh hydrate when rollups are empty
  assert.equal(saved.v, 1);
  assert.equal(saved.rollups.samples, 2);
});

test("insights: ranks RAM pressure first when PSI is critical under parallel agents", () => {
  for (let i = 0; i < 4; i++) {
    recordTelemetry({ cpu: 52, ram: 91, usedGb: 29.1, totalGb: 32, pressure: 4, cpuTemp: 66, disk: 55, window: 4 }, [
      agent("a1", "working", "claude", "Claude Code"),
      agent("a2", "working", "claude", "Claude Code"),
      agent("a3", "working", "opencode", "OpenCode"),
    ], NOW + i * 5000);
  }
  const { history, rollups } = telemetrySnapshot();
  const res = analyzeBottlenecks({
    reading: { cpu: 54, ram: 92, usedGb: 29.4, totalGb: 32, pressure: 4, cpuTemp: 67, disk: 55 },
    rollups,
    history,
    agentsList: [agent("a1", "working"), agent("a2", "working"), agent("a3", "working")],
    now: NOW + 20_000,
  });

  assert.equal(res.top.id, "ram");
  assert.equal(res.top.level, "hot");
  assert.ok(res.recommendation.includes("3+ agents"));
  assert.equal(res.concurrency.find((c) => c.key === "3+").avgRam, 91);
  assert.equal(res.programs[0].name, "Claude Code");
});

test("insights: identifies waiting on human approvals when agents are mostly blocked", () => {
  for (let i = 0; i < 5; i++) {
    recordTelemetry({ cpu: 18, ram: 45, usedGb: 14.4, totalGb: 32, pressure: 1, cpuTemp: 50, disk: 48, window: 4 }, [
      agent("a1", "blocked", "claude", "Claude Code"),
      agent("a2", "blocked", "claude", "Claude Code"),
      agent("a3", "working", "claude", "Claude Code"),
    ], NOW + i * 5000);
  }
  const { history, rollups } = telemetrySnapshot();
  const res = analyzeBottlenecks({
    reading: { cpu: 16, ram: 45, usedGb: 14.4, totalGb: 32, pressure: 1, cpuTemp: 49, disk: 48 },
    rollups,
    history,
    agentsList: [agent("a1", "blocked"), agent("a2", "blocked"), agent("a3", "working")],
    now: NOW + 25_000,
  });

  assert.equal(res.top.id, "blocked");
  assert.equal(res.top.level, "hot");
  assert.equal(res.efficiencyPct, 33);
});

test("usage-meter: renders collapsible Insights section and full-tab Machine Insights dashboard", async () => {
  publishReading({ cpu: 88, ram: 64, usedGb: 20.5, totalGb: 32, pressure: 1, cpuTemp: 76, disk: 52, diskUsedGb: 260, diskTotalGb: 500, window: 4 });
  recordTelemetry({ cpu: 88, ram: 64, usedGb: 20.5, totalGb: 32, pressure: 1, cpuTemp: 76, disk: 52, diskUsedGb: 260, diskTotalGb: 500, window: 4 }, [
    agent("a1", "working", "claude", "Claude Code"),
    agent("a2", "working", "claude", "Claude Code"),
  ], NOW + 4000);

  const m = await mount("usage-meter");
  let tree = m.render();
  assert.ok(byId(tree, "insights-section"), "Insights section renders in sidebar");
  assert.equal(byId(tree, "insights-badge"), undefined, "sidebar Insights header has no badge");
  assert.equal(byId(tree, "insights-more"), undefined, "sidebar Insights footer has no duplicate Details link");

  // Toggle open
  click(tree, "insights-toggle", m.cx);
  tree = m.render();
  assert.equal(m.view.insightsOpen, true);
  assert.ok(byId(tree, "ins-row-cpu"));
  assert.equal(byId(tree, "insights-more"), undefined);

  // Click expand button -> opens Machine Insights dialog overlay
  click(tree, "insights-open-tab", m.cx);
  const ov = log.overlays.at(-1);
  assert.equal(ov?.mod, "usage-meter");
  assert.equal(ov?.kind, "dialog");
  assert.deepEqual(ov?.props, { dashboard: true });

  // Mount the dashboard overlay itself and verify sections, close button, Esc, and reset button
  const dash = await mount("usage-meter", { props: { dashboard: true, overlay: "ov-dash" }, keep: true });
  const dTree = dash.render();
  assert.ok(byId(dTree, "machine-insights-dashboard"));
  assert.ok(byId(dTree, "dash-ranking"));
  assert.ok(byId(dTree, "dash-concurrency"));
  assert.ok(byId(dTree, "dash-programs"));
  assert.ok(byId(dTree, "dash-close"));
  assert.ok(texts(dTree).some((s) => s.includes("CPU Saturation")));

  log.closedOverlays.length = 0;
  click(dTree, "dash-close", dash.cx);
  assert.deepEqual(log.closedOverlays, ["ov-dash"]);

  click(dTree, "dash-reset", dash.cx);
  assert.equal(telemetrySnapshot().rollups.samples, 0);
});

test("insights: quota pace measures Claude, Antigravity, and Grok together without Grok API bucket drowning others", () => {
  const usage = {
    claude: { windows: [{ label: "Weekly", used: 64, resetsAt: NOW + 4 * 24 * 3600_000 }] },
    antigravity: {
      windows: [
        { label: "Gemini weekly", used: 54, remaining: 46, mode: "remaining", window: "weekly", resetsAt: NOW + 4 * 24 * 3600_000 },
        { label: "Claude/GPT weekly", used: 72, remaining: 28, mode: "remaining", window: "weekly", resetsAt: NOW + 5 * 24 * 3600_000 },
      ],
    },
    grok: {
      windows: [
        { label: "Included", used: 68, resetsAt: NOW + 10 * 24 * 3600_000 },
        { label: "Auto", used: 65, resetsAt: NOW + 10 * 24 * 3600_000 },
        { label: "API", used: 100, resetsAt: NOW + 10 * 24 * 3600_000 },
      ],
    },
  };
  const res = analyzeBottlenecks({
    reading: { cpu: 20, ram: 45, usedGb: 14, totalGb: 32, pressure: 1, disk: 40 },
    usage,
    usageCfg: { claude: true, grok: true, antigravity: true },
    now: NOW,
  });

  assert.equal(res.quota.providers.length, 3);
  assert.deepEqual(res.quota.providers.map((p) => p.key), ["claude", "antigravity", "grok"]);
  assert.equal(res.quota.worst.providerKey, "antigravity", "Antigravity ahead of pace wins over Grok auxiliary API bucket");
  const quotaFactor = res.factors.find((f) => f.id === "quota");
  assert.ok(quotaFactor.summary.includes("Claude 64%"));
  assert.ok(quotaFactor.summary.includes("Agy 72%"));
  assert.ok(quotaFactor.summary.includes("Grok 68%"));
  assert.ok(quotaFactor.detail.includes("Claude Weekly") && quotaFactor.detail.includes("Antigravity") && quotaFactor.detail.includes("Grok Included"));
});

test("dev-tools: classifies NixOS dev processes accurately and ignores desktop daemons", () => {
  assert.equal(classifyDevTool("MainThread", "node node_modules/.bin/vite preview --port 9941")?.key, "vite");
  assert.equal(classifyDevTool("chromium", "/nix/store/x/chromium --user-data-dir=/tmp/playwright_chromiumdev_profile-abc")?.key, "playwright");
  assert.equal(classifyDevTool("node", "/nix/store/x/node /home/me/.vscode/tsserver.js")?.key, "tsserver");
  assert.equal(classifyDevTool("rustc", "/nix/store/x/bin/rustc --crate-name app")?.key, "cargo");
  assert.equal(classifyDevTool("rust-analyzer", "/nix/store/x/bin/rust-analyzer")?.key, "rust-analyzer");
  assert.equal(classifyDevTool("code", "/nix/store/x/lib/vscode/code --type=gpu-process")?.key, "vscode");
  assert.equal(classifyDevTool(".opensnitch-ui-", "/nix/store/x/python3 /nix/store/y/.opensnitch-ui-wrapped"), null);
  assert.equal(classifyDevTool(".firefox-wrappe", "/run/current-system/sw/bin/firefox https://example.com"), null);

  const summary = summarizeDevTools([
    { comm: "chromium", args: "/nix/store/x/chromium --user-data-dir=/tmp/playwright_chromiumdev_profile-1", cpu: 18.4, ramMb: 640 },
    { comm: "chromium", args: "/nix/store/x/chromium --type=utility --user-data-dir=/tmp/playwright_chromiumdev_profile-1", cpu: 2.1, ramMb: 120 },
    { comm: "MainThread", args: "node node_modules/.bin/vite preview", cpu: 12.0, ramMb: 520 },
    { comm: "code", args: "/nix/store/x/lib/vscode/code --type=renderer", cpu: 1.5, ramMb: 1400 },
    { comm: ".opensnitch-ui-", args: "python3 .opensnitch-ui-wrapped", cpu: 0.6, ramMb: 1085 },
  ], 32);

  assert.equal(summary.count, 3);
  assert.equal(summary.tools[0].key, "playwright");
  assert.equal(summary.tools[0].procs, 2);
  assert.equal(summary.tools[0].cpu, 20.5);
  assert.equal(summary.tools[0].ramMb, 760);
  assert.equal(summary.totalRamMb, 2680);
});

test("insights: aggregates developer tools impact across samples and renders dashboard panel", async () => {
  const devTools = summarizeDevTools([
    { comm: "rustc", args: "/nix/store/x/bin/rustc --crate-name world", cpu: 36.0, ramMb: 2400 },
    { comm: "rust-analyzer", args: "/nix/store/x/bin/rust-analyzer", cpu: 6.5, ramMb: 1800 },
    { comm: "code", args: "/nix/store/x/lib/vscode/code", cpu: 2.0, ramMb: 1200 },
  ], 32);

  const reading = { cpu: 82, ram: 72, usedGb: 23.0, totalGb: 32, pressure: 2, cpuTemp: 74, disk: 50, window: 4, devTools };
  recordTelemetry(reading, [agent("a1", "working", "claude", "Claude Code")], NOW + 4000);
  recordTelemetry(reading, [agent("a1", "working", "claude", "Claude Code")], NOW + 8000);
  publishReading(reading);

  const { history, rollups } = telemetrySnapshot();
  assert.equal(rollups.byTool.cargo.samples, 2);
  assert.equal(rollups.byTool.cargo.activeSec, 8);

  const res = analyzeBottlenecks({
    reading,
    rollups,
    history,
    agentsList: [agent("a1", "working")],
    now: NOW + 8000,
  });

  assert.equal(res.devTools.topTool.key, "cargo");
  assert.equal(res.devTools.liveCount, 3);
  assert.ok(res.devTools.byCategory.some((c) => c.key === "compiler"));
  assert.ok(res.recommendation.includes("Rust / Cargo"), `expected top CPU tool in recommendation, got: ${res.recommendation}`);

  const dash = await mount("usage-meter", { props: { dashboard: true }, keep: true });
  const dTree = dash.render();
  assert.ok(byId(dTree, "kpi-devtools"), "expected Dev Tools Footprint KPI card");
  assert.ok(byId(dTree, "dash-devtools"), "expected Developer Tools Impact panel");
  assert.ok(byId(dTree, "dash-dt-cargo"), "expected Rust / Cargo row in dev tools table");
  assert.ok(byId(dTree, "dash-dt-rust-analyzer"), "expected rust-analyzer row in dev tools table");
  assert.ok(byId(dTree, "dash-dt-cat-compiler"), "expected compiler category pill");

  // Clicking Review launches a new agent tab with telemetry + dev-tool context in the prompt.
  assert.ok(byId(dTree, "dash-review"), "expected Review button in insights header");
  click(dTree, "dash-review", dash.cx);
  const [cmd, args] = log.run.at(-1);
  assert.equal(cmd, "tab.new");
  assert.equal(args.name, "review · machine insights");
  assert.ok(args.task.includes("Rust / Cargo"), "review task should include top developer tool");
  assert.ok(args.task.includes("Bottleneck ranking"), "review task should include bottleneck ranking");
});

test("insights: same-window cpuSharePct is never clamped to 100% while desktop apps run, and Other/desktop is shown separately", async () => {
  const devTools = summarizeDevTools([
    { comm: "MainThread", args: "node node_modules/.bin/vite preview", cpu: 15.5, ramMb: 600, swapMb: 0 },
    { comm: ".firefox-wrappe", args: "/run/current-system/sw/bin/firefox", cpu: 4.5, ramMb: 4096, swapMb: 0 },
    { comm: ".opensnitch-ui-", args: "python3 /nix/store/x/.opensnitch-ui-wrapped", cpu: 1.5, ramMb: 1126, swapMb: 410 },
    { comm: ".opensnitchd-wr", args: "/nix/store/x/bin/opensnitchd", cpu: 2.0, ramMb: 110, swapMb: 0 },
  ], 32, 15.0);

  // Dev-tool totals must exclude Firefox & opensnitch.
  assert.equal(devTools.totalCpu, 15.5);
  assert.equal(devTools.totalRamMb, 600);
  assert.equal(devTools.other.totalCpu, 8.0);
  assert.equal(devTools.other.totalRamMb, 5332);
  assert.equal(devTools.other.totalSwapMb, 410);
  assert.ok(devTools.other.top.some((o) => o.name === "Firefox"));
  assert.ok(devTools.other.top.some((o) => o.name === "opensnitch-ui" && o.swapMb === 410));

  const reading = { cpu: 15, cpuExact: 15.0, ram: 68, usedGb: 21.8, totalGb: 32, pressure: 1, cpuTemp: 62, disk: 50, window: 4, devTools };
  recordTelemetry(reading, [agent("a1", "working")], NOW + 4000);
  publishReading(reading);
  const { history, rollups } = telemetrySnapshot();
  const res = analyzeBottlenecks({ reading, rollups, history, agentsList: [agent("a1", "working")], now: NOW + 4000 });

  // 15.5 / max(15.0, 15.5 + 8.0) = 66%, NOT falsely clamped to 100%.
  assert.equal(res.devTools.cpuSharePct, 66);
  assert.ok(res.devTools.cpuSharePct < 100);

  const prompt = buildInsightsReviewTask(res, reading);
  assert.ok(prompt.includes("66% of machine CPU"), prompt);
  assert.ok(prompt.includes("Other / desktop (excluded from dev-tool totals)"), prompt);
  assert.ok(prompt.includes("Firefox") && prompt.includes("opensnitch-ui") && prompt.includes("410 MB swap"), prompt);
  assert.ok(prompt.includes("RSS"), prompt);

  const dash = await mount("usage-meter", { props: { dashboard: true }, keep: true });
  const dTree = dash.render();
  const otherNode = byId(dTree, "dash-dt-other");
  assert.ok(otherNode, "expected Other / desktop row in dev-tools panel");
  const otherTexts = texts({ $: otherNode }).join(" ");
  assert.ok(otherTexts.includes("Other / desktop") && otherTexts.includes("Firefox"), otherTexts);
});

test("insights: tracks dev-tool coverage separately from legacy v:1 rollups without wiping history", () => {
  // Simulate saved v:1 rollups from 1h 9m (1035 samples) BEFORE dev-tool tracking was added.
  const legacyRollups = {
    ...telemetrySnapshot().rollups,
    v: 1,
    samples: 1035,
    workingSamples: 800,
    idleSamples: 235,
    sampleSec: 4140, // 1h 9m
    workingSec: 3200,
    toolSamples: 0,
    toolSec: 0,
    sums: { ...telemetrySnapshot().rollups.sums, wCpu: 16000, wCpuN: 800, wRam: 48000, wRamN: 800 },
  };
  // Record 75 tool samples (~5m) on top of legacy rollups.
  const devTools = summarizeDevTools([
    { comm: "rustc", args: "/nix/store/x/bin/rustc", cpu: 12.0, ramMb: 800, swapMb: 0 },
  ], 32, 20.0);
  const reading = { cpu: 20, cpuExact: 20.0, ram: 60, usedGb: 19.2, totalGb: 32, pressure: 1, cpuTemp: 60, disk: 50, window: 4, devTools };

  const rollupsWithPartial = {
    ...legacyRollups,
    toolSamples: 75,
    toolSec: 300,
    byTool: {
      cargo: {
        name: "Rust / Cargo",
        category: "compiler",
        samples: 75,
        activeSec: 300,
        cpuSum: 900,
        peakCpu: 22,
        ramMbSum: 60000,
        peakRamMb: 900,
        ramPctSum: 187.5,
        peakRamPct: 2.8,
        hotHits: 0,
        lastCpu: 12,
        lastRamMb: 800,
        lastRamPct: 2.5,
        lastProcs: 1,
        lastAt: NOW,
      },
    },
  };

  const res = analyzeBottlenecks({ reading, rollups: rollupsWithPartial, history: [], agentsList: [agent("a1", "working")], now: NOW });
  assert.equal(res.sampleSec, 4140);
  assert.equal(res.devTools.coverageSec, 300);
  assert.equal(res.devTools.partialCoverage, true);
  assert.equal(res.devTools.coverageText, "tool data: last 5m of 1h 9m");

  const prompt = buildInsightsReviewTask(res, reading);
  assert.ok(prompt.includes("Tool telemetry coverage: 5m (75 samples of 1h 9m session; avg = average while tool was running"), prompt);
});

test("insights: under-budget weekly quota stays OK below thermal pressure and quota advice names provider with room", () => {
  // Case A: Claude Weekly at 64% at h116/168 (budget ~69%, so UNDER budget!) while Thermal is 50 (29% time >= 80C).
  const h116Reset = NOW + (168 - 115.5) * 3600_000;
  const usageUnder = {
    claude: { windows: [{ label: "Weekly", window: "weekly", used: 64, resetsAt: h116Reset }] },
    antigravity: {
      windows: [
        { label: "Claude/GPT weekly", window: "weekly", used: 64, remaining: 36, mode: "remaining", resetsAt: NOW + 9 * 3600_000 },
      ],
    },
    grok: { windows: [{ label: "Included", used: 68, resetsAt: NOW + 10 * 24 * 3600_000 }] },
  };
  for (let i = 0; i < 10; i++) {
    recordTelemetry({ cpu: 35, ram: 55, usedGb: 17.6, totalGb: 32, pressure: 1, cpuTemp: i < 3 ? 82 : 66, disk: 45, window: 4 }, [
      agent("a1", "working"),
    ], NOW + i * 4000);
  }
  const { history, rollups } = telemetrySnapshot();
  const resUnder = analyzeBottlenecks({
    reading: { cpu: 35, ram: 55, usedGb: 17.6, totalGb: 32, pressure: 1, cpuTemp: 72, disk: 45 },
    rollups,
    history,
    agentsList: [agent("a1", "working")],
    usage: usageUnder,
    usageCfg: { claude: true, antigravity: true, grok: true },
    now: NOW + 40_000,
  });

  const quotaF = resUnder.factors.find((f) => f.id === "quota");
  const tempF = resUnder.factors.find((f) => f.id === "temp");
  assert.equal(quotaF.level, "ok", "under-budget Claude Weekly must not be WARN");
  assert.ok(tempF.score > quotaF.score, `Thermal (${tempF.score}) must outrank under-budget quota (${quotaF.score})`);
  assert.notEqual(resUnder.top.id, "quota", "under-budget quota must not be Primary Bottleneck");

  // Case B: Claude Weekly genuinely AHEAD of budget (80% at h70/168, budget 42%) while Antigravity has 36% left resetting in 9h (vs Grok at 68%).
  const usageAhead = {
    claude: { windows: [{ label: "Weekly", window: "weekly", used: 80, resetsAt: NOW + 98 * 3600_000 }] },
    antigravity: {
      windows: [
        { label: "Claude/GPT weekly", window: "weekly", used: 64, remaining: 36, mode: "remaining", resetsAt: NOW + 9 * 3600_000 },
      ],
    },
    grok: { windows: [{ label: "Included", used: 68, resetsAt: NOW + 10 * 24 * 3600_000 }] },
  };
  const resAhead = analyzeBottlenecks({
    reading: { cpu: 20, ram: 45, usedGb: 14.4, totalGb: 32, pressure: 1, cpuTemp: 52, disk: 45 },
    usage: usageAhead,
    usageCfg: { claude: true, antigravity: true, grok: true },
    now: NOW,
  });

  assert.equal(resAhead.top.id, "quota");
  assert.equal(resAhead.quota.bestSpare.providerKey, "antigravity");
  assert.ok(resAhead.recommendation.includes("Antigravity Claude/GPT weekly"), resAhead.recommendation);
  assert.ok(resAhead.recommendation.includes("36% left") && resAhead.recommendation.includes("9h"), resAhead.recommendation);
});
