// node --import ./tests/support/register.js: Herdr's built-in modules become the fakes.
import { registerHooks } from "node:module";

const FAKES = { herdr: "./fake-herdr.js", "gpui-kit": "./fake-gpui.js", "gpui-base": "./fake-gpui.js" };
registerHooks({
  resolve: (name, context, next) => (FAKES[name] ? { url: new URL(FAKES[name], import.meta.url).href, format: "module", shortCircuit: true } : next(name, context)),
  load: (url, context, next) => next(url, url.startsWith("file:") && url.endsWith(".js") ? { ...context, format: "module" } : context),
});
