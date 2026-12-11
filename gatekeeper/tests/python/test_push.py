"""Push notification tests: approvals, cron sessions, liveness gate, and mobile-notify hook."""
from __future__ import annotations

import base64
import importlib.util
import json
import os
import sqlite3
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from test_plugin import _load_plugin


class _FakeResponse:
    def read(self, _n=-1):
        return json.dumps({"data": [{"status": "ok"}]}).encode("utf-8")

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False


class ApprovalPushCategoryTests(unittest.TestCase):
    def setUp(self):
        self.plugin = _load_plugin()

    def test_approval_push_carries_lock_screen_category(self):
        captured = {}
        state = {
            "trustedDevices": [
                {"deviceId": "dev_test", "devicePublicKey": "pk_test", "profile": "default"}
            ],
            "pushTokens": [
                {
                    "token": "ExpoPushToken[dev_test]",
                    "profile": "default",
                    "deviceId": "dev_test",
                    "locale": "tr",
                    "previews": False,
                }
            ],
        }

        def fake_urlopen(req, timeout=8):
            captured["messages"] = json.loads(req.data.decode("utf-8"))
            return _FakeResponse()

        with (
            patch.object(self.plugin, "_phone_connected_via_gatekeeper", return_value=False),
            patch.object(self.plugin, "_read_state", return_value=state),
            patch.object(self.plugin.urllib.request, "urlopen", fake_urlopen),
        ):
            self.plugin._fire_approval_push("k", "sample-cmd", "sess-1")
            for _ in range(250):
                if "messages" in captured:
                    break
                time.sleep(0.02)

        messages = captured.get("messages")
        self.assertTrue(messages, "push worker never ran")
        self.assertEqual(messages[0].get("categoryId"), "HERMES_COMMAND_APPROVAL")
        self.assertEqual(messages[0]["data"]["type"], "approval")
        self.assertEqual(messages[0]["data"]["sessionId"], "sess-1")

    def test_smart_approval_and_coalesced_followers_never_schedule_or_fire_push(self):
        with patch.object(
            self.plugin,
            "_send_expo_push_background",
            side_effect=AssertionError("smart or coalesced approval must not push"),
        ):
            self.plugin._on_approval_request(
                command="sample-cmd-1",
                description="Sample action 1",
                session_id="local-123",
                session_key="agent:main:local:dm:local-123",
                surface="smart",
            )
            self.plugin._on_approval_request(
                command="sample-cmd-2",
                description="Sample action 2",
                session_id="local-123",
                session_key="agent:main:local:dm:local-123",
                surface="gateway",
                coalesced=True,
            )
            self.assertEqual(self.plugin._APPROVAL_PENDING, {})

    def test_gateway_approval_normalizes_dm_session_key_and_cancels_on_post_response(self):
        self.plugin._on_approval_request(
            command="sample-cmd",
            description="Sample action",
            session_key="agent:main:local:dm:local-abc999",
            surface="gateway",
        )
        self.assertEqual(len(self.plugin._APPROVAL_PENDING), 1)
        self.plugin._on_post_approval_response(
            command="sample-cmd",
            session_id="local-abc999",
            session_key="agent:main:local:dm:local-abc999",
        )
        self.assertEqual(self.plugin._APPROVAL_PENDING, {})

    def test_human_input_skips_duplicate_approval_and_forwards_clarify_prompt(self):
        calls = []
        with patch.object(
            self.plugin,
            "_send_expo_push_background",
            side_effect=lambda **kw: calls.append(kw),
        ):
            self.plugin._on_human_input_request(
                kind="approval",
                prompt="sample-cmd",
                session_id="local-42",
                session_key="agent:main:local:dm:local-42",
            )
            self.assertEqual(calls, [])

            self.plugin._on_human_input_request(
                kind="clarify",
                prompt="Sample prompt?",
                session_key="agent:main:local:dm:local-42",
            )
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0]["preview"], "Sample prompt?")
            self.assertEqual(calls[0]["data"]["sessionId"], "local-42")


class SessionEndPushTests(unittest.TestCase):
    def setUp(self):
        self.plugin = _load_plugin()

    def _drive(self, **kwargs):
        captured = {}
        threads = []
        real_thread = self.plugin.threading.Thread

        def track_thread(*t_args, **t_kwargs):
            t = real_thread(*t_args, **t_kwargs)
            threads.append(t)
            return t

        state = {
            "trustedDevices": [
                {"deviceId": "dev_test", "devicePublicKey": "pk_test", "profile": "default"}
            ],
            "pushTokens": [
                {
                    "token": "ExpoPushToken[dev_test]",
                    "profile": "default",
                    "deviceId": "dev_test",
                    "locale": "tr",
                }
            ],
        }

        def fake_urlopen(req, timeout=8):
            captured["messages"] = json.loads(req.data.decode("utf-8"))
            return _FakeResponse()

        with (
            patch.object(self.plugin, "_phone_connected_via_gatekeeper", return_value=False),
            patch.object(self.plugin, "_read_state", return_value=state),
            patch.object(self.plugin.urllib.request, "urlopen", fake_urlopen),
            patch.object(self.plugin.threading, "Thread", track_thread),
        ):
            self.plugin._on_session_end(
                session_id=kwargs.get("session_id", "sess-1"),
                platform=kwargs.get("platform", ""),
                task_id=kwargs.get("task_id", ""),
                completed=kwargs.get("completed", True),
                failed=kwargs.get("failed", False),
                interrupted=kwargs.get("interrupted", False),
                state_path=kwargs.get("state_path", None),
                profile="default",
            )
            for t in threads:
                t.join(timeout=2.0)
        return captured.get("messages")

    def test_regular_turn_end_is_left_to_the_agent_end_hook(self):
        messages = self._drive(session_id="sess-1", platform="")
        self.assertIsNone(
            messages, "regular turns push from ~/.hermes/hooks (agent:end), not the plugin"
        )

    def test_regular_turn_end_is_silent_when_connected(self):
        threads = []
        real_thread = self.plugin.threading.Thread

        def track_thread(*t_args, **t_kwargs):
            t = real_thread(*t_args, **t_kwargs)
            threads.append(t)
            return t

        state = {
            "trustedDevices": [{"deviceId": "dev_test", "profile": "default"}],
            "pushTokens": [
                {
                    "token": "ExpoPushToken[dev_test]",
                    "profile": "default",
                    "deviceId": "dev_test",
                    "locale": "en",
                }
            ],
        }
        with (
            patch.object(self.plugin, "_phone_connected_via_gatekeeper", return_value=True) as mock_connected,
            patch.object(self.plugin, "_read_state", return_value=state),
            patch.object(self.plugin.threading, "Thread", track_thread),
            patch.object(self.plugin.urllib.request, "urlopen") as mock_urlopen,
        ):
            self.plugin.notify_turn_complete(session_id="sess-1", preview="All done.")
            for t in threads:
                t.join(timeout=2.0)
            self.assertEqual(len(threads), 1)
            mock_connected.assert_called_once()
            mock_urlopen.assert_not_called()

    def test_failed_turn_never_pushes(self):
        messages = self._drive(failed=True)
        self.assertIsNone(messages)

    def test_cron_still_uses_cron_channel(self):
        messages = self._drive(session_id="cron-123", platform="cron")
        self.assertTrue(messages, "cron push must keep firing")
        self.assertEqual(messages[0]["data"]["type"], "cron_session")

    def test_cron_keeps_plaintext_generic_without_push_key(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            (home / "cron").mkdir()
            (home / "cron" / "jobs.json").write_text(
                json.dumps({"jobs": [{"id": "job123", "name": "sample-job"}]}),
                encoding="utf-8",
            )
            db = sqlite3.connect(home / "state.db")
            db.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT)")
            db.execute("INSERT INTO messages VALUES (1, 'local-cron-1', 'assistant', 'Sample output')")
            db.commit()
            db.close()

            # Without pushKey, wire plaintext stays generic and never leaks the job name.
            messages = self._drive(
                session_id="local-cron-1",
                platform="cron",
                task_id="cron:job123:exec456",
                state_path=home / "mobile-pair.json",
            )
            self.assertTrue(messages)
            self.assertEqual(messages[0]["title"], "Planlı iş bitti")
            self.assertEqual(messages[0]["body"], "Rapor hazır")
            self.assertEqual(
                messages[0]["data"],
                {"type": "cron_session", "sessionId": "local-cron-1", "title": "Cron", "profile": "default"},
            )
            self.assertNotIn("mutableContent", messages[0])

    def test_cron_seals_job_name_when_push_key_registered(self):
        push_key = base64.urlsafe_b64encode(bytes(range(32))).rstrip(b"=").decode("ascii")
        state = {
            "trustedDevices": [
                {"deviceId": "dev_e2e", "devicePublicKey": "pk_e2e", "profile": "default"}
            ],
            "pushTokens": [
                {
                    "token": "ExpoPushToken[dev_e2e]",
                    "profile": "default",
                    "deviceId": "dev_e2e",
                    "locale": "tr",
                    "pushKey": push_key,
                }
            ],
        }
        captured = {}

        def fake_urlopen(req, timeout=8):
            captured["messages"] = json.loads(req.data.decode("utf-8"))
            return _FakeResponse()

        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            (home / "cron").mkdir()
            (home / "cron" / "jobs.json").write_text(
                json.dumps({"jobs": [{"id": "job123", "name": "sample-job"}]}),
                encoding="utf-8",
            )
            db = sqlite3.connect(home / "state.db")
            db.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT)")
            db.execute("INSERT INTO messages VALUES (1, 'local-cron-2', 'assistant', 'Sample output')")
            db.commit()
            db.close()

            with (
                patch.object(self.plugin, "_phone_connected_via_gatekeeper", return_value=False),
                patch.object(self.plugin, "_read_state", return_value=state),
                patch.object(self.plugin.urllib.request, "urlopen", fake_urlopen),
            ):
                self.plugin._on_session_end(
                    session_id="local-cron-2",
                    platform="cron",
                    task_id="cron:job123:exec456",
                    completed=True,
                    state_path=home / "mobile-pair.json",
                    profile="default",
                )
                for _ in range(250):
                    if "messages" in captured:
                        break
                    time.sleep(0.02)

        msgs = captured.get("messages")
        self.assertIsNotNone(msgs)
        self.assertEqual(len(msgs), 1)
        msg = msgs[0]
        self.assertEqual(msg["title"], "Planlı iş bitti")
        self.assertEqual(msg["body"], "Rapor hazır")
        self.assertIs(msg["mutableContent"], True)
        self.assertEqual(msg["data"]["title"], "Cron")
        self.assertNotIn("sample-job", json.dumps(msg))
        enc = msg["data"]["enc"]
        self.assertEqual(enc["v"], 1)
        self.assertEqual(len(base64.urlsafe_b64decode(enc["n"] + "==")), 12)
        # Ciphertext (padded to 256-byte bucket) plus 16-byte Poly1305 tag.
        ct_pad = "=" * ((4 - len(enc["c"]) % 4) % 4)
        ct_raw = base64.urlsafe_b64decode(enc["c"] + ct_pad)
        self.assertEqual((len(ct_raw) - 16) % 256, 0)
        # Decrypt and verify AEAD ciphertext+tag plus u16be framed payload contents.
        nonce = base64.urlsafe_b64decode(enc["n"] + "==")
        ct = ct_raw[:-16]
        ks = b"".join(
            self.plugin._push_crypto._chacha20_block(bytes(range(32)), ctr, nonce)
            for ctr in range(1, (len(ct) + 63) // 64 + 1)
        )
        pt = bytes(a ^ b for a, b in zip(ct, ks))
        self.assertEqual(
            self.plugin._push_crypto._chacha20_poly1305_seal(
                bytes(range(32)), nonce, pt, b"hermes-push-v1"
            ),
            ct_raw,
        )
        frame_len = int.from_bytes(pt[:2], "big")
        sealed = json.loads(pt[2 : 2 + frame_len].decode("utf-8"))
        self.assertEqual(sealed["t"], "Planlı iş bitti · sample-job")
        self.assertEqual(sealed["dt"], "sample-job")
        self.assertEqual(sealed["b"], "Rapor hazır")

    def test_chacha20_poly1305_matches_rfc8439_vector(self):
        # RFC 8439 Section 2.8.2 AEAD test vector.
        key = bytes.fromhex(
            "808182838485868788898a8b8c8d8e8f"
            "909192939495969798999a9b9c9d9e9f"
        )
        nonce = bytes.fromhex("070000004041424344454647")
        aad = bytes.fromhex("50515253c0c1c2c3c4c5c6c7")
        plaintext = (
            b"Ladies and Gentlemen of the class of '99: "
            b"If I could offer you only one tip for the future, sunscreen would be it."
        )
        expected_ct = bytes.fromhex(
            "d31a8d34648e60db7b86afbc53ef7ec2"
            "a4aded51296e08fea9e2b5a736ee62d6"
            "3dbea45e8ca9671282fafb69da92728b"
            "1a71de0a9e060b2905d6a5b67ecd3b36"
            "92ddbd7f2d778b8c9803aee328091b58"
            "fab324e4fad675945585808b4831d7bc"
            "3ff4def08e4b7a9de576d26586cec64b"
            "6116"
        )
        expected_tag = bytes.fromhex("1ae10b594f09e26a7e902ecbd0600691")
        out = self.plugin._push_crypto._chacha20_poly1305_seal(key, nonce, plaintext, aad)
        self.assertEqual(out, expected_ct + expected_tag)

    def test_silent_cron_does_not_push(self):
        for sentinel in ("  [SILENT]  ", "NO_REPLY"):
            with self.subTest(sentinel=sentinel), tempfile.TemporaryDirectory() as tmp:
                home = Path(tmp)
                db = sqlite3.connect(home / "state.db")
                db.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT)")
                db.execute("INSERT INTO messages VALUES (1, 'local-silent', 'assistant', ?)", (sentinel,))
                db.commit()
                db.close()

                messages = self._drive(
                    session_id="local-silent",
                    platform="cron",
                    task_id="cron:job123:exec456",
                    state_path=home / "mobile-pair.json",
                )
                self.assertIsNone(messages, f"{sentinel!r} cron runs must not send a push")

    def test_approval_and_question_seal_preview_when_push_key_registered(self):
        push_key = base64.urlsafe_b64encode(bytes(range(32))).rstrip(b"=").decode("ascii")
        state = {
            "trustedDevices": [
                {"deviceId": "dev_e2e", "devicePublicKey": "pk_e2e", "profile": "default"}
            ],
            "pushTokens": [
                {
                    "token": "ExpoPushToken[dev_e2e]",
                    "profile": "default",
                    "deviceId": "dev_e2e",
                    "locale": "tr",
                    "pushKey": push_key,
                }
            ],
        }
        sent = []

        def fake_urlopen(req, timeout=8):
            sent.append(json.loads(req.data.decode("utf-8"))[0])
            return _FakeResponse()

        with (
            patch.object(self.plugin, "_phone_connected_via_gatekeeper", return_value=False),
            patch.object(self.plugin, "_read_state", return_value=state),
            patch.object(self.plugin.urllib.request, "urlopen", fake_urlopen),
        ):
            self.plugin._APPROVAL_FIRED_AT.clear()
            self.plugin._fire_approval_push("k1", "sample-sensitive-cmd", "sess-a")
            self.plugin._on_human_input_request(
                kind="question",
                question="Sample question?",
                session_id="sess-q",
            )
            for _ in range(250):
                if len(sent) >= 2:
                    break
                time.sleep(0.02)

        self.assertEqual(len(sent), 2)
        approval_msg = next(m for m in sent if m["data"]["type"] == "approval")
        question_msg = next(m for m in sent if m["data"]["type"] == "session")
        self.assertIs(approval_msg["mutableContent"], True)
        self.assertNotIn("sample-sensitive-cmd", json.dumps(approval_msg))
        self.assertEqual(approval_msg["data"]["enc"]["v"], 1)
        self.assertIs(question_msg["mutableContent"], True)
        self.assertNotIn("Sample question?", json.dumps(question_msg))
        self.assertEqual(question_msg["data"]["enc"]["v"], 1)


class LivenessGateTests(unittest.TestCase):
    """A half-open backgrounded socket must not count as connected."""

    def setUp(self):
        self.plugin = _load_plugin()

    def _status(self, clients, sockets=1, server_fp="expected_fp"):
        class R:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self, n=-1):
                payload = {"connectedSockets": sockets, "e2e": bool(clients), "e2eClients": clients}
                if server_fp is not None:
                    payload["serverFp"] = server_fp
                return json.dumps(payload).encode()

        return R()

    def test_recently_active_client_counts_connected(self):
        with patch.object(self.plugin._LOOPBACK_OPENER, "open", return_value=self._status([{"active": True, "authed": True, "lastActiveMs": 5_000}])), \
             patch.object(self.plugin, "_read_state", return_value={"mobilePort": 19119}), \
             patch.object(self.plugin, "_server_fingerprint", return_value="expected_fp"):
            self.assertIs(self.plugin._phone_connected_via_gatekeeper(None), True)

    def test_missing_server_fp_fails_closed_when_host_key_exists(self):
        with patch.object(self.plugin._LOOPBACK_OPENER, "open", return_value=self._status([{"active": True, "authed": True, "lastActiveMs": 5_000}], server_fp=None)), \
             patch.object(self.plugin, "_read_state", return_value={"mobilePort": 19119}), \
             patch.object(self.plugin, "_server_fingerprint", return_value="expected_fp"):
            self.assertIs(self.plugin._phone_connected_via_gatekeeper(None), False)

    def test_stale_half_open_socket_does_not_count(self):
        with patch.object(self.plugin._LOOPBACK_OPENER, "open", return_value=self._status([{"active": True, "authed": True, "lastActiveMs": 400_000}])), \
             patch.object(self.plugin, "_read_state", return_value={"mobilePort": 19119}), \
             patch.object(self.plugin, "_server_fingerprint", return_value="expected_fp"):
            self.assertIs(self.plugin._phone_connected_via_gatekeeper(None), False)

    def test_handshake_only_unauthed_client_does_not_count(self):
        with patch.object(self.plugin._LOOPBACK_OPENER, "open", return_value=self._status([{"active": True, "authed": False, "lastActiveMs": 10}])), \
             patch.object(self.plugin, "_read_state", return_value={"mobilePort": 19119}), \
             patch.object(self.plugin, "_server_fingerprint", return_value="expected_fp"):
            self.assertIs(self.plugin._phone_connected_via_gatekeeper(None), False)

    def test_pre_authed_field_server_does_not_suppress(self):
        with patch.object(self.plugin._LOOPBACK_OPENER, "open", return_value=self._status([{"active": True, "lastActiveMs": 10}])), \
             patch.object(self.plugin, "_read_state", return_value={"mobilePort": 19119}), \
             patch.object(self.plugin, "_server_fingerprint", return_value="expected_fp"):
            self.assertIs(self.plugin._phone_connected_via_gatekeeper(None), False)

    def test_empty_e2e_clients_with_watch_socket_does_not_suppress_push(self):
        with patch.object(self.plugin._LOOPBACK_OPENER, "open", return_value=self._status([], sockets=1)), \
             patch.object(self.plugin, "_read_state", return_value={"mobilePort": 19119}), \
             patch.object(self.plugin, "_server_fingerprint", return_value="expected_fp"):
            self.assertIs(self.plugin._phone_connected_via_gatekeeper(None), False)

    def test_legacy_server_without_e2e_clients_key_falls_back_to_socket_count(self):
        class _Resp:
            def __enter__(self):
                return self
            def __exit__(self, *a):
                return False
            def read(self, n=-1):
                return json.dumps({"connectedSockets": 2, "serverFp": "expected_fp"}).encode("utf-8")

        with patch.object(self.plugin._LOOPBACK_OPENER, "open", return_value=_Resp()), \
             patch.object(self.plugin, "_read_state", return_value={"mobilePort": 19119}), \
             patch.object(self.plugin, "_server_fingerprint", return_value="expected_fp"):
            self.assertIs(self.plugin._phone_connected_via_gatekeeper(None), True)

    def test_connected_default_client_does_not_suppress_work_profile_push(self):
        clients = [{"active": True, "authed": True, "profile": "default", "lastActiveMs": 5_000}]
        with patch.object(self.plugin._LOOPBACK_OPENER, "open", return_value=self._status(clients)), \
             patch.object(self.plugin, "_read_state", return_value={"mobilePort": 19119}), \
             patch.object(self.plugin, "_server_fingerprint", return_value="expected_fp"):
            self.assertIs(self.plugin._phone_connected_via_gatekeeper(None, profile="work"), False)
        work_clients = [{"active": True, "authed": True, "profile": "work", "lastActiveMs": 5_000}]
        with patch.object(self.plugin._LOOPBACK_OPENER, "open", return_value=self._status(work_clients)), \
             patch.object(self.plugin, "_read_state", return_value={"mobilePort": 19119}), \
             patch.object(self.plugin, "_server_fingerprint", return_value="expected_fp"):
            self.assertIs(self.plugin._phone_connected_via_gatekeeper(None, profile="work"), True)


class MobileNotifyHookTests(unittest.TestCase):
    def test_hook_suppresses_silent_tokens_and_subagents_and_calls_notify_turn_complete(self):
        hook_path = Path(__file__).resolve().parents[2] / "hooks" / "mobile-notify" / "handler.py"
        spec = importlib.util.spec_from_file_location("test_mobile_notify_hook", hook_path)
        self.assertIsNotNone(spec)
        self.assertIsNotNone(spec.loader)
        hook = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(hook)

        calls = []

        class FakePlugin:
            @staticmethod
            def notify_turn_complete(**kwargs):
                calls.append(kwargs)

        with patch.object(hook, "_load_push_module", return_value=FakePlugin):
            hook.handle("agent:end", {"session_id": "s1", "response": "[SILENT]"})
            hook.handle("agent:end", {"session_id": "s1", "response": "  no_reply  "})
            hook.handle("agent:end", {"session_id": "s1", "platform": "subagent", "response": "done"})
            self.assertEqual(calls, [])

            hook.handle(
                "agent:end",
                {
                    "session_id": "seg-0001",
                    "chat_id": "local-root123",
                    "profile": "work",
                    "response": "Completed.",
                },
            )
            self.assertEqual(len(calls), 1)
            self.assertEqual(
                calls[0],
                {
                    "session_id": "seg-0001",
                    "preview": "Completed.",
                    "profile": "work",
                    "chat_id": "local-root123",
                    "session_key": "",
                },
            )

    def test_notify_turn_complete_prefers_local_chat_id(self):
        plugin = _load_plugin()
        calls = []
        with patch.object(
            plugin,
            "_send_expo_push_background",
            side_effect=lambda *args, **kwargs: calls.append((args, kwargs)),
        ):
            plugin.notify_turn_complete(
                session_id="seg-0001",
                preview="Completed.",
                profile="work",
                chat_id="local-root123",
            )
        self.assertEqual(len(calls), 1)
        _, kwargs = calls[0]
        self.assertEqual(kwargs["profile"], "work")
        self.assertEqual(kwargs["preview"], "Completed.")
        self.assertEqual(kwargs["data"]["sessionId"], "local-root123")

    def test_hook_resolve_profile_ignores_custom_and_supports_custom_root_profiles(self):
        hook_path = Path(__file__).resolve().parents[2] / "hooks" / "mobile-notify" / "handler.py"
        spec = importlib.util.spec_from_file_location("test_mobile_notify_hook_profile", hook_path)
        assert spec is not None and spec.loader is not None
        hook = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(hook)

        fake_profiles = type(sys)("hermes_cli.profiles")
        fake_profiles.get_active_profile_name = lambda: "custom"
        fake_cli = type(sys)("hermes_cli")
        fake_cli.profiles = fake_profiles

        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            plugin_init = root / "plugins" / "hermes-mobile" / "__init__.py"
            plugin_init.parent.mkdir(parents=True)
            plugin_init.write_text("# plugin\n", encoding="utf-8")
            profile_home = root / "profiles" / "work"
            profile_home.mkdir(parents=True)

            with patch.dict(sys.modules, {"hermes_cli": fake_cli, "hermes_cli.profiles": fake_profiles}):
                with patch.object(hook, "_hermes_home", return_value=profile_home), \
                     patch.dict(os.environ, {"HERMES_HOME": str(profile_home)}, clear=False):
                    os.environ.pop("HERMES_PROFILE", None)
                    self.assertEqual(hook._resolve_profile({}), "work")
                    self.assertEqual(hook._resolve_plugin_file(), plugin_init)

                with patch.object(hook, "_hermes_home", return_value=root), \
                     patch.dict(os.environ, {"HERMES_HOME": str(root), "HERMES_PROFILE": "ops"}, clear=False):
                    self.assertEqual(hook._resolve_profile({}), "ops")

                with patch.object(hook, "_hermes_home", return_value=root), \
                     patch.dict(os.environ, {"HERMES_HOME": str(root)}, clear=False):
                    os.environ.pop("HERMES_PROFILE", None)
                    self.assertEqual(hook._resolve_profile({}), "default")


if __name__ == "__main__":
    unittest.main()
