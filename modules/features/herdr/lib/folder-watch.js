// A panel that follows a folder keeps a `context` for the place it shows, and refreshes when
// the folder changes, every ten seconds, and when the window comes back.
import { watchFolder, window } from "herdr";
import { panelHidden } from "./layout-feed.js";

// Whether it is time to refresh. `view` has context, loading and, when it runs commands, busy.
// With `panel`, its id in the layout, it waits while that panel is hidden and catches up once shown.
export function refreshDue(view) {
  const active = window()?.active !== false, context = view.context;
  const refocused = active && view.windowActive === false;
  view.windowActive = active;
  if (!context) return false;
  if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
  if (!active || view.loading || view.busy) return false;
  const now = Date.now();
  const due = context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt;
  return Boolean(due) && !(view.panel && panelHidden(view.panel));
}

// Marks the context dirty when something under `root` changes (local folders only).
export function watchRoot(view, root, context, cx) {
  if (context.on || context.watch?.root === root) return;
  context.watch?.pending?.cancel();
  const watch = { root };
  context.watch = watch;
  cx.spawn(async (cx) => {
    try {
      while (view.context === context && context.watch === watch) {
        watch.pending = watchFolder(root);
        const paths = await watch.pending;
        if (paths.length && context.watch === watch && view.current(context)) {
          context.dirtyAt = Date.now() + 1;
          view.refreshIfDue(cx);
        }
      }
    } catch {
      if (context.watch === watch) context.watch = null;
    }
  });
}
