// The alert cards of chat-bar as a deck: which card is in front, what scrolling, clicking and expanding do to it.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as herdr from "herdr";
import { mount } from "./support/mount.js";
import { workspace } from "./support/fixture.js";
import { CARD_W, COLLAPSED_W, ICON_W, MODES, PRIORITIES, deckLayout, modeOf, nextMode, pickFront, priorityOf, resolveMode, sortAlerts } from "../config/mods/chat-bar/deck.js";
import { wheelStep } from "../lib/wheel-step.js";

const find = (n, id) => {
  if (!n?.$) return undefined;
  if (n.$.calls.some(([name, a]) => name === "id" && a[0] === id)) return n;
  const slots = n.$.calls.filter(([name]) => name === "trigger" || name === "content").map(([, a]) => a[0]);
  return [...(n.$.children ?? []), ...slots].flat(9).map((c) => find(c, id)).find(Boolean);
};
const findTag = (n, tag, arg0) => {
  if (!n?.$) return undefined;
  if (n.$.tag === tag && (arg0 === undefined || n.$.args[0] === arg0)) return n;
  return (n.$.children ?? []).flat(9).map((c) => findTag(c, tag, arg0)).find(Boolean);
};
const handler = (n, name) => n.$.calls.findLast(([k]) => k === name)?.[1][0];
const wheel = (y) => ({ delta: { x: 0, y: y * 20 }, delta_lines: { x: 0, y }, touch_phase: "moved" });

async function alerts(count = 4) {
  const w = workspace({ agentCount: count + 1, status: "blocked" });
  delete w.shared["chat-bar.closed"];
  const m = await mount("chat-bar", { over: w }), v = m.view;
  let tree = m.render();
  const draw = () => (tree = m.render());
  const shown = () => v.activeList.map((a) => a.address).filter((id) => find(tree, `chat-bar-body-${id}`));
  return { ...m, v, draw, shown, order: v.activeList.map((a) => a.address),
    scroll: async (y) => { await m.advance(100); handler(find(tree, "chat-bar"), "on_scroll_wheel")(wheel(y), m.cx); draw(); },
    press: (id) => { handler(find(tree, id), "on_click")({}, m.cx); draw(); }, has: (id) => Boolean(find(tree, id)) };
}

test("deck: one card in front, two peeking out behind, the rest unseen", () => {
  const order = ["a", "b", "c", "d"], at = (x) => deckLayout({ order, front: "b", heights: { b: 100, c: 300 }, expanded: false, below: false, ...x });
  const { spots, height } = at();
  assert.deepEqual(order.map((k) => spots[k].depth), [3, 0, 1, 2]);
  assert.deepEqual(order.map((k) => spots[k].opacity), [0, 1, 1, 1]);
  assert.ok(spots.d.top < spots.c.top && spots.c.top < spots.b.top && spots.d.width < spots.c.width && spots.c.width < CARD_W);
  assert.equal(height, spots.b.top + 100);
  assert.ok(order.every((k) => spots[k].top + spots[k].height <= height), "no card sticks out");
  assert.equal(at({ below: true }).spots.b.top, 0);
  assert.ok(at({ below: true }).spots.d.top > at({ below: true }).spots.c.top);
  const list = at({ expanded: true });
  assert.ok(order.every((k, i) => !i || list.spots[k].top >= list.spots[order[i - 1]].top + list.spots[order[i - 1]].height));
  assert.deepEqual(deckLayout({ order: ["a"], front: "a", heights: { a: 90 }, expanded: false }).height, 90);
});

test("deck: a new alert comes to the front, but not over the one being answered or under the pointer", () => {
  const front = (x) => pickFront({ order: ["n", "a", "b"], before: ["a", "b"], front: "b", answering: null, arrived: true, held: false, ...x });
  assert.equal(front(), "n");
  assert.equal(front({ arrived: false }), "b");
  assert.equal(front({ held: true }), "b");
  assert.equal(front({ answering: "a" }), "a");
  assert.equal(front({ order: ["a", "c"], before: ["a", "b", "c"], arrived: false }), "c", "the next one takes the place of a closed one");
  assert.equal(front({ order: ["a"], before: ["a", "b"], arrived: false }), "a");
  assert.equal(front({ front: null, before: [], arrived: true }), "n");
});

test("a wheel click is one step, a trackpad adds up to one", async () => {
  const m = await mount("chat-bar"), last = {}, pad = (y, touch_phase = "moved") => wheelStep(last, { delta: { x: 0, y }, touch_phase }, 40);
  assert.equal(wheelStep({}, wheel(-1)), 1);
  assert.equal(wheelStep({}, wheel(1)), -1);
  assert.equal(wheelStep({}, wheel(0)), 0);
  assert.deepEqual([pad(-15), pad(-15), pad(-15), pad(-15)], [0, 0, 1, 0]);
  await m.advance(300);
  assert.deepEqual([pad(-30), pad(-30, "started"), pad(-10)], [0, 0, 1]);
});

test("chat-bar: scrolling and clicking go through the deck, expanding shows every card", async () => {
  const c = await alerts();
  assert.ok(c.order.length >= 3, `${c.order.length} alerts`);
  assert.deepEqual(c.shown(), [c.order[0]]);
  await c.scroll(-1);
  assert.deepEqual(c.shown(), [c.order[1]]);
  await c.scroll(1); await c.scroll(1);
  assert.deepEqual(c.shown(), [c.order.at(-1)], "it goes round");
  c.press(`chat-bar-card-${c.order[0]}`);
  assert.deepEqual(c.shown(), [c.order[0]]);
  c.press(`chat-bar-dot-${c.order[2]}`);
  assert.deepEqual(c.shown(), [c.order[2]]);
  c.press("chat-bar-expand");
  assert.deepEqual(c.shown(), c.order);
  c.press("chat-bar-expand");
  assert.deepEqual(c.shown(), [c.order[2]]);
});

test("chat-bar: closing the front card shows the next, and the last one has no deck controls", async () => {
  const c = await alerts();
  c.press("chat-bar-expand");
  for (let left = c.order.length; left > 1; left--) c.press(`chat-bar-x-${c.v.front}`);
  assert.equal(c.v.activeList.length, 1);
  assert.equal(c.v.expanded, false);
  assert.ok(!c.has("chat-bar-bar"));
  assert.deepEqual(c.shown(), [c.v.activeList[0].address]);
});

test("chat-bar: the focus key answers the front card, then goes to the next; a draft keeps its card in front", async () => {
  const c = await alerts(), { v } = c;
  await c.scroll(-1);
  v.focusCard(c.cx); c.draw();
  assert.equal(v.owner[v.focusedSlot], c.order[1]);
  assert.deepEqual(c.shown(), [c.order[1]]);
  v.focusCard(c.cx); c.draw();
  assert.deepEqual(c.shown(), [c.order[2]]);
  await c.scroll(-1);
  assert.equal(v.owner[v.focusedSlot], v.front, "the keyboard follows the front card");
  v.inputs[v.focusedSlot].set_value("half an answer");
  v.focusedSlot = -1;
  const mine = v.front;
  c.press("chat-bar-expand");
  v.focusCard(c.cx); c.draw();
  v.focusCard(c.cx); c.draw();
  assert.equal(v.scroll.at, c.order.indexOf(v.front), "the expanded list follows the keyboard");
  c.press("chat-bar-expand");
  v.focusedSlot = -1;
  v.front = mine;
  v.activeList = v.activeList.filter((a) => a.address !== c.order[0]); // as if it had just come in
  c.draw();
  assert.equal(v.front, mine);
});

test("priority: sortAlerts orders by urgent, recent, current space, or done", () => {
  const items = [
    { address: "d-old", status: "done", space: "sp0", t: 100 },
    { address: "b-old", status: "blocked", space: "sp1", t: 200 },
    { address: "d-new", status: "done", space: "sp1", t: 400 },
    { address: "q-mid", status: "done", space: "sp1", t: 300, asksQuestion: true },
    { address: "e-cur", status: "error", space: "sp0", t: 150 },
  ];
  const ids = (priority) => sortAlerts(items, {
    priority,
    at: (a) => a.t,
    isUrgent: (a) => a.status === "blocked" || a.status === "error" || Boolean(a.asksQuestion),
    activeSpaceId: "sp0",
  }).map((a) => a.address);

  assert.equal(priorityOf("unknown"), PRIORITIES[0].id);
  assert.deepEqual(ids("urgent"), ["q-mid", "b-old", "e-cur", "d-new", "d-old"]);
  assert.deepEqual(ids("recent"), ["d-new", "q-mid", "b-old", "e-cur", "d-old"]);
  assert.deepEqual(ids("space"), ["e-cur", "d-old", "q-mid", "b-old", "d-new"]);
  assert.deepEqual(ids("done"), ["d-new", "d-old", "q-mid", "b-old", "e-cur"]);
});

test("chat-bar: priority dropdown reorders the deck, persists the choice, and brings the top alert forward", async () => {
  const w = workspace({ spaceCount: 2, agentCount: 5 });
  delete w.shared["chat-bar.closed"];
  delete w.shared["chat-bar.priority"];
  // Give the off-screen agents distinct statuses, spaces, and arrival times.
  const [a0, a1, a2, a3, a4] = w.agents;
  a1.status = "done"; a1.space = "sp1";
  a2.status = "blocked"; a2.space = "sp1";
  a3.status = "done"; a3.space = "sp0";
  a4.status = "error"; a4.space = "sp0";
  // Mount with only a1..a4 off-screen (a0 is visible on the active tab).
  const m = await mount("chat-bar", { over: w }), v = m.view;
  // Seed timestamps and mark done agents unseen so all four are active.
  v.booted = true;
  v.since = {
    [a1.address]: { status: "done", at: 400 },
    [a2.address]: { status: "blocked", at: 300 },
    [a3.address]: { status: "done", at: 200 },
    [a4.address]: { status: "error", at: 100 },
  };
  let tree = m.render();
  const draw = () => (tree = m.render());
  const order = () => v.activeList.map((a) => a.address);

  // Default ("urgent"): blocked/error first, newest first -> a2, a4, a1, a3.
  assert.deepEqual(order(), [a2.address, a4.address, a1.address, a3.address]);
  assert.equal(v.front, a2.address);
  assert.ok(find(tree, "chat-bar-priority"), "dropdown trigger is rendered in the deck bar");
  assert.ok(!find(tree, "chat-bar-priority-menu"), "menu is closed initially");

  // Open the priority popover.
  handler(findTag(tree, "popover", "chat-bar-priority-pop"), "on_open_change")(true, m.cx);
  draw();
  assert.ok(find(tree, "chat-bar-priority-menu"), "menu opens");

  // Pick "done": done alerts move to the front (newest first: a1, a3, a2, a4).
  handler(find(tree, "chat-bar-priority-done"), "on_click")({}, m.cx);
  draw();
  assert.equal(v.priorityOpen, false);
  assert.equal(herdr.shared("chat-bar.priority"), "done");
  assert.deepEqual(order(), [a1.address, a3.address, a2.address, a4.address]);
  assert.equal(v.front, a1.address);

  // Open again and pick "space": current space (sp0: a4 error, a3 done) comes first.
  handler(findTag(tree, "popover", "chat-bar-priority-pop"), "on_open_change")(true, m.cx);
  draw();
  handler(find(tree, "chat-bar-priority-space"), "on_click")({}, m.cx);
  draw();
  assert.equal(herdr.shared("chat-bar.priority"), "space");
  assert.deepEqual(order(), [a4.address, a3.address, a2.address, a1.address]);
  assert.equal(v.front, a4.address);

  // Pick "recent": strictly newest first (a1, a2, a3, a4).
  handler(findTag(tree, "popover", "chat-bar-priority-pop"), "on_open_change")(true, m.cx);
  draw();
  handler(find(tree, "chat-bar-priority-recent"), "on_click")({}, m.cx);
  draw();
  assert.equal(herdr.shared("chat-bar.priority"), "recent");
  assert.deepEqual(order(), [a1.address, a2.address, a3.address, a4.address]);
  assert.equal(v.front, a1.address);
});

test("modes: resolveMode binds open decks to the right panel and preserves collapsed/icon", () => {
  assert.equal(modeOf("bogus"), "open");
  assert.deepEqual([nextMode("open"), nextMode("collapsed"), nextMode("icon")], ["collapsed", "icon", "open"]);
  assert.equal(resolveMode({ mode: "open", panelOpen: false }), "open");
  assert.equal(resolveMode({ mode: "open", panelOpen: true }), "collapsed");
  assert.equal(resolveMode({ mode: "open", panelOpen: true, panelOverride: "open" }), "open");
  assert.equal(resolveMode({ mode: "collapsed", panelOpen: false }), "collapsed");
  assert.equal(resolveMode({ mode: "collapsed", panelOpen: true }), "collapsed");
  assert.equal(resolveMode({ mode: "icon", panelOpen: true }), "icon");
  assert.equal(resolveMode({ mode: "icon", panelOpen: false }), "icon");
});

test("chat-bar: states (open, collapsed, icon), hover reveal/retract, and right-panel auto-collapse", async () => {
  const w = workspace({ agentCount: 4, status: "blocked" });
  delete w.shared["chat-bar.closed"];
  delete w.shared["chat-bar.mode"];
  w.shared["layout"] = "hub";
  w.shared["hub.layout"] = { name: "hub", narrow: false, panels: ["inbox"], panelOpen: false, panel: "inbox", headerBelow: false };

  const m = await mount("chat-bar", { over: w }), v = m.view;
  let tree = m.render();
  const draw = () => (tree = m.render());
  const clipW = () => find(tree, "chat-bar-clip")?.$.calls.findLast(([k]) => k === "w")?.[1][0];
  const hover = (over) => { handler(find(tree, "chat-bar"), "on_hover")(over, m.cx); draw(); };

  // Panel closed + default mode => full open deck (380px).
  assert.equal(clipW(), CARD_W);
  assert.ok(!find(tree, "chat-bar-icon"));

  // Opening the right panel auto-collapses an "open" deck into the half-tucked drawer (196px).
  herdr.setShared("hub.layout", { ...herdr.shared("hub.layout"), panelOpen: true });
  draw();
  assert.equal(clipW(), COLLAPSED_W);

  // Hovering slides it out to full width; leaving retracts after the grace timer.
  hover(true);
  assert.equal(clipW(), CARD_W);
  hover(false);
  assert.equal(clipW(), CARD_W, "grace delay keeps it open briefly");
  await m.advance(250);
  draw();
  assert.equal(clipW(), COLLAPSED_W, "retracts once pointer stays away");

  // Closing the right panel restores full open mode automatically.
  herdr.setShared("hub.layout", { ...herdr.shared("hub.layout"), panelOpen: false });
  draw();
  assert.equal(clipW(), CARD_W);

  // Clicking the mode button cycles open -> collapsed -> icon -> open, retracting immediately even while hovered.
  hover(true);
  handler(find(tree, `chat-bar-mode-${v.front}`), "on_click")({}, m.cx);
  draw();
  assert.equal(herdr.shared("chat-bar.mode"), "collapsed");
  assert.equal(clipW(), COLLAPSED_W, "suppressHover retracts immediately on manual collapse");

  // Moving pointer away and back reveals the collapsed deck again.
  hover(false);
  await m.advance(250);
  hover(true);
  assert.equal(clipW(), CARD_W);

  // Cycle collapsed -> icon: renders compact icon badge (46px) without card bodies.
  handler(find(tree, `chat-bar-mode-${v.front}`), "on_click")({}, m.cx);
  draw();
  assert.equal(herdr.shared("chat-bar.mode"), "icon");
  const icon = find(tree, "chat-bar-icon");
  assert.ok(icon, "icon badge renders in icon mode");
  assert.equal(icon.$.calls.findLast(([k]) => k === "w")?.[1][0], ICON_W);
  assert.ok(!find(tree, "chat-bar-clip"));

  // Moving pointer out and hovering the icon smoothly reveals the full deck, then retracts back to icon.
  hover(false);
  await m.advance(250);
  draw();
  assert.ok(find(tree, "chat-bar-icon"));
  hover(true);
  assert.equal(clipW(), CARD_W);
  hover(false);
  await m.advance(250);
  draw();
  assert.ok(find(tree, "chat-bar-icon"));

  // Clicking the icon badge pins the deck back to open.
  handler(find(tree, "chat-bar-icon"), "on_click")({}, m.cx);
  draw();
  assert.equal(herdr.shared("chat-bar.mode"), "open");
  assert.equal(clipW(), CARD_W);
});
