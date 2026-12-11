import { useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, Image, Pressable, StyleSheet, Text, View } from 'react-native'

import {
  extractGatewayPreviewFileName,
  isGatewayOriginUrl,
  isSafeExternalMediaUrl,
  subscribeSealedPreviewFetcher,
} from '@/core/gateway/preview'
import { useTranslation } from '@/core/i18n'
import { shareLocalMediaFile } from '@/core/media/shareMedia'
import {
  getCachedPreviewUri,
  resolveCachedUri,
} from '@/core/storage/previewCache'
import { type ThemePalette, useEffectivePalette } from '@/core/theme/tokens'
import { useSettingsStore } from '@/store/useSettingsStore'

function externalHostLabel(uri: string): string {
  try {
    return new URL(uri).host
  } catch {
    return uri
  }
}

export function PreviewImage({
  uri,
  style,
  onPress,
}: {
  uri: string
  style?: object
  onPress?: (resolvedUri: string) => void
}) {
  const { t } = useTranslation()
  const gatewayUrl = useSettingsStore((s) => s.gatewayUrl)
  const appTheme = useSettingsStore((s) => s.appTheme)
  const colors = useEffectivePalette(appTheme)
  const styles = useMemo(() => createStyles(colors), [colors])
  const gatewayFileName = extractGatewayPreviewFileName(uri, gatewayUrl)
  const isGatewayPreview =
    Boolean(gatewayFileName) || isGatewayOriginUrl(uri, gatewayUrl)
  const isInlineSafe =
    uri.startsWith('file:') ||
    uri.startsWith('data:image/') ||
    uri.startsWith('blob:')
  const isExternalRemote = !isGatewayPreview && !isInlineSafe
  const memHit = getCachedPreviewUri(uri, gatewayFileName)
  const initialValue: string | null = memHit ?? (isInlineSafe ? uri : null)
  const [approvedUri, setApprovedUri] = useState<string | null>(null)
  const externalApproved = approvedUri === uri
  const [resolved, setResolved] = useState<{
    uri: string
    value: string | null
  }>({
    uri,
    value: initialValue,
  })
  const [retryTick, setRetryTick] = useState(0)
  const [loadState, setLoadState] = useState<'idle' | 'loading' | 'failed'>(
    initialValue ? 'idle' : 'loading',
  )
  const sharingRef = useRef(false)
  const displayUri = resolved.uri === uri ? resolved.value : initialValue

  useEffect(() => {
    if (!isGatewayPreview || displayUri) return
    return subscribeSealedPreviewFetcher((landedName) => {
      if (landedName && gatewayFileName && landedName !== gatewayFileName) return
      setRetryTick((n) => n + 1)
    })
  }, [displayUri, gatewayFileName, isGatewayPreview])

  useEffect(() => {
    let active = true
    setResolved((prev) =>
      prev.uri === uri && prev.value === initialValue
        ? prev
        : { uri, value: initialValue },
    )
    // Don't auto-fetch third-party URLs on render (IP leak / SSRF).
    if (isExternalRemote && !externalApproved && !memHit) {
      setLoadState('idle')
      return () => {
        active = false
      }
    }
    if (initialValue) {
      setLoadState('idle')
    } else {
      setLoadState('loading')
    }
    void resolveCachedUri(uri, { sealedOnly: isGatewayPreview })
      .then((value) => {
        if (!active) return
        if (value) {
          setResolved((prev) =>
            prev.uri === uri && prev.value === value ? prev : { uri, value },
          )
          setLoadState('idle')
        } else if (!initialValue) {
          setLoadState('failed')
        }
      })
      .catch(() => {
        if (active && !initialValue) {
          setLoadState('failed')
        }
      })
    return () => {
      active = false
    }
  }, [
    externalApproved,
    initialValue,
    isExternalRemote,
    isGatewayPreview,
    memHit,
    retryTick,
    uri,
  ])

  const handleLongPress = async () => {
    if (sharingRef.current) return
    if (isExternalRemote && !externalApproved && !displayUri) return
    sharingRef.current = true
    try {
      let target = displayUri
      if (!target || !target.startsWith('file:')) {
        const fetched = await resolveCachedUri(uri, {
          sealedOnly: isGatewayPreview,
        })
        if (fetched) target = fetched
      }
      if (target) {
        await shareLocalMediaFile(target)
      }
    } finally {
      sharingRef.current = false
    }
  }

  if (isExternalRemote && !displayUri && !externalApproved) {
    const canLoad = isSafeExternalMediaUrl(uri)
    return (
      <Pressable
        style={({ pressed }) => [styles.externalCard, pressed && canLoad && styles.pressed]}
        accessibilityRole="button"
        accessibilityLabel={t('chat.openImagePreview')}
        disabled={!canLoad}
        onPress={() => {
          if (canLoad) setApprovedUri(uri)
        }}
      >
        <Text style={styles.externalTitle} numberOfLines={1}>
          {t('chat.openImagePreview')}
        </Text>
        <Text style={styles.externalHost} numberOfLines={1}>
          {externalHostLabel(uri)}
        </Text>
      </Pressable>
    )
  }

  if (!displayUri && loadState === 'failed') {
    return (
      <Pressable
        style={({ pressed }) => [styles.externalCard, pressed && styles.pressed]}
        accessibilityRole="button"
        accessibilityLabel={t('chat.fileUnavailable')}
        onPress={() => {
          setLoadState('loading')
          setRetryTick((n) => n + 1)
        }}
      >
        <Text style={styles.externalTitle} numberOfLines={1}>
          {t('chat.fileUnavailable')}
        </Text>
      </Pressable>
    )
  }

  return (
    <Pressable
      style={({ pressed }) => [styles.wrap, pressed && styles.pressed]}
      accessibilityRole="imagebutton"
      accessibilityLabel={t('chat.openImagePreview')}
      delayLongPress={250}
      onPress={() => {
        if (onPress && displayUri) {
          onPress(displayUri)
        }
      }}
      onLongPress={() => {
        void handleLongPress()
      }}
    >
      <View style={styles.frame}>
        {displayUri ? (
          <Image
            source={{ uri: displayUri }}
            style={style ?? styles.defaultImage}
            resizeMode="contain"
          />
        ) : (
          <View style={[styles.placeholder, style ?? styles.defaultImage]}>
            <ActivityIndicator color={colors.textMuted} />
          </View>
        )}
      </View>
    </Pressable>
  )
}

function createStyles(colors: ThemePalette) {
  return StyleSheet.create({
    wrap: {
      borderRadius: 10,
      borderCurve: 'continuous',
      overflow: 'hidden',
    },
    frame: {
      borderRadius: 10,
      borderCurve: 'continuous',
      overflow: 'hidden',
    },
    pressed: {
      opacity: 0.88,
    },
    defaultImage: {
      width: '100%',
      height: 300,
    },
    placeholder: {
      backgroundColor: colors.surface,
      alignItems: 'center',
      justifyContent: 'center',
    },
    externalCard: {
      borderRadius: 10,
      borderCurve: 'continuous',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      backgroundColor: colors.surface,
      paddingHorizontal: 14,
      paddingVertical: 12,
      gap: 2,
    },
    externalTitle: {
      fontSize: 14,
      fontWeight: '600',
      color: colors.textPrimary,
    },
    externalHost: {
      fontSize: 12,
      color: colors.textSecondary,
    },
  })
}
