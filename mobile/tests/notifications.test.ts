import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getOrCreatePushKey, platformRef } = vi.hoisted(() => ({
  getOrCreatePushKey: vi.fn(),
  platformRef: { OS: 'ios' as 'ios' | 'android' },
}))

vi.mock('react-native', () => ({
  Platform: platformRef,
  NativeModules: {
    HermesPushKeyStore: { getOrCreatePushKey },
  },
}))

vi.mock('@/runtime/GatewayProvider', () => {
  throw new Error('Notification helpers must not import the gateway provider')
})

import {
  APPROVAL_CATEGORY_ID,
  getOrCreatePushEncryptionKey,
  normalizeNotificationSessionId,
} from '../src/core/notifications'

beforeEach(() => {
  platformRef.OS = 'ios'
  getOrCreatePushKey.mockReset()
})

describe('notification helpers', () => {
  it('exports the lock-screen approval category id without depending on the gateway', () => {
    expect(APPROVAL_CATEGORY_ID).toBe('HERMES_COMMAND_APPROVAL')
  })

  it('normalizes gateway session keys and empty values cleanly', () => {
    expect(normalizeNotificationSessionId('agent:main:dm:local-123')).toBe('local-123')
    expect(normalizeNotificationSessionId('  local-456  ')).toBe('local-456')
    expect(normalizeNotificationSessionId('   ')).toBeNull()
    expect(normalizeNotificationSessionId(undefined)).toBeNull()
  })

  it('loads the per-device push encryption key on iOS and degrades cleanly elsewhere', async () => {
    const validKey = 'A'.repeat(43)
    getOrCreatePushKey.mockResolvedValueOnce(validKey)
    expect(await getOrCreatePushEncryptionKey()).toBe(validKey)

    getOrCreatePushKey.mockResolvedValueOnce('short')
    expect(await getOrCreatePushEncryptionKey()).toBeNull()

    getOrCreatePushKey.mockRejectedValueOnce(new Error('keychain locked'))
    expect(await getOrCreatePushEncryptionKey()).toBeNull()

    platformRef.OS = 'android'
    expect(await getOrCreatePushEncryptionKey()).toBeNull()
  })
})
