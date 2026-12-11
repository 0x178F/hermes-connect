export interface ParsedGatewayPairing {
  url: string
  altUrl?: string
  token?: string
  profile?: string
  claim?: string
  claimPort?: number
  pk?: string
}

export interface SavedGatewayServer {
  id: string
  name: string
  url: string
  profile: string
  serverPublicKey?: string
}

export function defaultServerLabel(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

export function sanitizeSavedServer(
  server: SavedGatewayServer,
): SavedGatewayServer {
  return {
    id: server.id,
    name: server.name,
    url: server.url,
    profile: server.profile || 'default',
    ...(server.serverPublicKey !== undefined
      ? { serverPublicKey: server.serverPublicKey }
      : {}),
  }
}

export function upsertSavedServerList(
  list: SavedGatewayServer[] | undefined | null,
  entry: {
    url: string
    profile: string
    name?: string
    serverPublicKey?: string
  },
): SavedGatewayServer[] {
  const safeList = Array.isArray(list)
    ? list
        .filter((s) => s && typeof s.url === 'string')
        .map(sanitizeSavedServer)
    : []
  const cleanUrl = (entry.url ?? '').trim().replace(/\/+$/, '')
  if (!cleanUrl) return safeList
  const normalizedKey = cleanUrl.toLowerCase()
  const existing = safeList.find((s) => s.url.toLowerCase() === normalizedKey)
  const label =
    (entry.name ?? '').trim() || existing?.name || defaultServerLabel(cleanUrl)
  const serverPublicKey = entry.serverPublicKey ?? existing?.serverPublicKey
  const updated: SavedGatewayServer = {
    id: existing?.id ?? `srv_${normalizedKey}`,
    name: label,
    url: cleanUrl,
    profile: (entry.profile ?? '').trim() || existing?.profile || 'default',
    ...(serverPublicKey !== undefined ? { serverPublicKey } : {}),
  }
  const rest = safeList.filter((s) => s.url.toLowerCase() !== normalizedKey)
  return [updated, ...rest].slice(0, 12)
}

export function buildPreviewUrl(rawUrl: string, gatewayUrl: string): string {
  const base = (gatewayUrl || '')
    .trim()
    .replace(/^wss:\/\//i, 'https://')
    .replace(/^ws:\/\//i, 'http://')
    .replace(/\/+$/, '')
  if (rawUrl.startsWith('/preview/')) {
    return base ? `${base}${rawUrl}` : rawUrl
  }
  if (rawUrl.startsWith('preview://')) {
    const name = rawUrl.slice('preview://'.length)
    return base ? `${base}/preview/${name}` : rawUrl
  }
  return rawUrl
}

export function normalizeGatewayInput(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return ''

  let withScheme = trimmed
  if (
    !withScheme.startsWith('http://') &&
    !withScheme.startsWith('https://') &&
    !withScheme.startsWith('ws://') &&
    !withScheme.startsWith('wss://')
  ) {
    const isPrivateIpOrLocal =
      /^(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?(?:\/|$)/.test(withScheme) ||
      /^[a-zA-Z0-9-]+\.local(?::\d+)?(?:\/|$)/i.test(withScheme)
    withScheme = `${isPrivateIpOrLocal ? 'http' : 'https'}://${withScheme}`
  }

  try {
    const parsed = new URL(withScheme)
    const isRawIpOrLocal =
      /^(?:\d{1,3}\.){3}\d{1,3}$/.test(parsed.hostname) ||
      parsed.hostname.endsWith('.local')
    if (!parsed.port && isRawIpOrLocal && parsed.protocol === 'http:') {
      parsed.port = '19119'
    }
    return parsed.origin + (parsed.pathname === '/' ? '' : parsed.pathname)
  } catch {
    return ''
  }
}

function readPairingQueryParams(params: URLSearchParams) {
  const rawClaimPort = params.get('claimPort')
  return {
    token: params.get('token') ?? params.get('key') ?? undefined,
    profile: params.get('profile') ?? undefined,
    claim: params.get('claim') ?? undefined,
    pk: params.get('pk') ?? undefined,
    claimPort:
      rawClaimPort && /^\d+$/.test(rawClaimPort)
        ? Number(rawClaimPort)
        : undefined,
  }
}

export function parseHermesPairPayload(
  raw: string,
): ParsedGatewayPairing | null {
  const trimmed = raw.trim()
  if (!trimmed) return null

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
      const rawUrl =
        typeof obj.url === 'string'
          ? obj.url
          : typeof obj.gateway === 'string'
            ? obj.gateway
            : ''
      const normalized = normalizeGatewayInput(rawUrl)
      if (!normalized) return null
      const rawAlt =
        typeof obj.altUrl === 'string'
          ? obj.altUrl
          : typeof obj.alt === 'string'
            ? obj.alt
            : ''
      const rawClaimPort = obj.claimPort
      const claimPort =
        typeof rawClaimPort === 'number'
          ? rawClaimPort
          : typeof rawClaimPort === 'string' && /^\d+$/.test(rawClaimPort)
            ? Number(rawClaimPort)
            : undefined
      return {
        url: normalized,
        altUrl: rawAlt ? normalizeGatewayInput(rawAlt) : undefined,
        token:
          typeof obj.token === 'string'
            ? obj.token
            : typeof obj.key === 'string'
              ? obj.key
              : undefined,
        profile: typeof obj.profile === 'string' ? obj.profile : undefined,
        claim: typeof obj.claim === 'string' ? obj.claim : undefined,
        claimPort,
        pk: typeof obj.pk === 'string' ? obj.pk : undefined,
      }
    } catch {
      return null
    }
  }

  try {
    const parsed = new URL(trimmed)
    if (
      parsed.protocol === 'hermes:' ||
      parsed.pathname.endsWith('/connect')
    ) {
      const targetUrl =
        parsed.searchParams.get('url') ??
        parsed.searchParams.get('gateway') ??
        ''
      const rawAltUrl = parsed.searchParams.get('alt') ?? ''
      const altUrl = rawAltUrl ? normalizeGatewayInput(rawAltUrl) : undefined
      const normalized = normalizeGatewayInput(targetUrl)
      if (!normalized) return null
      return {
        url: normalized,
        altUrl,
        ...readPairingQueryParams(parsed.searchParams),
      }
    }

    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const fields = readPairingQueryParams(parsed.searchParams)
      for (const key of ['token', 'key', 'profile', 'claim', 'claimPort', 'pk']) {
        parsed.searchParams.delete(key)
      }
      const cleanUrl = normalizeGatewayInput(
        parsed.origin + (parsed.pathname === '/' ? '' : parsed.pathname),
      )
      return { url: cleanUrl, ...fields }
    }
  } catch {
    const normalized = normalizeGatewayInput(trimmed)
    if (normalized) {
      return { url: normalized }
    }
  }

  return null
}

const LOOPBACK_HOSTS = new Set(['localhost', '::1', '[::1]', '::', '[::]', '0.0.0.0'])

export function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return (
    LOOPBACK_HOSTS.has(lower) ||
    lower.endsWith('.localhost') ||
    /^127(?:\.\d{1,3}){3}$/.test(lower)
  )
}

export function buildGatewayWsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (!trimmed) {
    throw new Error('Gateway URL cannot be empty')
  }

  let normalized = trimmed
  if (normalized.startsWith('http://')) {
    normalized = `ws://${normalized.slice('http://'.length)}`
  } else if (normalized.startsWith('https://')) {
    normalized = `wss://${normalized.slice('https://'.length)}`
  } else if (
    !normalized.startsWith('ws://') &&
    !normalized.startsWith('wss://')
  ) {
    normalized = `ws://${normalized}`
  }

  const url = new URL(
    normalized.endsWith('/api/ws') ? normalized : `${normalized}/api/ws`,
  )
  if (isLoopbackHost(url.hostname)) {
    throw new Error(
      'Localhost points at the phone itself. Use the host LAN (192.168.x.x) or a Tailscale address.',
    )
  }
  return url.toString()
}
