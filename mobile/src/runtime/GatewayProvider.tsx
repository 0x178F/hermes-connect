import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { AppState, type AppStateStatus } from 'react-native'

import { HermesGatewayClient } from '@/core/gateway/client'
import { createEd25519PopSigner } from '@/core/gateway/e2e'
import { setSealedPreviewFetcher } from '@/core/gateway/preview'
import { pollRendezvous } from '@/core/gateway/tunnelRecovery'
import {
  type ConnectionState,
  SESSION_LIVE_EVENT_TYPES,
  STREAM_ACTIVITY_EVENT_TYPES,
} from '@/core/gateway/protocol'
import { useGatewaySessionSync } from './useGatewaySessionSync'
import { getActiveResume } from '@/store/chat/sessionLifecycle'
import { unb64 } from '@/core/crypto/b64'
import { getOrCreateDeviceLockIdentity } from '@/core/storage/mmkvStorage'
import {
  clearTranscriptCache,
  setTranscriptCacheScope,
} from '@/core/storage/transcriptCache'
import {
  clearAppleWatchCredentials,
  isWatchBridgeAvailable,
  subscribeWatchSyncRequests,
  syncCredentialsToAppleWatch,
} from '@/core/watch/watchSync'
import { useChatStore } from '@/store/useChatStore'
import { useSessionsStore } from '@/store/useSessionsStore'
import { useSettingsStore } from '@/store/useSettingsStore'

interface GatewayContextValue {
  client: HermesGatewayClient
  connectionState: ConnectionState
  e2eActive: boolean
  encryptionError: string | null
  reconnectNow: () => Promise<void>
}

const RENDEZVOUS_INFO_TIMEOUT_MS = 10_000
const PREVIEW_FETCH_TIMEOUT_MS = 12_000
const RENDEZVOUS_KICKOFF_DELAY_MS = 6_000
const RENDEZVOUS_POLL_INTERVAL_MS = 25_000
const FOREGROUND_TRANSCRIPT_SYNC_COOLDOWN_MS = 60_000
export const PERMANENT_ENCRYPTION_ERRORS = new Set([
  'missing-key',
  'bad-key',
  'auth-rejected',
  'handshake-rejected',
  'frame-rejected',
])

const GatewayContext = createContext<GatewayContextValue | null>(null)

export function GatewayProvider({ children }: { children: React.ReactNode }) {
  const gatewayUrl = useSettingsStore((s) => s.gatewayUrl)
  const sessionToken = useSettingsStore((s) => s.sessionToken)
  const serverPublicKey = useSettingsStore((s) => s.serverPublicKey)
  const profile = useSettingsStore((s) => s.profile)
  const rendezvous = useSettingsStore((s) => s.rendezvous)
  const savedServers = useSettingsStore((s) => s.savedServers)
  const hydrated = useSettingsStore((s) => s.hydrated)
  const hydrateSecureToken = useSettingsStore((s) => s.hydrateSecureToken)
  const isStreaming = useChatStore((s) => s.isStreaming)
  const activeSessionId = useChatStore((s) => s.activeSessionId)

  const [connectionState, setConnectionState] =
    useState<ConnectionState>('idle')
  const [e2eActive, setE2eActive] = useState(false)
  const [encryptionError, setEncryptionError] = useState<string | null>(null)
  const [identityReady, setIdentityReady] = useState(false)
  const [isForeground, setIsForeground] = useState(
    () => AppState.currentState === 'active',
  )

  const needsDefaultSessionRef = useRef(false)
  const lastStreamEventAtRef = useRef(0)
  const profileRef = useRef(profile)
  profileRef.current = profile
  const prevScopeRef = useRef({ gatewayUrl, profile, serverPublicKey })
  const lastListRefreshAtRef = useRef(0)
  const finalSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastTranscriptSyncAtRef = useRef(0)
  const signPopRef =
    useRef<((message: string) => Promise<string | null>) | null>(null)

  const clearFinalSyncTimer = useCallback(() => {
    if (finalSyncTimerRef.current) {
      clearTimeout(finalSyncTimerRef.current)
      finalSyncTimerRef.current = null
    }
  }, [])

  const client = useMemo(
    () =>
      new HermesGatewayClient({
        signPop: (message) =>
          signPopRef.current?.(message) ?? Promise.resolve(null),
        onReplayGap: (sessionId) => {
          const { activeSessionId: activeId, storedSessionId } =
            useChatStore.getState()
          if (activeId === sessionId || storedSessionId === sessionId) {
            const resumeTarget = storedSessionId ?? activeId
            if (resumeTarget && getActiveResume()?.sessionId !== resumeTarget) {
              void useChatStore
                .getState()
                .resumeSession(client, resumeTarget, profileRef.current)
                .catch(() => {})
            }
          }
        },
      }),
    [],
  )

  const {
    syncSessions,
    resetSyncState,
    cancelInFlightRefresh,
  } = useGatewaySessionSync(client, prevScopeRef, needsDefaultSessionRef)

  const popLockedRef = useRef(false)

  const ensurePopSigner = useCallback(async (): Promise<boolean> => {
    if (signPopRef.current) {
      popLockedRef.current = false
      return true
    }
    try {
      const identity = await getOrCreateDeviceLockIdentity()
      popLockedRef.current = false
      if (identity.popPrivateKey) {
        signPopRef.current = createEd25519PopSigner(identity.popPrivateKey)
      }
      return true
    } catch {
      // Device may still be locked on background wake; retried on foreground active.
      popLockedRef.current = true
      return false
    }
  }, [])

  const syncRendezvousConfig = useCallback(
    (activeProfile: string, expectedServerPublicKey?: string, expectedGatewayUrl?: string) => {
      const snapshot = useSettingsStore.getState()
      const expectedPk = expectedServerPublicKey ?? snapshot.serverPublicKey ?? ''
      const expectedUrl = expectedGatewayUrl ?? snapshot.gatewayUrl ?? ''
      void client
        .call('rendezvous.info', {}, RENDEZVOUS_INFO_TIMEOUT_MS)
        .then((info) => {
          const rdv = info as
            | { kind?: string; base?: string; topic?: string; key?: string }
            | undefined
          let isHttpsBase = false
          if (rdv && typeof rdv.base === 'string') {
            try {
              isHttpsBase = new URL(rdv.base).protocol === 'https:'
            } catch {
              isHttpsBase = false
            }
          }
          if (
            rdv &&
            isHttpsBase &&
            typeof rdv.base === 'string' &&
            typeof rdv.topic === 'string' &&
            typeof rdv.key === 'string' &&
            /^[A-Za-z0-9._-]{16,128}$/.test(rdv.topic) &&
            rdv.key.length >= 16
          ) {
            const currentSettings = useSettingsStore.getState()
            if (
              (currentSettings.serverPublicKey || '') !== expectedPk ||
              (currentSettings.gatewayUrl || '') !== expectedUrl ||
              ((currentSettings.profile || 'default').trim() || 'default') !== activeProfile
            ) {
              return
            }
            const nextRdv = {
              base: rdv.base,
              topic: rdv.topic,
              key: rdv.key,
              serverPublicKey: expectedPk,
              profile: activeProfile,
            }
            const prevRdv = currentSettings.rendezvous
            if (
              !prevRdv ||
              prevRdv.base !== nextRdv.base ||
              prevRdv.topic !== nextRdv.topic ||
              prevRdv.key !== nextRdv.key ||
              prevRdv.serverPublicKey !== nextRdv.serverPublicKey ||
              prevRdv.profile !== nextRdv.profile
            ) {
              useSettingsStore.setState({ rendezvous: nextRdv })
            }
          }
        })
        .catch(() => {})
    },
    [client],
  )

  const connectActiveServer = useCallback(
    async (options?: { refreshRendezvous?: boolean }): Promise<void> => {
      const pinnedKey =
        serverPublicKey || useSettingsStore.getState().serverPublicKey
      if (!pinnedKey?.trim()) {
        setEncryptionError('missing-key')
        return
      }
      const popAvailable = await ensurePopSigner()
      if (!popAvailable || popLockedRef.current) {
        return
      }
      const liveSettings = useSettingsStore.getState()
      const livePinned = liveSettings.serverPublicKey || pinnedKey
      if (
        liveSettings.gatewayUrl !== gatewayUrl ||
        liveSettings.sessionToken !== sessionToken ||
        (livePinned && pinnedKey && livePinned !== pinnedKey)
      ) {
        return
      }
      await client.connect(gatewayUrl, sessionToken, pinnedKey)
      setE2eActive(client.e2eActive)
      setEncryptionError(client.encryptionFailure)
      const currentRdv = useSettingsStore.getState().rendezvous
      if (
        options?.refreshRendezvous ||
        !currentRdv?.serverPublicKey ||
        !currentRdv.profile
      ) {
        syncRendezvousConfig(profileRef.current, pinnedKey || '', gatewayUrl)
      }
    },
    [client, ensurePopSigner, gatewayUrl, serverPublicKey, sessionToken, syncRendezvousConfig],
  )

  useEffect(() => {
    let cancelled = false
    const init = async () => {
      const popOk = await ensurePopSigner()
      if (!cancelled) {
        if (popOk) setIdentityReady(true)
        await hydrateSecureToken()
      }
    }
    void init()
    const unsubHydrate = useSettingsStore.persist.onFinishHydration(() => {
      if (!cancelled && !useSettingsStore.getState().hydrated) {
        void hydrateSecureToken()
      }
    })
    return () => {
      cancelled = true
      unsubHydrate()
    }
  }, [ensurePopSigner, hydrateSecureToken])

  useEffect(() => {
    const initial = useSettingsStore.getState()
    setTranscriptCacheScope(initial.serverPublicKey, initial.profile)
    const unsubScope = useSettingsStore.subscribe((next, previous) => {
      if (
        next.gatewayUrl === previous.gatewayUrl &&
        next.profile === previous.profile &&
        next.serverPublicKey === previous.serverPublicKey
      ) {
        return
      }
      setTranscriptCacheScope(next.serverPublicKey, next.profile)
      if (
        !previous.hydrated &&
        !previous.gatewayUrl &&
        !useSettingsStore.persist.hasHydrated()
      ) {
        prevScopeRef.current = {
          gatewayUrl: next.gatewayUrl,
          profile: next.profile,
          serverPublicKey: next.serverPublicKey,
        }
        return
      }
      clearFinalSyncTimer()
      const sameServerTunnelRotation =
        Boolean(next.gatewayUrl) &&
        Boolean(next.serverPublicKey) &&
        next.serverPublicKey === previous.serverPublicKey &&
        next.profile === previous.profile
      prevScopeRef.current = {
        gatewayUrl: next.gatewayUrl,
        profile: next.profile,
        serverPublicKey: next.serverPublicKey,
      }
      if (!sameServerTunnelRotation) {
        needsDefaultSessionRef.current = true
        useChatStore.getState().resetForScopeChange()
        client.clearReplayState()
        resetSyncState()
        clearTranscriptCache()
        void import('@/core/storage/previewCache')
          .then((m) => m.clearPreviewCache())
          .catch(() => {})
        void clearAppleWatchCredentials().catch(() => {})
        if (
          next.gatewayUrl !== previous.gatewayUrl ||
          next.serverPublicKey !== previous.serverPublicKey ||
          next.sessionToken !== previous.sessionToken
        ) {
          client.disconnect()
        } else {
          void syncSessions(next.profile)
        }
      }
    })

    const unsubState = client.onStateChange((nextState) => {
      if (nextState !== 'open') cancelInFlightRefresh()
      setConnectionState(nextState)
      setE2eActive(client.e2eActive)
      setEncryptionError(client.encryptionFailure)
      const activeProf = profileRef.current

      if (nextState === 'reconnecting' && AppState.currentState === 'active') {
        void pollRendezvous().catch(() => {})
      }

      if (nextState === 'open') {
        const expectedSettings = useSettingsStore.getState()
        const expectedUrl = expectedSettings.gatewayUrl
        const expectedPk = expectedSettings.serverPublicKey
        void client
          .call('profiles.list', { include_sessions: false })
          .then((res) => {
            const live = useSettingsStore.getState()
            if (live.gatewayUrl !== expectedUrl || live.serverPublicKey !== expectedPk) {
              return
            }
            const names = (res.profiles ?? [])
              .map((p) => p.name)
              .filter(Boolean)
            if (names.length > 0) {
              live.setAvailableProfiles(names)
            }
          })
          .catch(() => {})

        const chatState = useChatStore.getState()
        const queuedTarget = chatState.consumePendingSessionOpen()
        if (queuedTarget) {
          needsDefaultSessionRef.current = false
          void chatState
            .resumeSession(
              client,
              queuedTarget.sessionId,
              activeProf,
              queuedTarget.title,
              queuedTarget.isCron,
            )
            .catch(() => {})
        } else {
          const { storedSessionId, sessionTitle, isCronSession } = chatState
          needsDefaultSessionRef.current = !storedSessionId
          if (storedSessionId) {
            void chatState
              .resumeSession(
                client,
                storedSessionId,
                activeProf,
                sessionTitle,
                isCronSession,
              )
              .catch(() => {})
          }
        }
        void syncSessions(activeProf)
      }
    })

    const unsubEvents = client.onAny((event) => {
      const chatBefore = useChatStore.getState()
      const isForActiveChat =
        !event.session_id ||
        event.session_id === chatBefore.activeSessionId ||
        event.session_id === chatBefore.storedSessionId

      chatBefore.applyGatewayEvent(event)
      const activeProf = profileRef.current

      if (isForActiveChat && STREAM_ACTIVITY_EVENT_TYPES.has(event.type)) {
        lastStreamEventAtRef.current = Date.now()
      }

      if (SESSION_LIVE_EVENT_TYPES.has(event.type)) {
        useSessionsStore.getState().applyLiveEvent(event)
        const settledInfoFrame =
          event.type === 'session.info' &&
          (event.payload as { running?: boolean | null } | undefined)?.running === false
        if (
          isForActiveChat &&
          (event.type === 'message.complete' ||
            (settledInfoFrame && chatBefore.isStreaming))
        ) {
          clearFinalSyncTimer()
          finalSyncTimerRef.current = setTimeout(() => {
            finalSyncTimerRef.current = null
            void useChatStore
              .getState()
              .syncActiveSessionTranscript(client, profileRef.current)
          }, 1500)
        }
      }

      if (event.type === 'sessions.changed') {
        const now = Date.now()
        if (now - lastListRefreshAtRef.current > 10_000) {
          lastListRefreshAtRef.current = now
          void syncSessions(activeProf)
        }
      } else if (event.type === 'cron.changed') {
        void syncSessions(activeProf)
      }
    })

    return () => {
      clearFinalSyncTimer()
      cancelInFlightRefresh()
      unsubScope()
      unsubState()
      unsubEvents()
      client.disconnect()
    }
  }, [
    cancelInFlightRefresh,
    clearFinalSyncTimer,
    client,
    resetSyncState,
    syncSessions,
  ])

  useEffect(() => {
    clearFinalSyncTimer()
  }, [activeSessionId, clearFinalSyncTimer])

  useEffect(() => {
    if (connectionState !== 'open') {
      setSealedPreviewFetcher(null)
      return
    }
    setSealedPreviewFetcher(async (fileName: string) => {
      const res = await client.call(
        'preview.fetch',
        { fileName },
        PREVIEW_FETCH_TIMEOUT_MS,
      )
      if (
        res?.ok &&
        typeof res.dataB64 === 'string' &&
        res.dataB64.length > 0
      ) {
        return unb64(res.dataB64)
      }
      return null
    })
    return () => setSealedPreviewFetcher(null)
  }, [client, connectionState])

  useEffect(() => {
    if (
      connectionState === 'open' &&
      client.connectionState === 'open' &&
      activeSessionId
    ) {
      void useChatStore.getState().flushOutbox(client, profile)
    }
  }, [client, connectionState, activeSessionId, profile])

  useEffect(() => {
    if (connectionState !== 'open' || !isStreaming) return
    const streamStartedAt = Date.now()
    let lastLivenessProbeAt = 0
    let lastCatchUpAt = 0
    const timer = setInterval(() => {
      const now = Date.now()
      if (now - lastStreamEventAtRef.current < 5000) return
      const chat = useChatStore.getState()
      const sid = chat.activeSessionId
      if (!sid) return
      if (
        !chat.pendingApproval &&
        !chat.pendingClarify &&
        now - lastCatchUpAt >= 8000
      ) {
        lastCatchUpAt = now
        void client.catchUp(sid)
      }
      const idleSinceStart =
        now - Math.max(lastStreamEventAtRef.current, streamStartedAt)
      if (
        idleSinceStart >= 10_000 &&
        now - lastLivenessProbeAt >= 8000 &&
        !chat.pendingApproval &&
        !chat.pendingClarify
      ) {
        lastLivenessProbeAt = now
        void client
          .call('session.active_list', { profile })
          .then((res) => {
            const current = useChatStore.getState()
            if (current.activeSessionId !== sid || !current.isStreaming) return
            const match = (res.sessions ?? []).find(
              (item) =>
                item.id === sid ||
                item.session_key === sid ||
                (current.storedSessionId != null &&
                  (item.id === current.storedSessionId ||
                    item.session_key === current.storedSessionId)),
            )
            const active =
              match?.status === 'working' ||
              match?.status === 'waiting' ||
              match?.status === 'starting'
            if (
              !active &&
              current.storedSessionId &&
              getActiveResume()?.sessionId !== current.storedSessionId
            ) {
              void current
                .resumeSession(
                  client,
                  current.storedSessionId,
                  profile,
                  current.sessionTitle,
                  current.isCronSession,
                )
                .catch(() => {})
            }
          })
          .catch(() => {})
      }
    }, 1500)
    return () => clearInterval(timer)
  }, [client, connectionState, isStreaming, profile])

  useEffect(() => {
    if (!hydrated || !identityReady) return
    if (AppState.currentState === 'background' && !useChatStore.getState().isStreaming) {
      return
    }
    if (!gatewayUrl || !sessionToken.trim()) {
      client.disconnect()
      return
    }
    const pinnedKey =
      serverPublicKey || useSettingsStore.getState().serverPublicKey
    if (!pinnedKey) {
      client.disconnect()
      setEncryptionError('missing-key')
      return
    }
    let cancelled = false
    void connectActiveServer({ refreshRendezvous: true }).catch(() => {
      if (cancelled) return
      setEncryptionError(client.encryptionFailure)
      if (AppState.currentState === 'active') {
        void pollRendezvous().catch(() => {})
      }
    })
    return () => {
      cancelled = true
    }
  }, [client, connectActiveServer, gatewayUrl, sessionToken, serverPublicKey, hydrated, identityReady])

  // If a streaming turn finishes while the app is already backgrounded, no new
  // AppState 'background' event fires; disconnect once idle so the socket and
  // heartbeat do not linger in the background.
  const prevStreamingRef = useRef(isStreaming)
  useEffect(() => {
    const finishedTurn = prevStreamingRef.current && !isStreaming
    prevStreamingRef.current = isStreaming
    if (!finishedTurn || isForeground || AppState.currentState !== 'background') {
      return
    }
    const permanentErr =
      client.encryptionFailure &&
      PERMANENT_ENCRYPTION_ERRORS.has(client.encryptionFailure)
    if (
      !permanentErr &&
      client.connectionState !== 'idle' &&
      client.connectionState !== 'closed'
    ) {
      client.disconnect()
    }
  }, [client, isForeground, isStreaming])

  // Periodic rendezvous recovery while disconnected: a daemon restart opens its
  // new quick tunnel ~5s after the old one dies, so the first reconnecting poll
  // often misses it. Depend on a derived boolean so error <-> reconnecting
  // transitions do not cancel the 6s kickoff timer on every reconnect attempt.
  const needsRecoveryPoll =
    connectionState === 'reconnecting' || connectionState === 'error'
  useEffect(() => {
    if (
      !isForeground ||
      !hydrated ||
      !identityReady ||
      !gatewayUrl ||
      !sessionToken.trim()
    ) {
      return
    }
    if (!needsRecoveryPoll) return
    if (encryptionError && PERMANENT_ENCRYPTION_ERRORS.has(encryptionError)) {
      return
    }
    let interval: ReturnType<typeof setInterval> | null = null
    const kickoff = setTimeout(() => {
      // Bypass the 20s cooldown from the immediate t=0 reconnecting poll so
      // this 6s post-restart check actually queries the board once the new
      // quick tunnel has registered (~5s after daemon restart).
      void pollRendezvous({ force: true }).catch(() => {})
      interval = setInterval(() => {
        void pollRendezvous().catch(() => {})
      }, RENDEZVOUS_POLL_INTERVAL_MS)
    }, RENDEZVOUS_KICKOFF_DELAY_MS)
    return () => {
      clearTimeout(kickoff)
      if (interval) clearInterval(interval)
    }
  }, [needsRecoveryPoll, encryptionError, gatewayUrl, hydrated, identityReady, isForeground, sessionToken])

  useEffect(() => {
    let cancelled = false
    const sub = AppState.addEventListener(
      'change',
      (nextState: AppStateStatus) => {
        setIsForeground(nextState === 'active')
        if (nextState === 'background') {
          const { isStreaming: busy } = useChatStore.getState()
          const permanentErr =
            client.encryptionFailure &&
            PERMANENT_ENCRYPTION_ERRORS.has(client.encryptionFailure)
          if (
            !busy &&
            !permanentErr &&
            client.connectionState !== 'idle' &&
            client.connectionState !== 'closed'
          ) {
            client.disconnect()
          }
          return
        }
        if (nextState === 'active') {
          if (!identityReady || !hydrated) {
            void (async () => {
              const popOk = await ensurePopSigner()
              if (cancelled) return
              if (popOk) setIdentityReady(true)
              if (!useSettingsStore.getState().hydrated) {
                await hydrateSecureToken()
              }
            })()
            return
          }
          if (!gatewayUrl || !sessionToken.trim()) return
          const permanentErr =
            client.encryptionFailure &&
            PERMANENT_ENCRYPTION_ERRORS.has(client.encryptionFailure)
          if (permanentErr) return
          if (client.connectionState !== 'open') {
            void connectActiveServer({ refreshRendezvous: true }).catch(() => {
              setEncryptionError(client.encryptionFailure)
              void pollRendezvous().catch(() => {})
            })
          } else {
            if (
              Date.now() - lastTranscriptSyncAtRef.current >
              FOREGROUND_TRANSCRIPT_SYNC_COOLDOWN_MS
            ) {
              lastTranscriptSyncAtRef.current = Date.now()
              void useChatStore
                .getState()
                .syncActiveSessionTranscript(client, profile)
            }
            void syncSessions(profile)
            void useChatStore.getState().refreshActiveWorkers(client, profile)
          }
        }
      },
    )
    return () => {
      cancelled = true
      sub.remove()
    }
  }, [
    client,
    connectActiveServer,
    ensurePopSigner,
    gatewayUrl,
    hydrateSecureToken,
    sessionToken,
    hydrated,
    identityReady,
    profile,
    syncSessions,
  ])

  const pushConfigToWatch = useCallback(async () => {
    if (!isWatchBridgeAvailable()) return
    const url = gatewayUrl.trim()
    const tok = sessionToken.trim()
    const pk = serverPublicKey.trim()
    if (!url || !tok || !pk) return
    try {
      const identity = await getOrCreateDeviceLockIdentity()
      if (!identity.popPrivateKey) return
      const live = useSettingsStore.getState()
      if (
        live.gatewayUrl.trim() !== url ||
        live.serverPublicKey.trim() !== pk ||
        live.profile !== profile ||
        client.connectionState !== 'open'
      ) {
        return
      }
      const matched = (live.savedServers ?? []).find(
        (s) => s?.url?.toLowerCase() === url.toLowerCase(),
      )
      const scopedRdv =
        live.rendezvous &&
        live.rendezvous.serverPublicKey === pk &&
        live.rendezvous.profile === profile
          ? live.rendezvous
          : null
      await syncCredentialsToAppleWatch({
        gatewayUrl: url,
        sessionToken: tok,
        serverPublicKey: pk,
        popPrivateKey: identity.popPrivateKey,
        profile,
        serverLabel: matched?.name || 'Hermes',
        rendezvous: scopedRdv,
      })
    } catch {}
  }, [client, gatewayUrl, profile, rendezvous, savedServers, serverPublicKey, sessionToken])

  useEffect(() => {
    if (!hydrated || !identityReady) return
    if (savedServers.length === 0 && !gatewayUrl.trim()) {
      void clearAppleWatchCredentials().catch(() => {})
      return
    }
    if (connectionState === 'open' && client.connectionState === 'open') {
      void pushConfigToWatch()
    }
  }, [
    client,
    connectionState,
    gatewayUrl,
    hydrated,
    identityReady,
    pushConfigToWatch,
    savedServers.length,
  ])

  useEffect(() => {
    if (!isWatchBridgeAvailable()) return
    return subscribeWatchSyncRequests(() => {
      void pushConfigToWatch()
    })
  }, [pushConfigToWatch])

  const value = useMemo<GatewayContextValue>(
    () => ({
      client,
      connectionState,
      e2eActive,
      encryptionError,
      reconnectNow: async () => {
        try {
          await connectActiveServer()
        } catch (err) {
          setEncryptionError(client.encryptionFailure)
          const rotated = await pollRendezvous({ force: true }).catch(() => false)
          if (!rotated) throw err
        }
      },
    }),
    [
      client,
      connectActiveServer,
      connectionState,
      e2eActive,
      encryptionError,
    ],
  )

  return (
    <GatewayContext.Provider value={value}>{children}</GatewayContext.Provider>
  )
}

export function useGateway(): GatewayContextValue {
  const ctx = useContext(GatewayContext)
  if (!ctx) {
    throw new Error('useGateway must be used inside GatewayProvider')
  }
  return ctx
}
