import { useEffect } from 'react'
import { ActivityIndicator, View } from 'react-native'
import { useLocalSearchParams, useRouter } from 'expo-router'

import { useGateway } from '@/runtime/GatewayProvider'
import { useEffectivePalette } from '@/core/theme/tokens'
import { useChatStore } from '@/store/useChatStore'
import { useSettingsStore } from '@/store/useSettingsStore'

export default function DeepLinkedSessionRoute() {
  const { id: rawId } = useLocalSearchParams<{ id?: string | string[] }>()
  const id = (Array.isArray(rawId) ? rawId[0] : rawId)?.trim()
  const router = useRouter()
  const { client, connectionState } = useGateway()
  const profile = useSettingsStore((s) => s.profile)
  const appTheme = useSettingsStore((s) => s.appTheme)
  const palette = useEffectivePalette(appTheme)

  useEffect(() => {
    let cancelled = false
    if (!id) {
      router.replace('/')
      return
    }
    if (connectionState === 'open') {
      void useChatStore
        .getState()
        .resumeSession(client, id, profile)
        .catch(() => {})
        .finally(() => {
          if (!cancelled) {
            router.replace('/')
          }
        })
      return () => {
        cancelled = true
      }
    }
    useChatStore.getState().queueSessionOpen({ sessionId: id })
    router.replace('/')
    return () => {
      cancelled = true
    }
  }, [client, connectionState, id, profile, router])

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: palette.background,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <ActivityIndicator color={palette.textMuted} />
    </View>
  )
}
