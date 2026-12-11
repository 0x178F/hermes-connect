import crypto from 'node:crypto'

import {
  E2E_HANDSHAKE_TIMEOUT_MS,
  IN_CHANNEL_AUTH_TIMEOUT_MS,
} from './constants.mjs'
import { loadOrCreateE2EKeys } from './e2e-primitives.mjs'
import { getClientIp, normalizeRateLimitKey } from './rate-limit.mjs'
import {
  createPendingByteBuffer,
  createSessionBridge,
  ensurePreAuthCapacity,
} from './session-bridge.mjs'
import { verifyInChannelAuth } from './upstream-dial.mjs'

const MAX_LIVE_UPGRADES = 24
const MAX_PENDING_FRAMES = 256
const MAX_PENDING_BYTES = 1024 * 1024
const MAX_CLIENT_WRITABLE_BYTES = 16 * 1024 * 1024

export function createWsUpgradeHandler({
  activeToken,
  targetPort,
  statePath,
  gatewayUpstream,
  rateLimiter,
  resolveUpstreamToken,
  activeGatewaySockets,
  activeE2E,
  liveUpgrades,
  socketTokens,
  logDiag,
}) {
  // Sockets temporarily riding the serve leg while a gateway-mode install is
  // recovering; cutting them on ticket-channel reopen lets phones reattach to
  // the newly started gateway instead of staying stranded on the serve leg.
  const fallbackServeSockets = new Set()
  const unsubReopen = gatewayUpstream?.onReopen?.(() => {
    if (fallbackServeSockets.size === 0) return
    const count = fallbackServeSockets.size
    logDiag(
      `gateway upstream re-opened: cutting ${count} serve-leg fallback socket(s) to reattach`,
    )
    for (const sock of [...fallbackServeSockets]) {
      fallbackServeSockets.delete(sock)
      try {
        sock.destroy()
      } catch {}
    }
  })

  const handler = (req, clientSocket, head) => {
    const clientIp = getClientIp(req)
    if (rateLimiter.isBlocked(clientIp)) {
      clientSocket.destroy()
      return
    }

    let urlObj
    try {
      urlObj = new URL(req.url || '/', 'http://127.0.0.1')
    } catch {
      clientSocket.destroy()
      return
    }

    const upLog = msg => logDiag(`upgrade ${msg}`)
    upLog(
      `path=${urlObj.pathname} proto=${String(req.headers['sec-websocket-protocol'] ?? '').slice(0, 40)} origin=${req.headers.origin ? String(req.headers.origin).slice(0, 40) : 'no'}`,
    )
    if (urlObj.pathname !== '/api/ws') {
      clientSocket.destroy()
      return
    }

    const origin = String(req.headers.origin ?? '')
    const hostHeader = String(req.headers.host ?? '')
    const isTunnelReq = Boolean(
      req.headers['cf-connecting-ip'] ||
        req.headers['cf-ray'] ||
        /\.trycloudflare\.com(?::\d+)?$/i.test(hostHeader),
    )
    const sameOrigin =
      origin === `https://${hostHeader}` || origin === `http://${hostHeader}`
    const allowLocalOrigin = !isTunnelReq && origin === 'http://localhost'
    if (origin && !sameOrigin && !allowLocalOrigin) {
      upLog(`origin refused: ${origin.slice(0, 60)}`)
      rateLimiter.recordFailure(clientIp)
      clientSocket.destroy()
      return
    }

    const protoHeader = String(req.headers['sec-websocket-protocol'] ?? '')
    const wantsGatewayProto = protoHeader
      .split(',')
      .some(token => token.trim() === 'hermes-gateway-v1')

    if (!wantsGatewayProto) {
      rateLimiter.recordFailure(clientIp)
      clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
      clientSocket.destroy()
      return
    }

    const key = String(req.headers['sec-websocket-key'] ?? '').trim()
    if (!key || Buffer.from(key, 'base64').length !== 16) {
      rateLimiter.recordFailure(clientIp)
      clientSocket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
      clientSocket.destroy()
      return
    }

    const clientIpKey = normalizeRateLimitKey(clientIp)
    const hasCapacity = ensurePreAuthCapacity({
      collection: liveUpgrades,
      maxTotal: MAX_LIVE_UPGRADES,
      clientIpKey,
      isAuthed: sock => activeGatewaySockets.has(sock),
      getIpKey: sock => sock._clientIpKey,
      destroy: sock => sock.destroy(),
    })
    if (!hasCapacity) {
      upLog('connection cap reached: upgrade refused')
      clientSocket.destroy()
      return
    }

    clientSocket._clientIpKey = clientIpKey
    clientSocket.setNoDelay?.(true)
    const accept = crypto
      .createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64')
    clientSocket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n` +
        'Sec-WebSocket-Protocol: hermes-gateway-v1\r\n\r\n',
    )

    liveUpgrades.add(clientSocket)

    let bridge = null
    let closed = false
    const dials = new Set()
    let authOk = false
    let authedDevice = null
    let wasActive = false
    const pendingBuffer = createPendingByteBuffer({
      maxFrames: MAX_PENDING_FRAMES,
      maxBytes: MAX_PENDING_BYTES,
      onOverflow: () => {
        logDiag('pending client buffer cap exceeded: socket cut')
        cut()
      },
    })

    let e2eGuard = null
    let authGuard = null

    const cut = () => {
      if (closed) return
      closed = true
      if (e2eGuard) clearTimeout(e2eGuard)
      if (authGuard) clearTimeout(authGuard)
      liveUpgrades.delete(clientSocket)
      fallbackServeSockets.delete(clientSocket)
      activeGatewaySockets.delete(clientSocket)
      socketTokens.delete(clientSocket)
      if (bridge?.e2e) activeE2E.delete(bridge.e2e)
      clientSocket.destroy()
      bridge?.destroyUpstream()
      for (const up of dials) up.destroy()
    }

    clientSocket.on('close', cut)
    clientSocket.on('end', cut)
    clientSocket.on('error', cut)

    let e2eKeys
    try {
      e2eKeys = loadOrCreateE2EKeys(statePath)
    } catch (err) {
      upLog(`e2e key load failed: ${err?.message || err}: socket cut`)
      cut()
      return
    }

    e2eGuard = setTimeout(() => {
      if (!e2e.active) {
        logDiag('handshake failed: no valid e2e.hello within 3s: socket cut')
        rateLimiter.recordFailure(clientIp)
        cut()
      }
    }, E2E_HANDSHAKE_TIMEOUT_MS)
    e2eGuard.unref?.()

    authGuard = setTimeout(() => {
      if (!authOk) {
        logDiag('in-channel auth failed: no valid token within 6s: socket cut')
        rateLimiter.recordFailure(clientIp)
        cut()
      }
    }, IN_CHANNEL_AUTH_TIMEOUT_MS)
    authGuard.unref?.()

    const writeClient = buf => {
      if (closed || !buf || buf.length === 0) return
      if (clientSocket.writableLength + buf.length > MAX_CLIENT_WRITABLE_BYTES) {
        logDiag('client write backpressure over limit: socket cut')
        cut()
        return
      }
      clientSocket.write(buf)
    }

    bridge = createSessionBridge({
      statePath,
      e2ePrivateKey: e2eKeys.privateKey,
      gatewayUpstream,
      targetPort,
      resolveUpstreamToken,
      dials,
      isClosed: () => closed,
      logDiag,
      logPrefix: 'in-channel auth',
      e2eErrorPrefix: 'e2e frame rejected: dropped',
      sendToClient: writeClient,
      bufferPending: bytes => pendingBuffer.push(bytes),
      drainPending: up => pendingBuffer.drain(up),
      getAuthContext: () => ({ authOk, authedDevice }),
      onServeFallback: () => fallbackServeSockets.add(clientSocket),
      onViolation: reason => {
        logDiag(`${reason}: socket cut`)
        if (!authOk) rateLimiter.recordFailure(clientIp)
        cut()
      },
      onAuthToken: (frame, sessionSid) => {
        if (authOk) return
        const auth = verifyInChannelAuth({ frame, sessionSid, activeToken, statePath })
        if (!auth.ok) {
          logDiag(`in-channel auth: ${auth.logDetail}: socket cut`)
          rateLimiter.recordFailure(clientIp)
          bridge.e2e.sendControl({ type: 'auth.fail', reason: auth.reason })
          cut()
          return
        }
        authOk = true
        authedDevice = auth.device
        clearTimeout(authGuard)
        rateLimiter.clear(clientIp)
        activeGatewaySockets.add(clientSocket)
        socketTokens.set(clientSocket, auth.token)
        bridge.connectUpstream()
      },
      cut,
    })
    const { e2e } = bridge

    activeE2E.add(e2e)

    const feedClientChunk = (chunk, allowDirectWrite) => {
      try {
        const out = e2e.onClientChunk(chunk) ?? Buffer.alloc(0)
        if (e2e.active && !wasActive) {
          wasActive = true
          clearTimeout(e2eGuard)
        }
        if (out.length > 0 && !closed) {
          const up = bridge.getUpstream()
          if (allowDirectWrite && up) up.write(out)
          else pendingBuffer.push(out)
        }
      } catch {
        cut()
      }
    }

    clientSocket.on('data', c => feedClientChunk(c, true))
    if (head && head.length > 0) {
      feedClientChunk(head, false)
    }
  }

  handler.close = () => {
    try {
      unsubReopen?.()
    } catch {}
    fallbackServeSockets.clear()
    for (const sock of [...liveUpgrades]) {
      try {
        sock.destroy()
      } catch {}
    }
    liveUpgrades.clear()
  }
  return handler
}
