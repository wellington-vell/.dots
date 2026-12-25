// The parts of the layout and the terminal list that tab-bar and status-bar publish, and the mods that draw from them.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as herdr from "herdr";
import { hubLayout, mount, setup } from "./support/mount.js";
import { workspace } from "./support/fixture.js";
import { byId } from "./support/fake-gpui.js";
import { narrow, panelHidden, publishLayout } from "../lib/layout-feed.js";
import { publishTerminals, relatedTerminals } from "../lib/terminals-feed.js";

const find = (n, id) => (n.id === id ? n : (n.children ?? []).map((c) => find(c, id)).find(Boolean));
const layoutWith = (change) => { const l = structuredClone(hubLayout); change(l); return l; };
const show = (v) => (typeof v === "function" && !v.$ ? "fn" : v?.$ ? [v.$.tag, v.$.args.map(show), v.$.calls.map(([n, a]) => [n, a.map(show)]), v.$.children.map(show)]
  : Array.isArray(v) ? v.map(show) : v?.constructor === Object ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, show(x)])) : v?.constructor?.name === "State" ? "state" : v);
const drawn = async (name, over, publish) => {
  setup(over);
  publish?.();
  const m = await mount(name, { keep: true });
  herdr.resetCalls();
  m.render();
  return { tree: JSON.stringify(show(m.render())), reads: { ...herdr.calls } };
};
// Agents that started others, one of them under a plain shell, with a finished and an unrelated terminal.
const family = () => {
  const w = workspace({ spaceCount: 3, agentCount: 8 });
  delete w.shared["chat-bar.closed"];
  w.terminals[1].parent = w.terminals[0].address;
  w.terminals[2].parent = w.terminals[1].address;
  const base = { ...w.terminals[0], title: "x", name: null, template: null, parent: null };
  w.terminals.push({ ...base, address: "shell", state: "live", program: null }, { ...base, address: "kid", parent: "shell", state: "live", name: "Helper", status: "working" },
    { ...base, address: "gone", parent: w.terminals[0].address, state: "exited" }, { ...base, address: "named", state: "live", name: "My shell" });
  w.terminals[4].records = { bg1: { state: "working", title: "Run full suite", app: "claude-code" } };
  return w;
};

for (const name of ["tab-bar", "space-list", "chat-bar"]) test(`${name}: draws the same from the published terminals`, async () => {
  for (const make of [family, () => workspace(), () => ({ ...workspace(), terminals: [] })]) {
    const direct = await drawn(name, make()), fed = await drawn(name, make(), publishTerminals);
    assert.equal(fed.tree, direct.tree);
    assert.equal(fed.reads.terminals, undefined, "reading terminals() would redraw it for every title");
  }
});

test("published terminals: a title or an unrelated terminal's status changes nothing", () => {
  setup(family());
  publishTerminals();
  const before = JSON.stringify(relatedTerminals());
  assert.deepEqual(relatedTerminals().map((k) => k.address).sort(), ["kid", "named", "shell", "t1", "t2", "t3", "t5", "t6", "t7"]);
  assert.deepEqual(relatedTerminals().find((k) => k.address === "t5")?.records, { bg1: { state: "working", title: "Run full suite", app: "claude-code" } });
  // The fake compares by reference, so a change needs new objects.
  const change = (address, over) => { herdr.state.terminals = herdr.state.terminals.map((k) => (!address || k.address === address ? { ...k, ...over } : k)); publishTerminals(); };
  change(null, { title: "new" });
  assert.equal(herdr.terminals()[0].title, "new");
  change("named", { status: "working" });
  assert.equal(JSON.stringify(relatedTerminals()), before);
  change("t5", { records: null });
  assert.ok(!relatedTerminals().some((k) => k.address === "t5"));
  change("kid", { status: "done" });
  assert.notEqual(JSON.stringify(relatedTerminals()), before);
  change("kid", { state: "exited" });
  assert.ok(!relatedTerminals().some((k) => ["kid", "shell"].includes(k.address)));
});

const LAYOUTS = {
  "closed": (l) => { find(l, "panel").hidden = true; },
  "open": (l) => { find(l, "panel").hidden = false; find(l, "panel-body").active = "changes"; },
  "rail": (l) => { find(l, "sidebar").size = { px: 52 }; },
};
for (const name of ["panel-rail", "pane-header", "space-list", "sidebar-chrome", "usage-meter", "chat-bar"]) test(`${name}: draws the same from the published layout`, async () => {
  for (const change of Object.values(LAYOUTS)) {
    const over = () => ({ ...workspace(), layout: layoutWith(change) });
    const direct = await drawn(name, over()), fed = await drawn(name, over(), () => publishLayout(herdr.layout()));
    assert.equal(fed.tree, direct.tree);
    assert.equal(fed.reads.layout, undefined, "reading layout() would redraw it at each step of a panel's animation");
  }
});

test("published layout: moving a panel's edge changes nothing", () => {
  setup({ layout: layoutWith(LAYOUTS.open) });
  publishLayout(herdr.layout());
  const before = JSON.stringify(herdr.shared("hub.layout"));
  herdr.state.layout = layoutWith((l) => { LAYOUTS.open(l); find(l, "panel").size = { px: 77 }; });
  assert.deepEqual(find(herdr.layout(), "panel").size, { px: 77 });
  publishLayout(herdr.layout());
  assert.equal(JSON.stringify(herdr.shared("hub.layout")), before);
});

test("published layout: another layout's is not used", () => {
  setup({ layout: layoutWith(LAYOUTS.open) });
  herdr.setShared("layout", "hub");
  publishLayout(herdr.layout());
  assert.equal(panelHidden("changes"), false);
  assert.equal(narrow(), false);
  herdr.setShared("layout", "material");
  herdr.state.layout = layoutWith((l) => { LAYOUTS.closed(l); LAYOUTS.rail(l); });
  assert.equal(panelHidden("changes"), true);
  assert.equal(narrow(), true);
});

test("tab-bar: a tab's new width redraws only when other tabs fit because of it", async () => {
  const m = await mount("tab-bar", { over: workspace({ spaceCount: 1, agentCount: 12 }) });
  const sized = (tree, id, width) => {
    const before = m.cx.notified;
    for (const [name, args] of byId(tree, id).calls) if (name === "on_size_change") args[0]({ width, height: 26 }, m.cx);
    return m.cx.notified > before;
  };
  assert.ok(!byId(m.render(), "tab-more"));
  assert.equal(sized(m.render(), "tab-strip", 600), true, "too narrow for all of them");
  assert.ok(byId(m.render(), "tab-more"));
  assert.equal(sized(m.render(), "tab-strip", 601), false);
  assert.equal(sized(m.render(), "tab-strip", 5000), true);
  assert.ok(!byId(m.render(), "tab-more"));
});

test("tab-bar: the sidebar's mode changes in the same step as its width", async () => {
  const m = await mount("tab-bar", { over: { ...workspace(), layout: layoutWith((l) => { find(l, "sidebar").size = { px: 260 }; }) } });
  m.render();
  assert.equal(narrow(), false);
  const seen = [];
  m.view.collapseSidebar(m.cx);
  while (m.view.anims.sidebar) {
    await m.advance(16);
    const px = herdr.log.run.filter(([c, a]) => c === "layout.resize" && a.id === "sidebar").at(-1)?.[1].px;
    if (px === undefined) continue;
    assert.equal(narrow(), px < 160, `at ${px}px`);
    seen.push(px);
  }
  assert.ok(seen[0] >= 160 && seen.at(-1) < 160);
});

test("tab-bar and status-bar publish while drawing", async () => {
  const over = { ...workspace(), layout: layoutWith(LAYOUTS.open) };
  let m = await mount("tab-bar", { over });
  m.render();
  assert.equal(herdr.shared("hub.layout").panel, "changes");
  m = await mount("status-bar", { over: family() });
  m.render();
  assert.equal(herdr.shared("hub.terminals").length, 9);
});
