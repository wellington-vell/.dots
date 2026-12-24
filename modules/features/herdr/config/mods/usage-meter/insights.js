// Local telemetry bottleneck analysis and full-tab Machine & Agent Insights dashboard.
// Uses only local signals already sampled by Herdr: CPU, RAM/PSI, Thermal, GPU/VRAM, Disk,
// live agent concurrency/states, and plan quota pace (hub.usage).

import { div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { DEV_TOOL_CATEGORIES, summarizeAgents } from "./lib/system-feed.js";

const HOUR_MS = 60 * 60_000;
const WEEK_HOURS = 7 * 24;
const WEEK_MS = WEEK_HOURS * HOUR_MS;
const CONCURRENCY_BUCKETS = [
  { key: "0", label: "Idle (0)" },
  { key: "1", label: "1 agent" },
  { key: "2", label: "2 agents" },
  { key: "3+", label: "3+ agents" },
];
const PROVIDERS = [
  { key: "claude", name: "Claude", short: "Claude" },
  { key: "antigravity", name: "Antigravity", short: "Agy" },
  { key: "grok", name: "Grok", short: "Grok" },
];

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const avg = (sum, n) => (n > 0 ? sum / n : null);
const pctOf = (part, whole) => (whole > 0 ? Math.round((part / whole) * 100) : 0);

export function fmtDuration(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60), rem = m % 60;
  return rem ? `${h}h ${rem}m` : `${h}h`;
}

export function fmtRamMb(mb) {
  const v = Math.max(0, Number(mb) || 0);
  if (v >= 1024) return `${(v / 1024).toFixed(1)} GB`;
  return `${Math.round(v)} MB`;
}

function fmtResetIn(ms) {
  const m = Math.max(0, Math.round((Number(ms) || 0) / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  const d = Math.floor(h / 24), rem = h % 24;
  return rem ? `${d}d ${rem}h` : `${d}d`;
}

function fmtRssWithSwap(ramMb, swapMb = 0) {
  const rss = `${fmtRamMb(ramMb)} RSS`;
  return swapMb >= 32 ? `${rss} + ${fmtRamMb(swapMb)} swap` : rss;
}

export function buildInsightsReviewTask(analysis, reading = null) {
  const a = analysis ?? {};
  const dt = a.devTools;
  const lines = [
    "Review my local Machine & Agent Insights telemetry and identify concrete bottlenecks, resource-heavy developer tools, and actionable optimizations.",
    "",
    `Window: ${a.windowText || "Live snapshot"} | Live agents: ${a.live?.working ?? 0} working, ${a.live?.blocked ?? 0} blocked, ${a.live?.total ?? 0} total${a.efficiencyPct != null ? ` | Active ratio: ${a.efficiencyPct}%` : ""}`,
    `Diagnosis: ${a.headline || "n/a"}`,
    a.recommendation ? `Automated note: ${a.recommendation}` : null,
  ].filter((x) => x !== null);

  if (reading) {
    const hw = [
      reading.cpu != null ? `CPU ${Math.round(reading.cpu)}%${reading.cpuTemp != null ? ` (${reading.cpuTemp}°C)` : ""}` : null,
      reading.ram != null ? `RAM ${Math.round(reading.ram)}%${reading.usedGb != null && reading.totalGb != null ? ` (${reading.usedGb.toFixed(1)}/${Math.round(reading.totalGb)} GB)` : ""} PSI=${reading.pressure ?? 1}` : null,
      reading.gpu != null ? `GPU ${Math.round(reading.gpu)}%${reading.vramUsedGb != null && reading.vramTotalGb != null ? ` VRAM ${reading.vramUsedGb.toFixed(1)}/${reading.vramTotalGb.toFixed(1)} GB` : ""}` : null,
      reading.disk != null ? `Disk ${Math.round(reading.disk)}%` : null,
    ].filter(Boolean);
    if (hw.length) lines.push(`Live hardware: ${hw.join(" | ")}`);
  }

  if (a.factors?.length) {
    lines.push("", "Bottleneck ranking:");
    for (const f of a.factors) {
      lines.push(`- ${f.label} [${f.level.toUpperCase()}, score ${f.score}]: ${f.detail || f.summary}`);
    }
  }

  if (dt?.tools?.length || dt?.other) {
    const covNote = dt.coverageSamples > 0
      ? `Tool telemetry coverage: ${fmtDuration(dt.coverageSec)} (${dt.coverageSamples} samples${dt.partialCoverage ? ` of ${fmtDuration(a.sampleSec)} session` : ""}; avg = average while tool was running; RAM = summed RSS, which can overcount shared pages in multi-process tools).`
      : "Note: avg = average while tool was running; RAM = summed RSS.";
    lines.push(
      "",
      `Developer tools impact (${dt.liveTotalCpu.toFixed(1)}% CPU${dt.cpuSharePct != null ? `, ${dt.cpuSharePct}% of machine CPU` : ""} | ${fmtRssWithSwap(dt.liveTotalRamMb, dt.liveTotalSwapMb)}, ${dt.liveTotalRamPct.toFixed(1)}% of RAM | ${dt.liveCount} active):`,
      covNote,
    );
    if (dt.byCategory?.length) {
      lines.push(`Categories: ${dt.byCategory.map((c) => `${c.label} ${c.liveCpu.toFixed(1)}% CPU / ${fmtRamMb(c.liveRamMb || c.avgRamMb)} RSS`).join(" ; ")}`);
    }
    for (const tl of (dt.tools ?? []).slice(0, 10)) {
      lines.push(`- ${tl.name} (${tl.categoryLabel}, ${tl.live ? `${tl.liveProcs} procs` : "inactive"}): CPU ${tl.liveCpu.toFixed(1)}% now / ${tl.avgCpu.toFixed(1)}% avg while running / ${tl.peakCpu.toFixed(1)}% peak | ${fmtRssWithSwap(tl.liveRamMb, tl.liveSwapMb)} now / ${fmtRamMb(tl.peakRamMb)} peak RSS (${tl.liveRamPct.toFixed(1)}%) | active ${fmtDuration(tl.activeSec)} | impact ${tl.level.toUpperCase()}`);
    }
    if (dt.other) {
      const topOther = (dt.other.top ?? [])
        .map((o) => `${o.name} ${o.cpu.toFixed(1)}% CPU, ${fmtRssWithSwap(o.ramMb, o.swapMb)}`)
        .join("; ");
      lines.push(`Other / desktop (excluded from dev-tool totals): ${dt.other.totalCpu.toFixed(1)}% CPU | ${fmtRssWithSwap(dt.other.totalRamMb, dt.other.totalSwapMb)} (${dt.other.totalRamPct.toFixed(1)}% of RAM, ${dt.other.procs} procs)${topOther ? ` — top: ${topOther}` : ""}`);
    }
  }

  if (a.concurrency?.length) {
    lines.push("", "Machine load by concurrent working agents:");
    for (const c of a.concurrency) {
      lines.push(`- ${c.label}: avg CPU ${c.avgCpu ?? "—"}%, avg RAM ${c.avgRam ?? "—"}%, avg temp ${c.avgTemp ?? "—"}°C, pressure ${c.hotPct}% (${c.samples} samples)`);
    }
  }

  if (a.programs?.length) {
    lines.push("", "Breakdown by agent runtime:");
    for (const pr of a.programs) {
      lines.push(`- ${pr.name}: blocked ${pr.blockedPct}%, avg CPU ${pr.avgCpu ?? "—"}%, avg RAM ${pr.avgRam ?? "—"}%, HW hot ${pr.hotPct}%`);
    }
  }

  if (a.quota?.providers?.length) {
    lines.push("", `API quota pace: ${a.quota.detail}`);
    if (a.quota.bestSpare) {
      const sp = a.quota.bestSpare;
      lines.push(`Available headroom: ${sp.provider} ${sp.windowLabel} has ${sp.remainingPct}% left${sp.resetsIn ? ` (resets in ${sp.resetsIn})` : ""}`);
    }
  }

  lines.push(
    "",
    "Inspect live processes/system state if helpful (`ps`, `/proc`, etc.), explain what is driving CPU/RAM/thermal/wait bottlenecks, and give prioritized, concrete recommendations (tool configs, LSP/watcher limits, parallel agent cap, NixOS tuning, or cleanup). Do not kill processes or edit config files unless I ask.",
  );
  return lines.join("\n");
}

function analyzeDevTools(reading, rollups, liveCpu, liveRam) {
  const liveDev = reading?.devTools && typeof reading.devTools === "object" ? reading.devTools : null;
  const liveList = Array.isArray(liveDev?.tools) ? liveDev.tools : [];
  const liveMap = new Map(liveList.map((x) => [x.key, x]));
  const byTool = rollups?.byTool && typeof rollups.byTool === "object" ? rollups.byTool : {};
  const keys = new Set([...Object.keys(byTool), ...liveMap.keys()]);
  const totalGb = Number(reading?.totalGb) || 0;
  const totalMb = totalGb > 0 ? totalGb * 1024 : 0;

  const tools = [];
  for (const key of keys) {
    const h = byTool[key] ?? null;
    const lv = liveMap.get(key) ?? null;
    const live = Boolean(lv);
    const liveTcpu = live ? Math.round((Number(lv.cpu) || 0) * 10) / 10 : 0;
    const liveTramMb = live ? Math.round(Number(lv.ramMb) || 0) : 0;
    const liveTswapMb = live ? Math.round(Number(lv.swapMb) || 0) : 0;
    const liveTramPct = live
      ? (Number.isFinite(Number(lv.ramPct)) ? Math.round(Number(lv.ramPct) * 10) / 10 : (totalMb ? Math.round((liveTramMb / totalMb) * 1000) / 10 : 0))
      : 0;
    const liveProcs = live ? Math.max(1, Number(lv.procs) || 1) : 0;

    const samples = h?.samples ?? (live ? 1 : 0);
    const avgCpu = h?.samples ? Math.round((h.cpuSum / h.samples) * 10) / 10 : liveTcpu;
    const peakCpu = Math.round(Math.max(h?.peakCpu ?? 0, liveTcpu) * 10) / 10;
    const avgRamMb = h?.samples ? Math.round(h.ramMbSum / h.samples) : liveTramMb;
    const peakRamMb = Math.round(Math.max(h?.peakRamMb ?? 0, liveTramMb));
    const avgRamPct = h?.samples
      ? Math.round((h.ramPctSum / h.samples) * 10) / 10
      : liveTramPct;
    const peakRamPct = Math.round(Math.max(h?.peakRamPct ?? 0, liveTramPct) * 10) / 10;
    const activeSec = h?.activeSec ?? (live ? Math.max(1, Number(reading?.window) || 4) : 0);
    const hotPct = h?.samples ? pctOf(h.hotHits, h.samples) : (liveTcpu >= 20 || liveTramPct >= 15 ? 100 : 0);
    const category = lv?.category || h?.category || "runtime";
    const effCpu = live ? Math.max(liveTcpu, avgCpu) : avgCpu * 0.7;
    const effRamPct = live ? Math.max(liveTramPct, avgRamPct) : avgRamPct * 0.7;
    const impactScore = Math.round(clamp(effCpu * 1.8 + effRamPct * 1.5 + (peakCpu >= 35 ? 12 : 0) + (live ? 4 : 0), 0, 100));
    const level = impactScore >= 55 || liveTcpu >= 25 || liveTramPct >= 20
      ? "hot"
      : impactScore >= 24 || liveTcpu >= 10 || liveTramPct >= 8
        ? "warn"
        : "ok";

    tools.push({
      key,
      name: lv?.name || h?.name || key,
      category,
      categoryLabel: DEV_TOOL_CATEGORIES[category] || category,
      live,
      liveCpu: liveTcpu,
      liveRamMb: liveTramMb,
      liveSwapMb: liveTswapMb,
      liveRamPct: liveTramPct,
      liveProcs,
      avgCpu,
      peakCpu,
      avgRamMb,
      peakRamMb,
      avgRamPct,
      peakRamPct,
      activeSec,
      samples,
      hotPct,
      impactScore,
      level,
    });
  }

  tools.sort((a, b) =>
    b.impactScore - a.impactScore ||
    b.liveRamMb - a.liveRamMb ||
    b.peakRamMb - a.peakRamMb ||
    b.samples - a.samples,
  );

  const catMap = new Map();
  for (const tl of tools) {
    const c = catMap.get(tl.category) ?? {
      key: tl.category,
      label: tl.categoryLabel,
      count: 0,
      liveCount: 0,
      liveCpu: 0,
      liveRamMb: 0,
      liveRamPct: 0,
      avgCpu: 0,
      avgRamMb: 0,
    };
    c.count++;
    if (tl.live) c.liveCount++;
    c.liveCpu += tl.liveCpu;
    c.liveRamMb += tl.liveRamMb;
    c.liveRamPct += tl.liveRamPct;
    c.avgCpu += tl.avgCpu;
    c.avgRamMb += tl.avgRamMb;
    catMap.set(tl.category, c);
  }
  const byCategory = [...catMap.values()]
    .map((c) => ({
      ...c,
      liveCpu: Math.round(c.liveCpu * 10) / 10,
      liveRamMb: Math.round(c.liveRamMb),
      liveRamPct: Math.round(c.liveRamPct * 10) / 10,
      avgCpu: Math.round(c.avgCpu * 10) / 10,
      avgRamMb: Math.round(c.avgRamMb),
    }))
    .sort((a, b) => (b.liveCpu * 1.5 + b.liveRamPct) - (a.liveCpu * 1.5 + a.liveRamPct) || b.avgRamMb - a.avgRamMb);

  const liveTotalCpu = liveDev && Number.isFinite(Number(liveDev.totalCpu))
    ? Math.round(Number(liveDev.totalCpu) * 10) / 10
    : Math.round(liveList.reduce((acc, x) => acc + (Number(x.cpu) || 0), 0) * 10) / 10;
  const liveTotalRamMb = liveDev && Number.isFinite(Number(liveDev.totalRamMb))
    ? Math.round(Number(liveDev.totalRamMb))
    : Math.round(liveList.reduce((acc, x) => acc + (Number(x.ramMb) || 0), 0));
  const liveTotalSwapMb = liveDev && Number.isFinite(Number(liveDev.totalSwapMb))
    ? Math.round(Number(liveDev.totalSwapMb))
    : Math.round(liveList.reduce((acc, x) => acc + (Number(x.swapMb) || 0), 0));
  const liveTotalRamPct = liveDev && Number.isFinite(Number(liveDev.totalRamPct))
    ? Math.round(Number(liveDev.totalRamPct) * 10) / 10
    : (totalMb ? Math.round((liveTotalRamMb / totalMb) * 1000) / 10 : 0);

  const rawOther = liveDev?.other && typeof liveDev.other === "object" ? liveDev.other : null;
  const other = rawOther && (rawOther.procs > 0 || rawOther.totalCpu > 0 || rawOther.totalRamMb > 0)
    ? {
        totalCpu: Math.round((Number(rawOther.totalCpu) || 0) * 10) / 10,
        totalRamMb: Math.round(Number(rawOther.totalRamMb) || 0),
        totalSwapMb: Math.round(Number(rawOther.totalSwapMb) || 0),
        totalRamPct: Math.round((Number(rawOther.totalRamPct) || 0) * 10) / 10,
        procs: Number(rawOther.procs) || 0,
        top: Array.isArray(rawOther.top) ? rawOther.top : [],
      }
    : null;

  const s = rollups?.sums ?? {};
  const p = rollups?.peaks ?? {};
  const avgTotalCpu = s.devCpuN ? Math.round((s.devCpu / s.devCpuN) * 10) / 10 : liveTotalCpu;
  const avgTotalRamPct = s.devRamN ? Math.round((s.devRamPct / s.devRamN) * 10) / 10 : liveTotalRamPct;
  const peakTotalCpu = Math.round(Math.max(p.devCpu ?? 0, liveTotalCpu) * 10) / 10;
  const peakTotalRamMb = Math.round(Math.max(p.devRamMb ?? 0, liveTotalRamMb));

  // Use numerator and denominator from the exact same sample window (never clamp a mismatch to 100%).
  const sameWindowCpu = Number.isFinite(Number(liveDev?.machineCpu))
    ? Number(liveDev.machineCpu)
    : Number.isFinite(Number(reading?.cpuExact))
      ? Number(reading.cpuExact)
      : liveCpu;
  const sampledProcCpu = liveTotalCpu + (other?.totalCpu ?? 0);
  const cpuShareDenom = sameWindowCpu != null && sameWindowCpu > 0
    ? Math.max(sameWindowCpu, sampledProcCpu)
    : (sampledProcCpu > 0 ? sampledProcCpu : null);
  const cpuSharePct = cpuShareDenom != null && cpuShareDenom > 0
    ? Math.round((liveTotalCpu / cpuShareDenom) * 100)
    : null;
  const ramSharePct = liveRam != null && liveRam > 0
    ? Math.round((liveTotalRamPct / Math.max(liveRam, liveTotalRamPct + (other?.totalRamPct ?? 0))) * 100)
    : null;

  const hasData = tools.length > 0 || Boolean(liveDev);
  const coverageSamples = rollups?.toolSamples ?? (rollups?.sums?.devCpuN || (hasData ? 1 : 0));
  const coverageSec = rollups?.toolSec ?? (coverageSamples > 0 ? coverageSamples * Math.max(1, Number(reading?.window) || 4) : 0);
  const sessionSec = rollups?.sampleSec ?? 0;
  const partialCoverage = Boolean(sessionSec > 0 && coverageSec > 0 && coverageSec + 10 < sessionSec);
  const coverageText = coverageSamples > 0
    ? (partialCoverage ? `tool data: last ${fmtDuration(coverageSec)} of ${fmtDuration(sessionSec)}` : `tool data: ${fmtDuration(coverageSec)}`)
    : "";

  return {
    tools: tools.slice(0, 16),
    byCategory,
    other,
    liveTotalCpu,
    liveTotalRamMb,
    liveTotalSwapMb,
    liveTotalRamPct,
    liveCount: liveMap.size,
    avgTotalCpu,
    avgTotalRamPct,
    peakTotalCpu,
    peakTotalRamMb,
    cpuSharePct,
    ramSharePct,
    coverageSec,
    coverageSamples,
    partialCoverage,
    coverageText,
    topTool: tools[0] ?? null,
    hasData,
  };
}

function quotaPressure(usage, usageCfg, now) {
  const providers = [];
  const allWindows = [];
  const primaryPool = [];

  for (const p of PROVIDERS) {
    if (usageCfg?.[p.key] === false) continue;
    const entry = usage?.[p.key];
    if (!entry) continue;

    const ws = (entry.windows ?? []).filter((w) => !(p.key === "antigravity" && (w?.window === "5h" || /5-hour/i.test(w?.label ?? ""))));
    const evaluated = [];

    if (entry.error && !entry.errorSoft) {
      evaluated.push({
        providerKey: p.key,
        provider: p.name,
        short: p.short,
        windowLabel: "Error",
        score: 92,
        level: "hot",
        usedPct: 100,
        remainingPct: 0,
        remainingMs: null,
        resetsIn: "",
        shown: "error",
        paceNote: "",
        auxiliary: false,
        detail: `${p.name}: ${entry.error}`,
      });
    }

    for (const w of ws) {
      const remMode = w?.mode === "remaining" || p.key === "antigravity";
      const used = Number.isFinite(Number(w?.used))
        ? Number(w.used)
        : remMode && Number.isFinite(Number(w?.remaining))
          ? clamp(100 - Number(w.remaining), 0, 100)
          : 0;
      const remainingPct = Math.max(0, Math.round(100 - used));
      const remainingMs = w?.resetsAt ? Math.max(0, w.resetsAt - now) : null;
      const resetsIn = remainingMs != null && remainingMs > 0 ? fmtResetIn(remainingMs) : "";
      const label = String(w?.label || "Quota").trim();
      // Grok's separate "API" add-on bucket sits at 100% when $0 API credits are enabled even though
      // Included/Auto still have quota — keep it visible in the breakdown without drowning out all other providers.
      const auxiliary = p.key === "grok" && /^api$/i.test(label) && ws.some((other) => !/^api$/i.test(String(other?.label || "").trim()));
      let score = 0;
      let level = "ok";
      let paceNote = "";
      let paceStatus = null;
      const weekly = w?.window === "weekly" || /\bweekly\b/i.test(label);
      if (weekly && w?.resetsAt) {
        const elapsedMs = Math.max(0, WEEK_MS - (remainingMs ?? 0));
        const hour = clamp(Math.floor(elapsedMs / HOUR_MS) + 1, 1, WEEK_HOURS);
        const budget = (hour / WEEK_HOURS) * 100;
        if (used > budget) {
          const over = used - budget;
          paceStatus = "ahead";
          paceNote = `ahead (target ≤${Math.round(budget)}% at h${hour}/${WEEK_HOURS})`;
          if (used >= 15 || over >= 10) {
            score = clamp(Math.round(used + over * 0.65), Math.min(used, 62), 98);
            level = used >= 90 || score >= 85 ? "hot" : "warn";
          } else {
            score = Math.round(used * 0.8);
            level = "ok";
          }
        } else {
          paceStatus = used >= budget * 0.85 ? "near" : "ok";
          paceNote = used >= budget * 0.85
            ? `under budget (≤${Math.round(budget)}% at h${hour}/${WEEK_HOURS})`
            : `on pace (h${hour}/${WEEK_HOURS})`;
          if (used >= 92) {
            score = Math.round(used);
            level = "hot";
          } else if (used >= 85) {
            score = Math.round(used * 0.72);
            level = "warn";
          } else {
            // Under-budget usage is healthy — keep score below real hardware signals (e.g. thermal warn/50).
            score = Math.round(clamp(used * 0.45, 0, 44));
            level = "ok";
          }
        }
      } else if (used >= 90) {
        score = Math.round(used);
        level = "hot";
      } else if (used >= 75) {
        score = Math.round(used * 0.88);
        level = "warn";
      } else {
        score = Math.round(used * 0.55);
        level = "ok";
      }
      const shown = remMode ? `${remainingPct}% left` : `${Math.round(used)}% used`;
      evaluated.push({
        providerKey: p.key,
        provider: p.name,
        short: p.short,
        windowLabel: label,
        score: Math.round(clamp(score, 0, 100)),
        level,
        usedPct: Math.round(used),
        remainingPct,
        remainingMs,
        resetsIn,
        remMode,
        shown,
        paceStatus,
        paceNote,
        auxiliary,
        detail: `${p.name} ${label}: ${shown}${paceNote ? ` · ${paceNote}` : ""}${resetsIn ? ` · resets in ${resetsIn}` : ""}`,
      });
    }

    if (!evaluated.length) continue;
    allWindows.push(...evaluated);
    const nonAux = evaluated.filter((x) => !x.auxiliary);
    const pool = nonAux.length ? nonAux : evaluated;
    const topWin = pool.reduce((best, cur) => (cur.score > best.score ? cur : best), pool[0]);
    providers.push({
      key: p.key,
      name: p.name,
      short: p.short,
      top: topWin,
      windows: evaluated,
    });
    primaryPool.push(topWin);
  }

  if (!providers.length) return null;
  const worst = primaryPool.reduce((best, cur) => (cur.score > best.score ? cur : best), primaryPool[0]);

  // Identify providers/windows with meaningful spare room (prioritizing soon-expiring unused quota).
  const spare = allWindows
    .filter((w) => !w.auxiliary && w.providerKey !== worst.providerKey && w.level === "ok" && w.remainingPct >= 20)
    .sort((a, b) => {
      const aExp = a.remainingMs != null && a.remainingMs > 0 && a.remainingMs <= 24 * HOUR_MS ? 1 : 0;
      const bExp = b.remainingMs != null && b.remainingMs > 0 && b.remainingMs <= 24 * HOUR_MS ? 1 : 0;
      if (aExp !== bExp) return bExp - aExp;
      if (aExp && bExp && a.remainingMs !== b.remainingMs) return a.remainingMs - b.remainingMs;
      return b.remainingPct - a.remainingPct;
    });
  const bestSpare = spare[0] ?? null;

  const summary = providers.map((p) => `${p.short} ${p.top.usedPct}%`).join(" · ");
  const detail = providers.map((p) => p.top.detail).join(" · ");
  return {
    score: worst.score,
    level: worst.level,
    usedPct: worst.usedPct,
    summary,
    detail,
    worst,
    spare,
    bestSpare,
    providers,
    windows: allWindows,
  };
}

export function analyzeBottlenecks({
  reading = null,
  rollups = null,
  history = [],
  agentsList = [],
  usage = null,
  usageCfg = null,
  now = Date.now(),
} = {}) {
  const r = rollups && rollups.samples > 0 ? rollups : null;
  const s = r?.sums ?? {};
  const p = r?.peaks ?? {};
  const hits = r?.hits ?? {};
  const live = summarizeAgents(agentsList);
  const wSamples = r?.workingSamples ?? 0;
  const totalSamples = r?.samples ?? 0;

  const factors = [];

  // 1. CPU saturation
  const liveCpu = typeof reading?.cpu === "number" ? reading.cpu : null;
  const avgWCpu = avg(s.wCpu, s.wCpuN);
  const avgICpu = avg(s.iCpu, s.iCpuN);
  const avgAllCpu = avg(s.cpu, s.cpuN);
  const baseCpu = avgWCpu ?? avgAllCpu ?? liveCpu;
  if (baseCpu != null) {
    const warnPct = pctOf(hits.cpuWarn, wSamples);
    const hotPct = pctOf(hits.cpuHot, wSamples);
    const delta = avgWCpu != null && avgICpu != null ? Math.round(avgWCpu - avgICpu) : null;
    const score = wSamples > 0
      ? Math.round(clamp(0.45 * baseCpu + 0.35 * warnPct + 0.20 * (liveCpu ?? baseCpu) + (hotPct >= 20 ? 12 : 0), 0, 100))
      : Math.round(clamp(liveCpu ?? baseCpu, 0, 100));
    const level = score >= 82 || (liveCpu != null && liveCpu >= 90) || hotPct >= 25
      ? "hot"
      : score >= 60 || (liveCpu != null && liveCpu >= 70) || warnPct >= 35
        ? "warn"
        : "ok";
    const peak = Math.round(Math.max(p.cpu ?? 0, liveCpu ?? 0));
    const parts = [];
    if (liveCpu != null) parts.push(`${Math.round(liveCpu)}% now`);
    if (avgWCpu != null) parts.push(`${Math.round(avgWCpu)}% avg working`);
    if (delta != null && delta > 3) parts.push(`+${delta}% vs idle`);
    if (wSamples > 0 && warnPct > 0) parts.push(`${warnPct}% time ≥70%`);
    factors.push({
      id: "cpu",
      label: "CPU Saturation",
      short: "CPU",
      score,
      level,
      valueText: `${Math.round(avgWCpu ?? liveCpu ?? baseCpu)}%`,
      summary: parts.slice(0, 2).join(" · ") || `${Math.round(baseCpu)}%`,
      detail: parts.join(" · ") + (peak ? ` · peak ${peak}%` : ""),
      peakText: `${peak}%`,
      hitPct: warnPct,
      deltaCpu: delta,
    });
  }

  // 2. RAM & Linux PSI memory pressure
  const liveRam = typeof reading?.ram === "number" ? reading.ram : null;
  const pressure = Number(reading?.pressure) || 1;
  const avgWRam = avg(s.wRam, s.wRamN);
  const avgIRam = avg(s.iRam, s.iRamN);
  const avgAllRam = avg(s.ram, s.ramN);
  const baseRam = avgWRam ?? avgAllRam ?? liveRam;
  if (baseRam != null) {
    const warnPct = pctOf(hits.ramWarn, wSamples);
    const hotPct = pctOf(hits.ramHot, wSamples);
    const liveEff = liveRam != null
      ? (pressure >= 4 ? Math.max(liveRam, 92) : pressure >= 2 ? Math.max(liveRam, 78) : liveRam)
      : baseRam;
    const score = wSamples > 0
      ? Math.round(clamp(0.40 * baseRam + 0.35 * warnPct + 0.25 * liveEff + (hotPct >= 15 ? 14 : 0), 0, 100))
      : Math.round(clamp(liveEff, 0, 100));
    const level = score >= 82 || pressure >= 4 || hotPct >= 20
      ? "hot"
      : score >= 62 || pressure >= 2 || warnPct >= 30
        ? "warn"
        : "ok";
    const peakRam = Math.round(Math.max(p.ram ?? 0, liveRam ?? 0));
    const peakGb = Math.max(p.usedGb ?? 0, reading?.usedGb ?? 0);
    const totalGb = reading?.totalGb ? Math.round(reading.totalGb) : null;
    const delta = avgWRam != null && avgIRam != null ? Math.round(avgWRam - avgIRam) : null;
    const parts = [];
    if (reading?.usedGb != null && totalGb) parts.push(`${reading.usedGb.toFixed(1)}/${totalGb} GB`);
    else if (liveRam != null) parts.push(`${Math.round(liveRam)}% now`);
    if (pressure >= 4) parts.push("PSI critical");
    else if (pressure >= 2) parts.push("PSI high");
    if (wSamples > 0 && warnPct > 0) parts.push(`${warnPct}% time under pressure`);
    else if (avgWRam != null) parts.push(`${Math.round(avgWRam)}% avg working`);
    if (delta != null && delta > 2) parts.push(`+${delta}% vs idle`);
    factors.push({
      id: "ram",
      label: "Memory / RAM",
      short: "RAM",
      score,
      level,
      valueText: `${Math.round(liveRam ?? baseRam)}%`,
      summary: parts.slice(0, 2).join(" · ") || `${Math.round(baseRam)}%`,
      detail: parts.join(" · ") + (peakGb ? ` · peak ${peakGb.toFixed(1)} GB (${peakRam}%)` : ` · peak ${peakRam}%`),
      peakText: peakGb ? `${peakGb.toFixed(1)} GB` : `${peakRam}%`,
      hitPct: warnPct,
    });
  }

  // 3. Human wait / blocked agents
  const tWork = r?.agentTicks?.working ?? 0;
  const tBlocked = (r?.agentTicks?.blocked ?? 0) + (r?.agentTicks?.error ?? 0);
  const tActive = tWork + tBlocked;
  const liveBlocked = live.blocked + live.error;
  const liveActive = live.working + liveBlocked;
  if (tActive > 0 || liveActive > 0) {
    const histShare = tActive > 0 ? (tBlocked / tActive) * 100 : 0;
    const liveShare = liveActive > 0 ? (liveBlocked / liveActive) * 100 : 0;
    const blended = tActive >= 3 ? (liveActive > 0 ? 0.65 * histShare + 0.35 * liveShare : histShare) : liveShare;
    const score = Math.round(clamp(blended, 0, 100));
    const level = score >= 55 && (liveBlocked > 0 || tBlocked >= 3)
      ? "hot"
      : score >= 28 && (liveBlocked > 0 || tBlocked >= 2)
        ? "warn"
        : "ok";
    const parts = [];
    if (tActive > 0) parts.push(`${Math.round(histShare)}% of active agent time waiting`);
    if (liveBlocked > 0) parts.push(`${liveBlocked} waiting now`);
    else if (live.working > 0) parts.push(`${live.working} running smoothly`);
    factors.push({
      id: "blocked",
      label: "Waiting on You",
      short: "Wait",
      score,
      level,
      valueText: `${Math.round(tActive >= 3 ? histShare : liveShare)}%`,
      summary: parts.slice(0, 2).join(" · ") || "No blocked agents",
      detail: parts.join(" · ") + (p.blocked ? ` · peak ${p.blocked} blocked` : ""),
      peakText: p.blocked ? `${p.blocked} agents` : `${liveBlocked}`,
      hitPct: Math.round(histShare),
    });
  }

  // 4. API Quota / Rate-limit pace (across all enabled providers: Claude, Antigravity, Grok)
  const quota = quotaPressure(usage, usageCfg, now);
  if (quota) {
    factors.push({
      id: "quota",
      label: "API Quota Pace",
      short: "Quota",
      score: quota.score,
      level: quota.level,
      valueText: `${quota.usedPct}%`,
      summary: quota.summary,
      detail: quota.detail,
      peakText: `${quota.usedPct}%`,
      hitPct: quota.usedPct,
    });
  }

  // 5. Thermal headroom (CPU / GPU temperature)
  const liveTemp = reading?.cpuTemp != null && reading?.gpuTemp != null
    ? Math.max(reading.cpuTemp, reading.gpuTemp)
    : (reading?.cpuTemp ?? reading?.gpuTemp ?? null);
  const avgWTemp = avg(s.wTemp, s.wTempN);
  const baseTemp = avgWTemp ?? avg(s.temp, s.tempN) ?? liveTemp;
  if (baseTemp != null) {
    const warnPct = pctOf(hits.tempWarn, wSamples);
    const hotPct = pctOf(hits.tempHot, wSamples);
    const normTemp = (t) => clamp((t - 45) * 2.0, 0, 100);
    const score = wSamples > 0
      ? Math.round(clamp(0.45 * normTemp(baseTemp) + 0.35 * warnPct + 0.20 * normTemp(liveTemp ?? baseTemp) + (hotPct >= 10 ? 15 : 0), 0, 100))
      : Math.round(normTemp(liveTemp ?? baseTemp));
    const level = (liveTemp != null && liveTemp >= 90) || hotPct >= 15 || score >= 85
      ? "hot"
      : (liveTemp != null && liveTemp >= 80) || warnPct >= 25 || score >= 68
        ? "warn"
        : "ok";
    const peak = Math.round(Math.max(p.temp ?? 0, liveTemp ?? 0));
    const parts = [];
    if (liveTemp != null) parts.push(`${Math.round(liveTemp)}°C now`);
    if (avgWTemp != null) parts.push(`${Math.round(avgWTemp)}°C avg working`);
    if (wSamples > 0 && warnPct > 0) parts.push(`${warnPct}% time ≥80°C`);
    factors.push({
      id: "temp",
      label: "Thermal Headroom",
      short: "Temp",
      score,
      level,
      valueText: `${Math.round(liveTemp ?? baseTemp)}°C`,
      summary: parts.slice(0, 2).join(" · "),
      detail: parts.join(" · ") + (peak ? ` · peak ${peak}°C` : ""),
      peakText: `${peak}°C`,
      hitPct: warnPct,
    });
  }

  // 6. GPU / VRAM
  const liveGpu = typeof reading?.gpu === "number" ? reading.gpu : null;
  const liveVram = typeof reading?.vramPct === "number" ? reading.vramPct : null;
  if (liveGpu != null || liveVram != null || s.gpuN > 0 || s.vramN > 0) {
    const g = avg(s.wGpu, s.wGpuN) ?? avg(s.gpu, s.gpuN) ?? liveGpu ?? 0;
    const v = avg(s.wVram, s.wVramN) ?? avg(s.vram, s.vramN) ?? liveVram ?? 0;
    const dominant = Math.max(g, v);
    const warnPct = Math.max(pctOf(hits.gpuWarn, wSamples), pctOf(hits.vramWarn, wSamples));
    const hotPct = Math.max(pctOf(hits.gpuHot, wSamples), pctOf(hits.vramHot, wSamples));
    const liveMax = Math.max(liveGpu ?? 0, liveVram ?? 0);
    const score = wSamples > 0
      ? Math.round(clamp(0.45 * dominant + 0.30 * warnPct + 0.25 * liveMax, 0, 100))
      : Math.round(clamp(liveMax, 0, 100));
    const level = score >= 82 || liveMax >= 90 || hotPct >= 20 ? "hot" : score >= 62 || liveMax >= 70 || warnPct >= 30 ? "warn" : "ok";
    const parts = [];
    if (liveGpu != null) parts.push(`GPU ${Math.round(liveGpu)}%`);
    if (reading?.vramUsedGb != null && reading?.vramTotalGb != null) {
      parts.push(`VRAM ${reading.vramUsedGb.toFixed(1)}/${reading.vramTotalGb.toFixed(1)} GB`);
    } else if (liveVram != null) {
      parts.push(`VRAM ${Math.round(liveVram)}%`);
    }
    factors.push({
      id: "gpu",
      label: "GPU / VRAM",
      short: "GPU",
      score,
      level,
      valueText: `${Math.round(liveMax || dominant)}%`,
      summary: parts.slice(0, 2).join(" · ") || `${Math.round(dominant)}%`,
      detail: parts.join(" · ") + (reading?.gpuName ? ` · ${reading.gpuName}` : ""),
      peakText: `${Math.round(Math.max(p.gpu ?? 0, p.vram ?? 0, liveMax))}%`,
      hitPct: warnPct,
    });
  }

  // 7. Disk space (kept low unless >= 75% so healthy disks don't outrank real bottlenecks)
  const liveDisk = typeof reading?.disk === "number" ? reading.disk : null;
  if (liveDisk != null) {
    const score = liveDisk >= 90 ? 92 : liveDisk >= 80 ? 74 : liveDisk >= 75 ? 62 : Math.round(liveDisk * 0.4);
    const level = liveDisk >= 90 ? "hot" : liveDisk >= 75 ? "warn" : "ok";
    const gb = reading?.diskUsedGb != null && reading?.diskTotalGb != null
      ? `${reading.diskUsedGb.toFixed(0)}/${Math.round(reading.diskTotalGb)} GB`
      : `${Math.round(liveDisk)}%`;
    factors.push({
      id: "disk",
      label: "Root Disk",
      short: "Disk",
      score,
      level,
      valueText: `${Math.round(liveDisk)}%`,
      summary: `${gb} on /`,
      detail: `${gb} used on / (${Math.round(liveDisk)}%)`,
      peakText: `${Math.round(liveDisk)}%`,
      hitPct: liveDisk >= 75 ? 100 : 0,
    });
  }

  factors.sort((a, b) => b.score - a.score);
  const top = factors[0] ?? null;

  // Concurrency buckets (0, 1, 2, 3+ working agents)
  const concurrency = CONCURRENCY_BUCKETS.map(({ key, label }) => {
    const b = r?.byConcurrency?.[key];
    if (!b?.samples) return null;
    return {
      key,
      label,
      samples: b.samples,
      avgCpu: b.cpuN ? Math.round(b.cpuSum / b.cpuN) : null,
      avgRam: b.ramN ? Math.round(b.ramSum / b.ramN) : null,
      avgTemp: b.tempN ? Math.round(b.tempSum / b.tempN) : null,
      avgGpu: b.gpuN ? Math.round(b.gpuSum / b.gpuN) : null,
      hotPct: pctOf(b.hotHits, b.samples),
    };
  }).filter(Boolean);

  // Per-program breakdown
  const programs = Object.entries(r?.byProgram ?? {})
    .map(([key, info]) => {
      const act = info.workingTicks + info.blockedTicks + info.errorTicks;
      return {
        key,
        name: info.name || key,
        workingTicks: info.workingTicks,
        blockedTicks: info.blockedTicks + info.errorTicks,
        activeTicks: act,
        blockedPct: pctOf(info.blockedTicks + info.errorTicks, act),
        workingSamples: info.workingSamples,
        avgCpu: info.cpuN ? Math.round(info.cpuSum / info.cpuN) : null,
        avgRam: info.ramN ? Math.round(info.ramSum / info.ramN) : null,
        avgTemp: info.tempN ? Math.round(info.tempSum / info.tempN) : null,
        hotPct: pctOf(info.hotHits, info.workingSamples),
      };
    })
    .filter((x) => x.activeTicks > 0 || x.workingSamples > 0)
    .sort((a, b) => b.activeTicks - a.activeTicks);

  // If no historical program telemetry yet, fall back to live running agents.
  if (!programs.length && Object.keys(live.programs).length) {
    for (const [key, info] of Object.entries(live.programs)) {
      const act = info.working + info.blocked + info.error;
      programs.push({
        key,
        name: info.name || key,
        workingTicks: info.working,
        blockedTicks: info.blocked + info.error,
        activeTicks: act,
        blockedPct: pctOf(info.blocked + info.error, act),
        workingSamples: info.working > 0 ? 1 : 0,
        avgCpu: info.working > 0 && liveCpu != null ? Math.round(liveCpu) : null,
        avgRam: info.working > 0 && liveRam != null ? Math.round(liveRam) : null,
        avgTemp: info.working > 0 && liveTemp != null ? Math.round(liveTemp) : null,
        hotPct: 0,
      });
    }
    programs.sort((a, b) => b.activeTicks - a.activeTicks);
  }

  const devTools = analyzeDevTools(reading, r, liveCpu, liveRam);

  const efficiencyPct = tActive > 0
    ? Math.round((tWork / tActive) * 100)
    : liveActive > 0
      ? Math.round((live.working / liveActive) * 100)
      : null;

  let headline = "Collecting local telemetry…";
  let recommendation = "Keep running agents — concurrency and bottleneck correlations update every 5s.";
  if (top) {
    if (top.level === "ok") {
      headline = "Balanced — no active bottleneck";
      recommendation = concurrency.length >= 2
        ? `Headroom looks healthy across up to ${concurrency.at(-1).label.toLowerCase()}.`
        : "CPU, RAM, thermals, and agent waits are all within comfortable limits.";
    } else {
      headline = `${top.label} (${top.valueText})`;
      if (top.id === "ram") {
        const ramLeader = [...devTools.tools].sort((a, b) => Math.max(b.liveRamMb, b.avgRamMb) - Math.max(a.liveRamMb, a.avgRamMb))[0];
        const heavy = concurrency.find((c) => c.key === "3+" || c.key === "2");
        if (ramLeader && Math.max(ramLeader.liveRamMb, ramLeader.avgRamMb) >= 512) {
          const ramUsed = fmtRamMb(ramLeader.live ? ramLeader.liveRamMb : ramLeader.avgRamMb);
          recommendation = `${ramLeader.name} leads dev-tool memory at ${ramUsed}${heavy ? ` (and ${heavy.label} averages ${heavy.avgRam}% RAM)` : ""} — close idle workspaces/watchers or cap parallel agents to relieve PSI pressure.`;
        } else {
          recommendation = heavy
            ? `At ${heavy.label}, RAM averages ${heavy.avgRam}% — limit parallel agents or close heavy tabs to avoid PSI thrashing.`
            : "Memory pressure is elevated — reducing concurrent builds/agents will cut swap and GC stalls.";
        }
      } else if (top.id === "cpu") {
        const cpuLeader = [...devTools.tools].sort((a, b) => Math.max(b.liveCpu, b.avgCpu) - Math.max(a.liveCpu, a.avgCpu))[0];
        const heavy = concurrency.find((c) => c.key === "3+") ?? concurrency.find((c) => c.key === "2");
        if (cpuLeader && Math.max(cpuLeader.liveCpu, cpuLeader.avgCpu) >= 10) {
          recommendation = `${cpuLeader.name} is the top CPU consumer (${cpuLeader.avgCpu}% avg, peak ${cpuLeader.peakCpu}%)${heavy?.avgCpu != null ? ` · ${heavy.label} averages ${heavy.avgCpu}% CPU` : ""} — stagger parallel builds/tests.`;
        } else {
          recommendation = heavy?.avgCpu != null
            ? `${heavy.label} averages ${heavy.avgCpu}% CPU (${heavy.hotPct}% saturated) — stagger parallel test/build runs.`
            : "CPU is saturated while agents run — limit parallel compiler/test jobs.";
        }
      } else if (top.id === "blocked") {
        recommendation = "Agents spend significant active time waiting for approvals or replies — auto-approve safe read commands or answer via chat-bar.";
      } else if (top.id === "quota") {
        const sp = quota?.bestSpare;
        if (sp) {
          const expiringSoon = sp.remainingMs != null && sp.remainingMs > 0 && sp.remainingMs <= 24 * HOUR_MS;
          recommendation = expiringSoon
            ? `${top.detail} — shift work to ${sp.provider} ${sp.windowLabel} (${sp.remainingPct}% left, resets in ${sp.resetsIn} — otherwise expires unused).`
            : `${top.detail} — shift routine tasks to ${sp.provider} ${sp.windowLabel} (${sp.remainingPct}% left${sp.resetsIn ? `, resets in ${sp.resetsIn}` : ""}).`;
        } else {
          recommendation = `${top.detail} — all configured providers are tight; pace heavy runs until the next reset.`;
        }
      } else if (top.id === "temp") {
        recommendation = "Sustained high temperatures risk CPU/GPU throttling during long parallel agent runs.";
      } else if (top.id === "gpu") {
        recommendation = "GPU/VRAM utilization is high — local inference or rendering is competing with dev tools.";
      } else if (top.id === "disk") {
        recommendation = "Root filesystem is getting tight — prune Nix store generations (`nix-collect-garbage`) or build caches.";
      }
    }
  }

  const windowText = totalSamples > 0
    ? `${fmtDuration(r.sampleSec)} · ${totalSamples} ${totalSamples === 1 ? "sample" : "samples"}`
    : "Live snapshot";

  const timeline = (history ?? []).slice(-48).map((pt) => ({
    cpu: pt.cpu ?? 0,
    ram: pt.ram ?? 0,
    working: pt.working ?? 0,
    blocked: (pt.blocked ?? 0) + (pt.error ?? 0),
    pressure: pt.pressure ?? 1,
  }));

  return {
    factors,
    top,
    quota,
    devTools,
    headline,
    recommendation,
    concurrency,
    programs,
    live,
    efficiencyPct,
    avgWorkingCpu: avgWCpu != null ? Math.round(avgWCpu) : (liveCpu != null ? Math.round(liveCpu) : null),
    avgIdleCpu: avgICpu != null ? Math.round(avgICpu) : null,
    avgWorkingRam: avgWRam != null ? Math.round(avgWRam) : (liveRam != null ? Math.round(liveRam) : null),
    peakCpu: Math.round(Math.max(p.cpu ?? 0, liveCpu ?? 0)),
    peakRam: Math.round(Math.max(p.ram ?? 0, liveRam ?? 0)),
    peakUsedGb: Math.max(p.usedGb ?? 0, reading?.usedGb ?? 0),
    totalGb: reading?.totalGb ? Math.round(reading.totalGb) : null,
    workingSamples: wSamples,
    totalSamples,
    workingSec: r?.workingSec ?? 0,
    sampleSec: r?.sampleSec ?? 0,
    hwHotPct: pctOf(hits.anyHwHot, wSamples),
    windowText,
    timeline,
  };
}

const levelColor = (t, level) => (level === "hot" ? t.blocked : level === "warn" ? t.working : t.done);

function kpiCard(t, id, label, value, sub, tone) {
  return v_flex()
    .id(id)
    .flex_1()
    .min_w(160)
    .p(14)
    .gap(4)
    .rounded(10)
    .bg(t.surface ?? t.chrome)
    .border_1()
    .border_color(t.border)
    .child(div().text_size(11).font_medium().text_color(t.muted).child(label))
    .child(div().text_size(20).font_bold().text_color(tone ?? t.foreground).truncate().child(value))
    .child(div().text_size(11).text_color(t.dim).truncate().child(sub));
}

function panelBox(t, id, title, sub, body) {
  return v_flex()
    .id(id)
    .w_full()
    .p(16)
    .gap(12)
    .rounded(10)
    .bg(t.surface ?? t.chrome)
    .border_1()
    .border_color(t.border)
    .child(
      h_flex().w_full().items_center().justify_between().gap(8)
        .child(div().text_size(13).font_semibold().text_color(t.foreground).child(title))
        .when(Boolean(sub), (el) => el.child(div().text_size(11).text_color(t.dim).child(sub))),
    )
    .child(body);
}

export function renderInsightsDashboard({ t, analysis, scroll, handle = null, onReset, onReview, onReviewMenu, onClose = null, reviewAgent = null }) {
  const a = analysis;
  const topTone = a.top ? levelColor(t, a.top.level) : t.muted;
  const cpuDelta = a.avgWorkingCpu != null && a.avgIdleCpu != null ? a.avgWorkingCpu - a.avgIdleCpu : null;
  const reviewIcon = reviewAgent?.icon
    ? (reviewAgent.tint
      ? svg(reviewAgent.icon).size(12).flex_none().text_color(t.accent_foreground ?? t.solid_foreground ?? t.foreground)
      : image(reviewAgent.icon).size(12).flex_none())
    : svg("mods/usage-meter/insights.svg").size(12).flex_none().text_color(t.accent_foreground ?? t.solid_foreground ?? t.foreground);

  const rankingBody = a.factors.length
    ? v_flex().w_full().gap(10).children(a.factors.map((f) => {
      const col = levelColor(t, f.level);
      const badge = f.level === "hot" ? "BOTTLENECK" : f.level === "warn" ? "WATCH" : "OK";
      return v_flex().id(`dash-factor-${f.id}`).w_full().gap(5)
        .child(
          h_flex().w_full().items_center().gap(8)
            .child(div().w(130).flex_none().text_size(12).font_medium().text_color(t.foreground).child(f.label))
            .child(
              div().flex_1().h(7).rounded(4).bg(t.raised).overflow_hidden()
                .child(div().h(7).rounded(4).bg(col).w(`${Math.max(2, f.score)}%`)),
            )
            .child(div().w(46).flex_none().text_right().text_size(12).font_semibold().text_color(col).child(f.valueText))
            .child(
              div().w(74).flex_none().px(6).py(1).rounded(4).bg(col + "22").text_center()
                .text_size(9.5).font_semibold().text_color(col).child(badge),
            ),
        )
        .child(div().pl(138).text_size(11).text_color(t.dim).child(f.detail));
    }))
    : div().text_size(12).text_color(t.muted).child("Waiting for the first hardware telemetry sample…");

  const dt = a.devTools;
  const devToolsSub = dt?.hasData
    ? [
        `${dt.liveTotalCpu.toFixed(1)}% CPU${dt.cpuSharePct != null ? ` (${dt.cpuSharePct}% of CPU)` : ""}`,
        `${fmtRssWithSwap(dt.liveTotalRamMb, dt.liveTotalSwapMb)} (${dt.liveTotalRamPct.toFixed(1)}%)`,
        `${dt.liveCount} active`,
        dt.coverageText || null,
        "avg = while running",
      ].filter(Boolean).join(" · ")
    : "Sampling active compilers, LSPs, editors, tests & runtimes";

  const otherRow = dt?.other
    ? (() => {
        const topText = (dt.other.top ?? [])
          .slice(0, 4)
          .map((o) => `${o.name} ${fmtRssWithSwap(o.ramMb, o.swapMb)}`)
          .join(" · ");
        return h_flex().id("dash-dt-other").w_full().mt(4).px(8).py(6).gap(8).items_center().rounded(6)
          .bg(t.raised).border_t(1).border_color(t.border).text_size(11.5)
          .tooltip(`Non-dev processes (excluded from dev-tool totals)\n${dt.other.totalCpu.toFixed(1)}% CPU · ${fmtRssWithSwap(dt.other.totalRamMb, dt.other.totalSwapMb)} (${dt.other.totalRamPct.toFixed(1)}% RAM) · ${dt.other.procs} procs${topText ? `\nTop: ${topText}` : ""}`)
          .child(
            h_flex().w(188).flex_none().gap(6).items_center().min_w(0)
              .child(div().size(6).rounded(3).flex_none().bg(t.dim))
              .child(div().flex_1().min_w(0).truncate().font_medium().text_color(t.muted).child("Other / desktop"))
              .child(div().flex_none().px(4).py(0.5).rounded(4).bg(t.background).text_size(9.5).text_color(t.dim).child(`${dt.other.procs}×`)),
          )
          .child(div().w(84).flex_none().text_size(11).text_color(t.muted).child(`${dt.other.totalCpu.toFixed(1)}% CPU`))
          .child(div().w(140).flex_none().text_size(11).text_color(t.muted).truncate().child(fmtRssWithSwap(dt.other.totalRamMb, dt.other.totalSwapMb)))
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(topText || "Desktop & background processes"));
      })()
    : null;

  const devToolsBody = dt?.tools?.length || otherRow
    ? v_flex().w_full().gap(10)
      .when((dt.byCategory ?? []).length > 0, (el) => el.child(
        h_flex().w_full().gap(6).flex_wrap().children(dt.byCategory.map((cat) =>
          h_flex().id(`dash-dt-cat-${cat.key}`).px(8).py(4).gap(6).items_center().rounded(6)
            .bg(t.background).border_1().border_color(t.border).text_size(11)
            .child(div().font_medium().text_color(t.foreground).child(cat.label))
            .child(div().text_color(cat.liveCpu >= 20 ? t.blocked : cat.liveCpu >= 10 ? t.working : t.muted).child(`${cat.liveCpu.toFixed(1)}% CPU`))
            .child(div().text_color(t.dim).child("·"))
            .child(div().text_color(cat.liveRamPct >= 15 ? t.working : t.muted).child(`${fmtRamMb(cat.liveRamMb || cat.avgRamMb)} RSS`)),
        )),
      ))
      .child(
        v_flex().w_full().gap(6)
          .child(
            h_flex().w_full().px(8).pb(4).gap(8).text_size(10.5).font_semibold().text_color(t.dim)
              .border_b(1).border_color(t.border)
              .child(div().w(188).flex_none().child("DEVELOPER TOOL"))
              .child(div().flex_1().child("CPU (NOW / AVG ACTIVE)"))
              .child(div().flex_1().child("RSS (NOW / PEAK)"))
              .child(div().w(66).flex_none().text_right().child("PEAK CPU"))
              .child(div().w(58).flex_none().text_right().child("ACTIVE"))
              .child(div().w(64).flex_none().text_right().child("IMPACT")),
          )
          .children((dt.tools ?? []).map((tool) => {
            const col = levelColor(t, tool.level);
            const impactLabel = tool.level === "hot" ? "HIGH" : tool.level === "warn" ? "MED" : "LOW";
            const cpuBarPct = clamp(Math.max(tool.liveCpu, tool.avgCpu), 0, 100);
            const ramBarPct = clamp(Math.max(tool.liveRamPct, tool.avgRamPct), 0, 100);
            const cpuColor = tool.liveCpu >= 25 ? t.blocked : tool.liveCpu >= 10 ? t.working : t.accent;
            const ramColor = tool.liveRamPct >= 20 ? t.blocked : tool.liveRamPct >= 8 ? t.working : t.done;
            return h_flex().id(`dash-dt-${tool.key}`).w_full().px(8).py(6).gap(8).items_center().rounded(6)
              .bg(t.background).text_size(12)
              .tooltip(`${tool.name} (${tool.categoryLabel})\nLive: ${tool.liveCpu.toFixed(1)}% CPU · ${fmtRssWithSwap(tool.liveRamMb, tool.liveSwapMb)} (${tool.liveRamPct.toFixed(1)}% RAM)${tool.liveProcs ? ` · ${tool.liveProcs} proc${tool.liveProcs === 1 ? "" : "s"}` : " (inactive)"}\nWhile running (${fmtDuration(tool.activeSec)}): ${tool.avgCpu.toFixed(1)}% avg CPU (peak ${tool.peakCpu.toFixed(1)}%) · ${fmtRamMb(tool.avgRamMb)} avg RSS (peak ${fmtRamMb(tool.peakRamMb)} RSS)`)
              .child(
                h_flex().w(188).flex_none().gap(6).items_center().min_w(0)
                  .child(div().size(6).rounded(3).flex_none().bg(tool.live ? col : t.border))
                  .child(div().flex_1().min_w(0).truncate().font_medium().text_color(tool.live ? t.foreground : t.muted).child(tool.name))
                  .when(tool.liveProcs > 1, (p) => p.child(div().flex_none().px(4).py(0.5).rounded(4).bg(t.raised).text_size(9.5).text_color(t.dim).child(`${tool.liveProcs}×`))),
              )
              .child(
                h_flex().flex_1().items_center().gap(6)
                  .child(div().flex_1().h(5).rounded(3).bg(t.raised).overflow_hidden()
                    .child(div().h(5).rounded(3).bg(cpuColor).w(`${Math.max(2, Math.round(cpuBarPct))}%`)))
                  .child(div().w(78).flex_none().text_right().text_size(11).text_color(tool.liveCpu >= 10 ? cpuColor : t.muted)
                    .child(`${tool.live ? `${tool.liveCpu.toFixed(1)}%` : "—"} / ${tool.avgCpu.toFixed(1)}%`)),
              )
              .child(
                h_flex().flex_1().items_center().gap(6)
                  .child(div().flex_1().h(5).rounded(3).bg(t.raised).overflow_hidden()
                    .child(div().h(5).rounded(3).bg(ramColor).w(`${Math.max(2, Math.round(ramBarPct))}%`)))
                  .child(div().w(108).flex_none().text_right().text_size(11).text_color(t.muted)
                    .child(`${tool.live ? fmtRamMb(tool.liveRamMb) : "—"} / ${fmtRamMb(tool.peakRamMb)}`)),
              )
              .child(div().w(66).flex_none().text_right().text_size(11.5).text_color(tool.peakCpu >= 25 ? t.working : t.muted).child(`${tool.peakCpu.toFixed(1)}%`))
              .child(div().w(58).flex_none().text_right().text_size(11).text_color(t.dim).child(fmtDuration(tool.activeSec)))
              .child(
                div().w(64).flex_none().px(6).py(1).rounded(4).bg(col + "22").text_center()
                  .text_size(9.5).font_semibold().text_color(col).child(impactLabel),
              );
          }))
          .when(Boolean(otherRow), (el) => el.child(otherRow)),
      )
    : div().text_size(12).text_color(t.muted).child("No developer tools recorded yet — process impact updates every 5s.");

  const quotaBody = a.quota?.providers?.length
    ? v_flex().w_full().gap(10).children(a.quota.providers.map((prov) => v_flex().id(`dash-quota-${prov.key}`).w_full().gap(5)
      .child(
        h_flex().w_full().items_center().justify_between().gap(8)
          .child(div().text_size(12).font_semibold().text_color(t.foreground).child(prov.name))
          .child(div().text_size(11).text_color(levelColor(t, prov.top.level)).child(prov.top.detail)),
      )
      .children(prov.windows.map((w, idx) => {
        const col = w.auxiliary ? t.dim : levelColor(t, w.level);
        return h_flex().id(`dash-qwin-${prov.key}-${idx}`).w_full().px(8).py(5).gap(8).items_center().rounded(6)
          .bg(t.background).text_size(11.5)
          .child(div().w(136).flex_none().truncate().text_color(w.auxiliary ? t.dim : t.muted).child(w.windowLabel))
          .child(
            div().flex_1().h(5).rounded(3).bg(t.raised).overflow_hidden()
              .child(div().h(5).rounded(3).bg(col).w(`${Math.max(2, w.usedPct)}%`)),
          )
          .child(div().w(74).flex_none().text_right().font_medium().text_color(col).child(w.shown))
          .child(div().w(140).flex_none().truncate().text_right().text_size(10.5).text_color(t.dim).child(w.paceNote || (w.auxiliary ? "add-on bucket" : "window")));
      }))))
    : div().text_size(12).text_color(t.muted).child("No provider quota data loaded yet.");

  const concurrencyBody = a.concurrency.length
    ? v_flex().w_full().gap(6)
      .child(
        h_flex().w_full().px(8).pb(4).gap(8).text_size(10.5).font_semibold().text_color(t.dim)
          .border_b(1).border_color(t.border)
          .child(div().w(96).flex_none().child("CONCURRENCY"))
          .child(div().flex_1().child("AVG CPU"))
          .child(div().flex_1().child("AVG RAM"))
          .child(div().w(68).flex_none().text_right().child("AVG TEMP"))
          .child(div().w(84).flex_none().text_right().child("PRESSURE"))
          .child(div().w(64).flex_none().text_right().child("SAMPLES")),
      )
      .children(a.concurrency.map((c) => {
        const hotCol = c.hotPct >= 50 ? t.blocked : c.hotPct >= 25 ? t.working : t.done;
        return h_flex().id(`dash-conc-${c.key}`).w_full().px(8).py(6).gap(8).items_center().rounded(6)
          .bg(t.background).text_size(12)
          .child(div().w(96).flex_none().font_medium().text_color(t.foreground).child(c.label))
          .child(
            h_flex().flex_1().items_center().gap(6)
              .child(div().flex_1().h(5).rounded(3).bg(t.raised).child(div().h(5).rounded(3).bg(c.avgCpu >= 90 ? t.blocked : c.avgCpu >= 70 ? t.working : t.accent).w(`${Math.max(2, c.avgCpu ?? 0)}%`)))
              .child(div().w(34).flex_none().text_right().text_color(t.muted).child(c.avgCpu != null ? `${c.avgCpu}%` : "—")),
          )
          .child(
            h_flex().flex_1().items_center().gap(6)
              .child(div().flex_1().h(5).rounded(3).bg(t.raised).child(div().h(5).rounded(3).bg(c.avgRam >= 90 ? t.blocked : c.avgRam >= 75 ? t.working : t.accent).w(`${Math.max(2, c.avgRam ?? 0)}%`)))
              .child(div().w(34).flex_none().text_right().text_color(t.muted).child(c.avgRam != null ? `${c.avgRam}%` : "—")),
          )
          .child(div().w(68).flex_none().text_right().text_color(t.muted).child(c.avgTemp != null ? `${c.avgTemp}°C` : "—"))
          .child(div().w(84).flex_none().text_right().font_medium().text_color(hotCol).child(`${c.hotPct}%`))
          .child(div().w(64).flex_none().text_right().text_color(t.dim).child(String(c.samples)));
      }))
    : div().text_size(12).text_color(t.muted).child("No concurrency samples recorded yet — runs automatically every 5s.");

  const programsBody = a.programs.length
    ? v_flex().w_full().gap(6)
      .child(
        h_flex().w_full().px(8).pb(4).gap(8).text_size(10.5).font_semibold().text_color(t.dim)
          .border_b(1).border_color(t.border)
          .child(div().flex_1().child("AGENT RUNTIME"))
          .child(div().w(80).flex_none().text_right().child("BLOCKED %"))
          .child(div().w(72).flex_none().text_right().child("AVG CPU"))
          .child(div().w(72).flex_none().text_right().child("AVG RAM"))
          .child(div().w(84).flex_none().text_right().child("HW HOT %")),
      )
      .children(a.programs.map((pr) => {
        const blkCol = pr.blockedPct >= 50 ? t.blocked : pr.blockedPct >= 25 ? t.working : t.done;
        const hwCol = pr.hotPct >= 50 ? t.blocked : pr.hotPct >= 25 ? t.working : t.muted;
        return h_flex().id(`dash-prog-${pr.key}`).w_full().px(8).py(6).gap(8).items_center().rounded(6)
          .bg(t.background).text_size(12)
          .child(div().flex_1().min_w(0).truncate().font_medium().text_color(t.foreground).child(pr.name))
          .child(div().w(80).flex_none().text_right().font_medium().text_color(blkCol).child(`${pr.blockedPct}%`))
          .child(div().w(72).flex_none().text_right().text_color(t.muted).child(pr.avgCpu != null ? `${pr.avgCpu}%` : "—"))
          .child(div().w(72).flex_none().text_right().text_color(t.muted).child(pr.avgRam != null ? `${pr.avgRam}%` : "—"))
          .child(div().w(84).flex_none().text_right().text_color(hwCol).child(`${pr.hotPct}%`));
      }))
    : div().text_size(12).text_color(t.muted).child("No active agents observed yet.");

  const spark = (label, values, colorFn, maxVal = 100) => v_flex().flex_1().min_w(180).gap(6)
    .child(div().text_size(11).font_medium().text_color(t.muted).child(label))
    .child(
      h_flex().w_full().h(48).px(6).py(4).gap(2).items_end().rounded(6).bg(t.background).border_1().border_color(t.border)
        .children(values.map((v, idx) => {
          const h = Math.max(2, Math.round((clamp(v.val, 0, maxVal) / Math.max(1, maxVal)) * 38));
          return div().id(`spark-${label}-${idx}`).flex_1().h(h).rounded(1.5).bg(colorFn(v));
        })),
    );

  const timelineBody = a.timeline.length >= 2
    ? h_flex().w_full().gap(12).flex_wrap()
      .child(spark("CPU % (recent)", a.timeline.map((pt) => ({ val: pt.cpu })), (v) => (v.val >= 90 ? t.blocked : v.val >= 70 ? t.working : t.accent)))
      .child(spark("RAM % (recent)", a.timeline.map((pt) => ({ val: pt.ram, p: pt.pressure })), (v) => (v.p >= 4 || v.val >= 90 ? t.blocked : v.p >= 2 || v.val >= 75 ? t.working : t.done)))
      .child(spark(
        "Agents active (working vs blocked)",
        a.timeline.map((pt) => ({ val: pt.working + pt.blocked, blocked: pt.blocked })),
        (v) => (v.blocked > 0 ? t.blocked : v.val > 0 ? t.accent : t.border),
        Math.max(4, ...a.timeline.map((pt) => pt.working + pt.blocked)),
      ))
    : div().text_size(12).text_color(t.muted).child("Timeline appears after 2+ telemetry samples (~10s).");

  return v_flex()
    .id("machine-insights-dashboard")
    .size_full()
    .min_h(0)
    .bg(t.background)
    .text_color(t.foreground)
    .when(Boolean(handle), (el) => el.track_focus(handle))
    .when(Boolean(onClose), (el) => el.on_key_down((e, cx) => {
      if (e.key === "escape") { onClose(); cx.stop_propagation(); }
    }))
    .child(
      h_flex().w_full().flex_none().px(22).py(14).gap(12).items_center().justify_between()
        .bg(t.chrome).border_b(1).border_color(t.border)
        .child(
          h_flex().gap(10).items_center()
            .child(svg("mods/usage-meter/insights.svg").size(16).flex_none().text_color(t.accent))
            .child(div().text_size(15).font_semibold().text_color(t.foreground).child("Machine & Agent Insights"))
            .child(div().px(8).py(2).rounded(10).bg(t.raised).text_size(11).text_color(t.muted).child(a.windowText)),
        )
        .child(
          h_flex().gap(8).items_center()
            .child(div().text_size(11.5).text_color(t.muted).child(`${a.live.working} working · ${a.live.blocked} blocked · ${a.live.total} total`))
            .when(Boolean(onReview), (el) => el.child(
              h_flex().flex_none().rounded(6).overflow_hidden().border_1().border_color(t.accent)
                .child(
                  h_flex().id("dash-review").h(26).px(10).gap(6).items_center()
                    .bg(t.accent).text_color(t.accent_foreground ?? t.solid_foreground ?? "#ffffff")
                    .text_size(11.5).font_semibold().cursor_pointer()
                    .hover((s) => s.opacity(0.9))
                    .tooltip(`Review machine & dev-tool insights${reviewAgent?.name ? ` with ${reviewAgent.name}` : ""}`)
                    .on_click((_e, cx) => onReview(cx))
                    .child(reviewIcon)
                    .child("Review"),
                )
                .when(Boolean(onReviewMenu), (dd) => dd.child(
                  div().id("dash-review-dd").w(22).h(26).flex().items_center().justify_center()
                    .border_l(1).border_color((t.accent_foreground ?? "#ffffff") + "33")
                    .bg(t.accent).cursor_pointer().hover((s) => s.opacity(0.88))
                    .tooltip("Choose agent, model & effort for review")
                    .on_click((_e, cx) => onReviewMenu(cx))
                    .child(svg("mods/workspace-chrome/chevron-down.svg").size(11).text_color(t.accent_foreground ?? t.solid_foreground ?? "#ffffff")),
                )),
            ))
            .child(
              div().id("dash-reset").px(10).py(4).rounded(6).bg(t.raised).border_1().border_color(t.border)
                .text_size(11.5).text_color(t.muted).cursor_pointer()
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .tooltip("Clear accumulated local telemetry history")
                .on_click((_e, cx) => onReset(cx))
                .child("Reset history"),
            )
            .when(Boolean(onClose), (el) => el.child(
              div().id("dash-close").px(8).py(3).rounded(6).bg(t.raised).border_1().border_color(t.border)
                .text_size(13).text_color(t.muted).cursor_pointer()
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .tooltip("Close (Esc)")
                .on_click(() => onClose())
                .child("×"),
            )),
        ),
    )
    .child(
      v_flex()
        .id("machine-insights-scroll")
        .flex_1()
        .min_h(0)
        .overflow_y_scrollbar()
        .track_scroll(scroll)
        .p(20)
        .gap(16)
        .child(
          // Diagnosis banner
          h_flex().id("dash-diagnosis").w_full().p(14).gap(12).items_center().rounded(10)
            .bg(topTone + "18").border_1().border_color(topTone + "55")
            .child(div().size(8).rounded(4).flex_none().bg(topTone))
            .child(
              v_flex().flex_1().min_w(0).gap(2)
                .child(div().text_size(13).font_semibold().text_color(t.foreground).child(a.headline))
                .child(div().text_size(12).text_color(t.muted).whitespace_normal().child(a.recommendation)),
            ),
        )
        .child(
          h_flex().w_full().gap(12).flex_wrap()
            .child(kpiCard(t, "kpi-top", "Primary Bottleneck", a.top ? `${a.top.short} ${a.top.valueText}` : "—", a.top ? a.top.summary : "Waiting for samples", topTone))
            .child(kpiCard(
              t, "kpi-cpu", "Working CPU Avg",
              a.avgWorkingCpu != null ? `${a.avgWorkingCpu}%` : "—",
              `${cpuDelta != null ? `${cpuDelta >= 0 ? "+" : ""}${cpuDelta}% vs idle · ` : ""}peak ${a.peakCpu}%`,
              a.avgWorkingCpu >= 90 ? t.blocked : a.avgWorkingCpu >= 70 ? t.working : t.foreground,
            ))
            .child(kpiCard(
              t, "kpi-ram", "Working RAM Avg",
              a.avgWorkingRam != null ? `${a.avgWorkingRam}%` : "—",
              a.peakUsedGb ? `peak ${a.peakUsedGb.toFixed(1)}${a.totalGb ? `/${a.totalGb}` : ""} GB` : `peak ${a.peakRam}%`,
              a.avgWorkingRam >= 90 ? t.blocked : a.avgWorkingRam >= 75 ? t.working : t.foreground,
            ))
            .child(kpiCard(
              t, "kpi-devtools", "Dev Tools Footprint",
              dt?.hasData ? `${Math.round(dt.liveTotalCpu)}% · ${fmtRamMb(dt.liveTotalRamMb)} RSS` : "—",
              dt?.hasData
                ? `${dt.liveTotalRamPct.toFixed(0)}% RSS · ${dt.topTool ? `top: ${dt.topTool.name}` : `${dt.liveCount} active`}`
                : "Sampling dev processes…",
              dt?.liveTotalCpu >= 50 || dt?.liveTotalRamPct >= 40 ? t.blocked : dt?.liveTotalCpu >= 25 || dt?.liveTotalRamPct >= 20 ? t.working : t.foreground,
            ))
            .child(kpiCard(
              t, "kpi-eff", "Agent Active Ratio",
              a.efficiencyPct != null ? `${a.efficiencyPct}%` : "—",
              `${a.hwHotPct}% working time under HW pressure`,
              a.efficiencyPct != null && a.efficiencyPct < 55 ? t.blocked : a.efficiencyPct != null && a.efficiencyPct < 75 ? t.working : t.done,
            )),
        )
        .child(panelBox(t, "dash-ranking", "Bottleneck Ranking", "Higher score = stronger constraint on agent throughput", rankingBody))
        .child(panelBox(t, "dash-devtools", "Developer Tools Impact on Machine", devToolsSub, devToolsBody))
        .when(Boolean(a.quota?.providers?.length), (el) => el.child(
          panelBox(t, "dash-quota", "API Quota Pace by Provider", a.quota.summary, quotaBody),
        ))
        .child(panelBox(t, "dash-concurrency", "Machine Load by Concurrent Working Agents", "How CPU, RAM, and pressure scale with parallel agents", concurrencyBody))
        .child(panelBox(t, "dash-programs", "Breakdown by Agent Runtime", "Blocked wait ratio and machine load while each runtime works", programsBody))
        .child(panelBox(t, "dash-timeline", "Recent Telemetry Timeline", `Last ${a.timeline.length} samples`, timelineBody)),
    );
}
