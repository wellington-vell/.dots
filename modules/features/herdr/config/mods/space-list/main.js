// Workspace spaces: stable colored avatars, worktrees under their checkout,
// grouped by machine when more than one is known. After a space's name, the repo
// its first terminal is in now, only where unusual: branch, ahead/behind. Agent state lives in the agents list, not here. Click to
// switch, right-click for its menu, drag to reorder.

import * as fs from "fs/promises";
import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, HoverCard } from "gpui-base";
import { spaces, machines, panes, agents, focused, props, run, openOverlay, exec, hc, notify, theme, shared, setShared, setAgentOrder, watchFolder, window, nextCommand, checking } from "herdr";
import { published } from "./lib/published.js";
import { bareHubRoot, cleanAgentTitle, gitPull, liveRecords, narrow, relatedTerminals, shortcuts, toggleSidebar, wheelStep } from "./lib/workspace.js";
import {
  MARK,
  normPath,
  appearanceKey,
  loadAppearances,
  hydrateAppearances,
  getSpaceAppearance,
  getAutoIcons,
  setAutoIcon,
  scanProjectIcons,
  materializeIcon,
  renderSpaceMark,
} from "./icons.js";
import { SpaceContextMenu, SpaceIconPicker } from "./picker.js";

const firstPanes = new WeakMap(); // a panes() result -> tab -> its first pane with a folder

// Where a space is now: its first terminal's live folder, else where it was made.
// `ps`: panes(), read once by the caller (each read copies every pane).
function place(s, ps) {
  let byTab = firstPanes.get(ps);
  if (!byTab) {
    firstPanes.set(ps, byTab = new Map());
    ps.forEach((p, i) => { if (p.cwd && !byTab.has(p.tab)) byTab.set(p.tab, { i, cwd: p.cwd }); });
  }
  let first = null;
  for (const c of s.tabs ?? []) {
    const p = byTab.get(c.id);
    if (p && (!first || p.i < first.i)) first = p;
  }
  return first?.cwd || s.folder;
}
const rowHeight = ({ tree }) => (tree ? 26 : 28);
// A space's name and its git tail never shrink below this, so a short one ("api")
// stays readable instead of turning into an ellipsis next to a long branch.
const SIDE_MIN = 48;
const where = (s, ps) => JSON.stringify([s.machine ?? null, normPath(place(s, ps))]);
const pinKey = (machine, folder) => JSON.stringify([machine ?? null, normPath(folder)]);
const base = (path) => path.replace(/\/+$/, "").split("/").pop();
// A repo's name from its git folder: the folder holding .git, a bare repo's own
// name, or the folder holding a hidden bare repo (<project>/.bare).
const repoName = (common) => {
  if (common.endsWith("/.git")) return base(common.slice(0, -5));
  const own = base(common);
  return own === ".bare" ? base(common.slice(0, -own.length - 1)) : own.replace(/\.git$/, "");
};
// Changes made outside Herdr (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK = 60000;
const FALLBACK_WATCHED = 120000;
const WATCH_DEBOUNCE = 1500;
const MACHINES_IDLE_MS = 60000;
// Places looked at together (two git runs each). All at once, a few hundred spaces
// run out of the app's open files (256 when started from the Dock on macOS) or
// past a machine core's 16 running execs, and those spaces wait for FALLBACK.
const AT_ONCE = 6;

export function parseTrackCounts(stdout) {
  const s = String(stdout ?? "");
  const ahead = Number(/ahead\s+(\d+)/.exec(s)?.[1] ?? 0);
  const behind = Number(/behind\s+(\d+)/.exec(s)?.[1] ?? 0);
  return [ahead, behind];
}

function sameGitInfo(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.name === b.name && a.branch === b.branch && a.head === b.head && a.ahead === b.ahead
    && a.behind === b.behind && a.repo === b.repo && a.linked === b.linked
    && Boolean(a.bare) === Boolean(b.bare);
}

const BARE_WORKTREE_RE = /must be run in a work tree|bare repository/i;
const NON_WORKTREE_RE = /not a git repository|must be run in a work tree|bare repository/i;
const GIT_REF_CHANGE_RE = /^(?:HEAD|packed-refs|FETCH_HEAD|config|refs(?:\/|$)|worktrees\/[^/]+\/HEAD$)/;

export function isRelevantGitChange(paths, repo) {
  if (!Array.isArray(paths) || !paths.length) return true;
  const prefix = repo ? `${repo.replace(/\/+$/, "")}/` : "";
  for (const raw of paths) {
    if (typeof raw !== "string" || !raw) continue;
    let rel = prefix && raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
    if (rel.startsWith(".git/")) rel = rel.slice(5);
    if (GIT_REF_CHANGE_RE.test(rel)) return true;
  }
  return false;
}

async function readLocalHead(gitDir) {
  if (!gitDir) return null;
  try {
    const raw = (await fs.readFile(`${gitDir}/HEAD`, "utf8")).trim();
    if (!raw) return null;
    if (raw.startsWith("ref:")) return { ok: true, fullRef: raw.slice(4).trim() };
    if (/^[0-9a-f]{40,64}$/i.test(raw)) return { ok: true, fullRef: "" };
  } catch {}
  return null;
}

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

const RAIL_SAYS = { working: "working", blocked: "needs you", done: "done", idle: "idle" };
const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
const STACK_RANK = { blocked: 4, working: 3, done: 2, idle: 1 };
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

function kidStatus(k, listed) {
  if (k.kind === "record") return k.status === "error" ? "blocked" : k.status;
  if (listed.has(k.address)) return listed.get(k.address);
  const s = k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
}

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

function recordTooltip(k, st) {
  return [k.name, k.detail, k.progress != null ? `${k.progress}%` : null, RAIL_SAYS[st] ?? st].filter(Boolean).join(" · ");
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

function agentProgramIcon(p, size, color, dimColor) {
  if (!p?.icon) return svg("mods/workspace-chrome/layers.svg").size(12).flex_none().text_color(dimColor);
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

const ghPrIndexCache = new WeakMap();

function getGhPrIndex(gh) {
  let idx = ghPrIndexCache.get(gh);
  if (idx) return idx;
  const byRepo = new Map();
  for (const [repoPath, entry] of Object.entries(gh.repos ?? {})) {
    const m = new Map();
    for (const p of entry?.prs ?? []) {
      if (p?.branch && !m.has(p.branch) && (!repoPath || p.repo === repoPath)) m.set(p.branch, p);
    }
    byRepo.set(repoPath, m);
  }
  const fallback = new Map();
  for (const p of gh.prs ?? []) {
    if (p?.branch && !fallback.has(p.branch)) fallback.set(p.branch, p);
  }
  idx = { byRepo, fallback };
  ghPrIndexCache.set(gh, idx);
  return idx;
}

function spacePullRequest(w, g, gh) {
  if (!gh || !g?.branch) return null;
  const repoPath = gh.spaceRepos?.[w.id];
  const idx = getGhPrIndex(gh);
  const byRepo = repoPath ? idx.byRepo.get(repoPath) : null;
  if (byRepo && byRepo.size > 0) return byRepo.get(g.branch) ?? null;
  const pr = idx.fallback.get(g.branch) ?? null;
  if (pr && (!repoPath || pr.repo === repoPath)) return pr;
  if (!repoPath) return null;
  const prs = gh.prs || [];
  return prs.find((p) => p.branch === g.branch && p.repo === repoPath) ?? null;
}

function prLook(pr, t) {
  if (pr.draft) return { icon: "assets/octicons/git-pull-request-draft.svg", color: t.dim, label: "draft" };
  if (pr.ci === "fail") return { icon: "assets/octicons/git-pull-request.svg", color: t.ansi1, label: "checks failed" };
  if (pr.review === "CHANGES_REQUESTED") return { icon: "assets/octicons/git-pull-request.svg", color: t.ansi3, label: "changes requested" };
  return { icon: "assets/octicons/git-pull-request.svg", color: t.ansi2, label: "open" };
}

function isPRLinkClick(event) {
  return window()?.platform === "macos"
    ? Boolean(event?.modifiers?.platform)
    : Boolean(event?.modifiers?.control || event?.modifiers?.platform);
}

function sameAgentOver(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind && a.address === b.address && a.space === b.space && a.pinned === b.pinned && a.after === b.after;
}

export default class Spaces extends View {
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

  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), those on
  // a machine that is back, and repos in view whose fallback is due.
  due(now, sp, ps) {
    // Moved there: what it knew of that place may be old.
    const at = {};
    for (const s of sp) at[s.id] = where(s, ps);
    const keys = new Set(Object.values(at).filter((k) => JSON.parse(k)[1]));
    for (const p of this.pinnedList()) {
      const k = pinKey(p.machine, p.folder);
      if (JSON.parse(k)[1]) keys.add(k);
    }
    for (const k of Object.keys(this.git)) if (!keys.has(k)) {
      delete this.git[k];
      delete this.checked[k];
      this.unsure.delete(k);
    }
    const repos = new Set(Object.values(this.git).filter(Boolean).map((g) => g.repo));
    for (const [repo, pending] of this.watching) if (!repos.has(JSON.stringify([null, repo]))) {
      this.watching.delete(repo);
      pending.cancel();
    }
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const spaceOf = {};
    for (const s of sp) for (const t of s.tabs ?? []) spaceOf[t.id] = s;
    const busy = {};
    for (const p of ps) {
      if (!p.terminal || !spaceOf[p.tab]) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[spaceOf[p.tab].id], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    for (const m of machines()) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) for (const k of keys) if (JSON.parse(k)[0] === m.name) due.add(k);
      this.ready[m.name] = ready;
    }
    if (window().active) {
      for (const k of keys) {
        const g = this.git[k];
        const asks = g || this.unsure.has(k);
        if (!asks || this.folded.has(JSON.parse(k)[0])) continue;
        const watched = Boolean(g?._repo && !JSON.parse(k)[0] && this.watching.has(g._repo));
        if (now - (this.checked[k] ?? 0) > (watched ? FALLBACK_WATCHED : FALLBACK)) due.add(k);
      }
    }
    return due;
  }

  // `key` and the other places in its repo (a commit there moves their ahead/behind).
  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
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

  // One look at a time, each place once however often it was asked for meanwhile.
  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      let anyChanged = false;
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(AT_ONCE, keys.length) }, async () => {
          while (next < keys.length) {
            if (await this.check(keys[next++], cx)) anyChanged = true;
          }
        }));
      }
      this.refreshing = false;
      if (anyChanged) cx.notify();
    });
  }

  // [ahead, behind] of a full ref against its upstream.
  async track(fullRef, cwd, on) {
    if (!fullRef) return [0, 0];
    const r = await exec("git", ["--no-optional-locks", "for-each-ref", "--format=%(upstream:track,nobracket)", fullRef], { cwd, on });
    return r.code === 0 ? parseTrackCounts(r.stdout) : [0, 0];
  }

  // One place's git: branch, ahead/behind, its repo.
  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    const hadKey = key in this.git;
    const prev = this.git[key] ?? null;
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      let top = prev?._top ?? null;
      let repo = prev?._repo ?? null;
      let gitDir = prev?._gitDir ?? null;
      let fullRef = null;

      if (prev?.bare && repo) {
        const localHead = !on && gitDir ? await readLocalHead(gitDir) : null;
        if (localHead?.ok) {
          const [ahead, behind] = await this.track(localHead.fullRef, cwd, on);
          const info = { ...prev, head: localHead.fullRef.replace(/^refs\/heads\//, "") || null, ahead, behind };
          this.git[key] = info;
          if (!on) this.watch(repo, cx);
          return !hadKey || !sameGitInfo(prev, info);
        }
        repo = null;
        gitDir = null;
      }

      if (top && repo) {
        const localHead = !on && gitDir ? await readLocalHead(gitDir) : null;
        if (localHead?.ok) {
          fullRef = localHead.fullRef;
        } else {
          const branchRes = await exec("git", ["--no-optional-locks", "symbolic-ref", "-q", "HEAD"], { cwd, on });
          if (branchRes.code === 0) fullRef = branchRes.stdout.trim();
          else if (branchRes.code === 1) fullRef = "";
          else {
            top = null;
            repo = null;
            gitDir = null;
          }
        }
      }

      if (!top || !repo) {
        // Ref-only read avoids scanning the worktree or waking its index watch.
        // Try a single rev-parse first; fall back to separate calls only if a path contains a newline.
        const combined = await exec(
          "git",
          ["--no-optional-locks", "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--git-dir"],
          { cwd, on },
        );
        if (combined.code !== 0) {
          if (BARE_WORKTREE_RE.test(combined.stderr ?? "")) {
            const bareRes = await exec(
              "git",
              ["--no-optional-locks", "rev-parse", "--path-format=absolute", "--git-common-dir", "--git-dir"],
              { cwd, on },
            );
            if (bareRes.code === 0) {
              const bareLines = bareRes.stdout.replace(/\n$/, "").split("\n");
              const bareRepo = bareLines[0]?.trim() || null;
              const bareGitDir = bareLines[1]?.trim() || bareRepo;
              if (bareRepo) {
                const headRes = await exec("git", ["--no-optional-locks", "symbolic-ref", "-q", "HEAD"], { cwd, on });
                const headRef = headRes.code === 0 ? headRes.stdout.trim() : "";
                const [ahead, behind] = await this.track(headRef, cwd, on);
                const info = {
                  name: repoName(bareRepo),
                  branch: null,
                  head: headRef.replace(/^refs\/heads\//, "") || null,
                  ahead,
                  behind,
                  repo: JSON.stringify([on, bareRepo]),
                  linked: false,
                  bare: true,
                  _top: null,
                  _repo: bareRepo,
                  _gitDir: bareGitDir,
                };
                this.git[key] = info;
                if (!on) this.watch(bareRepo, cx);
                return !hadKey || !sameGitInfo(prev, info);
              }
            }
          }
          if (!NON_WORKTREE_RE.test(combined.stderr ?? "")) {
            this.unsure.add(key);
            this.git[key] ??= null;
          } else {
            this.git[key] = null;
          }
          return !hadKey || prev !== this.git[key];
        }
        const lines = combined.stdout.replace(/\n$/, "").split("\n");
        if (lines.length === 3 && lines[0] && lines[1] && lines[2]) {
          [top, repo, gitDir] = lines;
        } else {
          const [r, common] = await both(
            exec("git", ["--no-optional-locks", "rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd, on }),
            exec("git", ["--no-optional-locks", "rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on }),
          );
          if (r.code !== 0 || common.code !== 0) {
            const errText = r.code !== 0 ? r.stderr : common.stderr;
            if (!NON_WORKTREE_RE.test(errText ?? "")) {
              this.unsure.add(key);
              this.git[key] ??= null;
            } else {
              this.git[key] = null;
            }
            return !hadKey || prev !== this.git[key];
          }
          top = r.stdout.replace(/\n$/, "");
          repo = common.stdout.replace(/\n$/, "");
          gitDir = null;
        }
      }

      if (fullRef === null) {
        const localHead = !on && gitDir ? await readLocalHead(gitDir) : null;
        if (localHead?.ok) {
          fullRef = localHead.fullRef;
        } else {
          const branchRes = await exec("git", ["--no-optional-locks", "symbolic-ref", "-q", "HEAD"], { cwd, on });
          fullRef = branchRes.code === 0 ? branchRes.stdout.trim() : "";
        }
      }
      const [ahead, behind] = await this.track(fullRef, cwd, on);
      const name = repoName(repo);
      const info = {
        name,
        branch: fullRef ? fullRef.replace(/^refs\/heads\//, "") : "(detached)",
        ahead,
        behind,
        repo: JSON.stringify([on, repo]),
        linked: repo !== `${top}/.git`,
        _top: top,
        _repo: repo,
        _gitDir: gitDir,
      };
      this.git[key] = info;
      if (!on) this.watch(repo, cx);
      return !hadKey || !sameGitInfo(prev, info);
    } catch {
      // Couldn't ask (the machine is away): keep what it showed, look again later.
      this.git[key] ??= null;
      this.unsure.add(key);
      return !hadKey;
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    const pending = watchFolder(repo);
    this.watching.set(repo, pending);
    cx.spawn(async (cx) => {
      let current = pending;
      try {
        for (;;) {
          const paths = await current;
          if (this.watching.get(repo) !== current) return;
          const mine = JSON.stringify([null, repo]);
          const hasKeys = Object.keys(this.git).some((k) => this.git[k]?.repo === mine);
          if (!hasKeys) break;
          if (isRelevantGitChange(paths, repo)) {
            const seq = (this.watchTimers.get(repo) ?? 0) + 1;
            this.watchTimers.set(repo, seq);
            cx.timer.after(WATCH_DEBOUNCE, (cx2) => {
              if (this.watchTimers.get(repo) !== seq) return;
              const keys = Object.keys(this.git).filter((k) => this.git[k]?.repo === mine);
              if (keys.length) this.refreshGit(keys, cx2);
            });
          }
          current = watchFolder(repo);
          this.watching.set(repo, current);
        }
      } catch {}
      if (this.watching.get(repo) === current) this.watching.delete(repo);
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

    return { listed, children, records, subsOf, shownAgent, pinnedAgents, bySpace, machineBySpace, labelOf };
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

  subAgentRow(t, s, indentPx, listed, shownAgent) {
    const k = s.t;
    const isRecord = k.kind === "record";
    const st = kidStatus(k, listed);
    const pic = k.program?.icon ? agentProgramIcon(k.program, 13, isRecord ? t.dim : t.foreground, t.dim) : null;
    const on = !isRecord && k.address === shownAgent;
    const tip = isRecord ? recordTooltip(k, st) : null;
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
        return listed.has(target) ? run("pane.focus", { terminal: target }) : run("terminal.peek", { terminal: target });
      })
      .children(s.lines.map((l) => div().self_start().mt(-4).w(9).h(16).mr(4).flex_none()
        .when(Boolean(l), (el) => el.border_l(1.5).border_color(t.input))
        .when(l === "└" || l === "├", (el) => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), (el) => el.child(div().mr(7).child(pic)))
      .child(div().flex_1().min_w(0).truncate().text_color(on ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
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
    const machine = showSpace && a.address.includes("/") ? a.address.split("/")[0] : null;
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
      .when(Boolean(machine), (el) => el.child(div().text_size(10).text_color(t.dim).child(machine)))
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

  syncGit(key, action, label, g, cx) {
    if (!key || this.gitSyncing.has(key)) return;
    const [on, cwd] = JSON.parse(key);
    if (!cwd) return;
    const branch = g?.branch || g?.head || "branch";
    const count = action === "pull" ? (g?.behind ?? 0) : (g?.ahead ?? 0);
    this.gitSyncing.set(key, action);
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const res = await (action === "pull"
          ? gitPull({ cwd, on, bare: g?.bare, branch: g?.head })
          : exec("git", ["push"], { cwd, on, timeout: 60_000 }))
          .catch((e) => ({ code: 1, stdout: "", stderr: String(e?.message ?? e) }));
        if (res.code === 0) {
          notify({
            title: `${action === "pull" ? "Pulled" : "Pushed"} ${label}`,
            body: `${branch}${count > 0 ? ` (${count} commit${count === 1 ? "" : "s"})` : ""}`,
            level: "success",
            timeout: 3500,
          });
          if (action === "push") setShared("hub.github.request", Date.now());
        } else {
          const rawErr = String(res.stderr || res.stdout || `git ${action} failed`).trim();
          const lines = rawErr.split("\n").map((l) => l.trim()).filter(Boolean);
          const pick = lines.find((l) => /^(fatal|error):/i.test(l)) ?? lines[0] ?? `git ${action} failed`;
          notify({
            title: `${action === "pull" ? "Pull" : "Push"} failed · ${label}`,
            body: pick.slice(0, 180),
            level: "error",
            timeout: 6000,
          });
        }
      } finally {
        this.gitSyncing.delete(key);
        const allKeys = new Set([...Object.keys(this.git), key]);
        this.refreshGit(this.sameRepo(key, allKeys), cx);
        cx.notify();
      }
    });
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

  railCard(t, key, head, items, live = true) {
    return v_flex()
      .id(`rail-card-${key}`)
      .w(36)
      .flex_none()
      .py(5)
      .gap(2)
      .items_center()
      .rounded(10)
      .border_1()
      .border_color(t.border)
      .when(!live, (el) => el.opacity(0.55))
      .child(head)
      .children(items);
  }

  railCorner(t, side) {
    const disc = div().absolute().bottom(0).size(12).rounded(6).bg(t.chrome).flex().items_center().justify_center();
    return side === "left" ? disc.left(0) : disc.right(0);
  }

  railCount(n, t) {
    return div()
      .absolute()
      .top(0)
      .right(0)
      .min_w(13)
      .h(13)
      .px(3)
      .rounded(7)
      .bg(t.blocked)
      .flex()
      .items_center()
      .justify_center()
      .text_size(8.5)
      .font_bold()
      .text_color("#ffffff")
      .child(n > 9 ? "9+" : String(n));
  }

  railMachineHead(m, mine, bySpace, folded, connected, machine, login, t) {
    const need = mine.reduce(
      (n, r) => n + (bySpace.get(r.w.id) ?? []).filter((a) => a.status === "blocked").length,
      0,
    );
    const tip = login
      ? `${m} needs a login: run ${login}. Click to open Machines.`
      : [
          m ?? "This computer",
          m ? (connected ? "connected" : (machine?.state ?? "asleep").replace(/_/g, " ")) : null,
          plural(mine.length, "space", "spaces"),
          need ? `${need} need${need === 1 ? "s" : ""} you` : null,
          folded ? "click to unfold" : "click to fold",
        ]
          .filter(Boolean)
          .join(" · ");
    return v_flex()
      .id(`rail-machine-${m ?? "local"}`)
      .relative()
      .w(28)
      .py(3)
      .flex_none()
      .items_center()
      .gap(2)
      .rounded(6)
      .cursor_pointer()
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tip)
      .on_click((_e, cx) => {
        if (login) {
          run("app.settings", { section: "machines" });
          return;
        }
        if (!this.folded.delete(m)) this.folded.add(m);
        localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
        cx.notify();
      })
      .child(svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(13).flex_none())
      .when(Boolean(m), (el) =>
        el.child(div().absolute().top(2).right(5).size(5).rounded(3).bg(connected ? t.ansi2 : t.dim)),
      )
      .when(folded, (el) =>
        el.child(
          h_flex()
            .gap(3)
            .items_center()
            .text_size(10)
            .child(div().text_color(t.dim).child(String(mine.length)))
            .when(need > 0, (row) => row.child(div().font_bold().text_color(t.blocked).child(String(need)))),
        ),
      );
  }

  railSpace({ w, g, tree }, list, ps, colors, gh, t) {
    const small = Boolean(tree);
    const need = list.filter((a) => a.status === "blocked").length;
    const working = list.some((a) => a.status === "working");
    const done = !need && list.some((a) => a.status === "done");
    const pr = spacePullRequest(w, g, gh);
    const look = pr ? prLook(pr, t) : null;
    const branch = g?.branch && g.branch !== "(detached)" ? g.branch : null;
    // One thing lit: a space whose focused agent sits beneath it leaves the highlight to that agent.
    const lit = w.active && !list.some((a) => a.focused);
    const tip = [
      small ? `${w.name} (worktree)` : w.name,
      branch && branch !== w.name ? branch : null,
      pr ? `#${pr.number} ${look.label}${pr.title ? `: ${pr.title}` : ""}` : null,
      need ? `${need} need${need === 1 ? "s" : ""} you` : working ? "working" : done ? "done" : null,
    ]
      .filter(Boolean)
      .join("\n");
    return div()
      .id(`rail-space-${w.id}`)
      .relative()
      .size(30)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .rounded(8)
      .cursor_pointer()
      .when(lit, (el) => el.bg(t.selected))
      .when(!lit, (el) => el.hover((s) => s.bg(t.hover)))
      .tooltip(tip)
      .on_mouse_down("right", () => this.menu(w, ps, g, tree))
      .on_click((event, cx) => {
        if (pr?.url && isPRLinkClick(event)) cx.open_url(pr.url);
        else run("space.select", { id: w.id });
      })
      .child(
        this.markForSpace(
          w,
          g,
          ps,
          colors,
          { size: small ? 18 : 22, radius: small ? 5 : 6, fontSize: small ? 9.5 : 10.5 },
          t,
        ),
      )
      .when(need > 0, (el) => el.child(this.railCount(need, t)))
      .when(done, (el) => el.child(div().absolute().top(1).right(1).size(7).rounded(4).bg(t.done)))
      .when(working, (el) =>
        el.child(this.railCorner(t, "right").child(svg("mods/workspace-chrome/spinner.svg").size(9).flex_none().text_color(t.working).spin(900))),
      )
      .when(Boolean(look), (el) =>
        el.child(this.railCorner(t, "left").text_color(look.color).child(svg(look.icon).size(9).flex_none())),
      );
  }

  railAgent(a, label, t) {
    const whereMachine = a.address.includes("/") ? ` · on ${a.address.split("/")[0]}` : "";
    const statusText = RAIL_SAYS[a.status] ?? "idle";
    const titleText = label && label !== a.space_name ? `${a.space_name ? `${a.space_name} · ` : ""}${label}` : (label || a.space_name || a.program?.name || "Agent");
    return div()
      .id(`rail-ag-${a.address}`)
      .relative()
      .size(26)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .rounded(7)
      .cursor_pointer()
      .when(a.focused, (el) => el.bg(t.selected))
      .when(!a.focused, (el) => el.hover((s) => s.bg(t.hover)))
      .tooltip(`${titleText} · ${statusText}${whereMachine}`)
      .on_click(() => run("pane.focus", { pane: a.pane }))
      .child(
        div()
          .when(a.status === "idle" || !a.status, (el) => el.opacity(0.82))
          .child(agentProgramIcon(a.program, 14, t.foreground, t.dim)),
      )
      .when(a.status === "working", (el) =>
        el.child(this.railCorner(t, "right").child(svg("mods/workspace-chrome/spinner.svg").size(8).flex_none().text_color(t.working).spin(900))),
      )
      .when(a.status === "blocked" || a.status === "done", (el) =>
        el.child(div().absolute().bottom(2).right(2).size(7).rounded(4).bg(t[a.status])),
      );
  }

  railPinnedSpace(pin, t) {
    const key = pinKey(pin.machine, pin.folder);
    const color = pin.color ?? "ansi6";
    return div()
      .id(`rail-pinned-${key}`)
      .size(30)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .rounded(8)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .tooltip(`${pin.name} (pinned — click to open)`)
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.unpinByKey(key, cx); })
      .on_click(() => this.openPinned(pin))
      .child(renderSpaceMark({
        name: pin.name,
        color,
        appearance: getSpaceAppearance(key, null, this.reads?.appearances),
        autoIconPath: (this.reads?.autoIcons ?? getAutoIcons())[key]?.path ?? null,
        size: 22,
        radius: 6,
        fontSize: 10.5,
        dimOpacity: 0.88,
        t,
      }));
  }

  handleStackScroll(spaceId, flat, frontIdx, curFocusedAddr, focusEntry, e, cx, fromRailTrigger = false) {
    // When the collapsed rail itself overflows, let plain wheel events scroll the rail;
    // Alt+scroll or scrolling over the hover card still cycles the stacked agents.
    if (fromRailTrigger && !e?.modifiers?.alt) {
      const contentH = this.railScroll?.content_size?.()?.height ?? 0;
      const viewH = this.railScroll?.viewport_size?.()?.height ?? 0;
      if (contentH > viewH + 1) return;
    }
    cx.stop_propagation();
    let last = this.stackWheelState.get(spaceId);
    if (!last) this.stackWheelState.set(spaceId, last = {});
    const step = wheelStep(last, e), now = Date.now();
    if (!step) return;
    const nextIdx = (frontIdx + step + flat.length) % flat.length;
    const next = flat[nextIdx];
    if (!next) return;
    const openInHerdr = Boolean(e.modifiers?.alt);
    if (openInHerdr) {
      this.stackFront.set(spaceId, { address: next.address, at: now, preview: false, baseFocused: next.address });
      focusEntry(next);
    } else {
      this.stackFront.set(spaceId, { address: next.address, at: now, preview: true, baseFocused: curFocusedAddr });
    }
    cx.notify();
  }

  railAgentStack({ w, g }, topList, flat, ctx, ps, colors, t, now) {
    const total = flat.length;
    const workingCount = flat.filter((x) => x.status === "working").length;
    const needCount = flat.filter((x) => x.status === "blocked").length;
    const doneCount = flat.filter((x) => x.status === "done").length;
    const hovered = this.hoveredStackTrigger === w.id || this.hoveredStackCard === w.id;

    // Pick front card in natural space order (matching hover card): recent Alt+scroll or active
    // plain-scroll preview first (until focus changes externally), then focused agent, else urgency.
    const saved = this.stackFront.get(w.id);
    const savedIdx = saved ? flat.findIndex((x) => x.address === saved.address) : -1;
    const focusedIdx = flat.findIndex((x) => x.focused);
    const curFocusedAddr = focusedIdx >= 0 ? flat[focusedIdx].address : null;
    const recentFocusScroll = savedIdx >= 0 && !saved.preview && now - saved.at < 400;
    const activePreview = savedIdx >= 0 && Boolean(saved.preview) && saved.baseFocused === curFocusedAddr;
    let frontIdx = (recentFocusScroll || activePreview)
      ? savedIdx
      : focusedIdx >= 0
        ? focusedIdx
        : savedIdx;
    if (frontIdx < 0) {
      let best = 0;
      for (let i = 1; i < flat.length; i++) {
        if ((STACK_RANK[flat[i].status] ?? 0) > (STACK_RANK[flat[best].status] ?? 0)) best = i;
      }
      frontIdx = best;
    }

    const layers = Math.min(3, total);
    const visible = [];
    for (let d = 0; d < layers; d++) visible.push(flat[(frontIdx + d) % total]);

    const specs = layers >= 3
      ? [
          { size: 21, icon: 13, radius: 6, rest: { x: 7, y: 8, op: 1 }, hover: { x: 9, y: 12, op: 1 } },
          { size: 18, icon: 11, radius: 5, rest: { x: 4, y: 4, op: 0.88 }, hover: { x: 4, y: 5, op: 0.96 } },
          { size: 16, icon: 10, radius: 5, rest: { x: 1, y: 1, op: 0.72 }, hover: { x: 0, y: 0, op: 0.90 } },
        ]
      : [
          { size: 21, icon: 13, radius: 6, rest: { x: 7, y: 6, op: 1 }, hover: { x: 9, y: 9, op: 1 } },
          { size: 18, icon: 11, radius: 5, rest: { x: 2, y: 1, op: 0.82 }, hover: { x: 0, y: 0, op: 0.96 } },
        ];

    const focusEntry = (entry) => {
      if (!entry) return;
      if (entry.kind === "agent") run("pane.focus", { pane: entry.pane });
      else {
        const target = entry.kind === "record" ? entry.parent : entry.address;
        if (ctx.listed.has(target)) run("pane.focus", { terminal: target });
        else run("terminal.peek", { terminal: target });
      }
    };

    const cardEls = [];
    for (let depth = layers - 1; depth >= 0; depth--) {
      const entry = visible[depth];
      const spec = specs[depth];
      const pos = hovered ? spec.hover : spec.rest;
      const isFrontFocused = depth === 0 && (entry.focused || recentFocusScroll);
      const isFrontPreview = depth === 0 && activePreview && !isFrontFocused;
      const bg = depth === 0
        ? (isFrontFocused ? t.selected : (hovered ? t.hover : t.raised))
        : t.raised;
      const borderColor = entry.status === "blocked"
        ? t.blocked
        : entry.status === "working"
          ? t.working
          : (isFrontFocused || isFrontPreview)
            ? t.accent
            : t.input;

      cardEls.push(
        div()
          .id(`rail-stack-card-${w.id}-${entry.address}`)
          .absolute()
          .left(pos.x)
          .top(pos.y)
          .w(spec.size)
          .h(spec.size)
          .rounded(spec.radius)
          .bg(bg)
          .border_1()
          .border_color(borderColor)
          .when(depth === 0, (el) => el.shadow_sm())
          .opacity(pos.op)
          .spring("left", { response: 210, damping: 0.8 })
          .spring("top", { response: 210, damping: 0.8 })
          .spring("width", { response: 210, damping: 0.84 })
          .spring("height", { response: 210, damping: 0.84 })
          .transition("opacity", 140)
          .flex()
          .items_center()
          .justify_center()
          .child(
            div()
              .when(depth === 0 && (entry.status === "idle" || !entry.status) && !isFrontFocused && !isFrontPreview, (el) => el.opacity(0.84))
              .child(agentProgramIcon(entry.program, spec.icon, t.foreground, t.dim)),
          ),
      );
    }

    const countBadge = div()
      .absolute()
      .top(0)
      .right(0)
      .min_w(13)
      .h(13)
      .px(3)
      .rounded(7)
      .flex()
      .items_center()
      .justify_center()
      .text_size(8.5)
      .font_bold()
      .when(needCount > 0, (el) => el.bg(t.blocked).text_color("#ffffff"))
      .when(needCount === 0 && workingCount > 0, (el) => el.bg(t.chrome).border_1().border_color(t.working).text_color(t.working))
      .when(needCount === 0 && workingCount === 0 && doneCount > 0, (el) => el.bg(t.done).text_color("#ffffff"))
      .when(needCount === 0 && workingCount === 0 && doneCount === 0, (el) => el.bg(t.chrome).border_1().border_color(t.input).text_color(t.muted))
      .child(total > 9 ? "9+" : String(total));

    const onScroll = (e, cx) => this.handleStackScroll(w.id, flat, frontIdx, curFocusedAddr, focusEntry, e, cx, false);
    const onTriggerScroll = (e, cx) => this.handleStackScroll(w.id, flat, frontIdx, curFocusedAddr, focusEntry, e, cx, true);

    const trigger = div()
      .id(`rail-stack-${w.id}`)
      .relative()
      .w(30)
      .h(layers >= 3 ? 34 : 30)
      .flex_none()
      .cursor_pointer()
      .on_hover((over, cx) => {
        const next = over ? w.id : (this.hoveredStackTrigger === w.id ? null : this.hoveredStackTrigger);
        if (next !== this.hoveredStackTrigger) {
          this.hoveredStackTrigger = next;
          cx.notify();
        }
      })
      .on_scroll_wheel(onTriggerScroll)
      .on_click((_e, cx) => {
        const front = flat[frontIdx];
        const target = (activePreview && front && !front.focused)
          ? front
          : focusedIdx >= 0
            ? flat[(focusedIdx + 1) % flat.length]
            : front;
        if (!target) return;
        this.stackFront.set(w.id, { address: target.address, at: Date.now(), preview: false, baseFocused: target.address });
        focusEntry(target);
        cx.notify();
      })
      .children(cardEls)
      .child(countBadge)
      .when(workingCount > 1, (el) => el.child(
        h_flex()
          .absolute()
          .bottom(0)
          .right(0)
          .h(13)
          .px(3)
          .gap(2)
          .rounded(7)
          .bg(t.chrome)
          .border_1()
          .border_color(t.working)
          .items_center()
          .justify_center()
          .child(svg("mods/workspace-chrome/spinner.svg").size(7).flex_none().text_color(t.working).spin(900))
          .child(div().text_size(8).font_bold().text_color(t.working).child(String(workingCount))),
      ))
      .when(workingCount === 1, (el) => el.child(
        this.railCorner(t, "right").child(svg("mods/workspace-chrome/spinner.svg").size(8).flex_none().text_color(t.working).spin(900)),
      ))
      .when(workingCount === 0 && needCount > 0, (el) => el.child(
        div().absolute().bottom(1).right(1).size(7).rounded(4).bg(t.blocked),
      ))
      .when(workingCount === 0 && needCount === 0 && doneCount > 0, (el) => el.child(
        div().absolute().bottom(1).right(1).size(7).rounded(4).bg(t.done),
      ));

    const activeAddr = flat[frontIdx]?.address ?? null;
    const cardRows = [];
    for (let ai = 0; ai < topList.length; ai++) {
      const a = topList[ai];
      const label = ctx.labelOf(a) || a.program?.name || "Agent";
      const when = this.since(a);
      const isLit = a.focused || (recentFocusScroll && a.address === activeAddr);
      const isPreview = activePreview && !isLit && a.address === activeAddr;
      const idle = a.status === "idle" && !isLit && !isPreview;
      const pic = agentProgramIcon(a.program, 14, t.foreground, t.dim);
      const spaceMachine = ctx.machineBySpace.get(a.space) ?? (a.address.includes("/") ? a.address.split("/")[0] : null);
      const draggingAgent = this.pressedAgent !== null;
      const isDraggedAway = draggingAgent
        && this.pressedAgent.address === a.address
        && (this.overAgent?.kind !== "agent" || this.overAgent?.address !== a.address);
      const isDropTarget = draggingAgent
        && this.overAgent?.kind === "agent"
        && this.overAgent.address === a.address
        && this.pressedAgent.address !== a.address;
      cardRows.push(
        h_flex()
          .id(`rail-hc-ag-${a.address}`)
          .relative()
          .h(28)
          .px(6)
          .flex_none()
          .rounded(7)
          .items_center()
          .gap(7)
          .text_size(12.5)
          .when(!draggingAgent, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)))
          .when(draggingAgent, (el) => el.cursor_grabbing())
          .when(isLit, (el) => el.bg(t.selected))
          .when(isPreview, (el) => el.bg(t.raised).child(div().absolute().left(0).top(5).bottom(5).w(2).rounded(1).bg(t.accent)))
          .when(isDraggedAway, (el) => el.opacity(0.5))
          .when(isDropTarget, (el) => el.child(
            div().absolute().left(6).right(4).h(2).rounded(1).bg(t.accent)
              .when(this.overAgent.after, (line) => line.bottom(0))
              .when(!this.overAgent.after, (line) => line.top(0)),
          ))
          .on_mouse_down("left", (_e, cx) => {
            cx.stop_propagation();
            this.pressedAgent = {
              address: a.address,
              pane: a.pane,
              tab: a.tab,
              space: a.space,
              machine: spaceMachine,
              pinned: Boolean(a.pinned),
              visualIdx: ai,
            };
            this.overAgent = { kind: "agent", address: a.address, space: a.space, pinned: Boolean(a.pinned), after: false };
          })
          .on_mouse_move((_e, cx) => {
            if (this.pressedAgent === null || this.pressedAgent.space !== a.space) return;
            const src = this.pressedAgent;
            const next = src.address === a.address
              ? { kind: "agent", address: a.address, space: a.space, pinned: Boolean(a.pinned), after: false }
              : { kind: "agent", address: a.address, space: a.space, pinned: Boolean(a.pinned), after: src.visualIdx < ai };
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
              this.stackFront.set(w.id, { address: a.address, at: Date.now(), preview: false, baseFocused: a.address });
              run("pane.focus", { pane: a.pane });
            } else if (over?.kind === "agent" && over.address === a.address) {
              this.dropAgentOnAgent(src, a, over.after, cx);
            }
            cx.notify();
          })
          .child(div().flex_none().when(idle, (el) => el.opacity(0.82)).child(pic))
          .child(div().flex_1().min_w(0).truncate().text_color(idle ? t.muted : t.foreground).child(label))
          .when(Boolean(when), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(duration(now - when))))
          .child(this.agentStatusBadge(t, a.status, true)),
      );

      for (const s of ctx.subsOf(a.address)) {
        const k = s.t;
        const isRecord = k.kind === "record";
        const st = kidStatus(k, ctx.listed);
        const on = !isRecord && (k.address === ctx.shownAgent || (recentFocusScroll && k.address === activeAddr));
        const isSubPreview = activePreview && !on && k.address === activeAddr;
        const subPic = k.program?.icon ? agentProgramIcon(k.program, 12, isRecord ? t.dim : t.foreground, t.dim) : null;
        const tip = isRecord ? recordTooltip(k, st) : null;
        cardRows.push(
          h_flex()
            .id(`rail-hc-sub-${k.address}`)
            .relative()
            .h(24)
            .pl(14)
            .pr(6)
            .flex_none()
            .rounded(7)
            .items_center()
            .gap(0)
            .text_size(12)
            .cursor_pointer()
            .when(on, (el) => el.bg(t.selected))
            .when(isSubPreview, (el) => el.bg(t.raised).child(div().absolute().left(0).top(4).bottom(4).w(2).rounded(1).bg(t.accent)))
            .when(Boolean(tip), (el) => el.tooltip(tip))
            .hover((el) => el.bg(t.hover))
            .on_click((_e, cx) => {
              const target = isRecord ? k.parent : k.address;
              this.stackFront.set(w.id, { address: target, at: Date.now(), preview: false, baseFocused: target });
              if (ctx.listed.has(target)) run("pane.focus", { terminal: target });
              else run("terminal.peek", { terminal: target });
              cx.notify();
            })
            .children(s.lines.map((l) => div().self_start().mt(-4).w(9).h(16).mr(4).flex_none()
              .when(Boolean(l), (el) => el.border_l(1.5).border_color(t.input))
              .when(l === "└" || l === "├", (el) => el.border_b(1.5).rounded_bl(6))))
            .when(Boolean(subPic), (el) => el.child(div().mr(6).child(subPic)))
            .child(div().flex_1().min_w(0).truncate().text_color(on ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
            .when(isRecord && k.progress != null, (el) => el.child(div().flex_none().mr(4).text_size(10).text_color(t.dim).child(`${k.progress}%`)))
            .child(this.agentStatusBadge(t, st, true)),
        );
      }
    }

    const canScrollCardList = cardRows.length > 10;
    const hoverCardBody = div()
      .id(`rail-stack-bridge-${w.id}`)
      .pl(8)
      .on_hover((over, cx) => {
        const next = over ? w.id : (this.hoveredStackCard === w.id ? null : this.hoveredStackCard);
        if (next !== this.hoveredStackCard) {
          this.hoveredStackCard = next;
          cx.notify();
        }
      })
      .when(!canScrollCardList, (el) => el.on_scroll_wheel(onScroll))
      .child(
        v_flex()
          .w(252)
          .rounded(10)
          .bg(t.popover)
          .border_1()
          .border_color(t.border)
          .shadow_lg()
          .p(6)
          .gap(2)
          .child(
            h_flex()
              .id(`rail-stack-hc-head-${w.id}`)
              .px(6)
              .py(3)
              .gap(6)
              .items_center()
              .when(canScrollCardList, (el) => el.on_scroll_wheel(onScroll))
              .child(this.markForSpace(w, g, ps, colors, { size: 16, radius: 4, fontSize: 9.5 }, t))
              .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(t.foreground).child(w.name))
              .when(workingCount > 0, (el) => el.child(
                h_flex()
                  .flex_none()
                  .h(17)
                  .px(5)
                  .gap(4)
                  .rounded(5)
                  .bg(t.working + "22")
                  .items_center()
                  .child(svg("mods/workspace-chrome/spinner.svg").size(9).flex_none().text_color(t.working).spin(900))
                  .child(div().text_size(10).font_semibold().text_color(t.working).child(`${workingCount} running`)),
              ))
              .when(needCount > 0, (el) => el.child(
                div()
                  .flex_none()
                  .h(17)
                  .px(5)
                  .rounded(5)
                  .bg(t.blocked + "26")
                  .flex()
                  .items_center()
                  .text_size(10)
                  .font_semibold()
                  .text_color(t.blocked)
                  .child(`${needCount} needs you`),
              ))
              .child(div().flex_none().text_size(10.5).text_color(t.dim).child(String(total))),
          )
          .child(div().h(1).mx(4).my(1).bg(t.border))
          .child(
            v_flex()
              .id(`rail-stack-list-${w.id}`)
              .max_h(320)
              .gap(1)
              .overflow_y_scrollbar()
              .children(cardRows),
          ),
      );

    return HoverCard.new(`rail-stack-hc-${w.id}`)
      .anchor("left_center")
      .open_delay(100)
      .close_delay(240)
      .trigger(trigger)
      .content(hoverCardBody);
  }

  renderRail(t, sp, ps, colors, now) {
    const rows = this.ordered(sp, ps);
    const ctx = this.agentContext(sp, ps, now);
    const pinnedAgents = ctx.pinnedAgents;

    // Flatten each space's top-level agents + live subagents so badges, stacking, and focus stay accurate.
    const flatBySpace = new Map();
    for (const r of rows) {
      const topList = ctx.bySpace.get(r.w.id) ?? [];
      const flat = [];
      for (const a of topList) {
        flat.push({
          kind: "agent",
          address: a.address,
          pane: a.pane,
          program: a.program,
          status: a.status,
          focused: Boolean(a.focused),
          label: ctx.labelOf(a),
          agent: a,
        });
        for (const s of ctx.subsOf(a.address)) {
          const k = s.t;
          const isRecord = k.kind === "record";
          flat.push({
            kind: isRecord ? "record" : "sub",
            address: k.address,
            parent: k.parent,
            pane: null,
            program: k.program,
            status: kidStatus(k, ctx.listed),
            focused: !isRecord && k.address === ctx.shownAgent,
            label: k.name || k.template || k.program?.name || k.address,
            agent: k,
          });
        }
      }
      flatBySpace.set(r.w.id, flat);
    }

    const { sleepingFor, remote } = this.machineGroups(rows, ps);

    const machineNames = [null, ...remote];
    const ms = this.reads?.machines ?? machines();
    const loading = (m) => {
      const ml = ms.find((k) => k.name === m)?.layout;
      return ml === "loading" || (!ml && this.machines.some((k) => k.name === m && k.state === "connected"))
        || sp.some((s) => (s.machine ?? null) === m && !this.shown.has(s.id));
    };

    const gh = published("hub.github");
    const order = pinnedAgents.map((a) => a.address);
    const cards = [];
    if (pinnedAgents.length) {
      const pinHead = h_flex()
        .id("rail-pinned-head")
        .h(18)
        .items_center()
        .justify_center()
        .text_color(t.dim)
        .tooltip("Pinned agents")
        .child(svg("mods/workspace-chrome/pin.svg").size(11).flex_none());
      cards.push(this.railCard(t, "pinned", pinHead, pinnedAgents.map((a) => this.railAgent(a, ctx.labelOf(a), t))));
    }

    for (const m of machineNames) {
      const mine = rows.filter((r) => (r.w.machine ?? null) === m);
      const sleeping = sleepingFor(m);
      const repair = this.reconnecting[m];
      const machine = this.machines.find((k) => k.name === m) ?? repair?.machine;
      const connected = !m || machine?.state === "connected";
      const login = machine?.state === "needs_login" ? `hc machine login ${m}` : null;
      const folded = this.folded.has(m);
      const items = [];
      if (!folded) {
        for (const r of mine) {
          const topList = ctx.bySpace.get(r.w.id) ?? [];
          const flat = flatBySpace.get(r.w.id) ?? [];
          items.push(this.railSpace(r, flat, ps, colors, gh, t));
          for (const entry of flat) {
            if (ctx.listed.has(entry.address)) order.push(entry.address);
          }
          if (flat.length === 1 && topList.length === 1) {
            const a = topList[0];
            items.push(this.railAgent(a, ctx.labelOf(a), t));
          } else if (flat.length >= 2) {
            items.push(this.railAgentStack(r, topList, flat, ctx, ps, colors, t, now));
          }
        }
        if (sleeping.length) {
          if (mine.length) items.push(div().id(`rail-pin-sep-${m ?? "local"}`).w(16).h(1).my(2).bg(t.border));
          for (const pin of sleeping) items.push(this.railPinnedSpace(pin, t));
        }
        if (!mine.length && !sleeping.length) {
          const busy = loading(m);
          items.push(
            div()
              .id(`rail-empty-${m ?? "local"}`)
              .h(22)
              .w(28)
              .flex()
              .items_center()
              .justify_center()
              .rounded(6)
              .text_size(13)
              .text_color(t.dim)
              .when(!busy, (el) =>
                el
                  .cursor_pointer()
                  .tooltip(`New space ${m ? `on ${m}` : "on this computer"}`)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click(() => run("space.new", { machine: m ?? "" })),
              )
              .child(busy ? "…" : "+"),
          );
        }
      } else {
        for (const r of mine) {
          for (const entry of flatBySpace.get(r.w.id) ?? []) {
            if (ctx.listed.has(entry.address)) order.push(entry.address);
          }
        }
      }
      const head = this.railMachineHead(m, mine, flatBySpace, folded, connected, machine, login, t);
      cards.push(this.railCard(t, m ?? "local", head, items, connected));
    }

    this.publishAgentOrder(order);

    const { tipWithKey, sidebarKey } = shortcuts();
    const railBtn = (id, iconName, tip, action) => div()
      .id(id)
      .size(26)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .rounded(6)
      .text_color(t.dim)
      .cursor_pointer()
      .tooltip(tip)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click(action)
      .child(svg(`mods/workspace-chrome/${iconName}.svg`).size(14).flex_none());

    return v_flex()
      .id("space-rail")
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .bg(t.chrome)
      .on_window_mouse_move((e, cx) => {
        if (e.pressed_button !== "left") this.clearDragState(cx);
      })
      .on_mouse_up("left", (_e, cx) => this.clearDragState(cx))
      .child(
        v_flex()
          .pt(3)
          .pb(4)
          .gap(2)
          .flex_none()
          .items_center()
          .child(railBtn("rail-search", "search", tipWithKey("Quick switch", "mod.open:picker"), () => run("mod.open", { name: "picker" })))
          .child(railBtn("rail-new-space", "plus", "New space (<prefix> C)", () => run("space.new"))),
      )
      .child(
        v_flex()
          .id("rail-list")
          .flex_1()
          .min_h(0)
          .w_full()
          .pb(8)
          .gap(6)
          .items_center()
          .overflow_y_scrollbar()
          .track_scroll(this.railScroll)
          .children(cards),
      )
      .child(
        h_flex()
          .h(28)
          .flex_none()
          .items_center()
          .justify_center()
          .child(
            div()
              .id("rail-unfold")
              .text_size(13)
              .text_color(t.dim)
              .cursor_pointer()
              .hover((s) => s.text_color(t.foreground))
              .tooltip(tipWithKey("Expand sidebar", null, sidebarKey()))
              .on_click(toggleSidebar)
              .child("»"),
          ),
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
        .child("Spaces")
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
