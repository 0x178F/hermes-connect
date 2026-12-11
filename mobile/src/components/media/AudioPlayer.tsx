import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native'
import Feather from '@expo/vector-icons/Feather'

import {
  evictCachedPreview,
  getCachedPreviewUri,
  resolveCachedUri,
} from '@/core/storage/previewCache'
import {
  extractGatewayPreviewFileName,
  isGatewayOriginUrl,
  subscribeSealedPreviewFetcher,
} from '@/core/gateway/preview'
import { useTranslation } from '@/core/i18n'
import {
  type ThemePalette,
  typography,
  useEffectivePalette,
} from '@/core/theme/tokens'
import { useSettingsStore } from '@/store/useSettingsStore'
import { mediaPlaybackCoordinator } from './playbackCoordinator'

type ExpoAudioModule = typeof import('expo-audio')

// expo-audio resolves its native module at import time, so a static import
// crashes bundle evaluation on installs whose native binary lacks the module.
// Load it lazily and fall back to a static card until a compatible build runs.
let cachedAudio: ExpoAudioModule | null | undefined

function loadExpoAudio(): ExpoAudioModule | null {
  if (cachedAudio === undefined) {
    try {
      cachedAudio = require('expo-audio') as ExpoAudioModule
    } catch {
      cachedAudio = null
    }
  }
  return cachedAudio
}

/** Test-only reset for the single-active-player coordinator and lazy module cache. */
export function _resetAudioPlayerCoordinatorForTests(
  mockModule?: ExpoAudioModule | null,
): void {
  mediaPlaybackCoordinator.reset()
  cachedAudio = mockModule
}

function formatClock(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0
  const whole = Math.floor(safe)
  const minutes = Math.floor(whole / 60)
  const rest = whole % 60
  return `${minutes}:${String(rest).padStart(2, '0')}`
}

export const AudioPlayer = React.memo(function AudioPlayer({ uri }: { uri: string }) {
  const audio = loadExpoAudio()
  // No hooks above this line: the fallback and the impl are separate hook sets.
  if (!audio) return <UnavailableAudioCard />
  return <AudioPlayerCard uri={uri} audio={audio} />
})

function UnavailableAudioCard() {
  const { t } = useTranslation()
  const appTheme = useSettingsStore((s) => s.appTheme)
  const colors = useEffectivePalette(appTheme)
  const styles = useMemo(() => createStyles(colors), [colors])
  return (
    <View style={styles.card}>
      <View style={styles.toggle}>
        <Feather name="volume-x" size={17} color={colors.textMuted} />
      </View>
      <Text style={styles.unavailable}>{t('chat.audioUnavailable')}</Text>
    </View>
  )
}

function AudioPlayerCard({
  uri,
  audio,
}: {
  uri: string
  audio: ExpoAudioModule
}) {
  const instanceId = useId()
  const { t } = useTranslation()
  const gatewayUrl = useSettingsStore((s) => s.gatewayUrl)
  const appTheme = useSettingsStore((s) => s.appTheme)
  const colors = useEffectivePalette(appTheme)
  const styles = useMemo(() => createStyles(colors), [colors])

  const gatewayFileName = extractGatewayPreviewFileName(uri, gatewayUrl)
  const isGatewayPreview =
    Boolean(gatewayFileName) || isGatewayOriginUrl(uri, gatewayUrl)
  const memHit = getCachedPreviewUri(uri, gatewayFileName)

  const [isActive, setIsActive] = useState(false)
  const [resolvedUri, setResolvedUri] = useState<string | null>(
    memHit ?? (isGatewayPreview ? null : uri),
  )
  const [loading, setLoading] = useState(false)
  const [knownDuration, setKnownDuration] = useState(0)
  const [fetchNonce, setFetchNonce] = useState(0)
  const resolvingRef = useRef(false)
  const evictedUriRef = useRef<string | null>(null)

  useEffect(() => {
    return mediaPlaybackCoordinator.subscribe(() => {
      setIsActive(mediaPlaybackCoordinator.getActiveId() === instanceId)
    })
  }, [instanceId])

  useEffect(() => {
    return () => {
      mediaPlaybackCoordinator.releaseIfActive(instanceId)
    }
  }, [instanceId])

  useEffect(() => {
    mediaPlaybackCoordinator.releaseIfActive(instanceId)
    const cached = getCachedPreviewUri(uri, gatewayFileName)
    setResolvedUri(cached ?? (isGatewayPreview ? null : uri))
    setKnownDuration(0)
    setLoading(false)
    evictedUriRef.current = null
  }, [gatewayFileName, instanceId, isGatewayPreview, uri])

  // If the active card is still waiting on a gateway connection, retry once
  // the sealed fetcher becomes available, without interrupting an in-flight load.
  useEffect(() => {
    if (!isActive || !isGatewayPreview || resolvedUri) return
    return subscribeSealedPreviewFetcher((landedName) => {
      if (landedName && gatewayFileName && landedName !== gatewayFileName) return
      if (!resolvingRef.current) {
        setFetchNonce((n) => n + 1)
      }
    })
  }, [gatewayFileName, isActive, isGatewayPreview, resolvedUri])

  // Resolve on demand when the user activates this card so sibling audio
  // bubbles never flood the sealed RPC queue or starve newer messages.
  useEffect(() => {
    if (!isActive) {
      setLoading(false)
      return
    }
    if (!isGatewayPreview) {
      setResolvedUri(uri)
      return
    }
    if (resolvedUri) return
    let mounted = true
    resolvingRef.current = true
    setLoading(true)
    void resolveCachedUri(uri, { sealedOnly: true })
      .then((localUri) => {
        if (!mounted) return
        if (localUri) setResolvedUri(localUri)
      })
      .catch(() => {})
      .finally(() => {
        if (mounted) {
          resolvingRef.current = false
          setLoading(false)
        }
      })
    return () => {
      mounted = false
      resolvingRef.current = false
    }
  }, [fetchNonce, isActive, isGatewayPreview, resolvedUri, uri])

  const handlePlayerError = useCallback(() => {
    if (!isGatewayPreview || evictedUriRef.current === uri) {
      mediaPlaybackCoordinator.releaseIfActive(instanceId)
      return
    }
    evictedUriRef.current = uri
    evictCachedPreview(uri, gatewayUrl)
    setResolvedUri(null)
    setFetchNonce((n) => n + 1)
  }, [gatewayUrl, instanceId, isGatewayPreview, uri])

  if (isActive && resolvedUri) {
    return (
      <ActiveAudioPlayer
        key={resolvedUri}
        uri={resolvedUri}
        audio={audio}
        colors={colors}
        styles={styles}
        onDuration={setKnownDuration}
        onError={handlePlayerError}
      />
    )
  }

  const activate = () => {
    mediaPlaybackCoordinator.setActiveId(instanceId)
    if (!resolvedUri && !resolvingRef.current) {
      setFetchNonce((n) => n + 1)
    }
  }

  return (
    <View style={styles.card}>
      <Pressable
        accessibilityLabel={t('chat.audioPlayLabel')}
        accessibilityRole="button"
        hitSlop={6}
        onPress={activate}
        style={({ pressed }) => [styles.toggle, pressed && styles.togglePressed]}
      >
        {loading ? (
          <ActivityIndicator size="small" color={colors.background} />
        ) : (
          <Feather name="play" size={17} color={colors.background} />
        )}
      </Pressable>
      <View style={styles.track}>
        <View style={[styles.trackFill, { width: '0%' }]} />
      </View>
      <Text style={styles.clock}>
        {knownDuration > 0 ? `0:00 / ${formatClock(knownDuration)}` : '--:--'}
      </Text>
    </View>
  )
}

function ActiveAudioPlayer({
  uri,
  audio,
  colors,
  styles,
  onDuration,
  onError,
}: {
  uri: string
  audio: ExpoAudioModule
  colors: ThemePalette
  styles: ReturnType<typeof createStyles>
  onDuration: (seconds: number) => void
  onError: () => void
}) {
  const { t } = useTranslation()
  const source = useMemo(() => ({ uri }), [uri])
  const player = audio.useAudioPlayer(source)
  const status = audio.useAudioPlayerStatus(player)
  const silentModeApplied = useRef(false)
  const autoPlayedRef = useRef(false)

  useEffect(() => {
    if (status.isLoaded && Number.isFinite(status.duration) && status.duration > 0) {
      onDuration(status.duration)
    }
  }, [onDuration, status.duration, status.isLoaded])

  useEffect(() => {
    if (autoPlayedRef.current || !status.isLoaded || status.error) return
    autoPlayedRef.current = true
    if (!silentModeApplied.current) {
      silentModeApplied.current = true
      void audio.setAudioModeAsync({ playsInSilentMode: true }).catch(() => {})
    }
    player.play()
  }, [audio, player, status.error, status.isLoaded])

  // A corrupt cached copy makes the player error out with duration stuck at 0.
  // Evict and re-resolve once per URI so recycled cells can still self-heal.
  useEffect(() => {
    if (status.error) {
      onError()
    }
  }, [onError, status.error])

  const duration = status.isLoaded ? Math.max(0, status.duration) : 0
  const position = Math.max(0, status.currentTime)
  const progress =
    duration > 0 ? Math.min(1, Math.max(0, position / duration)) : 0
  const finished =
    status.didJustFinish || (duration > 0 && position >= duration - 0.05)

  const togglePlayback = () => {
    if (status.playing) {
      player.pause()
      return
    }
    if (!silentModeApplied.current) {
      silentModeApplied.current = true
      void audio.setAudioModeAsync({ playsInSilentMode: true }).catch(() => {})
    }
    if (finished) {
      void player
        .seekTo(0)
        .then(() => player.play())
        .catch(() => {})
      return
    }
    player.play()
  }

  return (
    <View style={styles.card}>
      <Pressable
        accessibilityLabel={
          status.playing ? t('chat.audioPauseLabel') : t('chat.audioPlayLabel')
        }
        accessibilityRole="button"
        hitSlop={6}
        onPress={togglePlayback}
        style={({ pressed }) => [styles.toggle, pressed && styles.togglePressed]}
      >
        <Feather
          name={status.playing ? 'pause' : 'play'}
          size={17}
          color={colors.background}
        />
      </Pressable>
      <View style={styles.track}>
        <View
          style={[styles.trackFill, { width: `${Math.round(progress * 100)}%` }]}
        />
      </View>
      <Text style={styles.clock}>
        {status.isLoaded
          ? `${formatClock(position)} / ${formatClock(duration)}`
          : '...'}
      </Text>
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
      minHeight: 52,
    },
    toggle: {
      width: 38,
      height: 38,
      borderRadius: 19,
      backgroundColor: colors.textPrimary,
      alignItems: 'center',
      justifyContent: 'center',
    },
    togglePressed: {
      opacity: 0.82,
    },
    track: {
      flex: 1,
      height: 3,
      borderRadius: 1.5,
      backgroundColor: colors.border,
      overflow: 'hidden',
    },
    trackFill: {
      height: 3,
      borderRadius: 1.5,
      backgroundColor: colors.textPrimary,
    },
    clock: {
      ...typography.mono,
      fontSize: 12,
      color: colors.textPrimary,
      fontVariant: ['tabular-nums' as const],
    },
    unavailable: {
      flex: 1,
      fontSize: 13,
      color: colors.textMuted,
    },
  })
}
