import { redeemPendingClaim } from './claim.mjs'
import { MAX_CLAIM_BODY_BYTES } from './constants.mjs'
import { loadOrCreateE2EKeys, openSealedClaimRequest } from './e2e-primitives.mjs'
import { getClientIp } from './rate-limit.mjs'

function safeLogField(value, maxLen = 24) {
  if (typeof value !== 'string') return '?'
  const cleaned = value.replace(/[\r\n\x00-\x1f\x7f]/g, '').trim()
  return cleaned ? cleaned.slice(0, maxLen) : '?'
}

export function sendJson(res, status, payload) {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(payload))
}

export function readJsonBody(req, maxBytes, onDone, onOversize) {
  const chunks = []
  let totalBytes = 0
  let settled = false
  req.on('error', err => {
    if (settled) return
    settled = true
    onDone(err, null)
  })
  req.on('data', chunk => {
    if (settled) return
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    totalBytes += buf.length
    if (totalBytes > maxBytes) {
      settled = true
      onOversize?.()
      req.destroy()
      return
    }
    chunks.push(buf)
  })
  req.on('end', () => {
    if (settled) return
    settled = true
    try {
      const body = Buffer.concat(chunks, totalBytes).toString('utf8')
      onDone(null, JSON.parse(body))
    } catch (err) {
      onDone(err, null)
    }
  })
}

export function createHttpRequestHandler({
  activeToken,
  statePath,
  rateLimiter,
  activeGatewaySockets,
  activeE2E,
  watchStreamHandler = null,
  logDiag,
}) {
  return (req, res) => {
    const clientIp = getClientIp(req)
    if (rateLimiter.isBlocked(clientIp)) {
      sendJson(res, 429, { error: 'too_many_attempts' })
      return
    }

    const urlPath = (req.url || '/').split('?')[0]

    if (watchStreamHandler && watchStreamHandler(req, res, clientIp, urlPath)) {
      return
    }

    if (req.method === 'POST' && urlPath === '/claim') {
      const origin = req.headers.origin
      const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
      if (
        (origin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) ||
        (contentType && !contentType.startsWith('application/json'))
      ) {
        rateLimiter.recordFailure(clientIp)
        sendJson(res, 403, { ok: false, error: 'bad_origin' })
        return
      }
      readJsonBody(
        req,
        MAX_CLAIM_BODY_BYTES,
        (parseErr, envelope) => {
          if (parseErr) {
            rateLimiter.recordFailure(clientIp)
            sendJson(res, 400, { ok: false })
            return
          }
          try {
            let opened
            try {
              const e2eKeys = loadOrCreateE2EKeys(statePath)
              opened = openSealedClaimRequest(e2eKeys.privateKey, envelope)
            } catch {
              rateLimiter.recordFailure(clientIp)
              sendJson(res, 400, { ok: false, error: 'sealed_claim_required' })
              return
            }
            const parsed = opened.payload
            if (
              !parsed ||
              typeof parsed !== 'object' ||
              Array.isArray(parsed) ||
              typeof parsed.claim !== 'string' ||
              (parsed.deviceId !== undefined && typeof parsed.deviceId !== 'string') ||
              (parsed.devicePublicKey !== undefined && typeof parsed.devicePublicKey !== 'string') ||
              (parsed.popPublicKey !== undefined && typeof parsed.popPublicKey !== 'string')
            ) {
              rateLimiter.recordFailure(clientIp)
              sendJson(res, 400, { ok: false, error: 'invalid_claim_payload' })
              return
            }

            const result = redeemPendingClaim({
              statePath,
              claim: parsed.claim,
              deviceId: parsed.deviceId,
              devicePublicKey: parsed.devicePublicKey,
              popPublicKey: parsed.popPublicKey,
              fallbackToken: activeToken,
            })

            if (!result.ok) {
              logDiag(
                `claim rejected from ${clientIp} status=${result.status} error=${result.error ?? 'unknown'} deviceId=${safeLogField(parsed.deviceId)}`,
              )
              if (result.status === 401 || result.status === 410) {
                rateLimiter.recordFailure(clientIp)
              }
              sendJson(res, result.status, { ok: false, error: result.error })
              return
            }

            logDiag(
              `claim redeemed from ${clientIp} deviceId=${safeLogField(result.deviceId)} profile=${safeLogField(result.profile ?? 'default', 64)}`,
            )
            sendJson(
              res,
              200,
              opened.sealResponse({
                ok: true,
                token: result.token,
                deviceId: result.deviceId,
              }),
            )
          } catch {
            rateLimiter.recordFailure(clientIp)
            sendJson(res, 400, { ok: false, error: 'claim_error' })
          }
        },
        () => {
          rateLimiter.recordFailure(clientIp)
        },
      )
      return
    }

    if (req.method === 'GET' && urlPath === '/api/gateway-status') {
      const hasProxyHeader = Boolean(
        req.headers['cf-connecting-ip'] ||
          req.headers['cf-ray'] ||
          req.headers['x-forwarded-for'] ||
          req.headers['x-forwarded-host'],
      )
      const loopback =
        !hasProxyHeader &&
        (clientIp === '127.0.0.1' ||
          clientIp === '::1' ||
          clientIp === '::ffff:127.0.0.1')
      const hostHeader = String(req.headers.host ?? '')
      if (
        !loopback ||
        !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(hostHeader)
      ) {
        sendJson(res, 403, { error: 'forbidden' })
        return
      }
      const clients = [...activeE2E].map(proxy => proxy.status)
      let serverFp
      try {
        serverFp = loadOrCreateE2EKeys(statePath).fingerprint
      } catch {}
      sendJson(res, 200, {
        ...(serverFp ? { serverFp } : {}),
        connectedSockets: activeGatewaySockets.size,
        e2eClients: clients,
      })
      return
    }

    // Unmatched routes return 404; RPCs run inside the sealed WS/SSE channels.
    sendJson(res, 404, { error: 'not_found' })
  }
}
