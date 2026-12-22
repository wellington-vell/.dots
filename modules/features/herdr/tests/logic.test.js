// The parts of mods that turn text or data into something else.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cardFor, codey, nextScreen, paragraphs, parseDoneScreen, parseScreen } from "../config/mods/chat-bar/screen.js";
import { layoutLanes, TOP, MID, BOTTOM } from "../config/mods/changes-panel/lanes.js";
import { DEFAULTS, loadSettings, patch, saveSettings, withDefaults } from "../config/mods/status-bar/settings.js";
import { backoff } from "../config/mods/status-bar/usage.js";
import { activeTokenAt, applySuggestion, buildSearchQuery, isDefaultView, matchesLocal, parseFilterQuery, shouldAutoSuggest, toggleLabelInQuery, tokenizeQuery } from "../config/mods/github-panel/filter.js";
import { parseImageDimensions } from "../config/mods/image-strip/cache.js";

test("chat-bar: a permission request becomes a card with the command", () => {
  const s = parseScreen([
    "────────────────────────", " Bash command", "", "   git push origin main", "   Push the branch", "",
    " Do you want to proceed?", " ❯ 1. Yes", "   2. Yes, and don't ask again", "   3. No",
  ].join("\n"));
  assert.deepEqual(s.options.map((o) => [o.key, o.label]), [["1", "Yes"], ["2", "Yes, and don't ask again"], ["3", "No"]]);
  assert.deepEqual(s.card, { kind: "permission", title: "Run this command?", snippet: "git push origin main", note: "Push the branch" });
});

test("chat-bar: a multiple choice question keeps ticks, the recommended option and submit", () => {
  const s = parseScreen(["☐ Storage", "", "Which stores?", "", "❯ 1. [✔] SQLite (Recommended)", "  2. [ ] Files", "  3. Type something.", "  4. Submit"].join("\n"));
  assert.equal(s.header, "Storage");
  assert.equal(s.multi, true);
  assert.deepEqual(s.options, [
    { key: "1", label: "SQLite", checked: true, recommended: true }, { key: "2", label: "Files", checked: false },
    { key: "3", label: "Type something.", free: true }, { key: "4", label: "Submit", submit: true },
  ]);
});

test("chat-bar: a plan is asked about as a plan", () => {
  const card = cardFor(["# Move the cache", "text", "Would you like to proceed?"], [{ key: "1", label: "Yes, and auto-accept edits" }]);
  assert.deepEqual(card, { kind: "plan", title: "Approve the plan?", snippet: "Move the cache", note: null });
});

test("chat-bar: a numbered list that is not a menu gives no choices", () => {
  assert.deepEqual(parseScreen("Steps left:\n  3. Deploy\n").options, []);
  assert.deepEqual(parseScreen("").options, []);
});

test("chat-bar: a finished agent is summed up by its last message", () => {
  const box = ["────────────────────────", "❯ ", "────────────────────────"];
  const s = parseDoneScreen(["❯ fix it", "", "⏺ Fixed the import and", "  added a test.", "", ...box].join("\n"));
  assert.equal(s.summary, "Fixed the import and added a test.");
  assert.equal(parseDoneScreen(["⏺ Should I push it?", "", ...box].join("\n")).asksQuestion, true);
  assert.ok(parseDoneScreen(["⏺ " + "word ".repeat(100), ...box].join("\n"), 50).summary.length <= 51);
  assert.equal(parseDoneScreen("").summary, "");
});

test("chat-bar: an unchanged or empty read keeps the same object, so nothing redraws", () => {
  const cached = { lines: ["a"], options: [] };
  assert.equal(nextScreen(cached, { lines: ["a"], options: [] }), cached);
  assert.equal(nextScreen(cached, { lines: [], options: [] }), cached);
  assert.equal(nextScreen(cached, { lines: ["b"], options: [], error: "x" }), cached);
  const read = { lines: ["b"], options: [] };
  assert.equal(nextScreen(cached, read), read);
});

test("chat-bar: wrapped prose is joined, lists and code are not", () => {
  assert.deepEqual(paragraphs(["one", "two", "", "- a", "- b"]), ["one two", "", "- a", "- b"]);
  assert.equal(codey("    let a"), true);
  assert.equal(codey("$ ls"), true);
  assert.equal(codey("plain words"), false);
});

test("changes-panel: a straight history stays in one lane", () => {
  const { rows, width } = layoutLanes([{ sha: "c", parents: ["b"] }, { sha: "b", parents: ["a"] }, { sha: "a", parents: [] }]);
  assert.equal(width, 1);
  assert.deepEqual(rows.map((r) => r.lane), [0, 0, 0]);
  assert.deepEqual(rows[1].lines, [[0, TOP, 0, MID, 0, 0], [0, MID, 0, BOTTOM, 0, 0]]);
});

test("changes-panel: a merge opens a second lane and closes it at the fork", () => {
  const { rows, width } = layoutLanes([
    { sha: "m", parents: ["a", "f"] }, { sha: "f", parents: ["base"] }, { sha: "a", parents: ["base"] }, { sha: "base", parents: [] },
  ]);
  assert.equal(width, 2);
  assert.deepEqual(rows.map((r) => r.lane), [0, 1, 0, 0]);
  assert.notEqual(rows[1].color, rows[0].color);
});

test("settings: missing ones get defaults, a patch leaves the rest", async () => {
  assert.deepEqual(withDefaults({ github: { everyMin: 9 }, linear: "nonsense" }).github, { ...DEFAULTS.github, everyMin: 9 });
  assert.deepEqual(withDefaults({ linear: "nonsense" }).linear, DEFAULTS.linear);
  assert.deepEqual(patch({ a: { x: 1, y: 2 }, b: 1 }, { a: { x: 5 } }), { a: { x: 5, y: 2 }, b: 1 });
  const dir = await mkdtemp(join(tmpdir(), "herdr-test-"));
  try {
    const path = join(dir, "hub.json");
    assert.deepEqual(await loadSettings(path), { settings: withDefaults({}), error: null, missing: true });
    await saveSettings(path, patch(withDefaults({}), { demo: true }));
    assert.equal((await loadSettings(path)).settings.demo, true);
    await writeFile(path, "{ broken");
    const broken = await loadSettings(path);
    assert.ok(broken.error);
    assert.deepEqual(broken.settings, withDefaults({}));
  } finally { await rm(dir, { recursive: true }); }
});

test("usage: waits longer after each failure, up to a limit", () => {
  const min = 60_000;
  assert.deepEqual([1, 2, 3, 4, 9].map((n) => backoff(n) / min), [3, 6, 12, 15, 15]);
  assert.equal(backoff(1, 1800), 30 * min);
  assert.equal(backoff(1, 99_999), 60 * min);
});

test("github filter: builds GitHub's query", () => {
  assert.equal(buildSearchQuery("a/b", "prs", ""), "repo:a/b is:pr is:open");
  assert.equal(buildSearchQuery("a/b", "issues", "is:all  #12 crash"), "repo:a/b is:issue 12 crash");
  assert.equal(buildSearchQuery("a/b", "prs", "is:issue is:closed"), "repo:a/b is:issue is:closed");
  assert.equal(isDefaultView(" is:open "), true);
  assert.equal(isDefaultView("crash"), false);
});

test("github filter: quoted values stay whole, and a label toggles", () => {
  assert.deepEqual(tokenizeQuery('-label:"needs work" crash').map((t) => [t.neg, t.key, t.val]), [[true, "label", "needs work"], [false, null, "crash"]]);
  assert.equal(toggleLabelInQuery("crash", "needs work"), 'crash label:"needs work"');
  assert.equal(toggleLabelInQuery('crash label:"needs work"', "Needs Work"), "crash");
});

test("github filter: matches what is already loaded", () => {
  const item = { number: 5, title: "Crash on import", state: "OPEN", author: "Ana", labels: [{ name: "bug" }], assignees: ["me"], branch: "fix/x" };
  const match = (q, viewer = "me") => matchesLocal(item, "prs", parseFilterQuery(q), { viewer });
  for (const q of ["", "crash", "author:ana", "assignee:@me", "label:bug", "-label:docs"]) assert.equal(match(q), true, q);
  for (const q of ["is:closed", "author:bob", "-label:bug", "nothing-like-it"]) assert.equal(match(q), false, q);
});

test("github filter: suggests for the word at the cursor", () => {
  const text = 'crash label:"needs w';
  const tok = activeTokenAt(text, text.length);
  assert.equal(tok.token, 'label:"needs w');
  assert.equal(shouldAutoSuggest(text, text.length), true);
  assert.equal(shouldAutoSuggest("crash", 5), false);
  assert.deepEqual(applySuggestion("a lab b", { start: 2, end: 5 }, { insert: "label:", complete: false }), { text: "a label: b", cursor: 8 });
});

test("image-strip: reads the size from the file's header", () => {
  const png = new Uint8Array(24);
  png.set([0x89, 0x50, 0x4e, 0x47]); png.set([0, 0, 2, 0, 0, 0, 1, 0], 16);
  assert.deepEqual(parseImageDimensions(png, "png"), { width: 512, height: 256 });
  const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 12"></svg>');
  assert.deepEqual(parseImageDimensions(svg, "svg"), { width: 24, height: 12 });
  assert.deepEqual(parseImageDimensions(new Uint8Array(4), "png"), { width: 0, height: 0 });
});
