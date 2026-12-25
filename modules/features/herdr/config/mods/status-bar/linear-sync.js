// Linear's half of what status-bar fetches: the issues, through the local cache (lib/linear-cache.js), as "hub.linear".

import { shared } from "herdr";
import { linearCacheSnapshot, linearCacheSync } from "./lib/linear-cache.js";
import { publish } from "./lib/published.js";
import { same } from "./same.js";

export class LinearSync {
  constructor() {
    this.busy = false;
    this.started = 0;
    this.handled = shared("hub.linear.request") ?? 0;
  }

  tick(cx, { enabled, everyMin }, now) {
    const l = shared("hub.linear") ?? {};
    const stale = !Array.isArray(l.teams) || now - Math.max(l.at ?? 0, l.failedAt ?? 0, this.started) >= everyMin * 60_000;
    if (enabled && !l.notConnected && stale) this.refresh(cx);
  }

  // In render(): what the other mods asked for since the last one.
  requests(cx) {
    const asked = shared("hub.linear.request") ?? 0;
    if (asked > this.handled) { this.handled = asked; this.refresh(cx, true); }
  }

  // Linear's issues are kept in a local cache; what that has is shown while Linear is asked for the rest.
  refresh(cx, forced = false) {
    if (this.busy) return;
    this.busy = true;
    this.started = Date.now();
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      let last = shared("hub.linear") ?? {};
      const read = (res) => ({ teams: res.teams, issues: res.issues, at: res.syncedAt, notConnected: false, error: null });
      const announceRunning = forced || !last.at || !Array.isArray(last.teams);
      if (announceRunning) publish("hub.linear", { ...last, running: true, error: null });
      try {
        if (!last.at) {
          const cached = await linearCacheSnapshot();
          if (cached.ok && !cached.notInitialized) publish("hub.linear", last = { ...read(cached), running: true });
        }
        const res = await linearCacheSync();
        if (res.notConnected) {
          publish("hub.linear", { ...last, running: false, notConnected: true, error: null, failedAt: Date.now() });
          return;
        }
        if (!res.ok) throw new Error(res.error);
        if (res.notInitialized) throw new Error("another sync is under way");
        const fresh = read(res);
        const unchanged = !announceRunning && !last.error && !last.notConnected
          && same(last.teams, fresh.teams) && same(last.issues, fresh.issues);
        if (!unchanged) publish("hub.linear", { ...fresh, running: false });
      } catch (e) {
        publish("hub.linear", { ...last, running: false, error: String(e?.message ?? e).slice(0, 160), failedAt: Date.now() });
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }
}
