import { readFileSync } from "node:fs";
import * as herdr from "herdr";
import { NOW } from "./fixture.js";
import { reading } from "./count-fs.js";

const root = new URL("../../", import.meta.url);
const json = (path) => JSON.parse(readFileSync(new URL(path, root), "utf8"));

export const hubLayout = json("config/layouts/hub.json");
export const keyBindings = Object.entries(json("config/keys.json")).flatMap(([section, binds]) =>
  Object.entries(binds).map(([keys, action]) => ({ section, keys, action: typeof action === "string" ? action : action.command })));

// Lets what was started finish: 12 turns in a row with no file being read or written.
export const flush = async () => {
  for (let quiet = 0; quiet < 12; quiet = reading() ? 0 : quiet + 1) await new Promise((r) => setImmediate(r));
};

let now = NOW;
Date.now = () => now;
globalThis.localStorage = (() => {
  const items = new Map();
  return { getItem: (k) => items.get(k) ?? null, setItem: (k, v) => items.set(k, String(v)), removeItem: (k) => items.delete(k), clear: () => items.clear() };
})();

// Resets the fake workspace. `over` replaces parts of it (see fake-herdr.js).
export function setup(over = {}) {
  now = NOW;
  localStorage.clear();
  herdr.reset({ layout: hubLayout, keys: keyBindings, ...over });
  return herdr;
}

// Starts a mod's view the way Herdr does, with timers that run when the test says so.
export async function mount(name, { props = null, over = {}, keep = false } = {}) {
  if (!keep) setup(over);
  herdr.state.props = props;
  const { default: Mod } = await import(new URL(`config/mods/${name}/main.js`, root));
  const timers = [];
  const cx = {
    notified: 0,
    notify() { cx.notified++; },
    stop_propagation() {},
    write_to_clipboard(text) { cx.clipboard = text; },
    open_url(url) { cx.opened = url; },
    focus_handle: () => ({ focus() { this.on = true; }, is_focused() { return Boolean(this.on); } }),
    sleep: () => new Promise((r) => setImmediate(r)),
    spawn(fn) {
      let done = false;
      const task = Promise.resolve().then(() => fn(cx)).finally(() => { done = true; });
      return Object.assign(task, { is_done: () => done, cancel() {} });
    },
    timer: {
      every(ms, fn) { timers.push({ at: now + ms, ms, fn }); },
      after(ms, fn) { timers.push({ at: now + ms, ms: 0, fn }); },
    },
  };
  const view = new Mod();
  view.init?.(props ?? {}, cx);
  await flush();
  return {
    view, cx, timers,
    render: () => view.render(cx),
    // Moves the clock, running what falls due on the way.
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        now = Math.max(now, next.at);
        if (next.ms) next.at += next.ms; else timers.splice(timers.indexOf(next), 1);
        next.fn(cx);
        await flush();
      }
      now = end;
    },
  };
}
