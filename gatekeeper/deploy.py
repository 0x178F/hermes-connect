#!/usr/bin/env python3
"""Cross-platform installer for the hermes-mobile host plugin.

Usage:
    python3 gatekeeper/deploy.py
    py -3 gatekeeper\\deploy.py   (Windows)
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import py_compile
import secrets
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

SRC = Path(__file__).resolve().parent
HERMES_HOME = Path(
    os.environ.get("HERMES_HOME", "").strip() or Path.home() / ".hermes"
)
DST = HERMES_HOME / "plugins" / "hermes-mobile"
HOOKS_DST = HERMES_HOME / "hooks" / "mobile-notify"
MANIFEST_NAME = ".deploy-manifest.json"
DAEMON_RESTART_COMMAND = "hermes mobile restart"
GATEWAY_RESTART_COMMAND = "hermes gateway restart"

FILES = ("plugin.yaml", "__init__.py", "push_crypto.py", "pair.mjs")
HOOK_FILES = ("HOOK.yaml", "handler.py")
LIB_GLOBS = ("*.mjs", "*.json")


def _js_runner() -> str | None:
    for name in ("bun", "node"):
        found = shutil.which(name)
        if found:
            return found
    home = Path.home()
    candidates = [
        home / ".bun" / "bin" / ("bun.exe" if os.name == "nt" else "bun"),
        Path("/opt/homebrew/bin/bun"),
        Path("/opt/homebrew/bin/node"),
        Path("/usr/local/bin/node"),
    ]
    if os.name == "nt":
        for root in (os.environ.get("ProgramFiles"), os.environ.get("LOCALAPPDATA")):
            if root:
                candidates.append(Path(root) / "nodejs" / "node.exe")
    for candidate in candidates:
        if candidate.is_file():
            return str(candidate)
    return None


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _display_path(target: Path) -> str:
    try:
        rel = target.resolve().relative_to(Path.home().resolve())
        return f"~/{rel.as_posix()}"
    except ValueError:
        return str(target)


def _iter_deploy_sources(src: Path = SRC) -> list[tuple[str, Path]]:
    items: list[tuple[str, Path]] = [(name, src / name) for name in FILES]
    for pattern in LIB_GLOBS:
        for item in sorted((src / "lib").glob(pattern)):
            items.append((f"lib/{item.name}", item))
    hook_src = src / "hooks" / "mobile-notify"
    if all((hook_src / f).is_file() for f in HOOK_FILES):
        for hook_file in HOOK_FILES:
            items.append((f"hooks/mobile-notify/{hook_file}", hook_src / hook_file))
    return items


def build_manifest(src: Path = SRC) -> dict[str, str]:
    """Return a logical-path -> sha256 map for every deployed file."""
    return {rel: _sha256(path) for rel, path in _iter_deploy_sources(src)}


def load_manifest(dst: Path = DST) -> dict[str, str] | None:
    """Load the previous deploy manifest, or None on first install."""
    try:
        data = json.loads((dst / MANIFEST_NAME).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def save_manifest(dst: Path, manifest: dict[str, str]) -> None:
    target = dst / MANIFEST_NAME
    temp = dst / f".{MANIFEST_NAME}.{os.getpid()}.{secrets.token_hex(4)}.tmp"
    try:
        temp.write_text(
            json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8"
        )
        os.replace(temp, target)
    except BaseException:
        temp.unlink(missing_ok=True)
        raise


def diff_manifests(old: dict | None, new: dict) -> dict[str, list[str]]:
    """Diff two manifests into sorted changed, added, and removed lists."""
    old = old or {}
    return {
        "changed": sorted(k for k in old.keys() & new.keys() if old[k] != new[k]),
        "added": sorted(new.keys() - old.keys()),
        "removed": sorted(old.keys() - new.keys()),
    }


def restart_plan(diff: dict) -> list[str]:
    """Return restart commands implied by a manifest diff."""
    files = sorted(
        {*diff.get("changed", ()), *diff.get("added", ()), *diff.get("removed", ())}
    )
    commands: list[str] = []
    if any(f == "pair.mjs" or f.startswith("lib/") for f in files):
        commands.append(DAEMON_RESTART_COMMAND)
    if any(
        f in ("__init__.py", "push_crypto.py", "plugin.yaml", "lib/push-copy.json")
        or f.startswith("hooks/")
        for f in files
    ):
        commands.append(GATEWAY_RESTART_COMMAND)
    return commands


def _prune_stale_lib_files(src: Path, dst: Path) -> list[str]:
    removed: list[str] = []
    for pattern in LIB_GLOBS:
        keep = {item.name for item in (src / "lib").glob(pattern)}
        for deployed in sorted((dst / "lib").glob(pattern)):
            if deployed.name not in keep:
                deployed.unlink()
                removed.append(f"lib/{deployed.name}")
    return removed


def _prune_stale_artifacts(
    dst: Path,
    prev_manifest: dict[str, str] | None,
    new_manifest: dict[str, str],
) -> list[str]:
    """Remove manifest-tracked files that are no longer part of the install."""
    removed: list[str] = []
    if not prev_manifest:
        return removed
    dst_root = dst.resolve()
    for rel in sorted(prev_manifest.keys() - new_manifest.keys()):
        if rel.startswith(("lib/", "hooks/")):
            continue
        raw_target = dst / rel
        if raw_target.is_symlink():
            continue
        target = raw_target.resolve()
        if target.parent != dst_root and dst_root not in target.parents:
            continue
        if target.is_file():
            try:
                target.unlink()
                removed.append(rel)
            except OSError as exc:
                print(f"warning: could not remove stale {rel}: {exc}", file=sys.stderr)
    return removed


def _verify_js_syntax(dst: Path) -> int:
    runner = _js_runner()
    if not runner:
        print("warning: bun/node not found; skipping JS syntax check", file=sys.stderr)
        return 0
    is_bun = Path(runner).name.lower().startswith("bun")
    check = [runner, "build", "--target=bun"] if is_bun else [runner, "--check"]
    try:
        with tempfile.TemporaryDirectory(prefix="hermes-mobile-deploy-") as tmp:
            for mjs in [dst / "pair.mjs", *sorted((dst / "lib").glob("*.mjs"))]:
                args = [*check, str(mjs), *(["--outdir", tmp] if is_bun else [])]
                subprocess.run(
                    args, capture_output=True, text=True, check=True, timeout=30
                )
    except subprocess.CalledProcessError as exc:
        detail = (exc.stderr or exc.stdout or "").strip()
        print(f"error: JS syntax check failed:\n{detail}", file=sys.stderr)
        return 1
    except (OSError, subprocess.TimeoutExpired) as exc:
        print(f"warning: JS syntax check skipped ({exc})", file=sys.stderr)
    return 0


def _is_missing_or_empty_dir(target: Path) -> bool | None:
    if not target.exists():
        return True
    try:
        return not any(target.iterdir())
    except OSError:
        return None


def _is_owned_plugin_dir(dst: Path) -> bool:
    empty = _is_missing_or_empty_dir(dst)
    if empty is True:
        return True
    if empty is None:
        return False
    if (dst / MANIFEST_NAME).is_file():
        return True
    if (dst / "pair.mjs").is_file() and (dst / "lib" / "e2e-proxy.mjs").is_file():
        return True
    plugin_yaml = dst / "plugin.yaml"
    if plugin_yaml.is_file():
        try:
            text = plugin_yaml.read_text(encoding="utf-8", errors="ignore")
            return any(
                marker in text
                for marker in ("name: hermes-mobile", "Hermes Connect", "hermes-connect")
            )
        except OSError:
            return False
    return False


def _is_owned_hook_dir(hooks_dst: Path) -> bool:
    if hooks_dst.is_symlink():
        return False
    empty = _is_missing_or_empty_dir(hooks_dst)
    if empty is True:
        return True
    if empty is None:
        return False
    hook_yaml = hooks_dst / "HOOK.yaml"
    if hook_yaml.is_file():
        try:
            text = hook_yaml.read_text(encoding="utf-8", errors="ignore")
            return "hermes-mobile" in text
        except OSError:
            return False
    return False


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="deploy.py",
        description="Install or update the hermes-mobile host plugin and hook.",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Overwrite an existing directory not recognized as Hermes Connect.",
    )
    parser.add_argument(
        "--no-next",
        action="store_true",
        help="Suppress follow-up restart instructions.",
    )
    parsed = parser.parse_args(argv)
    force = parsed.force
    no_next = parsed.no_next
    if not force:
        if not _is_owned_plugin_dir(DST):
            print(
                f"error: {DST} already contains another plugin not managed by Hermes Connect. "
                "Re-run with --force only if you intend to replace it.",
                file=sys.stderr,
            )
            return 1
        if not _is_owned_hook_dir(HOOKS_DST):
            print(
                f"error: {HOOKS_DST} already contains another hook not managed by Hermes Connect. "
                "Re-run with --force only if you intend to replace it.",
                file=sys.stderr,
            )
            return 1
    prev_manifest = load_manifest(DST)

    # Validate sources before touching the live plugin directory so a syntax
    # error can never leave a half-deployed broken plugin behind.
    py_sources = [SRC / "__init__.py", SRC / "push_crypto.py"]
    hook_src = SRC / "hooks" / "mobile-notify" / "handler.py"
    if hook_src.is_file():
        py_sources.append(hook_src)
    with tempfile.TemporaryDirectory(prefix="hermes-deploy-check-") as check_dir:
        for idx, py_src in enumerate(py_sources):
            try:
                py_compile.compile(
                    str(py_src),
                    cfile=str(Path(check_dir) / f"check_{idx}.pyc"),
                    doraise=True,
                )
            except py_compile.PyCompileError as exc:
                print(f"error: {py_src.name} failed to compile:\n{exc}", file=sys.stderr)
                return 1
    if _verify_js_syntax(SRC) != 0:
        return 1

    installed_count = 0
    try:
        (DST / "lib").mkdir(parents=True, exist_ok=True)
        profile_hook_dirs: list[Path] = []
        profiles_root = HERMES_HOME / "profiles"
        if profiles_root.is_dir() and not profiles_root.is_symlink():
            for entry in sorted(profiles_root.iterdir()):
                if entry.is_symlink() or not entry.is_dir() or entry.name.startswith("."):
                    continue
                hooks_parent = entry / "hooks"
                if hooks_parent.is_symlink():
                    continue
                target = hooks_parent / "mobile-notify"
                if target.is_symlink():
                    continue
                if force or _is_owned_hook_dir(target):
                    profile_hook_dirs.append(target)

        profile_hooks_updated = False
        for rel, src in _iter_deploy_sources(SRC):
            if not src.is_file():
                print(f"error: missing source file: {src}", file=sys.stderr)
                return 1
            if rel.startswith("hooks/mobile-notify/"):
                src_digest = _sha256(src)
                for hook_dir in (HOOKS_DST, *profile_hook_dirs):
                    hook_dir.mkdir(parents=True, exist_ok=True)
                    dest_file = hook_dir / src.name
                    if hook_dir != HOOKS_DST and (
                        not dest_file.is_file() or _sha256(dest_file) != src_digest
                    ):
                        profile_hooks_updated = True
                    shutil.copy2(src, dest_file)
            else:
                shutil.copy2(src, DST / rel)
            installed_count += 1

        for cache in (
            DST / "__pycache__",
            DST / "lib" / "__pycache__",
            HOOKS_DST / "__pycache__",
            *(hook_dir / "__pycache__" for hook_dir in profile_hook_dirs),
        ):
            shutil.rmtree(cache, ignore_errors=True)

        new_manifest = build_manifest(SRC)
        pruned = _prune_stale_lib_files(SRC, DST) + _prune_stale_artifacts(
            DST, prev_manifest, new_manifest
        )
        diff = diff_manifests(prev_manifest, new_manifest)
        if profile_hooks_updated and "hooks/mobile-notify/handler.py" not in diff["changed"] and "hooks/mobile-notify/handler.py" not in diff["added"]:
            diff["changed"] = sorted({*diff["changed"], "hooks/mobile-notify/handler.py"})
        if pruned:
            diff["removed"] = sorted({*diff["removed"], *pruned})
        save_manifest(DST, new_manifest)
    except OSError as exc:
        print(f"error: failed to write to {DST}: {exc}", file=sys.stderr)
        return 1

    target_label = _display_path(DST)
    touched = sorted({*diff["changed"], *diff["added"], *diff["removed"]})

    if prev_manifest is not None and not touched:
        print(f"hermes-mobile is up to date ({target_label})")
        return 0

    print(f"Installed hermes-mobile -> {target_label} ({installed_count} files)")
    if prev_manifest is not None and touched:
        print(f"Updated: {', '.join(touched)}")

    commands = restart_plan(diff)
    if no_next:
        return 0

    if prev_manifest is None:
        print("\nNext:")
        print("  hermes plugins enable hermes-mobile")
        print("  hermes mobile")
    elif commands:
        print("\nNext:")
        for command in commands:
            print(f"  {command}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
