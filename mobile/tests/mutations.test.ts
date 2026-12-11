import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useSessionsStore } from '../src/store/useSessionsStore'

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }))
vi.mock('@/core/storage/mmkvStorage', () => ({
  zustandMMKVStorage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
}))
import { useChatStore } from '../src/store/useChatStore'
import { switchSessionModel } from '../src/store/chat/modelActions'

type Call = { method: string; params: Record<string, unknown> }

function makeClient(answers: Record<string, unknown> = {}) {
  const calls: Call[] = []
  return {
    calls,
    connectionState: 'open',
    call: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params })
      const answer = answers[method]
      if (answer instanceof Error) throw answer
      return typeof answer === 'function' ? answer(params) : (answer ?? {})
    },
  }
}

const resetStores = () => {
  useChatStore.setState({
    activeSessionId: null,
    storedSessionId: null,
    sessionInfo: null,
  })
  useSessionsStore.setState({
    sessions: [],
    searchResults: [],
    pinnedIds: [],
    error: null,
    searchQuery: '',
  })
}

const methods = (client: { calls: Call[] }) => client.calls.map(c => c.method)
const mutateCall = (client: { calls: Call[] }) =>
  client.calls.find(c => c.method === 'session.mutate')

describe('session.mutate plumbing (delete/rename/archive/fork)', () => {
  beforeEach(resetStores)

  it('a stored row is resumed for the CAS tuple, mutated, then detached', async () => {
    const client = makeClient({
      'session.resume': {
        session_id: 's-stored',
        revision: 7,
        execution_generation: 3,
        subscription_id: 'sub-9',
      },
      'session.mutate': { deleted: true },
    })
    await useSessionsStore.getState().deleteSession(client as never, 's-stored')

    expect(methods(client)).toEqual([
      'session.resume',
      'session.mutate',
      'session.detach',
    ])
    const mutate = mutateCall(client)
    expect(mutate?.params).toMatchObject({
      session_id: 's-stored',
      operation: 'delete',
      payload: {},
      expected_revision: 7,
      expected_generation: 3,
    })
    expect(client.calls[2]?.params).toMatchObject({
      session_id: 's-stored',
      subscription_id: 'sub-9',
    })
    expect(useSessionsStore.getState().sessions).toEqual([])
  })

  it('the active session mutates on its tracked fences without resume or detach', async () => {
    useChatStore.setState({
      activeSessionId: 's-live',
      sessionInfo: { revision: 5, execution_generation: 2 },
    })
    const client = makeClient({ 'session.mutate': {} })
    await useSessionsStore.getState().deleteSession(client as never, 's-live')

    expect(methods(client)).toEqual(['session.mutate'])
    expect(mutateCall(client)?.params).toMatchObject({
      session_id: 's-live',
      expected_revision: 5,
      expected_generation: 2,
    })
  })

  it('rename sends exactly {title} (no generation fence)', async () => {
    const client = makeClient({
      'session.resume': { session_id: 's-1', revision: 4, subscription_id: 'sub-1' },
    })
    const ok = await useSessionsStore.getState().renameSession(
      client as never,
      { id: 's-1', resolved_id: null, title: 'Old title' } as never,
      '  New Title  ',
      'default',
    )
    expect(ok).toBe(true)
    const mutate = mutateCall(client)
    expect(mutate?.params).toMatchObject({
      operation: 'rename',
      payload: { title: 'New Title' },
    })
    expect('expected_generation' in (mutate?.params ?? {})).toBe(false)
  })

  it('archive flags the row and drops it from the list state', async () => {
    useSessionsStore.setState({
      sessions: [{ id: 's-2', resolved_id: null, title: 'x' } as never],
      pinnedIds: ['s-2'],
    })
    const client = makeClient({
      'session.resume': { session_id: 's-2', revision: 1, subscription_id: 'sub-2' },
    })
    const ok = await useSessionsStore
      .getState()
      .archiveSession(client as never, 's-2')
    expect(ok).toBe(true)
    expect(mutateCall(client)?.params).toMatchObject({
      operation: 'archive',
      payload: { archived: true },
    })
    expect(useSessionsStore.getState().sessions).toEqual([])
    expect(useSessionsStore.getState().pinnedIds).toEqual([])
  })

  it('fork branches and returns the branched session id', async () => {
    const client = makeClient({
      'session.mutate': { branched_session_id: 'br-77' },
      'session.list': { sessions: [] },
      'session.active_list': { sessions: [] },
      'subagent.roster': { sessions: [] },
    })
    const res = await useSessionsStore
      .getState()
      .forkSession(client as never, 'parent-1', 'Session')
    expect(res).toEqual({
      sessionId: 'br-77',
      storedId: 'br-77',
      title: 'Session (fork)',
    })
    expect(mutateCall(client)?.params).toMatchObject({
      session_id: 'parent-1',
      operation: 'branch',
      payload: { title: 'Session (fork)' },
    })
  })

  it('a failing detach after a successful mutate is swallowed', async () => {
    const client = makeClient({
      'session.resume': { session_id: 's-3', revision: 2, subscription_id: 'sub-3' },
      'session.detach': new Error('socket died'),
    })
    await expect(
      useSessionsStore.getState().archiveSession(client as never, 's-3'),
    ).resolves.toBe(true)
  })
  it('the active session mutates on its tracked fences even when addressed by storedSessionId', async () => {
    useChatStore.setState({
      activeSessionId: 'rt-live',
      storedSessionId: 'local-stored',
      sessionInfo: { revision: 5, execution_generation: 2 },
    })
    const client = makeClient({ 'session.mutate': {} })
    await useSessionsStore.getState().deleteSession(client as never, 'local-stored')

    expect(methods(client)).toEqual(['session.mutate'])
    expect(mutateCall(client)?.params).toMatchObject({
      session_id: 'rt-live',
      expected_revision: 5,
      expected_generation: 2,
    })
  })

  it('a stored row is resumed with defer_history: true', async () => {
    const client = makeClient({
      'session.resume': {
        session_id: 's-stored-defer',
        revision: 3,
        execution_generation: 1,
        subscription_id: 'sub-d',
      },
      'session.mutate': { deleted: true },
    })
    await useSessionsStore.getState().deleteSession(client as never, 's-stored-defer')
    expect(client.calls[0]?.params).toMatchObject({
      session_id: 's-stored-defer',
      defer_history: true,
    })
  })
})

describe('switchSessionModel', () => {
  it('retries once with the confirm token when the target is flagged', async () => {
    const client = makeClient()
    let n = 0
    client.call = async (method: string, params: Record<string, unknown>) => {
      client.calls.push({ method, params })
      n += 1
      return n === 1
        ? { status: 'confirmation_required', confirm: 'tok-1' }
        : { status: 'ok' }
    }
    await switchSessionModel(client as never, {
      sessionId: 's-live',
      revision: 9,
      generation: 4,
      model: 'model-b',
      provider: 'provider-a',
    })

    const mutates = client.calls.filter(c => c.method === 'session.mutate')
    expect(mutates).toHaveLength(2)
    expect(mutates[0]?.params.payload).toEqual({ model: 'model-b', provider: 'provider-a' })
    expect(mutates[1]?.params.payload).toEqual({
      model: 'model-b',
      provider: 'provider-a',
      confirm: 'tok-1',
    })
    // Same request_id makes the retry idempotent.
    expect(mutates[0]?.params.request_id).toBe(mutates[1]?.params.request_id)
    expect(mutates[0]?.params).toMatchObject({
      expected_revision: 9,
      expected_generation: 4,
    })
  })

  it('an unflagged pick is a single call', async () => {
    const client = makeClient({ 'session.mutate': { status: 'ok' } })
    await switchSessionModel(client as never, {
      sessionId: 's',
      model: 'm',
    })
    expect(client.calls.filter(c => c.method === 'session.mutate')).toHaveLength(1)
  })
})
