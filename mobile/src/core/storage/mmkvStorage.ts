import Constants, { ExecutionEnvironment } from 'expo-constants'
import * as SecureStore from 'expo-secure-store'
import type { StateStorage } from 'zustand/middleware'

import { b64 } from '@/core/crypto/b64'

let mmkvInstance: MMKVLike | null = null
let mmkvUnlocked = false
let unlockInFlight: Promise<void> | null = null
const memoryFallback = new Map<string, string>()

export function isStorageUnlocked(): boolean {
  return mmkvUnlocked
}

function secureStoreOptions(): SecureStore.SecureStoreOptions | undefined {
  try {
    const mode = (SecureStore as Record<string, unknown>)
      .AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY
    return typeof mode === 'number'
      ? { keychainAccessible: mode as SecureStore.KeychainAccessibilityConstant }
      : undefined
  } catch {
    return undefined
  }
}

function deviceLockStoreOptions(): SecureStore.SecureStoreOptions | undefined {
  try {
    const unlockedOnly = (SecureStore as Record<string, unknown>)
      .WHEN_UNLOCKED_THIS_DEVICE_ONLY
    if (typeof unlockedOnly === 'number') {
      return {
        keychainAccessible:
          unlockedOnly as SecureStore.KeychainAccessibilityConstant,
      }
    }
  } catch {}
  return secureStoreOptions()
}

async function setSecureItem(
  key: string,
  value: string,
  opts: SecureStore.SecureStoreOptions | undefined = secureStoreOptions(),
): Promise<void> {
  if (opts) {
    await SecureStore.setItemAsync(key, value, opts)
  } else {
    await SecureStore.setItemAsync(key, value)
  }
}

interface MMKVLike {
  getString(key: string): string | undefined
  set(key: string, value: string): void
  remove(key: string): boolean
  getAllKeys(): string[]
}

const ENCRYPTED_ID = 'hermes-mobile-state'
const KEY_ENTRY = 'mmkv.encryptionKey'

function mintMmkvKey(): string {
  const ExpoCrypto = require('expo-crypto') as {
    getRandomValues: (buf: Uint8Array) => Uint8Array
  }
  // 24 CSPRNG bytes encode to 32 ASCII base64url bytes (192-bit entropy, exact MMKV AES-256 key size).
  const raw = new Uint8Array(24)
  ExpoCrypto.getRandomValues(raw)
  return b64(raw)
}

/** Unlocks encrypted MMKV storage with the SecureStore key before store rehydration. */
export async function unlockSecureStorage(): Promise<void> {
  if (mmkvUnlocked) return
  if (unlockInFlight) return unlockInFlight

  if (Constants.executionEnvironment === ExecutionEnvironment.StoreClient) {
    mmkvUnlocked = true
    return
  }

  unlockInFlight = (async () => {
    try {
      let key = await SecureStore.getItemAsync(KEY_ENTRY)
      if (!key) {
        key = mintMmkvKey()
        await setSecureItem(KEY_ENTRY, key)
      }
      const { createMMKV } = require('react-native-mmkv') as {
        createMMKV: (config: {
          id: string
          encryptionKey?: string
          encryptionType?: string
        }) => MMKVLike
      }
      const instance = createMMKV({
        id: ENCRYPTED_ID,
        encryptionKey: key,
        encryptionType: 'AES-256',
      })
      instance.getAllKeys()
      // Only seed keys that do not already exist on disk so pre-unlock default
      // snapshots do not overwrite persisted settings or sessions.
      for (const [k, v] of memoryFallback) {
        if (
          k !== DEVICE_LOCK_KEY &&
          !k.startsWith(SERVER_TOKEN_PREFIX) &&
          instance.getString(k) == null
        ) {
          instance.set(k, v)
        }
      }
      mmkvInstance = instance
      mmkvUnlocked = true
    } catch {
      // Leave mmkvUnlocked = false when SecureStore fails (e.g. background
      // wake while locked) so the next foreground attempt retries cleanly.
      mmkvInstance = null
    } finally {
      unlockInFlight = null
    }
  })()

  return unlockInFlight
}

function getMMKV(): MMKVLike | null {
  return mmkvUnlocked ? mmkvInstance : null
}

export const zustandMMKVStorage: StateStorage = {
  getItem: (name: string): string | null => {
    const store = getMMKV()
    if (store) {
      return store.getString(name) ?? null
    }
    const inMemory = memoryFallback.get(name)
    if (inMemory !== undefined) {
      return inMemory
    }
    try {
      return SecureStore.getItem(name) ?? null
    } catch {
      return null
    }
  },
  setItem: (name: string, value: string): void => {
    const store = getMMKV()
    if (store) {
      store.set(name, value)
      return
    }
    memoryFallback.set(name, value)
    if (value.length > 2000) {
      return
    }
    try {
      const opts = secureStoreOptions()
      if (opts) {
        SecureStore.setItem(name, value, opts)
      } else {
        SecureStore.setItem(name, value)
      }
    } catch {}
  },
  removeItem: (name: string): void => {
    const store = getMMKV()
    if (store) {
      store.remove(name)
      return
    }
    memoryFallback.delete(name)
    try {
      void SecureStore.deleteItemAsync(name)
    } catch {}
  },
}

const DEVICE_LOCK_KEY = 'hermes.device.lock_identity'

interface DeviceLockIdentity {
  deviceId: string
  devicePublicKey: string
  /** Raw 32B ed25519 key halves (base64url) for proof-of-possession auth. */
  popPrivateKey: string
  popPublicKey: string
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes)
  const cryptoObj = (
    globalThis as {
      crypto?: { getRandomValues?: (buf: Uint8Array) => Uint8Array }
    }
  ).crypto
  if (cryptoObj?.getRandomValues) {
    cryptoObj.getRandomValues(buf)
  } else {
    const ExpoCrypto = require('expo-crypto') as {
      getRandomValues: (buf: Uint8Array) => Uint8Array
    }
    ExpoCrypto.getRandomValues(buf)
  }
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('')
}

async function generatePopKeyPair(): Promise<{ popPrivateKey: string; popPublicKey: string }> {
  const ExpoCrypto = await import('expo-crypto')
  const priv = new Uint8Array(32)
  ExpoCrypto.getRandomValues(priv)
  const { ed25519 } = await import('@noble/curves/ed25519.js')
  const pub = ed25519.getPublicKey(priv)
  return { popPrivateKey: b64(priv), popPublicKey: b64(pub) }
}

let identityPromise: Promise<DeviceLockIdentity> | null = null

/**
 * Single-flight loader for the device pairing identity and Ed25519 PoP keypair.
 * Prevents concurrent callers on first boot from minting divergent PoP keys.
 */
export function getOrCreateDeviceLockIdentity(): Promise<DeviceLockIdentity> {
  if (!identityPromise) {
    identityPromise = createDeviceLockIdentity().catch(err => {
      identityPromise = null
      throw err
    })
  }
  return identityPromise
}

async function createDeviceLockIdentity(): Promise<DeviceLockIdentity> {
  let raw: string | null = null
  try {
    raw =
      (await SecureStore.getItemAsync(DEVICE_LOCK_KEY)) ??
      memoryFallback.get(DEVICE_LOCK_KEY) ??
      null
  } catch (err) {
    const cached = memoryFallback.get(DEVICE_LOCK_KEY)
    if (!cached) {
      // Do not mint a fresh identity on a transient/locked Keychain read failure,
      // which would overwrite the paired PoP key once the device unlocks.
      throw err
    }
    raw = cached
  }

  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<DeviceLockIdentity>
      if (
        parsed.deviceId &&
        parsed.devicePublicKey &&
        parsed.popPrivateKey &&
        parsed.popPublicKey
      ) {
        return {
          deviceId: parsed.deviceId,
          devicePublicKey: parsed.devicePublicKey,
          popPrivateKey: parsed.popPrivateKey,
          popPublicKey: parsed.popPublicKey,
        }
      }
    } catch {}
  }

  const identity: DeviceLockIdentity = {
    deviceId: `dev_${randomHex(8)}`,
    devicePublicKey: `pk_${randomHex(32)}`,
    ...(await generatePopKeyPair()),
  }
  const serialized = JSON.stringify(identity)
  await setSecureItem(DEVICE_LOCK_KEY, serialized, deviceLockStoreOptions())
  memoryFallback.set(DEVICE_LOCK_KEY, serialized)
  return identity
}

const SERVER_TOKEN_PREFIX = 'server_token_'

function serverTokenKey(url: string): string {
  // SecureStore keys allow only [A-Za-z0-9._-]; encode the normalized URL.
  const canonical = url.trim().replace(/\/+$/, '').toLowerCase()
  return SERVER_TOKEN_PREFIX + b64(new TextEncoder().encode(canonical))
}

// Per-server tokens live in SecureStore only; the settings store persists
// saved servers without tokens so nothing sensitive lands in MMKV.
export async function saveServerToken(
  url: string,
  token: string,
): Promise<boolean> {
  const key = serverTokenKey(url)
  const trimmed = token.trim()
  try {
    if (trimmed) {
      await setSecureItem(key, trimmed)
      memoryFallback.set(key, trimmed)
    } else {
      await SecureStore.deleteItemAsync(key)
      memoryFallback.delete(key)
    }
    return true
  } catch {
    return false
  }
}

export async function loadServerToken(url: string): Promise<string> {
  const key = serverTokenKey(url)
  try {
    const value = await SecureStore.getItemAsync(key)
    return value ?? memoryFallback.get(key) ?? ''
  } catch (err) {
    const fallback = memoryFallback.get(key)
    if (fallback !== undefined) return fallback
    throw err
  }
}

export async function deleteServerToken(url: string): Promise<void> {
  const key = serverTokenKey(url)
  memoryFallback.delete(key)
  try {
    await SecureStore.deleteItemAsync(key)
  } catch {}
}
