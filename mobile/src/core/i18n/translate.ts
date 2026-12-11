// Expo-free i18n core: owns the shared i18next singleton so non-React modules
// (stores, gateways) can translate without pulling the Expo module graph.

import i18next from 'i18next'

import {
  GatewayClientError,
  type GatewayClientErrorCode,
} from '@/core/gateway/client'
import {
  type SupportedLocale,
  type TranslationKey,
  translations,
} from './translations'

const SUPPORTED_LOCALES = Object.keys(translations) as SupportedLocale[]

export function detectDeviceLanguage(): SupportedLocale {
  try {
    const loc = require('expo-localization') as {
      getLocales?: () => Array<{ languageCode?: string | null }>
    }
    const code = loc.getLocales?.()?.[0]?.languageCode?.toLowerCase()
    if (code && SUPPORTED_LOCALES.includes(code as SupportedLocale)) {
      return code as SupportedLocale
    }
  } catch {}
  return 'en'
}

const resources = Object.fromEntries(
  Object.entries(translations).map(([k, v]) => [k, { translation: v }]),
)

if (!i18next.isInitialized) {
  void i18next.init({
    resources,
    lng: 'en',
    fallbackLng: 'en',
    interpolation: {
      escapeValue: false,
    },
  })
}

/** Non-hook translation for stores and modules outside React trees. */
export function translate(
  key: TranslationKey,
  params?: Record<string, string | number>,
): string {
  return params ? String(i18next.t(key, params)) : String(i18next.t(key))
}

const ERROR_KEY_BY_CODE: Record<GatewayClientErrorCode, TranslationKey> = {
  GATEWAY_DISCONNECTED: 'errors.gatewayDisconnected',
  NO_PINNED_KEY: 'errors.noPinnedKey',
  NO_DEVICE_CREDENTIAL: 'errors.authRejected',
  CONNECT_FAILED: 'errors.connectFailed',
  WS_CLOSED: 'errors.wsClosed',
  NOT_CONNECTED: 'errors.notConnected',
  AUTH_REJECTED: 'errors.authRejected',
  ENCRYPTION_HANDSHAKE_FAILED: 'errors.encryptionHandshake',
}

/**
 * Fallback lookup when a caller already flattened an Error to a string before
 * handing it to the display layer; typed GatewayClientError instances bypass
 * message matching via ERROR_KEY_BY_CODE.
 */
const ERROR_KEY_BY_MESSAGE: Record<string, TranslationKey> = {
  'Gateway disconnected': 'errors.gatewayDisconnected',
  'No pinned server key: re-pair this device to connect': 'errors.noPinnedKey',
  'Failed to connect to Hermes Gateway WebSocket': 'errors.connectFailed',
  'WebSocket connection closed': 'errors.wsClosed',
  'WebSocket closed before ready': 'errors.wsClosed',
  'Hermes Gateway is not connected': 'errors.notConnected',
  'Gateway upstream temporarily unavailable': 'errors.connectFailed',
  'Gateway URL cannot be empty': 'errors.connectFailed',
  'Encryption required': 'errors.encryptionHandshake',
  'Connection superseded': 'errors.wsClosed',
  'Localhost points at the phone itself. Use the host LAN (192.168.x.x) or a Tailscale address.':
    'settings.localhostError',
  'Gateway authentication rejected (4403). Check the token setting.': 'errors.authRejected',
  'Session switch in progress': 'chat.sendFailed',
  'Session changed before send': 'chat.sendFailed',
  'Approval response has no valid request target': 'errors.approvalFailed',
  'Sealed preview unavailable': 'errors.unexpectedError',
  'Unsafe external preview URL': 'errors.unexpectedError',
  'Preview download too large': 'errors.unexpectedError',
  'Unsupported preview content type': 'errors.unexpectedError',
}

const ERROR_KEY_BY_PREFIX: ReadonlyArray<readonly [string, TranslationKey]> = [
  ['Encryption handshake failed', 'errors.encryptionHandshake'],
  ['No device credential:', 'errors.authRejected'],
  ['RPC timeout (', 'errors.requestTimeout'],
  ['Preview download failed:', 'errors.unexpectedError'],
]

export function translateError(input: string | Error): string {
  if (input instanceof GatewayClientError) {
    return translate(ERROR_KEY_BY_CODE[input.code])
  }
  const raw = input instanceof Error ? input.message : input
  if (!raw) return raw
  const exact = ERROR_KEY_BY_MESSAGE[raw]
  if (exact) return translate(exact)
  for (const [prefix, key] of ERROR_KEY_BY_PREFIX) {
    if (raw.startsWith(prefix)) return translate(key)
  }
  return raw
}
