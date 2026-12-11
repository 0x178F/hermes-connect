type SealedPreviewFetcher = (fileName: string) => Promise<Uint8Array | null>
type SealedPreviewListener = (fileName?: string) => void

let sealedPreviewFetcher: SealedPreviewFetcher | null = null
let sealedFetcherEpoch = 0
const sealedListeners = new Set<SealedPreviewListener>()
const FAILED_SEALED_TTL_MS = 30_000
const failedSealedFetchAt = new Map<string, number>()

export function setSealedPreviewFetcher(
  fetcher: SealedPreviewFetcher | null,
): void {
  const changed = sealedPreviewFetcher !== fetcher
  sealedPreviewFetcher = fetcher
  if (changed) {
    sealedFetcherEpoch += 1
    failedSealedFetchAt.clear()
    const queued = sealedFetchQueue.splice(0)
    for (const item of queued) {
      item.cancel()
    }
    sealedFetchInflight.clear()
    for (const listener of sealedListeners) {
      listener(undefined)
    }
  }
}

export function subscribeSealedPreviewFetcher(
  listener: SealedPreviewListener,
): () => void {
  sealedListeners.add(listener)
  return () => {
    sealedListeners.delete(listener)
  }
}

export function notifySealedPreviewFetched(fileName?: string): void {
  for (const listener of sealedListeners) {
    listener(fileName)
  }
}

// Sibling players each trigger a sealed fetch on mount; firing them all at
// once over the single channel can starve early RPCs into timeouts. Dedupe
// identical requests and cap concurrency, releasing queued ones as slots free.
const MAX_CONCURRENT_SEALED_FETCH = 2
const sealedFetchInflight = new Map<string, Promise<Uint8Array | null>>()
const sealedFetchQueue: Array<{ begin: () => void; cancel: () => void }> = []
let activeSealedFetches = 0

function pumpSealedFetchQueue(): void {
  while (activeSealedFetches < MAX_CONCURRENT_SEALED_FETCH && sealedFetchQueue.length > 0) {
    sealedFetchQueue.shift()?.begin()
  }
}

const SEALED_FETCH_RETRIES = 3
const SEALED_FETCH_RETRY_DELAY_MS = 4_000

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

async function fetchSealedPreviewBytesOnce(
  fileName: string,
): Promise<Uint8Array | null> {
  if (!sealedPreviewFetcher) return null
  const existing = sealedFetchInflight.get(fileName)
  if (existing) return existing
  let finished = false
  const run = new Promise<Uint8Array | null>((resolve) => {
    const begin = () => {
      activeSealedFetches += 1
      const finish = (value: Uint8Array | null) => {
        finished = true
        activeSealedFetches -= 1
        if (sealedFetchInflight.get(fileName) === run) {
          sealedFetchInflight.delete(fileName)
        }
        pumpSealedFetchQueue()
        resolve(value)
      }
      if (!sealedPreviewFetcher) {
        finish(null)
        return
      }
      try {
        sealedPreviewFetcher(fileName).then(
          (sealed) => finish(sealed && sealed.byteLength > 0 ? sealed : null),
          () => finish(null),
        )
      } catch {
        finish(null)
      }
    }
    if (activeSealedFetches < MAX_CONCURRENT_SEALED_FETCH) {
      begin()
    } else {
      sealedFetchQueue.push({
        begin,
        cancel: () => {
          finished = true
          if (sealedFetchInflight.get(fileName) === run) {
            sealedFetchInflight.delete(fileName)
          }
          resolve(null)
        },
      })
    }
  })
  if (!finished) {
    sealedFetchInflight.set(fileName, run)
  }
  return run
}

export async function fetchSealedPreviewBytes(
  fileName: string,
): Promise<Uint8Array | null> {
  const epoch = sealedFetcherEpoch
  const failedAt = failedSealedFetchAt.get(fileName)
  if (failedAt != null && Date.now() - failedAt < FAILED_SEALED_TTL_MS) {
    return null
  }
  for (let attempt = 0; attempt <= SEALED_FETCH_RETRIES; attempt += 1) {
    if (!sealedPreviewFetcher || sealedFetcherEpoch !== epoch) return null
    const bytes = await fetchSealedPreviewBytesOnce(fileName)
    if (sealedFetcherEpoch !== epoch) return null
    if (bytes && bytes.byteLength > 0) {
      failedSealedFetchAt.delete(fileName)
      return bytes
    }
    if (attempt < SEALED_FETCH_RETRIES) {
      await delay(SEALED_FETCH_RETRY_DELAY_MS)
      if (sealedFetcherEpoch !== epoch) return null
    }
  }
  if (sealedFetcherEpoch !== epoch) return null
  if (failedSealedFetchAt.size >= 128) failedSealedFetchAt.clear()
  failedSealedFetchAt.set(fileName, Date.now())
  return null
}

function normalizeHttpGatewayOrigin(gatewayUrl: string | null): string | null {
  try {
    const gateway = new URL(gatewayUrl ?? '')
    gateway.protocol =
      gateway.protocol === 'wss:'
        ? 'https:'
        : gateway.protocol === 'ws:'
          ? 'http:'
          : gateway.protocol
    return gateway.origin
  } catch {
    return null
  }
}

const STAGED_PREVIEW_PREFIX_RE = /^media-[0-9a-f]{16}-/i

/** Strips gatekeeper staging prefix (`media-<16hex>-`) for display/share titles. */
function stripStagedPreviewPrefix(fileName: string): string {
  return fileName.replace(STAGED_PREVIEW_PREFIX_RE, '') || fileName
}

export async function readBoundedResponseBytes(
  response: {
    body?: { getReader?: () => ReadableStreamDefaultReader<Uint8Array> } | null
    arrayBuffer?: () => Promise<ArrayBuffer>
    text?: () => Promise<string>
  },
  maxBytes: number,
  onOversize: () => Error | null,
): Promise<Uint8Array | null> {
  const reader = response.body?.getReader?.()
  if (reader) {
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        total += value.byteLength
        if (total > maxBytes) {
          void reader.cancel().catch(() => {})
          const err = onOversize()
          if (err) throw err
          return null
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock?.()
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return bytes
  }
  if (typeof response.arrayBuffer === 'function') {
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.byteLength > maxBytes) {
      const err = onOversize()
      if (err) throw err
      return null
    }
    return bytes
  }
  const text = typeof response.text === 'function' ? await response.text() : ''
  const bytes = new TextEncoder().encode(text)
  if (bytes.byteLength > maxBytes) {
    const err = onOversize()
    if (err) throw err
    return null
  }
  return bytes
}

const MAX_EXTERNAL_PREVIEW_BYTES = 15 * 1024 * 1024
export const PREVIEW_DOCUMENT_EXT_PATTERN =
  'pdf|docx?|xlsx?|pptx?|odt|ods|odp|rtf|epub|csv|tsv|txt|md|html?|svg|tex|ics|zip'
const PREVIEW_ALL_EXT_PATTERN =
  `png|jpe?g|webp|gif|wav|mp3|m4a|ogg|mp4|mov|webm|${PREVIEW_DOCUMENT_EXT_PATTERN}`
export const PREVIEW_MEDIA_EXT_RE = new RegExp(`\\.(${PREVIEW_ALL_EXT_PATTERN})$`, 'i')
export const SAFE_PREVIEW_FILE_RE = new RegExp(
  `^[A-Za-z0-9._-]+\\.(?:${PREVIEW_ALL_EXT_PATTERN})$`,
  'i',
)

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (
    !host ||
    host === 'localhost' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (ipv4) {
    const a = Number(ipv4[1])
    const b = Number(ipv4[2])
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true
    }
    return false
  }
  // IPv6 ULA (fc00::/7), link-local (fe80::/10), mapped IPv4 (::ffff:...).
  if (host.includes(':')) {
    if (
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('fe8') ||
      host.startsWith('fe9') ||
      host.startsWith('fea') ||
      host.startsWith('feb') ||
      host.startsWith('::ffff:') ||
      host === '::'
    ) {
      return true
    }
  }
  return false
}

export function isSafeExternalMediaUrl(uri: string): boolean {
  try {
    const parsed = new URL(uri)
    if (parsed.protocol !== 'https:') return false
    if (parsed.username || parsed.password) return false
    if (isPrivateOrLoopbackHost(parsed.hostname)) return false
    return true
  } catch {
    return false
  }
}

export function isGatewayOriginUrl(
  uri: string,
  gatewayUrl: string | null,
): boolean {
  const gatewayOrigin = normalizeHttpGatewayOrigin(gatewayUrl)
  if (!gatewayOrigin) return false
  try {
    const target = new URL(uri)
    return (
      (target.protocol === 'http:' || target.protocol === 'https:') &&
      target.origin === gatewayOrigin
    )
  } catch {
    return false
  }
}

export function extractGatewayPreviewFileName(
  uri: string,
  gatewayUrl: string | null,
): string | null {
  const gatewayOrigin = normalizeHttpGatewayOrigin(gatewayUrl)
  if (!gatewayOrigin) return null
  try {
    const target = new URL(uri)
    if (
      (target.protocol === 'http:' || target.protocol === 'https:') &&
      !target.username &&
      !target.password &&
      target.origin === gatewayOrigin &&
      target.pathname.startsWith('/preview/')
    ) {
      const rest = target.pathname.slice('/preview/'.length)
      const lower = rest.toLowerCase()
      if (
        rest &&
        !rest.includes('/') &&
        !rest.includes('\\') &&
        !lower.includes('%2f') &&
        !lower.includes('%5c')
      ) {
        const decoded = decodeURIComponent(rest)
        if (!decoded.includes('..') && SAFE_PREVIEW_FILE_RE.test(decoded)) {
          return decoded
        }
      }
    }
  } catch {}
  return null
}

export async function fetchPreviewBytes(
  uri: string,
  gatewayUrl: string | null,
  fetcher: (uri: string, init: RequestInit) => Promise<Response>,
): Promise<Uint8Array> {
  const fileName = extractGatewayPreviewFileName(uri, gatewayUrl)
  if (fileName || isGatewayOriginUrl(uri, gatewayUrl)) {
    if (!fileName) {
      throw new Error('Sealed preview unavailable')
    }
    const sealed = await fetchSealedPreviewBytes(fileName)
    if (!sealed) {
      throw new Error('Sealed preview unavailable')
    }
    return sealed
  }
  if (!isSafeExternalMediaUrl(uri)) {
    throw new Error('Unsafe external preview URL')
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
  const timer = controller ? setTimeout(() => controller.abort(), 15_000) : null
  try {
    const response = await fetcher(uri, {
      redirect: 'error',
      ...(controller ? { signal: controller.signal } : {}),
    })
    if (!response.ok) {
      throw new Error(`Preview download failed: ${response.status}`)
    }
    const contentLength = Number(response.headers?.get?.('content-length') ?? 0)
    if (Number.isFinite(contentLength) && contentLength > MAX_EXTERNAL_PREVIEW_BYTES) {
      throw new Error('Preview download too large')
    }
    const contentType = (response.headers?.get?.('content-type') ?? '').toLowerCase()
    if (
      contentType &&
      !contentType.startsWith('image/') &&
      !contentType.startsWith('video/') &&
      !contentType.startsWith('audio/') &&
      !contentType.startsWith('application/octet-stream')
    ) {
      throw new Error('Unsupported preview content type')
    }
    const bytes = await readBoundedResponseBytes(
      response,
      MAX_EXTERNAL_PREVIEW_BYTES,
      () => new Error('Preview download too large'),
    )
    return bytes ?? new Uint8Array(0)
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function extractPreviewMediaMeta(
  uri: string,
  label: string | undefined,
  defaults: { defaultExt: string; defaultStem: string },
): { title: string; ext: string } {
  const clean = uri.split(/[?#]/, 1)[0] ?? uri
  const seg = clean.split('/').pop() ?? ''
  let decoded = seg
  try {
    decoded = decodeURIComponent(seg)
  } catch {}
  const cleanedName = stripStagedPreviewPrefix(decoded)
  const extMatch = /\.([a-z0-9]+)$/i.exec(cleanedName)
  const ext = extMatch?.[1]?.toUpperCase() ?? defaults.defaultExt
  const trimmedLabel = label?.trim()
  const title = trimmedLabel || cleanedName || `${defaults.defaultStem}.${ext.toLowerCase()}`
  return { title, ext }
}
