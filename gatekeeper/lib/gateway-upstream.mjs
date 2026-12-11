// Gateway daemon upstream leg: mints single-use interactive tickets over
// `hermes gateway tickets --serve` to dial /api/ws with no URL credentials;
// callers fall back to the local serve leg if ticket minting is unavailable.
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'

import { resolveHermesCli } from './pairing.mjs'

export const GATEWAY_WS_PROTOCOL = 'hermes-gateway-v1'
export const TICKET_PROTOCOL_PREFIX = 'hermes-gateway-ticket.'

/** The raw HTTP upgrade request for the gateway's /api/ws. No URL credential. */
export function gatewayTicketDialRequest({ host, port, ticket }) {
  if (!host || !Number.isInteger(port) || port <= 0) {
    throw new Error('gateway upstream: unusable api_origin')
  }
  if (!ticket || typeof ticket !== 'string' || !/^[A-Za-z0-9._-]+$/.test(ticket)) {
    throw new Error('gateway upstream: invalid ticket')
  }
  const hostHeader = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  return (
    'GET /api/ws HTTP/1.1\r\n' +
    `Host: ${hostHeader}:${port}\r\n` +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\n` +
    'Sec-WebSocket-Version: 13\r\n' +
    `Sec-WebSocket-Protocol: ${GATEWAY_WS_PROTOCOL}, ${TICKET_PROTOCOL_PREFIX}${ticket}\r\n` +
    '\r\n'
  )
}

const LOOPBACK_ORIGIN_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

/** {host, port} from the endpoint's api_origin, or null when unusable. */
export function parseApiOrigin(apiOrigin) {
  if (!apiOrigin || typeof apiOrigin !== 'string') return null
  try {
    const url = new URL(apiOrigin)
    if (url.protocol !== 'http:') return null
    const host = url.hostname.toLowerCase()
    if (!LOOPBACK_ORIGIN_HOSTS.has(host)) return null
    const port = url.port ? Number(url.port) : 80
    if (!Number.isInteger(port) || port <= 0) return null
    return { host: host === '[::1]' ? '::1' : host, port }
  } catch {
    return null
  }
}

const killQuietly = child => {
  try {
    child.kill()
  } catch {}
}

/**
 * One-shot `hermes gateway tickets --probe --json`. Resolves
 * {ok, purposes} on a well-formed reply, {ok:false, reason} otherwise.
 * Never throws.
 */
export function probeGatewayTickets({
  spawnImpl = spawn,
  env = process.env,
  timeoutMs = 20_000,
} = {}) {
  return new Promise(resolve => {
    const { cmd, args } = resolveHermesCli(
      ['gateway', 'tickets', '--probe', '--json'],
      env,
    )
    let child
    try {
      child = spawnImpl(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] })
    } catch (err) {
      resolve({ ok: false, reason: 'spawn-failed', error: String(err?.message || err) })
      return
    }
    let raw = ''
    let settled = false
    const finish = result => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      killQuietly(child)
      finish({ ok: false, reason: 'timeout' })
    }, timeoutMs)
    timer.unref?.()
    child.stdout?.on?.('data', chunk => {
      if (settled) return
      raw += chunk
      if (raw.length > 65_536) {
        killQuietly(child)
        finish({ ok: false, reason: 'output-too-large' })
        return
      }
      const nl = raw.indexOf('\n')
      if (nl === -1) return
      const line = raw.slice(0, nl).trim()
      try {
        const parsed = JSON.parse(line)
        if (Array.isArray(parsed.purposes)) {
          killQuietly(child)
          finish({ ok: true, protocol: parsed.protocol, purposes: parsed.purposes })
          return
        }
        killQuietly(child)
        finish({ ok: false, reason: 'no-purposes' })
      } catch {
        killQuietly(child)
        finish({ ok: false, reason: 'not-json' })
      }
    })
    child.on?.('error', err =>
      finish({ ok: false, reason: 'spawn-failed', error: String(err?.message || err) }),
    )
    child.on?.('exit', () => finish({ ok: false, reason: 'no-output' }))
  })
}

// Three consecutive mint refusals indicate a stale channel; respawn it.
const MINT_REFUSAL_REOPEN_THRESHOLD = 3
// Refusals that prove the ticket child's cached endpoint/instance_id is stale
// (e.g. gateway restarted and rotated its instance_id or unlinked gateway.sock).
const STALE_REFUSAL_RE =
  /invalid_control_response|stale runtime instance|FileNotFoundError|ConnectionRefusedError/i

/**
 * Long-lived `hermes gateway tickets --serve --json` channel. Resolves a
 * handle once the hello line arrives:
 *   { apiOrigin:{host,port}, instanceId, open, mintInteractive(), close() }
 * mintInteractive() -> {ticket, expiresIn}; rejects when the channel refuses
 * or dies, so the caller can fall back to the serve leg for that dial.
 */
async function openTicketChannelOnce({
  spawnImpl = spawn,
  env = process.env,
  helloTimeoutMs = 20_000,
  mintTimeoutMs = 5_000,
  onLog = () => {},
  onDeath = () => {},
} = {}) {
  return new Promise((resolve, reject) => {
    const { cmd, args } = resolveHermesCli(
      ['gateway', 'tickets', '--serve', '--json'],
      env,
    )
    let child
    try {
      child = spawnImpl(cmd, args, { stdio: ['pipe', 'pipe', 'ignore'] })
    } catch (err) {
      reject(new Error(`gateway tickets spawn failed: ${err?.message || err}`))
      return
    }
    child.stdin?.on?.('error', err => {
      onGone(`stdin error: ${err?.code || err?.message || err}`)
    })
    let buffer = ''
    let helloDone = false
    let closed = false
    let nextId = 1
    let consecutiveRefusals = 0
    const pending = new Map()

    const failPending = reason => {
      for (const waiter of pending.values()) {
        clearTimeout(waiter.timer)
        waiter.reject(new Error(reason))
      }
      pending.clear()
    }

    const mintInteractive = () =>
      new Promise((res, rej) => {
        if (closed) {
          rej(new Error('ticket channel closed'))
          return
        }
        const id = `m${nextId++}`
        const timer = setTimeout(() => {
          pending.delete(id)
          rej(new Error('ticket mint timeout'))
          consecutiveRefusals += 1
          if (consecutiveRefusals >= MINT_REFUSAL_REOPEN_THRESHOLD) {
            killQuietly(child)
            onGone(`unhealthy: ${consecutiveRefusals} consecutive mint timeouts`)
          }
        }, mintTimeoutMs)
        pending.set(id, { resolve: res, reject: rej, timer })
        try {
          child.stdin.write(JSON.stringify({ id, purpose: 'interactive' }) + '\n')
        } catch (err) {
          pending.delete(id)
          clearTimeout(timer)
          rej(new Error(`ticket channel write failed: ${err?.message || err}`))
        }
      })

    const handleLine = line => {
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        return
      }
      if (!helloDone) {
        if (msg?.type === 'hello' && msg?.endpoint?.api_origin) {
          const origin = parseApiOrigin(msg.endpoint.api_origin)
          if (!origin) {
            clearTimeout(helloTimer)
            killQuietly(child)
            reject(
              new Error(
                `gateway tickets hello: unusable api_origin ${String(msg.endpoint.api_origin)}`,
              ),
            )
            return
          }
          helloDone = true
          clearTimeout(helloTimer)
          resolve({
            apiOrigin: origin,
            instanceId: msg.endpoint.instance_id ?? null,
            get open() {
              return !closed && helloDone
            },
            mintInteractive,
            invalidate(reason = 'invalidated') {
              if (closed) return
              killQuietly(child)
              onGone(reason)
            },
            close() {
              closed = true
              failPending('ticket channel closed')
              killQuietly(child)
            },
          })
        } else if (msg?.type === 'error') {
          clearTimeout(helloTimer)
          killQuietly(child)
          reject(new Error(`gateway tickets refused: ${msg.error?.code ?? 'error'}`))
        }
        return
      }
      const waiter = pending.get(msg?.id)
      if (!waiter) return
      pending.delete(msg.id)
      clearTimeout(waiter.timer)
      if (msg.ok && typeof msg.ticket === 'string' && msg.ticket) {
        consecutiveRefusals = 0
        waiter.resolve({ ticket: msg.ticket, expiresIn: Number(msg.expires_in) || 0 })
      } else {
        waiter.reject(
          // Include the gateway's underlying refusal message alongside the
          // error code for accurate diagnostics on fallback.
          new Error(
            `ticket mint refused: ${msg?.error?.code ?? 'unknown'}` +
              (msg?.error?.message ? `: ${msg.error.message}` : ''),
          ),
        )
        const refusalText = `${msg?.error?.code ?? ''} ${msg?.error?.message ?? ''}`
        if (STALE_REFUSAL_RE.test(refusalText)) {
          killQuietly(child)
          onGone(
            `stale gateway (${msg?.error?.message || msg?.error?.code || 'refused'})`,
          )
        } else {
          consecutiveRefusals += 1
          if (consecutiveRefusals >= MINT_REFUSAL_REOPEN_THRESHOLD) {
            // Kill and reopen on consecutive refusals; the serve leg covers
            // dials while down. onGone only marks and notifies, so kill here.
            killQuietly(child)
            onGone(`unhealthy: ${consecutiveRefusals} consecutive mint refusals`)
          }
        }
      }
    }

    child.stdout?.on?.('data', chunk => {
      buffer += chunk
      if (buffer.length > 65_536) {
        killQuietly(child)
        onGone('stdout buffer limit exceeded')
        return
      }
      let nl
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).replace(/\r$/, '')
        buffer = buffer.slice(nl + 1)
        if (line.trim()) handleLine(line)
      }
    })

    const helloTimer = setTimeout(() => {
      killQuietly(child)
      reject(new Error('gateway tickets: no hello within timeout'))
    }, helloTimeoutMs)
    helloTimer.unref?.()

    const onGone = why => {
      if (!helloDone) {
        clearTimeout(helloTimer)
        killQuietly(child)
        reject(new Error(why))
        return
      }
      if (closed) return
      closed = true
      failPending('ticket channel died')
      onLog(`gateway tickets channel ${why}: serve leg takes over`)
      try {
        onDeath(why)
      } catch {}
    }
    child.on?.('error', err => onGone(`error: ${err?.message || err}`))
    child.on?.('exit', () => onGone('exited'))
  })
}

const DEFAULT_REOPEN_BACKOFF_MS = [2_000, 5_000, 10_000, 30_000]

/**
 * Automatically reopens the ticket channel whenever the child exits, reports a
 * stale gateway instance, or fails a dial. Uses a short initial backoff so a
 * gateway restart recovers within seconds, then settles to a 30s cadence if
 * the gateway stays down.
 */
export async function openGatewayTicketChannel(opts = {}) {
  const {
    onLog = () => {},
    reopenBackoffMs = DEFAULT_REOPEN_BACKOFF_MS,
    allowDeferredOpen = false,
    deferInitialOpen = false,
  } = opts
  const backoff =
    Array.isArray(reopenBackoffMs) && reopenBackoffMs.length > 0
      ? reopenBackoffMs
      : DEFAULT_REOPEN_BACKOFF_MS
  let disposed = false
  let reopenTimer = null
  let reopening = false
  let reopenAttempts = 0
  let current = null
  const reopenListeners = new Set()

  const scheduleReopen = () => {
    if (disposed || reopenTimer || reopening) return
    const delay = backoff[Math.min(reopenAttempts, backoff.length - 1)]
    reopenTimer = setTimeout(() => {
      reopenTimer = null
      if (disposed || reopening) return
      reopening = true
      void spawnWithDeath(opts)
        .then(next => {
          reopening = false
          if (disposed) {
            next.close()
            return
          }
          const prev = current
          current = next
          if (prev && prev !== next) {
            try {
              prev.close()
            } catch {}
          }
          reopenAttempts = 0
          onLog(
            `gateway upstream: ticket channel re-opened (${next.apiOrigin.host}:${next.apiOrigin.port} instance=${next.instanceId ?? '?'})`,
          )
          for (const listener of [...reopenListeners]) {
            try {
              listener(next)
            } catch {}
          }
        })
        .catch(err => {
          reopening = false
          if (disposed) return
          reopenAttempts += 1
          const nextDelay = backoff[Math.min(reopenAttempts, backoff.length - 1)]
          onLog(
            `gateway upstream: ticket channel reopen failed (${err?.message || err}): retrying in ${nextDelay / 1000}s`,
          )
          scheduleReopen()
        })
    }, delay)
    reopenTimer.unref?.()
  }

  // Each reopened channel re-arms scheduleReopen until close().
  const spawnWithDeath = o =>
    openTicketChannelOnce({
      ...o,
      onDeath: why => {
        try {
          o.onDeath?.(why)
        } catch {}
        scheduleReopen()
      },
    })

  if (deferInitialOpen && allowDeferredOpen) {
    scheduleReopen()
  } else {
    try {
      current = await spawnWithDeath(opts)
    } catch (err) {
      if (!allowDeferredOpen) throw err
      onLog(
        `gateway upstream: initial ticket channel unavailable (${err?.message || err}): serve leg active while retrying`,
      )
      scheduleReopen()
    }
  }

  return {
    get apiOrigin() {
      return current?.apiOrigin ?? null
    },
    get instanceId() {
      return current?.instanceId ?? null
    },
    get open() {
      return Boolean(current?.open)
    },
    mintInteractive() {
      if (!current) {
        return Promise.reject(new Error('ticket channel unavailable'))
      }
      return current.mintInteractive()
    },
    invalidate(reason = 'invalidated') {
      if (disposed) return
      current?.invalidate(reason)
      scheduleReopen()
    },
    onReopen(listener) {
      if (typeof listener !== 'function') return () => {}
      reopenListeners.add(listener)
      return () => reopenListeners.delete(listener)
    },
    close() {
      disposed = true
      if (reopenTimer) {
        clearTimeout(reopenTimer)
        reopenTimer = null
      }
      reopenListeners.clear()
      current?.close()
    },
  }
}
