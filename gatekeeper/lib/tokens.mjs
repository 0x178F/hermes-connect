import crypto from 'node:crypto'

/**
 * Per-device tokens are derived from the host master token plus the device's
 * identity, so a redeemed claim never hands the master token to the phone and
 * revoking a device only removes one derivation.
 *
 * Profile scoping: every device derives with its profile name mixed in
 * (`<profile>:<deviceId>:<devicePublicKey>`), so tokens are strictly isolated
 * across profiles including `default`.
 */
export function derivePinnedDeviceToken(activeToken, deviceId, devicePublicKey, profile) {
  const scopeProfile = profile || 'default'
  const scoped = `${scopeProfile}:${deviceId}:${devicePublicKey}`
  return (
    'hmd_' +
    crypto
      .createHmac('sha256', String(activeToken))
      .update(scoped)
      .digest('hex')
  )
}

export function safeEqual(a, b) {
  if (!a || !b) return false
  const left = Buffer.from(String(a))
  const right = Buffer.from(String(b))
  return left.length === right.length && crypto.timingSafeEqual(left, right)
}

/**
 * Verifier over a fixed token set. Callers rebuild it when the device list or
 * the master token changes instead of re-reading the state file per request.
 */
export function createTokenVerifier({ activeToken, trustedDevices = [] }) {
  const deviceEntries = []
  if (activeToken) {
    for (const device of trustedDevices) {
      if (!device?.deviceId || !device?.devicePublicKey) continue
      const derived = derivePinnedDeviceToken(
        activeToken,
        device.deviceId,
        device.devicePublicKey,
        device.profile,
      )
      deviceEntries.push({ token: derived, device })
    }
  }
  const findPinnedDevice = candidate => {
    if (!candidate) return null
    for (const entry of deviceEntries) {
      if (safeEqual(candidate, entry.token)) return entry.device
    }
    return null
  }
  return {
    isPinnedToken(candidate) {
      return findPinnedDevice(candidate) !== null
    },
    findPinnedDevice,
  }
}
