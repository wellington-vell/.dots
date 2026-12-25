// The step a wheel or trackpad scroll makes through a stack of cards: 1, -1, or 0 while it adds up
// to `px`. `last` is an object kept between events.
export function wheelStep(last, e, px = 28) {
  const lines = e.delta_lines, { x = 0, y = 0 } = lines ?? e.delta ?? {}, now = Date.now();
  const moved = Math.abs(y) >= Math.abs(x) ? y : x;
  if (!moved || (lines && now - last.at < 50 && Math.sign(last.dir) === Math.sign(moved))) return 0;
  const sum = (now - last.at <= 220 && e.touch_phase !== "started" ? last.sum : 0) + moved;
  const step = lines || Math.abs(sum) >= px ? (moved < 0 ? 1 : -1) : 0;
  Object.assign(last, { at: now, dir: moved, sum: step ? 0 : sum });
  return step;
}
