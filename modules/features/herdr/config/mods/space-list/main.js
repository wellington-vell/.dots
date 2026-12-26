// Workspace spaces: stable colored avatars, worktrees under their checkout,
// grouped by machine when more than one is known. After a space's name, the repo
// its first terminal is in now, only where unusual: branch, ahead/behind. Agent state lives in the agents list, not here. Click to
// switch, right-click for its menu, drag to reorder.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { spaces, machines, panes, agents, focused, props, run, openOverlay, hc, theme, shared, setShared, setAgentOrder, window, nextCommand, checking } from "herdr";
import { published } from "./lib/published.js";
import { peek } from "./lib/peek.js";
import { bareHubRoot } from "./lib/git.js";
import { cleanAgentTitle, liveRecords, relatedTerminals } from "./lib/terminals-feed.js";
import { narrow } from "./lib/layout-feed.js";
import { MARK, normPath, appearanceKey, loadAppearances, hydrateAppearances, getSpaceAppearance, getAutoIcons, setAutoIcon, scanProjectIcons, materializeIcon, renderSpaceMark } from "./icons.js";
import { SpaceContextMenu, SpaceIconPicker } from "./picker.js";
import { pinKey, recordTooltip, kidStatus, where, spacePullRequest, duration, prLook, place, agentProgramIcon, sameAgentOver, shortAddress } from "./look.js";
import { GitProbe } from "./git-probe.js";
import { Rail } from "./rail.js";

const rowHeight = ({ tree }) => (tree ? 26 : 28);
// A space's name and its git tail never shrink below this, so a short one ("api")
// stays readable instead of turning into an ellipsis next to a long branch.
const SIDE_MIN = 48;
const base = (path) => path.replace(/\/+$/, "").split("/").pop();
// Without another machine there is no state to follow, and one that connects shows in machines().
const MACHINES_IDLE_MS = 5 * 60000;

// Both runs, finished: a place isn't done while one of its runs still holds a slot.
async function both(a, b) {
  const done = await Promise.allSettled([a, b]);
  const failed = done.find((d) => d.status === "rejected");
  if (failed) throw failed.reason;
  return done.map((d) => d.value);
}

// Keep the whole leading emoji in the avatar (same rule in spaces and picker).
// Newer pictographs such as 🖥 may be drawn as emoji without VS16. A trailing
// selector, modifier or joiner can signal that we matched only part of a glyph.
const EMOJI = /^(?:[#*0-9]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|(?=[\u{1F000}-\u{1FFFF}])\p{Extended_Pictographic}|\p{Extended_Pictographic}(?=\uFE0F)|\p{Emoji_Modifier_Base}(?=\p{Emoji_Modifier}))\uFE0F?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)(?![\p{Grapheme_Extend}\p{Emoji_Modifier}\u200D])/u;
const ICON_RESCAN_MS = 10 * 60_000;

// A space speaks up only when something in it needs you.
export function glyph(status) {
  return status === "blocked" || status === "done" ? "●" : "·";
}

export function tone(t, status) {
  return t[status] ?? t.unknown;
}

const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
const SHELL_RECORD_PROGRAM = {
  key: "shell",
  name: "shell",
  icon: "mods/workspace-chrome/terminal.svg",
  tint: true,
  tile: null,
  color: null,
  shell: true,
  agent: false,
};

// Live terminals by the terminal that started them.
function liveChildren(all) {
  const out = new Map();
  for (const k of all) {
    if (!k.parent || k.state !== "live") continue;
    if (out.has(k.parent)) out.get(k.parent).push(k);
    else out.set(k.parent, [k]);
  }
  return out;
}

// Background shells / tasks reported via OSC 7501 child records on a live terminal.
function liveRecordChildren(all) {
  const out = new Map();
  for (const k of all) {
    if (k.state !== "live") continue;
    const recs = liveRecords(k.records);
    if (!recs) continue;
    const entries = Object.entries(recs).map(([id, rec]) => ({
      kind: "record",
      address: `${k.address}:rec:${id}`,
      recordId: id,
      parent: k.address,
      name: rec.title || rec.msg || id,
      detail: rec.title && rec.msg && rec.msg !== rec.title ? rec.msg : null,
      status: rec.state === "error" ? "blocked" : rec.state,
      progress: typeof rec.progress === "number" ? rec.progress : null,
      program: SHELL_RECORD_PROGRAM,
    }));
    if (entries.length) out.set(k.address, entries);
  }
  return out;
}

function subAgentTree(children, records, addr, lead = []) {
  const kids = [...(children.get(addr) ?? []), ...(records?.get(addr) ?? [])];
  return kids.flatMap((k, i) => {
    const last = i === kids.length - 1;
    const nested = k.kind === "record" ? [] : subAgentTree(children, records, k.address, [...lead, last ? "" : "│"]);
    return [
      { t: k, lines: [...lead, last ? "└" : "├"] },
      ...nested,
    ];
  });
}

function leadPanesByTab(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

function agentTabTitle(tab, l) {
  const prog = l?.program?.name;
  const live = cleanAgentTitle(l?.title);
  const path = /^[~/]|^[A-Za-z]:\\/.test((l?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== (l?.terminal ?? l?.address) && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return (tab.name === prog || !tab.named) && telling ? live : tab.name;
}

// herdr-perf finds the class by this shape: `extends` one name.
const Base = Rail(GitProbe(View));
export default class Spaces extends Base {
  init(_props, cx) {
    const mode = props()?.overlayMode;
    if (mode === "context-menu") {
      this.overlay = new SpaceContextMenu();
      this.overlay.init(_props, cx);
      return;
    }
    if (mode === "icon-picker") {
      this.overlay = new SpaceIconPicker();
      this.overlay.init(_props, cx);
      return;
    }
    this.overlay = null;
    this.git = {}; // where() -> { name, branch, ahead, behind, repo, linked }, null: not a repo; a bare hub has `bare` and `head`, its branch
    this.iconScanned = {}; // appearanceKey -> timestamp
    this.iconQueue = new Set();
    this.iconScanning = false;
    if (!checking()) cx.spawn(async (cx) => { await hydrateAppearances(); cx.notify(); });
    this.checked = {}; // where() -> when it was last looked at
    this.unsure = new Set(); // where()s git couldn't answer for (a machine away)
    this.pending = new Set(); // where()s to look at next
    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.ready = {}; // machine -> its layout was readable at the last look
    this.at = {}; // space -> its where() at the last look
    this.lookedAt = 0;
    this.redrawn = true;
    this.watching = new Map(); // local repos' pending folder watches
    // Spaces made while this runs wait (at most a moment) for their git, so a
    // worktree appears under its repo instead of jumping there.
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.pressed = null;
    this.over = null;
    this.pressedPin = null;
    this.overPin = null;
    this.pressedAgent = null;
    this.overAgent = null;
    this.movingAgent = false;
    this.hoveredRow = null;
    this.hoveredAgent = null;
    this.hoveredStackTrigger = null;
    this.hoveredStackCard = null;
    this.stackFront = new Map(); // spaceId -> { address, at }
    this.stackWheelState = new Map(); // spaceId -> what wheelStep() keeps
    this.gitSyncing = new Map(); // where() -> "pull" | "push"
    this.pendingColors = new Map(); // pinKey -> color to restore when waking a pinned space
    this.scroll = ScrollHandle.new(); // the list's position: the active space is brought into view through it
    this.railScroll = ScrollHandle.new();
    this._listHeight = 0;
    this.activeAt = -1; // the active space's place among the list's children (headers and rows), -1 when not drawn
    this.machines = [];
    this.machinesAt = 0;
    this.machinesLoaded = false;
    this.lastAgentOrder = null;
    this.watchTimers = new Map(); // repo -> debounce seq
    this.foldedAgents = new Set();
    this.foldableAgents = [];
    this.copiedAddr = null;
    this.copiedAddrSeq = 0;
    try {
      this.reconnecting = JSON.parse(localStorage.getItem("machines.reconnecting") ?? "{}");
      if (!this.reconnecting || typeof this.reconnecting !== "object" || Array.isArray(this.reconnecting)) this.reconnecting = {};
      for (const state of Object.values(this.reconnecting)) state.busy = false;
    } catch { this.reconnecting = {}; }
    try { this.folded = new Set(JSON.parse(localStorage.getItem("machines.folded") ?? "[]")); } catch { this.folded = new Set(); }
    try { this.foldedSpaces = new Set(JSON.parse(localStorage.getItem("spaces.folded") ?? "[]")); } catch { this.foldedSpaces = new Set(); }
    try {
      const savedPinnedOrder = JSON.parse(localStorage.getItem("agents.pinnedOrder") ?? "[]");
      this.pinnedAgentOrder = Array.isArray(savedPinnedOrder) ? savedPinnedOrder.filter((x) => typeof x === "string") : [];
    } catch { this.pinnedAgentOrder = []; }
    try { this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}"); } catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};
    this.refreshMachines(cx);
    cx.timer.every(15000, cx => this.refreshMachines(cx));
    cx.timer.every(30000, (cx) => {
      if (window()?.visible === false) return;
      if (narrow() && !this.hoveredStackCard && !this.hoveredStackTrigger) return;
      if (Object.keys(this.changed).length > 0) cx.notify();
    });
    // Refresh only when the refs could have changed (see `due`).
    cx.timer.every(250, (cx) => this.checkNew(cx));
    if (!checking()) {
      cx.spawn(async (cx) => {
        for (;;) {
          const cmd = await nextCommand();
          if (cmd === "prev") this.stepEntry(-1);
          else if (cmd === "next") this.stepEntry(1);
          else if (/^select-[1-9]$/.test(cmd)) this.selectIndex(Number(cmd.slice(7)));
          cx.notify();
        }
      });
    }
  }

  close() {
    this.overlay?.close?.();
    try { this.scroll?.release(); } catch {}
    try { this.railScroll?.release(); } catch {}
  }

  // A redraw means something changed; otherwise once a second is enough.
  checkNew(cx) {
    const now = Date.now();
    if (!this.redrawn && now - this.lookedAt < 1000) return;
    this.redrawn = false;
    this.lookedAt = now;
    const sp = spaces();
    const ps = panes();
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const due = this.due(now, sp, ps);
    if (due.size) this.refreshGit(due, cx);
    this.checkProjectIcons(now, sp, ps, cx);
    if (sp.some((s) => !this.shown.has(s.id)) || this.orderingDue(now)) cx.notify();
  }

  checkProjectIcons(now, sp, ps, cx) {
    if (checking()) return;
    const appearances = loadAppearances();
    const targets = new Set();
    for (const s of sp) {
      const folder = normPath(place(s, ps));
      if (!folder) continue;
      targets.add(appearanceKey(s.machine, folder));
    }
    for (const p of this.pinnedList()) {
      const folder = normPath(p.folder);
      if (!folder) continue;
      targets.add(appearanceKey(p.machine, folder));
    }
    for (const k of targets) {
      const app = appearances[k];
      if (app && app.mode && app.mode !== "auto") continue;
      const last = this.iconScanned[k] ?? 0;
      if (last === 0 || (window().active && now - last >= ICON_RESCAN_MS)) {
        this.iconQueue.add(k);
      }
    }
    if (!this.iconQueue.size || this.iconScanning) return;
    this.iconScanning = true;
    cx.spawn(async (cx) => {
      try {
        while (this.iconQueue.size) {
          const batch = [...this.iconQueue].slice(0, 3);
          for (const k of batch) this.iconQueue.delete(k);
          let anyIconChanged = false;
          await Promise.all(batch.map(async (k) => {
            this.iconScanned[k] = Date.now();
            const [machine, folder] = JSON.parse(k);
            if (!folder) return;
            const scan = await scanProjectIcons(folder, machine);
            const best = scan.list[0] ?? null;
            const prev = getAutoIcons()[k];
            if (!best) {
              if (prev?.path) {
                setAutoIcon(k, { path: null, at: Date.now() });
                anyIconChanged = true;
              }
              return;
            }
            const cached = await materializeIcon(machine, best.abs, best.stamp);
            const nextPath = cached || null;
            if ((prev?.path ?? null) !== nextPath || (nextPath && prev?.source !== best.abs)) {
              setAutoIcon(k, nextPath ? { path: nextPath, name: best.name, source: best.abs, at: Date.now() } : { path: null, at: Date.now() });
              anyIconChanged = true;
            }
          }));
          if (anyIconChanged) cx.notify();
        }
      } finally {
        this.iconScanning = false;
      }
    });
  }

  repoAppearanceKey(w, g) {
    if (!g?.repo) return null;
    try {
      const [on, common] = JSON.parse(g.repo);
      if (!common) return null;
      const root = bareHubRoot(common) ?? common;
      return appearanceKey(on ?? w.machine, root);
    } catch {
      return null;
    }
  }

  markForSpace(w, g, ps, colors, { size = 18, radius = 5, fontSize = 10.5 } = {}, t) {
    const key = this.whereOf(w, ps);
    const repoKey = this.repoAppearanceKey(w, g);
    const appearance = getSpaceAppearance(key, repoKey, this.reads?.appearances);
    const auto = this.reads?.autoIcons ?? getAutoIcons();
    const autoIconPath = auto[key]?.path ?? (repoKey ? auto[repoKey]?.path : null) ?? null;
    return renderSpaceMark({
      name: w.name,
      color: colors[w.id] ?? "ansi6",
      appearance,
      autoIconPath,
      size,
      radius,
      fontSize,
      t,
    });
  }

  pinnedList() {
    if (this.reads) return this.reads.pinned;
    const raw = shared("hub.space.pinned");
    return Array.isArray(raw) ? raw.filter((p) => p && typeof p.folder === "string" && p.folder) : [];
  }

  pinForSpace(w, ps) {
    const key = this.whereOf(w, ps);
    if (this.reads?.pinnedByKey) {
      return this.reads.pinnedByKey.get(key) ?? this.reads.pinnedByName.get(`${w.machine ?? ""}|${w.name}`) ?? null;
    }
    const list = this.pinnedList();
    return list.find((p) => pinKey(p.machine, p.folder) === key)
      ?? list.find((p) => (p.machine ?? null) === (w.machine ?? null) && p.name === w.name)
      ?? null;
  }

  togglePinSpace(w, ps, cx) {
    const folder = normPath(place(w, ps));
    if (!folder) return;
    const key = pinKey(w.machine, folder);
    const list = this.pinnedList();
    const existing = list.findIndex((p) => pinKey(p.machine, p.folder) === key || ((p.machine ?? null) === (w.machine ?? null) && p.name === w.name));
    if (existing >= 0) {
      const next = list.filter((_, idx) => idx !== existing);
      setShared("hub.space.pinned", next);
    } else {
      const colors = shared("space.colors") ?? {};
      const next = [...list, {
        key,
        name: w.name,
        folder,
        machine: w.machine ?? null,
        color: colors[w.id] ?? "ansi6",
      }];
      setShared("hub.space.pinned", next);
    }
    cx.notify();
  }

  unpinByKey(key, cx) {
    const list = this.pinnedList().filter((p) => pinKey(p.machine, p.folder) !== key);
    setShared("hub.space.pinned", list);
    cx.notify();
  }

  reorderPinned(fromKey, toKey) {
    const list = this.pinnedList();
    const fromIdx = list.findIndex((p) => pinKey(p.machine, p.folder) === fromKey);
    const toIdx = list.findIndex((p) => pinKey(p.machine, p.folder) === toKey);
    if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return;
    const next = [...list];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    setShared("hub.space.pinned", next);
  }

  openPinned(pin) {
    const key = pinKey(pin.machine, pin.folder);
    if (pin.color) this.pendingColors.set(key, pin.color);
    run("space.new", {
      name: pin.name,
      folder: pin.folder,
      machine: pin.machine ?? "",
    });
  }

  // The other machines with a group in the list, by name, and the pinned spaces of a machine that are not open.
  machineGroups(rows, ps) {
    const pinned = this.pinnedList();
    const openKeys = new Set(rows.map((r) => this.whereOf(r.w, ps)));
    const openNames = new Set(rows.map((r) => `${r.w.machine ?? ""}|${r.w.name}`));
    return {
      sleepingFor: (m) => pinned.filter((p) =>
        (p.machine ?? null) === m
        && !openKeys.has(pinKey(p.machine, p.folder))
        && !openNames.has(`${p.machine ?? ""}|${p.name}`),
      ),
      remote: [...new Set([
        ...rows.map((r) => r.w.machine).filter(Boolean),
        ...pinned.map((p) => p.machine).filter(Boolean),
        ...this.machines.map((m) => m.name),
        ...Object.keys(this.reconnecting),
      ])].sort(),
    };
  }

  // Exact visual order of open + sleeping pinned spaces, so Ctrl+1..9 and Alt+Up/Down
  // can switch directly to (and wake) pinned spaces as well as open ones.
  navigableEntries(ps = panes()) {
    const rows = this.ordered(spaces(), ps);
    const { sleepingFor, remote } = this.machineGroups(rows, ps);
    const machineNames = remote.length ? [null, ...remote] : [null];
    const entries = [];
    for (const m of machineNames) {
      if (remote.length && this.folded.has(m)) continue;
      for (const r of rows) {
        if ((r.w.machine ?? null) === m) entries.push({ kind: "open", w: r.w });
      }
      for (const pin of sleepingFor(m)) {
        entries.push({ kind: "pin", pin });
      }
    }
    return entries;
  }

  selectEntry(entry) {
    if (!entry) return;
    if (entry.kind === "open") run("space.select", { id: entry.w.id });
    else this.openPinned(entry.pin);
  }

  selectIndex(oneBased) {
    const entries = this.navigableEntries();
    const entry = entries[oneBased - 1];
    if (entry) this.selectEntry(entry);
  }

  stepEntry(delta) {
    const entries = this.navigableEntries();
    if (!entries.length) return;
    const cur = entries.findIndex((e) => e.kind === "open" && e.w.active);
    const next = cur >= 0
      ? (cur + delta + entries.length) % entries.length
      : (delta > 0 ? 0 : entries.length - 1);
    this.selectEntry(entries[next]);
  }

  refreshMachines(cx, force = false) {
    const now = Date.now();
    if (!force && this.machinesLoaded) {
      if (window()?.visible === false) return;
      const hasRemote = this.machines.length > 0 || Object.keys(this.reconnecting).length > 0
        || machines().some((m) => m.name);
      if (!hasRemote && now - this.machinesAt < MACHINES_IDLE_MS) return;
    }
    this.machinesAt = now;
    cx.spawn(async cx => {
      try {
        const r = await hc(["machine", "ls", "--json"]);
        if (r.code === 0) {
          this.machinesLoaded = true;
          const next = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary);
          if (JSON.stringify(next) !== JSON.stringify(this.machines)) {
            this.machines = next;
            cx.notify();
          }
        }
      } catch {}
    });
  }

  rebuilt(machine) {
    return machine?.state === "unreachable" && /^a different core answers there \("[^"]+"\)$/.test(machine.why ?? "");
  }

  reconnect(machine, cx) {
    const name = machine.name;
    if (this.reconnecting[name]?.busy) return;
    const state = this.reconnecting[name] ??= { machine, removed: false };
    state.busy = true;
    state.error = null;
    localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
    cx.notify();
    cx.spawn(async cx => {
      try {
        const ask = async args => {
          const r = await hc([...args, "--json"]);
          if (r.code !== 0) {
            let error;
            try { error = JSON.parse(r.stdout || r.stderr).error?.message; } catch {}
            throw new Error(error || r.stderr || r.stdout || "Couldn't connect.");
          }
        };
        if (!state.removed) {
          await ask(["machine", "rm", name]);
          state.removed = true;
          localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
        }
        const args = ["machine", "add"];
        if (machine.via) args.push("--via", machine.target);
        else args.push(machine.target);
        args.push("--name", name);
        if (machine.session) args.push("--session", machine.session);
        if (machine.temporary) args.push("--temp");
        await ask(args);
        this.folded.delete(name);
        localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
        delete this.reconnecting[name];
      } catch (e) {
        state.error = String(e.message ?? e);
        state.busy = false;
      }
      localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
      this.refreshMachines(cx, true);
      cx.notify();
    });
  }

  menu(w, ps = panes(), g = null, tree = null) {
    const folder = normPath(place(w, ps));
    openOverlay({
      mod: "space-list",
      kind: "popup",
      width: 224,
      height: 320,
      props: {
        overlayMode: "context-menu",
        spaceId: w.id,
        spaceName: w.name,
        machine: w.machine ?? null,
        folder,
        key: appearanceKey(w.machine, folder),
        repoKey: this.repoAppearanceKey(w, g),
        isPinned: Boolean(this.pinForSpace(w, ps)),
        isWorktree: Boolean(tree),
        gitKind: g ? (g.linked ? "linked" : g.bare ? "bare" : "main") : null,
      },
    });
  }

  orderingDue(now) {
    return this.ordering && now - this.ordering.at >= 1000
      && this.ordering.machines.every(name => machines().some(m => m.name === name && m.layout === "ready"));
  }

  whereOf(s, ps) {
    const cache = this.reads?.whereBySpace;
    if (cache) {
      let key = cache.get(s.id);
      if (key === undefined) cache.set(s.id, key = where(s, ps));
      return key;
    }
    return where(s, ps);
  }

  publishAgentOrder(order) {
    const sig = order.join("\0");
    if (sig === this.lastAgentOrder) return;
    this.lastAgentOrder = sig;
    setAgentOrder(order);
  }

  // Spaces in order, each worktree space moved under its main checkout's.
  ordered(sp = spaces(), ps = panes(), ms = this.reads?.machines ?? machines()) {
    const ready = (w) => this.shown.has(w.id) || this.whereOf(w, ps) in this.git || Date.now() - (this.born[w.id] ??= Date.now()) > 1500;
    for (const w of sp) if (!this.shown.has(w.id) && ready(w)) this.shown.add(w.id);
    const list = sp.map((w, i) => ({ w, i, g: this.git[this.whereOf(w, ps)] ?? null }));
    const mains = new Set(list.filter((r) => r.g && !r.g.linked).map((r) => r.g.repo));
    const nested = (r) => r.g?.linked && mains.has(r.g.repo);
    const out = [];
    const placed = new Set(); // repos whose worktrees are listed (under the first of its spaces)
    for (const r of list) {
      if (nested(r)) continue;
      out.push({ ...r, tree: null });
      if (!r.g || r.g.linked || placed.has(r.g.repo)) continue;
      placed.add(r.g.repo);
      const kids = list.filter((k) => nested(k) && k.g.repo === r.g.repo);
      kids.forEach((k, n) => out.push({ ...k, tree: n === kids.length - 1 ? "└─" : "├─" }));
    }
    // Simulate the batch so later indexes include earlier moves. An attempted
    // write can lose a sync conflict: allow the echo to settle before retrying.
    const order = sp.map(w => w.id);
    const target = out.map(r => r.w.id);
    if (order.every((id, i) => id === target[i])) {
      this.ordering = null;
    } else {
      const key = JSON.stringify([order, target, ms]);
      if (this.ordering?.key !== key || this.orderingDue(Date.now())) {
        const moved = new Set();
        this.ordering = { key, at: Date.now(), machines: [] };
        for (let i = 0; i < out.length; i++) {
          const from = order.indexOf(out[i].w.id);
          if (from === i) continue;
          run("space.move", { id: out[i].w.id, index: i + 1 });
          moved.add(out[i].w.machine ?? null);
          order.splice(i, 0, order.splice(from, 1)[0]);
        }
        this.ordering.machines = [...moved];
      }
    }
    return out.filter(r => this.shown.has(r.w.id));
  }

  trackAgents(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed", JSON.stringify(this.changed));
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  agentStatusBadge(t, status, compact = false) {
    const color = t[status] ?? t.dim;
    if (status === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(t.working).spin(900);
    if (status === "blocked" && compact) return div().size(14).flex_none().rounded(4).bg(t.blocked + "26").text_size(10.5).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("!");
    if (status === "blocked") return div().flex_none().px(6).h(18).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).flex().items_center().child("Needs you");
    if (status === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
    return div().size(7).mx(3).flex_none().rounded(4).bg(status === "done" ? color : t.dim + "00");
  }

  agentContext(sp, ps, now) {
    const rawAgents = agents();
    this.trackAgents(rawAgents, now);
    const listed = new Map(rawAgents.map((a) => [a.address, a.status]));
    const related = relatedTerminals();
    const termNameByAddr = new Map();
    for (const k of related) {
      if (k.state === "live" && k.name) termNameByAddr.set(k.address, k.name);
    }
    const children = liveChildren(related);
    const records = liveRecordChildren(related);
    const shownAgent = focused()?.agent ?? null;
    const subsByAddr = new Map();
    const subsOf = (addr) => {
      let s = subsByAddr.get(addr);
      if (!s) subsByAddr.set(addr, s = subAgentTree(children, records, addr));
      return s;
    };
    const nested = new Set();
    for (const a of rawAgents) {
      for (const s of subsOf(a.address)) if (s.t.kind !== "record") nested.add(s.t.address);
    }
    const topAgents = rawAgents.filter((a) => a.pinned || !nested.has(a.address));
    const orderIdx = new Map(this.pinnedAgentOrder.map((addr, idx) => [addr, idx]));
    const pinnedAgents = topAgents
      .filter((a) => a.pinned)
      .sort((a, b) => {
        const ia = orderIdx.has(a.address) ? orderIdx.get(a.address) : Number.MAX_SAFE_INTEGER;
        const ib = orderIdx.has(b.address) ? orderIdx.get(b.address) : Number.MAX_SAFE_INTEGER;
        return ia - ib;
      });
    const pinAddrs = new Set(pinnedAgents.map((a) => a.address));
    const bySpace = new Map();
    for (const a of topAgents) {
      if (pinAddrs.has(a.address)) continue;
      if (!bySpace.has(a.space)) bySpace.set(a.space, []);
      bySpace.get(a.space).push(a);
    }
    const machineBySpace = new Map(sp.map((s) => [s.id, s.machine ?? null]));

    const leads = leadPanesByTab(ps);
    const tabs = new Map(sp.flatMap((s) => s.tabs ?? []).map((tab) => [tab.id, tab]));
    const tabCounts = new Map();
    for (const a of topAgents) tabCounts.set(a.tab, (tabCounts.get(a.tab) ?? 0) + 1);
    const labelOf = (a) => {
      const tab = tabs.get(a.tab);
      const many = (tabCounts.get(a.tab) ?? 0) > 1;
      const raw = tab
        ? agentTabTitle(many ? { ...tab, named: false } : tab, many ? a : leads.get(a.tab))
        : (a.title || a.program?.name || "");
      return /^\d+$/.test(raw) ? (a.program?.name || raw) : raw;
    };

    // The agents "Fold all" acts on: those with something listed under them.
    this.foldableAgents = topAgents.filter((a) => subsOf(a.address).length > 0).map((a) => a.address);

    return { listed, children, records, termNameByAddr, subsOf, shownAgent, pinnedAgents, bySpace, machineBySpace, labelOf };
  }

  // Folds every agent's list, or opens them all again when none is left open.
  toggleAllAgents(cx) {
    const fold = this.foldableAgents.some((addr) => !this.foldedAgents.has(addr));
    for (const addr of this.foldableAgents) fold ? this.foldedAgents.add(addr) : this.foldedAgents.delete(addr);
    cx.notify();
  }

  clearDragState(cx) {
    if (this.pressed === null && this.pressedPin === null && this.pressedAgent === null) return;
    this.pressed = null;
    this.over = null;
    this.pressedPin = null;
    this.overPin = null;
    this.pressedAgent = null;
    this.overAgent = null;
    cx?.notify();
  }

  canDropAgentOnSpace(w) {
    const src = this.pressedAgent;
    if (!src || !w) return false;
    return (src.machine ?? null) === (w.machine ?? null) && (src.space !== w.id || src.pinned);
  }

  reorderPinnedAgents(fromAddr, toAddr, after, currentPinned) {
    const base = currentPinned.map((a) => a.address);
    const list = base.filter((addr) => addr !== fromAddr);
    if (toAddr === null) {
      list.unshift(fromAddr);
    } else {
      const idx = list.indexOf(toAddr);
      if (idx === -1) list.push(fromAddr);
      else list.splice(after ? idx + 1 : idx, 0, fromAddr);
    }
    this.pinnedAgentOrder = list;
    try { localStorage.setItem("agents.pinnedOrder", JSON.stringify(list)); } catch {}
  }

  reorderAgentTabInSpace(src, dstTabId, spaceId, after) {
    const sp = spaces().find((s) => s.id === spaceId);
    const tabs = sp?.tabs ?? [];
    const dstIdx = tabs.findIndex((tb) => tb.id === dstTabId);
    if (dstIdx === -1) return;
    const srcIdx = tabs.findIndex((tb) => tb.id === src.tab);
    const desiredIdx = after
      ? (srcIdx >= 0 && srcIdx < dstIdx ? dstIdx + 1 : dstIdx + 2)
      : (srcIdx >= 0 && srcIdx < dstIdx ? dstIdx : dstIdx + 1);
    const clamped = Math.max(1, Math.min(tabs.length, desiredIdx));
    if (srcIdx + 1 !== clamped) run("tab.move", { id: src.tab, index: clamped });
  }

  async moveAgentToSpace(src, targetSpaceId, targetTabId, after, cx) {
    if (!src?.address || !targetSpaceId || this.movingAgent || src.space === targetSpaceId) return;
    const term = src.address;
    this.movingAgent = true;
    const sleep = (ms) => new Promise((r) => cx.timer.after(ms, r));
    try {
      const spBefore = spaces();
      const psBefore = panes();
      const srcSpace = spBefore.find((s) => s.id === src.space);
      const dstSpace = spBefore.find((s) => s.id === targetSpaceId);
      if (!dstSpace || (srcSpace?.machine ?? null) !== (dstSpace.machine ?? null)) return;

      const srcPane = psBefore.find((p) => p.terminal === term);
      if (!srcPane) return;
      const srcTab = srcSpace?.tabs?.find((tb) => tb.id === srcPane.tab);
      const srcTabPanes = psBefore.filter((p) => p.tab === srcPane.tab);
      const savedTabName = srcTabPanes.length === 1 && srcTab?.named ? srcTab.name : null;
      const savedPaneName = srcPane.name || null;

      let targetIndex = null;
      if (targetTabId) {
        const idx = (dstSpace.tabs ?? []).findIndex((tb) => tb.id === targetTabId);
        if (idx !== -1) targetIndex = after ? idx + 2 : idx + 1;
      }

      if (src.pinned) run("terminal.pin", { terminal: term, pinned: false });

      // 1. Park removes the pane while keeping the terminal (and any sub-agents) running.
      run("terminal.park", { terminal: term });
      const parkDeadline = Date.now() + 2500;
      while (Date.now() < parkDeadline) {
        await sleep(25);
        if (!panes().some((p) => p.terminal === term)) break;
      }
      if (panes().some((p) => p.terminal === term)) return;

      // 2. Select destination space so `terminal.keep` places the new tab there.
      run("space.select", { id: targetSpaceId });
      const selDeadline = Date.now() + 1500;
      while (Date.now() < selDeadline) {
        await sleep(25);
        if (spaces().find((s) => s.active)?.id === targetSpaceId) break;
      }
      if (spaces().find((s) => s.active)?.id !== targetSpaceId) return;

      await sleep(70);

      // 3. Re-adopt the live terminal into a tab in the target space.
      run("terminal.keep", { terminal: term, place: "tab" });
      let created = null;
      let retried = false;
      const keepStart = Date.now();
      const keepDeadline = keepStart + 2500;
      while (Date.now() < keepDeadline) {
        await sleep(25);
        created = panes().find((p) => p.terminal === term) ?? null;
        if (created) break;
        if (!retried && Date.now() - keepStart > 450) {
          retried = true;
          run("terminal.keep", { terminal: term, place: "tab" });
        }
      }
      if (!created) return;

      // 4. Move the tab to the dropped slot and restore custom tab/pane names.
      const activeSpace = spaces().find((s) => s.id === targetSpaceId);
      const tabList = activeSpace?.tabs ?? [];
      if (targetIndex && tabList.length >= 1) {
        const clamped = Math.max(1, Math.min(tabList.length, targetIndex));
        const curIdx = tabList.findIndex((tb) => tb.id === created.tab) + 1;
        if (curIdx > 0 && curIdx !== clamped) run("tab.move", { id: created.tab, index: clamped });
      }
      if (savedTabName) run("tab.rename", { id: created.tab, name: savedTabName });
      if (savedPaneName && created.name !== savedPaneName) run("pane.rename", { pane: created.pane, name: savedPaneName });
      run("tab.select", { id: created.tab });
      run("pane.focus", { pane: created.pane });
      cx.notify();
    } finally {
      this.movingAgent = false;
    }
  }

  dropAgentOnAgent(src, dst, after, cx) {
    if (!src || !dst || src.address === dst.address) return;
    if (dst.pinned) {
      const currentPinned = agents().filter((x) => x.pinned);
      const orderIdx = new Map(this.pinnedAgentOrder.map((addr, idx) => [addr, idx]));
      currentPinned.sort((a, b) => (orderIdx.get(a.address) ?? Number.MAX_SAFE_INTEGER) - (orderIdx.get(b.address) ?? Number.MAX_SAFE_INTEGER));
      if (!src.pinned) run("terminal.pin", { terminal: src.address, pinned: true });
      this.reorderPinnedAgents(src.address, dst.address, after, currentPinned);
      return;
    }
    if (src.space === dst.space) {
      if (src.pinned) run("terminal.pin", { terminal: src.address, pinned: false });
      if (src.tab === dst.tab) {
        if (src.pane && dst.pane && src.pane !== dst.pane) run("pane.swap", { pane: src.pane, target: dst.pane });
      } else {
        this.reorderAgentTabInSpace(src, dst.tab, dst.space, after);
      }
      return;
    }
    cx.spawn((cx2) => this.moveAgentToSpace(src, dst.space, dst.tab, after, cx2));
  }

  dropAgentOnSpace(src, w, cx) {
    if (!src || !w) return;
    if (src.space === w.id) {
      if (src.pinned) run("terminal.pin", { terminal: src.address, pinned: false });
      return;
    }
    cx.spawn((cx2) => this.moveAgentToSpace(src, w.id, null, true, cx2));
  }

  dropAgentOnPinnedHead(src) {
    if (!src) return;
    const currentPinned = agents().filter((x) => x.pinned);
    const orderIdx = new Map(this.pinnedAgentOrder.map((addr, idx) => [addr, idx]));
    currentPinned.sort((a, b) => (orderIdx.get(a.address) ?? Number.MAX_SAFE_INTEGER) - (orderIdx.get(b.address) ?? Number.MAX_SAFE_INTEGER));
    if (!src.pinned) run("terminal.pin", { terminal: src.address, pinned: true });
    this.reorderPinnedAgents(src.address, null, false, currentPinned);
  }

  copyAddress(addr, cx) {
    if (!addr) return;
    cx.write_to_clipboard(addr);
    const seq = ++this.copiedAddrSeq;
    this.copiedAddr = addr;
    cx.notify();
    cx.timer.after(1200, (cx2) => {
      if (this.copiedAddrSeq !== seq) return;
      this.copiedAddr = null;
      cx2.notify();
    });
  }

  agentIdBadge(t, id, addr, { label = null, name = null, compact = false, maxW = null } = {}) {
    const copied = this.copiedAddr === addr;
    const shown = label || addr;
    const tip = copied
      ? `Copied ${addr}`
      : name && name !== addr
        ? `${addr} (${name}) · Click to copy`
        : `Click to copy ${addr}`;
    const text = copied ? "copied" : shown;
    return div()
      .id(id)
      .flex_none()
      .px(compact ? 3 : 4)
      .h(compact ? 16 : 17)
      .flex()
      .items_center()
      .rounded(4)
      .cursor_pointer()
      .font_family("JetBrains Mono")
      .text_size(compact ? 9.5 : 10)
      .when(Boolean(maxW), (el) => el.max_w(maxW))
      .when(copied, (el) => el.bg(t.done + "22").text_color(t.done))
      .when(!copied, (el) => el.text_color(t.dim).hover((s) => s.bg(t.raised).text_color(t.foreground)))
      .tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        this.copyAddress(addr, cx);
      })
      .child(maxW ? div().min_w(0).truncate().child(text) : text);
  }

  subAgentRow(t, s, indentPx, listed, shownAgent) {
    const k = s.t;
    const isRecord = k.kind === "record";
    const st = kidStatus(k, listed);
    const pic = k.program?.icon ? agentProgramIcon(k.program, 13, isRecord ? t.dim : t.foreground, t.dim) : null;
    const on = !isRecord && k.address === shownAgent;
    const tip = isRecord ? recordTooltip(k, st) : null;
    const subLabel = k.name || k.template || k.program?.name || k.address;
    const showAddr = !isRecord && Boolean(k.address) && subLabel !== k.address;
    return h_flex()
      .id(`sub-${k.address}`)
      .pl(indentPx + 14)
      .pr(8)
      .rounded(7)
      .h(24)
      .flex_none()
      .gap(0)
      .items_center()
      .text_size(12)
      .cursor_pointer()
      .when(on, (el) => el.bg(t.raised))
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .hover((el) => el.bg(t.hover))
      .on_click(() => {
        const target = isRecord ? k.parent : k.address;
        return listed.has(target) ? run("pane.focus", { terminal: target }) : peek(target);
      })
      .children(s.lines.map((l) => div().self_start().mt(-4).w(9).h(16).mr(4).flex_none()
        .when(Boolean(l), (el) => el.border_l(1.5).border_color(t.input))
        .when(l === "└" || l === "├", (el) => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), (el) => el.child(div().mr(7).child(pic)))
      .child(div().flex_1().min_w(0).truncate().text_color(on ? t.foreground : t.muted).child(subLabel))
      .when(showAddr, (el) => el.child(
        this.agentIdBadge(t, `sub-id-${k.address}`, k.address, {
          label: shortAddress(k.address),
          name: k.name || null,
          compact: true,
        }).ml(4).mr(3),
      ))
      .when(isRecord && k.progress != null, (el) => el.child(div().flex_none().mr(4).text_size(10.5).text_color(t.dim).child(`${k.progress}%`)))
      .child(this.agentStatusBadge(t, st, true));
  }

  agentRowsWithSubs(a, indentPx, showSpace, visualIdx, ctx, t, now) {
    const subs = ctx.subsOf(a.address);
    const open = !this.foldedAgents.has(a.address);
    const label = ctx.labelOf(a);
    const when = this.since(a);
    const idle = a.status === "idle" && !a.focused;
    const isPinned = Boolean(a.pinned);
    const spaceMachine = ctx.machineBySpace.get(a.space) ?? (a.address.includes("/") ? a.address.split("/")[0] : null);
    const pic = agentProgramIcon(a.program, 14, t.foreground, t.dim);
    const draggingAgent = this.pressedAgent !== null;
    const isDraggedAway = draggingAgent
      && this.pressedAgent.address === a.address
      && (this.overAgent?.kind !== "agent" || this.overAgent?.address !== a.address);
    const isDropTarget = draggingAgent
      && this.overAgent?.kind === "agent"
      && this.overAgent.address === a.address
      && this.pressedAgent.address !== a.address;
    const hovered = !draggingAgent && this.hoveredAgent === a.address;

    const foldBtn = () => {
      const sts = subs.map((s) => kidStatus(s.t, ctx.listed));
      const top = sts.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
      return div()
        .id(`agent-fold-btn-${a.address}`)
        .h(18)
        .px(3)
        .gap(3)
        .flex()
        .items_center()
        .rounded(4)
        .text_size(10.5)
        .text_color(open ? t.dim : (t[top] ?? t.dim))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          open ? this.foldedAgents.add(a.address) : this.foldedAgents.delete(a.address);
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
        .when(!open, (el) => el.child(String(subs.length)));
    };

    const pinBtn = div()
      .id(`ag-pin-${a.address}`)
      .flex_none()
      .p(2)
      .rounded(4)
      .text_color(t.dim)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(isPinned ? "Unpin agent" : "Pin agent to the top")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run("terminal.pin", { terminal: a.address, pinned: !isPinned });
        this.hoveredAgent = null;
        cx.notify();
      })
      .child(svg(`mods/workspace-chrome/${isPinned ? "pin-off" : "pin"}.svg`).size(12));

    const name = showSpace ? (a.space_name || label) : (label || a.program?.name || "Agent");
    const extra = showSpace && label && label !== name ? label : null;

    const mainRow = h_flex()
      .relative()
      .id(`ag-${a.address}`)
      .pl(indentPx)
      .pr(8)
      .h(26)
      .flex_none()
      .rounded(7)
      .items_center()
      .gap(7)
      .text_size(12.5)
      .when(a.focused, (el) => el.bg(t.selected))
      .when(isDraggedAway, (el) => el.opacity(0.5))
      .when(isDropTarget, (el) => el.child(
        div().absolute().left(indentPx).right(4).h(2).rounded(1).bg(t.accent)
          .when(this.overAgent.after, (line) => line.bottom(0))
          .when(!this.overAgent.after, (line) => line.top(0)),
      ))
      .when(!draggingAgent, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)))
      .when(draggingAgent, (el) => el.cursor_grabbing())
      .on_hover((over, cx) => {
        const next = over ? a.address : (this.hoveredAgent === a.address ? null : this.hoveredAgent);
        if (next !== this.hoveredAgent) {
          this.hoveredAgent = next;
          cx.notify();
        }
      })
      .on_mouse_down("left", (_e, cx) => {
        cx.stop_propagation();
        this.pressed = null;
        this.over = null;
        this.pressedPin = null;
        this.overPin = null;
        this.pressedAgent = {
          address: a.address,
          pane: a.pane,
          tab: a.tab,
          space: a.space,
          machine: spaceMachine,
          pinned: isPinned,
          visualIdx,
        };
        this.overAgent = { kind: "agent", address: a.address, space: a.space, pinned: isPinned, after: false };
      })
      .on_mouse_move((_e, cx) => {
        if (this.pressedAgent === null) return;
        const src = this.pressedAgent;
        if (src.address === a.address) {
          const next = { kind: "agent", address: a.address, space: a.space, pinned: isPinned, after: false };
          if (!sameAgentOver(this.overAgent, next)) {
            this.overAgent = next;
            cx.notify();
          }
          return;
        }
        const canDrop = isPinned || (src.machine ?? null) === (spaceMachine ?? null);
        const next = canDrop
          ? { kind: "agent", address: a.address, space: a.space, pinned: isPinned, after: src.visualIdx < visualIdx }
          : null;
        if (!sameAgentOver(this.overAgent, next)) {
          this.overAgent = next;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        if (this.pressedAgent === null) return;
        cx.stop_propagation();
        const src = this.pressedAgent;
        const over = this.overAgent;
        this.pressedAgent = null;
        this.overAgent = null;
        if (src.address === a.address) {
          run("pane.focus", { pane: a.pane });
        } else if (over?.kind === "agent" && over.address === a.address) {
          this.dropAgentOnAgent(src, a, over.after, cx);
        }
        cx.notify();
      })
      .child(
        div()
          .id(`agent-ico-${a.address}`)
          .flex_none()
          .when(idle, (el) => el.opacity(0.82))
          .when(subs.length > 0, (el) => el
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              cx.stop_propagation();
              open ? this.foldedAgents.add(a.address) : this.foldedAgents.delete(a.address);
              cx.notify();
            }))
          .child(pic),
      )
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .gap(4)
          .items_center()
          .child(div().min_w(0).truncate().text_color(idle ? t.muted : t.foreground).child(name))
          .when(Boolean(extra), (el) => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`\u00b7 ${extra}`))),
      )
      .when(Boolean(a.address), (el) => el.child(
        this.agentIdBadge(t, `ag-id-${a.address}`, a.address, {
          label: showSpace ? a.address : shortAddress(a.address),
          name: ctx.termNameByAddr.get(a.address) ?? null,
          maxW: showSpace && a.address.includes("/") ? 88 : null,
        }),
      ))
      .when(subs.length > 0, (el) => el.child(foldBtn()))
      .when(hovered, (el) => el.child(pinBtn))
      .when(!hovered && Boolean(when), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(duration(now - when))))
      .child(this.agentStatusBadge(t, a.status, false));

    if (!open || !subs.length) return [mainRow];
    return [mainRow, ...subs.map((s) => this.subAgentRow(t, s, indentPx, ctx.listed, ctx.shownAgent))];
  }

  // The rows, under a header per machine once one isn't this computer, with each space's agents nested beneath it.
  grouped(t, sp, ps, gh, colors, now) {
    const rows = this.ordered(sp, ps);
    const ctx = this.agentContext(sp, ps, now);
    const agentOrder = ctx.pinnedAgents.map((a) => a.address);
    let agentVisualIdx = 0;
    const drawPin = (p) => this.pinnedRow(p, t);
    const { sleepingFor, remote } = this.machineGroups(rows, ps);
    const pinDivider = (m) => h_flex().id(`pin-sep-${m ?? "local"}`).h(22).flex_none().px(8).mt(4).gap(6).items_center().text_size(10.5).text_color(t.dim)
      .child(svg("mods/workspace-chrome/pin.svg").size(10).flex_none())
      .child("Pinned")
      .child(div().flex_1().h(1).bg(t.border));

    const pinnedHeadDrop = this.pressedAgent !== null && this.overAgent?.kind === "pinned-head";
    const pinnedAgentItems = ctx.pinnedAgents.length
      ? [
          h_flex().relative().id("pinned-agents-head").h(22).flex_none().px(8).gap(6).items_center().rounded(6).text_size(10.5).text_color(pinnedHeadDrop ? t.accent : t.dim)
            .when(pinnedHeadDrop, (el) => el.bg(t.accent + "1a").child(div().absolute().left(4).right(4).bottom(0).h(2).rounded(1).bg(t.accent)))
            .on_mouse_move((_e, cx) => {
              if (this.pressedAgent === null) return;
              const next = { kind: "pinned-head" };
              if (!sameAgentOver(this.overAgent, next)) {
                this.overAgent = next;
                cx.notify();
              }
            })
            .on_mouse_up("left", (_e, cx) => {
              if (this.pressedAgent === null) return;
              cx.stop_propagation();
              const src = this.pressedAgent;
              const over = this.overAgent;
              this.pressedAgent = null;
              this.overAgent = null;
              if (over?.kind === "pinned-head") this.dropAgentOnPinnedHead(src);
              cx.notify();
            })
            .child(svg("mods/workspace-chrome/pin.svg").size(10).flex_none())
            .child("Pinned agents")
            .child(div().flex_1().h(1).bg(t.border)),
          ...ctx.pinnedAgents.flatMap((a) => this.agentRowsWithSubs(a, 8, true, agentVisualIdx++, ctx, t, now)),
          div().id("pinned-agents-sep").h(4).flex_none(),
        ]
      : [];

    const emitSpaces = (mine, baseOffset) => {
      const out = [];
      let activeIdx = -1;
      for (let idx = 0; idx < mine.length; idx++) {
        const r = mine[idx];
        const spaceAgents = ctx.bySpace.get(r.w.id) ?? [];
        for (const a of spaceAgents) agentOrder.push(a.address);

        // Collect linked worktrees immediately following a main space so folding hides them too.
        const worktrees = [];
        if (!r.tree) {
          let j = idx + 1;
          while (j < mine.length && mine[j].tree) worktrees.push(mine[j++]);
        }
        const folded = this.foldedSpaces.has(r.w.id);
        const hiddenAgents = folded
          ? [...spaceAgents, ...worktrees.flatMap((wt) => ctx.bySpace.get(wt.w.id) ?? [])]
          : [];
        const hiddenStatuses = folded
          ? hiddenAgents.flatMap((a) => [a.status, ...ctx.subsOf(a.address).map((s) => kidStatus(s.t, ctx.listed))])
          : [];
        const hasChildren = spaceAgents.length > 0 || worktrees.length > 0;

        if (r.w.active && activeIdx === -1) activeIdx = baseOffset + out.length;
        out.push(this.row(r, t, ps, gh, colors, spaceAgents, hiddenAgents, hasChildren, folded, hiddenStatuses));

        if (folded) {
          for (const wt of worktrees) {
            for (const a of ctx.bySpace.get(wt.w.id) ?? []) agentOrder.push(a.address);
          }
          idx += worktrees.length;
          continue;
        }

        const indentPx = r.tree ? 40 : 24;
        for (const a of spaceAgents) {
          if (a.focused) activeIdx = baseOffset + out.length;
          out.push(...this.agentRowsWithSubs(a, indentPx, false, agentVisualIdx++, ctx, t, now));
        }
      }
      return { out, activeIdx };
    };

    this.activeAt = -1;
    let before = pinnedAgentItems.length;
    const ms = this.reads?.machines ?? machines();
    const loading = m => {
      const ml = ms.find(k => k.name === m)?.layout;
      return ml === "loading" || (!ml && this.machines.some(k => k.name === m && k.state === "connected"))
        || sp.some(s => (s.machine ?? null) === m && !this.shown.has(s.id));
    };
    const loadingRow = m => h_flex().id(`machine-loading-${m ?? "local"}`).h(28).flex_none().px(8).items_center().text_size(12).text_color(t.dim).child("Loading…");

    if (!remote.length) {
      if (loading(null) && !rows.length) {
        this.publishAgentOrder(agentOrder);
        return [...pinnedAgentItems, loadingRow(null)];
      }
      const { out, activeIdx } = emitSpaces(rows, before);
      this.activeAt = activeIdx;
      const sleeping = sleepingFor(null);
      this.publishAgentOrder(agentOrder);
      return [
        ...pinnedAgentItems,
        ...out,
        ...(sleeping.length ? [pinDivider(null), ...sleeping.map(drawPin)] : []),
      ];
    }

    const machineNames = [null, ...remote];
    const machineItems = machineNames.flatMap((m) => {
      const mine = rows.filter((r) => (r.w.machine ?? null) === m);
      const sleeping = sleepingFor(m);
      const repair = this.reconnecting[m];
      const machine = this.machines.find(k => k.name === m) ?? repair?.machine;
      const connected = !m || machine?.state === "connected";
      const rebuilt = this.rebuilt(machine) || !!repair;
      const login = machine?.state === "needs_login" ? `hc machine login ${m}` : null;
      const folded = this.folded.has(m);
      const icon = svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(13).flex_none();
      const head = h_flex().id(`machine-${m ?? "local"}`).h(26).flex_none().px(8).gap(7).items_center().text_size(11).text_color(t.dim)
        .cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => {
          folded ? this.folded.delete(m) : this.folded.add(m);
          localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
          cx.notify();
        })
        .when(machine?.keeps_running_after_logout === false, el => el.child(div().id(`machine-logout-${m}`)
          .flex_none().text_color(t.blocked).tooltip("Agents stop when you disconnect. Click for the fix.")
          .on_click((_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "machine-add", kind: "dialog", width: 560 }); }).child("⚠")))
        .child(icon)
        .child(div().flex_1().truncate().child(m ?? "This computer"))
        .when(!connected && !rebuilt && !login, el => el.child(div().flex_none().child((machine?.state ?? "asleep").replace(/_/g, " "))))
        .when(rebuilt, el => el.child(h_flex().flex_none().gap(3).items_center()
          .child(div().max_w(140).truncate().child(repair?.error || "rebuilt ·"))
          .child(div().id(`machine-connect-${m}`).text_color(repair?.error ? t.blocked : t.muted)
            .hover(s => s.text_color(t.foreground))
            .tooltip(repair?.error || "This machine was rebuilt or replaced. Click to connect to the new one.")
            .on_click((_e, cx) => { cx.stop_propagation(); this.reconnect(machine, cx); })
            .child(repair?.busy ? "Connecting…" : "Connect"))))
        .when(connected, el => el.child(div().id(`machine-add-${m ?? "local"}`).flex_none().px(4).rounded(4).hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip(`New space on ${m ?? "this computer"} (<prefix> C)`)
          .on_click((_e, cx) => { cx.stop_propagation(); run("space.new", { machine: m ?? "" }); }).child("+")))
        .child(div().size(6).rounded(3).flex_none().bg(connected ? t.ansi2 : t.dim))
        .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none());
      const empty = h_flex().id(`machine-new-${m ?? "local"}`).h(28).flex_none().px(8).gap(7).items_center().rounded(7)
        .text_size(12).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => run("space.new", { machine: m ?? "" }))
        .child(svg("mods/workspace-chrome/plus.svg").size(12)).child("New space there");
      if (rebuilt) { before += 1; return [head]; }
      const guidance = login ? [v_flex().px(8).pb(6).gap(3).flex_none()
        .child(div().text_size(11).text_color(t.blocked).child("needs a login: run"))
        .child(h_flex().gap(5).items_center()
          .child(div().flex_1().min_w(0).truncate().tooltip(login).text_size(11).text_color(t.muted).child(login))
          .child(div().id(`machine-login-copy-${m}`).flex_none().px(5).py(2).rounded(4)
            .text_size(11).text_color(t.foreground).bg(t.raised).cursor_pointer().hover(s => s.bg(t.hover))
            .on_click((_e, cx) => { cx.stop_propagation(); cx.write_to_clipboard(login); this.copiedLogin = login; cx.notify(); })
            .child(this.copiedLogin === login ? "Copied" : "Copy")))] : [];
      let body = [];
      if (!folded) {
        if (mine.length) {
          const { out, activeIdx } = emitSpaces(mine, before + 1 + guidance.length);
          if (activeIdx >= 0) this.activeAt = activeIdx;
          body = [
            ...out,
            ...(sleeping.length ? [pinDivider(m), ...sleeping.map(drawPin)] : []),
          ];
        } else if (sleeping.length) {
          body = sleeping.map(drawPin);
        } else {
          body = [loading(m) ? loadingRow(m) : empty];
        }
      } else {
        for (const r of mine) for (const a of ctx.bySpace.get(r.w.id) ?? []) agentOrder.push(a.address);
      }
      const items = [head, ...guidance, ...body];
      before += items.length;
      return items;
    });

    this.publishAgentOrder(agentOrder);
    return [...pinnedAgentItems, ...machineItems];
  }

  // Only what's unusual, after the name: "herdr \u00b7 spike \u21912 \u21931". The repo or
  // branch goes when the name already says it (a worktree is named after its branch),
  // and master/main go: nearly every space is on one. When the row is full, it
  // and the name both start from their text's width and give way in proportion.
  gitTail(g, tree, name, t, key, rowKey) {
    const raw = g.bare ? "" : (g.branch ?? "detached");
    const fullName = name.toLowerCase();
    const emoji = EMOJI.exec(name)?.[0];
    const label = emoji ? name.slice(emoji.length).trim().toLowerCase() : fullName;
    const same = (a) => {
      const text = a.toLowerCase();
      return text === fullName || text === label;
    };
    const branch = !raw || same(raw) || raw === "master" || raw === "main" ? "" : raw;
    const repo = tree || same(g.name) ? "" : g.name;
    const whereText = [repo, branch].filter(Boolean).join(" \u00b7 ");
    const syncing = key ? this.gitSyncing.get(key) : null;
    const busy = Boolean(syncing);
    const target = raw || g.head || "branch";
    const showAhead = g.ahead > 0 || syncing === "push";
    const showBehind = g.behind > 0 || syncing === "pull";

    const syncBtn = (action, glyphChar, count, color) => {
      const active = syncing === action;
      const tip = active
        ? `${action === "pull" ? "Pulling" : "Pushing"} ${target}…`
        : action === "pull"
          ? `Pull ${count} commit${count === 1 ? "" : "s"} into ${target} (git pull --ff-only)`
          : `Push ${count} commit${count === 1 ? "" : "s"} from ${target} (git push)`;
      return div()
        .id(`git-${action}-${rowKey}`)
        .flex_none()
        .px(4)
        .py(1)
        .rounded(4)
        .text_color(color)
        .tooltip(tip)
        .when(busy, (el) => el.opacity(0.55))
        .when(!busy, (el) => el.cursor_pointer().hover((s) => s.bg(t.raised)))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          if (!busy) this.syncGit(key, action, name, g, cx);
        })
        .child(active ? `${glyphChar}…` : `${glyphChar}${count}`);
    };

    return h_flex()
      .flex_auto()
      .min_w(whereText ? SIDE_MIN : 0)
      .gap(3)
      .justify_end()
      .items_center()
      .text_size(11.5)
      .text_color(t.dim)
      .when(Boolean(whereText), (el) => el.child(div().min_w(0).truncate().child(whereText)))
      .when(showAhead, (el) => el.child(syncBtn("push", "\u2191", g.ahead, t.ansi2)))
      .when(showBehind, (el) => el.child(syncBtn("pull", "\u2193", g.behind, t.ansi1)));
  }

  row({ w, i, g, tree }, t, ps, gh, colors, spaceAgents = [], hiddenAgents = [], hasChildren = false, folded = false, hiddenStatuses = null) {
    // One thing lit: when a visible agent beneath this space is focused, leave the highlight to that agent.
    const on = w.active && (folded || !spaceAgents.some((a) => a.focused));
    const fromIndex = this.pressed === null ? -1 : spaces().findIndex(s => s.id === this.pressed);
    const isPinned = Boolean(this.pinForSpace(w, ps));
    const hovered = this.hoveredRow === w.id;
    const showPinBtn = !tree && (hovered || isPinned);
    const pr = spacePullRequest(w, g, gh);
    const look = pr ? prLook(pr, t) : null;
    const topHidden = (hiddenStatuses ?? hiddenAgents.map((a) => a.status)).reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
    const agentDropOnSpace = this.pressedAgent !== null && this.overAgent?.kind === "space" && this.overAgent.space === w.id;
    return v_flex()
      .relative()
      .id(`space-${w.id}`)
      .px(8)
      .h(rowHeight({ tree }))
      .flex_none()
      .justify_center()
      .rounded(8)
      .when(on, (el) => el.bg(t.selected))
      .when(!on && this.pressedAgent === null, (el) => el.hover((s) => s.bg(t.hover)))
      .when(this.pressed === w.id && this.over !== w.id, (el) => el.opacity(0.5))
      .when(this.pressed !== null && this.over === w.id && this.pressed !== w.id, (el) => el.child(
        div().absolute().left(0).right(0).h(2).bg(t.accent)
          .when(fromIndex < i, line => line.bottom(0))
          .when(fromIndex > i, line => line.top(0)),
      ))
      .when(agentDropOnSpace, (el) => el.child(
        div().absolute().inset(0).rounded(8).bg(t.accent + "1a").border_1().border_color(t.accent),
      ))
      .on_hover((over, cx) => {
        const next = over ? w.id : (this.hoveredRow === w.id ? null : this.hoveredRow);
        if (next !== this.hoveredRow) {
          this.hoveredRow = next;
          cx.notify();
        }
      })
      .on_mouse_down("left", () => {
        this.pressedAgent = null;
        this.overAgent = null;
        this.pressed = w.id;
        this.over = w.id;
      })
      .on_mouse_move((_e, cx) => {
        if (this.pressedAgent !== null) {
          const next = this.canDropAgentOnSpace(w) ? { kind: "space", space: w.id } : null;
          if (!sameAgentOver(this.overAgent, next)) {
            this.overAgent = next;
            cx.notify();
          }
          return;
        }
        const source = spaces().find(s => s.id === this.pressed);
        const over = source && (source.machine ?? null) === (w.machine ?? null) ? w.id : null;
        if (this.pressed !== null && this.over !== over) {
          this.over = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        if (this.pressedAgent !== null) {
          cx.stop_propagation();
          const src = this.pressedAgent;
          const over = this.overAgent;
          this.pressedAgent = null;
          this.overAgent = null;
          if (over?.kind === "space" && over.space === w.id) this.dropAgentOnSpace(src, w, cx);
          cx.notify();
          return;
        }
        const from = this.pressed;
        const over = this.over;
        this.pressed = null;
        this.over = null;
        if (from !== null && over === w.id && from !== w.id) {
          const index = spaces().findIndex(s => s.id === w.id);
          if (index !== -1) run("space.move", { id: from, index: index + 1 });
        } else if (from === w.id) run("space.select", { id: w.id });
        cx.notify();
      })
      .on_mouse_down("right", () => this.menu(w, ps, g, tree))
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .when(Boolean(tree), el => el.pl(22).child(svg("mods/workspace-chrome/branch.svg").size(13).flex_none().text_color(t.dim)))
          .when(!tree, el => el.child(this.markForSpace(w, g, ps, colors, { size: 18, radius: 5, fontSize: 10.5 }, t)))
          .child(div().flex_initial().min_w(SIDE_MIN).truncate().text_color(t.foreground).child(w.name))
          .child(g ? this.gitTail(g, tree, w.name, t, this.whereOf(w, ps), w.id) : div().flex_1())
          .when(Boolean(look), (el) => el.child(
            div()
              .id(`space-pr-${w.id}`)
              .size(18)
              .flex_none()
              .flex()
              .items_center()
              .justify_center()
              .rounded(4)
              .text_color(look.color)
              .cursor_pointer()
              .hover((s) => s.bg(t.raised))
              .tooltip(`#${pr.number} · ${look.label}${pr.title ? `\n${pr.title}` : ""}\nClick to open PR`)
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => { cx.stop_propagation(); if (pr.url) cx.open_url(pr.url); })
              .child(svg(look.icon).size(12).flex_none()),
          ))
          .when(showPinBtn, (el) => el.child(
            div().id(`space-pin-${w.id}`).size(20).flex_none().flex().items_center().justify_center().rounded(5).cursor_pointer()
              .text_color(isPinned ? t.accent : t.dim)
              .hover((s) => s.bg(t.raised).text_color(isPinned ? t.foreground : t.accent))
              .tooltip(isPinned ? "Unpin space" : "Pin space (stays in sidebar when closed)")
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => { cx.stop_propagation(); this.togglePinSpace(w, ps, cx); })
              .child(svg(`mods/workspace-chrome/${isPinned && hovered ? "pin-off" : "pin"}.svg`).size(12)),
          ))
          .when(hasChildren, (el) => el.child(
            div()
              .id(`space-fold-${w.id}`)
              .h(18)
              .px(3)
              .gap(2)
              .flex_none()
              .flex()
              .items_center()
              .rounded(4)
              .text_size(10.5)
              .text_color(folded ? (t[topHidden] ?? t.dim) : t.dim)
              .cursor_pointer()
              .hover((s) => s.bg(t.raised).text_color(t.foreground))
              .tooltip(folded ? "Show agents" : "Hide agents")
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => {
                cx.stop_propagation();
                if (!this.foldedSpaces.delete(w.id)) this.foldedSpaces.add(w.id);
                localStorage.setItem("spaces.folded", JSON.stringify([...this.foldedSpaces]));
                cx.notify();
              })
              .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none())
              .when(folded && hiddenAgents.length > 0, (btn) => btn.child(String(hiddenAgents.length))),
          )),
      );
  }

  pinnedRow(pin, t) {
    const key = pinKey(pin.machine, pin.folder);
    const g = this.git[key] ?? null;
    const color = pin.color ?? "ansi6";
    const fill = color.startsWith("#") ? color : (MARK[color] ?? t[color]);
    const rowId = `pin:${key}`;
    const hovered = this.hoveredRow === rowId;
    const pinned = this.pinnedList();
    const fromIdx = this.pressedPin === null ? -1 : pinned.findIndex((p) => pinKey(p.machine, p.folder) === this.pressedPin);
    const myIdx = this.pressedPin === null ? -1 : pinned.findIndex((p) => pinKey(p.machine, p.folder) === key);
    return v_flex()
      .relative()
      .id(`pinned-${key}`)
      .px(8)
      .h(30)
      .flex_none()
      .justify_center()
      .rounded(8)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .tooltip(`Open ${pin.name} (${pin.folder})`)
      .when(this.pressedPin === key && this.overPin !== key, (el) => el.opacity(0.5))
      .when(this.pressedPin !== null && this.overPin === key && this.pressedPin !== key, (el) => el.child(
        div().absolute().left(0).right(0).h(2).bg(t.accent)
          .when(fromIdx < myIdx, (line) => line.bottom(0))
          .when(fromIdx > myIdx, (line) => line.top(0)),
      ))
      .on_hover((over, cx) => {
        const next = over ? rowId : (this.hoveredRow === rowId ? null : this.hoveredRow);
        if (next !== this.hoveredRow) {
          this.hoveredRow = next;
          cx.notify();
        }
      })
      .on_mouse_down("left", () => {
        this.pressedPin = key;
        this.overPin = key;
      })
      .on_mouse_move((_e, cx) => {
        if (this.pressedPin === null) return;
        const source = this.pinnedList().find((p) => pinKey(p.machine, p.folder) === this.pressedPin);
        const over = source && (source.machine ?? null) === (pin.machine ?? null) ? key : null;
        if (this.overPin !== over) {
          this.overPin = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        const from = this.pressedPin;
        const over = this.overPin;
        this.pressedPin = null;
        this.overPin = null;
        if (from !== null && over === key && from !== key) {
          this.reorderPinned(from, key);
        } else if (from === key) {
          this.openPinned(pin);
        }
        cx.notify();
      })
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.unpinByKey(key, cx); })
      .child(
        h_flex()
          .gap(7)
          .items_center()
          .child(renderSpaceMark({
            name: pin.name,
            color,
            appearance: getSpaceAppearance(key, null, this.reads?.appearances),
            autoIconPath: (this.reads?.autoIcons ?? getAutoIcons())[key]?.path ?? null,
            size: 18,
            radius: 5,
            fontSize: 10.5,
            dimOpacity: hovered ? 1 : 0.9,
            t,
          }))
          .child(div().flex_initial().min_w(SIDE_MIN).truncate().text_color(hovered ? t.foreground : t.muted).child(pin.name))
          .child(g ? this.gitTail(g, null, pin.name, t, key, `pin-${key}`) : div().flex_1())
          .when(hovered, (el) => el.child(
            div().id(`pinned-unpin-${key}`).size(20).flex_none().flex().items_center().justify_center().rounded(5).cursor_pointer()
              .text_color(t.dim).hover((s) => s.bg(t.raised).text_color(t.blocked))
              .tooltip("Unpin space")
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => { cx.stop_propagation(); this.unpinByKey(key, cx); })
              .child(svg("mods/workspace-chrome/pin-off.svg").size(12)),
          )),
      );
  }

  render() {
    if (this.overlay) return this.overlay.render();
    // Read once here; handlers and timers, which run later, read afresh.
    const pinned = this.pinnedList();
    const pinnedByKey = new Map();
    const pinnedByName = new Map();
    for (const p of pinned) {
      const k = pinKey(p.machine, p.folder);
      if (!pinnedByKey.has(k)) pinnedByKey.set(k, p);
      const nk = `${p.machine ?? ""}|${p.name}`;
      if (!pinnedByName.has(nk)) pinnedByName.set(nk, p);
    }
    this.reads = {
      pinned,
      pinnedByKey,
      pinnedByName,
      appearances: loadAppearances(),
      autoIcons: getAutoIcons(),
      machines: machines(),
      whereBySpace: new Map(),
    };
    try { return this.draw(); }
    finally { this.reads = null; }
  }

  draw() {
    this.redrawn = true;
    const t = theme();
    const collapsed = narrow();
    const now = Date.now();
    const palette = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
    const sp = spaces();
    const ps = panes();
    const ids = new Set(sp.map(p => p.id));
    const saved = Object.entries(shared("space.colors") ?? {});
    const kept = Object.fromEntries(saved.filter(([id]) => ids.has(id)));
    let changed = Object.keys(kept).length !== saved.length;
    for (const p of sp) {
      if (kept[p.id] || p.name === "~") continue;
      const key = this.whereOf(p, ps);
      const savedPinColor = this.pendingColors.get(key) ?? this.pinForSpace(p, ps)?.color;
      if (savedPinColor) {
        kept[p.id] = savedPinColor;
        this.pendingColors.delete(key);
      } else {
        const uses = c => Object.values(kept).filter(v => v === c).length;
        kept[p.id] = palette.reduce((best, c) => uses(c) < uses(best) ? c : best);
      }
      changed = true;
    }
    if (changed) setShared("space.colors", kept);
    if (collapsed) {
      return this.renderRail(t, sp, ps, kept, now);
    }
    const list = this.grouped(t, sp, ps, published("hub.github"), kept, now);
    // Bring the active space (or focused agent) into view only when the active target itself changes.
    const activeKey = `${sp.find(p => p.active)?.id ?? ""}:${focused()?.agent ?? ""}`;
    if (activeKey !== this.revealed) {
      this.revealed = activeKey;
      if (this.activeAt >= 0) this.scroll.scroll_to_item(this.activeAt);
    }
    return v_flex().id("space-list").size_full().min_h(0).overflow_hidden().bg(t.chrome).text_size(13)
      .on_window_mouse_move((e, cx) => {
        if (e.pressed_button !== "left") this.clearDragState(cx);
      })
      .child(h_flex().h(31).flex_none().pl(16).pr(10).items_center().justify_between().text_size(11.5).text_color(t.dim)
        .child(div().flex_1().child("Spaces"))
        .when(this.foldableAgents.length > 0, (el) => el.child(div().id("agents-fold-all").size(26).flex_none().flex().items_center().justify_center().rounded(6).hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip(this.foldableAgents.every((addr) => this.foldedAgents.has(addr)) ? "Unfold all agents" : "Fold all agents")
          .on_click((_e, cx) => this.toggleAllAgents(cx)).child(svg("assets/icons/collapse-all.svg").size(14))))
        .child(div().id("space-new").size(26).flex_none().flex().items_center().justify_center().rounded(6).hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip("New space (<prefix> C)")
          .on_click(() => run("space.new")).child(svg("mods/workspace-chrome/plus.svg").size(14))))
      .child(v_flex().id("space-list-scroll").flex_1().min_h(0).w_full().px(8).gap(2).pb(14).overflow_y_scrollbar().mode("always").track_scroll(this.scroll)
        // Only reveal the active space when the container height actually changes (e.g. window resize or Usage drawer toggle).
        .on_size_change((size, cx) => {
          const h = Math.round(size?.height ?? 0);
          if (h <= 0) return;
          const prev = this._listHeight ?? 0;
          this._listHeight = h;
          if (prev > 0 && Math.abs(h - prev) > 4 && this.activeAt >= 0) {
            this.scroll.scroll_to_item(this.activeAt);
            cx.notify();
          }
        })
        .on_mouse_up("left", (_e, cx) => this.clearDragState(cx))
        .children(list));
  }
}
