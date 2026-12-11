/**
 * Shared protocol limits, default ports, timeouts, and format patterns for the
 * gatekeeper daemon. Keep this module dependency-free so any lib file can import
 * from it without introducing cycles.
 */

export const LOOPBACK_HOST = '127.0.0.1'
export const DEFAULT_HERMES_PORT = 9119
export const DEFAULT_MOBILE_PORT = 19119

export const MAX_HTTP_HEADER_BYTES = 8192
export const MAX_CLAIM_BODY_BYTES = 8192
export const MAX_UPSTREAM_HANDSHAKE_BYTES = 16 * 1024
export const PRE_AUTH_FRAME_LIMIT_BYTES = 64 * 1024
export const UPSTREAM_MAX_FRAME_BYTES = 16 * 1024 * 1024

export const E2E_HANDSHAKE_TIMEOUT_MS = 3_000
export const IN_CHANNEL_AUTH_TIMEOUT_MS = 6_000

export const TUNNEL_FRESHNESS_MS = 15 * 60_000
export const TUNNEL_PUSH_THROTTLE_MS = 180_000
export const TUNNEL_START_TIMEOUT_MS = 45_000
export const TUNNEL_RETRY_DELAY_MS = 5_000

export const EXPO_PUSH_TOKEN_RE = /^Expo(?:nent)?PushToken\[[A-Za-z0-9_-]+\]$/
export const LOCALE_RE = /^[a-z]{2}(-[A-Za-z]{2,4})?$/
export const PROFILE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
