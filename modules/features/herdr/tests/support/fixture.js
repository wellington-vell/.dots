// A made-up workspace, sized like a busy real one. No Node imports: the benchmark
// (tools/herdr-bench.py) runs this file inside Herdr's own JavaScript engine too.

export const NOW = 1_800_000_000_000;
let made = 0;

const program = (key, name) => ({ key, name, icon: `icons/${key}.svg`, tint: false, tile: null, color: null, shell: key === "shell", agent: key !== "shell" });
const CLAUDE = program("claude", "Claude Code");
const SHELL = program("shell", "bash");

export const theme = {
  background: "#101216", surface: "#15181d", canvas: "#0c0e11", chrome: "#13161a", popover: "#181b21", raised: "#1c2027",
  hover: "#20252d", selected: "#262c35", border: "#2a303a", input: "#38404c", foreground: "#e6e9ee", muted: "#a1a9b5",
  dim: "#6d7683", accent: "#5b8def", accent_foreground: "#ffffff", solid: "#e6e9ee", solid_foreground: "#101216",
  selection: "#2d4470", working: "#e3b341", blocked: "#e5534b", done: "#57ab5a", idle: "#6d7683", unknown: "#6d7683",
  ...Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`ansi${i}`, `#${(i * 1118481 + 0x202020).toString(16).padStart(6, "0").slice(-6)}`])),
};

function pullRequest(i, repo, repoName, space) {
  return {
    kind: "pr", number: 100 + i, title: `Make the import screen handle case ${i} without losing rows`, url: `https://github.com/${repoName}/pull/${100 + i}`,
    branch: `feat/import-case-${i}`, base: "main", author: "someone", draft: i % 7 === 0, state: "OPEN", review: i % 5 ? "" : "CHANGES_REQUESTED",
    ci: i === 3 ? "fail" : "pass", failed: i === 3 ? [{ name: "unit", url: "https://example.test/run/1" }] : [], checks: { pass: 11, fail: i === 3 ? 1 : 0, pending: 0, total: 12 },
    labels: [{ name: "area: import", color: "5b8def" }, { name: "bug", color: "e5534b" }], assignees: ["someone"], milestone: null, comments: 3,
    additions: 120 + i, deletions: 12, changedFiles: 6, createdAt: NOW - 86_400_000, updatedAt: NOW - 3_600_000, repo, repoName, space, spaceName: "app",
    body: "Steps, context and a checklist. ".repeat(8),
  };
}

// `agents`: how many of the workspace's terminals run an agent, one tab each.
export function workspace({ spaceCount = 3, agentCount = 8, finished = 44, prCount = 31, issueCount = 12, status = null } = {}) {
  const statuses = ["working", "done", "idle", "blocked"];
  const spaces = Array.from({ length: spaceCount }, (_, i) => ({
    id: `sp${i}`, index: i + 1, name: ["app", "dots", "game", "site", "lab"][i] ?? `space ${i}`, named: true, folder: `/home/me/src/r${i}`,
    machine: null, branch: "main", active: i === 0, status: "working", tabs: [],
  }));
  const panes = [], agents = [], terminals = [];
  for (let i = 0; i < agentCount; i++) {
    const space = spaces[i % 4 === 3 && spaceCount > 1 ? 1 : 0], st = status ?? statuses[i % 4], address = `t${i + 1}`, tab = `tb${i}`;
    space.tabs.push({
      id: tab, index: space.tabs.length + 1, name: `task ${i}`, named: true, active: space.tabs.length === 0, status: st, panes: 1, zoomed: false,
      settled: false, settled_at: null, changed_at: NOW - 60_000 * i, working_since: null,
    });
    const focused = i === 0;
    panes.push({
      pane: `p${i}`, terminal: address, tab, title: `✳ Working on task ${i}`, name: null, cwd: space.folder, branch: `feat/import-case-${i}`, status: st,
      app: "claude-code", program: CLAUDE, focused, zoomed: false, movable: false, scroll: { total: 900, offset: 860, len: 40, from_bottom: 0 }, program_background: null,
    });
    agents.push({
      address, pane: `p${i}`, space: space.id, space_name: space.name, tab, tab_index: space.tabs.length, tab_name: `task ${i}`, status: st, since: NOW - 60_000 * i,
      app: "claude-code", program: CLAUDE, title: `✳ Working on task ${i}`, pane_name: null, seq: i, pinned: false, focused,
    });
    terminals.push({
      address, argv: ["claude"], cwd: space.folder, name: null, template: null, state: "live", status: st, parent: i % 4 === 2 ? `t${i}` : null, labels: {},
      report: { app: "claude-code", status: st }, program: CLAUDE, selection: null, title: `✳ Working on task ${i}`,
    });
  }
  panes.push({
    pane: "pshell", terminal: "tsh", tab: spaces[0].tabs[0]?.id ?? "tb0", title: "bash", name: null, cwd: spaces[0].folder, branch: "main", status: null, app: null,
    program: SHELL, focused: false, zoomed: false, movable: true, scroll: null, program_background: null,
  });
  for (let i = 0; i < finished; i++) terminals.push({
    address: `f${i}`, argv: ["bash", "-c", "true"], cwd: "/home/me", name: null, template: null, state: "finished", status: "idle", parent: `t${(i % agentCount) + 1}`,
    labels: {}, report: null, program: SHELL, selection: null, title: "",
  });

  const repo = spaces[0].folder, repoName = "acme/app";
  const prs = Array.from({ length: prCount }, (_, i) => pullRequest(i, repo, repoName, "sp0"));
  const issues = prs.slice(0, 14).map((p) => ({ ...p, kind: "issue", url: p.url.replace("pull", "issues") }));
  const shared = {
    "hub.github": {
      repos: { [repo]: {
        repo, name: repoName, prs, issues, prTotal: prCount, issueTotal: issues.length, prPageInfo: { hasNextPage: false, endCursor: null },
        issuePageInfo: { hasNextPage: false, endCursor: null }, pageSize: 30, cacheBacked: true, totalIndexed: 900, commentsIndexed: 4000,
        backfillDone: true, backfilling: false, cacheMeta: { viewer: "me", labels: [], users: [], milestones: [], branches: [] }, syncedAt: NOW, error: null,
      } },
      spaceRepos: { sp0: repo }, prs, reviews: [{ number: 7, title: "Review me", url: "https://github.com/acme/app/pull/7", repo: repoName, repoPath: repo, author: "someone" }],
      at: NOW, running: false, error: null,
    },
    "hub.linear": {
      teams: ["Core", "Ideas"], at: NOW, running: false, notConnected: false, error: null,
      issues: Array.from({ length: issueCount }, (_, i) => ({
        identifier: `COR-${i + 1}`, title: `Ticket ${i} about the import screen`, team: "Core", state: i % 2 ? "Todo" : "In Progress", stateType: i % 2 ? "unstarted" : "started",
        priority: i % 5, assignee: "Someone", url: `https://linear.app/acme/issue/COR-${i + 1}`, branchName: i === 4 ? "feat/import-case-4" : `someone/cor-${i + 1}-ticket`,
        description: "Why this matters. ".repeat(33), cycle: "", project: "",
      })),
    },
    "hub.github.rev": `r${++made}`, // each workspace is a new version, as each publish() is
    "hub.linear.rev": `r${made}`,
    "hub.usage": { claude: { windows: [{ label: "5h", used: 40, resetsAt: NOW + 3_600_000 }, { label: "Week", used: 61, resetsAt: NOW + 3 * 86_400_000 }], at: NOW, error: null } },
    "hub.settings": {
      github: { enabled: true, everyMin: 3, reviews: "direct" }, linear: { enabled: true, everyMin: 15 }, usage: { claude: true, grok: true, antigravity: true },
      demo: false, file: "/home/me/.config/herdr-app/hub.json", fileError: null,
    },
    "hub.space.pinned": [{ key: '[null,"/home/me/src/zoo"]', name: "zoo", folder: "/home/me/src/zoo", machine: null, color: "ansi4" }],
    "hub.space.appearances": { '[null,"/home/me/src/r1"]': { mode: "builtin", icon: "nix", tint: false } },
    "hub.space.autoIcons": {},
    "space.colors": Object.fromEntries(spaces.map((s, i) => [s.id, `ansi${i + 1}`])),
    "chat-bar.api": { version: 1 },
    "chat-bar.closed": Object.fromEntries(agents.filter((a) => a.status === "blocked" || a.status === "done").map((a) => [a.address, a.status])),
  };
  const focus = { space: "sp0", tab: spaces[0].tabs[0]?.id ?? null, pane: "p0", terminal: "t1", shown: null, agent: "t1", cwd: spaces[0].folder, selection: null };
  return { spaces, panes, agents, terminals, shared, focused: focus, machines: [{ name: null, layout: "ready" }], theme };
}
