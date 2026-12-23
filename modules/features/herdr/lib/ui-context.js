// Publishes active UI context from Herdr mods to ~/.config/herdr-app/data/ui-context.json
// so coding agents (via `herdr-ctx`) can query what the user selected or is viewing without
// scraping screen text or calling setShared() (which redraws every mod).
import * as fs from "fs/promises";
import { appHome, checking } from "herdr";

const KEY = Symbol.for("herdr.uiContext.v1");

function store() {
  return (globalThis[KEY] ??= {
    version: 1,
    updatedAt: 0,
    lastActive: null,
    sections: {},
    fingerprints: {},
    writing: false,
    dirty: false,
  });
}

function snapshotOf(s) {
  return {
    version: s.version,
    updatedAt: s.updatedAt,
    lastActive: s.lastActive,
    sections: JSON.parse(JSON.stringify(s.sections)),
  };
}

function flushDisk(s) {
  if (checking()) return;
  const base = appHome();
  if (!base) return;
  s.dirty = true;
  if (s.writing) return;
  s.writing = true;

  void (async () => {
    try {
      while (s.dirty) {
        s.dirty = false;
        const dir = `${base}/data`;
        const target = `${dir}/ui-context.json`;
        const tmp = `${dir}/.ui-context.json.tmp`;
        const body = JSON.stringify(snapshotOf(s), null, 2) + "\n";
        try {
          await fs.mkdir(dir, { recursive: true });
          await fs.writeFile(tmp, body, "utf8");
          await fs.rename(tmp, target);
        } catch {
          try {
            await fs.writeFile(target, body, "utf8");
          } catch {}
        }
      }
    } finally {
      s.writing = false;
    }
  })();
}

export function publishUiContext(section, payload) {
  if (!section || !payload || typeof payload !== "object") return;
  const s = store();
  const fp = JSON.stringify(payload);
  if (s.fingerprints[section] === fp && s.lastActive === section) return;
  const now = Date.now();
  s.fingerprints[section] = fp;
  s.sections[section] = { ...JSON.parse(fp), updatedAt: now };
  s.lastActive = section;
  s.updatedAt = now;
  flushDisk(s);
}

export function clearUiContext(section) {
  if (!section) return;
  const s = store();
  if (!(section in s.sections)) return;
  delete s.sections[section];
  delete s.fingerprints[section];
  if (s.lastActive === section) {
    let best = null;
    let bestAt = -1;
    for (const [k, v] of Object.entries(s.sections)) {
      const at = Number(v?.updatedAt ?? 0);
      if (at >= bestAt) {
        bestAt = at;
        best = k;
      }
    }
    s.lastActive = best;
  }
  s.updatedAt = Date.now();
  flushDisk(s);
}

export function getUiContext() {
  return snapshotOf(store());
}

export function resetUiContext() {
  const s = store();
  s.updatedAt = 0;
  s.lastActive = null;
  s.sections = {};
  s.fingerprints = {};
  s.dirty = false;
}
