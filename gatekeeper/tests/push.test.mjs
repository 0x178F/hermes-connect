import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { issuePendingClaim, redeemPendingClaim } from '../lib/claim.mjs'
import { loadOrInitPairIdentity } from '../lib/pairing.mjs'
import {
  buildTunnelRotationMessages,
  notifyTunnelRotated,
  persistPushRegistration,
  removePushRegistration,
  summarizeExpoResponse,
} from '../lib/push.mjs'
import { ensureRendezvousConfig } from '../lib/rendezvous.mjs'
import { normalizeState, readStateFile, writeStateFile } from '../lib/state.mjs'

const rotationState = () => ({
  trustedDevices: [
    { deviceId: 'dev_a', devicePublicKey: 'pk_a', profile: 'default' },
    { deviceId: 'dev_b', devicePublicKey: 'pk_b', profile: 'work' },
  ],
  pushTokens: [
    { token: 'ExpoPushToken[a]', profile: 'default', deviceId: 'dev_a' },
    { token: 'ExpoPushToken[b]', profile: 'work', deviceId: 'dev_b' },
    // Registration without deviceId cannot be signed and is skipped.
    { token: 'ExpoPushToken[legacy]', profile: 'default' },
    // Unknown device id cannot be signed and is skipped.
    { token: 'ExpoPushToken[ghost]', profile: 'default', deviceId: 'dev_x' },
  ],
})

describe('persistPushRegistration', () => {
  test('locale survives sibling registration and every JS state rewrite', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-metadata-'))
    const statePath = path.join(dir, 'state.json')
    try {
      writeStateFile(statePath, {
        pairToken: 'master',
        trustedDevices: [
          { deviceId: 'a', devicePublicKey: 'pk-a', profile: 'work' },
          { deviceId: 'b', devicePublicKey: 'pk-b', profile: 'default' },
        ],
      })
      persistPushRegistration({
        statePath,
        pushToken: 'ExpoPushToken[a]',
        deviceId: 'a',
        profile: 'work',
        locale: 'en',
      })
      persistPushRegistration({
        statePath,
        pushToken: 'ExpoPushToken[b]',
        deviceId: 'b',
        profile: 'default',
      })
      const check = () => {
        const tokens = normalizeState(readStateFile(statePath)).pushTokens
        expect(tokens.find(t => t.deviceId === 'a')).toEqual({
          token: 'ExpoPushToken[a]',
          deviceId: 'a',
          profile: 'work',
          locale: 'en',
        })
        expect(tokens.find(t => t.deviceId === 'b')).not.toHaveProperty('locale')
      }
      check()
      const popKey = Buffer.alloc(32, 7).toString('base64url')
      issuePendingClaim({ statePath, secret: 'claim' })
      check()
      const redeemed = redeemPendingClaim({
        statePath,
        claim: 'claim',
        deviceId: 'c',
        devicePublicKey: 'pk',
        popPublicKey: popKey,
        activeToken: 'master',
      })
      expect(redeemed.ok).toBe(true)
      check()
      ensureRendezvousConfig(statePath)
      check()
      loadOrInitPairIdentity({ statePath, lockDir: dir })
      check()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('persists both ExponentPushToken and ExpoPushToken formats and rejects malformed tokens', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-push-fmt-'))
    const statePath = path.join(dir, 'state.json')
    try {
      writeStateFile(statePath, {
        pairToken: 'master',
        trustedDevices: [
          { deviceId: 'ios-dev', devicePublicKey: 'pk-ios', profile: 'default' },
          { deviceId: 'android-dev', devicePublicKey: 'pk-and', profile: 'default' },
          { deviceId: 'junk', devicePublicKey: 'pk-junk', profile: 'default' },
        ],
      })
      persistPushRegistration({
        statePath,
        pushToken: 'ExponentPushToken[abc_123-XYZ]',
        deviceId: 'ios-dev',
        profile: 'default',
        locale: 'tr',
      })
      persistPushRegistration({
        statePath,
        pushToken: 'ExpoPushToken[def_456]',
        deviceId: 'android-dev',
        profile: 'default',
      })
      persistPushRegistration({
        statePath,
        pushToken: 'ExponentPushToken[bad token with space]',
        deviceId: 'junk',
        profile: 'default',
      })
      const tokens = normalizeState(readStateFile(statePath)).pushTokens
      expect(tokens.map(t => t.token)).toEqual([
        'ExpoPushToken[def_456]',
        'ExponentPushToken[abc_123-XYZ]',
      ])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('persists and preserves valid 32-byte pushKey across state rewrites and ignores invalid keys', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-push-key-'))
    const statePath = path.join(dir, 'state.json')
    try {
      writeStateFile(statePath, {
        pairToken: 'master',
        trustedDevices: [
          { deviceId: 'e2e_dev', devicePublicKey: 'pk-e2e', profile: 'default' },
          { deviceId: 'bad_key_dev', devicePublicKey: 'pk-bad', profile: 'default' },
        ],
      })
      const pushKey = Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString('base64url')
      persistPushRegistration({
        statePath,
        pushToken: 'ExponentPushToken[e2e_dev]',
        deviceId: 'e2e_dev',
        profile: 'default',
        locale: 'tr',
        pushKey,
      })
      persistPushRegistration({
        statePath,
        pushToken: 'ExponentPushToken[bad_key_dev]',
        deviceId: 'bad_key_dev',
        profile: 'default',
        pushKey: 'not-a-32-byte-key',
      })
      ensureRendezvousConfig(statePath)
      const tokens = normalizeState(readStateFile(statePath)).pushTokens
      expect(tokens.find(t => t.deviceId === 'e2e_dev')?.pushKey).toBe(pushKey)
      expect(tokens.find(t => t.deviceId === 'bad_key_dev')).not.toHaveProperty('pushKey')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('caps one active token per deviceId so one device cannot evict others', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-push-cap-'))
    const statePath = path.join(dir, 'state.json')
    try {
      writeStateFile(statePath, {
        pairToken: 'master',
        trustedDevices: [
          { deviceId: 'victim_dev', devicePublicKey: 'pk-victim', profile: 'default' },
          { deviceId: 'noisy_dev', devicePublicKey: 'pk-noisy', profile: 'work' },
        ],
      })
      persistPushRegistration({
        statePath,
        pushToken: 'ExpoPushToken[victim_token]',
        deviceId: 'victim_dev',
        profile: 'default',
      })
      for (let i = 0; i < 10; i++) {
        persistPushRegistration({
          statePath,
          pushToken: `ExpoPushToken[spam_${i}]`,
          deviceId: 'noisy_dev',
          profile: 'work',
        })
      }
      const tokens = normalizeState(readStateFile(statePath)).pushTokens
      expect(tokens.some(t => t.deviceId === 'victim_dev')).toBe(true)
      expect(tokens.filter(t => t.deviceId === 'noisy_dev')).toHaveLength(1)
      expect(tokens.find(t => t.deviceId === 'noisy_dev')?.token).toBe('ExpoPushToken[spam_9]')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('buildTunnelRotationMessages', () => {
  test('emits URL-free wake messages for paired devices without leaking tunnel hostnames', () => {
    const messages = buildTunnelRotationMessages(rotationState())
    expect(messages.length).toBe(2)
    expect(messages.map(m => m.to)).toEqual(['ExpoPushToken[a]', 'ExpoPushToken[b]'])
    for (const msg of messages) {
      expect(msg.data.type).toBe('tunnel')
      expect(typeof msg.data.at).toBe('number')
      expect('url' in msg.data).toBe(false)
      expect('sig' in msg.data).toBe(false)
      expect('sig2' in msg.data).toBe(false)
    }
  })

  test('skips entries without a paired device (no deviceId / unknown device)', () => {
    const messages = buildTunnelRotationMessages(rotationState())
    const targets = messages.map(m => m.to)
    expect(targets).not.toContain('ExpoPushToken[legacy]')
    expect(targets).not.toContain('ExpoPushToken[ghost]')
  })

  test('localizes body across tr, en, de, es, fr', () => {
    const localizedState = {
      trustedDevices: [
        { deviceId: 'd_tr', devicePublicKey: 'pk_1', profile: 'default' },
        { deviceId: 'd_de', devicePublicKey: 'pk_2', profile: 'default' },
        { deviceId: 'd_es', devicePublicKey: 'pk_3', profile: 'default' },
        { deviceId: 'd_fr', devicePublicKey: 'pk_4', profile: 'default' },
        { deviceId: 'd_en', devicePublicKey: 'pk_5', profile: 'default' },
      ],
      pushTokens: [
        { token: 'ExpoPushToken[1]', deviceId: 'd_tr', locale: 'tr-TR' },
        { token: 'ExpoPushToken[2]', deviceId: 'd_de', locale: 'de' },
        { token: 'ExpoPushToken[3]', deviceId: 'd_es', locale: 'es' },
        { token: 'ExpoPushToken[4]', deviceId: 'd_fr', locale: 'fr' },
        { token: 'ExpoPushToken[5]', deviceId: 'd_en' },
      ],
    }
    const msgs = buildTunnelRotationMessages(localizedState)
    expect(msgs.map(m => m.body)).toEqual([
      'Bağlantı adresi güncellendi',
      'Verbindungsadresse aktualisiert',
      'Dirección de conexión actualizada',
      'Adresse de connexion mise à jour',
      'Connection address updated',
    ])
  })
})

describe('Expo push diagnostics', () => {
  test('summarizeExpoResponse never echoes push tokens or provider messages, keeps counts and codes', () => {
    const body = JSON.stringify({
      data: [
        { status: 'ok', id: 'x' },
        {
          status: 'error',
          message: '"ExponentPushToken[secretxyz]" is not a registered push notification recipient',
          details: { error: 'DeviceNotRegistered', expoPushToken: 'ExponentPushToken[secretxyz]' },
        },
        { status: 'error', details: { error: 'ExponentPushToken[evil]' } },
      ],
    })
    const line = summarizeExpoResponse(body)
    expect(line).toBe('ok=1 error=2 codes=DeviceNotRegistered,unknown')
    expect(line).not.toContain('ExponentPushToken')
    expect(summarizeExpoResponse(null)).toBe('no response')
    expect(summarizeExpoResponse('ExponentPushToken[raw] not json')).not.toContain(
      'ExponentPushToken',
    )
    expect(
      summarizeExpoResponse(
        JSON.stringify({
          errors: [{ code: 'VALIDATION_ERROR', message: 'ExponentPushToken[z]' }],
        }),
      ),
    ).toBe('no tickets errors=VALIDATION_ERROR')
  })

  test('notifyTunnelRotated logs the digest, never the raw token-bearing Expo body', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-tpush-'))
    try {
      const statePath = path.join(dir, 'mobile-pair.json')
      fs.writeFileSync(statePath, JSON.stringify(rotationState()))
      let sent = null
      await notifyTunnelRotated({
        statePath,
        send: async messages => {
          sent = messages
          return JSON.stringify({
            data: messages.map(m => ({
              status: 'error',
              message: `"${m.to}" is not a registered push notification recipient`,
              details: { error: 'DeviceNotRegistered' },
            })),
          })
        },
      })
      expect(sent).toHaveLength(2)
      const log = fs.readFileSync(path.join(dir, 'gatekeeper-e2e.log'), 'utf8')
      expect(log).toContain('expo response: ok=0 error=2 codes=DeviceNotRegistered')
      expect(log).not.toContain('ExponentPushToken')
      expect(log).not.toContain('ExpoPushToken')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('rejects revoked/untrusted device, preserves sibling profile token, and unregisters cleanly', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-push-iso-'))
    const statePath = path.join(dir, 'state.json')
    try {
      writeStateFile(statePath, {
        pairToken: 'master',
        trustedDevices: [
          { deviceId: 'phone-1', devicePublicKey: 'pk-1', profile: 'default' },
          { deviceId: 'phone-1', devicePublicKey: 'pk-1', profile: 'work' },
        ],
      })
      expect(
        persistPushRegistration({
          statePath,
          pushToken: 'ExpoPushToken[revoked]',
          deviceId: 'revoked-dev',
          profile: 'default',
        }),
      ).toBe(false)
      expect(
        persistPushRegistration({
          statePath,
          pushToken: 'ExpoPushToken[shared_phone]',
          deviceId: 'phone-1',
          profile: 'default',
        }),
      ).toBe(true)
      expect(
        persistPushRegistration({
          statePath,
          pushToken: 'ExpoPushToken[shared_phone]',
          deviceId: 'phone-1',
          profile: 'work',
        }),
      ).toBe(true)
      const afterBoth = normalizeState(readStateFile(statePath)).pushTokens
      expect(afterBoth.map(t => t.profile).sort()).toEqual(['default', 'work'])

      expect(
        removePushRegistration({
          statePath,
          deviceId: 'phone-1',
          profile: 'work',
          pushToken: 'ExpoPushToken[shared_phone]',
        }),
      ).toBe(1)
      const afterUnreg = normalizeState(readStateFile(statePath)).pushTokens
      expect(afterUnreg).toHaveLength(1)
      expect(afterUnreg[0].profile).toBe('default')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
