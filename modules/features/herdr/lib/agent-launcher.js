// Starting a coding agent on a task: which agents there are, the model and effort chosen for each,
// and the popup (mod agent-picker) that chooses them.
import { exec, knownAgents, openOverlay, setShared, shared, spaces } from "herdr";
import { openTabOrSpace } from "./launch.js";

const runnable = (list) => (Array.isArray(list) ? list : []).filter((a) => a?.installed && a?.run?.length && a.key !== "opencode");
const machine = () => spaces().find((s) => s.active)?.machine ?? null;

// The agents that can be started where the active space is: what Herdr's new-tab menu last found, and
// asked for again. The second resolves to null when that fails.
export const lastKnownAgents = () => runnable(shared("new-menu.agents")?.[machine() ?? ""]);
export async function findAgents() {
  const list = await knownAgents({ on: machine() }).catch(() => null);
  return Array.isArray(list) ? runnable(list) : null;
}

const AGENT_MODELS_TTL = 5 * 60 * 1000;
const EFFORT_ORDER = ["none", "low", "medium", "high", "xhigh", "max"];
export const EFFORT_LABELS = {
  "": "Default",
  none: "None",
  low: "Low",
  medium: "Med",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};
export const AGENT_EFFORTS = {
  claude: ["low", "medium", "high", "xhigh", "max"],
  antigravity: ["none", "low", "medium", "high", "xhigh", "max"],
  grok: ["low", "medium", "high", "xhigh", "max"],
  codex: ["low", "medium", "high", "xhigh"],
};
const CLAUDE_ALIAS_MODELS = [
  { id: "opus", canonicalId: "claude-opus-5-6", label: "Opus 5.6", note: "opus" },
  { id: "fable", canonicalId: "claude-fable-5-2", label: "Fable 5.2", note: "fable" },
  { id: "sonnet", canonicalId: "claude-sonnet-5-6", label: "Sonnet 5.6", note: "sonnet" },
  { id: "haiku", canonicalId: "claude-haiku-5-5", label: "Haiku 5.5", note: "haiku" },
];
const AGY_DEFAULT_MODELS = [
  {
    id: "Gemini Neon",
    label: "Gemini Neon",
    defaultVariantId: "gemini-4-neon-high",
    variants: { low: "gemini-4-neon-low", medium: "gemini-4-neon-medium", high: "gemini-4-neon-high", xhigh: "gemini-4-neon-xhigh" },
    efforts: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "Gemini Carbon",
    label: "Gemini Carbon",
    defaultVariantId: "gemini-4-carbon-medium",
    variants: { low: "gemini-4-carbon-low", medium: "gemini-4-carbon-medium", high: "gemini-4-carbon-high" },
    efforts: ["low", "medium", "high"],
  },
  {
    id: "Gemini Helium",
    label: "Gemini Helium",
    defaultVariantId: "gemini-helium-high",
    variants: { low: "gemini-helium-low", medium: "gemini-helium-medium", high: "gemini-helium-high", xhigh: "gemini-helium-xhigh" },
    efforts: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "Gemini Hydrogen",
    label: "Gemini Hydrogen",
    defaultVariantId: "gemini-4-hydrogen-high",
    variants: { low: "gemini-4-hydrogen-low", medium: "gemini-4-hydrogen-medium", high: "gemini-4-hydrogen-high", xhigh: "gemini-4-hydrogen-xhigh" },
    efforts: ["low", "medium", "high", "xhigh"],
  },
  { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", note: "neon", variants: null, efforts: null },
  { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)", note: "carbon", variants: null, efforts: null },
  {
    id: "Claude Opus 5.5",
    label: "Claude Opus 5.5",
    defaultVariantId: "claude-opus-5-5-high",
    variants: { low: "claude-opus-5-5-low", medium: "claude-opus-5-5-medium", high: "claude-opus-5-5-high" },
    efforts: ["low", "medium", "high"],
  },
  {
    id: "Claude Sonnet 5.5",
    label: "Claude Sonnet 5.5",
    defaultVariantId: "claude-sonnet-5-5-high",
    variants: { low: "claude-sonnet-5-5-low", medium: "claude-sonnet-5-5-medium", high: "claude-sonnet-5-5-high" },
    efforts: ["low", "medium", "high"],
  },
];
export const agentSupportsModel = (key) => ["claude", "antigravity", "grok", "codex"].includes(key);

function formatClaudeModelLabel(id) {
  const m = String(id || "").match(/^claude-(opus|fable|sonnet|haiku)-(\d+)(?:-(\d+))?(?:-(.+))?$/i);
  if (!m) return String(id || "");
  const fam = m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase();
  const ver = m[3] ? `${m[2]}.${m[3]}` : m[2];
  return m[4] ? `${fam} ${ver} (${m[4]})` : `${fam} ${ver}`;
}

export function defaultModelsForAgent(agentKey) {
  if (agentKey === "claude") return CLAUDE_ALIAS_MODELS.map((m, idx) => ({ ...m, isDefault: idx === 0 }));
  if (agentKey === "antigravity") return AGY_DEFAULT_MODELS.map((m) => ({ ...m, variants: m.variants ? { ...m.variants } : null, efforts: m.efforts ? [...m.efforts] : null }));
  return [];
}

// { agent, models, efforts }: the agent last started, and for each agent what was chosen. herdr-perf,
// which is in a repository of its own, reads this key too.
const CONFIG = "hub.ghView.agentConfig";
export function loadAgentConfig(saved = shared(CONFIG)) {
  return { agent: saved?.agent || "claude", models: { ...(saved?.models ?? {}) }, efforts: { ...(saved?.efforts ?? {}) } };
}
const saveAgentConfig = (cfg) => setShared(CONFIG, loadAgentConfig(cfg));

export function preferredAgent(list) {
  const { agent } = loadAgentConfig();
  return list.find((a) => a.key === agent) ?? list.find((a) => a.key === "claude") ?? list[0] ?? null;
}

export function parseAgyModels(stdout) {
  const groups = new Map();
  const ordered = [];
  const stripAnsi = (s) => String(s || "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  for (const rawLine of String(stdout || "").split("\n")) {
    const line = stripAnsi(rawLine.split("\r").pop() || "").trim();
    if (!line) continue;
    let id = "", rawLabel = "";
    const tab = line.indexOf("\t");
    if (tab > 0) {
      id = line.slice(0, tab).trim();
      rawLabel = line.slice(tab + 1).trim();
    } else {
      const sp = line.match(/^(\S+)\s{2,}(.+)$/);
      if (!sp) continue;
      id = sp[1].trim();
      rawLabel = sp[2].trim();
    }
    if (!id || !rawLabel) continue;
    const m = rawLabel.match(/^(.*?)\s*\((none|low|medium|high|xhigh|max)\)$/i);
    if (m) {
      const baseLabel = m[1].trim();
      const eff = m[2].toLowerCase();
      let g = groups.get(baseLabel);
      if (!g) {
        g = { id: baseLabel, label: baseLabel, defaultVariantId: id, variants: {}, efforts: [] };
        groups.set(baseLabel, g);
        ordered.push(g);
      }
      g.variants[eff] = id;
      if (!g.efforts.includes(eff)) g.efforts.push(eff);
    } else {
      ordered.push({ id, label: rawLabel, variants: null, efforts: null });
    }
  }
  for (const item of ordered) {
    if (item.efforts) {
      item.efforts.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
    }
  }
  return ordered;
}

export function parseGrokModels(stdout) {
  const items = [];
  const seen = new Set();
  for (const rawLine of String(stdout || "").split("\n")) {
    const m = rawLine.match(/^\s*([*-])\s+(\S+)(?:\s+\((default)\))?/i);
    if (!m) continue;
    const id = m[2].trim();
    if (!id || id.toLowerCase() === "default" || seen.has(id)) continue;
    seen.add(id);
    items.push({ id, label: id, isDefault: Boolean(m[3] || m[1] === "*") });
  }
  return items;
}

async function fetchModelsForAgent(agentKey) {
  if (agentKey === "antigravity") {
    const r = await exec("agy", ["models"], { cwd: "/tmp", timeout: 15_000 }).catch(() => null);
    const parsed = r?.code === 0 ? parseAgyModels(r.stdout) : [];
    return parsed.length ? parsed : defaultModelsForAgent("antigravity");
  }
  if (agentKey === "grok") {
    const r = await exec("grok", ["models"], { cwd: "/tmp", timeout: 15_000 }).catch(() => null);
    return r?.code === 0 ? parseGrokModels(r.stdout) : [];
  }
  if (agentKey === "claude") {
    const list = CLAUDE_ALIAS_MODELS.map((m) => ({ ...m }));
    const seen = new Set(list.flatMap((m) => [m.id, m.canonicalId].filter(Boolean)));
    let hasExplicitDefault = false;
    const r = await exec("sh", ["-c", 'cat "$HOME/.claude/settings.json" 2>/dev/null || true'], { cwd: "/tmp", timeout: 5_000 }).catch(() => null);
    if (r?.code === 0 && r.stdout?.trim()) {
      try {
        const cfg = JSON.parse(r.stdout);
        const defModel = typeof cfg?.model === "string" ? cfg.model.trim() : "";
        if (defModel) {
          const hit = list.find((m) => m.id === defModel || m.canonicalId === defModel);
          if (hit) {
            hit.isDefault = true;
            hasExplicitDefault = true;
          } else if (!seen.has(defModel)) {
            seen.add(defModel);
            list.push({ id: defModel, label: formatClaudeModelLabel(defModel), note: defModel, isDefault: true });
            hasExplicitDefault = true;
          }
        }
        if (cfg?.modelSettings && typeof cfg.modelSettings === "object") {
          for (const k of Object.keys(cfg.modelSettings)) {
            if (k && !seen.has(k)) {
              seen.add(k);
              const lbl = formatClaudeModelLabel(k);
              list.push({ id: k, label: lbl, note: lbl !== k ? k : "" });
            }
          }
        }
      } catch {}
    }
    if (!hasExplicitDefault && list.length) list[0].isDefault = true;
    return list;
  }
  return [];
}

// The command that starts `agent` with the model and effort of `cfg`, and how to say those in a few words.
export function resolveAgentSelection(agent, cfg, cachedModels = agentModels.get(agent?.key)?.models) {
  const key = agent?.key || "";
  const baseRun = Array.isArray(agent?.run) ? [...agent.run] : [];
  const rawModel = cfg?.models?.[key] ?? null;
  const modelId = typeof rawModel === "string" ? rawModel : (rawModel?.id || "");
  const savedLabel = typeof rawModel === "object" && rawModel?.label ? rawModel.label : modelId;
  const savedResolvedId = typeof rawModel === "object" && rawModel?.resolvedId ? rawModel.resolvedId : "";
  const effort = String(cfg?.efforts?.[key] || "");
  const pool = Array.isArray(cachedModels) && cachedModels.length ? cachedModels : defaultModelsForAgent(key);
  const modelEntry = modelId ? pool.find((m) => m.id === modelId || m.canonicalId === modelId) : null;
  const modelLabel = modelEntry?.label || savedLabel || "";

  let argv = baseRun;
  if (key === "antigravity") {
    if (modelEntry?.variants) {
      if (effort && modelEntry.variants[effort]) {
        argv = [...baseRun, "--model", modelEntry.variants[effort]];
      } else if (effort) {
        argv = [...baseRun, "--model", modelEntry.defaultVariantId, "--effort", effort];
      } else {
        argv = [...baseRun, "--model", modelEntry.defaultVariantId];
      }
    } else if (modelId) {
      const targetId = savedResolvedId || modelId;
      const alreadyHasEffort = Boolean(effort && targetId.toLowerCase().endsWith(`-${effort.toLowerCase()}`));
      argv = [...baseRun, "--model", targetId, ...(effort && !alreadyHasEffort ? ["--effort", effort] : [])];
    } else if (effort) {
      argv = [...baseRun, "--effort", effort];
    }
  } else if (key === "claude" || key === "grok") {
    argv = [...baseRun, ...(modelId ? ["--model", modelId] : []), ...(effort ? ["--effort", effort] : [])];
  } else if (key === "codex") {
    argv = [...baseRun, ...(modelId ? ["--model", modelId] : []), ...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : [])];
  }

  const parts = [];
  if (modelLabel) parts.push(modelLabel);
  if (effort) parts.push(EFFORT_LABELS[effort] ?? effort);
  return {
    argv,
    modelId,
    modelLabel,
    effort,
    summary: parts.join(" · "),
  };
}

// The models each agent offers, asked for again after a while: key -> { models, at, loading }.
const agentModels = globalThis[Symbol.for("herdr.agentModels.v1")] ??= new Map();
export function modelsOf(agentKey) {
  const known = agentModels.get(agentKey);
  return { models: known?.models?.length ? known.models : defaultModelsForAgent(agentKey), loading: Boolean(known?.loading) };
}
export function ensureAgentModels(agentKey, cx) {
  if (!agentSupportsModel(agentKey)) return;
  const cached = agentModels.get(agentKey);
  if (cached && (cached.loading || (Date.now() - cached.at < AGENT_MODELS_TTL && cached.models.length > 0))) return;
  const seed = modelsOf(agentKey).models;
  agentModels.set(agentKey, { models: seed, at: cached?.at ?? 0, loading: true });
  cx.spawn(async (cx) => {
    const models = await fetchModelsForAgent(agentKey).catch(() => []);
    agentModels.set(agentKey, { models: models.length ? models : seed, at: Date.now(), loading: false });
    cx.notify();
  });
}

// Starts `agent` on `launch`: openTabOrSpace's { space, name, folder, task, ... }. Remembers `cfg`.
export function launchAgent(agent, launch, cfg = loadAgentConfig()) {
  const next = { ...cfg, agent: agent.key };
  saveAgentConfig(next);
  openTabOrSpace({ ...launch, argv: resolveAgentSelection(agent, next).argv });
}

// Lets the user choose the agent, model and effort for `launch`, and starts it. `parentOverlay` is
// closed along with the popup.
export function openAgentPicker({ title, actionLabel, agents, launch, parentOverlay = null }) {
  openOverlay({
    mod: "agent-picker",
    kind: "popup",
    at: "pointer",
    width: 340,
    height: 410,
    props: {
      menuTitle: title,
      actionLabel,
      agents: agents.map(({ key, name, icon, tint, run }) => ({ key, name, icon, tint: Boolean(tint), run })),
      launch,
      parentOverlay,
    },
  });
}
