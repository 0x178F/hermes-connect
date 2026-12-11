import { afterEach, describe, expect, it, vi } from 'vitest'
import { HermesGatewayClient } from '@/core/gateway/client'
import { b64 } from '@/core/crypto/b64'
import { createE2EServer } from '../../gatekeeper/lib/e2e-channel.mjs'
import { generateDeviceKeyPair, exportPublicKeyRaw } from '../../gatekeeper/lib/e2e-primitives.mjs'
import { FakeWebSocket } from './helpers/fakeWebSocket'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const clients: HermesGatewayClient[] = []
afterEach(() => {
  clients.splice(0).forEach(client => client.disconnect())
  vi.useRealTimers()
})

function fakeTime() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
}

function sealedClient() {
  const key = generateDeviceKeyPair()
  const signing = deferred<string | null>()
  const sockets: SealedSocket[] = []
  let signatures = 0
  class SealedSocket extends FakeWebSocket {
    channel = createE2EServer(key.privateKey)
    sid = ''
    pendingReady: Record<string, unknown> | null = null
    releaseHandshake() {
      if (this.pendingReady) this.emitServerFrame(this.pendingReady)
      this.pendingReady = null
    }
    override send(data: string) {
      // Like a closed WebSocket, a previous transport cannot deliver bytes.
      if (this.readyState !== 1) return
      super.send(data)
      const frame = JSON.parse(data)
      if (frame.type === 'e2e.hello') {
        const hello = this.channel.handleHello(frame)!
        this.sid = hello.sessionId
        if (sockets.indexOf(this) === 1) this.pendingReady = hello.reply
        else queueMicrotask(() => this.emitServerFrame(hello.reply))
      } else if (frame.type === 'e2e.data') {
        const plaintext = this.channel.open(this.sid, frame)
        if (plaintext.type === 'auth.token') {
          queueMicrotask(() => this.emitServerFrame(this.channel.seal(this.sid, { type: 'auth.ok' })))
        }
      }
    }
  }
  const client = new HermesGatewayClient({
    autoReconnect: false,
    heartbeatIntervalMs: 60_000,
    signPop: () => ++signatures === 1 ? signing.promise : Promise.resolve('current-signature'),
    socketFactory: url => {
      const socket = new SealedSocket(url)
      sockets.push(socket)
      return socket
    },
  })
  clients.push(client)
  return { client, signing, sockets, publicKey: b64(exportPublicKeyRaw(key.publicKey)) }
}

describe('connection continuation ownership', () => {
  it.each(['resolve', 'reject'] as const)('ignores an old PoP %s while the replacement handshake is pending', async completion => {
    fakeTime()
    const { client, signing, sockets, publicKey } = sealedClient()
    const firstConnect = client
      .connect('https://a.invalid', 'TOKEN_A', publicKey)
      .catch(() => 'superseded')
    await vi.advanceTimersByTimeAsync(0)
    const replacement = client.connect('https://b.invalid', 'TOKEN_B', publicKey).then(() => null, error => error)
    await vi.advanceTimersByTimeAsync(0)
    expect(sockets[1]!.pendingReady).not.toBeNull()

    if (completion === 'resolve') signing.resolve('old-signature')
    else signing.reject(new Error('old signer rejected'))
    await vi.advanceTimersByTimeAsync(0)

    expect(sockets[1]!.readyState).toBe(1)
    sockets[1]!.releaseHandshake()
    expect(await firstConnect).toBe('superseded')
    expect(await replacement).toBeNull()
    await vi.advanceTimersByTimeAsync(6500)
    expect(client.connectionState).toBe('open')
  })

  it('does not close a replacement socket when reconnect rejects the old pending heartbeat', async () => {
    fakeTime()
    const sockets: FakeWebSocket[] = []
    const client = new HermesGatewayClient({
      autoReconnect: false,
      heartbeatIntervalMs: 100,
      socketFactory: url => {
        const socket = new FakeWebSocket(url)
        sockets.push(socket)
        return socket
      },
    })
    clients.push(client)
    await client.connect('https://a.invalid', 'TOKEN_A')
    await vi.advanceTimersByTimeAsync(100)
    expect(sockets[0]!.sent.some(s => JSON.parse(s).method === 'ping')).toBe(true)
    await client.connect('https://b.invalid', 'TOKEN_B').catch(() => {})
    await vi.advanceTimersByTimeAsync(0)
    expect(sockets[1]!.readyState).toBe(1)
    expect(client.connectionState).toBe('open')
  })
})
