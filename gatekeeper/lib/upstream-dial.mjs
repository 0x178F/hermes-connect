import crypto from 'node:crypto'
import net from 'node:net'

import { LOOPBACK_HOST, MAX_UPSTREAM_HANDSHAKE_BYTES } from './constants.mjs'
import { gatewayTicketDialRequest } from './gateway-upstream.mjs'
import { popMessage, verifyDevicePop } from './pop.mjs'
import { normalizeState, readStateFile, resolveStatePath } from './state.mjs'
import { createTokenVerifier } from './tokens.mjs'

const DEFAULT_UPSTREAM_HANDSHAKE_TIMEOUT_MS = 10_000

/** Rebuilt per request so device revocations and --reset take effect without restart. */
export function buildDeviceTokenVerifier({ activeToken, statePath = resolveStatePath() }) {
  const state = normalizeState(readStateFile(statePath) ?? undefined)
  return createTokenVerifier({
    activeToken: state.pairToken || activeToken,
    trustedDevices: state.trustedDevices,
  })
}

/** Verifies an in-channel `auth.token` frame's pinned device token and Ed25519 PoP signature. */
export function verifyInChannelAuth({ frame, sessionSid, activeToken, statePath }) {
  const presented = String(frame?.token ?? '')
  const verifier = buildDeviceTokenVerifier({ activeToken, statePath })
  const device = verifier.findPinnedDevice(presented)
  if (!device) {
    return {
      ok: false,
      reason: 'invalid-token',
      logDetail: 'invalid device token',
    }
  }
  if (!device.popKey) {
    return {
      ok: false,
      reason: 'pop',
      logDetail: 'device missing mandatory popKey',
    }
  }
  const message = popMessage(sessionSid, presented)
  if (!verifyDevicePop(device.popKey, message, frame?.sig)) {
    const sigLen = String(frame?.sig ?? '').length
    const sigHead = String(frame?.sig ?? '').slice(0, 6)
    return {
      ok: false,
      reason: 'pop',
      logDetail: `PoP signature invalid (sig-len=${sigLen} head=${sigHead || '-'} sid-len=${String(sessionSid).length} keyHead=${String(device.popKey).slice(0, 6)})`,
    }
  }
  return { ok: true, device, token: presented }
}

/** Opens a loopback WebSocket upgrade connection to the local serve leg. */
function dialServeLeg({ targetPort, token }) {
  const up = net.connect(targetPort, LOOPBACK_HOST, () => {
    up.write(
      `GET /api/ws?token=${encodeURIComponent(token)} HTTP/1.1\r\n` +
        `Host: ${LOOPBACK_HOST}:${targetPort}\r\n` +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\n` +
        'Sec-WebSocket-Version: 13\r\n\r\n',
    )
  })
  return up
}

/** Opens a loopback WebSocket upgrade connection to the canonical gateway leg using a ticket. */
function dialGatewayLeg({ apiOrigin, ticket }) {
  const { host, port } = apiOrigin
  // Build and validate the upgrade request synchronously before opening the
  // socket so invalid origins/tickets reject via the caller's fallback path
  // instead of crashing inside net.connect's 'connect' event callback.
  const reqBytes = gatewayTicketDialRequest({ host, port, ticket })
  const up = net.connect(port, host, () => {
    up.write(reqBytes)
  })
  return up
}

/**
 * Connects to the canonical gateway upstream when available and falls back to
 * the loopback serve leg if ticket minting or the gateway upgrade fails.
 */
export function connectWithFallback({
  gatewayUpstream = null,
  targetPort,
  resolveUpstreamToken,
  dials,
  isClosed,
  logDiag,
  logPrefix = 'in-channel auth',
  handshakeTimeoutMs = DEFAULT_UPSTREAM_HANDSHAKE_TIMEOUT_MS,
  onAttached,
  onUpstreamData,
  onUpstreamFail,
  onUpstreamClose,
}) {
  let attachedSocket = null

  const attachUpstream = (up, leg) => {
    up.setNoDelay?.(true)
    dials.add(up)
    up.on('close', () => dials.delete(up))
    let upstreamHandshake = false
    let attached = false
    let settled = false
    let hsBuf = Buffer.alloc(0)

    const clearUpstreamTimer = () => {
      if (upstreamTimer) {
        clearTimeout(upstreamTimer)
        upstreamTimer = null
      }
    }

    const failBeforeAttach = (reason = 'dial refused') => {
      clearUpstreamTimer()
      if (settled || isClosed()) return
      settled = true
      if (leg === 'gateway' && !attachedSocket) {
        gatewayUpstream?.invalidate?.(reason)
        logDiag(`${logPrefix}: gateway leg ${reason}: retrying on serve leg`)
        up.destroy()
        startServeLeg()
        return
      }
      logDiag(`${logPrefix}: upstream ${reason}`)
      up.destroy()
      onUpstreamFail(reason)
    }

    let upstreamTimer = setTimeout(() => {
      if (!attached && !settled && !isClosed()) {
        failBeforeAttach('handshake timeout')
      }
    }, handshakeTimeoutMs)
    upstreamTimer.unref?.()
    up.on('close', clearUpstreamTimer)

    up.on('data', chunk => {
      if (!upstreamHandshake) {
        hsBuf = Buffer.concat([hsBuf, chunk])
        const sep = hsBuf.indexOf('\r\n\r\n')
        if (sep === -1) {
          if (hsBuf.length > MAX_UPSTREAM_HANDSHAKE_BYTES) {
            failBeforeAttach('response headers too large')
          }
          return
        }
        if (sep > MAX_UPSTREAM_HANDSHAKE_BYTES) {
          failBeforeAttach('response headers too large')
          return
        }
        const lineEnd = hsBuf.indexOf('\r\n')
        const statusLine = hsBuf
          .subarray(0, lineEnd === -1 || lineEnd > sep ? sep : lineEnd)
          .toString('ascii')
        const rest = hsBuf.subarray(sep + 4)
        hsBuf = Buffer.alloc(0)
        upstreamHandshake = true
        if (!/^HTTP\/1\.1 101\b/.test(statusLine)) {
          failBeforeAttach('non-101 upgrade response')
          return
        }
        if (isClosed()) {
          clearUpstreamTimer()
          up.destroy()
          return
        }
        clearUpstreamTimer()
        attachedSocket = up
        attached = true
        settled = true
        onAttached({ upstream: up, leg, rest })
        return
      }
      onUpstreamData(chunk)
    })

    up.on('error', err => {
      if (!attached) {
        const code = err?.code || err?.message || 'error'
        failBeforeAttach(`dial error (${code})`)
        return
      }
      onUpstreamClose()
    })
    up.on('end', () => {
      if (!attached) {
        failBeforeAttach('closed before 101')
        return
      }
      onUpstreamClose()
    })
    up.on('close', () => {
      if (!attached) {
        failBeforeAttach('closed before 101')
        return
      }
      onUpstreamClose()
    })
  }

  const startServeLeg = () => {
    void resolveUpstreamToken()
      .then(effTok => {
        if (isClosed()) return
        const up = dialServeLeg({ targetPort, token: effTok })
        attachUpstream(up, 'serve')
      })
      .catch(() => {
        if (isClosed()) return
        logDiag(`${logPrefix}: serve token lookup failed`)
        onUpstreamFail('serve token lookup failed')
      })
  }

  if (gatewayUpstream) {
    gatewayUpstream
      .mintInteractive()
      .then(({ ticket }) => {
        if (isClosed()) return
        const up = dialGatewayLeg({ apiOrigin: gatewayUpstream.apiOrigin, ticket })
        attachUpstream(up, 'gateway')
      })
      .catch(err => {
        if (isClosed()) return
        logDiag(
          `${logPrefix}: gateway upstream unavailable (${err?.message || err}): falling back to serve leg`,
        )
        startServeLeg()
      })
    return
  }

  startServeLeg()
}
