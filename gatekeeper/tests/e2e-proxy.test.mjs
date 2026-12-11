import { describe, expect, it, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  ALLOWED_CLIENT_METHODS,
  PROFILE_EXEMPT_METHODS,
  createE2EProxy,
  serveCompatibleRequest,
} from '../lib/e2e-proxy.mjs'
import {
  exportPublicKeyRaw,
  generateDeviceKeyPair,
} from '../lib/e2e-primitives.mjs'
import { stageLocalFileAttachment } from '../lib/local-rpc.mjs'
import { FRAME_OP, OP_PING, buildFrame, parseFrames } from '../lib/ws-frames.mjs'
import { createE2EClient } from './e2e-test-client.mjs'

const { TEXT } = FRAME_OP
const json = obj => Buffer.from(JSON.stringify(obj), 'utf8')
const maskedFrame = obj => buildFrame(TEXT, JSON.stringify(obj), { mask: true })

function setup(extraHandlers = {}) {
  const server = generateDeviceKeyPair()
  const toClient = []
  const toUpstream = []
  const violations = []
  const held = []
  const errors = []
  const proxy = createE2EProxy({
    staticPrivateKey: server.privateKey,
    sendToClient: buf => toClient.push(buf),
    sendToUpstream: buf => toUpstream.push(buf),
    onViolation: reason => violations.push(reason),
    onHeldRelease: frames => held.push(...frames),
    onE2EError: err => errors.push(err),
    ...extraHandlers,
  })
  const client = createE2EClient(exportPublicKeyRaw(server.publicKey))
  return { proxy, client, toClient, toUpstream, violations, held, errors }
}

function handshake(proxy, client, toClient) {
  const out = proxy.onClientChunk(
    buildFrame(TEXT, json(client.hello()), { mask: true }),
  )
  expect(out.length).toBe(0)
  expect(toClient.length).toBe(1)
  const ready = JSON.parse(parseFrames(toClient[0]).frames[0].payload.toString())
  client.complete(ready)
  return ready
}

describe('e2e proxy', () => {
  it('refuses plaintext RPC before any handshake (no pre-encryption window)', () => {
    const { proxy } = setup()
    const raw = json({ jsonrpc: '2.0', id: 1, method: 'ping' })
    const out = proxy.onClientChunk(buildFrame(TEXT, raw, { mask: true }))
    expect(out.length).toBe(0)
    expect(proxy.active).toBe(false)
  })

  it('signals a violation when plaintext arrives before the handshake', () => {
    const { proxy, violations } = setup()
    proxy.onClientChunk(
      buildFrame(TEXT, json({ jsonrpc: '2.0', id: 1, method: 'session.list' }), {
        mask: true,
      }),
    )
    expect(violations).toHaveLength(1)
    expect(violations[0]).toContain('plaintext frame before e2e handshake')
  })

  it('handshakes, then seals client frames and opens upstream frames', () => {
    const { proxy, client, toClient } = setup()
    handshake(proxy, client, toClient)
    expect(proxy.active).toBe(true)
    proxy.setAuthedProfile('default')

    const req = { jsonrpc: '2.0', id: 9, method: 'session.list', params: {} }
    const out = proxy.onClientChunk(
      buildFrame(TEXT, json(client.seal(req)), { mask: true }),
    )
    const upstreamFrame = parseFrames(out).frames[0]
    expect(JSON.parse(upstreamFrame.payload.toString())).toEqual({
      ...req,
      params: { profile: 'default' },
    })

    const resp = { jsonrpc: '2.0', id: 9, result: { messages: [] } }
    const back = proxy.onUpstreamChunk(
      buildFrame(TEXT, json(resp), { mask: false }),
    )
    const clientFrame = parseFrames(back).frames[0]
    expect(JSON.parse(clientFrame.payload.toString())).not.toHaveProperty('result')
    expect(client.open(JSON.parse(clientFrame.payload.toString()))).toEqual(resp)
  })

  it('handles frames split across TCP chunks', () => {
    const { proxy, client, toClient } = setup()
    handshake(proxy, client, toClient)
    proxy.setAuthedProfile('default')
    const sealed = json(client.seal({ jsonrpc: '2.0', id: 1, method: 'session.list' }))
    const frame = buildFrame(TEXT, sealed, { mask: true })
    const part1 = frame.subarray(0, 5)
    const part2 = frame.subarray(5)
    expect(proxy.onClientChunk(part1).length).toBe(0)
    const out = proxy.onClientChunk(part2)
    const parsed = parseFrames(out).frames[0]
    expect(JSON.parse(parsed.payload.toString())).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'session.list',
      params: { profile: 'default' },
    })
  })

  it('drops tampered data frames instead of forwarding garbage', () => {
    const { proxy, client, toClient } = setup()
    handshake(proxy, client, toClient)
    const sealed = client.seal({ jsonrpc: '2.0', id: 1, method: 'x' })
    const raw = Buffer.from(sealed.ct, 'base64url')
    raw[0] ^= 0xff
    const out = proxy.onClientChunk(
      buildFrame(TEXT, json({ ...sealed, ct: raw.toString('base64url') }), {
        mask: true,
      }),
    )
    expect(out.length).toBe(0)
  })
})

describe('e2e proxy hardening', () => {
  it('rejects a malformed hello (low-order ephemeral) without crashing', () => {
    const { proxy, toClient } = setup()
    // 43 chars of 'A' decodes to 32 zero bytes, a low-order X25519 point.
    const zeroEph = 'A'.repeat(43)
    const out = proxy.onClientChunk(
      buildFrame(TEXT, json({ type: 'e2e.hello', v: 2, eph: zeroEph }), { mask: true }),
    )
    expect(out.length).toBe(0)
    expect(toClient.length).toBe(0)
    expect(proxy.active).toBe(false)
    expect(proxy.status.helloRejected).toBe(true)
  })

  it('drops plaintext client frames after the handshake instead of relaying them', () => {
    const { proxy, client, toClient } = setup()
    handshake(proxy, client, toClient)
    expect(proxy.active).toBe(true)

    const plaintext = json({ jsonrpc: '2.0', id: 7, method: 'session.list' })
    const out = proxy.onClientChunk(buildFrame(TEXT, plaintext, { mask: true }))
    expect(out.length).toBe(0)
  })

  it('drops a second hello after the handshake', () => {
    const { proxy, client, toClient } = setup()
    handshake(proxy, client, toClient)
    const before = toClient.length
    const out = proxy.onClientChunk(
      buildFrame(TEXT, json(client.hello()), { mask: true }),
    )
    expect(out.length).toBe(0)
    expect(toClient.length).toBe(before)
    expect(proxy.active).toBe(true)
  })

  it('reports undecryptable sealed frames through onE2EError', () => {
    const { proxy, client, toClient, errors } = setup()
    handshake(proxy, client, toClient)
    const out = proxy.onClientChunk(
      buildFrame(TEXT, json({ type: 'e2e.data', sid: 'deadbeef', ct: 'AAAA' }), { mask: true }),
    )
    expect(out.length).toBe(0)
    expect(errors.length).toBe(1)
  })

  it('rejects JSON-RPC batch arrays, empty WS continuation floods, and bogus liveness updates', () => {
    const { proxy, client, toClient, violations } = setup()

    proxy.onClientChunk(buildFrame(OP_PING, Buffer.from('hi'), { mask: true }))
    expect(toClient).toHaveLength(0)

    const readyObj = handshake(proxy, client, toClient)
    proxy.setAuthedProfile('work')

    expect(proxy.status.lastActiveMs).toBeNull()
    const bogus = { type: 'e2e.data', sid: readyObj.sid, seq: 1, ct: 'AAAAAAAAAAAAAAAAAAAAAA' }
    proxy.onClientChunk(buildFrame(TEXT, JSON.stringify(bogus), { mask: true }))
    expect(proxy.status.lastActiveMs).toBeNull()

    const batch = client.seal([
      { jsonrpc: '2.0', id: 1, method: 'session.list', params: { profile: 'default' } },
    ])
    proxy.onClientChunk(buildFrame(TEXT, JSON.stringify(batch), { mask: true }))
    expect(violations.some(v => v.includes('JSON object'))).toBe(true)

    const firstFrag = buildFrame(TEXT, Buffer.from('{'), { mask: true })
    firstFrag[0] &= 0x7f
    const emptyCont = buildFrame(0x0, Buffer.alloc(0), { mask: true })
    emptyCont[0] &= 0x7f
    proxy.onClientChunk(Buffer.concat([firstFrag, emptyCont]))
    expect(violations.some(v => v.includes('empty non-final WS continuation'))).toBe(true)
  })
})

describe('in-channel auth interception', () => {
  it('consumes auth.token frames and never relays them upstream', () => {
    const authFrames = []
    const { proxy, client, toClient } = setup({
      onAuthToken: frame => authFrames.push(frame),
    })
    handshake(proxy, client, toClient)

    const out = proxy.onClientChunk(
      buildFrame(TEXT, json(client.seal({ type: 'auth.token', token: 'hmd_x' })), { mask: true }),
    )
    expect(out.length).toBe(0)
    expect(authFrames).toEqual([{ type: 'auth.token', token: 'hmd_x' }])
  })

  it('sendControl delivers a sealed control frame the client can open', () => {
    const { proxy, client, toClient } = setup()
    handshake(proxy, client, toClient)

    expect(proxy.sendControl({ type: 'auth.ok' })).toBe(true)
    const sealed = JSON.parse(parseFrames(toClient[1]).frames[0].payload.toString())
    expect(sealed.type).toBe('e2e.data')
    expect(client.open(sealed)).toEqual({ type: 'auth.ok' })
  })

  it('holds pre-auth profile-bearing RPCs and re-checks them at pinning time', () => {
    const { proxy, client, toClient, violations, held } = setup()
    handshake(proxy, client, toClient)

    const preAuth = proxy.onClientChunk(
      buildFrame(
        TEXT,
        json(client.seal({ id: 1, method: 'session.list', params: { profile: 'work' } })),
        { mask: true },
      ),
    )
    expect(preAuth.length).toBe(0)
    expect(held).toHaveLength(0)

    proxy.setAuthedProfile('default')
    expect(violations).toHaveLength(1)
    expect(violations[0]).toContain('paired to "default"')
    expect(held).toHaveLength(0)

    const postAuth = proxy.onClientChunk(
      buildFrame(
        TEXT,
        json(client.seal({ id: 2, method: 'session.list', params: { profile: 'work' } })),
        { mask: true },
      ),
    )
    expect(postAuth.length).toBe(0)
    expect(violations).toHaveLength(2)

    const matching = proxy.onClientChunk(
      buildFrame(
        TEXT,
        json(client.seal({ id: 3, method: 'session.list', params: { profile: 'default' } })),
        { mask: true },
      ),
    )
    expect(matching.length).toBeGreaterThan(0)
    const opened = JSON.parse(parseFrames(matching).frames[0].payload.toString())
    expect(opened.method).toBe('session.list')
    expect(opened.params.profile).toBe('default')
  })

  it('releases held frames with the matching profile after pinning', () => {
    const { proxy, client, toClient, held } = setup()
    handshake(proxy, client, toClient)

    proxy.onClientChunk(
      buildFrame(
        TEXT,
        json(client.seal({ id: 9, method: 'session.events.since', params: { profile: 'default' } })),
        { mask: true },
      ),
    )
    proxy.setAuthedProfile('default')
    expect(held).toHaveLength(1)
  })

  it('injects the pinned profile into session-scoped RPCs that omit it (pre-auth hold + post-auth)', () => {
    const { proxy, client, toClient, violations, held } = setup()
    handshake(proxy, client, toClient)

    const pre = proxy.onClientChunk(
      buildFrame(
        TEXT,
        json(client.seal({ id: 21, method: 'session.resume', params: { session_id: 'local-abc' } })),
        { mask: true },
      ),
    )
    expect(pre.length).toBe(0)
    expect(held).toHaveLength(0)

    proxy.setAuthedProfile('default')
    expect(held).toHaveLength(1)
    const frame = JSON.parse(parseFrames(held[0]).frames[0].payload.toString())
    expect(frame.method).toBe('session.resume')
    expect(frame.params.profile).toBe('default')
    expect(frame.params.session_id).toBe('local-abc')

    const post = proxy.onClientChunk(
      buildFrame(
        TEXT,
        json(client.seal({ id: 22, method: 'session.list', params: {} })),
        { mask: true },
      ),
    )
    expect(post.length).toBeGreaterThan(0)
    const postFrame = JSON.parse(parseFrames(post).frames[0].payload.toString())
    expect(postFrame.params.profile).toBe('default')

    const other = proxy.onClientChunk(
      buildFrame(
        TEXT,
        json(client.seal({ id: 23, method: 'client.capabilities', params: { caps: ['x'] } })),
        { mask: true },
      ),
    )
    const otherFrame = JSON.parse(parseFrames(other).frames[0].payload.toString())
    expect(otherFrame.params).toEqual({ caps: ['x'] })

    expect(violations).toHaveLength(0)
    const bad = proxy.onClientChunk(
      buildFrame(
        TEXT,
        json(client.seal({ id: 24, method: 'session.resume', params: { session_id: 'x', profile: 'work' } })),
        { mask: true },
      ),
    )
    expect(bad.length).toBe(0)
    expect(violations).toHaveLength(1)
  })
})

describe('frame handling, keepalives, and stream limits', () => {
  it('caps the pre-auth held queue so a frame flood fails closed', () => {
    const { proxy, client, toClient, violations } = setup()
    handshake(proxy, client, toClient)

    // 17 pre-auth RPCs exceed the 16-frame held cap and trigger a violation.
    for (let i = 0; i < 17; i++) {
      proxy.onClientChunk(
        buildFrame(
          TEXT,
          json(client.seal({ id: i, method: 'rpc.call', params: { cmd: `flood-${i}` } })),
          { mask: true },
        ),
      )
    }
    expect(violations).toHaveLength(1)
    expect(violations[0]).toContain('held queue over limit')
  })

  it('answers WebSocket pings locally without relaying them across legs', () => {
    const { proxy, client, toClient, toUpstream } = setup()
    handshake(proxy, client, toClient)
    toClient.length = 0

    const outForPing = proxy.onClientChunk(buildFrame(0x9, Buffer.from('ka'), { mask: true }))
    expect(outForPing.length).toBe(0)
    const pong = parseFrames(toClient.at(-1)).frames[0]
    expect(pong.opcode).toBe(0xa)
    expect(pong.payload.toString()).toBe('ka')
    toClient.length = 0

    const toPhone = proxy.onUpstreamChunk(buildFrame(0x9, Buffer.from('ka'), { mask: false }))
    expect(toPhone.length).toBe(0)
    expect(toClient.length).toBe(0)
    const pongUp = parseFrames(toUpstream[0]).frames[0]
    expect(pongUp.opcode).toBe(0xa)
    expect(pongUp.payload.toString()).toBe('ka')
  })

  it('masks upstream pong frames per RFC 6455 section 5.1', () => {
    const { proxy, client, toClient, toUpstream } = setup()
    handshake(proxy, client, toClient)
    proxy.onUpstreamChunk(buildFrame(0x9, Buffer.from('k'), { mask: false }))
    const pongUp = parseFrames(toUpstream[0]).frames[0]
    expect((toUpstream[0][1] & 0x80) !== 0).toBe(true)
    expect(pongUp.opcode).toBe(0xa)
  })

  it('treats reserved opcodes and lone continuations as protocol violations', () => {
    const { proxy, violations } = setup()
    const out = proxy.onClientChunk(buildFrame(0x3, Buffer.from('x'), { mask: true }))
    expect(violations.length).toBe(1)
    expect(violations[0]).toContain('opcode 0x3')
    expect(out === null || out.length === 0).toBe(true)
  })

  it('drops unsealable non-JSON upstream TEXT frames without leaking plaintext or killing the socket', () => {
    const { proxy, client, toClient, violations, errors } = setup()
    handshake(proxy, client, toClient)
    proxy.setAuthedProfile('default')
    const sealed = client.seal({ id: 1, method: 'ping', params: {} })
    proxy.onClientChunk(buildFrame(TEXT, json(sealed), { mask: true }))

    toClient.length = 0
    const payload = Buffer.from('not-json{{{')
    const out = proxy.onUpstreamChunk(buildFrame(TEXT, payload, { mask: false }))
    expect(out.length).toBe(0)
    expect(toClient.length).toBe(0)
    expect(violations.some(v => v.includes('non-JSON'))).toBe(false)
    expect(errors).toContain(`dropped non-JSON upstream TEXT frame (bytes=${payload.length})`)
    expect(errors.join('\n')).not.toContain('not-json')

    const sealed2 = client.seal({ id: 2, method: 'ping', params: {} })
    const out2 = proxy.onClientChunk(buildFrame(TEXT, json(sealed2), { mask: true }))
    expect(out2.length).toBeGreaterThan(0)
  })

  it('forwards >1MiB upstream TEXT frames without desyncing the stream', () => {
    const { proxy, client, toClient } = setup()
    handshake(proxy, client, toClient)

    const bigJson = JSON.stringify({ type: 'event', blob: 'x'.repeat(1.5 * 1024 * 1024) })
    const out = proxy.onUpstreamChunk(
      Buffer.concat([
        buildFrame(TEXT, Buffer.from(bigJson), { mask: false }),
        buildFrame(TEXT, Buffer.from('{"type":"event","n":2}'), { mask: false }),
      ]),
    )
    const parsed = parseFrames(out, { maxPayload: 16 * 1024 * 1024 })
    expect(parsed.frames.length).toBe(2)
    const second = JSON.parse(parsed.frames[1].payload.toString())
    expect(second.type).toBe('e2e.data')
    expect(typeof second.ct).toBe('string')
    expect(second.ct.length).toBeGreaterThan(50)
  })

  it('cuts on an oversize-declared upstream frame instead of desyncing', () => {
    const { proxy, client, toClient, violations } = setup()
    handshake(proxy, client, toClient)

    // Header declaring a 17MiB payload exceeds the 16MiB upstream frame limit.
    const hostile = Buffer.alloc(10)
    hostile[0] = 0x81
    hostile[1] = 127
    hostile.writeUInt32BE(0, 2)
    hostile.writeUInt32BE(17 * 1024 * 1024, 6)
    const out = proxy.onUpstreamChunk(hostile)
    expect(out.length).toBe(0)
    expect(violations.some(v => v.includes('over limit'))).toBe(true)
  })
})

describe('protocol violations, binary frames, and authenticated status', () => {
  it('returns an empty Buffer on violating chunks, never null', () => {
    const { proxy, violations } = setup()
    const out = proxy.onClientChunk(Buffer.from([0x83, 0x00]))
    expect(Buffer.isBuffer(out)).toBe(true)
    expect(out.length).toBe(0)
    expect(violations).toHaveLength(1)
    const out2 = proxy.onClientChunk(buildFrame(TEXT, json({ method: 'x' }), { mask: true }))
    expect(Buffer.isBuffer(out2)).toBe(true)
  })

  it('rejects client binary frames after handshake and never forwards them upstream', () => {
    const { proxy, client, toClient, violations } = setup()
    handshake(proxy, client, toClient)
    proxy.setAuthedProfile('default')
    const raw = Buffer.from(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session.list', params: { profile: 'work' } }),
    )
    const out = proxy.onClientChunk(buildFrame(0x2, raw, { mask: true }))
    expect(Buffer.isBuffer(out)).toBe(true)
    expect(out.length).toBe(0)
    expect(violations).toHaveLength(1)
    expect(violations[0]).toContain('BINARY')
  })

  it('drops upstream binary frames without forwarding plaintext and keeps the stream alive', () => {
    const { proxy, client, toClient, errors, violations } = setup()
    handshake(proxy, client, toClient)
    const out = proxy.onUpstreamChunk(
      Buffer.concat([
        buildFrame(0x2, Buffer.from('plaintext-secret'), { mask: false }),
        buildFrame(0x2, Buffer.from('plaintext-secret-2'), { mask: false }),
        buildFrame(TEXT, Buffer.from('{"type":"event","n":1}'), { mask: false }),
      ]),
    )
    const frames = parseFrames(out).frames
    expect(frames).toHaveLength(1)
    expect(frames[0].opcode).toBe(TEXT)
    expect(out.includes(Buffer.from('plaintext-secret'))).toBe(false)
    expect(JSON.parse(frames[0].payload.toString()).type).toBe('e2e.data')
    expect(errors.map(String).filter(e => e.includes('0x2'))).toHaveLength(1)
    expect(violations).toHaveLength(0)
  })

  it('reports status.authed as false after handshake alone and true after profile pinning', () => {
    const { proxy, client, toClient } = setup()
    expect(proxy.status.authed).toBe(false)
    handshake(proxy, client, toClient)
    expect(proxy.status.active).toBe(true)
    expect(proxy.status.authed).toBe(false)
    proxy.setAuthedProfile('default')
    expect(proxy.status.authed).toBe(true)
  })

  it('reassembles valid RFC 6455 fragmented TEXT frames in both directions', () => {
    const { proxy, client, toClient } = setup()
    handshake(proxy, client, toClient)
    proxy.setAuthedProfile('default')

    const msg = Buffer.from('{"type":"event","payload":{"hello":"world"}}')
    const part1 = msg.subarray(0, 15)
    const part2 = msg.subarray(15)
    const f1 = Buffer.concat([Buffer.from([0x01, part1.length]), part1])
    const f2 = Buffer.concat([Buffer.from([0x80, part2.length]), part2])
    const outUp = proxy.onUpstreamChunk(Buffer.concat([f1, f2]))
    const framesUp = parseFrames(outUp).frames
    expect(framesUp).toHaveLength(1)
    expect(client.open(JSON.parse(framesUp[0].payload.toString()))).toEqual({
      type: 'event',
      payload: { hello: 'world' },
    })

    const sealedPing = Buffer.from(JSON.stringify(client.seal({ id: 7, method: 'ping', params: {} })))
    const cp1 = sealedPing.subarray(0, 20)
    const cp2 = sealedPing.subarray(20)
    const cf1 = buildFrame(TEXT, cp1, { mask: true })
    cf1[0] = 0x01
    const cf2 = buildFrame(0x0, cp2, { mask: true })
    cf2[0] = 0x80
    const outClient = proxy.onClientChunk(Buffer.concat([cf1, cf2]))
    const framesClient = parseFrames(outClient).frames
    expect(framesClient).toHaveLength(1)
    expect(JSON.parse(framesClient[0].payload.toString())).toEqual({
      id: 7,
      method: 'ping',
      params: {},
    })
  })

  it('triggers onUpstreamClose on upstream WS CLOSE without logging an E2E drop error', () => {
    let upstreamClosed = 0
    const { proxy, client, toClient, errors } = setup({
      onUpstreamClose: () => {
        upstreamClosed += 1
      },
    })
    handshake(proxy, client, toClient)
    proxy.setAuthedProfile('default')

    const closePayload = Buffer.alloc(2)
    closePayload.writeUInt16BE(1013, 0)
    const closeFrame = buildFrame(FRAME_OP.CLOSE, closePayload, { mask: false })
    proxy.onUpstreamChunk(closeFrame)

    expect(upstreamClosed).toBe(1)
    expect(errors).toHaveLength(0)
  })

  it('enforces the 64 KB pre-auth frame cap even after e2e.hello', () => {
    const { proxy, client, toClient, violations } = setup()
    handshake(proxy, client, toClient)

    const oversizedPreAuth = buildFrame(TEXT, Buffer.alloc(70 * 1024, 0x41), {
      mask: true,
    })
    proxy.onClientChunk(oversizedPreAuth)
    expect(violations.some(v => v.includes('client buffer cap exceeded'))).toBe(true)
  })

  it('rejects unmasked client WebSocket frames immediately (RFC 6455 section 5.1)', () => {
    const { proxy, client, violations } = setup()
    proxy.onClientChunk(buildFrame(TEXT, json(client.hello()), { mask: false }))
    expect(proxy.active).toBe(false)
    expect(violations).toHaveLength(1)
    expect(violations[0]).toContain('invalid or oversized client WS frame')
  })

  it('signals an immediate violation on malformed e2e.hello (low-order X25519 point)', () => {
    const { proxy, violations } = setup()
    proxy.onClientChunk(
      buildFrame(TEXT, json({ type: 'e2e.hello', v: 2, eph: 'A'.repeat(43) }), {
        mask: true,
      }),
    )
    expect(proxy.status.helloRejected).toBe(true)
    expect(violations).toContain('invalid e2e.hello handshake')
  })
})

describe('serve leg compatibility and local attachment staging', () => {
  const serveList = {
    id: 7,
    method: 'session.list',
    params: { profile: 'work', picker: true, limit: 100, scope: 'stored', query: 'needle' },
  }

  it('strips canonical-only fields and maps approval prompt_id on serve leg', () => {
    expect(
      serveCompatibleRequest(
        {
          id: 1,
          method: 'prompt.submit',
          params: {
            session_id: 's1',
            profile: 'default',
            text: 'hi',
            submission_id: 'sub-1',
            attachments: [{ path: '/tmp/a.jpg', mime: 'image/jpeg' }],
          },
        },
        true,
      ),
    ).toEqual({
      id: 1,
      method: 'prompt.submit',
      params: { session_id: 's1', profile: 'default', text: 'hi' },
    })

    expect(
      serveCompatibleRequest(
        {
          id: 11,
          method: 'prompt.submit',
          params: {
            session_id: 's1',
            profile: 'default',
            text: 'plain',
            submission_id: 'sub-2',
            attachments: null,
          },
        },
        true,
      ),
    ).toEqual({
      id: 11,
      method: 'prompt.submit',
      params: { session_id: 's1', profile: 'default', text: 'plain' },
    })

    expect(
      serveCompatibleRequest(
        {
          id: 2,
          method: 'session.interrupt',
          params: { session_id: 's1', profile: 'default', execution_generation: 4 },
        },
        true,
      ),
    ).toEqual({
      id: 2,
      method: 'session.interrupt',
      params: { session_id: 's1', profile: 'default' },
    })

    expect(
      serveCompatibleRequest(
        {
          id: 3,
          method: 'approval.respond',
          params: {
            session_id: 's1',
            profile: 'default',
            execution_generation: 4,
            prompt_id: 'srq-99',
            choice: 'once',
          },
        },
        true,
      ),
    ).toEqual({
      id: 3,
      method: 'approval.respond',
      params: {
        session_id: 's1',
        profile: 'default',
        request_id: 'srq-99',
        choice: 'once',
      },
    })
  })

  test('serve leg strips canonical-only session.list keys while keeping serve schema fields', () => {
    expect(serveCompatibleRequest(serveList, true)).toEqual({
      id: 7,
      method: 'session.list',
      params: { profile: 'work', limit: 100 },
    })
  })

  test('gateway leg keeps the canonical shape untouched', () => {
    expect(serveCompatibleRequest(serveList, false)).toBe(serveList)
  })

  test('non-list methods and frame-less params pass through', () => {
    const ping = { id: 8, method: 'ping', params: {} }
    expect(serveCompatibleRequest(ping, true)).toBe(ping)
    expect(serveCompatibleRequest(null, true)).toBeNull()
    expect(serveCompatibleRequest({ id: 9, method: 'session.list' }, true)).toEqual({
      id: 9,
      method: 'session.list',
    })
  })

  test('proxy forwards the normalized frame so serve-leg picker never reaches upstream bytes', () => {
    const { proxy, client, toClient } = setup({
      normalizeRequest: plain => serveCompatibleRequest(plain, true),
    })
    handshake(proxy, client, toClient)
    proxy.setAuthedProfile('work')
    const out = proxy.onClientChunk(maskedFrame(client.seal(serveList)))
    const upstream = JSON.parse(parseFrames(out).frames[0].payload)
    expect(upstream.params).toEqual({ profile: 'work', limit: 100 })
  })

  it('stageLocalFileAttachment stages sanitized profile-pinned files for canonical gateway sessions', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-attach-'))
    try {
      const dataUrl = `data:application/pdf;base64,${Buffer.from('%PDF-1.4\nhello').toString('base64')}`
      const res = stageLocalFileAttachment({
        dataUrl,
        name: '../my report (1).pdf',
        profile: 'work',
        hermesHome: tmpHome,
      })
      expect(res.attached).toBe(true)
      expect(res.name).toBe('my_report__1_.pdf')
      expect(res.path.startsWith(path.join(tmpHome, 'profiles', 'work', 'attachments'))).toBe(true)
      expect(res.ref_text).toBe(`@file:${res.path}`)
      expect(fs.readFileSync(res.path, 'utf8')).toBe('%PDF-1.4\nhello')

      expect(() =>
        stageLocalFileAttachment({
          dataUrl,
          name: 'bad.pdf',
          profile: '../escape',
          hermesHome: tmpHome,
        }),
      ).toThrow('invalid profile')
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true })
    }
  })

  it('stageLocalFileAttachment prunes expired upload-* files and enforces directory quota', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-quota-'))
    try {
      const attachDir = path.join(tmpHome, 'attachments')
      fs.mkdirSync(attachDir, { recursive: true, mode: 0o700 })
      const stalePath = path.join(attachDir, 'upload-1000-deadbeef-stale.txt')
      fs.writeFileSync(stalePath, 'stale-bytes', { mode: 0o600 })
      const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000)
      fs.utimesSync(stalePath, twoDaysAgo, twoDaysAgo)

      const first = stageLocalFileAttachment({
        dataUrl: `data:text/plain;base64,${Buffer.from('12345678').toString('base64')}`,
        name: 'first.txt',
        hermesHome: tmpHome,
        maxDirBytes: 12,
        maxAgeMs: 24 * 60 * 60 * 1000,
      })
      expect(fs.existsSync(stalePath)).toBe(false)
      expect(fs.existsSync(first.path)).toBe(true)

      const second = stageLocalFileAttachment({
        dataUrl: `data:text/plain;base64,${Buffer.from('abcdefgh').toString('base64')}`,
        name: 'second.txt',
        hermesHome: tmpHome,
        maxDirBytes: 12,
        maxAgeMs: 24 * 60 * 60 * 1000,
      })
      expect(fs.existsSync(first.path)).toBe(false)
      expect(fs.existsSync(second.path)).toBe(true)
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true })
    }
  })
})

describe('profile param shapes', () => {
  function fixture() {
    const { proxy, client, toClient, held, violations } = setup()
    handshake(proxy, client, toClient)
    return { proxy, held, violations, send: obj => proxy.onClientChunk(maskedFrame(client.seal(obj))) }
  }

  for (const beforeAuth of [true, false]) {
    for (const [name, params] of [
      ['missing', undefined],
      ['null', null],
      ['empty', {}],
      ['same', { profile: 'work' }],
    ]) {
      test(`${name} params ${beforeAuth ? 'held before' : 'after'} auth become pinned masked upstream bytes`, () => {
        const f = fixture()
        if (!beforeAuth) f.proxy.setAuthedProfile('work')
        const out = f.send({ id: 1, method: 'session.list', ...(name === 'missing' ? {} : { params }) })
        if (beforeAuth) {
          expect(out.length).toBe(0)
          expect(f.held).toHaveLength(0)
          f.proxy.setAuthedProfile('work')
        }
        const bytes = beforeAuth ? Buffer.concat(f.held) : out
        expect(bytes[1] & 0x80).toBe(0x80)
        expect(JSON.parse(parseFrames(bytes).frames[0].payload).params).toEqual({ profile: 'work' })
        expect(f.violations).toHaveLength(0)
      })
    }

    for (const params of [0, 1, false, 'text', [], [{ profile: 'work' }]]) {
      test(`reject ${JSON.stringify(params)} params ${beforeAuth ? 'before' : 'after'} auth`, () => {
        const f = fixture()
        if (!beforeAuth) f.proxy.setAuthedProfile('work')
        expect(f.send({ id: 1, method: 'session.list', params }).length).toBe(0)
        f.proxy.setAuthedProfile('work')
        expect(f.held).toHaveLength(0)
        expect(f.violations).toHaveLength(1)
      })
    }
  }

  test('profile exemption set matches expected methods', () => {
    expect([...PROFILE_EXEMPT_METHODS].sort()).toEqual([
      'client.capabilities',
      'ping',
      'profiles.list',
    ])
  })
})

describe('profile pinning vs client contract', () => {
  const CONTRACT = path.resolve(
    import.meta.dir,
    '../../mobile/src/core/gateway/protocol.ts',
  )
  const CONSUMED_AT_GATEKEEPER = new Set([
    'push.register',
    'push.unregister',
    'rendezvous.info',
    'preview.fetch',
  ])

  function parseContract(source) {
    const named = new Map()
    for (const m of source.matchAll(
      /(?:export )?interface (\w+Params) \{\n([\s\S]*?)\n\}/g,
    )) {
      named.set(m[1], /\bprofile\b/.test(m[2]))
    }
    const methods = new Map()
    for (const m of source.matchAll(
      /(?:'([a-z_.]+)'|\b([a-z_]+)):\s*\{[^{}]*?params:\s*(?:\{([^{}]*)\}|(\w+Params)|(Record<string,\s*never>))/g,
    )) {
      const name = m[1] ?? m[2]
      let hasProfile
      if (m[3] !== undefined) hasProfile = /\bprofile\b/.test(m[3])
      else if (m[4] !== undefined && named.has(m[4])) hasProfile = named.get(m[4])
      else if (m[5] !== undefined) hasProfile = false
      else throw new Error(`unparsed params type: ${m[4]}`)
      methods.set(name, hasProfile)
    }
    if (methods.size < 20) {
      throw new Error(
        `contract parser found only ${methods.size} methods; protocol.ts shape may have changed`,
      )
    }
    return methods
  }

  test('exempt list exactly matches the methods without a profile field', () => {
    const source = fs.readFileSync(CONTRACT, 'utf8')
    const methods = parseContract(source)

    const problems = []
    for (const [method, hasProfile] of methods) {
      if (CONSUMED_AT_GATEKEEPER.has(method)) continue
      const isExempt = PROFILE_EXEMPT_METHODS.has(method)
      if (isExempt && hasProfile) {
        problems.push(`'${method}' has a profile field but is exempt`)
      }
      if (!isExempt && !hasProfile) {
        problems.push(`'${method}' has no profile field but is not exempt`)
      }
    }
    expect(problems).toEqual([])
  })

  test('ALLOWED_CLIENT_METHODS covers every protocol.ts RpcMethodMap entry and enforces profile on subagent.roster', () => {
    const source = fs.readFileSync(CONTRACT, 'utf8')
    const methods = parseContract(source)
    const missing = [...methods.keys()].filter(m => !ALLOWED_CLIENT_METHODS.has(m))
    expect(missing).toEqual([])

    const { proxy, client, toClient, violations } = setup()
    handshake(proxy, client, toClient)
    proxy.setAuthedProfile('work')

    const forwarded = proxy.onClientChunk(
      buildFrame(
        TEXT,
        json(client.seal({ id: 70, method: 'subagent.roster', params: {} })),
        { mask: true },
      ),
    )
    const [frame] = parseFrames(forwarded).frames
    expect(JSON.parse(frame.payload.toString('utf8'))).toEqual({
      id: 70,
      method: 'subagent.roster',
      params: { profile: 'work' },
    })
    expect(violations).toEqual([])

    const denied = proxy.onClientChunk(
      buildFrame(
        TEXT,
        json(client.seal({ id: 71, method: 'subagent.roster', params: { profile: 'default' } })),
        { mask: true },
      ),
    )
    expect(denied.length).toBe(0)
    expect(violations.length).toBe(1)
  })

  test('unknown and host-admin methods are rejected fail-closed', () => {
    const { proxy, client, toClient, violations } = setup()
    handshake(proxy, client, toClient)
    proxy.setAuthedProfile('work')

    for (const [idx, method] of [
      'brand.new.future.rpc',
      'profiles.describe',
      'profiles.create',
      'shell.exec',
      'cli.exec',
    ].entries()) {
      const out = proxy.onClientChunk(
        buildFrame(
          TEXT,
          json(client.seal({ id: 90 + idx, method, params: { name: 'default' } })),
          { mask: true },
        ),
      )
      expect(out.length).toBe(0)
    }
    expect(violations).toHaveLength(5)
    expect(violations.every(v => v.includes('is not permitted'))).toBe(true)
  })

  test('restricts config.set keys, file.attach host paths, and serve-leg non-default reload.mcp', () => {
    const { proxy, client, toClient, violations } = setup()
    handshake(proxy, client, toClient)
    proxy.setAuthedProfile('work')

    const blocked = [
      { id: 1, method: 'config.set', params: { key: 'api_key', value: 'x' } },
      { id: 2, method: 'file.attach', params: { path: '/etc/passwd' } },
      { id: 3, method: 'file.attach', params: { staged_upload: { profile_home: '/tmp' } } },
    ]
    for (const req of blocked) {
      expect(proxy.onClientChunk(buildFrame(TEXT, json(client.seal(req)), { mask: true })).length).toBe(0)
    }
    expect(violations).toHaveLength(3)

    // Canonical leg allows profile-scoped reload.mcp and injects profile='work'.
    const canonicalReload = proxy.onClientChunk(
      buildFrame(TEXT, json(client.seal({ id: 4, method: 'reload.mcp', params: { confirm: true } })), {
        mask: true,
      }),
    )
    expect(canonicalReload.length).toBeGreaterThan(0)
    expect(JSON.parse(parseFrames(canonicalReload).frames[0].payload.toString()).params).toEqual({
      confirm: true,
      profile: 'work',
    })

    // Legacy serve leg still blocks non-default reload.mcp.
    const serve = setup({ isServeLeg: () => true })
    handshake(serve.proxy, serve.client, serve.toClient)
    serve.proxy.setAuthedProfile('work')
    expect(
      serve.proxy.onClientChunk(
        buildFrame(TEXT, json(serve.client.seal({ id: 4, method: 'reload.mcp', params: { confirm: true } })), {
          mask: true,
        }),
      ).length,
    ).toBe(0)
    expect(serve.violations).toHaveLength(1)

    const allowedConfig = proxy.onClientChunk(
      buildFrame(TEXT, json(client.seal({ id: 5, method: 'config.set', params: { key: 'theme', value: 'dark' } })), {
        mask: true,
      }),
    )
    expect(allowedConfig.length).toBeGreaterThan(0)
  })

  test('injects profile for clarify.lock, approval.received, and session.detach; auth handler throw triggers violation', () => {
    const { proxy, client, toClient } = setup()
    handshake(proxy, client, toClient)
    proxy.setAuthedProfile('work')

    for (const [idx, req] of [
      { id: 21, method: 'clarify.lock', params: { request_id: 'r1', question_id: 'q1', answer: 'yes' } },
      { id: 22, method: 'approval.received', params: { session_id: 's1', request_id: 'r1' } },
      { id: 23, method: 'session.detach', params: { session_id: 's1', subscription_id: 'sub1' } },
    ].entries()) {
      const out = proxy.onClientChunk(buildFrame(TEXT, json(client.seal(req)), { mask: true }))
      expect(out.length).toBeGreaterThan(0)
      const forwarded = JSON.parse(parseFrames(out).frames[0].payload.toString())
      expect(forwarded.id).toBe(21 + idx)
      expect(forwarded.params.profile).toBe('work')
    }

    const auth = setup({
      onAuthToken: () => {
        throw new Error('EACCES')
      },
    })
    handshake(auth.proxy, auth.client, auth.toClient)
    auth.proxy.onClientChunk(
      buildFrame(TEXT, json(auth.client.seal({ type: 'auth.token', token: 'hm_t' })), { mask: true }),
    )
    expect(auth.violations).toContain('auth handler failed')
  })

  test('serve-leg normalizeRequest pins profile before stripping profile from serve-only RPCs', () => {
    const serve = setup({
      isServeLeg: () => true,
      normalizeRequest: req => serveCompatibleRequest(req, true),
    })
    handshake(serve.proxy, serve.client, serve.toClient)
    serve.proxy.setAuthedProfile('work')

    // Cross-profile attempt on approval.received must still be rejected before strip.
    const cross = serve.proxy.onClientChunk(
      buildFrame(
        TEXT,
        json(
          serve.client.seal({
            id: 31,
            method: 'approval.received',
            params: { session_id: 's1', request_id: 'r1', profile: 'other' },
          }),
        ),
        { mask: true },
      ),
    )
    expect(cross.length).toBe(0)
    expect(serve.violations).toHaveLength(1)

    // Matching/omitted profile passes pinning and is stripped for legacy serve leg.
    for (const req of [
      { id: 32, method: 'approval.received', params: { session_id: 's1', request_id: 'r1' } },
      { id: 33, method: 'clarify.lock', params: { request_id: 'r1', question_id: 'q1', answer: 'yes' } },
      { id: 34, method: 'session.detach', params: { session_id: 's1', subscription_id: 'sub1' } },
    ]) {
      const out = serve.proxy.onClientChunk(buildFrame(TEXT, json(serve.client.seal(req)), { mask: true }))
      expect(out.length).toBeGreaterThan(0)
      const forwarded = JSON.parse(parseFrames(out).frames[0].payload.toString())
      expect(forwarded.params.profile).toBeUndefined()
    }
  })

  test('exempt methods pass through without an injected profile', () => {
    const { proxy, client, toClient } = setup()
    handshake(proxy, client, toClient)
    proxy.setAuthedProfile('work')

    const out = proxy.onClientChunk(
      buildFrame(
        TEXT,
        json(client.seal({ id: 98, method: 'client.capabilities', params: { server_requests: true } })),
        { mask: true },
      ),
    )
    const frame = JSON.parse(parseFrames(out).frames[0].payload.toString())
    expect(frame.params).toEqual({ server_requests: true })
  })
})
