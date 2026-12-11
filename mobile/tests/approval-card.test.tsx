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
    ScrollView: 'ScrollView',
    Text: 'Text',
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
  useTranslation: () => ({ t: (key: string) => key }),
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

import { ApprovalCard } from '../src/components/chat/ApprovalCard'

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

describe('ApprovalCard', () => {
  let root: ReturnType<typeof createRoot>

  const pressables = () => root.container.queryAll((n) => n.type === 'Pressable')
  const press = async (node: ReturnType<typeof pressables>[number]) => {
    await act(async () => {
      node.props.onPress()
    })
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    root = createRoot()
    vi.clearAllMocks()
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  })

  it('shows full multi-line command without numberOfLines cap when expanded', async () => {
    const longCmd = Array.from({ length: 20 }, (_, i) => `echo line-${i}`).join('\n')
    await act(async () =>
      root.render(
        <ApprovalCard
          approval={{ prompt_id: 'ap-1', command: longCmd }}
          onDecision={vi.fn(async () => {})}
        />,
      ),
    )
    const previewText = root.container.queryAll(
      (node) => node.type === 'Text' && node.children.includes(longCmd),
    )[0]!
    expect(previewText.props.numberOfLines).toBe(2)

    const toggleBtn = root.container.queryAll(
      (node) =>
        node.type === 'Pressable' &&
        node.queryAll((c) => c.type === 'Text' && c.children.includes(longCmd)).length > 0,
    )[0]!
    await press(toggleBtn)

    const expandedText = root.container.queryAll(
      (node) => node.type === 'Text' && node.children.includes(longCmd),
    )[0]!
    expect(expandedText.props.numberOfLines).toBeUndefined()
  })

  it('releases the same-card latch on rejection so the user can retry', async () => {
    const first = deferred()
    const onDecision = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(undefined)
    await act(async () =>
      root.render(
        <ApprovalCard approval={{ prompt_id: 'A', command: '' }} onDecision={onDecision} />,
      ),
    )
    await press(pressables()[0]!)
    await press(pressables()[0]!)
    expect(onDecision).toHaveBeenCalledTimes(1)
    await act(async () => {
      first.reject(new Error('RPC rejected'))
      await first.promise.catch(() => {})
    })
    await press(pressables()[0]!)
    expect(onDecision).toHaveBeenCalledTimes(2)
  })

  it('prevents an older approval finally handler from unlocking a newer pending card', async () => {
    const a = deferred()
    const b = deferred()
    const onDecision = vi
      .fn()
      .mockReturnValueOnce(a.promise)
      .mockReturnValueOnce(b.promise)
    await act(async () =>
      root.render(
        <ApprovalCard approval={{ prompt_id: 'A', command: '' }} onDecision={onDecision} />,
      ),
    )
    await press(pressables()[0]!)
    await act(async () =>
      root.render(
        <ApprovalCard approval={{ prompt_id: 'B', command: '' }} onDecision={onDecision} />,
      ),
    )
    await press(pressables()[0]!)
    await act(async () => {
      a.resolve()
      await a.promise
    })
    await press(pressables()[0]!)
    expect(onDecision).toHaveBeenCalledTimes(2)
    await act(async () => {
      b.reject(new Error('B rejected'))
      await b.promise.catch(() => {})
    })
    await press(pressables()[0]!)
    expect(onDecision).toHaveBeenCalledTimes(3)
  })
})
