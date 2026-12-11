import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HermesGatewayClient } from '@/core/gateway/client'
import { invalidateSessionHydrations, useChatStore } from '@/store/useChatStore'
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }))
vi.mock('@/core/storage/mmkvStorage', () => ({
  zustandMMKVStorage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
  unlockSecureStorage: async () => {},
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

const kinds = ['approval', 'clarify'] as const
function beginResponse(kind: typeof kinds[number], promise: Promise<unknown>) {
  const call = vi.fn((method: string) => {
    const expected = kind === 'approval' ? 'approval.respond' : 'clarify.respond'
    if (method !== expected) throw new Error(`Unexpected RPC: ${method}`)
    return promise
  })
  const client = { connectionState: 'open', call } as unknown as HermesGatewayClient
  if (kind === 'approval') {
    useChatStore.setState({ pendingApproval: { prompt_id: 'approval-1', request_id: 'request-1', command: 'test' } })
  } else {
    useChatStore.setState({ pendingClarify: { prompt_id: 'clarify-1', request_id: 'request-1', question: 'Which?' } })
  }
  const response = kind === 'approval'
    ? useChatStore.getState().respondApproval(client, 'allow_once')
    : useChatStore.getState().respondClarify(client, 'yes')
  return { response, call }
}

beforeEach(() => {
  invalidateSessionHydrations()
  useChatStore.setState({
    activeSessionId: 'runtime-a', storedSessionId: 'stored-a',
    pendingApproval: null, pendingClarify: null, error: null,
    isSwitchingSession: false, isStreaming: false, messages: [], outbox: [],
    sessionInfo: { execution_generation: 4 },
    modelInventory: [{ slug: 'test', name: 'Test', models: ['test-model'] }],
  })
})

const submissions = ['send', 'image', 'file'] as const
function submit(kind: typeof submissions[number], client: HermesGatewayClient) {
  if (kind === 'image') return useChatStore.getState().attachImage(client, 'base64', 'image.png')
  if (kind === 'file') return useChatStore.getState().attachFile(client, 'data:text/plain,hello', 'file.txt')
  return useChatStore.getState().sendMessage(client, 'first message')
}

describe('first-session submission ownership', () => {
  it.each(submissions)('does not route a pending first %s into a newly selected session', async kind => {
    const creation = deferred<unknown>()
    const call = vi.fn(async (method: string) => {
      if (method === 'session.create') return creation.promise
      if (method === 'session.resume') return { session_id: 'runtime-b', stored_session_id: 'stored-b', messages: [] }
      if (method === 'session.history') return { messages: [], count: 0 }
      if (method === 'prompt.submit') return { status: 'ok' }
      if (method === 'image.attach_bytes') return { attached: true }
      if (method === 'file.attach') return { ref_text: 'file-ref' }
      throw new Error(`Unexpected RPC: ${method}`)
    })
    const client = { connectionState: 'open', call } as unknown as HermesGatewayClient
    useChatStore.setState({ activeSessionId: null, storedSessionId: null })
    const pending = submit(kind, client)
    void pending.catch(() => {})
    await useChatStore.getState().resumeSession(client, 'stored-b')
    const b = useChatStore.getState()
    creation.resolve({ session_id: 'runtime-created', stored_session_id: 'stored-created', messages: [] })
    if (kind === 'send') await expect(pending).rejects.toThrow()
    else expect(await pending).toBe(kind === 'image' ? false : null)
    // session.transcript is the parallel cold-open tail-page probe that rides
    // alongside session.resume for an uncached open (discarded for a small
    // session); it must never be a submission RPC.
    expect(call.mock.calls.map(([method]) => method)).toEqual(['session.create', 'session.transcript', 'session.resume', 'session.history'])
    expect(useChatStore.getState().messages).toBe(b.messages)
    expect(useChatStore.getState().activeSessionId).toBe('runtime-b')
  })
})

describe('slash submission ownership', () => {
  it('keeps a new-chat transition active when the older resume fails', async () => {
    const resume = deferred<unknown>()
    const creation = deferred<unknown>()
    const call = vi.fn((method: string) => method === 'session.resume' ? resume.promise : creation.promise)
    const client = { call } as unknown as HermesGatewayClient
    const { resumeSession, startNewSession } = useChatStore.getState()
    const opening = resumeSession(client, 'stored-b').catch((error: Error) => error.message)
    const creating = startNewSession(client)

    resume.reject(new Error('resume failed'))
    await opening
    const { isSwitchingSession, error } = useChatStore.getState()
    creation.resolve({ session_id: 'runtime-c', stored_session_id: 'stored-c' })
    await creating

    expect(isSwitchingSession).toBe(true)
    expect(error).toBeNull()
    expect(useChatStore.getState().activeSessionId).toBe('runtime-c')
  })

  it.each(['success', 'failure'])('stops dispatch during a real new-chat transition (%s)', async outcome => {
    const creation = deferred<unknown>()
    const dispatch = deferred<unknown>()
    const call = vi.fn((method: string) => {
      if (method === 'session.create') return creation.promise
      if (method === 'command.dispatch') return dispatch.promise
      return Promise.resolve({})
    })
    const client = { connectionState: 'open', call } as unknown as HermesGatewayClient
    const { sendMessage, startNewSession } = useChatStore.getState()
    const sending = sendMessage(client, '/test').catch((error: Error) => error.message)
    const creating = startNewSession(client).catch((error: Error) => error.message)
    dispatch.resolve({ type: 'send', message: 'expanded' })
    const submission = await sending
    if (outcome === 'success') creation.resolve({ session_id: 'runtime-b', stored_session_id: 'stored-b' })
    else creation.reject(new Error('create failed'))
    await creating

    expect(submission).toBe('Session changed before send')
    expect(call.mock.calls.map(([method]) => method)).toEqual(['command.dispatch', 'session.create'])
    expect(useChatStore.getState()).toMatchObject({ isSwitchingSession: false, messages: [], outbox: [] })
  })
  it.each([
    { type: 'send', message: 'expanded' },
    { type: 'skill', message: 'expanded' },
    { type: 'plugin', output: 'command output' },
    { type: 'exec', output: 'command output' },
    null,
  ])('discards a late dispatch result (%j) while another session is attaching', async result => {
    const dispatch = deferred<unknown>()
    const call = vi.fn().mockReturnValueOnce(dispatch.promise).mockResolvedValue({})
    const client = { connectionState: 'open', call } as unknown as HermesGatewayClient
    const sending = useChatStore.getState().sendMessage(client, '/test')
    const settlement = sending.catch((error: Error) => error.message)
    const messages = [{ id: 'b', role: 'user' as const, text: 'B', timestamp: 0 }]
    useChatStore.setState({ activeSessionId: null, storedSessionId: 'stored-b', isSwitchingSession: true, messages })
    if (result) dispatch.resolve(result)
    else dispatch.reject(new Error('command.dispatch unavailable'))

    expect(await settlement).toBe('Session changed before send')
    expect(call.mock.calls.map(([method]) => method)).toEqual(['command.dispatch'])
    expect(useChatStore.getState().messages).toBe(messages)
    expect(useChatStore.getState().outbox).toEqual([])
  })

  it.each(['dispatch', 'fallback'])('does not continue a late %s after the new session is attached', async path => {
    const result = deferred<unknown>()
    const call = vi.fn().mockResolvedValue({})
    if (path === 'fallback') call.mockRejectedValueOnce(new Error('command.dispatch unavailable'))
    call.mockReturnValueOnce(result.promise)
    const client = { connectionState: 'open', call } as unknown as HermesGatewayClient
    const sending = useChatStore.getState().sendMessage(client, '/test')
    const settlement = sending.catch((error: Error) => error.message)
    if (path === 'fallback') await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(2))
    useChatStore.setState({ activeSessionId: 'runtime-b', storedSessionId: 'stored-b' })
    result.resolve(path === 'fallback' ? { output: 'command output' } : { type: 'send', message: 'expanded' })

    expect(await settlement).toBe('Session changed before send')
    expect(call.mock.calls.map(([method]) => method)).toEqual(
      path === 'fallback' ? ['command.dispatch', 'slash.exec'] : ['command.dispatch'],
    )
    expect(useChatStore.getState().messages).toEqual([])
  })

  it('still falls back to slash.exec and displays its output in the same session', async () => {
    const call = vi.fn().mockRejectedValueOnce(new Error('command.dispatch unavailable'))
      .mockResolvedValueOnce({ output: ' command output ' })
    const client = { connectionState: 'open', call } as unknown as HermesGatewayClient
    await useChatStore.getState().sendMessage(client, '/test arg')
    expect(call.mock.calls.map(([method]) => method)).toEqual(['command.dispatch', 'slash.exec'])
    expect(useChatStore.getState().messages.map(message => message.text)).toEqual(['/test arg', 'command output'])
  })
})

describe('interrupt ownership', () => {
  it('passes the canonical resume fence through to Stop', async () => {
    const call = vi.fn(async (method: string) => {
      if (method === 'session.resume') return {
        session_id: 'runtime-b', stored_session_id: 'stored-b',
        execution_generation: 7, revision: 25, info: { model: 'test-model' }, running: true,
      }
      if (method === 'session.history') return { messages: [], count: 0 }
      if (method === 'session.interrupt') return { interrupted: true }
      throw new Error(`Unexpected RPC: ${method}`)
    })
    const client = { call } as unknown as HermesGatewayClient
    await useChatStore.getState().resumeSession(client, 'stored-b')
    expect(useChatStore.getState().sessionInfo?.revision).toBe(25)
    await useChatStore.getState().interruptTurn(client)
    expect(call).toHaveBeenLastCalledWith('session.interrupt', {
      session_id: 'runtime-b', profile: 'default', execution_generation: 7,
    })
    expect(useChatStore.getState().isStreaming).toBe(false)
  })

  it('does not stop a replacement stream announced by a canonical event', async () => {
    const interrupted = deferred<unknown>()
    const client = { call: vi.fn(() => interrupted.promise) } as unknown as HermesGatewayClient
    useChatStore.setState({ isStreaming: true })
    const stopping = useChatStore.getState().interruptTurn(client)
    const event = { type: 'message.start' as const, session_id: 'runtime-a', execution_generation: 5 }
    useChatStore.getState().applyGatewayEvent(event)
    interrupted.resolve({ interrupted: true })
    await stopping
    expect(useChatStore.getState().isStreaming).toBe(true)
    expect(useChatStore.getState().sessionInfo?.execution_generation).toBe(5)
  })
  it('keeps the stream and surfaces an RPC refusal', async () => {
    useChatStore.setState({ isStreaming: true })
    const call = vi.fn().mockRejectedValue(new Error('stale_generation'))
    const client = { call } as unknown as HermesGatewayClient
    await useChatStore.getState().interruptTurn(client, 'work')
    expect(call).toHaveBeenCalledWith('session.interrupt', {
      session_id: 'runtime-a', profile: 'work', execution_generation: 4,
    })
    expect(useChatStore.getState()).toMatchObject({ isStreaming: true, error: 'stale_generation' })
  })

  it('keeps the stream if the legacy gateway reports interrupted: false', async () => {
    useChatStore.setState({ isStreaming: true })
    const client = { call: vi.fn().mockResolvedValue({ interrupted: false }) } as unknown as HermesGatewayClient
    await useChatStore.getState().interruptTurn(client)
    expect(useChatStore.getState().isStreaming).toBe(true)
    expect(useChatStore.getState().error).toBeTruthy()
  })

  it('does not send a fabricated generation when the current one is unknown', async () => {
    useChatStore.setState({ isStreaming: true, sessionInfo: null })
    const call = vi.fn().mockResolvedValue({})
    const client = { call } as unknown as HermesGatewayClient
    await useChatStore.getState().interruptTurn(client)
    expect(call).not.toHaveBeenCalled()
    expect(useChatStore.getState().isStreaming).toBe(true)
    expect(useChatStore.getState().error).toBeTruthy()
  })

  it.each(['new session', 'new turn'])('does not stop a %s on a late success', async target => {
    const interrupted = deferred<unknown>()
    const client = { call: vi.fn(() => interrupted.promise) } as unknown as HermesGatewayClient
    useChatStore.setState({ isStreaming: true })
    const stopping = useChatStore.getState().interruptTurn(client)
    useChatStore.setState(target === 'new session'
      ? { activeSessionId: 'runtime-b', storedSessionId: 'stored-b' }
      : { sessionInfo: { execution_generation: 5 } })
    interrupted.resolve({ interrupted: true })
    await stopping
    expect(useChatStore.getState()).toMatchObject({ isStreaming: true, error: null })
  })

  it('stops the matching stream on success', async () => {
    useChatStore.setState({ isStreaming: true })
    const client = { call: vi.fn().mockResolvedValue({ interrupted: true }) } as unknown as HermesGatewayClient
    await useChatStore.getState().interruptTurn(client)
    expect(useChatStore.getState()).toMatchObject({ isStreaming: false, error: null })
  })
})

describe('pending response ownership', () => {
  it('does not answer a clarify request after its lock completes in an invalidated scope', async () => {
    const locked = deferred<unknown>()
    const call = vi.fn(async (method: string) => {
      if (method === 'clarify.lock') return locked.promise
      if (method === 'request.answer') return { ok: true }
      throw new Error(`Unexpected RPC: ${method}`)
    })
    const client = { connectionState: 'open', call } as unknown as HermesGatewayClient
    useChatStore.setState({ pendingClarify: { prompt_id: 'clarify', request_id: 'old-request', qid: 'old-qid', question: 'Which?' } })
    const response = useChatStore.getState().respondClarify(client, 'yes')
    invalidateSessionHydrations()
    useChatStore.setState({ pendingClarify: null })
    locked.resolve({ acquired: true })
    await response
    expect(call.mock.calls.map(([method]) => method)).toEqual(['clarify.lock'])
  })

  it.each(['approval', 'clarify'] as const)('keeps replacement %s cards and screen errors after old responses settle', async kind => {
    for (const reject of [false, true]) {
      const pending = deferred<unknown>()
      const { response } = beginResponse(kind, pending.promise)
      const replacement = kind === 'approval'
        ? { pendingApproval: { prompt_id: 'replacement', command: 'new command' } }
        : { pendingClarify: { prompt_id: 'replacement', question: 'new question' } }
      useChatStore.setState({ ...replacement, error: 'replacement error' })
      if (reject) pending.reject(new Error('old failed'))
      else pending.resolve({ ok: true })
      await response
      expect(useChatStore.getState().error).toBe('replacement error')
      expect(kind === 'approval' ? useChatStore.getState().pendingApproval?.prompt_id : useChatStore.getState().pendingClarify?.prompt_id).toBe('replacement')
    }
  })

  it.each(kinds)('ignores old %s results after scope invalidation even for a reused pending object', async kind => {
    const pending = deferred<unknown>()
    const { response } = beginResponse(kind, pending.promise)
    invalidateSessionHydrations()
    useChatStore.setState({ error: 'new scope error' })
    pending.resolve({ ok: true })
    await response
    expect(useChatStore.getState().error).toBe('new scope error')
    expect(kind === 'approval' ? useChatStore.getState().pendingApproval : useChatStore.getState().pendingClarify).not.toBeNull()
  })

  it.each(kinds)('retains the current %s card for retry after an RPC failure', async kind => {
    const pending = deferred<unknown>()
    const { response } = beginResponse(kind, pending.promise)
    pending.reject(new Error('retry me'))
    await response
    expect(kind === 'approval' ? useChatStore.getState().pendingApproval : useChatStore.getState().pendingClarify).not.toBeNull()
    expect(useChatStore.getState().error).toBe('retry me')
  })

  it.each(kinds)('does not revive a settled %s card after a late rejection', async kind => {
    const pending = deferred<unknown>()
    const { response } = beginResponse(kind, pending.promise)
    useChatStore.getState().applyGatewayEvent({ type: kind === 'approval' ? 'approval.settled' : 'clarify.settled', session_id: 'runtime-a' })
    useChatStore.setState({ error: 'settled screen error' })
    pending.reject(new Error('old response failure'))
    await response
    expect(useChatStore.getState().pendingApproval).toBeNull()
    expect(useChatStore.getState().pendingClarify).toBeNull()
    expect(useChatStore.getState().error).toBe('settled screen error')
  })

  it('resetForScopeChange clears workers, context tokens, cron flags, and queued intents together', () => {
    useChatStore.setState({
      activeSessionId: 'sid-old',
      storedSessionId: 'stored-old',
      sessionTitle: 'Old profile chat',
      isCronSession: true,
      contextTokens: 42_000,
      activeWorkers: [{ id: 'w1', kind: 'worker', label: 'builder' }],
      outbox: [{ id: 'o1', text: 'hi', profile: 'old' }],
      approvalIntents: [{ sessionId: 'sid-old', promptId: 'p1', choice: 'once' }],
      pendingSessionOpen: { sessionId: 'sid-next' },
      error: 'stale error',
    })
    useChatStore.getState().resetForScopeChange()
    const next = useChatStore.getState()
    expect(next.activeSessionId).toBeNull()
    expect(next.storedSessionId).toBeNull()
    expect(next.isCronSession).toBe(false)
    expect(next.contextTokens).toBe(0)
    expect(next.activeWorkers).toEqual([])
    expect(next.outbox).toEqual([])
    expect(next.approvalIntents).toEqual([])
    expect(next.pendingSessionOpen).toBeNull()
    expect(next.error).toBeNull()
  })

  it('queues a pending session open while disconnected and consumes it once', () => {
    useChatStore.setState({ pendingSessionOpen: null })
    useChatStore.getState().queueSessionOpen({
      sessionId: 'sess_notif_42',
      title: 'Cron job',
      isCron: true,
    })
    expect(useChatStore.getState().pendingSessionOpen).toEqual({
      sessionId: 'sess_notif_42',
      title: 'Cron job',
      isCron: true,
    })

    const first = useChatStore.getState().consumePendingSessionOpen()
    expect(first).toEqual({
      sessionId: 'sess_notif_42',
      title: 'Cron job',
      isCron: true,
    })
    expect(useChatStore.getState().pendingSessionOpen).toBeNull()
    expect(useChatStore.getState().consumePendingSessionOpen()).toBeNull()
  })

  it('resetToBlankSession clears stale contextTokens, workers, and session state', () => {
    useChatStore.setState({
      activeSessionId: 's_live',
      storedSessionId: 's_stored',
      contextTokens: 84_200,
      isCronSession: true,
      activeWorkers: [{ id: 'w1', kind: 'worker', label: 'subagent' }],
      messages: [{ id: 'm1', role: 'user', text: 'hi', timestamp: 1 }],
    })
    useChatStore.getState().resetToBlankSession('Fresh Chat')
    const after = useChatStore.getState()
    expect(after.activeSessionId).toBeNull()
    expect(after.storedSessionId).toBeNull()
    expect(after.sessionTitle).toBe('Fresh Chat')
    expect(after.contextTokens).toBe(0)
    expect(after.isCronSession).toBe(false)
    expect(after.activeWorkers).toEqual([])
    expect(after.messages).toEqual([])
  })
})
