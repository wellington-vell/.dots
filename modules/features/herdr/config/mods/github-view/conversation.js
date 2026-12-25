// Part of the viewer (main.js): the cards of the timeline and the commits tab.

import { svg, div, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { settings } from "herdr";
import { estimateBlocksHeight } from "./lib/rich/markdown.js";
import { below, drawNear } from "./lib/rich/near.js";
import { getCachedHighlight } from "./lib/rich/highlight.js";
import { ago, openExternal as openUrl } from "./lib/rich/util.js";
import { openGhTab } from "./lib/issue-tabs.js";
import { ghPrefetchKey } from "./lib/gh-prefetch.js";
import { ICON, ghNamedHex, formatCommitDate } from "./format.js";

const ghExpandedComments = globalThis[Symbol.for("herdr.ghExpandedComments.v1")] ??= new Map();

const REACTION_MAP = [
  ["+1", "👍"],
  ["-1", "👎"],
  ["laugh", "😄"],
  ["hooray", "🎉"],
  ["confused", "😕"],
  ["heart", "❤️"],
  ["rocket", "🚀"],
  ["eyes", "👀"],
];

export const Conversation = (Base) => class extends Base {
  renderAvatar(author, avatarUrl, gh, size = 34) {
    const rel = avatarUrl ? this.avatars.get(avatarUrl) : null;
    const initial = String(author || "?").charAt(0).toUpperCase();
    const r = Math.round(size / 2);
    if (rel) {
      const inner = Math.max(8, size - 2);
      return div().flex_none().size(size).rounded(r).overflow_hidden()
        .border_1().border_color(gh.borderMuted).bg(gh.surface)
        .flex().items_center().justify_center()
        .child(image(rel).size(inner).rounded(Math.round(inner / 2)).flex_none());
    }
    return div().flex_none().size(size).rounded(r).flex().items_center().justify_center()
      .border_1().border_color(gh.border).bg(gh.raised)
      .text_size(Math.round(size * 0.42)).font_semibold().text_color(gh.fgMuted)
      .child(initial);
  }

  renderReactions(reactions, url, idPrefix, gh, padTop = true) {
    const active = [];
    if (reactions) {
      for (const [key, emoji] of REACTION_MAP) {
        const count = Number(reactions[key] || 0);
        if (count > 0) active.push({ key, emoji, count });
      }
    }
    if (!active.length) return null;
    return h_flex().flex_none().when(padTop, (el) => el.pt(4)).gap(6).flex_wrap().items_center()
      .children(active.map((r) =>
        h_flex().id(`${idPrefix}-rx-${r.key}`).h(26).px(9).gap(5).items_center().rounded(13)
          .bg(gh.surface).border_1().border_color(gh.border)
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .on_click(() => openUrl(url))
          .child(div().text_size(12.5).child(r.emoji))
          .child(div().text_size(11.5).font_medium().text_color(gh.fgMuted).child(String(r.count)))
      ));
  }

  renderCommentCard({ id, author, avatarUrl, badge, isAuthor, actionText = "commented", at, rawBody, parsed, reactions, url, headerExtra, taskTarget = null, collapsible = false, footerLeft = null, near = null }, maxWidth, gh, cx, showAvatar = true) {
    const cardW = showAvatar ? Math.max(300, maxWidth - 48) : maxWidth;
    const copyId = `${id}-cpmd`;
    const isCopied = this.copiedKey === copyId;
    const expandKey = `${this.p?.repoName || ""}#${this.p?.number || ""}:${id}`;
    const estH = collapsible ? estimateBlocksHeight(parsed?.blocks) : 0;
    const isTall = collapsible && estH > 680;
    const isExpanded = !isTall || Boolean(ghExpandedComments.get(expandKey));
    const blockLimit = isTall && !isExpanded ? 8 : null;
    const bodyNear = below(near, 58, isExpanded ? Infinity : 340); // under the card's header

    const rxEl = this.renderReactions(reactions, url, id, gh, !footerLeft);
    const card = v_flex().id(id).flex_1().min_w(0).rounded(6).border_1()
      .border_color(isAuthor ? gh.authorBorder : gh.border).bg(gh.canvas).overflow_hidden()
      // Card header bar (GitHub Primer comment header)
      .child(h_flex().flex_none().px(16).py(9).gap(8).items_center()
        .bg(isAuthor ? gh.authorHeaderBg : gh.surface)
        .border_b(1).border_color(isAuthor ? gh.authorBorder : gh.border)
        .text_size(13)
        .when(!showAvatar, (el) => el.child(this.renderAvatar(author, avatarUrl, gh, 22)))
        .child(div().font_semibold().text_color(gh.fgStrong).child(author || ""))
        .when(Boolean(headerExtra), (el) => el.child(headerExtra))
        .when(!headerExtra, (el) => el.child(div().text_color(gh.fgMuted).child(`${actionText} ${ago(at)}`)))
        .child(div().flex_1())
        .when(Boolean(badge), (el) => el.child(
          div().px(8).py(1).rounded(12).border_1().border_color(isAuthor ? gh.authorBorder : gh.border)
            .text_size(11).font_medium().text_color(gh.fgMuted).child(badge)
        ))
        .when(Boolean(rawBody), (el) => el.child(
          div().id(copyId).size(24).rounded(5).flex().items_center().justify_center()
            .cursor_pointer().hover((s) => s.bg(gh.hover))
            .tooltip(isCopied ? "Markdown copied!" : "Copy markdown")
            .on_click((_e, cx2) => this.copyWithFeedback(copyId, rawBody, cx2))
            .child(svg(isCopied ? ICON.check : ICON.copy).size(13).text_color(isCopied ? gh.openIcon : gh.fgMuted))
        )))
      // Card body + optional collapse toggle + reactions footer
      .child(v_flex().flex_none().w_full().min_w(0).px(16).py(16).gap(12)
        .child(
          v_flex().w_full().min_w(0).gap(12)
            .when(isTall && !isExpanded, (el) => el.max_h(340).overflow_hidden())
            .children(this.renderBlocks(parsed, cardW - 32, id, gh, cx, taskTarget, blockLimit, undefined, bodyNear, 12))
        )
        .when(isTall, (el) => el.child(
          h_flex().w_full().pt(4).border_t(1).border_color(gh.borderSubtle).items_center().justify_center()
            .child(
              div().id(`${id}-exp`).px(12).py(4).rounded(6).bg(gh.surface).border_1().border_color(gh.border)
                .text_size(12).font_medium().text_color(gh.link).cursor_pointer().hover((s) => s.bg(gh.hover))
                .on_click((_e, cx2) => {
                  ghExpandedComments.set(expandKey, !isExpanded);
                  cx2.notify();
                })
                .child(isExpanded ? "Show less" : "Show full comment")
            )
        ))
        .when(Boolean(footerLeft || rxEl), (el) => el.child(
          footerLeft
            ? h_flex().flex_none().pt(4).gap(8).flex_wrap().items_center()
                .child(footerLeft)
                .when(Boolean(rxEl), (x) => x.child(rxEl))
            : rxEl
        )));

    if (!showAvatar) return card;
    return h_flex().id(`${id}-row`).flex_none().w_full().gap(14).items_start()
      .child(div().pt(2).child(this.renderAvatar(author, avatarUrl, gh, 34)))
      .child(card);
  }

  // One entry of the conversation: a comment, review, thread, commits or an event.
  renderTimelineItem(item, idx, { contentW, showAvatars, isPr, gh, mono, near }, cx) {
    const p = this.p;
    const prevItem = idx > 0 ? this.timeline[idx - 1] : null;
    const prevEndedLine = prevItem?.kind === "timeline_event" && prevItem.eventType === "merged";
    const showConn = idx > 0;
    const inner = below(near, showConn ? 16 : 0);
    const connector = prevEndedLine
      ? div().flex_none().w_full().h(10)
      : div().flex_none().w_full().pl(showAvatars ? 64 : 24).h(16)
          .child(div().w(2).h_full().bg(gh.borderMuted));
    if (item.kind === "commit_group") {
      return v_flex().id(`${item.id}-wrap`).flex_none().w_full()
        .when(showConn, (el) => el.child(connector))
        .child(this.renderCommitGroup(item, showAvatars, gh, mono, cx));
    }
    if (item.kind === "stack_event") {
      return v_flex().id(`${item.id}-wrap`).flex_none().w_full()
        .when(showConn, (el) => el.child(connector))
        .child(this.renderStackEvent(item, showAvatars, gh));
    }
    if (item.kind === "mention_group") {
      return v_flex().id(`${item.id}-wrap`).flex_none().w_full()
        .when(showConn, (el) => el.child(connector))
        .child(this.renderMentionGroup(item, showAvatars, gh, mono, isPr, cx));
    }
    if (item.kind === "timeline_event") {
      return v_flex().id(`${item.id}-wrap`).flex_none().w_full()
        .when(showConn, (el) => el.child(connector))
        .child(this.renderTimelineEvent(item, showAvatars, gh, mono, isPr, cx));
    }
    if (item.kind === "thread") {
      return v_flex().id(`${item.id}-wrap`).flex_none().w_full()
        .when(showConn, (el) => el.child(connector))
        .child(div().w_full().when(showAvatars, (el) => el.pl(48))
          .child(this.renderThreadCard(item, showAvatars ? contentW - 48 : contentW, gh, cx, inner)));
    }
    if (item.kind === "review") {
      const revColor = item.state === "APPROVED" ? gh.addFg : item.state === "CHANGES_REQUESTED" ? gh.delFg : gh.fgMuted;
      const revBg = item.state === "APPROVED" ? gh.addBg : item.state === "CHANGES_REQUESTED" ? gh.delBg : gh.raised;
      const actionText = item.state === "APPROVED" ? "approved these changes"
        : item.state === "CHANGES_REQUESTED" ? "requested changes"
        : item.parsed.blocks.length > 0 ? "left a comment"
        : "reviewed";
      const hasBody = item.parsed.blocks.length > 0;
      const showReviewCard = hasBody || item.state !== "COMMENTED";
      const threads = item.threads ?? [];
      const head = (at) => div().id(`${item.id}-head`).flex_none().w_full()
        .when(showReviewCard && hasBody, (el) => el.child(
          this.renderCommentCard({
            id: `${item.id}-card`,
            near: at,
            author: item.author,
            avatarUrl: item.avatarUrl,
            badge: item.badge,
            isAuthor: item.isAuthor,
            at: item.at,
            rawBody: item.rawBody,
            parsed: item.parsed,
            reactions: null,
            url: item.url,
            collapsible: true,
            taskTarget: item.dbId && p.repoName && p.number ? {
              endpoint: `repos/${p.repoName}/pulls/${p.number}/reviews/${item.dbId}`,
              method: "PUT",
              bodyHtml: item.bodyHtml,
              getBody: () => item.rawBody,
              getParsed: () => item.parsed,
              setBody: (nextBody, nextParsed) => { item.rawBody = nextBody; item.parsed = nextParsed; },
            } : null,
            headerExtra: h_flex().gap(8).items_center()
              .when(item.state !== "COMMENTED", (r) => r.child(
                div().px(7).py(1).rounded(12).bg(revBg).border_1().border_color(`${revColor}66`)
                  .text_size(11).font_semibold().text_color(revColor)
                  .child(item.state.replace(/_/g, " ").toLowerCase())
              ))
              .when(item.state === "COMMENTED", (r) => r.child(div().text_color(gh.fgMuted).child(actionText)))
              .child(div().text_color(gh.fgMuted).child(ago(item.at))),
          }, contentW, gh, cx, showAvatars)
        ))
        .when(showReviewCard && !hasBody, (el) => el.child(
          h_flex().px(4).gap(8).items_center().text_size(13)
            .when(showAvatars, (x) => x.child(this.renderAvatar(item.author, item.avatarUrl, gh, 26)))
            .child(div().font_semibold().text_color(gh.fgStrong).child(item.author))
            .child(div().px(8).py(1).rounded(12).bg(revBg).border_1().border_color(`${revColor}66`)
              .text_size(11).font_semibold().text_color(revColor)
              .child(item.state.replace(/_/g, " ").toLowerCase()))
            .child(div().text_color(gh.fgMuted).child(ago(item.at)))
        ))
        .when(!showReviewCard && threads.length > 0, (el) => el.child(
          h_flex().flex_none().px(4).gap(8).items_center().text_size(12.5).text_color(gh.fgMuted)
            .child(this.renderAvatar(item.author, item.avatarUrl, gh, 24))
            .child(div().font_semibold().text_color(gh.fgStrong).child(item.author))
            .child(div().child("reviewed"))
            .child(div().child(ago(item.at)))
        ));
      const threadList = (at) => v_flex().id(`${item.id}-threads`).flex_none().w_full().pl(showAvatars ? 48 : 16)
        .child(v_flex().flex_none().w_full().pl(14).border_l(2).border_color(gh.borderMuted).gap(10)
          .children(drawNear(at, threads, {
            gap: 10,
            key: (th) => `th:${th.id}`,
            guess: (th) => this.guessThreadHeight(th),
            draw: (th, _i, thAt) => this.renderThreadCard(th, contentW - (showAvatars ? 64 : 32), gh, cx, thAt),
          })));
      const pieces = [
        { id: `${item.id}-head`, height: () => this.guessReviewHead(item), draw: head },
        ...(threads.length ? [{ id: `${item.id}-threads`, height: () => threads.reduce((h, th) => h + 10 + this.guessThreadHeight(th), -10), draw: threadList }] : []),
      ];
      return v_flex().id(item.id).flex_none().w_full()
        .when(showConn, (el) => el.child(connector))
        .child(v_flex().flex_none().w_full().gap(10)
          .children(drawNear(inner, pieces, { gap: 10, key: (x) => x.id, guess: (x) => x.height(), draw: (x, _i, at) => x.draw(at) })));
    }
    return v_flex().id(`${item.id}-wrap`).flex_none().w_full()
      .when(showConn, (el) => el.child(connector))
      .child(this.renderCommentCard({
        ...item,
        near: inner,
        collapsible: true,
        taskTarget: item.dbId && p.repoName ? {
          endpoint: `repos/${p.repoName}/issues/comments/${item.dbId}`,
          method: "PATCH",
          bodyHtml: item.bodyHtml,
          getBody: () => item.rawBody,
          getParsed: () => item.parsed,
          setBody: (nextBody, nextParsed) => { item.rawBody = nextBody; item.parsed = nextParsed; },
        } : null,
      }, contentW, gh, cx, showAvatars));
  }

  // How tall something in the conversation is before it has been drawn.
  guessItemHeight(item) {
    if (item.kind === "thread") return 16 + this.guessThreadHeight(item);
    if (["commit_group", "stack_event", "mention_group", "timeline_event"].includes(item.kind)) return 46;
    if (item.kind !== "review") return 16 + this.guessCardHeight(item.id, item.parsed);
    return (item.threads ?? []).reduce((h, th) => h + 10 + this.guessThreadHeight(th), 16 + this.guessReviewHead(item));
  }

  guessReviewHead(item) {
    return item.parsed.blocks.length > 0 ? this.guessCardHeight(`${item.id}-card`, item.parsed) : 28;
  }

  guessCardHeight(id, parsed) {
    const body = estimateBlocksHeight(parsed?.blocks);
    const folded = body > 680 && !ghExpandedComments.get(`${this.p?.repoName || ""}#${this.p?.number || ""}:${id}`);
    return 74 + (folded ? 384 : body);
  }

  guessThreadHeight(th) {
    if (this.collapsedThreads.has(th.id)) return 40;
    return 60 + (th.hunk?.length || 0) * 20 + th.comments.reduce((h, c) => h + 54 + estimateBlocksHeight(c.parsed.blocks), 0);
  }

  renderThreadCard(th, maxWidth, gh, cx, near = null) {
    const collapsed = this.collapsedThreads.has(th.id);
    const mono = settings().font_family ?? "JetBrains Mono";
    const loc = th.subjectType === "file"
      ? "file"
      : th.startLine && th.line && th.startLine !== th.line
        ? `:${th.startLine}–${th.line}`
        : th.line ? `:${th.line}` : "";
    const thKey = `th:${th.id}`;
    const threadBody = this.wrapCollapsible(thKey, !collapsed, () => {
      const ext = String(th.path || "").split(".").pop()?.toLowerCase() || "";
      const hunkCode = th.hunk.map((r) => r.text).join("\n");
      const hi = ext && th.hunk.length > 0 ? getCachedHighlight(hunkCode, ext, gh.batTheme) : null;
      return v_flex().flex_none().w_full()
        .when(th.hunk.length > 0, (el) => el.child(
          v_flex().flex_none().w_full().py(4).bg(gh.surface).border_b(1).border_color(gh.border).font_family(mono).text_size(12)
            .children(th.hunk.map((row, ri) => {
              const isAdd = row.kind === "add";
              const isDel = row.kind === "del";
              const spans = hi?.lines?.[ri];
              const codeEl = spans?.length
                ? h_flex().flex_1().min_w(0).overflow_hidden().items_center().children(
                    spans.map((sp) => {
                      let sEl = div().whitespace_nowrap().text_color(sp.color || (isAdd || isDel ? gh.fgStrong : gh.fgMuted));
                      if (sp.bold) sEl = sEl.font_bold();
                      if (sp.italic) sEl = sEl.italic();
                      return sEl.child(sp.text);
                    })
                  )
                : div().flex_1().min_w(0).text_color(isAdd || isDel ? gh.fgStrong : gh.fgMuted).child(row.text || " ");
              return h_flex().id(`${th.id}-hk-${ri}`).w_full().px(10).py(1.5).gap(8).items_start()
                .when(isAdd, (x) => x.bg(gh.addBg))
                .when(isDel, (x) => x.bg(gh.delBg))
                .child(div().flex_none().w(38).text_right().text_size(11).text_color(gh.fgSubtle).child(row.num != null ? String(row.num) : ""))
                .child(div().flex_none().w(10).text_color(isAdd ? gh.addFg : isDel ? gh.delFg : gh.fgMuted).child(row.sign))
                .child(codeEl);
            }))
        ))
        .child(
          v_flex().flex_none().w_full().pt(14).pb(6).children(drawNear(below(near, 54 + (th.hunk?.length || 0) * 20), th.comments, {
            key: (c) => `c:${c.id}`, guess: (c) => 54 + estimateBlocksHeight(c.parsed.blocks), draw: (c, ci, at) => {
            const isLast = ci === th.comments.length - 1;
            return h_flex().id(c.id).flex_none().w_full().px(16).gap(12).items_stretch()
              .child(v_flex().flex_none().w(28).items_center()
                .child(this.renderAvatar(c.author, c.avatarUrl, gh, 28))
                .when(!isLast, (l) => l.child(
                  div().flex_1().w(2).my(4).bg(gh.borderMuted)
                )))
              .child(v_flex().flex_1().min_w(0).pb(isLast ? 10 : 18).gap(8)
                .child(h_flex().w_full().h(28).gap(8).items_center().text_size(13)
                  .child(div().font_semibold().text_color(gh.fgStrong).child(c.author))
                  .child(div().text_size(12.5).text_color(gh.fgMuted).child(ago(c.at)))
                  .child(div().flex_1())
                  .when(Boolean(c.badge), (b) => b.child(
                    div().px(8).py(1).rounded(12).border_1().border_color(gh.border)
                      .text_size(11).font_medium().text_color(gh.fgMuted).child(c.badge)
                  )))
                .when(c.parsed.blocks.length > 0, (b) => b.child(
                  v_flex().flex_none().w_full().min_w(0).gap(10).children(
                    this.renderBlocks(c.parsed, maxWidth - 72, c.id, gh, cx, c.dbId && this.p?.repoName ? {
                      endpoint: `repos/${this.p.repoName}/pulls/comments/${c.dbId}`,
                      method: "PATCH",
                      bodyHtml: c.bodyHtml,
                      getBody: () => c.rawBody,
                      getParsed: () => c.parsed,
                      setBody: (nextBody, nextParsed) => { c.rawBody = nextBody; c.parsed = nextParsed; },
                    } : null, null, undefined, below(at, 36), 10)
                  )
                ))
                .when(Boolean(this.renderReactions(c.reactions, c.url, c.id, gh)), (rEl) => rEl.child(
                  this.renderReactions(c.reactions, c.url, c.id, gh)
                )));
          } }))
        );
    }, (th.hunk?.length || 0) * 20 + (th.comments?.length || 1) * 90);

    return v_flex().id(th.id).flex_none().w_full().rounded(6).border_1().border_color(gh.border).bg(gh.canvas).overflow_hidden()
      // Collapsible file header
      .child(h_flex().id(`${th.id}-hdr`).flex_none().px(14).py(9).gap(8).items_center().bg(gh.surface)
        .when(Boolean(threadBody), (el) => el.border_b(1).border_color(gh.border))
        .cursor_pointer().hover((s) => s.bg(gh.hover))
        .on_click((_e, cx2) => {
          this.toggleCollapsible(thKey, !collapsed, (nextOpen) => {
            if (nextOpen) {
              this.collapsedThreads.delete(th.id);
              const ext = String(th.path || "").split(".").pop()?.toLowerCase() || "";
              if (ext && th.hunk?.length) {
                this.requestHighlight(th.hunk.map((r) => r.text).join("\n"), ext, gh.batTheme, cx2);
              }
            } else {
              this.collapsedThreads.add(th.id);
            }
          }, cx2);
        })
        .child(div().flex_none().w(12).text_size(11).text_color(gh.fgMuted).child(collapsed ? "▸" : "▾"))
        .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(12).text_color(gh.fgStrong).child(th.path || "File"))
        .when(Boolean(loc), (el) => el.child(div().flex_none().px(6).py(1).rounded(5).bg(gh.codeBg).font_family(mono).text_size(11).text_color(gh.fgMuted).child(loc)))
        .when(th.isOutdated, (el) => el.child(div().flex_none().px(7).py(1).rounded(12).bg(gh.warnBg).border_1().border_color(`${gh.warnFg}66`).text_size(10.5).font_medium().text_color(gh.warnFg).child("Outdated")))
        .when(th.isResolved, (el) => el.child(div().flex_none().px(7).py(1).rounded(12).bg(gh.addBg).border_1().border_color(`${gh.addFg}66`).text_size(10.5).font_medium().text_color(gh.addFg).child("Resolved")))
        .when(collapsed, (el) => el.child(div().flex_none().text_size(11.5).text_color(gh.fgMuted)
          .child(`${th.comments.length} comment${th.comments.length === 1 ? "" : "s"}`))))
      .when(Boolean(threadBody), (el) => el.child(threadBody));
  }

  renderCommitStatusIcon(statusState, gh) {
    if (!statusState) return null;
    const s = String(statusState).toUpperCase();
    if (s === "SUCCESS") return div().flex_none().text_size(12).font_bold().text_color(gh.addFg).tooltip("Checks passed").child("✓");
    if (s === "FAILURE" || s === "ERROR") return div().flex_none().text_size(12).font_bold().text_color(gh.delFg).tooltip("Checks failed").child("✗");
    if (s === "PENDING" || s === "EXPECTED") return div().flex_none().text_size(11).text_color(gh.warnFg).tooltip("Checks pending").child("●");
    return null;
  }

  renderCommitAvatars(authors, gh, size = 18) {
    const list = (authors ?? []).slice(0, 3);
    if (!list.length) return null;
    return h_flex().flex_none().gap(3).items_center()
      .children(list.map((a) => this.renderAvatar(a.login || a.name, a.avatarUrl, gh, size)));
  }

  renderSubIssuesCard(gh, showAvatars, cx) {
    const list = this.subIssues ?? [];
    if (!list.length) return null;
    const curRepo = String(this.p?.repoName || "").toLowerCase();
    const total = Math.max(list.length, this.subIssuesSummary?.total || 0);
    const completed = list.filter((s) => s.state === "CLOSED").length;
    const pct = total > 0 ? Math.round((completed / total) * 100) : 0;

    const subBody = this.wrapCollapsible("subissues", this.subIssuesExpanded, () =>
      v_flex().w_full().children(list.map((s, idx) => {
        const closed = s.state === "CLOSED";
        const sameRepo = String(s.repoName || "").toLowerCase() === curRepo;
        const refText = sameRepo ? `#${s.number}` : `${s.repoName}#${s.number}`;
        const tHex = s.issueType ? ghNamedHex(s.issueType.color, gh.isLight) : null;
        const busy = this.pickerBusy.has(`subrm:${s.id}`);
        const subPfKey = ghPrefetchKey(s.repoName, "issue", s.number);
        return h_flex().id(`ghv-sub-${idx}`).w_full().px(14).py(9).gap(9).items_center()
          .border_t(1).border_color(gh.borderSubtle)
          .when(busy, (el) => el.opacity(0.5))
          .cursor_pointer().hover((s2) => s2.bg(gh.surface))
          .on_hover((over, cx2) => over
            ? this.scheduleHoverPrefetch("issue", { repoName: s.repoName, repo: sameRepo ? (this.p?.repo || null) : null, number: s.number }, cx2)
            : this.cancelHoverPrefetch(subPfKey))
          .on_click(() => openGhTab("issue", {
            repoName: s.repoName,
            repo: sameRepo ? (this.p?.repo || null) : null,
            number: s.number,
            title: s.title,
            url: s.url,
          }))
          .child(svg(closed ? ICON.issueClosed : ICON.issueOpen).size(15).flex_none().text_color(closed ? gh.mergedIcon : gh.openIcon))
          .child(h_flex().flex_1().min_w(0).gap(6).items_center().flex_wrap()
            .child(div().min_w(0).truncate().text_size(13).font_medium().text_color(gh.fgStrong).child(s.title))
            .child(div().flex_none().text_size(12.5).text_color(gh.fgMuted).child(refText))
            .when(Boolean(s.issueType), (el) => el.child(
              div().flex_none().px(7).py(0.5).rounded(12).border_1()
                .bg(tHex ? `${tHex}22` : gh.raised).border_color(tHex ? `${tHex}88` : gh.border)
                .text_size(10.5).font_semibold().text_color(tHex ?? gh.fgMuted)
                .child(s.issueType.name)
            )))
          .when((s.assignees?.length ?? 0) > 0, (el) => el.child(
            h_flex().flex_none().gap(3).items_center().children(
              s.assignees.slice(0, 3).map((a) => this.renderAvatar(a.login, a.avatarUrl, gh, 18))
            )
          ))
          .when(Boolean(s.id), (el) => el.child(
            div().id(`ghv-sub-rm-${idx}`).size(22).rounded(4).flex().items_center().justify_center()
              .cursor_pointer().hover((x) => x.bg(gh.hover))
              .tooltip("Remove sub-issue")
              .on_click((_e, cx2) => { cx2.stop_propagation(); this.removeSubIssue(s, cx2); })
              .child(svg(ICON.x).size(12).text_color(gh.fgMuted))
          ));
      })), list.length * 40);

    return div().id("ghv-subissues-wrap").flex_none().w_full().pt(14).when(showAvatars, (el) => el.pl(48))
      .child(v_flex().id("ghv-subissues").w_full().rounded(6).border_1().border_color(gh.borderMuted).bg(gh.canvas).overflow_hidden()
        .child(h_flex().id("ghv-subissues-hdr").w_full().px(14).py(10).gap(8).items_center()
          .cursor_pointer().hover((s) => s.bg(gh.surface))
          .on_click((_e, cx2) => this.toggleCollapsible("subissues", this.subIssuesExpanded, (v) => { this.subIssuesExpanded = v; }, cx2))
          .child(svg(this.subIssuesExpanded ? ICON.chevronDown : ICON.chevronUp).size(14).flex_none().text_color(gh.fgMuted))
          .child(div().text_size(13).font_semibold().text_color(gh.fgStrong).child("Sub-issues"))
          .child(div().px(6).py(0.5).rounded(10).bg(gh.counterBg).text_size(11).font_semibold().text_color(gh.fgMuted).child(`${completed} of ${total}`))
          .child(div().w(64).h(5).rounded(3).bg(gh.raised).overflow_hidden()
            .child(div().h_full().w(`${pct}%`).bg(gh.mergedBg)))
          .child(div().flex_1())
          .child(h_flex().id("ghv-subissues-add").px(7).h(22).gap(4).items_center().rounded(5)
            .bg(gh.raised).border_1().border_color(gh.border)
            .cursor_pointer().hover((s) => s.bg(gh.hover))
            .tooltip("Create sub-issue")
            .on_click((_e, cx2) => { cx2.stop_propagation(); this.openSidebarPicker("createSubIssue", cx2); })
            .child(svg(ICON.plusCircle).size(12).text_color(gh.fgMuted))
            .child(div().text_size(11.5).font_medium().text_color(gh.fg).child("Add"))))
        .when(Boolean(subBody), (el) => el.child(subBody)));
  }

  mentionParts(m, gh) {
    const [icon, color] = m.kind === "pr"
      ? (m.state === "MERGED" ? [ICON.prMerged, gh.mergedIcon] : m.state === "CLOSED" ? [ICON.prClosed, gh.closedIcon] : m.isDraft ? [ICON.prDraft, gh.draftIcon] : [ICON.prOpen, gh.openIcon])
      : (m.state === "CLOSED" ? [ICON.issueClosed, gh.mergedIcon] : [ICON.issueOpen, gh.openIcon]);
    const sameRepo = String(m.repoName || "").toLowerCase() === String(this.p?.repoName || "").toLowerCase();
    return {
      icon, color,
      refText: sameRepo ? `#${m.number}` : `${m.repoName}#${m.number}`,
      open: () => openGhTab(m.kind, {
        repoName: m.repoName,
        repo: sameRepo ? (this.p?.repo || null) : null,
        number: m.number,
        title: m.title,
        url: m.url,
      }),
    };
  }

  renderMentionsCard(gh, showAvatars, cx) {
    const list = this.mentions ?? [];
    if (!list.length) return null;
    const curRepo = String(this.p?.repoName || "").toLowerCase();
    const mentionsBody = this.wrapCollapsible("mentions", this.mentionsExpanded, () =>
      v_flex().w_full().children(list.map((m, idx) => {
        const { icon, color, refText, open } = this.mentionParts(m, gh);
        return h_flex().id(`ghv-mention-${idx}`).w_full().px(14).py(10).gap(10).items_center()
          .border_t(1).border_color(gh.borderSubtle)
          .cursor_pointer().hover((s) => s.bg(gh.surface))
          .on_click(open)
          .child(svg(icon).size(15).flex_none().text_color(color))
          .child(h_flex().flex_1().min_w(0).gap(6).items_center().flex_wrap()
            .child(div().min_w(0).truncate().text_size(13).font_medium().text_color(gh.fgStrong).child(m.title))
            .child(div().flex_none().text_size(13).text_color(gh.fgMuted).child(refText))
            .when(m.willCloseTarget, (el) => el.child(
              div().flex_none().px(7).py(1).rounded(12).border_1().border_color(gh.border)
                .bg(gh.surface).text_size(11).font_medium().text_color(gh.fgMuted)
                .child("Closes this issue")
            )))
          .when(Boolean(m.at), (el) => el.child(
            div().flex_none().text_size(12).text_color(gh.fgMuted).child(ago(m.at))
          ));
      })), list.length * 40);

    return div().id("ghv-mentions-wrap").flex_none().w_full().pt(14).when(showAvatars, (el) => el.pl(48))
      .child(v_flex().id("ghv-mentions").w_full().rounded(6).border_1().border_color(gh.borderMuted).bg(gh.canvas).overflow_hidden()
        .child(h_flex().id("ghv-mentions-hdr").w_full().px(14).py(10).gap(8).items_center()
          .cursor_pointer().hover((s) => s.bg(gh.surface))
          .on_click((_e, cx2) => this.toggleCollapsible("mentions", this.mentionsExpanded, (v) => { this.mentionsExpanded = v; }, cx2))
          .child(svg(this.mentionsExpanded ? ICON.chevronDown : ICON.chevronUp).size(14).flex_none().text_color(gh.fgMuted))
          .child(div().text_size(13).font_semibold().text_color(gh.fgStrong).child("Mentioned in"))
          .child(div().px(6).py(0.5).rounded(10).bg(gh.counterBg).text_size(11).font_semibold().text_color(gh.fgMuted).child(String(list.length))))
        .when(Boolean(mentionsBody), (el) => el.child(mentionsBody)));
  }

  renderTimelineEvent(ev, showAvatars, gh, mono, isPr, cx) {
    const iconColPad = showAvatars ? 51 : 11;
    let actorIdx = 0;
    const actorLink = (login) =>
      div().id(`${ev.id}-actor-${actorIdx++}`).font_semibold().text_color(gh.fgStrong)
        .cursor_pointer().hover((s) => s.text_color(gh.link).underline())
        .on_click(() => openUrl(`https://github.com/${login}`))
        .child(login);
    const badge = (iconPath, iconFg = gh.fgMuted, bg = gh.raised, border = gh.borderMuted) =>
      div().flex_none().size(28).rounded(14).bg(bg)
        .when(Boolean(border), (el) => el.border_1().border_color(border))
        .flex().items_center().justify_center()
        .child(svg(iconPath).size(14).text_color(iconFg));

    const t = ev.eventType;
    let iconBadge = badge(ICON.commit);
    let content = [];

    if (t === "assigned" || t === "unassigned") {
      iconBadge = badge(ICON.person);
      const self = ev.target && ev.target.toLowerCase() === ev.actor.toLowerCase();
      content = [
        this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20),
        actorLink(ev.actor),
        div().child(
          t === "assigned"
            ? (self ? "self-assigned this" : "assigned")
            : (self ? "removed their assignment" : "unassigned")
        ),
        ...(!self && ev.target ? [actorLink(ev.target)] : []),
      ];
    } else if (t === "labeled" || t === "unlabeled") {
      iconBadge = badge(ICON.tag);
      const hex = ev.label?.color && /^[0-9a-f]{6}$/i.test(ev.label.color) ? `#${ev.label.color}` : null;
      content = [
        this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20),
        actorLink(ev.actor),
        div().child(t === "labeled" ? "added" : "removed"),
        div().px(8).py(1).rounded(12).text_size(11.5).font_medium()
          .bg(hex ? `${hex}26` : gh.raised).border_1().border_color(hex ? `${hex}66` : gh.border).text_color(hex ?? gh.fgMuted)
          .child(ev.label?.name || ""),
      ];
    } else if (t === "referenced" && ev.commit) {
      const cm = ev.commit;
      const expKey = `ref:${cm.oid}:${ev.id}`;
      const isExpanded = this.expandedCommits.has(expKey);
      return v_flex().id(ev.id).flex_none().w_full().gap(4)
        .child(h_flex().w_full().pl(iconColPad).pr(4).py(4).gap(10).items_center()
          .child(badge(ICON.commit))
          .child(h_flex().flex_1().min_w(0).gap(6).items_center().flex_wrap().text_size(13).text_color(gh.fgMuted)
            .child(this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20))
            .child(actorLink(ev.actor))
            .child(div().child(`added a commit that references this ${isPr ? "pull request" : "issue"}`))
            .when(Boolean(ev.at), (el) => el.child(div().child(ago(ev.at))))))
        .child(h_flex().w_full().pl(iconColPad + 38).pr(4).gap(8).items_center()
          .child(h_flex().flex_1().min_w(0).gap(6).items_center()
            .child(div().id(`${ev.id}-hl`).min_w(0).truncate()
              .font_family(mono).text_size(12).text_color(gh.fgMuted)
              .cursor_pointer().hover((s) => s.text_color(gh.link).underline())
              .tooltip(cm.headline)
              .on_click(() => this.openCommit(cm))
              .child(cm.headline))
            .when(Boolean(cm.body), (el) => el.child(
              div().id(`${ev.id}-more`).flex_none().px(5).py(0.5).rounded(4)
                .bg(gh.raised).border_1().border_color(gh.borderMuted)
                .text_size(10.5).font_semibold().text_color(gh.fgMuted)
                .cursor_pointer().hover((s) => s.bg(gh.hover).text_color(gh.fgStrong))
                .on_click((_e, cx2) => {
                  if (this.expandedCommits.has(expKey)) this.expandedCommits.delete(expKey);
                  else this.expandedCommits.add(expKey);
                  cx2.notify();
                })
                .child("…")
            )))
          .child(div().id(`${ev.id}-sha`).flex_none().font_family(mono).text_size(12).text_color(gh.fgMuted)
            .cursor_pointer().hover((s) => s.text_color(gh.link).underline())
            .on_click(() => this.openCommit(cm))
            .child(cm.shortOid)))
        .when(isExpanded && Boolean(cm.body), (el) => el.child(
          div().w_full().pl(iconColPad + 38).pr(4).pt(2)
            .child(div().w_full().px(12).py(8).rounded(6).bg(gh.surface).border_1().border_color(gh.borderMuted)
              .font_family(mono).text_size(12).line_height(1.45).text_color(gh.fgMuted)
              .child(cm.body))
        ));
    } else if (t === "closed") {
      const notPlanned = ev.stateReason === "NOT_PLANNED";
      const completed = ev.stateReason === "COMPLETED";
      iconBadge = isPr
        ? badge(ICON.prClosed, "#ffffff", gh.closedBg, null)
        : badge(ICON.issueClosed, "#ffffff", notPlanned ? gh.draftBg : gh.mergedBg, null);
      content = [
        this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20),
        actorLink(ev.actor),
        div().child(notPlanned ? "closed this as not planned" : completed ? "closed this as completed" : "closed this"),
      ];
    } else if (t === "reopened") {
      iconBadge = badge(isPr ? ICON.prOpen : ICON.issueOpen, "#ffffff", gh.openBg, null);
      content = [
        this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20),
        actorLink(ev.actor),
        div().child("reopened this"),
      ];
    } else if (t === "merged") {
      const viewerPermission = String(this.repoMergeMeta?.viewerPermission || "").toUpperCase();
      const hasWriteAccess = !viewerPermission || !["READ", "NONE"].includes(viewerPermission);
      const prState = String(this.pr?.state || this.issue?.state || "").toUpperCase();
      const canRevert = isPr && prState === "MERGED" && hasWriteAccess && Boolean(this.prMeta?.id);
      return v_flex().id(ev.id).flex_none().w_full()
        .child(h_flex().w_full().pl(iconColPad).pr(4).py(6).gap(10).items_center()
          .child(badge(ICON.prMerged, "#ffffff", gh.mergedBg, null))
          .child(h_flex().flex_1().min_w(0).gap(6).items_center().flex_wrap().text_size(13).text_color(gh.fgMuted)
            .child(this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20))
            .child(actorLink(ev.actor))
            .child(div().child("merged commit"))
            .when(Boolean(ev.commitShort), (el) => el.child(
              div().id(`${ev.id}-sha`).font_family(mono).font_semibold().text_size(12).text_color(gh.fgStrong)
                .when(Boolean(ev.commitOid || ev.commitUrl), (c) => c.cursor_pointer().hover((s) => s.text_color(gh.link).underline())
                  .on_click(() => this.openCommit({
                    oid: ev.commitOid,
                    shortOid: ev.commitShort,
                    headline: this.p?.number ? `Merge pull request #${this.p.number}` : "",
                    author: ev.actor,
                    at: ev.at,
                    url: ev.commitUrl,
                  })))
                .child(ev.commitShort)
            ))
            .child(div().child("into"))
            .child(div().px(6).py(1).rounded(5).bg(gh.branchBg).font_family(mono).text_size(11.5).text_color(gh.branchFg).child(ev.mergeRefName || "main"))
            .when(Boolean(ev.at), (el) => el.child(div().child(ago(ev.at)))))
          .when(canRevert, (el) => el.child(
            h_flex().id(`${ev.id}-revert`).flex_none().h(28).px(12).rounded(6)
              .bg(gh.raised).border_1().border_color(gh.border)
              .text_size(12).font_semibold().text_color(gh.fg).items_center()
              .tooltip("Create a new pull request to revert these changes")
              .when(!this.reverting, (b) => b.cursor_pointer().hover((s) => s.bg(gh.hover)).on_click((_e, cx2) => this.revertPullRequest(cx2)))
              .when(this.reverting, (b) => b.opacity(0.6))
              .child(this.reverting ? "Reverting…" : "Revert")
          )))
        .child(div().w_full().mt(4).h(2).bg(gh.borderMuted));
    } else if (t === "head_ref_deleted" || t === "head_ref_restored") {
      const viewerPermission = String(this.repoMergeMeta?.viewerPermission || "").toUpperCase();
      const hasWriteAccess = !viewerPermission || !["READ", "NONE"].includes(viewerPermission);
      const branch = ev.headRefName || this.pr?.headRefName || "";
      const lastDeletedId = t === "head_ref_deleted"
        ? ([...this.timeline].reverse().find((x) => x.kind === "timeline_event" && x.eventType === "head_ref_deleted")?.id ?? null)
        : null;
      const canRestore = t === "head_ref_deleted"
        && ev.id === lastDeletedId
        && Boolean(branch)
        && Boolean(this.prMeta?.headRefOid)
        && !this.prMeta?.headRefExists
        && !this.prMeta?.isCrossRepository
        && hasWriteAccess;
      return v_flex().id(ev.id).flex_none().w_full()
        .child(h_flex().w_full().pl(iconColPad).pr(4).py(6).gap(10).items_center()
          .child(badge(ICON.gitBranch))
          .child(h_flex().flex_1().min_w(0).gap(6).items_center().flex_wrap().text_size(13).text_color(gh.fgMuted)
            .child(this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20))
            .child(actorLink(ev.actor))
            .child(div().child(t === "head_ref_deleted" ? "deleted the" : "restored the"))
            .when(Boolean(branch), (el) => el.child(
              div().px(6).py(1).rounded(5).bg(gh.branchBg).font_family(mono).text_size(11.5).text_color(gh.branchFg).child(branch)
            ))
            .child(div().child("branch"))
            .when(Boolean(ev.at), (el) => el.child(div().child(ago(ev.at)))))
          .when(canRestore, (el) => el.child(
            h_flex().id(`${ev.id}-restore`).flex_none().h(28).px(12).rounded(6)
              .bg(gh.raised).border_1().border_color(gh.border)
              .text_size(12).font_semibold().text_color(gh.fg).items_center()
              .tooltip(`Restore ${branch} at ${String(this.prMeta.headRefOid).slice(0, 7)}`)
              .when(!this.branchBusy, (b) => b.cursor_pointer().hover((s) => s.bg(gh.hover)).on_click((_e, cx2) => this.restoreHeadBranch(branch, cx2)))
              .when(Boolean(this.branchBusy), (b) => b.opacity(0.6))
              .child(this.branchBusy === "restore" ? "Restoring…" : "Restore branch")
          )))
        .when(t === "head_ref_deleted", (el) => el.child(div().w_full().pl(showAvatars ? 48 : 0).mt(2).child(div().w_full().h(1).bg(gh.borderSubtle))));
    } else if (t === "ready_for_review" || t === "convert_to_draft") {
      iconBadge = badge(t === "ready_for_review" ? ICON.eye : ICON.prDraft);
      content = [
        this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20),
        actorLink(ev.actor),
        div().child(t === "ready_for_review" ? "marked this pull request as ready for review" : "marked this pull request as draft"),
      ];
    } else if (t === "review_requested" || t === "review_request_removed") {
      iconBadge = badge(ICON.eye);
      content = [
        this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20),
        actorLink(ev.actor),
        div().child(t === "review_requested" ? "requested a review from" : "removed review request for"),
        actorLink(ev.target),
      ];
    } else if (t === "milestoned" || t === "demilestoned") {
      iconBadge = badge(ICON.milestone);
      content = [
        this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20),
        actorLink(ev.actor),
        div().child(t === "milestoned" ? "added this to the" : "removed this from the"),
        div().font_semibold().text_color(gh.fgStrong).child(ev.milestoneTitle),
        div().child("milestone"),
      ];
    } else if (t === "renamed") {
      iconBadge = badge(ICON.pencil);
      content = [
        this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20),
        actorLink(ev.actor),
        div().child("changed the title"),
        div().text_color(gh.fgSubtle).child(ev.previousTitle),
        div().child("→"),
        div().font_semibold().text_color(gh.fgStrong).child(ev.currentTitle),
      ];
    } else if (t === "locked" || t === "unlocked") {
      iconBadge = badge(t === "locked" ? ICON.lock : ICON.unlock);
      const reason = ev.lockReason ? ` as ${String(ev.lockReason).toLowerCase().replace(/_/g, " ")}` : "";
      content = [
        this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20),
        actorLink(ev.actor),
        div().child(t === "locked" ? `locked${reason} and limited conversation to collaborators` : "unlocked this conversation"),
      ];
    } else {
      return div();
    }

    return h_flex().id(ev.id).flex_none().w_full().pl(iconColPad).pr(4).py(4).gap(10).items_center()
      .child(iconBadge)
      .child(h_flex().flex_1().min_w(0).gap(6).items_center().flex_wrap().text_size(13).text_color(gh.fgMuted)
        .children(content)
        .when(Boolean(ev.at), (el) => el.child(div().child(ago(ev.at)))));
  }

  renderMentionGroup(group, showAvatars, gh, mono, isPr, cx) {
    const entries = group.entries ?? [];
    if (!entries.length) return div();
    const iconColPad = showAvatars ? 51 : 11;
    const curRepo = String(this.p?.repoName || "").toLowerCase();
    const prs = entries.filter((e) => e.kind === "pr");
    const issues = entries.filter((e) => e.kind === "issue");
    const commits = entries.filter((e) => e.kind === "commit");
    const singleCommitOnly = entries.length === 1 && commits.length === 1;
    const parts = [];
    if (prs.length) parts.push(`${prs.length} pull request${prs.length === 1 ? "" : "s"}`);
    if (issues.length) parts.push(`${issues.length} issue${issues.length === 1 ? "" : "s"}`);
    if (commits.length) parts.push(`${commits.length} commit${commits.length === 1 ? "" : "s"}`);
    const summaryText = group.willClose
      ? `linked a pull request that will close this ${isPr ? "pull request" : "issue"}`
      : singleCommitOnly
        ? `added a commit that references this ${isPr ? "pull request" : "issue"}`
        : `mentioned this in ${parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0]}`;
    const expanded = this.expandedMentionGroups.has(group.id);
    const mgKey = `mg:${group.id}`;
    const toggle = (cx2) => this.toggleCollapsible(mgKey, expanded, (nextOpen) => {
      if (nextOpen) this.expandedMentionGroups.add(group.id);
      else this.expandedMentionGroups.delete(group.id);
    }, cx2);
    const ordered = [...prs, ...issues, ...commits];
    const mgBody = this.wrapCollapsible(mgKey, expanded, () =>
      v_flex().w_full().pl(iconColPad + 38).pr(4).pt(2).gap(6).children(ordered.map((en, idx) => {
        if (en.kind === "commit") {
          const cm = en.commit;
          const expKey = `mg:${group.id}:${cm.oid}`;
          const isBodyOpen = this.expandedCommits.has(expKey);
          const cmBody = cm.body ? this.wrapCollapsible(`cmb:${expKey}`, isBodyOpen, () =>
            div().w_full().pl(22)
              .child(div().w_full().px(12).py(8).rounded(6).bg(gh.surface).border_1().border_color(gh.borderMuted)
                .font_family(mono).text_size(12).line_height(1.45).text_color(gh.fgMuted)
                .child(cm.body)), 64) : null;
          return v_flex().id(`${group.id}-i${idx}`).w_full().gap(4)
            .child(h_flex().w_full().gap(8).items_center()
              .child(svg(ICON.commit).size(14).flex_none().text_color(gh.fgMuted))
              .child(h_flex().flex_1().min_w(0).gap(6).items_center()
                .child(div().id(`${group.id}-hl-${idx}`).min_w(0).truncate()
                  .font_family(mono).text_size(12.5).text_color(gh.fgStrong)
                  .cursor_pointer().hover((s) => s.text_color(gh.link).underline())
                  .tooltip(cm.headline)
                  .on_click(() => this.openCommit(cm))
                  .child(cm.headline))
                .when(Boolean(cm.body), (el) => el.child(
                  div().id(`${group.id}-more-${idx}`).flex_none().px(5).py(0.5).rounded(4)
                    .bg(gh.raised).border_1().border_color(gh.borderMuted)
                    .text_size(10.5).font_semibold().text_color(gh.fgMuted)
                    .cursor_pointer().hover((s) => s.bg(gh.hover).text_color(gh.fgStrong))
                    .on_click((_e, cx2) => this.toggleCollapsible(`cmb:${expKey}`, isBodyOpen, (v) => {
                      if (v) this.expandedCommits.add(expKey);
                      else this.expandedCommits.delete(expKey);
                    }, cx2))
                    .child("…")
                )))
              .child(div().id(`${group.id}-sha-${idx}`).flex_none().font_family(mono).text_size(12).text_color(gh.fgMuted)
                .cursor_pointer().hover((s) => s.text_color(gh.link).underline())
                .on_click(() => this.openCommit(cm))
                .child(cm.shortOid)))
            .when(Boolean(cmBody), (el) => el.child(cmBody));
        }
        const m = en.source;
        const { icon, color, refText, open } = this.mentionParts(m, gh);
        return h_flex().id(`${group.id}-i${idx}`).w_full().gap(8).items_center()
          .cursor_pointer()
          .on_click(open)
          .child(svg(icon).size(14).flex_none().text_color(color))
          .child(h_flex().flex_1().min_w(0).gap(6).items_center().flex_wrap()
            .child(div().min_w(0).truncate().text_size(13).font_medium().text_color(gh.fgStrong)
              .hover((s) => s.text_color(gh.link).underline())
              .child(m.title))
            .child(div().flex_none().text_size(13).text_color(gh.fgMuted).child(refText))
            .when(m.willCloseTarget, (el) => el.child(
              div().flex_none().px(7).py(1).rounded(12).border_1().border_color(gh.border)
                .bg(gh.surface).text_size(11).font_medium().text_color(gh.fgMuted)
                .child("Closes this issue")
            )));
      })), ordered.length * 28 + 8);

    return v_flex().id(group.id).flex_none().w_full().gap(4)
      .child(h_flex().id(`${group.id}-hdr`).w_full().pl(iconColPad).pr(4).py(4).gap(10).items_center().cursor_pointer()
        .on_click((_e, cx2) => toggle(cx2))
        .child(div().flex_none().size(28).rounded(14).bg(gh.raised).border_1().border_color(gh.borderMuted)
          .flex().items_center().justify_center()
          .child(svg(singleCommitOnly ? ICON.commit : ICON.external).size(14).text_color(gh.fgMuted)))
        .child(h_flex().flex_1().min_w(0).gap(6).items_center().flex_wrap().text_size(13).text_color(gh.fgMuted)
          .child(this.renderAvatar(group.actor, group.avatarUrl, gh, 20))
          .child(div().id(`${group.id}-actor`).font_semibold().text_color(gh.fgStrong)
            .cursor_pointer().hover((s) => s.text_color(gh.link).underline())
            .on_click((_e, cx2) => { cx2.stop_propagation(); openUrl(`https://github.com/${group.actor}`); })
            .child(group.actor))
          .child(div().child(summaryText))
          .when(Boolean(group.at), (el) => el.child(div().child(ago(group.at)))))
        .child(h_flex().id(`${group.id}-toggle`).flex_none().px(8).h(24).gap(5).items_center().rounded(6)
          .bg(gh.raised).border_1().border_color(gh.border)
          .cursor_pointer().hover((s) => s.bg(gh.hover).text_color(gh.fgStrong))
          .text_size(11.5).font_medium().text_color(gh.fgMuted)
          .child(div().text_size(10).child(expanded ? "▾" : "▸"))
          .child(expanded ? "Hide" : `Show ${entries.length}`)))
      .when(Boolean(mgBody), (el) => el.child(mgBody));
  }

  renderStackEvent(ev, showAvatars, gh) {
    const iconColPad = showAvatars ? 51 : 11;
    const repoName = this.p?.repoName || "";
    const verb = ev.action === "removed"
      ? "removed this pull request from"
      : "added this pull request to";
    const stackUrl = ev.stackNumber && repoName
      ? `https://github.com/${repoName}/stacks/${ev.stackNumber}`
      : "";
    return h_flex().id(ev.id).flex_none().w_full().pl(iconColPad).pr(4).py(4).gap(10).items_center()
      .child(div().flex_none().size(28).rounded(14).bg(gh.raised).border_1().border_color(gh.borderMuted)
        .flex().items_center().justify_center()
        .child(svg(ICON.stack).size(14).text_color(gh.fgMuted)))
      .child(h_flex().flex_1().min_w(0).gap(6).items_center().flex_wrap().text_size(13).text_color(gh.fgMuted)
        .child(this.renderAvatar(ev.actor, ev.avatarUrl, gh, 20))
        .child(div().id(`${ev.id}-actor`).font_semibold().text_color(gh.fgStrong)
          .cursor_pointer().hover((s) => s.text_color(gh.link).underline())
          .on_click(() => openUrl(`https://github.com/${ev.actor}`))
          .child(ev.actor))
        .child(div().child(verb))
        .when(Boolean(ev.stackNumber), (el) => el.child(
          div().id(`${ev.id}-stack`).font_medium().text_color(gh.fg).underline()
            .when(Boolean(stackUrl), (u) => u.cursor_pointer().hover((s) => s.text_color(gh.link))
              .on_click(() => openUrl(stackUrl)))
            .child(`stack #${ev.stackNumber}`)
        ))
        .when(!ev.stackNumber, (el) => el.child(div().child("a stack")))
        .when(Boolean(ev.at), (el) => el.child(div().child(ago(ev.at)))));
  }

  renderCommitGroup(group, showAvatars, gh, mono, cx) {
    const commits = group.commits ?? [];
    if (!commits.length) return div();
    const authorNames = [];
    const seenAuthors = new Set();
    for (const cm of commits) {
      const a0 = cm.authors?.[0];
      const name = a0?.login || a0?.name || "unknown";
      if (!seenAuthors.has(name)) {
        seenAuthors.add(name);
        authorNames.push(name);
      }
    }
    const primaryAuthor = authorNames[0] || "unknown";
    const othersSuffix = authorNames.length > 1 ? " and others" : "";
    const countLabel = `${commits.length} commit${commits.length === 1 ? "" : "s"}`;
    const railPad = showAvatars ? 64 : 24;
    const iconColPad = showAvatars ? 51 : 11;
    const commitIconPad = showAvatars ? 57 : 17;
    const groupExpanded = this.expandedCommitGroups.has(group.id);
    const cgKey = `cg:${group.id}`;
    const toggleGroup = (cx2) => this.toggleCollapsible(cgKey, groupExpanded, (nextOpen) => {
      if (nextOpen) this.expandedCommitGroups.add(group.id);
      else this.expandedCommitGroups.delete(group.id);
    }, cx2);
    const cgBody = this.wrapCollapsible(cgKey, groupExpanded, () =>
      v_flex().w_full().children(commits.map((cm, ci) => {
        const copyId = `cm-cp-${cm.oid}`;
        const isCopied = this.copiedKey === copyId;
        const isExpanded = this.expandedCommits.has(cm.oid);
        const statusEl = this.renderCommitStatusIcon(cm.statusState, gh);
        const avatarsEl = this.renderCommitAvatars(cm.authors, gh, 18);
        return v_flex().id(`${group.id}-c${ci}`).flex_none().w_full()
          .child(div().flex_none().w_full().pl(railPad).h(6).child(div().w(2).h_full().bg(gh.borderMuted)))
          .child(h_flex().w_full().pl(commitIconPad).pr(4).py(3).gap(10).items_center()
            .child(div().flex_none().w(16).flex().items_center().justify_center()
              .child(svg(ICON.commit).size(15).text_color(gh.fgMuted)))
            .when(Boolean(avatarsEl), (el) => el.child(avatarsEl))
            .child(h_flex().flex_1().min_w(0).gap(6).items_center()
              .child(div().id(`${group.id}-msg-${ci}`).min_w(0).truncate()
                .font_family(mono).text_size(12.5).text_color(gh.fgMuted)
                .cursor_pointer().hover((s) => s.text_color(gh.link).underline())
                .tooltip(cm.headline)
                .on_click(() => this.openCommit(cm))
                .child(cm.headline))
              .when(Boolean(cm.body), (el) => el.child(
                div().id(`${group.id}-more-${ci}`).flex_none().px(5).py(0.5).rounded(4)
                  .bg(gh.raised).border_1().border_color(gh.borderMuted)
                  .text_size(10.5).font_semibold().text_color(gh.fgMuted)
                  .cursor_pointer().hover((s) => s.bg(gh.hover).text_color(gh.fgStrong))
                  .tooltip(isExpanded ? "Hide commit details" : "Show commit details")
                  .on_click((_e, cx2) => {
                    if (this.expandedCommits.has(cm.oid)) this.expandedCommits.delete(cm.oid);
                    else this.expandedCommits.add(cm.oid);
                    cx2.notify();
                  })
                  .child("…")
              )))
            .child(h_flex().flex_none().gap(6).items_center()
              .when(Boolean(statusEl), (el) => el.child(statusEl))
              .child(div().id(copyId).size(22).rounded(5).flex().items_center().justify_center()
                .cursor_pointer().hover((s) => s.bg(gh.hover))
                .tooltip(isCopied ? "SHA copied!" : `Copy full SHA: ${cm.oid}`)
                .on_click((_e, cx2) => this.copyWithFeedback(copyId, cm.oid, cx2))
                .child(svg(isCopied ? ICON.check : ICON.copy).size(12).text_color(isCopied ? gh.openIcon : gh.fgMuted)))
              .child(div().id(`${group.id}-sha-${ci}`).flex_none().font_family(mono).text_size(12).text_color(gh.fgMuted)
                .cursor_pointer().hover((s) => s.text_color(gh.link).underline())
                .tooltip(`View commit ${cm.shortOid} in Herdr`)
                .on_click(() => this.openCommit(cm))
                .child(cm.shortOid))))
          .when(isExpanded && Boolean(cm.body), (el) => el.child(
            div().w_full().pl(showAvatars ? 84 : 44).pr(4).pt(4).pb(2)
              .child(div().w_full().px(12).py(8).rounded(6).bg(gh.surface).border_1().border_color(gh.borderMuted)
                .font_family(mono).text_size(12).line_height(1.45).text_color(gh.fgMuted)
                .child(cm.body))
          ));
      })), commits.length * 34);

    return v_flex().id(group.id).flex_none().w_full()
      // Header row aligned with vertical timeline rail (click to expand/collapse)
      .child(h_flex().id(`${group.id}-hdr`).w_full().pl(iconColPad).pr(4).py(4).gap(10).items_center().cursor_pointer()
        .on_click((_e, cx2) => toggleGroup(cx2))
        .child(div().flex_none().size(28).rounded(14).bg(gh.raised).border_1().border_color(gh.borderMuted)
          .flex().items_center().justify_center()
          .child(svg(ICON.repoPush).size(14).text_color(gh.fgMuted)))
        .child(h_flex().flex_1().min_w(0).gap(5).items_center().flex_wrap().text_size(13).text_color(gh.fgMuted)
          .child(div().font_semibold().text_color(gh.fgStrong).child(primaryAuthor))
          .when(Boolean(othersSuffix), (el) => el.child(div().child(othersSuffix)))
          .child(div().child(`added ${countLabel}`))
          .when(Boolean(group.at), (el) => el.child(div().child(ago(group.at)))))
        .child(h_flex().id(`${group.id}-toggle`).flex_none().px(8).h(24).gap(5).items_center().rounded(6)
          .bg(gh.raised).border_1().border_color(gh.border)
          .cursor_pointer().hover((s) => s.bg(gh.hover).text_color(gh.fgStrong))
          .text_size(11.5).font_medium().text_color(gh.fgMuted)
          .child(div().text_size(10).child(groupExpanded ? "▾" : "▸"))
          .child(groupExpanded ? "Hide commits" : "Show commits")))
      // Commit rows (collapsed by default, smooth slide animation)
      .when(Boolean(cgBody), (el) => el.child(cgBody));
  }

  renderCommitsTab(gh, cx) {
    const commits = this.commits ?? [];
    const mono = settings().font_family ?? "JetBrains Mono";
    if (!commits.length) return div().p(24).text_color(gh.fgMuted).child("No commits");

    // Group commits by date preserving chronological order
    const dayGroups = [];
    for (const cm of commits) {
      const label = formatCommitDate(cm.committedDate || cm.at);
      const prev = dayGroups[dayGroups.length - 1];
      if (prev && prev.label === label) prev.commits.push(cm);
      else dayGroups.push({ label, commits: [cm] });
    }

    return v_flex().flex_none().w_full().max_w(1012).gap(16)
      .when(this.commitsTotalCount > commits.length, (el) => el.child(
        div().px(12).py(8).rounded(6).bg(gh.surface).border_1().border_color(gh.borderMuted)
          .text_size(12).text_color(gh.fgMuted)
          .child(`Showing first ${commits.length} of ${this.commitsTotalCount} commits (open in browser to view all).`)
      ))
      .children(dayGroups.map((dg, gi) =>
        v_flex().id(`cmday-${gi}`).flex_none().w_full().gap(8)
          .child(h_flex().gap(8).items_center().text_size(13).text_color(gh.fgMuted)
            .child(svg(ICON.commit).size(15).text_color(gh.fgMuted))
            .child(div().font_medium().child(`Commits on ${dg.label}`)))
          .child(v_flex().flex_none().w_full().rounded(6).border_1().border_color(gh.border).bg(gh.canvas).overflow_hidden()
            .children(dg.commits.map((cm, ci) => {
              const copyId = `cmtab-cp-${cm.oid}`;
              const isCopied = this.copiedKey === copyId;
              const isExpanded = this.expandedCommits.has(`tab:${cm.oid}`);
              const statusEl = this.renderCommitStatusIcon(cm.statusState, gh);
              const avatarsEl = this.renderCommitAvatars(cm.authors, gh, 20);
              const authorLabel = (cm.authors ?? []).map((a) => a.login || a.name).filter(Boolean).join(", ") || "unknown";
              return v_flex().id(`cmtab-${gi}-${ci}`).flex_none().w_full().px(16).py(12).gap(6)
                .when(ci > 0, (el) => el.border_t(1).border_color(gh.borderMuted))
                .hover((s) => s.bg(`${gh.surface}80`))
                .child(h_flex().w_full().gap(10).items_center()
                  .child(v_flex().flex_1().min_w(0).gap(4)
                    .child(h_flex().w_full().gap(8).items_center()
                      .child(div().id(`cmtab-hl-${gi}-${ci}`).min_w(0).truncate()
                        .text_size(13.5).font_semibold().text_color(gh.fgStrong)
                        .cursor_pointer().hover((s) => s.text_color(gh.link).underline())
                        .on_click(() => this.openCommit(cm))
                        .child(cm.headline))
                      .when(Boolean(cm.body), (el) => el.child(
                        div().id(`cmtab-more-${gi}-${ci}`).flex_none().px(6).py(1).rounded(4)
                          .bg(gh.raised).border_1().border_color(gh.borderMuted)
                          .text_size(10.5).font_semibold().text_color(gh.fgMuted)
                          .cursor_pointer().hover((s) => s.bg(gh.hover).text_color(gh.fgStrong))
                          .on_click((_e, cx2) => {
                            const k = `tab:${cm.oid}`;
                            if (this.expandedCommits.has(k)) this.expandedCommits.delete(k);
                            else this.expandedCommits.add(k);
                            cx2.notify();
                          })
                          .child("…")
                      )))
                    .child(h_flex().gap(6).items_center().text_size(12).text_color(gh.fgMuted)
                      .when(Boolean(avatarsEl), (el) => el.child(avatarsEl))
                      .child(div().font_semibold().text_color(gh.fg).child(authorLabel))
                      .when(Boolean(cm.at), (el) => el.child(div().child(`committed ${ago(cm.at)}`)))))
                  .child(h_flex().flex_none().gap(6).items_center()
                    .when(Boolean(statusEl), (el) => el.child(statusEl))
                    .child(h_flex().flex_none().rounded(6).border_1().border_color(gh.border).bg(gh.raised).overflow_hidden()
                      .child(div().id(copyId).px(7).h(26).flex().items_center().justify_center()
                        .cursor_pointer().hover((s) => s.bg(gh.hover))
                        .tooltip(isCopied ? "SHA copied!" : `Copy full SHA: ${cm.oid}`)
                        .on_click((_e, cx2) => this.copyWithFeedback(copyId, cm.oid, cx2))
                        .child(svg(isCopied ? ICON.check : ICON.copy).size(12).text_color(isCopied ? gh.openIcon : gh.fgMuted)))
                      .child(div().id(`cmtab-sha-${gi}-${ci}`).px(8).h(26).flex().items_center().justify_center()
                        .border_l(1).border_color(gh.border)
                        .font_family(mono).text_size(12).text_color(gh.link)
                        .cursor_pointer().hover((s) => s.bg(gh.hover))
                        .on_click(() => this.openCommit(cm))
                        .child(cm.shortOid)))))
                .when(isExpanded && Boolean(cm.body), (el) => el.child(
                  div().mt(4).px(12).py(8).rounded(6).bg(gh.surface).border_1().border_color(gh.borderMuted)
                    .font_family(mono).text_size(12).line_height(1.45).text_color(gh.fgMuted)
                    .child(cm.body)
                ));
            })))
      ));
  }
};
