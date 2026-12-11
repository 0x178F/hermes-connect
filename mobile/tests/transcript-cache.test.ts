import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }))
vi.mock('@/core/storage/mmkvStorage', () => ({
  zustandMMKVStorage: {
    store: new Map<string, string>(),
    getItem(key: string) {
      return this.store.get(key) ?? null
    },
    setItem(key: string, value: string) {
      this.store.set(key, value)
    },
    removeItem(key: string) {
      this.store.delete(key)
    },
  },
  unlockSecureStorage: async () => {},
}))

import type { HermesGatewayClient } from '@/core/gateway/client'
import type { ChatMessageItem } from '@/store/transcript'
import {
  clearTranscriptCache,
  getTranscriptCache,
  putTranscriptCache,
} from '@/core/storage/transcriptCache'
import { zustandMMKVStorage } from '@/core/storage/mmkvStorage'
import { useChatStore } from '@/store/useChatStore'

const storage = zustandMMKVStorage as unknown as {
  store: Map<string, string>
  getItem(k: string): string | null
  setItem(k: string, v: string): void
  removeItem(k: string): void
}

function msg(id: string, role: ChatMessageItem['role'], text: string): ChatMessageItem {
  return { id, role, text, timestamp: 1 }
}

beforeEach(() => {
  storage.store.clear()
})

describe('transcript cache', () => {
  it('stores and returns the settled last page', () => {
    const messages = Array.from({ length: 100 }, (_, i) =>
      msg(`m${i}`, i % 2 ? 'assistant' : 'user', `message ${i}`),
    )
    putTranscriptCache('stored-1', 'Title', messages)

    const entry = getTranscriptCache('stored-1')
    expect(entry?.title).toBe('Title')
    expect(entry?.messages).toHaveLength(80)
    expect(entry?.messages[0]?.id).toBe('m20')
    expect(entry?.messages.at(-1)?.id).toBe('m99')
  })

  it('drops streaming/queued rows and strips image/wireText fields', () => {
    putTranscriptCache('stored-2', 'T', [
      { ...msg('a', 'user', 'sent'), image: 'data:image/png;base64,AAA' },
      { ...msg('b', 'assistant', 'streaming'), streaming: true },
      { ...msg('c', 'user', 'queued'), queued: true },
      { ...msg('d', 'assistant', 'done') },
    ])
    const entry = getTranscriptCache('stored-2')
    expect(entry?.messages.map((m) => m.id)).toEqual(['a', 'd'])
    expect(entry?.messages[0]?.image).toBeUndefined()
  })

  it('keeps at most 5 sessions, evicting the least recently saved', () => {
    vi.useFakeTimers()
    try {
      let t = 1_000_000
      for (let i = 0; i < 7; i++) {
        vi.setSystemTime(t)
        putTranscriptCache(`s-${i}`, `T${i}`, [msg(`m${i}`, 'user', `x${i}`)])
        t += 1_000
      }
      expect(getTranscriptCache('s-0')).toBeNull()
      expect(getTranscriptCache('s-1')).toBeNull()
      expect(getTranscriptCache('s-2')).not.toBeNull()
      expect(getTranscriptCache('s-6')).not.toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('survives corrupt storage gracefully', () => {
    storage.setItem('mobile.transcript-cache-v1', '{not json')
    expect(getTranscriptCache('any')).toBeNull()
    putTranscriptCache('s-ok', 'T', [msg('m', 'user', 'x')])
    expect(getTranscriptCache('s-ok')?.messages).toHaveLength(1)
  })

  it('clear removes everything', () => {
    putTranscriptCache('s', 'T', [msg('m', 'user', 'x')])
    clearTranscriptCache()
    expect(getTranscriptCache('s')).toBeNull()
    expect(storage.store.size).toBe(0)
  })

  it('put/get read only the target session record, never another session’s', () => {
    putTranscriptCache('sess-a', 'A', [msg('m1', 'user', 'x')])
    putTranscriptCache('sess-b', 'B', [msg('m2', 'user', 'y')])
    const getItemSpy = vi.spyOn(storage, 'getItem')
    try {
      const recordReads = (keys: string[]) =>
        keys.filter(
          (k) => k.startsWith('mobile.transcript-cache-v1.') && k !== 'mobile.transcript-cache-v1.idx',
        )
      putTranscriptCache('sess-a', 'A2', [msg('m3', 'user', 'z')])
      const putReads = getItemSpy.mock.calls.map(([k]) => k)
      expect(putReads).not.toContain('mobile.transcript-cache-v1.sess-b')
      expect(recordReads(putReads)).toEqual([])

      getItemSpy.mockClear()
      expect(getTranscriptCache('sess-b')?.title).toBe('B')
      const getReads = getItemSpy.mock.calls.map(([k]) => k)
      expect(recordReads(getReads)).toEqual(['mobile.transcript-cache-v1.sess-b'])
      expect(getReads).not.toContain('mobile.transcript-cache-v1.sess-a')
    } finally {
      getItemSpy.mockRestore()
    }
  })
})

describe('transcript cache core count', () => {
  it('round-trips the messageCount it was written at; absent stays absent', () => {
    putTranscriptCache('counted', 'T', [msg('m', 'user', 'x')], 412)
    putTranscriptCache('legacy', 'T', [msg('m', 'user', 'x')])
    expect(getTranscriptCache('counted')?.messageCount).toBe(412)
    expect(getTranscriptCache('legacy')).not.toHaveProperty('messageCount')
  })
})

describe('cold resume paints the disk transcript cache instantly', () => {
  beforeEach(() => {
    useChatStore.setState(useChatStore.getInitialState())
  })

  it('sets cached messages synchronously before the wire history lands', async () => {
    putTranscriptCache('stored-cold', 'Previous chat', [
      { id: 'u1', role: 'user', text: 'earlier question', timestamp: 1 },
      { id: 'a1', role: 'assistant', text: 'earlier answer', timestamp: 2 },
    ])
    useChatStore.setState({
      activeSessionId: 'other-runtime',
      storedSessionId: 'other-stored',
      messages: [{ id: 'x', role: 'user', text: 'other chat', timestamp: 3 }],
    })

    const slowCall = vi.fn(
      () =>
        new Promise((_resolve, reject) =>
          setTimeout(() => reject(new Error('slow/offline')), 20),
        ),
    )
    const fakeClient = { call: slowCall } as unknown as HermesGatewayClient

    const resume = useChatStore
      .getState()
      .resumeSession(fakeClient, 'stored-cold', 'default', 'Previous chat', false)

    const state = useChatStore.getState()
    expect(state.storedSessionId).toBe('stored-cold')
    expect(state.messages.map((m) => `${m.role}:${m.text}`)).toEqual([
      'user:earlier question',
      'assistant:earlier answer',
    ])
    expect(state.isSwitchingSession).toBe(true)

    await resume.catch(() => {})
  })

  it('keeps the switch spinner when there is no cache (first-ever open)', async () => {
    useChatStore.setState({
      activeSessionId: 'other-runtime',
      storedSessionId: 'other-stored',
      messages: [],
    })
    const fakeClient = {
      call: vi.fn(() => Promise.reject(new Error('offline'))),
    } as unknown as HermesGatewayClient

    const resume = useChatStore
      .getState()
      .resumeSession(fakeClient, 'never-opened', 'default', 'New', false)

    expect(useChatStore.getState().messages).toEqual([])
    expect(useChatStore.getState().isSwitchingSession).toBe(true)
    await resume.catch(() => {})
  })
})
