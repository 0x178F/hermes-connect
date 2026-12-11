import React, { useEffect, useRef, useState } from 'react'
import {
  AppState,
  type AppStateStatus,
  Image,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import { GestureHandlerRootView } from 'react-native-gesture-handler'
import { KeyboardProvider } from 'react-native-keyboard-controller'
import {
  initialWindowMetrics,
  SafeAreaProvider,
} from 'react-native-safe-area-context'
import { Stack } from 'expo-router'
import { StatusBar } from 'expo-status-bar'
import * as Updates from 'expo-updates'

import { ErrorBoundary } from '@/components/ui/ErrorBoundary'
import { GatewayProvider } from '@/runtime/GatewayProvider'
import { syncI18nLanguage } from '@/core/i18n'
import { useSessionsStore } from '@/store/useSessionsStore'
import {
  isStorageUnlocked,
  unlockSecureStorage,
} from '@/core/storage/mmkvStorage'
import { useChatStore } from '@/store/useChatStore'
import { type ThemePalette, useEffectivePalette } from '@/core/theme/tokens'
import { useLiveActivity } from '@/runtime/useLiveActivity'
import { usePushNotifications } from '@/runtime/usePushNotifications'
import { useSettingsStore } from '@/store/useSettingsStore'

const OTA_CHECK_COOLDOWN_MS = 5 * 60_000

function rehydrateAllStores() {
  return Promise.allSettled([
    useSettingsStore.persist.rehydrate(),
    useSessionsStore.persist.rehydrate(),
    useChatStore.persist.rehydrate(),
  ])
}
let lastOtaCheckAt = 0
let otaCheckInFlight = false

async function syncOtaSilently({ force = false }: { force?: boolean } = {}): Promise<boolean> {
  if (__DEV__ || otaCheckInFlight) return true
  const now = Date.now()
  if (!force && lastOtaCheckAt > 0 && now - lastOtaCheckAt < OTA_CHECK_COOLDOWN_MS) {
    return true
  }
  otaCheckInFlight = true
  try {
    const update = await Updates.checkForUpdateAsync()
    if (update.isAvailable) {
      await Updates.fetchUpdateAsync()
    }
    lastOtaCheckAt = Date.now()
    return true
  } catch {
    return false
  } finally {
    otaCheckInFlight = false
  }
}

const SPLASH_FALLBACK_MS = 220
const OTA_RETRY_DELAY_MS = 2_200

function SystemBootstrap({
  children,
  colors,
}: {
  children: React.ReactNode
  colors: ThemePalette
}) {
  usePushNotifications()
  useLiveActivity()
  const { isUpdatePending } = Updates.useUpdates()
  const appLanguage = useSettingsStore((s) => s.appLanguage)
  const [showSplash, setShowSplash] = useState(true)
  const [privacyVeil, setPrivacyVeil] = useState(
    () => AppState.currentState === 'background' || AppState.currentState === 'inactive',
  )
  const pendingUpdateRef = useRef(isUpdatePending)
  const backgroundedRef = useRef(false)

  // Open the encrypted persisted-state store first, then rehydrate the
  // persisted stores (skipHydration gates on this). Until unlock completes
  // their state stays in memory defaults; nothing persisted is lost.
  useEffect(() => {
    let active = true

    const fallbackTimer = setTimeout(() => {
      if (active) setShowSplash(false)
    }, SPLASH_FALLBACK_MS)

    void unlockSecureStorage()
      .catch(() => {})
      .then(() => {
        if (isStorageUnlocked()) return rehydrateAllStores()
        return undefined
      })
      .finally(() => {
        clearTimeout(fallbackTimer)
        if (active) setShowSplash(false)
      })

    return () => {
      active = false
      clearTimeout(fallbackTimer)
    }
  }, [])

  useEffect(() => {
    pendingUpdateRef.current = isUpdatePending
  }, [isUpdatePending])

  useEffect(() => {
    syncI18nLanguage(appLanguage)
  }, [appLanguage])

  useEffect(() => {
    let retryTimer: ReturnType<typeof setTimeout> | null = null
    let cancelled = false
    void syncOtaSilently({ force: true }).then((ok) => {
      if (cancelled || ok) return
      retryTimer = setTimeout(() => {
        void syncOtaSilently({ force: true })
      }, OTA_RETRY_DELAY_MS)
    })
    const sub = AppState.addEventListener('change', (state: AppStateStatus) => {
      if (state === 'inactive' || state === 'background') {
        setPrivacyVeil(true)
      }
      if (state === 'background') {
        backgroundedRef.current = true
      } else if (state === 'active') {
        setPrivacyVeil(false)
        if (backgroundedRef.current && !__DEV__ && pendingUpdateRef.current) {
          backgroundedRef.current = false
          void Updates.reloadAsync().catch(() => {})
          return
        }
        backgroundedRef.current = false
        if (!isStorageUnlocked()) {
          void unlockSecureStorage()
            .then(async () => {
              if (isStorageUnlocked()) {
                await rehydrateAllStores()
                await useSettingsStore.getState().hydrateSecureToken()
              }
            })
            .catch(() => {})
        }
        void syncOtaSilently()
      }
    })
    return () => {
      cancelled = true
      if (retryTimer) clearTimeout(retryTimer)
      sub.remove()
    }
  }, [])

  return (
    <>
      {children}
      {showSplash || privacyVeil ? (
        <View
          style={[splashStyles.overlay, { backgroundColor: colors.background }]}
          pointerEvents="auto"
        >
          <View style={splashStyles.lockup}>
            <Image
              source={require('../../assets/icon.png')}
              style={splashStyles.logo}
              resizeMode="contain"
            />
            <Text style={splashStyles.wordmark}>
              <Text style={[splashStyles.wHermes, { color: colors.textPrimary }]}>
                Hermes
              </Text>
              <Text style={[splashStyles.wConnect, { color: colors.textMuted }]}>
                Connect
              </Text>
            </Text>
          </View>
        </View>
      ) : null}
    </>
  )
}

const splashStyles = StyleSheet.create({
  overlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 9999,
  },
  lockup: {
    alignItems: 'center',
    gap: 14,
    transform: [{ translateY: -16 }],
  },
  logo: {
    width: 112,
    height: 112,
  },
  wordmark: {
    fontSize: 30,
    letterSpacing: -1.1,
  },
  wHermes: {
    fontWeight: '700',
  },
  wConnect: {
    fontWeight: '500',
  },
})

export default function RootLayout() {
  const appTheme = useSettingsStore((s) => s.appTheme)
  const colors = useEffectivePalette(appTheme)

  return (
    <GestureHandlerRootView
      style={{ flex: 1, backgroundColor: colors.background }}
    >
      <SafeAreaProvider initialMetrics={initialWindowMetrics}>
        <ErrorBoundary>
          <KeyboardProvider>
            <GatewayProvider>
              <SystemBootstrap colors={colors}>
                <StatusBar
                  style={colors.scheme === 'light' ? 'dark' : 'light'}
                />
                <Stack
                  screenOptions={{
                    headerShown: false,
                    animation: 'slide_from_right',
                    gestureEnabled: true,
                    contentStyle: { backgroundColor: colors.background },
                  }}
                >
                  <Stack.Screen
                    name="index"
                    options={{ gestureEnabled: false }}
                  />
                  <Stack.Screen name="settings" />
                  <Stack.Screen name="add-server" />
                  <Stack.Screen name="connect" />
                  <Stack.Screen name="session/[id]" />
                </Stack>
              </SystemBootstrap>
            </GatewayProvider>
          </KeyboardProvider>
        </ErrorBoundary>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  )
}
