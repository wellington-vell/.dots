// Programs the mods must not start. Each one copies the page tables of the whole app first (some 60 ms
// once it is large, one after the other), so what a file or an earlier answer tells is not asked again.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, chmodSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setup, mount, flush } from "./support/mount.js";
import { log, state } from "./support/fake-herdr.js";
import { execGhAll } from "../lib/gh-client.js";
import { clearGhPrefetchCache, fetchGhItemBundle } from "../lib/gh-prefetch.js";
import { PROC_SCRIPT, Sampler } from "../config/mods/status-bar/system.js";
import { grokUsage } from "../config/mods/status-bar/usage.js";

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

const reading = (at, more = {}) => JSON.stringify({ at, dt: 100, di: 50, windowSec: 15, memTotalKb: 1000, memAvailKb: 500, procs: [], gpu: "GTX, 7, 1024, 2048, 55", ...more });

test("status-bar: one program takes many readings, and another starts only when they stop", async (t) => {
  let ends;
  setup({ exec: () => new Promise((resolve) => { ends = resolve; }) });
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const s = new Sampler();
  s.path = join(folder(t), "system.json");
  assert.equal(await s.next(true), undefined, "nothing to show yet");
  assert.equal(log.exec.length, 1);
  for (let i = 0; i < 20; i++) {
    writeFileSync(s.path, reading(clock));
    const got = await s.next(true);
    assert.deepEqual([got.cpu, got.gpu, got.gpuName, got.gpuTemp, got.vramPct], [50, 7, "GTX", 55, 50]);
    clock += 5_000;
    assert.equal(await s.next(true), undefined, "the same reading is told once");
    clock += 10_000;
  }
  assert.equal(log.exec.length, 1, "5 minutes, one program");
  ends(ok());
  await flush();
  assert.equal(await s.next(true), undefined);
  assert.equal(log.exec.length, 1, "the last reading still holds");
  clock += 6_000;
  await s.next(true);
  assert.equal(log.exec.length, 2);

  // Reloaded: the other copy's program goes on, and its file tells.
  writeFileSync(s.path, reading(clock));
  const again = new Sampler();
  again.path = s.path;
  assert.equal((await again.next(true)).cpu, 50);
  assert.equal(log.exec.length, 2);
});

test("status-bar: behind other windows a program takes one reading, 45 seconds apart", async (t) => {
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const s = new Sampler();
  s.path = join(folder(t), "system.json");
  setup({ exec: () => { writeFileSync(s.path, reading(clock)); return ok(); } });
  for (let i = 0; i < 36; i++) { await s.next(false); await flush(); clock += 5_000; }
  assert.equal(log.exec.length, 4, "3 minutes");
  assert.ok(log.exec.every(([, args]) => args.at(-1) === "1"));
});

test("status-bar: says so when no reading can be taken, and does not try at every look", async (t) => {
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  setup({ exec: () => ({ code: 1, stdout: "", stderr: "no python" }) });
  const s = new Sampler();
  s.path = join(folder(t), "system.json");
  await s.next(true);
  await flush();
  clock += 5_000;
  assert.equal(await s.next(true), null);
  assert.equal(log.exec.length, 1);
});

test("status-bar: the sampler leaves readings only the user can read, and ends with the app", async (t) => {
  const dir = folder(t), out = join(dir, "data/system.json");
  const run = (rounds, app) => new Promise((resolve) => {
    const env = { ...process.env, XDG_RUNTIME_DIR: dir };
    const args = ["-c", PROC_SCRIPT, out, "0.2", String(rounds)];
    // `app` starts it and goes away, as a closed Herdr does.
    if (app) execFile("sh", ["-c", '"$@" >/dev/null 2>&1 & sleep 1', "app", "python3", ...args], { env }, resolve);
    else execFile("python3", args, { env }, (error) => resolve(error));
  });
  assert.equal(await run(2), null);
  const told = JSON.parse(readFileSync(out, "utf8"));
  assert.ok(told.at > 0 && told.dt > 0 && told.memTotalKb > 0 && told.procs.length > 0);
  assert.equal(statSync(out).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(dir, "data")), ["system.json"], "nothing half written stays");
  await run(1000, true);
  for (let i = 0; i < 40 && readdirSync(join(dir, "data")).length; i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(readdirSync(join(dir, "data")), []);
});

test("status-bar: the Grok login is read from the keyring once, and again when it is refused", async (t) => {
  let login = "one.two.three", refuse = false;
  setup({ exec: (cmd) => (cmd === "secret-tool" ? ok(login) : { code: 1, stdout: "", stderr: "" }) });
  t.mock.method(globalThis, "fetch", async (_url, { headers }) => (refuse && headers.Authorization === "Bearer one.two.three"
    ? { status: 401, ok: false }
    : { status: 200, ok: true, json: async () => ({ planUsage: { totalPercentUsed: 12 } }) }));
  for (let i = 0; i < 3; i++) assert.equal((await grokUsage())[0].used, 12);
  assert.equal(spawned("secret-tool").length, 1);
  refuse = true;
  login = "four.five.six";
  assert.equal((await grokUsage())[0].used, 12, "renewed meanwhile");
  assert.equal(spawned("secret-tool").length, 2);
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
