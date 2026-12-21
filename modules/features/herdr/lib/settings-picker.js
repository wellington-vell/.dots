// The settings popup of a panel that syncs with a service (GitHub, Linear): a switch and a few
// segmented choices. A change shows at once from view.optimistic, until status-bar has saved it.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { shared, setShared, props, closeOverlay } from "herdr";

// key is the service's entry in hub.settings; choices are { id, label, options: [{ id, label }] }.
export function renderSettingsPicker(view, t, { key, name, defaults, choices }) {
  const live = shared("hub.settings")?.[key] ?? defaults;
  for (const k of Object.keys(view.optimistic)) {
    if (view.optimistic[k] === live[k]) delete view.optimistic[k];
  }
  const cfg = { ...live, ...view.optimistic };
  const patch = (changes, cx) => {
    Object.assign(view.optimistic, changes);
    setShared("hub.settings.update", { patch: { [key]: { ...live, ...view.optimistic } }, at: Date.now() });
    cx.notify();
  };
  const toggle = (on) => h_flex().w(30).h(17).p(2).rounded(9).flex_none()
    .bg(on ? t.accent : t.raised)
    .border_1().border_color(on ? t.accent : t.input)
    .justify_start().when(on, (el) => el.justify_end())
    .child(div().size(11).rounded(6).bg(on ? t.accent_foreground : t.muted));
  const seg = (id, options, value) => h_flex().p(2).gap(2).rounded(7).bg(t.background).border_1().border_color(t.border)
    .children(options.map((o) =>
      div().id(`${key}-${id}-${o.id}`).flex_1().py(4).px(6).text_center().rounded(5).text_size(11.5).cursor_pointer()
        .bg(value === o.id ? t.selected : t.background).text_color(value === o.id ? t.foreground : t.muted)
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => patch({ [id]: o.id }, cx)).child(o.label),
    ));

  return v_flex().id(`${key}-picker`).track_focus(view.handle)
    .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(props()?.overlay); cx.stop_propagation(); } })
    .size_full().p(12).gap(10).bg(t.popover ?? t.chrome).text_color(t.foreground).text_size(12)
    .child(h_flex().items_center().justify_between()
      .child(div().text_size(12).font_semibold().child(`${name} settings`))
      .child(div().text_size(10).text_color(t.dim).child("Esc")))
    .child(h_flex().id(`${key}-enabled`).h(30).px(8).gap(8).items_center().rounded(7).cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => patch({ enabled: !cfg.enabled }, cx))
      .child(div().flex_1().text_color(cfg.enabled ? t.foreground : t.muted).child(`Sync ${name}`))
      .child(toggle(Boolean(cfg.enabled))))
    .when(Boolean(cfg.enabled), (el) => el.children(choices.map((c) =>
      v_flex().gap(4)
        .child(div().px(2).text_size(11).text_color(t.dim).child(c.label))
        .child(seg(c.id, c.options, cfg[c.id])))));
}
