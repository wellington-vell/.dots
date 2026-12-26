// Part of the space list (main.js): how it looks when the sidebar is down to its rail.

import { svg, div } from "gpui-kit";
import { v_flex, h_flex, HoverCard } from "gpui-base";
import { machines, window, run } from "herdr";
import { published } from "./lib/published.js";
import { peek } from "./lib/peek.js";
import { toggleSidebar } from "./lib/layout-feed.js";
import { shortcuts } from "./lib/shortcuts.js";
import { wheelStep } from "./lib/wheel-step.js";
import { getSpaceAppearance, getAutoIcons, renderSpaceMark } from "./icons.js";
import { recordTooltip, kidStatus, RAIL_SAYS, duration, pinKey, prLook, spacePullRequest, agentProgramIcon, sameAgentOver, shortAddress } from "./look.js";

const STACK_RANK = { blocked: 4, working: 3, done: 2, idle: 1 };
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function isPRLinkClick(event) {
  return window()?.platform === "macos"
    ? Boolean(event?.modifiers?.platform)
    : Boolean(event?.modifiers?.control || event?.modifiers?.platform);
}

export const Rail = (Base) => class extends Base {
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
      .tooltip(`${titleText} (${a.address}) · ${statusText}${whereMachine}`)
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
        else peek(target);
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
          .when(Boolean(a.address), (el) => el.child(
            this.agentIdBadge(t, `rail-hc-ag-id-${a.address}`, a.address, {
              label: shortAddress(a.address),
              name: ctx.termNameByAddr.get(a.address) ?? null,
              compact: true,
            }),
          ))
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
        const subLabel = k.name || k.template || k.program?.name || k.address;
        const showSubAddr = !isRecord && Boolean(k.address) && subLabel !== k.address;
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
              else peek(target);
              cx.notify();
            })
            .children(s.lines.map((l) => div().self_start().mt(-4).w(9).h(16).mr(4).flex_none()
              .when(Boolean(l), (el) => el.border_l(1.5).border_color(t.input))
              .when(l === "└" || l === "├", (el) => el.border_b(1.5).rounded_bl(6))))
            .when(Boolean(subPic), (el) => el.child(div().mr(6).child(subPic)))
            .child(div().flex_1().min_w(0).truncate().text_color(on ? t.foreground : t.muted).child(subLabel))
            .when(showSubAddr, (el) => el.child(
              this.agentIdBadge(t, `rail-hc-sub-id-${k.address}`, k.address, {
                label: shortAddress(k.address),
                name: k.name || null,
                compact: true,
              }).ml(4).mr(2),
            ))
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
};
