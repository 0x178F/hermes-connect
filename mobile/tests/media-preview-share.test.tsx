import { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createRoot } from 'test-renderer'

const mocks = vi.hoisted(() => ({
  share: vi.fn(),
  impactAsync: vi.fn(),
  resolveCachedUri: vi.fn(),
  getCachedPreviewUri: vi.fn(),
  evictCachedPreview: vi.fn(),
  useVideoPlayer: vi.fn(),
  videoPlay: vi.fn(),
  addListener: vi.fn(),
  platformOS: 'ios' as 'ios' | 'android',
}))

vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Dimensions: {
    get: () => ({ width: 390, height: 844 }),
    addEventListener: () => ({ remove: () => {} }),
  },
  Image: 'Image',
  Linking: { openURL: vi.fn() },
  Modal: 'Modal',
  Platform: {
    get OS() {
      return mocks.platformOS
    },
  },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  Share: { share: mocks.share },
  StyleSheet: { create: (v: unknown) => v },
  Text: 'Text',
  View: 'View',
}))
vi.mock('react-native-gesture-handler', () => {
  const chain = new Proxy({}, { get: () => () => chain })
  return {
    Gesture: { Native: () => chain },
    GestureDetector: 'GestureDetector',
  }
})

vi.mock('react-native-safe-area-context', async () => {
  const { createContext } = await import('react')
  return { SafeAreaInsetsContext: createContext({ top: 0, bottom: 0, left: 0, right: 0 }) }
})
vi.mock('@expo/vector-icons/Feather', () => ({
  default: 'Feather',
}))

vi.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Medium: 'medium' },
  impactAsync: mocks.impactAsync,
}))

vi.mock('@/core/storage/previewCache', () => ({
  resolveCachedUri: mocks.resolveCachedUri,
  getCachedPreviewUri: mocks.getCachedPreviewUri,
  evictCachedPreview: mocks.evictCachedPreview,
}))

vi.mock('@/core/i18n', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}))

vi.mock('@/core/i18n/translate', () => ({
  translate: (k: string) => k,
}))

vi.mock('@/core/theme/tokens', () => ({
  THEME_PALETTES: {
    dark: {
      textPrimary: '#fff',
      glassChromeBorder: 'rgba(255,255,255,0.13)',
    },
  },
  overlays: { lightboxBackdrop: 'rgba(0,0,0,0.92)' },
  radius: { sm: 8, md: 12, lg: 16 },
  spacing: { xs: 4, sm: 8, md: 12 },
  typography: { bodyMedium: {}, caption: {}, mono: {}, titleMd: {}, body: {} },
  useEffectivePalette: () => ({
    background: '#000',
    surfaceSubtle: '#111',
    surfaceElevated: '#222',
    textPrimary: '#fff',
    textSecondary: '#aaa',
    textMuted: '#888',
    danger: '#f33',
    border: '#333',
  }),
}))

vi.mock('@/store/useSettingsStore', () => ({
  useSettingsStore: (selector: (s: unknown) => unknown) =>
    selector({
      gatewayUrl: 'wss://gateway.example/api/ws',
      sessionToken: 'tok-1',
      appTheme: 'dark',
    }),
}))

import { FilePreviewCard } from '../src/components/media/FilePreviewCard'
import { PreviewImage } from '../src/components/media/PreviewImage'
import {
  _resetVideoPlayerCoordinatorForTests,
  VideoPreviewCard,
} from '../src/components/media/VideoPreviewCard'
import { normalizeMediaDirective } from '../src/components/chat/MarkdownProse'
import { shareLocalMediaFile } from '../src/core/media/shareMedia'

function makeVideoMock() {
  const player = {
    loop: false,
    play: mocks.videoPlay,
    addListener: mocks.addListener,
  }
  mocks.addListener.mockReturnValue({ remove: vi.fn() })
  mocks.useVideoPlayer.mockImplementation(
    (_source: unknown, setup?: (p: typeof player) => void) => {
      setup?.(player)
      return player
    },
  )
  return {
    VideoView: 'VideoView',
    useVideoPlayer: mocks.useVideoPlayer,
  } as unknown as typeof import('expo-video')
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.clearAllMocks()
  mocks.platformOS = 'ios'
  mocks.share.mockResolvedValue({ action: 'sharedAction' })
  mocks.impactAsync.mockResolvedValue(undefined)
  mocks.getCachedPreviewUri.mockReturnValue(undefined)
  _resetVideoPlayerCoordinatorForTests(makeVideoMock())
})

afterEach(() => {
  _resetVideoPlayerCoordinatorForTests(undefined)
  vi.unstubAllGlobals()
})

it('shareLocalMediaFile passes url-only payload on iOS so Save Video/Image appears', async () => {
  const ok = await shareLocalMediaFile('file:///docs/previews/clip.mp4', {
    title: 'clip.mp4',
  })
  expect(ok).toBe(true)
  expect(mocks.share).toHaveBeenCalledWith({
    url: 'file:///docs/previews/clip.mp4',
    title: 'clip.mp4',
  })
  expect(mocks.share.mock.calls[0]?.[0]).not.toHaveProperty('message')
})

it('normalizeMediaDirective maps scratch/mobile-previews MEDIA paths and blocks traversal', () => {
  expect(
    normalizeMediaDirective(
      'MEDIA:/home/user/.hermes/cache/scratch/clip_1.mp4',
    ),
  ).toBe('/preview/clip_1.mp4')
  expect(
    normalizeMediaDirective(
      'MEDIA:/home/user/.hermes/cache/mobile-previews/a.jpg',
    ),
  ).toBe('/preview/a.jpg')
  expect(
    normalizeMediaDirective(
      'MEDIA:/home/user/.hermes/cache/scratch/../../etc/passwd.png',
    ),
  ).toBe('MEDIA:/home/user/.hermes/cache/scratch/../../etc/passwd.png')
  expect(
    normalizeMediaDirective(
      'MEDIA:/home/user/.hermes/cache/scratch/sample.env',
    ),
  ).toBe('MEDIA:/home/user/.hermes/cache/scratch/sample.env')
})

it('PreviewImage long-press shares the cached local file without firing onPress', async () => {
  mocks.getCachedPreviewUri.mockReturnValue('file:///docs/previews/pic.jpg')
  mocks.resolveCachedUri.mockResolvedValue('file:///docs/previews/pic.jpg')
  const onPress = vi.fn()

  const root = createRoot()
  await act(async () => {
    root.render(
      <PreviewImage
        uri="https://gateway.example/preview/pic.jpg"
        onPress={onPress}
      />,
    )
  })

  const pressable = root.container.queryAll((n) => n.type === 'Pressable')[0]!
  await act(async () => {
    ;(pressable.props.onLongPress as () => void)()
  })

  expect(onPress).not.toHaveBeenCalled()
  expect(mocks.share).toHaveBeenCalledWith({
    url: 'file:///docs/previews/pic.jpg',
  })
  await act(async () => root.unmount())
})

it('VideoPreviewCard plays inline with expo-video on tap, keeps only one player active, and shares on long-press', async () => {
  mocks.resolveCachedUri.mockImplementation(async (uri: string) =>
    `file:///docs/previews/${uri.split('/').pop()}`,
  )

  const root = createRoot()
  await act(async () => {
    root.render(
      <>
        <VideoPreviewCard
          uri="https://gateway.example/preview/first.mp4"
          label="First clip"
        />
        <VideoPreviewCard
          uri="https://gateway.example/preview/second.mp4"
          label="Second clip"
        />
      </>,
    )
  })

  expect(mocks.useVideoPlayer).not.toHaveBeenCalled()
  expect(mocks.resolveCachedUri).not.toHaveBeenCalled()

  const cards = root.container.queryAll(
    (n) =>
      n.type === 'Pressable' &&
      String(n.props.accessibilityLabel ?? '').includes('chat.videoPlayLabel'),
  )
  expect(cards).toHaveLength(2)

  await act(async () => {
    ;(cards[0]!.props.onPress as () => void)()
  })

  expect(mocks.resolveCachedUri).toHaveBeenCalledWith(
    'https://gateway.example/preview/first.mp4',
    { sealedOnly: true },
  )
  expect(root.container.queryAll((n) => n.type === 'VideoView')).toHaveLength(1)
  expect(mocks.useVideoPlayer).toHaveBeenCalledWith(
    'file:///docs/previews/first.mp4',
    expect.any(Function),
  )
  expect(mocks.videoPlay).toHaveBeenCalledTimes(1)

  await act(async () => {
    ;(cards[1]!.props.onLongPress as () => void)()
  })
  expect(mocks.share).toHaveBeenCalledWith({
    url: 'file:///docs/previews/second.mp4',
    title: 'Second clip',
  })
  expect(root.container.queryAll((n) => n.type === 'VideoView')).toHaveLength(1)

  await act(async () => {
    ;(cards[1]!.props.onPress as () => void)()
  })
  expect(root.container.queryAll((n) => n.type === 'VideoView')).toHaveLength(1)
  expect(mocks.useVideoPlayer).toHaveBeenLastCalledWith(
    'file:///docs/previews/second.mp4',
    expect.any(Function),
  )
  await act(async () => root.unmount())
})

it('VideoPreviewCard falls back to save/share when native expo-video is unavailable', async () => {
  _resetVideoPlayerCoordinatorForTests(null)
  mocks.resolveCachedUri.mockResolvedValue('file:///docs/previews/p_vid.mp4')

  const root = createRoot()
  await act(async () => {
    root.render(
      <VideoPreviewCard
        uri="https://gateway.example/preview/clip.mp4"
        label="Fallback clip"
      />,
    )
  })

  const card = root.container.queryAll((n) => n.type === 'Pressable')[0]!
  await act(async () => {
    ;(card.props.onPress as () => void)()
  })

  expect(mocks.share).toHaveBeenCalledWith({
    url: 'file:///docs/previews/p_vid.mp4',
    title: 'Fallback clip',
  })
  await act(async () => root.unmount())
})

it('VideoPreviewCard surfaces error state when gateway preview cannot be resolved', async () => {
  mocks.resolveCachedUri.mockResolvedValue(null)

  const root = createRoot()
  await act(async () => {
    root.render(
      <VideoPreviewCard uri="https://gateway.example/preview/missing.mp4" />,
    )
  })

  const card = root.container.queryAll((n) => n.type === 'Pressable')[0]!
  await act(async () => {
    ;(card.props.onPress as () => void)()
  })

  expect(mocks.share).not.toHaveBeenCalled()
  const texts = root.container
    .queryAll((n) => n.type === 'Text')
    .map((n) => n.props.children)
  expect(texts).toContain('chat.videoDownloadFailed')
  await act(async () => root.unmount())
})

it('PreviewImage blocks zero-click third-party image fetch until user explicitly taps', async () => {
  mocks.getCachedPreviewUri.mockReturnValue(undefined)
  mocks.resolveCachedUri.mockResolvedValue('file:///caches/previews/remote.png')

  const root = createRoot()
  await act(async () => {
    root.render(<PreviewImage uri="https://cdn.third-party.example/track.png" />)
  })

  expect(mocks.resolveCachedUri).not.toHaveBeenCalled()
  expect(root.container.queryAll((n) => n.type === 'Image')).toHaveLength(0)

  const card = root.container.queryAll((n) => n.type === 'Pressable')[0]!
  await act(async () => {
    ;(card.props.onPress as () => void)()
  })

  expect(mocks.resolveCachedUri).toHaveBeenCalledWith(
    'https://cdn.third-party.example/track.png',
    { sealedOnly: false },
  )
  await act(async () => root.unmount())
})

it('FilePreviewCard strips staged hash prefix and opens PDF via sealed cache + Share', async () => {
  mocks.getCachedPreviewUri.mockReturnValue(undefined)
  mocks.resolveCachedUri.mockResolvedValue('file:///caches/previews/p_abc_12.pdf')

  expect(
    normalizeMediaDirective(
      'MEDIA:/home/user/.hermes/cache/scratch/sample.pdf',
    ),
  ).toBe('/preview/sample.pdf')

  const root = createRoot()
  await act(async () => {
    root.render(
      <FilePreviewCard uri="https://gateway.example/preview/media-0123456789abcdef-report.pdf" />,
    )
  })

  const texts = root.container
    .queryAll((n) => n.type === 'Text')
    .map((n) => n.props.children)
  expect(texts).toContain('report.pdf')

  const card = root.container.queryAll((n) => n.type === 'Pressable')[0]!
  await act(async () => {
    ;(card.props.onPress as () => void)()
  })

  expect(mocks.resolveCachedUri).toHaveBeenCalledWith(
    'https://gateway.example/preview/media-0123456789abcdef-report.pdf',
    { sealedOnly: true },
  )
  expect(mocks.share).toHaveBeenCalledWith({
    url: 'file:///caches/previews/p_abc_12.pdf',
    title: 'report.pdf',
  })
  await act(async () => root.unmount())
})
