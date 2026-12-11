// Cross-implementation parity: the phone client (noble) must interoperate
// with the gatekeeper channel (node:crypto).

import { describe, expect, it } from 'vitest'
import { createE2EClient } from '../src/core/gateway/e2e'
import {
  createE2EServer,
} from '../../gatekeeper/lib/e2e-channel.mjs'
import {
  exportPublicKeyRaw,
  generateDeviceKeyPair,
} from '../../gatekeeper/lib/e2e-primitives.mjs'

function setup() {
  const server = generateDeviceKeyPair()
  const serverPub = exportPublicKeyRaw(server.publicKey) as Uint8Array
  const channel = createE2EServer(server.privateKey) as {
    handleHello: (frame: unknown) => { sessionId: string; reply: unknown } | null
    open: (sid: string, frame: unknown) => unknown
    seal: (sid: string, payload: unknown) => unknown
  }
  const client = createE2EClient(serverPub)
  const handled = channel.handleHello(client.hello())
  expect(handled).not.toBeNull()
  const info = client.complete(handled!.reply as never)
  return { channel, client, sid: handled!.sessionId, info }
}

describe('e2e client (noble) ↔ gatekeeper (node:crypto)', () => {
  it('negotiates and round-trips JSON-RPC both ways', () => {
    const { channel, client, sid } = setup()

    const request = { jsonrpc: '2.0', id: 1, method: 'session.list' }
    const sealed = client.seal(request)
    expect(JSON.stringify(sealed)).not.toContain('session.list')
    expect(channel.open(sid, sealed)).toEqual(request)

    const response = { jsonrpc: '2.0', id: 1, result: { ok: true } }
    expect(client.open(channel.seal(sid, response) as never)).toEqual(response)
  })

  it('keeps counters aligned across many frames', () => {
    const { channel, client, sid } = setup()
    for (let i = 0; i < 25; i++) {
      const msg = { i, text: 'y'.repeat(300) }
      expect(channel.open(sid, client.seal(msg))).toEqual(msg)
      expect(client.open(channel.seal(sid, { ack: i }) as never)).toEqual({
        ack: i,
      })
    }
  })

  it('rejects replays', () => {
    const { channel, client, sid } = setup()
    const sealed = client.seal({ n: 1 })
    expect(channel.open(sid, sealed)).toEqual({ n: 1 })
    expect(() => channel.open(sid, sealed)).toThrow()
  })

  it('rejects a client that pins the wrong server key', () => {
    const server = generateDeviceKeyPair()
    const impostor = generateDeviceKeyPair()
    const channel = createE2EServer(server.privateKey) as {
      handleHello: (frame: unknown) => { sessionId: string; reply: unknown }
      open: (sid: string, frame: unknown) => unknown
    }
    const client = createE2EClient(
      exportPublicKeyRaw(impostor.publicKey) as Uint8Array,
    )
    const handled = channel.handleHello(client.hello())
    client.complete(handled.reply as never)
    expect(() => channel.open(handled.sessionId, client.seal({ n: 1 }))).toThrow()
  })

  it('cannot open a frame it sealed itself', () => {
    const { client } = setup()
    const sealed = client.seal({ n: 1 })
    expect(() => client.open(sealed)).toThrow()
  })

  it('uses a different nonce per direction', () => {
    const { channel, client, sid } = setup()
    const nonceOf = (frame: { ct: string }) => {
      const norm = frame.ct.replace(/-/g, '+').replace(/_/g, '/')
      const pad = norm.length % 4 === 0 ? '' : '='.repeat(4 - (norm.length % 4))
      const bin = atob(norm + pad)
      let hex = ''
      for (let i = 1; i < 13; i++) {
        hex += bin.charCodeAt(i).toString(16).padStart(2, '0')
      }
      return hex
    }
    const fromClient = client.seal({ n: 1 })
    const fromServer = channel.seal(sid, { n: 1 }) as { ct: string }
    expect(nonceOf(fromClient)).not.toBe(nonceOf(fromServer))
  })

  it('rejects tampered ready.sid or ready.npx before signing or sealing (transcript binding)', () => {
    const server = generateDeviceKeyPair()
    const serverPub = exportPublicKeyRaw(server.publicKey) as Uint8Array
    const channel = createE2EServer(server.privateKey) as {
      handleHello: (frame: unknown) => {
        sessionId: string
        reply: { type: 'e2e.ready'; v: number; sid: string; eph: string; npx: string; npx2: string }
      }
    }

    const clientA = createE2EClient(serverPub)
    const handledA = channel.handleHello(clientA.hello())
    expect(() =>
      clientA.complete({ ...handledA.reply, sid: '0'.repeat(32) }),
    ).toThrow('handshake transcript mismatch')

    const clientB = createE2EClient(serverPub)
    const handledB = channel.handleHello(clientB.hello())
    expect(() =>
      clientB.complete({ ...handledB.reply, npx: 'AAAAAQ' }),
    ).toThrow()
  })
})

describe('fail-closed pinned-key dialing', () => {
  it('rejects with a re-pair message and dials nothing when the token is empty', async () => {
    const { HermesGatewayClient } = await import('@/core/gateway/client')
    const { FakeWebSocket } = await import('./helpers/fakeWebSocket')
    const { vi } = await import('vitest')
    const dials: Array<{ url: string; protocols?: string[] }> = []
    class RecordingWebSocket extends FakeWebSocket {
      constructor(url: string, protocols?: string[]) {
        super(url)
        dials.push({ url, protocols })
      }
    }
    vi.stubGlobal('WebSocket', RecordingWebSocket)
    try {
      const client = new HermesGatewayClient({ autoReconnect: false })
      await expect(
        client.connect('http://100.64.0.1:9119', '', 'server-pinned-key'),
      ).rejects.toThrow(/re-pair/i)
      expect(dials).toEqual([])
      expect(client.connectionState).toBe('error')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('announces the hermes-gateway-v1 subprotocol when a credential is present', async () => {
    const { HermesGatewayClient } = await import('@/core/gateway/client')
    const { FakeWebSocket } = await import('./helpers/fakeWebSocket')
    const { vi } = await import('vitest')
    const dials: Array<{ url: string; protocols?: string[] }> = []
    class RecordingWebSocket extends FakeWebSocket {
      constructor(url: string, protocols?: string[]) {
        super(url)
        dials.push({ url, protocols })
      }
    }
    vi.stubGlobal('WebSocket', RecordingWebSocket)
    try {
      const client = new HermesGatewayClient({ autoReconnect: false })
      const connecting = client.connect('http://100.64.0.1:9119', 'tok', 'server-pinned-key')
      await vi.waitFor(() => expect(dials).toHaveLength(1))
      expect(dials[0]!.protocols).toEqual(['hermes-gateway-v1'])
      client.disconnect()
      await connecting.catch(() => {})
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
