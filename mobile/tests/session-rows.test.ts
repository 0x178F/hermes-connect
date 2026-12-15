import { describe, expect, it } from 'vitest'

import type { SessionListRow } from '@/core/gateway/protocol'
import {
  buildSessionSections,
  type CronJobRow,
  cronRunLabel,
  effectiveSessionActivitySec,
  normalizeSessionRows,
} from '@/core/gateway/sessionRows'

// Epoch seconds; the canonical gateway sends seconds, defensive ms handling
// must divide values past 1e12.
const S = (minutesAgo: number) => Math.floor(Date.now() / 1000) - minutesAgo * 60

const row = (over: Partial<SessionListRow> & { id: string }): SessionListRow => ({
  title: over.id,
  ...over,
} as SessionListRow)

describe('normalizeSessionRows', () => {
  it('maps canonical last_active_at onto last_active', () => {
    const [a] = normalizeSessionRows([
      row({ id: 'a', started_at: S(60), last_active_at: S(2) }),
    ])
    expect(a?.last_active).toBe(S(2))
  })

  it('keeps a legacy last_active over the canonical field', () => {
    const [a] = normalizeSessionRows([
      row({ id: 'a', started_at: S(60), last_active: S(30), last_active_at: S(50) }),
    ])
    expect(a?.last_active).toBe(S(30))
  })

  it('falls back to started_at when no activity field arrives', () => {
    const [a] = normalizeSessionRows([row({ id: 'a', started_at: S(15) })])
    expect(a?.last_active).toBe(S(15))
  })

  it('orders by effective activity, not the server order (started_at feed)', () => {
    // The canonical live feed arrives newest-started first; the daily-used
    // chat that started days ago must rise to the top.
    const out = normalizeSessionRows([
      row({ id: 'fresh-idle', started_at: S(600), last_active_at: S(595) }),
      row({ id: 'old-active', started_at: S(3 * 24 * 60), last_active_at: S(1) }),
      row({ id: 'yesterday', started_at: S(1500), last_active_at: S(1450) }),
    ])
    expect(out.map(r => r.id)).toEqual(['old-active', 'fresh-idle', 'yesterday'])
  })

  it('lets the live-touch clock outrank every stored field', () => {
    const out = normalizeSessionRows(
      [
        row({ id: 'a', started_at: S(60), last_active_at: S(59) }),
        row({ id: 'b', started_at: S(9999), last_active_at: S(9990) }),
      ],
      { b: S(0) },
    )
    expect(out[0]?.id).toBe('b')
  })

  it('does not mutate the input rows', () => {
    const input = [row({ id: 'a', started_at: S(10), last_active_at: S(5) })]
    normalizeSessionRows(input)
    expect(input[0]?.last_active).toBeUndefined()
  })
})

describe('effectiveSessionActivitySec', () => {
  it('takes the max of the row fields and both live-touch keys', () => {
    const sec = effectiveSessionActivitySec(
      row({ id: 'rt', resolved_id: 'stored', started_at: S(1000), last_active: S(500) }),
      { stored: S(3), rt: S(700) },
    )
    expect(sec).toBe(S(3))
  })

  it('divides millisecond timestamps into epoch seconds', () => {
    const sec = effectiveSessionActivitySec(
      row({ id: 'a', started_at: S(50) * 1000 }),
    )
    expect(sec).toBeGreaterThan(S(51))
    expect(sec).toBeLessThan(S(49))
  })

  it('returns 0 for an empty row', () => {
    expect(effectiveSessionActivitySec(row({ id: 'a' }))).toBe(0)
  })
})

describe('buildSessionSections', () => {
  // A cron run started `minutesAgo`; its title carries that start as the stamp. `activeMinutesAgo`
  // lets a run finish later than it started, the way a long report does.
  const cron = (
    id: string,
    title: string,
    minutesAgo: number,
    activeMinutesAgo = minutesAgo,
  ): SessionListRow =>
    row({
      id,
      title,
      source: 'cron',
      message_count: 2,
      started_at: S(minutesAgo),
      last_active_at: S(activeMinutesAgo),
    })
  const build = (listTab: 'chats' | 'cron', sessions: SessionListRow[], cronJob: string | null = null) =>
    buildSessionSections({
      sessions,
      searchResults: [],
      query: '',
      listTab,
      pinnedIds: new Set<string>(),
      lastActiveById: {},
      cronJob,
    })
  const reportIds = (section: { data: Array<SessionListRow | CronJobRow> }) =>
    (section.data as SessionListRow[]).map(r => r.id)
  // The feed arrives with the older job first and each job's runs oldest first. job-b's run finished late,
  // so ordering by activity instead of start would put that job on top.
  const runs = [
    cron('b-1', 'job-b · Dec 14 12:00', 30, 1),
    cron('a-1', 'job-a · Dec 14 10:00', 90),
    row({ id: 'chat', title: 'Chat', started_at: S(0), last_active_at: S(0) }),
    cron('a-2', 'job-a · Dec 14 12:30', 5),
  ]

  it('lists the cron jobs by their latest run, each with its run count', () => {
    const out = build('cron', runs)
    expect(out.cronCount).toBe(3)
    expect(out.openCronJob).toBeNull()
    expect(out.sections).toEqual([
      {
        kind: 'cron-jobs',
        data: [
          { kind: 'job', job: 'job-a', count: 2 },
          { kind: 'job', job: 'job-b', count: 1 },
        ],
      },
    ])
  })

  it("lists one job's runs, newest start first, while that job is open", () => {
    const out = build('cron', runs, 'job-a')
    expect(out.openCronJob).toBe('job-a')
    expect(out.sections).toEqual([
      { kind: 'cron-job', data: [expect.objectContaining({ id: 'a-2' }), expect.objectContaining({ id: 'a-1' })] },
    ])
  })

  it("orders a job's runs by the start stamped in their title, not by when they finished", () => {
    const late = cron('late', 'job-a · Dec 14 10:00', 90, 1)
    const fresh = cron('fresh', 'job-a · Dec 14 12:30', 5)
    const out = build('cron', [late, fresh], 'job-a')
    expect(reportIds(out.sections[0]!)).toEqual(['fresh', 'late'])
  })

  it('returns to the job list when the open job has no runs left', () => {
    const out = build('cron', runs, 'job-gone')
    expect(out.openCronJob).toBeNull()
    expect(out.sections[0]).toMatchObject({ kind: 'cron-jobs' })
  })

  it('keeps a title whole when the text after the separator is not a scheduler stamp', () => {
    // Two non-letters inside the Latin-1 letter block, × and ÷, must not pass as a month name either.
    const out = build('cron', [
      cron('p', 'Backup · Production', 6),
      cron('s', 'Backup · Staging', 5),
      cron('x', 'Backup · Dec 32 25:70', 4),
      cron('y', 'Backup · !!! 00 99:99', 3),
      cron('m', 'Backup · × 14 16:59', 2),
      cron('d', 'Backup · ÷ 14 16:59', 1),
    ])
    expect(out.sections).toEqual([
      {
        kind: 'cron-jobs',
        data: [
          { kind: 'job', job: 'Backup · ÷ 14 16:59', count: 1 },
          { kind: 'job', job: 'Backup · × 14 16:59', count: 1 },
          { kind: 'job', job: 'Backup · !!! 00 99:99', count: 1 },
          { kind: 'job', job: 'Backup · Dec 32 25:70', count: 1 },
          { kind: 'job', job: 'Backup · Staging', count: 1 },
          { kind: 'job', job: 'Backup · Production', count: 1 },
        ],
      },
    ])
  })

  it('splits the stamp in any month name', () => {
    const out = build('cron', [cron('tr', 'yedek · Şub 05 09:04', 1), cron('plain', 'Ad hoc report', 2)])
    expect(out.sections).toEqual([
      {
        kind: 'cron-jobs',
        data: [
          { kind: 'job', job: 'yedek', count: 1 },
          { kind: 'job', job: 'Ad hoc report', count: 1 },
        ],
      },
    ])
  })

  it('has nothing to show when there are no reports', () => {
    expect(build('cron', []).sections).toEqual([])
  })

  it('keeps the chats tab on time buckets without cron rows', () => {
    const out = build('chats', [cron('a-1', 'job-a · Dec 14 10:00', 1), row({ id: 'chat', title: 'Chat', last_active_at: S(0) })])
    expect(out.cronCount).toBe(1)
    expect(out.openCronJob).toBeNull()
    expect(out.sections).toEqual([{ kind: 'time', key: 'today', data: [expect.objectContaining({ id: 'chat' })] }])
  })
})

describe('cronRunLabel', () => {
  it('keeps only the scheduler stamp of a run title', () => {
    expect(cronRunLabel('job-a · Dec 14 16:59')).toBe('Dec 14 16:59')
  })

  it('asks for no row label override when the title has no stamp or is missing', () => {
    expect(cronRunLabel('Ad hoc report')).toBeUndefined()
    expect(cronRunLabel('Backup · Production')).toBeUndefined()
    expect(cronRunLabel('Backup · Dec 32 25:70')).toBeUndefined()
    expect(cronRunLabel(undefined)).toBeUndefined()
  })
})
