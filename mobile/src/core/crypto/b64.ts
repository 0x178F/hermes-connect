// base64url, no padding (RFC 4648 §5).

const TABLE = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const DEC = new Int16Array(128).fill(-1)
for (let i = 0; i < 64; i++) DEC[TABLE.charCodeAt(i)] = i
DEC[43] = 62 // '+'
DEC[47] = 63 // '/'

const B64_CHUNK_CHARS = 16384

export function b64(bytes: Uint8Array): string {
  const len = bytes.length
  if (len === 0) return ''
  const parts: string[] = []
  const chunk = new Array<number>(B64_CHUNK_CHARS)
  let ci = 0
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i]!
    const has1 = i + 1 < len
    const has2 = i + 2 < len
    const b1 = has1 ? bytes[i + 1]! : 0
    const b2 = has2 ? bytes[i + 2]! : 0
    chunk[ci++] = TABLE.charCodeAt(b0 >> 2)
    chunk[ci++] = TABLE.charCodeAt(((b0 & 3) << 4) | (b1 >> 4))
    if (has1) chunk[ci++] = TABLE.charCodeAt((((b1 & 15) << 2) | (b2 >> 6)) & 63)
    if (has2) chunk[ci++] = TABLE.charCodeAt(b2 & 63)
    if (ci >= B64_CHUNK_CHARS - 4) {
      parts.push(String.fromCharCode(...chunk.slice(0, ci)))
      ci = 0
    }
  }
  if (ci > 0) {
    parts.push(String.fromCharCode(...chunk.slice(0, ci)))
  }
  return parts.length === 1 ? parts[0]! : parts.join('')
}

// Lenient on input (accepts base64 and base64url, padded or not).
export const unb64 = (value: string): Uint8Array => {
  const n = value.length
  const maxBytes = ((n + 3) >> 2) * 3
  const out = new Uint8Array(maxBytes)
  let outIdx = 0
  let acc = 0
  let bits = 0
  for (let i = 0; i < n; i++) {
    const c = value.charCodeAt(i)
    const v = c < 128 ? DEC[c]! : -1
    if (v < 0) continue
    acc = (acc << 6) | v
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out[outIdx++] = (acc >> bits) & 255
    }
  }
  return outIdx === maxBytes ? out : out.slice(0, outIdx)
}
