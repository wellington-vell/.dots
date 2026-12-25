// Terminals that belong together: agents and their sub-agents, background shells and tasks.
// terminals() changes with any title, so only status-bar reads it, and publishes what others draw.
import { shared, setShared, terminals } from "herdr";

export function liveRecords(records) {
  if (!records || typeof records !== "object") return null;
  const out = {};
  let any = false;
  for (const [id, rec] of Object.entries(records)) {
    if (!rec || typeof rec !== "object") continue;
    const state = rec.state ?? rec.status ?? null;
    if (!state) continue;
    out[id] = {
      state,
      ...(rec.title ? { title: rec.title } : {}),
      ...(rec.msg ? { msg: rec.msg } : {}),
      ...(rec.app ? { app: rec.app } : {}),
      ...(rec.kind ? { kind: rec.kind } : {}),
      ...(typeof rec.progress === "number" ? { progress: rec.progress } : {}),
    };
    any = true;
  }
  return any ? out : null;
}

// Terminals that have a parent, a name of their own, or live child records (background shells/tasks), and their parents.
export function publishTerminals() {
  const all = terminals(), byAddress = new Map(all.map((k) => [k.address, k])), kept = new Set();
  for (const k of all) {
    if (k.state !== "live" || !(k.parent || k.name || k.template || liveRecords(k.records))) continue;
    for (let at = k; at && !kept.has(at); at = byAddress.get(at.parent)) kept.add(at);
  }
  setShared("hub.terminals", all.filter((k) => kept.has(k)).map(({ address, parent, state, status, name, template, program, records }) => {
    const recs = liveRecords(records);
    return {
      address, parent, state, name, template, program, status: parent ? status : null,
      ...(recs ? { records: recs } : {}),
    };
  }));
}
export const relatedTerminals = () => shared("hub.terminals") ?? terminals();

// An agent's title without the status glyphs its program puts in front.
export const cleanAgentTitle = (s) => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();
