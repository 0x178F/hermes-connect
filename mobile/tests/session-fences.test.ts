import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useChatStore } from '@/store/useChatStore'

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }))
vi.mock('@/core/storage/mmkvStorage', () => ({
  zustandMMKVStorage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
}))

beforeEach(() => {
  useChatStore.setState({
    activeSessionId: 's-1',
    storedSessionId: 's-1',
    sessionInfo: null,
    sessionTitle: '',
    error: null,
  })
})

describe('session.info refreshes the control fences', () => {
  it('lands execution_generation and revision on sessionInfo', () => {
    useChatStore.getState().applyGatewayEvent({
      type: 'session.info',
      payload: { model: 'model-a', provider: 'provider-a', execution_generation: 4, revision: 9 },
    })
    expect(useChatStore.getState().sessionInfo).toMatchObject({
      execution_generation: 4,
      revision: 9,
    })
  })

  it('a bumped generation overwrites the stale value (stale_generation guard)', () => {
    useChatStore.getState().applyGatewayEvent({
      type: 'session.info',
      payload: { execution_generation: 4, revision: 9 },
    })
    useChatStore.getState().applyGatewayEvent({
      type: 'session.info',
      payload: { execution_generation: 5, revision: 10 },
    })
    expect(useChatStore.getState().sessionInfo).toMatchObject({
      execution_generation: 5,
      revision: 10,
    })
  })

  it('an event without fences keeps the last known ones', () => {
    useChatStore.getState().applyGatewayEvent({
      type: 'session.info',
      payload: { execution_generation: 4, revision: 9 },
    })
    useChatStore.getState().applyGatewayEvent({
      type: 'session.info',
      payload: { model: 'other-model' },
    })
    expect(useChatStore.getState().sessionInfo).toMatchObject({
      execution_generation: 4,
      revision: 9,
      model: 'other-model',
    })
  })

  it('session.title lands on sessionTitle', () => {
    useChatStore.getState().applyGatewayEvent({
      type: 'session.title',
      payload: { session_id: 's-1', title: 'Renamed thread' },
    })
    expect(useChatStore.getState().sessionTitle).toBe('Renamed thread')
  })
})
