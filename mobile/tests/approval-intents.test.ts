import { beforeEach, describe, expect, it, vi } from 'vitest'

import { HermesGatewayClient } from '@/core/gateway/client'
import { invalidateSessionHydrations, useChatStore } from '@/store/useChatStore'
import { FakeWebSocket } from './helpers/fakeWebSocket'
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }))
vi.mock('@/core/storage/mmkvStorage', () => ({
  zustandMMKVStorage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
  unlockSecureStorage: async () => {},
}))

type WireCall = { method: string; params: Record<string, unknown> }

function makeClient(opts: { connectionState?: string } = {}) {
  const calls: WireCall[] = []
  const rawFrames: Array<Record<string, unknown>> = []
  return {
    calls,
    rawFrames,
    connectionState: opts.connectionState ?? 'open',
    call: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params })
      return { ok: true }
    },
    respondRaw: (id: string, result: Record<string, unknown>) => {
      rawFrames.push({ jsonrpc: '2.0', id, result })
    },
  }
}

const resetStore = () =>
  useChatStore.setState({
    approvalIntents: [],
    pendingApproval: null,
    activeSessionId: 's-live',
    storedSessionId: 's-live',
  })

describe('approval intents queue', () => {
  beforeEach(resetStore)

  it('drains queued push-action decisions as exact wire frames on an open socket', async () => {
    const client = makeClient()
    useChatStore.getState().queueApprovalIntent({
      promptId: 'srq-1',
      sessionId: null,
      requestId: null,
      choice: 'once',
    })
    useChatStore.getState().queueApprovalIntent({
      promptId: null,
      sessionId: 's1',
      requestId: 'r2',
      choice: 'deny',
    })
    await useChatStore.getState().flushApprovalIntents(client as never)

    expect(client.calls).toHaveLength(1)
    expect(client.rawFrames).toHaveLength(1)
    expect(client.rawFrames[0]).toEqual({
      jsonrpc: '2.0',
      id: 'srq-1',
      result: { choice: 'once' },
    })
    expect(client.calls[0]).toEqual({
      method: 'approval.respond',
      // Canonical shape: request_id is an unknown key; the generation rides
      // with every control verb.
      params: { session_id: 's1', prompt_id: undefined, execution_generation: 0, choice: 'deny' },
    })
    expect(useChatStore.getState().approvalIntents).toEqual([])
  })

  it('never drains on a disconnected socket; decisions survive until reconnect', async () => {
    const client = makeClient({ connectionState: 'connecting' })
    useChatStore.getState().queueApprovalIntent({
      promptId: 'srq-keep',
      sessionId: null,
      requestId: null,
      choice: 'deny',
    })
    await useChatStore.getState().flushApprovalIntents(client as never)
    expect(client.calls).toHaveLength(0)
    expect(useChatStore.getState().approvalIntents).toHaveLength(1)
  })

  it('keeps a raw response and the rest of the queue when writing fails', async () => {
    const first = { promptId: 'srq-drop', choice: 'once' as const }
    const second = { promptId: 'srq-next', choice: 'deny' as const }
    const client = makeClient()
    const respondRaw = vi.fn(client.respondRaw).mockImplementationOnce(() => { throw new Error('socket closed') })
    useChatStore.setState({ approvalIntents: [first, second] })
    const flush = () => useChatStore.getState().flushApprovalIntents({ ...client, respondRaw } as never)

    await flush()
    expect(respondRaw.mock.calls).toEqual([['srq-drop', { choice: 'once' }]])
    expect(useChatStore.getState().approvalIntents).toEqual([first, second])
    await flush()
    expect(client.rawFrames.map(frame => frame.id)).toEqual(['srq-drop', 'srq-next'])
    expect(useChatStore.getState().approvalIntents).toEqual([])
  })

  it.each(['socket closes', 'stale_generation', 'session not found'])('dequeues individually after %s', async failure => {
    let socket!: FakeWebSocket
    const client = new HermesGatewayClient({
      autoReconnect: false,
      socketFactory: url => (socket = new FakeWebSocket(url)),
    })
    const sent = { promptId: 'srq-sent', choice: 'once' as const }
    const pending = { sessionId: 's-live', promptId: 'approval-1', choice: 'deny' as const }
    const tail = { promptId: 'srq-tail', choice: 'deny' as const }
    try {
      await client.connect('http://100.64.0.1:9119')
      useChatStore.setState({ approvalIntents: [sent, pending, tail] })
      const flush = useChatStore.getState().flushApprovalIntents(client)
      const frames = socket.sent.map(raw => JSON.parse(raw))
      expect(frames.map(frame => frame.method ?? frame.id)).toEqual(['srq-sent', 'approval.respond'])
      if (failure === 'socket closes') socket.close()
      else socket.emitServerFrame({
        jsonrpc: '2.0', id: frames[1].id, error: { code: 4001, message: failure },
      })
      await flush

      if (failure === 'socket closes') {
        expect(useChatStore.getState().approvalIntents).toEqual([pending, tail])
        await client.connect('http://100.64.0.1:9119')
        const retry = useChatStore.getState().flushApprovalIntents(client)
        const [frame] = socket.sent.map(raw => JSON.parse(raw))
        expect(frame.method).toBe('approval.respond')
        expect(frame.params).toEqual(frames[1].params)
        socket.emitServerFrame({ jsonrpc: '2.0', id: frame.id, result: {} })
        await retry
      }
      expect(JSON.parse(socket.sent.at(-1)!).id).toBe('srq-tail')
      expect(useChatStore.getState().approvalIntents).toEqual([])
    } finally {
      client.disconnect()
    }
  })

  it('does not consume or block a replacement queue while an old scope settles', async () => {
    let settle!: (result: unknown) => void
    const call = vi.fn(() => new Promise(resolve => { settle = resolve }))
    const client = { ...makeClient(), call }
    const old = { sessionId: 'old', promptId: 'approval-old', choice: 'once' as const }
    const replaced = { promptId: 'srq-old-tail', choice: 'deny' as const }
    const next = { promptId: 'srq-new', choice: 'deny' as const }
    useChatStore.setState({ approvalIntents: [old, replaced] })
    const flushing = useChatStore.getState().flushApprovalIntents(client as never)
    invalidateSessionHydrations()
    useChatStore.setState({ approvalIntents: [next] })
    const newClient = makeClient()
    await useChatStore.getState().flushApprovalIntents(newClient as never)
    settle({})
    await flushing
    expect(client.rawFrames).toEqual([])
    expect(newClient.rawFrames.map(frame => frame.id)).toEqual(['srq-new'])
    expect(useChatStore.getState().approvalIntents).toEqual([])
  })

  it('settles a raw srq-* approval without a live session and raises no error', async () => {
    const respondRaw = vi.fn()
    const client = {
      connectionState: 'open',
      respondRaw,
      call: vi.fn(async () => {
        throw new Error('no call expected')
      }),
    } as unknown as HermesGatewayClient
    useChatStore.setState({
      activeSessionId: null,
      pendingApproval: { prompt_id: 'srq-cold', command: 'rm -rf' } as never,
    })
    await useChatStore.getState().respondApproval(client, 'deny')
    expect(respondRaw).toHaveBeenCalledTimes(1)
    expect(respondRaw).toHaveBeenCalledWith('srq-cold', { choice: 'deny' })
    expect(useChatStore.getState().pendingApproval).toBeNull()
    expect(useChatStore.getState().error).toBeNull()
  })

  it('flushApprovalIntents respects onlyUnscoped and sessionIds filters without dropping other sessions', async () => {
    useChatStore.getState().resetForScopeChange()
    useChatStore.setState({
      activeSessionId: 'sess-A',
      storedSessionId: 'sess-A',
      sessionInfo: { execution_generation: 7 },
    })
    useChatStore.getState().queueApprovalIntent({ promptId: 'srq-1', sessionId: 'sess-A', requestId: null, choice: 'deny' })
    useChatStore.getState().queueApprovalIntent({ promptId: null, sessionId: 'sess-B', requestId: null, choice: 'deny' })
    useChatStore.getState().queueApprovalIntent({ promptId: null, sessionId: 'sess-A', requestId: null, choice: 'deny' })

    const respondRaw = vi.fn()
    const call = vi.fn(async () => ({ resolved: 1 }))
    const fakeClient = { connectionState: 'open', respondRaw, call } as never

    await useChatStore.getState().flushApprovalIntents(fakeClient, { onlyUnscoped: true })
    expect(respondRaw).toHaveBeenCalledTimes(1)
    expect(call).not.toHaveBeenCalled()
    expect(useChatStore.getState().approvalIntents).toHaveLength(2)

    await useChatStore.getState().flushApprovalIntents(fakeClient, { sessionIds: ['sess-A'] })
    expect(call).toHaveBeenCalledTimes(1)
    expect(call).toHaveBeenCalledWith(
      'approval.respond',
      expect.objectContaining({ session_id: 'sess-A', execution_generation: 7 }),
      expect.any(Number),
    )
    expect(useChatStore.getState().approvalIntents.map(i => i.sessionId)).toEqual(['sess-B'])
  })
})
