// Opens images full screen (mod image-lightbox): one, or two side by side. Each is { kind, url, relPath,
// absPath, width, height, alt, label }; `gallery` is what can be switched to.
import { openOverlay } from "herdr";

export function openLightbox({ items, gallery = items, contextTitle = "" }) {
  openOverlay({ mod: "image-lightbox", kind: "dialog", frame: "none", width: 1, height: 1, props: { items, gallery, contextTitle } });
}
