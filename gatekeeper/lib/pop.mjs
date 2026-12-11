// Proof-of-possession: devices registered with an ed25519 key must sign the
// in-channel auth material, so a stolen/sniffed token alone can never enter.

import crypto from 'node:crypto'

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

// Canonical encoding for everything on this boundary: base64url, no padding
// (RFC 4648 §5). Verification is strict; malformed encodings are rejected.
const B64URL_RE = /^[A-Za-z0-9_-]+$/

function decodeB64UrlStrict(value) {
  const s = String(value ?? '')
  if (!B64URL_RE.test(s)) return null
  const clean = s.replace(/-/g, '+').replace(/_/g, '/')
  const pad = clean.length % 4 === 0 ? '' : '='.repeat(4 - (clean.length % 4))
  return Buffer.from(clean + pad, 'base64')
}

/**
 * Validates a raw 32-byte key in canonical unpadded base64url (RFC 4648 §5),
 * decoded strictly (exact alphabet, length, and canonical trailing bits).
 * Returns the canonical base64url form, or null if malformed.
 */
export function parsePopPublicKey(value) {
  if (typeof value !== 'string') return null
  const s = value.trim()
  if (!s || s.length > 64 || !B64URL_RE.test(s)) return null
  const raw = decodeB64UrlStrict(s)
  if (!raw || raw.length !== 32) return null
  const canonical = raw.toString('base64url')
  return canonical === s ? canonical : null
}

/** Canonical PoP message; identical bytes are reconstructed server-side. */
export function popMessage(sid, token) {
  return `hermes-pop-v1:${sid}:${token}`
}

export function verifyDevicePop(popKeyB64, message, sigB64) {
  try {
    const raw = decodeB64UrlStrict(popKeyB64)
    if (!raw || raw.length !== 32) return false
    const spki = Buffer.concat([ED25519_SPKI_PREFIX, raw])
    const key = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' })
    const sig = decodeB64UrlStrict(sigB64)
    if (!sig || sig.length !== 64) return false
    return crypto.verify(null, Buffer.from(message, 'utf8'), key, sig)
  } catch {
    return false
  }
}
