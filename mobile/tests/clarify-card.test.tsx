import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot } from 'test-renderer'

vi.mock('react-native', async () => {
  const { createElement } = await import('react')
  return {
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
    Text: 'Text',
    TextInput: 'TextInput',
    View: 'View',
    StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1, absoluteFill: {} },
  }
})
vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  FadeInDown: {
    duration: () => undefined,
    springify: () => ({ damping: () => ({ stiffness: () => undefined }) }),
  },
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
vi.mock('@/core/i18n', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${Object.values(params).join(' ')} ${key}` : key,
  }),
}))
vi.mock('@/core/theme/tokens', () => ({
  useEffectivePalette: () => ({}),
  canUseNativeLiquidGlass: () => false,
  spacing: {},
  radius: {},
  typography: {},
}))
vi.mock('@/store/useSettingsStore', () => {
  const settings = { profile: 'default', appTheme: 'dark', pinnedModels: [] }
  return {
    useSettingsStore: (select: (state: typeof settings) => unknown) => select(settings),
  }
})

import { ClarifyCard } from '../src/components/chat/ClarifyCard'

describe('ClarifyCard', () => {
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
    root = createRoot()
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
    vi.resetAllMocks()
  })

  it('latches so a double-tap submits only one answer while the RPC is pending', async () => {
    let finish!: () => void
    const onAnswer = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        }),
    )
    await act(async () =>
      root.render(
        <ClarifyCard
          clarify={{ prompt_id: 'q', request_id: 'q', question: 'Which option?', choices: ['A', 'B'] }}
          onAnswer={onAnswer}
        />,
      ),
    )

    const choiceA = buttonsWithText('A')[0]!
    await act(async () => {
      choiceA.props.onPress()
    })
    await act(async () => {
      choiceA.props.onPress()
    })
    expect(onAnswer).toHaveBeenCalledTimes(1)
    expect(onAnswer).toHaveBeenCalledWith('A')

    await act(async () => {
      finish()
    })
    const choiceB = buttonsWithText('B')[0]!
    await act(async () => {
      choiceB.props.onPress()
    })
    expect(onAnswer).toHaveBeenCalledTimes(2)
    expect(onAnswer).toHaveBeenLastCalledWith('B')
  })

  it('toggles multiple choices in multi_select mode and submits them together', async () => {
    const onAnswer = vi.fn(async () => {})
    await act(async () =>
      root.render(
        <ClarifyCard
          clarify={{
            prompt_id: 'q-m',
            request_id: 'q-m',
            question: 'Which options?',
            choices: ['A', 'B', 'C'],
            multi_select: true,
          }}
          onAnswer={onAnswer}
        />,
      ),
    )

    const choiceA = buttonsWithText('A')[0]!
    const choiceC = buttonsWithText('C')[0]!
    await act(async () => {
      choiceA.props.onPress()
    })
    await act(async () => {
      choiceC.props.onPress()
    })
    expect(onAnswer).not.toHaveBeenCalled()

    const submit = buttonsWithText('chat.clarifySubmit')[0]!
    await act(async () => {
      submit.props.onPress()
    })
    expect(onAnswer).toHaveBeenCalledWith('A, C')
  })
})
