// Part of the viewer (main.js): the right sidebar and the popups that pick a value for it.

import { svg, div } from "gpui-kit";
import { v_flex, Input, h_flex } from "gpui-base";
import { shared, theme, closeOverlay, openOverlay, props } from "herdr";
import { ghTheme } from "./theme.js";
import { openExternal as openUrl } from "./lib/rich/util.js";
import { openGhTab, openLinearTab } from "./lib/issue-tabs.js";
import { ICON, ghNamedHex, ghPickerViews } from "./format.js";

export const Sidebar = (Base) => class extends Base {
  openSidebarPicker(kind, cx, extraProps = {}) {
    if (kind !== "lock" && kind !== "projectField" && kind !== "subIssueMenu") this.ensureRepoOptions(cx);
    const isPr = this.p?.kind === "pr" || Boolean(this.issue?.pull_request);
    const locked = Boolean(this.sidebar?.locked ?? this.issue?.locked);
    const isScalarField = (kind === "issueField" || kind === "projectField") && extraProps?.field?.kind !== "single_select";
    const width = kind === "subIssueMenu" ? 230 : kind === "createSubIssue" ? 390 : kind === "lock" ? 290 : 304;
    const height = kind === "subIssueMenu" ? 78
      : kind === "createSubIssue" ? 266
      : kind === "lock" ? (locked ? 136 : 210)
      : isScalarField ? 154
      : 352;
    openOverlay({
      mod: "github-view",
      kind: "popup",
      at: "pointer",
      width,
      height,
      props: {
        role: "sidebar-picker",
        viewId: this.viewId,
        kind,
        isPr,
        ...extraProps,
      },
    });
  }

  renderSidebarPickerPopup(cx) {
    shared("hub.ghView.sidebarTick");
    const gh = ghTheme(theme());
    const host = ghPickerViews.get(this.p?.viewId);
    const kind = this.p?.kind;
    const isPr = Boolean(this.p?.isPr);
    const closeMe = () => closeOverlay(this.p?.overlay ?? props()?.overlay);

    if (!host) {
      return v_flex().id("ghsb-pop-empty").size_full().p(14).bg(gh.surface).text_size(12).text_color(gh.fgMuted)
        .child("Panel closed.");
    }

    const q = String(this.pickerQuery || "").trim().toLowerCase();
    const opts = host.repoOptions;
    const sb = host.sidebar;
    const issueAuthor = String(host.issue?.user?.login || "").toLowerCase();

    // Lock / Unlock confirmation floating popup
    if (kind === "lock") {
      const locked = Boolean(sb?.locked ?? host.issue?.locked);
      const lockReasons = [
        ["", "No reason"],
        ["OFF_TOPIC", "Off-topic"],
        ["TOO_HEATED", "Too heated"],
        ["RESOLVED", "Resolved"],
        ["SPAM", "Spam"],
      ];
      return v_flex().id("ghsb-pop-lock").size_full().bg(gh.surface).text_color(gh.fg)
        .track_focus(this.handle)
        .on_key_down((ev, cx2) => {
          if (ev.key === "escape") { closeMe(); cx2.stop_propagation(); }
        })
        .child(h_flex().flex_none().w_full().px(12).py(8).gap(6).items_center()
          .bg(gh.raised).border_b(1).border_color(gh.borderSubtle)
          .child(svg(locked ? ICON.unlock : ICON.lock).size(13).flex_none().text_color(gh.fgMuted))
          .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(gh.fgStrong)
            .child(locked ? "Unlock conversation" : "Lock conversation"))
          .child(div().id("ghsb-pop-lock-x").size(20).rounded(4).flex().items_center().justify_center()
            .cursor_pointer().hover((s) => s.bg(gh.hover)).on_click(() => closeMe())
            .child(svg(ICON.x).size(12).text_color(gh.fgMuted))))
        .child(v_flex().flex_1().w_full().p(12).gap(10)
          .when(!locked, (rEl) => rEl
            .child(div().text_size(11.5).text_color(gh.fgMuted).child("Optionally choose a reason for locking:"))
            .child(h_flex().w_full().gap(5).flex_wrap().children(lockReasons.map(([val, lbl]) => {
              const on = this.lockReason === val;
              return div().id(`ghsb-lr-${val || "none"}`).px(8).py(3).rounded(5).border_1()
                .border_color(on ? gh.accent : gh.border)
                .bg(on ? gh.branchBg : gh.raised)
                .text_size(11.5).font_medium().text_color(on ? gh.link : gh.fgMuted)
                .cursor_pointer().hover((s) => s.bg(gh.hover))
                .on_click((_e, cx2) => { this.lockReason = val; cx2.notify(); })
                .child(lbl);
            }))))
          .when(locked, (uEl) => uEl.child(
            div().text_size(12).line_height(1.4).text_color(gh.fgMuted)
              .child("Everyone will be able to comment on this thread again.")
          ))
          .child(div().flex_1())
          .child(h_flex().w_full().gap(8).items_center().justify_end()
            .child(div().id("ghsb-lock-cancel").px(10).py(5).rounded(5)
              .bg(gh.raised).border_1().border_color(gh.border)
              .text_size(12).font_medium().text_color(gh.fg)
              .cursor_pointer().hover((s) => s.bg(gh.hover))
              .on_click(() => closeMe())
              .child("Cancel"))
            .child(div().id("ghsb-lock-go").px(12).py(5).rounded(5)
              .bg(locked ? gh.openBg : gh.closedBg)
              .text_size(12).font_semibold().text_color("#ffffff")
              .cursor_pointer().hover((s) => s.opacity(0.9))
              .on_click(() => {
                const reason = this.lockReason;
                host.enqueueSidebarAction((hCx) => host.toggleLockConversation(reason, hCx));
                closeMe();
              })
              .child(locked ? "Unlock" : "Lock"))));
    }

    // Editor of one date, number or text field. `p` keeps the ids of the two kinds of field apart.
    const scalarEditor = (p, title, filled, set) => {
      const saveScalar = () => {
        const val = String(this.pickerQuery || "").trim();
        host.enqueueSidebarAction((hCx) => set(val || null, hCx));
        closeMe();
      };
      return v_flex().id(`ghsb-pop-${p}scalar`).size_full().bg(gh.surface).text_color(gh.fg)
        .track_focus(this.handle)
        .on_key_down((ev, cx2) => {
          if (ev.key === "escape") { closeMe(); cx2.stop_propagation(); }
          else if (ev.key === "enter") { saveScalar(); cx2.stop_propagation(); }
        })
        .child(h_flex().flex_none().w_full().px(12).py(8).gap(6).items_center()
          .bg(gh.raised).border_b(1).border_color(gh.borderSubtle)
          .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(gh.fgStrong).child(title))
          .child(div().id(`ghsb-pop-${p}sc-x`).size(20).rounded(4).flex().items_center().justify_center()
            .cursor_pointer().hover((s) => s.bg(gh.hover)).on_click(() => closeMe())
            .child(svg(ICON.x).size(12).text_color(gh.fgMuted))))
        .child(v_flex().flex_1().w_full().p(12).gap(10)
          .child(h_flex().w_full().h(30).px(8).rounded(6).items_center().bg(gh.canvas).border_1().border_color(gh.border)
            .on_mouse_down("left", (_e, cx2) => { try { this.pickerInput.focus(); } catch {} cx2.stop_propagation(); })
            .child(Input.new(this.pickerInput).flex_1().min_w(0).h_full().text_size(12.5).text_color(gh.fg)))
          .child(h_flex().w_full().gap(8).justify_end()
            .when(filled, (el) => el.child(
              div().id(`ghsb-${p}sc-clr`).px(10).h(28).rounded(6).flex().items_center().justify_center()
                .bg(gh.raised).border_1().border_color(gh.border).text_size(12).text_color(gh.fgMuted)
                .cursor_pointer().hover((s) => s.bg(gh.hover))
                .on_click(() => {
                  host.enqueueSidebarAction((hCx) => set(null, hCx));
                  closeMe();
                })
                .child("Clear")
            ))
            .child(div().id(`ghsb-${p}sc-save`).px(12).h(28).rounded(6).flex().items_center().justify_center()
              .bg(gh.openBg).text_size(12).font_semibold().text_color("#ffffff")
              .cursor_pointer().hover((s) => s.opacity(0.9))
              .on_click(() => saveScalar())
              .child("Save"))));
    };

    const pickerFrame = (headerTitle, rows, emptyMsg) =>
      v_flex().id(`ghsb-pop-${kind}`).size_full().min_h(0).bg(gh.surface).text_color(gh.fg)
        .track_focus(this.handle)
        .on_key_down((ev, cx2) => {
          if (ev.key === "escape") { closeMe(); cx2.stop_propagation(); }
        })
        // Header + refresh + close
        .child(h_flex().flex_none().w_full().px(12).py(8).gap(6).items_center()
          .border_b(1).border_color(gh.borderSubtle).bg(gh.raised)
          .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(gh.fgStrong).child(headerTitle))
          .child(div().id(`ghsb-pop-${kind}-ref`).size(22).rounded(4).flex().items_center().justify_center()
            .cursor_pointer().hover((s) => s.bg(gh.hover)).tooltip("Refresh options")
            .text_size(12).text_color(gh.fgMuted)
            .on_click(() => host.enqueueSidebarAction((hCx) => host.ensureRepoOptions(hCx, true)))
            .child("↻"))
          .child(div().id(`ghsb-pop-${kind}-x`).size(22).rounded(4).flex().items_center().justify_center()
            .cursor_pointer().hover((s) => s.bg(gh.hover)).tooltip("Close (Esc)")
            .on_click(() => closeMe())
            .child(svg(ICON.x).size(12).text_color(gh.fgMuted))))
        // Filter input
        .child(div().flex_none().w_full().p(8).border_b(1).border_color(gh.borderSubtle)
          .child(div().w_full().h(28).px(8).rounded(6).bg(gh.canvas).border_1().border_color(gh.border)
            .flex().items_center()
            .on_mouse_down("left", (_e, cx2) => { try { this.pickerInput.focus(); } catch {} cx2.stop_propagation(); })
            .child(Input.new(this.pickerInput).flex_1().min_w(0).h_full().text_size(12).text_color(gh.fg))))
        // Full-height scrollable options list
        .child(
          rows.length > 0
            ? v_flex().id(`ghsb-pop-${kind}-list`).flex_1().min_h(0).w_full().overflow_y_scrollbar().py(4)
                .children(rows)
            : div().flex_1().w_full().px(12).py(16).text_size(12).text_color(gh.fgMuted)
                .child(host.repoOptionsLoading && !opts ? "Loading from GitHub…" : emptyMsg)
        );

    if (kind === "labels") {
      const activeSet = new Set((host.issue?.labels ?? []).map((l) => String(l.name || "").toLowerCase()));
      const list = (opts?.labels ?? [])
        .filter((l) => !q || l.name.toLowerCase().includes(q) || l.description.toLowerCase().includes(q))
        .sort((a, b) => Number(activeSet.has(b.name.toLowerCase())) - Number(activeSet.has(a.name.toLowerCase())));
      const rows = list.map((l, idx) => {
        const selected = activeSet.has(l.name.toLowerCase());
        const busy = host.pickerBusy.has(`lbl:${l.name.toLowerCase()}`);
        const hex = l.color && /^[0-9a-f]{6}$/i.test(l.color) ? `#${l.color}` : gh.fgMuted;
        return h_flex().id(`ghsb-pkl-${idx}`).flex_none().w_full().px(12).py(7).gap(8).items_start()
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .when(busy, (el) => el.opacity(0.55))
          .on_click(() => host.enqueueSidebarAction((hCx) => host.toggleLabel(l, hCx)))
          .child(div().flex_none().w(14).pt(2).when(selected, (c) => c.child(svg(ICON.check).size(12).text_color(gh.fgStrong))))
          .child(div().flex_none().mt(3).size(11).rounded(6).bg(hex))
          .child(v_flex().flex_1().min_w(0).gap(1)
            .child(div().truncate().text_size(12.5).font_semibold().text_color(gh.fgStrong).child(l.name))
            .when(Boolean(l.description), (d) => d.child(div().truncate().text_size(11).text_color(gh.fgMuted).child(l.description))));
      });
      return pickerFrame("Apply labels to this thread", rows, q ? "No matching labels" : "No labels in repository");
    }

    if (kind === "assignees") {
      const activeSet = new Set((sb?.assignees ?? []).map((a) => a.login.toLowerCase()));
      const list = (opts?.users ?? [])
        .filter((u) => !q || u.login.toLowerCase().includes(q) || u.name.toLowerCase().includes(q))
        .sort((a, b) => Number(activeSet.has(b.login.toLowerCase())) - Number(activeSet.has(a.login.toLowerCase())));
      const rows = list.map((u, idx) => {
        const selected = activeSet.has(u.login.toLowerCase());
        const busy = host.pickerBusy.has(`asg:${u.login.toLowerCase()}`);
        return h_flex().id(`ghsb-pka-${idx}`).flex_none().w_full().px(12).py(7).gap(8).items_center()
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .when(busy, (el) => el.opacity(0.55))
          .on_click(() => host.enqueueSidebarAction((hCx) => host.toggleAssignee(u, hCx)))
          .child(div().flex_none().w(14).when(selected, (c) => c.child(svg(ICON.check).size(12).text_color(gh.fgStrong))))
          .child(host.renderAvatar(u.login, u.avatarUrl, gh, 20))
          .child(v_flex().flex_1().min_w(0).gap(0.5)
            .child(div().truncate().text_size(12.5).font_semibold().text_color(gh.fgStrong).child(u.login))
            .when(Boolean(u.name && u.name !== u.login), (n) => n.child(div().truncate().text_size(11).text_color(gh.fgMuted).child(u.name))));
      });
      return pickerFrame("Assign up to 10 people", rows, q ? "No matching users" : "No assignable users");
    }

    if (kind === "reviewers") {
      const revByLogin = new Map((sb?.reviewers ?? []).filter((r) => !r.isTeam).map((r) => [r.login.toLowerCase(), r]));
      const list = (opts?.users ?? [])
        .filter((u) => u.login.toLowerCase() !== issueAuthor)
        .filter((u) => !q || u.login.toLowerCase().includes(q) || u.name.toLowerCase().includes(q))
        .sort((a, b) => Number(revByLogin.has(b.login.toLowerCase())) - Number(revByLogin.has(a.login.toLowerCase())));
      const rows = list.map((u, idx) => {
        const rev = revByLogin.get(u.login.toLowerCase());
        const isPending = rev?.state === "PENDING";
        const busy = host.pickerBusy.has(`rev:${u.login.toLowerCase()}`);
        return h_flex().id(`ghsb-pkr-${idx}`).flex_none().w_full().px(12).py(7).gap(8).items_center()
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .when(busy, (el) => el.opacity(0.55))
          .on_click(() => host.enqueueSidebarAction((hCx) => host.toggleReviewer(u, hCx)))
          .child(div().flex_none().w(14).when(isPending, (c) => c.child(svg(ICON.check).size(12).text_color(gh.fgStrong))))
          .child(host.renderAvatar(u.login, u.avatarUrl, gh, 20))
          .child(v_flex().flex_1().min_w(0).gap(0.5)
            .child(div().truncate().text_size(12.5).font_semibold().text_color(gh.fgStrong).child(u.login))
            .when(Boolean(u.name && u.name !== u.login), (n) => n.child(div().truncate().text_size(11).text_color(gh.fgMuted).child(u.name))))
          .when(Boolean(rev && !isPending), (el) => el.child(
            div().flex_none().text_size(10.5).text_color(gh.fgMuted).child("Re-request")
          ));
      });
      return pickerFrame("Request reviewers", rows, q ? "No matching reviewers" : "No eligible reviewers");
    }

    if (kind === "projects") {
      const activeSet = new Set((sb?.projects ?? []).map((p) => p.projectId));
      const list = (opts?.projects ?? [])
        .filter((p) => !q || p.title.toLowerCase().includes(q))
        .sort((a, b) => Number(activeSet.has(b.id)) - Number(activeSet.has(a.id)));
      const rows = list.map((p, idx) => {
        const selected = activeSet.has(p.id);
        const busy = host.pickerBusy.has(`prj:${p.id}`);
        return h_flex().id(`ghsb-pkp-${idx}`).flex_none().w_full().px(12).py(7).gap(8).items_center()
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .when(busy, (el) => el.opacity(0.55))
          .on_click(() => host.enqueueSidebarAction((hCx) => host.toggleProject(p, hCx)))
          .child(div().flex_none().w(14).when(selected, (c) => c.child(svg(ICON.check).size(12).text_color(gh.fgStrong))))
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(gh.fgStrong).child(p.title));
      });
      return pickerFrame("Projects", rows, q ? "No matching projects" : "No open projects");
    }

    if (kind === "milestone") {
      const activeNum = sb?.milestone?.number || 0;
      const list = (opts?.milestones ?? []).filter((m) => !q || m.title.toLowerCase().includes(q));
      const rows = [];
      if (activeNum && !q) {
        rows.push(
          h_flex().id("ghsb-pkm-clear").flex_none().w_full().px(12).py(7).gap(8).items_center()
            .border_b(1).border_color(gh.borderSubtle)
            .cursor_pointer().hover((s) => s.bg(gh.hover))
            .on_click(() => {
              host.enqueueSidebarAction((hCx) => host.selectMilestone(null, hCx));
              closeMe();
            })
            .child(div().flex_none().w(14).child(svg(ICON.x).size(12).text_color(gh.fgMuted)))
            .child(div().text_size(12).text_color(gh.fgMuted).child("Clear milestone"))
        );
      }
      list.forEach((m, idx) => {
        const selected = m.number === activeNum;
        rows.push(
          h_flex().id(`ghsb-pkm-${idx}`).flex_none().w_full().px(12).py(7).gap(8).items_center()
            .cursor_pointer().hover((s) => s.bg(gh.hover))
            .on_click(() => {
              host.enqueueSidebarAction((hCx) => host.selectMilestone(m, hCx));
              closeMe();
            })
            .child(div().flex_none().w(14).when(selected, (c) => c.child(svg(ICON.check).size(12).text_color(gh.fgStrong))))
            .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(gh.fgStrong).child(m.title))
            .child(div().flex_none().text_size(11).text_color(gh.fgMuted).child(`${Math.round(m.progress)}%`))
        );
      });
      return pickerFrame("Set milestone", rows, q ? "No matching milestones" : "No open milestones");
    }

    if (kind === "development") {
      const existing = isPr ? (sb?.closingIssues ?? []) : (sb?.linkedPrs ?? []);
      const linkedNums = new Set(existing.map((x) => `${x.repoName}#${x.number}`));
      const poolMap = new Map();
      for (const x of existing) if (x.id) poolMap.set(`${x.repoName}#${x.number}`, x);
      for (const x of (isPr ? (opts?.issues ?? []) : (opts?.prs ?? []))) {
        const k = `${x.repoName}#${x.number}`;
        if (!poolMap.has(k)) poolMap.set(k, x);
      }
      const list = [...poolMap.values()]
        .filter((x) => !q || String(x.number).includes(q) || x.title.toLowerCase().includes(q))
        .sort((a, b) => Number(linkedNums.has(`${b.repoName}#${b.number}`)) - Number(linkedNums.has(`${a.repoName}#${a.number}`)));
      const rows = list.map((item, idx) => {
        const selected = linkedNums.has(`${item.repoName}#${item.number}`);
        const busy = host.pickerBusy.has(`dev:${item.id}`);
        const icon = isPr
          ? (item.state === "CLOSED" ? ICON.issueClosed : ICON.issueOpen)
          : (item.isDraft ? ICON.prDraft : item.state === "MERGED" ? ICON.prMerged : item.state === "CLOSED" ? ICON.prClosed : ICON.prOpen);
        const color = isPr
          ? (item.state === "CLOSED" ? gh.mergedIcon : gh.openIcon)
          : (item.isDraft ? gh.draftIcon : item.state === "MERGED" ? gh.mergedIcon : item.state === "CLOSED" ? gh.closedIcon : gh.openIcon);
        return h_flex().id(`ghsb-pkd-${idx}`).flex_none().w_full().px(12).py(7).gap(7).items_start()
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .when(busy, (el) => el.opacity(0.55))
          .on_click(() => host.enqueueSidebarAction((hCx) => host.toggleDevelopmentLink(item, isPr, hCx)))
          .child(div().flex_none().w(14).pt(1).when(selected, (c) => c.child(svg(ICON.check).size(12).text_color(gh.fgStrong))))
          .child(div().flex_none().pt(1).child(svg(icon).size(13.5).text_color(color)))
          .child(v_flex().flex_1().min_w(0).gap(1)
            .child(div().truncate().text_size(12.5).font_semibold().text_color(gh.fgStrong).child(item.title))
            .child(div().text_size(11).text_color(gh.fgMuted).child(`#${item.number}`)));
      });
      return pickerFrame(isPr ? "Link an issue" : "Link a pull request", rows, q ? "No matches" : (isPr ? "No open issues" : "No open pull requests"));
    }

    if (kind === "issueType") {
      const curId = sb?.issueType?.id || "";
      const list = (opts?.issueTypes ?? []).filter((t) => !q || t.name.toLowerCase().includes(q) || (t.description || "").toLowerCase().includes(q));
      const busy = host.pickerBusy.has("issueType");
      const rows = list.map((it, idx) => {
        const selected = it.id === curId;
        const hex = ghNamedHex(it.color, gh.isLight);
        return h_flex().id(`ghsb-pktype-${idx}`).flex_none().w_full().px(12).py(7).gap(8).items_start()
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .when(busy, (el) => el.opacity(0.55))
          .on_click(() => {
            host.enqueueSidebarAction((hCx) => host.setIssueType(it, hCx));
            closeMe();
          })
          .child(div().flex_none().w(14).pt(2).when(selected, (c) => c.child(svg(ICON.check).size(12).text_color(gh.fgStrong))))
          .child(v_flex().flex_1().min_w(0).gap(2)
            .child(div().self_start().px(8).py(1).rounded(12).border_1()
              .bg(hex ? `${hex}22` : gh.raised).border_color(hex ? `${hex}88` : gh.border)
              .text_size(11.5).font_semibold().text_color(hex ?? gh.fg)
              .child(it.name))
            .when(Boolean(it.description), (d) => d.child(div().truncate().text_size(11).text_color(gh.fgMuted).child(it.description))));
      });
      if (curId && !q) {
        rows.unshift(
          h_flex().id("ghsb-pktype-clear").flex_none().w_full().px(12).py(7).gap(8).items_center()
            .border_b(1).border_color(gh.borderSubtle).cursor_pointer().hover((s) => s.bg(gh.hover))
            .on_click(() => {
              host.enqueueSidebarAction((hCx) => host.setIssueType(null, hCx));
              closeMe();
            })
            .child(svg(ICON.x).size(12).text_color(gh.fgMuted))
            .child(div().text_size(12).text_color(gh.fgMuted).child("Clear type"))
        );
      }
      return pickerFrame("Change type", rows, q ? "No matching types" : "No issue types available");
    }

    if (kind === "fields") {
      const curMap = new Map((sb?.issueFields ?? []).map((f) => [f.id, f]));
      const defs = (opts?.issueFields ?? []).length ? opts.issueFields : (sb?.issueFields ?? []);
      const list = defs.filter((f) => !q || f.name.toLowerCase().includes(q));
      const rows = list.map((f, idx) => {
        const cur = curMap.get(f.id) ?? null;
        const merged = cur ? { ...f, ...cur, options: f.options ?? cur.options } : f;
        const hex = cur?.kind === "single_select" ? ghNamedHex(cur.color, gh.isLight) : null;
        return h_flex().id(`ghsb-pkf-${idx}`).flex_none().w_full().px(12).py(8).gap(8).items_center()
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .on_click(() => {
            closeMe();
            host.enqueueSidebarAction((hCx) => host.openSidebarPicker("issueField", hCx, { field: merged }));
          })
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(gh.fgStrong).child(f.name))
          .when(Boolean(cur?.value) && cur.kind === "single_select", (el) => el.child(
            div().flex_none().px(7).py(1).rounded(12).border_1()
              .bg(hex ? `${hex}22` : gh.raised).border_color(hex ? `${hex}88` : gh.border)
              .text_size(11).font_medium().text_color(hex ?? gh.fg).child(cur.value)
          ))
          .when(Boolean(cur?.value) && cur.kind !== "single_select", (el) => el.child(
            div().flex_none().text_size(11.5).text_color(gh.fgMuted).child(cur.value)
          ))
          .when(!cur?.value, (el) => el.child(
            div().flex_none().text_size(11).text_color(gh.fgSubtle).child("Unset")
          ));
      });
      return pickerFrame("Edit fields", rows, q ? "No matching fields" : "No issue fields configured");
    }

    if (kind === "issueField") {
      const fProp = this.p?.field;
      const liveDef = (opts?.issueFields ?? []).find((x) => x.id === fProp?.id) ?? fProp;
      const liveVal = (sb?.issueFields ?? []).find((x) => x.id === fProp?.id) ?? null;
      const field = liveDef ? { ...liveDef, ...(liveVal ?? {}), options: liveDef.options ?? liveVal?.options ?? fProp?.options ?? [] } : null;
      if (!field) return div();
      const busy = host.pickerBusy.has(`ifld:${field.id}`);

      if (field.kind === "single_select") {
        const curOptId = liveVal?.optionId || "";
        const list = (field.options ?? []).filter((o) => !q || o.name.toLowerCase().includes(q));
        const rows = list.map((o, idx) => {
          const selected = o.id === curOptId;
          const hex = ghNamedHex(o.color, gh.isLight);
          return h_flex().id(`ghsb-pkfo-${idx}`).flex_none().w_full().px(12).py(7).gap(8).items_center()
            .cursor_pointer().hover((s) => s.bg(gh.hover))
            .when(busy, (el) => el.opacity(0.55))
            .on_click(() => {
              host.enqueueSidebarAction((hCx) => host.setIssueField(field, selected ? null : o, hCx));
              closeMe();
            })
            .child(div().flex_none().w(14).when(selected, (c) => c.child(svg(ICON.check).size(12).text_color(gh.fgStrong))))
            .child(div().px(8).py(1).rounded(12).border_1()
              .bg(hex ? `${hex}22` : gh.raised).border_color(hex ? `${hex}88` : gh.border)
              .text_size(11.5).font_semibold().text_color(hex ?? gh.fg)
              .child(o.name));
        });
        if (curOptId && !q) {
          rows.unshift(
            h_flex().id("ghsb-pkfo-clear").flex_none().w_full().px(12).py(7).gap(8).items_center()
              .border_b(1).border_color(gh.borderSubtle).cursor_pointer().hover((s) => s.bg(gh.hover))
              .on_click(() => {
                host.enqueueSidebarAction((hCx) => host.setIssueField(field, null, hCx));
                closeMe();
              })
              .child(svg(ICON.x).size(12).text_color(gh.fgMuted))
              .child(div().text_size(12).text_color(gh.fgMuted).child(`Clear ${field.name}`))
          );
        }
        return pickerFrame(`Set ${field.name}`, rows, "No options");
      }

      return scalarEditor("", `Edit ${field.name}`, Boolean(liveVal?.value), (val, hCx) => host.setIssueField(field, val, hCx));
    }

    if (kind === "projectField") {
      const pItem = this.p?.projectItem;
      const fld = this.p?.field;
      if (!pItem || !fld) return div();
      const liveProj = (sb?.projects ?? []).find((x) => x.id === pItem.id) ?? pItem;
      const liveFld = liveProj.statusField?.id === fld.id
        ? liveProj.statusField
        : (liveProj.extraFields ?? []).find((x) => x.id === fld.id) ?? fld;
      const busy = host.pickerBusy.has(`pfld:${liveProj.id}:${liveFld.id}`);

      if (liveFld.kind === "single_select") {
        const curOptId = liveFld.optionId || "";
        const list = (liveFld.options ?? []).filter((o) => !q || o.name.toLowerCase().includes(q));
        const rows = list.map((o, idx) => {
          const selected = o.id === curOptId;
          const hex = ghNamedHex(o.color, gh.isLight);
          return h_flex().id(`ghsb-pkpf-${idx}`).flex_none().w_full().px(12).py(8).gap(9).items_center()
            .cursor_pointer().hover((s) => s.bg(gh.hover))
            .when(busy, (el) => el.opacity(0.55))
            .on_click(() => {
              host.enqueueSidebarAction((hCx) => host.setProjectField(liveProj, liveFld, o, hCx));
              closeMe();
            })
            .child(div().flex_none().size(12).rounded(6).border_2().border_color(hex ?? gh.fgMuted)
              .when(selected, (c) => c.bg(hex ?? gh.accent)))
            .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_medium().text_color(gh.fgStrong).child(o.name))
            .when(selected, (c) => c.child(svg(ICON.check).size(12).flex_none().text_color(gh.fgStrong)));
        });
        if (curOptId && !q) {
          rows.unshift(
            h_flex().id("ghsb-pkpf-clear").flex_none().w_full().px(12).py(7).gap(8).items_center()
              .border_b(1).border_color(gh.borderSubtle).cursor_pointer().hover((s) => s.bg(gh.hover))
              .on_click(() => {
                host.enqueueSidebarAction((hCx) => host.setProjectField(liveProj, liveFld, null, hCx));
                closeMe();
              })
              .child(svg(ICON.x).size(12).text_color(gh.fgMuted))
              .child(div().text_size(12).text_color(gh.fgMuted).child(`Clear ${liveFld.name}`))
          );
        }
        return pickerFrame(`Select ${liveFld.name.toLowerCase()}`, rows, "No options");
      }

      return scalarEditor("p", `${liveProj.title} · ${liveFld.name}`, Boolean(liveFld.value), (val, hCx) => host.setProjectField(liveProj, liveFld, val, hCx));
    }

    if (kind === "subIssueMenu") {
      return v_flex().id("ghsb-pop-subm").size_full().p(5).gap(2).bg(gh.surface).text_color(gh.fg)
        .track_focus(this.handle)
        .on_key_down((ev, cx2) => {
          if (ev.key === "escape") { closeMe(); cx2.stop_propagation(); }
        })
        .child(h_flex().id("ghsb-subm-create").h(32).px(10).gap(8).rounded(6).items_center()
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .on_click(() => {
            closeMe();
            host.enqueueSidebarAction((hCx) => host.openSidebarPicker("createSubIssue", hCx));
          })
          .child(svg(ICON.plusCircle).size(14).flex_none().text_color(gh.fgMuted))
          .child(div().flex_1().text_size(12.5).font_medium().text_color(gh.fgStrong).child("Create sub-issue")))
        .child(h_flex().id("ghsb-subm-add").h(32).px(10).gap(8).rounded(6).items_center()
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .on_click(() => {
            closeMe();
            host.enqueueSidebarAction((hCx) => host.openSidebarPicker("addSubIssue", hCx));
          })
          .child(svg(ICON.issueOpen).size(14).flex_none().text_color(gh.fgMuted))
          .child(div().flex_1().text_size(12.5).font_medium().text_color(gh.fgStrong).child("Add existing issue")));
    }

    if (kind === "createSubIssue") {
      const types = opts?.issueTypes ?? [];
      const titleVal = String(this.pickerQuery || "").trim();
      const busy = host.pickerBusy.has("subcreate");
      const submit = () => {
        if (!titleVal || busy) return;
        const bodyVal = this.subBodyQuery || "";
        const typeId = this.subTypeId || "";
        host.enqueueSidebarAction((hCx) => host.createSubIssue(titleVal, bodyVal, typeId, hCx));
        closeMe();
      };
      return v_flex().id("ghsb-pop-csub").size_full().bg(gh.surface).text_color(gh.fg)
        .track_focus(this.handle)
        .on_key_down((ev, cx2) => {
          if (ev.key === "escape") { closeMe(); cx2.stop_propagation(); }
          else if (ev.key === "enter") { submit(); cx2.stop_propagation(); }
        })
        .child(h_flex().flex_none().w_full().px(12).py(8).gap(6).items_center()
          .bg(gh.raised).border_b(1).border_color(gh.borderSubtle)
          .child(svg(ICON.plusCircle).size(13).flex_none().text_color(gh.fgMuted))
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(gh.fgStrong)
            .child(`Create sub-issue for #${host.p?.number ?? ""}`))
          .child(div().id("ghsb-csub-x").size(20).rounded(4).flex().items_center().justify_center()
            .cursor_pointer().hover((s) => s.bg(gh.hover)).on_click(() => closeMe())
            .child(svg(ICON.x).size(12).text_color(gh.fgMuted))))
        .child(v_flex().flex_1().w_full().p(12).gap(10)
          .child(v_flex().w_full().gap(4)
            .child(div().text_size(11.5).font_semibold().text_color(gh.fgMuted).child("Title"))
            .child(h_flex().w_full().h(30).px(8).rounded(6).items_center().bg(gh.canvas).border_1().border_color(gh.border)
              .on_mouse_down("left", (_e, cx2) => { try { this.pickerInput.focus(); } catch {} cx2.stop_propagation(); })
              .child(Input.new(this.pickerInput).flex_1().min_w(0).h_full().text_size(12.5).text_color(gh.fg))))
          .when(Boolean(this.subBodyInput), (el) => el.child(
            v_flex().w_full().gap(4)
              .child(div().text_size(11.5).font_semibold().text_color(gh.fgMuted).child("Description"))
              .child(h_flex().w_full().h(30).px(8).rounded(6).items_center().bg(gh.canvas).border_1().border_color(gh.border)
                .on_mouse_down("left", (_e, cx2) => { try { this.subBodyInput.focus(); } catch {} cx2.stop_propagation(); })
                .child(Input.new(this.subBodyInput).flex_1().min_w(0).h_full().text_size(12).text_color(gh.fg)))
          ))
          .when(types.length > 0, (el) => el.child(
            v_flex().w_full().gap(5)
              .child(div().text_size(11.5).font_semibold().text_color(gh.fgMuted).child("Type (optional)"))
              .child(h_flex().w_full().gap(6).flex_wrap().children(types.map((it, idx) => {
                const on = this.subTypeId === it.id;
                const hex = ghNamedHex(it.color, gh.isLight);
                return div().id(`ghsb-csub-t-${idx}`).px(8).py(1.5).rounded(12).border_1()
                  .bg(on ? (hex ? `${hex}38` : gh.hover) : (hex ? `${hex}14` : gh.raised))
                  .border_color(on ? (hex ?? gh.accent) : (hex ? `${hex}66` : gh.border))
                  .text_size(11.5).font_semibold().text_color(hex ?? gh.fg)
                  .cursor_pointer().hover((s) => s.opacity(0.9))
                  .on_click((_e, cx2) => { this.subTypeId = on ? "" : it.id; cx2.notify(); })
                  .child(it.name);
              })))
          ))
          .child(div().flex_1())
          .child(h_flex().w_full().gap(8).justify_end()
            .child(div().id("ghsb-csub-cancel").px(10).h(28).rounded(6).flex().items_center().justify_center()
              .bg(gh.raised).border_1().border_color(gh.border).text_size(12).text_color(gh.fg)
              .cursor_pointer().hover((s) => s.bg(gh.hover))
              .on_click(() => closeMe())
              .child("Cancel"))
            .child(div().id("ghsb-csub-go").px(12).h(28).rounded(6).flex().items_center().justify_center()
              .bg(titleVal ? gh.openBg : gh.raised)
              .border_1().border_color(titleVal ? gh.openBg : gh.border)
              .text_size(12).font_semibold().text_color(titleVal ? "#ffffff" : gh.fgSubtle)
              .when(Boolean(titleVal) && !busy, (b) => b.cursor_pointer().hover((s) => s.opacity(0.9)).on_click(() => submit()))
              .child(busy ? "Creating…" : "Create sub-issue"))));
    }

    if (kind === "addSubIssue") {
      const selfNum = Number(host.p?.number || 0);
      const linkedIds = new Set((host.subIssues ?? []).map((s) => s.id));
      const linkedNums = new Set((host.subIssues ?? []).map((s) => s.number));
      const list = (opts?.issues ?? [])
        .filter((it) => it.number !== selfNum)
        .filter((it) => !q || String(it.number).includes(q) || it.title.toLowerCase().includes(q))
        .sort((a, b) => Number(linkedIds.has(b.id) || linkedNums.has(b.number)) - Number(linkedIds.has(a.id) || linkedNums.has(a.number)));
      const rows = list.map((it, idx) => {
        const linked = linkedIds.has(it.id) || linkedNums.has(it.number);
        const busy = host.pickerBusy.has(`subadd:${it.id}`) || host.pickerBusy.has(`subrm:${it.id}`);
        const closed = it.state === "CLOSED";
        return h_flex().id(`ghsb-pkas-${idx}`).flex_none().w_full().px(12).py(7).gap(7).items_start()
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .when(busy, (el) => el.opacity(0.55))
          .on_click(() => {
            host.enqueueSidebarAction((hCx) => (linked ? host.removeSubIssue(it, hCx) : host.addExistingSubIssue(it, hCx)));
            closeMe();
          })
          .child(div().flex_none().w(14).pt(1).when(linked, (c) => c.child(svg(ICON.check).size(12).text_color(gh.fgStrong))))
          .child(div().flex_none().pt(1).child(svg(closed ? ICON.issueClosed : ICON.issueOpen).size(13.5).text_color(closed ? gh.mergedIcon : gh.openIcon)))
          .child(v_flex().flex_1().min_w(0).gap(1)
            .child(div().truncate().text_size(12.5).font_semibold().text_color(gh.fgStrong).child(it.title))
            .child(div().text_size(11).text_color(gh.fgMuted).child(`#${it.number}`)));
      });
      return pickerFrame("Add existing sub-issue", rows, q ? "No matching issues" : "No open issues available");
    }

    return div();
  }

  renderSidebar(isPr, gh, mono, cx, stacked = false) {
    const sb = this.sidebar;
    const url = this.issue?.html_url || this.p?.url || "";
    const labels = this.issue?.labels ?? [];
    const issueAuthor = this.issue?.user?.login ?? "";
    const reviewers = sb?.reviewers ?? [];
    const suggested = sb?.suggestedReviewers ?? [];
    const assignees = sb?.assignees ?? (this.issue?.assignees ?? []).map((a) => ({ login: a.login, avatarUrl: a.avatar_url || "" }));
    const issueType = sb?.issueType ?? null;
    const issueFields = sb?.issueFields ?? [];
    const showFieldsSection = !isPr && (issueFields.length > 0 || (this.repoOptions?.issueFields?.length ?? 0) > 0);
    const projects = sb?.projects ?? [];
    const milestone = sb?.milestone ?? null;
    const closingIssues = sb?.closingIssues ?? [];
    const linkedPrs = sb?.linkedPrs ?? [];
    const linkedBranches = sb?.linkedBranches ?? [];
    const participants = sb?.participants ?? (issueAuthor ? [{ login: issueAuthor, avatarUrl: this.issue?.user?.avatar_url || "" }] : []);
    const participantsTotal = sb?.participantsTotal || participants.length;
    const locked = Boolean(sb?.locked ?? this.issue?.locked);
    const lockReason = sb?.activeLockReason || this.issue?.active_lock_reason || "";
    const subState = sb?.viewerSubscription || "";
    const isSubscribed = subState === "SUBSCRIBED";
    const isAuthorViewer = Boolean(this.viewerLogin && issueAuthor && this.viewerLogin.toLowerCase() === issueAuthor.toLowerCase());
    const lockBusy = this.pickerBusy.has("lock");

    const section = (id, title, bodyEl, opts = {}) => {
      const { first = false, last = false, rightEl = null, pickerKind = null } = opts;
      return v_flex().id(`ghsb-${id}`).flex_none().w_full()
        .pt(first ? 0 : 14).pb(last ? 0 : 14).gap(8)
        .when(!last, (el) => el.border_b(1).border_color(gh.borderMuted))
        .child(h_flex().id(`ghsb-${id}-hdr`).w_full().items_center().justify_between().gap(8)
          .when(Boolean(pickerKind), (el) => el.cursor_pointer().on_click((_e, cx2) => this.openSidebarPicker(pickerKind, cx2)))
          .child(div().text_size(12).font_semibold().text_color(gh.fgMuted)
            .when(Boolean(pickerKind), (el) => el.hover((s) => s.text_color(gh.link)))
            .child(title))
          .when(Boolean(rightEl), (el) => el.child(rightEl))
          .when(!rightEl && Boolean(pickerKind), (el) => el.child(
            div().id(`ghsb-${id}-gear`).size(20).rounded(4).flex().items_center().justify_center()
              .hover((s) => s.bg(gh.hover))
              .tooltip(`Edit ${title.toLowerCase()}`)
              .child(svg(ICON.gear).size(14).text_color(gh.fgMuted))
          )))
        .child(bodyEl);
    };

    const labelPill = (l, key) => {
      const hex = l.color && /^[0-9a-f]{6}$/i.test(l.color) ? `#${l.color}` : null;
      const el = key ? div().id(key) : div();
      return el.px(8).py(1.5).rounded(12).text_size(11.5).font_medium()
        .bg(hex ? `${hex}26` : gh.raised).border_1().border_color(hex ? `${hex}66` : gh.border).text_color(hex ?? gh.fgMuted)
        .child(l.name);
    };

    const reviewStateIcon = (st) => {
      if (st === "APPROVED") return div().flex_none().tooltip("Approved").child(svg(ICON.check).size(14).text_color(gh.addFg));
      if (st === "CHANGES_REQUESTED") return div().flex_none().tooltip("Changes requested").child(svg(ICON.x).size(14).text_color(gh.delFg));
      if (st === "PENDING") return div().flex_none().size(8).rounded(4).bg(gh.warnFg).tooltip("Awaiting requested review");
      return div().flex_none().tooltip("Commented").child(svg(ICON.discussion).size(13).text_color(gh.fgMuted));
    };

    const userRow = (id, u, rightEl = null) =>
      h_flex().id(id).w_full().gap(8).items_center()
        .child(h_flex().flex_1().min_w(0).gap(8).items_center()
          .when(!u.isTeam, (el) => el.cursor_pointer().on_click(() => openUrl(`https://github.com/${u.login}`)))
          .child(this.renderAvatar(u.login, u.avatarUrl, gh, 20))
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(gh.fgStrong)
            .when(!u.isTeam, (el) => el.hover((s) => s.text_color(gh.link)))
            .child(u.login)))
        .when(Boolean(rightEl), (el) => el.child(rightEl));

    const devItemIcon = (item, kind) => {
      if (kind === "issue") {
        const closed = item.state === "CLOSED";
        return svg(closed ? ICON.issueClosed : ICON.issueOpen).size(15).flex_none()
          .text_color(closed ? gh.mergedIcon : gh.openIcon);
      }
      const icon = item.isDraft ? ICON.prDraft : item.state === "MERGED" ? ICON.prMerged : item.state === "CLOSED" ? ICON.prClosed : ICON.prOpen;
      const color = item.isDraft ? gh.draftIcon : item.state === "MERGED" ? gh.mergedIcon : item.state === "CLOSED" ? gh.closedIcon : gh.openIcon;
      return svg(icon).size(15).flex_none().text_color(color);
    };

    const openLinkedItem = (kind, item) => {
      openGhTab(kind, {
        repo: item.repoName === this.p?.repoName ? this.p?.repo : null,
        repoName: item.repoName,
        number: item.number,
        title: item.title,
        url: item.url,
      });
    };

    const subReason = isSubscribed
      ? (isAuthorViewer
          ? "You're receiving notifications because you authored the thread."
          : "You're receiving notifications because you're subscribed to this thread.")
      : "You're not receiving notifications from this thread.";

    return v_flex().id("gh-sidebar")
      .when(!stacked, (el) => el.w(280).flex_none())
      .when(stacked, (el) => el.w_full().pt(16).mt(8).border_t(1).border_color(gh.borderMuted))
      // 1. Reviewers (PRs only)
      .when(isPr, (el) => el.child(section("reviewers", "Reviewers",
        v_flex().w_full().gap(8)
          .when(reviewers.length > 0, (rEl) => rEl.child(
            v_flex().w_full().gap(7).children(reviewers.map((r, ri) =>
              userRow(`ghsb-rev-${ri}`, r, reviewStateIcon(r.state))
            ))
          ))
          .when(suggested.length > 0, (sEl) => sEl.child(
            v_flex().w_full().gap(6).when(reviewers.length > 0, (x) => x.pt(4))
              .child(div().text_size(11.5).text_color(gh.fgMuted).child("Suggestions"))
              .children(suggested.slice(0, 5).map((sug, si) => {
                const busy = this.requestingReviewers.has(sug.login);
                return userRow(`ghsb-sug-${si}`, sug,
                  div().id(`ghsb-req-${si}`).flex_none().text_size(12).font_medium()
                    .text_color(busy ? gh.fgMuted : gh.link)
                    .when(!busy, (b) => b.cursor_pointer().hover((s) => s.underline())
                      .on_click((_e, cx2) => this.requestSuggestedReviewer(sug, cx2)))
                    .child(busy ? "Requesting…" : "Request")
                );
              }))
          ))
          .when(reviewers.length === 0 && suggested.length === 0, (empty) => empty.child(
            div().text_size(12).text_color(gh.fgMuted).child("No reviews")
          )),
        { first: true, pickerKind: "reviewers" }
      )))
      // 2. Assignees
      .child(section("assignees", "Assignees",
        assignees.length > 0
          ? v_flex().w_full().gap(7).children(assignees.map((a, ai) => userRow(`ghsb-asg-${ai}`, a)))
          : h_flex().gap(0).items_center().text_size(12).text_color(gh.fgMuted)
              .child(div().child(this.viewerLogin ? "No one—" : "No one assigned"))
              .when(Boolean(this.viewerLogin), (el) => el.child(
                div().id("ghsb-assign-self").cursor_pointer().text_color(gh.fgMuted)
                  .hover((s) => s.text_color(gh.link).underline())
                  .on_click((_e, cx2) => this.toggleAssignee({ login: this.viewerLogin, avatarUrl: "" }, cx2))
                  .child("assign yourself")
              )),
        { first: !isPr, pickerKind: "assignees" }
      ))
      // 3. Labels
      .child(section("labels", "Labels",
        labels.length > 0
          ? h_flex().w_full().gap(6).flex_wrap().children(labels.map((l, li) => labelPill(l, `ghsb-lbl-${li}`)))
          : div().text_size(12).text_color(gh.fgMuted).child("None yet"),
        { pickerKind: "labels" }
      ))
      // 3b. Type (GitHub Issue Types — Issues only)
      .when(!isPr, (el) => {
        const typeHex = issueType ? ghNamedHex(issueType.color, gh.isLight) : null;
        return el.child(section("type", "Type",
          issueType
            ? h_flex().w_full().items_center().child(
                div().id("ghsb-type-pill").px(9).py(2).rounded(12).border_1()
                  .bg(typeHex ? `${typeHex}22` : gh.raised)
                  .border_color(typeHex ? `${typeHex}88` : gh.border)
                  .text_size(12).font_semibold().text_color(typeHex ?? gh.fg)
                  .cursor_pointer().hover((s) => s.opacity(0.85))
                  .on_click((_e, cx2) => this.openSidebarPicker("issueType", cx2))
                  .child(issueType.name)
              )
            : div().text_size(12).text_color(gh.fgMuted).child("No type"),
          { pickerKind: "issueType" }
        ));
      })
      // 3c. Fields (GitHub Issue Fields — Issues only)
      .when(showFieldsSection, (el) => el.child(section("fields", "Fields",
        issueFields.length > 0
          ? v_flex().w_full().gap(9).children(issueFields.map((fld, fi) => {
              const hex = fld.kind === "single_select" ? ghNamedHex(fld.color, gh.isLight) : null;
              return h_flex().id(`ghsb-fld-${fi}`).w_full().gap(8).items_center()
                .cursor_pointer().rounded(5)
                .hover((s) => s.bg(gh.surface))
                .on_click((_e, cx2) => this.openSidebarPicker("issueField", cx2, { field: fld }))
                .child(div().w(104).flex_none().truncate().text_size(12).text_color(gh.fgMuted).child(fld.name))
                .child(h_flex().flex_1().min_w(0).items_center()
                  .when(fld.kind === "single_select", (x) => x.child(
                    div().px(9).py(1.5).rounded(12).border_1()
                      .bg(hex ? `${hex}22` : gh.raised)
                      .border_color(hex ? `${hex}88` : gh.border)
                      .text_size(11.5).font_semibold().text_color(hex ?? gh.fg)
                      .child(fld.value)
                  ))
                  .when(fld.kind !== "single_select", (x) => x.child(
                    div().truncate().text_size(12.5).text_color(gh.fgStrong).child(fld.value)
                  )));
            }))
          : div().text_size(12).text_color(gh.fgMuted).child("No fields set"),
        { pickerKind: "fields" }
      )))
      // 4. Projects
      .child(section("projects", "Projects",
        projects.length > 0
          ? v_flex().w_full().gap(8).children(projects.map((pr, pi) => {
              const sf = pr.statusField;
              const statusHex = sf?.value ? ghNamedHex(sf.color, gh.isLight) : null;
              const extra = pr.extraFields ?? [];
              const expanded = this.expandedProjects.has(pr.id);
              const prjKey = `prj:${pr.id}`;
              const prjExtraBody = extra.length > 0 ? this.wrapCollapsible(prjKey, expanded, () =>
                v_flex().w_full().p(6).gap(2).border_t(1).border_color(gh.borderSubtle).bg(gh.canvas)
                  .children(extra.map((ef, ei) => {
                    const efHex = ef.kind === "single_select" && ef.value ? ghNamedHex(ef.color, gh.isLight) : null;
                    const editable = (ef.kind === "single_select" && (ef.options?.length ?? 0) > 0)
                      || ef.kind === "number" || ef.kind === "date" || ef.kind === "text";
                    const placeholder = ef.kind === "single_select" ? "Choose an option"
                      : ef.kind === "number" ? "Enter number…"
                      : ef.kind === "date" ? "Enter date…"
                      : ef.kind === "text" ? "Enter text…"
                      : "—";
                    return h_flex().id(`ghsb-prj-ef-${pi}-${ei}`).w_full().px(6).py(6).gap(8).items_center().rounded(5)
                      .when(editable, (x) => x.cursor_pointer().hover((s) => s.bg(gh.surface))
                        .on_click((_e, cx2) => this.openSidebarPicker("projectField", cx2, { projectItem: pr, field: ef })))
                      .child(div().w(78).flex_none().truncate().text_size(12).text_color(gh.fgMuted).child(ef.name))
                      .child(h_flex().flex_1().min_w(0).items_center()
                        .when(ef.kind === "single_select" && Boolean(ef.value), (x) => x.child(
                          div().px(8).py(1).rounded(12).border_1()
                            .bg(efHex ? `${efHex}22` : gh.raised).border_color(efHex ? `${efHex}88` : gh.border)
                            .text_size(11.5).font_semibold().text_color(efHex ?? gh.fg).child(ef.value)
                        ))
                        .when(!(ef.kind === "single_select" && Boolean(ef.value)), (x) => x.child(
                          div().truncate().text_size(12).text_color(ef.value ? gh.fgStrong : gh.fgSubtle).child(ef.value || placeholder)
                        )));
                  })), extra.length * 34 + 14) : null;
              return v_flex().id(`ghsb-prj-${pi}`).w_full().rounded(6).overflow_hidden()
                .bg(gh.canvas).border_1().border_color(gh.borderMuted)
                // Top row: table icon + project title
                .child(h_flex().id(`ghsb-prj-hdr-${pi}`).w_full().px(10).py(8).gap(8).items_center()
                  .when(Boolean(pr.url), (x) => x.cursor_pointer().hover((s) => s.bg(gh.surface)).on_click(() => openUrl(pr.url)))
                  .child(svg(ICON.table).size(14).flex_none().text_color(gh.fgMuted))
                  .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(gh.fgStrong).child(pr.title)))
                // Status row (interactive pill + expand chevron for additional project fields)
                .when(Boolean(sf) || extra.length > 0, (el) => el.child(
                  h_flex().id(`ghsb-prj-st-${pi}`).w_full().px(10).pb(9).pt(1).gap(8).items_center()
                    .when(Boolean(sf), (sEl) => sEl
                      .child(div().w(74).flex_none().text_size(12).text_color(gh.fgMuted).child(sf.name))
                      .child(h_flex().id(`ghsb-prj-stbtn-${pi}`).px(9).py(1.5).gap(5).items_center().rounded(12).border_1()
                        .bg(statusHex ? `${statusHex}22` : gh.raised)
                        .border_color(statusHex ? `${statusHex}88` : gh.border)
                        .cursor_pointer().hover((s) => s.opacity(0.85))
                        .tooltip(`Change ${sf.name}`)
                        .on_click((_e, cx2) => this.openSidebarPicker("projectField", cx2, { projectItem: pr, field: sf }))
                        .child(div().text_size(11.5).font_semibold().text_color(statusHex ?? gh.fgMuted).child(sf.value || "No status"))
                        .child(svg(ICON.chevronDown).size(10).flex_none().text_color(statusHex ?? gh.fgMuted))))
                    .child(div().flex_1())
                    .when(extra.length > 0, (exEl) => exEl.child(
                      div().id(`ghsb-prj-exp-${pi}`).size(22).rounded(4).flex().items_center().justify_center()
                        .cursor_pointer().hover((s) => s.bg(gh.hover))
                        .tooltip(expanded ? "Hide project fields" : "Show project fields")
                        .on_click((_e, cx2) => this.toggleCollapsible(prjKey, expanded, (v) => {
                          if (v) this.expandedProjects.add(pr.id);
                          else this.expandedProjects.delete(pr.id);
                        }, cx2))
                        .child(svg(expanded ? ICON.chevronUp : ICON.chevronDown).size(12).text_color(gh.fgMuted))
                    ))
                ))
                // Expanded custom ProjectV2 fields (smooth slide animation)
                .when(Boolean(prjExtraBody), (el) => el.child(prjExtraBody));
            }))
          : div().text_size(12).text_color(gh.fgMuted).child("None yet"),
        { pickerKind: "projects" }
      ))
      // 5. Milestone
      .child(section("milestone", "Milestone",
        milestone
          ? v_flex().w_full().gap(6)
              .child(div().w_full().h(6).rounded(3).bg(gh.raised).overflow_hidden()
                .child(div().h_full().w(`${Math.max(0, Math.min(100, Math.round(milestone.progress)))}%`).bg(gh.openBg)))
              .child(div().id("ghsb-ms-link").text_size(12.5).font_semibold().text_color(gh.fgStrong)
                .when(Boolean(milestone.url), (x) => x.cursor_pointer().hover((s) => s.text_color(gh.link).underline()).on_click(() => openUrl(milestone.url)))
                .child(milestone.title))
          : div().text_size(12).text_color(gh.fgMuted).child("No milestone"),
        { pickerKind: "milestone" }
      ))
      // 6. Development
      .child(section("development", "Development",
        isPr
          ? v_flex().w_full().gap(8)
              .child(div().w_full().text_size(12).line_height(1.4).text_color(gh.fgMuted)
                .child("Successfully merging this pull request may close these issues."))
              .when(closingIssues.length > 0, (list) => list.child(
                v_flex().w_full().gap(6).children(closingIssues.map((ci, idx) =>
                  h_flex().id(`ghsb-dev-i-${idx}`).w_full().gap(7).items_start().cursor_pointer()
                    .tooltip(`${ci.repoName}#${ci.number}`)
                    .on_click(() => openLinkedItem("issue", ci))
                    .child(div().pt(1).flex_none().child(devItemIcon(ci, "issue")))
                    .child(div().flex_1().min_w(0).text_size(12.5).font_semibold().line_height(1.35).text_color(gh.fgStrong)
                      .hover((s) => s.text_color(gh.link).underline())
                      .child(ci.title))
                ))
              ))
              .when(closingIssues.length === 0, (empty) => empty.child(
                div().text_size(12).text_color(gh.fgMuted).child("None yet")
              ))
          : v_flex().w_full().gap(7)
              .when(linkedPrs.length > 0, (list) => list.child(
                v_flex().w_full().gap(6).children(linkedPrs.map((lp, idx) =>
                  h_flex().id(`ghsb-dev-p-${idx}`).w_full().gap(7).items_start().cursor_pointer()
                    .tooltip(`${lp.repoName}#${lp.number}`)
                    .on_click(() => openLinkedItem("pr", lp))
                    .child(div().pt(1).flex_none().child(devItemIcon(lp, "pr")))
                    .child(div().flex_1().min_w(0).text_size(12.5).font_semibold().line_height(1.35).text_color(gh.fgStrong)
                      .hover((s) => s.text_color(gh.link).underline())
                      .child(lp.title))
                ))
              ))
              .when(linkedBranches.length > 0, (list) => list.child(
                v_flex().w_full().gap(5).children(linkedBranches.map((br, idx) =>
                  h_flex().id(`ghsb-dev-b-${idx}`).w_full().gap(6).items_center()
                    .child(svg(ICON.gitBranch).size(13).flex_none().text_color(gh.fgMuted))
                    .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(11.5).text_color(gh.fg).child(br))
                ))
              ))
              .when(linkedPrs.length === 0 && linkedBranches.length === 0, (empty) => empty.child(
                div().text_size(12).text_color(gh.fgMuted).child("No branches or pull requests")
              )),
        { pickerKind: "development" }
      ))
      .when(this.linearIssues.length > 0, (el) => el.child(section("linear", "Linear",
        v_flex().w_full().gap(6).children(this.linearIssues.map((li) =>
          h_flex().id(`ghsb-lin-${li.identifier}`).w_full().gap(7).items_start().cursor_pointer()
            .tooltip(`${li.identifier} · ${li.state}`)
            .on_click(() => openLinearTab(li))
            .child(div().flex_none().text_size(11.5).line_height(1.45).text_color(gh.fgMuted).child(li.identifier))
            .child(div().flex_1().min_w(0).text_size(12.5).font_semibold().line_height(1.35).text_color(gh.fgStrong)
              .hover((s) => s.text_color(gh.link).underline())
              .child(li.title))
        ))
      )))
      // 7. Notifications
      .child(section("notifications", "Notifications",
        v_flex().w_full().gap(8)
          .child(h_flex().id("ghsb-sub-btn").w_full().h(30).px(12).gap(6).items_center().justify_center().rounded(6)
            .bg(gh.raised).border_1().border_color(gh.border)
            .text_size(12.5).font_semibold().text_color(gh.fgStrong)
            .when(Boolean(sb?.nodeId) && sb?.viewerCanSubscribe !== false && !this.subToggling, (b) =>
              b.cursor_pointer().hover((s) => s.bg(gh.hover)).on_click((_e, cx2) => this.toggleSubscription(cx2))
            )
            .when(this.subToggling, (b) => b.opacity(0.6))
            .child(svg(isSubscribed ? ICON.bellSlash : ICON.bell).size(14).text_color(gh.fgMuted))
            .child(this.subToggling ? "Updating…" : isSubscribed ? "Unsubscribe" : "Subscribe"))
          .child(div().w_full().text_size(11.5).line_height(1.4).text_color(gh.fgMuted).child(subReason)),
        {
          rightEl: url
            ? div().id("ghsb-notif-custom").text_size(11.5).text_color(gh.fgMuted)
                .cursor_pointer().hover((s) => s.text_color(gh.link))
                .on_click(() => openUrl(url))
                .child("Customize")
            : null,
        }
      ))
      // 8. Participants
      .child(section("participants", `${participantsTotal} participant${participantsTotal === 1 ? "" : "s"}`,
        h_flex().w_full().gap(6).flex_wrap().items_center().children(
          participants.slice(0, 24).map((u, idx) =>
            div().id(`ghsb-part-${idx}`).cursor_pointer().tooltip(u.login)
              .on_click(() => openUrl(`https://github.com/${u.login}`))
              .child(this.renderAvatar(u.login, u.avatarUrl, gh, 26))
          )
        )
      ))
      // 9. Lock conversation footer (opens floating confirm popup)
      .child(v_flex().id("ghsb-lock-wrap").flex_none().w_full().pt(14).gap(6)
        .child(h_flex().id("ghsb-lock").gap(7).items_center()
          .when(Boolean(sb?.nodeId) && !lockBusy, (x) => x.cursor_pointer().on_click((_e, cx2) => this.openSidebarPicker("lock", cx2)))
          .when(lockBusy, (x) => x.opacity(0.6))
          .child(svg(locked ? ICON.unlock : ICON.lock).size(14).flex_none().text_color(gh.fgMuted))
          .child(div().text_size(12.5).font_semibold().text_color(gh.fgStrong)
            .hover((s) => s.text_color(gh.link))
            .child(lockBusy ? "Updating…" : locked ? "Unlock conversation" : "Lock conversation")))
        .when(locked && Boolean(lockReason), (el) => el.child(
          div().text_size(11.5).text_color(gh.fgMuted).child(`Locked as ${String(lockReason).toLowerCase().replace(/_/g, " ")}`)
        )));
  }
};
