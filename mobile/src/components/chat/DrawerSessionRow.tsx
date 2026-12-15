import React, { useEffect, useRef } from 'react'
import {
  type GestureResponderEvent,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated'
import Feather from '@expo/vector-icons/Feather'

import type { SessionContextMenuTarget } from '@/components/chat/SessionContextMenu'
import type { SessionListRow } from '@/core/gateway/protocol'
import type { CronJobRow } from '@/core/gateway/sessionRows'
import { type ThemePalette, typography } from '@/core/theme/tokens'
import type { SessionLiveBadgeState } from '@/store/useSessionsStore'

const styleCache = new WeakMap<ThemePalette, ReturnType<typeof createStyles>>()

function getStyles(palette: ThemePalette) {
  let cached = styleCache.get(palette)
  if (!cached) {
    cached = createStyles(palette)
    styleCache.set(palette, cached)
  }
  return cached
}

function PulsingAgentBadge({
  active,
  state,
  palette,
  dotStyleBase,
}: {
  active: boolean
  state: SessionLiveBadgeState
  palette: ThemePalette
  dotStyleBase: ReturnType<typeof createStyles>['liveDot']
}) {
  const pulse = useSharedValue(1)

  useEffect(() => {
    if (!active) {
      cancelAnimation(pulse)
      pulse.value = 1
      return
    }
    pulse.value = withRepeat(
      withSequence(
        withTiming(0.28, { duration: 680 }),
        withTiming(1, { duration: 680 }),
      ),
      -1,
      false,
    )
    return () => {
      cancelAnimation(pulse)
    }
  }, [active, pulse])

  const dotStyle = useAnimatedStyle(() => ({
    opacity: pulse.value,
  }))

  const color = state === 'waiting' ? palette.warning : palette.success

  return (
    <Animated.View
      style={[dotStyleBase, { backgroundColor: color }, dotStyle]}
    />
  )
}

export const DrawerSessionRow = React.memo(function DrawerSessionRow({
  item,
  titleOverride,
  isCurrent,
  isPinned,
  isHighlighted,
  liveState,
  drawerVisible,
  drawerWidth,
  palette,
  fallbackTitle,
  actionLabels,
  onSelect,
  onLongPress,
}: {
  item: SessionListRow
  /** Stands in for the title under a header that already names the job: a cron run shows its stamp. */
  titleOverride?: string
  isCurrent: boolean
  isPinned: boolean
  isHighlighted: boolean
  liveState: SessionLiveBadgeState | null
  drawerVisible: boolean
  drawerWidth: number
  palette: ThemePalette
  fallbackTitle: string
  actionLabels: {
    rename: string
    pin: string
    fork: string
    archive: string
    delete: string
  }
  onSelect: (row: SessionListRow) => void | Promise<void>
  onLongPress: (
    row: SessionListRow,
    rect: SessionContextMenuTarget['rect'],
  ) => void
}) {
  const rowRef = useRef<React.ComponentRef<typeof View>>(null)
  const styles = getStyles(palette)

  const openMenu = (e?: GestureResponderEvent) => {
    const fallbackY = e?.nativeEvent?.pageY ?? 220
    const node = rowRef.current
    if (node && typeof node.measureInWindow === 'function') {
      node.measureInWindow((x, y, width, height) => {
        if (width > 0 && height > 0) {
          onLongPress(item, { x, y, width, height })
        } else {
          onLongPress(item, {
            x: 14,
            y: fallbackY - 22,
            width: drawerWidth - 28,
            height: 44,
          })
        }
      })
      return
    }
    onLongPress(item, {
      x: 14,
      y: fallbackY - 22,
      width: drawerWidth - 28,
      height: 44,
    })
  }

  return (
    <View ref={rowRef} collapsable={false}>
      <Pressable
        style={({ pressed }) => [
          styles.sessionRow,
          isCurrent && styles.sessionRowActive,
          isHighlighted && styles.sessionRowHighlighted,
          pressed && styles.rowPressed,
        ]}
        onPress={() => onSelect(item)}
        onLongPress={openMenu}
        accessibilityRole="button"
        accessibilityActions={[
          { name: 'rename', label: actionLabels.rename },
          { name: 'pin', label: actionLabels.pin },
          { name: 'fork', label: actionLabels.fork },
          { name: 'archive', label: actionLabels.archive },
          { name: 'delete', label: actionLabels.delete },
        ]}
        onAccessibilityAction={(e) => {
          if (
            ['rename', 'pin', 'fork', 'archive', 'delete'].includes(
              e.nativeEvent.actionName,
            )
          ) {
            openMenu()
          }
        }}
        delayLongPress={260}
      >
        <Text
          style={[
            styles.sessionTitle,
            (isCurrent || Boolean(liveState)) && styles.sessionTitleActive,
          ]}
          numberOfLines={1}
        >
          {titleOverride || item.title || item.preview?.slice(0, 42) || fallbackTitle}
        </Text>

        <View style={styles.rowRightMeta}>
          {liveState ? (
            <PulsingAgentBadge
              active={drawerVisible}
              state={liveState}
              palette={palette}
              dotStyleBase={styles.liveDot}
            />
          ) : null}
          {isPinned ? (
            <Feather name="bookmark" size={12} color={palette.textMuted} />
          ) : null}
        </View>
      </Pressable>
    </View>
  )
})

/** One line per cron job on the Cron tab: the job, its report count and a disclosure chevron. */
export const DrawerJobRow = React.memo(function DrawerJobRow({
  item,
  palette,
  countLabel,
  onSelect,
}: {
  item: CronJobRow
  palette: ThemePalette
  /** What a screen reader says for the count, e.g. "51 runs". */
  countLabel: string
  onSelect: (job: string) => void
}) {
  const styles = getStyles(palette)
  return (
    <Pressable
      style={({ pressed }) => [styles.sessionRow, pressed && styles.rowPressed]}
      onPress={() => onSelect(item.job)}
      accessibilityRole="button"
      accessibilityLabel={`${item.job}, ${countLabel}`}
    >
      <Text style={styles.sessionTitle} numberOfLines={1}>
        {item.job}
      </Text>
      <View style={styles.rowRightMeta}>
        <Text style={styles.rowCount}>{item.count}</Text>
        <Feather name="chevron-right" size={14} color={palette.textMuted} />
      </View>
    </Pressable>
  )
})

function createStyles(palette: ThemePalette) {
  return StyleSheet.create({
    sessionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      minHeight: 38,
      paddingVertical: 8,
      paddingHorizontal: 8,
      borderRadius: 10,
      borderCurve: 'continuous',
      marginBottom: 1,
      gap: 8,
    },
    sessionRowActive: {
      backgroundColor: palette.surfaceSubtle,
    },
    sessionRowHighlighted: {
      backgroundColor: palette.surfaceElevated,
    },
    rowPressed: {
      opacity: 0.72,
    },
    sessionTitle: {
      ...typography.body,
      fontSize: 14.5,
      lineHeight: 20,
      color: palette.textPrimary,
      flex: 1,
    },
    sessionTitleActive: {
      color: palette.textPrimary,
      fontWeight: '600',
    },
    rowRightMeta: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      flexShrink: 0,
    },
    rowCount: {
      ...typography.caption,
      fontSize: 13,
      color: palette.textMuted,
      fontVariant: ['tabular-nums'],
    },
    liveDot: {
      width: 7,
      height: 7,
      borderRadius: 3.5,
    },
  })
}
