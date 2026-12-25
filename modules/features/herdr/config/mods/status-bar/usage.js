// Plan usage for Claude Code, Grok, and Antigravity.
// Claude: the usage endpoint /usage uses, with Claude Code's login from ~/.claude/.credentials.json (% used).
// Grok: Cursor's DashboardService/GetCurrentPeriodUsage (the service behind the unified CLI), with the CLI login from the keyring or ~/.config/cursor/auth.json (% used).
// Antigravity: official `agy usage --json` CLI output, displayed as % remaining (matching `agy usage`).

import * as fs from "fs/promises";
import { exec, home } from "herdr";

export const USAGE_EVERY = 3 * 60_000;
const MAX_WAIT = 15 * 60_000;

const clamp = (n) => Math.round(Math.max(0, Math.min(100, Number(n))) * 10) / 10;
const ms = (v) => {
  if (v == null || v === "") return null;
  const raw = Number.isFinite(+v) ? (+v < 1e12 ? +v * 1000 : +v) : Date.parse(v);
  return Number.isFinite(raw) ? Math.round(raw / 60_000) * 60_000 : null;
};

const claudeCredsPath = () => `${home()}/.claude/.credentials.json`;

function authError(message, tip, { soft = false, credSig = null } = {}) {
  const e = new Error(message);
  e.auth = true;
  e.soft = soft;
  e.tip = tip;
  e.credSig = credSig;
  return e;
}

export async function claudeCredsSnapshot() {
  let raw;
  try { raw = await fs.readFile(claudeCredsPath(), "utf8"); }
  catch { return null; }
  try {
    const oauth = JSON.parse(raw)?.claudeAiOauth ?? {};
    const expiresAt = ms(oauth.expiresAt) ?? 0;
    const refreshExpiresAt = ms(oauth.refreshTokenExpiresAt) ?? 0;
    const hasAccess = Boolean(oauth.accessToken);
    const hasValidRefresh = Boolean(oauth.refreshToken) && (!refreshExpiresAt || refreshExpiresAt > Date.now());
    const valid = hasAccess && expiresAt > Date.now();
    const sig = hasAccess ? `${expiresAt}:${String(oauth.accessToken).slice(-8)}` : null;
    return { oauth, valid, hasAccess, hasValidRefresh, expiresAt, sig };
  } catch {
    return null;
  }
}

async function claudeToken() {
  const snap = await claudeCredsSnapshot();
  if (!snap) throw authError("Not logged in — run claude", "Claude Code login not found in ~/.claude/.credentials.json");
  if (!snap.hasAccess) throw authError("Not logged in — run claude", "No Claude Code OAuth token found in ~/.claude/.credentials.json", { credSig: snap.sig });
  if (!snap.valid) {
    if (snap.hasValidRefresh) {
      throw authError(
        "Open Claude to refresh",
        "Your Claude Code login is still valid, but its 8-hour access token expired. Open Claude Code to renew it.",
        { soft: true, credSig: snap.sig },
      );
    }
    throw authError(
      "Login expired — run claude",
      "Claude Code login has expired; run `claude auth login` to sign in again.",
      { credSig: snap.sig },
    );
  }
  return snap;
}

export async function claudeUsage() {
  const snap = await claudeToken();
  const res = await fetch("https://api.anthropic.com/api/oauth/usage", {
    headers: { Authorization: `Bearer ${snap.oauth.accessToken}`, "anthropic-beta": "oauth-2025-04-20", "User-Agent": "herdr-hub" },
  });
  if (res.status === 401) {
    if (snap.hasValidRefresh) {
      throw authError(
        "Open Claude to refresh",
        "Claude Code access token was rejected (401). Your login is still valid — open Claude Code to renew it.",
        { soft: true, credSig: snap.sig },
      );
    }
    throw authError(
      "Login expired — run claude",
      "Claude Code login has expired (401); run `claude auth login` to sign in again.",
      { credSig: snap.sig },
    );
  }
  if (!res.ok) {
    const e = new Error(`usage endpoint answered ${res.status}`);
    e.retryAfter = Number(res.headers?.get?.("retry-after")) || 0;
    throw e;
  }
  const u = await res.json();
  const plan = [["5-hour", u.five_hour], ["Weekly", u.seven_day]]
    .filter(([, w]) => w && Number.isFinite(Number(w.utilization)))
    .map(([name, w]) => ({ label: name, used: clamp(w.utilization), resetsAt: ms(w.resets_at) }));
  const models = (u.limits ?? [])
    .filter((l) => l.kind === "weekly_scoped" && l.scope?.model?.display_name && Number.isFinite(Number(l.percent)))
    .map((l) => ({ label: `${l.scope.model.display_name} weekly`, used: clamp(l.percent), resetsAt: ms(l.resets_at) }));
  return [...plan, ...models];
}

function shortGroup(name) {
  if (/gemini/i.test(name)) return "Gemini";
  if (/claude.*gpt|gpt.*claude/i.test(name)) return "Claude/GPT";
  return String(name || "").replace(/\s*models$/i, "").trim() || "Quota";
}

function windowLabel(w, fallback) {
  if (w === "5h") return "5-hour";
  if (w === "weekly") return "weekly";
  return w || fallback || "limit";
}

// The login read from the keyring, which takes a program: kept until it is refused.
let keyringToken = null;

async function grokToken() {
  const extract = (raw) => {
    try { const d = JSON.parse(raw); return d?.accessToken || d?.access_token || null; }
    catch { return raw.includes(".") ? raw : null; }
  };
  for (const p of [`${home()}/.config/cursor/auth.json`, `${home()}/.cursor/auth.json`]) {
    const t = await fs.readFile(p, "utf8").then(extract, () => null);
    if (t) return t;
  }
  if (keyringToken) return keyringToken;
  const r = await exec("secret-tool", ["lookup", "service", "cursor-credentials", "account", "cursor-user"], { timeout: 10_000 }).catch(() => null);
  const t = r?.code === 0 ? extract((r.stdout || "").trim()) : null;
  if (!t) throw new Error("Grok login not found; run grok login");
  return keyringToken = t;
}

export async function grokUsage(again = false) {
  const token = await grokToken();
  const res = await fetch("https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Connect-Protocol-Version": "1", "User-Agent": "herdr-hub" },
    body: "{}",
  });
  if (res.status === 401 || res.status === 403) {
    // The CLI may have renewed it since: ask the keyring again, once.
    const kept = token === keyringToken;
    keyringToken = null;
    if (kept && !again) return grokUsage(true);
    throw new Error("Grok login has expired; run grok login");
  }
  if (!res.ok) throw new Error(`usage endpoint answered ${res.status}`);
  const u = await res.json();
  const plan = u.planUsage ?? {};
  const resetsAt = ms(u.billingCycleEnd);
  const pct = (v) => (v != null && v !== "" && Number.isFinite(Number(v)) ? clamp(v) : null);
  const included = pct(plan.totalPercentUsed) ?? (Number(plan.limit) > 0 ? pct((Number(plan.includedSpend) / Number(plan.limit)) * 100) : null);
  const windows = [["Included", included], ["Auto", pct(plan.autoPercentUsed)], ["API", pct(plan.apiPercentUsed)]]
    .filter(([, used]) => used !== null)
    .map(([label, used]) => ({ label, used, resetsAt }));
  if (!windows.length) throw new Error("Grok plan usage is unavailable");
  return windows;
}

export async function antigravityUsage() {
  const r = await exec("agy", ["usage", "--json"], { timeout: 25_000 });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout || `agy exited ${r.code}`).trim().split("\n")[0].slice(0, 100));
  const raw = (r.stdout || "").trim();
  const start = raw.indexOf("{");
  if (start < 0) throw new Error("agy usage returned no JSON");
  const data = JSON.parse(raw.slice(start));
  const groups = data?.command?.data?.groups ?? [];
  const rank = { "5h": 0, weekly: 1 };
  const windows = [];
  for (const g of groups) {
    const prefix = shortGroup(g.name);
    const buckets = [...(g.buckets ?? [])].sort((a, b) => (rank[a.window] ?? 9) - (rank[b.window] ?? 9));
    for (const b of buckets) {
      const rem = Number(b.remaining_fraction);
      if (!Number.isFinite(rem)) continue;
      windows.push({
        label: `${prefix} ${windowLabel(b.window, b.name)}`,
        used: clamp((1 - rem) * 100),
        remaining: clamp(rem * 100),
        mode: "remaining",
        group: prefix.toLowerCase(),
        window: b.window || "",
        resetsAt: ms(b.reset_time),
      });
    }
  }
  return windows;
}

// Next request after a failure: 3, 6, 12, then 15 minutes, or longer if the server asks.
export const backoff = (failures, retryAfter = 0) => Math.max(Math.min(USAGE_EVERY * 2 ** Math.max(failures - 1, 0), MAX_WAIT), Math.min(retryAfter, 3600) * 1000);
