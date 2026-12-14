import { act, useRef } from 'react'
import { AppState } from 'react-native'
import { createRoot } from 'test-renderer'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { DrawerSidebar } from '@/components/chat/DrawerSidebar'
import type { HermesGatewayClient } from '@/core/gateway/client'
import { GatewayProvider } from '@/runtime/GatewayProvider'
import type { ConnectionState, GatewayEvent, SessionListParams, SessionListResult, SessionListRow } from '@/core/gateway/protocol'
import type { CronJobRow } from '@/core/gateway/sessionRows'
import { useChatStore } from '@/store/useChatStore'
import { useSessionsStore } from '@/store/useSessionsStore'
import { useSettingsStore } from '@/store/useSettingsStore'

vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => {} }) },
  Appearance: { getColorScheme: () => 'dark' },
  Platform: { OS: 'ios', select: (choices: { ios: unknown }) => choices.ios },
  useColorScheme: () => 'dark',
  useWindowDimensions: () => ({ width: 390, height: 844 }),
  Keyboard: { dismiss: vi.fn() },
  StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {}, hairlineWidth: 1 },
  ActivityIndicator: 'ActivityIndicator', Pressable: 'Pressable', SectionList: 'SectionList',
  Text: 'Text', TextInput: 'TextInput', View: 'View',
}))
vi.mock('react-native-gesture-handler', () => ({
  Gesture: { Pan: () => {
    const pan = { enabled: () => pan, activeOffsetX: () => pan, failOffsetX: () => pan, failOffsetY: () => pan,
      onStart: () => pan, onUpdate: () => pan, onEnd: () => pan }
    return pan
  } },
  GestureDetector: 'GestureDetector',
}))
vi.mock('react-native-reanimated', () => ({
  default: { View: 'View' }, useSharedValue: (value: number) => useRef({ value }).current,
  useAnimatedReaction: () => {},
  useAnimatedStyle: () => ({}), withSpring: (value: number) => value,
}))
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }))
vi.mock('@expo/vector-icons/Feather', () => ({ default: 'Feather' }))
vi.mock('expo-blur', () => ({ BlurView: 'BlurView' }))
vi.mock('expo-linear-gradient', () => ({ LinearGradient: 'LinearGradient' }))
vi.mock('expo-glass-effect', () => ({ GlassView: 'GlassView' }))
vi.mock('expo-haptics', () => ({ impactAsync: async () => {}, selectionAsync: async () => {}, ImpactFeedbackStyle: { Light: 'light' } }))
vi.mock('expo-router', () => ({ useRouter: () => ({}) }))
vi.mock('@/core/i18n', () => ({
  // Keys come back verbatim; interpolation values ride along so a count can be asserted.
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => (params ? `${key} ${JSON.stringify(params)}` : key),
  }),
}))
vi.mock('expo-notifications', () => ({ scheduleNotificationAsync }))
vi.mock('@/core/gateway/tunnelRecovery', () => ({ pollRendezvous: vi.fn(async () => {}) }))
vi.mock('@/core/storage/mmkvStorage', () => ({
  zustandMMKVStorage: {
    getItem: (key: string) => disk.get(key) ?? null,
    setItem: (key: string, value: string) => { disk.set(key, value) },
    removeItem: (key: string) => { disk.delete(key) },
  },
  getOrCreateDeviceLockIdentity: async () => ({}),
}))
vi.mock(import('@/core/gateway/client'), async importOriginal => ({
  ...await importOriginal(),
  HermesGatewayClient: class { constructor() { return gateway } } as unknown as typeof HermesGatewayClient,
}))

const disk = vi.hoisted(() => new Map<string, string>())
const scheduleNotificationAsync = vi.hoisted(() => vi.fn(async () => 'notif-id'))
const stateListeners = new Set<(state: ConnectionState) => void>()
const eventListeners = new Set<(event: GatewayEvent) => void>()
function emit(type: 'sessions.changed' | 'cron.changed') {
  for (const listener of eventListeners) listener({ type, payload: {} })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function transition(state: ConnectionState) {
  gateway.connectionState = state
  for (const listener of stateListeners) listener(state)
}
const gateway = {
  connectionState: 'idle' as ConnectionState,
  connect: vi.fn(async () => { transition('connecting') }),
  disconnect: () => transition('closed'),
  clearReplayState: vi.fn(),
  call: vi.fn<(method: string, params: SessionListParams) => Promise<unknown>>(),
  onStateChange: (listener: (state: ConnectionState) => void) => {
    stateListeners.add(listener)
    return () => stateListeners.delete(listener)
  },
  onAny: (listener: (event: GatewayEvent) => void) => {
    eventListeners.add(listener)
    return () => eventListeners.delete(listener)
  },
}
const resume = vi.fn<ReturnType<typeof useChatStore.getState>['resumeSession']>(async () => null)
let root: ReturnType<typeof createRoot>

function lists(
  reply: (params: SessionListParams) => SessionListResult | Promise<SessionListResult>,
  legacy = false,
) {
  gateway.call.mockImplementation(async (method, params) => {
    if (method === 'session.list') {
      const result = await reply(params)
      return legacy ? result : { scope: params.scope ?? 'live', ...result }
    }
    if (method === 'session.active_list') return { sessions: [] }
    if (method === 'subagent.roster') return { sessions: [] }
    if (method === 'profiles.list') return { profiles: [] }
    if (method === 'rendezvous.info') return undefined
    throw new Error(`Unexpected RPC: ${method}`)
  })
}

async function mount() {
  await act(async () => root.render(<GatewayProvider><DrawerSidebar visible onClose={() => {}} /></GatewayProvider>))
  await act(async () => transition('open'))
}

async function type(query: string) {
  let input = root.container.queryAll(node => node.type === 'TextInput')[0]
  if (!input) {
    const searchBtn = root.container.queryAll(node => node.props?.testID === 'drawer-search')[0]
    await act(async () => searchBtn!.props.onPress())
    input = root.container.queryAll(node => node.type === 'TextInput')[0]
  }
  await act(async () => input!.props.onChangeText(query))
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

function visibleIds(): string[] {
  return root.container.queryAll(node => node.type === 'SectionList')[0]!.props.sections
    .flatMap((section: { data: SessionListRow[] }) => section.data.map(row => row.id))
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  vi.clearAllMocks()
  AppState.currentState = 'active'
  disk.clear()
  root = createRoot()
  gateway.connectionState = 'idle'
  useSettingsStore.setState({
    ...useSettingsStore.getInitialState(), gatewayUrl: 'https://test.invalid',
    sessionToken: 'test-token', serverPublicKey: 'test-key', hydrated: true,
    hydrateSecureToken: async () => {},
  })
  useChatStore.setState({
    ...useChatStore.getInitialState(), resumeSession: resume,
    syncActiveSessionTranscript: vi.fn(async () => {}),
  })
  useSessionsStore.setState(useSessionsStore.getInitialState())
})

afterEach(async () => {
  await act(async () => root.unmount())
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('keeps the restored chat and drawer before connect, but clears both on a real profile change', async () => {
  useSettingsStore.setState(useSettingsStore.getInitialState())
  useSettingsStore.setState({ hydrateSecureToken: async () => {} })
  await act(async () => root.render(<GatewayProvider><DrawerSidebar visible onClose={() => {}} /></GatewayProvider>))
  const message = { id: 'cached', role: 'user', text: 'Saved conversation', timestamp: 1 }
  const row = { id: 'cached-chat', title: 'Saved conversation' }
  disk.set('hermes-mobile-settings', JSON.stringify({ version: 2, state: { gatewayUrl: 'https://test.invalid', profile: 'work' } }))
  disk.set('hermes-mobile-sessions', JSON.stringify({ version: 1, state: { sessions: [row], pinnedIds: [] } }))
  disk.set('hermes-mobile-chat', JSON.stringify({ version: 1, state: { storedSessionId: row.id, messages: [message] } }))
  await act(async () => {
    // _layout restores the stores in the same turn after encrypted storage opens.
    void useSettingsStore.persist.rehydrate()
    void useSessionsStore.persist.rehydrate()
    void useChatStore.persist.rehydrate()
  })
  expect(useSettingsStore.getState().profile).toBe('work')
  expect(gateway.connectionState).not.toBe('open')
  expect(useChatStore.getState().messages).toEqual([message])
  expect(visibleIds()).toEqual([row.id])
  expect(JSON.parse(disk.get('hermes-mobile-chat')!).state.messages).toEqual([message])

  lists(({ profile }) => ({ sessions: profile === 'work' ? [row] : [] }))
  await act(async () => transition('open'))
  expect(resume).toHaveBeenCalledExactlyOnceWith(gateway, row.id, 'work', expect.any(String), false)
  await act(async () => useSettingsStore.setState({ profile: 'other' }))
  expect(useChatStore.getState().messages).toEqual([])
  expect(visibleIds()).toEqual([])
  expect(JSON.parse(disk.get('hermes-mobile-chat')!).state.messages).toEqual([])
})

it('debounces stored search beyond the recent list, keeps preview matches, and restores the base on clear', async () => {
  const local = { id: 'live', title: 'Live chat', preview: 'Saw the NEEDLE today', running: true }
  const recent = [local, ...Array.from({ length: 100 }, (_, i) => ({ id: `recent-${i}` }))]
  // The gateway matches stored IDs as well as titles, even when the drawer cannot match the row locally.
  const older = Array.from({ length: 101 }, (_, i) => ({ id: `needle-${i}`, title: 'Archived conversation' }))
  lists(({ scope, query, limit }) => ({
    sessions: (scope === 'stored' && query
      ? [...recent, ...older].filter(row => row.id.includes(query))
      : recent).slice(0, limit ?? undefined),
  }))
  await mount()
  const base = visibleIds()
  expect(base).not.toContain(older[0]!.id)
  gateway.call.mockClear()

  await type('nee')
  await advance(100)
  await type('  needle  ')
  await advance(100)
  expect(visibleIds()).toEqual([local.id])
  expect(gateway.call).not.toHaveBeenCalled()
  await advance(400)
  expect(gateway.call).toHaveBeenCalledExactlyOnceWith('session.list', {
    profile: 'default', scope: 'stored', query: 'needle', picker: true, limit: 200,
  })
  expect(visibleIds()).toEqual([local.id, ...older.map(row => row.id)])

  await type('')
  expect(visibleIds()).toEqual(base)
  await advance(500)
  expect(gateway.call).toHaveBeenCalledTimes(1)
})

it('does not show unrelated rows when the serve fallback ignores the search query', async () => {
  const local = { id: 'nearby', title: 'Recent chat', preview: 'Has the needle' }
  lists(() => ({ sessions: [local, { id: 'unrelated', title: 'Unrelated chat' }] }), true)
  await mount()
  await type('needle')
  await advance(500)
  expect(gateway.call).toHaveBeenCalledWith('session.list', expect.objectContaining({ query: 'needle' }))
  expect(visibleIds()).toEqual([local.id])
})

it('uses the unfiltered snapshot for default selection and cron sync without overwriting stored search results', async () => {
  const opening = deferred<SessionListResult>()
  const searchHit = { id: 'needle-old', title: 'Old conversation' }
  const latest = { id: 'latest', title: 'Most recent' }
  const cron = { id: 'cron', source: 'cron', title: 'Cron job', preview: 'Report body', message_count: 1 }
  lists(({ query }) => query ? { sessions: [searchHit] } : opening.promise)
  await mount()
  await type('needle')
  await advance(500)
  expect(visibleIds()).toEqual([searchHit.id])

  await act(async () => opening.resolve({ sessions: [cron, latest] }))
  expect(resume).toHaveBeenCalledExactlyOnceWith(gateway, latest.id, 'default', latest.title)
  expect(visibleIds()).toEqual([searchHit.id])

  lists(({ query }) => ({ sessions: query ? [] : [{ ...cron, message_count: 2 }, { id: 'newer' }] }))
  await act(async () => emit('cron.changed'))
  expect(scheduleNotificationAsync).not.toHaveBeenCalled()
  expect(visibleIds()).toEqual([searchHit.id])
  await type('')
  expect(visibleIds()).toEqual(['newer'])
})

it('relies solely on remote push and never schedules local notifications for cron rows', async () => {
  const nowSec = Math.floor(Date.now() / 1000)
  const recentCron = {
    id: 'cron-recent',
    source: 'cron',
    title: 'job-a · 02',
    preview: 'Recent report',
    message_count: 2,
    last_active_at: nowSec - 120,
  }
  const olderCron = {
    id: 'cron-old',
    source: 'cron',
    title: 'job-a · 01',
    preview: 'Old report',
    message_count: 4,
    last_active_at: nowSec - 4 * 24 * 3600,
  }
  lists(({ scope }) => ({
    sessions: scope === 'stored' ? [recentCron] : [],
  }))
  await mount()

  lists(({ scope }) => ({
    sessions: scope === 'stored' ? [recentCron, olderCron] : [],
  }))
  await act(async () => emit('cron.changed'))
  expect(useSessionsStore.getState().sessions.map((s) => s.id)).toEqual([
    recentCron.id,
    olderCron.id,
  ])
  expect(scheduleNotificationAsync).not.toHaveBeenCalled()
})

it('lists the cron jobs first and one job\'s reports after entering it', async () => {
  const nowSec = Math.floor(Date.now() / 1000)
  // A scheduler-shaped stamp for a run that started `minutesAgo` (the day is fixed; only the shape matters).
  const stamp = (minutesAgo: number) => {
    const total = 9 * 60 - minutesAgo
    return `Dec 14 ${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
  }
  const run = (job: string, minutesAgo: number): SessionListRow => ({
    id: `${job}-${minutesAgo}`,
    source: 'cron',
    title: `${job} · ${stamp(minutesAgo)}`,
    message_count: 2,
    started_at: nowSec - minutesAgo * 60,
    last_active_at: nowSec - minutesAgo * 60,
  })
  // The feed arrives with the older job first and each job's runs oldest first.
  const jobA = [4, 3, 2, 1, 0].map(n => run('job-a', n))
  const feed = [run('job-b', 60), ...jobA]
  lists(({ scope }) => ({ sessions: scope === 'stored' ? feed : [] }))
  await mount()
  const list = () => root.container.queryAll(node => node.type === 'SectionList')[0]!
  const cronPill = root.container.queryAll(node =>
    node.type === 'Text' && String(node.children) === 'drawer.reportsPill')[0]!.parent!
  await act(async () => cronPill.props.onPress())

  type Item = SessionListRow | CronJobRow
  const sections = () => list().props.sections as Array<{ data: Item[] }>
  const items = () => sections().flatMap(section => section.data)
  const reportIds = () => items().map(item => (item as SessionListRow).id)
  const jobList = [{ kind: 'job', job: 'job-a', count: 5 }, { kind: 'job', job: 'job-b', count: 1 }]
  // Draws the row the list shows at `index` right now, so every press goes through the current row's own wiring.
  const drawRow = async (index: number) => {
    const rowRoot = createRoot()
    await act(async () => rowRoot.render(list().props.renderItem({ item: items()[index], section: sections()[0] })))
    const button = rowRoot.container.queryAll(node => node.type === 'Pressable')[0]!
    const texts = rowRoot.container.queryAll(node => node.type === 'Text').map(node => String(node.children))
    return { button, texts, close: () => act(async () => rowRoot.unmount()) }
  }
  const pressJob = async () => {
    const row = await drawRow(0)
    const label = row.button.props.accessibilityLabel as string
    expect(row.button.props.accessibilityRole).toBe('button')
    await act(async () => row.button.props.onPress())
    await row.close()
    return label
  }

  // Level one shows only the jobs, each with its run count; no report rows.
  expect(items()).toEqual(jobList)
  const jobLine = await drawRow(0)
  expect(jobLine.texts).toEqual(['job-a', '5'])
  await jobLine.close()
  expect(await pressJob()).toBe('job-a, drawer.cronRuns {"count":5}')
  expect(reportIds()).toEqual(['job-a-0', 'job-a-1', 'job-a-2', 'job-a-3', 'job-a-4'])

  // A report line shows only its stamp, not the repeated job name.
  const reportLine = await drawRow(0)
  expect(reportLine.texts).toEqual([stamp(0)])
  await reportLine.close()
  const title = root.container.queryAll(node => node.type === 'Text' && String(node.children) === 'job-a')[0]
  expect(title).toBeDefined()

  // The back control returns to the job list.
  const back = root.container.queryAll(node =>
    node.type === 'Text' && String(node.children) === 'drawer.reportsPill')[0]!.parent!
  expect(back.type).toBe('Pressable')
  await act(async () => back.props.onPress())
  expect(items()).toEqual(jobList)

  // A job opened and then emptied falls back to the job list and stays there when the job returns.
  await pressJob()
  expect(reportIds()).toEqual(['job-a-0', 'job-a-1', 'job-a-2', 'job-a-3', 'job-a-4'])
  lists(({ scope }) => ({ sessions: scope === 'stored' ? [run('job-b', 60)] : [] }))
  await act(async () => emit('cron.changed'))
  expect(items()).toEqual([{ kind: 'job', job: 'job-b', count: 1 }])
  const jobListAfter = [{ kind: 'job', job: 'job-a', count: 1 }, { kind: 'job', job: 'job-b', count: 1 }]
  lists(({ scope }) => ({ sessions: scope === 'stored' ? [run('job-b', 60), run('job-a', 0)] : [] }))
  await act(async () => emit('cron.changed'))
  expect(items()).toEqual(jobListAfter)

  // Another profile starts at the job list even when the switch happened with the drawer closed.
  await pressJob()
  expect(reportIds()).toEqual(['job-a-0'])
  const drawer = (visible: boolean) => (
    <GatewayProvider><DrawerSidebar visible={visible} onClose={() => {}} /></GatewayProvider>
  )
  await act(async () => root.render(drawer(false)))
  await act(async () => useSettingsStore.setState({ profile: 'other' }))
  await act(async () => root.render(drawer(true)))
  expect(items()).toEqual(jobListAfter)
})

it('shows stored chats alongside live chats and loads older chats at the end of the drawer', async () => {
  lists(({ scope, cursor }) => {
    if (scope !== 'stored') return { sessions: [{ id: 'live', title: 'Live chat' }] }
    return cursor
      ? { sessions: [{ id: 'older', title: 'Older chat' }] }
      : { sessions: [{ id: 'stored', title: 'Closed chat' }, { id: 'root', resolved_id: 'live' }], next_cursor: 'page-2' }
  })
  await mount()
  expect(visibleIds()).toEqual(['live', 'stored'])
  const list = root.container.queryAll(node => node.type === 'SectionList')[0]!
  await act(async () => { list.props.onEndReached(); list.props.onEndReached() })
  expect(gateway.call.mock.calls.filter(([method, params]) => method === 'session.list' && params.cursor === 'page-2')).toHaveLength(1)
  expect(visibleIds()).toEqual(['live', 'stored', 'older'])
  await act(async () => emit('sessions.changed'))
  expect(visibleIds()).toEqual(['live', 'stored', 'older'])
})

it('discards a pending older page when the profile changes', async () => {
  const older = deferred<SessionListResult>()
  lists(({ profile, scope, cursor }) => {
    if (cursor) return older.promise
    if (scope === 'stored') return { sessions: [], next_cursor: profile === 'default' ? 'older-page' : null }
    return { sessions: [{ id: `${profile}-live` }] }
  })
  await mount()
  const list = root.container.queryAll(node => node.type === 'SectionList')[0]!
  await act(async () => list.props.onEndReached())
  expect(gateway.call).toHaveBeenCalledWith('session.list', expect.objectContaining({ cursor: 'older-page' }))
  await act(async () => useSettingsStore.setState({ profile: 'other' }))
  await act(async () => older.resolve({ sessions: [{ id: 'default-old' }] }))
  expect(visibleIds()).toEqual(['other-live'])
})

it('keeps legacy serve listing to one request without paging controls', async () => {
  lists(() => ({ sessions: [{ id: 'legacy' }] }), true)
  await mount()
  expect(visibleIds()).toEqual(['legacy'])
  expect(gateway.call.mock.calls.filter(([method]) => method === 'session.list')).toHaveLength(1)
  const list = root.container.queryAll(node => node.type === 'SectionList')[0]!
  expect(list.props.onEndReached).toBeUndefined()
})

it('coalesces overlapping list invalidations and fetches the newest snapshot once more', async () => {
  lists(() => ({ sessions: [{ id: 'initial' }] }))
  await mount()
  const pending = deferred<SessionListResult>()
  let requests = 0
  lists(({ scope }) => scope === 'stored'
    ? { sessions: [] }
    : ++requests === 1 ? pending.promise : { sessions: [{ id: 'latest' }] })
  await act(async () => {
    for (let i = 0; i < 10; i++) emit(i % 2 ? 'sessions.changed' : 'cron.changed')
  })
  expect(requests).toBe(1)
  await act(async () => pending.resolve({ sessions: [{ id: 'intermediate' }] }))
  expect(requests).toBe(2)
  expect(visibleIds()).toEqual(['latest'])
})

it.each(['success', 'failure'] as const)('ignores a late search %s from the previous profile', async outcome => {
  const oldSearch = deferred<SessionListResult>()
  const oldList = deferred<SessionListResult>()
  lists(({ query }) => query ? oldSearch.promise : { sessions: [{ id: 'default-base', title: 'Needle' }] })
  await mount()
  await type('needle')
  await advance(500)
  expect(gateway.call).toHaveBeenCalledWith('session.list', expect.objectContaining({ profile: 'default', query: 'needle' }))
  expect(visibleIds()).toEqual(['default-base'])

  lists(() => oldList.promise)
  await act(async () => emit('sessions.changed'))
  await act(async () => {
    transition('closed')
    useSettingsStore.setState({ profile: 'other' })
  })
  await act(async () => {
    oldList.resolve({ sessions: [{ id: 'late-base', title: 'Needle' }] })
    if (outcome === 'success') oldSearch.resolve({ sessions: [{ id: 'late-hit' }] })
    else oldSearch.reject(new Error('Stale search failure'))
  })
  expect(visibleIds()).toEqual([])
  expect(useSessionsStore.getState().error).toBeNull()

  lists(({ query }) => ({ sessions: [{ id: query ? 'other-hit' : 'other-base' }] }))
  await act(async () => transition('open'))
  await advance(500)
  expect(visibleIds()).toEqual(['other-hit'])
  expect(resume).toHaveBeenLastCalledWith(gateway, 'other-base', 'other', 'Hermes')
})

it('ignores superseded search results during debounce and after the newest result arrives', async () => {
  const alpha = deferred<SessionListResult>()
  const beta = deferred<SessionListResult>()
  lists(({ query }) => query === 'alpha' ? alpha.promise : query === 'beta' ? beta.promise
    : { sessions: [{ id: query ? 'gamma-hit' : 'base' }] })
  await mount()

  await type('alpha')
  await advance(500)
  await type('beta')
  await act(async () => alpha.resolve({ sessions: [{ id: 'alpha-hit' }] }))
  expect(visibleIds()).toEqual([])

  await advance(500)
  await type('gamma')
  await advance(500)
  expect(visibleIds()).toEqual(['gamma-hit'])
  await act(async () => beta.resolve({ sessions: [{ id: 'beta-hit' }] }))
  expect(visibleIds()).toEqual(['gamma-hit'])
  expect(gateway.call.mock.calls.flatMap(([, params]) => params.query ?? [])).toEqual(['alpha', 'beta', 'gamma'])
})

it('does not publish a search failure after the drawer has cleared the query', async () => {
  const response = deferred<SessionListResult>()
  lists(({ query }) => query ? response.promise : { sessions: [{ id: 'base' }] })
  await mount()
  await type('needle')
  await advance(500)
  expect(gateway.call).toHaveBeenCalledWith('session.list', expect.objectContaining({ query: 'needle' }))
  await type('')
  await act(async () => response.reject(new Error('Stale failure')))
  expect(visibleIds()).toEqual(['base'])
  expect(useSessionsStore.getState().error).toBeNull()
})

it.each(['archiveSession', 'deleteSession'] as const)('removes a stored-only search result on %s', async action => {
  const hit = { id: 'stored-only', resolved_id: 'resolved' }
  lists(({ query }) => ({ sessions: query ? [hit] : [{ id: 'base' }] }))
  useSessionsStore.setState({ mutateSession: vi.fn(async () => ({})) })
  await mount()
  await type('stored')
  await advance(500)
  expect(visibleIds()).toEqual([hit.id])
  await act(async () => {
    await useSessionsStore.getState()[action](gateway as unknown as HermesGatewayClient, hit.resolved_id)
  })
  expect(visibleIds()).toEqual([])
  await type('')
  expect(visibleIds()).toEqual(['base'])
})

it('does not start a refresh for the old profile when a pending fork finishes', async () => {
  const branch = deferred<{ branched_session_id: string }>()
  useSessionsStore.setState({ mutateSession: () => branch.promise })
  lists(({ profile }) => ({ sessions: [{ id: `${profile}-base` }] }))
  await mount()
  const fork = useSessionsStore.getState().forkSession(gateway as unknown as HermesGatewayClient, 'default-base')
  await act(async () => useSettingsStore.setState({ profile: 'other' }))
  expect(visibleIds()).toEqual(['other-base'])
  await act(async () => branch.resolve({ branched_session_id: 'branch' }))
  expect(visibleIds()).toEqual(['other-base'])
  await expect(fork).resolves.toBeNull()
})

it('shows background live badges for the open chat with activeWorkers and other chats from subagent.roster', async () => {
  useSessionsStore.getState().resetSessionLists()
  gateway.call.mockImplementation(async (method, params) => {
    if (method === 'session.list') {
      return {
        scope: params.scope ?? 'live',
        sessions: [
          { id: 'open-chat', title: 'Open chat' },
          { id: 'other-chat', title: 'Other chat' },
          { id: 'idle-chat', title: 'Idle chat' },
        ],
      }
    }
    if (method === 'session.active_list') return { sessions: [] }
    if (method === 'subagent.roster') {
      return { sessions: [{ session_id: 'other-chat', subagents: 0, background: 1 }] }
    }
    if (method === 'subagent.list') return { subagents: [] }
    if (method === 'process.list') {
      return { processes: [{ session_id: 'proc-1', command: 'train.py' }] }
    }
    if (method === 'profiles.list') return { profiles: [] }
    if (method === 'rendezvous.info') return undefined
    throw new Error(`Unexpected RPC: ${method}`)
  })
  useChatStore.setState({
    storedSessionId: 'open-chat',
    activeSessionId: 'rt-open',
    isStreaming: false,
    activeWorkers: [],
  })
  await mount()
  const sectionList = root.container.queryAll(node => node.type === 'SectionList')[0]!
  const badgeFor = (id: string) => {
    const row = sectionList.props.renderItem({ item: { id }, section: { key: 'today', title: 'Today', data: [] } })
    return row.props.liveState
  }
  expect(badgeFor('open-chat')).toBe('background')
  expect(badgeFor('other-chat')).toBe('background')
  expect(badgeFor('idle-chat')).toBeNull()
  expect(sectionList.props.extraData).toMatchObject({
    openLiveState: 'background',
    liveStatusById: { 'other-chat': 'background' },
  })
  useSessionsStore.getState().setSearchQuery('open')
  await act(async () => {
    root.render(<GatewayProvider><DrawerSidebar visible={false} onClose={vi.fn()} /></GatewayProvider>)
  })
  expect(sectionList.props.extraData).toBe('closed')
  expect(useSessionsStore.getState().searchQuery).toBe('')
})
