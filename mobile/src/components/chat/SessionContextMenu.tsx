import { useMemo, useRef } from 'react'
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native'
import Animated from 'react-native-reanimated'
import { BlurView } from 'expo-blur'
import Feather from '@expo/vector-icons/Feather'

import { GlassSurface } from '@/components/ui/GlassSurface'
import type { HermesGatewayClient } from '@/core/gateway/client'
import type { SessionListRow } from '@/core/gateway/protocol'
import { useTranslation } from '@/core/i18n'
import {
  overlays,
  radius,
  type ThemePalette,
  typography,
} from '@/core/theme/tokens'
import { useChatStore } from '@/store/useChatStore'
import { useSessionsStore } from '@/store/useSessionsStore'

export interface SessionContextMenuTarget {
  row: SessionListRow
  rect: { x: number; y: number; width: number; height: number }
  isRenaming?: boolean
}

interface SessionContextMenuProps {
  target: SessionContextMenuTarget
  insetTop: number
  insetBottom: number
  palette: ThemePalette
  listTab: 'chats' | 'cron'
  editingTitle: string
  pinnedIds: string[]
  client: HermesGatewayClient
  profile: string
  overlayAnimatedStyle: object
  cardAnimatedStyle: object
  onChangeTitle: (value: string) => void
  onStartRename: () => void
  onCommitRename: () => Promise<void>
  onTogglePin: (id: string) => void
  onFork: (row: SessionListRow) => Promise<void>
  onRequestDelete: (row: SessionListRow) => void
  onClose: () => void
}

const MENU_WIDTH = 224
const ROW_HEIGHT = 44
const CLUSTER_GAP = 8
const EDGE = 14

export function SessionContextMenu({
  target,
  insetTop,
  insetBottom,
  palette,
  listTab,
  editingTitle,
  pinnedIds,
  client,
  profile,
  overlayAnimatedStyle,
  cardAnimatedStyle,
  onChangeTitle,
  onStartRename,
  onCommitRename,
  onTogglePin,
  onFork,
  onRequestDelete,
  onClose,
}: SessionContextMenuProps) {
  const { t } = useTranslation()
  const styles = useMemo(() => createStyles(palette), [palette])
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  const archiveSession = useSessionsStore((s) => s.archiveSession)
  const actedRef = useRef(false)
  const runOnce = (fn: () => void) => {
    if (actedRef.current) return
    actedRef.current = true
    fn()
  }

  const row = target.row
  const isPinned =
    pinnedIds.includes(row.id) ||
    (row.resolved_id != null && pinnedIds.includes(row.resolved_id))

  const itemCount = listTab === 'chats' ? 5 : 3
  const menuHeight = itemCount * ROW_HEIGHT + 10
  const pillHeight = Math.max(44, target.rect.height || 44)
  const pillWidth = Math.min(
    Math.max(target.rect.width || 280, MENU_WIDTH),
    windowWidth - EDGE * 2,
  )
  const pillLeft = Math.max(
    EDGE,
    Math.min(target.rect.x || EDGE, windowWidth - pillWidth - EDGE),
  )

  const minTop = Math.max(insetTop + 12, 54)
  const maxBottom = windowHeight - Math.max(insetBottom, 16) - 12
  const rawPillTop = Math.max(minTop, Math.min(target.rect.y, maxBottom - pillHeight))
  const fitsBelow = rawPillTop + pillHeight + CLUSTER_GAP + menuHeight <= maxBottom
  const pillTop = fitsBelow
    ? rawPillTop
    : Math.max(minTop + menuHeight + CLUSTER_GAP, rawPillTop)
  const menuTop = fitsBelow
    ? pillTop + pillHeight + CLUSTER_GAP
    : pillTop - CLUSTER_GAP - menuHeight
  const menuOrigin = fitsBelow ? '0px 0px' : `0px ${menuHeight}px`

  const menuContent = (
    <View style={styles.popoverList}>
      <Pressable
        style={({ pressed }) => [
          styles.popoverItem,
          pressed && styles.popoverItemPressed,
        ]}
        onPress={onStartRename}
        accessibilityRole="button"
      >
        <Text style={styles.popoverText}>{t('drawer.actionRename')}</Text>
        <Feather name="edit-2" size={15} color={palette.textPrimary} />
      </Pressable>

      {listTab === 'chats' ? (
        <>
          <View style={styles.popoverHairline} />
          <Pressable
            style={({ pressed }) => [
              styles.popoverItem,
              pressed && styles.popoverItemPressed,
            ]}
            onPress={() =>
              runOnce(() => {
                const id =
                  row.resolved_id && pinnedIds.includes(row.id)
                    ? row.id
                    : (row.resolved_id ?? row.id)
                onClose()
                onTogglePin(id)
              })
            }
            accessibilityRole="button"
          >
            <Text style={styles.popoverText}>
              {isPinned ? t('drawer.actionUnpin') : t('drawer.actionPin')}
            </Text>
            <Feather name="bookmark" size={15} color={palette.textPrimary} />
          </Pressable>

          <View style={styles.popoverHairline} />
          <Pressable
            style={({ pressed }) => [
              styles.popoverItem,
              pressed && styles.popoverItemPressed,
            ]}
            onPress={() =>
              runOnce(() => {
                void onFork(row)
              })
            }
            accessibilityRole="button"
          >
            <Text style={styles.popoverText}>{t('drawer.actionFork')}</Text>
            <Feather name="git-branch" size={15} color={palette.textPrimary} />
          </Pressable>
        </>
      ) : null}

      <View style={styles.popoverHairline} />
      <Pressable
        style={({ pressed }) => [
          styles.popoverItem,
          pressed && styles.popoverItemPressed,
        ]}
        onPress={() =>
          runOnce(() => {
            const targetId = row.resolved_id ?? row.id
            onClose()
            void archiveSession(client, targetId, profile)
              .then((ok) => {
                if (!ok) return
                const chat = useChatStore.getState()
                const stillCurrent =
                  targetId === chat.storedSessionId ||
                  row.id === chat.storedSessionId ||
                  row.id === chat.activeSessionId
                if (stillCurrent) {
                  chat.resetToBlankSession(t('chat.newChat'))
                }
              })
              .catch(() => {})
          })
        }
        accessibilityRole="button"
      >
        <Text style={styles.popoverText}>{t('drawer.actionArchive')}</Text>
        <Feather name="archive" size={15} color={palette.textPrimary} />
      </Pressable>

      <View style={styles.popoverHairline} />
      <Pressable
        style={({ pressed }) => [
          styles.popoverItem,
          pressed && styles.popoverItemPressed,
        ]}
        onPress={() => runOnce(() => onRequestDelete(row))}
        accessibilityRole="button"
        testID="session-action-delete"
      >
        <Text style={[styles.popoverText, styles.popoverTextDanger]}>
          {t('drawer.actionDelete')}
        </Text>
        <Feather name="trash-2" size={15} color={palette.danger} />
      </Pressable>
    </View>
  )

  return (
    <Modal
      visible
      transparent
      statusBarTranslucent
      animationType="none"
      onRequestClose={onClose}
    >
      <View style={styles.modalRoot}>
        <Animated.View
          style={[
            StyleSheet.absoluteFill,
            styles.contextDimOverlay,
            overlayAnimatedStyle,
          ]}
        >
          <BlurView
            intensity={48}
            tint={palette.blurTint}
            style={StyleSheet.absoluteFill}
          />
          <Pressable
            style={[StyleSheet.absoluteFill, styles.contextDimTint]}
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel={t('common.closeSheet')}
          />
        </Animated.View>

        {target.isRenaming ? (
          <KeyboardAvoidingView
            style={styles.renameKeyboardWrap}
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
            pointerEvents="box-none"
          >
            <Animated.View style={[styles.renameWrap, cardAnimatedStyle]}>
              <GlassSurface palette={palette} borderRadius={radius.lg}>
                <View style={styles.renameInner}>
                  <TextInput
                    style={styles.renameInput}
                    value={editingTitle}
                    onChangeText={onChangeTitle}
                    autoFocus
                    selectTextOnFocus
                    returnKeyType="done"
                    onSubmitEditing={() => {
                      runOnce(() => {
                        void onCommitRename()
                      })
                    }}
                  />
                  <Pressable
                    style={styles.renameConfirmBtn}
                    onPress={() => {
                      runOnce(() => {
                        void onCommitRename()
                      })
                    }}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={t('drawer.renameConfirmLabel')}
                  >
                    <Feather name="check" size={15} color={palette.background} />
                  </Pressable>
                </View>
              </GlassSurface>
            </Animated.View>
          </KeyboardAvoidingView>
        ) : (
          <>
            <Animated.View
              style={[
                styles.previewWrap,
                {
                  top: pillTop,
                  left: pillLeft,
                  width: pillWidth,
                  minHeight: pillHeight,
                },
                cardAnimatedStyle,
              ]}
            >
              <View style={styles.previewPill}>
                <Text style={styles.previewPillText} numberOfLines={2}>
                  {row.title || row.preview?.slice(0, 60) || t('chat.newChat')}
                </Text>
              </View>
            </Animated.View>

            <Animated.View
              style={[
                styles.popoverWrap,
                {
                  top: menuTop,
                  left: pillLeft,
                  width: MENU_WIDTH,
                  transformOrigin: menuOrigin,
                },
                cardAnimatedStyle,
              ]}
            >
              <GlassSurface palette={palette} borderRadius={radius.lg}>
                {menuContent}
              </GlassSurface>
            </Animated.View>
          </>
        )}
      </View>
    </Modal>
  )
}

function createStyles(palette: ThemePalette) {
  return StyleSheet.create({
    modalRoot: {
      flex: 1,
    },
    contextDimOverlay: {
      backgroundColor: 'transparent',
    },
    contextDimTint: {
      backgroundColor: overlays.scrimSubtle,
    },
    previewWrap: {
      position: 'absolute',
      shadowColor: '#000000',
      shadowOpacity: 0.2,
      shadowRadius: 16,
      shadowOffset: { width: 0, height: 6 },
      elevation: 8,
    },
    previewPill: {
      backgroundColor: palette.surfaceElevated,
      borderRadius: radius.md + 2,
      borderCurve: 'continuous',
      paddingVertical: 11,
      paddingHorizontal: 14,
      justifyContent: 'center',
    },
    previewPillText: {
      ...typography.bodyMedium,
      fontSize: 15,
      fontWeight: '600',
      color: palette.textPrimary,
    },
    popoverWrap: {
      position: 'absolute',
      shadowColor: '#000000',
      shadowOpacity: 0.24,
      shadowRadius: 20,
      shadowOffset: { width: 0, height: 10 },
      elevation: 12,
    },
    popoverList: {
      paddingHorizontal: 6,
      paddingVertical: 5,
    },
    popoverItem: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      height: ROW_HEIGHT,
      paddingHorizontal: 12,
      borderRadius: radius.sm + 2,
      borderCurve: 'continuous',
    },
    popoverItemPressed: {
      backgroundColor: palette.glassPillFill,
    },
    popoverText: {
      ...typography.bodyMedium,
      fontSize: 15,
      color: palette.textPrimary,
      fontWeight: '500',
    },
    popoverTextDanger: {
      color: palette.danger,
    },
    popoverHairline: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: palette.border,
      marginHorizontal: 10,
    },
    renameKeyboardWrap: {
      flex: 1,
      justifyContent: 'center',
      paddingHorizontal: 20,
    },
    renameWrap: {
      width: '100%',
      shadowColor: '#000000',
      shadowOpacity: 0.24,
      shadowRadius: 20,
      shadowOffset: { width: 0, height: 10 },
      elevation: 12,
    },
    renameInner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingVertical: 10,
      paddingLeft: 16,
      paddingRight: 10,
    },
    renameInput: {
      flex: 1,
      ...typography.bodyMedium,
      fontSize: 15.5,
      color: palette.textPrimary,
      paddingVertical: 4,
    },
    renameConfirmBtn: {
      width: 32,
      height: 32,
      borderRadius: 16,
      borderCurve: 'continuous',
      backgroundColor: palette.textPrimary,
      alignItems: 'center',
      justifyContent: 'center',
    },
  })
}
