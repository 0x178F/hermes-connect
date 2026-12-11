import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Image, Pressable, Share, StyleSheet, Text, View } from 'react-native'
import Animated, {
  cancelAnimation,
  FadeIn,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated'
import Feather from '@expo/vector-icons/Feather'

import { FormattedProse } from '@/components/chat/MarkdownProse'
import { ImageLightboxModal } from '@/components/media/ImageLightboxModal'
import {
  type MessageAction,
  type MessageActionAnchor,
  MessageActionMenu,
  SelectTextModal,
} from '@/components/chat/MessageActionMenu'
import { useCopyFeedback } from '@/components/ui/useCopyFeedback'
import { triggerImpactHaptic, triggerSelectionHaptic } from '@/core/haptics'
import { useTranslation } from '@/core/i18n'
import { shareLocalMediaFile } from '@/core/media/shareMedia'
import { formatElapsedDuration, formatToolStep } from '@/core/toolLabels'
import {
  type ThemePalette,
  spacing,
  typography,
  useEffectivePalette,
} from '@/core/theme/tokens'
import { useSettingsStore } from '@/store/useSettingsStore'
import type { ChatMessageItem } from '@/store/transcript'

type BubbleStyles = ReturnType<typeof createStyles>

function useKeyedState<T>(
  initial: T,
  cellKey: string,
): [T, (next: T | ((prev: T) => T)) => void] {
  const [slot, setSlot] = useState<{ key: string; value: T }>(() => ({
    key: cellKey,
    value: initial,
  }))
  const current = slot.key === cellKey ? slot.value : initial
  const setValue = useCallback(
    (next: T | ((prev: T) => T)) => {
      setSlot((prev) => {
        const base = prev.key === cellKey ? prev.value : initial
        const resolved =
          typeof next === 'function' ? (next as (p: T) => T)(base) : next
        return { key: cellKey, value: resolved }
      })
    },
    [cellKey, initial],
  )
  return [current, setValue]
}

interface MessageBubbleProps {
  item: ChatMessageItem
  onEditMessage?: (item: ChatMessageItem) => void
}

function bubblePropsEqual(
  prev: MessageBubbleProps,
  next: MessageBubbleProps,
): boolean {
  const a = prev.item
  const b = next.item
  if (Boolean(prev.onEditMessage) !== Boolean(next.onEditMessage)) {
    return false
  }
  if (a === b) return true
  if (
    (a.renderKey ?? a.id) !== (b.renderKey ?? b.id) ||
    a.rowId !== b.rowId ||
    a.role !== b.role ||
    a.text !== b.text ||
    (a.reasoning ?? '') !== (b.reasoning ?? '') ||
    Boolean(a.streaming) !== Boolean(b.streaming) ||
    Boolean(a.queued) !== Boolean(b.queued) ||
    (a.durationMs ?? 0) !== (b.durationMs ?? 0) ||
    (a.image ?? '') !== (b.image ?? '') ||
    (a.images?.length ?? 0) !== (b.images?.length ?? 0) ||
    (a.images != null && b.images != null && a.images.some((u, i) => u !== b.images?.[i]))
  ) {
    return false
  }
  const ta = a.tools
  const tb = b.tools
  if ((ta?.length ?? 0) !== (tb?.length ?? 0)) return false
  if (!ta || !tb) return true
  return ta.every(
    (t, i) =>
      t.id === tb[i]?.id &&
      t.name === tb[i]?.name &&
      t.status === tb[i]?.status &&
      t.context === tb[i]?.context,
  )
}

function StreamingPulseDot({
  color,
  accessibilityLabel,
}: {
  color: string
  accessibilityLabel: string
}) {
  const pulse = useSharedValue(1)

  useEffect(() => {
    pulse.value = withRepeat(
      withSequence(
        withTiming(0.35, { duration: 560 }),
        withTiming(1, { duration: 560 }),
      ),
      -1,
      false,
    )
    return () => {
      cancelAnimation(pulse)
    }
  }, [pulse])

  const dotStyle = useAnimatedStyle(() => ({
    opacity: pulse.value,
    transform: [{ scale: 0.86 + pulse.value * 0.14 }],
  }))

  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={accessibilityLabel}
      style={{ paddingVertical: 6 }}
    >
      <Animated.View
        style={[
          {
            width: 12,
            height: 12,
            borderRadius: 6,
            backgroundColor: color,
          },
          dotStyle,
        ]}
      />
    </View>
  )
}

export const MessageBubble = React.memo(function MessageBubble({
  item,
  onEditMessage,
}: MessageBubbleProps) {
  const { t } = useTranslation()
  const appTheme = useSettingsStore((s) => s.appTheme)
  const palette = useEffectivePalette(appTheme)
  const styles = getBubbleStyles(palette)
  const isUser = item.role === 'user'
  const cellKey = item.renderKey ?? item.id

  const [reasoningExpanded, setReasoningExpanded] = useKeyedState(
    false,
    cellKey,
  )
  const [toolsExpanded, setToolsExpanded] = useKeyedState(false, cellKey)
  const [userPreviewUri, setUserPreviewUri] = useKeyedState<string | null>(
    null,
    cellKey,
  )
  const { copied, copy } = useCopyFeedback(cellKey)
  const handleCopy = useCallback(() => copy(item.text), [copy, item.text])

  const [highlighted, setHighlighted] = useKeyedState<boolean>(false, cellKey)
  const [menuAnchor, setMenuAnchor] = useKeyedState<MessageActionAnchor | null>(
    null,
    cellKey,
  )
  const [selectTextOpen, setSelectTextOpen] = useKeyedState<boolean>(
    false,
    cellKey,
  )

  const proseScale = useSharedValue(1)
  const prevHighlightedRef = useRef(highlighted)
  useEffect(() => {
    if (prevHighlightedRef.current === highlighted) return
    prevHighlightedRef.current = highlighted
    proseScale.value = withSpring(highlighted ? 1.015 : 1, {
      duration: 240,
      dampingRatio: 0.85,
    })
  }, [highlighted, proseScale])
  const proseLiftStyle = useAnimatedStyle(() => ({
    transform: [{ scale: proseScale.value }],
  }))

  const handleLongPress = useCallback(
    (event?: { nativeEvent?: { pageX?: number; pageY?: number } }) => {
      if (!item.text) return
      setHighlighted(true)
      void triggerImpactHaptic('light')
      const touch = event?.nativeEvent
      const pointX = typeof touch?.pageX === 'number' ? touch.pageX : 0
      const pointY = typeof touch?.pageY === 'number' ? touch.pageY : 0
      setMenuAnchor({ pointX, pointY })
    },
    [item.text, setHighlighted, setMenuAnchor],
  )

  const handleCopyImmediate = useCallback(() => {
    setHighlighted(false)
    void handleCopy()
  }, [handleCopy, setHighlighted])

  const canRewind = isUser && typeof item.rowId === 'number' && item.rowId > 0

  const handleMenuDismissed = useCallback(
    (action: Exclude<MessageAction, 'copy'> | null) => {
      setMenuAnchor(null)
      setHighlighted(false)
      if (action === 'select') setSelectTextOpen(true)
      else if (action === 'share')
        void Share.share({ message: item.text ?? '' }).catch(() => {})
      else if (action === 'edit' && canRewind) onEditMessage?.(item)
    },
    [
      canRewind,
      item,
      onEditMessage,
      setHighlighted,
      setMenuAnchor,
      setSelectTextOpen,
    ],
  )

  const actionModals = (
    <>
      {menuAnchor ? (
        <MessageActionMenu
          anchor={menuAnchor}
          previewText={item.text}
          copyLabel={t('chat.copyMessage')}
          selectLabel={t('chat.selectText')}
          shareLabel={t('common.share')}
          editLabel={canRewind && onEditMessage ? t('chat.editMessage') : undefined}
          closeLabel={t('common.closeSheet')}
          onCopyImmediate={handleCopyImmediate}
          onDismissed={handleMenuDismissed}
        />
      ) : null}
      {selectTextOpen && item.text ? (
        <SelectTextModal
          text={item.text}
          title={t('chat.selectText')}
          copyLabel={t('chat.copyMessage')}
          copiedLabel={t('chat.copied')}
          closeLabel={t('common.close')}
          onClose={() => setSelectTextOpen(false)}
        />
      ) : null}
    </>
  )

  if (isUser) {
    const userImages = item.images?.length
      ? item.images
      : item.image
        ? [item.image]
        : []
    return (
      <View style={styles.userRow}>
        <Pressable
          onLongPress={item.text ? handleLongPress : undefined}
          delayLongPress={360}
          accessibilityActions={
            item.text
              ? [
                  ...(canRewind && onEditMessage
                    ? [{ name: 'edit', label: t('chat.editMessage') }]
                    : []),
                  { name: 'copy', label: t('chat.copyMessage') },
                  { name: 'select', label: t('chat.selectText') },
                  { name: 'share', label: t('common.share') },
                ]
              : undefined
          }
          onAccessibilityAction={(event) => {
            if (event.nativeEvent.actionName === 'copy') void handleCopy()
            else if (event.nativeEvent.actionName === 'select')
              setSelectTextOpen(true)
            else if (event.nativeEvent.actionName === 'share')
              void Share.share({ message: item.text ?? '' }).catch(() => {})
            else if (event.nativeEvent.actionName === 'edit' && canRewind)
              onEditMessage?.(item)
          }}
        >
          <Animated.View
            style={[
              styles.userBubble,
              item.queued && { opacity: 0.45 },
              highlighted && styles.userBubbleHighlighted,
              proseLiftStyle,
            ]}
          >
            {userImages.length === 1 ? (
              <Pressable
                delayLongPress={250}
                onPress={() => setUserPreviewUri(userImages[0] ?? null)}
                onLongPress={() => {
                  if (userImages[0]) void shareLocalMediaFile(userImages[0])
                }}
                accessibilityRole="imagebutton"
                accessibilityLabel={t('chat.attachedImagePreview')}
              >
                <Image
                  source={{ uri: userImages[0] }}
                  style={styles.userImage}
                  resizeMode="cover"
                />
              </Pressable>
            ) : userImages.length > 1 ? (
              <View style={styles.userImageGrid}>
                {userImages.map((uri, idx) => (
                  <Pressable
                    key={`${idx}-${uri.slice(0, 32)}`}
                    delayLongPress={250}
                    onPress={() => setUserPreviewUri(uri)}
                    onLongPress={() => {
                      void shareLocalMediaFile(uri)
                    }}
                    accessibilityRole="imagebutton"
                    accessibilityLabel={t('chat.attachedImagePreview')}
                  >
                    <Image
                      source={{ uri }}
                      style={styles.userImageThumb}
                      resizeMode="cover"
                    />
                  </Pressable>
                ))}
              </View>
            ) : null}
            {item.text ? (
              <Text style={styles.userText} selectable={false}>
                {item.text}
              </Text>
            ) : null}
          </Animated.View>
        </Pressable>
        {userImages.length > 0 && userPreviewUri ? (
          <ImageLightboxModal
            uri={userPreviewUri}
            closeLabel={t('chat.closePreview')}
            onClose={() => setUserPreviewUri(null)}
          />
        ) : null}
        {actionModals}
      </View>
    )
  }

  const displayProse = item.text
  const tools = item.tools ?? []
  const runningTools = tools.filter((tool) => tool.status === 'running')
  const showAllTools =
    toolsExpanded || tools.length <= 2 || runningTools.length > 0
  const formattedDuration =
    !item.streaming && item.durationMs && item.durationMs >= 2000
      ? formatElapsedDuration(item.durationMs, t)
      : null
  const showStandaloneWorkedCaption =
    Boolean(formattedDuration) &&
    tools.length <= 2 &&
    (tools.length > 0 || Boolean(item.reasoning))

  return (
    <View style={styles.assistantRow}>
      <Pressable
        onLongPress={handleLongPress}
        delayLongPress={360}
        accessibilityActions={[
          { name: 'copy', label: t('chat.copyMessage') },
          { name: 'select', label: t('chat.selectText') },
          { name: 'share', label: t('common.share') },
        ]}
        onAccessibilityAction={(event) => {
          if (event.nativeEvent.actionName === 'copy') void handleCopy()
          else if (event.nativeEvent.actionName === 'select')
            setSelectTextOpen(true)
          else if (event.nativeEvent.actionName === 'share')
            void Share.share({ message: item.text ?? '' }).catch(() => {})
        }}
        accessibilityHint={
          item.text && !item.streaming ? t('chat.messageActionsHint') : undefined
        }
      >
        <Animated.View
          style={[
            styles.proseArea,
            highlighted && styles.proseAreaHighlighted,
            proseLiftStyle,
          ]}
        >
          {item.reasoning ? (
            <View style={styles.reasoningContainer}>
              <Pressable
                onPress={() => {
                  void triggerSelectionHaptic()
                  setReasoningExpanded((v) => !v)
                }}
                style={({ pressed }) => [
                  styles.reasoningToggle,
                  pressed && styles.subtlePressed,
                ]}
                hitSlop={REASONING_TOGGLE_HIT_SLOP}
                accessibilityRole="button"
                accessibilityState={{ expanded: reasoningExpanded }}
              >
                <Feather
                  name={reasoningExpanded ? 'chevron-down' : 'chevron-right'}
                  size={14}
                  color={palette.textSecondary}
                />
                <Text style={styles.reasoningHeader}>
                  {t('chat.reasoningTitle')}
                </Text>
              </Pressable>
              {reasoningExpanded ? (
                <View style={styles.reasoningRail}>
                  <Text style={styles.reasoningText}>{item.reasoning}</Text>
                </View>
              ) : null}
            </View>
          ) : null}

          {tools.length > 0 ? (
            <View style={styles.toolsList}>
              {tools.length > 2 && runningTools.length === 0 ? (
                <Pressable
                  style={({ pressed }) => [
                    styles.toolsSummaryPill,
                    pressed && styles.subtlePressed,
                  ]}
                  onPress={() => {
                    void triggerSelectionHaptic()
                    setToolsExpanded((prev) => !prev)
                  }}
                  accessibilityRole="button"
                  accessibilityState={{ expanded: toolsExpanded }}
                >
                  <Feather
                    name="check-circle"
                    size={13}
                    color={palette.textSecondary}
                  />
                  <Text style={styles.toolsSummaryText} numberOfLines={1}>
                    {t('chat.toolsExecutedCount', {
                      count: tools.length,
                      names: Array.from(
                        new Set(
                          tools.map(
                            (tl) => formatToolStep(tl.name, tl.status, t).label,
                          ),
                        ),
                      )
                        .slice(0, 3)
                        .join(', '),
                    })}
                    {formattedDuration ? ` · ${formattedDuration}` : ''}
                  </Text>
                  <Feather
                    name={toolsExpanded ? 'chevron-up' : 'chevron-down'}
                    size={13}
                    color={palette.textMuted}
                  />
                </Pressable>
              ) : null}

              {showAllTools
                ? tools.map((tool) => {
                    const isRunning = tool.status === 'running'
                    const isError = tool.status === 'error'
                    const step = formatToolStep(tool.name, tool.status, t)
                    return (
                      <View key={tool.id} style={styles.toolStep}>
                        <Feather
                          name={step.icon}
                          size={13}
                          color={
                            isRunning
                              ? palette.textPrimary
                              : isError
                                ? palette.danger
                                : palette.textSecondary
                          }
                        />
                        <Text style={styles.toolName} numberOfLines={1}>
                          {step.label}
                        </Text>
                        {tool.context ? (
                          <Text style={styles.toolContext} numberOfLines={1}>
                            {tool.context}
                          </Text>
                        ) : null}
                      </View>
                    )
                  })
                : null}
            </View>
          ) : null}

          {showStandaloneWorkedCaption && formattedDuration ? (
            <Text style={styles.workedCaption}>
              {t('chat.workedFor', { duration: formattedDuration })}
            </Text>
          ) : null}

          {displayProse ? (
            <FormattedProse
              text={displayProse}
              palette={palette}
              selectable={false}
            />
          ) : item.streaming ? (
            <StreamingPulseDot
              color={palette.textPrimary}
              accessibilityLabel={t('chat.thinkingStatus')}
            />
          ) : null}
          {!item.streaming && item.text ? (
            <View style={styles.copyRow}>
              <Pressable
                onPress={handleCopy}
                hitSlop={10}
                style={({ pressed }) => [
                  styles.copyBtn,
                  pressed && styles.subtlePressed,
                ]}
                testID="message-copy-button"
                accessibilityRole="button"
                accessibilityLabel={
                  copied ? t('chat.copied') : t('chat.copyMessage')
                }
              >
                <Feather
                  name={copied ? 'check' : 'copy'}
                  size={14}
                  color={copied ? palette.textPrimary : palette.textMuted}
                />
              </Pressable>
              {copied ? (
                <Animated.Text
                  entering={FadeIn.duration(150)}
                  style={styles.copiedCaption}
                >
                  {t('chat.copied')}
                </Animated.Text>
              ) : (
                <>
                  <Pressable
                    onPress={() => {
                      void triggerSelectionHaptic()
                      void Share.share({ message: item.text ?? '' }).catch(() => {})
                    }}
                    hitSlop={10}
                    style={({ pressed }) => [
                      styles.actionIconBtn,
                      pressed && styles.subtlePressed,
                    ]}
                    accessibilityRole="button"
                    accessibilityLabel={t('common.share')}
                  >
                    <Feather name="share" size={14} color={palette.textMuted} />
                  </Pressable>
                  <Pressable
                    onPress={handleLongPress}
                    hitSlop={10}
                    style={({ pressed }) => [
                      styles.actionIconBtn,
                      pressed && styles.subtlePressed,
                    ]}
                    accessibilityRole="button"
                    accessibilityLabel={t('chat.selectText')}
                  >
                    <Feather
                      name="more-horizontal"
                      size={15}
                      color={palette.textMuted}
                    />
                  </Pressable>
                </>
              )}
            </View>
          ) : null}
        </Animated.View>
      </Pressable>

      {actionModals}
    </View>
  )
}, bubblePropsEqual)

// The toggle row is ~20pt tall visually; vertical slop lifts the touch target
// to the 44pt minimum without changing the layout.
const REASONING_TOGGLE_HIT_SLOP = { top: 12, bottom: 12, left: 8, right: 8 }

const bubbleStyleCache = new WeakMap<ThemePalette, BubbleStyles>()

function getBubbleStyles(palette: ThemePalette): BubbleStyles {
  let cached = bubbleStyleCache.get(palette)
  if (!cached) {
    cached = createStyles(palette)
    bubbleStyleCache.set(palette, cached)
  }
  return cached
}

function createStyles(palette: ThemePalette) {
  return StyleSheet.create({
    userRow: {
      width: '100%',
      paddingHorizontal: spacing.md,
      paddingTop: 10,
      paddingBottom: 5,
      alignItems: 'flex-end',
    },
    userBubble: {
      maxWidth: '82%',
      backgroundColor: palette.userBubble,
      borderRadius: 20,
      borderCurve: 'continuous',
      paddingHorizontal: 16,
      paddingVertical: 11,
    },
    userBubbleHighlighted: {
      backgroundColor: palette.surfaceSubtle,
    },
    userImage: {
      width: 200,
      aspectRatio: 1,
      borderRadius: 14,
      borderCurve: 'continuous',
      marginBottom: 4,
    },
    userImageGrid: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 6,
      marginBottom: 6,
      maxWidth: 236,
    },
    userImageThumb: {
      width: 112,
      height: 112,
      borderRadius: 12,
      borderCurve: 'continuous',
    },
    userText: {
      ...typography.body,
      color: palette.textPrimary,
    },
    assistantRow: {
      width: '100%',
      paddingHorizontal: spacing.md + 2,
      paddingTop: 4,
      paddingBottom: 12,
      gap: spacing.sm,
    },
    copyRow: {
      flexDirection: 'row',
      alignItems: 'center',
      alignSelf: 'flex-start',
      gap: 6,
      marginTop: 4,
    },
    copyBtn: {
      alignItems: 'center',
      justifyContent: 'center',
      width: 30,
      height: 30,
      marginLeft: -8,
    },
    actionIconBtn: {
      alignItems: 'center',
      justifyContent: 'center',
      width: 30,
      height: 30,
    },
    subtlePressed: {
      opacity: 0.55,
    },
    copiedCaption: {
      ...typography.caption,
      fontSize: 12,
      color: palette.textSecondary,
      marginLeft: -2,
    },
    proseArea: {
      marginHorizontal: -8,
      paddingHorizontal: 8,
      paddingVertical: 4,
      borderRadius: 12,
      borderCurve: 'continuous',
    },
    proseAreaHighlighted: {
      backgroundColor: palette.surfaceSubtle,
    },
    reasoningContainer: {
      gap: 6,
    },
    reasoningToggle: {
      flexDirection: 'row',
      alignItems: 'center',
      alignSelf: 'flex-start',
      gap: 5,
      minHeight: 20,
      paddingVertical: 2,
    },
    reasoningHeader: {
      ...typography.caption,
      color: palette.textSecondary,
      fontWeight: '600',
    },
    reasoningRail: {
      borderLeftWidth: 1.5,
      borderLeftColor: palette.border,
      paddingLeft: spacing.md,
      marginLeft: 5,
    },
    reasoningText: {
      ...typography.caption,
      fontSize: 13,
      lineHeight: 19,
      color: palette.textSecondary,
    },
    toolsList: {
      gap: 5,
      paddingVertical: 2,
    },
    toolsSummaryPill: {
      flexDirection: 'row',
      alignItems: 'center',
      alignSelf: 'flex-start',
      maxWidth: '100%',
      gap: 8,
      backgroundColor: palette.surface,
      paddingHorizontal: 12,
      paddingVertical: 7,
      borderRadius: 12,
      borderCurve: 'continuous',
    },
    toolsSummaryText: {
      ...typography.caption,
      fontSize: 13,
      color: palette.textSecondary,
      fontWeight: '500',
      flexShrink: 1,
    },
    toolStep: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      backgroundColor: palette.surface,
      alignSelf: 'flex-start',
      maxWidth: '100%',
      paddingHorizontal: 12,
      paddingVertical: 6,
      borderRadius: 12,
      borderCurve: 'continuous',
    },
    toolName: {
      ...typography.caption,
      fontSize: 12.5,
      color: palette.textPrimary,
      fontWeight: '600',
      flexShrink: 0,
    },
    toolContext: {
      ...typography.mono,
      fontSize: 11.5,
      color: palette.textMuted,
      flexShrink: 1,
    },
    workedCaption: {
      ...typography.caption,
      fontSize: 11.5,
      color: palette.textMuted,
      marginTop: 2,
      marginBottom: 4,
    },
  })
}
