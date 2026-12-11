#!/usr/bin/env bun
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { issuePendingClaim, pruneClaimMarkers } from './lib/claim.mjs'
import { DEFAULT_HERMES_PORT, DEFAULT_MOBILE_PORT } from './lib/constants.mjs'
import { createDiagLogger, rotateDiagLogIfNeeded } from './lib/diag-log.mjs'
import { loadOrCreateE2EKeys } from './lib/e2e-primitives.mjs'
import { listProfiles, runWizard } from './lib/wizard.mjs'
import {
  describeUpstreamFailure,
  detectLocalAddresses,
  ensureHermesServerListening,
  fetchLoopbackDashboardToken,
  isPortFree,
  isTcpListening,
  loadOrInitPairIdentity,
  sleep,
} from './lib/pairing.mjs'
import { renderTerminalQr } from './lib/qr.mjs'
import { notifyTunnelRotated } from './lib/push.mjs'
import {
  announceRendezvous,
  startRendezvousRefresh,
} from './lib/rendezvous.mjs'
import {
  openGatewayTicketChannel,
  probeGatewayTickets,
} from './lib/gateway-upstream.mjs'
import { createOneTimeClaimServer } from './lib/server.mjs'
import {
  liveDaemonPidFromFile,
  normalizeState,
  readStateFile,
  resolveStatePath,
  writeStateFile,
} from './lib/state.mjs'
import { withStateLock } from './lib/state-lock.mjs'
import {
  maintainDaemonTunnel,
  readDaemonTunnelUrl,
  resolveTunnelUrlFile,
  stopDaemonTunnelChildren,
  tryStartCloudflaredTunnel,
} from './lib/tunnel.mjs'

const GATEKEEPER_READY_TIMEOUT_MS = 10_000

const argv = new Set(process.argv.slice(2))
const isDaemon = argv.has('--daemon')
const wantTunnel = argv.has('--tunnel')
const wantTailscaleOnly = argv.has('--tailscale')
const wantLocal = argv.has('--local')
const wantReset = argv.has('--reset')

// --profile <name> / --profile=<name> takes precedence over HERMES_PROFILE.
function parseProfileFlag(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--profile') {
      return String(args[i + 1] ?? '').trim()
    }
    if (args[i].startsWith('--profile=')) {
      return args[i].slice('--profile='.length).trim()
    }
  }
  return ''
}
const profileFlag = parseProfileFlag(process.argv.slice(2))
const explicitProfile = profileFlag || process.env.HERMES_PROFILE?.trim() || ''

const statePath = resolveStatePath()
// The daemon owns the Cloudflare tunnel so the URL outlives any foreground
// pairing run; the file is how a pairing run discovers the live URL.
const tunnelUrlFile = resolveTunnelUrlFile(statePath)

function abortUpstream(gate) {
  console.error(
    [
      '',
      'Error: pairing aborted (Hermes API server is not ready).',
      `  upstream:  ${describeUpstreamFailure(gate)}`,
      `  reason:    ${gate.reason}`,
      '',
      'Start the Hermes API server and retry:',
      `  hermes dashboard --no-open --port ${gate.port}`,
      '',
    ].join('\n'),
  )
  process.exit(1)
}

async function waitForPort(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isTcpListening(port)) return true
    await sleep(200)
  }
  return false
}

async function runDaemon() {
  const diagLog = createDiagLogger(statePath)

  // Reap child processes on SIGTERM/SIGINT so cloudflared and the ticket channel exit cleanly.
  const daemonPidfile =
    process.env.HERMES_MOBILE_PIDFILE?.trim() ||
    path.join(path.dirname(statePath), 'mobile-gatekeeper.pid')
  let gatewayUpstream = null
  const shutdown = (exitCode = 0) => {
    try {
      stopDaemonTunnelChildren(tunnelUrlFile)
      try {
        gatewayUpstream?.close?.()
      } catch {}
    } catch {}
    try {
      // Remove the pidfile only when it still names this daemon so a losing
      // duplicate never deletes the active winner's entry.
      const recorded = Number.parseInt(
        String(fs.readFileSync(daemonPidfile, 'utf8')).trim(),
        10,
      )
      if (!Number.isInteger(recorded) || recorded === process.pid) {
        fs.rmSync(daemonPidfile, { force: true })
      }
    } catch {}
    process.exit(exitCode)
  }
  process.on('SIGTERM', () => shutdown(0))
  process.on('SIGINT', () => shutdown(0))
  process.on('uncaughtException', err => {
    try {
      diagLog(`daemon uncaughtException: ${String(err?.message ?? err).slice(0, 200)}: shutting down`)
    } catch {}
    shutdown(1)
  })
  process.on('unhandledRejection', reason => {
    try {
      diagLog(`daemon unhandledRejection: ${String(reason ?? '').slice(0, 200)}`)
    } catch {}
  })

  // Claim the pidfile atomically under the state lock so racing --daemon
  // startups cannot both believe they won and later unlink the live owner's file.
  {
    const claimed = withStateLock(statePath, () => {
      const ownerPid = liveDaemonPidFromFile(daemonPidfile)
      if (ownerPid !== null && ownerPid !== process.pid) {
        return ownerPid
      }
      fs.mkdirSync(path.dirname(daemonPidfile), { recursive: true })
      fs.rmSync(daemonPidfile, { force: true })
      fs.writeFileSync(daemonPidfile, `${process.pid}\n`, { mode: 0o600, flag: 'wx' })
      return process.pid
    })
    if (claimed !== process.pid) {
      diagLog(`duplicate: daemon pid ${claimed} owns ${daemonPidfile}: exiting`)
      process.exit(0)
    }
  }

  rotateDiagLogIfNeeded(statePath, { keepTwo: true })
  try {
    const stateDir = path.dirname(statePath)
    const base = path.basename(statePath)
    const entries = fs.readdirSync(stateDir)
    for (const prefix of [`${base}.corrupt-`, 'e2e-key.json.corrupt-']) {
      const quarantines = entries.filter(e => e.startsWith(prefix)).sort()
      for (const e of quarantines.slice(0, -1)) {
        try { fs.rmSync(path.join(stateDir, e), { force: true }) } catch {}
      }
    }
    for (const e of entries) {
      if (
        (e.startsWith(`.${base}.`) && e.endsWith('.tmp')) ||
        (e.startsWith('mobile-tunnel.json.') && e.endsWith('.tmp'))
      ) {
        try { fs.rmSync(path.join(stateDir, e), { force: true }) } catch {}
      }
    }
    pruneClaimMarkers(statePath)
  } catch {}

  const identity = loadOrInitPairIdentity({ reset: wantReset, statePath })
  const wantGateway =
    process.env.HERMES_MOBILE_UPSTREAM === 'gateway' ||
    identity.upstream === 'gateway'
  // Single-daemon upstream: when state selects 'gateway', client dials go to
  // the gateway daemon's /api/ws with a single-use interactive ticket so CLI
  // and mobile clients share one live session table. Only skip the deferred
  // channel when the probe explicitly confirms interactive tickets are absent;
  // transient boot/update timeouts keep retrying via allowDeferredOpen.
  if (wantGateway) {
    const probe = await probeGatewayTickets({ timeoutMs: 4_000 })
    if (probe.ok && !probe.purposes.includes('interactive')) {
      diagLog(
        `gateway upstream: probe refused interactive (purposes=${probe.purposes.join(',')}): serve leg only`,
      )
    } else {
      if (!probe.ok) {
        diagLog(
          `gateway upstream: probe unavailable (${probe.reason || 'unknown'}): opening deferred ticket channel`,
        )
      }
      gatewayUpstream = await openGatewayTicketChannel({
        onLog: diagLog,
        allowDeferredOpen: true,
        deferInitialOpen: !probe.ok,
        helloTimeoutMs: 4_000,
      })
      if (gatewayUpstream.open) {
        diagLog(
          `gateway upstream: single-daemon leg active (${gatewayUpstream.apiOrigin.host}:${gatewayUpstream.apiOrigin.port} instance=${gatewayUpstream.instanceId ?? '?'})`,
        )
      }
    }
  }

  let gate
  if (gatewayUpstream?.open) {
    const existingToken = await fetchLoopbackDashboardToken(identity.port)
    gate = existingToken
      ? {
          ok: true,
          mode: 'loopback-dashboard',
          port: identity.port,
          token: identity.pairToken,
        }
      : { ok: false, port: identity.port, token: identity.pairToken }
  } else {
    gate = await ensureHermesServerListening(identity)
  }
  if (!gate.ok && !gatewayUpstream?.open) {
    console.error(`\n${describeUpstreamFailure(gate)}\n`)
    shutdown(1)
  }
  if (!gate.ok && gatewayUpstream?.open) {
    diagLog(
      `serve leg unavailable on 127.0.0.1:${identity.port}: continuing with gateway ticket leg only`,
    )
  }

  const listenPort = Number(
    process.env.HERMES_MOBILE_PORT || identity.mobilePort || DEFAULT_MOBILE_PORT,
  )
  const daemonBindHost = identity.host || '0.0.0.0'
  const daemonLoopbackOnly =
    daemonBindHost === '127.0.0.1' ||
    daemonBindHost === 'localhost' ||
    daemonBindHost === '::1'
  const tunnelEnabled =
    process.env.HERMES_MOBILE_TUNNEL !== undefined
      ? process.env.HERMES_MOBILE_TUNNEL === '1'
      : identity.tunnel !== false

  try {
    await createOneTimeClaimServer({
      activeToken: gate.token || identity.pairToken,
      targetPort: gate.port || identity.port || DEFAULT_HERMES_PORT,
      listenPort,
      listenHost: identity.host,
      statePath,
      gatewayUpstream,
    })
  } catch (err) {
    // Route late bind/startup errors through shutdown to clean up children and pidfile.
    diagLog(`claim server failed (${err?.message || err}): shutting down`)
    shutdown(1)
  }

  // Start the tunnel only after the listener binds so a losing EADDRINUSE
  // duplicate never overwrites mobile-tunnel.json or poisons the rendezvous board.
  if (tunnelEnabled) {
    let activeTunnelUrl = null
    void maintainDaemonTunnel(listenPort, tunnelUrlFile, {
      onLog: diagLog,
      onLiveUrl: url => {
        activeTunnelUrl = url
      },
      onRendezvousUrl: url => announceRendezvous(statePath, url),
      onUrlChanged: () => {
        notifyTunnelRotated({ statePath })
      },
    })
    startRendezvousRefresh({
      statePath,
      readCurrentUrl: () => activeTunnelUrl,
    })
  } else if (daemonLoopbackOnly) {
    diagLog(
      `tunnel disabled while bound to loopback (${daemonBindHost}:${listenPort}): remote phones require a reverse proxy or tunnel enabled`,
    )
  }
}

async function runPairing() {
  // Foreground pairing may keep a tunnel child alive after the QR is shown
  // (waiting for the claim); Ctrl+C must reap it like the daemon does.
  const pairingShutdown = (exitCode = 0) => {
    try { stopDaemonTunnelChildren() } catch {}
    process.exit(exitCode)
  }
  process.on('SIGTERM', () => pairingShutdown(0))
  process.on('SIGINT', () => pairingShutdown(0))

  const identity = loadOrInitPairIdentity({ reset: wantReset, statePath })
  const gate = await ensureHermesServerListening(identity)
  if (!gate.ok) abortUpstream(gate)

  let mobilePort = Number(
    process.env.HERMES_MOBILE_PORT || identity.mobilePort || DEFAULT_MOBILE_PORT,
  )
  let spawnedDaemon = false

  const bindHost = identity.host || '0.0.0.0'
  const loopbackOnly =
    bindHost === '127.0.0.1' || bindHost === 'localhost' || bindHost === '::1'
  // Loopback binding closes both LAN and Tailscale interfaces on purpose:
  // never offer an unreachable LAN/Tailscale URL in the QR/wizard.
  const { lanUrls: detectedLan, tailscaleUrls: detectedTailscale } =
    detectLocalAddresses(mobilePort)
  const lanUrls = loopbackOnly ? [] : detectedLan
  const tailscaleUrls = loopbackOnly ? [] : detectedTailscale

  const hasLiveTunnel = Boolean(readDaemonTunnelUrl(tunnelUrlFile))
  const hasPairedDevices = (identity.trustedDevices?.length ?? 0) > 0
  const preserveActiveTunnel =
    identity.tunnel !== false && (hasLiveTunnel || hasPairedDevices)
  const defaultMode =
    loopbackOnly || preserveActiveTunnel ? 'tunnel' : undefined

  // Interactive wizard (TTY only): pick the profile and the connection method
  // before spawning the daemon so its tunnel policy matches the user's choice.
  const profiles = listProfiles()
  const wizard = await runWizard({
    profiles,
    lanUrl: lanUrls[0] || null,
    tailscaleUrl: tailscaleUrls[0] || null,
    defaultMode,
    flags: {
      profile: explicitProfile || null,
      mode: wantTunnel
        ? 'tunnel'
        : wantTailscaleOnly
          ? 'tailscale'
          : wantLocal
            ? 'lan'
            : null,
    },
  })
  if (wizard.profile !== 'default' && !profiles.includes(wizard.profile)) {
    console.error(
      `Unknown profile: ${wizard.profile}. Create it first, then re-run pairing.`,
    )
    process.exit(1)
  }
  const profile = wizard.profile
  const desiredTunnel = wizard.mode === 'tunnel'
  const modeChosenExplicitly =
    wantTunnel || wantLocal || wantTailscaleOnly || Boolean(process.stdin.isTTY)
  // Never persist tunnel=false from an implicit non-TTY fallback, into a
  // loopback-only host (where neither LAN nor Tailscale can reach 127.0.0.1),
  // or when pairing a second local device on an already tunnel-active host.
  const canPersistTunnel =
    desiredTunnel ||
    (modeChosenExplicitly && !loopbackOnly && !preserveActiveTunnel)
  if (canPersistTunnel) {
    withStateLock(statePath, () => {
      const cur = normalizeState(readStateFile(statePath) ?? undefined)
      if (cur.tunnel !== desiredTunnel) {
        writeStateFile(statePath, { ...cur, tunnel: desiredTunnel })
      }
    })
  }

  const wantsDaemonTunnel =
    process.env.HERMES_MOBILE_TUNNEL !== undefined
      ? process.env.HERMES_MOBILE_TUNNEL === '1'
      : canPersistTunnel
        ? desiredTunnel
        : identity.tunnel !== false

  const probeGatekeeperServerFp = port =>
    new Promise(resolve => {
      const req = http.get(
        { hostname: '127.0.0.1', port, path: '/api/gateway-status', timeout: 1500 },
        res => {
          const chunks = []
          let total = 0
          res.on('data', c => {
            if (total >= 16384) return
            const buf = Buffer.isBuffer(c) ? c : Buffer.from(c)
            chunks.push(buf.subarray(0, 16384 - total))
            total += buf.length
          })
          res.on('end', () => {
            if (res.statusCode !== 200) {
              resolve(null)
              return
            }
            try {
              const parsed = JSON.parse(Buffer.concat(chunks, total).toString('utf8'))
              resolve(typeof parsed?.serverFp === 'string' ? parsed.serverFp : null)
            } catch {
              resolve(null)
            }
          })
        },
      )
      req.on('error', () => resolve(null))
      req.on('timeout', () => {
        req.destroy()
        resolve(null)
      })
    })

  if (!(await isTcpListening(mobilePort)) && (await isPortFree(mobilePort, bindHost))) {
    const daemonChild = spawn(process.execPath, [process.argv[1], '--daemon'], {
      detached: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        HERMES_MOBILE_PORT: String(mobilePort),
        HERMES_MOBILE_TUNNEL: wantsDaemonTunnel ? '1' : '0',
      },
    })
    daemonChild.unref()
    spawnedDaemon = true
  }

  if (!(await waitForPort(mobilePort, GATEKEEPER_READY_TIMEOUT_MS))) {
    console.error(
      [
        '',
        `Error: gatekeeper did not start on port ${mobilePort}.`,
        spawnedDaemon
          ? 'Check `hermes mobile status` and retry.'
          : 'Another process may hold the port; check `hermes mobile status` and retry.',
        '',
      ].join('\n'),
    )
    process.exit(1)
  }

  const e2eKeys = loadOrCreateE2EKeys(statePath)
  const expectedServerFp = e2eKeys.fingerprint
  const runningServerFp = await probeGatekeeperServerFp(mobilePort)
  if (runningServerFp !== expectedServerFp) {
    console.error(
      [
        '',
        `Error: port ${mobilePort} is already in use by another process or user.`,
        'Set HERMES_MOBILE_PORT to a free port or stop the conflicting process.',
        '',
      ].join('\n'),
    )
    process.exit(1)
  }

  const { secret: claimSecret } = issuePendingClaim({ statePath, profile })

  let tunnelInfo = null
  if (wizard.mode === 'tunnel') {
    // Prefer the daemon's long-lived tunnel: a URL owned by this foreground
    // process dies the moment the terminal closes, which strands the phone.
    // Wait briefly if we just spawned the daemon with tunnel enabled.
    let daemonUrl = readDaemonTunnelUrl(tunnelUrlFile)
    if (!daemonUrl && spawnedDaemon && wantsDaemonTunnel) {
      const deadline = Date.now() + 12_000
      while (!daemonUrl && Date.now() < deadline) {
        await sleep(350)
        daemonUrl = readDaemonTunnelUrl(tunnelUrlFile)
      }
    }
    if (daemonUrl) {
      tunnelInfo = { url: daemonUrl }
    } else {
      tunnelInfo = await tryStartCloudflaredTunnel(mobilePort)
      if (!tunnelInfo) {
        console.error(
          'Cloudflare tunnel could not be verified; the QR uses the LAN address instead. Re-run to retry the tunnel.',
        )
      } else if (!spawnedDaemon) {
        console.error(
          'Note: the background gatekeeper is running without a tunnel. Run `hermes mobile restart` after scanning so the tunnel stays up.',
        )
      }
    }
  } else if (!spawnedDaemon && canPersistTunnel && readDaemonTunnelUrl(tunnelUrlFile)) {
    console.error(
      'Note: the background gatekeeper still has a tunnel open. Run `hermes mobile restart` to close it.',
    )
  }

  const primaryUrl =
    wizard.mode === 'tailscale'
      ? tailscaleUrls[0] || lanUrls[0] || `http://127.0.0.1:${mobilePort}`
      : lanUrls[0] || tailscaleUrls[0] || `http://127.0.0.1:${mobilePort}`
  const effectiveUrl = tunnelInfo?.url || primaryUrl
  const baseLink = `hermes://connect?url=${encodeURIComponent(effectiveUrl)}&claim=${encodeURIComponent(claimSecret)}&pk=${encodeURIComponent(e2eKeys.publicKeyB64)}`
  const deepLink =
    profile !== 'default'
      ? `${baseLink}&profile=${encodeURIComponent(profile)}`
      : baseLink

  console.log('\nHermes Connect Pairing')
  console.log(`  host id:     ${identity.deviceId}`)
  if (profile !== 'default') {
    console.log(`  profile:     ${profile}`)
  }
  console.log(
    `  forwarder:   ${bindHost}:${mobilePort} -> 127.0.0.1:${gate.port} (${gate.mode})`,
  )
  if (lanUrls.length > 0) {
    console.log(`  lan:         ${lanUrls.join(', ')}`)
  }
  if (tailscaleUrls.length > 0) {
    console.log(`  tailscale:   ${tailscaleUrls.join(', ')}`)
  }
  if (tunnelInfo?.url) {
    console.log(`  tunnel:      ${tunnelInfo.url}`)
  }
  console.log('\nScan this one-time QR code in Hermes Connect:\n')
  console.log(renderTerminalQr(deepLink))
  console.log(`\nPairing URI:\n  ${deepLink}\n`)
  console.log('Waiting for device scan (expires after first use)...')

  process.on('uncaughtException', err => {
    console.error('Pairing error:', err?.message || err)
    pairingShutdown(1)
  })

  const pollTimer = setInterval(() => {
    let pending = null
    try {
      pending = readStateFile(statePath)?.pendingClaim ?? null
    } catch {
      return
    }
    if (pending?.consumed && pending?.claimedDeviceId) {
      console.log(
        `\nPaired device ${pending.claimedDeviceId}. One-time claim consumed.\n`,
      )
      clearInterval(pollTimer)
      if (tunnelInfo?.child) {
        console.log('Closing the pairing tunnel: the background daemon keeps serving.\n')
      }
      pairingShutdown(0)
    } else if (pending?.consumed) {
      clearInterval(pollTimer)
      console.error('\nPairing claim burned after too many failed attempts. Re-run: hermes mobile\n')
      pairingShutdown(1)
    } else if (
      !pending ||
      (typeof pending.expiresAt === 'number' && pending.expiresAt < Date.now())
    ) {
      clearInterval(pollTimer)
      console.log('\nPairing claim expired. Re-run: hermes mobile\n')
      pairingShutdown(1)
    }
  }, 300)
}

const isMainModule =
  import.meta.main ??
  (Boolean(process.argv[1]) &&
    path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))

if (isMainModule) {
  await (isDaemon ? runDaemon() : runPairing())
}
