import { describe, expect, it } from 'bun:test'
import { createE2EServer } from '../lib/e2e-channel.mjs'
import {
  exportPublicKeyRaw,
  generateDeviceKeyPair,
} from '../lib/e2e-primitives.mjs'
import { createE2EClient } from './e2e-test-client.mjs'

const frameBytes = sealed => Buffer.from(sealed.ct, 'base64url')
const nonceOf = sealed => frameBytes(sealed).subarray(1, 13)

function pair() {
  const server = generateDeviceKeyPair()
  const serverPub = exportPublicKeyRaw(server.publicKey)
  const e2eServer = createE2EServer(server.privateKey)
  const client = createE2EClient(serverPub)
  const hello = client.hello()
  const handled = e2eServer.handleHello(hello)
  expect(handled).not.toBeNull()
  const info = client.complete(handled.reply)
  return { e2eServer, client, serverPub, sid: handled.sessionId, info }
}

describe('e2e channel', () => {
  it('negotiates and round-trips JSON-RPC in both directions', () => {
    const { e2eServer, client, sid } = pair()

    const request = { jsonrpc: '2.0', id: 7, method: 'session.list', params: {} }
    const sealed = client.seal(request)
    expect(sealed.type).toBe('e2e.data')
    expect(typeof sealed.ct).toBe('string')
    expect(JSON.stringify(sealed)).not.toContain('session.list')
    expect(e2eServer.open(sid, sealed)).toEqual(request)

    const response = { jsonrpc: '2.0', id: 7, result: { sessions: [] } }
    const sealedBack = e2eServer.seal(sid, response)
    expect(client.open(sealedBack)).toEqual(response)
  })

  it('keeps counters in sync across many frames', () => {
    const { e2eServer, client, sid } = pair()
    for (let i = 0; i < 50; i++) {
      const msg = { i, text: 'x'.repeat(200) }
      expect(e2eServer.open(sid, client.seal(msg))).toEqual(msg)
      expect(client.open(e2eServer.seal(sid, { ack: i }))).toEqual({ ack: i })
    }
  })

  it('rejects replayed frames', () => {
    const { e2eServer, client, sid } = pair()
    const sealed = client.seal({ n: 1 })
    expect(e2eServer.open(sid, sealed)).toEqual({ n: 1 })
    expect(() => e2eServer.open(sid, sealed)).toThrow()
  })

  it('rejects tampered ciphertext', () => {
    const { e2eServer, client, sid } = pair()
    const sealed = client.seal({ n: 1 })
    const raw = Buffer.from(sealed.ct, 'base64url')
    raw[raw.length - 1] ^= 0xff
    expect(() =>
      e2eServer.open(sid, { ...sealed, ct: raw.toString('base64url') }),
    ).toThrow()
  })

  it('fails when the client pins the wrong server key', () => {
    const server = generateDeviceKeyPair()
    const impostor = generateDeviceKeyPair()
    const e2eServer = createE2EServer(server.privateKey)
    const client = createE2EClient(exportPublicKeyRaw(impostor.publicKey))
    const handled = e2eServer.handleHello(client.hello())
    client.complete(handled.reply)
    const sealed = client.seal({ n: 1 })
    expect(() => e2eServer.open(handled.sessionId, sealed)).toThrow()
  })

  it('shows a stable server fingerprint to the client', () => {
    const a = pair()
    const b = pair()
    expect(a.info.fingerprint).toHaveLength(16)
    expect(b.info.fingerprint).toHaveLength(16)
    expect(a.info.fingerprint).not.toBe(b.info.fingerprint)
  })

  it('never reuses a nonce across directions', () => {
    const { e2eServer, client, sid } = pair()

    const fromClient = client.seal({ n: 1 })
    const fromServer = e2eServer.seal(sid, { n: 1 })

    // Same plaintext, same counter, opposite directions: identical nonces
    // under one shared key would break AES-GCM catastrophically.
    expect(nonceOf(fromClient).equals(nonceOf(fromServer))).toBe(false)
    expect(fromClient.ct).not.toBe(fromServer.ct)
  })

  it('rejects a frame reflected back to its sender', () => {
    const { e2eServer, client, sid } = pair()

    const fromClient = client.seal({ n: 1 })
    expect(() => client.open(fromClient)).toThrow()

    const fromServer = e2eServer.seal(sid, { n: 2 })
    expect(() => e2eServer.open(sid, fromServer)).toThrow()
  })

  it('refuses a handshake from an older protocol version', () => {
    const server = generateDeviceKeyPair()
    const e2eServer = createE2EServer(server.privateKey)
    const client = createE2EClient(exportPublicKeyRaw(server.publicKey))
    const hello = { ...client.hello(), v: 1 }

    expect(e2eServer.handleHello(hello)).toBeNull()
  })

  it('rejects tampered ready.sid or ready.npx via transcript hash verification', () => {
    const server = generateDeviceKeyPair()
    const serverPub = exportPublicKeyRaw(server.publicKey)
    const e2eServer = createE2EServer(server.privateKey)
    const client = createE2EClient(serverPub)
    const handled = e2eServer.handleHello(client.hello())

    expect(() =>
      client.complete({ ...handled.reply, sid: 'f'.repeat(32) }),
    ).toThrow('handshake transcript mismatch')

    const client2 = createE2EClient(serverPub)
    const handled2 = e2eServer.handleHello(client2.hello())
    expect(() =>
      client2.complete({ ...handled2.reply, npx: 'AAAAAA' }),
    ).toThrow()
  })

  it('evicts the oldest session when cap is exceeded and supports close()', () => {
    const server = generateDeviceKeyPair()
    const serverPub = exportPublicKeyRaw(server.publicKey)
    const e2eServer = createE2EServer(server.privateKey)

    const first = e2eServer.handleHello(createE2EClient(serverPub).hello())
    expect(first).not.toBeNull()
    e2eServer.close(first.sessionId)
    expect(() => e2eServer.seal(first.sessionId, { ok: true })).toThrow('no session')

    const oldest = e2eServer.handleHello(createE2EClient(serverPub).hello())
    for (let i = 0; i < 128; i += 1) {
      e2eServer.handleHello(createE2EClient(serverPub).hello())
    }
    expect(() => e2eServer.seal(oldest.sessionId, { ok: true })).toThrow('no session')
  })
})
