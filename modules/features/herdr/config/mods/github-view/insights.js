// Full-tab GitHub Insights dashboard powered by the local SQLite/FTS5 cache + git log.
// Built as a self-contained view mounted by github-view when props.kind === "insights".

import { div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { theme, settings, checking, spaces, run, knownAgents, closeOverlay } from "herdr";
import { ghTheme } from "./theme.js";
import { ago, openExternal as openUrl } from "./lib/rich/util.js";
import { published } from "./lib/published.js";
import { openGhTab } from "./lib/issue-tabs.js";
import { copyWithFeedback } from "./lib/rich/blocks.js";
import { ghCacheInsights, ghCacheInsightsReport, ghCacheSync } from "./lib/gh-cache.js";

const ICON = {
  prOpen: "assets/octicons/git-pull-request.svg",
  prMerged: "assets/octicons/git-merge.svg",
  issueOpen: "assets/octicons/issue-opened.svg",
  issueClosed: "assets/octicons/issue-closed.svg",
  commit: "assets/octicons/git-commit.svg",
  person: "assets/octicons/person.svg",
  tag: "assets/octicons/tag.svg",
  alert: "assets/octicons/alert.svg",
  check: "assets/octicons/check.svg",
  table: "assets/octicons/table.svg",
  external: "assets/octicons/link-external.svg",
  diff: "assets/octicons/file-diff.svg",
  discussion: "assets/octicons/comment-discussion.svg",
  bulb: "assets/octicons/light-bulb.svg",
  stack: "assets/octicons/stack.svg",
};

const PERIODS = [
  { days: 7, label: "7d" },
  { days: 14, label: "14d" },
  { days: 30, label: "30d" },
  { days: 90, label: "90d" },
  { days: 0, label: "All" },
];

const SECTIONS = [
  { id: "pulse", label: "Pulse", icon: ICON.bulb },
  { id: "contributors", label: "Contributors", icon: ICON.person },
  { id: "velocity", label: "Velocity & Code", icon: ICON.commit },
  { id: "health", label: "Health", icon: ICON.alert },
];

const SERIES = [
  { key: "prsMerged", label: "PRs Merged", colorKey: "mergedIcon" },
  { key: "issuesClosed", label: "Issues Closed", colorKey: "openIcon" },
  { key: "issuesOpened", label: "Issues Opened", colorKey: "warnFg" },
  { key: "commits", label: "Commits", colorKey: "accent" },
];

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function fmtNum(n) {
  return Number(n || 0).toLocaleString("en-US");
}

function fmtCompact(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 10_000) return `${(v / 1_000).toFixed(1)}k`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(v);
}

function fmtHours(h) {
  if (h == null || !Number.isFinite(Number(h))) return "—";
  const v = Number(h);
  if (v < 1) return `${Math.max(1, Math.round(v * 60))}m`;
  if (v < 48) return `${v.toFixed(1)}h`;
  return `${(v / 24).toFixed(1)}d`;
}

function fmtDelta(cur, prev, invertGood = false) {
  if (prev == null || prev === 0) {
    if (!cur) return { text: "—", tone: "muted" };
    return { text: `+${fmtNum(cur)}`, tone: invertGood ? "del" : "add" };
  }
  const diff = cur - prev;
  const pct = Math.round((diff / prev) * 100);
  if (diff === 0) return { text: "0%", tone: "muted" };
  const sign = diff > 0 ? "+" : "";
  const good = invertGood ? diff < 0 : diff > 0;
  return { text: `${sign}${pct}%`, tone: good ? "add" : "del" };
}

export class InsightsView {
  init(initialProps, cx) {
    this.p = initialProps ?? {};
    this.handle = cx.focus_handle();
    if (this.p?.overlay) this.handle.focus();
    this.scroll = ScrollHandle.new();
    this.width = 960;
    this.days = 30;
    this.section = "pulse";
    this.chartMetric = "prsMerged";
    this.filterAuthor = "";
    this.filterLabel = "";
    this.claude = ["claude"];
    this.loading = false;
    this.syncing = false;
    this.error = null;
    this.data = null;
    this.seq = 0;
    this.lastHubAt = published("hub.github")?.at ?? 0;

    if (!checking()) {
      this.load(cx);
      cx.spawn(async () => {
        const found = (await knownAgents().catch(() => [])).find((a) => a.key === "claude");
        if (found?.run?.length) this.claude = found.run;
      });
    }
  }

  close() {
    try { this.scroll?.release(); } catch {}
  }

  load(cx, opts = {}) {
    const slug = this.p?.repoName;
    if (!slug || checking()) return;
    const seq = ++this.seq;
    this.loading = !this.data || Boolean(opts.showSpinner);
    this.error = null;
    cx.notify();

    cx.spawn(async (cx2) => {
      try {
        const res = await ghCacheInsights(slug, {
          days: this.days,
          author: this.filterAuthor || undefined,
          label: this.filterLabel || undefined,
          cwd: this.p?.repo || undefined,
        });
        if (this.seq !== seq) return;
        if (!res?.ok) {
          this.error = String(res?.error || "Failed to load local insights");
        } else if (res.notInitialized) {
          this.error = "Local cache not initialized yet — click Sync now.";
        } else {
          this.data = res;
          this.error = null;
        }
      } catch (e) {
        if (this.seq === seq) this.error = String(e?.message ?? e).slice(0, 140);
      } finally {
        if (this.seq === seq) {
          this.loading = false;
          cx2.notify();
        }
      }
    });
  }

  syncNow(cx) {
    const slug = this.p?.repoName;
    if (!slug || this.syncing || checking()) return;
    this.syncing = true;
    this.error = null;
    cx.notify();

    cx.spawn(async (cx2) => {
      try {
        const res = await ghCacheSync(slug, { mode: "incremental", cwd: this.p?.repo || undefined });
        if (!res?.ok) this.error = String(res?.error || "Sync failed");
      } catch (e) {
        this.error = String(e?.message ?? e).slice(0, 140);
      } finally {
        this.syncing = false;
        this.load(cx2);
      }
    });
  }

  copyReport(cx) {
    const slug = this.p?.repoName;
    if (!slug || this.reporting || checking()) return;
    this.reporting = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx2) => {
      try {
        const report = await ghCacheInsightsReport(slug, {
          days: this.days,
          author: this.filterAuthor || undefined,
          label: this.filterLabel || undefined,
          cwd: this.p?.repo || undefined,
        });
        copyWithFeedback(this, "report", report, cx2);
      } catch (e) {
        this.error = `Couldn't write the report: ${String(e?.message ?? e).slice(0, 140)}`;
      } finally {
        this.reporting = false;
        cx2.notify();
      }
    });
  }

  setDays(days, cx) {
    if (this.days === days) return;
    this.days = days;
    this.load(cx);
  }

  toggleAuthorFilter(author, cx) {
    const next = String(author || "");
    this.filterAuthor = this.filterAuthor.toLowerCase() === next.toLowerCase() ? "" : next;
    this.load(cx);
  }

  toggleLabelFilter(label, cx) {
    const next = String(label || "");
    this.filterLabel = this.filterLabel.toLowerCase() === next.toLowerCase() ? "" : next;
    this.load(cx);
  }

  clearFilters(cx) {
    if (!this.filterAuthor && !this.filterLabel) return;
    this.filterAuthor = "";
    this.filterLabel = "";
    this.load(cx);
  }

  fixCi(pr) {
    const space = spaces().find((s) => s.active);
    const failedUrl = pr.failed?.[0]?.url ?? (pr.url ? `${pr.url}/checks` : "");
    if (this.p?.overlay) closeOverlay(this.p.overlay);
    run("tab.new", {
      space: space?.id,
      name: `fix CI #${pr.number}`,
      folder: this.p?.repo || space?.folder,
      argv: this.claude,
      task: `/fix-ci ${failedUrl}`,
    });
  }

  openItem(item) {
    if (!item?.number) return;
    openGhTab(item.kind || "issue", {
      ...item,
      repo: this.p?.repo || null,
      repoName: this.p?.repoName || "",
      url: item.url || `https://github.com/${this.p?.repoName}/${item.kind === "pr" ? "pull" : "issues"}/${item.number}`,
    });
  }

  render(cx) {
    const gh = ghTheme(theme());
    const mono = settings().font_family ?? "JetBrains Mono";
    const slug = this.p?.repoName || "";

    // Silently refresh insights when background status-bar finishes a new sync/backfill.
    const hubAt = published("hub.github")?.at ?? 0;
    if (hubAt > this.lastHubAt && !this.loading && !checking()) {
      this.lastHubAt = hubAt;
      cx.timer.after(50, (cx2) => this.load(cx2));
    }

    const wide = this.width >= 900;
    const maxW = Math.min(Math.max(420, this.width - 48), 1180);

    const toneColor = (tone) =>
      tone === "add" ? gh.addFg : tone === "del" ? gh.delFg : tone === "warn" ? gh.warnFg : gh.fgMuted;

    const card = (id, title, subtitle, body, rightSlot = null) =>
      v_flex().id(id).w_full().rounded(8).border_1().border_color(gh.border).bg(gh.surface).overflow_hidden()
        .child(h_flex().px(14).py(10).gap(8).items_center().border_b(1).border_color(gh.borderMuted)
          .child(v_flex().flex_1().min_w(0).gap(1)
            .child(div().text_size(13).font_semibold().text_color(gh.fgStrong).child(title))
            .when(Boolean(subtitle), (el) => el.child(div().text_size(11).text_color(gh.fgMuted).child(subtitle))))
          .when(Boolean(rightSlot), (el) => el.child(rightSlot)))
        .child(v_flex().p(14).gap(10).child(body));

    const kpiCard = (id, label, value, sub, delta = null, accentColor = null) =>
      v_flex().id(id).flex_1().min_w(150).p(13).gap(5).rounded(8).border_1().border_color(gh.border).bg(gh.surface)
        .child(h_flex().items_center().justify_between().gap(6)
          .child(div().text_size(11.5).font_medium().text_color(gh.fgMuted).child(label))
          .when(Boolean(delta), (el) => el.child(
            div().px(6).py(1).rounded(10)
              .bg(delta.tone === "add" ? gh.addBg : delta.tone === "del" ? gh.delBg : gh.counterBg)
              .text_size(10.5).font_semibold().text_color(toneColor(delta.tone))
              .child(delta.text),
          )))
        .child(div().text_size(22).font_bold().text_color(accentColor ?? gh.fgStrong).child(String(value)))
        .when(Boolean(sub), (el) => el.child(div().text_size(11).text_color(gh.fgMuted).truncate().child(sub)));

    const propBar = (ratio, fillColor, trackColor = gh.raised, h = 6) => {
      const clamped = Math.max(0, Math.min(1, Number(ratio) || 0));
      return h_flex().w_full().h(h).rounded(h / 2).overflow_hidden().bg(trackColor)
        .when(clamped > 0, (el) => el.child(div().h_full().flex_grow(clamped).flex_basis(0).bg(fillColor)))
        .when(clamped < 1, (el) => el.child(div().h_full().flex_grow(1 - clamped).flex_basis(0)));
    };

    const dualBar = (a, b, colorA, colorB, h = 6) => {
      const tot = (a || 0) + (b || 0);
      if (tot <= 0) return div().w_full().h(h).rounded(h / 2).bg(gh.raised);
      return h_flex().w_full().h(h).rounded(h / 2).overflow_hidden().bg(gh.raised)
        .when(a > 0, (el) => el.child(div().h_full().flex_grow(a / tot).flex_basis(0).bg(colorA)))
        .when(b > 0, (el) => el.child(div().h_full().flex_grow(b / tot).flex_basis(0).bg(colorB)));
    };

    const d = this.data;
    const s = d?.summary;
    const g = d?.git;
    const cache = d?.cache;
    const isWindowed = this.days > 0;

    // --- Section: Pulse ---
    const renderPulse = () => {
      if (!s) return div();
      const seriesDef = SERIES.find((x) => x.key === this.chartMetric) || SERIES[0];
      const barColor = gh[seriesDef.colorKey] || gh.accent;
      const buckets = d.timeline ?? [];
      const maxVal = Math.max(1, ...buckets.map((b) => Number(b[seriesDef.key] || 0)));
      const seriesTotal = buckets.reduce((acc, b) => acc + Number(b[seriesDef.key] || 0), 0);
      const chartH = 126;

      const metricPills = h_flex().gap(4).items_center().children(
        SERIES.map((m) => {
          const on = this.chartMetric === m.key;
          return div().id(`ins-m-${m.key}`).px(8).py(3).rounded(6).text_size(11).font_medium().cursor_pointer()
            .border_1().border_color(on ? gh.accent : gh.border)
            .bg(on ? gh.branchBg : gh.raised).text_color(on ? gh.branchFg : gh.fgMuted)
            .hover((st) => st.bg(gh.hover))
            .on_click((_e, cx2) => { this.chartMetric = m.key; cx2.notify(); })
            .child(m.label);
        }),
      );

      const labelStep = buckets.length <= 10 ? 1 : buckets.length <= 18 ? 2 : Math.ceil(buckets.length / 8);
      const chartBody = v_flex().gap(6)
        .child(h_flex().w_full().h(chartH + 14).gap(3).items_end().pt(12)
          .children(buckets.map((b, idx) => {
            const v = Number(b[seriesDef.key] || 0);
            const px = v > 0 ? Math.max(4, Math.round((v / maxVal) * chartH)) : 2;
            return v_flex().id(`ins-bar-${idx}`).flex_1().min_w(0).h_full().justify_end().items_center()
              .tooltip(`${b.label}: ${fmtNum(v)} ${seriesDef.label.toLowerCase()}`)
              .child(div().w_full().h(px).rounded(2)
                .bg(v > 0 ? barColor : gh.borderSubtle)
                .hover((st) => st.opacity(0.8)));
          })))
        .child(h_flex().w_full().justify_between().text_size(10).text_color(gh.fgSubtle)
          .children(buckets.filter((_, i) => i % labelStep === 0 || i === buckets.length - 1)
            .map((b, i) => div().id(`ins-lbl-${i}`).child(b.label))));

      const recentMerged = d.health?.recentMerged ?? [];
      const recentBody = recentMerged.length === 0
        ? div().py(10).text_size(12).text_color(gh.fgMuted).child("No pull requests merged in this period.")
        : v_flex().gap(0).children(recentMerged.map((pr, idx) =>
            h_flex().id(`ins-rm-${pr.number}`).py(7).px(6).gap(8).items_center().rounded(5).cursor_pointer()
              .when(idx > 0, (el) => el.border_t(1).border_color(gh.borderSubtle))
              .hover((st) => st.bg(gh.hover))
              .on_click(() => this.openItem(pr))
              .child(svg(ICON.prMerged).size(13).flex_none().text_color(gh.mergedIcon))
              .child(div().flex_none().text_size(11.5).text_color(gh.fgMuted).child(`#${pr.number}`))
              .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_medium().text_color(gh.fg).child(pr.title))
              .when(Boolean(pr.author), (el) => el.child(div().flex_none().text_size(11).text_color(gh.fgMuted).child(pr.author)))
              .when(pr.mergeHours != null, (el) => el.child(div().flex_none().px(5).py(1).rounded(4).bg(gh.raised).text_size(10.5).text_color(gh.fgMuted).child(fmtHours(pr.mergeHours))))
              .child(h_flex().flex_none().gap(4).font_family(mono).text_size(11)
                .child(div().text_color(gh.addFg).child(`+${fmtCompact(pr.additions)}`))
                .child(div().text_color(gh.delFg).child(`−${fmtCompact(pr.deletions)}`))),
          ));

      const epics = d.epics ?? [];
      const epicsBody = epics.length === 0
        ? div().py(10).text_size(12).text_color(gh.fgMuted).child("No open epics with sub-issues.")
        : v_flex().gap(10).children(epics.slice(0, 6).map((ep) =>
            v_flex().id(`ins-ep-${ep.number}`).p(8).gap(5).rounded(6).bg(gh.canvas).border_1().border_color(gh.borderSubtle).cursor_pointer()
              .hover((st) => st.border_color(gh.accent))
              .on_click(() => this.openItem(ep))
              .child(h_flex().gap(6).items_center()
                .child(svg(ICON.issueOpen).size(12).flex_none().text_color(gh.openIcon))
                .child(div().flex_none().text_size(11).text_color(gh.fgMuted).child(`#${ep.number}`))
                .child(div().flex_1().min_w(0).truncate().text_size(12).font_medium().text_color(gh.fg).child(ep.title))
                .child(div().flex_none().text_size(11).font_semibold().text_color(gh.fgStrong).child(`${ep.subCompleted}/${ep.subTotal} (${ep.pct}%)`)))
              .child(propBar(ep.subTotal ? ep.subCompleted / ep.subTotal : 0, gh.mergedIcon, gh.raised, 5)),
          ));

      const netStr = s.netIssues > 0 ? `+${s.netIssues} backlog` : s.netIssues < 0 ? `${s.netIssues} backlog` : "net zero";

      return v_flex().gap(14)
        .child(h_flex().gap(10).flex_wrap()
          .child(kpiCard(
            "kpi-merged", "Merged PRs", fmtNum(s.prsMerged),
            `+${fmtCompact(s.additions)} / −${fmtCompact(s.deletions)} · avg ${fmtCompact(s.avgPrSize)} LOC`,
            isWindowed ? fmtDelta(s.prsMerged, s.prsMergedPrev) : null, gh.mergedIcon,
          ))
          .child(kpiCard(
            "kpi-issues", "Issues Closed", fmtNum(s.issuesClosed),
            `${fmtNum(s.issuesOpened)} opened · ${netStr}`,
            isWindowed ? fmtDelta(s.issuesClosed, s.issuesClosedPrev) : null, gh.openIcon,
          ))
          .child(kpiCard(
            "kpi-merge-time", "Median Merge Time", fmtHours(s.medianMergeHours),
            `p90 ${fmtHours(s.p90MergeHours)} · close median ${fmtHours(s.medianCloseHours)}`,
            null, gh.accent,
          ))
          .child(kpiCard(
            "kpi-commits", g?.available ? "Git Commits" : "Active Open",
            g?.available ? fmtNum(g.commits) : `${s.prsOpenNow} PRs`,
            g?.available
              ? `${g.activeDays} active days · ${s.activeContributors} contributors`
              : `${s.issuesOpenNow} open issues · ${s.prsDraftNow} drafts`,
            g?.available && isWindowed ? fmtDelta(g.commits, g.commitsPrev) : null,
            gh.fgStrong,
          )))
        .child(card(
          "card-timeline",
          `Activity Timeline · ${fmtNum(seriesTotal)} ${seriesDef.label.toLowerCase()}`,
          isWindowed ? `Last ${this.days} days (local SQLite + git)` : "All indexed history",
          chartBody,
          metricPills,
        ))
        .child(wide
          ? h_flex().gap(14).items_start()
              .child(div().flex_1().min_w(0).child(card("card-recent", "Recently Merged PRs", "Click any PR to open in tab", recentBody)))
              .child(div().w(380).flex_none().child(card("card-epics", "Active Epics", "Sub-issue completion progress", epicsBody)))
          : v_flex().gap(14)
              .child(card("card-recent", "Recently Merged PRs", "Click any PR to open in tab", recentBody))
              .child(card("card-epics", "Active Epics", "Sub-issue completion progress", epicsBody)));
    };

    // --- Section: Contributors ---
    const renderContributors = () => {
      const list = d?.contributors ?? [];
      const buckets = d?.timeline ?? [];
      const bucketDays = Math.max(1, Number(d?.period?.bucketDays || 1));
      const spanDays = Math.max(1, buckets.length * bucketDays);
      const scopeSuffix = this.filterAuthor ? ` · filtered to @${this.filterAuthor}` : "";
      const windowLabel = isWindowed ? `Last ${this.days} days` : "All indexed history";
      const bucketUnit = bucketDays === 1 ? "day" : `${bucketDays}d`;

      const fmtRate = (total) => {
        const rate = total / spanDays;
        return rate >= 10 ? rate.toFixed(0) : rate.toFixed(1);
      };

      const renderBarChart = (idPrefix, values, color, unitLabel, chartH = 88) => {
        if (!buckets.length) {
          return div().py(14).text_size(12).text_color(gh.fgMuted).child("No timeline data in this period.");
        }
        const maxVal = Math.max(1, ...values);
        const labelStep = buckets.length <= 10 ? 1 : buckets.length <= 18 ? 2 : Math.ceil(buckets.length / 7);
        return v_flex().gap(6)
          .child(h_flex().w_full().h(chartH + 10).gap(3).items_end().pt(8)
            .children(buckets.map((b, idx) => {
              const v = Number(values[idx] || 0);
              const px = v > 0 ? Math.max(4, Math.round((v / maxVal) * chartH)) : 2;
              return v_flex().id(`${idPrefix}-bar-${idx}`).flex_1().min_w(0).h_full().justify_end().items_center()
                .tooltip(`${b.label}: ${fmtNum(v)} ${unitLabel}`)
                .child(div().w_full().h(px).rounded(2)
                  .bg(v > 0 ? color : gh.borderSubtle)
                  .hover((st) => st.opacity(0.8)));
            })))
          .child(h_flex().w_full().justify_between().text_size(10).text_color(gh.fgSubtle)
            .children(buckets.filter((_, i) => i % labelStep === 0 || i === buckets.length - 1)
              .map((b, i) => div().id(`${idPrefix}-lbl-${i}`).child(b.label))));
      };

      const deltaPill = (delta) => !delta ? null : div().px(6).py(1).rounded(10)
        .bg(delta.tone === "add" ? gh.addBg : delta.tone === "del" ? gh.delBg : gh.counterBg)
        .text_size(10.5).font_semibold().text_color(toneColor(delta.tone))
        .child(delta.text);

      const commitVals = buckets.map((b) => Number(b.commits || 0));
      const draftedVals = buckets.map((b) => Number(b.prsDrafted || 0));
      const mergedVals = buckets.map((b) => Number(b.prsMerged || 0));
      const totalCommits = g?.available ? Number(g.commits ?? commitVals.reduce((a, v) => a + v, 0)) : 0;
      const totalDrafted = Number(s?.prsDrafted ?? draftedVals.reduce((a, v) => a + v, 0));
      const totalMerged = Number(s?.prsMerged ?? mergedVals.reduce((a, v) => a + v, 0));

      const commitsCard = card(
        "card-contrib-commits",
        `Commits per Day · ${fmtNum(totalCommits)}`,
        g?.available
          ? `avg ${fmtRate(totalCommits)}/day · ${g.activeDays ?? 0} active days · ${windowLabel}${scopeSuffix}`
          : `Local git checkout unavailable${scopeSuffix}`,
        g?.available
          ? renderBarChart("ins-cc-commits", commitVals, gh.accent, bucketDays === 1 ? "commits" : `commits (${bucketUnit})`, 92)
          : div().py(14).text_size(12).text_color(gh.fgMuted).child("Open from a local git repository to view daily commits."),
        g?.available && isWindowed ? deltaPill(fmtDelta(totalCommits, g.commitsPrev)) : null,
      );

      const draftedCard = card(
        "card-contrib-drafted",
        `PRs Drafted · ${fmtNum(totalDrafted)}`,
        `${s?.prsDraftNow ?? 0} open draft now · ${windowLabel}${scopeSuffix}`,
        renderBarChart("ins-cc-drafted", draftedVals, gh.warnFg, "PRs drafted", 86),
        isWindowed ? deltaPill(fmtDelta(totalDrafted, s?.prsDraftedPrev)) : null,
      );

      const mergedCard = card(
        "card-contrib-merged",
        `PRs Merged · ${fmtNum(totalMerged)}`,
        `${fmtRate(totalMerged)}/day avg · ${windowLabel}${scopeSuffix}`,
        renderBarChart("ins-cc-merged", mergedVals, gh.mergedIcon, "PRs merged", 86),
        isWindowed ? deltaPill(fmtDelta(totalMerged, s?.prsMergedPrev)) : null,
      );

      const miniSpark = (id, title, vals, total, color, rateSuffix = "") => {
        const arr = Array.isArray(vals) && vals.length ? vals : buckets.map(() => 0);
        const maxV = Math.max(1, ...arr);
        let peakVal = 0;
        let peakLbl = "";
        for (let i = 0; i < arr.length; i++) {
          const v = Number(arr[i] || 0);
          if (v > peakVal) {
            peakVal = v;
            peakLbl = buckets[i]?.label || "";
          }
        }
        const tip = peakVal > 0
          ? `${title}: ${fmtNum(total)}${rateSuffix} · peak ${fmtNum(peakVal)} (${peakLbl})`
          : `${title}: 0 in this period`;
        return v_flex().id(id).flex_1().min_w(120).p(8).gap(5).rounded(6).bg(gh.surface).border_1().border_color(gh.borderSubtle)
          .tooltip(tip)
          .child(h_flex().items_center().justify_between().gap(6)
            .child(div().text_size(10.5).font_medium().text_color(gh.fgMuted).child(title))
            .child(div().font_family(mono).text_size(10.5).font_semibold().text_color(total > 0 ? color : gh.fgSubtle).child(`${fmtNum(total)}${rateSuffix}`)))
          .child(h_flex().w_full().h(28).gap(2).items_end()
            .children(arr.map((rawV) => {
              const v = Number(rawV || 0);
              const px = v > 0 ? Math.max(3, Math.round((v / maxV) * 26)) : 2;
              return div().flex_1().min_w(0).h(px).rounded(1).bg(v > 0 ? color : gh.borderSubtle);
            })));
      };

      const contribCard = !list.length
        ? card("card-contrib-empty", "Contributors", "", div().py(14).text_size(12).text_color(gh.fgMuted).child("No contributor activity in this period."))
        : (() => {
            const maxScore = Math.max(1, ...list.map((c) => c.prsMerged * 4 + (c.prsDrafted || 0) * 1.5 + (c.commits || 0) * 0.5 + c.issuesClosed * 2 + c.issuesOpened + c.comments * 0.25));
            const rows = v_flex().gap(10).children(list.map((c, idx) => {
              const score = c.prsMerged * 4 + (c.prsDrafted || 0) * 1.5 + (c.commits || 0) * 0.5 + c.issuesClosed * 2 + c.issuesOpened + c.comments * 0.25;
              const activeAuthor = this.filterAuthor && this.filterAuthor.toLowerCase() === c.author.toLowerCase();
              const cCommits = Number(c.commits || 0);
              const cDrafted = Number(c.prsDrafted || 0);
              const cMerged = Number(c.prsMerged || 0);
              const hasDaily = buckets.length > 0 && c.daily;
              return v_flex().id(`ins-c-${idx}`).p(10).gap(8).rounded(6).bg(gh.canvas).border_1().cursor_pointer()
                .border_color(activeAuthor ? gh.accent : gh.borderSubtle)
                .hover((st) => st.border_color(gh.accent))
                .tooltip(activeAuthor ? `Clear @${c.author} filter` : `Filter Insights by @${c.author}`)
                .on_click((_e, cx2) => this.toggleAuthorFilter(c.author, cx2))
                .child(h_flex().gap(10).items_center().flex_wrap()
                  .child(div().w(22).flex_none().text_size(11).font_semibold().text_color(gh.fgSubtle).child(`#${idx + 1}`))
                  .child(svg(ICON.person).size(13).flex_none().text_color(gh.fgMuted))
                  .child(div().flex_1().min_w(120).truncate().text_size(13).font_semibold().text_color(gh.fgStrong).child(`@${c.author}`))
                  .child(h_flex().flex_none().gap(10).flex_wrap().text_size(11.5)
                    .when(cCommits > 0, (el) => el.child(div().text_color(gh.accent).child(`${fmtNum(cCommits)} commits`)))
                    .when(cDrafted > 0, (el) => el.child(div().text_color(gh.warnFg).child(`${fmtNum(cDrafted)} drafted`)))
                    .child(div().text_color(gh.mergedIcon).child(`${fmtNum(cMerged)} merged`))
                    .when(c.prsOpen > 0, (el) => el.child(div().text_color(gh.fgMuted).child(`${c.prsOpen} open PR`)))
                    .child(div().text_color(gh.openIcon).child(`${fmtNum(c.issuesClosed)} closed`))
                    .child(div().text_color(gh.fgMuted).child(`${fmtNum(c.issuesOpened)} opened`))
                    .when(c.comments > 0, (el) => el.child(div().text_color(gh.fgMuted).child(`${fmtNum(c.comments)} comments`)))
                    .when(c.additions > 0 || c.deletions > 0, (el) => el.child(
                      h_flex().gap(4).font_family(mono).text_size(11)
                        .child(div().text_color(gh.addFg).child(`+${fmtCompact(c.additions)}`))
                        .child(div().text_color(gh.delFg).child(`−${fmtCompact(c.deletions)}`)),
                    ))))
                .child(propBar(score / maxScore, gh.accent, gh.raised, 4))
                .when(hasDaily, (el) => el.child(
                  h_flex().w_full().gap(8).flex_wrap()
                    .child(miniSpark(`ins-c-${idx}-commits`, "Commits / day", c.daily.commits, cCommits, gh.accent, ` · ${fmtRate(cCommits)}/d`))
                    .child(miniSpark(`ins-c-${idx}-drafted`, "PRs drafted", c.daily.prsDrafted, cDrafted, gh.warnFg))
                    .child(miniSpark(`ins-c-${idx}-merged`, "PRs merged", c.daily.prsMerged, cMerged, gh.mergedIcon)),
                ));
            }));
            return card(
              "card-contrib",
              `Contributors (${list.length})`,
              `${windowLabel} · click a contributor to filter charts`,
              rows,
            );
          })();

      return v_flex().gap(14)
        .child(commitsCard)
        .child(wide
          ? h_flex().gap(14).items_start()
              .child(div().flex_1().min_w(0).child(draftedCard))
              .child(div().flex_1().min_w(0).child(mergedCard))
          : v_flex().gap(14)
              .child(draftedCard)
              .child(mergedCard))
        .child(contribCard);
    };

    // --- Section: Velocity & Code ---
    const renderVelocity = () => {
      const weekday = g?.byWeekday ?? [0, 0, 0, 0, 0, 0, 0];
      const maxWd = Math.max(1, ...weekday);
      const weekdayBody = g?.available
        ? v_flex().gap(8).children(WEEKDAYS.map((day, idx) =>
            h_flex().id(`ins-wd-${idx}`).gap(10).items_center()
              .child(div().w(34).flex_none().text_size(11.5).font_medium().text_color(gh.fgMuted).child(day))
              .child(div().flex_1().child(propBar(weekday[idx] / maxWd, gh.accent, gh.raised, 8)))
              .child(div().w(44).flex_none().text_right().font_family(mono).text_size(11).text_color(gh.fg).child(fmtNum(weekday[idx]))),
          ))
        : div().py(10).text_size(12).text_color(gh.fgMuted).child("Local git checkout unavailable for commit cadence.");

      const areas = g?.topAreas ?? [];
      const maxArea = Math.max(1, ...areas.map((a) => a.commits));
      const areasBody = areas.length === 0
        ? div().py(10).text_size(12).text_color(gh.fgMuted).child("No commit history in selected window.")
        : v_flex().gap(8).children(areas.map((a, idx) =>
            v_flex().id(`ins-area-${idx}`).gap(4)
              .child(h_flex().gap(8).items_center()
                .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(11.5).text_color(gh.fgStrong).child(a.area))
                .child(div().flex_none().text_size(11).text_color(gh.fgMuted).child(`${fmtNum(a.commits)} commits`))
                .child(h_flex().flex_none().gap(4).font_family(mono).text_size(10.5)
                  .child(div().text_color(gh.addFg).child(`+${fmtCompact(a.additions)}`))
                  .child(div().text_color(gh.delFg).child(`−${fmtCompact(a.deletions)}`))))
              .child(propBar(a.commits / maxArea, gh.openIcon, gh.raised, 5)),
          ));

      const labels = d?.labels ?? [];
      const labelsBody = labels.length === 0
        ? div().py(10).text_size(12).text_color(gh.fgMuted).child("No labels indexed.")
        : v_flex().gap(9).children(labels.map((lb, idx) => {
            const hex = lb.color && /^[0-9a-f]{6}$/i.test(lb.color) ? `#${lb.color}` : gh.accent;
            const openCnt = lb.openIssues + lb.openPrs;
            const doneCnt = lb.closedIssues + lb.mergedPrs;
            const activeLbl = this.filterLabel && this.filterLabel.toLowerCase() === lb.name.toLowerCase();
            return v_flex().id(`ins-lb-${idx}`).p(6).gap(4).rounded(6).cursor_pointer()
              .when(activeLbl, (el) => el.bg(gh.branchBg).border_1().border_color(gh.accent))
              .hover((st) => st.bg(gh.hover))
              .tooltip(activeLbl ? `Clear label:${lb.name} filter` : `Filter Insights by label:${lb.name}`)
              .on_click((_e, cx2) => this.toggleLabelFilter(lb.name, cx2))
              .child(h_flex().gap(8).items_center()
                .child(div().px(7).py(1.5).rounded(10).text_size(10.5).font_medium()
                  .bg(`${hex}26`).border_1().border_color(`${hex}66`).text_color(hex).child(lb.name))
                .child(div().flex_1())
                .child(div().text_size(11).text_color(gh.openIcon).child(`${openCnt} open`))
                .child(div().text_size(11).text_color(gh.fgMuted).child(`${doneCnt} closed/merged`)))
              .child(dualBar(openCnt, doneCnt, gh.openIcon, gh.mergedIcon, 5));
          }));

      return v_flex().gap(14)
        .child(h_flex().gap(10).flex_wrap()
          .child(kpiCard("vel-med-pr", "Median PR Merge", fmtHours(s?.medianMergeHours), `p90: ${fmtHours(s?.p90MergeHours)}`, null, gh.mergedIcon))
          .child(kpiCard("vel-med-iss", "Median Issue Close", fmtHours(s?.medianCloseHours), `${fmtNum(s?.issuesClosed)} closed in window`, null, gh.openIcon))
          .child(kpiCard("vel-open-prs", "Open PR Queue", fmtNum(s?.prsOpenNow), `${s?.prsDraftNow ?? 0} draft · ${s?.prsApprovedNow ?? 0} approved · ${s?.prsReviewReqNow ?? 0} review req`, null, gh.accent))
          .child(kpiCard("vel-comments", "Discussion Volume", fmtNum(s?.commentsInPeriod), `${fmtNum(cache?.refsIndexed)} cross-references indexed`, null, gh.fgStrong)))
        .child(wide
          ? h_flex().gap(14).items_start()
              .child(div().flex_1().min_w(0).child(card("card-areas", "Code Hotspots (git log)", "Most touched directories in recent commits", areasBody)))
              .child(div().w(340).flex_none().child(card("card-weekday", "Commit Rhythm", "Commits by day of week (UTC)", weekdayBody)))
          : v_flex().gap(14)
              .child(card("card-areas", "Code Hotspots (git log)", "Most touched directories in recent commits", areasBody))
              .child(card("card-weekday", "Commit Rhythm", "Commits by day of week (UTC)", weekdayBody)))
        .child(card("card-labels", "Labels Breakdown", "Open (green) vs Closed / Merged (purple)", labelsBody));
    };

    // --- Section: Health ---
    const renderHealth = () => {
      const h = d?.health ?? {};
      const wf = d?.workflow ?? { counts: {}, stuckItems: [] };
      const wfEntries = Object.entries(wf.counts ?? {});
      const stuck = wf.stuckItems ?? [];
      const failing = h.failingPrs ?? [];
      const stalePrs = h.stalePrs ?? [];
      const staleIssues = h.staleIssues ?? [];
      const epics = d?.epics ?? [];

      const stop = (_e, cx2) => cx2.stop_propagation();
      const actionBtn = (id, label, primary, onClick) =>
        div().id(id).flex_none().px(7).py(2).rounded(5).text_size(10.5).font_medium().border_1().cursor_pointer()
          .border_color(primary ? gh.accent : gh.border)
          .bg(primary ? gh.branchBg : gh.raised)
          .text_color(primary ? gh.branchFg : gh.fg)
          .hover((st) => st.bg(gh.hover))
          .on_mouse_down("left", stop)
          .on_click((_e, cx2) => { cx2.stop_propagation(); onClick(cx2); })
          .child(label);

      const itemList = (list, emptyMsg, badgeFn, extraFn = null) =>
        list.length === 0
          ? div().py(10).text_size(12).text_color(gh.openIcon).child(emptyMsg)
          : v_flex().gap(0).children(list.map((it, idx) => {
              const b = badgeFn(it);
              return h_flex().id(`ins-hl-${it.kind}-${it.number}-${idx}`).py(7).px(6).gap(8).items_center().rounded(5).cursor_pointer()
                .when(idx > 0, (el) => el.border_t(1).border_color(gh.borderSubtle))
                .hover((st) => st.bg(gh.hover))
                .on_click(() => this.openItem(it))
                .child(svg(it.kind === "pr" ? ICON.prOpen : ICON.issueOpen).size(13).flex_none().text_color(b.iconColor))
                .child(div().flex_none().text_size(11.5).text_color(gh.fgMuted).child(`#${it.number}`))
                .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_medium().text_color(gh.fg).child(it.title))
                .when(Boolean(it.author), (el) => el.child(div().flex_none().text_size(11).text_color(gh.fgMuted).child(it.author)))
                .child(div().flex_none().px(6).py(1.5).rounded(10).bg(b.bg).text_size(10.5).font_semibold().text_color(b.fg).child(b.text))
                .when(Boolean(extraFn), (el) => el.child(extraFn(it)));
            }));

      return v_flex().gap(14)
        .when(wfEntries.length > 0, (el) => el.child(card(
          "card-workflow",
          "Workflow & Harness Queue",
          "Click any label to drill down into Insights",
          v_flex().gap(10)
            .child(h_flex().gap(8).flex_wrap().children(wfEntries.map(([name, cnt], idx) => {
              const activeLbl = this.filterLabel && this.filterLabel.toLowerCase() === name.toLowerCase();
              return h_flex().id(`ins-wf-${idx}`).px(10).py(5).gap(6).items_center().rounded(6).border_1().cursor_pointer()
                .border_color(activeLbl ? gh.accent : gh.border)
                .bg(activeLbl ? gh.branchBg : gh.canvas)
                .hover((st) => st.border_color(gh.accent))
                .on_click((_e, cx2) => this.toggleLabelFilter(name, cx2))
                .child(div().text_size(11.5).font_medium().text_color(activeLbl ? gh.branchFg : gh.fg).child(name))
                .child(div().px(6).py(1).rounded(10).bg(gh.counterBg).text_size(11).font_semibold().text_color(gh.fgStrong).child(String(cnt)));
            })))
            .when(stuck.length > 0, (sEl) => sEl.child(
              itemList(stuck, "", (it) => ({
                text: (it.tags ?? []).join(", ") || "stuck",
                bg: gh.warnBg, fg: gh.warnFg, iconColor: gh.warnFg,
              })),
            )),
        )))
        .child(card(
          "card-ci-fail",
          `Failing CI PRs (${failing.length})`,
          "Open pull requests with failed checks",
          itemList(
            failing,
            "✓ All open PRs have clean CI!",
            (pr) => ({
              text: pr.checks?.fail ? `✗ ${pr.checks.fail} failed` : "✗ CI fail",
              bg: gh.delBg, fg: gh.delFg, iconColor: gh.delFg,
            }),
            (pr) => h_flex().gap(5).items_center()
              .child(actionBtn(`ins-fix-${pr.number}`, "Fix CI", true, () => this.fixCi(pr)))
              .child(actionBtn(`ins-log-${pr.number}`, "Logs", false, () => openUrl(pr.failed?.[0]?.url ?? `${pr.url}/checks`))),
          ),
        ))
        .child(card(
          "card-stale-prs",
          `Stale Open PRs (${stalePrs.length})`,
          "Open pull requests untouched for 7+ days",
          itemList(stalePrs, "✓ No stale PRs older than 7 days.", (pr) => ({
            text: `${pr.staleDays}d idle${pr.draft ? " · draft" : ""}`,
            bg: gh.warnBg, fg: gh.warnFg, iconColor: gh.warnFg,
          })),
        ))
        .child(card(
          "card-stale-iss",
          `Oldest Untouched Issues (${staleIssues.length})`,
          "Open issues untouched for 30+ days",
          itemList(staleIssues, "✓ No open issues untouched for 30+ days.", (iss) => ({
            text: `${iss.staleDays}d idle`,
            bg: gh.counterBg, fg: gh.fgMuted, iconColor: gh.fgMuted,
          })),
        ))
        .when(epics.length > 0, (el) => el.child(card(
          "card-health-epics",
          `Open Epics (${epics.length})`,
          "Remaining sub-issues across open epics",
          v_flex().gap(8).children(epics.map((ep) =>
            v_flex().id(`ins-hep-${ep.number}`).p(8).gap(5).rounded(6).bg(gh.canvas).border_1().border_color(gh.borderSubtle).cursor_pointer()
              .hover((st) => st.border_color(gh.accent))
              .on_click(() => this.openItem(ep))
              .child(h_flex().gap(8).items_center()
                .child(div().flex_none().text_size(11.5).text_color(gh.fgMuted).child(`#${ep.number}`))
                .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_medium().text_color(gh.fg).child(ep.title))
                .child(div().flex_none().text_size(11.5).font_semibold().text_color(gh.fgStrong).child(`${ep.subCompleted}/${ep.subTotal} (${ep.pct}%)`)))
              .child(propBar(ep.subTotal ? ep.subCompleted / ep.subTotal : 0, gh.mergedIcon, gh.raised, 5)),
          )),
        )));
    };

    const navTab = (sec) => {
      const on = this.section === sec.id;
      const badge = sec.id === "health" && d?.health
        ? (d.health.failingPrs?.length || 0) + (d.health.stalePrs?.length || 0)
        : null;
      return h_flex().id(`ins-tab-${sec.id}`).h(38).px(12).gap(6).items_center().cursor_pointer()
        .border_b(2).border_color(on ? gh.tabUnderline : "#00000000")
        .hover((st) => st.bg(`${gh.hover}80`))
        .on_click((_e, cx2) => {
          this.section = sec.id;
          this.scroll.scroll_to_item(0);
          cx2.notify();
        })
        .child(svg(sec.icon).size(14).text_color(on ? gh.fgStrong : gh.fgMuted))
        .child(div().text_size(13).text_color(on ? gh.fgStrong : gh.fgMuted).when(on, (el) => el.font_semibold()).child(sec.label))
        .when(badge != null && badge > 0, (el) => el.child(
          div().px(6).py(1).rounded(10).bg(gh.counterBg).text_size(11).font_medium().text_color(gh.fgMuted).child(String(badge)),
        ));
    };

    const cachePill = cache
      ? `${fmtNum(cache.totalIndexed)} items · ${fmtNum(cache.commentsIndexed)} comments · ${cache.backfillDone ? "full history" : "indexing…"}${cache.syncedAt ? ` · ${ago(cache.syncedAt)}` : ""}`
      : "Local SQLite + git insights";

    const overlayId = this.p?.overlay ?? null;
    return v_flex().id("github-insights").size_full().min_h(0).bg(gh.canvas).text_color(gh.fg)
      .track_focus(this.handle)
      .on_key_down((ev, cx2) => {
        if (ev.key === "escape" && overlayId) {
          closeOverlay(overlayId);
          cx2.stop_propagation();
        }
      })
      .on_size_change((sz, cx2) => {
        if (sz?.width && Math.abs(sz.width - this.width) > 12) {
          this.width = sz.width;
          cx2.notify();
        }
      })
      // Sticky Header
      .child(v_flex().flex_none().w_full().bg(gh.surface).border_b(1).border_color(gh.border)
        .child(h_flex().w_full().justify_center().px(24).pt(14).pb(8)
          .child(h_flex().w(maxW).gap(10).items_center().flex_wrap()
            .child(svg(ICON.table).size(18).flex_none().text_color(gh.accent))
            .child(v_flex().flex_1().min_w(180).gap(2)
              .child(h_flex().gap(8).items_center()
                .child(div().text_size(16).font_bold().text_color(gh.fgStrong).child("Insights"))
                .child(div().text_size(13).text_color(gh.fgMuted).child(slug)))
              .child(div().text_size(11).text_color(gh.fgSubtle).child(cachePill)))
            // Period switcher
            .child(h_flex().flex_none().rounded(6).border_1().border_color(gh.border).bg(gh.canvas).overflow_hidden()
              .children(PERIODS.map((per, idx) => {
                const on = this.days === per.days;
                return div().id(`ins-per-${per.days}`).px(9).h(28).flex().items_center().cursor_pointer()
                  .when(idx > 0, (el) => el.border_l(1).border_color(gh.borderMuted))
                  .bg(on ? gh.branchBg : gh.canvas)
                  .text_size(11.5).font_medium().text_color(on ? gh.branchFg : gh.fgMuted)
                  .hover((st) => st.bg(on ? gh.branchBg : gh.hover))
                  .on_click((_e, cx2) => this.setDays(per.days, cx2))
                  .child(per.label);
              })))
            // Sync button
            .child(h_flex().id("ins-sync").flex_none().px(10).h(28).gap(6).items_center().rounded(6)
              .bg(gh.raised).border_1().border_color(gh.border).cursor_pointer().hover((st) => st.bg(gh.hover))
              .text_size(12).font_medium().text_color(gh.fg)
              .on_click((_e, cx2) => this.syncNow(cx2))
              .child(this.syncing ? "Syncing…" : "Sync"))
            .child(h_flex().id("ins-report").flex_none().px(10).h(28).gap(6).items_center().rounded(6)
              .bg(gh.raised).border_1().border_color(gh.border).cursor_pointer().hover((st) => st.bg(gh.hover))
              .text_size(12).font_medium().text_color(gh.fg)
              .tooltip("Copy these insights as Markdown")
              .on_click((_e, cx2) => this.copyReport(cx2))
              .child(this.copiedKey === "report" ? "Copied!" : this.reporting ? "Writing…" : "Copy report"))
            // External GitHub link
            .when(Boolean(slug), (el) => el.child(
              h_flex().id("ins-ext").flex_none().px(8).h(28).items_center().rounded(6)
                .bg(gh.raised).border_1().border_color(gh.border).cursor_pointer().hover((st) => st.bg(gh.hover))
                .tooltip(`Open ${slug} on GitHub`)
                .on_click(() => openUrl(`https://github.com/${slug}`))
                .child(svg(ICON.external).size(13).text_color(gh.fgMuted)),
            ))
            .when(Boolean(overlayId), (el) => el.child(
              h_flex().id("ins-close").flex_none().px(9).h(28).items_center().rounded(6)
                .bg(gh.raised).border_1().border_color(gh.border).cursor_pointer().hover((st) => st.bg(gh.hover).text_color(gh.fgStrong))
                .text_size(14).text_color(gh.fgMuted)
                .tooltip("Close (Esc)")
                .on_click(() => closeOverlay(overlayId))
                .child("×"),
            ))))
        // Sub-tabs row
        .child(h_flex().w_full().justify_center().px(24)
          .child(h_flex().w(maxW).gap(4).items_center()
            .children(SECTIONS.map(navTab))
            .when(Boolean(this.filterAuthor || this.filterLabel), (el) => el
              .child(div().flex_1())
              .child(h_flex().gap(6).items_center()
                .when(Boolean(this.filterAuthor), (f) => f.child(
                  h_flex().id("ins-flt-author").px(8).py(2).gap(5).items_center().rounded(10).bg(gh.branchBg)
                    .border_1().border_color(gh.accent).text_size(11).text_color(gh.branchFg).cursor_pointer()
                    .on_click((_e, cx2) => this.toggleAuthorFilter(this.filterAuthor, cx2))
                    .child(`author:@${this.filterAuthor}`).child("×"),
                ))
                .when(Boolean(this.filterLabel), (f) => f.child(
                  h_flex().id("ins-flt-label").px(8).py(2).gap(5).items_center().rounded(10).bg(gh.branchBg)
                    .border_1().border_color(gh.accent).text_size(11).text_color(gh.branchFg).cursor_pointer()
                    .on_click((_e, cx2) => this.toggleLabelFilter(this.filterLabel, cx2))
                    .child(`label:${this.filterLabel}`).child("×"),
                ))
                .child(div().id("ins-flt-clear").text_size(11).text_color(gh.fgMuted).cursor_pointer()
                  .hover((st) => st.text_color(gh.fgStrong))
                  .on_click((_e, cx2) => this.clearFilters(cx2)).child("Clear")))))))
      // Scrollable Body
      .child(
        v_flex().id("ins-body").flex_1().min_h(0).w_full().overflow_y_scrollbar().track_scroll(this.scroll)
          .child(h_flex().w_full().justify_center().px(24).py(18)
            .child(v_flex().w(maxW).gap(14)
              .when(Boolean(this.error), (el) => el.child(
                h_flex().p(12).gap(10).items_center().rounded(8).bg(gh.delBg).border_1().border_color(`${gh.delFg}66`)
                  .child(svg(ICON.alert).size(15).flex_none().text_color(gh.delFg))
                  .child(div().flex_1().text_size(12.5).text_color(gh.fg).child(this.error))
                  .child(div().id("ins-err-retry").px(8).py(3).rounded(5).bg(gh.raised).border_1().border_color(gh.border)
                    .text_size(11.5).cursor_pointer().hover((st) => st.bg(gh.hover))
                    .on_click((_e, cx2) => this.syncNow(cx2)).child("Sync now")),
              ))
              .when(this.loading && !d, (el) => el.child(
                v_flex().py(40).items_center().gap(8)
                  .child(div().text_size(13).text_color(gh.fgMuted).child("Computing local insights…")),
              ))
              .when(Boolean(d), (el) => el.child(
                this.section === "contributors" ? renderContributors()
                  : this.section === "velocity" ? renderVelocity()
                  : this.section === "health" ? renderHealth()
                  : renderPulse(),
              )))),
      );
  }
}
