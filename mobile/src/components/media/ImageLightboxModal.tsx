import { useRef } from 'react'
import {
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
} from 'react-native'
import Feather from '@expo/vector-icons/Feather'

import { useSafeInsets } from '@/components/ui/useSafeInsets'
import { useTranslation } from '@/core/i18n'
import { shareLocalMediaFile } from '@/core/media/shareMedia'
import { overlays, THEME_PALETTES } from '@/core/theme/tokens'

export function ImageLightboxModal({
  uri,
  closeLabel,
  onClose,
}: {
  uri: string
  closeLabel: string
  onClose: () => void
}) {
  const { t } = useTranslation()
  const win = useWindowDimensions()
  const insets = useSafeInsets()
  const topOffset = Math.max(56, insets.top + 10)
  const sharingRef = useRef(false)

  const handleShare = async () => {
    if (sharingRef.current) return
    sharingRef.current = true
    try {
      let target = uri
      if (!target.startsWith('data:') && !target.startsWith('file:')) {
        const [{ resolveCachedUri }, { extractGatewayPreviewFileName, isGatewayOriginUrl }, { useSettingsStore }] =
          await Promise.all([
            import('@/core/storage/previewCache'),
            import('@/core/gateway/preview'),
            import('@/store/useSettingsStore'),
          ])
        const gwUrl = useSettingsStore.getState().gatewayUrl ?? ''
        const sealedOnly =
          Boolean(extractGatewayPreviewFileName(uri, gwUrl)) ||
          isGatewayOriginUrl(uri, gwUrl)
        const fetched = await resolveCachedUri(uri, { sealedOnly })
        if (!fetched) return
        target = fetched
      }
      if (!target.startsWith('file:') && !target.startsWith('data:image/')) return
      await shareLocalMediaFile(target)
    } finally {
      sharingRef.current = false
    }
  }

  return (
    <Modal
      visible
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      <Pressable
        style={styles.backdrop}
        onPress={onClose}
        // Tap-anywhere dismiss for sighted users; screen readers use the
        // labelled close button (an accessible backdrop would swallow it).
        accessible={false}
      >
        <Pressable
          style={[styles.shareBtn, { top: topOffset }]}
          accessibilityRole="button"
          accessibilityLabel={t('chat.saveOrShareMedia')}
          onPress={() => {
            void handleShare()
          }}
          hitSlop={12}
        >
          <Feather name="share" size={18} color={THEME_PALETTES.dark.textPrimary} />
        </Pressable>
        <Pressable
          style={[styles.closeBtn, { top: topOffset }]}
          accessibilityRole="button"
          accessibilityLabel={closeLabel}
          onPress={onClose}
          hitSlop={12}
        >
          <Feather name="x" size={20} color={THEME_PALETTES.dark.textPrimary} />
        </Pressable>
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={styles.scrollContent}
          maximumZoomScale={4}
          minimumZoomScale={1}
          centerContent
          showsHorizontalScrollIndicator={false}
          showsVerticalScrollIndicator={false}
        >
          <Pressable
            accessibilityRole="imagebutton"
            accessibilityLabel={t('chat.saveOrShareMedia')}
            delayLongPress={250}
            onLongPress={() => {
              void handleShare()
            }}
          >
            <Image
              source={{ uri }}
              style={{ width: win.width - 24, height: win.height * 0.82 }}
              resizeMode="contain"
            />
          </Pressable>
        </ScrollView>
      </Pressable>
    </Modal>
  )
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: overlays.lightboxBackdrop,
  },
  shareBtn: {
    position: 'absolute',
    top: 56,
    right: 68,
    zIndex: 20,
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: THEME_PALETTES.dark.glassChrome,
    alignItems: 'center',
    justifyContent: 'center',
  },
  closeBtn: {
    position: 'absolute',
    top: 56,
    right: 20,
    zIndex: 20,
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: THEME_PALETTES.dark.glassChrome,
    alignItems: 'center',
    justifyContent: 'center',
  },
  scrollContent: {
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 12,
  },
})
