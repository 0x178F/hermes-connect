import fs from 'node:fs'
import path from 'node:path'

// Advisory inter-process lock shared with the Python CLI (`<state>.lock`).
// Redeem/push-register (daemon) and revoke (CLI) all do read-modify-write on
// the same JSON; atomic replace prevents torn files but not lost updates.
// The critical sections are synchronous fs work, so the lock is synchronous
// too (Atomics.wait sleep), preserving callers' sync/async shape. Stale locks
// older than 5 s are broken; on timeout we degrade to unlocked RMW rather than
// failing the caller.

const STALE_MS = 5000
// Must exceed STALE_MS: a waiter should break a stale lock, not degrade.
const WAIT_MS = 6500
const _sab = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms) {
  Atomics.wait(_sab, 0, 0, ms)
}

export function withStateLock(statePath, fn, { staleMs = STALE_MS, waitMs = WAIT_MS } = {}) {
  if (typeof statePath !== 'string') return fn()
  fs.mkdirSync(path.dirname(statePath), { recursive: true })
  const lockPath = `${statePath}.lock`
  const deadline = Date.now() + waitMs
  for (;;) {
    let fd
    let token = ''
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600)
      token = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      try {
        fs.writeSync(fd, token)
      } catch (writeErr) {
        try { fs.closeSync(fd) } catch {}
        try { fs.rmSync(lockPath, { force: true }) } catch {}
        throw writeErr
      }
      try { fs.closeSync(fd) } catch {}
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
      try {
        const st = fs.statSync(lockPath)
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.rmSync(lockPath, { force: true })
          continue
        }
      } catch {}
      if (Date.now() > deadline) return fn()
      sleepSync(75)
      continue
    }
    try {
      return fn()
    } finally {
      // Release only our lock: a stale lock we broke may already have been
      // re-acquired by the next waiter; deleting it would break them.
      try {
        if (fs.readFileSync(lockPath, 'utf8') === token) fs.rmSync(lockPath, { force: true })
      } catch {}
    }
  }
}
