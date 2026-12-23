// Hierarchical directory tree builder, path compactor, and flattener
// for PR "Files changed" in github-view.

const naturalCompare = (a, b) =>
  String(a || "").localeCompare(String(b || ""), undefined, { numeric: true, sensitivity: "base" });

function cleanPath(p) {
  return String(p || "").replace(/^\/+|\/+$/g, "");
}

export function splitPathParts(p) {
  const cleaned = cleanPath(p);
  return cleaned ? cleaned.split("/").filter(Boolean) : [];
}

export function ancestorDirPaths(filePath) {
  const parts = splitPathParts(filePath);
  const out = [];
  for (let i = 1; i < parts.length; i++) {
    out.push(parts.slice(0, i).join("/"));
  }
  return out;
}

export function formatRenameFrom(file) {
  const prev = cleanPath(file?.previousPath);
  if (!prev) return "";
  const cur = cleanPath(file?.path);
  const prevParts = prev.split("/");
  const curParts = cur.split("/");
  const prevDir = prevParts.slice(0, -1).join("/");
  const curDir = curParts.slice(0, -1).join("/");
  if (prevDir === curDir) return prevParts[prevParts.length - 1] || prev;
  return prev;
}

export function filterPrFiles(files, query) {
  const list = Array.isArray(files) ? files : [];
  const q = String(query || "").trim().toLowerCase();
  const matched = [];
  for (let i = 0; i < list.length; i++) {
    const f = list[i];
    if (!q) {
      matched.push({ file: f, fileIdx: i });
      continue;
    }
    const p = String(f?.path || "").toLowerCase();
    const prev = String(f?.previousPath || "").toLowerCase();
    if (p.includes(q) || (prev && prev.includes(q))) {
      matched.push({ file: f, fileIdx: i });
    }
  }
  return matched;
}

function finalizeNode(rawNode, isRoot, allDirPaths) {
  const sortedDirs = [];
  for (const child of rawNode.dirMap.values()) {
    sortedDirs.push(finalizeNode(child, false, allDirPaths));
  }
  sortedDirs.sort((a, b) => naturalCompare(a.name, b.name));

  const sortedFiles = rawNode.files.slice().sort((a, b) => naturalCompare(a.name, b.name));

  let fileCount = sortedFiles.length;
  let additions = 0;
  let deletions = 0;
  for (const f of sortedFiles) {
    additions += Number(f.file?.additions) || 0;
    deletions += Number(f.file?.deletions) || 0;
  }
  for (const d of sortedDirs) {
    fileCount += d.fileCount;
    additions += d.additions;
    deletions += d.deletions;
  }

  // Compact single-child directory chains (VS Code / GitHub style):
  // if a non-root directory has no direct files and exactly one child directory,
  // merge them into "parent/child" using the child's full path.
  if (!isRoot && sortedFiles.length === 0 && sortedDirs.length === 1) {
    const only = sortedDirs[0];
    return {
      kind: "dir",
      name: `${rawNode.name}/${only.name}`,
      leafName: only.leafName,
      path: only.path,
      dirs: only.dirs,
      files: only.files,
      fileCount: only.fileCount,
      additions: only.additions,
      deletions: only.deletions,
    };
  }

  const node = {
    kind: "dir",
    name: rawNode.name,
    leafName: rawNode.name,
    path: rawNode.path,
    dirs: sortedDirs,
    files: sortedFiles,
    fileCount,
    additions,
    deletions,
  };
  if (!isRoot) allDirPaths.push(node.path);
  return node;
}

export function buildFileTree(files, query = "") {
  const list = Array.isArray(files) ? files : [];
  const matched = filterPrFiles(list, query);
  const rootRaw = { name: "", path: "", dirMap: new Map(), files: [] };

  for (const { file, fileIdx } of matched) {
    const parts = splitPathParts(file?.path);
    if (parts.length <= 1) {
      rootRaw.files.push({
        file,
        fileIdx,
        name: parts[0] || String(file?.path || ""),
      });
      continue;
    }
    let cur = rootRaw;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      let next = cur.dirMap.get(seg);
      if (!next) {
        next = {
          name: seg,
          path: cur.path ? `${cur.path}/${seg}` : seg,
          dirMap: new Map(),
          files: [],
        };
        cur.dirMap.set(seg, next);
      }
      cur = next;
    }
    cur.files.push({
      file,
      fileIdx,
      name: parts[parts.length - 1],
    });
  }

  const allDirPaths = [];
  const root = finalizeNode(rootRaw, true, allDirPaths);
  return {
    root,
    matched,
    allDirPaths,
    folderCount: allDirPaths.length,
    matchedCount: matched.length,
    totalCount: list.length,
  };
}

export function flattenFileTree(tree, expandedDirs, opts = {}) {
  const entries = [];
  const fileEntryIndexByPath = new Map();
  const forceExpand = Boolean(opts.forceExpand);
  const expanded = expandedDirs instanceof Set ? expandedDirs : null;
  let visibleDirCount = 0;
  let openDirCount = 0;

  const visit = (dirNode, depth) => {
    for (const sub of dirNode.dirs) {
      const isOpen = forceExpand || Boolean(expanded?.has(sub.path));
      visibleDirCount++;
      if (isOpen) openDirCount++;
      entries.push({
        kind: "dir",
        key: `fd:${sub.path}`,
        path: sub.path,
        name: sub.name,
        leafName: sub.leafName,
        depth,
        open: isOpen,
        fileCount: sub.fileCount,
        additions: sub.additions,
        deletions: sub.deletions,
      });
      if (isOpen) visit(sub, depth + 1);
    }
    for (const item of dirNode.files) {
      const idx = entries.length;
      const filePath = item.file?.path || "";
      if (!fileEntryIndexByPath.has(filePath)) fileEntryIndexByPath.set(filePath, idx);
      entries.push({
        kind: "file",
        key: `fh:${item.fileIdx}:${filePath}`,
        file: item.file,
        fileIdx: item.fileIdx,
        name: item.name,
        depth,
      });
    }
  };

  if (tree?.root) visit(tree.root, 0);
  return {
    entries,
    fileEntryIndexByPath,
    visibleDirCount,
    openDirCount,
  };
}
