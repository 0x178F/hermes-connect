import { loadOrCreateE2EKeys } from './e2e-primitives.mjs'
import { readJsonBody, sendJson } from './http-routes.mjs'
import { normalizeRateLimitKey } from './rate-limit.mjs'
import {
  createPendingByteBuffer,
  createSessionBridge,
  ensurePreAuthCapacity,
} from './session-bridge.mjs'
import { verifyInChannelAuth } from './upstream-dial.mjs'
import { FRAME_OP, buildFrame, parseFrames } from './ws-frames.mjs'

const MAX_WATCH_STREAMS = 8
const MAX_CLIENT_WRITABLE_BYTES = 16 * 1024 * 1024
const MAX_PENDING_FRAMES = 64
const MAX_PENDING_BYTES = 1024 * 1024
const MAX_HELLO_BODY_BYTES = 8 * 1024
const MAX_SEND_BODY_BYTES = 256 * 1024
const MAX_BATCH_FRAMES = 32
const WATCH_AUTH_TIMEOUT_MS = 10_000
const WATCH_KEEPALIVE_MS = 20_000

export function createWatchStreamHandler({
  activeToken,
  targetPort,
  statePath,
  gatewayUpstream = null,
  rateLimiter,
  resolveUpstreamToken,
  activeGatewaySockets,
  socketTokens,
  logDiag,
}) {
  const streams = new Map()
  const fallbackServeHandles = new Set()

  const unsubReopen = gatewayUpstream?.onReopen?.(() => {
    if (fallbackServeHandles.size === 0) return
    logDiag(
      `gateway upstream reopened: closing ${fallbackServeHandles.size} watch serve-fallback stream(s)`,
    )
    for (const handle of [...fallbackServeHandles]) {
      fallbackServeHandles.delete(handle)
      try {
        handle.destroy()
      } catch {}
    }
  })

  function rejectBrowserOrigin(req, res, clientIp) {
    if (req.headers?.origin) {
      rateLimiter.recordFailure(clientIp)
      sendJson(res, 403, { ok: false, error: 'forbidden_origin' })
      return true
    }
    return false
  }

  function handleStreamOpen(req, res, clientIp) {
    if (rejectBrowserOrigin(req, res, clientIp)) return
    readJsonBody(
      req,
      MAX_HELLO_BODY_BYTES,
      (parseErr, hello) => {
        if (res.destroyed || res.writableEnded) return
        if (
          parseErr ||
          !hello ||
          typeof hello !== 'object' ||
          Array.isArray(hello) ||
          hello.type !== 'e2e.hello' ||
          hello.v !== 2 ||
          typeof hello.eph !== 'string' ||
          Buffer.from(hello.eph, 'base64url').length !== 32
        ) {
          rateLimiter.recordFailure(clientIp)
          sendJson(res, 400, { ok: false, error: 'invalid_hello' })
          return
        }

        let authedStreams = 0
        for (const [, session] of streams) {
          if (session.isAuthed()) authedStreams += 1
        }
        if (authedStreams >= MAX_WATCH_STREAMS) {
          logDiag('watch stream cap reached: refused')
          sendJson(res, 503, { ok: false, error: 'too_many_streams' })
          return
        }

        const clientIpKey = normalizeRateLimitKey(clientIp)

        let sid = null
        let closed = false
        let headersSent = false
        let bufferedSse = []
        let bridge = null
        let authOk = false
        let authedDevice = null
        const dials = new Set()
        let keepaliveTimer = null
        let authGuard = null
        let e2e = null

        const handle = {
          clientIpKey,
          destroy: () => cut(),
          isAuthed: () => authOk,
          isClosed: () => closed,
          feedFrame: null,
        }

        const cut = () => {
          if (closed) return
          closed = true
          if (authGuard) clearTimeout(authGuard)
          if (keepaliveTimer) {
            clearInterval(keepaliveTimer)
            keepaliveTimer = null
          }
          if (sid) streams.delete(sid)
          activeGatewaySockets.delete(handle)
          socketTokens.delete(handle)
          fallbackServeHandles.delete(handle)
          bridge?.destroyUpstream()
          for (const up of dials) up.destroy()
          if (!res.destroyed && !res.writableEnded) {
            try {
              res.destroy()
            } catch {}
          }
        }

        const pendingBuffer = createPendingByteBuffer({
          maxFrames: MAX_PENDING_FRAMES,
          maxBytes: MAX_PENDING_BYTES,
          onOverflow: () => {
            logDiag('watch stream pending buffer cap exceeded: stream cut')
            cut()
          },
        })

        const writeSseText = text => {
          if (closed || res.writableEnded || res.destroyed) return
          if (bufferedSse) {
            bufferedSse.push(text)
            return
          }
          try {
            if (!headersSent) {
              headersSent = true
              req.setTimeout?.(0)
              res.setTimeout?.(0)
              req.socket?.setTimeout?.(0)
              req.socket?.setNoDelay?.(true)
              res.writeHead(200, {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache, no-transform',
                Connection: 'keep-alive',
                'X-Accel-Buffering': 'no',
              })
              res.flushHeaders?.()
            }
            const chunk = `data: ${text}\n\n`
            if ((res.writableLength || 0) + chunk.length > MAX_CLIENT_WRITABLE_BYTES) {
              logDiag('watch stream write backpressure over limit: stream cut')
              cut()
              return
            }
            res.write(chunk)
          } catch {
            cut()
          }
        }

        const writeClientWsBuf = buf => {
          if (closed || !buf || buf.length === 0) return
          try {
            // Locally constructed E2E frames can carry up to 8 MiB sealed previews (~14 MiB JSON).
            const { frames } = parseFrames(buf, { maxPayload: Infinity })
            for (const f of frames) {
              if (f.opcode === FRAME_OP.TEXT) {
                writeSseText(f.payload.toString('utf8'))
              }
            }
          } catch {
            cut()
          }
        }

        authGuard = setTimeout(() => {
          if (!authOk) {
            logDiag('watch stream auth timeout: stream cut')
            rateLimiter.recordFailure(clientIp)
            cut()
          }
        }, WATCH_AUTH_TIMEOUT_MS)
        authGuard.unref?.()

        let violationRecorded = false
        let decryptErrors = 0
        let e2eKeys
        try {
          e2eKeys = loadOrCreateE2EKeys(statePath)
        } catch (err) {
          logDiag(`watch stream e2e key load failed: ${err?.message || err}: stream cut`)
          if (!res.writableEnded) sendJson(res, 503, { ok: false, error: 'e2e_unavailable' })
          cut()
          return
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
          logPrefix: 'watch stream',
          e2eErrorPrefix: 'watch stream e2e frame rejected:',
          sendToClient: writeClientWsBuf,
          bufferPending: bytes => pendingBuffer.push(bytes),
          drainPending: up => pendingBuffer.drain(up),
          getAuthContext: () => ({ authOk, authedDevice }),
          onServeFallback: () => fallbackServeHandles.add(handle),
          onE2EError: () => {
            decryptErrors += 1
          },
          onViolation: reason => {
            logDiag(`watch stream ${reason}: stream cut`)
            if (!authOk && !violationRecorded) {
              violationRecorded = true
              rateLimiter.recordFailure(clientIp)
            }
            if (!headersSent && !res.writableEnded) {
              sendJson(res, 400, { ok: false, error: 'handshake_rejected' })
            }
            cut()
          },
          onAuthToken: (frame, sessionSid) => {
            if (authOk) return
            const auth = verifyInChannelAuth({ frame, sessionSid, activeToken, statePath })
            if (!auth.ok) {
              logDiag(`watch stream auth: ${auth.logDetail}: stream cut`)
              rateLimiter.recordFailure(clientIp)
              e2e.sendControl({ type: 'auth.fail', reason: auth.reason })
              cut()
              return
            }
            authOk = true
            authedDevice = auth.device
            clearTimeout(authGuard)
            rateLimiter.clear(clientIp)
            activeGatewaySockets.add(handle)
            socketTokens.set(handle, auth.token)
            bridge.connectUpstream()
          },
          cut,
        })
        e2e = bridge.e2e

        handle.feedFrame = frameObj => {
          if (closed) return false
          const errBefore = decryptErrors
          try {
            const wsFrame = buildFrame(FRAME_OP.TEXT, JSON.stringify(frameObj), { mask: true })
            const out = e2e.onClientChunk(wsFrame) ?? Buffer.alloc(0)
            if (decryptErrors > errBefore) {
              if (!authOk && !violationRecorded) {
                violationRecorded = true
                rateLimiter.recordFailure(clientIp)
              }
              cut()
              return false
            }
            if (out.length > 0 && !closed) {
              const up = bridge.getUpstream()
              if (up) up.write(out)
              else pendingBuffer.push(out)
            }
            return !closed
          } catch {
            cut()
            return false
          }
        }

        res.on('close', cut)
        res.on('error', cut)
        req.on('error', cut)

        // Feed the e2e.hello handshake immediately -> writes SSE headers + e2e.ready
        const helloWs = buildFrame(FRAME_OP.TEXT, JSON.stringify(hello), { mask: true })
        try {
          e2e.onClientChunk(helloWs)
        } catch {
          cut()
        }

        if (closed || !e2e.active || !e2e.sid) {
          if (!violationRecorded) {
            violationRecorded = true
            rateLimiter.recordFailure(clientIp)
          }
          if (!headersSent && !res.writableEnded) {
            sendJson(res, 400, { ok: false, error: 'handshake_rejected' })
          }
          cut()
          return
        }

        const hasCapacity = ensurePreAuthCapacity({
          collection: streams,
          maxTotal: MAX_WATCH_STREAMS,
          clientIpKey,
          isAuthed: ([, session]) => session.isAuthed(),
          getIpKey: ([, session]) => session.clientIpKey,
          destroy: ([, session]) => session.destroy(),
        })
        if (!hasCapacity) {
          logDiag('watch stream cap reached: refused')
          if (!headersSent && !res.writableEnded) {
            sendJson(res, 503, { ok: false, error: 'too_many_streams' })
          }
          cut()
          return
        }

        const initialEvents = bufferedSse
        bufferedSse = null
        for (const text of initialEvents) {
          writeSseText(text)
        }
        if (closed || res.destroyed || res.writableEnded) {
          cut()
          return
        }

        sid = e2e.sid
        streams.set(sid, handle)
        logDiag(`watch stream opened sid=${sid.slice(0, 8)}`)

        keepaliveTimer = setInterval(() => {
          if (closed || res.writableEnded || res.destroyed) return
          try {
            res.write(': keepalive\n\n')
          } catch {
            cut()
          }
        }, WATCH_KEEPALIVE_MS)
        keepaliveTimer.unref?.()
      },
      () => {
        rateLimiter.recordFailure(clientIp)
      },
    )
  }

  function handleStreamSend(req, res, clientIp) {
    if (rejectBrowserOrigin(req, res, clientIp)) return
    readJsonBody(
      req,
      MAX_SEND_BODY_BYTES,
      (parseErr, body) => {
        if (parseErr || !body || typeof body !== 'object' || Array.isArray(body)) {
          rateLimiter.recordFailure(clientIp)
          sendJson(res, 400, { ok: false, error: 'invalid_json' })
          return
        }

        let sid = ''
        let frames = []
        if (body.type === 'e2e.data' && typeof body.sid === 'string') {
          sid = body.sid
          frames = [body]
        } else if (typeof body.sid === 'string' && Array.isArray(body.frames)) {
          sid = body.sid
          frames = body.frames
        } else {
          rateLimiter.recordFailure(clientIp)
          sendJson(res, 400, { ok: false, error: 'invalid_payload' })
          return
        }

        if (!sid || frames.length === 0 || frames.length > MAX_BATCH_FRAMES) {
          rateLimiter.recordFailure(clientIp)
          sendJson(res, 400, { ok: false, error: 'invalid_batch' })
          return
        }

        const session = streams.get(sid)
        if (!session || session.isClosed()) {
          if (!session) rateLimiter.recordFailure(clientIp)
          sendJson(res, 410, { ok: false, error: 'session_gone' })
          return
        }

        for (const frame of frames) {
          if (
            !frame ||
            typeof frame !== 'object' ||
            Array.isArray(frame) ||
            frame.type !== 'e2e.data' ||
            typeof frame.ct !== 'string'
          ) {
            rateLimiter.recordFailure(clientIp)
            sendJson(res, 400, { ok: false, error: 'invalid_frame' })
            return
          }
          if (frame.sid && frame.sid !== sid) {
            rateLimiter.recordFailure(clientIp)
            sendJson(res, 400, { ok: false, error: 'sid_mismatch' })
            return
          }
          const ok = session.feedFrame({ type: 'e2e.data', sid, ct: frame.ct })
          if (!ok) {
            sendJson(res, 401, { ok: false, error: 'rejected' })
            return
          }
        }

        sendJson(res, 200, { ok: true })
      },
      () => {
        rateLimiter.recordFailure(clientIp)
      },
    )
  }

  const handler = (req, res, clientIp, urlPath) => {
    if (req.method === 'POST' && urlPath === '/api/watch/stream') {
      handleStreamOpen(req, res, clientIp)
      return true
    }
    if (req.method === 'POST' && urlPath === '/api/watch/send') {
      handleStreamSend(req, res, clientIp)
      return true
    }
    return false
  }

  handler.close = () => {
    try {
      unsubReopen?.()
    } catch {}
    for (const session of [...streams.values()]) {
      try {
        session.destroy()
      } catch {}
    }
    streams.clear()
    fallbackServeHandles.clear()
  }

  return handler
}
