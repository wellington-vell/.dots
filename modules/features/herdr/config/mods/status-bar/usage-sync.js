// The plans' limits (usage.js asks for them), as "hub.usage".

import { setShared, shared } from "herdr";
import { USAGE_EVERY, claudeCredsSnapshot, claudeUsage, grokUsage, antigravityUsage, backoff } from "./usage.js";
import { same } from "./same.js";

export class UsageSync {
  // `settings()` gives the current settings (settings.js).
  constructor(settings) {
    this.settings = settings;
    this.credsChecking = false;
    this.handled = shared("hub.usage.request") ?? 0;
    this.state = {
      claude: { next: 0, failures: 0, last: 0, busy: false, waitingAuth: false, failedSig: null },
      grok: { next: 0, failures: 0, last: 0, busy: false },
      antigravity: { next: 0, failures: 0, last: 0, busy: false },
    };
  }

  // In render(): what the other mods asked for since the last one.
  requests(cx) {
    const asked = shared("hub.usage.request") ?? 0;
    if (asked > this.handled) { this.handled = asked; this.refresh(cx, true); }
  }

  // After the settings changed: a plan just turned on is asked for at once.
  changed(cx, usagePatch) {
    for (const [key, enabled] of Object.entries(usagePatch)) if (enabled && this.state[key]) this.state[key].next = 0;
    this.refresh(cx, false, { immediate: true });
  }

  // Claude refused the saved login: as soon as there is a new one, ask again.
  checkClaudeCreds(cx) {
    const p = this.state.claude;
    if (!this.settings().usage.claude || !p.waitingAuth || p.busy || this.credsChecking) return;
    this.credsChecking = true;
    cx.spawn(async (cx) => {
      try {
        const snap = await claudeCredsSnapshot();
        if (snap?.valid && snap.sig !== p.failedSig) {
          p.waitingAuth = false;
          p.failures = 0;
          p.next = 0;
          this.refresh(cx, false, { only: "claude", immediate: true });
        }
      } finally {
        this.credsChecking = false;
      }
    });
  }

  refresh(cx, forced = false, { only = null, immediate = false } = {}) {
    const now = Date.now();
    const providers = [
      ["claude", claudeUsage],
      ["grok", grokUsage],
      ["antigravity", antigravityUsage],
    ];

    const prev = shared("hub.usage") ?? {};
    let cleared = false;
    const clearedOut = { ...prev };
    const toRun = [];

    for (const [key, fetchFn] of providers) {
      if (only && key !== only) continue;
      const p = this.state[key];
      if (!this.settings().usage[key]) {
        if (clearedOut[key] !== null) { clearedOut[key] = null; cleared = true; }
        if (key === "claude") { p.waitingAuth = false; p.failedSig = null; }
        continue;
      }
      if (p.busy) continue;
      const ready = immediate || (forced ? now - p.last >= 3_000 : now >= p.next);
      if (!ready) continue;
      p.busy = true;
      p.last = now;
      p.next = now + USAGE_EVERY;
      toRun.push([key, fetchFn, p]);
    }

    if (cleared) setShared("hub.usage", clearedOut);
    if (!toRun.length) return;

    cx.spawn(async (cx) => {
      await cx.sleep(0);
      const results = await Promise.all(toRun.map(async ([key, fetchFn, p]) => {
        try {
          const windows = await fetchFn();
          p.failures = 0;
          if (key === "claude") { p.waitingAuth = false; p.failedSig = null; }
          return [key, { windows, at: Date.now(), error: null, errorTip: null, errorSoft: false }];
        } catch (e) {
          p.failures = Math.min(p.failures + 1, 8);
          p.next = Date.now() + backoff(p.failures, e?.retryAfter);
          if (key === "claude") {
            p.waitingAuth = Boolean(e?.auth);
            p.failedSig = e?.auth ? (e?.credSig ?? null) : null;
          }
          return [key, {
            error: String(e?.message ?? e).slice(0, 120),
            errorTip: e?.tip ? String(e.tip).slice(0, 240) : null,
            errorSoft: Boolean(e?.soft),
            isError: true,
          }];
        } finally {
          p.busy = false;
        }
      }));

      const latest = shared("hub.usage") ?? {};
      const out = { ...latest };
      for (const [key, res] of results) {
        if (!this.settings().usage[key]) { out[key] = null; continue; }
        if (res.isError) {
          out[key] = { ...(latest[key] ?? {}), error: res.error, errorTip: res.errorTip, errorSoft: res.errorSoft };
        } else {
          const prevEntry = latest[key];
          const unchanged = prevEntry && !prevEntry.error && !prevEntry.errorTip && !prevEntry.errorSoft
            && same(prevEntry.windows, res.windows);
          out[key] = unchanged ? prevEntry : res;
        }
      }
      if (!same(out, latest)) setShared("hub.usage", out);
      cx.notify();
    });
  }
}
