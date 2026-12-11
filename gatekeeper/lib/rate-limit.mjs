const IP_FAILURE_TTL_MS = 10 * 60_000
const MAX_FAILURES_PER_IP = 5
const MAX_TRACKED_IPS = 512

export function getClientIp(req) {
  const remote = String(req.socket?.remoteAddress ?? 'unknown').trim()
  const isLoopbackPeer =
    remote === '127.0.0.1' ||
    remote === '::1' ||
    remote === '::ffff:127.0.0.1'
  if (isLoopbackPeer && req.headers['cf-connecting-ip']) {
    return String(req.headers['cf-connecting-ip']).split(',')[0].trim()
  }
  return remote
}

/**
 * Normalizes IPv4-mapped addresses and collapses public IPv6 addresses to their
 * /64 subnet prefix so an attacker behind Cloudflare cannot rotate 2^64 host
 * addresses inside one residential/VPS /64 allocation to bypass the 5-strike ban.
 */
export function normalizeRateLimitKey(rawIp) {
  const ip = String(rawIp ?? 'unknown').trim().toLowerCase()
  if (!ip || ip === 'unknown') return 'unknown'
  if (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1') {
    return '127.0.0.1'
  }
  if (ip.startsWith('::ffff:') && ip.includes('.')) {
    return ip.slice(7)
  }
  if (!ip.includes(':')) return ip

  const zoneless = ip.split('%')[0]
  const halves = zoneless.split('::')
  if (halves.length > 2) return zoneless
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : []
  const isHexHextet = h => /^[0-9a-f]{1,4}$/.test(h)
  if (!left.every(isHexHextet) || !right.every(isHexHextet)) return zoneless
  if (halves.length === 1 && left.length !== 8) return zoneless
  if (halves.length === 2 && left.length + right.length > 7) return zoneless
  const missing = Math.max(0, 8 - (left.length + right.length))
  const full = [...left, ...Array(missing).fill('0'), ...right]
  if (full.length !== 8) return zoneless
  const prefix64 = full
    .slice(0, 4)
    .map(h => h.padStart(4, '0'))
    .join(':')
  return `${prefix64}::/64`
}

export function createIpRateLimiter({
  ttlMs = IP_FAILURE_TTL_MS,
  maxFailures = MAX_FAILURES_PER_IP,
  maxTracked = MAX_TRACKED_IPS,
} = {}) {
  const ipFailures = new Map()

  function isBlocked(rawIp) {
    const key = normalizeRateLimitKey(rawIp)
    const entry = ipFailures.get(key)
    if (!entry) return false
    if (Date.now() - entry.lastAt > ttlMs) {
      ipFailures.delete(key)
      return false
    }
    return entry.count >= maxFailures
  }

  function recordFailure(rawIp) {
    const key = normalizeRateLimitKey(rawIp)
    const now = Date.now()
    const existing = ipFailures.get(key)
    if (!existing && ipFailures.size >= maxTracked) {
      for (const [k, v] of ipFailures) {
        if (now - v.lastAt > ttlMs) ipFailures.delete(k)
      }
      // Evict unblocked (< maxFailures) entries first so a botnet spraying
      // single strikes from dummy IPs cannot unban an actively blocked attacker.
      if (ipFailures.size >= maxTracked) {
        for (const [k, v] of ipFailures) {
          if (v.count < maxFailures) {
            ipFailures.delete(k)
            if (ipFailures.size < maxTracked) break
          }
        }
      }
      while (ipFailures.size >= maxTracked) {
        const oldest = ipFailures.keys().next().value
        if (oldest === undefined) break
        ipFailures.delete(oldest)
      }
    }
    if (!existing || now - existing.lastAt > ttlMs) {
      ipFailures.set(key, { count: 1, lastAt: now })
      return
    }
    existing.count += 1
    existing.lastAt = now
  }

  function clear(rawIp) {
    ipFailures.delete(normalizeRateLimitKey(rawIp))
  }

  return { isBlocked, recordFailure, clear }
}
