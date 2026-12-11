import { describe, expect, it, vi, beforeEach } from 'vitest'

const mockSyncCredentials = vi.fn()
const mockClearCredentials = vi.fn()
const mockAddListener = vi.fn()

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  NativeModules: {
    HermesWatchBridge: {
      syncCredentials: (...args: unknown[]) => mockSyncCredentials(...args),
      clearCredentials: (...args: unknown[]) => mockClearCredentials(...args),
    },
  },
  NativeEventEmitter: class {
    addListener(event: string, cb: () => void) {
      mockAddListener(event, cb)
      return { remove: vi.fn() }
    }
  },
}))

import {
  clearAppleWatchCredentials,
  isWatchBridgeAvailable,
  subscribeWatchSyncRequests,
  syncCredentialsToAppleWatch,
} from '@/core/watch/watchSync'

describe('watchSync bridge wrapper', () => {
  beforeEach(() => {
    mockSyncCredentials.mockReset()
    mockClearCredentials.mockReset()
    mockAddListener.mockReset()
  })

  it('detects available iOS native bridge and forwards credentials + rendezvous', async () => {
    expect(isWatchBridgeAvailable()).toBe(true)
    mockSyncCredentials.mockResolvedValueOnce({
      ok: true,
      delivered: 'message',
      paired: true,
      installed: true,
    })

    const res = await syncCredentialsToAppleWatch({
      gatewayUrl: ' https://primary.trycloudflare.com ',
      sessionToken: ' tok_123 ',
      serverPublicKey: ' pk_abc ',
      popPrivateKey: ' pop_xyz ',
      profile: 'default',
      serverLabel: 'Server A',
      rendezvous: {
        base: 'https://ntfy.example',
        topic: 'hermes-rdv-1',
        key: 'rdv-key',
        serverPublicKey: 'pk_abc',
        profile: 'default',
      },
    })

    expect(res.ok).toBe(true)
    expect(mockSyncCredentials).toHaveBeenCalledWith({
      gatewayUrl: 'https://primary.trycloudflare.com',
      sessionToken: 'tok_123',
      serverPublicKey: 'pk_abc',
      popPrivateKey: 'pop_xyz',
      profile: 'default',
      serverLabel: 'Server A',
      rendezvousBase: 'https://ntfy.example',
      rendezvousTopic: 'hermes-rdv-1',
      rendezvousKey: 'rdv-key',
    })
  })

  it('refuses incomplete credentials without invoking native bridge', async () => {
    const res = await syncCredentialsToAppleWatch({
      gatewayUrl: 'https://primary.trycloudflare.com',
      sessionToken: '',
      serverPublicKey: 'pk_abc',
      popPrivateKey: 'pop_xyz',
      profile: 'default',
    })
    expect(res.ok).toBe(false)
    expect(res.delivered).toBe('incomplete')
    expect(mockSyncCredentials).not.toHaveBeenCalled()
  })

  it('clears credentials and subscribes to sync requests', async () => {
    mockClearCredentials.mockResolvedValueOnce({ ok: true })
    expect(await clearAppleWatchCredentials()).toBe(true)

    const onReq = vi.fn()
    const unsub = subscribeWatchSyncRequests(onReq)
    expect(mockAddListener).toHaveBeenCalledWith('hermesWatchSyncRequested', onReq)
    unsub()
  })
})
