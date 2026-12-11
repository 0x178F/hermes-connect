import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot } from 'test-renderer'

vi.mock('react-native', async () => {
  const React = await import('react')
  return {
    Platform: {
      OS: 'ios',
      select: (m: Record<string, unknown>) => m.ios ?? m.default,
    },
    StyleSheet: {
      create: <T extends Record<string, unknown>>(s: T) => s,
      absoluteFill: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
      hairlineWidth: 0.5,
    },
    useColorScheme: () => 'dark',
    useWindowDimensions: () => ({ width: 390, height: 844 }),
    View: 'View',
    Text: 'Text',
    TextInput: 'TextInput',
    Pressable: ({
      children,
      ...props
    }: {
      children?: React.ReactNode | ((s: { pressed: boolean }) => React.ReactNode)
    }) =>
      React.createElement(
        'Pressable',
        props,
        typeof children === 'function' ? children({ pressed: false }) : children,
      ),
    Image: 'Image',
    Modal: ({ visible, children }: { visible?: boolean; children?: React.ReactNode }) =>
      visible ? React.createElement('Modal', null, children) : null,
    Share: { share: vi.fn().mockResolvedValue({ action: 'sharedAction' }) },
  }
})

vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  FadeIn: { duration: () => ({}) },
  useSharedValue: (v: unknown) => ({ value: v }),
  useAnimatedStyle: (fn: () => unknown) => fn(),
  withSpring: (v: unknown) => v,
  withTiming: (v: unknown, _cfg?: unknown, cb?: (finished: boolean) => void) => {
    cb?.(true)
    return v
  },
  withRepeat: (v: unknown) => v,
  withSequence: (v: unknown) => v,
  cancelAnimation: vi.fn(),
  runOnJS: (fn: (...args: unknown[]) => unknown) => fn,
}))

vi.mock('expo-blur', () => ({ BlurView: 'BlurView' }))
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageCode: 'en' }] }))
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => {}),
  deleteItemAsync: vi.fn(async () => {}),
}))
vi.mock('expo-crypto', () => ({
  getRandomBytes: (n: number) => new Uint8Array(n),
}))
vi.mock('expo-glass-effect', () => ({
  GlassView: 'GlassView',
  isLiquidGlassAvailable: () => false,
}))
vi.mock('expo-constants', () => ({ default: { expoConfig: { version: '0.1.0' } } }))
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/core/storage/snapshotStorage', () => ({
  createSnapshotStorage: () => ({
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  }),
}))
vi.mock('@/store/useSettingsStore', () => {
  const state = { appTheme: 'dark', profile: 'default', gatewayUrl: 'https://gateway.example' }
  const useSettingsStore = Object.assign(
    (selector: (s: typeof state) => unknown) => selector(state),
    { getState: () => state },
  )
  return { useSettingsStore }
})
vi.mock('@expo/vector-icons/Feather', () => ({ default: 'Feather' }))
vi.mock('@/components/ui/GlassSurface', () => ({ GlassSurface: 'GlassSurface' }))
vi.mock('@/components/ui/useSafeInsets', () => ({
  useSafeInsets: () => ({ top: 44, bottom: 34, left: 0, right: 0 }),
}))
vi.mock('@/core/haptics', () => ({
  triggerImpactHaptic: vi.fn().mockResolvedValue(undefined),
  triggerSelectionHaptic: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/core/media/shareMedia', () => ({
  shareLocalMediaFile: vi.fn().mockResolvedValue(true),
}))
vi.mock('@/components/chat/MarkdownProse', () => ({
  FormattedProse: ({ text }: { text: string }) => text,
}))
vi.mock('@/components/media/ImageLightboxModal', () => ({
  ImageLightboxModal: 'ImageLightboxModal',
}))

import { MessageBubble } from '@/components/chat/MessageBubble'
import type { HermesGatewayClient } from '@/core/gateway/client'
import { mapTranscriptToMessages, type ChatMessageItem } from '@/store/transcript'
import { useChatStore } from '@/store/useChatStore'

describe('message edit & revert (rewind)', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers()
    useChatStore.setState(useChatStore.getInitialState())
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('attaches numeric rowId to durable user transcript messages', () => {
    const items = mapTranscriptToMessages([
      { role: 'user', text: 'first prompt', row_id: 11 },
      { role: 'assistant', text: 'first reply', row_id: 12 },
      { role: 'user', text: 'second prompt', row_id: 13 },
    ])
    expect(items[0]).toMatchObject({ role: 'user', text: 'first prompt', rowId: 11 })
    expect(items[1]).toMatchObject({ role: 'assistant', text: 'first reply' })
    expect(items[2]).toMatchObject({ role: 'user', text: 'second prompt', rowId: 13 })
  })

  it('calls session.mutate rewind with CAS fences, updates sessionInfo, and syncs transcript', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    const client = {
      connectionState: 'open',
      call: vi.fn(async (method: string, params: Record<string, unknown>) => {
        calls.push({ method, params })
        if (method === 'session.mutate') {
          return {
            session_id: 'sid-1',
            operation: 'rewind',
            revision: 8,
            execution_generation: 4,
            rewound_count: 2,
          }
        }
        if (method === 'session.history') {
          return {
            count: 2,
            messages: [
              { role: 'user', text: 'first prompt', row_id: 11 },
              { role: 'assistant', text: 'first reply', row_id: 12 },
            ],
          }
        }
        return {}
      }),
    } as unknown as HermesGatewayClient

    useChatStore.setState({
      activeSessionId: 'sid-1',
      storedSessionId: 'stored-1',
      isStreaming: false,
      isSwitchingSession: false,
      isCronSession: false,
      sessionInfo: { revision: 7, execution_generation: 3 },
      messages: [
        { id: 'row-11', rowId: 11, role: 'user', text: 'first prompt', timestamp: 1 },
        { id: 'row-12', role: 'assistant', text: 'first reply', timestamp: 2 },
        { id: 'row-13', rowId: 13, role: 'user', text: 'second prompt', timestamp: 3 },
        { id: 'row-14', role: 'assistant', text: 'second reply', timestamp: 4 },
      ],
    })

    const ok = await useChatStore.getState().rewindToMessage(client, 13, 'default')
    expect(ok).toBe(true)

    const mutateCall = calls.find((c) => c.method === 'session.mutate')
    expect(mutateCall?.params).toMatchObject({
      session_id: 'sid-1',
      expected_revision: 7,
      expected_generation: 3,
      operation: 'rewind',
      payload: { target_message_id: 13 },
      profile: 'default',
    })
    expect(useChatStore.getState().sessionInfo).toMatchObject({
      revision: 8,
      execution_generation: 4,
    })
    expect(useChatStore.getState().messages.map((m) => m.text)).toEqual([
      'first prompt',
      'first reply',
    ])
  })

  it('refuses rewind while streaming, in cron sessions, or when offline', async () => {
    const call = vi.fn()
    const onlineClient = { connectionState: 'open', call } as unknown as HermesGatewayClient
    const offlineClient = { connectionState: 'closed', call } as unknown as HermesGatewayClient

    useChatStore.setState({
      activeSessionId: 'sid-1',
      isStreaming: true,
      isCronSession: false,
    })
    expect(await useChatStore.getState().rewindToMessage(onlineClient, 13)).toBe(false)

    useChatStore.setState({ isStreaming: false, isCronSession: true })
    expect(await useChatStore.getState().rewindToMessage(onlineClient, 13)).toBe(false)

    useChatStore.setState({ isStreaming: false, isCronSession: false })
    expect(await useChatStore.getState().rewindToMessage(offlineClient, 13)).toBe(false)
    expect(call).not.toHaveBeenCalled()
  })

  it('exposes Edit on durable user messages and hides it on assistant messages', async () => {
    const onEdit = vi.fn()
    const userItem: ChatMessageItem = {
      id: 'row-13',
      rowId: 13,
      role: 'user',
      text: 'editable prompt',
      timestamp: 1,
    }

    const root = createRoot()
    await act(async () => {
      root.render(<MessageBubble item={userItem} onEditMessage={onEdit} />)
    })

    const bubblePressable = root.container.queryAll(
      (n) => n.type === 'Pressable' && typeof n.props.onLongPress === 'function',
    )[0]!
    await act(async () => {
      bubblePressable.props.onLongPress({ nativeEvent: { pageX: 200, pageY: 300 } })
    })

    const editBtn = root.container.queryAll(
      (n) => n.props.testID === 'message-action-edit',
    )[0]
    expect(editBtn).toBeDefined()

    await act(async () => {
      editBtn!.props.onPress()
    })
    // Wait past MessageActionMenu's iOS Modal teardown settle delay.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(260)
    })
    expect(onEdit).toHaveBeenCalledWith(userItem)

    // Assistant messages must not expose Edit.
    const assistantItem: ChatMessageItem = {
      id: 'row-14',
      role: 'assistant',
      text: 'assistant reply',
      timestamp: 2,
    }
    await act(async () => {
      root.render(<MessageBubble item={assistantItem} onEditMessage={onEdit} />)
    })
    const asstPressable = root.container.queryAll(
      (n) => n.type === 'Pressable' && typeof n.props.onLongPress === 'function',
    )[0]!
    await act(async () => {
      asstPressable.props.onLongPress({ nativeEvent: { pageX: 200, pageY: 300 } })
    })
    expect(
      root.container.queryAll((n) => n.props.testID === 'message-action-edit'),
    ).toHaveLength(0)
    await act(async () => root.unmount())
  })
})
