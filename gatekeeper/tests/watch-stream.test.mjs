import { describe, expect, it } from 'bun:test'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { loadOrCreateE2EKeys, publicKeyRawFromPrivate } from '../lib/e2e-primitives.mjs'
import { createOneTimeClaimServer } from '../lib/server.mjs'
import { writeStateFile } from '../lib/state.mjs'
import { openWatchSseClient, seedPairState, startMockWsUpstream } from './mock-gateway.mjs'

const IS_DARWIN = process.platform === 'darwin'
const WATCH_CORE_DIR = path.resolve(import.meta.dir, '../../mobile/watch/HermesWatchCore')
const SWIFT_CHECK_BIN = path.resolve(WATCH_CORE_DIR, '.build/debug/HermesWatchCoreCheck')

function startWatchUpstream() {
  return startMockWsUpstream((msg, send) => {
    if (msg.method === 'session.list') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessions: [{ id: 's-watch-1', title: 'Watch Chat', last_active_at: 1700000000 }],
        },
      })
      // Also emit a live streaming event over the same open SSE channel.
      send({
        jsonrpc: '2.0',
        method: 'event',
        params: {
          type: 'message.delta',
          session_id: 's-watch-1',
          seq: 1,
          payload: { text: 'hello-watch-sse' },
        },
      })
    }
  })
}

describe('Watch E2E HTTPS stream transport (/api/watch/stream + /api/watch/send)', () => {
  it('completes E2E handshake, Ed25519 PoP auth, RPC call, and streaming SSE events', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-watch-sse-'))
    const statePath = path.join(dir, 'mobile-pair.json')
    const upstream = await startWatchUpstream()
    let gatekeeper = null
    let watch = null
    try {
      const pairToken = 'master-watch-token'
      const creds = seedPairState(statePath, {
        activeToken: pairToken,
        profile: 'default',
        deviceId: 'watch-dev-1',
      })

      gatekeeper = await createOneTimeClaimServer({
        activeToken: pairToken,
        targetPort: upstream.port,
        listenPort: 0,
        listenHost: '127.0.0.1',
        statePath,
        resolveUpstreamToken: async () => 'upstream-watch-token',
      })
      const base = `http://127.0.0.1:${gatekeeper.claimPort}`

      watch = await openWatchSseClient({
        baseUrl: base,
        serverPubKeyRaw: creds.serverPubKeyRaw,
      })
      expect(watch.streamRes.status).toBe(200)
      expect(watch.streamRes.headers.get('content-type')).toContain('text/event-stream')

      const ready = await watch.readEvent()
      expect(ready.type).toBe('e2e.ready')
      const { sid } = watch.e2e.complete(ready)

      const sealedAuth = watch.e2e.seal({
        type: 'auth.token',
        token: creds.deviceToken,
        sig: creds.signPop(sid, creds.deviceToken),
      })
      const authSend = await watch.sendFrames(sid, [sealedAuth])
      expect(authSend.status).toBe(200)

      const authOkFrame = watch.e2e.open(await watch.readEvent())
      expect(authOkFrame.type).toBe('auth.ok')

      const sealedRpc = watch.e2e.seal({
        jsonrpc: '2.0',
        id: 'w1',
        method: 'session.list',
        params: { profile: 'default' },
      })
      const rpcSend = await watch.sendFrames(sid, [sealedRpc])
      expect(rpcSend.status).toBe(200)

      const rpcReply = watch.e2e.open(await watch.readEvent())
      expect(rpcReply.id).toBe('w1')
      expect(rpcReply.result.sessions[0].id).toBe('s-watch-1')

      const deltaEv = watch.e2e.open(await watch.readEvent())
      expect(deltaEv.method).toBe('event')
      expect(deltaEv.params.payload.text).toBe('hello-watch-sse')
    } finally {
      await watch?.close()
      await gatekeeper?.close?.()
      await upstream.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects unknown sid with 410 and bad token with 401', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-watch-rej-'))
    const statePath = path.join(dir, 'mobile-pair.json')
    const upstream = await startWatchUpstream()
    let gatekeeper = null
    let watch = null
    try {
      const pairToken = 'master-watch-token-2'
      writeStateFile(statePath, { pairToken, trustedDevices: [] })
      const e2eKeys = loadOrCreateE2EKeys(statePath)
      const serverPubRaw = publicKeyRawFromPrivate(e2eKeys.privateKey)
      gatekeeper = await createOneTimeClaimServer({
        activeToken: pairToken,
        targetPort: upstream.port,
        listenPort: 0,
        listenHost: '127.0.0.1',
        statePath,
        resolveUpstreamToken: async () => 'upstream-watch-token',
      })
      const base = `http://127.0.0.1:${gatekeeper.claimPort}`

      const gone = await fetch(`${base}/api/watch/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sid: 'nonexistent-sid',
          frames: [{ type: 'e2e.data', sid: 'nonexistent-sid', ct: 'AAAA' }],
        }),
      })
      expect(gone.status).toBe(410)

      watch = await openWatchSseClient({
        baseUrl: base,
        serverPubKeyRaw: serverPubRaw,
      })
      const ready = await watch.readEvent()
      const { sid } = watch.e2e.complete(ready)

      const badAuth = await watch.sendFrames(sid, [
        watch.e2e.seal({ type: 'auth.token', token: 'wrong', sig: 'AAAA' }),
      ])
      expect(badAuth.status).toBe(401)
    } finally {
      await watch?.close()
      await gatekeeper?.close?.()
      await upstream.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(!IS_DARWIN)(
    'real Swift HermesGatewayClient connects over HTTPS SSE stream to gatekeeper',
    async () => {
      const buildRes = spawnSync('swift', ['build', '--product', 'HermesWatchCoreCheck'], {
        cwd: WATCH_CORE_DIR,
        encoding: 'utf8',
      })
      expect(buildRes.status).toBe(0)

      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-watch-swift-'))
      const statePath = path.join(dir, 'mobile-pair.json')
      const upstream = await startWatchUpstream()
      let gatekeeper = null
      try {
        const pairToken = 'master-swift-watch'
        const creds = seedPairState(statePath, {
          activeToken: pairToken,
          profile: 'default',
          deviceId: 'swift-watch-1',
        })
        gatekeeper = await createOneTimeClaimServer({
          activeToken: pairToken,
          targetPort: upstream.port,
          listenPort: 0,
          listenHost: '127.0.0.1',
          statePath,
          resolveUpstreamToken: async () => 'upstream-watch-token',
        })
        const base = `http://127.0.0.1:${gatekeeper.claimPort}`

        const runRes = await new Promise((resolve, reject) => {
          const child = spawn(
            SWIFT_CHECK_BIN,
            ['--interop-stream', base, creds.serverPubB64, creds.pop.privB64, creds.deviceToken, 'default'],
            { stdio: ['ignore', 'pipe', 'pipe'] },
          )
          let stdout = ''
          let stderr = ''
          child.stdout.on('data', c => { stdout += String(c) })
          child.stderr.on('data', c => { stderr += String(c) })
          const timer = setTimeout(() => {
            child.kill('SIGKILL')
            reject(new Error('Swift HermesGatewayClient timed out'))
          }, 20_000)
          child.on('close', code => {
            clearTimeout(timer)
            resolve({ status: code, stdout, stderr })
          })
          child.on('error', err => {
            clearTimeout(timer)
            reject(err)
          })
        })
        if (runRes.status !== 0) {
          throw new Error(`Swift HermesGatewayClient failed: ${runRes.stderr || runRes.stdout}`)
        }
        const summary = JSON.parse(runRes.stdout.trim())
        expect(summary).toEqual({
          ok: true,
          sessionCount: 1,
          delta: 'hello-watch-sse',
        })
      } finally {
        await gatekeeper?.close?.()
        await upstream.close()
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
    120_000,
  )

  it('rejects malformed or low-order e2e.hello without evicting live pre-auth streams and returns 503 when all 8 slots are authed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-watch-cap-'))
    const statePath = path.join(dir, 'mobile-pair.json')
    const upstream = await startWatchUpstream()
    let gatekeeper = null
    const authedClients = []
    try {
      const pairToken = 'master-watch-token'
      const creds = seedPairState(statePath, {
        activeToken: pairToken,
        profile: 'default',
        deviceId: 'watch-cap-dev',
      })
      const e2eKeys = loadOrCreateE2EKeys(statePath)
      const serverPubKeyRaw = publicKeyRawFromPrivate(e2eKeys.privateKey)
      gatekeeper = await createOneTimeClaimServer({
        activeToken: pairToken,
        targetPort: upstream.port,
        listenPort: 0,
        listenHost: '127.0.0.1',
        statePath,
        resolveUpstreamToken: async () => 'upstream-watch-token',
      })
      const baseUrl = `http://127.0.0.1:${gatekeeper.claimPort}`

      const openAuthed = async () => {
        const client = await openWatchSseClient({ baseUrl, serverPubKeyRaw })
        expect(client.streamRes.status).toBe(200)
        const ready = await client.readEvent()
        const { sid } = client.e2e.complete(ready)
        const sealedAuth = client.e2e.seal({
          type: 'auth.token',
          token: creds.deviceToken,
          sig: creds.signPop(sid, creds.deviceToken),
        })
        const authSend = await client.sendFrames(sid, [sealedAuth])
        expect(authSend.status).toBe(200)
        const authOk = client.e2e.open(await client.readEvent())
        expect(authOk.type).toBe('auth.ok')
        return client
      }

      // Open 4 live pre-auth streams from loopback (hits MAX_PREAUTH_PER_IP = 4).
      const preAuth = []
      for (let i = 0; i < 4; i += 1) {
        const client = await openWatchSseClient({ baseUrl, serverPubKeyRaw })
        expect(client.streamRes.status).toBe(200)
        const ready = await client.readEvent()
        const { sid } = client.e2e.complete(ready)
        preAuth.push({ client, sid })
      }

      // Malformed and low-order e2e.hello from the same IP must return 400 without evicting preAuth[0].
      const badShape = await fetch(`${baseUrl}/api/watch/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'e2e.hello', v: 2, eph: 'short' }),
      })
      expect(badShape.status).toBe(400)

      const lowOrder = Buffer.alloc(32, 0).toString('base64url')
      const badKey = await fetch(`${baseUrl}/api/watch/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'e2e.hello', v: 2, eph: lowOrder }),
      })
      expect(badKey.status).toBe(400)

      // Authenticate the oldest pre-auth stream to prove it survived both bad hellos.
      const oldest = preAuth[0]
      const oldestAuth = oldest.client.e2e.seal({
        type: 'auth.token',
        token: creds.deviceToken,
        sig: creds.signPop(oldest.sid, creds.deviceToken),
      })
      expect((await oldest.client.sendFrames(oldest.sid, [oldestAuth])).status).toBe(200)
      expect(oldest.client.e2e.open(await oldest.client.readEvent()).type).toBe('auth.ok')
      authedClients.push(oldest.client)
      for (let i = 1; i < preAuth.length; i += 1) {
        await preAuth[i].client.close()
      }

      // Fill the remaining 7 slots so all 8 Watch stream slots are authenticated.
      for (let i = 1; i < 8; i += 1) {
        authedClients.push(await openAuthed())
      }

      const validEph = Buffer.alloc(32, 9).toString('base64url')
      const fullRes = await fetch(`${baseUrl}/api/watch/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '198.51.100.99' },
        body: JSON.stringify({ type: 'e2e.hello', v: 2, eph: validEph }),
      })
      expect(fullRes.status).toBe(503)
    } finally {
      for (const c of authedClients) await c.close()
      await gatekeeper?.close?.()
      await upstream.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
