// What the GitHub and Linear viewers share: media state and downloads, video clips,
// the image lightbox and compare pick, and markdown block rendering.
// A viewer extends RichView and supplies `rich` (its names, sizes and palette keys),
// palette(), openLink(url), lightboxTitle(), commentBodies() and makeLinkCtx(parsed).
import { View, div, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, settings, checking, nextCommand } from "herdr";
import { fetchMedia, savedMedia, compactMedia, fetchAvatar, prepareVideoClip } from "./media.js";
import { below, drawNear } from "./near.js";
import { renderMarkdownBlocks, renderInlineText, prewarmBlocks } from "./markdown.js";
import { blockActions, copyWithFeedback, initBlocks } from "./blocks.js";
import { openLightbox } from "./lightbox.js";
import { highlightCode, highlightKey } from "./highlight.js";
import { renderMermaidDiagram, mermaidKey } from "./diagrams.js";
import { cleanImageLabel, fmtDur, openExternal } from "./util.js";

export class RichView extends View {
  // State and timers every viewer needs. False under `herdr-app check`, which stops there.
  initRich(cx) {
    this.media = new Map();       // url -> { status: "loading"|"ready"|"error", data?, error? }
    this.waitingMedia = new Set(); // urls drawn as still loading; a view that draws only a part empties it first
    this.avatars = new Map();     // avatar_url -> relPath
    this.playing = new Set();     // url -> currently playing inline animated WebP
    this.ended = new Set();       // url -> finished playing once (frozen on final frame)
    this.looping = new Set();     // url -> user explicitly opted into looping
    this.playStarted = new Map(); // url -> ms timestamp when current inline playback started
    this.converting = new Set();  // url -> currently running ffmpeg clip conversion
    this._imgDownAlt = false;
    initBlocks(this);
    this.taskError = null;
    this.registerTab();
    if (checking()) return false;
    cx.timer.every(120, (cx) => {
      if (this.playing.size === 0) return;
      const now = Date.now();
      for (const url of [...this.playing]) {
        const m = this.media.get(url)?.data;
        const clipDur = Math.min(m?.duration || 0, 60);
        const started = this.playStarted.get(url) ?? 0;
        if (clipDur > 0 && started > 0 && (now - started) / 1000 >= clipDur) {
          if (this.looping.has(url)) {
            this.restartVideo(url, m, cx);
          } else {
            this.playing.delete(url);
            this.playStarted.delete(url);
            this.ended.add(url);
          }
        }
      }
      cx.notify();
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "focus") this.handle.focus();
      }
    });
    return true;
  }

  // Avatars in the background, cached on disk.
  loadAvatars(urls, seq, cx) {
    const list = [...urls].filter((u) => !this.avatars.has(u));
    if (!list.length) return;
    cx.spawn(async (cx) => {
      await Promise.all(list.map(async (u) => {
        const rel = await fetchAvatar(u).catch(() => null);
        if (rel && this.seq === seq) {
          this.avatars.set(u, rel);
          cx.notify();
        }
      }));
    });
  }

  // Shows the media that was downloaded before. Returns the rest.
  async showSavedMedia(items, seq, cx) {
    const missing = [];
    const list = [...items];
    for (let i = 0; i < list.length && this.seq === seq; i += 24) {
      const part = list.slice(i, i + 24);
      const saved = await Promise.all(part.map((item) => savedMedia(item).catch(() => null)));
      if (this.seq !== seq) return [];
      let changed = false;
      part.forEach((item, j) => {
        const data = saved[j];
        if (!data) { missing.push(item); return; }
        const shown = this.media.get(item.url)?.data;
        if (shown?.absPath === data.absPath && shown.clipRel === data.clipRel) return;
        this.media.set(item.url, { status: "ready", data });
        changed = true;
      });
      if (changed) cx.notify();
    }
    return missing;
  }

  // Media: what is on disk at once, then four downloads at a time, starting with what is on screen.
  async loadMedia(items, token, seq, cx) {
    const all = [...items];
    const queue = await this.showSavedMedia(all, seq, cx);
    if (this.seq !== seq) return;
    const playable = (item) => {
      const data = this.media.get(item.url)?.data;
      if (data?.kind === "video" && data.duration > 0 && data.duration <= 60 && !data.clipRel) this.startVideoClip(item.url, data, seq, cx, false);
    };
    for (const item of queue) this.media.set(item.url, { status: "loading" });
    for (const item of all) playable(item);
    if (!queue.length) return;
    cx.notify();
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
      while (queue.length && this.seq === seq) {
        const [item] = queue.splice(Math.max(0, queue.findIndex((x) => this.waitingMedia.has(x.url))), 1);
        try {
          const data = await fetchMedia(item, token);
          if (this.seq !== seq) return;
          this.media.set(item.url, { status: "ready", data });
          cx.notify();
          playable(item);
        } catch (e) {
          if (this.seq !== seq) return;
          this.media.set(item.url, { status: "error", error: String(e?.message ?? e).slice(0, 140) });
          cx.notify();
        }
      }
    }));
    if (this.seq === seq) await compactMedia();
  }

  copyWithFeedback(key, text, cx) { copyWithFeedback(this, key, text, cx); }

  // Colours code one block after another, redrawing as each is ready.
  highlightAll(codes, batTheme, seq, cx) {
    if (!codes.length) return;
    cx.spawn(async (cx) => {
      for (const c of codes) {
        if (this.seq !== seq) return;
        const res = await highlightCode(c.code, c.lang, batTheme).catch(() => null);
        if (res && this.seq === seq) cx.notify();
      }
    });
  }

  requestHighlight(code, lang, batTheme, cx) {
    const key = highlightKey(code, lang, batTheme);
    if (this._hiRequested.has(key)) return;
    this._hiRequested.add(key);
    const seq = this.seq;
    cx.spawn(async (cx) => {
      const res = await highlightCode(code, lang, batTheme);
      if (res && this.seq === seq) cx.notify();
    });
  }

  requestMermaid(code, isLight, cx) {
    const key = mermaidKey(code, isLight);
    if (this._mmdRequested.has(key)) return;
    this._mmdRequested.add(key);
    const seq = this.seq;
    cx.spawn(async (cx) => {
      const res = await renderMermaidDiagram(code, isLight);
      if (res && this.seq === seq) cx.notify();
    });
  }

  toggleDetails(detKey, defaultOpen, cx, innerBlocks = null, ctx = null) {
    const cur = this.openDetails.has(detKey) ? this.openDetails.get(detKey) : Boolean(defaultOpen);
    const next = !cur;
    this.openDetails.set(detKey, next);
    if (next && innerBlocks?.length) {
      if (ctx) prewarmBlocks(innerBlocks, ctx);
      const pal = this.palette();
      const walk = (bs) => {
        for (const b of bs ?? []) {
          if (b.type === "code" && b.lang) this.requestHighlight(b.code, b.lang, pal.batTheme, cx);
          else if (b.type === "mermaid") this.requestMermaid(b.code, pal.isLight, cx);
          else if (b.type === "blockquote") walk(b.blocks);
          else if (b.type === "list") for (const it of b.items ?? []) walk(it.children);
        }
      };
      walk(innerBlocks);
    }
    cx.notify();
  }

  startVideoClip(url, data, seq, cx, autoPlay = true) {
    if (data.clipRel) {
      if (autoPlay) {
        this.ended.delete(url);
        this.playing.add(url);
        this.playStarted.set(url, Date.now());
      }
      cx.notify();
      return;
    }
    if (this.converting.has(url)) {
      if (autoPlay) this._playAfterConvert = (this._playAfterConvert ?? new Set()).add(url);
      return;
    }
    if (autoPlay) (this._playAfterConvert ??= new Set()).add(url);
    this.converting.add(url);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const updated = await prepareVideoClip(data);
        if (this.seq !== seq) return;
        this.media.set(url, { status: "ready", data: updated });
        if (this._playAfterConvert?.has(url)) {
          this._playAfterConvert.delete(url);
          this.ended.delete(url);
          this.playing.add(url);
          this.playStarted.set(url, Date.now());
        }
      } catch (e) {
        if (this.seq !== seq) return;
        this._playAfterConvert?.delete(url);
        const cur = this.media.get(url);
        if (cur?.data) this.media.set(url, { status: "ready", data: { ...cur.data, clipError: String(e?.message ?? e).slice(0, 120) } });
      } finally {
        this.converting.delete(url);
        cx.notify();
      }
    });
  }

  toggleVideo(url, data, cx) {
    if (this.playing.has(url)) {
      this.playing.delete(url);
      this.playStarted.delete(url);
      cx.notify();
      return;
    }
    this.ended.delete(url);
    this.startVideoClip(url, data, this.seq, cx, true);
  }

  restartVideo(url, data, cx) {
    this.ended.delete(url);
    if (!data?.clipRel) {
      this.startVideoClip(url, data, this.seq, cx, true);
      return;
    }
    this.playing.delete(url);
    this.playStarted.delete(url);
    cx.notify();
    cx.timer.after(40, (cx) => {
      this.ended.delete(url);
      this.playing.add(url);
      this.playStarted.set(url, Date.now());
      cx.notify();
    });
  }

  makeImageEntry(item, m, headerLabel = "") {
    if (m.kind === "video") {
      return {
        kind: "video",
        url: item.url,
        relPath: m.posterRel || m.clipRel,
        posterRel: m.posterRel || null,
        endRel: m.endRel || m.posterRel || null,
        clipRel: m.clipRel || null,
        absPath: m.absPath,
        width: m.width,
        height: m.height,
        duration: m.duration || 0,
        hasAudio: Boolean(m.hasAudio),
        alt: item.alt || "",
        label: cleanImageLabel(item.alt, headerLabel, item.url),
      };
    }
    return {
      kind: "image",
      url: item.url,
      relPath: m.relPath,
      absPath: m.absPath,
      width: m.width,
      height: m.height,
      alt: item.alt || "",
      label: cleanImageLabel(item.alt, headerLabel, item.url),
    };
  }

  collectReadyImages() {
    const out = [];
    const seen = new Set();
    const add = (item, header) => {
      if (seen.has(item.url)) return;
      const e = this.media.get(item.url);
      if (e?.status === "ready" && (e.data?.kind === "image" || (e.data?.kind === "video" && (e.data.clipRel || e.data.posterRel)))) {
        seen.add(item.url);
        out.push(this.makeImageEntry(item, e.data, header));
      }
    };
    const visitBlocks = (blocks) => {
      for (const b of blocks ?? []) {
        if (b.type === "media") {
          for (const item of b.items ?? []) add(item, "");
        } else if (b.type === "media_grid") {
          for (const row of b.rows ?? []) {
            row.forEach((cell, ci) => {
              for (const item of cell.media ?? []) add(item, b.headers?.[ci] ?? "");
            });
          }
        } else if (b.type === "details" || b.type === "blockquote") {
          visitBlocks(b.blocks);
        } else if (b.type === "list") {
          for (const li of b.items ?? []) visitBlocks(li.children);
        }
      }
    };
    visitBlocks(this.bodyParsed?.blocks);
    for (const parsed of this.commentBodies()) visitBlocks(parsed?.blocks);
    return out;
  }

  openLightbox(items) {
    const chosen = (items ?? []).filter((x) => x?.relPath).slice(0, 2);
    if (!chosen.length) return;
    const gallery = this.collectReadyImages();
    const seen = new Set(gallery.map((g) => g.url || g.relPath));
    for (const c of chosen) {
      const k = c.url || c.relPath;
      if (!seen.has(k)) {
        seen.add(k);
        gallery.unshift(c);
      }
    }
    openLightbox({ items: chosen, gallery, contextTitle: this.lightboxTitle() });
  }

  handleImageClick(entry, alt, cx) {
    const picked = this.rich.compare.pick;
    if (alt) {
      if (!picked) {
        this.rich.compare.pick = entry;
        this.handle.focus();
        cx.notify();
        return;
      }
      if (picked.url === entry.url) {
        this.rich.compare.pick = null;
        cx.notify();
        return;
      }
      this.rich.compare.pick = null;
      cx.notify();
      this.openLightbox([picked, entry]);
      return;
    }
    if (picked && picked.url !== entry.url) {
      this.rich.compare.pick = null;
      cx.notify();
      this.openLightbox([picked, entry]);
      return;
    }
    if (picked) {
      this.rich.compare.pick = null;
      cx.notify();
    }
    this.openLightbox([entry]);
  }

  imageSize(m, wCap) {
    let drawW = Math.min(wCap, m.width);
    let drawH = Math.max(24, Math.round(drawW * (m.height / m.width)));
    const maxH = this.rich.maxImageH;
    if (drawH > maxH) {
      drawH = maxH;
      drawW = Math.max(48, Math.round(drawH * (m.width / m.height)));
    }
    return { drawW, drawH };
  }

  renderMediaItem(rawItem, maxWidth, idPrefix, pal, cx, headerLabel = "") {
    const st = this.rich;
    if (!rawItem) return null;
    if (rawItem.themeOnly === "dark" && pal.isLight) return null;
    if (rawItem.themeOnly === "light" && !pal.isLight) return null;
    const item = pal.isLight ? (rawItem.light || rawItem) : (rawItem.dark || rawItem);
    const entry = this.media.get(item.url);
    const wCap = Math.max(160, Math.floor(maxWidth));

    if (!entry || entry.status === "loading") {
      this.waitingMedia.add(item.url);
      return h_flex().id(`${idPrefix}-load`).w(Math.min(wCap, st.loadW)).h(st.loadH).px(12).gap(8).items_center().rounded(st.r)
        .bg(pal.surface).border_1().border_color(pal[st.soft]).text_size(12).text_color(pal.fgMuted)
        .child(div().flex_1().min_w(0).truncate().child(`Loading ${item.hint === "video" ? "video" : "media"}${item.alt ? `: ${item.alt}` : "…"}`));
    }

    if (entry.status === "error") {
      return h_flex().id(`${idPrefix}-err`).w_full().px(12).py(8).gap(8).items_center().rounded(st.r)
        .bg(pal.surface).border_1().border_color(pal[st.soft]).text_size(12)
        .child(div().flex_1().min_w(0).truncate().text_color(pal.fgMuted).child(`${item.alt || "Media"} (${entry.error})`))
        .child(div().id(`${idPrefix}-ext`).flex_none().px(8).py(3).rounded(6).bg(pal.raised).border_1().border_color(pal.border)
          .text_color(pal.fg).cursor_pointer().hover((s) => s.bg(pal.hover))
          .on_click(() => openExternal(item.url)).child("Open in browser"));
    }

    const m = entry.data;

    if (m.kind === "image") {
      const { drawW, drawH } = this.imageSize(m, wCap);
      const imgEntry = this.makeImageEntry(item, m, headerLabel);
      const picked = st.compare.pick;
      const isPicked = Boolean(picked && picked.url === item.url);
      const hasOtherPick = Boolean(picked && picked.url !== item.url);
      const tip = isPicked
        ? "Selected (1/2) — Alt+Click to cancel · Click to open full screen"
        : hasOtherPick
          ? "Click to open side-by-side full screen with #1"
          : "Click: full screen · Alt+Click: select for side-by-side full screen";

      return v_flex().id(`${idPrefix}-imgbox`).flex_none().gap(4).items_start()
        .child(div().id(`${idPrefix}-img`).flex_none().relative().rounded(st.r).overflow_hidden().bg(pal.surface).cursor_pointer()
          .when(isPicked, (el) => el.border_2().border_color(pal.accent))
          .when(!isPicked, (el) => el.border_1().border_color(pal.border).hover((s) => s.border_color(pal.accent)))
          .tooltip(tip)
          .on_mouse_down("left", (ev) => { this._imgDownAlt = Boolean(ev?.modifiers?.alt); })
          .on_click((ev, cx) => {
            const alt = Boolean(ev?.modifiers?.alt || this._imgDownAlt);
            this._imgDownAlt = false;
            this.handleImageClick(imgEntry, alt, cx);
          })
          .child(image(m.relPath).w(drawW).h(drawH).flex_none())
          .when(isPicked, (el) => el.child(
            div().absolute().top(8).left(8).px(8).py(3).rounded(6).bg(pal.accent)
              .text_size(11).font_semibold().text_color(pal.accentFg)
              .child("1 · Compare")
          )))
        .child(h_flex().max_w(wCap).gap_x(10).gap_y(2).flex_wrap().items_center().text_size(11).text_color(pal[st.dim])
          // In a narrow column the name has a line of its own.
          .when(Boolean(item.alt), (el) => el.child(div().min_w(0).max_w(wCap >= 520 ? wCap - 260 : wCap).truncate()
            .when(wCap < 520, (alt) => alt.w(wCap)).child(item.alt)))
          .child(div().flex_none().child(`${m.width}×${m.height}`))
          .child(div().id(`${idPrefix}-cmp`).flex_none().cursor_pointer()
            .text_color(isPicked ? pal.link : pal[st.dim])
            .hover((s) => s.text_color(pal.fgStrong))
            .on_click((_e, cx) => this.handleImageClick(imgEntry, true, cx))
            .child(isPicked ? "Cancel compare" : hasOtherPick ? "Compare with #1" : st.compareLabel))
          .child(div().id(`${idPrefix}-open`).flex_none().cursor_pointer().hover((s) => s.text_color(pal.fgStrong))
            .on_click(() => exec("xdg-open", [m.absPath])).child("External")));
    }

    // Video player card
    const playing = this.playing.has(item.url) && Boolean(m.clipRel);
    const ended = !playing && this.ended.has(item.url);
    const isLoop = this.looping.has(item.url);
    const converting = this.converting.has(item.url);
    const wantPlay = Boolean(this._playAfterConvert?.has(item.url));
    let drawW = Math.min(wCap, Math.min(st.maxVideoW, m.width));
    let drawH = Math.max(80, Math.round(drawW * (m.height / m.width)));
    if (drawH > st.maxVideoH) {
      drawH = st.maxVideoH;
      drawW = Math.max(120, Math.round(drawH * (m.width / m.height)));
    }
    const visualRel = playing ? m.clipRel : ended ? (m.endRel || m.posterRel) : m.posterRel;
    const vidLabel = cleanImageLabel(item.alt, headerLabel, item.url) || "Video";
    const clipDur = Math.min(m.duration || 0, 60);
    const startedAt = this.playStarted.get(item.url) ?? 0;
    const elapsedSec = playing && clipDur > 0 && startedAt > 0
      ? Math.min(clipDur, (Date.now() - startedAt) / 1000)
      : ended ? clipDur : 0;
    const progressW = clipDur > 0
      ? Math.max(0, Math.min(drawW, Math.round((elapsedSec / clipDur) * drawW)))
      : 0;

    const vidLightboxEntry = (m.clipRel || m.posterRel)
      ? this.makeImageEntry(item, m, headerLabel)
      : null;
    const picked = st.compare.pick;
    const isPicked = Boolean(picked && picked.url === item.url);
    const hasOtherPick = Boolean(picked && picked.url !== item.url);

    const btn = (id, label, primary, onClick) => div().id(id).flex_none().px(8).py(3).rounded(6).text_size(11).font_medium().border_1().cursor_pointer()
      .border_color(primary ? pal[st.primary] : pal.border).bg(primary ? pal[st.primary] : pal.raised).text_color(primary ? "#ffffff" : pal.fg)
      .hover((s) => s.opacity(0.88)).on_click((_e, cx) => onClick(cx)).child(label);

    return v_flex().id(`${idPrefix}-vidbox`).flex_none().w(drawW + 2).rounded(st.r).overflow_hidden()
      .when(isPicked, (el) => el.border_2().border_color(pal.accent))
      .when(!isPicked, (el) => el.border_1().border_color(pal.border))
      .bg(pal.surface)
      .child(h_flex().px(10).py(6).gap(8).items_center().border_b(1).border_color(pal[st.soft]).bg(pal.surface)
        .child(div().flex_none().px(5).py(1).rounded(4).bg(pal[st.tagBg]).text_size(9.5).font_semibold().text_color(pal[st.tagFg]).child("VIDEO"))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).font_medium().text_color(pal.fgStrong).child(vidLabel))
        .when(m.width > 0 && m.height > 0, (el) => el.child(div().flex_none().text_size(10.5).text_color(pal[st.dim]).child(`${m.width}×${m.height}`)))
        .when(converting && !wantPlay, (el) => el.child(div().flex_none().text_size(10).text_color(pal[st.dim]).child("buffering…"))))
      .child(div().id(`${idPrefix}-stage`).flex_none().relative().w(drawW).h(drawH).bg(st.stageBg).cursor_pointer()
        .tooltip(playing ? "Click to stop" : ended ? "Click to replay" : "Click to play inline")
        .on_click((_e, cx) => this.toggleVideo(item.url, m, cx))
        .when(Boolean(visualRel), (el) => el.child(image(visualRel).w(drawW).h(drawH).flex_none()))
        .when(!visualRel, (el) => el.flex().items_center().justify_center().text_size(12).text_color(pal.fgMuted).child("Video ready — click Play or Open in VLC"))
        .when(!playing, (el) => el.child(
          div().absolute().inset_0().flex().items_center().justify_center().bg("#00000044")
            .child(div().px(14).py(7).rounded(20).bg("#000000cc").border_1().border_color("#ffffff33")
              .text_size(12.5).font_semibold().text_color("#ffffff")
              .child(converting && wantPlay ? "Preparing playback…" : ended ? "↺  Replay" : "▶  Play"))
        ))
        .when(isPicked, (el) => el.child(
          div().absolute().top(8).left(8).px(8).py(3).rounded(6).bg(pal.accent)
            .text_size(11).font_semibold().text_color(pal.accentFg)
            .child("1 · Compare")
        )))
      .child(div().flex_none().w(drawW).h(st.barH).bg(pal.canvas)
        .when(progressW > 0, (el) => el.child(div().w(progressW).h(st.barH).bg(pal.accent))))
      .child(h_flex().px(10).py(7).gap(6).items_center().border_t(1).border_color(pal[st.soft]).bg(pal.surface)
        .child(btn(`${idPrefix}-play`, converting && wantPlay ? "Preparing…" : playing ? "⏹ Stop" : ended ? "↺ Replay" : "▶ Play", !playing, (cx) => this.toggleVideo(item.url, m, cx)))
        .when(playing, (el) => el.child(btn(`${idPrefix}-rst`, "↺", false, (cx) => this.restartVideo(item.url, m, cx))))
        .child(btn(`${idPrefix}-loop`, isLoop ? "Loop: ON" : "Loop", isLoop, (cx) => {
          if (this.looping.has(item.url)) this.looping.delete(item.url);
          else this.looping.add(item.url);
          cx.notify();
        }))
        .when(m.duration > 0, (el) => el.child(div().flex_none().text_size(11).text_color(pal.fgMuted).child(
          playing || ended
            ? `${fmtDur(elapsedSec)} / ${fmtDur(clipDur)}${m.duration > 60 ? ` (${fmtDur(m.duration)} total)` : ""}`
            : `0:00 / ${fmtDur(clipDur)}${m.duration > 60 ? ` (${fmtDur(m.duration)} total)` : ""}`
        )))
        .when(m.hasAudio, (el) => el.child(div().flex_none().px(5).py(1).rounded(4).bg(pal.raised).text_size(10).text_color(pal.fgMuted).child("audio in VLC")))
        .child(div().flex_1())
        .when(Boolean(vidLightboxEntry), (el) => el
          .child(btn(`${idPrefix}-cmp`, isPicked ? "Cancel" : hasOtherPick ? "Compare #1" : "Compare", false, (cx) => this.handleImageClick(vidLightboxEntry, true, cx)))
          .child(btn(`${idPrefix}-fs`, "⤢", false, () => this.openLightbox([vidLightboxEntry]))))
        .child(btn(`${idPrefix}-vlc`, "VLC", false, () => exec("vlc", [m.absPath])))
        .child(btn(`${idPrefix}-web`, "Browser", false, () => openExternal(item.url))))
      .when(Boolean(m.clipError), (el) => el.child(div().px(10).pb(6).text_size(11).text_color(pal.delFg).child(m.clipError)));
  }

  renderBlocks(parsed, contentW, scopeId, pal, cx, taskTarget = null, blockLimit = null, emptyText = this.rich.emptyText, near = null, gap = 10) {
    const st = this.rich;
    const allBlocks = parsed?.blocks ?? [];
    if (!allBlocks.length) return [div().text_size(13.5).when(st.emptyItalic, (el) => el.italic()).text_color(pal[st.dim]).child(emptyText)];
    const blocks = blockLimit != null ? allBlocks.slice(0, blockLimit) : allBlocks;
    const mono = settings().font_family ?? "JetBrains Mono";
    const ctx = this.makeLinkCtx(parsed);

    return renderMarkdownBlocks(blocks, {
      near,
      gap,
      gh: pal,
      mono,
      contentW,
      scopeId,
      ctx,
      openUrl: (u) => this.openLink(u),
      toggleDetails: (detKey, defOpen, cx2, innerBlocks) => this.toggleDetails(detKey, defOpen, cx2, innerBlocks, ctx),
      ...blockActions(this, (entry) => this.openLightbox([entry])),
      zoom: settings().zoom || 1,
      onToggleTask: taskTarget
        ? (markerOffset, nextChecked, cx2) => this.toggleTaskCheckbox(taskTarget, markerOffset, nextChecked, cx2)
        : null,
      requestHighlight: null,
      renderMediaBlock: (b, idx, id) => {
        const rendered = b.items.map((item, j) => this.renderMediaItem(item, contentW, `${id}-m${j}`, pal, cx)).filter(Boolean);
        return rendered.length ? v_flex().id(id).flex_none().w_full().gap(10).children(rendered) : div();
      },
      renderMediaGridBlock: (b, idx, id, at) => {
        const cols = Math.max(b.headers.length, ...b.rows.map((r) => r.length), 1);
        const cellW = Math.max(160, Math.floor((contentW - 24 - (cols - 1) * 12) / cols));
        const hasHeaders = b.headers.some((h) => String(h || "").trim().length > 0);
        const ready = (item) => this.media.get(item.url)?.data;
        const guessCell = (cell) => cell.media.reduce((h, item) => {
          const m = ready(item);
          return h + 6 + (m?.width ? this.imageSize(m, cellW).drawH + 40 : st.loadH);
        }, cell.text ? 20 : 0);
        return v_flex().id(id).flex_none().w_full().rounded(st.r).border_1().border_color(pal.border).overflow_hidden().bg(pal.canvas)
          .when(hasHeaders, (el) => el.child(
            h_flex().w_full().px(12).py(7).gap(12).border_b(1).border_color(pal.border).bg(pal.surface)
              .children(b.headers.map((h, ci) => div().id(`${id}-gh-${ci}`).flex_1().min_w(0).text_size(12.5).font_semibold().text_color(pal.fgStrong).child(h)))
          ))
          .children(drawNear(below(at, hasHeaders ? 34 : 0), b.rows, {
            // Its height is another one once its images are there.
            key: (row, ri) => `${id}-gr-${ri}:${row.reduce((n, cell) => n + cell.media.filter(ready).length, 0)}`,
            guess: (row) => 20 + Math.max(24, ...row.map(guessCell)),
            draw: (row, ri) => h_flex().id(`${id}-gr-${ri}`).w_full().p(10).gap(12).items_start()
              .when(ri > 0, (el) => el.border_t(1).border_color(pal.border))
              .children(row.map((cell, ci) => {
                const mediaEls = cell.media
                  .map((item, mi) => this.renderMediaItem(item, cellW, `${id}-gc-${ri}-${ci}-${mi}`, pal, cx, b.headers?.[ci] ?? ""))
                  .filter(Boolean);
                return v_flex().id(`${id}-gc-${ri}-${ci}`).flex_1().min_w(0).gap(6)
                  .children(mediaEls)
                  .when(Boolean(cell.text), (el) => el.child(
                    renderInlineText(cell.text, { gh: pal, mono, fontSize: 12.5, lineH: 1.45, baseColor: pal.fgMuted, ctx, openUrl: (u) => this.openLink(u), idBase: `${id}-gt-${ri}-${ci}` })
                  ));
              })),
          }));
      },
    });
  }
}
