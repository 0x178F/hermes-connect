// Shared small utilities: wire request ids, session time bucketing.

/**
 * Client-minted id for every wire request that carries one (submission_id,
 * mutate request_id). Idempotent across retries: the caller keeps the value
 * it got, not a fresh one per attempt.
 */
export function newRequestId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

type TimeBucket = 'today' | 'yesterday' | 'prev7Days' | 'older'

export function getSessionTimeBucket(
  timestampSecondsOrMs?: number | string | null,
): TimeBucket {
  if (!timestampSecondsOrMs) return 'today'

  let ms: number
  if (typeof timestampSecondsOrMs === 'string') {
    const parsed = Date.parse(timestampSecondsOrMs)
    if (Number.isNaN(parsed)) return 'older'
    ms = parsed
  } else {
    ms = timestampSecondsOrMs < 1e12 ? timestampSecondsOrMs * 1000 : timestampSecondsOrMs
  }

  const now = new Date()
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime()
  const startOfYesterday = startOfToday - 86_400_000
  const startOf7DaysAgo = startOfToday - 7 * 86_400_000

  if (ms >= startOfToday) return 'today'
  if (ms >= startOfYesterday) return 'yesterday'
  if (ms >= startOf7DaysAgo) return 'prev7Days'
  return 'older'
}
