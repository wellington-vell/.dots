// This machine's own configuration, kept in a repository named .dots.
import { home, spaces } from "herdr";
import { openTabOrSpace } from "./launch.js";

const norm = (s) => String(s || "").replace(/\/+$/, "");

// Whether a folder or an "owner/name" is that repository.
export const isDotsRepo = (path) => /(?:^|\/)\.dots$/i.test(norm(path));

// Opens a tab that pulls and rebuilds this machine's configuration, in its own space when there is one.
export function rebuildNixos(repo, space) {
  const folder = norm(repo) || `${norm(home())}/.dots`;
  space ??= spaces().find((s) => !s.machine && (norm(s.folder) === folder || s.name === ".dots"))?.id;
  openTabOrSpace({
    space,
    spaceName: ".dots",
    machine: "",
    name: "NixOS Rebuild",
    folder,
    argv: [
      "bash",
      "-c",
      'printf "\\033[1;36m==> Pulling & rebuilding NixOS (.#$(hostname))...\\033[0m\\n" && git pull --ff-only && sudo nixos-rebuild switch --flake ".#$(hostname)"',
    ],
  });
}
