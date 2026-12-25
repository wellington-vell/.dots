// What a keyboard shortcut is called on this machine.
import { keys, window } from "herdr";
import { SIDEBAR_COMMANDS } from "./layout-feed.js";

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
  const byKey = new Map();
  for (const k of all) {
    const id = `${k.section}\0${k.action}`;
    if (!byKey.has(id)) byKey.set(id, k.keys);
  }
  const formatted = new Map();
  const keyFor = (action, section = "global") => {
    const id = `${section}\0${action}`;
    if (formatted.has(id)) return formatted.get(id);
    const val = formatKey(byKey.get(id), mac);
    formatted.set(id, val);
    return val;
  };
  const tipWithKey = (label, action, fallback = "") => {
    const k = (action ? keyFor(action) : "") || fallback;
    return k ? `${label} (${k})` : label;
  };
  const sidebarKey = () => {
    for (const action of SIDEBAR_COMMANDS) if (keyFor(action)) return keyFor(action);
    return "";
  };
  return { keyFor, tipWithKey, sidebarKey };
}
