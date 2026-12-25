// Project icon auto-detection, caching into ~/.config/herdr-app/data/space-icons/,
// built-in Herdr icon catalog, appearance storage, and unified space mark rendering.
import { image, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { exec, appHome, readTextFile, shared, setShared } from "herdr";
import { hubWorktree } from "./lib/git.js";

export const MARK = {
  ansi6: "#22a99a",
  ansi3: "#e3814f",
  ansi4: "#5b8def",
  ansi5: "#8b7cf6",
  ansi2: "#3fae6a",
  ansi1: "#d9649a",
};

export const EXTRA_COLORS = [
  "#0ea5e9",
  "#14b8a6",
  "#eab308",
  "#f97316",
  "#ef4444",
  "#ec4899",
  "#64748b",
];

const EMOJI = /^(?:[#*0-9]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|(?=[\u{1F000}-\u{1FFFF}])\p{Extended_Pictographic}|\p{Extended_Pictographic}(?=\uFE0F)|\p{Emoji_Modifier_Base}(?=\p{Emoji_Modifier}))\uFE0F?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)(?![\p{Grapheme_Extend}\p{Emoji_Modifier}\u200D])/u;

export function spaceAvatar(name) {
  const s = String(name ?? "").trim();
  if (!s) return "?";
  return EMOJI.exec(s)?.[0] ?? ([...s][0]?.toUpperCase() ?? "?");
}

export const normPath = (p) => String(p || "").replace(/\/+$/, "") || (p ? "/" : "");
export const appearanceKey = (machine, folder) => JSON.stringify([machine ?? null, normPath(folder)]);

export function resolveColor(color, t) {
  if (!color) return MARK.ansi6;
  if (color.startsWith("#")) return color;
  return MARK[color] ?? t?.[color] ?? MARK.ansi6;
}

export function isDarkHex(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(hex ?? "");
  if (!m) return true;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) < 140;
}

const APPEARANCES_REL = "data/space-icons/appearances.json";

// Persistent appearance map: appearanceKey -> { mode, icon?, tint?, path?, source?, text?, tile?, color? }
export function loadAppearances() {
  const live = shared("hub.space.appearances");
  if (live && typeof live === "object" && !Array.isArray(live)) return live;
  return {};
}

export async function hydrateAppearances() {
  try {
    const raw = await readTextFile(`${appHome()}/${APPEARANCES_REL}`);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        setShared("hub.space.appearances", parsed);
        return parsed;
      }
    }
  } catch {}
  return loadAppearances();
}

export function saveAppearances(next) {
  const clean = next && typeof next === "object" ? next : {};
  setShared("hub.space.appearances", clean);
  const full = `${appHome()}/${APPEARANCES_REL}`;
  const dir = `${appHome()}/data/space-icons`;
  const payload = JSON.stringify(clean, null, 2) + "\n";
  exec("sh", ["-c", `mkdir -p "$1" && printf '%s' "$3" > "$2.tmp" && mv -f "$2.tmp" "$2"`, "--", dir, full, payload], { timeout: 5_000 }).catch(() => {});
}

export function setSpaceAppearance(key, entry) {
  const cur = { ...loadAppearances() };
  if (!entry) delete cur[key];
  else cur[key] = entry;
  saveAppearances(cur);
}

export function getSpaceAppearance(key, fallbackKey = null, all = loadAppearances()) {
  return all[key] ?? (fallbackKey ? all[fallbackKey] : null) ?? null;
}

// Auto-detected project icon cache: appearanceKey -> { path, source, at } | { path: null, at }
export function getAutoIcons() {
  return shared("hub.space.autoIcons") ?? {};
}

export function setAutoIcon(key, value) {
  const cur = { ...getAutoIcons() };
  cur[key] = value;
  setShared("hub.space.autoIcons", cur);
}

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function scoreCandidate(relPath) {
  const low = relPath.toLowerCase();
  const base = low.split("/").pop() ?? "";
  const ext = base.includes(".") ? base.split(".").pop() : "";
  const depth = low.split("/").length - 1;
  let score = 0;
  if (ext === "svg") score += 40;
  else if (ext === "png") score += 32;
  else if (ext === "webp") score += 26;
  else if (ext === "ico") score += 20;
  else if (ext === "jpg" || ext === "jpeg") score += 14;
  else return -1;

  if (/^favicon\./.test(base)) score += 60;
  else if (/^apple-touch-icon/.test(base)) score += 52;
  else if (/^(app[-_]?)?icon\./.test(base)) score += 48;
  else if (/^logo\./.test(base)) score += 44;
  else if (/^(brand|mark|emblem|symbol|favicon|icon|logo)/.test(base)) score += 30;
  else if (/(favicon|app[-_]?icon|logo)/.test(base)) score += 18;
  else return -1;

  if (/(banner|wordmark|wide|horizontal|og[-_]|social|cover|hero|screenshot|preview|splash)/.test(base)) score -= 35;
  score -= depth * 6;
  return score;
}

const SCAN_SCRIPT = `
root=$(git rev-parse --show-toplevel 2>/dev/null)
if [ -z "$root" ]; then
  git rev-parse --git-common-dir >/dev/null 2>&1 && { echo BARE; exit; }
  root=$(pwd)
fi
printf 'ROOT\t%s\n' "$root"
for d in "" public static assets src src/assets app web web/public docs docs/public resources icons images img media client/public frontend/public apps/*/public apps/*/src/assets; do
  dir="$root\${d:+/$d}"
  [ -d "$dir" ] || continue
  find "$dir" -maxdepth 2 -type f \\( \
    -iname '*favicon*' -o -iname '*apple-touch-icon*' -o -iname '*logo*' -o -iname '*icon*' -o -iname '*brand*' -o -iname '*mark*' -o -iname '*emblem*' \
  \\) \\( \
    -iname '*.svg' -o -iname '*.png' -o -iname '*.webp' -o -iname '*.jpg' -o -iname '*.jpeg' -o -iname '*.ico' \
  \\) 2>/dev/null
done | sort -u | head -n 60 | while IFS= read -r f; do
  [ -f "$f" ] || continue
  sz=$(stat -c '%Y %s' "$f" 2>/dev/null || stat -f '%m %z' "$f" 2>/dev/null || echo "0 0")
  printf 'FILE\t%s\t%s\n' "$sz" "$f"
done
`;

export async function scanProjectIcons(folder, machine = null) {
  if (!folder) return { root: null, list: [] };
  const scan = (cwd) => exec("sh", ["-c", SCAN_SCRIPT], { cwd, on: machine, timeout: 10_000 }).catch(() => null);
  let r = await scan(folder);
  // A bare hub has no files of its own: a worktree has the project's.
  if (r?.stdout === "BARE\n") {
    const tree = await hubWorktree(folder, machine, { any: true });
    r = tree ? await scan(tree) : null;
  }
  if (!r || r.code !== 0) return { root: folder, list: [] };
  let root = folder;
  const found = [];
  for (const line of (r.stdout ?? "").split("\n")) {
    if (line.startsWith("ROOT\t")) {
      root = normPath(line.slice(5).trim()) || folder;
    } else if (line.startsWith("FILE\t")) {
      const rest = line.slice(5);
      const tab = rest.indexOf("\t");
      if (tab < 0) continue;
      const stamp = rest.slice(0, tab).trim();
      const abs = rest.slice(tab + 1).trim();
      if (!abs) continue;
      const size = Number(stamp.split(/\s+/)[1] || 0);
      if (size <= 0 || size > 4 * 1024 * 1024) continue;
      const rel = abs.startsWith(root + "/") ? abs.slice(root.length + 1) : abs;
      const score = scoreCandidate(rel);
      if (score <= 0) continue;
      found.push({ abs, rel, name: rel.split("/").pop(), stamp, score });
    }
  }
  found.sort((a, b) => b.score - a.score || a.rel.length - b.rel.length || a.rel.localeCompare(b.rel));
  return { root, list: found.slice(0, 18) };
}

// Copy (and convert .ico -> .png via ffmpeg) into ~/.config/herdr-app/data/space-icons/<hash>.<ext>
// so GPUI image() can load it cleanly without triggering mod reloads.
export async function materializeIcon(machine, absPath, stamp = "") {
  if (!absPath) return null;
  const cleanAbs = absPath.trim();
  const extMatch = /\.([a-z0-9]+)$/i.exec(cleanAbs);
  const rawExt = (extMatch?.[1] ?? "").toLowerCase();
  if (!["svg", "png", "webp", "jpg", "jpeg", "ico"].includes(rawExt)) return null;

  let realStamp = stamp;
  if (!realStamp) {
    const st = await exec("sh", ["-c", `stat -c '%Y %s' "$1" 2>/dev/null || stat -f '%m %z' "$1" 2>/dev/null`, "--", cleanAbs], { on: machine, timeout: 5_000 }).catch(() => null);
    if (!st || st.code !== 0 || !st.stdout.trim()) return null;
    realStamp = st.stdout.trim();
  }

  const outExt = rawExt === "ico" ? "png" : rawExt;
  const hash = fnv1a(`${machine ?? "local"}|${cleanAbs}|${realStamp}`);
  const relOut = `data/space-icons/${hash}.${outExt}`;
  const fullOut = `${appHome()}/${relOut}`;

  const exists = await exec("sh", ["-c", `test -s "$1"`, "--", fullOut], { timeout: 3_000 }).catch(() => null);
  if (exists?.code === 0) return relOut;

  const dir = `${appHome()}/data/space-icons`;
  if (machine) {
    const b64 = await exec("sh", ["-c", `base64 "$1" | tr -d '\\n'`, "--", cleanAbs], { on: machine, timeout: 10_000 }).catch(() => null);
    if (!b64 || b64.code !== 0 || !b64.stdout.trim()) return null;
    const script = rawExt === "ico"
      ? `mkdir -p "$1" && tmp="$2.tmp.ico" && printf '%s' "$3" | base64 -d > "$tmp" && ffmpeg -y -loglevel error -i "$tmp" -frames:v 1 "$2.tmp.png" && rm -f "$tmp" && mv -f "$2.tmp.png" "$2"`
      : `mkdir -p "$1" && printf '%s' "$3" | base64 -d > "$2.tmp" && mv -f "$2.tmp" "$2"`;
    const w = await exec("sh", ["-c", script, "--", dir, fullOut, b64.stdout.trim()], { timeout: 10_000 }).catch(() => null);
    return w?.code === 0 ? relOut : null;
  }

  const script = rawExt === "ico"
    ? `mkdir -p "$1" && ffmpeg -y -loglevel error -i "$2" -frames:v 1 "$3.tmp.png" && mv -f "$3.tmp.png" "$3"`
    : `mkdir -p "$1" && cp "$2" "$3.tmp" && mv -f "$3.tmp" "$3"`;
  const r = await exec("sh", ["-c", script, "--", dir, cleanAbs, fullOut], { timeout: 10_000 }).catch(() => null);
  return r?.code === 0 ? relOut : null;
}

let builtinCache = null;
export async function listBuiltinIcons() {
  if (builtinCache) return builtinCache;
  const dir = `${appHome()}/icons`;
  const script = `
for f in "$1"/*.svg; do
  [ -f "$f" ] || continue
  name=$(basename "$f" .svg)
  if grep -qE '#[0-9a-fA-F]{3,6}|rgb\\(|hsl\\(|url\\(#' "$f"; then
    printf '0\t%s\n' "$name"
  else
    printf '1\t%s\n' "$name"
  fi
done | sort -t'\t' -k2,2
`;
  const r = await exec("sh", ["-c", script, "--", dir], { timeout: 5_000 }).catch(() => null);
  if (!r || r.code !== 0) return [];
  builtinCache = (r.stdout ?? "")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [tintFlag, name] = line.split("\t");
      return { name, tint: tintFlag === "1" };
    })
    .filter((x) => x.name);
  return builtinCache;
}

export const CURATED_EMOJIS = [
  "❄️", "🚀", "⚡", "🔥", "📦", "🛠️", "🌐", "🧠",
  "🤖", "🎨", "📱", "🔒", "🧪", "📊", "📝", "🏠",
  "☁️", "🐳", "🦀", "🐍", "💎", "🎯", "🌿", "🎮",
  "⚙️", "🧩", "📡", "🗄️", "🔍", "✨", "🏗️", "🦊",
];

// Render a space's avatar/icon mark at `size` px, consistently across expanded rows,
// collapsed rail, sleeping pinned spaces, and the customization dialog.
export function renderSpaceMark({ name, color, appearance, autoIconPath, size = 18, radius = 5, fontSize = 10.5, dimOpacity = 1, t }) {
  const mode = appearance?.mode ?? "auto";
  const effectiveColor = appearance?.color ?? color ?? "ansi6";
  const fill = resolveColor(effectiveColor, t);

  const renderTile = (tileSpec, content, hasImage = true) => {
    const noTile = tileSpec === "none";
    const bg = noTile ? null : resolveColor(tileSpec ?? "#ffffff", t);
    return h_flex()
      .size(size)
      .flex_none()
      .rounded(radius)
      .overflow_hidden()
      .items_center()
      .justify_center()
      .when(dimOpacity < 1, (el) => el.opacity(dimOpacity))
      .when(!noTile && Boolean(bg), (el) => el.bg(bg))
      .child(content(Math.max(10, Math.round(size * (noTile && hasImage ? 0.82 : 0.82))), bg));
  };

  if (mode === "builtin" && appearance?.icon) {
    const tile = appearance.tile ?? "none";
    const isMono = Boolean(appearance.tint);
    return renderTile(tile, (inner, bg) => {
      const iconPath = `icons/${appearance.icon}.svg`;
      const svgSize = Math.max(10, Math.round(size * 0.72));
      if (isMono) {
        const fg = tile === "none" ? (t?.foreground ?? "#ffffff") : (isDarkHex(bg) ? "#ffffff" : "#111318");
        return svg(iconPath).size(svgSize).flex_none().text_color(fg);
      }
      return image(iconPath).w(svgSize).h(svgSize).flex_none();
    });
  }

  const filePath = mode === "file"
    ? appearance?.path
    : mode === "auto"
      ? autoIconPath
      : null;

  if (filePath) {
    const tile = appearance?.tile ?? "#ffffff";
    return renderTile(tile, (inner) => image(filePath).w(inner).h(inner).flex_none());
  }

  // Letter or custom emoji/text mode
  const rawText = mode === "letter" && appearance?.text ? appearance.text.trim() : "";
  const glyph = rawText ? (EMOJI.exec(rawText)?.[0] ?? [...rawText].slice(0, 2).join("")) : spaceAvatar(name);
  const isEmoji = EMOJI.test(glyph);
  const adjustedFont = isEmoji
    ? Math.max(fontSize, Math.round(size * 0.62))
    : glyph.length >= 2
      ? Math.max(8, fontSize - 1.5)
      : fontSize;
  return h_flex()
    .size(size)
    .flex_none()
    .rounded(radius)
    .bg(fill)
    .when(dimOpacity < 1, (el) => el.opacity(dimOpacity))
    .items_center()
    .justify_center()
    .text_size(adjustedFont)
    .font_bold()
    .text_color("#ffffff")
    .child(glyph);
}
