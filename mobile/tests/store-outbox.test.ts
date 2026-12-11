import { beforeEach, describe, expect, it, vi } from 'vitest'
import { GatewayRpcError, HermesGatewayClient } from '@/core/gateway/client'
import { translate } from '@/core/i18n/translate'
import { invalidateSessionHydrations, useChatStore } from '@/store/useChatStore'
import { FakeWebSocket } from './helpers/fakeWebSocket'

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }))
const disk = vi.hoisted(() => new Map<string, string>())
const write = vi.hoisted(() =>
  vi.fn((key: string, value: string) => {
    disk.set(key, value)
  }),
)
vi.mock('@/core/storage/mmkvStorage', () => ({
  zustandMMKVStorage: {
    getItem: (key: string) => disk.get(key) ?? null,
    setItem: write,
    removeItem: (key: string) => {
      disk.delete(key)
    },
  },
  unlockSecureStorage: async () => {},
}))

const chatKey = 'hermes-mobile-chat'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

function session(runtime: string, stored: string) {
  return {
    session_id: runtime,
    stored_session_id: stored,
    messages: [],
    info: { model: 'test-model', provider: 'test-provider' },
    running: true,
    inflight: { assistant: `${stored} live`, streaming: true },
  }
}

function makeClient(submit: (params: Record<string, unknown>) => Promise<unknown>) {
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === 'prompt.submit') return submit(params)
    if (method === 'session.resume') {
      const stored = String(params.session_id)
      return session(stored === 'stored-a' ? 'runtime-a2' : 'runtime-b', stored)
    }
    if (method === 'session.history') return { messages: [], count: 0 }
    throw new Error(`Unexpected RPC: ${method}`)
  })
  return {
    client: { connectionState: 'open', call } as unknown as HermesGatewayClient,
    call,
  }
}

beforeEach(() => {
  invalidateSessionHydrations()
  disk.clear()
  write.mockClear()
  useChatStore.setState({
    ...useChatStore.getInitialState(),
    activeSessionId: 'runtime-a',
    storedSessionId: 'stored-a',
    messages: [],
    outbox: [],
    approvalIntents: [],
    isStreaming: false,
    isSwitchingSession: false,
    pendingApproval: null,
    pendingClarify: null,
    error: null,
    modelInventory: [{ slug: 'test-provider', name: 'Test', models: ['test-model'] }],
  })
})

describe('outbox ownership', () => {
  it('stops an old flush after scope reset without removing new queued entries', async () => {
    const pending = deferred<unknown>()
    const { client, call } = makeClient(async () => {
      if (call.mock.calls.filter(([method]) => method === 'prompt.submit').length === 1) {
        return pending.promise
      }
      return { status: 'ok' }
    })
    useChatStore.setState({
      outbox: [
        { id: 'queue-1', text: 'old first', profile: 'old-profile', sessionId: 'stored-a' },
        { id: 'queue-2', text: 'old second', profile: 'old-profile', sessionId: 'stored-a' },
      ],
    })
    const flushing = useChatStore.getState().flushOutbox(client, 'old-profile')
    invalidateSessionHydrations()
    const newOutbox = [
      { id: 'queue-1', text: 'new scope draft', profile: 'new-profile', sessionId: 'stored-a' },
    ]
    const messages = [
      {
        id: 'queue-1',
        text: 'new scope draft',
        role: 'user' as const,
        timestamp: 1,
        queued: true,
      },
    ]
    useChatStore.setState({ outbox: newOutbox, messages })
    pending.resolve({ status: 'ok' })
    await flushing
    expect(call.mock.calls.filter(([method]) => method === 'prompt.submit')).toHaveLength(1)
    expect(useChatStore.getState().outbox).toBe(newOutbox)
    expect(useChatStore.getState().messages).toBe(messages)
  })

  it('does not repopulate a reset scope when the old prompt rejects', async () => {
    const pending = deferred<unknown>()
    const { client } = makeClient(() => pending.promise)
    const sending = useChatStore.getState().sendMessage(client, 'old scope draft')
    invalidateSessionHydrations()
    const messages = [
      {
        id: 'new-scope',
        role: 'assistant' as const,
        text: 'new scope',
        timestamp: 1,
        streaming: true,
      },
    ]
    useChatStore.setState({
      outbox: [],
      messages,
      isStreaming: true,
      error: 'new scope error',
    })
    pending.reject(new Error('old scope failure'))
    await sending
    expect(useChatStore.getState().outbox).toEqual([])
    expect(useChatStore.getState().messages).toBe(messages)
    expect(useChatStore.getState().isStreaming).toBe(true)
    expect(useChatStore.getState().error).toBe('new scope error')
  })

  it('keeps a late A rejection queued for A without changing the B screen', async () => {
    const pending = deferred<unknown>()
    const { client, call } = makeClient(() => pending.promise)
    const sending = useChatStore.getState().sendMessage(client, 'A draft')
    await useChatStore.getState().resumeSession(client, 'stored-b')
    useChatStore.setState({ error: 'B owns this error' })
    const b = useChatStore.getState()
    pending.reject(new Error('A failed'))
    await sending
    await Promise.resolve()
    await Promise.resolve()
    expect(useChatStore.getState().outbox).toEqual([
      expect.objectContaining({ text: 'A draft', sessionId: 'stored-a' }),
    ])
    expect(useChatStore.getState().messages).toBe(b.messages)
    expect(useChatStore.getState().isStreaming).toBe(true)
    expect(useChatStore.getState().error).toBe('B owns this error')
    await useChatStore.getState().flushOutbox(client)
    expect(call.mock.calls.filter(([method]) => method === 'prompt.submit')).toHaveLength(1)
    const retried: Record<string, unknown>[] = []
    const retry = makeClient(async (params) => {
      retried.push(params)
      return { status: 'ok' }
    })
    await useChatStore.getState().resumeSession(retry.client, 'stored-a')
    await vi.waitFor(() => {
      expect(retried).toEqual([
        expect.objectContaining({ session_id: 'runtime-a2', text: 'A draft' }),
      ])
      expect(useChatStore.getState().outbox).toEqual([])
    })
  })

  it('flushes an offline-queued message after resume mints a new runtime id', async () => {
    useChatStore.setState({ activeSessionId: 'rtA', storedSessionId: 'S', messages: [] })
    const offline = {
      connectionState: 'closed',
      call: vi.fn(),
    } as unknown as HermesGatewayClient
    await useChatStore.getState().sendMessage(offline, 'queued offline')
    expect(useChatStore.getState().outbox).toEqual([
      expect.objectContaining({ text: 'queued offline', sessionId: 'S' }),
    ])
    const submitted: Record<string, unknown>[] = []
    const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'session.resume') {
        return {
          session_id: 'rtB',
          stored_session_id: 'S',
          messages: [],
          info: { model: 'test-model', provider: 'test-provider' },
        }
      }
      if (method === 'session.history') return { messages: [], count: 0 }
      if (method === 'prompt.submit') {
        submitted.push(params)
        return { status: 'ok' }
      }
      throw new Error(`Unexpected RPC: ${method}`)
    })
    const client = { connectionState: 'open', call } as unknown as HermesGatewayClient
    await useChatStore.getState().resumeSession(client, 'S')
    expect(useChatStore.getState().activeSessionId).toBe('rtB')
    await useChatStore.getState().flushOutbox(client)
    expect(submitted).toEqual([
      expect.objectContaining({ session_id: 'rtB', text: 'queued offline' }),
    ])
    expect(useChatStore.getState().outbox).toEqual([])
  })

  it('reuses the same submission_id when a lost prompt.submit retries', async () => {
    let rejectFirst!: (error: Error) => void
    const firstCall = new Promise<never>((_yes, no) => {
      rejectFirst = no
    })
    const sent: Array<Record<string, unknown>> = []
    let attempt = 0
    useChatStore.setState({ activeSessionId: 's-1', storedSessionId: 'st-1' })
    const client = {
      connectionState: 'open',
      call: (method: string, params: Record<string, unknown>) => {
        if (method !== 'prompt.submit') return Promise.resolve({})
        sent.push(params)
        attempt += 1
        return attempt === 1 ? firstCall : Promise.resolve({})
      },
    } as unknown as HermesGatewayClient

    const first = useChatStore.getState().sendMessage(client, 'idempotent message')
    void first.catch(() => {})
    await Promise.resolve()
    rejectFirst(new Error('response lost'))
    await first.catch(() => {})

    const entry = useChatStore.getState().outbox[0]
    expect(entry?.submissionId).toBeTruthy()
    expect(sent[0]?.submission_id).toBe(entry?.submissionId)

    await useChatStore.getState().flushOutbox(client)
    expect(sent[1]?.submission_id).toBe(entry?.submissionId)
    expect(sent[1]?.text).toBe('idempotent message')
  })

  it('sets the store error and keeps the entry when flushOutbox submit rejects', async () => {
    const { client } = makeClient(() => Promise.reject(new Error('transport down')))
    useChatStore.setState({
      activeSessionId: 'runtime',
      storedSessionId: 'stored',
      outbox: [{ id: 'u1', text: 'hello', profile: 'default', sessionId: 'stored' }],
      messages: [
        { id: 'u1', role: 'user', text: 'hello', timestamp: 1, queued: true },
      ],
    })
    await useChatStore.getState().flushOutbox(client)
    expect(useChatStore.getState().error).toBe(translate('errors.outboxFailed'))
    expect(useChatStore.getState().outbox).toHaveLength(1)
  })
})

describe('persisted outbox and approval intents', () => {
  it('persists queued outbox entries and approval intents with the snapshot', () => {
    useChatStore.setState({
      activeSessionId: 'runtime',
      storedSessionId: 'stored',
      messages: [
        { id: 'u1', role: 'user', text: 'Queued question', timestamp: 1, queued: true },
      ],
      outbox: [
        { id: 'u1', text: 'Queued question', profile: 'default', sessionId: 'stored' },
      ],
      approvalIntents: [{ sessionId: 'stored', promptId: 'srq-1', choice: 'once' as const }],
    })
    const persisted = JSON.parse(disk.get(chatKey)!)
    expect(persisted.state.outbox).toEqual([
      { id: 'u1', text: 'Queued question', profile: 'default', sessionId: 'stored' },
    ])
    expect(persisted.state.approvalIntents).toEqual([
      { sessionId: 'stored', promptId: 'srq-1', choice: 'once' },
    ])
  })

  it('drops malformed persisted queue entries on hydration', async () => {
    disk.set(
      chatKey,
      JSON.stringify({
        state: {
          activeSessionId: 'stored',
          outbox: [{ id: 'ok', text: 'hi', profile: 'default' }, { text: 'no-id' }, 'junk'],
          approvalIntents: [{ sessionId: 's', choice: 'once' }, { choice: 'deny' }, 5],
        },
        version: 1,
      }),
    )
    await useChatStore.persist.rehydrate()
    const state = useChatStore.getState()
    expect(state.activeSessionId).toBe('stored')
    expect(state.outbox).toEqual([{ id: 'ok', text: 'hi', profile: 'default' }])
    expect(state.approvalIntents).toEqual([{ sessionId: 's', choice: 'once' }])
  })
})

describe('offline outbox flush over WebSocket', () => {
  it('queues a prompt while disconnected and flushes it on reconnect', async () => {
    let activeSocket: FakeWebSocket | null = null
    const client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: (url) => {
        activeSocket = new FakeWebSocket(url)
        return activeSocket
      },
    })
    client.onAny((event) => {
      useChatStore.getState().applyGatewayEvent(event)
    })
    await client.connect('http://100.64.0.1:9119', 'my-token')

    useChatStore.setState({
      activeSessionId: 'sid-outbox-1',
      storedSessionId: 'stored-outbox-1',
      messages: [],
      isStreaming: false,
      outbox: [],
    })

    activeSocket!.close(1006, 'connection lost')
    expect(client.connectionState).toBe('closed')

    const sentBeforeQueue = activeSocket!.sent.length
    await useChatStore.getState().sendMessage(client, 'Queued message', 'default')

    const queuedMsgs = useChatStore.getState().messages
    expect(queuedMsgs).toHaveLength(1)
    expect(queuedMsgs[0]!.queued).toBe(true)
    expect(queuedMsgs[0]!.text).toBe('Queued message')
    expect(activeSocket!.sent.length).toBe(sentBeforeQueue)
    expect(useChatStore.getState().outbox).toHaveLength(1)

    await client.connect('http://100.64.0.1:9119', 'my-token')
    expect(client.connectionState).toBe('open')

    const flushPromise = useChatStore.getState().flushOutbox(client, 'default')
    const flushFrames = activeSocket!.sent
      .slice(sentBeforeQueue)
      .map((data) => JSON.parse(data) as { id: string; method?: string })
    const submit = flushFrames.find((f) => f.method === 'prompt.submit')
    expect(submit?.method).toBe('prompt.submit')
    const parsedSubmit = submit as unknown as {
      id: string
      params: { text: string; session_id: string }
    }
    expect(parsedSubmit.params.text).toBe('Queued message')
    expect(parsedSubmit.params.session_id).toBe('sid-outbox-1')
    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      id: parsedSubmit.id,
      result: { status: 'streaming' },
    })
    await flushPromise

    const flushed = useChatStore.getState().messages
    expect(flushed).toHaveLength(1)
    expect(flushed[0]!.queued).toBe(false)
    expect(useChatStore.getState().outbox).toHaveLength(0)
    client.disconnect()
  })

  it('drains queued messages after startNewSession creates a session', async () => {
    let activeSocket: FakeWebSocket | null = null
    const client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: (url) => {
        activeSocket = new FakeWebSocket(url)
        return activeSocket
      },
    })

    useChatStore.setState({
      activeSessionId: null,
      storedSessionId: null,
      messages: [],
      isStreaming: false,
      outbox: [],
    })
    await useChatStore.getState().sendMessage(client, 'queued while offline', 'default')
    expect(useChatStore.getState().outbox).toHaveLength(1)

    client.onAny((event) => {
      useChatStore.getState().applyGatewayEvent(event)
    })
    await client.connect('http://100.64.0.1:9119', 'my-token')
    const created = useChatStore.getState().startNewSession(client, 'default')
    const createReq = JSON.parse(activeSocket!.sent[0]!) as { id: string; method: string }
    expect(createReq.method).toBe('session.create')
    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      id: createReq.id,
      result: { session_id: 'sid-flush-1', stored_session_id: 's-1', messages: [] },
    })
    await created
    await new Promise<void>((resolve) => setTimeout(resolve, 10))

    const submitReq = activeSocket!.sent
      .map((raw) => JSON.parse(raw) as { id: string; method?: string })
      .find((f) => f.method === 'prompt.submit')
    expect(submitReq).toBeDefined()
    activeSocket!.emitServerFrame({
      jsonrpc: '2.0',
      id: submitReq!.id,
      result: { status: 'ok' },
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 20))

    expect(useChatStore.getState().outbox).toHaveLength(0)
    const submitted = activeSocket!.sent
      .map((raw) => JSON.parse(raw) as { method?: string; params?: { text?: string } })
      .find((f) => f.method === 'prompt.submit')
    expect(submitted?.params?.text).toBe('queued while offline')
    client.disconnect()
  })

  it('holds flushOutbox during same-session resumeSession reconnect and drains after session.resume resolves', async () => {
    const resumePending = deferred<ReturnType<typeof session>>()
    const calls: string[] = []
    const call = vi.fn(async (method: string) => {
      calls.push(method)
      if (method === 'session.resume') return resumePending.promise
      if (method === 'session.history') return { messages: [], count: 0 }
      if (method === 'prompt.submit') return { status: 'ok' }
      throw new Error(`Unexpected RPC: ${method}`)
    })
    const client = { connectionState: 'open', call } as unknown as HermesGatewayClient

    useChatStore.setState({
      activeSessionId: 'runtime-a',
      storedSessionId: 'stored-a',
      messages: [{ id: 'm1', role: 'user', text: 'earlier', timestamp: 1 }],
      outbox: [
        { id: 'q-1', text: 'retry after reconnect', profile: 'default', sessionId: 'stored-a' },
      ],
      error: translate('errors.outboxFailed'),
    })

    const resuming = useChatStore.getState().resumeSession(client, 'stored-a', 'default')
    // Simulates GatewayProvider's open-effect firing before session.resume settles.
    await useChatStore.getState().flushOutbox(client, 'default')
    expect(calls.filter((m) => m === 'prompt.submit')).toHaveLength(0)

    resumePending.resolve({
      ...session('runtime-a2', 'stored-a'),
      running: false,
      inflight: undefined as never,
    })
    await resuming
    await vi.waitFor(() => {
      expect(calls.filter((m) => m === 'prompt.submit')).toHaveLength(1)
    })
    expect(useChatStore.getState().outbox).toHaveLength(0)
    expect(useChatStore.getState().error).toBeNull()
  })

  it('waits for an in-flight same-session resume before sendMessage submits', async () => {
    const resumePending = deferred<ReturnType<typeof session>>()
    const order: string[] = []
    const submittedParams: unknown[] = []
    const call = vi.fn(async (method: string, params?: unknown) => {
      order.push(method)
      if (method === 'session.resume') return resumePending.promise
      if (method === 'session.transcript') return { rows: [], next_cursor: null }
      if (method === 'session.history') return { messages: [], count: 0 }
      if (method === 'prompt.submit') {
        submittedParams.push(params)
        return { status: 'ok' }
      }
      throw new Error(`Unexpected RPC: ${method}`)
    })
    const client = { connectionState: 'open', call } as unknown as HermesGatewayClient

    useChatStore.setState({
      activeSessionId: 'runtime-a',
      storedSessionId: 'stored-a',
      messages: [{ id: 'm1', role: 'user', text: 'earlier', timestamp: 1 }],
    })

    const resuming = useChatStore.getState().resumeSession(client, 'stored-a', 'default')
    const sending = useChatStore.getState().sendMessage(client, 'hello right after reconnect', 'default')
    await Promise.resolve()
    expect(order).toContain('session.resume')
    expect(order).not.toContain('prompt.submit')

    resumePending.resolve({
      ...session('runtime-a2', 'stored-a'),
      running: false,
      inflight: undefined as never,
    })
    await Promise.all([resuming, sending])
    expect(order.indexOf('session.resume')).toBeLessThan(order.indexOf('prompt.submit'))
    expect(submittedParams).toEqual([
      expect.objectContaining({ session_id: 'runtime-a2', text: 'hello right after reconnect' }),
    ])
  })

  it('aborts sendMessage if the user switches sessions while waiting for an in-flight resume', async () => {
    const resumeA = deferred<ReturnType<typeof session>>()
    const call = vi.fn(async (method: string, params?: { session_id?: string }) => {
      if (method === 'session.resume' && params?.session_id === 'stored-a') return resumeA.promise
      if (method === 'session.resume' && params?.session_id === 'stored-b') {
        return { ...session('runtime-b', 'stored-b'), running: false, inflight: undefined as never }
      }
      if (method === 'session.history') return { messages: [], count: 0 }
      if (method === 'prompt.submit') return { status: 'ok' }
      throw new Error(`Unexpected RPC: ${method}`)
    })
    const client = { connectionState: 'open', call } as unknown as HermesGatewayClient

    useChatStore.setState({
      activeSessionId: 'runtime-a',
      storedSessionId: 'stored-a',
      messages: [{ id: 'm1', role: 'user', text: 'earlier', timestamp: 1 }],
    })
    const firstResume = useChatStore.getState().resumeSession(client, 'stored-a', 'default')
    const sendToA = useChatStore.getState().sendMessage(client, 'secret for A', 'default')
    await Promise.resolve()

    await useChatStore.getState().resumeSession(client, 'stored-b', 'default')
    resumeA.resolve({ ...session('runtime-a2', 'stored-a'), running: false, inflight: undefined as never })

    await firstResume
    await expect(sendToA).rejects.toThrow('Session changed before send')
    expect(call.mock.calls.filter(([m]) => m === 'prompt.submit')).toHaveLength(0)
  })

  it('releases the superseded resume hold so a newer session flushes its outbox', async () => {
    const resumeA = deferred<ReturnType<typeof session>>()
    const submitted: Array<{ session_id?: string; text?: string }> = []
    const call = vi.fn(async (method: string, params?: { session_id?: string; text?: string }) => {
      if (method === 'session.resume' && params?.session_id === 'stored-a') return resumeA.promise
      if (method === 'session.resume' && params?.session_id === 'stored-b') {
        return { ...session('runtime-b', 'stored-b'), running: false, inflight: undefined as never }
      }
      if (method === 'session.history') return { messages: [], count: 0 }
      if (method === 'prompt.submit') {
        submitted.push(params ?? {})
        return { status: 'ok' }
      }
      throw new Error(`Unexpected RPC: ${method}`)
    })
    const client = { connectionState: 'open', call } as unknown as HermesGatewayClient

    useChatStore.setState({
      activeSessionId: 'runtime-a',
      storedSessionId: 'stored-a',
      outbox: [{ id: 'q-b', text: 'queued for B', profile: 'default', sessionId: 'stored-b' }],
    })
    const firstResume = useChatStore.getState().resumeSession(client, 'stored-a', 'default')
    await useChatStore.getState().resumeSession(client, 'stored-b', 'default')

    await vi.waitFor(() => {
      expect(submitted).toEqual([expect.objectContaining({ session_id: 'runtime-b', text: 'queued for B' })])
    })
    resumeA.resolve({ ...session('runtime-a2', 'stored-a'), running: false, inflight: undefined as never })
    await firstResume
  })

  it('clears only outboxFailed on flushOutbox and preserves historyUnavailable', async () => {
    const call = vi.fn(async (method: string) => {
      if (method === 'prompt.submit') return { status: 'ok' }
      throw new Error(`Unexpected RPC: ${method}`)
    })
    const client = { connectionState: 'open', call } as unknown as HermesGatewayClient

    useChatStore.setState({
      activeSessionId: 'runtime-a',
      storedSessionId: 'stored-a',
      outbox: [{ id: 'q-1', text: 'first', profile: 'default', sessionId: 'stored-a' }],
      error: translate('errors.outboxFailed'),
    })
    await useChatStore.getState().flushOutbox(client, 'default')
    expect(useChatStore.getState().error).toBeNull()

    useChatStore.setState({
      outbox: [{ id: 'q-2', text: 'second', profile: 'default', sessionId: 'stored-a' }],
      error: translate('errors.historyUnavailable'),
    })
    await useChatStore.getState().flushOutbox(client, 'default')
    expect(useChatStore.getState().error).toBe(translate('errors.historyUnavailable'))
  })

  it('drains queued outbox entries before sending a newer message in the same session', async () => {
    const texts: string[] = []
    const call = vi.fn(async (method: string, params?: { text?: string }) => {
      if (method === 'prompt.submit') {
        texts.push(params?.text ?? '')
        return { status: 'ok' }
      }
      throw new Error(`Unexpected RPC: ${method}`)
    })
    const client = { connectionState: 'open', call } as unknown as HermesGatewayClient

    useChatStore.setState({
      activeSessionId: 'runtime-a',
      storedSessionId: 'stored-a',
      outbox: [{ id: 'q-1', text: 'older queued', profile: 'default', sessionId: 'stored-a' }],
    })
    await useChatStore.getState().sendMessage(client, 'newer message', 'default')
    expect(texts).toEqual(['older queued', 'newer message'])
  })

  it('normalizes persisted empty attachments arrays to null when flushing outbox', async () => {
    const submitted: Array<Record<string, unknown>> = []
    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'prompt.submit') {
        submitted.push(params ?? {})
        return { status: 'ok' }
      }
      throw new Error(`Unexpected RPC: ${method}`)
    })
    const client = { connectionState: 'open', call } as unknown as HermesGatewayClient

    useChatStore.setState({
      activeSessionId: 'runtime-a',
      storedSessionId: 'stored-a',
      outbox: [
        { id: 'q-empty', text: 'legacy queued', profile: 'default', sessionId: 'stored-a', attachments: [] },
      ],
    })
    await useChatStore.getState().flushOutbox(client, 'default')
    expect(submitted).toEqual([
      expect.objectContaining({ session_id: 'runtime-a', text: 'legacy queued', attachments: null }),
    ])
  })

  it('does not queue permanent invalid_params errors and drops poison outbox entries without blocking later sends', async () => {
    const texts: string[] = []
    const call = vi.fn(async (method: string, params?: { text?: string }) => {
      if (method === 'prompt.submit') {
        texts.push(params?.text ?? '')
        if (params?.text === 'bad-once' || params?.text === 'poison') {
          throw new GatewayRpcError('invalid_params', 4001)
        }
        return { status: 'ok' }
      }
      throw new Error(`Unexpected RPC: ${method}`)
    })
    const client = { connectionState: 'open', call } as unknown as HermesGatewayClient

    useChatStore.setState({
      activeSessionId: 'runtime-a',
      storedSessionId: 'stored-a',
      messages: [],
      outbox: [],
    })
    await useChatStore.getState().sendMessage(client, 'bad-once', 'default')
    await vi.waitFor(() => {
      expect(useChatStore.getState().error).toBe('invalid_params')
    })
    expect(useChatStore.getState().outbox).toEqual([])

    useChatStore.setState({
      outbox: [
        { id: 'q-poison', text: 'poison', profile: 'default', sessionId: 'stored-a' },
        { id: 'q-good', text: 'after poison', profile: 'default', sessionId: 'stored-a' },
      ],
    })
    await useChatStore.getState().flushOutbox(client, 'default')
    expect(texts).toEqual(['bad-once', 'poison', 'after poison'])
    expect(useChatStore.getState().outbox).toEqual([])
  })

  it('waits for an in-flight flushOutbox started by resumeSession before sending a newer message', async () => {
    const resumePending = deferred<ReturnType<typeof session>>()
    const firstSubmit = deferred<{ status: string }>()
    const submitted: string[] = []
    const call = vi.fn(async (method: string, params?: { text?: string }) => {
      if (method === 'session.resume') return resumePending.promise
      if (method === 'session.history') return { messages: [], count: 0 }
      if (method === 'prompt.submit') {
        const txt = params?.text ?? ''
        submitted.push(txt)
        if (txt === 'queued-1') return firstSubmit.promise
        return { status: 'ok' }
      }
      throw new Error(`Unexpected RPC: ${method}`)
    })
    const client = { connectionState: 'open', call } as unknown as HermesGatewayClient

    useChatStore.setState({
      activeSessionId: 'runtime-a',
      storedSessionId: 'stored-a',
      messages: [{ id: 'm1', role: 'user', text: 'earlier', timestamp: 1 }],
      outbox: [{ id: 'q-1', text: 'queued-1', profile: 'default', sessionId: 'stored-a' }],
    })
    const resuming = useChatStore.getState().resumeSession(client, 'stored-a', 'default')
    const sending = useChatStore.getState().sendMessage(client, 'newer-2', 'default')
    resumePending.resolve({ ...session('runtime-a2', 'stored-a'), running: false, inflight: undefined as never })
    await resuming
    await vi.waitFor(() => expect(submitted).toEqual(['queued-1']))
    expect(submitted).toEqual(['queued-1'])

    firstSubmit.resolve({ status: 'ok' })
    await sending
    expect(submitted).toEqual(['queued-1', 'newer-2'])
  })

  it('rejects sendMessage without submitting when an in-flight same-session resume fails', async () => {
    const resumePending = deferred<ReturnType<typeof session>>()
    const call = vi.fn(async (method: string) => {
      if (method === 'session.resume') return resumePending.promise
      if (method === 'prompt.submit') return { status: 'ok' }
      throw new Error(`Unexpected RPC: ${method}`)
    })
    const client = { connectionState: 'open', call } as unknown as HermesGatewayClient

    useChatStore.setState({
      activeSessionId: 'runtime-a',
      storedSessionId: 'stored-a',
      messages: [{ id: 'm1', role: 'user', text: 'earlier', timestamp: 1 }],
    })
    const resuming = useChatStore.getState().resumeSession(client, 'stored-a', 'default')
    const sending = useChatStore.getState().sendMessage(client, 'should not hit dead runtime', 'default')
    resumePending.reject(new Error('resume failed'))

    await expect(resuming).rejects.toThrow('resume failed')
    await expect(sending).rejects.toThrow('resume failed')
    expect(call.mock.calls.filter(([m]) => m === 'prompt.submit')).toHaveLength(0)
  })

  it('preserves an earlier empty streaming bubble when a follow-up send fails', async () => {
    const call = vi.fn(async (method: string) => {
      if (method === 'prompt.submit') throw new Error('temporary network drop')
      throw new Error(`Unexpected RPC: ${method}`)
    })
    const client = { connectionState: 'open', call } as unknown as HermesGatewayClient

    useChatStore.setState({
      activeSessionId: 'runtime-a',
      storedSessionId: 'stored-a',
      isStreaming: true,
      messages: [
        { id: 'u1', role: 'user', text: 'first', timestamp: 1 },
        { id: 'assistant-stream-u1', role: 'assistant', text: '', timestamp: 2, streaming: true },
      ],
    })
    await useChatStore.getState().sendMessage(client, 'follow-up', 'default')
    await vi.waitFor(() => {
      expect(useChatStore.getState().outbox).toHaveLength(1)
    })
    expect(useChatStore.getState().messages.some((m) => m.id === 'assistant-stream-u1')).toBe(true)
    expect(useChatStore.getState().isStreaming).toBe(true)
  })

  it('preserves FIFO order behind a queued blank-draft message when creating a new session', async () => {
    const submitted: string[] = []
    let failFirst = true
    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'session.create') return session('rt-new', 'stored-new')
      if (method === 'prompt.submit') {
        const text = String(params?.text ?? '')
        submitted.push(text)
        if (failFirst) {
          failFirst = false
          throw new Error('temporary network drop')
        }
        return { status: 'ok' }
      }
      throw new Error(`Unexpected RPC: ${method}`)
    })
    const client = { connectionState: 'open', call } as unknown as HermesGatewayClient

    useChatStore.setState({
      activeSessionId: null,
      storedSessionId: null,
      messages: [
        { id: 'draft-1', role: 'user', text: 'offline-draft-1', timestamp: 1, queued: true },
      ],
      outbox: [
        {
          id: 'draft-1',
          sessionId: null,
          blankDraft: true,
          text: 'offline-draft-1',
          profile: 'default',
        },
      ],
    })
    await useChatStore.getState().sendMessage(client, 'live-second-2', 'default')
    // Draft failed temporarily, so live-second-2 must queue behind it instead of jumping ahead.
    expect(submitted).toEqual(['offline-draft-1'])
    expect(useChatStore.getState().outbox.map((e) => e.text)).toEqual([
      'offline-draft-1',
      'live-second-2',
    ])

    await useChatStore.getState().flushOutbox(client, 'default')
    expect(submitted).toEqual(['offline-draft-1', 'offline-draft-1', 'live-second-2'])
    expect(useChatStore.getState().outbox).toEqual([])
  })

  it('serializes concurrent flushOutbox callers that wake together after a previous session flush finishes', async () => {
    const submitted: Array<{ sid: string; text: string }> = []
    const aFirst = deferred<{ status: string }>()
    const bFirst = deferred<{ status: string }>()
    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'prompt.submit') {
        const sid = String(params?.session_id ?? '')
        const text = String(params?.text ?? '')
        submitted.push({ sid, text })
        if (sid === 'rt-a') return aFirst.promise
        if (sid === 'rt-b') return bFirst.promise
      }
      throw new Error(`Unexpected RPC: ${method}`)
    })
    const client = { connectionState: 'open', call } as unknown as HermesGatewayClient

    useChatStore.setState({
      activeSessionId: 'rt-a',
      storedSessionId: 'stored-a',
      messages: [{ id: 'a1', role: 'user', text: 'from-a', timestamp: 1, queued: true }],
      outbox: [
        { id: 'a1', sessionId: 'stored-a', text: 'from-a', profile: 'default' },
        { id: 'b1', sessionId: 'stored-b', text: 'from-b', profile: 'default' },
      ],
    })
    const flushA = useChatStore.getState().flushOutbox(client, 'default')
    await vi.waitFor(() => expect(submitted).toEqual([{ sid: 'rt-a', text: 'from-a' }]))

    // Switch to session B while A's RPC is still in flight and start two concurrent flush callers.
    useChatStore.setState({
      activeSessionId: 'rt-b',
      storedSessionId: 'stored-b',
      messages: [{ id: 'b1', role: 'user', text: 'from-b', timestamp: 2, queued: true }],
    })
    const flushB1 = useChatStore.getState().flushOutbox(client, 'default')
    const flushB2 = useChatStore.getState().flushOutbox(client, 'default')

    aFirst.resolve({ status: 'ok' })
    await flushA
    await vi.waitFor(() =>
      expect(submitted).toEqual([
        { sid: 'rt-a', text: 'from-a' },
        { sid: 'rt-b', text: 'from-b' },
      ]),
    )
    bFirst.resolve({ status: 'ok' })
    await Promise.all([flushB1, flushB2])
    expect(submitted).toEqual([
      { sid: 'rt-a', text: 'from-a' },
      { sid: 'rt-b', text: 'from-b' },
    ])
  })
})
