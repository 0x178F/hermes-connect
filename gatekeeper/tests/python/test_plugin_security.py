"""Security tests exercising CLI and hook boundaries with stubbed OS and HTTP calls."""
from __future__ import annotations

import base64
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from test_plugin import _load_plugin


class DaemonIdentityTests(unittest.TestCase):
    def setUp(self):
        self.plugin = _load_plugin()
        self.tmp = tempfile.TemporaryDirectory(prefix="python-daemon-")
        self.addCleanup(self.tmp.cleanup)
        self.plugin.PAIR_STATE_PATH = Path(self.tmp.name) / "mobile-pair.json"
        self.plugin.PAIR_STATE_PATH.write_text("{}", encoding="utf-8")
        # Derive pidfile and stop marker from PAIR_STATE_PATH rather than patching constants.
        self.pidfile = self.plugin._daemon_pidfile()
        self.stop_marker = self.pidfile.with_suffix(".stopped")
        self.assertEqual(self.pidfile, Path(self.tmp.name) / "mobile-gatekeeper.pid")
        self.pidfile.write_text("4321\n", encoding="utf-8")
        self.kill = Mock(side_effect=AssertionError("No real process signals allowed"))
        self.addCleanup(patch.stopall)
        patch.object(
            self.plugin,
            "os",
            SimpleNamespace(**{**vars(os), "name": "nt", "kill": self.kill}),
        ).start()
        patch.object(self.plugin, "_pid_alive", return_value=True).start()
        patch.object(self.plugin.time, "sleep").start()
        patch.object(
            self.plugin,
            "_find_js_runner",
            return_value=r"C:\Program Files\nodejs\node.exe",
        ).start()
        self.script = Path(self.tmp.name) / "pair.mjs"
        patch.object(self.plugin, "_find_pair_script", return_value=self.script).start()
        self.commands = []

    def record_process(self, identity):
        def run(command, **kwargs):
            self.commands.append((command, kwargs))
            return subprocess.CompletedProcess(command, 0, json.dumps(identity), "")

        return patch.object(self.plugin.subprocess, "run", side_effect=run)

    def test_windows_foreign_live_pidfile_is_never_taskkilled(self):
        with self.record_process({
            "ProcessId": 4321,
            "ExecutablePath": r"C:\Windows\notepad.exe",
            "CommandLine": "notepad.exe",
        }):
            self.assertEqual(self.plugin._cmd_stop(), 0)
        self.assertTrue(self.stop_marker.exists())
        self.assertFalse(any(command[0] == "taskkill" for command, _ in self.commands))
        self.kill.assert_not_called()

    def test_windows_exact_daemon_identity_in_pidfile_is_accepted(self):
        runner = r"C:\Program Files\nodejs\node.exe"
        identity = {
            "ProcessId": 4321,
            "ExecutablePath": runner,
            "CommandLine": subprocess.list2cmdline([runner, str(self.script), "--daemon"]),
        }
        with self.record_process(identity):
            self.assertEqual(self.plugin._find_daemon_pids(), [4321])
        self.assertTrue(self.commands)
        self.assertIn("-NoProfile", self.commands[0][0])
        self.assertEqual(self.commands[0][1]["timeout"], 5)
        self.kill.assert_not_called()

    def test_windows_identity_query_failures_are_closed(self):
        for failure in (OSError("denied"), subprocess.TimeoutExpired("powershell", 5)):
            with self.subTest(failure=failure), patch.object(
                self.plugin.subprocess, "run", side_effect=failure
            ):
                self.assertFalse(self.plugin._daemon_pid_is_ours(4321))
        runner = r"C:\Program Files\nodejs\node.exe"
        command = subprocess.list2cmdline([runner, str(self.script), "--daemon"])
        for identity in (
            None,
            {},
            [],
            {"ProcessId": 4321, "ExecutablePath": None, "CommandLine": command},
            {"ProcessId": 4322, "ExecutablePath": runner, "CommandLine": command},
            {"ProcessId": 4321, "ExecutablePath": runner, "CommandLine": command + " --eval=bad"},
            {
                "ProcessId": 4321,
                "ExecutablePath": runner,
                "CommandLine": command.replace("pair.mjs", "other-pair.mjs"),
            },
            {"ProcessId": 4321, "ExecutablePath": r"C:\other\node.exe", "CommandLine": command},
        ):
            with self.subTest(identity=identity), self.record_process(identity):
                self.assertFalse(self.plugin._daemon_pid_is_ours(4321))
        for stdout, returncode in (
            ("not-json", 0),
            (json.dumps({"ProcessId": 4321, "ExecutablePath": runner, "CommandLine": command}), 1),
        ):
            with self.subTest(stdout=stdout), patch.object(
                self.plugin.subprocess,
                "run",
                return_value=subprocess.CompletedProcess([], returncode, stdout, ""),
            ):
                self.assertFalse(self.plugin._daemon_pid_is_ours(4321))
        self.kill.assert_not_called()

    def test_stop_rechecks_identity_after_pid_is_reused(self):
        with patch.object(self.plugin, "_daemon_pid_is_ours", side_effect=[True, False]) as identity:
            with self.record_process({}):
                self.assertEqual(self.plugin._cmd_stop(), 0)
        self.assertTrue(self.stop_marker.exists())
        self.assertEqual(identity.call_count, 2)
        self.assertFalse(any(command[0] == "taskkill" for command, _ in self.commands))
        self.kill.assert_not_called()

    def test_windows_unquoted_script_with_spaces_is_not_proven_identity(self):
        self.script = self.script.parent / "with space" / "pair.mjs"
        with patch.object(self.plugin, "_find_pair_script", return_value=self.script):
            with self.record_process({
                "ProcessId": 4321,
                "ExecutablePath": r"C:\Program Files\nodejs\node.exe",
                "CommandLine": f'"C:\\Program Files\\nodejs\\node.exe" {self.script} --daemon',
            }):
                self.assertFalse(self.plugin._daemon_pid_is_ours(4321))

    def test_windows_native_liveness_keeps_pointer_sized_handles_without_kill(self):
        import ctypes
        from ctypes import wintypes

        kernel32 = SimpleNamespace(
            OpenProcess=Mock(return_value=0x12345678ABCDEF),
            CloseHandle=Mock(),
        )
        with patch.object(ctypes, "windll", SimpleNamespace(kernel32=kernel32), create=True):
            probe = _load_plugin()
            probe.os = self.plugin.os
            self.assertTrue(probe._pid_alive(4321))
        self.assertIs(kernel32.OpenProcess.restype, wintypes.HANDLE)
        self.assertEqual(kernel32.CloseHandle.argtypes, [wintypes.HANDLE])
        kernel32.CloseHandle.assert_called_once_with(0x12345678ABCDEF)
        self.kill.assert_not_called()

    def test_posix_identity_query_error_is_closed(self):
        self.plugin.os.name = "posix"
        with patch.object(self.plugin.subprocess, "run", side_effect=OSError("ps unavailable")):
            self.assertFalse(self.plugin._daemon_pid_is_ours(4321))

    def test_posix_pgrep_fallback_checks_identity(self):
        self.plugin.os.name = "posix"
        self.pidfile.unlink()
        with patch.object(
            self.plugin.subprocess,
            "run",
            return_value=subprocess.CompletedProcess([], 0, "4321\n4322\n", ""),
        ):
            with patch.object(
                self.plugin, "_daemon_pid_is_ours", side_effect=lambda pid: pid == 4322
            ):
                self.assertEqual(self.plugin._find_daemon_pids(), [4322])


class FakeContext:
    def __init__(self, profile_name):
        self.profile_name = profile_name
        self.hooks = {}
        self.cli = []
        self.commands = []

    def register_cli_command(self, **kwargs):
        self.cli.append(kwargs)

    def register_command(self, *args, **kwargs):
        self.commands.append((args, kwargs))

    def register_hook(self, name, callback):
        self.hooks[name] = callback


class HookRoutingTests(unittest.TestCase):
    def setUp(self):
        self.plugin = _load_plugin()
        self.tmp = tempfile.TemporaryDirectory(prefix="python-hooks-")
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name)
        self.state = self.home / ".hermes" / "mobile-pair.json"
        self.state.parent.mkdir()
        self.plugin.PAIR_STATE_PATH = self.state
        self.state.write_text(
            json.dumps(
                {
                    "trustedDevices": [
                        {"deviceId": "dev-default", "devicePublicKey": "pk-d", "profile": "default"},
                        {"deviceId": "dev-work", "devicePublicKey": "pk-w", "profile": "work"},
                    ],
                    "pushTokens": [
                        {"token": "ExpoPushToken[default]", "deviceId": "dev-default", "profile": "default", "locale": "en", "previews": False},
                        {"token": "ExpoPushToken[work]", "deviceId": "dev-work", "profile": "work", "locale": "en", "previews": True},
                    ],
                }
            ),
            encoding="utf-8",
        )
        self.requests = []
        self.connected_sockets = 0
        self.expo_response = None
        self.threads = []
        self.timers = []
        threads, timers = self.threads, self.timers

        class RecordedThread:
            def __init__(self, target, daemon=False):
                self.target = target
                self.daemon = daemon

            def start(self):
                threads.append(self)

        class RecordedTimer:
            def __init__(self, interval, function, args=(), kwargs=None):
                self.interval, self.function = interval, function
                self.args, self.kwargs = args, kwargs or {}
                self.cancelled = False
                self.daemon = False

            def start(self):
                timers.append(self)

            def cancel(self):
                self.cancelled = True

            def fire(self):
                if not self.cancelled:
                    self.function(*self.args, **self.kwargs)

        def urlopen(request, **kwargs):
            self.requests.append(request)
            if isinstance(request, str):
                response = {"connectedSockets": self.connected_sockets}
            else:
                response = self.expo_response or {
                    "data": [{"status": "ok"} for _ in json.loads(request.data)]
                }
            return SimpleNamespaceResponse(json.dumps(response).encode())

        self.addCleanup(patch.stopall)
        patch.object(self.plugin.Path, "home", return_value=self.home).start()
        patch.object(self.plugin.threading, "Thread", RecordedThread).start()
        patch.object(self.plugin.threading, "Timer", RecordedTimer).start()
        patch.object(self.plugin.urllib.request, "urlopen", side_effect=urlopen).start()
        patch.object(
            self.plugin.subprocess, "run", side_effect=AssertionError("No processes allowed")
        ).start()
        patch.object(
            self.plugin.subprocess, "Popen", side_effect=AssertionError("No processes allowed")
        ).start()
        patch.object(self.plugin, "_autostart_gatekeeper", return_value=False).start()
        patch.object(
            self.plugin.os, "kill", side_effect=AssertionError("No process signals allowed")
        ).start()

    def register(self, profile):
        ctx = FakeContext(profile)
        self.plugin.register(ctx)
        return ctx

    def flush_threads(self):
        while self.threads:
            self.threads.pop(0).target()

    def pushes(self):
        return [json.loads(req.data) for req in self.requests if not isinstance(req, str)]

    def test_register_named_missing_state_routes_shared_file_to_its_profile(self):
        ctx = self.register("work")
        ctx.hooks["on_human_input_request"](question="private work question", session_key="same-session")
        self.assertEqual(len(self.threads), 1)
        self.flush_threads()
        messages = self.pushes()[0]
        self.assertEqual([msg["to"] for msg in messages], ["ExpoPushToken[work]"])
        self.assertEqual(messages[0]["body"], "Hermes is waiting on your answer")
        self.assertNotIn("private work question", json.dumps(messages))

    def test_cron_hook_routes_only_to_registered_profile(self):
        self.connected_sockets = 1
        self.expo_response = {"data": [{"status": "ok"}]}
        ctx = self.register("work")
        ctx.hooks["on_session_end"](session_id="local-fixture", platform="cron", completed=True)
        self.flush_threads()
        self.assertEqual(
            self.pushes(),
            [
                [
                    {
                        "to": "ExpoPushToken[work]",
                        "title": "Scheduled job done",
                        "body": "The report is ready",
                        "sound": "default",
                        "channelId": "hermes-alerts",
                        "data": {"type": "cron_session", "sessionId": "local-fixture", "title": "Cron", "profile": "work"},
                    }
                ]
            ],
        )
        self.assertEqual(len(self.requests), 1)

    def test_http_success_can_contain_an_expo_error_ticket(self):
        self.expo_response = {
            "data": [
                {
                    "status": "error",
                    "details": {"error": "DeviceNotRegistered"},
                    "message": "private-provider-message",
                }
            ]
        }
        ctx = self.register("work")
        with self.assertLogs("hermes_mobile.push", level="INFO") as captured:
            ctx.hooks["on_session_end"](session_id="local-fixture", platform="cron", completed=True)
            self.flush_threads()
        text = "\n".join(captured.output)
        self.assertIn("accepted=0", text)
        self.assertIn("DeviceNotRegistered", text)
        self.assertNotIn("private-provider-message", text)
        self.assertNotIn("ExpoPushToken", text)

    def test_delayed_approval_retains_profile_through_timer_and_thread(self):
        ctx = self.register("work")
        ctx.hooks["pre_approval_request"](command="work command", session_key="s", surface="cli")
        self.assertEqual(len(self.timers), 1)
        self.assertFalse(self.threads)
        ctx.profile_name = "default"
        with patch.dict(
            os.environ,
            {"HERMES_PROFILE": "default", "HERMES_HOME": str(self.home / "different-home")},
        ):
            self.timers[0].fire()
            self.assertEqual(len(self.threads), 1)
            self.flush_threads()
        messages = self.pushes()[0]
        self.assertEqual([msg["to"] for msg in messages], ["ExpoPushToken[work]"])
        self.assertEqual(messages[0]["body"], "Wants to run a command; your approval is required")
        self.assertNotIn("work command", json.dumps(messages))

    def test_transport_approval_deduplication_is_profile_scoped(self):
        default, work = self.register("default"), self.register("work")
        for ctx in (default, work):
            ctx.hooks["pre_approval_request"](command="same", session_key="same", surface="transport:mobile")
        self.flush_threads()
        self.assertEqual(
            [[msg["to"] for msg in batch] for batch in self.pushes()],
            [["ExpoPushToken[default]"], ["ExpoPushToken[work]"]],
        )

    def test_pending_timer_and_post_response_cancellation_are_profile_scoped(self):
        default, work = self.register("default"), self.register("work")
        for ctx in (default, work):
            ctx.hooks["pre_approval_request"](command="same", session_key="same", surface="cli")
        self.assertEqual(len(self.timers), 2)
        self.assertFalse(self.timers[0].cancelled)
        self.assertFalse(self.timers[1].cancelled)
        default.hooks["post_approval_response"](command="same", session_key="same")
        self.assertTrue(self.timers[0].cancelled)
        self.assertFalse(self.timers[1].cancelled)
        for timer in self.timers:
            timer.fire()
        self.flush_threads()
        self.assertEqual([msg["to"] for msg in self.pushes()[0]], ["ExpoPushToken[work]"])

    def test_default_profile_previews_are_off_when_opted_out(self):
        ctx = self.register("default")
        ctx.hooks["on_human_input_request"](question="private question", session_key="s")
        self.flush_threads()
        messages = self.pushes()[0]
        self.assertEqual([msg["to"] for msg in messages], ["ExpoPushToken[default]"])
        self.assertEqual(messages[0]["title"], "Quick question")
        self.assertEqual(messages[0]["body"], "Hermes is waiting on your answer")
        self.assertNotIn("private question", json.dumps(messages))

    def test_previews_require_push_key_and_never_send_plaintext(self):
        push_key = base64.urlsafe_b64encode(bytes(range(32))).rstrip(b"=").decode("ascii")
        self.state.write_text(
            json.dumps(
                {
                    "trustedDevices": [
                        {"deviceId": "d-nofield", "devicePublicKey": "pk1", "profile": "default"},
                        {"deviceId": "d-nokey", "devicePublicKey": "pk2", "profile": "default"},
                        {"deviceId": "d-sealed", "devicePublicKey": "pk3", "profile": "default"},
                    ],
                    "pushTokens": [
                        {"token": "ExpoPushToken[nofield]", "deviceId": "d-nofield", "profile": "default", "locale": "en"},
                        {"token": "ExpoPushToken[nokey]", "deviceId": "d-nokey", "profile": "default", "locale": "en", "previews": True},
                        {"token": "ExpoPushToken[sealed]", "deviceId": "d-sealed", "profile": "default", "locale": "en", "pushKey": push_key},
                    ],
                }
            ),
            encoding="utf-8",
        )
        ctx = self.register("default")
        ctx.hooks["on_human_input_request"](question="private question", session_key="s")
        self.flush_threads()
        by_token = {msg["to"]: msg for msg in self.pushes()[0]}
        for tok in ("ExpoPushToken[nofield]", "ExpoPushToken[nokey]", "ExpoPushToken[sealed]"):
            self.assertEqual(by_token[tok]["body"], "Hermes is waiting on your answer")
            self.assertNotIn("private question", json.dumps(by_token[tok]))
        self.assertNotIn("enc", by_token["ExpoPushToken[nofield]"]["data"])
        self.assertNotIn("enc", by_token["ExpoPushToken[nokey]"]["data"])
        self.assertNotIn("mutableContent", by_token["ExpoPushToken[nokey]"])
        self.assertIs(by_token["ExpoPushToken[sealed]"]["mutableContent"], True)
        self.assertEqual(by_token["ExpoPushToken[sealed]"]["data"]["enc"]["v"], 1)

    def test_named_registration_never_receives_unmapped_legacy_tokens(self):
        self.state.write_text(json.dumps({"pushTokens": ["ExpoPushToken[legacy]"]}), encoding="utf-8")
        self.register("work").hooks["on_human_input_request"](question="private", session_key="s")
        self.flush_threads()
        self.assertFalse(self.pushes())
        self.assertFalse(self.threads)

    def test_existing_named_state_is_bound_at_register_not_callback_time(self):
        named = self.home / ".hermes" / "profiles" / "work" / "mobile-pair.json"
        named.parent.mkdir(parents=True)
        named.write_text(
            json.dumps(
                {
                    "mobilePort": 2222,
                    "trustedDevices": [
                        {"deviceId": "d-nw", "devicePublicKey": "pk-nw", "profile": "work"},
                        {"deviceId": "d-wp", "devicePublicKey": "pk-wp", "profile": "default"},
                    ],
                    "pushTokens": [
                        {"token": "ExpoPushToken[named-work]", "deviceId": "d-nw", "profile": "work", "locale": "zz", "previews": False},
                        {"token": "ExpoPushToken[wrong-profile]", "deviceId": "d-wp", "profile": "default"},
                    ],
                }
            ),
            encoding="utf-8",
        )
        ctx = self.register("work")
        ctx.profile_name = "default"
        with patch.dict(os.environ, {"HERMES_HOME": str(self.home / "other-home")}):
            ctx.hooks["on_human_input_request"](
                question="secret", session_key="s", state_path=self.state, profile="default"
            )
            self.flush_threads()
        # Human-input pushes skip the gateway-status probe; the only request goes to Expo.
        first = self.requests[0]
        first_url = getattr(first, "full_url", first)
        self.assertEqual(first_url, "https://exp.host/--/api/v2/push/send")
        self.assertEqual([msg["to"] for msg in self.pushes()[0]], ["ExpoPushToken[named-work]"])
        self.assertEqual(self.pushes()[0][0]["body"], "Hermes is waiting on your answer")

    def test_push_localization_supports_de_es_fr_and_en_fallback(self):
        self.state.write_text(
            json.dumps(
                {
                    "mobilePort": 2222,
                    "trustedDevices": [
                        {"deviceId": "de-dev", "devicePublicKey": "pk1", "profile": "default"},
                        {"deviceId": "es-dev", "devicePublicKey": "pk2", "profile": "default"},
                        {"deviceId": "fr-dev", "devicePublicKey": "pk3", "profile": "default"},
                        {"deviceId": "zz-dev", "devicePublicKey": "pk4", "profile": "default"},
                    ],
                    "pushTokens": [
                        {"token": "ExpoPushToken[de-dev]", "deviceId": "de-dev", "profile": "default", "locale": "de", "previews": False},
                        {"token": "ExpoPushToken[es-dev]", "deviceId": "es-dev", "profile": "default", "locale": "es", "previews": False},
                        {"token": "ExpoPushToken[fr-dev]", "deviceId": "fr-dev", "profile": "default", "locale": "fr", "previews": False},
                        {"token": "ExpoPushToken[zz-dev]", "deviceId": "zz-dev", "profile": "default", "locale": "zz", "previews": False},
                    ],
                }
            ),
            encoding="utf-8",
        )
        ctx = self.register("default")
        ctx.hooks["on_human_input_request"](
            question="secret", session_key="s", state_path=self.state, profile="default"
        )
        self.flush_threads()
        bodies = {msg["to"]: msg["body"] for msg in self.pushes()[0]}
        self.assertEqual(bodies["ExpoPushToken[de-dev]"], "Hermes wartet auf deine Antwort")
        self.assertEqual(bodies["ExpoPushToken[es-dev]"], "Hermes espera tu respuesta")
        self.assertEqual(bodies["ExpoPushToken[fr-dev]"], "Hermes attend votre réponse")
        self.assertEqual(bodies["ExpoPushToken[zz-dev]"], "Hermes is waiting on your answer")

    def test_revoked_device_cannot_receive_push_even_if_stale_token_present(self):
        self.state.write_text(
            json.dumps(
                {
                    "trustedDevices": [
                        {"deviceId": "active-dev", "devicePublicKey": "pk-a", "profile": "default"},
                    ],
                    "pushTokens": [
                        {"token": "ExpoPushToken[active]", "deviceId": "active-dev", "profile": "default"},
                        {"token": "ExpoPushToken[revoked]", "deviceId": "revoked-dev", "profile": "default"},
                        {"token": "ExpoPushToken[legacy]", "profile": "default"},
                    ],
                }
            ),
            encoding="utf-8",
        )
        ctx = self.register("default")
        ctx.hooks["on_human_input_request"](question="secret", session_key="s")
        self.flush_threads()
        self.assertEqual([msg["to"] for msg in self.pushes()[0]], ["ExpoPushToken[active]"])

    def test_work_cron_reads_work_profile_home_not_default(self):
        default_cron = self.home / ".hermes" / "cron"
        default_cron.mkdir(parents=True, exist_ok=True)
        (default_cron / "jobs.json").write_text(
            json.dumps({"jobs": [{"id": "j1", "name": "default-secret-job"}]}),
            encoding="utf-8",
        )
        work_cron = self.home / ".hermes" / "profiles" / "work" / "cron"
        work_cron.mkdir(parents=True, exist_ok=True)
        (work_cron / "jobs.json").write_text(
            json.dumps({"jobs": [{"id": "j1", "name": "work-job"}]}),
            encoding="utf-8",
        )
        name = self.plugin._resolve_cron_job_name("cron:j1:e1", self.state, profile="work")
        self.assertEqual(name, "work-job")

    def test_foreign_server_fp_on_gateway_status_does_not_suppress_push(self):
        pub_b64 = base64.urlsafe_b64encode(bytes(range(32))).rstrip(b"=").decode("ascii")
        (self.state.parent / "e2e-key.json").write_text(
            json.dumps({"publicKeyB64": pub_b64}),
            encoding="utf-8",
        )

        foreign_body = json.dumps(
            {
                "serverFp": "0000000000000000",
                "connectedSockets": 2,
                "e2eClients": [{"active": True, "authed": True, "profile": "default", "lastActiveMs": 500}],
            }
        ).encode("utf-8")
        with patch.object(self.plugin._LOOPBACK_OPENER, "open", return_value=SimpleNamespaceResponse(foreign_body)):
            self.assertFalse(
                self.plugin._phone_connected_via_gatekeeper(self.state, profile="default")
            )

        expected_fp = self.plugin._server_fingerprint(self.state)
        self.assertIsNotNone(expected_fp)
        matching_body = json.dumps(
            {
                "serverFp": expected_fp,
                "connectedSockets": 2,
                "e2eClients": [{"active": True, "authed": True, "profile": "default", "lastActiveMs": 500}],
            }
        ).encode("utf-8")
        with patch.object(self.plugin._LOOPBACK_OPENER, "open", return_value=SimpleNamespaceResponse(matching_body)):
            self.assertTrue(
                self.plugin._phone_connected_via_gatekeeper(self.state, profile="default")
            )


class SimpleNamespaceResponse:
    def __init__(self, body):
        self.body = body

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def read(self, size=-1):
        return self.body if size == -1 else self.body[:size]


class RevokeStateTests(unittest.TestCase):
    def setUp(self):
        self.plugin = _load_plugin()
        self.tmp = tempfile.TemporaryDirectory(prefix="python-revoke-")
        self.addCleanup(self.tmp.cleanup)
        self.state = Path(self.tmp.name) / "mobile-pair.json"
        self.plugin.PAIR_STATE_PATH = self.state

    def test_revoke_acquires_fail_closed_lock_once(self):
        self.state.write_text(
            json.dumps(
                {
                    "trustedDevices": [{"deviceId": "revoked"}],
                    "pushTokens": [{"token": "ExpoPushToken[rev]", "deviceId": "revoked", "profile": "default"}],
                }
            ),
            encoding="utf-8",
        )
        real_lock = self.plugin._state_lock
        calls = []

        def acquire(path, fail_closed=False):
            self.assertFalse(calls, "Revoke must not acquire a nested state lock")
            self.assertTrue(fail_closed, "Revoke must acquire its lock fail-closed")
            calls.append(path)
            return real_lock(path)

        with patch.object(self.plugin, "_state_lock", side_effect=acquire):
            self.assertEqual(self.plugin._cmd_revoke("revoked"), 0)
        self.assertEqual(calls, [self.state])
        self.assertEqual(json.loads(self.state.read_text(encoding="utf-8"))["trustedDevices"], [])
        self.assertFalse(self.state.with_name(self.state.name + ".lock").exists())

    def test_revoke_rotates_shared_rendezvous_topic_and_secret(self):
        self.state.write_text(
            json.dumps(
                {
                    "trustedDevices": [
                        {"deviceId": "revoked", "devicePublicKey": "pk1", "profile": "default"},
                        {"deviceId": "kept", "devicePublicKey": "pk2", "profile": "default"},
                    ],
                    "pushTokens": [
                        {"token": "ExpoPushToken[rev]", "deviceId": "revoked", "profile": "default"},
                    ],
                    "rendezvousTopic": "hm-oldtopicoldtopicoldtopicoldtopic",
                    "rendezvousSecret": "oldsecretoldsecretoldsecretoldsecret",
                }
            ),
            encoding="utf-8",
        )
        self.assertEqual(self.plugin._cmd_revoke("revoked"), 0)
        after = json.loads(self.state.read_text(encoding="utf-8"))
        self.assertEqual([d["deviceId"] for d in after["trustedDevices"]], ["kept"])
        self.assertEqual(after["pushTokens"], [])
        self.assertNotEqual(after["rendezvousTopic"], "hm-oldtopicoldtopicoldtopicoldtopic")
        self.assertTrue(after["rendezvousTopic"].startswith("hm-"))
        self.assertGreaterEqual(len(after["rendezvousTopic"]), 51)
        self.assertNotEqual(after["rendezvousSecret"], "oldsecretoldsecretoldsecretoldsecret")
        self.assertGreaterEqual(len(after["rendezvousSecret"]), 32)

    def test_profile_scoped_hermes_home_falls_back_to_root_mobile_pair(self):
        root_dir = Path(self.tmp.name) / "hermes-root"
        work_dir = root_dir / "profiles" / "work"
        work_dir.mkdir(parents=True)
        shared_state = root_dir / "mobile-pair.json"
        shared_state.write_text("{}", encoding="utf-8")
        with patch.dict(os.environ, {"HERMES_HOME": str(work_dir), "HERMES_PAIR_STATE": ""}):
            resolved = self.plugin._resolve_profile_state("work")
            self.assertEqual(resolved, shared_state)

    def test_restart_does_not_start_when_stop_fails(self):
        args = SimpleNamespace(mobile_subcommand="restart")
        with patch.object(self.plugin, "_cmd_stop", return_value=1), \
             patch.object(self.plugin, "_cmd_start", side_effect=AssertionError("must not start")), \
             patch.object(self.plugin.subprocess, "call", side_effect=AssertionError("must not spawn pair.mjs")):
            self.assertEqual(self.plugin.handle_cli(args), 1)

    def test_cron_profile_home_rejects_invalid_profile_fail_closed(self):
        self.assertIsNone(self.plugin._cron_profile_home(self.state, "../default"))
        self.assertIsNone(self.plugin._cron_profile_home(self.state, "bad.name"))

    def test_handle_slash_devices_scopes_to_profile(self):
        self.state.write_text(
            json.dumps(
                {
                    "trustedDevices": [
                        {"deviceId": "dev_default", "profile": "default", "claimedAt": "2026-01-01"},
                        {"deviceId": "dev_work", "profile": "work", "claimedAt": "2026-01-02"},
                    ]
                }
            ),
            encoding="utf-8",
        )
        out = self.plugin.handle_slash("devices", state_path=self.state, profile="work")
        self.assertIn("dev_work", out)
        self.assertNotIn("dev_default", out)


if __name__ == "__main__":
    unittest.main()
