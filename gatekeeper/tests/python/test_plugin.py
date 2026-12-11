"""Unit tests for the plugin's Python surface (CLI shim).

Run: python3 -m unittest discover -s gatekeeper/tests/python -v
"""

from __future__ import annotations

import base64
import importlib.util
import json
import logging
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

PLUGIN_DIR = Path(__file__).resolve().parents[2]


def _load_plugin():
    spec = importlib.util.spec_from_file_location(
        "hermes_mobile_plugin", PLUGIN_DIR / "__init__.py"
    )
    module = importlib.util.module_from_spec(spec)
    sys.modules["hermes_mobile_plugin"] = module
    spec.loader.exec_module(module)
    return module


class PushTokenNormalizationTests(unittest.TestCase):
    def setUp(self):
        self.plugin = _load_plugin()

    def test_object_schema_with_locale_and_push_key(self):
        valid_key = base64.urlsafe_b64encode(bytes(range(32))).rstrip(b"=").decode("ascii")
        entries = [
            {"token": "ExpoPushToken[abc]", "profile": "default", "deviceId": "d1", "locale": "en", "pushKey": valid_key},
            {"token": "ExpoPushToken[def]", "profile": "work", "deviceId": "d2", "pushKey": "bad"},
            {"token": "ExpoPushToken[ghi]", "profile": "work", "deviceId": "d3"},
        ]
        trusted = [
            {"deviceId": "d1", "profile": "default"},
            {"deviceId": "d2", "profile": "work"},
            {"deviceId": "d3", "profile": "work"},
        ]
        self.assertEqual(
            self.plugin._normalize_push_tokens(entries, trusted_devices=trusted),
            [("ExpoPushToken[abc]", "en", valid_key)],
        )
        self.assertEqual(
            self.plugin._normalize_push_tokens(entries, profile="work", trusted_devices=trusted),
            [
                ("ExpoPushToken[def]", None, None),
                ("ExpoPushToken[ghi]", None, None),
            ],
        )

    def test_drops_non_object_and_malformed_entries(self):
        entries = ["ExponentPushToken[old]", {"token": 42}, None, "not-a-token"]
        self.assertEqual(self.plugin._normalize_push_tokens(entries, trusted_devices=[]), [])


class RevokeTests(unittest.TestCase):
    def setUp(self):
        self.plugin = _load_plugin()
        self.tmp = tempfile.TemporaryDirectory()
        self.state = Path(self.tmp.name) / "mobile-pair.json"
        self.plugin.PAIR_STATE_PATH = self.state
        self.state.write_text(
            json.dumps(
                {
                    "deviceId": "hdev_x",
                    "pairToken": "hm_secret",
                    "trustedDevices": [
                        {"deviceId": "dev_a", "devicePublicKey": "k1"},
                        {"deviceId": "dev_b", "devicePublicKey": "k2"},
                    ],
                    "pushTokens": [
                        {"token": "ExpoPushToken[a]", "deviceId": "dev_a", "locale": "en"},
                        {"token": "ExpoPushToken[b]", "deviceId": "dev_b"},
                        "ExponentPushToken[legacy]",
                    ],
                }
            ),
            encoding="utf-8",
        )

    def tearDown(self):
        self.tmp.cleanup()

    def test_revoke_removes_only_that_devices_tokens(self):
        rc = self.plugin._cmd_revoke("dev_a")
        self.assertEqual(rc, 0)
        data = json.loads(self.state.read_text(encoding="utf-8"))
        self.assertEqual([d["deviceId"] for d in data["trustedDevices"]], ["dev_b"])
        # dev_b's registration and the unowned string entry survive.
        self.assertEqual(len(data["pushTokens"]), 2)

    def test_revoke_unknown_device_fails_without_touching_state(self):
        before = self.state.read_text(encoding="utf-8")
        rc = self.plugin._cmd_revoke("dev_nope")
        self.assertEqual(rc, 1)
        self.assertEqual(self.state.read_text(encoding="utf-8"), before)

    def test_atomic_write_leaves_valid_json(self):
        self.plugin._write_state_atomic({"ok": True, "devices": [1, 2, 3]})
        self.assertEqual(
            json.loads(self.state.read_text(encoding="utf-8")),
            {"ok": True, "devices": [1, 2, 3]},
        )
        leftovers = [p.name for p in self.state.parent.iterdir() if ".tmp" in p.name]
        self.assertEqual(leftovers, [])


class PidfileTests(unittest.TestCase):
    def setUp(self):
        self.plugin = _load_plugin()
        self.tmp = tempfile.TemporaryDirectory()
        # Pidfile derives from the pairing state directory; point state into the temp dir.
        self.plugin.PAIR_STATE_PATH = Path(self.tmp.name) / "mobile-pair.json"

    def tearDown(self):
        self.tmp.cleanup()

    def test_pidfile_with_foreign_process_is_rejected(self):
        self.plugin._daemon_pidfile().write_text("4321\n", encoding="utf-8")

        def record(command, **kwargs):
            output = "S /usr/bin/python unrelated.py" if command[0] == "ps" else ""
            return subprocess.CompletedProcess(command, 0, output, "")

        with patch.object(self.plugin, "_pid_alive", return_value=True):
            with patch.object(self.plugin.subprocess, "run", side_effect=record):
                self.assertFalse(self.plugin._daemon_pid_is_ours(4321))
                self.assertNotIn(4321, self.plugin._find_daemon_pids())

    def test_derived_pidfile_is_the_one_discovery_reads(self):
        self.plugin._daemon_pidfile().write_text("4321\n", encoding="utf-8")
        with patch.object(self.plugin, "_pid_alive", return_value=True), \
             patch.object(self.plugin, "_daemon_pid_is_ours", return_value=True) as ours:
            self.assertEqual(self.plugin._find_daemon_pids(), [4321])
        ours.assert_called_once_with(4321)

    def test_dead_pid_is_not_alive(self):
        self.assertFalse(self.plugin._pid_alive(-1))


class PushLogBridgeIdempotenceTests(unittest.TestCase):
    """Re-executing the plugin must not stack FileHandlers on the global logger."""

    def _bridges(self):
        return [
            h
            for h in logging.getLogger("hermes_mobile.push").handlers
            if getattr(h, "_hm_bridge", False)
        ]

    def test_three_loads_leave_exactly_one_bridge_handler(self):
        with tempfile.TemporaryDirectory() as home:
            with patch.object(Path, "home", return_value=Path(home)):
                for _ in range(3):
                    _load_plugin()
            self.assertEqual(len(self._bridges()), 1)
            handler = self._bridges()[0]
            # delay=True keeps the file descriptor closed until a log record is emitted.
            self.assertIsNone(handler.stream)

    def test_hook_handler_caches_module_until_plugin_mtime_changes(self):
        hook_path = PLUGIN_DIR / "hooks" / "mobile-notify" / "handler.py"
        spec = importlib.util.spec_from_file_location("hm_hook_under_test", hook_path)
        hook = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(hook)
        with tempfile.TemporaryDirectory() as tmp:
            plugin_file = Path(tmp) / "__init__.py"
            counter = Path(tmp) / "execs"
            plugin_file.write_text(
                f"from pathlib import Path\n_p = Path({str(counter)!r})\n"
                "_p.write_text(str(int(_p.read_text() or 0) + 1) if _p.exists() else '1')\n",
                encoding="utf-8",
            )
            hook._PLUGIN_FILE = plugin_file
            sys.modules.pop(hook._MODULE_NAME, None)
            try:
                first = hook._load_push_module()
                second = hook._load_push_module()
                third = hook._load_push_module()
                self.assertIs(first, second)
                self.assertIs(second, third)
                self.assertEqual(counter.read_text(), "1")
                st = plugin_file.stat()
                os.utime(plugin_file, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000_000))
                reloaded = hook._load_push_module()
                self.assertIsNot(reloaded, first)
                self.assertEqual(counter.read_text(), "2")
            finally:
                sys.modules.pop(hook._MODULE_NAME, None)


class PurgePushTokensModeTests(unittest.TestCase):
    """Purging dead push tokens must keep the state file owner-only (0600)."""

    def test_purge_writes_state_0600(self):
        plugin = _load_plugin()
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "mobile-pair.json"
            state.write_text(
                json.dumps(
                    {
                        "pairToken": "hm_fixture",
                        "pushTokens": [
                            {"token": "ExpoPushToken[dead]", "profile": "default"},
                            {"token": "ExpoPushToken[live]", "profile": "default"},
                        ],
                    }
                ),
                encoding="utf-8",
            )
            os.chmod(state, 0o644)
            old_umask = os.umask(0o022)
            try:
                plugin._purge_push_tokens(state, ["ExpoPushToken[dead]"])
            finally:
                os.umask(old_umask)
            data = json.loads(state.read_text(encoding="utf-8"))
            self.assertEqual([t["token"] for t in data["pushTokens"]], ["ExpoPushToken[live]"])
            self.assertEqual(data["pairToken"], "hm_fixture")
            self.assertEqual(stat.S_IMODE(state.stat().st_mode), 0o600)
            self.assertEqual([p.name for p in Path(tmp).iterdir() if ".tmp" in p.name], [])


if __name__ == "__main__":
    unittest.main()
