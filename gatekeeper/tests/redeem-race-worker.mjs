// Race worker: two processes redeeming the same claim concurrently when the
// state lock degrades. Role A pauses after reading the state while holding the
// lock; role B starts a redeem and contends on A's lock.
import fs from 'node:fs'
import { redeemPendingClaim } from '../lib/claim.mjs'

const [role, statePath] = process.argv.slice(2)
const notify = (event, extra) =>
  fs.writeSync(1, JSON.stringify({ event, ...extra }) + '\n')

if (role === 'A') {
  const read = fs.readFileSync
  let paused = false
  fs.readFileSync = function (file, ...args) {
    const data = read.call(this, file, ...args)
    if (!paused && String(file) === statePath) {
      paused = true
      notify('snapshot')
      const release = Buffer.alloc(1)
      if (fs.readSync(0, release, 0, 1, null) !== 1) throw new Error('missing release')
    }
    return data
  }
  const result = redeemPendingClaim({
    statePath,
    claim: 'race-secret',
    deviceId: 'dev-a',
    devicePublicKey: 'pk-a',
    activeToken: 'master',
    popPublicKey: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE',
  })
  notify('result', { role: 'A', result })
} else {
  const open = fs.openSync
  let signalled = false
  fs.openSync = function (file, ...args) {
    try {
      return open.call(this, file, ...args)
    } catch (error) {
      if (!signalled && String(file) === statePath + '.lock' && error.code === 'EEXIST') {
        signalled = true
        notify('contended')
      }
      throw error
    }
  }
  const result = redeemPendingClaim({
    statePath,
    claim: 'race-secret',
    deviceId: 'dev-b',
    devicePublicKey: 'pk-b',
    activeToken: 'master',
    popPublicKey: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE',
  })
  notify('result', { role: 'B', result })
}
notify('done')
