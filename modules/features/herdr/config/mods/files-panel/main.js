// A lazy file browser for the focused pane's folder with VS Code Material Icon Theme icons,
// VS Code explorer.fileNesting support (.vscode/settings.json + User settings.json),
// and opening files in new Herdr tabs via file-view.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, readTextFile, theme, settings, window, props, home } from "herdr";
import { isLightTheme, folderIcon, fileIcon } from "./lib/material-icons/icons.js";
import { openViewerTab } from "./lib/viewer-tabs.js";
import { hubWorktree, location, refreshDue, resolveGitRoot, watchRoot } from "./lib/workspace.js";

// The panels share data in one VM, but their host tasks belong to separate copies.
const scans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();

// VS Code's built-in default explorer.fileNesting.patterns (overridden by User & Workspace settings).
const DEFAULT_NESTING_PATTERNS = {
  "*.ts": "${capture}.js",
  "*.js": "${capture}.js.map, ${capture}.min.js, ${capture}.d.ts",
  "*.jsx": "${capture}.js",
  "*.tsx": "${capture}.ts",
  "tsconfig.json": "tsconfig.*.json",
  "package.json": "package-lock.json, yarn.lock, pnpm-lock.yaml, bun.lockb, bun.lock",
};

// Strips // and /* */ comments and trailing commas outside string literals.
function parseJsonc(text) {
  if (!text) return null;
  let out = "", inStr = false, esc = false, lineComment = false, blockComment = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i], next = text[i + 1];
    if (lineComment) {
      if (ch === "\n") { lineComment = false; out += ch; }
      continue;
    }
    if (blockComment) {
      if (ch === "*" && next === "/") { blockComment = false; i++; }
      continue;
    }
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; continue; }
    if (ch === "/" && next === "/") { lineComment = true; i++; continue; }
    if (ch === "/" && next === "*") { blockComment = true; i++; continue; }
    out += ch;
  }
  // Remove trailing commas before } or ] (outside strings).
  let cleaned = "";
  inStr = false; esc = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inStr) {
      cleaned += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; cleaned += ch; continue; }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    cleaned += ch;
  }
  try { return JSON.parse(cleaned); } catch { return null; }
}

function escapeRe(s) {
  return s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

function splitBaseExt(name) {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return { basename: name, extname: "" };
  return { basename: name.slice(0, dot), extname: name.slice(dot + 1) };
}

function compileNestingRules(patternsObj) {
  const rules = [];
  for (const [parentPatRaw, childListRaw] of Object.entries(patternsObj ?? {})) {
    if (typeof childListRaw !== "string" || !childListRaw.trim()) continue;
    const parentPat = parentPatRaw.trim();
    if (!parentPat) continue;
    const star = parentPat.indexOf("*");
    const exact = star < 0;
    const pre = exact ? parentPat.toLowerCase() : parentPat.slice(0, star).toLowerCase();
    const suf = exact ? "" : parentPat.slice(star + 1).toLowerCase();
    const childPats = childListRaw.split(",").map((s) => s.trim()).filter(Boolean);
    if (childPats.length) rules.push({ exact, pre, suf, childPats });
  }
  return rules;
}

function buildChildRegex(pattern, vars) {
  const expanded = pattern.replace(/\$[({](capture|basename|extname|dirname)[)}]/gi, (_m, k) => vars[k.toLowerCase()] ?? "");
  const parts = expanded.split("*").map(escapeRe);
  return new RegExp(`^${parts.join(".*")}$`, "i");
}

// Applies VS Code explorer.fileNesting rules to a single folder's entries.
function nestEntries(entries, dirName, nesting) {
  const dirs = [], files = [];
  for (const e of entries) (e.dir ? dirs : files).push(e);
  if (!nesting?.enabled || !nesting.rules?.length || files.length < 2) {
    return [...dirs, ...files];
  }

  const byName = new Map(files.map((f) => [f.name, f]));
  const potential = new Map(); // parentName -> Map<childName, { exact, score }>

  for (const file of files) {
    const lower = file.name.toLowerCase();
    const { basename, extname } = splitBaseExt(file.name);
    for (const rule of nesting.rules) {
      let capture = null;
      if (rule.exact) {
        if (lower === rule.pre) capture = "";
      } else if (lower.length >= rule.pre.length + rule.suf.length && lower.startsWith(rule.pre) && lower.endsWith(rule.suf)) {
        capture = file.name.slice(rule.pre.length, file.name.length - rule.suf.length);
      }
      if (capture === null) continue;

      const vars = { capture, basename, extname, dirname: dirName };
      const regexes = rule.childPats.map((cp) => buildChildRegex(cp, vars));
      let map = potential.get(file.name);
      for (const other of files) {
        if (other.name === file.name) continue;
        if (regexes.some((re) => re.test(other.name))) {
          if (!map) { map = new Map(); potential.set(file.name, map); }
          const prev = map.get(other.name);
          const score = (rule.exact ? 10000 : 0) + file.name.length;
          if (!prev || score > prev) map.set(other.name, score);
        }
      }
    }
  }

  if (potential.size === 0) return [...dirs, ...files];

  // Resolve parent-child conflicts (matching VS Code's FileNestingTrie):
  // - Break 2-cycles deterministically (higher score / shorter name stays parent).
  // - Keep nesting 1-level deep: a file with its own surviving children stays top-level.
  // - If multiple parents claim the same child, the most specific (exact / longest parent name) wins.
  const childrenByParent = new Map();
  const claimedBy = new Map(); // childName -> { parent, score }

  const candidateParents = [...potential.keys()].sort((a, b) => a.length - b.length || a.localeCompare(b));
  for (const parent of candidateParents) {
    const kids = potential.get(parent);
    for (const [child, score] of kids) {
      // If `child` also claims `parent` (mutual cycle), keep the better-scoring parent.
      const rev = potential.get(child)?.get(parent);
      if (rev !== undefined && (rev > score || (rev === score && child.localeCompare(parent) < 0))) continue;
      // If `child` has non-mutual children of its own and this isn't an exact parent (e.g. package.json), let `child` stay a parent.
      const childKids = potential.get(child);
      if (childKids && childKids.size > 0 && score < 10000) {
        let hasOwnChild = false;
        for (const grand of childKids.keys()) if (grand !== parent) { hasOwnChild = true; break; }
        if (hasOwnChild) continue;
      }
      const prev = claimedBy.get(child);
      if (!prev || score > prev.score || (score === prev.score && parent.localeCompare(prev.parent) < 0)) {
        claimedBy.set(child, { parent, score });
      }
    }
  }

  // Finalize: if a parent itself got claimed (by an exact parent like package.json), release its own claims
  // unless its children are also claimed by that same parent.
  const nestedSet = new Set();
  for (const [child, info] of claimedBy) {
    let parent = info.parent;
    while (claimedBy.has(parent)) {
      const next = claimedBy.get(parent).parent;
      if (next === child || next === parent) break;
      parent = next;
    }
    if (parent === child) continue;
    nestedSet.add(child);
    let arr = childrenByParent.get(parent);
    if (!arr) { arr = []; childrenByParent.set(parent, arr); }
    arr.push(byName.get(child));
  }

  const outFiles = [];
  for (const file of files) {
    if (nestedSet.has(file.name)) continue;
    const nested = childrenByParent.get(file.name);
    if (nested?.length) {
      nested.sort((a, b) => a.name.localeCompare(b.name));
      outFiles.push({ ...file, nested });
    } else {
      outFiles.push(file);
    }
  }
  return [...dirs, ...outFiles];
}

async function loadNestingConfig(root, repoRoot, on) {
  const userPath = !on ? `${home()}/.config/Code/User/settings.json` : null;
  const repoPath = repoRoot && repoRoot !== root ? under(repoRoot, ".vscode/settings.json") : null;
  const wsPath = root ? under(root, ".vscode/settings.json") : null;

  const [userTxt, repoTxt, wsTxt] = await Promise.all([
    userPath ? readTextFile(userPath).catch(() => null) : Promise.resolve(null),
    repoPath ? readTextFile(repoPath, { on }).catch(() => null) : Promise.resolve(null),
    wsPath ? readTextFile(wsPath, { on }).catch(() => null) : Promise.resolve(null),
  ]);

  const layers = [parseJsonc(userTxt), parseJsonc(repoTxt), parseJsonc(wsTxt)].filter(Boolean);
  let enabled = false;
  let expand = true;
  const patterns = { ...DEFAULT_NESTING_PATTERNS };

  for (const cfg of layers) {
    if (typeof cfg["explorer.fileNesting.enabled"] === "boolean") enabled = cfg["explorer.fileNesting.enabled"];
    if (typeof cfg["explorer.fileNesting.expand"] === "boolean") expand = cfg["explorer.fileNesting.expand"];
    if (cfg["explorer.fileNesting.patterns"] && typeof cfg["explorer.fileNesting.patterns"] === "object") {
      Object.assign(patterns, cfg["explorer.fileNesting.patterns"]);
    }
  }

  return {
    enabled,
    expand,
    rules: enabled ? compileNestingRules(patterns) : [],
    sig: JSON.stringify({ enabled, expand, patterns }),
  };
}

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async cx => {
        await cx.sleep(25);
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + Math.max(1500, delay);
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue;
    return scan;
  }
  return null;
}

const key = () => JSON.stringify(location());
const under = (root, path) => `${root.endsWith("/") ? root : root + "/"}${path}`;
const PER_FOLDER = 500, TOTAL = 5000;
const MARK_LABEL = { A: "Added", M: "Modified", D: "Deleted", U: "Conflict" };

async function directory(path, on) {
  const windowsDirectory = async () => {
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows" && !settings()?.wsl) return windowsDirectory();
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

export default class Files extends View {
  init(_props, cx) {
    this.panel = "files";
    this.saved = new Map();
    this.entries = new Map();
    this.folders = new Set();
    this.nestedToggled = new Map(); // path -> boolean (explicit user expand/collapse override)
    this.pending = new Set();
    this.marks = {};
    this.marksSig = "";
    this.nestedCache = new Map(); // prefix -> { raw, sig, entries }
    this.nesting = { enabled: false, expand: true, rules: [], sig: "" };
    this.refreshQueued = false;
    this.refreshQueuedForce = false;
    this.refresh(cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
  }

  scheduleRefresh(cx, force = false) {
    this.refreshQueuedForce ||= force;
    if (this.refreshQueued) return;
    this.refreshQueued = true;
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      const runForce = this.refreshQueuedForce;
      this.refreshQueued = false;
      this.refreshQueuedForce = false;
      if (runForce) this.refresh(cx);
      else this.refreshIfDue(cx);
    });
  }

  refreshIfDue(cx) {
    if (refreshDue(this)) this.refresh(cx);
  }

  current(context) {
    return this.context === context && key() === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? under(root, path) : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return false;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    const next = entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
    const prev = this.entries.get(path);
    if (prev && prev.length === next.length && prev.every((e, i) => e.name === next[i].name && e.dir === next[i].dir)) {
      return false;
    }
    this.entries.set(path, next);
    this.nestedCache.delete(path);
    return true;
  }

  refresh(cx, force = false) {
    const { cwd, on } = location(), next = key();
    const visiting = next !== this.context?.key;
    const prevWatch = visiting ? this.context?.watch : null;
    if (visiting) {
      if (this.context) {
        this.saved.set(this.context.key, { folders: this.folders, nestedToggled: this.nestedToggled });
      }
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on, dirtyAt: 0 };
      this.root = cwd;
      this.on = on;
      this.entries = new Map();
      this.nestedCache = new Map();
      this.folders = new Set(saved?.folders);
      this.nestedToggled = new Map(saved?.nestedToggled);
      this.pending = new Set();
      this.marks = {};
      this.marksSig = "";
      this.nesting = { enabled: false, expand: true, rules: [], sig: "" };
      this.error = null;
      this.limited = false;
      this.loading = false;
      this.refreshing = false;
    }
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      prevWatch?.pending?.cancel();
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading) {
      if (force) {
        context.catchUp = true;
        context.dirtyAt = now + 1;
      }
      return;
    }
    if (force || (context.catchUp && !context.dirtyAt)) context.dirtyAt = now + 1;
    const request = {
      after: visiting || force ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting: visiting || force,
      urgent: visiting || force || context.catchUp,
      allowInactive: visiting || force,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    this.limited = false;
    if (force) {
      this.refreshing = true;
      cx.notify();
    }
    cx.spawn(async cx => {
      let changed = visiting || force;
      try {
        await cx.sleep(0);
        prevWatch?.pending?.cancel();
        if (!this.current(context)) return;
        watchRoot(this, cwd, context, cx);
        const dirtyAtListing = context.dirtyAt;
        const topPromise = resolveGitRoot(cwd, on, { force });
        let listingChanged = false;
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          if (!path) {
            if (await this.loadFolder(path, context)) listingChanged = true;
          } else {
            try {
              if (await this.loadFolder(path, context)) listingChanged = true;
            } catch {
              this.folders.delete(path);
              this.entries.delete(path);
              this.nestedCache.delete(path);
              listingChanged = true;
            }
          }
        }
        const repoRoot = await topPromise;
        if (!this.current(context)) return;
        // A bare hub has no files of its own: its settings are in the worktree on its branch.
        if (!repoRoot && (force || !context.hubTree)) {
          context.hubTree = await hubWorktree(cwd, on);
          if (!this.current(context)) return;
        }
        const nextNesting = await loadNestingConfig(cwd, repoRoot ?? context.hubTree, on);
        if (!this.current(context)) return;
        if (nextNesting.sig !== this.nesting.sig) {
          this.nesting = nextNesting;
          this.nestedCache.clear();
          listingChanged = true;
        }
        if (listingChanged) {
          changed = true;
          cx.notify();
        }
        const marks = {};
        let covered = dirtyAtListing;
        let nextMarksSig = "";
        if (repoRoot) {
          const scan = await repoStatus(repoRoot, on, request, cx, () => this.context === context);
          if (!scan || !this.current(context)) return;
          const { status, started, pollAt, watchAt } = scan;
          context.lastStatus = started;
          context.pollAt = context.watch ? Math.max(pollAt, started + 30000) : pollAt;
          context.watchAt = watchAt;
          covered = Math.min(dirtyAtListing, started);
          if (request.urgent && request.after > started) context.catchUp = true;
          nextMarksSig = status?.code === 0 ? `${repoRoot}\0${status.stdout}` : "";
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[under(repoRoot, entry.slice(3))] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        } else {
          context.watchAt = Date.now() + 1500;
          if (context.watch) context.pollAt = Date.now() + 30000;
        }
        if (!this.current(context)) return;
        if (context.dirtyAt <= covered) context.dirtyAt = 0;
        if (nextMarksSig !== this.marksSig || this.error) {
          this.marksSig = nextMarksSig;
          this.marks = marks;
          this.error = null;
          changed = true;
        }
      } catch (e) {
        if (this.current(context)) {
          this.error = String(e);
          changed = true;
        }
      } finally {
        const wasRefreshing = this.refreshing;
        if (this.context === context) {
          this.loading = false;
          this.refreshing = false;
        }
        if (changed || wasRefreshing || !this.entries.has("")) cx.notify();
      }
    });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
        this.nestedCache.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  entriesFor(prefix) {
    const raw = this.entries.get(prefix) ?? [];
    const sig = this.nesting?.sig ?? "";
    const cached = this.nestedCache.get(prefix);
    if (cached && cached.raw === raw && cached.sig === sig) return cached.entries;
    const dirName = prefix ? prefix.split("/").pop() : (this.root?.split(/[\\/]/).pop() ?? "");
    const entries = nestEntries(raw, dirName, this.nesting);
    this.nestedCache.set(prefix, { raw, sig, entries });
    return entries;
  }

  openNestedPaths() {
    if (!this.nesting?.enabled || !this.nesting.rules?.length) return [];
    const open = [];
    for (const prefix of ["", ...this.folders]) {
      for (const entry of this.entriesFor(prefix)) {
        if (!entry.dir && entry.nested?.length) {
          const path = prefix ? `${prefix}/${entry.name}` : entry.name;
          if (this.isNestedOpen(path)) open.push(path);
        }
      }
    }
    return open;
  }

  collapseAll(cx) {
    const openNested = this.openNestedPaths();
    if (!this.folders.size && !openNested.length) return;
    for (const path of openNested) {
      this.nestedToggled.set(path, false);
    }
    for (const [k, v] of [...this.nestedToggled.entries()]) {
      if (v) this.nestedToggled.set(k, false);
    }
    for (const folder of [...this.folders]) {
      this.folders.delete(folder);
      this.entries.delete(folder);
      this.nestedCache.delete(folder);
    }
    cx.notify();
  }

  isNestedOpen(path) {
    if (this.nestedToggled.has(path)) return this.nestedToggled.get(path);
    return Boolean(this.nesting?.expand);
  }

  toggleNested(path, cx) {
    this.nestedToggled.set(path, !this.isNestedOpen(path));
    cx.notify();
  }

  openFileTab(path) {
    if (!this.root || !path) return;
    const name = path.split("/").pop();
    void openViewerTab(name, { kind: "file", root: this.root, path, on: this.on });
  }

  renderRow(entry, prefix, depth, out, t, light, state) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    const hasNested = !entry.dir && Array.isArray(entry.nested) && entry.nested.length > 0;
    const open = entry.dir ? this.folders.has(path) : (hasNested ? this.isNestedOpen(path) : false);
    if (hasNested && open && state) state.hasOpen = true;
    const mark = this.marks[under(this.root, path)];
    const iconPath = entry.dir ? folderIcon(entry.name, open, light) : fileIcon(entry.name, light, path);
    const parts = [path];
    if (mark) parts.push(MARK_LABEL[mark] ?? mark);
    if (hasNested) parts.push(`${entry.nested.length} nested`);
    const tip = parts.join(" · ");

    const chevron = entry.dir
      ? div().w(14).h(22).flex().items_center().justify_center().flex_none()
          .child(svg(`mods/files/chevron-${open ? "down" : "right"}.svg`).size(12).text_color(t.dim))
      : hasNested
        ? div()
            .id(`nest-${path}`)
            .w(14)
            .h(22)
            .flex()
            .items_center()
            .justify_center()
            .flex_none()
            .rounded(4)
            .hover((s) => s.bg(t.raised))
            .tooltip(open ? "Collapse nested files" : `Expand ${entry.nested.length} nested file(s)`)
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { cx.stop_propagation(); this.toggleNested(path, cx); })
            .child(svg(`mods/files/chevron-${open ? "down" : "right"}.svg`).size(12).text_color(t.dim))
        : div().w(14).flex_none();

    out.push(h_flex().id(`file-${path}`).h(28).flex_none().pl(8 + depth * 18).pr(8).gap(7).items_center().rounded(7).cursor_pointer().hover(s => s.bg(t.hover))
      .tooltip(tip)
      .on_click((_e, cx) => entry.dir ? this.toggle(path, cx) : this.openFileTab(path))
      .child(chevron)
      .child(image(iconPath).size(16).flex_none())
      .child(div().flex_1().min_w(0).truncate().child(entry.name))
      .when(Boolean(mark), el => el.child(div().text_size(11).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child(mark))));

    if (entry.dir && open) {
      this.rows(path, depth + 1, out, t, light, state);
    } else if (hasNested && open) {
      for (const child of entry.nested) {
        if (out.length >= TOTAL) break;
        this.renderRow(child, prefix, depth + 1, out, t, light, state);
      }
    }
  }

  rows(prefix, depth, out, t, light, state) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entriesFor(prefix)) {
      if (out.length >= TOTAL) break;
      this.renderRow(entry, prefix, depth, out, t, light, state);
    }
    return out;
  }

  render(cx) {
    if (key() !== this.context?.key) this.scheduleRefresh(cx, true);
    else if (refreshDue(this)) this.scheduleRefresh(cx, false);
    const t = theme();
    const light = isLightTheme(t);
    const bare = props()?.bare === true;
    const state = { hasOpen: this.folders.size > 0 };
    const treeRows = this.rows("", 0, [], t, light, state);
    const { hasOpen } = state;
    return v_flex().id("files").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, el => el.bg(t.chrome))
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(14).gap(8).items_center()
        .when(bare, el => el.text_size(12.5))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .child((bare ? div().font_medium() : div().font_semibold()).child("Files"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(bare ? 12.5 : 12).text_color(t.dim).tooltip(this.root ?? "").child(this.root?.split(/[\\/]/).pop() ?? ""))
        .child(h_flex().flex_none().gap(2).items_center()
          .child(div().id("files-refresh").size(24).flex().items_center().justify_center().rounded(5).flex_none()
            .tooltip("Refresh explorer")
            .when(!this.refreshing, el => el.cursor_pointer().text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => this.refresh(cx, true)))
            .when(Boolean(this.refreshing), el => el.text_color(t.dim).opacity(0.45))
            .child(svg("mods/files-panel/refresh.svg").size(14)))
          .child(div().id("files-collapse-all").size(24).flex().items_center().justify_center().rounded(5).flex_none()
            .tooltip("Collapse all")
            .when(hasOpen, el => el.cursor_pointer().text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => this.collapseAll(cx)))
            .when(!hasOpen, el => el.text_color(t.dim).opacity(0.45))
            .child(svg("assets/icons/collapse-all.svg").size(14)))))
      .child(v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().p(6).children(treeRows)
        .when(Boolean(this.error) || !this.entries.get("")?.length, el => el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.entries.has("") ? "No files" : this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
        .when(this.limited, el => el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total"))));
  }
}
