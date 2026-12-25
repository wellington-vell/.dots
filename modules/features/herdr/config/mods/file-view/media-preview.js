// Part of the viewer (main.js): SVG and raster images.

import { svg, div, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { settings, exec, readTextFile } from "herdr";
import { GIT_READ, GIT_READ_SH } from "./lib/git.js";
import { decodeBase64, cacheRasterImage, cacheSvgPreview, isSvgPath, readLocalBytes, under, isRasterImagePath } from "./files.js";

function formatBytes(n) {
  const b = Number(n) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

const pillBtn = (t, id, label, active, onClick) =>
  div().id(id).px(8).h(22).flex().items_center().rounded(5).cursor_pointer()
    .bg(active ? t.selected : t.raised)
    .border_1().border_color(active ? t.accent : t.border)
    .hover((s) => s.bg(t.hover))
    .text_size(11).text_color(active ? t.accent : t.foreground)
    .on_click((_e, cx2) => onClick(cx2))
    .child(label);

export const MediaPreview = (Base) => class extends Base {
  toggleSvgPreview(cx) {
    if (!isSvgPath(this.p?.path)) return;
    this.svgPreview = !this.svgPreview;
    if (this.svgPreview && !this.svgData && !this.svgLoading) {
      this.loadSvgPreview(cx);
    }
    cx.notify();
  }

  loadSvgPreview(cx) {
    const p = this.p;
    if (!p?.root || !isSvgPath(p.path)) return;
    this.svgLoading = true;
    this.svgError = null;
    const seq = (this.svgSeq = (this.svgSeq ?? 0) + 1);
    const git = (args) => exec("git", [...GIT_READ, ...args], { cwd: p.root, on: p.on });
    const fullPath = under(p.root, p.path);

    cx.spawn(async (cx) => {
      try {
        let curText = null;
        let prevText = null;
        if (p.kind === "file") {
          curText = await readTextFile(fullPath, { on: p.on }).catch(() => null);
        } else if (p.kind === "diff") {
          const oldSpec = `${this.staged ? "HEAD" : ""}:${p.from || p.path}`;
          const [curRes, prevRes] = await Promise.all([
            this.staged
              ? git(["show", `:${p.path}`]).then((r) => (r.code === 0 ? r.stdout : null)).catch(() => null)
              : readTextFile(fullPath, { on: p.on }).catch(() => null),
            git(["show", oldSpec]).then((r) => (r.code === 0 ? r.stdout : null)).catch(() => null),
          ]);
          curText = curRes;
          prevText = prevRes && prevRes !== curRes ? prevRes : null;
        }
        if (this.svgSeq !== seq) return;
        const [current, previous] = await Promise.all([
          curText ? cacheSvgPreview(curText, "cur") : Promise.resolve(null),
          prevText ? cacheSvgPreview(prevText, "prev") : Promise.resolve(null),
        ]);
        if (this.svgSeq !== seq) return;
        if (!current && !previous) {
          this.svgData = null;
          this.svgError = "Could not parse valid <svg> content";
        } else {
          this.svgData = { current, previous };
        }
      } catch (e) {
        if (this.svgSeq === seq) this.svgError = String(e?.message ?? e);
      } finally {
        if (this.svgSeq === seq) {
          this.svgLoading = false;
          cx.notify();
        }
      }
    });
  }

  renderSvgGraphic(info, maxBox, color, forceMode) {
    const mode = forceMode === "auto" ? (info.usesCurrentColor ? "mono" : "color") : forceMode;
    const w = Math.max(1, info.width || 24);
    const h = Math.max(1, info.height || 24);
    const scale = Math.min(maxBox / w, maxBox / h);
    const drawW = Math.max(12, Math.round(w * scale));
    const drawH = Math.max(12, Math.round(h * scale));
    if (mode === "mono") {
      return svg(info.relPath).w(drawW).h(drawH).flex_none().text_color(color);
    }
    return image(info.relPath).w(drawW).h(drawH).flex_none();
  }

  renderSvgPreview(t, cx) {
    const isDarkBg = this.svgBg === "dark";
    const stageBg = isDarkBg ? "#0d1117" : "#ffffff";
    const stageFg = isDarkBg ? "#f0f6fc" : "#1f2328";
    const stageBorder = isDarkBg ? "#30363d" : "#d1d9e0";

    const cur = this.svgData?.current ?? null;
    const prev = this.svgData?.previous ?? null;
    const primary = cur ?? prev;
    const effectiveMode = this.svgMode === "auto"
      ? (primary?.usesCurrentColor ? "mono" : "color")
      : this.svgMode;

    const renderCard = (info, label, keyPrefix) => {
      const boxSize = Math.max(this.svgSize + 48, 160);
      const sizes = [16, 24, 32, 48];
      const swatches = [
        { name: "Light on Dark", bg: "#0d1117", fg: "#f0f6fc", bd: "#30363d" },
        { name: "Dark on Light", bg: "#ffffff", fg: "#1f2328", bd: "#d1d9e0" },
        { name: "Accent", bg: "#0d1117", fg: t.accent, bd: "#30363d" },
        { name: "Success", bg: "#0d1117", fg: "#3fb950", bd: "#30363d" },
      ];

      return v_flex().id(`${keyPrefix}-card`).flex_none().gap(16).items_center()
        .when(Boolean(label), (el) => el.child(
          div().text_size(11.5).font_semibold().text_color(t.muted).child(label)
        ))
        .child(
          div().id(`${keyPrefix}-stage`).w(boxSize).h(boxSize).rounded(12)
            .bg(stageBg).border_1().border_color(stageBorder)
            .flex().items_center().justify_center()
            .child(this.renderSvgGraphic(info, this.svgSize, stageFg, this.svgMode))
        )
        .child(
          h_flex().px(14).py(10).gap(16).items_end().rounded(8).bg(stageBg).border_1().border_color(stageBorder)
            .children(sizes.map((sz) =>
              v_flex().items_center().gap(6)
                .child(div().h(48).flex().items_center().justify_center()
                  .child(this.renderSvgGraphic(info, sz, stageFg, this.svgMode)))
                .child(div().text_size(10).text_color(isDarkBg ? "#8b949e" : "#59636e").child(`${sz}px`))
            ))
        )
        .when(effectiveMode === "mono", (el) => el.child(
          h_flex().gap(8).items_center().children(swatches.map((sw, si) =>
            div().id(`${keyPrefix}-sw-${si}`).size(36).rounded(8).bg(sw.bg).border_1().border_color(sw.bd)
              .flex().items_center().justify_center().tooltip(sw.name)
              .child(this.renderSvgGraphic(info, 20, sw.fg, "mono"))
          ))
        ));
    };

    return v_flex().id("viewer-svg-preview").flex_1().min_h(0).w_full().overflow_hidden().bg(t.background)
      .child(h_flex().h(36).flex_none().px(14).gap(8).items_center().bg(t.chrome).border_b(1).border_color(t.border)
        .child(div().text_size(11).text_color(t.dim).child("Background"))
        .child(pillBtn(t, "vsvg-bg-dark", "Dark", isDarkBg, (cx2) => { this.svgBg = "dark"; cx2.notify(); }))
        .child(pillBtn(t, "vsvg-bg-light", "Light", !isDarkBg, (cx2) => { this.svgBg = "light"; cx2.notify(); }))
        .child(div().w(1).h(14).bg(t.border))
        .child(div().text_size(11).text_color(t.dim).child("Size"))
        .child(pillBtn(t, "vsvg-sz-64", "64", this.svgSize === 64, (cx2) => { this.svgSize = 64; cx2.notify(); }))
        .child(pillBtn(t, "vsvg-sz-128", "128", this.svgSize === 128, (cx2) => { this.svgSize = 128; cx2.notify(); }))
        .child(pillBtn(t, "vsvg-sz-256", "256", this.svgSize === 256, (cx2) => { this.svgSize = 256; cx2.notify(); }))
        .child(div().w(1).h(14).bg(t.border))
        .child(pillBtn(t, "vsvg-mode-mono", "Mono", effectiveMode === "mono", (cx2) => { this.svgMode = "mono"; cx2.notify(); }))
        .child(pillBtn(t, "vsvg-mode-color", "Color", effectiveMode === "color", (cx2) => { this.svgMode = "color"; cx2.notify(); }))
        .child(div().flex_1())
        .when(Boolean(primary), (el) => el.child(
          div().text_size(11).text_color(t.dim).child(
            `${primary.width}×${primary.height}${primary.viewBox ? ` · viewBox="${primary.viewBox}"` : ""} · ${primary.bytes} B`
          )
        )))
      .child(
        v_flex().id("viewer-svg-stage").flex_1().min_h(0).w_full().overflow_y_scrollbar()
          .p(28).items_center().justify_center()
          .when(this.svgLoading && !primary, (el) => el.child(div().text_color(t.dim).child("Rendering SVG preview…")))
          .when(Boolean(this.svgError), (el) => el.child(div().text_color(t.ansi1).child(this.svgError)))
          .when(Boolean(primary), (el) => el.child(
            prev && cur
              ? h_flex().gap(28).flex_wrap().items_start().justify_center()
                  .child(renderCard(prev, "Before", "vsvg-prev"))
                  .child(renderCard(cur, "After", "vsvg-cur"))
              : renderCard(primary, prev && !cur ? "Deleted" : "", "vsvg-cur")
          ))
      );
  }

  loadImagePreview(cx) {
    const p = this.p;
    if (!p?.root || !isRasterImagePath(p.path)) return;
    this.imgLoading = true;
    this.imgError = null;
    const seq = (this.imgSeq = (this.imgSeq ?? 0) + 1);
    const fullPath = under(p.root, p.path);

    const readWorktreeBytes = async () => {
      if (!p.on) return readLocalBytes(fullPath);
      const r = await exec("sh", ["-c", 'base64 < "$1" | tr -d "\\n"', "sh", fullPath], { cwd: p.root, on: p.on, timeout: 15_000 }).catch(() => null);
      return r?.code === 0 && r.stdout ? decodeBase64(r.stdout) : null;
    };

    const readGitBytes = async (spec) => {
      const r = await exec("sh", ["-c", `${GIT_READ_SH} show "$1" 2>/dev/null | base64 | tr -d "\\n"`, "sh", spec], { cwd: p.root, on: p.on, timeout: 15_000 }).catch(() => null);
      return r?.code === 0 && r.stdout ? decodeBase64(r.stdout) : null;
    };

    cx.spawn(async (cx) => {
      try {
        let curBytes = null;
        let prevBytes = null;
        if (p.kind === "file") {
          curBytes = await readWorktreeBytes();
        } else if (p.kind === "diff") {
          const oldSpec = `${this.staged ? "HEAD" : ""}:${p.from || p.path}`;
          const [c, pr] = await Promise.all([
            this.staged ? readGitBytes(`:${p.path}`) : readWorktreeBytes(),
            readGitBytes(oldSpec),
          ]);
          curBytes = c;
          prevBytes = pr;
        }
        if (this.imgSeq !== seq) return;
        const [current, previous] = await Promise.all([
          curBytes ? cacheRasterImage(curBytes, p.path, "cur") : Promise.resolve(null),
          prevBytes ? cacheRasterImage(prevBytes, p.from || p.path, "prev") : Promise.resolve(null),
        ]);
        if (this.imgSeq !== seq) return;
        if (!current && !previous) {
          this.imgData = null;
          this.imgError = "Could not load or decode this image";
        } else {
          this.imgData = { current, previous };
        }
      } catch (e) {
        if (this.imgSeq === seq) this.imgError = String(e?.message ?? e);
      } finally {
        if (this.imgSeq === seq) {
          this.imgLoading = false;
          this.loading = false;
          cx.notify();
        }
      }
    });
  }

  renderImagePreview(t) {
    const stageBg = this.imgBg === "dark" ? "#0d1117" : this.imgBg === "light" ? "#ffffff" : "#6e7681";
    const stageBorder = this.imgBg === "light" ? "#d1d9e0" : "#30363d";
    const zoom = settings().zoom || 1;

    const cur = this.imgData?.current ?? null;
    const prev = this.imgData?.previous ?? null;
    const primary = cur ?? prev;
    const sideBySide = Boolean(prev && cur);

    const renderCard = (info, label, keyPrefix) => {
      const natW = info.width || 256;
      const natH = info.height || 256;
      let drawW, drawH;
      if (this.imgZoom === "fit") {
        const availW = Math.max(180, (this.imgStage.width || 720) - 88);
        const availH = Math.max(180, (this.imgStage.height || 520) - 104);
        const maxW = sideBySide ? Math.max(160, Math.floor((availW - 32) / 2)) : availW;
        const scale = Math.min(1, maxW / natW, availH / natH);
        drawW = Math.max(16, Math.round(natW * scale));
        drawH = Math.max(16, Math.round(natH * scale));
      } else {
        drawW = Math.max(16, Math.round(natW * this.imgZoom));
        drawH = Math.max(16, Math.round(natH * this.imgZoom));
      }

      return v_flex().id(`${keyPrefix}-card`).flex_none().gap(10).items_center()
        .when(Boolean(label), (el) => el.child(
          div().text_size(11.5).font_semibold().text_color(t.muted).child(label)
        ))
        .child(
          div().id(`${keyPrefix}-stage`).p(16).rounded(10)
            .bg(stageBg).border_1().border_color(stageBorder)
            .flex().items_center().justify_center()
            .child(image(info.relPath).w(drawW).h(drawH).flex_none())
        )
        .when(sideBySide && info.width > 0, (el) => el.child(
          div().text_size(10.5).text_color(t.dim).child(`${info.width}×${info.height} · ${formatBytes(info.bytes)}`)
        ));
    };

    const metaText = primary
      ? `${primary.width && primary.height ? `${primary.width}×${primary.height} px · ` : ""}${formatBytes(primary.bytes)} · ${primary.format}`
      : "";

    return v_flex().id("viewer-img-preview").flex_1().min_h(0).w_full().overflow_hidden().bg(t.background)
      .child(h_flex().h(36).flex_none().px(14).gap(8).items_center().bg(t.chrome).border_b(1).border_color(t.border)
        .child(div().text_size(11).text_color(t.dim).child("Background"))
        .child(pillBtn(t, "vimg-bg-dark", "Dark", this.imgBg === "dark", (cx2) => { this.imgBg = "dark"; cx2.notify(); }))
        .child(pillBtn(t, "vimg-bg-light", "Light", this.imgBg === "light", (cx2) => { this.imgBg = "light"; cx2.notify(); }))
        .child(pillBtn(t, "vimg-bg-gray", "Gray", this.imgBg === "gray", (cx2) => { this.imgBg = "gray"; cx2.notify(); }))
        .child(div().w(1).h(14).bg(t.border))
        .child(div().text_size(11).text_color(t.dim).child("Zoom"))
        .child(pillBtn(t, "vimg-z-fit", "Fit", this.imgZoom === "fit", (cx2) => { this.imgZoom = "fit"; cx2.notify(); }))
        .child(pillBtn(t, "vimg-z-50", "50%", this.imgZoom === 0.5, (cx2) => { this.imgZoom = 0.5; cx2.notify(); }))
        .child(pillBtn(t, "vimg-z-100", "100%", this.imgZoom === 1, (cx2) => { this.imgZoom = 1; cx2.notify(); }))
        .child(pillBtn(t, "vimg-z-200", "200%", this.imgZoom === 2, (cx2) => { this.imgZoom = 2; cx2.notify(); }))
        .child(pillBtn(t, "vimg-z-400", "400%", this.imgZoom === 4, (cx2) => { this.imgZoom = 4; cx2.notify(); }))
        .child(div().flex_1())
        .when(Boolean(metaText), (el) => el.child(div().text_size(11).text_color(t.dim).child(metaText))))
      .child(
        v_flex().id("viewer-img-stage").flex_1().min_h(0).w_full().overflow_y_scrollbar()
          .on_size_change((sz, cx2) => {
            const w = Math.floor((sz?.width ?? 0) / zoom);
            const h = Math.floor((sz?.height ?? 0) / zoom);
            if (w > 0 && h > 0 && (Math.abs(w - this.imgStage.width) >= 4 || Math.abs(h - this.imgStage.height) >= 4)) {
              this.imgStage = { width: w, height: h };
              cx2.notify();
            }
          })
          .p(28).items_center().justify_center()
          .when(this.imgLoading && !primary, (el) => el.child(div().text_color(t.dim).child("Loading image…")))
          .when(Boolean(this.imgError), (el) => el.child(div().text_color(t.ansi1).child(this.imgError)))
          .when(Boolean(primary), (el) => el.child(
            sideBySide
              ? h_flex().gap(28).flex_wrap().items_start().justify_center()
                  .child(renderCard(prev, "Before", "vimg-prev"))
                  .child(renderCard(cur, "After", "vimg-cur"))
              : renderCard(primary, prev && !cur ? "Deleted" : "", "vimg-cur")
          ))
      );
  }
};
