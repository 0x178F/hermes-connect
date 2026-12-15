import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  AppState,
  FlatList,
  Keyboard,
  type ListRenderItem,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import { Gesture, GestureDetector } from 'react-native-gesture-handler'
import { KeyboardAvoidingView } from 'react-native-keyboard-controller'
import Animated, {
  FadeIn,
  FadeOut,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import Feather from '@expo/vector-icons/Feather'
import * as Haptics from 'expo-haptics'

import {
  computeInvertedScrollState,
  MVCP_LOCKED,
} from '@/core/chatScroll'
import { PERMANENT_ENCRYPTION_ERRORS, useGateway } from '@/runtime/GatewayProvider'
import { useTranslation } from '@/core/i18n'
import {
  type ThemePalette,
  spacing,
  typography,
  useEffectivePalette,
} from '@/core/theme/tokens'
import { ApprovalCard } from '@/components/chat/ApprovalCard'
import { ChatDrawerPanGestureContext } from '@/components/chat/ChatGestureContext'
import { ChatHeader } from '@/components/chat/ChatHeader'
import { ClarifyCard } from '@/components/chat/ClarifyCard'
import { Composer } from '@/components/chat/Composer'
import { MessageBubble } from '@/components/chat/MessageBubble'
import { ModelPickerModal } from '@/components/chat/ModelPickerModal'
import { DRAWER_WIDTH, DrawerSidebar } from '@/components/chat/DrawerSidebar'
import { InteractiveGlassCapsule } from '@/components/ui/InteractiveGlassCapsule'
import { useChatStore } from '@/store/useChatStore'
import {
  effortLabelKey,
  formatModelDisplayName,
  getModelCapabilities,
  resolveEffectiveEffort,
} from '@/store/models'
import type { ChatMessageItem } from '@/store/transcript'
import { useSettingsStore } from '@/store/useSettingsStore'

const extractMessageKey = (item: ChatMessageItem) => item.renderKey ?? item.id

export function ChatScreen({ isFocused = true }: { isFocused?: boolean } = {}) {
  const insets = useSafeAreaInsets()
  const { t } = useTranslation()
  const { client, connectionState, encryptionError, reconnectNow } = useGateway()
  const hasPermanentEncryptionError = Boolean(
    encryptionError && PERMANENT_ENCRYPTION_ERRORS.has(encryptionError),
  )
  const profile = useSettingsStore((s) => s.profile)
  const appTheme = useSettingsStore((s) => s.appTheme)
  const palette = useEffectivePalette(appTheme)
  const styles = useMemo(() => createStyles(palette), [palette])

  const sessionInfo = useChatStore((s) => s.sessionInfo)
  const modelInventory = useChatStore((s) => s.modelInventory)
  const messages = useChatStore((s) => s.messages)
  const isStreaming = useChatStore((s) => s.isStreaming)
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const storedSessionId = useChatStore((s) => s.storedSessionId)
  const activeWorkers = useChatStore((s) => s.activeWorkers)
  const [workersExpanded, setWorkersExpanded] = useState(false)
  const hasActiveWorkers = activeWorkers.length > 0

  const workerSyncRef = useRef<{
    activeSessionId: string | null
    storedSessionId: string | null
    client: typeof client
    connectionState: typeof connectionState
    profile: string
    isStreaming: boolean
  } | null>(null)
  useEffect(() => {
    const prev = workerSyncRef.current
    workerSyncRef.current = {
      activeSessionId,
      storedSessionId,
      client,
      connectionState,
      profile,
      isStreaming,
    }
    if (connectionState !== 'open' || !activeSessionId) return
    const scopeChanged =
      !prev ||
      prev.activeSessionId !== activeSessionId ||
      prev.storedSessionId !== storedSessionId ||
      prev.client !== client ||
      prev.connectionState !== connectionState ||
      prev.profile !== profile
    const streamJustSettled =
      Boolean(prev?.isStreaming) &&
      !isStreaming &&
      prev?.activeSessionId === activeSessionId
    if (scopeChanged || streamJustSettled) {
      void useChatStore.getState().refreshActiveWorkers(client, profile)
    }
  }, [activeSessionId, client, connectionState, isStreaming, profile, storedSessionId])

  useEffect(() => {
    // Only poll while focused and a turn is streaming or background workers are running.
    if (
      !isFocused ||
      connectionState !== 'open' ||
      !activeSessionId ||
      (!isStreaming && !hasActiveWorkers)
    ) {
      return
    }
    const timer = setInterval(() => {
      if (AppState.currentState !== 'active') return
      void useChatStore.getState().refreshActiveWorkers(client, profile)
    }, 10_000)
    return () => clearInterval(timer)
  }, [
    activeSessionId,
    client,
    connectionState,
    hasActiveWorkers,
    isFocused,
    isStreaming,
    profile,
  ])

  const isSwitchingSession = useChatStore((s) => s.isSwitchingSession)
  const isCronSession = useChatStore((s) => s.isCronSession)
  const isLoadingOlderMessages = useChatStore((s) => s.isLoadingOlderMessages)
  const hasOlderMessages = useChatStore(
    (s) =>
      s.olderMessagesCursor !== null &&
      (typeof s.olderMessagesCursor === 'string' ||
        s.rawMessageCount > s.messages.length),
  )
  const reasoningEffort = useChatStore((s) => s.reasoningEffort)
  const pendingApproval = useChatStore((s) => s.pendingApproval)
  const pendingClarify = useChatStore((s) => s.pendingClarify)

  const sendMessage = useChatStore((s) => s.sendMessage)
  const rewindToMessage = useChatStore((s) => s.rewindToMessage)
  const loadOlderMessages = useChatStore((s) => s.loadOlderMessages)
  const attachImage = useChatStore((s) => s.attachImage)
  const attachFile = useChatStore((s) => s.attachFile)
  const interruptTurn = useChatStore((s) => s.interruptTurn)
  const respondApproval = useChatStore((s) => s.respondApproval)
  const respondClarify = useChatStore((s) => s.respondClarify)
  const refreshModelInventory = useChatStore((s) => s.refreshModelInventory)

  const [drawerOpen, setDrawerOpen] = useState(false)
  const [modelPickerOpen, setModelPickerOpen] = useState(false)
  const [editingTarget, setEditingTarget] = useState<{
    rowId: number
    text: string
    key: number
  } | null>(null)
  const editNonceRef = useRef(0)
  const [isScrolledUp, setIsScrolledUp] = useState(false)
  const [showScrollToBottom, setShowScrollToBottom] = useState(false)
  const isScrolledUpRef = useRef(false)

  const drawerTranslateX = useSharedValue(-DRAWER_WIDTH)
  const drawerDragStartX = useSharedValue(-DRAWER_WIDTH)
  const sheetDepth = useSharedValue(0)
  const listRef = useRef<FlatList<ChatMessageItem>>(null)

  useEffect(() => {
    sheetDepth.value = withSpring(modelPickerOpen ? 1 : 0, {
      duration: 280,
      dampingRatio: 0.88,
      overshootClamping: true,
    })
  }, [modelPickerOpen, sheetDepth])

  const chatDepthStyle = useAnimatedStyle(() => {
    const drawerProgress = Math.max(
      0,
      Math.min(1, (DRAWER_WIDTH + drawerTranslateX.value) / DRAWER_WIDTH),
    )
    const sheetProgress = sheetDepth.value
    const scale = 1 - drawerProgress * 0.03 - sheetProgress * 0.055
    const translateX = drawerProgress * 56
    const translateY = sheetProgress * 8
    const borderRadius = sheetProgress * 22
    return {
      opacity: 1 - drawerProgress * 0.35,
      borderRadius,
      overflow: borderRadius > 0.5 ? 'hidden' : 'visible',
      transform: [{ translateX }, { translateY }, { scale }],
    }
  })

  const sessionListKey = storedSessionId ?? activeSessionId ?? 'blank'
  useEffect(() => {
    isScrolledUpRef.current = false
    setIsScrolledUp(false)
    setShowScrollToBottom(false)
    setEditingTarget(null)
  }, [sessionListKey])

  useEffect(() => {
    if (isStreaming || isCronSession) {
      setEditingTarget(null)
    }
  }, [isCronSession, isStreaming])

  // Inverted list: index 0 is the newest message anchored at contentOffset.y = 0
  // (visual bottom). Short chats stay aligned to the visual top via
  // contentContainerStyle justifyContent: 'flex-end'.
  const invertedMessages = useMemo(() => {
    if (messages.length === 0) return messages
    const out = new Array<ChatMessageItem>(messages.length)
    for (let i = 0; i < messages.length; i++) {
      out[i] = messages[messages.length - 1 - i]!
    }
    return out
  }, [messages])

  const openDrawer = useCallback(() => {
    setDrawerOpen(true)
  }, [])

  const closeDrawer = useCallback(() => {
    setDrawerOpen(false)
  }, [])

  const openModelPicker = useCallback(() => {
    setModelPickerOpen(true)
  }, [])

  const closeModelPicker = useCallback(() => {
    setModelPickerOpen(false)
  }, [])

  const handleAttachImage = useCallback(
    async (base64: string, filename: string, localUri?: string) => {
      const attached = await attachImage(client, base64, filename, profile, localUri)
      return { attached }
    },
    [attachImage, client, profile],
  )

  const handleAttachFile = useCallback(
    async (dataUrl: string, filename: string) => {
      const refText = await attachFile(client, dataUrl, filename, profile)
      return { refText }
    },
    [attachFile, client, profile],
  )

  const scrollToBottom = useCallback((animated = true) => {
    isScrolledUpRef.current = false
    setIsScrolledUp(false)
    setShowScrollToBottom(false)
    listRef.current?.scrollToOffset({ offset: 0, animated })
  }, [])

  const canRewindMessages =
    connectionState === 'open' &&
    !isStreaming &&
    !isCronSession &&
    Boolean(activeSessionId)

  const handleEditMessage = useCallback((item: ChatMessageItem) => {
    if (typeof item.rowId !== 'number' || item.rowId <= 0) return
    editNonceRef.current += 1
    setEditingTarget({
      rowId: item.rowId,
      text: item.text,
      key: editNonceRef.current,
    })
  }, [])

  const handleCancelEdit = useCallback(() => {
    setEditingTarget(null)
  }, [])

  const handleSend = useCallback(
    async (text: string, image?: string | string[]) => {
      scrollToBottom(false)
      if (editingTarget) {
        const ok = await rewindToMessage(client, editingTarget.rowId, profile)
        if (!ok) return false
        setEditingTarget(null)
      }
      await sendMessage(client, text, profile, image)
      return true
    },
    [client, editingTarget, profile, rewindToMessage, scrollToBottom, sendMessage],
  )

  const emptyGreeting = useMemo(() => {
    const hour = new Date().getHours()
    if (hour >= 5 && hour < 12) return t('chat.greetingMorning')
    if (hour >= 12 && hour < 18) return t('chat.greetingAfternoon')
    return t('chat.greetingEvening')
  }, [t])

  const handleInterrupt = useCallback(() => {
    void interruptTurn(client, profile)
  }, [client, interruptTurn, profile])

  const handleScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      const next = computeInvertedScrollState(e.nativeEvent.contentOffset.y)
      if (isScrolledUpRef.current !== next.isScrolledUp) {
        isScrolledUpRef.current = next.isScrolledUp
        setIsScrolledUp(next.isScrolledUp)
      }
      setShowScrollToBottom((prev) =>
        prev === next.showScrollToBottom ? prev : next.showScrollToBottom,
      )
    },
    [],
  )

  const renderMessageItem = useCallback<ListRenderItem<ChatMessageItem>>(
    ({ item }) => (
      <MessageBubble
        item={item}
        onEditMessage={
          canRewindMessages &&
          item.role === 'user' &&
          typeof item.rowId === 'number' &&
          item.rowId > 0
            ? handleEditMessage
            : undefined
        }
      />
    ),
    [canRewindMessages, handleEditMessage],
  )

  const handleLoadOlderMessages = useCallback(() => {
    void loadOlderMessages(client, profile)
  }, [client, loadOlderMessages, profile])

  // In an inverted FlatList, ListFooterComponent renders at the visual top.
  const loadOlderTopNode = useMemo(
    () => (
      <View style={styles.loadOlderWrap}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('chat.loadOlderMessages')}
          disabled={isLoadingOlderMessages}
          style={({ pressed }) => [
            styles.loadOlderBtn,
            pressed && styles.loadOlderBtnPressed,
          ]}
          onPress={handleLoadOlderMessages}
        >
          {isLoadingOlderMessages ? (
            <ActivityIndicator size="small" color={palette.textSecondary} />
          ) : (
            <Text style={styles.loadOlderText}>
              {t('chat.loadOlderMessages')}
            </Text>
          )}
        </Pressable>
      </View>
    ),
    [
      handleLoadOlderMessages,
      isLoadingOlderMessages,
      palette.textSecondary,
      styles,
      t,
    ],
  )

  // In an inverted FlatList, ListHeaderComponent renders at the visual bottom.
  const interactiveBottomNode = useMemo(
    () => (
      <View>
        {pendingClarify ? (
          <ClarifyCard
            clarify={pendingClarify}
            onAnswer={(answer) => respondClarify(client, answer)}
          />
        ) : null}
        {pendingApproval ? (
          <ApprovalCard
            approval={pendingApproval}
            onDecision={(decision, approvalKey) =>
              respondApproval(client, decision, approvalKey)
            }
          />
        ) : null}
      </View>
    ),
    [client, pendingApproval, pendingClarify, respondApproval, respondClarify],
  )

  const dismissKeyboard = useCallback(() => {
    Keyboard.dismiss()
  }, [])

  const edgeSwipeGesture = useMemo(
    () =>
      Gesture.Pan()
        .enabled(!drawerOpen && !modelPickerOpen)
        .activeOffsetX(16)
        .failOffsetX(-16)
        .failOffsetY([-12, 12])
        .onStart(() => {
          drawerDragStartX.value = drawerTranslateX.value
          runOnJS(dismissKeyboard)()
        })
        .onUpdate((e) => {
          const nextX = Math.min(
            0,
            Math.max(-DRAWER_WIDTH, drawerDragStartX.value + e.translationX),
          )
          drawerTranslateX.value = nextX
        })
        .onEnd((e) => {
          const projectedX =
            drawerTranslateX.value +
            ((e.velocityX / 1000) * 0.998) / (1 - 0.998)
          if (
            projectedX > -DRAWER_WIDTH * 0.55 ||
            drawerTranslateX.value > -DRAWER_WIDTH * 0.72 ||
            e.velocityX > 320
          ) {
            drawerTranslateX.value = withSpring(0, {
              duration: 280,
              dampingRatio: 0.86,
              velocity: e.velocityX,
              overshootClamping: true,
            })
            runOnJS(openDrawer)()
          } else {
            drawerTranslateX.value = withSpring(-DRAWER_WIDTH, {
              duration: 240,
              dampingRatio: 1,
              velocity: e.velocityX,
              overshootClamping: true,
            })
          }
        })
        .onFinalize((_e, success) => {
          if (!success && !drawerOpen) {
            drawerTranslateX.value = withTiming(-DRAWER_WIDTH, {
              duration: 150,
            })
          }
        }),
    [
      dismissKeyboard,
      drawerDragStartX,
      drawerOpen,
      drawerTranslateX,
      modelPickerOpen,
      openDrawer,
    ],
  )

  const chatCanvasGesture = useMemo(
    () =>
      Gesture.Simultaneous(
        edgeSwipeGesture,
        Gesture.Tap()
          .enabled(!pendingClarify)
          .cancelsTouchesInView(false)
          .maxDistance(10)
          .maxDuration(220)
          .onEnd((_e, success) => {
            if (success) {
              runOnJS(dismissKeyboard)()
            }
          }),
      ),
    [dismissKeyboard, edgeSwipeGesture, pendingClarify],
  )

  useEffect(() => {
    if (connectionState === 'open' && modelInventory.length === 0) {
      void refreshModelInventory(client, profile).catch(() => {})
    }
  }, [
    client,
    connectionState,
    modelInventory.length,
    profile,
    refreshModelInventory,
  ])

  const approvalPromptKey =
    pendingApproval?.prompt_id ?? pendingApproval?.request_id ?? null
  const clarifyPromptKey =
    pendingClarify?.prompt_id ?? pendingClarify?.qid ?? null
  const hasMessages = messages.length > 0

  useEffect(() => {
    if ((approvalPromptKey || clarifyPromptKey) && hasMessages) {
      listRef.current?.scrollToOffset({ offset: 0, animated: true })
    }
  }, [approvalPromptKey, clarifyPromptKey, hasMessages])

  const currentModelLabel = useMemo(
    () =>
      formatModelDisplayName(
        sessionInfo?.model,
        sessionInfo?.provider,
        modelInventory,
      ),
    [modelInventory, sessionInfo?.model, sessionInfo?.provider, t],
  )

  const modelCaps = useMemo(
    () =>
      getModelCapabilities(
        sessionInfo?.model,
        sessionInfo?.provider,
        modelInventory,
      ),
    [modelInventory, sessionInfo?.model, sessionInfo?.provider],
  )

  const effectiveEffort = resolveEffectiveEffort(
    modelCaps.availableEfforts,
    reasoningEffort,
  )
  const headerModelLabel =
    modelCaps.supportsReasoning && effectiveEffort
      ? `${currentModelLabel} · ${t(effortLabelKey(effectiveEffort))}`
      : currentModelLabel

  const showTopOlderBtn = hasOlderMessages && connectionState === 'open'
  const showBottomCards = Boolean(pendingClarify || pendingApproval)

  return (
    <View
      style={[
        styles.safeArea,
        {
          paddingTop: insets.top,
          paddingBottom: Math.max(insets.bottom, 6),
        },
      ]}
    >
      <ModelPickerModal
        visible={modelPickerOpen}
        onClose={closeModelPicker}
      />
      <Animated.View style={[styles.listWrapper, chatDepthStyle]}>
      <KeyboardAvoidingView
        behavior="padding"
        keyboardVerticalOffset={insets.top}
        style={styles.listWrapper}
      >
        <ChatHeader
          onOpenDrawer={openDrawer}
          modelLabel={headerModelLabel}
          onOpenModelPicker={openModelPicker}
        />

        <ChatDrawerPanGestureContext.Provider value={edgeSwipeGesture}>
        <GestureDetector gesture={chatCanvasGesture}>
          <View style={styles.listWrapper}>
            {invertedMessages.length === 0 ? (
              isSwitchingSession ? (
                <View style={styles.emptyContainer}>
                  <ActivityIndicator color={palette.textMuted} />
                </View>
              ) : (
                <View style={styles.emptyContainer}>
                  <View style={styles.emptyGreetingBlock}>
                    <Text style={styles.emptyGreeting}>{emptyGreeting}</Text>
                    <Text style={styles.emptyTitle}>{t('chat.emptyTitle')}</Text>
                  </View>
                  {pendingClarify ? (
                    <ClarifyCard
                      clarify={pendingClarify}
                      onAnswer={(answer) => respondClarify(client, answer)}
                    />
                  ) : null}
                  {pendingApproval ? (
                    <ApprovalCard
                      approval={pendingApproval}
                      onDecision={(decision, approvalKey) =>
                        respondApproval(client, decision, approvalKey)
                      }
                    />
                  ) : null}
                </View>
              )
            ) : (
              <FlatList
                key={sessionListKey}
                ref={listRef}
                inverted
                data={invertedMessages}
                keyExtractor={extractMessageKey}
                renderItem={renderMessageItem}
                ListHeaderComponent={
                  showBottomCards ? interactiveBottomNode : undefined
                }
                ListFooterComponent={
                  showTopOlderBtn ? loadOlderTopNode : undefined
                }
                contentContainerStyle={styles.listContent}
                maintainVisibleContentPosition={
                  isScrolledUp ? MVCP_LOCKED : undefined
                }
                onScroll={handleScroll}
                initialNumToRender={16}
                maxToRenderPerBatch={12}
                windowSize={9}
                removeClippedSubviews={false}
                keyboardDismissMode="interactive"
                keyboardShouldPersistTaps="handled"
                scrollEventThrottle={16}
              />
            )}

            {activeWorkers.length > 0 || connectionState !== 'open' ? (
              <View pointerEvents="box-none" style={styles.statusOverlay}>
                {activeWorkers.length > 0 ? (
                  <Pressable
                    style={({ pressed }) => [
                      styles.statusBanner,
                      pressed && styles.statusPillPressed,
                    ]}
                    onPress={() => {
                      void Haptics.selectionAsync().catch(() => {})
                      setWorkersExpanded((v) => !v)
                    }}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={t('chat.workersActive', {
                      count: activeWorkers.length,
                    })}
                  >
                    <View style={styles.statusPillRow}>
                      <View
                        style={[
                          styles.liveStatusDot,
                          { backgroundColor: palette.success },
                        ]}
                      />
                      <Text
                        style={styles.workersText}
                        numberOfLines={workersExpanded ? undefined : 1}
                      >
                        {workersExpanded
                          ? activeWorkers
                              .map(
                                (w) =>
                                  `${w.kind === 'worker' ? '◆' : '◇'} ${w.label}` +
                                  (w.detail ? `  ·  ${w.detail}` : ''),
                              )
                              .join('\n')
                          : t('chat.workersActive', {
                              count: activeWorkers.length,
                            })}
                      </Text>
                      <Feather
                        name={workersExpanded ? 'chevron-down' : 'chevron-up'}
                        size={12}
                        color={palette.textMuted}
                      />
                    </View>
                  </Pressable>
                ) : null}

                {connectionState !== 'open' ? (
                  <Pressable
                    style={({ pressed }) => [
                      styles.statusBanner,
                      pressed && !hasPermanentEncryptionError && styles.statusPillPressed,
                    ]}
                    disabled={hasPermanentEncryptionError}
                    onPress={() => {
                      void Haptics.selectionAsync().catch(() => {})
                      void reconnectNow().catch(() => {})
                    }}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={
                      hasPermanentEncryptionError
                        ? t('chat.encryptionRequired')
                        : t('chat.reconnecting')
                    }
                  >
                    <View style={styles.statusPillRow}>
                      <View
                        style={[
                          styles.liveStatusDot,
                          {
                            backgroundColor: hasPermanentEncryptionError
                              ? palette.danger
                              : palette.warning,
                          },
                        ]}
                      />
                      <Text style={styles.reconnectText} numberOfLines={2}>
                        {hasPermanentEncryptionError
                          ? t('chat.encryptionRequired')
                          : t('chat.reconnecting')}
                      </Text>
                    </View>
                  </Pressable>
                ) : null}
              </View>
            ) : null}

            {showScrollToBottom && invertedMessages.length > 0 ? (
              <Animated.View
                entering={FadeIn.duration(160)}
                exiting={FadeOut.duration(120)}
                style={styles.scrollToBottomWrap}
              >
                <InteractiveGlassCapsule
                  style={styles.scrollToBottomBtn}
                  borderRadius={20}
                  hitSlop={8}
                  colorScheme={palette.scheme}
                  accessibilityLabel={t('chat.scrollToEnd')}
                  onPress={() => {
                    void Haptics.impactAsync(
                      Haptics.ImpactFeedbackStyle.Light,
                    ).catch(() => {})
                    scrollToBottom(true)
                  }}
                >
                  <Feather
                    name="arrow-down"
                    size={17}
                    color={palette.textPrimary}
                  />
                </InteractiveGlassCapsule>
              </Animated.View>
            ) : null}
          </View>
        </GestureDetector>
        </ChatDrawerPanGestureContext.Provider>

        <Composer
          isStreaming={isStreaming}
          disabled={hasPermanentEncryptionError}
          nativeMediaActive={isFocused && !drawerOpen && !modelPickerOpen}
          modelLabel={headerModelLabel}
          editingDraft={editingTarget}
          onCancelEdit={handleCancelEdit}
          onOpenModelPicker={openModelPicker}
          onAttachImage={handleAttachImage}
          onAttachFile={handleAttachFile}
          onSend={handleSend}
          onInterrupt={handleInterrupt}
        />
      </KeyboardAvoidingView>
      </Animated.View>

      <DrawerSidebar
        visible={drawerOpen}
        externalTranslateX={drawerTranslateX}
        onClose={closeDrawer}
      />
    </View>
  )
}

function createStyles(palette: ThemePalette) {
  return StyleSheet.create({
    safeArea: {
      flex: 1,
      backgroundColor: palette.background,
    },
    listWrapper: {
      flex: 1,
      position: 'relative',
    },
    // Inverted ScrollView coordinate space:
    // - paddingTop sits at local y = 0 (visual bottom, above Composer)
    // - paddingBottom sits at local y = max (visual top, below floating ChatHeader)
    // - flexGrow: 1 + justifyContent: 'flex-end' keeps short chats at the visual top
    listContent: {
      flexGrow: 1,
      justifyContent: 'flex-end',
      paddingTop: spacing.md,
      paddingBottom: 58,
    },
    statusOverlay: {
      position: 'absolute',
      left: 16,
      right: 16,
      bottom: 8,
      zIndex: 10,
      alignItems: 'center',
      gap: 6,
    },
    statusPillRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 7,
    },
    liveStatusDot: {
      width: 6,
      height: 6,
      borderRadius: 3,
      flexShrink: 0,
    },
    statusPillPressed: {
      opacity: 0.72,
    },
    statusBanner: {
      paddingHorizontal: 13,
      paddingVertical: 6,
      borderRadius: 999,
      borderCurve: 'continuous',
      backgroundColor: palette.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: palette.border,
      maxWidth: '86%',
    },
    workersText: {
      color: palette.textSecondary,
      fontSize: 12,
      fontWeight: '500',
      lineHeight: 17,
      flexShrink: 1,
    },
    reconnectText: {
      color: palette.textSecondary,
      fontSize: 12,
      fontWeight: '500',
      flexShrink: 1,
    },
    loadOlderWrap: {
      alignItems: 'center',
      paddingVertical: spacing.sm,
    },
    loadOlderBtn: {
      minHeight: 34,
      paddingHorizontal: 14,
      paddingVertical: 7,
      borderRadius: 999,
      backgroundColor: palette.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: palette.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    loadOlderBtnPressed: {
      opacity: 0.7,
    },
    loadOlderText: {
      ...typography.bodyMedium,
      fontSize: 12.5,
      color: palette.textSecondary,
    },
    scrollToBottomWrap: {
      position: 'absolute',
      right: 16,
      bottom: 12,
      zIndex: 12,
    },
    scrollToBottomBtn: {
      width: 40,
      height: 40,
      borderRadius: 20,
      borderCurve: 'continuous',
      backgroundColor: palette.glassChrome,
      alignItems: 'center',
      justifyContent: 'center',
    },
    emptyContainer: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: spacing.xl,
      paddingBottom: 40,
      gap: 20,
    },
    emptyGreetingBlock: {
      alignItems: 'center',
      gap: 6,
    },
    emptyGreeting: {
      ...typography.bodyMedium,
      fontSize: 16,
      fontWeight: '500',
      color: palette.textSecondary,
      textAlign: 'center',
    },
    emptyTitle: {
      ...typography.titleMd,
      fontSize: 25,
      lineHeight: 31,
      fontWeight: '600',
      letterSpacing: -0.4,
      color: palette.textPrimary,
      textAlign: 'center',
    },
  })
}
