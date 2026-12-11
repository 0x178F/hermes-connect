import React, { useEffect, useRef, useState } from 'react'
import {
  Keyboard,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import Animated, { FadeInDown } from 'react-native-reanimated'
import Feather from '@expo/vector-icons/Feather'
import * as DocumentPicker from 'expo-document-picker'
import { File } from 'expo-file-system'
import * as Haptics from 'expo-haptics'
import * as ImagePicker from 'expo-image-picker'

import { GlassSurface } from '@/components/ui/GlassSurface'
import { useGateway } from '@/runtime/GatewayProvider'
import { type SlashCompletionItem } from '@/core/gateway/protocol'
import {
  dedupeSlashCompletions,
  orderSlashCompletions,
} from '@/core/slash'
import { useTranslation } from '@/core/i18n'
import {
  subscribeNativeMediaInput,
  type NativeMediaItem,
} from '@/core/media/nativeMediaInput'
import {
  canUseNativeLiquidGlass,
  type ThemePalette,
  radius,
  spacing,
  typography,
  useEffectivePalette,
} from '@/core/theme/tokens'
import { useChatStore } from '@/store/useChatStore'
import { useSettingsStore } from '@/store/useSettingsStore'
import { PressableScale } from '@/components/ui/PressableScale'

function inferBase64ImageMime(base64: string): string {
  if (base64.startsWith('iVBOR')) return 'image/png'
  if (base64.startsWith('R0lGOD')) return 'image/gif'
  if (base64.startsWith('UklGR')) return 'image/webp'
  return 'image/jpeg'
}

interface StagedAttachment {
  name: string
  kind: 'image' | 'file'
  refText?: string
  /** Local data-URL kept for the sender's own bubble (the upload only
   *  returns a refText; without this the image never echoes back). */
  localUri?: string
  scope: DraftScope
}
type DraftScope = {
  gatewayUrl: string | null
  profile: string
  sessionId: string | null
  storedSessionId: string | null
  switching: boolean
  inFlightImages: number
}
type PendingDraft = { scope: DraftScope }

const MAX_ATTACH_BYTES = 8 * 1024 * 1024
const MAX_IMAGES_PER_MESSAGE = 10

export const Composer = React.memo(function Composer({
  isStreaming,
  disabled,
  nativeMediaActive = true,
  modelLabel,
  editingDraft,
  onCancelEdit,
  onOpenModelPicker,
  onAttachImage,
  onAttachFile,
  onSend,
  onInterrupt,
}: {
  isStreaming: boolean
  disabled?: boolean
  nativeMediaActive?: boolean
  modelLabel?: string
  editingDraft?: { key: number; text: string } | null
  onCancelEdit?: () => void
  onOpenModelPicker?: () => void
  onAttachImage?: (
    base64: string,
    filename: string,
    localUri?: string,
  ) => Promise<{ attached: boolean }>
  onAttachFile?: (dataUrl: string, filename: string) => Promise<{ refText: string | null }>
  onSend: (text: string, image?: string | string[]) => Promise<void | boolean>
  onInterrupt: () => void
}) {
  const { t } = useTranslation()
  const { client, connectionState } = useGateway()
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const storedSessionId = useChatStore((s) => s.storedSessionId) ?? null
  const profile = useSettingsStore((s) => s.profile) ?? 'default'
  const appTheme = useSettingsStore((s) => s.appTheme)
  const palette = useEffectivePalette(appTheme)
  const hasNativeGlass = canUseNativeLiquidGlass()
  const styles = React.useMemo(
    () => createStyles(palette, hasNativeGlass),
    [palette, hasNativeGlass],
  )

  const [text, setText] = useState('')
  const inputRef = useRef<React.ComponentRef<typeof TextInput>>(null)
  const appliedEditKeyRef = useRef<number | null>(null)
  const [focused, setFocused] = useState(false)
  const [attachments, setAttachments] = useState<StagedAttachment[]>([])
  const [attaching, setAttaching] = useState(false)
  const [sending, setSending] = useState(false)
  const [sendFailed, setSendFailed] = useState(false)
  const draftRevision = useRef(0)
  const [pickerMenuVisible, setPickerMenuVisible] = useState(false)
  const [slashItems, setSlashItems] = useState<SlashCompletionItem[]>([])
  const [isDropActive, setIsDropActive] = useState(false)
  const isSwitchingSession = useChatStore((s) => s.isSwitchingSession)
  const gatewayUrl = useSettingsStore((s) => s.gatewayUrl)
  const scope = useRef<DraftScope>({
    gatewayUrl,
    profile,
    sessionId: activeSessionId,
    storedSessionId,
    switching: isSwitchingSession,
    inFlightImages: 0,
  })
  const pendingUpload = useRef<PendingDraft | null>(null)
  const pendingSend = useRef<PendingDraft | null>(null)
  const nativeQueueRef = useRef<Promise<void>>(Promise.resolve())
  const unmountedRef = useRef(false)
  const attachmentsRef = useRef(attachments)
  attachmentsRef.current = attachments
  const countUsedImageSlots = (targetScope: DraftScope) =>
    attachmentsRef.current.filter(
      (a) => a.kind === 'image' && a.scope === targetScope,
    ).length + targetScope.inFlightImages
  const handleNativeMediaRef = useRef<(item: NativeMediaItem) => Promise<void>>(
    async () => {},
  )
  const handleNativeErrorRef = useRef<
    (reason: 'too_large' | 'unsupported', kind: 'image' | 'file') => void
  >(() => {})
  const previous = scope.current
  const ownPending =
    pendingUpload.current?.scope === previous ||
    pendingSend.current?.scope === previous
  const ownFirstSession =
    previous.sessionId === null &&
    activeSessionId !== null &&
    (previous.storedSessionId === null || previous.storedSessionId === storedSessionId) &&
    ownPending
  const ownFirstSessionSwitch =
    ownPending &&
    previous.sessionId === null &&
    activeSessionId === null &&
    previous.storedSessionId === storedSessionId &&
    isSwitchingSession
  const sameStoredSession =
    previous.storedSessionId !== null &&
    previous.storedSessionId === storedSessionId &&
    !isSwitchingSession
  const storedSessionChanged =
    previous.storedSessionId !== storedSessionId && !ownFirstSession
  if (
    previous.gatewayUrl !== gatewayUrl ||
    previous.profile !== profile ||
    (isSwitchingSession && !previous.switching && !ownFirstSessionSwitch) ||
    storedSessionChanged ||
    (previous.sessionId !== activeSessionId && !ownFirstSession && !sameStoredSession)
  ) {
    // Object identity tracks the draft generation, including returning to an earlier session.
    scope.current = {
      gatewayUrl,
      profile,
      sessionId: activeSessionId,
      storedSessionId,
      switching: isSwitchingSession,
      inFlightImages: 0,
    }
  } else {
    previous.sessionId = activeSessionId
    previous.storedSessionId = storedSessionId
    previous.switching = isSwitchingSession
  }
  const currentScope = scope.current
  useEffect(() => {
    return () => {
      unmountedRef.current = true
      pendingUpload.current = null
      pendingSend.current = null
    }
  }, [])
  useEffect(() => {
    const hasStale = attachmentsRef.current.some(
      (item) => item.scope !== currentScope,
    )
    if (hasStale) {
      useChatStore.getState().clearStagedImages?.()
      setAttachments((items) =>
        items.filter((item) => item.scope === currentScope),
      )
    }
    setSlashItems((prev) => (prev.length === 0 ? prev : []))
    if (pendingUpload.current?.scope !== currentScope) pendingUpload.current = null
    if (pendingSend.current?.scope !== currentScope) pendingSend.current = null
    setAttaching(pendingUpload.current !== null)
    setSending(pendingSend.current !== null)
    setSendFailed(false)
  }, [currentScope])
  const updateText = (value: string) => { draftRevision.current++; setText(value); setSendFailed(false) }

  const handleSend = async () => {
    const trimmed = text.trim()
    if (!canSend || pendingUpload.current || pendingSend.current) return
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {})

    const fileRefs = attachments
      .filter((a) => a.kind === 'file' && a.refText)
      .map((a) => a.refText!)
      .join(' ')

    let finalPrompt = trimmed
    if (fileRefs) {
      finalPrompt = finalPrompt
        ? `${fileRefs}\n${finalPrompt}`
        : t('chat.inspectFilePrompt', { files: fileRefs })
    } else if (!finalPrompt && attachments.length > 0) {
      finalPrompt = t('chat.inspectImagePrompt')
    }

    const pending = { scope: scope.current }
    const revision = draftRevision.current
    const sentAttachments = attachments
    pendingSend.current = pending
    setPickerMenuVisible(false)
    setSending(true)
    setSendFailed(false)
    try {
      const imageUris = sentAttachments
        .filter((a): a is StagedAttachment & { localUri: string } => a.kind === 'image' && Boolean(a.localUri))
        .map((a) => a.localUri)
      const accepted = await onSend(
        finalPrompt,
        imageUris.length > 1 ? imageUris : imageUris[0],
      )
      if (pendingSend.current !== pending || scope.current !== pending.scope) return
      if (accepted === false) { setSendFailed(true); return }
      if (draftRevision.current === revision) {
        setText('')
        setSlashItems([])
      }
      setAttachments((items) => items.filter((item) => !sentAttachments.includes(item)))
    } catch {
      if (pendingSend.current === pending && scope.current === pending.scope) setSendFailed(true)
    } finally {
      if (pendingSend.current === pending) {
        pendingSend.current = null
        setSending(false)
      }
    }
  }

  // Shared staging path for every upload kind: the upload and its staged chip
  // belong to the scope (server/profile/session) in which the picker opened, so
  // a result landing after a session switch is dropped.
  const runScopedUpload = async (
    started: DraftScope,
    fn: (pending: PendingDraft) => Promise<void>,
  ): Promise<void> => {
    if (
      unmountedRef.current ||
      scope.current !== started ||
      pendingUpload.current !== null ||
      pendingSend.current !== null
    ) {
      return
    }
    const pending: PendingDraft = { scope: started }
    pendingUpload.current = pending
    setAttaching(true)
    try {
      await fn(pending)
    } finally {
      if (pendingUpload.current === pending) {
        pendingUpload.current = null
        setAttaching(false)
      }
    }
  }

  const stageUpload = async (
    name: string,
    kind: 'image' | 'file',
    upload: () => Promise<
      { attached?: boolean; refText?: string | null } | null | void
    >,
    started: DraftScope,
    pending: PendingDraft,
    localUri?: string,
  ): Promise<boolean> => {
    if (
      unmountedRef.current ||
      pendingUpload.current !== pending ||
      scope.current !== pending.scope ||
      pendingSend.current !== null
    ) {
      return false
    }
    const result = await upload()
    if (pendingUpload.current !== pending || scope.current !== pending.scope) {
      return false
    }
    const refText = result?.refText ?? null
    const attached = kind === 'file' ? Boolean(refText) : Boolean(result?.attached ?? true)
    if (!attached) return false
    void Haptics.notificationAsync(
      Haptics.NotificationFeedbackType.Success,
    ).catch(() => {})
    setAttachments((prev) => [
      ...prev,
      {
        name,
        kind,
        ...(refText ? { refText } : {}),
        ...(kind === 'image' && localUri ? { localUri } : {}),
        scope: started,
      },
    ])
    return true
  }

  const [pickerBusy, setPickerBusy] = useState(false)
  const pickerBusyRef = useRef(false)
  const attachImageAssets = async (
    res: Awaited<ReturnType<typeof ImagePicker.launchImageLibraryAsync>>,
    nameFallback: string,
    started: DraftScope,
  ) => {
    if (!onAttachImage || res.canceled || !res.assets?.length) return
    const extForMime = (mime: string): string => {
      if (mime === 'image/png') return 'png'
      if (mime === 'image/webp') return 'webp'
      if (mime === 'image/gif') return 'gif'
      return 'jpg'
    }
    await runScopedUpload(started, async (pending) => {
      for (let i = 0; i < res.assets.length; i += 1) {
        if (pendingUpload.current !== pending || scope.current !== started) return
        if (countUsedImageSlots(started) >= MAX_IMAGES_PER_MESSAGE) {
          void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {})
          useChatStore.setState({
            error: t('errors.imageLimitReached', { max: MAX_IMAGES_PER_MESSAGE }),
          })
          return
        }
        const asset = res.assets[i]!
        let knownSize = 0
        let base64 = asset.base64 ?? null
        try {
          knownSize =
            typeof asset.fileSize === 'number' && asset.fileSize > 0
              ? asset.fileSize
              : asset.uri
                ? new File(asset.uri).size
                : 0
          if (knownSize > MAX_ATTACH_BYTES) {
            void Haptics.notificationAsync(
              Haptics.NotificationFeedbackType.Error,
            ).catch(() => {})
            useChatStore.setState({ error: t('errors.imageAttachFailed') })
            continue
          }
          if (!base64 && asset.uri) {
            base64 = await new File(asset.uri).base64()
          }
        } catch {
          if (!unmountedRef.current && scope.current === started) {
            useChatStore.setState({ error: t('errors.imageAttachFailed') })
          }
          continue
        }
        if (
          unmountedRef.current ||
          pendingUpload.current !== pending ||
          scope.current !== started ||
          pendingSend.current !== null
        ) {
          return
        }
        if (!base64) {
          useChatStore.setState({ error: t('errors.imageAttachFailed') })
          continue
        }
        const mime = inferBase64ImageMime(base64)
        const ext = extForMime(mime)
        const rawName = asset.fileName?.trim()
        const name = rawName
          ? rawName.replace(/\.(heic|heif)$/i, `.${ext}`)
          : `${nameFallback}-${Date.now()}-${i + 1}.${ext}`
        if (base64.length * 0.75 > MAX_ATTACH_BYTES) {
          void Haptics.notificationAsync(
            Haptics.NotificationFeedbackType.Error,
          ).catch(() => {})
          useChatStore.setState({ error: t('errors.imageAttachFailed') })
          continue
        }
        const previewUri = asset.uri || `data:${mime};base64,${base64}`
        started.inFlightImages += 1
        try {
          await stageUpload(
            name,
            'image',
            () => onAttachImage(base64, name, previewUri),
            started,
            pending,
            previewUri,
          )
        } finally {
          started.inFlightImages = Math.max(0, started.inFlightImages - 1)
        }
      }
    })
  }

  const handlePickPhotos = async () => {
    setPickerMenuVisible(false)
    if (
      disabled ||
      isSwitchingSession ||
      sending ||
      pendingSend.current !== null ||
      !onAttachImage ||
      attaching ||
      pendingUpload.current !== null ||
      pickerBusyRef.current
    ) {
      return
    }
    const started = scope.current
    const remainingSlots = MAX_IMAGES_PER_MESSAGE - countUsedImageSlots(started)
    if (remainingSlots <= 0) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {})
      useChatStore.setState({
        error: t('errors.imageLimitReached', { max: MAX_IMAGES_PER_MESSAGE }),
      })
      return
    }
    pickerBusyRef.current = true
    setPickerBusy(true)
    let res: Awaited<ReturnType<typeof ImagePicker.launchImageLibraryAsync>> | null = null
    try {
      res = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsMultipleSelection: true,
        selectionLimit: remainingSlots,
        base64: false,
        quality: 0.82,
      })
    } catch (err) {
      if (scope.current === started) {
        useChatStore.setState({
          error: err instanceof Error && err.message ? err.message : t('errors.imageAttachFailed'),
        })
      }
      return
    } finally {
      pickerBusyRef.current = false
      setPickerBusy(false)
    }
    if (!res || scope.current !== started) return
    try {
      await attachImageAssets(res, 'photo', started)
    } catch (err) {
      if (scope.current === started) {
        useChatStore.setState({
          error: err instanceof Error && err.message ? err.message : t('errors.imageAttachFailed'),
        })
      }
    }
  }

  const handleOpenCamera = async () => {
    setPickerMenuVisible(false)
    if (
      disabled ||
      isSwitchingSession ||
      sending ||
      pendingSend.current !== null ||
      !onAttachImage ||
      attaching ||
      pendingUpload.current !== null ||
      pickerBusyRef.current
    ) {
      return
    }
    const started = scope.current
    if (countUsedImageSlots(started) >= MAX_IMAGES_PER_MESSAGE) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {})
      useChatStore.setState({
        error: t('errors.imageLimitReached', { max: MAX_IMAGES_PER_MESSAGE }),
      })
      return
    }
    pickerBusyRef.current = true
    setPickerBusy(true)
    let res: Awaited<ReturnType<typeof ImagePicker.launchCameraAsync>> | null = null
    try {
      const perm = await ImagePicker.requestCameraPermissionsAsync()
      if (!perm.granted) {
        if (scope.current === started) {
          useChatStore.setState({ error: t('errors.imageAttachFailed') })
        }
        return
      }
      res = await ImagePicker.launchCameraAsync({
        mediaTypes: ['images'],
        base64: false,
        quality: 0.82,
      })
    } catch (err) {
      if (scope.current === started) {
        useChatStore.setState({
          error: err instanceof Error && err.message ? err.message : t('errors.imageAttachFailed'),
        })
      }
      return
    } finally {
      pickerBusyRef.current = false
      setPickerBusy(false)
    }
    if (!res || scope.current !== started) return
    try {
      await attachImageAssets(res, 'camera', started)
    } catch (err) {
      if (scope.current === started) {
        useChatStore.setState({
          error: err instanceof Error && err.message ? err.message : t('errors.imageAttachFailed'),
        })
      }
    }
  }

  const attachLocalFile = async (
    uri: string,
    name: string,
    mime: string,
    started: DraftScope,
    kindHint?: 'image' | 'file',
  ) => {
    await runScopedUpload(started, async (pending) => {
      const fileObj = new File(uri)
      let b64: string
      try {
        if (fileObj.size > MAX_ATTACH_BYTES) {
          void Haptics.notificationAsync(
            Haptics.NotificationFeedbackType.Error,
          ).catch(() => {})
          useChatStore.setState({
            error:
              kindHint === 'image' || mime.startsWith('image/')
                ? t('errors.imageAttachFailed')
                : t('errors.fileAttachFailed'),
          })
          return
        }
        b64 = await fileObj.base64()
      } finally {
        try {
          if (fileObj.exists) fileObj.delete()
        } catch {}
      }
      if (
        unmountedRef.current ||
        pendingUpload.current !== pending ||
        scope.current !== started ||
        pendingSend.current !== null
      ) {
        return
      }
      const isImage = (kindHint === 'image' || mime.startsWith('image/')) && Boolean(onAttachImage)
      if (b64.length * 0.75 > MAX_ATTACH_BYTES) {
        void Haptics.notificationAsync(
          Haptics.NotificationFeedbackType.Error,
        ).catch(() => {})
        useChatStore.setState({
          error: isImage
            ? t('errors.imageAttachFailed')
            : t('errors.fileAttachFailed'),
        })
        return
      }
      const effectiveMime = isImage ? inferBase64ImageMime(b64) : mime
      const dataUrl = `data:${effectiveMime};base64,${b64}`

      if (isImage && onAttachImage) {
        if (countUsedImageSlots(started) >= MAX_IMAGES_PER_MESSAGE) {
          void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {})
          useChatStore.setState({
            error: t('errors.imageLimitReached', { max: MAX_IMAGES_PER_MESSAGE }),
          })
          return
        }
        started.inFlightImages += 1
        try {
          await stageUpload(
            name,
            'image',
            () => onAttachImage(b64, name, dataUrl),
            started,
            pending,
            dataUrl,
          )
        } finally {
          started.inFlightImages = Math.max(0, started.inFlightImages - 1)
        }
      } else if (onAttachFile) {
        await stageUpload(name, 'file', () => onAttachFile(dataUrl, name), started, pending)
      }
    })
  }

  const handlePickDocument = async () => {
    setPickerMenuVisible(false)
    if (
      disabled ||
      isSwitchingSession ||
      sending ||
      pendingSend.current !== null ||
      attaching ||
      pendingUpload.current !== null ||
      pickerBusyRef.current
    ) {
      return
    }
    const started = scope.current
    pickerBusyRef.current = true
    setPickerBusy(true)
    let res: Awaited<ReturnType<typeof DocumentPicker.getDocumentAsync>> | null = null
    try {
      res = await DocumentPicker.getDocumentAsync({
        type: '*/*',
        copyToCacheDirectory: true,
      })
    } catch (err) {
      if (scope.current === started) {
        useChatStore.setState({
          error: err instanceof Error && err.message ? err.message : t('errors.fileAttachFailed'),
        })
      }
      return
    } finally {
      pickerBusyRef.current = false
      setPickerBusy(false)
    }
    if (!res || res.canceled || !res.assets?.[0] || scope.current !== started) return
    const asset = res.assets[0]
    const name = asset.name || `file-${Date.now()}`
    const mime = asset.mimeType || 'application/octet-stream'
    try {
      await attachLocalFile(asset.uri, name, mime, started)
    } catch (err) {
      if (scope.current === started) {
        useChatStore.setState({
          error: err instanceof Error && err.message ? err.message : t('errors.fileAttachFailed'),
        })
      }
    }
  }

  handleNativeMediaRef.current = async (item: NativeMediaItem) => {
    if (
      unmountedRef.current ||
      disabled ||
      isSwitchingSession ||
      !nativeMediaActive ||
      pickerBusyRef.current ||
      pendingUpload.current !== null ||
      pendingSend.current !== null
    ) {
      try {
        const f = new File(item.uri)
        if (f.exists) f.delete()
      } catch {}
      return
    }
    const started = scope.current
    try {
      await attachLocalFile(item.uri, item.name, item.mimeType, started, item.kind)
    } catch (err) {
      if (!unmountedRef.current && scope.current === started) {
        useChatStore.setState({
          error:
            err instanceof Error && err.message
              ? err.message
              : item.kind === 'image'
                ? t('errors.imageAttachFailed')
                : t('errors.fileAttachFailed'),
        })
      }
    }
  }

  handleNativeErrorRef.current = (_reason, kind) => {
    if (unmountedRef.current || disabled || !nativeMediaActive) return
    void Haptics.notificationAsync(
      Haptics.NotificationFeedbackType.Error,
    ).catch(() => {})
    useChatStore.setState({
      error:
        kind === 'image'
          ? t('errors.imageAttachFailed')
          : t('errors.fileAttachFailed'),
    })
  }

  const mediaInputEnabled = !disabled && nativeMediaActive
  useEffect(() => {
    if (!mediaInputEnabled) {
      setIsDropActive(false)
      return
    }
    return subscribeNativeMediaInput({
      onDropActive: setIsDropActive,
      onError: (reason, kind) => handleNativeErrorRef.current(reason, kind),
      onMedia: (item) => {
        nativeQueueRef.current = nativeQueueRef.current
          .then(() => handleNativeMediaRef.current(item))
          .catch(() => {})
      },
    })
  }, [mediaInputEnabled])

  useEffect(() => {
    if (!editingDraft) {
      if (appliedEditKeyRef.current !== null && pendingSend.current === null) {
        draftRevision.current += 1
        setText('')
        setSlashItems([])
        setSendFailed(false)
      }
      appliedEditKeyRef.current = null
      return
    }
    if (appliedEditKeyRef.current === editingDraft.key) return
    appliedEditKeyRef.current = editingDraft.key
    draftRevision.current += 1
    setText(editingDraft.text)
    setSlashItems([])
    setSendFailed(false)
    setPickerMenuVisible(false)
    const timer = setTimeout(() => {
      inputRef.current?.focus()
    }, 60)
    return () => clearTimeout(timer)
  }, [editingDraft])

  const handleInterrupt = () => {
    void Haptics.notificationAsync(
      Haptics.NotificationFeedbackType.Warning,
    ).catch(() => {})
    onInterrupt()
  }

  const isUploading = attaching || pickerBusy
  const canSend =
    (Boolean(text.trim()) || attachments.length > 0) &&
    !disabled &&
    !isSwitchingSession &&
    !isUploading &&
    !sending
  const expanded =
    focused ||
    text.length > 0 ||
    attachments.length > 0 ||
    slashItems.length > 0 ||
    Boolean(editingDraft)

  const plusDisabled = disabled || sending || isSwitchingSession
  const plusButton = (
    <PressableScale
      variant="glass"
      disabled={plusDisabled}
      onPress={() => {
        if (plusDisabled) return
        Keyboard.dismiss()
        setPickerMenuVisible((prev) => !prev)
      }}
      hitSlop={10}
      accessibilityLabel={t('chat.attachLabel')}
      style={[
        styles.plusBtn,
        expanded && styles.plusBtnExpanded,
        plusDisabled && { opacity: 0.45 },
      ]}
    >
      <Feather
        name={isUploading ? 'loader' : 'plus'}
        size={expanded ? 22 : 29}
        color={palette.textPrimary}
      />
    </PressableScale>
  )

  const rightControls = (
    <View style={styles.rightControls}>
      {isStreaming ? (
        <PressableScale
          variant="glass"
          haptic={false}
          onPress={handleInterrupt}
          hitSlop={8}
          accessibilityLabel={t('chat.stopLabel')}
          style={[styles.sendCircle, styles.stopCircle]}
        >
          <View style={styles.stopSquareIcon} />
        </PressableScale>
      ) : null}

      {canSend ? (
        <PressableScale
          variant="glass"
          haptic={false}
          onPress={handleSend}
          hitSlop={8}
          accessibilityLabel={t('chat.sendLabel')}
          style={styles.sendCircle}
        >
          <Feather
            name="arrow-up"
            size={18}
            color={palette.background}
          />
        </PressableScale>
      ) : null}
    </View>
  )

  useEffect(() => {
    const slashTokenMatch = /^\s*(\/[^\s]*)$/.exec(text)
    if (!slashTokenMatch || connectionState !== 'open') {
      setSlashItems((prev) => (prev.length === 0 ? prev : []))
      return
    }
    const token = slashTokenMatch[1] ?? '/'
    let cancelled = false
    const timer = setTimeout(() => {
      void client
        .call('complete.slash', {
          text: token,
          ...(activeSessionId ? { session_id: activeSessionId } : {}),
          profile,
        })
        .then((res) => {
          if (cancelled) return
          const deduped = dedupeSlashCompletions(res.items ?? [])
          if (token === '/') {
            setSlashItems(orderSlashCompletions(deduped).slice(0, 40))
          } else {
            setSlashItems(deduped.slice(0, 30))
          }
        })
        .catch(() => {
          if (!cancelled) setSlashItems([])
        })
    }, 60)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [activeSessionId, client, connectionState, profile, text])

  return (
    <View style={styles.outer}>
      {pickerMenuVisible ? (
        <>
          <Pressable
            style={styles.attachBackdrop}
            onPress={() => setPickerMenuVisible(false)}
            accessibilityRole="button"
            accessibilityLabel={t('common.closeSheet')}
          />
          <Animated.View
            entering={FadeInDown.duration(130)}
            style={styles.attachMenuWrap}
          >
            <GlassSurface palette={palette} borderRadius={20}>
              <View style={styles.sheetList}>
                <Pressable
                  style={({ pressed }) => [
                    styles.sheetRow,
                    pressed && styles.sheetRowPressed,
                  ]}
                  onPress={() => {
                    void handlePickPhotos()
                  }}
                >
                  <Feather name="image" size={17} color={palette.textPrimary} />
                  <Text style={styles.sheetRowTitle}>{t('chat.attachPhotos')}</Text>
                </Pressable>

                <View style={styles.sheetDivider} />

                <Pressable
                  style={({ pressed }) => [
                    styles.sheetRow,
                    pressed && styles.sheetRowPressed,
                  ]}
                  onPress={() => {
                    void handleOpenCamera()
                  }}
                >
                  <Feather name="camera" size={17} color={palette.textPrimary} />
                  <Text style={styles.sheetRowTitle}>{t('chat.attachCamera')}</Text>
                </Pressable>

                <View style={styles.sheetDivider} />

                <Pressable
                  style={({ pressed }) => [
                    styles.sheetRow,
                    pressed && styles.sheetRowPressed,
                  ]}
                  onPress={() => {
                    void handlePickDocument()
                  }}
                >
                  <Feather name="file-text" size={17} color={palette.textPrimary} />
                  <Text style={styles.sheetRowTitle}>{t('chat.attachFiles')}</Text>
                </Pressable>
              </View>
            </GlassSurface>
          </Animated.View>
        </>
      ) : null}

      {slashItems.length > 0 ? (
        <Animated.View
          entering={FadeInDown.duration(140)}
          style={styles.slashMenuWrap}
        >
          <GlassSurface
            palette={palette}
            borderRadius={22}
            style={styles.slashScroll}
          >
            <ScrollView
              style={styles.slashScroll}
              keyboardShouldPersistTaps="always"
              showsVerticalScrollIndicator={false}
            >
              {slashItems.map((item, idx) => (
                <Pressable
                  key={`${item.display}-${idx}`}
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => {})
                    setSlashItems([])
                    updateText(`${item.display} `)
                  }}
                  style={({ pressed }) => [
                    styles.slashRow,
                    idx > 0 && styles.slashRowDivider,
                    pressed && styles.sheetRowPressed,
                  ]}
                >
                  <View style={styles.slashIconBadge}>
                    <Feather
                      name={item.kind === 'skill' ? 'zap' : 'terminal'}
                      size={12}
                      color={palette.textPrimary}
                    />
                  </View>
                  <View style={styles.slashTextCol}>
                    <Text style={styles.slashCmdText} numberOfLines={1}>
                      {item.display}
                    </Text>
                    {item.meta ? (
                      <Text style={styles.slashMetaText} numberOfLines={1}>
                        {item.meta}
                      </Text>
                    ) : null}
                  </View>
                </Pressable>
              ))}
            </ScrollView>
          </GlassSurface>
        </Animated.View>
      ) : null}

      <GlassSurface
        palette={palette}
        borderRadius={26}
        tint="regular"
        style={isDropActive ? styles.capsuleDropActive : undefined}
        fallbackStyle={styles.capsuleFallback}
      >
        <View
          style={[
            styles.capsuleContent,
            expanded && styles.capsuleContentExpanded,
          ]}
        >
            {isDropActive ? (
              <View style={styles.dropBanner} pointerEvents="none">
                <Feather name="download" size={14} color={palette.accent} />
                <Text style={styles.dropBannerText}>{t('chat.dropToAttach')}</Text>
              </View>
            ) : null}

            {editingDraft ? (
              <View style={styles.editingBanner} testID="composer-editing-banner">
                <View style={styles.editingBannerLeft}>
                  <Feather name="edit-2" size={12} color={palette.accent} />
                  <Text style={styles.editingBannerText} numberOfLines={1}>
                    {t('chat.editingMessage')}
                  </Text>
                </View>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('common.cancel')}
                  testID="composer-cancel-edit"
                  disabled={sending}
                  hitSlop={8}
                  onPress={() => {
                    if (sending) return
                    draftRevision.current += 1
                    setText('')
                    setSlashItems([])
                    setSendFailed(false)
                    onCancelEdit?.()
                  }}
                >
                  <Feather name="x" size={14} color={palette.textMuted} />
                </Pressable>
              </View>
            ) : null}
            {attachments.length > 0 ? (
              <View style={styles.attachmentsRow}>
                {attachments.map((att, i) => (
              <View key={`${att.name}-${i}`} style={styles.attachmentChip}>
                <Feather
                  name={att.kind === 'image' ? 'image' : 'file-text'}
                  size={12}
                  color={palette.textPrimary}
                />
                <Text style={styles.attachmentName} numberOfLines={1}>
                  {att.name}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('chat.removeAttachment')}
                  disabled={sending}
                  onPress={() => {
                    if (sending) return
                    if (att.kind === 'image' && att.localUri) {
                      useChatStore.getState().removeStagedImage?.(att.localUri)
                    }
                    setAttachments((prev) => prev.filter((_, idx) => idx !== i))
                  }}
                  hitSlop={8}
                >
                  <Feather name="x" size={12} color={palette.textMuted} />
                </Pressable>
              </View>
            ))}
          </View>
        ) : null}

        {sendFailed ? (
          <Text accessibilityRole="alert" style={styles.sendFailedText}>
            {t('chat.sendFailed')}
          </Text>
        ) : null}

        <View
          style={[styles.inputRow, expanded && styles.inputRowExpanded]}
        >
          {!expanded ? plusButton : null}

          <TextInput
            ref={inputRef}
            style={[styles.input, expanded && styles.inputExpanded]}
            value={text}
            onChangeText={updateText}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            placeholder={t('chat.placeholder')}
            placeholderTextColor={palette.textMuted}
            hitSlop={expanded ? undefined : { top: 10, bottom: 10 }}
            multiline
            maxLength={16000}
            editable={!disabled}
          />

          {!expanded ? (
            isStreaming || canSend ? (
              rightControls
            ) : (
              <View style={styles.rightSpacer} pointerEvents="none" />
            )
          ) : null}

          {expanded ? (
            <View style={styles.bottomRow}>
              <View style={styles.leftControls}>
                {plusButton}
                {modelLabel && onOpenModelPicker ? (
                  <PressableScale
                    variant="glass"
                    onPress={() => {
                      Keyboard.dismiss()
                      onOpenModelPicker()
                    }}
                    hitSlop={8}
                    style={styles.modelPill}
                  >
                    <Text style={styles.modelPillText} numberOfLines={1}>
                      {modelLabel}
                    </Text>
                    <Feather
                      name="chevron-down"
                      size={12}
                      color={palette.textSecondary}
                    />
                  </PressableScale>
                ) : null}
              </View>
              {rightControls}
            </View>
          ) : null}
        </View>
        </View>
      </GlassSurface>
    </View>
  )
})

function createStyles(palette: ThemePalette, hasNativeGlass: boolean) {
  const pillFill = hasNativeGlass
    ? palette.glassPillFill
    : palette.vibrantPillFill

  return StyleSheet.create({
    outer: {
      position: 'relative',
      paddingHorizontal: 14,
      paddingTop: 4,
      paddingBottom: spacing.xs + 2,
      backgroundColor: 'transparent',
    },
    attachBackdrop: {
      position: 'absolute',
      top: -1200,
      left: -40,
      right: -40,
      bottom: -80,
      zIndex: 8,
    },
    attachMenuWrap: {
      position: 'absolute',
      bottom: '100%',
      left: 14,
      minWidth: 215,
      marginBottom: 8,
      zIndex: 9,
      shadowColor: '#000000',
      shadowOpacity: 0.2,
      shadowRadius: 18,
      shadowOffset: { width: 0, height: 8 },
      elevation: 10,
    },
    slashMenuWrap: {
      position: 'absolute',
      bottom: '100%',
      left: 14,
      right: 14,
      marginBottom: 8,
      maxHeight: 220,
      zIndex: 9,
      shadowColor: '#000000',
      shadowOpacity: 0.2,
      shadowRadius: 18,
      shadowOffset: { width: 0, height: 8 },
      elevation: 10,
    },
    slashScroll: {
      maxHeight: 220,
    },
    slashRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingHorizontal: 13,
      paddingVertical: 9,
    },
    slashRowDivider: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: palette.border,
    },
    slashIconBadge: {
      width: 26,
      height: 26,
      borderRadius: 8,
      borderCurve: 'continuous',
      backgroundColor: pillFill,
      alignItems: 'center',
      justifyContent: 'center',
    },
    slashTextCol: {
      flex: 1,
      gap: 1,
    },
    slashCmdText: {
      ...typography.mono,
      fontSize: 13,
      fontWeight: '600',
      color: palette.textPrimary,
    },
    slashMetaText: {
      ...typography.caption,
      fontSize: 11.5,
      color: palette.textSecondary,
    },
    capsuleFallback: {
      backgroundColor: palette.glassChrome,
      borderWidth: 0,
    },
    capsuleContent: {
      paddingHorizontal: 8,
      paddingVertical: 5,
      gap: 8,
    },
    capsuleContentExpanded: {
      paddingHorizontal: 14,
      paddingTop: 12,
      paddingBottom: 10,
      gap: 10,
    },
    capsuleDropActive: {
      borderWidth: 1.5,
      borderColor: palette.accent,
    },
    dropBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      paddingVertical: 6,
      borderRadius: 12,
      borderCurve: 'continuous',
      backgroundColor: pillFill,
    },
    dropBannerText: {
      ...typography.caption,
      fontSize: 12.5,
      fontWeight: '600',
      color: palette.accent,
    },
    editingBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 10,
      paddingVertical: 6,
      borderRadius: 12,
      borderCurve: 'continuous',
      backgroundColor: pillFill,
    },
    editingBannerLeft: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      flex: 1,
    },
    editingBannerText: {
      ...typography.caption,
      fontSize: 12,
      fontWeight: '600',
      color: palette.accent,
    },
    attachmentsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 6,
      marginBottom: 2,
    },
    attachmentChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      backgroundColor: pillFill,
      paddingHorizontal: 10,
      paddingVertical: 6,
      borderRadius: 12,
      borderCurve: 'continuous',
      maxWidth: 220,
    },
    attachmentName: {
      ...typography.caption,
      fontSize: 12,
      color: palette.textPrimary,
      flexShrink: 1,
    },
    sendFailedText: {
      color: palette.danger,
      ...typography.caption,
      paddingHorizontal: spacing.md,
      paddingBottom: 2,
    },
    inputRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      minHeight: 42,
    },
    inputRowExpanded: {
      flexDirection: 'column',
      alignItems: 'stretch',
      gap: 10,
    },
    input: {
      flex: 1,
      ...typography.body,
      fontSize: 16,
      lineHeight: 20,
      color: palette.textPrimary,
      maxHeight: 132,
      paddingTop: 0,
      paddingBottom: 0,
      paddingHorizontal: 2,
      textAlign: 'center',
      textAlignVertical: 'center',
    },
    inputExpanded: {
      flex: 0,
      lineHeight: 22,
      minHeight: 24,
      paddingTop: 0,
      paddingBottom: 0,
      textAlign: 'left',
      textAlignVertical: 'top',
    },
    rightSpacer: {
      width: 42,
      height: 42,
    },
    bottomRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    leftControls: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    rightControls: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    plusBtn: {
      width: 42,
      height: 42,
      borderRadius: 21,
      borderCurve: 'continuous',
      alignItems: 'center',
      justifyContent: 'center',
    },
    plusBtnExpanded: {
      width: 34,
      height: 34,
      borderRadius: 17,
      backgroundColor: pillFill,
    },
    modelPill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      height: 32,
      backgroundColor: pillFill,
      paddingHorizontal: 12,
      borderRadius: radius.pill,
      borderCurve: 'continuous',
      maxWidth: 195,
    },
    modelPillText: {
      ...typography.caption,
      fontSize: 13,
      color: palette.textPrimary,
      fontWeight: '500',
      flexShrink: 1,
    },
    sendCircle: {
      width: 36,
      height: 36,
      borderRadius: 18,
      borderCurve: 'continuous',
      backgroundColor: palette.accent,
      alignItems: 'center',
      justifyContent: 'center',
    },
    stopCircle: {
      backgroundColor: palette.danger,
    },
    stopSquareIcon: {
      width: 11,
      height: 11,
      borderRadius: 2.5,
      borderCurve: 'continuous',
      backgroundColor: palette.onDanger,
    },
    sheetList: {
      paddingHorizontal: 6,
      paddingVertical: 5,
    },
    sheetRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 14,
      paddingVertical: 13,
      paddingHorizontal: 10,
      borderRadius: radius.sm + 2,
      borderCurve: 'continuous',
    },
    sheetRowPressed: {
      backgroundColor: palette.glassPillFill,
    },
    sheetRowTitle: {
      ...typography.bodyMedium,
      fontSize: 15.5,
      color: palette.textPrimary,
      fontWeight: '500',
    },
    sheetDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: palette.border,
      marginHorizontal: 10,
    },
  })
}
