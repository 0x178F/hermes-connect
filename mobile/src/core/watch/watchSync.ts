import * as RN from 'react-native'

import type { RendezvousConfig } from '@/store/useSettingsStore'

interface WatchSyncResult {
  ok: boolean
  delivered: string
  paired: boolean
  installed: boolean
}

interface WatchSyncPayload {
  gatewayUrl: string
  sessionToken: string
  serverPublicKey: string
  popPrivateKey: string
  profile: string
  serverLabel?: string
  rendezvous?: RendezvousConfig | null
}

interface NativeWatchBridge {
  syncCredentials(payload: Record<string, string>): Promise<WatchSyncResult>
  clearCredentials(): Promise<{ ok: boolean }>
}

function getNativeBridge(): NativeWatchBridge | null {
  try {
    if (RN.Platform?.OS !== 'ios') return null
    if (!Object.prototype.hasOwnProperty.call(RN, 'NativeModules')) return null
    const mods = RN.NativeModules as Record<string, unknown> | undefined
    const mod = mods?.HermesWatchBridge as NativeWatchBridge | undefined
    if (mod && typeof mod.syncCredentials === 'function') {
      return mod
    }
  } catch {}
  return null
}

export function isWatchBridgeAvailable(): boolean {
  return getNativeBridge() !== null
}

export async function syncCredentialsToAppleWatch(
  payload: WatchSyncPayload,
): Promise<WatchSyncResult> {
  const bridge = getNativeBridge()
  if (!bridge) {
    return { ok: false, delivered: 'unavailable', paired: false, installed: false }
  }
  const gatewayUrl = payload.gatewayUrl.trim()
  const sessionToken = payload.sessionToken.trim()
  const serverPublicKey = payload.serverPublicKey.trim()
  const popPrivateKey = payload.popPrivateKey.trim()
  if (!gatewayUrl || !sessionToken || !serverPublicKey || !popPrivateKey) {
    return { ok: false, delivered: 'incomplete', paired: false, installed: false }
  }
  const wire: Record<string, string> = {
    gatewayUrl,
    sessionToken,
    serverPublicKey,
    popPrivateKey,
    profile: payload.profile.trim() || 'default',
    serverLabel: payload.serverLabel?.trim() || 'Hermes',
  }
  if (
    payload.rendezvous?.base &&
    payload.rendezvous?.topic &&
    payload.rendezvous?.key
  ) {
    wire.rendezvousBase = payload.rendezvous.base
    wire.rendezvousTopic = payload.rendezvous.topic
    wire.rendezvousKey = payload.rendezvous.key
  }
  try {
    return await bridge.syncCredentials(wire)
  } catch {
    return { ok: false, delivered: 'error', paired: false, installed: false }
  }
}

export async function clearAppleWatchCredentials(): Promise<boolean> {
  const bridge = getNativeBridge()
  if (!bridge || typeof bridge.clearCredentials !== 'function') return false
  try {
    const res = await bridge.clearCredentials()
    return Boolean(res?.ok)
  } catch {
    return false
  }
}

export function subscribeWatchSyncRequests(onRequest: () => void): () => void {
  const bridge = getNativeBridge()
  if (!bridge) return () => {}
  try {
    if (!Object.prototype.hasOwnProperty.call(RN, 'NativeEventEmitter')) {
      return () => {}
    }
    const EmitterCtor = RN.NativeEventEmitter
    const emitter = new EmitterCtor(
      bridge as unknown as ConstructorParameters<typeof RN.NativeEventEmitter>[0],
    )
    const sub = emitter.addListener('hermesWatchSyncRequested', onRequest)
    return () => {
      try {
        sub.remove()
      } catch {}
    }
  } catch {
    return () => {}
  }
}
