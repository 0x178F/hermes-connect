import * as RN from 'react-native'

export const APPROVAL_CATEGORY_ID = 'HERMES_COMMAND_APPROVAL'

export function normalizeNotificationSessionId(
  rawSessionId?: string | null,
): string | null {
  if (typeof rawSessionId !== 'string') return null
  const trimmed = rawSessionId.trim()
  if (!trimmed) return null
  const dmIdx = trimmed.lastIndexOf(':dm:')
  return dmIdx >= 0 ? trimmed.slice(dmIdx + 4) : trimmed
}

interface PushKeyStoreModule {
  getOrCreatePushKey?: () => Promise<string | null>
}

function getPushKeyStore(): PushKeyStoreModule | null {
  try {
    if (!Object.prototype.hasOwnProperty.call(RN, 'Platform')) return null
    if (RN.Platform?.OS !== 'ios') return null
    if (!Object.prototype.hasOwnProperty.call(RN, 'NativeModules')) return null
    const mods = RN.NativeModules as Record<string, unknown> | undefined
    if (!mods || !Object.prototype.hasOwnProperty.call(mods, 'HermesPushKeyStore')) {
      return null
    }
    const store = mods.HermesPushKeyStore as PushKeyStoreModule | null | undefined
    return store && typeof store.getOrCreatePushKey === 'function' ? store : null
  } catch {
    return null
  }
}

export async function getOrCreatePushEncryptionKey(): Promise<string | null> {
  const store = getPushKeyStore()
  if (!store?.getOrCreatePushKey) return null
  try {
    const key = await store.getOrCreatePushKey()
    return typeof key === 'string' && key.length >= 42 ? key : null
  } catch {
    return null
  }
}
