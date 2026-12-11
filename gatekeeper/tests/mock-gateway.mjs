import crypto from 'node:crypto'
import http from 'node:http'

import { loadOrCreateE2EKeys } from '../lib/e2e-primitives.mjs'
import { popMessage } from '../lib/pop.mjs'
import { writeStateFile } from '../lib/state.mjs'
import { derivePinnedDeviceToken } from '../lib/tokens.mjs'
import { FRAME_OP, buildFrame, parseFrames } from '../lib/ws-frames.mjs'
import { createE2EClient } from './e2e-test-client.mjs'

export function makePopKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  const pubRaw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)
  const privRaw = privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32)
  return {
    publicKey,
    privateKey,
    pubB64: pubRaw.toString('base64url'),
    privB64: privRaw.toString('base64url'),
    sign(sid, token) {
      return crypto
        .sign(null, Buffer.from(popMessage(sid, token)), privateKey)
        .toString('base64url')
    },
  }
}

export function seedPairState(
  statePath,
  { activeToken, profile = 'default', deviceId = `dev-${profile}`, devicePublicKey = `pk-${profile}` },
) {
  const pop = makePopKeyPair()
  const deviceToken = derivePinnedDeviceToken(activeToken, deviceId, devicePublicKey, profile)
  writeStateFile(statePath, {
    pairToken: activeToken,
    trustedDevices: [
      {
        deviceId,
        devicePublicKey,
        name: 'Test Phone',
        profile,
        popKey: pop.pubB64,
        pairedAt: Date.now(),
      },
    ],
  })
  const keys = loadOrCreateE2EKeys(statePath)
  return {
    serverPubKeyRaw: keys.publicKeyRaw,
    serverPubB64: Buffer.from(keys.publicKeyRaw).toString('base64url'),
    deviceToken,
    pop,
    signPop: (sid, token) => pop.sign(sid, token),
  }
}

export function startMockWsUpstream(handler, { subprotocol = null } = {}) {
  const sockets = new Set()
  const server = http.createServer((_req, res) => {
    res.writeHead(404)
    res.end()
  })
  server.on('upgrade', (req, sock) => {
    sockets.add(sock)
    sock.on('close', () => sockets.delete(sock))
    const key = String(req.headers['sec-websocket-key'] ?? '')
    const accept = crypto
      .createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64')
    const protoLine = subprotocol ? `Sec-WebSocket-Protocol: ${subprotocol}\r\n` : ''
    sock.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n` +
        protoLine +
        '\r\n',
    )
    const send = obj => {
      sock.write(buildFrame(FRAME_OP.TEXT, JSON.stringify(obj), { mask: false }))
    }
    let buf = Buffer.alloc(0)
    sock.on('data', chunk => {
      buf = Buffer.concat([buf, chunk])
      const { frames, rest } = parseFrames(buf)
      buf = rest
      for (const f of frames) {
        if (f.opcode !== FRAME_OP.TEXT) continue
        const rpc = JSON.parse(f.payload.toString('utf8'))
        const reply = handler(rpc, send)
        if (reply !== undefined && reply !== null) {
          send(reply)
        }
      }
    })
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        close: () =>
          new Promise(done => {
            for (const s of sockets) s.destroy()
            server.close(() => done())
          }),
      })
    })
  })
}

export async function connectSealedWsClient({ claimPort, serverPubKeyRaw, deviceToken, signPop }) {
  const e2e = createE2EClient(serverPubKeyRaw)
  const ws = new WebSocket(`ws://127.0.0.1:${claimPort}/api/ws`, ['hermes-gateway-v1'])
  const queue = []
  const waiters = []
  const push = msg => {
    if (waiters.length > 0) waiters.shift()(msg)
    else queue.push(msg)
  }
  const nextMsg = () =>
    queue.length > 0
      ? Promise.resolve(queue.shift())
      : new Promise(resolve => waiters.push(resolve))

  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = () => reject(new Error('ws open failed'))
  })

  ws.onmessage = event => {
    const frame = JSON.parse(String(event.data))
    if (frame.type === 'e2e.ready') {
      e2e.complete(frame)
      ws.send(
        JSON.stringify(
          e2e.seal({
            type: 'auth.token',
            token: deviceToken,
            sig: signPop(frame.sid, deviceToken),
          }),
        ),
      )
      return
    }
    push(e2e.open(frame))
  }

  ws.send(JSON.stringify(e2e.hello()))
  const authReply = await nextMsg()
  if (authReply.type !== 'auth.ok') {
    ws.close()
    throw new Error(`expected auth.ok, received ${authReply.type}`)
  }

  let nextId = 1
  return {
    async call(method, params) {
      const id = nextId++
      ws.send(JSON.stringify(e2e.seal({ jsonrpc: '2.0', id, method, params })))
      while (true) {
        const msg = await nextMsg()
        if (msg.id === id) return msg
      }
    },
    close() {
      ws.close()
    },
  }
}

export async function openWatchSseClient({ baseUrl, serverPubKeyRaw }) {
  const e2e = createE2EClient(serverPubKeyRaw)
  const controller = new AbortController()
  const streamRes = await fetch(`${baseUrl}/api/watch/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(e2e.hello()),
    signal: controller.signal,
  })
  const reader = streamRes.body.getReader()
  const decoder = new TextDecoder()
  let sseBuf = ''
  const readEvent = async () => {
    while (true) {
      const idx = sseBuf.indexOf('\n\n')
      if (idx !== -1) {
        const block = sseBuf.slice(0, idx)
        sseBuf = sseBuf.slice(idx + 2)
        for (const line of block.split('\n')) {
          if (line.startsWith('data:')) {
            return JSON.parse(line.slice(5).trim())
          }
        }
        continue
      }
      const { value, done } = await reader.read()
      if (done) throw new Error('watch stream closed early')
      sseBuf += decoder.decode(value, { stream: true })
    }
  }
  const sendFrames = (sid, frames) =>
    fetch(`${baseUrl}/api/watch/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sid, frames }),
    })
  const close = async () => {
    controller.abort()
    await reader.cancel().catch(() => {})
  }
  return { e2e, streamRes, readEvent, sendFrames, close }
}
