"""Send a push notification on agent:end when no mobile client is connected.

Registered under ~/.hermes/hooks so gateway DM turns and CLI turns share a
single notification path; cron turns remain handled by the plugin hook.
"""

from __future__ import annotations

import importlib.util
import logging
import os
import sys
import threading
from pathlib import Path

_LOG = logging.getLogger("hermes_mobile.hook")
_LOAD_LOCK = threading.Lock()


def _hermes_home() -> Path:
    try:
        from hermes_constants import get_hermes_home  # type: ignore

        active = get_hermes_home()
        if active:
            return Path(active)
    except Exception:
        pass
    return Path(os.environ.get("HERMES_HOME", "").strip() or Path.home() / ".hermes")


def _resolve_plugin_file() -> Path:
    candidates: list[Path] = []
    home = _hermes_home()
    candidates.append(home / "plugins" / "hermes-mobile" / "__init__.py")
    if home.parent.name == "profiles":
        candidates.append(home.parent.parent / "plugins" / "hermes-mobile" / "__init__.py")
    env_home = Path(os.environ.get("HERMES_HOME", "").strip() or Path.home() / ".hermes")
    candidates.append(env_home / "plugins" / "hermes-mobile" / "__init__.py")
    if env_home.parent.name == "profiles":
        candidates.append(env_home.parent.parent / "plugins" / "hermes-mobile" / "__init__.py")
    candidates.append(Path.home() / ".hermes" / "plugins" / "hermes-mobile" / "__init__.py")
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return candidates[0]


_PLUGIN_FILE = _resolve_plugin_file()
_MODULE_NAME = "hm_push_hook"


def _load_push_module():
    """Load the plugin once and reuse it until the plugin, crypto, or copy file changes."""
    with _LOAD_LOCK:
        plugin_file = _PLUGIN_FILE if _PLUGIN_FILE.is_file() else _resolve_plugin_file()
        crypto_file = plugin_file.parent / "push_crypto.py"
        copy_file = plugin_file.parent / "lib" / "push-copy.json"
        mtime = (
            plugin_file.stat().st_mtime_ns,
            crypto_file.stat().st_mtime_ns if crypto_file.is_file() else 0,
            copy_file.stat().st_mtime_ns if copy_file.is_file() else 0,
        )
        cached = sys.modules.get(_MODULE_NAME)
        if (
            cached is not None
            and getattr(cached, "_hm_hook_mtime", None) == mtime
            and getattr(cached, "_hm_hook_path", None) == str(plugin_file)
        ):
            return cached
        spec = importlib.util.spec_from_file_location(_MODULE_NAME, plugin_file)
        if spec is None or spec.loader is None:
            raise ImportError(f"Could not load plugin module: {plugin_file}")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        setattr(module, "_hm_hook_mtime", mtime)
        setattr(module, "_hm_hook_path", str(plugin_file))
        sys.modules[_MODULE_NAME] = module
        return module


def _resolve_profile(context: dict) -> str:
    raw = str(context.get("profile") or "").strip()
    if raw:
        return raw
    home = _hermes_home()
    if home.parent.name == "profiles" and home.name:
        return home.name
    env_profile = os.environ.get("HERMES_PROFILE", "").strip()
    if env_profile:
        return env_profile
    try:
        from hermes_cli.profiles import get_active_profile_name  # type: ignore

        active_profile = str(get_active_profile_name() or "").strip()
        if active_profile and active_profile != "custom":
            return active_profile
    except Exception:
        pass
    return "default"


def handle(event_type: str, context: dict):
    try:
        if event_type != "agent:end" or not isinstance(context, dict):
            return
        raw_sid = str(context.get("session_id") or "")
        chat_id = str(context.get("chat_id") or "")
        platform = str(context.get("platform") or "")
        # Cron turns push via the plugin's on_session_end hook; subagents are internal.
        if platform in ("cron", "subagent") or raw_sid.startswith(("cron_", "subagent")):
            return
        response = str(context.get("response") or "").strip()
        if not response or response.upper() in ("[SILENT]", "NO_REPLY"):
            # Failed, interrupted, or silent background turns stay silent.
            return
        profile = _resolve_profile(context)
        hm = _load_push_module()
        hm.notify_turn_complete(
            session_id=raw_sid,
            preview=response[:180] or None,
            profile=profile,
            chat_id=chat_id,
            session_key=str(context.get("session_key") or ""),
        )
    except Exception as exc:
        # Observer rule: a hook failure must never break the turn path or leak content.
        _LOG.warning("mobile-notify hook failed: %s", type(exc).__name__)
