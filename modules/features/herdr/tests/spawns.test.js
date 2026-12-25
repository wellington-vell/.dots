// Programs the mods must not start. Each one copies the page tables of the whole app first (some 60 ms
// once it is large, one after the other), so what a file or an earlier answer tells is not asked again.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, chmodSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setup, mount, flush } from "./support/mount.js";
import { log, state } from "./support/fake-herdr.js";
import { execGhAll } from "../lib/gh-client.js";
import { clearGhPrefetchCache, fetchGhItemBundle } from "../lib/gh-prefetch.js";
import { sample } from "../config/mods/status-bar/system.js";

beforeEach(() => setup());

const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const folder = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-spawns-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const spawned = (cmd) => log.exec.filter(([c]) => c === cmd);
// Runs what a mod asks for, with `gh` replaced by a script.
const realExec = (bin, env = {}) => (cmd, args, { cwd } = {}) => new Promise((resolve) => {
  execFile(cmd, args, { cwd, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env } }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
});
const stubGh = (dir, body) => {
  writeFileSync(join(dir, "gh"), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, "gh"), 0o755);
};

test("execGhAll: one shell runs every read and keeps each one's output, errors and code", async (t) => {
  const bin = folder(t), scratch = folder(t);
  stubGh(bin, `[ "$1" = fail ] && { echo "HTTP 404" >&2; exit 4; }; printf '%s|' "$@"`);
  state.exec = realExec(bin, { XDG_RUNTIME_DIR: scratch });
  const awkward = `it's "$HOME" \`id\` \\ é\nline`;
  const res = await execGhAll([["api", awkward], ["fail"], ["api", ""]]);
  assert.deepEqual(res, [ok(`api|${awkward}|`), { code: 4, stdout: "", stderr: "HTTP 404\n" }, ok("api||")]);
  assert.equal(log.exec.length, 1);
  assert.deepEqual(readdirSync(scratch), [], "leaves nothing behind");
});

test("execGhAll: asks again only for a read that failed on the way", async (t) => {
  const bin = folder(t);
  stubGh(bin, `[ "$1" = flaky ] && [ ! -e "${bin}/once" ] && { touch "${bin}/once"; echo "HTTP 502" >&2; exit 1; }; echo "$1"`);
  state.exec = realExec(bin);
  assert.deepEqual(await execGhAll([["fine"], ["flaky"]]), [ok("fine\n"), ok("flaky\n")]);
  assert.deepEqual(log.exec.map(([cmd, args]) => [cmd, args[0]]), [["sh", "-c"], ["gh", "flaky"]]);
});

test("execGhAll: without the shell's whole answer, runs them one by one", async () => {
  for (const shell of [{ code: 127, stdout: "", stderr: "" }, ok("cut sho")]) {
    setup({ exec: (cmd, args) => (cmd === "gh" ? ok(args[0]) : shell) });
    assert.deepEqual(await execGhAll([["a"], ["b"]]), [ok("a"), ok("b")]);
  }
});

test("opening a pull request starts one program, and one more when the token is due", async (t) => {
  const bin = folder(t);
  stubGh(bin, `echo "$1 $2"`);
  clearGhPrefetchCache();
  state.exec = realExec(bin);
  const pr = { repoName: "o/r", number: 7, kind: "pr", repo: null };
  const first = await fetchGhItemBundle(pr);
  assert.equal(first.tokenRes.stdout.trim(), "auth token");
  assert.equal(first.prRes.stdout, "pr view\n");
  assert.equal(first.detailsRes.stdout, "api graphql\n");
  assert.equal(first.issueRes.stdout, "api repos/o/r/issues/7\n");
  assert.equal(log.exec.length, 2);
  assert.ok(!spawned("sh")[0][1].join(" ").includes("'auth' 'token'"), "the token never goes through a file");
  await fetchGhItemBundle(pr);
  assert.equal(log.exec.length, 3);
  const issue = await fetchGhItemBundle({ ...pr, kind: "issue" });
  assert.equal(issue.prRes, null);
  clearGhPrefetchCache();
});

test("space-list: asks git for ahead/behind only when a ref or the config moved", async (t) => {
  const git = join(folder(t), ".git"), sha = (c) => c.repeat(40);
  mkdirSync(join(git, "refs/heads"), { recursive: true });
  mkdirSync(join(git, "refs/remotes/origin"), { recursive: true });
  writeFileSync(join(git, "config"), "[core]\n");
  writeFileSync(join(git, "refs/heads/main"), `${sha("a")}\n`);
  writeFileSync(join(git, "packed-refs"), `# pack-refs\n${sha("b")} refs/remotes/origin/main\n`);
  let answer = "ahead 1\trefs/remotes/origin/main\n";
  const m = await mount("space-list", { over: { exec: () => ok(answer) } });
  const track = async (on = null) => {
    log.exec.length = 0;
    const counts = await m.view.track("refs/heads/main", "/r", on, git);
    return [counts, spawned("git").length];
  };
  assert.deepEqual(await track(), [[1, 0], 1]);
  assert.deepEqual(await track(), [[1, 0], 1], "the first look did not know which upstream to read");
  assert.deepEqual(await track(), [[1, 0], 0]);
  answer = "ahead 1, behind 2\trefs/remotes/origin/main\n";
  writeFileSync(join(git, "refs/remotes/origin/main"), `${sha("c")}\n`); // a fetch
  assert.deepEqual(await track(), [[1, 2], 1]);
  assert.deepEqual(await track(), [[1, 2], 0]);
  answer = "\n";
  writeFileSync(join(git, "refs/heads/main"), `${sha("c")}\n`); // a pull
  assert.deepEqual(await track(), [[0, 0], 1]);
  writeFileSync(join(git, "config"), "[branch \"main\"]\n");
  answer = "behind 3\trefs/remotes/origin/main\n";
  await track();
  assert.deepEqual((await track())[0], [0, 3]);
  assert.equal((await track("vm"))[1], 1, "another machine's files are not here");
});

test("files-panel: lists a local folder itself, and only asks a shell for what it may not read", async (t) => {
  const root = folder(t), outside = folder(t);
  for (const d of ["src", ".git", ".cfg"]) mkdirSync(join(root, d));
  for (const f of ["a b.txt", ".env"]) writeFileSync(join(root, f), "");
  symlinkSync("src", join(root, "to-folder"));
  symlinkSync("a b.txt", join(root, "to-file"));
  symlinkSync("gone", join(root, "broken"));
  const at = (cwd) => ({
    spaces: [{ id: "sp0", name: "s", folder: cwd, active: true, tabs: [{ id: "t0", active: true }] }],
    panes: [{ pane: "p0", tab: "t0", cwd, active: true, focused: true }],
    exec: (cmd) => (cmd === "sh" ? ok("f\0from-shell\0") : { code: 128, stdout: "", stderr: "fatal: not a git repository" }),
  });
  const listing = async (cwd) => {
    const m = await mount("files-panel", { over: at(cwd) });
    for (let i = 0; i < 200 && !m.view.entries.has(""); i++) await flush();
    return m.view.entries.get("").map((e) => (e.dir ? `${e.name}/` : e.name));
  };
  assert.deepEqual((await listing(root)).sort(), [".cfg/", ".env", "a b.txt", "broken", "src/", "to-file", "to-folder/"]);
  assert.equal(spawned("sh").length, 0);
  assert.deepEqual(await listing(join(outside, "missing")), ["from-shell"]);
  assert.equal(spawned("sh").length, 1);
});

test("status-bar: a sample is one program, which reads the GPU too when that is due", async () => {
  const reading = { dt: 100, di: 50, windowSec: 15, memTotalKb: 1000, memAvailKb: 500, procs: [], gpu: "GTX, 7, 1024, 2048, 55" };
  setup({ exec: (cmd) => (cmd === "python3" ? ok(JSON.stringify(reading)) : { code: 1, stdout: "", stderr: "" }) });
  const first = await sample();
  assert.deepEqual([first.gpu, first.gpuName, first.gpuTemp, first.vramPct], [7, "GTX", 55, 50]);
  const second = await sample();
  assert.equal(second.gpu, 7, "still shown between readings");
  assert.deepEqual(log.exec.map(([cmd, args]) => [cmd, args.includes("gpu")]), [["python3", true], ["python3", false]]);
});

test("status-bar: switching spaces does not publish the same GitHub data again", async () => {
  const spaces = ["a", "b"].map((id) => ({ id, name: id, folder: `/r/${id}`, active: id === "a", machine: null, tabs: [] }));
  const exec = (cmd, args, { cwd } = {}) => {
    if (cmd === "git" && args.includes("rev-parse")) return ok(`${cwd}\n`);
    if (cmd === "git" && args.includes("get-url")) return ok(`git@github.com:o/${cwd.slice(3)}.git\n`);
    if (cmd === "python3" && args.some((a) => /gh-cache/.test(a))) return ok(JSON.stringify({ ok: true, prs: [], issues: [], totalIndexed: 1, syncedAt: 1, backfillDone: true }));
    return cmd === "gh" ? ok("[]") : { code: 1, stdout: "", stderr: "" };
  };
  const m = await mount("status-bar", { over: { spaces, panes: [], focused: null, shared: {}, exec } });
  const sync = async () => { m.view.github.refresh(m.cx, false); await flush(); await flush(); };
  await sync();
  await sync();
  assert.deepEqual(state.shared["hub.github"]?.spaceRepos, { a: "/r/a", b: "/r/b" });
  const rev = state.shared["hub.github.rev"];
  state.spaces = spaces.map((s) => ({ ...s, active: s.id === "b" }));
  await sync();
  assert.equal(state.shared["hub.github.rev"], rev);
});
