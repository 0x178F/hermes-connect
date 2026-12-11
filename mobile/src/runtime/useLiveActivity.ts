import { useEffect, useMemo, useRef } from 'react'
import {
  AppState,
  type AppStateStatus,
  NativeModules,
  Platform,
} from 'react-native'

import { serverKeyFingerprint } from '@/core/gateway/e2e'
import { useTranslation } from '@/core/i18n'
import { APPROVAL_CATEGORY_ID } from '@/core/notifications'
import { effortLabelKey } from '@/store/models'
import { useChatStore } from '@/store/useChatStore'
import { useSettingsStore } from '@/store/useSettingsStore'

interface NativeLiveActivityModule {
  startOrUpdate?: (
    status: string,
    toolName: string,
    modelName: string,
    sessionTitle: string,
  ) => void
  stopAll?: () => void
}

const IS_IOS = Platform.OS === 'ios'

const LiveActivityNative: NativeLiveActivityModule | undefined = IS_IOS
  ? (NativeModules.HermesLiveActivity as NativeLiveActivityModule | undefined)
  : undefined

export function useLiveActivity(): void {
  const { t } = useTranslation()
  const isStreaming = useChatStore((s) => s.isStreaming)
  const pendingApproval = useChatStore((s) => s.pendingApproval)
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const storedSessionId = useChatStore((s) => s.storedSessionId)
  const sessionInfo = useChatStore((s) => s.sessionInfo)
  const reasoningEffort = useChatStore((s) => s.reasoningEffort)
  const latestToolLabel = useChatStore((s) => {
    if (!IS_IOS || !LiveActivityNative || !s.isStreaming) return null
    const msgs = s.messages
    for (let i = msgs.length - 1; i >= 0; i--) {
      const msg = msgs[i]
      if (msg?.role === 'user') break
      if (msg?.role === 'assistant' && msg.tools && msg.tools.length > 0) {
        const running = msg.tools.find((tool) => tool.status === 'running')
        const last = running ?? msg.tools[msg.tools.length - 1]
        // Show only the tool name on the Lock Screen / Dynamic Island, not tool.context arguments.
        if (last?.name) {
          return last.name
        }
      }
    }
    return null
  })

  const lastNotifiedPromptIdRef = useRef<string | null>(null)
  const approvalNotifIdRef = useRef<string | null>(null)
  const wasVisibleRef = useRef(false)
  const coldStartCleanedRef = useRef(false)

  const activeToolLabel = useMemo(() => {
    if (pendingApproval) {
      return t('common.approvalPending')
    }
    return latestToolLabel ?? t('common.thinking')
  }, [latestToolLabel, pendingApproval, t])

  const isVisible = isStreaming || Boolean(pendingApproval)
  const effortLabel = t(effortLabelKey(reasoningEffort || 'high'))
  const modelName = `${(sessionInfo?.model || 'hermes').replace(/^[^/]+\//, '')} · ${effortLabel}`
  const status = pendingApproval ? 'approval' : 'running'

  useEffect(() => {
    if (!IS_IOS || !LiveActivityNative) return
    if (isVisible) {
      wasVisibleRef.current = true
      coldStartCleanedRef.current = true
      try {
        LiveActivityNative.startOrUpdate?.(
          status,
          activeToolLabel,
          modelName,
          useChatStore.getState().sessionTitle || 'Hermes Connect',
        )
      } catch {}
    } else if (wasVisibleRef.current || !coldStartCleanedRef.current) {
      wasVisibleRef.current = false
      coldStartCleanedRef.current = true
      try {
        LiveActivityNative.stopAll?.()
      } catch {}
    }
  }, [activeToolLabel, isVisible, modelName, status])

  useEffect(() => {
    if (!pendingApproval) return
    let cancelled = false
    const promptKey =
      pendingApproval.prompt_id ?? pendingApproval.request_id ?? '__anon__'
    const scheduleBackgroundApproval = () => {
      if (lastNotifiedPromptIdRef.current === promptKey) return
      lastNotifiedPromptIdRef.current = promptKey
      const prevNotifId = approvalNotifIdRef.current
      approvalNotifIdRef.current = null
      void import('expo-notifications')
        .then(async (Notifications) => {
          if (prevNotifId) {
            await Notifications.dismissNotificationAsync(prevNotifId).catch(() => {})
          }
          if (cancelled) return
          const settings = useSettingsStore.getState()
          const serverFp = serverKeyFingerprint(settings.serverPublicKey)
          const id = await Notifications.scheduleNotificationAsync({
            content: {
              title: t('common.approvalNotifTitle'),
              body: t('common.approvalNotifBody'),
              sound: true,
              categoryIdentifier: APPROVAL_CATEGORY_ID,
              data: {
                type: 'approval',
                sessionId: storedSessionId ?? activeSessionId,
                promptId: pendingApproval.prompt_id,
                requestId: pendingApproval.request_id,
                profile: settings.profile || 'default',
                ...(serverFp ? { serverFp } : {}),
              },
            },
            trigger: null,
          })
          if (cancelled) {
            await Notifications.dismissNotificationAsync(id).catch(() => {})
            return
          }
          approvalNotifIdRef.current = id
        })
        .catch(() => {})
    }
    if (AppState.currentState === 'background') {
      scheduleBackgroundApproval()
    }
    const sub = AppState.addEventListener(
      'change',
      (nextState: AppStateStatus) => {
        if (nextState === 'background') {
          scheduleBackgroundApproval()
        }
      },
    )
    return () => {
      cancelled = true
      sub.remove()
    }
  }, [activeSessionId, pendingApproval, storedSessionId, t])

  useEffect(() => {
    if (pendingApproval) return
    lastNotifiedPromptIdRef.current = null
    const notifId = approvalNotifIdRef.current
    if (!notifId) return
    approvalNotifIdRef.current = null
    void import('expo-notifications')
      .then((Notifications) => Notifications.dismissNotificationAsync(notifId))
      .catch(() => {})
  }, [pendingApproval])
}
