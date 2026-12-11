from __future__ import annotations

import argparse
import base64
from collections.abc import Callable
import hashlib
import importlib.util
import json
import logging
import ntpath
import os
import re
import secrets
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

def _load_sibling_module(name: str):
    path = Path(__file__).resolve().parent / f"{name}.py"
    spec = importlib.util.spec_from_file_location(f"hermes_mobile_{name}", path)
    if spec is None or spec.loader is None:
        raise ImportError(f"Could not load sibling module: {path}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod

_push_crypto = _load_sibling_module("push_crypto")
_decode_push_key = _push_crypto._decode_push_key
_seal_push_payload = _push_crypto._seal_push_payload


def _hermes_home() -> Path:
    return Path(os.environ.get("HERMES_HOME", "").strip() or Path.home() / ".hermes")


PAIR_STATE_PATH = Path(
    os.environ.get("HERMES_PAIR_STATE", "").strip()
    or _hermes_home() / "mobile-pair.json"
)


def _daemon_pidfile(state_path: Path | None = None) -> Path:
    """Derive the daemon pidfile next to the pairing state it guards.

    Matches pair.mjs (`dirname(statePath)/mobile-gatekeeper.pid`) so profile-
    scoped daemons share one pidfile across platforms. HERMES_MOBILE_PIDFILE
    overrides the path for scripted runs.
    """
    pinned = os.environ.get("HERMES_MOBILE_PIDFILE", "").strip()
    if pinned:
        return Path(pinned)
    base = Path(state_path) if state_path is not None else PAIR_STATE_PATH
    return base.parent / "mobile-gatekeeper.pid"


LOOPBACK_HOST = "127.0.0.1"
DEFAULT_HERMES_PORT = 9119
DEFAULT_MOBILE_PORT = 19119
EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send"
EXPO_PUSH_TOKEN_RE = re.compile(r"^Expo(?:nent)?PushToken\[[A-Za-z0-9_-]+\]$")
SAFE_PROFILE_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
GATEWAY_STATUS_TIMEOUT_S = 1.5
EXPO_PUSH_TIMEOUT_S = 8
EXPO_PUSH_MAX_RESPONSE_BYTES = 65536
_PUSH_COPY_CACHE: dict | None = None


def _push_copy(key: str) -> dict:
    """Load localized push notification copy shared with the JS daemon."""
    global _PUSH_COPY_CACHE
    cache = _PUSH_COPY_CACHE
    if cache is None:
        copy_path = Path(__file__).resolve().parent / "lib" / "push-copy.json"
        cache = json.loads(copy_path.read_text(encoding="utf-8"))
        _PUSH_COPY_CACHE = cache
    return cache[key]


_PUSH_LOG = logging.getLogger("hermes_mobile.push")
_EXPO_ERROR_CODES = {
    "DeviceNotRegistered", "MessageTooBig", "MessageRateExceeded",
    "MismatchSenderId", "InvalidCredentials",
}
# Tokens Expo permanently rejects; keeping them consumes the 16-slot per-host
# budget and breaks delivery after a reinstall. InvalidCredentials reflects an
# app-level APNs/FCM credential issue, not a dead device token.
_EXPO_DEAD_TOKEN_CODES = {"DeviceNotRegistered", "MismatchSenderId"}

# Bridge push decision/result lines into the gatekeeper's diagnostic log so
# tunnel, claim, and push diagnostics share one log file.
# Idempotent because the hook reloads this module into the same process logger;
# the marker attribute prevents attaching duplicate file handlers.
def _install_push_log_bridge() -> None:
    try:
        if any(getattr(h, "_hm_bridge", False) for h in _PUSH_LOG.handlers):
            return

        log_path = PAIR_STATE_PATH.parent / "gatekeeper-e2e.log"
        if os.name == "nt":
            # Windows cannot rename an open log file during JS rotation; open
            # and close per record so diag-log.mjs rotation never hits EBUSY.
            class _AppendPerRecordHandler(logging.Handler):
                def emit(self, record: logging.LogRecord) -> None:
                    try:
                        log_path.parent.mkdir(parents=True, exist_ok=True)
                        msg = self.format(record) + "\n"
                        with open(log_path, "a", encoding="utf-8") as fh:
                            fh.write(msg)
                    except OSError:
                        pass

            handler: logging.Handler = _AppendPerRecordHandler()
        else:
            from logging.handlers import WatchedFileHandler

            class _Mode600WatchedFileHandler(WatchedFileHandler):
                def _open(self):
                    Path(self.baseFilename).parent.mkdir(parents=True, exist_ok=True)
                    fd = os.open(
                        self.baseFilename,
                        os.O_CREAT | os.O_WRONLY | os.O_APPEND,
                        0o600,
                    )
                    return os.fdopen(fd, self.mode, encoding=self.encoding)

            handler = _Mode600WatchedFileHandler(log_path, encoding="utf-8", delay=True)
        setattr(handler, "_hm_bridge", True)
        handler.setFormatter(logging.Formatter("%(asctime)s hermes_mobile.push %(message)s"))
        _PUSH_LOG.addHandler(handler)
    except OSError:
        pass


_install_push_log_bridge()


def _find_pair_script() -> Path | None:
    candidate = Path(__file__).resolve().parent / "pair.mjs"
    return candidate if candidate.is_file() else None


def _find_js_runner() -> str | None:
    for name in ("bun", "node"):
        found = shutil.which(name)
        if found:
            return found
    if os.name == "nt":
        candidates = [
            Path.home() / ".bun" / "bin" / "bun.exe",
            Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "nodejs" / "node.exe",
        ]
    else:
        candidates = [
            Path.home() / ".bun" / "bin" / "bun",
            Path("/opt/homebrew/bin/bun"),
            Path("/opt/homebrew/bin/node"),
            Path("/usr/local/bin/node"),
        ]
    for candidate in candidates:
        if candidate.is_file():
            return str(candidate)
    return None


def _read_state(state_path: "Path | None" = None) -> dict:
    path = Path(state_path) if state_path else PAIR_STATE_PATH
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _is_port_listening(port: int, host: str = LOOPBACK_HOST) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.5)
        return sock.connect_ex((host, port)) == 0


def _pid_alive(pid: int) -> bool:
    """Cross-platform liveness probe.

    os.kill(pid, 0) is POSIX-only; on Windows any os.kill value terminates the
    process, so the probe goes through OpenProcess there instead.
    """
    if pid <= 0:
        return False
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.windll.kernel32
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        handle = kernel32.OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION, False, pid
        )
        if not handle:
            return False
        kernel32.CloseHandle(handle)
        return True
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False


def _powershell_exe() -> str:
    return ntpath.join(
        os.environ.get("SystemRoot", r"C:\Windows"),
        r"System32\WindowsPowerShell\v1.0\powershell.exe",
    )


def _posix_pid_command(pid: int, timeout: int = 5) -> str | None:
    try:
        out = subprocess.run(
            ["ps", "-p", str(pid), "-o", "stat=,command="],
            capture_output=True,
            text=True,
            check=False,
            timeout=timeout,
        ).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None
    if not out:
        return None
    stat, _, command = out.partition(" ")
    if stat.startswith("Z"):
        return None  # zombie: alive to kill(0), dead in practice
    return command


def _daemon_pid_is_ours(pid: int) -> bool:
    """Liveness + identity: avoid signaling a reused PID or zombie
    (taskkill /F /T on Windows would kill an unrelated process tree)."""
    if not _pid_alive(pid):
        return False
    if os.name == "nt":
        try:
            script = _find_pair_script()
            runner = _find_js_runner()
            if not script or not runner:
                return False
            result = subprocess.run(
                [_powershell_exe(), "-NoProfile", "-NonInteractive", "-Command",
                 f"Get-CimInstance Win32_Process -Filter 'ProcessId = {int(pid)}' | "
                 "Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress"],
                capture_output=True, text=True, check=False, timeout=5,
            )
            identity = json.loads(result.stdout)
            if result.returncode or not isinstance(identity, dict) or identity.get("ProcessId") != pid:
                return False
            executable = identity.get("ExecutablePath")
            command = identity.get("CommandLine")
            if not isinstance(executable, str) or not isinstance(command, str):
                return False
            if ntpath.normcase(ntpath.normpath(executable)) != ntpath.normcase(ntpath.normpath(runner)):
                return False
            if ntpath.basename(executable).lower() not in ("node.exe", "bun.exe"):
                return False
            # Only the exact three-argument daemon launch is provable without its cwd.
            def quoted(value):
                escaped = re.escape(value)
                if any(char.isspace() for char in value):
                    return f'"{escaped}"'
                return f'(?:"{escaped}"|{escaped})'

            executable_arg = "(?:" + "|".join(quoted(value) for value in (
                executable, ntpath.basename(executable), ntpath.splitext(ntpath.basename(executable))[0],
            )) + ")"
            return re.fullmatch(
                executable_arg + r"[ \t]+" + quoted(str(script)) + r"[ \t]+--daemon",
                command.strip(), re.IGNORECASE,
            ) is not None
        except (OSError, ValueError, TypeError, subprocess.SubprocessError):
            return False
    if os.name != "posix":
        return False
    command = _posix_pid_command(pid, timeout=10)
    return bool(command and "pair.mjs" in command and "--daemon" in command)


def _pid_is_cloudflared(pid: int) -> bool:
    """Confirm `pid` is a live, non-zombie cloudflared process (guards PID reuse)."""
    if not _pid_alive(pid):
        return False
    if os.name == "nt":
        try:
            result = subprocess.run(
                [_powershell_exe(), "-NoProfile", "-NonInteractive", "-Command",
                 f"(Get-CimInstance Win32_Process -Filter 'ProcessId = {int(pid)}').Name"],
                capture_output=True, text=True, check=False, timeout=5,
            )
            return result.returncode == 0 and "cloudflared" in result.stdout.lower()
        except (OSError, subprocess.SubprocessError):
            return False
    if os.name != "posix":
        return False
    command = _posix_pid_command(pid, timeout=5)
    return bool(command and "cloudflared" in command.lower())


def _find_daemon_pids(state_path: Path | None = None) -> list[int]:
    # Prefer the state-scoped pidfile (cross-platform); pgrep is a POSIX fallback.
    try:
        pid = int(_daemon_pidfile(state_path).read_text(encoding="utf-8").strip())
        if _daemon_pid_is_ours(pid):
            return [pid]
    except (OSError, ValueError):
        pass
    if (
        os.name == "nt"
        or os.environ.get("HERMES_PAIR_STATE", "").strip()
        or os.environ.get("HERMES_MOBILE_PIDFILE", "").strip()
    ):
        return []
    target = Path(state_path) if state_path is not None else PAIR_STATE_PATH
    is_shared_default = (
        (target == PAIR_STATE_PATH and PAIR_STATE_PATH.parent.parent.name != "profiles")
        or (
            PAIR_STATE_PATH.parent.parent.name == "profiles"
            and target == PAIR_STATE_PATH.parent.parent.parent / "mobile-pair.json"
        )
    )
    if not is_shared_default:
        return []
    try:
        res = subprocess.run(
            ["pgrep", "-u", str(os.getuid()), "-f", "pair\\.mjs --daemon"],
            capture_output=True,
            text=True,
            check=False,
            timeout=10,
        )
        pids = []
        for line in res.stdout.splitlines():
            line = line.strip()
            if line.isdigit() and _daemon_pid_is_ours(int(line)):
                pids.append(int(line))
        return pids
    except (OSError, subprocess.SubprocessError):
        return []


def _cli_state_path() -> Path:
    """Resolve pairing state for `hermes mobile <subcmd>` CLI commands.

    When launched under `hermes -p <profile>`, HERMES_HOME points at
    `<root>/profiles/<profile>`, while pairing (`hermes mobile --profile <p>`)
    writes the shared `<root>/mobile-pair.json`.
    """
    if PAIR_STATE_PATH.is_file() or os.environ.get("HERMES_PAIR_STATE", "").strip():
        return PAIR_STATE_PATH
    parent = PAIR_STATE_PATH.parent
    if parent.parent.name == "profiles":
        shared = parent.parent.parent / "mobile-pair.json"
        if shared.is_file():
            return shared
    return PAIR_STATE_PATH


def _cmd_devices() -> int:
    data = _read_state(_cli_state_path())
    devices = data.get("trustedDevices") or []
    if not devices:
        print("No paired devices found. Run 'hermes mobile' to pair a device.")
        return 0

    print(f"{'DEVICE ID':<22} {'PUBLIC KEY':<24} {'PAIRED AT'}")
    for dev in devices:
        dev_id = str(dev.get("deviceId", "unknown"))
        pub_key = str(dev.get("devicePublicKey", ""))[:20] + "..."
        claimed_at = str(dev.get("claimedAt", "-"))
        print(f"{dev_id:<22} {pub_key:<24} {claimed_at}")
    return 0


def _write_state_atomic(data: dict, path: "Path | None" = None) -> None:
    """Write pairing state atomically via temp file + replace with 0600 permissions.

    Matches state.mjs writeStateFile so a partial write never leaves torn JSON
    that would be quarantined and reset to an empty state.
    """
    target = Path(path) if path is not None else PAIR_STATE_PATH
    temp = target.with_name(
        f".{target.name}.{os.getpid()}.{threading.get_ident()}.{secrets.token_hex(4)}.tmp"
    )
    try:
        with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as out:
            json.dump(data, out, indent=2)
        os.replace(temp, target)
    except BaseException:
        try:
            temp.unlink()
        except OSError:
            pass
        raise
    os.chmod(target, 0o600)


def _server_fingerprint(state_path: Path | None = None) -> str | None:
    """Return the host's 16-char hex SHA-256 E2E static public key fingerprint."""
    base = Path(state_path).parent if state_path is not None else PAIR_STATE_PATH.parent
    key_file = base / "e2e-key.json"
    try:
        raw = json.loads(key_file.read_text(encoding="utf-8"))
        pub_b64 = raw.get("publicKeyB64") if isinstance(raw, dict) else None
        if not isinstance(pub_b64, str) or not pub_b64.strip():
            return None
        padded = pub_b64.strip() + "=" * ((4 - len(pub_b64.strip()) % 4) % 4)
        pub_bytes = base64.urlsafe_b64decode(padded.encode("ascii"))
        if len(pub_bytes) != 32:
            return None
        return hashlib.sha256(pub_bytes).hexdigest()[:16]
    except (OSError, ValueError, TypeError):
        return None


def _normalize_push_tokens(
    entries,
    profile: str = "default",
    trusted_devices=(),
) -> list[tuple[str, str | None, str | None]]:
    """Return this profile's (token, locale, pushKey) tuples for trusted devices."""
    trusted_pairs = {
        (str(d.get("deviceId") or ""), str(d.get("profile") or "default"))
        for d in (trusted_devices or ())
        if isinstance(d, dict) and d.get("deviceId")
    }
    tokens = []
    for entry in entries or []:
        if not isinstance(entry, dict):
            continue
        entry_profile = str(entry.get("profile") or "default")
        if entry_profile != profile:
            continue
        dev_id = str(entry.get("deviceId") or "")
        if not dev_id or (dev_id, entry_profile) not in trusted_pairs:
            continue
        token = entry.get("token")
        if not (isinstance(token, str) and EXPO_PUSH_TOKEN_RE.match(token)):
            continue
        locale = entry.get("locale")
        raw_key = entry.get("pushKey")
        push_key = raw_key.strip() if isinstance(raw_key, str) and _decode_push_key(raw_key) is not None else None
        tokens.append((
            token,
            locale if isinstance(locale, str) else None,
            push_key,
        ))
    return tokens


def _state_lock(path: Path, fail_closed: bool = False) -> Callable[[], None]:
    """Advisory inter-process lock shared with the JS daemon (`<state>.lock`).

    Stale locks older than 5 s are broken; on timeout, non-critical writers
    degrade to unlocked writes, except security-relevant writes (revoke),
    which fail closed.
    """
    lock = path.with_name(path.name + ".lock")
    lock.parent.mkdir(parents=True, exist_ok=True)
    deadline = time.monotonic() + 6.5
    while True:
        try:
            fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            token = f"{os.getpid()}-{int(time.time() * 1000)}-{secrets.token_hex(4)}"
            try:
                os.write(fd, token.encode())
            except BaseException:
                try:
                    os.close(fd)
                except OSError:
                    pass
                try:
                    lock.unlink(missing_ok=True)
                except OSError:
                    pass
                raise
            os.close(fd)

            def _unlock(token=token):
                # Release only our lock: a stale lock may have been re-acquired
                # by another waiter.
                try:
                    if lock.read_text(encoding="utf-8") == token:
                        lock.unlink(missing_ok=True)
                except OSError:
                    pass

            return _unlock
        except FileExistsError:
            try:
                if time.time() - lock.stat().st_mtime > 5.0:
                    lock.unlink(missing_ok=True)
                    continue
            except FileNotFoundError:
                pass
            if time.monotonic() > deadline:
                if fail_closed:
                    raise TimeoutError("state lock unavailable; refusing to run unlocked")
                return lambda: None
            time.sleep(0.075)


def _cmd_revoke(device_id: str) -> int:
    # Fail-closed: revoke is the one security-relevant state write; an
    # unlocked RMW here could lose a revocation to a concurrent register.
    state_path = _cli_state_path()
    try:
        unlock = _state_lock(state_path, fail_closed=True)
    except TimeoutError as exc:
        print(f"Error: {exc}: retry in a moment.", file=sys.stderr)
        return 1
    try:
        return _cmd_revoke_locked(device_id, state_path)
    finally:
        unlock()


def _cmd_revoke_locked(device_id: str, state_path: "Path | None" = None) -> int:
    target = state_path or _cli_state_path()
    data = _read_state(target)
    if not target.is_file():
        print("Error: pairing state file not found.", file=sys.stderr)
        return 1
    try:
        devices = data.get("trustedDevices") or []
        filtered = [d for d in devices if d.get("deviceId") != device_id]
        if len(filtered) == len(devices):
            print(f"Error: device '{device_id}' not found.", file=sys.stderr)
            return 1
        data["trustedDevices"] = filtered
        data["pushTokens"] = [
            t for t in (data.get("pushTokens") or [])
            if not (isinstance(t, dict) and t.get("deviceId") == device_id)
        ]
        # Rotate the shared rendezvous topic and secret on revocation so the
        # revoked device can no longer decrypt future tunnel URLs or spoof
        # signed announcements on the public ntfy board.
        if data.get("rendezvousTopic") or data.get("rendezvousSecret"):
            data["rendezvousTopic"] = f"hm-{secrets.token_hex(24)}"
            data["rendezvousSecret"] = secrets.token_urlsafe(32).rstrip("=")
        _write_state_atomic(data, target)
        print(f"Revoked device {device_id}.")
        return 0
    except Exception as exc:
        print(f"Error: failed to revoke device: {exc}", file=sys.stderr)
        return 1


def _reap_tunnel_children(mobile_port: int) -> None:
    """Best-effort sweep for cloudflared processes still pointing at our port.

    The daemon reaps its own tunnel child on SIGTERM; this catches leftovers
    after a hard kill. Port-scoped so unrelated cloudflared processes stay untouched.
    """
    if os.name == "nt":
        return  # Windows: the daemon tree is killed via taskkill /T instead
    try:
        res = subprocess.run(
            ["pgrep", "-u", str(os.getuid()), "-f", "cloudflared"],
            capture_output=True,
            text=True,
            check=False,
            timeout=10,
        )
        for line in res.stdout.splitlines():
            pid = line.strip()
            if not pid.isdigit():
                continue
            out = subprocess.run(
                ["ps", "-o", "command=", "-p", pid],
                capture_output=True,
                text=True,
                check=False,
                timeout=10,
            ).stdout
            if f"--url http://{LOOPBACK_HOST}:{mobile_port}" in out:
                try:
                    os.kill(int(pid), signal.SIGTERM)
                except OSError:
                    pass
    except Exception:
        pass


def _resolve_mobile_port(data: dict) -> int:
    raw_env = os.environ.get("HERMES_MOBILE_PORT", "").strip()
    if raw_env:
        try:
            env_port = int(raw_env)
            if 1 <= env_port <= 65535:
                return env_port
        except ValueError:
            pass
    try:
        state_port = int(data.get("mobilePort") or 0)
        if 1 <= state_port <= 65535:
            return state_port
    except (TypeError, ValueError):
        pass
    return DEFAULT_MOBILE_PORT


def _cmd_stop() -> int:
    state_path = _cli_state_path()
    data = _read_state(state_path)
    mobile_port = _resolve_mobile_port(data)
    pidfile = _daemon_pidfile(state_path)
    stop_marker = pidfile.with_suffix(".stopped")
    stop_marker.parent.mkdir(parents=True, exist_ok=True)
    pids = _find_daemon_pids(state_path)
    if not pids:
        pidfile.unlink(missing_ok=True)
        stop_marker.write_text("", encoding="utf-8")  # stay down until start/pair
        _reap_tunnel_children(mobile_port)
        print("Mobile gatekeeper is not running.")
        return 0
    # Record operator intent before killing so a concurrent plugin activation
    # does not resurrect the daemon during the shutdown wait.
    stop_marker.write_text("", encoding="utf-8")  # stay down until start/pair
    killed_pids: list[int] = []
    for pid in pids:
        # Discovery and stop may straddle a PID reuse; prove ownership again.
        if not _daemon_pid_is_ours(pid):
            continue
        killed_pids.append(pid)
        if os.name == "nt":
            # Windows cannot deliver SIGTERM to an unrelated process; a force
            # tree-kill also reaps the daemon's cloudflared child.
            try:
                subprocess.run(
                    ["taskkill", "/F", "/T", "/PID", str(pid)],
                    capture_output=True,
                    check=False,
                    timeout=10,
                )
            except (OSError, subprocess.SubprocessError):
                pass
        else:
            try:
                os.kill(pid, signal.SIGTERM)
            except OSError:
                pass
    time.sleep(0.2)
    # Wait for actual death (state flush + tunnel reap can exceed a flat
    # sleep); a still-dying daemon otherwise makes _cmd_start report
    # 'already running' against the wrong process.
    def _still_running(p: int) -> bool:
        if os.name != "nt":
            try:
                os.waitpid(p, os.WNOHANG)
            except OSError:
                pass
        return _daemon_pid_is_ours(p)

    for _ in range(14):
        if not any(_still_running(p) for p in killed_pids):
            break
        time.sleep(0.2)
    still_alive = [p for p in killed_pids if _still_running(p)]
    if still_alive:
        print(
            f"Error: mobile gatekeeper did not stop (pid {', '.join(str(p) for p in still_alive)}).",
            file=sys.stderr,
        )
        return 1
    pidfile.unlink(missing_ok=True)
    _reap_tunnel_children(mobile_port)
    print(f"Stopped mobile gatekeeper (pid {', '.join(str(p) for p in pids)}).")
    return 0


def _spawn_daemon_detached(mobile_port: int, state_path: Path | None = None, notify=None) -> subprocess.Popen | None:
    """Fire the daemon and return immediately, without waiting for its bind.

    Shared by `hermes mobile start` (which then waits for the port) and the
    plugin-activation autostart (which must never block register()).
    ``state_path`` pins a named profile's pairing state (HERMES_PAIR_STATE)
    so a profile-scoped activation does not serve the launch-home state.
    """
    script = _find_pair_script()
    runner = _find_js_runner()
    if not script or not runner:
        return None
    env = os.environ.copy()
    env["HERMES_MOBILE_PORT"] = str(mobile_port)
    if state_path is not None:
        env["HERMES_PAIR_STATE"] = str(state_path)
        home = _hermes_home()
        if home.parent.name == "profiles" and home.parent.parent == Path(state_path).parent:
            env["HERMES_HOME"] = str(Path(state_path).parent)
    # Respect a persisted local/tailscale-only preference when HERMES_MOBILE_TUNNEL
    # is not explicitly overridden in the environment.
    if "HERMES_MOBILE_TUNNEL" not in env:
        state_data = _read_state(state_path)
        env["HERMES_MOBILE_TUNNEL"] = "0" if state_data.get("tunnel") is False else "1"
    if env["HERMES_MOBILE_TUNNEL"] == "1":
        cloudflared = shutil.which("cloudflared")
        if not cloudflared:
            hint = (
                "winget install Cloudflare.cloudflared"
                if os.name == "nt"
                else "brew install cloudflared (Linux: apt/dnf package or scoop)"
            )
            if notify:
                notify(
                    "warning: cloudflared not found: the public tunnel will not start "
                    f"(LAN/Tailscale pairing still works). Install with: {hint}"
                )
        else:
            # Pass the resolved binary path so Node spawn on Windows does not rely on PATHEXT.
            env.setdefault("HERMES_CLOUDFLARED_BIN", cloudflared)
    popen_kwargs: dict = {
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
        "env": env,
    }
    if os.name == "nt":
        # start_new_session is POSIX-only and raises ValueError on Windows;
        # a detached daemon there needs explicit creation flags instead.
        popen_kwargs["creationflags"] = (
            subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.DETACHED_PROCESS
        )
    else:
        popen_kwargs["start_new_session"] = True
    try:
        proc = subprocess.Popen(
            [runner, str(script), "--daemon"],
            **popen_kwargs,
        )
    except OSError:
        return None
    # Pidfile ownership belongs exclusively to pair.mjs --daemon under
    # withStateLock (wx 0o600) so concurrent spawns never clobber a live PID.
    return proc


def _cmd_start() -> int:
    state_path = _cli_state_path()
    data = _read_state(state_path)
    mobile_port = _resolve_mobile_port(data)
    bind_host = str(data.get("host") or "0.0.0.0")
    upstream_port = int(data.get("port") or DEFAULT_HERMES_PORT)
    pidfile = _daemon_pidfile(state_path)
    stop_marker = pidfile.with_suffix(".stopped")
    stop_marker.parent.mkdir(parents=True, exist_ok=True)
    pids = _find_daemon_pids(state_path)
    if pids and not _is_port_listening(mobile_port):
        # A live daemon can still be booting (it waits for the upstream API
        # for up to 20s before binding); spawning now would race the bind
        # and leave a second, doomed process behind.
        for _ in range(100):
            if _is_port_listening(mobile_port) or not any(_daemon_pid_is_ours(p) for p in pids):
                break
            time.sleep(0.25)
    live_pids = [p for p in pids if _daemon_pid_is_ours(p)]
    if live_pids and _is_port_listening(mobile_port):
        stop_marker.unlink(missing_ok=True)  # explicit start overrides an old stop
        print(f"Mobile gatekeeper is already running on port {mobile_port} (pid {live_pids[0]}).")
        return 0
    if not live_pids and _is_port_listening(mobile_port):
        print(
            f"Error: port {mobile_port} is already in use by another process.",
            file=sys.stderr,
        )
        return 1

    # Explicit start/restart clears any prior stop marker immediately so a
    # transient boot failure does not leave autostart permanently disabled.
    stop_marker.unlink(missing_ok=True)
    spawn_state = state_path if state_path != PAIR_STATE_PATH else None
    proc = _spawn_daemon_detached(mobile_port, notify=print, state_path=spawn_state)
    if proc is None:
        print("Error: runtime or pair.mjs not found or the spawn failed.", file=sys.stderr)
        return 1
    # The daemon first waits for the Hermes API server (up to 20s) so it never
    # starts forwarding to a dead upstream, then binds the gatekeeper port.
    for _ in range(140):
        time.sleep(0.25)
        # Detect early exit before checking the port so a bind failure never
        # looks like a successful startup.
        if proc.poll() is not None:
            break
        if _is_port_listening(mobile_port):
            print(f"Started mobile gatekeeper on {bind_host}:{mobile_port} -> 127.0.0.1:{upstream_port} (pid {proc.pid}).")
            env_tunnel = os.environ.get("HERMES_MOBILE_TUNNEL")
            tunnel_disabled = (
                env_tunnel != "1"
                if env_tunnel is not None
                else data.get("tunnel") is False
            )
            if tunnel_disabled and bind_host in ("127.0.0.1", "localhost", "::1"):
                print(
                    "Note: Cloudflare tunnel is disabled while bound to loopback "
                    f"({bind_host}); remote phones cannot reach it without a reverse proxy "
                    "or `hermes mobile --tunnel && hermes mobile restart`."
                )
            return 0
    # Never orphan a spawned-but-not-listening process.
    if proc.poll() is None:
        try:
            proc.terminate()
        except OSError:
            pass
    print(
        f"Error: mobile gatekeeper did not start. The Hermes API server on 127.0.0.1:{upstream_port} "
        "was not ready, so the gatekeeper refused to forward to it.\n"
        f"Start it with: hermes dashboard --no-open --port {upstream_port}",
        file=sys.stderr,
    )
    return 1


TUNNEL_FRESHNESS_MS = 15 * 60 * 1000


def _tunnel_status_line(state_path: Path, data: dict, gatekeeper_up: bool) -> str:
    env_tunnel = os.environ.get("HERMES_MOBILE_TUNNEL")
    enabled = (env_tunnel == "1") if env_tunnel is not None else (data.get("tunnel") is not False)
    if gatekeeper_up:
        tunnel_path = state_path.parent / "mobile-tunnel.json"
        try:
            info = json.loads(tunnel_path.read_text(encoding="utf-8"))
            url = info.get("url") if isinstance(info, dict) else None
            pid = info.get("pid") if isinstance(info, dict) else None
            at = info.get("at") if isinstance(info, dict) else None
            fresh = (
                isinstance(at, (int, float))
                and not isinstance(at, bool)
                and (time.time() * 1000 - float(at)) < TUNNEL_FRESHNESS_MS
            )
            if (
                fresh
                and isinstance(url, str)
                and url.startswith("https://")
                and isinstance(pid, int)
                and not isinstance(pid, bool)
                and pid > 0
                and _pid_is_cloudflared(pid)
            ):
                if not enabled:
                    reason = "disabled in env" if env_tunnel is not None else "disabled in state"
                    return f"running ({url}; {reason}, will stop on restart)"
                return f"running ({url})"
        except (OSError, ValueError):
            pass
    if not enabled:
        return "disabled (run: hermes mobile --tunnel && hermes mobile restart)"
    if not gatekeeper_up:
        return "stopped"
    return "starting / unavailable"


def _cmd_status() -> int:
    state_path = _cli_state_path()
    data = _read_state(state_path)
    mobile_port = _resolve_mobile_port(data)
    upstream_port = int(data.get("port") or DEFAULT_HERMES_PORT)
    devices = data.get("trustedDevices") or []
    pids = _find_daemon_pids(state_path)
    gatekeeper_up = bool(pids) and _is_port_listening(mobile_port)
    upstream_up = _is_port_listening(upstream_port)

    gk_state = f"running (pid {pids[0]}, port {mobile_port})" if gatekeeper_up else "stopped"
    up_state = f"running (127.0.0.1:{upstream_port})" if upstream_up else "stopped"
    tunnel_state = _tunnel_status_line(state_path, data, gatekeeper_up)

    print(f"gatekeeper:  {gk_state}")
    print(f"upstream:    {up_state}")
    print(f"tunnel:      {tunnel_state}")
    print(f"devices:     {len(devices)} paired")
    return 0


def setup_parser(parser: argparse.ArgumentParser) -> None:
    subparsers = parser.add_subparsers(dest="mobile_subcommand")

    pair_p = subparsers.add_parser("pair", help="Start service and display a one-time pairing QR code")
    pair_p.add_argument("--tunnel", action="store_true", help="Expose gatekeeper through a Cloudflare tunnel")
    pair_p.add_argument("--local", action="store_true", help="Prefer local LAN IP in QR code")
    pair_p.add_argument("--tailscale", action="store_true", help="Prefer Tailscale IP in QR code")
    pair_p.add_argument("--reset", action="store_true", help="Rotate master key and clear all paired devices")
    pair_p.add_argument("--profile", metavar="PROFILE", help="Pair into a named Hermes profile")

    subparsers.add_parser("status", help="Show mobile gatekeeper and upstream status")
    subparsers.add_parser("start", help="Start the background mobile gatekeeper")
    subparsers.add_parser("stop", help="Stop the background mobile gatekeeper")
    subparsers.add_parser("restart", help="Restart the background mobile gatekeeper")
    subparsers.add_parser("devices", help="List paired mobile devices")

    revoke_p = subparsers.add_parser("revoke", help="Revoke a paired mobile device")
    revoke_p.add_argument("device_id", metavar="DEVICE_ID", help="Device ID to revoke")

    parser.add_argument("--tunnel", action="store_true", help="Expose gatekeeper through a Cloudflare tunnel")
    parser.add_argument("--local", action="store_true", help="Prefer local LAN IP in QR code")
    parser.add_argument("--tailscale", action="store_true", help="Prefer Tailscale IP in QR code")
    parser.add_argument("--reset", action="store_true", help="Rotate master key and clear all paired devices")
    parser.add_argument("--profile", metavar="PROFILE", help=argparse.SUPPRESS)
    parser.set_defaults(func=handle_cli)


def handle_cli(args) -> int:
    sub = getattr(args, "mobile_subcommand", None)
    if sub == "devices":
        return _cmd_devices()
    if sub == "revoke":
        return _cmd_revoke(str(getattr(args, "device_id", "")).strip())
    if sub == "status":
        return _cmd_status()
    if sub == "stop":
        return _cmd_stop()
    if sub == "start":
        return _cmd_start()
    if sub == "restart":
        rc = _cmd_stop()
        return rc if rc != 0 else _cmd_start()

    script = _find_pair_script()
    runner = _find_js_runner()
    if not script or not runner:
        print("Error: pairing script (pair.mjs) or JS runtime not found.", file=sys.stderr)
        return 1

    cmd = [runner, str(script)]
    if getattr(args, "tunnel", False):
        cmd.append("--tunnel")
    if getattr(args, "local", False):
        cmd.append("--local")
    if getattr(args, "tailscale", False):
        cmd.append("--tailscale")
    if getattr(args, "reset", False):
        cmd.append("--reset")
    state_path = _cli_state_path()
    profile_arg = getattr(args, "profile", None)
    if not profile_arg and PAIR_STATE_PATH.parent.parent.name == "profiles":
        profile_arg = PAIR_STATE_PATH.parent.name
    if profile_arg:
        cmd.extend(["--profile", str(profile_arg)])

    call_env = None
    if state_path != PAIR_STATE_PATH:
        call_env = os.environ.copy()
        call_env["HERMES_PAIR_STATE"] = str(state_path)
        call_env["HERMES_HOME"] = str(state_path.parent)

    rc = subprocess.call(cmd, env=call_env) if call_env is not None else subprocess.call(cmd)
    if rc == 0:
        # Pairing implies the daemon should run; clear any prior stop marker.
        if profile_arg:
            profile_state = _safe_profile_state_path(str(profile_arg))
            if profile_state is not None:
                _daemon_pidfile(profile_state).with_suffix(".stopped").unlink(missing_ok=True)
        _daemon_pidfile(state_path).with_suffix(".stopped").unlink(missing_ok=True)
        if state_path != PAIR_STATE_PATH:
            _daemon_pidfile().with_suffix(".stopped").unlink(missing_ok=True)
    return rc


def handle_slash(raw_args: str = "", **kwargs) -> str:
    arg = (raw_args or "").strip()
    if arg == "devices":
        state_path = kwargs.get("state_path")
        profile = str(kwargs.get("profile") or "").strip()
        data = _read_state(state_path)
        devices = data.get("trustedDevices") or []
        if profile:
            devices = [
                d for d in devices
                if isinstance(d, dict) and str(d.get("profile") or "default") == profile
            ]
        if not devices:
            return "No paired mobile devices. Run `hermes mobile` in a terminal to pair."
        lines = [f"Paired devices ({len(devices)}):"]
        for d in devices:
            lines.append(f"- {d.get('deviceId')} ({d.get('claimedAt', '-')})")
        return "\n".join(lines)
    return (
        "Usage:\n"
        "  hermes mobile                Pair a device via one-time QR code\n"
        "  hermes mobile --tunnel       Pair over a Cloudflare tunnel\n"
        "  hermes mobile status         Show gatekeeper and upstream status\n"
        "  hermes mobile start/stop/restart  Manage the background gatekeeper\n"
        "  hermes mobile devices        List paired devices\n"
        "  hermes mobile revoke <id>    Revoke a paired device"
    )


def _safe_profile_state_path(profile: str) -> Path | None:
    if not isinstance(profile, str) or not SAFE_PROFILE_RE.match(profile):
        return None
    env_home = os.environ.get("HERMES_HOME", "").strip()
    env_candidate: Path | None = None
    if env_home:
        env_path = Path(env_home)
        if env_path.name == profile and env_path.parent.name == "profiles":
            env_candidate = env_path / "mobile-pair.json"
        else:
            env_candidate = env_path / "profiles" / profile / "mobile-pair.json"
        if env_candidate.exists():
            return env_candidate
    home_candidate = Path.home() / ".hermes" / "profiles" / profile / "mobile-pair.json"
    if home_candidate.exists():
        return home_candidate
    return env_candidate if env_candidate is not None else home_candidate


def _resolve_profile_state(
    profile: str | None,
    state_path: Path | None = None,
) -> Path | None:
    if state_path is not None:
        return state_path
    if isinstance(profile, str) and profile and profile not in ("default", "custom"):
        candidate = _safe_profile_state_path(profile)
        if candidate is not None and candidate.is_file():
            return candidate
        # When launched via `hermes -p <profile>`, HERMES_HOME points at
        # `<root>/profiles/<profile>` even though pairing (`hermes mobile
        # --profile <profile>`) writes the shared `<root>/mobile-pair.json`.
        if not os.environ.get("HERMES_PAIR_STATE", "").strip():
            home = _hermes_home()
            if home.parent.name == "profiles":
                shared = home.parent.parent / "mobile-pair.json"
                if shared.is_file():
                    return shared
    return None


_LOOPBACK_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _phone_connected_via_gatekeeper(
    state_path: Path | None = None,
    profile: str | None = None,
) -> bool:
    port = _resolve_mobile_port(_read_state(state_path))
    try:
        with _LOOPBACK_OPENER.open(
            f"http://{LOOPBACK_HOST}:{port}/api/gateway-status",
            timeout=GATEWAY_STATUS_TIMEOUT_S,
        ) as resp:
            data = json.loads(resp.read(EXPO_PUSH_MAX_RESPONSE_BYTES).decode("utf-8"))
            if not isinstance(data, dict):
                return False
            expected_fp = _server_fingerprint(state_path)
            observed_fp = data.get("serverFp")
            if expected_fp and observed_fp != expected_fp:
                # Another OS user or profile owns this loopback port (or omitted serverFp).
                return False
            # An open socket alone is not a liveness signal: a backgrounded
            # iOS app can leave a half-open socket behind while the user is
            # away, and Watch SSE streams count in connectedSockets without
            # appearing in e2eClients. When e2eClients is present, require an
            # active, in-channel-authed client seen within the last 60s.
            if "e2eClients" in data and isinstance(data["e2eClients"], list):
                return any(
                    isinstance(c, dict)
                    and c.get("active")
                    and c.get("authed") is True
                    and (
                        not profile
                        or not c.get("profile")
                        or c.get("profile") == profile
                    )
                    and isinstance(c.get("lastActiveMs"), (int, float))
                    and c["lastActiveMs"] < 60_000
                    for c in data["e2eClients"]
                )
            return int(data.get("connectedSockets", 0)) > 0
    except (OSError, ValueError, TypeError, urllib.error.URLError) as exc:
        _PUSH_LOG.debug("gateway-status probe failed: %s", type(exc).__name__)
        return False


def _purge_push_tokens(state_path: "Path | None", dead_tokens: list) -> None:
    """Drop tokens Expo permanently rejected (best effort, availability path)."""
    dead = {t for t in dead_tokens if t}
    if not dead:
        return
    path = Path(state_path) if state_path else PAIR_STATE_PATH
    try:
        unlock = _state_lock(path)
        try:
            data = _read_state(state_path)
            tokens = data.get("pushTokens") or []
            # Only hashable entries can be set members.
            kept = [
                t for t in tokens
                if not (isinstance(t, dict) and isinstance(t.get("token"), str) and t["token"] in dead)
            ]
            if len(kept) != len(tokens):
                data["pushTokens"] = kept
                _write_state_atomic(data, path)
        finally:
            unlock()
    except Exception as exc:
        _PUSH_LOG.warning("purge_push_tokens failed: %s", type(exc).__name__)


def _send_expo_push_background(
    title: str | dict,
    body: str | dict,
    data: dict,
    *,
    preview: str | None = None,
    encrypted_title: str | dict | None = None,
    encrypted_data_title: str | None = None,
    skip_if_connected: bool = True,
    state_path: "Path | None" = None,
    profile: str = "default",
    category_id: str | None = None,
) -> None:
    """Send push notifications via Expo. Plaintext title and body always remain
    generic localized placeholders; devices that registered a per-device
    `pushKey` receive an E2E-sealed envelope inside `data.enc` with
    `mutableContent: true` for on-device NSE decryption."""
    event = data["type"]
    ref = hashlib.sha256(str(data.get("sessionId") or "").encode()).hexdigest()[:12]

    def _pick(localized, locale):
        if isinstance(localized, dict):
            code = str(locale or "").strip().lower()[:2]
            return localized.get(code) or localized.get("en") or next(iter(localized.values()), "")
        return localized

    def _worker():
        try:
            # Run the connected-socket probe inside the worker thread so a slow
            # or unreachable gatekeeper never blocks the turn hook thread.
            if skip_if_connected and _phone_connected_via_gatekeeper(state_path, profile=profile):
                _PUSH_LOG.info("type=%s ref=%s skipped=connected", event, ref)
                return
            state = _read_state(state_path)
            trusted = state.get("trustedDevices")
            tokens = _normalize_push_tokens(
                state.get("pushTokens"),
                profile=profile,
                trusted_devices=trusted if isinstance(trusted, list) else [],
            )
            if not tokens:
                _PUSH_LOG.info("type=%s ref=%s skipped=no_recipient", event, ref)
                return
            server_fp = _server_fingerprint(state_path)
            base_data = {
                **data,
                "profile": profile,
                **({"serverFp": server_fp} if server_fp else {}),
            }
            messages = []
            for tok, locale, push_key in tokens:
                generic_title = _pick(title, locale)
                generic_body = (_pick(body, locale) or "")[:180] or "Tap to open in Hermes Connect."
                sealed = None
                if push_key and (encrypted_title or preview or encrypted_data_title):
                    real_title = _pick(encrypted_title, locale) if encrypted_title else generic_title
                    real_body = (preview.strip()[:180] if isinstance(preview, str) and preview.strip() else "") or generic_body
                    sealed = _seal_push_payload(push_key, real_title, real_body, encrypted_data_title)
                msg_data = {**base_data, "enc": sealed} if sealed else base_data
                messages.append(
                    {
                        "to": tok,
                        "title": generic_title,
                        "body": generic_body,
                        "sound": "default",
                        "channelId": "hermes-alerts",
                        **({"mutableContent": True} if sealed else {}),
                        # iOS maps a top-level categoryId to the app's registered
                        # UNNotificationCategory; without it the lock-screen
                        # Deny action does not appear (defined in the app as
                        # APPROVAL_CATEGORY_ID; Expo ignores this on Android).
                        **({"categoryId": category_id} if category_id else {}),
                        "data": msg_data,
                    }
                )
            req = urllib.request.Request(
                EXPO_PUSH_URL,
                data=json.dumps(messages).encode("utf-8"),
                headers={
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                },
                method="POST",
            )
            _PUSH_LOG.info("type=%s ref=%s attempt=%d", event, ref, len(messages))
            with urllib.request.urlopen(req, timeout=EXPO_PUSH_TIMEOUT_S) as response:
                result = json.loads(response.read(EXPO_PUSH_MAX_RESPONSE_BYTES))
            tickets = result.get("data") if isinstance(result, dict) else None
            if not isinstance(tickets, list) or len(tickets) != len(messages):
                _PUSH_LOG.warning("type=%s ref=%s invalid_ticket_response", event, ref)
                return
            accepted = 0
            errors = set()
            dead_tokens = []
            for i, ticket in enumerate(tickets):
                if isinstance(ticket, dict) and ticket.get("status") == "ok":
                    accepted += 1
                    continue
                details = ticket.get("details") if isinstance(ticket, dict) else None
                code = details.get("error") if isinstance(details, dict) else None
                code = code if isinstance(code, str) and code in _EXPO_ERROR_CODES else "unknown"
                errors.add(code)
                if code in _EXPO_DEAD_TOKEN_CODES:
                    dead_tokens.append(str(messages[i].get("to") or ""))
            report = _PUSH_LOG.warning if errors else _PUSH_LOG.info
            report("type=%s ref=%s accepted=%d rejected=%d codes=%s",
                   event, ref, accepted, len(tickets) - accepted, ",".join(sorted(errors)) or "-")
            if dead_tokens:
                _PUSH_LOG.info("type=%s ref=%s pruning %d dead token(s)", event, ref, len(dead_tokens))
                _purge_push_tokens(state_path, dead_tokens)
        except urllib.error.HTTPError as exc:
            _PUSH_LOG.warning("type=%s ref=%s http_status=%d", event, ref, exc.code)
        except Exception as exc:
            _PUSH_LOG.warning("type=%s ref=%s send_failed=%s", event, ref, type(exc).__name__)

    threading.Thread(target=_worker, daemon=True).start()


def _cron_profile_home(state_path: Path | None, profile: str = "default") -> Path | None:
    base = Path(state_path).parent if state_path is not None else PAIR_STATE_PATH.parent
    clean_profile = str(profile or "default").strip() or "default"
    if clean_profile == "default":
        return base
    if not SAFE_PROFILE_RE.match(clean_profile):
        return None
    if not (base.name == clean_profile and base.parent.name == "profiles"):
        return base / "profiles" / clean_profile
    return base


def _resolve_cron_job_name(
    task_id: str,
    state_path: Path | None,
    profile: str = "default",
) -> str | None:
    """Resolve the cron job display name from `task_id='cron:<job_id>:<exec_id>'`."""
    if not task_id.startswith("cron:"):
        return None
    parts = task_id.split(":", 2)
    job_id = parts[1].strip() if len(parts) >= 2 else ""
    if not job_id:
        return None
    home = _cron_profile_home(state_path, profile)
    if home is None:
        return None
    jobs_path = home / "cron" / "jobs.json"
    try:
        payload = json.loads(jobs_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    jobs = payload.get("jobs") if isinstance(payload, dict) else None
    if not isinstance(jobs, list):
        return None
    for job in jobs:
        if isinstance(job, dict) and str(job.get("id") or "") == job_id:
            name = " ".join(str(job.get("name") or "").split())[:60].strip()
            return name or None
    return None


def _is_silent_cron_session(
    session_id: str,
    state_path: Path | None,
    profile: str = "default",
) -> bool:
    """Return True when the cron session's latest assistant reply is `[SILENT]` or `NO_REPLY`."""
    if not session_id:
        return False
    home = _cron_profile_home(state_path, profile)
    if home is None:
        return False
    db_path = home / "state.db"
    if not db_path.is_file():
        return False
    try:
        conn = sqlite3.connect(f"{db_path.resolve().as_uri()}?mode=ro", uri=True, timeout=1.0)
        try:
            row = conn.execute(
                "SELECT content FROM messages WHERE session_id = ? AND role = 'assistant' "
                "ORDER BY id DESC LIMIT 1",
                (session_id,),
            ).fetchone()
        finally:
            conn.close()
    except (sqlite3.Error, OSError):
        return False
    if not row or not isinstance(row[0], str):
        return False
    return row[0].strip().upper() in ("[SILENT]", "NO_REPLY")


def _on_session_end(
    state_path: "Path | None" = None,
    session_id: str = "",
    platform: str = "",
    completed: bool = True,
    failed: bool = False,
    interrupted: bool = False,
    profile: str = "default",
    **_kwargs,
) -> None:
    # Core contract (agent/turn_finalizer.py): kwargs include session_id,
    # task_id, turn_id, completed, failed, interrupted, turn_exit_reason,
    # model, platform. Cron runs arrive with platform="cron" and
    # task_id="cron:<job_id>:<exec_id>" before scheduler sets sessions.title.
    if interrupted or failed or not completed:
        return
    sid = str(session_id or "")
    is_cron = str(platform or "") == "cron" or sid.startswith("cron_")
    if not is_cron:
        # Regular turns are pushed by the ~/.hermes/hooks/mobile-notify
        # agent:end hook so gateway DM turns and CLI turns share one path.
        return
    if _is_silent_cron_session(sid, state_path, profile=profile):
        return
    copy = _push_copy("cron_done")
    job_name = _resolve_cron_job_name(str(_kwargs.get("task_id") or ""), state_path, profile=profile)
    encrypted_title = (
        {loc: f"{text} · {job_name}" for loc, text in copy["title"].items()}
        if job_name
        else None
    )
    _send_expo_push_background(
        state_path=state_path,
        profile=profile,
        skip_if_connected=False,
        title=copy["title"],
        body=copy["body"],
        encrypted_title=encrypted_title,
        encrypted_data_title=job_name,
        data={"type": "cron_session", "sessionId": sid, "title": "Cron"},
    )


def _canonical_session_id(session_id: str = "", session_key: str = "") -> str:
    sid = str(session_id or "")
    if sid:
        return sid
    skey = str(session_key or "")
    if ":dm:" in skey:
        return skey.rsplit(":dm:", 1)[-1]
    return skey


def notify_turn_complete(
    session_id: str = "",
    preview: str | None = None,
    profile: str | None = None,
    *,
    chat_id: str = "",
    session_key: str = "",
    state_path: Path | None = None,
) -> None:
    """Send a turn-complete push notification for a regular (non-cron) turn."""
    resolved_profile = str(profile or "default").strip() or "default"
    resolved_state_path = _resolve_profile_state(resolved_profile, state_path)
    target_sid = (
        chat_id
        if isinstance(chat_id, str) and chat_id.startswith("local-")
        else _canonical_session_id(str(session_id or ""), str(session_key or ""))
    )
    copy = _push_copy("reply_ready")
    clean_preview = str(preview or "").strip()[:180] or None
    _send_expo_push_background(
        state_path=resolved_state_path,
        profile=resolved_profile,
        title=copy["title"],
        body=copy["body"],
        preview=clean_preview,
        data={"type": "session", "sessionId": target_sid, "title": "Hermes"},
    )


def _approval_pending_key(command: str = "", session_key: str = "", state_path=None, profile: str = "default") -> str:
    scope = json.dumps([str(state_path or PAIR_STATE_PATH), profile, session_key, command])
    return hashlib.sha1(scope.encode("utf-8")).hexdigest()[:16]


_APPROVAL_LOCK = threading.Lock()
_APPROVAL_PENDING: dict[str, object] = {}
_APPROVAL_FIRED_AT: dict[str, float] = {}


# Mirrors the app's APPROVAL_CATEGORY_ID (mobile/src/core/notifications.ts):
# the lock-screen Deny action only renders when the push carries this.
_APPROVAL_CATEGORY_ID = "HERMES_COMMAND_APPROVAL"


def _fire_approval_push(
    key: str,
    cmd_preview: str,
    session_key: str,
    state_path=None,
    profile: str = "default",
    *,
    expected_timer: object | None = None,
) -> None:
    with _APPROVAL_LOCK:
        if expected_timer is not None:
            if _APPROVAL_PENDING.get(key) is not expected_timer:
                return
        _APPROVAL_PENDING.pop(key, None)
        now = time.monotonic()
        last_fired = _APPROVAL_FIRED_AT.get(key)
        if last_fired is not None and now - last_fired < 5.0:
            return
        _APPROVAL_FIRED_AT[key] = now
        if len(_APPROVAL_FIRED_AT) > 256:
            horizon = now - 3_600.0
            stale = [k for k, at in _APPROVAL_FIRED_AT.items() if at < horizon and k not in _APPROVAL_PENDING]
            for k in stale:
                _APPROVAL_FIRED_AT.pop(k, None)
    copy = _push_copy("approval_needed")
    _send_expo_push_background(
        state_path=state_path,
        profile=profile,
        skip_if_connected=False,
        title=copy["title"],
        body=copy["body"],
        preview=cmd_preview,
        category_id=_APPROVAL_CATEGORY_ID,
        data={"type": "approval", "sessionId": session_key, "title": "Approval Required"},
    )


def _on_approval_request(
    state_path: Path | None = None,
    command: str = "",
    description: str = "",
    session_id: str = "",
    session_key: str = "",
    surface: str = "",
    coalesced: bool = False,
    profile: str = "default",
    **_kwargs,
) -> None:
    # Smart approval runs an auxiliary LLM check before any human prompt exists;
    # if it escalates to a human, pre_approval_request fires again on the real
    # prompt surface ('gateway', 'cli', or 'transport:...'). Coalesced followers
    # piggyback on an already-published prompt and need no second push.
    if surface == "smart" or coalesced:
        return
    target_sid = _canonical_session_id(session_id, session_key)
    cmd_preview = (description or command or "Command requires approval").strip()
    key = _approval_pending_key(command, target_sid, state_path, profile)

    if surface.startswith("transport:"):
        with _APPROVAL_LOCK:
            pending = _APPROVAL_PENDING.pop(key, None)
        if pending is not None:
            pending.cancel()
        _fire_approval_push(key, cmd_preview, target_sid, state_path=state_path, profile=profile)
        return

    timer_holder: list[threading.Timer] = []

    def _run_timer() -> None:
        _fire_approval_push(
            key,
            cmd_preview,
            target_sid,
            state_path=state_path,
            profile=profile,
            expected_timer=timer_holder[0] if timer_holder else None,
        )

    timer = threading.Timer(3.0, _run_timer)
    timer_holder.append(timer)
    timer.daemon = True
    with _APPROVAL_LOCK:
        existing = _APPROVAL_PENDING.get(key)
        _APPROVAL_PENDING[key] = timer
    if existing is not None:
        existing.cancel()
    timer.start()


def _on_post_approval_response(
    state_path: "Path | None" = None,
    command: str = "",
    session_id: str = "",
    session_key: str = "",
    profile: str = "default",
    **_kwargs,
) -> None:
    target_sid = _canonical_session_id(session_id, session_key)
    key = _approval_pending_key(command, target_sid, state_path, profile)
    with _APPROVAL_LOCK:
        pending = _APPROVAL_PENDING.pop(key, None)
    if pending is not None:
        pending.cancel()


def _on_human_input_request(
    state_path: "Path | None" = None,
    kind: str = "",
    question: str = "",
    prompt: str = "",
    session_id: str = "",
    session_key: str = "",
    profile: str = "default",
    **_kwargs,
) -> None:
    # Command approvals already push through _on_approval_request with lock-screen actions.
    if kind == "approval":
        return
    target_sid = _canonical_session_id(session_id, session_key)
    q = (question or prompt or "").strip()[:180]
    copy = _push_copy("question_needed")
    _send_expo_push_background(
        state_path=state_path,
        profile=profile,
        skip_if_connected=False,
        title=copy["title"],
        body=copy["body"],
        preview=q or None,
        data={"type": "session", "sessionId": target_sid, "title": "Reply Requested"},
    )


def _hook_state_path_for_ctx(ctx) -> Path:
    """Profile-scoped pairing state for hook registrations.

    A named profile keeps its own ``.hermes`` under ``profiles/<name>``; the
    default and custom profiles use the launch home. Falls back to the
    module-level env resolution when the ctx carries no profile name.
    """
    profile = getattr(ctx, "profile_name", None)
    return _resolve_profile_state(profile) or PAIR_STATE_PATH


def _autostart_gatekeeper(state_path: Path | None = None, profile: str | None = None) -> bool:
    """Start the gatekeeper daemon when paired and not explicitly stopped."""
    try:
        if os.environ.get("HERMES_MOBILE_NO_AUTOSTART"):
            return False
        state_path = _resolve_profile_state(profile, state_path)
        stop_marker = _daemon_pidfile(state_path).with_suffix(".stopped")
        if stop_marker.exists():
            return False
        data = _read_state(state_path)
        if not (data.get("trustedDevices") or []):
            return False
        if _find_daemon_pids(state_path):
            return False
        if stop_marker.exists():
            return False
        mobile_port = _resolve_mobile_port(data)
        spawn_state = (
            state_path
            if state_path is not None and Path(state_path) != PAIR_STATE_PATH
            else None
        )
        return _spawn_daemon_detached(mobile_port, state_path=spawn_state) is not None
    except Exception as exc:
        _PUSH_LOG.debug("autostart_gatekeeper failed: %s", type(exc).__name__)
        return False


def _on_session_start(*_args, state_path: Path | None = None, profile: str | None = None, **_kwargs) -> None:
    _autostart_gatekeeper(state_path, profile)


def register(ctx) -> None:
    ctx.register_cli_command(
        name="mobile",
        help="Pair and manage Hermes Connect companion devices",
        setup_fn=setup_parser,
        handler_fn=handle_cli,
        description="Manage the Hermes Connect gatekeeper service and paired mobile devices.",
    )
    # Bind each hook and slash registration to the profile owning this ctx rather
    # than relying on module-level launch env in multi-profile processes.
    hook_state_path = _hook_state_path_for_ctx(ctx)
    hook_profile = getattr(ctx, "profile_name", None) or "default"

    def _bound_slash(raw_args: str = "", **kwargs) -> str:
        kwargs.setdefault("state_path", hook_state_path)
        kwargs.setdefault("profile", hook_profile)
        return handle_slash(raw_args, **kwargs)

    ctx.register_command(
        "mobile",
        _bound_slash,
        description="Show Hermes Connect status or list paired devices",
        args_hint="[devices]",
    )

    def _bind(fn):
        def wrapped(*args, **kwargs):
            kwargs["state_path"] = hook_state_path
            kwargs["profile"] = hook_profile
            return fn(*args, **kwargs)

        return wrapped

    ctx.register_hook("on_session_end", _bind(_on_session_end))
    ctx.register_hook("pre_approval_request", _bind(_on_approval_request))
    ctx.register_hook("post_approval_response", _bind(_on_post_approval_response))
    ctx.register_hook("on_human_input_request", _bind(_on_human_input_request))
    ctx.register_hook("on_session_start", _bind(_on_session_start))
    _autostart_gatekeeper(hook_state_path, hook_profile)
