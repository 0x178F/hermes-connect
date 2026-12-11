import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/core/storage/mmkvStorage', () => {
  const mem = new Map<string, string>()
  return {
    zustandMMKVStorage: {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => {
        mem.set(k, v)
      },
      removeItem: (k: string) => {
        mem.delete(k)
      },
    },
    unlockSecureStorage: async () => {},
  }
})

import type { HermesGatewayClient } from '@/core/gateway/client'
import { clearTranscriptCache, putTranscriptCache } from '@/core/storage/transcriptCache'
import { invalidateSessionHydrations, useChatStore } from '@/store/useChatStore'
import { useSessionsStore } from '@/store/useSessionsStore'

function makeClient(
  handler: (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>,
): HermesGatewayClient {
  return {
    connectionState: 'open',
    call: vi.fn((method: string, params: Record<string, unknown> = {}) =>
      Promise.resolve(handler(method, params)),
    ),
    forgetSession: vi.fn(),
  } as unknown as HermesGatewayClient
}

describe('finished session state integrity', () => {
  beforeEach(() => {
    invalidateSessionHydrations()
    clearTranscriptCache()
    useChatStore.setState(useChatStore.getInitialState())
    useSessionsStore.setState(useSessionsStore.getInitialState())
  })

  it('settles streaming state and live drawer badge when session.info reports running:false after post-answer resume', async () => {
    const client = makeClient((method) => {
      if (method === 'session.resume') {
        return {
          session_id: 'sid-post-hook',
          stored_session_id: 'sid-post-hook',
          messages: [],
          messages_omitted: true,
          message_count: 2,
          running: true,
          info: { title: 'Finished Chat', revision: 3, execution_generation: 2 },
        }
      }
      if (method === 'session.history') {
        return {
          count: 2,
          messages: [
            { row_id: 1, role: 'user', text: 'hello', timestamp: 100 },
            { row_id: 2, role: 'assistant', text: 'Reply complete.', timestamp: 101 },
          ],
        }
      }
      return {}
    })

    useSessionsStore.setState({
      liveStatusById: { 'sid-post-hook': 'working' },
    })

    await useChatStore.getState().resumeSession(client, 'sid-post-hook', 'default')
    expect(useChatStore.getState().isStreaming).toBe(true)

    const idleEvent = {
      type: 'session.info' as const,
      session_id: 'sid-post-hook',
      payload: {
        running: false,
        pending: [],
        revision: 4,
        execution_generation: 2,
      },
    }
    useChatStore.getState().applyGatewayEvent(idleEvent)
    useSessionsStore.getState().applyLiveEvent(idleEvent)

    const after = useChatStore.getState()
    expect(after.isStreaming).toBe(false)
    expect(after.messages.every((m) => !m.streaming)).toBe(true)
    expect(after.messages[after.messages.length - 1]?.text).toBe('Reply complete.')
    expect(useSessionsStore.getState().liveStatusById['sid-post-hook']).toBeUndefined()
  })

  it('does not re-arm isStreaming when message.complete arrives while session.history is in flight', async () => {
    let releaseHistory!: (val: unknown) => void
    const historyPromise = new Promise((resolve) => {
      releaseHistory = resolve
    })

    const client = makeClient((method) => {
      if (method === 'session.resume') {
        return {
          session_id: 'runtime-race',
          stored_session_id: 'stored-race',
          messages: [],
          messages_omitted: true,
          message_count: 2,
          running: true,
          info: { title: 'Race Chat', revision: 1, execution_generation: 1 },
        }
      }
      if (method === 'session.history') {
        return historyPromise
      }
      return {}
    })

    const resumePromise = useChatStore
      .getState()
      .resumeSession(client, 'stored-race', 'default')

    await Promise.resolve()
    await Promise.resolve()

    useChatStore.getState().applyGatewayEvent({
      type: 'message.complete',
      session_id: 'runtime-race',
      payload: { text: 'Final answer.' },
    })

    releaseHistory({
      count: 2,
      messages: [
        { row_id: 1, role: 'user', text: 'question', timestamp: 10 },
        { row_id: 2, role: 'assistant', text: 'Final answer.', timestamp: 11 },
      ],
    })
    await resumePromise

    const state = useChatStore.getState()
    expect(state.isStreaming).toBe(false)
    expect(state.messages.every((m) => !m.streaming)).toBe(true)
  })

  it('does not cache an in-flight streaming state as settled when switching away and re-entering after completion', async () => {
    let serverRunning = true
    let historyCalls = 0
    const client = makeClient((method, params) => {
      const sid = params.session_id
      if (method === 'session.resume') {
        if (sid === 'chat-b') {
          return {
            session_id: 'chat-b',
            stored_session_id: 'chat-b',
            messages: [],
            messages_omitted: true,
            message_count: 1,
            running: false,
            info: { title: 'Chat B' },
          }
        }
        return {
          session_id: 'chat-a',
          stored_session_id: 'chat-a',
          messages: [],
          messages_omitted: true,
          message_count: 2,
          running: serverRunning,
          info: { title: 'Chat A' },
        }
      }
      if (method === 'session.history') {
        if (sid === 'chat-b') {
          return {
            count: 1,
            messages: [{ row_id: 9, role: 'user', text: 'b', timestamp: 1 }],
          }
        }
        historyCalls += 1
        return {
          count: 2,
          messages: serverRunning
            ? [{ row_id: 1, role: 'user', text: 'a question', timestamp: 1 }]
            : [
                { row_id: 1, role: 'user', text: 'a question', timestamp: 1 },
                { row_id: 2, role: 'assistant', text: 'a reply done', timestamp: 2 },
              ],
        }
      }
      return {}
    })

    await useChatStore.getState().resumeSession(client, 'chat-a', 'default')
    expect(useChatStore.getState().isStreaming).toBe(true)

    serverRunning = false
    await useChatStore.getState().resumeSession(client, 'chat-b', 'default')

    // Re-entering Chat A must not paint or keep streaming:true from sessionCache.
    await useChatStore.getState().resumeSession(client, 'chat-a', 'default')
    const after = useChatStore.getState()
    expect(historyCalls).toBe(2)
    expect(after.isStreaming).toBe(false)
    expect(after.messages.every((m) => !m.streaming)).toBe(true)
    expect(after.messages[after.messages.length - 1]?.text).toBe('a reply done')
  })

  it('clears local isStreaming on same-session reconnect when server reports running:false', async () => {
    useChatStore.setState({
      activeSessionId: 'sid-same',
      storedSessionId: 'sid-same',
      isStreaming: true,
      messages: [
        { id: 'row-1', role: 'user', text: 'hi', timestamp: 1 },
        {
          id: 'assistant-stream-1',
          role: 'assistant',
          text: 'partial',
          timestamp: 2,
          streaming: true,
          tools: [{ id: 't1', name: 'terminal', status: 'running' }],
        },
      ],
    })

    const client = makeClient((method) => {
      if (method === 'session.resume') {
        return {
          session_id: 'sid-same',
          stored_session_id: 'sid-same',
          messages: [],
          messages_omitted: true,
          message_count: 2,
          running: false,
          info: { title: 'Same Chat' },
        }
      }
      if (method === 'session.history') {
        return {
          count: 2,
          messages: [
            { row_id: 1, role: 'user', text: 'hi', timestamp: 1 },
            { row_id: 2, role: 'assistant', text: 'partial completed', timestamp: 2 },
          ],
        }
      }
      return {}
    })

    await useChatStore.getState().resumeSession(client, 'sid-same', 'default')
    const after = useChatStore.getState()
    expect(after.isStreaming).toBe(false)
    expect(after.messages.every((m) => !m.streaming)).toBe(true)
    expect(
      after.messages.flatMap((m) => m.tools ?? []).every((t) => t.status !== 'running'),
    ).toBe(true)
  })

  it('does not resurrect streaming on tool-tail finished history and settles running tools on message.complete', async () => {
    useChatStore.setState({
      activeSessionId: 'sid-tool-tail',
      storedSessionId: 'sid-tool-tail',
      isStreaming: true,
      rawMessageCount: 1,
      messages: [
        { id: 'row-1', role: 'user', text: 'run', timestamp: 1 },
        {
          id: 'stream-1',
          role: 'assistant',
          text: 'Done.',
          timestamp: 2,
          streaming: true,
          tools: [{ id: 'missed-tc', name: 'read_file', status: 'running' }],
        },
      ],
    })

    useChatStore.getState().applyGatewayEvent({
      type: 'message.complete',
      session_id: 'sid-tool-tail',
      payload: { text: 'Done.' },
    })
    expect(useChatStore.getState().isStreaming).toBe(false)
    expect(useChatStore.getState().messages[1]?.tools?.[0]?.status).toBe('completed')

    const client = makeClient((method) => {
      if (method === 'session.history') {
        return {
          count: 3,
          messages: [
            { row_id: 1, role: 'user', text: 'run', timestamp: 1 },
            { row_id: 2, role: 'assistant', text: 'Checking', timestamp: 2 },
            { row_id: 3, role: 'tool', tool_call_id: 'tc-1', name: 'terminal', text: '{"ok":true}', timestamp: 3 },
          ],
        }
      }
      return {}
    })

    await useChatStore.getState().syncActiveSessionTranscript(client, 'default')
    const after = useChatStore.getState()
    expect(after.isStreaming).toBe(false)
    expect(after.messages.every((m) => !m.streaming)).toBe(true)
  })

  it('clears activeWorkers immediately when switching from a session with background workers to a finished chat', async () => {
    useChatStore.setState({
      activeSessionId: 'sid-workers',
      storedSessionId: 'sid-workers',
      activeWorkers: [{ id: 'w-1', kind: 'worker', label: 'subagent task' }],
      messages: [{ id: 'r-1', role: 'user', text: 'hi', timestamp: 1 }],
    })

    const client = makeClient((method) => {
      if (method === 'session.resume') {
        return {
          session_id: 'sid-finished',
          stored_session_id: 'sid-finished',
          messages: [],
          messages_omitted: true,
          message_count: 2,
          running: false,
          info: { title: 'Finished Chat' },
        }
      }
      if (method === 'session.history') {
        return {
          count: 2,
          messages: [
            { row_id: 1, role: 'user', text: 'hello', timestamp: 1 },
            { row_id: 2, role: 'assistant', text: 'Doing well.', timestamp: 2 },
          ],
        }
      }
      return {}
    })

    await useChatStore.getState().resumeSession(client, 'sid-finished', 'default')
    expect(useChatStore.getState().activeWorkers).toEqual([])
  })

  it('paints cached session immediately and queues live hydration when switching chats while reconnecting', async () => {
    putTranscriptCache('sid-offline-target', 'Cached Target', [
      { id: 'row-1', role: 'user', text: 'previous message', timestamp: 1 },
      { id: 'row-2', role: 'assistant', text: 'cached reply', timestamp: 2 },
    ])

    let rpcCalled = false
    const reconnectingClient = {
      connectionState: 'reconnecting',
      call: async () => {
        rpcCalled = true
        throw new Error('WebSocket not open')
      },
      forgetSession: () => {},
    } as unknown as HermesGatewayClient

    await useChatStore
      .getState()
      .resumeSession(reconnectingClient, 'sid-offline-target', 'default', 'Cached Target')

    const state = useChatStore.getState()
    expect(rpcCalled).toBe(false)
    expect(state.storedSessionId).toBe('sid-offline-target')
    expect(state.messages).toHaveLength(2)
    expect(state.isSwitchingSession).toBe(false)
    expect(state.error).toBeNull()
    expect(useChatStore.getState().consumePendingSessionOpen()).toEqual({
      sessionId: 'sid-offline-target',
      title: 'Cached Target',
      isCron: undefined,
    })
  })
})
