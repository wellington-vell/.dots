// Stands in for the `herdr` module. Like the real one, every read hands out a fresh copy
// (that copy is what makes a read expensive), and `calls` counts them.
import { workspace } from "./fixture.js";

export const state = {};
export const calls = {};
export const log = { run: [], exec: [], setShared: [], overlays: [], closedOverlays: [], notified: [] };

const count = (name) => { calls[name] = (calls[name] ?? 0) + 1; };
// Values are kept as JSON and parsed on each read. The benchmark swaps in the host's own copy.
let copier = {
  texts: new Map(),
  read(name, value) {
    let entry = this.texts.get(name);
    if (entry?.value !== value) this.texts.set(name, entry = { value, text: JSON.stringify(value) });
    return JSON.parse(entry.text);
  },
};
export const copyWith = (other) => { copier = other; };
const copy = (name, value) => {
  count(name);
  return value === undefined || value === null ? value : copier.read(name, value);
};

export function resetCalls() { for (const k of Object.keys(calls)) delete calls[k]; }
export function reset(over = {}) {
  resetCalls();
  copier.texts.clear();
  for (const k of Object.keys(log)) log[k] = [];
  for (const k of Object.keys(state)) delete state[k];
  Object.assign(state, workspace(), {
    keys: [], layout: null, props: null, settings: { zoom: 1, font_family: "monospace" }, checking: false,
    window: { platform: "linux", titlebar: "none", buttons: true, maximized: false, fullscreen: false, active: true, visible: true },
    exec: () => ({ code: 1, stdout: "", stderr: "" }), files: {}, commands: [], watches: [],
  }, over);
}
reset();

export const spaces = () => copy("spaces", state.spaces);
export const panes = () => copy("panes", state.panes);
export const agents = () => copy("agents", state.agents);
export const terminals = () => copy("terminals", state.terminals);
export const machines = () => copy("machines", state.machines);
export const focused = () => copy("focused", state.focused);
export const layout = () => copy("layout", state.layout);
export const keys = () => copy("keys", state.keys);
export const theme = () => copy("theme", state.theme);
export const settings = () => copy("settings", state.settings);
export const window = () => copy("window", state.window);
export const props = () => state.props;
export const shared = (key) => copy(`shared:${key}`, state.shared[key]);
export function setShared(key, value) {
  count("setShared");
  log.setShared.push(key);
  state.shared[key] = value === undefined ? null : JSON.parse(JSON.stringify(value));
  return null;
}
export const home = () => "/home/me";
export const appHome = () => "/home/me/.config/herdr-app";
export const checking = () => state.checking;
export const run = (name, args) => { log.run.push([name, args]); return null; };
export const exec = async (cmd, args = [], options = {}) => { log.exec.push([cmd, args, options]); return state.exec(cmd, args, options); };
export const hc = async (args) => exec("hc", args);
export const readTextFile = async (path) => state.files[path] ?? null;
export const writeTextFile = async (path, text) => { state.files[path] = text; return null; };
export const knownAgents = async () => [{ key: "claude", name: "Claude Code", run: ["claude"], installed: true }];
export const openOverlay = (spec) => { log.overlays.push(spec); return `o${log.overlays.length}`; };
export const closeOverlay = (id) => { log.closedOverlays.push(id); return null; };
export const notify = (n) => { log.notified.push(n); return "n1"; };
export const playSound = () => null;
export const setAgentOrder = (order) => { state.agentOrder = order; return null; };
export const nextCommand = () => new Promise((resolve) => { state.commands.push(resolve); });
export const updates = () => ({ app: { version: "0", available: null, ready: null }, core: {}, mode: "off" });
export const terminalRows = () => null;
export const placement = () => state.placement ?? null;
export function watchFolder(path) {
  let settle;
  const pending = new Promise((resolve) => { settle = resolve; });
  pending.cancel = () => settle([]);
  state.watches.push({ path, change: (paths) => settle(paths) });
  return pending;
}
