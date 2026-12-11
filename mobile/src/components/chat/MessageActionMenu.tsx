import { useEffect, useRef, useState } from 'react'
import {
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native'
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated'
import { BlurView } from 'expo-blur'
import Feather from '@expo/vector-icons/Feather'

import { GlassSurface } from '@/components/ui/GlassSurface'
import { useCopyFeedback } from '@/components/ui/useCopyFeedback'
import { useSafeInsets } from '@/components/ui/useSafeInsets'
import {
  type ThemePalette,
  overlays,
  radius,
  spacing,
  typography,
  useEffectivePalette,
} from '@/core/theme/tokens'
import { useSettingsStore } from '@/store/useSettingsStore'

export interface MessageActionAnchor {
  /** Window coords of the finger that held the message: the menu grows from here. */
  pointX: number
  pointY: number
}

export type MessageAction = 'copy' | 'select' | 'share' | 'edit'

const MENU_WIDTH = 216
const ROW_HEIGHT = 46
const EDGE = 14
const POINT_GAP = 14
const ENTER = { duration: 240, dampingRatio: 0.85 }
const EXIT = { duration: 110 }
// RN unmounts the Modal host shortly after visible=false; follow-up presentations
// ('select', 'share', 'edit') wait for teardown so iOS does not drop the next sheet.
const MODAL_SETTLE_MS = 180

export function MessageActionMenu({
  anchor,
  previewText,
  copyLabel,
  selectLabel,
  shareLabel,
  editLabel,
  closeLabel,
  onCopyImmediate,
  onDismissed,
}: {
  anchor: MessageActionAnchor
  previewText?: string
  copyLabel: string
  selectLabel: string
  shareLabel: string
  editLabel?: string
  closeLabel: string
  onCopyImmediate: () => void
  onDismissed: (action: Exclude<MessageAction, 'copy'> | null) => void
}) {
  const appTheme = useSettingsStore((s) => s.appTheme)
  const palette = useEffectivePalette(appTheme)
  const styles = getStyles(palette)
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  const insets = useSafeInsets()

  const [modalVisible, setModalVisible] = useState(true)
  const pending = useRef<Exclude<MessageAction, 'copy'> | null>(null)
  const closing = useRef(false)
  const onDismissedRef = useRef(onDismissed)
  onDismissedRef.current = onDismissed
  const progress = useSharedValue(0)

  useEffect(() => {
    progress.value = withSpring(1, ENTER)
  }, [progress])

  const menuStyle = useAnimatedStyle(() => ({
    opacity: progress.value,
    transform: [{ scale: 0.86 + 0.14 * progress.value }],
  }))
  const scrimStyle = useAnimatedStyle(() => ({ opacity: progress.value }))

  const close = (action: MessageAction | null) => {
    if (closing.current) return
    closing.current = true
    if (action === 'copy') {
      onCopyImmediate()
      pending.current = null
    } else {
      pending.current = action
    }
    progress.value = withTiming(0, EXIT, () => {
      runOnJS(setModalVisible)(false)
    })
  }

  useEffect(() => {
    if (modalVisible) return
    const action = pending.current
    if (action === 'share' || action === 'select' || action === 'edit') {
      const timer = setTimeout(() => onDismissedRef.current(action), MODAL_SETTLE_MS)
      return () => clearTimeout(timer)
    }
    onDismissedRef.current(action)
    return undefined
  }, [modalVisible])

  const rows: Array<{
    action: MessageAction
    label: string
    icon: React.ComponentProps<typeof Feather>['name']
    testID: string
  }> = [
    ...(editLabel
      ? [{ action: 'edit' as const, label: editLabel, icon: 'edit-2' as const, testID: 'message-action-edit' }]
      : []),
    { action: 'copy', label: copyLabel, icon: 'copy', testID: 'message-action-copy' },
    { action: 'select', label: selectLabel, icon: 'type', testID: 'message-action-select' },
    { action: 'share', label: shareLabel, icon: 'share', testID: 'message-action-share' },
  ]
  const menuHeight = ROW_HEIGHT * rows.length + 10

  const previewSnippet = previewText?.trim()
  const previewLineCount = previewSnippet
    ? previewSnippet
        .split('\n')
        .reduce((acc, line) => acc + Math.max(1, Math.ceil(line.length / 42)), 0)
    : 0
  const previewEstHeight = previewSnippet
    ? Math.min(148, Math.max(52, previewLineCount * 21 + 26))
    : 0
  const stackHeight = previewEstHeight > 0 ? previewEstHeight + 10 + menuHeight : menuHeight

  const safeTop = Math.max(56, insets.top + 8)
  const safeBottom = Math.max(28, insets.bottom + 12)
  const left = Math.max(
    EDGE,
    Math.min(anchor.pointX - MENU_WIDTH / 2, windowWidth - MENU_WIDTH - EDGE),
  )
  const belowY = anchor.pointY + POINT_GAP
  const aboveY = anchor.pointY - menuHeight - POINT_GAP
  const opensBelow = belowY + menuHeight <= windowHeight - safeBottom
  const top = opensBelow ? belowY : Math.max(safeTop, aboveY)
  const originX = Math.max(0, Math.min(anchor.pointX - left, MENU_WIDTH))
  const transformOrigin = `${originX}px ${opensBelow ? '0px' : `${menuHeight}px`}`

  const previewTop = previewSnippet
    ? Math.max(
        safeTop,
        Math.min(
          anchor.pointY - previewEstHeight / 2,
          windowHeight - stackHeight - safeBottom,
        ),
      )
    : 0
  const anchoredMenuTop = previewSnippet
    ? previewTop + previewEstHeight + 10
    : top
  const anchoredMenuLeft = previewSnippet ? EDGE : left
  const anchoredOrigin = previewSnippet
    ? `0px 0px`
    : transformOrigin

  const list = (
    <View style={styles.list}>
      {rows.map((row, idx) => (
        <View key={row.action}>
          {idx > 0 ? <View style={styles.divider} /> : null}
          <Pressable
            style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
            onPress={() => close(row.action)}
            accessibilityRole="button"
            accessibilityLabel={row.label}
            testID={row.testID}
          >
            <Text style={styles.rowTitle}>{row.label}</Text>
            <Feather name={row.icon} size={17} color={palette.textPrimary} />
          </Pressable>
        </View>
      ))}
    </View>
  )

  return (
    <Modal
      transparent
      visible={modalVisible}
      animationType="none"
      statusBarTranslucent
      onRequestClose={() => close(null)}
    >
      <Pressable
        style={styles.scrimHit}
        onPress={() => close(null)}
        accessibilityRole="button"
        accessibilityLabel={closeLabel}
        testID="message-action-scrim"
      >
        <Animated.View pointerEvents="none" style={[styles.scrimFill, scrimStyle]}>
          <BlurView
            intensity={52}
            tint={palette.blurTint}
            style={StyleSheet.absoluteFill}
          />
          <View style={styles.scrimTint} />
        </Animated.View>
      </Pressable>
      {previewSnippet ? (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.previewWrap,
            { top: previewTop, left: EDGE, right: EDGE },
            menuStyle,
          ]}
          testID="message-action-preview"
        >
          <View style={styles.previewCard}>
            <Text style={styles.previewText} numberOfLines={6}>
              {previewSnippet}
            </Text>
          </View>
        </Animated.View>
      ) : null}
      <Animated.View
        style={[
          styles.menuWrap,
          {
            top: anchoredMenuTop,
            left: anchoredMenuLeft,
            width: MENU_WIDTH,
            transformOrigin: anchoredOrigin,
          },
          menuStyle,
        ]}
      >
        <GlassSurface palette={palette} borderRadius={radius.lg}>
          {list}
        </GlassSurface>
      </Animated.View>
    </Modal>
  )
}

/**
 * Native page-sheet modal allowing true iOS word-by-word selection via a
 * read-only multiline UITextView (`TextInput editable={false}`).
 */
export function SelectTextModal({
  text,
  title,
  copyLabel,
  copiedLabel,
  closeLabel,
  onClose,
}: {
  text: string
  title: string
  copyLabel: string
  copiedLabel: string
  closeLabel: string
  onClose: () => void
}) {
  const appTheme = useSettingsStore((s) => s.appTheme)
  const palette = useEffectivePalette(appTheme)
  const styles = getStyles(palette)
  const insets = useSafeInsets()
  const { copied: didCopy, copy } = useCopyFeedback()

  const handleCopy = () => {
    void copy(text)
  }

  return (
    <Modal
      visible
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
    >
      <View
        style={[
          styles.selectSheet,
          Platform.OS === 'android' ? { paddingTop: insets.top } : null,
        ]}
      >
        <View style={styles.selectGrabberWrap}>
          <View style={styles.selectGrabber} />
        </View>
        <View style={styles.selectHeader}>
          <Text style={styles.selectTitle}>{title}</Text>
          <View style={styles.selectHeaderActions}>
            <Pressable
              style={({ pressed }) => [
                styles.selectHeaderBtn,
                pressed && styles.selectHeaderBtnPressed,
              ]}
              onPress={handleCopy}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={didCopy ? copiedLabel : copyLabel}
              testID="select-text-copy-all"
            >
              <Feather
                name={didCopy ? 'check' : 'copy'}
                size={16}
                color={palette.textPrimary}
              />
            </Pressable>
            <Pressable
              style={({ pressed }) => [
                styles.selectHeaderBtn,
                pressed && styles.selectHeaderBtnPressed,
              ]}
              onPress={onClose}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={closeLabel}
              testID="select-text-close"
            >
              <Feather name="x" size={18} color={palette.textPrimary} />
            </Pressable>
          </View>
        </View>
        {Platform.OS === 'android' ? (
          <ScrollView
            style={styles.selectScroll}
            contentContainerStyle={styles.selectScrollContent}
          >
            <Text selectable style={styles.selectText} testID="select-text-input">
              {text}
            </Text>
          </ScrollView>
        ) : (
          <TextInput
            value={text}
            multiline
            editable={false}
            scrollEnabled
            showSoftInputOnFocus={false}
            contextMenuHidden={false}
            style={styles.selectInput}
            textAlignVertical="top"
            testID="select-text-input"
          />
        )}
      </View>
    </Modal>
  )
}

type MenuStyles = ReturnType<typeof createStyles>
const styleCache = new WeakMap<ThemePalette, MenuStyles>()

function getStyles(palette: ThemePalette): MenuStyles {
  let styles = styleCache.get(palette)
  if (!styles) {
    styles = createStyles(palette)
    styleCache.set(palette, styles)
  }
  return styles
}

function createStyles(palette: ThemePalette) {
  return StyleSheet.create({
    scrimHit: {
      ...StyleSheet.absoluteFill,
    },
    scrimFill: {
      ...StyleSheet.absoluteFill,
    },
    scrimTint: {
      ...StyleSheet.absoluteFill,
      backgroundColor: overlays.scrimSubtle,
    },
    previewWrap: {
      position: 'absolute',
      shadowColor: '#000000',
      shadowOpacity: 0.34,
      shadowRadius: 24,
      shadowOffset: { width: 0, height: 12 },
      elevation: 14,
    },
    previewCard: {
      backgroundColor: palette.surfaceElevated,
      borderRadius: radius.lg + 2,
      borderCurve: 'continuous',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: palette.glassChromeBorder,
      paddingHorizontal: 15,
      paddingVertical: 13,
    },
    previewText: {
      ...typography.body,
      fontSize: 14.5,
      lineHeight: 21,
      color: palette.textPrimary,
    },
    menuWrap: {
      position: 'absolute',
      shadowColor: '#000000',
      shadowOpacity: 0.22,
      shadowRadius: 20,
      shadowOffset: { width: 0, height: 10 },
      elevation: 12,
    },
    list: {
      paddingHorizontal: 6,
      paddingVertical: 5,
    },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      height: ROW_HEIGHT,
      paddingHorizontal: 12,
      borderRadius: radius.sm + 2,
      borderCurve: 'continuous',
    },
    rowPressed: {
      backgroundColor: palette.glassPillFill,
    },
    rowTitle: {
      ...typography.bodyMedium,
      fontSize: 15.5,
      fontWeight: '500',
      color: palette.textPrimary,
    },
    divider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: palette.border,
      marginHorizontal: 10,
    },
    selectSheet: {
      flex: 1,
      backgroundColor: palette.surface,
    },
    selectGrabberWrap: {
      alignItems: 'center',
      paddingTop: 10,
      paddingBottom: 2,
    },
    selectGrabber: {
      width: 36,
      height: 4.5,
      borderRadius: 3,
      backgroundColor: palette.textMuted,
      opacity: 0.5,
    },
    selectHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: spacing.xl,
      paddingTop: spacing.sm,
      paddingBottom: spacing.md,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: palette.border,
    },
    selectTitle: {
      ...typography.titleMd,
      color: palette.textPrimary,
    },
    selectHeaderActions: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
    },
    selectHeaderBtn: {
      width: 36,
      height: 36,
      borderRadius: 18,
      borderCurve: 'continuous',
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: palette.vibrantPillFill,
    },
    selectHeaderBtnPressed: {
      opacity: 0.72,
    },
    selectInput: {
      flex: 1,
      ...typography.body,
      fontSize: 16,
      lineHeight: 25,
      color: palette.textPrimary,
      paddingHorizontal: spacing.xl,
      paddingTop: spacing.lg,
      paddingBottom: spacing.xxl,
    },
    selectScroll: {
      flex: 1,
    },
    selectScrollContent: {
      paddingHorizontal: spacing.xl,
      paddingTop: spacing.lg,
      paddingBottom: spacing.xxl,
    },
    selectText: {
      ...typography.body,
      fontSize: 16,
      lineHeight: 25,
      color: palette.textPrimary,
    },
  })
}
