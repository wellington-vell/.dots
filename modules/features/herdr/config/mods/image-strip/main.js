// Floating thumbnail strip for images read by Antigravity CLI (agy) via PostToolUse hook.
// Zero idle chrome: renders nothing (0x0) when the focused terminal has no active images.
// Click a thumbnail for full-screen zoom/pan Lightbox, Alt+Click (or Compare) for side-by-side diff.

import * as fs from "fs/promises";
import { View, div, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  appHome,
  checking,
  focused,
  home,
  nextCommand,
  openOverlay,
  props,
  shared,
  setShared,
  theme,
  watchFolder,
  window as herdrWindow,
} from "herdr";
import Lightbox from "./lib/rich/lightbox.js";

const MAX_VISIBLE = 4;
const THUMB_H = 112;
const THUMB_MIN_W = 108;
const THUMB_MAX_W = 206;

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

function dismissedMap() {
  const raw = shared("image-strip.dismissed");
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

export default class ImageStrip extends View {
  init(initialProps, cx) {
    this.p = initialProps ?? props() ?? {};
    if (this.p?.role === "lightbox") {
      this.lightbox = new Lightbox();
      this.lightbox.init(this.p, cx);
      return;
    }

    this.lightbox = null;
    this.dataDir = `${appHome()}/data/image-strip`;
    this.eventsPath = `${this.dataDir}/events.json`;
    this.terminals = {};
    this.comparePick = null;
    this.hoveredPath = null;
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
        if (cmd === "dismiss" || cmd === "clear") {
          this.dismissFocused(cx);
        } else if (cmd === "open") {
          const rec = this.activeRecord();
          if (rec?.items?.length) {
            const latest = rec.items[rec.items.length - 1];
            this.openLightbox([latest], rec.items);
          }
        }
      }
    });
  }

  close() {
    this._closed = true;
    if (this._watch) {
      this._watch.cancel();
      this._watch = null;
    }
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
    const f = focused();
    const termId = f?.terminal;
    if (!termId) return null;
    const rec = this.terminals?.[termId];
    if (!rec || !Array.isArray(rec.items) || !rec.items.length) return null;
    const dismissedAt = Number(dismissedMap()[termId]) || 0;
    if (dismissedAt >= (Number(rec.updatedAt) || 0)) return null;
    return { termId, ...rec };
  }

  dismissFocused(cx) {
    const rec = this.activeRecord();
    if (!rec) return;
    const next = { ...dismissedMap(), [rec.termId]: Number(rec.updatedAt) || Date.now() };
    setShared("image-strip.dismissed", next);
    this.comparePick = null;
    cx.notify();
  }

  openLightbox(chosenItems, allItems) {
    const chosen = (chosenItems ?? []).filter((x) => x?.relPath).slice(0, 2).map(toLightboxEntry);
    if (!chosen.length) return;
    const gallery = (allItems ?? []).filter((x) => x?.relPath).map(toLightboxEntry);
    const title = chosen.length === 1
      ? shortPath(chosen[0].url)
      : `${chosen[0].label} vs ${chosen[1].label}`;
    openOverlay({
      mod: "image-strip",
      kind: "dialog",
      frame: "none",
      width: 1,
      height: 1,
      props: {
        role: "lightbox",
        items: chosen,
        gallery: gallery.length ? gallery : chosen,
        contextTitle: title,
      },
    });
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
      this.openLightbox([first, item], allItems);
      return;
    }
    if (this.comparePick && this.comparePick.path !== item.path) {
      const first = this.comparePick;
      this.comparePick = null;
      cx.notify();
      this.openLightbox([first, item], allItems);
      return;
    }
    this.comparePick = null;
    this.openLightbox([item], allItems);
  }

  render(cx) {
    if (this.lightbox) return this.lightbox.render(cx);

    // Keep zero chrome when window is hidden or no active image reads exist for the focused terminal.
    if (herdrWindow()?.visible === false) return div();
    const rec = this.activeRecord();
    if (!rec) return div();

    const t = theme();
    const all = rec.items;
    const visible = all.slice(-MAX_VISIBLE);
    const hiddenCount = Math.max(0, all.length - visible.length);
    const hovered = all.find((x) => x.path === this.hoveredPath) || all[all.length - 1];
    const countLabel = all.length === 1 ? "1 image" : `${all.length} images`;

    const cards = visible.map((item) => {
      const box = fitThumb(item.width, item.height);
      return {
        item,
        boxW: box.boxW ?? box.w,
        drawW: box.drawW ?? box.w,
        drawH: box.drawH ?? box.h,
      };
    });
    const rowW = cards.reduce((sum, c) => sum + c.boxW + 10, 0)
      + Math.max(0, cards.length - 1) * 8
      + (hiddenCount > 0 ? 44 : 0);
    const headerPathMaxW = Math.max(88, rowW - (all.length >= 2 ? 148 : 88));

    return v_flex()
      .id("image-strip-root")
      .gap(6)
      .px(8)
      .py(6)
      // Header bar: count + path + compare + dismiss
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
              .bg(t.accent + "24")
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
                .hover((s) => s.bg(t.accent + "30").text_color(t.accent))
                .tooltip("Compare last 2 images side-by-side (or Alt+Click any two)")
                .on_click((_e, cx2) => {
                  this.comparePick = null;
                  cx2.notify();
                  this.openLightbox(all.slice(-2), all);
                })
                .child("Compare"),
            ),
          )
          .child(
            div()
              .id("image-strip-dismiss")
              .size(18)
              .flex_none()
              .rounded(4)
              .flex()
              .items_center()
              .justify_center()
              .cursor_pointer()
              .text_size(12)
              .text_color(t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip("Dismiss image strip")
              .on_click((_e, cx2) => this.dismissFocused(cx2))
              .child("×"),
          ),
      )
      // Side-by-side rounded thumbnail gallery
      .child(
        h_flex()
          .gap(8)
          .items_end()
          .when(hiddenCount > 0, (el) =>
            el.child(
              div()
                .id("image-strip-more")
                .h(THUMB_H + 24)
                .px(8)
                .rounded(7)
                .border_1()
                .border_color(t.border)
                .bg(t.background)
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .text_size(11)
                .font_semibold()
                .text_color(t.dim)
                .hover((s) => s.border_color(t.accent).text_color(t.foreground))
                .tooltip(`Browse all ${all.length} images in Lightbox`)
                .on_click(() => this.openLightbox([all[0]], all))
                .child(`+${hiddenCount}`),
            ),
          )
          .children(
            cards.map(({ item, boxW, drawW, drawH }, idx) => {
              const picked = this.comparePick?.path === item.path;
              const dims = item.width && item.height ? `${item.width}×${item.height}` : "";
              return v_flex()
                .id(`image-strip-card-${idx}`)
                .w(boxW + 10)
                .p(4)
                .gap(4)
                .rounded(7)
                .bg(t.background)
                .border_1()
                .border_color(picked ? t.accent : t.border)
                .hover((s) => s.border_color(t.accent))
                .cursor_pointer()
                .tooltip(`${shortPath(item.path)}${dims ? ` (${dims})` : ""}\nClick: Lightbox · Alt+Click: Compare`)
                .on_hover((isOver, cx2) => {
                  const next = isOver ? item.path : (this.hoveredPath === item.path ? null : this.hoveredPath);
                  if (next !== this.hoveredPath) {
                    this.hoveredPath = next;
                    cx2.notify();
                  }
                })
                .on_click((e, cx2) => {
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
            }),
          ),
      );
  }
}
