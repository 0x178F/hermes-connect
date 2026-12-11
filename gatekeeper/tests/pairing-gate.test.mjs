import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, test } from 'bun:test'

import {
  describeUpstreamFailure,
  ensureHermesServerListening,
  fetchLoopbackDashboardToken,
} from '../lib/pairing.mjs'

const identity = { port: 9119, pairToken: 'hm_master' }
const noWait = async () => {}

function fakeSpawn(behaviour = 'ok') {
  const calls = []
  const impl = (cmd, args) => {
    calls.push({ cmd, args })
    if (behaviour === 'throw') throw new Error('ENOENT hermes')
    return { on() {}, unref() {} }
  }
  impl.calls = calls
  return impl
}

describe('upstream readiness gate', () => {
  test('an upstream that is already up needs no spawn', async () => {
    const spawnImpl = fakeSpawn()
    const gate = await ensureHermesServerListening(identity, {
      waitMs: 5000,
      probeToken: async () => 'upstream-token',
      spawnImpl,
      sleep: noWait,
    })

    expect(gate).toMatchObject({ ok: true, mode: 'loopback-dashboard', port: 9119 })
    expect(spawnImpl.calls).toHaveLength(0)
  })

  test('a slow upstream is waited for and still reported ready', async () => {
    let probe = 0
    const gate = await ensureHermesServerListening(identity, {
      waitMs: 5000,
      probeToken: async () => (++probe > 2 ? 'upstream-token' : null),
      spawnImpl: fakeSpawn(),
      sleep: noWait,
    })

    expect(gate.ok).toBe(true)
    expect(probe).toBeGreaterThan(2)
  })

  test('never ready means no QR: reason timeout', async () => {
    const gate = await ensureHermesServerListening(identity, {
      waitMs: 1,
      probeToken: async () => null,
      isListening: async () => false,
      spawnImpl: fakeSpawn(),
      sleep: noWait,
    })

    expect(gate.ok).toBe(false)
    expect(gate.reason).toBe('timeout')
    expect(describeUpstreamFailure(gate)).toContain('did not become ready')
  })

  test('a port held by something else is called out', async () => {
    const gate = await ensureHermesServerListening(identity, {
      waitMs: 1,
      probeToken: async () => null,
      isListening: async () => true,
      spawnImpl: fakeSpawn(),
      sleep: noWait,
    })

    expect(gate).toMatchObject({ ok: false, reason: 'no-dashboard-token' })
    expect(describeUpstreamFailure(gate)).toContain('something else may hold the port')
  })

  test('a failing launcher is surfaced instead of hidden', async () => {
    const gate = await ensureHermesServerListening(identity, {
      waitMs: 5000,
      probeToken: async () => null,
      spawnImpl: fakeSpawn('throw'),
      sleep: noWait,
    })

    expect(gate).toMatchObject({ ok: false, reason: 'spawn-failed' })
    expect(describeUpstreamFailure(gate)).toContain('ENOENT hermes')
  })

  test('fetchLoopbackDashboardToken matches desktop-serve by port and verifies /api/health on headless hosts', async () => {
    const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-lock-port-'))
    const prevLockDir = process.env.HERMES_GATEWAY_LOCK_DIR
    const deskServer = http.createServer((req, res) => {
      if (req.url === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, version: '1.0.0' }))
        return
      }
      res.writeHead(404)
      res.end('no web dist')
    })
    const rogueServer = http.createServer((_req, res) => {
      res.writeHead(404)
      res.end('unrelated service')
    })
    await new Promise(r => deskServer.listen(0, '127.0.0.1', r))
    await new Promise(r => rogueServer.listen(0, '127.0.0.1', r))
    const deskPort = deskServer.address().port
    const roguePort = rogueServer.address().port
    const serveTok = 'serve-tok-1'
    const deskTok = 'desktop-tok-2'
    const fp = tok => crypto.createHash('sha256').update(tok, 'utf8').digest('hex').slice(0, 16)
    fs.writeFileSync(
      path.join(lockDir, 'host-serve.json'),
      JSON.stringify({ port: roguePort, pid: process.pid, tokenFingerprint: fp(serveTok) }),
    )
    fs.writeFileSync(path.join(lockDir, 'host-serve.token'), serveTok)
    fs.writeFileSync(
      path.join(lockDir, 'host-desktop-serve.json'),
      JSON.stringify({ port: deskPort, pid: process.pid, tokenFingerprint: fp(deskTok) }),
    )
    fs.writeFileSync(path.join(lockDir, 'host-desktop-serve.token'), deskTok)
    try {
      process.env.HERMES_GATEWAY_LOCK_DIR = lockDir
      expect(await fetchLoopbackDashboardToken(deskPort)).toBe(deskTok)
      expect(await fetchLoopbackDashboardToken(roguePort)).toBeNull()
      expect(await fetchLoopbackDashboardToken(deskPort + 1)).toBeNull()
    } finally {
      if (prevLockDir === undefined) delete process.env.HERMES_GATEWAY_LOCK_DIR
      else process.env.HERMES_GATEWAY_LOCK_DIR = prevLockDir
      await new Promise(r => deskServer.close(r))
      await new Promise(r => rogueServer.close(r))
      fs.rmSync(lockDir, { recursive: true, force: true })
    }
  })
})
