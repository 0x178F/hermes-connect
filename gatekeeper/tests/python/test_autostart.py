"""Autostart contract: plugin activation ensures the gatekeeper daemon.

Run:  python3 -m unittest discover -s gatekeeper/tests/python -v   (from repo root)

Stdlib-only by design: the plugin has no third-party dependencies and the JS
suite (bun:test) cannot exercise the Python register()/hook path.
"""

from __future__ import annotations

import importlib.util
import io
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

_PLUGIN = Path(__file__).resolve().parent.parent.parent / "__init__.py"
_spec = importlib.util.spec_from_file_location("hm_plugin", _PLUGIN)
assert _spec is not None and _spec.loader is not None
hm = importlib.util.module_from_spec(_spec)
sys.modules.setdefault("hm_plugin", hm)
_spec.loader.exec_module(hm)


class AutostartContract(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        tmp = Path(self._tmp.name)
        self.state_path = tmp / "mobile-pair.json"
        self.pidfile = tmp / "mobile-gatekeeper.pid"
        self.marker = tmp / "mobile-gatekeeper.stopped"
        p = mock.patch.object(hm, "PAIR_STATE_PATH", self.state_path)
        p.start()
        self.addCleanup(p.stop)
        self.assertEqual(hm._daemon_pidfile(), self.pidfile)
        self.assertEqual(
            hm._daemon_pidfile(self.state_path).with_suffix(".stopped"), self.marker
        )
        spawn_patcher = mock.patch.object(
            hm, "_spawn_daemon_detached", return_value=object()
        )
        self.spawn = spawn_patcher.start()
        self.addCleanup(spawn_patcher.stop)
        pids_patcher = mock.patch.object(hm, "_find_daemon_pids", return_value=[])
        self.pids = pids_patcher.start()
        self.addCleanup(pids_patcher.stop)

    def _write_state(self, devices=1):
        self.state_path.write_text(
            '{"trustedDevices": ['
            + ",".join(f'{{"deviceId": "dev{i}"}}' for i in range(devices))
            + "]}",
            encoding="utf-8",
        )

    def test_paired_and_dead_daemon_spawns(self):
        self._write_state()
        self.pids.return_value = []
        self.assertTrue(hm._autostart_gatekeeper(self.state_path, "default"))
        self.spawn.assert_called_once()

    def test_unpaired_install_never_opens_a_port(self):
        self._write_state(devices=0)
        self.pids.return_value = []
        self.assertFalse(hm._autostart_gatekeeper(self.state_path, "default"))
        self.spawn.assert_not_called()

    def test_operator_stop_marker_blocks_autostart(self):
        self._write_state()
        self.pids.return_value = []
        self.marker.write_text("", encoding="utf-8")
        self.assertFalse(hm._autostart_gatekeeper(self.state_path, "default"))
        self.spawn.assert_not_called()

    def test_env_kill_switch_disables_autostart(self):
        self._write_state()
        self.pids.return_value = []
        with mock.patch.dict(hm.os.environ, {"HERMES_MOBILE_NO_AUTOSTART": "1"}):
            self.assertFalse(hm._autostart_gatekeeper(self.state_path, "default"))
        self.spawn.assert_not_called()

    def test_live_daemon_is_left_alone(self):
        self._write_state()
        self.pids.return_value = [4242]
        self.assertFalse(hm._autostart_gatekeeper(self.state_path, "default"))
        self.spawn.assert_not_called()

    def test_internal_error_never_raises(self):
        self.pids.side_effect = RuntimeError("boom")
        self.assertFalse(hm._autostart_gatekeeper(self.state_path, "default"))
        self.spawn.assert_not_called()

    def test_session_start_hook_fires_ensure_with_bound_state(self):
        with mock.patch.object(hm, "_autostart_gatekeeper") as ensure:
            hm._on_session_start(session_id="s1", state_path=self.state_path, profile="default")
            ensure.assert_called_once_with(self.state_path, "default")


class MarkerLifecycle(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        tmp = Path(self._tmp.name)
        self.state_path = tmp / "mobile-pair.json"
        self.pidfile = tmp / "mobile-gatekeeper.pid"
        self.marker = tmp / "mobile-gatekeeper.stopped"
        p = mock.patch.object(hm, "PAIR_STATE_PATH", self.state_path)
        p.start()
        self.addCleanup(p.stop)
        self.assertEqual(hm._daemon_pidfile(), self.pidfile)
        self.assertEqual(hm._daemon_pidfile().with_suffix(".stopped"), self.marker)

    def test_stop_records_operator_intent_even_when_not_running(self):
        self.state_path.write_text('{"mobilePort": 19129}', encoding="utf-8")
        with mock.patch.object(hm, "_find_daemon_pids", return_value=[]), \
             mock.patch.object(hm, "_reap_tunnel_children"):
            rc = hm._cmd_stop()
        self.assertEqual(rc, 0)
        self.assertTrue(self.marker.exists())

    def test_start_clears_operator_intent_on_already_running(self):
        self.state_path.write_text('{"mobilePort": 19129}', encoding="utf-8")
        self.marker.write_text("", encoding="utf-8")
        with mock.patch.object(hm, "_find_daemon_pids", return_value=[777]), \
             mock.patch.object(hm, "_daemon_pid_is_ours", return_value=True), \
             mock.patch.object(hm, "_is_port_listening", return_value=True):
            rc = hm._cmd_start()
        self.assertEqual(rc, 0)
        self.assertFalse(self.marker.exists())
        # Pidfile ownership belongs exclusively to pair.mjs --daemon.
        self.assertFalse(self.pidfile.exists())


class DaemonOwnershipTests(unittest.TestCase):
    """Stop ordering, pidfile ownership claims, and profile-scoped activation wiring."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        tmp = Path(self._tmp.name)
        self.state_path = tmp / "mobile-pair.json"
        self.pidfile = tmp / "mobile-gatekeeper.pid"
        self.marker = tmp / "mobile-gatekeeper.stopped"
        p = mock.patch.object(hm, "PAIR_STATE_PATH", self.state_path)
        p.start()
        self.addCleanup(p.stop)
        self.assertEqual(hm._daemon_pidfile(), self.pidfile)

    def test_stop_writes_marker_before_first_kill(self):
        self.state_path.write_text('{"mobilePort": 19129}', encoding="utf-8")
        seen = {}

        def fake_kill(pid, sig):
            seen["marker_at_kill"] = self.marker.exists()

        with mock.patch.object(hm, "_find_daemon_pids", return_value=[999]), \
             mock.patch.object(hm, "_daemon_pid_is_ours", side_effect=lambda _p: not seen.get("marker_at_kill")), \
             mock.patch.object(hm.os, "kill", side_effect=fake_kill), \
             mock.patch.object(hm, "_reap_tunnel_children"):
            hm._cmd_stop()
        self.assertTrue(seen.get("marker_at_kill"), "marker must exist before SIGTERM")

    def test_spawn_leaves_pidfile_ownership_to_daemon(self):
        proc = mock.Mock(pid=31337)
        self.pidfile.write_text("111\n", encoding="utf-8")
        with mock.patch.object(hm, "_daemon_pid_is_ours", return_value=True), \
             mock.patch.object(hm.subprocess, "Popen", return_value=proc):
            hm._spawn_daemon_detached(19119)
        self.assertEqual(self.pidfile.read_text().strip(), "111")
        self.pidfile.write_text("222\n", encoding="utf-8")
        with mock.patch.object(hm, "_daemon_pid_is_ours", return_value=False), \
             mock.patch.object(hm.subprocess, "Popen", return_value=proc):
            hm._spawn_daemon_detached(19119)
        self.assertEqual(self.pidfile.read_text().strip(), "222")

    def test_autostart_passes_port_and_profile_state_to_spawn(self):
        self.state_path.write_text(
            '{"mobilePort": 19131, "trustedDevices": [{"deviceId": "d1"}]}',
            encoding="utf-8",
        )
        other_state = Path(self._tmp.name) / "profiles" / "work" / "mobile-pair.json"
        other_state.parent.mkdir(parents=True)
        other_state.write_text(
            '{"mobilePort": 19132, "trustedDevices": [{"deviceId": "d2"}]}',
            encoding="utf-8",
        )
        with mock.patch.object(hm, "_find_daemon_pids", return_value=[]), \
             mock.patch.object(hm, "_spawn_daemon_detached", return_value=object()) as spawn:
            hm._autostart_gatekeeper(other_state, "work")
        spawn.assert_called_once_with(19132, state_path=other_state)
        # Default-profile state leaves state_path as None so the daemon uses its default resolution.
        with mock.patch.object(hm, "_find_daemon_pids", return_value=[]), \
             mock.patch.object(hm, "_spawn_daemon_detached", return_value=object()) as spawn:
            hm._autostart_gatekeeper(self.state_path, "default")
        spawn.assert_called_once_with(19131, state_path=None)

    def test_register_wires_session_start_hook_and_activation_call(self):
        hooks = {}
        ctx = mock.Mock()
        ctx.profile_name = "default"
        ctx.register_hook.side_effect = lambda name, cb: hooks.__setitem__(name, cb)
        with mock.patch.object(hm, "_autostart_gatekeeper") as ensure:
            hm.register(ctx)
            hooks["on_session_start"](
                session_id="s1",
                platform="local",
                reason="new",
                telemetry_schema_version=2,
            )
            self.assertEqual(ensure.call_count, 2)
        self.assertEqual(
            ensure.call_args_list[-1], mock.call(self.state_path, "default")
        )


class PidfileDerivation(unittest.TestCase):
    """Derive dirname(state)/mobile-gatekeeper.pid to match pair.mjs."""

    def test_pidfile_lives_next_to_the_state_it_serves(self):
        state = Path("/tmp/gk-profile/mobile-pair.json")
        self.assertEqual(
            hm._daemon_pidfile(state), Path("/tmp/gk-profile/mobile-gatekeeper.pid")
        )
        with mock.patch.object(hm, "PAIR_STATE_PATH", Path("/tmp/gk-home/mobile-pair.json")):
            self.assertEqual(hm._daemon_pidfile(), Path("/tmp/gk-home/mobile-gatekeeper.pid"))

    def test_env_override_pins_the_pidfile_for_scripted_runs(self):
        with mock.patch.dict(hm.os.environ, {"HERMES_MOBILE_PIDFILE": "/tmp/pinned.pid"}):
            self.assertEqual(hm._daemon_pidfile(), Path("/tmp/pinned.pid"))
            self.assertEqual(
                hm._daemon_pidfile(Path("/other/state.json")), Path("/tmp/pinned.pid")
            )

    def test_launch_home_default_unchanged(self):
        with mock.patch.object(hm, "PAIR_STATE_PATH", Path.home() / ".hermes" / "mobile-pair.json"):
            self.assertEqual(
                hm._daemon_pidfile(), Path.home() / ".hermes" / "mobile-gatekeeper.pid"
            )


class TunnelStatusVisibility(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.state_path = Path(tmp.name) / "mobile-pair.json"
        p = mock.patch.object(hm, "PAIR_STATE_PATH", self.state_path)
        p.start()
        self.addCleanup(p.stop)
        env_patch = mock.patch.dict(hm.os.environ, {}, clear=False)
        env_patch.start()
        hm.os.environ.pop("HERMES_MOBILE_TUNNEL", None)
        self.addCleanup(env_patch.stop)

    def test_status_reports_disabled_tunnel(self):
        self.state_path.write_text('{"mobilePort": 19129, "tunnel": false}', encoding="utf-8")
        buf = io.StringIO()
        with mock.patch.object(hm, "_cli_state_path", return_value=self.state_path), \
             mock.patch.object(hm, "_find_daemon_pids", return_value=[999]), \
             mock.patch.object(hm, "_is_port_listening", return_value=True), \
             mock.patch("sys.stdout", buf):
            rc = hm._cmd_status()
        self.assertEqual(rc, 0)
        self.assertIn("tunnel:      disabled", buf.getvalue())
        self.assertIn("hermes mobile --tunnel && hermes mobile restart", buf.getvalue())

    def test_status_reports_live_tunnel_url_flags_stale_dead_and_state_drift(self):
        self.state_path.write_text('{"mobilePort": 19129, "tunnel": true}', encoding="utf-8")
        tunnel_file = self.state_path.parent / "mobile-tunnel.json"
        now_ms = int(hm.time.time() * 1000)
        tunnel_file.write_text(
            f'{{"url": "https://live-example.trycloudflare.com", "pid": 4242, "at": {now_ms}}}',
            encoding="utf-8",
        )
        buf_live = io.StringIO()
        with mock.patch.object(hm, "_cli_state_path", return_value=self.state_path), \
             mock.patch.object(hm, "_find_daemon_pids", return_value=[999]), \
             mock.patch.object(hm, "_is_port_listening", return_value=True), \
             mock.patch.object(hm, "_pid_is_cloudflared", return_value=True), \
             mock.patch("sys.stdout", buf_live):
            hm._cmd_status()
        self.assertIn("tunnel:      running (https://live-example.trycloudflare.com)", buf_live.getvalue())

        # Live tunnel while state has tunnel=false warns about next restart.
        self.state_path.write_text('{"mobilePort": 19129, "tunnel": false}', encoding="utf-8")
        buf_drift = io.StringIO()
        with mock.patch.object(hm, "_cli_state_path", return_value=self.state_path), \
             mock.patch.object(hm, "_find_daemon_pids", return_value=[999]), \
             mock.patch.object(hm, "_is_port_listening", return_value=True), \
             mock.patch.object(hm, "_pid_is_cloudflared", return_value=True), \
             mock.patch("sys.stdout", buf_drift):
            hm._cmd_status()
        self.assertIn("disabled in state, will stop on restart", buf_drift.getvalue())

        # Dead / non-cloudflared PID or stale timestamp falls back cleanly.
        self.state_path.write_text('{"mobilePort": 19129, "tunnel": true}', encoding="utf-8")
        buf_dead = io.StringIO()
        with mock.patch.object(hm, "_cli_state_path", return_value=self.state_path), \
             mock.patch.object(hm, "_find_daemon_pids", return_value=[999]), \
             mock.patch.object(hm, "_is_port_listening", return_value=True), \
             mock.patch.object(hm, "_pid_is_cloudflared", return_value=False), \
             mock.patch("sys.stdout", buf_dead):
            hm._cmd_status()
        self.assertIn("tunnel:      starting / unavailable", buf_dead.getvalue())

        stale_ms = now_ms - hm.TUNNEL_FRESHNESS_MS - 10_000
        tunnel_file.write_text(
            f'{{"url": "https://stale-example.trycloudflare.com", "pid": 4242, "at": {stale_ms}}}',
            encoding="utf-8",
        )
        buf_stale = io.StringIO()
        with mock.patch.object(hm, "_cli_state_path", return_value=self.state_path), \
             mock.patch.object(hm, "_find_daemon_pids", return_value=[999]), \
             mock.patch.object(hm, "_is_port_listening", return_value=True), \
             mock.patch.object(hm, "_pid_is_cloudflared", return_value=True), \
             mock.patch("sys.stdout", buf_stale):
            hm._cmd_status()
        self.assertIn("tunnel:      starting / unavailable", buf_stale.getvalue())

    def test_start_warns_when_loopback_bound_with_tunnel_disabled_and_clears_stop_marker(self):
        self.state_path.write_text(
            '{"host": "127.0.0.1", "mobilePort": 19129, "tunnel": false}',
            encoding="utf-8",
        )
        marker = hm._daemon_pidfile(self.state_path).with_suffix(".stopped")
        marker.write_text("stopped\n", encoding="utf-8")
        proc = mock.Mock(pid=31337)
        proc.poll.return_value = None
        buf = io.StringIO()
        with mock.patch.dict(hm.os.environ, {}, clear=False), \
             mock.patch.object(hm, "_cli_state_path", return_value=self.state_path), \
             mock.patch.object(hm, "_find_daemon_pids", return_value=[]), \
             mock.patch.object(hm, "_is_port_listening", side_effect=[False, True]), \
             mock.patch.object(hm, "_spawn_daemon_detached", return_value=proc), \
             mock.patch.object(hm.time, "sleep"), \
             mock.patch("sys.stdout", buf):
            hm.os.environ.pop("HERMES_MOBILE_TUNNEL", None)
            rc = hm._cmd_start()
        self.assertEqual(rc, 0)
        self.assertFalse(marker.exists())
        self.assertIn("tunnel is disabled", buf.getvalue().lower())
        self.assertIn("hermes mobile --tunnel && hermes mobile restart", buf.getvalue())

    def test_start_clears_stop_marker_even_when_startup_fails(self):
        self.state_path.write_text('{"mobilePort": 19129}', encoding="utf-8")
        marker = hm._daemon_pidfile(self.state_path).with_suffix(".stopped")
        marker.write_text("stopped\n", encoding="utf-8")
        proc = mock.Mock(pid=31338)
        proc.poll.return_value = 1
        err_buf = io.StringIO()
        with mock.patch.object(hm, "_cli_state_path", return_value=self.state_path), \
             mock.patch.object(hm, "_find_daemon_pids", return_value=[]), \
             mock.patch.object(hm, "_is_port_listening", return_value=False), \
             mock.patch.object(hm, "_spawn_daemon_detached", return_value=proc), \
             mock.patch.object(hm.time, "sleep"), \
             mock.patch("sys.stderr", err_buf):
            rc = hm._cmd_start()
        self.assertEqual(rc, 1)
        self.assertFalse(marker.exists())

    def test_status_distinguishes_env_disabled_tunnel_from_state(self):
        self.state_path.write_text('{"mobilePort": 19129, "tunnel": true}', encoding="utf-8")
        tunnel_file = self.state_path.parent / "mobile-tunnel.json"
        now_ms = int(hm.time.time() * 1000)
        tunnel_file.write_text(
            f'{{"url": "https://env-off.trycloudflare.com", "pid": 4242, "at": {now_ms}}}',
            encoding="utf-8",
        )
        buf = io.StringIO()
        with mock.patch.dict(hm.os.environ, {"HERMES_MOBILE_TUNNEL": "0"}, clear=False), \
             mock.patch.object(hm, "_cli_state_path", return_value=self.state_path), \
             mock.patch.object(hm, "_find_daemon_pids", return_value=[999]), \
             mock.patch.object(hm, "_is_port_listening", return_value=True), \
             mock.patch.object(hm, "_pid_is_cloudflared", return_value=True), \
             mock.patch("sys.stdout", buf):
            hm._cmd_status()
        self.assertIn("disabled in env, will stop on restart", buf.getvalue())


if __name__ == "__main__":
    unittest.main()
