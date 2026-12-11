import { Platform, Share } from 'react-native'

import { triggerImpactHaptic } from '@/core/haptics'

async function materializeDataImageToCache(dataUri: string): Promise<string | null> {
  const match = /^data:image\/([a-z0-9.+-]+);base64,(.+)$/i.exec(dataUri)
  if (!match) return null
  const rawExt = match[1]!.toLowerCase()
  const ext =
    rawExt === 'jpeg'
      ? 'jpg'
      : rawExt === 'png' || rawExt === 'webp' || rawExt === 'gif'
        ? rawExt
        : 'jpg'
  try {
    const { File, Paths } = await import('expo-file-system')
    const file = new File(Paths.cache, `hermes-share-${Date.now()}.${ext}`)
    await file.write(match[2]!, { encoding: 'base64' })
    return file.uri
  } catch {
    return null
  }
}

/**
 * Opens the native share/save sheet for a local file URI (or remote fallback).
 * On iOS, passing `{ url }` without `message` lets UIActivityViewController
 * surface "Save Image" / "Save Video" as top-level actions.
 */
export async function shareLocalMediaFile(
  uri: string,
  options?: { title?: string; haptic?: boolean },
): Promise<boolean> {
  const trimmed = uri.trim()
  if (!trimmed) return false
  if (options?.haptic !== false) {
    void triggerImpactHaptic('medium')
  }
  let target = trimmed
  let tempDataFile: string | null = null
  try {
    if (trimmed.startsWith('data:image/')) {
      const materialized = await materializeDataImageToCache(trimmed)
      if (!materialized) return false
      target = materialized
      tempDataFile = materialized
    }
    if (Platform.OS === 'ios') {
      await Share.share({
        url: target,
        ...(options?.title ? { title: options.title } : {}),
      })
    } else {
      await Share.share({
        message: target,
        ...(options?.title ? { title: options.title } : {}),
      })
    }
    return true
  } catch {
    return false
  } finally {
    if (tempDataFile) {
      void import('expo-file-system')
        .then(({ File }) => {
          try {
            new File(tempDataFile!).delete()
          } catch {}
        })
        .catch(() => {})
    }
  }
}
