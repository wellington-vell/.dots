#!/usr/bin/env python3
"""herdr-sync: deploy this feature's config/ into ~/.config/herdr-app.

config/ mirrors the Herdr app home one to one. Shared JavaScript lives in lib/
and a mod opts into it with a symlink under its own lib/ folder, because
Herdr's loader only accepts real files inside the mod. This tool (and
home.nix, with the same rule) follows those links and writes real copies.

  herdr-sync             lint, copy what changed, remove what this tool deployed before and is gone
  herdr-sync --check     also run `herdr-app check` on every mod that changed
  herdr-sync --lint      lint only (what the NixOS build runs)

Naming: a mod is <domain>-<role> (github-panel, tab-bar, file-view). The role
suffix keeps personal mods clear of the ones Herdr ships (agents, tabs, pane).
"""

import argparse
import json
import os
import posixpath
import re
import shutil
import subprocess
import sys
from pathlib import Path

MANIFEST = ".herdr-sync.json"
PLACEHOLDER = "// @generated-placeholder"
MOD_NAME = re.compile(r"^[a-z][a-z0-9]*(-[a-z0-9]+)+$")
# Files the app writes into every mod folder.
APP_WRITTEN = re.compile(r"^(jsconfig\.json|.*\.d\.ts)$")

# Shipped with Herdr 0.1.21. The live installed.json is read on top when present.
SHIPPED_MODS = set(
    "agents changes confirm files help machine-add menu new-menu pane peek picker prompt "
    "sheet-pane sheet-side sheet-tabs spaces tabs terminals-bar terminals-pane toast win98 "
    "workspace-chrome workspace-status worktree".split()
)
SHIPPED_LAYOUTS = {"main", "terminals", "win98"}
# First segment of app commands: a mod with one of these names would shadow them in keys.json.
APP_NAMESPACES = {"space", "tab", "pane", "terminal", "agent", "layout", "app", "mod", "overlay", "window"}

IMPORT = re.compile(r"""(?:\bfrom|\bimport)\s*\(?\s*["'](\.{1,2}/[^"']+)["']""")
ASSET = re.compile(r"""["'`]((?:mods|assets|layouts)/[A-Za-z0-9_./-]+\.(?:svg|png|jpe?g|webp|gif|ttf|otf))["'`]""")
MOD_REF = re.compile(r"""(?:\bmod:\s*|\.mod\s*[!=]==?\s*)["']([a-z0-9-]+)["']""")
COMMAND_REF = re.compile(r"""(?:\b(?:run|keyFor)\(\s*|\baction\s*(?::|[!=]==?)\s*)["'`]([a-z0-9-]+)\.""")


def parse_generated(value):
    out = {}
    for pair in filter(None, re.split(r"[\n:]", value or "")):
        name, _, path = pair.partition("=")
        out[name] = Path(path)
    return out


def plan(src, generated):
    """config/ with links followed: {relative path: source file}, plus placeholders left out."""
    root = src / "config"
    files, skipped, errors = {}, set(), []
    for dirpath, dirnames, filenames in os.walk(root, followlinks=True):
        dirnames.sort()
        for name in sorted(filenames):
            path = Path(dirpath) / name
            rel = path.relative_to(root).as_posix()
            if not path.exists():
                errors.append(f"config/{rel}: dangling link")
                continue
            if src.resolve() not in path.resolve().parents:
                errors.append(f"config/{rel}: link leaves {src}")
                continue
            lib = re.match(r"mods/[^/]+/lib/(.+)$", rel)
            with open(path, "rb") as f:
                placeholder = f.read(len(PLACEHOLDER)) == PLACEHOLDER.encode()
            if placeholder:
                if lib and lib.group(1) in generated:
                    path = generated[lib.group(1)]
                else:
                    skipped.add(rel)
                    continue
            files[rel] = path
    return files, skipped, errors


def shipped_mods(dst):
    names = set(SHIPPED_MODS)
    try:
        names |= {k for k in json.loads((dst / "installed.json").read_text()) if not k.startswith("layout:")}
    except (OSError, ValueError):
        pass
    return names


def lint(src, files, skipped, generated, shipped):
    errors = []
    mods = sorted({rel.split("/")[1] for rel in files if rel.startswith("mods/")})
    layouts = {Path(rel).stem for rel in files if rel.startswith("layouts/") and rel.endswith(".json")}
    known_mods = set(mods) | shipped

    def source(rel):
        try:
            return "herdr/" + files[rel].resolve().relative_to(src.resolve()).as_posix()
        except ValueError:
            return rel

    def check_mod(name, where):
        if name not in known_mods:
            errors.append(f"{where}: unknown mod `{name}`")

    def check_command(command, where):
        ns = command.split(".", 1)[0]
        if "." not in command or (ns not in APP_NAMESPACES and ns not in known_mods):
            errors.append(f"{where}: `{command}` is neither an app command nor a known mod's")

    for name in mods:
        where = f"config/mods/{name}"
        if not MOD_NAME.match(name):
            errors.append(f"{where}: name must be <domain>-<role> in kebab-case")
        if name in shipped or name.startswith("frame-") or name in APP_NAMESPACES:
            errors.append(f"{where}: name is taken by Herdr")
        if f"mods/{name}/mod.json" not in files:
            errors.append(f"{where}: no mod.json")
        if not any(f"mods/{name}/{entry}" in files for entry in ("main.js", "link.js")):
            errors.append(f"{where}: no main.js or link.js")

    if generated:
        for rel in sorted(skipped):
            errors.append(f"config/{rel}: generated placeholder with no source (home.nix `generated`)")

    for rel, path in sorted(files.items()):
        if rel.endswith(".json"):
            try:
                data = json.loads(path.read_text())
            except ValueError as e:
                errors.append(f"{source(rel)}: {e}")
                continue
            if rel.startswith("layouts/"):
                def walk(node):
                    if isinstance(node, dict):
                        for key, value in node.items():
                            if isinstance(value, str) and (
                                key in ("mod", "terminal_menu", "toast") or (key == "header" and value != "tabs")
                            ):
                                check_mod(value, source(rel))
                            elif key == "link_handlers" and isinstance(value, list):
                                for name in value:
                                    check_mod(name, source(rel))
                            elif key == "preview" and isinstance(value, str):
                                owner = value.split("/")[1] if value.startswith("mods/") else None
                                if owner and owner not in mods:
                                    check_mod(owner, source(rel))
                                elif value not in files:
                                    errors.append(f"{source(rel)}: preview `{value}` does not exist")
                            else:
                                walk(value)
                    elif isinstance(node, list):
                        for item in node:
                            walk(item)
                walk(data)
            elif rel == "keys.json":
                for section, binds in data.items():
                    kind, _, name = section.partition(":")
                    if kind == "mod":
                        check_mod(name, f"keys.json [{section}]")
                    elif kind == "layout" and name not in layouts | SHIPPED_LAYOUTS:
                        errors.append(f"keys.json [{section}]: unknown layout")
                    for key, action in binds.items():
                        where = f"keys.json [{section}] {key}"
                        if isinstance(action, dict):
                            action = action.get("command", "")
                        if action == "terminal" or action.startswith("send:"):
                            continue
                        command, _, arg = action.partition(":")
                        check_command(command, where)
                        if command == "mod.open" and arg:
                            check_mod(arg, where)
        elif rel.endswith(".js") and rel.startswith("mods/"):
            mod = rel.split("/")[1]
            in_lib = rel.startswith(f"mods/{mod}/lib/")
            text = path.read_text()
            for spec in IMPORT.findall(text):
                target = posixpath.normpath(posixpath.join(posixpath.dirname(rel), spec))
                if not target.startswith(f"mods/{mod}/"):
                    errors.append(f"{source(rel)}: import `{spec}` leaves the mod; link it under {mod}/lib/")
                elif target not in files and target not in skipped:
                    errors.append(f"{source(rel)}: import `{spec}` does not resolve in mods/{mod}/ (missing lib link?)")
            for asset in ASSET.findall(text):
                owner = asset.split("/")[1] if asset.startswith("mods/") else None
                if owner and owner not in mods:
                    check_mod(owner, source(rel))
                elif asset not in files:
                    errors.append(f"{source(rel)}: `{asset}` does not exist")
                elif owner and (owner != mod or in_lib):
                    errors.append(f"{source(rel)}: `{asset}` belongs to another mod; shared assets go in config/assets/")
            for name in MOD_REF.findall(text):
                check_mod(name, source(rel))
            for ns in COMMAND_REF.findall(text):
                check_command(ns + ".", source(rel))

    def imported(mod):
        """Every file of the mod that its own files need, one lib through another included."""
        todo = [rel for rel in files if rel.startswith(f"mods/{mod}/") and "/lib/" not in rel and rel.endswith(".js")]
        seen = set()
        while todo:
            rel = todo.pop()
            if rel in seen or rel not in files:
                continue
            seen.add(rel)
            todo += [posixpath.normpath(posixpath.join(posixpath.dirname(rel), spec)) for spec in IMPORT.findall(files[rel].read_text())]
        return seen

    for mod in mods:
        base = src / "config" / "mods" / mod / "lib"
        if not base.is_dir():
            continue
        used = {rel.split("/")[3] for rel in imported(mod) if rel.startswith(f"mods/{mod}/lib/")}
        for link in sorted(base.iterdir()):
            if not link.is_symlink() or link.resolve() != (src / "lib" / link.name).resolve():
                errors.append(f"config/mods/{mod}/lib/{link.name}: must be a link to herdr/lib/{link.name}")
            if link.name not in used:
                errors.append(f"config/mods/{mod}/lib/{link.name}: linked but never imported")
    return sorted(set(errors))


def deploy(files, skipped, dst):
    try:
        old = set(json.loads((dst / MANIFEST).read_text())["files"])
    except (OSError, ValueError, KeyError):
        old = set()
    changed = []
    # Mods and assets land before the layouts and keys that name them.
    for rel, path in sorted(files.items(), key=lambda item: (not item[0].startswith(("mods/", "assets/")), item[0])):
        target, data = dst / rel, path.read_bytes()
        if target.is_file() and not target.is_symlink() and target.read_bytes() == data:
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        # Hidden temp name: Herdr's hot reload ignores dotfiles, and the rename is atomic.
        tmp = target.with_name(f".{target.name}.herdr-sync")
        tmp.write_bytes(data)
        tmp.chmod(0o644)
        os.replace(tmp, target)
        print(f"updated: {rel}")
        changed.append(rel)

    keep = set(files) | skipped
    removed = sorted(old - keep)
    for rel in removed:
        target = dst / rel
        if target.is_file() or target.is_symlink():
            target.unlink()
            print(f"removed: {rel}")
    live_mods = {rel.split("/")[1] for rel in keep if rel.startswith("mods/")}
    shipped = shipped_mods(dst)
    for directory in sorted({(dst / rel).parent for rel in removed}, key=lambda p: -len(p.parts)):
        while directory != dst and directory.is_dir():
            rest = list(directory.iterdir())
            mod_root = directory.parent == dst / "mods"
            gone = mod_root and directory.name not in live_mods and directory.name not in shipped
            if rest and not (gone and all(p.is_file() and APP_WRITTEN.match(p.name) for p in rest)):
                break
            shutil.rmtree(directory)
            print(f"removed: {directory.relative_to(dst)}/")
            directory = directory.parent

    (dst / MANIFEST).write_text(json.dumps({"files": sorted(keep)}, indent=1) + "\n")
    return changed, removed


def main():
    home = Path.home()
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--src", type=Path, default=Path(os.environ.get("HERDR_DOTS_DIR") or home / ".dots/modules/features/herdr"))
    ap.add_argument("--dst", type=Path, default=Path(os.environ.get("HERDR_APP_HOME") or home / ".config/herdr-app"))
    ap.add_argument("--lint", action="store_true", help="lint only, write nothing")
    ap.add_argument("--check", action="store_true", help="run `herdr-app check` on mods that changed")
    ap.add_argument("--check-all", action="store_true", help="run `herdr-app check` on every mod")
    args = ap.parse_args()

    if not (args.src / "config").is_dir():
        sys.exit(f"herdr-sync: no config/ under {args.src}")
    generated = parse_generated(os.environ.get("HERDR_GENERATED"))
    files, skipped, errors = plan(args.src, generated)
    errors += lint(args.src, files, skipped, generated, shipped_mods(args.dst))
    for error in errors:
        print(f"error: {error}", file=sys.stderr)
    if errors:
        sys.exit(f"herdr-sync: {len(errors)} problem(s), nothing written")
    if args.lint:
        print(f"herdr-sync: lint ok ({len(files)} files)")
        return

    for rel in sorted(skipped):
        print(f"skipped: {rel} (generated by Nix; left as deployed)")
    changed, removed = deploy(files, skipped, args.dst)
    if changed or removed:
        print(f"herdr-sync: {len(changed)} updated, {len(removed)} removed -> {args.dst}")
    else:
        print("herdr-sync: already up to date")

    every = sorted({rel.split("/")[1] for rel in files if rel.startswith("mods/")})
    touched = sorted({rel.split("/")[1] for rel in changed if rel.startswith("mods/")})
    failed = []
    for mod in every if args.check_all else touched if args.check else []:
        run = subprocess.run(
            ["herdr-app", "check", str(args.dst / "mods" / mod)],
            env={**os.environ, "HERDR_APP_HOME": str(args.dst)},
            capture_output=True,
            text=True,
        )
        output = run.stdout + run.stderr
        ok = run.returncode == 0 and "check passed" in output
        print(f"check {'ok  ' if ok else 'FAIL'} {mod}")
        if not ok:
            failed.append(mod)
            print("\n".join(line for line in output.splitlines() if "zbus" not in line and line.strip()), file=sys.stderr)
    if failed:
        sys.exit(f"herdr-sync: check failed for {', '.join(failed)}")


if __name__ == "__main__":
    main()
