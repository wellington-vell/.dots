// What the mods share through lib/.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { setup, hubLayout, mount, flush } from "./support/mount.js";
import { NOW } from "./support/fixture.js";
import { calls, log, state, resetCalls, setShared } from "./support/fake-herdr.js";
import { publish, published } from "../lib/published.js";
import { nextReading, publishReading, systemReading } from "../lib/system-feed.js";
import { cleanForMatch, extractNeedles } from "../lib/terminal-jump.js";
import { location, narrow, panelHidden, refreshDue, shortcuts } from "../lib/workspace.js";
import { cleanImageLabel, fmtDur, hashStr, isLightHex } from "../lib/rich/util.js";
import { parseMarkdownBlocks } from "../lib/rich/markdown.js";

beforeEach(() => setup());

test("published: copies a value once per version", () => {
  publish("big", { n: 1 });
  resetCalls();
  assert.deepEqual(published("big"), { n: 1 });
  assert.equal(published("big"), published("big"));
  assert.equal(calls["shared:big"], 1);
  publish("big", { n: 2 });
  assert.deepEqual(published("big"), { n: 2 });
});

test("published: a value saved before versions existed is read every time", () => {
  setShared("old", { n: 1 });
  assert.deepEqual(published("old"), { n: 1 });
  setShared("old", { n: 2 });
  assert.deepEqual(published("old"), { n: 2 });
  assert.equal(published("never written") ?? null, null);
});

test("system feed: wakes its reader without redrawing everyone each time", async () => {
  const before = log.setShared.length;
  publishReading({ cpu: 1 });
  let woken = 0;
  nextReading().then(() => { woken++; });
  publishReading({ cpu: 2 });
  await flush();
  assert.equal(woken, 1);
  assert.deepEqual(systemReading(), { cpu: 2 });
  assert.ok(log.setShared.length - before <= 1, "saved more than once within ten minutes");
});

test("system feed: usage-meter redraws itself when a reading arrives", async () => {
  const { cx } = await mount("usage-meter");
  const before = cx.notified;
  publishReading({ cpu: 3 });
  await flush();
  assert.equal(cx.notified, before + 1);
  publishReading({ cpu: 4 });
  await flush();
  assert.equal(cx.notified, before + 2);
});

test("shortcuts: names keys the way the platform does, reading the bindings once", () => {
  state.keys = [
    { section: "global", keys: "ctrl-shift-p", action: "app.palette" }, { section: "global", keys: "alt--", action: "zoom.out" },
    { section: "mod:x", keys: "enter", action: "x.go" }, { section: "global", keys: "ctrl-b", action: "layout.toggle:sidebar" },
  ];
  resetCalls();
  const { keyFor, tipWithKey, sidebarKey } = shortcuts();
  assert.equal(keyFor("app.palette"), "Ctrl+Shift+P");
  assert.equal(keyFor("zoom.out"), "Alt+-");
  assert.equal(keyFor("x.go"), "");
  assert.equal(keyFor("x.go", "mod:x"), "Enter");
  assert.equal(sidebarKey(), "Ctrl+B");
  assert.equal(tipWithKey("Palette", "app.palette"), "Palette (Ctrl+Shift+P)");
  assert.equal(tipWithKey("Other", "no.such"), "Other");
  assert.equal(tipWithKey("Other", "no.such", "F1"), "Other (F1)");
  assert.equal(calls.keys, 1);
  state.window = { platform: "macos" };
  assert.equal(shortcuts().keyFor("app.palette"), "⌃⇧P");
});

test("location: follows the focused pane, then the last folder seen in the space", () => {
  assert.equal(location().cwd, "/home/me/src/r0");
  state.panes[0].cwd = "/home/me/elsewhere";
  state.panes = [...state.panes];
  assert.equal(location().cwd, "/home/me/elsewhere");
  state.focused = { pane: null, terminal: null, cwd: null };
  assert.equal(location().cwd, "/home/me/elsewhere");
});

test("narrow: what the tab bar says wins over the measured width", () => {
  assert.equal(narrow(), false);
  setShared("hub.sidebar.hiding", { narrow: true });
  assert.equal(narrow(), true);
});

const withPanel = (hidden, active) => {
  const layout = structuredClone(hubLayout);
  const find = (n, id) => (n.id === id ? n : (n.children ?? []).map((c) => find(c, id)).find(Boolean));
  find(layout, "panel").hidden = hidden;
  find(layout, "panel-body").active = active;
  state.layout = layout;
};

test("panelHidden: closed, behind another, shown, or placed somewhere else", () => {
  withPanel(true, "changes");
  assert.equal(panelHidden("changes"), true);
  withPanel(false, "files");
  assert.equal(panelHidden("changes"), true);
  withPanel(false, "changes");
  assert.equal(panelHidden("changes"), false);
  assert.equal(panelHidden("not-in-the-panel"), false);
});

test("refreshDue: waits while its panel is hidden and catches up once shown", () => {
  const view = { panel: "changes", context: { pollAt: NOW + 10_000, watchAt: 0, dirtyAt: NOW }, windowActive: true };
  withPanel(false, "files");
  assert.equal(refreshDue(view), false);
  withPanel(false, "changes");
  assert.equal(refreshDue(view), true);
  assert.equal(refreshDue({ ...view, loading: true }), false);
  assert.equal(refreshDue({ ...view, context: { pollAt: NOW + 10_000, watchAt: 0, dirtyAt: 0 } }), false);
  assert.equal(refreshDue({ ...view, context: { pollAt: NOW, watchAt: 0, dirtyAt: 0 } }), true);
});

test("refreshDue: a change made while the window was away is picked up on return", () => {
  const view = { context: { pollAt: NOW + 10_000, watchAt: NOW + 5000, dirtyAt: NOW, watch: {} }, windowActive: true };
  state.window = { active: false };
  assert.equal(refreshDue(view), false);
  state.window = { active: true };
  assert.equal(refreshDue(view), true);
});

test("terminal-jump: markup and box drawing do not get in the way of a match", () => {
  assert.equal(cleanForMatch("│ **Bold** [link](http://x) `code` │"), "bold link code");
  assert.deepEqual(extractNeedles("   "), []);
  const needles = extractNeedles("The import screen drops rows when the file has a header line");
  assert.ok(needles.length && needles.every((n) => "the import screen drops rows when the file has a header line".includes(n)));
  assert.ok(needles[0].length >= needles.at(-1).length);
});

test("rich/util: labels, durations, contrast and hashes", () => {
  assert.equal(cleanImageLabel("image", "Before", "x"), "Before");
  assert.equal(cleanImageLabel("After", "Before", "x"), "Before — After");
  assert.equal(cleanImageLabel("", "", "https://x/a%20b.png?raw=1"), "a b.png");
  assert.equal(fmtDur(75), "1:15");
  assert.equal(isLightHex("#ffffff"), true);
  assert.equal(isLightHex("#101216"), false);
  assert.equal(hashStr("a"), hashStr("a"));
  assert.notEqual(hashStr("a"), hashStr("b"));
});

test("markdown: finds the blocks of a document", () => {
  const blocks = parseMarkdownBlocks("# Title\n\nSome text\n\n- one\n- two\n\n```js\nlet a = 1;\n```\n");
  assert.equal(blocks.length, 4, JSON.stringify(blocks));
  assert.ok(JSON.stringify(blocks[0]).includes("Title"));
  assert.ok(JSON.stringify(blocks[3]).includes("let a = 1;"));
});
