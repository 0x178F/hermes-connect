import { beforeEach, describe, expect, it, vi } from 'vitest'

// vitest injects a CommonJS `require` into every transformed module (with a
// shared, process-global require cache); declare just the surface this test
// needs so it typechecks without @types/node.
declare const require: {
  resolve(id: string): string
  cache: Record<string, { exports: unknown }>
}

// react-native-mmkv and expo-crypto are loaded via CJS require(), so pre-seed
// require.cache with fakes to test the real mmkvStorage module.

const KEY_ENTRY = 'mmkv.encryptionKey'
const MINTED_KEY = 'BRAbJjE8R1JdaHN-iZSfqrXAy9bh7PcC'
const ENCRYPTED_ID = 'hermes-mobile-state'

interface FakeStore {
  boundKey: string | null
  data: Map<string, string>
}

const fake = vi.hoisted(() => {
  const disk = new Map<string, string>()
  const fail = { getItem: false, setItem: false, getItemAsync: false }
  const secure = {
    disk,
    fail,
    getItem: vi.fn((key: string): string | null => {
      if (fail.getItem) throw new Error('SecureStore unavailable')
      return disk.get(key) ?? null
    }),
    setItem: vi.fn((key: string, value: string): void => {
      if (fail.setItem) throw new Error('SecureStore write failed')
      disk.set(key, value)
    }),
    getItemAsync: vi.fn(async (key: string): Promise<string | null> => {
      if (fail.getItemAsync) throw new Error('SecureStore unavailable')
      return disk.get(key) ?? null
    }),
    setItemAsync: vi.fn(async (key: string, value: string): Promise<void> => {
      disk.set(key, value)
    }),
    deleteItemAsync: vi.fn(async (key: string): Promise<void> => {
      disk.delete(key)
    }),
  }

  const stores: Record<string, FakeStore> = {}
  const createCalls: Array<{ id: string; encryptionKey?: string }> = []

  function instanceFor(store: FakeStore) {
    return {
      set: (k: string, v: string) => void store.data.set(k, v),
      getString: (k: string): string | null => store.data.get(k) ?? null,
      remove: (k: string) => void store.data.delete(k),
      delete: (k: string) => void store.data.delete(k),
      getAllKeys: (): string[] => [...store.data.keys()],
      contains: (k: string): boolean => store.data.has(k),
      clearAll: (): void => void store.data.clear(),
      encrypt: (nextKey: string): void => {
        store.boundKey = nextKey
      },
    }
  }

  /** An MMKV opened with the wrong key throws on every read/keys call. */
  function brokenInstance() {
    const boom = () => {
      throw new Error('mmkv: decryption failed (wrong encryption key?)')
    }
    return { set: boom, getString: boom, remove: boom, delete: boom, getAllKeys: boom, contains: boom, clearAll: boom }
  }

  const mmkv = {
    stores,
    createCalls,
    createMMKV: (config: { id: string; encryptionKey?: string; encryptionType?: string }) => {
      createCalls.push({
        id: config.id,
        ...(config.encryptionKey !== undefined ? { encryptionKey: config.encryptionKey } : {}),
      })
      const existing = stores[config.id]
      if (existing) {
        const keyMismatch =
          config.encryptionKey !== undefined &&
          existing.boundKey !== null &&
          config.encryptionKey !== existing.boundKey
        return keyMismatch ? brokenInstance() : instanceFor(existing)
      }
      const store: FakeStore = { boundKey: config.encryptionKey ?? null, data: new Map() }
      stores[config.id] = store
      return instanceFor(store)
    },
  }

  return {
    secure,
    mmkv,
    reset() {
      disk.clear()
      fail.getItem = false
      fail.setItem = false
      fail.getItemAsync = false
      for (const fn of [secure.getItem, secure.setItem, secure.getItemAsync, secure.setItemAsync, secure.deleteItemAsync]) {
        fn.mockClear()
      }
      for (const id of Object.keys(stores)) delete stores[id]
      createCalls.length = 0
      constants.executionEnvironment = 'default'
    },
  }
})

const constants = vi.hoisted(() => ({ executionEnvironment: 'default' }))

vi.mock('expo-secure-store', () => ({
  getItem: fake.secure.getItem,
  setItem: fake.secure.setItem,
  getItemAsync: fake.secure.getItemAsync,
  setItemAsync: fake.secure.setItemAsync,
  deleteItemAsync: fake.secure.deleteItemAsync,
}))
vi.mock('expo-constants', () => ({
  default: { get executionEnvironment() { return constants.executionEnvironment } },
  ExecutionEnvironment: { StoreClient: 'storeClient' },
}))

/**
 * The module reaches react-native-mmkv / expo-crypto through CommonJS
 * require() calls that vi.mock cannot intercept; Node's require.cache is
 * shared per process, so pre-seeding the resolved paths hands the module
 * our fakes while it executes its real code.
 */
function seedNodeRequire(id: string, exports: unknown): void {
  const resolved = require.resolve(id)
  require.cache[resolved] = { exports }
}

type MmkvStorageModule = typeof import('../src/core/storage/mmkvStorage')
let mod: MmkvStorageModule

beforeEach(async () => {
  fake.reset()
  seedNodeRequire('react-native-mmkv', { createMMKV: fake.mmkv.createMMKV })
  seedNodeRequire('expo-crypto', {
    getRandomValues: (buf: Uint8Array) => {
      for (let i = 0; i < buf.length; i++) buf[i] = (i * 11 + 5) & 0xff
      return buf
    },
  })
  vi.resetModules() // fresh module-level state (mmkvInstance / mmkvUnlocked / memoryFallback)
  mod = await import('../src/core/storage/mmkvStorage')
})

describe('unlockSecureStorage contract', () => {
  it('routes persistence to the AES-encrypted MMKV instance and is idempotent', async () => {
    fake.secure.disk.set(KEY_ENTRY, 'key-one')
    fake.mmkv.stores[ENCRYPTED_ID] = { boundKey: 'key-one', data: new Map([['persisted', 'old']]) }

    await mod.unlockSecureStorage()

    expect(fake.mmkv.createCalls).toEqual([{ id: ENCRYPTED_ID, encryptionKey: 'key-one' }])
    await mod.unlockSecureStorage()
    expect(fake.mmkv.createCalls).toHaveLength(1)

    mod.zustandMMKVStorage.setItem('chat', 'state-1')
    expect(fake.mmkv.stores[ENCRYPTED_ID]!.data.get('chat')).toBe('state-1')
    expect(mod.zustandMMKVStorage.getItem('chat')).toBe('state-1')
    expect(fake.secure.setItem).not.toHaveBeenCalled()

    mod.zustandMMKVStorage.removeItem('chat')
    expect(mod.zustandMMKVStorage.getItem('chat')).toBeNull()
    expect(fake.mmkv.stores[ENCRYPTED_ID]!.data.has('chat')).toBe(false)
  })

  it('mints and persists a fresh key when none is stored', async () => {
    await mod.unlockSecureStorage()

    expect(fake.secure.setItemAsync).toHaveBeenCalledWith(KEY_ENTRY, MINTED_KEY)
    expect(fake.mmkv.createCalls).toContainEqual({
      id: ENCRYPTED_ID,
      encryptionKey: MINTED_KEY,
    })
  })

  it('wrong encryption key triggers a controlled reset instead of crashing', async () => {
    // The encrypted store exists from a previous install bound to another
    // key (restored backup / rotated key): opening it with the new key
    // throws from every read.
    fake.mmkv.stores[ENCRYPTED_ID] = { boundKey: 'key-old', data: new Map([['chat', 'old-state']]) }
    fake.secure.disk.set(KEY_ENTRY, 'key-new')

    // Wrong-key failure resets cleanly instead of throwing.
    await expect(mod.unlockSecureStorage()).resolves.toBeUndefined()
    expect(fake.mmkv.createCalls).toContainEqual({ id: ENCRYPTED_ID, encryptionKey: 'key-new' })

    // Storage degrades to the SecureStore/memory fallback for subsequent writes.
    mod.zustandMMKVStorage.setItem('k', 'v')
    expect(mod.zustandMMKVStorage.getItem('k')).toBe('v')
    expect(fake.secure.setItem).toHaveBeenCalledWith('k', 'v')
  })

  it('Expo Go (StoreClient) never touches native MMKV', async () => {
    constants.executionEnvironment = 'storeClient'
    fake.secure.disk.set(KEY_ENTRY, 'key-one')

    await mod.unlockSecureStorage()

    expect(fake.mmkv.createCalls).toHaveLength(0)
    expect(fake.secure.getItemAsync).not.toHaveBeenCalled()
    mod.zustandMMKVStorage.setItem('k', 'v')
    expect(mod.zustandMMKVStorage.getItem('k')).toBe('v')
  })

  it('mints an exact 32-byte ASCII base64url key when expo-crypto getRandomValues is available', async () => {
    seedNodeRequire('expo-crypto', {
      getRandomValues: (buf: Uint8Array) => {
        for (let i = 0; i < buf.length; i++) buf[i] = (i * 7 + 13) & 0xff
        return buf
      },
    })
    vi.resetModules()
    const freshMod = await import('../src/core/storage/mmkvStorage')
    await freshMod.unlockSecureStorage()

    const savedKey = fake.secure.disk.get(KEY_ENTRY)
    expect(savedKey).toBeDefined()
    expect(savedKey!.length).toBe(32)
    expect(savedKey).toMatch(/^[A-Za-z0-9_-]{32}$/)
  })
})

describe('fallback degradation contract', () => {
  it('SecureStore read/write failures degrade to the in-memory fallback', async () => {
    fake.secure.fail.getItemAsync = true
    await mod.unlockSecureStorage()

    mod.zustandMMKVStorage.setItem('a', '1')
    expect(mod.zustandMMKVStorage.getItem('a')).toBe('1')

    fake.secure.fail.getItem = true
    expect(mod.zustandMMKVStorage.getItem('a')).toBe('1')

    fake.secure.fail.setItem = true
    mod.zustandMMKVStorage.setItem('b', '2')
    expect(mod.zustandMMKVStorage.getItem('b')).toBe('2')
  })

  it('values over 2000 chars are never written to SecureStore', async () => {
    const big = 'x'.repeat(2001)
    mod.zustandMMKVStorage.setItem('big', big)
    expect(fake.secure.setItem).not.toHaveBeenCalled()
    // Value remains readable from the in-memory fallback.
    expect(mod.zustandMMKVStorage.getItem('big')).toBe(big)

    const edge = 'y'.repeat(2000) // exactly at the cap: still allowed
    mod.zustandMMKVStorage.setItem('edge', edge)
    expect(fake.secure.setItem).toHaveBeenCalledWith('edge', edge)
    const tiny = 'z'.repeat(10)
    mod.zustandMMKVStorage.setItem('tiny', tiny)
    expect(fake.secure.setItem).toHaveBeenCalledWith('tiny', tiny)
  })

  it('recovers from a locked-device background wake on the next foreground unlock', async () => {
    fake.secure.fail.getItemAsync = true
    await mod.unlockSecureStorage()
    expect(mod.isStorageUnlocked()).toBe(false)

    const largeSnapshot = 's'.repeat(2500)
    mod.zustandMMKVStorage.setItem('chat-snapshot', largeSnapshot)
    expect(mod.zustandMMKVStorage.getItem('chat-snapshot')).toBe(largeSnapshot)

    fake.secure.fail.getItemAsync = false
    await mod.unlockSecureStorage()
    expect(mod.isStorageUnlocked()).toBe(true)
    expect(fake.mmkv.stores[ENCRYPTED_ID]!.data.get('chat-snapshot')).toBe(
      largeSnapshot,
    )
  })
})
