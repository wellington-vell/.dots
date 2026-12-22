// Compact bottom-right quick-reply alert cards for off-screen agents (blocked / newly done).
// Zero idle chrome: renders nothing (0x0) when no background agent needs attention.
// Click header to jump to the agent, click option pills to answer, or reply inline without leaving your tab.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { agents, spaces, panes, focused, shared, setShared, theme, run, hc, settings, nextCommand, checking } from "herdr";
import { parseScreen, parseDoneScreen, nextScreen, paragraphs, codey } from "./screen.js";

const API_VERSION = 1;
const MAX_OPEN = 3;
const CARD_W = 380;

const closedMap = () => shared("chat-bar.closed") ?? {};

function agentIcon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint
    ? svg(p.icon).size(size).flex_none().text_color(color)
    : image(p.icon).w(size).h(size).flex_none();
}

function agentLabel(a) {
  const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();
  return clean(a.program?.name)
    || (a.title !== a.address && clean(a.title))
    || (!/^\d+$/.test(clean(a.tab_name)) && clean(a.tab_name))
    || a.address;
}

function statusStyle(t, status) {
  if (status === "blocked") return { color: t.blocked, label: "NEEDS YOU" };
  if (status === "error") return { color: t.blocked, label: "ERROR" };
  return { color: t.done, label: "DONE" };
}

const PREVIEW_SAMPLES = {
  "preview-error": {
    address: "__preview__",
    status: "error",
    space_name: "my-game",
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
    program: { name: "Antigravity", icon: "icons/antigravity.svg", tint: false },
    summary: "Ajustei o contraste WCAG AA dos 4 spaces e pré-suavizei o ícone da sepro em 36×36.",
    options: [],
  },
};

export default class ChatBar extends View {
  init(_props, cx) {
    if (shared("chat-bar.api")?.version !== API_VERSION) {
      setShared("chat-bar.api", { version: API_VERSION });
    }
    this.booted = false;
    this.seenDone = new Set(); // addresses whose current "done" cycle was already seen/dismissed
    this.since = {};           // address -> { status, at }
    this.screens = {};         // address -> parsed screen ({ loading, summary, lines, options, card, sent, error })
    this.preview = null;
    this.focusedSlot = -1;
    this.hoveredOpt = null;    // "${address}:${key}" of hovered option pill
    this.selectedOpt = {};     // address -> highlighted option index when card has options
    this.activeList = [];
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
        } else if (c === "dismiss") {
          const target = (this.focusedSlot >= 0 && this.activeList.find((a) => a.address === this.owner[this.focusedSlot]))
            || this.activeList[0];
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
          this.screens.__preview__ = {
            status: s.status,
            summary: s.summary,
            lines: [s.summary],
            options: s.options,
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
    return (this.screens[a.address]?.options ?? []).filter((o) => !o.free);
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
    const target = this.activeList[idx];
    const slot = this.owner.indexOf(target.address);
    if (slot < 0) return;
    const opts = this.optionsFor(target);
    if (opts.length && this.selectedOpt[target.address] == null) {
      this.selectedOpt[target.address] = this.defaultOptIdx(opts);
    }
    this.focusedSlot = slot;
    try { this.inputs[slot].focus(); } catch {}
    cx.timer.after(20, () => { try { this.inputs[slot]?.focus(); } catch {} });
    cx.notify();
  }

  close() {
    setShared("chat-bar.api", null);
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
      const next = nextScreen(cached, read);
      if (next !== cached) {
        this.screens[address] = next;
        cx.notify();
      }
    });
  }

  send(a, args, what, cx) {
    const addr = a.address;
    if (!this.screens[addr]) this.screens[addr] = { status: a.status, summary: "", lines: [], options: [] };
    this.screens[addr].sent = what;
    cx.notify();
    if (addr === "__preview__") {
      cx.timer.after(1200, (cx) => {
        if (this.preview) this.dismiss(this.preview);
        cx.notify();
      });
      return;
    }
    cx.spawn(async (cx) => {
      let r;
      try { r = await hc(args); } catch (e) { r = { code: 1, stderr: String(e), stdout: "" }; }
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
      const opts = this.optionsFor(a);
      if (!opts.length) return;
      const idx = Math.max(0, Math.min(opts.length - 1, this.selectedOpt[address] ?? this.defaultOptIdx(opts)));
      const opt = opts[idx];
      this.send(a, ["keys", address, opt.key], `"${opt.label}"`, cx);
      this.returnFocus();
      return;
    }
    this.inputs[slot].set_value("");
    this.send(a, ["send", ...(a.status === "blocked" ? ["--force"] : []), "--", address, text], `"${text}"`, cx);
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

    if (shared("chat-bar.api")?.version !== API_VERSION && !this.announcing) {
      this.announcing = true;
      cx.timer.after(0, () => {
        this.announcing = false;
        setShared("chat-bar.api", { version: API_VERSION });
      });
    }

    // Agents currently visible on screen never show floating alerts.
    const shownTab = spaces().find((s) => s.active)?.tabs?.find((tb) => tb.active)?.id;
    const onScreen = new Set(panes().filter((p) => p.tab === shownTab && p.terminal).map((p) => p.terminal));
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
    const active = all
      .filter((a) => {
        if (isVisible(a.address)) return false;
        if (closed[a.address] === a.status) return false;
        if (a.status === "blocked" || a.status === "error") return true;
        if (a.status === "done" && !this.seenDone.has(a.address)) return true;
        return false;
      })
      .sort((x, y) => {
        const px = x.status === "blocked" || x.status === "error" ? 0 : 1;
        const py = y.status === "blocked" || y.status === "error" ? 0 : 1;
        return px !== py ? px - py : at(y) - at(x);
      })
      .slice(0, MAX_OPEN);
    if (this.preview) active.unshift(this.preview);
    if (active.length > MAX_OPEN) active.length = MAX_OPEN;

    const activeSet = new Set(active.map((a) => a.address));
    this.activeList = active;

    // Keep each InputState bound to its agent so typing doesn't jump between cards.
    this.owner.forEach((addr, i) => {
      if (addr && !activeSet.has(addr)) {
        this.owner[i] = null;
        if (this.focusedSlot === i) this.focusedSlot = -1;
        delete this.selectedOpt[addr];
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

    if (!active.length) return div();

    return v_flex()
      .id("chat-bar")
      .items_end()
      .gap(8)
      .px(4)
      .pb(4)
      .children(active.map((a) => this.card(t, a)));
  }

  card(t, a) {
    const addr = a.address;
    const { color: sc, label: statusText } = statusStyle(t, a.status);
    const name = agentLabel(a);
    const space = a.space_name || "";
    const title = space ? `${name} · ${space}` : name;
    const screen = this.screens[addr];
    const slot = this.owner.indexOf(addr);
    const blocked = a.status === "blocked";
    const mono = settings().font_family ?? "JetBrains Mono";
    const pic = agentIcon(a.program, 15, t.foreground);

    const options = this.optionsFor(a);
    const shortOpts = options.length > 0 && options.every((o) => o.label.length <= 26);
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
      const primary = !typing && idx === selIdx;
      const optId = `${addr}:${o.key}`;
      const expanded = !shortOpts && (this.hoveredOpt === optId || (isFocused && primary));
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
        .rounded(6)
        .cursor_pointer()
        .text_size(11.5)
        .bg(primary ? t.selected : t.raised)
        .border_1()
        .border_color(primary ? t.accent : t.border)
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover).border_color(t.accent))
        .on_hover((over, cx) => {
          const next = over ? optId : (this.hoveredOpt === optId ? null : this.hoveredOpt);
          if (next !== this.hoveredOpt) {
            this.hoveredOpt = next;
            cx.notify();
          }
        })
        .tooltip(`Responder com opção ${o.key}`)
        .on_click((_e, cx) => {
          this.send(a, ["keys", addr, o.key], `"${o.label}"`, cx);
          if (isFocused) this.returnFocus();
        })
        .child(
          shortOpts
            ? div().min_w(0).truncate().child(o.label)
            : expanded
              ? div().flex_1().min_w(0).whitespace_normal().line_height(1.35).child(o.label)
              : div().flex_1().min_w(0).truncate().child(o.label),
        );
    };

    const optionsEl = options.length > 0
      ? (shortOpts
        ? h_flex().w_full().min_w(0).gap(6).flex_wrap().children(options.map(optBtn))
        : v_flex().w_full().min_w(0).gap(4).children(options.map(optBtn)))
      : null;

    return v_flex()
      .id(`chat-bar-card-${addr}`)
      .w(CARD_W)
      .flex_none()
      .overflow_hidden()
      .p(12)
      .gap(8)
      .rounded(10)
      .bg(t.popover ?? t.raised)
      .border_1()
      .border_color(isFocused ? t.accent : sc)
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
      // Header: agent icon + name · space (click to jump), status pill, subtle close button
      .child(
        h_flex().w_full().gap(7).items_center()
          .child(
            h_flex()
              .id(`chat-bar-go-${addr}`)
              .flex_1()
              .min_w(0)
              .gap(7)
              .items_center()
              .cursor_pointer()
              .tooltip("Ir para este agente")
              .on_click(() => { if (addr !== "__preview__") run("pane.focus", { terminal: addr }); })
              .when(Boolean(pic), (el) => el.child(pic))
              .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(title)),
          )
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
