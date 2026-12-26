// Every mod starts and draws, on a busy workspace and on an almost empty one.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { mount, hubLayout } from "./support/mount.js";
import { peek } from "../lib/peek.js";
import { findNode } from "../lib/layout-feed.js";
import { mediaKey } from "../lib/rich/media.js";
import { fromCache } from "../config/mods/github-view/normalize.js";
import { scanProjectIcons } from "../config/mods/space-list/icons.js";
import { workspace } from "./support/fixture.js";
import { texts, byId, click, walk, called } from "./support/fake-gpui.js";
import { calls, log, resetCalls, state } from "./support/fake-herdr.js";

const mods = readdirSync(new URL("../config/mods/", import.meta.url))
  .filter((name) => existsSync(new URL(`../config/mods/${name}/main.js`, import.meta.url)));

const WORKSPACES = {
  "a busy workspace": () => ({}),
  "one idle agent and no data yet": () => ({ ...workspace({ spaceCount: 1, agentCount: 1, finished: 0 }), shared: {} }),
  "no agents": () => ({ ...workspace(), agents: [], terminals: [] }),
};
for (const mod of mods) for (const [what, make] of Object.entries(WORKSPACES)) {
  test(`${mod} draws: ${what}`, async () => {
    const { render, advance } = await mount(mod, { over: make() });
    render();
    await advance(2000);
    assert.ok(render());
  });
}

// How often one redraw may read each thing. Every read copies the whole value, and most of
// these mods redraw for the same changes.
const ONCE = new Set(["keys", "panes", "terminals", "spaces", "shared:hub.github", "shared:hub.github.pinned", "shared:hub.linear", "shared:space.colors",
  "shared:hub.space.pinned", "shared:hub.space.appearances", "shared:hub.space.autoIcons", "shared:hub.inbox.dismissed"]);
const LARGE = ["shared:hub.github", "shared:hub.linear"];
const ALWAYS_SHOWN = ["space-list", "tab-bar", "status-bar", "panel-rail", "sidebar-chrome", "usage-meter", "pane-header", "chat-bar", "inbox-panel"];
for (const mod of [...ALWAYS_SHOWN, "linear-panel", "github-panel"]) {
  test(`${mod} reads each thing once per redraw, and large data only when it is new`, async () => {
    const { render } = await mount(mod, { over: workspace({ agentCount: 16, spaceCount: 4 }) });
    render();
    resetCalls();
    render();
    for (const [what, times] of Object.entries(calls)) if (ONCE.has(what)) assert.ok(times <= 1, `${what} was read ${times} times`);
    for (const what of LARGE) assert.equal(calls[what] ?? 0, 0, `${what} was copied again though nothing changed`);
  });
}

test("a mod shows GitHub data as soon as a new version is published", async () => {
  const { publish } = await import("../lib/published.js");
  const { render } = await mount("inbox-panel");
  assert.ok(texts(render()).some((s) => s.includes("Review me")));
  publish("hub.github", { ...state.shared["hub.github"], reviews: [{ number: 8, title: "Another one", url: "u", repo: "acme/app" }] });
  const now = texts(render());
  assert.ok(now.some((s) => s.includes("Another one")));
  assert.ok(!now.some((s) => s.includes("Review me")));
});

test("space-list: clicking a space in the rail selects it", async () => {
  const over = workspace();
  over.shared["hub.sidebar.hiding"] = { narrow: true };
  const { render, cx } = await mount("space-list", { over });
  click(render(), "rail-space-sp1", cx);
  assert.deepEqual(log.run.at(-1), ["space.select", { id: "sp1" }]);
});

test("space-list: shows an agent's running background shell record and focuses its parent on click", async () => {
  const over = workspace({ spaceCount: 1, agentCount: 1, finished: 0 });
  over.agents[0].status = "idle";
  over.terminals[0].status = "idle";
  over.terminals[0].records = { bg1: { state: "working", title: "Run full round", app: "claude-code" } };
  const { render, cx } = await mount("space-list", { over });
  const tree = render();
  const row = byId(tree, "sub-t1:rec:bg1");
  assert.ok(row, "expected background shell row under t1");
  assert.ok(texts({ $: row }).includes("Run full round"));
  click(tree, "sub-t1:rec:bg1", cx);
  assert.deepEqual(log.run.at(-1), ["pane.focus", { terminal: "t1" }]);
  // Folding the agent hides the shell row and shows its count.
  click(tree, "agent-fold-btn-t1", cx);
  assert.equal(byId(render(), "sub-t1:rec:bg1"), undefined);
  // In the collapsed rail, the single agent + running shell renders as a stack with the shell in its hover card.
  state.shared["hub.sidebar.hiding"] = { narrow: true };
  const rail = render();
  const hc = [...walk(rail)].find((n) => n.tag === "hover_card" && n.args[0] === "rail-stack-hc-sp0");
  assert.ok(hc, "expected rail stack hover card for sp0");
  const trigger = called(hc, "trigger")[0]?.[0];
  const content = called(hc, "content")[0]?.[0];
  assert.ok(byId(trigger, "rail-stack-sp0"));
  assert.ok(byId(content, "rail-hc-sub-t1:rec:bg1"));
  click(content, "rail-hc-sub-t1:rec:bg1", cx);
  assert.deepEqual(log.run.at(-1), ["pane.focus", { terminal: "t1" }]);
});

test("space-list: the header folds every agent's list, and opens them again", async () => {
  const over = workspace({ spaceCount: 1, agentCount: 2, finished: 0 });
  for (const k of over.terminals.slice(0, 2)) k.records = { bg: { state: "working", title: "Run full round", app: "claude-code" } };
  const { render, cx } = await mount("space-list", { over });
  const shown = () => over.agents.map((a) => Boolean(byId(render(), `sub-${a.address}:rec:bg`)));
  assert.deepEqual(shown(), [true, true]);
  // One is folded already: the rest follow, instead of that one opening.
  click(render(), `agent-fold-btn-${over.agents[0].address}`, cx);
  assert.deepEqual(shown(), [false, true]);
  click(render(), "agents-fold-all", cx);
  assert.deepEqual(shown(), [false, false]);
  click(render(), "agents-fold-all", cx);
  assert.deepEqual(shown(), [true, true]);
});

test("space-list: a pin made between redraws is drawn next time", async () => {
  const { render } = await mount("space-list");
  assert.ok(!texts(render()).includes("attic"));
  state.shared["hub.space.pinned"] = [...state.shared["hub.space.pinned"], { key: '[null,"/home/me/attic"]', name: "attic", folder: "/home/me/attic", machine: null, color: "ansi3" }];
  assert.ok(texts(render()).includes("attic"));
});

test("space-list: a quiet workspace is looked at once a second, a redrawn one right away", async () => {
  const { render, advance } = await mount("space-list");
  await advance(3000);
  resetCalls();
  await advance(4000);
  assert.ok(calls.spaces >= 3 && calls.spaces <= 5, `looked ${calls.spaces} times in 4 s`);
  render();
  resetCalls();
  await advance(250);
  assert.equal(calls.spaces, 1);
});

test("panel-rail: the inbox count leaves out what was dismissed", async () => {
  const over = workspace({ status: "done", agentCount: 4, prCount: 0 });
  over.shared["hub.github"].reviews = [];
  const { render } = await mount("panel-rail", { over });
  const badge = () => [...JSON.stringify([...tips(render())]).matchAll(/Inbox[^"]*?(\d+) waiting/g)].map((m) => Number(m[1]))[0] ?? 0;
  assert.equal(badge(), 4);
  state.shared["hub.inbox.dismissed"] = Object.fromEntries(over.agents.slice(0, 3).map((a) => [a.address, a.since]));
  assert.equal(badge(), 1);
});
function* tips(el) {
  const node = el?.$;
  if (!node) return;
  for (const [name, args] of node.calls) if (name === "tooltip" && typeof args[0] === "string") yield args[0];
  for (const c of node.children) yield* tips(c);
}

test("panel-rail: draws the buttons of rail.json with their badges, and runs their commands", async () => {
  const over = workspace();
  const app = "/home/me/.config/herdr-app";
  over.files = {
    [`${app}/rail.json`]: JSON.stringify([
      { id: "jobs", label: "Jobs", icon: "mods/jobs/jobs.svg", command: "mod.open", args: { name: "jobs" }, badge: "~/jobs.json" },
      { id: "broken" },
    ]),
    "/home/me/jobs.json": JSON.stringify({ count: 3, tip: "3 waiting" }),
  };
  const { render, cx, advance } = await mount("panel-rail", { over });
  const badge = () => texts({ $: byId(render(), "rail-extra-jobs") });
  assert.deepEqual(badge(), ["3"]);
  assert.equal(byId(render(), "rail-extra-broken"), undefined);
  click(render(), "rail-extra-jobs", cx);
  assert.deepEqual(log.run.at(-1), ["mod.open", { name: "jobs" }]);
  state.files["/home/me/jobs.json"] = "{half";
  await advance(5000);
  assert.deepEqual(badge(), []);
});

test("panel-rail: shows open counts for github and linear", async () => {
  const over = workspace({ prCount: 5, issueCount: 12 });
  const { render } = await mount("panel-rail", { over });
  const drawn = render();
  const ghBtn = byId(drawn, "rail-github");
  const linBtn = byId(drawn, "rail-linear");
  assert.deepEqual(texts({ $: ghBtn }), ["10"]); // 5 PRs + 5 issues (fixture slices issues from prs)
  assert.deepEqual(texts({ $: linBtn }), ["12"]);
});

test("space-list: scroll container keeps stable id and does not yank scroll on initial size or redraws", async () => {
  const { render, view, cx } = await mount("space-list");
  const tree = render();
  const scrollNode = byId(tree, "space-list-scroll");
  assert.ok(scrollNode, "expected stable id space-list-scroll");
  const onSize = scrollNode.calls.find(([n]) => n === "on_size_change")?.[1]?.[0];
  assert.ok(onSize, "expected on_size_change handler");

  // Initial size report records height without snapping scroll again.
  view.scroll.at = -1;
  onSize({ width: 268, height: 320 }, cx);
  assert.equal(view.scroll.at, -1);

  // Same height (or <=4px jitter) does not yank scroll.
  onSize({ width: 268, height: 322 }, cx);
  assert.equal(view.scroll.at, -1);

  // Real container resize (>4px) reveals active space.
  onSize({ width: 268, height: 220 }, cx);
  assert.equal(view.scroll.at, view.activeAt);
});

test("tab-bar: every tab of the space has its close and select targets", async () => {
  const { render } = await mount("tab-bar");
  const drawn = render();
  for (const tab of state.spaces[0].tabs) assert.ok(byId(drawn, `tab-${tab.id}`) || texts(drawn).includes(tab.name), tab.name);
});

test("tab-bar: groups an agent's running background shell record beside its tab", async () => {
  const over = workspace({ spaceCount: 1, agentCount: 2, finished: 0 });
  over.terminals[0].records = { bg1: { state: "working", title: "Run full round", app: "claude-code" } };
  const { render, cx } = await mount("tab-bar", { over });
  const drawn = render();
  assert.ok(byId(drawn, "group-tab:tb0"), "expected grouped capsule around tab 1 and its shell");
  assert.ok(byId(drawn, "subtab-t1:rec:bg1"), "expected shell pill beside tab 1");
  click(drawn, "subtab-t1:rec:bg1", cx);
  assert.deepEqual(log.run.at(-1), ["tab.select", { id: "tb0" }]);
});

test("image-strip: a popup terminal's images are in the popup, not under it", async () => {
  const over = { ...workspace({ spaceCount: 1, agentCount: 1 }), focused: { space: "sp0", tab: "tb0", pane: null, terminal: "t9", shown: null } };
  const items = [{ path: "/a/face.png", name: "face.png", relPath: "data/image-strip/thumbs/a.png", width: 10, height: 10 }];
  const strip = async (props) => {
    const m = await mount("image-strip", { over, props });
    m.view.terminals = { t1: { turnKey: "a", updatedAt: 1, items }, t9: { turnKey: "b", updatedAt: 1, items } };
    return m;
  };
  const tab = await strip({ float: "image-strip" });
  assert.equal(byId(tab.render(), "image-strip-root"), undefined, "the tab's strip would be covered");
  state.focused = { ...state.focused, pane: "p0", terminal: "t1" };
  assert.ok(byId(tab.render(), "image-strip-root"), "back on the pane");
  const popup = await strip({ float: "popup-image-strip" });
  assert.equal(byId(popup.render(), "image-strip-root"), undefined, "no popup yet");
  peek("t9");
  assert.ok(byId(popup.render(), "image-strip-root"));
  // A press on the strip takes the keyboard off the popup's terminal: the click must still land.
  state.focused = { ...state.focused, pane: "p0", terminal: "t1" };
  click(popup.render(), "image-strip-card-0", popup.cx);
  assert.equal(log.overlays.at(-1).mod, "image-lightbox");
});

test("image-strip: collapses into a stack that fans out, and closes into a button that reopens it", async () => {
  const over = { ...workspace({ spaceCount: 1, agentCount: 1 }), focused: { space: "sp0", tab: "tb0", pane: "p0", terminal: "t1", shown: null } };
  const m = await mount("image-strip", { over, props: { float: "image-strip" } });
  const items = Array.from({ length: 6 }, (_, i) => ({ path: `/a/${i}.png`, name: `${i}.png`, relPath: `data/image-strip/thumbs/${i}.png`, width: 1920, height: 1080 }));
  m.view.terminals = { t1: { turnKey: "a", updatedAt: 1, items } };
  const width = () => called(byId(m.render(), "image-strip-tiles"), "w")[0][0];

  click(m.render(), "image-strip-collapse", m.cx);
  assert.equal(byId(m.render(), "image-strip-root"), undefined);
  const stacked = width();
  called(byId(m.render(), "image-strip-stack"), "on_hover")[0][0](true, m.cx);
  assert.ok(width() > stacked * 2, "fanned out under the pointer");
  click(m.render(), "image-strip-tile-3", m.cx);
  assert.equal(log.overlays.at(-1).mod, "image-lightbox");

  click(m.render(), "image-strip-dismiss", m.cx);
  assert.equal(byId(m.render(), "image-strip-stack"), undefined);
  m.view.terminals.t1.updatedAt = 2;
  click(m.render(), "image-strip-open", m.cx);
  assert.equal(width(), stacked, "back as the stack it was");
  click(m.render(), "image-strip-expand", m.cx);
  assert.ok(byId(m.render(), "image-strip-root"));
});

test("space-list: shows copyable terminal addresses for agents and sub-agents without replacing titles", async () => {
  const over = workspace({ spaceCount: 1, agentCount: 2, finished: 0 });
  over.terminals[0].parent = null;
  over.terminals[1].parent = null;
  over.terminals.push({
    ...over.terminals[0],
    address: "t9",
    parent: "t1",
    name: "thread-proofs",
    status: "working",
  });
  over.terminals[0].records = { bg1: { state: "working", title: "Run build", app: "claude-code" } };
  const { render, cx, advance } = await mount("space-list", { over });
  const tree = render();

  // Top-level agent keeps its tab title alongside its clickable address badge.
  const agRow = byId(tree, "ag-t1");
  assert.ok(texts({ $: agRow }).includes("task 0"));
  assert.deepEqual(texts({ $: byId(tree, "ag-id-t1") }), ["t1"]);

  // Clicking the badge copies the address without focusing the pane, then reverts after 1.2s.
  log.run.length = 0;
  click(tree, "ag-id-t1", cx);
  assert.equal(cx.clipboard, "t1");
  assert.equal(log.run.length, 0);
  assert.deepEqual(texts({ $: byId(render(), "ag-id-t1") }), ["copied"]);
  await advance(1300);
  assert.deepEqual(texts({ $: byId(render(), "ag-id-t1") }), ["t1"]);

  // Sub-agent shows both its --name label and its address badge; clicking copies without peeking.
  const subRow = byId(tree, "sub-t9");
  assert.ok(texts({ $: subRow }).includes("thread-proofs"));
  assert.deepEqual(texts({ $: byId(tree, "sub-id-t9") }), ["t9"]);
  log.overlays.length = 0;
  click(tree, "sub-id-t9", cx);
  assert.equal(cx.clipboard, "t9");
  assert.equal(log.overlays.length, 0);

  // Background shell records do not get a fake terminal ID badge.
  assert.equal(byId(tree, "sub-id-t1:rec:bg1"), undefined);

  // Collapsed rail hover card also shows copyable IDs for agents and sub-agents.
  await advance(1300);
  state.shared["hub.sidebar.hiding"] = { narrow: true };
  const rail = render();
  const hc = [...walk(rail)].find((n) => n.tag === "hover_card" && n.args[0] === "rail-stack-hc-sp0");
  const content = called(hc, "content")[0]?.[0];
  assert.deepEqual(texts({ $: byId(content, "rail-hc-ag-id-t1") }), ["t1"]);
  assert.deepEqual(texts({ $: byId(content, "rail-hc-sub-id-t9") }), ["t9"]);
  click(content, "rail-hc-sub-id-t9", cx);
  assert.equal(cx.clipboard, "t9");
});

test("space-list: remote agent badges display short ID under machine group and copy full address", async () => {
  const over = workspace({ spaceCount: 1, agentCount: 1, finished: 0 });
  over.spaces[0].machine = "vps";
  over.agents[0].address = "vps/t7";
  over.panes[0].terminal = "vps/t7";
  over.terminals[0].address = "vps/t7";
  over.machines = [{ name: null, layout: "ready" }, { name: "vps", layout: "ready" }];
  const { render, cx, advance } = await mount("space-list", { over });
  let tree = render();
  assert.deepEqual(texts({ $: byId(tree, "ag-id-vps/t7") }), ["t7"]);
  click(tree, "ag-id-vps/t7", cx);
  assert.equal(cx.clipboard, "vps/t7");

  // When pinned (after copied state clears), the badge shows the full machine/id address.
  await advance(1300);
  state.agents = [{ ...state.agents[0], pinned: true }];
  tree = render();
  assert.deepEqual(texts({ $: byId(tree, "ag-id-vps/t7") }), ["vps/t7"]);
});

test("pane-header: shows clickable terminal address for terminal panes and hides it for mod panes", async () => {
  const { render, cx, advance } = await mount("pane-header", { props: { pane: "p0" } });
  const tree = render();
  assert.ok(texts(tree).includes("Claude Code"));
  assert.deepEqual(texts({ $: byId(tree, "ph-id-p0") }), ["t1"]);
  log.run.length = 0;
  click(tree, "ph-id-p0", cx);
  assert.equal(cx.clipboard, "t1");
  assert.equal(log.run.length, 0);
  assert.deepEqual(texts({ $: byId(render(), "ph-id-p0") }), ["copied"]);
  await advance(1300);
  assert.deepEqual(texts({ $: byId(render(), "ph-id-p0") }), ["t1"]);

  // Mod panes have terminal: null and must not show an address pill.
  const modPane = { pane: "pm1", terminal: null, mod: "github-view", tab: "tb0", title: "PR #7", name: null, cwd: null, branch: null, status: null, app: null, program: null, focused: true, zoomed: false, movable: false, program_background: null };
  const m2 = await mount("pane-header", { props: { pane: "pm1" }, over: { panes: [modPane] } });
  assert.equal(byId(m2.render(), "ph-id-pm1"), undefined);
});

test("tab-bar and tab-overflow: surface terminal addresses in tooltips and overflow rows", async () => {
  const over = workspace({ spaceCount: 1, agentCount: 1, finished: 0 });
  over.terminals.push({ ...over.terminals[0], address: "t9", parent: "t1", name: "thread-proofs", status: "working" });
  const tb = await mount("tab-bar", { over });
  const drawn = tb.render();
  const tabTip = called(byId(drawn, "tab-tb0"), "tooltip")[0]?.[0] ?? "";
  const subTip = called(byId(drawn, "subtab-t9"), "tooltip")[0]?.[0] ?? "";
  assert.ok(tabTip.includes("[t1]"), tabTip);
  assert.ok(subTip.includes("[t9]"), subTip);

  const ov = await mount("tab-overflow", {
    over,
    props: { overlay: "o1", tabs: { tb0: { index: 1, name: "task 0", leadAddr: "t1", hidden: true, order: 0 } } },
  });
  const ovTexts = texts(ov.render());
  assert.ok(ovTexts.includes("task 0") && ovTexts.includes("t1"));
});

test("space-list: a sub-agent without a pane opens in a popup that has its own image strip", async () => {
  const over = workspace({ spaceCount: 1, agentCount: 1, finished: 0 });
  over.terminals.push({ ...over.terminals[0], address: "t9", parent: "t1", status: "working" });
  const { render, cx } = await mount("space-list", { over });
  click(render(), "sub-t9", cx);
  const { kind, layout } = log.overlays.at(-1);
  assert.equal(kind, "dialog");
  assert.deepEqual(layout.children[0].content, { mod: "peek", props: { terminal: "t9" } });
  assert.deepEqual(layout.children[1].children[0].content, { terminal: "t9" });
  // Herdr starts only the floating blocks a shown row declares; one without height, so it isn't drawn on the tab too.
  const strip = layout.children[1].floating[0].id;
  const row = findNode(hubLayout, "popup-floating");
  assert.ok(!row.hidden && row.size.px === 0 && row.floating.some((f) => f.id === strip));
});

test("github-view: a long conversation draws what is near the screen, and the rest once scrolled to", async () => {
  const { render, view, cx, advance } = await mount("github-view", { props: { kind: "pr", repoName: "o/r", repo: "/src/r", number: 7 } });
  const table = ["| a | b |", "| --- | --- |", ...Array.from({ length: 200 }, (_, i) => `| row ${i} | \`x${i}\` and **more** |`)].join("\n");
  const comments = Array.from({ length: 300 }, (_, i) => ({ id: i, author: "eve", createdAt: "2027-01-01", body: `note ${i}\n\n- one \`${i}\`\n- two` }));
  const { issue, body, timeline } = fromCache({ item: { number: 7, body: `start\n\n${table}` }, comments }, view.p, false);
  Object.assign(view, { issue, bodyParsed: body, timeline });
  const nodes = (tree) => [...walk(tree)].length;
  const top = render();
  assert.ok(texts(top).includes("start") && texts(top).includes("row 0"));
  assert.ok(!texts(top).includes("row 199") && !texts(top).includes("note 299"));
  assert.ok(nodes(top) < 3000, `drew ${nodes(top)} nodes`);

  // Scrolling to the end is noticed, and draws the last comments.
  await advance(500);
  const before = cx.notified;
  await advance(500);
  assert.equal(cx.notified, before, "nothing to redraw while it stays put");
  // The boxes in place of the rest.
  const left = [...walk(top)].flatMap((n) => (n.calls ? called(n, "h") : [])).map(([h]) => h).filter((h) => h > 1000).reduce((a, b) => a + b);
  view.convScroll.offset = () => ({ x: 0, y: left + 800 });
  await advance(200);
  assert.ok(cx.notified > before);
  const end = render();
  assert.ok(texts(end).includes("note 299"));
  assert.ok(!texts(end).includes("start"));
  assert.ok(nodes(end) < 3000, `drew ${nodes(end)} nodes`);
});

test("github-view: a redraw that takes too long leaves the rest to the next ones", async () => {
  const { render, view, cx, advance } = await mount("github-view", { props: { kind: "pr", repoName: "o/r", repo: "/src/r", number: 7 } });
  const body = Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n\n");
  const cached = fromCache({ item: { number: 7, body }, comments: [] }, view.p, false);
  Object.assign(view, { issue: cached.issue, bodyParsed: cached.body, timeline: [] });
  const drawn = (tree) => texts(tree).filter((s) => /^line \d+$/.test(s)).length;
  const clock = Date.now;
  let ms = 0;
  const slow = (perCall) => { Date.now = () => clock() + (ms += perCall); };
  try {
    slow(2);
    const first = drawn(render());
    assert.ok(first > 0 && first < 20, `drew ${first} lines`);
    const before = cx.notified;
    await advance(1);
    assert.ok(cx.notified > before, "asks for another redraw");
    slow(0.1); // what was drawn before is quicker
    assert.ok(drawn(render()) > 20);
  } finally { Date.now = clock; }
});

const picture = (n) => ({ url: `https://x.test/${n}.png`, alt: `shot ${n}` });

test("github-view: shows the images it has at once, and downloads those on screen before the rest", async (t) => {
  const { view, cx } = await mount("github-view", { props: { kind: "pr", repoName: "o/r", repo: "/src/r", number: 7 } });
  const saved = picture(1), note = `/home/me/.config/herdr-app/cache/rich-media/${mediaKey(saved.url)}.json`;
  const data = { kind: "image", url: saved.url, absPath: "/pics/1.png", relPath: "pics/1.png", width: 10, height: 10 };
  const has = async (path) => { if (path !== note && path !== data.absPath) throw new Error("ENOENT"); return {}; };
  t.mock.method(fs.promises, "stat", has);
  t.mock.method(fs.promises, "mkdir", async () => {});
  t.mock.method(fs.promises, "readFile", async () => JSON.stringify(data));
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const seen = [];
  const downloads = () => log.exec.filter(([cmd, args]) => cmd === "sh" && args[3]?.startsWith("https://x.test")).map(([, args]) => args[3]);
  state.exec = (cmd, args) => { if (cmd === "sh" && args[3]?.startsWith("https://x.test")) seen.push(view.media.get(saved.url)?.status); return { code: 1, stdout: "", stderr: "offline" }; };
  view.waitingMedia = new Set([picture(8).url, picture(9).url]);
  await view.loadMedia([1, 2, 3, 4, 5, 6, 7, 8, 9].map(picture), "", view.seq, cx);
  assert.equal(seen[0], "ready", "before the first download");
  assert.deepEqual(downloads().slice(0, 3), [8, 9, 2].map((n) => picture(n).url));
  assert.equal(downloads().length, 8);
  assert.equal(view.media.get(picture(2).url).status, "error");
});

test("github-view: the merge card is also beside the conversation where there is room", async () => {
  const { render, view, cx } = await mount("github-view", { props: { kind: "pr", repoName: "o/r", repo: "/src/r", number: 7 } });
  const { issue, body } = fromCache({ item: { number: 7, body: "hi" }, comments: [] }, view.p, true);
  Object.assign(view, { issue, bodyParsed: body, timeline: [], pr: { state: "OPEN", mergeable: "MERGEABLE", baseRefName: "main", headRefName: "x" } });
  view.width = 1100;
  assert.equal(byId(render(), "ghv-merge-side"), undefined);
  assert.ok(byId(render(), "ghv-merge-box"));
  view.width = 1632;
  assert.ok(byId(render(), "ghv-merge-box"), "still at the end of the page");
  const side = () => ({ $: byId(render(), "ghv-merge-side") });
  click(side(), "ghv-merge-btn", cx);
  assert.equal(view.mergeConfirming, true);
  assert.ok(byId(side(), "ghv-merge-go"));
  view.tab = "commits";
  assert.equal(byId(render(), "ghv-merge-side"), undefined);
});

test("github-view: the title and the sidebar stay put while the conversation scrolls", async () => {
  const { render, view } = await mount("github-view", { props: { kind: "issue", repoName: "o/r", repo: "/src/r", number: 7 } });
  const { issue, body } = fromCache({ item: { number: 7, title: "A long story", body: "first words" }, comments: [] }, view.p, false);
  Object.assign(view, { issue, bodyParsed: body, timeline: [], width: 1200 });
  const scrolled = () => texts({ $: byId(render(), "gh-view-scroll-conv") });
  assert.ok(scrolled().includes("first words"));
  assert.ok(!scrolled().includes("A long story") && !scrolled().includes("Assignees"));
  assert.ok(texts({ $: byId(render(), "ghv-sidebar-scroll") }).includes("Assignees"));
  view.width = 700; // no room beside it: the sidebar goes below
  assert.ok(scrolled().includes("Assignees"));
});

test("github-view: keeps asking whether a pull request can be merged until GitHub knows", async () => {
  const { render, view, cx, advance } = await mount("github-view", { props: { kind: "pr", repoName: "o/r", repo: "/src/r", number: 7 } });
  const { issue, body } = fromCache({ item: { number: 7, body: "hi" }, comments: [] }, view.p, true);
  Object.assign(view, { issue, bodyParsed: body, timeline: [], prMeta: null, pr: { state: "OPEN", baseRefName: "main", headRefName: "x" } });
  let asked = 0;
  state.exec = (_cmd, args) => {
    if (!args.join(" ").includes("mergeStateStatus")) return { code: 1, stdout: "", stderr: "" };
    asked++;
    if (asked === 2) return { code: 1, stdout: "", stderr: "timeout" };
    const mergeable = asked < 7 ? "UNKNOWN" : "MERGEABLE";
    return { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: { mergeable, mergeStateStatus: "CLEAN" } } } }), stderr: "" };
  };
  view.pollMergeability(view.seq, "o", "r", 7, cx);
  const wait = async (s) => { for (let i = 0; i < s; i++) await advance(1000); };
  await wait(12);
  assert.ok(byId(render(), "ghv-mb-checking"), "GitHub still doesn't know");
  await wait(40);
  assert.equal(byId(render(), "ghv-mb-checking"), undefined);
  assert.ok(byId(render(), "ghv-mb-clean"));
  await wait(60);
  assert.equal(asked, 7, "and stops there");
  view.prMeta = null;
  asked = 0;
  view.pollMergeability(view.seq, "o", "r", 7, cx);
  view.close();
  await wait(5);
  assert.equal(asked, 0, "nor asks for a closed page");
});

test("search-panel: draws its results, and a click on a row folds a file or opens a match", async () => {
  const m = await mount("search-panel"), v = m.view;
  m.render();
  Object.assign(v, {
    query: "needle", root: "/p", on: null, totalMatches: 2,
    files: [{ path: "src/a.js", name: "a.js", dir: "src", matches: [{ line: 3, text: "a needle", ranges: [[2, 8]] }, { line: 9, text: "needle", ranges: [[0, 6]] }] }],
  });
  const list = () => [...walk(m.render())].find((n) => n.tag === "list" && n.args[0] === "search-results");
  const press = (key) => called(list(), "on_item_click")[0][0](key, m.cx);
  assert.deepEqual(texts({ $: list() }), ["a.js", "src", "2", "3", "a ", "needle", "9", "needle"]);
  press("sf-src/a.js");
  assert.deepEqual(texts({ $: list() }), ["a.js", "src", "2"], "folded");
  press("sf-src/a.js");
  press("sm-src/a.js-9-1");
  const { mod, props } = log.overlays.at(-1);
  assert.deepEqual([mod, props.root, props.path, props.line, props.query], ["file-view", "/p", "src/a.js", 9, "needle"]);
});

test("space-list: a bare hub's icons are looked for in its branch's worktree", async () => {
  const root = mkdtempSync(join(tmpdir(), "herdr-icons-")), hub = join(root, "hub"), run = promisify(execFile);
  const git = (...args) => run("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args]);
  try {
    await git("init", "-q", "-b", "main", join(root, "src"));
    mkdirSync(join(root, "src/apps/web/public"), { recursive: true });
    fs.writeFileSync(join(root, "src/apps/web/public/favicon.svg"), "<svg/>");
    await git("-C", join(root, "src"), "add", ".");
    await git("-C", join(root, "src"), "commit", "-qm", "x");
    await git("clone", "-q", "--bare", join(root, "src"), join(hub, ".git"));
    await git("-C", hub, "worktree", "add", "-q", join(hub, "main"), "main");
    await mount("space-list", { over: { exec: (cmd, args, { cwd } = {}) => run(cmd, args, { cwd }).then((r) => ({ code: 0, ...r }), (e) => ({ code: e.code, stdout: e.stdout, stderr: e.stderr })) } });
    for (const folder of [hub, join(hub, "main"), join(root, "src")]) {
      assert.deepEqual((await scanProjectIcons(folder)).list.map((c) => c.rel), ["apps/web/public/favicon.svg"], folder);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
