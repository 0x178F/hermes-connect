import { vi } from 'vitest'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  HermesGatewayClient,
} from '../src/core/gateway/client'
import { invalidateSessionHydrations, useChatStore } from '../src/store/useChatStore'
import { FakeWebSocket } from './helpers/fakeWebSocket'
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }))
vi.mock('@/core/storage/mmkvStorage', () => ({
  zustandMMKVStorage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
  unlockSecureStorage: async () => {},
}))
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

function replyLatest(socket: FakeWebSocket, result: unknown): void {
  const frame = JSON.parse(socket.sent[socket.sent.length - 1]!) as {
    id: string
  }
  socket.emitServerFrame({ jsonrpc: '2.0', id: frame.id, result })
}

function resumeResult(runtime: string, stored: string, title: string) {
  return {
    session_id: runtime,
    session_key: stored,
    resumed: stored,
    title,
    message_count: 0,
    messages: [],
    info: { model: 'model-a', provider: 'provider-a' },
    inflight: null,
    running: false,
    open_requests: [],
  }
}

const histPair = (question: string, answer: string, startRow = 1) => ({
  count: 2,
  messages: [
    { role: 'user', text: question, row_id: startRow },
    { role: 'assistant', text: answer, row_id: startRow + 1 },
  ],
})

async function openSession(
  client: HermesGatewayClient,
  socket: FakeWebSocket,
  stored: string,
  runtime: string,
  question: string,
  answer: string,
) {
  const promise = useChatStore
    .getState()
    .resumeSession(client, stored, 'default', `Title ${stored}`)
  await flush()
  replyLatest(socket, resumeResult(runtime, stored, `Title ${stored}`))
  await flush()
  replyLatest(socket, histPair(question, answer))
  await promise
}

describe('session switch cache', () => {
  let activeSocket: FakeWebSocket
  let client: HermesGatewayClient

  afterEach(() => client.disconnect())

  beforeEach(async () => {
    client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: (url) => {
        activeSocket = new FakeWebSocket(url)
        return activeSocket
      },
    })
    await client.connect('http://100.64.0.1:9119', 'my-token')
    useChatStore.setState({
      activeSessionId: null,
      storedSessionId: null,
      sessionTitle: 'New Chat',
      isCronSession: false,
      sessionInfo: null,
      modelInventory: [],
      messages: [],
      rawMessageCount: 0,
      isStreaming: false,
      isSwitchingSession: false,
      contextTokens: 0,
      pendingApproval: null,
      pendingClarify: null,
      error: null,
    })
  })

  it('paints a cached session instantly before the RPC round-trip', async () => {
    await openSession(client, activeSocket, 'hit-a', 'rt-a', 'Hello', 'Hi')
    await openSession(client, activeSocket, 'hit-b', 'rt-b', 'Question', 'Answer')
    expect(useChatStore.getState().messages.map((m) => m.text)).toEqual([
      'Question',
      'Answer',
    ])

    const switchingBack = useChatStore
      .getState()
      .resumeSession(client, 'hit-a', 'default', 'Title hit-a')

    const painted = useChatStore.getState()
    expect(painted.messages.map((m) => m.text)).toEqual(['Hello', 'Hi'])
    expect(painted.storedSessionId).toBe('hit-a')
    expect(painted.sessionTitle).toBe('Title hit-a')
    expect(painted.isSwitchingSession).toBe(true)

    await flush()
    replyLatest(activeSocket, resumeResult('rt-a2', 'hit-a', 'Title hit-a'))
    await flush()
    replyLatest(activeSocket, histPair('Hello', 'Hi fresh'))
    await switchingBack

    const refreshed = useChatStore.getState()
    expect(refreshed.isSwitchingSession).toBe(false)
    expect(refreshed.messages.map((m) => m.text)).toEqual([
      'Hello',
      'Hi fresh',
    ])
    client.disconnect()
  })

  it('blocks actions and old runtime deltas during a cached session switch', async () => {
    await openSession(client, activeSocket, 'guard-b', 'rt-b', 'B question', 'B answer')
    await openSession(client, activeSocket, 'guard-a', 'rt-a', 'A question', 'A answer')
    const switching = useChatStore.getState().resumeSession(client, 'guard-b')
    void switching.catch(() => {})
    const resumeFrame = JSON.parse(activeSocket.sent.at(-1)!) as { id: string }
    const sentBefore = activeSocket.sent.length
    const send = activeSocket.send.bind(activeSocket)
    activeSocket.send = raw => {
      send(raw)
      const { id } = JSON.parse(raw) as { id: string }
      queueMicrotask(() => activeSocket.emitServerFrame({ jsonrpc: '2.0', id, error: { code: -32601, message: 'unexpected action during switch' } }))
    }
    const store = useChatStore.getState()
    // All actions must finish without creating/sending to the previous runtime.
    await Promise.allSettled([
      store.sendMessage(client, 'do not send to A'),
      store.sendMessage(client, '/new'),
      store.attachImage(client, 'image', 'photo.png'),
      store.attachFile(client, 'data:text/plain,hello', 'file.txt'),
      store.interruptTurn(client),
      store.switchModel(client, 'other-model', 'provider'),
      store.setReasoningEffort(client, 'low'),
    ])
    activeSocket.send = send
    useChatStore.getState().applyGatewayEvent({
      type: 'message.delta', session_id: 'rt-a', payload: { text: 'old A delta' },
    })
    await new Promise(resolve => setTimeout(resolve, 70))
    expect(activeSocket.sent).toHaveLength(sentBefore)
    expect(useChatStore.getState().activeSessionId).toBeNull()
    expect(useChatStore.getState().messages.map(m => m.text)).toEqual(['B question', 'B answer'])
    expect(useChatStore.getState().isSwitchingSession).toBe(true)

    activeSocket.emitServerFrame({ jsonrpc: '2.0', id: resumeFrame.id, result: resumeResult('rt-b2', 'guard-b', 'B') })
    await flush()
    replyLatest(activeSocket, histPair('B question', 'B refreshed'))
    await switching
    expect(useChatStore.getState().activeSessionId).toBe('rt-b2')
    client.disconnect()
  })

  it('clears the view and flags switching on a cache miss', async () => {
    await openSession(client, activeSocket, 'miss-src', 'rt-src', 'Q', 'A')
    expect(useChatStore.getState().messages).toHaveLength(2)

    const promise = useChatStore
      .getState()
      .resumeSession(client, 'miss-fresh', 'default', 'New title')

    const cleared = useChatStore.getState()
    expect(cleared.messages).toHaveLength(0)
    expect(cleared.isSwitchingSession).toBe(true)
    expect(cleared.storedSessionId).toBe('miss-fresh')
    expect(cleared.sessionTitle).toBe('New title')

    await flush()
    replyLatest(
      activeSocket,
      resumeResult('rt-fresh', 'miss-fresh', 'New title'),
    )
    await flush()
    replyLatest(activeSocket, histPair('Ping', 'Pong'))
    await promise

    const loaded = useChatStore.getState()
    expect(loaded.isSwitchingSession).toBe(false)
    expect(loaded.messages.map((m) => m.text)).toEqual(['Ping', 'Pong'])
    client.disconnect()
  })

  it('refreshes the open session in place without repainting', async () => {
    await openSession(client, activeSocket, 'same-1', 'rt-1', 'Q1', 'A1')

    const promise = useChatStore
      .getState()
      .resumeSession(client, 'same-1', 'default', 'Title same-1')

    const untouched = useChatStore.getState()
    expect(untouched.messages.map((m) => m.text)).toEqual(['Q1', 'A1'])
    expect(untouched.isSwitchingSession).toBe(false)

    await flush()
    replyLatest(activeSocket, resumeResult('rt-1b', 'same-1', 'Title same-1'))
    await flush()
    replyLatest(activeSocket, histPair('Q1', 'A1 updated'))
    await promise

    expect(useChatStore.getState().messages.map((m) => m.text)).toEqual([
      'Q1',
      'A1 updated',
    ])
    client.disconnect()
  })

  it('keeps at most 12 cached sessions and evicts the oldest', async () => {
    for (let i = 1; i <= 13; i++) {
      await openSession(
        client,
        activeSocket,
        `lru-${i}`,
        `rt-${i}`,
        `q${i}`,
        `a-${i}`,
      )
    }

    const oldest = useChatStore
      .getState()
      .resumeSession(client, 'lru-1', 'default', 'Title lru-1')
    expect(useChatStore.getState().messages).toHaveLength(0)
    expect(useChatStore.getState().isSwitchingSession).toBe(true)
    await flush()
    replyLatest(activeSocket, resumeResult('rt-1b', 'lru-1', 'Title lru-1'))
    await flush()
    replyLatest(activeSocket, histPair('q1', 'a-1'))
    await oldest

    const newest = useChatStore
      .getState()
      .resumeSession(client, 'lru-13', 'default', 'Title lru-13')
    expect(useChatStore.getState().messages.map((m) => m.text)).toEqual([
      'q13',
      'a-13',
    ])
    await flush()
    replyLatest(activeSocket, resumeResult('rt-13b', 'lru-13', 'Title lru-13'))
    await flush()
    replyLatest(activeSocket, histPair('q13', 'a-13'))
    await newest
    client.disconnect()
  })

  it('clears the switching flag when the resume RPC fails', async () => {
    const promise = useChatStore
      .getState()
      .resumeSession(client, 'err-1', 'default', 'Error')
    expect(useChatStore.getState().isSwitchingSession).toBe(true)

    await flush()
    const frame = JSON.parse(
      activeSocket.sent[activeSocket.sent.length - 1]!,
    ) as { id: string }
    activeSocket.emitServerFrame({
      jsonrpc: '2.0',
      id: frame.id,
      error: { code: 5000, message: 'boom' },
    })

    await expect(promise).rejects.toThrow()
    const failed = useChatStore.getState()
    expect(failed.isSwitchingSession).toBe(false)
    expect(failed.error).toBeTruthy()
    client.disconnect()
  })

  it('never paints a previous scope cache when the same ID fails to resume', async () => {
    await openSession(client, activeSocket, 'scope-shared', 'scope-a', 'A secret', 'A answer')
    invalidateSessionHydrations()
    useChatStore.setState({
      activeSessionId: null, storedSessionId: null,
      messages: [], sessionInfo: null,
    })
    const loading = useChatStore.getState().resumeSession(client, 'scope-shared', 'other-profile')
    void loading.catch(() => {})
    const painted = useChatStore.getState()
    const frame = JSON.parse(activeSocket.sent.at(-1)!) as { id: string }
    activeSocket.emitServerFrame({ jsonrpc: '2.0', id: frame.id, error: { code: 5000, message: 'not found in new scope' } })
    await expect(loading).rejects.toThrow('not found in new scope')
    expect(painted.messages).toEqual([])
    expect(painted.sessionInfo).toBeNull()
    expect(useChatStore.getState().messages).toEqual([])
    expect(useChatStore.getState().sessionInfo).toBeNull()
  })
})
