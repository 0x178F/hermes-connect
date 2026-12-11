import i18next from 'i18next'
import { useEffect, useRef } from 'react'
import { AppState, Platform } from 'react-native'
import Constants, { ExecutionEnvironment } from 'expo-constants'
import * as Device from 'expo-device'
import { useRouter } from 'expo-router'

import { useGateway } from '@/runtime/GatewayProvider'
import { serverKeyFingerprint } from '@/core/gateway/e2e'
import {
  applyTunnelPushIfPresent,
  isTunnelPushData,
} from '@/core/gateway/tunnelRecovery'
import {
  APPROVAL_CATEGORY_ID,
  getOrCreatePushEncryptionKey,
  normalizeNotificationSessionId,
} from '@/core/notifications'
import { zustandMMKVStorage } from '@/core/storage/mmkvStorage'
import { translate } from '@/core/i18n/translate'
import { useChatStore } from '@/store/useChatStore'
import { useSessionsStore } from '@/store/useSessionsStore'
import { useSettingsStore } from '@/store/useSettingsStore'

const isExpoGo = Constants.executionEnvironment === ExecutionEnvironment.StoreClient

const GENERIC_PUSH_TITLES = new Set([
  'Hermes',
  'Cron',
  'Approval Required',
  'Reply Requested',
])

function resolveNotificationTitleHint(
  sessionId: string,
  rawTitle?: string,
  type?: string,
): string | undefined {
  if (rawTitle && !GENERIC_PUSH_TITLES.has(rawTitle)) return rawTitle
  const known = useSessionsStore
    .getState()
    .sessions.find((s) => s.id === sessionId || s.resolved_id === sessionId)
  if (known?.title) return known.title
  if (type === 'cron_session' || type === 'cron') {
    return translate('common.cronReportTitle')
  }
  return undefined
}

async function configureLocalNotificationsAsync(): Promise<boolean> {
  try {
    const Notifications = await import('expo-notifications')

    Notifications.setNotificationHandler({
      handleNotification: async () => ({
        shouldPlaySound: true,
        shouldSetBadge: true,
        shouldShowBanner: true,
        shouldShowList: true,
      }),
    })

    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync('hermes-alerts', {
        name: 'Hermes Notifications',
        importance: Notifications.AndroidImportance.MAX,
        vibrationPattern: [0, 250, 250, 250],
        lightColor: '#FFFFFF',
      })
    }

    const { status: existingStatus } = await Notifications.getPermissionsAsync()
    let finalStatus = existingStatus
    if (existingStatus !== 'granted') {
      const { status } = await Notifications.requestPermissionsAsync({
        ios: {
          allowAlert: true,
          allowBadge: true,
          allowSound: true,
          allowCriticalAlerts: false,
        },
      })
      finalStatus = status
    }

    return finalStatus === 'granted'
  } catch {
    return false
  }
}

async function registerForPushNotificationsAsync(): Promise<string | null> {
  const granted = await configureLocalNotificationsAsync()
  if (!granted || isExpoGo || !Device.isDevice) {
    return null
  }

  try {
    const Notifications = await import('expo-notifications')
    // Lock-screen actions only expose Deny so users cannot blindly approve a
    // command without inspecting its full text inside ApprovalCard.
    await Notifications.setNotificationCategoryAsync(APPROVAL_CATEGORY_ID, [
      {
        identifier: 'DENY',
        buttonTitle: translate('chat.approvalDeny'),
        options: { isDestructive: true, opensAppToForeground: true },
      },
    ])

    const projectId =
      Constants.expoConfig?.extra?.eas?.projectId ?? Constants.easConfig?.projectId
    const tokenData = await Notifications.getExpoPushTokenAsync(
      projectId ? { projectId } : undefined,
    )
    return tokenData.data
  } catch {
    return null
  }
}

function matchesActiveNotificationScope(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false
  const rec = payload as Record<string, unknown>
  const settings = useSettingsStore.getState()
  const payloadFp = typeof rec.serverFp === 'string' ? rec.serverFp.trim() : ''
  if (payloadFp) {
    const activeFp = serverKeyFingerprint(settings.serverPublicKey)
    if (!activeFp || activeFp !== payloadFp) return false
  }
  const payloadProfile =
    typeof rec.profile === 'string' ? rec.profile.trim() : ''
  if (payloadProfile) {
    const activeProfile = (settings.profile || 'default').trim() || 'default'
    if (activeProfile !== payloadProfile) return false
  }
  return true
}

export function usePushNotifications() {
  const router = useRouter()
  const routerRef = useRef(router)
  routerRef.current = router
  const { client, connectionState } = useGateway()
  const profile = useSettingsStore(s => s.profile)
  const gatewayUrl = useSettingsStore(s => s.gatewayUrl)
  const authToken = useSettingsStore(s => s.sessionToken)
  const expoPushToken = useSettingsStore(s => s.expoPushToken)
  const setExpoPushToken = useSettingsStore(s => s.setExpoPushToken)
  const appLanguage = useSettingsStore(s => s.appLanguage)
  const hydrated = useSettingsStore(s => s.hydrated)

  useEffect(() => {
    if (
      connectionState !== 'open' ||
      client.connectionState !== 'open' ||
      !expoPushToken ||
      !gatewayUrl ||
      !authToken
    ) {
      return
    }
    // The gatekeeper templates fallback notification text per device locale;
    // when pushKey is registered on iOS, previews are encrypted in data.enc.
    const locale = appLanguage || i18next.language || 'en'
    // Register over the E2E channel so push tokens and keys stay sealed past TLS termination.
    let cancelled = false
    void getOrCreatePushEncryptionKey()
      .then((pushKey) => {
        if (cancelled) return
        return client.call(
          'push.register',
          {
            pushToken: expoPushToken,
            profile,
            locale,
            ...(pushKey ? { pushKey } : {}),
          },
          10_000,
        )
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [appLanguage, authToken, client, connectionState, expoPushToken, gatewayUrl, profile])

  // Reconnect moment: deliver any approval decision queued while backgrounded
  // that does not depend on a refreshed execution_generation (server requests
  // `srq-*` or unscoped intents). Session-bound intents wait for hydrateSession
  // so they never fire against a stale pre-background execution_generation.
  useEffect(() => {
    if (connectionState !== 'open' || client.connectionState !== 'open') return
    const { approvalIntents } = useChatStore.getState()
    const hasUnscoped = approvalIntents.some(
      intent => Boolean(intent.promptId?.startsWith('srq-')) || !intent.sessionId,
    )
    if (hasUnscoped) {
      void useChatStore
        .getState()
        .flushApprovalIntents(client, { onlyUnscoped: true })
        .catch(() => {})
    }
  }, [client, connectionState])

  useEffect(() => {
    if (!hydrated) return
    let subs: Array<{ remove: () => void }> = []
    let cancelled = false

    void registerForPushNotificationsAsync()
      .then(token => {
        if (!cancelled && token) {
          setExpoPushToken(token)
        }
      })
      .catch(() => {})

    void import('expo-notifications')
      .then(Notifications => {
        if (cancelled) return

        const markHandledOnce = (response: {
          actionIdentifier: string
          notification: { request: { identifier?: string } }
        }): boolean => {
          const reqId = response.notification.request.identifier
          if (!reqId) return true
          const notifId = `${reqId}:${response.actionIdentifier}`
          const handledKey = 'mobile.last-handled-notification'
          try {
            if (zustandMMKVStorage.getItem(handledKey) === notifId) return false
          } catch {}
          try {
            zustandMMKVStorage.setItem(handledKey, notifId)
          } catch {}
          return true
        }

        const handleNotificationTap = (response: {
          actionIdentifier: string
          notification: { request: { identifier?: string; content: { data?: unknown } } }
        }) => {
          if (!markHandledOnce(response)) return
          const actionId = response.actionIdentifier
          const data = response.notification.request.content.data as
            | {
                type?: 'cron' | 'cron_session' | 'session' | 'approval' | 'tunnel'
                sessionId?: string
                title?: string
                promptId?: string
                requestId?: string
                serverFp?: string
                profile?: string
              }
            | undefined

          if (!data) return
          if (!matchesActiveNotificationScope(data)) return
          const normalizedSid = normalizeNotificationSessionId(data.sessionId)

          const openTargetSession = () => {
            if (!normalizedSid) return
            const targetTitle = resolveNotificationTitleHint(
              normalizedSid,
              data.title,
              data.type,
            )
            const isCron =
              data.type === 'cron_session' || data.type === 'cron'
            routerRef.current.replace('/')
            if (client.connectionState === 'open') {
              void useChatStore
                .getState()
                .resumeSession(
                  client,
                  normalizedSid,
                  useSettingsStore.getState().profile,
                  targetTitle,
                  isCron,
                )
                .catch(() => {})
            } else {
              useChatStore.getState().queueSessionOpen({
                sessionId: normalizedSid,
                title: targetTitle,
                isCron,
              })
            }
          }

          if (actionId === 'DENY') {
            useChatStore.getState().queueApprovalIntent({
              promptId: data.promptId ?? null,
              sessionId: normalizedSid,
              requestId: data.requestId ?? null,
              choice: 'deny',
            })
            const chatState = useChatStore.getState()
            const isServerRequestPrompt = Boolean(data.promptId?.startsWith('srq-'))
            const canFlushDirect =
              isServerRequestPrompt ||
              (Boolean(chatState.activeSessionId) &&
                !chatState.isSwitchingSession &&
                (chatState.activeSessionId === normalizedSid ||
                  chatState.storedSessionId === normalizedSid) &&
                chatState.sessionInfo?.execution_generation != null)
            if (
              normalizedSid &&
              (client.connectionState !== 'open' || !canFlushDirect)
            ) {
              openTargetSession()
            } else if (client.connectionState === 'open') {
              void useChatStore
                .getState()
                .flushApprovalIntents(
                  client,
                  isServerRequestPrompt || !normalizedSid
                    ? { onlyUnscoped: true }
                    : { sessionIds: [normalizedSid] },
                )
                .catch(() => {})
            }
            return
          }

          if (isTunnelPushData(data)) {
            void applyTunnelPushIfPresent(data)
            return
          }

          if (normalizedSid) {
            openTargetSession()
          }
        }

        // Cold start: if the app was launched by tapping a push or lock-screen
        // action, the response listener below may register too late to see it.
        // Guard against replaying the last tapped response across plain launches.
        void Notifications.getLastNotificationResponseAsync()
          .then(response => {
            if (cancelled || !response) return
            const rawData = response.notification.request.content.data as
              | Record<string, unknown>
              | undefined
            if (isTunnelPushData(rawData)) {
              if (!markHandledOnce(response)) return
              if (!matchesActiveNotificationScope(rawData)) return
              void applyTunnelPushIfPresent(rawData)
              return
            }
            handleNotificationTap(response)
          })
          .catch(() => {})

        const received = Notifications.addNotificationReceivedListener(
          notification => {
            const rawData = notification.request.content.data as
              | Record<string, unknown>
              | undefined
            if (isTunnelPushData(rawData) && !matchesActiveNotificationScope(rawData)) {
              return
            }
            void applyTunnelPushIfPresent(rawData).then(applied => {
              if (applied) {
                void Notifications.dismissNotificationAsync(
                  notification.request.identifier,
                ).catch(() => {})
              }
            })
          },
        )
        subs = [
          received,
          Notifications.addNotificationResponseReceivedListener(
            handleNotificationTap,
          ),
        ]
      })
      .catch(() => {})

    return () => {
      cancelled = true
      for (const s of subs) s.remove()
      subs = []
    }
  }, [client, hydrated, setExpoPushToken])

  // Foreground & cold-start sweep: a rotation push that arrived while the app
  // was backgrounded or terminated sits in Notification Center with no JS
  // having run. Opening the app by icon (both cold start and resume) must apply it.
  useEffect(() => {
    if (!hydrated) return
    let cancelled = false
    const sweepPresented = () => {
      void import('expo-notifications')
        .then(async Notifications => {
          if (cancelled) return
          const presented = await Notifications.getPresentedNotificationsAsync()
          const tunnelNotes = presented.filter(
            n =>
              isTunnelPushData(n.request.content.data) &&
              matchesActiveNotificationScope(n.request.content.data),
          )
          if (tunnelNotes.length === 0) return
          // Wake signal only: pollRendezvous fetches and verifies the newest
          // encrypted announcement from the rendezvous board.
          await applyTunnelPushIfPresent(tunnelNotes[0]!.request.content.data)
          if (cancelled) return
          for (const n of tunnelNotes) {
            void Notifications.dismissNotificationAsync(
              n.request.identifier,
            ).catch(() => {})
          }
        })
        .catch(() => {})
    }
    if (AppState.currentState === 'active') {
      sweepPresented()
    }
    const sub = AppState.addEventListener('change', state => {
      if (state !== 'active') return
      sweepPresented()
    })
    return () => {
      cancelled = true
      sub.remove()
    }
  }, [hydrated])
}
