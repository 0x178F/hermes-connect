import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

interface PushPluginFn {
  (config: Record<string, unknown>): {
    mods: {
      ios: {
        infoPlist: (arg: { modResults: Record<string, unknown> }) => Promise<{
          modResults: Record<string, unknown>
        }>
        entitlements: (arg: { modResults: Record<string, unknown> }) => Promise<{
          modResults: Record<string, unknown>
        }>
      }
    }
  }
  _swiftSources: {
    NOTIFICATION_SERVICE_SWIFT: string
    PUSH_KEY_STORE_SWIFT: string
  }
}

const require = createRequire(import.meta.url)
const withHermesPushDecrypt = require('../config-plugins/withHermesPushDecrypt.js') as PushPluginFn

describe('withHermesPushDecrypt config plugin', () => {
  it('keeps the main app Keychain group first and isolates the shared push group second', async () => {
    const baseConfig = {
      name: 'Hermes Connect',
      slug: 'hermes-connect',
      version: '0.1.0',
      ios: {
        bundleIdentifier: 'dev.hermesconnect.app',
      },
    }

    const withMods = withHermesPushDecrypt(baseConfig)
    const infoMod = withMods.mods.ios.infoPlist
    const entMod = withMods.mods.ios.entitlements

    const infoResult = await infoMod({ modResults: {} })
    expect(infoResult.modResults.HermesPushKeychainGroup).toBe(
      '$(AppIdentifierPrefix)dev.hermesconnect.app.push',
    )

    const entResult = await entMod({
      modResults: {
        'keychain-access-groups': ['$(AppIdentifierPrefix)dev.hermesconnect.existing'],
      },
    })
    expect(entResult.modResults['keychain-access-groups']).toEqual([
      '$(AppIdentifierPrefix)dev.hermesconnect.app',
      '$(AppIdentifierPrefix)dev.hermesconnect.app.push',
      '$(AppIdentifierPrefix)dev.hermesconnect.existing',
    ])
  })

  it('embeds ChaChaPoly decryption and device-only Keychain accessibility in Swift sources', () => {
    const { NOTIFICATION_SERVICE_SWIFT, PUSH_KEY_STORE_SWIFT } =
      withHermesPushDecrypt._swiftSources
    expect(NOTIFICATION_SERVICE_SWIFT).toContain('ChaChaPoly.open')
    expect(NOTIFICATION_SERVICE_SWIFT).toContain('hermes-push-v1')
    expect(PUSH_KEY_STORE_SWIFT).toContain(
      'kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly',
    )
    expect(NOTIFICATION_SERVICE_SWIFT).toContain('if !decryptInPlace(content: mutable, keyData: keyData)')
    expect(NOTIFICATION_SERVICE_SWIFT).toContain('mutable.title = "Hermes Connect"')
  })
})
