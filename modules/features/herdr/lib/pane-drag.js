// A pane dragged by its header (pane-header), which tab-bar takes to make a tab of it.
import { shared, setShared } from "herdr";

const KEY = "hub.pane.drag", LONGEST = 30_000;

// `drag` is { pane, terminal, tab, name, label, icon, tint, startedAt }.
export const startPaneDrag = (drag) => setShared(KEY, drag);
// The one under way, or null. One that nobody ended is over after a while.
export function paneDrag() {
  const drag = shared(KEY);
  return drag && typeof drag === "object" && drag.pane && Date.now() - (Number(drag.startedAt) || 0) < LONGEST ? drag : null;
}
// Ends it. With `pane`, and `startedAt`, only when it is that one.
export function endPaneDrag({ pane, startedAt } = {}) {
  const drag = shared(KEY);
  if (drag && (!pane || drag.pane === pane) && (!startedAt || drag.startedAt === startedAt)) setShared(KEY, null);
}
