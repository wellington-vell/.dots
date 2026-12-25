// The hub layout as the mods see it: which side panels there are, which one is open, whether the
// sidebar is down to its rail, and the commands that change that. tab-bar draws nothing of it but
// owns it: it publishes the state here and answers the commands.
import { layout, run, shared, setShared } from "herdr";

// The side panels, in the order of the rail: ids of the blocks in layouts/hub.json's "panel-body".
// tab-bar toggles panel `id` on its command `tab-bar.<id>`; `action` is the one bound to a key.
export const PANELS = [
  { id: "inbox", label: "Inbox", action: "tab-bar.inbox" },
  { id: "github", label: "GitHub (Issues & PRs)", action: "tab-bar.github" },
  { id: "linear", label: "Linear", action: "tab-bar.linear" },
  { id: "files", label: "Files", action: "tab-bar.files" },
  { id: "search", label: "Search", action: "tab-bar.search-open" },
  { id: "changes", label: "Changes", action: "tab-bar.changes" },
];
export const PANEL_IDS = PANELS.map((p) => p.id);
export const togglePanel = (id) => run(`tab-bar.${id}`);
export const closePanel = () => run("tab-bar.panel-close");

// What toggles the sidebar, by the key a tooltip should name first.
export const SIDEBAR_COMMANDS = ["tab-bar.sidebar-rail", "tab-bar.sidebar-toggle", "layout.toggle:sidebar"];
export const toggleSidebar = () => run("tab-bar.sidebar-rail");
export const expandSidebar = () => run("tab-bar.sidebar-expand");

export function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

// A mod that has read a value once, anywhere, redraws for every later change of it. layout() changes
// at each step of a panel's animation, so only tab-bar reads it, and publishes the parts other mods use.
// setShared() ignores a value that did not change.

// Match the first visible tab frame, including the active child of a stack.
function paneFrame(node) {
  if (!node || node.hidden) return null;
  if (node.content?.tab && node.content.pane) return node.content.pane;
  let children = node.children ?? [];
  if (node.type === "stack") {
    const visible = children.filter(child => !child.hidden);
    children = [visible.find(child => child.id === node.active) ?? visible[0]];
  }
  for (const child of children) {
    const frame = paneFrame(child);
    if (frame) return frame;
  }
  return null;
}

const SIDEBAR_MIN = 160;
// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
export const isNarrow = (px) => px < SIDEBAR_MIN;

function layoutParts(root) {
  const panel = findNode(root, "panel"), body = findNode(root, "panel-body");
  return {
    name: shared("layout") ?? null,
    narrow: isNarrow(findNode(root, "sidebar")?.size?.px ?? Infinity),
    panels: (body?.children ?? []).map((c) => c.id),
    panelOpen: Boolean(panel && !panel.hidden),
    panel: body?.active ?? null,
    headerBelow: paneFrame(root)?.header?.position === "bottom",
  };
}
export const publishLayout = (root) => setShared("hub.layout", layoutParts(root));
export function publishNarrow(px) {
  const parts = shared("hub.layout");
  if (parts) setShared("hub.layout", { ...parts, narrow: isNarrow(px) });
}
export function layoutNow() {
  const parts = shared("hub.layout");
  return parts && parts.name === (shared("layout") ?? null) ? parts : layoutParts(layout()); // a layout without tab-bar
}

// While the sidebar opens or closes, the mode it is heading for: { narrow }, or null once it is there.
export const publishSidebarHiding = (value) => setShared("hub.sidebar.hiding", value);

export function narrow() {
  const h = shared("hub.sidebar.hiding");
  return Boolean(h ? h.narrow : layoutNow().narrow);
}

// Whether side panel `id` is closed or behind another. Panels stay alive while hidden.
export function panelHidden(id) {
  const { panels, panelOpen, panel } = layoutNow();
  return panels.includes(id) && !(panelOpen && panel === id);
}
