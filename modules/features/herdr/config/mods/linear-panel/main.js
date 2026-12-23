// Open Linear issues across all workspace teams (e.g. ISepro, ISepro Ideias),
// filterable by team, grouped by state, and linked to spaces/tabs by branch name.
// Issues come from status-bar (shared "hub.linear"); this panel only asks for a refresh.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, panes, shared, setShared, theme, run, props, openOverlay, } from "herdr";
import { published } from "./lib/published.js";
import { openGhTab, openLinearTab } from "./lib/issue-tabs.js";
import { renderSettingsPicker } from "./lib/settings-picker.js";

const TYPE_RANK = { started: 0, unstarted: 1, triage: 2, backlog: 3 };
const PRIORITY = { 1: ["Urgent", "blocked"], 2: ["High", "working"] };

function ago(ms) {
  const m = Math.floor((Date.now() - ms) / 60_000);
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : `${Math.floor(m / 60)}h ago`;
}

// Linear's own branch name, or any branch that carries the identifier (sep-57-…).
export function linkOf(issue, allPanes, allSpaces) {
  const id = issue.identifier.toLowerCase();
  const pane = allPanes.find((p) => p.branch && (p.branch === issue.branchName || p.branch.toLowerCase().includes(id)));
  if (!pane) return null;
  const space = allSpaces.find((s) => s.tabs.some((t) => t.id === pane.tab));
  const tab = space?.tabs.find((t) => t.id === pane.tab);
  return space && tab ? { space, tab, branch: pane.branch } : null;
}

export default class Linear extends View {
  init(_props, cx) {
    this.isPicker = Boolean(props()?.picker);
    this.handle = cx.focus_handle();
    this.optimistic = {};
    if (this.isPicker) return;

    try {
      const saved = localStorage.getItem("folded");
      if (saved !== null) this.folded = new Set(JSON.parse(saved));
      else this.folded = localStorage.getItem("backlog") === "0" ? new Set(["Backlog"]) : new Set();
    } catch { this.folded = new Set(); }
    this.team = localStorage.getItem("team") || "";
    cx.timer.every(60_000, (cx) => cx.notify());
    const l = shared("hub.linear") ?? {};
    if (shared("hub.settings")?.linear?.enabled !== false && (!l.at || l.notConnected) && !l.running && Date.now() - (l.failedAt ?? 0) > 5 * 60_000)
      setShared("hub.linear.request", Date.now());
  }

  notice(t, data) {
    const enabled = shared("hub.settings")?.linear?.enabled !== false;
    const settings = (p) => setShared("hub.settings.update", { patch: p, at: Date.now() });
    const button = (id, label, primary, action) => div().id(id).px(12).py(5).rounded(6).text_size(12).font_medium().border_1()
      .border_color(primary ? t.solid : t.border).bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
      .hover((s) => s.opacity(0.85)).on_click(() => action()).child(label);
    if (!enabled) return v_flex().p(24).gap(10).items_center()
      .child(div().text_color(t.muted).child("Linear is off"))
      .child(button("lin-on", "Turn it on", true, () => settings({ linear: { enabled: true } })));
    if (!data.notConnected) return null;
    return v_flex().p(20).gap(10)
      .child(div().font_semibold().child("Connect Linear to see your tickets"))
      .child(div().text_size(12.5).text_color(t.muted).line_height(1.5).child(
        "Issues are read through the linear CLI. Run `linear auth login --oauth` (or `linear auth login`) in a terminal, then check again."))
      .child(h_flex().gap(8).pt(4)
        .child(button("lin-check", data.running ? "Checking…" : "Check again", true, () => !data.running && setShared("hub.linear.request", Date.now())))
        .child(button("lin-off", "I don't use Linear", false, () => settings({ linear: { enabled: false } }))));
  }

  render() {
    const t = theme();
    if (this.isPicker) return renderSettingsPicker(this, t, {
      key: "linear", name: "Linear", defaults: { enabled: true, everyMin: 10 },
      choices: [{ id: "everyMin", label: "Check every", options: [5, 10, 15, 30].map((m) => ({ id: m, label: `${m}m` })) }],
    });
    const data = published("hub.linear") ?? {};
    const gh = published("hub.github");
    const prs = gh?.prs ?? [];
    const repoPaths = new Map(Object.values(gh?.repos ?? {}).map((r) => [String(r.name || "").toLowerCase(), r.repo]));
    const allPanes = panes(), allSpaces = spaces();
    const allIssues = [...(data.issues ?? [])];
    const teamNames = [...new Set([...(data.teams ?? []), ...allIssues.map((i) => i.team).filter(Boolean)])];
    const activeTeam = teamNames.includes(this.team) ? this.team : (teamNames[0] ?? null);

    const filtered = activeTeam ? allIssues.filter((i) => i.team === activeTeam) : allIssues;
    const issues = filtered.sort((a, b) =>
      (TYPE_RANK[a.stateType] ?? 9) - (TYPE_RANK[b.stateType] ?? 9) || (a.priority || 9) - (b.priority || 9));
    const groups = [];
    for (const i of issues) {
      const g = groups.find((x) => x.name === i.state);
      if (g) g.items.push(i); else groups.push({ name: i.state, type: i.stateType, items: [i] });
    }
    const stop = (_e, cx) => cx.stop_propagation();

    const dot = (status) => status === "working"
      ? div().size(9).rounded(5).border_2().border_color(t.working)
      : div().size(8).rounded(4).bg(status ? t[status] : t.dim);

    const chip = (id, label, count) => {
      const on = activeTeam === id;
      return h_flex().id(`lt-${id}`).h(23).px(8).gap(5).items_center().rounded(12).text_size(11.5).border_1().cursor_pointer()
        .border_color(on ? t.input : t.border).bg(on ? t.selected : t.background).text_color(on ? t.foreground : t.muted)
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.team = id; localStorage.setItem("team", id); cx.notify(); })
        .child(label).child(div().text_color(t.dim).child(String(count)));
    };

    const row = (i) => {
      const link = linkOf(i, allPanes, allSpaces);
      const pr = link && prs.find((p) => p.branch === link.branch);
      const pri = PRIORITY[i.priority];
      const meta = i.assignee || "";
      const linked = i.github?.find((g) => g.kind === "pr" && g.state !== "CLOSED");
      return v_flex().id(`li-${i.identifier}`).w_full().px(14).py(8).gap(4).cursor_pointer().hover((s) => s.bg(t.hover)).on_click(() => openLinearTab(i))
        .child(h_flex().gap(8).items_center()
          .child(div().flex_none().text_size(11).text_color(t.dim).child(i.identifier))
          .child(div().flex_1().min_w(0).truncate().font_medium().child(i.title))
          .when(Boolean(pri), (el) => el.child(div().flex_none().text_size(11).text_color(t[pri[1]]).child(pri[0]))))
        .when(Boolean(link), (el) => el.child(h_flex().id(`li-link-${i.identifier}`).gap(8).items_center().text_size(11.5).text_color(t.muted)
          .hover((s) => s.text_color(t.foreground))
          .on_mouse_down("left", stop)
          .on_click((_e, cx) => { cx.stop_propagation(); run("space.select", { id: link.space.id }); run("tab.select", { id: link.tab.id }); })
          .child(dot(link.tab.status))
          .child(div().flex_1().min_w(0).truncate().child(`${link.space.name} › ${link.tab.name}${link.tab.status ? ` · ${link.tab.status === "blocked" ? "needs you" : link.tab.status}` : ""}`))
          .when(Boolean(pr), (el) => el.child(div().flex_none().text_color(pr.ci === "fail" ? t.blocked : pr.ci === "pass" ? t.done : t.muted)
            .child(`#${pr.number} ${pr.ci === "fail" ? "✗" : pr.ci === "pass" ? "✓" : "⋯"}`)))))
        .when(!link && Boolean(meta || linked), (el) => el.child(h_flex().gap(8).items_center().text_size(11).text_color(t.dim)
          .child(div().flex_1().min_w(0).truncate().child(meta))
          .when(Boolean(linked), (el) => el.child(div().id(`li-pr-${i.identifier}`).flex_none()
            .text_color(linked.state !== "OPEN" ? t.dim : linked.ci === "fail" ? t.blocked : linked.ci === "pass" ? t.done : t.muted)
            .hover((s) => s.text_color(t.foreground))
            .tooltip(`${linked.repoName}#${linked.number} · ${linked.title}`)
            .on_mouse_down("left", stop)
            .on_click((_e, cx) => { cx.stop_propagation(); openGhTab("pr", { ...linked, repo: repoPaths.get(linked.repoName.toLowerCase()) ?? null }); })
            .child(`#${linked.number}${linked.state === "MERGED" ? " merged" : linked.ci === "fail" ? " ✗" : linked.ci === "pass" ? " ✓" : ""}`)))));
    };

    const section = (g) => {
      const folded = this.folded.has(g.name);
      return [
        h_flex().id(`lg-${g.name}`).px(14).py(7).gap(6).items_center().text_size(11.5).cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            if (folded) this.folded.delete(g.name);
            else this.folded.add(g.name);
            localStorage.setItem("folded", JSON.stringify([...this.folded]));
            cx.notify();
          })
          .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(12).flex_none().text_color(t.dim))
          .child(div().font_semibold().text_color(t.foreground).child(g.name))
          .child(div().text_color(t.dim).child(String(g.items.length))),
        ...(folded ? [] : g.items.map(row)),
      ];
    };

    const sync = data.running ? "checking…" : data.at ? ago(data.at) : "";
    const notice = this.notice(t, data);
    const refresh = () => setShared("hub.linear.request", Date.now());

    return v_flex().id("linear-panel").size_full().min_h(0).overflow_hidden().bg(t.chrome).text_color(t.foreground).text_size(13)
      .child(v_flex().flex_none().px(14).pt(10).pb(teamNames.length > 1 ? 8 : 10).gap(8).border_b(1).border_color(t.border)
        .child(h_flex().gap(8).items_center()
          .child(div().font_semibold().child("Linear"))
          .child(div().text_size(11).text_color(t.dim).child(issues.length ? String(issues.length) : ""))
          .child(div().flex_1())
          .child(div().id("linear-refresh").text_size(11).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
            .on_click(() => refresh()).child(sync ? `${sync} · refresh` : "refresh"))
          .child(div().id("linear-settings").size(20).flex_none().flex().items_center().justify_center().rounded(4).cursor_pointer()
            .text_color(t.dim).hover((s) => s.bg(t.raised).text_color(t.foreground))
            .tooltip("Linear settings")
            .on_mouse_down("left", stop)
            .on_click((_e, cx) => {
              cx.stop_propagation();
              openOverlay({ mod: "linear-panel", kind: "popup", width: 252, height: 152, props: { picker: true } });
            })
            .child(svg("mods/workspace-chrome/settings.svg").size(12))))
        .when(teamNames.length > 1, (el) => el.child(h_flex().gap(4).flex_wrap()
          .children(teamNames.map((name) => chip(name, name, allIssues.filter((i) => i.team === name).length))))))
      .when(Boolean(notice), (el) => el.child(notice))
      .when(!notice && Boolean(data.error), (el) => el.child(v_flex().flex_none().px(14).py(8).gap(2).bg(t.raised).border_b(1).border_color(t.border)
        .child(div().text_size(12).text_color(t.blocked).child(`Couldn't read Linear: ${data.error}`))
        .child(div().text_size(11.5).text_color(t.dim).child("Click refresh to try again."))))
      .when(!notice, (el) => el.child(v_flex().id("linear-list").flex_1().min_h(0).overflow_y_scrollbar()
        .children(groups.flatMap(section))
        .when(groups.length === 0, (el) => el.child(div().p(24).text_center().text_color(t.dim)
          .child(data.running ? "Loading issues…" : data.at ? "No open issues" : "Not loaded yet")))));
  }
}
