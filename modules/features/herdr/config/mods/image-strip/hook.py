#!/usr/bin/env python3
"""Antigravity CLI (agy) PostToolUse hook for Herdr's image-strip mod.

When agy reads an image file (read_file / view_file) inside Herdr, caches a
copy under $HERDR_APP_HOME/data/image-strip/thumbs/ and records the event in
$HERDR_APP_HOME/data/image-strip/events.json so Herdr renders crisp inline
thumbnails for the active terminal.

Always prints `{}` and exits 0 so hook errors never disrupt agy tool calls.
"""

import fcntl
import hashlib
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import time
from pathlib import Path

NATIVE_EXTS = {"png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg"}
CONVERT_EXTS = {"avif", "heic", "heif", "tif", "tiff", "tga", "jxl"}
ALL_EXTS = NATIVE_EXTS | CONVERT_EXTS
MAX_BYTES = 50 * 1024 * 1024
MAX_PER_TERMINAL = 24
MAX_THUMBS = 96


def parse_dimensions(data: bytes, ext: str) -> tuple[int, int]:
    if not data:
        return 0, 0
    if ext == "svg":
        text = data[:8192].decode("utf-8", errors="ignore")
        vb = re.search(
            r'viewBox\s*=\s*["\']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)\s*["\']',
            text,
            re.I,
        )
        wm = re.search(r'<svg\b[^>]*\bwidth\s*=\s*["\']\s*([\d.]+)', text, re.I)
        hm = re.search(r'<svg\b[^>]*\bheight\s*=\s*["\']\s*([\d.]+)', text, re.I)
        w = int(float(wm.group(1))) if wm else (int(float(vb.group(1))) if vb else 0)
        h = int(float(hm.group(1))) if hm else (int(float(vb.group(2))) if vb else 0)
        return w, h
    if len(data) >= 24 and data[:4] == b"\x89PNG":
        return struct.unpack(">II", data[16:24])
    if len(data) >= 10 and data[:4] == b"GIF8":
        return struct.unpack("<HH", data[6:10])
    if len(data) >= 26 and data[:2] == b"BM":
        w, h = struct.unpack("<ii", data[18:26])
        return abs(w), abs(h)
    if len(data) >= 30 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        tag = data[12:16]
        if tag == b"VP8 ":
            w, h = struct.unpack("<HH", data[26:30])
            return w & 0x3FFF, h & 0x3FFF
        if tag == b"VP8L" and len(data) >= 25:
            b0, b1, b2, b3 = data[21:25]
            return 1 + (((b1 & 0x3F) << 8) | b0), 1 + (
                ((b3 & 0x0F) << 10) | (b2 << 2) | ((b1 & 0xC0) >> 6)
            )
        if tag == b"VP8X":
            w = 1 + (data[24] | (data[25] << 8) | (data[26] << 16))
            h = 1 + (data[27] | (data[28] << 8) | (data[29] << 16))
            return w, h
    if len(data) >= 4 and data[:2] == b"\xff\xd8":
        i = 2
        n = len(data)
        while i + 9 < n:
            if data[i] != 0xFF:
                i += 1
                continue
            while i < n and data[i] == 0xFF:
                i += 1
            if i >= n:
                break
            marker = data[i]
            i += 1
            if marker in (0xD9, 0xDA):
                break
            if i + 2 > n:
                break
            seg_len = struct.unpack(">H", data[i : i + 2])[0]
            if seg_len < 2 or i + seg_len > n:
                break
            if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                if i + 7 <= n:
                    h, w = struct.unpack(">HH", data[i + 3 : i + 7])
                    return w, h
            i += seg_len
    return 0, 0


def resolve_image_path(payload: dict) -> Path | None:
    tool_call = payload.get("toolCall")
    if not isinstance(tool_call, dict):
        return None
    args = tool_call.get("args")
    if not isinstance(args, dict):
        return None
    raw = None
    for key in ("Path", "AbsolutePath", "path", "file_path", "FilePath"):
        val = args.get(key)
        if isinstance(val, str) and val.strip():
            raw = val.strip()
            break
    if not raw:
        return None
    p = Path(raw).expanduser()
    if not p.is_absolute():
        cwd = payload.get("cwd")
        if isinstance(cwd, str) and cwd:
            p = Path(cwd) / p
    try:
        p = p.resolve()
    except OSError:
        return None
    ext = p.suffix.lstrip(".").lower()
    if ext not in ALL_EXTS:
        return None
    if not p.is_file():
        return None
    return p


def cache_image(src: Path, thumbs_dir: Path) -> dict | None:
    st = src.stat()
    if st.st_size <= 0 or st.st_size > MAX_BYTES:
        return None
    raw_ext = src.suffix.lstrip(".").lower()
    key = hashlib.sha1(f"{src}\0{st.st_mtime_ns}\0{st.st_size}".encode()).hexdigest()[:16]

    if raw_ext in NATIVE_EXTS:
        out_ext = "jpg" if raw_ext == "jpeg" else raw_ext
        dst = thumbs_dir / f"{key}.{out_ext}"
        if not dst.is_file():
            tmp = thumbs_dir / f".{key}.{os.getpid()}.tmp"
            shutil.copy2(src, tmp)
            os.replace(tmp, dst)
        header = dst.read_bytes()[:65536]
        width, height = parse_dimensions(header, out_ext)
        return {
            "path": str(src),
            "name": src.name,
            "relPath": f"data/image-strip/thumbs/{dst.name}",
            "absPath": str(dst),
            "width": width,
            "height": height,
            "bytes": st.st_size,
            "format": raw_ext.upper(),
        }

    # Non-native format: transcode first frame to PNG via ffmpeg.
    dst = thumbs_dir / f"{key}.png"
    if not dst.is_file():
        tmp = thumbs_dir / f".{key}.{os.getpid()}.png"
        r = subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-i", str(src), "-frames:v", "1", str(tmp)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=10,
        )
        if r.returncode != 0 or not tmp.is_file():
            tmp.unlink(missing_ok=True)
            return None
        os.replace(tmp, dst)
    header = dst.read_bytes()[:65536]
    width, height = parse_dimensions(header, "png")
    return {
        "path": str(src),
        "name": src.name,
        "relPath": f"data/image-strip/thumbs/{dst.name}",
        "absPath": str(dst),
        "width": width,
        "height": height,
        "bytes": st.st_size,
        "format": raw_ext.upper(),
    }


def prune_thumbs(thumbs_dir: Path, keep_names: set[str]) -> None:
    try:
        files = [p for p in thumbs_dir.iterdir() if p.is_file() and not p.name.startswith(".")]
    except OSError:
        return
    if len(files) <= MAX_THUMBS:
        return
    files.sort(key=lambda p: p.stat().st_mtime, reverse=True)
    for victim in files[MAX_THUMBS:]:
        if victim.name not in keep_names:
            victim.unlink(missing_ok=True)


def handle_payload(payload: dict) -> None:
    if payload.get("error"):
        return
    img = resolve_image_path(payload)
    if img is None:
        return

    app_home = Path(os.environ.get("HERDR_APP_HOME") or (Path.home() / ".config" / "herdr-app"))
    data_dir = app_home / "data" / "image-strip"
    thumbs_dir = data_dir / "thumbs"
    thumbs_dir.mkdir(parents=True, exist_ok=True)

    entry = cache_image(img, thumbs_dir)
    if entry is None:
        return

    now_ms = int(time.time() * 1000)
    terminal = (os.environ.get("HC_TERMINAL_ID") or "").strip() or "_global"
    conv_id = str(payload.get("conversationId") or "")
    last_input = str(payload.get("lastUserInput") or "")
    turn_key = hashlib.sha1(f"{conv_id}\0{last_input}".encode()).hexdigest()[:12]
    entry["ts"] = now_ms

    events_path = data_dir / "events.json"
    lock_path = data_dir / ".events.lock"
    with open(lock_path, "w") as lock_file:
        fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX)
        try:
            state = {"version": 1, "terminals": {}}
            if events_path.is_file():
                try:
                    loaded = json.loads(events_path.read_text())
                    if isinstance(loaded, dict) and isinstance(loaded.get("terminals"), dict):
                        state = loaded
                except (OSError, ValueError):
                    pass

            terminals = state["terminals"]
            prev = terminals.get(terminal)
            if isinstance(prev, dict) and prev.get("turnKey") == turn_key and isinstance(prev.get("items"), list):
                items = [it for it in prev["items"] if isinstance(it, dict) and it.get("path") != entry["path"]]
            else:
                items = []
            items.append(entry)
            if len(items) > MAX_PER_TERMINAL:
                items = items[-MAX_PER_TERMINAL:]

            terminals[terminal] = {
                "turnKey": turn_key,
                "conversationId": conv_id,
                "updatedAt": now_ms,
                "items": items,
            }

            # Keep at most 24 most-recent terminal records.
            if len(terminals) > 24:
                ordered = sorted(
                    terminals.items(),
                    key=lambda kv: (kv[1].get("updatedAt", 0) if isinstance(kv[1], dict) else 0),
                    reverse=True,
                )[:24]
                state["terminals"] = dict(ordered)

            keep_names = set()
            for rec in state["terminals"].values():
                if isinstance(rec, dict):
                    for it in rec.get("items") or []:
                        if isinstance(it, dict) and isinstance(it.get("relPath"), str):
                            keep_names.add(Path(it["relPath"]).name)

            tmp = data_dir / f".events.{os.getpid()}.tmp"
            tmp.write_text(json.dumps(state, separators=(",", ":")) + "\n")
            os.replace(tmp, events_path)
            prune_thumbs(thumbs_dir, keep_names)
        finally:
            fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)


def main() -> None:
    try:
        raw = sys.stdin.read()
        if raw.strip():
            payload = json.loads(raw)
            if isinstance(payload, dict):
                handle_payload(payload)
    except Exception:
        pass
    sys.stdout.write("{}\n")
    sys.stdout.flush()


if __name__ == "__main__":
    main()
