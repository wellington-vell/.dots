// Claude Code, Grok, and Antigravity plan usage at the foot of the sidebar: collapsible overall
// and per-provider, with one bar per limit window. Reads shared "hub.usage" (status-bar fetches it).

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { shared, setShared, theme, run, props, openOverlay, closeOverlay } from "herdr";
import { narrow } from "./lib/workspace.js";
import { nextReading, systemReading } from "./lib/system-feed.js";

const AGENTS = [
  { key: "claude", name: "Claude", short: "Claude", icon: "icons/claude.svg", tint: false },
  { key: "grok", name: "Grok", short: "Grok", icon: "icons/grok.svg", tint: true },
  { key: "antigravity", name: "Antigravity", short: "Agy", icon: "icons/antigravity.svg", tint: false },
];
const HEADER = 32, SYS_H = 30, PROV_HEAD = 22, ROW = 46, ROW_SHORT = 28, GAP = 8, BAR_GAP = 6, PAD_B = 10;
const RAIL_ROW = 34, RAIL_GAP = 4, RAIL_PAD = 12;
const ANIM_H = { duration: 190, easing: "ease-out" };
const ANIM_O = { duration: 150, easing: "ease-out" };

function expandSidebar() {
  run("tab-bar.sidebar-expand");
}

// "resets in 25m", "resets at 14:20" (today), "resets on Mon 02:29" (another day).
function resets(at) {
  if (!at) return "";
  const m = Math.round((at - Date.now()) / 60_000);
  if (m <= 0) return "resetting now";
  if (m < 60) return `resets in ${m}m`;
  const d = new Date(at), time = d.toTimeString().slice(0, 5);
  if (d.toDateString() === new Date().toDateString()) return `resets at ${time}`;
  return `resets on ${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()]} ${time}`;
}

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_HOURS = 7 * 24;
const WEEK_MS = WEEK_HOURS * HOUR_MS;

const isRemaining = (agentKey, w) => w?.mode === "remaining" || agentKey === "antigravity";
const isWeekly = (w) => w?.window === "weekly" || /\bweekly\b/i.test(w?.label ?? "");

function windowPct(agentKey, w) {
  if (isRemaining(agentKey, w)) {
    return Number.isFinite(Number(w?.remaining)) ? Number(w.remaining) : Math.max(0, Math.min(100, 100 - (Number(w?.used) || 0)));
  }
  return Number(w?.used) || 0;
}

function windowUsed(agentKey, w) {
  if (Number.isFinite(Number(w?.used))) return Number(w.used);
  if (isRemaining(agentKey, w) && Number.isFinite(Number(w?.remaining))) return Math.max(0, Math.min(100, 100 - Number(w.remaining)));
  return 0;
}

// For weekly windows with resetsAt, divide 100% across the 168 hours of the quota cycle:
// Hour 1 => 0.6% budget, Hour 2 => 1.2%, ..., Hour 168 => 100%.
function weeklyPace(agentKey, w) {
  if (!isWeekly(w) || !w?.resetsAt) return null;
  const remainingMs = Math.max(0, w.resetsAt - Date.now());
  const elapsedMs = Math.max(0, WEEK_MS - remainingMs);
  const hour = Math.max(1, Math.min(WEEK_HOURS, Math.floor(elapsedMs / HOUR_MS) + 1));
  const day = Math.max(1, Math.min(7, Math.floor(elapsedMs / DAY_MS) + 1));
  const budgetUsed = (hour / WEEK_HOURS) * 100;
  const used = windowUsed(agentKey, w);
  const mode = isRemaining(agentKey, w) ? "remaining" : "used";
  const over = used > budgetUsed || used >= 95;
  const warn = !over && used >= budgetUsed * 0.85;
  const markerPct = mode === "remaining" ? 100 - budgetUsed : budgetUsed;
  return { hour, day, budgetUsed, used, mode, over, warn, markerPct };
}

const isHiddenWindow = (agentKey, w) =>
  agentKey === "antigravity" && (w?.window === "5h" || /5-hour/i.test(w?.label ?? ""));

const visibleWindows = (agentKey, entry) => (entry?.windows ?? []).filter((w) => !isHiddenWindow(agentKey, w));

function summaryInfo(agentKey, entry) {
  const ws = visibleWindows(agentKey, entry);
  if (!ws.length) return null;
  if (agentKey === "antigravity" || ws.some((w) => w.mode === "remaining")) {
    const gemini = ws.filter((w) => w.group === "gemini" || /^gemini\b/i.test(w.label ?? ""));
    const pool = gemini.length ? gemini : ws;
    const chosen = pool.reduce((best, cur) => (windowPct(agentKey, cur) < windowPct(agentKey, best) ? cur : best), pool[0]);
    return { pct: Math.round(windowPct(agentKey, chosen)), mode: "remaining", win: chosen };
  }
  const preferred = agentKey === "grok"
    ? ws.find((w) => /^auto$/i.test((w.label ?? "").trim())) ?? ws[0]
    : ws.find((w) => /^weekly$/i.test((w.label ?? "").trim()));
  const chosen = preferred ?? ws.reduce((best, cur) => ((Number(cur.used) || 0) > (Number(best.used) || 0) ? cur : best), ws[0]);
  return { pct: Math.round(Number(chosen.used) || 0), mode: "used", win: chosen };
}

export default class Usage extends View {
  init(_props, cx) {
    this.isPicker = Boolean(props()?.picker);
    this.handle = cx.focus_handle();
    this.optimistic = {};
    this.height = 0;
    this.resizeSeq = 0;
    this.wasCollapsed = null;
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem("ui") || "{}"); } catch {}
    this.open = saved.open !== false;
    this.collapsed = saved.collapsed && typeof saved.collapsed === "object" ? saved.collapsed : {};
    if (this.isPicker) return;
    cx.timer.every(60_000, (cx) => cx.notify());
    cx.spawn(async (cx) => {
      for (;;) {
        await nextReading();
        cx.notify();
      }
    });
  }

  toggleUsageSetting(key, cx) {
    const cur = shared("hub.settings")?.usage ?? { claude: true, grok: true, antigravity: true };
    const currentVal = key in this.optimistic ? this.optimistic[key] : cur[key] !== false;
    const nextVal = !currentVal;
    this.optimistic[key] = nextVal;
    const nextUsage = { ...cur, ...this.optimistic };
    setShared("hub.settings.update", { patch: { usage: nextUsage }, at: Date.now() });
    cx.notify();
  }

  renderPicker(t) {
    const settingsUsage = shared("hub.settings")?.usage ?? { claude: true, grok: true, antigravity: true };
    const providerIcon = (a, size = 14) => a.tint
      ? svg(a.icon).size(size).flex_none().text_color(t.foreground)
      : image(a.icon).size(size).flex_none();
    const toggle = (on) => h_flex().w(30).h(17).p(2).rounded(9).flex_none()
      .bg(on ? t.accent : t.raised)
      .border_1().border_color(on ? t.accent : t.input)
      .justify_start().when(on, (el) => el.justify_end())
      .child(div().size(11).rounded(6).bg(on ? t.accent_foreground : t.muted));

    return v_flex().id("usage-picker").track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(props()?.overlay); cx.stop_propagation(); } })
      .size_full().p(10).gap(4).bg(t.popover ?? t.chrome).text_color(t.foreground).text_size(12.5)
      .child(h_flex().px(6).pb(4).items_center().justify_between()
        .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child("Usage meters"))
        .child(div().text_size(10).text_color(t.dim).child("Esc")))
      .children(AGENTS.map((a) => {
        const liveOn = settingsUsage[a.key] !== false;
        if (a.key in this.optimistic && this.optimistic[a.key] === liveOn) delete this.optimistic[a.key];
        const on = a.key in this.optimistic ? this.optimistic[a.key] : liveOn;
        return h_flex().id(`upick-${a.key}`).h(32).px(8).gap(9).items_center().rounded(7).cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.toggleUsageSetting(a.key, cx))
          .child(providerIcon(a, 14))
          .child(div().flex_1().min_w(0).truncate().text_color(on ? t.foreground : t.muted).child(a.name))
          .child(toggle(on));
      }));
  }

  saveUi() {
    try {
      localStorage.setItem("ui", JSON.stringify({ open: this.open, collapsed: this.collapsed }));
    } catch {}
  }

  toggleAll(cx) {
    this.open = !this.open;
    this.saveUi();
    cx.notify();
  }

  toggleProvider(key, cx) {
    this.collapsed[key] = !this.collapsed[key];
    this.saveUi();
    cx.notify();
  }

  render(cx) {
    const t = theme();
    if (this.isPicker) return this.renderPicker(t);
    const collapsed = narrow();
    const data = shared("hub.usage") ?? {};
    const sys = systemReading();
    const usageCfg = shared("hub.settings")?.usage ?? { claude: true, grok: true, antigravity: true };
    const shown = AGENTS.filter((a) => usageCfg[a.key] !== false && (visibleWindows(a.key, data[a.key]).length || data[a.key]?.error));
    const sysLevel = (hot, warm) => (hot ? t.blocked : warm ? t.working : t.muted);
    const cpuColor = sys ? sysLevel(sys.cpu >= 90, sys.cpu >= 70) : t.muted;
    const hasGpu = Boolean(sys && sys.gpu != null);
    const gpuColor = hasGpu ? sysLevel(sys.gpu >= 90, sys.gpu >= 70) : t.muted;
    const ramColor = sys ? sysLevel(sys.pressure >= 4, sys.pressure >= 2) : t.muted;
    const hasDisk = Boolean(sys && sys.disk != null);
    const hasTemp = Boolean(sys && sys.cpuTemp != null);
    const diskColor = hasDisk ? sysLevel(sys.disk >= 90, sys.disk >= 75) : t.muted;
    const tempColor = hasTemp ? sysLevel(sys.cpuTemp >= 90, sys.cpuTemp >= 80) : t.muted;
    const cpuTip = sys
      ? `CPU ${sys.cpu}%${hasTemp ? ` · ${sys.cpuTemp}°C` : ""} · All cores, averaged over the last ${sys.window ?? 4} seconds`
      : "";
    const gpuTip = hasGpu
      ? `GPU ${sys.gpu}%${sys.gpuName ? ` · ${sys.gpuName}` : ""}${sys.vramTotalGb != null ? ` · VRAM ${sys.vramUsedGb.toFixed(1)} of ${sys.vramTotalGb.toFixed(1)} GB (${sys.vramPct}%)` : ""}${sys.gpuTemp != null ? ` · ${sys.gpuTemp}°C` : ""}`
      : "";
    const tempTip = hasTemp ? `CPU temperature ${sys.cpuTemp}°C · package sensor` : "";
    const ramTip = sys
      ? `RAM ${sys.ram}% · ${sys.usedGb.toFixed(1)} of ${Math.round(sys.totalGb)} GB in use · memory pressure ${sys.pressure >= 4 ? "critical" : sys.pressure >= 2 ? "high" : "normal"}`
      : "";
    const diskTip = hasDisk
      ? `Disk ${sys.disk}% · ${sys.diskUsedGb.toFixed(1)} of ${Math.round(sys.diskTotalGb)} GB in use on /`
      : "";
    const stop = (_e, cx) => cx.stop_propagation();
    const statusFor = (agentKey, w) => {
      const mode = isRemaining(agentKey, w) ? "remaining" : "used";
      const pct = windowPct(agentKey, w);
      const pace = weeklyPace(agentKey, w);
      if (pace) {
        const color = pace.over ? t.blocked : pace.warn ? t.working : t.done;
        const alert = pace.over || pace.warn;
        const tip = mode === "remaining"
          ? `Hour ${pace.hour}/${WEEK_HOURS} (Day ${pace.day}/7) · hourly target: ≥${Math.round(100 - pace.budgetUsed)}% remaining (${Math.round(pct)}% remaining)`
          : `Hour ${pace.hour}/${WEEK_HOURS} (Day ${pace.day}/7) · hourly target: ≤${Math.round(pace.budgetUsed)}% used (${Math.round(pct)}% used)`;
        return { pct, mode, color, alert, pace, tip };
      }
      const color = mode === "remaining"
        ? (pct <= 10 ? t.blocked : pct <= 30 ? t.working : t.muted)
        : (pct >= 90 ? t.blocked : pct >= 70 ? t.working : t.muted);
      const alert = mode === "remaining" ? pct <= 30 : pct >= 70;
      return { pct, mode, color, alert, pace: null, tip: null };
    };

    // Compute exact heights for each provider body and the outer body so GPUI can animate height smoothly.
    const provHeights = {};
    for (const a of shown) {
      const ws = visibleWindows(a.key, data[a.key]);
      provHeights[a.key] = ws.length
        ? 4 + ws.reduce((sum, w) => sum + (w.resetsAt ? ROW : ROW_SHORT), 0) + (ws.length - 1) * BAR_GAP
        : 0;
    }

    const openBodyH = shown.length
      ? shown.reduce((h, a) => h + PROV_HEAD + (this.collapsed[a.key] ? 0 : provHeights[a.key]), 0)
        + GAP * Math.max(0, shown.length - 1)
        + PAD_B
      : 0;

    // Resize the layout slot: expand immediately (so inner drawer glides up inside the slot),
    // and shrink after the collapse animation finishes so the drawer glides smoothly down first.
    const sysRailCount = sys ? 2 + (hasGpu ? 1 : 0) + (hasDisk ? 1 : 0) + (hasTemp ? 1 : 0) : 0;
    const totalRailItems = sysRailCount + shown.length;
    const railSepH = sys && shown.length ? 5 : 0;
    const railHeight = totalRailItems
      ? totalRailItems * RAIL_ROW + Math.max(0, totalRailItems - 1) * RAIL_GAP + railSepH + RAIL_PAD + 1
      : 0;
    const sysExpH = sys ? SYS_H + 1 : 0;
    const usageExpH = (this.open && shown.length) ? HEADER + openBodyH + 4 : HEADER + 2;
    const targetHeight = collapsed ? railHeight : sysExpH + usageExpH;
    const modeChanged = this.wasCollapsed !== null && this.wasCollapsed !== collapsed;
    this.wasCollapsed = collapsed;
    if (targetHeight !== this.height) {
      const immediate = modeChanged || targetHeight > this.height || this.height === 0;
      const seq = ++this.resizeSeq;
      if (immediate) {
        this.height = targetHeight;
        cx.spawn(async () => { run("layout.resize", { id: "usage", px: Math.max(targetHeight, 1) }); });
      } else {
        this.height = targetHeight;
        cx.timer.after(ANIM_H.duration + 15, () => {
          if (this.resizeSeq !== seq) return;
          run("layout.resize", { id: "usage", px: Math.max(targetHeight, 1) });
        });
      }
    }

    if (collapsed && !sys && !shown.length) return div().id("usage-meter").size_full().bg(t.chrome);

    const providerIcon = (a, size = 13) => a.tint
      ? svg(a.icon).size(size).flex_none().text_color(t.foreground)
      : image(a.icon).size(size).flex_none();

    // Compact icon + percentage rail when the left sidebar is collapsed.
    if (collapsed) {
      const railSysCell = (id, icon, text, color, tip) => v_flex().id(`urail-sys-${id}`).w(34).h(RAIL_ROW).flex_none().rounded(7)
        .items_center().justify_center().gap(2)
        .tooltip(tip)
        .child(image(icon).size(14).flex_none())
        .child(div().text_size(9.5).line_height(1).font_medium().text_color(color).child(text));
      return v_flex().id("usage-meter").size_full().overflow_hidden().bg(t.chrome)
        .border_t(1).border_color(t.border).py(RAIL_PAD / 2).gap(RAIL_GAP).items_center().justify_center()
        .when(Boolean(sys), (el) => el
          .child(railSysCell("cpu", "mods/usage-meter/cpu.svg", `${sys.cpu}%`, cpuColor, cpuTip))
          .when(hasGpu, (e) => e.child(railSysCell("gpu", "mods/usage-meter/gpu.svg", `${sys.gpu}%`, gpuColor, gpuTip)))
          .child(railSysCell("ram", "mods/usage-meter/ram.svg", `${sys.ram}%`, ramColor, ramTip))
          .when(hasDisk, (e) => e.child(railSysCell("disk", "mods/usage-meter/disk.svg", `${sys.disk}%`, diskColor, diskTip)))
          .when(hasTemp, (e) => e.child(railSysCell("temp", "mods/usage-meter/temp.svg", `${sys.cpuTemp}°`, tempColor, tempTip))))
        .when(Boolean(sys && shown.length), (el) => el.child(div().w(20).h(1).flex_none().bg(t.border)))
        .children(shown.map((a) => {
          const ws = visibleWindows(a.key, data[a.key]);
          const err = data[a.key]?.error;
          const errTip = data[a.key]?.errorTip || err;
          const errColor = data[a.key]?.errorSoft ? t.working : t.blocked;
          const info = summaryInfo(a.key, data[a.key]);
          const st = info ? statusFor(a.key, info.win) : null;
          const pctText = err ? "!" : info !== null ? `${info.pct}%` : "–";
          const pctColor = err ? errColor : st?.alert ? st.color : t.muted;
          const tipLines = err
            ? `${a.name}: ${errTip}`
            : `${a.name} · ${ws.map((w) => `${w.label} ${Math.round(windowPct(a.key, w))}%`).join(" · ")}`;
          return v_flex().id(`urail-${a.key}`).w(34).h(RAIL_ROW).flex_none().rounded(7)
            .items_center().justify_center().gap(2).cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .tooltip(tipLines)
            .on_click((_e, cx) => {
              this.open = true;
              this.collapsed[a.key] = false;
              this.saveUi();
              expandSidebar();
              cx.notify();
            })
            .child(providerIcon(a, 13))
            .child(div().text_size(9.5).line_height(1).font_medium().text_color(pctColor).child(pctText));
        }));
    }

    const summary = shown
      .map((a) => ({ a, info: summaryInfo(a.key, data[a.key]), err: Boolean(data[a.key]?.error), errSoft: Boolean(data[a.key]?.errorSoft) }))
      .filter((x) => x.info !== null || x.err);

    const bar = (agentKey, w, key) => {
      const st = statusFor(agentKey, w);
      const showMarker = Boolean(st.pace && st.pace.hour < WEEK_HOURS);
      const resetLine = w.resetsAt
        ? (st.pace ? `${resets(w.resetsAt)} · h${st.pace.hour}/${WEEK_HOURS} (${st.mode === "remaining" ? `≥${Math.round(100 - st.pace.budgetUsed)}%` : `≤${Math.round(st.pace.budgetUsed)}%`})` : resets(w.resetsAt))
        : "";
      return v_flex().id(key).h(w.resetsAt ? ROW : ROW_SHORT).flex_none().justify_center().gap(4)
        .when(Boolean(st.tip), (el) => el.tooltip(st.tip))
        .child(h_flex().justify_between().text_size(11.5)
          .child(div().text_color(t.muted).child(w.label))
          .child(div().font_medium().text_color(st.alert ? st.color : t.foreground).child(`${Math.round(st.pct)}%`)))
        .child(div().relative().h(5).w_full().rounded(3).bg(t.raised)
          .child(div().h(5).rounded(3).bg(st.color).w(`${Math.max(2, st.pct)}%`))
          .when(showMarker, (el) => el.child(
            div().absolute().left(`${st.pace.markerPct.toFixed(1)}%`).top(-1).w(2).h(7).rounded(1).bg(t.foreground)
          )))
        .when(Boolean(resetLine), (el) => el.child(div().text_size(10.5).text_color(t.dim).truncate().child(resetLine)));
    };

    // Pin drawer to the bottom of the layout slot so border_t glides smoothly up/down on open/close.
    return v_flex().id("usage-meter").size_full().justify_end().overflow_hidden().bg(t.chrome)
      .when(Boolean(sys), (el) => el.child(
        h_flex().id("sys-meters").w_full().h(SYS_H).flex_none().px(10).gap(6).items_center().justify_between()
          .border_t(1).border_color(t.border).bg(t.chrome)
          .child(h_flex().id("sys-cpu").gap(4).items_center().tooltip(cpuTip)
            .child(image("mods/usage-meter/cpu.svg").size(14).flex_none())
            .child(div().text_size(11).font_medium().text_color(cpuColor).child(`${sys.cpu}%`)))
          .when(hasGpu, (e) => e.child(
            h_flex().id("sys-gpu").gap(4).items_center().tooltip(gpuTip)
              .child(image("mods/usage-meter/gpu.svg").size(14).flex_none())
              .child(div().text_size(11).font_medium().text_color(gpuColor).child(`${sys.gpu}%`))))
          .child(h_flex().id("sys-ram").gap(4).items_center().tooltip(ramTip)
            .child(image("mods/usage-meter/ram.svg").size(14).flex_none())
            .child(div().text_size(11).font_medium().text_color(ramColor).child(`${sys.ram}%`)))
          .when(hasDisk, (e) => e.child(
            h_flex().id("sys-disk").gap(4).items_center().tooltip(diskTip)
              .child(image("mods/usage-meter/disk.svg").size(14).flex_none())
              .child(div().text_size(11).font_medium().text_color(diskColor).child(`${sys.disk}%`))))
          .when(hasTemp, (e) => e.child(
            h_flex().id("sys-temp").gap(4).items_center().tooltip(tempTip)
              .child(image("mods/usage-meter/temp.svg").size(14).flex_none())
              .child(div().text_size(11).font_medium().text_color(tempColor).child(`${sys.cpuTemp}°C`))))
      ))
      .child(
        v_flex().w_full().border_t(1).border_color(t.border).bg(t.chrome)
          // Expandable section header
          .child(h_flex().id("usage-toggle").h(HEADER).flex_none().px(12).gap(6).items_center().cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .tooltip(shown.length ? (this.open ? "Collapse usage limits" : "Expand usage limits") : "All usage meters hidden — click the gear to enable")
            .on_click((_e, cx) => { if (shown.length) this.toggleAll(cx); else openOverlay({ mod: "usage-meter", kind: "popup", width: 224, height: 152, props: { picker: true } }); })
            .child(svg(`mods/workspace-chrome/chevron-${this.open && shown.length ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim))
            .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child("Usage"))
            .child(div().flex_1())
            .when(!this.open && summary.length > 0, (el) => el.child(
              h_flex().flex_none().gap(8).items_center().text_size(11).children(summary.map(({ a, info, err, errSoft }) => {
                const st = info ? statusFor(a.key, info.win) : null;
                return h_flex().id(`usum-${a.key}`).gap(4).items_center()
                  .child(providerIcon(a, 11))
                  .child(div().font_medium().text_color(err ? (errSoft ? t.working : t.blocked) : st?.alert ? st.color : t.muted).child(err ? "!" : `${info.pct}%`));
              }))
            ))
            .when(this.open && shown.length > 0, (el) => el.child(
              div().id("usage-refresh").size(20).flex().items_center().justify_center().rounded(4)
                .text_color(t.dim).hover((s) => s.bg(t.raised).text_color(t.foreground))
                .tooltip("Refresh usage limits")
                .on_mouse_down("left", stop)
                .on_click((_e, cx) => { cx.stop_propagation(); setShared("hub.usage.request", Date.now()); })
                .child(svg("mods/usage-meter/refresh.svg").size(12))
            ))
            .when(this.open || shown.length === 0, (el) => el.child(
              div().id("usage-settings").size(20).flex().items_center().justify_center().rounded(4)
                .text_color(t.dim).hover((s) => s.bg(t.raised).text_color(t.foreground))
                .tooltip("Toggle usage meters")
                .on_mouse_down("left", stop)
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  openOverlay({ mod: "usage-meter", kind: "popup", width: 224, height: 152, props: { picker: true } });
                })
                .child(svg("mods/workspace-chrome/settings.svg").size(12))
            )))
          // Smoothly animated outer usage body
          .when(shown.length > 0, (el) => el.child(
            div().id("usage-body").w_full().flex_none().overflow_hidden()
              .h(this.open ? openBodyH : 0)
              .opacity(this.open ? 1 : 0)
              .transition("height", ANIM_H)
              .transition("opacity", ANIM_O)
              .child(
                v_flex().w_full().px(14).pb(PAD_B).gap(GAP).children(shown.map((a) => {
                  const folded = Boolean(this.collapsed[a.key]);
                  const info = summaryInfo(a.key, data[a.key]);
                  const err = data[a.key].error;
                  const errTip = data[a.key].errorTip || err;
                  const errColor = data[a.key].errorSoft ? t.working : t.blocked;
                  const ws = visibleWindows(a.key, data[a.key]);
                  const rowsH = provHeights[a.key];
                  return v_flex().w_full()
                    .child(h_flex().id(`uprov-${a.key}`).h(PROV_HEAD).gap(6).items_center().rounded(4).cursor_pointer()
                      .hover((s) => s.bg(t.hover))
                      .when(Boolean(err), (e) => e.tooltip(errTip))
                      .on_click((_e, cx) => this.toggleProvider(a.key, cx))
                      .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none().text_color(t.dim))
                      .child(providerIcon(a, 13))
                      .child(div().text_size(11.5).font_medium().text_color(t.foreground).child(a.name))
                      .when(Boolean(err), (e) => e.child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(errColor).child(err)))
                      .when(!err && folded && info !== null, (e) => {
                        const st = statusFor(a.key, info.win);
                        return e.child(div().flex_1()).child(div().text_size(11).font_medium().text_color(st.alert ? st.color : t.dim).child(`${info.pct}%`));
                      }))
                    .when(ws.length > 0, (e) => e.child(
                      div().id(`uprov-body-${a.key}`).w_full().flex_none().overflow_hidden()
                        .h(folded ? 0 : rowsH)
                        .opacity(folded ? 0 : 1)
                        .transition("height", ANIM_H)
                        .transition("opacity", ANIM_O)
                        .child(v_flex().w_full().pt(4).gap(BAR_GAP).children(ws.map((w, n) => bar(a.key, w, `${a.key}-${n}`))))
                    ));
                }))
              )
          ))
      );
  }
}
