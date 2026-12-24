// Canonical file-view tab registry and opener (shared across files-panel,
// changes-panel, quick-open, search-panel, and file-view).
//
// Design (inspired by barnuri/herdr-vscode):
// - Never match existing tabs by display basename (`t.name === name`), which breaks whenever
//   two files in different folders share a basename (e.g. `space-list/mod.json` vs `status-bar/mod.json`).
// - Track every viewer tab by its canonical resource key in persisted `shared("hub.viewer.tabs")`.
// - Hydrate unregistered/restored viewer tabs directly from Herdr's core layout doc (`doc.get`).
// - Disambiguate duplicate basenames in the same space (e.g. `space-list/mod.json` / `status-bar/mod.json`).

import { spaces, panes, exec, run, shared, setShared, checking } from "herdr";

const REGISTRY_KEY = "hub.viewer.tabs";
const PENDING_MS = 3000;
const pendingOpens = globalThis[Symbol.for("herdr.viewerPendingOpens.v1")] ??= new Map();

export function normPath(p) {
  const str = String(p || "");
  if (!str) return "";
  const abs = str.startsWith("/");
  const parts = [];
  for (const part of str.split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return (abs ? "/" : "") + parts.join("/");
}

export function viewerResourceKey(spaceId, p) {
  if (!p) return null;
  const sid = spaceId ?? "";
  const on = p.on ?? "";
  if (p.kind === "commit") {
    const scope = p.root ? normPath(p.root) : String(p.repoName || "").toLowerCase();
    if (!scope || !p.fullHash) return null;
    return `${sid}:commit:${on}:${scope}:${p.fullHash}`;
  }
  if (!p.root) return null;
  const root = normPath(p.root);
  const rel = normPath(p.path || "");
  if (p.kind === "diff") return `${sid}:diff:${on}:${root}:${rel}:${p.staged ? 1 : 0}`;
  return `${sid}:file:${on}:${root}:${rel}`;
}

function readRegistry() {
  const raw = shared(REGISTRY_KEY);
  return raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
}

function saveRegistry(reg) {
  setShared(REGISTRY_KEY, reg);
}

function liveViewerTabIds() {
  const liveTabs = new Set();
  for (const s of spaces()) {
    for (const t of s.tabs ?? []) liveTabs.add(t.id);
  }
  const viewerTabs = new Set();
  for (const p of panes()) {
    if (p.mod === "file-view" && liveTabs.has(p.tab)) viewerTabs.add(p.tab);
  }
  return viewerTabs;
}

function pruneRegistry() {
  const reg = readRegistry();
  const live = liveViewerTabIds();
  let changed = false;
  for (const tabId of Object.keys(reg)) {
    if (!live.has(tabId)) {
      delete reg[tabId];
      changed = true;
    }
  }
  if (changed) saveRegistry(reg);
  return reg;
}

function findTabIdByKey(reg, spaceId, key) {
  const space = spaces().find((s) => s.id === spaceId);
  const tabIds = new Set((space?.tabs ?? []).map((t) => t.id));
  for (const [tabId, entry] of Object.entries(reg)) {
    if (entry?.key === key && tabIds.has(tabId)) return tabId;
  }
  return null;
}

function hasUnregisteredViewerTabs(reg, space) {
  const tabIds = new Set((space?.tabs ?? []).map((t) => t.id));
  for (const p of panes()) {
    if (p.mod === "file-view" && tabIds.has(p.tab) && !reg[p.tab]) return true;
  }
  return false;
}

function extractViewerProps(node) {
  if (!node || typeof node !== "object") return null;
  if (node.content?.mod === "file-view" && node.content?.props) {
    return node.content.props;
  }
  for (const child of node.children ?? []) {
    const found = extractViewerProps(child);
    if (found) return found;
  }
  return null;
}

function makeEntry(spaceId, key, baseName, p) {
  return {
    key,
    space: spaceId,
    kind: p.kind || "file",
    root: normPath(p.root || ""),
    path: normPath(p.path || ""),
    staged: Boolean(p.staged),
    fullHash: p.fullHash || "",
    repoName: p.repoName || "",
    on: p.on ?? null,
    baseName: baseName || (p.path ? String(p.path).split("/").pop() : "file"),
  };
}

function diffSuffix(entry) {
  if (entry.kind !== "diff") return "";
  return entry.staged ? " (Staged)" : " (Diff)";
}

function baseDisplayName(entry) {
  if (entry.kind === "commit") return entry.baseName;
  const leaf = entry.path ? entry.path.split("/").pop() : entry.baseName;
  return `${leaf}${diffSuffix(entry)}`;
}

// Computes shortest unique tab labels for files/diffs sharing the same basename in a space.
function computeTabNames(reg, spaceId, requestedName, newProps) {
  const kind = newProps.kind || "file";
  if (kind === "commit" || !newProps.path) {
    return { nextName: requestedName, renames: [] };
  }
  const newEntry = makeEntry(spaceId, "__new__", requestedName, newProps);
  const groupLabel = baseDisplayName(newEntry);
  const space = spaces().find((s) => s.id === spaceId);
  const currentNames = new Map((space?.tabs ?? []).map((t) => [t.id, t.name]));

  const peers = [];
  for (const [tabId, entry] of Object.entries(reg)) {
    if (!entry || entry.space !== spaceId || !currentNames.has(tabId)) continue;
    if (entry.kind === "commit" || !entry.path) continue;
    if (baseDisplayName(entry) === groupLabel) {
      peers.push({ tabId, entry });
    }
  }

  if (peers.length === 0) {
    return { nextName: requestedName, renames: [] };
  }

  const all = [...peers, { tabId: null, entry: newEntry }];
  const segsOf = (e) => {
    const full = normPath(`${e.root}/${e.path}`);
    return full.split("/").filter(Boolean);
  };
  const segLists = all.map((item) => segsOf(item.entry));
  const suffix = diffSuffix(newEntry);

  const labelFor = (idx) => {
    const mine = segLists[idx];
    for (let depth = 2; depth <= mine.length; depth++) {
      const cand = mine.slice(-depth).join("/");
      const collides = segLists.some((other, oi) => oi !== idx && other.slice(-depth).join("/") === cand);
      if (!collides) return `${cand}${suffix}`;
    }
    return `${mine.join("/")}${suffix}`;
  };

  const renames = [];
  for (let i = 0; i < peers.length; i++) {
    const desired = labelFor(i);
    if (currentNames.get(peers[i].tabId) !== desired) {
      renames.push([peers[i].tabId, desired]);
    }
  }
  const nextName = labelFor(all.length - 1);
  return { nextName, renames };
}

// Queries Herdr's core layout document to recover exact props for any live file-view tabs
// not yet recorded in `shared("hub.viewer.tabs")` (e.g. after app restart or hot reload).
export async function hydrateViewerTabs(space = null) {
  let reg = pruneRegistry();
  if (checking()) return reg;
  const targetSpaces = space ? [space] : spaces();
  const machines = [...new Set(targetSpaces.map((s) => s?.machine ?? null))];

  let changed = false;
  await Promise.all(machines.map(async (on) => {
    const req = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "doc.get", params: { name: "herdr-app", on } });
    const res = await exec("sh", ["-c", 'printf "%s\\n" "$1" | hc connect', "viewer-tabs", req], { timeout: 2500 }).catch(() => null);
    if (!res || res.code !== 0 || !res.stdout) return;
    let doc;
    try {
      const firstLine = res.stdout.split("\n").find((l) => l.trim());
      doc = JSON.parse(firstLine || "{}")?.result?.value;
    } catch { return; }
    const liveTabs = liveViewerTabIds();
    for (const s of doc?.spaces ?? []) {
      const sid = on ? `${on}/${s.id}` : s.id;
      for (const t of s.tabs ?? []) {
        const tid = on ? `${on}/${t.id}` : t.id;
        if (!liveTabs.has(tid)) continue;
        const p = extractViewerProps(t.root);
        if (!p) continue;
        const key = viewerResourceKey(sid, p);
        if (!key) continue;
        if (reg[tid]?.key !== key) {
          const base = p.path ? String(p.path).split("/").pop() : (t.name || "file");
          reg[tid] = makeEntry(sid, key, base, p);
          changed = true;
        }
      }
    }
  }));

  if (changed) saveRegistry(reg);
  return reg;
}

export async function openViewerTab(name, viewerProps, options = {}) {
  const space = spaces().find((s) => (options.space ? s.id === options.space : s.active));
  if (!space) return null;
  const fullProps = { ...viewerProps, space: space.id };
  const tabKey = viewerResourceKey(space.id, fullProps);
  if (!tabKey) return null;

  if (options.jump) {
    setShared("hub.viewer.jump", { key: tabKey, ...options.jump, ts: Date.now() });
  }

  let reg = pruneRegistry();
  let existingId = findTabIdByKey(reg, space.id, tabKey);
  if (existingId) {
    run("tab.select", { id: existingId });
    return existingId;
  }

  if (hasUnregisteredViewerTabs(reg, space)) {
    reg = await hydrateViewerTabs(space);
    existingId = findTabIdByKey(reg, space.id, tabKey);
    if (existingId) {
      run("tab.select", { id: existingId });
      return existingId;
    }
  }

  const now = Date.now();
  const inflight = pendingOpens.get(tabKey);
  if (inflight && now - inflight < PENDING_MS) return null;
  pendingOpens.set(tabKey, now);

  try {
    const { nextName, renames } = computeTabNames(reg, space.id, name, fullProps);
    for (const [id, newName] of renames) {
      run("tab.rename", { id, name: newName });
    }

    const spec = { name: nextName, space: space.id, mod: "file-view", props: fullProps };
    const res = await exec("herdr-app", ["do", "tab.new", JSON.stringify(spec)], { timeout: 5000 }).catch(() => null);
    let createdTabId = null;
    if (res?.code === 0 && res.stdout) {
      try {
        const created = JSON.parse(res.stdout);
        createdTabId = created.tab ?? panes().find((p) => p.pane === created.pane)?.tab ?? null;
      } catch {}
    } else {
      run("tab.new", spec);
    }

    if (createdTabId) {
      reg = pruneRegistry();
      reg[createdTabId] = makeEntry(space.id, tabKey, name, fullProps);
      saveRegistry(reg);
      return createdTabId;
    }

    reg = await hydrateViewerTabs(space);
    return findTabIdByKey(reg, space.id, tabKey);
  } finally {
    if (pendingOpens.get(tabKey) === now) pendingOpens.delete(tabKey);
  }
}
