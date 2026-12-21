// Small helpers shared by the rich viewers and their libs.
import { exec } from "herdr";

export const openExternal = (url) => url && exec("xdg-open", [url]);

export function isLightHex(hex) {
  const m = String(hex || "").match(/^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i);
  if (!m) return false;
  const r = parseInt(m[1], 16), g = parseInt(m[2], 16), b = parseInt(m[3], 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) > 150;
}

export function cleanImageLabel(alt, headerLabel, url) {
  const a = String(alt || "").trim();
  const h = String(headerLabel || "").trim();
  const genericAlt = !a || /^(image|screenshot|img|capture|foto|photo|screen\s*shot.*)$/i.test(a);
  if (h && genericAlt) return h;
  if (h && a && h.toLowerCase() !== a.toLowerCase()) return `${h} — ${a}`;
  if (a) return a;
  if (h) return h;
  const raw = String(url || "").split("?")[0].split("/").pop() || "";
  if (!raw || raw.length > 44) return "";
  try { return decodeURIComponent(raw); } catch { return raw; }
}

export function ago(isoOrMs) {
  const ms = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs || "");
  if (!ms) return "";
  const m = Math.floor((Date.now() - ms) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  if (m < 1440) return `${Math.floor(m / 60)}h ago`;
  return `${Math.floor(m / 1440)}d ago`;
}

export function fmtDur(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60), r = s % 60;
  return `${m}:${String(r).padStart(2, "0")}`;
}

// A 128-bit-ish content hash for cache file names.
export function hashStr(str) {
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}
