import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import crypto from 'node:crypto'
import { createOneTimeClaimServer } from '../lib/server.mjs'
import { loadOrCreateE2EKeys } from '../lib/e2e-primitives.mjs'
import { createE2EClient } from './e2e-test-client.mjs'
import { popMessage } from '../lib/pop.mjs'
import { derivePinnedDeviceToken } from '../lib/tokens.mjs'
import { writeStateFile } from '../lib/state.mjs'
import { buildFrame, parseFrames, FRAME_OP } from '../lib/ws-frames.mjs'
export const wait = ms => new Promise(r => setTimeout(r, ms))
export async function until(check, message, timeout = 3000) {
  const end = Date.now() + timeout
  while (Date.now() < end) { if (check()) return; await wait(5) }
  throw new Error(message)
}
function frameSink(frames) {
  let buffer = Buffer.alloc(0)
  return chunk => {
    buffer = Buffer.concat([buffer, chunk])
    while (buffer.length >= 2) {
      const masked = !!(buffer[1] & 128), size = buffer[1] & 127
      const header = size === 127 ? 10 : size === 126 ? 4 : 2
      if (buffer.length < header) return
      const length = size === 127 ? Number(buffer.readBigUInt64BE(2)) : size === 126 ? buffer.readUInt16BE(2) : size
      const total = header + (masked ? 4 : 0) + length
      if (buffer.length < total) return
      const bytes = Buffer.from(buffer.subarray(0, total))
      const frame = parseFrames(bytes).frames[0]
      frames.push({ ...frame, masked, bytes })
      buffer = buffer.subarray(total)
    }
  }
}
export async function recorder({ holdHandshake = false } = {}) {
  const upgrades = [], sockets = new Set()
  const server = http.createServer((req, res) => {
    res.end('<script>window.__HERMES_SESSION_TOKEN__ = "upstream";</script>')
  })
  server.on('upgrade', (req, socket, head) => {
    const leg = { req, socket, frames: [], closed: false }
    upgrades.push(leg); sockets.add(socket)
    socket.on('error', () => {})
    socket.on('end', () => { leg.ended = true; socket.end() })
    socket.on('close', () => { leg.closed = true; sockets.delete(socket) })
    const collect = frameSink(leg.frames)
    socket.on('data', collect)
    if (head.length) collect(head)
    leg.accept = () => {
      const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
    }
    if (!holdHandshake) leg.accept()
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  return { port: server.address().port, upgrades, close: async () => { for (const s of sockets) s.destroy(); await new Promise(r => server.close(r)) } }
}
export async function relay({ gatewayUpstream, holdHandshake = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-relay-')), phones = []
  const statePath = path.join(dir, 'state.json')
  const popKeys = crypto.generateKeyPairSync('ed25519')
  const popKey = popKeys.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64url')
  writeStateFile(statePath, { pairToken: 'master', trustedDevices: [{ deviceId: 'phone', devicePublicKey: 'pk', profile: 'work', popKey }] })
  const upstream = await recorder({ holdHandshake })
  const lockDir = path.join(dir, 'locks')
  fs.mkdirSync(lockDir, { recursive: true })
  const upstreamFp = crypto.createHash('sha256').update('upstream', 'utf8').digest('hex').slice(0, 16)
  fs.writeFileSync(
    path.join(lockDir, 'host-serve.json'),
    JSON.stringify({ port: upstream.port, pid: process.pid, tokenFingerprint: upstreamFp }),
  )
  fs.writeFileSync(path.join(lockDir, 'host-serve.token'), 'upstream')
  const prevLockDir = process.env.HERMES_GATEWAY_LOCK_DIR
  process.env.HERMES_GATEWAY_LOCK_DIR = lockDir
  const gate = await createOneTimeClaimServer({ activeToken: 'master', targetPort: upstream.port, statePath, listenHost: '127.0.0.1', gatewayUpstream })
  const token = derivePinnedDeviceToken('master', 'phone', 'pk', 'work')
  async function phone() {
    const socket = net.connect(gate.claimPort, '127.0.0.1'), frames = []
    const p = { socket, frames, closed: false, client: createE2EClient(loadOrCreateE2EKeys(statePath).publicKeyRaw) }
    phones.push(p); socket.on('error', () => {}); socket.on('close', () => { p.closed = true })
    let buffer = Buffer.alloc(0), upgraded = false
    const collect = frameSink(frames)
    socket.on('data', chunk => {
      if (upgraded) return collect(chunk)
      buffer = Buffer.concat([buffer, chunk])
      const sep = buffer.indexOf('\r\n\r\n')
      if (sep < 0) return
      upgraded = true; collect(buffer.subarray(sep + 4)); buffer = Buffer.alloc(0)
    })
    socket.write(`GET /api/ws HTTP/1.1\r\nHost: 127.0.0.1:${gate.claimPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: hermes-gateway-v1\r\n\r\n`)
    await until(() => upgraded, 'no upgrade')
    p.raw = obj => socket.write(buildFrame(FRAME_OP.TEXT, JSON.stringify(obj), { mask: true }))
    p.send = obj => p.raw(p.client.seal(obj))
    p.raw(p.client.hello())
    await until(() => frames.length, 'no e2e ready')
    const ready = JSON.parse(frames.shift().payload)
    p.client.complete(ready)
    const signAuth = () =>
      crypto.sign(null, Buffer.from(popMessage(ready.sid, token)), popKeys.privateKey).toString('base64url')
    p.authenticate = () => p.send({ type: 'auth.token', token, sig: signAuth() })
    p.plain = () => frames.filter(f => f.opcode === FRAME_OP.TEXT).map(f => p.client.open(JSON.parse(f.payload)))
    p.authed = async () => { p.authenticate(); await until(() => p.plain().some(m => m.type === 'auth.ok'), 'no auth.ok') }
    return p
  }
  return { gate, upstream, phone, statePath, close: async () => {
    if (prevLockDir === undefined) delete process.env.HERMES_GATEWAY_LOCK_DIR
    else process.env.HERMES_GATEWAY_LOCK_DIR = prevLockDir
    for (const p of phones) p.socket.destroy()
    await wait(10)
    await upstream.close(); await gate.close()
    fs.rmSync(dir, { recursive: true, force: true })
  } }
}
