#!/usr/bin/env python3
"""media-compact: makes the images and videos the GitHub and Linear viewers keep on disk smaller.

PNGs become lossless WebP, checked pixel by pixel. Videos become AV1, which does lose a little.
Everything else is kept as it is, as is a file that wouldn't shrink. The viewers' note about each file
(<key>.json) then names the smaller one. The original goes a day later, as an open viewer may still
be showing it.

  media-compact [--dir DIR] [--budget SECONDS] [--grace SECONDS]

Prints what it did as JSON. Does nothing while another one runs.
"""

import argparse
import fcntl
import json
import os
import subprocess
import sys
import time
from pathlib import Path

VIDEO_AS = {".webm": ".webm", ".mp4": ".mp4", ".mov": ".mp4"}
WORTH = 0.9  # a video must get at least this much smaller, as it loses quality


def run(*command, timeout):
    try:
        return subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired):
        return None


def ffmpeg(*args, timeout):
    done = run("ffmpeg", "-nostdin", "-y", "-v", "error", *args, timeout=timeout)
    return done.stdout if done and done.returncode == 0 else None


def pixels(path):
    """A checksum of what the image looks like; the colour of fully transparent pixels doesn't count."""
    return ffmpeg("-threads", "1", "-i", str(path), "-vf", "format=gbrap,premultiply=inplace=1", "-f", "md5", "-", timeout=60)


def video_info(path):
    done = run("ffprobe", "-v", "error", "-show_entries", "stream=codec_type,codec_name,width,height,avg_frame_rate:format=duration",
               "-of", "json", str(path), timeout=20)
    try:
        data = json.loads(done.stdout)
        video = next(s for s in data["streams"] if s["codec_type"] == "video")
        over, under = video["avg_frame_rate"].split("/")
        return {
            "codec": video["codec_name"], "size": (video["width"], video["height"]), "seconds": float(data["format"]["duration"]),
            "fps": int(over) / int(under) if int(under) else 0, "sounds": sum(s["codec_type"] == "audio" for s in data["streams"]),
        }
    except (AttributeError, KeyError, StopIteration, ValueError):
        return None


def animated(png):
    return b"acTL" in png.read_bytes()[:4096]


def shrink_image(source, target):
    if animated(source):
        return False
    if ffmpeg("-threads", "1", "-i", str(source), "-frames:v", "1", "-c:v", "libwebp", "-lossless", "1",
              "-compression_level", "4", "-q:v", "60", str(target), timeout=90) is None:
        return False
    before = pixels(source)
    return bool(before) and before == pixels(target) and target.stat().st_size < source.stat().st_size


def shrink_video(source, target):
    before = video_info(source)
    if not before or before["codec"] == "av1":
        return False
    rate = ["-r", f"{before['fps']:.3f}"] if 0 < before["fps"] <= 60 else []
    if ffmpeg("-threads", "2", "-i", str(source), "-map", "0:v:0", "-map", "0:a?", *rate, "-c:v", "libsvtav1", "-preset", "6",
              "-crf", "38", "-svtav1-params", "lp=2", "-pix_fmt", "yuv420p", "-c:a", "copy", str(target), timeout=300) is None:
        return False
    after = video_info(target)
    return bool(after) and after["size"] == before["size"] and after["sounds"] == before["sounds"] \
        and abs(after["seconds"] - before["seconds"]) < 0.5 and target.stat().st_size < source.stat().st_size * WORTH


def read(path):
    try:
        note = json.loads(path.read_text())
        return note if isinstance(note, dict) else {}
    except (OSError, ValueError):
        return {}


def write(path, note):
    new = path.with_suffix(".json.tmp")
    new.write_text(json.dumps(note))
    new.replace(path)


def drop_original(path, note, grace):
    """Deletes the file a smaller one replaced. Returns its size."""
    if time.time() - note.get("compactedAt", 0) < grace:
        return 0
    old = path.parent / Path(note.pop("original")).name
    freed = 0
    if old != Path(note["absPath"]) and Path(note["absPath"]).is_file():
        freed = old.stat().st_size if old.is_file() else 0
        old.unlink(missing_ok=True)
    write(path, note)
    return freed


def compact(path, note):
    """Makes the file of one note smaller. Returns by how many bytes, or None if there is nothing to do."""
    source = Path(note.get("absPath") or "")
    kind = source.suffix.lower()
    image = note.get("kind") == "image" and kind == ".png"
    video = note.get("kind") == "video" and kind in VIDEO_AS
    if not (image or video) or source.parent != path.parent or not source.is_file():
        return None
    target = path.parent / f"{path.stem}.min{'.webp' if image else VIDEO_AS[kind]}"
    # A viewer that had read the note before may have written it back.
    good = target.is_file() and target.stat().st_mtime >= source.stat().st_mtime
    if not good:
        draft = target.with_name(f"{path.stem}.min.tmp{target.suffix}")
        good = (shrink_image if image else shrink_video)(source, draft)
        if good:
            draft.replace(target)
        else:
            draft.unlink(missing_ok=True)
    note = read(path)
    if note.get("absPath") != str(source):
        return None
    if not good:
        write(path, {**note, "compact": "kept"})
        return 0
    smaller = {"absPath": str(target), "compact": "done", "original": source.name, "compactedAt": int(time.time())}
    if note.get("relPath"):
        smaller["relPath"] = str(Path(note["relPath"]).with_name(target.name))
        smaller["ext"] = target.suffix[1:]
    write(path, {**note, **smaller})
    return source.stat().st_size - target.stat().st_size


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--dir", type=Path, default=Path.home() / ".config/herdr-app/cache/rich-media")
    parser.add_argument("--budget", type=float, default=240, help="start nothing new after this many seconds")
    parser.add_argument("--grace", type=float, default=86400, help="how long to keep an original that was replaced")
    args = parser.parse_args()
    done = {"compacted": 0, "kept": 0, "saved": 0, "freed": 0, "left": 0}
    if not args.dir.is_dir():
        print(json.dumps(done))
        return 0
    with open(args.dir / ".compact.lock", "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print(json.dumps({**done, "busy": True}))
            return 0
        os.nice(19)
        end = time.monotonic() + args.budget
        # Newest first, and the slow videos last.
        notes = [(read(p), p) for p in sorted(args.dir.glob("*.json"), key=lambda p: -p.stat().st_mtime)]
        for note, path in sorted(notes, key=lambda n: n[0].get("kind") == "video"):
            if note.get("original"):
                done["freed"] += drop_original(path, note, args.grace)
            elif note.get("compact") != "kept" and note.get("compact") != "done":
                if time.monotonic() >= end:
                    done["left"] += 1
                    continue
                saved = compact(path, note)
                if saved is not None:
                    done["compacted" if saved else "kept"] += 1
                    done["saved"] += saved
    print(json.dumps(done))
    return 0


if __name__ == "__main__":
    sys.exit(main())
