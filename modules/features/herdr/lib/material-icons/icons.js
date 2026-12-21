// Material Icon Theme lookups for file and folder names.
// The name -> svg tables live in ./data.js, which Nix generates from
// PKief.material-icon-theme (tools/gen-icons.py); the copy in the repo is a placeholder.
import { DATA } from "./data.js";

const PREFIX = "material-icons/";

export function isLightTheme(t) {
  const hex = typeof t?.background === "string" ? t.background.replace("#", "") : "";
  if (hex.length < 6) return false;
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  return 0.299 * r + 0.587 * g + 0.114 * b > 140;
}

export function folderIcon(name, open = false, light = false) {
  const lower = String(name || "").toLowerCase();
  const icon = open
    ? (light && DATA.lightFoldersOpen[lower]) || DATA.foldersOpen[lower] || DATA.defFolderOpen
    : (light && DATA.lightFolders[lower]) || DATA.folders[lower] || DATA.defFolder;
  return PREFIX + icon;
}

function matchExt(parts, lightMap, darkMap, light) {
  for (let i = 1; i < parts.length; i++) {
    const ext = parts.slice(i).join(".");
    const hit = (light && lightMap[ext]) || darkMap[ext];
    if (hit) return hit;
  }
  return null;
}

function matchCustomPattern(lower, light) {
  if (/^\.envrc\..+$/.test(lower)) return DATA.direnv;
  if (/^devenv\..+\.(nix|ya?ml)$/.test(lower)) return light ? DATA.devenvLight : DATA.devenv;
  if (/^buildspec[.-].+\.ya?ml$/.test(lower)) return DATA.codebuild;
  return null;
}

function matchPattern(lower) {
  if (lower.startsWith("dockerfile.") || lower.startsWith("containerfile.")) return DATA.docker;
  if (/^(compose\..+|.*docker.*compose.*)\.ya?ml$/.test(lower)) return DATA.docker;
  if (/^tsconfig[.-].+\.json$/.test(lower)) return DATA.tsconfig;
  if (/^jsconfig[.-].+\.json$/.test(lower)) return DATA.jsconfig;
  return null;
}

export function fileIcon(name, light = false, relPath = "") {
  if (relPath && /(^|[\\/])\.github[\\/]workflows[\\/][^\\/]+\.ya?ml$/i.test(relPath)) {
    return PREFIX + DATA.ghWorkflow;
  }
  const lower = String(name || "").toLowerCase();
  const exact = (light && DATA.lightFiles[lower]) || DATA.files[lower];
  if (exact) return PREFIX + exact;

  const byCustom = matchCustomPattern(lower, light);
  if (byCustom) return PREFIX + byCustom;

  const parts = lower.split(".");
  if (parts.length > 1) {
    const byExt = matchExt(parts, DATA.lightExts, DATA.exts, light);
    if (byExt) return PREFIX + byExt;
  }

  const byPattern = matchPattern(lower);
  if (byPattern) return PREFIX + byPattern;

  const byLangFile = (light && DATA.lightLangFiles[lower]) || DATA.langFiles[lower];
  if (byLangFile) return PREFIX + byLangFile;

  if (parts.length > 1) {
    const byLangExt = matchExt(parts, DATA.lightLangExts, DATA.langExts, light);
    if (byLangExt) return PREFIX + byLangExt;
  }

  return PREFIX + DATA.defFile;
}
