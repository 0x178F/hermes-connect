import React, { useMemo } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import Feather from '@expo/vector-icons/Feather'
import * as Haptics from 'expo-haptics'
import { LinearGradient } from 'expo-linear-gradient'

import { useGateway } from '@/runtime/GatewayProvider'
import { useTranslation } from '@/core/i18n'
import { translateError } from '@/core/i18n/translate'
import {
  type ThemePalette,
  spacing,
  typography,
  useEffectivePalette,
} from '@/core/theme/tokens'
import { PressableScale } from '@/components/ui/PressableScale'
import { ContextRing } from '@/components/ui/ContextRing'
import { InteractiveGlassCapsule } from '@/components/ui/InteractiveGlassCapsule'
import { SwitchProgressBar } from '@/components/ui/SwitchProgressBar'
import { useChatStore } from '@/store/useChatStore'
import { useSettingsStore } from '@/store/useSettingsStore'

const SCROLL_EDGE_LOCATIONS = [0, 0.62, 0.84, 1] as const

export const ChatHeader = React.memo(function ChatHeader({
  onOpenDrawer,
  modelLabel,
  onOpenModelPicker,
}: {
  onOpenDrawer: () => void
  modelLabel?: string
  onOpenModelPicker?: () => void
}) {
  const { t } = useTranslation()
  const { client, connectionState, e2eActive } = useGateway()
  const profile = useSettingsStore((s) => s.profile)
  const appTheme = useSettingsStore((s) => s.appTheme)
  const palette = useEffectivePalette(appTheme)
  const styles = useMemo(() => createStyles(palette), [palette])

  const sessionTitle = useChatStore((s) => s.sessionTitle)
  const hasMessages = useChatStore((s) => s.messages.length > 0)
  const isSwitchingSession = useChatStore((s) => s.isSwitchingSession)
  const contextTokens = useChatStore((s) => s.contextTokens)
  const contextMaxTokens = useChatStore((s) => s.contextMaxTokens)
  const error = useChatStore((s) => s.error)
  const clearError = useChatStore((s) => s.clearError)
  const startNewSession = useChatStore((s) => s.startNewSession)
  const resetToBlankSession = useChatStore((s) => s.resetToBlankSession)

  const contextPct = Math.min(
    100,
    Math.round((contextTokens / Math.max(1, contextMaxTokens)) * 100),
  )

  const statusDotColor =
    connectionState === 'connecting' || connectionState === 'reconnecting'
      ? palette.textMuted
      : palette.danger

  return (
    <View pointerEvents="box-none" style={styles.headerOverlay}>
      <LinearGradient
        pointerEvents="none"
        colors={palette.scrollEdgeStops}
        locations={SCROLL_EDGE_LOCATIONS}
        style={styles.scrollEdge}
        testID="chat-header-scroll-edge"
      />
      <View pointerEvents="box-none" style={styles.headerRow}>
        <InteractiveGlassCapsule
          style={styles.iconBtn}
          borderRadius={21}
          hitSlop={10}
          colorScheme={palette.scheme}
          accessibilityLabel={t('chat.menuLabel')}
          onPress={() => {
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(
              () => {},
            )
            onOpenDrawer()
          }}
        >
          <View style={styles.menuGlyph}>
            <View style={styles.menuBarLong} />
            <View style={styles.menuBarShort} />
          </View>
        </InteractiveGlassCapsule>

        <View pointerEvents="box-none" style={styles.centerHeaderSlot}>
          {hasMessages || connectionState !== 'open' || contextTokens > 0 || modelLabel ? (
            <InteractiveGlassCapsule
              style={styles.centerSelector}
              borderRadius={999}
              colorScheme={palette.scheme}
              onPress={
                onOpenModelPicker
                  ? () => {
                      void Haptics.impactAsync(
                        Haptics.ImpactFeedbackStyle.Light,
                      ).catch(() => {})
                      onOpenModelPicker()
                    }
                  : undefined
              }
            >
              <View style={styles.modelRow}>
                {connectionState !== 'open' ? (
                  <View
                    style={[
                      styles.statusDot,
                      { backgroundColor: statusDotColor },
                    ]}
                  />
                ) : null}
                {e2eActive && (hasMessages || connectionState !== 'open' || contextTokens > 0) ? (
                  <Feather
                    name="lock"
                    size={12}
                    color={palette.textMuted}
                    style={styles.e2eLock}
                  />
                ) : null}
                <Text
                  style={styles.modelText}
                  numberOfLines={1}
                  ellipsizeMode="tail"
                >
                  {hasMessages || connectionState !== 'open' || contextTokens > 0
                    ? sessionTitle
                    : modelLabel}
                </Text>
                {contextTokens > 0 ? (
                  <View style={styles.contextCluster}>
                    <ContextRing
                      pct={contextPct}
                      color={
                        contextPct >= 90
                          ? palette.danger
                          : contextPct >= 75
                            ? palette.warning
                            : palette.textSecondary
                      }
                      trackColor={palette.border}
                    />
                    <Text style={styles.contextSubtext} numberOfLines={1}>
                      {(contextTokens / 1000).toFixed(1)}k
                    </Text>
                  </View>
                ) : null}
                {onOpenModelPicker ? (
                  <Feather
                    name="chevron-down"
                    size={13}
                    color={palette.textMuted}
                  />
                ) : null}
              </View>
            </InteractiveGlassCapsule>
          ) : null}
        </View>

        <View style={styles.headerRight}>
          <InteractiveGlassCapsule
            style={styles.iconBtn}
            borderRadius={21}
            hitSlop={10}
            colorScheme={palette.scheme}
            accessibilityLabel={t('chat.newChat')}
            onPress={() => {
              void Haptics.impactAsync(
                Haptics.ImpactFeedbackStyle.Light,
              ).catch(() => {})
              if (connectionState === 'open') {
                void startNewSession(client, profile).catch(() => {})
              } else {
                resetToBlankSession(t('chat.newChat'))
              }
            }}
          >
            <Feather name="edit" size={17} color={palette.textPrimary} />
          </InteractiveGlassCapsule>
        </View>
      </View>

      {isSwitchingSession ? (
        <View style={styles.switchProgressWrap}>
          <SwitchProgressBar color={palette.accent} />
        </View>
      ) : null}

      {error ? (
        <View style={styles.errorBanner} accessibilityRole="alert">
          <Feather name="alert-circle" size={14} color={palette.danger} />
          <Text style={styles.errorText}>{translateError(error)}</Text>
          <PressableScale
            variant="glass"
            haptic={false}
            hitSlop={10}
            accessibilityLabel={t('common.dismiss')}
            onPress={clearError}
          >
            <Feather name="x" size={14} color={palette.danger} />
          </PressableScale>
        </View>
      ) : null}
    </View>
  )
})

function createStyles(palette: ThemePalette) {
  return StyleSheet.create({
    headerOverlay: {
      position: 'absolute',
      top: 4,
      left: 0,
      right: 0,
      zIndex: 20,
      backgroundColor: 'transparent',
    },
    scrollEdge: {
      position: 'absolute',
      top: -64,
      left: 0,
      right: 0,
      height: 142,
    },
    headerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 16,
      paddingBottom: 6,
    },
    iconBtn: {
      width: 42,
      height: 42,
      borderRadius: 21,
      borderCurve: 'continuous',
      backgroundColor: palette.glassChrome,
      alignItems: 'center',
      justifyContent: 'center',
    },
    menuGlyph: {
      width: 17,
      height: 14,
      justifyContent: 'center',
      alignItems: 'flex-start',
      gap: 4.5,
    },
    menuBarLong: {
      width: 16,
      height: 1.8,
      borderRadius: 1,
      backgroundColor: palette.textPrimary,
    },
    menuBarShort: {
      width: 11,
      height: 1.8,
      borderRadius: 1,
      backgroundColor: palette.textPrimary,
    },
    centerHeaderSlot: {
      flex: 1,
      marginHorizontal: 10,
      alignItems: 'center',
      justifyContent: 'center',
    },
    centerSelector: {
      maxWidth: '100%',
      height: 42,
      paddingHorizontal: 18,
      borderRadius: 999,
      borderCurve: 'continuous',
      backgroundColor: palette.glassChrome,
      alignItems: 'center',
      justifyContent: 'center',
    },
    modelRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
    },
    e2eLock: {
      marginRight: -2,
    },
    statusDot: {
      width: 6,
      height: 6,
      borderRadius: 3,
      flexShrink: 0,
    },
    modelText: {
      ...typography.bodyMedium,
      fontSize: 15,
      fontWeight: '600',
      letterSpacing: -0.25,
      color: palette.textPrimary,
      textAlign: 'center',
      flexShrink: 1,
    },
    contextCluster: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4.5,
      flexShrink: 0,
    },
    contextSubtext: {
      ...typography.caption,
      fontSize: 12,
      fontVariant: ['tabular-nums'],
      color: palette.textSecondary,
      flexShrink: 0,
    },
    headerRight: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 2,
    },
    switchProgressWrap: {
      marginTop: 2,
    },
    errorBanner: {
      marginTop: 4,
      marginHorizontal: 16,
      borderRadius: 12,
      borderCurve: 'continuous',
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      backgroundColor: palette.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: palette.danger,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    errorText: {
      ...typography.caption,
      color: palette.danger,
      flex: 1,
    },
  })
}
