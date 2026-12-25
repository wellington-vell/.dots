// "fs/promises" as the mods import it: the real one, counting what is under way, so that flush() can
// wait for it however busy the machine is.
import * as fs from "node:fs/promises";

let open = 0;
export const reading = () => open > 0;

const counted = (name) => async (...args) => {
  open++;
  try { return await fs[name](...args); } finally { open--; }
};
export const mkdir = counted("mkdir"), readdir = counted("readdir"), readFile = counted("readFile"), stat = counted("stat");
export const unlink = counted("unlink"), writeFile = counted("writeFile");
