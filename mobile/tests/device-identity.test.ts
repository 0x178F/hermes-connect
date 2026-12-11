import { beforeEach, describe, expect, it, vi } from 'vitest'

const secureStore = new Map<string, string>()
const writtenKeys: string[] = []
const writtenOptions: Array<{ key: string; opts: unknown }> = []
let failGetItemAsync = false

vi.mock('expo-constants', () => ({
  default: { executionEnvironment: 'standalone' },
  ExecutionEnvironment: { StoreClient: 'storeClient' },
}))

vi.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 3,
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 5,
  getItemAsync: async (key: string) => {
    if (failGetItemAsync) throw new Error('Keychain locked')
    return secureStore.get(key) ?? null
  },
  setItemAsync: async (key: string, value: string, opts?: unknown) => {
    writtenKeys.push(key)
    writtenOptions.push({ key, opts })
    secureStore.set(key, value)
  },
  deleteItemAsync: async (key: string) => {
    secureStore.delete(key)
  },
}))

vi.mock('expo-crypto', () => ({
  getRandomValues: (buf: Uint8Array) => {
    const { webcrypto } = require('node:crypto')
    return webcrypto.getRandomValues(buf)
  },
}))

vi.mock('react-native-mmkv', () => {
  throw new Error('mmkv unavailable in tests')
})

const importStorage = async () => {
  vi.resetModules()
  secureStore.clear()
  writtenKeys.length = 0
  writtenOptions.length = 0
  failGetItemAsync = false
  return import('@/core/storage/mmkvStorage')
}

describe('device lock identity', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('is born with PoP keys on a fresh install', async () => {
    const { getOrCreateDeviceLockIdentity } = await importStorage()
    const identity = await getOrCreateDeviceLockIdentity()
    expect(identity.deviceId).toMatch(/^dev_[0-9a-f]{16}$/)
    expect(identity.popPrivateKey).toBeTruthy()
    expect(identity.popPublicKey).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it('mints exactly one PoP key when callers race on a fresh install', async () => {
    const { getOrCreateDeviceLockIdentity } = await importStorage()
    const [a, b] = await Promise.all([
      getOrCreateDeviceLockIdentity(),
      getOrCreateDeviceLockIdentity(),
    ])
    expect(a.popPublicKey).toBe(b.popPublicKey)
    expect(a.deviceId).toBe(b.deviceId)
  })

  it('persists PoP identity under WHEN_UNLOCKED_THIS_DEVICE_ONLY and never overwrites it when locked', async () => {
    const { getOrCreateDeviceLockIdentity } = await importStorage()
    const created = await getOrCreateDeviceLockIdentity()
    expect(writtenOptions[0]).toEqual({
      key: 'hermes.device.lock_identity',
      opts: { keychainAccessible: 5 },
    })

    vi.resetModules()
    writtenKeys.length = 0
    failGetItemAsync = true
    const lockedMod = await import('@/core/storage/mmkvStorage')
    await expect(lockedMod.getOrCreateDeviceLockIdentity()).rejects.toThrow(
      'Keychain locked',
    )
    expect(writtenKeys).toHaveLength(0)

    failGetItemAsync = false
    const recovered = await lockedMod.getOrCreateDeviceLockIdentity()
    expect(recovered.deviceId).toBe(created.deviceId)
    expect(recovered.popPublicKey).toBe(created.popPublicKey)
  })
})

describe('per-server token keys', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('uses only SecureStore-legal characters and round-trips', async () => {
    const { saveServerToken, loadServerToken } = await importStorage()
    const url = 'https://primary.trycloudflare.com'
    await saveServerToken(url, 'hmd_testtoken')
    for (const key of writtenKeys) {
      expect(key).toMatch(/^[A-Za-z0-9._-]+$/)
    }
    expect(writtenKeys).toHaveLength(1)
    const { b64 } = await import('@/core/crypto/b64')
    expect(writtenKeys[0]).toBe(
      'server_token_' + b64(new TextEncoder().encode(url)),
    )
    await expect(loadServerToken(url)).resolves.toBe('hmd_testtoken')
  })

  it('clears the entry instead of storing whitespace', async () => {
    const { saveServerToken, loadServerToken } = await importStorage()
    const url = 'https://a.trycloudflare.com'
    await saveServerToken(url, 'srv-tok')
    await saveServerToken(url, '   ')
    expect(await loadServerToken(url)).toBe('')
  })

  it('deleteServerToken removes the cached token', async () => {
    const { saveServerToken, loadServerToken, deleteServerToken } =
      await importStorage()
    const url = 'https://a.trycloudflare.com'
    await saveServerToken(url, 'srv-tok')
    await deleteServerToken(url)
    expect(await loadServerToken(url)).toBe('')
  })

  it('returns empty string for a never-seen url without throwing', async () => {
    const { loadServerToken } = await importStorage()
    expect(await loadServerToken('https://b.trycloudflare.com')).toBe('')
  })
})

describe('PoP signer', () => {
  it('signs canonical PoP messages with stored base64url private keys', async () => {
    const { ed25519 } = await import('@noble/curves/ed25519.js')
    const { b64, unb64 } = await import('@/core/crypto/b64')
    const { createEd25519PopSigner } = await import('@/core/gateway/e2e')

    const priv = new Uint8Array(32).map((_, i) => (i * 7 + 3) & 0xff)
    const stored = b64(priv)
    expect(stored).not.toContain('=')

    const signer = createEd25519PopSigner(stored)
    const message = 'hermes-pop-v1:session123:hmd_token'
    const sigB64 = await signer(message)
    expect(sigB64).toBeTruthy()
    const pub = ed25519.getPublicKey(priv)

    expect(
      ed25519.verify(unb64(sigB64!), new TextEncoder().encode(message), pub),
    ).toBe(true)
    expect(
      ed25519.verify(
        unb64(sigB64!),
        new TextEncoder().encode(`${message}X`),
        pub,
      ),
    ).toBe(false)
  })
})
