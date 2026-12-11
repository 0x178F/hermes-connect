# Privacy Policy

Hermes Connect is an open-source mobile client for your own [Hermes Agent](https://github.com/NousResearch/hermes-agent) instance. The app does not operate a central backend and does not collect analytics, usage telemetry, crash logs, or advertising identifiers.

## Data stored on your device

Device tokens, the Ed25519 identity key, the MMKV encryption key, and the iOS push decryption key live in the iOS Keychain or Android Keystore. Saved server URLs, pinned server public keys, and recent conversation transcripts live in encrypted on-device MMKV storage.

Decrypted media and document previews are written to the app cache directory (excluded from iCloud backups on iOS, capped at 40 cached files) and cleared when you switch or remove the active server.

## Network connections

- Your Hermes host: chat messages, approvals, session history, and file previews travel directly between your device and your own Hermes host over an end-to-end encrypted channel (X25519 + AES-256-GCM).
- Push notifications (optional): if you enable notifications, your device registers an Expo Push token with your own Hermes host. On iOS, when a per-device push key is registered, notification previews are encrypted (`ChaCha20-Poly1305`) on your host and decrypted on your device; otherwise only generic placeholders are sent.
- Tunnel address updates (optional): when Cloudflare Quick Tunnel is enabled on your host (see [README.md](README.md)), rotated tunnel URLs are encrypted (`AES-256-GCM`) and signed (`HMAC-SHA256`) by your host before publishing to `ntfy.sh` so only paired devices can read them.
- External links and media: tapping external URLs or external media cards connects directly to that third-party host.

## Third-party sharing

Hermes Connect does not sell, rent, or share personal data with third parties. Relay and notification services active in your setup (Cloudflare Quick Tunnel and `ntfy.sh` when tunnel mode is enabled, and Expo/APNs/FCM when notifications are enabled) observe the transport metadata and encrypted payloads detailed in [SECURITY.md](SECURITY.md).

## Contact

Questions or privacy requests can be opened on [GitHub Issues](https://github.com/0x178F/hermes-connect/issues).
