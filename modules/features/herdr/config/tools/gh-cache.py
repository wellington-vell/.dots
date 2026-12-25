#!/usr/bin/env python3
"""Local SQLite + FTS5 cache and search index for GitHub Issues & PRs.

GitHub stays the source of truth; this tool mirrors a repository's issues, PRs,
comments, labels, references, and metadata into ~/.cache/herdr-gh/<owner>__<repo>.sqlite
using WAL mode and FTS5 (unicode61 remove_diacritics 2) for instant local search
from both Herdr panels and coding agents.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import contextlib
import fcntl
import io
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

SCHEMA_VERSION = "1"
CACHE_DIR = Path(os.environ.get("HERDR_GH_CACHE_DIR") or (Path.home() / ".cache" / "herdr-gh"))

CHECK_PASS = {"SUCCESS", "NEUTRAL", "SKIPPED"}
CHECK_FAIL = {
    "FAILURE",
    "CANCELLED",
    "TIMED_OUT",
    "ACTION_REQUIRED",
    "STARTUP_FAILURE",
    "STALE",
    "ERROR",
}
TRANSIENT_RE = re.compile(
    r"HTTP 50[234]|Gateway Time-?out|Bad Gateway|Service Unavailable|EOF|connection reset",
    re.I,
)
REF_RE = re.compile(
    r"(?P<verb>\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+)?#(?P<num>\d+)\b",
    re.I,
)
SLUG_RE = re.compile(r"github\.com[:/]([^/\s]+/[^/\s]+?)(?:\.git)?/?$", re.I)

# ---------------------------------------------------------------------------
# GraphQL queries
# ---------------------------------------------------------------------------

PR_OPEN_FIELDS = """
  number title body url state isDraft locked
  headRefName baseRefName additions deletions
  createdAt updatedAt closedAt mergedAt reviewDecision
  milestone { title }
  stackEntry { position }
  stack { number size }
  author { login }
  assignees(first: 10) { nodes { login } }
  reviewRequests(first: 10) { nodes { requestedReviewer { ... on User { login } } } }
  labels(first: 15) { nodes { name color } }
  comments { totalCount }
  closingIssuesReferences(first: 10) { nodes { number } }
  commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 50) {
    checkRunCountsByState { state count }
    statusContextCountsByState { state count }
    nodes {
      __typename
      ... on CheckRun { name status conclusion detailsUrl }
      ... on StatusContext { context state targetUrl }
    }
  } } } } }
"""

PR_HISTORY_FIELDS = """
  number title body url state isDraft locked
  headRefName baseRefName additions deletions
  createdAt updatedAt closedAt mergedAt reviewDecision
  milestone { title }
  stackEntry { position }
  stack { number size }
  author { login }
  assignees(first: 10) { nodes { login } }
  reviewRequests(first: 10) { nodes { requestedReviewer { ... on User { login } } } }
  labels(first: 15) { nodes { name color } }
  comments { totalCount }
  closingIssuesReferences(first: 10) { nodes { number } }
"""

ISSUE_FIELDS = """
  number title body url state locked
  createdAt updatedAt closedAt
  milestone { title }
  parent { number }
  subIssuesSummary { total completed }
  author { login }
  assignees(first: 10) { nodes { login } }
  labels(first: 15) { nodes { name color } }
  comments { totalCount }
  closedByPullRequestsReferences(first: 10) {
    nodes { number title state isDraft url }
  }
"""

GQL_META = """
query($owner:String!, $name:String!) {
  viewer { login }
  repository(owner:$owner, name:$name) {
    labels(first:100, orderBy:{field:NAME, direction:ASC}) { nodes { name color } }
    assignableUsers(first:100) { nodes { login name } }
    milestones(first:30, states:OPEN) { nodes { title } }
    refs(refPrefix:"refs/heads/", first:30) { nodes { name } }
  }
}
"""

GQL_OPEN_PRS = f"""
query($owner:String!, $name:String!, $first:Int!, $after:String, $dir:OrderDirection = DESC) {{
  repository(owner:$owner, name:$name) {{
    pullRequests(states:OPEN, first:$first, after:$after, orderBy:{{field:CREATED_AT, direction:$dir}}) {{
      totalCount
      pageInfo {{ hasNextPage endCursor }}
      nodes {{ {PR_OPEN_FIELDS} }}
    }}
  }}
}}
"""

GQL_OPEN_ISSUES = f"""
query($owner:String!, $name:String!, $first:Int!, $after:String) {{
  repository(owner:$owner, name:$name) {{
    issues(states:OPEN, first:$first, after:$after, orderBy:{{field:CREATED_AT, direction:DESC}}) {{
      totalCount
      pageInfo {{ hasNextPage endCursor }}
      nodes {{ {ISSUE_FIELDS} }}
    }}
  }}
}}
"""

GQL_DELTA_PRS = f"""
query($owner:String!, $name:String!, $first:Int!, $after:String) {{
  repository(owner:$owner, name:$name) {{
    pullRequests(first:$first, after:$after, orderBy:{{field:UPDATED_AT, direction:DESC}}) {{
      pageInfo {{ hasNextPage endCursor }}
      nodes {{ {PR_HISTORY_FIELDS} }}
    }}
  }}
}}
"""

GQL_DELTA_ISSUES = f"""
query($owner:String!, $name:String!, $first:Int!, $after:String) {{
  repository(owner:$owner, name:$name) {{
    issues(first:$first, after:$after, orderBy:{{field:UPDATED_AT, direction:DESC}}) {{
      pageInfo {{ hasNextPage endCursor }}
      nodes {{ {ISSUE_FIELDS} }}
    }}
  }}
}}
"""

GQL_DELTA_BOTH = f"""
query($owner:String!, $name:String!, $prFirst:Int!, $issFirst:Int!, $since:DateTime!) {{
  repository(owner:$owner, name:$name) {{
    openIssues: issues(states:OPEN) {{ totalCount }}
    pullRequests(first:$prFirst, orderBy:{{field:UPDATED_AT, direction:DESC}}) {{
      pageInfo {{ hasNextPage endCursor }}
      nodes {{ {PR_HISTORY_FIELDS} }}
    }}
    issues(first:$issFirst, filterBy:{{since:$since}}, orderBy:{{field:UPDATED_AT, direction:DESC}}) {{
      pageInfo {{ hasNextPage endCursor }}
      nodes {{ {ISSUE_FIELDS} }}
    }}
  }}
}}
"""

GQL_BACKFILL_PRS = f"""
query($owner:String!, $name:String!, $first:Int!, $after:String) {{
  repository(owner:$owner, name:$name) {{
    pullRequests(states:[CLOSED, MERGED], first:$first, after:$after, orderBy:{{field:UPDATED_AT, direction:DESC}}) {{
      totalCount
      pageInfo {{ hasNextPage endCursor }}
      nodes {{ {PR_HISTORY_FIELDS} }}
    }}
  }}
}}
"""

GQL_BACKFILL_ISSUES = f"""
query($owner:String!, $name:String!, $first:Int!, $after:String) {{
  repository(owner:$owner, name:$name) {{
    issues(states:CLOSED, first:$first, after:$after, orderBy:{{field:UPDATED_AT, direction:DESC}}) {{
      totalCount
      pageInfo {{ hasNextPage endCursor }}
      nodes {{ {ISSUE_FIELDS} }}
    }}
  }}
}}
"""

COMMENT_PAGE_FRAGMENT = """
fragment CommentPage on IssueCommentConnection {
  pageInfo { hasNextPage endCursor }
  nodes { id author { login } body createdAt updatedAt }
}
"""

GQL_ITEM_COMMENTS = f"""
query($owner:String!, $name:String!, $num:Int!, $after:String) {{
  repository(owner:$owner, name:$name) {{
    issueOrPullRequest(number:$num) {{
      ... on PullRequest {{ commentItems: comments(first: 100, after: $after) {{ ...CommentPage }} }}
      ... on Issue {{ commentItems: comments(first: 100, after: $after) {{ ...CommentPage }} }}
    }}
  }}
}}
{COMMENT_PAGE_FRAGMENT}"""

GQL_SINGLE_ITEM = f"""
query($owner:String!, $name:String!, $num:Int!) {{
  repository(owner:$owner, name:$name) {{
    issueOrPullRequest(number:$num) {{
      __typename
      ... on PullRequest {{
        {PR_OPEN_FIELDS}
        commentItems: comments(first: 100) {{ ...CommentPage }}
      }}
      ... on Issue {{
        {ISSUE_FIELDS}
        commentItems: comments(first: 100) {{ ...CommentPage }}
      }}
    }}
  }}
}}
{COMMENT_PAGE_FRAGMENT}"""

# ---------------------------------------------------------------------------
# Utilities
# ---------------------------------------------------------------------------


def now_ms() -> int:
    return int(time.time() * 1000)


def iso_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_iso_ms(value: str | None) -> int:
    if not value:
        return 0
    s = str(value).strip()
    if not s:
        return 0
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        return int(datetime.fromisoformat(s).timestamp() * 1000)
    except ValueError:
        return 0


def detect_repo_slug(cwd: str | None = None) -> str | None:
    try:
        res = subprocess.run(
            ["git", "remote", "get-url", "origin"],
            cwd=cwd or os.getcwd(),
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        if res.returncode == 0:
            m = SLUG_RE.search(res.stdout.strip())
            if m:
                return m.group(1)
    except Exception:
        pass
    return None


def db_path_for(slug: str, override: str | None = None) -> Path:
    if override:
        p = Path(override).expanduser()
        p.parent.mkdir(parents=True, exist_ok=True)
        return p
    safe = re.sub(r"[^A-Za-z0-9._-]", "_", slug.replace("/", "__"))
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    return CACHE_DIR / f"{safe}.sqlite"


@contextlib.contextmanager
def file_lock(lock_path: Path, blocking: bool = True, timeout: float = 15.0):
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o644)
    acquired = False
    try:
        if not blocking:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                acquired = True
            except BlockingIOError:
                acquired = False
        else:
            deadline = time.monotonic() + timeout
            while True:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    acquired = True
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        acquired = False
                        break
                    time.sleep(0.08)
        yield acquired
    finally:
        if acquired:
            with contextlib.suppress(OSError):
                fcntl.flock(fd, fcntl.LOCK_UN)
        with contextlib.suppress(OSError):
            os.close(fd)


def run_gh(args: list[str], cwd: str | None = None, timeout: int = 35) -> str:
    last_err = ""
    for attempt in range(2):
        res = subprocess.run(
            ["gh", *args],
            cwd=cwd or None,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        if res.returncode == 0:
            return res.stdout
        last_err = (res.stderr or res.stdout or f"gh exited {res.returncode}").strip()
        if attempt == 0 and TRANSIENT_RE.search(last_err):
            time.sleep(0.6)
            continue
        break
    first_line = last_err.splitlines()[0] if last_err else "gh command failed"
    raise RuntimeError(first_line[:200])


def run_graphql(query: str, variables: dict[str, Any], cwd: str | None = None, timeout: int = 35) -> dict[str, Any]:
    args = ["api", "graphql", "-f", f"query={query}"]
    for key, val in variables.items():
        if val is None:
            continue
        if isinstance(val, int):
            args.extend(["-F", f"{key}={val}"])
        else:
            args.extend(["-f", f"{key}={val}"])
    raw = run_gh(args, cwd=cwd, timeout=timeout)
    parsed = json.loads(raw or "{}")
    if parsed.get("errors") and not parsed.get("data"):
        msg = parsed["errors"][0].get("message", "GraphQL error")
        raise RuntimeError(msg)
    return parsed


# ---------------------------------------------------------------------------
# Database schema & migrations
# ---------------------------------------------------------------------------


def open_db(path: Path, readonly: bool = False) -> sqlite3.Connection:
    if not readonly:
        path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path), timeout=10.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 5000")
    if readonly:
        return conn
    mode_row = conn.execute("PRAGMA journal_mode").fetchone()
    if not mode_row or str(mode_row[0]).lower() != "wal":
        conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA synchronous = NORMAL")
    ensure_schema(conn)
    return conn


def _schema_ready(conn: sqlite3.Connection) -> bool:
    try:
        row = conn.execute("SELECT value FROM meta WHERE key = 'schema_version'").fetchone()
        if not row or str(row["value"]) != SCHEMA_VERSION:
            return False
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(items)").fetchall()}
        return "linked_prs_json" in cols
    except sqlite3.OperationalError:
        return False


def ensure_schema(conn: sqlite3.Connection) -> None:
    if _schema_ready(conn):
        return
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS meta (
          key   TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS items (
          number               INTEGER PRIMARY KEY,
          kind                 TEXT NOT NULL CHECK (kind IN ('pr', 'issue')),
          state                TEXT NOT NULL,
          draft                INTEGER NOT NULL DEFAULT 0,
          locked               INTEGER NOT NULL DEFAULT 0,
          title                TEXT NOT NULL,
          body                 TEXT NOT NULL DEFAULT '',
          url                  TEXT NOT NULL DEFAULT '',
          author               TEXT NOT NULL DEFAULT '',
          assignees_json       TEXT NOT NULL DEFAULT '[]',
          review_requests_json TEXT NOT NULL DEFAULT '[]',
          labels_json          TEXT NOT NULL DEFAULT '[]',
          labels_text          TEXT NOT NULL DEFAULT '',
          milestone            TEXT NOT NULL DEFAULT '',
          branch               TEXT NOT NULL DEFAULT '',
          base                 TEXT NOT NULL DEFAULT '',
          additions            INTEGER NOT NULL DEFAULT 0,
          deletions            INTEGER NOT NULL DEFAULT 0,
          comments_count       INTEGER NOT NULL DEFAULT 0,
          review_decision      TEXT NOT NULL DEFAULT '',
          ci                   TEXT NOT NULL DEFAULT 'none',
          checks_json          TEXT NOT NULL DEFAULT '{}',
          failed_json          TEXT NOT NULL DEFAULT '[]',
          stack_json           TEXT,
          linked_prs_json      TEXT NOT NULL DEFAULT '[]',
          parent_number        INTEGER,
          sub_total            INTEGER NOT NULL DEFAULT 0,
          sub_completed        INTEGER NOT NULL DEFAULT 0,
          created_at           TEXT NOT NULL DEFAULT '',
          created_ms           INTEGER NOT NULL DEFAULT 0,
          updated_at           TEXT NOT NULL DEFAULT '',
          updated_ms           INTEGER NOT NULL DEFAULT 0,
          closed_at            TEXT,
          merged_at            TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_items_kind_state_created
          ON items(kind, state, created_ms DESC, number DESC);
        CREATE INDEX IF NOT EXISTS idx_items_kind_state_updated
          ON items(kind, state, updated_ms DESC, number DESC);
        CREATE INDEX IF NOT EXISTS idx_items_parent
          ON items(parent_number);

        CREATE TABLE IF NOT EXISTS comments (
          id          TEXT PRIMARY KEY,
          item_number INTEGER NOT NULL,
          author      TEXT NOT NULL DEFAULT '',
          body        TEXT NOT NULL DEFAULT '',
          created_at  TEXT NOT NULL DEFAULT '',
          updated_at  TEXT NOT NULL DEFAULT ''
        );

        CREATE INDEX IF NOT EXISTS idx_comments_item
          ON comments(item_number, created_at);

        CREATE TABLE IF NOT EXISTS refs (
          from_number INTEGER NOT NULL,
          to_number   INTEGER NOT NULL,
          kind        TEXT NOT NULL,
          PRIMARY KEY (from_number, to_number, kind)
        );

        CREATE INDEX IF NOT EXISTS idx_refs_to ON refs(to_number);

        CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
          number UNINDEXED,
          title,
          body,
          labels,
          branch,
          author,
          tokenize = 'unicode61 remove_diacritics 2'
        );

        CREATE VIRTUAL TABLE IF NOT EXISTS comments_fts USING fts5(
          comment_id UNINDEXED,
          item_number UNINDEXED,
          author,
          body,
          tokenize = 'unicode61 remove_diacritics 2'
        );
        """
    )
    cols = {r["name"] for r in conn.execute("PRAGMA table_info(items)").fetchall()}
    with conn:
        if "linked_prs_json" not in cols:
            conn.execute("ALTER TABLE items ADD COLUMN linked_prs_json TEXT NOT NULL DEFAULT '[]'")
        conn.execute(
            "INSERT OR REPLACE INTO meta(key, value) VALUES('schema_version', ?)",
            (SCHEMA_VERSION,),
        )


def get_meta(conn: sqlite3.Connection, key: str, default: str = "") -> str:
    row = conn.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
    return str(row["value"]) if row else default


def set_meta(conn: sqlite3.Connection, key: str, value: Any) -> None:
    conn.execute("INSERT OR REPLACE INTO meta(key, value) VALUES(?, ?)", (key, str(value)))


# ---------------------------------------------------------------------------
# Normalization & upsert
# ---------------------------------------------------------------------------


def summarize_checks(contexts: dict[str, Any] | None) -> tuple[str, dict[str, int], list[dict[str, Any]]]:
    counts = {"pass": 0, "fail": 0, "pending": 0}
    failed: list[dict[str, Any]] = []
    if not contexts:
        return "none", counts, failed

    nodes = contexts.get("nodes") or []
    for c in nodes:
        if not c:
            continue
        result = str(c.get("conclusion") or c.get("state") or "").upper()
        if result in CHECK_FAIL:
            failed.append(
                {
                    "name": c.get("name") or c.get("context") or "check",
                    "url": c.get("detailsUrl") or c.get("targetUrl") or None,
                }
            )

    by_state = (contexts.get("checkRunCountsByState") or []) + (
        contexts.get("statusContextCountsByState") or []
    )
    if by_state:
        for entry in by_state:
            cnt = int(entry.get("count") or 0)
            if not cnt:
                continue
            st = str(entry.get("state") or "").upper()
            if st in CHECK_PASS:
                counts["pass"] += cnt
            elif st in CHECK_FAIL:
                counts["fail"] += cnt
            else:
                counts["pending"] += cnt
    else:
        for c in nodes:
            if not c:
                continue
            result = str(c.get("conclusion") or c.get("state") or "").upper()
            if result in CHECK_FAIL:
                counts["fail"] += 1
            elif (
                c.get("__typename") == "CheckRun" and str(c.get("status") or "").upper() != "COMPLETED"
            ) or result in ("PENDING", "EXPECTED"):
                counts["pending"] += 1
            else:
                counts["pass"] += 1

    ci = (
        "fail"
        if counts["fail"] > 0
        else "pending"
        if counts["pending"] > 0
        else "pass"
        if counts["pass"] > 0
        else "none"
    )
    return ci, counts, failed


def extract_refs(from_num: int, text: str) -> list[tuple[int, int, str]]:
    out: set[tuple[int, int, str]] = set()
    for m in REF_RE.finditer(text or ""):
        to_num = int(m.group("num"))
        if to_num <= 0 or to_num == from_num:
            continue
        kind = "closes" if m.group("verb") else "mentions"
        out.add((from_num, to_num, kind))
    return list(out)


def normalize_pr(node: dict[str, Any], preserve_ci: bool = False) -> dict[str, Any]:
    labels = [
        {"name": l["name"], "color": l.get("color") or ""}
        for l in ((node.get("labels") or {}).get("nodes") or [])
        if l and l.get("name")
    ]
    assignees = [
        u["login"]
        for u in ((node.get("assignees") or {}).get("nodes") or [])
        if u and u.get("login")
    ]
    review_reqs = [
        (r.get("requestedReviewer") or {}).get("login")
        for r in ((node.get("reviewRequests") or {}).get("nodes") or [])
        if r and (r.get("requestedReviewer") or {}).get("login")
    ]
    stack_raw = node.get("stack")
    stack_entry = node.get("stackEntry")
    stack = (
        {
            "number": int(stack_raw.get("number") or 0),
            "size": int(stack_raw.get("size") or 0),
            "position": int((stack_entry or {}).get("position") or 0),
        }
        if stack_raw and stack_raw.get("size")
        else None
    )
    commits_nodes = (node.get("commits") or {}).get("nodes") or []
    contexts = None
    if commits_nodes:
        contexts = ((commits_nodes[0] or {}).get("commit") or {}).get("statusCheckRollup") or {}
        contexts = contexts.get("contexts")
    ci, checks, failed = summarize_checks(contexts)
    closing_issues = [
        int(x["number"])
        for x in ((node.get("closingIssuesReferences") or {}).get("nodes") or [])
        if x and x.get("number")
    ]
    created_at = node.get("createdAt") or ""
    updated_at = node.get("updatedAt") or ""
    return {
        "number": int(node["number"]),
        "kind": "pr",
        "state": str(node.get("state") or "OPEN").upper(),
        "draft": 1 if node.get("isDraft") else 0,
        "locked": 1 if node.get("locked") else 0,
        "title": node.get("title") or "",
        "body": node.get("body") or "",
        "url": node.get("url") or "",
        "author": (node.get("author") or {}).get("login") or "",
        "assignees_json": json.dumps(assignees),
        "review_requests_json": json.dumps(review_reqs),
        "labels_json": json.dumps(labels),
        "labels_text": " ".join(l["name"] for l in labels),
        "milestone": (node.get("milestone") or {}).get("title") or "",
        "branch": node.get("headRefName") or "",
        "base": node.get("baseRefName") or "",
        "additions": int(node.get("additions") or 0),
        "deletions": int(node.get("deletions") or 0),
        "comments_count": int((node.get("comments") or {}).get("totalCount") or 0),
        "review_decision": node.get("reviewDecision") or "",
        "ci": ci,
        "checks_json": json.dumps(checks),
        "failed_json": json.dumps(failed),
        "stack_json": json.dumps(stack) if stack else None,
        "linked_prs_json": "[]",
        "parent_number": None,
        "sub_total": 0,
        "sub_completed": 0,
        "created_at": created_at,
        "created_ms": parse_iso_ms(created_at),
        "updated_at": updated_at,
        "updated_ms": parse_iso_ms(updated_at),
        "closed_at": node.get("closedAt"),
        "merged_at": node.get("mergedAt"),
        "_preserve_ci": preserve_ci and contexts is None,
        "_closing_issues": closing_issues,
    }


def normalize_issue(node: dict[str, Any]) -> dict[str, Any]:
    labels = [
        {"name": l["name"], "color": l.get("color") or ""}
        for l in ((node.get("labels") or {}).get("nodes") or [])
        if l and l.get("name")
    ]
    assignees = [
        u["login"]
        for u in ((node.get("assignees") or {}).get("nodes") or [])
        if u and u.get("login")
    ]
    linked_prs = [
        {
            "number": int(p["number"]),
            "title": p.get("title") or "",
            "state": str(p.get("state") or "OPEN").upper(),
            "draft": bool(p.get("isDraft")),
            "url": p.get("url") or "",
        }
        for p in ((node.get("closedByPullRequestsReferences") or {}).get("nodes") or [])
        if p and p.get("number")
    ]
    parent = node.get("parent") or {}
    sub = node.get("subIssuesSummary") or {}
    created_at = node.get("createdAt") or ""
    updated_at = node.get("updatedAt") or ""
    return {
        "number": int(node["number"]),
        "kind": "issue",
        "state": str(node.get("state") or "OPEN").upper(),
        "draft": 0,
        "locked": 1 if node.get("locked") else 0,
        "title": node.get("title") or "",
        "body": node.get("body") or "",
        "url": node.get("url") or "",
        "author": (node.get("author") or {}).get("login") or "",
        "assignees_json": json.dumps(assignees),
        "review_requests_json": "[]",
        "labels_json": json.dumps(labels),
        "labels_text": " ".join(l["name"] for l in labels),
        "milestone": (node.get("milestone") or {}).get("title") or "",
        "branch": "",
        "base": "",
        "additions": 0,
        "deletions": 0,
        "comments_count": int((node.get("comments") or {}).get("totalCount") or 0),
        "review_decision": "",
        "ci": "none",
        "checks_json": "{}",
        "failed_json": "[]",
        "stack_json": None,
        "linked_prs_json": json.dumps(linked_prs),
        "parent_number": int(parent["number"]) if parent.get("number") else None,
        "sub_total": int(sub.get("total") or 0),
        "sub_completed": int(sub.get("completed") or 0),
        "created_at": created_at,
        "created_ms": parse_iso_ms(created_at),
        "updated_at": updated_at,
        "updated_ms": parse_iso_ms(updated_at),
        "closed_at": node.get("closedAt"),
        "merged_at": None,
        "_preserve_ci": False,
        "_closing_issues": [],
    }


_ITEM_COMPARE_COLS = (
    "kind",
    "state",
    "draft",
    "locked",
    "title",
    "body",
    "url",
    "author",
    "assignees_json",
    "review_requests_json",
    "labels_json",
    "labels_text",
    "milestone",
    "branch",
    "base",
    "additions",
    "deletions",
    "comments_count",
    "review_decision",
    "ci",
    "checks_json",
    "failed_json",
    "stack_json",
    "linked_prs_json",
    "parent_number",
    "sub_total",
    "sub_completed",
    "updated_ms",
    "closed_at",
    "merged_at",
)
_ITEM_SELECT_SQL = f"SELECT {', '.join(_ITEM_COMPARE_COLS)} FROM items WHERE number = ?"


def _item_unchanged(existing: sqlite3.Row, row: dict[str, Any]) -> bool:
    for col in _ITEM_COMPARE_COLS:
        if existing[col] != row[col]:
            return False
    return True


def upsert_items(conn: sqlite3.Connection, rows: list[dict[str, Any]]) -> int:
    if not rows:
        return 0
    written = 0
    for r in rows:
        num = r["number"]
        existing = conn.execute(_ITEM_SELECT_SQL, (num,)).fetchone()
        # A sync that began before an edit may finish after the edit's own upsert: keep the newer row.
        if existing and r["updated_ms"] and (existing["updated_ms"] or 0) > r["updated_ms"]:
            continue
        if existing and r.get("_preserve_ci"):
            r["ci"] = existing["ci"]
            r["checks_json"] = existing["checks_json"]
            r["failed_json"] = existing["failed_json"]
        if existing and _item_unchanged(existing, r):
            continue

        conn.execute(
            """
            INSERT INTO items (
              number, kind, state, draft, locked, title, body, url, author,
              assignees_json, review_requests_json, labels_json, labels_text,
              milestone, branch, base, additions, deletions, comments_count,
              review_decision, ci, checks_json, failed_json, stack_json,
              linked_prs_json, parent_number, sub_total, sub_completed,
              created_at, created_ms, updated_at, updated_ms, closed_at, merged_at
            ) VALUES (
              :number, :kind, :state, :draft, :locked, :title, :body, :url, :author,
              :assignees_json, :review_requests_json, :labels_json, :labels_text,
              :milestone, :branch, :base, :additions, :deletions, :comments_count,
              :review_decision, :ci, :checks_json, :failed_json, :stack_json,
              :linked_prs_json, :parent_number, :sub_total, :sub_completed,
              :created_at, :created_ms, :updated_at, :updated_ms, :closed_at, :merged_at
            )
            ON CONFLICT(number) DO UPDATE SET
              kind=excluded.kind, state=excluded.state, draft=excluded.draft,
              locked=excluded.locked, title=excluded.title, body=excluded.body,
              url=excluded.url, author=excluded.author,
              assignees_json=excluded.assignees_json,
              review_requests_json=excluded.review_requests_json,
              labels_json=excluded.labels_json, labels_text=excluded.labels_text,
              milestone=excluded.milestone, branch=excluded.branch, base=excluded.base,
              additions=excluded.additions, deletions=excluded.deletions,
              comments_count=excluded.comments_count,
              review_decision=excluded.review_decision,
              ci=excluded.ci, checks_json=excluded.checks_json,
              failed_json=excluded.failed_json, stack_json=excluded.stack_json,
              linked_prs_json=excluded.linked_prs_json,
              parent_number=excluded.parent_number,
              sub_total=excluded.sub_total, sub_completed=excluded.sub_completed,
              created_at=excluded.created_at, created_ms=excluded.created_ms,
              updated_at=excluded.updated_at, updated_ms=excluded.updated_ms,
              closed_at=excluded.closed_at, merged_at=excluded.merged_at
            """,
            r,
        )
        conn.execute("DELETE FROM items_fts WHERE number = ?", (num,))
        conn.execute(
            "INSERT INTO items_fts(number, title, body, labels, branch, author) VALUES(?, ?, ?, ?, ?, ?)",
            (num, r["title"], r["body"], r["labels_text"], f"{r['branch']} {r['base']}".strip(), r["author"]),
        )
        conn.execute("DELETE FROM refs WHERE from_number = ?", (num,))
        ref_rows = extract_refs(num, f"{r['title']}\n{r['body']}")
        for to_num in r.get("_closing_issues") or []:
            if to_num > 0 and to_num != num:
                ref_rows.append((num, int(to_num), "closes"))
        if r.get("parent_number"):
            ref_rows.append((num, int(r["parent_number"]), "parent"))
        if ref_rows:
            conn.executemany(
                "INSERT OR IGNORE INTO refs(from_number, to_number, kind) VALUES(?, ?, ?)",
                ref_rows,
            )
        written += 1
    return written


def upsert_comments(conn: sqlite3.Connection, comments: list[dict[str, Any]]) -> int:
    if not comments:
        return 0
    written = 0
    for c in comments:
        cid = str(c["id"])
        item_num = int(c["item_number"])
        author = str(c.get("author") or "")
        body = str(c.get("body") or "")
        updated_at = c.get("updated_at") or ""
        existing = conn.execute(
            "SELECT author, body, updated_at FROM comments WHERE id = ?", (cid,)
        ).fetchone()
        if (
            existing
            and existing["author"] == author
            and existing["body"] == body
            and existing["updated_at"] == updated_at
        ):
            continue
        conn.execute(
            """
            INSERT INTO comments(id, item_number, author, body, created_at, updated_at)
            VALUES(?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              author=excluded.author, body=excluded.body, updated_at=excluded.updated_at
            """,
            (cid, item_num, author, body, c.get("created_at") or "", updated_at),
        )
        conn.execute("DELETE FROM comments_fts WHERE comment_id = ?", (cid,))
        conn.execute(
            "INSERT INTO comments_fts(comment_id, item_number, author, body) VALUES(?, ?, ?, ?)",
            (cid, item_num, author, body),
        )
        ref_rows = extract_refs(item_num, body)
        if ref_rows:
            conn.executemany(
                "INSERT OR IGNORE INTO refs(from_number, to_number, kind) VALUES(?, ?, ?)",
                ref_rows,
            )
        written += 1
    return written


# ---------------------------------------------------------------------------
# Sync routines
# ---------------------------------------------------------------------------


def sync_repo_meta(conn: sqlite3.Connection, owner: str, name: str, cwd: str | None) -> dict[str, Any]:
    parsed = run_graphql(GQL_META, {"owner": owner, "name": name}, cwd=cwd, timeout=25)
    data = parsed.get("data") or {}
    repo = data.get("repository") or {}
    meta_obj = {
        "viewer": (data.get("viewer") or {}).get("login") or "",
        "labels": [
            {"name": l["name"], "color": l.get("color") or ""}
            for l in ((repo.get("labels") or {}).get("nodes") or [])
            if l and l.get("name")
        ],
        "users": [
            {"login": u["login"], "name": u.get("name") or ""}
            for u in ((repo.get("assignableUsers") or {}).get("nodes") or [])
            if u and u.get("login")
        ],
        "milestones": [
            {"title": m["title"]}
            for m in ((repo.get("milestones") or {}).get("nodes") or [])
            if m and m.get("title")
        ],
        "branches": [
            b["name"]
            for b in ((repo.get("refs") or {}).get("nodes") or [])
            if b and b.get("name")
        ],
    }
    with conn:
        set_meta(conn, "viewer", meta_obj["viewer"])
        set_meta(conn, "meta_json", json.dumps(meta_obj))
        set_meta(conn, "meta_synced_at", now_ms())
    return meta_obj


# GitHub takes about a second for every 15 open PRs with their checks, however they are paged.
OPEN_PRS_PAGE = 30


def _fetch_open_prs(
    owner: str, name: str, cwd: str | None, max_pages: int = 9, expected: int = 0
) -> tuple[int, list[dict[str, Any]]]:
    """All open PRs and how many GitHub says there are. A page is only reached through the one before,
    so when more than one is `expected`, the list is read from both ends at once."""

    def page(direction: str, cursor: str | None = None) -> dict[str, Any]:
        parsed = run_graphql(
            GQL_OPEN_PRS,
            {"owner": owner, "name": name, "first": OPEN_PRS_PAGE, "after": cursor, "dir": direction},
            cwd=cwd,
        )
        return ((parsed.get("data") or {}).get("repository") or {}).get("pullRequests") or {}

    found: dict[int, dict[str, Any]] = {}

    def keep(conn: dict[str, Any]) -> None:
        for n in conn.get("nodes") or []:
            if n:
                found.setdefault(n["number"], normalize_pr(n))

    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        oldest = pool.submit(page, "ASC") if expected > OPEN_PRS_PAGE else None
        newest = page("DESC")
        keep(newest)
        if oldest is not None:
            keep(oldest.result())
    total = int(newest.get("totalCount") or 0)
    for _ in range(max_pages - 1):
        pi = newest.get("pageInfo") or {}
        if len(found) >= total or not pi.get("hasNextPage") or not pi.get("endCursor"):
            break
        newest = page("DESC", pi["endCursor"])
        keep(newest)
    return total, list(found.values())


def _fetch_open_issues(
    owner: str, name: str, cwd: str | None, max_pages: int = 5
) -> tuple[int, list[dict[str, Any]]]:
    open_issues: list[dict[str, Any]] = []
    iss_total = 0
    cursor = None
    for _ in range(max_pages):
        parsed = run_graphql(
            GQL_OPEN_ISSUES, {"owner": owner, "name": name, "first": 100, "after": cursor}, cwd=cwd
        )
        iss_conn = ((parsed.get("data") or {}).get("repository") or {}).get("issues") or {}
        iss_total = int(iss_conn.get("totalCount") or 0)
        nodes = [n for n in (iss_conn.get("nodes") or []) if n]
        open_issues.extend(normalize_issue(n) for n in nodes)
        pi = iss_conn.get("pageInfo") or {}
        if not pi.get("hasNextPage") or not pi.get("endCursor"):
            break
        cursor = pi["endCursor"]
    return iss_total, open_issues


def fetch_all_open(
    conn: sqlite3.Connection,
    owner: str,
    name: str,
    cwd: str | None,
    max_pages: int = 5,
) -> tuple[int, int, set[int], set[int]]:
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        pr_fut = pool.submit(_fetch_open_prs, owner, name, cwd, max_pages)
        iss_fut = pool.submit(_fetch_open_issues, owner, name, cwd, max_pages)
        pr_total, open_prs = pr_fut.result()
        iss_total, open_issues = iss_fut.result()

    with conn:
        upsert_items(conn, open_prs)
        upsert_items(conn, open_issues)
        set_meta(conn, "pr_open_total", pr_total)
        set_meta(conn, "issue_open_total", iss_total)

    return pr_total, iss_total, {p["number"] for p in open_prs}, {i["number"] for i in open_issues}


def _fetch_delta_prs(
    owner: str, name: str, since_ms: int, cwd: str | None, max_pages: int = 4, cursor: str | None = None
) -> tuple[list[dict[str, Any]], bool]:
    """Items updated since `since_ms`, and whether that is all of them (False: `max_pages` cut it short)."""
    pr_rows: list[dict[str, Any]] = []
    for _ in range(max_pages):
        parsed = run_graphql(
            GQL_DELTA_PRS, {"owner": owner, "name": name, "first": 50, "after": cursor}, cwd=cwd
        )
        pr_conn = ((parsed.get("data") or {}).get("repository") or {}).get("pullRequests") or {}
        nodes = [n for n in (pr_conn.get("nodes") or []) if n]
        stop = False
        for n in nodes:
            if parse_iso_ms(n.get("updatedAt")) < since_ms:
                stop = True
                break
            pr_rows.append(normalize_pr(n, preserve_ci=True))
        pi = pr_conn.get("pageInfo") or {}
        if stop or not pi.get("hasNextPage") or not pi.get("endCursor"):
            return pr_rows, True
        cursor = pi["endCursor"]
    return pr_rows, False


def _fetch_delta_issues(
    owner: str, name: str, since_ms: int, cwd: str | None, max_pages: int = 4, cursor: str | None = None
) -> tuple[list[dict[str, Any]], bool]:
    """Items updated since `since_ms`, and whether that is all of them (False: `max_pages` cut it short)."""
    iss_rows: list[dict[str, Any]] = []
    for _ in range(max_pages):
        parsed = run_graphql(
            GQL_DELTA_ISSUES, {"owner": owner, "name": name, "first": 50, "after": cursor}, cwd=cwd
        )
        iss_conn = ((parsed.get("data") or {}).get("repository") or {}).get("issues") or {}
        nodes = [n for n in (iss_conn.get("nodes") or []) if n]
        stop = False
        for n in nodes:
            if parse_iso_ms(n.get("updatedAt")) < since_ms:
                stop = True
                break
            iss_rows.append(normalize_issue(n))
        pi = iss_conn.get("pageInfo") or {}
        if stop or not pi.get("hasNextPage") or not pi.get("endCursor"):
            return iss_rows, True
        cursor = pi["endCursor"]
    return iss_rows, False


def _fetch_delta_combined(
    owner: str, name: str, since_ms: int, cwd: str | None, max_pages: int = 4
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], int, bool]:
    """Fetch first page of recently updated PRs + issues + open issue count in one GraphQL call.
    The last value is False when `max_pages` left out some of what changed since `since_ms`."""
    # Between two syncs a few minutes apart hardly a PR changes, and each one listed takes time.
    lately = now_ms() - since_ms < 15 * 60_000
    since = datetime.fromtimestamp(since_ms / 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    parsed = run_graphql(
        GQL_DELTA_BOTH,
        {"owner": owner, "name": name, "prFirst": 8 if lately else 30, "issFirst": 30, "since": since},
        cwd=cwd,
    )
    repo = (parsed.get("data") or {}).get("repository") or {}
    iss_open_total = int((repo.get("openIssues") or {}).get("totalCount") or 0)

    pr_conn = repo.get("pullRequests") or {}
    pr_rows: list[dict[str, Any]] = []
    pr_stop = False
    for n in [x for x in (pr_conn.get("nodes") or []) if x]:
        if parse_iso_ms(n.get("updatedAt")) < since_ms:
            pr_stop = True
            break
        pr_rows.append(normalize_pr(n, preserve_ci=True))
    pr_pi = pr_conn.get("pageInfo") or {}
    pr_all = pr_stop or not (pr_pi.get("hasNextPage") and pr_pi.get("endCursor"))
    if not pr_all and max_pages > 1:
        more, pr_all = _fetch_delta_prs(owner, name, since_ms, cwd, max_pages - 1, cursor=pr_pi["endCursor"])
        pr_rows.extend(more)

    iss_conn = repo.get("issues") or {}
    iss_rows: list[dict[str, Any]] = []
    iss_stop = False
    for n in [x for x in (iss_conn.get("nodes") or []) if x]:
        if parse_iso_ms(n.get("updatedAt")) < since_ms:
            iss_stop = True
            break
        iss_rows.append(normalize_issue(n))
    iss_pi = iss_conn.get("pageInfo") or {}
    iss_all = iss_stop or not (iss_pi.get("hasNextPage") and iss_pi.get("endCursor"))
    if not iss_all and max_pages > 1:
        more, iss_all = _fetch_delta_issues(owner, name, since_ms, cwd, max_pages - 1, cursor=iss_pi["endCursor"])
        iss_rows.extend(more)

    return pr_rows, iss_rows, iss_open_total, pr_all and iss_all


def restart_backfill(conn: sqlite3.Connection) -> None:
    """Has the next backfill read all closed issues and PRs again. The caller commits."""
    for kind in ("prs", "issues"):
        set_meta(conn, f"backfill_{kind}_cursor", "")
        set_meta(conn, f"backfill_{kind}_done", "0")


def _fetch_comments_incremental(
    owner: str, name: str, since_iso: str, cwd: str | None, max_pages: int = 3
) -> tuple[list[dict[str, Any]], str]:
    all_comments: list[dict[str, Any]] = []
    max_updated = since_iso
    for page in range(1, max_pages + 1):
        endpoint = f"repos/{owner}/{name}/issues/comments?per_page=100&sort=updated&direction=asc&page={page}"
        if since_iso:
            endpoint += f"&since={since_iso}"
        raw = run_gh(["api", endpoint], cwd=cwd, timeout=25)
        batch = json.loads(raw or "[]")
        if not isinstance(batch, list) or not batch:
            break
        for c in batch:
            issue_url = str(c.get("issue_url") or "")
            m = re.search(r"/issues/(\d+)$", issue_url)
            if not m:
                continue
            upd = str(c.get("updated_at") or c.get("created_at") or "")
            if upd > max_updated:
                max_updated = upd
            all_comments.append(
                {
                    "id": str(c.get("node_id") or c.get("id")),
                    "item_number": int(m.group(1)),
                    "author": (c.get("user") or {}).get("login") or "",
                    "body": c.get("body") or "",
                    "created_at": c.get("created_at") or "",
                    "updated_at": upd,
                }
            )
        if len(batch) < 100:
            break
    return all_comments, max_updated


def sync_comments_incremental(
    conn: sqlite3.Connection,
    owner: str,
    name: str,
    since_iso: str,
    cwd: str | None,
    max_pages: int = 3,
) -> int:
    comments, max_updated = _fetch_comments_incremental(owner, name, since_iso, cwd, max_pages)
    with conn:
        if comments:
            upsert_comments(conn, comments)
        if max_updated:
            set_meta(conn, "last_comments_sync_at", max_updated)
    return len(comments)


def reconcile_stale_open(
    conn: sqlite3.Connection,
    kind: str,
    fresh_open_nums: set[int],
    open_total: int,
    owner: str,
    name: str,
    cwd: str | None,
) -> None:
    """If we fetched every open item (len == open_total), any DB item still marked OPEN
    that is missing from fresh_open_nums was closed/merged; refresh it directly."""
    if len(fresh_open_nums) < open_total:
        return
    db_open = {
        int(r["number"])
        for r in conn.execute("SELECT number FROM items WHERE kind = ? AND state = 'OPEN'", (kind,))
    }
    stale = sorted(db_open - fresh_open_nums)
    for num in stale[:15]:
        with contextlib.suppress(Exception):
            upsert_single_item(conn, owner, name, num, cwd=cwd)


def upsert_single_item(
    conn: sqlite3.Connection, owner: str, name: str, number: int, cwd: str | None = None
) -> dict[str, Any] | None:
    parsed = run_graphql(GQL_SINGLE_ITEM, {"owner": owner, "name": name, "num": number}, cwd=cwd)
    node = ((parsed.get("data") or {}).get("repository") or {}).get("issueOrPullRequest")
    if not node:
        return None
    typename = node.get("__typename")
    item = normalize_pr(node) if typename == "PullRequest" else normalize_issue(node)
    page = node.get("commentItems") or {}
    raw_comments = list(page.get("nodes") or [])
    for _ in range(9):
        info = page.get("pageInfo") or {}
        if not info.get("hasNextPage") or not info.get("endCursor"):
            break
        more = run_graphql(
            GQL_ITEM_COMMENTS,
            {"owner": owner, "name": name, "num": number, "after": info["endCursor"]},
            cwd=cwd,
        )
        page = (((more.get("data") or {}).get("repository") or {}).get("issueOrPullRequest") or {}).get("commentItems") or {}
        raw_comments.extend(page.get("nodes") or [])
    comments = [
        {
            "id": str(c["id"]),
            "item_number": number,
            "author": (c.get("author") or {}).get("login") or "",
            "body": c.get("body") or "",
            "created_at": c.get("createdAt") or "",
            "updated_at": c.get("updatedAt") or "",
        }
        for c in raw_comments
        if c and c.get("id")
    ]
    with conn:
        upsert_items(conn, [item])
        upsert_comments(conn, comments)
    return item


def run_backfill(
    conn: sqlite3.Connection,
    owner: str,
    name: str,
    cwd: str | None,
    max_pages: int = 50,
    include_comments: bool = True,
) -> dict[str, Any]:
    """Backfills closed/merged PRs, closed issues, and historical comments with resumable cursors."""
    added_prs = 0
    added_issues = 0
    added_comments = 0
    pages_used = 0

    # 1. Closed & merged PRs
    if get_meta(conn, "backfill_prs_done") != "1":
        cursor = get_meta(conn, "backfill_prs_cursor") or None
        while pages_used < max_pages:
            parsed = run_graphql(
                GQL_BACKFILL_PRS,
                {"owner": owner, "name": name, "first": 50, "after": cursor},
                cwd=cwd,
                timeout=40,
            )
            pr_conn = ((parsed.get("data") or {}).get("repository") or {}).get("pullRequests") or {}
            nodes = [n for n in (pr_conn.get("nodes") or []) if n]
            rows = [normalize_pr(n, preserve_ci=True) for n in nodes]
            pi = pr_conn.get("pageInfo") or {}
            has_next = bool(pi.get("hasNextPage") and pi.get("endCursor"))
            cursor = pi.get("endCursor") if has_next else None
            with conn:
                upsert_items(conn, rows)
                set_meta(conn, "backfill_prs_cursor", cursor or "")
                if not has_next:
                    set_meta(conn, "backfill_prs_done", "1")
            added_prs += len(rows)
            pages_used += 1
            if not has_next:
                break

    # 2. Closed issues
    if get_meta(conn, "backfill_issues_done") != "1":
        cursor = get_meta(conn, "backfill_issues_cursor") or None
        while pages_used < max_pages:
            parsed = run_graphql(
                GQL_BACKFILL_ISSUES,
                {"owner": owner, "name": name, "first": 50, "after": cursor},
                cwd=cwd,
                timeout=40,
            )
            iss_conn = ((parsed.get("data") or {}).get("repository") or {}).get("issues") or {}
            nodes = [n for n in (iss_conn.get("nodes") or []) if n]
            rows = [normalize_issue(n) for n in nodes]
            pi = iss_conn.get("pageInfo") or {}
            has_next = bool(pi.get("hasNextPage") and pi.get("endCursor"))
            cursor = pi.get("endCursor") if has_next else None
            with conn:
                upsert_items(conn, rows)
                set_meta(conn, "backfill_issues_cursor", cursor or "")
                if not has_next:
                    set_meta(conn, "backfill_issues_done", "1")
            added_issues += len(rows)
            pages_used += 1
            if not has_next:
                break

    # 3. Historical comments (newest first via REST, bounded per run)
    if include_comments and get_meta(conn, "backfill_comments_done") != "1":
        page = int(get_meta(conn, "backfill_comments_page", "1") or "1")
        newest_seen = get_meta(conn, "last_comments_sync_at")
        while pages_used < max_pages:
            endpoint = f"repos/{owner}/{name}/issues/comments?per_page=100&sort=updated&direction=desc&page={page}"
            raw = run_gh(["api", endpoint], cwd=cwd, timeout=30)
            batch = json.loads(raw or "[]")
            if not isinstance(batch, list) or not batch:
                with conn:
                    set_meta(conn, "backfill_comments_done", "1")
                break
            parsed_comments: list[dict[str, Any]] = []
            for c in batch:
                issue_url = str(c.get("issue_url") or "")
                m = re.search(r"/issues/(\d+)$", issue_url)
                if not m:
                    continue
                upd = str(c.get("updated_at") or c.get("created_at") or "")
                if upd > newest_seen:
                    newest_seen = upd
                parsed_comments.append(
                    {
                        "id": str(c.get("node_id") or c.get("id")),
                        "item_number": int(m.group(1)),
                        "author": (c.get("user") or {}).get("login") or "",
                        "body": c.get("body") or "",
                        "created_at": c.get("created_at") or "",
                        "updated_at": upd,
                    }
                )
            has_more = len(batch) >= 100 and page < 40  # cap REST pagination at 4,000 most-recent comments
            with conn:
                upsert_comments(conn, parsed_comments)
                if newest_seen:
                    set_meta(conn, "last_comments_sync_at", newest_seen)
                if has_more:
                    set_meta(conn, "backfill_comments_page", page + 1)
                else:
                    set_meta(conn, "backfill_comments_done", "1")
            added_comments += len(parsed_comments)
            pages_used += 1
            page += 1
            if not has_more:
                break

    done = (
        get_meta(conn, "backfill_prs_done") == "1"
        and get_meta(conn, "backfill_issues_done") == "1"
        and (not include_comments or get_meta(conn, "backfill_comments_done") == "1")
    )
    return {
        "addedPrs": added_prs,
        "addedIssues": added_issues,
        "addedComments": added_comments,
        "pagesUsed": pages_used,
        "backfillDone": done,
    }


# ---------------------------------------------------------------------------
# Query parser & SQLite/FTS5 search
# ---------------------------------------------------------------------------


def tokenize_query(raw: str) -> list[dict[str, Any]]:
    s = str(raw or "")
    tokens: list[dict[str, Any]] = []
    i = 0
    n = len(s)
    while i < n:
        while i < n and s[i].isspace():
            i += 1
        if i >= n:
            break
        start = i
        while i < n and not s[i].isspace():
            if s[i] == '"':
                i += 1
                while i < n and s[i] != '"':
                    if s[i] == "\\" and i + 1 < n:
                        i += 2
                    else:
                        i += 1
                if i < n:
                    i += 1
            else:
                i += 1
        tok = s[start:i]
        neg = tok.startswith("-")
        body = tok[1:] if neg else tok
        colon = body.find(":")
        if colon > 0:
            key = body[:colon].lower()
            raw_val = body[colon + 1 :]
            val = raw_val.strip('"').replace('\\"', '"')
            tokens.append({"raw": tok, "neg": neg, "key": key, "val": val, "isQualifier": True})
        else:
            val = body.strip('"').replace('\\"', '"')
            if val:
                tokens.append({"raw": tok, "neg": neg, "key": None, "val": val, "isQualifier": False})
    return tokens


def fts_escape_token(term: str, prefix: bool = True) -> str:
    cleaned = term.strip()
    if not cleaned:
        return ""
    escaped = cleaned.replace('"', '""')
    # Prefix wildcard works when token doesn't end with punctuation that FTS splits out
    if prefix and re.search(r"[\w]$", cleaned, re.UNICODE):
        return f'"{escaped}"*'
    return f'"{escaped}"'


def _pr_rank(pr: dict[str, Any]) -> tuple[int, int]:
    st = str(pr.get("state") or "OPEN").upper()
    if st == "OPEN" and not pr.get("draft"):
        tier = 0
    elif st == "OPEN":
        tier = 1
    elif st == "MERGED":
        tier = 2
    else:
        tier = 3
    return (tier, -int(pr.get("number") or 0))


def linked_prs_for_issues(conn: sqlite3.Connection, rows: list[sqlite3.Row]) -> dict[int, list[dict[str, Any]]]:
    issue_rows = [r for r in rows if r["kind"] == "issue"]
    if not issue_rows:
        return {}
    by_issue: dict[int, dict[int, dict[str, Any]]] = {}
    referenced_pr_nums: set[int] = set()
    for r in issue_rows:
        inum = int(r["number"])
        slot = by_issue.setdefault(inum, {})
        raw = r["linked_prs_json"] if "linked_prs_json" in r.keys() else "[]"
        for pr in json.loads(raw or "[]"):
            pnum = int(pr.get("number") or 0)
            if pnum <= 0:
                continue
            slot[pnum] = {
                "number": pnum,
                "title": str(pr.get("title") or ""),
                "state": str(pr.get("state") or "OPEN").upper(),
                "draft": bool(pr.get("draft")),
                "url": str(pr.get("url") or ""),
            }
            referenced_pr_nums.add(pnum)

    issue_nums = [int(r["number"]) for r in issue_rows]
    ph = ",".join("?" for _ in issue_nums)
    for ref in conn.execute(
        f"""
        SELECT r.to_number AS issue_num, p.number, p.title, p.state, p.draft, p.url
        FROM refs r
        JOIN items p ON p.number = r.from_number
        WHERE r.to_number IN ({ph}) AND p.kind = 'pr' AND r.kind = 'closes'
        """,
        issue_nums,
    ):
        inum = int(ref["issue_num"])
        pnum = int(ref["number"])
        by_issue.setdefault(inum, {})[pnum] = {
            "number": pnum,
            "title": ref["title"] or "",
            "state": str(ref["state"] or "OPEN").upper(),
            "draft": bool(ref["draft"]),
            "url": ref["url"] or "",
        }

    # Refresh state/draft of PRs from linked_prs_json if they exist in local items table
    if referenced_pr_nums:
        ph_pr = ",".join("?" for _ in referenced_pr_nums)
        live_prs = {
            int(p["number"]): p
            for p in conn.execute(
                f"SELECT number, title, state, draft, url FROM items WHERE kind = 'pr' AND number IN ({ph_pr})",
                list(referenced_pr_nums),
            )
        }
        for slot in by_issue.values():
            for pnum, info in slot.items():
                live = live_prs.get(pnum)
                if live:
                    info["title"] = live["title"] or info["title"]
                    info["state"] = str(live["state"] or info["state"]).upper()
                    info["draft"] = bool(live["draft"])
                    info["url"] = live["url"] or info["url"]

    out: dict[int, list[dict[str, Any]]] = {}
    for inum, slot in by_issue.items():
        if slot:
            out[inum] = sorted(slot.values(), key=_pr_rank)
    return out


def row_to_panel_item(
    row: sqlite3.Row,
    slug: str,
    space: str = "",
    space_name: str = "",
    repo_path: str = "",
    snippet: str = "",
    linked_prs: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    kind = row["kind"]
    base_obj: dict[str, Any] = {
        "kind": kind,
        "space": space,
        "spaceName": space_name,
        "repo": repo_path,
        "repoName": slug,
        "number": int(row["number"]),
        "title": row["title"],
        "url": row["url"],
        "state": row["state"],
        "author": row["author"],
        "assignees": json.loads(row["assignees_json"] or "[]"),
        "labels": json.loads(row["labels_json"] or "[]"),
        "comments": int(row["comments_count"] or 0),
        "updatedAt": int(row["updated_ms"] or 0),
        "createdAt": int(row["created_ms"] or 0),
    }
    if snippet:
        base_obj["snippet"] = snippet
    if kind == "pr":
        base_obj.update(
            {
                "draft": bool(row["draft"]),
                "branch": row["branch"],
                "base": row["base"],
                "reviewRequests": json.loads(row["review_requests_json"] or "[]"),
                "additions": int(row["additions"] or 0),
                "deletions": int(row["deletions"] or 0),
                "review": row["review_decision"],
                "stack": json.loads(row["stack_json"]) if row["stack_json"] else None,
                "ci": row["ci"] or "none",
                "checks": json.loads(row["checks_json"] or "{}"),
                "failed": json.loads(row["failed_json"] or "[]"),
            }
        )
    else:
        if row["parent_number"]:
            base_obj["parentNumber"] = int(row["parent_number"])
        if row["sub_total"]:
            base_obj["subIssues"] = {
                "total": int(row["sub_total"]),
                "completed": int(row["sub_completed"]),
            }
        if linked_prs:
            base_obj["linkedPrs"] = linked_prs
    return base_obj


def execute_query(
    conn: sqlite3.Connection,
    slug: str,
    tab: str = "prs",
    raw_query: str = "",
    page: int = 1,
    page_size: int = 30,
    space: str = "",
    space_name: str = "",
    repo_path: str = "",
) -> dict[str, Any]:
    tokens = tokenize_query(raw_query)
    qualifiers = [t for t in tokens if t["isQualifier"] and t["val"]]
    terms = [t for t in tokens if not t["isQualifier"] and t["val"]]
    viewer = get_meta(conn, "viewer").lower()

    where: list[str] = []
    params: list[Any] = []

    def resolve_user(val: str) -> str:
        low = val.lower()
        return viewer if low == "@me" and viewer else low

    # Kind scoping: default to tab unless explicitly overridden by is:pr / is:issue / type:...
    explicit_kind = any(
        q["key"] in ("is", "type") and q["val"].lower() in ("pr", "issue") for q in qualifiers
    )
    if not explicit_kind and tab in ("prs", "issues"):
        where.append("i.kind = ?")
        params.append("pr" if tab == "prs" else "issue")

    # State scoping: default to OPEN unless explicit is:/state: qualifier
    explicit_state = any(
        (q["key"] == "is" and q["val"].lower() in ("open", "closed", "merged", "unmerged", "all"))
        or q["key"] == "state"
        for q in qualifiers
    )
    if not explicit_state:
        where.append("i.state = 'OPEN'")

    in_scopes: set[str] = set()
    sort_spec = ""

    for q in qualifiers:
        key = q["key"]
        val = q["val"]
        low = val.lower()
        neg = q["neg"]

        def add_cond(sql_expr: str, *bind: Any) -> None:
            where.append(f"NOT ({sql_expr})" if neg else f"({sql_expr})")
            params.extend(bind)

        if key in ("is", "state"):
            if low == "all":
                continue
            elif low == "open":
                add_cond("i.state = 'OPEN'")
            elif low == "closed":
                add_cond("i.state IN ('CLOSED', 'MERGED')")
            elif low == "merged":
                add_cond("i.state = 'MERGED'")
            elif low == "unmerged":
                add_cond("i.state != 'MERGED'")
            elif low == "draft":
                add_cond("i.draft = 1")
            elif low == "pr":
                add_cond("i.kind = 'pr'")
            elif low == "issue":
                add_cond("i.kind = 'issue'")
            elif low == "locked":
                add_cond("i.locked = 1")
            elif low == "unlocked":
                add_cond("i.locked = 0")
        elif key == "type":
            if low in ("pr", "issue"):
                add_cond("i.kind = ?", low)
        elif key == "draft":
            if low == "true":
                add_cond("i.draft = 1")
            elif low == "false":
                add_cond("i.draft = 0")
        elif key == "author":
            u = resolve_user(val)
            add_cond("LOWER(i.author) = ?", u)
        elif key == "assignee":
            u = resolve_user(val)
            add_cond(
                "EXISTS (SELECT 1 FROM json_each(i.assignees_json) WHERE LOWER(value) = ?)", u
            )
        elif key == "review-requested":
            u = resolve_user(val)
            add_cond(
                "EXISTS (SELECT 1 FROM json_each(i.review_requests_json) WHERE LOWER(value) = ?)", u
            )
        elif key == "label":
            add_cond(
                "EXISTS (SELECT 1 FROM json_each(i.labels_json) WHERE LOWER(json_extract(value, '$.name')) LIKE ?)",
                f"%{low}%",
            )
        elif key == "review":
            if low == "approved":
                add_cond("LOWER(i.review_decision) = 'approved'")
            elif low == "changes_requested":
                add_cond("LOWER(i.review_decision) = 'changes_requested'")
            elif low == "required":
                add_cond("LOWER(i.review_decision) = 'review_required'")
            elif low == "none":
                add_cond("(i.review_decision = '' OR LOWER(i.review_decision) = 'review_required')")
        elif key == "base":
            add_cond("LOWER(i.base) LIKE ?", f"%{low}%")
        elif key == "head":
            add_cond("LOWER(i.branch) LIKE ?", f"%{low}%")
        elif key == "status":
            if low == "success":
                add_cond("i.ci = 'pass'")
            elif low == "failure":
                add_cond("i.ci = 'fail'")
            elif low == "pending":
                add_cond("i.ci = 'pending'")
        elif key == "milestone":
            add_cond("LOWER(i.milestone) LIKE ?", f"%{low}%")
        elif key == "no":
            if low == "label":
                add_cond("json_array_length(i.labels_json) = 0")
            elif low == "assignee":
                add_cond("json_array_length(i.assignees_json) = 0")
            elif low == "milestone":
                add_cond("i.milestone = ''")
        elif key == "commenter":
            u = resolve_user(val)
            add_cond(
                "EXISTS (SELECT 1 FROM comments c WHERE c.item_number = i.number AND LOWER(c.author) = ?)",
                u,
            )
        elif key == "mentions":
            u = resolve_user(val)
            pat = f"%@{u}%"
            add_cond(
                "(LOWER(i.body) LIKE ? OR EXISTS (SELECT 1 FROM comments c WHERE c.item_number = i.number AND LOWER(c.body) LIKE ?))",
                pat,
                pat,
            )
        elif key == "involves":
            u = resolve_user(val)
            pat = f"%@{u}%"
            add_cond(
                "(LOWER(i.author) = ? OR EXISTS (SELECT 1 FROM json_each(i.assignees_json) WHERE LOWER(value) = ?) OR EXISTS (SELECT 1 FROM comments c WHERE c.item_number = i.number AND (LOWER(c.author) = ? OR LOWER(c.body) LIKE ?)) OR LOWER(i.body) LIKE ?)",
                u,
                u,
                u,
                pat,
                pat,
            )
        elif key == "in":
            if low in ("title", "body", "comments"):
                in_scopes.add(low)
        elif key == "linked":
            if low == "pr":
                add_cond(
                    "(i.linked_prs_json != '[]' OR EXISTS (SELECT 1 FROM refs r JOIN items o ON o.number = r.from_number WHERE r.to_number = i.number AND o.kind = 'pr'))"
                )
            elif low == "issue":
                add_cond(
                    "EXISTS (SELECT 1 FROM refs r JOIN items o ON o.number = r.to_number WHERE r.from_number = i.number AND o.kind = 'issue')"
                )
        elif key == "sort":
            sort_spec = low

    # Free-text terms via FTS5 (+ exact #number match)
    exact_numbers: list[int] = []
    pos_fts_tokens: list[str] = []

    def build_fts_match(fts_tok: str) -> tuple[str, list[Any]]:
        parts: list[str] = []
        sub_params: list[Any] = []
        search_items = not in_scopes or ("title" in in_scopes or "body" in in_scopes)
        search_comments = not in_scopes or ("comments" in in_scopes)

        if search_items:
            if in_scopes == {"title"}:
                q_str = f"title:{fts_tok}"
            elif in_scopes == {"body"}:
                q_str = f"body:{fts_tok}"
            elif in_scopes == {"title", "body"}:
                q_str = f"{{title body}}:{fts_tok}"
            else:
                q_str = fts_tok
            parts.append("i.number IN (SELECT number FROM items_fts WHERE items_fts MATCH ?)")
            sub_params.append(q_str)
        if search_comments:
            parts.append("i.number IN (SELECT item_number FROM comments_fts WHERE comments_fts MATCH ?)")
            sub_params.append(fts_tok)
        return " OR ".join(parts), sub_params

    for t in terms:
        raw_t = t["val"]
        neg = t["neg"]
        m_num = re.fullmatch(r"#?(\d+)", raw_t)
        fts_tok = fts_escape_token(raw_t.lstrip("#") if m_num else raw_t)
        if m_num:
            num_val = int(m_num.group(1))
            if not neg:
                exact_numbers.append(num_val)
                pos_fts_tokens.append(fts_tok)
                fts_sql, fts_p = build_fts_match(fts_tok)
                where.append(f"(i.number = ? OR {fts_sql})")
                params.append(num_val)
                params.extend(fts_p)
            else:
                fts_sql, fts_p = build_fts_match(fts_tok)
                where.append(f"NOT (i.number = ? OR {fts_sql})")
                params.append(num_val)
                params.extend(fts_p)
        else:
            if not neg:
                pos_fts_tokens.append(fts_tok)
            fts_sql, fts_p = build_fts_match(fts_tok)
            where.append(f"NOT ({fts_sql})" if neg else f"({fts_sql})")
            params.extend(fts_p)

    where_sql = f"WHERE {' AND '.join(where)}" if where else ""

    # Ordering
    is_default = not qualifiers and not terms
    order_parts: list[str] = []
    order_params: list[Any] = []
    if exact_numbers:
        placeholders = ",".join("?" for _ in exact_numbers)
        order_parts.append(f"CASE WHEN i.number IN ({placeholders}) THEN 0 ELSE 1 END ASC")
        order_params.extend(exact_numbers)

    if sort_spec == "updated-asc":
        order_parts.append("i.updated_ms ASC, i.number ASC")
    elif sort_spec == "created-desc":
        order_parts.append("i.created_ms DESC, i.number DESC")
    elif sort_spec == "created-asc":
        order_parts.append("i.created_ms ASC, i.number ASC")
    elif sort_spec == "comments-desc":
        order_parts.append("i.comments_count DESC, i.updated_ms DESC")
    elif sort_spec == "comments-asc":
        order_parts.append("i.comments_count ASC, i.updated_ms DESC")
    elif sort_spec == "updated-desc" or not is_default:
        order_parts.append("i.updated_ms DESC, i.number DESC")
    else:
        order_parts.append("i.created_ms DESC, i.number DESC")

    order_sql = "ORDER BY " + ", ".join(order_parts)

    total = int(
        conn.execute(f"SELECT COUNT(*) AS c FROM items i {where_sql}", params).fetchone()["c"]
    )
    page = max(1, page)
    page_size = max(1, min(200, page_size))
    offset = (page - 1) * page_size

    rows = conn.execute(
        f"SELECT i.* FROM items i {where_sql} {order_sql} LIMIT ? OFFSET ?",
        [*params, *order_params, page_size, offset],
    ).fetchall()

    # Optional FTS5 snippets when text terms are present
    snippets: dict[int, str] = {}
    if pos_fts_tokens and rows:
        fts_q = " ".join(pos_fts_tokens)
        row_nums = [int(r["number"]) for r in rows]
        ph = ",".join("?" for _ in row_nums)
        with contextlib.suppress(sqlite3.OperationalError):
            for sr in conn.execute(
                f"SELECT number, snippet(items_fts, -1, '[', ']', '…', 14) AS snip FROM items_fts WHERE number IN ({ph}) AND items_fts MATCH ?",
                [*row_nums, fts_q],
            ):
                if sr["snip"]:
                    snippets[int(sr["number"])] = str(sr["snip"]).replace("\n", " ").strip()
        missing = [n for n in row_nums if n not in snippets]
        if missing:
            ph2 = ",".join("?" for _ in missing)
            with contextlib.suppress(sqlite3.OperationalError):
                for sr in conn.execute(
                    f"SELECT item_number, snippet(comments_fts, 3, '[', ']', '…', 14) AS snip FROM comments_fts WHERE item_number IN ({ph2}) AND comments_fts MATCH ?",
                    [*missing, fts_q],
                ):
                    num = int(sr["item_number"])
                    if num not in snippets and sr["snip"]:
                        snippets[num] = "💬 " + str(sr["snip"]).replace("\n", " ").strip()

    linked_by_issue = linked_prs_for_issues(conn, rows)
    items = [
        row_to_panel_item(
            r,
            slug=slug,
            space=space,
            space_name=space_name,
            repo_path=repo_path,
            snippet=snippets.get(int(r["number"]), ""),
            linked_prs=linked_by_issue.get(int(r["number"])),
        )
        for r in rows
    ]

    meta_raw = get_meta(conn, "meta_json")
    meta_obj = json.loads(meta_raw) if meta_raw else None

    pr_open_db = int(
        conn.execute("SELECT COUNT(*) AS c FROM items WHERE kind='pr' AND state='OPEN'").fetchone()["c"]
    )
    iss_open_db = int(
        conn.execute("SELECT COUNT(*) AS c FROM items WHERE kind='issue' AND state='OPEN'").fetchone()["c"]
    )
    total_indexed = int(conn.execute("SELECT COUNT(*) AS c FROM items").fetchone()["c"])
    comments_indexed = int(conn.execute("SELECT COUNT(*) AS c FROM comments").fetchone()["c"])

    backfill_done = (
        get_meta(conn, "backfill_prs_done") == "1"
        and get_meta(conn, "backfill_issues_done") == "1"
    )

    return {
        "repo": slug,
        "tab": tab,
        "query": raw_query,
        "page": page,
        "pageSize": page_size,
        "total": total,
        "hasMore": offset + len(items) < total,
        "items": items,
        "prOpenTotal": max(pr_open_db, int(get_meta(conn, "pr_open_total", "0") or 0)),
        "issueOpenTotal": max(iss_open_db, int(get_meta(conn, "issue_open_total", "0") or 0)),
        "totalIndexed": total_indexed,
        "commentsIndexed": comments_indexed,
        "syncedAt": int(get_meta(conn, "last_sync_ms", "0") or 0),
        "backfillDone": backfill_done,
        "meta": meta_obj,
    }


# ---------------------------------------------------------------------------
# Subcommand handlers
# ---------------------------------------------------------------------------


def synced_dbs() -> list[tuple[str, Path]]:
    """(owner/name, path) of every cache that has been synced. Opening one item of another
    repository also leaves a small file there, which is not a mirror to keep up to date."""
    out = []
    for path in sorted(CACHE_DIR.glob("*.sqlite")):
        with contextlib.suppress(sqlite3.Error), contextlib.closing(open_db(path, readonly=True)) as conn:
            slug = get_meta(conn, "repo")
            if "/" in slug and int(get_meta(conn, "last_sync_ms", "0") or 0) > 0:
                out.append((slug, path))
    return out


def run_on_all(args: argparse.Namespace) -> int:
    """Runs the command on every synced cache, one short line each. One that fails (a repository
    that was deleted, say) doesn't stop the others, so it only counts as failed when all did."""
    failed = 0
    dbs = synced_dbs()
    for slug, path in dbs:
        one = argparse.Namespace(**{**vars(args), "all": False, "repo": slug, "db": str(path)})
        out = io.StringIO()
        try:
            with contextlib.redirect_stdout(out):
                args.func(one)
            res = json.loads(out.getvalue())
        except Exception as exc:
            res = {"ok": False, "error": str(exc)}
        failed += not res.get("ok")
        keep = ("ok", "error", "skipped", "busy", "totalIndexed", "beforeBytes", "afterBytes")
        print(json.dumps({"repo": slug, **{k: res[k] for k in keep if k in res}}), flush=True)
    return 1 if dbs and failed == len(dbs) else 0


def cmd_sync(args: argparse.Namespace) -> int:
    if getattr(args, "all", False):
        return run_on_all(args)
    slug = args.repo or detect_repo_slug(args.cwd)
    if not slug or "/" not in slug:
        print(json.dumps({"ok": False, "error": "Could not determine owner/repo"}))
        return 1
    owner, name = slug.split("/", 1)
    db_path = db_path_for(slug, args.db)
    mode = args.mode

    if mode == "backfill":
        lock_path = db_path.with_suffix(".backfill.lock")
        with file_lock(lock_path, blocking=False) as acquired:
            if not acquired:
                print(json.dumps({"ok": True, "busy": True, "repo": slug}))
                return 0
            conn = open_db(db_path)
            try:
                res = run_backfill(
                    conn,
                    owner,
                    name,
                    cwd=args.cwd,
                    max_pages=args.max_pages,
                    include_comments=not args.no_comments,
                )
                print(json.dumps({"ok": True, "repo": slug, **res}))
                return 0
            finally:
                conn.close()

    lock_path = db_path.with_suffix(".sync.lock")
    with file_lock(lock_path, blocking=not args.non_blocking, timeout=20.0) as acquired:
        if not acquired:
            if not db_path.exists():
                print(json.dumps({"ok": True, "repo": slug, "skipped": True, "busy": True, "notInitialized": True}))
                return 0
            conn = open_db(db_path, readonly=True)
            try:
                res = _sync_summary_payload(conn, slug, args, skipped=True, busy=True)
                print(json.dumps(res))
                return 0
            except sqlite3.OperationalError:
                print(json.dumps({"ok": True, "repo": slug, "skipped": True, "busy": True, "notInitialized": True}))
                return 0
            finally:
                conn.close()

        conn = open_db(db_path)
        try:
            last_ms = int(get_meta(conn, "last_sync_ms", "0") or 0)
            if args.max_age > 0 and last_ms > 0 and (now_ms() - last_ms) < args.max_age * 1000:
                res = _sync_summary_payload(conn, slug, args, skipped=True, busy=False)
                print(json.dumps(res))
                return 0

            if get_meta(conn, "repo") != slug:
                with conn:
                    set_meta(conn, "repo", slug)
            prev_sync_iso = get_meta(conn, "last_sync_at")
            meta_synced = int(get_meta(conn, "meta_synced_at", "0") or 0)

            # Refresh repo metadata once every 30 min (or on first sync / full)
            if mode == "full" or not meta_synced or (now_ms() - meta_synced) > 30 * 60_000:
                with contextlib.suppress(Exception):
                    sync_repo_meta(conn, owner, name, cwd=args.cwd)

            sync_started_iso = iso_now()
            last_c = (get_meta(conn, "last_comments_sync_at") or prev_sync_iso) if prev_sync_iso else ""
            since_ms = max(0, parse_iso_ms(prev_sync_iso) - 15_000) if prev_sync_iso else 0
            open_iss_synced = int(get_meta(conn, "open_issues_synced_at", "0") or 0)
            need_full_open_issues = (
                mode == "full"
                or not prev_sync_iso
                or not open_iss_synced
                or (now_ms() - open_iss_synced) > 30 * 60_000
            )

            pr_expected = int(get_meta(conn, "pr_open_total", "0") or 0)

            # Run independent GitHub API queries concurrently; keep all SQLite writes on the main thread.
            with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
                open_pr_fut = pool.submit(_fetch_open_prs, owner, name, args.cwd, expected=pr_expected)
                open_iss_fut = (
                    pool.submit(_fetch_open_issues, owner, name, args.cwd) if need_full_open_issues else None
                )
                delta_fut = (
                    pool.submit(_fetch_delta_combined, owner, name, since_ms, args.cwd) if prev_sync_iso else None
                )
                comments_fut = (
                    pool.submit(_fetch_comments_incremental, owner, name, last_c, args.cwd) if prev_sync_iso else None
                )

                pr_total, open_prs = open_pr_fut.result()
                open_issues: list[dict[str, Any]] = []
                iss_total: int | None = None
                if open_iss_fut is not None:
                    iss_total, open_issues = open_iss_fut.result()
                delta_prs: list[dict[str, Any]] = []
                delta_issues: list[dict[str, Any]] = []
                delta_all = True
                if delta_fut is not None:
                    delta_prs, delta_issues, delta_iss_total, delta_all = delta_fut.result()
                    if iss_total is None:
                        iss_total = delta_iss_total
                comments_res: tuple[list[dict[str, Any]], str] | None = None
                if comments_fut is not None:
                    with contextlib.suppress(Exception):
                        comments_res = comments_fut.result()

            open_pr_nums = {p["number"] for p in open_prs}
            open_iss_nums = {i["number"] for i in open_issues}

            with conn:
                upsert_items(conn, open_prs)
                if open_issues:
                    upsert_items(conn, open_issues)
                set_meta(conn, "pr_open_total", pr_total)
                if iss_total is not None:
                    set_meta(conn, "issue_open_total", iss_total)
                if need_full_open_issues:
                    set_meta(conn, "open_issues_synced_at", now_ms())
                if prev_sync_iso:
                    if delta_prs:
                        upsert_items(conn, delta_prs)
                    if delta_issues:
                        upsert_items(conn, delta_issues)
                    if comments_res is not None:
                        comments, max_updated = comments_res
                        if comments:
                            upsert_comments(conn, comments)
                        if max_updated:
                            set_meta(conn, "last_comments_sync_at", max_updated)
                else:
                    set_meta(conn, "last_comments_sync_at", sync_started_iso)

            if prev_sync_iso:
                reconcile_stale_open(conn, "pr", open_pr_nums, pr_total, owner, name, args.cwd)
                if need_full_open_issues and iss_total is not None:
                    reconcile_stale_open(conn, "issue", open_iss_nums, iss_total, owner, name, args.cwd)
                elif iss_total is not None:
                    db_open_iss = conn.execute(
                        "SELECT COUNT(*) FROM items WHERE kind = 'issue' AND state = 'OPEN'"
                    ).fetchone()[0]
                    if db_open_iss != iss_total and iss_total <= 500:
                        full_iss_total, full_open_issues = _fetch_open_issues(owner, name, args.cwd)
                        with conn:
                            upsert_items(conn, full_open_issues)
                            set_meta(conn, "issue_open_total", full_iss_total)
                            set_meta(conn, "open_issues_synced_at", now_ms())
                        reconcile_stale_open(
                            conn,
                            "issue",
                            {i["number"] for i in full_open_issues},
                            full_iss_total,
                            owner,
                            name,
                            args.cwd,
                        )

            with conn:
                if not delta_all:
                    # Too much changed since the last sync to list it here, and the next one starts
                    # from now: without this, the rest would be missing for good.
                    restart_backfill(conn)
                set_meta(conn, "last_sync_at", sync_started_iso)
                set_meta(conn, "last_sync_ms", now_ms())

            if mode == "full":
                run_backfill(
                    conn,
                    owner,
                    name,
                    cwd=args.cwd,
                    max_pages=args.max_pages,
                    include_comments=not args.no_comments,
                )

            res = _sync_summary_payload(conn, slug, args, skipped=False, busy=False)
            print(json.dumps(res))
            return 0
        finally:
            conn.close()


def _sync_summary_payload(
    conn: sqlite3.Connection,
    slug: str,
    args: argparse.Namespace,
    skipped: bool,
    busy: bool,
) -> dict[str, Any]:
    page_size = args.page_size
    pr_q = execute_query(
        conn,
        slug,
        tab="prs",
        raw_query="",
        page=1,
        page_size=page_size,
        space=args.space or "",
        space_name=args.space_name or "",
        repo_path=args.repo_path or "",
    )
    iss_q = execute_query(
        conn,
        slug,
        tab="issues",
        raw_query="",
        page=1,
        page_size=page_size,
        space=args.space or "",
        space_name=args.space_name or "",
        repo_path=args.repo_path or "",
    )
    return {
        "ok": True,
        "repo": slug,
        "skipped": skipped,
        "busy": busy,
        "prs": pr_q["items"],
        "issues": iss_q["items"],
        "prTotal": pr_q["prOpenTotal"],
        "issueTotal": iss_q["issueOpenTotal"],
        "prHasMore": pr_q["hasMore"],
        "issueHasMore": iss_q["hasMore"],
        "pageSize": page_size,
        "totalIndexed": pr_q["totalIndexed"],
        "commentsIndexed": pr_q["commentsIndexed"],
        "syncedAt": pr_q["syncedAt"],
        "backfillDone": pr_q["backfillDone"],
        "meta": pr_q["meta"],
    }


def cmd_snapshot(args: argparse.Namespace) -> int:
    """Fast, lock-free read of cached open PRs & issues without hitting GitHub or waiting on sync."""
    slug = args.repo or detect_repo_slug(args.cwd)
    if not slug or "/" not in slug:
        print(json.dumps({"ok": False, "error": "Could not determine owner/repo"}))
        return 1
    db_path = db_path_for(slug, args.db)
    if not db_path.exists():
        print(json.dumps({"ok": True, "notInitialized": True, "repo": slug}))
        return 0
    conn = open_db(db_path, readonly=True)
    try:
        res = _sync_summary_payload(conn, slug, args, skipped=True, busy=False)
        if res["totalIndexed"] == 0 and res["syncedAt"] == 0:
            print(json.dumps({"ok": True, "notInitialized": True, "repo": slug}))
            return 0
        print(json.dumps(res))
        return 0
    except sqlite3.OperationalError:
        print(json.dumps({"ok": True, "notInitialized": True, "repo": slug}))
        return 0
    finally:
        conn.close()


def cmd_query(args: argparse.Namespace) -> int:
    slug = args.repo or detect_repo_slug(args.cwd)
    if not slug or "/" not in slug:
        print(json.dumps({"ok": False, "error": "Could not determine owner/repo"}))
        return 1
    db_path = db_path_for(slug, args.db)
    if not db_path.exists():
        print(json.dumps({"ok": False, "notInitialized": True, "repo": slug}))
        return 0
    conn = open_db(db_path, readonly=True)
    try:
        res = execute_query(
            conn,
            slug=slug,
            tab=args.tab,
            raw_query=args.q or "",
            page=args.page,
            page_size=args.page_size,
            space=args.space or "",
            space_name=args.space_name or "",
            repo_path=args.repo_path or "",
        )
        res["ok"] = True
        print(json.dumps(res))
        return 0
    except sqlite3.OperationalError as exc:
        if "no such table" in str(exc).lower():
            print(json.dumps({"ok": False, "notInitialized": True, "repo": slug}))
            return 0
        raise
    finally:
        conn.close()


def cmd_upsert(args: argparse.Namespace) -> int:
    slug = args.repo or detect_repo_slug(args.cwd)
    if not slug or "/" not in slug:
        print(json.dumps({"ok": False, "error": "Could not determine owner/repo"}))
        return 1
    owner, name = slug.split("/", 1)
    db_path = db_path_for(slug, args.db)
    conn = open_db(db_path)
    try:
        updated: list[int] = []
        for num in args.numbers:
            item = upsert_single_item(conn, owner, name, num, cwd=args.cwd)
            if item:
                updated.append(num)
        print(json.dumps({"ok": True, "repo": slug, "updated": updated}))
        return 0
    finally:
        conn.close()


def cmd_search(args: argparse.Namespace) -> int:
    """Human & agent-friendly FTS5 search CLI."""
    slug = args.repo or detect_repo_slug(args.cwd)
    if not slug or "/" not in slug:
        print("Error: could not determine owner/repo (pass --repo owner/name)", file=sys.stderr)
        return 1
    db_path = db_path_for(slug, args.db)
    if not db_path.exists():
        print(f"Cache not initialized for {slug}. Run: gh-cache sync --repo {slug}", file=sys.stderr)
        return 1

    raw_parts = [args.query] if args.query else []
    if args.state:
        raw_parts.append(f"is:{args.state}")
    tab = "prs" if args.kind == "pr" else "issues" if args.kind == "issue" else "all"
    if args.kind == "all":
        raw_q = " ".join(raw_parts)
    else:
        raw_q = " ".join(raw_parts)

    conn = open_db(db_path, readonly=True)
    try:
        res = execute_query(conn, slug=slug, tab=tab, raw_query=raw_q, page=1, page_size=args.limit)
        if args.json:
            print(json.dumps(res, indent=2))
            return 0
        synced = res["syncedAt"]
        age_s = int((now_ms() - synced) / 1000) if synced else -1
        age_str = f"{age_s}s ago" if age_s >= 0 else "never"
        bf = "complete" if res["backfillDone"] else "partial"
        print(
            f"# {slug} · {res['total']} matches ({res['totalIndexed']} items, {res['commentsIndexed']} comments, history:{bf}, synced {age_str})"
        )
        for it in res["items"]:
            tag = f"{it['kind'].upper()}/{it['state']}"
            labels = ", ".join(l["name"] for l in it.get("labels", [])[:4])
            lbl_s = f" [{labels}]" if labels else ""
            print(f"#{it['number']}  [{tag}]  {it['title']}{lbl_s}")
            if it.get("snippet"):
                print(f"    {it['snippet']}")
        return 0
    finally:
        conn.close()


def cmd_get(args: argparse.Namespace) -> int:
    """Fast JSON lookup of a single cached item + comments + parent + sub-issues for github-view."""
    slug = args.repo or detect_repo_slug(args.cwd)
    if not slug or "/" not in slug:
        print(json.dumps({"ok": False, "error": "Could not determine owner/repo"}))
        return 1
    db_path = db_path_for(slug, args.db)
    if not db_path.exists():
        print(json.dumps({"ok": True, "found": False, "repo": slug}))
        return 0
    conn = open_db(db_path, readonly=True)
    try:
        try:
            row = conn.execute("SELECT * FROM items WHERE number = ?", (args.number,)).fetchone()
        except sqlite3.OperationalError as exc:
            if "no such table" in str(exc).lower():
                print(json.dumps({"ok": True, "found": False, "repo": slug}))
                return 0
            raise
        if not row:
            print(json.dumps({"ok": True, "found": False, "repo": slug}))
            return 0
        comments = [
            {
                "id": c["id"],
                "author": c["author"],
                "body": c["body"],
                "createdAt": c["created_at"],
                "updatedAt": c["updated_at"],
            }
            for c in conn.execute(
                "SELECT id, author, body, created_at, updated_at FROM comments WHERE item_number = ? ORDER BY created_at ASC",
                (args.number,),
            )
        ]
        parent = None
        if row["parent_number"]:
            prow = conn.execute(
                "SELECT number, title, state, url FROM items WHERE number = ?",
                (int(row["parent_number"]),),
            ).fetchone()
            if prow:
                parent = {
                    "number": int(prow["number"]),
                    "title": prow["title"],
                    "state": prow["state"],
                    "url": prow["url"],
                    "repoName": slug,
                }
        sub_issues = [
            {
                "number": int(sr["number"]),
                "title": sr["title"],
                "state": sr["state"],
                "url": sr["url"],
                "repoName": slug,
            }
            for sr in conn.execute(
                "SELECT number, title, state, url FROM items WHERE parent_number = ? ORDER BY number ASC",
                (args.number,),
            )
        ]
        item = {
            "number": int(row["number"]),
            "kind": row["kind"],
            "state": row["state"],
            "draft": bool(row["draft"]),
            "locked": bool(row["locked"]),
            "title": row["title"],
            "body": row["body"],
            "url": row["url"],
            "author": row["author"],
            "assignees": json.loads(row["assignees_json"] or "[]"),
            "reviewRequests": json.loads(row["review_requests_json"] or "[]"),
            "labels": json.loads(row["labels_json"] or "[]"),
            "milestone": row["milestone"],
            "branch": row["branch"],
            "base": row["base"],
            "additions": int(row["additions"] or 0),
            "deletions": int(row["deletions"] or 0),
            "commentsCount": int(row["comments_count"] or 0),
            "reviewDecision": row["review_decision"],
            "ci": row["ci"],
            "checks": json.loads(row["checks_json"] or "{}"),
            "failed": json.loads(row["failed_json"] or "[]"),
            "stack": json.loads(row["stack_json"]) if row["stack_json"] else None,
            "subTotal": int(row["sub_total"] or 0),
            "subCompleted": int(row["sub_completed"] or 0),
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
            "closedAt": row["closed_at"],
            "mergedAt": row["merged_at"],
        }
        print(
            json.dumps(
                {
                    "ok": True,
                    "found": True,
                    "repo": slug,
                    "syncedAt": int(get_meta(conn, "last_sync_ms", "0") or 0),
                    "item": item,
                    "comments": comments,
                    "parent": parent,
                    "subIssues": sub_issues,
                }
            )
        )
        return 0
    finally:
        conn.close()


def cmd_show(args: argparse.Namespace) -> int:
    slug = args.repo or detect_repo_slug(args.cwd)
    if not slug or "/" not in slug:
        print("Error: could not determine owner/repo (pass --repo owner/name)", file=sys.stderr)
        return 1
    db_path = db_path_for(slug, args.db)
    if not db_path.exists():
        print(f"Cache not initialized for {slug}. Run: gh-cache sync --repo {slug}", file=sys.stderr)
        return 1
    conn = open_db(db_path, readonly=True)
    try:
        row = conn.execute("SELECT * FROM items WHERE number = ?", (args.number,)).fetchone()
        if not row:
            print(f"#{args.number} not found in local cache for {slug}", file=sys.stderr)
            return 1
        comments = conn.execute(
            "SELECT author, body, created_at FROM comments WHERE item_number = ? ORDER BY created_at ASC",
            (args.number,),
        ).fetchall()
        refs_out = conn.execute(
            "SELECT to_number, kind FROM refs WHERE from_number = ? ORDER BY to_number",
            (args.number,),
        ).fetchall()
        refs_in = conn.execute(
            "SELECT from_number, kind FROM refs WHERE to_number = ? ORDER BY from_number",
            (args.number,),
        ).fetchall()

        if args.json:
            print(
                json.dumps(
                    {
                        "item": dict(row),
                        "comments": [dict(c) for c in comments],
                        "refsOut": [dict(r) for r in refs_out],
                        "refsIn": [dict(r) for r in refs_in],
                    },
                    indent=2,
                )
            )
            return 0

        labels = [l["name"] for l in json.loads(row["labels_json"] or "[]")]
        print(f"# #{row['number']} {row['title']}")
        print(
            f"Kind: {row['kind']} | State: {row['state']} | Author: @{row['author']} | Updated: {row['updated_at']}"
        )
        if row["kind"] == "pr":
            print(f"Branch: {row['branch']} -> {row['base']} | +{row['additions']} -{row['deletions']} | CI: {row['ci']}")
        if labels:
            print(f"Labels: {', '.join(labels)}")
        if row["parent_number"]:
            print(f"Parent: #{row['parent_number']}")
        if refs_out:
            print("References out: " + ", ".join(f"{r['kind']} #{r['to_number']}" for r in refs_out))
        if refs_in:
            print("Referenced by: " + ", ".join(f"#{r['from_number']} ({r['kind']})" for r in refs_in))
        print(f"URL: {row['url']}\n")
        print(row["body"] or "(empty body)")
        if args.comments and comments:
            print(f"\n--- Comments ({len(comments)}) ---")
            for c in comments:
                print(f"\n@{c['author']} ({c['created_at']}):\n{c['body']}")
        return 0
    finally:
        conn.close()


def cmd_refs(args: argparse.Namespace) -> int:
    slug = args.repo or detect_repo_slug(args.cwd)
    if not slug or "/" not in slug:
        print("Error: could not determine owner/repo", file=sys.stderr)
        return 1
    db_path = db_path_for(slug, args.db)
    if not db_path.exists():
        print(f"Cache not initialized for {slug}", file=sys.stderr)
        return 1
    conn = open_db(db_path, readonly=True)
    try:
        out_rows = conn.execute(
            """
            SELECT r.to_number AS number, r.kind AS rel, i.kind, i.state, i.title
            FROM refs r LEFT JOIN items i ON i.number = r.to_number
            WHERE r.from_number = ? ORDER BY r.to_number
            """,
            (args.number,),
        ).fetchall()
        in_rows = conn.execute(
            """
            SELECT r.from_number AS number, r.kind AS rel, i.kind, i.state, i.title
            FROM refs r LEFT JOIN items i ON i.number = r.from_number
            WHERE r.to_number = ? ORDER BY r.from_number
            """,
            (args.number,),
        ).fetchall()
        children = conn.execute(
            "SELECT number, kind, state, title FROM items WHERE parent_number = ? ORDER BY number",
            (args.number,),
        ).fetchall()
        if args.json:
            print(
                json.dumps(
                    {
                        "number": args.number,
                        "out": [dict(r) for r in out_rows],
                        "in": [dict(r) for r in in_rows],
                        "children": [dict(r) for r in children],
                    },
                    indent=2,
                )
            )
            return 0
        print(f"# Refs for #{args.number} ({slug})")
        if children:
            print("\nSub-issues:")
            for r in children:
                print(f"  #{r['number']} [{r['state']}] {r['title']}")
        if out_rows:
            print("\nOutgoing:")
            for r in out_rows:
                print(f"  {r['rel']} #{r['number']} [{r['kind'] or '?'}/{r['state'] or '?'}] {r['title'] or ''}")
        if in_rows:
            print("\nIncoming:")
            for r in in_rows:
                print(f"  #{r['number']} ({r['rel']}) [{r['kind'] or '?'}/{r['state'] or '?'}] {r['title'] or ''}")
        return 0
    finally:
        conn.close()


def _median(vals: list[float]) -> float | None:
    if not vals:
        return None
    s = sorted(vals)
    n = len(s)
    mid = n // 2
    return (s[mid - 1] + s[mid]) / 2.0 if n % 2 == 0 else s[mid]


def _percentile(vals: list[float], p: float) -> float | None:
    if not vals:
        return None
    s = sorted(vals)
    idx = min(len(s) - 1, max(0, int(round((len(s) - 1) * p))))
    return s[idx]


_NOREPLY_RE = re.compile(r"^(?:\d+\+)?([^@]+)@users\.noreply\.github\.com$", re.IGNORECASE)


def _norm_ident(value: str) -> str:
    return re.sub(r"[^a-z0-9]", "", (value or "").lower())


def _resolve_git_author(
    name: str,
    email: str,
    known_logins: dict[str, str],
    known_norm: dict[str, str],
) -> tuple[str, str]:
    """Return (lower_key, display_name) matching a known GitHub login when possible."""
    raw_email = (email or "").strip()
    raw_name = (name or "").strip()

    m = _NOREPLY_RE.match(raw_email)
    if m:
        login_low = m.group(1).lower()
        return login_low, known_logins.get(login_low, m.group(1))

    name_low = raw_name.lower()
    if name_low and name_low in known_logins:
        return name_low, known_logins[name_low]

    email_local = raw_email.split("@", 1)[0].lower() if "@" in raw_email else ""
    if email_local and email_local in known_logins:
        return email_local, known_logins[email_local]

    for candidate in (name_low, email_local):
        nk = _norm_ident(candidate)
        if nk and nk in known_norm:
            matched_low = known_norm[nk]
            return matched_low, known_logins.get(matched_low, matched_low)

    if name_low:
        return name_low, raw_name
    if email_local:
        return email_local, email_local
    return "", ""


def collect_git_insights(
    cwd: str | None,
    days: int,
    now_s: int,
    known_logins: dict[str, str] | None = None,
    filter_author: str = "",
) -> dict[str, Any]:
    empty = {
        "available": False,
        "commits": 0,
        "commitsPrev": 0,
        "additions": 0,
        "deletions": 0,
        "activeDays": 0,
        "byWeekday": [0, 0, 0, 0, 0, 0, 0],
        "dailyCommits": {},
        "authorDailyCommits": {},
        "authorNames": {},
        "authors": {},
        "topAreas": [],
    }
    if not cwd or not Path(cwd).exists():
        return empty

    logins_map = known_logins or {}
    norm_map: dict[str, str] = {}
    for low in logins_map:
        nk = _norm_ident(low)
        if nk and nk not in norm_map:
            norm_map[nk] = low

    start_s = now_s - days * 86400 if days > 0 else 0
    prev_start_s = now_s - days * 2 * 86400 if days > 0 else 0
    flt = (filter_author or "").strip().lower()

    # Fast header-only git log for commit counts, weekday histogram, daily timeline, and authors
    cmd_log = [
        "git",
        "--no-optional-locks",
        "-C",
        cwd,
        "log",
        "--no-merges",
        "--format=%ct|%an|%ae",
    ]
    if days > 0:
        cmd_log.append(f"--since={prev_start_s}")
    else:
        cmd_log.extend(["-n", "5000"])

    try:
        res = subprocess.run(cmd_log, capture_output=True, text=True, timeout=5, check=False)
        if res.returncode != 0:
            return empty
    except Exception:
        return empty

    commits = 0
    commits_prev = 0
    active_days: set[str] = set()
    by_weekday = [0, 0, 0, 0, 0, 0, 0]
    daily_commits: Counter[str] = Counter()
    author_daily_commits: dict[str, Counter[str]] = defaultdict(Counter)
    author_names: dict[str, str] = {}
    authors: Counter[str] = Counter()

    for line in res.stdout.splitlines():
        parts = line.split("|", 2)
        try:
            ts = int(parts[0])
        except ValueError:
            continue
        raw_name = parts[1].strip() if len(parts) > 1 else ""
        raw_email = parts[2].strip() if len(parts) > 2 else ""
        author_low, author_disp = _resolve_git_author(raw_name, raw_email, logins_map, norm_map)
        if flt and author_low != flt:
            continue
        if days == 0 or ts >= start_s:
            commits += 1
            dt = datetime.fromtimestamp(ts, tz=timezone.utc)
            day_key = dt.strftime("%Y-%m-%d")
            active_days.add(day_key)
            daily_commits[day_key] += 1
            by_weekday[dt.weekday()] += 1
            if author_low:
                authors[author_low] += 1
                author_daily_commits[author_low][day_key] += 1
                if author_low not in author_names:
                    author_names[author_low] = author_disp
        elif ts >= prev_start_s:
            commits_prev += 1

    # Bounded numstat pass (current period only, max 600 recent commits) for top touched areas
    additions = 0
    deletions = 0
    area_commits: Counter[str] = Counter()
    area_add: Counter[str] = Counter()
    area_del: Counter[str] = Counter()

    cmd_stat = [
        "git",
        "--no-optional-locks",
        "-C",
        cwd,
        "log",
        "--no-merges",
        "-n",
        "600",
        "--format=@@@",
        "--numstat",
    ]
    if days > 0:
        cmd_stat.append(f"--since={start_s}")

    cur_areas: set[str] = set()

    def flush_commit() -> None:
        for a in cur_areas:
            area_commits[a] += 1
        cur_areas.clear()

    with contextlib.suppress(Exception):
        sres = subprocess.run(cmd_stat, capture_output=True, text=True, timeout=4, check=False)
        if sres.returncode == 0:
            for line in sres.stdout.splitlines():
                if line == "@@@":
                    flush_commit()
                elif "\t" in line:
                    parts = line.split("\t", 2)
                    if len(parts) != 3:
                        continue
                    a_s, d_s, path = parts
                    add = int(a_s) if a_s.isdigit() else 0
                    dele = int(d_s) if d_s.isdigit() else 0
                    additions += add
                    deletions += dele
                    clean_p = path.strip().strip('"')
                    if "=>" in clean_p:
                        clean_p = clean_p.split("=>")[-1].strip().strip("}")
                    segs = [s for s in clean_p.split("/") if s]
                    area = "/".join(segs[:2]) if len(segs) >= 2 else (segs[0] if segs else ".")
                    cur_areas.add(area)
                    area_add[area] += add
                    area_del[area] += dele
            flush_commit()

    top_areas = [
        {
            "area": area,
            "commits": int(cnt),
            "additions": int(area_add[area]),
            "deletions": int(area_del[area]),
        }
        for area, cnt in area_commits.most_common(10)
    ]
    return {
        "available": True,
        "commits": commits,
        "commitsPrev": commits_prev,
        "additions": additions,
        "deletions": deletions,
        "activeDays": len(active_days),
        "byWeekday": by_weekday,
        "dailyCommits": dict(daily_commits),
        "authorDailyCommits": {k: dict(v) for k, v in author_daily_commits.items()},
        "authorNames": author_names,
        "authors": dict(authors),
        "topAreas": top_areas,
    }


def compute_insights(args: argparse.Namespace, list_limit: int = 10) -> dict[str, Any]:
    """Everything the Insights tab and the Markdown report show. `list_limit` caps each list of items."""
    slug = args.repo or detect_repo_slug(args.cwd)
    if not slug or "/" not in slug:
        return {"ok": False, "error": "Could not determine owner/repo"}
    db_path = db_path_for(slug, args.db)
    if not db_path.exists():
        return {"ok": True, "notInitialized": True, "repo": slug}

    days = int(args.days)
    filter_author = (args.author or "").strip().lower()
    filter_label = (args.label or "").strip().lower()
    now_t = int(time.time())
    end_ms = now_t * 1000
    start_ms = (now_t - days * 86400) * 1000 if days > 0 else 0
    prev_start_ms = (now_t - days * 2 * 86400) * 1000 if days > 0 else 0

    conn = open_db(db_path, readonly=True)
    try:
        items = conn.execute("SELECT * FROM items").fetchall()
        comments = conn.execute("SELECT item_number, author, created_at FROM comments").fetchall()
        refs_cnt = int(conn.execute("SELECT COUNT(*) AS c FROM refs").fetchone()["c"])
        synced_at = int(get_meta(conn, "last_sync_ms", "0") or 0)
        backfill_done = (
            get_meta(conn, "backfill_prs_done") == "1"
            and get_meta(conn, "backfill_issues_done") == "1"
        )
    except sqlite3.OperationalError as exc:
        if "no such table" in str(exc).lower():
            return {"ok": True, "notInitialized": True, "repo": slug}
        raise
    finally:
        conn.close()

    total_indexed = len(items)
    comments_indexed = len(comments)

    known_logins: dict[str, str] = {}
    for r in items:
        au = (r["author"] or "").strip()
        if au and au.lower() not in known_logins:
            known_logins[au.lower()] = au
    for cm in comments:
        au = (cm["author"] or "").strip()
        if au and au.lower() not in known_logins:
            known_logins[au.lower()] = au

    if filter_author or filter_label:
        filtered_items = []
        for r in items:
            if filter_author:
                au = (r["author"] or "").lower()
                assignees = [str(u).lower() for u in json.loads(r["assignees_json"] or "[]")]
                if au != filter_author and filter_author not in assignees:
                    continue
            if filter_label:
                lbs = [str(l.get("name") or "").lower() for l in json.loads(r["labels_json"] or "[]")]
                if filter_label not in lbs:
                    continue
            filtered_items.append(r)
        items = filtered_items
        kept_nums = {int(r["number"]) for r in items}
        comments = [
            c
            for c in comments
            if int(c["item_number"]) in kept_nums
            and (not filter_author or (c["author"] or "").lower() == filter_author)
        ]

    git_info = collect_git_insights(
        args.cwd,
        days,
        now_t,
        known_logins=known_logins,
        filter_author=filter_author,
    )

    # Counters
    prs_merged = prs_merged_prev = prs_opened = prs_opened_prev = prs_closed = 0
    prs_drafted = prs_drafted_prev = 0
    prs_open_now = prs_draft_now = prs_ci_fail_now = prs_approved_now = prs_review_req_now = 0
    issues_opened = issues_opened_prev = issues_closed = issues_closed_prev = issues_open_now = 0
    total_add = total_del = 0
    merge_hours: list[float] = []
    close_hours: list[float] = []
    active_authors: set[str] = set()

    # Determine timeline bucketing
    if days > 0 and days <= 30:
        bucket_days = 1
        bucket_count = days
    elif days > 30:
        bucket_days = 7
        bucket_count = max(1, (days + 6) // 7)
    else:
        min_created = min((int(r["created_ms"]) for r in items if int(r["created_ms"] or 0) > 0), default=end_ms - 30 * 86400_000)
        span_days = max(7, int((end_ms - min_created) / 86400_000) + 1)
        bucket_days = max(1, (span_days + 19) // 20)
        bucket_count = min(24, max(1, (span_days + bucket_days - 1) // bucket_days))

    end_day_dt = datetime.fromtimestamp(now_t, tz=timezone.utc).replace(
        hour=0, minute=0, second=0, microsecond=0
    ) + timedelta(days=1)
    timeline_end_ms = int(end_day_dt.timestamp() * 1000)
    bucket_ms = bucket_days * 86400_000
    timeline_start_ms = timeline_end_ms - bucket_count * bucket_ms

    timeline: list[dict[str, Any]] = []
    for idx in range(bucket_count):
        b_start = timeline_start_ms + idx * bucket_ms
        dt = datetime.fromtimestamp(b_start / 1000, tz=timezone.utc)
        lbl = dt.strftime("%b %d") if bucket_days < 28 else dt.strftime("%b %y")
        timeline.append(
            {
                "label": lbl,
                "startMs": b_start,
                "prsMerged": 0,
                "prsDrafted": 0,
                "prsOpened": 0,
                "issuesClosed": 0,
                "issuesOpened": 0,
                "commits": 0,
            }
        )

    def bucket_idx(ms: int) -> int | None:
        if ms < timeline_start_ms or ms >= timeline_end_ms:
            return None
        idx = int((ms - timeline_start_ms) // bucket_ms)
        return idx if 0 <= idx < bucket_count else None

    # Populate git commits into timeline buckets
    for day_str, cnt in git_info["dailyCommits"].items():
        dms = parse_iso_ms(day_str + "T12:00:00Z")
        bi = bucket_idx(dms)
        if bi is not None:
            timeline[bi]["commits"] += int(cnt)

    # Contributor & label accumulators
    contrib: dict[str, dict[str, Any]] = defaultdict(
        lambda: {
            "author": "",
            "prsMerged": 0,
            "prsDrafted": 0,
            "prsOpen": 0,
            "issuesOpened": 0,
            "issuesClosed": 0,
            "comments": 0,
            "additions": 0,
            "deletions": 0,
            "commits": 0,
            "daily": {
                "commits": [0] * bucket_count,
                "prsDrafted": [0] * bucket_count,
                "prsMerged": [0] * bucket_count,
            },
        }
    )
    label_stats: dict[str, dict[str, Any]] = {}

    failing_prs: list[dict[str, Any]] = []
    stale_prs: list[dict[str, Any]] = []
    stale_issues: list[dict[str, Any]] = []
    epics: list[dict[str, Any]] = []
    recent_merged: list[dict[str, Any]] = []
    recent_closed: list[dict[str, Any]] = []
    workflow_counts: Counter[str] = Counter()
    stuck_items: list[dict[str, Any]] = []

    stale_pr_cutoff = end_ms - 7 * 86400_000
    stale_issue_cutoff = end_ms - 30 * 86400_000

    for r in items:
        kind = r["kind"]
        state = r["state"]
        author = r["author"] or ""
        created_ms = int(r["created_ms"] or 0)
        updated_ms = int(r["updated_ms"] or 0)
        closed_ms = parse_iso_ms(r["closed_at"])
        merged_ms = parse_iso_ms(r["merged_at"])
        in_created = days == 0 or created_ms >= start_ms
        in_prev_created = days > 0 and prev_start_ms <= created_ms < start_ms
        in_merged = merged_ms > 0 and (days == 0 or merged_ms >= start_ms)
        in_prev_merged = days > 0 and prev_start_ms <= merged_ms < start_ms
        in_closed = closed_ms > 0 and (days == 0 or closed_ms >= start_ms)
        in_prev_closed = days > 0 and prev_start_ms <= closed_ms < start_ms
        in_any = in_created or in_merged or in_closed or (days == 0)

        labels = json.loads(r["labels_json"] or "[]")
        label_names_low = set()
        for lb in labels:
            lname = lb.get("name") or ""
            if not lname:
                continue
            key = lname.lower()
            label_names_low.add(key)
            if state == "OPEN" and (key.startswith("factory:") or key in ("não mergear", "nao mergear", "blocked")):
                workflow_counts[lname] += 1
            st = label_stats.get(key)
            if not st:
                st = {
                    "name": lname,
                    "color": lb.get("color") or "",
                    "openIssues": 0,
                    "closedIssues": 0,
                    "openPrs": 0,
                    "mergedPrs": 0,
                    "inPeriod": 0,
                    "total": 0,
                }
                label_stats[key] = st
            st["total"] += 1
            if in_any or state == "OPEN":
                st["inPeriod"] += 1
            if kind == "issue":
                if state == "OPEN":
                    st["openIssues"] += 1
                else:
                    st["closedIssues"] += 1
            else:
                if state == "OPEN":
                    st["openPrs"] += 1
                elif state == "MERGED":
                    st["mergedPrs"] += 1

        if state == "OPEN" and ("factory:stuck" in label_names_low or "factory:needs-info" in label_names_low or "blocked" in label_names_low):
            stuck_items.append(
                {
                    "kind": kind,
                    "number": int(r["number"]),
                    "title": r["title"],
                    "author": author,
                    "url": r["url"],
                    "updatedAt": updated_ms,
                    "tags": [lb["name"] for lb in labels if lb.get("name", "").lower() in ("factory:stuck", "factory:needs-info", "blocked")],
                }
            )

        if kind == "pr":
            if state == "OPEN":
                prs_open_now += 1
                if r["draft"]:
                    prs_draft_now += 1
                if r["ci"] == "fail":
                    prs_ci_fail_now += 1
                    failing_prs.append(
                        {
                            "kind": "pr",
                            "number": int(r["number"]),
                            "title": r["title"],
                            "author": author,
                            "branch": r["branch"],
                            "url": r["url"],
                            "updatedAt": updated_ms,
                            "checks": json.loads(r["checks_json"] or "{}"),
                            "failed": json.loads(r["failed_json"] or "[]"),
                        }
                    )
                if r["review_decision"] == "APPROVED":
                    prs_approved_now += 1
                if json.loads(r["review_requests_json"] or "[]"):
                    prs_review_req_now += 1
                if updated_ms > 0 and updated_ms < stale_pr_cutoff:
                    stale_prs.append(
                        {
                            "kind": "pr",
                            "number": int(r["number"]),
                            "title": r["title"],
                            "author": author,
                            "draft": bool(r["draft"]),
                            "url": r["url"],
                            "updatedAt": updated_ms,
                            "staleDays": int((end_ms - updated_ms) / 86400_000),
                        }
                    )
                if author:
                    c = contrib[author.lower()]
                    c["author"] = c["author"] or author
                    c["prsOpen"] += 1

            if in_created:
                prs_opened += 1
                if author:
                    active_authors.add(author.lower())
                bi = bucket_idx(created_ms)
                if bi is not None:
                    timeline[bi]["prsOpened"] += 1
                if r["draft"]:
                    prs_drafted += 1
                    if bi is not None:
                        timeline[bi]["prsDrafted"] += 1
                    if author:
                        c = contrib[author.lower()]
                        c["author"] = c["author"] or author
                        c["prsDrafted"] += 1
                        if bi is not None:
                            c["daily"]["prsDrafted"][bi] += 1
            elif in_prev_created:
                prs_opened_prev += 1
                if r["draft"]:
                    prs_drafted_prev += 1

            if state == "MERGED":
                if in_merged:
                    prs_merged += 1
                    add = int(r["additions"] or 0)
                    dele = int(r["deletions"] or 0)
                    total_add += add
                    total_del += dele
                    mh = (merged_ms - created_ms) / 3_600_000.0 if created_ms > 0 and merged_ms >= created_ms else None
                    if mh is not None:
                        merge_hours.append(mh)
                    bi = bucket_idx(merged_ms)
                    if bi is not None:
                        timeline[bi]["prsMerged"] += 1
                    if author:
                        active_authors.add(author.lower())
                        c = contrib[author.lower()]
                        c["author"] = c["author"] or author
                        c["prsMerged"] += 1
                        c["additions"] += add
                        c["deletions"] += dele
                        if bi is not None:
                            c["daily"]["prsMerged"][bi] += 1
                    recent_merged.append(
                        {
                            "kind": "pr",
                            "number": int(r["number"]),
                            "title": r["title"],
                            "author": author,
                            "additions": add,
                            "deletions": dele,
                            "url": r["url"],
                            "mergedAt": merged_ms,
                            "mergeHours": round(mh, 1) if mh is not None else None,
                        }
                    )
                elif in_prev_merged:
                    prs_merged_prev += 1
            elif state == "CLOSED" and in_closed:
                prs_closed += 1

        else:  # issue
            if state == "OPEN":
                issues_open_now += 1
                if updated_ms > 0 and updated_ms < stale_issue_cutoff:
                    stale_issues.append(
                        {
                            "kind": "issue",
                            "number": int(r["number"]),
                            "title": r["title"],
                            "author": author,
                            "url": r["url"],
                            "updatedAt": updated_ms,
                            "staleDays": int((end_ms - updated_ms) / 86400_000),
                        }
                    )
                if int(r["sub_total"] or 0) > 0:
                    st_tot = int(r["sub_total"])
                    st_cmp = int(r["sub_completed"] or 0)
                    epics.append(
                        {
                            "kind": "issue",
                            "number": int(r["number"]),
                            "title": r["title"],
                            "author": author,
                            "url": r["url"],
                            "subTotal": st_tot,
                            "subCompleted": st_cmp,
                            "pct": int(round((st_cmp / st_tot) * 100)) if st_tot else 0,
                            "updatedAt": updated_ms,
                        }
                    )

            if in_created:
                issues_opened += 1
                bi = bucket_idx(created_ms)
                if bi is not None:
                    timeline[bi]["issuesOpened"] += 1
                if author:
                    active_authors.add(author.lower())
                    c = contrib[author.lower()]
                    c["author"] = c["author"] or author
                    c["issuesOpened"] += 1
            elif in_prev_created:
                issues_opened_prev += 1

            if state == "CLOSED":
                if in_closed:
                    issues_closed += 1
                    recent_closed.append(
                        {
                            "kind": "issue",
                            "number": int(r["number"]),
                            "title": r["title"],
                            "author": author,
                            "url": r["url"],
                            "closedAt": closed_ms,
                        }
                    )
                    bi = bucket_idx(closed_ms)
                    if bi is not None:
                        timeline[bi]["issuesClosed"] += 1
                    if created_ms > 0 and closed_ms >= created_ms:
                        close_hours.append((closed_ms - created_ms) / 3_600_000.0)
                    if author:
                        c = contrib[author.lower()]
                        c["author"] = c["author"] or author
                        c["issuesClosed"] += 1
                elif in_prev_closed:
                    issues_closed_prev += 1

    # Comments in period
    comments_in_period = 0
    for cm in comments:
        cms = parse_iso_ms(cm["created_at"])
        if days == 0 or cms >= start_ms:
            comments_in_period += 1
            au = (cm["author"] or "").strip()
            if au:
                active_authors.add(au.lower())
                c = contrib[au.lower()]
                c["author"] = c["author"] or au
                c["comments"] += 1

    # Merge git commit counts & daily commit series per contributor
    for g_author, g_cnt in git_info["authors"].items():
        if filter_author and g_author != filter_author:
            continue
        c = contrib[g_author]
        c["author"] = c["author"] or git_info["authorNames"].get(g_author, g_author)
        c["commits"] += int(g_cnt)
        active_authors.add(g_author)
        for day_str, d_cnt in git_info["authorDailyCommits"].get(g_author, {}).items():
            dms = parse_iso_ms(day_str + "T12:00:00Z")
            bi = bucket_idx(dms)
            if bi is not None:
                c["daily"]["commits"][bi] += int(d_cnt)

    contributors = sorted(
        [
            c
            for c in contrib.values()
            if c["author"] and (c["commits"] or c["prsMerged"] or c["prsDrafted"] or c["prsOpen"] or c["issuesOpened"] or c["comments"])
        ],
        key=lambda c: (
            c["prsMerged"] * 4 + c["prsDrafted"] * 1.5 + c["commits"] * 0.5 + c["issuesClosed"] * 2 + c["issuesOpened"] + c["comments"] * 0.25,
            c["additions"],
        ),
        reverse=True,
    )[:12]

    top_labels = sorted(
        label_stats.values(),
        key=lambda l: (l["openIssues"] + l["openPrs"], l["inPeriod"], l["total"]),
        reverse=True,
    )[:12]

    failing_prs.sort(key=lambda x: x["updatedAt"], reverse=True)
    stale_prs.sort(key=lambda x: x["updatedAt"])
    stale_issues.sort(key=lambda x: x["updatedAt"])
    epics.sort(key=lambda x: (x["subTotal"] - x["subCompleted"], x["subTotal"], x["updatedAt"]), reverse=True)
    recent_merged.sort(key=lambda x: x["mergedAt"], reverse=True)
    recent_closed.sort(key=lambda x: x["closedAt"], reverse=True)

    med_merge = _median(merge_hours)
    p90_merge = _percentile(merge_hours, 0.9)
    med_close = _median(close_hours)

    stuck_items.sort(key=lambda x: x["updatedAt"])

    span_total_days = max(1, bucket_count * bucket_days)

    return {
        "ok": True,
        "repo": slug,
        "period": {"days": days, "startMs": start_ms, "endMs": end_ms, "bucketDays": bucket_days},
        "filters": {"author": filter_author, "label": filter_label},
        "cache": {
            "totalIndexed": total_indexed,
            "commentsIndexed": comments_indexed,
            "refsIndexed": refs_cnt,
            "backfillDone": backfill_done,
            "syncedAt": synced_at,
        },
        "workflow": {
            "counts": dict(workflow_counts.most_common(8)),
            "stuckItems": stuck_items[:8],
        },
        "summary": {
            "prsMerged": prs_merged,
            "prsMergedPrev": prs_merged_prev,
            "prsDrafted": prs_drafted,
            "prsDraftedPrev": prs_drafted_prev,
            "prsOpened": prs_opened,
            "prsOpenedPrev": prs_opened_prev,
            "prsClosed": prs_closed,
            "prsOpenNow": prs_open_now,
            "prsDraftNow": prs_draft_now,
            "prsCiFailNow": prs_ci_fail_now,
            "prsApprovedNow": prs_approved_now,
            "prsReviewReqNow": prs_review_req_now,
            "issuesOpened": issues_opened,
            "issuesOpenedPrev": issues_opened_prev,
            "issuesClosed": issues_closed,
            "issuesClosedPrev": issues_closed_prev,
            "issuesOpenNow": issues_open_now,
            "netIssues": issues_opened - issues_closed,
            "additions": total_add,
            "deletions": total_del,
            "avgPrSize": int(round((total_add + total_del) / prs_merged)) if prs_merged else 0,
            "commitsPerDay": round(git_info["commits"] / span_total_days, 2) if git_info["available"] else 0,
            "commentsInPeriod": comments_in_period,
            "medianMergeHours": round(med_merge, 1) if med_merge is not None else None,
            "p90MergeHours": round(p90_merge, 1) if p90_merge is not None else None,
            "medianCloseHours": round(med_close, 1) if med_close is not None else None,
            "activeContributors": len(active_authors),
        },
        "timeline": timeline,
        "contributors": contributors,
        "labels": top_labels,
        "epics": epics[:list_limit],
        "health": {
            "failingPrs": failing_prs[:8],
            "stalePrs": stale_prs[:8],
            "staleIssues": stale_issues[:8],
            "recentMerged": recent_merged[:list_limit],
            "recentClosed": recent_closed[:list_limit],
        },
        "git": {
            "available": git_info["available"],
            "commits": git_info["commits"],
            "commitsPrev": git_info["commitsPrev"],
            "additions": git_info["additions"],
            "deletions": git_info["deletions"],
            "activeDays": git_info["activeDays"],
            "byWeekday": git_info["byWeekday"],
            "topAreas": git_info["topAreas"],
        },
    }


def _md_text(value: Any) -> str:
    """A title as inline Markdown: one line, and nothing in it that starts a link, code or HTML."""
    return re.sub(r"([\\`*\[\]<>])", r"\\\1", " ".join(str(value or "").split()))


def _md_hours(hours: float | None) -> str:
    if hours is None:
        return "n/a"
    if hours < 1:
        return f"{max(1, round(hours * 60))}m"
    return f"{hours:.1f}h" if hours < 48 else f"{hours / 24:.1f}d"


def _md_change(cur: int, prev: int, days: int) -> str:
    return f" ({cur - prev:+d} vs previous {days}d)" if days > 0 else ""


def render_insights_markdown(res: dict[str, Any]) -> str:
    """The insights as a report to paste into a recap or hand to an agent."""
    s, health, git = res["summary"], res["health"], res["git"]
    days = res["period"]["days"]
    day = lambda ms: datetime.fromtimestamp(ms / 1000, tz=timezone.utc).strftime("%Y-%m-%d")
    end = res["period"]["endMs"]
    period = f"last {days} days ({day(res['period']['startMs'])} to {day(end)})" if days > 0 else f"all indexed history (to {day(end)})"
    out = [f"# {res['repo']}: {period}", ""]

    scope = [f"author @{res['filters']['author']}"] if res["filters"]["author"] else []
    if res["filters"]["label"]:
        scope.append(f"label `{res['filters']['label']}`")
    if scope:
        out += [f"Filtered to {' and '.join(scope)}.", ""]
    if not res["cache"]["backfillDone"]:
        out += ["> The local history is still being downloaded, so older items may be missing.", ""]

    out += [
        "## Summary",
        "",
        f"- Merged PRs: {s['prsMerged']}{_md_change(s['prsMerged'], s['prsMergedPrev'], days)}, +{s['additions']} / -{s['deletions']} lines",
        f"- Closed issues: {s['issuesClosed']}{_md_change(s['issuesClosed'], s['issuesClosedPrev'], days)}, {s['issuesOpened']} opened",
        f"- Median merge time: {_md_hours(s['medianMergeHours'])} (p90 {_md_hours(s['p90MergeHours'])}); median issue close time: {_md_hours(s['medianCloseHours'])}",
        f"- Open now: {s['prsOpenNow']} PRs ({s['prsDraftNow']} drafts, {s['prsCiFailNow']} failing CI), {s['issuesOpenNow']} issues",
    ]
    if git["available"]:
        out.append(f"- Commits: {git['commits']} on {git['activeDays']} active days")

    def section(title: str, rows: list[dict[str, Any]], line: Any, total: int | None = None) -> None:
        if not rows:
            return
        out.extend(["", f"## {title}", ""])
        out.extend(f"- [#{r['number']}]({r['url']}) {_md_text(r['title'])}{line(r)}" for r in rows)
        if total is not None and total > len(rows):
            out.append(f"- …and {total - len(rows)} more")

    by = lambda r: f" (@{r['author']})" if r.get("author") else ""
    failed = lambda r: ", ".join(_md_text(c.get("name")) for c in r["failed"][:4] if c.get("name"))
    section("Merged PRs", health["recentMerged"], by, s["prsMerged"])
    section("Closed issues", health["recentClosed"], lambda r: "", s["issuesClosed"])
    section("Epic progress", res["epics"], lambda r: f": {r['subCompleted']}/{r['subTotal']} ({r['pct']}%)")
    section("Failing CI", health["failingPrs"], lambda r: by(r) + (f": {failed(r)}" if failed(r) else ""), s["prsCiFailNow"])
    section("Blocked", res["workflow"]["stuckItems"], lambda r: f": {', '.join(f'`{t}`' for t in r['tags'])}")
    section("Stale PRs", health["stalePrs"], lambda r: f": no update for {r['staleDays']} days")
    if git["topAreas"]:
        out += ["", "## Git hotspots", ""]
        out += [f"- `{a['area']}`: {a['commits']} commits, +{a['additions']} / -{a['deletions']}" for a in git["topAreas"]]
    return "\n".join(out) + "\n"


def cmd_insights(args: argparse.Namespace) -> int:
    if not getattr(args, "markdown", False):
        res = compute_insights(args)
        print(json.dumps(res))
        return 0 if res["ok"] else 1
    res = compute_insights(args, list_limit=30)
    if not res["ok"] or res.get("notInitialized"):
        print(res.get("error") or f"Cache not initialized for {res['repo']}. Run: gh-cache sync --repo {res['repo']}", file=sys.stderr)
        return 1
    print(render_insights_markdown(res), end="")
    return 0


def cmd_stats(args: argparse.Namespace) -> int:
    slug = args.repo or detect_repo_slug(args.cwd)
    if not slug or "/" not in slug:
        print(json.dumps({"ok": False, "error": "Could not determine owner/repo"}))
        return 1
    db_path = db_path_for(slug, args.db)
    if not db_path.exists():
        print(json.dumps({"ok": True, "exists": False, "repo": slug, "db": str(db_path)}))
        return 0
    conn = open_db(db_path, readonly=True)
    try:
        counts = {}
        for r in conn.execute("SELECT kind, state, COUNT(*) AS c FROM items GROUP BY kind, state"):
            counts[f"{r['kind']}:{r['state']}"] = int(r["c"])
        comments_cnt = int(conn.execute("SELECT COUNT(*) AS c FROM comments").fetchone()["c"])
        refs_cnt = int(conn.execute("SELECT COUNT(*) AS c FROM refs").fetchone()["c"])
        print(
            json.dumps(
                {
                    "ok": True,
                    "exists": True,
                    "repo": slug,
                    "db": str(db_path),
                    "sizeBytes": db_path.stat().st_size,
                    "counts": counts,
                    "comments": comments_cnt,
                    "refs": refs_cnt,
                    "lastSyncAt": get_meta(conn, "last_sync_at"),
                    "lastSyncMs": int(get_meta(conn, "last_sync_ms", "0") or 0),
                    "backfillPrsDone": get_meta(conn, "backfill_prs_done") == "1",
                    "backfillIssuesDone": get_meta(conn, "backfill_issues_done") == "1",
                    "backfillCommentsDone": get_meta(conn, "backfill_comments_done") == "1",
                },
                indent=2,
            )
        )
        return 0
    finally:
        conn.close()


def vacuum_db(path: Path, fts_tables: tuple[str, ...]) -> dict[str, Any]:
    """Merges the FTS5 indexes and gives the file's unused pages back. Waits its turn behind a sync."""
    with file_lock(path.with_suffix(".sync.lock"), timeout=60.0) as sync_free, file_lock(
        path.with_suffix(".backfill.lock"), blocking=False
    ) as backfill_free:
        if not (sync_free and backfill_free):
            return {"ok": True, "busy": True}
        # Checkpoint first, so the size before counts what is still in the WAL.
        with contextlib.closing(sqlite3.connect(str(path), timeout=30.0, isolation_level=None)) as conn:
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            before = path.stat().st_size
            for table in fts_tables:
                conn.execute(f"INSERT INTO {table}({table}) VALUES('optimize')")
            conn.execute("VACUUM")
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        return {"ok": True, "beforeBytes": before, "afterBytes": path.stat().st_size}


def cmd_vacuum(args: argparse.Namespace) -> int:
    if args.all:
        return run_on_all(args)
    slug = args.repo or detect_repo_slug(args.cwd)
    if not slug or "/" not in slug:
        print(json.dumps({"ok": False, "error": "Could not determine owner/repo"}))
        return 1
    db_path = db_path_for(slug, args.db)
    if not db_path.exists():
        print(json.dumps({"ok": True, "notInitialized": True, "repo": slug}))
        return 0
    print(json.dumps({"repo": slug, **vacuum_db(db_path, ("items_fts", "comments_fts"))}))
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="Local SQLite + FTS5 cache for GitHub Issues & PRs")
    sub = ap.add_subparsers(dest="cmd", required=True)

    def add_common(p: argparse.ArgumentParser) -> None:
        p.add_argument("--repo", help="owner/name (defaults to git origin remote)")
        p.add_argument("--cwd", help="Working directory for gh / git")
        p.add_argument("--db", help="Override SQLite DB path")

    p_sync = sub.add_parser("sync", help="Sync GitHub issues/PRs into local SQLite")
    add_common(p_sync)
    p_sync.add_argument("--mode", choices=["fast", "incremental", "backfill", "full"], default="incremental")
    p_sync.add_argument("--max-age", type=int, default=0, help="Skip sync if updated within N seconds")
    p_sync.add_argument("--max-pages", type=int, default=50, help="Max GraphQL/REST pages for backfill")
    p_sync.add_argument("--page-size", type=int, default=30)
    p_sync.add_argument("--non-blocking", action="store_true")
    p_sync.add_argument("--no-comments", action="store_true")
    p_sync.add_argument("--space", default="")
    p_sync.add_argument("--space-name", default="")
    p_sync.add_argument("--repo-path", default="")
    p_sync.add_argument("--all", action="store_true", help="Sync every repository already in the cache")
    p_sync.set_defaults(func=cmd_sync)

    p_snapshot = sub.add_parser("snapshot", help="Fast read-only snapshot from local SQLite cache")
    add_common(p_snapshot)
    p_snapshot.add_argument("--page-size", type=int, default=30)
    p_snapshot.add_argument("--space", default="")
    p_snapshot.add_argument("--space-name", default="")
    p_snapshot.add_argument("--repo-path", default="")
    p_snapshot.set_defaults(func=cmd_snapshot)

    p_query = sub.add_parser("query", help="JSON query for Herdr github-panel")
    add_common(p_query)
    p_query.add_argument("--tab", choices=["prs", "issues", "all"], default="prs")
    p_query.add_argument("--q", default="")
    p_query.add_argument("--page", type=int, default=1)
    p_query.add_argument("--page-size", type=int, default=30)
    p_query.add_argument("--space", default="")
    p_query.add_argument("--space-name", default="")
    p_query.add_argument("--repo-path", default="")
    p_query.set_defaults(func=cmd_query)

    p_upsert = sub.add_parser("upsert", help="Write-through refresh of specific issue/PR numbers")
    add_common(p_upsert)
    p_upsert.add_argument("numbers", type=int, nargs="+")
    p_upsert.set_defaults(func=cmd_upsert)

    p_search = sub.add_parser("search", help="Fast full-text search (for agents & terminal)")
    add_common(p_search)
    p_search.add_argument("query", nargs="?", default="")
    p_search.add_argument("--kind", choices=["all", "pr", "issue"], default="all")
    p_search.add_argument("--state", choices=["open", "closed", "merged", "all"], default="all")
    p_search.add_argument("--limit", type=int, default=15)
    p_search.add_argument("--json", action="store_true")
    p_search.set_defaults(func=cmd_search)

    p_get = sub.add_parser("get", help="Fast JSON lookup of one cached item + comments + sub-issues")
    add_common(p_get)
    p_get.add_argument("number", type=int)
    p_get.set_defaults(func=cmd_get)

    p_show = sub.add_parser("show", help="Show a cached issue/PR cleanly")
    add_common(p_show)
    p_show.add_argument("number", type=int)
    p_show.add_argument("--comments", action="store_true")
    p_show.add_argument("--json", action="store_true")
    p_show.set_defaults(func=cmd_show)

    p_refs = sub.add_parser("refs", help="Show incoming/outgoing #references and sub-issues")
    add_common(p_refs)
    p_refs.add_argument("number", type=int)
    p_refs.add_argument("--json", action="store_true")
    p_refs.set_defaults(func=cmd_refs)

    p_insights = sub.add_parser("insights", help="Compute local repository insights from SQLite + git")
    add_common(p_insights)
    p_insights.add_argument("--days", type=int, default=30, help="Lookback window in days (0 = all time)")
    p_insights.add_argument("--author", default="", help="Filter insights to a single author/assignee")
    p_insights.add_argument("--label", default="", help="Filter insights to a single label")
    p_insights.add_argument("--markdown", action="store_true", help="Print a Markdown report instead of JSON")
    p_insights.set_defaults(func=cmd_insights)

    p_stats = sub.add_parser("stats", help="Show cache stats for a repository")
    add_common(p_stats)
    p_stats.set_defaults(func=cmd_stats)

    p_vacuum = sub.add_parser("vacuum", help="Optimize the FTS5 indexes and shrink the SQLite file")
    add_common(p_vacuum)
    p_vacuum.add_argument("--all", action="store_true", help="Vacuum every repository already in the cache")
    p_vacuum.set_defaults(func=cmd_vacuum)

    parsed = ap.parse_args()
    try:
        return int(parsed.func(parsed))
    except Exception as exc:
        as_json = parsed.cmd in ("sync", "snapshot", "query", "upsert", "stats", "insights", "get", "vacuum")
        if as_json and not getattr(parsed, "markdown", False):
            print(json.dumps({"ok": False, "error": str(exc)}))
        else:
            print(f"Error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
