import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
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
  isGatewayOriginUrl,
  subscribeSealedPreviewFetcher,
} from '@/core/gateway/preview'
import { useTranslation } from '@/core/i18n'
import { shareLocalMediaFile } from '@/core/media/shareMedia'
import {
  evictCachedPreview,
  getCachedPreviewUri,
  resolveCachedUri,
} from '@/core/storage/previewCache'
import {
  type ThemePalette,
  typography,
  useEffectivePalette,
} from '@/core/theme/tokens'
import { useSettingsStore } from '@/store/useSettingsStore'
import { mediaPlaybackCoordinator } from './playbackCoordinator'

type ExpoVideoModule = typeof import('expo-video')

// Lazy-load native module with save/share fallback; see AudioPlayer.
let cachedVideo: ExpoVideoModule | null | undefined

function loadExpoVideo(): ExpoVideoModule | null {
  if (cachedVideo === undefined) {
    try {
      cachedVideo = require('expo-video') as ExpoVideoModule
    } catch {
      cachedVideo = null
    }
  }
  return cachedVideo
}

// Best-effort silent-mode playback (matches AudioPlayer.tsx so video sound
// plays even when the iOS hardware mute switch is engaged).
function enableSilentModePlayback(): void {
  try {
    const audio = require('expo-audio') as typeof import('expo-audio')
    void audio.setAudioModeAsync({ playsInSilentMode: true }).catch(() => {})
  } catch {}
}

/** Test-only reset for the single-active-video coordinator and lazy module cache. */
export function _resetVideoPlayerCoordinatorForTests(
  mockModule?: ExpoVideoModule | null,
): void {
  mediaPlaybackCoordinator.reset()
  cachedVideo = mockModule
}

export const VideoPreviewCard = React.memo(function VideoPreviewCard({
  uri,
  label,
}: {
  uri: string
  label?: string
}) {
  const video = loadExpoVideo()
  const instanceId = useId()
  const { t } = useTranslation()
  const gatewayUrl = useSettingsStore((s) => s.gatewayUrl)
  const appTheme = useSettingsStore((s) => s.appTheme)
  const colors = useEffectivePalette(appTheme)
  const styles = useMemo(() => createStyles(colors), [colors])

  const gatewayFileName = extractGatewayPreviewFileName(uri, gatewayUrl)
  const isGatewayPreview =
    Boolean(gatewayFileName) || isGatewayOriginUrl(uri, gatewayUrl)
  const cachedOnMount = getCachedPreviewUri(uri, gatewayFileName)

  const [isActive, setIsActive] = useState(false)
  const [resolvedUri, setResolvedUri] = useState<string | null>(
    cachedOnMount ?? null,
  )
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const [fetchNonce, setFetchNonce] = useState(0)
  const fetchBusyRef = useRef(false)
  const shareOpRef = useRef<object | null>(null)
  const mountedRef = useRef(true)
  const uriRef = useRef(uri)
  uriRef.current = uri
  const evictedUriRef = useRef<string | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      mediaPlaybackCoordinator.releaseIfActive(instanceId)
    }
  }, [instanceId])

  useEffect(() => {
    return mediaPlaybackCoordinator.subscribe(() => {
      setIsActive(mediaPlaybackCoordinator.getActiveId() === instanceId)
    })
  }, [instanceId])

  useEffect(() => {
    mediaPlaybackCoordinator.releaseIfActive(instanceId)
    shareOpRef.current = null
    const cached = getCachedPreviewUri(uri, gatewayFileName)
    setResolvedUri(cached ?? null)
    setLoading(false)
    setFailed(false)
    evictedUriRef.current = null
  }, [gatewayFileName, instanceId, uri])

  useEffect(() => {
    if (!isActive || !isGatewayPreview || resolvedUri) return
    return subscribeSealedPreviewFetcher((landedName) => {
      if (landedName && gatewayFileName && landedName !== gatewayFileName) return
      if (!fetchBusyRef.current) {
        setFetchNonce((n) => n + 1)
      }
    })
  }, [gatewayFileName, isActive, isGatewayPreview, resolvedUri])

  const meta = useMemo(
    () =>
      extractPreviewMediaMeta(uri, label, {
        defaultExt: 'MP4',
        defaultStem: 'video',
      }),
    [label, uri],
  )

  const ensureLocalVideo = async (capturedUri: string): Promise<string | null> => {
    if (resolvedUri && resolvedUri.startsWith('file:')) {
      return resolvedUri
    }
    setLoading(true)
    setFailed(false)
    try {
      const fetched = await resolveCachedUri(capturedUri, {
        sealedOnly: isGatewayPreview,
      })
      if (!mountedRef.current || uriRef.current !== capturedUri) return null
      if (fetched && fetched.startsWith('file:')) {
        setResolvedUri(fetched)
        return fetched
      }
      setFailed(true)
      return null
    } catch {
      if (mountedRef.current && uriRef.current === capturedUri) setFailed(true)
      return null
    } finally {
      if (mountedRef.current && uriRef.current === capturedUri) setLoading(false)
    }
  }

  // Fetch lazily when activated for inline playback (or after corrupt-cache eviction).
  useEffect(() => {
    if (!isActive || !video || resolvedUri) {
      if (!shareOpRef.current) setLoading(false)
      return
    }
    if (fetchBusyRef.current) return
    let cancelled = false
    fetchBusyRef.current = true
    setLoading(true)
    setFailed(false)
    void resolveCachedUri(uri, { sealedOnly: isGatewayPreview })
      .then((fetched) => {
        if (cancelled || !mountedRef.current) return
        if (fetched && fetched.startsWith('file:')) {
          setResolvedUri(fetched)
        } else {
          setFailed(true)
          mediaPlaybackCoordinator.releaseIfActive(instanceId)
        }
      })
      .catch(() => {
        if (!cancelled && mountedRef.current) {
          setFailed(true)
          mediaPlaybackCoordinator.releaseIfActive(instanceId)
        }
      })
      .finally(() => {
        if (!cancelled) {
          fetchBusyRef.current = false
          if (mountedRef.current) setLoading(false)
        }
      })
    return () => {
      cancelled = true
      fetchBusyRef.current = false
    }
  }, [
    fetchNonce,
    instanceId,
    isActive,
    isGatewayPreview,
    resolvedUri,
    uri,
    video,
  ])

  const handleSaveOrShare = async () => {
    if (shareOpRef.current) return
    const op = {}
    shareOpRef.current = op
    const capturedUri = uri
    try {
      const localUri = await ensureLocalVideo(capturedUri)
      if (!localUri || !mountedRef.current || shareOpRef.current !== op || uriRef.current !== capturedUri) {
        return
      }
      const shared = await shareLocalMediaFile(localUri, { title: meta.title })
      if (mountedRef.current && shareOpRef.current === op && uriRef.current === capturedUri && !shared) {
        setFailed(true)
      }
    } finally {
      if (shareOpRef.current === op) shareOpRef.current = null
    }
  }

  const handlePlay = () => {
    if (!video) {
      void handleSaveOrShare()
      return
    }
    setFailed(false)
    mediaPlaybackCoordinator.setActiveId(instanceId)
    if (!resolvedUri && !fetchBusyRef.current) {
      setFetchNonce((n) => n + 1)
    }
  }

  const handlePlayerError = useCallback(() => {
    if (evictedUriRef.current === uri) {
      setFailed(true)
      mediaPlaybackCoordinator.releaseIfActive(instanceId)
      return
    }
    evictedUriRef.current = uri
    evictCachedPreview(uri, gatewayUrl)
    setResolvedUri(null)
    setFetchNonce((n) => n + 1)
  }, [gatewayUrl, instanceId, uri])

  if (video && isActive && resolvedUri) {
    return (
      <ActiveVideoCard
        key={resolvedUri}
        uri={resolvedUri}
        title={meta.title}
        video={video}
        colors={colors}
        styles={styles}
        onShare={() => {
          void handleSaveOrShare()
        }}
        onClose={() => {
          mediaPlaybackCoordinator.releaseIfActive(instanceId)
        }}
        onError={handlePlayerError}
      />
    )
  }

  const subtitle = loading
    ? t('chat.videoDownloading')
    : failed
      ? t('chat.videoDownloadFailed')
      : `${meta.ext} · ${video ? t('chat.videoTapPlayHoldSave') : t('chat.videoHoldOrTapToSave')}`

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${meta.title}, ${video ? t('chat.videoPlayLabel') : t('chat.saveOrShareMedia')}`}
      delayLongPress={250}
      onPress={handlePlay}
      onLongPress={() => {
        void handleSaveOrShare()
      }}
      style={({ pressed }) => [styles.card, pressed && styles.cardPressed]}
    >
      <View style={styles.badge}>
        {loading ? (
          <ActivityIndicator size="small" color={colors.background} />
        ) : (
          <Feather
            name={video ? 'play' : 'film'}
            size={18}
            color={colors.background}
          />
        )}
      </View>
      <View style={styles.body}>
        <Text style={styles.title} numberOfLines={1}>
          {meta.title}
        </Text>
        <Text
          style={[styles.subtitle, failed && styles.subtitleError]}
          numberOfLines={1}
        >
          {subtitle}
        </Text>
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('chat.saveOrShareMedia')}
        hitSlop={8}
        onPress={() => {
          void handleSaveOrShare()
        }}
        style={({ pressed }) => [styles.action, pressed && styles.cardPressed]}
      >
        <Feather
          name={failed ? 'refresh-cw' : 'share'}
          size={16}
          color={failed ? colors.danger : colors.textPrimary}
        />
      </Pressable>
    </Pressable>
  )
})

function ActiveVideoCard({
  uri,
  title,
  video,
  colors,
  styles,
  onShare,
  onClose,
  onError,
}: {
  uri: string
  title: string
  video: ExpoVideoModule
  colors: ThemePalette
  styles: ReturnType<typeof createStyles>
  onShare: () => void
  onClose: () => void
  onError: () => void
}) {
  const { t } = useTranslation()
  const VideoViewComponent = video.VideoView
  const player = video.useVideoPlayer(uri, (instance) => {
    enableSilentModePlayback()
    instance.loop = false
    instance.play()
  })

  useEffect(() => {
    const sub = player.addListener?.('statusChange', (payload) => {
      if (payload?.status === 'error') {
        onError()
      }
    })
    return () => {
      sub?.remove?.()
    }
  }, [onError, player])

  return (
    <View style={styles.playerCard}>
      <View style={styles.videoFrame}>
        <VideoViewComponent
          player={player}
          style={styles.videoSurface}
          contentFit="contain"
          nativeControls
          fullscreenOptions={{ enable: true }}
        />
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${title}, ${t('chat.saveOrShareMedia')}`}
        delayLongPress={250}
        onLongPress={onShare}
        style={styles.playerFooter}
      >
        <Text style={styles.title} numberOfLines={1}>
          {title}
        </Text>
        <View style={styles.footerActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('chat.saveOrShareMedia')}
            hitSlop={8}
            onPress={onShare}
            style={({ pressed }) => [
              styles.action,
              pressed && styles.cardPressed,
            ]}
          >
            <Feather name="share" size={15} color={colors.textPrimary} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('chat.videoClosePlayer')}
            hitSlop={8}
            onPress={onClose}
            style={({ pressed }) => [
              styles.action,
              pressed && styles.cardPressed,
            ]}
          >
            <Feather name="x" size={16} color={colors.textPrimary} />
          </Pressable>
        </View>
      </Pressable>
    </View>
  )
}

function createStyles(colors: ThemePalette) {
  return StyleSheet.create({
    card: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      backgroundColor: colors.surfaceSubtle,
      borderRadius: 16,
      borderCurve: 'continuous',
      paddingHorizontal: 12,
      paddingVertical: 12,
      marginVertical: 6,
      minHeight: 64,
    },
    cardPressed: {
      opacity: 0.84,
    },
    badge: {
      width: 40,
      height: 40,
      borderRadius: 20,
      backgroundColor: colors.textPrimary,
      alignItems: 'center',
      justifyContent: 'center',
    },
    body: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    title: {
      ...typography.bodyMedium,
      fontSize: 14,
      color: colors.textPrimary,
      flexShrink: 1,
    },
    subtitle: {
      ...typography.caption,
      color: colors.textSecondary,
    },
    subtitleError: {
      color: colors.danger,
    },
    action: {
      width: 34,
      height: 34,
      borderRadius: 17,
      backgroundColor: colors.surfaceElevated,
      alignItems: 'center',
      justifyContent: 'center',
    },
    playerCard: {
      backgroundColor: colors.surfaceSubtle,
      borderRadius: 16,
      borderCurve: 'continuous',
      overflow: 'hidden',
      marginVertical: 6,
    },
    videoFrame: {
      width: '100%',
      height: 300,
      backgroundColor: '#000000',
    },
    videoSurface: {
      width: '100%',
      height: '100%',
    },
    playerFooter: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
      paddingHorizontal: 12,
      paddingVertical: 10,
    },
    footerActions: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
  })
}
