// Full-screen single & side-by-side image lightbox overlay for cc-gh-view.
// Supports smooth cursor-centered wheel/pinch zoom, +/-/0/Z shortcuts, 1:1 native pixels,
// click-and-drag panning, double-click zoom toggle, and optional synchronized split-view zoom.

import { div, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, theme, settings, props, closeOverlay } from "herdr";

const MIN_SCALE = 0.25;
const MAX_SCALE = 12;

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

function fitBox(imgW, imgH, maxW, maxH) {
  const w = Math.max(1, Number(imgW) || 800);
  const h = Math.max(1, Number(imgH) || 450);
  const availW = Math.max(48, Math.floor(maxW));
  const availH = Math.max(48, Math.floor(maxH));
  // Allow scaling up to fill the screen, capped at 4x so tiny icons don't over-blur.
  const scale = Math.min(availW / w, availH / h, 4);
  return {
    w: Math.max(24, Math.floor(w * scale)),
    h: Math.max(24, Math.floor(h * scale)),
  };
}

function sameImg(a, b) {
  return Boolean(a && b && ((a.url && a.url === b.url) || (a.relPath && a.relPath === b.relPath)));
}

function freshView() {
  return { scale: 1, panX: 0, panY: 0 };
}

export default class Lightbox {
  init(p, cx) {
    this.p = p ?? {};
    this.overlayId = p?.overlay ?? props()?.overlay ?? null;
    this.focus = cx.focus_handle();
    this.focus.focus();

    this.gallery = Array.isArray(p?.gallery) ? p.gallery.filter((x) => x?.relPath) : [];
    const initial = Array.isArray(p?.items) ? p.items.filter((x) => x?.relPath) : [];
    this.items = initial.slice(0, 2);
    if (!this.items.length && this.gallery.length) this.items = [this.gallery[0]];
    this.contextTitle = String(p?.contextTitle || "");

    // Viewport logical px (updated on first layout via on_size_change).
    this.vw = 1440;
    this.vh = 900;
    // Which side-by-side slot (0 = left, 1 = right) is active for toolbar/strip actions.
    this.activeSlot = 1;
    // Per-slot zoom (relative to fitted box) and pan (logical px from center).
    this.views = [freshView(), freshView()];
    // When true in split view, zoom & pan affect both panes together.
    this.syncZoom = false;
    // Active mouse drag state for panning zoomed images.
    this.drag = null;
    this._justDragged = false;
    this._downAlt = false;
  }

  close() {
    const id = this.overlayId ?? props()?.overlay;
    if (id) closeOverlay(id);
  }

  stageMetrics() {
    const isSplit = this.items.length === 2;
    const hasStrip = this.gallery.length > 1;
    const topH = 44;
    const stripH = hasStrip ? 56 : 0;
    const stagePadX = 16;
    const stagePadY = 12;
    const stageW = Math.max(200, this.vw - stagePadX * 2);
    const stageH = Math.max(160, this.vh - topH - stripH - stagePadY * 2);
    const gap = 12;
    const paneHeaderH = 30;
    const paneW = Math.max(120, Math.floor((stageW - gap) / 2));
    const paneBoxW = Math.max(80, paneW - 2);
    const paneBoxH = Math.max(80, stageH - paneHeaderH - 2);
    return { isSplit, hasStrip, topH, stripH, stagePadX, stagePadY, stageW, stageH, gap, paneHeaderH, paneBoxW, paneBoxH };
  }

  slotBox(slotIdx) {
    const m = this.stageMetrics();
    return m.isSplit ? { w: m.paneBoxW, h: m.paneBoxH } : { w: m.stageW, h: m.stageH };
  }

  slotLayout(slotIdx) {
    const img = this.items[slotIdx];
    const box = this.slotBox(slotIdx);
    const st = this.views[slotIdx] ?? freshView();
    if (!img) return { box, base: { w: 1, h: 1 }, drawW: 1, drawH: 1, panX: 0, panY: 0, left: 0, top: 0, nativeScale: 1, nativePct: 100, canPan: false };
    const base = fitBox(img.width, img.height, box.w, box.h);
    const drawW = Math.max(24, Math.round(base.w * st.scale));
    const drawH = Math.max(24, Math.round(base.h * st.scale));
    const canPan = drawW > box.w + 1 || drawH > box.h + 1;
    const maxPanX = drawW > box.w ? (drawW - box.w) / 2 + 24 : 0;
    const maxPanY = drawH > box.h ? (drawH - box.h) / 2 + 24 : 0;
    const panX = maxPanX > 0 ? clamp(st.panX, -maxPanX, maxPanX) : 0;
    const panY = maxPanY > 0 ? clamp(st.panY, -maxPanY, maxPanY) : 0;
    const left = Math.round((box.w - drawW) / 2 + panX);
    const top = Math.round((box.h - drawH) / 2 + panY);
    const nativeScale = clamp((Number(img.width) || base.w) / Math.max(1, base.w), MIN_SCALE, MAX_SCALE);
    const nativePct = Math.max(1, Math.round((drawW / Math.max(1, Number(img.width) || base.w)) * 100));
    return { box, base, drawW, drawH, panX, panY, left, top, nativeScale, nativePct, canPan };
  }

  clampView(slotIdx) {
    const l = this.slotLayout(slotIdx);
    this.views[slotIdx].panX = l.panX;
    this.views[slotIdx].panY = l.panY;
  }

  targetSlots(slotIdx, forceSync = false) {
    if (this.items.length !== 2) return [0];
    if (forceSync || this.syncZoom) return [0, 1];
    return [slotIdx];
  }

  zoomSlotAt(slotIdx, nextScaleRaw, anchorX, anchorY, forceSync = false) {
    const slots = this.targetSlots(slotIdx, forceSync);
    const primary = this.views[slotIdx];
    const ratio = clamp(nextScaleRaw, MIN_SCALE, MAX_SCALE) / Math.max(0.01, primary.scale);
    for (const idx of slots) {
      const st = this.views[idx];
      const box = this.slotBox(idx);
      const oldScale = st.scale;
      const nextScale = clamp(idx === slotIdx ? nextScaleRaw : oldScale * ratio, MIN_SCALE, MAX_SCALE);
      const effRatio = nextScale / Math.max(0.01, oldScale);
      const cxOff = anchorX != null ? anchorX - box.w / 2 : 0;
      const cyOff = anchorY != null ? anchorY - box.h / 2 : 0;
      st.scale = Math.abs(nextScale - 1) < 0.015 ? 1 : nextScale;
      if (st.scale === 1) {
        st.panX = 0;
        st.panY = 0;
      } else {
        st.panX = cxOff - (cxOff - st.panX) * effRatio;
        st.panY = cyOff - (cyOff - st.panY) * effRatio;
      }
      this.clampView(idx);
    }
  }

  zoomBy(slotIdx, factor, cx, forceSync = false) {
    const st = this.views[slotIdx] ?? freshView();
    const box = this.slotBox(slotIdx);
    this.zoomSlotAt(slotIdx, st.scale * factor, box.w / 2, box.h / 2, forceSync);
    cx.notify();
  }

  resetZoom(slotIdx, cx, forceSync = false) {
    for (const idx of this.targetSlots(slotIdx, forceSync)) {
      this.views[idx] = freshView();
    }
    cx.notify();
  }

  toggleNativeZoom(slotIdx, cx, anchorX = null, anchorY = null, forceSync = false) {
    const l = this.slotLayout(slotIdx);
    const st = this.views[slotIdx];
    const atNative = Math.abs(st.scale - l.nativeScale) < 0.05;
    if (atNative || (st.scale > 1.05 && anchorX != null)) {
      this.resetZoom(slotIdx, cx, forceSync);
    } else {
      const target = anchorX != null ? Math.max(2.2, l.nativeScale) : l.nativeScale;
      this.zoomSlotAt(slotIdx, target, anchorX, anchorY, forceSync);
      cx.notify();
    }
  }

  panBy(slotIdx, dx, dy, cx, forceSync = false) {
    for (const idx of this.targetSlots(slotIdx, forceSync)) {
      this.views[idx].panX += dx;
      this.views[idx].panY += dy;
      this.clampView(idx);
    }
    cx.notify();
  }

  onWheel(slotIdx, ev, cx) {
    cx.stop_propagation();
    const dy = ev.delta_lines?.y ? ev.delta_lines.y * 42 : (ev.delta?.y ?? 0);
    if (!dy) return;
    const zoom = settings().zoom || 1;
    const box = this.slotBox(slotIdx);
    const localX = ev.local_position ? ev.local_position.x / zoom : box.w / 2;
    const localY = ev.local_position ? ev.local_position.y / zoom : box.h / 2;
    // Wheel up (positive delta.y in GPUI) zooms in; wheel down zooms out.
    const factor = Math.abs(dy) >= 24 ? (dy > 0 ? 1.18 : 1 / 1.18) : Math.exp(clamp(dy, -120, 120) * 0.005);
    const st = this.views[slotIdx];
    this.zoomSlotAt(slotIdx, st.scale * factor, localX, localY, Boolean(ev.modifiers?.shift));
    if (this.items.length === 2) this.activeSlot = slotIdx;
    cx.notify();
  }

  onPinch(slotIdx, ev, cx) {
    cx.stop_propagation();
    if (!Number.isFinite(ev.delta) || ev.delta === 0) return;
    const zoom = settings().zoom || 1;
    const box = this.slotBox(slotIdx);
    const localX = ev.local_position ? ev.local_position.x / zoom : box.w / 2;
    const localY = ev.local_position ? ev.local_position.y / zoom : box.h / 2;
    const factor = clamp(1 + ev.delta, 0.5, 2.0);
    const st = this.views[slotIdx];
    this.zoomSlotAt(slotIdx, st.scale * factor, localX, localY, Boolean(ev.modifiers?.shift));
    if (this.items.length === 2) this.activeSlot = slotIdx;
    cx.notify();
  }

  onViewportDown(slotIdx, ev, cx) {
    cx.stop_propagation();
    const zoom = settings().zoom || 1;
    const l = this.slotLayout(slotIdx);
    const lx = ev.local_position ? ev.local_position.x / zoom : l.box.w / 2;
    const ly = ev.local_position ? ev.local_position.y / zoom : l.box.h / 2;
    const hitImg = lx >= l.left && lx <= l.left + l.drawW && ly >= l.top && ly <= l.top + l.drawH;

    if (this.items.length === 2 && this.activeSlot !== slotIdx) {
      this.activeSlot = slotIdx;
      cx.notify();
    }

    // Double-click toggles zoom centered at click point.
    if (ev.click_count >= 2 && hitImg) {
      this.drag = null;
      this._justDragged = true;
      this.toggleNativeZoom(slotIdx, cx, lx, ly, Boolean(ev.modifiers?.shift));
      return;
    }

    if (hitImg && l.canPan) {
      this.drag = {
        slotIdx,
        startX: ev.position.x,
        startY: ev.position.y,
        initPans: [
          { panX: this.views[0].panX, panY: this.views[0].panY },
          { panX: this.views[1].panX, panY: this.views[1].panY },
        ],
        sync: Boolean(this.syncZoom || ev.modifiers?.shift),
        moved: false,
      };
      cx.notify();
    } else if (!hitImg && this.items.length === 1) {
      // Clicking dark backdrop outside image in single mode closes fullscreen.
      this.close();
    }
  }

  onDragMove(ev, cx) {
    if (!this.drag) return;
    const zoom = settings().zoom || 1;
    const dx = (ev.position.x - this.drag.startX) / zoom;
    const dy = (ev.position.y - this.drag.startY) / zoom;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) this.drag.moved = true;
    const slots = this.targetSlots(this.drag.slotIdx, this.drag.sync);
    for (const idx of slots) {
      this.views[idx].panX = this.drag.initPans[idx].panX + dx;
      this.views[idx].panY = this.drag.initPans[idx].panY + dy;
      this.clampView(idx);
    }
    cx.notify();
  }

  onDragEnd(_ev, cx) {
    if (!this.drag) return;
    this._justDragged = this.drag.moved;
    this.drag = null;
    cx.notify();
  }

  galleryIndex(item) {
    return this.gallery.findIndex((g) => sameImg(g, item));
  }

  stepSingle(delta, cx) {
    if (this.items.length !== 1 || this.gallery.length < 2) return;
    const cur = this.galleryIndex(this.items[0]);
    const next = cur < 0 ? 0 : (cur + delta + this.gallery.length) % this.gallery.length;
    this.items = [this.gallery[next]];
    this.views[0] = freshView();
    cx.notify();
  }

  swapSides(cx) {
    if (this.items.length !== 2) return;
    this.items = [this.items[1], this.items[0]];
    this.views = [this.views[1], this.views[0]];
    cx.notify();
  }

  enterSplitWithNext(cx) {
    if (this.items.length !== 1 || this.gallery.length < 2) return;
    const cur = this.galleryIndex(this.items[0]);
    const next = this.gallery[(cur < 0 ? 1 : cur + 1) % this.gallery.length];
    if (next && !sameImg(next, this.items[0])) {
      this.items = [this.items[0], next];
      this.views = [freshView(), freshView()];
      this.activeSlot = 1;
      cx.notify();
    }
  }

  keepOnly(slotIdx, cx) {
    const keep = this.items[slotIdx];
    if (!keep) return;
    this.items = [keep];
    this.views = [freshView(), freshView()];
    cx.notify();
  }

  pickFromStrip(img, alt, cx) {
    if (!img) return;
    if (this.items.length === 1) {
      if (alt && !sameImg(this.items[0], img)) {
        this.items = [this.items[0], img];
        this.views = [freshView(), freshView()];
        this.activeSlot = 1;
      } else {
        this.items = [img];
        this.views[0] = freshView();
      }
      cx.notify();
      return;
    }
    const existing = this.items.findIndex((x) => sameImg(x, img));
    if (existing !== -1) {
      if (alt) this.swapSides(cx);
      else {
        this.activeSlot = existing;
        cx.notify();
      }
      return;
    }
    const target = alt ? 1 : this.activeSlot;
    const next = [...this.items];
    next[target] = img;
    this.items = next;
    this.views[target] = freshView();
    cx.notify();
  }

  onKey(ev, cx) {
    const k = ev.key;
    const slot = this.items.length === 2 ? this.activeSlot : 0;
    if (k === "escape") {
      cx.stop_propagation();
      this.close();
      return;
    }
    if (k === "+" || k === "=" || ev.key_char === "+") {
      cx.stop_propagation();
      this.zoomBy(slot, 1.25, cx, Boolean(ev.modifiers?.shift));
      return;
    }
    if (k === "-" || k === "_" || ev.key_char === "-") {
      cx.stop_propagation();
      this.zoomBy(slot, 1 / 1.25, cx, Boolean(ev.modifiers?.shift));
      return;
    }
    if (k === "0") {
      cx.stop_propagation();
      this.resetZoom(slot, cx, true);
      return;
    }
    if (k === "z") {
      cx.stop_propagation();
      this.toggleNativeZoom(slot, cx, null, null, Boolean(ev.modifiers?.shift));
      return;
    }

    const canPan = this.slotLayout(slot).canPan;
    if (canPan) {
      const step = 90;
      if (k === "left") { cx.stop_propagation(); this.panBy(slot, step, 0, cx); return; }
      if (k === "right") { cx.stop_propagation(); this.panBy(slot, -step, 0, cx); return; }
      if (k === "up") { cx.stop_propagation(); this.panBy(slot, 0, step, cx); return; }
      if (k === "down") { cx.stop_propagation(); this.panBy(slot, 0, -step, cx); return; }
    }

    if (this.items.length === 1) {
      if (k === "left" || k === "h") { cx.stop_propagation(); this.stepSingle(-1, cx); return; }
      if (k === "right" || k === "l") { cx.stop_propagation(); this.stepSingle(1, cx); return; }
    } else if (this.items.length === 2) {
      if (k === "s" || k === "tab") { cx.stop_propagation(); this.swapSides(cx); return; }
      if (k === "1") { cx.stop_propagation(); this.activeSlot = 0; cx.notify(); return; }
      if (k === "2") { cx.stop_propagation(); this.activeSlot = 1; cx.notify(); return; }
    }
  }

  renderViewport(slotIdx, img, idPrefix, cx) {
    const l = this.slotLayout(slotIdx);
    const dragging = this.drag?.slotIdx === slotIdx || (this.drag?.sync && this.items.length === 2);
    return div().id(`${idPrefix}-vp`).flex_1().min_h(0).w_full().relative().overflow_hidden()
      .when(dragging, (el) => el.cursor_grabbing())
      .when(!dragging && l.canPan, (el) => el.cursor_grab())
      .on_scroll_wheel((ev, cx) => this.onWheel(slotIdx, ev, cx))
      .on_pinch((ev, cx) => this.onPinch(slotIdx, ev, cx))
      .on_mouse_down("left", (ev, cx) => this.onViewportDown(slotIdx, ev, cx))
      .on_click((_e, cx) => { cx.stop_propagation(); this._justDragged = false; })
      .child(
        div().id(`${idPrefix}-img`).absolute().left(l.left).top(l.top).w(l.drawW).h(l.drawH)
          .rounded(this.views[slotIdx].scale <= 1.01 ? 6 : 0).overflow_hidden()
          .when(this.items.length === 1 && this.views[0].scale <= 1.01, (el) => el.border_1().border_color("#ffffff22"))
          .bg("#000000")
          .child(image(img.relPath).w(l.drawW).h(l.drawH).flex_none())
      );
  }

  render(cx) {
    const t = theme();
    const m = this.stageMetrics();
    const { isSplit, hasStrip, topH, stripH, stagePadX, stagePadY, gap, paneHeaderH } = m;
    const ctrlSlot = isSplit ? this.activeSlot : 0;
    const ctrlLayout = this.slotLayout(ctrlSlot);
    const ctrlScale = this.views[ctrlSlot]?.scale ?? 1;
    const isFit = Math.abs(ctrlScale - 1) < 0.02;
    const isNative = Math.abs(ctrlScale - ctrlLayout.nativeScale) < 0.05;

    const btn = (id, label, onClick, opts = {}) =>
      div().id(id).flex_none().px(opts.px ?? 10).h(26).flex().items_center().rounded(6)
        .bg(opts.accent ? t.accent : "#ffffff14")
        .border_1().border_color(opts.accent ? t.accent : "#ffffff26")
        .text_size(11.5).font_medium().text_color(opts.accent ? (t.accent_foreground ?? "#ffffff") : "#f3f4f6")
        .cursor_pointer().hover((s) => s.bg(opts.accent ? t.accent : "#ffffff26"))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
        .child(label);

    const single = !isSplit ? this.items[0] : null;
    const singleIdx = single ? this.galleryIndex(single) : -1;

    let stageEl;
    if (!this.items.length) {
      stageEl = div().flex_1().size_full().flex().items_center().justify_center()
        .text_size(13).text_color("#9ca3af").child("No image to display");
    } else if (!isSplit) {
      stageEl = div().id("gh-lb-stage-single").flex_1().w_full().min_h(0).flex().px(stagePadX).py(stagePadY)
        .child(this.renderViewport(0, single, "gh-lb-s0", cx));
    } else {
      const renderHalf = (img, idx) => {
        const l = this.slotLayout(idx);
        const active = this.activeSlot === idx;
        const zoomed = Math.abs(this.views[idx].scale - 1) >= 0.02;
        return v_flex().id(`gh-lb-half-${idx}`).flex_1().min_w(0).h_full().rounded(8).overflow_hidden()
          .bg("#05070a").border_1().border_color(active ? t.accent : "#ffffff22")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            if (this.activeSlot !== idx) {
              this.activeSlot = idx;
              cx.notify();
            }
          })
          // Pane header
          .child(h_flex().h(paneHeaderH).flex_none().px(10).gap(8).items_center()
            .bg(active ? `${t.accent}22` : "#ffffff0d").border_b(1).border_color("#ffffff18")
            .child(div().flex_none().px(6).py(1).rounded(4)
              .bg(active ? t.accent : "#ffffff1f")
              .text_size(10.5).font_semibold()
              .text_color(active ? (t.accent_foreground ?? "#ffffff") : "#e5e7eb")
              .child(String(idx + 1)))
            .child(div().flex_1().min_w(0).truncate().text_size(12).font_medium().text_color("#f3f4f6")
              .child(img.label || img.alt || `Image ${idx + 1}`))
            .when(zoomed, (el) => el.child(
              div().id(`gh-lb-rst-${idx}`).flex_none().px(6).py(1).rounded(4).bg(`${t.accent}33`)
                .text_size(10.5).font_medium().text_color("#ffffff").cursor_pointer()
                .tooltip("Reset zoom to Fit")
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .on_click((_e, cx) => { cx.stop_propagation(); this.resetZoom(idx, cx); })
                .child(`${l.nativePct}%`)
            ))
            .child(div().flex_none().text_size(11).text_color("#9ca3af")
              .child(`${img.width}×${img.height}`))
            .child(div().id(`gh-lb-solo-${idx}`).flex_none().px(6).py(2).rounded(4)
              .text_size(12).text_color("#d1d5db").cursor_pointer().hover((s) => s.bg("#ffffff22").text_color("#ffffff"))
              .tooltip("Expand this image to full screen")
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => { cx.stop_propagation(); this.keepOnly(idx, cx); })
              .child("⤢"))
            .child(div().id(`gh-lb-drop-${idx}`).flex_none().px(6).py(2).rounded(4)
              .text_size(12).text_color("#d1d5db").cursor_pointer().hover((s) => s.bg("#ffffff22").text_color("#ffffff"))
              .tooltip("Remove from split view")
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => { cx.stop_propagation(); this.keepOnly(idx === 0 ? 1 : 0, cx); })
              .child("×")))
          // Zoomable / pannable image viewport
          .child(this.renderViewport(idx, img, `gh-lb-h${idx}`, cx));
      };

      stageEl = h_flex().id("gh-lb-stage-split").flex_1().w_full().min_h(0).px(stagePadX).py(stagePadY).gap(gap)
        .child(renderHalf(this.items[0], 0))
        .child(renderHalf(this.items[1], 1));
    }

    return v_flex().id("gh-lb-root").size_full().overflow_hidden().bg("#07090df5").text_color("#f3f4f6")
      .track_focus(this.focus)
      .on_key_down((ev, cx) => this.onKey(ev, cx))
      .on_window_mouse_move((ev, cx) => this.onDragMove(ev, cx))
      .on_window_mouse_up("left", (ev, cx) => this.onDragEnd(ev, cx))
      .on_size_change(({ width, height }, cx) => {
        const zoom = settings().zoom || 1;
        const w = Math.max(320, Math.round(width / zoom));
        const h = Math.max(240, Math.round(height / zoom));
        if (Math.abs(w - this.vw) > 2 || Math.abs(h - this.vh) > 2) {
          this.vw = w;
          this.vh = h;
          this.clampView(0);
          this.clampView(1);
          cx.notify();
        }
      })
      .on_click(() => {
        if (this._justDragged) { this._justDragged = false; return; }
        this.close();
      })
      // Top floating bar
      .child(h_flex().id("gh-lb-top").h(topH).flex_none().w_full().px(16).gap(8).items_center()
        .bg("#0d1117e6").border_b(1).border_color("#ffffff18")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => cx.stop_propagation())
        .child(div().flex_none().px(7).py(2).rounded(5)
          .bg(isSplit ? `${t.accent}33` : "#ffffff16")
          .border_1().border_color(isSplit ? `${t.accent}88` : "#ffffff24")
          .text_size(10.5).font_semibold().text_color(isSplit ? "#ffffff" : "#d1d5db")
          .child(isSplit ? "SIDE BY SIDE" : "FULLSCREEN"))
        .when(Boolean(this.contextTitle), (el) => el.child(
          div().flex_none().text_size(12).text_color("#9ca3af").child(this.contextTitle)
        ))
        .when(!isSplit && Boolean(single), (el) => el
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_medium().text_color("#f3f4f6")
            .child(single.label || single.alt || ""))
          .child(div().flex_none().text_size(11.5).text_color("#9ca3af")
            .child(`${single.width}×${single.height}`)))
        .when(isSplit, (el) => el.child(div().flex_1()))
        // Zoom controls
        .child(h_flex().flex_none().gap(4).items_center()
          .child(btn("gh-lb-zout", "−", (cx) => this.zoomBy(ctrlSlot, 1 / 1.25, cx), { px: 8 }))
          .child(div().id("gh-lb-zpct").flex_none().w(46).h(26).flex().items_center().justify_center().rounded(6)
            .bg("#ffffff0c").border_1().border_color("#ffffff1a")
            .text_size(11).font_medium().text_color("#e5e7eb").cursor_pointer()
            .tooltip("Click to reset zoom to Fit (0)")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { cx.stop_propagation(); this.resetZoom(ctrlSlot, cx, true); })
            .child(`${ctrlLayout.nativePct}%`))
          .child(btn("gh-lb-zin", "+", (cx) => this.zoomBy(ctrlSlot, 1.25, cx), { px: 8 }))
          .child(btn("gh-lb-fit", "Fit", (cx) => this.resetZoom(ctrlSlot, cx, true), { px: 8, accent: isFit }))
          .child(btn("gh-lb-100", "1:1", (cx) => this.toggleNativeZoom(ctrlSlot, cx), { px: 8, accent: isNative && !isFit })))
        // Mode & navigation controls
        .when(!isSplit && this.gallery.length > 1, (el) => el
          .child(div().flex_none().text_size(11.5).text_color("#9ca3af")
            .child(singleIdx >= 0 ? `${singleIdx + 1} / ${this.gallery.length}` : ""))
          .child(btn("gh-lb-prev", "←", (cx) => this.stepSingle(-1, cx), { px: 8 }))
          .child(btn("gh-lb-next", "→", (cx) => this.stepSingle(1, cx), { px: 8 }))
          .child(btn("gh-lb-split", "Compare", (cx) => this.enterSplitWithNext(cx))))
        .when(isSplit, (el) => el
          .child(btn("gh-lb-sync", this.syncZoom ? "Sync: ON" : "Sync zoom", (cx) => { this.syncZoom = !this.syncZoom; cx.notify(); }, { accent: this.syncZoom }))
          .child(btn("gh-lb-swap", "⇄ Swap", (cx) => this.swapSides(cx)))
          .child(btn("gh-lb-single", "Single", (cx) => this.keepOnly(this.activeSlot, cx))))
        .when(!isSplit && Boolean(single?.absPath), (el) => el
          .child(btn("gh-lb-ext", "External", () => exec("xdg-open", [single.absPath]))))
        .child(btn("gh-lb-close", "× Close", () => this.close())))
      // Main full-screen stage
      .child(stageEl)
      // Bottom gallery strip (when PR/issue has 2+ images)
      .when(hasStrip, (el) => el.child(
        h_flex().id("gh-lb-strip").h(stripH).flex_none().w_full().px(16).gap(8).items_center()
          .bg("#0d1117e6").border_t(1).border_color("#ffffff18")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => cx.stop_propagation())
          .child(div().flex_1().min_w(0).overflow_hidden().child(
            h_flex().id("gh-lb-thumbs").w_full().gap(6).items_center().overflow_x_scroll()
              .children(this.gallery.map((g, gi) => {
                const slotIdx = this.items.findIndex((x) => sameImg(x, g));
                const isShown = slotIdx !== -1;
                const tw = Math.min(64, Math.max(28, Math.round(36 * ((g.width || 16) / Math.max(1, g.height || 9)))));
                return div().id(`gh-lb-th-${gi}`).flex_none().relative().h(38).w(tw).rounded(5).overflow_hidden()
                  .border_2().border_color(isShown ? t.accent : "#ffffff26").bg("#000000").cursor_pointer()
                  .hover((s) => s.border_color(isShown ? t.accent : "#ffffff88"))
                  .tooltip(
                    isSplit
                      ? `${g.label || `Image ${gi + 1}`} — Click: set slot ${this.activeSlot + 1}`
                      : `${g.label || `Image ${gi + 1}`} — Click: view · Alt+Click: compare side-by-side`
                  )
                  .on_mouse_down("left", (ev, cx) => {
                    cx.stop_propagation();
                    this._downAlt = Boolean(ev?.modifiers?.alt);
                  })
                  .on_click((ev, cx) => {
                    cx.stop_propagation();
                    const alt = Boolean(ev?.modifiers?.alt || this._downAlt);
                    this._downAlt = false;
                    this.pickFromStrip(g, alt, cx);
                  })
                  .child(image(g.relPath).w(tw).h(36).flex_none())
                  .when(isShown, (b) => b.child(
                    div().absolute().top(2).left(2).px(4).rounded(3).bg(t.accent)
                      .text_size(9.5).font_semibold().text_color(t.accent_foreground ?? "#ffffff")
                      .child(isSplit ? String(slotIdx + 1) : "•")
                  ));
              }))
          ))
          .child(div().flex_none().text_size(11).text_color("#9ca3af")
            .child(isSplit
              ? "Scroll zoom · Drag pan · Dbl-click 1:1 · Shift+Scroll sync · S swap"
              : "Scroll zoom · Drag pan · Dbl-click zoom · +/-/0 · Alt+Click thumb to compare"))
      ));
  }
}
