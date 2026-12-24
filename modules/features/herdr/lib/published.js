// Large values one mod writes and many draw from (hub.github, hub.linear). A shared() read
// copies the whole value, too slow for every render(), so the writer stamps each version and
// shares the object in-VM so readers never copy through shared() after the first read.
// That copy is reused across mods: never modify it.
import { shared, setShared } from "herdr";

const vm = globalThis[Symbol.for("herdr.published.v1")] ??= new Map();

export function publish(key, value) {
  let raw = null;
  try { raw = JSON.stringify(value); } catch {}
  const prev = vm.get(key);
  if (raw !== null && prev?.raw === raw && shared(`${key}.rev`) === prev.rev) return false;
  const rev = `${Date.now()}-${Math.random()}`;
  vm.set(key, { rev, value, raw });
  setShared(key, value);
  setShared(`${key}.rev`, rev);
  return true;
}

export function published(key) {
  const rev = shared(`${key}.rev`);
  if (!rev) return shared(key); // written before versions were stamped
  let copy = vm.get(key);
  if (copy?.rev !== rev) vm.set(key, copy = { rev, value: shared(key), raw: null });
  return copy.value;
}
