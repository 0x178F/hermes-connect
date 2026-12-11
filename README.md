# Hermes Connect

[![CI](https://github.com/0x178F/hermes-connect/actions/workflows/ci.yml/badge.svg)](https://github.com/0x178F/hermes-connect/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

iOS and Android client for [Hermes Agent](https://github.com/NousResearch/hermes-agent).

Hermes Connect lets you chat with a Hermes Agent running on your own machine from your phone. A host plugin pairs devices with a QR code and relays traffic to the local Hermes API through an end-to-end encrypted channel on your local network, Tailscale, or a Cloudflare quick tunnel.

Built with Expo and React Native.

## Install

### 1. Host plugin

On your Hermes host, you need Hermes Agent 0.21.6 or later with its local API server listening on `127.0.0.1:9119`, Bun or Node.js 20+, and Python 3.9+.

Install and enable the host plugin (macOS / Linux, no git clone needed):

```sh
curl -fsSL https://raw.githubusercontent.com/0x178F/hermes-connect/main/install.sh | bash
```

Or from a local clone:

```sh
# macOS / Linux
python3 gatekeeper/deploy.py
hermes plugins enable hermes-mobile
```

```powershell
# Windows
py -3 gatekeeper\deploy.py
hermes plugins enable hermes-mobile
```

In an interactive terminal, `hermes mobile` opens a pairing wizard (Local Wi-Fi, Tailscale, or a Cloudflare quick tunnel via `cloudflared`). Fresh LAN hosts (`0.0.0.0`) default to Local Wi-Fi; loopback-only (`127.0.0.1`) or already-paired hosts keep the tunnel enabled until you set `HERMES_MOBILE_TUNNEL=0` (or `"tunnel": false` in `mobile-pair.json`) and restart. Switch modes anytime with `--local`, `--tailscale`, or `--tunnel`.

### 2. Mobile app

On Android, download the signed `hermes-connect-vX.Y.Z.apk` from [GitHub Releases](https://github.com/0x178F/hermes-connect/releases) and verify it with `sha256sum -c SHA256SUMS.txt`.

On iOS (or for custom builds), build from source using [Bun](https://bun.sh/) and Xcode or the Android SDK. Expo Go is not supported because the app uses custom native modules. Update the bundle and EAS identifiers in [CONTRIBUTING.md](CONTRIBUTING.md#forking-and-custom-builds) before building under your own developer account.

```sh
cd mobile
bun install --frozen-lockfile
bunx expo run:ios      # Android: bunx expo run:android
```

Source builds and the GitHub Releases Android APK do not bundle an EAS `projectId` or FCM `google-services.json`, so remote push notifications stay disabled unless you configure your own Expo/FCM project (see [CONTRIBUTING.md](CONTRIBUTING.md#forking-and-custom-builds)).

## Pair a device

Run `hermes mobile` on the host and scan the QR code from the app. Use `hermes mobile devices` to list paired devices and `hermes mobile revoke <deviceId>` to revoke one.

### Troubleshooting

- QR scans but fails to connect: check `hermes mobile status` on the host, and on LAN make sure the phone is on the same Wi-Fi or Tailscale network with port `19119` reachable.
- No remote access outside LAN: install `cloudflared` on the host and run `hermes mobile --tunnel` (or select Tunnel in `hermes mobile`), or connect over Tailscale.
- Host changes do not take effect after updating: run `hermes mobile restart` (and `hermes gateway restart` if `deploy.py` prints it). If `~/.hermes/plugins/hermes-mobile` already belongs to another plugin, `deploy.py` refuses to overwrite it unless `--force` is passed.

## Uninstall host plugin

```sh
hermes mobile stop
hermes plugins disable hermes-mobile
rm -rf ~/.hermes/plugins/hermes-mobile ~/.hermes/hooks/mobile-notify ~/.hermes/profiles/*/hooks/mobile-notify
```

To also remove pairing state and host keys, delete `~/.hermes/mobile-pair.json` and `~/.hermes/e2e-key.json` (and any profile-scoped copies under `~/.hermes/profiles/<name>/`).

## Contributing, privacy, and security

- [CONTRIBUTING.md](CONTRIBUTING.md): development setup, tests, runtime pins, releases, and forking guide.
- [SECURITY.md](SECURITY.md): pairing cryptography, what external services see, known limitations, and vulnerability reporting.
- [PRIVACY.md](PRIVACY.md): on-device storage and network connections.

## License

[MIT](LICENSE). Hermes Connect is an independent project and is not affiliated with Nous Research.
