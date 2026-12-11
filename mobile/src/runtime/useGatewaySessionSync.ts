import { useCallback, useRef } from 'react'

import type { HermesGatewayClient } from '@/core/gateway/client'
import type { SessionListRow } from '@/core/gateway/protocol'
import { useChatStore } from '@/store/useChatStore'
import { useSessionsStore } from '@/store/useSessionsStore'
import { useSettingsStore } from '@/store/useSettingsStore'

interface GatewayScopeRef {
  gatewayUrl: string
  profile: string
}

export function useGatewaySessionSync(
  client: HermesGatewayClient,
  scopeRef: React.MutableRefObject<GatewayScopeRef>,
  needsDefaultSessionRef: React.MutableRefObject<boolean>,
) {
  const listRefreshRef = useRef<{ rerun: boolean } | null>(null)

  const resetSyncState = useCallback(() => {
    listRefreshRef.current = null
    useSessionsStore.getState().resetSessionLists()
  }, [])

  const cancelInFlightRefresh = useCallback(() => {
    listRefreshRef.current = null
  }, [])

  const applySessionList = useCallback(
    (rows: SessionListRow[], targetProfile: string) => {
      const currentStoredId = useChatStore.getState().storedSessionId
      if (currentStoredId) {
        const matchedRow = rows.find(
          (r) => r.id === currentStoredId || r.resolved_id === currentStoredId,
        )
        if (
          matchedRow?.title &&
          matchedRow.title !== useChatStore.getState().sessionTitle
        ) {
          useChatStore.setState({ sessionTitle: matchedRow.title })
        }
      }

      if (needsDefaultSessionRef.current) {
        needsDefaultSessionRef.current = false
        const chatState = useChatStore.getState()
        const hasBlankDraftOutbox = chatState.outbox.some((e) => e.blankDraft)
        if (!chatState.storedSessionId && hasBlankDraftOutbox) {
          void chatState.startNewSession(client, targetProfile).catch(() => {})
        } else {
          const latest = rows.find((r) => r.source !== 'cron') ?? rows[0]
          if (latest && !chatState.storedSessionId) {
            void chatState
              .resumeSession(
                client,
                latest.resolved_id ?? latest.id,
                targetProfile,
                latest.title || 'Hermes',
              )
              .catch(() => {})
          }
        }
      }
    },
    [client, needsDefaultSessionRef],
  )

  const syncSessions = useCallback(
    async (targetProfile: string) => {
      const canRefresh = () => {
        const settings = useSettingsStore.getState()
        return (
          client.connectionState === 'open' &&
          settings.gatewayUrl === scopeRef.current.gatewayUrl &&
          settings.profile === targetProfile
        )
      }
      if (!canRefresh()) return
      if (listRefreshRef.current) {
        listRefreshRef.current.rerun = true
        return
      }
      const refresh = { rerun: false }
      listRefreshRef.current = refresh
      try {
        do {
          refresh.rerun = false
          const snapshot = await useSessionsStore
            .getState()
            .fetchSessions(client, targetProfile)
          if (listRefreshRef.current !== refresh || !canRefresh()) return
          if (
            snapshot &&
            useSessionsStore.getState().sessions === snapshot.sessions
          ) {
            applySessionList(snapshot.recent, targetProfile)
          }
        } while (refresh.rerun)
      } finally {
        if (listRefreshRef.current === refresh) listRefreshRef.current = null
      }
    },
    [applySessionList, client, scopeRef],
  )

  return {
    syncSessions,
    resetSyncState,
    cancelInFlightRefresh,
  }
}
