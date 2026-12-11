import { beforeEach, describe, expect, it, vi } from 'vitest'
import { GatewayRpcError, type HermesGatewayClient } from '@/core/gateway/client'
import { translate } from '@/core/i18n/translate'
import { invalidateSessionHydrations, useChatStore } from '@/store/useChatStore'
import { useSessionsStore } from '@/store/useSessionsStore'

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }))

const storage = vi.hoisted(() => ({
  loadServerToken: vi.fn<(url: string) => Promise<string>>(),
  saveServerToken: vi.fn<(url: string, token: string) => Promise<void>>(),
  deleteServerToken: vi.fn<(url: string) => Promise<void>>(),
  unlockSecureStorage: vi.fn(async () => {}),
  zustandMMKVStorage: {
    getItem: vi.fn<(name: string) => string | null>(() => null),
    setItem: vi.fn(),
    removeItem: vi.fn(),
  },
}))

vi.mock('@/core/storage/mmkvStorage', () => storage)

import { useSettingsStore } from '@/store/useSettingsStore'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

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

function resetSettings() {
  useSettingsStore.setState({
    gatewayUrl: '',
    profile: 'default',
    availableProfiles: ['default'],
    sessionToken: '',
    savedServers: [],
    serverPublicKey: '',
    expoPushToken: null,
    pinnedModels: [],
    appTheme: 'auto',
    appLanguage: 'en',
    mainModel: '',
    mainModelProvider: '',
    hydrated: false,
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  invalidateSessionHydrations()
  storage.loadServerToken.mockResolvedValue('')
  storage.saveServerToken.mockResolvedValue()
  storage.deleteServerToken.mockResolvedValue()
  storage.zustandMMKVStorage.getItem.mockReturnValue(null)
  resetSettings()
  useChatStore.setState(useChatStore.getInitialState())
  useSessionsStore.setState(useSessionsStore.getInitialState())
})

describe('settings server key and secure-token races', () => {
  it('restores the public key belonging to a selected saved server', async () => {
    await useSettingsStore
      .getState()
      .setConnection('https://one.example', 'token-one', 'default', 'One', 'key-one')
    await useSettingsStore
      .getState()
      .setConnection('https://two.example', 'token-two', 'default', 'Two', 'key-two')
    await useSettingsStore
      .getState()
      .setConnection('https://three.example', 'token-three', 'default', 'Three')
    expect(useSettingsStore.getState().serverPublicKey).toBe('')

    const first = useSettingsStore
      .getState()
      .savedServers.find((server) => server.url === 'https://one.example')!
    await useSettingsStore.getState().selectSavedServer(first.id)

    expect(useSettingsStore.getState().gatewayUrl).toBe('https://one.example')
    expect(useSettingsStore.getState().serverPublicKey).toBe('key-one')
  })

  it('migrates a persisted global key into the matching saved-server record and strips legacy tokens', async () => {
    storage.zustandMMKVStorage.getItem.mockReturnValue(
      JSON.stringify({
        state: {
          gatewayUrl: 'https://persisted.example',
          profile: 'default',
          serverPublicKey: 'persisted-server-key',
          savedServers: [
            {
              id: 'persisted',
              name: 'Persisted',
              url: 'https://persisted.example',
              token: 'legacy-secret',
              profile: 'default',
            },
            {
              id: 'other',
              name: 'Other',
              url: 'https://other.example',
              token: 'legacy-other-secret',
              profile: 'default',
            },
          ],
        },
        version: 1,
      }),
    )

    await useSettingsStore.persist.rehydrate()

    const state = useSettingsStore.getState()
    expect(state).toMatchObject({
      gatewayUrl: 'https://persisted.example',
      serverPublicKey: 'persisted-server-key',
    })
    const persisted = state.savedServers.find((s) => s.id === 'persisted')
    const other = state.savedServers.find((s) => s.id === 'other')
    expect(persisted?.serverPublicKey).toBe('persisted-server-key')
    expect(other?.serverPublicKey).toBeUndefined()
    expect('token' in (persisted ?? {})).toBe(false)
    expect('token' in (other ?? {})).toBe(false)
  })

  it('loads the active URL token during hydration', async () => {
    storage.loadServerToken.mockResolvedValue('secure-active-token')
    useSettingsStore.setState({
      gatewayUrl: 'https://active.example',
      sessionToken: '',
      serverPublicKey: 'active-server-key',
      savedServers: [
        {
          id: 'active',
          name: 'Active',
          url: 'https://active.example',
          profile: 'default',
          serverPublicKey: 'active-server-key',
        },
        {
          id: 'other',
          name: 'Other',
          url: 'https://other.example',
          profile: 'default',
        },
      ],
    })

    await useSettingsStore.getState().hydrateSecureToken()

    expect(useSettingsStore.getState()).toMatchObject({
      serverPublicKey: 'active-server-key',
      sessionToken: 'secure-active-token',
    })
    expect(storage.loadServerToken).toHaveBeenCalledWith('https://active.example')
  })

  it('loads the next saved server key when the active server is removed', async () => {
    await useSettingsStore
      .getState()
      .setConnection('https://one.example', 'token-one', 'default', 'One', 'key-one')
    await useSettingsStore
      .getState()
      .setConnection('https://two.example', 'token-two', 'default', 'Two', 'key-two')
    const current = useSettingsStore
      .getState()
      .savedServers.find((server) => server.url === 'https://two.example')!

    await useSettingsStore.getState().removeSavedServer(current.id)

    expect(useSettingsStore.getState()).toMatchObject({
      gatewayUrl: 'https://one.example',
      serverPublicKey: 'key-one',
    })
  })

  it('restores the active server key from its URL-scoped record during hydration', async () => {
    useSettingsStore.setState({
      gatewayUrl: 'https://keyed.example',
      serverPublicKey: '',
      savedServers: [
        {
          id: 'keyed',
          name: 'Keyed',
          url: 'https://keyed.example',
          profile: 'default',
          serverPublicKey: 'keyed-public-key',
        },
      ],
    })

    await useSettingsStore.getState().hydrateSecureToken()

    expect(useSettingsStore.getState()).toMatchObject({
      serverPublicKey: 'keyed-public-key',
    })
    expect(useSettingsStore.getState().savedServers[0]?.serverPublicKey).toBe(
      'keyed-public-key',
    )
  })

  it('does not apply a late token hydration result after the active server changes', async () => {
    const gate = deferred<string>()
    storage.loadServerToken.mockReturnValue(gate.promise)
    useSettingsStore.setState({
      gatewayUrl: 'https://old.example',
      sessionToken: '',
      serverPublicKey: 'old-key',
      savedServers: [],
    })

    const hydration = useSettingsStore.getState().hydrateSecureToken()
    await Promise.resolve()
    await useSettingsStore
      .getState()
      .setConnection('https://new.example', 'new-token', 'default', 'New', 'new-key')
    gate.resolve('old-token')
    await hydration

    expect(useSettingsStore.getState()).toMatchObject({
      gatewayUrl: 'https://new.example',
      sessionToken: 'new-token',
      serverPublicKey: 'new-key',
      hydrated: true,
    })
  })

  it('loads the active server token on cold boot even when hydrateSecureToken starts before rehydrate resolves', async () => {
    vi.resetModules()
    const fresh = await import('@/store/useSettingsStore')
    storage.zustandMMKVStorage.getItem.mockReturnValue(
      JSON.stringify({
        state: {
          gatewayUrl: 'https://boot-order.example',
          serverPublicKey: 'boot-order-key',
          profile: 'default',
          savedServers: [],
        },
        version: 2,
      }),
    )
    storage.loadServerToken.mockResolvedValue('boot-order-token')

    const hydrating = fresh.useSettingsStore.getState().hydrateSecureToken()
    await fresh.useSettingsStore.persist.rehydrate()
    await hydrating

    expect(fresh.useSettingsStore.getState()).toMatchObject({
      hydrated: true,
      gatewayUrl: 'https://boot-order.example',
      sessionToken: 'boot-order-token',
    })
  })
})

describe('session and badge failure handling', () => {
  it('keeps prior liveStatusById when active_list rejects', async () => {
    const lastActive = { stored: 42 }
    const badges = { stored: 'working' as const }
    useSessionsStore.setState({
      liveStatusById: badges,
      lastActiveById: lastActive,
      runtimeToStoredId: {},
    })
    const { client } = makeStubClient({
      'session.active_list': () => Promise.reject(new Error('rpc down')),
      'subagent.roster': () => ({ sessions: [] }),
    })
    await useSessionsStore.getState().syncLiveStatuses(client)
    expect(useSessionsStore.getState().liveStatusById).toEqual(badges)
    expect(useSessionsStore.getState().lastActiveById).toEqual(lastActive)
  })

  it('marks sessions with running subagents or background processes from subagent.roster', async () => {
    useSessionsStore.getState().resetSessionLists()
    const { client } = makeStubClient({
      'session.active_list': () => ({
        sessions: [
          { id: 'rt-wait', session_key: 'st-wait', status: 'waiting' },
          { id: 'rt-work', session_key: 'st-work', status: 'working' },
        ],
      }),
      'subagent.roster': () => ({
        sessions: [
          { session_id: 'st-bg', subagents: 0, background: 1 },
          { session_id: 'st-sub', subagents: 2, background: 0 },
          { session_id: 'st-zero', subagents: 0, background: 0 },
          { session_id: 'st-wait', subagents: 1, background: 0 },
        ],
      }),
    })
    await useSessionsStore.getState().syncLiveStatuses(client)
    expect(useSessionsStore.getState().liveStatusById).toEqual({
      'st-bg': 'background',
      'st-sub': 'background',
      'st-wait': 'waiting',
      'rt-wait': 'waiting',
      'st-work': 'working',
      'rt-work': 'working',
    })
  })

  it('tolerates one transient subagent.roster error then clears stale background badges', async () => {
    vi.useFakeTimers()
    try {
      useSessionsStore.getState().resetSessionLists()
      useSessionsStore.setState({
        liveStatusById: { 'st-bg': 'background', 'st-old': 'working' },
      })
      const { client } = makeStubClient({
        'session.active_list': () => ({ sessions: [] }),
        'subagent.roster': () => Promise.reject(new Error('timeout')),
      })
      await useSessionsStore.getState().syncLiveStatuses(client)
      expect(useSessionsStore.getState().liveStatusById).toEqual({
        'st-bg': 'background',
      })

      vi.advanceTimersByTime(3000)
      await useSessionsStore.getState().syncLiveStatuses(client)
      expect(useSessionsStore.getState().liveStatusById).toEqual({})
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears background badges immediately when subagent.roster is unsupported', async () => {
    useSessionsStore.getState().resetSessionLists()
    useSessionsStore.setState({
      liveStatusById: { 'st-bg': 'background' },
    })
    const { client } = makeStubClient({
      'session.active_list': () => ({ sessions: [] }),
      'subagent.roster': () => Promise.reject(new GatewayRpcError('Method not found', -32601)),
    })
    await useSessionsStore.getState().syncLiveStatuses(client)
    expect(useSessionsStore.getState().liveStatusById).toEqual({})
  })

  it('sets an error instead of a silent empty transcript when history is unavailable', async () => {
    const { client } = makeStubClient({
      'session.resume': () => ({
        session_id: 'runtime-b',
        stored_session_id: 'stored-b',
        messages: [],
        info: {},
        running: false,
      }),
      'session.history': () => Promise.reject(new Error('history down')),
    })
    await useChatStore.getState().resumeSession(client, 'stored-b', 'default', 'Chat')
    expect(useChatStore.getState().error).toBe(translate('errors.historyUnavailable'))
  })

  it('maps subagent.roster runtime ids through active_list session_key and unblocks sync after resetSessionLists', async () => {
    useSessionsStore.getState().resetSessionLists()
    const slowActive = deferred<{ sessions: Array<{ id: string; session_key?: string; status?: string }> }>()
    const { client: oldClient } = makeStubClient({
      'session.active_list': () => slowActive.promise,
      'subagent.roster': () => ({ sessions: [] }),
    })
    const firstSync = useSessionsStore.getState().syncLiveStatuses(oldClient, 'default')
    useSessionsStore.getState().resetSessionLists()

    const { client: newClient } = makeStubClient({
      'session.active_list': () => ({
        sessions: [{ id: 'rt-bg', session_key: 'st-bg', status: 'idle' }],
      }),
      'subagent.roster': () => ({
        sessions: [{ session_id: 'rt-bg', subagents: 0, background: 1 }],
      }),
    })
    await useSessionsStore.getState().syncLiveStatuses(newClient, 'work')
    expect(useSessionsStore.getState().liveStatusById).toEqual({
      'rt-bg': 'background',
      'st-bg': 'background',
    })
    slowActive.resolve({ sessions: [] })
    await firstSync
  })

  it('preserves existing workers of the failing kind when refreshActiveWorkers partially fails', async () => {
    useChatStore.setState({
      activeSessionId: 'sid-1',
      storedSessionId: 'st-1',
      activeWorkers: [
        { id: 'sa-1', kind: 'worker', label: 'subagent' },
        { id: 'proc-old', kind: 'process', label: 'old' },
      ],
    })
    const { client } = makeStubClient({
      'subagent.list': () => Promise.reject(new Error('timeout')),
      'process.list': () => ({ processes: [] }),
    })
    await useChatStore.getState().refreshActiveWorkers(client, 'default')
    expect(useChatStore.getState().activeWorkers).toEqual([
      { id: 'sa-1', kind: 'worker', label: 'subagent' },
    ])
  })

  it('strips legacy top-level sessionToken and transient fields during settings rehydration', async () => {
    storage.zustandMMKVStorage.getItem.mockReturnValueOnce(
      JSON.stringify({
        version: 2,
        state: {
          gatewayUrl: 'https://gw.example',
          profile: 'work',
          sessionToken: 'leaked-legacy-token',
          hydrated: true,
          error: 'stale error',
        },
      }),
    )
    useSettingsStore.setState(useSettingsStore.getInitialState())
    await useSettingsStore.persist.rehydrate()
    const state = useSettingsStore.getState()
    expect(state.gatewayUrl).toBe('https://gw.example')
    expect(state.profile).toBe('work')
    expect(state.sessionToken).toBe('')
    expect(state.hydrated).toBe(false)
    expect(state.error).toBeNull()
  })
})
