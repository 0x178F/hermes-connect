import { test, expect } from 'bun:test'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { issuePendingClaim } from '../lib/claim.mjs'
import { readStateFile, writeStateFile } from '../lib/state.mjs'

function worker(role, operation, statePath) {
  const child = spawn(process.execPath, [path.join(import.meta.dir, 'state-contention-worker.mjs'), role, operation, statePath], { stdio: ['pipe', 'pipe', 'pipe'] })
  let buffer = '', stderr = ''
  const events = [], waiters = []
  child.stderr.on('data', c => { stderr += c })
  child.stdout.on('data', c => {
    buffer += c
    let nl
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const event = JSON.parse(buffer.slice(0, nl)).event
      buffer = buffer.slice(nl + 1)
      if (waiters.length) waiters.shift()(event)
      else events.push(event)
    }
  })
  const exit = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`worker ${role} exit=${code}: ${stderr}`)))
  })
  return { child, exit, event: () => events.length ? Promise.resolve(events.shift()) : new Promise(r => waiters.push(r)) }
}

for (const operation of ['issue', 'rendezvous', 'identity', 'push', 'redeem']) {
  test(`real process barrier serializes ${operation} against revoke`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-contention-'))
    const statePath = path.join(dir, 'state.json')
    const children = []
    try {
      writeStateFile(statePath, {
        pairToken: 'master', trustedDevices: [{ deviceId: 'revoked', devicePublicKey: 'pk' }], pushTokens: [],
      })
      if (operation === 'redeem') {
        issuePendingClaim({ statePath, secret: 'original' })
      }
      const a = worker('A', operation, statePath); children.push(a.child)
      expect(await a.event()).toBe('snapshot')
      const b = worker('B', operation, statePath); children.push(b.child)
      // Release only after B contended on A's lock or finished revoking while A held its snapshot.
      const collision = await b.event()
      expect(['contended', 'done']).toContain(collision)
      a.child.stdin.end('!')
      await Promise.all([a.exit, b.exit])
      const state = readStateFile(statePath)
      expect(state.trustedDevices.some(d => d.deviceId === 'revoked')).toBe(false)
      if (operation === 'redeem') {
        expect(state.trustedDevices.some(d => d.deviceId === 'new')).toBe(true)
        expect(state.pendingClaim?.consumed).toBe(true)
      }
      expect(state.revokedByB).toBe(true)
      expect(collision).toBe('contended')
      expect(fs.existsSync(statePath + '.lock')).toBe(false)
    } finally {
      for (const child of children) child.kill()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 10000)
}
