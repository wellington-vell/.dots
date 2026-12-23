#!/usr/bin/env python3
"""Local SQLite + FTS5 cache of the Linear workspace, next to gh-cache's GitHub mirrors.

Linear stays the source of truth; this tool mirrors its issues and comments into
~/.cache/herdr-linear/linear.sqlite through the `linear` CLI, for offline and historical
search, and finds which GitHub PRs and issues belong to a Linear issue (and back) from
Linear's attachments and the identifiers written in PR branches, titles and bodies.
"""

from __future__ import annotations

import argparse
import contextlib
import importlib.util
import json
import os
import re
import sqlite3
import subprocess
import sys
from pathlib import Path
from typing import Any


def _load_gh_cache() -> Any:
    """gh-cache.py sits next to this file; its name can't be written in an import statement."""
    spec = importlib.util.spec_from_file_location("gh_cache", Path(__file__).with_name("gh-cache.py"))
    module = importlib.util.module_from_spec(spec)
    sys.modules.setdefault("gh_cache", module)
    # No __pycache__ here: herdr-sync deploys every file of this folder.
    before, sys.dont_write_bytecode = sys.dont_write_bytecode, True
    try:
        spec.loader.exec_module(module)
    finally:
        sys.dont_write_bytecode = before
    return module


gh = _load_gh_cache()

SCHEMA_VERSION = "1"
DB_PATH = Path(os.environ.get("HERDR_LINEAR_CACHE_DIR") or (Path.home() / ".cache" / "herdr-linear")) / "linear.sqlite"
DONE_TYPES = ("completed", "canceled")
IDENTIFIER_RE = re.compile(r"^[A-Za-z][A-Za-z0-9]*-\d+$")
GITHUB_URL_RE = re.compile(r"^https?://github\.com/([^/]+/[^/]+)/(pull|issues)/(\d+)", re.I)

ISSUE_FIELDS = """
  id identifier title url branchName description priority priorityLabel
  createdAt updatedAt completedAt archivedAt dueDate estimate
  team { name key color }
  state { name type color }
  creator { name displayName avatarUrl }
  assignee { name displayName avatarUrl }
  labels(first: 20) { nodes { name color } }
  project { name color }
  cycle { name number }
  parent { identifier title url state { name type color } }
  attachments(first: 20) { nodes { id title subtitle url sourceType } }
"""
COMMENT_FIELDS = """
  id body createdAt updatedAt
  user { name displayName avatarUrl }
  externalUser { name avatarUrl }
  parent { id }
  issue { id }
"""
OPEN_QUERY = f"""query($after: String) {{
  organization {{ urlKey }}
  teams(first: 100) {{ nodes {{ name key }} }}
  issues(first: 50, after: $after, filter: {{ state: {{ type: {{ nin: ["completed", "canceled"] }} }} }}) {{
    pageInfo {{ hasNextPage endCursor }}
    nodes {{ {ISSUE_FIELDS} }}
  }}
}}"""
# Newest first, archived ones too. `$since` is far in the past the first time.
CHANGED_QUERY = f"""query($after: String, $since: DateTimeOrDuration!) {{
  issues(first: 50, after: $after, orderBy: updatedAt, includeArchived: true, filter: {{ updatedAt: {{ gte: $since }} }}) {{
    pageInfo {{ hasNextPage endCursor }}
    nodes {{ {ISSUE_FIELDS} }}
  }}
}}"""
COMMENTS_QUERY = f"""query($after: String, $since: DateTimeOrDuration!) {{
  comments(first: 100, after: $after, orderBy: updatedAt, filter: {{ updatedAt: {{ gte: $since }}, issue: {{ null: false }} }}) {{
    pageInfo {{ hasNextPage endCursor }}
    nodes {{ {COMMENT_FIELDS} }}
  }}
}}"""
ONE_QUERY = f"""query($id: String!, $after: String) {{
  issue(id: $id) {{
    {ISSUE_FIELDS}
    comments(first: 100, after: $after) {{
      pageInfo {{ hasNextPage endCursor }}
      nodes {{ {COMMENT_FIELDS} }}
    }}
  }}
}}"""
EPOCH = "2000-01-01T00:00:00Z"
MAX_PAGES = 200


class NotConnected(RuntimeError):
    """The linear CLI has no login."""


def run_linear(query: str, variables: dict[str, Any], timeout: int = 40) -> dict[str, Any]:
    given = {k: v for k, v in variables.items() if v is not None}
    res = subprocess.run(
        ["linear", "api", "--no-input", "--variables-json", json.dumps(given), query],
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )
    if res.returncode == 4:
        raise NotConnected("Linear CLI not authenticated: run `linear auth login`")
    if res.returncode != 0:
        lines = (res.stderr or res.stdout or f"linear exited {res.returncode}").strip().splitlines()
        raise RuntimeError(lines[0][:200])
    parsed = json.loads(res.stdout or "{}")
    if parsed.get("errors"):
        raise RuntimeError(str(parsed["errors"][0].get("message") or "Linear API error").splitlines()[0][:200])
    return parsed.get("data") or {}


# ---------------------------------------------------------------------------
# Database
# ---------------------------------------------------------------------------


def open_db(path: Path, readonly: bool = False) -> sqlite3.Connection:
    if not readonly:
        path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path), timeout=10.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 5000")
    if readonly:
        return conn
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA synchronous = NORMAL")
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

        -- `node_json` is the issue as the API gave it; the columns are what gets filtered and sorted.
        CREATE TABLE IF NOT EXISTS issues (
          id          TEXT PRIMARY KEY,
          identifier  TEXT NOT NULL,
          team        TEXT NOT NULL DEFAULT '',
          state_type  TEXT NOT NULL DEFAULT '',
          parent      TEXT NOT NULL DEFAULT '',
          archived    INTEGER NOT NULL DEFAULT 0,
          updated_ms  INTEGER NOT NULL DEFAULT 0,
          node_json   TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_issues_identifier ON issues(identifier);
        CREATE INDEX IF NOT EXISTS idx_issues_parent ON issues(parent);

        CREATE TABLE IF NOT EXISTS comments (
          id         TEXT PRIMARY KEY,
          issue_id   TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT '',
          node_json  TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_comments_issue ON comments(issue_id, created_at);

        -- GitHub PRs and issues attached to a Linear issue.
        CREATE TABLE IF NOT EXISTS attachments (
          issue_id TEXT NOT NULL,
          repo     TEXT NOT NULL COLLATE NOCASE,
          kind     TEXT NOT NULL,
          number   INTEGER NOT NULL,
          title    TEXT NOT NULL DEFAULT '',
          url      TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (issue_id, repo, number)
        );
        CREATE INDEX IF NOT EXISTS idx_attachments_item ON attachments(repo, number);

        CREATE VIRTUAL TABLE IF NOT EXISTS issues_fts USING fts5(
          id UNINDEXED, identifier, title, description, labels, people, project,
          tokenize = 'unicode61 remove_diacritics 2'
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS comments_fts USING fts5(
          id UNINDEXED, issue_id UNINDEXED, author, body,
          tokenize = 'unicode61 remove_diacritics 2'
        );
        """
    )
    with conn:
        gh.set_meta(conn, "schema_version", SCHEMA_VERSION)
    return conn


def open_existing(path: Path) -> sqlite3.Connection | None:
    """The cache for reading, or None before the first sync."""
    if not path.exists():
        return None
    conn = open_db(path, readonly=True)
    try:
        if gh.get_meta(conn, "teams_json"):
            return conn
    except sqlite3.OperationalError:
        pass
    conn.close()
    return None


def person(node: dict[str, Any] | None) -> str:
    return (node or {}).get("name") or (node or {}).get("displayName") or ""


def nodes_of(value: dict[str, Any] | None) -> list[dict[str, Any]]:
    return [n for n in ((value or {}).get("nodes") or []) if n]


def delete_issue(conn: sqlite3.Connection, issue_id: str) -> None:
    for table, column in (
        ("issues", "id"), ("issues_fts", "id"), ("comments", "issue_id"), ("comments_fts", "issue_id"), ("attachments", "issue_id"),
    ):
        conn.execute(f"DELETE FROM {table} WHERE {column} = ?", (issue_id,))


def upsert_issues(conn: sqlite3.Connection, nodes: list[dict[str, Any]]) -> None:
    for full in nodes:
        n = {k: v for k, v in full.items() if k != "comments"}
        conn.execute(
            "INSERT OR REPLACE INTO issues(id, identifier, team, state_type, parent, archived, updated_ms, node_json) VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
            (
                n["id"], n["identifier"].upper(), (n.get("team") or {}).get("name") or "", (n.get("state") or {}).get("type") or "",
                ((n.get("parent") or {}).get("identifier") or "").upper(), 1 if n.get("archivedAt") else 0,
                gh.parse_iso_ms(n.get("updatedAt")), json.dumps(n),
            ),
        )
        conn.execute("DELETE FROM issues_fts WHERE id = ?", (n["id"],))
        conn.execute(
            "INSERT INTO issues_fts(id, identifier, title, description, labels, people, project) VALUES(?, ?, ?, ?, ?, ?, ?)",
            (
                n["id"], n["identifier"], n.get("title") or "", n.get("description") or "",
                " ".join(l.get("name") or "" for l in nodes_of(n.get("labels"))),
                f"{person(n.get('assignee'))} {person(n.get('creator'))}".strip(), (n.get("project") or {}).get("name") or "",
            ),
        )
        conn.execute("DELETE FROM attachments WHERE issue_id = ?", (n["id"],))
        for att in nodes_of(n.get("attachments")):
            m = GITHUB_URL_RE.match(att.get("url") or "")
            if m:
                conn.execute(
                    "INSERT OR REPLACE INTO attachments(issue_id, repo, kind, number, title, url) VALUES(?, ?, ?, ?, ?, ?)",
                    (n["id"], m.group(1), "pr" if m.group(2).lower() == "pull" else "issue", int(m.group(3)), att.get("title") or "", att["url"]),
                )


def upsert_comments(conn: sqlite3.Connection, nodes: list[dict[str, Any]]) -> None:
    for c in nodes:
        issue_id = (c.get("issue") or {}).get("id")
        if not issue_id:
            continue
        conn.execute(
            "INSERT OR REPLACE INTO comments(id, issue_id, created_at, node_json) VALUES(?, ?, ?, ?)",
            (c["id"], issue_id, c.get("createdAt") or "", json.dumps(c)),
        )
        conn.execute("DELETE FROM comments_fts WHERE id = ?", (c["id"],))
        conn.execute(
            "INSERT INTO comments_fts(id, issue_id, author, body) VALUES(?, ?, ?, ?)",
            (c["id"], issue_id, person(c.get("user")) or person(c.get("externalUser")), c.get("body") or ""),
        )


# ---------------------------------------------------------------------------
# Sync
# ---------------------------------------------------------------------------


def pages(query: str, field: str, variables: dict[str, Any]) -> Any:
    """Each page's (data, nodes, whether it is the last one)."""
    after = variables.get("after")
    for _ in range(MAX_PAGES):
        data = run_linear(query, {**variables, "after": after})
        conn = data.get(field) or {}
        info = conn.get("pageInfo") or {}
        last = not info.get("hasNextPage") or not info.get("endCursor")
        yield data, nodes_of(conn), last
        if last:
            return
        after = info["endCursor"]


def sync(conn: sqlite3.Connection) -> None:
    started = gh.iso_now()

    # Every open issue, which also tells the ones that were deleted or can't be seen any more.
    open_ids: set[str] = set()
    complete = False
    for idx, (data, nodes, complete) in enumerate(pages(OPEN_QUERY, "issues", {})):
        with conn:
            if idx == 0:
                workspace = (data.get("organization") or {}).get("urlKey") or ""
                if gh.get_meta(conn, "workspace") not in ("", workspace):
                    for table in ("issues", "comments", "attachments", "issues_fts", "comments_fts", "meta"):
                        conn.execute(f"DELETE FROM {table}")
                gh.set_meta(conn, "workspace", workspace)
                gh.set_meta(conn, "teams_json", json.dumps(nodes_of(data.get("teams"))))
            upsert_issues(conn, nodes)
        open_ids.update(n["id"] for n in nodes)

    # What changed since the last sync, a little earlier to allow for clocks that differ. The first
    # time that is the whole history.
    last = gh.parse_iso_ms(gh.get_meta(conn, "last_sync_at"))
    since = f"{gh.datetime.fromtimestamp(last / 1000 - 60, tz=gh.timezone.utc):%Y-%m-%dT%H:%M:%SZ}" if last else EPOCH
    changed_ids: set[str] = set()
    for _data, nodes, _last in pages(CHANGED_QUERY, "issues", {"since": since}):
        with conn:
            upsert_issues(conn, nodes)
        changed_ids.update(n["id"] for n in nodes)
    for _data, nodes, _last in pages(COMMENTS_QUERY, "comments", {"since": since}):
        with conn:
            upsert_comments(conn, nodes)

    with conn:
        if complete:
            rows = conn.execute(f"SELECT id FROM issues WHERE archived = 0 AND state_type NOT IN {DONE_TYPES}").fetchall()
            for row in rows:
                if row["id"] not in open_ids and row["id"] not in changed_ids:
                    delete_issue(conn, row["id"])
        gh.set_meta(conn, "last_sync_at", started)
        gh.set_meta(conn, "last_sync_ms", gh.now_ms())


def fetch_one(conn: sqlite3.Connection, identifier: str) -> bool:
    issue, comments = None, []
    after = None
    for _ in range(10):
        node = run_linear(ONE_QUERY, {"id": identifier, "after": after}).get("issue")
        if not node:
            break
        issue = issue or node
        comments.extend(nodes_of(node.get("comments")))
        info = (node.get("comments") or {}).get("pageInfo") or {}
        if not info.get("hasNextPage") or not info.get("endCursor"):
            break
        after = info["endCursor"]
    if not issue:
        return False
    with conn:
        # The full thread was read, so a comment that isn't in it was deleted.
        conn.execute("DELETE FROM comments WHERE issue_id = ?", (issue["id"],))
        conn.execute("DELETE FROM comments_fts WHERE issue_id = ?", (issue["id"],))
        upsert_issues(conn, [issue])
        upsert_comments(conn, comments)
    return True


# ---------------------------------------------------------------------------
# Links with GitHub
# ---------------------------------------------------------------------------


def github_dbs() -> Any:
    """An open connection to each of gh-cache's repositories."""
    for path in sorted(gh.CACHE_DIR.glob("*.sqlite")):
        with contextlib.suppress(sqlite3.Error), contextlib.closing(open_db(path, readonly=True)) as conn:
            slug = gh.get_meta(conn, "repo")
            if slug:
                yield slug, conn


def mention_re(teams: list[str]) -> re.Pattern[str] | None:
    """Identifiers of these teams only: UTF-8 and SHA-256 look like identifiers too."""
    keys = "|".join(re.escape(t) for t in sorted(teams) if t)
    return re.compile(rf"(?<![A-Za-z0-9])((?:{keys})-\d+)(?![A-Za-z0-9])", re.I) if keys else None


def team_keys(conn: sqlite3.Connection) -> list[str]:
    return [t.get("key") or "" for t in json.loads(gh.get_meta(conn, "teams_json", "[]"))]


def github_links(conn: sqlite3.Connection, only: str | None = None) -> dict[str, list[dict[str, Any]]]:
    """The PRs and issues of each Linear issue, by identifier; `only` looks for one issue's."""
    out: dict[str, dict[tuple[str, int], dict[str, Any]]] = {}

    def add(identifier: str, repo: str, kind: str, number: int, title: str, url: str, **more: Any) -> None:
        item = {"repoName": repo, "kind": kind, "number": number, "title": title, "url": url, "state": "", "draft": False, "ci": "none", **more}
        out.setdefault(identifier.upper(), {})[(repo.lower(), number)] = item

    query = "SELECT i.identifier, a.repo, a.kind, a.number, a.title, a.url FROM attachments a JOIN issues i ON i.id = a.issue_id"
    rows = conn.execute(f"{query} WHERE i.identifier = ?", (only,)) if only else conn.execute(query)
    attached: dict[tuple[str, int], list[str]] = {}
    for r in rows:
        add(r["identifier"], r["repo"], r["kind"], r["number"], r["title"], r["url"])
        attached.setdefault((r["repo"].lower(), r["number"]), []).append(r["identifier"])

    keys = team_keys(conn)
    found = re.compile(rf"(?<![A-Za-z0-9])({re.escape(only)})(?![A-Za-z0-9])", re.I) if only else mention_re(keys)
    likes = [f"%{only}%"] if only else [f"%{k}-%" for k in keys if k]
    for slug, db in github_dbs():
        fields = "number, kind, state, draft, title, url, branch, ci"
        numbers = [n for (repo, n) in attached if repo == slug.lower()]
        hits: list[tuple[sqlite3.Row, set[str]]] = []
        for i in range(0, len(numbers), 500):
            some = numbers[i : i + 500]
            for r in db.execute(f"SELECT {fields} FROM items WHERE number IN ({','.join('?' * len(some))})", some):
                hits.append((r, set(attached[(slug.lower(), r["number"])])))
            # A PR that closes an attached GitHub issue belongs to the same Linear issue.
            closing = f"""SELECT r.to_number, {', '.join(f'i.{f}' for f in fields.split(', '))} FROM refs r JOIN items i ON i.number = r.from_number
                WHERE r.kind = 'closes' AND i.kind = 'pr' AND r.to_number IN ({','.join('?' * len(some))})"""
            for r in db.execute(closing, some):
                hits.append((r, set(attached[(slug.lower(), r["to_number"])])))
        if found and likes:
            where = " OR ".join("branch LIKE ? OR title LIKE ? OR body LIKE ?" for _ in likes)
            for r in db.execute(f"SELECT {fields}, body FROM items WHERE kind = 'pr' AND ({where})", [l for l in likes for _ in range(3)]):
                hits.append((r, {m.upper() for m in found.findall(f"{r['branch']}\n{r['title']}\n{r['body']}")}))
        for r, identifiers in hits:
            for identifier in identifiers:
                add(identifier, slug, r["kind"], r["number"], r["title"], r["url"], state=r["state"], draft=bool(r["draft"]), ci=r["ci"])

    rank = {"OPEN": 0, "": 1, "MERGED": 2, "CLOSED": 3}
    return {
        identifier: sorted(items.values(), key=lambda x: (x["kind"] != "pr", rank.get(x["state"], 3), -x["number"]))
        for identifier, items in out.items()
    }


def linear_links(conn: sqlite3.Connection, repo: str, number: int, text: str = "", closes: tuple[int, ...] = ()) -> list[dict[str, Any]]:
    """The Linear issues a GitHub PR or issue belongs to. `text` and `closes` add what the caller
    knows of it to what gh-cache has."""
    by_attachment = "SELECT i.node_json FROM attachments a JOIN issues i ON i.id = a.issue_id WHERE a.repo = ? AND a.number = ?"
    numbers, texts = {number, *closes}, [text]
    for slug, db in github_dbs():
        if slug.lower() != repo.lower():
            continue
        for r in db.execute("SELECT to_number FROM refs WHERE from_number = ? AND kind = 'closes'", (number,)):
            numbers.add(r["to_number"])
        for r in db.execute("SELECT branch, title, body FROM items WHERE number = ? AND kind = 'pr'", (number,)):
            texts += [r["branch"], r["title"], r["body"]]
    rows = [r for n in sorted(numbers) for r in conn.execute(by_attachment, (repo, n))]
    found = mention_re(team_keys(conn))
    for identifier in sorted({m.upper() for m in found.findall("\n".join(texts))} if found else ()):
        rows += conn.execute("SELECT node_json FROM issues WHERE identifier = ?", (identifier,)).fetchall()
    issues = {i["identifier"]: i for i in (panel_issue(json.loads(r["node_json"])) for r in rows)}
    return list(issues.values())


# ---------------------------------------------------------------------------
# Reading
# ---------------------------------------------------------------------------


def panel_issue(n: dict[str, Any]) -> dict[str, Any]:
    """An issue as Herdr's mods keep it (shared "hub.linear")."""
    cycle = n.get("cycle") or {}
    return {
        "identifier": n["identifier"],
        "title": n.get("title") or "",
        "team": (n.get("team") or {}).get("name") or "",
        "state": (n.get("state") or {}).get("name") or "",
        "stateType": (n.get("state") or {}).get("type") or "",
        "priority": int(n.get("priority") or 0),
        "assignee": person(n.get("assignee")),
        "url": n.get("url") or "",
        "branchName": n.get("branchName") or "",
        "description": (n.get("description") or "")[:600],
        "cycle": cycle.get("name") or (f"Cycle {cycle['number']}" if cycle.get("number") is not None else ""),
        "project": (n.get("project") or {}).get("name") or "",
    }


def snapshot(conn: sqlite3.Connection) -> dict[str, Any]:
    """What linear-panel shows: the teams and every open issue, with its PRs."""
    links = github_links(conn)
    rows = conn.execute(
        f"SELECT node_json FROM issues WHERE archived = 0 AND state_type NOT IN {DONE_TYPES} ORDER BY updated_ms DESC"
    ).fetchall()
    issues = [panel_issue(json.loads(r["node_json"])) for r in rows]
    for issue in issues:
        issue["github"] = links.get(issue["identifier"].upper(), [])[:5]
    return {
        "ok": True,
        "teams": [t["name"] for t in json.loads(gh.get_meta(conn, "teams_json", "[]")) if t.get("name")],
        "issues": issues,
        "totalIndexed": int(conn.execute("SELECT COUNT(*) AS c FROM issues").fetchone()["c"]),
        "syncedAt": int(gh.get_meta(conn, "last_sync_ms", "0") or 0),
    }


def search(conn: sqlite3.Connection, raw: str, limit: int) -> list[dict[str, Any]]:
    """Issues matching every word, in the issue or its comments; an exact identifier comes first.
    Takes is:open|closed|all, team:, assignee:, label:, project: and state:."""
    where, params, terms = ["1 = 1"], [], []
    for tok in gh.tokenize_query(raw):
        key, val = tok["key"], tok["val"]
        if key == "is" and val.lower() in ("open", "closed", "all"):
            if val.lower() != "all":
                where.append(f"i.state_type {'NOT IN' if val.lower() == 'open' else 'IN'} {DONE_TYPES}")
                if val.lower() == "open":
                    where.append("i.archived = 0")
            continue
        path = {"team": "$.team", "assignee": "$.assignee", "label": "$.labels", "project": "$.project", "state": "$.state"}.get(key or "")
        if path and val:
            where.append(f"{'NOT ' if tok['neg'] else ''}COALESCE(json_extract(i.node_json, ?), '') LIKE ? ESCAPE '\\'")
            params += [path, "%" + re.sub(r"([\\%_])", r"\\\1", val) + "%"]
        else:
            terms.append((tok["neg"], tok["raw"].lstrip("-").strip('"') if tok["isQualifier"] else val))

    for neg, term in terms:
        fts = gh.fts_escape_token(term)
        # A term of punctuation only has no token to look for.
        if not fts or not re.search(r"\w", term):
            continue
        where.append(
            f"i.id {'NOT IN' if neg else 'IN'} (SELECT id FROM issues_fts WHERE issues_fts MATCH ? UNION SELECT issue_id FROM comments_fts WHERE comments_fts MATCH ?)"
        )
        params += [fts, fts]
    exact = raw.strip().upper()
    rows = conn.execute(
        f"""SELECT i.node_json FROM issues i WHERE {' AND '.join(where)}
            ORDER BY i.identifier = ? DESC, i.state_type IN {DONE_TYPES}, i.updated_ms DESC LIMIT ?""",
        [*params, exact, limit],
    ).fetchall()
    return [panel_issue(json.loads(r["node_json"])) for r in rows]


def read_issue(conn: sqlite3.Connection, identifier: str) -> dict[str, Any] | None:
    """One issue in the shape linear-view reads from the API, and its GitHub links."""
    row = conn.execute("SELECT id, node_json FROM issues WHERE identifier = ? ORDER BY updated_ms DESC", (identifier.upper(),)).fetchone()
    if not row:
        return None
    issue = json.loads(row["node_json"])
    children = conn.execute(
        "SELECT node_json FROM issues WHERE parent = ? AND archived = 0 ORDER BY identifier", (identifier.upper(),)
    ).fetchall()
    comments = conn.execute("SELECT node_json FROM comments WHERE issue_id = ? ORDER BY created_at", (row["id"],)).fetchall()
    issue["children"] = {"nodes": [json.loads(c["node_json"]) for c in children]}
    issue["comments"] = {"nodes": [json.loads(c["node_json"]) for c in comments]}
    return {"issue": issue, "github": github_links(conn, identifier.upper()).get(identifier.upper(), [])}


# ---------------------------------------------------------------------------
# Commands
# ---------------------------------------------------------------------------

NOT_READY = {"ok": True, "notInitialized": True}


def show_json(value: dict[str, Any]) -> int:
    print(json.dumps(value))
    return 0 if value.get("ok") else 1


def cmd_sync(args: argparse.Namespace) -> int:
    with gh.file_lock(args.db.with_suffix(".sync.lock"), blocking=not args.non_blocking, timeout=60.0) as acquired:
        if acquired:
            with contextlib.closing(open_db(args.db)) as conn:
                age = gh.now_ms() - int(gh.get_meta(conn, "last_sync_ms", "0") or 0)
                skipped = age < args.max_age * 1000
                if not skipped:
                    sync(conn)
                res = {**snapshot(conn), "skipped": skipped, "busy": False}
        else:
            conn = open_existing(args.db)
            if conn is None:
                return show_json({**NOT_READY, "busy": True})
            with contextlib.closing(conn):
                res = {**snapshot(conn), "skipped": True, "busy": True}
    if args.quiet:
        res = {k: res[k] for k in ("ok", "skipped", "busy", "totalIndexed")}
    return show_json(res)


def cmd_snapshot(args: argparse.Namespace) -> int:
    conn = open_existing(args.db)
    if conn is None:
        return show_json(NOT_READY)
    with contextlib.closing(conn):
        return show_json(snapshot(conn))


def cmd_upsert(args: argparse.Namespace) -> int:
    with contextlib.closing(open_db(args.db)) as conn:
        return show_json({"ok": True, "updated": [i.upper() for i in args.identifiers if fetch_one(conn, i.upper())]})


def cmd_get(args: argparse.Namespace) -> int:
    conn = open_existing(args.db)
    if conn is None:
        return show_json({**NOT_READY, "found": False})
    with contextlib.closing(conn):
        found = read_issue(conn, args.identifier)
        synced = int(gh.get_meta(conn, "last_sync_ms", "0") or 0)
        return show_json({"ok": True, "found": bool(found), "syncedAt": synced, **(found or {})})


def cmd_links(args: argparse.Namespace) -> int:
    conn = open_existing(args.db)
    if conn is None:
        return show_json({**NOT_READY, "issues": []})
    with contextlib.closing(conn):
        closes = tuple(int(n) for n in args.closes.split(",") if n.isdigit())
        return show_json({"ok": True, "issues": linear_links(conn, args.repo, args.number, args.text, closes)})


def need_cache(args: argparse.Namespace) -> sqlite3.Connection:
    conn = open_existing(args.db)
    if conn is None:
        raise RuntimeError("Linear cache not initialized. Run: linear-cache sync")
    return conn


def cmd_search(args: argparse.Namespace) -> int:
    conn = open_existing(args.db) if args.json else need_cache(args)
    if conn is None:
        return show_json({**NOT_READY, "items": []})
    with contextlib.closing(conn):
        items = search(conn, args.query, args.limit)
        if args.json:
            return show_json({"ok": True, "items": items})
        age = (gh.now_ms() - int(gh.get_meta(conn, "last_sync_ms", "0") or 0)) // 1000
        print(f"# Linear {gh.get_meta(conn, 'workspace')} · {len(items)} shown, synced {age}s ago")
        for it in items:
            who = f" (@{it['assignee']})" if it["assignee"] else ""
            print(f"{it['identifier']}  [{it['state']}]  {it['title']}{who}")
        return 0


def cmd_show(args: argparse.Namespace) -> int:
    with contextlib.closing(need_cache(args)) as conn:
        found = read_issue(conn, args.identifier)
    if not found:
        raise RuntimeError(f"{args.identifier.upper()} is not in the local cache")
    n = found["issue"]
    flat = panel_issue(n)
    print(f"# {n['identifier']} {flat['title']}")
    print(f"State: {flat['state']} | Team: {flat['team']} | Assignee: {flat['assignee'] or 'none'} | Updated: {n.get('updatedAt')}")
    labels = [l["name"] for l in nodes_of(n.get("labels"))]
    if labels:
        print(f"Labels: {', '.join(labels)}")
    if n.get("parent"):
        print(f"Parent: {n['parent']['identifier']} {n['parent'].get('title') or ''}")
    for child in n["children"]["nodes"]:
        print(f"Sub-issue: {child['identifier']} [{(child.get('state') or {}).get('name')}] {child['title']}")
    for link in found["github"]:
        print(f"GitHub: {link['repoName']}#{link['number']} [{link['kind']}/{link['state'] or '?'}] {link['title']}")
    print(f"URL: {flat['url']}\n\n{n.get('description') or '(no description)'}")
    if args.comments:
        for c in n["comments"]["nodes"]:
            print(f"\n@{person(c.get('user')) or person(c.get('externalUser'))} ({c.get('createdAt')}):\n{c.get('body')}")
    return 0


def cmd_vacuum(args: argparse.Namespace) -> int:
    if not args.db.exists():
        return show_json(NOT_READY)
    return show_json(gh.vacuum_db(args.db, ("issues_fts", "comments_fts")))


def identifier_arg(value: str) -> str:
    if not IDENTIFIER_RE.match(value):
        raise argparse.ArgumentTypeError(f"`{value}` is not an identifier like ENG-123")
    return value


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="linear-cache", description="Local SQLite + FTS5 cache for Linear issues")
    ap.add_argument("--db", type=Path, default=DB_PATH, help="Override SQLite DB path")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("sync", help="Fetch what changed in Linear")
    p.add_argument("--max-age", type=int, default=0, help="Skip if synced within N seconds")
    p.add_argument("--non-blocking", action="store_true", help="Don't wait for another sync")
    p.add_argument("--quiet", action="store_true", help="Print the outcome without the issues")
    p.set_defaults(func=cmd_sync)

    p = sub.add_parser("snapshot", help="Teams and open issues as JSON, without asking Linear")
    p.set_defaults(func=cmd_snapshot)

    p = sub.add_parser("upsert", help="Refresh specific issues and their comments")
    p.add_argument("identifiers", nargs="+", type=identifier_arg)
    p.set_defaults(func=cmd_upsert)

    p = sub.add_parser("get", help="One issue with its comments and GitHub links, as JSON")
    p.add_argument("identifier", type=identifier_arg)
    p.set_defaults(func=cmd_get)

    p = sub.add_parser("links", help="Linear issues of a GitHub PR or issue, as JSON")
    p.add_argument("--repo", required=True, help="owner/name")
    p.add_argument("--text", default="", help="More text to look for identifiers in")
    p.add_argument("--closes", default="", help="Numbers of the GitHub issues it closes, comma-separated")
    p.add_argument("number", type=int)
    p.set_defaults(func=cmd_links)

    p = sub.add_parser("search", help="Full-text search of issues and comments, closed ones too")
    p.add_argument("query", nargs="?", default="")
    p.add_argument("--limit", type=int, default=15)
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_search)

    p = sub.add_parser("show", help="Show a cached issue")
    p.add_argument("identifier", type=identifier_arg)
    p.add_argument("--comments", action="store_true")
    p.set_defaults(func=cmd_show)

    p = sub.add_parser("vacuum", help="Optimize the FTS5 indexes and shrink the SQLite file")
    p.set_defaults(func=cmd_vacuum)

    args = ap.parse_args(argv)
    args.db = Path(args.db).expanduser()
    try:
        return args.func(args)
    except Exception as exc:
        if args.cmd == "show" or (args.cmd == "search" and not args.json):
            print(f"Error: {exc}", file=sys.stderr)
        else:
            print(json.dumps({"ok": False, "error": str(exc), "notConnected": isinstance(exc, NotConnected)}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
