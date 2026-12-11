import { act } from 'react'
import { createRoot } from 'test-renderer'
import { describe, expect, it, vi } from 'vitest'
import { ChatScreen } from '@/components/chat/ChatScreen'
import { MVCP_LOCKED } from '@/core/chatScroll'
import { useChatStore } from '@/store/useChatStore'

const call = vi.hoisted(() => vi.fn(async () => ({})))
const mockClient = vi.hoisted(() => ({ call }))
const flatListHolder = vi.hoisted(() => ({
  ref: null as null | { current: { scrollToOffset?: (p: unknown) => void } | null },
  props: null as null | Record<string, unknown>,
}))

vi.mock('react-native', async () => {
  const React = await import('react')
  return {
    Platform: { OS: 'ios' },
    AppState: {
      currentState: 'active',
      addEventListener: () => ({ remove: vi.fn() }),
    },
    ActivityIndicator: 'ActivityIndicator',
    Pressable: 'Pressable',
    ScrollView: 'ScrollView',
    Text: 'Text',
    View: 'View',
    FlatList: React.forwardRef<unknown, Record<string, unknown>>(
      function FlatList(props, ref) {
        flatListHolder.props = props
        flatListHolder.ref = ref as {
          current: { scrollToOffset?: (p: unknown) => void } | null
        }
        return null
      },
    ),
    Keyboard: {
      dismiss: vi.fn(),
    },
    StyleSheet: {
      create: (style: unknown) => style,
      absoluteFillObject: {},
      hairlineWidth: 1,
    },
    useWindowDimensions: () => ({ width: 400, height: 800 }),
  }
})
vi.mock('@/core/storage/mmkvStorage', () => ({
  zustandMMKVStorage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
  unlockSecureStorage: async () => {},
}))
vi.mock('react-native-gesture-handler', () => {
  const pan = new Proxy({}, { get: () => () => pan })
  return {
    Gesture: {
      Pan: () => pan,
      Tap: () => pan,
      Native: () => ({}),
      Simultaneous: (...gestures: unknown[]) => gestures[0],
    },
    GestureDetector: 'GestureDetector',
  }
})
vi.mock('react-native-keyboard-controller', () => ({
  KeyboardAvoidingView: 'KeyboardAvoidingView',
  useKeyboardHandler: () => {},
}))
vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  cancelAnimation: vi.fn(),
  Easing: { inOut: vi.fn() },
  runOnJS: (fn: unknown) => fn,
  useSharedValue: (value: number) => ({ value }),
  useAnimatedStyle: (fn: () => unknown) => fn(),
  withRepeat: (value: number) => value,
  withSpring: (value: number) => value,
  withTiming: (value: number) => value,
  FadeIn: { duration: () => undefined },
  FadeOut: { duration: () => undefined },
  ZoomIn: { springify: () => ({ damping: () => ({ stiffness: () => undefined }) }) },
  ZoomOut: { duration: () => undefined },
}))
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 59, bottom: 34 }),
}))
vi.mock('expo-linear-gradient', () => ({ LinearGradient: 'LinearGradient' }))
vi.mock('expo-glass-effect', () => ({ GlassView: 'GlassView' }))
vi.mock('@expo/vector-icons/Feather', () => ({ default: 'Feather' }))
vi.mock('expo-haptics', () => ({
  impactAsync: async () => {},
  ImpactFeedbackStyle: {},
}))
vi.mock('@/runtime/GatewayProvider', () => ({
  PERMANENT_ENCRYPTION_ERRORS: new Set([
    'missing-key',
    'bad-key',
    'auth-rejected',
    'handshake-rejected',
    'frame-rejected',
  ]),
  useGateway: () => ({
    client: mockClient,
    connectionState: 'open',
  }),
}))
vi.mock('@/core/i18n', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('@/core/theme/tokens', () => ({
  canUseNativeLiquidGlass: () => false,
  useEffectivePalette: () => ({}),
  spacing: { md: 12, sm: 8, xxl: 24 },
  typography: {},
}))
vi.mock('@/store/useSettingsStore', () => ({
  useSettingsStore: (
    select: (value: { profile: string; appTheme: string }) => unknown,
  ) => select({ profile: 'default', appTheme: 'dark' }),
}))
vi.mock('@/components/chat/ApprovalCard', () => ({ ApprovalCard: 'ApprovalCard' }))
vi.mock('@/components/chat/ClarifyCard', () => ({ ClarifyCard: 'ClarifyCard' }))
vi.mock('@/components/chat/Composer', () => ({ Composer: 'Composer' }))
vi.mock('@/components/chat/MessageBubble', () => ({
  MessageBubble: 'MessageBubble',
}))
vi.mock('@/components/chat/ModelPickerModal', () => ({
  ModelPickerModal: 'ModelPickerModal',
}))
vi.mock('@/components/ui/PressableScale', () => ({
  PressableScale: 'PressableScale',
}))
vi.mock('@/components/chat/DrawerSidebar', () => ({
  DRAWER_WIDTH: 280,
  DrawerSidebar: 'DrawerSidebar',
}))

describe('ChatScreen', () => {
  it('keeps the current transcript and shows the error when New Chat loses its connection', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    call.mockReset()
    const root = createRoot()
    const messages = [{ id: 'old', text: 'Current chat', role: 'user' as const, timestamp: 1 }]
    useChatStore.setState({
      activeSessionId: 'runtime-a',
      storedSessionId: 'stored-a',
      messages,
      modelInventory: [{ slug: 'test', name: 'Test', models: ['model'] }],
    })
    call.mockRejectedValueOnce(new Error('connection dropped during create'))
    try {
      await act(async () => root.render(<ChatScreen />))
      const [button] = root.container.queryAll(
        (node) =>
          node.type === 'PressableScale' &&
          node.props.accessibilityLabel === 'chat.newChat',
      )
      expect(button).toBeDefined()
      await act(async () => {
        await button!.props.onPress()
      })
      expect(call).toHaveBeenCalledWith('session.create', {
        profile: 'default',
        source: 'gui',
      })
      expect(flatListHolder.props?.data).toEqual(messages)
      expect(
        root.container.queryAll(
          (node) =>
            node.type === 'Text' &&
            node.children.includes('connection dropped during create'),
        ),
      ).toHaveLength(1)
    } finally {
      await act(async () => root.unmount())
      useChatStore.setState(useChatStore.getInitialState())
      vi.unstubAllGlobals()
    }
  })

  it('renders inverted FlatList with safe-area paddingBottom and default ScrollView', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

    const root = createRoot()
    useChatStore.setState({
      activeSessionId: 'runtime-a',
      storedSessionId: 'stored-a',
      messages: [
        { id: 'm1', text: 'first', role: 'user' as const, timestamp: 1 },
        { id: 'm2', text: 'second', role: 'assistant' as const, timestamp: 2 },
      ],
      modelInventory: [{ slug: 'test', name: 'Test', models: ['model'] }],
    })

    const rootPaddingBottom = (): number => {
      const [rootView] = root.container.queryAll((node) => node.type === 'View')
      const style = rootView?.props?.style as Array<{ paddingBottom?: number }>
      return style?.[1]?.paddingBottom as number
    }

    try {
      await act(async () => root.render(<ChatScreen />))

      expect(rootPaddingBottom()).toBe(34)
      expect(flatListHolder.props?.inverted).toBe(true)
      expect(
        (flatListHolder.props?.data as Array<{ id: string }>).map((m) => m.id),
      ).toEqual(['m2', 'm1'])
      expect(flatListHolder.props?.maintainVisibleContentPosition).toBeUndefined()
      // FlatList must keep its default ScrollView to avoid GestureDetector single-child errors.
      expect(flatListHolder.props?.renderScrollComponent).toBeUndefined()
    } finally {
      await act(async () => root.unmount())
      useChatStore.setState(useChatStore.getInitialState())
      vi.unstubAllGlobals()
    }
  })

  it('enables native MVCP lock only when scrolled up and scrolls smoothly back to offset 0 via the FAB', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const scrollToOffset = vi.fn()
    const root = createRoot()
    useChatStore.setState({
      activeSessionId: 'runtime-a',
      storedSessionId: 'stored-a',
      messages: [
        { id: 'm1', text: 'question', role: 'user' as const, timestamp: 1 },
        {
          id: 'm2',
          text: 'streaming reply',
          role: 'assistant' as const,
          timestamp: 2,
          streaming: true,
        },
      ],
    })

    try {
      await act(async () => root.render(<ChatScreen />))
      flatListHolder.ref!.current = { scrollToOffset }

      const onScroll = flatListHolder.props?.onScroll as (e: unknown) => void
      await act(async () => {
        onScroll({ nativeEvent: { contentOffset: { y: 240 } } })
      })
      expect(flatListHolder.props?.maintainVisibleContentPosition).toEqual(
        MVCP_LOCKED,
      )

      const [kav] = root.container.queryAll(
        (node) => node.type === 'KeyboardAvoidingView',
      )
      expect(kav?.props?.keyboardVerticalOffset).toBe(59)

      const fab = root.container.queryAll(
        (n) => n.props?.accessibilityLabel === 'chat.scrollToEnd',
      )[0]
      expect(fab).toBeDefined()
      await act(async () => {
        fab!.props.onPress()
      })
      expect(scrollToOffset).toHaveBeenCalledWith({ offset: 0, animated: true })
      expect(flatListHolder.props?.maintainVisibleContentPosition).toBeUndefined()
    } finally {
      await act(async () => root.unmount())
      useChatStore.setState(useChatStore.getInitialState())
      vi.unstubAllGlobals()
    }
  })

  it('refreshes active workers once when streaming settles and does not double-fetch when switching sessions mid-stream', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const root = createRoot()
    const refreshSpy = vi.spyOn(useChatStore.getState(), 'refreshActiveWorkers').mockResolvedValue()
    useChatStore.setState({
      activeSessionId: 'runtime-a',
      storedSessionId: 'stored-a',
      isStreaming: true,
      messages: [],
    })
    try {
      await act(async () => root.render(<ChatScreen />))
      expect(refreshSpy).toHaveBeenCalledTimes(1)

      await act(async () => {
        useChatStore.setState({ isStreaming: false })
      })
      expect(refreshSpy).toHaveBeenCalledTimes(2)

      await act(async () => {
        useChatStore.setState({ isStreaming: true })
      })
      await act(async () => {
        useChatStore.setState({
          activeSessionId: 'runtime-b',
          storedSessionId: 'stored-b',
          isStreaming: false,
        })
      })
      expect(refreshSpy).toHaveBeenCalledTimes(3)
    } finally {
      refreshSpy.mockRestore()
      await act(async () => root.unmount())
      useChatStore.setState(useChatStore.getInitialState())
      vi.unstubAllGlobals()
    }
  })
})
