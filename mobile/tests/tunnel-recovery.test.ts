import { beforeEach, describe, expect, it, vi } from 'vitest'

const secureStore = new Map<string, string>()

vi.mock('expo-constants', () => ({
  default: { executionEnvironment: 'standalone' },
  ExecutionEnvironment: { StoreClient: 'storeClient' },
}))
vi.mock('expo-secure-store', () => ({
  getItemAsync: async (k: string) => secureStore.get(k) ?? null,
  setItemAsync: async (k: string, v: string) => {
    secureStore.set(k, v)
  },
  deleteItemAsync: async (k: string) => {
    secureStore.delete(k)
  },
  getItem: (k: string) => secureStore.get(k) ?? null,
  setItem: (k: string, v: string) => {
    secureStore.set(k, v)
  },
}))
vi.mock('react-native-mmkv', () => {
  throw new Error('mmkv unavailable in tests')
})

const OLD_URL = 'https://dead-old-tunnel.trycloudflare.com'
const NEW_URL = 'https://alive-new-tunnel.trycloudflare.com'
const RDV_KEY = 'rdv-secret-rdv-secret-rdv-secret-1234'
const DEVICE_TOKEN = 'hmd_testdevicetoken0000000000000000000000'

// Independent WebCrypto signer so tests verify the daemon's node:crypto HMAC
// and the app's @noble HMAC agree byte-for-byte.
const signHmac = async (payload: string, key: string): Promise<string> => {
  const enc = new TextEncoder()
  const keyObj = await globalThis.crypto.subtle.importKey(
    'raw',
    enc.encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const mac = await globalThis.crypto.subtle.sign('HMAC', keyObj, enc.encode(payload))
  let binary = ''
  for (const byte of new Uint8Array(mac)) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

// Freshness-bound sealed board announcement (AES-256-GCM rdv2 over {url, sig2, at}).
const sealedAnnouncement = async (
  url: string,
  key: string = RDV_KEY,
  at: number = Date.now(),
) => {
  const { gcm } = await import('@noble/ciphers/aes.js')
  const { hkdf } = await import('@noble/hashes/hkdf.js')
  const { sha256 } = await import('@noble/hashes/sha2.js')
  const { b64 } = await import('@/core/crypto/b64')
  const enc = new TextEncoder()
  const cipherKey = hkdf(
    sha256,
    enc.encode(key),
    enc.encode('hermes-rendezvous-v2'),
    enc.encode('hermes-connect-rdv-seal-v2'),
    32,
  )
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12))
  const pt = enc.encode(
    JSON.stringify({ url, sig2: await signHmac(`${url}|${at}`, key), at }),
  )
  const sealed = gcm(cipherKey, iv).encrypt(pt)
  const box = new Uint8Array(iv.length + sealed.length)
  box.set(iv)
  box.set(sealed, iv.length)
  return { t: 'rdv2', ct: b64(box) }
}

// sig2 covers url and timestamp (HMAC over `${url}|${at}`), matching the daemon.
const signedPush = async (
  url: string,
  key: string = DEVICE_TOKEN,
  at: number = Date.now(),
) => ({
  url,
  sig2: await signHmac(`${url}|${at}`, key),
  at,
})

const importFresh = async () => {
  vi.resetModules()
  const settings = await import('@/store/useSettingsStore')
  const recovery = await import('@/core/gateway/tunnelRecovery')
  return { settings, recovery }
}

describe('rendezvous polling', () => {
  let settings: typeof import('@/store/useSettingsStore')
  let recovery: typeof import('@/core/gateway/tunnelRecovery')

  beforeEach(async () => {
    ;({ settings, recovery } = await importFresh())
    secureStore.clear()
    settings.useSettingsStore.setState({
      gatewayUrl: OLD_URL,
      sessionToken: 'hmd_x',
      serverPublicKey: 'pk_pinned',
      savedServers: [
        {
          id: 'srv_1',
          name: 'dead-old-tunnel.trycloudflare.com',
          url: OLD_URL,
          profile: 'default',
          serverPublicKey: 'pk_pinned',
        },
      ],
      profile: 'default',
      rendezvous: {
        base: 'https://ntfy.example',
        topic: 'hm-test',
        key: RDV_KEY,
        serverPublicKey: 'pk_pinned',
        profile: 'default',
      },
    })
  })

  it('applies the newest valid announcement from the board', async () => {
    const midUrl = 'https://middle-already-dead.trycloudflare.com'
    const fetchMock = vi.fn(async () => ({
      ok: true,
      text: async () =>
        [
          { event: 'open' },
          {
            event: 'message',
            message: JSON.stringify(await sealedAnnouncement(midUrl)),
          },
          {
            event: 'message',
            message: JSON.stringify(await sealedAnnouncement(NEW_URL)),
          },
        ]
          .map((o) => JSON.stringify(o))
          .join('\n'),
    }))
    vi.stubGlobal('fetch', fetchMock as never)

    const applied = await recovery.pollRendezvous()
    expect(applied).toBe(true)
    expect(settings.useSettingsStore.getState().gatewayUrl).toBe(NEW_URL)
    const firstCall = fetchMock.mock.calls[0] as unknown as
      | [string, unknown]
      | undefined
    expect(firstCall?.[0]).toBe('https://ntfy.example/hm-test/json?poll=1')
    vi.unstubAllGlobals()
  })

  it('ignores a board whose signatures do not verify', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        text: async () =>
          JSON.stringify({
            event: 'message',
            message: JSON.stringify(await sealedAnnouncement(NEW_URL, 'attacker-key')),
          }),
      })) as never,
    )
    const applied = await recovery.pollRendezvous()
    expect(applied).toBe(false)
    expect(settings.useSettingsStore.getState().gatewayUrl).toBe(OLD_URL)
    vi.unstubAllGlobals()
  })

  it('does not apply a board belonging to a different selected server', async () => {
    const otherUrl = 'https://server-b.trycloudflare.com'
    settings.useSettingsStore.setState({
      gatewayUrl: otherUrl,
      serverPublicKey: 'pk_B',
      sessionToken: 'TOKEN_B',
    })
    const request = vi.fn(async () => ({
      ok: true,
      text: async () =>
        JSON.stringify({
          event: 'message',
          message: JSON.stringify(await sealedAnnouncement(NEW_URL)),
        }),
    }))
    vi.stubGlobal('fetch', request)
    expect(await recovery.pollRendezvous()).toBe(false)
    expect(settings.useSettingsStore.getState().gatewayUrl).toBe(otherUrl)
    expect(request).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('ignores a pending board reply after server selection changes', async () => {
    let respond!: (value: { ok: boolean; text: () => Promise<string> }) => void
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise((resolve) => {
            respond = resolve
          }),
      ),
    )
    const pending = recovery.pollRendezvous()
    const otherUrl = 'https://server-b.trycloudflare.com'
    settings.useSettingsStore.setState({
      gatewayUrl: otherUrl,
      serverPublicKey: 'pk_B',
      sessionToken: 'TOKEN_B',
    })
    respond({
      ok: true,
      text: async () =>
        JSON.stringify({
          event: 'message',
          message: JSON.stringify(await sealedAnnouncement(NEW_URL)),
        }),
    })
    expect(await pending).toBe(false)
    expect(settings.useSettingsStore.getState().gatewayUrl).toBe(otherUrl)
    vi.unstubAllGlobals()
  })

  it('rejects a pre-ownership legacy board without serverPublicKey/profile stamps', async () => {
    const otherUrl = 'https://server-b.trycloudflare.com'
    settings.useSettingsStore.setState({
      gatewayUrl: otherUrl,
      serverPublicKey: 'pk_B',
      sessionToken: 'TOKEN_B',
      rendezvous: { base: 'https://ntfy.example', topic: 'hm-test', key: RDV_KEY } as never,
    })
    const fetchMock = vi.fn(async () => ({
      ok: true,
      text: async () =>
        JSON.stringify({
          event: 'message',
          message: JSON.stringify(await sealedAnnouncement(NEW_URL)),
        }),
    }))
    vi.stubGlobal('fetch', fetchMock as never)
    expect(await recovery.pollRendezvous()).toBe(false)
    expect(settings.useSettingsStore.getState().gatewayUrl).toBe(otherUrl)
    expect(fetchMock).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('rejects a legacy url-only sig announcement (sig2/at stripped replay)', async () => {
    // Valid HMAC over url alone has no time binding and could be replayed to pin a dead URL.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        text: async () =>
          JSON.stringify({
            event: 'message',
            message: JSON.stringify({
              t: 'rdv',
              url: NEW_URL,
              sig: await signHmac(NEW_URL, RDV_KEY),
            }),
          }),
      })) as never,
    )
    expect(await recovery.pollRendezvous()).toBe(false)
    expect(settings.useSettingsStore.getState().gatewayUrl).toBe(OLD_URL)
    vi.unstubAllGlobals()
  })

  it('rejects a stale sig2 announcement outside the freshness window', async () => {
    const staleAt = Date.now() - 48 * 60 * 60 * 1000
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        text: async () =>
          JSON.stringify({
            event: 'message',
            message: JSON.stringify(await sealedAnnouncement(NEW_URL, RDV_KEY, staleAt)),
          }),
      })) as never,
    )
    expect(await recovery.pollRendezvous()).toBe(false)
    expect(settings.useSettingsStore.getState().gatewayUrl).toBe(OLD_URL)
    vi.unstubAllGlobals()
  })

  it('does nothing without rendezvous config', async () => {
    settings.useSettingsStore.setState({ rendezvous: null })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock as never)
    expect(await recovery.pollRendezvous()).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('rotates the exact matching saved tunnel server when multiple tunnels are saved', async () => {
    const { saveServerToken, loadServerToken } = await import(
      '../src/core/storage/mmkvStorage'
    )
    const tunnelA = 'https://tunnel-a-old.trycloudflare.com'
    const tunnelANew = 'https://tunnel-a-new.trycloudflare.com'
    const tunnelB = 'https://tunnel-b.trycloudflare.com'
    await saveServerToken(tunnelA, 'TOKEN_A_SECRET_123456')
    await saveServerToken(tunnelB, 'TOKEN_B_SECRET_654321')

    settings.useSettingsStore.setState({
      gatewayUrl: tunnelB,
      sessionToken: 'TOKEN_B_SECRET_654321',
      savedServers: [
        {
          id: 'srv-a',
          name: 'Server B',
          url: tunnelA,
          profile: 'work',
          serverPublicKey: 'pk_a',
        },
        {
          id: 'srv-b',
          name: 'Server A',
          url: tunnelB,
          profile: 'default',
          serverPublicKey: 'pk_b',
        },
      ],
    })

    const at = Date.now()
    const outcome = await recovery.applyTunnelPush(
      {
        url: tunnelANew,
        at,
        sig2: await signHmac(`${tunnelANew}|${at}`, RDV_KEY),
      },
      RDV_KEY,
      undefined,
      'pk_a',
    )
    expect(outcome).toBe('applied')
    expect(settings.useSettingsStore.getState().gatewayUrl).toBe(tunnelB)
    expect(
      settings.useSettingsStore.getState().savedServers.map((s) => s.url),
    ).toEqual([tunnelANew, tunnelB])
    expect(await loadServerToken(tunnelANew)).toBe('TOKEN_A_SECRET_123456')
    expect(await loadServerToken(tunnelA)).toBe('')
  })

  it('decrypts a gatekeeper buildRendezvousAnnouncement rdv2 envelope and rejects plaintext rdv', async () => {
    const { buildRendezvousAnnouncement } = await import(
      '../../gatekeeper/lib/rendezvous.mjs'
    )
    const wire = buildRendezvousAnnouncement({ secret: RDV_KEY, url: NEW_URL })
    expect(wire).not.toContain(NEW_URL)

    // Plaintext rdv messages must be rejected even with a valid sig2.
    const at = Date.now()
    const plaintextRdv = JSON.stringify({
      t: 'rdv',
      url: NEW_URL,
      sig2: await signHmac(`${NEW_URL}|${at}`, RDV_KEY),
      at,
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        text: async () => JSON.stringify({ event: 'message', message: plaintextRdv }),
      })) as never,
    )
    expect(await recovery.pollRendezvous()).toBe(false)
    expect(settings.useSettingsStore.getState().gatewayUrl).toBe(OLD_URL)

    ;({ settings, recovery } = await importFresh())
    settings.useSettingsStore.setState({
      gatewayUrl: OLD_URL,
      sessionToken: 'hmd_x',
      serverPublicKey: 'pk_pinned',
      savedServers: [
        {
          id: 'srv_1',
          name: 'dead-old-tunnel.trycloudflare.com',
          url: OLD_URL,
          profile: 'default',
          serverPublicKey: 'pk_pinned',
        },
      ],
      profile: 'default',
      rendezvous: {
        base: 'https://ntfy.example',
        topic: 'hm-test',
        key: RDV_KEY,
        serverPublicKey: 'pk_pinned',
        profile: 'default',
      },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        text: async () => JSON.stringify({ event: 'message', message: wire }),
      })) as never,
    )
    expect(await recovery.pollRendezvous()).toBe(true)
    expect(settings.useSettingsStore.getState().gatewayUrl).toBe(NEW_URL)
    vi.unstubAllGlobals()
  })
})

describe('tunnel rotation push', () => {
  const PUSH_OLD_URL = 'https://old-a.trycloudflare.com'
  const PUSH_NEW_URL = 'https://new-a.trycloudflare.com'
  let settings: typeof import('@/store/useSettingsStore')
  let recovery: typeof import('@/core/gateway/tunnelRecovery')

  beforeEach(async () => {
    ;({ settings, recovery } = await importFresh())
    secureStore.clear()
    settings.useSettingsStore.setState({
      gatewayUrl: PUSH_OLD_URL,
      sessionToken: DEVICE_TOKEN,
      serverPublicKey: 'pk_pinned',
      savedServers: [
        {
          id: 'srv_1',
          name: 'old-a.trycloudflare.com',
          url: PUSH_OLD_URL,
          profile: 'default',
          serverPublicKey: 'pk_pinned',
        },
      ],
    })
    const { saveServerToken } = await import('@/core/storage/mmkvStorage')
    await saveServerToken(PUSH_OLD_URL, DEVICE_TOKEN)
  })

  it('accepts a correctly signed rotation and migrates the server token', async () => {
    const applied = await recovery.applyTunnelPush(
      await signedPush(PUSH_NEW_URL),
      DEVICE_TOKEN,
    )
    expect(applied).toBe('applied')
    const state = settings.useSettingsStore.getState()
    expect(state.gatewayUrl).toBe(PUSH_NEW_URL)
    expect(state.savedServers[0]?.url).toBe(PUSH_NEW_URL)
    expect(state.savedServers[0]?.serverPublicKey).toBe('pk_pinned')
    expect(state.savedServers[0]?.name).toBe(
      'new-a.trycloudflare.com',
    )
    const { loadServerToken } = await import('@/core/storage/mmkvStorage')
    await expect(loadServerToken(PUSH_NEW_URL)).resolves.toBe(DEVICE_TOKEN)
    await expect(loadServerToken(PUSH_OLD_URL)).resolves.toBe('')
  })

  it('rejects a forged signature', async () => {
    const applied = await recovery.applyTunnelPush(
      await signedPush(PUSH_NEW_URL, 'hmd_attackerkey'),
      DEVICE_TOKEN,
    )
    expect(applied).toBe('rejected')
    expect(settings.useSettingsStore.getState().gatewayUrl).toBe(PUSH_OLD_URL)
  })

  it('rejects unsigned pushes and non-tunnel URLs', async () => {
    expect(
      await recovery.applyTunnelPush({ url: PUSH_NEW_URL }, DEVICE_TOKEN),
    ).toBe('rejected')
    expect(
      await recovery.applyTunnelPush(
        await signedPush('https://evil.example.com'),
        DEVICE_TOKEN,
      ),
    ).toBe('rejected')
    expect(settings.useSettingsStore.getState().gatewayUrl).toBe(PUSH_OLD_URL)
  })

  it('detects URL-free tunnel wake payloads without touching other notifications', () => {
    expect(recovery.isTunnelPushData({ type: 'tunnel', at: Date.now() })).toBe(true)
    expect(recovery.isTunnelPushData({ type: 'tunnel' })).toBe(true)
    expect(recovery.isTunnelPushData({ type: 'session', sessionId: 's' })).toBe(false)
    expect(recovery.isTunnelPushData(null)).toBe(false)
  })

  it('handles a wake push by polling encrypted rendezvous immediately', async () => {
    const { buildRendezvousAnnouncement } = await import(
      '../../gatekeeper/lib/rendezvous.mjs'
    )
    const rdvKey = 'wake-rendezvous-secret-key'
    const wire = buildRendezvousAnnouncement({ secret: rdvKey, url: PUSH_NEW_URL })
    settings.useSettingsStore.setState({
      profile: 'default',
      rendezvous: {
        base: 'https://ntfy.example',
        topic: 'hm-wake-test',
        key: rdvKey,
        serverPublicKey: 'pk_pinned',
        profile: 'default',
      },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        text: async () => JSON.stringify({ event: 'message', message: wire }),
      })) as never,
    )
    try {
      expect(
        await recovery.applyTunnelPushIfPresent({ type: 'tunnel', at: Date.now() }),
      ).toBe(true)
      expect(settings.useSettingsStore.getState().gatewayUrl).toBe(PUSH_NEW_URL)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('treats an already-current rotation as no-change', async () => {
    expect(
      await recovery.applyTunnelPush(await signedPush(PUSH_OLD_URL), DEVICE_TOKEN),
    ).toBe('no-change')
    expect(settings.useSettingsStore.getState().gatewayUrl).toBe(PUSH_OLD_URL)
  })

  it('rejects a sig2 older than the freshness window', async () => {
    const stale = await signedPush(
      PUSH_NEW_URL,
      DEVICE_TOKEN,
      Date.now() - 48 * 60 * 60 * 1000,
    )
    expect(await recovery.applyTunnelPush(stale, DEVICE_TOKEN)).toBe('rejected')
    expect(settings.useSettingsStore.getState().gatewayUrl).toBe(PUSH_OLD_URL)
  })

  it('rejects an in-window replay/rollback with an older signed timestamp', async () => {
    const t2 = Date.now()
    const t1 = t2 - 60_000
    expect(
      await recovery.applyTunnelPush(
        await signedPush(PUSH_NEW_URL, DEVICE_TOKEN, t2),
        DEVICE_TOKEN,
      ),
    ).toBe('applied')
    expect(settings.useSettingsStore.getState().gatewayUrl).toBe(PUSH_NEW_URL)
    // Replaying an older (still within 24h) signed announcement must not roll back.
    expect(
      await recovery.applyTunnelPush(
        await signedPush(PUSH_OLD_URL, DEVICE_TOKEN, t1),
        DEVICE_TOKEN,
      ),
    ).toBe('no-change')
    expect(settings.useSettingsStore.getState().gatewayUrl).toBe(PUSH_NEW_URL)
  })

  it('scopes updates by expectedServerPublicKey when active server is a LAN host', async () => {
    const LAN_URL = 'http://192.168.1.50:19119'
    const LAN_TOK = 'hmd_lantoken00000000000000000000000000000'
    settings.useSettingsStore.setState({
      gatewayUrl: LAN_URL,
      sessionToken: LAN_TOK,
      serverPublicKey: 'pk_lan',
      savedServers: [
        {
          id: 'srv_lan',
          name: 'LAN',
          url: LAN_URL,
          profile: 'default',
          serverPublicKey: 'pk_lan',
        },
        {
          id: 'srv_tun',
          name: 'Tunnel',
          url: PUSH_OLD_URL,
          profile: 'default',
          serverPublicKey: 'pk_pinned',
        },
      ],
    })
    const res = await recovery.applyTunnelPush(
      await signedPush(PUSH_NEW_URL, LAN_TOK),
      LAN_TOK,
      undefined,
      'pk_lan',
    )
    expect(res).toBe('no-change')
    expect(
      settings.useSettingsStore
        .getState()
        .savedServers.find((s) => s.id === 'srv_tun')?.url,
    ).toBe(PUSH_OLD_URL)
  })
})

describe('verifyTunnelPushFresh (sig2 MITM guard)', () => {
  const token = 'device-secret'
  const url = 'https://example-tunnel-abc.trycloudflare.com'
  const at = Date.now() - 1000
  const signAt = (u: string, t: number, key = token) => signHmac(`${u}|${t}`, key)

  it('accepts a correctly signed fresh announcement', async () => {
    const { verifyTunnelPushFresh } = await import('@/core/gateway/tunnelRecovery')
    expect(verifyTunnelPushFresh(url, await signAt(url, at), at, token)).toBe(true)
  })

  it('rejects a signature made with a different key', async () => {
    const { verifyTunnelPushFresh } = await import('@/core/gateway/tunnelRecovery')
    expect(verifyTunnelPushFresh(url, await signAt(url, at, 'attacker'), at, token)).toBe(
      false,
    )
  })

  it('rejects a signature over a different url (redirection tamper)', async () => {
    const { verifyTunnelPushFresh } = await import('@/core/gateway/tunnelRecovery')
    const evil = 'https://attacker-controlled.trycloudflare.com'
    expect(verifyTunnelPushFresh(evil, await signAt(url, at), at, token)).toBe(false)
  })

  it('rejects a stale announcement (outside the freshness window)', async () => {
    const { verifyTunnelPushFresh } = await import('@/core/gateway/tunnelRecovery')
    const staleAt = Date.now() - 25 * 60 * 60 * 1000
    expect(verifyTunnelPushFresh(url, await signAt(url, staleAt), staleAt, token)).toBe(
      false,
    )
  })

  it('rejects non-tunnel urls and missing fields outright', async () => {
    const { verifyTunnelPushFresh } = await import('@/core/gateway/tunnelRecovery')
    const sig = await signAt(url, at)
    expect(verifyTunnelPushFresh('https://example.com', sig, at, token)).toBe(false)
    expect(verifyTunnelPushFresh(url, '', at, token)).toBe(false)
    expect(verifyTunnelPushFresh(url, sig, at, '')).toBe(false)
  })
})
