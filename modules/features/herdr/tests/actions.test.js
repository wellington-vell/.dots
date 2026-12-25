// What buttons and commands do once clicked: the program they run, and what is left on screen after it answers.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as herdr from "herdr";
import { flush, mount } from "./support/mount.js";
import { workspace } from "./support/fixture.js";
import { byId, called, click as clickId, spins, texts, walk } from "./support/fake-gpui.js";
import { buildFileTree, flattenFileTree, ancestorDirPaths, formatRenameFrom } from "../config/mods/github-view/file-tree.js";
import { buildSearchQuery } from "../config/mods/github-panel/filter.js";
import { parseAgyModels } from "../lib/agent-launcher.js";
import { clearGhPrefetchCache, getFreshPrefetch } from "../lib/gh-prefetch.js";
import { ghTabs, openGhTab } from "../lib/issue-tabs.js";
import { formatLatexMath } from "../lib/rich/diagrams.js";
import { parseInline } from "../lib/rich/markdown.js";
import { parseRichBody } from "../lib/rich/media.js";

const ran = () => herdr.log.exec.map(([cmd, args]) => [cmd, ...args].join(" "));
const PR = { kind: "pr", repoName: "o/r", repo: "/src/r", number: 7, title: "Fix it" };

async function pullRequest(answer) {
  const m = await mount("github-view", { props: PR });
  const v = m.view;
  Object.assign(v, { pr: { isDraft: true, headRefName: "fix/a b", baseRefName: "main", changedFiles: 2, additions: 3, deletions: 1 }, issue: { title: "Fix it", labels: [{ name: "bug" }] }, prMeta: { id: "P1", headRefOid: "abc" } });
  v.loads = 0;
  v.load = () => { v.loads++; };
  herdr.log.exec.length = 0;
  herdr.state.exec = async () => answer;
  return m;
}
// name, the click, the flag it holds while running, the command, what it says without a reason
const BRANCH = [
  ["mark ready", (v, cx) => v.markReadyForReview(cx), "markingReady", "gh pr ready 7 --repo o/r", "Couldn't mark PR ready for review"],
  ["update the branch", (v, cx) => v.updatePrBranch(cx), "updatingBranch", "gh pr update-branch 7 --repo o/r", "Couldn't update branch"],
  ["revert", (v, cx) => v.revertPullRequest(cx), "reverting", "revertPullRequest(input", "Could not create revert pull request"],
  ["restore the branch", (v, cx) => v.restoreHeadBranch("fix/a b", cx), "branchBusy", "gh api -X POST repos/o/r/git/refs -f ref=refs/heads/fix/a b -f sha=abc", "Could not restore branch fix/a b"],
  ["delete the branch", (v, cx) => v.deleteHeadBranch("fix/a b", cx), "branchBusy", "gh api -X DELETE repos/o/r/git/refs/heads/fix/a%20b", "Could not delete branch fix/a b"],
];
for (const [name, click, flag, command, fallback] of BRANCH) test(`github-view: ${name}`, async () => {
  const good = { code: 0, stdout: JSON.stringify({ data: { revertPullRequest: { revertPullRequest: { number: 8, title: "Revert it", url: "u" } } } }), stderr: "" };
  let m = await pullRequest(good);
  m.view.mergeError = "old";
  click(m.view, m.cx);
  assert.ok(m.view[flag]);
  assert.equal(m.view.mergeError, null);
  click(m.view, m.cx);
  await flush();
  assert.equal(ran().length, 1);
  assert.ok(ran()[0].includes(command), ran()[0]);
  assert.ok(!m.view[flag]);
  assert.equal(m.view.loads, 1);
  assert.ok(herdr.log.setShared.includes("hub.github.request"));
  assert.equal(herdr.state.shared["hub.github.mutations"]?.at(-1)?.draft, name === "mark ready" ? false : undefined);
  assert.equal(herdr.log.overlays.filter((o) => o.mod === "github-view" && o.kind === "dialog").length, name === "revert" ? 1 : 0);
  assert.equal(herdr.log.run.filter(([c]) => c.startsWith("tab.")).length, 0);

  for (const [answer, says] of [[{ code: 1, stdout: "", stderr: "not allowed\nmore" }, "not allowed"], [{ code: 1, stdout: "", stderr: "" }, fallback]]) {
    m = await pullRequest(answer);
    click(m.view, m.cx);
    await flush();
    assert.equal(m.view.mergeError, says);
    assert.ok(!m.view[flag]);
    assert.equal(m.view.loads, 0);
  }
  m = await pullRequest(good);
  click(m.view, m.cx);
  m.view.seq++;
  await flush();
  assert.equal(m.view.loads, 0);
});

test("github-view: a branch error is told in GitHub's own words", async () => {
  const m = await pullRequest({ code: 1, stdout: JSON.stringify({ message: "Reference already exists" }), stderr: "gh: HTTP 422" });
  m.view.restoreHeadBranch("x", m.cx);
  await flush();
  assert.equal(m.view.mergeError, "Reference already exists");
});

test("github-view: what an agent is asked to do names the issue or pull request", async () => {
  const m = await pullRequest({ code: 0, stdout: "", stderr: "" });
  const v = m.view;
  const space = herdr.spaces().find((s) => s.active).id;
  const conflict = v.buildAgentActionLaunchSpec("conflict"), review = v.buildAgentActionLaunchSpec("review"), issue = v.buildAgentActionLaunchSpec("issue");
  assert.deepEqual([conflict, review, issue].map((l) => [l.space, l.name, l.folder]), [[space, "resolve #7", "/src/r"], [space, "review #7", "/src/r"], [space, "issue #7", "/src/r"]]);
  assert.ok(conflict.task.startsWith(`Resolve the merge conflicts on PR #7 in o/r ("Fix it") (https://github.com/o/r/pull/7). Head branch: fix/a b, base branch: main.`), conflict.task);
  assert.ok(review.task.startsWith(`Perform a thorough code review of PR #7 in o/r ("Fix it") (https://github.com/o/r/pull/7). Head branch: fix/a b, base branch: main. Diff summary: 2 files changed (+3 / -1).`), review.task);
  assert.ok(issue.task.startsWith(`Work on GitHub issue #7 in o/r ("Fix it") (https://github.com/o/r/issues/7). Labels: bug.`), issue.task);
});

const find = (el, id) => {
  if (!el?.$) return null;
  if (el.$.calls.some(([c, a]) => c === "id" && a[0] === id)) return el;
  for (const child of el.$.children) { const hit = find(child, id); if (hit) return hit; }
  return null;
};
const click = (el, id) => find(el, id).$.calls.find(([c]) => c === "on_click")[1][0]();

test("rebuilding NixOS opens the same tab from the pull request, the command and the space menu", async () => {
  const tabs = () => herdr.log.run.filter(([c]) => c === "tab.new").map(([, a]) => a);
  let m = await mount("github-view", { props: { ...PR, repo: "/home/me/.dots/", repoName: "me/.dots" } });
  Object.assign(m.view, { pr: { state: "MERGED", headRefName: "x", baseRefName: "main" }, issue: { title: "T", state: "closed" }, loading: false });
  click(m.render(), "ghv-mb-rebuild");
  const [first] = tabs();
  assert.equal(first.name, "NixOS Rebuild");
  assert.equal(first.folder, "/home/me/.dots");
  assert.ok(!("space" in first));
  assert.ok(first.argv[2].includes("git pull --ff-only && sudo nixos-rebuild switch"));
  const spaces = [{ id: "s9", name: ".dots", folder: "/home/me/.dots", tabs: [], active: true }];
  m = await mount("status-bar", { over: { spaces } });
  herdr.state.commands.shift()("nixos-rebuild");
  await flush();
  assert.deepEqual(tabs(), [{ ...first, space: "s9" }]);
  const { SpaceContextMenu } = await import("../config/mods/space-list/picker.js");
  herdr.log.run.length = 0;
  const menu = Object.assign(Object.create(SpaceContextMenu.prototype), { spaceId: "s9", spaceName: ".dots", folder: "/home/me/.dots", machine: null, dismiss() {} });
  click(menu.render(), "sm-rebuild");
  assert.deepEqual(tabs(), [{ ...first, space: "s9" }]);
});

test("chat-bar: an answer shows as sent, and is taken back when it does not arrive", async () => {
  const m = await mount("chat-bar"), v = m.view;
  const a = { address: "t1", status: "blocked" };
  let answer = { code: 0, stdout: "", stderr: "" };
  herdr.state.exec = async (_cmd, args) => (args[0] === "read" ? { code: 1, stdout: "", stderr: "" } : answer);
  herdr.log.exec.length = 0;
  v.send(a, ["keys", "t1", "1"], "Yes", m.cx);
  assert.equal(v.screens.t1.sent, "Yes");
  await flush();
  assert.ok(ran().includes("hc keys t1 1"));
  assert.equal(v.screens.t1.sent, "Yes");
  v.sendWriteIn(a, { key: "3" }, "hello", m.cx, { submitOpt: { key: "4" } });
  assert.equal(v.screens.t1.sent, `"hello"`);
  await flush();
  for (let i = 0; i < 4; i++) await m.advance(200);
  assert.deepEqual(ran().filter((c) => !c.includes("read")).slice(-3), ["hc keys t1 3", "hc send --force -- t1 hello", "hc keys t1 4"]);
  answer = { code: 1, stdout: "", stderr: "gone" };
  v.send(a, ["keys", "t1", "1"], "Yes", m.cx);
  await flush();
  assert.equal(v.screens.t1.sent, null);
  v.sendWriteIn(a, { key: "3" }, "hello", m.cx);
  await flush();
  assert.equal(v.screens.t1.sent, null);
});

test("changes-panel: stashing passes the message and opens the stash list", async () => {
  const m = await mount("changes-panel"), v = m.view;
  let args;
  Object.assign(v, { root: "/src/r", busy: false, staged: [{ path: "a" }], unstaged: [{ path: "b" }], runGitAction: (list) => { args = list; } });
  const stash = (fn, message) => { v.message = message; v.collapsed.stashes = true; v.closingSections.add("stashes"); fn(); assert.equal(v.collapsed.stashes, false); assert.ok(!v.closingSections.has("stashes")); return args; };
  assert.deepEqual(stash(() => v.stashPush(false, m.cx), ""), [["stash", "push"]]);
  assert.deepEqual(stash(() => v.stashPush(true, m.cx), " wip "), [["stash", "push", "-u", "-m", "wip"]]);
  assert.deepEqual(stash(() => v.stashStaged(m.cx), "wip"), [["stash", "push", "--staged", "-m", "wip"]]);
  assert.deepEqual(stash(() => v.stashFile({ path: "n", from: "o" }, m.cx), "wip"), [["stash", "push", "-u", "-m", "wip", "--", "n", "o"]]);
  args = null;
  v.staged = [];
  v.stashStaged(m.cx);
  v.busy = true;
  v.stashPush(true, m.cx);
  v.stashFile({ path: "n" }, m.cx);
  assert.equal(args, null);
});

for (const bare of [false, true]) test(`changes-panel: a stash dropped in a terminal leaves the list${bare ? " of a bare hub" : ""}`, async () => {
  let stashes = ["one", "two"];
  const ok = (stdout) => ({ code: 0, stdout, stderr: "" });
  const exec = async (cmd, args) => {
    if (cmd !== "git") return { code: 1, stdout: "", stderr: "" };
    if (args.includes("--show-toplevel")) return bare ? { code: 128, stdout: "", stderr: "fatal: this operation must be run in a work tree" } : ok("/src/r\n");
    if (args.includes("--git-common-dir")) return ok("/src/r/.bare\n");
    if (args.includes("status")) return ok(`# branch.oid ${"a".repeat(40)}\0# branch.head main\0${args.includes("--show-stash") && stashes.length ? `# stash ${stashes.length}\0` : ""}`);
    if (args.includes("stash")) return ok(stashes.map((s, i) => [`stash@{${i}}`, `On main: ${s}`, s, s, "now", "me"].join("\x1f")).join("\n"));
    if (args.includes("log")) return ok(["a".repeat(40), "aaaaaaa", "", "", "1", "me", "now", "2026-01-01", "first"].join("\x1f"));
    return ok("");
  };
  const m = await mount("changes-panel", { over: { exec } }), v = m.view;
  v.collapsed.stashes = false;
  v.refresh(m.cx, true);
  await flush();
  assert.equal(v.isBare, bare);
  assert.deepEqual(v.extra.stashes.map((s) => s.fullHash), ["one", "two"]);
  for (const left of [["two"], []]) {
    stashes = left;
    v.refresh(m.cx);
    await flush();
    assert.deepEqual(v.extra.stashes.map((s) => s.fullHash), left);
  }
});

test("quick-open and search-panel: a bare hub is searched in its branch's worktree, a worktree in itself", async () => {
  const at = (cwd, bare) => ({
    spaces: [{ id: "s1", name: "x", folder: cwd, active: true, tabs: [] }], panes: [], focused: null, shared: {},
    exec: async (cmd, args) => {
      const ok = (stdout) => ({ code: 0, stdout, stderr: "" });
      if (cmd === "rg") return args.includes("--files") ? ok("src/a.js\n")
        : ok(JSON.stringify({ type: "match", data: { path: { text: "./src/a.js" }, lines: { text: "needle\n" }, line_number: 3, submatches: [{ start: 0, end: 6 }] } }));
      if (cmd !== "git") return ok("");
      if (args.includes("--show-toplevel")) return bare ? { code: 128, stdout: "", stderr: "fatal: this operation must be run in a work tree" } : ok(`${cwd}\n`);
      if (args.includes("--git-dir")) return ok(`${cwd}/.git\n${cwd}/.git\n`);
      if (args.includes("--git-common-dir")) return ok(`${cwd}/.git\n`);
      if (args.includes("symbolic-ref")) return ok("main\n");
      if (args.includes("worktree")) return ok(`worktree ${cwd}\nbare\n\nworktree ${cwd}/wt/x\nbranch refs/heads/x\n\nworktree ${cwd}/main\nbranch refs/heads/main\n`);
      return ok("");
    },
  });
  for (const [cwd, bare, root, label] of [["/hubs/one", true, "/hubs/one/main", "one/main"], ["/hubs/plain", false, "/hubs/plain", "plain"]]) {
    const rgAt = () => herdr.log.exec.filter(([c]) => c === "rg").map(([, , o]) => o.cwd);
    const qo = await mount("quick-open", { props: { overlay: "o1" }, over: at(cwd, bare) });
    await flush();
    assert.deepEqual(rgAt(), [root]);
    assert.ok(JSON.stringify(texts(qo.render())).includes(label), label);
    qo.view.openSelected(qo.cx);
    await flush();
    const opened = herdr.log.overlays.at(-1);
    assert.deepEqual([opened.mod, opened.props.root, opened.props.path], ["file-view", root, "src/a.js"]);

    const sp = await mount("search-panel", { over: at(cwd, bare) });
    sp.render();
    sp.view.query = "needle";
    sp.view.runSearch(sp.cx);
    await flush();
    assert.deepEqual(rgAt(), [root]);
    assert.equal(sp.view.root, root, "matches open from where they were found");
    assert.equal(sp.view.files.length, 1);
    sp.render();
    assert.equal(sp.view.root, root, "a redraw keeps it");
  }
});

test("quick-open: typing on finds what a fresh search would, and so does going back", async () => {
  const m = await mount("quick-open", { props: { overlay: "o1" } }), v = m.view;
  await flush();
  v.allFiles = ["src/study.js", "src/Study/form.js", "src/steady.js", "docs/usage.md", "s/t/u.txt"];
  const search = (q) => { v.rawQuery = q; v.recompute(); return v.filtered.map((f) => f.path); };
  for (const q of ["s", "st", "stu", "STUD", "stud:12", "study", "st", "", "us", "u"]) {
    const typed = search(q);
    v.matched = null;
    assert.deepEqual(typed, search(q), q);
  }
  search("stu");
  v.allFiles = ["stuff.js"];
  assert.deepEqual(search("stuf"), ["stuff.js"], "a new list is searched whole");
});

test("search-panel: an emptied search clears its results", async () => {
  const m = await mount("search-panel"), v = m.view;
  for (const clear of [() => v.scheduleSearch(m.cx), () => v.runSearch(m.cx)]) {
    Object.assign(v, { query: " ", files: [{}], totalMatches: 3, truncated: true, loading: true, error: "x" });
    const seq = v.seq;
    clear();
    assert.deepEqual([v.files, v.totalMatches, v.truncated, v.loading, v.error, v.seq], [[], 0, false, false, null, seq + 1]);
  }
});

test("latex: fractions, roots and text become plain characters", () => {
  for (const [tex, plain] of [["\\frac{a}{b}", "a/b"], ["\\frac {a} {b}", "a/b"], ["\\sqrt{x} + \\sqrt[3]{y}", "√(x) + ³√(y)"], ["\\text{if } x \\leq 2", "if x ≤ 2"], ["\\frac{\\sqrt{a}}{b+c}", "√(a)/(b+c)"], ["\\fracx \\frac{a} \\sqrtx", "\\fracx \\frac{a} \\sqrtx"]])
    assert.equal(formatLatexMath(tex), plain);
});

test("markdown: emphasis needs a matching end outside code", () => {
  const styled = (s) => parseInline(s).filter((t) => t.italic || t.bold || t.strike).map((t) => [t.text, t.bold ? "b" : t.strike ? "s" : "i"]);
  assert.deepEqual(styled("a *b* ~c~ ~~d~~ **e** _f_ __g__"), [["b", "i"], ["c", "s"], ["d", "s"], ["e", "b"], ["f", "i"], ["g", "b"]]);
  assert.deepEqual(styled("2 * 3 * 4, a~b, snake_case_name, *open"), []);
  assert.equal(parseInline("*a `*` b*").every((t) => t.italic), true);
});

test("markdown: github refs match issues, commits and mentions without false positives", () => {
  const ctx = { repoName: "org/app", number: 12, state: "OPEN", isDraft: false };
  const refs = (s) => parseInline(s, ctx)
    .filter((t) => t.kind === "link" || t.kind === "mention")
    .map((t) => [t.kind, t.label ?? t.text, t.url]);
  assert.deepEqual(refs("see #12, GH-45, web#9, x/y#3, abcdef1, x/y@abcdef123, @alice and @org/team"), [
    ["link", "#12", "https://github.com/org/app/issues/12"],
    ["link", "GH-45", "https://github.com/org/app/issues/45"],
    ["link", "web#9", "https://github.com/org/web/issues/9"],
    ["link", "x/y#3", "https://github.com/x/y/issues/3"],
    ["link", "abcdef1", "https://github.com/org/app/commit/abcdef1"],
    ["link", "x/y@abcdef1", "https://github.com/x/y/commit/abcdef123"],
    ["mention", "@alice", "https://github.com/alice"],
    ["mention", "@org/team", "https://github.com/orgs/org/teams/team"],
  ]);
  assert.deepEqual(refs("user@example.com 1234567 a/b/c#1 foo.bar#2 x/y@abcdef1.txt"), []);
  assert.deepEqual(refs("abcdef1#99"), [
    ["link", "abcdef1#99", "https://github.com/org/abcdef1/issues/99"],
  ]);
});

test("markdown: every way to write an image is found", () => {
  const { mediaList } = parseRichBody([
    "![one](https://x.dev/1.png)", "[![two](https://x.dev/2.png)](https://x.dev)", "![three][ref]", `<img src="https://x.dev/4.png" alt="four">`,
    "![five](./local.png)", "", "[ref]: https://x.dev/3.png",
  ].join("\n\n"), "", "o/r");
  assert.deepEqual(mediaList.map((x) => [x.url, x.alt, x.hint]).sort(), [
    ["https://github.com/o/r/raw/HEAD/local.png", "five", "image"], ["https://x.dev/1.png", "one", "image"], ["https://x.dev/2.png", "two", "image"], ["https://x.dev/3.png", "three", "image"], ["https://x.dev/4.png", "four", "image"]]);
});

test("file-view: html links open in file-view and render preview with a browser button", async () => {
  const { handleLink } = await import("../config/mods/file-view/link.js");
  await mount("file-view");
  herdr.log.exec.length = 0;
  herdr.state.exec = async (cmd, args) => {
    if (cmd === "test") return { code: 0, stdout: "", stderr: "" };
    if (cmd === "herdr-app" && args[0] === "do") return { code: 0, stdout: JSON.stringify({ tab: "tb-html", pane: "p-html" }), stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const handled = await handleLink({ link: { kind: "file", path: "/tmp/vistas-01.html" }, source: { cwd: "/tmp" } });
  assert.equal(handled, "handled");
  assert.ok(herdr.log.overlays.some((o) => o.mod === "file-view" && o.kind === "dialog" && o.props?.path === "vistas-01.html"));
  const passed = await handleLink({ link: { kind: "file", path: "/tmp/plain.txt" }, source: { cwd: "/tmp" } });
  assert.equal(passed, "pass");

  const m = await mount("file-view", { props: { kind: "file", root: "/tmp", path: "vistas-01.html" } });
  assert.equal(m.view.htmlPreview, true);
  m.view.htmlSeq = (m.view.htmlSeq ?? 0) + 1;
  m.view.htmlLoading = false;
  m.view.htmlError = null;
  m.view.htmlParsed = {
    title: "Vistas",
    hasGallery: true,
    blocks: [
      { type: "html_nav", links: [{ label: "SEPRO 02", href: "vistas-02.html" }] },
      { type: "heading", level: 1, text: "Vistas 01" },
    ],
    mediaList: [],
  };
  const tree = m.render();
  assert.ok(find(tree, "v-html-preview"));
  assert.ok(find(tree, "v-html-browser"));
  assert.ok(find(tree, "viewer-html-wrap"));
  herdr.log.exec.length = 0;
  click(tree, "v-html-browser");
  assert.ok(ran().some((c) => c === "xdg-open /tmp/vistas-01.html"), ran().join("; "));
});

test("github-view file-tree: builds compacted hierarchy, rolls up stats, collapses, and filters", () => {
  const files = [
    { path: ".agents/agents-src/e2e-runner.md", additions: 0, deletions: 43, changeType: "DELETED" },
    { path: ".agents/agents-src/council-delegate.md", additions: 0, deletions: 23, changeType: "DELETED" },
    { path: ".agents/agents/council-delegate.md", additions: 5, deletions: 30, changeType: "MODIFIED" },
    { path: "packages/core/utils/format.js", additions: 12, deletions: 4, changeType: "MODIFIED" },
    { path: "README.md", additions: 3, deletions: 1, changeType: "MODIFIED" },
  ];

  const tree = buildFileTree(files);
  assert.equal(tree.totalCount, 5);
  assert.equal(tree.matchedCount, 5);
  assert.equal(tree.folderCount, 4); // .agents, .agents/agents, .agents/agents-src, packages/core/utils

  // Default (empty expandedDirs): all folders start collapsed, showing top-level folders and root files.
  const defaultCollapsed = flattenFileTree(tree, new Set());
  assert.deepEqual(
    defaultCollapsed.entries.map((e) => `${e.kind}:${e.depth}:${e.name}`),
    [
      "dir:0:.agents",
      "dir:0:packages/core/utils",
      "file:0:README.md",
    ],
  );
  assert.equal(defaultCollapsed.entries[0].open, false);
  assert.equal(defaultCollapsed.entries[0].fileCount, 3);
  assert.equal(defaultCollapsed.entries[0].additions, 5);
  assert.equal(defaultCollapsed.entries[0].deletions, 96);
  assert.equal(defaultCollapsed.entries[1].path, "packages/core/utils");
  assert.equal(defaultCollapsed.entries[1].leafName, "utils");
  assert.equal(defaultCollapsed.entries[1].fileCount, 1);

  // Expanding all folders reveals the full compacted hierarchy.
  const expanded = flattenFileTree(tree, new Set(tree.allDirPaths));
  assert.deepEqual(
    expanded.entries.map((e) => `${e.kind}:${e.depth}:${e.name}`),
    [
      "dir:0:.agents",
      "dir:1:agents",
      "file:2:council-delegate.md",
      "dir:1:agents-src",
      "file:2:council-delegate.md",
      "file:2:e2e-runner.md",
      "dir:0:packages/core/utils",
      "file:1:format.js",
      "file:0:README.md",
    ],
  );

  // Filtering narrows to matching files and forceExpand reveals collapsed folders.
  const filteredTree = buildFileTree(files, "e2e");
  assert.equal(filteredTree.matchedCount, 1);
  const filteredFlat = flattenFileTree(filteredTree, new Set(), { forceExpand: true });
  assert.deepEqual(
    filteredFlat.entries.map((e) => `${e.kind}:${e.depth}:${e.name}`),
    [
      "dir:0:.agents/agents-src",
      "file:1:e2e-runner.md",
    ],
  );

  assert.deepEqual(ancestorDirPaths(".agents/agents-src/e2e-runner.md"), [".agents", ".agents/agents-src"]);
  assert.equal(formatRenameFrom({ path: "src/new.js", previousPath: "src/old.js" }), "old.js");
  assert.equal(formatRenameFrom({ path: "src/new.js", previousPath: "lib/old.js" }), "lib/old.js");
});

test("github-view: large Files changed tab starts collapsed by default, expands folders, and toggles diffs", async () => {
  const files = Array.from({ length: 3000 }, (_, i) => ({
    path: `src/file-${i}.js`,
    previousPath: null,
    additions: 2,
    deletions: 1,
    changeType: "MODIFIED",
    hasPatch: true,
  }));
  const m = await pullRequest({ code: 0, stdout: "[]", stderr: "" });
  const v = m.view;
  v.loading = false;
  v.error = null;
  v.tab = "files";
  v.pr = { ...v.pr, changedFiles: 3000, files };
  v.diffLoaded = true;
  v.diffMap = new Map([["src/file-0.js", ["@@ -1,2 +1,3 @@", "-old", "+new"]]]);
  v.invalidateFilesRows();

  const tree = m.render();
  const walk = (el, out = []) => {
    if (!el?.$) return out;
    out.push(el.$);
    for (const c of el.$.children) walk(c, out);
    return out;
  };
  const nodes = walk(tree);
  const listNode = nodes.find((n) => n.tag === "list" && n.args[0] === "gh-view-files-list");
  assert.ok(listNode, "expected virtualized list gh-view-files-list");
  const trackCall = listNode.calls.find(([c]) => c === "track_scroll");
  assert.equal(trackCall?.[1]?.[0], v.filesScroll, "files list must track persistent VirtualListScrollHandle");

  // Default Tree mode starts with all folders collapsed: title + collapsed "src" + spacer = 3 rows.
  const initialLayout = v.getFilesLayout();
  assert.equal(initialLayout.mode, "tree");
  assert.equal(initialLayout.totalRows, 3);
  assert.equal(initialLayout.itemSizes.length, 3);
  const dirRow = v.resolveFilesRow(initialLayout, 1);
  assert.equal(dirRow.kind, "dir-row");
  assert.equal(dirRow.name, "src");
  assert.equal(dirRow.open, false);
  assert.equal(dirRow.fileCount, 3000);
  assert.equal(dirRow.additions, 6000);
  assert.equal(dirRow.deletions, 3000);

  // Clicking the folder row expands all 3000 files virtualized (title + src + 3000 files + spacer = 3003).
  const onItemClick = listNode.calls.find(([c]) => c === "on_item_click")?.[1]?.[0];
  assert.ok(onItemClick, "expected on_item_click handler on files list");
  onItemClick("fd:src", m.cx);
  assert.ok(v.expandedDirs.has("src"));
  const expandedLayout = v.getFilesLayout();
  assert.equal(expandedLayout.totalRows, 3003);
  assert.equal(expandedLayout.itemSizes.length, 3003);
  assert.ok(expandedLayout.itemSizes.every((h) => Number.isFinite(h) && h > 0));
  const firstFile = v.resolveFilesRow(expandedLayout, 2);
  assert.equal(firstFile.kind, "file-header");
  assert.equal(firstFile.name, "file-0.js");
  assert.equal(firstFile.depth, 1);

  const expandedTree = m.render();
  const expandedList = walk(expandedTree).find((n) => n.tag === "list" && n.args[0] === "gh-view-files-list");
  assert.equal(expandedList.children.length, 30, "only visible slice should be rendered");

  onItemClick("fh:0:src/file-0.js", m.cx);
  assert.ok(v.openFiles.has("src/file-0.js"));
  const openLayout = v.getFilesLayout();
  assert.equal(openLayout.totalRows, 3006); // +3 diff lines
  assert.equal(openLayout.itemSizes.length, openLayout.totalRows);
  assert.equal(v.resolveFilesRow(openLayout, 2).kind, "file-header");
  assert.equal(v.resolveFilesRow(openLayout, 3).kind, "diff-line");
  assert.equal(v.resolveFilesRow(openLayout, 3).depth, 1);
  assert.equal(v.resolveFilesRow(openLayout, 5).last, true);
  assert.equal(v.resolveFilesRow(openLayout, 6).file.path, "src/file-1.js");

  // Re-rendering with expanded file keeps the same scroll handle and exact itemSizes length.
  const openTree = m.render();
  const openList = walk(openTree).find((n) => n.tag === "list" && n.args[0] === "gh-view-files-list");
  assert.equal(openList.calls.find(([c]) => c === "track_scroll")?.[1]?.[0], v.filesScroll);
  assert.equal(openList.args[1].length, openLayout.totalRows);

  // Clicking a diff line should not collapse the file.
  onItemClick("dl:0:0", m.cx);
  assert.ok(v.openFiles.has("src/file-0.js"));

  // Clicking the folder row collapses it back to 3 rows.
  onItemClick("fd:src", m.cx);
  assert.ok(!v.expandedDirs.has("src"));
  assert.equal(v.getFilesLayout().totalRows, 3);

  // jumpToChangedFile expands ancestor folder, opens file, and scrolls to it.
  v.jumpToChangedFile("src/file-2.js", m.cx);
  assert.ok(v.expandedDirs.has("src"));
  assert.ok(v.openFiles.has("src/file-2.js"));
  assert.ok(v.filesScroll.at >= 2);

  // Clicking the file headers collapses their diffs.
  onItemClick("fh:0:src/file-0.js", m.cx);
  onItemClick("fh:2:src/file-2.js", m.cx);
  assert.equal(v.openFiles.size, 0);
  assert.equal(v.getFilesLayout().totalRows, 3003);

  // Switching to Flat mode shows 3000 flat files without directory rows.
  const treeForToggle = m.render();
  clickId(treeForToggle, "ghv-files-mode-flat", m.cx);
  assert.equal(v.filesViewMode, "flat");
  const flatLayout = v.getFilesLayout();
  assert.equal(flatLayout.totalRows, 3002); // title + 3000 files + bottom spacer
  assert.equal(flatLayout.itemSizes.length, 3002);
  assert.equal(v.resolveFilesRow(flatLayout, 1).kind, "file-header");
  assert.equal(v.resolveFilesRow(flatLayout, 1).depth, 0);
});

test("github-panel: shows linked PR indicator on issues and opens PR on click", async () => {
  const over = workspace({ prCount: 2, issueCount: 2 });
  const repoEntry = Object.values(over.shared["hub.github"].repos)[0];
  repoEntry.issues[0] = {
    ...repoEntry.issues[0],
    number: 386,
    title: "F6. Authored asset pipeline",
    linkedPrs: [{ number: 402, title: "Implement F6 pipeline", state: "OPEN", draft: false, url: "https://example/pull/402" }],
  };
  repoEntry.issues[1] = {
    ...repoEntry.issues[1],
    number: 378,
    title: "D1. Character model",
  };
  const m = await mount("github-panel", { over });
  m.view.tab = "issues";
  const tree = m.render();

  const prPill = byId(tree, "gh-iss-pr-386");
  assert.ok(prPill, "expected linked PR indicator on issue #386");
  assert.ok(texts({ $: prPill }).includes("#402"), "expected PR number on indicator");
  assert.equal(byId(tree, "gh-iss-pr-378"), undefined, "issue without linked PR should not show indicator");

  clickId(tree, "gh-iss-pr-386", m.cx);
  const openOverlay = herdr.log.overlays.find((o) => o.mod === "github-view" && o.kind === "dialog");
  assert.ok(openOverlay, "clicking PR indicator should open a github-view dialog overlay");
  assert.equal(openOverlay.props?.kind, "pr");
  assert.equal(openOverlay.props?.number, 402);
});

test("github-panel and github-view: pin and unpin issues and PRs", async () => {
  const over = workspace({ prCount: 2, issueCount: 2 });
  const repoEntry = Object.values(over.shared["hub.github"].repos)[0];
  repoEntry.issues[0] = { ...repoEntry.issues[0], number: 386, title: "First issue" };
  repoEntry.issues[1] = { ...repoEntry.issues[1], number: 378, title: "Second issue" };

  const m = await mount("github-panel", { over });
  m.view.tab = "issues";
  let tree = m.render();
  assert.equal(byId(tree, "gh-pinned-hdr"), undefined);

  // Pin second issue (#378) -> appears in Pinned section at the top without duplicating below.
  clickId(tree, "gh-pin-iss-378", m.cx);
  tree = m.render();
  assert.ok(byId(tree, "gh-pinned-hdr"), "expected Pinned section header");
  assert.deepEqual(m.view.lastShownItems.map((it) => it.number), [378, 386]);
  const slug = repoEntry.name.toLowerCase();
  assert.equal(herdr.state.shared["hub.github.pinned"]?.[slug]?.length, 1);
  assert.equal(herdr.state.shared["hub.github.pinned"][slug][0].number, 378);

  // Unpin restores normal order and removes Pinned section.
  clickId(tree, "gh-pin-iss-378", m.cx);
  tree = m.render();
  assert.equal(byId(tree, "gh-pinned-hdr"), undefined);
  assert.deepEqual(m.view.lastShownItems.map((it) => it.number), [386, 378]);

  // Pinning from github-view header toggles the same shared pin store.
  const prView = await pullRequest({ code: 0, stdout: "[]", stderr: "" });
  const vTree = prView.render();
  assert.ok(byId(vTree, "ghv-pin"), "expected Pin button in github-view header");
  clickId(vTree, "ghv-pin", prView.cx);
  assert.equal(herdr.state.shared["hub.github.pinned"]?.["o/r"]?.[0]?.number, 7);
  assert.equal(herdr.state.shared["hub.github.pinned"]?.["o/r"]?.[0]?.kind, "pr");
  clickId(prView.render(), "ghv-pin", prView.cx);
  assert.equal(herdr.state.shared["hub.github.pinned"]?.["o/r"], undefined);
});

test("github-view insights: Contributors tab renders commits/day, PRs drafted, and PRs merged charts", async () => {
  const m = await mount("github-view", { props: { kind: "insights", repoName: "o/r", repo: "/src/r" } });
  const ins = m.view.insights;
  assert.ok(ins, "expected InsightsView to mount");
  ins.section = "contributors";
  ins.days = 7;
  ins.loading = false;
  ins.data = {
    ok: true,
    repo: "o/r",
    period: { days: 7, bucketDays: 1 },
    summary: { prsMerged: 4, prsMergedPrev: 2, prsDrafted: 3, prsDraftedPrev: 1, prsDraftNow: 1, commitsPerDay: 2.0 },
    git: { available: true, commits: 14, commitsPrev: 10, activeDays: 5 },
    timeline: [
      { label: "Dec 17", commits: 2, prsDrafted: 1, prsMerged: 0 },
      { label: "Dec 18", commits: 5, prsDrafted: 0, prsMerged: 2 },
      { label: "Dec 19", commits: 0, prsDrafted: 1, prsMerged: 1 },
      { label: "Dec 20", commits: 7, prsDrafted: 1, prsMerged: 1 },
    ],
    contributors: [
      {
        author: "alice",
        commits: 10,
        prsDrafted: 2,
        prsMerged: 3,
        prsOpen: 1,
        issuesOpened: 1,
        issuesClosed: 2,
        comments: 4,
        additions: 120,
        deletions: 40,
        daily: { commits: [2, 3, 0, 5], prsDrafted: [1, 0, 0, 1], prsMerged: [0, 2, 0, 1] },
      },
      {
        author: "bob",
        commits: 4,
        prsDrafted: 1,
        prsMerged: 1,
        prsOpen: 0,
        issuesOpened: 0,
        issuesClosed: 1,
        comments: 1,
        additions: 30,
        deletions: 10,
        daily: { commits: [0, 2, 0, 2], prsDrafted: [0, 0, 1, 0], prsMerged: [0, 0, 1, 0] },
      },
    ],
  };

  const tree = m.render();
  assert.ok(byId(tree, "card-contrib-commits"), "expected Commits per Day chart card");
  assert.ok(byId(tree, "card-contrib-drafted"), "expected PRs Drafted chart card");
  assert.ok(byId(tree, "card-contrib-merged"), "expected PRs Merged chart card");
  assert.ok(byId(tree, "ins-cc-commits-bar-3"), "expected daily commit bar");
  assert.ok(byId(tree, "ins-cc-drafted-bar-0"), "expected PR drafted bar");
  assert.ok(byId(tree, "ins-cc-merged-bar-1"), "expected PR merged bar");
  assert.ok(byId(tree, "ins-c-0-commits"), "expected per-contributor commits sparkline");
  assert.ok(byId(tree, "ins-c-0-drafted"), "expected per-contributor PRs drafted sparkline");
  assert.ok(byId(tree, "ins-c-0-merged"), "expected per-contributor PRs merged sparkline");
  assert.ok(texts({ $: byId(tree, "card-contrib-commits") }).join(" ").includes("14"));
  assert.ok(texts({ $: byId(tree, "card-contrib-drafted") }).join(" ").includes("3"));
  assert.ok(texts({ $: byId(tree, "card-contrib-merged") }).join(" ").includes("4"));
});

test("github-panel hover prefetch warms github-view and reopening an issue tab refreshes it", async () => {
  clearGhPrefetchCache();
  ghTabs.clear();
  const over = workspace({ prCount: 1, issueCount: 2 });
  const repoEntry = Object.values(over.shared["hub.github"].repos)[0];
  repoEntry.issues[0] = { ...repoEntry.issues[0], number: 386, title: "Old cached title", state: "OPEN", comments: 0 };
  repoEntry.issues[1] = { ...repoEntry.issues[1], number: 378, title: "Other issue", state: "OPEN", comments: 0 };

  let issueFetchCount = 0;
  let liveTitle = "Fresh title from GitHub";
  const m = await mount("github-panel", {
    over: {
      ...over,
      exec: (cmd, args) => {
        if (cmd === "gh" && args[0] === "auth") return { code: 0, stdout: "tok\n", stderr: "" };
        if (cmd === "gh" && args[0] === "api" && args.some((a) => String(a).includes("/issues/386/comments"))) {
          return { code: 0, stdout: JSON.stringify([[{ id: 9, body: "hi", user: { login: "alice" }, created_at: "2026-12-23T00:00:00Z" }]]), stderr: "" };
        }
        if (cmd === "gh" && args[0] === "api" && String(args[1]).endsWith("/issues/386")) {
          issueFetchCount++;
          return {
            code: 0,
            stdout: JSON.stringify({
              number: 386,
              title: liveTitle,
              body: "Updated body",
              state: "open",
              html_url: "https://github.com/acme/app/issues/386",
              created_at: "2026-12-22T00:00:00Z",
              updated_at: "2026-12-23T06:00:00Z",
              user: { login: "alice" },
              labels: [{ name: "bug", color: "d73a4a" }],
              assignees: [],
            }),
            stderr: "",
          };
        }
        if (cmd === "gh" && args[0] === "api" && args[1] === "graphql") {
          return { code: 0, stdout: JSON.stringify({ data: { viewer: { login: "me" }, repository: { id: "R1", issue: { id: "I1", timelineItems: { nodes: [] }, assignees: { nodes: [] }, participants: { totalCount: 1, nodes: [] }, closedByPullRequestsReferences: { nodes: [] }, subIssues: { nodes: [] }, projectItems: { nodes: [] }, issueFieldValues: { nodes: [] }, linkedBranches: { nodes: [] } } } } }), stderr: "" };
        }
        return { code: 0, stdout: "{}", stderr: "" };
      },
    },
  });
  m.view.tab = "issues";
  const panelTree = m.render();
  const row386 = byId(panelTree, "gh-iss-386");
  const row378 = byId(panelTree, "gh-iss-378");
  assert.ok(row386 && row378, "expected issue rows");
  const hover386 = row386.calls.find(([n]) => n === "on_hover")?.[1]?.[0];
  const hover378 = row378.calls.find(([n]) => n === "on_hover")?.[1]?.[0];
  assert.ok(hover386 && hover378, "expected on_hover prefetch handlers");

  // Brief hover (<120ms) then moving away cancels prefetch without spawning gh.
  hover378(true, m.cx);
  await m.advance(60);
  hover378(false, m.cx);
  await m.advance(120);
  assert.equal(issueFetchCount, 0);

  // Sustained hover (>=120ms) on #386 prefetches its live bundle.
  hover386(true, m.cx);
  await m.advance(150);
  await flush();
  assert.equal(issueFetchCount, 1);
  assert.ok(getFreshPrefetch(repoEntry.name, "issue", 386), "expected warm prefetch cache entry for #386");

  // Opening #386 in github-view reuses the warm prefetch (still 1 fetch!) and propagates updated title to github-panel.
  const vMount = await mount("github-view", {
    keep: true,
    props: { kind: "issue", repoName: repoEntry.name, repo: repoEntry.repo, number: 386, title: "Old cached title", url: "https://github.com/acme/app/issues/386" },
  });
  await flush();
  assert.equal(issueFetchCount, 1, "opening prefetched issue must reuse prefetch without duplicate fetch");
  assert.equal(vMount.view.issue?.title, "Fresh title from GitHub");

  // github-panel receives the live mutation patch and updates the row title.
  const updatedPanelTree = m.render();
  assert.ok(texts(updatedPanelTree).includes("Fresh title from GitHub"), "github-panel should reflect updated issue title");

  // Re-opening an already-open tab via openGhTab forces a refresh once the prefetch window ages out.
  const space = herdr.state.spaces[0];
  const existingTabId = space.tabs[0].id;
  ghTabs.set(`${space.id}:${repoEntry.name}:issue:386`, existingTabId);
  clearGhPrefetchCache();
  liveTitle = "Even newer title after reopen";
  openGhTab("issue", { repoName: repoEntry.name, repo: repoEntry.repo, number: 386, title: "Fresh title from GitHub", url: "https://github.com/acme/app/issues/386" });
  vMount.render();
  await vMount.advance(10);
  await flush();
  assert.equal(issueFetchCount, 2, "reopening existing issue tab must refresh from GitHub");
  assert.equal(vMount.view.issue?.title, "Even newer title after reopen");
  clearGhPrefetchCache();
});

test("agent-picker: shows versioned Claude and Antigravity model names", async () => {
  // parseAgyModels handles both tab-separated and space-separated/spinner-prefixed lines.
  const parsedAgy = parseAgyModels(
    "\r⠋ Fetching...\rgemini-4-neon-high\tGemini Neon (High)\n"
    + "gemini-4-neon-low   Gemini Neon (Low)\n"
    + "gemini-pro-orchestrator-neon   Orchestrator (Neon)\n"
    + "claude-opus-5-5-high\tClaude Opus 5.5 (High)\n",
  );
  assert.deepEqual(parsedAgy.map((m) => m.label), ["Gemini Neon", "Orchestrator (Neon)", "Claude Opus 5.5"]);
  assert.deepEqual(parsedAgy[0].efforts, ["low", "high"]);

  const agents = [
    { key: "claude", name: "Claude Code", run: ["claude"] },
    { key: "antigravity", name: "Antigravity", run: ["agy"] },
  ];
  const m = await mount("agent-picker", {
    over: {
      exec: (cmd, args) => {
        if (cmd === "sh" && String(args[1]).includes(".claude/settings.json")) {
          return {
            code: 0,
            stdout: JSON.stringify({ model: "opus", modelSettings: { "claude-opus-5-6": {}, "claude-fable-5-2": {}, "claude-fable-5-1": {} } }),
            stderr: "",
          };
        }
        return { code: 1, stdout: "", stderr: "" };
      },
    },
    props: {
      menuTitle: "Work on issue with…",
      actionLabel: "Work on issue",
      agents,
      selectedKey: "claude",
      launch: { space: "sp0", name: "issue #1", folder: "/tmp", task: "do it" },
    },
  });
  await flush();
  const claudeText = texts(m.render());
  for (const name of ["Opus 5.6", "Fable 5.2", "Sonnet 5.6", "Haiku 5.5", "Fable 5.1"]) {
    assert.ok(claudeText.includes(name), `expected Claude model name ${name} in ${claudeText.join(", ")}`);
  }
  assert.ok(!claudeText.includes("claude-opus-5-6"), "should not duplicate claude-opus-5-6 alongside Opus 5.6");

  // Switch provider to Antigravity -> shows all Antigravity model names immediately (even when agy CLI fails).
  clickId(m.render(), "agent-antigravity", m.cx);
  await flush();
  const agyText = texts(m.render());
  for (const name of ["Gemini Neon", "Gemini Carbon", "Gemini Helium", "Gemini Hydrogen", "Orchestrator (Neon)", "Orchestrator (Carbon)", "Claude Opus 5.5", "Claude Sonnet 5.5"]) {
    assert.ok(agyText.includes(name), `expected Antigravity model name ${name} in ${agyText.join(", ")}`);
  }
});

test("agent-picker: creates a space via space.new when no space exists and closes parentOverlay", async () => {
  herdr.state.spaces = [];
  const agents = [{ key: "claude", name: "Claude Code", run: ["claude"] }];
  const m = await mount("agent-picker", {
    props: {
      overlay: "popup-1",
      parentOverlay: "perf-dialog-1",
      menuTitle: "Fix Herdr Performance with…",
      actionLabel: "Start fix",
      agents,
      selectedKey: "claude",
      launch: { spaceName: ".dots", createSpace: true, machine: "", name: "perf · fix herdr", folder: "/home/me/.dots", task: "fix it" },
    },
  });
  await flush();
  clickId(m.render(), "agent-go", m.cx);
  await flush();
  const [cmd, args] = herdr.log.run.at(-1);
  assert.equal(cmd, "space.new");
  assert.equal(args.name, ".dots");
  assert.equal(args.folder, "/home/me/.dots");
  assert.equal(args.tab, "perf · fix herdr");
  assert.equal(args.machine, "");
  assert.equal(args.task, "fix it");
  assert.ok(herdr.log.closedOverlays.includes("popup-1"));
  assert.ok(herdr.log.closedOverlays.includes("perf-dialog-1"));
});

test("agent-picker: passes Antigravity task via --prompt-interactive instead of positional arg", async () => {
  const agents = [{ key: "antigravity", name: "Antigravity", run: ["agy"] }];
  const m = await mount("agent-picker", {
    props: {
      overlay: "popup-2",
      parentOverlay: "perf-dialog-2",
      menuTitle: "Fix Herdr Performance with…",
      actionLabel: "Start fix",
      agents,
      selectedKey: "antigravity",
      launch: { space: "sp0", name: "perf · fix herdr", folder: "/home/me/.dots", task: "fix it" },
    },
  });
  await flush();
  clickId(m.render(), "agent-go", m.cx);
  await flush();
  const [cmd, args] = herdr.log.run.at(-1);
  assert.equal(cmd, "tab.new");
  assert.equal(args.task, undefined);
  assert.equal(args.argv.at(-2), "--prompt-interactive");
  assert.equal(args.argv.at(-1), "fix it");
});

test("status-bar: hydrates GitHub list from local SQLite snapshot immediately while sync is running, and preserves it on sync error", async () => {
  let releaseSync;
  const syncGate = new Promise((r) => { releaseSync = r; });
  let syncResult = {
    code: 0,
    stdout: JSON.stringify({
      ok: true,
      repo: "acme/app",
      prs: [{ kind: "pr", number: 2, title: "Fresh synced PR", state: "OPEN", repo: "/src/r", repoName: "acme/app", labels: [], updatedAt: 2000 }],
      issues: [{ kind: "issue", number: 20, title: "Fresh synced issue", state: "OPEN", repo: "/src/r", repoName: "acme/app", labels: [], updatedAt: 2000 }],
      prTotal: 1,
      issueTotal: 1,
      prHasMore: false,
      issueHasMore: false,
      pageSize: 30,
      totalIndexed: 2,
      commentsIndexed: 0,
      syncedAt: 2000,
      backfillDone: true,
    }),
    stderr: "",
  };

  const m = await mount("status-bar", {
    over: {
      spaces: [{ id: "sp0", name: "sepro", folder: "/src/r", active: true, tabs: [{ id: "t0", active: true, title: "sh", panes: 1 }] }],
      panes: [{ pane: "p0", tab: "t0", cwd: "/src/r", kind: "terminal", active: true }],
      focused: { pane: "p0", cwd: "/src/r", terminal: "term0" },
      shared: {},
      exec: async (cmd, args) => {
        if (cmd === "git" && args.includes("--show-toplevel")) return { code: 0, stdout: "/src/r\n", stderr: "" };
        if (cmd === "git" && args.includes("get-url")) return { code: 0, stdout: "git@github.com:acme/app.git\n", stderr: "" };
        if (cmd === "python3" && args[1] === "snapshot") {
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              repo: "acme/app",
              prs: [{ kind: "pr", number: 1, title: "Cached PR", state: "OPEN", repo: "/src/r", repoName: "acme/app", labels: [], updatedAt: 1000 }],
              issues: [{ kind: "issue", number: 10, title: "Cached issue", state: "OPEN", repo: "/src/r", repoName: "acme/app", labels: [], updatedAt: 1000 }],
              prTotal: 1,
              issueTotal: 1,
              prHasMore: false,
              issueHasMore: false,
              pageSize: 30,
              totalIndexed: 2,
              commentsIndexed: 0,
              syncedAt: 1000,
              backfillDone: true,
            }),
            stderr: "",
          };
        }
        if (cmd === "python3" && args[1] === "sync") {
          await syncGate;
          return syncResult;
        }
        if (cmd === "gh" && args[0] === "search") return { code: 0, stdout: "[]", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
    },
  });

  m.view.github.refresh(m.cx, false);
  await flush();

  // While sync is still blocked, hub.github must ALREADY contain the hydrated cached list with running=true.
  const mid = herdr.state.shared["hub.github"];
  assert.equal(mid?.running, true);
  assert.equal(mid?.repos?.["/src/r"]?.prs?.[0]?.title, "Cached PR");
  assert.equal(mid?.repos?.["/src/r"]?.issues?.[0]?.title, "Cached issue");
  assert.equal(mid?.repos?.["/src/r"]?.prTotal, 1);

  // Once sync finishes, hub.github updates to the fresh synced items with running=false.
  releaseSync();
  await flush();
  const done = herdr.state.shared["hub.github"];
  assert.equal(done?.running, false);
  assert.equal(done?.repos?.["/src/r"]?.prs?.[0]?.title, "Fresh synced PR");

  // If a subsequent sync fails, cached items must stay visible with error attached instead of being wiped.
  syncResult = { code: 1, stdout: "", stderr: "HTTP 502 Bad Gateway" };
  m.view.github.lastRun = 0;
  m.view.github.refresh(m.cx, false);
  await flush();
  const afterErr = herdr.state.shared["hub.github"];
  assert.equal(afterErr?.running, false);
  assert.equal(afterErr?.repos?.["/src/r"]?.prs?.[0]?.title, "Fresh synced PR");
  assert.ok(afterErr?.repos?.["/src/r"]?.error?.includes("502"));
});

test("github-panel: falls back to spaceRepos when cwd is outside repo root while checking, and keeps filtered list on manual refresh", async () => {
  const over = workspace({ prCount: 2, issueCount: 2 });
  // Simulate pane cwd in a worktree/folder outside the cached repo root while sync is running.
  over.panes[0].cwd = "/src/worktree-other";
  over.focused.cwd = "/src/worktree-other";
  over.shared["hub.github"].running = true;

  const m = await mount("github-panel", { over });
  const tree = m.render();
  const allText = texts(tree).join(" ");
  assert.ok(!allText.includes("Loading GitHub issues & PRs"), "must not blank the list while updating when spaceRepos has cached repo");
  assert.ok(allText.includes("checking…"), "header should still show checking…");
  assert.equal(m.view.lastShownItems.length, 2, "cached PRs should stay rendered");

  // Manual refresh with an active filter marks searches stale instead of clearing them.
  m.view.query.prs = "is:draft";
  const state = m.view._lastState;
  const searchKey = `prs:${buildSearchQuery("acme/app", "prs", "is:draft")}`;
  state.searches.set(searchKey, {
    pages: [[m.view.lastShownItems[0]]],
    cursors: [null],
    hasMore: false,
    total: 1,
    page: 1,
    loadingPage: null,
    error: null,
    fetchedAt: Date.now(),
    seq: 1,
  });
  m.view.manualRefresh(m.cx);
  assert.equal(state.searches.size, 1, "manualRefresh must keep cached search bucket for stale-while-revalidate");
  assert.equal(state.searches.get(searchKey).fetchedAt, 0, "manualRefresh should mark search bucket stale");
  assert.equal(state.searches.get(searchKey).pages[0].length, 1, "cached search rows stay visible while revalidating");
});

test("github-view: markReadyForReview bypasses warm prefetch cache and retries on stale read-replica state", async () => {
  clearGhPrefetchCache();
  let prViewCalls = 0;
  let serverDraft = true;
  let serverMergeState = "DRAFT";
  let staleReadsLeft = 1; // Simulate one stale GitHub read-replica response right after `gh pr ready`.

  const m = await mount("github-view", {
    props: PR,
    over: {
      exec: (cmd, args) => {
        if (cmd !== "gh") return { code: 0, stdout: "", stderr: "" };
        if (args[0] === "auth" && args[1] === "token") return { code: 0, stdout: "tok\n", stderr: "" };
        if (args[0] === "pr" && args[1] === "ready") {
          serverDraft = false;
          serverMergeState = "CLEAN";
          return { code: 0, stdout: '✓ Pull request #7 is marked as "ready for review"\n', stderr: "" };
        }
        if (args[0] === "pr" && args[1] === "view") {
          prViewCalls++;
          const stale = !serverDraft && staleReadsLeft > 0;
          if (stale) staleReadsLeft--;
          return {
            code: 0,
            stdout: JSON.stringify({
              state: "OPEN",
              isDraft: stale ? true : serverDraft,
              headRefName: "feat/x",
              baseRefName: "main",
              additions: 3,
              deletions: 1,
              changedFiles: 1,
              mergeable: "MERGEABLE",
              mergeStateStatus: stale ? "DRAFT" : serverMergeState,
              reviewDecision: "",
              statusCheckRollup: [],
              files: [],
              commits: [],
              mergedAt: null,
              mergedBy: null,
            }),
            stderr: "",
          };
        }
        if (args[0] === "api" && args[1] === "repos/o/r/issues/7") {
          return {
            code: 0,
            stdout: JSON.stringify({
              number: 7,
              title: "Fix it",
              body: "desc",
              state: "open",
              html_url: "https://github.com/o/r/pull/7",
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-01T00:00:00Z",
              user: { login: "alice" },
              labels: [],
              assignees: [],
              pull_request: { url: "https://api.github.com/repos/o/r/pulls/7" },
            }),
            stderr: "",
          };
        }
        if (args[0] === "api" && args[1] === "graphql") {
          const stale = !serverDraft && prViewCalls === 2;
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                viewer: { login: "alice" },
                repository: {
                  viewerPermission: "ADMIN",
                  mergeCommitAllowed: true,
                  pullRequest: {
                    id: "PR_7",
                    mergeable: "MERGEABLE",
                    mergeStateStatus: stale ? "DRAFT" : serverMergeState,
                    headRefOid: "abc",
                    merged: false,
                    timelineItems: { nodes: [] },
                    commits: { totalCount: 0, nodes: [] },
                    reviewThreads: { nodes: [] },
                  },
                },
              },
            }),
            stderr: "",
          };
        }
        return { code: 0, stdout: "[]", stderr: "" };
      },
    },
  });
  await flush();

  assert.equal(prViewCalls, 1);
  assert.equal(m.view.pr?.isDraft, true);
  assert.ok(getFreshPrefetch("o/r", "pr", 7), "initial load populates warm prefetch cache");
  assert.ok(byId(m.render(), "ghv-mb-ready"), "draft PR renders Ready for review button");

  // Clicking Ready for review must invalidate prefetch, run a fresh fetch, and never revert to Draft.
  clickId(m.render(), "ghv-mb-ready", m.cx);
  await flush();

  assert.equal(prViewCalls, 2, "markReadyForReview must force a live reload instead of reusing warm prefetch");
  assert.equal(m.view.pr?.isDraft, false, "PR must stay ready even if immediate read replica is stale");
  assert.equal(m.view.prMeta?.mergeStateStatus, "UNKNOWN", "stale DRAFT mergeStateStatus must not linger");
  assert.equal(byId(m.render(), "ghv-mb-draft"), undefined, "Draft banner must disappear immediately");

  // Quiet retry after 2s picks up final CLEAN state from GitHub.
  await m.advance(2100);
  await flush();
  assert.equal(prViewCalls, 3, "stale read-replica response triggers one quiet retry");
  assert.equal(m.view.pr?.isDraft, false);
  assert.equal(m.view.prMeta?.mergeStateStatus, "CLEAN");
  clearGhPrefetchCache();
});

test("space-list: drag and drop reorders agents, pins/unpins them, and moves them across spaces", async () => {
  const over = workspace({ spaceCount: 2, agentCount: 6, finished: 0 });
  // Ensure every agent is a top-level agent (no parent-child nesting) so all 6 are draggable rows.
  for (const term of over.terminals) term.parent = null;
  // Make t1 and t2 pinned so we can test pinned reorder + pin/unpin via drag.
  over.agents[0].pinned = true; // t1 in sp0 (tb0)
  over.agents[1].pinned = true; // t2 in sp0 (tb1)
  // Unpinned in sp0: t3 (tb2), t5 (tb4), t6 (tb5); unpinned in sp1: t4 (tb3).
  const m = await mount("space-list", { over });

  const fire = (tree, id, handler, ev = {}) => {
    const node = byId(tree, id);
    assert.ok(node, `expected element #${id}`);
    const match = node.calls.find(([name, args]) => name === handler && (handler !== "on_mouse_down" && handler !== "on_mouse_up" || args[0] === "left"));
    assert.ok(match, `expected ${handler} on #${id}`);
    const fn = handler === "on_mouse_down" || handler === "on_mouse_up" ? match[1][1] : match[1][0];
    fn(ev, m.cx);
  };

  // 1. Plain click on an agent focuses its pane without moving tabs.
  herdr.log.run.length = 0;
  let tree = m.render();
  fire(tree, "ag-t3", "on_mouse_down");
  fire(tree, "ag-t3", "on_mouse_up");
  assert.deepEqual(herdr.log.run, [["pane.focus", { pane: "p2" }]]);

  // 2. Drag unpinned agent t3 (tb2) down onto t6 (tb5) in the same space -> tab.move to t6's position.
  herdr.log.run.length = 0;
  tree = m.render();
  fire(tree, "ag-t3", "on_mouse_down");
  fire(tree, "ag-t6", "on_mouse_move");
  const midTree = m.render();
  assert.ok(byId(midTree, "ag-t3").calls.some(([n, a]) => n === "opacity" && a[0] === 0.5), "dragged agent dims while over another target");
  assert.equal(m.view.overAgent?.kind, "agent");
  assert.equal(m.view.overAgent?.address, "t6");
  assert.equal(m.view.overAgent?.after, true);
  fire(midTree, "ag-t6", "on_mouse_up");
  assert.deepEqual(herdr.log.run, [["tab.move", { id: "tb2", index: 5 }]]);

  // 3. Drag t6 (tb5) up onto t3 (tb2) in the same space -> tab.move before t3.
  herdr.log.run.length = 0;
  tree = m.render();
  fire(tree, "ag-t6", "on_mouse_down");
  fire(tree, "ag-t3", "on_mouse_move");
  assert.equal(m.view.overAgent?.after, false);
  fire(m.render(), "ag-t3", "on_mouse_up");
  assert.deepEqual(herdr.log.run, [["tab.move", { id: "tb5", index: 3 }]]);

  // 4. Drag two agents that share the same tab -> pane.swap.
  herdr.log.run.length = 0;
  const origAgents = herdr.state.agents;
  herdr.state.agents = origAgents.map((a, i) => (i === 4 ? { ...a, tab: "tb2" } : a));
  tree = m.render();
  fire(tree, "ag-t3", "on_mouse_down");
  fire(tree, "ag-t5", "on_mouse_move");
  fire(m.render(), "ag-t5", "on_mouse_up");
  assert.deepEqual(herdr.log.run, [["pane.swap", { pane: "p2", target: "p4" }]]);
  herdr.state.agents = origAgents;

  // 5. Drag pinned agent t1 down onto pinned agent t2 -> reorders pinned agents and updates agentOrder.
  herdr.log.run.length = 0;
  tree = m.render();
  assert.deepEqual(herdr.state.agentOrder.slice(0, 2), ["t1", "t2"]);
  fire(tree, "ag-t1", "on_mouse_down");
  fire(tree, "ag-t2", "on_mouse_move");
  fire(m.render(), "ag-t2", "on_mouse_up");
  m.render();
  assert.deepEqual(herdr.state.agentOrder.slice(0, 2), ["t2", "t1"]);
  assert.deepEqual(m.view.pinnedAgentOrder, ["t2", "t1"]);

  // 6. Drag unpinned agent t3 onto Pinned agents header -> pins it at the top.
  herdr.log.run.length = 0;
  tree = m.render();
  fire(tree, "ag-t3", "on_mouse_down");
  fire(tree, "pinned-agents-head", "on_mouse_move");
  assert.equal(m.view.overAgent?.kind, "pinned-head");
  fire(m.render(), "pinned-agents-head", "on_mouse_up");
  assert.deepEqual(herdr.log.run, [["terminal.pin", { terminal: "t3", pinned: true }]]);
  assert.equal(m.view.pinnedAgentOrder[0], "t3");

  // 7. Drag pinned agent t1 onto its own space row (sp0) -> unpins it.
  herdr.log.run.length = 0;
  tree = m.render();
  fire(tree, "ag-t1", "on_mouse_down");
  fire(tree, "space-sp0", "on_mouse_move");
  assert.deepEqual(m.view.overAgent, { kind: "space", space: "sp0" });
  fire(m.render(), "space-sp0", "on_mouse_up");
  assert.deepEqual(herdr.log.run, [["terminal.pin", { terminal: "t1", pinned: false }]]);

  // 8. Window mouse move without left button held cancels active drag cleanly.
  tree = m.render();
  fire(tree, "ag-t3", "on_mouse_down");
  fire(tree, "space-sp1", "on_mouse_move");
  assert.ok(m.view.pressedAgent !== null);
  const root = byId(m.render(), "space-list");
  root.calls.find(([n]) => n === "on_window_mouse_move")[1][0]({ pressed_button: null }, m.cx);
  assert.equal(m.view.pressedAgent, null);
  assert.equal(m.view.overAgent, null);

  // 9. Drag unpinned agent t5 from sp0 onto space sp1 -> park, select sp1, keep, rename, focus.
  herdr.log.run.length = 0;
  const origRun = herdr.state.onRun;
  // Simulate Herdr state transitions for terminal.park / space.select / terminal.keep.
  const runLog = herdr.log.run;
  const sp1 = herdr.state.spaces.find((s) => s.id === "sp1");
  const movedPane = herdr.state.panes.find((p) => p.terminal === "t5");
  tree = m.render();
  fire(tree, "ag-t5", "on_mouse_down");
  fire(tree, "space-sp1", "on_mouse_move");
  fire(m.render(), "space-sp1", "on_mouse_up");
  await flush();
  assert.deepEqual(runLog[0], ["terminal.park", { terminal: "t5" }]);
  // Simulate park completing.
  herdr.state.panes = herdr.state.panes.filter((p) => p.terminal !== "t5");
  await m.advance(40);
  await flush();
  assert.ok(runLog.some(([c, a]) => c === "space.select" && a.id === "sp1"));
  // Simulate space.select completing.
  herdr.state.spaces = herdr.state.spaces.map((s) => ({ ...s, active: s.id === "sp1" }));
  await m.advance(120);
  await flush();
  assert.ok(runLog.some(([c, a]) => c === "terminal.keep" && a.terminal === "t5" && a.place === "tab"));
  // Simulate terminal.keep creating a new tab + pane in sp1.
  herdr.state.spaces = herdr.state.spaces.map((s) => (
    s.id === "sp1"
      ? { ...s, tabs: [...s.tabs, { id: "tb-moved", index: s.tabs.length + 1, name: "2", named: false, active: true, status: "working", panes: 1, zoomed: false }] }
      : s
  ));
  herdr.state.panes = [...herdr.state.panes, { ...movedPane, pane: "p-moved", tab: "tb-moved" }];
  await m.advance(40);
  await flush();
  assert.ok(runLog.some(([c, a]) => c === "tab.rename" && a.id === "tb-moved" && a.name === "task 4"));
  assert.ok(runLog.some(([c, a]) => c === "pane.focus" && a.pane === "p-moved"));
  assert.equal(m.view.movingAgent, false);
  if (origRun) herdr.state.onRun = origRun;
});

test("github-view: clicking commits and GitHub/Linear links opens inside Herdr instead of browser", async () => {
  const m = await mount("github-view", {
    props: { kind: "pr", repoName: "o/r", repo: "/src/r", number: 7, title: "Demo PR" },
    over: {
      exec: async (cmd, args) => {
        if (cmd === "herdr-app" && args[0] === "do" && args[1] === "tab.new") {
          return { code: 0, stdout: JSON.stringify({ tab: "tb-new", pane: "p-new" }), stderr: "" };
        }
        return { code: 1, stdout: "", stderr: "" };
      },
    },
  });

  m.view.pr = { number: 7, state: "MERGED", headRefName: "feat/x", baseRefName: "main", files: [] };
  m.view.issue = { number: 7, title: "Demo PR", state: "closed", html_url: "https://github.com/o/r/pull/7" };
  m.view.commits = [{
    oid: "fb89c39a7de0f7b927b49354de21986089fc0773",
    shortOid: "fb89c39",
    headline: "update lock secrets",
    body: "",
    at: Date.now() - 60_000,
    committedDate: "2026-12-24T12:43:00Z",
    url: "https://github.com/o/r/commit/fb89c39a7de0f7b927b49354de21986089fc0773",
    statusState: null,
    authors: [{ login: "alice", name: "Alice" }],
  }];
  m.view.tab = "commits";

  herdr.log.exec.length = 0;
  herdr.log.run.length = 0;
  herdr.log.overlays.length = 0;

  // Clicking the commit headline in the Commits tab opens a file-view commit dialog overlay, not xdg-open.
  clickId(m.render(), "cmtab-hl-0-0", m.cx);
  await flush();
  assert.ok(!ran().some((c) => c.startsWith("xdg-open")), `unexpected xdg-open: ${ran().join("; ")}`);
  const commitSpec = herdr.log.overlays.find((o) => o.mod === "file-view" && o.kind === "dialog");
  assert.ok(commitSpec, "expected file-view dialog overlay for commit");
  assert.equal(commitSpec.props.kind, "commit");
  assert.equal(commitSpec.props.repoName, "o/r");
  assert.equal(commitSpec.props.root, "/src/r");
  assert.equal(commitSpec.props.fullHash, "fb89c39a7de0f7b927b49354de21986089fc0773");

  // openLink routes PR/issue, commit, local blob file (+ line jump), and Linear links inside Herdr overlays.
  herdr.log.exec.length = 0;
  herdr.log.run.length = 0;
  herdr.log.overlays.length = 0;
  m.view.openLink("https://github.com/o/r/pull/12");
  m.view.openLink("https://github.com/o/r/issues/13#issuecomment-1");
  m.view.openLink("https://linear.app/acme/issue/ENG-42/some-slug");
  m.view.openLink("https://github.com/o/r/blob/main/src/app.js#L42");
  await flush();
  assert.ok(!ran().some((c) => c.startsWith("xdg-open")), `unexpected xdg-open: ${ran().join("; ")}`);
  const ghOpens = herdr.log.overlays.filter((o) => o.mod === "github-view" && o.kind === "dialog");
  assert.deepEqual(ghOpens.map((o) => [o.props.kind, o.props.number]), [["pr", 12], ["issue", 13]]);
  const linOpen = herdr.log.overlays.find((o) => o.mod === "linear-view" && o.kind === "dialog");
  assert.equal(linOpen?.props?.identifier, "ENG-42");
  const fileSpec = herdr.log.overlays.find((o) => o.mod === "file-view" && o.kind === "dialog");
  assert.ok(fileSpec, "expected file-view dialog overlay for local blob URL");
  assert.equal(fileSpec.props.kind, "file");
  assert.equal(fileSpec.props.path, "src/app.js");
  assert.equal(herdr.state.shared["hub.viewer.jump"]?.line, 42);

  // External non-Herdr URLs still fall back to xdg-open.
  m.view.openLink("https://example.com/docs");
  assert.ok(ran().some((c) => c === "xdg-open https://example.com/docs"), ran().join("; "));
});

test("file-view: commit viewer falls back to GitHub API patch when not available locally", async () => {
  const samplePatch = [
    "From fb89c39a7de0f7b927b49354de21986089fc0773 Mon Sep 17 00:00:00 2001",
    "From: Alice <alice@example.com>",
    "Date: Thu, 24 Dec 2026 09:43:00 -0300",
    "Subject: [PATCH] update lock secrets",
    "",
    "---",
    " flake.lock | 2 +-",
    " 1 file changed, 1 insertion(+), 1 deletion(-)",
    "",
    "diff --git a/flake.lock b/flake.lock",
    "@@ -1,2 +1,2 @@",
    "-old",
    "+new",
  ].join("\n");

  const m = await mount("file-view", {
    props: {
      kind: "commit",
      root: null,
      repoName: "o/r",
      hash: "fb89c39",
      fullHash: "fb89c39a7de0f7b927b49354de21986089fc0773",
      url: "https://github.com/o/r/commit/fb89c39a7de0f7b927b49354de21986089fc0773",
    },
    over: {
      exec: async (cmd, args) => {
        if (cmd === "gh" && args[0] === "api" && args.includes("repos/o/r/commits/fb89c39a7de0f7b927b49354de21986089fc0773")) {
          return { code: 0, stdout: samplePatch, stderr: "" };
        }
        return { code: 1, stdout: "", stderr: "" };
      },
    },
  });
  await flush();

  assert.equal(m.view.error, null);
  assert.equal(m.view.add, 1);
  assert.equal(m.view.del, 1);
  assert.equal(m.view.commitMeta?.author, "Alice");
  assert.equal(m.view.commitMeta?.subject, "update lock secrets");
  const tree = m.render();
  assert.ok(texts(tree).some((t) => t.includes("update lock secrets")));
  assert.ok(byId(tree, "v-commit-browser"), "expected Browser fallback button for commit with url");
});

test("file-view: the reload button spins long enough to be seen, but not for a change in the folder", async () => {
  const m = await mount("file-view", { props: { kind: "file", root: "/tmp", path: "a.txt" } });
  await flush();
  const spinning = () => spins(m.render(), "v-reload");
  assert.equal(spinning(), false);
  let { notified } = m.cx;
  clickId(m.render(), "v-reload", m.cx);
  assert.ok(m.cx.notified > notified, "drawn again at once");
  await flush();
  assert.equal(m.view.loading, false);
  assert.equal(spinning(), true);
  await m.advance(500);
  assert.equal(spinning(), false);
  ({ notified } = m.cx);
  m.view.load(m.cx); // what the folder watch does
  assert.equal(m.cx.notified, notified);
});

test("github-view link handler: terminal commit URL opens file-view commit overlay", async () => {
  const { handleLink } = await import("../config/mods/github-view/link.js");
  await mount("file-view");
  herdr.log.overlays.length = 0;
  const res = await handleLink({ link: { kind: "url", url: "https://github.com/o/r/commit/fb89c39a7de0" } });
  assert.equal(res, "handled");
  const spec = herdr.log.overlays.find((o) => o.mod === "file-view" && o.kind === "dialog");
  assert.ok(spec, "expected file-view dialog overlay");
  assert.equal(spec.props.kind, "commit");
  assert.equal(spec.props.repoName, "o/r");
  assert.equal(spec.props.fullHash, "fb89c39a7de0");
});

test("files-panel: collapse all counts and folds default-expanded and toggled nested files", async () => {
  const root = "/src/sepro";
  const settingsJson = JSON.stringify({
    "explorer.fileNesting.enabled": true,
    "explorer.fileNesting.expand": true,
    "explorer.fileNesting.patterns": {
      "package.json": ".dockerignore, .env.*, pnpm-lock.yaml",
    },
  });
  const m = await mount("files-panel", {
    over: {
      spaces: [{ id: "sp0", name: "sepro", folder: root, active: true, tabs: [{ id: "t0", active: true, title: "sh", panes: 1 }] }],
      panes: [{ pane: "p0", tab: "t0", cwd: root, active: true, focused: true }],
      shared: { "hub.focus": { space: "sp0", tab: "t0", pane: "p0", cwd: root } },
      files: { [`${root}/.vscode/settings.json`]: settingsJson },
      exec: async (cmd, args) => {
        if (cmd === "sh" && args[3] === root) {
          return {
            code: 0,
            stdout: "d\0apps\0f\0package.json\0f\0.dockerignore\0f\0.env.development\0",
            stderr: "",
          };
        }
        if (cmd === "sh" && args[3] === `${root}/apps`) {
          return {
            code: 0,
            stdout: "f\0package.json\0f\0pnpm-lock.yaml\0",
            stderr: "",
          };
        }
        if (cmd === "git" && args[0] === "rev-parse") return { code: 1, stdout: "", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
    },
  });
  await flush();

  // Default-expanded nested package.json enables Collapse All even with no folders open.
  let tree = m.render();
  assert.ok(byId(tree, "file-.dockerignore"), "nested child should be visible initially");
  const hasCollapseClick = (t) => byId(t, "files-collapse-all").calls.some(([c]) => c === "on_click");
  assert.ok(hasCollapseClick(tree), "collapse-all should be enabled when package.json is expanded");

  // Clicking Collapse All folds package.json and disables the button.
  clickId(tree, "files-collapse-all", m.cx);
  tree = m.render();
  assert.equal(byId(tree, "file-.dockerignore"), undefined, "nested child should be hidden after collapseAll");
  assert.ok(!hasCollapseClick(tree), "collapse-all should be disabled once everything is folded");

  // Re-expanding package.json via its chevron re-enables Collapse All.
  clickId(tree, "nest-package.json", m.cx);
  tree = m.render();
  assert.ok(byId(tree, "file-.dockerignore"), "nested child should be visible after toggling open");
  assert.ok(hasCollapseClick(tree), "collapse-all should be enabled after expanding nested file");

  // Expanding a subfolder with its own nested package.json and collapsing all folds both folders and nested files.
  clickId(tree, "file-apps", m.cx);
  await flush();
  tree = m.render();
  assert.ok(byId(tree, "file-apps/pnpm-lock.yaml"), "subfolder nested child should be visible");
  clickId(tree, "files-collapse-all", m.cx);
  tree = m.render();
  assert.equal(m.view.folders.size, 0);
  assert.equal(byId(tree, "file-.dockerignore"), undefined);
  assert.equal(byId(tree, "file-apps/package.json"), undefined);
  assert.ok(!hasCollapseClick(tree));

  // Re-opening the subfolder keeps its nested package.json collapsed.
  clickId(tree, "file-apps", m.cx);
  await flush();
  tree = m.render();
  assert.ok(byId(tree, "file-apps/package.json"));
  assert.equal(byId(tree, "file-apps/pnpm-lock.yaml"), undefined);
});

test("viewer overlays: file-view, github-view, insights, and linear-view expose close buttons and Esc closes", async () => {
  const cases = [
    ["file-view", { kind: "file", root: "/tmp", path: "readme.md", overlay: "ov-file" }, "v-close"],
    ["github-view", { kind: "pr", repoName: "o/r", repo: "/src/r", number: 7, title: "Demo", overlay: "ov-gh" }, "ghv-close"],
    ["github-view", { kind: "insights", repoName: "o/r", repo: "/src/r", overlay: "ov-ins" }, "ins-close"],
    ["linear-view", { identifier: "COR-9", title: "Demo", overlay: "ov-lin" }, "linv-close"],
  ];
  for (const [mod, props, closeId] of cases) {
    const m = await mount(mod, { props });
    herdr.log.closedOverlays.length = 0;
    const tree = m.render();
    assert.ok(byId(tree, closeId), `${mod} should render ${closeId} in overlay mode`);
    clickId(tree, closeId, m.cx);
    assert.deepEqual(herdr.log.closedOverlays, [props.overlay], `${mod} ${closeId} should close overlay`);

    herdr.log.closedOverlays.length = 0;
    const onKeyDown = (tree.$ ?? tree).calls.find(([n]) => n === "on_key_down")?.[1]?.[0];
    assert.ok(onKeyDown, `${mod} should bind Escape key handler in overlay mode`);
    onKeyDown({ key: "escape" }, m.cx);
    assert.deepEqual(herdr.log.closedOverlays, [props.overlay], `${mod} Escape should close overlay`);
  }
});

test("bare-repo hub space: status-bar, github-panel, panel-rail, quick-open, changes-panel, and space menu all resolve the repo", async () => {
  const hubDir = "/src/sepro-bare";
  const spacesList = [{ id: "sp0", name: "sepro", folder: hubDir, active: true, tabs: [{ id: "t0", active: true, title: "sh", panes: 1 }] }];
  const panesList = [{ pane: "p0", tab: "t0", cwd: hubDir, kind: "terminal", active: true }];
  const focusedState = { pane: "p0", cwd: hubDir, terminal: "term0" };
  let gitStatusCalls = 0;

  const bareExec = async (cmd, args, opts) => {
    if (cmd === "git" && args.includes("--show-toplevel")) {
      return { code: 128, stdout: "", stderr: "fatal: this operation must be run in a work tree\n" };
    }
    if (cmd === "git" && args.includes("--git-common-dir")) {
      return { code: 0, stdout: `${hubDir}/.git\n`, stderr: "" };
    }
    if (cmd === "git" && args.includes("get-url")) {
      return { code: 0, stdout: "https://github.com/sepro-dev/sepro.git\n", stderr: "" };
    }
    if (cmd === "git" && args.includes("status")) {
      gitStatusCalls++;
      return { code: 128, stdout: "", stderr: "fatal: this operation must be run in a work tree\n" };
    }
    if (cmd === "git" && args.includes("--verify") && args.includes("HEAD")) {
      return { code: 0, stdout: "0123456789abcdef0123456789abcdef01234567\n", stderr: "" };
    }
    if (cmd === "git" && args.includes("symbolic-ref")) {
      return { code: 0, stdout: "main\n", stderr: "" };
    }
    if (cmd === "git" && args.includes("branch")) {
      return { code: 0, stdout: "*\tmain\n \tfeat/x\n", stderr: "" };
    }
    if (cmd === "git" && args.includes("remote") && args.includes("-v")) {
      return { code: 0, stdout: "origin\thttps://github.com/sepro-dev/sepro.git (fetch)\n", stderr: "" };
    }
    if (cmd === "git" && args.includes("log")) {
      return { code: 0, stdout: "0123456789abcdef0123456789abcdef01234567\x1f0123456\x1f\x1fHEAD -> main\x1f1700000000\x1fdev\x1f1h\x1f2026-12-24\x1finit\0", stderr: "" };
    }
    if (cmd === "git" && args.includes("worktree")) {
      return {
        code: 0,
        stdout: [
          `worktree ${hubDir}`,
          "bare",
          "",
          `worktree ${hubDir}/main`,
          "HEAD 0123456789abcdef0123456789abcdef01234567",
          "branch refs/heads/main",
          "",
        ].join("\n"),
        stderr: "",
      };
    }
    if (cmd === "python3" && (args[1] === "snapshot" || args[1] === "sync")) {
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          repo: "sepro-dev/sepro",
          prs: [{ kind: "pr", number: 42, title: "Bare hub PR", state: "OPEN", repo: hubDir, repoName: "sepro-dev/sepro", labels: [], updatedAt: 2000 }],
          issues: [{ kind: "issue", number: 99, title: "Bare hub issue", state: "OPEN", repo: hubDir, repoName: "sepro-dev/sepro", labels: [], updatedAt: 2000 }],
          prTotal: 1,
          issueTotal: 1,
          prHasMore: false,
          issueHasMore: false,
          pageSize: 30,
          totalIndexed: 2,
          commentsIndexed: 0,
          syncedAt: 2000,
          backfillDone: true,
        }),
        stderr: "",
      };
    }
    if (cmd === "python3" && args[1] === "query") {
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          items: [{ kind: "pr", number: 42, title: "Bare hub PR", state: "OPEN", repo: hubDir, repoName: "sepro-dev/sepro", labels: [], updatedAt: 2000 }],
          total: 1,
        }),
        stderr: "",
      };
    }
    if (cmd === "gh" && args[0] === "search") return { code: 0, stdout: "[]", stderr: "" };
    if (cmd === "rg") return { code: 0, stdout: "main/package.json\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };

  // 1. status-bar resolves the bare hub root and publishes hub.github for it.
  const sb = await mount("status-bar", {
    over: { spaces: spacesList, panes: panesList, focused: focusedState, shared: {}, exec: bareExec },
  });
  sb.view.github.refresh(sb.cx, false);
  await flush();
  const gh = herdr.state.shared["hub.github"];
  assert.equal(gh?.spaceRepos?.sp0, hubDir, "status-bar must map the bare-hub space to its hub root");
  assert.equal(gh?.repos?.[hubDir]?.name, "sepro-dev/sepro");
  assert.equal(gh?.repos?.[hubDir]?.prTotal, 1);
  assert.equal(gh?.repos?.[hubDir]?.issueTotal, 1);

  // 2. github-panel renders the PRs instead of "No GitHub repository in this space".
  const gp = await mount("github-panel", {
    over: { spaces: spacesList, panes: panesList, focused: focusedState, shared: { "hub.github": gh }, exec: bareExec },
  });
  const gpText = texts(gp.render()).join(" ");
  assert.ok(!gpText.includes("No GitHub repository in this space"), "github-panel must recognize bare hub repo");
  assert.ok(gpText.includes("Bare hub PR"), "github-panel must render cached PRs for bare hub");

  // 3. panel-rail shows GitHub count and skips `git status` on the bare hub.
  gitStatusCalls = 0;
  const rail = await mount("panel-rail", {
    over: { spaces: spacesList, panes: panesList, focused: focusedState, shared: { "hub.github": gh }, exec: bareExec },
  });
  rail.view.refreshChanges(rail.cx);
  await flush();
  const railText = texts(rail.render()).join(" ");
  assert.ok(railText.includes("2"), "panel-rail GitHub badge should show PR + issue count (2)");
  assert.equal(gitStatusCalls, 0, "panel-rail must not run git status on a bare hub");

  // 4. quick-open # mode finds the bare hub's PRs.
  const qo = await mount("quick-open", {
    props: { overlay: "ov-qo" },
    over: { spaces: spacesList, panes: panesList, focused: focusedState, shared: { "hub.github": gh }, exec: bareExec },
  });
  await flush();
  qo.view.input.set_value("#42");
  qo.view.input.emit("change", qo.cx);
  await qo.advance(50);
  await flush();
  const qoText = texts(qo.render()).join(" ");
  assert.ok(!qoText.includes("No GitHub repository in this space"), "quick-open # mode must find bare hub repo");
  assert.ok(qoText.includes("Bare hub PR"));

  // 5. changes-panel recognizes the bare hub (shows bare notice + graph/branches, hides commit box, skips git status).
  gitStatusCalls = 0;
  const cp = await mount("changes-panel", {
    over: { spaces: spacesList, panes: panesList, focused: focusedState, shared: {}, exec: bareExec },
  });
  await flush();
  const cpTree = cp.render();
  const cpText = texts(cpTree).join(" ");
  assert.equal(cp.view.isBare, true);
  assert.equal(cp.view.root, hubDir);
  assert.equal(gitStatusCalls, 0, "changes-panel must not run git status on a bare hub");
  assert.ok(!cpText.includes("Not a git repository"), "changes-panel must not treat bare hub as non-repo");
  assert.ok(cpText.includes("Bare repository"), "changes-panel should explain bare repo state");
  assert.equal(byId(cpTree, "commit"), undefined, "commit button should be hidden on bare hub");
  assert.equal(cp.view.extra.graph.length, 1, "commit graph should still load on bare hub");

  // 6. space-list context menu on a bare hub exposes New/Open worktree pointing at the linked main worktree, without Remove worktree.
  const menu = await mount("space-list", {
    props: { overlayMode: "context-menu", overlay: "ov-menu", spaceId: "sp0", spaceName: "sepro", folder: hubDir, gitKind: "bare" },
    over: { spaces: spacesList, panes: panesList, focused: focusedState, shared: {}, exec: bareExec },
  });
  await flush();
  const menuTree = menu.render();
  assert.ok(byId(menuTree, "sm-wt-new"), "bare hub context menu should offer New worktree");
  assert.ok(byId(menuTree, "sm-wt-open"), "bare hub context menu should offer Open worktree");
  assert.equal(byId(menuTree, "sm-wt-rm"), undefined, "bare hub context menu must not offer Remove worktree");
  herdr.log.overlays.length = 0;
  clickId(menuTree, "sm-wt-open", menu.cx);
  assert.equal(herdr.log.overlays.at(-1)?.props?.folder, `${hubDir}/main`, "worktree overlay should receive linked worktree folder");
});

test("bare-repo hub: pull runs in the worktree on the hub's branch, from the changes panel and the space list", async () => {
  const hubDir = "/src/pull-hub";
  const pulls = [];
  // Reading the hub's HEAD touches the disk, so wait for the outcome, not a number of ticks.
  const until = async (done) => {
    for (let i = 0; i < 400 && !done(); i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(done(), `timed out: ${done}`);
  };
  let behind = 2, worktrees = `worktree ${hubDir}\nbare\n\nworktree ${hubDir}/main\nHEAD 0123\nbranch refs/heads/main\n\n`;
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const noTree = { code: 128, stdout: "", stderr: "fatal: this operation must be run in a work tree\n" };
  const over = {
    spaces: [{ id: "sp0", name: "pull-hub", folder: hubDir, active: true, tabs: [{ id: "t0", active: true, title: "sh", panes: 1 }] }],
    panes: [{ pane: "p0", tab: "t0", cwd: hubDir, kind: "terminal", active: true }],
    focused: { pane: "p0", cwd: hubDir, terminal: "term0" },
    shared: {},
    exec: async (cmd, args, opts) => {
      if (cmd !== "git") return ok();
      if (args[0] === "pull") {
        pulls.push([opts.cwd, ...args]);
        if (opts.cwd === hubDir) return noTree;
        behind = 0;
        return ok();
      }
      if (args.includes("--show-toplevel")) return noTree;
      if (args.includes("--git-common-dir")) return ok(args.includes("--git-dir") ? `${hubDir}/.git\n${hubDir}/.git\n` : `${hubDir}/.git\n`);
      if (args.includes("symbolic-ref")) return ok(args.includes("--short") ? "main\n" : "refs/heads/main\n");
      if (args.includes("for-each-ref")) return ok(behind ? `behind ${behind}\n` : "\n");
      if (args.includes("worktree")) return ok(worktrees);
      if (args.includes("--verify")) return ok("0123456789abcdef0123456789abcdef01234567\n");
      return ok();
    },
  };

  const cp = await mount("changes-panel", { over });
  await until(() => cp.view.isBare && !cp.view.loading);
  // The graph's header is the trigger of its right-click menu.
  const headers = [...walk(cp.render())].filter((n) => n.calls).flatMap((n) => called(n, "trigger")).map(([el]) => el);
  clickId(headers.find((el) => byId(el, "graph-pull")), "graph-pull", cp.cx);
  await until(() => pulls.length && !cp.view.busy && !cp.view.loading);
  assert.deepEqual(pulls, [[`${hubDir}/main`, "pull", "--ff-only"]]);
  assert.equal(cp.view.note, null);

  behind = 2;
  pulls.length = 0;
  const sl = await mount("space-list", { over });
  const hubKey = JSON.stringify([null, hubDir]);
  const settled = () => !sl.view.gitSyncing.size && !sl.view.refreshing;
  await until(settled);
  await sl.view.check(hubKey, sl.cx);
  assert.equal(sl.view.git[hubKey].behind, 2, "the hub shows how far its branch is behind");
  clickId(sl.render(), "git-pull-sp0", sl.cx);
  await until(settled);
  assert.deepEqual(pulls, [[`${hubDir}/main`, "pull", "--ff-only"]]);
  assert.equal(herdr.log.notified.at(-1)?.level, "success");
  assert.equal(sl.view.git[hubKey].behind, 0, "the count clears after the pull");
  assert.equal(byId(sl.render(), "git-pull-sp0"), undefined);

  // No worktree on the branch: say what to do instead of git's error.
  behind = 1;
  worktrees = `worktree ${hubDir}\nbare\n\n`;
  pulls.length = 0;
  await sl.view.check(hubKey, sl.cx);
  clickId(sl.render(), "git-pull-sp0", sl.cx);
  await until(settled);
  assert.equal(pulls.length, 0);
  assert.match(herdr.log.notified.at(-1)?.body ?? "", /No worktree has main checked out/);
});

test("files-panel: a bare hub nests files by the settings of the worktree on its branch", async () => {
  const hub = "/src/nest-hub";
  const settingsFor = (pattern) => JSON.stringify({
    "explorer.fileNesting.enabled": true,
    "explorer.fileNesting.expand": false,
    "explorer.fileNesting.patterns": { "package.json": pattern },
  });
  const listings = { [hub]: "d\0main\0", [`${hub}/main`]: "f\0package.json\0f\0turbo.json\0f\0README.md\0" };
  const m = await mount("files-panel", {
    over: {
      spaces: [{ id: "sp0", name: "nest-hub", folder: hub, active: true, tabs: [{ id: "t0", active: true, title: "sh", panes: 1 }] }],
      panes: [{ pane: "p0", tab: "t0", cwd: hub, active: true, focused: true }],
      shared: { "hub.focus": { space: "sp0", tab: "t0", pane: "p0", cwd: hub } },
      files: {
        [`${hub}/main/.vscode/settings.json`]: settingsFor("*.json"),
        [`${hub}/feat/.vscode/settings.json`]: settingsFor("*.md"),
      },
      exec: async (cmd, args) => {
        if (cmd === "sh" && listings[args[3]]) return { code: 0, stdout: listings[args[3]], stderr: "" };
        if (args.includes("--show-toplevel")) return { code: 128, stdout: "", stderr: "fatal: this operation must be run in a work tree\n" };
        if (args.includes("--git-common-dir")) return { code: 0, stdout: `${hub}/.git\n`, stderr: "" };
        if (args.includes("symbolic-ref")) return { code: 0, stdout: "main\n", stderr: "" };
        if (args.includes("worktree")) {
          return { code: 0, stdout: `worktree ${hub}\nbare\n\nworktree ${hub}/feat\nHEAD 1\nbranch refs/heads/feat\n\nworktree ${hub}/main\nHEAD 2\nbranch refs/heads/main\n\n`, stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    },
  });
  const until = async (done) => {
    for (let i = 0; i < 400 && !done(); i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(done(), `timed out: ${done}`);
  };
  await until(() => m.view.nesting.enabled && !m.view.loading);
  clickId(m.render(), "file-main", m.cx);
  await until(() => byId(m.render(), "file-main/package.json"));
  const tree = m.render();
  assert.ok(byId(tree, "nest-main/package.json"), "package.json should hold nested files");
  assert.equal(byId(tree, "file-main/turbo.json"), undefined, "turbo.json should be folded under package.json");
  assert.ok(byId(tree, "file-main/README.md"), "another worktree's patterns must not apply");
});

test("changes-panel: a failed pull's error stays until the branch moves on", async () => {
  let ab = "+2 -0", files = "", oid = "a".repeat(40);
  const exec = async (cmd, args) => {
    if (cmd !== "git") return { code: 1, stdout: "", stderr: "" };
    if (args.includes("--show-toplevel")) return { code: 0, stdout: "/src/r\n", stderr: "" };
    if (args.includes("pull")) { ab = "+2 -3"; return { code: 128, stdout: "", stderr: "fatal: Not possible to fast-forward, aborting." }; }
    if (args.includes("status")) return { code: 0, stdout: `# branch.oid ${oid}\0# branch.head main\0# branch.upstream origin/main\0# branch.ab ${ab}\0${files}`, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const m = await mount("changes-panel", { over: { exec } }), v = m.view;
  const again = async () => { v.refresh(m.cx, true); await flush(); };
  await again();
  v.pull(m.cx);
  await flush();
  assert.match(v.note, /Not possible to fast-forward/, "what the pull fetched does not hide its error");
  files = "? new.txt\0";
  await again();
  assert.ok(v.note, "nor does an edited file");
  ab = "+2 -0"; oid = "b".repeat(40);
  await again();
  assert.equal(v.note, null, "rebased in a terminal");
});
