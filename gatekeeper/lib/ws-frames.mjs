import crypto from 'node:crypto'
// Minimal WebSocket frame parse/serialize used by the E2E proxy.
// Only what the gatekeeper needs: text/binary/close/ping/pong, masking.

const OP_TEXT = 0x1
const OP_BINARY = 0x2
const OP_CLOSE = 0x8
const OP_PING = 0x9
const OP_PONG = 0xa

export { OP_PING, OP_PONG, OP_BINARY }

/** Hard cap on a single frame's declared payload (DoS guard). */
const MAX_WS_PAYLOAD = 1024 * 1024

function readFrameHeader(buf, { maxPayload = MAX_WS_PAYLOAD, requireMasked = false } = {}) {
  if (buf.length < 2) return { status: 'incomplete', minBytes: 2 }
  const b0 = buf[0]
  const b1 = buf[1]
  const fin = (b0 & 0x80) !== 0
  const opcode = b0 & 0x0f
  const rsvBits = (b0 & 0x70) !== 0
  const masked = (b1 & 0x80) !== 0
  if (requireMasked && !masked) {
    return { status: 'error', message: 'unmasked client frame' }
  }
  // RFC 6455 §5.5: control frames (opcode >= 0x8) must be <= 125 bytes,
  // unfragmented, and RSV bits are only valid after negotiated extensions
  // (we negotiate none). Reject instead of echoing/forwarding them.
  if (opcode >= 0x8) {
    if (rsvBits || !fin) {
      return { status: 'error', message: 'invalid control frame: RSV bits or fragmentation' }
    }
    if (opcode > 0xa) {
      return { status: 'error', message: `reserved control opcode 0x${opcode.toString(16)}` }
    }
    if ((b1 & 0x7f) > 125) {
      return { status: 'error', message: 'control frame payload exceeds 125 bytes' }
    }
  } else if (rsvBits) {
    return { status: 'error', message: 'RSV bits set without negotiated extension' }
  }
  let len = b1 & 0x7f
  let offset = 2
  if (len === 126) {
    if (buf.length < 4) return { status: 'incomplete', minBytes: 4 }
    len = buf.readUInt16BE(2)
    offset = 4
  } else if (len === 127) {
    if (buf.length < 10) return { status: 'incomplete', minBytes: 10 }
    const hi = buf.readUInt32BE(2)
    if ((hi & 0x80000000) !== 0) {
      return { status: 'error', message: 'invalid 64-bit frame length' }
    }
    const lo = buf.readUInt32BE(6)
    len = hi * 4294967296 + lo
    if (!Number.isSafeInteger(len)) {
      return { status: 'error', message: 'frame length exceeds safe integer range' }
    }
    offset = 10
  }
  if (len > maxPayload) {
    return { status: 'error', message: `frame payload ${len} exceeds limit ${maxPayload}` }
  }
  return { status: 'ok', fin, opcode, masked, len, offset }
}

/**
 * Peeks the first frame header in `buf` and returns the minimum byte count
 * required before at least one frame can be parsed (or 0 when the header
 * itself is malformed/oversized and `parseFrames` should throw immediately).
 */
export function peekFrameMinBytes(
  buf,
  opts = {},
) {
  const hdr = readFrameHeader(buf, opts)
  if (hdr.status === 'incomplete') return hdr.minBytes
  if (hdr.status === 'error') return 0
  return hdr.offset + (hdr.masked ? 4 : 0) + hdr.len
}

export function parseFrames(
  buffer,
  opts = {},
) {
  const frames = []
  let buf = buffer
  while (buf.length >= 2) {
    const hdr = readFrameHeader(buf, opts)
    if (hdr.status === 'incomplete') break
    if (hdr.status === 'error') throw new Error(hdr.message)
    let { offset } = hdr
    let maskKey = null
    if (hdr.masked) {
      if (buf.length < offset + 4) break
      maskKey = buf.subarray(offset, offset + 4)
      offset += 4
    }
    if (buf.length < offset + hdr.len) break
    let payload = Buffer.from(buf.subarray(offset, offset + hdr.len))
    if (maskKey) {
      for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4]
    }
    frames.push({ fin: hdr.fin, opcode: hdr.opcode, payload })
    buf = buf.subarray(offset + hdr.len)
  }
  return { frames, rest: buf }
}

export function buildFrame(opcode, payload, { mask }) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const len = body.length
  let header
  if (len < 126) {
    header = Buffer.alloc(2)
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 127
    header.writeUInt32BE(Math.floor(len / 4294967296), 2)
    header.writeUInt32BE(len % 4294967296, 6)
  }
  header[0] = 0x80 | (opcode & 0x0f)
  if (!mask) return Buffer.concat([header, body])
  header[1] |= 0x80
  // Generate a fresh random masking key per frame (RFC 6455 §5.3).
  const key = crypto.randomBytes(4)
  const masked = Buffer.alloc(body.length)
  for (let i = 0; i < body.length; i++) masked[i] = body[i] ^ key[i % 4]
  return Buffer.concat([header, key, masked])
}

export const FRAME_OP = { TEXT: OP_TEXT, BINARY: OP_BINARY, CLOSE: OP_CLOSE }
