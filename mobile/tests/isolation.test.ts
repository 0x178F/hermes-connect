import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  NativeModules: {},
}))
vi.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en' }],
}))
vi.mock('expo-constants', () => ({
  default: { executionEnvironment: 'standalone' },
  ExecutionEnvironment: { StoreClient: 'storeClient' },
}))
vi.mock('expo-secure-store', () => ({
  getItemAsync: async () => null,
  setItemAsync: async () => {},
  deleteItemAsync: async () => {},
  getItem: () => null,
  setItem: () => {},
}))
vi.mock('react-native-mmkv', () => {
  throw new Error('mmkv unavailable in tests')
})

import { b64 } from '@/core/crypto/b64'
import { serverKeyFingerprint } from '@/core/gateway/e2e'
import { verifyTunnelPushFresh } from '@/core/gateway/tunnelRecovery'
import {
  clearTranscriptCache,
  getSessionCache,
  putSessionCache,
  setTranscriptCacheScope,
} from '@/core/storage/transcriptCache'
import { useSettingsStore } from '@/store/useSettingsStore'

function signTunnel(url: string, at: number, secret: string): string {
  const enc = new TextEncoder()
  return b64(hmac(sha256, enc.encode(secret), enc.encode(`${url}|${at}`)))
}

describe('multi-server isolation', () => {
  afterEach(() => {
    setTranscriptCacheScope('', 'default')
    clearTranscriptCache()
  })

  it('rejects far-future tunnel timestamps to prevent 24h watermark pinning', () => {
    const url = 'https://sample-host.trycloudflare.com'
    const secret = 'shared-rdv-secret'
    const farFuture = Date.now() + 10 * 60 * 1000
    const nearFuture = Date.now() + 2 * 60 * 1000

    expect(
      verifyTunnelPushFresh(url, signTunnel(url, farFuture, secret), farFuture, secret),
    ).toBe(false)
    expect(
      verifyTunnelPushFresh(url, signTunnel(url, nearFuture, secret), nearFuture, secret),
    ).toBe(true)
  })

  it('scopes transcriptCache entries by serverPublicKey and profile', () => {
    const keyA = b64(new Uint8Array(32).fill(1))
    const keyB = b64(new Uint8Array(32).fill(2))

    setTranscriptCacheScope(keyA, 'default')
    putSessionCache('shared-sid', 'Server A Chat', [
      { id: 'u1', role: 'user', text: 'from server A', timestamp: 1 },
    ])

    setTranscriptCacheScope(keyB, 'default')
    expect(getSessionCache('shared-sid')).toBeNull()
    putSessionCache('shared-sid', 'Server B Chat', [
      { id: 'u2', role: 'user', text: 'from server B', timestamp: 2 },
    ])
    expect(getSessionCache('shared-sid')?.title).toBe('Server B Chat')

    setTranscriptCacheScope(keyA, 'default')
    expect(getSessionCache('shared-sid')?.title).toBe('Server A Chat')
  })

  it('derives a 16-char lowercase hex serverKeyFingerprint for 32-byte keys', () => {
    const raw = new Uint8Array(32)
    for (let i = 0; i < 32; i++) raw[i] = i
    const fp = serverKeyFingerprint(b64(raw))
    expect(fp).toMatch(/^[0-9a-f]{16}$/)
    expect(serverKeyFingerprint('invalid')).toBeNull()
  })

  it('does not inherit previous server profile when pairing a default server and resets mainModel on last delete', async () => {
    const keyA = b64(new Uint8Array(32).fill(11))
    const keyB = b64(new Uint8Array(32).fill(22))
    await useSettingsStore.getState().setConnection('https://a.example', 'tokA', 'work', 'A', keyA)
    expect(useSettingsStore.getState().profile).toBe('work')

    // New server without explicit profile (gatekeeper omits &profile= for default) must get 'default', not 'work'.
    await useSettingsStore.getState().setConnection('https://b.example', 'tokB', undefined, 'B', keyB)
    expect(useSettingsStore.getState().profile).toBe('default')

    // Removing all servers must reset profile and persisted mainModel.
    useSettingsStore.getState().setMainModel('model-a', 'provider-a')
    expect(useSettingsStore.getState().mainModel).toBe('model-a')
    for (const s of [...useSettingsStore.getState().savedServers]) {
      await useSettingsStore.getState().removeSavedServer(s.id)
    }
    expect(useSettingsStore.getState().profile).toBe('default')
    expect(useSettingsStore.getState().availableProfiles).toEqual(['default'])
    expect(useSettingsStore.getState().mainModel).toBe('')
    expect(useSettingsStore.getState().mainModelProvider).toBe('')
  })
})
