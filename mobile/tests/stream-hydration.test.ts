import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  invalidateSessionHydrations,
  useChatStore,
} from '@/store/useChatStore'
import { resetStreamBuffers, STREAM_FLUSH_MS } from '@/store/chat/streaming'
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }))
vi.mock('@/core/storage/mmkvStorage', () => ({
  zustandMMKVStorage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
  unlockSecureStorage: async () => {},
}))

const setState = (partial: Record<string, unknown>) =>
  useChatStore.setState(partial as never)

beforeEach(() => {
  resetStreamBuffers()
  setState({
    activeSessionId: 'sid-1',
    storedSessionId: 'sid-1',
    messages: [],
    isStreaming: false,
    error: null,
  })
})

afterEach(() => {
  resetStreamBuffers()
})

describe('stream batching', () => {
  it('coalesces a burst of deltas into one store update per batch', () => {
    vi.useFakeTimers()
    try {
      useChatStore.getState().applyGatewayEvent({
        type: 'message.start',
        session_id: 'sid-1',
      })
      let notifications = 0
      const unsub = useChatStore.subscribe(() => {
        notifications += 1
      })
      for (let i = 0; i < 100; i++) {
        useChatStore.getState().applyGatewayEvent({
          type: 'message.delta',
          session_id: 'sid-1',
          payload: { text: 'x' },
        })
      }
      // Deltas accumulate until the flush timer instead of triggering a render per event.
      expect(notifications).toBe(0)
      unsub()

      vi.advanceTimersByTime(STREAM_FLUSH_MS)
      const msgs = useChatStore.getState().messages
      const last = msgs[msgs.length - 1]
      expect(last?.role).toBe('assistant')
      expect(last?.text).toBe('x'.repeat(100))
    } finally {
      vi.useRealTimers()
    }
  })

  it('still lands pending text before terminal events', () => {
    useChatStore.getState().applyGatewayEvent({
      type: 'message.start',
      session_id: 'sid-1',
    })
    useChatStore.getState().applyGatewayEvent({
      type: 'message.delta',
      session_id: 'sid-1',
      payload: { text: 'partial' },
    })
    useChatStore.getState().applyGatewayEvent({
      type: 'message.complete',
      session_id: 'sid-1',
      payload: { text: '' },
    })
    const msgs = useChatStore.getState().messages
    const last = msgs[msgs.length - 1]
    expect(last?.role).toBe('assistant')
    expect(last?.text).toBe('partial')
    expect(last?.streaming).toBeFalsy()
  })
})

describe('stale hydration after scope change', () => {
  it('an in-flight hydrate from the old server cannot repopulate state', async () => {
    let release: (value: unknown) => void = () => {}
    const deferred = new Promise(resolve => {
      release = resolve
    })
    const client = {
      connectionState: 'open',
      call: async (method: string) => {
        if (method === 'session.resume') return deferred
        if (method === 'session.history') return { messages: [], count: 0 }
        return { providers: [] }
      },
    } as unknown as import('@/core/gateway/client').HermesGatewayClient
    const pending = useChatStore
      .getState()
      .hydrateSession(client, 'old-stored-session', 'default')

    // Connection scope changed while the old server was still responding.
    invalidateSessionHydrations()
    setState({
      activeSessionId: null,
      storedSessionId: null,
      messages: [],
      sessionInfo: null,
    })

    release({
      session_id: 'old-runtime',
      stored_session_id: 'old-stored-session',
      messages: [],
      info: { model: 'old-server-model' },
    })
    await pending

    const state = useChatStore.getState()
    expect(state.activeSessionId).toBeNull()
    expect(state.storedSessionId).toBeNull()
    expect(state.messages).toEqual([])
    expect(state.sessionInfo).toBeNull()
  })
})
