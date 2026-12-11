import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { createOneTimeClaimServer } from '../lib/server.mjs'
import {
  createSessionListBackfill,
  resolveProfileStateDbPath,
} from '../lib/session-list-backfill.mjs'
import {
  connectSealedWsClient,
  openWatchSseClient,
  seedPairState,
  startMockWsUpstream,
} from './mock-gateway.mjs'

function makeTempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gk-session-backfill-'))
}

function seedStateDb(dbPath, sessions) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      source TEXT,
      chat_id TEXT,
      title TEXT,
      model TEXT,
      started_at REAL,
      ended_at REAL,
      last_activity_at REAL,
      message_count INTEGER,
      cwd TEXT,
      git_branch TEXT,
      git_repo_root TEXT,
      archived INTEGER DEFAULT 0,
      hidden INTEGER DEFAULT 0,
      pinned INTEGER DEFAULT 0
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT,
      role TEXT,
      content TEXT,
      timestamp REAL
    );
    CREATE TABLE state_meta (
      key TEXT PRIMARY KEY,
      value TEXT
    );
  `)
  const insertSession = db.prepare(`
    INSERT INTO sessions (id, source, chat_id, title, model, started_at, ended_at, last_activity_at, message_count, cwd, git_branch, git_repo_root, archived, hidden, pinned)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const insertMsg = db.prepare(`
    INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)
  `)
  const insertMeta = db.prepare(`
    INSERT INTO state_meta (key, value) VALUES (?, ?)
  `)
  for (const s of sessions) {
    insertSession.run(
      s.id,
      s.source ?? 'local',
      s.chat_id ?? s.id,
      s.title ?? null,
      s.model ?? 'test-model',
      s.started_at ?? 1700000000,
      s.ended_at ?? null,
      s.last_activity_at ?? s.started_at ?? 1700000000,
      s.message_count ?? 10,
      s.cwd ?? '/tmp/ws',
      s.git_branch ?? 'main',
      s.git_repo_root ?? '/tmp/ws',
      s.archived ?? 0,
      s.hidden ?? 0,
      s.pinned ?? 0,
    )
    if (s.preview) {
      insertMsg.run(s.id, 'user', s.preview, s.last_msg_ts ?? s.last_activity_at ?? 1700000000)
    }
    if (s.canonical !== false) {
      const owner = s.chat_id || s.id
      insertMeta.run(`gateway.local_policy.v1:${owner}`, JSON.stringify({ current_target: s.id }))
    }
  }
  db.close()
}

describe('gatekeeper session.list open-retired backfill', () => {
  test('backfills retired open canonical sessions into live, stored page 1, and query search over real sealed WS', async () => {
    const home = makeTempHome()
    const statePath = path.join(home, 'mobile-pair.json')
    const activeToken = 'tok_master_backfill_1'
    const creds = seedPairState(statePath, { activeToken, profile: 'default' })

    seedStateDb(path.join(home, 'state.db'), [
      {
        id: 'local-session-retired',
        title: 'Retired Session 1',
        preview: 'sample search token',
        started_at: 1700000100,
        last_activity_at: 1700000200,
        last_msg_ts: 1700000250,
        ended_at: null,
        message_count: 42,
      },
      {
        id: 'local-already-live',
        title: 'Active Running Chat',
        preview: 'already in live feed',
        started_at: 1700000300,
        last_activity_at: 1700000320,
        ended_at: null,
        message_count: 12,
      },
      {
        id: 'local-archived-open',
        title: 'Archived Open Chat',
        ended_at: null,
        archived: 1,
      },
      {
        id: 'local-hidden-open',
        title: 'Hidden Open Chat',
        ended_at: null,
        hidden: 1,
      },
      {
        id: 'local-cron-open',
        source: 'cron',
        title: null,
        ended_at: null,
        message_count: 0,
      },
      {
        id: 'legacy_tg_001',
        source: 'telegram',
        title: 'Legacy Telegram Chat',
        ended_at: null,
        canonical: false,
      },
      {
        id: 'local-ended-stored',
        title: 'Normal Ended Chat',
        ended_at: 1700000050,
      },
    ])

    const gateway = await startMockWsUpstream(
      rpc => {
        if (rpc.method !== 'session.list') return { jsonrpc: '2.0', id: rpc.id, result: {} }
        const p = rpc.params || {}
        if (p.title) {
          return { jsonrpc: '2.0', id: rpc.id, result: { sessions: [], scope: 'stored' } }
        }
        if (p.scope === 'stored') {
          if (p.cursor) {
            return {
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                scope: 'stored',
                sessions: [{ id: 'local-ended-stored', title: 'Normal Ended Chat', source: 'local', last_active_at: 1700000050 }],
                next_cursor: null,
              },
            }
          }
          if (p.query) {
            return { jsonrpc: '2.0', id: rpc.id, result: { scope: 'stored', sessions: [] } }
          }
          return {
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              scope: 'stored',
              sessions: [{ id: 'local-ended-stored', title: 'Normal Ended Chat', source: 'local', last_active_at: 1700000050 }],
              next_cursor: 'page-2',
            },
          }
        }
        // Live scope: gateway omits local-session-retired because it retired without ended_at.
        return {
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            scope: 'live',
            sessions: [
              {
                id: 'local-already-live',
                session_id: 'local-already-live',
                title: 'Active Running Chat',
                source: 'local',
                running: true,
                last_active_at: 1700000320,
              },
            ],
          },
        }
      },
      { subprotocol: 'hermes-gateway-v1' },
    )

    const claim = await createOneTimeClaimServer({
      activeToken,
      listenHost: '127.0.0.1',
      listenPort: 0,
      statePath,
      gatewayUpstream: {
        apiOrigin: { host: '127.0.0.1', port: gateway.port },
        mintInteractive: async () => ({ ticket: 'tk-test' }),
      },
    })

    let client
    try {
      client = await connectSealedWsClient({ claimPort: claim.claimPort, ...creds })

      const liveRes = await client.call('session.list', { profile: 'default', picker: true, limit: 100 })
      const liveIds = liveRes.result.sessions.map(s => s.id)
      expect(liveIds).toContain('local-session-retired')
      expect(liveIds).toContain('local-already-live')
      expect(liveIds).toHaveLength(2)
      const retiredRow = liveRes.result.sessions.find(s => s.id === 'local-session-retired')
      expect(retiredRow.title).toBe('Retired Session 1')
      expect(retiredRow.preview).toBe('sample search token')
      expect(retiredRow.last_active_at).toBe(1700000250)
      expect(retiredRow.running).toBe(false)
      expect(liveRes.result.sessions.find(s => s.id === 'local-already-live').running).toBe(true)

      const storedP1 = await client.call('session.list', { profile: 'default', picker: true, scope: 'stored', limit: 60 })
      const p1Ids = storedP1.result.sessions.map(s => s.id)
      expect(p1Ids).toContain('local-session-retired')
      expect(p1Ids).toContain('local-already-live')
      expect(p1Ids).toContain('local-ended-stored')
      expect(p1Ids).toHaveLength(3)

      const storedP2 = await client.call('session.list', { profile: 'default', picker: true, scope: 'stored', cursor: 'page-2', limit: 60 })
      expect(storedP2.result.sessions.map(s => s.id)).toEqual(['local-ended-stored'])

      const searchRes = await client.call('session.list', { profile: 'default', picker: true, scope: 'stored', query: 'search token', limit: 200 })
      expect(searchRes.result.sessions.map(s => s.id)).toEqual(['local-session-retired'])

      const titleRes = await client.call('session.list', { profile: 'default', title: 'Sample Session' })
      expect(titleRes.result.sessions).toEqual([])
    } finally {
      client?.close()
      await claim.close()
      await gateway.close()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  test('enforces profile isolation: named profile reads only its own state.db, never default', async () => {
    const home = makeTempHome()
    const statePath = path.join(home, 'mobile-pair.json')
    const activeToken = 'tok_master_backfill_2'
    const creds = seedPairState(statePath, { activeToken, profile: 'work' })

    seedStateDb(path.join(home, 'state.db'), [
      { id: 'local-default-secret', title: 'Default Private Chat', ended_at: null },
    ])
    seedStateDb(path.join(home, 'profiles', 'work', 'state.db'), [
      { id: 'local-work-open', title: 'Work Open Chat', ended_at: null },
    ])

    const gateway = await startMockWsUpstream(
      rpc => ({
        jsonrpc: '2.0',
        id: rpc.id,
        result: { scope: rpc.params?.scope || 'live', sessions: [] },
      }),
      { subprotocol: 'hermes-gateway-v1' },
    )
    const claim = await createOneTimeClaimServer({
      activeToken,
      listenHost: '127.0.0.1',
      listenPort: 0,
      statePath,
      gatewayUpstream: {
        apiOrigin: { host: '127.0.0.1', port: gateway.port },
        mintInteractive: async () => ({ ticket: 'tk-work' }),
      },
    })

    let client
    try {
      client = await connectSealedWsClient({ claimPort: claim.claimPort, ...creds })
      const res = await client.call('session.list', { profile: 'work', picker: true, limit: 100 })
      expect(res.result.sessions.map(s => s.id)).toEqual(['local-work-open'])
    } finally {
      client?.close()
      await claim.close()
      await gateway.close()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  test('backfills retired open sessions on the Watch SSE transport (/api/watch/stream)', async () => {
    const home = makeTempHome()
    const statePath = path.join(home, 'mobile-pair.json')
    const activeToken = 'tok_master_backfill_watch'
    const creds = seedPairState(statePath, { activeToken, profile: 'default' })

    seedStateDb(path.join(home, 'state.db'), [
      {
        id: 'local-watch-retired',
        title: 'Watch Retired Session',
        preview: 'sample preview',
        started_at: 1700000100,
        last_activity_at: 1700000250,
        ended_at: null,
      },
    ])

    const gateway = await startMockWsUpstream(
      rpc => ({
        jsonrpc: '2.0',
        id: rpc.id,
        result: { scope: 'stored', sessions: [] },
      }),
      { subprotocol: 'hermes-gateway-v1' },
    )
    const claim = await createOneTimeClaimServer({
      activeToken,
      listenHost: '127.0.0.1',
      listenPort: 0,
      statePath,
      gatewayUpstream: {
        apiOrigin: { host: '127.0.0.1', port: gateway.port },
        mintInteractive: async () => ({ ticket: 'tk-watch' }),
      },
    })

    let watch
    try {
      watch = await openWatchSseClient({
        baseUrl: `http://127.0.0.1:${claim.claimPort}`,
        serverPubKeyRaw: creds.serverPubKeyRaw,
      })
      expect(watch.streamRes.status).toBe(200)

      const ready = await watch.readEvent()
      expect(ready.type).toBe('e2e.ready')
      watch.e2e.complete(ready)

      const authRes = await watch.sendFrames(ready.sid, [
        watch.e2e.seal({
          type: 'auth.token',
          token: creds.deviceToken,
          sig: creds.signPop(ready.sid, creds.deviceToken),
        }),
      ])
      expect(authRes.status).toBe(200)
      const authOk = watch.e2e.open(await watch.readEvent())
      expect(authOk.type).toBe('auth.ok')

      const listRes = await watch.sendFrames(ready.sid, [
        watch.e2e.seal({
          jsonrpc: '2.0',
          id: 42,
          method: 'session.list',
          params: { profile: 'default', scope: 'stored', picker: true, limit: 60 },
        }),
      ])
      expect(listRes.status).toBe(200)
      const reply = watch.e2e.open(await watch.readEvent())
      expect(reply.id).toBe(42)
      expect(reply.result.sessions.map(s => s.id)).toEqual(['local-watch-retired'])
    } finally {
      await watch?.close()
      await claim.close()
      await gateway.close()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  test('resolveProfileStateDbPath resolves profile-scoped statePath without duplicating profiles/<name>', () => {
    const home = makeTempHome()
    try {
      const workDir = path.join(home, 'profiles', 'work')
      const workDb = path.join(workDir, 'state.db')
      const workStatePath = path.join(workDir, 'mobile-pair.json')
      seedStateDb(workDb, [{ id: 'local-work-1', title: 'Work Item', ended_at: null }])
      fs.writeFileSync(workStatePath, '{}')

      const resolvedScoped = resolveProfileStateDbPath({
        statePath: workStatePath,
        profile: 'work',
      })
      expect(resolvedScoped).toBe(fs.realpathSync(workDb))

      const rootStatePath = path.join(home, 'mobile-pair.json')
      fs.writeFileSync(rootStatePath, '{}')
      const resolvedFromRoot = resolveProfileStateDbPath({
        statePath: rootStatePath,
        profile: 'work',
      })
      expect(resolvedFromRoot).toBe(fs.realpathSync(workDb))

      expect(
        resolveProfileStateDbPath({ statePath: rootStatePath, profile: '../escape' }),
      ).toBeNull()
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  test('query filter finds open sessions beyond the first 50 and preserves limit and has_more', () => {
    const home = makeTempHome()
    try {
      const statePath = path.join(home, 'mobile-pair.json')
      fs.writeFileSync(statePath, '{}')

      const sessions = []
      for (let i = 0; i < 65; i++) {
        sessions.push({
          id: `local-open-${String(i).padStart(3, '0')}`,
          title: i === 0 ? 'Target Session' : `Session ${i}`,
          preview: i === 0 ? 'target needle' : `preview ${i}`,
          started_at: 1700000000 + i * 10,
          last_activity_at: 1700000000 + i * 10,
          ended_at: null,
        })
      }
      seedStateDb(path.join(home, 'state.db'), sessions)

      const backfill = createSessionListBackfill({
        statePath,
        getProfile: () => 'default',
        getUpstreamLeg: () => 'gateway',
      })

      backfill.trackRequest({
        id: 'q-1',
        method: 'session.list',
        params: { scope: 'stored', query: 'target needle', picker: true, limit: 20 },
      })
      const queried = backfill.backfillResponse({
        id: 'q-1',
        result: { scope: 'stored', sessions: [], has_more: false },
      })
      expect(queried.result.sessions.map(s => s.id)).toEqual(['local-open-000'])
      expect(queried.result.has_more).toBe(false)

      backfill.trackRequest({
        id: 'l-1',
        method: 'session.list',
        params: { scope: 'stored', picker: true, limit: 5 },
      })
      const limited = backfill.backfillResponse({
        id: 'l-1',
        result: {
          scope: 'stored',
          sessions: [{ id: 'local-ended-1', title: 'Ended 1', source: 'local' }],
          has_more: false,
        },
      })
      expect(limited.result.sessions).toHaveLength(5)
      expect(limited.result.has_more).toBe(true)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})
