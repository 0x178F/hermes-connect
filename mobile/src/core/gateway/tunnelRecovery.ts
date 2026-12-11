// Serialized tunnel recovery for wake pushes and ntfy.sh rendezvous polling.
// Announcements are AES-256-GCM sealed (`rdv2`) and HMAC-SHA256 signed
// (`sig2` over `url|at`) so relays and push providers cannot read or forge hostnames.

import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'

import { b64 } from '@/core/crypto/b64'
import {
  constantTimeEqualStr,
  openRendezvousPayload,
} from '@/core/gateway/e2e'
import { readBoundedResponseBytes } from '@/core/gateway/preview'
import {
  deleteServerToken,
  loadServerToken,
  saveServerToken,
  zustandMMKVStorage,
} from '@/core/storage/mmkvStorage'
import { useSettingsStore } from '@/store/useSettingsStore'

const TUNNEL_URL_RE = /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/i
const FRESHNESS_WINDOW_MS = 24 * 60 * 60 * 1000
const RENDEZVOUS_POLL_COOLDOWN_MS = 20_000
const RENDEZVOUS_FETCH_TIMEOUT_MS = 6_000
const TUNNEL_WATERMARK_KEY = 'mobile.tunnel-applied-at'

function readTunnelWatermarks(): Record<string, number> {
  try {
    const raw = zustandMMKVStorage.getItem(TUNNEL_WATERMARK_KEY)
    if (typeof raw !== 'string' || !raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, number>
    }
  } catch {}
  return {}
}

function writeTunnelWatermark(scopeKey: string, at: number): void {
  if (!scopeKey || !Number.isFinite(at)) return
  try {
    const map = readTunnelWatermarks()
    map[scopeKey] = at
    zustandMMKVStorage.setItem(TUNNEL_WATERMARK_KEY, JSON.stringify(map))
  } catch {}
}

function resolveMatchedTunnelUrl(
  nextUrl: string,
  activeGatewayUrl: string | null | undefined,
  tunnelEntries: ReadonlyArray<{ url?: string }>,
): string | null {
  const nextLower = nextUrl.toLowerCase()
  if (TUNNEL_URL_RE.test(activeGatewayUrl ?? '')) {
    return nextLower !== (activeGatewayUrl ?? '').toLowerCase()
      ? (activeGatewayUrl ?? null)
      : null
  }
  const savedTunnelUrl =
    tunnelEntries.length === 1 ? (tunnelEntries[0]?.url ?? null) : null
  if (savedTunnelUrl && savedTunnelUrl.toLowerCase() !== nextLower) {
    return savedTunnelUrl
  }
  return null
}

export function isTunnelPushData(
  data: unknown,
): data is { type: 'tunnel'; at?: unknown } {
  return (
    typeof data === 'object' &&
    data !== null &&
    (data as { type?: unknown }).type === 'tunnel'
  )
}

/**
 * Handles a tunnel-rotation wake push by immediately polling the encrypted
 * rendezvous board (bypassing the poll cooldown). Returns true when the
 * payload was a tunnel wake push so callers can dismiss the banner.
 */
export async function applyTunnelPushIfPresent(
  data: unknown,
): Promise<boolean> {
  if (!isTunnelPushData(data)) return false
  try {
    await pollRendezvous({ force: true })
  } catch {}
  return true
}

const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000

/**
 * Freshness-bound signature (covers url and timestamp): a captured old
 * announcement cannot redirect the phone to a dead tunnel URL, and a far-future
 * timestamp cannot pin the watermark ahead of genuine rotations.
 */
export function verifyTunnelPushFresh(
  url: string,
  sig2: string,
  at: number,
  deviceToken: string,
): boolean {
  if (!TUNNEL_URL_RE.test(url) || !sig2 || !deviceToken) return false
  const now = Date.now()
  if (
    !Number.isFinite(at) ||
    now - at > FRESHNESS_WINDOW_MS ||
    at - now > MAX_FUTURE_SKEW_MS
  ) {
    return false
  }
  const enc = new TextEncoder()
  const expected = b64(
    hmac(sha256, enc.encode(deviceToken), enc.encode(`${url}|${at}`)),
  )
  return constantTimeEqualStr(sig2, expected)
}

type TunnelPushOutcome = 'applied' | 'no-change' | 'rejected'

let rotationQueue: Promise<void> = Promise.resolve()

async function applyTunnelPushUnlocked(
  data: { url?: unknown; sig2?: unknown; at?: unknown },
  secret: string,
  scopeGuard?: () => boolean,
  expectedServerPublicKey?: string,
): Promise<TunnelPushOutcome> {
  if (scopeGuard && !scopeGuard()) return 'rejected'
  const url = typeof data.url === 'string' ? data.url.trim() : ''
  const sig2 = typeof data.sig2 === 'string' ? data.sig2 : ''
  const at = typeof data.at === 'number' ? data.at : Number.NaN
  if (!secret.trim() || !verifyTunnelPushFresh(url, sig2, at, secret.trim())) {
    return 'rejected'
  }
  const state = useSettingsStore.getState()
  const tunnelEntries = (state.savedServers ?? []).filter((s) => {
    if (!TUNNEL_URL_RE.test(s.url ?? '')) return false
    if (expectedServerPublicKey) {
      return s.serverPublicKey === expectedServerPublicKey
    }
    return true
  })

  const activeMatchesExpected =
    !expectedServerPublicKey ||
    state.serverPublicKey === expectedServerPublicKey
  const matchedOldUrl = resolveMatchedTunnelUrl(
    url,
    activeMatchesExpected ? state.gatewayUrl : null,
    tunnelEntries,
  )
  if (!matchedOldUrl) return 'no-change'
  const matchedEntry = tunnelEntries.find(
    (e) => e.url.toLowerCase() === matchedOldUrl.toLowerCase(),
  )
  const matchedServerKey =
    matchedEntry?.serverPublicKey ||
    (matchedOldUrl === state.gatewayUrl ? state.serverPublicKey : '') ||
    matchedOldUrl.toLowerCase()
  const matchedServerToken =
    (await loadServerToken(matchedOldUrl).catch(() => '')) ||
    (matchedOldUrl === state.gatewayUrl ? state.sessionToken : '')
  if (scopeGuard && !scopeGuard()) return 'rejected'
  if (!matchedServerToken) {
    // Refuse to rotate the saved URL if the device token could not be loaded
    // (e.g. locked Keychain), otherwise the token would be orphaned at the old URL.
    return 'rejected'
  }

  // Monotonic anti-rollback guard: reject any replayed or out-of-order
  // announcement whose signed timestamp is not strictly newer than the last
  // applied rotation for this server.
  const watermarks = readTunnelWatermarks()
  const prevAt = watermarks[matchedServerKey]
  if (typeof prevAt === 'number' && Number.isFinite(prevAt) && at <= prevAt) {
    return 'no-change'
  }

  const tokenSaved = await saveServerToken(url, matchedServerToken)
  if (!tokenSaved) {
    return 'rejected'
  }
  if (scopeGuard && !scopeGuard()) {
    if (matchedOldUrl.toLowerCase() !== url.toLowerCase()) {
      await deleteServerToken(url)
    }
    return 'rejected'
  }
  useSettingsStore.getState().refreshTunnelUrl(matchedOldUrl, url)
  writeTunnelWatermark(matchedServerKey, at)
  if (matchedOldUrl.toLowerCase() !== url.toLowerCase()) {
    await deleteServerToken(matchedOldUrl)
  }
  return 'applied'
}

export function applyTunnelPush(
  data: { url?: unknown; sig2?: unknown; at?: unknown },
  secret: string,
  scopeGuard?: () => boolean,
  expectedServerPublicKey?: string,
): Promise<TunnelPushOutcome> {
  // Serialize concurrent rendezvous rotations so callers do not race on
  // migrating and deleting the previous URL's token.
  const run = rotationQueue.then(() =>
    applyTunnelPushUnlocked(data, secret, scopeGuard, expectedServerPublicKey),
  )
  rotationQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

const lastPollAtByTopic = new Map<string, number>()

export async function pollRendezvous(
  options: { force?: boolean } = {},
): Promise<boolean> {
  const state = useSettingsStore.getState()
  const rdv = state.rendezvous
  if (!rdv?.base || !rdv.topic || !rdv.key) return false
  try {
    if (new URL(rdv.base).protocol !== 'https:') return false
  } catch {
    return false
  }
  const ownsScope = () => {
    const current = useSettingsStore.getState()
    return Boolean(
      rdv.serverPublicKey &&
        rdv.profile &&
        current.serverPublicKey === rdv.serverPublicKey &&
        current.profile === rdv.profile,
    )
  }
  if (!ownsScope()) return false
  const now = Date.now()
  const lastPollAt = lastPollAtByTopic.get(rdv.topic) ?? 0
  if (!options.force && now - lastPollAt < RENDEZVOUS_POLL_COOLDOWN_MS) return false
  if (lastPollAtByTopic.size >= 32) lastPollAtByTopic.clear()
  lastPollAtByTopic.set(rdv.topic, now)

  const controller = new AbortController()
  const timeoutId = setTimeout(
    () => controller.abort(),
    RENDEZVOUS_FETCH_TIMEOUT_MS,
  )
  try {
    const res = await fetch(
      `${rdv.base.replace(/\/+$/, '')}/${rdv.topic}/json?poll=1`,
      {
        signal: controller.signal,
        redirect: 'error',
      },
    )
    if (!res.ok) return false
    if (!ownsScope()) return false
    const MAX_RENDEZVOUS_BYTES = 256 * 1024
    const contentLen = Number(res.headers?.get?.('content-length') ?? '')
    if (Number.isFinite(contentLen) && contentLen > MAX_RENDEZVOUS_BYTES) {
      return false
    }
    const rawBytes = await readBoundedResponseBytes(
      res,
      MAX_RENDEZVOUS_BYTES,
      () => null,
    )
    if (!rawBytes) return false
    const text = new TextDecoder().decode(rawBytes)
    const verifiedItems: Array<{ url: string; sig2: string; at: number }> = []
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        const evt = JSON.parse(line) as {
          event?: string
          message?: string
        }
        if (evt.event !== 'message' || typeof evt.message !== 'string') continue
        const opened = openRendezvousPayload(rdv.key, evt.message)
        if (!opened) continue
        const url = typeof opened.url === 'string' ? opened.url.trim() : ''
        const sig2 = typeof opened.sig2 === 'string' ? opened.sig2 : ''
        const at = typeof opened.at === 'number' ? opened.at : Number.NaN
        if (url && sig2 && verifyTunnelPushFresh(url, sig2, at, rdv.key)) {
          verifiedItems.push({ url, sig2, at })
        }
      } catch {}
    }
    if (verifiedItems.length === 0) return false
    // Select strictly by highest signed `at` rather than untrusted ntfy line order.
    verifiedItems.sort((a, b) => b.at - a.at)
    const freshest = verifiedItems[0]!
    const outcome = await applyTunnelPush(
      freshest,
      rdv.key,
      ownsScope,
      rdv.serverPublicKey,
    )
    return outcome === 'applied'
  } catch {
    return false
  } finally {
    clearTimeout(timeoutId)
  }
}
