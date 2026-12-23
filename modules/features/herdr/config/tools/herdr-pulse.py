#!/usr/bin/env python3
"""herdr-pulse: let coordinator agents notify the user in Herdr's "How it's going" panel.

Writes structured coordinator updates atomically to
~/.config/herdr-app/data/coordinator-updates.json (or $HERDR_APP_HOME/data/coordinator-updates.json).

Examples:
  herdr-pulse post --domain "sepro · epico 3D" --status shipping --progress 3/5 \\
    --summary "P&ID parser merged; 2 delegates finishing 3D viewer" \\
    --next "Waiting on PR #2266 CI"

  herdr-pulse post --domain "my-game" --status blocked \\
    --summary "Need call on export format" \\
    --ask "Default to GLTF or USDZ?" \\
    --option "GLTF (Recommended)" --option "USDZ"

  herdr-pulse list
  herdr-pulse ack <id|--all>
  herdr-pulse clear <id|--all>
"""

import argparse
import json
import os
import re
import sys
import time
from pathlib import Path

VALID_STATUSES = ("blocked", "working", "flowing", "shipping", "done", "calm", "error")
MAX_FEED = 100


def default_store_path():
    app_home = os.environ.get("HERDR_APP_HOME") or str(Path.home() / ".config/herdr-app")
    return Path(app_home) / "data/coordinator-updates.json"


def empty_store():
    return {"version": 1, "updatedAt": 0, "coordinators": {}, "feed": []}


def load_store(path):
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        if isinstance(data, dict):
            data.setdefault("version", 1)
            data.setdefault("updatedAt", 0)
            if not isinstance(data.get("coordinators"), dict):
                data["coordinators"] = {}
            if not isinstance(data.get("feed"), list):
                data["feed"] = []
            return data
    except (OSError, ValueError):
        pass
    return empty_store()


def save_store(path, data):
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f".{target.name}.tmp.{os.getpid()}")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, target)


def slugify(text):
    slug = re.sub(r"[^a-z0-9]+", "-", str(text or "").strip().lower()).strip("-")
    return slug[:48] or "coordinator"


def parse_progress(raw):
    if not raw:
        return None
    s = str(raw).strip()
    m = re.match(r"^(\d+)\s*/\s*(\d+)$", s)
    if m:
        done, total = int(m.group(1)), int(m.group(2))
        if total > 0:
            return {"done": max(0, min(done, total)), "total": total, "pct": round((min(done, total) / total) * 100)}
    m_pct = re.match(r"^(\d{1,3})\s*%$", s)
    if m_pct:
        pct = max(0, min(100, int(m_pct.group(1))))
        return {"done": pct, "total": 100, "pct": pct}
    raise ValueError(f"invalid --progress {raw!r}; expected N/M (e.g. 3/5) or N% (e.g. 60%)")


def cmd_post(args, path):
    now = int(time.time() * 1000)
    store = load_store(path)
    cwd = args.cwd or os.getcwd()
    terminal = args.terminal if args.terminal is not None else (os.environ.get("HC_TERMINAL_ID") or None)
    domain = (args.domain or "").strip() or Path(cwd).name or "workspace"
    coord_id = (args.id or "").strip() or (terminal if terminal else slugify(domain))

    existing = store["coordinators"].get(coord_id)
    if not isinstance(existing, dict):
        existing = {}

    ask = args.ask.strip() if isinstance(args.ask, str) and args.ask.strip() else None
    options = [o.strip() for o in (args.option or []) if isinstance(o, str) and o.strip()]

    if args.status:
        status = args.status.lower()
    elif ask:
        status = "blocked"
    else:
        status = "flowing"

    progress = parse_progress(args.progress) if args.progress is not None else existing.get("progress")
    next_up = args.next.strip() if isinstance(args.next, str) else existing.get("next")
    if next_up == "":
        next_up = None

    if args.clear_ask:
        final_ask = None
        final_options = []
        answered = None
    elif ask is not None:
        final_ask = ask
        final_options = options
        answered = None
    else:
        # Non-blocked follow-up clears stale answered asks; keeps unanswered ask only if still blocked.
        if status == "blocked" and existing.get("ask") and not existing.get("answered"):
            final_ask = existing.get("ask")
            final_options = existing.get("options") or []
            answered = None
        else:
            final_ask = None
            final_options = []
            answered = None

    delegates = args.delegates if args.delegates is not None else existing.get("delegates")
    notify = bool(args.notify or status in ("blocked", "error") or final_ask)

    entry = {
        "id": coord_id,
        "domain": domain,
        "terminal": terminal,
        "cwd": cwd,
        "status": status,
        "summary": args.summary.strip(),
        "next": next_up,
        "progress": progress,
        "delegates": delegates,
        "ask": final_ask,
        "options": final_options,
        "notify": notify,
        "ackedAt": 0,
        "answered": answered,
        "updatedAt": now,
    }
    store["coordinators"][coord_id] = entry

    event = {
        "id": f"u_{now}_{len(store['feed'])}",
        "coordId": coord_id,
        "domain": domain,
        "terminal": terminal,
        "status": status,
        "summary": entry["summary"],
        "next": next_up,
        "progress": progress,
        "ask": final_ask,
        "at": now,
    }
    store["feed"] = [event, *store["feed"]][:MAX_FEED]
    store["updatedAt"] = now
    save_store(path, store)

    if args.json or not sys.stdout.isatty():
        print(json.dumps(entry, indent=2, ensure_ascii=False))
    else:
        prog = f" ({progress['done']}/{progress['total']})" if progress else ""
        print(f"[{status.upper()}] {domain}{prog}: {entry['summary']}")
    return 0


def cmd_list(args, path):
    store = load_store(path)
    coords = sorted(store["coordinators"].values(), key=lambda c: c.get("updatedAt", 0), reverse=True)
    if args.json or not sys.stdout.isatty():
        print(json.dumps({"coordinators": coords, "feed": store["feed"][:20], "updatedAt": store["updatedAt"]}, indent=2, ensure_ascii=False))
        return 0
    if not coords:
        print("No coordinator updates yet.")
        return 0
    for c in coords:
        prog = c.get("progress")
        prog_txt = f" ({prog['done']}/{prog['total']})" if isinstance(prog, dict) and prog.get("total") else ""
        unread = "*" if c.get("updatedAt", 0) > c.get("ackedAt", 0) else " "
        print(f"{unread} [{str(c.get('status', '')).upper()}] {c.get('domain')} ({c.get('id')}){prog_txt}: {c.get('summary')}")
        if c.get("ask") and not c.get("answered"):
            opts = f" [{' | '.join(c.get('options') or [])}]" if c.get("options") else ""
            print(f"    ASK: {c['ask']}{opts}")
    return 0


def cmd_ack(args, path):
    now = int(time.time() * 1000)
    store = load_store(path)
    changed = 0
    if args.all:
        for c in store["coordinators"].values():
            c["ackedAt"] = now
            changed += 1
    elif args.id:
        c = store["coordinators"].get(args.id)
        if not c:
            print(f"herdr-pulse: unknown coordinator id {args.id!r}", file=sys.stderr)
            return 1
        c["ackedAt"] = now
        changed = 1
    else:
        print("herdr-pulse: pass an id or --all", file=sys.stderr)
        return 1
    store["updatedAt"] = now
    save_store(path, store)
    if args.json or not sys.stdout.isatty():
        print(json.dumps({"acked": changed}))
    else:
        print(f"Acknowledged {changed} coordinator(s).")
    return 0


def cmd_clear(args, path):
    now = int(time.time() * 1000)
    store = load_store(path)
    removed = 0
    if args.all:
        removed = len(store["coordinators"])
        store["coordinators"] = {}
        if args.feed:
            store["feed"] = []
    elif args.id:
        if args.id in store["coordinators"]:
            del store["coordinators"][args.id]
            removed = 1
        else:
            print(f"herdr-pulse: unknown coordinator id {args.id!r}", file=sys.stderr)
            return 1
    else:
        print("herdr-pulse: pass an id or --all", file=sys.stderr)
        return 1
    store["updatedAt"] = now
    save_store(path, store)
    if args.json or not sys.stdout.isatty():
        print(json.dumps({"removed": removed}))
    else:
        print(f"Cleared {removed} coordinator(s).")
    return 0


def build_parser():
    ap = argparse.ArgumentParser(description="Publish coordinator status updates to Herdr's How it's going panel.")
    ap.add_argument("--file", type=Path, default=None, help="Override path to coordinator-updates.json")
    sub = ap.add_subparsers(dest="cmd", required=True)

    for name in ("post", "update"):
        p = sub.add_parser(name, help="Publish or update a coordinator's status")
        p.add_argument("--domain", "-d", help="Domain or project label (default: current folder name)")
        p.add_argument("--status", "-s", choices=VALID_STATUSES, help="Current status")
        p.add_argument("--summary", "-m", required=True, help="Concise 1-2 sentence status summary")
        p.add_argument("--next", "-n", help="What happens next")
        p.add_argument("--progress", "-p", help="Progress as N/M (e.g. 3/5) or N%%")
        p.add_argument("--delegates", type=int, help="Number of active delegate/sub-agents")
        p.add_argument("--ask", help="Question or decision needed from the user")
        p.add_argument("--option", "-o", action="append", help="Quick-reply option for --ask (repeatable)")
        p.add_argument("--clear-ask", action="store_true", help="Clear any open ask on this coordinator")
        p.add_argument("--terminal", help="Herdr terminal ID (default: $HC_TERMINAL_ID)")
        p.add_argument("--cwd", help="Working directory (default: cwd)")
        p.add_argument("--id", help="Explicit coordinator ID (default: $HC_TERMINAL_ID or domain slug)")
        p.add_argument("--notify", action="store_true", help="Trigger a Herdr toast notification")
        p.add_argument("--json", action="store_true", help="Force JSON output")

    p_list = sub.add_parser("list", help="List active coordinator updates")
    p_list.add_argument("--json", action="store_true", help="Force JSON output")

    p_ack = sub.add_parser("ack", help="Mark coordinator update(s) as acknowledged")
    p_ack.add_argument("id", nargs="?", help="Coordinator ID")
    p_ack.add_argument("--all", action="store_true", help="Acknowledge all coordinators")
    p_ack.add_argument("--json", action="store_true", help="Force JSON output")

    p_clr = sub.add_parser("clear", help="Remove finished coordinator card(s)")
    p_clr.add_argument("id", nargs="?", help="Coordinator ID")
    p_clr.add_argument("--all", action="store_true", help="Clear all coordinators")
    p_clr.add_argument("--feed", action="store_true", help="Also clear historical timeline feed")
    p_clr.add_argument("--json", action="store_true", help="Force JSON output")

    return ap


def main(argv=None):
    ap = build_parser()
    args = ap.parse_args(argv)
    path = args.file or default_store_path()
    try:
        if args.cmd in ("post", "update"):
            return cmd_post(args, path)
        if args.cmd == "list":
            return cmd_list(args, path)
        if args.cmd == "ack":
            return cmd_ack(args, path)
        if args.cmd == "clear":
            return cmd_clear(args, path)
    except ValueError as e:
        print(f"herdr-pulse: {e}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
