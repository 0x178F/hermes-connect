import type { SessionLiveInfo } from '@/core/gateway/protocol'
import { zustandMMKVStorage } from './mmkvStorage'
import { settleMessages, type ChatMessageItem } from '@/store/transcript'

/**
 * Per-session transcript cache: 12-session in-memory LRU (live metadata and
 * image echoes) backed by 5 MMKV entries (settled last 80 rows each).
 */

const CACHE_KEY_PREFIX = 'mobile.transcript-cache-v1'
const INDEX_KEY = 'mobile.transcript-cache-v1.idx'
const MAX_CACHED_SESSIONS = 5
const MAX_HOT_SESSIONS = 12
const MAX_CACHED_MESSAGES = 80

interface TranscriptCacheEntry {
  savedAt: number
  title: string
  messages: ChatMessageItem[]
  /** Core's raw row count when this page was written. Hydrate compares it
   * with resume's message_count to detect changes from another client. */
  messageCount?: number
  /** Last measured wire character volume so big-but-few-row sessions keep
   * skipping full history pulls across app restarts. */
  transcriptBytesHint?: number | null
  olderMessagesCursor?: string | null
  contextTokens?: number
  isCronSession?: boolean
  sessionInfo?: SessionLiveInfo | null
}

interface TranscriptCacheMeta {
  olderMessagesCursor?: string | null
  contextTokens?: number
  isCronSession?: boolean
  sessionInfo?: SessionLiveInfo | null
  /** Defaults to true; pass false for hot-only writes (e.g. before a turn settles). */
  persistDisk?: boolean
}

const hotCache = new Map<string, TranscriptCacheEntry>()
let activeCacheScope = ''

export function setTranscriptCacheScope(
  serverPublicKey?: string | null,
  profile?: string | null,
): void {
  const pk = (serverPublicKey ?? '').trim()
  const prof = (profile ?? 'default').trim() || 'default'
  const nextScope = pk ? `${pk.slice(0, 16)}:${prof}` : ''
  if (nextScope !== activeCacheScope) {
    activeCacheScope = nextScope
    hotCache.clear()
  }
}

function scopedSessionId(sessionId: string): string {
  return activeCacheScope ? `${activeCacheScope}:${sessionId}` : sessionId
}

function setHotEntry(sessionId: string, entry: TranscriptCacheEntry): void {
  const key = scopedSessionId(sessionId)
  hotCache.delete(key)
  hotCache.set(key, entry)
  while (hotCache.size > MAX_HOT_SESSIONS) {
    const oldest = hotCache.keys().next().value
    if (oldest === undefined) break
    hotCache.delete(oldest)
  }
}

export function clearHotTranscriptCache(): void {
  hotCache.clear()
}

export function deleteSessionCache(sessionId: string): void {
  if (!sessionId || sessionId === 'idx') return
  const scoped = scopedSessionId(sessionId)
  hotCache.delete(scoped)
  try {
    zustandMMKVStorage.removeItem(sessionKey(scoped))
  } catch {}
  const order = readIndex()
  const filtered = order.filter((id) => id !== scoped && id !== 'idx')
  if (filtered.length !== order.length) {
    writeIndex(filtered)
  }
}

/** LRU order of cached storedIds, least-recently-saved first. */
interface TranscriptCacheIndex {
  order: string[]
}

function sessionKey(sessionId: string): string {
  return `${CACHE_KEY_PREFIX}.${sessionId}`
}

function readIndex(): string[] {
  try {
    const raw = zustandMMKVStorage.getItem(INDEX_KEY)
    if (typeof raw !== 'string' || !raw) return []
    const parsed = JSON.parse(raw) as TranscriptCacheIndex
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.order)) return []
    return parsed.order.filter((id): id is string => typeof id === 'string')
  } catch {
    return []
  }
}

function writeIndex(order: string[]): void {
  try {
    zustandMMKVStorage.setItem(INDEX_KEY, JSON.stringify({ order } satisfies TranscriptCacheIndex))
  } catch {}
}

function isValidEntry(value: unknown): value is TranscriptCacheEntry {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as TranscriptCacheEntry).title === 'string' &&
    typeof (value as TranscriptCacheEntry).savedAt === 'number' &&
    Array.isArray((value as TranscriptCacheEntry).messages) &&
    (value as TranscriptCacheEntry).messages.length > 0
  )
}

function readDiskEntry(sessionId: string): TranscriptCacheEntry | null {
  try {
    const raw = zustandMMKVStorage.getItem(sessionKey(scopedSessionId(sessionId)))
    if (typeof raw !== 'string' || !raw) return null
    const entry = JSON.parse(raw) as TranscriptCacheEntry
    if (!isValidEntry(entry)) return null
    return entry
  } catch {
    return null
  }
}

export function getTranscriptCache(sessionId: string): TranscriptCacheEntry | null {
  if (!sessionId) return null
  return readDiskEntry(sessionId)
}

export function getSessionCache(sessionId: string): TranscriptCacheEntry | null {
  if (!sessionId) return null
  const key = scopedSessionId(sessionId)
  const hot = hotCache.get(key) ?? null
  if (hot) {
    // putTranscriptCache is only written through putSessionCache, so an in-memory
    // hot hit is always at least as fresh as MMKV and avoids 3-4 synchronous
    // AES-256 decrypt + JSON.parse calls per session switch.
    hotCache.delete(key)
    hotCache.set(key, hot)
    return hot
  }
  const disk = getTranscriptCache(sessionId)
  if (disk) {
    setHotEntry(sessionId, disk)
  }
  return disk
}

export function putSessionCache(
  sessionId: string,
  title: string,
  messages: ChatMessageItem[],
  messageCount?: number,
  transcriptBytesHint?: number | null,
  meta?: TranscriptCacheMeta,
): void {
  if (!sessionId || sessionId === 'idx') return
  const settledAll = settleMessages(messages)
  if (settledAll.length === 0) {
    if (meta?.persistDisk !== false) {
      deleteSessionCache(sessionId)
    } else {
      hotCache.delete(scopedSessionId(sessionId))
    }
    return
  }
  setHotEntry(sessionId, {
    savedAt: Date.now(),
    title,
    messages: settledAll,
    ...(messageCount != null ? { messageCount } : {}),
    ...(transcriptBytesHint != null ? { transcriptBytesHint } : {}),
    ...(meta?.olderMessagesCursor !== undefined
      ? { olderMessagesCursor: meta.olderMessagesCursor }
      : {}),
    ...(meta?.contextTokens !== undefined
      ? { contextTokens: meta.contextTokens }
      : {}),
    ...(meta?.isCronSession !== undefined
      ? { isCronSession: meta.isCronSession }
      : {}),
    ...(meta?.sessionInfo !== undefined
      ? { sessionInfo: meta.sessionInfo }
      : {}),
  })
  if (meta?.persistDisk !== false) {
    putTranscriptCache(
      sessionId,
      title,
      settledAll,
      messageCount,
      transcriptBytesHint,
    )
  }
}

export function putTranscriptCache(
  sessionId: string,
  title: string,
  messages: ChatMessageItem[],
  messageCount?: number,
  transcriptBytesHint?: number | null,
): void {
  if (!sessionId || sessionId === 'idx') return
  const settled = settleMessages(
    messages.filter((m) => !m.streaming && !m.queued),
  )
    .slice(-MAX_CACHED_MESSAGES)
    .map((m) => ({ ...m, image: undefined, images: undefined, wireText: undefined }))
  if (settled.length === 0) {
    deleteSessionCache(sessionId)
    return
  }
  const scoped = scopedSessionId(sessionId)
  try {
    zustandMMKVStorage.setItem(
      sessionKey(scoped),
      JSON.stringify({
        savedAt: Date.now(),
        title,
        messages: settled,
        ...(messageCount != null ? { messageCount } : {}),
        ...(transcriptBytesHint != null ? { transcriptBytesHint } : {}),
      } satisfies TranscriptCacheEntry),
    )
  } catch {
    return
  }
  const order = readIndex().filter((id) => id !== scoped && id !== 'idx')
  order.push(scoped)
  const evicted = order.slice(0, Math.max(0, order.length - MAX_CACHED_SESSIONS))
  for (const id of evicted) {
    try {
      zustandMMKVStorage.removeItem(sessionKey(id))
    } catch {}
  }
  writeIndex(order.slice(evicted.length))
}

export function clearTranscriptCache(): void {
  hotCache.clear()
  for (const id of readIndex()) {
    try {
      zustandMMKVStorage.removeItem(sessionKey(id))
    } catch {}
  }
  try {
    zustandMMKVStorage.removeItem(INDEX_KEY)
  } catch {}
}
