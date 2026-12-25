// Part of the viewer (main.js): the "Files changed" tab, its tree and diffs.

import { svg, div, image } from "gpui-kit";
import { Scrollbar, v_flex, h_flex, Input, v_virtual_list } from "gpui-base";
import { exec } from "herdr";
import { execGh, ghError } from "./lib/gh-client.js";
import { folderIcon, fileIcon } from "./lib/material-icons/icons.js";
import { formatRenameFrom, ancestorDirPaths, buildFileTree, flattenFileTree } from "./file-tree.js";
import { fmtNum } from "./format.js";

function unquoteGitPath(p) {
  if (!p || p.length < 2 || !p.startsWith('"') || !p.endsWith('"')) return p;
  return p.slice(1, -1).replace(/\\(["\\tnr])/g, (_, ch) => (
    ch === "t" ? "\t" : ch === "n" ? "\n" : ch === "r" ? "\r" : ch
  ));
}

function parseDiffByFile(rawDiff) {
  const map = new Map();
  if (!rawDiff) return map;
  let cur = null, lines = [];
  const flush = () => { if (cur) map.set(cur, lines); };
  for (const line of rawDiff.split("\n")) {
    const m = line.match(/^diff --git ("a\/(?:[^"\\]|\\.)+"|a\/.+?) ("b\/(?:[^"\\]|\\.)+"|b\/.+)$/);
    if (m) {
      flush();
      const bPath = unquoteGitPath(m[2]);
      cur = bPath.startsWith("b/") ? bPath.slice(2) : bPath;
      lines = [];
      continue;
    }
    if (cur) lines.push(line);
  }
  flush();
  return map;
}

const FILES_HEADER_H = 38;
const FILES_HEADER_GAP = 10;
const FILES_TREE_DIR_H = 32;
const FILES_TREE_FILE_H = 34;
const FILES_TREE_GAP = 3;
const FILES_TREE_TOP_GAP = 8;
const FILES_TREE_INDENT_PX = 18;
const FILES_TREE_MAX_DEPTH = 8;
const FILES_DIFF_LINE_H = 20;

function filesEntryTopGap(mode, entries, idx) {
  if (idx === 0) return 0;
  if (mode !== "tree") return FILES_HEADER_GAP;
  const cur = entries[idx];
  const prev = entries[idx - 1];
  if (cur.depth === 0 && (cur.kind === "dir" || prev.depth > 0)) return FILES_TREE_TOP_GAP;
  return FILES_TREE_GAP;
}

function filesEntryHeight(mode, entries, idx) {
  const topGap = filesEntryTopGap(mode, entries, idx);
  if (mode !== "tree") return FILES_HEADER_H + topGap;
  return (entries[idx].kind === "dir" ? FILES_TREE_DIR_H : FILES_TREE_FILE_H) + topGap;
}

function filesIndentPx(mode, depth) {
  if (mode !== "tree") return 0;
  return Math.min(Math.max(0, Number(depth) || 0), FILES_TREE_MAX_DEPTH) * FILES_TREE_INDENT_PX;
}

function renderTreeGuides(depth, gh) {
  const n = Math.min(Math.max(0, Number(depth) || 0), FILES_TREE_MAX_DEPTH);
  if (n === 0) return [];
  const cols = [];
  for (let d = 0; d < n; d++) {
    cols.push(
      div().w(FILES_TREE_INDENT_PX).h_full().flex_none().pl(7)
        .child(div().w(1).h_full().bg(gh.borderSubtle))
    );
  }
  return cols;
}

function estimateWrappedLines(text, availPx, charPx) {
  const maxChars = Math.max(8, Math.floor(availPx / charPx));
  const str = String(text || "");
  if (!str || str.length <= maxChars) return 1;
  let lines = 1, col = 0;
  for (const word of str.split(/\s+/)) {
    if (!word) continue;
    const w = word.length;
    if (col === 0) {
      if (w > maxChars) {
        lines += Math.floor((w - 1) / maxChars);
        col = ((w - 1) % maxChars) + 1;
      } else {
        col = w;
      }
    } else if (col + 1 + w <= maxChars) {
      col += 1 + w;
    } else {
      lines++;
      if (w > maxChars) {
        lines += Math.floor((w - 1) / maxChars);
        col = ((w - 1) % maxChars) + 1;
      } else {
        col = w;
      }
    }
  }
  return Math.max(1, lines);
}

function wrapDiffLine(raw, maxCols) {
  const s = raw || " ";
  const capped = s.length > 2000 ? `${s.slice(0, 2000)}…` : s;
  if (capped.length <= maxCols) return [capped];
  const out = [];
  for (let i = 0; i < capped.length; i += maxCols) {
    out.push(capped.slice(i, i + maxCols));
  }
  return out;
}

function normalizeRestPrFile(item) {
  const status = String(item?.status || "modified").toLowerCase();
  const changeType = status === "added" ? "ADDED"
    : status === "removed" ? "DELETED"
    : status === "renamed" ? "RENAMED"
    : status === "copied" ? "COPIED"
    : "MODIFIED";
  const additions = Number(item?.additions) || 0;
  const deletions = Number(item?.deletions) || 0;
  return {
    path: String(item?.filename || ""),
    previousPath: item?.previous_filename ? String(item.previous_filename) : null,
    additions,
    deletions,
    changes: Number(item?.changes) || (additions + deletions),
    changeType,
    status,
    hasPatch: typeof item?.patch === "string" && item.patch.length > 0,
  };
}

export const FilesTab = (Base) => class extends Base {
  invalidateFilesRows() {
    this._filesRowsVersion = (this._filesRowsVersion ?? 0) + 1;
    this._filesLayoutCache = null;
  }

  loadDiff(cx, opts = {}) {
    if (!this.p?.repoName || !this.p?.number) return;
    if (opts.force) {
      this.diffLoaded = false;
      this.diffError = null;
    }
    if (this.diffLoaded || this.diffLoading) return;
    const [owner, repo] = String(this.p.repoName).split("/");
    if (!owner || !repo) return;
    this.diffLoading = true;
    this.diffError = null;
    this.invalidateFilesRows();
    cx.notify();
    const seq = this.seq;
    cx.spawn(async (cx) => {
      try {
        if (!this.diffMap) this.diffMap = new Map();
        const allFiles = [];
        const seenPaths = new Set();
        let pageError = null;
        for (let page = 1; page <= 30; page++) {
          const r = await execGh([
            "api",
            `repos/${owner}/${repo}/pulls/${this.p.number}/files?per_page=100&page=${page}`,
          ], { cwd: this.p.repo, timeout: 30_000 });
          if (this.seq !== seq) return;
          if (!r || r.code !== 0) {
            pageError = ghError(r, "Couldn't load pull request diff");
            break;
          }
          let items = null;
          try { items = JSON.parse(r.stdout || "null"); } catch {}
          if (!Array.isArray(items)) {
            pageError = "Unexpected response from GitHub files API";
            break;
          }
          const needLocal = [];
          for (const item of items) {
            const nf = normalizeRestPrFile(item);
            if (!nf.path || seenPaths.has(nf.path)) continue;
            seenPaths.add(nf.path);
            allFiles.push(nf);
            if (nf.hasPatch) {
              this.diffMap.set(nf.path, String(item.patch).split("\n"));
            } else if (this.openFiles.has(nf.path) && (nf.additions > 0 || nf.deletions > 0)) {
              needLocal.push(nf);
            }
          }
          if (allFiles.length) {
            this.restPrFiles = allFiles.slice();
            if (this.pr) this.pr = { ...this.pr, files: this.restPrFiles };
          }
          this.invalidateFilesRows();
          cx.notify();
          for (const nf of needLocal) this.loadFileDiffLocal(nf, cx);
          if (items.length < 100) break;
        }
        if (this.seq !== seq) return;
        if (pageError) {
          this.diffError = pageError;
          if (!allFiles.length) {
            const fb = await execGh(["pr", "diff", String(this.p.number), "--repo", this.p.repoName], { cwd: this.p.repo, timeout: 30_000 });
            if (this.seq !== seq) return;
            if (fb?.code === 0) {
              this.diffMap = parseDiffByFile(fb.stdout || "");
              this.diffError = null;
              this.diffLoaded = true;
            }
          }
        } else {
          this.diffLoaded = true;
        }
      } finally {
        if (this.seq === seq) {
          this.diffLoading = false;
          this.invalidateFilesRows();
          cx.notify();
        }
      }
    });
  }

  loadFileDiffLocal(file, cx) {
    const repoDir = this.p?.repo;
    const path = file?.path;
    if (!repoDir || !path || this.diffMap?.has(path) || this.fileDiffLoading.has(path) || this.fileDiffFailed.has(path)) return;
    const left = this.prMeta?.baseRefTipOid || (this.pr?.baseRefName ? `origin/${this.pr.baseRefName}` : "");
    const right = this.prMeta?.headRefOid || (this.pr?.headRefName ? `origin/${this.pr.headRefName}` : "");
    if (!left || !right) return;
    this.fileDiffLoading.add(path);
    this.invalidateFilesRows();
    cx.notify();
    const seq = this.seq;
    const paths = file.previousPath && file.previousPath !== path ? [file.previousPath, path] : [path];
    cx.spawn(async (cx) => {
      try {
        const r = await exec("git", [
          "-C", repoDir,
          "-c", "core.quotePath=false",
          "diff", "--no-color",
          `${left}...${right}`,
          "--",
          ...paths,
        ], { timeout: 10_000 });
        if (this.seq !== seq) return;
        const parsed = r?.code === 0 ? parseDiffByFile(String(r.stdout || "").replace(/\n$/, "")) : null;
        const lines = parsed?.get(path) ?? null;
        const firstHunk = lines ? lines.findIndex((l) => l.startsWith("@@")) : -1;
        if (lines && firstHunk >= 0) {
          if (!this.diffMap) this.diffMap = new Map();
          this.diffMap.set(path, lines.slice(firstHunk));
        } else {
          this.fileDiffFailed.add(path);
        }
      } finally {
        if (this.seq === seq) {
          this.fileDiffLoading.delete(path);
          this.invalidateFilesRows();
          cx.notify();
        }
      }
    });
  }

  fileEmptyReason(f) {
    if (f.changeType === "RENAMED" && !f.additions && !f.deletions) {
      return f.previousPath ? `File renamed without changes (from ${f.previousPath})` : "File renamed without changes";
    }
    if (this.diffError && f.hasPatch === undefined && !this.diffMap?.has(f.path)) {
      return `Couldn't load diff: ${this.diffError}`;
    }
    if (!f.additions && !f.deletions) {
      if (f.changeType === "ADDED") return "Empty file added";
      if (f.changeType === "DELETED") return "Empty file deleted";
      return "No text diff available (binary or mode-only change)";
    }
    return "Diff too large to load via GitHub API (open in browser for full diff)";
  }

  setFilesViewMode(mode, cx) {
    const next = mode === "flat" ? "flat" : "tree";
    if (this.filesViewMode === next) return;
    this.filesViewMode = next;
    try { localStorage.setItem("ghViewFilesMode", next); } catch {}
    this.invalidateFilesRows();
    cx.notify();
  }

  getFilesTree(files, query) {
    const q = String(query || "").trim();
    const cache = this._filesTreeCache;
    if (cache && cache.files === files && cache.query === q) return cache.tree;
    const tree = buildFileTree(files, q);
    this._filesTreeCache = { files, query: q, tree };
    return tree;
  }

  findFileRowIndex(layout, filePath) {
    if (!layout || !filePath) return -1;
    const entryIdx = layout.fileEntryIndexByPath?.get(filePath);
    if (entryIdx === undefined) return -1;
    let extraBefore = 0;
    for (const span of layout.openSpans ?? []) {
      if (span.entryIdx < entryIdx) extraBefore = span.extraAfter;
      else break;
    }
    return 1 + entryIdx + extraBefore;
  }

  jumpToChangedFile(filePath, cx) {
    this.tab = "files";
    const q = String(this.filesFilterQuery || "").trim().toLowerCase();
    if (q && !String(filePath || "").toLowerCase().includes(q)) {
      this.filesFilterQuery = "";
      try { this.filesFilterInput?.set_value(""); } catch {}
    }
    for (const anc of ancestorDirPaths(filePath)) this.expandedDirs.add(anc);
    this.openFiles.add(filePath);
    this.invalidateFilesRows();
    this.loadDiff(cx);
    const f = (this.pr?.files ?? []).find((x) => x.path === filePath);
    if (f && !this.diffMap?.has(filePath) && f.hasPatch === false && (f.additions > 0 || f.deletions > 0)) {
      this.loadFileDiffLocal(f, cx);
    }
    const layout = this.getFilesLayout();
    const rowIdx = this.findFileRowIndex(layout, filePath);
    if (rowIdx >= 0) this.filesScroll?.scroll_to_item(rowIdx, "top");
    cx.notify();
  }

  getFilesLayout(opts = {}) {
    const files = this.pr?.files ?? [];
    const totalExpected = Number(this.pr?.changedFiles || 0);
    const width = Math.max(360, Number(this.width) || 960);
    const maxPageW = Number(opts.maxPageW) || 1012;
    const wideSidebar = Boolean(opts.wideSidebar);
    const title = String(opts.title ?? this.issue?.title ?? this.p?.title ?? "");
    const numberStr = String(opts.number ?? this.p?.number ?? "");
    const labels = Array.isArray(opts.labels) ? opts.labels : (this.issue?.labels ?? []);
    const labelsKey = wideSidebar ? "" : labels.map((l) => l?.name || "").join("|");
    const mode = this.filesViewMode === "flat" ? "flat" : "tree";
    const filterQuery = String(this.filesFilterQuery || "").trim();

    const cache = this._filesLayoutCache;
    if (
      cache &&
      cache.files === files &&
      cache.version === this._filesRowsVersion &&
      cache.totalExpected === totalExpected &&
      cache.width === width &&
      cache.maxPageW === maxPageW &&
      cache.title === title &&
      cache.numberStr === numberStr &&
      cache.labelsKey === labelsKey &&
      cache.mode === mode &&
      cache.filterQuery === filterQuery
    ) {
      return cache;
    }

    const availPageW = Math.min(Math.max(360, width - 48), maxPageW);
    const availCardW = Math.min(Math.max(360, width - 48), 1012);
    const baseDiffInnerW = Math.max(200, availCardW - 30);

    const titleLines = estimateWrappedLines(`${title} #${numberStr}`, availPageW, 14.5);
    let labelRows = 0;
    if (labels.length > 0 && !wideSidebar) {
      labelRows = 1;
      let rowW = 0;
      for (const l of labels) {
        const pillW = Math.ceil((String(l?.name || "").length * 7.2) + 22);
        if (rowW > 0 && rowW + 6 + pillW > availPageW) {
          labelRows++;
          rowW = pillW;
        } else {
          rowW = rowW > 0 ? rowW + 6 + pillW : pillW;
        }
      }
    }
    const titleHeight = 20 + 16 + 13 + titleLines * 32 + (labelRows > 0 ? 8 + labelRows * 24 + (labelRows - 1) * 6 : 0);

    if (!files.length) {
      const emptyRow = this.diffLoading
        ? { kind: "empty", key: "empty:loading", text: "Loading changed files…", height: 68 }
        : !this.diffError
          ? { kind: "empty", key: "empty:none", text: "No changed files", height: 68 }
          : null;
      const itemSizes = emptyRow ? [titleHeight, emptyRow.height, 20] : [titleHeight, 20];
      const layout = {
        files,
        version: this._filesRowsVersion,
        totalExpected,
        width,
        maxPageW,
        title,
        numberStr,
        labelsKey,
        mode,
        filterQuery,
        titleHeight,
        entries: [],
        fileEntryIndexByPath: new Map(),
        allDirPaths: [],
        folderCount: 0,
        visibleDirCount: 0,
        openDirCount: 0,
        matchedCount: 0,
        totalCount: 0,
        emptyRow,
        openSpans: [],
        filesEndRow: 1,
        statusRow: -1,
        statusText: "",
        statusKey: "",
        statusHeight: 0,
        totalRows: itemSizes.length,
        itemSizes,
      };
      this._filesLayoutCache = layout;
      return layout;
    }

    const tree = this.getFilesTree(files, filterQuery);
    let entries;
    let fileEntryIndexByPath;
    let visibleDirCount = 0;
    let openDirCount = 0;

    if (mode === "tree") {
      const flat = flattenFileTree(tree, this.expandedDirs, { forceExpand: Boolean(filterQuery) });
      entries = flat.entries;
      fileEntryIndexByPath = flat.fileEntryIndexByPath;
      visibleDirCount = flat.visibleDirCount;
      openDirCount = flat.openDirCount;
    } else {
      entries = [];
      fileEntryIndexByPath = new Map();
      for (const { file, fileIdx } of tree.matched) {
        const idx = entries.length;
        const filePath = file.path || "";
        if (!fileEntryIndexByPath.has(filePath)) fileEntryIndexByPath.set(filePath, idx);
        entries.push({
          kind: "file",
          key: `fh:${fileIdx}:${filePath}`,
          file,
          fileIdx,
          name: filePath,
          depth: 0,
        });
      }
    }

    if (!entries.length) {
      const emptyRow = {
        kind: "empty",
        key: "empty:filtered",
        text: `No files match “${filterQuery}”`,
        height: 68,
      };
      const itemSizes = [titleHeight, emptyRow.height, 20];
      const layout = {
        files,
        version: this._filesRowsVersion,
        totalExpected,
        width,
        maxPageW,
        title,
        numberStr,
        labelsKey,
        mode,
        filterQuery,
        titleHeight,
        entries,
        fileEntryIndexByPath,
        allDirPaths: tree.allDirPaths,
        folderCount: tree.folderCount,
        visibleDirCount: 0,
        openDirCount: 0,
        matchedCount: tree.matchedCount,
        totalCount: tree.totalCount,
        emptyRow,
        openSpans: [],
        filesEndRow: 1,
        statusRow: -1,
        statusText: "",
        statusKey: "",
        statusHeight: 0,
        totalRows: itemSizes.length,
        itemSizes,
      };
      this._filesLayoutCache = layout;
      return layout;
    }

    const openSpans = [];
    if (this.openFiles.size > 0) {
      const openEntryIndices = [];
      for (const path of this.openFiles) {
        const idx = fileEntryIndexByPath.get(path);
        if (idx !== undefined) openEntryIndices.push(idx);
      }
      openEntryIndices.sort((a, b) => a - b);

      let extraBefore = 0;
      for (const entryIdx of openEntryIndices) {
        const entry = entries[entryIdx];
        const f = entry.file;
        const fileIdx = entry.fileIdx;
        const path = f.path || "";
        const depth = mode === "tree" ? entry.depth : 0;
        const indentPx = filesIndentPx(mode, depth);
        const diffInnerW = Math.max(200, availCardW - indentPx - 30);
        const diffMaxCols = Math.max(24, Math.floor(diffInnerW / 7.6));
        const diffLines = this.diffMap?.get(path) ?? null;
        const fileLoading = (this.diffLoading && f.hasPatch === undefined) || this.fileDiffLoading.has(path);
        let bodyCount = 1;
        let displayLines = null;
        let hasMore = false;
        let msgKind = null;
        let msgText = "";
        let msgHeight = 0;
        let moreText = "";
        let moreHeight = 0;
        if (fileLoading && !diffLines) {
          msgKind = "loading";
          msgText = "Loading diff…";
        } else if (!fileLoading && !diffLines) {
          msgKind = "empty";
          msgText = this.fileEmptyReason(f);
        } else if (diffLines) {
          const shownRaw = Math.min(diffLines.length, 400);
          hasMore = diffLines.length > 400;
          if (shownRaw === 0) {
            msgKind = "nodiff";
            msgText = this.fileEmptyReason(f);
          } else {
            displayLines = [];
            for (let li = 0; li < shownRaw; li++) {
              const raw = diffLines[li] || " ";
              const isAdd = raw.startsWith("+") && !raw.startsWith("+++");
              const isDel = raw.startsWith("-") && !raw.startsWith("---");
              const isHunk = raw.startsWith("@@");
              const lineKind = isAdd ? "add" : isDel ? "del" : isHunk ? "hunk" : "ctx";
              const segs = wrapDiffLine(raw, diffMaxCols);
              for (let si = 0; si < segs.length; si++) {
                displayLines.push({ text: segs[si], lineKind, rawIdx: li, segIdx: si });
              }
            }
            if (hasMore) {
              moreText = `… ${diffLines.length - 400} more lines (open in browser for full diff)`;
              const ml = estimateWrappedLines(moreText, diffInnerW, 7.6);
              moreHeight = 16 + ml * 18 + 1;
            }
            bodyCount = displayLines.length + (hasMore ? 1 : 0);
          }
        }
        if (msgText) {
          const ml = estimateWrappedLines(msgText, diffInnerW, 7.6);
          msgHeight = 20 + ml * 18 + 1;
        }
        const headerRow = 1 + entryIdx + extraBefore;
        extraBefore += bodyCount;
        openSpans.push({
          entryIdx,
          entry,
          fileIdx,
          path,
          file: f,
          depth,
          headerRow,
          bodyCount,
          extraAfter: extraBefore,
          diffLines,
          displayLines,
          hasMore,
          msgKind,
          msgText,
          msgHeight,
          moreText,
          moreHeight,
        });
      }
    }

    const totalExtra = openSpans.length ? openSpans[openSpans.length - 1].extraAfter : 0;
    const filesEndRow = 1 + entries.length + totalExtra;
    let statusText = "";
    let statusKey = "";
    let statusHeight = 0;
    if (this.diffLoading && files.length > 0) {
      statusKey = "status:loading";
      statusText = totalExpected > files.length
        ? `Loading more files… (${fmtNum(files.length)} / ${fmtNum(totalExpected)})`
        : `Loading diffs… (${fmtNum(files.length)} files)`;
    } else if (!this.diffLoading && this.diffLoaded && files.length >= 3000 && totalExpected > files.length) {
      statusKey = "status:limit";
      statusText = `Showing first ${fmtNum(files.length)} of ${fmtNum(totalExpected)} files (GitHub API limit — open in browser for the rest)`;
    }
    if (statusText) {
      const sl = estimateWrappedLines(statusText, baseDiffInnerW, 7.6);
      statusHeight = 10 + 16 + sl * 18;
    }
    const statusRow = statusText ? filesEndRow : -1;
    const totalRows = filesEndRow + (statusText ? 1 : 0) + 1; // + bottom spacer

    const itemSizes = new Array(totalRows);
    itemSizes[0] = titleHeight;
    let spanCursor = 0;
    let rowCursor = 1;
    for (let entryIdx = 0; entryIdx < entries.length; entryIdx++) {
      itemSizes[rowCursor++] = filesEntryHeight(mode, entries, entryIdx);
      if (spanCursor < openSpans.length && openSpans[spanCursor].entryIdx === entryIdx) {
        const span = openSpans[spanCursor++];
        if (span.msgText) {
          itemSizes[rowCursor++] = span.msgHeight;
        } else {
          const n = span.displayLines.length;
          for (let j = 0; j < n; j++) {
            const firstLine = j === 0;
            const last = !span.hasMore && j === n - 1;
            itemSizes[rowCursor++] = FILES_DIFF_LINE_H + (firstLine ? 4 : 0) + (last ? 5 : 0);
          }
          if (span.hasMore) {
            itemSizes[rowCursor++] = span.moreHeight;
          }
        }
      }
    }
    if (statusRow >= 0) itemSizes[rowCursor++] = statusHeight;
    itemSizes[rowCursor++] = 20;

    const layout = {
      files,
      version: this._filesRowsVersion,
      totalExpected,
      width,
      maxPageW,
      title,
      numberStr,
      labelsKey,
      mode,
      filterQuery,
      titleHeight,
      entries,
      fileEntryIndexByPath,
      allDirPaths: tree.allDirPaths,
      folderCount: tree.folderCount,
      visibleDirCount,
      openDirCount,
      matchedCount: tree.matchedCount,
      totalCount: tree.totalCount,
      emptyRow: null,
      openSpans,
      filesEndRow,
      statusRow,
      statusText,
      statusKey,
      statusHeight,
      totalRows,
      itemSizes,
    };
    this._filesLayoutCache = layout;
    return layout;
  }

  resolveFilesEntryRow(layout, entryIdx, open) {
    const entry = layout.entries[entryIdx];
    const topGap = filesEntryTopGap(layout.mode, layout.entries, entryIdx);
    const height = filesEntryHeight(layout.mode, layout.entries, entryIdx);
    if (entry.kind === "dir") {
      return {
        kind: "dir-row",
        key: entry.key,
        path: entry.path,
        name: entry.name,
        leafName: entry.leafName,
        depth: entry.depth,
        open: entry.open,
        fileCount: entry.fileCount,
        additions: entry.additions,
        deletions: entry.deletions,
        topGap,
        height,
      };
    }
    return {
      kind: "file-header",
      key: entry.key,
      file: entry.file,
      name: entry.name,
      depth: layout.mode === "tree" ? entry.depth : 0,
      treeMode: layout.mode === "tree",
      open,
      first: entryIdx === 0,
      topGap,
      height,
    };
  }

  resolveFilesRow(layout, rowIndex) {
    if (rowIndex === 0) return { kind: "title", key: "title", height: layout.titleHeight };
    if (rowIndex === layout.totalRows - 1) return { kind: "spacer", key: "bottom-pad", height: 20 };
    if (layout.emptyRow) return layout.emptyRow;
    if (rowIndex === layout.statusRow) return { kind: "status", key: layout.statusKey, text: layout.statusText, height: layout.statusHeight };

    const spans = layout.openSpans;
    if (!spans.length) {
      return this.resolveFilesEntryRow(layout, rowIndex - 1, false);
    }

    // Binary search for last open span with span.headerRow <= rowIndex
    let lo = 0, hi = spans.length - 1, hit = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (spans[mid].headerRow <= rowIndex) { hit = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    if (hit < 0) {
      return this.resolveFilesEntryRow(layout, rowIndex - 1, false);
    }
    const span = spans[hit];
    if (rowIndex === span.headerRow) {
      return this.resolveFilesEntryRow(layout, span.entryIdx, true);
    }
    if (rowIndex <= span.headerRow + span.bodyCount) {
      const offset = rowIndex - span.headerRow - 1;
      if (span.msgText) {
        return {
          kind: "file-msg",
          key: `fm:${span.fileIdx}:${span.msgKind}`,
          text: span.msgText,
          depth: span.depth,
          treeMode: layout.mode === "tree",
          last: true,
          compact: false,
          height: span.msgHeight,
        };
      }
      if (offset < span.displayLines.length) {
        const seg = span.displayLines[offset];
        const firstLine = offset === 0;
        const last = !span.hasMore && offset === span.displayLines.length - 1;
        return {
          kind: "diff-line",
          key: seg.segIdx === 0 ? `dl:${span.fileIdx}:${seg.rawIdx}` : `dl:${span.fileIdx}:${seg.rawIdx}:${seg.segIdx}`,
          text: seg.text,
          lineKind: seg.lineKind,
          depth: span.depth,
          treeMode: layout.mode === "tree",
          firstLine,
          last,
          height: FILES_DIFF_LINE_H + (firstLine ? 4 : 0) + (last ? 5 : 0),
        };
      }
      return {
        kind: "file-msg",
        key: `fm:${span.fileIdx}:more`,
        text: span.moreText,
        depth: span.depth,
        treeMode: layout.mode === "tree",
        last: true,
        compact: true,
        height: span.moreHeight,
      };
    }
    return this.resolveFilesEntryRow(layout, rowIndex - 1 - span.extraAfter, false);
  }

  filesRowKey(layout, rowIndex) {
    if (rowIndex === 0) return "title";
    if (rowIndex === layout.totalRows - 1) return "bottom-pad";
    if (layout.emptyRow) return layout.emptyRow.key;
    if (rowIndex === layout.statusRow) return layout.statusKey;
    const spans = layout.openSpans;
    if (!spans.length) {
      return layout.entries[rowIndex - 1]?.key || `fe:${rowIndex - 1}`;
    }
    let lo = 0, hi = spans.length - 1, hit = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (spans[mid].headerRow <= rowIndex) { hit = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    if (hit < 0) {
      return layout.entries[rowIndex - 1]?.key || `fe:${rowIndex - 1}`;
    }
    const span = spans[hit];
    if (rowIndex === span.headerRow) return span.entry.key;
    if (rowIndex <= span.headerRow + span.bodyCount) {
      const offset = rowIndex - span.headerRow - 1;
      if (span.msgText) return `fm:${span.fileIdx}:${span.msgKind}`;
      if (offset < span.displayLines.length) {
        const seg = span.displayLines[offset];
        return seg.segIdx === 0 ? `dl:${span.fileIdx}:${seg.rawIdx}` : `dl:${span.fileIdx}:${seg.rawIdx}:${seg.segIdx}`;
      }
      return `fm:${span.fileIdx}:more`;
    }
    const entryIdx = rowIndex - 1 - span.extraAfter;
    return layout.entries[entryIdx]?.key || `fe:${entryIdx}`;
  }

  onFilesRowClick(key, cx) {
    if (!key) return;
    if (key.startsWith("fd:")) {
      const dirPath = key.slice(3);
      if (!dirPath || String(this.filesFilterQuery || "").trim()) return;
      if (this.expandedDirs.has(dirPath)) {
        this.expandedDirs.delete(dirPath);
      } else {
        for (const anc of ancestorDirPaths(dirPath)) this.expandedDirs.add(anc);
        this.expandedDirs.add(dirPath);
      }
      this.invalidateFilesRows();
      cx.notify();
      return;
    }
    if (!key.startsWith("fh:")) return;
    const files = this.pr?.files ?? [];
    const sep = key.indexOf(":", 3);
    let f = null;
    if (sep > 3) {
      const idx = Number(key.slice(3, sep));
      if (Number.isInteger(idx) && idx >= 0 && idx < files.length) f = files[idx];
    }
    if (!f) {
      const path = sep > 3 ? key.slice(sep + 1) : key.slice(3);
      f = files.find((x) => x.path === path) ?? null;
    }
    if (!f) return;
    const path = f.path;
    if (this.openFiles.has(path)) {
      this.openFiles.delete(path);
    } else {
      this.openFiles.add(path);
      this.loadDiff(cx);
      if (!this.diffMap?.has(path) && f.hasPatch === false && (f.additions > 0 || f.deletions > 0)) {
        this.loadFileDiffLocal(f, cx);
      }
    }
    this.invalidateFilesRows();
    cx.notify();
  }

  renderFilesRow(row, gh, mono, maxPageW, title, p, labels, wideSidebar, labelPill) {
    if (row.kind === "title") {
      return div().w_full().h(row.height).overflow_hidden().flex().justify_center().px(24).pt(20).pb(16).child(
        v_flex().w_full().max_w(maxPageW).gap(8).pb(12).border_b(1).border_color(gh.borderMuted)
          .child(h_flex().w_full().gap(8).flex_wrap().items_baseline()
            .child(div().text_size(24).font_semibold().line_height(1.25).text_color(gh.fgStrong).child(title))
            .child(div().text_size(24).text_color(gh.fgMuted).child(`#${p.number ?? ""}`)))
          .when(labels.length > 0 && !wideSidebar, (x) => x.child(h_flex().gap(6).flex_wrap().children(labels.map((l) => labelPill(l, null)))))
      );
    }
    if (row.kind === "spacer") {
      return div().w_full().h(row.height);
    }
    if (row.kind === "empty") {
      return div().w_full().h(row.height).flex().justify_center().px(24).child(
        div().w_full().max_w(1012).h_full().p(24).text_color(gh.fgMuted).child(row.text)
      );
    }
    if (row.kind === "status") {
      return div().w_full().h(row.height).flex().justify_center().px(24).pt(10).child(
        div().w_full().max_w(1012).h_full().px(14).py(8).text_size(12).text_color(gh.fgMuted).child(row.text)
      );
    }
    if (row.kind === "dir-row") {
      const guides = renderTreeGuides(row.depth, gh);
      const iconPath = folderIcon(row.leafName, row.open, gh.isLight);
      return div().w_full().h(row.height).flex().justify_center().px(24).child(
        h_flex().w_full().max_w(1012).h_full()
          .when(guides.length > 0, (el) => el.children(guides))
          .child(
            div().flex_1().min_w(0).h_full().when(row.topGap > 0, (el) => el.pt(row.topGap)).child(
              h_flex().w_full().h(FILES_TREE_DIR_H).px(8).gap(7).items_center().rounded(6)
                .cursor_pointer().hover((s) => s.bg(gh.hover))
                .child(svg(row.open ? "mods/files/chevron-down.svg" : "mods/files/chevron-right.svg").size(12).flex_none().text_color(gh.fgMuted))
                .child(image(iconPath).size(16).flex_none())
                .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(12.5).font_medium().text_color(gh.fgStrong).child(row.name))
                .child(div().flex_none().px(6).py(1).rounded(10).bg(gh.counterBg).text_size(11).text_color(gh.fgMuted).child(String(row.fileCount)))
                .when(row.additions > 0, (el) => el.child(div().flex_none().text_size(11.5).font_medium().text_color(gh.addFg).child(`+${fmtNum(row.additions)}`)))
                .when(row.deletions > 0, (el) => el.child(div().flex_none().text_size(11.5).font_medium().text_color(gh.delFg).child(`−${fmtNum(row.deletions)}`)))
            )
          )
      );
    }
    if (row.kind === "file-header") {
      const f = row.file;
      const badge = f.changeType === "ADDED" ? ["A", gh.addFg]
        : f.changeType === "DELETED" ? ["D", gh.delFg]
        : f.changeType === "RENAMED" ? ["R", gh.link]
        : f.changeType === "COPIED" ? ["C", gh.link]
        : ["M", gh.warnFg];
      const baseName = row.treeMode ? row.name : (f.path?.split("/").pop() || f.path || "");
      const iconPath = fileIcon(baseName, gh.isLight, f.path || "");
      if (row.treeMode) {
        const guides = renderTreeGuides(row.depth, gh);
        const renameFrom = f.previousPath ? formatRenameFrom(f) : "";
        return div().w_full().h(row.height).flex().justify_center().px(24).child(
          h_flex().w_full().max_w(1012).h_full()
            .when(guides.length > 0, (el) => el.children(guides))
            .child(
              div().flex_1().min_w(0).h_full().when(row.topGap > 0, (el) => el.pt(row.topGap)).child(
                h_flex().w_full().h(FILES_TREE_FILE_H).px(10).gap(7).items_center().bg(gh.surface)
                  .border_1().border_color(gh.borderMuted)
                  .when(!row.open, (el) => el.rounded(6))
                  .when(row.open, (el) => el.rounded_t(6))
                  .cursor_pointer().hover((s) => s.bg(gh.hover))
                  .child(div().flex_none().w(12).text_size(11).text_color(gh.fgMuted).child(row.open ? "▾" : "▸"))
                  .child(div().w(14).flex_none().text_size(11).font_semibold().text_color(badge[1]).child(badge[0]))
                  .child(image(iconPath).size(15).flex_none())
                  .child(
                    h_flex().flex_1().min_w(0).gap(6).items_center().overflow_hidden()
                      .child(div().min_w(0).truncate().font_family(mono).text_size(12.5).text_color(gh.fgStrong).child(row.name))
                      .when(Boolean(renameFrom), (el) => el.child(
                        div().min_w(0).truncate().font_family(mono).text_size(11.5).text_color(gh.fgMuted).child(`← ${renameFrom}`)
                      ))
                  )
                  .when(f.additions > 0, (el) => el.child(div().flex_none().text_size(12).font_semibold().text_color(gh.addFg).child(`+${f.additions}`)))
                  .when(f.deletions > 0, (el) => el.child(div().flex_none().text_size(12).font_semibold().text_color(gh.delFg).child(`−${f.deletions}`)))
              )
            )
        );
      }
      return div().w_full().h(row.height).flex().justify_center().px(24).when(row.topGap > 0, (el) => el.pt(row.topGap)).child(
        h_flex().w_full().max_w(1012).h(FILES_HEADER_H).px(14).gap(8).items_center().bg(gh.surface)
          .border_1().border_color(gh.border)
          .when(!row.open, (el) => el.rounded(6))
          .when(row.open, (el) => el.rounded_t(6))
          .cursor_pointer().hover((s) => s.bg(gh.hover))
          .child(div().flex_none().w(12).text_size(11).text_color(gh.fgMuted).child(row.open ? "▾" : "▸"))
          .child(div().w(16).flex_none().text_size(11).font_semibold().text_color(badge[1]).child(badge[0]))
          .child(image(iconPath).size(15).flex_none())
          .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(12.5).text_color(gh.fgStrong)
            .child(f.previousPath ? `${f.previousPath} → ${f.path}` : f.path))
          .when(f.additions > 0, (el) => el.child(div().flex_none().text_size(12).font_semibold().text_color(gh.addFg).child(`+${f.additions}`)))
          .when(f.deletions > 0, (el) => el.child(div().flex_none().text_size(12).font_semibold().text_color(gh.delFg).child(`−${f.deletions}`)))
      );
    }
    if (row.kind === "file-msg") {
      const guides = row.treeMode ? renderTreeGuides(row.depth, gh) : [];
      const cardBorder = row.treeMode ? gh.borderMuted : gh.border;
      return div().w_full().h(row.height).flex().justify_center().px(24).child(
        h_flex().w_full().max_w(1012).h_full()
          .when(guides.length > 0, (el) => el.children(guides))
          .child(
            div().flex_1().min_w(0).h_full().bg(gh.canvas).border_l(1).border_r(1).border_color(cardBorder)
              .when(row.last, (el) => el.border_b(1).rounded_b(6))
              .px(14).py(row.compact ? 8 : 10).font_family(mono).text_size(12).text_color(gh.fgMuted)
              .child(row.text)
          )
      );
    }
    // kind === "diff-line"
    const guides = row.treeMode ? renderTreeGuides(row.depth, gh) : [];
    const cardBorder = row.treeMode ? gh.borderMuted : gh.border;
    return div().w_full().h(row.height).flex().justify_center().px(24).child(
      h_flex().w_full().max_w(1012).h_full()
        .when(guides.length > 0, (el) => el.children(guides))
        .child(
          div().flex_1().min_w(0).h_full().bg(gh.canvas).border_l(1).border_r(1).border_color(cardBorder)
            .when(row.firstLine, (el) => el.pt(4))
            .when(row.last, (el) => el.pb(4).border_b(1).rounded_b(6))
            .child(
              div().w_full().h(FILES_DIFF_LINE_H).px(14).flex().items_center().overflow_hidden().whitespace_nowrap()
                .font_family(mono).text_size(12)
                .when(row.lineKind === "add", (x) => x.bg(gh.addBg).text_color(gh.fgStrong))
                .when(row.lineKind === "del", (x) => x.bg(gh.delBg).text_color(gh.fgStrong))
                .when(row.lineKind === "hunk", (x) => x.bg(gh.branchBg).text_color(gh.branchFg))
                .when(row.lineKind === "ctx", (x) => x.text_color(gh.fgMuted))
                .child(row.text)
            )
        )
    );
  }

  renderFilesToolbar(layout, gh) {
    const isTree = layout.mode === "tree";
    const hasFilter = Boolean(layout.filterQuery);
    const totalFiles = layout.totalCount;
    const summaryText = hasFilter
      ? `${fmtNum(layout.matchedCount)} of ${fmtNum(totalFiles)} ${totalFiles === 1 ? "file" : "files"}`
      : isTree && layout.folderCount > 0
        ? `${fmtNum(totalFiles)} ${totalFiles === 1 ? "file" : "files"} · ${fmtNum(layout.folderCount)} ${layout.folderCount === 1 ? "folder" : "folders"}`
        : `${fmtNum(totalFiles)} ${totalFiles === 1 ? "file" : "files"}`;
    const allCollapsed = layout.visibleDirCount > 0 && layout.openDirCount === 0;

    return div().flex_none().w_full().flex().justify_center().px(24).py(8)
      .bg(gh.canvas).border_b(1).border_color(gh.borderSubtle)
      .child(
        h_flex().w_full().max_w(1012).gap(8).items_center()
          .child(
            h_flex().id("ghv-files-filter-box").w(240).min_w(130).h(28).px(8).gap(6).items_center().rounded(6)
              .bg(gh.surface).border_1().border_color(this.filesFilterFocused ? gh.accent : gh.border)
              .on_mouse_down("left", (_e, cx2) => { try { this.filesFilterInput?.focus(); } catch {} cx2.stop_propagation(); })
              .child(svg("mods/workspace-chrome/search.svg").size(12).flex_none().text_color(this.filesFilterFocused ? gh.accent : gh.fgMuted))
              .child(Input.new(this.filesFilterInput).flex_1().min_w(0).h_full().text_size(12).text_color(gh.fg))
              .when(Boolean(this.filesFilterQuery), (el) => el.child(
                div().id("ghv-files-filter-clear").flex_none().px(3).rounded(4).text_size(12).text_color(gh.fgMuted)
                  .cursor_pointer().hover((s) => s.bg(gh.hover).text_color(gh.fgStrong))
                  .tooltip("Clear filter")
                  .on_mouse_down("left", (_e, cx2) => {
                    cx2.stop_propagation();
                    this.filesFilterQuery = "";
                    try { this.filesFilterInput?.set_value(""); } catch {}
                    this.invalidateFilesRows();
                    cx2.notify();
                  })
                  .child("×")
              ))
          )
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(gh.fgMuted).child(summaryText))
          .when(this.openFiles.size > 0, (el) => el.child(
            div().id("ghv-files-close-diffs").flex_none().h(26).px(8).rounded(6)
              .flex().items_center().bg(gh.surface).border_1().border_color(gh.border)
              .text_size(11.5).font_medium().text_color(gh.fg)
              .cursor_pointer().hover((s) => s.bg(gh.hover))
              .tooltip("Collapse all expanded diffs")
              .on_click((_e, cx2) => {
                this.openFiles.clear();
                this.invalidateFilesRows();
                cx2.notify();
              })
              .child(`Collapse diffs (${this.openFiles.size})`)
          ))
          .when(isTree && layout.folderCount > 0 && !hasFilter, (el) => el.child(
            div().id("ghv-files-toggle-folders").flex_none().h(26).px(8).rounded(6)
              .flex().items_center().gap(5).bg(gh.surface).border_1().border_color(gh.border)
              .text_size(11.5).font_medium().text_color(gh.fg)
              .cursor_pointer().hover((s) => s.bg(gh.hover))
              .tooltip(allCollapsed ? "Expand all folders" : "Collapse all folders")
              .on_click((_e, cx2) => {
                if (allCollapsed) this.expandedDirs = new Set(layout.allDirPaths);
                else this.expandedDirs.clear();
                this.invalidateFilesRows();
                cx2.notify();
              })
              .child(svg("assets/icons/collapse-all.svg").size(12).text_color(gh.fgMuted))
              .child(allCollapsed ? "Expand all" : "Collapse all")
          ))
          .child(
            h_flex().flex_none().h(26).rounded(6).overflow_hidden().border_1().border_color(gh.border).bg(gh.surface)
              .child(
                div().id("ghv-files-mode-tree").h_full().px(9).flex().items_center()
                  .text_size(11.5).font_medium().cursor_pointer()
                  .bg(isTree ? gh.raised : gh.surface)
                  .text_color(isTree ? gh.fgStrong : gh.fgMuted)
                  .when(!isTree, (s) => s.hover((h) => h.bg(gh.hover).text_color(gh.fg)))
                  .on_click((_e, cx2) => this.setFilesViewMode("tree", cx2))
                  .child("Tree")
              )
              .child(div().w(1).h_full().bg(gh.borderMuted))
              .child(
                div().id("ghv-files-mode-flat").h_full().px(9).flex().items_center()
                  .text_size(11.5).font_medium().cursor_pointer()
                  .bg(!isTree ? gh.raised : gh.surface)
                  .text_color(!isTree ? gh.fgStrong : gh.fgMuted)
                  .when(isTree, (s) => s.hover((h) => h.bg(gh.hover).text_color(gh.fg)))
                  .on_click((_e, cx2) => this.setFilesViewMode("flat", cx2))
                  .child("Flat")
              )
          )
      );
  }

  renderFilesBody(gh, mono, maxPageW, title, p, labels, wideSidebar, labelPill, cx) {
    const layout = this.getFilesLayout({ maxPageW, title, number: p?.number, labels, wideSidebar });
    return v_flex().id("gh-view-scroll-files").size_full().min_h(0)
      .when(Boolean(this.diffError), (el) => el.child(
        div().flex_none().w_full().flex().justify_center().px(24).pt(16).child(
          h_flex().id("ghv-diff-error").w_full().max_w(1012).px(14).py(10).gap(10).items_center().rounded(6)
            .bg(gh.delBg).border_1().border_color(gh.delFg)
            .child(div().flex_1().min_w(0).text_size(12.5).text_color(gh.delFg).child(`Couldn't load diff: ${this.diffError}`))
            .child(div().id("ghv-diff-retry").flex_none().px(10).py(4).rounded(5)
              .bg(gh.surface).border_1().border_color(gh.border).text_size(12).font_medium().text_color(gh.fgStrong)
              .cursor_pointer().hover((s) => s.bg(gh.hover))
              .on_click((_e, cx2) => this.loadDiff(cx2, { force: true }))
              .child("Retry"))
        )
      ))
      .when(layout.totalCount > 0, (el) => el.child(this.renderFilesToolbar(layout, gh)))
      .child(
        v_flex().relative().flex_1().min_h(0).w_full()
          .child(
            v_virtual_list(
              "gh-view-files-list",
              layout.totalRows,
              layout.itemSizes,
              (i) => this.filesRowKey(layout, i),
              (range) => {
                const out = [];
                const end = Math.min(layout.totalRows, range.end);
                for (let i = range.start; i < end; i++) {
                  out.push(this.renderFilesRow(this.resolveFilesRow(layout, i), gh, mono, maxPageW, title, p, labels, wideSidebar, labelPill));
                }
                return out;
              },
            )
              .track_scroll(this.filesScroll)
              .size_full()
              .on_item_click((key, cx2) => this.onFilesRowClick(key, cx2))
          )
          .child(Scrollbar.vertical("gh-view-files-list").viewport_from_layout().absolute().inset_0())
      );
  }
};
