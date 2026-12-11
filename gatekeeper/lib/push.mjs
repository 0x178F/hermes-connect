import fs from 'node:fs'
import https from 'node:https'

import { EXPO_PUSH_TOKEN_RE, LOCALE_RE } from './constants.mjs'
import { appendDiagLine } from './diag-log.mjs'
import { loadOrCreateE2EKeys } from './e2e-primitives.mjs'
import { parsePopPublicKey } from './pop.mjs'
import { normalizeState, readStateFile, writeStateFile } from './state.mjs'
import { withStateLock } from './state-lock.mjs'

const MAX_PUSH_TOKENS = 16

/**
 * Persists a push registration. deviceId and profile come from the server's
 * own resolution of the caller (never client-declared) so a device can only
 * register its own push token into its own profile.
 */
export function persistPushRegistration({
  statePath,
  pushToken,
  deviceId,
  profile,
  locale,
  pushKey,
}) {
  return withStateLock(statePath, () => {
    // Reject malformed push tokens so invalid entries cannot consume the
    // per-host 16-slot registration list.
    if (
      typeof pushToken !== 'string' ||
      !EXPO_PUSH_TOKEN_RE.test(pushToken)
    ) {
      return false
    }
    const existing = normalizeState(readStateFile(statePath) ?? undefined)
    const targetProfile = profile || 'default'
    // Re-check persisted trust under the state lock so a revoked or evicted
    // device cannot re-register during the socket sweep window.
    if (
      !deviceId ||
      !(existing.trustedDevices ?? []).some(
        d => d?.deviceId === deviceId && (d?.profile || 'default') === targetProfile,
      )
    ) {
      return false
    }
    const tokens = existing.pushTokens.filter(t => {
      const entryProfile = t?.profile || 'default'
      if (t?.token === pushToken && entryProfile === targetProfile) return false
      // One active push token per (deviceId, profile) so a single device cannot
      // evict other paired devices or another profile's registration.
      if (t?.deviceId === deviceId && entryProfile === targetProfile) {
        return false
      }
      return true
    })
    const cleanLocale = typeof locale === 'string' && LOCALE_RE.test(locale.trim())
      ? locale.trim().slice(0, 8)
      : null
    const cleanPushKey = parsePopPublicKey(pushKey)
    tokens.unshift({
      token: pushToken,
      profile: targetProfile,
      deviceId,
      ...(cleanLocale ? { locale: cleanLocale } : {}),
      ...(cleanPushKey ? { pushKey: cleanPushKey } : {}),
    })
    writeStateFile(statePath, {
      ...existing,
      pushTokens: tokens.slice(0, MAX_PUSH_TOKENS),
    })
    return true
  })
}

export function removePushRegistration({
  statePath,
  deviceId,
  profile,
  pushToken,
}) {
  return withStateLock(statePath, () => {
    if (!deviceId) return 0
    const existing = normalizeState(readStateFile(statePath) ?? undefined)
    const targetProfile = profile || 'default'
    const cleanToken =
      typeof pushToken === 'string' && EXPO_PUSH_TOKEN_RE.test(pushToken.trim())
        ? pushToken.trim()
        : null
    const kept = existing.pushTokens.filter(t => {
      const entryProfile = t?.profile || 'default'
      if (entryProfile !== targetProfile) return true
      if (t?.deviceId === deviceId) {
        if (!cleanToken || t?.token === cleanToken) return false
      }
      return true
    })
    const removed = existing.pushTokens.length - kept.length
    if (removed > 0) {
      writeStateFile(statePath, {
        ...existing,
        pushTokens: kept,
      })
    }
    return removed
  })
}


function sendExpoPush(messages) {
  return new Promise(resolve => {
    const body = JSON.stringify(messages)
    const req = https.request(
      {
        hostname: 'exp.host',
        path: '/--/api/v2/push/send',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
        timeout: 8000,
      },
      res => {
        let raw = ''
        res.on('data', c => {
          if (raw.length < 65_536) {
            raw += String(c).slice(0, 65_536 - raw.length)
          }
        })
        res.on('end', () => resolve(raw))
      },
    )
    req.on('error', () => resolve(null))
    req.on('timeout', () => {
      req.destroy()
      resolve(null)
    })
    req.write(body)
    req.end()
  })
}


const PUSH_COPY = JSON.parse(
  fs.readFileSync(new URL('./push-copy.json', import.meta.url), 'utf8'),
)
const TUNNEL_ROTATION_BODY = PUSH_COPY.tunnel_rotated.body

function resolveTunnelBody(locale) {
  const short = typeof locale === 'string' ? locale.trim().toLowerCase().slice(0, 2) : ''
  return TUNNEL_ROTATION_BODY[short] ?? TUNNEL_ROTATION_BODY.en
}

/**
 * Tunnel-rotation wake push: the new quick-tunnel URL is published only as an
 * AES-256-GCM sealed `rdv2` announcement on the rendezvous board. This push
 * carries no URL, only an opaque wake signal prompting the phone to fetch and
 * verify the encrypted announcement without exposing the tunnel hostname to
 * Expo, Apple APNs, or FCM.
 */
export function buildTunnelRotationMessages(state, { serverFp } = {}) {
  const messages = []
  const seen = new Set()
  const at = Date.now()
  for (const entry of state.pushTokens ?? []) {
    const expoToken = entry?.token
    const deviceId = entry?.deviceId
    if (!expoToken || !deviceId) continue
    const entryProfile = entry?.profile || 'default'
    const dedupeKey = `${expoToken}\0${entryProfile}`
    if (seen.has(dedupeKey)) continue
    const device = (state.trustedDevices ?? []).find(
      d => d?.deviceId === deviceId && (d?.profile || 'default') === entryProfile,
    )
    if (!device?.devicePublicKey) continue
    seen.add(dedupeKey)
    messages.push({
      to: expoToken,
      title: 'Hermes',
      body: resolveTunnelBody(entry.locale),
      sound: 'default',
      channelId: 'hermes-alerts',
      data: {
        type: 'tunnel',
        at,
        profile: entryProfile,
        ...(serverFp ? { serverFp } : {}),
      },
    })
  }
  return messages
}

const EXPO_ERROR_CODE_RE = /^[A-Za-z_]{1,40}$/

/**
 * Log-safe digest of an Expo push response: ticket status counts and the
 * `details.error` codes only. The raw body can echo push tokens (e.g. a
 * DeviceNotRegistered message quotes the ExponentPushToken) and must never
 * reach the diagnostic log.
 */
export function summarizeExpoResponse(raw) {
  if (raw == null) return 'no response'
  let parsed
  try {
    parsed = JSON.parse(String(raw))
  } catch {
    return `unparseable (len=${String(raw).length})`
  }
  const tickets = Array.isArray(parsed?.data) ? parsed.data : null
  if (!tickets) {
    const topErrors = Array.isArray(parsed?.errors) ? parsed.errors : []
    const codes = topErrors
      .map(e => (typeof e?.code === 'string' && EXPO_ERROR_CODE_RE.test(e.code) ? e.code : 'unknown'))
    return `no tickets${codes.length ? ` errors=${[...new Set(codes)].sort().join(',')}` : ''}`
  }
  let ok = 0
  const codes = new Set()
  for (const t of tickets) {
    if (t?.status === 'ok') {
      ok += 1
      continue
    }
    const code = t?.details?.error
    codes.add(typeof code === 'string' && EXPO_ERROR_CODE_RE.test(code) ? code : 'unknown')
  }
  return `ok=${ok} error=${tickets.length - ok}${codes.size ? ` codes=${[...codes].sort().join(',')}` : ''}`
}

export async function notifyTunnelRotated({ statePath, send = sendExpoPush }) {
  const state = normalizeState(readStateFile(statePath) ?? undefined)
  const logLine = msg => appendDiagLine(statePath, `tunnel-push ${msg}`)
  try {
    let serverFp
    try {
      serverFp = loadOrCreateE2EKeys(statePath).fingerprint
    } catch {}
    const messages = buildTunnelRotationMessages(state, { serverFp })
    logLine(`rotation -> ${messages.length} wake message(s)`)
    if (messages.length > 0) {
      const res = await send(messages)
      logLine(`expo response: ${summarizeExpoResponse(res)}`)
    }
  } catch (err) {
    // a missed notification only costs a rendezvous poll; never crash the daemon
    logLine(`failed: ${String(err && err.message ? err.message : err).slice(0, 120)}`)
  }
}
