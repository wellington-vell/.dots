// Every mod starts and draws, on a busy workspace and on an almost empty one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { mount, hubLayout } from "./support/mount.js";
import { peek } from "../lib/peek.js";
import { findNode } from "../lib/layout-feed.js";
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
