"""Deploy manifest (file to sha256) and restart-set diff tests.

Run:  python3 -m unittest discover -s gatekeeper/tests/python   (repo root)

Stdlib-only; exercises build/save/load/diff/restart_plan as pure functions
over temp trees without invoking deploy.main().
"""

from __future__ import annotations

import importlib.util
import io
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

_DEPLOY = Path(__file__).resolve().parent.parent.parent / "deploy.py"
_spec = importlib.util.spec_from_file_location("hm_deploy", _DEPLOY)
assert _spec is not None and _spec.loader is not None
deploy = importlib.util.module_from_spec(_spec)
sys.modules.setdefault("hm_deploy", deploy)
_spec.loader.exec_module(deploy)


def _make_src(tmp: Path) -> Path:
    src = tmp / "src"
    (src / "lib").mkdir(parents=True)
    (src / "hooks" / "mobile-notify").mkdir(parents=True)
    for name in deploy.FILES:
        (src / name).write_text(f"content of {name}\n", encoding="utf-8")
    (src / "lib" / "server.mjs").write_text("server v1\n", encoding="utf-8")
    (src / "lib" / "tokens.mjs").write_text("tokens v1\n", encoding="utf-8")
    for hook_file in deploy.HOOK_FILES:
        (src / "hooks" / "mobile-notify" / hook_file).write_text(
            f"{hook_file} v1\n", encoding="utf-8"
        )
    return src


class ManifestRoundTrip(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.src = _make_src(self.tmp)
        self.dst = self.tmp / "dst"
        self.dst.mkdir()

    def test_manifest_covers_every_deployed_file_and_round_trips(self):
        manifest = deploy.build_manifest(self.src)
        self.assertEqual(
            sorted(manifest),
            [
                "__init__.py",
                "hooks/mobile-notify/HOOK.yaml",
                "hooks/mobile-notify/handler.py",
                "lib/server.mjs",
                "lib/tokens.mjs",
                "pair.mjs",
                "plugin.yaml",
                "push_crypto.py",
            ],
        )
        deploy.save_manifest(self.dst, manifest)
        self.assertEqual(deploy.load_manifest(self.dst), manifest)

    def test_missing_manifest_dir_or_bad_json_loads_as_none(self):
        self.assertIsNone(deploy.load_manifest(self.dst))
        (self.dst / deploy.MANIFEST_NAME).write_text("not json", encoding="utf-8")
        self.assertIsNone(deploy.load_manifest(self.dst))
        (self.dst / deploy.MANIFEST_NAME).write_text("[1, 2]", encoding="utf-8")
        self.assertIsNone(deploy.load_manifest(self.dst))

    def test_hash_tracks_content_not_mtime(self):
        first = deploy.build_manifest(self.src)
        # Rewriting identical content updates mtime/inode without changing the manifest.
        server = self.src / "lib" / "server.mjs"
        server.write_text(server.read_text(encoding="utf-8"), encoding="utf-8")
        self.assertEqual(deploy.build_manifest(self.src), first)
        # Changing server.mjs moves only its entry.
        server.write_text("server v2\n", encoding="utf-8")
        second = deploy.build_manifest(self.src)
        self.assertEqual(
            deploy.diff_manifests(first, second),
            {"changed": ["lib/server.mjs"], "added": [], "removed": []},
        )


class RestartSetDiff(unittest.TestCase):
    def test_diff_classifies_changed_added_removed(self):
        old = {"a": "1", "b": "2", "gone": "3"}
        new = {"a": "1", "b": "X", "fresh": "4"}
        self.assertEqual(
            deploy.diff_manifests(old, new),
            {"changed": ["b"], "added": ["fresh"], "removed": ["gone"]},
        )
        self.assertEqual(
            deploy.diff_manifests(None, {"pair.mjs": "x"}),
            {"changed": [], "added": ["pair.mjs"], "removed": []},
        )

    def test_identical_manifests_need_no_restart(self):
        same = {"pair.mjs": "x", "lib/a.mjs": "y", "__init__.py": "z"}
        diff = deploy.diff_manifests(same, dict(same))
        commands = deploy.restart_plan(diff)
        self.assertEqual(diff, {"changed": [], "added": [], "removed": []})
        self.assertEqual(commands, [])

    def test_daemon_files_map_to_hermes_mobile_restart(self):
        for diff in (
            {"changed": ["lib/server.mjs"], "added": [], "removed": []},
            {"changed": [], "added": ["pair.mjs"], "removed": []},
            {"changed": [], "added": [], "removed": ["lib/gone.mjs"]},
        ):
            with self.subTest(diff=diff):
                self.assertEqual(deploy.restart_plan(diff), ["hermes mobile restart"])

    def test_gateway_files_map_to_hermes_gateway_restart_only(self):
        diff = {
            "changed": ["__init__.py", "hooks/mobile-notify/handler.py"],
            "added": [],
            "removed": [],
        }
        self.assertEqual(deploy.restart_plan(diff), ["hermes gateway restart"])

    def test_first_deploy_reports_both_restart_commands(self):
        with tempfile.TemporaryDirectory() as name:
            diff = deploy.diff_manifests(None, deploy.build_manifest(_make_src(Path(name))))
        self.assertEqual(
            deploy.restart_plan(diff),
            ["hermes mobile restart", "hermes gateway restart"],
        )

    def test_prune_removes_stale_mjs_and_json_files(self):
        with tempfile.TemporaryDirectory() as name:
            tmp = Path(name)
            src = _make_src(tmp)
            (src / "lib" / "push-copy.json").write_text("{}\n", encoding="utf-8")
            dst = tmp / "dst"
            (dst / "lib").mkdir(parents=True)
            (dst / "lib" / "server.mjs").write_text("ok\n", encoding="utf-8")
            (dst / "lib" / "push-copy.json").write_text("{}\n", encoding="utf-8")
            (dst / "lib" / "stale.mjs").write_text("old\n", encoding="utf-8")
            (dst / "lib" / "stale.json").write_text("old\n", encoding="utf-8")

            removed = deploy._prune_stale_lib_files(src, dst)
            self.assertEqual(removed, ["lib/stale.mjs", "lib/stale.json"])
            self.assertFalse((dst / "lib" / "stale.mjs").exists())
            self.assertFalse((dst / "lib" / "stale.json").exists())
            self.assertTrue((dst / "lib" / "push-copy.json").exists())

    def test_ownership_guard_rejects_foreign_plugin_dir(self):
        with tempfile.TemporaryDirectory() as name:
            tmp = Path(name)
            foreign = tmp / "hermes-mobile"
            foreign.mkdir()
            (foreign / "plugin.yaml").write_text("name: other-plugin\n", encoding="utf-8")
            (foreign / "custom.py").write_text("x = 1\n", encoding="utf-8")
            self.assertFalse(deploy._is_owned_plugin_dir(foreign))

            owned = tmp / "owned-mobile"
            owned.mkdir()
            deploy.save_manifest(owned, {"pair.mjs": "abc"})
            self.assertTrue(deploy._is_owned_plugin_dir(owned))

    def test_deploy_reports_gateway_restart_for_new_profile_hook_and_skips_symlinks(self):
        with tempfile.TemporaryDirectory() as name:
            tmp = Path(name)
            src = _make_src(tmp)
            for py_rel in ("__init__.py", "push_crypto.py", "hooks/mobile-notify/handler.py"):
                (src / py_rel).write_text("VALUE = 1\n", encoding="utf-8")
            (src / "hooks" / "mobile-notify" / "HOOK.yaml").write_text("name: hermes-mobile\n", encoding="utf-8")
            home = tmp / "hermes-home"
            dst = home / "plugins" / "hermes-mobile"
            hooks_dst = home / "hooks" / "mobile-notify"
            (home / "profiles" / "work").mkdir(parents=True)
            outside = tmp / "outside"
            outside.mkdir()
            (home / "profiles" / "link").symlink_to(outside)

            with mock.patch.object(deploy, "SRC", src), \
                 mock.patch.object(deploy, "HERMES_HOME", home), \
                 mock.patch.object(deploy, "DST", dst), \
                 mock.patch.object(deploy, "HOOKS_DST", hooks_dst), \
                 mock.patch.object(deploy, "_verify_js_syntax", return_value=0):
                # First deploy installs default + work profile hooks.
                buf1 = io.StringIO()
                with mock.patch("sys.stdout", buf1):
                    self.assertEqual(deploy.main([]), 0)
                self.assertTrue((home / "profiles" / "work" / "hooks" / "mobile-notify" / "handler.py").is_file())
                self.assertFalse((outside / "hooks").exists())

                # Creating a new profile later must NOT report "up to date"; it installs the hook and requests gateway restart.
                (home / "profiles" / "ops").mkdir(parents=True)
                buf2 = io.StringIO()
                with mock.patch("sys.stdout", buf2):
                    self.assertEqual(deploy.main([]), 0)
                self.assertTrue((home / "profiles" / "ops" / "hooks" / "mobile-notify" / "handler.py").is_file())
                self.assertNotIn("up to date", buf2.getvalue())
                self.assertIn("hermes gateway restart", buf2.getvalue())


if __name__ == "__main__":
    unittest.main()
