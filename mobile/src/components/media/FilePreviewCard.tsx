import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import Feather from '@expo/vector-icons/Feather'

import {
  extractGatewayPreviewFileName,
  extractPreviewMediaMeta,
  subscribeSealedPreviewFetcher,
} from '@/core/gateway/preview'
import { useTranslation } from '@/core/i18n'
import { shareLocalMediaFile } from '@/core/media/shareMedia'
import {
  getCachedPreviewUri,
  resolveCachedUri,
} from '@/core/storage/previewCache'
import {
  type ThemePalette,
  typography,
  useEffectivePalette,
} from '@/core/theme/tokens'
import { useSettingsStore } from '@/store/useSettingsStore'

function iconForExt(ext: string): React.ComponentProps<typeof Feather>['name'] {
  switch (ext) {
    case 'ZIP':
      return 'archive'
    case 'HTML':
    case 'HTM':
    case 'SVG':
    case 'TEX':
      return 'code'
    case 'PDF':
    case 'DOC':
    case 'DOCX':
    case 'ODT':
    case 'RTF':
    case 'EPUB':
    case 'MD':
    case 'TXT':
    case 'CSV':
    case 'TSV':
    case 'XLS':
    case 'XLSX':
    case 'ODS':
    case 'PPT':
    case 'PPTX':
    case 'ODP':
      return 'file-text'
    default:
      return 'file'
  }
}

export const FilePreviewCard = React.memo(function FilePreviewCard({
  uri,
  label,
}: {
  uri: string
  label?: string
}) {
  const { t } = useTranslation()
  const gatewayUrl = useSettingsStore((s) => s.gatewayUrl)
  const appTheme = useSettingsStore((s) => s.appTheme)
  const colors = useEffectivePalette(appTheme)
  const styles = useMemo(() => createStyles(colors), [colors])

  const gatewayFileName = extractGatewayPreviewFileName(uri, gatewayUrl)
  const cachedOnMount = getCachedPreviewUri(uri, gatewayFileName)

  const [resolvedUri, setResolvedUri] = useState<string | null>(
    cachedOnMount ?? null,
  )
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const activeOpRef = useRef<object | null>(null)
  const mountedRef = useRef(true)
  const uriRef = useRef(uri)
  uriRef.current = uri

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    activeOpRef.current = null
    const cached = getCachedPreviewUri(uri, gatewayFileName)
    setResolvedUri(cached ?? null)
    setLoading(false)
    setFailed(false)
  }, [uri, gatewayFileName])

  useEffect(() => {
    if (!gatewayFileName) return
    return subscribeSealedPreviewFetcher((landedName) => {
      if (landedName && landedName !== gatewayFileName) return
      const cached = getCachedPreviewUri(uri, gatewayFileName)
      if (cached && mountedRef.current) {
        setResolvedUri(cached)
        setFailed(false)
      }
    })
  }, [uri, gatewayFileName])

  const { title, ext } = useMemo(
    () =>
      extractPreviewMediaMeta(uri, label, {
        defaultExt: 'FILE',
        defaultStem: 'file',
      }),
    [uri, label],
  )

  const handleOpen = async () => {
    if (activeOpRef.current) return
    const op = {}
    activeOpRef.current = op
    const capturedUri = uri
    if (resolvedUri) {
      try {
        await shareLocalMediaFile(resolvedUri, { title })
      } catch {
      } finally {
        if (activeOpRef.current === op) activeOpRef.current = null
      }
      return
    }
    setLoading(true)
    setFailed(false)
    try {
      const local = await resolveCachedUri(capturedUri, { sealedOnly: true })
      if (!mountedRef.current || activeOpRef.current !== op || uriRef.current !== capturedUri) return
      if (local) {
        setResolvedUri(local)
        await shareLocalMediaFile(local, { title })
      } else {
        setFailed(true)
      }
    } catch {
      if (mountedRef.current && activeOpRef.current === op && uriRef.current === capturedUri) {
        setFailed(true)
      }
    } finally {
      if (activeOpRef.current === op) {
        activeOpRef.current = null
        if (mountedRef.current) setLoading(false)
      }
    }
  }

  const subtitle = loading
    ? t('chat.downloadingFile')
    : failed
      ? t('chat.fileUnavailable')
      : `${ext} · ${t('chat.openFile')}`

  return (
    <Pressable
      onPress={() => void handleOpen()}
      onLongPress={() => void handleOpen()}
      accessibilityRole="button"
      accessibilityLabel={`${title}, ${subtitle}`}
      style={({ pressed }) => [styles.card, pressed && styles.cardPressed]}
    >
      <View style={styles.iconBox}>
        {loading ? (
          <ActivityIndicator size="small" color={colors.textPrimary} />
        ) : (
          <Feather
            name={iconForExt(ext)}
            size={20}
            color={failed ? colors.textMuted : colors.textPrimary}
          />
        )}
      </View>
      <View style={styles.meta}>
        <Text style={styles.title} numberOfLines={1} ellipsizeMode="middle">
          {title}
        </Text>
        <Text style={styles.subtitle} numberOfLines={1}>
          {subtitle}
        </Text>
      </View>
      <View style={styles.actionIcon}>
        <Feather
          name={failed ? 'refresh-cw' : 'share'}
          size={17}
          color={colors.textSecondary}
        />
      </View>
    </Pressable>
  )
})

function createStyles(c: ThemePalette) {
  return StyleSheet.create({
    card: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      marginVertical: 6,
      paddingHorizontal: 14,
      paddingVertical: 12,
      minHeight: 60,
      borderRadius: 16,
      borderCurve: 'continuous',
      backgroundColor: c.surfaceSubtle,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
    },
    cardPressed: {
      opacity: 0.84,
    },
    iconBox: {
      width: 40,
      height: 40,
      borderRadius: 12,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: c.surfaceElevated,
    },
    meta: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    title: {
      ...typography.bodyMedium,
      fontSize: 14.5,
      color: c.textPrimary,
    },
    subtitle: {
      ...typography.caption,
      color: c.textSecondary,
    },
    actionIcon: {
      width: 34,
      height: 34,
      borderRadius: 17,
      backgroundColor: c.surfaceElevated,
      alignItems: 'center',
      justifyContent: 'center',
    },
  })
}
