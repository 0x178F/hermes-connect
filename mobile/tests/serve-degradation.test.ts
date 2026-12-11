import { beforeEach, describe, expect, it, vi } from 'vitest'
import { GatewayRpcError, isMethodUnavailable } from '@/core/gateway/client'
import { translate } from '@/core/i18n/translate'
import type { HermesGatewayClient } from '@/core/gateway/client'

vi.mock('@/core/storage/mmkvStorage', () => ({
  zustandMMKVStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
}))

import { useChatStore } from '@/store/useChatStore'
import { useSessionsStore } from '@/store/useSessionsStore'

function unavailableClient(): HermesGatewayClient {
  const call = vi.fn().mockRejectedValue(
    new GatewayRpcError('Method not found', -32601),
  )
  return { connectionState: 'open', call } as unknown as HermesGatewayClient
}

beforeEach(() => {
  useChatStore.setState(useChatStore.getInitialState())
  useSessionsStore.setState(useSessionsStore.getInitialState())
})

describe('serve-leg degradation UX (-32601: method exists only on the canonical leg)', () => {
  it('isMethodUnavailable matches only the JSON-RPC unknown-method code', () => {
    expect(isMethodUnavailable(new GatewayRpcError('Method not found', -32601))).toBe(true)
    expect(isMethodUnavailable(new GatewayRpcError('stale_generation', 4001))).toBe(false)
    expect(isMethodUnavailable(new Error('Method not found'))).toBe(false)
    expect(isMethodUnavailable(null)).toBe(false)
  })

  it('rename maps to the friendly degraded-mode message, not a raw wire error', async () => {
    const client = unavailableClient()
    const ok = await useSessionsStore
      .getState()
      .renameSession(client, { id: 'stored-1', title: 'Old' }, 'New', 'default')
    expect(ok).toBe(false)
    expect(useSessionsStore.getState().error).toBe(translate('errors.unsupportedOnServer'))
  })

  it('delete maps to the same friendly message', async () => {
    const client = unavailableClient()
    await useSessionsStore.getState().deleteSession(client, 'stored-1', 'default')
    expect(useSessionsStore.getState().error).toBe(translate('errors.unsupportedOnServer'))
  })

  it('a single-question clarify answer maps to the same message', async () => {
    useChatStore.setState({
      activeSessionId: 'runtime-1',
      sessionInfo: { execution_generation: 3 },
      pendingClarify: { prompt_id: 'cl-1', question: 'Which option?' },
    })
    const client = unavailableClient()
    await useChatStore.getState().respondClarify(client, 'A')
    expect(useChatStore.getState().error).toBe(translate('errors.unsupportedOnServer'))
    expect(useChatStore.getState().pendingClarify).not.toBeNull()
  })
})
