import { beforeEach, describe, expect, it, vi } from 'vitest'

import { HermesGatewayClient } from '@/core/gateway/client'
import { translate } from '@/core/i18n/translate'
import { useSettingsStore } from '@/store/useSettingsStore'
import {
  formatModelDisplayName,
  getModelCapabilities,
  groupProviderModels,
  pickModelForEffort,
} from '@/store/models'
import { useChatStore } from '@/store/useChatStore'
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

const createResult = (model: string, provider: string) => ({
  session_id: 'rt-main-1',
  stored_session_id: 'st-main-1',
  message_count: 0,
  messages: [],
  info: { model, provider },
})

const family = (variants: Partial<Record<string, string>>) => ({
  variants: variants as never,
  defaultModel: 'base-default',
  supportsReasoning: true,
})

function makeStubClient(
  handlers: Record<string, (params: Record<string, unknown>) => Promise<unknown> | unknown>,
) {
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    const handler = handlers[method]
    if (!handler) throw new Error(`Unexpected RPC: ${method}`)
    return await handler(params)
  })
  return { client: { connectionState: 'open', call } as unknown as HermesGatewayClient, call }
}

function offlineClient() {
  return { connectionState: 'idle', call: vi.fn() } as unknown as HermesGatewayClient
}

describe('pickModelForEffort', () => {
  it('keeps the exact variant when the family ships it', () => {
    const g = family({ high: 'm-high', xhigh: 'm-xhigh', max: 'm-max' })
    expect(pickModelForEffort(g, 'xhigh')).toBe('m-xhigh')
    expect(pickModelForEffort(g, 'max')).toBe('m-max')
  })

  it('falls back to the nearest supported variant only when exact is absent', () => {
    expect(pickModelForEffort(family({ high: 'm-high' }), 'xhigh')).toBe('m-high')
    expect(pickModelForEffort(family({ high: 'm-high' }), 'max')).toBe('m-high')
    expect(pickModelForEffort(family({ low: 'm-low' }), 'none')).toBe('m-low')
    expect(pickModelForEffort(family({ low: 'm-low' }), 'minimal')).toBe('m-low')
  })

  it('uses the family default when no reasoning variant matches', () => {
    expect(pickModelForEffort(family({}), 'high')).toBe('base-default')
    expect(pickModelForEffort(family({ low: 'm-low' }), 'high')).toBe('base-default')
  })

  it('never maps a non-reasoning family away from its default', () => {
    const g = { variants: {}, defaultModel: 'plain-model', supportsReasoning: false }
    expect(pickModelForEffort(g, 'high')).toBe('plain-model')
  })
})

describe('model grouping and reasoning capabilities', () => {
  it('dynamically groups tiered suffix models and resolves reasoning capabilities without hardcoded model names', () => {
    const mockProvider = {
      slug: 'provider-a',
      name: 'Provider A',
      models: [
        'model-a-high',
        'model-a-medium',
        'model-a-low',
        'model-b-high',
        'model-b-medium',
        'model-b-low',
        'model-c-high',
        'model-c-low',
        'single-reasoner-model',
        'plain-non-reasoning-model',
      ],
      capabilities: {
        'single-reasoner-model': { reasoning: true },
        'plain-non-reasoning-model': { reasoning: false },
      },
    }

    const grouped = groupProviderModels(mockProvider)
    expect(grouped.map((g) => g.baseName)).toEqual([
      'model-a',
      'model-b',
      'model-c',
      'single-reasoner-model',
      'plain-non-reasoning-model',
    ])

    expect(
      formatModelDisplayName('model-a-high', 'provider-a', [mockProvider]),
    ).toBe('model-a')
    expect(
      formatModelDisplayName('model-a-high', '', [
        { slug: 'other', name: 'Other', models: ['other-1'], is_current: true },
        mockProvider,
      ]),
    ).toBe('model-a')
    expect(
      getModelCapabilities('model-d-ultra', 'p', [
        { slug: 'p', name: 'P', models: ['model-d-low', 'model-d-ultra'] },
      ]).availableEfforts,
    ).toEqual(['low', 'ultra'])
    expect(
      getModelCapabilities('model-a-high', 'provider-a', [mockProvider])
        .supportsReasoning,
    ).toBe(true)
    expect(
      getModelCapabilities('single-reasoner-model', 'provider-a', [
        mockProvider,
      ]).supportsReasoning,
    ).toBe(true)
    expect(
      getModelCapabilities('plain-non-reasoning-model', 'provider-a', [
        mockProvider,
      ]).supportsReasoning,
    ).toBe(false)
  })
})

describe('main model default on new sessions', () => {
  let activeSocket: FakeWebSocket
  let client: HermesGatewayClient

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
      messages: [],
      isStreaming: false,
      isSwitchingSession: false,
      sessionInfo: null,
      modelInventory: [],
      error: null,
    })
  })

  it('applies the stored main model to a fresh session', async () => {
    useSettingsStore.getState().setMainModel('model-b', 'provider-a')
    const beforeFrames = activeSocket.sent.length

    const promise = useChatStore.getState().startNewSession(client, 'default')
    await flush()
    replyLatest(activeSocket, createResult('model-a', 'provider-a'))
    await promise
    await flush()
    await flush()

    const state = useChatStore.getState()
    expect(state.sessionInfo?.model).toBe('model-b')
    expect(state.sessionInfo?.provider).toBe('provider-a')

    const frames = activeSocket.sent
      .slice(beforeFrames)
      .map(
        (raw) =>
          JSON.parse(raw) as {
            method: string
            params: Record<string, unknown>
          },
      )
    const mutate = frames.find(
      (f) => f.method === 'session.mutate' && f.params.operation === 'model',
    )
    expect(mutate?.params.session_id).toBe('rt-main-1')
    expect(mutate?.params.payload).toEqual({ model: 'model-b', provider: 'provider-a' })

    useSettingsStore.getState().setMainModel('', '')
    client.disconnect()
  })

  it('skips the mutate call when the created session already matches', async () => {
    useSettingsStore.getState().setMainModel('model-a', 'provider-a')
    const beforeFrames = activeSocket.sent.length

    const promise = useChatStore.getState().startNewSession(client, 'default')
    await flush()
    replyLatest(activeSocket, createResult('model-a', 'provider-a'))
    await promise

    const frames = activeSocket.sent
      .slice(beforeFrames)
      .map((raw) => JSON.parse(raw) as { method: string })
    expect(
      frames.some(
        (f) => f.method === 'session.mutate' || f.method === 'config.set',
      ),
    ).toBe(false)

    useSettingsStore.getState().setMainModel('', '')
    client.disconnect()
  })
})

describe('model inventory keeps switchable providers', () => {
  it('authenticated non-current providers stay; unauthenticated ones drop', async () => {
    const stubClient = {
      connectionState: 'open',
      call: async () => ({
        providers: [
          { slug: 'provider-a', name: 'Provider A', is_current: true, authenticated: true, models: ['m1'] },
          { slug: 'provider-b', name: 'Provider B', is_current: false, authenticated: true, models: ['m2'] },
          { slug: 'ghost', name: 'Ghost', is_current: false, authenticated: false, models: ['m3'] },
        ],
      }),
    } as unknown as HermesGatewayClient
    const inventory = await useChatStore.getState().refreshModelInventory(stubClient)
    expect(inventory.map((p) => p.slug)).toEqual(['provider-a', 'provider-b'])
  })
})

describe('model inventory refresh ordering and failure surfacing', () => {
  beforeEach(() => {
    useChatStore.setState(useChatStore.getInitialState())
  })

  it('drops a late stale response when a newer refresh already resolved', async () => {
    let resolveOlder: (v: unknown) => void = () => {}
    let resolveNewer: (v: unknown) => void = () => {}
    const older = new Promise((r) => { resolveOlder = r })
    const newer = new Promise((r) => { resolveNewer = r })
    let calls = 0
    const stubClient = {
      connectionState: 'open',
      call: () => (calls++ === 0 ? older : newer),
    } as unknown as HermesGatewayClient
    const stale = { providers: [
      { slug: 'provider-a', name: 'Provider A', is_current: true, authenticated: true, models: ['m1'] },
    ] }
    const fresh = { providers: [
      { slug: 'provider-a', name: 'Provider A', is_current: true, authenticated: true, models: ['m1'] },
      { slug: 'provider-b', name: 'Provider B', is_current: false, authenticated: true, models: ['m2'] },
    ] }
    // Older cached refresh starts first; newer live refresh starts second.
    const olderCall = useChatStore.getState().refreshModelInventory(stubClient, 'default', false)
    const newerCall = useChatStore.getState().refreshModelInventory(stubClient, 'default', true)
    // The newer live refresh resolves first with the full catalog...
    resolveNewer(fresh)
    await newerCall
    // ...then the older cached response arrives late with a stale subset.
    resolveOlder(stale)
    await olderCall
    expect(useChatStore.getState().modelInventory.map((p) => p.slug)).toEqual(['provider-a', 'provider-b'])
  })

  it('propagates a model.options failure instead of swallowing it', async () => {
    const stubClient = {
      connectionState: 'open',
      call: async () => { throw new Error('rpc down') },
    } as unknown as HermesGatewayClient
    await expect(useChatStore.getState().refreshModelInventory(stubClient)).rejects.toThrow('rpc down')
  })
})

describe('model actions surface failures and roll back cleanly', () => {
  beforeEach(() => {
    useChatStore.setState(useChatStore.getInitialState())
  })

  it('setReasoningEffort offline leaves the header untouched', async () => {
    useChatStore.setState({ sessionInfo: { model: 'm-high', provider: 'p' } as never })
    await useChatStore.getState().setReasoningEffort(offlineClient(), 'max')
    expect(useChatStore.getState().reasoningEffort).not.toBe('max')
  })

  it('setReasoningEffort rolls the effort back and surfaces the error when config.set fails', async () => {
    const { client } = makeStubClient({
      'config.set': () => Promise.reject(new Error('rpc down')),
    })
    useChatStore.setState({
      activeSessionId: 'runtime',
      sessionInfo: { model: 'm-high', provider: 'p' } as never,
      reasoningEffort: 'high',
    })
    await useChatStore.getState().setReasoningEffort(client, 'max')
    expect(useChatStore.getState().reasoningEffort).toBe('high')
    expect(useChatStore.getState().error).toBe(translate('errors.modelChangeFailed'))
  })

  it('switchModel offline leaves the advertised model untouched', async () => {
    useChatStore.setState({ sessionInfo: { model: 'old-model', provider: 'p' } as never })
    await useChatStore.getState().switchModel(offlineClient(), 'new-model')
    expect(useChatStore.getState().sessionInfo?.model).toBe('old-model')
  })

  it('switchModel rolls back when session creation fails before the mutate', async () => {
    const { client } = makeStubClient({
      'session.create': () => Promise.reject(new Error('create failed')),
    })
    useChatStore.setState({
      activeSessionId: null,
      sessionInfo: { model: 'old-model', provider: 'p' } as never,
    })
    await useChatStore.getState().switchModel(client, 'new-model')
    expect(useChatStore.getState().sessionInfo?.model).toBe('old-model')
    expect(useChatStore.getState().error).toBeTruthy()
  })
})
