import { act } from 'react'
import { createRoot } from 'test-renderer'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { HermesGatewayClient } from '@/core/gateway/client'
import { GatewayProvider, useGateway } from '@/runtime/GatewayProvider'
import { pollRendezvous } from '@/core/gateway/tunnelRecovery'
import type { ConnectionState, GatewayEvent } from '@/core/gateway/protocol'
import { useChatStore } from '@/store/useChatStore'
import { useSessionsStore } from '@/store/useSessionsStore'
import { useSettingsStore } from '@/store/useSettingsStore'
import { createAppStateFake, type AppStateFake } from './helpers/appStateFake'

/**
 * Mounts GatewayProvider against AppStateFake while stubbing only the
 * transport class HermesGatewayClient so the provider's background/foreground
 * policy executes directly: background disconnect of an idle open socket,
 * streaming protection, foreground supersede-redial, and list refresh.
 */

const appStateRef = vi.hoisted(() => ({ fake: null as AppStateFake | null }))
const stateListeners = vi.hoisted(() => new Set<(state: ConnectionState) => void>())
const eventListeners = vi.hoisted(() => new Set<(event: GatewayEvent) => void>())
const gatewaySpy = vi.hoisted(() => ({
  connect: vi.fn(async () => {}),
  disconnect: vi.fn(() => {}),
  call: vi.fn(async (_method: string, _params: unknown) => ({})),
  catchUp: vi.fn(async (_sessionId: string) => {}),
}))

vi.mock('react-native', () => ({
  AppState: {
    get currentState() {
      return appStateRef.fake?.currentState ?? 'active'
    },
    addEventListener: (type: string, handler: (state: string) => void) =>
      appStateRef.fake!.addEventListener(type, handler),
  },
  Appearance: { getColorScheme: () => 'dark' },
  Platform: { OS: 'ios', select: (choices: { ios: unknown }) => choices.ios },
  useColorScheme: () => 'dark',
  Keyboard: { dismiss: vi.fn() },
  StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {}, hairlineWidth: 1 },
  ActivityIndicator: 'ActivityIndicator',
  Pressable: 'Pressable',
  SectionList: 'SectionList',
  Text: 'Text',
  TextInput: 'TextInput',
  View: 'View',
}))
vi.mock('@/core/gateway/tunnelRecovery', () => ({ pollRendezvous: vi.fn(async () => {}) }))
vi.mock('@/core/storage/mmkvStorage', () => ({
  zustandMMKVStorage: {
    getItem: () => null,
    setItem: vi.fn(),
    removeItem: vi.fn(),
  },
  getOrCreateDeviceLockIdentity: async () => ({}),
  loadServerToken: async () => '',
  saveServerToken: async () => true,
}))
vi.mock(import('@/core/gateway/client'), async importOriginal => ({
  ...await importOriginal(),
  HermesGatewayClient: class {
    constructor() {
      return gateway as unknown as HermesGatewayClient
    }
  } as unknown as typeof HermesGatewayClient,
}))

const gateway = {
  connectionState: 'idle' as ConnectionState,
  e2eActive: false,
  encryptionFailure: null as string | null,
  connect: gatewaySpy.connect,
  disconnect: gatewaySpy.disconnect,
  clearReplayState: vi.fn(),
  call: gatewaySpy.call,
  catchUp: gatewaySpy.catchUp,
  onStateChange(listener: (state: ConnectionState) => void) {
    stateListeners.add(listener)
    listener(gateway.connectionState)
    return () => stateListeners.delete(listener)
  },
  onAny(listener: (event: GatewayEvent) => void) {
    eventListeners.add(listener)
    return () => eventListeners.delete(listener)
  },
}

const transition = (next: ConnectionState) => {
  gateway.connectionState = next
  for (const listener of [...stateListeners]) listener(next)
}

let appState: AppStateFake
let root: ReturnType<typeof createRoot> | undefined

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  appState = createAppStateFake()
  appStateRef.fake = appState
  stateListeners.clear()
  eventListeners.clear()
  gateway.connectionState = 'idle'
  gatewaySpy.connect.mockClear()
  gatewaySpy.disconnect.mockClear()
  gatewaySpy.call.mockClear()
  gatewaySpy.catchUp.mockClear()
  useSettingsStore.setState({
    hydrated: true,
    gatewayUrl: 'https://gw.invalid',
    sessionToken: 'tok-1',
    serverPublicKey: 'pk-1',
    profile: 'default',
  })
})

afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  root = undefined
  useChatStore.setState(useChatStore.getInitialState())
  useSessionsStore.setState(useSessionsStore.getInitialState())
  useSettingsStore.setState(useSettingsStore.getInitialState())
  appStateRef.fake = null
  vi.unstubAllGlobals()
})

async function mountProvider() {
  root = createRoot()
  await act(async () => {
    root!.render(<GatewayProvider>{null}</GatewayProvider>)
  })
}

const flush = () => act(async () => {})

it('subscribes to AppState change events with a real, removable subscription', async () => {
  await mountProvider()
  expect(appState.listenerCount('change')).toBeGreaterThanOrEqual(1)
})

it('background: disconnects an idle open connection exactly once', async () => {
  await mountProvider()
  await act(async () => transition('open'))
  // Ignore the initial mount dial; only what the background transition does.
  gatewaySpy.disconnect.mockClear()
  gatewaySpy.connect.mockClear()
  await act(async () => appState.transition('background'))
  expect(gatewaySpy.disconnect).toHaveBeenCalledTimes(1)
  expect(gatewaySpy.connect).not.toHaveBeenCalled()
})

it('background: keeps an open connection alive while a turn is streaming', async () => {
  await mountProvider()
  await act(async () => transition('open'))
  useChatStore.setState({ isStreaming: true })
  await act(async () => appState.transition('background'))
  expect(gatewaySpy.disconnect).not.toHaveBeenCalled()
})

it('background: does not disconnect when the client is already idle or closed', async () => {
  await mountProvider()
  await act(async () => transition('closed'))
  gatewaySpy.disconnect.mockClear()
  await act(async () => appState.transition('background'))
  expect(gatewaySpy.disconnect).not.toHaveBeenCalled()
})

it('background: disconnects connecting or reconnecting client to stop retry loops', async () => {
  await mountProvider()
  await act(async () => transition('connecting'))
  gatewaySpy.disconnect.mockClear()
  await act(async () => appState.transition('background'))
  expect(gatewaySpy.disconnect).toHaveBeenCalledTimes(1)

  await act(async () => appState.transition('active'))
  await act(async () => transition('reconnecting'))
  gatewaySpy.disconnect.mockClear()
  await act(async () => appState.transition('background'))
  expect(gatewaySpy.disconnect).toHaveBeenCalledTimes(1)
})

it('background: suspends periodic rendezvous polling while backgrounded', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  try {
    await mountProvider()
    await act(async () => transition('reconnecting'))
    vi.mocked(pollRendezvous).mockClear()
    await act(async () => appState.transition('background'))
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(pollRendezvous).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})

it('foreground after a background kill: re-dials with the stored credentials', async () => {
  await mountProvider()
  await act(async () => transition('open'))
  await act(async () => appState.transition('background'))
  expect(gatewaySpy.disconnect).toHaveBeenCalledTimes(1)
  // The provider marks its local state closed after the background kill.
  await act(async () => transition('closed'))
  gatewaySpy.connect.mockClear()
  await act(async () => appState.transition('active'))
  expect(gatewaySpy.connect).toHaveBeenCalledWith('https://gw.invalid', 'tok-1', 'pk-1')
})

it('foreground while connecting: supersede-redials instead of waiting', async () => {
  await mountProvider()
  await act(async () => transition('connecting'))
  gatewaySpy.connect.mockClear()
  await act(async () => appState.transition('active'))
  expect(gatewaySpy.connect).toHaveBeenCalledWith('https://gw.invalid', 'tok-1', 'pk-1')
})

it('foreground while open: keeps the live connection and refreshes the session list instead', async () => {
  await mountProvider()
  await act(async () => transition('open'))
  const listCallsBefore = gatewaySpy.call.mock.calls.filter(([m]) => m === 'session.list').length
  gatewaySpy.connect.mockClear()
  await act(async () => appState.transition('background'))
  await act(async () => transition('open'))
  await act(async () => appState.transition('active'))
  await flush()
  expect(gatewaySpy.connect).not.toHaveBeenCalled()
  const listCallsAfter = gatewaySpy.call.mock.calls.filter(([m]) => m === 'session.list').length
  expect(listCallsAfter).toBeGreaterThan(listCallsBefore)
})

it('unmount removes the AppState subscription (no ghost disconnects later)', async () => {
  await mountProvider()
  await act(async () => transition('open'))
  await act(async () => root!.unmount())
  root = undefined as unknown as ReturnType<typeof createRoot>
  expect(appState.listenerCount('change')).toBe(0)
  gatewaySpy.disconnect.mockClear()
  await act(async () => appState.transition('background'))
  expect(gatewaySpy.disconnect).not.toHaveBeenCalled()
})

const historyCalls = () => gatewaySpy.call.mock.calls.filter(([m]) => m === 'session.history').length
const emit = (event: GatewayEvent) => {
  for (const listener of [...eventListeners]) listener(event)
}

async function openOnSession(state: Partial<ReturnType<typeof useChatStore.getState>>) {
  await mountProvider()
  await act(async () => transition('open'))
  await act(async () => {
    useChatStore.setState({ activeSessionId: 'rt-1', storedSessionId: 'stored-1', ...state })
  })
  gatewaySpy.call.mockClear()
}

it('big session (byte hint > FULL_SYNC_MAX_BYTES): message.complete final sync pulls no history', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  try {
    await openOnSession({ rawMessageCount: 2000, transcriptBytesHint: 4 * 1024 * 1024 })
    await act(async () => emit({ type: 'message.complete', session_id: 'rt-1', payload: {} }))
    await act(async () => { await vi.advanceTimersByTimeAsync(1600) })
    expect(historyCalls()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it('small session (byte hint < FULL_SYNC_MAX_BYTES): final sync still pulls history', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  try {
    await openOnSession({ rawMessageCount: 88, transcriptBytesHint: 40 * 1024 })
    await act(async () => emit({ type: 'message.complete', session_id: 'rt-1', payload: {} }))
    await act(async () => { await vi.advanceTimersByTimeAsync(1600) })
    expect(historyCalls()).toBe(1)
  } finally {
    vi.useRealTimers()
  }
})

it('stall poll after 5 s of silence replays events (catchUp) and never pulls history', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  try {
    await openOnSession({ rawMessageCount: 10, transcriptBytesHint: 1024, isStreaming: true })
    await act(async () => { await vi.advanceTimersByTimeAsync(1600) })
    expect(gatewaySpy.catchUp).toHaveBeenCalledWith('rt-1')
    expect(historyCalls()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it('reconnecting state polls rendezvous immediately and forces the 6 s kickoff past cooldown', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  try {
    vi.mocked(pollRendezvous).mockClear()
    await mountProvider()
    await act(async () => transition('open'))
    vi.mocked(pollRendezvous).mockClear()
    await act(async () => transition('reconnecting'))
    expect(pollRendezvous).toHaveBeenCalledTimes(1)
    expect(pollRendezvous).toHaveBeenNthCalledWith(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000) })
    expect(pollRendezvous).toHaveBeenCalledTimes(2)
    expect(pollRendezvous).toHaveBeenNthCalledWith(2, { force: true })
  } finally {
    vi.useRealTimers()
  }
})

it('foreground resume polls rendezvous when reconnecting to the saved URL fails', async () => {
  await mountProvider()
  await act(async () => transition('open'))
  await act(async () => appState.transition('background'))
  await act(async () => transition('closed'))
  vi.mocked(pollRendezvous).mockClear()
  gatewaySpy.connect.mockRejectedValueOnce(new Error('dead tunnel'))
  await act(async () => appState.transition('active'))
  await flush()
  expect(pollRendezvous).toHaveBeenCalledTimes(1)
})

it('reconnectNow polls rendezvous on failure and resolves when a new tunnel URL is applied', async () => {
  let api: ReturnType<typeof useGateway> | null = null
  function Capture() {
    api = useGateway()
    return null
  }
  root = createRoot()
  await act(async () => {
    root!.render(<GatewayProvider><Capture /></GatewayProvider>)
  })
  vi.mocked(pollRendezvous).mockClear()
  vi.mocked(pollRendezvous).mockResolvedValueOnce(true)
  gatewaySpy.connect.mockRejectedValueOnce(new Error('dead tunnel'))
  await act(async () => {
    await expect(api!.reconnectNow()).resolves.toBeUndefined()
  })
  expect(pollRendezvous).toHaveBeenCalledTimes(1)
})

