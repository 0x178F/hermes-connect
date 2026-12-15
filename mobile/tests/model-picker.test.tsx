import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot } from 'test-renderer'

const gateway = vi.hoisted(() => ({ client: { call: vi.fn() }, connectionState: 'open' }))

vi.mock('react-native', async () => {
  const { createElement } = await import('react')
  return {
    ActivityIndicator: 'ActivityIndicator',
    RefreshControl: 'RefreshControl',
    Pressable: ({
      children,
      ...props
    }: {
      children?: React.ReactNode | ((state: { pressed: boolean }) => React.ReactNode)
    }) =>
      createElement(
        'Pressable',
        props,
        typeof children === 'function' ? children({ pressed: false }) : children,
      ),
    ScrollView: 'ScrollView',
    SectionList: 'SectionList',
    Text: 'Text',
    TextInput: 'TextInput',
    View: 'View',
    StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1, absoluteFill: {} },
  }
})
vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  FadeInDown: { duration: () => undefined },
  useSharedValue: (value: unknown) => ({ value }),
  useAnimatedStyle: (fn: () => unknown) => fn(),
  withSpring: (value: unknown) => value,
}))
vi.mock('@expo/vector-icons/Feather', () => ({ default: 'Feather' }))
vi.mock('expo-haptics', () => ({
  impactAsync: vi.fn(async () => {}),
  selectionAsync: vi.fn(async () => {}),
  ImpactFeedbackStyle: {},
}))
vi.mock('@/components/ui/BottomSheet', () => ({
  BottomSheet: ({
    visible,
    children,
  }: {
    visible: boolean
    children: React.ReactNode
  }) => (visible ? children : null),
}))
vi.mock('@/runtime/GatewayProvider', () => ({ useGateway: () => gateway }))
vi.mock('@/core/i18n', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('@/core/theme/tokens', () => ({
  useEffectivePalette: () => ({}),
  canUseNativeLiquidGlass: () => false,
  spacing: {},
  radius: {},
  typography: {},
}))
vi.mock('@/store/useChatStore', async () => {
  const { create } = await import('zustand')
  return {
    useChatStore: create(() => ({
      activeSessionId: 'session',
      isSwitchingSession: false,
      sessionInfo: { model: 'model-a', provider: 'provider-a' },
      reasoningEffort: 'high',
      modelInventory: [
        {
          slug: 'provider-a',
          name: 'Provider A',
          models: ['model-a', 'model-b'],
        },
      ],
      refreshModelInventory: vi.fn(async () => []),
      setReasoningEffort: vi.fn(),
      switchModel: vi.fn(),
    })),
  }
})
vi.mock('@/store/useSettingsStore', () => {
  const settings = {
    profile: 'default',
    appTheme: 'dark',
    pinnedModels: [] as string[],
    mainModel: '',
    mainModelProvider: '',
    setMainModel: vi.fn(),
    togglePinModel: vi.fn(),
  }
  return {
    useSettingsStore: (select: (state: typeof settings) => unknown) => select(settings),
    __mockSettings: settings,
  }
})

import { ModelPickerModal } from '../src/components/chat/ModelPickerModal'
import { useChatStore } from '../src/store/useChatStore'

describe('ModelPickerModal', () => {
  let root: ReturnType<typeof createRoot>

  const buttonsWithText = (text: string) =>
    root.container.queryAll(
      (node) =>
        node.type === 'Pressable' &&
        node.queryAll(
          (child) =>
            child.type === 'Text' &&
            child.children.some((c: unknown) => typeof c === 'string' && c.startsWith(text)),
        ).length > 0,
    )

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    useChatStore.setState(useChatStore.getInitialState())
    root = createRoot()
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
    vi.resetAllMocks()
  })

  it('locks session-scope rows while a session switch is in flight', async () => {
    useChatStore.setState({ isSwitchingSession: true })
    await act(async () => root.render(<ModelPickerModal visible onClose={vi.fn()} />))

    const indicator = root.container.queryAll((node) => node.type === 'ActivityIndicator')
    expect(indicator.length).toBeGreaterThan(0)

    const modelB = buttonsWithText('model-b')[0]!
    expect(modelB.props.disabled).toBe(true)
    await act(async () => {
      modelB.props.onPress()
    })
    expect(useChatStore.getState().switchModel).not.toHaveBeenCalled()
  })

  it('keeps rows active once the switch settles and closes on session selection', async () => {
    const onClose = vi.fn()
    await act(async () => root.render(<ModelPickerModal visible onClose={onClose} />))
    const modelB = buttonsWithText('model-b')[0]!
    expect(modelB.props.disabled).not.toBe(true)
    await act(async () => {
      modelB.props.onPress()
    })
    expect(useChatStore.getState().switchModel).toHaveBeenCalledWith(
      gateway.client,
      'model-b',
      'provider-a',
      'default',
    )
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('offers and applies Minimal effort when the active model supports it', async () => {
    await act(async () => root.render(<ModelPickerModal visible onClose={vi.fn()} />))

    const minimal = buttonsWithText('modelPicker.effortMinimal')
    expect(minimal).toHaveLength(1)
    await act(async () => {
      minimal[0]!.props.onPress()
    })
    expect(useChatStore.getState().setReasoningEffort).toHaveBeenCalledWith(
      gateway.client,
      'minimal',
      'default',
    )
  })

  it('hides effort choices for a non-reasoning model', async () => {
    const [provider] = useChatStore.getState().modelInventory
    useChatStore.setState({
      modelInventory: [
        { ...provider!, capabilities: { 'model-a': { reasoning: false } } },
      ],
    })
    await act(async () => root.render(<ModelPickerModal visible onClose={vi.fn()} />))

    expect(buttonsWithText('model-a')).toHaveLength(1)
    expect(
      root.container.queryAll(
        (node) =>
          node.type === 'Text' &&
          node.children.some(
            (child) =>
              typeof child === 'string' && child.startsWith('modelPicker.effort'),
          ),
      ),
    ).toHaveLength(0)
  })

  it('allows selecting the first model in default mode even while a session switch is in flight', async () => {
    const settingsMod = (await import('@/store/useSettingsStore')) as unknown as {
      __mockSettings: { setMainModel: ReturnType<typeof vi.fn>; mainModel: string }
    }
    settingsMod.__mockSettings.mainModel = ''
    settingsMod.__mockSettings.setMainModel.mockClear()
    useChatStore.setState({ isSwitchingSession: true })
    const onClose = vi.fn()
    await act(async () =>
      root.render(<ModelPickerModal visible purpose="default" onClose={onClose} />),
    )

    const modelA = buttonsWithText('model-a')[0]!
    expect(modelA.props.disabled).not.toBe(true)
    await act(async () => {
      modelA.props.onPress()
    })
    expect(settingsMod.__mockSettings.setMainModel).toHaveBeenCalledWith(
      'model-a',
      'provider-a',
    )
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('requests a live catalog refresh on open and on pull-to-refresh', async () => {
    await act(async () => root.render(<ModelPickerModal visible onClose={vi.fn()} />))
    const refresh = useChatStore.getState().refreshModelInventory
    // Opening the picker asks the server for live data (third arg true) so the
    // cached curated fallback cannot strand the list at a stale subset.
    expect(refresh).toHaveBeenCalledWith(gateway.client, 'default', true)

    // Pull-to-refresh re-requests live data through the list's refreshControl.
    const scroll = root.container.queryAll(
      (node) => node.type === 'ScrollView' && node.props.refreshControl,
    )[0]!
    const control = scroll.props.refreshControl
    expect(control).toBeTruthy()
    await act(async () => {
      control.props.onRefresh()
    })
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(refresh).toHaveBeenLastCalledWith(gateway.client, 'default', true)
  })

  it('shows a visible error when pull-to-refresh fails', async () => {
    const refresh = useChatStore.getState().refreshModelInventory as ReturnType<typeof vi.fn>
    refresh.mockRejectedValue(new Error('rpc down'))
    await act(async () => root.render(<ModelPickerModal visible onClose={vi.fn()} />))
    const controlOf = () =>
      root.container.queryAll(
        (node) => node.type === 'ScrollView' && node.props.refreshControl,
      )[0]!.props.refreshControl
    await act(async () => {
      controlOf().props.onRefresh()
    })
    // A failed pull surfaces a visible error instead of silently keeping the stale list.
    expect(
      root.container.queryAll(
        (node) =>
          node.type === 'Text' &&
          node.children.some(
            (c) => typeof c === 'string' && c.startsWith('modelPicker.refreshFailed'),
          ),
      ).length,
    ).toBeGreaterThan(0)
    expect(controlOf().props.refreshing).toBe(false)
  })
})
