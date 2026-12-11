// Two-process fixture: stdout is the barrier signal, stdin releases A.
import crypto from 'node:crypto'
import fs from 'node:fs'
import { withStateLock } from '../lib/state-lock.mjs'
import { readStateFile, writeStateFile } from '../lib/state.mjs'
import { issuePendingClaim, redeemPendingClaim } from '../lib/claim.mjs'
import { persistPushRegistration } from '../lib/push.mjs'
import { ensureRendezvousConfig } from '../lib/rendezvous.mjs'
import { loadOrInitPairIdentity } from '../lib/pairing.mjs'
const [role, operation, statePath] = process.argv.slice(2)
const notify = event => fs.writeSync(1, JSON.stringify({ event }) + '\n')
if (role === 'A') {
  const read = fs.readFileSync
  let paused = false
  fs.readFileSync = function(file, ...args) {
    const data = read.call(this, file, ...args)
    if (!paused && String(file) === statePath) {
      paused = true
      notify('snapshot')
      const release = Buffer.alloc(1)
      if (fs.readSync(0, release, 0, 1, null) !== 1) throw new Error('missing release')
    }
    return data
  }
  if (operation === 'issue') issuePendingClaim({ statePath, secret: 'new-claim' })
  else if (operation === 'rendezvous') ensureRendezvousConfig(statePath)
  else if (operation === 'identity') loadOrInitPairIdentity({ statePath, lockDir: process.env.HERMES_GATEWAY_LOCK_DIR })
  else if (operation === 'push') persistPushRegistration({ statePath, pushToken: 'ExpoPushToken[new]', deviceId: 'new' })
  else if (operation === 'redeem') {
    const { publicKey } = crypto.generateKeyPairSync('ed25519')
    const popPublicKey = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64url')
    redeemPendingClaim({ statePath, claim: 'original', deviceId: 'new', devicePublicKey: 'pk', popPublicKey, activeToken: 'master' })
  }
} else {
  const open = fs.openSync
  let signalled = false
  fs.openSync = function(file, ...args) {
    try { return open.call(this, file, ...args) }
    catch (error) {
      if (!signalled && String(file) === statePath + '.lock' && error.code === 'EEXIST') {
        signalled = true
        notify('contended')
      }
      throw error
    }
  }
  withStateLock(statePath, () => {
    const state = readStateFile(statePath)
    writeStateFile(statePath, { ...state, trustedDevices: state.trustedDevices.filter(d => d.deviceId !== 'revoked'), revokedByB: true })
  })
}
notify('done')
