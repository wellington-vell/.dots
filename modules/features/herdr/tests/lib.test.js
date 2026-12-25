// What the mods share through lib/.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { setup, hubLayout, mount, flush } from "./support/mount.js";
import { NOW } from "./support/fixture.js";
import { calls, log, state, resetCalls, setShared } from "./support/fake-herdr.js";
import { publish, published } from "../lib/published.js";
import { nextReading, publishReading, systemReading } from "../lib/system-feed.js";
import { cleanForMatch, extractNeedles } from "../lib/terminal-jump.js";
import { bareHubRoot, changesState, clearGitRoot, nextChanges, publishChanges, resolveGitRepo, resolveGitRoot } from "../lib/git.js";
import { gitPull } from "../lib/git-sync.js";
import { location } from "../lib/workspace.js";
import { narrow, panelHidden } from "../lib/layout-feed.js";
import { openTabOrSpace } from "../lib/launch.js";
import { refreshDue } from "../lib/folder-watch.js";
import { shortcuts } from "../lib/shortcuts.js";
import { parsePorcelainV2 } from "../config/mods/changes-panel/main.js";
import { isRelevantGitChange, parseTrackCounts } from "../config/mods/space-list/git-probe.js";
import { analyzeBottlenecks } from "../config/mods/usage-meter/insights.js";
import { cleanImageLabel, fmtDur, hashStr, isLightHex } from "../lib/rich/util.js";
import { parseMarkdownBlocks } from "../lib/rich/markdown.js";
import { parseHtmlDocument } from "../lib/rich/html.js";

beforeEach(() => setup());

test("published: shares in-VM values without copying and skips unchanged publishes", () => {
  assert.equal(publish("big", { n: 1 }), true);
  const afterFirst = log.setShared.length;
  // Unchanged publish is a no-op (no extra setShared writes or global redraws).
  assert.equal(publish("big", { n: 1 }), false);
  assert.equal(log.setShared.length, afterFirst);
  resetCalls();
  // Same-VM readers get the published value without copying through shared().
  assert.deepEqual(published("big"), { n: 1 });
  assert.equal(published("big"), published("big"));
  assert.equal(calls["shared:big"] ?? 0, 0);
  // Persisted/externally stamped values copy once per version.
  setShared("ext", { n: 7 });
  setShared("ext.rev", "persisted-v1");
  resetCalls();
  assert.deepEqual(published("ext"), { n: 7 });
  assert.equal(published("ext"), published("ext"));
  assert.equal(calls["shared:ext"], 1);
  assert.equal(publish("big", { n: 2 }), true);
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

test("html: parses semantic blocks, nav links, css image grids, and ignores hidden dialogs and scripts", () => {
  const doc = parseHtmlDocument(`<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>SEPRO 01</title>
    <style>.g{display:grid;grid-template-columns:1fr 1fr;gap:12px}@media(max-width:900px){.g{grid-template-columns:1fr}}</style>
    <main>
      <nav><a href="vistas-02.html">Ver a SEPRO 02</a></nav>
      <h1>SEPRO 01: foto &amp; cen&#225;rio</h1>
      <p><b>Resumo:</b> 2 * 3 com <code>preto/original</code> e <a href="notas.md">notas</a>.</p>
      <section>
        <h2>De cima</h2>
        <div class="g">
          <figure><img src="foto/01.jpg" alt="Foto"><figcaption>Foto aérea</figcaption></figure>
          <figure><img src="novo/01.jpg" alt="Novo"><figcaption>Botão novo</figcaption></figure>
        </div>
      </section>
      <pre><code class="language-js">const x = 1;</code></pre>
      <table><tr><th>Col</th><th>Val</th></tr><tr><td>A</td><td>1</td></tr></table>
      <ul><li>um</li><li>dois</li></ul>
    </main>
    <dialog><img alt="" src="hidden.jpg"></dialog>
    <script>alert(1)</script></html>`);
  assert.equal(doc.title, "SEPRO 01");
  assert.equal(doc.hasGallery, true);
  assert.deepEqual(doc.blocks[0], { type: "html_nav", links: [{ label: "Ver a SEPRO 02", href: "vistas-02.html" }] });
  assert.deepEqual(doc.blocks[1], { type: "heading", level: 1, text: "SEPRO 01: foto & cenário" });
  assert.equal(doc.blocks[2].type, "paragraph");
  assert.ok(doc.blocks[2].text.includes("<b>Resumo:</b>"));
  assert.ok(doc.blocks[2].text.includes("<code>preto/original</code>"));
  assert.ok(doc.blocks[2].text.includes('<a href="notas.md">notas</a>'));
  const gallery = doc.blocks.find((b) => b.type === "html_gallery");
  assert.equal(gallery.cols, 2);
  assert.deepEqual(gallery.items.map((x) => [x.src, x.caption]), [
    ["foto/01.jpg", "Foto aérea"],
    ["novo/01.jpg", "Botão novo"],
  ]);
  assert.deepEqual(doc.mediaList.map((m) => m.src), ["foto/01.jpg", "novo/01.jpg"]);
  assert.equal(doc.blocks.find((b) => b.type === "code")?.lang, "js");
  assert.equal(doc.blocks.find((b) => b.type === "table")?.rows[0][0], "A");
  assert.equal(doc.blocks.find((b) => b.type === "list")?.items.length, 2);
  assert.equal(doc.isDynamic, false);
});

test("html: detects JS-rendered pages and separates select options cleanly", () => {
  const doc = parseHtmlDocument(`<!doctype html><html><body>
    <div><b>Galeria</b><button>Tema escuro</button></div>
    <div><label>Situação <select><option>Com fotos</option><option>Sem fotos</option><option>Envio com falha</option></select></label></div>
    <main id="app"></main>
    <script>document.querySelector("#app").innerHTML = "<h1>Loaded</h1>";</script>
  </body></html>`);
  assert.equal(doc.isDynamic, true);
  const allText = doc.blocks.map((b) => b.text || "").join(" ");
  assert.ok(allText.includes("Com fotos | Sem fotos | Envio com falha"), allText);
  assert.ok(!allText.includes("Com fotosSem fotos"), allText);
});

test("openTabOrSpace: opens a tab in an existing space, or starts a new space when needed", () => {
  openTabOrSpace({ space: "sp0", spaceName: ".dots", machine: "", name: "perf · fix herdr", folder: "/home/me/.dots", argv: ["claude"], task: "fix" });
  assert.deepEqual(log.run.at(-1), [
    "tab.new",
    { space: "sp0", name: "perf · fix herdr", folder: "/home/me/.dots", argv: ["claude"], task: "fix" },
  ]);

  openTabOrSpace({ spaceName: ".dots", createSpace: true, machine: "", name: "perf · fix herdr", folder: "/home/me/.dots", argv: ["claude"], task: "fix" });
  assert.deepEqual(log.run.at(-1), [
    "space.new",
    { name: ".dots", folder: "/home/me/.dots", tab: "perf · fix herdr", argv: ["claude"], task: "fix", machine: "" },
  ]);

  state.spaces = [];
  openTabOrSpace({ name: "review", folder: "/tmp/repo", argv: ["claude"], task: "go" });
  assert.deepEqual(log.run.at(-1), [
    "space.new",
    { folder: "/tmp/repo", tab: "review", argv: ["claude"], task: "go" },
  ]);

  // Antigravity (`agy`) rejects bare positional prompts and needs `--prompt-interactive`.
  openTabOrSpace({ space: "sp0", name: "perf · fix herdr", folder: "/home/me/.dots", argv: ["agy", "--model", "gemini-4-neon-high"], task: "fix it" });
  assert.deepEqual(log.run.at(-1), [
    "tab.new",
    { space: "sp0", name: "perf · fix herdr", folder: "/home/me/.dots", argv: ["agy", "--model", "gemini-4-neon-high", "--prompt-interactive", "fix it"] },
  ]);
});

test("changes feed: updates panel-rail in-VM without triggering global setShared redraws", async () => {
  const before = log.setShared.length;
  let woken = 0;
  nextChanges().then(() => { woken++; });
  publishChanges('{"cwd":"/repo/a","on":null}', "/repo/a", 3);
  await flush();
  assert.equal(woken, 1);
  assert.deepEqual(changesState(), { key: '{"cwd":"/repo/a","on":null}', root: "/repo/a", count: 3 });
  // Identical update does not wake listeners again.
  nextChanges().then(() => { woken++; });
  publishChanges('{"cwd":"/repo/a","on":null}', "/repo/a", 3);
  await flush();
  assert.equal(woken, 1);
  assert.equal(log.setShared.length, before, "publishChanges never writes shared state");
});

test("resolveGitRoot: caches roots and non-repos across callers and invalidates on force", async () => {
  let runs = 0;
  clearGitRoot("/repo/cached", null);
  clearGitRoot("/tmp/not-a-repo", null);
  state.exec = async (cmd, args, opts) => {
    runs++;
    if (opts?.cwd === "/repo/cached") return { code: 0, stdout: "/repo/cached\n", stderr: "" };
    return { code: 128, stdout: "", stderr: "fatal: not a git repository (or any of the parent directories): .git\n" };
  };
  assert.equal(await resolveGitRoot("/repo/cached"), "/repo/cached");
  assert.equal(await resolveGitRoot("/repo/cached"), "/repo/cached");
  assert.equal(runs, 1);
  assert.equal(await resolveGitRoot("/tmp/not-a-repo"), null);
  assert.equal(await resolveGitRoot("/tmp/not-a-repo"), null);
  assert.equal(runs, 2);
  assert.equal(await resolveGitRoot("/repo/cached", null, { force: true }), "/repo/cached");
  assert.equal(runs, 3);
  assert.equal(globalThis[Symbol.for("herdr.gitRootsPending.v1")], undefined, "in-flight promises must stay module-local across mod reloads");
});

test("parsePorcelainV2: extracts branch metadata, staged/unstaged, renames, conflicts, and untracked", () => {
  const out = [
    "# branch.oid 0123456789abcdef0123456789abcdef01234567",
    "# branch.head feat/perf",
    "# branch.upstream origin/feat/perf",
    "# branch.ab +2 -1",
    "1 M. N... 100644 100644 100644 aaa bbb src/staged file.js",
    "1 .M N... 100644 100644 100644 aaa bbb src/unstaged.js",
    "1 AM N... 100644 100644 100644 aaa bbb src/both.js",
    "2 R. N... 100644 100644 100644 aaa bbb R100 src/new name.js",
    "src/old name.js",
    "u UU N... 100644 100644 100644 100644 aaa bbb ccc src/conflict.js",
    "? src/untracked.js",
    "",
  ].join("\0");
  const parsed = parsePorcelainV2(out);
  assert.equal(parsed.headHash, "0123456789abcdef0123456789abcdef01234567");
  assert.equal(parsed.branch, "feat/perf");
  assert.equal(parsed.upstream, "origin/feat/perf");
  assert.deepEqual(parsed.staged.map((f) => [f.path, f.status, f.from]), [
    ["src/both.js", "A", null],
    ["src/new name.js", "R", "src/old name.js"],
    ["src/staged file.js", "M", null],
  ]);
  assert.deepEqual(parsed.unstaged.map((f) => [f.path, f.status, Boolean(f.fresh), Boolean(f.conflict)]), [
    ["src/both.js", "M", false, false],
    ["src/conflict.js", "!", false, true],
    ["src/unstaged.js", "M", false, false],
    ["src/untracked.js", "U", true, false],
  ]);

  const initial = parsePorcelainV2("# branch.oid (initial)\0# branch.head (detached)\0");
  assert.equal(initial.headHash, null);
  assert.equal(initial.branch, null);
  assert.equal(initial.upstream, null);
});

test("parseTrackCounts: parses git for-each-ref upstream:track strings without rev-list", () => {
  assert.deepEqual(parseTrackCounts("ahead 3, behind 2\n"), [3, 2]);
  assert.deepEqual(parseTrackCounts("ahead 4"), [4, 0]);
  assert.deepEqual(parseTrackCounts("behind 1"), [0, 1]);
  assert.deepEqual(parseTrackCounts("gone"), [0, 0]);
  assert.deepEqual(parseTrackCounts(""), [0, 0]);
});

test("space-list: check() reuses cached repo root and avoids git rev-list", async () => {
  const cmds = [];
  const m = await mount("space-list", {
    over: {
      exec: async (cmd, args) => {
        cmds.push([cmd, ...args]);
        if (args.includes("--show-toplevel")) return { code: 0, stdout: "/repo/a\n", stderr: "" };
        if (args.includes("--git-common-dir")) return { code: 0, stdout: "/repo/a/.git\n", stderr: "" };
        if (args.includes("symbolic-ref")) return { code: 0, stdout: "refs/heads/main\n", stderr: "" };
        if (args.includes("for-each-ref")) return { code: 0, stdout: "ahead 2\n", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
    },
  });
  const key = JSON.stringify([null, "/repo/a"]);
  assert.equal(await m.view.check(key, m.cx), true);
  assert.equal(m.view.git[key].branch, "main");
  assert.equal(m.view.git[key].ahead, 2);
  cmds.length = 0;
  // Second check with unchanged state skips rev-parse and reports no change.
  assert.equal(await m.view.check(key, m.cx), false);
  assert.equal(cmds.some((c) => c.includes("rev-parse")), false, "cached root skips rev-parse");
  assert.equal(cmds.some((c) => c.includes("rev-list")), false, "for-each-ref replaces rev-list");
});

test("usage-meter: collapsed rail skips agents() subscription and analysis", async () => {
  publishReading(null);
  const m = await mount("usage-meter", {
    over: { shared: { "hub.sidebar.hiding": { narrow: true }, "hub.usage": {}, "hub.settings": {} } },
  });
  m.render();
  resetCalls();
  m.render();
  assert.equal(calls.agents ?? 0, 0, "collapsed rail should not subscribe to agents()");
});

test("status-bar: slugOf skips gh repo view when repo has no origin remote", async () => {
  const cmds = [];
  const m = await mount("status-bar", {
    over: {
      exec: async (cmd, args) => {
        cmds.push([cmd, ...args]);
        if (cmd === "git" && args.includes("get-url")) return { code: 2, stdout: "", stderr: "error: No such remote 'origin'\n" };
        return { code: 1, stdout: "", stderr: "unexpected" };
      },
    },
  });
  cmds.length = 0;
  assert.equal(await m.view.github.slugOf("/tmp/local-only"), null);
  assert.equal(cmds.some((c) => c[0] === "gh"), false, "must not spawn gh repo view when origin remote is absent");
});

test("bareHubRoot: normalizes .git, .bare, and standalone bare git dirs", () => {
  assert.equal(bareHubRoot("/home/well/Projects/sepro/.git"), "/home/well/Projects/sepro");
  assert.equal(bareHubRoot("/home/well/Projects/sepro/.git/"), "/home/well/Projects/sepro");
  assert.equal(bareHubRoot("/home/well/Projects/foo/.bare"), "/home/well/Projects/foo");
  assert.equal(bareHubRoot("/srv/git/bar.git"), "/srv/git/bar.git");
  assert.equal(bareHubRoot(""), null);
});

test("gitPull: runs in the folder, or for a bare hub in the worktree on its branch", async () => {
  const list = [
    "worktree /repo/hub\nbare",
    "worktree /repo/gone\nHEAD 1\nbranch refs/heads/old\nprunable gitdir file points to non-existent location",
    "worktree /repo/hub/epic main\nHEAD 2\nbranch refs/heads/epic/main\nlocked",
    "worktree /repo/hub/main\nHEAD 3\nbranch refs/heads/main",
  ].join("\n\n") + "\n\n";
  const pulls = [];
  state.exec = async (_cmd, args, opts) => {
    if (args[0] === "pull") pulls.push([opts.cwd, opts.on, ...args]);
    return { code: 0, stdout: args.includes("worktree") ? list : "", stderr: "" };
  };
  await gitPull({ cwd: "/repo/plain", on: "box" });
  await gitPull({ cwd: "/repo/hub", bare: true, branch: "main" });
  await gitPull({ cwd: "/repo/hub", bare: true, branch: "epic/main", from: ["origin", "epic/main"] });
  assert.deepEqual(pulls, [
    ["/repo/plain", "box", "pull", "--ff-only"],
    ["/repo/hub/main", null, "pull", "--ff-only"],
    ["/repo/hub/epic main", null, "pull", "--ff-only", "origin", "epic/main"],
  ]);
  await assert.rejects(gitPull({ cwd: "/repo/hub", bare: true, branch: "dev" }), /No worktree has dev checked out/);
  await assert.rejects(gitPull({ cwd: "/repo/hub", bare: true, branch: "old" }), /No worktree has old/, "its folder is gone");
  assert.equal(pulls.length, 3);
});

test("resolveGitRoot / resolveGitRepo: handles bare-repo hubs while keeping worktree-only callers null", async () => {
  clearGitRoot("/repo/bare-hub");
  clearGitRoot("/repo/bare-first");
  clearGitRoot("/repo/bare-dotbare");
  clearGitRoot("/tmp/plain-dir");
  let runs = 0;
  state.exec = async (_cmd, args, opts) => {
    runs++;
    if (opts?.cwd === "/tmp/plain-dir") {
      return { code: 128, stdout: "", stderr: "fatal: not a git repository (or any of the parent directories): .git\n" };
    }
    if (args.includes("--show-toplevel")) {
      return { code: 128, stdout: "", stderr: "fatal: this operation must be run in a work tree\n" };
    }
    if (args.includes("--git-common-dir")) {
      if (opts?.cwd === "/repo/bare-dotbare") return { code: 0, stdout: "/repo/bare-dotbare/.bare\n", stderr: "" };
      return { code: 0, stdout: `${opts?.cwd}/.git\n`, stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "unexpected" };
  };

  // Worktree-only caller caches non-worktree error without re-spawning git.
  assert.equal(await resolveGitRoot("/repo/bare-hub"), null);
  assert.equal(await resolveGitRoot("/repo/bare-hub"), null);
  assert.equal(runs, 1);

  // Repo-capable caller upgrades the barePending cache entry via a single --git-common-dir call.
  assert.equal(await resolveGitRepo("/repo/bare-hub"), "/repo/bare-hub");
  assert.equal(runs, 2);
  assert.equal(await resolveGitRepo("/repo/bare-hub"), "/repo/bare-hub");
  assert.equal(await resolveGitRoot("/repo/bare-hub"), null);
  assert.equal(runs, 2, "both callers hit cache after bare root is resolved");

  // Calling resolveGitRepo first populates both repo and worktree=null in cache.
  runs = 0;
  assert.equal(await resolveGitRepo("/repo/bare-first"), "/repo/bare-first");
  assert.equal(runs, 2);
  assert.equal(await resolveGitRoot("/repo/bare-first"), null);
  assert.equal(runs, 2, "subsequent resolveGitRoot hits cache with 0 extra spawns");

  // .bare layout resolves to its parent hub directory.
  assert.equal(await resolveGitRepo("/repo/bare-dotbare"), "/repo/bare-dotbare");

  // Plain non-git directories fail in 1 git call for both resolveGitRepo and resolveGitRoot.
  runs = 0;
  assert.equal(await resolveGitRepo("/tmp/plain-dir"), null);
  assert.equal(await resolveGitRoot("/tmp/plain-dir"), null);
  assert.equal(runs, 1, "non-git dir must not run --git-common-dir fallback");
});

test("space-list: isRelevantGitChange ignores index/object churn, recognizes bare hubs, and nests linked worktrees under them", async () => {
  assert.equal(isRelevantGitChange(["/repo/.git/index", "/repo/.git/index.lock", "/repo/.git/objects/ab/cd"], "/repo/.git"), false);
  assert.equal(isRelevantGitChange(["/repo/.git/COMMIT_EDITMSG"], "/repo/.git"), false);
  assert.equal(isRelevantGitChange(["/repo/.git/HEAD"], "/repo/.git"), true);
  assert.equal(isRelevantGitChange(["/repo/.git/refs/heads/main"], "/repo/.git"), true);
  assert.equal(isRelevantGitChange(["/repo/.git/packed-refs"], "/repo/.git"), true);
  assert.equal(isRelevantGitChange(["/repo/.git/worktrees/wt1/HEAD"], "/repo/.git"), true);

  let nonRepoCalls = 0;
  const spacesList = [
    { id: "sp-hub", name: "sepro", folder: "/repo/bare-hub", active: true, tabs: [] },
    { id: "sp-wt", name: "main", folder: "/repo/bare-hub/main", active: false, tabs: [] },
  ];
  const m = await mount("space-list", {
    over: {
      spaces: spacesList,
      panes: [],
      exec: async (cmd, args, opts) => {
        if (cmd === "git" && args.includes("rev-parse")) {
          if (opts?.cwd === "/tmp/not-git") {
            nonRepoCalls++;
            return { code: 128, stdout: "", stderr: "fatal: not a git repository (or any of the parent directories): .git\n" };
          }
          if (opts?.cwd === "/repo/bare-hub") {
            if (args.includes("--show-toplevel")) {
              return { code: 128, stdout: "", stderr: "fatal: this operation must be run in a work tree\n" };
            }
            return { code: 0, stdout: "/repo/bare-hub/.git\n/repo/bare-hub/.git\n", stderr: "" };
          }
          if (opts?.cwd === "/repo/bare-hub/main") {
            return { code: 0, stdout: "/repo/bare-hub/main\n/repo/bare-hub/.git\n/repo/bare-hub/.git/worktrees/main\n", stderr: "" };
          }
        }
        if (cmd === "git" && args.includes("symbolic-ref")) return { code: 0, stdout: "refs/heads/main\n", stderr: "" };
        if (cmd === "git" && args.includes("for-each-ref")) return { code: 0, stdout: "\n", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
    },
  });

  // Non-repo is cached as null in 1 rev-parse and not marked unsure.
  const plainKey = JSON.stringify([null, "/tmp/not-git"]);
  assert.equal(await m.view.check(plainKey, m.cx), true);
  assert.equal(m.view.git[plainKey], null);
  assert.equal(m.view.unsure.has(plainKey), false);
  assert.equal(nonRepoCalls, 1, "single combined rev-parse suffices for non-repo");

  // Bare hub resolves with bare: true, linked: false, and is not marked unsure.
  const hubKey = JSON.stringify([null, "/repo/bare-hub"]);
  assert.equal(await m.view.check(hubKey, m.cx), true);
  assert.equal(m.view.git[hubKey]?.bare, true);
  assert.equal(m.view.git[hubKey]?.linked, false);
  assert.equal(m.view.git[hubKey]?.name, "bare-hub");
  assert.equal(m.view.git[hubKey]?.branch, null);
  assert.equal(m.view.git[hubKey]?.repo, JSON.stringify([null, "/repo/bare-hub/.git"]));
  assert.equal(m.view.unsure.has(hubKey), false, "bare hub must not stay unsure");

  // Linked worktree resolves with linked: true and nests under the bare hub space.
  const wtKey = JSON.stringify([null, "/repo/bare-hub/main"]);
  assert.equal(await m.view.check(wtKey, m.cx), true);
  assert.equal(m.view.git[wtKey]?.linked, true);
  const rows = m.view.ordered(spacesList, [], []);
  assert.equal(rows[0].w.id, "sp-hub");
  assert.equal(rows[0].tree, null);
  assert.equal(rows[1].w.id, "sp-wt");
  assert.equal(rows[1].tree, "└─", "linked worktree must nest under its bare hub space");
});

test("insights: summaryOnly matches full analysis top factor and headline without devTools payload", () => {
  const input = {
    reading: { cpu: 88, ram: 52, usedGb: 16.5, totalGb: 32, pressure: 1, cpuTemp: 72, disk: 48, devTools: { tools: [{ key: "cargo", name: "Cargo", cpu: 40, ramMb: 900 }] } },
    agentsList: [{ address: "a1", status: "working", program: { key: "claude", name: "Claude" } }],
  };
  const full = analyzeBottlenecks(input);
  const slim = analyzeBottlenecks({ ...input, summaryOnly: true });
  assert.equal(slim.top?.id, full.top?.id);
  assert.equal(slim.top?.level, full.top?.level);
  assert.equal(slim.headline, full.headline);
  assert.equal(slim.devTools, undefined);
});
