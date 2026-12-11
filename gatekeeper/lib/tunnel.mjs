// Cloudflare quick-tunnel lifecycle: start, verify registration, keep alive.
// Owned here so server.mjs stays the gatekeeper and pair.mjs stays the CLI.

import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

import {
  LOOPBACK_HOST,
  TUNNEL_FRESHNESS_MS,
  TUNNEL_PUSH_THROTTLE_MS,
  TUNNEL_RETRY_DELAY_MS,
  TUNNEL_START_TIMEOUT_MS,
} from './constants.mjs'
import { sleep } from './pairing.mjs'

// Track live cloudflared children spawned by this daemon so SIGTERM/SIGINT
// can terminate them cleanly during shutdown.
const liveChildren = new Set()

function registerChild(child) {
  liveChildren.add(child)
  child.once('exit', () => liveChildren.delete(child))
}

/** Kill every cloudflared this daemon spawned (idempotent, best-effort). */
export function stopDaemonTunnelChildren(tunnelUrlFile = null) {
  const ownedPids = new Set()
  for (const child of liveChildren) {
    if (Number.isInteger(child?.pid) && child.pid > 0) ownedPids.add(child.pid)
    liveChildren.delete(child)
    try {
      child.kill()
    } catch {}
  }
  if (tunnelUrlFile && ownedPids.size > 0) {
    try {
      const current = JSON.parse(fs.readFileSync(tunnelUrlFile, 'utf8'))
      if (ownedPids.has(current?.pid)) fs.rmSync(tunnelUrlFile, { force: true })
    } catch {}
  }
}

export function tryStartCloudflaredTunnel(localPort, timeoutMs = 20000, { spawnImpl = spawn } = {}) {
  // Resolution order matters on Windows: Node's spawn does not apply
  // PATHEXT, so bare 'cloudflared' ENOENTs there even when installed.
  // The CLI preflight passes the resolved binary via env; cloudflared.exe
  // is the last-resort fallback.
  const candidates = [
    process.env.HERMES_CLOUDFLARED_BIN,
    '/opt/homebrew/bin/cloudflared',
    '/usr/local/bin/cloudflared',
    process.platform === 'win32' ? 'cloudflared.exe' : undefined,
    'cloudflared',
  ].filter(Boolean)
  const bin =
    candidates.find(c => c.includes('/') || c.includes('\\') ? fs.existsSync(c) : true) ??
    'cloudflared'

  return new Promise(resolve => {
    let settled = false
    let timer = null
    const finish = val => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(val)
    }

    let child
    try {
      child = spawnImpl(
        bin,
        [
          'tunnel',
          '--no-autoupdate',
          // Prefer HTTP/2 over QUIC because UDP/QUIC is frequently blocked or
          // throttled on residential routers and corporate networks.
          '--protocol',
          'http2',
          '--url',
          `http://${LOOPBACK_HOST}:${localPort}`,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      )
      registerChild(child)
    } catch {
      finish(null)
      return
    }

    timer = setTimeout(() => {
      // Kill the child on timeout: an unregistered tunnel must not linger.
      try {
        child?.kill()
      } catch {}
      finish(null)
    }, timeoutMs)

    // cloudflared prints the URL banner before the tunnel is routable, and the
    // subdomain's DNS can lag (macOS also negative-caches the NXDOMAIN), so
    // probing the URL from here is unreliable. Instead, wait for the
    // "Registered tunnel connection" log line: it proves the edge accepts
    // traffic for this tunnel. The overall timer remains the failure path.
    let tunnelUrl = null
    let rawBuf = ''
    const onChunk = chunk => {
      rawBuf = (rawBuf + chunk.toString('utf8')).slice(-8192)
      if (!tunnelUrl) {
        const match = rawBuf.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i)
        if (match) tunnelUrl = match[0]
      }
      if (tunnelUrl && /Registered tunnel connection/.test(rawBuf)) {
        finish({ url: tunnelUrl, child })
      }
    }

    child.stdout?.on('data', onChunk)
    child.stderr?.on('data', onChunk)
    child.on('error', () => finish(null))
    child.on('exit', () => finish(null))
  })
}

export function readDaemonTunnelUrl(tunnelUrlFile) {
  try {
    const parsed = JSON.parse(fs.readFileSync(tunnelUrlFile, 'utf8'))
    const fresh = Date.now() - Number(parsed?.at ?? 0) < TUNNEL_FRESHNESS_MS
    // Probe only the local owner, never the public URL (negative DNS caches).
    if (parsed.pid != null) {
      if (!Number.isInteger(parsed.pid) || parsed.pid <= 0) return null
      try {
        process.kill(parsed.pid, 0)
      } catch (err) {
        if (err?.code !== 'EPERM') return null
      }
    }
    return fresh &&
      typeof parsed?.url === 'string' &&
      parsed.url.startsWith('https://')
      ? parsed.url
      : null
  } catch {
    return null
  }
}

/** Keeps a quick tunnel up for the daemon's lifetime, restarting on death. */
export async function maintainDaemonTunnel(port, tunnelUrlFile, opts = {}) {
  const onLog = opts.onLog ?? (() => {})
  let lastAnnouncedAt = 0
  let loggedStartupFailure = false
  // Exponential backoff across rapid restart attempts to avoid CPU/log
  // churn when a tunnel child exits immediately. Resets after 60s uptime.
  let rapidFailures = 0
  for (;;) {
    const attemptStartedAt = Date.now()
    const info = await (opts.startTunnel ?? tryStartCloudflaredTunnel)(
      port,
      TUNNEL_START_TIMEOUT_MS,
    )
    if (!info) {
      rapidFailures = Math.min(rapidFailures + 1, 5)
      const waitMs = Math.min(TUNNEL_RETRY_DELAY_MS * 2 ** (rapidFailures - 1), 60_000)
      if (!loggedStartupFailure) {
        loggedStartupFailure = true
        onLog(`tunnel: start attempt failed (cloudflared missing or unreachable): retrying with backoff (${Math.round(waitMs / 1000)}s..60s)`)
      }
      await sleep(waitMs)
      continue
    }
    loggedStartupFailure = false
    const previous = readDaemonTunnelUrl(tunnelUrlFile)
    let exited = false
    let refreshTimer = null
    // Own teardown before awaiting announcements: a child can exit meanwhile.
    const stopped = new Promise(resolve => {
      const onExit = () => {
        if (exited) return
        exited = true
        clearInterval(refreshTimer)
        opts.onLiveUrl?.(null)
        try {
          const current = JSON.parse(fs.readFileSync(tunnelUrlFile, 'utf8'))
          if (current.pid === info.child.pid && current.url === info.url) fs.rmSync(tunnelUrlFile)
        } catch {}
        resolve()
      }
      info.child.once('exit', onExit)
      if (info.child.exitCode != null || info.child.signalCode != null) onExit()
    })
    const refresh = () => {
      if (exited) return
      try {
        fs.mkdirSync(path.dirname(tunnelUrlFile), { recursive: true })
        const tmp = `${tunnelUrlFile}.${process.pid}.tmp`
        fs.writeFileSync(tmp, JSON.stringify({ url: info.url, at: Date.now(), pid: info.child.pid }), { mode: 0o600 })
        fs.renameSync(tmp, tunnelUrlFile)
      } catch {}
    }
    if (!exited) {
      opts.onLiveUrl?.(info.url)
      refresh()
      refreshTimer = setInterval(refresh, opts.refreshMs ?? 60_000)
      refreshTimer.unref?.()
      if (previous !== info.url) {
        // Always update the rendezvous board on every new URL so phones never
        // stay stranded after a quick restart/flap; retry transient publish
        // failures before firing the wake push so phones never read a stale URL.
        let announced = !opts.onRendezvousUrl
        if (opts.onRendezvousUrl) {
          const retryDelays = opts.rendezvousRetryDelaysMs ?? [5_000, 15_000, 30_000, 60_000]
          for (let attempt = 0; !exited && attempt <= retryDelays.length; attempt++) {
            try {
              const ok = await opts.onRendezvousUrl(info.url)
              if (ok !== false) {
                announced = true
                break
              }
            } catch {}
            if (attempt < retryDelays.length && !exited) {
              const delayMs = retryDelays[attempt]
              onLog(`tunnel: rendezvous publish failed, retrying in ${Math.round(delayMs / 1000)}s`)
              await Promise.race([sleep(delayMs), stopped])
            } else if (!exited) {
              onLog('tunnel: rendezvous publish failed after retries')
            }
          }
        }
        if (
          !exited &&
          announced &&
          opts.onUrlChanged &&
          Date.now() - lastAnnouncedAt > TUNNEL_PUSH_THROTTLE_MS
        ) {
          lastAnnouncedAt = Date.now()
          try { await opts.onUrlChanged(info.url) } catch {}
        }
      }
    }
    await stopped
    // The child exited: back off exponentially on rapid deaths so a
    // spawn-register-die loop cannot spin at full speed; a lifetime over
    // 60s counts as healthy and resets the counter.
    if (Date.now() - attemptStartedAt > 60_000) {
      rapidFailures = 0
    } else {
      rapidFailures = Math.min(rapidFailures + 1, 7)
      const backoff = Math.min(TUNNEL_RETRY_DELAY_MS * 2 ** (rapidFailures - 1), 300_000)
      onLog(`tunnel: child exited quickly, backing off ${Math.round(backoff / 1000)}s (streak ${rapidFailures})`)
      await sleep(backoff)
    }
  }
}

/** The daemon writes its live tunnel URL next to the pairing state. */
export function resolveTunnelUrlFile(statePath) {
  return path.join(path.dirname(statePath), 'mobile-tunnel.json')
}
