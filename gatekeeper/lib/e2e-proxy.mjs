// Frame-level E2E proxy for the gatekeeper WS relay.
// Rejects plaintext frames before e2e.hello; after the handshake, every text
// frame in both directions is sealed and opened transparently.

import {
  PRE_AUTH_FRAME_LIMIT_BYTES,
  UPSTREAM_MAX_FRAME_BYTES,
} from './constants.mjs'
import { createE2EServer } from './e2e-channel.mjs'
import {
  FRAME_OP,
  OP_BINARY,
  OP_PING,
  OP_PONG,
  buildFrame,
  parseFrames,
  peekFrameMinBytes,
} from './ws-frames.mjs'

const { TEXT, CLOSE } = FRAME_OP

// Explicit allowlist of client-initiated RPC methods permitted through the
// gatekeeper. Prevents a profile-pinned device from calling host-wide admin
// RPCs (e.g. profiles.describe, profiles.create, shell.exec, cli.exec) that
// ignore params.profile on the upstream serve leg.
export const ALLOWED_CLIENT_METHODS = new Set([
  'approval.pending',
  'approval.received',
  'approval.respond',
  'clarify.lock',
  'clarify.respond',
  'client.capabilities',
  'command.dispatch',
  'complete.slash',
  'config.set',
  'file.attach',
  'image.attach_bytes',
  'model.options',
  'ping',
  'preview.fetch',
  'process.list',
  'process.stop',
  'profiles.list',
  'prompt.submit',
  'push.register',
  'push.unregister',
  'reload.env',
  'reload.mcp',
  'rendezvous.info',
  'session.active_list',
  'session.create',
  'session.detach',
  'session.events.since',
  'session.history',
  'session.interrupt',
  'session.list',
  'session.mutate',
  'session.resume',
  'session.transcript',
  'skills.reload',
  'slash.exec',
  'subagent.list',
  'subagent.roster',
])

const ALLOWED_CONFIG_SET_KEYS = new Set(['theme', 'reasoning'])

// Every forwarded RPC is profile-pinned by default; only methods without a
// profile field in the wire contract are exempt (cross-checked by tests).
export const PROFILE_EXEMPT_METHODS = new Set([
  'client.capabilities',
  'ping',
  'profiles.list',
])

// Strip or translate canonical-only RPC fields when riding the fallback serve leg.
const SERVE_STRIP_KEYS = {
  'session.list': ['picker', 'scope', 'query', 'cursor', 'workspace'],
  'prompt.submit': ['submission_id', 'attachments'],
  'session.interrupt': ['execution_generation'],
  'approval.respond': ['execution_generation'],
  'approval.received': ['profile'],
  'clarify.lock': ['profile'],
  'reload.mcp': ['profile'],
  'session.detach': ['profile'],
}

export function serveCompatibleRequest(plain, isServeLeg) {
  if (!isServeLeg || !plain || typeof plain.method !== 'string') return plain
  const stripKeys = SERVE_STRIP_KEYS[plain.method]
  if (!stripKeys || !plain.params || typeof plain.params !== 'object') return plain
  const params = { ...plain.params }
  let changed = false
  for (const key of stripKeys) {
    if (key in params) {
      delete params[key]
      changed = true
    }
  }
  if (plain.method === 'approval.respond' && 'prompt_id' in params) {
    if (!('request_id' in params)) {
      params.request_id = params.prompt_id
    }
    delete params.prompt_id
    changed = true
  }
  return changed ? { ...plain, params } : plain
}

// Pre-auth held frames are unauthenticated bytes; cap them so a peer that
// completes e2e.hello but never authenticates cannot balloon memory (the
// per-socket queue limits only see frames that reach onClientChunk output).
const MAX_HELD_FRAMES = 16
const MAX_WS_FRAGMENTS = 64

function readHeaderSlice(chunks, totalBytes) {
  if (totalBytes < 2 || chunks.length === 0) return null
  if (chunks[0].length >= 14 || chunks.length === 1) return chunks[0]
  const out = Buffer.allocUnsafe(Math.min(14, totalBytes))
  let offset = 0
  for (const chunk of chunks) {
    const take = Math.min(chunk.length, out.length - offset)
    chunk.copy(out, offset, 0, take)
    offset += take
    if (offset >= out.length) break
  }
  return out
}

export function createE2EProxy({ staticPrivateKey, sendToClient, sendToUpstream, onClientPlaintext, onAuthToken, onHeldRelease, onE2EError, onDebug, onViolation, onClientClose, onUpstreamClose, normalizeRequest, normalizeResponse, isServeLeg }) {
  const server = createE2EServer(staticPrivateKey)
  let sid = null
  let helloRejected = false
  let lastClientActivityAt = 0
  let authedProfile = null
  // Non-auth RPC frames arriving before in-channel auth completes are held here
  // until a profile is pinned (`auth.token` is dispatched earlier before this guard).
  let heldPinned = []
  let clientChunks = []
  let clientTotal = 0
  let clientFragChunks = null
  let clientFragTotal = 0
  let upstreamChunks = []
  let upstreamTotal = 0
  let upstreamFragChunks = null
  let upstreamFragTotal = 0

  let violationCount = 0
  let consecutiveDecryptErrors = 0

  function violation(reason) {
    violationCount += 1
    if (onViolation) {
      try {
        onViolation(reason)
      } catch {}
    }
    // Empty Buffer, never null: violation results flow into onClientChunk's
    // return value, which the server writes without a null check.
    return Buffer.alloc(0)
  }

  /**
   * Enforces profile pinning for live and post-auth held frames. Returns a
   * masked upstream WebSocket frame, an empty Buffer on violation, or null if
   * held or consumed locally.
   */
  function pinnedGuardAndSeal(plain) {
    if (!plain || typeof plain !== 'object' || Array.isArray(plain)) {
      return violation('RPC frame must be a JSON object')
    }
    if (!authedProfile) {
      if (heldPinned.length >= MAX_HELD_FRAMES) {
        return violation('pre-auth frame flood: held queue over limit')
      }
      heldPinned.push(plain)
      return null
    }
    if (plain.method !== undefined && typeof plain.method !== 'string') {
      return violation('RPC method must be a string')
    }
    if (typeof plain.method === 'string') {
      if (!ALLOWED_CLIENT_METHODS.has(plain.method)) {
        return violation(`RPC method "${plain.method}" is not permitted`)
      }
      if (plain.params != null && (typeof plain.params !== 'object' || Array.isArray(plain.params))) {
        return violation('RPC params must be an object, null or omitted')
      }
      if (plain.method === 'config.set') {
        const key = plain.params?.key
        if (typeof key !== 'string' || !ALLOWED_CONFIG_SET_KEYS.has(key)) {
          return violation(`config.set key "${String(key ?? '')}" is not permitted`)
        }
      }
      if (plain.method === 'file.attach' && plain.params) {
        if ('path' in plain.params || 'staged_upload' in plain.params) {
          return violation('file.attach must upload via data_url, not host paths')
        }
      }
      if (plain.method === 'reload.mcp' && authedProfile !== 'default' && isServeLeg?.()) {
        return violation('reload.mcp on the legacy serve leg is restricted to the default profile')
      }
      if (!PROFILE_EXEMPT_METHODS.has(plain.method)) {
        if (!(typeof plain.params?.profile === 'string' && plain.params.profile)) {
          plain = { ...plain, params: { ...plain.params, profile: authedProfile } }
        }
      }
    }
    if (plain.params && typeof plain.params.profile === 'string') {
      // Profile pinning: a device is paired into exactly one profile, and
      // its derived token is only valid there. The upstream cannot see the
      // device identity (we swap in the upstream token), so this is the
      // enforcement point for that boundary.
      if (plain.params.profile !== authedProfile) {
        return violation(
          `RPC asked for profile "${plain.params.profile}" but the device is paired to "${authedProfile}"`,
        )
      }
    }
    if (normalizeRequest) {
      try {
        // Leg-aware param normalization runs AFTER profile pinning so canonical
        // calls retain their verified profile while legacy serve-leg calls strip
        // unsupported keys cleanly.
        const next = normalizeRequest(plain)
        if (next && typeof next === 'object' && !Array.isArray(next)) plain = next
      } catch (err) {
        onE2EError?.(err)
      }
    }
    if (onClientPlaintext) {
      try {
        // A handler may consume a frame by returning false (handled
        // entirely at the gatekeeper, nothing forwarded upstream).
        if (onClientPlaintext(plain) === false) return null
      } catch {}
    }
    return buildFrame(TEXT, JSON.stringify(plain), { mask: true })
  }

  function releaseHeldAfterAuth() {
    if (!heldPinned.length) return
    const before = violationCount
    const held = heldPinned
    heldPinned = []
    const released = []
    for (const plain of held) {
      const frame = pinnedGuardAndSeal(plain)
      if (violationCount !== before) return
      if (frame && frame.length > 0) released.push(frame)
    }
    if (released.length && onHeldRelease) {
      try {
        onHeldRelease(released)
      } catch {}
    }
  }

  function handleTextToUpstream(payload) {
    let obj = null
    try {
      obj = JSON.parse(payload.toString('utf8'))
    } catch {
      obj = null
    }

    if (obj && obj.type === 'e2e.hello') {
      if (sid) return null
      let handled = null
      try {
        handled = server.handleHello(obj)
      } catch {
        // A malformed ephemeral key (e.g. a low-order X25519 point) must never
        // crash the gatekeeper; treat it as a rejected hello.
        handled = null
      }
      if (handled) {
        sid = handled.sessionId
        sendToClient(
          buildFrame(TEXT, JSON.stringify(handled.reply), { mask: false }),
        )
        return null // nothing to forward upstream
      }
      helloRejected = true
      return violation('invalid e2e.hello handshake')
    }

    if (sid && obj && obj.type === 'e2e.data') {
      // The client stamps each sealed frame with its view of the session id;
      // a PoP signature is computed over that same value, so a mismatch here
      // would invalidate every signature.
      if (obj.sid !== undefined && String(obj.sid) !== String(sid) && onDebug) {
        try {
          onDebug(
            `e2e.data sid mismatch: frame=${String(obj.sid).slice(0, 10)} session=${String(sid).slice(0, 10)}`,
          )
        } catch {}
      }
      try {
        const plain = server.open(sid, obj)
        consecutiveDecryptErrors = 0
        // Only authenticated, AEAD-verified client frames prove liveness.
        lastClientActivityAt = Date.now()
        // In-channel auth: the device token travels inside the sealed
        // envelope; it is consumed here and never relayed upstream.
        if (plain && plain.type === 'auth.token') {
          if (onAuthToken) {
            try {
              onAuthToken(plain, sid)
            } catch (err) {
              onE2EError?.(err)
              return violation('auth handler failed')
            }
          }
          return null
        }
        return pinnedGuardAndSeal(plain)
      } catch (err) {
        if (onE2EError) {
          try {
            onE2EError(err)
          } catch {}
        }
        consecutiveDecryptErrors += 1
        if (consecutiveDecryptErrors >= 3) {
          return violation('e2e decrypt error burst')
        }
        return null // undecryptable: drop
      }
    }

    // Post-handshake only sealed frames may pass; pre-handshake only e2e.hello.
    if (sid) return null
    return violation('plaintext frame before e2e handshake')
  }

  let loggedUnsealableUpstream = false
  let loggedBinaryUpstream = false
  function handleTextToClient(payload) {
    // Fail-closed: upstream frames are never emitted before an E2E session exists.
    if (!sid) return null
    let obj = null
    try {
      obj = JSON.parse(payload.toString('utf8'))
    } catch {
      if (!loggedUnsealableUpstream) {
        loggedUnsealableUpstream = true
        onE2EError?.(`dropped non-JSON upstream TEXT frame (bytes=${payload.length})`)
      }
      return null
    }
    if (normalizeResponse) {
      try {
        const next = normalizeResponse(obj)
        if (next && typeof next === 'object' && !Array.isArray(next) && next !== obj) {
          payload = Buffer.from(JSON.stringify(next), 'utf8')
        }
      } catch (err) {
        onE2EError?.(err)
      }
    }
    try {
      const sealed = server.sealBytes(sid, payload)
      return buildFrame(TEXT, JSON.stringify(sealed), { mask: false })
    } catch {
      if (!loggedUnsealableUpstream) {
        loggedUnsealableUpstream = true
        onE2EError?.('dropped upstream TEXT frame that could not be sealed')
      }
      return null
    }
  }

  return {
    /** Client -> upstream. Returns bytes to write upstream (may be empty). */
    onClientChunk(chunk) {
      if (chunk.length > 0) {
        clientChunks.push(chunk)
        clientTotal += chunk.length
      }
      // Cap pre-auth buffering to 64 KiB; post-auth allows 16 MiB payloads so
      // 8 MiB file.attach uploads survive base64 + E2E framing overhead.
      if (clientTotal > (authedProfile ? 18 * 1024 * 1024 : PRE_AUTH_FRAME_LIMIT_BYTES)) {
        try {
          onViolation?.('client buffer cap exceeded: connection cut')
        } catch {}
        clientChunks = []
        clientTotal = 0
        return Buffer.alloc(0)
      }
      const clientMaxPayload = authedProfile ? 16 * 1024 * 1024 : PRE_AUTH_FRAME_LIMIT_BYTES
      const clientHeader = readHeaderSlice(clientChunks, clientTotal)
      if (clientHeader) {
        const minNeeded = peekFrameMinBytes(clientHeader, {
          maxPayload: clientMaxPayload,
          requireMasked: true,
        })
        if (minNeeded > clientTotal) return Buffer.alloc(0)
      }
      const clientBuf =
        clientChunks.length === 1
          ? clientChunks[0]
          : Buffer.concat(clientChunks, clientTotal)
      let parsed
      try {
        // Pre-auth: tight 64 KiB cap (unauthenticated surface). Post-auth the
        // phone legitimately sends multi-MiB base64 attachments.
        parsed = parseFrames(clientBuf, {
          maxPayload: clientMaxPayload,
          requireMasked: true,
        })
      } catch {
        try {
          onViolation?.('invalid or oversized client WS frame: connection cut')
        } catch {}
        clientChunks = []
        clientTotal = 0
        return Buffer.alloc(0)
      }
      const { frames, rest } = parsed
      clientChunks = rest.length > 0 ? [rest] : []
      clientTotal = rest.length
      const out = []
      for (const f of frames) {
        if (f.opcode === CLOSE) {
          // A graceful client close must not be proxied upstream: answer it
          // by tearing both legs down, or the socket lingers half-open.
          try {
            onClientClose?.()
          } catch {}
          return Buffer.alloc(0)
        }
        if (f.opcode === OP_PING) {
          // Do not answer unauthenticated pings before E2E handshake.
          if (!sid) continue
          // Keepalives are answered by the gatekeeper (RFC 6455 §5.5.2).
          // The return value of onClientChunk is written upstream, so the pong
          // must go directly to the client.
          sendToClient(buildFrame(OP_PONG, f.payload, { mask: false }))
          continue
        }
        if (f.opcode === OP_PONG) continue
        let textPayload = null
        if (f.opcode === TEXT) {
          if (clientFragChunks !== null) {
            clientFragChunks = null
            clientFragTotal = 0
            return violation('interleaved TEXT frame during fragmented message')
          }
          if (!f.fin) {
            clientFragChunks = [f.payload]
            clientFragTotal = f.payload.length
            continue
          }
          textPayload = f.payload
        } else if (f.opcode === 0x0 && clientFragChunks !== null) {
          if (!f.fin && f.payload.length === 0) {
            clientFragChunks = null
            clientFragTotal = 0
            return violation('empty non-final WS continuation frame: connection cut')
          }
          clientFragTotal += f.payload.length
          if (clientFragTotal > clientMaxPayload || clientFragChunks.length >= MAX_WS_FRAGMENTS) {
            clientFragChunks = null
            clientFragTotal = 0
            return violation('oversized fragmented WS frame: connection cut')
          }
          clientFragChunks.push(f.payload)
          if (!f.fin) continue
          textPayload = Buffer.concat(clientFragChunks, clientFragTotal)
          clientFragChunks = null
          clientFragTotal = 0
        } else {
          // Reject binary, uninitiated continuation, and reserved opcodes.
          return violation(
            f.opcode === OP_BINARY
              ? 'BINARY frame from client: only sealed TEXT is accepted'
              : `unexpected WS opcode 0x${f.opcode.toString(16)} from client`,
          )
        }
        const before = violationCount
        const sealedFrame = handleTextToUpstream(textPayload)
        if (violationCount !== before) return Buffer.alloc(0)
        if (sealedFrame && sealedFrame.length > 0) out.push(sealedFrame)
      }
      return Buffer.concat(out)
    },

    /** Upstream -> client. Returns bytes to write to the client. */
    onUpstreamChunk(chunk) {
      if (chunk.length > 0) {
        upstreamChunks.push(chunk)
        upstreamTotal += chunk.length
      }
      // Partial-frame accumulation cap: a >16MiB frame legitimately needs a
      // 16MiB buffer, but a never-completing dribble must not grow forever
      // (24 legs x unbounded = RSS blow-up).
      if (upstreamTotal > 20 * 1024 * 1024) {
        try {
          onViolation?.('upstream buffer cap exceeded: connection cut')
        } catch {}
        upstreamChunks = []
        upstreamTotal = 0
        return Buffer.alloc(0)
      }
      const upstreamHeader = readHeaderSlice(upstreamChunks, upstreamTotal)
      if (upstreamHeader) {
        const minNeeded = peekFrameMinBytes(upstreamHeader, {
          maxPayload: UPSTREAM_MAX_FRAME_BYTES,
        })
        if (minNeeded > upstreamTotal) return Buffer.alloc(0)
      }
      const upstreamBuf =
        upstreamChunks.length === 1
          ? upstreamChunks[0]
          : Buffer.concat(upstreamChunks, upstreamTotal)
      let parsed
      try {
        // Loopback upstream carries multi-MiB session transcripts (up to 16 MiB).
        parsed = parseFrames(upstreamBuf, { maxPayload: UPSTREAM_MAX_FRAME_BYTES })
      } catch (err) {
        // Cut the leg immediately on an oversize or malformed frame.
        try {
          onViolation?.(`upstream frame over limit (${String(err?.message ?? 'malformed').slice(0, 60)}): connection cut`)
        } catch {}
        upstreamChunks = []
        upstreamTotal = 0
        return Buffer.alloc(0)
      }
      const { frames, rest } = parsed
      upstreamChunks = rest.length > 0 ? [rest] : []
      upstreamTotal = rest.length
      const out = []
      for (const f of frames) {
        if (f.opcode === CLOSE) {
          if (out.length > 0) {
            sendToClient(Buffer.concat(out))
            out.length = 0
          }
          try {
            onUpstreamClose?.()
          } catch {}
          return Buffer.alloc(0)
        }
        if (f.opcode === OP_PING) {
          // uvicorn pings every 20s (dashboard.ws_ping_interval); answer at
          // the gatekeeper instead of relaying through a possibly-asleep
          // phone. Goes back up the upstream socket, not to the client.
          sendToUpstream?.(buildFrame(OP_PONG, f.payload, { mask: true }))
          continue
        }
        if (f.opcode === OP_PONG) continue
        let upstreamPayload = null
        if (f.opcode === TEXT) {
          if (upstreamFragChunks !== null) {
            upstreamFragChunks = null
            upstreamFragTotal = 0
          }
          if (!f.fin) {
            upstreamFragChunks = [f.payload]
            upstreamFragTotal = f.payload.length
            continue
          }
          upstreamPayload = f.payload
        } else if (f.opcode === 0x0 && upstreamFragChunks !== null) {
          upstreamFragTotal += f.payload.length
          if (
            upstreamFragTotal > UPSTREAM_MAX_FRAME_BYTES ||
            upstreamFragChunks.length >= MAX_WS_FRAGMENTS
          ) {
            upstreamFragChunks = null
            upstreamFragTotal = 0
            try {
              onViolation?.('upstream fragmented frame over limit: connection cut')
            } catch {}
            return Buffer.alloc(0)
          }
          upstreamFragChunks.push(f.payload)
          if (!f.fin) continue
          upstreamPayload = Buffer.concat(upstreamFragChunks, upstreamFragTotal)
          upstreamFragChunks = null
          upstreamFragTotal = 0
        } else {
          // Binary frames cannot be sealed into the JSON E2E envelope;
          // drop and log once without forwarding plaintext to the client.
          if (!loggedBinaryUpstream) {
            loggedBinaryUpstream = true
            try {
              onE2EError?.(`dropped upstream opcode 0x${f.opcode.toString(16)} frame (len=${f.payload.length})`)
            } catch {}
          }
          continue
        }
        const toPhone = handleTextToClient(upstreamPayload)
        if (toPhone) out.push(toPhone)
      }
      return Buffer.concat(out)
    },

    get active() {
      return Boolean(sid)
    },

    get sid() {
      return sid
    },

    /** Records the profile this device was paired into (enforced on RPCs). */
    setAuthedProfile(profile) {
      authedProfile = String(profile || '').trim() || null
      if (authedProfile) releaseHeldAfterAuth()
    },

    /** Sends a sealed control frame (auth.ok / auth.fail) to the client. */
    sendControl(obj) {
      if (!sid) return false
      try {
        sendToClient(buildFrame(TEXT, JSON.stringify(server.seal(sid, obj)), { mask: false }))
        return true
      } catch {
        return false
      }
    },

    /** Observable handshake state for the loopback status endpoint. */
    get status() {
      return {
        active: Boolean(sid),
        // In-channel auth completed (a device profile was pinned). The
        // handshake alone proves nothing: any internet client can finish
        // e2e.hello, so push suppression must require this too.
        authed: Boolean(authedProfile),
        profile: authedProfile || null,
        helloRejected,
        // Liveness signal for push-suppression decisions: a backgrounded
        // iOS app can leave a half-open socket in activeGatewaySockets while
        // the user is away, so suppression checks recent client activity.
        // Null before the handshake.
        lastActiveMs: lastClientActivityAt ? Date.now() - lastClientActivityAt : null,
      }
    },
  }
}
