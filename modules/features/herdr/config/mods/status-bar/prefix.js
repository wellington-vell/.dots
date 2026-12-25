// The tmux-like prefix: Ctrl+Space or Ctrl+B, then one key that acts on the pane, tab or space.

import { focused, run } from "herdr";

const MODIFIER_KEYS = new Set([
  "shift", "control", "ctrl", "alt", "option", "super", "cmd", "meta", "platform", "function", "capslock",
]);

export class Prefix {
  constructor(cx) {
    this.on = null; // while it waits for the key: { key, at, pane, terminal }, the last two where it was pressed
    this.watching = false;
    this.handle = cx.focus_handle();
  }

  // The prefix was pressed. Twice sends the key itself to the terminal.
  press(key, cx) {
    if (!this.on) return this.enter(key, cx);
    const again = this.on.key === key;
    const prev = this.exit(cx, { restore: true });
    if (again) run("terminal.send_key", { keys: key, ...(prev?.terminal ? { terminal: prev.terminal } : {}) });
  }

  // In render(): whether it waits for a key. Focus going elsewhere ends it.
  active() {
    if (this.on && Date.now() - this.on.at > 150 && !this.handle.is_focused()) this.on = null;
    return Boolean(this.on);
  }

  enter(key, cx) {
    const f = focused();
    this.on = {
      key,
      at: Date.now(),
      pane: f?.pane ?? null,
      terminal: f?.terminal ?? null,
    };
    this.handle.focus();
    this.watchBlur(cx);
    cx.notify();
  }

  watchBlur(cx) {
    if (this.watching) return;
    this.watching = true;
    const poll = (cx) => {
      if (!this.on) {
        this.watching = false;
        return;
      }
      if (Date.now() - this.on.at > 150 && !this.handle.is_focused()) {
        this.on = null;
        this.watching = false;
        cx.notify();
        return;
      }
      cx.timer.after(150, poll);
    };
    cx.timer.after(200, poll);
  }

  exit(cx, { restore = true } = {}) {
    const prev = this.on;
    this.on = null;
    if (restore && prev) {
      if (prev.pane) run("pane.focus", { pane: prev.pane });
      else if (prev.terminal) run("pane.focus", { terminal: prev.terminal });
    }
    cx.notify();
    return prev;
  }

  onKey(ev, cx) {
    if (!this.on) return;
    const k = (ev?.key ?? "").toLowerCase();
    if (!k || MODIFIER_KEYS.has(k)) return;

    cx.stop_propagation();
    const m = ev.modifiers ?? {};
    const plain = !m.control && !m.alt && !m.platform;
    const prev = this.exit(cx, { restore: true });
    const paneArg = prev?.pane ? { pane: prev.pane } : undefined;

    if (k === "escape") return;
    if (plain && (k === "?" || ev.key_char === "?" || (k === "/" && m.shift))) {
      run("app.help");
      return;
    }
    if (!plain) return;

    if (!m.shift) {
      if (k === "h") run("pane.split", { direction: "down", ...paneArg });
      else if (k === "v") run("pane.split", { direction: "right", ...paneArg });
      else if (k === "x") run("pane.close", paneArg);
      else if (k === "z") run("pane.zoom", paneArg);
      else if (k === "r") run("tab.rename");
      else if (k === "c") run("tab.new");
      else if (k === "k") run("tab.close");
      else if (k === "n") run("tab.next");
      else if (k === "p") run("tab.prev");
      else if (/^[1-9]$/.test(k)) run("tab.select", { index: Number(k) });
    } else {
      if (k === "r") run("space.rename");
      else if (k === "c") run("space.new");
      else if (k === "k") run("space.close");
      else if (k === "p") run("space-list.prev");
      else if (k === "n") run("space-list.next");
    }
  }
}
