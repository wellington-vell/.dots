// Space context menu (with Customize icon + color swatches) and Icon/Appearance picker dialog.
import { div, image, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { run, props, openOverlay, closeOverlay, theme, shared, setShared, spaces, panes, exec } from "herdr";
import { rebuildNixos } from "./lib/workspace.js";
import {
  MARK,
  EXTRA_COLORS,
  CURATED_EMOJIS,
  normPath,
  appearanceKey,
  resolveColor,
  isDarkHex,
  loadAppearances,
  setSpaceAppearance,
  getAutoIcons,
  scanProjectIcons,
  materializeIcon,
  listBuiltinIcons,
  renderSpaceMark,
} from "./icons.js";

function liveFolder(space) {
  if (!space) return "";
  const tabIds = new Set((space.tabs ?? []).map((t) => t.id));
  return panes().find((p) => tabIds.has(p.tab) && p.cwd)?.cwd || space.folder || "";
}

export function openSpaceIconPicker(space, repoKey = null) {
  if (!space) return;
  const folder = normPath(liveFolder(space));
  openOverlay({
    mod: "space-list",
    kind: "dialog",
    width: 520,
    height: 590,
    props: {
      overlayMode: "icon-picker",
      spaceId: space.id,
      spaceName: space.name,
      machine: space.machine ?? null,
      folder,
      key: appearanceKey(space.machine, folder),
      repoKey,
    },
  });
}

function pickLinkedWorktree(porcelain) {
  let fallback = null;
  for (const block of String(porcelain || "").split(/\n\n+/)) {
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    const wtLine = lines.find((l) => l.startsWith("worktree "));
    if (!wtLine) continue;
    if (lines.some((l) => l === "bare" || l.startsWith("prunable"))) continue;
    const wtPath = wtLine.slice(9).trim();
    if (!wtPath) continue;
    const branchLine = lines.find((l) => l.startsWith("branch "));
    const branch = branchLine ? branchLine.slice(7).trim().replace(/^refs\/heads\//, "") : "";
    if (branch === "main" || branch === "master") return wtPath;
    if (!fallback) fallback = wtPath;
  }
  return fallback;
}

// ── Context menu on right-click of a space ─────────────────────────────────
export class SpaceContextMenu {
  init(_p, cx) {
    const p = props() ?? {};
    this.spaceId = p.spaceId;
    this.spaceName = p.spaceName ?? "";
    this.machine = p.machine ?? null;
    this.folder = p.folder ?? "";
    this.key = p.key ?? appearanceKey(this.machine, this.folder);
    this.repoKey = p.repoKey ?? null;
    this.isPinned = Boolean(p.isPinned);
    this.isWorktree = Boolean(p.isWorktree);
    this.gitKind = p.gitKind ?? null; // "main" | "linked" | "bare" | null
    this.worktreeFolder = null;
    this.handle = cx.focus_handle();
    this.handle.focus();
    const resolveBareWorktree = async () => {
      const wt = await exec("git", ["--no-optional-locks", "worktree", "list", "--porcelain"], { cwd: this.folder, on: this.machine }).catch(() => null);
      if (wt?.code === 0) this.worktreeFolder = pickLinkedWorktree(wt.stdout);
    };
    if (!this.gitKind && this.folder) {
      cx.spawn(async (cx) => {
        const [top, common] = await Promise.all([
          exec("git", ["--no-optional-locks", "rev-parse", "--show-toplevel"], { cwd: this.folder, on: this.machine }).catch(() => null),
          exec("git", ["--no-optional-locks", "rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: this.folder, on: this.machine }).catch(() => null),
        ]);
        if (common?.code === 0 && common.stdout.trim()) {
          if (top?.code === 0) {
            this.gitKind = common.stdout.trim() === `${top.stdout.trim()}/.git` ? "main" : "linked";
          } else {
            this.gitKind = "bare";
            await resolveBareWorktree();
          }
          cx.notify();
        }
      });
    } else if (this.gitKind === "bare" && this.folder) {
      cx.spawn(async (cx) => {
        await resolveBareWorktree();
        if (this.worktreeFolder) cx.notify();
      });
    }
  }

  dismiss() {
    closeOverlay(props()?.overlay);
  }

  pickColor(color) {
    const colors = { ...(shared("space.colors") ?? {}), [this.spaceId]: color };
    setShared("space.colors", colors);
    const cur = loadAppearances()[this.key];
    if (cur) setSpaceAppearance(this.key, { ...cur, color });
    this.dismiss();
  }

  togglePin() {
    const raw = shared("hub.space.pinned");
    const list = Array.isArray(raw) ? raw.filter((p) => p && typeof p.folder === "string" && p.folder) : [];
    const idx = list.findIndex((p) => appearanceKey(p.machine, p.folder) === this.key || ((p.machine ?? null) === this.machine && p.name === this.spaceName));
    if (idx >= 0) {
      setShared("hub.space.pinned", list.filter((_, i) => i !== idx));
    } else if (this.folder) {
      const colors = shared("space.colors") ?? {};
      setShared("hub.space.pinned", [...list, {
        key: this.key,
        name: this.spaceName,
        folder: this.folder,
        machine: this.machine,
        color: colors[this.spaceId] ?? "ansi6",
      }]);
    }
    this.dismiss();
  }

  render() {
    const t = theme();
    const curColor = (shared("space.colors") ?? {})[this.spaceId] ?? "ansi6";
    const space = spaces().find((s) => s.id === this.spaceId) ?? { id: this.spaceId, name: this.spaceName, machine: this.machine, folder: this.folder };

    const item = (id, icon, label, danger, onClick) => h_flex()
      .id(id)
      .h(29)
      .px(8)
      .gap(9)
      .rounded(6)
      .items_center()
      .cursor_pointer()
      .text_size(12.5)
      .text_color(danger ? t.blocked : t.foreground)
      .hover((s) => s.bg(t.hover))
      .on_click(() => onClick())
      .child(svg(`mods/workspace-chrome/${icon}.svg`).size(13).flex_none().text_color(danger ? t.blocked : t.muted))
      .child(div().flex_1().truncate().child(label));

    return v_flex()
      .id("space-context-menu")
      .track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") { cx.stop_propagation(); this.dismiss(); } })
      .size_full()
      .p(5)
      .gap(1)
      .bg(t.popover ?? t.chrome)
      .text_color(t.foreground)
      .child(item("sm-rename", "square-pen", "Rename", false, () => { this.dismiss(); run("space.rename", { id: this.spaceId }); }))
      .child(item("sm-icon", "layers", "Customize icon…", false, () => { this.dismiss(); openSpaceIconPicker(space, this.repoKey); }))
      .when(!this.isWorktree, (el) => el.child(
        item("sm-pin", this.isPinned ? "pin-off" : "pin", this.isPinned ? "Unpin space" : "Pin space", false, () => this.togglePin()),
      ))
      .when(!this.machine && (this.spaceName === ".dots" || /(?:^|\/)\.dots$/.test(this.folder)), (el) => el.child(
        item("sm-rebuild", "terminal", "Pull & Rebuild NixOS", false, () => {
          this.dismiss();
          rebuildNixos(this.folder, this.spaceId);
        }),
      ))
      .when(this.gitKind === "main" || this.gitKind === "linked" || (this.gitKind === "bare" && Boolean(this.worktreeFolder)), (el) => el
        .child(div().h(1).my(3).mx(6).bg(t.border))
        .child(item("sm-wt-new", "git-branch", "New worktree", false, () => {
          this.dismiss();
          openOverlay({ mod: "worktree", kind: "dialog", width: 460, height: 340, props: { space: this.spaceId, action: "new", ...(this.worktreeFolder ? { folder: this.worktreeFolder } : {}) } });
        }))
        .child(item("sm-wt-open", "folder", "Open worktree", false, () => {
          this.dismiss();
          openOverlay({ mod: "worktree", kind: "dialog", width: 460, height: 340, props: { space: this.spaceId, action: "open", ...(this.worktreeFolder ? { folder: this.worktreeFolder } : {}) } });
        }))
        .when(this.gitKind === "linked", (el2) => el2.child(
          item("sm-wt-rm", "x", "Remove worktree", true, () => {
            this.dismiss();
            openOverlay({ mod: "worktree", kind: "dialog", width: 460, height: 260, props: { space: this.spaceId, action: "remove" } });
          }),
        )),
      )
      .child(div().h(1).my(3).mx(6).bg(t.border))
      .child(
        h_flex().px(8).py(5).gap(6).items_center()
          .child(div().text_size(11).text_color(t.dim).mr(2).child("Color"))
          .children(Object.entries(MARK).map(([k, hex]) => {
            const on = curColor === k || curColor === hex;
            return div()
              .id(`sm-color-${k}`)
              .size(16)
              .rounded(5)
              .bg(hex)
              .cursor_pointer()
              .border(2)
              .border_color(on ? t.foreground : hex)
              .hover((s) => s.opacity(0.85))
              .on_click(() => this.pickColor(k));
          })),
      )
      .child(div().h(1).my(3).mx(6).bg(t.border))
      .child(item("sm-close", "x", "Close", true, () => { this.dismiss(); run("space.close", { id: this.spaceId }); }));
  }
}

// ── Icon & Appearance Picker Dialog ────────────────────────────────────────
export class SpaceIconPicker {
  init(_p, cx) {
    const p = props() ?? {};
    this.spaceId = p.spaceId;
    this.spaceName = p.spaceName ?? "Space";
    this.machine = p.machine ?? null;
    this.folder = p.folder ?? "";
    this.key = p.key ?? appearanceKey(this.machine, this.folder);
    this.repoKey = p.repoKey ?? null;

    this.originalAppearance = loadAppearances()[this.key] ?? null;
    this.originalColor = (shared("space.colors") ?? {})[this.spaceId] ?? "ansi6";
    const inherited = this.originalAppearance ?? (this.repoKey ? loadAppearances()[this.repoKey] : null);
    this.draft = inherited
      ? { ...inherited }
      : { mode: "auto", color: this.originalColor, tile: "#ffffff" };
    if (!this.draft.color) this.draft.color = this.originalColor;

    this.tab = this.draft.mode === "builtin" ? "icons" : this.draft.mode === "letter" ? "emoji" : "project";
    this.scanning = true;
    this.candidates = []; // { abs, rel, name, stamp, cached }
    this.builtin = [];
    this.iconQuery = "";
    this.customPath = this.draft.source ?? "";
    this.customText = this.draft.text ?? "";
    this.hexText = this.draft.color?.startsWith("#") ? this.draft.color : "";
    this.pathError = null;
    this.applyingPath = false;

    this.handle = cx.focus_handle();
    this.iconInput = InputState.new({ placeholder: "Search ~120 icons (nix, docker, python, react, go…)" });
    this.iconInput.on("change", (_e, cx) => {
      this.iconQuery = this.iconInput.value().trim().toLowerCase();
      cx.notify();
    });

    this.pathInput = InputState.new({ placeholder: "Path to SVG, PNG, JPG, WebP or ICO…" });
    if (this.customPath) this.pathInput.set_value(this.customPath);
    this.pathInput.on("change", (_e, cx) => {
      this.customPath = this.pathInput.value();
      this.pathError = null;
      cx.notify();
    });
    this.pathInput.on("submit", (_e, cx) => this.applyCustomPath(cx));

    this.textInput = InputState.new({ placeholder: "Type emoji or 1–2 letters (e.g. ❄️, 🚀, DB)…" });
    if (this.customText) this.textInput.set_value(this.customText);
    this.textInput.on("change", (_e, cx) => {
      this.customText = this.textInput.value();
      this.setDraft({ ...this.draft, mode: "letter", text: this.customText }, cx);
    });

    this.hexInput = InputState.new({ placeholder: "#rrggbb" });
    if (this.hexText) this.hexInput.set_value(this.hexText);
    this.hexInput.on("change", (_e, cx) => {
      const val = this.hexInput.value().trim();
      this.hexText = val;
      if (/^#[0-9a-f]{6}$/i.test(val)) {
        if (this.isIconMode()) this.setDraft({ ...this.draft, tile: val }, cx);
        else this.setDraft({ ...this.draft, color: val }, cx);
      } else {
        cx.notify();
      }
    });

    this.handle.focus();

    cx.spawn(async (cx) => {
      const [icons, scan] = await Promise.all([
        listBuiltinIcons(),
        scanProjectIcons(this.folder, this.machine),
      ]);
      this.builtin = icons;
      this.scanning = false;
      this.candidates = scan.list.map((c) => ({ ...c, cached: null }));
      cx.notify();

      // Materialize thumbnails for discovered project icons (top 12).
      const top = this.candidates.slice(0, 12);
      await Promise.all(top.map(async (c) => {
        c.cached = await materializeIcon(this.machine, c.abs, c.stamp);
      }));
      cx.notify();
    });
  }

  close() {
    try { this.iconInput?.release(); } catch {}
    try { this.pathInput?.release(); } catch {}
    try { this.textInput?.release(); } catch {}
    try { this.hexInput?.release(); } catch {}
  }

  isIconMode() {
    if (this.draft.mode === "builtin" || this.draft.mode === "file") return true;
    if (this.draft.mode === "auto") return Boolean(this.autoIconPath());
    return false;
  }

  autoIconPath() {
    const auto = getAutoIcons();
    return auto[this.key]?.path ?? (this.repoKey ? auto[this.repoKey]?.path : null) ?? this.candidates.find((c) => c.cached)?.cached ?? null;
  }

  syncPreviewLive() {
    setSpaceAppearance(this.key, this.draft);
    if (this.draft.color) {
      const colors = { ...(shared("space.colors") ?? {}), [this.spaceId]: this.draft.color };
      setShared("space.colors", colors);
    }
  }

  setDraft(next, cx) {
    this.draft = next;
    this.syncPreviewLive();
    cx.notify();
  }

  async applyCustomPath(cx) {
    const raw = (this.customPath ?? "").trim();
    if (!raw || this.applyingPath) return;
    this.applyingPath = true;
    this.pathError = null;
    cx.notify();
    try {
      const resolved = raw.startsWith("~") ? raw.replace(/^~/, "") : raw;
      const target = raw.startsWith("~") ? `${this.folder ? "" : ""}${raw}` : resolved;
      // Expand leading ~ in shell if needed.
      let abs = target;
      if (raw.startsWith("~/")) {
        const home = await exec("sh", ["-c", "printf '%s' \"$HOME\""], { on: this.machine, timeout: 3_000 }).catch(() => null);
        if (home?.code === 0 && home.stdout.trim()) abs = `${home.stdout.trim()}/${raw.slice(2)}`;
      } else if (!raw.startsWith("/") && this.folder) {
        abs = `${this.folder}/${raw}`;
      }
      const cached = await materializeIcon(this.machine, abs);
      if (!cached) {
        this.pathError = "Could not load image (must be SVG, PNG, JPG, WebP or ICO)";
      } else {
        this.setDraft({ ...this.draft, mode: "file", path: cached, source: abs, tile: this.draft.tile ?? "#ffffff" }, cx);
      }
    } finally {
      this.applyingPath = false;
      cx.notify();
    }
  }

  cancel() {
    setSpaceAppearance(this.key, this.originalAppearance);
    const colors = { ...(shared("space.colors") ?? {}), [this.spaceId]: this.originalColor };
    setShared("space.colors", colors);
    closeOverlay(props()?.overlay);
  }

  save() {
    this.syncPreviewLive();
    closeOverlay(props()?.overlay);
  }

  resetAuto(cx) {
    this.draft = { mode: "auto", color: this.originalColor, tile: "#ffffff" };
    setSpaceAppearance(this.key, null);
    const colors = { ...(shared("space.colors") ?? {}), [this.spaceId]: this.originalColor };
    setShared("space.colors", colors);
    cx.notify();
  }

  subtitle() {
    if (this.draft.mode === "builtin") return `Built-in icon · ${this.draft.icon}`;
    if (this.draft.mode === "file") return `Image · ${(this.draft.source ?? this.draft.path ?? "").split("/").pop()}`;
    if (this.draft.mode === "letter") return this.draft.text ? `Custom badge · ${this.draft.text}` : "Letter badge";
    const auto = getAutoIcons()[this.key];
    return auto?.path ? `Automatic · ${auto.name ?? "project icon"}` : "Automatic · falls back to letter";
  }

  renderProjectTab(t) {
    const shown = this.candidates.slice(0, 12);
    const tile = this.draft.tile ?? "#ffffff";
    const tileBg = tile === "none" ? null : resolveColor(tile, t);
    const pill = (id, label, active, onClick) => div()
      .id(id).px(10).h(26).flex().items_center().rounded(6).cursor_pointer().text_size(11.5).font_medium()
      .border_1().border_color(active ? t.accent : t.border)
      .bg(active ? t.selected : t.raised)
      .text_color(active ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click(onClick)
      .child(label);

    return v_flex().flex_1().min_h(0).gap(12)
      .child(
        h_flex().gap(8).items_center()
          .child(pill("pk-auto", "Automatic (project)", this.draft.mode === "auto", (_e, cx) => this.setDraft({ ...this.draft, mode: "auto" }, cx)))
          .child(pill("pk-letter", "Letter only", this.draft.mode === "letter" && !this.draft.text, (_e, cx) => {
            this.customText = "";
            this.textInput.set_value("");
            this.setDraft({ ...this.draft, mode: "letter", text: "" }, cx);
          })),
      )
      .child(
        v_flex().flex_1().min_h(0).gap(6)
          .child(div().text_size(11).font_medium().text_color(t.dim).child(this.scanning ? "Scanning project for icons…" : shown.length ? `Project icons (${this.candidates.length} found)` : "No favicon or logo found in this project"))
          .when(shown.length > 0, (el) => el.child(
            h_flex().flex_1().min_h(0).gap(8).flex_wrap().items_start().content_start().overflow_y_scrollbar()
              .children(shown.map((c, idx) => {
                const selected = this.draft.mode === "file" && this.draft.source === c.abs;
                return v_flex()
                  .id(`pk-cand-${idx}`)
                  .w(88)
                  .p(6)
                  .gap(5)
                  .rounded(8)
                  .items_center()
                  .cursor_pointer()
                  .border_1()
                  .border_color(selected ? t.accent : t.border)
                  .bg(selected ? t.selected : t.raised)
                  .hover((s) => s.bg(t.hover))
                  .tooltip(c.rel)
                  .on_click((_e, cx) => {
                    if (c.cached) this.setDraft({ ...this.draft, mode: "file", path: c.cached, source: c.abs, tile: this.draft.tile ?? "#ffffff" }, cx);
                  })
                  .child(
                    h_flex().size(36).rounded(7).items_center().justify_center()
                      .when(Boolean(tileBg), (box) => box.bg(tileBg))
                      .child(c.cached ? image(c.cached).size(tileBg ? 28 : 34) : div().text_size(10).text_color(t.dim).child("…")),
                  )
                  .child(div().w_full().truncate().text_center().text_size(10.5).text_color(t.muted).child(c.name));
              })),
          )),
      )
      .child(
        v_flex().gap(4).flex_none()
          .child(div().text_size(11).font_medium().text_color(t.dim).child("Custom image file"))
          .child(
            h_flex().gap(6).items_center()
              .child(div().flex_1().min_w(0).child(Input.new(this.pathInput)))
              .child(
                div()
                  .id("pk-apply-path")
                  .px(10).h(28).flex_none().flex().items_center().rounded(6).cursor_pointer().text_size(12).font_medium()
                  .bg(t.raised).border_1().border_color(t.border).text_color(t.foreground)
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => this.applyCustomPath(cx))
                  .child(this.applyingPath ? "…" : "Use"),
              ),
          )
          .when(Boolean(this.pathError), (el) => el.child(div().text_size(11).text_color(t.blocked).child(this.pathError))),
      );
  }

  renderIconsTab(t) {
    const q = this.iconQuery;
    const filtered = q ? this.builtin.filter((i) => i.name.includes(q)) : this.builtin;
    const tile = this.draft.tile ?? "none";
    const tileBg = tile === "none" ? null : resolveColor(tile, t);
    const monoFg = tileBg ? (isDarkHex(tileBg) ? "#ffffff" : "#111318") : t.foreground;
    return v_flex().flex_1().min_h(0).gap(10)
      .child(Input.new(this.iconInput))
      .child(
        v_flex().flex_1().min_h(0).overflow_y_scrollbar()
          .child(
            h_flex().gap(6).flex_wrap().items_start()
              .children(filtered.map((ic) => {
                const selected = this.draft.mode === "builtin" && this.draft.icon === ic.name;
                return v_flex()
                  .id(`pk-bi-${ic.name}`)
                  .w(74).py(6).px(4).gap(4).rounded(7).items_center().cursor_pointer()
                  .border_1().border_color(selected ? t.accent : t.border)
                  .bg(selected ? t.selected : t.raised)
                  .hover((s) => s.bg(t.hover))
                  .tooltip(ic.name)
                  .on_click((_e, cx) => this.setDraft({ ...this.draft, mode: "builtin", icon: ic.name, tint: ic.tint, tile: this.draft.tile ?? (ic.tint ? this.draft.color : "none") }, cx))
                  .child(
                    h_flex().size(28).rounded(6).items_center().justify_center()
                      .when(Boolean(tileBg), (box) => box.bg(tileBg))
                      .child(
                        ic.tint
                          ? svg(`icons/${ic.name}.svg`).size(tileBg ? 18 : 22).text_color(monoFg)
                          : image(`icons/${ic.name}.svg`).size(tileBg ? 20 : 22),
                      ),
                  )
                  .child(div().w_full().truncate().text_center().text_size(10).text_color(t.muted).child(ic.name));
              })),
          ),
      );
  }

  renderEmojiTab(t) {
    const fill = resolveColor(this.draft.color, t);
    return v_flex().flex_1().min_h(0).gap(10)
      .child(Input.new(this.textInput))
      .child(
        v_flex().flex_1().min_h(0).overflow_y_scrollbar()
          .child(
            h_flex().gap(6).flex_wrap().items_start()
              .children(CURATED_EMOJIS.map((em, i) => {
                const selected = this.draft.mode === "letter" && this.draft.text === em;
                return h_flex()
                  .id(`pk-em-${i}`)
                  .size(40).rounded(8).items_center().justify_center().cursor_pointer().text_size(18)
                  .border_1().border_color(selected ? t.accent : t.border)
                  .bg(selected ? fill : t.raised)
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => {
                    this.customText = em;
                    this.textInput.set_value(em);
                    this.setDraft({ ...this.draft, mode: "letter", text: em }, cx);
                  })
                  .child(em);
              })),
          ),
      );
  }

  renderColorRow(t) {
    const iconMode = this.isIconMode();
    const current = iconMode ? (this.draft.tile ?? (this.draft.mode === "builtin" ? "none" : "#ffffff")) : (this.draft.color ?? "ansi6");
    const swatches = iconMode
      ? [
          { id: "none", label: "No background", value: "none", bg: null },
          { id: "white", label: "White", value: "#ffffff", bg: "#ffffff" },
          { id: "dark", label: "Dark", value: "#1f2329", bg: "#1f2329" },
          ...Object.entries(MARK).map(([k, hex]) => ({ id: k, label: k, value: k, bg: hex })),
        ]
      : [
          ...Object.entries(MARK).map(([k, hex]) => ({ id: k, label: k, value: k, bg: hex })),
          ...EXTRA_COLORS.map((hex, i) => ({ id: `x${i}`, label: hex, value: hex, bg: hex })),
        ];

    return h_flex().gap(8).items_center().flex_none()
      .child(div().w(68).flex_none().text_size(11.5).text_color(t.dim).child(iconMode ? "Tile bg" : "Color"))
      .child(
        h_flex().flex_1().gap(5).items_center().flex_wrap()
          .children(swatches.map((sw) => {
            const on = current === sw.value || (sw.bg && current === sw.bg);
            return h_flex()
              .id(`pk-sw-${sw.id}`)
              .size(20).rounded(5).items_center().justify_center().cursor_pointer()
              .when(Boolean(sw.bg), (el) => el.bg(sw.bg))
              .when(!sw.bg, (el) => el.bg(t.raised).child(svg("mods/workspace-chrome/x.svg").size(10).text_color(t.dim)))
              .border(2).border_color(on ? t.accent : (sw.bg ? sw.bg : t.border))
              .tooltip(sw.label)
              .on_click((_e, cx) => {
                if (iconMode) this.setDraft({ ...this.draft, tile: sw.value }, cx);
                else this.setDraft({ ...this.draft, color: sw.value }, cx);
              });
          })),
      )
      .child(div().w(84).flex_none().child(Input.new(this.hexInput)));
  }

  render() {
    const t = theme();
    const tabBtn = (id, label) => div()
      .id(`pk-tab-${id}`)
      .px(12).h(28).flex().items_center().rounded(6).cursor_pointer().text_size(12).font_medium()
      .bg(this.tab === id ? t.selected : t.chrome)
      .text_color(this.tab === id ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        this.tab = id;
        cx.notify();
        if (id === "icons") cx.timer.after(20, () => this.iconInput.focus());
      })
      .child(label);

    return v_flex()
      .id("space-icon-picker")
      .track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") { cx.stop_propagation(); this.cancel(); } })
      .size_full()
      .p(16)
      .gap(12)
      .bg(t.popover ?? t.chrome)
      .text_color(t.foreground)
      // Header with live 36px preview
      .child(
        h_flex().gap(12).items_center().flex_none()
          .child(renderSpaceMark({
            name: this.spaceName,
            color: this.draft.color,
            appearance: this.draft,
            autoIconPath: this.autoIconPath(),
            size: 36,
            radius: 9,
            fontSize: 16,
            t,
          }))
          .child(
            v_flex().flex_1().min_w(0).gap(2)
              .child(div().text_size(14).font_semibold().truncate().child(`Customize "${this.spaceName}"`))
              .child(div().text_size(11.5).text_color(t.dim).truncate().child(this.subtitle())),
          ),
      )
      // Tabs
      .child(
        h_flex().gap(4).p(3).rounded(8).bg(t.chrome).border_1().border_color(t.border).flex_none()
          .child(tabBtn("project", "Project"))
          .child(tabBtn("icons", `Icons (${this.builtin.length || "…"})`))
          .child(tabBtn("emoji", "Emoji / Text")),
      )
      // Active tab body
      .child(
        this.tab === "icons"
          ? this.renderIconsTab(t)
          : this.tab === "emoji"
            ? this.renderEmojiTab(t)
            : this.renderProjectTab(t),
      )
      // Color / Tile background row
      .child(div().h(1).bg(t.border).flex_none())
      .child(this.renderColorRow(t))
      // Footer buttons
      .child(
        h_flex().gap(8).items_center().flex_none().pt(2)
          .child(
            div().id("pk-reset").px(10).h(28).flex().items_center().rounded(6).cursor_pointer().text_size(12)
              .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => this.resetAuto(cx))
              .child("Reset"),
          )
          .child(div().flex_1())
          .child(
            div().id("pk-cancel").px(12).h(28).flex().items_center().rounded(6).cursor_pointer().text_size(12)
              .bg(t.raised).border_1().border_color(t.border).text_color(t.muted)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => this.cancel())
              .child("Cancel"),
          )
          .child(
            div().id("pk-save").px(14).h(28).flex().items_center().rounded(6).cursor_pointer().text_size(12).font_medium()
              .bg(t.selected).border_1().border_color(t.accent).text_color(t.foreground)
              .hover((s) => s.bg(t.hover))
              .on_click(() => this.save())
              .child("Save"),
          ),
      );
  }
}
