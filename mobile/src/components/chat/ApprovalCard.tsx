import { useMemo, useRef, useState } from 'react'
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import Animated, { FadeInDown } from 'react-native-reanimated'
import * as Haptics from 'expo-haptics'

import type { PendingApproval } from '@/core/gateway/protocol'
import { useTranslation } from '@/core/i18n'
import { PressableScale } from '@/components/ui/PressableScale'
import {
  type ThemePalette,
  radius,
  spacing,
  typography,
  useEffectivePalette,
} from '@/core/theme/tokens'
import { useSettingsStore } from '@/store/useSettingsStore'

const BIDI_AND_CONTROL_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g

function sanitizeApprovalText(raw?: string | null): string {
  return (raw ?? '').replace(BIDI_AND_CONTROL_RE, '').trim()
}

export function ApprovalCard({
  approval,
  onDecision,
}: {
  approval: PendingApproval
  onDecision: (
    decision: 'allow_once' | 'allow_session' | 'allow_always' | 'deny',
    approvalKey?: string,
  ) => Promise<void>
}) {
  const { t } = useTranslation()
  const appTheme = useSettingsStore((s) => s.appTheme)
  const colors = useEffectivePalette(appTheme)
  const styles = useMemo(() => createStyles(colors), [colors])
  const approvalKey = approval.prompt_id ?? approval.request_id ?? ''
  const activeKeyRef = useRef(approvalKey)
  activeKeyRef.current = approvalKey
  const [expandedKey, setExpandedKey] = useState<string | null>(null)
  const expanded = expandedKey === approvalKey

  const allowSession = !approval.choices || approval.choices.includes('session')
  const allowAlways = !approval.choices || approval.choices.includes('always')

  // Key the latch to this approval so a remount does not carry a stuck
  // true state into a subsequent approval card.
  const [respondingKey, setRespondingKey] = useState<string | null>(null)
  const pendingDecision = useRef<{ key: string } | null>(null)
  const responding = respondingKey !== null && respondingKey === approvalKey
  const decide = async (
    decision: 'allow_once' | 'allow_session' | 'allow_always' | 'deny',
    expectedKey = approvalKey,
  ) => {
    if (activeKeyRef.current !== expectedKey) return
    if (pendingDecision.current?.key === expectedKey) return
    const pending = { key: expectedKey }
    pendingDecision.current = pending
    setRespondingKey(expectedKey)
    void Haptics.impactAsync(
      decision === 'deny'
        ? Haptics.ImpactFeedbackStyle.Heavy
        : Haptics.ImpactFeedbackStyle.Medium,
    ).catch(() => {})
    try {
      await onDecision(decision, expectedKey)
    } catch {
      // The store keeps the card and exposes the RPC error for retry.
    } finally {
      if (pendingDecision.current === pending) {
        pendingDecision.current = null
        setRespondingKey(null)
      }
    }
  }

  const safeCommand = sanitizeApprovalText(approval.command)
  const safeDescription = sanitizeApprovalText(approval.description)

  const confirmAllowAlways = () => {
    if (responding) return
    const capturedKey = approvalKey
    Alert.alert(
      t('chat.approvalTitle'),
      safeCommand || safeDescription || t('chat.approvalAlways'),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('chat.approvalAlways'),
          style: 'destructive',
          onPress: () => {
            if (activeKeyRef.current !== capturedKey) return
            void decide('allow_always', capturedKey)
          },
        },
      ],
    )
  }

  return (
    <Animated.View entering={FadeInDown.duration(180)} style={styles.card}>
      <View style={styles.titleRow}>
        <View style={styles.warningDot} />
        <Text style={styles.title} numberOfLines={1}>
          {t('chat.approvalTitle')}
        </Text>
      </View>

      {safeDescription ? (
        <Text style={styles.description} numberOfLines={2}>
          {safeDescription}
        </Text>
      ) : null}

      {safeCommand ? (
        expanded ? (
          <ScrollView
            style={styles.expandedScroll}
            nestedScrollEnabled
            showsVerticalScrollIndicator
          >
            <Pressable onPress={() => setExpandedKey(null)} hitSlop={4}>
              <Text style={styles.codeText} selectable>
                {safeCommand}
              </Text>
            </Pressable>
          </ScrollView>
        ) : (
          <Pressable onPress={() => setExpandedKey(approvalKey)} hitSlop={4}>
            <Text style={styles.codeText} numberOfLines={2}>
              {safeCommand}
            </Text>
          </Pressable>
        )
      ) : null}

      <View style={[styles.actionsRow, responding && styles.actionsDisabled]}>
        <PressableScale
          variant="solid"
          haptic={false}
          disabled={responding}
          hitSlop={BUTTON_HIT_SLOP}
          style={[styles.btn, styles.denyBtn]}
          pressedStyle={styles.btnPressed}
          onPress={() => decide('deny')}
        >
          <Text style={styles.denyText}>{t('chat.approvalDeny')}</Text>
        </PressableScale>

        {allowSession ? (
          <PressableScale
            variant="solid"
            haptic={false}
            disabled={responding}
            hitSlop={BUTTON_HIT_SLOP}
            style={[styles.btn, styles.sessionBtn]}
            pressedStyle={styles.btnPressed}
            onPress={() => decide('allow_session')}
          >
            <Text style={styles.sessionText}>{t('chat.approvalSession')}</Text>
          </PressableScale>
        ) : null}

        {allowAlways ? (
          <PressableScale
            variant="solid"
            haptic={false}
            disabled={responding}
            hitSlop={BUTTON_HIT_SLOP}
            style={[styles.btn, styles.sessionBtn]}
            pressedStyle={styles.btnPressed}
            onPress={confirmAllowAlways}
          >
            <Text style={styles.sessionText}>{t('chat.approvalAlways')}</Text>
          </PressableScale>
        ) : null}

        <PressableScale
          variant="solid"
          haptic={false}
          disabled={responding}
          hitSlop={BUTTON_HIT_SLOP}
          style={[styles.btn, styles.approveBtn]}
          pressedStyle={styles.btnPressed}
          onPress={() => decide('allow_once')}
        >
          <Text style={styles.approveText}>{t('chat.approvalApprove')}</Text>
        </PressableScale>
      </View>
    </Animated.View>
  )
}

// Pills stay 32pt visually; the vertical slop brings each touch target to the
// 44pt minimum. Horizontal slop stays below half the row gap so neighbouring
// targets never overlap.
const BUTTON_HIT_SLOP = { top: 6, bottom: 6, left: 3, right: 3 }

function createStyles(colors: ThemePalette) {
  return StyleSheet.create({
    card: {
      marginHorizontal: spacing.lg + 2,
      marginTop: 4,
      marginBottom: spacing.sm,
      paddingHorizontal: 12,
      paddingVertical: 10,
      backgroundColor: colors.surface,
      borderRadius: 14,
      borderCurve: 'continuous',
      gap: 8,
    },
    titleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 7,
    },
    warningDot: {
      width: 6,
      height: 6,
      borderRadius: 3,
      backgroundColor: colors.warning,
    },
    title: {
      ...typography.caption,
      fontSize: 12.5,
      color: colors.textSecondary,
      fontWeight: '600',
      flex: 1,
    },
    description: {
      ...typography.caption,
      fontSize: 12.5,
      color: colors.textSecondary,
    },
    expandedScroll: {
      maxHeight: 220,
    },
    codeText: {
      ...typography.mono,
      fontSize: 12,
      lineHeight: 16.5,
      color: colors.textPrimary,
    },
    actionsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 8,
      marginTop: 2,
    },
    actionsDisabled: {
      opacity: 0.48,
    },
    btn: {
      height: 32,
      paddingHorizontal: 11,
      borderRadius: radius.pill,
      borderCurve: 'continuous',
      alignItems: 'center',
      justifyContent: 'center',
    },
    btnPressed: {
      opacity: 0.85,
    },
    denyBtn: {
      backgroundColor: colors.dangerMuted,
    },
    denyText: {
      ...typography.caption,
      fontSize: 12.5,
      color: colors.danger,
      fontWeight: '600',
    },
    sessionBtn: {
      backgroundColor: colors.vibrantPillFill,
    },
    sessionText: {
      ...typography.caption,
      fontSize: 12.5,
      color: colors.textSecondary,
      fontWeight: '500',
    },
    approveBtn: {
      marginLeft: 'auto',
      paddingHorizontal: 13,
      backgroundColor: colors.accent,
    },
    approveText: {
      ...typography.caption,
      fontSize: 12.5,
      color: colors.background,
      fontWeight: '600',
    },
  })
}
