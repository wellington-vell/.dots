// Compact bottom-right quick-reply alert cards for off-screen agents (blocked / newly done).
// Zero idle chrome: renders nothing (0x0) when no background agent needs attention.
// Several alerts stack into a deck: scroll through it, or expand it into a list.
// Click header to jump to the agent, click option pills to answer, or reply inline without leaving your tab.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Popover, ScrollHandle } from "gpui-base";
import { CARD_W, COLLAPSED_W, ICON_W, MODES, PRIORITIES, deckLayout, modeOf, nextMode, pickFront, priorityOf, resolveMode, sortAlerts } from "./deck.js";
import { announceChatBar, chatBarAnnounced, retireChatBar } from "./lib/chat-bar-api.js";
import { cleanAgentTitle, relatedTerminals } from "./lib/terminals-feed.js";
import { layoutNow } from "./lib/layout-feed.js";
import { wheelStep } from "./lib/wheel-step.js";
import { agents, spaces, panes, focused, shared, setShared, theme, run, hc, settings, nextCommand, checking, placement } from "herdr";
import { parseScreen, parseDoneScreen, nextScreen, paragraphs, codey } from "./screen.js";

const MAX_OPEN = 8;
const LIST_H = 560; // the expanded list scrolls past this
const HOVER_RETRACT_MS = 220;
const MOVE = { response: 260, damping: 0.86 };
const GROW = { duration: 180, easing: "ease-out" };

const closedMap = () => shared("chat-bar.closed") ?? {};

function agentIcon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint
    ? svg(p.icon).size(size).flex_none().text_color(color)
    : image(p.icon).w(size).h(size).flex_none();
}

function isGenericSessionName(val, progName, progKey, addr) {
  if (!val) return true;
  if (val === addr) return true;
  if (/^(?:tb)?\d+$/.test(val)) return true;
  if (progName && val.toLowerCase() === progName.toLowerCase()) return true;
  if (progKey && val.toLowerCase() === progKey.toLowerCase()) return true;
  if (/^[~/]|^[A-Za-z]:\\/.test(val.replace(/^[^\p{L}\p{N}~/]+/u, ""))) return true;
  if (val.includes("@")) return true;
  return false;
}

function resolveSessionName({ agent, pane, tab, term }) {
  const progName = agent?.program?.name ?? pane?.program?.name ?? term?.program?.name ?? "";
  const progKey = agent?.program?.key ?? pane?.program?.key ?? term?.program?.key ?? "";
  const addr = agent?.address ?? pane?.terminal ?? term?.address ?? "";

  const rawPane = cleanAgentTitle(agent?.pane_name ?? pane?.name);
  if (rawPane && !isGenericSessionName(rawPane, progName, progKey, addr)) return rawPane;

  const rawTerm = cleanAgentTitle(term?.name);
  if (rawTerm && !isGenericSessionName(rawTerm, progName, progKey, addr)) return rawTerm;

  const rawTab = cleanAgentTitle(tab?.named ? tab.name : (agent?.tab_name ?? tab?.name));
  if (rawTab && (tab?.named || !isGenericSessionName(rawTab, progName, progKey, addr))) {
    if (!/^(?:tb)?\d+$/.test(rawTab) && (!progName || rawTab.toLowerCase() !== progName.toLowerCase())) {
      return rawTab;
    }
  }

  const liveTitle = cleanAgentTitle(agent?.title ?? pane?.title);
  if (liveTitle && !isGenericSessionName(liveTitle, progName, progKey, addr)) return liveTitle;

  return progName || addr || "Sessão";
}

function buildContext(allSpaces, allPanes, allTerms, allAgents) {
  const spaceById = new Map(allSpaces.map((s) => [s.id, s]));
  const tabById = new Map();
  const tabNumById = new Map();
  for (const s of allSpaces) {
    (s.tabs ?? []).forEach((tb, i) => {
      tabById.set(tb.id, tb);
      tabNumById.set(tb.id, i + 1);
    });
  }
  const paneByTerm = new Map();
  for (const p of allPanes) {
    if (p.terminal && !paneByTerm.has(p.terminal)) paneByTerm.set(p.terminal, p);
  }
  const termByAddr = new Map(allTerms.map((k) => [k.address, k]));
  const agentByAddr = new Map(allAgents.map((a) => [a.address, a]));
  const activeSpaceId = allSpaces.find((s) => s.active)?.id ?? null;
  return { spaceById, tabById, tabNumById, paneByTerm, termByAddr, agentByAddr, activeSpaceId };
}

function sessionInfo(a, ctx) {
  const pane = ctx.paneByTerm.get(a.address) ?? null;
  const tabId = a.tab ?? pane?.tab ?? null;
  const tab = tabId ? (ctx.tabById.get(tabId) ?? null) : null;
  const term = ctx.termByAddr.get(a.address) ?? null;
  const name = resolveSessionName({ agent: a, pane, tab, term });
  const progName = a.program?.name ?? pane?.program?.name ?? "";
  const space = a.space_name || (a.space ? ctx.spaceById.get(a.space)?.name : "") || "";
  const tabNum = (tabId && ctx.tabNumById.get(tabId))
    ?? (typeof a.tab_num === "number" ? a.tab_num : null);

  // Walk immediate parent terminal to show coordinator breadcrumb when this session is a child/subagent.
  let parentName = null;
  const parentAddr = term?.parent ?? null;
  if (parentAddr) {
    const pTerm = ctx.termByAddr.get(parentAddr) ?? null;
    const pPane = ctx.paneByTerm.get(parentAddr) ?? null;
    const pTab = pPane?.tab ? (ctx.tabById.get(pPane.tab) ?? null) : null;
    const pAgent = ctx.agentByAddr.get(parentAddr) ?? null;
    if (pTerm || pPane || pAgent) {
      const cand = resolveSessionName({ agent: pAgent, pane: pPane, tab: pTab, term: pTerm });
      if (cand && cand !== name && (!progName || cand.toLowerCase() !== progName.toLowerCase())) {
        parentName = cand;
      }
    }
  }

  const isGenericFallback = Boolean(progName && name.toLowerCase() === progName.toLowerCase());
  const parts = [];
  if (space) parts.push(parentName ? `${space} › ${parentName}` : space);
  else if (parentName) parts.push(parentName);
  if (isGenericFallback && a.address && a.address !== "__preview__") parts.push(a.address);
  else if (!parentName && progName && !isGenericFallback) parts.push(progName);

  const otherSpace = Boolean(a.space && ctx.activeSpaceId && a.space !== ctx.activeSpaceId);
  return {
    name,
    space,
    parentName,
    tabNum,
    subtitle: parts.join(" · "),
    otherSpace,
  };
}

function statusStyle(t, status, screen) {
  if (status === "blocked") return { color: t.blocked, label: "NEEDS YOU" };
  if (status === "error") return { color: t.blocked, label: "ERROR" };
  if (status === "done" && screen?.asksQuestion) return { color: t.blocked, label: "QUESTION" };
  return { color: t.done, label: "DONE" };
}

const PREVIEW_SAMPLES = {
  "preview-error": {
    address: "__preview__",
    status: "error",
    space_name: "my-game",
    pane_name: "camera-fix",
    tab_num: 2,
    program: { name: "Codex", icon: "icons/codex.svg", tint: false },
    summary: "cargo test failed in crates/core_game/src/camera.rs:142 (2 tests failed).",
    options: [
      { key: "1", label: "Inspect", recommended: true },
      { key: "2", label: "Retry" },
    ],
  },
  "preview-blocked": {
    address: "__preview__",
    status: "blocked",
    space_name: "sepro",
    pane_name: "harness",
    tab_num: 4,
    program: { name: "Claude Code", icon: "icons/claude.svg", tint: false },
    summary: "Do you want to apply the OAuth token refresh edit to apps/web/src/auth/login.ts?",
    options: [
      { key: "1", label: "Allow once", recommended: true },
      { key: "2", label: "Allow session" },
      { key: "3", label: "Deny" },
    ],
  },
  "preview-done": {
    address: "__preview__",
    status: "done",
    space_name: ".dots",
    pane_name: "herdr-mods",
    tab_num: 1,
    program: { name: "Antigravity", icon: "icons/antigravity.svg", tint: false },
    summary: "Ajustei o contraste WCAG AA dos 4 spaces e pré-suavizei o ícone da sepro em 36×36.",
    options: [],
  },
  "preview-multi": {
    address: "__preview__",
    status: "blocked",
    space_name: ".dots",
    pane_name: "herdr-mods",
    tab_num: 2,
    program: { name: "Antigravity", icon: "icons/antigravity.svg", tint: false },
    summary: "O que exatamente te incomodou nesse caso da imagem?",
    multi: true,
    options: [
      { key: "1", label: "Pedir permissão excessiva / travar esperando sim", checked: false, recommended: true },
      { key: "2", label: "Pergunta em texto corrido no fim da resposta", checked: false },
      { key: "3", label: "Mensagens caindo no painel do plan plugin", checked: false },
      { key: "4", label: "Como o Herdr / chat-bar trata esse tipo de pergunta", checked: false },
      { key: "5", label: "Write-in...", free: true },
    ],
  },
};

export default class ChatBar extends View {
  init(_props, cx) {
    if (!chatBarAnnounced()) {
      announceChatBar();
    }
    this.booted = false;
    this.seenDone = new Set(); // addresses whose current "done" cycle was already seen/dismissed
    this.since = {};           // address -> { status, at }
    this.screens = {};         // address -> parsed screen ({ loading, summary, lines, options, card, sent, error })
    this.preview = null;
    this.focusedSlot = -1;
    this.hoveredOpt = null;    // "${address}:${key}" of hovered option pill
    this.selectedOpt = {};     // address -> highlighted option index when card has options
    this.queues = {};          // address -> serialized hc key/send promise chain
    this.toggleSeq = {};       // address -> optimistic checkbox toggle counter
    this.activeList = [];
    this.front = null;         // address of the card in front of the deck
    this.expanded = false;
    this.priorityOpen = false;
    this.hovered = false;
    this.hoverKeep = false;
    this.hoverSeq = 0;
    this.suppressHover = false;
    this.lastPanelOpen = null;
    this.panelOverride = null;
    this.heights = {};         // address -> its card's height, once drawn
    this.wheel = {};
    this.scroll = ScrollHandle.new(); // the expanded list's position
    this.reads = 0;
    this.owner = Array(MAX_OPEN).fill(null);
    this.inputs = this.owner.map((_, i) => {
      const s = InputState.new({ placeholder: "Responder sem sair da aba…" });
      s.on("submit", (_e, cx) => this.reply(i, cx));
      s.on("focus", (_e, cx) => { this.focusedSlot = i; cx.notify(); });
      s.on("blur", (_e, cx) => { if (this.focusedSlot === i) { this.focusedSlot = -1; cx.notify(); } });
      s.on("change", (_e, cx) => cx.notify());
      return s;
    });
    this.dry = checking();
    if (this.dry) return;
    cx.timer.every(5000, (cx) => {
      for (const x of this.live ?? []) this.reread(x, cx);
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const c = String(await nextCommand());
        if (c === "focus") {
          this.focusCard(cx);
        } else if (c === "mode") {
          this.cycleMode(cx);
        } else if (c === "mode-open" || c === "mode-collapsed" || c === "mode-icon") {
          this.setMode(c.slice(5), cx);
        } else if (c === "dismiss") {
          const target = (this.focusedSlot >= 0 && this.activeList.find((a) => a.address === this.owner[this.focusedSlot]))
            || this.activeList.find((a) => a.address === this.front);
          if (target) {
            const wasFocused = this.focusedSlot >= 0;
            this.dismiss(target);
            if (wasFocused) this.returnFocus();
            cx.notify();
          }
        } else if (c === "preview-clear") {
          this.preview = null;
          delete this.screens.__preview__;
          cx.notify();
        } else if (c in PREVIEW_SAMPLES) {
          const s = PREVIEW_SAMPLES[c];
          this.preview = s;
          this.front = "__preview__";
          this.screens.__preview__ = {
            status: s.status,
            summary: s.summary,
            lines: [s.summary],
            options: s.options.map((o) => ({ ...o })),
            ...(s.multi && { multi: true }),
          };
          cx.notify();
        }
      }
    });
  }

  returnFocus() {
    this.focusedSlot = -1;
    run("tab-bar.terminal-focus", {});
  }

  optionsFor(a) {
    if (!a || (a.status !== "blocked" && a.status !== "error")) return [];
    const screen = this.screens[a.address];
    const multi = Boolean(screen?.multi);
    return (screen?.options ?? []).filter((o) => !o.free && !(multi && o.submit));
  }

  freeOptionFor(a) {
    if (!a || (a.status !== "blocked" && a.status !== "error")) return null;
    return (this.screens[a.address]?.options ?? []).find((o) => o.free) ?? null;
  }

  submitOptionFor(a) {
    if (!a || (a.status !== "blocked" && a.status !== "error")) return null;
    const screen = this.screens[a.address];
    if (!screen?.multi) return null;
    return (screen.options ?? []).find((o) => o.submit) ?? null;
  }

  enqueue(addr, fn) {
    const prev = this.queues[addr] ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.queues[addr] = next;
    return next;
  }

  wait(cx, ms) {
    return new Promise((r) => cx.timer.after(ms, () => r()));
  }

  defaultOptIdx(options) {
    const rec = options.findIndex((o) => o.recommended);
    return rec >= 0 ? rec : 0;
  }

  focusCard(cx) {
    if (!this.activeList.length) return;
    let idx = 0;
    if (this.focusedSlot >= 0) {
      const curAddr = this.owner[this.focusedSlot];
      const curIdx = this.activeList.findIndex((a) => a.address === curAddr);
      if (curIdx >= 0 && this.activeList.length > 1) idx = (curIdx + 1) % this.activeList.length;
      else if (curIdx >= 0) idx = curIdx;
    }
    else idx = Math.max(0, this.activeList.findIndex((a) => a.address === this.front));
    this.answer(this.activeList[idx], cx);
  }

  // Puts the keyboard in a card's reply field, which also brings the card to the front.
  answer(target, cx) {
    const slot = this.owner.indexOf(target.address);
    if (slot < 0) return;
    const opts = this.optionsFor(target);
    if (opts.length && this.selectedOpt[target.address] == null) {
      this.selectedOpt[target.address] = this.defaultOptIdx(opts);
    }
    this.focusedSlot = slot;
    if (this.expanded) this.scroll.scroll_to_item(this.activeList.indexOf(target));
    try { this.inputs[slot].focus(); } catch {}
    cx.timer.after(20, () => { try { this.inputs[slot]?.focus(); } catch {} });
    cx.notify();
  }

  show(a, cx) {
    this.front = a.address;
    if (this.focusedSlot >= 0) this.answer(a, cx);
    cx.notify();
  }

  setPriority(id, cx) {
    const next = priorityOf(id);
    const prev = priorityOf(shared("chat-bar.priority"));
    this.priorityOpen = false;
    if (next !== prev) {
      this.front = null;
      if (this.focusedSlot >= 0) this.focusedSlot = -1;
      if (this.expanded) this.scroll.scroll_to_item(0);
      setShared("chat-bar.priority", next);
    }
    cx.notify();
  }

  setHovered(over, cx) {
    if (over === this.hovered) return;
    this.hovered = over;
    const seq = ++this.hoverSeq;
    if (over) {
      this.hoverKeep = true;
      cx.notify();
    } else {
      this.suppressHover = false;
      if (this.dry) {
        this.hoverKeep = false;
        cx.notify();
        return;
      }
      cx.timer.after(HOVER_RETRACT_MS, (cx) => {
        if (this.hoverSeq !== seq || this.hovered) return;
        this.hoverKeep = false;
        cx.notify();
      });
      cx.notify();
    }
  }

  setMode(id, cx) {
    const next = modeOf(id);
    const panelOpen = Boolean(layoutNow().panelOpen);
    this.panelOverride = panelOpen ? next : null;
    this.suppressHover = next !== "open";
    this.hoverKeep = false;
    this.hoverSeq++;
    if (next !== "open") {
      this.expanded = false;
      this.priorityOpen = false;
      if (this.focusedSlot >= 0) this.focusedSlot = -1;
    }
    if (modeOf(shared("chat-bar.mode")) !== next) setShared("chat-bar.mode", next);
    cx.notify();
  }

  cycleMode(cx) {
    const panelOpen = Boolean(layoutNow().panelOpen);
    const cur = resolveMode({ mode: shared("chat-bar.mode"), panelOpen, panelOverride: this.panelOverride });
    this.setMode(nextMode(cur), cx);
  }

  close() {
    retireChatBar();
    for (const s of this.inputs ?? []) {
      try { s?.release(); } catch {}
    }
  }

  parseFor(status, text) {
    return status === "done" ? parseDoneScreen(text) : parseScreen(text);
  }

  read(address, status, cx, retry = false) {
    if (this.dry) return;
    const id = ++this.reads;
    this.screens[address] = { loading: id, status, summary: "", lines: [], options: [] };
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      if (this.screens[address]?.loading !== id) return;
      let next;
      try {
        const r = await hc(["read", address, "--json"]);
        next = r.code === 0
          ? { ...this.parseFor(status, JSON.parse(r.stdout).text ?? ""), status }
          : { status, summary: "", lines: [], options: [], error: (r.stderr || r.stdout).trim() };
      } catch (e) {
        next = { status, summary: "", lines: [], options: [], error: String(e) };
      }
      if (this.screens[address]?.loading !== id) return;
      if (!retry && !next.error && !next.summary && !next.lines.length && !next.options.length) {
        return cx.timer.after(900, (cx) => {
          if (this.screens[address]?.loading === id) this.read(address, status, cx, true);
        });
      }
      this.screens[address] = next;
      cx.notify();
    });
  }

  reread(address, cx) {
    const cached = this.screens[address];
    if (!cached || cached.loading || cached.rereading) return;
    const status = cached.status ?? "blocked";
    const seq = this.toggleSeq[address] ?? 0;
    cached.rereading = true;
    cx.spawn(async (cx) => {
      let read;
      try {
        const r = await hc(["read", address, "--json"]);
        read = r.code === 0
          ? { ...this.parseFor(status, JSON.parse(r.stdout).text ?? ""), status }
          : { status, summary: "", lines: [], options: [], error: true };
      } catch {
        read = { status, summary: "", lines: [], options: [], error: true };
      }
      if (this.screens[address] !== cached) return;
      cached.rereading = false;
      if ((this.toggleSeq[address] ?? 0) !== seq) return;
      const next = nextScreen(cached, read);
      if (next !== cached) {
        this.screens[address] = next;
        cx.notify();
      }
    });
  }

  toggleOption(a, opt, cx) {
    const addr = a.address;
    const screen = this.screens[addr];
    if (!screen) return;
    const seq = (this.toggleSeq[addr] ?? 0) + 1;
    this.toggleSeq[addr] = seq;
    opt.checked = !opt.checked;
    screen.sent = null;
    cx.notify();
    if (addr === "__preview__") return;
    cx.spawn(async (cx) => {
      const r = await this.enqueue(addr, async () => {
        try { return await hc(["keys", addr, opt.key]); }
        catch (e) { return { code: 1, stderr: String(e), stdout: "" }; }
      });
      if (r.code !== 0) {
        if (this.screens[addr] === screen && (this.toggleSeq[addr] ?? 0) === seq) {
          opt.checked = !opt.checked;
          cx.notify();
        }
        return;
      }
      cx.timer.after(550, (cx) => {
        if ((this.toggleSeq[addr] ?? 0) === seq) this.reread(addr, cx);
      });
    });
  }

  submitMulti(a, cx) {
    const addr = a.address;
    const slot = this.owner.indexOf(addr);
    const text = slot >= 0 ? this.inputs[slot].value().trim() : "";
    const checked = this.optionsFor(a).filter((o) => o.checked);
    const submitOpt = this.submitOptionFor(a);
    if (text) {
      this.inputs[slot].set_value("");
      const freeOpt = this.freeOptionFor(a);
      const writeInOpen = Boolean(this.screens[addr]?.writeInOpen);
      const what = checked.length > 0 ? `${checked.length} opç. + "${text}"` : `"${text}"`;
      if (freeOpt && !writeInOpen) {
        this.sendWriteIn(a, freeOpt, text, cx, { what, submitOpt });
      } else {
        this.send(a, ["send", "--force", "--", addr, text], what, cx);
      }
      if (this.focusedSlot === slot) this.returnFocus();
      return;
    }
    const what = checked.length === 1
      ? `"${checked[0].label}"`
      : checked.length > 1
        ? `${checked.length} opções`
        : "confirmado";
    const key = submitOpt ? submitOpt.key : "enter";
    this.send(a, ["keys", addr, key], what, cx);
    if (slot >= 0 && this.focusedSlot === slot) this.returnFocus();
  }

  // Shows the answer as sent. True for the preview card, which has no agent to send it to.
  markSent(a, what, cx) {
    const screen = this.screens[a.address] ??= { status: a.status, summary: "", lines: [], options: [] };
    screen.sent = what;
    cx.notify();
    if (a.address !== "__preview__") return false;
    cx.timer.after(1200, (cx) => {
      if (this.preview) this.dismiss(this.preview);
      cx.notify();
    });
    return true;
  }

  sendWriteIn(a, freeOpt, text, cx, opts = {}) {
    const addr = a.address;
    const { what = `"${text}"`, submitOpt = null } = opts;
    if (this.markSent(a, what, cx)) return;
    cx.spawn(async (cx) => {
      const r = await this.enqueue(addr, async () => {
        try {
          const open = await hc(["keys", addr, freeOpt.key]);
          if (open.code !== 0) return open;
          await this.wait(cx, 200);
          const sent = await hc(["send", "--force", "--", addr, text]);
          if (sent.code !== 0 || !submitOpt) return sent;
          await this.wait(cx, 200);
          return await hc(["keys", addr, submitOpt.key]);
        } catch (e) {
          return { code: 1, stderr: String(e), stdout: "" };
        }
      });
      if (r.code !== 0) {
        if (this.screens[addr]) this.screens[addr].sent = null;
      } else {
        cx.timer.after(700, (cx) => this.reread(addr, cx));
      }
      cx.notify();
    });
  }

  send(a, args, what, cx) {
    const addr = a.address;
    if (this.markSent(a, what, cx)) return;
    cx.spawn(async (cx) => {
      const r = await this.enqueue(addr, async () => {
        try { return await hc(args); }
        catch (e) { return { code: 1, stderr: String(e), stdout: "" }; }
      });
      if (r.code !== 0) {
        if (this.screens[addr]) this.screens[addr].sent = null;
      } else if (a.status === "done") {
        cx.timer.after(1200, (cx) => {
          this.seenDone.add(addr);
          cx.notify();
        });
      } else {
        cx.timer.after(700, (cx) => this.reread(addr, cx));
      }
      cx.notify();
    });
  }

  reply(slot, cx) {
    const address = this.owner[slot];
    const text = this.inputs[slot].value().trim();
    const a = address === "__preview__" ? this.preview : agents().find((x) => x.address === address);
    if (!a) return;
    if (!text) {
      const screen = this.screens[address];
      if (screen?.multi) {
        this.submitMulti(a, cx);
        return;
      }
      const opts = this.optionsFor(a);
      if (!opts.length) return;
      const idx = Math.max(0, Math.min(opts.length - 1, this.selectedOpt[address] ?? this.defaultOptIdx(opts)));
      const opt = opts[idx];
      this.send(a, ["keys", address, opt.key], `"${opt.label}"`, cx);
      this.returnFocus();
      return;
    }
    this.inputs[slot].set_value("");
    const freeOpt = this.freeOptionFor(a);
    const writeInOpen = Boolean(this.screens[address]?.writeInOpen);
    const submitOpt = this.submitOptionFor(a);
    const checked = this.screens[address]?.multi ? this.optionsFor(a).filter((o) => o.checked) : [];
    const what = checked.length > 0 ? `${checked.length} opç. + "${text}"` : `"${text}"`;
    if (a.status === "blocked" && freeOpt && !writeInOpen) {
      this.sendWriteIn(a, freeOpt, text, cx, { what, submitOpt });
    } else {
      this.send(a, ["send", ...(a.status === "blocked" ? ["--force"] : []), "--", address, text], what, cx);
    }
    this.returnFocus();
  }

  dismiss(a) {
    delete this.selectedOpt[a.address];
    if (a.address === "__preview__") {
      this.preview = null;
      delete this.screens.__preview__;
      return;
    }
    if (a.status === "done") this.seenDone.add(a.address);
    setShared("chat-bar.closed", { ...closedMap(), [a.address]: a.status });
  }

  render(cx) {
    const t = theme();
    const now = Date.now();
    const all = agents();

    if (!chatBarAnnounced() && !this.announcing) {
      this.announcing = true;
      cx.timer.after(0, () => {
        this.announcing = false;
        announceChatBar();
      });
    }

    const allSpaces = spaces();
    const allPanes = panes();

    // Agents currently visible on screen never show floating alerts.
    const activeSpace = allSpaces.find((s) => s.active);
    const activeSpaceId = activeSpace?.id ?? null;
    const shownTab = activeSpace?.tabs?.find((tb) => tb.active)?.id;
    const onScreen = new Set(allPanes.filter((p) => p.tab === shownTab && p.terminal).map((p) => p.terminal));
    const focusedT = focused()?.terminal;
    const isVisible = (addr) => onScreen.has(addr) || addr === focusedT;

    // On initial mount, mark already-done agents as seen so reloads don't spam historical completions.
    if (!this.booted) {
      this.booted = true;
      for (const a of all) {
        if (a.status === "done") this.seenDone.add(a.address);
      }
    }

    // Track status transitions and clear stale cached screens / seenDone flags.
    for (const a of all) {
      const prev = this.since[a.address];
      if (a.status !== "done") this.seenDone.delete(a.address);
      if (a.status === "done" && isVisible(a.address)) this.seenDone.add(a.address);
      if (prev?.status === a.status) continue;
      this.since[a.address] = { status: a.status, at: now };
      delete this.screens[a.address];
    }

    // Clear dismiss entries once an agent's status moves on.
    const closed = closedMap();
    const stale = Object.keys(closed).filter((k) => all.find((a) => a.address === k)?.status !== closed[k]);
    if (stale.length) {
      const next = { ...closed };
      for (const k of stale) delete next[k];
      setShared("chat-bar.closed", next);
    }

    const at = (a) => this.since[a.address]?.at ?? now;
    const priority = priorityOf(shared("chat-bar.priority"));
    const isUrgent = (a) => a.status === "blocked" || a.status === "error" || (a.status === "done" && Boolean(this.screens[a.address]?.asksQuestion));
    const filtered = all.filter((a) => {
      if (isVisible(a.address)) return false;
      if (closed[a.address] === a.status) return false;
      if (a.status === "blocked" || a.status === "error") return true;
      if (a.status === "done" && !this.seenDone.has(a.address)) return true;
      return false;
    });
    const active = sortAlerts(filtered, { priority, at, isUrgent, activeSpaceId }).slice(0, MAX_OPEN);
    if (this.preview) active.unshift(this.preview);
    if (active.length > MAX_OPEN) active.length = MAX_OPEN;

    const order = active.map((a) => a.address), activeSet = new Set(order);
    const before = this.activeList;
    this.activeList = active;

    // Keep each InputState bound to its agent so typing doesn't jump between cards.
    this.owner.forEach((addr, i) => {
      if (addr && !activeSet.has(addr)) {
        this.owner[i] = null;
        if (this.focusedSlot === i) this.focusedSlot = -1;
        delete this.selectedOpt[addr];
        delete this.heights[addr];
        this.inputs[i].set_value("");
      }
    });
    for (const a of active) {
      if (!this.owner.includes(a.address)) {
        const free = this.owner.indexOf(null);
        if (free >= 0) this.owner[free] = a.address;
      }
    }

    this.live = active.filter((a) => a.status === "blocked" && a.address !== "__preview__").map((a) => a.address);
    for (const a of active) {
      if (a.address !== "__preview__" && !this.screens[a.address]) this.read(a.address, a.status, cx);
    }

    if (active.length < 2) {
      this.expanded = false;
      this.priorityOpen = false;
    }
    const panelOpen = Boolean(layoutNow().panelOpen);
    if (this.lastPanelOpen !== null && this.lastPanelOpen !== panelOpen) {
      this.panelOverride = null;
      this.suppressHover = false;
    }
    this.lastPanelOpen = panelOpen;

    if (!active.length) return div();

    const spot = placement();
    const savedMode = modeOf(shared("chat-bar.mode"));
    const resting = resolveMode({ mode: savedMode, panelOpen, panelOverride: this.panelOverride });
    const autoCollapsed = panelOpen && !this.panelOverride && savedMode === "open" && resting === "collapsed";
    const pointerOver = Boolean(spot?.hovered || this.hovered);
    if (!pointerOver && this.suppressHover) this.suppressHover = false;

    const frontSlot = this.front != null ? this.owner.indexOf(this.front) : -1;
    const hasDraft = frontSlot >= 0 && Boolean(this.inputs[frontSlot]?.value().trim());
    const pinnedOpen = Boolean(this.focusedSlot >= 0 || hasDraft || this.priorityOpen || this.expanded || this.preview);
    const hoverRevealed = !this.suppressHover && (pointerOver || this.hoverKeep);
    const shownMode = resting === "open" || pinnedOpen || hoverRevealed ? "open" : resting;

    this.front = pickFront({
      order,
      before: before.map((a) => a.address),
      front: this.front,
      answering: this.owner[this.focusedSlot] ?? (hasDraft ? this.front : null),
      arrived: active.some((a) => !before.some((b) => b.address === a.address && b.status === a.status)),
      held: pointerOver || this.priorityOpen,
    });
    // The deck grows away from the edge it sits on.
    const below = spot?.edge === "top" || Boolean(spot?.vertical && spot.align === "start");

    if (shownMode === "icon") {
      return v_flex()
        .id("chat-bar")
        .on_hover((over, cx) => this.setHovered(over, cx))
        .child(this.iconBadge(t, active, isUrgent));
    }

    const ctx = buildContext(allSpaces, allPanes, relatedTerminals(), all);
    const modeMeta = { resting, shownMode, autoCollapsed };
    const collapsed = shownMode === "collapsed";
    const clipW = collapsed ? COLLAPSED_W : CARD_W;

    // The controls sit on that edge: they stay put while cards of other heights come to the front.
    const bar = active.length > 1 ? this.deckBar(t, active, priority, below) : null;
    const content = v_flex()
      .id("chat-bar-clip")
      .w(clipW)
      .flex_none()
      .overflow_hidden()
      .spring("width", MOVE)
      .gap(6)
      .when(Boolean(bar) && below, (el) => el.child(bar))
      .child(this.deck(t, active, ctx, below, modeMeta))
      .when(Boolean(bar) && !below, (el) => el.child(bar));

    return v_flex()
      .id("chat-bar")
      .pl(4)
      .pr(collapsed ? 0 : 4)
      .pb(4)
      .on_hover((over, cx) => this.setHovered(over, cx))
      .when(Boolean(bar) && !this.expanded && !this.priorityOpen, (el) => el.on_scroll_wheel((e, cx) => {
        cx.stop_propagation();
        const step = wheelStep(this.wheel, e, 40), at = active.findIndex((a) => a.address === this.front);
        if (step) this.show(active[(at + step + active.length) % active.length], cx);
      }))
      .child(content);
  }

  iconBadge(t, active, isUrgent) {
    const urgentCount = active.filter(isUrgent).length;
    const tone = urgentCount > 0 ? t.blocked : t.done;
    const count = active.length;
    const tip = `${count} ${count === 1 ? "alerta" : "alertas"} · passe o mouse para abrir · clique para fixar aberto`;
    return v_flex()
      .id("chat-bar-icon")
      .w(ICON_W)
      .py(5)
      .px(4)
      .gap(2)
      .flex_none()
      .items_center()
      .justify_center()
      .rounded(7)
      .bg(t.popover ?? t.raised)
      .border_1()
      .border_color(tone)
      .cursor_pointer()
      .hover((el) => el.bg(t.hover))
      .tooltip(tip)
      .on_click((_e, cx) => this.setMode("open", cx))
      .child(
        div()
          .relative()
          .size(14)
          .flex()
          .items_center()
          .justify_center()
          .child(svg("mods/chat-bar/bell.svg").size(13).text_color(t.foreground))
          .when(urgentCount > 0, (el) => el.child(
            div().absolute().top(0).right(0).size(5).rounded(2.5).bg(t.blocked),
          )),
      )
      .child(
        div()
          .text_size(9.5)
          .line_height(1)
          .font_semibold()
          .text_color(tone)
          .child(String(count)),
      );
  }

  deck(t, active, ctx, below, modeMeta) {
    const { expanded, front, heights } = this;
    const { spots, height } = deckLayout({ order: active.map((a) => a.address), front, heights, expanded, below });
    const scrolls = expanded && height > LIST_H;
    const cards = [...active].sort((a, b) => spots[b.address].depth - spots[a.address].depth); // the front one is drawn last
    return div().id("chat-bar-deck").w(CARD_W).h(scrolls ? LIST_H : height).flex_none().transition("height", GROW)
      .relative()
      .when(scrolls, (el) => el.overflow_y_scrollbar().track_scroll(this.scroll))
      .when(!scrolls, (el) => el.overflow_hidden())
      .children(cards.map((a) => {
        const addr = a.address, s = spots[addr], shown = expanded || addr === front;
        const { color } = statusStyle(t, a.status, this.screens[addr]);
        const focused = this.focusedSlot >= 0 && this.owner[this.focusedSlot] === addr;
        return div().id(`chat-bar-card-${addr}`).absolute().left(s.left).top(s.top).w(s.width).h(s.height).opacity(s.opacity)
          .spring("left", MOVE).spring("top", MOVE).spring("width", MOVE).transition("height", GROW).transition("opacity", GROW)
          .overflow_hidden().rounded(10).bg(shown ? t.popover ?? t.raised : t.raised).border_1()
          .border_color(focused ? t.accent : shown ? color : color + "80")
          .when(shown, (el) => el.child(this.card(t, a, ctx, modeMeta)))
          .when(!shown && s.opacity > 0, (el) => el.cursor_pointer().on_click((_e, cx) => this.show(a, cx)));
      }))
      .child(div().w(CARD_W).h(height).flex_none()); // what there is to scroll: the cards themselves float
  }

  priorityDropdown(t, priority, below) {
    const mode = PRIORITIES.find((p) => p.id === priority) ?? PRIORITIES[0];
    const open = this.priorityOpen;
    const trigger = h_flex()
      .id("chat-bar-priority")
      .h(20)
      .px(6)
      .gap(4)
      .items_center()
      .rounded(5)
      .border_1()
      .border_color(open ? t.input : t.border)
      .bg(open ? t.selected : t.raised)
      .text_color(open ? t.foreground : t.muted)
      .cursor_pointer()
      .hover((el) => el.bg(t.hover).text_color(t.foreground))
      .tooltip(`Prioridade: ${mode.label}`)
      .child(mode.short)
      .child(svg("mods/workspace-chrome/chevron-down.svg").size(10).flex_none().text_color(t.dim));

    const menu = open
      ? v_flex()
        .id("chat-bar-priority-menu")
        .w(212)
        .p(4)
        .gap(1)
        .rounded(8)
        .bg(t.popover ?? t.raised)
        .border_1()
        .border_color(t.border)
        .shadow_lg()
        .text_size(11.5)
        .child(
          div()
            .px(8)
            .pt(3)
            .pb(4)
            .text_size(10)
            .font_semibold()
            .text_color(t.dim)
            .child("PRIORIDADE DOS ALERTAS"),
        )
        .children(PRIORITIES.map((opt) => {
          const selected = opt.id === priority;
          return h_flex()
            .id(`chat-bar-priority-${opt.id}`)
            .w_full()
            .px(8)
            .py(5)
            .gap(8)
            .rounded(6)
            .items_center()
            .cursor_pointer()
            .when(selected, (el) => el.bg(t.selected))
            .text_color(selected ? t.foreground : t.muted)
            .hover((el) => el.bg(t.hover).text_color(t.foreground))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.setPriority(opt.id, cx);
            })
            .child(
              v_flex()
                .flex_1()
                .min_w(0)
                .gap(1)
                .child(div().font_medium().text_color(t.foreground).child(opt.label))
                .child(div().text_size(10.5).text_color(t.dim).child(opt.hint)),
            )
            .child(
              div()
                .w(12)
                .flex_none()
                .flex()
                .items_center()
                .justify_center()
                .when(selected, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(12).text_color(t.accent))),
            );
        }))
      : div();

    return Popover.new("chat-bar-priority-pop")
      .anchor(below ? "top_right" : "bottom_right")
      .open(open)
      .on_open_change((next, cx) => {
        if (next !== this.priorityOpen) {
          this.priorityOpen = next;
          cx.notify();
        }
      })
      .trigger(trigger)
      .content(menu);
  }

  deckBar(t, active, priority, below) {
    const at = active.findIndex((a) => a.address === this.front);
    return h_flex().id("chat-bar-bar").w(CARD_W).h(22).flex_none().px(6).gap(6).items_center().text_size(11).text_color(t.muted)
      .when(!this.expanded, (el) => el.child(h_flex().gap(1).items_center().children(active.map((a, i) =>
        h_flex().id(`chat-bar-dot-${a.address}`).h(18).px(2).items_center().cursor_pointer()
          .on_click((_e, cx) => this.show(a, cx))
          .child(div().id(`chat-bar-pip-${a.address}`).w(i === at ? 16 : 6).h(6).rounded(3).transition("width", GROW)
            .bg(statusStyle(t, a.status, this.screens[a.address]).color).opacity(i === at ? 1 : 0.5))))))
      .child(div().flex_1().min_w(0).truncate().child(this.expanded ? `${active.length} alertas` : `${at + 1} de ${active.length}`))
      .child(this.priorityDropdown(t, priority, below))
      .child(h_flex().id("chat-bar-expand").h(20).px(6).gap(4).items_center().rounded(5).cursor_pointer()
        .hover((el) => el.bg(t.hover).text_color(t.foreground))
        .tooltip(this.expanded ? "Empilhar os alertas" : "Mostrar todos os alertas")
        .on_click((_e, cx) => { this.expanded = !this.expanded; cx.notify(); })
        .child(svg(`mods/workspace-chrome/${this.expanded ? "layers" : "chevron-down"}.svg`).size(12).flex_none().text_color(t.muted))
        .child(this.expanded ? "Recolher" : "Expandir"));
  }

  card(t, a, ctx, modeMeta = { resting: "open", shownMode: "open", autoCollapsed: false }) {
    const addr = a.address;
    const screen = this.screens[addr];
    const { color: sc, label: statusText } = statusStyle(t, a.status, screen);
    const info = sessionInfo(a, ctx);
    const name = info.name;
    const goTip = `Ir para ${name}${info.space ? ` (${info.space})` : ""}${info.tabNum ? ` · aba #${info.tabNum}` : ""}`;
    const slot = this.owner.indexOf(addr);
    const blocked = a.status === "blocked";
    const isMulti = Boolean(screen?.multi);
    const mono = settings().font_family ?? "JetBrains Mono";
    const pic = agentIcon(a.program, 16, t.foreground);

    const options = this.optionsFor(a);
    const shortOpts = !isMulti && options.length > 0 && options.every((o) => o.label.length <= 26);
    const card = blocked ? screen?.card ?? null : null;
    const isFocused = slot >= 0 && this.focusedSlot === slot;
    const typing = slot >= 0 && Boolean(this.inputs[slot].value().trim());
    const selIdx = options.length
      ? Math.max(0, Math.min(options.length - 1, this.selectedOpt[addr] ?? this.defaultOptIdx(options)))
      : -1;

    let bodyEl = null;
    if (a.status === "done") {
      const text = screen?.summary || (screen?.loading ? "Lendo resumo…" : "Tarefa concluída.");
      bodyEl = div().w_full().text_size(12).text_color(t.foreground).whitespace_normal().child(text);
    } else if (card) {
      bodyEl = v_flex().w_full().gap(5)
        .child(div().text_size(12).font_medium().text_color(t.foreground).whitespace_normal().child(card.title))
        .when(Boolean(card.snippet), (el) => el.child(
          div().w_full().px(8).py(5).rounded(6).bg(t.background).border_1().border_color(t.border)
            .font_family(mono).text_size(11.5).text_color(t.foreground)
            .children(card.snippet.split("\n").map((l) => div().whitespace_normal().child(l))),
        ))
        .when(Boolean(card.note), (el) => el.child(
          div().text_size(11.5).text_color(t.muted).whitespace_normal().child(card.note),
        ));
    } else {
      const lines = paragraphs(screen?.lines ?? []).slice(0, 8);
      if (screen?.loading) {
        bodyEl = div().text_size(12).text_color(t.muted).child("Lendo pergunta…");
      } else if (screen?.error) {
        bodyEl = div().text_size(12).text_color(t.muted).whitespace_normal().child("Aguardando sua resposta.");
      } else if (lines.length) {
        bodyEl = v_flex().w_full().gap(3).text_size(12).text_color(t.foreground)
          .children(lines.map((l) =>
            codey(l)
              ? div().font_family(mono).text_size(11.5).whitespace_normal().child(l)
              : div().whitespace_normal().child(l || " "),
          ));
      } else {
        bodyEl = div().text_size(12).text_color(t.muted).child("Aguardando sua resposta.");
      }
    }

    const optBtn = (o, idx) => {
      const checked = Boolean(o.checked);
      const primary = !typing && idx === selIdx;
      const optId = `${addr}:${o.key}`;
      const expanded = !shortOpts && (this.hoveredOpt === optId || (isFocused && primary) || checked);
      const active = isMulti ? checked : primary;
      return div()
        .id(`chat-bar-opt-${addr}-${o.key}`)
        .when(!shortOpts, (el) => el.w_full())
        .min_w(0)
        .max_w_full()
        .overflow_hidden()
        .px(8)
        .py(expanded ? 6 : 4)
        .min_h(24)
        .flex()
        .items_center()
        .gap(7)
        .rounded(6)
        .cursor_pointer()
        .text_size(11.5)
        .bg(active ? t.selected : t.raised)
        .border_1()
        .border_color(active || (isMulti && isFocused && primary) ? t.accent : t.border)
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover).border_color(t.accent))
        .on_hover((over, cx) => {
          const next = over ? optId : (this.hoveredOpt === optId ? null : this.hoveredOpt);
          if (next !== this.hoveredOpt) {
            this.hoveredOpt = next;
            cx.notify();
          }
        })
        .tooltip(isMulti
          ? (checked ? `Desmarcar opção ${o.key}` : `Marcar opção ${o.key}`)
          : `Responder com opção ${o.key}`)
        .on_click((_e, cx) => {
          if (isMulti) {
            this.toggleOption(a, o, cx);
          } else {
            this.send(a, ["keys", addr, o.key], `"${o.label}"`, cx);
            if (isFocused) this.returnFocus();
          }
        })
        .when(isMulti, (el) => el.child(
          div()
            .size(14)
            .flex_none()
            .rounded(3)
            .flex()
            .items_center()
            .justify_center()
            .border_1()
            .border_color(checked ? t.accent : t.muted)
            .bg(checked ? t.accent : t.background)
            .text_size(10)
            .font_bold()
            .text_color(checked ? t.background : t.muted)
            .child(checked ? "✓" : ""),
        ))
        .child(
          shortOpts
            ? div().min_w(0).truncate().child(o.label)
            : expanded
              ? div().flex_1().min_w(0).whitespace_normal().line_height(1.35).child(o.label)
              : div().flex_1().min_w(0).truncate().child(o.label),
        );
    };

    const checkedCount = isMulti ? options.filter((o) => o.checked).length : 0;
    const readyToSend = checkedCount > 0 || typing;
    const submitLabel = checkedCount > 0 && typing
      ? `Enviar (${checkedCount} + msg)`
      : checkedCount > 0
        ? `Enviar (${checkedCount})`
        : typing
          ? "Enviar mensagem"
          : "Enviar";
    const submitBtn = isMulti && options.length > 0
      ? div()
        .id(`chat-bar-submit-${addr}`)
        .w_full()
        .px(10)
        .py(5)
        .mt(2)
        .rounded(6)
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .text_size(11.5)
        .font_semibold()
        .bg(readyToSend ? t.accent : t.raised)
        .border_1()
        .border_color(readyToSend ? t.accent : t.border)
        .text_color(readyToSend ? t.background : t.foreground)
        .hover((el) => el.bg(readyToSend ? t.accent : t.hover).border_color(t.accent))
        .tooltip("Confirmar opções selecionadas (Enter)")
        .on_click((_e, cx) => this.submitMulti(a, cx))
        .child(submitLabel)
      : null;

    const optionsEl = options.length > 0
      ? (shortOpts
        ? h_flex().w_full().min_w(0).gap(6).flex_wrap().children(options.map(optBtn))
        : v_flex().w_full().min_w(0).gap(4)
          .children(options.map(optBtn))
          .when(Boolean(submitBtn), (el) => el.child(submitBtn)))
      : null;

    return v_flex()
      .id(`chat-bar-body-${addr}`)
      .w(CARD_W - 2)
      .flex_none()
      .p(12)
      .gap(8)
      .on_size_change((size, cx) => {
        const height = Math.round(size.height / (settings().zoom || 1)) + 2;
        if (this.heights[addr] === height) return;
        this.heights[addr] = height;
        cx.notify();
      })
      .on_key_down((ev, cx) => {
        const k = (ev.key ?? "").toLowerCase();
        const mod = Boolean(ev.modifiers?.control || ev.modifiers?.platform);
        const shift = Boolean(ev.modifiers?.shift);
        if (k === "escape") {
          cx.stop_propagation();
          this.returnFocus();
          cx.notify();
          return;
        }
        if (mod && k === "enter") {
          cx.stop_propagation();
          if (addr !== "__preview__") run("pane.focus", { terminal: addr });
          else this.returnFocus();
          return;
        }
        if (!typing && isMulti && (k === "space" || k === " ") && selIdx >= 0) {
          cx.stop_propagation();
          this.toggleOption(a, options[selIdx], cx);
          return;
        }
        if (!typing && options.length > 1) {
          const next = k === "down" || k === "right" || (k === "tab" && !shift);
          const prev = k === "up" || k === "left" || (k === "tab" && shift);
          if (next || prev) {
            cx.stop_propagation();
            this.selectedOpt[addr] = (selIdx + (next ? 1 : -1) + options.length) % options.length;
            cx.notify();
          }
        }
      })
      // Header: agent icon + session name + tab # + space/parent context (click to jump), status pill, close button
      .child(
        h_flex().w_full().gap(8).items_start()
          .child(
            h_flex()
              .id(`chat-bar-go-${addr}`)
              .flex_1()
              .min_w(0)
              .gap(8)
              .items_center()
              .cursor_pointer()
              .tooltip(goTip)
              .on_click(() => { if (addr !== "__preview__") run("pane.focus", { terminal: addr }); })
              .when(Boolean(pic), (el) => el.child(pic))
              .child(
                v_flex()
                  .flex_1()
                  .min_w(0)
                  .gap(1)
                  .child(
                    h_flex()
                      .w_full()
                      .min_w(0)
                      .gap(6)
                      .items_center()
                      .child(div().min_w(0).truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(name))
                      .when(Boolean(info.tabNum), (el) => el.child(
                        div()
                          .flex_none()
                          .px(4.5)
                          .py(0.5)
                          .rounded(4)
                          .bg(t.raised)
                          .border_1()
                          .border_color(t.border)
                          .text_size(10)
                          .font_medium()
                          .text_color(t.muted)
                          .child(`#${info.tabNum}`),
                      )),
                  )
                  .when(Boolean(info.subtitle), (el) => el.child(
                    div()
                      .w_full()
                      .min_w(0)
                      .truncate()
                      .text_size(11)
                      .text_color(info.otherSpace ? t.muted : t.dim)
                      .child(info.subtitle),
                  )),
              ),
          )
          .child(
            h_flex()
              .flex_none()
              .gap(4)
              .items_center()
              .pt(1)
              .child(
                div()
                  .flex_none()
                  .px(5)
                  .py(1)
                  .rounded(4)
                  .bg(sc + "26")
                  .text_size(10)
                  .font_semibold()
                  .text_color(sc)
                  .child(statusText),
              )
              .child((() => {
                const curM = MODES.find((m) => m.id === modeMeta.resting) ?? MODES[0];
                const nextM = MODES.find((m) => m.id === nextMode(modeMeta.resting)) ?? MODES[0];
                const modeTip = modeMeta.autoCollapsed
                  ? `Modo: ${curM.label} (painel aberto) · clique para ${nextM.label}`
                  : `Modo: ${curM.label} · clique para ${nextM.label}`;
                return div()
                  .id(`chat-bar-mode-${addr}`)
                  .size(18)
                  .flex_none()
                  .rounded(4)
                  .flex()
                  .items_center()
                  .justify_center()
                  .cursor_pointer()
                  .text_color(modeMeta.resting === "open" ? t.dim : t.accent)
                  .hover((el) => el.bg(t.hover).text_color(t.foreground))
                  .tooltip(modeTip)
                  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                  .on_click((_e, cx) => { cx.stop_propagation(); this.cycleMode(cx); })
                  .child(svg(`mods/chat-bar/mode-${modeMeta.resting}.svg`).size(12));
              })())
              .child(
                div()
                  .id(`chat-bar-x-${addr}`)
                  .size(18)
                  .flex_none()
                  .rounded(4)
                  .flex()
                  .items_center()
                  .justify_center()
                  .cursor_pointer()
                  .text_size(11)
                  .text_color(t.dim)
                  .hover((el) => el.bg(t.hover).text_color(t.foreground))
                  .tooltip("Fechar")
                  .on_click((_e, cx) => { this.dismiss(a); cx.notify(); })
                  .child("×"),
              ),
          ),
      )
      // Question / finished summary
      .when(Boolean(bodyEl), (el) => el.child(bodyEl))
      // Option pills (when blocked with choices)
      .when(Boolean(optionsEl), (el) => el.child(optionsEl))
      // Borderless inline reply field
      .when(slot >= 0, (el) => el.child(
        div()
          .id(`chat-bar-reply-${addr}`)
          .w_full()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(this.inputs[slot])),
      ))
      // Sent confirmation
      .when(Boolean(screen?.sent), (el) => el.child(
        div().text_size(11).text_color(t.done).truncate().child(`✓ Enviado para ${name}: ${screen.sent}`),
      ));
  }
}
