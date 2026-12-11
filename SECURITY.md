# Security Policy

## Reporting a vulnerability

Do not open a public GitHub issue for security vulnerabilities. Report them privately through GitHub Private Vulnerability Reporting (*Security* tab -> *Report a vulnerability*) with the affected component (`mobile/` or `gatekeeper/`), reproduction steps, and expected impact, and allow time for a fix before public disclosure.

## Scope

In scope:
- Expo / React Native mobile app, iOS Notification Service Extension, and Apple Watch companion (`mobile/`, `mobile/config-plugins/`, `mobile/watch/`)
- Host gatekeeper plugin, hooks, and deployment scripts (`gatekeeper/`, `gatekeeper/hooks/mobile-notify/`)

Out of scope:
- Hermes Agent core (report upstream to `NousResearch/hermes-agent`)
- Third-party dependencies (report upstream, and notify us if an advisory affects `mobile/bun.lock`)
- Compromised host OS user accounts or jailbroken/rooted mobile devices

## Supported versions

Security fixes are applied to `main` (current host plugin and latest mobile/Watch builds).

## Trust boundaries and what external services see

### Pairing and session cryptography

Pairing claims (`POST /claim`, `hermes-claim-v2`) encrypt requests (`hermes-claim-v2:c2s`) and responses (`hermes-claim-v2:s2c`) with one-shot X25519 ECIES (`HKDF-SHA256` + `AES-256-GCM`) using the device's ephemeral key; error rejections (`400`/`401`/`403`/`410`/`429`) return plain JSON errors.

WebSocket and Watch SSE RPC frames use transcript-bound X25519 + HKDF-SHA256 + AES-256-GCM (`serverStaticPub || clientEph || serverEph || npx || npx2`), followed by mandatory Ed25519 proof-of-possession (`hermes-pop-v1:<sid>:<token>`). Pre-auth limits, timeouts, and IPv6 `/64` rate limiting live in `gatekeeper/lib/constants.mjs`, `gatekeeper/lib/rate-limit.mjs`, and `gatekeeper/lib/watch-stream.mjs`.

### External services

| Service | What it observes |
|---|---|
| Cloudflare Quick Tunnel (`*.trycloudflare.com`) | Encrypted frames and client IP addresses. Active when tunnel mode is enabled on the host (see [README.md](README.md)). |
| Rendezvous board (`ntfy.sh`) | Opaque AES-256-GCM ciphertext (`rdv2`) published to a random topic and client IP addresses. |
| Expo Push / APNs / FCM | Push tokens, delivery timestamps, routing metadata (`type`, `profile`, `serverFp`, `sessionId`, `categoryId`), generic localized titles/bodies, and 256-byte padded ChaCha20-Poly1305 ciphertext (`data.enc`) for iOS previews when a `pushKey` is registered. Plaintext previews are never sent. |
| External media URLs | Gateway-hosted previews are fetched inside the encrypted channel (`preview.fetch`). External HTTPS links opened or loaded directly by the client bypass the gatekeeper. |

iOS preview encryption uses `aad = "hermes-push-v1"`. Tunnel-rotation pushes send `{type: "tunnel", at, profile, serverFp}` as a wake signal while the rotated hostname stays on the encrypted `rdv2` board.

### Device storage

On iOS, the 32-byte AES-256 MMKV key and per-server tokens use `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` Keychain accessibility, `popPrivateKey` uses `WHEN_UNLOCKED_THIS_DEVICE_ONLY`, and the iOS push decryption key uses a shared Keychain group (`$(AppIdentifierPrefix)<bundleId>.push`, `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`). An overlay veils the screen on `AppState` `inactive`/`background` transitions.

On Android, `expo-secure-store` uses Android Keystore; `FLAG_SECURE` and iOS-style `inactive` app-switcher veiling are not currently implemented. On both platforms, deep links (`hermes://connect`) require explicit confirmation before replacing a host URL or server key fingerprint.

## Known limitations

1. **Unsigned EAS OTA updates:** The repository ships with `updates.enabled: false` in `mobile/app.json`. If you enable `expo-updates` without `codeSigningCertificate`, note that `mobile/src/app/_layout.tsx` also calls `Updates.checkForUpdateAsync()` / `Updates.fetchUpdateAsync()` on launch and foreground transitions, so setting `updates.checkAutomatically` to `"NEVER"` alone does not stop OTA downloads. A compromised EAS/Expo account could push arbitrary JavaScript to installed builds. Deployments that enable OTA and require cryptographic update integrity should configure `expo-updates` code signing. `scripts/ota-precheck.mjs` is a publisher/CI native-pin check, not an on-device signature check.
2. **Shared Apple Watch identity:** Pairing transfers the iPhone's device token and Ed25519 PoP private key to the Watch over `WatchConnectivity`, where the Watch stores them under `AfterFirstUnlockThisDeviceOnly`. Because the Watch shares the iPhone's identity, it cannot be revoked independently of the phone on the host.
3. **iOS-only encrypted push previews:** On-device decryption of `data.enc` runs only in the iOS `HermesNotificationService` extension. Android devices receive generic placeholder notifications without decrypted previews.
4. **Host user account boundary:** Host state (`$HERMES_HOME/mobile-pair.json` and `e2e-key.json`, or under `profiles/<profile>/`, mode `0600`) is protected by OS file permissions; any process running as the same local user can read host keys and pair state.
5. **Pure-Python ChaCha20-Poly1305:** `gatekeeper/push_crypto.py` implements RFC 8439 ChaCha20-Poly1305 in Python (no pip dependencies, verified against RFC 8439 vectors in `gatekeeper/tests/python/test_push.py`). Because Python integer arithmetic is not guaranteed constant-time, this path is scoped strictly to per-device iOS push preview encryption and never handles session handshakes or RPC traffic.

Changes to security-critical code must include regression tests under `gatekeeper/tests/` or `mobile/tests/`.
