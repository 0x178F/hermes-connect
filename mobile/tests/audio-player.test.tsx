import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createRoot } from 'test-renderer'

const mocks = vi.hoisted(() => ({
  resolveCachedUri: vi.fn(),
  getCachedPreviewUri: vi.fn(),
  evictCachedPreview: vi.fn(),
  useAudioPlayer: vi.fn(),
  useAudioPlayerStatus: vi.fn(),
  setAudioModeAsync: vi.fn(),
  play: vi.fn(),
  pause: vi.fn(),
  seekTo: vi.fn(),
}))

vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Pressable: 'Pressable',
  StyleSheet: { create: (v: unknown) => v },
  Text: 'Text',
  View: 'View',
}))

vi.mock('@expo/vector-icons/Feather', () => ({
  default: 'Feather',
}))

vi.mock('@/core/storage/previewCache', () => ({
  resolveCachedUri: mocks.resolveCachedUri,
  getCachedPreviewUri: mocks.getCachedPreviewUri,
  evictCachedPreview: mocks.evictCachedPreview,
}))

vi.mock('@/core/i18n', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}))

vi.mock('@/core/theme/tokens', () => ({
  typography: { mono: {} },
  useEffectivePalette: () => ({
    background: '#000',
    surfaceSubtle: '#111',
    textPrimary: '#fff',
    textMuted: '#888',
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

import {
  _resetAudioPlayerCoordinatorForTests,
  AudioPlayer,
} from '../src/components/media/AudioPlayer'
import { notifySealedPreviewFetched } from '../src/core/gateway/preview'

function makeAudioMock(statusOverrides: Record<string, unknown> = {}) {
  const playerObj = {
    play: mocks.play,
    pause: mocks.pause,
    seekTo: mocks.seekTo,
  }
  mocks.useAudioPlayer.mockReturnValue(playerObj)
  mocks.useAudioPlayerStatus.mockReturnValue({
    playing: false,
    isLoaded: true,
    duration: 5.0,
    currentTime: 0,
    didJustFinish: false,
    error: null,
    ...statusOverrides,
  })
  return {
    useAudioPlayer: mocks.useAudioPlayer,
    useAudioPlayerStatus: mocks.useAudioPlayerStatus,
    setAudioModeAsync: mocks.setAudioModeAsync,
  } as unknown as typeof import('expo-audio')
}

function pressables(root: ReturnType<typeof createRoot>) {
  return root.container.queryAll((n) => n.type === 'Pressable')
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getCachedPreviewUri.mockReturnValue(undefined)
  mocks.setAudioModeAsync.mockResolvedValue(undefined)
  mocks.seekTo.mockResolvedValue(undefined)
  _resetAudioPlayerCoordinatorForTests(makeAudioMock())
})

afterEach(() => {
  _resetAudioPlayerCoordinatorForTests(undefined)
})

it('mounts zero native players and fires zero preview fetches until the user taps play', async () => {
  const root = createRoot()
  await act(async () => {
    root.render(
      <React.Fragment>
        {Array.from({ length: 10 }, (_, i) => (
          <AudioPlayer
            key={i}
            uri={`https://gateway.example/preview/clip-${i}.m4a`}
          />
        ))}
      </React.Fragment>,
    )
  })

  expect(mocks.useAudioPlayer).not.toHaveBeenCalled()
  expect(mocks.resolveCachedUri).not.toHaveBeenCalled()
  await act(async () => root.unmount())
})

it('fetches only the tapped clip, auto-plays it, and releases the previous player when another clip is tapped', async () => {
  mocks.resolveCachedUri.mockImplementation(async (uri: string) =>
    `file:///cache/${uri.split('/').pop()}`,
  )

  const root = createRoot()
  await act(async () => {
    root.render(
      <React.Fragment>
        <AudioPlayer uri="https://gateway.example/preview/first.m4a" />
        <AudioPlayer uri="https://gateway.example/preview/second.m4a" />
      </React.Fragment>,
    )
  })

  expect(pressables(root)).toHaveLength(2)

  await act(async () => {
    ;(pressables(root)[0]!.props.onPress as () => void)()
  })

  expect(mocks.resolveCachedUri).toHaveBeenCalledTimes(1)
  expect(mocks.resolveCachedUri).toHaveBeenCalledWith(
    'https://gateway.example/preview/first.m4a',
    { sealedOnly: true },
  )
  expect(mocks.useAudioPlayer).toHaveBeenCalledWith({
    uri: 'file:///cache/first.m4a',
  })
  expect(mocks.play).toHaveBeenCalledTimes(1)

  await act(async () => {
    ;(pressables(root)[1]!.props.onPress as () => void)()
  })

  expect(mocks.resolveCachedUri).toHaveBeenCalledTimes(2)
  expect(mocks.useAudioPlayer).toHaveBeenLastCalledWith({
    uri: 'file:///cache/second.m4a',
  })
  expect(mocks.play).toHaveBeenCalledTimes(2)
  await act(async () => root.unmount())
})

it('does not abort an in-flight preview fetch when notifySealedPreviewFetched fires', async () => {
  let resolveFetch: ((value: string) => void) | undefined
  mocks.resolveCachedUri.mockImplementation(
    () =>
      new Promise<string>((resolve) => {
        resolveFetch = resolve
      }),
  )

  const root = createRoot()
  await act(async () => {
    root.render(
      <AudioPlayer uri="https://gateway.example/preview/slow.m4a" />,
    )
  })

  await act(async () => {
    ;(pressables(root)[0]!.props.onPress as () => void)()
  })
  expect(mocks.resolveCachedUri).toHaveBeenCalledTimes(1)

  // A sibling preview finishing must not restart this card's in-flight fetch
  await act(async () => {
    notifySealedPreviewFetched()
  })
  expect(mocks.resolveCachedUri).toHaveBeenCalledTimes(1)

  await act(async () => {
    resolveFetch?.('file:///cache/slow.m4a')
  })
  expect(mocks.useAudioPlayer).toHaveBeenCalledWith({
    uri: 'file:///cache/slow.m4a',
  })
  await act(async () => root.unmount())
})

it('evicts corrupt cache and retries once when the active player reports an error', async () => {
  mocks.getCachedPreviewUri.mockReturnValue('file:///cache/corrupt.m4a')
  mocks.resolveCachedUri.mockResolvedValue('file:///cache/healed.m4a')
  _resetAudioPlayerCoordinatorForTests(
    makeAudioMock({ isLoaded: false, error: 'decode failed' }),
  )

  const root = createRoot()
  await act(async () => {
    root.render(
      <AudioPlayer uri="https://gateway.example/preview/corrupt.m4a" />,
    )
  })

  await act(async () => {
    ;(pressables(root)[0]!.props.onPress as () => void)()
  })

  expect(mocks.evictCachedPreview).toHaveBeenCalledTimes(1)
  expect(mocks.resolveCachedUri).toHaveBeenCalledTimes(1)
  await act(async () => root.unmount())
})
