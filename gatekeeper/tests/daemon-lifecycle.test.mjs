import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { loadOrCreateE2EKeys } from '../lib/e2e-primitives.mjs'
import { createOneTimeClaimServer } from '../lib/server.mjs'
import { readStateFile, writeStateFile } from '../lib/state.mjs'

const PAIR_SCRIPT = path.resolve(import.meta.dir, '..', 'pair.mjs')
const UPSTREAM_TOKEN = 'up-tok-inuse'

const wait = ms => new Promise(r => setTimeout(r, ms))

async function until(check, message, attempts = 400, intervalMs = 20) {
  for (let i = 0; i < attempts; i++) {
    if (check()) return
    await wait(intervalMs)
  }
  throw new Error(message)
}

const isPidAlive = pid => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const exitOf = child =>
  new Promise(r => child.once('exit', (code, signal) => r({ code, signal })))

async function listenLoopback(server) {
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  return server.address().port
}

describe('EADDRINUSE bind failure', () => {
  let dir
  let statePath
  let upstream
  let upstreamPort
  let blocker
  let blockedPort

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-e2e-inuse-'))
    statePath = path.join(dir, 'mobile-pair.json')
    // Pre-seed state so the test stays isolated from the host home directory.
    writeStateFile(statePath, {
      deviceId: 'hdev_inuse',
      pairToken: 'hm_master_inuse',
      host: '127.0.0.1',
      trustedDevices: [],
    })

    upstream = http.createServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html' })
        res.end(`<script>window.__HERMES_SESSION_TOKEN__ = "${UPSTREAM_TOKEN}";</script>`)
        return
      }
      res.writeHead(404)
      res.end('{}')
    })
    upstreamPort = await listenLoopback(upstream)

    // Hold a port open so the daemon hits EADDRINUSE on bind.
    blocker = net.createServer(() => {})
    blockedPort = await listenLoopback(blocker)
  })

  afterAll(async () => {
    await new Promise(r => blocker.close(r))
    await new Promise(r => upstream.close(r))
    fs.rmSync(dir, { recursive: true, force: true })
  })

  test('createOneTimeClaimServer rejects with EADDRINUSE when the port is already bound', async () => {
    let caught = null
    try {
      await createOneTimeClaimServer({
        activeToken: 'hm_master_inuse',
        targetPort: upstreamPort,
        listenPort: blockedPort,
        listenHost: '127.0.0.1',
        statePath,
      })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(Error)
    expect(caught.code).toBe('EADDRINUSE')
  })

  test(
    'daemon on a taken port routes through shutdown: tunnel child reaped, pidfile removed, clean exit',
    async () => {
      // Stub cloudflared writes its pid if it wins the boot race, then sleeps so pgrep observes any orphan.
      const stubBin = path.join(dir, 'fake-cloudflared.sh')
      const stubPidfile = path.join(dir, 'stub-cloudflared.pid')
      fs.writeFileSync(
        stubBin,
        [
          '#!/bin/sh',
          `echo $$ > ${JSON.stringify(stubPidfile)}`,
          'sleep 30',
          '',
        ].join('\n'),
      )
      fs.chmodSync(stubBin, 0o755)
      const daemonPidfile = path.join(dir, 'mobile-gatekeeper.pid')

      const lockDir = path.join(dir, 'locks-empty')
      fs.mkdirSync(lockDir, { recursive: true })
      const upstreamFp = crypto.createHash('sha256').update(UPSTREAM_TOKEN, 'utf8').digest('hex').slice(0, 16)
      fs.writeFileSync(
        path.join(lockDir, 'host-serve.json'),
        JSON.stringify({ port: upstreamPort, pid: process.pid, tokenFingerprint: upstreamFp }),
      )
      fs.writeFileSync(path.join(lockDir, 'host-serve.token'), UPSTREAM_TOKEN)

      const child = spawn(process.execPath, [PAIR_SCRIPT, '--daemon'], {
        env: {
          ...process.env,
          HERMES_PAIR_STATE: statePath,
          HERMES_GATEWAY_LOCK_DIR: lockDir,
          HERMES_PORT: String(upstreamPort),
          HERMES_MOBILE_PORT: String(blockedPort),
          HERMES_MOBILE_HOST: '127.0.0.1',
          HERMES_MOBILE_TUNNEL: '1',
          HERMES_CLOUDFLARED_BIN: stubBin,
          HERMES_DASHBOARD_SESSION_TOKEN: 'hm_master_inuse',
          HERMES_MOBILE_UPSTREAM: '',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let output = ''
      child.stdout.on('data', chunk => {
        output += chunk
      })
      child.stderr.on('data', chunk => {
        output += chunk
      })

      let sawPidfile = false
      const dirWatcher = fs.watch(dir, (_ev, name) => {
        if (name === path.basename(daemonPidfile)) sawPidfile = true
      })
      const watchPid = setInterval(() => {
        if (fs.existsSync(daemonPidfile)) sawPidfile = true
      }, 2)

      const exitCode = await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`daemon did not exit within 30s\n${output}`)),
          30_000,
        )
        child.on('error', err => {
          clearTimeout(timer)
          reject(err)
        })
        child.on('exit', (code, signal) => {
          clearTimeout(timer)
          resolve(signal ?? code)
        })
      })
      clearInterval(watchPid)
      dirWatcher.close()

      expect(exitCode).toBe(1)
      expect(sawPidfile).toBe(true)
      expect(fs.existsSync(daemonPidfile)).toBe(false)
      const diag = fs.readFileSync(path.join(dir, 'gatekeeper-e2e.log'), 'utf8')
      expect(diag).toContain('claim server failed')
      expect(diag).toMatch(/EADDRINUSE|in use/)

      await wait(250)
      const pgrep = spawnSync('pgrep', ['-f', stubBin], { encoding: 'utf8' })
      expect(pgrep.status).not.toBe(0)

      try {
        const stubPid = Number.parseInt(fs.readFileSync(stubPidfile, 'utf8').trim(), 10)
        if (Number.isInteger(stubPid)) {
          expect(() => process.kill(stubPid, 0)).toThrow()
        }
      } catch {
        // Stub may have been reaped before writing its pidfile; pgrep above verifies no survivor.
      }
    },
    60_000,
  )
})

describe('daemon duplicate guard and pidfile ownership', () => {
  function rig() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-daemon-guard-'))
    const statePath = path.join(dir, 'state.json')
    const pidfile = path.join(dir, 'mobile-gatekeeper.pid')
    const logPath = path.join(dir, 'gatekeeper-e2e.log')
    const pidInFile = () => {
      try {
        return Number.parseInt(String(fs.readFileSync(pidfile, 'utf8')).trim(), 10)
      } catch {
        return NaN
      }
    }
    return { dir, statePath, pidfile, logPath, pidInFile }
  }

  function daemonEnv({ dir, statePath }, upstreamPort) {
    return {
      ...process.env,
      HERMES_HOME: dir,
      HERMES_PAIR_STATE: statePath,
      HERMES_GATEWAY_LOCK_DIR: path.join(dir, 'locks'),
      HERMES_BIN: path.join(dir, 'no-hermes-bin'),
      HERMES_PORT: String(upstreamPort),
      HERMES_MOBILE_TUNNEL: '0',
      HERMES_MOBILE_UPSTREAM_WAIT_MS: '800',
      // Keep ps/sh/sleep resolvable for the guard without picking up a real hermes binary.
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    }
  }

  test('a duplicate newborn exits before the identity write (no state minted)', () => {
    const r = rig()
    // Trailing exit 0 stops sh from exec-optimizing into bare sleep, keeping the command markers visible.
    const owner = spawn('sh', ['-c', 'sleep 30; exit 0 # pair.mjs --daemon (owner stand-in)'])
    fs.writeFileSync(r.pidfile, `${owner.pid}\n`)
    try {
      const newborn = spawnSync(process.execPath, [PAIR_SCRIPT, '--daemon'], {
        env: daemonEnv(r, 1),
        encoding: 'utf8',
        timeout: 20_000,
      })
      expect(newborn.status).toBe(0)
      expect(fs.existsSync(r.statePath)).toBe(false)
      expect(fs.readFileSync(r.logPath, 'utf8')).toContain(
        `duplicate: daemon pid ${owner.pid} owns`,
      )
    } finally {
      owner.kill('SIGKILL')
      fs.rmSync(r.dir, { recursive: true, force: true })
    }
  }, 25_000)

  test('concurrent twin newborns on empty state mint exactly one identity', async () => {
    const r = rig()
    const env = daemonEnv(r, 2)
    const a = spawn(process.execPath, [PAIR_SCRIPT, '--daemon'], { env, stdio: 'ignore' })
    const b = spawn(process.execPath, [PAIR_SCRIPT, '--daemon'], { env, stdio: 'ignore' })
    try {
      const [ra, rb] = await Promise.all([exitOf(a), exitOf(b)])
      expect([ra.code, rb.code].sort()).toEqual([0, 1])
      expect(fs.readFileSync(r.logPath, 'utf8').split('duplicate:').length - 1).toBe(1)
      expect(fs.existsSync(r.pidfile)).toBe(false)
      const state = readStateFile(r.statePath)
      expect(state.pairToken).toMatch(/^hm_/)
      expect(state.deviceId).toMatch(/^hdev_/)
    } finally {
      fs.rmSync(r.dir, { recursive: true, force: true })
    }
  }, 25_000)

  test('pidfile claimed before identity; shutdown never deletes a foreign entry', async () => {
    const r = rig()
    // Preload pauses the newborn on the first state temp-file write so we can inspect pidfile ordering.
    const preload = path.join(r.dir, 'park.mjs')
    fs.writeFileSync(
      preload,
      `import fs from 'node:fs'\n` +
        `const base = process.env.HM_PARK_BASE\n` +
        `const write = fs.writeFileSync\n` +
        `let parked = false\n` +
        `fs.writeFileSync = function (file, ...args) {\n` +
        `  if (!parked && String(file).endsWith('.tmp') && String(file).includes(base)) {\n` +
        `    parked = true\n` +
        `    fs.writeSync(1, 'PARKED\\n')\n` +
        `    const release = Buffer.alloc(1)\n` +
        `    if (fs.readSync(0, release, 0, 1, null) !== 1) process.exit(3)\n` +
        `  }\n` +
        `  return write.call(this, file, ...args)\n` +
        `}\n`,
    )
    const upstream = http.createServer((_req, res) =>
      res.end('<script>window.__HERMES_SESSION_TOKEN__ = "fixture";</script>'),
    )
    const upstreamPort = await listenLoopback(upstream)
    const env = daemonEnv(r, upstreamPort)
    env.HERMES_MOBILE_PORT = '0'
    env.HM_PARK_BASE = path.basename(r.statePath)
    const winner = spawn(
      process.execPath,
      ['--preload', preload, PAIR_SCRIPT, '--daemon'],
      { env, stdio: ['pipe', 'pipe', 'ignore'] },
    )
    const winnerExit = exitOf(winner)
    let parked = ''
    winner.stdout.on('data', c => {
      parked += c
    })
    let heir = null
    let foreign = null
    try {
      await until(() => parked.includes('PARKED'), 'newborn never parked inside the identity write')
      expect(fs.readFileSync(r.pidfile, 'utf8')).toBe(`${winner.pid}\n`)
      expect(fs.existsSync(r.statePath)).toBe(false)
      winner.stdin.write('!')
      await until(() => fs.existsSync(r.statePath), 'identity never landed after release')

      const loser = spawnSync(process.execPath, [PAIR_SCRIPT, '--daemon'], {
        env,
        encoding: 'utf8',
        timeout: 20_000,
      })
      expect(loser.status).toBe(0)
      expect(fs.readFileSync(r.pidfile, 'utf8')).toBe(`${winner.pid}\n`)

      foreign = spawn('sh', ['-c', 'sleep 15; exit 0 # --daemon (foreign stand-in)'])
      fs.writeFileSync(r.pidfile, `${foreign.pid}\n`)
      winner.kill('SIGTERM')
      expect((await winnerExit).code).toBe(0)
      expect(fs.readFileSync(r.pidfile, 'utf8')).toBe(`${foreign.pid}\n`)

      const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)'])
      expect(dead.status).toBe(0)
      fs.writeFileSync(r.pidfile, `${dead.pid}\n`)
      heir = spawn(process.execPath, [PAIR_SCRIPT, '--daemon'], { env, stdio: 'ignore' })
      await until(() => r.pidInFile() === heir.pid, 'dead pid was not reclaimed by the newborn')
    } finally {
      winner.kill()
      heir?.kill()
      try {
        foreign?.kill('SIGKILL')
      } catch {}
      await new Promise(resolve => upstream.close(resolve))
      fs.rmSync(r.dir, { recursive: true, force: true })
    }
  }, 30_000)
})

describe('pairing CLI exit cleanup', () => {
  for (const mode of ['consumed', 'SIGTERM', 'SIGINT', 'borrowed']) {
    test(`${mode} pairing exits after owned-child cleanup, never kills borrowed daemon tunnel`, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pair-exit-'))
      const statePath = path.join(dir, 'state.json')
      const record = path.join(dir, 'timeline.jsonl')
      const pidfile = path.join(dir, 'fake.pid')
      const fake = path.join(dir, 'cloudflared')
      const preload = path.join(dir, 'record.mjs')
      fs.writeFileSync(
        fake,
        `#!${process.execPath}\nimport fs from 'node:fs'; fs.writeFileSync(process.env.HM_CHILD_PID, String(process.pid)); console.log('https://fixture.trycloudflare.com'); console.log('Registered tunnel connection'); setInterval(() => {}, 1000);\n`,
        { mode: 0o700 },
      )
      fs.writeFileSync(
        preload,
        `import fs from 'node:fs'; import { ChildProcess } from 'node:child_process'; const record = event => fs.appendFileSync(process.env.HM_RECORD, JSON.stringify(event)+'\\n'); const kill = ChildProcess.prototype.kill; ChildProcess.prototype.kill = function(...args) { record({type:'kill',pid:this.pid}); return kill.apply(this,args) }; process.on('exit', code => record({type:'exit',code}));`,
      )
      const upstream = http.createServer((_req, res) =>
        res.end('<script>window.__HERMES_SESSION_TOKEN__ = "fixture";</script>'),
      )
      let expectedServerFp = null
      const gate = http.createServer((req, res) => {
        if (req.url === '/api/gateway-status') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ serverFp: expectedServerFp, connectedSockets: 0, e2e: false, e2eClients: [] }))
          return
        }
        res.writeHead(404)
        res.end()
      })
      let cli
      let borrowed
      let fakePid
      try {
        const upstreamPort = await listenLoopback(upstream)
        await new Promise(r => gate.listen(0, '0.0.0.0', r))
        const lockDir = path.join(dir, 'locks')
        fs.mkdirSync(lockDir, { recursive: true })
        const upstreamFp = crypto.createHash('sha256').update('fixture', 'utf8').digest('hex').slice(0, 16)
        fs.writeFileSync(
          path.join(lockDir, 'host-serve.json'),
          JSON.stringify({ port: upstreamPort, pid: process.pid, tokenFingerprint: upstreamFp }),
        )
        fs.writeFileSync(path.join(lockDir, 'host-serve.token'), 'fixture')
        const env = {
          ...process.env,
          HERMES_HOME: dir,
          HERMES_PAIR_STATE: statePath,
          HERMES_PAIR_LEGACY_STATE: path.join(dir, 'no-legacy'),
          HERMES_GATEWAY_LOCK_DIR: lockDir,
          HERMES_PORT: String(upstreamPort),
          HERMES_PROFILE: 'default',
          HERMES_CLOUDFLARED_BIN: fake,
          HM_CHILD_PID: pidfile,
          HM_RECORD: record,
        }
        writeStateFile(statePath, {
          pairToken: 'master',
          mobilePort: gate.address().port,
          trustedDevices: [],
        })
        expectedServerFp = loadOrCreateE2EKeys(statePath).fingerprint
        if (mode === 'borrowed') {
          borrowed = spawn(fake, [], { env, stdio: 'ignore' })
          await until(() => fs.existsSync(pidfile), 'borrowed child not ready', 200, 10)
          fakePid = borrowed.pid
          fs.writeFileSync(
            path.join(dir, 'mobile-tunnel.json'),
            JSON.stringify({
              url: 'https://borrowed.trycloudflare.com',
              at: Date.now(),
              pid: borrowed.pid,
            }),
          )
        }
        let output = ''
        cli = spawn(process.execPath, ['--preload', preload, PAIR_SCRIPT, '--tunnel'], {
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        cli.stdout.on('data', c => {
          output += c
        })
        cli.stderr.on('data', c => {
          output += c
        })
        const exited = exitOf(cli)
        await until(
          () => output.includes('Waiting for device scan'),
          'pairing did not reach claim: ' + output,
          200,
          10,
        )
        if (mode !== 'borrowed') fakePid = Number(fs.readFileSync(pidfile, 'utf8'))
        if (mode === 'SIGTERM' || mode === 'SIGINT') {
          cli.kill(mode)
        } else {
          const current = readStateFile(statePath)
          writeStateFile(statePath, {
            ...current,
            pendingClaim: { ...current.pendingClaim, consumed: true, claimedDeviceId: 'test' },
          })
        }
        const result = await exited
        expect(result.code).toBe(0)
        const events = fs
          .readFileSync(record, 'utf8')
          .trim()
          .split('\n')
          .map(l => JSON.parse(l))
        if (mode === 'borrowed') {
          expect(events).toEqual([{ type: 'exit', code: 0 }])
          expect(isPidAlive(fakePid)).toBe(true)
        } else {
          expect(events).toEqual([
            { type: 'kill', pid: fakePid },
            { type: 'exit', code: 0 },
          ])
          await until(() => !isPidAlive(fakePid), 'owned child survived pairing exit', 200, 10)
        }
      } finally {
        cli?.kill()
        borrowed?.kill()
        if (fakePid && isPidAlive(fakePid)) {
          try {
            process.kill(fakePid)
          } catch {}
        }
        await new Promise(r => upstream.close(r))
        await new Promise(r => gate.close(r))
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }, 10_000)
  }

  for (const scenario of [
    { name: 'loopback host non-TTY default keeps tunnel=true', host: '127.0.0.1', args: [], liveTunnel: true, paired: false, expectTunnel: true },
    { name: 'loopback host --local never persists unreachable tunnel=false', host: '127.0.0.1', args: ['--local'], liveTunnel: true, paired: false, expectTunnel: true },
    { name: 'loopback host --tailscale never persists unreachable tunnel=false', host: '127.0.0.1', args: ['--tailscale'], liveTunnel: true, paired: false, expectTunnel: true },
    { name: '0.0.0.0 host non-TTY default without live tunnel keeps tunnel=true', host: '0.0.0.0', args: [], liveTunnel: false, paired: false, expectTunnel: true },
    { name: '0.0.0.0 host with paired device --local keeps tunnel=true', host: '0.0.0.0', args: ['--local'], liveTunnel: false, paired: true, expectTunnel: true },
    { name: '0.0.0.0 host fresh setup explicit --local persists tunnel=false', host: '0.0.0.0', args: ['--local'], liveTunnel: false, paired: false, expectTunnel: false },
  ]) {
    test(`pairing tunnel persistence: ${scenario.name}`, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pair-tunnel-'))
      const statePath = path.join(dir, 'state.json')
      const upstream = http.createServer((_req, res) =>
        res.end('<script>window.__HERMES_SESSION_TOKEN__ = "fixture";</script>'),
      )
      let expectedServerFp = null
      const gate = http.createServer((req, res) => {
        if (req.url === '/api/gateway-status') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ serverFp: expectedServerFp, connectedSockets: 0, e2e: false, e2eClients: [] }))
          return
        }
        res.writeHead(404)
        res.end()
      })
      let cli
      try {
        const upstreamPort = await listenLoopback(upstream)
        await new Promise(r => gate.listen(0, '127.0.0.1', r))
        const lockDir = path.join(dir, 'locks')
        fs.mkdirSync(lockDir, { recursive: true })
        const upstreamFp = crypto.createHash('sha256').update('fixture', 'utf8').digest('hex').slice(0, 16)
        fs.writeFileSync(
          path.join(lockDir, 'host-serve.json'),
          JSON.stringify({ port: upstreamPort, pid: process.pid, tokenFingerprint: upstreamFp }),
        )
        fs.writeFileSync(path.join(lockDir, 'host-serve.token'), 'fixture')
        writeStateFile(statePath, {
          host: scenario.host,
          pairToken: 'master',
          mobilePort: gate.address().port,
          trustedDevices: scenario.paired ? [{ deviceId: 'dev_existing', name: 'Phone' }] : [],
          tunnel: true,
        })
        expectedServerFp = loadOrCreateE2EKeys(statePath).fingerprint
        if (scenario.liveTunnel) {
          fs.writeFileSync(
            path.join(dir, 'mobile-tunnel.json'),
            JSON.stringify({
              url: 'https://live-daemon.trycloudflare.com',
              at: Date.now(),
              pid: process.pid,
            }),
          )
        }
        let output = ''
        cli = spawn(process.execPath, [PAIR_SCRIPT, ...scenario.args], {
          env: {
            ...process.env,
            HERMES_HOME: dir,
            HERMES_PAIR_STATE: statePath,
            HERMES_PAIR_LEGACY_STATE: path.join(dir, 'no-legacy'),
            HERMES_GATEWAY_LOCK_DIR: lockDir,
            HERMES_PORT: String(upstreamPort),
            HERMES_PROFILE: 'default',
            HERMES_CLOUDFLARED_BIN: path.join(dir, 'no-cloudflared'),
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        cli.stdout.on('data', c => {
          output += c
        })
        cli.stderr.on('data', c => {
          output += c
        })
        const exited = exitOf(cli)
        await until(
          () => output.includes('Waiting for device scan'),
          'pairing did not reach claim: ' + output,
          200,
          10,
        )
        expect(readStateFile(statePath).tunnel).toBe(scenario.expectTunnel)
        cli.kill('SIGTERM')
        await exited
      } finally {
        cli?.kill()
        await new Promise(r => upstream.close(r))
        await new Promise(r => gate.close(r))
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }, 10_000)
  }
})
