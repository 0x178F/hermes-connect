import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const boundary = vi.hoisted(() => ({
  fetch: vi.fn(),
  write: vi.fn(),
  cached: false,
  names: [] as string[],
  gatewayUrl: 'wss://gateway.example/api/ws',
}))
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  StyleSheet: { create: (v: unknown) => v },
}))
vi.mock('expo/fetch', () => ({ fetch: boundary.fetch }))
vi.mock('@/store/useSettingsStore', () => ({
  useSettingsStore: {
    getState: () => ({ gatewayUrl: boundary.gatewayUrl, sessionToken: 'A-token' }),
  },
}))
vi.mock('expo-file-system', () => ({
  Paths: { cache: 'file:///caches/', document: 'file:///documents/' },
  Directory: class {
    exists = true
    list() {
      return []
    }
  },
  File: class {
    uri: string
    exists = boundary.cached
    size = boundary.cached ? 3 : 0
    constructor(_dir: unknown, name: string) {
      boundary.names.push(name)
      this.uri = `file:///documents/previews/${name}`
    }
    async write(bytes: Uint8Array) {
      boundary.write(bytes)
      await Promise.resolve()
      this.size = bytes.length
    }
    delete() {}
  },
}))
import { setSealedPreviewFetcher } from '../src/core/gateway/preview'
import { resolveCachedUri } from '../src/core/storage/previewCache'

beforeEach(() => {
  boundary.gatewayUrl = 'wss://gateway.example/api/ws'
  boundary.cached = false
  boundary.names.length = 0
  boundary.fetch.mockReset()
  boundary.write.mockReset()
  boundary.fetch.mockResolvedValue(new Response(new Uint8Array([1, 2, 3])))
  setSealedPreviewFetcher(null)
})

afterEach(() => {
  setSealedPreviewFetcher(null)
})

it('fetches third-party images without credentials and resolves gateway previews exclusively via E2E', async () => {
  await resolveCachedUri('https://third-party.example/a.png')
  expect(boundary.fetch.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error' })

  const sealed = vi.fn(async () => new Uint8Array([4, 5, 6]))
  setSealedPreviewFetcher(sealed)
  const resolved = await resolveCachedUri('https://gateway.example/preview/a.png')
  expect(resolved?.endsWith('.png')).toBe(true)
  expect(sealed).toHaveBeenCalledWith('a.png')
  expect(boundary.fetch).toHaveBeenCalledTimes(1)
  expect(boundary.write).toHaveBeenCalledWith(new Uint8Array([4, 5, 6]))
})

it('cache hits and file/data/blob URIs never download or attach credentials', async () => {
  for (const uri of [
    'file:///a.png',
    'data:image/png;base64,YQ==',
    'blob:https://gateway.example/a',
  ]) {
    expect(await resolveCachedUri(uri)).toBe(uri)
  }
  boundary.cached = true
  const hit = await resolveCachedUri('https://gateway.example/preview/a.png')
  expect(hit?.endsWith('.png')).toBe(true)
  expect(boundary.fetch).not.toHaveBeenCalled()
})

it('a refused redirect on a third-party image fails closed without retrying or writing to cache', async () => {
  boundary.fetch.mockRejectedValue(new TypeError('redirect refused'))
  const uri = 'https://third-party.example/b.png'
  expect(await resolveCachedUri(uri)).toBeNull()
  expect(boundary.fetch).toHaveBeenCalledOnce()
  expect(boundary.write).not.toHaveBeenCalled()
})

it('gateway preview URLs always fail closed without falling back to HTTP fetch', async () => {
  const uri = 'https://gateway.example/preview/a.png'
  expect(await resolveCachedUri(uri)).toBeNull()
  expect(await resolveCachedUri(uri, { sealedOnly: true })).toBeNull()
  expect(boundary.fetch).not.toHaveBeenCalled()
})

it('preserves audio extensions for iOS AVPlayer and keeps the same cache key across tunnel rotations', async () => {
  setSealedPreviewFetcher(async () => new Uint8Array([7, 8, 9]))
  boundary.gatewayUrl = 'https://first-tunnel.trycloudflare.com'
  await resolveCachedUri('https://first-tunnel.trycloudflare.com/preview/voice.mp3')
  boundary.gatewayUrl = 'https://second-tunnel.trycloudflare.com'
  await resolveCachedUri('https://second-tunnel.trycloudflare.com/preview/voice.mp3')
  expect(boundary.names).toHaveLength(2)
  expect(boundary.names[0]).toBe(boundary.names[1])
  expect(boundary.names[0]?.endsWith('.mp3')).toBe(true)
})

it('preserves video extensions (.mp4/.mov/.webm) for native share/save sheets', async () => {
  setSealedPreviewFetcher(async () => new Uint8Array([0, 0, 0, 24]))
  const resolved = await resolveCachedUri(
    'https://gateway.example/preview/clip.mp4',
  )
  expect(resolved?.endsWith('.mp4')).toBe(true)
  const remote = await resolveCachedUri(
    'https://cdn.example.com/media/123/clip.mp4?v=1',
  )
  expect(remote?.endsWith('.mp4')).toBe(true)
})
