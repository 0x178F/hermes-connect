import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  DEFAULT_HERMES_PORT,
  DEFAULT_MOBILE_PORT,
  LOCALE_RE,
  PROFILE_ID_RE,
} from './constants.mjs'
import { appendDiagLine } from './diag-log.mjs'
import { parsePopPublicKey } from './pop.mjs'

const DEFAULT_STATE_FILENAME = 'mobile-pair.json'

/**
 * All Hermes Connect state lives under the Hermes home directory so a single
 * `hermes backup` carries the pairing identity, trusted devices and push
 * tokens. HERMES_PAIR_STATE still wins for tests and exotic layouts.
 */
export function resolveHermesHome(env = process.env) {
  const home = env.HERMES_HOME && env.HERMES_HOME.trim()
    ? env.HERMES_HOME.trim()
    : path.join(os.homedir(), '.hermes')
  return home
}

export function resolveStatePath(env = process.env) {
  if (env.HERMES_PAIR_STATE && env.HERMES_PAIR_STATE.trim()) {
    return env.HERMES_PAIR_STATE.trim()
  }
  return path.join(resolveHermesHome(env), DEFAULT_STATE_FILENAME)
}

/**
 * Resolves a profile's home directory without duplicating `profiles/<name>`
 * when HERMES_HOME or statePath is already profile-scoped. Returns null for
 * invalid profile IDs.
 */
export function resolveProfileHome({ profile = 'default', statePath = null, hermesHome = null } = {}) {
  const normalized = typeof profile === 'string' && profile.trim() ? profile.trim() : 'default'
  if (!PROFILE_ID_RE.test(normalized)) return null
  const baseDir =
    typeof statePath === 'string' && statePath.trim()
      ? path.dirname(path.resolve(statePath.trim()))
      : path.resolve(
          typeof hermesHome === 'string' && hermesHome.trim()
            ? hermesHome.trim()
            : resolveHermesHome(),
        )
  const alreadyProfileScoped =
    normalized !== 'default' &&
    path.basename(path.dirname(baseDir)) === 'profiles' &&
    path.basename(baseDir) === normalized
  const dir =
    normalized === 'default' || alreadyProfileScoped
      ? baseDir
      : path.resolve(baseDir, 'profiles', normalized)
  return { profile: normalized, baseDir, dir }
}

/**
 * The pid recorded in the daemon pidfile, or null when the file is absent,
 * unreadable, malformed, or its process is already dead. Used as a
 * duplicate-spawn guard so a second daemon exits before modifying state,
 * starting tunnel children, or overwriting the active daemon's pidfile.
 */
export function liveDaemonPidFromFile(pidfile) {
  let pid
  let alive = false
  try {
    pid = Number.parseInt(String(fs.readFileSync(pidfile, 'utf8')).trim(), 10)
    if (!Number.isInteger(pid) || pid <= 0) return null
    process.kill(pid, 0) // throws ESRCH when the process is gone
    alive = true
  } catch (err) {
    // EPERM means the process exists but cannot be signaled by this user.
    alive = err && err.code === 'EPERM' && Number.isInteger(pid)
  }
  if (!alive) return null
  // Verify the live PID belongs to pair.mjs --daemon so a recycled PID from
  // an unrelated process (or a POSIX zombie) is not mistaken for an active daemon.
  if (process.platform !== 'win32') {
    try {
      const ps = spawnSync('ps', ['-p', String(pid), '-o', 'stat=,args='], {
        encoding: 'utf8',
        timeout: 2000,
      })
      // ps itself unavailable (status null / spawn error): trust kill(0).
      if (!ps.error && ps.status !== null) {
        if (ps.status !== 0) return null // pid vanished between the probes
        const line = String(ps.stdout || '').trim()
        const match = /^(\S+)\s+([\s\S]+)$/.exec(line)
        if (!match) return null
        const [, stat, args] = match
        if (stat.toUpperCase().includes('Z')) {
          return null // zombie process: pidfile is reclaimable
        }
        // Require both markers so unrelated daemons passing --daemon do not match.
        if (!(args.includes('pair.mjs') && args.includes('--daemon'))) {
          return null // live stranger: the pidfile is reclaimable
        }
      }
    } catch {
      // Degraded platform: keep the liveness verdict rather than lock out
      // every future activation.
    }
  } else {
    try {
      const ps = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`,
        ],
        { encoding: 'utf8', timeout: 2000 },
      )
      if (!ps.error && ps.status === 0) {
        const cmd = String(ps.stdout || '')
        if (!(cmd.includes('pair.mjs') && cmd.includes('--daemon'))) {
          return null
        }
      }
    } catch {
      // Degraded Windows environment without CIM/PowerShell: trust kill(0).
    }
  }
  return pid
}

function chmod600(filePath) {
  try {
    fs.chmodSync(filePath, 0o600)
  } catch {
  }
}

export function readStateFile(statePath) {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    return raw && typeof raw === 'object' ? raw : null
  } catch (err) {
    if (err && err.code === 'ENOENT') return null
    // Only quarantine syntactically corrupt JSON. Transient OS errors such as
    // EMFILE/EBUSY/EACCES must propagate so callers never overwrite a healthy
    // state file with an empty default.
    if (err instanceof SyntaxError) {
      try {
        fs.renameSync(statePath, `${statePath}.corrupt-${Date.now()}`)
        appendDiagLine(
          statePath,
          `state quarantined: ${path.basename(statePath)} (corrupt json)`,
        )
      } catch {}
      return null
    }
    throw err
  }
}

/** Atomic write: temp file in the same directory, then rename over the target. */
export function writeStateFile(statePath, data) {
  const dir = path.dirname(statePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `.${path.basename(statePath)}.${process.pid}.tmp`)
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
  chmod600(tmp)
  fs.renameSync(tmp, statePath)
  chmod600(statePath)
}

function emptyState() {
  return {
    deviceId: '',
    pairToken: '',
    host: '0.0.0.0',
    port: DEFAULT_HERMES_PORT,
    mobilePort: DEFAULT_MOBILE_PORT,
    pid: null,
    profiles: ['default'],
    createdAt: '',
    trustedDevices: [],
    pushTokens: [],
    // Which Hermes owns the upstream leg: 'serve' (classic, separate serve
    // daemon) or 'gateway' (single daemon: the gateway's own /api/ws with
    // per-dial interactive tickets; serve stays as the fallback leg).
    upstream: 'serve',
    tunnel: true,
  }
}

export function normalizeState(raw) {
  const state = { ...emptyState(), ...(raw && typeof raw === 'object' ? raw : {}) }
  if (state.pendingClaim && typeof state.pendingClaim === 'object') {
    const claim = state.pendingClaim
    const expired =
      typeof claim.expiresAt === 'number' && claim.expiresAt < Date.now()
    // Keep consumed claims until expiresAt so the foreground pairing CLI
    // observes `consumed: true` even if the phone immediately calls
    // `push.register` (which re-normalizes state). `isClaimUsable` still
    // rejects consumed claims.
    if (expired) {
      delete state.pendingClaim
    }
  }
  state.trustedDevices = Array.isArray(state.trustedDevices)
    ? state.trustedDevices
        .filter(d => d && typeof d.deviceId === 'string')
        .map(d =>
          d.popKey
            ? { ...d, popKey: parsePopPublicKey(d.popKey) ?? d.popKey }
            : d,
        )
    : []
  state.pushTokens = Array.isArray(state.pushTokens)
    ? state.pushTokens
        .map(t => {
          if (!t || typeof t !== 'object' || typeof t.token !== 'string') return null
          const pushKey = parsePopPublicKey(t.pushKey)
          return {
            token: t.token,
            profile: t.profile || 'default',
            ...(t.deviceId ? { deviceId: t.deviceId } : {}),
            ...(typeof t.locale === 'string' && LOCALE_RE.test(t.locale.trim())
              ? { locale: t.locale.trim().slice(0, 8) }
              : {}),
            ...(pushKey ? { pushKey } : {}),
          }
        })
        .filter(Boolean)
    : []
  state.profiles = Array.isArray(state.profiles) && state.profiles.length > 0
    ? state.profiles
    : ['default']
  state.port = Number.isFinite(Number(state.port)) ? Number(state.port) : DEFAULT_HERMES_PORT
  state.mobilePort = Number.isFinite(Number(state.mobilePort))
    ? Number(state.mobilePort)
    : DEFAULT_MOBILE_PORT
  state.upstream = state.upstream === 'gateway' ? 'gateway' : 'serve'
  state.tunnel = state.tunnel !== false
  return state
}
