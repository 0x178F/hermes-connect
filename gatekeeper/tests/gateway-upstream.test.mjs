import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'

import {
  GATEWAY_WS_PROTOCOL,
  TICKET_PROTOCOL_PREFIX,
  gatewayTicketDialRequest,
  openGatewayTicketChannel,
  parseApiOrigin,
  probeGatewayTickets,
} from '../lib/gateway-upstream.mjs'

const wait = ms => new Promise(r => setTimeout(r, ms))

const fakeChild = () => {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stdin = { write: () => {} }
  child.kill = () => {
    child.killed = true
  }
  return child
}

const emitLine = (emitter, obj) =>
  emitter.emit('data', Buffer.from(JSON.stringify(obj) + '\n'))

describe('gatewayTicketDialRequest', () => {
  test('dials /api/ws with both subprotocols and no URL credential', () => {
    const req = gatewayTicketDialRequest({
      host: '127.0.0.1',
      port: 61678,
      ticket: 'tk_abc',
    })
    expect(req.startsWith('GET /api/ws HTTP/1.1\r\n')).toBe(true)
    expect(req).not.toContain('token=')
    expect(req).toContain(
      `Sec-WebSocket-Protocol: ${GATEWAY_WS_PROTOCOL}, ${TICKET_PROTOCOL_PREFIX}tk_abc\r\n`,
    )
    expect(req).toContain('Host: 127.0.0.1:61678\r\n')
    expect(req).toContain('Sec-WebSocket-Key: ')
  })

  test('refuses malformed tickets and origins (header injection)', () => {
    expect(() =>
      gatewayTicketDialRequest({ host: '127.0.0.1', port: 1, ticket: 'a b' }),
    ).toThrow()
    expect(() =>
      gatewayTicketDialRequest({ host: '127.0.0.1', port: 1, ticket: 'a\r\nX: y' }),
    ).toThrow()
    expect(() =>
      gatewayTicketDialRequest({ host: '', port: 1, ticket: 'tk' }),
    ).toThrow()
    expect(() =>
      gatewayTicketDialRequest({ host: '127.0.0.1', port: 0, ticket: 'tk' }),
    ).toThrow()
  })
})

describe('parseApiOrigin', () => {
  test('extracts host and explicit port', () => {
    expect(parseApiOrigin('http://127.0.0.1:61678')).toEqual({
      host: '127.0.0.1',
      port: 61678,
    })
    expect(parseApiOrigin('http://localhost')).toEqual({
      host: 'localhost',
      port: 80,
    })
  })

  test('rejects garbage and non-loopback or https origins', () => {
    expect(parseApiOrigin('')).toBeNull()
    expect(parseApiOrigin('not a url')).toBeNull()
    expect(parseApiOrigin(null)).toBeNull()
    expect(parseApiOrigin('https://127.0.0.1:61678')).toBeNull()
    expect(parseApiOrigin('http://192.168.1.10:61678')).toBeNull()
    expect(parseApiOrigin('http://example.com:61678')).toBeNull()
  })
})

describe('probeGatewayTickets', () => {
  test('parses the purposes line and invokes the documented command', async () => {
    let spawned = null
    const result = await probeGatewayTickets({
      spawnImpl: (cmd, args) => {
        spawned = { cmd, args }
        const child = fakeChild()
        queueMicrotask(() =>
          emitLine(child.stdout, {
            protocol: 1,
            purposes: ['native-http', 'interactive'],
          }),
        )
        return child
      },
    })
    expect(result.ok).toBe(true)
    expect(result.purposes).toContain('interactive')
    expect(spawned.args.join(' ')).toContain('gateway tickets --probe --json')
  })

  test('a non-JSON line is a clean failure, never a throw', async () => {
    const result = await probeGatewayTickets({
      spawnImpl: () => {
        const child = fakeChild()
        queueMicrotask(() =>
          child.stdout.emit('data', Buffer.from('usage: hermes ...\n')),
        )
        return child
      },
    })
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('not-json')
  })

  test('exit without output fails closed', async () => {
    const result = await probeGatewayTickets({
      spawnImpl: () => {
        const child = fakeChild()
        queueMicrotask(() => child.emit('exit', 5))
        return child
      },
    })
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('no-output')
  })
})

describe('openGatewayTicketChannel', () => {
  test('hello then per-dial interactive mint roundtrip (no profile field)', async () => {
    const writes = []
    const child = fakeChild()
    child.stdin = { write: line => writes.push(line) }
    const opened = openGatewayTicketChannel({ spawnImpl: () => child })
    emitLine(child.stdout, {
      type: 'hello',
      protocol: 1,
      endpoint: {
        api_origin: 'http://127.0.0.1:61678',
        instance_id: 'inst-1',
      },
    })
    const channel = await opened
    expect(channel.apiOrigin).toEqual({ host: '127.0.0.1', port: 61678 })
    expect(channel.instanceId).toBe('inst-1')
    expect(channel.open).toBe(true)

    const mint = channel.mintInteractive()
    await new Promise(resolve => setImmediate(resolve))
    expect(writes).toHaveLength(1)
    const request = JSON.parse(writes[0])
    expect(request.purpose).toBe('interactive')
    expect(request.profile).toBeUndefined()
    expect(typeof request.id).toBe('string')
    emitLine(child.stdout, { id: request.id, ok: true, ticket: 'tk_1', expires_in: 30 })
    await expect(mint).resolves.toEqual({ ticket: 'tk_1', expiresIn: 30 })

    const refused = channel.mintInteractive()
    await new Promise(resolve => setImmediate(resolve))
    const second = JSON.parse(writes[1])
    emitLine(child.stdout, {
      id: second.id,
      ok: false,
      error: { code: 'profile_not_served' },
    })
    await expect(refused).rejects.toThrow('profile_not_served')

    channel.close()
    expect(channel.open).toBe(false)
    await expect(channel.mintInteractive()).rejects.toThrow('closed')
  })

  test('three consecutive mint refusals kill the channel (self-heal trigger)', async () => {
    const logs = []
    const writes = []
    const child = fakeChild()
    child.stdin = { write: line => writes.push(line) }
    const opened = openGatewayTicketChannel({
      spawnImpl: () => child,
      onLog: message => logs.push(message),
    })
    emitLine(child.stdout, {
      type: 'hello',
      endpoint: { api_origin: 'http://127.0.0.1:1', instance_id: 'inst-1' },
    })
    const channel = await opened

    const refuseMint = async () => {
      const mint = channel.mintInteractive()
      await new Promise(resolve => setImmediate(resolve))
      const request = JSON.parse(writes[writes.length - 1])
      emitLine(child.stdout, {
        id: request.id,
        ok: false,
        error: { code: 'ticket_unavailable', message: 'gateway refused the ticket' },
      })
      await expect(mint).rejects.toThrow('ticket_unavailable')
    }

    await refuseMint()
    await refuseMint()
    expect(channel.open).toBe(true)
    expect(child.killed).toBeFalsy()

    const ok = channel.mintInteractive()
    await new Promise(resolve => setImmediate(resolve))
    const okRequest = JSON.parse(writes[writes.length - 1])
    emitLine(child.stdout, { id: okRequest.id, ok: true, ticket: 'tk_2', expires_in: 30 })
    await expect(ok).resolves.toEqual({ ticket: 'tk_2', expiresIn: 30 })

    await refuseMint()
    await refuseMint()
    expect(channel.open).toBe(true)
    expect(child.killed).toBeFalsy()

    await refuseMint()
    expect(channel.open).toBe(false)
    expect(child.killed).toBe(true)
    expect(logs.join(' ')).toContain('unhealthy: 3 consecutive mint refusals')
    expect(logs.join(' ')).toContain('serve leg takes over')
    await expect(channel.mintInteractive()).rejects.toThrow('closed')

    channel.close()
  })

  test('an error hello rejects the open', async () => {
    const child = fakeChild()
    const opened = openGatewayTicketChannel({ spawnImpl: () => child })
    emitLine(child.stdout, {
      type: 'error',
      error: { code: 'absent', message: 'gateway absent: not ready' },
    })
    await expect(opened).rejects.toThrow('absent')
  })

  test('channel death fails pending mints and reports via onLog', async () => {
    const logs = []
    const child = fakeChild()
    const opened = openGatewayTicketChannel({
      spawnImpl: () => child,
      onLog: message => logs.push(message),
    })
    emitLine(child.stdout, {
      type: 'hello',
      endpoint: { api_origin: 'http://127.0.0.1:1' },
    })
    const channel = await opened
    const mint = channel.mintInteractive()
    await new Promise(resolve => setImmediate(resolve))
    child.emit('exit', 0)
    await expect(mint).rejects.toThrow()
    expect(channel.open).toBe(false)
    expect(logs.join(' ')).toContain('serve leg takes over')
    channel.close()
  })

  test('stale gateway refusal (invalid_control_response) reopens immediately and notifies onReopen', async () => {
    const logs = []
    const children = []
    const reopened = []
    const spawnImpl = () => {
      const child = fakeChild()
      child.writes = []
      child.stdin = { write: line => child.writes.push(line) }
      children.push(child)
      const idx = children.length
      queueMicrotask(() => {
        emitLine(child.stdout, {
          type: 'hello',
          endpoint: {
            api_origin: `http://127.0.0.1:${50000 + idx}`,
            instance_id: `inst-${idx}`,
          },
        })
      })
      return child
    }

    const channel = await openGatewayTicketChannel({
      spawnImpl,
      onLog: message => logs.push(message),
      reopenBackoffMs: [10, 20],
    })
    channel.onReopen(next => reopened.push(next.instanceId))
    expect(channel.instanceId).toBe('inst-1')

    const mint = channel.mintInteractive()
    await new Promise(resolve => setImmediate(resolve))
    const req = JSON.parse(children[0].writes[0])
    emitLine(children[0].stdout, {
      id: req.id,
      ok: false,
      error: {
        code: 'ticket_unavailable',
        message: 'gateway refused the ticket: invalid_control_response',
      },
    })
    await expect(mint).rejects.toThrow('invalid_control_response')
    expect(children[0].killed).toBe(true)

    const deadline = Date.now() + 1000
    while (reopened.length === 0 && Date.now() < deadline) {
      await wait(10)
    }
    expect(reopened).toEqual(['inst-2'])
    expect(channel.open).toBe(true)
    expect(channel.instanceId).toBe('inst-2')
    expect(channel.apiOrigin.port).toBe(50002)
    channel.close()
  })

  test('invalidate kills a stale channel immediately and reopens onto the new gateway', async () => {
    const children = []
    const reopened = []
    const spawnImpl = () => {
      const child = fakeChild()
      children.push(child)
      const idx = children.length
      queueMicrotask(() => {
        emitLine(child.stdout, {
          type: 'hello',
          endpoint: {
            api_origin: `http://127.0.0.1:${60000 + idx}`,
            instance_id: `inst-${idx}`,
          },
        })
      })
      return child
    }

    const channel = await openGatewayTicketChannel({
      spawnImpl,
      reopenBackoffMs: [10, 20],
    })
    channel.onReopen(next => reopened.push(next.instanceId))
    channel.invalidate('dial error (ECONNREFUSED)')
    expect(children[0].killed).toBe(true)
    expect(channel.open).toBe(false)

    const deadline = Date.now() + 1000
    while (reopened.length === 0 && Date.now() < deadline) {
      await wait(10)
    }
    expect(reopened).toEqual(['inst-2'])
    expect(channel.apiOrigin.port).toBe(60002)
    channel.close()
  })

  test('allowDeferredOpen keeps retrying when initial gateway tickets check returns absent at boot', async () => {
    const logs = []
    const reopened = []
    let attempt = 0
    const spawnImpl = () => {
      attempt += 1
      const child = fakeChild()
      const idx = attempt
      queueMicrotask(() => {
        if (idx === 1) {
          emitLine(child.stdout, {
            type: 'error',
            error: { code: 'absent', message: 'gateway.sock not ready yet' },
          })
          return
        }
        emitLine(child.stdout, {
          type: 'hello',
          endpoint: {
            api_origin: 'http://127.0.0.1:61001',
            instance_id: 'inst-late',
          },
        })
      })
      return child
    }

    const channel = await openGatewayTicketChannel({
      spawnImpl,
      onLog: message => logs.push(message),
      reopenBackoffMs: [10, 20],
      allowDeferredOpen: true,
    })
    expect(channel.open).toBe(false)
    expect(channel.apiOrigin).toBeNull()
    await expect(channel.mintInteractive()).rejects.toThrow('ticket channel unavailable')
    channel.onReopen(next => reopened.push(next.instanceId))

    const deadline = Date.now() + 1000
    while (reopened.length === 0 && Date.now() < deadline) {
      await wait(10)
    }
    expect(reopened).toEqual(['inst-late'])
    expect(channel.open).toBe(true)
    expect(channel.instanceId).toBe('inst-late')
    expect(channel.apiOrigin.port).toBe(61001)
    expect(logs.join(' ')).toContain('serve leg active while retrying')
    channel.close()
  })

  async function deadlineFixture() {
    const child = fakeChild()
    const requests = []
    child.stdin = { write: line => requests.push(JSON.parse(line)) }
    const opened = openGatewayTicketChannel({ spawnImpl: () => child, mintTimeoutMs: 25 })
    emitLine(child.stdout, { type: 'hello', endpoint: { api_origin: 'http://127.0.0.1:1' } })
    return { child, requests, channel: await opened }
  }

  test('live silent child rejects every mint within deadline; late response cannot resolve next mint', async () => {
    const { child, requests, channel } = await deadlineFixture()
    try {
      const first = channel.mintInteractive().then(() => 'resolved', e => e.message)
      const result = await Promise.race([first, wait(150).then(() => 'still pending')])
      expect(result).toContain('timeout')
      expect(channel.open).toBe(true)
      let settled = false
      const second = channel.mintInteractive().then(value => {
        settled = true
        return value
      })
      emitLine(child.stdout, { id: requests[0].id, ok: true, ticket: 'stale', expires_in: 30 })
      await Promise.resolve()
      expect(settled).toBe(false)
      emitLine(child.stdout, { id: requests[1].id, ok: true, ticket: 'fresh', expires_in: 30 })
      await expect(second).resolves.toEqual({ ticket: 'fresh', expiresIn: 30 })
      const third = channel.mintInteractive().catch(e => e.message)
      await expect(third).resolves.toContain('timeout')
      expect(new Set(requests.map(r => r.id)).size).toBe(3)
    } finally {
      channel.close()
    }
  })

  test('close, death, and write failure reject mints and retire their deadlines', async () => {
    for (const action of ['close', 'death', 'write']) {
      const { child, channel } = await deadlineFixture()
      try {
        if (action === 'write') {
          child.stdin.write = () => {
            throw new Error('pipe broken')
          }
        }
        const mint = channel.mintInteractive().catch(e => e.message)
        if (action === 'close') channel.close()
        if (action === 'death') child.emit('exit', 1)
        expect(await mint).toContain(
          action === 'write' ? 'write failed' : action === 'death' ? 'died' : 'closed',
        )
        await wait(35)
      } finally {
        channel.close()
      }
    }
  })
})
