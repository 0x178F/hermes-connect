import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Alert,
  Keyboard,
  Platform,
  Pressable,
  SectionList,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native'
import { Gesture, GestureDetector } from 'react-native-gesture-handler'
import Animated, {
  type SharedValue,
  runOnJS,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { BlurView } from 'expo-blur'
import { LinearGradient } from 'expo-linear-gradient'
import Feather from '@expo/vector-icons/Feather'
import * as Haptics from 'expo-haptics'
import { useRouter } from 'expo-router'

import { DrawerJobRow, DrawerSessionRow } from '@/components/chat/DrawerSessionRow'
import { GlassSurface } from '@/components/ui/GlassSurface'
import { useGateway } from '@/runtime/GatewayProvider'
import type { SessionListRow } from '@/core/gateway/protocol'
import {
  buildSessionSections,
  type CronJobRow,
  cronRunLabel,
  type SessionSectionKey,
} from '@/core/gateway/sessionRows'
import { useTranslation } from '@/core/i18n'
import { translateError } from '@/core/i18n/translate'
import {
  type ThemePalette,
  spacing,
  typography,
  useEffectivePalette,
} from '@/core/theme/tokens'
import {
  SessionContextMenu,
  type SessionContextMenuTarget,
} from '@/components/chat/SessionContextMenu'
import { useChatStore } from '@/store/useChatStore'
import {
  type SessionLiveBadgeState,
  useSessionsStore,
} from '@/store/useSessionsStore'
import { useSettingsStore } from '@/store/useSettingsStore'

const SECTION_TITLE_KEY = {
  pinned: 'drawer.sectionPinned',
  today: 'drawer.sectionToday',
  yesterday: 'drawer.sectionYesterday',
  prev7Days: 'drawer.sectionPrev7Days',
  older: 'drawer.sectionOlder',
} as const satisfies Record<SessionSectionKey, string>

export const DRAWER_WIDTH = 308

/** A chat or report row, or one line of the Cron tab's job list. */
type DrawerItem = SessionListRow | CronJobRow

interface SessionSection {
  /** The time-bucket header of the chats list; the Cron tab's levels carry none. */
  title?: string
  data: DrawerItem[]
}

const extractSessionKey = (item: DrawerItem) => ('kind' in item ? `job:${item.job}` : item.id)

export const DrawerSidebar = React.memo(function DrawerSidebar({
  visible,
  externalTranslateX,
  onClose,
}: {
  visible: boolean
  externalTranslateX?: SharedValue<number>
  onClose: () => void
}) {
  const router = useRouter()
  const insets = useSafeAreaInsets()
  const { width: windowWidth } = useWindowDimensions()
  const { t } = useTranslation()
  const { client, connectionState } = useGateway()
  const profile = useSettingsStore((s) => s.profile)
  const gatewayUrl = useSettingsStore((s) => s.gatewayUrl)
  const appTheme = useSettingsStore((s) => s.appTheme)
  const palette = useEffectivePalette(appTheme)
  const styles = useMemo(() => createStyles(palette), [palette])
  const bottomFadeColors = useMemo(
    () =>
      [...palette.scrollEdgeStops].reverse() as [string, string, string, string],
    [palette.scrollEdgeStops],
  )
  const [keyboardInset, setKeyboardInset] = useState(0)

  useEffect(() => {
    if (!visible) {
      setKeyboardInset(0)
      return
    }
    if (typeof Keyboard?.addListener !== 'function') return
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow'
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide'
    const showSub = Keyboard.addListener(showEvent, (e) => {
      setKeyboardInset(e?.endCoordinates?.height ?? 0)
    })
    const hideSub = Keyboard.addListener(hideEvent, () => {
      setKeyboardInset(0)
    })
    return () => {
      showSub?.remove?.()
      hideSub?.remove?.()
    }
  }, [visible])

  const sessions = useSessionsStore((s) => s.sessions)
  const searchResults = useSessionsStore((s) => s.searchResults)
  const liveStatusById = useSessionsStore((s) => s.liveStatusById)
  const lastActiveById = useSessionsStore((s) => s.lastActiveById)
  const pinnedIds = useSessionsStore((s) => s.pinnedIds)
  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds])
  const searchQuery = useSessionsStore((s) => s.searchQuery)
  const setSearchQuery = useSessionsStore((s) => s.setSearchQuery)
  const searchSessions = useSessionsStore((s) => s.searchSessions)
  const hasOlderSessions = useSessionsStore((s) => Boolean(s.storedPage?.nextCursor))
  const isLoadingSessions = useSessionsStore((s) => s.isLoading)
  const loadOlderSessions = useSessionsStore((s) => s.loadOlderSessions)
  const togglePinSession = useSessionsStore((s) => s.togglePinSession)
  const renameSession = useSessionsStore((s) => s.renameSession)
  const forkSession = useSessionsStore((s) => s.forkSession)
  const deleteSession = useSessionsStore((s) => s.deleteSession)
  const syncLiveStatuses = useSessionsStore((s) => s.syncLiveStatuses)
  const sessionsError = useSessionsStore((s) => s.error)
  const clearSessionsError = useSessionsStore((s) => s.clearError)

  const storedSessionId = useChatStore((s) => s.storedSessionId)
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const isStreaming = useChatStore((s) => s.isStreaming)
  const hasActiveWorkers = useChatStore((s) => s.activeWorkers.length > 0)
  const pendingApproval = useChatStore((s) => s.pendingApproval)
  const pendingClarify = useChatStore((s) => s.pendingClarify)
  const resumeSession = useChatStore((s) => s.resumeSession)
  const startNewSession = useChatStore((s) => s.startNewSession)
  const resetToBlankSession = useChatStore((s) => s.resetToBlankSession)

  const [listTab, setListTab] = useState<'chats' | 'cron'>('chats')
  // The cron job whose reports the Cron tab lists; null shows the jobs themselves.
  const [cronJob, setCronJob] = useState<string | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [contextMenu, setContextMenu] =
    useState<SessionContextMenuTarget | null>(null)
  const [editingTitle, setEditingTitle] = useState('')

  const internalTranslateX = useSharedValue(-DRAWER_WIDTH)
  const translateX = externalTranslateX ?? internalTranslateX
  const closeDragStartX = useSharedValue(0)
  const menuScale = useSharedValue(0.9)
  const menuOpacity = useSharedValue(0)

  const closeContextMenu = useCallback(() => {
    Keyboard.dismiss()
    menuScale.value = withTiming(0.94, { duration: 110 })
    menuOpacity.value = withTiming(0, { duration: 110 }, (finished) => {
      if (finished) {
        runOnJS(setContextMenu)(null)
      }
    })
  }, [menuOpacity, menuScale])

  const [blurMounted, setBlurMounted] = useState(visible)
  const closingByGestureRef = useRef(false)
  const [edgePeeking, setEdgePeeking] = useState(false)
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const prevVisibleRef = useRef(visible)

  const mountBlurOnDrag = useCallback(() => {
    setBlurMounted(true)
    if (!visibleRef.current) setEdgePeeking(true)
  }, [])

  const unmountBlurIfClosed = useCallback(() => {
    if (!visibleRef.current) {
      setBlurMounted(false)
      setEdgePeeking(false)
    }
  }, [])

  useAnimatedReaction(
    () => translateX.value > -DRAWER_WIDTH + 1,
    (isDraggingOpen, wasDraggingOpen) => {
      if (isDraggingOpen && !wasDraggingOpen) {
        runOnJS(mountBlurOnDrag)()
      } else if (!isDraggingOpen && wasDraggingOpen) {
        runOnJS(unmountBlurIfClosed)()
      }
    },
    [mountBlurOnDrag, translateX, unmountBlurIfClosed],
  )

  useEffect(() => {
    const wasVisible = prevVisibleRef.current
    prevVisibleRef.current = visible
    if (visible) {
      closingByGestureRef.current = false
      setBlurMounted(true)
      setEdgePeeking(false)
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(
        () => {},
      )
      translateX.value = withSpring(0, {
        duration: 280,
        dampingRatio: 0.86,
        overshootClamping: true,
      })
    } else {
      setEdgePeeking(false)
      Keyboard.dismiss()
      setContextMenu(null)
      setSearchOpen(false)
      if (wasVisible && useSessionsStore.getState().searchQuery) {
        setSearchQuery('')
      }
      if (deleteAlertTimerRef.current) {
        clearTimeout(deleteAlertTimerRef.current)
        deleteAlertTimerRef.current = null
      }
      if (closingByGestureRef.current) {
        closingByGestureRef.current = false
        if (translateX.value <= -DRAWER_WIDTH + 1) {
          setBlurMounted(false)
        }
        return
      }
      translateX.value = withSpring(
        -DRAWER_WIDTH,
        {
          duration: 240,
          dampingRatio: 1,
          overshootClamping: true,
        },
        (finished) => {
          if (finished) {
            runOnJS(unmountBlurIfClosed)()
          }
        },
      )
    }
  }, [setSearchQuery, translateX, unmountBlurIfClosed, visible])

  useEffect(() => {
    if (visible && connectionState === 'open') {
      void syncLiveStatuses(client, profile)
      void useChatStore.getState().refreshActiveWorkers(client, profile)
    }
  }, [client, connectionState, profile, syncLiveStatuses, visible])

  const query = searchQuery.trim()
  const canLoadOlder = visible && connectionState === 'open' && !query && hasOlderSessions
  const loadOlder = useCallback(() => {
    const settings = useSettingsStore.getState()
    if (canLoadOlder && profile === settings.profile && gatewayUrl === settings.gatewayUrl) {
      void loadOlderSessions(client, profile)
    }
  }, [canLoadOlder, client, gatewayUrl, loadOlderSessions, profile])
  useEffect(() => {
    if (!visible || connectionState !== 'open' || !query) return
    const timer = setTimeout(() => {
      const settings = useSettingsStore.getState()
      if (profile === settings.profile && gatewayUrl === settings.gatewayUrl) {
        void searchSessions(client, profile, query)
      }
    }, 250)
    return () => clearTimeout(timer)
  }, [client, connectionState, gatewayUrl, profile, query, searchSessions, visible])

  const closeFromGesture = useCallback(() => {
    closingByGestureRef.current = true
    onClose()
  }, [onClose])

  const panGesture = useMemo(
    () =>
      Gesture.Pan()
        .enabled(visible && !contextMenu)
        .activeOffsetX(-16)
        .failOffsetX(16)
        .failOffsetY([-12, 12])
        .onStart(() => {
          closeDragStartX.value = translateX.value
        })
        .onUpdate((e) => {
          const nextX = Math.min(
            0,
            Math.max(-DRAWER_WIDTH, closeDragStartX.value + e.translationX),
          )
          translateX.value = nextX
        })
        .onEnd((e) => {
          const projectedX =
            translateX.value + ((e.velocityX / 1000) * 0.998) / (1 - 0.998)
          if (
            projectedX < -DRAWER_WIDTH * 0.32 ||
            translateX.value < -DRAWER_WIDTH * 0.28 ||
            e.velocityX < -320
          ) {
            translateX.value = withSpring(
              -DRAWER_WIDTH,
              {
                duration: 240,
                dampingRatio: 1,
                velocity: e.velocityX,
                overshootClamping: true,
              },
              (finished) => {
                if (finished) {
                  runOnJS(unmountBlurIfClosed)()
                }
              },
            )
            runOnJS(closeFromGesture)()
          } else {
            translateX.value = withSpring(0, {
              duration: 260,
              dampingRatio: 0.86,
              velocity: e.velocityX,
              overshootClamping: true,
            })
          }
        }),
    [closeDragStartX, closeFromGesture, contextMenu, translateX, unmountBlurIfClosed, visible],
  )

  const blurVeilAnimatedStyle = useAnimatedStyle(() => {
    const progress = Math.max(
      0,
      Math.min(1, (DRAWER_WIDTH + translateX.value) / DRAWER_WIDTH),
    )
    return {
      opacity: progress,
    }
  })

  const contentAnimatedStyle = useAnimatedStyle(() => {
    const progress = Math.max(
      0,
      Math.min(1, (DRAWER_WIDTH + translateX.value) / DRAWER_WIDTH),
    )
    return {
      opacity: Math.max(0, Math.min(1, progress * 1.25)),
      transform: [{ translateX: (1 - progress) * -windowWidth }],
    }
  }, [windowWidth])

  const dockAnimatedStyle = useAnimatedStyle(() => {
    const progress = Math.max(
      0,
      Math.min(1, (DRAWER_WIDTH + translateX.value) / DRAWER_WIDTH),
    )
    const dockProgress = Math.max(0, Math.min(1, (progress - 0.55) / 0.45))
    return {
      opacity: dockProgress,
      transform: [{ translateY: (1 - dockProgress) * 10 }],
    }
  })

  const menuOverlayAnimatedStyle = useAnimatedStyle(() => ({
    opacity: menuOpacity.value,
  }))

  const menuCardAnimatedStyle = useAnimatedStyle(() => ({
    opacity: menuOpacity.value,
    transform: [{ scale: menuScale.value }],
  }))

  const openLiveState: SessionLiveBadgeState | null =
    pendingApproval || pendingClarify
      ? 'waiting'
      : isStreaming
        ? 'working'
        : hasActiveWorkers
          ? 'background'
          : null

  const resolveRowLiveState = useCallback(
    (item: SessionListRow): SessionLiveBadgeState | null => {
      const isCurrentOpen =
        item.id === storedSessionId ||
        (Boolean(item.resolved_id) && item.resolved_id === storedSessionId) ||
        item.id === activeSessionId
      if (isCurrentOpen) return openLiveState

      return (
        liveStatusById[item.id] ??
        (item.resolved_id ? liveStatusById[item.resolved_id] : undefined) ??
        (item.lineage_root_id
          ? liveStatusById[item.lineage_root_id]
          : undefined) ??
        null
      )
    },
    [activeSessionId, liveStatusById, openLiveState, storedSessionId],
  )

  const scopeKey = `${gatewayUrl}|${profile}`
  const lastSectionsRef = useRef<{
    scope: string
    cronCount: number
    openCronJob: string | null
    sections: SessionSection[]
  }>({
    scope: scopeKey,
    cronCount: 0,
    openCronJob: null,
    sections: [],
  })

  const listActive = visible || edgePeeking
  const { cronCount, sections, openCronJob } = useMemo(() => {
    if (
      !listActive &&
      sessions.length > 0 &&
      lastSectionsRef.current.scope === scopeKey &&
      lastSectionsRef.current.sections.length > 0
    ) {
      return lastSectionsRef.current
    }
    const grouped = buildSessionSections({
      sessions,
      searchResults,
      query,
      listTab,
      pinnedIds: pinnedSet,
      lastActiveById,
      cronJob,
    })
    const computed = {
      scope: scopeKey,
      cronCount: grouped.cronCount,
      openCronJob: grouped.openCronJob,
      sections: grouped.sections.map((section) =>
        section.kind === 'time'
          ? { title: t(SECTION_TITLE_KEY[section.key]), data: section.data }
          : { data: section.data },
      ),
    }
    lastSectionsRef.current = computed
    return computed
  }, [
    cronJob,
    lastActiveById,
    listActive,
    listTab,
    pinnedSet,
    query,
    scopeKey,
    searchResults,
    sessions,
    t,
  ])

  // An open job belongs to one server scope. Another gateway or profile starts at the job list, also
  // when the switch happened while the drawer was closed.
  useEffect(() => {
    setCronJob(null)
  }, [scopeKey])
  // It also belongs to a job that still has reports. Once the last one is gone the list is back at the
  // jobs, and a later report must not reopen the job on its own.
  useEffect(() => {
    if (listActive && listTab === 'cron' && cronJob && openCronJob === null) setCronJob(null)
  }, [cronJob, listActive, listTab, openCronJob])

  const handleNewChat = () => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {})
    Keyboard.dismiss()
    setContextMenu(null)
    onClose()
    if (connectionState === 'open') {
      void startNewSession(client, profile).catch(() => {})
    } else {
      resetToBlankSession(t('chat.newChat'))
    }
  }

  const handleSelectSession = useCallback(
    async (row: SessionListRow) => {
      Keyboard.dismiss()
      setContextMenu(null)
      const targetId = row.resolved_id ?? row.id
      const titleHint = row.title || t('drawer.untitledSession')
      const isCron = row.source === 'cron'
      onClose()
      try {
        await resumeSession(client, targetId, profile, titleHint, isCron)
      } catch {
        // resumeSession already surfaced the failure via the store error banner.
      }
    },
    [client, onClose, profile, resumeSession, t],
  )

  const handleCommitRename = async () => {
    if (!contextMenu) return
    const row = contextMenu.row
    const cleaned = editingTitle.trim()
    closeContextMenu()
    if (!cleaned || cleaned === (row.title || '')) return
    try {
      const ok = await renameSession(client, row, cleaned, profile)
      const currentStored = useChatStore.getState().storedSessionId
      if (
        ok &&
        (row.id === currentStored || row.resolved_id === currentStored)
      ) {
        useChatStore.setState({ sessionTitle: cleaned })
      }
    } catch {}
  }

  const handleForkSession = async (row: SessionListRow) => {
    closeContextMenu()
    const targetId = row.resolved_id ?? row.id
    const startedProfile = profile
    const startedGateway = gatewayUrl
    try {
      const forked = await forkSession(
        client,
        targetId,
        row.title || t('chat.newChat'),
        startedProfile,
      )
      const latestSettings = useSettingsStore.getState()
      if (
        forked &&
        latestSettings.profile === startedProfile &&
        latestSettings.gatewayUrl === startedGateway
      ) {
        onClose()
        await resumeSession(client, forked.storedId, startedProfile, forked.title)
      }
    } catch {}
  }

  const deleteAlertTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (deleteAlertTimerRef.current) clearTimeout(deleteAlertTimerRef.current)
    },
    [],
  )

  const handleRequestDelete = useCallback(
    (row: SessionListRow) => {
      const id = row.resolved_id ?? row.id
      closeContextMenu()
      if (deleteAlertTimerRef.current) clearTimeout(deleteAlertTimerRef.current)
      // Wait for the context-menu Modal to finish unmounting before presenting
      // UIAlertController, otherwise iOS can tear down the alert with the modal.
      deleteAlertTimerRef.current = setTimeout(() => {
        Alert.alert(
          t('drawer.actionDelete'),
          t('drawer.deleteSessionConfirm'),
          [
            { text: t('common.cancel'), style: 'cancel' },
            {
              text: t('drawer.actionDelete'),
              style: 'destructive',
              onPress: () => {
                void deleteSession(client, id, profile)
                  .then(() => {
                    if (useSessionsStore.getState().error) return
                    const chat = useChatStore.getState()
                    const stillCurrent =
                      id === chat.storedSessionId ||
                      row.id === chat.storedSessionId ||
                      row.id === chat.activeSessionId
                    if (stillCurrent) {
                      resetToBlankSession(t('chat.newChat'))
                    }
                  })
                  .catch(() => {})
              },
            },
          ],
        )
      }, 260)
    },
    [
      client,
      closeContextMenu,
      deleteSession,
      profile,
      resetToBlankSession,
      t,
    ],
  )

  const handleLongPressSession = useCallback(
    (row: SessionListRow, rect: SessionContextMenuTarget['rect']) => {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {})
      Keyboard.dismiss()
      menuScale.value = 0.88
      menuOpacity.value = 0
      setEditingTitle(row.title || row.preview?.slice(0, 60) || '')
      setContextMenu({ row, rect, isRenaming: false })
      menuScale.value = withSpring(1, { duration: 240, dampingRatio: 0.85 })
      menuOpacity.value = withTiming(1, { duration: 150 })
    },
    [menuOpacity, menuScale],
  )

  const actionLabels = useMemo(
    () => ({
      rename: t('drawer.actionRename'),
      pin: t('drawer.actionPin'),
      fork: t('drawer.actionFork'),
      archive: t('drawer.actionArchive'),
      delete: t('drawer.actionDelete'),
    }),
    [t],
  )

  const fallbackTitle = t('chat.newChat')
  const listExtraData = useMemo(
    () =>
      !listActive
        ? 'closed'
        : {
            actionLabels,
            activeSessionId,
            contextMenuId: contextMenu?.row.id ?? null,
            fallbackTitle,
            liveStatusById,
            openLiveState,
            palette,
            pinnedSet,
            storedSessionId,
            visible,
            windowWidth,
          },
    [
      actionLabels,
      activeSessionId,
      contextMenu?.row.id,
      fallbackTitle,
      listActive,
      liveStatusById,
      openLiveState,
      palette,
      pinnedSet,
      storedSessionId,
      visible,
      windowWidth,
    ],
  )

  const listContentContainerStyle = useMemo(
    () =>
      sections.length === 0
        ? styles.emptyListContent
        : [
            styles.listContent,
            { paddingBottom: Math.max(insets.bottom, 12) + 88 },
          ],
    [insets.bottom, sections.length, styles.emptyListContent, styles.listContent],
  )

  const listFooterNode = useMemo(
    () =>
      canLoadOlder ? (
        <Pressable
          style={styles.loadOlder}
          onPress={loadOlder}
          disabled={isLoadingSessions}
          accessibilityRole="button"
          accessibilityLabel={t('drawer.loadOlder')}
        >
          {isLoadingSessions ? (
            <ActivityIndicator color={palette.textMuted} />
          ) : (
            <Text style={styles.sectionHeader}>{t('drawer.loadOlder')}</Text>
          )}
        </Pressable>
      ) : undefined,
    [
      canLoadOlder,
      isLoadingSessions,
      loadOlder,
      palette.textMuted,
      styles.loadOlder,
      styles.sectionHeader,
      t,
    ],
  )

  const listEmptyNode = useMemo(
    () => (
      <Pressable style={styles.emptyBox} onPress={() => Keyboard.dismiss()}>
        <Text style={styles.emptyTitle}>
          {listTab === 'cron'
            ? t('drawer.noReportsTitle')
            : t('drawer.noChatsTitle')}
        </Text>
        <Text style={styles.emptySubtitle}>
          {listTab === 'cron'
            ? t('drawer.noReportsSubtitle')
            : t('drawer.noChatsSubtitle')}
        </Text>
      </Pressable>
    ),
    [listTab, styles.emptyBox, styles.emptySubtitle, styles.emptyTitle, t],
  )

  const handleOpenCronJob = useCallback((job: string) => {
    void Haptics.selectionAsync().catch(() => {})
    Keyboard.dismiss()
    setContextMenu(null)
    setCronJob(job)
  }, [])
  const cronRunsLabel = useCallback((count: number) => t('drawer.cronRuns', { count }), [t])

  const renderSectionHeader = useCallback(
    ({ section }: { section: SessionSection }) =>
      section.title == null ? null : <Text style={styles.sectionHeader}>{section.title}</Text>,
    [styles.sectionHeader],
  )

  const rowRenderStateRef = useRef({
    actionLabels,
    contextMenuId: contextMenu?.row.id ?? null,
    cronRunsLabel,
    fallbackTitle,
    handleLongPressSession,
    handleOpenCronJob,
    handleSelectSession,
    palette,
    pinnedSet,
    resolveRowLiveState,
    storedSessionId,
    visible,
    windowWidth,
  })
  rowRenderStateRef.current = {
    actionLabels,
    contextMenuId: contextMenu?.row.id ?? null,
    cronRunsLabel,
    fallbackTitle,
    handleLongPressSession,
    handleOpenCronJob,
    handleSelectSession,
    palette,
    pinnedSet,
    resolveRowLiveState,
    storedSessionId,
    visible,
    windowWidth,
  }

  const handleSelectRow = useCallback((row: SessionListRow) => {
    void rowRenderStateRef.current.handleSelectSession(row)
  }, [])

  const handleLongPressRow = useCallback(
    (row: SessionListRow, layout: Parameters<typeof handleLongPressSession>[1]) => {
      rowRenderStateRef.current.handleLongPressSession(row, layout)
    },
    [],
  )

  const renderSessionItem = useCallback(
    ({ item, section }: { item: DrawerItem; section: SessionSection }) => {
      const ctx = rowRenderStateRef.current
      if ('kind' in item) {
        return (
          <DrawerJobRow
            item={item}
            palette={ctx.palette}
            countLabel={ctx.cronRunsLabel(item.count)}
            onSelect={ctx.handleOpenCronJob}
          />
        )
      }
      const isCurrent =
        item.id === ctx.storedSessionId ||
        (Boolean(item.resolved_id) && item.resolved_id === ctx.storedSessionId)
      const isPinned =
        ctx.pinnedSet.has(item.id) ||
        (item.resolved_id != null && ctx.pinnedSet.has(item.resolved_id))
      const liveState = ctx.resolveRowLiveState(item)
      const isHighlighted = ctx.contextMenuId === item.id

      return (
        <DrawerSessionRow
          item={item}
          titleOverride={section.title == null ? cronRunLabel(item.title) : undefined}
          isCurrent={isCurrent}
          isPinned={isPinned}
          isHighlighted={isHighlighted}
          liveState={liveState}
          drawerVisible={ctx.visible}
          drawerWidth={ctx.windowWidth}
          palette={ctx.palette}
          fallbackTitle={ctx.fallbackTitle}
          actionLabels={ctx.actionLabels}
          onSelect={handleSelectRow}
          onLongPress={handleLongPressRow}
        />
      )
    },
    [handleLongPressRow, handleSelectRow],
  )

  return (
    <View
      style={StyleSheet.absoluteFill}
      pointerEvents={visible ? 'box-none' : 'none'}
    >
      <GestureDetector gesture={panGesture}>
        <View
          pointerEvents={visible ? 'auto' : 'none'}
          style={styles.drawer}
        >
          {blurMounted ? (
            <Animated.View
              pointerEvents="none"
              style={[StyleSheet.absoluteFill, blurVeilAnimatedStyle]}
            >
              <BlurView
                intensity={90}
                tint={palette.blurTint}
                style={StyleSheet.absoluteFill}
              />
              <View style={styles.drawerTint} />
            </Animated.View>
          ) : null}

          <Animated.View
            style={[
              styles.contentLayer,
              {
                paddingTop: Math.max(insets.top, 20) + 18,
              },
              contentAnimatedStyle,
            ]}
          >

          {listTab === 'cron' ? (
            <View style={styles.subHeaderRow}>
              <Pressable
                style={({ pressed }) => [
                  styles.navBackBtn,
                  pressed && styles.rowPressed,
                ]}
                onPress={() => {
                  Keyboard.dismiss()
                  setContextMenu(null)
                  setSearchQuery('')
                  setSearchOpen(false)
                  // Inside a job: back returns to the job list; there, to the chats.
                  if (openCronJob) setCronJob(null)
                  else setListTab('chats')
                }}
                hitSlop={10}
                accessibilityRole="button"
              >
                <Feather
                  name="chevron-left"
                  size={21}
                  color={palette.textPrimary}
                />
                <Text style={styles.navBackLabel}>
                  {t(openCronJob ? 'drawer.reportsPill' : 'drawer.chatsPill')}
                </Text>
              </Pressable>
              <Text style={styles.subPageTitle} numberOfLines={1}>
                {openCronJob ?? t('drawer.reportsPill')}
              </Text>
            </View>
          ) : (
            <View style={styles.topNavGroup}>
              <Pressable
                style={({ pressed }) => [
                  styles.topNavItem,
                  pressed && styles.rowPressed,
                ]}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {})
                  Keyboard.dismiss()
                  setContextMenu(null)
                  setSearchOpen(false)
                  setSearchQuery('')
                  onClose()
                }}
                accessibilityRole="button"
              >
                <Feather
                  name="home"
                  size={20}
                  color={palette.textPrimary}
                />
                <Text style={styles.topNavLabel}>
                  {t('drawer.chatsPill')}
                </Text>
              </Pressable>

              <Pressable
                style={({ pressed }) => [
                  styles.topNavItem,
                  pressed && styles.rowPressed,
                ]}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {})
                  Keyboard.dismiss()
                  setContextMenu(null)
                  setSearchOpen(false)
                  setSearchQuery('')
                  setListTab('cron')
                }}
                accessibilityRole="button"
              >
                <Feather
                  name="clock"
                  size={20}
                  color={palette.textPrimary}
                />
                <Text style={styles.topNavLabel}>
                  {t('drawer.reportsPill')}
                </Text>
                {cronCount > 0 ? (
                  <View style={styles.countBadge}>
                    <Text style={styles.countBadgeText}>{cronCount}</Text>
                  </View>
                ) : null}
              </Pressable>
            </View>
          )}

          {sessionsError ? (
            <Pressable
              style={styles.sessionsErrorBanner}
              onPress={() => {
                void Haptics.selectionAsync().catch(() => {})
                clearSessionsError()
              }}
              accessibilityRole="button"
              accessibilityLabel={t('common.dismiss')}
            >
              <Feather name="alert-circle" size={13} color={palette.danger} />
              <Text style={styles.sessionsErrorText} numberOfLines={2}>
                {translateError(sessionsError)}
              </Text>
              <Feather name="x" size={13} color={palette.textMuted} />
            </Pressable>
          ) : null}

          <SectionList
            sections={sections}
            extraData={listExtraData}
            keyExtractor={extractSessionKey}
            style={styles.sessionList}
            stickySectionHeadersEnabled={false}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            contentContainerStyle={listContentContainerStyle}
            showsVerticalScrollIndicator={false}
            onEndReached={canLoadOlder ? loadOlder : undefined}
            onEndReachedThreshold={0.25}
            ListFooterComponent={listFooterNode}
            ListEmptyComponent={listEmptyNode}
            renderSectionHeader={renderSectionHeader}
            renderItem={renderSessionItem}
          />

          <LinearGradient
            pointerEvents="none"
            colors={bottomFadeColors}
            locations={[0, 0.25, 0.62, 1]}
            style={[
              styles.bottomFade,
              { height: Math.max(insets.bottom, 12) + 96 },
            ]}
          />
          </Animated.View>

          {visible ? (
            <Animated.View
              pointerEvents="box-none"
              style={[
                styles.floatingDock,
                {
                  bottom:
                    searchOpen && keyboardInset > 0
                      ? keyboardInset + 10
                      : Math.max(insets.bottom, 12) + 4,
                },
                dockAnimatedStyle,
              ]}
            >
            {searchOpen ? (
              <GlassSurface
                palette={palette}
                borderRadius={24}
                style={styles.dockSearchSurface}
              >
                <View style={styles.dockSearchInner}>
                  <Feather
                    name="search"
                    size={16}
                    color={palette.textSecondary}
                  />
                  <TextInput
                    style={styles.searchInput}
                    value={searchQuery}
                    onChangeText={setSearchQuery}
                    placeholder={t('drawer.searchPlaceholder')}
                    placeholderTextColor={palette.textMuted}
                    autoCapitalize="none"
                    autoFocus
                    returnKeyType="search"
                  />
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t('chat.clearSearch')}
                    onPress={() => {
                      Keyboard.dismiss()
                      setSearchQuery('')
                      setSearchOpen(false)
                    }}
                    hitSlop={10}
                    style={styles.clearSearchBtn}
                  >
                    <Feather
                      name="x"
                      size={16}
                      color={palette.textSecondary}
                    />
                  </Pressable>
                </View>
              </GlassSurface>
            ) : (
              <View style={styles.dockRow}>
                <Pressable
                  style={({ pressed }) => [
                    styles.newPillBtn,
                    pressed && styles.rowPressed,
                  ]}
                  onPress={handleNewChat}
                  hitSlop={6}
                  accessibilityRole="button"
                  accessibilityLabel={t('chat.newChat')}
                  testID="drawer-new-chat"
                >
                  <Feather
                    name="edit"
                    size={17}
                    color={palette.background}
                  />
                  <Text style={styles.newPillText}>{t('drawer.newPill')}</Text>
                </Pressable>

                <GlassSurface
                  palette={palette}
                  borderRadius={24}
                  style={styles.utilityPillShadow}
                >
                  <View style={styles.utilityPillInner}>
                    <Pressable
                      style={({ pressed }) => [
                        styles.utilityIconBtn,
                        pressed && styles.rowPressed,
                      ]}
                      onPress={() => {
                        void Haptics.selectionAsync().catch(() => {})
                        setSearchOpen(true)
                      }}
                      hitSlop={6}
                      accessibilityRole="button"
                      accessibilityLabel={t('drawer.searchLabel')}
                      testID="drawer-search"
                    >
                      <Feather
                        name="search"
                        size={18}
                        color={palette.textPrimary}
                      />
                    </Pressable>
                    <Pressable
                      style={({ pressed }) => [
                        styles.utilityIconBtn,
                        pressed && styles.rowPressed,
                      ]}
                      onPress={() => {
                        void Haptics.selectionAsync().catch(() => {})
                        Keyboard.dismiss()
                        setContextMenu(null)
                        onClose()
                        router.push('/settings')
                      }}
                      hitSlop={6}
                      accessibilityRole="button"
                      accessibilityLabel={t('drawer.settingsTitle')}
                      testID="drawer-settings"
                    >
                      <Feather
                        name="settings"
                        size={18}
                        color={palette.textPrimary}
                      />
                    </Pressable>
                  </View>
                </GlassSurface>
              </View>
            )}
            </Animated.View>
          ) : null}
        </View>
      </GestureDetector>

      {contextMenu ? (
        <SessionContextMenu
          target={contextMenu}
          insetTop={insets.top}
          insetBottom={insets.bottom}
          palette={palette}
          listTab={listTab}
          editingTitle={editingTitle}
          pinnedIds={pinnedIds}
          client={client}
          profile={profile}
          overlayAnimatedStyle={menuOverlayAnimatedStyle}
          cardAnimatedStyle={menuCardAnimatedStyle}
          onChangeTitle={setEditingTitle}
          onStartRename={() => {
            setContextMenu((prev) =>
              prev ? { ...prev, isRenaming: true } : null,
            )
          }}
          onCommitRename={handleCommitRename}
          onTogglePin={togglePinSession}
          onFork={handleForkSession}
          onRequestDelete={handleRequestDelete}
          onClose={closeContextMenu}
        />
      ) : null}
    </View>
  )
})

function createStyles(palette: ThemePalette) {
  return StyleSheet.create({
    drawer: {
      ...StyleSheet.absoluteFill,
      backgroundColor: 'transparent',
      zIndex: 100,
    },
    drawerTint: {
      ...StyleSheet.absoluteFill,
      backgroundColor: palette.sidebarOverlayBg,
    },
    contentLayer: {
      flex: 1,
      paddingHorizontal: 20,
    },
    topNavGroup: {
      gap: 12,
      paddingHorizontal: 8,
      marginBottom: 16,
    },
    topNavItem: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 15,
      minHeight: 40,
      paddingVertical: 4,
    },
    topNavLabel: {
      ...typography.titleMd,
      fontSize: 19,
      lineHeight: 23,
      fontWeight: '500',
      letterSpacing: -0.25,
      color: palette.textPrimary,
    },
    subHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      minHeight: 40,
      marginBottom: 12,
      paddingHorizontal: 4,
    },
    navBackBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingVertical: 6,
      paddingRight: 8,
      borderRadius: 10,
      borderCurve: 'continuous',
    },
    navBackLabel: {
      ...typography.bodyMedium,
      fontSize: 16,
      color: palette.textPrimary,
      fontWeight: '500',
    },
    subPageTitle: {
      ...typography.bodyMedium,
      fontSize: 16,
      fontWeight: '600',
      color: palette.textSecondary,
    },
    searchInput: {
      flex: 1,
      ...typography.body,
      fontSize: 15.5,
      color: palette.textPrimary,
      paddingVertical: 0,
    },
    clearSearchBtn: {
      width: 28,
      height: 28,
      borderRadius: 14,
      alignItems: 'center',
      justifyContent: 'center',
    },
    countBadge: {
      backgroundColor: palette.vibrantPillFill,
      borderRadius: 999,
      paddingHorizontal: 8,
      paddingVertical: 2,
      minWidth: 24,
      alignItems: 'center',
    },
    countBadgeText: {
      ...typography.caption,
      fontSize: 12,
      fontVariant: ['tabular-nums'],
      color: palette.textSecondary,
      fontWeight: '600',
    },
    sessionList: {
      flex: 1,
    },
    loadOlder: {
      minHeight: 44,
      alignItems: 'center',
      justifyContent: 'center',
    },
    sessionsErrorBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      marginBottom: 6,
      paddingHorizontal: 10,
      paddingVertical: 8,
      borderRadius: 12,
      borderCurve: 'continuous',
      backgroundColor: palette.surfaceSubtle,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: palette.danger,
    },
    sessionsErrorText: {
      ...typography.caption,
      flex: 1,
      color: palette.danger,
    },
    listContent: {
      paddingTop: 2,
    },
    emptyListContent: {
      flexGrow: 1,
      justifyContent: 'center',
      paddingBottom: 96,
    },
    emptyBox: {
      flex: 1,
      paddingVertical: spacing.xxl,
      paddingHorizontal: spacing.lg,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 4,
    },
    emptyTitle: {
      ...typography.bodyMedium,
      fontSize: 15,
      fontWeight: '600',
      color: palette.textPrimary,
    },
    emptySubtitle: {
      ...typography.caption,
      fontSize: 13,
      color: palette.textMuted,
      textAlign: 'center',
    },
    sectionHeader: {
      ...typography.caption,
      fontSize: 12,
      fontWeight: '600',
      color: palette.textMuted,
      paddingHorizontal: 8,
      paddingTop: 12,
      paddingBottom: 4,
    },
    rowPressed: {
      opacity: 0.72,
    },
    bottomFade: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      zIndex: 8,
    },
    floatingDock: {
      position: 'absolute',
      left: 20,
      right: 20,
      zIndex: 12,
    },
    dockRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
    },
    newPillBtn: {
      height: 48,
      paddingHorizontal: 18,
      borderRadius: 24,
      borderCurve: 'continuous',
      backgroundColor: palette.accent,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      shadowColor: '#000000',
      shadowOpacity: 0.22,
      shadowRadius: 14,
      shadowOffset: { width: 0, height: 6 },
      elevation: 8,
    },
    newPillText: {
      ...typography.bodyMedium,
      fontSize: 16,
      fontWeight: '600',
      color: palette.background,
    },
    utilityPillShadow: {
      shadowColor: '#000000',
      shadowOpacity: 0.22,
      shadowRadius: 14,
      shadowOffset: { width: 0, height: 6 },
      elevation: 8,
    },
    utilityPillInner: {
      height: 48,
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: 6,
      gap: 2,
    },
    utilityIconBtn: {
      width: 44,
      height: 44,
      borderRadius: 22,
      alignItems: 'center',
      justifyContent: 'center',
    },
    dockSearchSurface: {
      width: '100%',
      shadowColor: '#000000',
      shadowOpacity: 0.24,
      shadowRadius: 16,
      shadowOffset: { width: 0, height: 6 },
      elevation: 10,
    },
    dockSearchInner: {
      height: 48,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingHorizontal: 16,
    },
  })
}
