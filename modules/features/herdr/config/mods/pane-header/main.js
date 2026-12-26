// Pane header with keyboard-shortcut tooltips on split, zoom, and close buttons.
// Cloned from Herdr's built-in `pane` mod, reusing its SVG icons.

import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { panes, props, run, theme, home, settings } from "herdr";
import { endPaneDrag, paneDrag, startPaneDrag } from "./lib/pane-drag.js";
import { layoutNow } from "./lib/layout-feed.js";
import { shortcuts } from "./lib/shortcuts.js";

const DRAG_PX = 6;

function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

export default class Pane extends View {
  init() {
    this.hovered = false;
    this.drag = null;
    this.lastDragEndAt = 0;
    this.copiedTerminal = null;
    this.copiedSeq = 0;
  }

  copyTerminal(addr, cx) {
    if (!addr) return;
    cx.write_to_clipboard(addr);
    const seq = ++this.copiedSeq;
    this.copiedTerminal = addr;
    cx.notify();
    cx.timer.after(1200, (cx2) => {
      if (this.copiedSeq !== seq) return;
      this.copiedTerminal = null;
      cx2.notify();
    });
  }

  close() {
    if (props()?.pane) endPaneDrag({ pane: props().pane });
  }

  me() {
    return panes().find((p) => p.pane === props()?.pane);
  }

  clearDrag(cx, deferShared = false) {
    const prev = this.drag;
    if (!prev) return;
    this.drag = null;
    if (prev.active) {
      this.lastDragEndAt = Date.now();
      const clearShared = () => endPaneDrag(prev);
      if (deferShared && cx) cx.timer.after(45, clearShared);
      else clearShared();
    }
    cx?.notify();
  }

  button(t, id, iconName, tip, command, args) {
    return div()
      .id(id)
      .p(3)
      .rounded(4)
      .cursor_pointer()
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run(command, args);
      })
      .child(svg(`mods/pane/${iconName}.svg`).size(14));
  }

  render() {
    const t = theme();
    const allPanes = panes();
    const p = allPanes.find((x) => x.pane === props()?.pane);
    if (!p) return div();
    const name = p.name || ((p.program?.agent || p.program?.shell) && p.program.name) || p.title || p.program?.name || "shell";
    const pic = icon(p.program, 14, t.dim);
    const st = p.status;
    const pane = p.pane;
    const tabPanes = allPanes.filter((x) => x.tab === p.tab);
    const canDetach = Boolean(p.terminal) && tabPanes.length > 1;
    const activeSharedDrag = paneDrag();
    const isDragging = Boolean(this.drag?.active && this.drag.pane === pane);
    const isSwapTarget = Boolean(
      activeSharedDrag?.pane
      && activeSharedDrag.pane !== pane
      && activeSharedDrag.tab === p.tab
      && this.hovered,
    );
    const bottom = layoutNow().headerBelow;
    const { tipWithKey } = this.hovered && !isDragging ? shortcuts() : {};

    const grip = div()
      .flex_none()
      .pr(2)
      .text_size(11)
      .text_color(isDragging ? t.accent : t.dim)
      .opacity(this.hovered || isDragging ? 0.9 : 0.45)
      .tooltip("Arraste para a barra de abas para separar")
      .child("⋮⋮");

    return div()
      .id(`pane-head-wrap-${pane}`)
      .size_full()
      .on_window_mouse_move((e, cx) => {
        if (!this.drag || this.drag.pane !== pane) return;
        if (e.pressed_button !== "left") {
          this.clearDrag(cx, false);
          return;
        }
        if (this.drag.active) return;
        const zoom = Number(settings()?.zoom) || 1;
        if (!e.position) return;
        const dist = Math.hypot(e.position.x - this.drag.startX, e.position.y - this.drag.startY);
        if (dist < DRAG_PX * zoom) return;
        this.drag.active = true;
        this.drag.startedAt = Date.now();
        startPaneDrag({
          pane: this.drag.pane,
          terminal: this.drag.terminal,
          tab: this.drag.tab,
          name: this.drag.name,
          label: this.drag.label,
          icon: this.drag.icon,
          tint: this.drag.tint,
          startedAt: this.drag.startedAt,
        });
        cx.notify();
      })
      .on_window_mouse_up("left", (_e, cx) => {
        if (this.drag && this.drag.pane === pane) {
          this.clearDrag(cx, true);
          return;
        }
        const incoming = paneDrag();
        if (incoming?.pane && incoming.pane !== pane && incoming.tab === p.tab && this.hovered) {
          endPaneDrag();
          run("pane.swap", { pane: incoming.pane, target: pane });
          cx.notify();
        }
      })
      .child(
        h_flex()
          .id(`pane-head-${pane}`)
          .size_full()
          .px(10)
          .gap(7)
          .items_center()
          .bg(isDragging || isSwapTarget ? t.accent + "1a" : t.background)
          .when(bottom, el => el.border_t(1))
          .when(!bottom, el => el.border_b(1))
          .border_color(isDragging || isSwapTarget ? t.accent : t.border)
          .text_size(12)
          .when(canDetach && !isDragging, (el) => el.cursor_grab())
          .when(isDragging, (el) => el.cursor_grabbing())
          .on_hover((hovered, cx) => { this.hovered = hovered; cx.notify(); })
          .when(canDetach, (el) => el.on_mouse_down("left", (e, cx) => {
            cx.stop_propagation();
            if (!e.position) return;
            this.drag = {
              pane,
              terminal: p.terminal,
              tab: p.tab,
              name: p.name ?? null,
              label: name,
              icon: p.program?.icon ?? null,
              tint: Boolean(p.program?.tint),
              startX: e.position.x,
              startY: e.position.y,
              active: false,
              startedAt: 0,
            };
          }))
          .on_click(() => {
            if (Date.now() - this.lastDragEndAt < 180) return;
            run("pane.focus", { pane });
          })
          .when(canDetach, (el) => el.child(grip))
          .when(Boolean(pic), (el) => el.child(pic))
          .child(div().flex_none().truncate().max_w(260).font_medium().text_color(t.foreground).child(name))
          .when(Boolean(p.terminal), (el) => {
            const copied = this.copiedTerminal === p.terminal;
            return el.child(
              div()
                .id(`ph-id-${pane}`)
                .flex_none()
                .px(5)
                .h(18)
                .flex()
                .items_center()
                .rounded(4)
                .cursor_pointer()
                .font_family("JetBrains Mono")
                .text_size(10.5)
                .bg(copied ? t.done + "22" : t.raised)
                .text_color(copied ? t.done : t.dim)
                .hover((s) => s.bg(copied ? t.done + "22" : t.hover).text_color(copied ? t.done : t.foreground))
                .tooltip(copied ? `Copied ${p.terminal}` : `Click to copy ${p.terminal}`)
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  this.copyTerminal(p.terminal, cx);
                })
                .child(copied ? "copied" : p.terminal),
            );
          })
          .child(
            div()
              .flex_1()
              .truncate()
              .text_color(isDragging || isSwapTarget ? t.accent : t.dim)
              .child(
                isDragging
                  ? "Arraste para a barra de abas para separar"
                  : isSwapTarget
                    ? "Solte para trocar de lado"
                    : folder(p.cwd),
              ),
          )
          .when(st === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
          .when(st === "blocked", el => el.child(div().flex_none().px(6).h(18).flex().items_center().rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).child("Needs you")))
          .when(st === "done", el => el.child(div().size(7).flex_none().rounded(4).bg(t.done)))
          .when(this.hovered && !isDragging, el => el
            .child(this.button(t, `ph-r-${pane}`, "split-right", tipWithKey("Split right", "pane.split:right"), "pane.split", { direction: "right", pane }))
            .child(this.button(t, `ph-d-${pane}`, "split-down", tipWithKey("Split down", "pane.split:down"), "pane.split", { direction: "down", pane }))
            .child(this.button(t, `ph-z-${pane}`, p.zoomed ? "unzoom" : "zoom", tipWithKey(p.zoomed ? "Unzoom pane" : "Zoom pane", "pane.zoom", "<prefix> z"), "pane.zoom", { pane }))
            .child(this.button(t, `ph-x-${pane}`, "close", tipWithKey("Close pane", "pane.close"), "pane.close", { pane }))),
      );
  }
}
