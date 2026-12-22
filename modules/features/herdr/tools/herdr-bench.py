#!/usr/bin/env python3
"""herdr-bench: time every mod's render() inside Herdr's own JavaScript engine.

`herdr-app check` loads each mod from a throwaway app home, with the made-up
workspace of tests/support in place of live data, so the running window and
its state are never touched. Elements are built by the real gpui-kit; layout
and painting are not part of the number.

  python3 tools/herdr-bench.py                   the mods that are always on screen
  python3 tools/herdr-bench.py space-list        just these
  python3 tools/herdr-bench.py --against <copy>  another checkout of this folder, side by side
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(os.environ.get("HERDR_DOTS_DIR") or Path(__file__).resolve().parent.parent)
# On screen all the time; the rest are panels, viewers and dialogs.
ALWAYS = ["space-list", "tab-bar", "status-bar", "panel-rail", "sidebar-chrome", "usage-meter", "pane-header", "chat-bar", "inbox-panel"]
PROPS = {"pane-header": {"pane": "p0"}}

MAIN = """
import Mod from "./bench-mod.js";
import * as herdr from "./bench-herdr.js";
import { exec, shared, setShared } from "herdr";
import data from "./bench-data.js";
// Reads cost what they cost live: each goes through the host's shared state (in memory during a check).
herdr.copyWith({
  texts: new Map(),
  read(name, value) {
    if (this.texts.get(name) !== value) { this.texts.set(name, value); setShared(name, value); }
    return shared(name);
  },
});
herdr.reset(data);
herdr.state.shared["hub.system"] = data.system;
export default class Bench extends Mod {
  render(cx) {
    if (this.timed) return super.render(cx);
    this.timed = true;
    // The engine interrupts a render that runs past some 60 ms.
    const start = Date.now();
    let rounds = 0;
    while (Date.now() - start < 25) { super.render(cx); rounds++; }
    const us = Math.round((Date.now() - start) * 1000 / rounds);
    exec("sh", ["-c", 'printf %s "$1" > "$2"', "bench", String(us), data.out]);
    return super.render(cx);
  }
}
"""


def build(src, support, home, mod):
    target = home / "mods" / mod
    shutil.copytree(src / "config" / "mods" / mod, target)
    for name in ("fixture.js", "fake-herdr.js"):
        text = (support / name).read_text().replace("./fixture.js", "./bench-fixture.js")
        (target / f"bench-{name.removeprefix('fake-')}").write_text(text)
    for path in target.rglob("*.js"):
        if path.name.startswith("bench-"):
            continue
        depth = len(path.relative_to(target).parts) - 1
        fake = ("../" * depth or "./") + "bench-herdr.js"
        path.write_text(re.sub(r'from "herdr"', f'from "{fake}"', path.read_text()))
    (target / "main.js").rename(target / "bench-mod.js")
    keys = [
        {"section": section, "keys": k, "action": a if isinstance(a, str) else a["command"]}
        for section, binds in json.loads((src / "config/keys.json").read_text()).items()
        for k, a in binds.items()
    ]
    out = home / f"{mod}.us"
    data = {
        "keys": keys,
        "layout": json.loads((src / "config/layouts/hub.json").read_text()),
        "props": PROPS.get(mod),
        "out": str(out),
        "system": {"cpu": 12, "cpuTemp": 51.2, "gpu": 3, "gpuName": "GPU", "gpuTemp": 40, "vramUsedGb": 1.1, "vramTotalGb": 8, "vramPct": 14,
                   "ram": 40, "disk": 60, "usedGb": 12.5, "totalGb": 31.2, "diskUsedGb": 400, "diskTotalGb": 900, "pressure": 1, "window": 4},
    }
    (target / "bench-data.js").write_text(f"export default {json.dumps(data)};\n")
    (target / "main.js").write_text(MAIN)
    (target / "mod.json").write_text('{"place":"none"}')
    (target / "link.js").unlink(missing_ok=True)
    return target, out


def measure(src, mod):
    """One sample in microseconds, or None when the engine cut the render short (a busy computer)."""
    with tempfile.TemporaryDirectory(prefix="herdr-bench-") as tmp:
        target, out = build(src, HERE / "tests/support", Path(tmp), mod)
        run = subprocess.run(["herdr-app", "check", str(target)], env={**os.environ, "HERDR_APP_HOME": tmp}, capture_output=True, text=True)
        for _ in range(20 if run.returncode == 0 else 0):  # written by a child the check does not wait for
            if out.exists() and out.read_text():
                return int(out.read_text())
            time.sleep(0.05)
        if "interrupted" in run.stdout + run.stderr:
            return None
        sys.exit(f"herdr-bench: {mod}: {run.stdout}{run.stderr}")


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("mods", nargs="*", default=ALWAYS)
    ap.add_argument("--against", type=Path, metavar="CHECKOUT", help="another copy of this feature's folder, timed alternately")
    ap.add_argument("--repeat", type=int, default=5, help="keep the fastest of this many samples")
    args = ap.parse_args()
    sources = [args.against, HERE] if args.against else [HERE]
    totals = [0] * len(sources)
    for mod in args.mods:
        samples = [[] for _ in sources]
        for _ in range(args.repeat):
            for i, src in enumerate(sources):
                samples[i].append(measure(src, mod))
        best = [min((s for s in one if s is not None), default=None) for one in samples]
        if None in best:
            sys.exit(f"herdr-bench: {mod}: every sample was interrupted; try again on a quieter computer")
        totals = [a + b for a, b in zip(totals, best)]
        print(f"{mod:16}" + "".join(f"{us / 1000:8.2f} ms" for us in best), flush=True)
    print(f"{'full redraw':16}" + "".join(f"{us / 1000:8.2f} ms" for us in totals))


if __name__ == "__main__":
    main()
