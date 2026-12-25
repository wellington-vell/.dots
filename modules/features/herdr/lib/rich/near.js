// Draws only the part of a long scrolled column that is on screen or close to it. Herdr cuts off a render
// that takes some 60 ms ("interrupted"), and a long conversation took that on every redraw. Its lazy lists
// don't allow click handlers in their rows, so what is far away is one empty box of the same height here.
import { div } from "gpui-kit";

const AHEAD = 650;    // px drawn above and below what is on screen
const REFILL = 350;   // px left of that when more is drawn
const DRIFT = 300;    // px the drawn part may turn out shorter than expected before more is drawn
const BUDGET = 25;    // ms a render may spend here before it leaves the rest to the next one
const RETRIES = 10;   // renders in a row that may leave something

// One per scroll area. Heights are measured when something is first drawn, and guessed until then.
export class NearWindow {
  constructor(scroll) {
    this.scroll = scroll;
    this.heights = new Map();
    this.drift = 0;
    this.queued = false;
    this.ahead = AHEAD;
    this.cut = 0; // renders in a row that ran out of time
    this.late = false;
  }

  visible() {
    const top = this.scroll.offset().y;
    return { top, bottom: top + (this.scroll.viewport_size().height || 1200) };
  }

  // Call at the start of a render. `y`: how far down the scrolled content the column starts.
  start(y, zoom, cx) {
    const { top, bottom } = this.visible();
    // After running out of time, draw closer to the screen; what was drawn is quicker the second time.
    if (!this.late) this.cut = 0;
    this.ahead = this.late ? (this.ahead > 150 ? this.ahead / 2 : 0) : Math.min(AHEAD, Math.max(150, this.ahead * 2));
    this.late = false;
    this.until = Date.now() + BUDGET;
    this.cx = cx;
    this.zoom = zoom || 1;
    this.drift = 0;
    this.from = top - this.ahead;
    this.to = bottom + this.ahead;
    return { win: this, y, from: this.from, to: this.to };
  }

  // Whether scrolling has come close to what isn't drawn.
  needsMore() {
    if (this.from === undefined) return false;
    const { top, bottom } = this.visible();
    const refill = Math.min(REFILL, this.ahead / 2);
    return (this.from > 0 && top - this.from < refill) || this.to - bottom < refill;
  }

  outOfTime() {
    if (this.late) return true;
    if (Date.now() < this.until || this.cut >= RETRIES) return false;
    this.late = true;
    this.cut++;
    this.redraw(this.cx);
    return true;
  }

  redraw(cx) {
    if (this.queued) return;
    this.queued = true;
    cx.timer.after(0, (cx2) => { this.queued = false; cx2.notify(); });
  }

  measured(key, expected, height, cx) {
    const h = height / this.zoom;
    if (Math.abs((this.heights.get(key) ?? -1) - h) < 0.5) return;
    this.heights.set(key, h);
    this.drift += expected - h;
    if (this.drift >= DRIFT) this.redraw(cx);
  }
}

// The same place, `dy` px further down; `height` cuts it off there, for a box that hides the rest.
export const below = (near, dy, height = Infinity) =>
  near && { ...near, y: near.y + dy, to: Math.min(near.to, near.y + dy + height) };

// Children of a column with `gap` between them. `draw(item, index, near)` returns a div, h_flex or v_flex.
// Without `near`, draws them all.
export function drawNear(near, items, { gap = 0, key, guess, draw }) {
  if (!near) return items.map((item, i) => draw(item, i, null));
  const { win, from, to } = near;
  const out = [];
  let y = near.y;
  let skipped = null;
  const skip = () => {
    if (skipped !== null) out.push(div().flex_none().w_full().h(skipped));
    skipped = null;
  };
  items.forEach((item, i) => {
    const k = key(item, i);
    const h = win.heights.get(k) ?? guess(item, i);
    if (y + h < from || y > to || win.outOfTime()) {
      skipped = skipped === null ? h : skipped + gap + h;
    } else {
      skip();
      out.push(draw(item, i, { ...near, y }).on_size_change(({ height }, cx) => win.measured(k, h, height, cx)));
    }
    y += h + gap;
  });
  skip();
  return out;
}
