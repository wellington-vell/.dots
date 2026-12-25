// "fs/promises" as the mods import it: the real one, counting what is under way, so that flush() can
// wait for it however busy the machine is.
import * as fs from "node:fs/promises";

let open = 0;
export const reading = () => open > 0;

const counted = (fn) => async (...args) => {
  open++;
  try { return await fn(...args); } finally { open--; }
};
export const mkdir = counted(fs.mkdir), readdir = counted(fs.readdir), readFile = counted(fs.readFile), stat = counted(fs.stat);
export const unlink = counted(fs.unlink), writeFile = counted(fs.writeFile);
