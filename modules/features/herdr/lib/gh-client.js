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

// What went wrong, in one line of GitHub's own words, or null. A GraphQL error comes with code 0.
export function ghError(res, fallback = "GitHub said no") {
  let answer = null;
  try { answer = JSON.parse(res?.stdout || "null"); } catch {}
  const said = answer?.errors?.[0]?.message;
  if (res?.code === 0 && !said) return null;
  return String(said || answer?.message || res?.stderr || fallback).trim().split("\n")[0].slice(0, 200);
}
