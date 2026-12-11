import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Keyboard,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import Feather from '@expo/vector-icons/Feather'

import { PressableScale } from '@/components/ui/PressableScale'
import {
  isLoopbackHost,
  normalizeGatewayInput,
  parseHermesPairPayload,
  type ParsedGatewayPairing,
} from '@/core/gateway/pairPayload'
import { useCopyFeedback } from '@/components/ui/useCopyFeedback'
import { useTranslation } from '@/core/i18n'
import { type ThemePalette, typography } from '@/core/theme/tokens'

function isLoopbackGatewayUrl(url: string): boolean {
  try {
    return isLoopbackHost(new URL(url).hostname)
  } catch {
    return false
  }
}

interface DirectServerFormProps {
  initialName: string
  initialUrl: string
  initialToken: string
  initialServerPublicKey?: string
  profile: string
  colors: ThemePalette
  isVerifying: boolean
  connError: string | null
  onError: (error: string | null) => void
  onShareCommand: (cmd: string) => void
  onConnect: (
    targetUrl: string,
    targetToken: string,
    targetProfile: string,
    targetName?: string,
    pairing?: ParsedGatewayPairing,
  ) => Promise<void>
}

export function CommandCard({
  command,
  colors,
  onShare,
}: {
  command: string
  colors: ThemePalette
  onShare: () => void
}) {
  const { t } = useTranslation()
  const styles = useMemo(() => createStyles(colors), [colors])
  const { copied, copy } = useCopyFeedback()

  const handleCopy = () => {
    void copy(command)
  }

  return (
    <View style={styles.iosCodeCard}>
      <View style={styles.iosCodeBody}>
        <Text selectable style={styles.cmdText}>
          {command}
        </Text>
      </View>
      <View style={styles.iosCodeActionBar}>
        <Pressable
          style={({ pressed }) => [
            styles.iosCodeActionBtn,
            pressed && styles.rowHighlight,
          ]}
          onPress={handleCopy}
        >
          <Feather
            name={copied ? 'check' : 'copy'}
            size={15}
            color={copied ? colors.success : colors.textSecondary}
          />
          <Text
            style={[
              styles.iosCodeActionText,
              copied && { color: colors.success },
            ]}
          >
            {copied ? t('chat.copied') : t('common.copy')}
          </Text>
        </Pressable>
        <View style={styles.iosCodeActionDivider} />
        <Pressable
          style={({ pressed }) => [
            styles.iosCodeActionBtn,
            pressed && styles.rowHighlight,
          ]}
          onPress={onShare}
        >
          <Feather name="share" size={15} color={colors.textSecondary} />
          <Text style={styles.iosCodeActionText}>{t('common.share')}</Text>
        </Pressable>
      </View>
    </View>
  )
}

export function DirectServerForm({
  initialName,
  initialUrl,
  initialToken,
  initialServerPublicKey = '',
  profile,
  colors,
  isVerifying,
  connError,
  onError,
  onShareCommand,
  onConnect,
}: DirectServerFormProps) {
  const { t } = useTranslation()
  const styles = useMemo(() => createStyles(colors), [colors])

  const [directName, setDirectName] = useState(initialName)
  const [directUrl, setDirectUrl] = useState(initialUrl)
  const [directPairing, setDirectPairing] =
    useState<ReturnType<typeof parseHermesPairPayload>>(null)
  const [directToken, setDirectToken] = useState(initialToken)
  const [showToken, setShowToken] = useState(false)
  const dirtyRef = useRef(false)

  useEffect(() => {
    if (dirtyRef.current) return
    setDirectName(initialName)
    setDirectUrl(initialUrl)
    setDirectToken(initialToken)
    setDirectPairing(null)
  }, [initialName, initialToken, initialUrl])

  const isSamePinnedServer = (parsed: ParsedGatewayPairing): boolean => {
    if (!initialUrl.trim()) return false
    if (normalizeGatewayInput(parsed.url) !== normalizeGatewayInput(initialUrl)) {
      return false
    }
    const parsedPk = parsed.pk?.trim()
    if (!parsedPk) return true
    return Boolean(initialServerPublicKey.trim()) && parsedPk === initialServerPublicKey.trim()
  }

  const handleDirectUrlChange = (text: string) => {
    dirtyRef.current = true
    onError(null)
    if (text.trim().toLowerCase().startsWith('hermes://')) {
      const parsed = parseHermesPairPayload(text.trim())
      if (parsed?.url) {
        setDirectPairing(parsed)
        setDirectUrl(parsed.url)
        // Never carry a prior server's pre-filled token onto a pasted pairing link.
        setDirectToken(parsed.token ?? (isSamePinnedServer(parsed) ? initialToken : ''))
        return
      }
    }
    setDirectPairing(null)
    setDirectUrl(text)
    if (
      initialToken &&
      directToken === initialToken &&
      initialUrl.trim() &&
      normalizeGatewayInput(text) !== normalizeGatewayInput(initialUrl)
    ) {
      setDirectToken('')
    }
  }

  const handleSave = async () => {
    if (isVerifying) return
    onError(null)
    const trimmed = directUrl.trim()
    if (trimmed.toLowerCase().startsWith('hermes://')) {
      const parsed = parseHermesPairPayload(trimmed)
      if (parsed?.url) {
        Keyboard.dismiss()
        const sameInitial = isSamePinnedServer(parsed)
        const tokenToUse =
          parsed.token ?? (sameInitial || directToken !== initialToken ? directToken : '')
        await onConnect(
          parsed.url,
          tokenToUse,
          parsed.profile ?? (parsed.claim || !sameInitial ? 'default' : profile),
          directName,
          parsed,
        )
        return
      }
    }

    const normalized = normalizeGatewayInput(trimmed)
    if (!normalized) {
      onError(t('settings.invalidUrlError'))
      return
    }
    if (isLoopbackGatewayUrl(normalized)) {
      onError(t('settings.localhostError'))
      return
    }
    Keyboard.dismiss()
    const sameInitialUrl =
      Boolean(initialUrl.trim()) && normalizeGatewayInput(initialUrl) === normalized
    const matchedPairing =
      directPairing && normalizeGatewayInput(directPairing.url) === normalized
        ? directPairing
        : sameInitialUrl && initialServerPublicKey.trim()
          ? { url: normalized, pk: initialServerPublicKey.trim() }
          : undefined
    const nextProfile = matchedPairing
      ? (matchedPairing.profile ??
          (matchedPairing.claim || !isSamePinnedServer(matchedPairing) ? 'default' : profile))
      : sameInitialUrl
        ? profile
        : 'default'
    await onConnect(
      normalized,
      directToken.trim(),
      nextProfile,
      directName,
      matchedPairing,
    )
  }

  const showInsecureWarning =
    /^http:\/\//i.test(directUrl.trim()) && !isLoopbackGatewayUrl(directUrl.trim())

  return (
    <>
      <View style={styles.manualSection}>
        <View style={styles.iosFormGroup}>
          <Text style={styles.iosGroupHeader}>
            {t('settings.savedServersLabel')}
          </Text>
          <View style={styles.iosInsetTable}>
            <View style={styles.iosTableRow}>
              <Text style={styles.iosRowLabel} numberOfLines={1}>
                {t('settings.serverUrlLabel')}
              </Text>
              <TextInput
                style={styles.iosRowInput}
                value={directUrl}
                onChangeText={handleDirectUrlChange}
                placeholder="hermes://connect?url=..."
                placeholderTextColor={colors.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
              />
              {directUrl.length > 0 ? (
                <Pressable
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={t('common.close')}
                  onPress={() => handleDirectUrlChange('')}
                  style={styles.trailingIconBtn}
                >
                  <Feather
                    name="x-circle"
                    size={15}
                    color={colors.textMuted}
                  />
                </Pressable>
              ) : null}
            </View>

            {showInsecureWarning ? (
              <View style={styles.insecureWarningRow}>
                <Feather
                  name="alert-triangle"
                  size={12}
                  color={colors.textMuted}
                />
                <Text style={styles.insecureWarningText}>
                  {t('settings.insecureHttpWarning')}
                </Text>
              </View>
            ) : null}

            <View style={[styles.iosTableRow, styles.iosTableRowBorder]}>
              <Text style={styles.iosRowLabel} numberOfLines={1}>
                {t('settings.tokenLabel')}
              </Text>
              <TextInput
                style={styles.iosRowInput}
                value={directToken}
                onChangeText={(text) => {
                  dirtyRef.current = true
                  setDirectToken(text)
                }}
                placeholder="hm_..."
                placeholderTextColor={colors.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
                secureTextEntry={!showToken}
              />
              <Pressable
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={
                  showToken ? t('common.hideToken') : t('common.showToken')
                }
                onPress={() => setShowToken((prev) => !prev)}
                style={styles.trailingIconBtn}
              >
                <Feather
                  name={showToken ? 'eye-off' : 'eye'}
                  size={15}
                  color={colors.textMuted}
                />
              </Pressable>
            </View>

            <View style={[styles.iosTableRow, styles.iosTableRowBorder]}>
              <Text style={styles.iosRowLabel} numberOfLines={1}>
                {t('settings.serverNameLabel')}
              </Text>
              <TextInput
                style={styles.iosRowInput}
                value={directName}
                onChangeText={(text) => {
                  dirtyRef.current = true
                  setDirectName(text)
                }}
                placeholder={t('settings.serverNamePlaceholder')}
                placeholderTextColor={colors.textMuted}
                autoCorrect={false}
              />
            </View>
          </View>
        </View>

        <View style={styles.iosFormGroup}>
          <Text style={styles.iosGroupHeader}>
            {t('settings.manualServerCmdLabel')}
          </Text>
          <CommandCard
            command="hermes mobile"
            colors={colors}
            onShare={() => onShareCommand('hermes mobile')}
          />
        </View>

        {connError ? (
          <View style={styles.iosErrorBox}>
            <Text style={styles.errorLabel}>{connError}</Text>
          </View>
        ) : null}
      </View>

      <View style={styles.bottomFooter}>
        <PressableScale
          disabled={isVerifying}
          variant="solid"
          style={[
            styles.primaryActionBtn,
            isVerifying && styles.btnPressed,
          ]}
          pressedStyle={styles.btnPressed}
          onPress={() => {
            void handleSave()
          }}
        >
          <Text style={styles.primaryActionBtnText}>
            {isVerifying
              ? t('settings.verifyingBtn')
              : t('settings.connectSaveBtn')}
          </Text>
        </PressableScale>
      </View>
    </>
  )
}

function createStyles(colors: ThemePalette) {
  return StyleSheet.create({
    manualSection: {
      gap: 20,
      paddingTop: 4,
    },
    iosFormGroup: {
      gap: 6,
    },
    iosGroupHeader: {
      ...typography.caption,
      fontSize: 12,
      fontWeight: '400',
      color: colors.textSecondary,
      paddingHorizontal: 14,
    },
    iosInsetTable: {
      backgroundColor: colors.surfaceElevated,
      borderRadius: 12,
      borderCurve: 'continuous',
      overflow: 'hidden',
    },
    iosTableRow: {
      flexDirection: 'row',
      alignItems: 'center',
      minHeight: 46,
      paddingHorizontal: 15,
    },
    iosTableRowBorder: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    iosRowLabel: {
      ...typography.body,
      width: 118,
      fontSize: 15,
      color: colors.textPrimary,
    },
    iosRowInput: {
      ...typography.body,
      flex: 1,
      fontSize: 15,
      color: colors.textPrimary,
      paddingVertical: 11,
    },
    trailingIconBtn: {
      paddingLeft: 8,
    },
    insecureWarningRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 6,
      paddingHorizontal: 14,
      paddingVertical: 8,
    },
    insecureWarningText: {
      flex: 1,
      color: colors.textMuted,
      fontSize: 11,
      lineHeight: 15,
    },
    iosCodeCard: {
      backgroundColor: colors.surfaceElevated,
      borderRadius: 12,
      borderCurve: 'continuous',
      overflow: 'hidden',
    },
    iosCodeBody: {
      paddingHorizontal: 15,
      paddingVertical: 13,
    },
    cmdText: {
      ...typography.mono,
      fontSize: 13.5,
      lineHeight: 20,
      color: colors.textPrimary,
    },
    iosCodeActionBar: {
      flexDirection: 'row',
      alignItems: 'center',
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    iosCodeActionBtn: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 7,
      minHeight: 44,
      paddingHorizontal: 12,
    },
    iosCodeActionDivider: {
      width: StyleSheet.hairlineWidth,
      height: 22,
      backgroundColor: colors.border,
    },
    iosCodeActionText: {
      ...typography.body,
      fontSize: 15,
      color: colors.textSecondary,
    },
    rowHighlight: {
      opacity: 0.72,
    },
    iosErrorBox: {
      backgroundColor: colors.dangerMuted,
      borderRadius: 12,
      borderCurve: 'continuous',
      paddingHorizontal: 14,
      paddingVertical: 11,
    },
    errorLabel: {
      ...typography.caption,
      fontSize: 13,
      lineHeight: 18,
      color: colors.danger,
    },
    bottomFooter: {
      paddingTop: 8,
    },
    primaryActionBtn: {
      backgroundColor: colors.textPrimary,
      borderRadius: 14,
      borderCurve: 'continuous',
      minHeight: 50,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 18,
    },
    primaryActionBtnText: {
      ...typography.bodyMedium,
      fontSize: 16,
      fontWeight: '600',
      color: colors.background,
    },
    btnPressed: {
      opacity: 0.78,
    },
  })
}
