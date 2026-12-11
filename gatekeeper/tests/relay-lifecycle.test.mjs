import { test, expect } from 'bun:test'
import { EventEmitter } from 'node:events'
import { relay, recorder, until, wait } from './relay-fixture.mjs'
import { openGatewayTicketChannel } from '../lib/gateway-upstream.mjs'

for (const stage of ['attached', 'before-101']) {
  for (const drop of ['FIN', 'RST']) {
    test(`client TCP ${drop} tears down ${stage} upstream without WS CLOSE`, async () => {
      const f = await relay({ holdHandshake: stage === 'before-101' })
      try {
        const p = await f.phone(); p.authenticate()
        await until(() => f.upstream.upgrades.length, 'no upstream dial')
        if (stage === 'attached') await until(() => p.plain().some(m => m.type === 'auth.ok'), 'no auth.ok')
        if (drop === 'FIN') p.socket.end()
        else p.socket.resetAndDestroy()
        await until(() => f.upstream.upgrades[0].closed, 'upstream survived client TCP drop', 2000)
        expect(f.upstream.upgrades).toHaveLength(1)
      } finally { await f.close() }
    })
  }
}
for (const outcome of ['resolve', 'reject']) {
  test(`${outcome} of deferred mint after client drop cannot open either leg`, async () => {
    let resolve, reject, minted = false
    const mint = new Promise((yes, no) => { resolve = yes; reject = no })
    const gateway = await recorder()
    const f = await relay({ gatewayUpstream: { apiOrigin: { host: '127.0.0.1', port: gateway.port }, mintInteractive: () => { minted = true; return mint } } })
    try {
      const p = await f.phone(); p.authenticate()
      await until(() => minted, 'mint never started')
      p.socket.end(); await wait(20)
      if (outcome === 'resolve') resolve({ ticket: 'late' })
      else reject(new Error('late refusal'))
      await wait(60)
      expect(gateway.upgrades).toHaveLength(0)
      expect(f.upstream.upgrades).toHaveLength(0)
    } finally { await f.close(); await gateway.close() }
  })
}

test('silent ticket child deadline actually reaches serve fallback at the server seam', async () => {
  const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stdin = { write() {} }; child.kill = () => {}
  const opened = openGatewayTicketChannel({ spawnImpl: () => child, mintTimeoutMs: 20 })
  child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'hello', endpoint: { api_origin: 'http://127.0.0.1:1' } }) + '\n'))
  const channel = await opened, f = await relay({ gatewayUpstream: channel })
  try {
    const p = await f.phone(); await p.authed()
    expect(f.upstream.upgrades).toHaveLength(1)
    expect(f.upstream.upgrades[0].req.url).toBe('/api/ws?token=upstream')
  } finally { channel.close(); await f.close() }
})

test('gateway dial ECONNREFUSED invalidates the stale channel and falls back to serve leg', async () => {
  const closedGateway = await recorder()
  const deadPort = closedGateway.port
  await closedGateway.close()
  const invalidated = []
  const gatewayUpstream = {
    apiOrigin: { host: '127.0.0.1', port: deadPort },
    mintInteractive: async () => ({ ticket: 'tk_dead', expiresIn: 30 }),
    invalidate: reason => invalidated.push(reason),
  }
  const f = await relay({ gatewayUpstream })
  try {
    const p = await f.phone()
    await p.authed()
    expect(invalidated.length).toBe(1)
    expect(invalidated[0]).toContain('ECONNREFUSED')
    expect(f.upstream.upgrades).toHaveLength(1)
    expect(f.upstream.upgrades[0].req.url).toBe('/api/ws?token=upstream')
  } finally { await f.close() }
})

test('reopening the gateway ticket channel cuts temporary serve-leg fallback sockets', async () => {
  const listeners = new Set()
  const gatewayUpstream = {
    apiOrigin: { host: '127.0.0.1', port: 1 },
    mintInteractive: async () => {
      throw new Error('ticket channel closed')
    },
    onReopen: fn => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
  const f = await relay({ gatewayUpstream })
  try {
    const p = await f.phone()
    await p.authed()
    expect(f.upstream.upgrades).toHaveLength(1)
    for (const fn of listeners) fn({ apiOrigin: { host: '127.0.0.1', port: 62175 } })
    await until(() => p.closed, 'fallback serve socket was not cut on gateway reopen', 1500)
  } finally { await f.close() }
})
