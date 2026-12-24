// This computer's load and local agent-bottleneck telemetry, from status-bar to usage-meter.
// setShared() would redraw every mod for each reading; mods run in one VM, so readings and
// telemetry samples are handed over directly and only their readers redraw.
import { shared, setShared } from "herdr";

const KEY = "hub.system";
// Saved now and then so the meter has something to show right after a restart.
const SAVE_EVERY = 10 * 60_000;
const MAX_HISTORY = 720; // ~1h at 5s intervals
const PERSIST_HISTORY = 60;

export const DEV_TOOL_CATEGORIES = {
  compiler: "Builds & Compilers",
  test: "Tests & Browsers",
  lsp: "LSPs & Linters",
  agent: "AI Agents",
  editor: "Editors & Workspace",
  runtime: "Runtimes & CLIs",
  infra: "Containers & DBs",
};

// Ordered from most specific (cmdlines inside node/python/chromium/code) to generic runtimes.
const DEV_TOOL_RULES = [
  // Test runners & browser automation
  { key: "playwright", name: "Playwright", category: "test", args: /\bplaywright\b|playwright_chromium/i },
  { key: "vitest", name: "Vitest", category: "test", args: /\bvitest\b/i },
  { key: "jest", name: "Jest", category: "test", args: /\bjest\b/i },
  { key: "pytest", name: "pytest", category: "test", args: /\bpytest\b/i },
  { key: "headless-chrome", name: "Headless Chrome", category: "test", comm: /^(?:chromium|chrome|google-chrome)/i, args: /--headless|--ozone-platform=headless|--remote-debugging/i },

  // Language servers & linters (match before editors/node/python)
  { key: "rust-analyzer", name: "rust-analyzer", category: "lsp", comm: /rust-analyzer/i, args: /rust-analyzer/i },
  { key: "tsserver", name: "TypeScript LSP", category: "lsp", args: /\btsserver\b|typescript-language-server|\bvtsls\b/i },
  { key: "pyright", name: "Python LSP", category: "lsp", args: /\b(?:based)?pyright\b|\bpylsp\b|\bruff\b/i },
  { key: "gopls", name: "gopls", category: "lsp", comm: /^gopls\b/i, args: /\bgopls\b/i },
  { key: "clangd", name: "clangd", category: "lsp", comm: /^clangd\b/i, args: /\bclangd\b/i },
  { key: "nix-lsp", name: "Nix LSP", category: "lsp", comm: /^(?:nil|nixd)\b/i, args: /\b(?:nixd|nil)\b.*(?:stdio|lsp)|\/bin\/(?:nixd|nil)\b/i },
  { key: "linter", name: "ESLint / Biome", category: "lsp", comm: /^(?:biome|oxlint)\b/i, args: /\b(?:eslint|biome|oxlint)\b/i },
  { key: "lsp-other", name: "Language Server", category: "lsp", args: /language-server\b/i },

  // AI coding agents
  { key: "claude", name: "Claude Code", category: "agent", comm: /^claude$/i, args: /(?:\/bin\/|\s|^)claude(?:\s|$)|@anthropic-ai\/claude-code/i },
  { key: "antigravity", name: "Antigravity", category: "agent", comm: /^(?:antigravity|agy)\b/i, args: /\bantigravity(?:-cli)?\b|(?:\/bin\/|\s|^)agy(?:\s|$)/i },
  { key: "opencode", name: "OpenCode", category: "agent", comm: /^opencode\b/i, args: /(?:\/bin\/|\s|^)opencode(?:\s|$)/i },
  { key: "codex", name: "Codex CLI", category: "agent", comm: /^codex\b/i, args: /(?:\/bin\/|\s|^)codex(?:\s|$)|@openai\/codex/i },
  { key: "aider", name: "Aider", category: "agent", args: /\baider\b/i },

  // Compilers, bundlers & build systems
  { key: "cargo", name: "Rust / Cargo", category: "compiler", comm: /^(?:cargo|rustc|clippy-driver|rustdoc|rustup|mold|ld\.lld|lld)\b/i, args: /\/bin\/(?:cargo|rustc|clippy-driver)\b/i },
  { key: "nix", name: "Nix", category: "compiler", comm: /^(?:\.?nix(?:-daemon|-build|-store|-instantiate|-env|-shell)?|nixos-rebuild)\b/i, args: /\/bin\/(?:nix|nix-daemon|nix-build|nixos-rebuild)\b/i },
  { key: "vite", name: "Vite", category: "compiler", args: /(?:\/\.bin\/|\s|^)vite(?:\s|$)/i },
  { key: "webpack", name: "Webpack / Rspack", category: "compiler", args: /\b(?:webpack|rspack|turbopack|rollup|parcel)\b/i },
  { key: "esbuild", name: "esbuild", category: "compiler", comm: /^esbuild\b/i, args: /\besbuild\b/i },
  { key: "tsc", name: "TypeScript", category: "compiler", args: /(?:\/\.bin\/|\s)tsc(?:\s|$)/i },
  { key: "nextjs", name: "Next.js", category: "compiler", args: /\bnext-server\b|\/\.bin\/next\b|\bnext\s+(?:dev|build|start)\b/i },
  { key: "cc", name: "C/C++ Build", category: "compiler", comm: /^(?:gcc|g\+\+|cc1|cc1plus|clang|clang\+\+|cmake|ninja|make|ld|as|ar|zig)\b/i },
  { key: "go", name: "Go", category: "compiler", comm: /^go$/i, args: /\/bin\/go\s+(?:build|test|run|mod|generate)\b/i },
  { key: "jvm-build", name: "Gradle / Maven", category: "compiler", args: /\b(?:gradle|gradlew|mvn|javac)\b/i },

  // Editors, IDEs & Workspace tools
  { key: "vscode", name: "VS Code", category: "editor", comm: /^(?:\.?code(?:-insiders)?-?w?r?a?p?p?e?d?|code)$/i, args: /\/vscode\/code\b|\/\.vscode\/|code-insiders/i },
  { key: "cursor", name: "Cursor", category: "editor", comm: /^cursor\b/i, args: /\/cursor\/cursor\b/i },
  { key: "nvim", name: "Neovim", category: "editor", comm: /^n?vim\b/i },
  { key: "zed", name: "Zed", category: "editor", comm: /^zed(?:-editor)?\b/i },
  { key: "jetbrains", name: "JetBrains IDE", category: "editor", comm: /^(?:idea|rustrover|pycharm|webstorm|goland|clion)\b/i, args: /\b(?:jetbrains|intellij|pycharm|webstorm|rustrover)\b/i },
  { key: "herdr", name: "Herdr", category: "editor", comm: /^(?:herdr-app|herdr-core|hc)$/i, args: /herdr-app|herdr-core|(?:gh|linear)-cache\.py/i },
  { key: "blender", name: "Blender", category: "editor", comm: /^\.?blender/i, args: /\/bin\/blender\b/i },
  { key: "terminal", name: "Terminal / tmux", category: "editor", comm: /^(?:\.?ghostty|alacritty|kitty|wezterm-gui|tmux)\b/i },

  // Containers, VMs, DBs & Local LLMs
  { key: "docker", name: "Docker", category: "infra", comm: /^(?:dockerd?|containerd|buildkitd|docker-proxy)\b/i },
  { key: "podman", name: "Podman", category: "infra", comm: /^(?:podman|conmon|crun|runc)\b/i },
  { key: "vm", name: "QEMU / VM", category: "infra", comm: /^(?:qemu-system|virtiofsd|libvirtd)\b/i },
  { key: "postgres", name: "PostgreSQL", category: "infra", comm: /^postgres\b/i },
  { key: "redis", name: "Redis / Valkey", category: "infra", comm: /^(?:redis-server|valkey-server)\b/i },
  { key: "local-llm", name: "Local LLM", category: "infra", comm: /^(?:ollama|llama-server|llama-cli|vllm)\b/i, args: /\b(?:ollama|llama-server|vllm)\b/i },

  // Runtimes & CLI tools (catch-all after specific frameworks/LSPs/agents)
  { key: "bun", name: "Bun", category: "runtime", comm: /^bun\b/i, args: /(?:\/bin\/|^)bun(?:\s|$)/i },
  { key: "deno", name: "Deno", category: "runtime", comm: /^deno\b/i },
  { key: "node", name: "Node.js", category: "runtime", comm: /^(?:node|npm|pnpm|yarn|npx)\b/i, args: /(?:\/bin\/|^)(?:node|npm|pnpm|yarn)\b/i },
  { key: "python", name: "Python", category: "runtime", comm: /^(?:python3?(?:\.\d+)?|uv|pip|poetry)\b/i, args: /(?:\/bin\/|^)(?:python3?(?:\.\d+)?|uv)\b/i },
  { key: "git", name: "Git / gh", category: "runtime", comm: /^(?:git|git-remote-\w+|gh)\b/i },
];

// Exclude non-dev desktop daemons written in Python/Node (e.g. opensnitch-ui).
const DEV_TOOL_IGNORE = /opensnitch|blueman|ibus|orca|xdg-desktop-portal|pipewire|wireplumber/i;

export function classifyDevTool(comm, args = "") {
  const c = String(comm || "").trim();
  const a = String(args || "").trim();
  if (!c && !a) return null;
  if (DEV_TOOL_IGNORE.test(c) || DEV_TOOL_IGNORE.test(a)) return null;
  for (const rule of DEV_TOOL_RULES) {
    if (rule.comm && rule.args) {
      if (rule.comm.test(c) && rule.args.test(a)) return { key: rule.key, name: rule.name, category: rule.category };
      if (rule.key !== "headless-chrome" && (rule.comm.test(c) || rule.args.test(a))) {
        return { key: rule.key, name: rule.name, category: rule.category };
      }
    } else if (rule.comm && rule.comm.test(c)) {
      return { key: rule.key, name: rule.name, category: rule.category };
    } else if (rule.args && rule.args.test(a)) {
      return { key: rule.key, name: rule.name, category: rule.category };
    }
  }
  return null;
}

function classifyOtherApp(comm, args = "") {
  const c = String(comm || "").trim();
  const a = String(args || "").trim();
  const hay = `${c} ${a}`;
  if (/\bfirefox\b|Isolated Web Co|Web Content|Privileged Cont|RDD Process|Socket Process/i.test(hay) && /firefox/i.test(a || c)) {
    return { key: "firefox", name: "Firefox" };
  }
  if (/opensnitch-ui/i.test(hay)) return { key: "opensnitch-ui", name: "opensnitch-ui" };
  if (/opensnitchd/i.test(hay)) return { key: "opensnitchd", name: "opensnitchd" };
  if (/\b(?:chromium|google-chrome|brave|vivaldi)\b/i.test(hay)) return { key: "browser", name: "Browser" };
  if (/\b(?:umbriel|hyprland|sway|niri|waybar|quickshell|noctalia)\b/i.test(hay)) {
    const m = hay.match(/\b(umbriel|hyprland|sway|niri|waybar|quickshell|noctalia)\b/i);
    const name = m ? m[1] : c;
    return { key: name.toLowerCase(), name };
  }
  // Strip NixOS .foo-wrapped wrapper artifacts from comm/args.
  const unwrapped = a.match(/\/bin\/\.?([a-zA-Z0-9._+-]+?)(?:-wrapped)?(?:\s|$)/)?.[1]
    || c.replace(/^\./, "").replace(/-wrappe(?:d)?$/, "");
  const clean = (unwrapped || c || "other").slice(0, 24);
  return { key: clean.toLowerCase(), name: clean };
}

export function summarizeDevTools(procs, totalGb = 0, machineCpu = null) {
  const list = Array.isArray(procs) ? procs : [];
  const totalMb = totalGb > 0 ? totalGb * 1024 : 0;
  const map = new Map();
  const otherMap = new Map();
  let rawDevCpu = 0, rawDevRamMb = 0, rawDevSwapMb = 0;
  let rawOtherCpu = 0, rawOtherRamMb = 0, rawOtherSwapMb = 0, otherProcs = 0;

  for (const p of list) {
    const cpu = Math.max(0, Number(p?.cpu) || 0);
    const ramMb = Math.max(0, Number(p?.ramMb) || 0);
    const swapMb = Math.max(0, Number(p?.swapMb) || 0);
    if (cpu < 0.2 && ramMb < 10 && swapMb < 10) continue;
    const tool = classifyDevTool(p?.comm, p?.args);
    if (tool) {
      rawDevCpu += cpu;
      rawDevRamMb += ramMb;
      rawDevSwapMb += swapMb;
      const acc = map.get(tool.key) ?? {
        key: tool.key,
        name: tool.name,
        category: tool.category,
        cpu: 0,
        ramMb: 0,
        swapMb: 0,
        procs: 0,
      };
      acc.cpu += cpu;
      acc.ramMb += ramMb;
      acc.swapMb += swapMb;
      acc.procs += 1;
      map.set(tool.key, acc);
    } else {
      rawOtherCpu += cpu;
      rawOtherRamMb += ramMb;
      rawOtherSwapMb += swapMb;
      otherProcs += 1;
      const app = classifyOtherApp(p?.comm, p?.args);
      const oacc = otherMap.get(app.key) ?? {
        key: app.key,
        name: app.name,
        cpu: 0,
        ramMb: 0,
        swapMb: 0,
        procs: 0,
      };
      oacc.cpu += cpu;
      oacc.ramMb += ramMb;
      oacc.swapMb += swapMb;
      oacc.procs += 1;
      otherMap.set(app.key, oacc);
    }
  }
  const tools = [];
  for (const acc of map.values()) {
    const cpu = Math.min(100, Math.round(acc.cpu * 10) / 10);
    const ramMb = Math.round(acc.ramMb);
    const swapMb = Math.round(acc.swapMb);
    const ramPct = totalMb > 0 ? Math.min(100, Math.round((ramMb / totalMb) * 1000) / 10) : 0;
    tools.push({ key: acc.key, name: acc.name, category: acc.category, cpu, ramMb, swapMb, ramPct, procs: acc.procs });
  }
  tools.sort((a, b) => (b.cpu * 1.4 + b.ramPct) - (a.cpu * 1.4 + a.ramPct) || b.ramMb - a.ramMb);
  const capped = tools.slice(0, 14);

  const otherApps = [];
  for (const acc of otherMap.values()) {
    const cpu = Math.min(100, Math.round(acc.cpu * 10) / 10);
    const ramMb = Math.round(acc.ramMb);
    const swapMb = Math.round(acc.swapMb);
    const ramPct = totalMb > 0 ? Math.min(100, Math.round((ramMb / totalMb) * 1000) / 10) : 0;
    otherApps.push({ key: acc.key, name: acc.name, cpu, ramMb, swapMb, ramPct, procs: acc.procs });
  }
  otherApps.sort((a, b) => (b.cpu * 1.4 + b.ramPct) - (a.cpu * 1.4 + a.ramPct) || b.ramMb - a.ramMb);

  const totalCpu = Math.min(100, Math.round(rawDevCpu * 10) / 10);
  const totalRamMb = Math.round(rawDevRamMb);
  const totalRamPct = totalMb > 0 ? Math.min(100, Math.round((totalRamMb / totalMb) * 1000) / 10) : 0;
  const otherTotalCpu = Math.min(100, Math.round(rawOtherCpu * 10) / 10);
  const otherTotalRamMb = Math.round(rawOtherRamMb);
  const otherTotalRamPct = totalMb > 0 ? Math.min(100, Math.round((otherTotalRamMb / totalMb) * 1000) / 10) : 0;

  return {
    machineCpu: typeof machineCpu === "number" && Number.isFinite(machineCpu) ? Math.round(machineCpu * 10) / 10 : null,
    totalCpu,
    totalRamMb,
    totalSwapMb: Math.round(rawDevSwapMb),
    totalRamPct,
    count: tools.length,
    tools: capped,
    other: {
      totalCpu: otherTotalCpu,
      totalRamMb: otherTotalRamMb,
      totalSwapMb: Math.round(rawOtherSwapMb),
      totalRamPct: otherTotalRamPct,
      procs: otherProcs,
      top: otherApps.slice(0, 5),
    },
  };
}

export function emptyRollups(now = Date.now()) {
  return {
    v: 1,
    startedAt: now,
    updatedAt: 0,
    samples: 0,
    workingSamples: 0,
    idleSamples: 0,
    sampleSec: 0,
    workingSec: 0,
    toolSamples: 0,
    toolSec: 0,
    sums: {
      cpu: 0, cpuN: 0,
      ram: 0, ramN: 0,
      temp: 0, tempN: 0,
      gpu: 0, gpuN: 0,
      vram: 0, vramN: 0,
      wCpu: 0, wCpuN: 0,
      wRam: 0, wRamN: 0,
      wTemp: 0, wTempN: 0,
      wGpu: 0, wGpuN: 0,
      wVram: 0, wVramN: 0,
      iCpu: 0, iCpuN: 0,
      iRam: 0, iRamN: 0,
      devCpu: 0, devCpuN: 0,
      devRamPct: 0, devRamN: 0,
    },
    peaks: {
      cpu: 0,
      ram: 0,
      usedGb: 0,
      temp: 0,
      gpu: 0,
      vram: 0,
      working: 0,
      blocked: 0,
      devCpu: 0,
      devRamMb: 0,
      devRamPct: 0,
    },
    hits: {
      cpuWarn: 0, cpuHot: 0,
      ramWarn: 0, ramHot: 0,
      tempWarn: 0, tempHot: 0,
      gpuWarn: 0, gpuHot: 0,
      vramWarn: 0, vramHot: 0,
      diskWarn: 0, diskHot: 0,
      anyHwHot: 0,
    },
    agentTicks: { working: 0, blocked: 0, error: 0, done: 0, idle: 0 },
    byConcurrency: {},
    byProgram: {},
    byTool: {},
  };
}

const feed = globalThis[Symbol.for("herdr.systemFeed.v1")] ??= {
  reading: undefined,
  savedAt: 0,
  waiting: [],
  history: [],
  rollups: emptyRollups(),
  hydrated: false,
  lastAgents: null,
};
if (!Array.isArray(feed.history)) feed.history = [];
if (!feed.rollups || feed.rollups.v !== 1) feed.rollups = emptyRollups();

function wakeAll() {
  for (const wake of feed.waiting.splice(0)) wake();
}

// null: this computer gives no readings.
export function publishReading(reading, { notify = true } = {}) {
  feed.reading = reading;
  if (!reading || Date.now() - feed.savedAt >= SAVE_EVERY) {
    feed.savedAt = Date.now();
    setShared(KEY, reading);
  }
  if (notify) wakeAll();
}

export const systemReading = () => (feed.reading === undefined ? shared(KEY) : feed.reading);
export const lastTelemetryAgents = () => feed.lastAgents;
export const nextReading = () => new Promise((resolve) => { feed.waiting.push(resolve); });

export function summarizeAgents(agentList) {
  const list = Array.isArray(agentList) ? agentList : [];
  let working = 0, blocked = 0, error = 0, done = 0, idle = 0;
  const programs = {};
  for (const a of list) {
    const st = a?.status || "idle";
    if (st === "working") working++;
    else if (st === "blocked") blocked++;
    else if (st === "error") error++;
    else if (st === "done") done++;
    else idle++;

    const key = String(a?.program?.key || a?.app || a?.program?.name || "agent").toLowerCase();
    const name = a?.program?.name || a?.app || key;
    const p = programs[key] ??= { name, working: 0, blocked: 0, error: 0, done: 0, total: 0 };
    p.total++;
    if (st === "working") p.working++;
    else if (st === "blocked") p.blocked++;
    else if (st === "error") p.error++;
    else if (st === "done") p.done++;
  }
  return { working, blocked, error, done, idle, total: list.length, programs };
}

const bucketOf = (n) => (n <= 0 ? "0" : n === 1 ? "1" : n === 2 ? "2" : "3+");
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function recordTelemetry(reading, agentList, now = Date.now(), { notify = true } = {}) {
  if (!reading || typeof reading !== "object") return null;
  feed.lastAgents = Array.isArray(agentList) ? agentList : [];
  const ag = summarizeAgents(agentList);
  const cpu = num(reading.cpu);
  const ram = num(reading.ram);
  const usedGb = num(reading.usedGb);
  const totalGb = num(reading.totalGb);
  const pressure = num(reading.pressure) ?? 1;
  const cpuTemp = num(reading.cpuTemp);
  const gpu = num(reading.gpu);
  const gpuTemp = num(reading.gpuTemp);
  const vramPct = num(reading.vramPct);
  const disk = num(reading.disk);
  const peakTemp = cpuTemp != null && gpuTemp != null ? Math.max(cpuTemp, gpuTemp) : (cpuTemp ?? gpuTemp);
  const stepSec = Math.max(1, num(reading.window) ?? 5);

  const devTools = reading.devTools && typeof reading.devTools === "object" ? reading.devTools : null;
  const devCpu = num(devTools?.totalCpu);
  const devRamMb = num(devTools?.totalRamMb);
  const devRamPct = num(devTools?.totalRamPct);

  const sample = {
    at: now,
    stepSec,
    cpu,
    cpuTemp,
    gpu,
    gpuTemp,
    vramPct,
    ram,
    usedGb,
    totalGb,
    pressure,
    disk,
    devCpu,
    devRamPct,
    working: ag.working,
    blocked: ag.blocked,
    error: ag.error,
    done: ag.done,
    total: ag.total,
    programs: ag.programs,
  };

  feed.history.push(sample);
  if (feed.history.length > MAX_HISTORY) {
    feed.history.splice(0, feed.history.length - MAX_HISTORY);
  }

  const r = feed.rollups;
  if (!r.samples) r.startedAt = now;
  r.updatedAt = now;
  r.samples++;
  r.sampleSec += stepSec;

  const isWorking = ag.working > 0;
  if (isWorking) {
    r.workingSamples++;
    r.workingSec += stepSec;
  } else {
    r.idleSamples++;
  }

  const s = r.sums;
  if (cpu != null) {
    s.cpu += cpu; s.cpuN++;
    if (isWorking) { s.wCpu += cpu; s.wCpuN++; }
    else { s.iCpu += cpu; s.iCpuN++; }
    if (cpu > r.peaks.cpu) r.peaks.cpu = cpu;
  }
  if (ram != null) {
    s.ram += ram; s.ramN++;
    if (isWorking) { s.wRam += ram; s.wRamN++; }
    else { s.iRam += ram; s.iRamN++; }
    if (ram > r.peaks.ram) r.peaks.ram = ram;
  }
  if (usedGb != null && usedGb > r.peaks.usedGb) r.peaks.usedGb = usedGb;
  if (peakTemp != null) {
    s.temp += peakTemp; s.tempN++;
    if (isWorking) { s.wTemp += peakTemp; s.wTempN++; }
    if (peakTemp > r.peaks.temp) r.peaks.temp = peakTemp;
  }
  if (gpu != null) {
    s.gpu += gpu; s.gpuN++;
    if (isWorking) { s.wGpu += gpu; s.wGpuN++; }
    if (gpu > r.peaks.gpu) r.peaks.gpu = gpu;
  }
  if (vramPct != null) {
    s.vram += vramPct; s.vramN++;
    if (isWorking) { s.wVram += vramPct; s.wVramN++; }
    if (vramPct > r.peaks.vram) r.peaks.vram = vramPct;
  }
  if (ag.working > r.peaks.working) r.peaks.working = ag.working;
  if (ag.blocked > r.peaks.blocked) r.peaks.blocked = ag.blocked;
  if (devCpu != null) {
    s.devCpu = (s.devCpu || 0) + devCpu;
    s.devCpuN = (s.devCpuN || 0) + 1;
    if (devCpu > (r.peaks.devCpu || 0)) r.peaks.devCpu = devCpu;
  }
  if (devRamPct != null) {
    s.devRamPct = (s.devRamPct || 0) + devRamPct;
    s.devRamN = (s.devRamN || 0) + 1;
    if (devRamPct > (r.peaks.devRamPct || 0)) r.peaks.devRamPct = devRamPct;
  }
  if (devRamMb != null && devRamMb > (r.peaks.devRamMb || 0)) r.peaks.devRamMb = devRamMb;

  const cpuWarn = cpu != null && cpu >= 70;
  const cpuHot = cpu != null && cpu >= 90;
  const ramWarn = pressure >= 2 || (ram != null && ram >= 75);
  const ramHot = pressure >= 4 || (ram != null && ram >= 90);
  const tempWarn = peakTemp != null && peakTemp >= 80;
  const tempHot = peakTemp != null && peakTemp >= 90;
  const gpuWarn = gpu != null && gpu >= 70;
  const gpuHot = gpu != null && gpu >= 90;
  const vramWarn = vramPct != null && vramPct >= 80;
  const vramHot = vramPct != null && vramPct >= 92;
  const diskWarn = disk != null && disk >= 75;
  const diskHot = disk != null && disk >= 90;
  const hwPressure = cpuWarn || ramWarn || tempWarn || gpuWarn || vramWarn;

  if (isWorking) {
    if (cpuWarn) r.hits.cpuWarn++;
    if (cpuHot) r.hits.cpuHot++;
    if (ramWarn) r.hits.ramWarn++;
    if (ramHot) r.hits.ramHot++;
    if (tempWarn) r.hits.tempWarn++;
    if (tempHot) r.hits.tempHot++;
    if (gpuWarn) r.hits.gpuWarn++;
    if (gpuHot) r.hits.gpuHot++;
    if (vramWarn) r.hits.vramWarn++;
    if (vramHot) r.hits.vramHot++;
    if (diskWarn) r.hits.diskWarn++;
    if (diskHot) r.hits.diskHot++;
    if (hwPressure) r.hits.anyHwHot++;
  }

  r.agentTicks.working += ag.working;
  r.agentTicks.blocked += ag.blocked;
  r.agentTicks.error += ag.error;
  r.agentTicks.done += ag.done;
  r.agentTicks.idle += ag.idle;

  const bKey = bucketOf(ag.working);
  const b = r.byConcurrency[bKey] ??= { samples: 0, cpuSum: 0, cpuN: 0, ramSum: 0, ramN: 0, tempSum: 0, tempN: 0, gpuSum: 0, gpuN: 0, hotHits: 0 };
  b.samples++;
  if (cpu != null) { b.cpuSum += cpu; b.cpuN++; }
  if (ram != null) { b.ramSum += ram; b.ramN++; }
  if (peakTemp != null) { b.tempSum += peakTemp; b.tempN++; }
  if (gpu != null) { b.gpuSum += gpu; b.gpuN++; }
  if (hwPressure) b.hotHits++;

  for (const [pKey, info] of Object.entries(ag.programs)) {
    const p = r.byProgram[pKey] ??= {
      name: info.name,
      workingTicks: 0,
      blockedTicks: 0,
      errorTicks: 0,
      workingSamples: 0,
      cpuSum: 0,
      cpuN: 0,
      ramSum: 0,
      ramN: 0,
      tempSum: 0,
      tempN: 0,
      hotHits: 0,
    };
    p.name = info.name || p.name;
    p.workingTicks += info.working;
    p.blockedTicks += info.blocked;
    p.errorTicks += info.error;
    if (info.working > 0) {
      p.workingSamples++;
      if (cpu != null) { p.cpuSum += cpu; p.cpuN++; }
      if (ram != null) { p.ramSum += ram; p.ramN++; }
      if (peakTemp != null) { p.tempSum += peakTemp; p.tempN++; }
      if (hwPressure) p.hotHits++;
    }
  }

  if (devTools) {
    r.toolSamples = (r.toolSamples || 0) + 1;
    r.toolSec = (r.toolSec || 0) + stepSec;
  }
  if (Array.isArray(devTools?.tools) && devTools.tools.length) {
    r.byTool ??= {};
    for (const tool of devTools.tools) {
      if (!tool?.key) continue;
      const tCpu = num(tool.cpu) ?? 0;
      const tRamMb = num(tool.ramMb) ?? 0;
      const tRamPct = num(tool.ramPct) ?? (totalGb ? (tRamMb / (totalGb * 1024)) * 100 : 0);
      const tProcs = Math.max(1, num(tool.procs) ?? 1);
      const entry = r.byTool[tool.key] ??= {
        name: tool.name || tool.key,
        category: tool.category || "runtime",
        samples: 0,
        activeSec: 0,
        cpuSum: 0,
        peakCpu: 0,
        ramMbSum: 0,
        peakRamMb: 0,
        ramPctSum: 0,
        peakRamPct: 0,
        hotHits: 0,
        lastCpu: 0,
        lastRamMb: 0,
        lastRamPct: 0,
        lastProcs: 0,
        lastAt: 0,
      };
      entry.name = tool.name || entry.name;
      entry.category = tool.category || entry.category;
      entry.samples++;
      entry.activeSec += stepSec;
      entry.cpuSum += tCpu;
      if (tCpu > entry.peakCpu) entry.peakCpu = tCpu;
      entry.ramMbSum += tRamMb;
      if (tRamMb > entry.peakRamMb) entry.peakRamMb = tRamMb;
      entry.ramPctSum += tRamPct;
      if (tRamPct > entry.peakRamPct) entry.peakRamPct = tRamPct;
      if (tCpu >= 20 || tRamPct >= 15) entry.hotHits++;
      entry.lastCpu = tCpu;
      entry.lastRamMb = tRamMb;
      entry.lastRamPct = Math.round(tRamPct * 10) / 10;
      entry.lastProcs = tProcs;
      entry.lastAt = now;
    }
  }

  if (notify) wakeAll();
  return sample;
}

export function telemetrySnapshot() {
  return { history: feed.history, rollups: feed.rollups };
}

export function hydrateTelemetry(saved) {
  if (feed.hydrated || !saved || saved.v !== 1) return false;
  feed.hydrated = true;
  if (saved.rollups?.v === 1 && saved.rollups.samples > feed.rollups.samples) {
    const savedDevN = saved.rollups.sums?.devCpuN || 0;
    feed.rollups = {
      ...emptyRollups(saved.rollups.startedAt),
      ...saved.rollups,
      toolSamples: saved.rollups.toolSamples ?? savedDevN,
      toolSec: saved.rollups.toolSec ?? (savedDevN ? savedDevN * 4 : 0),
      sums: { ...emptyRollups().sums, ...(saved.rollups.sums ?? {}) },
      peaks: { ...emptyRollups().peaks, ...(saved.rollups.peaks ?? {}) },
      hits: { ...emptyRollups().hits, ...(saved.rollups.hits ?? {}) },
      agentTicks: { ...emptyRollups().agentTicks, ...(saved.rollups.agentTicks ?? {}) },
      byConcurrency: { ...(saved.rollups.byConcurrency ?? {}) },
      byProgram: { ...(saved.rollups.byProgram ?? {}) },
      byTool: { ...(saved.rollups.byTool ?? {}) },
    };
  }
  if (Array.isArray(saved.history) && feed.history.length === 0) {
    feed.history.push(...saved.history.slice(-MAX_HISTORY));
  }
  return true;
}

export function serializeTelemetry() {
  return {
    v: 1,
    rollups: feed.rollups,
    history: feed.history.slice(-PERSIST_HISTORY),
  };
}

export function resetTelemetry(now = Date.now()) {
  feed.history.length = 0;
  feed.rollups = emptyRollups(now);
  wakeAll();
}
