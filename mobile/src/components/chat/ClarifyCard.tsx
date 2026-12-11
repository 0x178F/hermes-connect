import { useMemo, useRef, useState } from 'react'
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import Animated, { FadeInDown } from 'react-native-reanimated'
import Feather from '@expo/vector-icons/Feather'
import * as Haptics from 'expo-haptics'

import type { PendingClarify } from '@/core/gateway/protocol'
import { PressableScale } from '@/components/ui/PressableScale'
import { useTranslation } from '@/core/i18n'
import {
  type ThemePalette,
  radius,
  spacing,
  typography,
  useEffectivePalette,
} from '@/core/theme/tokens'
import { useSettingsStore } from '@/store/useSettingsStore'

export function ClarifyCard({
  clarify,
  onAnswer,
}: {
  clarify: PendingClarify
  onAnswer: (answer: string) => void | boolean | Promise<void | boolean>
}) {
  const { t } = useTranslation()
  // Synchronous double-tap guard while respondClarify is in flight (same pattern as ApprovalCard).
  const clarifyKey = `${clarify.prompt_id ?? ''}:${clarify.qid ?? ''}:${clarify.question}`
  const activeKeyRef = useRef(clarifyKey)
  activeKeyRef.current = clarifyKey
  const [draft, setDraft] = useState<{
    key: string
    customText: string
    selectedChoices: string[]
  }>({ key: clarifyKey, customText: '', selectedChoices: [] })
  const customText = draft.key === clarifyKey ? draft.customText : ''
  const selectedChoices =
    draft.key === clarifyKey ? draft.selectedChoices : []
  const setCustomText = (next: string) =>
    setDraft((prev) => ({
      key: clarifyKey,
      customText: next,
      selectedChoices: prev.key === clarifyKey ? prev.selectedChoices : [],
    }))
  const setSelectedChoices = (updater: (prev: string[]) => string[]) =>
    setDraft((prev) => {
      const base = prev.key === clarifyKey ? prev.selectedChoices : []
      return {
        key: clarifyKey,
        customText: prev.key === clarifyKey ? prev.customText : '',
        selectedChoices: updater(base),
      }
    })
  const [inputFocused, setInputFocused] = useState(false)
  const [answeringKey, setAnsweringKey] = useState<string | null>(null)
  const pendingAnswerRef = useRef<{ key: string } | null>(null)
  const answering = answeringKey !== null && answeringKey === clarifyKey
  const appTheme = useSettingsStore((s) => s.appTheme)
  const colors = useEffectivePalette(appTheme)
  const styles = useMemo(() => createStyles(colors), [colors])

  const choices = clarify.choices ?? []
  const isMulti = Boolean(clarify.multi_select)

  const handleSelect = async (val: string, clearCustom = false) => {
    const capturedKey = clarifyKey
    if (activeKeyRef.current !== capturedKey) return
    if (pendingAnswerRef.current?.key === capturedKey) return
    const pending = { key: capturedKey }
    pendingAnswerRef.current = pending
    setAnsweringKey(capturedKey)
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {})
    try {
      const ok = await onAnswer(val)
      if (ok !== false && clearCustom && activeKeyRef.current === capturedKey) {
        setDraft({ key: clarifyKey, customText: '', selectedChoices: [] })
      }
    } catch {
      // Store surfaces the RPC error and keeps pendingClarify open for retry.
    } finally {
      if (pendingAnswerRef.current === pending) {
        pendingAnswerRef.current = null
        setAnsweringKey(null)
      }
    }
  }

  const submitCustom = () => {
    if (!canSubmit) return
    const parts = [
      ...(isMulti ? selectedChoices : []),
      ...(customText.trim() ? [customText.trim()] : []),
    ]
    const val = parts.join(', ')
    if (!val) return
    void handleSelect(val, true)
  }

  const toggleMultiChoice = (choice: string) => {
    void Haptics.selectionAsync().catch(() => {})
    setSelectedChoices((prev) =>
      prev.includes(choice) ? prev.filter((c) => c !== choice) : [...prev, choice],
    )
  }

  const canSubmit =
    !answering &&
    (Boolean(customText.trim()) || (isMulti && selectedChoices.length > 0))

  return (
    <Animated.View
      entering={FadeInDown.springify().damping(24).stiffness(300)}
      style={styles.card}
    >
      <Text style={styles.badge}>{t('chat.clarifyBadge')}</Text>
      <Text style={styles.question}>{clarify.question}</Text>

      {choices.length > 0 ? (
        <View style={styles.choiceCol}>
          {choices.map((choice, idx) => {
            const selected = isMulti && selectedChoices.includes(choice)
            return (
              <Pressable
                key={`${idx}-${choice}`}
                style={({ pressed }) => [
                  styles.choiceBtn,
                  (selected || (!isMulti && idx === 0)) && styles.recommendedChoice,
                  answering && styles.choiceDisabled,
                  pressed && styles.btnPressed,
                ]}
                disabled={answering}
                onPress={() => {
                  if (isMulti) {
                    toggleMultiChoice(choice)
                  } else {
                    void handleSelect(choice)
                  }
                }}
                accessibilityRole="button"
                accessibilityState={isMulti ? { selected } : undefined}
              >
                <View style={styles.choiceInner}>
                  {isMulti ? (
                    <Feather
                      name={selected ? 'check-circle' : 'circle'}
                      size={16}
                      color={selected ? colors.textPrimary : colors.textMuted}
                    />
                  ) : null}
                  <Text
                    style={[
                      styles.choiceText,
                      (selected || (!isMulti && idx === 0)) &&
                        styles.recommendedChoiceText,
                    ]}
                  >
                    {!isMulti && idx === 0
                      ? t('chat.clarifyRecommendedChoice', { choice })
                      : choice}
                  </Text>
                </View>
              </Pressable>
            )
          })}
        </View>
      ) : null}

      <View style={styles.customRow}>
        <TextInput
          style={[styles.input, inputFocused && styles.inputFocused]}
          value={customText}
          onChangeText={setCustomText}
          onFocus={() => setInputFocused(true)}
          onBlur={() => setInputFocused(false)}
          editable={!answering}
          returnKeyType="send"
          onSubmitEditing={submitCustom}
          placeholder={t('chat.clarifyPlaceholder')}
          placeholderTextColor={colors.textMuted}
        />
        <PressableScale
          variant="solid"
          haptic={false}
          style={[
            styles.sendBtn,
            !canSubmit && styles.sendBtnDisabled,
          ]}
          disabled={!canSubmit}
          accessibilityLabel={t('chat.clarifySubmit')}
          onPress={submitCustom}
        >
          <Text style={styles.sendBtnText}>{t('chat.clarifySubmit')}</Text>
        </PressableScale>
      </View>
    </Animated.View>
  )
}

function createStyles(colors: ThemePalette) {
  return StyleSheet.create({
    card: {
      marginHorizontal: 16,
      marginBottom: spacing.sm,
      padding: 16,
      backgroundColor: colors.surface,
      borderRadius: 22,
      borderCurve: 'continuous',
      gap: 10,
    },
    badge: {
      ...typography.caption,
      color: colors.textSecondary,
      fontWeight: '600',
    },
    question: {
      ...typography.bodyMedium,
      fontSize: 14.5,
      color: colors.textPrimary,
    },
    choiceCol: {
      gap: 6,
    },
    choiceBtn: {
      backgroundColor: colors.surfaceElevated,
      minHeight: 44,
      justifyContent: 'center',
      paddingHorizontal: 14,
      paddingVertical: 11,
      borderRadius: 14,
      borderCurve: 'continuous',
    },
    choiceInner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
    },
    recommendedChoice: {
      backgroundColor: colors.surfaceSubtle,
    },
    btnPressed: {
      opacity: 0.78,
    },
    choiceDisabled: {
      opacity: 0.5,
    },
    choiceText: {
      ...typography.body,
      color: colors.textPrimary,
      fontSize: 14,
      flexShrink: 1,
    },
    recommendedChoiceText: {
      color: colors.textPrimary,
      fontWeight: '600',
    },
    customRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      marginTop: spacing.xs,
    },
    input: {
      flex: 1,
      minHeight: 44,
      backgroundColor: colors.background,
      borderRadius: radius.sm,
      borderCurve: 'continuous',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      paddingHorizontal: spacing.sm + 4,
      paddingVertical: spacing.xs + 3,
      ...typography.body,
      fontSize: 14,
      color: colors.textPrimary,
    },
    inputFocused: {
      borderColor: colors.borderFocused,
    },
    sendBtn: {
      backgroundColor: colors.accent,
      minHeight: 44,
      justifyContent: 'center',
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.sm,
      borderCurve: 'continuous',
    },
    sendBtnDisabled: {
      opacity: 0.4,
    },
    sendBtnText: {
      ...typography.caption,
      color: colors.background,
      fontWeight: '700',
    },
  })
}
