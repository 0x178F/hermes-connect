import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { loadOrInitPairIdentity } from '../lib/pairing.mjs'
import { withStateLock } from '../lib/state-lock.mjs'
import {
  liveDaemonPidFromFile,
  normalizeState,
  readStateFile,
  resolveStatePath,
  writeStateFile,
} from '../lib/state.mjs'

let tmp
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-state-'))
})
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('state path resolution', () => {
  test('defaults under the Hermes home so backups carry it', () => {
    expect(resolveStatePath({ HERMES_HOME: '/tmp/hh' })).toBe('/tmp/hh/mobile-pair.json')
  })

  test('HERMES_PAIR_STATE still wins', () => {
    expect(
      resolveStatePath({ HERMES_HOME: '/tmp/hh', HERMES_PAIR_STATE: '/tmp/x.json' }),
    ).toBe('/tmp/x.json')
  })
})

describe('normalizeState', () => {
  test('fills defaults and drops malformed entries', () => {
    const state = normalizeState({
      trustedDevices: [{ deviceId: 'dev_a' }, null, { nope: true }],
      pushTokens: [{ token: 'ExpoPushToken[a]' }, 'ExpoPushToken[legacy-str]', 5],
      profiles: [],
      port: 'nope',
    })
    expect(state.trustedDevices).toHaveLength(1)
    expect(state.pushTokens).toEqual([{ token: 'ExpoPushToken[a]', profile: 'default' }])
    expect(state.profiles).toEqual(['default'])
    expect(state.port).toBe(9119)
    expect(state.mobilePort).toBe(19119)
  })

  test('preserves deviceId on push tokens (needed to sign rotation pushes)', () => {
    const state = normalizeState({
      pushTokens: [
        { token: 'ExpoPushToken[a]', profile: 'work', deviceId: 'dev_phone' },
        { token: 'ExpoPushToken[b]' },
      ],
    })
    expect(state.pushTokens[0]).toEqual({
      token: 'ExpoPushToken[a]',
      profile: 'work',
      deviceId: 'dev_phone',
    })
    expect(state.pushTokens[1]).toEqual({
      token: 'ExpoPushToken[b]',
      profile: 'default',
    })
  })

  test('keeps consumed pendingClaim until expiresAt so fast push.register does not race pairing CLI', () => {
    const future = Date.now() + 60_000
    const kept = normalizeState({
      pendingClaim: { secretHash: 'abc', consumed: true, expiresAt: future },
    })
    expect(kept.pendingClaim?.consumed).toBe(true)

    const pruned = normalizeState({
      pendingClaim: { secretHash: 'abc', consumed: true, expiresAt: Date.now() - 1000 },
    })
    expect(pruned.pendingClaim).toBeUndefined()
  })

  test('loadOrInitPairIdentity preserves the upstream selector across rebuilds', () => {
    const statePath = path.join(tmp, 'mobile-pair.json')
    writeStateFile(statePath, {
      deviceId: 'hdev_x',
      pairToken: 'hm_secret',
      trustedDevices: [],
      upstream: 'gateway',
    })
    const identity = loadOrInitPairIdentity({ statePath, lockDir: tmp })
    expect(identity.upstream).toBe('gateway')
    expect(JSON.parse(fs.readFileSync(statePath, 'utf8')).upstream).toBe('gateway')
  })

  test('loadOrInitPairIdentity passes through unknown state keys (rendezvous pair)', () => {
    const statePath = path.join(tmp, 'mobile-pair.json')
    writeStateFile(statePath, {
      deviceId: 'hdev_x',
      pairToken: 'hm_secret',
      trustedDevices: [],
      rendezvousTopic: 'hm-rdv-0123456789abcdef0123456789',
      rendezvousSecret: 'rdv-secret-0123456789abcdef0123456789',
      someFutureField: { nested: true },
    })
    const identity = loadOrInitPairIdentity({ statePath, lockDir: tmp })
    expect(identity.rendezvousTopic).toBe('hm-rdv-0123456789abcdef0123456789')
    expect(identity.rendezvousSecret).toBe('rdv-secret-0123456789abcdef0123456789')
    expect(identity.someFutureField).toEqual({ nested: true })
    const onDisk = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    expect(onDisk.rendezvousTopic).toBe('hm-rdv-0123456789abcdef0123456789')
  })
})

describe('atomic write', () => {
  test('leaves no temp files behind', () => {
    const statePath = path.join(tmp, 'mobile-pair.json')
    writeStateFile(statePath, { deviceId: 'a' })
    writeStateFile(statePath, { deviceId: 'b' })
    expect(readStateFile(statePath).deviceId).toBe('b')
    expect(fs.readdirSync(tmp)).toEqual(['mobile-pair.json'])
  })
})

describe('upstream selector', () => {
  test("preserves 'gateway' across normalize and rebuilds", () => {
    const statePath = path.join(tmp, 'mobile-pair.json')
    writeStateFile(statePath, { deviceId: 'hdev', upstream: 'gateway' })
    expect(readStateFile(statePath).upstream).toBe('gateway')
  })

  test("an unknown or missing value normalizes to 'serve'", () => {
    expect(normalizeState({ upstream: 'gateway' }).upstream).toBe('gateway')
    expect(normalizeState({ upstream: 'docker' }).upstream).toBe('serve')
    expect(normalizeState({}).upstream).toBe('serve')
  })
})

describe('withStateLock', () => {
  test('own lock runs callback and releases the lock file', () => {
    const statePath = path.join(tmp, 's.json')
    const result = withStateLock(statePath, () => 42)
    expect(result).toBe(42)
    expect(fs.existsSync(`${statePath}.lock`)).toBe(false)
  })

  test('a fresh foreign lock degrades after waitMs without deleting it', () => {
    const statePath = path.join(tmp, 's.json')
    fs.writeFileSync(`${statePath}.lock`, 'someone-else')
    const t0 = Date.now()
    const result = withStateLock(statePath, () => 'ran', { waitMs: 250, staleMs: 60_000 })
    expect(result).toBe('ran')
    expect(Date.now() - t0).toBeGreaterThanOrEqual(200)
    // Degraded path must not remove a lock it does not own.
    expect(fs.existsSync(`${statePath}.lock`)).toBe(true)
  })

  test('a stale foreign lock is broken, used, and our owned lock released', () => {
    const statePath = path.join(tmp, 's.json')
    fs.writeFileSync(`${statePath}.lock`, 'stale-holder')
    const old = new Date(Date.now() - 60_000)
    fs.utimesSync(`${statePath}.lock`, old, old)
    const result = withStateLock(statePath, () => 7, { staleMs: 5000, waitMs: 1000 })
    expect(result).toBe(7)
    expect(fs.existsSync(`${statePath}.lock`)).toBe(false)
  })
})

describe('liveDaemonPidFromFile (duplicate-spawn guard)', () => {
  const pidfilePath = () => path.join(tmp, 'mobile-gatekeeper.pid')

  test('returns null when pidfile is missing', () => {
    expect(liveDaemonPidFromFile(pidfilePath())).toBeNull()
  })

  test('returns null for garbage or empty pidfile', () => {
    const f = pidfilePath()
    fs.writeFileSync(f, 'not-a-pid\n')
    expect(liveDaemonPidFromFile(f)).toBeNull()
    fs.writeFileSync(f, '\n')
    expect(liveDaemonPidFromFile(f)).toBeNull()
  })

  test('returns null for a dead pid (stale entry)', () => {
    const f = pidfilePath()
    const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)'])
    expect(dead.status).toBe(0)
    fs.writeFileSync(f, `${dead.pid}\n`)
    expect(liveDaemonPidFromFile(f)).toBeNull()
  })

  test('returns null for a live foreign pid (reused PID)', () => {
    const f = pidfilePath()
    fs.writeFileSync(f, `${process.pid}\n`)
    expect(liveDaemonPidFromFile(f)).toBeNull()
  })

  test('returns null for a live unrelated sleep process', () => {
    const f = pidfilePath()
    const sleeper = spawn('sleep', ['300'])
    try {
      expect(sleeper.pid).toBeGreaterThan(0)
      fs.writeFileSync(f, `${sleeper.pid}\n`)
      expect(liveDaemonPidFromFile(f)).toBeNull()
    } finally {
      sleeper.kill('SIGKILL')
    }
  })

  test('returns null when command line has only --daemon without pair.mjs', () => {
    const f = pidfilePath()
    const stranger = spawn('sh', ['-c', 'sleep 10; exit 0 # --daemon (foreign daemon fixture)'])
    try {
      fs.writeFileSync(f, `${stranger.pid}\n`)
      expect(liveDaemonPidFromFile(f)).toBeNull()
    } finally {
      stranger.kill('SIGKILL')
    }
  })

  test('returns null when command line has only pair.mjs without --daemon', () => {
    const f = pidfilePath()
    const fg = spawn('sh', ['-c', 'sleep 10; exit 0 # pair.mjs (foreground fixture)'])
    try {
      fs.writeFileSync(f, `${fg.pid}\n`)
      expect(liveDaemonPidFromFile(f)).toBeNull()
    } finally {
      fg.kill('SIGKILL')
    }
  })

  test('returns the pid when command line names pair.mjs --daemon', () => {
    const f = pidfilePath()
    // Trailing exit 0 stops sh from exec-optimizing into sleep, keeping both markers visible to ps.
    const daemonish = spawn('sh', [
      '-c',
      'sleep 10; exit 0 # pair.mjs --daemon (dup-guard identity fixture)',
    ])
    try {
      fs.writeFileSync(f, `${daemonish.pid}\n`)
      expect(liveDaemonPidFromFile(f)).toBe(daemonish.pid)
    } finally {
      daemonish.kill('SIGKILL')
    }
  })
})

describe('readStateFile and loadOrInitPairIdentity', () => {
  test('readStateFile throws non-ENOENT OS read errors instead of returning null', () => {
    const dirAsStatePath = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-state-eisdir-'))
    try {
      expect(() => readStateFile(dirAsStatePath)).toThrow()
    } finally {
      fs.rmSync(dirAsStatePath, { recursive: true, force: true })
    }
  })

  test('HERMES_PORT overrides stored port when upstream is not running and reset preserves host settings', () => {
    const statePath = path.join(tmp, 'mobile-pair.json')
    writeStateFile(statePath, {
      deviceId: 'hdev_old',
      pairToken: 'hm_old_token',
      host: '127.0.0.1',
      port: 9119,
      mobilePort: 19129,
      tunnel: false,
      upstream: 'serve',
      trustedDevices: [{ deviceId: 'dev_1', name: 'Phone' }],
      pushTokens: [{ token: 'ExponentPushToken[x]' }],
    })
    const prevPort = process.env.HERMES_PORT
    const prevLockDir = process.env.HERMES_GATEWAY_LOCK_DIR
    process.env.HERMES_PORT = '9222'
    process.env.HERMES_GATEWAY_LOCK_DIR = path.join(tmp, 'no-locks')
    try {
      const updated = loadOrInitPairIdentity({ statePath })
      expect(updated.port).toBe(9222)
      expect(updated.pairToken).toBe('hm_old_token')

      const reset = loadOrInitPairIdentity({ statePath, reset: true })
      expect(reset.pairToken).not.toBe('hm_old_token')
      expect(reset.deviceId).not.toBe('hdev_old')
      expect(reset.host).toBe('127.0.0.1')
      expect(reset.mobilePort).toBe(19129)
      expect(reset.port).toBe(9222)
      expect(reset.tunnel).toBe(false)
      expect(reset.upstream).toBe('serve')
      expect(reset.trustedDevices).toEqual([])
      expect(reset.pushTokens).toEqual([])
    } finally {
      if (prevPort === undefined) delete process.env.HERMES_PORT
      else process.env.HERMES_PORT = prevPort
      if (prevLockDir === undefined) delete process.env.HERMES_GATEWAY_LOCK_DIR
      else process.env.HERMES_GATEWAY_LOCK_DIR = prevLockDir
    }
  })
})
