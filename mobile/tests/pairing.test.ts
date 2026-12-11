import { afterEach, describe, expect, it, vi } from 'vitest'

import { createE2EServer } from '../../gatekeeper/lib/e2e-channel.mjs'
import {
  exportPublicKeyRaw,
  generateDeviceKeyPair,
  openSealedClaimRequest,
} from '../../gatekeeper/lib/e2e-primitives.mjs'
import {
  candidateFromParams,
  pairGateway,
  type PairingCandidate,
} from '@/core/gateway/pairing'
import { FakeWebSocket } from './helpers/fakeWebSocket'

vi.mock('@/core/storage/mmkvStorage', () => ({
  getOrCreateDeviceLockIdentity: async () => ({
    deviceId: 'dev_test',
    devicePublicKey: 'pk_test',
  }),
}))

afterEach(() => vi.unstubAllGlobals())

const SERVER_KEYS = generateDeviceKeyPair()
const SERVER_PK = (() => {
  let bin = ''
  for (const b of exportPublicKeyRaw(SERVER_KEYS.publicKey)) {
    bin += String.fromCharCode(b)
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
})()

function makeE2EVerifySocketFactory(opts?: {
  onRawFrame?: (raw: string) => void
  onAuthToken?: (token: string) => void
}) {
  return (url: string) => {
    const sock = new FakeWebSocket(url)
    const e2e = createE2EServer(SERVER_KEYS.privateKey)
    let sid = ''
    const origSend = sock.send.bind(sock)
    sock.send = (raw: string) => {
      origSend(raw)
      opts?.onRawFrame?.(raw)
      const parsed = JSON.parse(raw) as { type?: string }
      if (parsed.type === 'e2e.hello') {
        const accepted = e2e.handleHello(parsed)
        if (!accepted) return
        sid = accepted.sessionId
        queueMicrotask(() => sock.emitServerFrame(accepted.reply))
        return
      }
      if (parsed.type === 'e2e.data' && sid) {
        const inner = e2e.open(sid, parsed) as {
          type?: string
          token?: string
          id?: string
          method?: string
        } | null
        if (!inner) return
        if (inner.type === 'auth.token') {
          opts?.onAuthToken?.(String(inner.token ?? ''))
          queueMicrotask(() => {
            sock.emitServerFrame(e2e.seal(sid, { type: 'auth.ok' }))
          })
        } else if (inner.method === 'profiles.list' && inner.id) {
          queueMicrotask(() => {
            sock.emitServerFrame(
              e2e.seal(sid, {
                jsonrpc: '2.0',
                id: inner.id,
                result: { profiles: [{ name: 'default' }] },
              }),
            )
          })
        }
      }
    }
    return sock
  }
}

describe('pairing candidate from a deep link', () => {
  it('keeps the E2E public key the QR carries', () => {
    const candidate: PairingCandidate | null = candidateFromParams({
      url: 'https://example.trycloudflare.com',
      claim: 'otc_example',
      pk: SERVER_PK,
    })

    expect(candidate?.pk).toBe(SERVER_PK)
    expect(candidate?.claim).toBe('otc_example')
  })

  it('keeps the user-facing url and token unchanged for the pairing step', () => {
    const candidate = candidateFromParams({
      url: 'https://example.trycloudflare.com',
      token: 'hmd_direct',
    })

    expect(candidate?.url).toBe('https://example.trycloudflare.com')
    expect(candidate?.token).toBe('hmd_direct')
  })

  it('maps alt url, claimPort, and profile onto a candidate', () => {
    const candidate = candidateFromParams({
      url: 'https://a.trycloudflare.com',
      token: 'k1',
      alt: 'https://b.trycloudflare.com',
      pk: SERVER_PK,
      claim: 'otc-1',
      claimPort: '19119',
      profile: 'default',
    })
    expect(candidate).toMatchObject({
      url: 'https://a.trycloudflare.com',
      token: 'k1',
      altUrl: 'https://b.trycloudflare.com',
      pk: SERVER_PK,
      claim: 'otc-1',
      claimPort: 19119,
    })
  })

  it('rejects a non-numeric claimPort and an empty url', () => {
    expect(
      candidateFromParams({ url: 'https://x', claimPort: 'abc' })?.claimPort,
    ).toBeUndefined()
    expect(candidateFromParams({})).toBeNull()
    expect(candidateFromParams({ claim: 'otc_example' })).toBeNull()
  })

  it('returns unreachable for an empty candidate', async () => {
    const res = await pairGateway(null)
    expect(res.ok).toBe(false)
    expect(res.reason).toBe('unreachable')
  })

  it('requires a pinned public key before reporting a pairing as successful', async () => {
    const fetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({ profiles: [{ name: 'default' }] }), {
        status: 200,
      }),
    )
    vi.stubGlobal('fetch', fetchSpy)
    const result = await pairGateway({ url: 'https://gateway.example' })
    expect(result).toMatchObject({ ok: false, reason: 'missing-key' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe('pairGateway redeem retries and fallbacks', () => {
  it('retries transient unreachability with backoff and pairs once reachable over sealed claim + E2E WS', async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/claim')) {
        if (fetchSpy.mock.calls.length <= 2) throw new TypeError('network')
        const rawBody = String(init?.body ?? '')
        expect(rawBody).not.toContain('otc_retry')
        const opened = openSealedClaimRequest(SERVER_KEYS.privateKey, JSON.parse(rawBody))
        expect(opened.payload.claim).toBe('otc_retry')
        return new Response(
          JSON.stringify(opened.sealResponse({ ok: true, token: 'hmd_retry_ok' })),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchSpy)
    vi.useFakeTimers()
    try {
      const pending = pairGateway(
        {
          url: 'https://gateway.example',
          claim: 'otc_retry',
          pk: SERVER_PK,
        },
        { socketFactory: makeE2EVerifySocketFactory() },
      )
      await vi.advanceTimersByTimeAsync(30_000)
      const result = await pending
      expect(result).toMatchObject({ ok: true, token: 'hmd_retry_ok' })
      expect(fetchSpy.mock.calls.length).toBe(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not retry a definitive auth rejection', async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/claim')) {
        return new Response(JSON.stringify({ error: 'invalid_claim' }), { status: 401 })
      }
      return new Response('{}', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchSpy)
    const result = await pairGateway({
      url: 'https://gateway.example',
      claim: 'otc_bad',
      pk: SERVER_PK,
    })
    expect(result).toMatchObject({ ok: false, reason: 'auth' })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('falls back to the alt url when primary redemption is unreachable', async () => {
    const seenUrls: string[] = []
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      seenUrls.push(url)
      if (url.includes('alt-url') && url.endsWith('/claim')) {
        const opened = openSealedClaimRequest(
          SERVER_KEYS.privateKey,
          JSON.parse(String(init?.body ?? '')),
        )
        return new Response(
          JSON.stringify(opened.sealResponse({ ok: true, token: 'tok-alt' })),
          { status: 200 },
        )
      }
      throw new TypeError('unreachable primary')
    })
    vi.stubGlobal('fetch', fetchSpy)
    vi.useFakeTimers()
    try {
      const pending = pairGateway(
        {
          url: 'https://primary.trycloudflare.com',
          altUrl: 'https://alt-url.trycloudflare.com',
          claim: 'otc-1',
          pk: SERVER_PK,
        },
        { socketFactory: makeE2EVerifySocketFactory() },
      )
      await vi.advanceTimersByTimeAsync(60_000)
      const res = await pending
      expect(res.ok).toBe(true)
      expect(res.url).toContain('alt-url')
      expect(res.token).toBe('tok-alt')
      expect(seenUrls.some((u) => u.includes('primary.trycloudflare.com'))).toBe(true)
      expect(seenUrls.some((u) => u.includes('alt-url.trycloudflare.com'))).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not fall back to altUrl when primary redemption fails with an auth error', async () => {
    const seenUrls: string[] = []
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      seenUrls.push(url)
      return new Response(JSON.stringify({ error: 'invalid_claim' }), { status: 401 })
    })
    vi.stubGlobal('fetch', fetchSpy)
    const res = await pairGateway({
      url: 'https://primary.trycloudflare.com',
      altUrl: 'https://alt-url.trycloudflare.com',
      claim: 'otc-bad',
      pk: SERVER_PK,
    })
    expect(res.ok).toBe(false)
    expect(res.reason).toBe('auth')
    expect(seenUrls).toHaveLength(1)
    expect(seenUrls[0]).toContain('primary.trycloudflare.com')
  })
})

describe('pairing credential ownership', () => {
  it('does not use a foreign fallback credential for a tokenless candidate', async () => {
    const request = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ profiles: [] }), { status: 200 }),
    )
    vi.stubGlobal('fetch', request)
    const result = await Reflect.apply(pairGateway, null, [
      { url: 'https://foreign.invalid', pk: SERVER_PK },
      'ACTIVE_SERVER_SECRET',
    ])
    expect(result).toMatchObject({ ok: false, reason: 'auth' })
    expect(request).not.toHaveBeenCalled()
  })

  it('uses the credential explicitly belonging to the candidate inside the E2E channel instead of HTTP', async () => {
    const request = vi.fn()
    vi.stubGlobal('fetch', request)
    const tokensSeenInChannel: string[] = []

    const result = await pairGateway(
      { url: 'https://target.invalid', pk: SERVER_PK, token: 'TARGET_SECRET' },
      {
        socketFactory: makeE2EVerifySocketFactory({
          onRawFrame: (raw) => expect(raw).not.toContain('TARGET_SECRET'),
          onAuthToken: (tok) => tokensSeenInChannel.push(tok),
        }),
      },
    )
    expect(result.ok).toBe(true)
    expect(tokensSeenInChannel).toEqual(['TARGET_SECRET'])
    expect(request).not.toHaveBeenCalled()
  })

  it('accepts gateway and key deep-link parameter aliases in candidateFromParams', () => {
    expect(
      candidateFromParams({
        gateway: 'https://alias.example',
        key: 'tok-alias',
        pk: SERVER_PK,
      }),
    ).toMatchObject({
      url: 'https://alias.example',
      token: 'tok-alias',
      pk: SERVER_PK,
    })
  })
})
