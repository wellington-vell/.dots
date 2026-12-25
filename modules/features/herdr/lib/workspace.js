// The place the user is working in.
import { spaces, panes, focused } from "herdr";

// The last directory seen in each space, for when nothing in it is focused.
export const spaceCwd = globalThis[Symbol.for("herdr.spaceCwd.v1")] ??= new Map();

// The directory and machine the user is working in.
export function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  const liveCwd = pane?.cwd || f?.cwd;
  if (space?.id && liveCwd) spaceCwd.set(space.id, liveCwd);
  const cwd = liveCwd || (space?.id ? spaceCwd.get(space.id) : null) || space?.folder;
  return { cwd, on, space: space?.id };
}
