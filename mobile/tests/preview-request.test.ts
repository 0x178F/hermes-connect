import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  extractGatewayPreviewFileName,
  fetchPreviewBytes,
  fetchSealedPreviewBytes,
  isSafeExternalMediaUrl,
  notifySealedPreviewFetched,
  setSealedPreviewFetcher,
  subscribeSealedPreviewFetcher,
} from '@/core/gateway/preview'

describe('preview credential boundary', () => {
  const gateway = 'wss://gateway.example:19119/api/ws'
  it('recognizes only the active gateway preview origin and path', () => {
    expect(
      extractGatewayPreviewFileName(
        'https://gateway.example:19119/preview/a.png',
        gateway,
      ),
    ).toBe('a.png')
    for (const uri of [
      'https://third-party.example/preview/a.png',
      'https://gateway.example.evil.test:19119/preview/a.png',
      'https://gateway.example:19119@evil.test/preview/a.png',
      'https://gateway.example/preview/a.png',
      'http://gateway.example:19119/preview/a.png',
      'https://gateway.example:19119/api/profiles',
      'https://gateway.example:19119/preview-evil/a.png',
      'https://gateway.example:19119/preview%2fa.png',
      'file:///preview/a.png', 'data:image/png;base64,YQ==', 'blob:https://gateway.example/a',
    ]) {
      expect(extractGatewayPreviewFileName(uri, gateway), uri).toBeNull()
    }
    expect(extractGatewayPreviewFileName('https://gateway.example/preview/a.png', 'invalid')).toBeNull()
  })
  it('uses a redirect-rejecting HTTP transport for third-party images and never leaks gateway tokens over HTTP', async () => {
    const fetcher = vi.fn(async (_uri: string, init: RequestInit) => {
      expect(init).toMatchObject({ redirect: 'error' })
      expect(init.signal).toBeInstanceOf(AbortSignal)
      throw new TypeError('redirect refused')
    })
    await expect(fetchPreviewBytes('https://third-party.example/a.png', gateway, fetcher))
      .rejects.toThrow('redirect refused')
    expect(fetcher).toHaveBeenCalledOnce()

    setSealedPreviewFetcher(null)
    await expect(fetchPreviewBytes('https://gateway.example:19119/preview/a.png', gateway, fetcher))
      .rejects.toThrow('Sealed preview unavailable')
    expect(fetcher).toHaveBeenCalledOnce()
  })
  it('returns third-party image bytes and rejects unsuccessful HTTP responses', async () => {
    const good = vi.fn(async (_uri: string, _init: RequestInit) => new Response(new Uint8Array([1, 2, 3])))
    expect(await fetchPreviewBytes('https://third-party.example/a.png', gateway, good))
      .toEqual(new Uint8Array([1, 2, 3]))
    expect(good.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error' })
    expect(good.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal)
    await expect(fetchPreviewBytes('https://third-party.example/missing.png', gateway, async () => new Response('', { status: 404 })))
      .rejects.toThrow('404')
  })
  it('prefers the E2E sealed preview fetcher for gateway /preview/ URLs without calling HTTP fetch', async () => {
    const sealed = vi.fn(async (fileName: string) =>
      fileName === 'a.png' ? new Uint8Array([9, 8, 7]) : null,
    )
    const httpFetcher = vi.fn(async () => new Response(new Uint8Array([1, 2, 3])))
    setSealedPreviewFetcher(sealed)
    try {
      const got = await fetchPreviewBytes(
        'https://gateway.example:19119/preview/a.png',
        gateway,
        httpFetcher,
      )
      expect(got).toEqual(new Uint8Array([9, 8, 7]))
      expect(sealed).toHaveBeenCalledWith('a.png')
      expect(httpFetcher).not.toHaveBeenCalled()

      // Third-party URLs must not hit the gateway's sealed preview RPC.
      const thirdParty = await fetchPreviewBytes(
        'https://third-party.example/preview/a.png',
        gateway,
        httpFetcher,
      )
      expect(thirdParty).toEqual(new Uint8Array([1, 2, 3]))
      expect(sealed).toHaveBeenCalledTimes(1)
    } finally {
      setSealedPreviewFetcher(null)
    }
  })

  it('fetchSealedPreviewBytes fails closed without falling back to HTTP and notifies subscribers', async () => {
    setSealedPreviewFetcher(null)
    expect(await fetchSealedPreviewBytes('secret.png')).toBeNull()

    const onFetcherChange = vi.fn()
    const unsub = subscribeSealedPreviewFetcher(onFetcherChange)
    try {
      setSealedPreviewFetcher(async (name) =>
        name === 'secret.png' ? new Uint8Array([4, 2]) : null,
      )
      expect(onFetcherChange).toHaveBeenCalledTimes(1)
      expect(await fetchSealedPreviewBytes('secret.png')).toEqual(
        new Uint8Array([4, 2]),
      )
    } finally {
      unsub()
      setSealedPreviewFetcher(null)
    }
  })

  it('blocks insecure external media URLs (http, private/loopback IPs, credentials) and oversized or non-media responses', async () => {
    for (const bad of [
      'http://example.com/a.png',
      'https://127.0.0.1/a.png',
      'https://192.168.1.5/a.png',
      'https://10.0.0.1/a.png',
      'https://169.254.169.254/latest/meta-data',
      'https://localhost/a.png',
      'https://[::1]/a.png',
      'https://user:pass@example.com/a.png',
    ]) {
      expect(isSafeExternalMediaUrl(bad), bad).toBe(false)
    }
    expect(isSafeExternalMediaUrl('https://cdn.example.com/photo.png')).toBe(true)

    const fetcher = vi.fn(async () => new Response('<html>not an image</html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    }))
    await expect(
      fetchPreviewBytes('https://cdn.example.com/photo.png', gateway, fetcher),
    ).rejects.toThrow('Unsupported preview content type')

    await expect(
      fetchPreviewBytes('https://gateway.example:19119/preview/../../etc/passwd', gateway, fetcher),
    ).rejects.toThrow('Sealed preview unavailable')
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})

describe('sealed preview fetch concurrency and retries', () => {
  const SEALED_FETCH_RETRIES = 3
  const SEALED_FETCH_RETRY_DELAY_MS = 4_000

  function deferredFetch() {
    const calls: string[] = []
    const pending = new Map<string, Array<(bytes: Uint8Array | null) => void>>()
    const fetcher = (fileName: string) =>
      new Promise<Uint8Array | null>((resolve) => {
        calls.push(fileName)
        const list = pending.get(fileName) ?? []
        list.push(resolve)
        pending.set(fileName, list)
      })
    return {
      calls,
      fetcher,
      resolve(name: string, bytes: Uint8Array | null) {
        for (const r of pending.get(name) ?? []) r(bytes)
        pending.delete(name)
      },
      resolveAll(bytes: Uint8Array | null) {
        for (const list of pending.values()) for (const r of list) r(bytes)
        pending.clear()
      },
    }
  }

  beforeEach(() => {
    setSealedPreviewFetcher(null)
  })

  it('caps concurrent sealed fetches and queues the rest', async () => {
    const d = deferredFetch()
    setSealedPreviewFetcher(d.fetcher)
    const all = [
      fetchSealedPreviewBytes('a.m4a'),
      fetchSealedPreviewBytes('b.m4a'),
      fetchSealedPreviewBytes('c.m4a'),
    ]
    await Promise.resolve()
    expect(d.calls).toEqual(['a.m4a', 'b.m4a'])
    d.resolve('a.m4a', new Uint8Array([1]))
    await Promise.resolve()
    await Promise.resolve()
    expect(d.calls).toEqual(['a.m4a', 'b.m4a', 'c.m4a'])
    d.resolveAll(new Uint8Array([1]))
    expect(await Promise.all(all)).toEqual([
      new Uint8Array([1]),
      new Uint8Array([1]),
      new Uint8Array([1]),
    ])
  })

  it('dedupes identical in-flight requests', async () => {
    const d = deferredFetch()
    setSealedPreviewFetcher(d.fetcher)
    const one = fetchSealedPreviewBytes('same.m4a')
    const two = fetchSealedPreviewBytes('same.m4a')
    await Promise.resolve()
    expect(d.calls).toEqual(['same.m4a'])
    d.resolve('same.m4a', new Uint8Array([7]))
    expect(await one).toEqual(new Uint8Array([7]))
    expect(await two).toEqual(new Uint8Array([7]))
  })

  it('a null fetcher call does not poison later fetches of the same file', async () => {
    setSealedPreviewFetcher(null)
    expect(await fetchSealedPreviewBytes('secret.m4a')).toBeNull()
    const d = deferredFetch()
    setSealedPreviewFetcher(d.fetcher)
    const retry = fetchSealedPreviewBytes('secret.m4a')
    await Promise.resolve()
    expect(d.calls).toEqual(['secret.m4a'])
    d.resolve('secret.m4a', new Uint8Array([9]))
    expect(await retry).toEqual(new Uint8Array([9]))
  })

  it('empty byte payloads retry then free the queue slot', async () => {
    vi.useFakeTimers()
    try {
      const d = deferredFetch()
      setSealedPreviewFetcher(d.fetcher)
      const empty = fetchSealedPreviewBytes('x.m4a')
      await Promise.resolve()
      d.resolve('x.m4a', new Uint8Array(0))
      for (let i = 0; i < SEALED_FETCH_RETRIES; i += 1) {
        await vi.advanceTimersByTimeAsync(SEALED_FETCH_RETRY_DELAY_MS)
        await Promise.resolve()
        d.resolve('x.m4a', new Uint8Array(0))
        await Promise.resolve()
      }
      expect(await empty).toBeNull()
      const next = fetchSealedPreviewBytes('y.m4a')
      await Promise.resolve()
      expect(d.calls).toEqual(['x.m4a', 'x.m4a', 'x.m4a', 'x.m4a', 'y.m4a'])
      d.resolve('y.m4a', new Uint8Array([2]))
      expect(await next).toEqual(new Uint8Array([2]))
    } finally {
      vi.useRealTimers()
    }
  })

  it('notifySealedPreviewFetched wakes subscribed players', () => {
    let fired = 0
    const unsubscribe = subscribeSealedPreviewFetcher(() => {
      fired += 1
    })
    notifySealedPreviewFetched()
    expect(fired).toBe(1)
    unsubscribe()
    notifySealedPreviewFetched()
    expect(fired).toBe(1)
  })
})
