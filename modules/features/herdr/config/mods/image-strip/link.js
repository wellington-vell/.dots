// Terminal link handler: Ctrl-clicking a local image path opens it in Herdr's full-screen Lightbox.
import { openLightbox } from "./lib/rich/lightbox.js";
import { IMG_EXT_RE, resolveLocalPath, cacheLocalImage } from "./cache.js";

export async function handleLink(click) {
  if (click?.link?.kind !== "file") return "pass";
  if (click?.source?.machine) return "pass";

  const candidate = click.link.path || click.link.raw;
  if (!candidate || !IMG_EXT_RE.test(String(candidate))) return "pass";

  const abs = resolveLocalPath(candidate, click.source?.cwd);
  if (!abs) return "pass";

  const entry = await cacheLocalImage(abs);
  if (!entry) return "pass";

  openLightbox({ items: [entry], contextTitle: abs });
  return "handled";
}
