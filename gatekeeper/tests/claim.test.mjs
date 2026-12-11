import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  MAX_CLAIM_FAILURES,
  issuePendingClaim,
  redeemPendingClaim,
} from '../lib/claim.mjs'
import { readStateFile, writeStateFile } from '../lib/state.mjs'
import { createTokenVerifier, derivePinnedDeviceToken } from '../lib/tokens.mjs'
import { DEFAULT_PROFILE } from '../lib/wizard.mjs'

const readPendingClaim = p => readStateFile(p)?.pendingClaim ?? null

const ACTIVE_TOKEN = 'hm_master_token'
const DEVICE = {
  deviceId: 'dev_test',
  devicePublicKey: 'pk_test',
  popPublicKey: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE',
}

function makePopKey() {
  const { publicKey } = crypto.generateKeyPairSync('ed25519')
  return publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64url')
}

let dir
let statePath
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-claim-'))
  statePath = path.join(dir, 'mobile-pair.json')
  writeStateFile(statePath, { deviceId: 'hdev_host', pairToken: ACTIVE_TOKEN, trustedDevices: [] })
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

const redeem = (overrides = {}) =>
  redeemPendingClaim({
    statePath,
    claim: 'otc_test',
    activeToken: ACTIVE_TOKEN,
    ...DEVICE,
    ...overrides,
  })

describe('issue + redeem', () => {
  test('a matching secret returns the derived device token and records the device', () => {
    issuePendingClaim({ statePath, secret: 'otc_test', now: 1000 })

    const result = redeem({ now: 2000 })

    expect(result.ok).toBe(true)
    expect(result.token).toBe(derivePinnedDeviceToken(ACTIVE_TOKEN, DEVICE.deviceId, DEVICE.devicePublicKey))
    const state = readStateFile(statePath)
    expect(state.trustedDevices[0].deviceId).toBe('dev_test')
    expect(state.pendingClaim.consumed).toBe(true)
    expect(state.pendingClaim.claimedDeviceId).toBe('dev_test')
  })

  test('the state file stores a digest, never the raw secret', () => {
    issuePendingClaim({ statePath, secret: 'otc_test', now: 1000 })

    const stored = JSON.stringify(readStateFile(statePath).pendingClaim)
    expect(stored).not.toContain('otc_test')
    expect(readStateFile(statePath).pendingClaim.secretDigest).toMatch(/^[0-9a-f]{64}$/)
  })

  test('a value leaked from the state file cannot redeem the claim', () => {
    issuePendingClaim({ statePath, secret: 'otc_test', now: 1000 })

    const leaked = readStateFile(statePath).pendingClaim.secretDigest
    const result = redeem({ claim: leaked, now: 2000 })

    expect(result).toMatchObject({ ok: false, status: 401, error: 'invalid_claim' })
  })

  test('the claim is single use', () => {
    issuePendingClaim({ statePath, secret: 'otc_test', now: 1000 })
    expect(redeem({ now: 2000 }).ok).toBe(true)

    const second = redeem({ now: 3000 })
    expect(second).toMatchObject({ ok: false, status: 410, error: 'claim_expired_or_used' })
  })

  test('an expired claim is refused and not silently consumed', () => {
    issuePendingClaim({ statePath, secret: 'otc_test', now: 1000, ttlMs: 500 })

    const result = redeem({ now: 10_000 })

    expect(result).toMatchObject({ ok: false, status: 410 })
    expect(readPendingClaim(statePath).consumed).toBe(false)
  })

  test('no claim at all is refused', () => {
    expect(redeem()).toMatchObject({ ok: false, status: 410 })
  })
})

describe('failure counting', () => {
  test('a wrong secret is 401 and counts down attempts', () => {
    issuePendingClaim({ statePath, secret: 'otc_test', now: 1000 })

    const result = redeem({ claim: 'otc_wrong', now: 2000 })

    expect(result).toMatchObject({ ok: false, status: 401, error: 'invalid_claim' })
    expect(readPendingClaim(statePath).failedCount).toBe(1)
  })

  test('the claim is burned after the attempt budget is spent', () => {
    issuePendingClaim({ statePath, secret: 'otc_test', now: 1000 })
    for (let i = 0; i < MAX_CLAIM_FAILURES; i++) {
      expect(redeem({ claim: `otc_bad_${i}`, now: 2000 }).status).toBe(401)
    }

    expect(readPendingClaim(statePath).consumed).toBe(true)
    expect(redeem({ claim: 'otc_test', now: 3000 })).toMatchObject({ ok: false, status: 410 })
  })

  test('short secrets do not throw (length mismatch is not a crash)', () => {
    issuePendingClaim({ statePath, secret: 'otc_test', now: 1000 })
    expect(redeem({ claim: 'x', now: 2000 }).status).toBe(401)
    expect(redeem({ claim: 'otc_test_longer_than_expected', now: 2000 }).status).toBe(401)
  })
})

describe('trusted device bookkeeping and profile scoping', () => {
  test('re-pairing the same device updates it in place instead of duplicating', () => {
    issuePendingClaim({ statePath, secret: 'otc_test', now: 1000 })
    redeem({ now: 2000 })
    issuePendingClaim({ statePath, secret: 'otc_test2', now: 3000 })
    redeemPendingClaim({
      statePath,
      claim: 'otc_test2',
      activeToken: ACTIVE_TOKEN,
      deviceId: DEVICE.deviceId,
      devicePublicKey: 'pk_rotated',
      popPublicKey: 'AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM',
      now: 4000,
    })

    const devices = readStateFile(statePath).trustedDevices
    expect(devices).toHaveLength(1)
    expect(devices[0].devicePublicKey).toBe('pk_rotated')
  })

  test('a missing active token yields no token rather than a bogus one', () => {
    issuePendingClaim({ statePath, secret: 'otc_test', now: 1000 })
    const result = redeem({ activeToken: '', now: 2000 })
    expect(result.ok).toBe(true)
    expect(result.token).toBe('')
  })

  test('claim state file stays owner-only', () => {
    issuePendingClaim({ statePath, secret: 'otc_test', now: 1000 })
    expect(fs.statSync(statePath).mode & 0o777).toBe(0o600)
  })

  test('redeem writes the claim profile onto the device entry', () => {
    const claim = issuePendingClaim({ statePath, profile: 'work' })
    const result = redeemPendingClaim({
      statePath,
      claim: claim.secret,
      deviceId: 'dev_b',
      devicePublicKey: 'pk_b',
      activeToken: 'master',
      popPublicKey: DEVICE.popPublicKey,
    })
    expect(result.ok).toBe(true)
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    expect(state.trustedDevices[0].profile).toBe('work')
    const verifier = createTokenVerifier({
      activeToken: 'master',
      trustedDevices: state.trustedDevices,
    })
    expect(verifier.isPinnedToken(result.token)).toBe(true)
  })

  test('defaults to the default profile when none is given', () => {
    const { secret } = issuePendingClaim({ statePath })
    redeemPendingClaim({
      statePath,
      claim: secret,
      deviceId: 'dev_c',
      devicePublicKey: 'pk_c',
      activeToken: 'master',
      popPublicKey: DEVICE.popPublicKey,
    })
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    expect(state.trustedDevices[0].profile).toBe(DEFAULT_PROFILE)
  })

  test('rejects delimiter/control chars in deviceId and scopes replacement by profile', () => {
    const popKey = makePopKey()
    const c1 = issuePendingClaim({ statePath, secret: 's1', profile: 'default' })
    expect(
      redeemPendingClaim({
        statePath,
        claim: c1.secret,
        deviceId: 'work:spoof',
        devicePublicKey: 'pk_a',
        popPublicKey: popKey,
        activeToken: 'master',
      }),
    ).toMatchObject({ ok: false, status: 400, error: 'invalid_device_id' })

    const okDefault = redeemPendingClaim({
      statePath,
      claim: c1.secret,
      deviceId: 'shared_dev',
      devicePublicKey: 'pk_default',
      popPublicKey: popKey,
      activeToken: 'master',
    })
    expect(okDefault).toMatchObject({ ok: true, profile: 'default' })

    const c2 = issuePendingClaim({ statePath, secret: 's2', profile: 'work' })
    const okWork = redeemPendingClaim({
      statePath,
      claim: c2.secret,
      deviceId: 'shared_dev',
      devicePublicKey: 'pk_work',
      popPublicKey: popKey,
      activeToken: 'master',
    })
    expect(okWork).toMatchObject({ ok: true, profile: 'work' })

    const devices = readStateFile(statePath).trustedDevices
    expect(devices).toHaveLength(2)
    expect(devices.map(d => d.profile).sort()).toEqual(['default', 'work'])
  })
})

describe('popPublicKey validation before claim consumption', () => {
  const GOOD_KEY = Buffer.alloc(32, 7).toString('base64url')

  test('a redeem without popKey is 400 and the same claim still redeems with one', () => {
    issuePendingClaim({ statePath, secret: 'otc_test', now: 1000 })
    const missing = redeem({ popPublicKey: undefined, now: 2000 })
    expect(missing.ok).toBe(false)
    expect(missing.status).toBe(400)
    expect(readPendingClaim(statePath).consumed).toBe(false)
    const consumedMarkers = fs
      .readdirSync(path.dirname(statePath))
      .filter(f => f.endsWith('.consumed') || f.endsWith('.claim-consumed'))
    expect(consumedMarkers).toEqual([])

    const ok = redeem({ popPublicKey: GOOD_KEY, now: 3000 })
    expect(ok.ok).toBe(true)
    expect(readStateFile(statePath).trustedDevices[0].popKey).toBe(GOOD_KEY)
  })

  test("a malformed popKey ('popk_bad', short, padded-garbage) is 400 and leaves the claim usable", () => {
    issuePendingClaim({ statePath, secret: 'otc_test', now: 1000 })
    for (const bad of [
      'popk_bad',
      Buffer.alloc(31).toString('base64url'),
      Buffer.alloc(33).toString('base64url'),
      `${GOOD_KEY}==`,
      `${GOOD_KEY.slice(0, -2)}-+`,
      'A'.repeat(43) + '!',
      42,
    ]) {
      const res = redeem({ popPublicKey: bad, now: 2000 })
      expect([bad, res.status]).toEqual([bad, 400])
    }
    expect(readPendingClaim(statePath).consumed).toBe(false)
    expect(readPendingClaim(statePath).failedCount).toBe(0)
    expect(redeem({ popPublicKey: GOOD_KEY, now: 3000 }).ok).toBe(true)
  })

  test('rejects non-canonical standard-base64 key with 400', () => {
    const raw = Buffer.alloc(32, 0xfb)
    issuePendingClaim({ statePath, secret: 'otc_test', now: 1000 })
    const res = redeem({ popPublicKey: raw.toString('base64'), now: 2000 })
    expect(res.ok).toBe(false)
    expect(res.status).toBe(400)
  })
})

describe('concurrent claim redemption fence', () => {
  function worker(role, targetStatePath) {
    const child = spawn(
      process.execPath,
      [path.join(import.meta.dir, 'redeem-race-worker.mjs'), role, targetStatePath],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )
    let buffer = ''
    let stderr = ''
    const events = []
    const waiters = []
    child.stderr.on('data', c => {
      stderr += c
    })
    child.stdout.on('data', c => {
      buffer += c
      let nl
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const msg = JSON.parse(buffer.slice(0, nl))
        buffer = buffer.slice(nl + 1)
        if (waiters.length) waiters.shift()(msg)
        else events.push(msg)
      }
    })
    const exit = new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', code =>
        code === 0 ? resolve() : reject(new Error(`worker ${role} exit=${code}: ${stderr}`)),
      )
    })
    return {
      child,
      exit,
      event: () =>
        events.length ? Promise.resolve(events.shift()) : new Promise(r => waiters.push(r)),
    }
  }

  test('contended double redeem of one claim produces exactly one 200 and one 410', async () => {
    const children = []
    try {
      writeStateFile(statePath, { pairToken: 'master', trustedDevices: [] })
      issuePendingClaim({ statePath, secret: 'race-secret' })

      // Role A pauses mid read-modify-write holding the lock while Role B contends, breaks/degrades, and races.
      const a = worker('A', statePath)
      children.push(a.child)
      expect((await a.event()).event).toBe('snapshot')
      const b = worker('B', statePath)
      children.push(b.child)
      expect((await b.event()).event).toBe('contended')

      const bDone = await b.event()
      expect(bDone.event).toBe('result')
      const bResult = bDone.result
      a.child.stdin.write('!')
      const [aExitMsg] = await Promise.all([a.event(), a.exit, b.exit])

      const aResult = aExitMsg.result
      const oks = [aResult, bResult].filter(r => r.ok)
      const refusals = [aResult, bResult].filter(r => !r.ok)
      expect(oks).toHaveLength(1)
      expect(refusals).toHaveLength(1)
      expect(refusals[0]).toMatchObject({ ok: false, status: 410, error: 'claim_expired_or_used' })

      const state = readStateFile(statePath)
      expect(state.pendingClaim.consumed).toBe(true)
      const winnerDeviceId = oks[0].deviceId
      expect(state.trustedDevices.map(d => d.deviceId)).toEqual([winnerDeviceId])
      const digestPrefix = state.pendingClaim.secretDigest.slice(0, 32)
      const marker = fs.readFileSync(`${statePath}.claim-${digestPrefix}.consumed`, 'utf8').trim()
      expect(marker).toBe(state.pendingClaim.secretDigest)
    } finally {
      for (const child of children) child.kill()
    }
  }, 20_000)
})
