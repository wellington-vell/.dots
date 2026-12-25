// Floating thumbnail strip for images read by Antigravity CLI (agy) via PostToolUse hook.
// Zero idle chrome: renders nothing (0x0) when the focused terminal has no active images.
// A popup terminal covers the tab's strip, so lib/peek.js puts a second copy (POPUP_STRIP) inside the popup.
// Click a thumbnail for full-screen zoom/pan Lightbox, Alt+Click (or Compare) for side-by-side diff.
// Three states, the same for every terminal: the full strip, a stack of photos that fans out under the
// pointer, and closed, which leaves a small button that brings back whichever of the two was open.

import * as fs from "fs/promises";
import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  appHome,
  checking,
  focused,
  home,
  nextCommand,
  props,
  settings,
  shared,
  setShared,
  theme,
  watchFolder,
  window as herdrWindow,
} from "herdr";
import { openLightbox } from "./lib/rich/lightbox.js";
import { POPUP_STRIP, popupTerminal } from "./lib/peek.js";

const MAX_VISIBLE = 4;
const CARD_GAP = 8;
const NAV_BTN_W = 22;
const THUMB_H = 112;
const THUMB_MIN_W = 108;
const THUMB_MAX_W = 206;

const TILE_W = 92;
const TILE_H = 60;
const TILE_GAP = 6; // between fanned tiles
const TILE_PEEK = 12; // how much of each tile shows behind the next one in the stack
const FAN = { response: 260, damping: 0.86 };

const STATE_KEY = "image-strip.state"; // { collapsed, closed }

const withAlpha = (color, aa) => (typeof color === "string" && color.startsWith("#") && color.length >= 7 ? color.slice(0, 7) + aa : color);

function shortPath(p) {
  const s = String(p || "");
  const h = home();
  return s === h ? "~" : s.startsWith(h + "/") ? "~" + s.slice(h.length) : s;
}

function fitThumb(width, height) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (w <= 0 || h <= 0) return { w: 164, h: THUMB_H };
  const ratio = w / h;
  const scaledW = Math.round(THUMB_H * ratio);
  const clampedW = Math.max(THUMB_MIN_W, Math.min(THUMB_MAX_W, scaledW));
  const drawH = Math.min(THUMB_H, Math.max(48, Math.round(clampedW / ratio)));
  const drawW = Math.min(clampedW, Math.max(48, Math.round(drawH * ratio)));
  return { boxW: clampedW, drawW, drawH };
}

// The size at which an image fills a whole tile; what sticks out is cut off.
function coverTile(width, height) {
  const w = Number(width) || TILE_W;
  const h = Number(height) || TILE_H;
  const scale = Math.max(TILE_W / w, TILE_H / h);
  return { w: Math.ceil(w * scale), h: Math.ceil(h * scale) };
}

function toLightboxEntry(it) {
  return {
    kind: "image",
    url: it.path || it.relPath,
    relPath: it.relPath,
    absPath: it.absPath || `${appHome()}/${it.relPath}`,
    width: Number(it.width) || 0,
    height: Number(it.height) || 0,
    alt: it.name || "",
    label: it.name || "image",
  };
}

function stripState() {
  const raw = shared(STATE_KEY);
  return { collapsed: Boolean(raw?.collapsed), closed: Boolean(raw?.closed) };
}

export default class ImageStrip extends View {
  init(initialProps, cx) {
    this.p = initialProps ?? props() ?? {};
    this.inPopup = this.p.float === POPUP_STRIP;

    this.dataDir = `${appHome()}/data/image-strip`;
    this.eventsPath = `${this.dataDir}/events.json`;
    this.terminals = {};
    this.comparePick = null;
    this.hoveredPath = null;
    this.fanned = false;
    this.scrollByTerm = new Map();
    this.drag = null;
    this._suppressClickUntil = 0;
    this._watch = null;
    this._closed = false;

    if (checking()) return;

    this.reload(cx);

    cx.spawn(async (cx) => {
      await fs.mkdir(this.dataDir, { recursive: true }).catch(() => {});
      await this.reload(cx);
      while (!this._closed) {
        const w = watchFolder(this.dataDir);
        this._watch = w;
        const changes = await w;
        if (this._watch === w) this._watch = null;
        if (this._closed) break;
        if (changes && changes.length) {
          await this.reload(cx);
        }
      }
    });

    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = String(await nextCommand());
        if (this._closed) break;
        if (this.inPopup === Boolean(focused()?.pane)) continue; // for the other copy
        if (cmd === "dismiss" || cmd === "clear") {
          this.setStrip({ closed: !stripState().closed }, cx);
        } else if (cmd === "collapse") {
          const { collapsed, closed } = stripState();
          this.setStrip({ collapsed: closed ? collapsed : !collapsed, closed: false }, cx);
        } else if (cmd === "open") {
          const rec = this.activeRecord();
          if (rec?.items?.length) {
            const latest = rec.items[rec.items.length - 1];
            this.showLightbox([latest], rec.items);
          }
        }
      }
    });
  }

  close() {
    this._closed = true;
    this.drag = null;
    if (this._watch) {
      this._watch.cancel();
      this._watch = null;
    }
  }

  resolveScroll(termId, turnKey, maxScroll) {
    if (maxScroll <= 1) {
      this.scrollByTerm.set(termId, { turnKey, x: 0, pinnedEnd: true });
      return 0;
    }
    const prev = this.scrollByTerm.get(termId);
    if (!prev || prev.turnKey !== turnKey) {
      this.scrollByTerm.set(termId, { turnKey, x: maxScroll, pinnedEnd: true });
      return maxScroll;
    }
    const nextX = prev.pinnedEnd ? maxScroll : Math.max(0, Math.min(maxScroll, prev.x));
    if (nextX !== prev.x) {
      this.scrollByTerm.set(termId, { turnKey, x: nextX, pinnedEnd: prev.pinnedEnd });
    }
    return nextX;
  }

  setScroll(termId, turnKey, nextX, maxScroll, cx) {
    const clamped = Math.max(0, Math.min(maxScroll, nextX));
    const pinnedEnd = maxScroll <= 1 || clamped >= maxScroll - 2;
    const prev = this.scrollByTerm.get(termId);
    this.scrollByTerm.set(termId, { turnKey, x: clamped, pinnedEnd });
    if (!prev || prev.turnKey !== turnKey || Math.abs(clamped - prev.x) >= 0.5) {
      cx.notify();
    }
  }

  endDrag(cx) {
    if (!this.drag) return;
    const moved = Boolean(this.drag.moved);
    this.drag = null;
    if (moved) this._suppressClickUntil = Date.now() + 180;
    cx.notify();
  }

  async reload(cx) {
    try {
      const text = await fs.readFile(this.eventsPath, "utf8");
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed.terminals === "object") {
        this.terminals = parsed.terminals;
        cx.notify();
      }
    } catch {
      // File may not exist yet before the first image read.
    }
  }

  activeRecord() {
    let termId;
    if (this.inPopup) termId = popupTerminal();
    else {
      // No pane has the keyboard while a popup terminal does.
      const f = focused();
      termId = f?.pane ? f.terminal : null;
    }
    if (!termId) return null;
    const rec = this.terminals?.[termId];
    if (!rec || !Array.isArray(rec.items) || !rec.items.length) return null;
    return { termId, ...rec };
  }

  setStrip(change, cx) {
    setShared(STATE_KEY, { ...stripState(), ...change });
    this.comparePick = null;
    this.drag = null;
    this.hoveredPath = null;
    this.fanned = false;
    cx.notify();
  }

  showLightbox(chosenItems, allItems) {
    const chosen = (chosenItems ?? []).filter((x) => x?.relPath).slice(0, 2).map(toLightboxEntry);
    if (!chosen.length) return;
    const gallery = (allItems ?? []).filter((x) => x?.relPath).map(toLightboxEntry);
    const title = chosen.length === 1
      ? shortPath(chosen[0].url)
      : `${chosen[0].label} vs ${chosen[1].label}`;
    openLightbox({ items: chosen, gallery: gallery.length ? gallery : chosen, contextTitle: title });
  }

  handleThumbClick(item, allItems, alt, cx) {
    if (alt) {
      if (!this.comparePick) {
        this.comparePick = item;
        cx.notify();
        return;
      }
      if (this.comparePick.path === item.path) {
        this.comparePick = null;
        cx.notify();
        return;
      }
      const first = this.comparePick;
      this.comparePick = null;
      cx.notify();
      this.showLightbox([first, item], allItems);
      return;
    }
    if (this.comparePick && this.comparePick.path !== item.path) {
      const first = this.comparePick;
      this.comparePick = null;
      cx.notify();
      this.showLightbox([first, item], allItems);
      return;
    }
    this.comparePick = null;
    this.showLightbox([item], allItems);
  }

  stripButton(id, icon, tip, t, onClick) {
    return div()
      .id(id)
      .size(18)
      .flex_none()
      .rounded(4)
      .flex()
      .items_center()
      .justify_center()
      .cursor_pointer()
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tip)
      .on_click((_e, cx) => onClick(cx))
      .child(svg(icon).size(12).flex_none());
  }

  closeButton(t) {
    return this.stripButton("image-strip-dismiss", "mods/workspace-chrome/x.svg", "Close (leaves a button)", t,
      (cx) => this.setStrip({ closed: true }, cx));
  }

  renderClosed(all, t) {
    return h_flex()
      .id("image-strip-open")
      .gap(5)
      .px(8)
      .py(2)
      .items_center()
      .cursor_pointer()
      .text_size(10.5)
      .font_semibold()
      .text_color(t.dim)
      .hover((s) => s.text_color(t.accent))
      .tooltip(all.length === 1 ? "Show 1 image" : `Show ${all.length} images`)
      .on_click((_e, cx) => this.setStrip({ closed: false }, cx))
      .child(svg("assets/icons/image.svg").size(14).flex_none())
      .child(String(all.length));
  }

  // The newest image is in front, at the right, where it also is in the full strip.
  renderStack(all, t) {
    const tiles = all.slice(-MAX_VISIBLE);
    const last = tiles.length - 1;
    const step = this.fanned ? TILE_W + TILE_GAP : TILE_PEEK;

    const tileEls = tiles.map((item, i) => {
      const depth = this.fanned ? 0 : last - i;
      const { w, h } = coverTile(item.width, item.height);
      const picked = this.comparePick?.path === item.path;
      return div()
        .id(`image-strip-tile-${i}`)
        .absolute()
        .left(i * step)
        .top(depth * 4)
        .w(TILE_W)
        .h(TILE_H - depth * 8)
        .opacity(1 - depth * 0.18)
        .spring("left", FAN)
        .spring("top", FAN)
        .spring("height", FAN)
        .transition("opacity", 160)
        .rounded(6)
        .overflow_hidden()
        .bg("#0b0e14")
        .border_1()
        .border_color(picked ? t.accent : t.border)
        .hover((s) => s.border_color(t.accent))
        .shadow_sm()
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .tooltip(`${shortPath(item.path)}\nClick: Lightbox · Alt+Click: Compare`)
        .on_click((e, cx) => this.handleThumbClick(item, all, Boolean(e?.modifiers?.alt), cx))
        .child(image(item.relPath).w(w).h(h).flex_none());
    });

    return h_flex()
      .id("image-strip-stack")
      .gap(6)
      .px(8)
      .py(3)
      .items_center()
      .on_hover((isOver, cx) => {
        if (isOver === this.fanned) return;
        this.fanned = isOver;
        cx.notify();
      })
      .child(
        div()
          .id("image-strip-tiles")
          .relative()
          .flex_none()
          .w(TILE_W + last * step)
          .h(TILE_H)
          .spring("width", FAN)
          .children(tileEls),
      )
      .child(
        v_flex()
          .flex_none()
          .gap(2)
          .items_center()
          .child(this.closeButton(t))
          .child(this.stripButton("image-strip-expand", "assets/icons/expand.svg", "Expand", t,
            (cx) => this.setStrip({ collapsed: false }, cx)))
          .child(div().text_size(10).font_semibold().text_color(t.accent).child(String(all.length))),
      );
  }

  render(cx) {
    // Keep zero chrome when window is hidden or no active image reads exist for the focused terminal.
    if (herdrWindow()?.visible === false) return div();
    const rec = this.activeRecord();
    if (!rec) return div();

    const t = theme();
    const { collapsed, closed } = stripState();
    if (closed) return this.renderClosed(rec.items, t);
    if (collapsed) return this.renderStack(rec.items, t);

    const zoom = Number(settings()?.zoom) || 1;
    const all = rec.items;
    const hovered = all.find((x) => x.path === this.hoveredPath) || all[all.length - 1];
    const countLabel = all.length === 1 ? "1 image" : `${all.length} images`;

    let cursor = 0;
    const cards = all.map((item) => {
      const box = fitThumb(item.width, item.height);
      const boxW = box.boxW ?? box.w;
      const drawW = box.drawW ?? box.w;
      const drawH = box.drawH ?? box.h;
      const cardW = boxW + 10;
      const left = cursor;
      const right = left + cardW;
      cursor = right + CARD_GAP;
      return { item, boxW, drawW, drawH, cardW, left, right };
    });

    const contentW = cards.length ? cards[cards.length - 1].right : 0;
    const tail = cards.slice(-MAX_VISIBLE);
    const tailW = tail.reduce((sum, c) => sum + c.cardW, 0)
      + Math.max(0, tail.length - 1) * CARD_GAP;
    const viewportW = cards.length > MAX_VISIBLE ? Math.min(contentW, tailW) : contentW;
    const maxScroll = Math.max(0, contentW - viewportW);
    const canScroll = maxScroll > 1;
    const scrollX = this.resolveScroll(rec.termId, rec.turnKey, maxScroll);
    const canLeft = canScroll && scrollX > 1;
    const canRight = canScroll && scrollX < maxScroll - 1;

    const navGap = 6;
    const rowW = canScroll ? viewportW + (NAV_BTN_W + navGap) * 2 : viewportW;
    const headerPathMaxW = Math.max(88, rowW - (all.length >= 2 ? 174 : 114));

    const trackW = viewportW;
    const thumbW = canScroll
      ? Math.max(32, Math.min(trackW, Math.round(trackW * (viewportW / Math.max(1, contentW)))))
      : trackW;
    const thumbMaxLeft = Math.max(1, trackW - thumbW);
    const thumbLeft = maxScroll > 0 ? Math.round((scrollX / maxScroll) * thumbMaxLeft) : 0;

    const isDragging = Boolean(this.drag && this.drag.termId === rec.termId);
    const isActiveDrag = Boolean(isDragging && (this.drag.mode === "track" || this.drag.moved));

    const applyTrackLocalX = (localX, cx2) => {
      const pos = Math.max(0, Math.min(thumbMaxLeft, localX - thumbW / 2));
      this.setScroll(rec.termId, rec.turnKey, (pos / thumbMaxLeft) * maxScroll, maxScroll, cx2);
    };

    const stepLeft = (shift, cx2) => {
      if (!canLeft) return;
      if (shift) {
        this.setScroll(rec.termId, rec.turnKey, 0, maxScroll, cx2);
        return;
      }
      let target = 0;
      for (let i = cards.length - 1; i >= 0; i--) {
        if (cards[i].left < scrollX - 2) {
          target = cards[i].left;
          break;
        }
      }
      this.setScroll(rec.termId, rec.turnKey, target, maxScroll, cx2);
    };

    const stepRight = (shift, cx2) => {
      if (!canRight) return;
      if (shift) {
        this.setScroll(rec.termId, rec.turnKey, maxScroll, maxScroll, cx2);
        return;
      }
      let target = maxScroll;
      const viewRight = scrollX + viewportW;
      for (let i = 0; i < cards.length; i++) {
        if (cards[i].right > viewRight + 2) {
          target = cards[i].right - viewportW;
          break;
        }
      }
      this.setScroll(rec.termId, rec.turnKey, target, maxScroll, cx2);
    };

    const navBtn = (id, label, enabled, tip, onStep) =>
      div()
        .id(id)
        .w(NAV_BTN_W)
        .h(THUMB_H + 24)
        .flex_none()
        .rounded(6)
        .border_1()
        .border_color(t.border)
        .bg(t.background)
        .flex()
        .items_center()
        .justify_center()
        .text_size(14)
        .font_semibold()
        .text_color(enabled ? t.foreground : t.dim)
        .when(enabled, (el) =>
          el
            .cursor_pointer()
            .hover((s) => s.border_color(t.accent).bg(t.hover).text_color(t.accent))
            .tooltip(tip)
            .on_mouse_down("left", (_e, cx2) => cx2.stop_propagation())
            .on_click((e, cx2) => onStep(Boolean(e?.modifiers?.shift), cx2)),
        )
        .when(!enabled, (el) => el.opacity(0.35))
        .child(label);

    const cardEls = cards.map(({ item, boxW, drawW, drawH, cardW }, idx) => {
      const picked = this.comparePick?.path === item.path;
      const dims = item.width && item.height ? `${item.width}×${item.height}` : "";
      return v_flex()
        .id(`image-strip-card-${idx}`)
        .w(cardW)
        .flex_none()
        .p(4)
        .gap(4)
        .rounded(7)
        .bg(t.background)
        .border_1()
        .border_color(picked ? t.accent : t.border)
        .hover((s) => s.border_color(t.accent))
        .cursor_pointer()
        .tooltip(
          `${shortPath(item.path)}${dims ? ` (${dims})` : ""}\nClick: Lightbox · Alt+Click: Compare${canScroll ? " · Scroll/Drag: Browse" : ""}`,
        )
        .on_hover((isOver, cx2) => {
          const next = isOver ? item.path : (this.hoveredPath === item.path ? null : this.hoveredPath);
          if (next !== this.hoveredPath) {
            this.hoveredPath = next;
            cx2.notify();
          }
        })
        .on_click((e, cx2) => {
          if (Date.now() < this._suppressClickUntil) return;
          const alt = Boolean(e?.modifiers?.alt);
          this.handleThumbClick(item, all, alt, cx2);
        })
        .child(
          div()
            .w(boxW)
            .h(THUMB_H)
            .rounded(5)
            .overflow_hidden()
            .bg("#0b0e14")
            .flex()
            .items_center()
            .justify_center()
            .child(image(item.relPath).w(drawW).h(drawH).flex_none()),
        )
        .child(
          h_flex()
            .w_full()
            .gap(4)
            .items_center()
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_size(10.5)
                .text_color(picked ? t.accent : t.foreground)
                .child(item.name || "image"),
            )
            .when(Boolean(dims), (el) =>
              el.child(
                div()
                  .flex_none()
                  .text_size(9.5)
                  .text_color(t.dim)
                  .child(dims),
              ),
            ),
        );
    });

    const trackRow = h_flex()
      .w(contentW)
      .flex_none()
      .gap(CARD_GAP)
      .items_end()
      .when(canScroll, (el) => el.ml(-Math.round(scrollX)))
      .children(cardEls);

    return v_flex()
      .id("image-strip-root")
      .gap(6)
      .px(8)
      .py(6)
      .when(canScroll, (el) =>
        el
          .on_scroll_wheel((ev, cx2) => {
            cx2.stop_propagation();
            const dxRaw = ev.delta_lines?.x ? ev.delta_lines.x * 56 : (ev.delta?.x ?? 0);
            const dyRaw = ev.delta_lines?.y ? ev.delta_lines.y * 56 : (ev.delta?.y ?? 0);
            const delta = Math.abs(dxRaw) >= Math.abs(dyRaw) ? dxRaw : dyRaw;
            if (Math.abs(delta) < 0.25) return;
            this.setScroll(rec.termId, rec.turnKey, scrollX - delta, maxScroll, cx2);
          })
          .on_window_mouse_move((ev, cx2) => {
            if (!this.drag || this.drag.termId !== rec.termId) return;
            if (ev.pressed_button !== "left") {
              this.endDrag(cx2);
              return;
            }
            const ptrX = (ev.position?.x ?? 0) / zoom;
            if (this.drag.mode === "content") {
              const dx = ptrX - this.drag.startX;
              if (!this.drag.moved && Math.abs(dx) < 5) return;
              if (!this.drag.moved) this.drag.moved = true;
              this.setScroll(rec.termId, rec.turnKey, this.drag.startScroll - dx, maxScroll, cx2);
            } else if (this.drag.mode === "track") {
              applyTrackLocalX(ptrX - this.drag.trackOriginX, cx2);
            }
          })
          .on_window_mouse_up("left", (_ev, cx2) => {
            if (this.drag?.termId === rec.termId) this.endDrag(cx2);
          }),
      )
      // Header bar: count + path + compare + collapse + close
      .child(
        h_flex()
          .w_full()
          .gap(8)
          .items_center()
          .child(
            div()
              .flex_none()
              .px(5)
              .py(1)
              .rounded(4)
              .bg(withAlpha(t.accent, "24"))
              .text_size(10)
              .font_semibold()
              .text_color(t.accent)
              .child(countLabel),
          )
          .child(
            div()
              .flex_1()
              .min_w(0)
              .max_w(headerPathMaxW)
              .truncate()
              .text_size(11)
              .text_color(t.dim)
              .child(
                this.comparePick
                  ? `Pick 2nd to compare`
                  : shortPath(hovered?.path || ""),
              ),
          )
          .when(all.length >= 2, (el) =>
            el.child(
              div()
                .id("image-strip-compare")
                .flex_none()
                .px(6)
                .py(1.5)
                .rounded(4)
                .cursor_pointer()
                .bg(t.hover)
                .text_size(10.5)
                .text_color(t.foreground)
                .hover((s) => s.bg(withAlpha(t.accent, "30")).text_color(t.accent))
                .tooltip("Compare last 2 images side-by-side (or Alt+Click any two)")
                .on_click((_e, cx2) => {
                  this.comparePick = null;
                  cx2.notify();
                  this.showLightbox(all.slice(-2), all);
                })
                .child("Compare"),
            ),
          )
          .child(
            h_flex()
              .flex_none()
              .gap(2)
              .child(this.stripButton("image-strip-collapse", "mods/workspace-chrome/layers.svg", "Collapse into a stack", t,
                (cx2) => this.setStrip({ collapsed: true }, cx2)))
              .child(this.closeButton(t)),
          ),
      )
      // Side-by-side rounded thumbnail gallery (horizontally scrollable when > MAX_VISIBLE)
      .child(
        h_flex()
          .gap(navGap)
          .items_end()
          .when(canScroll, (el) =>
            el.child(
              navBtn("image-strip-prev", "‹", canLeft, "Previous image (Shift+Click: first)", stepLeft),
            ),
          )
          .child(
            div()
              .id("image-strip-vp")
              .w(viewportW)
              .flex_none()
              .relative()
              .overflow_hidden()
              .when(isActiveDrag, (el) => el.cursor_grabbing())
              .when(canScroll, (el) =>
                el.on_mouse_down("left", (ev, cx2) => {
                  cx2.stop_propagation();
                  this.drag = {
                    mode: "content",
                    termId: rec.termId,
                    turnKey: rec.turnKey,
                    moved: false,
                    startX: (ev.position?.x ?? 0) / zoom,
                    startScroll: scrollX,
                  };
                }),
              )
              .child(trackRow)
              .when(isActiveDrag, (el) =>
                el.child(
                  div()
                    .id("image-strip-drag-shield")
                    .absolute()
                    .inset_0()
                    .cursor_grabbing()
                    .on_click((_e, cx2) => cx2.stop_propagation()),
                ),
              ),
          )
          .when(canScroll, (el) =>
            el.child(
              navBtn("image-strip-next", "›", canRight, "Next image (Shift+Click: latest)", stepRight),
            ),
          ),
      )
      // Slim horizontal scrollbar track (click or drag to scrub)
      .when(canScroll, (el) =>
        el.child(
          div()
            .id("image-strip-track")
            .w(trackW)
            .ml(NAV_BTN_W + navGap)
            .h(10)
            .py(3)
            .cursor_pointer()
            .on_mouse_down("left", (ev, cx2) => {
              cx2.stop_propagation();
              const posX = (ev.position?.x ?? 0) / zoom;
              const localX = ev.local_position ? ev.local_position.x / zoom : 0;
              this.drag = {
                mode: "track",
                termId: rec.termId,
                turnKey: rec.turnKey,
                moved: true,
                trackOriginX: posX - localX,
              };
              applyTrackLocalX(localX, cx2);
            })
            .child(
              div()
                .w_full()
                .h(4)
                .rounded(2)
                .bg(withAlpha(t.border, "66"))
                .child(
                  div()
                    .h(4)
                    .w(thumbW)
                    .ml(thumbLeft)
                    .rounded(2)
                    .bg(isDragging && this.drag?.mode === "track" ? t.accent : withAlpha(t.dim, "aa"))
                    .hover((s) => s.bg(t.accent)),
                ),
            ),
        ),
      );
  }
}
