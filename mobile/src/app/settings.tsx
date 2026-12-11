import React, { useMemo, useState } from 'react'
import {
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import Constants from 'expo-constants'
import * as Updates from 'expo-updates'
import Feather from '@expo/vector-icons/Feather'
import * as Haptics from 'expo-haptics'
import { useRouter } from 'expo-router'

import { InteractiveGlassCapsule } from '@/components/ui/InteractiveGlassCapsule'
import { LanguageSelect } from '@/components/ui/LanguageSelect'
import { ModelPickerModal } from '@/components/chat/ModelPickerModal'
import { useGateway } from '@/runtime/GatewayProvider'
import { sameGatewayUrl } from '@/core/gateway/pairing'
import { useTranslation } from '@/core/i18n'
import {
  type AppThemeMode,
  type ThemePalette,
  resolveEffectiveTheme,
  spacing,
  typography,
  useEffectivePalette,
} from '@/core/theme/tokens'
import { formatModelDisplayName } from '@/store/models'
import { useChatStore } from '@/store/useChatStore'
import { useSettingsStore } from '@/store/useSettingsStore'

const THEME_OPTIONS: Array<{
  id: AppThemeMode
  labelKey: 'settings.themeAuto' | 'settings.themeDark' | 'settings.themeLight'
}> = [
  { id: 'auto', labelKey: 'settings.themeAuto' },
  { id: 'dark', labelKey: 'settings.themeDark' },
  { id: 'light', labelKey: 'settings.themeLight' },
]

export default function SettingsScreen() {
  const router = useRouter()
  const insets = useSafeAreaInsets()
  const { t } = useTranslation()
  const { client, connectionState } = useGateway()

  const gatewayUrl = useSettingsStore((s) => s.gatewayUrl) ?? ''
  const profile = useSettingsStore((s) => s.profile) ?? 'default'
  const rawAvailableProfiles = useSettingsStore((s) => s.availableProfiles)
  const availableProfiles = Array.isArray(rawAvailableProfiles)
    ? rawAvailableProfiles
    : ['default']
  const rawSavedServers = useSettingsStore((s) => s.savedServers)
  const savedServers = Array.isArray(rawSavedServers) ? rawSavedServers : []
  const appTheme = useSettingsStore((s) => s.appTheme)
  const setAppTheme = useSettingsStore((s) => s.setAppTheme)
  const mainModel = useSettingsStore((s) => s.mainModel)
  const mainModelProvider = useSettingsStore((s) => s.mainModelProvider)
  const selectSavedServer = useSettingsStore((s) => s.selectSavedServer)
  const removeSavedServer = useSettingsStore((s) => s.removeSavedServer)

  const colors = useEffectivePalette(appTheme)
  const styles = useMemo(() => createStyles(colors), [colors])

  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const modelInventory = useChatStore((s) => s.modelInventory)
  const settingsError = useSettingsStore((s) => s.error)
  const [modelPickerOpen, setModelPickerOpen] = useState(false)

  const currentModelLabel = formatModelDisplayName(
    mainModel,
    mainModelProvider,
    modelInventory,
  )

  const handleSelectTheme = async (mode: AppThemeMode) => {
    setAppTheme(mode)
    if (connectionState === 'open') {
      const effective = resolveEffectiveTheme(mode)
      try {
        await client.call('config.set', {
          key: 'theme',
          value: effective,
          // session_id must be absent (not null) when no session is live.
          ...(activeSessionId ? { session_id: activeSessionId } : {}),
          profile,
        })
      } catch {}
    }
  }

  const isConnected = connectionState === 'open'
  const validSavedServers = savedServers.filter(
    (srv) => srv && typeof srv.url === 'string',
  )

  return (
    <View
      style={[
        styles.root,
        {
          paddingTop: insets.top,
          paddingBottom: Math.max(insets.bottom, 16),
        },
      ]}
    >
      <View style={styles.navRow}>
        <InteractiveGlassCapsule
          style={styles.navBackBtn}
          borderRadius={99}
          hitSlop={12}
          colorScheme={colors.scheme}
          onPress={() => {
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(
              () => {},
            )
            if (router.canGoBack()) {
              router.back()
            } else {
              router.replace('/')
            }
          }}
        >
          <Feather name="chevron-left" size={20} color={colors.textPrimary} />
          <Text style={styles.navBackText}>{t('drawer.chatsPill')}</Text>
        </InteractiveGlassCapsule>
        <Text style={styles.navTitle}>{t('settings.headerTitle')}</Text>
        <View style={{ width: 72 }} />
      </View>

      <ModelPickerModal
        visible={modelPickerOpen}
        onClose={() => setModelPickerOpen(false)}
        purpose="default"
      />

      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
          <View style={styles.section}>
            <Text style={styles.sectionHeader}>
              {t('settings.savedServersLabel')}
            </Text>
            {settingsError ? (
              <Text style={styles.settingsErrorText}>{settingsError}</Text>
            ) : null}

            <View style={styles.insetTable}>
              {validSavedServers.map((srv, idx) => {
                const isCurrent = sameGatewayUrl(srv.url, gatewayUrl)
                const showSeparator = idx > 0
                return (
                  <React.Fragment key={srv.id}>
                    {showSeparator ? <View style={styles.separator} /> : null}
                    <View style={styles.tableRow}>
                      <Pressable
                        style={({ pressed }) => [
                          styles.serverRowMain,
                          pressed && styles.rowPressed,
                        ]}
                        onPress={() => {
                          void Haptics.selectionAsync().catch(() => {})
                          if (isCurrent) {
                            router.push('/add-server?mode=edit')
                          } else {
                            void selectSavedServer(srv.id).catch(() => {})
                          }
                        }}
                      >
                        <View
                          style={[
                            styles.statusDot,
                            {
                              backgroundColor: isCurrent
                                ? isConnected
                                  ? colors.success
                                  : connectionState === 'connecting' ||
                                      connectionState === 'reconnecting'
                                    ? colors.warning
                                    : colors.danger
                                : colors.textMuted,
                            },
                          ]}
                        />
                        <View style={styles.serverTextCol}>
                          <Text style={styles.serverNameText} numberOfLines={1}>
                            {srv.name}
                          </Text>
                          <Text style={styles.serverUrlText} numberOfLines={1}>
                            {srv.url.replace(/^https?:\/\//, '')}
                          </Text>
                        </View>
                      </Pressable>

                      <View style={styles.serverRowActions}>
                        {isCurrent ? (
                          <Feather
                            name="check"
                            size={16}
                            color={colors.textPrimary}
                          />
                        ) : null}
                        <Pressable
                          hitSlop={10}
                          style={styles.deleteIconBtn}
                          accessibilityRole="button"
                          accessibilityLabel={t('drawer.actionDelete')}
                          onPress={() => {
                            void Haptics.selectionAsync().catch(() => {})
                            Alert.alert(
                              t('settings.savedServersLabel'),
                              t('settings.deleteServerConfirm'),
                              [
                                { text: t('common.cancel'), style: 'cancel' },
                                {
                                  text: t('drawer.actionDelete'),
                                  style: 'destructive',
                                  onPress: () => {
                                    void (async () => {
                                      const cur = useSettingsStore.getState()
                                      const stillCurrent = sameGatewayUrl(
                                        cur.gatewayUrl,
                                        srv.url,
                                      )
                                      if (
                                        stillCurrent &&
                                        client.connectionState === 'open'
                                      ) {
                                        await client
                                          .call(
                                            'push.unregister',
                                            cur.expoPushToken
                                              ? { pushToken: cur.expoPushToken }
                                              : {},
                                            2_500,
                                          )
                                          .catch(() => {})
                                      }
                                      await removeSavedServer(srv.id)
                                      if (
                                        useSettingsStore.getState().savedServers
                                          .length === 0
                                      ) {
                                        router.replace('/')
                                      }
                                    })().catch(() => {})
                                  },
                                },
                              ],
                            )
                          }}
                        >
                          <Feather
                            name="x"
                            size={15}
                            color={colors.textMuted}
                          />
                        </Pressable>
                      </View>
                    </View>
                  </React.Fragment>
                )
              })}

              {validSavedServers.length > 0 ? (
                <View style={styles.separator} />
              ) : null}

              <Pressable
                style={({ pressed }) => [
                  styles.tableRow,
                  pressed && styles.rowPressed,
                ]}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {})
                  router.push('/add-server')
                }}
              >
                <View style={styles.addServerRow}>
                  <Feather name="plus" size={16} color={colors.textPrimary} />
                  <Text style={styles.addServerRowText}>
                    {t('settings.connectionLabel')}
                  </Text>
                </View>
                <Feather
                  name="chevron-right"
                  size={15}
                  color={colors.textSecondary}
                />
              </Pressable>
            </View>
          </View>

          {availableProfiles.length > 1 ? (
            <View style={styles.section}>
              <Text style={styles.sectionHeader}>
                {t('settings.activeProfileLabel')}
              </Text>
              <View style={styles.insetTable}>
                <View style={styles.tableRow}>
                  <Text style={styles.rowLabel}>
                    {t('settings.activeProfileLabel')}
                  </Text>
                  <Text style={styles.mainModelValue} numberOfLines={1}>
                    {profile}
                  </Text>
                </View>
              </View>
            </View>
          ) : null}

          <View style={styles.section}>
            <Text style={styles.sectionHeader}>
              {t('settings.mainModelLabel')}
            </Text>
            <View style={styles.insetTable}>
              <Pressable
                style={({ pressed }) => [
                  styles.tableRow,
                  pressed && styles.rowPressed,
                ]}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {})
                  setModelPickerOpen(true)
                }}
              >
                <Text style={styles.rowLabel}>
                  {t('settings.mainModelLabel')}
                </Text>
                <View style={styles.mainModelRight}>
                  <Text style={styles.mainModelValue} numberOfLines={1}>
                    {currentModelLabel}
                  </Text>
                  <Feather
                    name="chevron-right"
                    size={15}
                    color={colors.textSecondary}
                  />
                </View>
              </Pressable>
            </View>
          </View>

          <View style={styles.section}>
            <Text style={styles.sectionHeader}>
              {`${t('settings.themeLabel')} & ${t('settings.languageLabel')}`}
            </Text>

            <View style={styles.insetTable}>
              <View style={styles.tableRow}>
                <Text style={styles.rowLabel}>{t('settings.themeLabel')}</Text>
                <View style={styles.segmentedGroup}>
                  {THEME_OPTIONS.map((opt) => {
                    const active = appTheme === opt.id
                    return (
                      <Pressable
                        hitSlop={6}
                        key={opt.id}
                        style={({ pressed }) => [
                          styles.segmentPill,
                          active && styles.segmentPillActive,
                          pressed && styles.rowPressed,
                        ]}
                        onPress={() => {
                          void handleSelectTheme(opt.id)
                        }}
                      >
                        <Text
                          style={[
                            styles.segmentText,
                            active && styles.segmentTextActive,
                          ]}
                        >
                          {t(opt.labelKey)}
                        </Text>
                      </Pressable>
                    )
                  })}
                </View>
              </View>

              <View style={styles.separator} />

              <View style={styles.tableRow}>
                <Text style={styles.rowLabel}>
                  {t('settings.languageLabel')}
                </Text>
                <LanguageSelect />
              </View>
            </View>
          </View>

          <View style={styles.versionFooter}>
            <Text style={styles.diagnosticsText}>
              {`v${Constants.expoConfig?.version ?? '0.0.0'} · ${(Updates.updateId ?? 'embedded').slice(0, 8)}`}
            </Text>
          </View>
      </ScrollView>
    </View>
  )
}

function createStyles(colors: ThemePalette) {
  return StyleSheet.create({
    root: {
      flex: 1,
      backgroundColor: colors.background,
    },
    navRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 16,
      height: 50,
    },
    navBackBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 2,
      height: 38,
      paddingHorizontal: 12,
      borderRadius: 99,
      borderCurve: 'continuous',
      backgroundColor: colors.glassChrome,
    },
    navBackText: {
      ...typography.body,
      fontSize: 15,
      fontWeight: '500',
      color: colors.textPrimary,
    },
    navTitle: {
      ...typography.bodyMedium,
      fontSize: 16,
      fontWeight: '600',
      color: colors.textPrimary,
    },
    scrollContent: {
      paddingHorizontal: spacing.lg,
      paddingTop: 14,
      paddingBottom: 36,
      gap: 24,
    },
    section: {
      gap: 7,
    },
    sectionHeader: {
      ...typography.caption,
      fontSize: 12.5,
      fontWeight: '500',
      color: colors.textSecondary,
      paddingHorizontal: 14,
    },
    insetTable: {
      backgroundColor: colors.surface,
      borderRadius: 16,
      borderCurve: 'continuous',
      overflow: 'hidden',
    },
    separator: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.border,
      marginHorizontal: 15,
    },
    tableRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      minHeight: 48,
      paddingHorizontal: 15,
      paddingVertical: 10,
    },
    serverRowMain: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 11,
      paddingRight: 8,
    },
    serverTextCol: {
      flex: 1,
      gap: 1,
    },
    serverRowActions: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
    },
    statusDot: {
      width: 8,
      height: 8,
      borderRadius: 4,
    },
    serverNameText: {
      ...typography.bodyMedium,
      fontSize: 15,
      fontWeight: '500',
      color: colors.textPrimary,
    },
    serverUrlText: {
      ...typography.caption,
      fontSize: 12,
      color: colors.textSecondary,
    },
    deleteIconBtn: {
      padding: 2,
    },
    addServerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    addServerRowText: {
      ...typography.bodyMedium,
      fontSize: 15,
      fontWeight: '500',
      color: colors.textPrimary,
    },
    rowPressed: {
      opacity: 0.72,
    },
    settingsErrorText: {
      ...typography.caption,
      color: colors.danger,
      paddingVertical: 6,
    },
    rowLabel: {
      ...typography.body,
      fontSize: 15,
      fontWeight: '400',
      color: colors.textPrimary,
    },
    mainModelRight: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      flexShrink: 1,
      justifyContent: 'flex-end',
    },
    mainModelValue: {
      ...typography.bodyMedium,
      fontSize: 14,
      fontWeight: '500',
      color: colors.textSecondary,
      maxWidth: 190,
    },
    segmentedGroup: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: colors.background,
      borderRadius: 8,
      borderCurve: 'continuous',
      padding: 2,
      gap: 2,
    },
    segmentPill: {
      paddingHorizontal: 10,
      paddingVertical: 5,
      borderRadius: 6,
      borderCurve: 'continuous',
      alignItems: 'center',
      justifyContent: 'center',
    },
    segmentPillActive: {
      backgroundColor: colors.surfaceElevated,
    },
    segmentText: {
      ...typography.caption,
      fontSize: 12,
      fontWeight: '500',
      color: colors.textSecondary,
    },
    segmentTextActive: {
      fontWeight: '600',
      color: colors.textPrimary,
    },
    versionFooter: {
      paddingTop: 18,
      paddingBottom: 28,
      paddingHorizontal: 20,
      alignItems: 'center',
    },
    diagnosticsText: {
      ...typography.caption,
      fontSize: 11,
      color: colors.textMuted,
      fontVariant: ['tabular-nums'],
    },
  })
}
