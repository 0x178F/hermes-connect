import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HermesGatewayClient } from '@/core/gateway/client'
import {
  GatewayRpcError,
  HermesGatewayClient as GatewayClient,
} from '@/core/gateway/client'
import {
  clearTranscriptCache,
  getTranscriptCache,
  putTranscriptCache,
} from '@/core/storage/transcriptCache'
import { invalidateSessionHydrations, useChatStore } from '@/store/useChatStore'
import { mapTranscriptToMessages } from '@/store/transcript'
import {
  FRAME_SAFE_ROWS,
  GIANT_SESSION_ROWS,
  TRANSCRIPT_COLD_OPEN_PAGE,
} from '@/store/chat/sessionLifecycle'
import { FakeWebSocket } from './helpers/fakeWebSocket'

// Session lifecycle contract: startNewSession transitions, switchModel rollback,
// resume timeout resilience, defer_history + cache-first resume, delta replay,
// and bounded session.transcript paging.

const mmkv = vi.hoisted(() => new Map<string, string>())
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }))
vi.mock('@/core/storage/mmkvStorage', () => ({
  zustandMMKVStorage: {
    getItem: (key: string) => mmkv.get(key) ?? null,
    setItem: (key: string, value: string) => {
      mmkv.set(key, value)
    },
    removeItem: (key: string) => {
      mmkv.delete(key)
    },
  },
  unlockSecureStorage: async () => {},
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

interface FakeClientOptions {
  resume?: (params: Record<string, unknown>) => Record<string, unknown>
  history?: () => Record<string, unknown>
  transcript?: (params: Record<string, unknown>) => Record<string, unknown>
}

function makeFakeClient(opts: FakeClientOptions = {}) {
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === 'session.resume') {
      const stored = String(params.session_id)
      if (opts.resume) return opts.resume(params)
      return {
        session_id: `runtime-${stored}`,
        stored_session_id: stored,
        session_key: stored,
        resumed: stored,
        message_count: 412,
        messages: [],
        hydrating: true,
        status: 'resuming',
        info: { model: 'test-model', provider: 'test-provider' },
        running: false,
        inflight: null,
      }
    }
    if (method === 'session.history') {
      if (opts.history) return opts.history()
      return { count: 0, messages: [] }
    }
    if (method === 'session.transcript') {
      if (opts.transcript) return opts.transcript(params)
      throw new GatewayRpcError('unknown method: session.transcript', -32601)
    }
    if (method === 'approval.received') return { acknowledged: true }
    throw new Error(`Unexpected RPC: ${method}`)
  })
  const client = { connectionState: 'open', call } as unknown as HermesGatewayClient
  const callsOf = (method: string) =>
    call.mock.calls.filter(([m]) => m === method) as unknown as Array<
      [string, Record<string, unknown>]
    >
  const paramsAt = (method: string, index: number) =>
    callsOf(method)[index]![1]
  return { client, call, callsOf, paramsAt }
}

function cachedPage() {
  return [
    { id: 'u-1', role: 'user' as const, text: 'cached question', timestamp: 1 },
    { id: 'a-1', role: 'assistant' as const, text: 'cached answer', timestamp: 2 },
  ]
}

describe('startNewSession transition and switchModel rollback', () => {
  beforeEach(() => {
    invalidateSessionHydrations()
    mmkv.clear()
    clearTranscriptCache()
    useChatStore.setState({
      activeSessionId: 'runtime-a',
      storedSessionId: 'stored-a',
      pendingApproval: null,
      pendingClarify: null,
      error: null,
      isSwitchingSession: false,
      isStreaming: false,
      messages: [],
      outbox: [],
      contextTokens: 0,
      rawMessageCount: 0,
      sessionTitle: 'Previous Chat',
      sessionInfo: { model: 'old-model', revision: 2, execution_generation: 4 },
      modelInventory: [{ slug: 'test', name: 'Test', models: ['old-model', 'new-model'] }],
    })
  })

  it('keeps the old transcript until session.create resolves', async () => {
    useChatStore.setState({
      messages: [{ id: 'm1', role: 'user', text: 'old message', timestamp: 1 }],
      pendingClarify: { prompt_id: 'q', request_id: 'q', question: 'q?' },
    })
    const creation = deferred<unknown>()
    const call = vi.fn(async (method: string) => {
      if (method === 'session.create') return creation.promise
      throw new Error(`Unexpected RPC: ${method}`)
    })
    const client = { connectionState: 'open', call } as unknown as HermesGatewayClient

    const pending = useChatStore.getState().startNewSession(client, 'default')
    void pending.catch(() => {})

    const switching = useChatStore.getState()
    expect(switching.isSwitchingSession).toBe(true)
    expect(switching.messages.map((m) => m.text)).toEqual(['old message'])
    expect(switching.pendingClarify?.request_id).toBe('q')
    expect(switching.sessionTitle).toBe('Previous Chat')

    creation.resolve({
      session_id: 'runtime-new',
      stored_session_id: 'stored-new',
      messages: [],
    })
    await pending
    const settled = useChatStore.getState()
    expect(settled.isSwitchingSession).toBe(false)
    expect(settled.activeSessionId).toBe('runtime-new')
    expect(settled.messages).toEqual([])
    expect(settled.pendingClarify).toBeNull()
  })

  it('reports a create rejection without discarding the current chat', async () => {
    const messages = [{ id: 'm1', role: 'user' as const, text: 'old message', timestamp: 1 }]
    useChatStore.setState({
      messages,
      rawMessageCount: 1,
      contextTokens: 42,
      isStreaming: true,
    })
    const call = vi.fn(async (method: string) => {
      if (method === 'session.create') throw new Error('boom')
      throw new Error(`Unexpected RPC: ${method}`)
    })
    const client = { connectionState: 'open', call } as unknown as HermesGatewayClient
    await expect(
      useChatStore.getState().startNewSession(client, 'default'),
    ).rejects.toThrow('boom')
    expect(useChatStore.getState()).toMatchObject({
      error: 'boom',
      activeSessionId: 'runtime-a',
      storedSessionId: 'stored-a',
      sessionTitle: 'Previous Chat',
      messages,
      rawMessageCount: 1,
      contextTokens: 42,
      isStreaming: true,
      isSwitchingSession: false,
    })
  })

  it('restores the previous header when switchModel mutate RPC fails', async () => {
    const call = vi.fn(async (method: string) => {
      if (method === 'session.mutate') throw new Error('rejected by server')
      throw new Error(`Unexpected RPC: ${method}`)
    })
    const client = { connectionState: 'open', call } as unknown as HermesGatewayClient

    await useChatStore.getState().switchModel(client, 'new-model', 'test', 'default')

    const state = useChatStore.getState()
    expect(state.sessionInfo?.model).toBe('old-model')
    expect(state.sessionInfo?.revision).toBe(2)
    expect(state.error).toBe('rejected by server')
  })

  it('keeps the optimistic header when switchModel RPC succeeds', async () => {
    const call = vi.fn(async (method: string) => {
      if (method === 'session.mutate') return { status: 'ok' }
      throw new Error(`Unexpected RPC: ${method}`)
    })
    const client = { connectionState: 'open', call } as unknown as HermesGatewayClient

    await useChatStore.getState().switchModel(client, 'new-model', 'test', 'default')
    expect(useChatStore.getState().sessionInfo?.model).toBe('new-model')
    expect(useChatStore.getState().error).toBeNull()
  })

  it('retries session.resume once on RPC timeout and clears stale errors when live events arrive', async () => {
    let resumeCalls = 0
    const call = vi.fn(async (method: string) => {
      if (method === 'session.resume') {
        resumeCalls += 1
        if (resumeCalls === 1) {
          throw new Error('RPC timeout (session.resume) after 45000ms')
        }
        return {
          session_id: 'runtime-a',
          stored_session_id: 'stored-a',
          messages: [],
          message_count: 1,
          running: true,
        }
      }
      if (method === 'session.history' || method === 'session.transcript') {
        return { rows: [], messages: [] }
      }
      return {}
    })
    const client = { connectionState: 'open', call } as unknown as HermesGatewayClient

    useChatStore.setState({
      activeSessionId: 'runtime-a',
      storedSessionId: 'stored-a',
      messages: [{ id: 'm1', role: 'user', text: 'hello', timestamp: 1 }],
      error: 'RPC timeout (session.resume) after 45000ms',
    })

    await useChatStore.getState().resumeSession(client, 'stored-a', 'default')
    expect(resumeCalls).toBe(2)
    expect(useChatStore.getState().error).toBeNull()

    useChatStore.setState({ error: 'RPC timeout (session.resume) after 45000ms' })
    useChatStore.getState().applyGatewayEvent({
      type: 'tool.start',
      session_id: 'runtime-a',
      payload: { tool_call_id: 'tc1', name: 'web_search' },
    })
    expect(useChatStore.getState().error).toBeNull()
  })
})

describe('defer_history and cache-first resume', () => {
  beforeEach(() => {
    invalidateSessionHydrations()
    mmkv.clear()
    clearTranscriptCache()
    useChatStore.setState({
      activeSessionId: null,
      storedSessionId: null,
      messages: [],
      outbox: [],
      isStreaming: false,
      isSwitchingSession: false,
      pendingApproval: null,
      pendingClarify: null,
      error: null,
      sessionInfo: null,
      modelInventory: [
        { slug: 'test-provider', name: 'Test', models: ['test-model'] },
      ],
    })
  })

  it('cache hit paints from cache and skips the session.history RPC', async () => {
    putTranscriptCache('stored-h', 'Cached session', cachedPage(), 412)
    const { client, callsOf, paramsAt } = makeFakeClient({
      history: () => ({ count: 412, messages: [{ role: 'user', text: 'wire' }] }),
    })

    await useChatStore
      .getState()
      .resumeSession(client, 'stored-h', 'default', 'Cached session')

    const resumes = callsOf('session.resume')
    expect(resumes).toHaveLength(1)
    expect(paramsAt('session.resume', 0)).toMatchObject({ defer_history: true })
    expect(callsOf('session.history')).toHaveLength(0)

    const state = useChatStore.getState()
    expect(state.error).toBeNull()
    expect(state.isSwitchingSession).toBe(false)
    expect(state.storedSessionId).toBe('stored-h')
    expect(state.messages.map((m) => m.text)).toEqual(['cached question', 'cached answer'])
    expect(state.rawMessageCount).toBe(412)
  })

  it('cache miss fetches the full history', async () => {
    const { client, callsOf, paramsAt } = makeFakeClient({
      resume: () => ({
        session_id: 'runtime-m',
        stored_session_id: 'stored-m',
        session_key: 'stored-m',
        message_count: 2,
        messages: [],
        hydrating: true,
        info: { model: 'test-model', provider: 'test-provider' },
      }),
      history: () => ({
        count: 2,
        messages: [
          { role: 'user', text: 'question', row_id: 1 },
          { role: 'assistant', text: 'answer', row_id: 2 },
        ],
      }),
    })

    await useChatStore.getState().resumeSession(client, 'stored-m')

    const histories = callsOf('session.history')
    expect(histories).toHaveLength(1)
    expect(paramsAt('session.history', 0)).toMatchObject({ session_id: 'runtime-m' })
    const state = useChatStore.getState()
    expect(state.error).toBeNull()
    expect(state.messages.map((m) => m.text)).toEqual(['question', 'answer'])
    expect(state.rawMessageCount).toBe(2)
  })

  it('huge session over the 16 MiB frame cap still opens via defer and delta', async () => {
    putTranscriptCache('stored-huge', 'Huge session', cachedPage())
    const { client, callsOf } = makeFakeClient({
      resume: () => ({
        session_id: 'runtime-huge',
        stored_session_id: 'stored-huge',
        session_key: 'stored-huge',
        // 5000 rows would exceed the tunnel frame cap if session.history were called.
        message_count: 5000,
        messages: [],
        hydrating: true,
        status: 'resuming',
        info: { model: 'test-model', provider: 'test-provider' },
        running: true,
        inflight: { assistant: 'partial live reply', streaming: true },
      }),
      history: () => {
        throw new Error('upstream frame cap exceeded (16 MiB)')
      },
    })

    await useChatStore
      .getState()
      .resumeSession(client, 'stored-huge', 'default', 'Huge session')

    expect(callsOf('session.history')).toHaveLength(0)
    const state = useChatStore.getState()
    expect(state.error).toBeNull()
    expect(state.isSwitchingSession).toBe(false)
    expect(state.rawMessageCount).toBe(5000)
    expect(state.isStreaming).toBe(true)
    expect(state.messages.map((m) => m.text)).toEqual([
      'cached question',
      'cached answer',
      'partial live reply',
    ])
    expect(state.messages[2]?.streaming).toBe(true)
  })

  it('old gateway rejecting defer_history retries without the flag (4001 / 4000 / -32602)', async () => {
    for (const code of [4001, 4000, -32602]) {
      invalidateSessionHydrations()
      useChatStore.setState({ messages: [], error: null })
      const { client, callsOf, paramsAt } = makeFakeClient({
        resume: (params) => {
          if (params.defer_history === true) {
            throw new GatewayRpcError(`invalid params: defer_history (${code})`, code)
          }
          return {
            session_id: 'runtime-old',
            stored_session_id: 'stored-old',
            session_key: 'stored-old',
            message_count: 2,
            messages: [
              { role: 'user', text: 'full prompt', row_id: 1 },
              { role: 'assistant', text: 'full reply', row_id: 2 },
            ],
            info: { model: 'test-model', provider: 'test-provider' },
          }
        },
        history: () => ({
          count: 2,
          messages: [
            { role: 'user', text: 'full prompt', row_id: 1 },
            { role: 'assistant', text: 'full reply', row_id: 2 },
          ],
        }),
      })

      await useChatStore.getState().resumeSession(client, 'stored-old')

      const resumes = callsOf('session.resume')
      expect(resumes).toHaveLength(2)
      expect(paramsAt('session.resume', 0)).toMatchObject({ defer_history: true })
      expect(paramsAt('session.resume', 1)).not.toHaveProperty('defer_history')
      const state = useChatStore.getState()
      expect(state.error).toBeNull()
      expect(state.messages.map((m) => m.text)).toEqual(['full prompt', 'full reply'])
      expect(state.rawMessageCount).toBe(2)
    }
  })

  it('delta replay applies missed deltas on reconnect and falls back to full sync on ring gap', async () => {
    vi.useFakeTimers()
    try {
      const gaps: string[] = []
      const sockets: FakeWebSocket[] = []
      const client = new GatewayClient({
        autoReconnect: true,
        socketFactory: (url: string) => {
          const socket = new FakeWebSocket(url)
          sockets.push(socket)
          return socket
        },
        onReplayGap: (sessionId) => {
          gaps.push(sessionId)
        },
      })

      await client.connect('http://100.64.0.1:9119', 'my-token')
      sockets[0]!.emitServerFrame({
        method: 'event',
        params: {
          type: 'message.delta',
          session_id: 'sid-live',
          seq: 3,
          payload: { text: 'chunk 3' },
        },
      })

      sockets[0]!.serverClose()
      await vi.advanceTimersByTimeAsync(1100)
      expect(sockets.length).toBe(2)

      const replayFrame = (socket: FakeWebSocket) =>
        socket.sent
          .map(
            (frame) =>
              JSON.parse(frame) as {
                id: string
                method: string
                params: Record<string, unknown>
              },
          )
          .find((parsed) => parsed.method === 'session.events.since')

      const replay1 = replayFrame(sockets[1]!)
      expect(replay1?.params).toMatchObject({
        session_id: 'sid-live',
        last_seen: 3,
      })
      sockets[1]!.emitServerFrame({
        jsonrpc: '2.0',
        id: replay1!.id,
        result: {
          events: [
            {
              type: 'message.delta',
              session_id: 'sid-live',
              seq: 4,
              payload: { text: 'chunk 4' },
            },
          ],
          latest_seq: 4,
          truncated: false,
        },
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(gaps).toEqual([])

      sockets[1]!.serverClose()
      await vi.advanceTimersByTimeAsync(2100)
      expect(sockets.length).toBe(3)
      const replay2 = replayFrame(sockets[2]!)
      expect(replay2?.params).toMatchObject({ last_seen: 4 })
      sockets[2]!.emitServerFrame({
        jsonrpc: '2.0',
        id: replay2!.id,
        result: { events: [], latest_seq: 9, truncated: true },
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(gaps).toEqual(['sid-live'])

      client.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('refetches history and re-stamps the disk cache when written at an older count', async () => {
    putTranscriptCache('stored-s', 'Stale', cachedPage(), 2)
    const rows = [
      { role: 'user', text: 'cached question', row_id: 1 },
      { role: 'assistant', text: 'cached answer', row_id: 2 },
      { role: 'user', text: 'desktop question', row_id: 3 },
      { role: 'assistant', text: 'desktop answer', row_id: 4 },
    ]
    const { client, callsOf } = makeFakeClient({
      resume: () => ({
        session_id: 'runtime-s',
        stored_session_id: 'stored-s',
        session_key: 'stored-s',
        message_count: 4,
        messages: [],
        info: { model: 'test-model', provider: 'test-provider' },
      }),
      history: () => ({ count: 4, messages: rows }),
    })

    await useChatStore.getState().resumeSession(client, 'stored-s')

    expect(callsOf('session.history')).toHaveLength(1)
    expect(useChatStore.getState().messages.map((m) => m.text)).toEqual([
      'cached question',
      'cached answer',
      'desktop question',
      'desktop answer',
    ])
    expect(getTranscriptCache('stored-s')?.messageCount).toBe(4)
  })

  it('refetches once for a legacy disk entry without a message count', async () => {
    putTranscriptCache('stored-l', 'Legacy entry', cachedPage())
    const { client, callsOf } = makeFakeClient({
      resume: () => ({
        session_id: 'runtime-l',
        stored_session_id: 'stored-l',
        session_key: 'stored-l',
        message_count: 2,
        messages: [],
        info: { model: 'test-model', provider: 'test-provider' },
      }),
    })
    await useChatStore.getState().resumeSession(client, 'stored-l')
    expect(callsOf('session.history')).toHaveLength(1)
  })

  it('in-memory session cache skips history on equal count and refetches on count change', async () => {
    const page = {
      count: 2,
      messages: [
        { role: 'user', text: 'question', row_id: 1 },
        { role: 'assistant', text: 'answer', row_id: 2 },
      ],
    }
    const resumeAt = (count: number) => (params: Record<string, unknown>) => {
      const stored = String(params.session_id)
      return {
        session_id: `runtime-${stored}`,
        stored_session_id: stored,
        session_key: stored,
        message_count: count,
        messages: [],
        info: { model: 'test-model', provider: 'test-provider' },
      }
    }
    const first = makeFakeClient({ resume: resumeAt(2), history: () => page })
    await useChatStore.getState().resumeSession(first.client, 'stored-r')
    await useChatStore.getState().resumeSession(first.client, 'stored-other')
    mmkv.clear()
    const same = makeFakeClient({ resume: resumeAt(2), history: () => page })
    await useChatStore.getState().resumeSession(same.client, 'stored-r')
    expect(same.callsOf('session.history')).toHaveLength(0)
    expect(useChatStore.getState().messages.map((m) => m.text)).toEqual([
      'question',
      'answer',
    ])

    await useChatStore.getState().resumeSession(same.client, 'stored-other')
    const moved = makeFakeClient({ resume: resumeAt(3), history: () => page })
    await useChatStore.getState().resumeSession(moved.client, 'stored-r')
    expect(moved.callsOf('session.history')).toHaveLength(1)
  })

  it('cold open of a big-but-frame-safe session with no cached page pulls once', async () => {
    const { client, callsOf } = makeFakeClient({
      resume: () => ({
        session_id: 'runtime-b',
        stored_session_id: 'stored-b',
        session_key: 'stored-b',
        message_count: GIANT_SESSION_ROWS + 1,
        messages: [],
        info: { model: 'test-model', provider: 'test-provider' },
      }),
      history: () => ({
        count: 2,
        messages: [
          { role: 'user', content: 'question' },
          { role: 'assistant', content: 'answer' },
        ],
      }),
    })
    await useChatStore.getState().resumeSession(client, 'stored-b')
    expect(callsOf('session.history')).toHaveLength(1)
    expect(useChatStore.getState().messages.map((m) => m.text)).toEqual([
      'question',
      'answer',
    ])
  })

  it('cache miss on a frame-unsafe session skips history with no error banner', async () => {
    const { client, callsOf } = makeFakeClient({
      resume: () => ({
        session_id: 'runtime-g',
        stored_session_id: 'stored-g',
        session_key: 'stored-g',
        message_count: FRAME_SAFE_ROWS + 1,
        messages: [],
        info: { model: 'test-model', provider: 'test-provider' },
      }),
      history: () => {
        throw new Error('upstream frame cap exceeded (16 MiB)')
      },
    })
    await useChatStore.getState().resumeSession(client, 'stored-g')
    expect(callsOf('session.history')).toHaveLength(0)
    const state = useChatStore.getState()
    expect(state.error).toBeNull()
    expect(state.messages).toEqual([])
    expect(state.rawMessageCount).toBe(FRAME_SAFE_ROWS + 1)
  })

  it('final sync on a giant session skips history pull and caches settled state', async () => {
    const { client, callsOf } = makeFakeClient()
    useChatStore.setState({
      activeSessionId: 'runtime-g',
      storedSessionId: 'stored-g',
      sessionTitle: 'Giant',
      rawMessageCount: 10000,
      messages: [
        ...cachedPage(),
        { id: 'q', role: 'user', text: 'queued', timestamp: 3, queued: true },
      ],
    })
    await useChatStore.getState().syncActiveSessionTranscript(client, 'default')
    expect(callsOf('session.history')).toHaveLength(0)
    const entry = getTranscriptCache('stored-g')
    expect(entry?.messageCount).toBe(10000)
    expect(entry?.messages.map((m) => m.text)).toEqual([
      'cached question',
      'cached answer',
    ])
  })

  it('preserves a queued outbox bubble across same-session resume on a cache hit', async () => {
    putTranscriptCache('S', 'Same session', cachedPage(), 412)
    useChatStore.setState({
      activeSessionId: 'runtime-S',
      storedSessionId: 'S',
      messages: [
        ...cachedPage(),
        { id: 'user-1', role: 'user', text: 'unsent', timestamp: 3, queued: true },
      ],
      outbox: [{ id: 'user-1', text: 'unsent', profile: 'default', sessionId: 'S' }],
    })
    const { client, callsOf } = makeFakeClient()
    await useChatStore.getState().resumeSession(client, 'S')
    expect(callsOf('session.history')).toHaveLength(0)
    const msgs = useChatStore.getState().messages
    expect(msgs.map((m) => m.id)).toEqual(['u-1', 'a-1', 'user-1'])
    expect(msgs[2]?.queued).toBe(true)
  })

  it('absorbs a queued bubble whose durable row has landed without duplicating', async () => {
    useChatStore.setState({
      activeSessionId: 'runtime-S2',
      storedSessionId: 'S2',
      messages: [
        { id: 'user-2', role: 'user', text: 'delivered', timestamp: 3, queued: true },
      ],
      outbox: [],
    })
    const { client } = makeFakeClient({
      resume: () => ({
        session_id: 'runtime-S2b',
        stored_session_id: 'S2',
        session_key: 'S2',
        message_count: 1,
        messages: [],
        info: { model: 'test-model', provider: 'test-provider' },
      }),
      history: () => ({
        count: 1,
        messages: [{ role: 'user', text: 'delivered', row_id: 1 }],
      }),
    })
    await useChatStore.getState().resumeSession(client, 'S2')
    expect(useChatStore.getState().messages.map((m) => m.text)).toEqual(['delivered'])
  })

  it('prunes the old runtime id replay watermark when resuming onto a new runtime id', async () => {
    useChatStore.setState({
      activeSessionId: 'rt-old',
      storedSessionId: 'stored-f',
      messages: [],
    })
    const { client } = makeFakeClient()
    const forgetSession = vi.fn()
    ;(client as unknown as { forgetSession: typeof forgetSession }).forgetSession =
      forgetSession
    await useChatStore.getState().resumeSession(client, 'stored-f')
    expect(useChatStore.getState().activeSessionId).toBe('runtime-stored-f')
    expect(forgetSession).toHaveBeenCalledWith('rt-old')
  })

  it('passes omit_messages alongside defer_history and refreshes stale large sessions via session.transcript', async () => {
    putTranscriptCache('stored-canon', 'Old title', cachedPage(), 310)
    const { client, callsOf, paramsAt } = makeFakeClient({
      resume: () => ({
        session_id: 'local-canon',
        stored_session_id: 'stored-canon',
        message_count: 336,
        messages: [],
        messages_omitted: true,
        prompts: [
          {
            kind: 'approval',
            prompt_id: 'prm-1',
            execution_generation: 7,
            command: 'cmd-1',
            description: 'Run command',
            choices: ['once', 'deny'],
          },
        ],
        info: {
          title: 'Server Session Title',
          model: 'test-model',
          provider: 'test-provider',
          context_length: 200_000,
          usage: { context_used: 142_500, context_max: 200_000 },
        },
        running: false,
      }),
      transcript: () => ({
        session_id: 'local-canon',
        rows: [
          {
            role: 'user',
            content:
              '[PRIOR CONTEXT — for reference only; not a new message]\nhidden summary',
            row_id: 1,
          },
          { role: 'user', text: 'new desktop question', row_id: 2 },
          {
            role: 'assistant',
            text: '',
            row_id: 3,
            tool_calls: [{ id: 'tc-1', function: { name: 'read_file' } }],
          },
          { role: 'tool', tool_call_id: 'tc-1', text: 'ok', row_id: 4 },
          { role: 'assistant', text: 'new desktop answer', row_id: 5 },
        ],
        next_cursor: 'cur-older',
      }),
      history: () => {
        throw new Error('session.history must not fire when session.transcript succeeds')
      },
    })

    await useChatStore.getState().resumeSession(client, 'stored-canon')

    expect(paramsAt('session.resume', 0)).toMatchObject({
      defer_history: true,
      omit_messages: true,
    })
    expect(callsOf('session.history')).toHaveLength(0)
    expect(callsOf('session.transcript')).toHaveLength(1)
    expect(paramsAt('session.transcript', 0)).toMatchObject({
      session_id: 'local-canon',
      order: 'latest',
      limit: TRANSCRIPT_COLD_OPEN_PAGE,
      inline_images: true,
    })

    const state = useChatStore.getState()
    expect(state.sessionTitle).toBe('Server Session Title')
    expect(state.contextTokens).toBe(142_500)
    expect(state.contextMaxTokens).toBe(200_000)
    expect(state.rawMessageCount).toBe(336)
    expect(state.messages.map((m) => m.text)).toEqual([
      'new desktop question',
      'new desktop answer',
    ])
    expect(state.messages[1]?.tools?.[0]?.name).toBe('read_file')
    expect(state.pendingApproval).toMatchObject({
      prompt_id: 'prm-1',
      command: 'cmd-1',
    })
    expect(state.sessionInfo?.execution_generation).toBe(7)
    expect(getTranscriptCache('stored-canon')?.messageCount).toBe(336)

    const second = makeFakeClient({
      resume: () => ({
        session_id: 'local-canon',
        stored_session_id: 'stored-canon',
        message_count: 336,
        messages: [],
        messages_omitted: true,
        info: { model: 'test-model', provider: 'test-provider' },
        running: false,
      }),
    })
    await useChatStore.getState().resumeSession(second.client, 'stored-canon')
    expect(second.callsOf('session.transcript')).toHaveLength(0)
    expect(second.callsOf('session.history')).toHaveLength(0)

    const third = makeFakeClient({
      resume: () => ({
        session_id: 'local-canon',
        stored_session_id: 'stored-canon',
        message_count: 336,
        messages: [],
        messages_omitted: true,
        info: { model: 'test-model', provider: 'test-provider' },
        running: true,
      }),
      transcript: () => ({
        session_id: 'local-canon',
        rows: [
          { role: 'user', text: 'live question', row_id: 6 },
          { role: 'assistant', text: 'live reply start', row_id: 7 },
        ],
      }),
    })
    await useChatStore.getState().resumeSession(third.client, 'stored-canon')
    expect(third.callsOf('session.transcript')).toHaveLength(1)
    expect(useChatStore.getState().isStreaming).toBe(true)
    expect(useChatStore.getState().messages.map((m) => m.text)).toEqual([
      'live question',
      'live reply start',
    ])
  })

  describe('cold-open tail page: parallel with resume, 40 rows', () => {
    const bigResume = (over: Partial<Record<string, unknown>> = {}) => ({
      session_id: 'runtime-p',
      stored_session_id: 'stored-p',
      session_key: 'stored-p',
      message_count: 900,
      messages: [],
      messages_omitted: true,
      info: { model: 'test-model', provider: 'test-provider' },
      running: false,
      ...over,
    })
    const tailRows = [
      { role: 'user', text: 'tail question', row_id: 41 },
      { role: 'assistant', text: 'tail answer', row_id: 42 },
    ]

    it('sends session.transcript in flight before session.resume resolves when uncached', async () => {
      let releaseResume: (v: unknown) => void = () => {}
      const resumeGate = new Promise((resolve) => {
        releaseResume = resolve
      })
      const order: string[] = []
      const call = vi.fn(async (method: string) => {
        order.push(method)
        if (method === 'session.resume') return resumeGate
        if (method === 'session.transcript') {
          return { session_id: 'stored-p', rows: tailRows, next_cursor: 'cur-older' }
        }
        if (method === 'session.history') throw new Error('must not fire')
        return { acknowledged: true }
      })
      const client = { connectionState: 'open', call } as unknown as HermesGatewayClient

      const pending = useChatStore.getState().resumeSession(client, 'stored-p')
      await Promise.resolve()
      await Promise.resolve()
      expect(order).toEqual(['session.transcript', 'session.resume'])
      releaseResume(bigResume())
      await pending

      expect(call.mock.calls.filter(([m]) => m === 'session.transcript')).toHaveLength(1)
      const state = useChatStore.getState()
      expect(state.rawMessageCount).toBe(900)
      expect(state.messages.map((m) => m.text)).toEqual(['tail question', 'tail answer'])
      expect(state.olderMessagesCursor).toBe('cur-older')
      expect(state.error).toBeNull()
    })

    it('discards prefetched page and refetches runtime id when resume resolves a different durable id', async () => {
      const ids: string[] = []
      const { client } = makeFakeClient({
        resume: () => ({
          session_id: 'runtime-real',
          stored_session_id: 'stored-real',
          session_key: 'stored-real',
          message_count: 900,
          messages: [],
          messages_omitted: true,
          info: { model: 'test-model', provider: 'test-provider' },
          running: false,
        }),
        transcript: (params) => {
          ids.push(String(params.session_id))
          return ids.length === 1
            ? { rows: [{ role: 'user', text: 'wrong session row', row_id: 1 }] }
            : { session_id: 'runtime-real', rows: tailRows, next_cursor: 'cur-real' }
        },
      })
      await useChatStore.getState().resumeSession(client, 'stored-alias')
      expect(ids).toEqual(['stored-alias', 'runtime-real'])
      expect(useChatStore.getState().messages.map((m) => m.text)).toEqual([
        'tail question',
        'tail answer',
      ])
      expect(useChatStore.getState().olderMessagesCursor).toBe('cur-real')
    })

    it('falls through to frame-safe history once without a second transcript dial if prefetch rejects', async () => {
      let transcriptDials = 0
      const { client, callsOf } = makeFakeClient({
        resume: () => ({ ...bigResume(), message_count: GIANT_SESSION_ROWS + 1 }),
        transcript: () => {
          transcriptDials += 1
          throw new GatewayRpcError('unknown method: session.transcript', -32601)
        },
        history: () => ({
          count: 2,
          messages: [
            { role: 'user', content: 'question' },
            { role: 'assistant', content: 'answer' },
          ],
        }),
      })
      await useChatStore.getState().resumeSession(client, 'stored-p')
      expect(transcriptDials).toBe(1)
      expect(callsOf('session.history')).toHaveLength(1)
      expect(useChatStore.getState().messages.map((m) => m.text)).toEqual([
        'question',
        'answer',
      ])
    })

    it('cache hit skips prefetch, transcript, and history RPCs', async () => {
      putTranscriptCache('stored-p', 'Title', cachedPage(), 900)
      const { client, callsOf } = makeFakeClient({ resume: () => bigResume() })
      await useChatStore.getState().resumeSession(client, 'stored-p')
      expect(callsOf('session.transcript')).toHaveLength(0)
      expect(callsOf('session.history')).toHaveLength(0)
      expect(useChatStore.getState().messages.map((m) => m.text)).toEqual([
        'cached question',
        'cached answer',
      ])
    })
  })

  it('pages backward through older messages via loadOlderMessages and stops at null next_cursor', async () => {
    const fake = makeFakeClient({
      resume: () => ({
        session_id: 'local-paged',
        stored_session_id: 'stored-paged',
        message_count: 300,
        messages: [],
        messages_omitted: true,
        info: { model: 'test-model', provider: 'test-provider' },
        running: false,
      }),
      transcript: (params) => {
        if (!params.cursor) {
          return {
            session_id: 'local-paged',
            rows: [
              { role: 'user', text: 'msg-3', row_id: 30 },
              { role: 'assistant', text: 'reply-3', row_id: 31 },
            ],
            next_cursor: 'cur-p2',
            reset: true,
          }
        }
        if (params.cursor === 'cur-p2') {
          return {
            session_id: 'local-paged',
            rows: [
              { role: 'user', text: 'msg-2', row_id: 20 },
              { role: 'assistant', text: 'reply-2', row_id: 21 },
            ],
            next_cursor: 'cur-p1',
            reset: false,
          }
        }
        return {
          session_id: 'local-paged',
          rows: [
            { role: 'user', text: 'msg-1', row_id: 10 },
            { role: 'assistant', text: 'reply-1', row_id: 11 },
          ],
          next_cursor: null,
          reset: false,
        }
      },
    })

    await useChatStore.getState().resumeSession(fake.client, 'stored-paged')
    expect(useChatStore.getState().olderMessagesCursor).toBe('cur-p2')
    expect(useChatStore.getState().messages.map((m) => m.text)).toEqual([
      'msg-3',
      'reply-3',
    ])

    await useChatStore.getState().loadOlderMessages(fake.client)
    expect(useChatStore.getState().olderMessagesCursor).toBe('cur-p1')
    expect(useChatStore.getState().messages.map((m) => m.text)).toEqual([
      'msg-2',
      'reply-2',
      'msg-3',
      'reply-3',
    ])

    await useChatStore.getState().loadOlderMessages(fake.client)
    expect(useChatStore.getState().olderMessagesCursor).toBeNull()
    expect(useChatStore.getState().messages.map((m) => m.text)).toEqual([
      'msg-1',
      'reply-1',
      'msg-2',
      'reply-2',
      'msg-3',
      'reply-3',
    ])

    const countBefore = fake.callsOf('session.transcript').length
    await useChatStore.getState().loadOlderMessages(fake.client)
    expect(fake.callsOf('session.transcript')).toHaveLength(countBefore)
  })

  it('auto-steps past an overlapping newest window when paging from a warm disk-cache open', async () => {
    putTranscriptCache(
      'stored-warm-giant',
      'Large Session',
      mapTranscriptToMessages(
        [
          { role: 'user', text: 'latest-q', row_id: 90 },
          { role: 'assistant', text: 'latest-a', row_id: 91 },
        ],
        false,
      ),
      260,
      900_000,
    )
    const fake = makeFakeClient({
      resume: () => ({
        session_id: 'local-warm-giant',
        stored_session_id: 'stored-warm-giant',
        message_count: 260,
        messages: [],
        messages_omitted: true,
        info: { model: 'test-model', provider: 'test-provider' },
        running: false,
      }),
      transcript: (params) => {
        if (!params.cursor) {
          return {
            session_id: 'local-warm-giant',
            rows: [
              { role: 'user', text: 'latest-q', row_id: 90 },
              { role: 'assistant', text: 'latest-a', row_id: 91 },
            ],
            next_cursor: 'cur-older',
            reset: true,
          }
        }
        return {
          session_id: 'local-warm-giant',
          rows: [
            { role: 'user', text: 'older-q', row_id: 50 },
            { role: 'assistant', text: 'older-a', row_id: 51 },
          ],
          next_cursor: null,
          reset: false,
        }
      },
    })

    await useChatStore.getState().resumeSession(fake.client, 'stored-warm-giant')
    expect(fake.callsOf('session.transcript')).toHaveLength(0)
    expect(useChatStore.getState().olderMessagesCursor).toBeUndefined()

    await useChatStore.getState().loadOlderMessages(fake.client)
    expect(fake.callsOf('session.transcript')).toHaveLength(2)
    expect(useChatStore.getState().olderMessagesCursor).toBeNull()
    expect(useChatStore.getState().messages.map((m) => m.text)).toEqual([
      'older-q',
      'older-a',
      'latest-q',
      'latest-a',
    ])
  })
})
