import { beforeEach, expect, it, vi } from 'vitest'
import { useChatStore } from '@/store/useChatStore'
import { resetStreamBuffers, STREAM_FLUSH_MS } from '@/store/chat/streaming'
import { useSessionsStore } from '@/store/useSessionsStore'
import type { ChatMessageItem } from '@/store/transcript'

const disk = vi.hoisted(() => new Map<string, string>())
const write = vi.hoisted(() => vi.fn((key: string, value: string) => { disk.set(key, value) }))
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }))
vi.mock('@/core/storage/mmkvStorage', () => ({
  zustandMMKVStorage: {
    getItem: (key: string) => disk.get(key) ?? null,
    setItem: write,
    removeItem: (key: string) => { disk.delete(key) },
  },
}))
const chatKey = 'hermes-mobile-chat'
const sessionsKey = 'hermes-mobile-sessions'

beforeEach(() => {
  useChatStore.persist.clearStorage()
  useSessionsStore.persist.clearStorage()
  useChatStore.setState(useChatStore.getInitialState())
  useSessionsStore.setState(useSessionsStore.getInitialState())
  write.mockClear()
})

it('keeps deltas live in memory and saves the reply when it completes', async () => {
  vi.useFakeTimers()
  try {
    const user: ChatMessageItem = { id: 'user', role: 'user', text: 'Question', timestamp: 1 }
    useChatStore.setState({ storedSessionId: 'chat', activeSessionId: 'runtime', messages: [user] })
    write.mockClear()
    const event = useChatStore.getState().applyGatewayEvent
    event({ type: 'message.start', session_id: 'runtime' })
    for (let i = 0; i < 16; i++) {
      event({ type: 'message.delta', session_id: 'runtime', payload: { text: 'Word ' } })
      await vi.advanceTimersByTimeAsync(STREAM_FLUSH_MS + 10)
    }
    useChatStore.setState({ contextTokens: 400 })
    expect(useChatStore.getState().messages.at(-1)?.text).toBe('Word '.repeat(16))
    expect(write).not.toHaveBeenCalled()
    expect(JSON.parse(disk.get(chatKey)!).state.messages).toEqual([user])

    event({ type: 'message.complete', session_id: 'runtime', payload: {} })
    expect(write).toHaveBeenCalledTimes(1)
    expect(JSON.parse(disk.get(chatKey)!).state.messages.at(-1)).toMatchObject({ text: 'Word '.repeat(16), streaming: false })
    useChatStore.setState({ messages: [], activeSessionId: null, storedSessionId: null })
    expect(JSON.parse(disk.get(chatKey)!).state).toMatchObject({ messages: [], activeSessionId: null, storedSessionId: null })
  } finally {
    resetStreamBuffers()
    vi.useRealTimers()
  }
})

it('does not rewrite the persisted drawer on transient events and still saves changed pins', () => {
  useSessionsStore.setState({ sessions: [{ id: 'chat', title: 'Saved' }] })
  write.mockClear()
  useSessionsStore.getState().applyLiveEvent({ type: 'tool.start', session_id: 'chat', payload: { name: 'test' } })
  useSessionsStore.getState().setSearchQuery('text')
  expect(write).not.toHaveBeenCalled()
  useSessionsStore.getState().togglePinSession('chat')
  expect(write).toHaveBeenCalledOnce()
  expect(JSON.parse(disk.get(sessionsKey)!).state).toEqual({ sessions: [{ id: 'chat', title: 'Saved' }], pinnedIds: ['chat'] })
})

it('rehydrates without a previously saved drawer', async () => {
  useSessionsStore.persist.clearStorage()
  await useSessionsStore.persist.rehydrate()
  expect(useSessionsStore.persist.hasHydrated()).toBe(true)
  expect(useSessionsStore.getState().sessions).toEqual([])
})

it('migrates a broken v1 snapshot into a normalized v2 state', async () => {
  disk.set(chatKey, JSON.stringify({
    state: {
      activeSessionId: 'runtime-1',
      storedSessionId: 'stored-1',
      sessionTitle: 'Previous Chat',
      messages: [
        { role: 'user', text: 'missing id and timestamp', image: 'data:image/png;base64,AAAA' },
        { id: 'm2', role: 'assistant', text: 'leftover stream', timestamp: 5, streaming: true },
        { id: 'm3', role: 'user', text: 'ok', timestamp: 6, wireText: '/model model-a' },
        { id: 'm4', role: 'alien', text: 'invalid role' },
        'junk',
      ],
      outbox: [{ text: 'no-id' }, { id: 'o1', text: 'queued' }],
      approvalIntents: [
        { sessionId: 'stored-1', choice: 'once' },
        { sessionId: 'stored-1', choice: 'maybe' },
      ],
    },
    version: 1,
  }))
  await useChatStore.persist.rehydrate()

  const state = useChatStore.getState()
  expect(state.activeSessionId).toBe('runtime-1')
  expect(state.storedSessionId).toBe('stored-1')
  expect(state.sessionTitle).toBe('Previous Chat')
  expect(state.messages.map(m => ({
    id: m.id,
    timestamp: m.timestamp,
    streaming: m.streaming,
    image: m.image,
    wireText: m.wireText,
  }))).toEqual([
    { id: 'migrated-0', timestamp: expect.any(Number), streaming: undefined, image: undefined, wireText: undefined },
    { id: 'm2', timestamp: 5, streaming: undefined, image: undefined, wireText: undefined },
    { id: 'm3', timestamp: 6, streaming: undefined, image: undefined, wireText: undefined },
  ])
  expect(state.messages[0]?.timestamp).toBeGreaterThan(0)
  expect(state.outbox.map(e => e.id)).toEqual(['o1'])
  expect(state.approvalIntents).toEqual([{ sessionId: 'stored-1', choice: 'once' }])

  const persisted = JSON.parse(disk.get(chatKey)!)
  expect(persisted.version).toBe(2)
  expect(JSON.stringify(persisted.state.messages)).not.toContain('base64')
  expect(JSON.stringify(persisted.state.messages)).not.toContain('/model model-a')
})

it('keeps a queued srq approval intent (sessionId: null) through migrate', async () => {
  disk.set(chatKey, JSON.stringify({
    state: { approvalIntents: [{ promptId: 'srq-abc', sessionId: null, choice: 'once' }] },
    version: 1,
  }))
  await useChatStore.persist.rehydrate()
  expect(useChatStore.getState().approvalIntents).toEqual([
    { promptId: 'srq-abc', sessionId: null, choice: 'once' },
  ])
})

it('does not rewrite MMKV on every stream flush when a settled user message has an image, and persists queueApprovalIntent', async () => {
  vi.useFakeTimers()
  try {
    const userWithPhoto: ChatMessageItem = {
      id: 'user-photo',
      role: 'user',
      text: 'Photo question',
      timestamp: 1,
      image: 'data:image/png;base64,AAAA',
    }
    useChatStore.setState({
      storedSessionId: 'chat',
      activeSessionId: 'runtime',
      messages: [userWithPhoto],
    })
    write.mockClear()
    const event = useChatStore.getState().applyGatewayEvent
    event({ type: 'message.start', session_id: 'runtime' })
    for (let i = 0; i < 8; i++) {
      event({ type: 'message.delta', session_id: 'runtime', payload: { text: 'Chunk ' } })
      await vi.advanceTimersByTimeAsync(STREAM_FLUSH_MS + 10)
    }
    expect(write).not.toHaveBeenCalled()

    useChatStore.getState().queueApprovalIntent({
      promptId: 'srq-1',
      sessionId: 'runtime',
      choice: 'once',
    })
    expect(write).toHaveBeenCalledTimes(1)
    expect(JSON.parse(disk.get(chatKey)!).state.approvalIntents).toEqual([
      { promptId: 'srq-1', sessionId: 'runtime', choice: 'once' },
    ])
  } finally {
    resetStreamBuffers()
    vi.useRealTimers()
  }
})

it('avoids MMKV writes during mid-turn tool storms and creates a streaming bubble if attached after a user prompt', () => {
  const user: ChatMessageItem = { id: 'u1', role: 'user', text: 'Run checks', timestamp: 1 }
  useChatStore.setState({
    storedSessionId: 'chat',
    activeSessionId: 'runtime',
    messages: [user],
  })
  write.mockClear()
  const event = useChatStore.getState().applyGatewayEvent

  for (let i = 0; i < 6; i++) {
    event({
      type: 'tool.start',
      session_id: 'runtime',
      payload: { tool_id: `t-${i}`, name: 'terminal' },
    })
    event({
      type: 'tool.complete',
      session_id: 'runtime',
      payload: { tool_id: `t-${i}`, name: 'terminal', summary: 'ok' },
    })
  }
  expect(useChatStore.getState().messages).toHaveLength(2)
  expect(useChatStore.getState().messages[1]?.tools).toHaveLength(6)
  expect(write).not.toHaveBeenCalled()

  event({ type: 'message.complete', session_id: 'runtime', payload: { text: 'Done.' } })
  expect(write).toHaveBeenCalledTimes(1)
})
