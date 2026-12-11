// Rendezvous: lets paired clients discover a rotated tunnel URL.
// The daemon publishes its current signed URL inside an AES-256-GCM rdv2
// envelope to a public bulletin board (ntfy.sh by default: accountless,
// 12h message cache); the phone decrypts and verifies the timestamp-bound
// HMAC locally with the per-install secret handed over the sealed channel.
//
// What the board ever sees: opaque ciphertext on an unguessable topic and
// client IPs. Tunnel hostnames, tokens, and messages never appear in cleartext.

import crypto from 'node:crypto'

import { sealAeadBox } from './e2e-primitives.mjs'
import { normalizeState, readStateFile, writeStateFile } from './state.mjs'
import { withStateLock } from './state-lock.mjs'

const NTFY_BASE = (
  process.env.HERMES_RENDEZVOUS_URL || 'https://ntfy.sh'
).replace(/\/+$/, '')
const RDV_SALT = Buffer.from('hermes-rendezvous-v2')
const RDV_INFO = Buffer.from('hermes-connect-rdv-seal-v2')
// 12h cache on ntfy.sh; re-announce well inside the window.
const REANNOUNCE_MS = 4 * 60 * 60 * 1000

function deriveRendezvousCipherKey(secret) {
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(String(secret), 'utf8'),
      RDV_SALT,
      RDV_INFO,
      32,
    ),
  )
}

/**
 * Creates {topic, secret} once per install and persists it. The topic is
 * unguessable; the secret signs announcements (verified on the phone).
 */
function ensureRendezvousConfigUnlocked(statePath) {
  // Normalize first so a partial or newly initialized read preserves all
  // required state fields (pairToken, trustedDevices, etc.).
  const state = normalizeState(readStateFile(statePath) ?? undefined)
  if (
    typeof state.rendezvousTopic === 'string' &&
    state.rendezvousTopic.length >= 24 &&
    typeof state.rendezvousSecret === 'string' &&
    state.rendezvousSecret.length >= 24
  ) {
    return {
      topic: state.rendezvousTopic,
      secret: state.rendezvousSecret,
    }
  }
  const config = {
    topic: `hm-${crypto.randomBytes(24).toString('hex')}`,
    secret: crypto.randomBytes(32).toString('base64url'),
  }
  writeStateFile(statePath, {
    ...state,
    rendezvousTopic: config.topic,
    rendezvousSecret: config.secret,
  })
  return config
}

export function ensureRendezvousConfig(statePath) {
  return withStateLock(statePath, () => ensureRendezvousConfigUnlocked(statePath))
}

/**
 * Freshness-bound signature: covers url and the announcement time, so a
 * captured-but-valid old announcement cannot be replayed to strand a phone
 * on a dead tunnel URL.
 */
export function rendezvousSignatureFresh(secret, url, at) {
  return crypto
    .createHmac('sha256', secret)
    .update(`${String(url)}|${Number(at)}`)
    .digest('base64url')
}

export function buildRendezvousAnnouncement({ secret, url, at = Date.now() }) {
  const inner = JSON.stringify({
    url: String(url),
    sig2: rendezvousSignatureFresh(secret, url, at),
    at,
  })
  const key = deriveRendezvousCipherKey(secret)
  const ct = sealAeadBox(key, Buffer.from(inner, 'utf8')).toString('base64url')
  return JSON.stringify({
    t: 'rdv2',
    ct,
  })
}

/** Publishes the signed URL to the bulletin board; never throws. */
export async function announceRendezvous(statePath, url) {
  try {
    const { topic, secret } = ensureRendezvousConfig(statePath)
    const body = buildRendezvousAnnouncement({ secret, url })
    const res = await fetch(`${NTFY_BASE}/${topic}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body,
      signal: AbortSignal.timeout(8000),
    })
    return res.ok
  } catch {
    // a missed announcement only means phones fall back to the next path
    return false
  }
}

/**
 * Keeps the board fresh: ntfy drops messages after 12h, so the daemon
 * republishes the current URL (from the tunnel file) periodically and at
 * startup. Returns the interval handle (unref'd) for the daemon loop.
 */
export function startRendezvousRefresh({ statePath, readCurrentUrl }) {
  const announceCurrent = () => {
    const url = readCurrentUrl()
    if (url) void announceRendezvous(statePath, url)
  }
  announceCurrent()
  const timer = setInterval(announceCurrent, REANNOUNCE_MS)
  timer.unref?.()
  return timer
}

/** The sealed-channel reply for the phone's `rendezvous.info` RPC. */
export function rendezvousInfoPayload(statePath) {
  const { topic, secret } = ensureRendezvousConfig(statePath)
  return { kind: 'ntfy', base: NTFY_BASE, topic, key: secret }
}
