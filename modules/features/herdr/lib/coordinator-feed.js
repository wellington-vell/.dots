// Shared reader/writer for coordinator status notifications stored in
// ~/.config/herdr-app/data/coordinator-updates.json (written by `herdr-pulse`).
import * as fs from "fs/promises";
import { appHome, checking, readTextFile, writeTextFile } from "herdr";

const STORE_FILE = "data/coordinator-updates.json";

export function coordinatorDataDir() {
  const base = appHome();
  return base ? `${base}/data` : null;
}

export function coordinatorFeedPath() {
  const base = appHome();
  return base ? `${base}/${STORE_FILE}` : null;
}

export function emptyCoordinatorFeed() {
  return { version: 1, updatedAt: 0, coordinators: {}, feed: [] };
}

export function normalizeCoordinatorFeed(raw) {
  if (!raw || typeof raw !== "object") return emptyCoordinatorFeed();
  const coordinators = raw.coordinators && typeof raw.coordinators === "object" && !Array.isArray(raw.coordinators)
    ? raw.coordinators
    : {};
  const feed = Array.isArray(raw.feed) ? raw.feed : [];
  return {
    version: Number(raw.version) || 1,
    updatedAt: Number(raw.updatedAt) || 0,
    coordinators,
    feed,
  };
}

export async function readCoordinatorFeedRaw() {
  const path = coordinatorFeedPath();
  if (!path) return { raw: "", data: emptyCoordinatorFeed() };
  try {
    const raw = await fs.readFile(path, "utf8");
    return { raw, data: normalizeCoordinatorFeed(JSON.parse(raw)) };
  } catch {
    try {
      const txt = await readTextFile(path);
      if (txt) return { raw: txt, data: normalizeCoordinatorFeed(JSON.parse(txt)) };
    } catch {}
    return { raw: "", data: emptyCoordinatorFeed() };
  }
}

export async function readCoordinatorFeed() {
  const { data } = await readCoordinatorFeedRaw();
  return data;
}

async function writeCoordinatorFeed(data) {
  if (checking()) return data;
  const path = coordinatorFeedPath();
  if (!path) return data;
  const dir = path.slice(0, path.lastIndexOf("/"));
  const tmp = `${dir}/.coordinator-updates.json.tmp`;
  const body = JSON.stringify(data, null, 2) + "\n";
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(tmp, body, "utf8");
    await fs.rename(tmp, path);
  } catch {
    try {
      await fs.writeFile(path, body, "utf8");
    } catch {
      try {
        await writeTextFile(path, body);
      } catch {}
    }
  }
  return data;
}

export async function mutateCoordinatorFeed(fn, current = null) {
  const data = current ? normalizeCoordinatorFeed(JSON.parse(JSON.stringify(current))) : await readCoordinatorFeed();
  fn(data);
  data.updatedAt = Date.now();
  await writeCoordinatorFeed(data);
  return data;
}

export function isCoordinatorUnread(c) {
  if (!c || typeof c !== "object") return false;
  if (c.ask && !c.answered) return true;
  if (c.status === "blocked" && Number(c.updatedAt || 0) > Number(c.ackedAt || 0)) return true;
  return Number(c.updatedAt || 0) > Number(c.ackedAt || 0);
}

export function isCoordinatorUrgent(c) {
  if (!c || typeof c !== "object") return false;
  if (c.ask && !c.answered) return true;
  return (c.status === "blocked" || c.status === "error") && Number(c.updatedAt || 0) > Number(c.ackedAt || 0);
}

export function summarizeCoordinatorBadge(feed) {
  const list = Object.values(normalizeCoordinatorFeed(feed).coordinators);
  let unread = 0;
  let urgent = 0;
  for (const c of list) {
    if (isCoordinatorUnread(c)) unread++;
    if (isCoordinatorUrgent(c)) urgent++;
  }
  return { total: list.length, unread, urgent };
}
