// What the mods do with the local GitHub and Linear caches: write-through after an edit, reports, and Linear offline.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as herdr from "herdr";
import { flush, mount } from "./support/mount.js";
import { click, spins, texts } from "./support/fake-gpui.js";
import { publishMutation } from "../lib/github-store.js";

const ok = (value) => ({ code: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });
const tool = (args) => args[0]?.split("/").at(-1);
// Runs of one of the cache tools, as "command arg arg".
const runs = (name) => herdr.log.exec.filter(([cmd, args]) => cmd === "python3" && tool(args) === `${name}.py`).map(([, args]) => args.slice(1).join(" "));
const LINEAR = { identifier: "COR-9", title: "Import sheets", team: "Core", state: "Done", stateType: "completed", assignee: "Ana", url: "https://linear.app/acme/issue/COR-9", github: [] };

const githubView = async (answer = ok("{}")) => {
  const m = await mount("github-view", { props: { kind: "issue", repoName: "o/r", repo: "/src/r", number: 7 } });
  Object.assign(m.view, { issue: { labels: [], body: "- [ ] a" }, sidebar: { nodeId: "N1", assignees: [], milestone: null, linkedPrs: [], projects: [] }, repoId: "R1" });
  herdr.state.exec = async () => answer;
  return m;
};
const edited = () => (herdr.state.shared["hub.github.mutations"] ?? []).map((e) => [e.repoName, e.repo, e.numbers]);
const box = { getBody: () => "- [ ] a", getParsed: () => null, setBody() {}, endpoint: "repos/o/r/issues/comments/1" };

for (const [name, edit, numbers, answer] of [
  ["a label", (v, cx) => v.toggleLabel({ name: "docs" }, cx), [7]],
  ["an assignee", (v, cx) => v.toggleAssignee({ login: "eve" }, cx), [7]],
  ["the milestone", (v, cx) => v.selectMilestone({ number: 2, title: "v2" }, cx), [7]],
  ["a checkbox in a comment", (v, cx) => v.toggleTaskCheckbox(box, 3, true, cx), [7]],
  ["a suggested reviewer", (v, cx) => v.requestSuggestedReviewer({ login: "di" }, cx), [7]],
  ["a linked sub-issue", (v, cx) => v.addExistingSubIssue({ id: "c2", number: 12, repoName: "O/R" }, cx), [7, 12]],
  ["a sub-issue of another repository", (v, cx) => v.addExistingSubIssue({ id: "c2", number: 12, repoName: "o/other" }, cx), [7]],
  ["an unlinked sub-issue", (v, cx) => v.removeSubIssue({ id: "c1", number: 11 }, cx), [7, 11]],
  ["a new sub-issue", (v, cx) => v.createSubIssue("New", "", "", cx), [7, 13], ok({ data: { createIssue: { issue: { id: "c3", number: 13 } } } })],
]) test(`write-through: ${name}`, async () => {
  const m = await githubView(answer);
  edit(m.view, m.cx);
  m.view.seq++; // even when something else is on screen by the time GitHub answers
  await flush();
  assert.deepEqual(edited(), [["o/r", "/src/r", numbers]]);
  assert.ok(!herdr.log.setShared.includes("hub.github.request"), "no full refresh");

  const refused = await githubView({ code: 1, stdout: "", stderr: "no" });
  edit(refused.view, refused.cx);
  await flush();
  assert.deepEqual(edited(), [], "nothing changed on GitHub");
});

// status-bar with answers by tool and command; it starts with nothing to fetch by itself.
async function statusBar(answers, over = {}) {
  const m = await mount("status-bar", { over: { checking: true, ...over } });
  herdr.state.checking = false;
  herdr.state.exec = async (cmd, args) => answers[cmd === "python3" ? `${tool(args)} ${args[1]}` : cmd]?.(args) ?? { code: 1, stdout: "", stderr: "" };
  return m;
}
const snapshot = (title) => ok({ ok: true, prs: [], issues: [{ kind: "issue", number: 1, title }], prTotal: 0, issueTotal: 1, backfillDone: true, syncedAt: 5 });

test("write-through: status-bar refreshes edited items and redraws the repository from the cache", async () => {
  const m = await statusBar({ "gh-cache.py upsert": () => ok({ ok: true }), "gh-cache.py snapshot": () => snapshot("edited") });
  const [[repo, entry]] = Object.entries(herdr.state.shared["hub.github"].repos);
  const before = herdr.state.shared["hub.github"];
  publishMutation({ repoName: entry.name, repo, number: 3 });
  publishMutation({ repoName: entry.name, repo, numbers: [4, 3] });
  m.render();
  await flush();
  assert.deepEqual(runs("gh-cache").filter((r) => r.startsWith("upsert")), [`upsert --repo ${entry.name} 3 4`], "together");
  const after = herdr.state.shared["hub.github"];
  assert.equal(after.repos[repo].issues[0].title, "edited");
  assert.equal(after.repos[repo].issues[0].repo, repo);
  assert.ok(after.at > before.at, "the panel and Insights notice by this");
  assert.deepEqual(after.reviews, before.reviews);
  assert.ok(!runs("gh-cache").some((r) => r.startsWith("sync")));
  m.render();
  await flush();
  assert.equal(runs("gh-cache").filter((r) => r.startsWith("upsert")).length, 1, "once");
});

test("write-through: an edit made during another one's refresh waits for it", async () => {
  let release;
  const held = new Promise((r) => { release = r; });
  const m = await statusBar({ "gh-cache.py upsert": async () => { await held; return ok({ ok: true }); }, "gh-cache.py snapshot": () => snapshot("x") });
  for (const n of [3, 4]) { publishMutation({ repoName: "o/r", number: n }); m.render(); await flush(); }
  assert.equal(runs("gh-cache").length, 1);
  release();
  await flush();
  assert.deepEqual(runs("gh-cache"), ["upsert --repo o/r 3", "upsert --repo o/r 4"]);
});

test("insights: Copy report puts the Markdown on the clipboard", async () => {
  const m = await mount("github-view", { props: { kind: "insights", repoName: "o/r", repo: "/src/r" } });
  herdr.state.exec = async () => ok("# o/r\n");
  Object.assign(m.view.insights, { days: 7, filterAuthor: "ana", loading: false });
  click(m.render(), "ins-report", m.cx);
  await flush();
  assert.equal(m.cx.clipboard, "# o/r\n");
  assert.equal(runs("gh-cache").at(-1), "insights --repo o/r --days 7 --author ana --cwd /src/r --markdown");
  assert.ok(texts(m.render()).includes("Copied!"));

  herdr.state.exec = async () => ({ code: 1, stdout: "", stderr: "Cache not initialized" });
  m.cx.clipboard = null;
  click(m.render(), "ins-report", m.cx);
  await flush();
  assert.equal(m.cx.clipboard, null);
  assert.match(m.view.insights.error, /Cache not initialized/);
});

test("linear: the cached issues are shown until Linear answers, and kept when it doesn't", async () => {
  const answers = { "linear-cache.py snapshot": () => ok({ ok: true, teams: ["Core"], issues: [LINEAR], syncedAt: 5 }) };
  const seen = [];
  answers["linear-cache.py sync"] = () => { seen.push(herdr.state.shared["hub.linear"]); return { code: 1, stdout: JSON.stringify({ ok: false, error: "offline" }), stderr: "" }; };
  const m = await statusBar(answers);
  herdr.state.shared["hub.linear"] = {};
  m.view.linear.refresh(m.cx);
  await flush();
  assert.deepEqual([seen[0].issues[0].identifier, seen[0].running], ["COR-9", true]);
  const kept = herdr.state.shared["hub.linear"];
  assert.deepEqual([kept.issues.length, kept.at, kept.running, kept.error], [1, 5, false, "offline"]);

  answers["linear-cache.py sync"] = () => ok({ ok: true, teams: ["Core"], issues: [], syncedAt: 9 });
  m.view.linear.refresh(m.cx);
  await flush();
  assert.deepEqual([herdr.state.shared["hub.linear"].issues, herdr.state.shared["hub.linear"].at, herdr.state.shared["hub.linear"].error], [[], 9, null]);

  answers["linear-cache.py sync"] = () => ({ code: 1, stdout: JSON.stringify({ ok: false, error: "x", notConnected: true }), stderr: "" });
  m.view.linear.refresh(m.cx);
  await flush();
  assert.equal(herdr.state.shared["hub.linear"].notConnected, true);
});

test("linear-panel: an issue without a tab shows its pull request, which opens in a dialog overlay", async () => {
  const m = await mount("linear-panel");
  const pr = { kind: "pr", repoName: "acme/other", number: 41, title: "Do it", url: "u", state: "OPEN", ci: "pass" };
  herdr.state.shared["hub.linear"] = { ...herdr.state.shared["hub.linear"], issues: [{ ...LINEAR, stateType: "started", github: [{ ...pr, kind: "issue", number: 40 }, pr] }] };
  herdr.state.shared["hub.linear.rev"] = "new";
  click(m.render(), "li-pr-COR-9", m.cx, {});
  const ov = herdr.log.overlays.find((o) => o.mod === "github-view" && o.kind === "dialog");
  assert.deepEqual([ov?.mod, ov?.props?.kind, ov?.props?.number, ov?.props?.repo], ["github-view", "pr", 41, null]);
});

const NODE = { id: "u9", identifier: "COR-9", title: "Import sheets", description: "- [ ] old", state: { name: "Todo", type: "unstarted" }, updatedAt: "2026-01-01", url: "https://linear.app/x" };
const linearView = async (live) => {
  const cached = { ok: true, found: true, syncedAt: herdr.state.shared["hub.linear"].at, issue: { ...NODE, title: "Cached title", comments: { nodes: [{ id: "k1", body: "hi", user: { name: "Bo" } }] } }, github: [{ repoName: "o/r", kind: "pr", number: 5, title: "The PR", url: "https://github.com/o/r/pull/5", state: "MERGED" }] };
  return mount("linear-view", { props: { identifier: "COR-9" }, over: { exec: async (cmd, args) => (cmd === "python3" ? (args[1] === "get" ? ok(cached) : ok({ ok: true })) : args[0] === "api" ? live() : ok("tok")) } });
};

test("linear-view: offline, the cached copy is shown, says so, and can't be edited", async () => {
  const m = await linearView(() => ({ code: 1, stdout: "", stderr: "no network" }));
  const said = texts(m.render()).join("|");
  assert.match(said, /Cached title/);
  assert.match(said, /this is the copy from .*no network/);
  assert.match(said, /o\/r#5 · merged/);
  herdr.log.exec.length = 0;
  m.view.toggleTaskCheckbox({ id: "u9", getBody: () => "- [ ] old", getParsed: () => null, setBody() { assert.fail("changed"); } }, 3, true, m.cx);
  await flush();
  assert.equal(herdr.log.exec.length, 0);
});

test("linear-view: Linear's answer replaces the copy, and refreshes the cache when it differs", async () => {
  const m = await linearView(() => ok({ data: { issue: { ...NODE, updatedAt: "2026-02-02", comments: { nodes: [] } } } }));
  const said = texts(m.render()).join("|");
  assert.match(said, /Import sheets/);
  assert.doesNotMatch(said, /Cached title|this is the copy/);
  assert.deepEqual(runs("linear-cache"), ["get COR-9", "upsert COR-9"]);
});

test("linear-view: the reload button spins until Linear answers", async () => {
  let held = null, release;
  const live = ok({ data: { issue: { ...NODE, comments: { nodes: [] } } } });
  const m = await linearView(async () => { await held; return live; });
  assert.equal(spins(m.render(), "linv-reload"), false);
  held = new Promise((r) => { release = r; });
  const { notified } = m.cx;
  click(m.render(), "linv-reload", m.cx);
  assert.ok(m.cx.notified > notified, "drawn again at once");
  await flush();
  assert.equal(spins(m.render(), "linv-reload"), true);
  const before = m.cx.notified;
  release();
  await flush();
  assert.ok(m.cx.notified > before, "drawn again when done");
  assert.equal(spins(m.render(), "linv-reload"), false);
});

test("github-view: the sidebar lists the Linear issues of a pull request", async () => {
  const m = await mount("github-view", { props: { kind: "pr", repoName: "o/r", number: 7 } });
  Object.assign(m.view, { pr: { headRefName: "ana/cor-9-x" }, issue: { title: "T", body: "B" }, sidebar: { closingIssues: [{ repoName: "o/r", number: 3 }, { repoName: "o/z", number: 4 }] } });
  herdr.log.exec.length = 0;
  herdr.state.exec = async () => ok({ ok: true, issues: [LINEAR] });
  m.view.loadLinearIssues(m.view.seq, m.cx);
  await flush();
  assert.equal(runs("linear-cache")[0], "links --repo o/r --text ana/cor-9-x\nT\nB --closes 3 7");
  assert.equal(m.view.linearIssues[0].identifier, "COR-9");

  herdr.setShared("hub.settings", { linear: { enabled: false } });
  herdr.log.exec.length = 0;
  m.view.loadLinearIssues(m.view.seq, m.cx);
  await flush();
  assert.equal(herdr.log.exec.length, 0, "not when Linear is off");
});

async function quickOpen(typed) {
  const m = await mount("quick-open", { props: { overlay: "o1" }, over: { exec: async (cmd, args) => (
    cmd === "rg" ? ok("cor-9.md\nsrc/a.js\n") : tool(args) === "linear-cache.py" ? ok({ ok: true, items: [LINEAR] }) : ok({ ok: true, items: [{ kind: "issue", number: 2, title: "GH" }] })) } });
  m.view.input.set_value(typed);
  m.view.input.emit("change", m.cx);
  await m.advance(50);
  return m;
}
const listed = (m) => m.view.activeList().map((i) => i.issue?.identifier ?? i.item?.number ?? i.path);

test("quick-open: an identifier finds the Linear issue, above the files", async () => {
  let m = await quickOpen("cor-9");
  assert.deepEqual(listed(m), ["COR-9", "cor-9.md"]);
  assert.ok(texts(m.render()).includes("Import sheets"));
  m.view.openSelected(m.cx);
  const lastOv = herdr.log.overlays.at(-1);
  assert.equal(lastOv?.mod, "linear-view");
  assert.equal(lastOv?.kind, "dialog");
  assert.equal(lastOv?.props?.identifier, "COR-9");
  m = await quickOpen("cor");
  assert.deepEqual(listed(m), ["cor-9.md"]);
  m = await quickOpen("cor-91");
  assert.deepEqual(listed(m), [], "only the one that was typed");
});

test("quick-open: # searches GitHub, then Linear", async () => {
  assert.deepEqual(listed(await quickOpen("#sheets")), [2, "COR-9"]);
  assert.deepEqual(listed(await quickOpen("#cor-9")), ["COR-9", 2]);
  assert.deepEqual(listed(await quickOpen("#12")), [2]);
  assert.deepEqual(listed(await quickOpen("#label:bug")), [2]);
});
