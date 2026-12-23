"""The Python tools: herdr-sync, gh-cache and image-strip's hook."""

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
hook = load(HERE / "config/mods/image-strip/hook.py")
pulse_cli = load(HERE / "config/tools/herdr-pulse.py")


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



class HerdrPulse(Temporary):
    def setUp(self):
        super().setUp()
        self.store_file = self.tmp / "coordinator-updates.json"

    def run_cli(self, *args, env=None):
        out = io.StringIO()
        err = io.StringIO()
        patch = mock.patch.dict(os.environ, env or {}, clear=False)
        with patch, contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            rc = pulse_cli.main(["--file", str(self.store_file), *args])
        return rc, out.getvalue(), err.getvalue()

    def test_post_list_ack_and_clear_lifecycle(self):
        rc, out, _ = self.run_cli(
            "post",
            "--domain", "sepro · epico 3D",
            "--status", "shipping",
            "--progress", "3/5",
            "--delegates", "2",
            "--summary", "P&ID parser merged; 2 delegates finishing 3D viewer",
            "--next", "Waiting on PR #2266 CI",
            "--json",
            env={"HC_TERMINAL_ID": "term-coord-1"},
        )
        self.assertEqual(rc, 0)
        entry = json.loads(out)
        self.assertEqual(entry["id"], "term-coord-1")
        self.assertEqual(entry["terminal"], "term-coord-1")
        self.assertEqual(entry["status"], "shipping")
        self.assertEqual(entry["progress"], {"done": 3, "total": 5, "pct": 60})
        self.assertEqual(entry["delegates"], 2)
        self.assertFalse(entry["notify"])

        # Asking a question without explicit --status defaults to blocked + notify=True.
        rc, out, _ = self.run_cli(
            "post",
            "--id", "game-coord",
            "--domain", "my-game",
            "--summary", "Need call on export format",
            "--ask", "Default to GLTF or USDZ?",
            "--option", "GLTF (Recommended)",
            "--option", "USDZ",
            "--json",
        )
        self.assertEqual(rc, 0)
        asked = json.loads(out)
        self.assertEqual(asked["status"], "blocked")
        self.assertTrue(asked["notify"])
        self.assertEqual(asked["ask"], "Default to GLTF or USDZ?")
        self.assertEqual(asked["options"], ["GLTF (Recommended)", "USDZ"])

        rc, out, _ = self.run_cli("list", "--json")
        self.assertEqual(rc, 0)
        listed = json.loads(out)
        self.assertEqual(len(listed["coordinators"]), 2)
        self.assertEqual(len(listed["feed"]), 2)

        rc, out, _ = self.run_cli("ack", "term-coord-1", "--json")
        self.assertEqual(rc, 0)
        self.assertEqual(json.loads(out)["acked"], 1)
        saved = json.loads(self.store_file.read_text())
        self.assertGreater(saved["coordinators"]["term-coord-1"]["ackedAt"], 0)
        self.assertEqual(saved["coordinators"]["game-coord"]["ackedAt"], 0)

        rc, out, _ = self.run_cli("ack", "--all", "--json")
        self.assertEqual(rc, 0)
        self.assertEqual(json.loads(out)["acked"], 2)

        rc, out, _ = self.run_cli("clear", "term-coord-1", "--json")
        self.assertEqual(rc, 0)
        self.assertEqual(json.loads(out)["removed"], 1)
        saved = json.loads(self.store_file.read_text())
        self.assertNotIn("term-coord-1", saved["coordinators"])
        self.assertIn("game-coord", saved["coordinators"])

        rc, out, _ = self.run_cli("clear", "--all", "--feed", "--json")
        self.assertEqual(rc, 0)
        saved = json.loads(self.store_file.read_text())
        self.assertEqual(saved["coordinators"], {})
        self.assertEqual(saved["feed"], [])

    def test_invalid_progress_returns_exit_code_2(self):
        rc, _, err = self.run_cli("post", "--domain", "x", "--summary", "hi", "--progress", "three-of-five")
        self.assertEqual(rc, 2)
        self.assertIn("invalid --progress", err)


if __name__ == "__main__":
    unittest.main()
