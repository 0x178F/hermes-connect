import { Platform } from 'react-native'
import { Directory, File, Paths } from 'expo-file-system'
import { fetch } from 'expo/fetch'

import {
  extractGatewayPreviewFileName,
  fetchPreviewBytes,
  fetchSealedPreviewBytes,
  isGatewayOriginUrl,
  notifySealedPreviewFetched,
  PREVIEW_MEDIA_EXT_RE,
} from '@/core/gateway/preview'
import { useSettingsStore } from '@/store/useSettingsStore'

const MAX_PREVIEW_FILES = 40
const resolvedUriMemoryCache = new Map<string, string>()

function previewDir(): Directory | null {
  // Use NSCachesDirectory (excluded from iCloud/iTunes backups on iOS) rather
  // than Documents so E2E-decrypted media never leaks into cloud backups.
  if (!Paths.cache) return null
  return new Directory(Paths.cache, 'previews')
}

function safeExtension(source: string): string {
  const clean = source.split(/[?#]/, 1)[0] ?? ''
  const m = PREVIEW_MEDIA_EXT_RE.exec(clean)
  return m ? `.${m[1]!.toLowerCase()}` : ''
}

function cacheScopePrefix(serverPublicKey?: string | null, profile?: string | null): string {
  const pk = (serverPublicKey ?? '').trim()
  const prof = (profile ?? 'default').trim() || 'default'
  return `${pk}|${prof}`
}

function cacheKeyFor(
  uri: string,
  gatewayFileName?: string | null,
  scopeKey?: string,
): string {
  const basis = gatewayFileName
    ? `gw:${scopeKey ?? ''}:${gatewayFileName}`
    : uri
  let h = 0x811c9dc5
  for (let i = 0; i < basis.length; i++) {
    h ^= basis.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  const ext = safeExtension(gatewayFileName ?? uri)
  return `p_${(h >>> 0).toString(36)}_${basis.length}${ext}`
}

function rememberResolvedUri(key: string, localUri: string): string {
  resolvedUriMemoryCache.delete(key)
  resolvedUriMemoryCache.set(key, localUri)
  if (resolvedUriMemoryCache.size > MAX_PREVIEW_FILES) {
    const oldest = resolvedUriMemoryCache.keys().next().value
    if (oldest !== undefined) resolvedUriMemoryCache.delete(oldest)
  }
  return localUri
}

function prunePreviewDir(): void {
  try {
    const dir = previewDir()
    if (!dir || !dir.exists) return
    const files = dir
      .list()
      .filter((entry): entry is File => entry instanceof File)
    if (files.length <= MAX_PREVIEW_FILES) return
    const byOldest = [...files].sort(
      (a, b) => (a.lastModified ?? 0) - (b.lastModified ?? 0),
    )
    for (const file of byOldest.slice(0, files.length - MAX_PREVIEW_FILES)) {
      try {
        file.delete()
      } catch {}
      resolvedUriMemoryCache.delete(file.name)
    }
  } catch {}
}

/** Synchronous in-memory lookup so recycled cells render cached previews without a 0px flash. */
export function getCachedPreviewUri(
  uri: string,
  gatewayFileName?: string | null,
): string | undefined {
  const { serverPublicKey, profile } = useSettingsStore.getState()
  const scopeKey = cacheScopePrefix(serverPublicKey, profile)
  return resolvedUriMemoryCache.get(cacheKeyFor(uri, gatewayFileName, scopeKey))
}

export function evictCachedPreview(
  uri: string,
  gatewayUrl: string | null,
): void {
  const { serverPublicKey, profile } = useSettingsStore.getState()
  const scopeKey = cacheScopePrefix(serverPublicKey, profile)
  const gatewayFileName = extractGatewayPreviewFileName(uri, gatewayUrl)
  const key = cacheKeyFor(uri, gatewayFileName, scopeKey)
  resolvedUriMemoryCache.delete(key)
  try {
    const dir = previewDir()
    if (!dir) return
    const local = new File(dir, key)
    if (local.exists) local.delete()
  } catch {}
}

let previewCacheEpoch = 0

export function clearPreviewCache(): void {
  previewCacheEpoch += 1
  resolvedUriMemoryCache.clear()
  resolveInflight.clear()
  try {
    const dir = previewDir()
    if (!dir || !dir.exists) return
    for (const entry of dir.list()) {
      if (entry instanceof File) {
        try {
          entry.delete()
        } catch {}
      }
    }
  } catch {}
}

const resolveInflight = new Map<string, Promise<string | null>>()

export async function resolveCachedUri(
  uri: string,
  options?: { sealedOnly?: boolean },
): Promise<string | null> {
  if (
    Platform.OS === 'web' ||
    uri.startsWith('file:') ||
    uri.startsWith('data:') ||
    uri.startsWith('blob:')
  ) {
    return uri
  }
  const { gatewayUrl, serverPublicKey, profile } = useSettingsStore.getState()
  const scopeKey = cacheScopePrefix(serverPublicKey, profile)
  const gatewayFileName = extractGatewayPreviewFileName(uri, gatewayUrl)
  const key = cacheKeyFor(uri, gatewayFileName, scopeKey)
  const inflight = resolveInflight.get(key)
  if (inflight) return inflight
  const startEpoch = previewCacheEpoch

  const run = (async (): Promise<string | null> => {
    const mustSeal =
      options?.sealedOnly === true ||
      Boolean(gatewayFileName) ||
      isGatewayOriginUrl(uri, gatewayUrl)
    try {
      const dir = previewDir()
      if (!dir) return null
      if (!dir.exists) {
        dir.create({ intermediates: true, idempotent: true })
      }
      const local = new File(dir, key)
      if (local.exists && local.size > 0) {
        return previewCacheEpoch === startEpoch
          ? rememberResolvedUri(key, local.uri)
          : null
      }
      const bytes = mustSeal
        ? gatewayFileName
          ? await fetchSealedPreviewBytes(gatewayFileName)
          : null
        : await fetchPreviewBytes(uri, gatewayUrl, fetch)
      if (!bytes || bytes.byteLength === 0 || previewCacheEpoch !== startEpoch) {
        return null
      }
      await local.write(bytes)
      if (previewCacheEpoch !== startEpoch) {
        try {
          local.delete()
        } catch {}
        return null
      }
      if (local.size > 0) {
        prunePreviewDir()
        notifySealedPreviewFetched(gatewayFileName ?? key)
        return rememberResolvedUri(key, local.uri)
      }
      try {
        local.delete()
      } catch {}
    } catch {}
    return null
  })().finally(() => {
    if (resolveInflight.get(key) === run) {
      resolveInflight.delete(key)
    }
  })
  resolveInflight.set(key, run)
  return run
}
