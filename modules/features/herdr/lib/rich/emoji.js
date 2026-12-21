// GitHub's `:alias:` emoji. The table is ./emoji-data.js, which Nix generates from
// github/gemoji; the copy in the repo is a placeholder.
import { GITHUB_EMOJI_ALIASES } from "./emoji-data.js";

let emojiMap = null;
const EMOJI_ALIAS_RE = /:([a-z\d_+-]+)(?=:)/g;

function getEmojiMap() {
  if (!emojiMap) {
    emojiMap = new Map();
    for (const line of GITHUB_EMOJI_ALIASES.trim().split("\n")) {
      const sp = line.indexOf(" ");
      if (sp > 0) emojiMap.set(line.slice(0, sp), line.slice(sp + 1));
    }
  }
  return emojiMap;
}

// Expands GitHub :alias: emoji shortcodes in prose text; each colon closes one alias only.
export function expandGithubEmojiAliases(text) {
  const s = String(text || "");
  if (!s.includes(":")) return s;
  const map = getEmojiMap();
  let out = "";
  let pos = 0;
  let end = 0;
  for (const m of s.matchAll(EMOJI_ALIAS_RE)) {
    const emoji = map.get(m[1]);
    if (emoji === undefined || m.index < end) continue;
    out += s.slice(pos, m.index) + emoji;
    end = m.index + m[0].length + 1;
    pos = end;
  }
  return pos === 0 ? s : out + s.slice(pos);
}
