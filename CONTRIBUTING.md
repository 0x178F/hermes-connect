# Contributing

## Setup

Install [Bun](https://bun.sh/) `1.4.5` (pinned in CI and `mobile/package.json`) and Python 3.9+, then install mobile dependencies:

```bash
cd mobile && bun install --frozen-lockfile
```

`gatekeeper/` uses only Node/Bun built-ins and the Python standard library, so it needs no dependency install. However, a live Hermes installation runs the deployed copy under `~/.hermes/plugins/hermes-mobile/` and `~/.hermes/hooks/mobile-notify/`, not the repo working tree. After editing `gatekeeper/`, re-deploy with `python3 gatekeeper/deploy.py` (Windows: `py -3 gatekeeper\deploy.py`) and follow the printed restart commands.

## Verification

Run typecheck and the test suites before opening a pull request:

```bash
cd mobile
bun run typecheck
bun run test
```

`bun run test` runs:
1. `bunx vitest run` (`mobile/tests/`)
2. `bun test ../gatekeeper/tests/`
3. `python3 -m unittest discover -s ../gatekeeper/tests/python`

Platform notes (matching `.github/workflows/ci.yml`):
- CI runs `mobile` and `gatekeeper` on Ubuntu (`gatekeeper` without installing `mobile/node_modules`) and runs Swift checks on macOS (`watch-swift`).
- `gatekeeper/tests/watch-interop.test.mjs`, `gatekeeper/tests/watch-stream.test.mjs` (Swift client test), and the `swiftc -parse` check in `mobile/tests/watch-config-plugin.test.ts` skip Swift compilation on Linux. On macOS, you can also run `cd mobile/watch/HermesWatchCore && swift run HermesWatchCoreCheck` directly. Full Watch app compilation still requires Xcode.
- If you edit `mobile/config-plugins/`, verify config evaluation with `cd mobile && bunx expo config --type introspect` and test a native build (`bunx expo run:ios` or EAS).

### Releases and runtime pin

Android APK releases (`.github/workflows/release-apk.yml`) run on `v*` tag pushes matching `mobile/app.json` `expo.version`, or via manual `workflow_dispatch`. The APK is built in a read-only job, then signed and published as `hermes-connect-vX.Y.Z.apk` + `SHA256SUMS.txt` in a separate `production`-gated job.

OTA precheck (`scripts/ota-precheck.mjs`) runs as a hard gate on `main` pushes and manual OTA publishes (`.github/workflows/release-ota.yml`), and as a non-blocking native-drift warning on pull requests. It hashes `mobile/bun.lock`, `mobile/app.json`, `mobile/config-plugins/`, and `mobile/watch/` against `mobile/.runtime-pin`. Pass `HERMES_OTA_FORCE=1` locally to check the pin hash before committing. PR merges do not publish OTAs or APKs automatically.

If your change modifies any native input:
1. Bump `expo.runtimeVersion` in `mobile/app.json` and plan a new native build.
2. Refresh the pin file:
   ```sh
   bun scripts/ota-precheck.mjs --print-pin > mobile/.runtime-pin
   ```

## Forking and custom builds

The repository ships generic identifiers (`dev.hermesconnect.app`) and disables EAS Updates by default. Before building under your own Apple, Google, or Expo accounts, configure:
- `mobile/app.json`:
  - `expo.ios.bundleIdentifier` and `expo.android.package`
  - `expo.extra.eas.build.experimental.ios.appExtensions` (all extension `bundleIdentifier` values and `keychain-access-groups`)
  - Optional remote push notifications: `expo.extra.eas.projectId`, and for Android FCM place your Firebase `google-services.json` in `mobile/` and set `expo.android.googleServicesFile`
  - Optional EAS Updates: `expo.owner`, `expo.updates.enabled`, `expo.updates.url`, and `expo.extra.eas.projectId`
- `mobile/eas.json`: add a `submit.production.ios` block with your own `ascAppId` and `appleTeamId` if using `eas submit`.
- Refresh `mobile/.runtime-pin` using the command above after editing `mobile/app.json`.

## Pull requests and style

- Open pull requests from a short-lived lowercase hyphenated branch (`fix/...`, `feat/...`, `refactor/...`, `docs/...`, `chore/...`) against `main`. For new features or large refactors, open an issue first.
- Use Conventional Commits for PR titles (`<type>(<scope>): <description>`, imperative mood, no trailing period, <= 72 chars including `(#N)`), and explain *what* changed and *why* in the PR description. PRs are squash-merged to keep `main` linear.
- Keep changes focused, include regression tests for behavior or security fixes, and never commit tokens, pair-state files, coverage output, or `.env` files.
- TypeScript and JavaScript follow `mobile/.prettierrc` (single quotes, no semicolons). Python files follow surrounding style.
- Keep React Native user-facing strings localized under `mobile/src/core/i18n/locales/*.ts`; Apple Watch SwiftUI strings live in `mobile/watch/HermesWatchApp/`.

## Repository layout

- `mobile/src/app/`: Expo Router screens and `hermes://` deep-link routes.
- `mobile/src/core/gateway/`: transport and crypto logic kept free of React components so it stays testable in plain Node/Vitest.
- `mobile/config-plugins/`: Expo build-time native plugins.
- `mobile/watch/`: Apple Watch SwiftUI app and `HermesWatchCore` Swift package.
- `mobile/tests/`: mobile test suite.
- `gatekeeper/`: host gatekeeper plugin, hooks (`hooks/mobile-notify/`), and deploy script (`deploy.py`).
- `scripts/`: release and OTA precheck tooling (`ota-precheck.mjs`).
