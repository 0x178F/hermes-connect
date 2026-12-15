import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useChatStore } from '@/store/useChatStore'
import { useSettingsStore } from '@/store/useSettingsStore'
import { isTieredVariantModel, resolveSessionEffort, tieredEffortFor } from '@/store/models'
import type { ModelOptionProvider } from '@/core/gateway/protocol'
import type { HermesGatewayClient } from '@/core/gateway/client'

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }))
vi.mock('@/core/storage/mmkvStorage', () => ({
  zustandMMKVStorage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
}))

// "qwen4-max" is a product name, not a reasoning tier: the alibaba catalog has
// no sibling variants of it. Selecting "high" must survive the session.info
// push instead of snapping back to "max" inferred from the name suffix.
const alibaba: ModelOptionProvider[] = [
  {
    slug: 'alibaba',
    name: 'Qwen Cloud',
    is_current: true,
    authenticated: true,
    models: ['qwen4-max', 'qwen3.8-max', 'qwen3.7-plus', 'deepseek-v4.1-flash'],
  },
]

// A genuine tiered family: several siblings share one base name.
const tiered: ModelOptionProvider[] = [
  {
    slug: 'openai',
    name: 'OpenAI',
    authenticated: true,
    models: ['gpt-5.6-luna-low', 'gpt-5.6-luna-medium', 'gpt-5.6-luna-high'],
  },
]

beforeEach(() => {
  useChatStore.setState({
    activeSessionId: null,
    storedSessionId: null,
    messages: [],
    reasoningEffort: 'high',
    modelInventory: [],
    sessionInfo: null,
    pendingApproval: null,
    pendingClarify: null,
  })
})

describe('isTieredVariantModel', () => {
  it('treats a product name ending in -max as non-tiered', () => {
    expect(isTieredVariantModel('qwen4-max', 'alibaba', alibaba)).toBe(false)
  })

  it('recognizes a genuine tier variant among siblings', () => {
    expect(isTieredVariantModel('gpt-5.6-luna-high', 'openai', tiered)).toBe(true)
  })

  it('is false when the catalog has not loaded yet', () => {
    expect(isTieredVariantModel('qwen4-max', 'alibaba', [])).toBe(false)
  })
})

describe('resolveSessionEffort', () => {
  it('keeps the server-reported effort for a non-tiered product name', () => {
    expect(resolveSessionEffort('qwen4-max', 'alibaba', 'high', alibaba, 'max')).toBe('high')
  })

  it('falls back to the current pick when the server sends no effort', () => {
    expect(resolveSessionEffort('qwen4-max', 'alibaba', null, alibaba, 'high')).toBe('high')
  })

  it('lets a genuine tier-variant name win over the server effort', () => {
    expect(resolveSessionEffort('gpt-5.6-luna-high', 'openai', 'low', tiered, 'low')).toBe('high')
  })
})

describe('session.info push does not snap a non-tiered model back to max', () => {
  it('keeps reasoningEffort=high when the server reports high for qwen4-max', () => {
    useChatStore.setState({
      activeSessionId: 'live',
      storedSessionId: 'stored-live',
      reasoningEffort: 'high',
      modelInventory: alibaba,
      sessionInfo: {
        model: 'qwen4-max',
        provider: 'alibaba',
        reasoning_effort: 'high',
        running: false,
        revision: 1,
        execution_generation: 1,
      } as never,
    })

    useChatStore.getState().applyGatewayEvent({
      type: 'session.info',
      session_id: 'live',
      payload: {
        model: 'qwen4-max',
        provider: 'alibaba',
        reasoning_effort: 'high',
        running: false,
        revision: 2,
        execution_generation: 1,
      },
    })

    const state = useChatStore.getState()
    expect(state.reasoningEffort).toBe('high')
    expect(state.sessionInfo?.reasoning_effort).toBe('high')
  })

  it('still infers the tier from a genuine variant name on push', () => {
    useChatStore.setState({
      activeSessionId: 'live',
      storedSessionId: 'stored-live',
      reasoningEffort: 'low',
      modelInventory: tiered,
      sessionInfo: {
        model: 'gpt-5.6-luna-high',
        provider: 'openai',
        reasoning_effort: 'low',
        running: false,
        revision: 1,
        execution_generation: 1,
      } as never,
    })

    useChatStore.getState().applyGatewayEvent({
      type: 'session.info',
      session_id: 'live',
      payload: {
        model: 'gpt-5.6-luna-high',
        provider: 'openai',
        reasoning_effort: 'low',
        running: false,
        revision: 2,
        execution_generation: 1,
      },
    })

    expect(useChatStore.getState().reasoningEffort).toBe('high')
  })
})

describe('tieredEffortFor', () => {
  it('returns null for a product-name suffix', () => {
    expect(tieredEffortFor('qwen4-max', 'alibaba', alibaba)).toBeNull()
  })
  it('returns the tier for a genuine variant', () => {
    expect(tieredEffortFor('gpt-5.6-luna-high', 'openai', tiered)).toBe('high')
  })
  it('returns null without a loaded inventory', () => {
    expect(tieredEffortFor('gpt-5.6-luna-high', 'openai', [])).toBeNull()
  })
})

const flush = () => new Promise<void>((r) => setTimeout(r, 0))
function stubClient(
  handlers: Record<string, (p: Record<string, unknown>) => Promise<unknown> | unknown>,
) {
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    const h = handlers[method]
    if (!h) throw new Error(`Unexpected RPC: ${method}`)
    return await h(params)
  })
  return { connectionState: 'open', call } as unknown as HermesGatewayClient
}

describe('switchModel effort for a non-tiered product name', () => {
  beforeEach(() => {
    useChatStore.setState({
      activeSessionId: 'runtime',
      storedSessionId: 'stored',
      isSwitchingSession: false,
      reasoningEffort: 'high',
      modelInventory: alibaba,
      outbox: [],
      sessionInfo: { model: 'qwen4-max', provider: 'alibaba', reasoning_effort: 'high' } as never,
    })
  })

  it('keeps the current effort instead of forcing max from the name', async () => {
    const client = stubClient({ 'session.mutate': () => ({ ok: true }) })
    await useChatStore.getState().switchModel(client, 'qwen4-max', 'alibaba')
    expect(useChatStore.getState().reasoningEffort).toBe('high')
  })
})

describe('startNewSession mainModel rollback (residual snap-back gate)', () => {
  beforeEach(() => {
    useSettingsStore.setState({
      mainModel: 'gpt-5.6-luna-high',
      mainModelProvider: 'openai',
    } as never)
    useChatStore.setState({
      activeSessionId: null,
      storedSessionId: null,
      isSwitchingSession: false,
      reasoningEffort: 'high',
      modelInventory: [...alibaba, ...tiered],
      outbox: [],
      sessionInfo: null,
    })
  })

  it('does not snap effort to max when the mainModel mutate fails and the server model is qwen4-max', async () => {
    const client = stubClient({
      'session.create': () => ({
        session_id: 'rt-1',
        stored_session_id: 'st-1',
        message_count: 0,
        messages: [],
        info: { model: 'qwen4-max', provider: 'alibaba', reasoning_effort: 'high' },
      }),
      'session.mutate': () => Promise.reject(new Error('mutate failed')),
    })
    await useChatStore.getState().startNewSession(client, 'default')
    await flush()
    await flush()
    await flush()
    expect(useChatStore.getState().sessionInfo?.model).toBe('qwen4-max')
    expect(useChatStore.getState().reasoningEffort).toBe('high')
  })
})
