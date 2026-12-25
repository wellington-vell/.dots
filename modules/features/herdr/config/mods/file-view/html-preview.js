// Part of the viewer (main.js): HTML drawn as a page, or as a picture of it when it needs its scripts.

import * as fs from "fs/promises";
import { div, image } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { theme, appHome, home, exec, settings, checking, readTextFile } from "herdr";
import { isLightTheme } from "./lib/material-icons/icons.js";
import { normPath } from "./lib/viewer-tabs.js";
import { parseImageDimensions } from "./lib/images.js";
import { hashStr, openExternal } from "./lib/rich/util.js";
import { parseHtmlDocument } from "./lib/rich/html.js";
import { prewarmBlocks, renderMarkdownBlocks } from "./lib/rich/markdown.js";
import { blockActions } from "./lib/rich/blocks.js";
import { decodeBase64, mdPalette, under, cacheRasterImage, cacheSvgPreview, readLocalBytes, isSvgPath, isHtmlPath } from "./files.js";

export const HtmlPreview = (Base) => class extends Base {
  toggleHtmlPreview(cx) {
    if (!isHtmlPath(this.p?.path)) return;
    this.htmlPreview = !this.htmlPreview;
    if (this.htmlPreview && this.findOpen) this.closeFind(cx);
    if (this.htmlPreview && !this.htmlParsed && !this.htmlLoading) {
      this.loadHtmlPreview(cx);
    }
    cx.notify();
  }

  async resolveHtmlImage(rawSrc, curDir) {
    const u = String(rawSrc || "").trim();
    if (!u || /^https?:\/\//i.test(u)) return null;

    if (u.startsWith("data:image/")) {
      const m = u.match(/^data:image\/([a-z0-9.+-]+)(;base64)?,([\s\S]*)$/i);
      if (!m) return null;
      const subtype = m[1].toLowerCase();
      const isB64 = Boolean(m[2]);
      const payload = m[3];
      if (subtype === "svg+xml") {
        let svgText = "";
        if (isB64) {
          svgText = new TextDecoder().decode(decodeBase64(payload));
        } else {
          try { svgText = decodeURIComponent(payload); } catch { svgText = payload; }
        }
        const info = await cacheSvgPreview(svgText, "html");
        return info ? { ...info, absPath: null } : null;
      }
      if (!isB64) return null;
      const ext = subtype === "jpeg" ? "jpg" : subtype.split("+")[0];
      const bytes = decodeBase64(payload);
      const info = await cacheRasterImage(bytes, `inline.${ext}`, "html");
      return info ? { ...info, absPath: null } : null;
    }

    const clean = u.split("#")[0].split("?")[0];
    let decoded = clean;
    try { decoded = decodeURIComponent(clean); } catch {}
    const abs = decoded.startsWith("file://")
      ? normPath(decoded.replace(/^file:\/\/(?:localhost)?/i, ""))
      : decoded.startsWith("~/")
        ? normPath(`${home()}/${decoded.slice(2)}`)
        : decoded.startsWith("/")
          ? normPath(decoded)
          : normPath(`${curDir}/${decoded}`);

    if (isSvgPath(abs)) {
      const svgText = await readTextFile(abs).catch(() => null);
      if (!svgText) return null;
      const info = await cacheSvgPreview(svgText, "html");
      return info ? { ...info, absPath: abs } : null;
    }

    const bytes = await readLocalBytes(abs);
    if (!bytes?.length) return null;
    const info = await cacheRasterImage(bytes, abs, "html");
    return info ? { ...info, absPath: abs } : null;
  }

  loadHtmlPreview(cx) {
    const p = this.p;
    if (!p?.root || p.kind !== "file" || !isHtmlPath(p.path)) return;
    this.htmlLoading = true;
    this.htmlError = null;
    const seq = (this.htmlSeq = (this.htmlSeq ?? 0) + 1);
    const fullPath = under(p.root, p.path);
    const curDir = fullPath.slice(0, Math.max(0, fullPath.lastIndexOf("/")));
    const pal = mdPalette(theme(), isLightTheme(theme()));

    cx.spawn(async (cx) => {
      try {
        const text = await readTextFile(fullPath, { on: p.on }).catch(() => null);
        if (this.htmlSeq !== seq) return;
        if (text === null) {
          this.htmlParsed = null;
          this.htmlError = "This file is no longer available";
          return;
        }
        const parsed = parseHtmlDocument(text);
        prewarmBlocks(parsed.blocks, {});
        this.htmlParsed = parsed;
        this.htmlMedia = new Map();
        this.htmlFailed = new Set();
        this.htmlSnap = null;
        this.htmlSnapLoading = false;
        this.htmlSnapFailed = false;
        this.htmlLoading = false;
        cx.notify();

        if (!checking()) {
          if (!p.on && (parsed.isDynamic || parsed.hasInlineSvg)) {
            this.renderHtmlSnapshot(fullPath, text, seq, cx);
          }
          this.prewarmRichBlocks(parsed.blocks, pal, cx);
          if (!p.on && Array.isArray(parsed.mediaList) && parsed.mediaList.length) {
            const queue = parsed.mediaList.slice();
            let cursor = 0;
            let loadedSinceNotify = 0;
            const worker = async () => {
              while (cursor < queue.length && this.htmlSeq === seq) {
                const item = queue[cursor++];
                const src = String(item?.src || "").trim();
                if (!src) continue;
                try {
                  const info = await this.resolveHtmlImage(src, curDir);
                  if (this.htmlSeq !== seq) return;
                  if (info) {
                    const label = item.caption || item.alt || src.split("/").pop() || "image";
                    this.htmlMedia.set(src, { ...info, src, label, alt: item.alt || "" });
                  } else {
                    this.htmlFailed.add(src);
                  }
                } catch {
                  if (this.htmlSeq === seq) this.htmlFailed.add(src);
                }
                loadedSinceNotify++;
                if (loadedSinceNotify >= 4) {
                  loadedSinceNotify = 0;
                  cx.notify();
                }
              }
            };
            const concurrency = Math.min(6, queue.length);
            await Promise.all(Array.from({ length: concurrency }, worker));
            if (this.htmlSeq === seq && loadedSinceNotify > 0) cx.notify();
          }
        }
      } catch (e) {
        if (this.htmlSeq === seq) {
          this.htmlError = String(e?.message ?? e);
          this.htmlLoading = false;
          cx.notify();
        }
      }
    });
  }

  renderHtmlSnapshot(fullPath, text, seq, cx) {
    this.htmlSnapLoading = true;
    this.htmlSnapFailed = false;
    cx.notify();
    cx.spawn(async (cx2) => {
      try {
        const dir = `${appHome()}/data/viewer-img-preview`;
        await fs.mkdir(dir, { recursive: true });
        const fileName = `htmlsnap-${hashStr(`${fullPath}:${text}`)}.png`;
        const outAbs = `${dir}/${fileName}`;
        if (!(await fs.exists(outAbs))) {
          const url = `file://${encodeURI(fullPath)}`;
          const r = await exec(
            "chromium",
            [
              "--headless=new",
              "--disable-gpu",
              "--hide-scrollbars",
              "--virtual-time-budget=1500",
              "--window-size=1280,1400",
              `--screenshot=${outAbs}`,
              url,
            ],
            { timeout: 15_000 },
          ).catch(() => null);
          if (this.htmlSeq !== seq) return;
          if (r?.code !== 0 || !(await fs.exists(outAbs))) {
            this.htmlSnapFailed = true;
            this.htmlSnapLoading = false;
            cx2.notify();
            return;
          }
        }
        const bytes = await fs.readFile(outAbs).catch(() => null);
        if (this.htmlSeq !== seq) return;
        if (!bytes?.length) {
          this.htmlSnapFailed = true;
          this.htmlSnapLoading = false;
          cx2.notify();
          return;
        }
        const { width, height } = parseImageDimensions(bytes);
        this.htmlSnap = {
          relPath: `data/viewer-img-preview/${fileName}`,
          absPath: outAbs,
          width: width || 1280,
          height: height || 1400,
        };
      } catch {
        if (this.htmlSeq === seq) this.htmlSnapFailed = true;
      } finally {
        if (this.htmlSeq === seq) {
          this.htmlSnapLoading = false;
          cx2.notify();
        }
      }
    });
  }

  renderHtmlPreview(t, light, cx) {
    const pal = mdPalette(t, light);
    const zoom = settings().zoom || 1;
    const mono = settings().font_family ?? "JetBrains Mono";
    const parsed = this.htmlParsed;
    const availW = this.htmlViewportW > 0 ? this.htmlViewportW - 64 : 960;
    const maxW = parsed?.hasGallery ? 1440 : 900;
    const contentW = Math.max(360, Math.min(maxW, availW));

    if (this.htmlError) {
      return div().p(20).text_color(t.ansi1).child(this.htmlError);
    }
    if (this.htmlLoading && !parsed) {
      return div().p(20).text_color(t.dim).child("Rendering HTML…");
    }

    const blocks = parsed?.blocks ?? [];
    const buildGallery = () => {
      const out = [];
      for (const item of parsed?.mediaList ?? []) {
        const m = this.htmlMedia.get(item.src);
        if (!m?.relPath) continue;
        out.push({
          kind: "image",
          url: item.src,
          relPath: m.relPath,
          absPath: m.absPath,
          width: m.width || 800,
          height: m.height || 450,
          alt: item.alt || "",
          label: item.caption || item.alt || m.label || item.src,
        });
      }
      return out;
    };

    const rendered = blocks.length
      ? renderMarkdownBlocks(blocks, {
          gh: pal,
          mono,
          contentW,
          scopeId: "fv-html",
          ctx: {},
          openUrl: (u) => this.openMarkdownLink(u),
          toggleDetails: (detKey, defOpen, cx2, innerBlocks) => {
            const cur = this.openDetails.has(detKey) ? this.openDetails.get(detKey) : Boolean(defOpen);
            this.openDetails.set(detKey, !cur);
            if (!cur && innerBlocks) this.prewarmRichBlocks(innerBlocks, pal, cx2);
            cx2.notify();
          },
          ...blockActions(this, (entry) => this.openMdLightbox(entry)),
          zoom,
          onToggleTask: null,
          requestHighlight: null,
          renderCustomBlock: (b, _idx, id) => {
            if (b.type === "html_nav") {
              return h_flex().id(id).flex_none().w_full().flex_wrap().gap(8).pb(4).children(
                (b.links ?? []).map((lnk, li) =>
                  div().id(`${id}-n-${li}`).px(10).py(4).rounded(6)
                    .bg(pal.surface).border_1().border_color(pal.border)
                    .cursor_pointer().hover((s) => s.bg(pal.hover))
                    .text_size(12.5).font_medium().text_color(pal.link)
                    .tooltip(lnk.href)
                    .on_click(() => this.openMarkdownLink(lnk.href))
                    .child(lnk.label)
                )
              );
            }
            if (b.type === "html_gallery") {
              const items = b.items ?? [];
              if (!items.length) return div();
              const desiredCols = Math.max(1, Math.min(b.cols || 1, items.length));
              const cols = contentW < 620 ? 1 : desiredCols;
              const gap = 12;
              const colW = Math.max(140, Math.floor((contentW - (cols - 1) * gap) / cols));
              const rows = [];
              for (let r = 0; r < items.length; r += cols) {
                rows.push(items.slice(r, r + cols));
              }
              return v_flex().id(id).flex_none().w_full().gap(14).children(
                rows.map((rowItems, ri) =>
                  h_flex().id(`${id}-r${ri}`).flex_none().w_full().gap(gap).items_start().children(
                    rowItems.map((item, ci) => {
                      const cellId = `${id}-r${ri}-c${ci}`;
                      const m = this.htmlMedia.get(item.src);
                      const failed = this.htmlFailed.has(item.src);
                      let mediaEl;
                      if (m?.relPath) {
                        const iw = Math.max(1, m.width || 800);
                        const ih = Math.max(1, m.height || 450);
                        const innerW = Math.max(80, colW - 2);
                        let drawW, drawH;
                        if (cols >= 2) {
                          const maxH = 680;
                          const scale = Math.min(innerW / iw, maxH / ih);
                          drawW = Math.max(32, Math.round(iw * scale));
                          drawH = Math.max(24, Math.round(ih * scale));
                        } else {
                          const maxSingleW = Math.min(innerW, 960);
                          const maxSingleH = 560;
                          const scale = Math.min(maxSingleW / iw, maxSingleH / ih, 1);
                          drawW = Math.max(32, Math.round(iw * scale));
                          drawH = Math.max(24, Math.round(ih * scale));
                        }
                        const entry = {
                          kind: "image",
                          url: item.src,
                          relPath: m.relPath,
                          absPath: m.absPath,
                          width: m.width || 800,
                          height: m.height || 450,
                          alt: item.alt || "",
                          label: item.caption || item.alt || m.label || item.src,
                        };
                        mediaEl = div().id(`${cellId}-img`)
                          .when(cols >= 2, (el) => el.w(colW))
                          .rounded(6).overflow_hidden().border_1().border_color(pal.border).bg(pal.surface)
                          .flex().items_center().justify_center().cursor_pointer()
                          .tooltip("Click to zoom in lightbox")
                          .on_click(() => this.openMdLightbox(entry, buildGallery(), parsed?.title || this.p?.path || "HTML Preview"))
                          .child(image(m.relPath).w(drawW).h(drawH).flex_none());
                      } else if (failed) {
                        mediaEl = div().id(`${cellId}-err`)
                          .w(cols >= 2 ? colW : Math.min(colW, 480)).px(12).py(16)
                          .rounded(6).border_1().border_color(pal.border).bg(pal.surface)
                          .text_size(12).text_color(pal.fgMuted)
                          .child(item.alt ? `${item.alt} (${item.src})` : item.src);
                      } else {
                        mediaEl = div().id(`${cellId}-ld`)
                          .w(cols >= 2 ? colW : Math.min(colW, 480)).h(180)
                          .rounded(6).border_1().border_color(pal.border).bg(pal.surface)
                          .flex().items_center().justify_center()
                          .text_size(12).text_color(pal.fgSubtle)
                          .child("Loading image…");
                      }

                      return v_flex().id(cellId).w(colW).flex_none().gap(5)
                        .child(mediaEl)
                        .when(Boolean(item.caption), (el) => el.child(
                          div().text_size(12.5).line_height(1.4).text_color(pal.fgMuted).child(item.caption)
                        ));
                    })
                  )
                )
              );
            }
            return null;
          },
        })
      : [div().text_size(13).text_color(pal.fgMuted).child("Empty HTML document")];

    const isDynamic = Boolean(parsed?.isDynamic || parsed?.hasInlineSvg);
    const fullPath = this.p?.root && this.p?.path ? under(this.p.root, this.p.path) : "";
    const showSnap = Boolean(this.htmlSnap?.relPath && this.htmlViewMode !== "static");

    const dynamicBanner = isDynamic
      ? h_flex().id("fv-html-dynamic-bar").w_full().px(12).py(8).gap(8).items_center().justify_between().rounded(8)
        .bg(pal.surface).border_1().border_color(pal.border).text_size(12)
        .child(
          div().flex_1().min_w(0).truncate().text_color(pal.fgMuted).child(
            this.htmlSnapLoading
              ? "Rendering interactive HTML via headless Chromium…"
              : showSnap
                ? "Interactive HTML snapshot (rendered via Chromium) — click image to zoom or open live in browser"
                : this.htmlSnapFailed
                  ? "Interactive JavaScript HTML — open in browser for full view"
                  : "Interactive HTML · static text fallback",
          ),
        )
        .child(
          h_flex().flex_none().gap(6).items_center()
            .when(Boolean(this.htmlSnap?.relPath), (el) => el.child(
              div().id("fv-html-snap-toggle").px(8).py(3).rounded(5).bg(pal.canvas).border_1().border_color(pal.border)
                .text_size(11.5).text_color(pal.fg).cursor_pointer().hover((s) => s.bg(pal.hover))
                .on_click((_e, cx2) => {
                  this.htmlViewMode = showSnap ? "static" : "snapshot";
                  cx2.notify();
                })
                .child(showSnap ? "Static" : "Snapshot"),
            ))
            .when(Boolean(fullPath && !this.p?.on), (el) => el.child(
              div().id("fv-html-open-browser").px(9).py(3).rounded(5).bg(t.accent).text_size(11.5).font_medium()
                .text_color(t.accent_foreground ?? "#ffffff").cursor_pointer().hover((s) => s.opacity(0.9))
                .on_click(() => openExternal(`file://${encodeURI(fullPath)}`))
                .child("Open in Browser"),
            )),
        )
      : null;

    let bodyEls;
    if (showSnap) {
      const snap = this.htmlSnap;
      const drawW = Math.min(contentW, snap.width || 1280);
      const drawH = Math.max(120, Math.round(drawW * ((snap.height || 1400) / Math.max(1, snap.width || 1280))));
      const entry = {
        kind: "image",
        url: fullPath,
        relPath: snap.relPath,
        absPath: snap.absPath,
        width: snap.width,
        height: snap.height,
        alt: parsed?.title || this.p?.path || "HTML snapshot",
        label: parsed?.title || this.p?.path || "HTML snapshot",
      };
      bodyEls = [
        div().id("fv-html-snapshot").w(drawW).rounded(8).overflow_hidden().border_1().border_color(pal.border)
          .bg(pal.surface).cursor_pointer().tooltip("Click to zoom in lightbox")
          .on_click(() => this.openMdLightbox(entry, [entry], parsed?.title || this.p?.path || "HTML Preview"))
          .child(image(snap.relPath).w(drawW).h(drawH).flex_none()),
      ];
    } else if (isDynamic && this.htmlSnapLoading && !blocks.length) {
      bodyEls = [div().p(20).text_size(12.5).text_color(pal.fgMuted).child("Rendering interactive HTML…")];
    } else {
      bodyEls = rendered;
    }

    return div().id("viewer-html-wrap").flex_1().min_h(0).w_full().relative().bg(pal.canvas)
      .on_mouse_down("left", () => this.handle.focus())
      .on_size_change((sz, cx2) => {
        const w = Math.floor((sz?.width ?? 0) / zoom);
        if (w > 0 && Math.abs(w - this.htmlViewportW) >= 4) {
          this.htmlViewportW = w;
          cx2.notify();
        }
      })
      .child(
        div().id("viewer-html-scroll").size_full().overflow_y_scroll().track_scroll(this.htmlScroll)
          .child(
            v_flex().w_full().items_center().px(28).py(24)
              .child(
                v_flex().w(contentW).max_w_full().gap(12)
                  .when(Boolean(dynamicBanner), (el) => el.child(dynamicBanner))
                  .children(bodyEls),
              )
          )
      )
      .child(Scrollbar.vertical("viewer-html-scroll").viewport_from_layout().absolute().inset_0());
  }
};
