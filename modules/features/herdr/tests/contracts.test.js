// What the mods share through lib/: edits made on GitHub, pins, the `gh` runner, the layout's panels, a dragged pane, agents.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as herdr from "herdr";
import { hubLayout, mount, setup } from "./support/mount.js";
import { applyLinkedMutation, isPinned, mutationReader, publishMutation, readPins, togglePin, updatePins } from "../lib/github-store.js";
import { execGh, ghError } from "../lib/gh-client.js";
import { PANEL_IDS, findNode } from "../lib/layout-feed.js";
import { endPaneDrag, paneDrag, startPaneDrag } from "../lib/pane-drag.js";
import { loadAgentConfig, preferredAgent, resolveAgentSelection } from "../lib/agent-launcher.js";
import { parseStatus } from "../lib/git.js";
import { issueOfBranches, linkOf } from "../lib/linear-cache.js";
import { dismissFinished, inboxOf } from "../lib/inbox.js";

test("mutations: each reader gets every edit once, whoever else reads", () => {
  setup();
  publishMutation({ repoName: "o/r", number: 1 });
  const a = mutationReader(), b = mutationReader();
  assert.deepEqual(a(), [], "nothing from before it began");
  publishMutation({ repoName: "o/r", number: 2 });
  publishMutation({ repoName: "o/r", numbers: [3, "3", 0, NaN, 4], kind: "pr", state: "MERGED" });
  assert.deepEqual(a().map((m) => m.numbers), [[2], [3, 4]], "two in the same millisecond");
  assert.deepEqual(a(), []);
  assert.equal(b().length, 2);
  for (let i = 1; i <= 60; i++) publishMutation({ repoName: "o/r", number: i });
  assert.equal(a().length, 50, "a reader that fell behind gets all that is left");
  assert.equal(publishMutation({ repoName: "o/r", number: null }), null);
  assert.equal(publishMutation({ number: 1 }), null);
});

test("mutations: only the linked pull requests that changed are touched", () => {
  const issue = { linkedPrs: [{ number: 5, state: "OPEN" }, { number: 6, state: "OPEN" }] };
  assert.equal(applyLinkedMutation(issue, { numbers: [9], state: "MERGED" }), issue);
  assert.deepEqual(applyLinkedMutation(issue, { numbers: [5], state: "MERGED" }).linkedPrs.map((p) => p.state), ["MERGED", "OPEN"]);
});

test("pins: kept per repository, and brought up to date by an edit", () => {
  setup();
  togglePin("O/R", "pr", { number: 7, title: "A", ci: "fail" });
  togglePin("o/r", "issue", { number: 7, title: "B", linkedPrs: [{ number: 7, state: "OPEN" }] });
  assert.ok(isPinned(readPins(), "o/r", "pr", 7) && isPinned(readPins(), "O/r", "issue", "7"));
  updatePins({ repoName: "o/R", kind: "pr", numbers: [7], state: "MERGED" });
  const [pr, issue] = readPins()["o/r"];
  assert.deepEqual([pr.state, pr.ci, issue.state, issue.linkedPrs[0].state], ["MERGED", "fail", "OPEN", "MERGED"]);
  updatePins({ repoName: "o/r", numbers: [7] });
  assert.deepEqual(readPins()["o/r"], [pr, issue], "an edit that says nothing new changes nothing");
  togglePin("o/r", "pr", { number: 7 });
  togglePin("o/r", "issue", { number: 7 });
  assert.deepEqual(readPins(), {});
});

test("github-view: a pin keeps the checks and the linked pull requests", async () => {
  let m = await mount("github-view", { props: { kind: "pr", repoName: "o/r", number: 7 } });
  Object.assign(m.view, { issue: { title: "T" }, pr: { state: "OPEN", statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE", name: "ci" }] } });
  m.view.togglePin(true, m.cx);
  assert.equal(readPins()["o/r"][0].ci, "fail");
  m = await mount("github-view", { props: { kind: "issue", repoName: "o/r", number: 8 } });
  Object.assign(m.view, { issue: { title: "T", state: "open" }, sidebar: { linkedPrs: [{ number: 9, title: "P", state: "OPEN", isDraft: true, url: "u" }] } });
  m.view.togglePin(false, m.cx);
  assert.deepEqual(readPins()["o/r"][0].linkedPrs, [{ number: 9, title: "P", state: "OPEN", draft: true, url: "u" }]);
});

test("execGh: a read is tried again after a gateway error, a write never is", async () => {
  setup();
  const bad = { code: 1, stdout: "", stderr: "HTTP 502: Bad Gateway" };
  const runs = async (args, opts) => { herdr.log.exec.length = 0; const r = await execGh(args, opts); return [herdr.log.exec.length, r.code]; };
  herdr.state.exec = async () => (herdr.log.exec.length > 1 ? { code: 0, stdout: "ok", stderr: "" } : bad);
  assert.deepEqual(await runs(["api", "x"]), [2, 0]);
  assert.deepEqual(await runs(["pr", "merge"], { write: true }), [1, 1]);
  assert.deepEqual(await runs(["api", "x", "--input", "-"], { input: { a: 1 } }), [1, 1]);
  herdr.state.exec = async () => { throw new Error("no gh"); };
  assert.equal((await execGh(["x"])).stderr, "no gh");
  assert.equal(ghError({ code: 0, stdout: "{}" }), null);
  assert.equal(ghError({ code: 0, stdout: '{"errors":[{"message":"Nope\\nmore"}]}' }), "Nope");
  assert.equal(ghError({ code: 1, stdout: "", stderr: "" }, "Failed"), "Failed");
});

test("the panels the mods know are the ones in the layout", () => {
  assert.deepEqual(findNode(hubLayout, "panel-body").children.map((c) => c.id).sort(), [...PANEL_IDS].sort());
});

test("a dragged pane is ended only by its own drag, and does not last for ever", () => {
  setup();
  const drag = { pane: "p1", terminal: "t1", startedAt: Date.now() };
  startPaneDrag(drag);
  endPaneDrag({ pane: "p2" });
  endPaneDrag({ pane: "p1", startedAt: drag.startedAt - 1 });
  assert.equal(paneDrag().pane, "p1");
  endPaneDrag(drag);
  assert.equal(paneDrag(), null);
  startPaneDrag({ ...drag, startedAt: Date.now() - 31_000 });
  assert.equal(paneDrag(), null);
});

test("agents: the one last started is preferred, with the model chosen for it", () => {
  setup();
  const list = [{ key: "grok", run: ["grok"] }, { key: "claude", run: ["claude"] }];
  assert.equal(preferredAgent(list).key, "claude");
  assert.equal(preferredAgent([]), null);
  herdr.setShared("hub.ghView.agentConfig", { agent: "grok", models: { grok: { id: "g1" } }, efforts: { grok: "high" } });
  const chosen = preferredAgent(list);
  assert.deepEqual(resolveAgentSelection(chosen, loadAgentConfig()).argv, ["grok", "--model", "g1", "--effort", "high"]);
});

test("github-view: the agent popup asked for at its old place opens where it is now", async () => {
  // herdr-perf, in a repository of its own, opens it this way.
  const launch = { space: "sp0", name: "x", folder: "/f", task: "do" };
  const agents = [{ key: "claude", name: "Claude Code", run: ["claude"] }];
  await mount("github-view", { props: { overlay: "old", role: "agent-action-menu", menuTitle: "Fix with…", actionLabel: "Go", agents, selectedKey: "claude", launch, parentOverlay: "dlg" } });
  const [opened] = herdr.log.overlays;
  assert.equal(opened.mod, "agent-picker");
  assert.deepEqual([opened.props.menuTitle, opened.props.actionLabel, opened.props.launch, opened.props.parentOverlay], ["Fix with…", "Go", launch, "dlg"]);
  assert.deepEqual(herdr.log.closedOverlays, ["old"]);
});

test("git status: a rename has both its names", () => {
  assert.deepEqual(parseStatus("R  new.js\0old.js\0 M a b.js\0?? c\0"), [
    { xy: "R ", path: "new.js", from: "old.js" }, { xy: " M", path: "a b.js", from: null }, { xy: "??", path: "c", from: null },
  ]);
});

test("Linear: an issue and the branch it is worked on, both ways", () => {
  const issues = [{ identifier: "SEP-5", branchName: "ana/sep-5-x" }, { identifier: "SEP-57", branchName: "ana/sep-57-y" }, { title: "none" }];
  assert.equal(issueOfBranches([null, "ANA/sep-57-y"], issues), "SEP-57", "Linear's own name for the branch comes first");
  assert.equal(issueOfBranches(["main"], issues), null);
  const spaces = [{ id: "s", tabs: [{ id: "t" }] }];
  assert.equal(linkOf(issues[1], [{ tab: "t", branch: "fix/SEP-57" }], spaces).tab.id, "t");
  assert.equal(linkOf({}, [{ tab: "t", branch: "main" }], spaces), null);
});

test("inbox: what needs you, without the finished agents you dismissed", () => {
  setup();
  const agents = [{ address: "a", status: "blocked", since: 1 }, { address: "b", status: "done", since: 2 }, { address: "c", status: "working", since: 3 }];
  const { blocked, done, ci, reviews } = inboxOf(agents, { prs: [{ ci: "fail" }, { ci: "pass" }], reviews: [{}] });
  assert.deepEqual([blocked.length, done.length, ci.length, reviews.length], [1, 1, 1, 1]);
  dismissFinished("b", agents);
  assert.equal(inboxOf(agents, null).done.length, 0);
  assert.equal(inboxOf([{ ...agents[1], since: 9 }], null).done.length, 1, "it finished again");
});
