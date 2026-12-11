import { afterEach, describe, expect, it, vi } from 'vitest'

import { HermesGatewayClient } from '@/core/gateway/client'
import { b64 } from '@/core/crypto/b64'
import { createE2EServer } from '../../gatekeeper/lib/e2e-channel.mjs'
import { generateDeviceKeyPair, exportPublicKeyRaw } from '../../gatekeeper/lib/e2e-primitives.mjs'
import { FakeWebSocket, type FakeSocketMode } from './helpers/fakeWebSocket'

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }))
vi.mock('@/core/storage/mmkvStorage', () => ({
  zustandMMKVStorage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
  unlockSecureStorage: async () => {},
}))

const clients: HermesGatewayClient[] = []
afterEach(() => {
  clients.splice(0).forEach(client => client.disconnect())
  vi.useRealTimers()
})

function fakeTime() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
}

/** Socket factory that hands out sockets in the given per-dial modes. */
function scriptedSockets(modes: FakeSocketMode[], times: number[] = []) {
  const sockets: FakeWebSocket[] = []
  let dial = 0
  return {
    sockets,
    factory: (url: string) => {
      const mode = modes[Math.min(dial, modes.length - 1)] ?? 'open'
      dial += 1
      times.push(Date.now())
      const socket = new FakeWebSocket(url, mode)
      sockets.push(socket)
      return socket
    },
  }
}

describe('reconnect backoff & timers', () => {
  it('grows the reconnect delay 1000ms · 1.8^n and caps it at 15s', async () => {
    fakeTime()
    const dialTimes: number[] = []
    const { sockets, factory } = scriptedSockets(['fail-before-open'], dialTimes)
    const client = new HermesGatewayClient({ autoReconnect: true, socketFactory: factory })
    clients.push(client)

    await client.connect('http://192.168.1.10:9119', 'tok').catch(() => {})
    expect(sockets).toHaveLength(1)

    // scheduleReconnect: delay = min(1000 * 1.8 ** attempt, 15000)
    const expectedGaps = [1000, 1800, 3240, 5832, 10_497.6, 15_000]
    for (const gap of expectedGaps) {
      await vi.advanceTimersByTimeAsync(gap)
    }

    expect(dialTimes).toHaveLength(1 + expectedGaps.length)
    const gaps = dialTimes.slice(1).map((t, i) => t - dialTimes[i]!)
    // Fake-clock Date.now() floors fractional ticks: allow ±1ms.
    gaps.forEach((gap, i) =>
      expect(Math.abs(gap - expectedGaps[i]!), `gap #${i}`).toBeLessThanOrEqual(1),
    )
    expect(client.connectionState).toBe('reconnecting')
  })

  it('resets the attempt counter when a redial successfully opens', async () => {
    fakeTime()
    const dialTimes: number[] = []
    const { sockets, factory } = scriptedSockets(
      ['fail-before-open', 'open', 'fail-before-open'],
      dialTimes,
    )
    const client = new HermesGatewayClient({ autoReconnect: true, socketFactory: factory })
    clients.push(client)

    await client.connect('http://192.168.1.10:9119', 'tok').catch(() => {})
    await vi.advanceTimersByTimeAsync(1000)
    expect(client.connectionState).toBe('open')
    expect(dialTimes).toHaveLength(2)

    sockets[1]!.serverClose(1006, 'server dropped connection')
    await vi.advanceTimersByTimeAsync(1000)
    expect(dialTimes).toHaveLength(3)
    expect(dialTimes[2]! - dialTimes[1]!).toBe(1000)
    expect(client.connectionState).toBe('reconnecting')
  })

  it('a second connect() clears the pending reconnectTimer before dialing', async () => {
    fakeTime()
    const { sockets, factory } = scriptedSockets(['open', 'open'])
    const client = new HermesGatewayClient({ autoReconnect: true, socketFactory: factory })
    clients.push(client)

    await client.connect('http://192.168.1.10:9119', 'tok')
    sockets[0]!.serverClose()
    await vi.advanceTimersByTimeAsync(0)
    expect(client.connectionState).toBe('reconnecting')

    // Re-dial explicitly while the 1000ms reconnect timer is pending.
    await client.connect('http://192.168.1.10:9119', 'tok')
    expect(sockets).toHaveLength(2)
    expect(client.connectionState).toBe('open')

    // A surviving reconnect timer would open a third socket.
    await vi.advanceTimersByTimeAsync(10_000)
    expect(sockets).toHaveLength(2)
    expect(client.connectionState).toBe('open')
  })

  it('supersedes a deferred (never-opening) socket: first connect rejects, old socket closed', async () => {
    fakeTime()
    const { sockets, factory } = scriptedSockets(['deferred', 'open'])
    const client = new HermesGatewayClient({ autoReconnect: true, socketFactory: factory })
    clients.push(client)

    const first = client.connect('http://192.168.1.10:9119', 'tok').then(
      () => null,
      (error: Error) => error,
    )
    await vi.advanceTimersByTimeAsync(0)
    const second = client.connect('http://192.168.1.10:9119', 'tok')

    await expect(second).resolves.toBeUndefined()
    await expect(first).resolves.toMatchObject({ message: 'Connection superseded' })
    expect(sockets[0]!.readyState).toBe(3)
    expect(sockets[0]!.closeCalls).toEqual([{ code: 1000, reason: 'reconnecting' }])
    expect(client.connectionState).toBe('open')

    await vi.advanceTimersByTimeAsync(10_000)
    expect(sockets).toHaveLength(2)
  })

  it('a server half-close (close() with no onclose, data stops) does not hang disconnect or resurrect reconnects', async () => {
    fakeTime()
    const { sockets, factory } = scriptedSockets(['server-half-close'])
    const client = new HermesGatewayClient({ autoReconnect: true, socketFactory: factory })
    clients.push(client)

    await client.connect('http://192.168.1.10:9119', 'tok')
    expect(client.connectionState).toBe('open')

    client.disconnect()
    expect(sockets[0]!.closeCalls).toEqual([{ code: 1000, reason: 'client disconnect' }])
    expect(client.connectionState).toBe('closed')
    expect(sockets[0]!.readyState).toBe(3)

    await vi.advanceTimersByTimeAsync(10_000)
    expect(sockets).toHaveLength(1)
    expect(client.connectionState).toBe('closed')
  })

  it('cuts a zombie socket (open, silent) through the heartbeat stall detector and reconnects', async () => {
    fakeTime()
    const dialTimes: number[] = []
    const { sockets, factory } = scriptedSockets(['zombie', 'open'], dialTimes)
    const client = new HermesGatewayClient({
      autoReconnect: true,
      heartbeatIntervalMs: 200,
      socketFactory: factory,
    })
    clients.push(client)

    await client.connect('http://192.168.1.10:9119', 'tok')
    expect(client.connectionState).toBe('open')

    await vi.advanceTimersByTimeAsync(200)
    expect(sockets[0]!.sent.some(s => JSON.parse(s).method === 'ping')).toBe(true)

    await vi.advanceTimersByTimeAsync(10_000)
    expect(sockets[0]!.closeCalls).toContainEqual({ code: 4000, reason: 'heartbeat timeout' })
    expect(client.connectionState).toBe('reconnecting')

    await vi.advanceTimersByTimeAsync(1000)
    expect(sockets).toHaveLength(2)
  })
})

describe('sealed-channel fail-closed on a silent server', () => {
  type Channel = {
    handleHello: (frame: unknown) => { sessionId: string; reply: unknown } | null
    open: (sid: string, frame: unknown) => unknown
    seal: (sid: string, payload: unknown) => unknown
  }

  /** Completes the e2e handshake, then never answers the in-channel auth. */
  function authSilentClass(key: ReturnType<typeof generateDeviceKeyPair>) {
    return class AuthSilentSocket extends FakeWebSocket {
      channel = createE2EServer(key.privateKey) as Channel
      sid = ''
      override send(data: string): void {
        super.send(data)
        const frame = JSON.parse(data) as Record<string, unknown>
        if (frame.type === 'e2e.hello') {
          const handled = this.channel.handleHello(frame)!
          this.sid = handled.sessionId
          queueMicrotask(() => this.emitServerFrame(handled.reply as Record<string, unknown>))
        }
      }
    }
  }

  it('fails closed ~6s in when a sealed zombie server never answers in-channel auth', async () => {
    fakeTime()
    const key = generateDeviceKeyPair()
    const AuthSilent = authSilentClass(key)
    const sockets: FakeWebSocket[] = []
    const client = new HermesGatewayClient({
      autoReconnect: true,
      socketFactory: url => {
        const socket = new AuthSilent(url)
        sockets.push(socket)
        return socket
      },
    })
    clients.push(client)

    const publicKey = b64(exportPublicKeyRaw(key.publicKey) as Uint8Array)
    const pendingConnect = client
      .connect('http://192.168.1.10:9119', 'tok', publicKey)
      .catch(err => err)
    await vi.advanceTimersByTimeAsync(0)
    // Handshake completed and sealed auth.token was sent, but state stays
    // connecting until auth.ok arrives.
    expect(client.connectionState).toBe('connecting')
    expect(client.e2eActive).toBe(true)
    expect(sockets[0]!.sent.some(s => s.includes('e2e.data'))).toBe(true)

    await vi.advanceTimersByTimeAsync(6000)
    expect(await pendingConnect).toBeInstanceOf(Error)
    expect(client.encryptionFailure).toBeNull()
    expect(client.connectionState).toBe('reconnecting')
    expect(sockets[0]!.closeCalls).toHaveLength(1)
    expect(sockets[0]!.readyState).toBe(3)

    // Retryable timeout auto-reconnects instead of locking the client permanently.
    await vi.advanceTimersByTimeAsync(1100)
    expect(sockets.length).toBeGreaterThanOrEqual(2)
  })

  it('a superseded pending auth leaves no stale authTimer able to kill the replacement', async () => {
    fakeTime()
    const key = generateDeviceKeyPair()
    const AuthSilent = authSilentClass(key)
    class HealthySocket extends FakeWebSocket {
      channel = createE2EServer(key.privateKey) as Channel
      sid = ''
      override send(data: string): void {
        super.send(data)
        const frame = JSON.parse(data) as Record<string, unknown>
        if (frame.type === 'e2e.hello') {
          const handled = this.channel.handleHello(frame)!
          this.sid = handled.sessionId
          queueMicrotask(() => this.emitServerFrame(handled.reply as Record<string, unknown>))
        } else if (frame.type === 'e2e.data') {
          const plaintext = this.channel.open(this.sid, frame) as { type: string }
          if (plaintext.type === 'auth.token') {
            queueMicrotask(() =>
              this.emitServerFrame(this.channel.seal(this.sid, { type: 'auth.ok' }) as Record<string, unknown>),
            )
          }
        }
      }
    }
    const sockets: FakeWebSocket[] = []
    let useHealthy = false
    const client = new HermesGatewayClient({
      autoReconnect: true,
      socketFactory: url => {
        const socket = useHealthy ? new HealthySocket(url) : new AuthSilent(url)
        sockets.push(socket)
        return socket
      },
    })
    clients.push(client)

    const publicKey = b64(exportPublicKeyRaw(key.publicKey) as Uint8Array)
    const pendingA = client
      .connect('http://192.168.1.10:9119', 'tok-a', publicKey)
      .catch(() => 'superseded')
    await vi.advanceTimersByTimeAsync(0)
    expect(client.connectionState).toBe('connecting')
    expect(client.encryptionFailure).toBeNull()

    useHealthy = true
    await client.connect('http://192.168.1.10:9119', 'tok-b', publicKey)
    expect(await pendingA).toBe('superseded')
    await vi.advanceTimersByTimeAsync(0)
    expect(client.connectionState).toBe('open')
    expect(sockets[0]!.closeCalls).toEqual([{ code: 1000, reason: 'reconnecting' }])

    await vi.advanceTimersByTimeAsync(7000)
    expect(client.connectionState).toBe('open')
    expect(client.encryptionFailure).toBeNull()
  })

  it('treats auth.fail(reason=upstream) as transient and auto-reconnects instead of failing closed', async () => {
    fakeTime()
    const key = generateDeviceKeyPair()
    let attempt = 0
    class RestartingUpstreamSocket extends FakeWebSocket {
      channel = createE2EServer(key.privateKey) as Channel
      sid = ''
      myAttempt = ++attempt
      override send(data: string): void {
        super.send(data)
        const frame = JSON.parse(data) as Record<string, unknown>
        if (frame.type === 'e2e.hello') {
          const handled = this.channel.handleHello(frame)!
          this.sid = handled.sessionId
          queueMicrotask(() => this.emitServerFrame(handled.reply as Record<string, unknown>))
        } else if (frame.type === 'e2e.data') {
          const plaintext = this.channel.open(this.sid, frame) as { type: string }
          if (plaintext.type === 'auth.token') {
            const reply =
              this.myAttempt === 1
                ? { type: 'auth.fail', reason: 'upstream' }
                : { type: 'auth.ok' }
            queueMicrotask(() =>
              this.emitServerFrame(this.channel.seal(this.sid, reply) as Record<string, unknown>),
            )
          }
        }
      }
    }
    const sockets: FakeWebSocket[] = []
    const client = new HermesGatewayClient({
      autoReconnect: true,
      socketFactory: url => {
        const socket = new RestartingUpstreamSocket(url)
        sockets.push(socket)
        return socket
      },
    })
    clients.push(client)

    const publicKey = b64(exportPublicKeyRaw(key.publicKey) as Uint8Array)
    await expect(
      client.connect('http://192.168.1.10:9119', 'tok', publicKey),
    ).rejects.toThrow(/upstream/i)
    await vi.advanceTimersByTimeAsync(0)

    expect(client.encryptionFailure).toBeNull()
    expect(client.connectionState).toBe('reconnecting')

    await vi.advanceTimersByTimeAsync(1100)
    expect(sockets).toHaveLength(2)
    expect(client.connectionState).toBe('open')
    expect(client.encryptionFailure).toBeNull()
  })

  it('treats e2e.ready and auth.ok timeouts as retryable without locking encryptionFailure', async () => {
    fakeTime()
    const key = generateDeviceKeyPair()
    let attempt = 0
    class SlowHandshakeSocket extends FakeWebSocket {
      channel = createE2EServer(key.privateKey) as Channel
      sid = ''
      myAttempt = ++attempt
      override send(data: string): void {
        super.send(data)
        const frame = JSON.parse(data) as Record<string, unknown>
        if (frame.type === 'e2e.hello') {
          if (this.myAttempt === 1) return // simulate 3s e2e.ready timeout
          const handled = this.channel.handleHello(frame)!
          this.sid = handled.sessionId
          queueMicrotask(() => this.emitServerFrame(handled.reply as Record<string, unknown>))
        } else if (frame.type === 'e2e.data') {
          const plain = this.channel.open(this.sid, frame) as { type: string }
          if (plain.type === 'auth.token') {
            if (this.myAttempt === 2) return // simulate 6s auth.ok timeout
            queueMicrotask(() =>
              this.emitServerFrame(this.channel.seal(this.sid, { type: 'auth.ok' }) as Record<string, unknown>),
            )
          }
        }
      }
    }
    const sockets: FakeWebSocket[] = []
    const client = new HermesGatewayClient({
      autoReconnect: true,
      socketFactory: url => {
        const socket = new SlowHandshakeSocket(url)
        sockets.push(socket)
        return socket
      },
    })
    clients.push(client)

    const publicKey = b64(exportPublicKeyRaw(key.publicKey) as Uint8Array)
    const firstConnect = client.connect('http://192.168.1.10:19119', 'tok', publicKey)
    firstConnect.catch(() => {})
    await vi.advanceTimersByTimeAsync(3100)
    expect(client.encryptionFailure).toBeNull()
    expect(client.connectionState).toBe('reconnecting')

    // Second attempt gets e2e.ready, then times out waiting for auth.ok (6s).
    await vi.advanceTimersByTimeAsync(1100)
    expect(sockets).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(6100)
    expect(client.encryptionFailure).toBeNull()
    expect(client.connectionState).toBe('reconnecting')

    // Third attempt succeeds cleanly without manual intervention.
    await vi.advanceTimersByTimeAsync(2000)
    expect(sockets).toHaveLength(3)
    expect(client.connectionState).toBe('open')
    expect(client.encryptionFailure).toBeNull()
  })
})
