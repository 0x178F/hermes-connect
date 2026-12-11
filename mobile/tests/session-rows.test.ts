import { describe, expect, it } from 'vitest'

import type { SessionListRow } from '@/core/gateway/protocol'
import {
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
