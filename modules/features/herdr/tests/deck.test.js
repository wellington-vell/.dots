// The alert cards of chat-bar as a deck: which card is in front, what scrolling, clicking and expanding do to it.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as herdr from "herdr";
import { mount } from "./support/mount.js";
import { workspace } from "./support/fixture.js";
import { CARD_W, deckLayout, pickFront } from "../config/mods/chat-bar/deck.js";
import { wheelStep } from "../lib/workspace.js";

const find = (n, id) => (n?.$?.calls.some(([name, a]) => name === "id" && a[0] === id) ? n : (n?.$?.children ?? []).flat(9).map((c) => find(c, id)).find(Boolean));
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
