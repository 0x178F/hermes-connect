import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockState = vi.hoisted(() => ({
  platform: { OS: 'ios' as 'ios' | 'android' },
  listeners: new Map<string, Set<(payload: unknown) => void>>(),
  setEnabled: vi.fn(),
  hasNativeModule: true,
}))

vi.mock('react-native', () => ({
  Platform: mockState.platform,
  NativeModules: {
    get HermesMediaInput() {
      return mockState.hasNativeModule
        ? {
            setEnabled: mockState.setEnabled,
            addListener: vi.fn(),
            removeListeners: vi.fn(),
          }
        : undefined
    },
  },
  NativeEventEmitter: class {
    addListener(event: string, cb: (payload: unknown) => void) {
      let set = mockState.listeners.get(event)
      if (!set) {
        set = new Set()
        mockState.listeners.set(event, set)
      }
      set.add(cb)
      return {
        remove: () => {
          set?.delete(cb)
        },
      }
    }
  },
}))

import { subscribeNativeMediaInput } from '../src/core/media/nativeMediaInput'

function emit(event: string, payload: unknown) {
  for (const cb of mockState.listeners.get(event) ?? []) {
    cb(payload)
  }
}

describe('subscribeNativeMediaInput', () => {
  beforeEach(() => {
    mockState.platform.OS = 'ios'
    mockState.hasNativeModule = true
    mockState.listeners.clear()
    mockState.setEnabled.mockClear()
  })

  afterEach(() => {
    mockState.listeners.clear()
  })

  it('ref-counts native enablement and forwards paste/drop payloads and errors', () => {
    const onMedia = vi.fn()
    const onDropActive = vi.fn()
    const onError = vi.fn()

    const unsub1 = subscribeNativeMediaInput({ onMedia, onDropActive, onError })
    const unsub2 = subscribeNativeMediaInput({ onMedia: vi.fn() })
    expect(mockState.setEnabled).toHaveBeenCalledTimes(1)
    expect(mockState.setEnabled).toHaveBeenLastCalledWith(true)

    emit('hermesMediaDropActive', { active: true })
    expect(onDropActive).toHaveBeenCalledWith(true)

    emit('hermesMediaError', { reason: 'too_large', kind: 'image' })
    expect(onError).toHaveBeenCalledWith('too_large', 'image')

    emit('hermesMediaReceived', {
      kind: 'image',
      uri: 'file:///tmp/hermes-input-1.png',
      name: 'shot.png',
      mimeType: 'image/png',
      source: 'paste',
    })
    expect(onMedia).toHaveBeenCalledWith({
      kind: 'image',
      uri: 'file:///tmp/hermes-input-1.png',
      name: 'shot.png',
      mimeType: 'image/png',
      source: 'paste',
    })

    emit('hermesMediaReceived', { kind: 'file', uri: '   ' })
    expect(onMedia).toHaveBeenCalledTimes(1)

    unsub1()
    expect(mockState.setEnabled).toHaveBeenCalledTimes(1)
    unsub2()
    expect(mockState.setEnabled).toHaveBeenCalledTimes(2)
    expect(mockState.setEnabled).toHaveBeenLastCalledWith(false)
    unsub2()
    expect(mockState.setEnabled).toHaveBeenCalledTimes(2)
  })

  it('degrades cleanly on Android or pre-feature iOS builds without the native module', () => {
    mockState.hasNativeModule = false
    const unsub = subscribeNativeMediaInput({ onMedia: vi.fn() })
    expect(mockState.setEnabled).not.toHaveBeenCalled()
    unsub()

    mockState.hasNativeModule = true
    mockState.platform.OS = 'android'
    const unsubAndroid = subscribeNativeMediaInput({ onMedia: vi.fn() })
    expect(mockState.setEnabled).not.toHaveBeenCalled()
    unsubAndroid()
  })
})
