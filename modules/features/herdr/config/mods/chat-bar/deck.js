// Where each alert card sits: a deck with one card in front and the next ones peeking out
// behind it, or, expanded, a list of all of them.

export const CARD_W = 380;
export const COLLAPSED_W = 196; // half-peeking drawer width against the sidebar edge
export const ICON_W = 30;       // compact icon-only badge width
const PEEK = 9;   // how far each card behind shows
const INSET = 12; // and how much narrower it is, on each side
const LAYERS = 2; // cards behind that show; the rest wait, unseen, under the last one
const GAP = 8;
const GUESS = 132; // a card's height until it has been drawn

export const MODES = [
  { id: "open", label: "Aberto", tip: "Sempre aberto" },
  { id: "collapsed", label: "Recolhido", tip: "Recolhido na lateral (abre ao passar o mouse)" },
  { id: "icon", label: "Ícone", tip: "Apenas ícone (abre ao passar o mouse)" },
];

export function modeOf(value) {
  return MODES.some((m) => m.id === value) ? value : MODES[0].id;
}

export function nextMode(current) {
  const i = MODES.findIndex((m) => m.id === modeOf(current));
  return MODES[(i + 1) % MODES.length].id;
}

// Sidebar-bound resting state: when the right side panel opens, an "open" deck auto-collapses
// unless the user explicitly overrode it for this panel session.
export function resolveMode({ mode, panelOpen = false, panelOverride = null }) {
  const base = modeOf(mode);
  if (panelOpen) {
    if (panelOverride) return modeOf(panelOverride);
    return base === "open" ? "collapsed" : base;
  }
  return base;
}

export const PRIORITIES = [
  { id: "urgent", short: "Urgentes", label: "Urgentes primeiro", hint: "Erros, bloqueados e perguntas antes" },
  { id: "recent", short: "Recentes", label: "Mais recentes", hint: "Último alerta no topo" },
  { id: "space", short: "Espaço", label: "Espaço atual primeiro", hint: "Alertas deste espaço antes" },
  { id: "done", short: "Concluídos", label: "Concluídos primeiro", hint: "Tarefas finalizadas antes" },
];

export function priorityOf(value) {
  return PRIORITIES.some((p) => p.id === value) ? value : PRIORITIES[0].id;
}

export function sortAlerts(list, { priority = "urgent", at, isUrgent, activeSpaceId = null }) {
  const mode = priorityOf(priority);
  const urg = (a) => (isUrgent(a) ? 0 : 1);
  const sp = (a) => (activeSpaceId && a.space === activeSpaceId ? 0 : 1);
  return [...list].sort((x, y) => {
    if (mode === "recent") return at(y) - at(x) || urg(x) - urg(y);
    if (mode === "space") return sp(x) - sp(y) || urg(x) - urg(y) || at(y) - at(x);
    if (mode === "done") return urg(y) - urg(x) || at(y) - at(x);
    return urg(x) - urg(y) || at(y) - at(x);
  });
}

// `below`: the cards behind show under the front one instead of above it.
export function deckLayout({ order, front, heights, expanded, below }) {
  const spots = {};
  if (expanded) {
    let top = 0;
    for (const id of order) {
      const height = heights[id] ?? GUESS;
      spots[id] = { depth: 0, left: 0, top, width: CARD_W, height, opacity: 1 };
      top += height + GAP;
    }
    return { spots, height: Math.max(0, top - GAP) };
  }
  const first = Math.max(0, order.indexOf(front)), height = heights[order[first]] ?? GUESS;
  const behind = Math.min(LAYERS, order.length - 1);
  order.forEach((id, i) => {
    const depth = (i - first + order.length) % order.length, shown = Math.min(depth, behind);
    spots[id] = {
      depth, height, left: shown * INSET, width: CARD_W - 2 * shown * INSET,
      top: (below ? shown : behind - shown) * PEEK, opacity: depth <= behind ? 1 : 0,
    };
  });
  return { spots, height: height + behind * PEEK };
}

// Which card is in front now that `order` is the list. The one being answered stays, and so does
// everything while the pointer is over the deck (`held`), or a click would land on another card.
// `arrived`: an alert that was not there before, which comes to the front otherwise.
export function pickFront({ order, before, front, answering, arrived, held }) {
  if (order.includes(answering)) return answering;
  const was = before.indexOf(front);
  if (was < 0 || (arrived && !held)) return order[0];
  return order.includes(front) ? front : order[Math.min(was, order.length - 1)]; // closed: the next one takes its place
}
