import { getSessionTimeBucket } from '@/core/utils'
import type { SessionListRow } from './protocol'

export type SessionSectionKey =
  | 'pinned'
  | 'today'
  | 'yesterday'
  | 'prev7Days'
  | 'older'

/** One line of the Cron tab's job list: the job and how many of its reports are listed. */
export type CronJobRow = { kind: 'job'; job: string; count: number }

/** Chats split into time buckets; the Cron tab shows the jobs, or one job's runs. */
type SessionSectionGroup =
  | { kind: 'time'; key: SessionSectionKey; data: SessionListRow[] }
  | { kind: 'cron-jobs'; data: CronJobRow[] }
  | { kind: 'cron-job'; data: SessionListRow[] }

// The scheduler titles a run `<job> · <Mon DD HH:MM>` under the C locale: a month abbreviation (Latin
// letters, so a Turkish name passes too), a real day and a real clock time. Anything else is not a stamp.
// The letter block skips × and ÷, which sit between the Latin-1 letters but are not letters.
const RUN_STAMP_SEPARATOR = ' · '
const RUN_STAMP = /^[A-Za-zÀ-ÖØ-öø-ÿĀ-ſ]{1,4} (0[1-9]|[12]\d|3[01]) (0\d|1\d|2[0-3]):[0-5]\d$/

/** Where the run stamp starts in a run title, or -1 when the title does not end in a stamp. */
function runStampIndex(title: string): number {
  const cut = title.lastIndexOf(RUN_STAMP_SEPARATOR)
  return cut > 0 && RUN_STAMP.test(title.slice(cut + RUN_STAMP_SEPARATOR.length)) ? cut : -1
}

/** Job a cron run belongs to: the title before its run stamp, or the whole title. */
function cronJobName(title = ''): string {
  const cut = runStampIndex(title)
  return cut < 0 ? title : title.slice(0, cut)
}

/** What a run shows under its job header: its stamp, or nothing when the title has none. */
export function cronRunLabel(title = ''): string | undefined {
  const cut = runStampIndex(title)
  return cut < 0 ? undefined : title.slice(cut + RUN_STAMP_SEPARATOR.length)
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
        effectiveSessionActivitySec(b, lastActiveById) - effectiveSessionActivitySec(a, lastActiveById),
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

/** When a cron run started, which is also the stamp in its title; its effective activity when the start is unknown. */
function cronRunTimeSec(row: SessionListRow, lastActiveById: Record<string, number>): number {
  return toEpochSec(row.started_at) || effectiveSessionActivitySec(row, lastActiveById)
}

/** The cron jobs among the runs, latest run first and each job's runs newest first. */
function groupCronRuns(
  runs: SessionListRow[],
  lastActiveById: Record<string, number>,
): { job: string; runs: SessionListRow[] }[] {
  const byJob = new Map<string, SessionListRow[]>()
  for (const row of runs) {
    const job = cronJobName(row.title)
    const siblings = byJob.get(job)
    if (siblings) siblings.push(row)
    else byJob.set(job, [row])
  }
  const newestRunFirst = (a: SessionListRow, b: SessionListRow) =>
    cronRunTimeSec(b, lastActiveById) - cronRunTimeSec(a, lastActiveById)
  return [...byJob]
    .map(([job, jobRuns]) => {
      jobRuns.sort(newestRunFirst)
      return { job, runs: jobRuns }
    })
    .sort((a, b) => newestRunFirst(a.runs[0]!, b.runs[0]!))
}

export function buildSessionSections(args: {
  sessions: SessionListRow[]
  searchResults: SessionListRow[]
  query: string
  listTab: 'chats' | 'cron'
  pinnedIds: ReadonlySet<string>
  lastActiveById: Record<string, number>
  /** The cron job whose reports the Cron tab lists; without one it lists the jobs. */
  cronJob?: string | null
}): {
  cronCount: number
  sections: SessionSectionGroup[]
  /** The job whose reports are listed; null when the tab shows the jobs. */
  openCronJob: string | null
} {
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

  const crons = rows.filter(
    s =>
      s.source === 'cron' &&
      Boolean(s.title && s.title.trim()) &&
      (s.message_count ?? s.live_message_count ?? 0) >= 2,
  )
  if (args.listTab === 'cron') {
    const groups = groupCronRuns(crons, args.lastActiveById)
    const open = args.cronJob ? groups.find(group => group.job === args.cronJob) : undefined
    return {
      cronCount: crons.length,
      openCronJob: open?.job ?? null,
      sections: open
        ? [{ kind: 'cron-job', data: open.runs }]
        : groups.length
          ? [
              {
                kind: 'cron-jobs',
                data: groups.map(({ job, runs }) => ({ kind: 'job' as const, job, count: runs.length })),
              },
            ]
          : [],
    }
  }
  const chats = rows.filter(s => s.source !== 'cron')

  const buckets: Record<SessionSectionKey, SessionListRow[]> = {
    pinned: [],
    today: [],
    yesterday: [],
    prev7Days: [],
    older: [],
  }

  for (const row of chats) {
    if (!row) continue
    if (
      args.pinnedIds.has(row.id) ||
      (row.resolved_id != null && args.pinnedIds.has(row.resolved_id))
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
    openCronJob: null,
    sections: order
      .filter(key => buckets[key].length > 0)
      .map(key => ({ kind: 'time' as const, key, data: buckets[key] })),
  }
}
