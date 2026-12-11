import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }))
vi.mock('@/core/storage/mmkvStorage', () => ({
  zustandMMKVStorage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
  unlockSecureStorage: async () => {},
}))

import { useChatStore } from '@/store/useChatStore'
import type { HermesGatewayClient } from '@/core/gateway/client'

beforeEach(() => {
  useChatStore.setState(useChatStore.getInitialState())
  useChatStore.setState({ activeSessionId: 'sid-1', storedSessionId: 'stored-1' })
})

function fakeClient(responses: Record<string, unknown>) {
  return {
    connectionState: 'open',
    call: vi.fn((method: string) => {
      if (method in responses) return Promise.resolve(responses[method])
      return Promise.reject(new Error(`unexpected rpc ${method}`))
    }),
  } as unknown as HermesGatewayClient
}

describe('activeWorkers roster', () => {
  it('merges subagents and background processes', async () => {
    const client = fakeClient({
      'subagent.list': {
        subagents: [
          {
            subagent_id: 'sa-1',
            goal: 'task-1',
            tool_count: 4,
            last_tool: 'read_file',
          },
        ],
      },
      'process.list': {
        processes: [{ session_id: 'proc-9', command: 'cmd-1' }],
      },
    })
    await useChatStore.getState().refreshActiveWorkers(client, 'default')

    const workers = useChatStore.getState().activeWorkers
    expect(workers.map((w) => w.kind)).toEqual(['worker', 'process'])
    expect(workers[0]?.label).toBe('task-1')
    expect(workers[0]?.detail).toContain('read_file')
    expect(workers[1]?.label).toBe('cmd-1')
  })

  it('clears and skips without a live session or connection', async () => {
    useChatStore.setState({ activeSessionId: null })
    const client = fakeClient({})
    await useChatStore.getState().refreshActiveWorkers(client, 'default')
    expect(useChatStore.getState().activeWorkers).toEqual([])
  })

  it('drops results when the session switched mid-flight', async () => {
    let releaseRpc: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      releaseRpc = resolve
    })
    const client = {
      connectionState: 'open',
      call: vi.fn(
        () =>
          new Promise((resolve) =>
            gate.then(() =>
              resolve({ subagents: [{ subagent_id: 'x', goal: 'late response' }] }),
            ),
          ),
      ),
    } as unknown as HermesGatewayClient

    const pending = useChatStore.getState().refreshActiveWorkers(client, 'default')
    useChatStore.setState({ activeSessionId: 'sid-other' })
    releaseRpc()
    await pending
    expect(useChatStore.getState().activeWorkers).toEqual([])
  })

  it('skips activeWorkers state replacement when polled workers are unchanged', async () => {
    useChatStore.setState({
      activeSessionId: 'rt-w',
      storedSessionId: 'st-w',
      activeWorkers: [],
    })
    const client = {
      connectionState: 'open',
      call: vi.fn(async (method: string) => {
        if (method === 'subagent.list') {
          return {
            subagents: [{ subagent_id: 'sub-1', goal: 'audit', status: 'running' }],
          }
        }
        return { processes: [] }
      }),
    } as unknown as HermesGatewayClient

    await useChatStore.getState().refreshActiveWorkers(client, 'default')
    const firstRef = useChatStore.getState().activeWorkers
    expect(firstRef).toHaveLength(1)

    await useChatStore.getState().refreshActiveWorkers(client, 'default')
    expect(useChatStore.getState().activeWorkers).toBe(firstRef)
  })
})
