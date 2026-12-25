"""The Python tools: herdr-sync, gh-cache, linear-cache, media-compact and image-strip's hook."""

import contextlib
import importlib.util
import io
import json
import os
import struct
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent.parent
sys.dont_write_bytecode = True


def load(path):
    spec = importlib.util.spec_from_file_location(path.stem.replace("-", "_"), path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


sync = load(HERE / "tools/herdr-sync.py")
cache = load(HERE / "config/tools/gh-cache.py")
linear = load(HERE / "config/tools/linear-cache.py")
hook = load(HERE / "config/mods/image-strip/hook.py")
media = load(HERE / "config/tools/media-compact.py")


class Temporary(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)


class Sync(Temporary):
    def setUp(self):
        super().setUp()
        self.src, self.dst = self.tmp / "src", self.tmp / "dst"
        self.dst.mkdir()
        self.write("lib/tool.js", "export const a = 1;\n")
        self.write("config/keys.json", '{"global": {"ctrl-p": "app.palette", "ctrl-k": "mod.open:my-panel"}}')
        self.write("config/mods/my-panel/mod.json", "{}")
        self.write("config/mods/my-panel/main.js", 'import { a } from "./lib/tool.js";\n')
        self.link("my-panel", "tool.js")

    def write(self, rel, text):
        path = self.src / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def link(self, mod, name, target=None):
        path = self.src / f"config/mods/{mod}/lib/{name}"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.symlink_to(target or f"../../../../lib/{name}")

    def errors(self, generated=None):
        files, skipped, errors = sync.plan(self.src, generated or {})
        return errors + sync.lint(self.src, files, skipped, generated or {}, sync.SHIPPED_MODS)

    def deploy(self):
        files, skipped, errors = sync.plan(self.src, {})
        self.assertEqual(errors, [])
        with contextlib.redirect_stdout(io.StringIO()):
            return sync.deploy(files, skipped, self.dst)

    def assertProblem(self, text):
        found = self.errors()
        self.assertTrue(any(text in e for e in found), found)

    def test_this_repository_is_clean(self):
        files, skipped, errors = sync.plan(HERE, {})
        self.assertEqual(errors + sync.lint(HERE, files, skipped, {}, sync.SHIPPED_MODS), [])

    def test_a_sound_config_has_no_problems(self):
        self.assertEqual(self.errors(), [])

    def test_finds_an_import_that_does_not_resolve(self):
        self.write("config/mods/my-panel/other.js", 'import "./gone.js";')
        self.assertProblem("`./gone.js` does not resolve")

    def test_finds_an_import_that_leaves_the_mod(self):
        self.write("config/mods/my-panel/other.js", 'import "../../x.js";')
        self.assertProblem("leaves the mod")

    def test_finds_a_link_nobody_imports(self):
        self.write("lib/extra.js", "")
        self.link("my-panel", "extra.js")
        self.assertProblem("lib/extra.js: linked but never imported")

    def test_a_lib_may_need_another(self):
        self.write("lib/tool.js", 'export { b as a } from "./extra.js";\n')
        self.write("lib/extra.js", "export const b = 1;\n")
        self.assertProblem("import `./extra.js` does not resolve in mods/my-panel/ (missing lib link?)")
        self.link("my-panel", "extra.js")
        self.assertEqual(self.errors(), [])

    def test_finds_a_link_under_another_name(self):
        self.link("my-panel", "renamed.js", "../../../../lib/tool.js")
        self.assertProblem("must be a link to herdr/lib/renamed.js")

    def test_finds_unknown_mods_and_commands_in_keys(self):
        self.write("config/keys.json", '{"global": {"a": "mod.open:no-such", "b": "nonsense.go"}}')
        self.assertProblem("unknown mod `no-such`")
        self.assertProblem("`nonsense.go` is neither")

    def test_finds_bad_names_and_missing_files(self):
        self.write("config/mods/agents/main.js", "")
        self.assertProblem("name must be <domain>-<role>")
        self.assertProblem("name is taken by Herdr")
        self.assertProblem("no mod.json")

    def test_finds_broken_json_and_dangling_links(self):
        self.write("config/layouts/x.json", "{")
        self.assertProblem("layouts/x.json")
        self.link("my-panel", "gone.js")
        self.assertProblem("dangling link")

    def test_deploys_real_files_and_only_what_changed(self):
        self.deploy()
        target = self.dst / "mods/my-panel/lib/tool.js"
        self.assertFalse(target.is_symlink())
        self.assertEqual(target.read_text(), "export const a = 1;\n")
        self.assertEqual(self.deploy(), ([], []))
        self.write("lib/tool.js", "export const a = 2;\n")
        self.assertEqual(self.deploy(), (["mods/my-panel/lib/tool.js"], []))

    def test_removes_only_what_it_deployed(self):
        self.write("config/mods/old-panel/main.js", "")
        self.deploy()
        mine = self.dst / "mods/hand-made/main.js"
        mine.parent.mkdir()
        mine.write_text("mine")
        (self.src / "config/mods/old-panel/main.js").unlink()
        self.assertEqual(self.deploy(), ([], ["mods/old-panel/main.js"]))
        self.assertFalse((self.dst / "mods/old-panel").exists())
        self.assertEqual(mine.read_text(), "mine")

    def test_a_placeholder_is_replaced_by_the_generated_file_or_left_alone(self):
        self.write("lib/tool.js", sync.PLACEHOLDER + "\n")
        built = self.tmp / "built.js"
        built.write_text("built")
        files, skipped, _ = sync.plan(self.src, {"tool.js": built})
        self.assertEqual((files["mods/my-panel/lib/tool.js"], skipped), (built, set()))
        self.assertEqual(sync.plan(self.src, {})[1], {"mods/my-panel/lib/tool.js"})


def node(number, title, body="", **more):
    return {"number": number, "title": title, "body": body, "updatedAt": f"2026-01-{number:02}T00:00:00Z", "createdAt": "2026-01-01T00:00:00Z", **more}


class GhCache(Temporary):
    def setUp(self):
        super().setUp()
        self.db = cache.open_db(self.tmp / "c.sqlite")
        self.addCleanup(self.db.close)
        cache.set_meta(self.db, "viewer", "Me")
        cache.upsert_items(self.db, [
            cache.normalize_pr(node(1, "Corrige importação", "Closes #3", author={"login": "me"}, labels={"nodes": [{"name": "area: import"}]})),
            cache.normalize_pr(node(2, "Draft work", isDraft=True, author={"login": "ana"})),
            cache.normalize_issue(node(3, "Import loses rows", author={"login": "ana"}, assignees={"nodes": [{"login": "me"}]})),
            cache.normalize_pr(node(4, "Merged work", state="MERGED")),
        ])

    def numbers(self, tab, query):
        return sorted(i["number"] for i in cache.execute_query(self.db, "a/b", tab, query)["items"])

    def test_filters(self):
        for tab, query, want in [
            ("prs", "", [1, 2]), ("issues", "", [3]), ("prs", "is:merged", [4]), ("prs", "is:all", [1, 2, 4]), ("prs", "is:draft", [2]),
            ("prs", "-is:draft", [1]), ("prs", "author:@me", [1]), ("issues", "assignee:@me", [3]), ("prs", "label:import", [1]),
            ("prs", "no:label", [2]), ("issues", "linked:pr", [3]), ("prs", "is:issue", [3]),
        ]:
            with self.subTest(tab=tab, query=query):
                self.assertEqual(self.numbers(tab, query), want)

    def test_search_ignores_accents_and_survives_odd_input(self):
        self.assertEqual(self.numbers("prs", "importacao"), [1])
        self.assertEqual(self.numbers("issues", "rows"), [3])
        for query in ['"', "a:b:c", "'; DROP TABLE items; --", "()*"]:
            with self.subTest(query=query):
                self.numbers("prs", query)
        self.assertEqual(self.numbers("prs", ""), [1, 2])

    def test_updating_an_item_replaces_it_in_the_search(self):
        cache.upsert_items(self.db, [cache.normalize_issue(node(3, "Renamed"))])
        self.assertEqual(self.numbers("issues", "rows"), [])
        self.assertEqual(self.numbers("issues", "renamed"), [3])

    def test_upsert_skips_unchanged_items_and_comments(self):
        same_issue = cache.normalize_issue(
            node(3, "Import loses rows", author={"login": "ana"}, assignees={"nodes": [{"login": "me"}]})
        )
        self.assertEqual(cache.upsert_items(self.db, [same_issue]), 0)
        comment = {"id": "c1", "item_number": 3, "author": "ana", "body": "hello", "created_at": "2026-01-03T00:00:00Z", "updated_at": "2026-01-03T00:00:00Z"}
        self.assertEqual(cache.upsert_comments(self.db, [comment]), 1)
        self.assertEqual(cache.upsert_comments(self.db, [comment]), 0)
        changed_comment = {**comment, "body": "updated", "updated_at": "2026-01-03T00:05:00Z"}
        self.assertEqual(cache.upsert_comments(self.db, [changed_comment]), 1)

    def test_a_light_update_keeps_the_known_check_results(self):
        contexts = {"nodes": [{"name": "unit", "conclusion": "FAILURE"}]}
        full = node(1, "x", commits={"nodes": [{"commit": {"statusCheckRollup": {"contexts": contexts}}}]})
        cache.upsert_items(self.db, [cache.normalize_pr(full)])
        cache.upsert_items(self.db, [cache.normalize_pr(node(1, "y"), preserve_ci=True)])
        self.assertEqual(self.numbers("prs", "status:failure"), [1])

    def test_check_summary(self):
        self.assertEqual(cache.summarize_checks(None)[0], "none")
        self.assertEqual(cache.summarize_checks({"checkRunCountsByState": [{"state": "SUCCESS", "count": 3}]})[:2], ("pass", {"pass": 3, "fail": 0, "pending": 0}))
        self.assertEqual(cache.summarize_checks({"checkRunCountsByState": [{"state": "SUCCESS", "count": 3}, {"state": "IN_PROGRESS", "count": 1}]})[0], "pending")

    def test_references(self):
        self.assertEqual(set(cache.extract_refs(1, "Closes #3, see #4 and #1")), {(1, 3, "closes"), (1, 4, "mentions")})

    def test_linked_prs_on_issues(self):
        # Issue #3 already has PR #1 referencing it via "Closes #3"
        items = cache.execute_query(self.db, "a/b", "issues", "")["items"]
        iss3 = next(i for i in items if i["number"] == 3)
        self.assertEqual([p["number"] for p in iss3["linkedPrs"]], [1])
        self.assertEqual(iss3["linkedPrs"][0]["state"], "OPEN")

        # Manual Development link (closedByPullRequestsReferences) without "Closes #N" text
        cache.upsert_items(self.db, [
            cache.normalize_issue(node(
                5,
                "Manual link issue",
                closedByPullRequestsReferences={"nodes": [
                    {"number": 4, "title": "Merged work", "state": "MERGED", "isDraft": False, "url": "https://example/4"},
                    {"number": 2, "title": "Draft work", "state": "OPEN", "isDraft": True, "url": "https://example/2"},
                ]},
            )),
        ])
        items2 = cache.execute_query(self.db, "a/b", "issues", "")["items"]
        iss5 = next(i for i in items2 if i["number"] == 5)
        # OPEN draft PR sorts ahead of MERGED PR
        self.assertEqual([p["number"] for p in iss5["linkedPrs"]], [2, 4])
        self.assertEqual(self.numbers("issues", "linked:pr"), [3, 5])

    def test_dates(self):
        self.assertEqual(cache.parse_iso_ms("1970-01-01T00:00:01Z"), 1000)
        self.assertEqual((cache.parse_iso_ms(None), cache.parse_iso_ms("soon")), (0, 0))

    def test_insights_contributors_commits_drafted_merged(self):
        import argparse
        from datetime import datetime, timedelta, timezone

        now = datetime.now(timezone.utc)
        d1 = (now - timedelta(days=2)).strftime("%Y-%m-%dT12:00:00Z")
        d2 = (now - timedelta(days=1)).strftime("%Y-%m-%dT12:00:00Z")
        ts1 = int((now - timedelta(days=2)).timestamp())
        ts2 = int((now - timedelta(days=1)).timestamp())

        db_path = self.tmp / "insights.sqlite"
        conn = cache.open_db(db_path)
        cache.upsert_items(conn, [
            cache.normalize_pr(node(10, "Draft PR", author={"login": "alice"}, isDraft=True, createdAt=d1, updatedAt=d1)),
            cache.normalize_pr(node(11, "Merged PR", author={"login": "alice"}, state="MERGED", isDraft=False, createdAt=d1, updatedAt=d2, mergedAt=d2)),
            cache.normalize_pr(node(12, "Bob Draft", author={"login": "bob"}, isDraft=True, createdAt=d2, updatedAt=d2)),
        ])
        conn.commit()
        conn.close()

        git_out = (
            f"{ts1}|Alice Smith|12345+alice@users.noreply.github.com\n"
            f"{ts2}|alice|alice@example.com\n"
            f"{ts2}|bob|bob@example.com\n"
        )
        fake_proc = mock.Mock(returncode=0, stdout=git_out, stderr="")
        fake_numstat = mock.Mock(returncode=0, stdout="", stderr="")

        def run_insights(author=""):
            out = io.StringIO()
            args = argparse.Namespace(repo="a/b", cwd=str(self.tmp), db=str(db_path), days=7, author=author, label="")
            with mock.patch.object(cache.subprocess, "run", side_effect=[fake_proc, fake_numstat]), contextlib.redirect_stdout(out):
                rc = cache.cmd_insights(args)
            self.assertEqual(rc, 0)
            return json.loads(out.getvalue())

        res = run_insights()
        self.assertEqual(res["period"]["bucketDays"], 1)
        self.assertEqual(res["summary"]["prsDrafted"], 2)
        self.assertEqual(res["summary"]["prsMerged"], 1)
        self.assertEqual(res["git"]["commits"], 3)
        self.assertEqual(sum(b["commits"] for b in res["timeline"]), 3)
        self.assertEqual(sum(b["prsDrafted"] for b in res["timeline"]), 2)
        self.assertEqual(sum(b["prsMerged"] for b in res["timeline"]), 1)

        by_author = {c["author"]: c for c in res["contributors"]}
        self.assertEqual(by_author["alice"]["commits"], 2)
        self.assertEqual(by_author["alice"]["prsDrafted"], 1)
        self.assertEqual(by_author["alice"]["prsMerged"], 1)
        self.assertEqual(sum(by_author["alice"]["daily"]["commits"]), 2)
        self.assertEqual(sum(by_author["alice"]["daily"]["prsDrafted"]), 1)
        self.assertEqual(sum(by_author["alice"]["daily"]["prsMerged"]), 1)
        self.assertEqual(by_author["bob"]["commits"], 1)
        self.assertEqual(by_author["bob"]["prsDrafted"], 1)

        # Filtering by author scopes commits, drafted PRs, and merged PRs.
        alice_only = run_insights(author="alice")
        self.assertEqual(alice_only["git"]["commits"], 2)
        self.assertEqual(alice_only["summary"]["prsDrafted"], 1)
        self.assertEqual(alice_only["summary"]["prsMerged"], 1)
        self.assertEqual(sum(b["commits"] for b in alice_only["timeline"]), 2)

    def test_snapshot_and_readonly_queries_work_while_sync_lock_and_writer_are_active(self):
        import argparse

        db_path = self.tmp / "snap.sqlite"
        conn = cache.open_db(db_path)
        self.assertFalse(conn.in_transaction, "open_db must not leave an uncommitted write transaction")
        with conn:
            cache.upsert_items(conn, [
                cache.normalize_pr(node(10, "Open PR", author={"login": "alice"})),
                cache.normalize_issue(node(11, "Open Issue", author={"login": "bob"})),
            ])
            cache.set_meta(conn, "last_sync_ms", "1700000000000")
            cache.set_meta(conn, "pr_open_total", "1")
            cache.set_meta(conn, "issue_open_total", "1")

        # Hold BOTH .sync.lock AND an active SQLite write transaction simultaneously.
        # WAL readers (snapshot, query, get) must still succeed immediately without blocking.
        lock_path = db_path.with_suffix(".sync.lock")
        with cache.file_lock(lock_path, blocking=True) as acquired:
            self.assertTrue(acquired)
            conn.execute("BEGIN IMMEDIATE")
            try:
                out_snap = io.StringIO()
                snap_args = argparse.Namespace(
                    repo="a/b", cwd=None, db=str(db_path), page_size=30,
                    space="sp0", space_name="sepro", repo_path="/src/r",
                )
                with contextlib.redirect_stdout(out_snap):
                    rc = cache.cmd_snapshot(snap_args)
                self.assertEqual(rc, 0)
                snap = json.loads(out_snap.getvalue())
                self.assertTrue(snap["ok"])
                self.assertEqual([p["number"] for p in snap["prs"]], [10])
                self.assertEqual([i["number"] for i in snap["issues"]], [11])
                self.assertEqual((snap["prTotal"], snap["issueTotal"]), (1, 1))

                out_q = io.StringIO()
                q_args = argparse.Namespace(
                    repo="a/b", cwd=None, db=str(db_path), tab="prs", q="Open",
                    page=1, page_size=30, space="sp0", space_name="sepro", repo_path="/src/r",
                )
                with contextlib.redirect_stdout(out_q):
                    rc_q = cache.cmd_query(q_args)
                self.assertEqual(rc_q, 0)
                qres = json.loads(out_q.getvalue())
                self.assertTrue(qres["ok"])
                self.assertEqual([p["number"] for p in qres["items"]], [10])

                out_get = io.StringIO()
                get_args = argparse.Namespace(repo="a/b", cwd=None, db=str(db_path), number=10)
                with contextlib.redirect_stdout(out_get):
                    rc_get = cache.cmd_get(get_args)
                self.assertEqual(rc_get, 0)
                gres = json.loads(out_get.getvalue())
                self.assertTrue(gres["ok"] and gres["found"])
            finally:
                conn.rollback()
                conn.close()

        # Missing DB returns notInitialized cleanly.
        out_missing = io.StringIO()
        miss_args = argparse.Namespace(
            repo="a/b", cwd=None, db=str(self.tmp / "missing.sqlite"), page_size=30,
            space="", space_name="", repo_path="",
        )
        with contextlib.redirect_stdout(out_missing):
            self.assertEqual(cache.cmd_snapshot(miss_args), 0)
        self.assertTrue(json.loads(out_missing.getvalue())["notInitialized"])


class CacheFiles(Temporary):
    """gh-cache's commands, on files in a cache folder of their own."""

    def setUp(self):
        super().setUp()
        for target in (cache, linear.gh):
            patch = mock.patch.object(target, "CACHE_DIR", self.tmp)
            patch.start()
            self.addCleanup(patch.stop)

    def make(self, slug, items=(), synced=True):
        path = cache.db_path_for(slug)
        with contextlib.closing(cache.open_db(path)) as conn, conn:
            cache.upsert_items(conn, list(items))
            if synced:
                cache.set_meta(conn, "repo", slug)
                cache.set_meta(conn, "last_sync_ms", cache.now_ms())
        return path

    def main(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(sys, "argv", ["gh-cache", *argv]), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = cache.main()
        return code, out.getvalue(), err.getvalue()

    def test_report(self):
        now = cache.datetime.now(cache.timezone.utc)
        day = lambda n: (now - cache.timedelta(days=n)).strftime("%Y-%m-%dT%H:%M:%SZ")
        failure = {"nodes": [{"commit": {"statusCheckRollup": {"contexts": {"nodes": [{"name": "unit", "conclusion": "FAILURE"}]}}}}]}
        merged = [
            cache.normalize_pr(node(n, f"Merged {n}", state="MERGED", url=f"u/{n}", author={"login": "ana"}, createdAt=day(3), mergedAt=day(1), additions=5))
            for n in range(1, 32)
        ]
        self.make("a/b", merged + [
            cache.normalize_pr(node(40, "Uses `x` [wip]\nnow", url="u/40", updatedAt=day(0), createdAt=day(1), commits=failure)),
            cache.normalize_issue(node(41, "Fixed", state="CLOSED", url="u/41", createdAt=day(4), closedAt=day(2))),
            cache.normalize_issue(node(42, "Epic", url="u/42", createdAt=day(90), updatedAt=day(0), subIssuesSummary={"total": 4, "completed": 1})),
            cache.normalize_issue(node(43, "Waits", url="u/43", createdAt=day(90), updatedAt=day(0), labels={"nodes": [{"name": "blocked"}]})),
        ])
        code, out, _ = self.main("insights", "--repo", "a/b", "--days", "7", "--markdown")
        self.assertEqual(code, 0)
        for line in [
            "- Merged PRs: 31 (+31 vs previous 7d), +155 / -0 lines", "- Median merge time: 2.0d (p90 2.0d); median issue close time: 2.0d", "- …and 1 more",
            "- [#41](u/41) Fixed", "- [#42](u/42) Epic: 1/4 (25%)", "- [#40](u/40) Uses \\`x\\` \\[wip\\] now: unit", "- [#43](u/43) Waits: `blocked`",
        ]:
            with self.subTest(line=line):
                self.assertIn(line, out.splitlines())
        self.assertNotIn("Git hotspots", out, "no checkout was given")
        code, out, _ = self.main("insights", "--repo", "a/b", "--days", "7")
        res = json.loads(out)
        self.assertEqual((code, res["summary"]["prsMerged"], len(res["health"]["recentMerged"]), res["health"]["recentClosed"][0]["number"]), (0, 31, 10, 41))

    def test_report_without_a_cache_is_an_error(self):
        code, out, err = self.main("insights", "--repo", "no/such", "--markdown")
        self.assertEqual((code, out), (1, ""))
        self.assertIn("gh-cache sync --repo no/such", err)

    def test_vacuum_shrinks_the_file_and_search_still_works(self):
        path = self.make("a/b", [cache.normalize_issue(node(n, "Importação", "palavra " * 5000)) for n in range(1, 20)])
        with contextlib.closing(cache.open_db(path)) as conn, conn:
            conn.execute("DELETE FROM items WHERE number > 1")
            conn.execute("DELETE FROM items_fts WHERE number > 1")
        code, out, _ = self.main("vacuum", "--repo", "a/b")
        res = json.loads(out)
        self.assertEqual(code, 0)
        self.assertLess(res["afterBytes"], res["beforeBytes"] / 2)
        self.assertEqual(path.stat().st_size, res["afterBytes"])
        self.assertIn("#1 ", self.main("search", "importacao", "--repo", "a/b")[1])

    def test_vacuum_leaves_a_file_being_filled_alone(self):
        path = self.make("a/b")
        with cache.file_lock(path.with_suffix(".backfill.lock")):
            self.assertEqual(json.loads(self.main("vacuum", "--repo", "a/b")[1]), {"repo": "a/b", "ok": True, "busy": True})

    def test_all_takes_synced_repositories_and_goes_on_after_a_failure(self):
        for slug in ("a/one", "a/two"):
            self.make(slug)
        self.make("a/only-opened", synced=False)
        (self.tmp / "broken.sqlite").write_text("not a database, but long enough to be looked at " * 30)
        asked = []

        def answer(_args, **_kw):
            asked.append(1)
            raise RuntimeError("gone")

        code, out, _ = self.main("sync", "--all", "--max-age", "600")
        self.assertEqual((code, [(r["repo"], r["skipped"]) for r in map(json.loads, out.splitlines())]), (0, [("a/one", True), ("a/two", True)]))
        with mock.patch.object(cache, "run_gh", answer):
            code, out, _ = self.main("sync", "--all")
            self.assertEqual((code, [r["error"] for r in map(json.loads, out.splitlines())]), (1, ["gone", "gone"]))
        self.assertTrue(asked)

    def test_a_sync_that_cannot_list_every_change_reads_the_history_again(self):
        at = lambda i: cache.datetime.fromtimestamp(1_760_000_000 - i * 60, cache.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        changed = {
            kind: [node(first + i, f"{kind} {i}", state="CLOSED", updatedAt=at(i)) for i in range(300)]
            for kind, first in (("pullRequests", 1), ("issues", 1001))
        }

        def graphql(query, variables, **_kw):
            start = int(variables.get("after") or 0)
            repo = {"openIssues": {"totalCount": 0}}
            for kind, size in (("pullRequests", "prFirst"), ("issues", "issFirst")):
                items = [] if "states:OPEN, first" in query else changed[kind]
                end = start + (variables.get(size) or variables["first"])
                repo[kind] = {"totalCount": 0, "pageInfo": {"hasNextPage": end < len(items), "endCursor": str(end)}, "nodes": items[start:end]}
            return {"data": {"repository": repo}}

        def synced(since):
            with contextlib.closing(cache.open_db(path)) as conn, conn:
                cache.set_meta(conn, "last_sync_at", since)
                for kind in ("prs", "issues", "comments"):
                    cache.set_meta(conn, f"backfill_{kind}_done", "1")
            res = json.loads(self.main("sync", "--repo", "a/b")[1])
            return res["totalIndexed"], res["backfillDone"]

        path = self.make("a/b")
        with (
            mock.patch.object(cache, "run_graphql", graphql),
            mock.patch.object(cache, "run_gh", return_value="[]"),
            mock.patch.object(cache, "sync_repo_meta"),
        ):
            self.assertEqual(synced(at(100)), (202, True))
            self.assertEqual(synced(at(1000)), (360, False))
            self.assertTrue(json.loads(self.main("sync", "--repo", "a/b", "--mode", "backfill")[1])["backfillDone"])
        self.assertEqual(json.loads(self.main("stats", "--repo", "a/b")[1])["counts"], {"issue:CLOSED": 300, "pr:CLOSED": 300})

    def test_open_pull_requests_are_read_from_both_ends_when_one_page_is_not_enough(self):
        prs = [node(i, f"pr {i}") for i in range(1, 101)]
        asked = []

        def graphql(_query, variables, **_kw):
            asked.append((variables["dir"], variables["after"]))
            start, items = int(variables["after"] or 0), prs if variables["dir"] == "ASC" else prs[::-1]
            end = start + variables["first"]
            page = {"totalCount": len(prs), "pageInfo": {"hasNextPage": end < len(prs), "endCursor": str(end)}, "nodes": items[start:end]}
            return {"data": {"repository": {"pullRequests": page}}}

        def read(count, expected):
            del prs[count:]
            asked.clear()
            total, found = cache._fetch_open_prs("a", "b", None, expected=expected)
            self.assertEqual((total, sorted(p["number"] for p in found)), (count, list(range(1, count + 1))))
            return sorted(asked, key=str)

        with mock.patch.object(cache, "run_graphql", graphql):
            self.assertEqual(read(100, 100), [("ASC", None), ("DESC", "30"), ("DESC", "60"), ("DESC", None)])
            self.assertEqual(read(53, 53), [("ASC", None), ("DESC", None)])
            self.assertEqual(read(40, 0), [("DESC", "30"), ("DESC", None)])
            self.assertEqual(read(9, 9), [("DESC", None)])

    def test_a_sync_minutes_after_the_last_asks_for_little(self):
        asked = []

        def graphql(_query, variables, **_kw):
            asked.append(variables)
            return {"data": {"repository": {}}}

        now = 1_760_000_000_000
        with mock.patch.object(cache, "run_graphql", graphql), mock.patch.object(cache, "now_ms", return_value=now):
            cache._fetch_delta_combined("a", "b", now - 180_000, None)
            cache._fetch_delta_combined("a", "b", now - 86_400_000, None)
        self.assertEqual([(v["prFirst"], v["since"]) for v in asked], [(8, "2025-10-09T08:50:20Z"), (30, "2025-10-08T08:53:20Z")])

    def test_an_older_answer_does_not_replace_a_newer_row(self):
        at = lambda title, day: cache.normalize_issue(node(1, title, updatedAt=f"2026-01-0{day}T00:00:00Z"))
        path = self.make("a/b", [at("edited", 5)])
        with contextlib.closing(cache.open_db(path)) as conn, conn:
            title = lambda: conn.execute("SELECT title FROM items").fetchone()[0]
            cache.upsert_items(conn, [at("before the edit", 4)])
            self.assertEqual(title(), "edited")
            cache.upsert_items(conn, [at("same moment", 5)])
            self.assertEqual(title(), "same moment")

    def test_upsert_reads_every_page_of_comments(self):
        page = lambda i, more: {"pageInfo": {"hasNextPage": more, "endCursor": f"c{i}"}, "nodes": [{"id": f"k{i}", "body": f"page{i}"}]}
        item = {"__typename": "Issue", **node(5, "Long"), "commentItems": page(1, True)}
        answers = [item, {"commentItems": page(2, True)}, {"commentItems": page(3, False)}]
        cursors = []

        def graphql(_query, variables, **_kw):
            cursors.append(variables.get("after"))
            return {"data": {"repository": {"issueOrPullRequest": answers.pop(0)}}}

        with mock.patch.object(cache, "run_graphql", graphql):
            self.assertEqual(self.main("upsert", "--repo", "a/b", "5")[0], 0)
        self.assertEqual(cursors, [None, "c1", "c2"])
        self.assertIn("#5 ", self.main("search", "page3", "--repo", "a/b")[1])


def ticket(number, title, state="started", **more):
    return {
        "id": f"id{number}", "identifier": f"COR-{number}", "title": title, "url": f"https://linear.app/x/issue/COR-{number}", "updatedAt": f"2026-01-{number:02}T00:00:00Z",
        "team": {"name": "Core", "key": "COR"}, "state": {"name": state.title(), "type": state}, "assignee": {"name": "Ana"}, **more,
    }


def attached(*urls):
    return {"nodes": [{"id": u, "title": u, "url": u} for u in urls]}


class LinearCache(CacheFiles):
    def setUp(self):
        super().setUp()
        self.path = self.tmp / "linear" / "linear.sqlite"
        self.open, self.changed, self.comments, self.workspace, self.asked = [], [], [], "acme", []
        patch = mock.patch.object(linear, "run_linear", self.answer)
        patch.start()
        self.addCleanup(patch.stop)

    def answer(self, query, variables, **_kw):
        self.asked.append(variables)
        if query == linear.OPEN_QUERY:
            # Two pages, to follow the cursor.
            first, rest = self.open[:1], self.open[1:]
            nodes = rest if variables.get("after") else first
            more = bool(rest) and not variables.get("after")
            return {"organization": {"urlKey": self.workspace}, "teams": {"nodes": [{"name": "Core", "key": "COR"}]}, "issues": {"nodes": nodes, "pageInfo": {"hasNextPage": more, "endCursor": "c"}}}
        if query == linear.CHANGED_QUERY:
            return {"issues": {"nodes": self.changed}}
        if query == linear.COMMENTS_QUERY:
            return {"comments": {"nodes": self.comments}}
        return {"issue": next((i for i in self.open if i["identifier"] == variables["id"]), None)}

    def linear(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = linear.main(["--db", str(self.path), *argv])
        text = out.getvalue()
        return code, json.loads(text) if text.startswith("{") else text or err.getvalue()

    def sync(self, open_=(), changed=(), comments=()):
        self.open, self.changed, self.comments, self.asked = list(open_), list(changed), list(comments), []
        code, res = self.linear("sync")
        self.assertEqual((code, res["ok"]), (0, True), res)
        return [i["identifier"] for i in res["issues"]]

    def found(self, query):
        return [i["identifier"] for i in self.linear("search", "--json", "--", query)[1]["items"]]

    def test_before_the_first_sync(self):
        for argv, extra in ((["snapshot"], {}), (["get", "COR-1"], {"found": False}), (["search", "--json", "x"], {"items": []}), (["links", "--repo", "a/b", "1"], {"issues": []})):
            with self.subTest(argv=argv):
                self.assertEqual(self.linear(*argv), (0, {"ok": True, "notInitialized": True, **extra}))
        self.assertFalse(self.path.exists())
        self.assertIn("linear-cache sync", self.linear("show", "COR-1")[1])

    def test_sync_keeps_history_and_then_asks_for_changes_only(self):
        done = ticket(1, "Importação de planilhas", "completed")
        self.assertEqual(self.sync([ticket(2, "Two"), ticket(3, "Three")], [done], [{"id": "k", "body": "veja a tabela", "issue": {"id": "id1"}}]), ["COR-3", "COR-2"])
        self.assertEqual(self.asked[2]["since"], linear.EPOCH)
        self.assertEqual((self.found("importacao"), self.found("tabela"), self.found("is:open"), self.found("is:closed")), (["COR-1"], ["COR-1"], ["COR-3", "COR-2"], ["COR-1"]))
        # COR-2 was finished, and COR-3 is gone from Linear altogether.
        self.assertEqual(self.sync([ticket(4, "Four")], [ticket(2, "Two", "completed")]), ["COR-4"])
        self.assertNotEqual(self.asked[1]["since"], linear.EPOCH)
        self.assertEqual(self.found(""), ["COR-4", "COR-2", "COR-1"])

    def test_a_failed_sync_deletes_nothing_and_starts_over(self):
        self.sync([ticket(2, "Two")])
        before = self.linear("snapshot")[1]["syncedAt"]
        with mock.patch.object(linear, "run_linear", side_effect=linear.NotConnected("log in")):
            self.assertEqual(self.linear("sync"), (1, {"ok": False, "error": "log in", "notConnected": True}))
        snap = self.linear("snapshot")[1]
        self.assertEqual((len(snap["issues"]), snap["syncedAt"]), (1, before))

    def test_another_workspace_starts_an_empty_cache(self):
        self.sync([ticket(2, "Two")])
        self.workspace = "other"
        self.assertEqual(self.sync([ticket(5, "Five")]), ["COR-5"])
        self.assertEqual(self.asked[1]["since"], linear.EPOCH)
        self.assertEqual(self.found(""), ["COR-5"])

    def test_search(self):
        self.sync([ticket(1, "Sheet import", labels={"nodes": [{"name": "Bug"}]}), ticket(12, "Sheet export", "backlog", assignee={"name": "Bo"})])
        for query, want in [
            ("sheet", ["COR-12", "COR-1"]), ("sheet import", ["COR-1"]), ("sheet -import", ["COR-12"]), ("label:bug", ["COR-1"]), ("-label:bug", ["COR-12"]),
            ("assignee:bo", ["COR-12"]), ("cor-1", ["COR-1", "COR-12"]), ("team:100%", []), ("nothing", []),
        ]:
            with self.subTest(query=query):
                self.assertEqual(self.found(query), want)
        for query in ['"', "a:b:c", "'; DROP TABLE issues; --", "()*", "-"]:
            with self.subTest(query=query):
                self.assertEqual(self.linear("search", "--json", "--", query)[0], 0)

    def test_links_with_github_both_ways(self):
        self.make("a/b", [
            cache.normalize_issue(node(3, "Attached")),
            cache.normalize_pr(node(4, "Closes the attached one", "Closes #3")),
            cache.normalize_pr(node(5, "By branch", state="MERGED", headRefName="ana/cor-2-sheets")),
            cache.normalize_pr(node(6, "Speaks of COR-22, XCOR-2 and UTF-8")),
        ])
        self.sync([ticket(1, "One", attachments=attached("https://github.com/a/b/issues/3", "https://github.com/a/away/pull/9", "https://example.com")), ticket(2, "Two")])
        by_id = {i["identifier"]: [(g["repoName"], g["number"], g["state"]) for g in i["github"]] for i in self.linear("snapshot")[1]["issues"]}
        self.assertEqual(by_id, {"COR-1": [("a/b", 4, "OPEN"), ("a/away", 9, ""), ("a/b", 3, "OPEN")], "COR-2": [("a/b", 5, "MERGED")]})
        self.assertEqual([g["number"] for g in self.linear("get", "cor-1")[1]["github"]], [4, 9, 3])
        links = lambda *argv: [i["identifier"] for i in self.linear("links", "--repo", *argv)[1]["issues"]]
        self.assertEqual([links("A/B", str(n)) for n in (3, 4, 5, 6)], [["COR-1"], ["COR-1"], ["COR-2"], []])
        self.assertEqual(links("a/b", "77", "--text", "fix/cor-2", "--closes", "3"), ["COR-1", "COR-2"], "one gh-cache doesn't have yet")

    def test_get_and_upsert(self):
        self.sync([ticket(1, "Parent"), ticket(2, "Child", parent={"identifier": "COR-1", "title": "Parent"})], comments=[{"id": "old", "body": "deleted since", "issue": {"id": "id1"}}])
        self.open[0] = ticket(1, "Renamed", comments={"nodes": [{"id": "new", "body": "still here", "issue": {"id": "id1"}}]})
        self.assertEqual(self.linear("upsert", "cor-1", "COR-99")[1], {"ok": True, "updated": ["COR-1"]})
        issue = self.linear("get", "COR-1")[1]["issue"]
        self.assertEqual((issue["title"], [c["id"] for c in issue["comments"]["nodes"]], [c["identifier"] for c in issue["children"]["nodes"]]), ("Renamed", ["new"], ["COR-2"]))
        self.assertEqual((self.found("deleted"), self.found("still")), ([], ["COR-1"]))
        self.assertIn("Sub-issue: COR-2 [Started] Child", self.linear("show", "COR-1")[1])
        self.assertTrue(self.linear("vacuum")[1]["ok"])
        self.assertEqual(self.found("still"), ["COR-1"])


class Hook(Temporary):
    def setUp(self):
        super().setUp()
        self.image = self.tmp / "shot.png"
        self.image.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\0" * 8 + struct.pack(">II", 640, 480))
        env = mock.patch.dict(os.environ, {"HERDR_APP_HOME": str(self.tmp / "app"), "HC_TERMINAL_ID": "t1"})
        env.start()
        self.addCleanup(env.stop)

    def read(self, path, turn="hi"):
        hook.handle_payload({"toolCall": {"args": {"Path": str(path)}}, "conversationId": "c", "lastUserInput": turn})
        events = self.tmp / "app/data/image-strip/events.json"
        return json.loads(events.read_text())["terminals"]["t1"]["items"] if events.exists() else []

    def test_records_an_image_and_keeps_a_copy(self):
        (item,) = self.read(self.image)
        self.assertEqual((item["name"], item["width"], item["height"]), ("shot.png", 640, 480))
        self.assertEqual((self.tmp / "app" / item["relPath"]).read_bytes(), self.image.read_bytes())

    def test_the_same_image_is_listed_once_and_a_new_turn_starts_over(self):
        self.read(self.image)
        self.assertEqual(len(self.read(self.image)), 1)
        other = self.tmp / "other.png"
        other.write_bytes(self.image.read_bytes())
        self.assertEqual(len(self.read(other)), 2)
        self.assertEqual([i["name"] for i in self.read(self.image, turn="next")], ["shot.png"])

    def test_ignores_other_files(self):
        text = self.tmp / "notes.txt"
        text.write_text("x")
        self.assertEqual(self.read(text), [])
        self.assertEqual(self.read(self.tmp / "missing.png"), [])

    def test_never_fails_the_tool_call(self):
        out = io.StringIO()
        with mock.patch("sys.stdin", io.StringIO("not json")), contextlib.redirect_stdout(out):
            hook.main()
        self.assertEqual(out.getvalue(), "{}\n")


class MediaCompact(Temporary):
    def add(self, key, kind="image", ext="png", size=100):
        (self.tmp / f"{key}.{ext}").write_bytes(b"x" * size)
        note = {"kind": kind, "url": f"https://x/{key}", "absPath": str(self.tmp / f"{key}.{ext}")}
        if kind == "image":
            note.update(relPath=f"cache/rich-media/{key}.{ext}", ext=ext)
        (self.tmp / f"{key}.json").write_text(json.dumps(note))

    def note(self, key):
        return json.loads((self.tmp / f"{key}.json").read_text())

    def main(self, *argv, works=True):
        def shrink(source, target):
            self.shrunk.append(source.name)
            target.write_bytes(b"y" * 40)
            return works
        self.shrunk = []
        out = io.StringIO()
        with mock.patch.object(sys, "argv", ["media-compact", "--dir", str(self.tmp), *argv]), contextlib.redirect_stdout(out), \
                mock.patch.multiple(media, shrink_image=shrink, shrink_video=shrink), mock.patch.object(media.os, "nice"):
            media.main()
        return json.loads(out.getvalue())

    def files(self):
        return sorted(p.name for p in self.tmp.iterdir() if p.suffix not in (".json", ".lock"))

    def test_replaces_a_file_and_deletes_the_original_later(self):
        self.add("a")
        self.add("v", "video", "mov")
        self.add("j", ext="jpg")
        self.assertEqual(self.main(), {"compacted": 2, "kept": 0, "saved": 120, "freed": 0, "left": 0})
        self.assertEqual(self.shrunk, ["a.png", "v.mov"])
        self.assertEqual((self.note("a")["absPath"], self.note("a")["relPath"]), (str(self.tmp / "a.min.webp"), "cache/rich-media/a.min.webp"))
        self.assertEqual(self.note("v")["absPath"], str(self.tmp / "v.min.mp4"))
        self.assertEqual(self.files(), ["a.min.webp", "a.png", "j.jpg", "v.min.mp4", "v.mov"])
        self.assertEqual((self.main()["freed"], self.shrunk), (0, []))
        self.assertEqual(self.main("--grace", "0")["freed"], 200)
        self.assertEqual(self.files(), ["a.min.webp", "j.jpg", "v.min.mp4"])
        self.assertEqual((self.main("--grace", "0")["compacted"], self.shrunk), (0, []))

    def test_keeps_what_does_not_shrink_and_does_not_try_again(self):
        self.add("a")
        self.assertEqual(self.main(works=False)["kept"], 1)
        self.assertEqual((self.files(), self.note("a")["absPath"]), (["a.png"], str(self.tmp / "a.png")))
        self.main()
        self.assertEqual(self.shrunk, [])

    def test_a_note_a_viewer_wrote_back_is_pointed_at_the_smaller_file_again(self):
        self.add("a")
        before = self.note("a")
        self.main()
        (self.tmp / "a.json").write_text(json.dumps(before))
        self.assertEqual((self.main()["compacted"], self.shrunk), (1, []))
        self.assertEqual(self.note("a")["absPath"], str(self.tmp / "a.min.webp"))

    def test_never_touches_files_of_another_folder(self):
        self.add("a")
        elsewhere = Path(tempfile.mkdtemp(dir=self.tmp)) / "a.png"
        elsewhere.write_bytes(b"x" * 100)
        (self.tmp / "a.json").write_text(json.dumps({**self.note("a"), "absPath": str(elsewhere)}))
        self.main("--grace", "0")
        self.assertEqual((self.shrunk, elsewhere.exists()), ([], True))


if __name__ == "__main__":
    unittest.main()
