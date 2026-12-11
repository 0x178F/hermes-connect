import { beforeAll, describe, expect, it } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

import { createE2EServer } from '../lib/e2e-channel.mjs'
import { generateDeviceKeyPair, publicKeyRawFromPrivate } from '../lib/e2e-primitives.mjs'
import { popMessage, verifyDevicePop } from '../lib/pop.mjs'
import { buildRendezvousAnnouncement } from '../lib/rendezvous.mjs'

const IS_DARWIN = process.platform === 'darwin'
const WATCH_CORE_DIR = resolve(import.meta.dir, '../../mobile/watch/HermesWatchCore')
const SWIFT_CHECK_BIN = resolve(WATCH_CORE_DIR, '.build/debug/HermesWatchCoreCheck')

function latestSwiftSourceMtime(dir) {
  let latest = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name)
    if (entry.isDirectory()) {
      latest = Math.max(latest, latestSwiftSourceMtime(full))
    } else if (entry.name.endsWith('.swift') || entry.name === 'Package.swift') {
      latest = Math.max(latest, statSync(full).mtimeMs)
    }
  }
  return latest
}

function ensureSwiftCheckBinary() {
  if (existsSync(SWIFT_CHECK_BIN)) {
    const binMtime = statSync(SWIFT_CHECK_BIN).mtimeMs
    const srcMtime = Math.max(
      statSync(resolve(WATCH_CORE_DIR, 'Package.swift')).mtimeMs,
      latestSwiftSourceMtime(resolve(WATCH_CORE_DIR, 'Sources')),
    )
    if (binMtime >= srcMtime) return SWIFT_CHECK_BIN
  }
  const res = spawnSync('swift', ['build', '--product', 'HermesWatchCoreCheck'], {
    cwd: WATCH_CORE_DIR,
    encoding: 'utf8',
  })
  if (res.status !== 0) {
    throw new Error(`swift build failed: ${res.stderr || res.stdout}`)
  }
  return SWIFT_CHECK_BIN
}

describe.skipIf(!IS_DARWIN)('Apple Watch Swift Core <-> Gatekeeper cryptographic interop', () => {
  beforeAll(() => {
    ensureSwiftCheckBinary()
  }, 60_000)

  it('passes native Swift unit checks', () => {
    const bin = ensureSwiftCheckBinary()
    const res = spawnSync(bin, [], { encoding: 'utf8' })
    expect(res.status).toBe(0)
    expect(res.stdout).toContain('ALL UNIT CHECKS PASSED')
  })

  it('completes real E2E v2 handshake, Ed25519 PoP auth, and bidirectional AES-GCM frames with gatekeeper e2e-channel.mjs', async () => {
    const bin = ensureSwiftCheckBinary()

    const serverKeys = generateDeviceKeyPair()
    const serverStaticPubB64 = Buffer.from(
      publicKeyRawFromPrivate(serverKeys.privateKey),
    ).toString('base64url')
    const server = createE2EServer(serverKeys.privateKey)

    const popKeys = generateKeyPairSync('ed25519')
    const popPrivRaw = popKeys.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32)
    const popPubRaw = popKeys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)
    const popPrivB64 = Buffer.from(popPrivRaw).toString('base64url')
    const popPubB64 = Buffer.from(popPubRaw).toString('base64url')
    const token = 'hermes_tok_watch_interop_test'

    const child = spawn(bin, ['--interop-client', serverStaticPubB64, popPrivB64, token], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const exitPromise = new Promise(r => child.once('close', r))

    const lines = []
    let lineWaiter = null
    let buf = ''
    child.stdout.on('data', chunk => {
      buf += chunk.toString('utf8')
      let nl
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (lineWaiter) {
          const resolveLine = lineWaiter
          lineWaiter = null
          resolveLine(line)
        } else {
          lines.push(line)
        }
      }
    })

    const readNextLine = () => {
      if (lines.length > 0) return Promise.resolve(lines.shift())
      return new Promise((resolveLine, rejectLine) => {
        lineWaiter = resolveLine
        child.once('error', rejectLine)
        child.once('exit', code => {
          if (lineWaiter) {
            lineWaiter = null
            rejectLine(new Error(`Swift child exited early (${code}): ${stderr}`))
          }
        })
      })
    }

    let stderr = ''
    child.stderr.on('data', c => {
      stderr += c.toString('utf8')
    })

    const helloLine = await readNextLine()
    const hello = JSON.parse(helloLine)
    expect(hello.type).toBe('e2e.hello')
    expect(hello.v).toBe(2)

    const handled = server.handleHello(hello)
    expect(handled).not.toBeNull()
    const { sessionId, reply } = handled

    child.stdin.write(`${JSON.stringify(reply)}\n`)
    const sealedAuthLine = await readNextLine()
    const sealedAuth = JSON.parse(sealedAuthLine)
    expect(sealedAuth.type).toBe('e2e.data')

    const authPlain = server.open(sessionId, sealedAuth)
    expect(authPlain.type).toBe('auth.token')
    expect(authPlain.token).toBe(token)
    expect(
      verifyDevicePop(popPubB64, popMessage(reply.sid, token), authPlain.sig),
    ).toBe(true)

    const sealedReply = server.seal(sessionId, { type: 'auth.ok', watch: true })
    child.stdin.write(`${JSON.stringify(sealedReply)}\n`)
    const decryptedReplyLine = await readNextLine()
    expect(JSON.parse(decryptedReplyLine)).toEqual({ type: 'auth.ok', watch: true })

    child.stdin.end()
    const exitCode = await exitPromise
    expect(stderr).toBe('')
    expect(exitCode).toBe(0)
  })

  it('unseals and verifies real gatekeeper rendezvous rdv2 announcements', () => {
    const bin = ensureSwiftCheckBinary()
    const secret = 'rdv_watch_secret_0123456789'
    const url = 'https://watch-tunnel-check.trycloudflare.com'
    const announcement = buildRendezvousAnnouncement({ secret, url })

    const res = spawnSync(bin, ['--interop-rdv', secret, secret], {
      input: `${announcement}\n`,
      encoding: 'utf8',
    })
    expect(res.status).toBe(0)
    const parsed = JSON.parse(res.stdout.trim())
    expect(parsed.url).toBe(url)
    expect(parsed.valid).toBe(true)
  })
})
