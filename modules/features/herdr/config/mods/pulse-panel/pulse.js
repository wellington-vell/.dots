// Pure analysis, narrative synthesis, AI briefing prompt builder, and GPUI renderers
// for the "How it's going" workspace & daily pulse panel and full-tab dashboard.

import { div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

const PROVIDERS = [
  { key: "claude", name: "Claude", short: "Claude" },
  { key: "antigravity", name: "Antigravity", short: "Agy" },
  { key: "grok", name: "Grok", short: "Grok" },
];

const ICON = {
  pulse: "mods/pulse-panel/pulse.svg",
  expand: "mods/pulse-panel/expand.svg",
  refresh: "mods/pulse-panel/refresh.svg",
  commit: "assets/octicons/git-commit.svg",
  branch: "assets/octicons/git-branch.svg",
  pr: "assets/octicons/git-pull-request.svg",
  merged: "assets/octicons/git-merge.svg",
  alert: "assets/octicons/alert.svg",
  check: "assets/octicons/check.svg",
  bulb: "assets/octicons/light-bulb.svg",
  stack: "assets/octicons/stack.svg",
  chevronDown: "assets/octicons/chevron-down.svg",
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const withAlpha = (hex, aa) =>
  typeof hex === "string" && hex.startsWith("#") && hex.length >= 7 ? hex.slice(0, 7) + aa : hex;

export function fmtAgo(ms, now = Date.now()) {
  if (!ms) return "";
  const diff = Math.max(0, now - ms);
  const m = Math.floor(diff / 60_000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

export function fmtResetIn(ms) {
  const m = Math.max(0, Math.round((Number(ms) || 0) / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  const d = Math.floor(h / 24), rem = h % 24;
  return rem ? `${d}d ${rem}h` : `${d}d`;
}

function summarizeQuota(usage, now) {
  const raw = usage && typeof usage === "object" ? usage : {};
  const providers = [];
  let tightest = null;
  let bestSpare = null;

  for (const p of PROVIDERS) {
    const entry = raw[p.key];
    const rawWins = Array.isArray(entry?.windows) ? entry.windows : [];
    const wins = rawWins.filter((w) => !(p.key === "antigravity" && (w?.window === "5h" || /5-hour/i.test(w?.label ?? ""))));
    if (!wins.length) continue;
    const mapped = wins.map((w) => {
      const label = String(w.label || "");
      const remMode = w?.mode === "remaining" || p.key === "antigravity";
      const used = Number.isFinite(Number(w?.used))
        ? clamp(Math.round(Number(w.used)), 0, 100)
        : remMode && Number.isFinite(Number(w?.remaining))
          ? clamp(Math.round(100 - Number(w.remaining)), 0, 100)
          : 0;
      const remaining = Math.max(0, 100 - used);
      const resetsMs = w.resetsAt ? Math.max(0, Number(w.resetsAt) - now) : 0;
      // Grok's separate "API" add-on bucket sits at 100% when $0 API credits are enabled;
      // keep it visible in the breakdown without drowning out primary plan quotas.
      const auxiliary = p.key === "grok" && /^api$/i.test(label) && wins.some((o) => !/^api$/i.test(String(o?.label || "").trim()));
      return {
        providerKey: p.key,
        provider: p.name,
        short: p.short,
        label,
        used,
        remaining,
        resetsIn: resetsMs > 0 ? fmtResetIn(resetsMs) : "",
        auxiliary,
        level: auxiliary ? "ok" : used >= 90 ? "hot" : used >= 75 ? "warn" : "ok",
      };
    });
    const primary = mapped.filter((w) => !w.auxiliary);
    const pool = primary.length ? primary : mapped;
    const peak = [...pool].sort((a, b) => b.used - a.used)[0];
    providers.push({ key: p.key, name: p.name, short: p.short, windows: mapped, peak });
    if (peak && (!tightest || peak.used > tightest.used)) tightest = peak;
    for (const w of pool) {
      if (!bestSpare || w.remaining > bestSpare.remaining) bestSpare = w;
    }
  }

  return {
    providers,
    tightest,
    bestSpare,
    summary: tightest
      ? `${tightest.provider} ${tightest.label} at ${tightest.used}%${tightest.resetsIn ? ` (resets in ${tightest.resetsIn})` : ""}`
      : "No quota telemetry",
  };
}

// Pure synthesis of all workspace signals into a structured "How it's going" snapshot.
export function analyzePulse({
  spaces = [],
  panes = [],
  agents = [],
  github = null,
  linear = null,
  usage = null,
  snippets = null,
  dismissed = null,
  git = null,
  coordinators = null,
  timeframe = "today",
  now = Date.now(),
} = {}) {
  const hidden = dismissed && typeof dismissed === "object" ? dismissed : {};
  const snips = snippets && typeof snippets === "object" ? snippets : {};

  // 0. Coordinator status reports (pushed via `herdr-pulse post`)
  const agentByAddr = new Map(agents.map((a) => [a.address, a]));
  const rawCoordMap = coordinators?.coordinators && typeof coordinators.coordinators === "object" ? coordinators.coordinators : {};
  const coordinatorList = Object.values(rawCoordMap)
    .filter((c) => c && typeof c === "object" && c.summary)
    .map((c) => {
      const liveAgent = c.terminal ? (agentByAddr.get(c.terminal) ?? null) : null;
      const openAsk = Boolean(c.ask && !c.answered);
      const unread = openAsk || Number(c.updatedAt || 0) > Number(c.ackedAt || 0);
      const urgent = openAsk || ((c.status === "blocked" || c.status === "error") && unread);
      return {
        ...c,
        liveAgent,
        openAsk,
        unread,
        urgent,
        age: fmtAgo(c.updatedAt, now),
      };
    })
    .sort((a, b) =>
      Number(b.urgent) - Number(a.urgent) ||
      Number(b.unread) - Number(a.unread) ||
      Number(b.updatedAt || 0) - Number(a.updatedAt || 0),
    );
  const coordUrgent = coordinatorList.filter((c) => c.urgent);
  const coordUnread = coordinatorList.filter((c) => c.unread);
  const coordinatorFeed = (Array.isArray(coordinators?.feed) ? coordinators.feed : []).slice(0, 25).map((ev) => ({
    ...ev,
    age: fmtAgo(ev.at, now),
  }));

  // 1. Live agents
  const blocked = [];
  const working = [];
  const done = [];
  const idle = [];
  for (const a of agents) {
    const item = {
      ...a,
      snippet: snips[a.address] || "",
      age: fmtAgo(a.since, now),
    };
    if (a.status === "blocked") blocked.push(item);
    else if (a.status === "working") working.push(item);
    else if (a.status === "done") {
      if (hidden[a.address] !== (a.since ?? a.seq)) done.push(item);
      else idle.push(item);
    } else {
      idle.push(item);
    }
  }
  blocked.sort((a, b) => (a.since ?? 0) - (b.since ?? 0));
  done.sort((a, b) => (b.since ?? 0) - (a.since ?? 0));
  working.sort((a, b) => (a.since ?? 0) - (b.since ?? 0));

  // 2. Git stats across workspace repos
  const repos = Array.isArray(git?.repos) ? git.repos : [];
  const totalCommits = repos.reduce((sum, r) => sum + (Number(r.commits) || 0), 0);
  const totalAdd = repos.reduce((sum, r) => sum + (Number(r.additions) || 0), 0);
  const totalDel = repos.reduce((sum, r) => sum + (Number(r.deletions) || 0), 0);
  const dirtyRepos = repos.filter((r) => (r.dirty || 0) > 0);
  const totalDirtyFiles = repos.reduce((sum, r) => sum + (Number(r.dirty) || 0), 0);
  const recentCommits = repos
    .flatMap((r) =>
      (r.recent ?? []).map((c) => ({
        ...c,
        repoName: r.name,
        repoRoot: r.root,
        on: r.on ?? null,
      })),
    )
    .sort((a, b) => (b.ts || 0) - (a.ts || 0))
    .slice(0, 20);

  // Activity buckets (hours for Today, days for 7d)
  const bucketCount = timeframe === "7d" ? 7 : 12;
  const buckets = [];
  if (timeframe === "7d") {
    const startDay = new Date(now);
    startDay.setHours(0, 0, 0, 0);
    const baseMs = startDay.getTime() - 6 * DAY_MS;
    const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    for (let i = 0; i < 7; i++) {
      const d = new Date(baseMs + i * DAY_MS);
      buckets.push({ label: dayNames[d.getDay()], start: baseMs + i * DAY_MS, end: baseMs + (i + 1) * DAY_MS, count: 0 });
    }
  } else {
    const spanMs = 2 * HOUR_MS;
    const alignedEnd = Math.ceil(now / HOUR_MS) * HOUR_MS;
    const baseMs = alignedEnd - bucketCount * spanMs;
    for (let i = 0; i < bucketCount; i++) {
      const start = baseMs + i * spanMs;
      const d = new Date(start);
      buckets.push({ label: `${String(d.getHours()).padStart(2, "0")}h`, start, end: start + spanMs, count: 0 });
    }
  }
  for (const r of repos) {
    for (const ts of r.commitTimestamps ?? []) {
      const ms = Number(ts) * 1000;
      const b = buckets.find((x) => ms >= x.start && ms < x.end);
      if (b) b.count++;
    }
  }

  // 3. GitHub PRs & reviews
  const ghPrs = Array.isArray(github?.prs) ? github.prs : [];
  const failingPrs = ghPrs.filter((p) => p.ci === "fail");
  const draftPrs = ghPrs.filter((p) => p.draft);
  const readyPrs = ghPrs.filter((p) => !p.draft && p.ci !== "fail");
  const reviews = Array.isArray(github?.reviews) ? github.reviews : [];

  // 4. Linear issues
  const allLinear = Array.isArray(linear?.issues) ? linear.issues : [];
  const inProgressLinear = allLinear.filter((i) => i.stateType === "started");
  const urgentLinear = allLinear.filter((i) => i.priority === 1 || i.priority === 2);

  // 5. Quota
  const quota = summarizeQuota(usage, now);

  // 6. Per-space synthesis
  const panesByTab = new Map();
  for (const p of panes) {
    const arr = panesByTab.get(p.tab) ?? [];
    arr.push(p);
    panesByTab.set(p.tab, arr);
  }
  const repoByRoot = new Map(repos.map((r) => [`${r.on ?? ""}:${r.root}`, r]));
  const spaceSummaries = spaces.map((sp) => {
    const spAgents = agents.filter((a) => a.space === sp.id);
    const spTabs = sp.tabs ?? [];
    const spPanes = spTabs.flatMap((t) => panesByTab.get(t.id) ?? []);
    const branches = [...new Set(spPanes.map((p) => p.branch).filter(Boolean))];
    const repo = repoByRoot.get(`${sp.machine ?? ""}:${sp.folder}`) ??
      repos.find((r) => (r.on ?? null) === (sp.machine ?? null) && sp.folder && (sp.folder === r.root || sp.folder.startsWith(`${r.root}/`)));
    const linkedIssues = inProgressLinear.filter((iss) =>
      branches.some((b) => b === iss.branchName || b.toLowerCase().includes(iss.identifier.toLowerCase())),
    );
    const spBlocked = spAgents.filter((a) => a.status === "blocked").length;
    const spWorking = spAgents.filter((a) => a.status === "working").length;
    const spDone = spAgents.filter((a) => a.status === "done" && hidden[a.address] !== (a.since ?? a.seq)).length;
    return {
      id: sp.id,
      name: sp.name,
      folder: sp.folder,
      machine: sp.machine ?? null,
      active: Boolean(sp.active),
      branch: sp.branch || branches[0] || repo?.branch || "",
      tabs: spTabs.length,
      working: spWorking,
      blocked: spBlocked,
      done: spDone,
      totalAgents: spAgents.length,
      commits: repo?.commits ?? 0,
      dirty: repo?.dirty ?? 0,
      additions: repo?.additions ?? 0,
      deletions: repo?.deletions ?? 0,
      linkedIssues,
      status: spBlocked > 0 ? "blocked" : spDone > 0 ? "done" : spWorking > 0 ? "working" : "idle",
    };
  });

  // 7. Narrative mood & headline ("How it's going")
  const attentionCount = coordUrgent.length + blocked.length + failingPrs.length + reviews.length;
  const windowWord = timeframe === "7d" ? "this week" : "today";
  let mood = "calm"; // "blocked" | "flowing" | "shipping" | "calm"
  let headline = "";
  let recommendation = "";

  if (coordUrgent.length > 0) {
    mood = "blocked";
    const first = coordUrgent[0];
    headline = coordUrgent.length === 1
      ? `Coordinator needs you — ${first.domain}`
      : `${coordUrgent.length} coordinators need input`;
    recommendation = first.openAsk
      ? `${first.ask}${first.options?.length ? ` (${first.options.length} quick options below)` : ""}`
      : first.summary;
  } else if (blocked.length > 0 || failingPrs.length > 0) {
    mood = "blocked";
    const parts = [];
    if (blocked.length > 0) parts.push(`${blocked.length} agent${blocked.length === 1 ? "" : "s"} waiting on you`);
    if (failingPrs.length > 0) parts.push(`${failingPrs.length} PR${failingPrs.length === 1 ? "" : "s"} with failing CI`);
    headline = `Needs attention — ${parts.join(" & ")}`;
    const tips = [];
    if (blocked[0]) tips.push(`Unblock ${blocked[0].space_name} · ${blocked[0].tab_name}`);
    if (failingPrs[0]) tips.push(`check CI on #${failingPrs[0].number}`);
    if (quota.tightest?.used >= 85) tips.push(`watch ${quota.tightest.provider} ${quota.tightest.label} quota (${quota.tightest.used}%)`);
    recommendation = tips.length ? `${tips.join("; ")}.` : "Resolve open blockers to keep agents moving.";
  } else if (coordinatorList.length > 0 && coordUnread.length > 0) {
    const top = coordUnread[0];
    mood = top.status === "shipping" || top.status === "done" ? "shipping" : "flowing";
    headline = coordUnread.length === 1
      ? `${top.domain} — ${top.status}${top.progress ? ` (${top.progress.done}/${top.progress.total})` : ""}`
      : `${coordUnread.length} coordinator updates ready`;
    recommendation = top.summary;
  } else if (working.length > 0 || done.length > 0) {
    mood = totalCommits > 0 || done.length > 0 ? "shipping" : "flowing";
    const bits = [];
    if (working.length > 0) bits.push(`${working.length} agent${working.length === 1 ? "" : "s"} working`);
    if (done.length > 0) bits.push(`${done.length} finished`);
    if (totalCommits > 0) bits.push(`${totalCommits} commit${totalCommits === 1 ? "" : "s"} ${windowWord}`);
    headline = `In flow — ${bits.join(", ")}`;
    const notes = [];
    if (done.length > 0) notes.push(`Review ${done.length} finished agent${done.length === 1 ? "" : "s"}`);
    if (reviews.length > 0) notes.push(`${reviews.length} PR review${reviews.length === 1 ? "" : "s"} waiting`);
    if (dirtyRepos.length > 0) notes.push(`${totalDirtyFiles} uncommitted change${totalDirtyFiles === 1 ? "" : "s"} in ${dirtyRepos.length} repo${dirtyRepos.length === 1 ? "" : "s"}`);
    recommendation = notes.length ? `${notes.join(" · ")}.` : "Momentum looks steady across your active spaces.";
  } else if (totalCommits > 0 || totalDirtyFiles > 0) {
    mood = "shipping";
    headline = `Steady progress — ${totalCommits} commit${totalCommits === 1 ? "" : "s"} ${windowWord}`;
    recommendation = dirtyRepos.length
      ? `${totalDirtyFiles} uncommitted file${totalDirtyFiles === 1 ? "" : "s"} across ${dirtyRepos.length} repo${dirtyRepos.length === 1 ? "" : "s"}${inProgressLinear.length ? ` · ${inProgressLinear.length} Linear ticket${inProgressLinear.length === 1 ? "" : "s"} in progress` : ""}.`
      : inProgressLinear.length
        ? `${inProgressLinear.length} Linear ticket${inProgressLinear.length === 1 ? "" : "s"} in progress; all working trees clean.`
        : "All working trees are clean with zero blockers.";
  } else {
    mood = "calm";
    headline = "Calm workspace — ready to kick off work";
    recommendation = inProgressLinear.length
      ? `${inProgressLinear.length} Linear issue${inProgressLinear.length === 1 ? "" : "s"} in progress${reviews.length ? ` and ${reviews.length} PR review${reviews.length === 1 ? "" : "s"} waiting` : ""}.`
      : reviews.length
        ? `${reviews.length} PR review${reviews.length === 1 ? "" : "s"} waiting for you.`
        : "No blocked agents, no failing CI, and clean repos.";
  }

  return {
    timeframe,
    windowLabel: timeframe === "7d" ? "Last 7 days" : "Today",
    mood,
    headline,
    recommendation,
    attentionCount,
    agents: {
      total: agents.length,
      working,
      blocked,
      done,
      idle,
    },
    git: {
      repos,
      totalCommits,
      totalAdd,
      totalDel,
      dirtyRepos,
      totalDirtyFiles,
      recentCommits,
      buckets,
      scannedAt: git?.at ?? 0,
      loading: Boolean(git?.loading),
    },
    github: {
      prs: ghPrs,
      failingPrs,
      draftPrs,
      readyPrs,
      reviews,
      totalOpen: ghPrs.length,
    },
    linear: {
      total: allLinear.length,
      inProgress: inProgressLinear,
      urgent: urgentLinear,
      notConnected: Boolean(linear?.notConnected),
    },
    quota,
    spaces: spaceSummaries,
    coordinators: {
      list: coordinatorList,
      urgent: coordUrgent,
      unread: coordUnread,
      feed: coordinatorFeed,
    },
  };
}

export function buildPulseBriefingTask(a) {
  const lines = [
    `Give me a crisp "How it's going" briefing and standup summary (${a.windowLabel}) based on my live Herdr workspace snapshot below.`,
    "",
    `Status: ${a.headline}`,
    `Note: ${a.recommendation}`,
    `Coordinators reporting: ${a.coordinators?.list?.length ?? 0} (${a.coordinators?.urgent?.length ?? 0} needing input, ${a.coordinators?.unread?.length ?? 0} unread)`,
    `Agents: ${a.agents.working.length} working, ${a.agents.blocked.length} blocked, ${a.agents.done.length} done, ${a.agents.idle.length} idle (${a.agents.total} total)`,
    `Git (${a.windowLabel}): ${a.git.totalCommits} commits (+${a.git.totalAdd} / -${a.git.totalDel}), ${a.git.totalDirtyFiles} uncommitted files across ${a.git.dirtyRepos.length} dirty repos`,
    `GitHub: ${a.github.totalOpen} open PRs (${a.github.failingPrs.length} failing CI, ${a.github.draftPrs.length} draft), ${a.github.reviews.length} review requests`,
    `Linear: ${a.linear.inProgress.length} in progress (${a.linear.urgent.length} urgent/high), ${a.linear.total} open`,
    `Quota: ${a.quota.summary}`,
  ];

  if (a.coordinators?.list?.length) {
    lines.push("", "Coordinator reports:");
    for (const c of a.coordinators.list.slice(0, 10)) {
      const prog = c.progress ? ` (${c.progress.done}/${c.progress.total})` : "";
      lines.push(`- [${String(c.status || "flowing").toUpperCase()}] ${c.domain}${prog}: ${c.summary}${c.next ? ` | Next: ${c.next}` : ""}${c.openAsk ? ` | ASK: ${c.ask}` : ""}`);
    }
  }

  if (a.agents.blocked.length || a.agents.done.length || a.agents.working.length) {
    lines.push("", "Active & waiting agents:");
    for (const ag of [...a.agents.blocked, ...a.agents.done, ...a.agents.working].slice(0, 12)) {
      lines.push(`- [${ag.status.toUpperCase()}] ${ag.space_name} · ${ag.tab_name} (${ag.program?.name || ag.app || "agent"}, ${ag.age || "now"})${ag.snippet ? ` — ${ag.snippet}` : ""}`);
    }
  }

  if (a.git.recentCommits.length) {
    lines.push("", `Recent commits (${a.windowLabel}):`);
    for (const c of a.git.recentCommits.slice(0, 12)) {
      lines.push(`- ${c.repoName} ${c.hash}: ${c.subject} (${c.when || ""})`);
    }
  }

  if (a.github.failingPrs.length || a.github.reviews.length) {
    lines.push("", "PRs needing attention:");
    for (const p of a.github.failingPrs.slice(0, 6)) {
      lines.push(`- [CI FAIL] ${p.repoName || ""}#${p.number}: ${p.title}`);
    }
    for (const r of a.github.reviews.slice(0, 6)) {
      lines.push(`- [REVIEW] ${r.repo || ""}#${r.number}: ${r.title}`);
    }
  }

  if (a.linear.inProgress.length) {
    lines.push("", "Linear issues in progress:");
    for (const iss of a.linear.inProgress.slice(0, 8)) {
      lines.push(`- ${iss.identifier}: ${iss.title} (${iss.state})`);
    }
  }

  lines.push(
    "",
    "Summarize: (1) What shipped or progressed, (2) Active work in flight across spaces/agents, (3) Blockers & risks (blocked agents, failing CI, dirty trees, quota), and (4) Top 3 concrete next actions. Keep it scannable and concise. Do not modify files or run destructive commands.",
  );
  return lines.join("\n");
}

function moodColor(t, mood) {
  if (mood === "blocked" || mood === "error") return t.blocked;
  if (mood === "shipping" || mood === "done") return t.done;
  if (mood === "flowing" || mood === "working") return t.working;
  return t.accent;
}

function renderCoordinatorCard(t, c, {
  idPrefix,
  onFocusCoordinator,
  onAckCoordinator,
  onDismissCoordinator,
  onAnswerCoordinator,
}) {
  const col = moodColor(t, c.status);
  const stop = (_e, cx) => cx.stop_propagation();
  const progPct = c.progress?.total ? Math.round((c.progress.done / c.progress.total) * 100) : null;

  return v_flex()
    .id(`${idPrefix}-coord-${c.id}`)
    .w_full()
    .p(10)
    .gap(6)
    .rounded(8)
    .bg(t.background)
    .border_1()
    .border_color(c.urgent ? withAlpha(t.blocked, "88") : c.unread ? withAlpha(col, "66") : t.border)
    // Header row: status pill, domain, age, ack/clear buttons
    .child(
      h_flex().w_full().gap(6).items_center()
        .child(
          div().px(6).py(1).rounded(4).bg(withAlpha(col, "22")).text_size(10).font_semibold().text_color(col)
            .child(String(c.status || "flowing").toUpperCase()),
        )
        .when(Boolean(c.liveAgent), (el) => el.child(statusDot(t, c.liveAgent.status, 7)))
        .child(
          div().id(`${idPrefix}-cfocus-${c.id}`).flex_1().min_w(0).truncate().text_size(12.5).font_semibold()
            .text_color(t.foreground).cursor_pointer().hover((s) => s.text_color(t.accent))
            .tooltip(c.terminal ? `Jump to coordinator (${c.terminal})` : c.cwd || c.domain)
            .on_click((_e, cx) => onFocusCoordinator(c, cx))
            .child(c.domain),
        )
        .when(c.delegates != null && c.delegates > 0, (el) => el.child(
          div().px(5).py(1).rounded(4).bg(t.raised).text_size(10).text_color(t.muted)
            .child(`${c.delegates} del`),
        ))
        .when(Boolean(c.age), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(c.age)))
        .when(c.unread, (el) => el.child(
          div().id(`${idPrefix}-cack-${c.id}`).px(5).h(18).flex().items_center().justify_center().rounded(4)
            .cursor_pointer().text_size(11).text_color(t.dim).hover((s) => s.bg(t.raised).text_color(t.done))
            .tooltip("Mark as read")
            .on_mouse_down("left", stop)
            .on_click((_e, cx) => { cx.stop_propagation(); onAckCoordinator(c.id, cx); })
            .child("✓"),
        ))
        .child(
          div().id(`${idPrefix}-cdel-${c.id}`).px(5).h(18).flex().items_center().justify_center().rounded(4)
            .cursor_pointer().text_size(11).text_color(t.dim).hover((s) => s.bg(t.raised).text_color(t.foreground))
            .tooltip("Dismiss coordinator card")
            .on_mouse_down("left", stop)
            .on_click((_e, cx) => { cx.stop_propagation(); onDismissCoordinator(c.id, cx); })
            .child("×"),
        ),
    )
    // Summary
    .child(div().text_size(12).text_color(t.foreground).whitespace_normal().child(c.summary))
    // Optional progress bar
    .when(progPct != null, (el) => el.child(
      v_flex().w_full().gap(3)
        .child(
          h_flex().w_full().justify_between().text_size(10.5).text_color(t.dim)
            .child(`Progress ${c.progress.done}/${c.progress.total}`)
            .child(`${progPct}%`),
        )
        .child(bar(t, progPct, col, 4)),
    ))
    // Optional "Next" line
    .when(Boolean(c.next), (el) => el.child(
      div().text_size(11).text_color(t.muted).whitespace_normal().child(`Next: ${c.next}`),
    ))
    // Interactive ask box with 1-click reply buttons
    .when(c.openAsk, (el) => el.child(
      v_flex().w_full().p(8).gap(6).rounded(6).bg(withAlpha(t.blocked, "14")).border_1().border_color(withAlpha(t.blocked, "55"))
        .child(div().text_size(11.5).font_semibold().text_color(t.foreground).whitespace_normal().child(c.ask))
        .when(Array.isArray(c.options) && c.options.length > 0, (optsEl) => optsEl.child(
          h_flex().gap(6).flex_wrap().children(c.options.map((opt, oi) => {
            const primary = oi === 0;
            return div()
              .id(`${idPrefix}-copt-${c.id}-${oi}`)
              .px(8)
              .py(3)
              .rounded(5)
              .text_size(11)
              .font_medium()
              .cursor_pointer()
              .border_1()
              .border_color(primary ? t.accent : t.border)
              .bg(primary ? t.accent : t.raised)
              .text_color(primary ? (t.accent_foreground ?? t.solid_foreground ?? "#ffffff") : t.foreground)
              .hover((s) => s.opacity(0.88))
              .tooltip(c.terminal ? `Send "${opt}" to ${c.terminal}` : `Record "${opt}"`)
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => { cx.stop_propagation(); onAnswerCoordinator(c, opt, cx); })
              .child(opt);
          })),
        )),
    ))
    // Answered confirmation
    .when(Boolean(c.answered?.choice), (el) => el.child(
      div().text_size(11).text_color(t.done).child(`✓ Replied: ${c.answered.choice}`),
    ));
}

function renderCoordinatorEmptyHint(t, idPrefix, onCopyHint) {
  return h_flex()
    .id(`${idPrefix}-coord-empty`)
    .w_full()
    .p(10)
    .gap(8)
    .items_center()
    .rounded(8)
    .bg(t.background)
    .border_1()
    .border_color(t.border)
    .child(
      v_flex().flex_1().min_w(0).gap(2)
        .child(div().text_size(12).font_medium().text_color(t.foreground).child("No coordinator updates yet"))
        .child(div().text_size(11).text_color(t.dim).whitespace_normal().child("Coordinators can report progress, milestones, and asks here via `herdr-pulse post`.")),
    )
    .child(
      div().id(`${idPrefix}-copy-cmd`).px(8).h(22).flex().items_center().rounded(5).flex_none()
        .bg(t.raised).border_1().border_color(t.border).text_size(11).text_color(t.muted).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("Copy example herdr-pulse command")
        .on_click((_e, cx) => onCopyHint(cx))
        .child("Copy cmd"),
    );
}

function statusDot(t, status, size = 8) {
  if (status === "working") {
    return div().size(size + 1).rounded(5).border_2().border_color(t.working).flex_none();
  }
  const col = status === "blocked" ? t.blocked : status === "done" ? t.done : t.dim;
  return div().size(size).rounded(4).bg(col).flex_none();
}

function bar(t, pct, color, h = 5) {
  const fill = clamp(Math.round(pct || 0), 0, 100);
  return h_flex().w_full().h(h).rounded(3).bg(t.raised).overflow_hidden()
    .when(fill > 0, (el) => el.child(div().h_full().w(`${fill}%`).bg(color).rounded(3)));
}

function kpiCard(t, id, label, value, sub, valueColor, onClick = null) {
  const el = v_flex().id(id).flex_1().min_w(140).p(12).gap(3).rounded(8)
    .bg(t.surface ?? t.chrome).border_1().border_color(t.border);
  if (onClick) {
    el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => onClick(cx));
  }
  return el
    .child(div().text_size(11).text_color(t.muted).child(label))
    .child(div().text_size(18).font_semibold().text_color(valueColor ?? t.foreground).child(String(value)))
    .child(div().text_size(11).text_color(t.dim).truncate().child(String(sub || "")));
}

function panelBox(t, id, title, sub, body) {
  return v_flex().id(id).w_full().p(14).gap(10).rounded(10)
    .bg(t.surface ?? t.chrome).border_1().border_color(t.border)
    .child(
      h_flex().w_full().items_center().justify_between().gap(8)
        .child(div().text_size(13).font_semibold().text_color(t.foreground).child(title))
        .when(Boolean(sub), (el) => el.child(div().text_size(11).text_color(t.dim).truncate().child(sub))),
    )
    .child(body);
}

function renderBriefingButton(t, { idPrefix, onBriefing, onBriefingMenu, reviewAgent }) {
  const fg = t.accent_foreground ?? t.solid_foreground ?? "#ffffff";
  const agentIcon = reviewAgent?.icon
    ? (reviewAgent.tint
        ? svg(reviewAgent.icon).size(12).flex_none().text_color(fg)
        : image(reviewAgent.icon).size(12).flex_none())
    : svg(ICON.bulb).size(12).flex_none().text_color(fg);

  return h_flex().flex_none().rounded(6).overflow_hidden().border_1().border_color(t.accent)
    .child(
      h_flex().id(`${idPrefix}-briefing`).h(24).px(8).gap(5).items_center()
        .bg(t.accent).text_color(fg).text_size(11.5).font_semibold().cursor_pointer()
        .hover((s) => s.opacity(0.9))
        .tooltip(`Generate AI briefing & standup${reviewAgent?.name ? ` with ${reviewAgent.name}` : ""}`)
        .on_click((_e, cx) => onBriefing(cx))
        .child(agentIcon)
        .child("Briefing"),
    )
    .when(Boolean(onBriefingMenu), (dd) => dd.child(
      div().id(`${idPrefix}-briefing-dd`).w(20).h(24).flex().items_center().justify_center()
        .border_l(1).border_color(withAlpha(fg, "33"))
        .bg(t.accent).cursor_pointer().hover((s) => s.opacity(0.88))
        .tooltip("Choose agent, model & effort for briefing")
        .on_click((_e, cx) => onBriefingMenu(cx))
        .child(svg(ICON.chevronDown).size(11).text_color(fg)),
    ));
}

function renderTimeframeToggle(t, idPrefix, timeframe, onTimeframe) {
  const opts = [
    { id: "today", label: "Today" },
    { id: "7d", label: "7d" },
  ];
  return h_flex().flex_none().rounded(6).border_1().border_color(t.border).bg(t.background).overflow_hidden()
    .children(opts.map((o, idx) => {
      const on = timeframe === o.id;
      return div().id(`${idPrefix}-tf-${o.id}`).px(8).h(24).flex().items_center().cursor_pointer()
        .when(idx > 0, (el) => el.border_l(1).border_color(t.border))
        .bg(on ? t.selected : t.background)
        .text_size(11).font_medium().text_color(on ? t.accent : t.muted)
        .hover((s) => s.bg(on ? t.selected : t.hover))
        .on_click((_e, cx) => onTimeframe(o.id, cx))
        .child(o.label);
    }));
}

function renderCommitChart(t, buckets, height = 52) {
  const max = Math.max(1, ...buckets.map((b) => b.count));
  return v_flex().w_full().gap(5)
    .child(
      h_flex().w_full().h(height).gap(4).items_end()
        .children(buckets.map((b, idx) => {
          const barH = b.count > 0 ? Math.max(4, Math.round((b.count / max) * (height - 4))) : 2;
          const color = b.count > 0 ? t.accent : t.border;
          return v_flex().id(`pb-bar-${idx}`).flex_1().h_full().justify_end().items_center()
            .tooltip(`${b.label}: ${b.count} commit${b.count === 1 ? "" : "s"}`)
            .child(div().w_full().h(barH).rounded(2).bg(color));
        })),
    )
    .child(
      h_flex().w_full().gap(4)
        .children(buckets.map((b, idx) =>
          div().flex_1().text_center().text_size(9.5).text_color(t.dim)
            .child(buckets.length <= 7 || idx % 2 === 0 ? b.label : ""),
        )),
    );
}

// Compact side-panel renderer (right-hand rail panel in hub.json).
export function renderPulseSidePanel({
  analysis: a,
  t,
  onTimeframe,
  onRefresh,
  onExpand,
  onBriefing,
  onBriefingMenu,
  reviewAgent,
  onFocusAgent,
  onSelectSpace,
  onOpenPr,
  onOpenLinear,
  onOpenCommit,
  onFocusCoordinator,
  onAckCoordinator,
  onAckAllCoordinators,
  onDismissCoordinator,
  onAnswerCoordinator,
  onCopyHint,
}) {
  const tone = moodColor(t, a.mood);
  const activeAgents = [...a.agents.blocked, ...a.agents.done, ...a.agents.working];

  const miniCard = (id, label, value, sub, col) =>
    v_flex().id(id).flex_1().min_w(0).p(9).gap(2).rounded(7)
      .bg(t.background).border_1().border_color(t.border)
      .child(div().text_size(10.5).text_color(t.dim).child(label))
      .child(div().text_size(15).font_semibold().text_color(col ?? t.foreground).child(String(value)))
      .child(div().text_size(10.5).text_color(t.muted).truncate().child(String(sub)));

  const sectionHead = (title, right) =>
    h_flex().w_full().px(14).pt(12).pb(4).items_center().justify_between()
      .child(div().text_size(11).font_semibold().text_color(t.dim).child(title))
      .when(Boolean(right), (el) => el.child(div().text_size(10.5).text_color(t.dim).child(String(right))));

  return v_flex().id("pulse-panel").size_full().min_h(0).overflow_hidden().bg(t.chrome).text_color(t.foreground).text_size(13)
    // Header
    .child(
      v_flex().flex_none().px(14).pt(10).pb(9).gap(8).border_b(1).border_color(t.border)
        .child(
          h_flex().gap(7).items_center()
            .child(svg(ICON.pulse).size(15).flex_none().text_color(tone))
            .child(div().flex_1().min_w(0).truncate().font_semibold().child("How it's going"))
            .child(
              div().id("pulse-refresh").size(24).flex().items_center().justify_center().rounded(5).cursor_pointer()
                .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
                .tooltip("Refresh git & workspace pulse")
                .on_click((_e, cx) => onRefresh(cx))
                .child(svg(ICON.refresh).size(13)),
            )
            .child(
              div().id("pulse-expand").size(24).flex().items_center().justify_center().rounded(5).cursor_pointer()
                .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
                .tooltip("Open full-tab How it's going dashboard")
                .on_click((_e, cx) => onExpand(cx))
                .child(svg(ICON.expand).size(13)),
            ),
        )
        .child(
          h_flex().gap(6).items_center().justify_between()
            .child(renderTimeframeToggle(t, "ps", a.timeframe, onTimeframe))
            .child(renderBriefingButton(t, { idPrefix: "ps", onBriefing, onBriefingMenu, reviewAgent })),
        ),
    )
    // Scrollable body
    .child(
      v_flex().id("pulse-scroll").flex_1().min_h(0).overflow_y_scrollbar().pb(14)
        // Diagnosis banner
        .child(
          v_flex().px(14).pt(12).gap(10)
            .child(
              h_flex().id("pulse-banner").w_full().p(10).gap(9).items_start().rounded(8)
                .bg(withAlpha(tone, "18")).border_1().border_color(withAlpha(tone, "55"))
                .child(div().mt(4).size(8).rounded(4).flex_none().bg(tone))
                .child(
                  v_flex().flex_1().min_w(0).gap(2)
                    .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child(a.headline))
                    .child(div().text_size(11.5).text_color(t.muted).whitespace_normal().child(a.recommendation)),
                ),
            )
            // 2x2 KPI grid
            .child(
              h_flex().w_full().gap(8)
                .child(miniCard(
                  "ps-kpi-agents",
                  "Agents",
                  `${a.agents.working.length} / ${a.agents.total}`,
                  a.agents.blocked.length ? `${a.agents.blocked.length} blocked · ${a.agents.done.length} done` : `${a.agents.done.length} done · ${a.agents.idle.length} idle`,
                  a.agents.blocked.length ? t.blocked : a.agents.working.length ? t.working : t.foreground,
                ))
                .child(miniCard(
                  "ps-kpi-git",
                  `Commits (${a.timeframe === "7d" ? "7d" : "today"})`,
                  a.git.loading && !a.git.scannedAt ? "…" : a.git.totalCommits,
                  a.git.loading && !a.git.scannedAt
                    ? "Scanning repos…"
                    : a.git.totalDirtyFiles
                      ? `${a.git.totalDirtyFiles} dirty · +${a.git.totalAdd}/-${a.git.totalDel}`
                      : `+${a.git.totalAdd} / -${a.git.totalDel}`,
                  a.git.totalCommits > 0 ? t.done : t.foreground,
                )),
            )
            .child(
              h_flex().w_full().gap(8)
                .child(miniCard(
                  "ps-kpi-prs",
                  "GitHub PRs",
                  a.github.totalOpen,
                  a.github.failingPrs.length ? `${a.github.failingPrs.length} CI fail · ${a.github.reviews.length} rev` : `${a.github.reviews.length} reviews · ${a.github.draftPrs.length} draft`,
                  a.github.failingPrs.length ? t.blocked : t.foreground,
                ))
                .child(miniCard(
                  "ps-kpi-linear",
                  "Linear active",
                  a.linear.inProgress.length,
                  a.quota.tightest ? `${a.quota.tightest.short} ${a.quota.tightest.used}%` : `${a.linear.total} open`,
                  a.quota.tightest?.used >= 85 ? t.blocked : t.foreground,
                )),
            ),
        )
        // Coordinator updates (hero section)
        .child(
          h_flex().w_full().px(14).pt(12).pb(4).items_center().justify_between()
            .child(div().text_size(11).font_semibold().text_color(t.dim).child(`COORDINATORS${a.coordinators.list.length ? ` (${a.coordinators.list.length})` : ""}`))
            .when(a.coordinators.unread.length > 0, (el) => el.child(
              div().id("ps-coord-ack-all").text_size(10.5).text_color(t.accent).cursor_pointer()
                .hover((s) => s.opacity(0.8))
                .on_click((_e, cx) => onAckAllCoordinators(cx))
                .child("Mark all read"),
            )),
        )
        .child(
          v_flex().px(14).gap(8)
            .when(a.coordinators.list.length === 0, (el) => el.child(renderCoordinatorEmptyHint(t, "ps", onCopyHint)))
            .children(a.coordinators.list.slice(0, 8).map((c) =>
              renderCoordinatorCard(t, c, {
                idPrefix: "ps",
                onFocusCoordinator,
                onAckCoordinator,
                onDismissCoordinator,
                onAnswerCoordinator,
              }),
            )),
        )
        // Recent coordinator timeline
        .when(a.coordinators.feed.length > 1, (el) => el
          .child(sectionHead("UPDATES TIMELINE", `${a.coordinators.feed.length}`))
          .children(a.coordinators.feed.slice(0, 5).map((ev, idx) =>
            h_flex().id(`ps-ev-${idx}`).w_full().px(14).py(5).gap(8).items_start()
              .child(div().mt(4).size(6).rounded(3).flex_none().bg(moodColor(t, ev.status)))
              .child(
                v_flex().flex_1().min_w(0).gap(1)
                  .child(div().text_size(11.5).text_color(t.foreground).truncate().child(ev.summary))
                  .child(div().text_size(10.5).text_color(t.dim).truncate().child(`${ev.domain}${ev.age ? ` · ${ev.age}` : ""}`)),
              ),
          )),
        )
        // Active & waiting agents
        .when(activeAgents.length > 0, (el) => el
          .child(sectionHead("AGENTS IN FLIGHT", `${activeAgents.length}`))
          .children(activeAgents.slice(0, 8).map((ag) =>
            h_flex().id(`ps-ag-${ag.address}`).w_full().px(14).py(7).gap(8).items_center().cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click(() => onFocusAgent(ag.address))
              .child(statusDot(t, ag.status))
              .child(
                v_flex().flex_1().min_w(0).gap(1)
                  .child(div().text_size(12.5).font_medium().truncate().child(`${ag.space_name} · ${ag.tab_name}`))
                  .when(Boolean(ag.snippet || ag.title), (sub) => sub.child(
                    div().text_size(11).text_color(t.muted).truncate().child(ag.snippet || ag.title),
                  )),
              )
              .child(div().flex_none().text_size(10.5).text_color(t.dim).child(ag.age || "")),
          )),
        )
        // Spaces & repos
        .when(a.spaces.length > 0, (el) => el
          .child(sectionHead("SPACES & REPOS", `${a.spaces.length}`))
          .children(a.spaces.slice(0, 8).map((sp) =>
            h_flex().id(`ps-sp-${sp.id}`).w_full().px(14).py(7).gap(8).items_center().cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click(() => onSelectSpace(sp.id))
              .child(statusDot(t, sp.status, 7))
              .child(
                v_flex().flex_1().min_w(0).gap(1)
                  .child(h_flex().gap(6).items_center()
                    .child(div().text_size(12.5).font_medium().truncate().child(sp.name))
                    .when(Boolean(sp.branch), (b) => b.child(div().text_size(10.5).text_color(t.dim).truncate().child(sp.branch))))
                  .child(div().text_size(11).text_color(t.muted).truncate()
                    .child(a.git.loading && !a.git.scannedAt
                      ? "scanning…"
                      : `${sp.commits} commits · ${sp.dirty ? `${sp.dirty} dirty` : "clean"}${sp.linkedIssues.length ? ` · ${sp.linkedIssues[0].identifier}` : ""}`)),
              )
              .when(sp.working > 0 || sp.blocked > 0, (b) => b.child(
                div().px(6).py(1).rounded(8).bg(t.raised).text_size(10.5).font_semibold()
                  .text_color(sp.blocked > 0 ? t.blocked : t.working)
                  .child(sp.blocked > 0 ? `${sp.blocked}!` : `${sp.working}`),
              )),
          )),
        )
        // Recent commits
        .when(a.git.recentCommits.length > 0, (el) => el
          .child(sectionHead(`RECENT COMMITS (${a.timeframe === "7d" ? "7D" : "TODAY"})`, `${a.git.totalCommits}`))
          .children(a.git.recentCommits.slice(0, 6).map((c, idx) =>
            h_flex().id(`ps-cm-${idx}`).w_full().px(14).py(6).gap(8).items_center().cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click(() => onOpenCommit(c))
              .child(svg(ICON.commit).size(13).flex_none().text_color(t.accent))
              .child(
                v_flex().flex_1().min_w(0).gap(1)
                  .child(div().text_size(12).truncate().child(c.subject))
                  .child(div().text_size(10.5).text_color(t.dim).truncate().child(`${c.repoName} · ${c.hash}${c.when ? ` · ${c.when}` : ""}`)),
              ),
          )),
        )
        // PRs needing attention
        .when(a.github.failingPrs.length > 0 || a.github.reviews.length > 0, (el) => el
          .child(sectionHead("PULL REQUESTS", `${a.github.failingPrs.length + a.github.reviews.length} waiting`))
          .children([
            ...a.github.failingPrs.slice(0, 4).map((p) =>
              h_flex().id(`ps-ci-${p.number}`).w_full().px(14).py(6).gap(8).items_center().cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click(() => onOpenPr(p))
                .child(div().px(5).py(1).rounded(4).bg(t.raised).text_size(10).font_semibold().text_color(t.blocked).child("CI"))
                .child(div().flex_1().min_w(0).truncate().text_size(12).child(`#${p.number} ${p.title}`)),
            ),
            ...a.github.reviews.slice(0, 4).map((r) =>
              h_flex().id(`ps-rv-${r.number}`).w_full().px(14).py(6).gap(8).items_center().cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click(() => onOpenPr({ ...r, repoName: r.repo, repo: r.repoPath }))
                .child(div().px(5).py(1).rounded(4).bg(t.raised).text_size(10).font_semibold().text_color(t.accent).child("REV"))
                .child(div().flex_1().min_w(0).truncate().text_size(12).child(`#${r.number} ${r.title}`)),
            ),
          ]),
        )
        // Linear in progress
        .when(a.linear.inProgress.length > 0, (el) => el
          .child(sectionHead("LINEAR IN PROGRESS", `${a.linear.inProgress.length}`))
          .children(a.linear.inProgress.slice(0, 5).map((iss) =>
            h_flex().id(`ps-lin-${iss.identifier}`).w_full().px(14).py(6).gap(8).items_center().cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click(() => onOpenLinear(iss))
              .child(div().flex_none().text_size(11).text_color(t.dim).child(iss.identifier))
              .child(div().flex_1().min_w(0).truncate().text_size(12).child(iss.title)),
          )),
        )
        // Quota pace
        .when(a.quota.providers.length > 0, (el) => el
          .child(sectionHead("QUOTA PACE", a.quota.tightest ? `${a.quota.tightest.used}% max` : ""))
          .child(
            v_flex().px(14).pt(4).gap(8)
              .children(a.quota.providers.map((pr) =>
                v_flex().id(`ps-q-${pr.key}`).gap(4)
                  .children(pr.windows.map((w, wi) =>
                    v_flex().id(`ps-qw-${pr.key}-${wi}`).gap(3)
                      .child(
                        h_flex().w_full().justify_between().text_size(11)
                          .child(div().text_color(t.muted).child(`${pr.short} ${w.label}`))
                          .child(div().text_color(w.level === "hot" ? t.blocked : w.level === "warn" ? t.working : t.dim)
                            .child(`${w.used}%${w.resetsIn ? ` · ${w.resetsIn}` : ""}`)),
                      )
                      .child(bar(t, w.used, w.level === "hot" ? t.blocked : w.level === "warn" ? t.working : t.accent, 4)),
                  )),
              )),
          ),
        ),
    );
}

// Full-tab dashboard renderer (modeled on Machine & Agent Insights + GitHub Insights).
export function renderPulseDashboard({
  analysis: a,
  t,
  scroll,
  onTimeframe,
  onRefresh,
  onBriefing,
  onBriefingMenu,
  reviewAgent,
  onFocusAgent,
  onSelectSpace,
  onOpenPr,
  onOpenLinear,
  onOpenCommit,
  onFocusCoordinator,
  onAckCoordinator,
  onAckAllCoordinators,
  onDismissCoordinator,
  onAnswerCoordinator,
  onCopyHint,
}) {
  const tone = moodColor(t, a.mood);
  const activeAgents = [...a.agents.blocked, ...a.agents.done, ...a.agents.working, ...a.agents.idle];

  const coordsBody = v_flex().w_full().gap(10)
    .when(a.coordinators.list.length === 0, (el) => el.child(renderCoordinatorEmptyHint(t, "pd", onCopyHint)))
    .when(a.coordinators.list.length > 0, (el) => el.child(
      v_flex().w_full().gap(8).children(a.coordinators.list.map((c) =>
        renderCoordinatorCard(t, c, {
          idPrefix: "pd",
          onFocusCoordinator,
          onAckCoordinator,
          onDismissCoordinator,
          onAnswerCoordinator,
        }),
      )),
    ))
    .when(a.coordinators.feed.length > 1, (el) => el.child(
      v_flex().w_full().pt(4).gap(4)
        .child(div().text_size(11).font_semibold().text_color(t.dim).child("RECENT TIMELINE"))
        .children(a.coordinators.feed.slice(0, 12).map((ev, idx) =>
          h_flex().id(`pd-ev-${idx}`).w_full().px(8).py(5).gap(10).items_center().rounded(6).bg(t.background)
            .child(div().size(7).rounded(4).flex_none().bg(moodColor(t, ev.status)))
            .child(div().w(66).flex_none().text_size(10).font_semibold().text_color(moodColor(t, ev.status)).child(String(ev.status || "flowing").toUpperCase()))
            .child(div().w(140).flex_none().truncate().text_size(11.5).font_medium().text_color(t.foreground).child(ev.domain))
            .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(ev.summary))
            .child(div().flex_none().text_size(10.5).text_color(t.dim).child(ev.age || "")),
        )),
    ));

  const spacesBody = a.spaces.length
    ? v_flex().w_full().gap(6).children(a.spaces.map((sp) =>
        h_flex().id(`pd-sp-${sp.id}`).w_full().px(10).py(8).gap(12).items_center().rounded(7)
          .bg(t.background).border_1().border_color(sp.active ? t.accent : t.border)
          .cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click(() => onSelectSpace(sp.id))
          .child(statusDot(t, sp.status, 8))
          .child(
            v_flex().w(180).flex_none().gap(1)
              .child(div().text_size(12.5).font_semibold().truncate().child(sp.name))
              .child(div().text_size(11).text_color(t.dim).truncate().child(sp.branch || sp.folder || "")),
          )
          .child(
            h_flex().flex_1().min_w(0).gap(14).items_center().flex_wrap()
              .child(div().text_size(11.5).text_color(sp.blocked ? t.blocked : sp.working ? t.working : t.muted)
                .child(`${sp.working} working · ${sp.blocked} blocked · ${sp.done} done`))
              .child(div().text_size(11.5).text_color(sp.commits ? t.done : t.dim)
                .child(`${sp.commits} commit${sp.commits === 1 ? "" : "s"} (+${sp.additions}/-${sp.deletions})`))
              .child(div().text_size(11.5).text_color(sp.dirty ? t.working : t.dim)
                .child(sp.dirty ? `${sp.dirty} uncommitted` : "clean"))
              .when(sp.linkedIssues.length > 0, (el) => el.child(
                div().px(6).py(1).rounded(5).bg(t.raised).text_size(11).text_color(t.accent)
                  .child(sp.linkedIssues.map((i) => i.identifier).join(", ")),
              )),
          ),
      ))
    : div().text_size(12).text_color(t.dim).child("No active spaces.");

  const agentsBody = activeAgents.length
    ? v_flex().w_full().gap(6).children(activeAgents.slice(0, 14).map((ag) =>
        h_flex().id(`pd-ag-${ag.address}`).w_full().px(10).py(7).gap(10).items_center().rounded(7)
          .bg(t.background).border_1().border_color(ag.status === "blocked" ? withAlpha(t.blocked, "66") : t.border)
          .cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click(() => onFocusAgent(ag.address))
          .child(statusDot(t, ag.status, 8))
          .child(div().w(62).flex_none().text_size(10.5).font_semibold().text_color(ag.status === "blocked" ? t.blocked : ag.status === "working" ? t.working : ag.status === "done" ? t.done : t.dim).child(ag.status.toUpperCase()))
          .child(div().w(180).flex_none().truncate().text_size(12.5).font_medium().child(`${ag.space_name} · ${ag.tab_name}`))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(ag.snippet || ag.title || ag.program?.name || ""))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(ag.age || "")),
      ))
    : div().text_size(12).text_color(t.dim).child("No running agents.");

  const commitsBody = v_flex().w_full().gap(12)
    .child(renderCommitChart(t, a.git.buckets, 64))
    .when(a.git.recentCommits.length > 0, (el) => el.child(
      v_flex().w_full().gap(4).children(a.git.recentCommits.slice(0, 10).map((c, idx) =>
        h_flex().id(`pd-cm-${idx}`).w_full().px(8).py(5).gap(10).items_center().rounded(6)
          .cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click(() => onOpenCommit(c))
          .child(svg(ICON.commit).size(13).flex_none().text_color(t.accent))
          .child(div().w(58).flex_none().text_size(11.5).font_medium().text_color(t.accent).child(c.hash))
          .child(div().w(110).flex_none().truncate().text_size(11.5).text_color(t.muted).child(c.repoName))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(c.subject))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(c.when || "")),
      )),
    ))
    .when(a.git.recentCommits.length === 0, (el) => el.child(
      div().text_size(12).text_color(t.dim).child(`No commits found in ${a.windowLabel.toLowerCase()}.`),
    ));

  const prsAndLinearBody = h_flex().w_full().gap(12).flex_wrap().items_start()
    .child(
      v_flex().flex_1().min_w(280).gap(6)
        .child(div().text_size(11.5).font_semibold().text_color(t.muted).child(`GitHub (${a.github.totalOpen} open · ${a.github.reviews.length} reviews)`))
        .when(a.github.failingPrs.length === 0 && a.github.reviews.length === 0 && a.github.readyPrs.length === 0, (el) =>
          el.child(div().text_size(12).text_color(t.dim).child("No open PRs or pending reviews.")),
        )
        .children([
          ...a.github.failingPrs.slice(0, 4).map((p) =>
            h_flex().id(`pd-pr-f-${p.number}`).w_full().px(8).py(6).gap(8).items_center().rounded(6)
              .bg(t.background).border_1().border_color(withAlpha(t.blocked, "66"))
              .cursor_pointer().hover((s) => s.bg(t.hover)).on_click(() => onOpenPr(p))
              .child(div().px(5).py(1).rounded(4).bg(t.raised).text_size(10).font_semibold().text_color(t.blocked).child("CI FAIL"))
              .child(div().flex_1().min_w(0).truncate().text_size(12).child(`#${p.number} ${p.title}`)),
          ),
          ...a.github.reviews.slice(0, 4).map((r) =>
            h_flex().id(`pd-pr-r-${r.number}`).w_full().px(8).py(6).gap(8).items_center().rounded(6)
              .bg(t.background).border_1().border_color(t.border)
              .cursor_pointer().hover((s) => s.bg(t.hover)).on_click(() => onOpenPr({ ...r, repoName: r.repo, repo: r.repoPath }))
              .child(div().px(5).py(1).rounded(4).bg(t.raised).text_size(10).font_semibold().text_color(t.accent).child("REVIEW"))
              .child(div().flex_1().min_w(0).truncate().text_size(12).child(`#${r.number} ${r.title}`)),
          ),
          ...a.github.readyPrs.slice(0, 4).map((p) =>
            h_flex().id(`pd-pr-o-${p.number}`).w_full().px(8).py(6).gap(8).items_center().rounded(6)
              .bg(t.background).border_1().border_color(t.border)
              .cursor_pointer().hover((s) => s.bg(t.hover)).on_click(() => onOpenPr(p))
              .child(div().px(5).py(1).rounded(4).bg(t.raised).text_size(10).font_semibold().text_color(t.done).child("OPEN"))
              .child(div().flex_1().min_w(0).truncate().text_size(12).child(`#${p.number} ${p.title}`)),
          ),
        ]),
    )
    .child(
      v_flex().flex_1().min_w(280).gap(6)
        .child(div().text_size(11.5).font_semibold().text_color(t.muted).child(`Linear (${a.linear.inProgress.length} in progress · ${a.linear.total} open)`))
        .when(a.linear.inProgress.length === 0, (el) =>
          el.child(div().text_size(12).text_color(t.dim).child(a.linear.notConnected ? "Linear not connected." : "No Linear issues in progress.")),
        )
        .children(a.linear.inProgress.slice(0, 8).map((iss) =>
          h_flex().id(`pd-lin-${iss.identifier}`).w_full().px(8).py(6).gap(8).items_center().rounded(6)
            .bg(t.background).border_1().border_color(t.border)
            .cursor_pointer().hover((s) => s.bg(t.hover)).on_click(() => onOpenLinear(iss))
            .child(div().flex_none().text_size(11).font_medium().text_color(t.accent).child(iss.identifier))
            .child(div().flex_1().min_w(0).truncate().text_size(12).child(iss.title))
            .child(div().flex_none().text_size(10.5).text_color(t.dim).child(iss.state || "")),
        )),
    );

  const quotaBody = a.quota.providers.length
    ? h_flex().w_full().gap(12).flex_wrap().children(a.quota.providers.map((pr) =>
        v_flex().id(`pd-q-${pr.key}`).flex_1().min_w(200).p(10).gap(8).rounded(8)
          .bg(t.background).border_1().border_color(t.border)
          .child(div().text_size(12.5).font_semibold().child(pr.name))
          .children(pr.windows.map((w, wi) =>
            v_flex().id(`pd-qw-${pr.key}-${wi}`).gap(4)
              .child(h_flex().w_full().justify_between().text_size(11.5)
                .child(div().text_color(t.muted).child(w.label))
                .child(div().text_color(w.level === "hot" ? t.blocked : w.level === "warn" ? t.working : t.foreground)
                  .child(`${w.used}% used${w.resetsIn ? ` · resets ${w.resetsIn}` : ""}`)))
              .child(bar(t, w.used, w.level === "hot" ? t.blocked : w.level === "warn" ? t.working : t.accent, 6)),
          )),
      ))
    : div().text_size(12).text_color(t.dim).child("No API quota telemetry yet.");

  return v_flex().id("pulse-dashboard").size_full().min_h(0).bg(t.background).text_color(t.foreground)
    // Sticky header
    .child(
      h_flex().w_full().flex_none().px(22).py(14).gap(12).items_center().justify_between()
        .bg(t.chrome).border_b(1).border_color(t.border)
        .child(
          h_flex().gap(10).items_center()
            .child(svg(ICON.pulse).size(16).flex_none().text_color(tone))
            .child(div().text_size(15).font_semibold().text_color(t.foreground).child("How it's going"))
            .child(div().px(8).py(2).rounded(10).bg(t.raised).text_size(11).text_color(t.muted).child(a.windowLabel)),
        )
        .child(
          h_flex().gap(8).items_center()
            .child(renderTimeframeToggle(t, "pd", a.timeframe, onTimeframe))
            .child(renderBriefingButton(t, { idPrefix: "pd", onBriefing, onBriefingMenu, reviewAgent }))
            .child(
              div().id("pd-refresh").px(10).h(24).flex().items_center().rounded(6)
                .bg(t.raised).border_1().border_color(t.border)
                .text_size(11.5).text_color(t.muted).cursor_pointer()
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => onRefresh(cx))
                .child(a.git.loading ? "Refreshing…" : "Refresh"),
            ),
        ),
    )
    // Scrollable body
    .child(
      v_flex().id("pulse-dashboard-scroll").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(scroll).p(20).gap(16)
        // Narrative banner
        .child(
          h_flex().id("pd-diagnosis").w_full().p(14).gap(12).items_center().rounded(10)
            .bg(withAlpha(tone, "18")).border_1().border_color(withAlpha(tone, "55"))
            .child(div().size(9).rounded(5).flex_none().bg(tone))
            .child(
              v_flex().flex_1().min_w(0).gap(2)
                .child(div().text_size(13.5).font_semibold().text_color(t.foreground).child(a.headline))
                .child(div().text_size(12).text_color(t.muted).whitespace_normal().child(a.recommendation)),
            ),
        )
        // KPI row
        .child(
          h_flex().w_full().gap(12).flex_wrap()
            .child(kpiCard(
              t, "pd-kpi-agents", "Active Agents",
              `${a.agents.working.length} working`,
              `${a.agents.blocked.length} blocked · ${a.agents.done.length} done · ${a.agents.total} total`,
              a.agents.blocked.length ? t.blocked : a.agents.working.length ? t.working : t.foreground,
            ))
            .child(kpiCard(
              t, "pd-kpi-commits", `Commits (${a.windowLabel})`,
              a.git.totalCommits,
              `+${a.git.totalAdd} / -${a.git.totalDel} across ${a.git.repos.length} repo${a.git.repos.length === 1 ? "" : "s"}`,
              a.git.totalCommits > 0 ? t.done : t.foreground,
            ))
            .child(kpiCard(
              t, "pd-kpi-dirty", "Uncommitted Changes",
              a.git.totalDirtyFiles,
              a.git.dirtyRepos.length ? `in ${a.git.dirtyRepos.length} repo${a.git.dirtyRepos.length === 1 ? "" : "s"}` : "All working trees clean",
              a.git.totalDirtyFiles > 0 ? t.working : t.done,
            ))
            .child(kpiCard(
              t, "pd-kpi-prs", "Pull Requests",
              `${a.github.totalOpen} open`,
              `${a.github.failingPrs.length} failing CI · ${a.github.reviews.length} review reqs`,
              a.github.failingPrs.length ? t.blocked : t.foreground,
            ))
            .child(kpiCard(
              t, "pd-kpi-quota", "Quota Pace",
              a.quota.tightest ? `${a.quota.tightest.used}%` : "—",
              a.quota.tightest ? `${a.quota.tightest.provider} ${a.quota.tightest.label}${a.quota.tightest.resetsIn ? ` · ${a.quota.tightest.resetsIn}` : ""}` : "No usage data",
              a.quota.tightest?.used >= 90 ? t.blocked : a.quota.tightest?.used >= 75 ? t.working : t.foreground,
            )),
        )
        .child(panelBox(
          t,
          "pd-coordinators",
          "Coordinator Updates",
          a.coordinators.unread.length ? `${a.coordinators.unread.length} unread · pushed via herdr-pulse` : "Live status reports pushed via herdr-pulse",
          coordsBody,
        ))
        .child(panelBox(t, "pd-spaces", "Spaces & Worktrees", "Click any space to jump there", spacesBody))
        .child(panelBox(t, "pd-agents", "Agent Fleet", `${a.agents.total} total across spaces`, agentsBody))
        .child(panelBox(t, "pd-commits", `Commit Activity (${a.windowLabel})`, `${a.git.totalCommits} commits · click any commit to inspect diff`, commitsBody))
        .child(panelBox(t, "pd-work", "Pull Requests & Linear", "Click to open in a Herdr tab", prsAndLinearBody))
        .when(a.quota.providers.length > 0, (el) => el.child(
          panelBox(t, "pd-quota", "API Quota Pace", a.quota.summary, quotaBody),
        )),
    );
}
