import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { withStateLock } from './state-lock.mjs'

import {
  DEFAULT_HERMES_PORT,
  DEFAULT_MOBILE_PORT,
  LOOPBACK_HOST,
} from './constants.mjs'
import {
  normalizeState,
  readStateFile,
  resolveHermesHome,
  resolveStatePath,
  writeStateFile,
} from './state.mjs'

const UPSTREAM_READY_WAIT_MS = Number(
  process.env.HERMES_MOBILE_UPSTREAM_WAIT_MS || 20_000,
)

export function sleep(ms) {
  return new Promise(r => setTimeout(r, ms))
}

function readHermesHostRendezvous(customLockDir, targetPort = null) {
  const xdgState = process.env.XDG_STATE_HOME
  const defaultStateHome =
    xdgState && path.isAbsolute(xdgState)
      ? xdgState
      : path.join(os.homedir(), '.local', 'state')
  const lockDir =
    customLockDir ||
    process.env.HERMES_GATEWAY_LOCK_DIR ||
    path.join(defaultStateHome, 'hermes', 'gateway-locks')

  for (const role of ['serve', 'desktop-serve']) {
    const recordPath = path.join(lockDir, `host-${role}.json`)
    const tokenPath = path.join(lockDir, `host-${role}.token`)
    try {
      if (!fs.existsSync(recordPath) || !fs.existsSync(tokenPath)) continue
      const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'))
      const token = fs.readFileSync(tokenPath, 'utf8').trim()
      if (!token) continue
      const recordPort = Number(record.port || DEFAULT_HERMES_PORT)
      if (targetPort !== null && recordPort !== Number(targetPort)) continue
      if (!Number.isInteger(record.pid) || record.pid <= 0) continue
      try {
        process.kill(record.pid, 0)
      } catch {
        continue
      }
      const fp = crypto
        .createHash('sha256')
        .update(token, 'utf8')
        .digest('hex')
        .slice(0, 16)
      if (!record.tokenFingerprint || record.tokenFingerprint !== fp) {
        continue
      }
      return {
        role,
        pid: record.pid,
        host: record.host || '127.0.0.1',
        port: recordPort,
        profiles: Array.isArray(record.profiles) ? record.profiles : ['default'],
        token,
        tokenFingerprint: fp,
      }
    } catch {
    }
  }
  return null
}

/**
 * Loads or initializes the pairing identity in the Hermes home directory.
 * `reset` rotates the master token and clears all trusted devices.
 */
function loadOrInitPairIdentityUnlocked({
  reset = false,
  statePath = resolveStatePath(),
  lockDir,
} = {}) {
  const liveHermes = readHermesHostRendezvous(lockDir)
  const storedRaw = readStateFile(statePath)
  const stored = storedRaw ? normalizeState(storedRaw) : null
  const existing = reset ? null : stored

  // On `reset`, preserve operator host/transport settings while rotating
  // secrets and dropping paired state; otherwise keep existing fields.
  const RESET_PRESERVED_KEYS = ['upstream', 'tunnel']
  const passthrough = existing ? { ...existing } : {}
  if (!existing && reset && stored) {
    for (const key of RESET_PRESERVED_KEYS) {
      if (stored[key] !== undefined) passthrough[key] = stored[key]
    }
  }

  const envMobilePort = Number(process.env.HERMES_MOBILE_PORT || '')
  const resolvedMobilePort =
    Number.isInteger(envMobilePort) && envMobilePort >= 1 && envMobilePort <= 65535
      ? envMobilePort
      : (existing?.mobilePort ?? stored?.mobilePort) || DEFAULT_MOBILE_PORT

  const envPort = Number(process.env.HERMES_PORT || '')
  const resolvedEnvPort =
    Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535 ? envPort : null

  const state = normalizeState({
    ...passthrough,
    deviceId: existing?.deviceId || `hdev_${crypto.randomBytes(8).toString('hex')}`,
    pairToken:
      existing?.pairToken ||
      `hm_${crypto.randomBytes(24).toString('hex')}`,
    host:
      existing?.host ||
      stored?.host ||
      process.env.HERMES_MOBILE_HOST ||
      '0.0.0.0',
    port:
      liveHermes?.port ||
      resolvedEnvPort ||
      existing?.port ||
      stored?.port ||
      DEFAULT_HERMES_PORT,
    mobilePort: resolvedMobilePort,
    pid: liveHermes?.pid || null,
    profiles: liveHermes?.profiles || ['default'],
    createdAt: existing?.createdAt || new Date().toISOString(),
    trustedDevices: reset ? [] : existing?.trustedDevices || [],
    pushTokens: reset ? [] : existing?.pushTokens || [],
  })

  writeStateFile(statePath, state)
  return state
}

export function loadOrInitPairIdentity(options = {}) {
  const statePath = options.statePath ?? resolveStatePath()
  return withStateLock(statePath, () => loadOrInitPairIdentityUnlocked({ ...options, statePath }))
}

function verifyHermesHealthEndpoint(port) {
  return new Promise(resolve => {
    const req = http.get(
      { hostname: '127.0.0.1', port, path: '/api/health', timeout: 1500 },
      res => {
        if (res.statusCode !== 200) {
          res.resume()
          resolve(false)
          return
        }
        const chunks = []
        let total = 0
        const MAX_BYTES = 16 * 1024
        res.on('data', c => {
          if (total >= MAX_BYTES) return
          const buf = Buffer.isBuffer(c) ? c : Buffer.from(c)
          const take = buf.subarray(0, MAX_BYTES - total)
          chunks.push(take)
          total += take.length
        })
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks, total).toString('utf8'))
            resolve(
              Boolean(
                parsed &&
                  typeof parsed === 'object' &&
                  parsed.ok === true &&
                  typeof parsed.version === 'string' &&
                  parsed.version.length > 0,
              ),
            )
          } catch {
            resolve(false)
          }
        })
      },
    )
    req.on('error', () => resolve(false))
    req.on('timeout', () => {
      req.destroy()
      resolve(false)
    })
  })
}

export async function fetchLoopbackDashboardToken(port = DEFAULT_HERMES_PORT) {
  const lock = readHermesHostRendezvous(undefined, port)
  if (!lock || !lock.token || !lock.tokenFingerprint) {
    return null
  }
  return new Promise(resolve => {
    const req = http.get(
      { hostname: '127.0.0.1', port, path: '/', timeout: 1500 },
      res => {
        const chunks = []
        let total = 0
        const MAX_HTML_BYTES = 64 * 1024
        res.on('data', c => {
          if (total >= MAX_HTML_BYTES) return
          const buf = Buffer.isBuffer(c) ? c : Buffer.from(c)
          const take = buf.subarray(0, MAX_HTML_BYTES - total)
          chunks.push(take)
          total += take.length
        })
        res.on('end', () => {
          const raw = Buffer.concat(chunks, total).toString('utf8')
          const m = raw.match(/window\.__HERMES_SESSION_TOKEN__\s*=\s*"([^"]+)"/)
          const tok = m?.[1] || null
          if (!tok) {
            // Auth-gated or headless Hermes dashboard builds omit the inline
            // HTML token; confirm the listener actually serves Hermes's
            // /api/health endpoint before trusting the user-owned 0600 lock.
            void verifyHermesHealthEndpoint(port).then(ok => resolve(ok ? lock.token : null))
            return
          }
          const fp = crypto
            .createHash('sha256')
            .update(tok, 'utf8')
            .digest('hex')
            .slice(0, 16)
          if (fp !== lock.tokenFingerprint) {
            resolve(null)
            return
          }
          resolve(tok)
        })
      },
    )
    req.on('error', () => resolve(null))
    req.on('timeout', () => {
      req.destroy()
      resolve(null)
    })
  })
}

export function isTcpListening(port, host = LOOPBACK_HOST, timeoutMs = 400) {
  return new Promise(resolve => {
    const sock = net.connect({ port, host })
    const done = value => {
      sock.removeAllListeners()
      sock.destroy()
      resolve(value)
    }
    sock.setTimeout(timeoutMs, () => done(false))
    sock.once('connect', () => done(true))
    sock.once('error', () => done(false))
  })
}

export async function isPortFree(port, host = '0.0.0.0') {
  return new Promise(resolve => {
    const srv = net.createServer()
    srv.once('error', () => resolve(false))
    srv.once('listening', () => srv.close(() => resolve(true)))
    srv.listen(port, host)
  })
}

/** Full argv for any `hermes <args>` invocation: managed python + entry when present. */
export function resolveHermesCli(extraArgs = [], env = process.env) {
  const hermesHome = resolveHermesHome(env)
  const hermesPyEntry = path.join(hermesHome, 'hermes-agent', 'hermes')
  const toolsDir = path.join(hermesHome, 'tools')
  let managedPython = null
  try {
    if (fs.existsSync(toolsDir)) {
      const pyDir = fs.readdirSync(toolsDir).find(d => d.startsWith('python-'))
      if (pyDir) {
        const candidate = path.join(toolsDir, pyDir, 'bin', 'python3')
        if (fs.existsSync(candidate)) managedPython = candidate
      }
    }
  } catch {
  }
  if (managedPython && fs.existsSync(hermesPyEntry)) {
    return { cmd: managedPython, args: [hermesPyEntry, ...extraArgs] }
  }
  const venvHermes = path.join(hermesHome, 'hermes-agent', '.venv', 'bin', 'hermes')
  if (fs.existsSync(venvHermes)) {
    return { cmd: venvHermes, args: extraArgs }
  }
  const hermesBin = env.HERMES_BIN || path.join(os.homedir(), '.local', 'bin', 'hermes')
  return {
    cmd: fs.existsSync(hermesBin) ? hermesBin : 'hermes',
    args: extraArgs,
  }
}

/**
 * Fails before showing a code if the API server on `identity.port` is down
 * (a claim is one-time).
 */
export async function ensureHermesServerListening(identity, options = {}) {
  const port = Number(identity?.port) || DEFAULT_HERMES_PORT
  const waitMs =
    Number.isFinite(options.waitMs) && options.waitMs > 0
      ? Number(options.waitMs)
      : UPSTREAM_READY_WAIT_MS
  const probeToken = options.probeToken ?? (p => fetchLoopbackDashboardToken(p))
  const isListening = options.isListening ?? isTcpListening
  const spawnImpl = options.spawnImpl ?? spawn
  const wait = options.sleep ?? sleep

  const existingToken = await probeToken(port)
  if (existingToken) {
    return {
      ok: true,
      mode: 'loopback-dashboard',
      port,
      token: identity.pairToken,
    }
  }

  const launcher = resolveHermesCli(['dashboard'])
  let spawnError = null
  try {
    const cleanEnv = { ...process.env }
    delete cleanEnv.HERMES_DASHBOARD_SESSION_TOKEN
    delete cleanEnv.HERMES_SERVE_HEADLESS
    const child = spawnImpl(
      launcher.cmd,
      [...launcher.args, '--no-open', '--port', String(port)],
      { detached: true, stdio: 'ignore', env: cleanEnv },
    )
    child.on?.('error', err => {
      spawnError = err
    })
    child.unref?.()
  } catch (err) {
    spawnError = err
  }

  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    await wait(250)
    const token = await probeToken(port)
    if (token) {
      return {
        ok: true,
        mode: 'loopback-dashboard',
        port,
        token: identity.pairToken,
      }
    }
    if (spawnError) break
  }

  const listening = await isListening(port)
  return {
    ok: false,
    mode: 'unverified-serve',
    port,
    token: identity.pairToken,
    reason: spawnError ? 'spawn-failed' : listening ? 'no-dashboard-token' : 'timeout',
    waitedMs: waitMs,
    detail: spawnError ? String(spawnError.message || spawnError) : '',
  }
}

export function describeUpstreamFailure(result) {
  const port = result?.port ?? DEFAULT_HERMES_PORT
  if (result?.reason === 'spawn-failed') {
    return `could not start the Hermes API server on 127.0.0.1:${port} (${result.detail || 'spawn error'})`
  }
  if (result?.reason === 'no-dashboard-token') {
    return `port ${port} is listening, but no Hermes dashboard token was readable: something else may hold the port`
  }
  return `127.0.0.1:${port} did not become ready within ${result?.waitedMs ?? UPSTREAM_READY_WAIT_MS}ms`
}

export function detectLocalAddresses(port = DEFAULT_HERMES_PORT) {
  const interfaces = os.networkInterfaces()
  const lanUrls = []
  const tailscaleUrls = []

  for (const [, addrs] of Object.entries(interfaces)) {
    for (const addr of addrs || []) {
      if (addr.internal || addr.family !== 'IPv4') continue
      if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(addr.address)) {
        tailscaleUrls.push(`http://${addr.address}:${port}`)
      } else if (
        addr.address.startsWith('192.168.') ||
        addr.address.startsWith('10.') ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(addr.address)
      ) {
        lanUrls.push(`http://${addr.address}:${port}`)
      }
    }
  }
  return { lanUrls, tailscaleUrls }
}
