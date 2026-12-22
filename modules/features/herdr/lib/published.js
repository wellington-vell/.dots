// Large values one mod writes and many draw from (hub.github, hub.linear). A shared() read
// copies the whole value, too slow for every render(), so the writer stamps each version and
// a reader keeps its copy until the stamp changes. That copy is reused: never modify it.
import { shared, setShared } from "herdr";

const copies = new Map();

export function publish(key, value) {
  setShared(key, value);
  setShared(`${key}.rev`, `${Date.now()}-${Math.random()}`);
}

export function published(key) {
  const rev = shared(`${key}.rev`);
  if (!rev) return shared(key); // written before versions were stamped
  let copy = copies.get(key);
  if (copy?.rev !== rev) copies.set(key, copy = { rev, value: shared(key) });
  return copy.value;
}
