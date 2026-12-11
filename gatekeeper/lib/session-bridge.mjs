import { createE2EProxy, serveCompatibleRequest } from './e2e-proxy.mjs'
import { createLocalRpcHandler } from './local-rpc.mjs'
import { createMediaStager } from './media-staging.mjs'
import { createSessionListBackfill } from './session-list-backfill.mjs'
import { connectWithFallback } from './upstream-dial.mjs'

export const MAX_PREAUTH_PER_IP = 4

/**
 * Enforces per-IP and global pre-auth connection caps across a live collection
 * (`Set` or `Map`), evicting the oldest unauthenticated entry when needed.
 * Returns `false` if the global cap is full of authenticated sessions.
 */
export function ensurePreAuthCapacity({
  collection,
  maxTotal,
  maxPerIp = MAX_PREAUTH_PER_IP,
  clientIpKey,
  isAuthed,
  getIpKey,
  destroy,
}) {
  const isMap = collection instanceof Map
  const sameIp = []
  for (const item of collection) {
    if (!isAuthed(item) && getIpKey(item) === clientIpKey) {
      sameIp.push(item)
    }
  }
  if (sameIp.length >= maxPerIp) {
    const oldest = sameIp[0]
    collection.delete(isMap ? oldest[0] : oldest)
    destroy(oldest)
  }

  if (collection.size >= maxTotal) {
    for (const item of collection) {
      if (!isAuthed(item)) {
        collection.delete(isMap ? item[0] : item)
        destroy(item)
        return true
      }
    }
    return false
  }
  return true
}

export function createPendingByteBuffer({ maxFrames, maxBytes, onOverflow }) {
  const frames = []
  let totalBytes = 0
  return {
    push(bytes) {
      frames.push(bytes)
      totalBytes += bytes.length
      if (frames.length > maxFrames || totalBytes > maxBytes) {
        onOverflow()
        return false
      }
      return true
    },
    drain(target) {
      while (frames.length > 0) target.write(frames.shift())
      totalBytes = 0
    },
  }
}

/**
 * Shared E2E proxy + local RPC + backfill + media staging + upstream fallback
 * bridge used by both the WebSocket upgrade path and the Watch SSE stream path.
 */
export function createSessionBridge({
  statePath,
  e2ePrivateKey,
  gatewayUpstream,
  targetPort,
  resolveUpstreamToken,
  dials,
  isClosed,
  logDiag,
  logPrefix,
  e2eErrorPrefix,
  sendToClient,
  bufferPending,
  drainPending,
  getAuthContext,
  onServeFallback,
  onViolation,
  onE2EError,
  onAuthToken,
  cut,
}) {
  let upstream = null
  let upstreamConnecting = false
  let upstreamLeg = null

  const getProfile = () => getAuthContext().authedDevice?.profile || 'default'

  const handleLocalRpc = createLocalRpcHandler({
    statePath,
    getContext: () => ({ ...getAuthContext(), upstreamLeg }),
    sendControl: payload => e2e.sendControl(payload),
  })

  const sessionListBackfill = createSessionListBackfill({
    statePath,
    getProfile,
    getUpstreamLeg: () => upstreamLeg,
  })

  const mediaStager = createMediaStager({ statePath, getProfile })

  const filterProfilesListResponse = obj => {
    if (!obj || typeof obj !== 'object') return obj
    const profiles = obj?.result?.profiles
    if (!Array.isArray(profiles)) return obj
    const authedProfile = getProfile()
    return {
      ...obj,
      result: {
        ...obj.result,
        profiles: profiles.filter(
          p => p && typeof p === 'object' && String(p.name || 'default') === authedProfile,
        ),
      },
    }
  }

  const e2e = createE2EProxy({
    staticPrivateKey: e2ePrivateKey,
    isServeLeg: () => upstreamLeg === 'serve',
    normalizeRequest: plain => serveCompatibleRequest(plain, upstreamLeg === 'serve'),
    normalizeResponse: obj => {
      let next = obj
      try {
        next = sessionListBackfill.backfillResponse(next)
      } catch (err) {
        logDiag(`session-list-backfill failed: ${err?.message ?? err}`)
      }
      try {
        next = mediaStager.rewriteResponse(next)
      } catch (err) {
        logDiag(`media-stager rewrite failed: ${err?.message ?? err}`)
      }
      // Run the profile boundary filter unconditionally last so rewrite/backfill
      // failures can never bypass it.
      return filterProfilesListResponse(next)
    },
    sendToClient,
    sendToUpstream: buf => {
      if (upstream) upstream.write(buf)
    },
    onHeldRelease: frames => {
      for (const frame of frames) {
        if (upstream) upstream.write(frame)
        else if (!bufferPending(frame)) return
      }
    },
    onE2EError: err => {
      logDiag(
        `${e2eErrorPrefix} (${typeof err === 'string' ? err : (err?.message ?? 'unknown')})`,
      )
      onE2EError?.(err)
    },
    onDebug: msg => logDiag(msg),
    onViolation,
    onAuthToken,
    onClientClose: cut,
    onUpstreamClose: cut,
    onClientPlaintext: plain => {
      if (handleLocalRpc(plain) === false) return false
      sessionListBackfill.trackRequest(plain)
    },
  })

  const connectUpstream = () => {
    if (upstream || upstreamConnecting) return
    upstreamConnecting = true
    connectWithFallback({
      gatewayUpstream,
      targetPort,
      resolveUpstreamToken,
      dials,
      isClosed,
      logDiag,
      logPrefix,
      onAttached: ({ upstream: up, leg, rest }) => {
        upstream = up
        upstreamLeg = leg
        if (leg === 'serve' && gatewayUpstream) {
          onServeFallback?.()
        }
        e2e.sendControl({ type: 'auth.ok' })
        // Pin profile only after upstreamLeg is known so held pre-auth RPCs
        // are normalized with the true leg (serve vs gateway) on release.
        const { authedDevice } = getAuthContext()
        if (authedDevice) {
          e2e.setAuthedProfile(authedDevice.profile || 'default')
        }
        if (isClosed()) return
        drainPending(up)
        if (rest.length > 0) {
          const out0 = e2e.onUpstreamChunk(rest)
          if (out0.length > 0) sendToClient(out0)
        }
      },
      onUpstreamData: chunk => {
        const out = e2e.onUpstreamChunk(chunk)
        if (out.length > 0) sendToClient(out)
      },
      onUpstreamFail: () => {
        e2e.sendControl({ type: 'auth.fail', reason: 'upstream' })
        cut()
      },
      onUpstreamClose: cut,
    })
  }

  return {
    e2e,
    connectUpstream,
    getUpstream: () => upstream,
    destroyUpstream: () => {
      if (upstream) upstream.destroy()
    },
  }
}
