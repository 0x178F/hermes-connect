import { afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from 'bun:test'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openAeadBox } from '../lib/e2e-primitives.mjs'
import {
  rendezvousSignatureFresh,
  startRendezvousRefresh,
} from '../lib/rendezvous.mjs'
import {
  maintainDaemonTunnel,
  readDaemonTunnelUrl,
  stopDaemonTunnelChildren,
  tryStartCloudflaredTunnel,
} from '../lib/tunnel.mjs'

const wait = ms => new Promise(r => setTimeout(r, ms))

function fakeChild() {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.kill = mock(() => child.emit('exit', null, 'SIGTERM'))
  return child
}

function openRendezvousAnnouncement(raw, secret) {
  const outer = typeof raw === 'string' ? JSON.parse(raw) : raw
  const key = Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(String(secret), 'utf8'),
      Buffer.from('hermes-rendezvous-v2', 'utf8'),
      Buffer.from('hermes-connect-rdv-seal-v2', 'utf8'),
      32,
    ),
  )
  return JSON.parse(openAeadBox(key, Buffer.from(outer.ct, 'base64url')).toString('utf8'))
}

describe('tryStartCloudflaredTunnel', () => {
  test('kills an unregistered tunnel child when startup times out', async () => {
    const child = fakeChild()
    try {
      const started = tryStartCloudflaredTunnel(19119, 10, { spawnImpl: () => child })
      child.stdout.emit('data', Buffer.from('https://fixture.trycloudflare.com'))
      expect(await started).toBeNull()
      expect(child.kill).toHaveBeenCalledTimes(1)
    } finally {
      child.emit('exit')
    }
  })

  test('returns null if spawning throws synchronously', async () => {
    const spawnImpl = mock(() => {
      throw new Error('fixture spawn failed')
    })
    expect(await tryStartCloudflaredTunnel(19119, 10, { spawnImpl })).toBeNull()
    expect(spawnImpl).toHaveBeenCalledTimes(1)
  })
})

describe('stopDaemonTunnelChildren', () => {
  test('kills each live child once, even if a kill throws, and skips exited children', async () => {
    const broken = fakeChild()
    const live = fakeChild()
    const exited = fakeChild()
    broken.kill.mockImplementation(() => {
      throw new Error('fixture kill failed')
    })
    try {
      for (const child of [broken, live, exited]) {
        const started = tryStartCloudflaredTunnel(19119, 200, { spawnImpl: () => child })
        child.stdout.emit(
          'data',
          Buffer.from('https://fixture.trycloudflare.com\nRegistered tunnel connection'),
        )
        expect(await started).toEqual({ url: 'https://fixture.trycloudflare.com', child })
      }
      exited.emit('exit', 0)
      stopDaemonTunnelChildren()
      stopDaemonTunnelChildren()
      expect(broken.kill).toHaveBeenCalledTimes(1)
      expect(live.kill).toHaveBeenCalledTimes(1)
      expect(exited.kill).not.toHaveBeenCalled()
    } finally {
      for (const child of [broken, live, exited]) child.emit('exit')
    }
  })
})

describe('readDaemonTunnelUrl', () => {
  let dir
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-tunnel-'))
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  test('accepts a fresh URL file', () => {
    const file = path.join(dir, 'tunnel.json')
    fs.writeFileSync(
      file,
      JSON.stringify({ url: 'https://abc-def.trycloudflare.com', at: Date.now() }),
    )
    expect(readDaemonTunnelUrl(file)).toBe('https://abc-def.trycloudflare.com')
  })

  test('rejects a stale URL (>15 min) so phones re-pair instead of chasing a dead edge', () => {
    const file = path.join(dir, 'tunnel.json')
    fs.writeFileSync(
      file,
      JSON.stringify({
        url: 'https://stale-url.trycloudflare.com',
        at: Date.now() - 16 * 60 * 1000,
      }),
    )
    expect(readDaemonTunnelUrl(file)).toBeNull()
  })

  test('rejects non-https payloads and garbage', () => {
    const file = path.join(dir, 'tunnel.json')
    fs.writeFileSync(file, JSON.stringify({ url: 'http://not-tls', at: Date.now() }))
    expect(readDaemonTunnelUrl(file)).toBeNull()
    fs.writeFileSync(file, 'not json')
    expect(readDaemonTunnelUrl(file)).toBeNull()
    expect(readDaemonTunnelUrl(path.join(dir, 'missing.json'))).toBeNull()
  })

  test('a recently written URL with a dead owner is not fresh', async () => {
    const file = path.join(dir, 'tunnel.json')
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'])
    await new Promise(r => child.once('exit', r))
    fs.writeFileSync(
      file,
      JSON.stringify({ url: 'https://dead.trycloudflare.com', at: Date.now(), pid: child.pid }),
    )
    expect(readDaemonTunnelUrl(file)).toBeNull()
  })
})

describe('maintainDaemonTunnel', () => {
  test('healthy child refreshes disk at 16min and 4h; rendezvous signs current time; exit invalidates it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-refresh-'))
    const file = path.join(dir, 'tunnel.json')
    const statePath = path.join(dir, 'state.json')
    const child = new EventEmitter()
    child.pid = process.pid
    const url = 'https://healthy.trycloudflare.com'
    const initial = Date.now()
    const fetchImpl = globalThis.fetch
    const announcements = []
    globalThis.fetch = async (_url, init) => {
      announcements.push(JSON.parse(init.body))
      return { ok: true }
    }
    let starts = 0
    let timer
    let running
    try {
      running = maintainDaemonTunnel(1234, file, {
        refreshMs: 5,
        startTunnel: async () => {
          if (starts++) throw new Error('test loop stopped')
          return { url, child }
        },
      }).catch(e => e.message)
      await wait(15)
      for (const elapsed of [16 * 60_000, 4 * 60 * 60_000]) {
        setSystemTime(initial + elapsed)
        await wait(15)
        expect(readDaemonTunnelUrl(file)).toBe(url)
        timer = startRendezvousRefresh({
          statePath,
          readCurrentUrl: () => readDaemonTunnelUrl(file),
        })
        await wait(2)
        clearInterval(timer)
        const outer = announcements.at(-1)
        const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
        expect(outer.t).toBe('rdv2')
        expect('url' in outer).toBe(false)
        const msg = openRendezvousAnnouncement(outer, state.rendezvousSecret)
        expect(msg.url).toBe(url)
        expect(msg.at).toBe(Date.now())
        expect(msg.sig2).toBe(rendezvousSignatureFresh(state.rendezvousSecret, url, msg.at))
      }
      child.emit('exit', 0)
      expect(await running).toBe('test loop stopped')
      expect(readDaemonTunnelUrl(file)).toBeNull()
    } finally {
      clearInterval(timer)
      child.emit('exit', 0)
      await running
      setSystemTime()
      globalThis.fetch = fetchImpl
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('retries rendezvous publish on transient failure before sending wake push', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-rdv-retry-'))
    const file = path.join(dir, 'tunnel.json')
    const child = new EventEmitter()
    child.pid = process.pid
    let starts = 0
    let rdvAttempts = 0
    const pushes = []
    let running
    try {
      running = maintainDaemonTunnel(1234, file, {
        refreshMs: 60_000,
        rendezvousRetryDelaysMs: [5, 5],
        startTunnel: async () => {
          if (starts++) throw new Error('test loop stopped')
          return { url: 'https://retry-ok.trycloudflare.com', child }
        },
        onRendezvousUrl: async () => {
          rdvAttempts += 1
          return rdvAttempts >= 2
        },
        onUrlChanged: async url => {
          pushes.push(url)
        },
      }).catch(e => e.message)
      await wait(40)
      expect(rdvAttempts).toBe(2)
      expect(pushes).toEqual(['https://retry-ok.trycloudflare.com'])
      setSystemTime(Date.now() + 65_000)
      child.emit('exit', 0)
      expect(await running).toBe('test loop stopped')
    } finally {
      setSystemTime(Date.now() + 65_000)
      child.emit('exit', 0)
      await running
      setSystemTime()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('suppresses wake push when all rendezvous retries fail', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-rdv-exhaust-'))
    const file = path.join(dir, 'tunnel.json')
    const child = new EventEmitter()
    child.pid = process.pid
    let starts = 0
    let rdvAttempts = 0
    const pushes = []
    let running
    try {
      running = maintainDaemonTunnel(1234, file, {
        refreshMs: 60_000,
        rendezvousRetryDelaysMs: [5, 5],
        startTunnel: async () => {
          if (starts++) throw new Error('test loop stopped')
          return { url: 'https://retry-fail.trycloudflare.com', child }
        },
        onRendezvousUrl: async () => {
          rdvAttempts += 1
          return false
        },
        onUrlChanged: async url => {
          pushes.push(url)
        },
      }).catch(e => e.message)
      await wait(50)
      expect(rdvAttempts).toBe(3)
      expect(pushes).toEqual([])
      setSystemTime(Date.now() + 65_000)
      child.emit('exit', 0)
      expect(await running).toBe('test loop stopped')
    } finally {
      setSystemTime(Date.now() + 65_000)
      child.emit('exit', 0)
      await running
      setSystemTime()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('stopDaemonTunnelChildren removes tunnel file only when owned PID matches', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-tunnel-stop-'))
    const ownedFile = path.join(dir, 'owned.json')
    const foreignFile = path.join(dir, 'foreign.json')
    const child = fakeChild()
    child.stderr = new EventEmitter()
    child.pid = 424242
    child.kill = mock(() => {})
    try {
      const starting = tryStartCloudflaredTunnel(1234, 500, { spawnImpl: () => child })
      child.stdout.emit(
        'data',
        Buffer.from('https://owned-stop.trycloudflare.com\nRegistered tunnel connection\n'),
      )
      const res1 = await starting
      expect(res1?.url).toBe('https://owned-stop.trycloudflare.com')
      fs.writeFileSync(foreignFile, JSON.stringify({ url: 'https://foreign.trycloudflare.com', pid: 999999, at: Date.now() }))
      stopDaemonTunnelChildren(foreignFile)
      expect(fs.existsSync(foreignFile)).toBe(true)

      const child2 = fakeChild()
      child2.stderr = new EventEmitter()
      child2.pid = 434343
      child2.kill = mock(() => {})
      const starting2 = tryStartCloudflaredTunnel(1234, 500, { spawnImpl: () => child2 })
      child2.stdout.emit(
        'data',
        Buffer.from('https://owned-stop-2.trycloudflare.com\nRegistered tunnel connection\n'),
      )
      const res2 = await starting2
      expect(res2?.url).toBe('https://owned-stop-2.trycloudflare.com')
      fs.writeFileSync(ownedFile, JSON.stringify({ url: 'https://owned-stop-2.trycloudflare.com', pid: 434343, at: Date.now() }))
      stopDaemonTunnelChildren(ownedFile)
      expect(fs.existsSync(ownedFile)).toBe(false)
    } finally {
      stopDaemonTunnelChildren()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
