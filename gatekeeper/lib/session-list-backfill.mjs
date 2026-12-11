import fs from 'node:fs'
import path from 'node:path'

import { resolveProfileHome } from './state.mjs'

let DatabaseSync = null
try {
  ;({ DatabaseSync } = await import('node:sqlite'))
} catch {
  DatabaseSync = null
}

const MAX_PENDING_LIST_REQUESTS = 64
const MAX_BACKFILL_ROWS = 50
const MAX_SQL_FILTER_SCAN = 200
const PREVIEW_MAX_CHARS = 200

const BASE_CANDIDATES_SELECT = `
  SELECT
    COALESCE(NULLIF(s.chat_id, ''), s.id) AS owner_id,
    s.id,
    s.source,
    s.title,
    s.model,
    s.started_at,
    s.last_activity_at,
    s.message_count,
    s.cwd,
    s.git_branch,
    s.git_repo_root,
    s.pinned,
    (SELECT MAX(m.timestamp) FROM messages m WHERE m.session_id = s.id) AS max_msg_ts,
    (
      SELECT SUBSTR(m.content, 1, 512)
      FROM messages m
      WHERE m.session_id = s.id
        AND m.role = 'user'
        AND m.content IS NOT NULL
        AND m.content != ''
      ORDER BY m.id ASC
      LIMIT 1
    ) AS preview
  FROM sessions s
  WHERE s.ended_at IS NULL
    AND COALESCE(s.archived, 0) = 0
    AND (? = 1 OR COALESCE(s.hidden, 0) = 0)
    AND COALESCE(s.source, '') NOT IN ('subagent', 'oneshot', 'tool', 'kanban', 'cron')
    AND EXISTS (
      SELECT 1
      FROM state_meta sm
      WHERE sm.key = 'gateway.local_policy.v1:' || COALESCE(NULLIF(s.chat_id, ''), s.id)
    )
`

export function resolveProfileStateDbPath({ statePath, profile = 'default' }) {
  if (!statePath || typeof statePath !== 'string') return null
  const prof = resolveProfileHome({ statePath, profile })
  if (!prof) return null
  const dbPath = path.join(prof.dir, 'state.db')
  try {
    const lst = fs.lstatSync(dbPath)
    if (!lst.isFile() || lst.isSymbolicLink()) return null
    const realBase = fs.realpathSync(prof.baseDir)
    const realDb = fs.realpathSync(dbPath)
    if (!realDb.startsWith(realBase + path.sep)) return null
    return realDb
  } catch {
    return null
  }
}

function cleanPreview(raw) {
  if (typeof raw !== 'string') return null
  const compact = raw.replace(/\s+/g, ' ').trim()
  return compact ? compact.slice(0, PREVIEW_MAX_CHARS) : null
}

function rowLastActive(row) {
  const best = Math.max(
    Number(row.last_activity_at) || 0,
    Number(row.max_msg_ts) || 0,
    Number(row.started_at) || 0,
  )
  return best > 0 ? best : null
}

function matchesQuery(row, queryTokens) {
  if (!queryTokens.length) return true
  const haystack = `${String(row.title ?? '')} ${String(row.preview ?? '')} ${String(row.owner_id ?? '')}`.toLowerCase()
  return queryTokens.every(token => haystack.includes(token))
}

/**
 * Read canonical local sessions that are still open (`ended_at IS NULL`) from
 * the pinned profile's SQLite store. Canonical gateway's idle retirement drops
 * unviewed sessions from memory without stamping `ended_at`, leaving them
 * absent from both `live` and `stored` session.list responses.
 */
function readOpenCanonicalSessions(
  dbPath,
  { includeHidden = false, workspace = null, query = null, picker = true, limit = null } = {},
) {
  if (!dbPath || !DatabaseSync) return []
  const maxItems =
    Number.isInteger(limit) && limit > 0
      ? Math.min(limit, MAX_BACKFILL_ROWS)
      : MAX_BACKFILL_ROWS
  const trimmedQuery =
    typeof query === 'string' ? query.trim().slice(0, 256).toLowerCase() : ''
  const boundedWorkspace =
    typeof workspace === 'string' && workspace.trim()
      ? workspace.trim().slice(0, 512)
      : null
  const queryTokens = trimmedQuery
    ? trimmedQuery.split(/\s+/).filter(Boolean).slice(0, 8)
    : []

  const params = [includeHidden ? 1 : 0]
  let workspaceClause = ''
  if (boundedWorkspace) {
    workspaceClause =
      " AND (COALESCE(NULLIF(s.git_repo_root, ''), NULLIF(s.cwd, ''), '') = ? OR s.cwd = ?)"
    params.push(boundedWorkspace, boundedWorkspace)
  }

  let queryClause = ''
  if (queryTokens.length > 0) {
    const parts = queryTokens.map(
      () =>
        "INSTR(LOWER(COALESCE(title, '') || ' ' || COALESCE(preview, '') || ' ' || COALESCE(owner_id, '')), ?) > 0",
    )
    queryClause = ` WHERE ${parts.join(' AND ')}`
    params.push(...queryTokens)
  }

  const sqlLimit = queryTokens.length > 0 ? Math.max(maxItems, MAX_SQL_FILTER_SCAN) : maxItems
  params.push(sqlLimit)

  const sql = `
    WITH candidates AS (
      ${BASE_CANDIDATES_SELECT}
      ${workspaceClause}
    )
    SELECT * FROM candidates
    ${queryClause}
    ORDER BY COALESCE(last_activity_at, started_at) DESC
    LIMIT ?
  `

  let db
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      db.exec('PRAGMA busy_timeout = 250')
    } catch {}
    const rawRows = db.prepare(sql).all(...params)
    const out = []
    for (const row of rawRows) {
      const ownerId = String(row.owner_id || row.id || '')
      if (!ownerId) continue
      const preview = cleanPreview(row.preview)
      if (queryTokens.length > 0 && !matchesQuery({ ...row, preview, owner_id: ownerId }, queryTokens)) {
        continue
      }
      const lastActive = rowLastActive(row)
      const item = {
        id: ownerId,
        session_id: ownerId,
        resolved_id: ownerId,
        title: row.title || '',
        source: row.source || 'local',
        started_at: row.started_at ?? null,
        message_count: row.message_count ?? 0,
        model: row.model ?? null,
        running: false,
      }
      if (picker) {
        item.preview = preview
        item.cwd = row.cwd || null
        item.workspace = row.git_repo_root || row.cwd || null
        item.git_branch = row.git_branch || null
        item.last_active_at = lastActive
        item.pinned = Boolean(row.pinned)
      }
      out.push(item)
      if (out.length >= maxItems) break
    }
    return out
  } catch {
    return []
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

export function createSessionListBackfill({ statePath, getProfile, getUpstreamLeg }) {
  const pending = new Map()

  return {
    trackRequest(plain) {
      if (!plain || plain.method !== 'session.list' || plain.id == null) return
      if (getUpstreamLeg?.() === 'serve') return
      const params = plain.params && typeof plain.params === 'object' ? plain.params : {}
      // Title-as-identity lookups and paginated pages 2+ pass through untouched.
      if ('title' in params || params.cursor) return
      const key = String(plain.id)
      if (pending.size >= MAX_PENDING_LIST_REQUESTS && !pending.has(key)) {
        pending.delete(pending.keys().next().value)
      }
      const rawLimit = Number(params.limit)
      pending.set(key, {
        query: typeof params.query === 'string' && params.query.trim() ? params.query : null,
        includeHidden: Boolean(params.include_hidden),
        workspace: typeof params.workspace === 'string' && params.workspace ? params.workspace : null,
        picker: Boolean(params.picker),
        limit: Number.isInteger(rawLimit) && rawLimit > 0 ? rawLimit : null,
      })
    },

    backfillResponse(obj) {
      if (!obj || obj.id == null) return obj
      const key = String(obj.id)
      const req = pending.get(key)
      if (!req) return obj
      pending.delete(key)
      if (getUpstreamLeg?.() === 'serve') return obj
      const result = obj.result
      if (!result || !Array.isArray(result.sessions)) return obj
      if (result.scope !== 'live' && result.scope !== 'stored') return obj

      const profile = getProfile?.() || 'default'
      const dbPath = resolveProfileStateDbPath({ statePath, profile })
      if (!dbPath) return obj

      const candidates = readOpenCanonicalSessions(dbPath, req)
      if (candidates.length === 0) return obj

      const seen = new Set()
      for (const s of result.sessions) {
        if (!s || typeof s !== 'object') continue
        if (s.id) seen.add(s.id)
        if (s.session_id) seen.add(s.session_id)
        if (s.resolved_id) seen.add(s.resolved_id)
      }
      const missing = candidates.filter(c => !seen.has(c.id))
      if (missing.length === 0) return obj

      const combined = [...result.sessions, ...missing]
      const pageLimit =
        req.limit ??
        (Number.isInteger(result.limit) && result.limit > 0 ? result.limit : null)
      let sessions = combined
      let hasMore = result.has_more
      if (pageLimit !== null && combined.length > pageLimit) {
        sessions = combined.slice(0, pageLimit)
        hasMore = true
      }

      return {
        ...obj,
        result: {
          ...result,
          sessions,
          ...(hasMore !== undefined ? { has_more: hasMore } : {}),
        },
      }
    },
  }
}
