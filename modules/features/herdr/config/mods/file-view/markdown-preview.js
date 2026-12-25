// Part of the viewer (main.js): Markdown drawn as a page.

import { div, image } from "gpui-kit";
import { v_flex, Scrollbar } from "gpui-base";
import { theme, spaces, home, settings, checking, readTextFile } from "herdr";
import { isLightTheme } from "./lib/material-icons/icons.js";
import { normPath, openViewerTab } from "./lib/viewer-tabs.js";
import { highlightKey, highlightCode } from "./lib/rich/highlight.js";
import { openExternal } from "./lib/rich/util.js";
import { parseRichBody } from "./lib/rich/media.js";
import { prewarmBlocks, renderMarkdownBlocks } from "./lib/rich/markdown.js";
import { blockActions } from "./lib/rich/blocks.js";
import { renderMermaidDiagram, mermaidKey } from "./lib/rich/diagrams.js";
import { openLightbox } from "./lib/rich/lightbox.js";
import { isMarkdownPath, mdPalette, under, cacheRasterImage, readLocalBytes, isSvgPath, isRasterImagePath, isHtmlPath } from "./files.js";

export const MarkdownPreview = (Base) => class extends Base {
  toggleMdPreview(cx) {
    if (!isMarkdownPath(this.p?.path)) return;
    this.mdPreview = !this.mdPreview;
    if (this.mdPreview && this.findOpen) this.closeFind(cx);
    if (this.mdPreview && !this.mdParsed && !this.mdLoading) {
      this.loadMarkdownPreview(cx);
    }
    cx.notify();
  }

  openMdLightbox(entry, gallery = null, contextTitle = null) {
    if (!entry?.relPath) return;
    const list = Array.isArray(gallery) && gallery.length ? gallery : [entry];
    openLightbox({ items: [entry], gallery: list, contextTitle: contextTitle || entry.label || this.p?.path || "Image" });
  }

  openMarkdownLink(url) {
    const raw = String(url || "").trim();
    if (!raw || raw.startsWith("#")) return;
    if (/^(?:https?:|mailto:)/i.test(raw)) {
      openExternal(raw);
      return;
    }
    const clean = raw.split("#")[0].split("?")[0];
    if ((isMarkdownPath(clean) || isHtmlPath(clean) || isRasterImagePath(clean) || isSvgPath(clean)) && this.p?.root) {
      let decoded = clean;
      try { decoded = decodeURIComponent(clean); } catch {}
      const curFull = under(this.p.root, this.p.path || "");
      const curDir = curFull.slice(0, Math.max(0, curFull.lastIndexOf("/")));
      const abs = decoded.startsWith("file://")
        ? normPath(decoded.replace(/^file:\/\/(?:localhost)?/i, ""))
        : decoded.startsWith("~/")
          ? normPath(`${home()}/${decoded.slice(2)}`)
          : decoded.startsWith("/")
            ? normPath(decoded)
            : normPath(`${curDir}/${decoded}`);
      const spFolder = spaces().find((s) => s.id === this.p.space)?.folder;
      const normSp = spFolder ? normPath(spFolder) : "";
      let root, rel;
      if (normSp && normSp !== "/" && abs.startsWith(normSp + "/")) {
        root = normSp;
        rel = abs.slice(normSp.length + 1);
      } else {
        const idx = abs.lastIndexOf("/");
        root = idx <= 0 ? "/" : abs.slice(0, idx);
        rel = idx <= 0 ? abs.replace(/^\/+/, "") : abs.slice(idx + 1);
      }
      const tabName = abs.split("/").pop() || rel;
      openViewerTab(tabName, { kind: "file", root, path: rel, on: this.p.on ?? null }, { space: this.p.space });
      return;
    }
    openExternal(raw);
  }

  prewarmRichBlocks(blocks, pal, cx) {
    const walk = (list) => {
      for (const b of list ?? []) {
        if (b.type === "code" && b.code) {
          if (b.mermaid) {
            const k = mermaidKey(b.code, pal.isLight);
            if (!this._mmdRequested.has(k)) {
              this._mmdRequested.add(k);
              renderMermaidDiagram(b.code, pal.isLight).then((res) => { if (res) cx.notify(); }).catch(() => {});
            }
          } else {
            const k = highlightKey(b.code, b.lang || "txt", pal.batTheme);
            if (!this._hiRequested.has(k)) {
              this._hiRequested.add(k);
              highlightCode(b.code, b.lang || "txt", pal.batTheme).then((res) => { if (res) cx.notify(); }).catch(() => {});
            }
          }
        } else if (b.type === "details" || b.type === "blockquote") {
          walk(b.blocks);
        } else if (b.type === "list") {
          for (const li of b.items ?? []) walk(li.children);
        }
      }
    };
    walk(blocks);
  }

  loadMarkdownPreview(cx) {
    const p = this.p;
    if (!p?.root || p.kind !== "file" || !isMarkdownPath(p.path)) return;
    this.mdLoading = true;
    this.mdError = null;
    const seq = (this.mdSeq = (this.mdSeq ?? 0) + 1);
    const fullPath = under(p.root, p.path);
    const curDir = fullPath.slice(0, Math.max(0, fullPath.lastIndexOf("/")));
    const pal = mdPalette(theme(), isLightTheme(theme()));

    cx.spawn(async (cx) => {
      try {
        const text = await readTextFile(fullPath, { on: p.on }).catch(() => null);
        if (this.mdSeq !== seq) return;
        if (text === null) {
          this.mdParsed = null;
          this.mdError = "This file is no longer available";
          return;
        }
        const parsed = parseRichBody(text, null);
        prewarmBlocks(parsed.blocks, { refDefs: parsed.refDefs });
        this.mdParsed = parsed;
        this.mdMedia = new Map();
        if (!checking()) {
          this.prewarmRichBlocks(parsed.blocks, pal, cx);
          if (!p.on && Array.isArray(parsed.media) && parsed.media.length) {
            for (const item of parsed.media) {
              const u = String(item?.url || "").trim();
              if (!u || /^https?:\/\//i.test(u)) continue;
              const src = u.startsWith("file://")
                ? decodeURIComponent(u.slice(7))
                : u.startsWith("~/")
                  ? `${home()}/${u.slice(2)}`
                  : u.startsWith("/")
                    ? normPath(u)
                    : normPath(`${curDir}/${u}`);
              readLocalBytes(src).then(async (bytes) => {
                if (!bytes?.length || this.mdSeq !== seq) return;
                const info = await cacheRasterImage(bytes, src, "md");
                if (info && this.mdSeq === seq) {
                  this.mdMedia.set(u, { ...info, absPath: src, label: item.alt || src.split("/").pop() || "image" });
                  cx.notify();
                }
              }).catch(() => {});
            }
          }
        }
      } catch (e) {
        if (this.mdSeq !== seq) return;
        this.mdError = String(e?.message ?? e);
      } finally {
        if (this.mdSeq === seq) {
          this.mdLoading = false;
          cx.notify();
        }
      }
    });
  }

  renderMarkdownPreview(t, light, cx) {
    const pal = mdPalette(t, light);
    const zoom = settings().zoom || 1;
    const mono = settings().font_family ?? "JetBrains Mono";
    const availW = this.mdViewportW > 0 ? this.mdViewportW - 64 : 820;
    const contentW = Math.max(360, Math.min(880, availW));

    if (this.mdError) {
      return div().p(20).text_color(t.ansi1).child(this.mdError);
    }
    if (this.mdLoading && !this.mdParsed) {
      return div().p(20).text_color(t.dim).child("Rendering Markdown…");
    }

    const parsed = this.mdParsed;
    const blocks = parsed?.blocks ?? [];
    const ctx = { refDefs: parsed?.refDefs, htmlLinks: null };

    const rendered = blocks.length
      ? renderMarkdownBlocks(blocks, {
          gh: pal,
          mono,
          contentW,
          scopeId: "fv-md",
          ctx,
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
          renderMediaBlock: (b, _idx, id) => {
            const items = (b.items ?? []).map((item, j) => {
              const m = this.mdMedia.get(String(item?.url || "").trim());
              if (!m) {
                return div().id(`${id}-lnk-${j}`).text_size(12.5).text_color(pal.link).cursor_pointer()
                  .on_click(() => this.openMarkdownLink(item.url))
                  .child(item.alt ? `${item.alt} (${item.url})` : String(item.url || ""));
              }
              const maxW = Math.min(contentW, 760);
              const maxH = 480;
              const iw = Math.max(1, m.width || 640);
              const ih = Math.max(1, m.height || 360);
              const scale = Math.min(maxW / iw, maxH / ih, 1);
              const drawW = Math.max(32, Math.round(iw * scale));
              const drawH = Math.max(24, Math.round(ih * scale));
              return div().id(`${id}-img-${j}`).rounded(6).overflow_hidden().border_1().border_color(pal.border).cursor_pointer()
                .on_click(() => this.openMdLightbox({
                  kind: "image",
                  url: item.url,
                  relPath: m.relPath,
                  absPath: m.absPath,
                  width: m.width,
                  height: m.height,
                  alt: item.alt || "",
                  label: m.label,
                }))
                .child(image(m.relPath).w(drawW).h(drawH).flex_none());
            });
            return v_flex().id(id).flex_none().w_full().gap(10).children(items);
          },
          renderMediaGridBlock: () => div(),
        })
      : [div().text_size(13).text_color(pal.fgMuted).child("Empty Markdown file")];

    return div().id("viewer-md-wrap").flex_1().min_h(0).w_full().relative().bg(pal.canvas)
      .on_mouse_down("left", () => this.handle.focus())
      .on_size_change((sz, cx2) => {
        const w = Math.floor((sz?.width ?? 0) / zoom);
        if (w > 0 && Math.abs(w - this.mdViewportW) >= 4) {
          this.mdViewportW = w;
          cx2.notify();
        }
      })
      .child(
        div().id("viewer-md-scroll").size_full().overflow_y_scroll().track_scroll(this.mdScroll)
          .child(
            v_flex().w_full().items_center().px(28).py(24)
              .child(v_flex().w(contentW).max_w_full().gap(12).children(rendered))
          )
      )
      .child(Scrollbar.vertical("viewer-md-scroll").viewport_from_layout().absolute().inset_0());
  }
};
