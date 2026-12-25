// Running the `gh` CLI.
import { exec } from "herdr";

// GitHub, or something on the way to it, gave up: the same question usually works the second time.
export const TRANSIENT_ERROR = /HTTP 50[234]|Gateway Time-?out|Bad Gateway|Service Unavailable/i;

// Runs `gh`. Never rejects: a gh that can't start answers with a code and the reason in stderr.
// `input` is sent as JSON (for `gh api --input -`). A read is tried again after a transient error;
// a `write` is not, as GitHub may have done it all the same.
export async function execGh(args, { cwd, timeout = 25_000, input, write = input !== undefined } = {}) {
  const opts = { cwd: cwd || undefined, timeout };
  const once = () => (input === undefined
    ? exec("gh", args, opts)
    : exec("sh", ["-c", 'body=$1; shift; printf "%s" "$body" | gh "$@"', "gh", JSON.stringify(input), ...args], opts)
  ).catch((e) => ({ code: 1, stdout: "", stderr: String(e?.message ?? e) }));
  const res = await once();
  return res.code !== 0 && !write && TRANSIENT_ERROR.test(res.stderr || res.stdout || "") ? once() : res;
}

const quoted = (arg) => `'${String(arg).replaceAll("'", `'\\''`)}'`;
let batches = 0;

// Several reads at once, answered in order, each as execGh() would. Starting a program copies the page
// tables of the whole app, some 60 ms each and one after the other, so one shell starts them all.
export async function execGhAll(reads, { cwd, timeout = 25_000 } = {}) {
  const each = (args) => execGh(args, { cwd, timeout });
  if (reads.length < 2) return Promise.all(reads.map(each));
  // GitHub's JSON has no bare control characters, so this can't be in an answer.
  const end = `\x1e${Date.now()}-${++batches}\x1e`;
  const script = [
    'd=$(mktemp -d -p "${XDG_RUNTIME_DIR:-/tmp}") || exit 1', `trap 'rm -rf "$d"' EXIT`,
    ...reads.map((args, i) => `(timeout ${Math.ceil(timeout / 1000)} gh ${args.map(quoted).join(" ")} >"$d/${i}" 2>"$d/${i}e"; echo $? >"$d/${i}c") &`),
    'wait; cd "$d"; printf %s "$1" >end',
    `cat ${reads.map((_, i) => `${i} end ${i}e end ${i}c end`).join(" ")}`,
  ].join("\n");
  const all = await exec("sh", ["-c", script, "gh-all", end], { cwd: cwd || undefined, timeout: timeout + 5_000 }).catch(() => null);
  const parts = String(all?.stdout ?? "").split(end);
  // No shell, or more than the 8 MB one program may answer.
  if (all?.code !== 0 || parts.length !== reads.length * 3 + 1) return Promise.all(reads.map(each));
  return Promise.all(reads.map((args, i) => {
    const [stdout, stderr, code] = parts.slice(i * 3);
    const res = { code: Number(code), stdout, stderr };
    return res.code !== 0 && TRANSIENT_ERROR.test(stderr || stdout) ? each(args) : res;
  }));
}

// What went wrong, in one line of GitHub's own words, or null. A GraphQL error comes with code 0.
export function ghError(res, fallback = "GitHub said no") {
  let answer = null;
  try { answer = JSON.parse(res?.stdout || "null"); } catch {}
  const said = answer?.errors?.[0]?.message;
  if (res?.code === 0 && !said) return null;
  return String(said || answer?.message || res?.stderr || fallback).trim().split("\n")[0].slice(0, 200);
}
