import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { issuePendingClaim } from '../lib/claim.mjs'
import { loadOrCreateE2EKeys } from '../lib/e2e-primitives.mjs'
import { resolvePreviewFile } from '../lib/media-staging.mjs'
import { popMessage } from '../lib/pop.mjs'
import { createIpRateLimiter, normalizeRateLimitKey } from '../lib/rate-limit.mjs'
import { createOneTimeClaimServer } from '../lib/server.mjs'
import { resolveHermesHome, writeStateFile } from '../lib/state.mjs'
import { derivePinnedDeviceToken } from '../lib/tokens.mjs'
import { FRAME_OP, buildFrame, parseFrames } from '../lib/ws-frames.mjs'
import { createE2EClient, createSealedClaimClient } from './e2e-test-client.mjs'
import { relay, until } from './relay-fixture.mjs'

const MASTER = 'hm_master'
const UPSTREAM_TOKEN = 'up-tok'
const POP_PAIR = crypto.generateKeyPairSync('ed25519')
const POP_KEY_B64 = POP_PAIR.publicKey
  .export({ type: 'spki', format: 'der' })
  .subarray(-32)
  .toString('base64url')
const DEVICE = {
  deviceId: 'dev_phone',
  devicePublicKey: 'pk_phone',
  popPublicKey: POP_KEY_B64,
  popKey: POP_KEY_B64,
}
const signPop = (sid, token) =>
  crypto
    .sign(null, Buffer.from(popMessage(sid, token)), POP_PAIR.privateKey)
    .toString('base64url')

let dir
let statePath
let upstream
let gatekeeper
let gatekeeperPort
let upstreamPort
let upstreamAuthSeen = []
let upstreamUpgrades = []
let upstreamSockets = new Set()

const deviceToken = () =>
  derivePinnedDeviceToken(MASTER, DEVICE.deviceId, DEVICE.devicePublicKey)

async function listen(server) {
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  return server.address().port
}

const call = (pathname, options = {}) =>
  fetch(`http://127.0.0.1:${gatekeeperPort}${pathname}`, options)

const authed = token => ({
  headers: { Authorization: `Bearer ${token}`, 'X-Hermes-Session-Token': token },
})

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-gatekeeper-'))
  statePath = path.join(dir, 'mobile-pair.json')
  writeStateFile(statePath, {
    deviceId: 'hdev_host',
    pairToken: MASTER,
    trustedDevices: [DEVICE],
  })
  upstreamAuthSeen = []
  upstreamUpgrades = []

  upstream = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end(`<script>window.__HERMES_SESSION_TOKEN__ = "${UPSTREAM_TOKEN}";</script>`)
      return
    }
    if (req.url.startsWith('/api/profiles')) {
      upstreamAuthSeen.push(req.headers.authorization)
      if (req.headers.authorization !== `Bearer ${UPSTREAM_TOKEN}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end('{}')
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ profiles: [{ name: 'default' }] }))
      return
    }
    res.writeHead(404)
    res.end('{}')
  })
  upstreamPort = await listen(upstream)

  // Minimal WS echo-less upstream so sealed sessions stay alive once authed.
  upstream.on('upgrade', (req, socket) => {
    upstreamUpgrades.push({ url: req.url || '', protocols: req.headers['sec-websocket-protocol'] || '' })
    upstreamSockets.add(socket)
    socket.on('close', () => upstreamSockets.delete(socket))
    const accept = crypto
      .createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    socket.on('data', () => {})
  })

  gatekeeper = await createOneTimeClaimServer({
    activeToken: MASTER,
    targetPort: upstreamPort,
    listenPort: 0,
    statePath,
    resolveUpstreamToken: async () => 'upstream-test-token',
  })
  gatekeeperPort = gatekeeper.claimPort
})

afterEach(async () => {
  // Open upgraded sockets keep server.close() pending forever.
  for (const socket of upstreamSockets) socket.destroy()
  upstreamSockets.clear()
  await gatekeeper.close()
  await new Promise(r => upstream.close(r))
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('/claim', () => {
  function sealClaim(payload) {
    const keys = loadOrCreateE2EKeys(statePath)
    const sealer = createSealedClaimClient(keys.publicKeyRaw)
    return { sealer, body: JSON.stringify(sealer.sealRequest(payload)) }
  }

  test('plaintext /claim is rejected with 400 and counted against IP lockout', async () => {
    issuePendingClaim({ statePath, secret: 'otc_right' })
    const res = await call('/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ claim: 'otc_right', ...DEVICE }),
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ ok: false, error: 'sealed_claim_required' })
  })

  test('POST /claim with non-string payload fields returns 400 and never throws', async () => {
    const { body } = sealClaim({
      claim: 'otc_test',
      deviceId: { toString: 1 },
    })
    const res = await call('/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ ok: false, error: 'invalid_claim_payload' })
  })

  test('a wrong secret is 401 and is counted', async () => {
    issuePendingClaim({ statePath, secret: 'otc_right' })
    const { body } = sealClaim({ claim: 'otc_wrong', ...DEVICE })

    const res = await call('/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    })

    expect(res.status).toBe(401)
    expect(await res.json()).toMatchObject({ ok: false, error: 'invalid_claim' })
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    expect(state.pendingClaim.failedCount).toBe(1)
  })

  test('a correct secret returns a sealed device token and burns the claim', async () => {
    issuePendingClaim({ statePath, secret: 'otc_right' })
    const first = sealClaim({ claim: 'otc_right', ...DEVICE })

    const ok = await call('/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: first.body,
    })
    const rawEnvelope = await ok.json()
    expect(ok.status).toBe(200)
    expect(JSON.stringify(rawEnvelope)).not.toContain(deviceToken())
    const body = first.sealer.openResponse(rawEnvelope)
    expect(body.token).toBe(deviceToken())
    expect(body.deviceId).toBe(DEVICE.deviceId)

    const second = sealClaim({ claim: 'otc_right', ...DEVICE })
    const again = await call('/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: second.body,
    })
    expect(again.status).toBe(410)
  })

  test('no pending claim at all is 410, not a crash', async () => {
    const { body } = sealClaim({ claim: 'otc_anything', ...DEVICE })
    const res = await call('/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    })
    expect(res.status).toBe(410)
  })
})

describe('gatekeeper HTTP zero-trust surface', () => {
  test('removed HTTP endpoints return 404 with or without credentials and never mutate state', async () => {
    const token = deviceToken()
    expect((await call('/api/profiles')).status).toBe(404)
    expect((await call('/api/profiles', authed(MASTER))).status).toBe(404)
    expect((await call('/api/profiles', authed(token))).status).toBe(404)
    expect((await call('/api/profiles', { method: 'POST', ...authed(token), body: '{}' })).status).toBe(404)
    expect((await call('/api/push/register', { method: 'GET', ...authed(token) })).status).toBe(404)
    expect(
      (
        await call('/api/push/register', {
          method: 'POST',
          ...authed(token),
          body: JSON.stringify({ pushToken: 'ExpoPushToken[phone]' }),
        })
      ).status,
    ).toBe(404)
    expect((await call('/api/auth/ws-ticket', { method: 'POST', body: '{}' })).status).toBe(404)
    expect((await call('/api/auth/ws-ticket', { method: 'POST', ...authed(token), body: '{}' })).status).toBe(404)
    expect((await call('/admin', authed(token))).status).toBe(404)
    expect(upstreamAuthSeen).toEqual([])
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    expect(state.pushTokens ?? []).toEqual([])
  })
})

async function openSealedSocket(
  token,
  { authenticate = true, sign = signPop, autoClose = false } = {},
) {
  const keys = loadOrCreateE2EKeys(statePath)
  const e2e = createE2EClient(keys.publicKeyRaw)
  const ws = new WebSocket(`ws://127.0.0.1:${gatekeeperPort}/api/ws`, ['hermes-gateway-v1'])
  try {
    await new Promise((resolve, reject) => {
      ws.onopen = resolve
      ws.onerror = () => reject(new Error('ws open failed'))
    })
    ws.send(JSON.stringify(e2e.hello()))
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(authenticate ? 'sealed auth did not complete' : 'no e2e.ready')),
        3000,
      )
      ws.onmessage = event => {
        const frame = JSON.parse(String(event.data))
        if (frame.type === 'e2e.ready') {
          e2e.complete(frame)
          if (!authenticate) {
            clearTimeout(timer)
            resolve()
            return
          }
          const authFrame = sign
            ? { type: 'auth.token', token, sig: sign(frame.sid, token) }
            : { type: 'auth.token', token }
          ws.send(JSON.stringify(e2e.seal(authFrame)))
          return
        }
        const plain = e2e.open(frame)
        if (plain.type === 'auth.ok') {
          clearTimeout(timer)
          resolve()
        }
      }
      ws.onclose = () => {
        clearTimeout(timer)
        reject(new Error('socket closed during handshake'))
      }
    })
    ws.onmessage = null
    ws.onclose = null
    if (autoClose) ws.close()
    return { ws, e2e }
  } catch (err) {
    ws.onmessage = null
    ws.onclose = null
    try {
      ws.close()
    } catch {}
    throw err
  }
}

describe('sealed session lifecycle', () => {
  test('a revoked device loses its live sealed socket', async () => {
    await gatekeeper.close()
    gatekeeper = await createOneTimeClaimServer({
      activeToken: MASTER,
      targetPort: upstreamPort,
      listenPort: 0,
      statePath,
      tokenSweepMs: 80,
      resolveUpstreamToken: async () => 'upstream-test-token',
    })
    gatekeeperPort = gatekeeper.claimPort

    const { ws } = await openSealedSocket(deviceToken())
    writeStateFile(statePath, {
      deviceId: 'hdev_host',
      pairToken: MASTER,
      trustedDevices: [],
    })
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('revoked socket was never cut')),
        2000,
      )
      ws.onclose = () => {
        clearTimeout(timer)
        resolve()
      }
    })
  })

  test('push.register over the sealed channel persists token and pushKey without crossing HTTP', async () => {
    const { ws, e2e } = await openSealedSocket(deviceToken())
    const pushKey = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString('base64url')
    try {
      const reply = new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('push.register reply never arrived')),
          3000,
        )
        ws.onmessage = event => {
          const plain = e2e.open(JSON.parse(String(event.data)))
          if (plain.id === 'pr1') {
            clearTimeout(timer)
            resolve(plain)
          }
        }
      })
      ws.send(
        JSON.stringify(
          e2e.seal({
            jsonrpc: '2.0',
            id: 'pr1',
            method: 'push.register',
            params: { pushToken: 'ExpoPushToken[sealed]', locale: 'tr', pushKey },
          }),
        ),
      )
      const res = await reply
      expect(res.result?.ok).toBe(true)
      const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
      expect(state.pushTokens[0]).toMatchObject({
        token: 'ExpoPushToken[sealed]',
        deviceId: DEVICE.deviceId,
        profile: 'default',
        locale: 'tr',
        pushKey,
      })
    } finally {
      try {
        ws.close()
      } catch {}
    }
  })

  test('an RPC naming another profile is refused and cuts the socket', async () => {
    const pinned = {
      deviceId: 'dev_pinned',
      devicePublicKey: 'pk_pinned',
      profile: 'work',
      popKey: POP_KEY_B64,
    }
    writeStateFile(statePath, {
      deviceId: 'hdev_host',
      pairToken: MASTER,
      trustedDevices: [pinned],
    })
    const token = derivePinnedDeviceToken(
      MASTER,
      pinned.deviceId,
      pinned.devicePublicKey,
      'work',
    )
    const { ws, e2e } = await openSealedSocket(token)
    ws.send(
      JSON.stringify(
        e2e.seal({
          jsonrpc: '2.0',
          id: 'm1',
          method: 'session.list',
          params: { profile: 'default' },
        }),
      ),
    )
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('cross-profile RPC was never cut')),
        2000,
      )
      ws.onclose = () => {
        clearTimeout(timer)
        resolve()
      }
    })
  })
})

describe('/preview', () => {
  function writeFixture(name, bytes) {
    const previewDir = path.join(resolveHermesHome(), 'cache', 'mobile-previews')
    fs.mkdirSync(previewDir, { recursive: true })
    const filePath = path.join(previewDir, `${path.basename(dir)}-${name}`)
    fs.writeFileSync(filePath, bytes, { flag: 'wx' })
    return filePath
  }

  function makeWavBytes() {
    const sampleRate = 8000
    const sampleCount = 160
    const wav = Buffer.alloc(44 + sampleCount * 2)
    wav.write('RIFF', 0)
    wav.writeUInt32LE(36 + sampleCount * 2, 4)
    wav.write('WAVE', 8)
    wav.write('fmt ', 12)
    wav.writeUInt32LE(16, 16)
    wav.writeUInt16LE(1, 20)
    wav.writeUInt16LE(1, 22)
    wav.writeUInt32LE(sampleRate, 24)
    wav.writeUInt32LE(sampleRate * 2, 28)
    wav.writeUInt16LE(2, 32)
    wav.writeUInt16LE(16, 34)
    wav.write('data', 36)
    wav.writeUInt32LE(sampleCount * 2, 40)
    for (let i = 0; i < sampleCount; i++) {
      wav.writeInt16LE(
        Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 8000),
        44 + i * 2,
      )
    }
    return wav
  }

  test('HTTP GET /preview/* is disabled for files, extensions, traversal, and directories', async () => {
    const wav = makeWavBytes()
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    )
    const wavPath = writeFixture('hm-gatekeeper-test.wav', wav)
    const pngPath = writeFixture('hm-gatekeeper-test.png', png)
    const dirCandidate = path.join(
      resolveHermesHome(),
      'cache',
      'mobile-previews',
      `${path.basename(dir)}-dir.png`,
    )
    fs.mkdirSync(dirCandidate, { recursive: true })
    try {
      const token = deviceToken()
      for (const p of [
        `/preview/${path.basename(wavPath)}`,
        `/preview/${path.basename(pngPath)}`,
        '/preview/hm-gatekeeper-test.txt',
        '/preview/%2e%2e%2fhm-gatekeeper-test.wav',
        `/preview/${path.basename(dirCandidate)}`,
      ]) {
        const res = await call(p, authed(token))
        expect(res.status).toBe(404)
      }
      expect((await call(`/preview/${path.basename(wavPath)}`)).status).toBe(404)
    } finally {
      fs.rmSync(wavPath, { force: true })
      fs.rmSync(pngPath, { force: true })
      fs.rmSync(dirCandidate, { recursive: true, force: true })
    }
  })

  test('resolvePreviewFile isolates named profile previews from the default profile', () => {
    const isoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-prev-iso-'))
    const prevHome = process.env.HERMES_HOME
    process.env.HERMES_HOME = isoDir
    try {
      const defaultScratch = path.join(isoDir, 'cache', 'scratch')
      const workScratch = path.join(isoDir, 'profiles', 'work', 'cache', 'scratch')
      fs.mkdirSync(defaultScratch, { recursive: true })
      fs.mkdirSync(workScratch, { recursive: true })
      fs.writeFileSync(path.join(defaultScratch, 'default-only.png'), Buffer.from([1, 2, 3]))
      fs.writeFileSync(path.join(workScratch, 'work-only.png'), Buffer.from([4, 5, 6]))

      expect(resolvePreviewFile('default-only.png', { profile: 'default' })?.path).toBeTruthy()
      expect(resolvePreviewFile('default-only.png', { profile: 'work' })?.path).toBeNull()
      expect(resolvePreviewFile('work-only.png', { profile: 'work' })?.path).toBeTruthy()
      expect(resolvePreviewFile('work-only.png', { profile: 'default' })?.path).toBeNull()
      expect(resolvePreviewFile('work-only.png', { profile: '../default' })).toBeNull()
    } finally {
      if (prevHome === undefined) delete process.env.HERMES_HOME
      else process.env.HERMES_HOME = prevHome
      fs.rmSync(isoDir, { recursive: true, force: true })
    }
  })
})

describe('gateway upstream leg', () => {
  test('a graceful upstream FIN cuts the phone socket (no half-dead session)', async () => {
    const { ws } = await openSealedSocket(deviceToken())
    const ups = [...upstreamSockets]
    expect(ups.length).toBeGreaterThan(0)
    const closed = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('phone socket not cut within 2s of upstream FIN')),
        2000,
      )
      ws.onclose = () => {
        clearTimeout(timer)
        resolve(true)
      }
    })
    ups[ups.length - 1].end()
    await closed
  })

  test('a dial mints one ticket and upgrades the gateway leg with both subprotocols', async () => {
    const mints = []
    const gatewayUpstream = {
      apiOrigin: { host: '127.0.0.1', port: upstreamPort },
      mintInteractive: async () => {
        mints.push(Date.now())
        return { ticket: 'tk_single_use', expiresIn: 30 }
      },
    }
    await gatekeeper.close()
    gatekeeper = await createOneTimeClaimServer({
      activeToken: MASTER,
      targetPort: upstreamPort,
      listenPort: 0,
      statePath,
      gatewayUpstream,
      resolveUpstreamToken: async () => 'upstream-test-token',
    })
    gatekeeperPort = gatekeeper.claimPort

    await openSealedSocket(deviceToken(), { autoClose: true })

    expect(mints).toHaveLength(1)
    const upgrades = upstreamUpgrades.filter(u => u.url.startsWith('/api/ws'))
    expect(upgrades.length).toBeGreaterThanOrEqual(1)
    const dial = upgrades[upgrades.length - 1]
    expect(dial.url).toBe('/api/ws')
    expect(dial.url).not.toContain('token=')
    expect(dial.protocols).toContain('hermes-gateway-v1')
    expect(dial.protocols).toContain('hermes-gateway-ticket.tk_single_use')
  })

  test('a refused mint falls back to the serve leg with the URL token', async () => {
    const gatewayUpstream = {
      apiOrigin: { host: '127.0.0.1', port: upstreamPort },
      mintInteractive: async () => {
        throw new Error('ticket mint refused: profile_not_served')
      },
    }
    await gatekeeper.close()
    gatekeeper = await createOneTimeClaimServer({
      activeToken: MASTER,
      targetPort: upstreamPort,
      listenPort: 0,
      statePath,
      gatewayUpstream,
      resolveUpstreamToken: async () => 'upstream-test-token',
    })
    gatekeeperPort = gatekeeper.claimPort

    await openSealedSocket(deviceToken(), { autoClose: true })

    const upgrades = upstreamUpgrades.filter(u => u.url.startsWith('/api/ws'))
    expect(upgrades.length).toBeGreaterThanOrEqual(1)
    const dial = upgrades[upgrades.length - 1]
    expect(dial.url).toContain('token=')
    expect(dial.protocols).not.toContain('hermes-gateway-ticket.tk_single_use')
  })
})

describe('IP lockout (5 strikes / 10 min)', () => {
  test('five unsealed /claim attempts from one client IP lock it out with 429 while sparing other IPs', async () => {
    const ip = { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.77' }
    for (let i = 0; i < 5; i++) {
      const res = await call('/claim', { method: 'POST', headers: ip, body: '{}' })
      expect(res.status).toBe(400)
    }
    const blocked = await call('/claim', { method: 'POST', headers: ip, body: '{}' })
    expect(blocked.status).toBe(429)
    await expect(blocked.json()).resolves.toEqual({ error: 'too_many_attempts' })

    const otherIp = await call('/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '198.51.100.5' },
      body: '{}',
    })
    expect(otherIp.status).toBe(400)
  })

  test('a protocol-less WS dial counts as a strike; after five, a valid dial from the same IP is dropped too', async () => {
    // Subprotocol-less upgrades accrue strikes and block subsequent dials and /claim from the same IP.
    for (let i = 0; i < 5; i++) {
      const ws = new WebSocket(`ws://127.0.0.1:${gatekeeperPort}/api/ws`)
      await new Promise(resolve => {
        ws.onclose = resolve
        ws.onerror = resolve
      })
    }
    const claimRes = await fetch(`http://127.0.0.1:${gatekeeperPort}/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ claim: 'otc_none' }),
    })
    expect(claimRes.status).toBe(429)
    await expect(openSealedSocket(deviceToken(), { autoClose: true })).rejects.toThrow()
  })

  test('six valid authenticated requests never trigger IP lockout (no 429)', async () => {
    const token = deviceToken()
    for (let i = 0; i < 6; i++) {
      await openSealedSocket(token, { autoClose: true })
    }
    const headers = {
      'cf-connecting-ip': '198.51.100.6',
      Authorization: 'Bearer ' + token,
    }
    for (let i = 0; i < 6; i++) {
      const res = await call('/preview/none.png', { headers })
      expect(res.status).not.toBe(429)
      expect([404, 200]).toContain(res.status)
    }
  })
})

describe('cross-profile isolation (live sealed attack)', () => {
  test('a work-pinned device can never name or reach the default profile', async () => {
    writeStateFile(statePath, {
      deviceId: 'hdev_host',
      pairToken: MASTER,
      trustedDevices: [
        { deviceId: 'dev_a', devicePublicKey: 'pk_a', profile: 'default', popKey: POP_KEY_B64 },
        { deviceId: 'dev_b', devicePublicKey: 'pk_b', profile: 'work', popKey: POP_KEY_B64 },
      ],
    })
    const forwarded = []
    const recorder = http.createServer((req, res) => {
      res.writeHead(404)
      res.end('{}')
    })
    recorder.on('upgrade', (req, socket) => {
      const accept = crypto
        .createHash('sha1')
        .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64')
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      )
      upstreamSockets.add(socket)
      socket.on('close', () => upstreamSockets.delete(socket))
      socket.on('data', chunk => {
        const { frames } = parseFrames(chunk)
        for (const f of frames) {
          try {
            forwarded.push(JSON.parse(f.payload.toString()))
          } catch {}
        }
      })
    })
    const recorderPort = await listen(recorder)
    await gatekeeper.close()
    gatekeeper = await createOneTimeClaimServer({
      activeToken: MASTER,
      targetPort: recorderPort,
      listenPort: 0,
      statePath,
      resolveUpstreamToken: async () => 'upstream-test-token',
    })
    gatekeeperPort = gatekeeper.claimPort

    const attackerToken = derivePinnedDeviceToken(MASTER, 'dev_b', 'pk_b', 'work')
    const { ws, e2e } = await openSealedSocket(attackerToken)

    // Profile-less RPCs receive the pinned work profile.
    ws.send(JSON.stringify(e2e.seal({ id: 1, method: 'session.list', params: {} })))
    ws.send(
      JSON.stringify(
        e2e.seal({ id: 2, method: 'slash.exec', params: { session_id: 'local-x', command: 'sample-cmd' } }),
      ),
    )
    ws.send(
      JSON.stringify(
        e2e.seal({ id: 3, method: 'session.resume', params: { session_id: 'local-stolen-from-default' } }),
      ),
    )
    ws.send(
      JSON.stringify(
        e2e.seal({ id: 4, method: 'session.history', params: { session_id: 'local-stolen-from-default' } }),
      ),
    )
    // Exempt method passes through without a profile field.
    ws.send(
      JSON.stringify(
        e2e.seal({ id: 5, method: 'clarify.lock', params: { request_id: 'r9', question_id: 'q9', answer: 'yes' } }),
      ),
    )

    await until(() => forwarded.length >= 5, 'did not receive all 5 forwarded RPCs')

    const byId = Object.fromEntries(forwarded.map(f => [f.id, f]))
    expect(byId[1]?.params?.profile).toBe('work')
    expect(byId[2]?.params?.profile).toBe('work')
    expect(byId[3]?.params?.profile).toBe('work')
    expect(byId[4]?.params?.profile).toBe('work')
    expect(byId[3]?.params?.session_id).toBe('local-stolen-from-default')
    expect(byId[5]?.params).toEqual({ request_id: 'r9', question_id: 'q9', answer: 'yes' })
    for (const f of forwarded) {
      expect(f.params?.profile).not.toBe('default')
    }

    // Naming the default profile explicitly cuts the socket.
    const closed = new Promise(resolve => {
      ws.onclose = resolve
    })
    ws.send(
      JSON.stringify(
        e2e.seal({ id: 6, method: 'session.resume', params: { session_id: 'x', profile: 'default' } }),
      ),
    )
    await closed
    expect(forwarded.some(f => f.params?.profile === 'default')).toBe(false)
    ws.onclose = null
    recorder.close()
  })
})

describe('upgrade hardening, status reporting, and security boundaries', () => {
  const rawUpgrade = extra =>
    new Promise((resolve, reject) => {
      const sock = net.connect(gatekeeperPort, '127.0.0.1', () => {
        const head =
          'GET /api/ws HTTP/1.1\r\n' +
          `Host: 127.0.0.1:${gatekeeperPort}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\n` +
          'Sec-WebSocket-Version: 13\r\n' +
          'Sec-WebSocket-Protocol: hermes-gateway-v1\r\n\r\n'
        // Send frame bytes in the same write as the upgrade request so they arrive as head.
        sock.write(Buffer.concat([Buffer.from(head), extra]))
      })
      let got = ''
      sock.on('data', c => {
        got += c.toString('latin1')
      })
      const done = () => resolve({ sock, got })
      sock.on('close', done)
      sock.on('error', done)
      setTimeout(done, 400)
      sock.on('timeout', reject)
    })

  test('a violating frame inside the upgrade packet cuts that socket and the daemon survives', async () => {
    const crashes = []
    const onCrash = err => crashes.push(err)
    process.on('uncaughtException', onCrash)
    try {
      const first = await rawUpgrade(Buffer.from([0x83, 0x00]))
      expect(first.got.startsWith('HTTP/1.1 101')).toBe(true)
      first.sock.destroy()
      const second = await rawUpgrade(Buffer.alloc(0))
      expect(second.got.startsWith('HTTP/1.1 101')).toBe(true)
      second.sock.destroy()
      expect(crashes).toHaveLength(0)
    } finally {
      process.off('uncaughtException', onCrash)
    }
  })

  test('gateway-status reports a hello-only client as authed:false', async () => {
    const { ws } = await openSealedSocket(null, { authenticate: false })
    try {
      const status = await (await call('/api/gateway-status')).json()
      expect(status.e2eClients).toHaveLength(1)
      expect(status.e2eClients[0].active).toBe(true)
      expect(status.e2eClients[0].authed).toBe(false)
      expect(status.connectedSockets).toBe(0)
    } finally {
      ws.close()
    }
  })

  test('an in-channel-authed client reports authed:true', async () => {
    const { ws } = await openSealedSocket(deviceToken())
    try {
      const status = await (await call('/api/gateway-status')).json()
      expect(status.e2eClients.some(c => c.authed === true)).toBe(true)
    } finally {
      ws.close()
    }
  })

  test('a foreign-Origin /claim counts against the client IP (5 strikes -> 429)', async () => {
    const post = () =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: gatekeeperPort,
            path: '/claim',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Origin: 'https://evil.example',
              'cf-connecting-ip': '203.0.113.99',
            },
          },
          res => {
            res.resume()
            res.on('end', () => resolve(res.statusCode))
          },
        )
        req.on('error', reject)
        req.end('{}')
      })
    for (let i = 0; i < 5; i++) expect(await post()).toBe(403)
    expect(await post()).toBe(429)
    const other = await call('/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '198.51.100.44' },
      body: '{}',
    })
    expect(other.status).toBe(400)
  })

  test('/claim rejects Origin: null and non-JSON Content-Type (sandboxed iframe CSRF)', async () => {
    const nullOrigin = await call('/claim', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'null',
        'cf-connecting-ip': '203.0.113.101',
      },
      body: '{}',
    })
    expect(nullOrigin.status).toBe(403)

    const textPlain = await call('/claim', {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain',
        'cf-connecting-ip': '203.0.113.102',
      },
      body: '{}',
    })
    expect(textPlain.status).toBe(403)
  })

  test('24 unauthenticated upgrades cannot starve a valid phone connection (oldest pre-auth evicted)', async () => {
    const idleSockets = []
    let closedCount = 0
    try {
      // Spread across distinct source IPs so the global 24-slot cap is actually filled
      // rather than tripping the per-IP cap (4) on a single address.
      for (let i = 0; i < 24; i++) {
        const ws = new WebSocket(`ws://127.0.0.1:${gatekeeperPort}/api/ws`, {
          protocols: ['hermes-gateway-v1'],
          headers: { 'cf-connecting-ip': `198.51.100.${i + 1}` },
        })
        ws.onclose = () => {
          closedCount += 1
        }
        await new Promise((resolve, reject) => {
          ws.onopen = resolve
          ws.onerror = () => reject(new Error('idle ws open failed'))
        })
        idleSockets.push(ws)
      }
      // An invalid Sec-WebSocket-Key (400) must reject before evicting any live pre-auth socket.
      const beforeStatus = await (await call('/api/gateway-status')).json()
      expect(beforeStatus.e2eClients).toHaveLength(24)
      const badUpgrade = await new Promise((resolve, reject) => {
        const sock = net.connect(gatekeeperPort, '127.0.0.1', () => {
          sock.write(
            'GET /api/ws HTTP/1.1\r\n' +
              `Host: 127.0.0.1:${gatekeeperPort}\r\n` +
              'Upgrade: websocket\r\n' +
              'Connection: Upgrade\r\n' +
              'Sec-WebSocket-Key: short\r\n' +
              'Sec-WebSocket-Version: 13\r\n' +
              'Sec-WebSocket-Protocol: hermes-gateway-v1\r\n' +
              'cf-connecting-ip: 198.51.100.200\r\n\r\n',
          )
        })
        let got = ''
        sock.on('data', chunk => {
          got += chunk.toString('utf8')
        })
        sock.on('end', () => resolve(got))
        sock.on('close', () => resolve(got))
        sock.on('error', reject)
      })
      expect(badUpgrade.startsWith('HTTP/1.1 400')).toBe(true)
      const afterStatus = await (await call('/api/gateway-status')).json()
      expect(afterStatus.e2eClients).toHaveLength(24)
      expect(closedCount).toBe(0)

      await openSealedSocket(deviceToken(), { autoClose: true })
    } finally {
      for (const ws of idleSockets) {
        try {
          ws.close()
        } catch {}
      }
    }
  })

  test('preview.fetch over the E2E sealed channel returns base64url bytes and rejects non-allowlisted names', async () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    )
    const filePath = path.join(
      dir,
      'cache',
      'mobile-previews',
      `${path.basename(dir)}-sealed.png`,
    )
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, png)
    const { ws, e2e } = await openSealedSocket(deviceToken())
    try {
      const replies = new Promise((resolve, reject) => {
        const collected = []
        const timer = setTimeout(() => reject(new Error('timeout')), 3000)
        ws.onmessage = event => {
          const plain = e2e.open(JSON.parse(String(event.data)))
          if (plain.id === 701 || plain.id === 702) {
            collected.push(plain)
            if (collected.length === 2) {
              clearTimeout(timer)
              resolve(collected)
            }
          }
        }
      })
      ws.send(
        JSON.stringify(
          e2e.seal({
            jsonrpc: '2.0',
            id: 701,
            method: 'preview.fetch',
            params: { fileName: path.basename(filePath) },
          }),
        ),
      )
      ws.send(
        JSON.stringify(
          e2e.seal({
            jsonrpc: '2.0',
            id: 702,
            method: 'preview.fetch',
            params: { fileName: '../secret.txt' },
          }),
        ),
      )
      const received = await replies
      const okReply = received.find(r => r.id === 701)
      const badReply = received.find(r => r.id === 702)
      expect(okReply.result.ok).toBe(true)
      expect(okReply.result.mime).toBe('image/png')
      expect(Buffer.from(okReply.result.dataB64, 'base64url').equals(png)).toBe(true)
      expect(badReply.result.ok).toBe(false)
    } finally {
      ws.close()
      fs.rmSync(filePath, { force: true })
    }
  })

  test('resolvePreviewFile accepts video previews (mp4/mov/webm) from scratch dir', () => {
    const scratchDir = path.join(dir, 'cache', 'scratch')
    fs.mkdirSync(scratchDir, { recursive: true })
    const cases = [
      ['clip.mp4', 'video/mp4'],
      ['clip.mov', 'video/quicktime'],
      ['clip.webm', 'video/webm'],
    ]
    const created = []
    try {
      for (const [name, expectedMime] of cases) {
        const full = path.join(scratchDir, name)
        fs.writeFileSync(full, Buffer.from([0x00, 0x00, 0x00, 0x18]))
        created.push(full)
        const resolved = resolvePreviewFile(name, { hermesHome: dir })
        expect(resolved?.mime).toBe(expectedMime)
        expect(resolved?.path).toBe(fs.realpathSync(full))
      }
    } finally {
      for (const full of created) fs.rmSync(full, { force: true })
    }
  })

  test('resolvePreviewFile refuses symlinks pointing outside preview roots', () => {
    const scratchDir = path.join(dir, 'cache', 'scratch')
    fs.mkdirSync(scratchDir, { recursive: true })
    const secretFile = path.join(dir, 'outside-secret.txt')
    fs.writeFileSync(secretFile, 'TOP_SECRET')
    const symlinkName = 'escape.png'
    const symlinkPath = path.join(scratchDir, symlinkName)
    fs.symlinkSync(secretFile, symlinkPath)
    try {
      const resolved = resolvePreviewFile(symlinkName, { hermesHome: dir })
      expect(resolved.path).toBeNull()
    } finally {
      fs.rmSync(symlinkPath, { force: true })
    }
  })

  test('fail-closed PoP rejects a trustedDevices entry missing popKey or an unsigned auth.token', async () => {
    writeStateFile(statePath, {
      deviceId: 'hdev_host',
      pairToken: MASTER,
      trustedDevices: [{ deviceId: 'dev_nopop', devicePublicKey: 'pk_nopop', profile: 'default' }],
    })
    const tok = derivePinnedDeviceToken(MASTER, 'dev_nopop', 'pk_nopop', 'default')
    await expect(openSealedSocket(tok, { sign: null })).rejects.toThrow(
      'socket closed during handshake',
    )
  })

  test('IPv6 /64 prefix normalization and anti-eviction keep blocked subnets banned under dummy-IP floods', () => {
    expect(normalizeRateLimitKey('2001:db8:abcd:12::1')).toBe('2001:0db8:abcd:0012::/64')
    expect(normalizeRateLimitKey('2001:db8:abcd:12:ffff:9999:8888:7777')).toBe(
      '2001:0db8:abcd:0012::/64',
    )

    const rl = createIpRateLimiter({ maxFailures: 5, maxTracked: 8 })
    for (let i = 1; i <= 5; i++) {
      rl.recordFailure(`2001:db8:cafe:42::${i}`)
    }
    expect(rl.isBlocked('2001:db8:cafe:42::9999')).toBe(true)

    for (let i = 1; i <= 20; i++) {
      rl.recordFailure(`198.51.100.${i}`)
    }
    expect(rl.isBlocked('2001:db8:cafe:42::abcd')).toBe(true)
  })
})

describe('diagnostics log privacy', () => {
  test('a forwarded prompt.submit leaves no conversation text in gatekeeper-e2e.log', async () => {
    const f = await relay()
    try {
      const p = await f.phone()
      await p.authed()
      const prompt = {
        jsonrpc: '2.0',
        id: 42,
        method: 'prompt.submit',
        params: { session_id: 's', profile: 'work', text: 'SENSITIVE-PROMPT-SENTINEL' },
      }
      p.send(prompt)
      let forwarded
      await until(() => {
        forwarded = f.upstream.upgrades[0]?.frames
          .filter(frame => frame.opcode === FRAME_OP.TEXT)
          .map(frame => JSON.parse(frame.payload.toString('utf8')))
          .find(message => message.id === prompt.id)
        return forwarded
      }, 'upstream did not receive prompt.submit')
      expect(forwarded).toEqual(prompt)
      const logPath = path.join(path.dirname(f.statePath), 'gatekeeper-e2e.log')
      const content = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : ''
      expect(content).not.toContain(prompt.params.text)
      expect(content).not.toContain(prompt.method)
    } finally {
      await f.close()
    }
  })

  test('non-JSON upstream TEXT frame payload never leaks into gatekeeper-e2e.log (logs bytes only)', async () => {
    const f = await relay()
    try {
      const p = await f.phone()
      await p.authed()
      const rawText = 'not-json SENSITIVE-UPSTREAM-PLAINTEXT-BODY {{{'
      const payload = Buffer.from(rawText, 'utf8')
      f.upstream.upgrades[0].socket.write(buildFrame(FRAME_OP.TEXT, payload, { mask: false }))

      const logPath = path.join(path.dirname(f.statePath), 'gatekeeper-e2e.log')
      const expectedLine = `dropped non-JSON upstream TEXT frame (bytes=${payload.length})`
      await until(
        () => fs.existsSync(logPath) && fs.readFileSync(logPath, 'utf8').includes(expectedLine),
        'gatekeeper-e2e.log did not record dropped non-JSON upstream frame',
      )
      const content = fs.readFileSync(logPath, 'utf8')
      expect(content).toContain(expectedLine)
      expect(content).not.toContain('SENSITIVE-UPSTREAM-PLAINTEXT-BODY')
      expect(content).not.toContain('head=')
    } finally {
      await f.close()
    }
  })
})

describe('loopback fail-closed and profile isolation regressions', () => {
  test('never falls back to master pairToken when loopback host lock is missing', async () => {
    const emptyLockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-nolock-'))
    const prevLockDir = process.env.HERMES_GATEWAY_LOCK_DIR
    const rogueUrls = []
    const rogue = http.createServer((_req, res) => res.end('not hermes'))
    rogue.on('upgrade', (req, socket) => {
      rogueUrls.push(req.url)
      socket.destroy()
    })
    const roguePort = await listen(rogue)
    let strictGate = null
    try {
      process.env.HERMES_GATEWAY_LOCK_DIR = emptyLockDir
      strictGate = await createOneTimeClaimServer({
        activeToken: MASTER,
        targetPort: roguePort,
        listenPort: 0,
        listenHost: '127.0.0.1',
        statePath,
      })
      gatekeeperPort = strictGate.claimPort
      await expect(openSealedSocket(deviceToken())).rejects.toThrow()
      expect(rogueUrls).toEqual([])
    } finally {
      if (prevLockDir === undefined) delete process.env.HERMES_GATEWAY_LOCK_DIR
      else process.env.HERMES_GATEWAY_LOCK_DIR = prevLockDir
      await strictGate?.close()
      await new Promise(r => rogue.close(r))
      fs.rmSync(emptyLockDir, { recursive: true, force: true })
    }
  })

  test('filters duplicate-id profiles.list responses to the pinned profile only', async () => {
    const f = await relay()
    try {
      const p = await f.phone()
      await p.authed()
      // p.authed() already opened the auth.ok frame without shifting p.frames.
      p.frames.length = 0
      const upLeg = f.upstream.upgrades[0]
      p.send({ jsonrpc: '2.0', id: 42, method: 'profiles.list', params: { include_sessions: false } })
      p.send({ jsonrpc: '2.0', id: 42, method: 'profiles.list', params: { include_sessions: true } })
      await until(
        () => upLeg.frames.filter(fr => fr.opcode === FRAME_OP.TEXT).length >= 2,
        'upstream did not receive both profiles.list frames',
      )
      const fullProfiles = [
        { name: 'default', is_default: true },
        { name: 'work', is_default: false },
      ]
      upLeg.socket.write(
        buildFrame(
          FRAME_OP.TEXT,
          Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 42, result: { profiles: fullProfiles } })),
          { mask: false },
        ),
      )
      upLeg.socket.write(
        buildFrame(
          FRAME_OP.TEXT,
          Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 42, result: { profiles: fullProfiles } })),
          { mask: false },
        ),
      )
      await until(() => p.frames.length >= 2, 'client did not receive both profiles.list responses')
      const r1 = p.client.open(JSON.parse(p.frames.shift().payload.toString('utf8')))
      const r2 = p.client.open(JSON.parse(p.frames.shift().payload.toString('utf8')))
      expect(r1.result.profiles.map(x => x.name)).toEqual(['work'])
      expect(r2.result.profiles.map(x => x.name)).toEqual(['work'])
    } finally {
      await f.close()
    }
  })
})
