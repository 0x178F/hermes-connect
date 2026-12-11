#!/usr/bin/env bash
set -euo pipefail

REF="${HERMES_CONNECT_REF:-main}"
if [[ ! "$REF" =~ ^[A-Za-z0-9._/-]+$ ]] || [[ "$REF" == *".."* ]]; then
  echo "error: invalid HERMES_CONNECT_REF: ${REF}" >&2
  exit 1
fi
if [[ "$REF" =~ ^[0-9a-fA-F]{40}$ ]]; then
  REPO_TARBALL="https://github.com/0x178F/hermes-connect/archive/${REF}.tar.gz"
elif [[ "$REF" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9._-]+)?$ ]]; then
  REPO_TARBALL="https://github.com/0x178F/hermes-connect/archive/refs/tags/${REF}.tar.gz"
else
  REPO_TARBALL="https://github.com/0x178F/hermes-connect/archive/refs/heads/${REF}.tar.gz"
fi

for cmd in curl tar python3; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "error: required command not found: $cmd" >&2
    exit 1
  fi
done

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

echo "Downloading Hermes Connect host plugin (${REF})..."
curl --proto '=https' --tlsv1.2 -fsSL "$REPO_TARBALL" | tar -xz -C "$tmp"

deploy_py="$(find "$tmp" -maxdepth 3 -path '*/gatekeeper/deploy.py' | head -n 1)"
if [ -z "$deploy_py" ] || [ ! -f "$deploy_py" ]; then
  echo "error: unexpected archive layout (missing gatekeeper/deploy.py)" >&2
  exit 1
fi

HERMES_HOME_DIR="${HERMES_HOME:-$HOME/.hermes}"
FIRST_INSTALL=0
if [ ! -f "${HERMES_HOME_DIR}/plugins/hermes-mobile/.deploy-manifest.json" ]; then
  FIRST_INSTALL=1
fi

if [ "$FIRST_INSTALL" -eq 1 ]; then
  python3 "$deploy_py" --no-next "$@"
  if command -v hermes >/dev/null 2>&1; then
    hermes plugins enable hermes-mobile
    echo ""
    echo "Ready. Run 'hermes mobile' to pair your phone."
  else
    echo ""
    echo "Plugin files copied, but 'hermes' CLI was not found in PATH."
    echo "Once Hermes Agent is installed, enable it with:"
    echo "  hermes plugins enable hermes-mobile"
  fi
else
  python3 "$deploy_py" "$@"
fi
