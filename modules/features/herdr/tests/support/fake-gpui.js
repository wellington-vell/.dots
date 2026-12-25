// Stands in for `gpui-kit` and `gpui-base`: elements remember what was called on them,
// so a test can look for text or ids and click things.

// Inside a lazy list's renderer, where Herdr refuses handlers: the list has on_item_click for them.
let inRows = false;
const drawRows = (draw) => { inRows = true; try { return draw(); } finally { inRows = false; } };

const SKIP = new Set(["then", "toJSON", "constructor", "inspect", "nodeType"]);

function element(tag, ...args) {
  const node = { tag, args, calls: [], children: [] };
  const el = new Proxy(node, {
    get(target, name) {
      if (typeof name === "symbol" || SKIP.has(name)) return undefined;
      if (name === "$") return node;
      if (name === "when") return (cond, fn) => { if (cond) fn(el); return el; };
      if (name === "child") return (c) => { add(node, c); return el; };
      if (name === "children") return (cs) => { for (const c of cs) add(node, c); return el; };
      if (inRows && name.startsWith("on_")) throw new Error(`${name} inside a list's renderer`);
      return (...a) => { node.calls.push([name, a]); if (name === "hover") a[0](element("style")); return el; };
    },
  });
  return el;
}
function add(node, child) {
  if (child === undefined || child === null || child === false) throw new TypeError(`<${node.tag}> was given ${child} as a child`);
  node.children.push(child);
}

export const div = () => element("div");
export const svg = (path) => element("svg", path);
export const image = (path) => element("image", path);
export const h_flex = () => element("h_flex");
export const v_flex = () => element("v_flex");
export class View {}
export const PathBuilder = new Proxy({}, { get: () => () => element("path") });

// A list draws the rows in view: here, the first thirty.
export const v_virtual_list = (id, count, size, key, draw) => {
  if (Array.isArray(size) && size.length !== count) {
    throw new Error(`v_virtual_list(${id}): item_sizes length ${size.length} !== item_count ${count}`);
  }
  for (let i = 0; i < Math.min(count, 30); i++) key(i);
  return element("list", id, size).children(drawRows(() => draw({ start: 0, end: Math.min(count, 30) })));
};
export const list = (id, count, key, draw) => {
  const out = [];
  const n = Math.min(count, 30);
  for (let i = 0; i < n; i++) { key(i); out.push(drawRows(() => draw(i))); }
  return element("list", id).children(out);
};

class State {
  static new(options = {}) { const s = new this(); s.options = options; s.text = options.value ?? ""; s.on_ = {}; return s; }
  on(name, fn) { this.on_[name] = fn; }
  emit(name, cx) { return this.on_[name]?.({}, cx); }
  value() { return this.text; }
  set_value(v) { this.text = v; }
  selected_range() { return { start: this.text.length, end: this.text.length }; }
  set_selected_range() {}
  focus() { this.focused = true; }
  blur() { this.focused = false; }
  is_focused() { return Boolean(this.focused); }
  release() {}
  offset() { return { x: 0, y: 0 }; }
  content_size() { return { width: 0, height: 0 }; }
  viewport_size() { return { width: 0, height: 0 }; }
  scroll_to_item(i) { this.at = i; }
  scroll_to_bottom() {}
  set_offset() {}
  set_soft_wrap() {}
  set_tab_size() {}
}
export class InputState extends State {}
export class TextareaState extends State {}
export class EditorState extends State {}
export class ScrollHandle extends State {}
export class VirtualListScrollHandle extends State {}
const widget = (tag) => new Proxy({}, { get: () => (...a) => element(tag, ...a) }); // Input.new(…), Scrollbar.vertical(…)
export const Input = widget("input");
export const Editor = widget("editor");
export const Popover = widget("popover");
export const Scrollbar = widget("scrollbar");
export const HoverCard = widget("hover_card");

// -- looking at what was drawn

export function* walk(el) {
  if (el === null || el === undefined) return;
  if (typeof el !== "object" && typeof el !== "function") { yield { text: String(el) }; return; }
  const node = el.$;
  if (!node) return;
  yield node;
  for (const c of node.children) yield* walk(c);
}
export const texts = (el) => [...walk(el)].filter((n) => "text" in n).map((n) => n.text);
export const called = (node, name) => node.calls.filter(([n]) => n === name).map(([, a]) => a);
export const byId = (el, id) => [...walk(el)].find((n) => n.calls && called(n, "id").some(([x]) => x === id));
// Whether an icon turns inside the element with that id.
export const spins = (el, id) => [...walk({ $: byId(el, id) })].some((n) => n.calls && called(n, "spin").length > 0);
export function click(el, id, cx, event = {}) {
  const node = byId(el, id);
  if (!node) throw new Error(`nothing drawn with id ${id}`);
  for (const [fn] of called(node, "on_click")) fn(event, cx);
}
