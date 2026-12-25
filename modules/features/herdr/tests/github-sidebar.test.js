// github-view's sidebar shows a change at once, sends it, and takes it back when GitHub refuses.
import { test } from "node:test";
import assert from "node:assert/strict";
import { flush, mount } from "./support/mount.js";
import { click, spins } from "./support/fake-gpui.js";

const start = () => ({
  issue: { labels: [{ name: "bug", color: "f00", description: "" }] },
  sidebar: {
    nodeId: "N1", assignees: [{ login: "ana", avatarUrl: "" }], locked: false, activeLockReason: "", issueType: { id: "t1", name: "Bug" },
    reviewers: [{ login: "bo", state: "PENDING", isTeam: false }, { login: "cy", state: "APPROVED", isTeam: false }], suggestedReviewers: [{ login: "di" }],
    projects: [{ id: "i1", projectId: "p1", title: "Board", status: "Todo", statusField: { id: "f1", kind: "single_select", value: "Todo", rawValue: "Todo", color: "RED", optionId: "o1" },
      extraFields: [{ id: "f2", kind: "number", value: "1", rawValue: "1" }, { id: "f3", kind: "date", value: "", rawValue: "" }, { id: "f4", kind: "text", value: "a", rawValue: "a" }] }],
    milestone: { number: 1, title: "v1" }, linkedPrs: [{ id: "pr5", number: 5, repoName: "o/r" }], closingIssues: [], viewerSubscription: "SUBSCRIBED",
    issueFields: [{ id: "s1", name: "Size", kind: "text", value: "x" }],
  },
  subIssues: [{ id: "c1", number: 11, state: "CLOSED", repoName: "o/r" }],
  subIssuesSummary: { total: 1, completed: 1, percentCompleted: 0 },
});
const project = { id: "i1", projectId: "p1" };
const field = (id, kind) => ({ id, name: `Field ${id}`, kind });

// name, the edit, what the sidebar shows while it is sent, what `gh` is asked, and the error if it fails
export const EDITS = [
  ["add a label", (v, cx) => v.toggleLabel({ name: "docs" }, cx), (v) => v.issue.labels.length === 2, "labels[]=docs", `Couldn't add label "docs"`],
  ["remove a label", (v, cx) => v.toggleLabel({ name: "Bug" }, cx), (v) => v.issue.labels.length === 0, "issues/7/labels/Bug", `Couldn't remove label "Bug"`],
  ["add an assignee", (v, cx) => v.toggleAssignee({ login: "eve" }, cx), (v) => v.sidebar.assignees.length === 2, "assignees[]=eve", "Couldn't update assignee eve"],
  ["remove an assignee", (v, cx) => v.toggleAssignee({ login: "Ana" }, cx), (v) => v.sidebar.assignees.length === 0, "DELETE", "Couldn't update assignee Ana"],
  ["request a suggested reviewer", (v, cx) => v.toggleReviewer({ login: "di" }, cx), (v) => v.sidebar.reviewers.length === 3 && !v.sidebar.suggestedReviewers.length, "reviewers[]=di", "Couldn't request reviewer di"],
  ["ask a reviewer again", (v, cx) => v.toggleReviewer({ login: "cy" }, cx), (v) => v.sidebar.reviewers[1].state === "PENDING", "POST", "Couldn't request reviewer cy"],
  ["drop a pending reviewer", (v, cx) => v.toggleReviewer({ login: "bo" }, cx), (v) => v.sidebar.reviewers.length === 1, "DELETE", "Couldn't remove reviewer bo"],
  ["add to a project", (v, cx) => v.toggleProject({ id: "p2", title: "Two" }, cx), (v) => v.sidebar.projects.length === 2, "contentId=N1", `Couldn't add to project "Two"`],
  ["remove from a project", (v, cx) => v.toggleProject({ id: "p1", title: "Board" }, cx), (v) => !v.sidebar.projects.length, "itemId=i1", `Couldn't remove from project "Board"`],
  ["set the milestone", (v, cx) => v.selectMilestone({ number: 2, title: "v2" }, cx), (v) => v.sidebar.milestone.number === 2, `{"milestone":2}`, "Couldn't update milestone"],
  ["clear the milestone", (v, cx) => v.selectMilestone(null, cx), (v) => v.sidebar.milestone === null, `{"milestone":null}`, "Couldn't update milestone"],
  ["link a pull request", (v, cx) => v.toggleDevelopmentLink({ id: "pr6", number: 6, repoName: "o/r" }, false, cx), (v) => v.sidebar.linkedPrs.length === 2, "prId=pr6", "Couldn't link #6"],
  ["unlink a pull request", (v, cx) => v.toggleDevelopmentLink({ id: "pr5", number: 5, repoName: "o/r" }, false, cx), (v) => !v.sidebar.linkedPrs.length, "issueId=N1", "Couldn't unlink #5"],
  ["link an issue from a pull request", (v, cx) => v.toggleDevelopmentLink({ id: "is9", number: 9, repoName: "o/r" }, true, cx), (v) => v.sidebar.closingIssues.length === 1, "prId=N1", "Couldn't link #9"],
  ["lock with a reason", (v, cx) => v.toggleLockConversation("SPAM", cx), (v) => v.sidebar.locked && v.sidebar.activeLockReason === "SPAM", "reason=SPAM", "Couldn't lock conversation"],
  ["lock", (v, cx) => v.toggleLockConversation("", cx), (v) => v.sidebar.locked, "lockLockable", "Couldn't lock conversation"],
  ["unsubscribe", (v, cx) => v.toggleSubscription(cx), (v) => v.sidebar.viewerSubscription === "UNSUBSCRIBED", "state=UNSUBSCRIBED", "Couldn't update notification subscription"],
  ["change the issue type", (v, cx) => v.setIssueType({ id: "t2", name: "Task" }, cx), (v) => v.sidebar.issueType.id === "t2", `"issueTypeId":"t2"`, "Couldn't update issue type"],
  ["clear the issue type", (v, cx) => v.setIssueType({ id: "t1" }, cx), (v) => v.sidebar.issueType === null, `"issueTypeId":null`, "Couldn't update issue type"],
  ["set an issue field", (v, cx) => v.setIssueField(field("s2", "number"), "3", cx), (v) => v.sidebar.issueFields.length === 2, `"numberValue":3`, "Couldn't update Field s2"],
  ["clear an issue field", (v, cx) => v.setIssueField(field("s1", "text"), null, cx), (v) => !v.sidebar.issueFields.length, `"delete":true`, "Couldn't update Field s1"],
  ["pick a project status", (v, cx) => v.setProjectField(project, field("f1"), { id: "o2", name: "Done", color: "GREEN" }, cx), (v) => v.sidebar.projects[0].status === "Done", `"singleSelectOptionId":"o2"`, "Couldn't update Field f1"],
  ["unpick a project status", (v, cx) => v.setProjectField(project, field("f1"), { id: "o1", name: "Todo" }, cx), (v) => v.sidebar.projects[0].status === "", "clearProjectV2ItemFieldValue", "Couldn't update Field f1"],
  ["set a project number", (v, cx) => v.setProjectField(project, field("f2"), "8", cx), (v) => v.sidebar.projects[0].extraFields[0].value === "8", `"number":8`, "Couldn't update Field f2"],
  ["set a project date", (v, cx) => v.setProjectField(project, field("f3"), "2026-05-04", cx), (v) => v.sidebar.projects[0].extraFields[1].rawValue === "2026-05-04", `"date":"2026-05-04"`, "Couldn't update Field f3"],
  ["clear a project text", (v, cx) => v.setProjectField(project, field("f4"), "", cx), (v) => v.sidebar.projects[0].extraFields[2].value === "", "clearProjectV2ItemFieldValue", "Couldn't update Field f4"],
  ["link a sub-issue", (v, cx) => v.addExistingSubIssue({ id: "c2", number: 12, repoName: "o/r" }, cx), (v) => v.subIssuesSummary.total === 2 && v.subIssuesSummary.completed === 1, `"subIssueId":"c2"`, "Couldn't link sub-issue #12"],
  ["unlink a sub-issue", (v, cx) => v.removeSubIssue({ id: "c1", number: 11 }, cx), (v) => v.subIssuesSummary.total === 0, `"subIssueId":"c1"`, "Couldn't remove sub-issue #11"],
];
const shown = (v) => JSON.parse(JSON.stringify({ issue: v.issue, sidebar: v.sidebar, subIssues: v.subIssues, subIssuesSummary: v.subIssuesSummary }));

export async function open(answer) {
  const m = await mount("github-view", { props: { kind: "issue", repoName: "o/r", number: 7 } });
  Object.assign(m.view, start(), { repoId: "R1" });
  const herdr = await import("herdr");
  herdr.log.exec.length = 0;
  let release;
  const held = new Promise((r) => { release = r; });
  herdr.state.exec = async () => { await held; return answer(); };
  return { ...m, herdr, async answered() { release(); await flush(); } };
}

for (const [name, edit, changed, asked, error] of EDITS) {
  test(`github-view: ${name}`, async () => {
    const m = await open(() => ({ code: 0, stdout: "{}", stderr: "" }));
    edit(m.view, m.cx);
    await flush();
    assert.ok(changed(m.view), "shown before GitHub answers");
    assert.equal(m.herdr.log.exec.length, 1);
    assert.ok(m.herdr.log.exec[0][1].join(" ").includes(asked), m.herdr.log.exec[0][1].join(" "));
    edit(m.view, m.cx);
    await flush();
    assert.equal(m.herdr.log.exec.length, 1, "not sent twice while it is under way");
    await m.answered();
    assert.ok(changed(m.view), "kept");
    assert.equal(m.view.pickerBusy.size, 0);
    assert.equal(m.view.taskError ?? null, null);
  });

  test(`github-view: ${name}, refused`, async () => {
    const m = await open(() => ({ code: 1, stdout: "", stderr: "no access\nmore" }));
    const before = shown(m.view);
    edit(m.view, m.cx);
    await m.answered();
    assert.deepEqual(shown(m.view), before, "taken back");
    assert.equal(m.view.pickerBusy.size, 0);
    assert.ok(m.view.taskError.startsWith(error), m.view.taskError);
    await m.advance(4500);
    assert.equal(m.view.taskError, null);
  });

  test(`github-view: ${name}, answered after another issue was opened`, async () => {
    const m = await open(() => ({ code: 1, stdout: "", stderr: "late" }));
    edit(m.view, m.cx);
    await flush();
    m.view.seq++;
    await m.answered();
    assert.ok(changed(m.view));
    assert.equal(m.view.taskError ?? null, null);
  });
}

test("github-view: an error inside a GraphQL answer counts as refused", async () => {
  const m = await open(() => ({ code: 0, stdout: JSON.stringify({ errors: [{ message: "Type is off" }] }), stderr: "" }));
  m.view.setIssueType({ id: "t2", name: "Task" }, m.cx);
  await m.answered();
  assert.equal(m.view.sidebar.issueType.id, "t1");
  assert.equal(m.view.taskError, "Couldn't update issue type: Type is off");
});

test("github-view: the ids and types GitHub answers with are kept", async () => {
  let m = await open(() => ({ code: 0, stdout: JSON.stringify({ data: { addProjectV2ItemById: { item: { id: "i2" } } } }), stderr: "" }));
  m.view.toggleProject({ id: "p2", title: "Two" }, m.cx);
  await m.answered();
  assert.equal(m.view.sidebar.projects[1].id, "i2");
  m = await open(() => ({ code: 0, stdout: JSON.stringify({ data: { addSubIssue: { subIssue: { issueType: { name: "Task", color: "blue" } } } } }), stderr: "" }));
  m.view.addExistingSubIssue({ id: "c2", number: 12, repoName: "o/r" }, m.cx);
  await m.answered();
  assert.deepEqual(m.view.subIssues[1].issueType, { name: "Task", color: "BLUE" });
});

test("github-view: a new sub-issue appears once GitHub made it", async () => {
  let m = await open(() => ({ code: 0, stdout: JSON.stringify({ data: { createIssue: { issue: { id: "c3", number: 13, title: "New", state: "OPEN", url: "u" } } } }), stderr: "" }));
  m.view.createSubIssue(" New ", " text ", "t1", m.cx);
  await flush();
  assert.equal(m.view.subIssues.length, 1);
  assert.deepEqual(JSON.parse(m.herdr.log.exec[0][1][3]).variables.input, { repositoryId: "R1", title: "New", parentIssueId: "N1", body: "text", issueTypeId: "t1" });
  await m.answered();
  assert.deepEqual([m.view.subIssues[1].number, m.view.subIssues[1].repoName, m.view.subIssuesSummary], [13, "o/r", { total: 2, completed: 1, percentCompleted: 0 }]);
  m = await open(() => ({ code: 0, stdout: "{}", stderr: "" }));
  m.view.createSubIssue("New", "", "", m.cx);
  await m.answered();
  assert.equal(m.view.subIssues.length, 1);
  assert.equal(m.view.taskError, "Couldn't create sub-issue: permission denied");
});

test("github-view: the reload button spins from the press until GitHub answers", async () => {
  const m = await open(() => ({ code: 1, stdout: "", stderr: "offline" }));
  Object.assign(m.view, { sidebar: null, subIssues: [] }); // the made-up ones lack what drawing needs
  assert.equal(spins(m.render(), "ghv-reload"), false);
  const { notified } = m.cx;
  click(m.render(), "ghv-reload", m.cx);
  assert.ok(m.cx.notified > notified, "drawn again at once");
  assert.equal(spins(m.render(), "ghv-reload"), true);
  await m.answered();
  assert.equal(spins(m.render(), "ghv-reload"), false);
});
