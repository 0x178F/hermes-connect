import { translate } from '@/core/i18n/translate'
import { create } from 'zustand'
import { persist } from 'zustand/middleware'

import { GatewayRpcError, isMethodUnavailable, type HermesGatewayClient } from '@/core/gateway/client'
import type { GatewayEvent, SessionListRow } from '@/core/gateway/protocol'
import { mergeSessionRows, normalizeSessionRows } from '@/core/gateway/sessionRows'
import { deleteSessionCache } from '@/core/storage/transcriptCache'
import { createSnapshotStorage } from '@/core/storage/snapshotStorage'
import { resumeWithDeferHistory } from './chat/sessionLifecycle'
import { mergeSessionFences } from './chat/shared'
import { useChatStore } from './useChatStore'
import { newRequestId } from '@/core/utils'

export type SessionLiveBadgeState = 'working' | 'waiting' | 'background'

const STORED_PAGE_SIZE = 100

let lastLiveSyncAt = 0
let liveSyncInFlightScope: number | null = null
let rosterFailStreak = 0
let listRequest = 0
let searchRequest = 0
let listScope = 0

interface SessionsState {
  sessions: SessionListRow[]
  searchResults: SessionListRow[]
  liveStatusById: Record<string, SessionLiveBadgeState>
  lastActiveById: Record<string, number>
  runtimeToStoredId: Record<string, string>
  pinnedIds: string[]
  searchQuery: string
  isLoading: boolean
  storedPage: { nextCursor: string | null; count: number } | null
  error: string | null

  setSearchQuery: (query: string) => void
  togglePinSession: (sessionId: string) => void
  clearError: () => void
  mutateSession: (
    client: HermesGatewayClient,
    sessionId: string,
    operation: 'rename' | 'archive' | 'delete' | 'branch',
    payload: Record<string, unknown>,
    opts?: { profile?: string; generation?: boolean },
  ) => Promise<unknown>
  fetchSessions: (client: HermesGatewayClient, profile?: string) => Promise<{
    sessions: SessionListRow[]; recent: SessionListRow[]
  } | undefined>
  loadOlderSessions: (client: HermesGatewayClient, profile: string) => Promise<void>
  searchSessions: (client: HermesGatewayClient, profile: string, query: string) => Promise<void>
  resetSessionLists: () => void
  syncLiveStatuses: (client: HermesGatewayClient, profile?: string) => Promise<void>
  applyLiveEvent: (event: GatewayEvent) => void
  renameSession: (
    client: HermesGatewayClient,
    row: SessionListRow,
    newTitle: string,
    profile?: string,
  ) => Promise<boolean>
  archiveSession: (
    client: HermesGatewayClient,
    sessionId: string,
    profile?: string,
  ) => Promise<boolean>
  forkSession: (
    client: HermesGatewayClient,
    parentSessionId: string,
    parentTitle?: string,
    profile?: string,
  ) => Promise<{ sessionId: string; storedId: string; title: string } | null>
  deleteSession: (
    client: HermesGatewayClient,
    sessionId: string,
    profile?: string,
  ) => Promise<void>
}

function withoutSession(state: SessionsState, sessionId: string) {
  const keep = (row: SessionListRow) => row.id !== sessionId && row.resolved_id !== sessionId
  return {
    sessions: state.sessions.filter(keep),
    searchResults: state.searchResults.filter(keep),
    pinnedIds: state.pinnedIds.filter(id => id !== sessionId),
  }
}

export const useSessionsStore = create<SessionsState>()(
  persist(
    (set, get) => ({
      sessions: [],
      searchResults: [],
      liveStatusById: {},
      lastActiveById: {},
      runtimeToStoredId: {},
      pinnedIds: [],
      searchQuery: '',
      isLoading: false,
      storedPage: null,
      error: null,

      setSearchQuery: query => {
        if (query.trim() === get().searchQuery.trim()) {
          set({ searchQuery: query })
          return
        }
        searchRequest++
        set({ searchQuery: query, searchResults: [] })
      },

      togglePinSession: (sessionId: string) =>
        set(state => ({
          pinnedIds: state.pinnedIds.includes(sessionId)
            ? state.pinnedIds.filter(id => id !== sessionId)
            : [sessionId, ...state.pinnedIds],
        })),

      clearError: () => set({ error: null }),

      resetSessionLists: () => {
        listScope++
        listRequest++
        searchRequest++
        lastLiveSyncAt = 0
        liveSyncInFlightScope = null
        rosterFailStreak = 0
        set({
          sessions: [],
          searchResults: [],
          storedPage: null,
          isLoading: false,
          error: null,
          liveStatusById: {},
          lastActiveById: {},
          runtimeToStoredId: {},
        })
      },

      fetchSessions: async (client, profile = 'default') => {
        const request = ++listRequest
        const pageCount = get().storedPage?.count ?? 1
        set({ isLoading: true, ...(get().searchQuery.trim() ? {} : { error: null }) })
        try {
          const live = await client.call('session.list', { profile, picker: true, limit: 100 })
          if (request !== listRequest) return
          let rows = live.sessions ?? []
          let recent = rows
          let storedPage: SessionsState['storedPage'] = null
          // Serve returns a single unscoped list; only canonical supports cursors.
          if (live.scope === 'live') {
            let cursor: string | undefined
            const seen = new Set<string>()
            for (let count = 1; count <= pageCount; count++) {
              const page = await client.call('session.list', {
                profile, picker: true, scope: 'stored', limit: STORED_PAGE_SIZE,
                ...(cursor ? { cursor } : {}),
              })
              if (request !== listRequest) return
              if (page.scope !== 'stored') break
              rows = mergeSessionRows(rows, page.sessions ?? [])
              if (count === 1) recent = rows
              const next = page.next_cursor
              storedPage = { count, nextCursor: next && !seen.has(next) ? next : null }
              if (!storedPage.nextCursor) break
              cursor = storedPage.nextCursor
              seen.add(cursor)
            }
          }
          const activity = get().lastActiveById
          const sessions = normalizeSessionRows(rows, activity)
          set({ sessions, storedPage, isLoading: false })
          return { sessions, recent: recent === rows ? sessions : normalizeSessionRows(recent, activity) }
        } catch (err) {
          if (request !== listRequest) return
          set({
            isLoading: false,
            ...(get().searchQuery.trim() ? {} : {
              error: err instanceof Error ? err.message : translate('errors.sessionListFailed'),
            }),
          })
        }
      },

      loadOlderSessions: async (client, profile) => {
        const { storedPage, isLoading, searchQuery } = get()
        const cursor = storedPage?.nextCursor
        if (!storedPage || !cursor || isLoading || searchQuery.trim() || client.connectionState !== 'open') return
        const request = ++listRequest
        set({ isLoading: true, error: null })
        try {
          const page = await client.call('session.list', {
            profile, scope: 'stored', picker: true, limit: STORED_PAGE_SIZE, cursor,
          })
          if (request !== listRequest) return
          if (page.scope !== 'stored') {
            set({ storedPage: null })
            return
          }
          const { sessions, lastActiveById } = get()
          set({
            sessions: normalizeSessionRows(mergeSessionRows(sessions, page.sessions ?? []), lastActiveById),
            storedPage: { count: storedPage.count + 1, nextCursor: page.next_cursor !== cursor ? page.next_cursor || null : null },
          })
        } catch (err) {
          if (request === listRequest && !get().searchQuery.trim()) {
            set({ error: err instanceof Error ? err.message : translate('errors.sessionListFailed') })
          }
        } finally {
          if (request === listRequest) set({ isLoading: false })
        }
      },

      searchSessions: async (client, profile, query) => {
        if (
          client.connectionState !== 'open' || !query ||
          query !== get().searchQuery.trim() || Array.from(query).length > 200
        ) return
        const request = ++searchRequest
        try {
          const res = await client.call('session.list', {
            profile,
            scope: 'stored',
            query,
            picker: true,
            limit: 200,
          })
          // The serve fallback can return an unfiltered list for this request.
          if (request === searchRequest) {
            set({
              searchResults: res.scope === 'stored'
                ? normalizeSessionRows(res.sessions ?? [])
                : [],
            })
          }
        } catch (err) {
          if (request === searchRequest) {
            set({ error: err instanceof Error ? err.message : translate('errors.sessionListFailed') })
          }
        }
      },

      syncLiveStatuses: async (client, profile = 'default') => {
        const scope = listScope
        if (client.connectionState !== 'open' || liveSyncInFlightScope === scope) return
        const now = Date.now()
        if (now - lastLiveSyncAt < 2500) return
        liveSyncInFlightScope = scope
        lastLiveSyncAt = now
        try {
          let activeOk = true
          let rosterOk = true
          let rosterUnsupported = false
          const [activeRes, rosterRes] = await Promise.all([
            client
              .call('session.active_list', { profile })
              .catch(() => { activeOk = false; return { sessions: [] } }),
            client
              .call('subagent.roster', { profile })
              .catch((err: unknown) => {
                rosterOk = false
                rosterUnsupported = isMethodUnavailable(err)
                return { sessions: [] }
              }),
          ])
          // A transient RPC failure must not repaint every badge as idle.
          if (!activeOk || scope !== listScope) return

          const nextStatus: Record<string, SessionLiveBadgeState> = {}
          const nextLastActive: Record<string, number> = {
            ...get().lastActiveById,
          }
          const nextMap: Record<string, string> = { ...get().runtimeToStoredId }

          for (const item of activeRes.sessions ?? []) {
            const key = item.session_key || item.id
            if (item.id && key) {
              nextMap[item.id] = key
            }
            const itemLastActive = item.last_active ?? undefined
            if (typeof itemLastActive === 'number' && itemLastActive > 0) {
              if (key) nextLastActive[key] = itemLastActive
              if (item.id) nextLastActive[item.id] = itemLastActive
            }
          }

          if (rosterOk) {
            rosterFailStreak = 0
            for (const row of rosterRes.sessions ?? []) {
              if (!row.session_id) continue
              if ((row.subagents ?? 0) > 0 || (row.background ?? 0) > 0) {
                nextStatus[row.session_id] = 'background'
                const mappedKey = nextMap[row.session_id]
                if (mappedKey) nextStatus[mappedKey] = 'background'
              }
            }
          } else {
            rosterFailStreak += 1
            if (!rosterUnsupported && rosterFailStreak < 2) {
              for (const [id, badge] of Object.entries(get().liveStatusById)) {
                if (badge === 'background') nextStatus[id] = 'background'
              }
            }
          }

          for (const item of activeRes.sessions ?? []) {
            const key = item.session_key || item.id
            if (item.status === 'waiting') {
              nextStatus[key] = 'waiting'
              nextStatus[item.id] = 'waiting'
            } else if (item.status === 'working' || item.status === 'starting') {
              nextStatus[key] = 'working'
              nextStatus[item.id] = 'working'
            }
          }

          set({
            liveStatusById: nextStatus,
            lastActiveById: nextLastActive,
            runtimeToStoredId: nextMap,
          })
        } finally {
          if (liveSyncInFlightScope === scope) liveSyncInFlightScope = null
        }
      },

      applyLiveEvent: event => {
        const sid = event.session_id
        if (!sid) return
        const state = get()
        const storedKey = state.runtimeToStoredId[sid] ?? sid
        const nowSec = Math.floor(Date.now() / 1000)
        const prevSec = state.lastActiveById[storedKey] ?? state.lastActiveById[sid] ?? 0
        const shouldBumpTime = nowSec - prevSec >= 15

        let nextBadge: SessionLiveBadgeState | 'clear' | null = null
        if (event.type === 'message.start' || event.type === 'tool.start') {
          if (state.liveStatusById[storedKey] !== 'working' || state.liveStatusById[sid] !== 'working') {
            nextBadge = 'working'
          }
        } else if (event.type === 'approval.request' || event.type === 'clarify.request') {
          if (state.liveStatusById[storedKey] !== 'waiting' || state.liveStatusById[sid] !== 'waiting') {
            nextBadge = 'waiting'
          }
        } else if (event.type === 'approval.settled' || event.type === 'clarify.settled') {
          if (state.liveStatusById[storedKey] !== 'working' || state.liveStatusById[sid] !== 'working') {
            nextBadge = 'working'
          }
        } else if (event.type === 'message.complete' || event.type === 'error') {
          if (storedKey in state.liveStatusById || sid in state.liveStatusById) {
            nextBadge = 'clear'
          }
        } else if (event.type === 'session.info') {
          const info = event.payload as
            | {
                running?: boolean | null
                pending?: Array<{ status?: string }> | null
              }
            | undefined
          const hasQueued =
            Array.isArray(info?.pending) &&
            info.pending.some(
              (p) => p?.status === 'queued' || p?.status === 'started',
            )
          if (info?.running === false && !hasQueued) {
            if (storedKey in state.liveStatusById || sid in state.liveStatusById) {
              nextBadge = 'clear'
            }
          } else if (info?.running === true) {
            if (
              state.liveStatusById[storedKey] !== 'waiting' &&
              state.liveStatusById[storedKey] !== 'working'
            ) {
              nextBadge = 'working'
            }
          }
        }

        if (!shouldBumpTime && nextBadge === null) return

        set(cur => {
          const patch: Partial<SessionsState> = {}
          if (shouldBumpTime) {
            patch.lastActiveById = {
              ...cur.lastActiveById,
              [sid]: nowSec,
              [storedKey]: nowSec,
            }
          }
          if (nextBadge === 'clear') {
            const next = { ...cur.liveStatusById }
            delete next[storedKey]
            delete next[sid]
            patch.liveStatusById = next
          } else if (nextBadge !== null) {
            patch.liveStatusById = {
              ...cur.liveStatusById,
              [storedKey]: nextBadge,
              [sid]: nextBadge,
            }
          }
          return patch
        })
      },


      /**
       * Canonical metadata/control write: session.mutate with a fresh CAS
       * tuple. Active sessions use the tracked sessionInfo fences; stored
       * rows are resumed (the read gate) and detached after the write, so
       * the resume never leaks a subscription.
       */
      mutateSession: async (
        client: HermesGatewayClient,
        sessionId: string,
        operation: 'rename' | 'archive' | 'delete' | 'branch',
        payload: Record<string, unknown>,
        opts: { profile?: string; generation?: boolean } = {},
      ) => {
        const profile = opts.profile ?? 'default'
        const request_id = newRequestId('mut')
        const chat = useChatStore.getState()
        if (
          chat.activeSessionId &&
          (sessionId === chat.activeSessionId || sessionId === chat.storedSessionId)
        ) {
          const activeId = chat.activeSessionId
          const res = await client.call('session.mutate', {
            session_id: activeId,
            request_id,
            expected_revision: chat.sessionInfo?.revision ?? 0,
            ...(opts.generation
              ? { expected_generation: chat.sessionInfo?.execution_generation ?? 0 }
              : {}),
            operation,
            payload,
            profile,
          })
          const mutated = res as
            | { revision?: number; execution_generation?: number }
            | undefined
          if (
            mutated &&
            useChatStore.getState().activeSessionId === activeId &&
            (typeof mutated.revision === 'number' ||
              typeof mutated.execution_generation === 'number')
          ) {
            useChatStore.setState((state) => ({
              sessionInfo: mergeSessionFences(state.sessionInfo, mutated),
            }))
          }
          return res
        }
        const snap = await resumeWithDeferHistory(client, sessionId, profile, false)
        const targetSessionId = snap.session_id || sessionId
        try {
          return await client.call('session.mutate', {
            session_id: targetSessionId,
            request_id,
            expected_revision: snap.revision ?? 0,
            ...(opts.generation ? { expected_generation: snap.execution_generation ?? 0 } : {}),
            operation,
            payload,
            profile,
          })
        } finally {
          client.forgetSession?.(targetSessionId)
          if (snap.subscription_id) {
            void client
              .call('session.detach', {
                session_id: targetSessionId,
                subscription_id: snap.subscription_id,
                profile,
              })
              .catch(() => {})
          }
        }
      },

      renameSession: async (
        client,
        row,
        newTitle,
        profile = 'default',
      ) => {
        const trimmed = newTitle.trim()
        if (!trimmed) return false
        const scope = listScope
        set({ error: null })
        const targetId = row.resolved_id ?? row.id

        try {
          await get().mutateSession(client, targetId, 'rename', { title: trimmed }, { profile })
          return scope === listScope
        } catch (err) {
          if (scope !== listScope) return false
          set({
            error: isMethodUnavailable(err)
              ? translate('errors.unsupportedOnServer')
              : err instanceof Error
                ? err.message
                : translate('errors.renameFailed'),
          })
          return false
        }
      },

      archiveSession: async (client, sessionId, profile = 'default') => {
        const scope = listScope
        set({ error: null })
        try {
          await get().mutateSession(client, sessionId, 'archive', { archived: true }, { profile })
          if (scope !== listScope) return false
          deleteSessionCache(sessionId)
          set(state => withoutSession(state, sessionId))
          return true
        } catch (err) {
          if (scope !== listScope) return false
          set({
            error: isMethodUnavailable(err)
              ? translate('errors.unsupportedOnServer')
              : err instanceof Error
                ? err.message
                : translate('errors.archiveFailed'),
          })
          return false
        }
      },

      forkSession: async (
        client,
        parentSessionId,
        parentTitle,
        profile = 'default',
      ) => {
        const scope = listScope
        set({ error: null })
        try {
          const forkedTitle = parentTitle
            ? translate('chat.forkTitle', { title: parentTitle })
            : translate('chat.forkUntitled')
          const res = await get().mutateSession(
            client,
            parentSessionId,
            'branch',
            { title: forkedTitle },
            { profile, generation: true },
          )
          if (scope !== listScope) return null
          const branchedId =
            (res as { branched_session_id?: string }).branched_session_id ?? ''
          await get().fetchSessions(client, profile)
          if (scope !== listScope) return null
          return {
            sessionId: branchedId,
            storedId: branchedId,
            title: forkedTitle,
          }
        } catch (err) {
          if (scope !== listScope) return null
          set({
            error: isMethodUnavailable(err)
              ? translate('errors.unsupportedOnServer')
              : err instanceof Error
                ? err.message
                : translate('errors.forkFailed'),
          })
          return null
        }
      },

      deleteSession: async (client, sessionId, profile = 'default') => {
        const scope = listScope
        set({ error: null })
        try {
          // The server refuses deleting a live session (session_busy); the
          // error path below surfaces that refusal to the user.
          await get().mutateSession(client, sessionId, 'delete', {}, { profile, generation: true })
          if (scope !== listScope) return
          deleteSessionCache(sessionId)
          set(state => withoutSession(state, sessionId))
        } catch (err) {
          if (scope !== listScope) return
          const isBusy =
            err instanceof GatewayRpcError &&
            (err.code === 4023 || err.message === 'session_busy')
          set({
            error: isMethodUnavailable(err)
              ? translate('errors.unsupportedOnServer')
              : isBusy
                ? translate('errors.sessionDeleteActive')
                : translate('errors.sessionDeleteFailed'),
          })
        }
      },
    }),
    {
      name: 'hermes-mobile-sessions',
      // unlockSecureStorage() must run first; the boot path rehydrates.
      skipHydration: true,
      version: 1,
      // The persisted snapshot is untrusted input: rehydration casts without
      // validation, so a corrupt or wrong-shape entry is dropped here rather
      // than rendered.
      merge: (persisted, current) => ({
        ...current,
        ...(persisted as Record<string, unknown>),
        sessions: Array.isArray((persisted as { sessions?: unknown } | undefined)?.sessions)
          ? ((persisted as { sessions: unknown[] }).sessions).filter(
              (row): row is SessionListRow =>
                !!row && typeof (row as { id?: unknown }).id === 'string',
            )
          : [],
      }),
      storage: createSnapshotStorage<Pick<SessionsState, 'pinnedIds' | 'sessions'>>(),
      // The last list snapshot persists so a cold open paints the drawer
      // instantly; the wire refresh replaces it (deleted rows fall away,
      // previews refresh) a moment later.
      partialize: state => ({
        pinnedIds: state.pinnedIds,
        sessions:
          state.sessions.length > 100
            ? state.sessions.slice(0, 100)
            : state.sessions,
      }),
    },
  ),
)
