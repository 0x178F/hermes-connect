import { describe, expect, test } from 'bun:test'
import crypto from 'node:crypto'

import {
  createTokenVerifier,
  derivePinnedDeviceToken,
  safeEqual,
} from '../lib/tokens.mjs'

const MASTER = 'hm_master'
const DEVICE_A = { deviceId: 'dev_a', devicePublicKey: 'pk_a' }
const DEVICE_B = { deviceId: 'dev_b', devicePublicKey: 'pk_b' }

describe('token derivation', () => {
  test('is deterministic and device specific', () => {
    const a1 = derivePinnedDeviceToken(MASTER, DEVICE_A.deviceId, DEVICE_A.devicePublicKey)
    const a2 = derivePinnedDeviceToken(MASTER, DEVICE_A.deviceId, DEVICE_A.devicePublicKey)
    const b = derivePinnedDeviceToken(MASTER, DEVICE_B.deviceId, DEVICE_B.devicePublicKey)
    expect(a1).toBe(a2)
    expect(a1).not.toBe(b)
    expect(a1.startsWith('hmd_')).toBe(true)
  })

  test('rotating the master token invalidates every derived token', () => {
    const before = derivePinnedDeviceToken(MASTER, DEVICE_A.deviceId, DEVICE_A.devicePublicKey)
    const after = derivePinnedDeviceToken('hm_rotated', DEVICE_A.deviceId, DEVICE_A.devicePublicKey)
    expect(before).not.toBe(after)
  })

  test('scopes the default profile uniformly with default: prefix', () => {
    const token = derivePinnedDeviceToken('master', 'dev_a', 'pk_a', 'default')
    const expected =
      'hmd_' +
      crypto.createHmac('sha256', 'master').update('default:dev_a:pk_a').digest('hex')
    expect(token).toBe(expected)
    expect(derivePinnedDeviceToken('master', 'dev_a', 'pk_a')).toBe(expected)
    expect(derivePinnedDeviceToken('master', 'dev_a', 'pk_a', null)).toBe(expected)
  })

  test('mixes named profiles into the derivation so cross-profile tokens never match', () => {
    const def = derivePinnedDeviceToken('master', 'dev_a', 'pk_a', 'default')
    const work = derivePinnedDeviceToken('master', 'dev_a', 'pk_a', 'work')
    expect(work).not.toBe(def)
    const verifier = createTokenVerifier({
      activeToken: 'master',
      trustedDevices: [
        { deviceId: 'dev_a', devicePublicKey: 'pk_a', profile: 'work' },
      ],
    })
    expect(verifier.isPinnedToken(work)).toBe(true)
    expect(verifier.isPinnedToken(def)).toBe(false)
  })
})

describe('verifier', () => {
  test('accepts a trusted device token', () => {
    const verifier = createTokenVerifier({ activeToken: MASTER, trustedDevices: [DEVICE_A] })
    expect(
      verifier.isPinnedToken(derivePinnedDeviceToken(MASTER, DEVICE_A.deviceId, DEVICE_A.devicePublicKey)),
    ).toBe(true)
  })

  test('rejects the master token and unknown tokens', () => {
    const verifier = createTokenVerifier({ activeToken: MASTER, trustedDevices: [DEVICE_A] })
    expect(verifier.isPinnedToken(MASTER)).toBe(false)
    expect(verifier.isPinnedToken('hmd_deadbeef')).toBe(false)
    expect(verifier.isPinnedToken('')).toBe(false)
  })

  test('a revoked device stops verifying immediately', () => {
    const token = derivePinnedDeviceToken(MASTER, DEVICE_A.deviceId, DEVICE_A.devicePublicKey)
    expect(createTokenVerifier({ activeToken: MASTER, trustedDevices: [DEVICE_A] }).isPinnedToken(token)).toBe(true)
    expect(createTokenVerifier({ activeToken: MASTER, trustedDevices: [] }).isPinnedToken(token)).toBe(false)
  })

  test('findPinnedDevice returns the matching device record in one pass and null otherwise', () => {
    const tokenA = derivePinnedDeviceToken(MASTER, DEVICE_A.deviceId, DEVICE_A.devicePublicKey)
    const tokenB = derivePinnedDeviceToken(MASTER, DEVICE_B.deviceId, DEVICE_B.devicePublicKey)
    const verifier = createTokenVerifier({ activeToken: MASTER, trustedDevices: [DEVICE_A, DEVICE_B] })
    expect(verifier.findPinnedDevice(tokenA)).toEqual(DEVICE_A)
    expect(verifier.findPinnedDevice(tokenB)).toEqual(DEVICE_B)
    expect(verifier.findPinnedDevice('hmd_unknown')).toBeNull()
    expect(verifier.findPinnedDevice('')).toBeNull()
  })
})

describe('safeEqual', () => {
  test('compares without throwing on length mismatch', () => {
    expect(safeEqual('abc', 'abc')).toBe(true)
    expect(safeEqual('abc', 'abd')).toBe(false)
    expect(safeEqual('abc', 'abcdef')).toBe(false)
    expect(safeEqual('', '')).toBe(false)
  })
})
