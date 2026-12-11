import http from 'node:http'

import { DEFAULT_HERMES_PORT, MAX_HTTP_HEADER_BYTES } from './constants.mjs'
import { createDiagLogger } from './diag-log.mjs'
import { createHttpRequestHandler } from './http-routes.mjs'
import { fetchLoopbackDashboardToken } from './pairing.mjs'
import { createIpRateLimiter } from './rate-limit.mjs'
import { resolveStatePath } from './state.mjs'
import { buildDeviceTokenVerifier } from './upstream-dial.mjs'
import { createWatchStreamHandler } from './watch-stream.mjs'
import { createWsUpgradeHandler } from './ws-upgrade.mjs'

export function createOneTimeClaimServer({
  activeToken,
  targetPort = DEFAULT_HERMES_PORT,
  listenPort = 0,
  listenHost = process.env.HERMES_MOBILE_HOST || '0.0.0.0',
  statePath = resolveStatePath(),
  tokenSweepMs = 30_000,
  gatewayUpstream = null,
  resolveUpstreamToken: customResolveUpstreamToken = null,
}) {
  const rateLimiter = createIpRateLimiter()
  const activeGatewaySockets = new Set()
  const activeE2E = new Set()
  const liveUpgrades = new Set()
  const socketTokens = new Map()
  const logDiag = createDiagLogger(statePath, { rotateOnWrite: true })

  const tokenSweep = setInterval(() => {
    if (socketTokens.size === 0) return
    let verifier
    try {
      verifier = buildDeviceTokenVerifier({ activeToken, statePath })
    } catch (err) {
      logDiag(`revocation sweep skipped: state read error (${err?.code || err?.message || 'unknown'})`)
      return
    }
    for (const [sock, token] of socketTokens) {
      if (!verifier.isPinnedToken(token)) {
        logDiag('revocation sweep: device token no longer valid: socket cut')
        socketTokens.delete(sock)
        sock.destroy()
      }
    }
  }, tokenSweepMs)
  tokenSweep.unref?.()

  const resolveUpstreamToken =
    typeof customResolveUpstreamToken === 'function'
      ? customResolveUpstreamToken
      : async () => {
          const liveTok = await fetchLoopbackDashboardToken(targetPort)
          if (!liveTok) {
            throw new Error('upstream_token_unverified')
          }
          return liveTok
        }

  const watchStreamHandler = createWatchStreamHandler({
    activeToken,
    targetPort,
    statePath,
    gatewayUpstream,
    rateLimiter,
    resolveUpstreamToken,
    activeGatewaySockets,
    socketTokens,
    logDiag,
  })

  const server = http.createServer(
    { maxHeaderSize: MAX_HTTP_HEADER_BYTES },
    createHttpRequestHandler({
      activeToken,
      statePath,
      rateLimiter,
      activeGatewaySockets,
      activeE2E,
      watchStreamHandler,
      logDiag,
    }),
  )
  server.headersTimeout = 10_000
  server.requestTimeout = 15_000
  server.keepAliveTimeout = 5_000
  server.maxConnections = 128

  const wsUpgradeHandler = createWsUpgradeHandler({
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
  })
  server.on('upgrade', wsUpgradeHandler)

  return new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(listenPort, listenHost, () => {
      const addr = server.address()
      const claimPort = typeof addr === 'object' && addr ? addr.port : listenPort
      resolve({
        claimPort,
        close: () =>
          new Promise(r => {
            clearInterval(tokenSweep)
            watchStreamHandler.close?.()
            wsUpgradeHandler.close?.()
            server.close(() => r())
          }),
      })
    })
  })
}
