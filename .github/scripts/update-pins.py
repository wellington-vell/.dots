#!/usr/bin/env python3
"""Check and bump pinned upstream releases in this NixOS dotfiles repo.

Updates:
  - claude-code     (modules/features/agents.nix)
  - antigravity-cli (modules/features/agents.nix)
  - grok-build      (modules/features/agents.nix)
  - herdr-core      (modules/features/herdr/default.nix)
  - herdr-app       (modules/features/herdr/default.nix)
"""

from __future__ import annotations

import argparse
import base64
import json
import re
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
AGENTS_NIX = ROOT / "modules/features/agents.nix"
HERDR_NIX = ROOT / "modules/features/herdr/default.nix"

ALL_TARGETS = [
    "claude-code",
    "antigravity-cli",
    "grok-build",
    "herdr-core",
    "herdr-app",
]

GROUPS = {
    "all": ALL_TARGETS,
    "agents": ["claude-code", "antigravity-cli", "grok-build"],
    "herdr": ["herdr-core", "herdr-app"],
}

TIMEOUT = 20


def fetch_text(url: str) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": "dots-pin-updater/1.0"})
    with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
        return resp.read().decode("utf-8").strip()


def fetch_json(url: str) -> dict:
    return json.loads(fetch_text(url))


def hex_to_sri(algo: str, hex_digest: str) -> str:
    digest = hex_digest.strip().lower()
    raw = bytes.fromhex(digest)
    return f"{algo}-{base64.b64encode(raw).decode('ascii')}"


def replace_block(text: str, pattern: str, updater) -> tuple[str, dict | None]:
    match = re.search(pattern, text, re.DOTALL)
    if not match:
        raise RuntimeError(f"Could not find expected Nix block matching {pattern!r}")
    replacement, info = updater(match)
    if info is None:
        return text, None
    updated = text[: match.start()] + replacement + text[match.end() :]
    return updated, info


def update_claude_code(text: str) -> tuple[str, dict | None]:
    latest = fetch_text("https://downloads.claude.ai/claude-code-releases/latest")
    manifest = fetch_json(
        f"https://downloads.claude.ai/claude-code-releases/{latest}/manifest.zst.json"
    )
    checksum = manifest["platforms"]["linux-x64"]["checksum"].strip().lower()
    if not re.fullmatch(r"[0-9a-f]{64}", checksum):
        raise RuntimeError(f"Unexpected claude-code checksum: {checksum!r}")

    pattern = (
        r'(claudeCode\s*=\s*unstable\.claude-code\.override\s*\{.*?'
        r'version\s*=\s*")([^"]+)(";.*?'
        r'checksum\s*=\s*")([0-9a-fA-F]{64})(";)'
    )

    def apply(m: re.Match[str]):
        old_ver, old_sum = m.group(2), m.group(4)
        if old_ver == latest and old_sum.lower() == checksum:
            return m.group(0), None
        new_block = f"{m.group(1)}{latest}{m.group(3)}{checksum}{m.group(5)}"
        return new_block, {
            "name": "claude-code",
            "file": "modules/features/agents.nix",
            "old": old_ver,
            "new": latest,
        }

    return replace_block(text, pattern, apply)


def update_grok_build(text: str) -> tuple[str, dict | None]:
    latest = fetch_text("https://x.ai/cli/unified/latest")
    sha_line = fetch_text(
        f"https://x.ai/cli/unified/agent-host-{latest}-linux-x86_64.sha256"
    )
    hex_hash = sha_line.split()[0].strip().lower()
    if not re.fullmatch(r"[0-9a-f]{64}", hex_hash):
        raise RuntimeError(f"Unexpected grok-build sha256: {sha_line!r}")
    sri = hex_to_sri("sha256", hex_hash)

    pattern = (
        r'(grokBuild\s*=\s*unstable\.grok-build\.overrideAttrs\s*\(.*?'
        r'version\s*=\s*")([^"]+)(";.*?'
        r'hash\s*=\s*")([^"]+)(";)'
    )

    def apply(m: re.Match[str]):
        old_ver, old_hash = m.group(2), m.group(4)
        if old_ver == latest and old_hash == sri:
            return m.group(0), None
        new_block = f"{m.group(1)}{latest}{m.group(3)}{sri}{m.group(5)}"
        return new_block, {
            "name": "grok-build",
            "file": "modules/features/agents.nix",
            "old": old_ver,
            "new": latest,
        }

    return replace_block(text, pattern, apply)


def update_antigravity_cli(text: str) -> tuple[str, dict | None]:
    manifest = fetch_json(
        "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json"
    )
    latest = str(manifest["version"]).strip()
    url = str(manifest["url"]).strip()
    sha512 = str(manifest["sha512"]).strip().lower()
    if not re.fullmatch(r"[0-9a-f]{128}", sha512):
        raise RuntimeError(f"Unexpected antigravity-cli sha512: {sha512!r}")
    sri = hex_to_sri("sha512", sha512)

    pattern = (
        r'(antigravityCli\s*=\s*unstable\.antigravity-cli\.overrideAttrs\s*\(.*?'
        r'version\s*=\s*")([^"]+)(";.*?'
        r'url\s*=\s*")([^"]+)(";.*?'
        r'hash\s*=\s*")([^"]+)(";)'
    )

    def apply(m: re.Match[str]):
        old_ver, old_url = m.group(2), m.group(4)
        if old_ver == latest and old_url == url:
            return m.group(0), None
        new_block = (
            f"{m.group(1)}{latest}{m.group(3)}{url}{m.group(5)}{sri}{m.group(7)}"
        )
        return new_block, {
            "name": "antigravity-cli",
            "file": "modules/features/agents.nix",
            "old": old_ver,
            "new": latest,
        }

    return replace_block(text, pattern, apply)


def update_herdr_pkg(
    text: str, *, attr: str, pkg_name: str, endpoint: str
) -> tuple[str, dict | None]:
    manifest = fetch_json(endpoint)
    latest = str(manifest["version"]).strip()
    hex_hash = str(manifest["targets"]["linux-x86_64"]["sha256"]).strip().lower()
    if not re.fullmatch(r"[0-9a-f]{64}", hex_hash):
        raise RuntimeError(f"Unexpected {pkg_name} sha256: {hex_hash!r}")
    sri = hex_to_sri("sha256", hex_hash)
    notes = str(manifest.get("notes") or "").strip()

    pattern = (
        rf'({attr}\s*=\s*pkgs\.stdenv(?:NoCC)?\.mkDerivation\s+rec\s*\{{.*?'
        r'version\s*=\s*")([^"]+)(";.*?'
        r'hash\s*=\s*")([^"]+)(";)'
    )

    def apply(m: re.Match[str]):
        old_ver, old_hash = m.group(2), m.group(4)
        if old_ver == latest and old_hash == sri:
            return m.group(0), None
        new_block = f"{m.group(1)}{latest}{m.group(3)}{sri}{m.group(5)}"
        info = {
            "name": pkg_name,
            "file": "modules/features/herdr/default.nix",
            "old": old_ver,
            "new": latest,
        }
        if notes:
            info["notes"] = notes
        return new_block, info

    return replace_block(text, pattern, apply)


def resolve_targets(spec: str) -> list[str]:
    selected: list[str] = []
    for raw in spec.split(","):
        tok = raw.strip().lower()
        if not tok:
            continue
        if tok in GROUPS:
            items = GROUPS[tok]
        elif tok in ALL_TARGETS:
            items = [tok]
        else:
            raise SystemExit(
                f"Unknown target {tok!r}. Expected one of: {', '.join([*GROUPS, *ALL_TARGETS])}"
            )
        for item in items:
            if item not in selected:
                selected.append(item)
    return selected or list(ALL_TARGETS)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--only",
        default="all",
        help="Comma-separated targets or groups (all, agents, herdr, claude-code, antigravity-cli, grok-build, herdr-core, herdr-app)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Report available updates without modifying files",
    )
    parser.add_argument(
        "--summary-json",
        type=Path,
        help="Write structured change/error summary JSON to this path",
    )
    args = parser.parse_args()
    targets = resolve_targets(args.only)

    updaters = {
        "claude-code": (AGENTS_NIX, update_claude_code),
        "antigravity-cli": (AGENTS_NIX, update_antigravity_cli),
        "grok-build": (AGENTS_NIX, update_grok_build),
        "herdr-core": (
            HERDR_NIX,
            lambda t: update_herdr_pkg(
                t,
                attr="herdrCore",
                pkg_name="herdr-core",
                endpoint="https://releases.herdr.dev/core/latest.json",
            ),
        ),
        "herdr-app": (
            HERDR_NIX,
            lambda t: update_herdr_pkg(
                t,
                attr="herdrApp",
                pkg_name="herdr-app",
                endpoint="https://releases.herdr.dev/app/latest.json",
            ),
        ),
    }

    buffers: dict[Path, str] = {}
    changes: list[dict] = []
    errors: list[dict] = []

    for name in targets:
        path, fn = updaters[name]
        if path not in buffers:
            buffers[path] = path.read_text(encoding="utf-8")
        try:
            new_text, info = fn(buffers[path])
        except Exception as exc:
            msg = f"{type(exc).__name__}: {exc}"
            errors.append({"name": name, "error": msg})
            print(f"error   {name}: {msg}", file=sys.stderr)
            continue
        if info is None:
            print(f"current {name}")
        else:
            buffers[path] = new_text
            changes.append(info)
            print(f"bump    {name}: {info['old']} -> {info['new']}")

    if not args.dry_run and changes:
        changed_files = {ROOT / c["file"] for c in changes}
        for path in sorted(changed_files):
            path.write_text(buffers[path], encoding="utf-8")

    if args.summary_json:
        args.summary_json.parent.mkdir(parents=True, exist_ok=True)
        args.summary_json.write_text(
            json.dumps({"changes": changes, "errors": errors}, indent=2) + "\n",
            encoding="utf-8",
        )

    if errors and not changes:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
