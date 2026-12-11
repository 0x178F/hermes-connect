import { getSessionTimeBucket } from '@/core/utils'
import type { SessionListRow } from './protocol'

export type SessionSectionKey =
  | 'pinned'
  | 'today'
  | 'yesterday'
  | 'prev7Days'
  | 'older'

interface SessionSectionGroup {
  key: SessionSectionKey
  data: SessionListRow[]
}

const toEpochSec = (val: number | string | null | undefined): number => {
  if (!val) return 0
  if (typeof val === 'number') return val > 1e12 ? val / 1000 : val
  const parsed = Date.parse(val)
  return Number.isNaN(parsed) ? 0 : parsed / 1000
}

/** Effective recency of a list row: its own fields plus the client's live-touch clock. */
export function effectiveSessionActivitySec(
  row: SessionListRow,
  lastActiveById: Record<string, number> = {},
): number {
  return Math.max(
    toEpochSec(row.last_active),
    toEpochSec(row.last_active_at),
    toEpochSec(row.started_at),
    lastActiveById[row.id] ?? 0,
    row.resolved_id ? (lastActiveById[row.resolved_id] ?? 0) : 0,
  )
}

/**
 * Normalize and order `session.list` rows for the sectioned chats list.
 *
 * The canonical gateway's picker rows carry the activity as `last_active_at`
 * and its live feed is ordered by `started_at`; the legacy serve leg orders by
 * effective activity but sends no activity field at all. Whatever served the
 * page, the app reads one field (`last_active`) and sees one order: newest
 * effective activity first.
 */
export function normalizeSessionRows(
  rows: SessionListRow[],
  lastActiveById: Record<string, number> = {},
): SessionListRow[] {
  return rows
    .map(row => ({
      ...row,
      last_active: row.last_active ?? row.last_active_at ?? row.started_at ?? 0,
    }))
    .sort(
      (a, b) =>
        effectiveSessionActivitySec(b, lastActiveById) -
        effectiveSessionActivitySec(a, lastActiveById),
    )
}

export function mergeSessionRows(preferred: SessionListRow[], additional: SessionListRow[]): SessionListRow[] {
  const seen = new Set<string>()
  return [...preferred, ...additional].filter(row => {
    const id = row.resolved_id ?? row.id
    const duplicate = seen.has(row.id) || seen.has(id)
    seen.add(row.id)
    seen.add(id)
    return !duplicate
  })
}

export function buildSessionSections(args: {
  sessions: SessionListRow[]
  searchResults: SessionListRow[]
  query: string
  listTab: 'chats' | 'cron'
  pinnedIds: ReadonlySet<string>
  lastActiveById: Record<string, number>
}): { cronCount: number; sections: SessionSectionGroup[] } {
  const q = args.query.toLowerCase()
  const matchesSearch = (s: SessionListRow) =>
    (s.title ?? '').toLowerCase().includes(q) ||
    (s.preview ?? '').toLowerCase().includes(q)

  const rows = q ? args.sessions.filter(matchesSearch) : args.sessions
  if (q) {
    // The gateway can match stored IDs that don't appear in title or preview.
    const seen = new Set(rows.flatMap(row => [row.id, row.resolved_id ?? row.id]))
    for (const row of args.searchResults) {
      if (seen.has(row.id) || seen.has(row.resolved_id ?? row.id)) continue
      rows.push(row)
      seen.add(row.id)
      if (row.resolved_id) seen.add(row.resolved_id)
    }
  }

  const chats = rows.filter(s => s.source !== 'cron')
  const crons = rows.filter(
    s =>
      s.source === 'cron' &&
      Boolean(s.title && s.title.trim()) &&
      (s.message_count ?? s.live_message_count ?? 0) >= 2,
  )
  const sourceRows = args.listTab === 'chats' ? chats : crons

  const buckets: Record<SessionSectionKey, SessionListRow[]> = {
    pinned: [],
    today: [],
    yesterday: [],
    prev7Days: [],
    older: [],
  }

  for (const row of sourceRows) {
    if (!row) continue
    if (
      args.listTab === 'chats' &&
      (args.pinnedIds.has(row.id) ||
        (row.resolved_id != null && args.pinnedIds.has(row.resolved_id)))
    ) {
      buckets.pinned.push(row)
      continue
    }
    const bucket = getSessionTimeBucket(
      effectiveSessionActivitySec(row, args.lastActiveById),
    )
    if (bucket === 'today') buckets.today.push(row)
    else if (bucket === 'yesterday') buckets.yesterday.push(row)
    else if (bucket === 'prev7Days') buckets.prev7Days.push(row)
    else buckets.older.push(row)
  }

  const order: SessionSectionKey[] = [
    'pinned',
    'today',
    'yesterday',
    'prev7Days',
    'older',
  ]
  return {
    cronCount: crons.length,
    sections: order
      .filter(key => buckets[key].length > 0)
      .map(key => ({ key, data: buckets[key] })),
  }
}
