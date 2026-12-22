// What several mods ask about the workspace: where the user is, what a shortcut is called,
// and whether the sidebar is down to its rail.
import { spaces, panes, focused, layout, keys, window, shared, run, watchFolder } from "herdr";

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

const KEY_LABEL = { escape: "Esc", enter: "Enter", space: "Space", tab: "Tab", backspace: "Backspace", up: "↑", down: "↓", left: "←", right: "→" };
function formatKey(spec, mac) {
  if (!spec) return "";
  const mod = { cmd: mac ? "⌘" : "Ctrl+", ctrl: mac ? "⌃" : "Ctrl+", shift: mac ? "⇧" : "Shift+", alt: mac ? "⌥" : "Alt+", option: mac ? "⌥" : "Alt+" };
  const parts = spec.endsWith("--") ? [...spec.slice(0, -2).split("-"), "-"] : spec.split("-");
  return parts.map((p) => {
    const lo = p.toLowerCase();
    return mod[lo] ?? KEY_LABEL[lo] ?? (p.length === 1 ? p.toUpperCase() : p[0].toUpperCase() + p.slice(1));
  }).join("");
}

// Looks up shortcuts as shown to the user ("Ctrl+Shift+P"). keys() copies every binding, so a
// render that names several calls this once and asks the result.
export function shortcuts() {
  const all = keys(), mac = window()?.platform === "macos";
  const keyFor = (action, section = "global") => formatKey(all.find((k) => k.section === section && k.action === action)?.keys, mac);
  const tipWithKey = (label, action, fallback = "") => {
    const k = (action ? keyFor(action) : "") || fallback;
    return k ? `${label} (${k})` : label;
  };
  const sidebarKey = () => keyFor("tab-bar.sidebar-rail") || keyFor("tab-bar.sidebar-toggle") || keyFor("layout.toggle:sidebar");
  return { keyFor, tipWithKey, sidebarKey };
}

export function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
export const narrow = () => {
  const h = shared("hub.sidebar.hiding");
  return h ? Boolean(h.narrow) : (findNode(layout(), "sidebar")?.size?.px ?? Infinity) < 160;
};

// Whether side panel `id` is closed or behind another. Panels stay alive while hidden.
export function panelHidden(id) {
  const root = layout(), body = findNode(root, "panel-body");
  if (!body?.children?.some((c) => c.id === id)) return false;
  return Boolean(findNode(root, "panel")?.hidden) || body.active !== id;
}

export const toggleSidebar = () => run("tab-bar.sidebar-rail");

// A panel that follows a folder keeps a `context` for the place it shows, and refreshes when
// the folder changes, every ten seconds, and when the window comes back.

// Whether it is time to refresh. `view` has context, loading and, when it runs commands, busy.
// With `panel`, its id in the layout, it waits while that panel is hidden and catches up once shown.
export function refreshDue(view) {
  const active = window()?.active !== false, context = view.context;
  const refocused = active && view.windowActive === false;
  view.windowActive = active;
  if (!context) return false;
  if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
  if (!active || view.loading || view.busy) return false;
  const now = Date.now();
  const due = context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt;
  return Boolean(due) && !(view.panel && panelHidden(view.panel));
}

// Marks the context dirty when something under `root` changes (local folders only).
export function watchRoot(view, root, context, cx) {
  if (context.on || context.watch?.root === root) return;
  context.watch?.pending?.cancel();
  const watch = { root };
  context.watch = watch;
  cx.spawn(async (cx) => {
    try {
      while (view.context === context && context.watch === watch) {
        watch.pending = watchFolder(root);
        const paths = await watch.pending;
        if (paths.length && context.watch === watch && view.current(context)) {
          context.dirtyAt = Date.now() + 1;
          view.refreshIfDue(cx);
        }
      }
    } catch {
      if (context.watch === watch) context.watch = null;
    }
  });
}
