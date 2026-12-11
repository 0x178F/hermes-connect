import { describe, expect, test } from 'bun:test'
import crypto from 'node:crypto'

import { popMessage, verifyDevicePop } from '../lib/pop.mjs'

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)
const POP_KEY = rawPub.toString('base64url')
const MESSAGE = popMessage('sid-123', 'hmd_token')

const sign = msg => crypto.sign(null, Buffer.from(msg), privateKey)

describe('pop canonical encoding', () => {
  test('accepts canonical base64url for key and signature', () => {
    const sig = sign(MESSAGE).toString('base64url')
    expect(verifyDevicePop(POP_KEY, MESSAGE, sig)).toBe(true)
  })

  test('rejects non-canonical encodings (+/= or padding)', () => {
    const sig = sign(MESSAGE)
    const padded = sig.toString('base64')
    if (/[+/=]/.test(padded)) {
      expect(verifyDevicePop(POP_KEY, MESSAGE, padded)).toBe(false)
    }
    expect(verifyDevicePop(POP_KEY, MESSAGE, sig.toString('base64url') + '=')).toBe(false)
    expect(verifyDevicePop(POP_KEY, MESSAGE, 'ab+cd')).toBe(false)
    expect(verifyDevicePop(POP_KEY, MESSAGE, 'ab/cd')).toBe(false)
  })

  test('rejects garbage and wrong lengths', () => {
    expect(verifyDevicePop(POP_KEY, MESSAGE, 'not base64!')).toBe(false)
    expect(verifyDevicePop(POP_KEY, MESSAGE, 'AAAA')).toBe(false)
    expect(verifyDevicePop('short', MESSAGE, sign(MESSAGE).toString('base64url'))).toBe(false)
  })
})
