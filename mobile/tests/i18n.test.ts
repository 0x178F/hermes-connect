import { getI18n } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageCode: 'en' }] }))
vi.mock('@/store/useSettingsStore', () => ({
  useSettingsStore: (selector: (s: { appLanguage: string; setAppLanguage: () => void }) => unknown) =>
    selector({ appLanguage: 'en', setAppLanguage: () => {} }),
}))

import { syncI18nLanguage } from '@/core/i18n'
import { GatewayClientError } from '@/core/gateway/client'
import { translateError } from '@/core/i18n/translate'

beforeEach(() => {
  syncI18nLanguage('en')
})

afterEach(() => {
  syncI18nLanguage('en')
})

describe('i18n react binding', () => {
  it('binds react-i18next to the shared singleton despite the init order', () => {
    const i18n = getI18n()
    expect(i18n).toBeDefined()
    expect(i18n?.isInitialized).toBe(true)
    expect(i18n?.t('common.cancel')).toBe('Cancel')
  })
})

describe('translateError', () => {
  it('maps typed GatewayClientError instances by code regardless of message text', () => {
    expect(
      translateError(new GatewayClientError('AUTH_REJECTED', 'custom wording')),
    ).toBe('Gateway authentication rejected (4403). Check the token setting.')
    expect(
      translateError(new GatewayClientError('NO_PINNED_KEY', 'anything')),
    ).toBe('No server key: re-pair this device to connect.')
  })

  it('maps exact technical messages to the active language', () => {
    expect(translateError('Gateway disconnected')).toBe('The server connection dropped.')
    expect(translateError('No pinned server key: re-pair this device to connect')).toBe(
      'No server key: re-pair this device to connect.',
    )
    expect(translateError('Hermes Gateway is not connected')).toBe(
      'You are not connected to the Hermes server.',
    )

    syncI18nLanguage('tr')
    expect(translateError('Gateway disconnected')).toBe('Sunucu bağlantısı kesildi.')
  })

  it('maps by prefix so technical suffixes stay out of the UI', () => {
    expect(translateError('Encryption handshake failed: bad-key')).toBe(
      'Could not establish the encrypted connection. Try re-pairing the device.',
    )
  })

  it('passes unknown and empty messages through untouched', () => {
    expect(translateError('Some unexpected upstream detail')).toBe('Some unexpected upstream detail')
    expect(translateError('')).toBe('')
  })
})
