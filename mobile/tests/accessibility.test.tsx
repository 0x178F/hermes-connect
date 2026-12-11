import React, { act } from 'react'
import i18next from 'i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot } from 'test-renderer'

// Render regressions against the theme tokens and i18next singleton so
// effective-theme resolution and plural/interpolation keys run end to end;
// only native hosts are mocked.

const env = vi.hoisted(() => ({
  systemScheme: 'light' as 'light' | 'dark',
  settings: { profile: 'default', appTheme: 'auto', pinnedModels: [], gatewayUrl: null as string | null },
  gateway: { client: { call: async () => ({}) }, connectionState: 'open' },
}))

vi.mock('react-native', async () => {
  const { createElement } = await import('react')
  return {
    Appearance: { getColorScheme: () => env.systemScheme },
    Platform: { OS: 'ios', select: (choices: { ios?: unknown; default?: unknown }) => choices.ios ?? choices.default },
    useColorScheme: () => env.systemScheme,
    useWindowDimensions: () => ({ width: 390, height: 844 }),
    Dimensions: { get: () => ({ width: 390, height: 844 }) },
    Linking: { openURL: vi.fn() },
    Keyboard: { dismiss: vi.fn() },
    Pressable: ({ children, ...props }: {
      children?: React.ReactNode | ((state: { pressed: boolean }) => React.ReactNode)
    }) => createElement('Pressable', props, typeof children === 'function' ? children({ pressed: false }) : children),
    Image: 'Image', Modal: 'Modal', ScrollView: 'ScrollView', Text: 'Text', TextInput: 'TextInput', View: 'View',
    StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1, absoluteFill: {} },
  }
})
vi.mock('react-native-gesture-handler', () => {
  const chain = new Proxy({}, { get: () => () => chain })
  return {
    Gesture: { Native: () => chain },
    GestureDetector: 'GestureDetector',
  }
})
vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  FadeInDown: {
    duration: () => undefined,
    springify: () => ({ damping: () => ({ stiffness: () => undefined }) }),
  },
  useSharedValue: (value: unknown) => ({ value }), useAnimatedStyle: (fn: () => unknown) => fn(),
  withSequence: (...v: unknown[]) => v.at(-1), withSpring: (value: unknown) => value,
}))
vi.mock('react-native-safe-area-context', async () => {
  const { createContext } = await import('react')
  return { SafeAreaInsetsContext: createContext({ top: 0, bottom: 0, left: 0, right: 0 }) }
})
vi.mock('expo-blur', () => ({ BlurView: 'BlurView' }))
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn(async () => true) }))
vi.mock('expo-linear-gradient', () => ({ LinearGradient: 'LinearGradient' }))
vi.mock('expo-glass-effect', () => ({
  GlassView: 'GlassView', isLiquidGlassAvailable: () => true, isGlassEffectAPIAvailable: () => true,
}))
vi.mock('@expo/vector-icons/Feather', () => ({ default: 'Feather' }))
vi.mock('expo-haptics', () => ({
  impactAsync: vi.fn(async () => {}), selectionAsync: vi.fn(async () => {}), ImpactFeedbackStyle: {},
}))
vi.mock('expo-document-picker', () => ({}))
vi.mock('expo-image-picker', () => ({}))
vi.mock('expo-file-system', () => ({}))
vi.mock('@/components/ui/BottomSheet', () => ({ BottomSheet: () => null }))
vi.mock('@/components/media/AudioPlayer', () => ({ AudioPlayer: 'AudioPlayer' }))
vi.mock('@/components/media/FilePreviewCard', () => ({ FilePreviewCard: 'FilePreviewCard' }))
vi.mock('@/components/media/PreviewImage', () => ({ PreviewImage: 'PreviewImage' }))
vi.mock('@/components/media/VideoPreviewCard', () => ({ VideoPreviewCard: 'VideoPreviewCard' }))
vi.mock('@/runtime/GatewayProvider', () => ({ useGateway: () => env.gateway }))
vi.mock('@/core/i18n', async () => {
  const { translate } = await import('../src/core/i18n/translate')
  return { useTranslation: () => ({ t: translate }) }
})
vi.mock('@/store/useChatStore', async () => {
  const { create } = await import('zustand')
  return { useChatStore: create(() => ({
    activeSessionId: 'session', isSwitchingSession: false,
    sessionInfo: { model: 'model-a', provider: 'test' }, reasoningEffort: 'high',
    modelInventory: [], refreshModelInventory: async () => [],
  })) }
})
vi.mock('@/store/useSettingsStore', () => ({
  useSettingsStore: (select: (state: typeof env.settings) => unknown) => select(env.settings),
}))

import { ApprovalCard } from '../src/components/chat/ApprovalCard'
import { ClarifyCard } from '../src/components/chat/ClarifyCard'
import { Composer } from '@/components/chat/Composer'
import { InteractiveGlassCapsule } from '@/components/ui/InteractiveGlassCapsule'
import { MessageBubble } from '@/components/chat/MessageBubble'
import type { ChatMessageItem } from '../src/store/transcript'

type Node = ReturnType<ReturnType<typeof createRoot>['container']['queryAll']>[number]
let root: ReturnType<typeof createRoot>
const all = (pred: (n: Node) => boolean) => root.container.queryAll(pred)
const textOf = (n: Node): string =>
  n.queryAll((c) => c.type === 'Text').flatMap((t) => t.children.filter((c): c is string => typeof c === 'string')).join('')
const flatten = (style: unknown): Record<string, unknown> => {
  const resolved =
    typeof style === 'function'
      ? (style as (state: { pressed: boolean }) => unknown)({ pressed: false })
      : style
  return Array.isArray(resolved)
    ? Object.assign({}, ...resolved.map(flatten))
    : resolved && typeof resolved === 'object'
      ? (resolved as Record<string, unknown>)
      : {}
}
const slopY = (slop: unknown) =>
  typeof slop === 'number' ? slop * 2 : ((slop as { top?: number })?.top ?? 0) + ((slop as { bottom?: number })?.bottom ?? 0)

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  env.systemScheme = 'light'
  env.settings.appTheme = 'auto'
  await i18next.changeLanguage('en')
  root = createRoot()
})
afterEach(async () => {
  await act(async () => root.unmount())
  await i18next.changeLanguage('en')
  vi.unstubAllGlobals()
})

const composer = () => (
  <Composer isStreaming={false} onSend={vi.fn(async () => {})} onInterrupt={vi.fn()} />
)

describe('glass chrome follows the effective theme, not the raw setting', () => {
  it("appTheme 'auto' with system light renders light untinted glass", async () => {
    await act(async () => root.render(composer()))
    const glass = all((n) => n.type === 'GlassView')
    expect(glass.length).toBeGreaterThan(0)
    for (const g of glass) {
      expect(g.props.colorScheme).toBe('light')
      expect(g.props.tintColor).toBeUndefined()
    }
  })

  it("appTheme 'auto' with system dark renders dark glass with palette tint", async () => {
    env.systemScheme = 'dark'
    await act(async () => root.render(composer()))
    const [glass] = all((n) => n.type === 'GlassView')
    expect(glass!.props.colorScheme).toBe('dark')
    expect(glass!.props.tintColor).toEqual(expect.any(String))
    expect(glass!.props.isInteractive).toBe(true)
    expect(glass!.props.pointerEvents).toBeUndefined()
  })

  it('InteractiveGlassCapsule wraps interactive content inside GlassView without pointerEvents="none" or overflow clip', async () => {
    const onPress = vi.fn()
    await act(async () =>
      root.render(
        <InteractiveGlassCapsule
          style={{ width: 42, height: 42, borderRadius: 21, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}
          onPress={onPress}
          accessibilityLabel="Menu"
        >
          <React.Fragment>icon</React.Fragment>
        </InteractiveGlassCapsule>,
      ),
    )
    const [glass] = all((n) => n.type === 'GlassView')
    expect(glass!.props.isInteractive).toBe(true)
    expect(glass!.props.pointerEvents).toBeUndefined()
    expect(glass!.props.style.overflow).toBeUndefined()
    const pressables = all((n) => n.type === 'Pressable')
    expect(pressables).toHaveLength(1)
    pressables[0]!.props.onPress()
    expect(onPress).toHaveBeenCalledTimes(1)
  })
})

const assistant = (id: string, extra: Partial<ChatMessageItem> = {}): ChatMessageItem => ({
  id, role: 'assistant', text: '', timestamp: 1, reasoning: 'thinking trace',
  tools: ['a', 'b', 'c'].map((name, i) => ({ id: `${id}-t${i}`, name, status: 'done' as const })),
  ...extra,
} as ChatMessageItem)

describe('per-row toggles reset when FlatList recycles the cell to another message', () => {
  it('tools/reasoning opened on message A are closed after the same instance renders message B', async () => {
    await act(async () => root.render(<MessageBubble item={assistant('A')} />))
    const toolSteps = () => all((n) => n.type === 'Text' && ['a', 'b', 'c'].includes(n.children[0] as string)).length
    const reasoningOpen = () => all((n) => n.type === 'Text' && n.children.includes('thinking trace')).length > 0
    expect(toolSteps()).toBe(0)
    expect(reasoningOpen()).toBe(false)

    const pressables = () => all((n) => n.type === 'Pressable')
    // The whole assistant bubble is one long-press Pressable, so pick the row that has onPress.
    const summary = pressables().find((n) => typeof n.props.onPress === 'function' && textOf(n).includes('tools executed'))!
    const toggle = pressables().find((n) => typeof n.props.onPress === 'function' && textOf(n) === i18next.t('chat.reasoningTitle'))!
    await act(async () => { summary.props.onPress(); toggle.props.onPress() })
    expect(toolSteps()).toBe(3)
    expect(reasoningOpen()).toBe(true)

    await act(async () => root.render(<MessageBubble item={assistant('B')} />))
    expect(toolSteps()).toBe(0)
    expect(reasoningOpen()).toBe(false)
  })
})

describe('i18n: no hardcoded labels or concatenated fragments', () => {
  it('tool summary is one plural-aware string', async () => {
    await act(async () => root.render(<MessageBubble item={assistant('A')} />))
    const summary = all((n) => n.type === 'Pressable').find((n) => typeof n.props.onPress === 'function' && textOf(n).includes('executed'))!
    expect(textOf(summary)).toBe('3 tools executed (a, b, c)')
    const two = assistant('B', { tools: [...assistant('B').tools!, { id: 'x', name: 'a', status: 'done' }] } as Partial<ChatMessageItem>)
    await act(async () => root.render(<MessageBubble item={two} />))
    expect(textOf(all((n) => n.type === 'Pressable').find((n) => typeof n.props.onPress === 'function' && textOf(n).includes('executed'))!)).toBe('4 tools executed (a, b, c)')
    expect(i18next.t('chat.toolsExecutedCount', { count: 1, names: 'a' })).toBe('1 tool executed (a)')
  })

  it('user image label is translated', async () => {
    await act(async () => root.render(
      <MessageBubble item={{ id: 'u', role: 'user', text: '', image: 'file:///a.png', timestamp: 1 } as ChatMessageItem} />,
    ))
    const [image] = all((n) => n.type === 'Pressable' && n.props.accessibilityRole === 'imagebutton')
    expect(image!.props.accessibilityLabel).toBe('Attached image: tap to preview')
  })

  it('recommended clarify choice is interpolated, not concatenated', async () => {
    await act(async () => root.render(
      <ClarifyCard clarify={{ prompt_id: 'q', request_id: 'q', question: '?', choices: ['A', 'B'] }} onAnswer={vi.fn()} />,
    ))
    const texts = all((n) => n.type === 'Text').map((n) => n.children.join(''))
    expect(texts).toContain('A (Recommended)')
    expect(texts).toContain('B')
  })
})

describe('user image lightbox has a labelled close button', () => {
  it('opens on tap and closes through the labelled button', async () => {
    await act(async () => root.render(
      <MessageBubble item={{ id: 'u', role: 'user', text: '', image: 'file:///a.png', timestamp: 1 } as ChatMessageItem} />,
    ))
    const modal = () => all((n) => n.type === 'Modal')[0]
    expect(modal()).toBeUndefined()
    await act(async () => { all((n) => n.props.accessibilityRole === 'imagebutton')[0]!.props.onPress() })
    expect(modal()?.props.visible).toBe(true)
    const close = all((n) => n.type === 'Pressable' && n.props.accessibilityLabel === 'Close preview')
    expect(close).toHaveLength(1)
    expect(close[0]!.props.accessibilityRole).toBe('button')
    await act(async () => { close[0]!.props.onPress() })
    expect(modal()).toBeUndefined()
  })
})

describe('touch targets reach 44pt', () => {
  it('approval buttons: visual height + vertical hitSlop >= 44, row gap >= 8', async () => {
    await act(async () => root.render(
      <ApprovalCard approval={{ request_id: 'r', command: 'ls' } as never} onDecision={vi.fn(async () => {})} />,
    ))
    const buttons = all((n) => n.type === 'Pressable' && n.props.accessibilityRole === 'button')
    expect(buttons).toHaveLength(4)
    for (const b of buttons) {
      const [visual] = b.queryAll((c) => c.type === 'AnimatedView')
      const style = flatten(visual!.props.style)
      expect((style.height as number) + slopY(b.props.hitSlop)).toBeGreaterThanOrEqual(44)
    }
    const row = buttons[0]!.parent!
    expect(flatten(row.props.style).gap).toBeGreaterThanOrEqual(8)
  })

  it('clarify send button is >= 44pt tall', async () => {
    await act(async () => root.render(
      <ClarifyCard clarify={{ prompt_id: 'q', request_id: 'q', question: '?' }} onAnswer={vi.fn()} />,
    ))
    const send = all((n) => n.type === 'Pressable' && textOf(n) === 'Reply')[0]!
    const visual = send.children.find((c) => typeof c === 'object' && c !== null && 'props' in c) as { props?: { style?: unknown } } | undefined
    const style = flatten(visual?.props?.style ?? send.props.style)
    expect(((style.minHeight ?? style.height) as number) + slopY(send.props.hitSlop)).toBeGreaterThanOrEqual(44)
  })

  it('reasoning toggle reaches 44pt through hitSlop', async () => {
    await act(async () => root.render(<MessageBubble item={assistant('A', { tools: [] })} />))
    const toggle = all((n) => n.type === 'Pressable' && typeof n.props.onPress === 'function' && textOf(n) === i18next.t('chat.reasoningTitle'))[0]!
    const style = flatten(toggle.props.style)
    expect(((style.minHeight ?? style.height) as number) + slopY(toggle.props.hitSlop)).toBeGreaterThanOrEqual(44)
  })

  it('clarify input keeps typed answer when onAnswer rejects and clears once it resolves', async () => {
    let shouldFail = true
    const onAnswer = vi.fn(async () => {
      if (shouldFail) throw new Error('offline')
    })
    await act(async () => root.render(
      <ClarifyCard clarify={{ prompt_id: 'q2', request_id: 'q2', question: '?' }} onAnswer={onAnswer} />,
    ))
    const input = () => all((n) => n.type === 'TextInput')[0]!
    await act(async () => { input().props.onChangeText('my answer') })
    expect(input().props.value).toBe('my answer')

    await act(async () => { input().props.onSubmitEditing() })
    expect(onAnswer).toHaveBeenCalledTimes(1)
    expect(input().props.value).toBe('my answer')

    shouldFail = false
    await act(async () => { input().props.onSubmitEditing() })
    expect(onAnswer).toHaveBeenCalledTimes(2)
    expect(input().props.value).toBe('')
  })
})

describe('MessageBubble media, links, and code share affordance', () => {
  it('renders AudioPlayer for mp3, m4a, ogg, and wav preview links', async () => {
    const item: ChatMessageItem = {
      id: 'm-audio',
      role: 'assistant',
      text: [
        '![clip](/preview/a.mp3)',
        '/preview/b.m4a',
        '![voice](preview://c.ogg)',
        '/preview/d.wav',
      ].join('\n'),
      timestamp: 1,
    }
    await act(async () => {
      root.render(<MessageBubble item={item} />)
    })
    const players = all((n) => n.type === 'AudioPlayer')
    expect(players).toHaveLength(4)
  })

  it('keeps balanced parentheses inside inline markdown links and exposes code block share button', async () => {
    const { Linking } = await import('react-native')
    const url = 'https://example.com/item_(a)'
    const item: ChatMessageItem = {
      id: 'm-link',
      role: 'assistant',
      text: `See [Function](${url})\n\`\`\`python\nprint("hello")\n\`\`\``,
      timestamp: 1,
    }
    await act(async () => {
      root.render(<MessageBubble item={item} />)
    })

    const linkNodes = all(
      (n) => n.type === 'Text' && typeof n.props.onPress === 'function' && n.children.includes('Function'),
    )
    expect(linkNodes).toHaveLength(1)
    await act(async () => {
      linkNodes[0]!.props.onPress()
    })
    expect(Linking.openURL).toHaveBeenCalledWith(url)

    const shareBtns = all(
      (n) => n.type === 'Pressable' && n.props.accessibilityLabel === 'Share',
    )
    expect(shareBtns).toHaveLength(2)
  })

  it('blocks non-http(s)/mailto schemes in openSafeExternalUrl', async () => {
    const { Linking } = await import('react-native')
    const { openSafeExternalUrl } = await import('../src/components/chat/MarkdownProse')
    vi.mocked(Linking.openURL).mockClear()
    openSafeExternalUrl('javascript:alert(1)')
    openSafeExternalUrl('hermes://connect?url=https://evil.example')
    openSafeExternalUrl('tel:+15550100')
    expect(Linking.openURL).not.toHaveBeenCalled()
    openSafeExternalUrl('https://example.com/docs')
    openSafeExternalUrl('mailto:security@example.com')
    expect(Linking.openURL).toHaveBeenCalledTimes(2)
  })
})
