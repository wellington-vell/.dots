// This computer's load, from status-bar to usage-meter. setShared() would redraw every mod for
// each reading; mods run in one VM, so the reading is handed over directly and only its reader redraws.
import { shared, setShared } from "herdr";

const KEY = "hub.system";
// Saved now and then so the meter has something to show right after a restart.
const SAVE_EVERY = 10 * 60_000;
const feed = globalThis[Symbol.for("herdr.systemFeed.v1")] ??= { reading: undefined, savedAt: 0, waiting: [] };

// null: this computer gives no readings.
export function publishReading(reading) {
  feed.reading = reading;
  if (!reading || Date.now() - feed.savedAt >= SAVE_EVERY) {
    feed.savedAt = Date.now();
    setShared(KEY, reading);
  }
  for (const wake of feed.waiting.splice(0)) wake();
}

export const systemReading = () => (feed.reading === undefined ? shared(KEY) : feed.reading);
export const nextReading = () => new Promise((resolve) => { feed.waiting.push(resolve); });
