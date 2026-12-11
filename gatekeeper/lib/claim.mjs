import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { parsePopPublicKey } from './pop.mjs'
import { normalizeState, readStateFile, writeStateFile } from './state.mjs'
import { withStateLock } from './state-lock.mjs'
import { derivePinnedDeviceToken, safeEqual } from './tokens.mjs'

const CLAIM_TTL_MS = 10 * 60 * 1000
export const MAX_CLAIM_FAILURES = 3
const MAX_TRUSTED_DEVICES = 16
const DEVICE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/
const DEVICE_PUBKEY_RE = /^[^\s:\x00-\x1f\x7f]{1,256}$/

export function pruneClaimMarkers(statePath) {
  try {
    const dir = path.dirname(statePath)
    const base = path.basename(statePath)
    for (const entry of fs.readdirSync(dir)) {
      if (
        entry === `${base}.claim-consumed` ||
        (entry.startsWith(`${base}.claim-`) && entry.endsWith('.consumed'))
      ) {
        try { fs.rmSync(path.join(dir, entry), { force: true }) } catch {}
      }
    }
  } catch {}
}

/**
 * Atomic fence for the degraded-lock window: withStateLock falls back to an
 * unlocked read-modify-write after its 6.5 s deadline, so two redeemers can
 * both read `consumed:false`. Each claim digest gets its own marker path
 * created exclusively with O_CREAT|O_EXCL (`wx`), so no redeemer ever unlinks
 * another redeemer's active fence.
 *
 * Returns true when this caller may perform the redeem write; false when a
 * concurrent redeem of the same claim already won (=> HTTP 410).
 */
function consumeClaimOnce(statePath, claimDigest) {
  const safeDigest = String(claimDigest ?? '').replace(/[^a-f0-9]/gi, '').slice(0, 32)
  if (!safeDigest) return false
  const marker = `${statePath}.claim-${safeDigest}.consumed`
  try {
    const fd = fs.openSync(marker, 'wx', 0o600)
    try {
      fs.writeSync(fd, `${claimDigest}\n`)
    } finally {
      fs.closeSync(fd)
    }
    return true
  } catch (err) {
    if (err && err.code === 'EEXIST') return false
    // Marker machinery unavailable (exotic platform, read-only fs): fall back
    // to the state lock + consumed flag so pairing still works.
    return true
  }
}

function createClaimSecret() {
  return `otc_${crypto.randomBytes(12).toString('base64url')}`
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex')
}

/**
 * Live claims live in the state file because the QR printer and the redeeming
 * gatekeeper can be different processes, and a daemon restart must not
 * invalidate a scanned code.
 */
function issuePendingClaimUnlocked({
  statePath,
  ttlMs = CLAIM_TTL_MS,
  now = Date.now(),
  secret = createClaimSecret(),
  profile = 'default',
}) {
  const state = normalizeState(readStateFile(statePath))
  // Store only the SHA-256 digest of the claim secret in state; the raw secret
  // is returned only to the pairing QR output.
  const pendingClaim = {
    secretDigest: sha256Hex(secret),
    expiresAt: now + ttlMs,
    consumed: false,
    failedCount: 0,
    profile: String(profile || 'default'),
  }
  pruneClaimMarkers(statePath)
  writeStateFile(statePath, { ...state, pendingClaim })
  return { secret, expiresAt: pendingClaim.expiresAt }
}

export function issuePendingClaim(args) {
  return withStateLock(args.statePath, () => issuePendingClaimUnlocked(args))
}

function isClaimUsable(pendingClaim, now = Date.now()) {
  if (!pendingClaim) return false
  if (pendingClaim.consumed) return false
  if (now > Number(pendingClaim.expiresAt || 0)) return false
  if (Number(pendingClaim.failedCount || 0) >= MAX_CLAIM_FAILURES) return false
  return true
}

/**
 * Redeems a one-time claim. Returns `{ ok: true, token }` with the device's
 * derived token, or `{ ok: false, status, error }` where 410 means the claim is
 * gone/used/expired and 401 means the presented secret was wrong.
 */
function _redeemPendingClaimUnlocked({
  statePath,
  claim,
  deviceId,
  devicePublicKey,
  popPublicKey,
  activeToken,
  fallbackToken = '',
  now = Date.now(),
}) {
  const current = readStateFile(statePath)
  const state = normalizeState(current)
  const pendingClaim = current?.pendingClaim ?? null

  if (!isClaimUsable(pendingClaim, now)) {
    return { ok: false, status: 410, error: 'claim_expired_or_used' }
  }

  if (typeof claim !== 'string') {
    return { ok: false, status: 400, error: 'invalid_claim_payload' }
  }
  if (deviceId !== undefined && deviceId !== null && typeof deviceId !== 'string') {
    return { ok: false, status: 400, error: 'invalid_device_id' }
  }
  if (
    devicePublicKey !== undefined &&
    devicePublicKey !== null &&
    typeof devicePublicKey !== 'string'
  ) {
    return { ok: false, status: 400, error: 'invalid_device_public_key' }
  }
  if (
    popPublicKey !== undefined &&
    popPublicKey !== null &&
    typeof popPublicKey !== 'string'
  ) {
    return { ok: false, status: 400, error: 'popPublicKey malformed: expected a 32-byte base64url key' }
  }

  const presentedDigest = sha256Hex(claim)
  const expected = typeof pendingClaim.secretDigest === 'string' ? pendingClaim.secretDigest : ''
  const matches = claim.length > 0 && expected.length > 0 && safeEqual(presentedDigest, expected)

  if (!matches) {
    const failedCount = Number(pendingClaim.failedCount || 0) + 1
    const consumed = failedCount >= MAX_CLAIM_FAILURES
    writeStateFile(statePath, {
      ...state,
      pendingClaim: { ...pendingClaim, failedCount, consumed },
    })
    return {
      ok: false,
      status: 401,
      error: 'invalid_claim',
    }
  }

  const rawDeviceId = (deviceId ?? '').trim()
  if (rawDeviceId && !DEVICE_ID_RE.test(rawDeviceId)) {
    return { ok: false, status: 400, error: 'invalid_device_id' }
  }
  const rawPublicKey = (devicePublicKey ?? '').trim()
  if (rawPublicKey && !DEVICE_PUBKEY_RE.test(rawPublicKey)) {
    return { ok: false, status: 400, error: 'invalid_device_public_key' }
  }
  const resolvedDeviceId = rawDeviceId || `dev_${crypto.randomBytes(4).toString('hex')}`
  const resolvedPublicKey = rawPublicKey || `pk_${crypto.randomBytes(16).toString('hex')}`

  // Validate required 32-byte Ed25519 PoP key before consuming the claim so
  // malformed client requests return 400 without burning the one-time token.
  const popKey = parsePopPublicKey(popPublicKey)
  if (!popKey) {
    const missing = !(popPublicKey ?? '').trim()
    return {
      ok: false,
      status: 400,
      error: missing
        ? 'popPublicKey required: update Hermes Connect and re-pair'
        : 'popPublicKey malformed: expected a 32-byte base64url key',
    }
  }

  // Atomic fence: even under degraded-lock contention, only one redeemer may
  // consume a one-time claim digest; any loser gets 410 claim_expired_or_used.
  if (!consumeClaimOnce(statePath, expected)) {
    return { ok: false, status: 410, error: 'claim_expired_or_used' }
  }

  const claimProfile = String(pendingClaim.profile || 'default')
  const trustedDevices = [
    {
      deviceId: resolvedDeviceId,
      devicePublicKey: resolvedPublicKey,
      claimedAt: new Date(now).toISOString(),
      profile: claimProfile,
      popKey,
    },
    ...state.trustedDevices.filter(
      d => !(d.deviceId === resolvedDeviceId && String(d.profile || 'default') === claimProfile),
    ),
  ].slice(0, MAX_TRUSTED_DEVICES)

  const trustedKeys = new Set(
    trustedDevices.map(d => `${d.deviceId}\0${String(d.profile || 'default')}`),
  )
  const pushTokens = (state.pushTokens ?? []).filter(
    t => t?.deviceId && trustedKeys.has(`${t.deviceId}\0${String(t.profile || 'default')}`),
  )

  writeStateFile(statePath, {
    ...state,
    trustedDevices,
    pushTokens,
    pendingClaim: {
      ...pendingClaim,
      consumed: true,
      claimedDeviceId: resolvedDeviceId,
    },
  })

  const effectiveToken =
    activeToken !== undefined ? activeToken : (state.pairToken || fallbackToken)
  const token = effectiveToken
    ? derivePinnedDeviceToken(effectiveToken, resolvedDeviceId, resolvedPublicKey, claimProfile)
    : ''

  return {
    ok: true,
    token,
    profile: claimProfile,
    deviceId: resolvedDeviceId,
    devicePublicKey: resolvedPublicKey,
  }
}

export function redeemPendingClaim(args) {
  return withStateLock(args.statePath, () => _redeemPendingClaimUnlocked(args))
}
