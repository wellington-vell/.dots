// Popup to choose the agent, its model and effort for a task, and start it. Opened with
// openAgentPicker (lib/agent-launcher.js).

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { closeOverlay, props, theme } from "herdr";
import { AGENT_EFFORTS, EFFORT_LABELS, agentSupportsModel, ensureAgentModels, launchAgent, loadAgentConfig, modelsOf, resolveAgentSelection } from "./lib/agent-launcher.js";

export default class AgentPicker extends View {
  init(initialProps, cx) {
    this.p = initialProps ?? props() ?? {};
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.agents = Array.isArray(this.p.agents) ? this.p.agents : [];
    this.config = loadAgentConfig();
    const has = (key) => this.agents.some((a) => a.key === key);
    this.key = [this.p.selectedKey, this.config.agent, "claude"].find(has) ?? this.agents[0]?.key ?? "claude";
    this.config.agent = this.key;
    ensureAgentModels(this.key, cx);
  }

  render() {
    const t = theme();
    const list = this.agents;
    const launch = this.p.launch || null;
    const closeMe = () => closeOverlay(this.p.overlay);
    const activeKey = this.key;
    const activeAgent = list.find((a) => a.key === activeKey) ?? list[0] ?? null;
    const cfg = this.config;
    const { models, loading: modelsLoading } = modelsOf(activeKey);
    const defaultModel = models.find((m) => m.isDefault) ?? null;
    const supportsModels = agentSupportsModel(activeKey);

    const rawModel = cfg.models?.[activeKey] ?? null;
    const curModelId = typeof rawModel === "string" ? rawModel : (rawModel?.id || "");
    const curModelEntry = curModelId ? models.find((m) => m.id === curModelId) : null;
    const effortList = activeKey === "antigravity" && curModelEntry?.efforts?.length
      ? curModelEntry.efforts
      : (AGENT_EFFORTS[activeKey] ?? []);
    const curEffort = String(cfg.efforts?.[activeKey] || "");
    const effectiveEffort = curEffort && effortList.includes(curEffort) ? curEffort : "";
    const previewCfg = {
      ...cfg,
      agent: activeKey,
      efforts: { ...(cfg.efforts ?? {}), [activeKey]: effectiveEffort },
    };
    const resolved = activeAgent ? resolveAgentSelection(activeAgent, previewCfg, models) : { argv: [], summary: "" };

    const updateModelEntry = (modelObj, effVal) => {
      const nextModels = { ...(cfg.models ?? {}) };
      if (!modelObj) {
        delete nextModels[activeKey];
      } else {
        let resolvedId = modelObj.id;
        if (activeKey === "antigravity" && modelObj.variants) {
          resolvedId = (effVal && modelObj.variants[effVal]) || modelObj.defaultVariantId || modelObj.id;
        }
        nextModels[activeKey] = { id: modelObj.id, label: modelObj.label || modelObj.id, resolvedId };
      }
      this.config = { ...cfg, agent: activeKey, models: nextModels };
    };

    const launchNow = () => {
      if (!activeAgent) return;
      const finalCfg = {
        agent: activeKey,
        models: { ...(cfg.models ?? {}) },
        efforts: { ...(cfg.efforts ?? {}), [activeKey]: effectiveEffort },
      };
      if (activeKey === "antigravity" && curModelEntry?.variants) {
        finalCfg.models[activeKey] = {
          id: curModelEntry.id,
          label: curModelEntry.label,
          resolvedId: (effectiveEffort && curModelEntry.variants[effectiveEffort]) || curModelEntry.defaultVariantId,
        };
      }
      closeMe();
      if (this.p.parentOverlay) closeOverlay(this.p.parentOverlay);
      if (launch) launchAgent(activeAgent, launch, finalCfg);
    };

    const agentIcon = (a, sz = 14) => !a?.icon ? null
      : a.tint
        ? svg(a.icon).size(sz).flex_none().text_color(t.foreground)
        : image(a.icon).size(sz).flex_none();
    const accentBg = t.accent ?? t.solid;
    const accentFg = t.accent_foreground ?? t.solid_foreground ?? "#ffffff";
    const sectionLbl = (txt) => div().px(4).pb(4).text_size(11).font_semibold().text_color(t.dim).child(txt);

    return v_flex()
      .id("agent-picker")
      .track_focus(this.handle)
      .on_key_down((e, cx2) => {
        if (e.key === "escape") {
          closeMe();
          cx2.stop_propagation();
        } else if (e.key === "enter") {
          launchNow();
          cx2.stop_propagation();
        }
      })
      .size_full()
      .bg(t.popover ?? t.chrome)
      .text_color(t.foreground)
      .text_size(12.5)
      // Header
      .child(h_flex().flex_none().px(12).py(9).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().child(this.p.menuTitle || "Choose agent…"))
        .child(div().text_size(10.5).text_color(t.dim).child("Esc")))
      // Body: Provider + Model + Effort
      .child(v_flex().flex_1().min_h(0).p(10).gap(10)
        // 1. Provider selector
        .child(v_flex().flex_none().gap(2)
          .child(sectionLbl("Provider"))
          .child(h_flex().gap(5).flex_wrap()
            .children(list.map((a) => {
              const on = a.key === activeKey;
              return h_flex()
                .id(`agent-${a.key}`)
                .h(28)
                .px(8)
                .gap(6)
                .rounded(6)
                .items_center()
                .flex_none()
                .cursor_pointer()
                .border_1()
                .border_color(on ? accentBg : t.border)
                .bg(on ? (t.selected ?? t.raised) : (t.raised ?? t.background))
                .text_color(on ? t.foreground : t.muted)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx2) => {
                  this.key = a.key;
                  this.config = { ...cfg, agent: a.key };
                  ensureAgentModels(a.key, cx2);
                  cx2.notify();
                })
                .when(Boolean(a.icon), (ic) => ic.child(agentIcon(a, 13)))
                .child(div().text_size(12).font_medium().child(a.name));
            }))))
        // 2. Model selector
        .child(v_flex().flex_1().min_h(0).gap(2)
          .child(h_flex().items_center().justify_between()
            .child(sectionLbl("Model"))
            .when(modelsLoading, (el) => el.child(div().pb(4).pr(4).text_size(10.5).text_color(t.dim).child("Loading…"))))
          .when(!supportsModels, (el) => el.child(
            div().px(8).py(10).rounded(6).bg(t.background ?? t.chrome).border_1().border_color(t.border)
              .text_size(11.5).text_color(t.dim)
              .child(`Model & effort are configured inside ${activeAgent?.name || "this agent"}.`)
          ))
          .when(supportsModels, (el) => el.child(
            v_flex().id("agent-models").flex_1().min_h(0).p(3).gap(1).rounded(7)
              .bg(t.background ?? t.chrome).border_1().border_color(t.border).overflow_y_scrollbar()
              // Default option
              .child(h_flex().id("agent-m-default").h(27).px(8).gap(8).rounded(5).items_center().flex_none()
                .cursor_pointer()
                .bg(!curModelId ? (t.selected ?? t.raised) : "#00000000")
                .text_color(!curModelId ? t.foreground : t.muted)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx2) => {
                  updateModelEntry(null, effectiveEffort);
                  cx2.notify();
                })
                .child(div().flex_1().min_w(0).truncate().text_size(12).font_medium().child("Default"))
                .child(div().text_size(10.5).text_color(t.dim).child(defaultModel ? (defaultModel.label || defaultModel.id) : "CLI default"))
                .when(!curModelId, (c) => c.child(svg("assets/octicons/check.svg").size(12).flex_none().text_color(t.foreground))))
              // Discovered / available models
              .children(models.map((m, mi) => {
                const on = curModelId === m.id;
                const meta = m.isDefault ? "default"
                  : m.note ? m.note
                  : m.efforts?.length ? m.efforts.map((e) => EFFORT_LABELS[e] ?? e).join("/") : "";
                return h_flex().id(`agent-m-${mi}`).h(27).px(8).gap(8).rounded(5).items_center().flex_none()
                  .cursor_pointer()
                  .bg(on ? (t.selected ?? t.raised) : "#00000000")
                  .text_color(on ? t.foreground : t.muted)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_e, cx2) => {
                    const nextEff = m.efforts?.length && effectiveEffort && !m.efforts.includes(effectiveEffort) ? "" : effectiveEffort;
                    if (nextEff !== effectiveEffort) {
                      this.config = { ...cfg, efforts: { ...(cfg.efforts ?? {}), [activeKey]: nextEff } };
                    }
                    updateModelEntry(m, nextEff);
                    cx2.notify();
                  })
                  .child(div().flex_1().min_w(0).truncate().text_size(12).when(on, (x) => x.font_medium()).child(m.label || m.id))
                  .when(Boolean(meta), (x) => x.child(div().flex_none().text_size(10.5).text_color(t.dim).child(meta)))
                  .when(on, (c) => c.child(svg("assets/octicons/check.svg").size(12).flex_none().text_color(t.foreground)));
              }))
          )))
        // 3. Effort selector
        .when(effortList.length > 0, (el) => el.child(
          v_flex().flex_none().gap(2)
            .child(sectionLbl("Effort"))
            .child(h_flex().p(2).gap(2).rounded(7).bg(t.background ?? t.chrome).border_1().border_color(t.border)
              .children(["", ...effortList].map((eff) => {
                const on = effectiveEffort === eff;
                return div()
                  .id(`agent-eff-${eff || "default"}`)
                  .flex_1()
                  .h(25)
                  .px(4)
                  .rounded(5)
                  .flex()
                  .items_center()
                  .justify_center()
                  .cursor_pointer()
                  .text_size(11.5)
                  .when(on, (x) => x.bg(t.selected ?? t.raised).text_color(t.foreground).font_semibold())
                  .when(!on, (x) => x.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
                  .on_click((_e, cx2) => {
                    const nextEfforts = { ...(cfg.efforts ?? {}), [activeKey]: eff };
                    this.config = { ...cfg, agent: activeKey, efforts: nextEfforts };
                    if (curModelEntry) updateModelEntry(curModelEntry, eff);
                    cx2.notify();
                  })
                  .child(EFFORT_LABELS[eff] ?? eff);
              })))
        )))
      // Footer: active summary + Launch button
      .child(h_flex().flex_none().px(12).py(9).gap(8).items_center().border_t(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim)
          .child(resolved.summary ? `${activeAgent?.name || activeKey} · ${resolved.summary}` : `${activeAgent?.name || activeKey} · Default`))
        .child(h_flex().id("agent-go").flex_none().h(28).px(12).gap(6).items_center().rounded(6)
          .bg(accentBg).text_color(accentFg).text_size(12).font_semibold()
          .cursor_pointer().hover((s) => s.opacity(0.9))
          .on_click(() => launchNow())
          .child(this.p.actionLabel || "Launch")));
  }
}
