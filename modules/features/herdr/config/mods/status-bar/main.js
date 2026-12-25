// Status bar, and the layout's only fetcher: the other mods read what it writes to shared state. The
// fetching is in github-sync.js, linear-sync.js and usage-sync.js; this puts them together and draws the bar.

import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
// herdr-perf patches this file as deployed, and what it adds calls panes(), which nothing here does.
import { spaces, agents, panes, theme, run, hc, window, shared, setShared, appHome, nextCommand, openOverlay, checking, notify } from "herdr";
import { GithubSync } from "./github-sync.js";
import { LinearSync } from "./linear-sync.js";
import { UsageSync } from "./usage-sync.js";
import { Prefix } from "./prefix.js";
import { same } from "./same.js";
import { WINDOW, Sampler } from "./system.js";
import { withDefaults, patch, loadSettings, saveSettings } from "./settings.js";
import { rebuildNixos } from "./lib/nixos.js";
import { shortcuts } from "./lib/shortcuts.js";
import { publishTerminals } from "./lib/terminals-feed.js";
import { hydrateTelemetry, publishReading, recordTelemetry, serializeTelemetry, telemetrySnapshot } from "./lib/system-feed.js";

// How often to look for a new reading, which is only a file (system.js takes one every 15 seconds).
const SYSTEM_LOOK_MS = 5_000;

function snippet(text) {
  const lines = (text ?? "").split("\n")
    .map((l) => l.replace(/[│─╭╮╰╯┌┐└┘├┤┬┴┼═║▔▁▏▕]/g, " ").replace(/\s+/g, " ").trim())
    .filter((l) => /[\p{L}\p{N}]/u.test(l));
  const asked = lines.slice(-8).findLastIndex((l) => l.endsWith("?"));
  return (asked >= 0 ? lines.slice(-8).slice(asked) : lines.slice(-4)).join(" · ").slice(0, 240);
}

export default class CcStatus extends View {
  init(_props, cx) {
    this.settings = withDefaults({});
    this.settingsPath = `${appHome()}/hub.json`;
    this.settingsHandled = shared("hub.settings.update")?.at ?? 0;
    this.reading = new Set();
    this.sampler = new Sampler();
    const settings = () => this.settings;
    this.github = new GithubSync(settings);
    this.linear = new LinearSync();
    this.limits = new UsageSync(settings);
    this.prefix = new Prefix(cx);
    this.telemetrySavedAt = 0;
    try {
      const saved = JSON.parse(localStorage.getItem("telemetry.v1") || "null");
      if (saved) hydrateTelemetry(saved);
    } catch {}
    if (checking()) return;
    cx.spawn(async (cx) => {
      await this.readSettings();
      this.tick(cx);
      this.readSystem(cx);
    });
    cx.timer.every(60_000, (cx) => this.tick(cx));
    cx.timer.every(10_000, (cx) => this.limits.checkClaudeCreds(cx));
    cx.timer.every(SYSTEM_LOOK_MS, (cx) => this.readSystem(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "linear") this.linear.refresh(cx, true);
        if (c === "github") this.github.refresh(cx, true);
        if (c === "refresh-all") {
          const what = [];
          if (this.settings.github.enabled) { this.github.refresh(cx, true); what.push("GitHub"); }
          if (this.settings.linear.enabled) { this.linear.refresh(cx, true); what.push("Linear"); }
          if (what.length) notify({ title: `Refreshing ${what.join(" & ")}`, level: "info", timeout: 2000 });
        }
        if (c === "usage") this.limits.refresh(cx, true);
        if (c === "nixos-rebuild") rebuildNixos();
        if (c === "settings") openOverlay({ mod: "settings-dialog", kind: "dialog", width: 640, height: 0.78 });
        if (c === "prefix-space") this.prefix.press("ctrl-space", cx);
        if (c === "prefix-b") this.prefix.press("ctrl-b", cx);
        cx.notify();
      }
    });
  }

  readSystem(cx) {
    const win = window();
    if (this.sampling || checking() || win?.visible === false) return;
    this.sampling = true;
    cx.spawn(async (cx) => {
      const next = await this.sampler.next(win?.active !== false, () => cx.timer.after(1_000, (cx) => this.readSystem(cx))).catch(() => null);
      this.sampling = false;
      if (next === undefined) return;
      const published = next ? { ...next, window: next.window ?? WINDOW } : null;
      const readingChanged = !same(published, this.system ?? null);
      if (readingChanged) {
        this.system = published;
        publishReading(published, { notify: !published });
      }
      if (published) {
        recordTelemetry(published, agents());
        // Once cleaned up, at once: a restart would bring the old ones back.
        if (Date.now() - this.telemetrySavedAt >= 60_000 || telemetrySnapshot().rollups.startedAt > this.telemetrySavedAt) {
          this.telemetrySavedAt = Date.now();
          try { localStorage.setItem("telemetry.v1", JSON.stringify(serializeTelemetry())); } catch {}
        }
      }
    });
  }

  async readSettings() {
    const { settings, error } = await loadSettings(this.settingsPath);
    this.settingsError = error;
    if (!same(settings, this.settings) || !shared("hub.settings")) { this.settings = settings; this.publishSettings(); }
  }

  publishSettings() {
    const next = { ...this.settings, file: this.settingsPath, fileError: this.settingsError ?? null };
    if (!same(next, shared("hub.settings"))) setShared("hub.settings", next);
  }

  // herdr-perf (in its own repository) adds its flush to this method, found by the text of its first lines.
  tick(cx) {
    const st = this.settings, now = Date.now();
    cx.spawn(async () => { await this.readSettings(); });
    this.usage(cx);
    this.github.tick(cx, st.github, now);
    this.linear.tick(cx, st.linear, now);
    cx.notify();
  }

  usage(cx) {
    if (window()?.visible !== false) this.limits.refresh(cx);
  }

  syncRequests(cx) {
    const up = shared("hub.settings.update");
    if (up?.at > this.settingsHandled) {
      this.settingsHandled = up.at;
      this.changeSettings(up.patch, cx);
    }
    this.linear.requests(cx);
    this.github.requests(cx);
    this.limits.requests(cx);
  }

  changeSettings(changes, cx) {
    const next = this.settings = patch(this.settings, changes);
    this.publishSettings();
    if (changes?.usage) this.limits.changed(cx, changes.usage);
    if (changes?.github && next.github.enabled) this.github.refresh(cx, Boolean(changes.github.reviews));
    if (changes?.linear?.enabled && next.linear.enabled) this.linear.refresh(cx, true);
    cx.spawn(async () => {
      try { await saveSettings(this.settingsPath, next); this.settingsError = null; }
      catch (e) { this.settingsError = String(e?.message ?? e); }
      this.publishSettings();
    });
  }

  syncSnippets(cx) {
    const blocked = new Set(agents().filter((a) => a.status === "blocked").map((a) => a.address));
    const stored = shared("hub.snippets") ?? {};
    const kept = Object.fromEntries(Object.entries(stored).filter(([k]) => blocked.has(k)));
    if (!same(kept, stored)) setShared("hub.snippets", kept);
    for (const address of blocked) {
      if (address in kept || this.reading.has(address)) continue;
      this.reading.add(address);
      cx.spawn(async () => {
        await cx.sleep(0);
        const r = await hc(["read", address, "--lines", "0"]).catch(() => null);
        this.reading.delete(address);
        if (r?.code === 0) setShared("hub.snippets", { ...(shared("hub.snippets") ?? {}), [address]: snippet(r.stdout) });
      });
    }
  }

  render(cx) {
    this.syncSnippets(cx);
    this.syncRequests(cx);
    publishTerminals();
    const t = theme();
    const space = spaces().find((s) => s.active);
    const activeTab = space?.tabs?.find((tb) => tb.active);
    const zoomed = Boolean(activeTab?.zoomed);
    const prefixActive = this.prefix.active();
    const list = agents();
    const needs = list.filter((a) => a.status === "blocked").length;
    const palette = shortcuts().keyFor("app.palette");
    const label = (icon, text) => h_flex().gap(6).items_center().child(svg(`mods/workspace-chrome/${icon}.svg`).size(13)).child(text);
    return h_flex()
      .id("status-bar")
      .track_focus(this.prefix.handle)
      .on_key_down((ev, cx) => this.prefix.onKey(ev, cx))
      .size_full().px(14).gap(16).items_center().bg(t.chrome).border_t(1).border_color(prefixActive ? t.accent : t.border).text_size(11.8).text_color(t.muted)
      .child(label(space?.machine ? "server" : "monitor", space?.machine ?? "This computer"))
      .when(Boolean(space?.branch), (el) => el.child(label("branch", space.branch)))
      .child(h_flex().gap(6).items_center().child(div().size(6).rounded(3).bg(t.dim)).child(`${list.length} agents`)
        .when(needs > 0, (el) => el.child(div().text_color(t.blocked).child(`· ${needs} needs you`))))
      .child(
        h_flex().flex_1().min_w(0).gap(8).items_center().overflow_hidden()
          .when(prefixActive, (el) => el.child(
            h_flex().id("prefix-indicator").min_w(0).gap(8).items_center().cursor_pointer()
              .tooltip("Tmux prefix active — press a command key, repeat prefix to send it, or Esc to cancel")
              .on_click((_e, cx) => this.prefix.exit(cx, { restore: true }))
              .child(div().flex_none().px(6).py(1).rounded(4).bg(t.accent).text_color(t.accent_foreground).text_size(10.5).font_semibold().child("PREFIX"))
              .child(div().min_w(0).truncate().text_size(11).text_color(t.muted).child("h/v split · x close · z zoom · c/k/r/n/p tab · C/K/R/P/N space · ? help")),
          ))
          .when(zoomed, (el) => el.child(
            div().id("zoom-indicator").flex_none().px(6).py(1).rounded(4).bg(t.raised).border(1).border_color(t.accent).text_color(t.accent).text_size(10.5).font_semibold()
              .cursor_pointer().tooltip("Pane zoomed — click or press <prefix> z to unzoom")
              .on_click(() => run("pane.zoom"))
              .child("ZOOM"),
          )),
      )
      .child(div().id("palette").cursor_pointer().text_color(t.dim).hover((s) => s.text_color(t.foreground))
        .tooltip(palette ? `Command palette (${palette})` : "Command palette")
        .on_click(() => run("app.palette")).child(palette ? `${palette}  commands` : "commands"));
  }
}
