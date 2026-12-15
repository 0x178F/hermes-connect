import { type ComponentRef, memo, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import Feather from '@expo/vector-icons/Feather'
import * as Haptics from 'expo-haptics'

import { useGateway } from '@/runtime/GatewayProvider'
import type { ReasoningEffort } from '@/core/gateway/protocol'
import { useTranslation } from '@/core/i18n'
import {
  type ThemePalette,
  radius,
  typography,
  useEffectivePalette,
} from '@/core/theme/tokens'
import {
  effortLabelKey,
  formatModelDisplayName,
  getModelCapabilities,
  groupProviderModels,
  pickModelForEffort,
  resolveEffectiveEffort,
  TIER_SUFFIX_RE,
} from '@/store/models'
import { useChatStore } from '@/store/useChatStore'
import { useSettingsStore } from '@/store/useSettingsStore'
import { BottomSheet } from '@/components/ui/BottomSheet'

interface FlatModelItem {
  id: string
  providerSlug: string
  providerName: string
  baseName: string
  targetModel: string
  variantNames: string[]
  group: ReturnType<typeof groupProviderModels>[number]
}

const ALL_PROVIDERS_TAB = '__all__'

export const ModelPickerModal = memo(function ModelPickerModal({
  visible,
  onClose,
  purpose = 'session',
}: {
  visible: boolean
  onClose: () => void
  purpose?: 'session' | 'default'
}) {
  const { t } = useTranslation()
  const { client, connectionState } = useGateway()
  const profile = useSettingsStore((s) => s.profile)
  const appTheme = useSettingsStore((s) => s.appTheme)
  const pinnedModels = useSettingsStore((s) => s.pinnedModels)
  const togglePinModel = useSettingsStore((s) => s.togglePinModel)
  const mainModel = useSettingsStore((s) => s.mainModel)
  const mainModelProvider = useSettingsStore((s) => s.mainModelProvider)
  const setMainModel = useSettingsStore((s) => s.setMainModel)

  const colors = useEffectivePalette(appTheme)
  const styles = useMemo(() => createStyles(colors), [colors])

  const sessionInfo = useChatStore((s) => s.sessionInfo)
  const reasoningEffort = useChatStore((s) => s.reasoningEffort)
  const providers = useChatStore((s) => s.modelInventory)
  const refreshModelInventory = useChatStore((s) => s.refreshModelInventory)
  const switchModel = useChatStore((s) => s.switchModel)
  const setReasoningEffort = useChatStore((s) => s.setReasoningEffort)
  const isSwitchingSession = useChatStore((s) => s.isSwitchingSession)

  // The store ignores session picks during a session switch; default-model
  // edits write only to settings so they remain interactive.
  const sessionLocked = purpose === 'session' && isSwitchingSession

  const [selectedTab, setSelectedTab] = useState<string>(ALL_PROVIDERS_TAB)
  const [search, setSearch] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState(false)
  const listRef = useRef<ComponentRef<typeof ScrollView>>(null)

  useEffect(() => {
    listRef.current?.scrollTo?.({ y: 0, animated: false })
  }, [selectedTab, search, visible])

  // Pull-to-refresh re-fetches the live catalog (refresh:true). The cached
  // picker path can serve a stale curated fallback, so an explicit pull always
  // asks the server for live data.
  const handleRefresh = () => {
    if (connectionState !== 'open' || refreshing) return
    setRefreshing(true)
    setRefreshError(false)
    void refreshModelInventory(client, profile, true)
      .catch(() => setRefreshError(true))
      .finally(() => setRefreshing(false))
  }

  useEffect(() => {
    if (!visible) {
      setSearch('')
      setSearchOpen(false)
      return
    }
    if (connectionState !== 'open') return
    // Live refresh on open: the cached list paints instantly from the store,
    // then updates when the live catalog arrives (stale-while-revalidate).
    void refreshModelInventory(client, profile, true).catch(() => {})
  }, [client, connectionState, profile, refreshModelInventory, visible])

  const allGroupedItems = useMemo(() => {
    const items: FlatModelItem[] = []
    for (const p of providers) {
      const grouped = groupProviderModels(p)
      for (const g of grouped) {
        const targetModel = pickModelForEffort(g, reasoningEffort)
        const variantNames = Object.values(g.variants).filter(
          (v): v is string => Boolean(v),
        )
        items.push({
          id: `${p.slug}:${g.baseName}`,
          providerSlug: p.slug,
          providerName: p.name,
          baseName: g.baseName,
          targetModel,
          variantNames,
          group: g,
        })
      }
    }
    return items
  }, [providers, reasoningEffort])

  const pinnedSet = useMemo(() => new Set(pinnedModels), [pinnedModels])

  const effectiveSelectedTab =
    selectedTab === ALL_PROVIDERS_TAB ||
    providers.some((p) => p.slug === selectedTab)
      ? selectedTab
      : ALL_PROVIDERS_TAB

  const visibleModels = useMemo(() => {
    const q = search.trim().toLowerCase()

    const filtered = allGroupedItems.filter((item) => {
      if (
        effectiveSelectedTab !== ALL_PROVIDERS_TAB &&
        !q &&
        item.providerSlug !== effectiveSelectedTab
      ) {
        return false
      }
      if (!q) return true
      return (
        item.baseName.toLowerCase().includes(q) ||
        item.targetModel.toLowerCase().includes(q) ||
        item.variantNames.some((v) => v.toLowerCase().includes(q)) ||
        item.providerName.toLowerCase().includes(q) ||
        item.providerSlug.toLowerCase().includes(q)
      )
    })

    return [...filtered].sort((a, b) => {
      const aPin = pinnedSet.has(a.id)
      const bPin = pinnedSet.has(b.id)
      if (aPin !== bPin) return aPin ? -1 : 1
      return 0
    })
  }, [allGroupedItems, effectiveSelectedTab, pinnedSet, search])

  const handleSelectModel = (
    targetModel: string,
    providerSlug: string,
    alreadySelected: boolean,
  ) => {
    void Haptics.selectionAsync().catch(() => {})
    // Re-tapping the already-active row is a close, never a re-set (which
    // could silently downgrade an exact variant to its fallback).
    if (alreadySelected) {
      onClose()
      return
    }
    if (sessionLocked) return
    if (purpose === 'default') {
      setMainModel(targetModel, providerSlug)
      onClose()
    } else {
      void Promise.resolve(switchModel(client, targetModel, providerSlug, profile)).catch(() => {})
      onClose()
    }
  }

  const activeModel = purpose === 'default' ? mainModel : sessionInfo?.model
  const activeProvider =
    purpose === 'default' ? mainModelProvider : sessionInfo?.provider
  const activeBaseModel = useMemo(
    () =>
      activeModel && activeModel.trim()
        ? formatModelDisplayName(activeModel, activeProvider, providers)
        : '',
    [activeModel, activeProvider, providers],
  )

  const activeItem = useMemo(
    () =>
      allGroupedItems.find(
        (item) =>
          item.baseName === activeBaseModel &&
          (!activeProvider || activeProvider === item.providerSlug),
      ),
    [activeBaseModel, activeProvider, allGroupedItems],
  )

  const activeEfforts = useMemo(() => {
    if (!activeItem) return []
    if (purpose === 'default' && !activeItem.group.isTieredFamily) return []
    return getModelCapabilities(
      activeItem.targetModel,
      activeItem.providerSlug,
      providers,
    ).availableEfforts
  }, [activeItem, providers, purpose])

  const currentEffortSelection = useMemo<ReasoningEffort>(() => {
    if (purpose === 'default' && activeModel) {
      const suffix = activeModel.match(TIER_SUFFIX_RE)?.[1]
      if (suffix) return suffix.toLowerCase() as ReasoningEffort
    }
    return reasoningEffort
  }, [activeModel, purpose, reasoningEffort])

  const effectiveEffort: ReasoningEffort =
    resolveEffectiveEffort(activeEfforts, currentEffortSelection) ?? 'high'

  const handleSelectEffort = (lvl: ReasoningEffort) => {
    void Haptics.selectionAsync().catch(() => {})
    if (purpose === 'default') {
      if (!activeItem) return
      const picked = pickModelForEffort(activeItem.group, lvl)
      setMainModel(picked, activeItem.providerSlug)
      return
    }
    if (sessionLocked) return
    void Promise.resolve(setReasoningEffort(client, lvl, profile)).catch(() => {})
  }

  return (
    <BottomSheet visible={visible} onClose={onClose} height="68%">
      <View style={styles.headerRow}>
        {searchOpen ? (
          <View style={styles.searchBar}>
            <Feather name="search" size={14} color={colors.textMuted} />
            <TextInput
              style={styles.searchInput}
              value={search}
              onChangeText={setSearch}
              placeholder={t('modelPicker.searchPlaceholder')}
              placeholderTextColor={colors.textMuted}
              autoCapitalize="none"
              autoFocus
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('chat.clearSearch')}
              onPress={() => {
                setSearch('')
                setSearchOpen(false)
              }}
              hitSlop={8}
            >
              <Feather name="x" size={14} color={colors.textSecondary} />
            </Pressable>
          </View>
        ) : (
          <>
            <Text style={styles.sheetTitle}>{t('modelPicker.title')}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('drawer.searchLabel')}
              style={({ pressed }) => [
                styles.searchIconBtn,
                pressed && styles.rowPressed,
              ]}
              onPress={() => {
                void Haptics.selectionAsync().catch(() => {})
                setSearchOpen(true)
              }}
              hitSlop={8}
            >
              <Feather name="search" size={15} color={colors.textSecondary} />
            </Pressable>
          </>
        )}
      </View>

      {sessionLocked ? (
        <View style={styles.switchingRow} pointerEvents="none">
          <ActivityIndicator size="small" color={colors.textSecondary} />
          <Text style={styles.switchingText}>{t('chat.sessionSwitching')}</Text>
        </View>
      ) : null}

      {providers.length > 1 ? (
        <View style={styles.tabsWrapper}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            style={styles.tabsScroll}
            contentContainerStyle={styles.tabsContent}
          >
            <Pressable
              style={({ pressed }) => [
                styles.providerTab,
                effectiveSelectedTab === ALL_PROVIDERS_TAB &&
                  !search.trim() &&
                  styles.providerTabActive,
                pressed && styles.rowPressed,
              ]}
              onPress={() => {
                void Haptics.selectionAsync().catch(() => {})
                setSearch('')
                setSelectedTab(ALL_PROVIDERS_TAB)
              }}
            >
              <Text
                style={[
                  styles.providerTabText,
                  effectiveSelectedTab === ALL_PROVIDERS_TAB &&
                    !search.trim() &&
                    styles.providerTabTextActive,
                ]}
              >
                {t('common.all')}
              </Text>
            </Pressable>

            {providers.map((p) => {
              const active = effectiveSelectedTab === p.slug && !search.trim()
              return (
                <Pressable
                  key={p.slug}
                  style={({ pressed }) => [
                    styles.providerTab,
                    active && styles.providerTabActive,
                    pressed && styles.rowPressed,
                  ]}
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => {})
                    setSearch('')
                    setSelectedTab(p.slug)
                  }}
                >
                  <Text
                    style={[
                      styles.providerTabText,
                      active && styles.providerTabTextActive,
                    ]}
                  >
                    {p.name}
                  </Text>
                </Pressable>
              )
            })}
          </ScrollView>
        </View>
      ) : null}

      <ScrollView
        ref={listRef}
        style={styles.list}
        contentContainerStyle={styles.listContent}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={handleRefresh}
            tintColor={colors.textSecondary}
          />
        }
      >
        {refreshError ? (
          <Text style={styles.refreshError}>{t('modelPicker.refreshFailed')}</Text>
        ) : null}
        {!search.trim() && providers.length === 0 ? (
          <Text style={styles.emptyInventory}>{t('modelPicker.emptyInventory')}</Text>
        ) : null}
        {search.trim() && visibleModels.length === 0 ? (
          <Text style={styles.noResults}>{t('modelPicker.noResults')}</Text>
        ) : null}
        {visibleModels.map((item) => {
          const isSelected =
            activeBaseModel === item.baseName &&
            (!activeProvider || activeProvider === item.providerSlug)
          const isPinned = pinnedSet.has(item.id)

          return (
            <Pressable
              key={item.id}
              disabled={sessionLocked}
              style={({ pressed }) => [
                styles.modelRow,
                isSelected && styles.modelRowActive,
                sessionLocked && styles.rowLocked,
                pressed && styles.rowPressed,
              ]}
              onPress={() =>
                handleSelectModel(
                  item.targetModel,
                  item.providerSlug,
                  isSelected,
                )
              }
            >
              <View style={styles.rowLeft}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    isPinned ? t('drawer.actionUnpin') : t('drawer.actionPin')
                  }
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => {})
                    togglePinModel(item.id)
                  }}
                  hitSlop={14}
                  style={styles.pinBtn}
                >
                  <Feather
                    name="star"
                    size={13}
                    color={isPinned ? colors.textPrimary : colors.textMuted}
                  />
                </Pressable>

                <Text
                  style={[
                    styles.modelName,
                    isSelected && styles.modelNameActive,
                  ]}
                  numberOfLines={1}
                >
                  {item.baseName}
                </Text>
              </View>

              <View style={styles.rowRight}>
                {isSelected ? (
                  <Feather name="check" size={15} color={colors.textPrimary} />
                ) : (
                  <Text style={styles.modelSub} numberOfLines={1}>
                    {item.providerName}
                  </Text>
                )}
              </View>
            </Pressable>
          )
        })}
      </ScrollView>

      {activeEfforts.length > 0 ? (
        <View style={styles.effortDock}>
          <View style={styles.segmentedBar}>
            {activeEfforts.map((lvl) => {
              const isActive = effectiveEffort === lvl
              return (
                <Pressable
                  key={lvl}
                  disabled={sessionLocked}
                  style={({ pressed }) => [
                    styles.segmentItem,
                    isActive && styles.segmentItemActive,
                    sessionLocked && styles.rowLocked,
                    pressed && styles.rowPressed,
                  ]}
                  onPress={() => handleSelectEffort(lvl)}
                >
                  <Text
                    style={[
                      styles.segmentText,
                      isActive && styles.segmentTextActive,
                    ]}
                    numberOfLines={1}
                  >
                    {t(effortLabelKey(lvl))}
                  </Text>
                </Pressable>
              )
            })}
          </View>
        </View>
      ) : null}
    </BottomSheet>
  )
})

function createStyles(colors: ThemePalette) {
  return StyleSheet.create({
    headerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      minHeight: 36,
      paddingHorizontal: 4,
    },
    switchingRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingHorizontal: 4,
      paddingVertical: 6,
    },
    switchingText: {
      ...typography.caption,
      color: colors.textSecondary,
    },
    rowLocked: {
      opacity: 0.45,
    },
    sheetTitle: {
      ...typography.bodyMedium,
      fontSize: 18,
      fontWeight: '700',
      letterSpacing: -0.3,
      color: colors.textPrimary,
    },
    searchIconBtn: {
      width: 32,
      height: 32,
      borderRadius: 16,
      borderCurve: 'continuous',
      backgroundColor: colors.vibrantPillFill,
      alignItems: 'center',
      justifyContent: 'center',
    },
    searchBar: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      backgroundColor: colors.vibrantPillFill,
      borderRadius: 18,
      borderCurve: 'continuous',
      paddingHorizontal: 12,
      height: 36,
    },
    searchInput: {
      flex: 1,
      ...typography.body,
      fontSize: 14,
      color: colors.textPrimary,
      paddingVertical: 0,
    },
    tabsWrapper: {
      marginVertical: 2,
    },
    tabsScroll: {
      flexGrow: 0,
      flexShrink: 0,
      width: '100%',
      height: 34,
    },
    tabsContent: {
      gap: 6,
      alignItems: 'center',
      paddingRight: 8,
    },
    providerTab: {
      backgroundColor: colors.vibrantPillFill,
      paddingHorizontal: 13,
      paddingVertical: 6,
      borderRadius: radius.pill,
      borderCurve: 'continuous',
    },
    providerTabActive: {
      backgroundColor: colors.textPrimary,
    },
    providerTabText: {
      ...typography.caption,
      fontSize: 12,
      color: colors.textSecondary,
      fontWeight: '500',
    },
    providerTabTextActive: {
      color: colors.background,
      fontWeight: '600',
    },
    list: {
      flex: 1,
    },
    listContent: {
      paddingBottom: 12,
    },
    noResults: {
      ...typography.body,
      color: colors.textMuted,
      textAlign: 'center',
      paddingVertical: 24,
    },
    refreshError: {
      ...typography.body,
      color: colors.danger,
      textAlign: 'center',
      paddingVertical: 8,
    },
    emptyInventory: {
      ...typography.bodyMedium,
      color: colors.textMuted,
      textAlign: 'center',
      paddingVertical: 24,
    },
    modelRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingVertical: 11,
      paddingHorizontal: 12,
      borderRadius: 13,
      borderCurve: 'continuous',
      marginBottom: 2,
      gap: 10,
    },
    modelRowActive: {
      backgroundColor: colors.surfaceSubtle,
    },
    rowPressed: {
      opacity: 0.85,
    },
    rowLeft: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 9,
      flex: 1,
    },
    pinBtn: {
      padding: 2,
    },
    modelName: {
      ...typography.bodyMedium,
      color: colors.textSecondary,
      fontSize: 14.5,
      fontWeight: '500',
      flexShrink: 1,
    },
    modelNameActive: {
      color: colors.textPrimary,
      fontWeight: '600',
    },
    modelSub: {
      ...typography.caption,
      fontSize: 12,
      color: colors.textMuted,
    },
    rowRight: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    effortDock: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
      paddingTop: 10,
      marginTop: 2,
    },
    segmentedBar: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: colors.surfaceElevated,
      borderRadius: radius.pill,
      borderCurve: 'continuous',
      padding: 3,
    },
    segmentItem: {
      flex: 1,
      paddingVertical: 7,
      paddingHorizontal: 4,
      borderRadius: radius.pill,
      borderCurve: 'continuous',
      alignItems: 'center',
      justifyContent: 'center',
    },
    segmentItemActive: {
      backgroundColor: colors.textPrimary,
    },
    segmentText: {
      ...typography.caption,
      fontSize: 12,
      fontWeight: '500',
      color: colors.textSecondary,
    },
    segmentTextActive: {
      color: colors.background,
      fontWeight: '700',
    },
  })
}
