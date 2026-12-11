import React, { act } from 'react'
import i18next from 'i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot } from 'test-renderer'

const env = vi.hoisted(() => ({
  settings: { profile: 'default', appTheme: 'auto', pinnedModels: [], gatewayUrl: null as string | null },
  setString: vi.fn(),
  share: vi.fn(async () => ({})),
  withSpring: vi.fn((v: unknown) => v),
}))

vi.mock('react-native', async () => {
  const { createElement } = await import('react')
  return {
    Appearance: { getColorScheme: () => 'light' },
    Platform: { OS: 'ios', select: (c: { ios?: unknown; default?: unknown }) => c.ios ?? c.default },
    useColorScheme: () => 'light',
    useWindowDimensions: () => ({ width: 390, height: 844 }),
    Dimensions: { get: () => ({ width: 390, height: 844 }) },
    Linking: { openURL: vi.fn() },
    Keyboard: { dismiss: vi.fn() },
    Share: { share: env.share },
    Pressable: ({ children, ...props }: { children?: React.ReactNode | ((s: { pressed: boolean }) => React.ReactNode) }) =>
      createElement('Pressable', props, typeof children === 'function' ? children({ pressed: false }) : children),
    Image: 'Image', Modal: 'Modal', ScrollView: 'ScrollView', Text: 'Text', TextInput: 'TextInput', View: 'View',
    StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1, absoluteFill: { position: 'absolute', left: 0, top: 0, right: 0, bottom: 0 } },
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
  default: { View: 'AnimatedView', Text: 'AnimatedText' },
  FadeIn: { duration: () => undefined },
  cancelAnimation: vi.fn(),
  withRepeat: (v: unknown) => v,
  withSequence: (...args: unknown[]) => args[args.length - 1],
  useSharedValue: (v: unknown) => ({ value: v }),
  useAnimatedStyle: (fn: () => unknown) => fn(),
  withSpring: env.withSpring,
  withTiming: (v: unknown, _cfg: unknown, cb?: (finished: boolean) => void) => { cb?.(true); return v },
  runOnJS: (fn: unknown) => fn,
}))
vi.mock('expo-blur', () => ({ BlurView: 'BlurView' }))
vi.mock('expo-clipboard', () => ({ setStringAsync: env.setString }))
vi.mock('expo-glass-effect', () => ({
  GlassView: 'GlassView', isLiquidGlassAvailable: () => false, isGlassEffectAPIAvailable: () => false,
}))
vi.mock('react-native-safe-area-context', async () => {
  const { createContext } = await import('react')
  return { SafeAreaInsetsContext: createContext({ top: 0, bottom: 0, left: 0, right: 0 }) }
})
vi.mock('@expo/vector-icons/Feather', () => ({ default: 'Feather' }))
vi.mock('expo-haptics', () => ({
  impactAsync: vi.fn(async () => {}), selectionAsync: vi.fn(async () => {}), ImpactFeedbackStyle: { Light: 'light' },
}))
vi.mock('expo-document-picker', () => ({}))
vi.mock('expo-image-picker', () => ({}))
vi.mock('expo-file-system', () => ({}))
vi.mock('@/components/ui/BottomSheet', () => ({ BottomSheet: () => null }))
vi.mock('@/components/media/AudioPlayer', () => ({ AudioPlayer: 'AudioPlayer' }))
vi.mock('@/components/media/FilePreviewCard', () => ({ FilePreviewCard: 'FilePreviewCard' }))
vi.mock('@/components/media/PreviewImage', () => ({ PreviewImage: 'PreviewImage' }))
vi.mock('@/components/media/VideoPreviewCard', () => ({ VideoPreviewCard: 'VideoPreviewCard' }))
vi.mock('@/runtime/GatewayProvider', () => ({ useGateway: () => ({ client: { call: async () => ({}) }, connectionState: 'open' }) }))
vi.mock('@/core/i18n', async () => {
  const { translate } = await import('../src/core/i18n/translate')
  return { useTranslation: () => ({ t: translate }) }
})
vi.mock('@/store/useChatStore', async () => {
  const { create } = await import('zustand')
  return { useChatStore: create(() => ({ activeSessionId: 'session', isSwitchingSession: false })) }
})
vi.mock('@/store/useSettingsStore', () => ({
  useSettingsStore: (select: (s: typeof env.settings) => unknown) => select(env.settings),
}))

import { MessageBubble } from '@/components/chat/MessageBubble'
import type { ChatMessageItem } from '../src/store/transcript'

type Node = ReturnType<ReturnType<typeof createRoot>['container']['queryAll']>[number]
let root: ReturnType<typeof createRoot>
const all = (pred: (n: Node) => boolean) => root.container.queryAll(pred)
const byTestId = (id: string) => all((n) => n.props?.testID === id)
const textStrings = () =>
  all((n) => n.type === 'Text' || n.type === 'AnimatedText').flatMap((t) => t.children.filter((c): c is string => typeof c === 'string'))
const icons = () => all((n) => n.type === 'Feather').map((n) => n.props.name as string)
const target = () => all((n) => n.type === 'Pressable' && typeof n.props.onLongPress === 'function')[0]!
const liftView = () => all((n) => n.type === 'AnimatedView')[0]!
const lifted = () => Boolean(liftView().props.style[1])
const modals = () => all((n) => n.type === 'Modal')
const menuPos = () => {
  const pos = all((n) => n.type === 'AnimatedView')
    .flatMap((n) => [n.props.style].flat() as { top?: unknown; width?: unknown }[])
    .find((st) => st.width === 216) as { top: number; left: number; transformOrigin: string }
  return { top: pos.top, left: pos.left, origin: pos.transformOrigin }
}
const touch = (pageX: number, pageY: number) => ({ nativeEvent: { pageX, pageY } })
const MODAL_SETTLE_MS = 180

const LONG = '# Heading\n\nFirst paragraph.\n\n- item 1\n- item 2\n\n```js\nconst a = 1\n```\n\nLast paragraph.'
const assistant = (text: string, extra: Partial<ChatMessageItem> = {}): ChatMessageItem =>
  ({ id: 'a1', role: 'assistant', text, timestamp: 1, ...extra }) as ChatMessageItem
const user = (text: string, extra: Partial<ChatMessageItem> = {}): ChatMessageItem =>
  ({ id: 'u1', role: 'user', text, timestamp: 1, ...extra }) as ChatMessageItem

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  env.setString.mockReset()
  env.share.mockClear()
  env.withSpring.mockClear()
  await i18next.changeLanguage('en')
  root = createRoot()
})
afterEach(async () => {
  await act(async () => root.unmount())
  await i18next.changeLanguage('en')
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('message long-press actions, text selection & code copy', () => {
  it('copy button is icon-only, copies the full raw text and shows a transient "Copied" caption', async () => {
    await act(async () => root.render(<MessageBubble item={assistant(LONG)} />))
    const btn = byTestId('message-copy-button')[0]!
    expect(btn.props.accessibilityLabel).toBe('Copy')
    expect(textStrings()).not.toContain('Copy')
    expect(icons()).toContain('copy')
    await act(async () => btn.props.onPress())
    expect(env.setString).toHaveBeenCalledWith(LONG)
    expect(icons()).toContain('check')
    expect(textStrings()).toContain('Copied')
    expect(byTestId('message-copy-button')[0]!.props.accessibilityLabel).toBe('Copied')
    await act(async () => vi.advanceTimersByTime(1500))
    expect(icons()).not.toContain('check')
    expect(textStrings()).not.toContain('Copied')
  })

  it('does not flash a pre-lift highlight on normal press-in / scroll touch', async () => {
    await act(async () => root.render(<MessageBubble item={assistant(LONG)} />))
    expect(lifted()).toBe(false)
    expect(target().props.onPressIn).toBeUndefined()
  })

  it('long-press opens a single soft full-screen scrim and anchored menu with Copy, Select Text, and Share', async () => {
    await act(async () => root.render(<MessageBubble item={assistant(LONG)} />))
    const node = target()
    expect(node.props.accessibilityHint).toBe('Long-press to copy or share')
    expect(node.props.accessibilityActions.map((a: { name: string }) => a.name)).toEqual(['copy', 'select', 'share'])
    await act(async () => node.props.onLongPress(touch(100, 300)))
    expect(lifted()).toBe(true)
    expect(env.withSpring).toHaveBeenCalledWith(1.015, expect.anything())
    expect(modals()).toHaveLength(1)
    expect(modals()[0]!.props.visible).toBe(true)
    expect(byTestId('message-action-preview')).toHaveLength(1)
    expect(menuPos().left).toBe(14)
    expect(byTestId('message-action-scrim')).toHaveLength(1)
    expect(textStrings()).toContain('Copy')
    expect(textStrings()).toContain('Select Text')
    expect(textStrings()).toContain('Share')
    expect(env.setString).not.toHaveBeenCalled()
  })

  it('Copy executes immediately on press without waiting for a settle timeout', async () => {
    await act(async () => root.render(<MessageBubble item={assistant(LONG)} />))
    await act(async () => target().props.onLongPress(touch(100, 300)))
    await act(async () => byTestId('message-action-copy')[0]!.props.onPress())
    expect(env.setString).toHaveBeenCalledWith(LONG)
    expect(lifted()).toBe(false)
    expect(modals()).toHaveLength(0)
  })

  it('Select Text opens a read-only multiline TextInput sheet for word-by-word selection after modal settle', async () => {
    await act(async () => root.render(<MessageBubble item={assistant(LONG)} />))
    await act(async () => target().props.onLongPress(touch(100, 300)))
    await act(async () => byTestId('message-action-select')[0]!.props.onPress())
    expect(byTestId('select-text-input')).toHaveLength(0)
    await act(async () => vi.advanceTimersByTime(MODAL_SETTLE_MS))
    const input = byTestId('select-text-input')[0]!
    expect(input.props.value).toBe(LONG)
    expect(input.props.multiline).toBe(true)
    expect(input.props.editable).toBe(false)
    expect(input.props.showSoftInputOnFocus).toBe(false)
    await act(async () => byTestId('select-text-copy-all')[0]!.props.onPress())
    expect(env.setString).toHaveBeenCalledWith(LONG)
    await act(async () => byTestId('select-text-close')[0]!.props.onPress())
    expect(byTestId('select-text-input')).toHaveLength(0)
  })

  it('Share opens the share sheet after modal settle; scrim just dismisses', async () => {
    await act(async () => root.render(<MessageBubble item={assistant(LONG)} />))
    await act(async () => target().props.onLongPress(touch(300, 820)))
    expect(menuPos().left).toBe(14)
    expect(byTestId('message-action-preview')).toHaveLength(1)
    await act(async () => byTestId('message-action-share')[0]!.props.onPress())
    expect(env.share).not.toHaveBeenCalled()
    await act(async () => vi.advanceTimersByTime(MODAL_SETTLE_MS))
    expect(env.share).toHaveBeenCalledWith({ message: LONG })
    expect(env.setString).not.toHaveBeenCalled()

    await act(async () => target().props.onLongPress(touch(200, 400)))
    await act(async () => byTestId('message-action-scrim')[0]!.props.onPress())
    expect(modals()).toHaveLength(0)
    expect(lifted()).toBe(false)
    expect(env.share).toHaveBeenCalledTimes(1)
    expect(env.setString).not.toHaveBeenCalled()
  })

  it('supports long-press Copy / Select Text / Share on user messages too', async () => {
    await act(async () => root.render(<MessageBubble item={user('Hello world')} />))
    await act(async () => target().props.onLongPress(touch(260, 200)))
    expect(textStrings()).toContain('Copy')
    expect(textStrings()).toContain('Select Text')
    expect(textStrings()).toContain('Share')
    await act(async () => byTestId('message-action-copy')[0]!.props.onPress())
    expect(env.setString).toHaveBeenCalledWith('Hello world')
  })

  it('provides a 1-tap Copy button on fenced code blocks with checkmark feedback', async () => {
    await act(async () => root.render(<MessageBubble item={assistant(LONG)} />))
    const codeCopy = byTestId('code-copy-button')[0]!
    expect(codeCopy.props.accessibilityLabel).toBe('Copy code')
    await act(async () => codeCopy.props.onPress())
    expect(env.setString).toHaveBeenCalledWith('const a = 1')
    expect(byTestId('code-copy-button')[0]!.props.accessibilityLabel).toBe('Copied')
    await act(async () => vi.advanceTimersByTime(1500))
    expect(byTestId('code-copy-button')[0]!.props.accessibilityLabel).toBe('Copy code')
  })

  it('groups multi-line blockquotes and provides a 1-tap Copy button that strips markdown syntax', async () => {
    const withQuote =
      'Summary:\n\n> Peer `publicKey: a1b2c3` passed the **E2E** handshake.\n> Second line [details](https://example.com).'
    await act(async () => root.render(<MessageBubble item={assistant(withQuote)} />))
    const quoteButtons = byTestId('blockquote-copy-button')
    expect(quoteButtons).toHaveLength(1)
    expect(quoteButtons[0]!.props.accessibilityLabel).toBe('Copy')
    await act(async () => quoteButtons[0]!.props.onPress())
    expect(env.setString).toHaveBeenCalledWith(
      'Peer publicKey: a1b2c3 passed the E2E handshake.\nSecond line details.',
    )
    expect(byTestId('blockquote-copy-button')[0]!.props.accessibilityLabel).toBe('Copied')
    await act(async () => vi.advanceTimersByTime(1500))
    expect(byTestId('blockquote-copy-button')[0]!.props.accessibilityLabel).toBe('Copy')
  })

  it('renders the answer (and reasoning) non-selectable so the long-press gesture is deterministic', async () => {
    await act(async () => root.render(<MessageBubble item={assistant(LONG, { reasoning: 'thinking step' })} />))
    const prose = all((n) => n.type === 'Text' && n.props.selectable !== undefined)
    expect(prose.length).toBeGreaterThan(0)
    expect(prose.every((n) => n.props.selectable === false)).toBe(true)
    const toggle = all((n) => n.type === 'Pressable' && n.props.accessibilityState?.expanded === false)[0]!
    await act(async () => toggle.props.onPress())
    const rail = all((n) => n.type === 'Text' && n.children.includes('thinking step'))
    expect(rail).toHaveLength(1)
    expect(rail[0]!.props.selectable).toBeUndefined()
  })

  it('hides the copy button while the message is still streaming', async () => {
    await act(async () => root.render(<MessageBubble item={assistant(LONG, { streaming: true })} />))
    expect(byTestId('message-copy-button')).toHaveLength(0)
    expect(textStrings()).toContain('First paragraph.')
    expect(target().props.accessibilityHint).toBeUndefined()
    await act(async () => root.render(<MessageBubble item={assistant('', { streaming: true })} />))
    expect(byTestId('message-copy-button')).toHaveLength(0)
    expect(
      all(
        (n) =>
          n.props.accessibilityRole === 'progressbar' &&
          n.props.accessibilityLabel === 'Thinking...',
      ),
    ).toHaveLength(1)
  })

  it('renders human-readable tool step verbs and elapsed work duration', async () => {
    await act(async () =>
      root.render(
        <MessageBubble
          item={assistant('Done.', {
            durationMs: 14000,
            tools: [
              { id: 't1', name: 'terminal', context: 'cmd-1', status: 'completed' },
              { id: 't2', name: 'patch', context: 'file.tsx', status: 'completed' },
            ],
          })}
        />,
      ),
    )
    const texts = textStrings()
    expect(texts).toContain('Ran command')
    expect(texts).toContain('Edited file')
    expect(texts).toContain('Worked for 14s')
  })
})
