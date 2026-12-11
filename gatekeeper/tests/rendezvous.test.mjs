import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  buildRendezvousAnnouncement,
  ensureRendezvousConfig,
  rendezvousInfoPayload,
  rendezvousSignatureFresh,
} from '../lib/rendezvous.mjs'
import { openAeadBox } from '../lib/e2e-primitives.mjs'
import { writeStateFile } from '../lib/state.mjs'

function openRendezvousAnnouncement(rawMessage, secret) {
  const outer = typeof rawMessage === 'string' ? JSON.parse(rawMessage) : rawMessage
  if (!outer || outer.t !== 'rdv2' || typeof outer.ct !== 'string') {
    throw new Error('sealed rdv2 announcement required')
  }
  const key = Buffer.from(
    crypto.hkdfSync('sha256', Buffer.from(String(secret), 'utf8'), Buffer.from('hermes-rendezvous-v2', 'utf8'), Buffer.from('hermes-connect-rdv-seal-v2', 'utf8'), 32),
  )
  return JSON.parse(openAeadBox(key, Buffer.from(outer.ct, 'base64url')).toString('utf8'))
}

let dir
let statePath

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-rdv-'))
  statePath = path.join(dir, 'mobile-pair.json')
})

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('ensureRendezvousConfig', () => {
  test('creates once, then returns the same persisted config', () => {
    const a = ensureRendezvousConfig(statePath)
    expect(a.topic).toMatch(/^hm-[a-f0-9]{48}$/)
    expect(a.secret.length).toBeGreaterThanOrEqual(43)
    const b = ensureRendezvousConfig(statePath)
    expect(b).toEqual(a)
  })
})

describe('announcements', () => {
  test('seals announcement as opaque rdv2 ciphertext (no URL on ntfy wire) and verifies sig2', () => {
    const { secret } = ensureRendezvousConfig(statePath)
    const url = 'https://tunnel-a.trycloudflare.com'
    const wire = buildRendezvousAnnouncement({ secret, url })
    expect(wire).not.toContain('trycloudflare')
    expect(wire).not.toContain('tunnel-a')
    const outer = JSON.parse(wire)
    expect(outer.t).toBe('rdv2')
    expect(typeof outer.ct).toBe('string')
    expect('url' in outer).toBe(false)

    const msg = openRendezvousAnnouncement(wire, secret)
    expect(
      crypto
        .createHmac('sha256', secret)
        .update(`${url}|${msg.at}`)
        .digest('base64url'),
    ).toBe(msg.sig2)
    expect(msg).toEqual({
      url,
      sig2: rendezvousSignatureFresh(secret, url, msg.at),
      at: msg.at,
    })
    expect('sig' in msg).toBe(false)
    expect(typeof msg.at).toBe('number')
  })

  test('sig2 binds url and timestamp into the announcement signature', () => {
    const { secret } = ensureRendezvousConfig(statePath)
    const url = 'https://replayed-old.trycloudflare.com'
    const staleAt = Date.now() - 48 * 60 * 60 * 1000
    const msg = openRendezvousAnnouncement(
      buildRendezvousAnnouncement({ secret, url, at: staleAt }),
      secret,
    )
    expect(msg.at).toBe(staleAt)
    expect(msg.sig2).toBe(rendezvousSignatureFresh(secret, url, staleAt))
    const fresh = openRendezvousAnnouncement(
      buildRendezvousAnnouncement({ secret, url }),
      secret,
    )
    expect(fresh.sig2).toBe(rendezvousSignatureFresh(secret, url, fresh.at))
    expect(fresh.sig2).not.toBe(msg.sig2)
  })

  test('different secrets produce different signatures', () => {
    const url = 'https://x.trycloudflare.com'
    const at = Date.now()
    expect(rendezvousSignatureFresh('secret-one', url, at)).not.toBe(
      rendezvousSignatureFresh('secret-two', url, at),
    )
  })
})

describe('rendezvousInfoPayload', () => {
  test('hands the phone everything it needs to poll the board', () => {
    const info = rendezvousInfoPayload(statePath)
    expect(info.kind).toBe('ntfy')
    expect(info.base).toBe('https://ntfy.sh')
    expect(info.topic).toMatch(/^hm-[a-f0-9]{48}$/)
    expect(info.key.length).toBeGreaterThanOrEqual(43)
    expect(rendezvousInfoPayload(statePath)).toEqual(info)
  })

  test('picks up an existing config from a written state file', () => {
    writeStateFile(statePath, {
      rendezvousTopic: 'hm-abcdefghijklmnopqrstuv',
      rendezvousSecret: 'existing-secret-existing-secret',
    })
    expect(rendezvousInfoPayload(statePath)).toEqual({
      kind: 'ntfy',
      base: 'https://ntfy.sh',
      topic: 'hm-abcdefghijklmnopqrstuv',
      key: 'existing-secret-existing-secret',
    })
  })
})
