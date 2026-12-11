import * as RN from 'react-native'

export interface NativeMediaItem {
  kind: 'image' | 'file'
  uri: string
  name: string
  mimeType: string
  source: 'paste' | 'drop'
}

interface NativeMediaInputModule {
  setEnabled?: (enabled: boolean) => void
  addListener?: (eventName: string) => void
  removeListeners?: (count: number) => void
}

let activeSubscribers = 0

function getNativeBridge(): {
  native: NativeMediaInputModule
  EventEmitter: typeof RN.NativeEventEmitter
} | null {
  try {
    const rn = RN as Record<string, unknown>
    if (
      !Object.prototype.hasOwnProperty.call(rn, 'Platform') ||
      !Object.prototype.hasOwnProperty.call(rn, 'NativeModules') ||
      !Object.prototype.hasOwnProperty.call(rn, 'NativeEventEmitter')
    ) {
      return null
    }
    const platform = rn.Platform as { OS?: string } | undefined
    if (platform?.OS !== 'ios') return null
    const modules = rn.NativeModules as Record<string, unknown> | undefined
    const mod = modules?.HermesMediaInput as NativeMediaInputModule | undefined
    const EventEmitter = rn.NativeEventEmitter as typeof RN.NativeEventEmitter | undefined
    if (!mod || typeof mod.setEnabled !== 'function' || typeof EventEmitter !== 'function') {
      return null
    }
    return { native: mod, EventEmitter }
  } catch {
    return null
  }
}

export function subscribeNativeMediaInput(handlers: {
  onMedia: (item: NativeMediaItem) => void
  onDropActive?: (active: boolean) => void
  onError?: (reason: 'too_large' | 'unsupported', kind: 'image' | 'file') => void
}): () => void {
  const bridge = getNativeBridge()
  if (!bridge) return () => {}

  const { native, EventEmitter } = bridge
  const emitter = new EventEmitter(native as never)
  const mediaSub = emitter.addListener(
    'hermesMediaReceived',
    (raw: Partial<NativeMediaItem> | null | undefined) => {
      if (!raw || typeof raw.uri !== 'string' || !raw.uri.trim()) return
      handlers.onMedia({
        kind: raw.kind === 'image' ? 'image' : 'file',
        uri: raw.uri,
        name:
          typeof raw.name === 'string' && raw.name.trim()
            ? raw.name.trim()
            : raw.kind === 'image'
              ? `image-${Date.now()}.jpg`
              : `file-${Date.now()}`,
        mimeType:
          typeof raw.mimeType === 'string' && raw.mimeType.trim()
            ? raw.mimeType.trim()
            : 'application/octet-stream',
        source: raw.source === 'drop' ? 'drop' : 'paste',
      })
    },
  )
  const dropSub = emitter.addListener(
    'hermesMediaDropActive',
    (raw: { active?: boolean } | null | undefined) => {
      handlers.onDropActive?.(Boolean(raw?.active))
    },
  )
  const errorSub = emitter.addListener(
    'hermesMediaError',
    (raw: { reason?: string; kind?: string } | null | undefined) => {
      const reason = raw?.reason === 'too_large' ? 'too_large' : 'unsupported'
      const kind = raw?.kind === 'image' ? 'image' : 'file'
      handlers.onError?.(reason, kind)
    },
  )

  activeSubscribers++
  if (activeSubscribers === 1) {
    try {
      native.setEnabled?.(true)
    } catch {}
  }

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    mediaSub.remove()
    dropSub.remove()
    errorSub.remove()
    activeSubscribers = Math.max(0, activeSubscribers - 1)
    if (activeSubscribers === 0) {
      try {
        native.setEnabled?.(false)
      } catch {}
    }
  }
}
