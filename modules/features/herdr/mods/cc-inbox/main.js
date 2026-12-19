// One ranked list of what needs you: blocked and finished agents, failed CI, review requests.
// Agents come live from Herdr; GitHub and screen snippets from cc-status via shared state.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { agents, spaces, panes, shared, setShared, theme, run, exec, knownAgents } from "herdr";

const ghTabs = globalThis[Symbol.for("herdr.ghTabs.v1")] ??= new Map();

function openPrTab(item) {
  const space = spaces().find((s) => s.active);
  const spaceTabs = space?.tabs ?? [];
  const repoName = item.repoName || item.repo || "";
  const tabKey = `${space?.id ?? ""}:${repoName}:pr:${item.number}`;
  const existingId = ghTabs.get(tabKey);
  if (existingId && spaceTabs.some((t) => t.id === existingId)) {
    run("tab.select", { id: existingId });
    return;
  }
  const name = `#${item.number} · ${String(item.title || "").slice(0, 22)}`;
  const allPanes = panes();
  const byName = spaceTabs.find((t) => t.name === name && allPanes.some((p) => p.tab === t.id && p.mod === "cc-gh-view"));
  if (byName) {
    ghTabs.set(tabKey, byName.id);
    run("tab.select", { id: byName.id });
    return;
  }
  run("tab.new", {
    name,
    space: space?.id,
    mod: "cc-gh-view",
    props: { kind: "pr", repo: item.repoPath || null, repoName, number: item.number, title: item.title, url: item.url },
  });
}

const FILTERS = [
  { id: "all", label: "All" },
  { id: "agents", label: "Agents" },
  { id: "github", label: "GitHub" },
];
const SECTIONS = ["NEEDS YOU NOW", "REVIEW"];

function since(ms) {
  if (!ms) return "";
  const m = Math.floor((Date.now() - ms) / 60_000);
  return m < 1 ? "<1m" : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
}

const openUrl = (url) => url && exec("xdg-open", [url]);
// Finished agents you dismissed: address -> the finish it was for, so the next finish shows again. cc-rail's count reads it too.
const finish = (a) => a.since ?? a.seq;
const dismissed = (a) => shared("cc.inbox.dismissed")?.[a.address] === finish(a);
function dismiss(address) {
  const kept = agents().filter((a) => a.status === "done" && (a.address === address || dismissed(a)));
  setShared("cc.inbox.dismissed", Object.fromEntries(kept.map((a) => [a.address, finish(a)])));
}

export default class Inbox extends View {
  init(_props, cx) {
    this.claude = ["claude"];
    cx.timer.every(60_000, (cx) => cx.notify());
    cx.spawn(async () => {
      const found = (await knownAgents().catch(() => [])).find((a) => a.key === "claude");
      if (found?.run?.length) this.claude = found.run;
    });
  }

  get filter() {
    const f = shared("cc.inbox.filter") ?? "all";
    return FILTERS.some((x) => x.id === f) ? f : "all";
  }

  fixCi(p) {
    const failed = p.failed?.[0];
    run("tab.new", { space: p.space, name: `fix CI #${p.number}`, folder: p.repo, argv: this.claude, task: `/fix-ci ${failed?.url ?? p.url}` });
  }

  items() {
    const tabs = new Map(spaces().flatMap((s) => s.tabs.map((t) => [t.id, t])));
    const snippets = shared("cc.snippets") ?? {};
    const gh = shared("cc.github") ?? {};
    const out = [];
    for (const a of agents()) {
      const focus = () => run("agent.focus", { terminal: a.address });
      const time = tabs.get(a.tab)?.changed_at;
      if (a.status === "blocked") {
        out.push({ key: `a-${a.address}`, group: "agents", section: 0, kind: "AGENT", tone: "blocked", time, open: focus,
          title: `${a.space_name} · ${a.tab_name}`, body: snippets[a.address] || "Waiting for you", actions: [] });
      } else if (a.status === "done" && !dismissed(a)) {
        out.push({ key: `a-${a.address}`, group: "agents", section: 1, kind: "DONE", tone: "done", time, open: focus, dismiss: () => dismiss(a.address),
          title: `${a.space_name} · ${a.tab_name} finished`, body: a.title || a.program?.name || "", actions: [] });
      }
    }
    for (const p of gh.prs ?? []) {
      if (p.ci !== "fail") continue;
      out.push({ key: `ci-${p.url}`, group: "github", section: 1, kind: "CI", tone: "blocked", open: () => openPrTab({ ...p, repoPath: p.repo }),
        title: `#${p.number} failed: ${p.failed.map((f) => f.name).slice(0, 2).join(", ")}`, body: `${p.repoName || p.spaceName} · ${p.title}`,
        actions: [{ label: "Fix CI", primary: true, run: () => this.fixCi(p) }, { label: "Logs", run: () => openUrl(p.failed[0]?.url ?? p.url) }] });
    }
    for (const r of gh.reviews ?? []) {
      out.push({ key: `rv-${r.url}`, group: "github", section: 1, kind: "PR", tone: "accent", open: () => openPrTab({ ...r, repoName: r.repo }),
        title: `Review requested: #${r.number}`, body: `${r.repo} · ${r.title}${r.author ? ` · ${r.author}` : ""}`, actions: [] });
    }
    return out;
  }

  render() {
    const t = theme();
    const all = this.items();
    const filter = this.filter;
    const st = shared("cc.settings") ?? {};
    const stop = (_e, cx) => cx.stop_propagation();

    const chip = (f) => {
      const n = f.id === "all" ? all.length : all.filter((i) => i.group === f.id).length;
      const on = filter === f.id;
      return h_flex().id(`f-${f.id}`).h(24).px(9).gap(5).items_center().rounded(12).text_size(11.5).border_1()
        .border_color(on ? t.input : t.border).bg(on ? t.selected : t.background).text_color(on ? t.foreground : t.muted)
        .hover((s) => s.bg(t.hover))
        .on_click(() => setShared("cc.inbox.filter", f.id))
        .child(f.label).child(div().text_color(t.dim).child(String(n)));
    };

    const button = (a, key) => div().id(key).px(9).py(3).rounded(5).text_size(11.5).font_medium().border_1()
      .border_color(a.primary ? t.solid : t.border).bg(a.primary ? t.solid : t.raised).text_color(a.primary ? t.solid_foreground : t.foreground)
      .hover((s) => s.opacity(0.85)).on_mouse_down("left", stop)
      .on_click((_e, cx) => { cx.stop_propagation(); a.run(); cx.notify(); }).child(a.label);

    const row = (i) => h_flex().id(i.key).w_full().px(14).py(9).gap(10).items_start().border_b(1).border_color(t.border)
      .hover((s) => s.bg(t.hover)).on_click(() => i.open())
      .child(div().w(50).flex_none().mt(1).py(2).rounded(4).bg(t.raised).text_color(t[i.tone] ?? t.muted).text_size(10).font_semibold().text_center().child(i.kind))
      .child(v_flex().flex_1().min_w(0).gap(3)
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).truncate().font_medium().child(i.title))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(since(i.time)))
          .when(Boolean(i.dismiss), (el) => el.child(div().id(`${i.key}-x`).flex_none().p(3).rounded(4).text_color(t.dim).hover((s) => s.bg(t.raised).text_color(t.foreground))
            .tooltip("Dismiss").accessibility_label(`Dismiss ${i.title}`).on_mouse_down("left", stop)
            .on_click((_e, cx) => { cx.stop_propagation(); i.dismiss(); })
            .child(svg("mods/pane/close.svg").size(11)))))
        .when(Boolean(i.body), (el) => el.child(div().text_size(12).text_color(t.muted).child(i.body)))
        .when(i.actions.length > 0, (el) => el.child(h_flex().mt(4).gap(6).flex_wrap().children(i.actions.map((a, n) => button(a, `${i.key}-b${n}`))))));

    const heading = (name) => div().px(14).pt(10).pb(4).text_size(11).font_medium().text_color(t.dim).child(name);
    const shown = filter === "all" ? all : all.filter((i) => i.group === filter);
    const body = SECTIONS.flatMap((name, s) => {
      const rows = shown.filter((i) => i.section === s);
      return rows.length ? [heading(name), ...rows.map(row)] : [];
    });

    return v_flex().id("cc-inbox").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      .child(v_flex().flex_none().px(14).pt(10).pb(8).gap(8).border_b(1).border_color(t.border)
        .child(h_flex().gap(8).items_center()
          .child(div().font_semibold().child("Inbox"))
          .child(div().text_size(11).text_color(t.dim).child(`${all.length} open`)))
        .child(h_flex().gap(4).flex_wrap().children(FILTERS.map(chip))))
      .child(v_flex().id("cc-inbox-list").flex_1().min_h(0).overflow_y_scrollbar()
        .children(body)
        .when(body.length === 0, (el) => el.child(v_flex().p(24).gap(4).items_center()
          .child(div().text_color(t.muted).child("Nothing needs you"))
          .child(div().text_size(11.5).text_color(t.dim).child(`Agents update live; GitHub every ${st.github?.everyMin ?? 3} minutes`)))));
  }
}
