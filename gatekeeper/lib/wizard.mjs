// Interactive pairing wizard: profile + connection-method selection.
// Flags and daemon mode bypass it entirely; non-TTY stdin falls back to
// defaults so scripts and background runs never block on a prompt.

import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'

import { PROFILE_ID_RE } from './constants.mjs'
import { resolveHermesHome } from './state.mjs'

export const DEFAULT_PROFILE = 'default'

/**
 * All selectable profiles: the implicit "default" home plus every directory
 * under ~/.hermes/profiles. Unknown/hidden entries are skipped.
 */
export function listProfiles(hermesHome) {
  const resolved = path.resolve(hermesHome || resolveHermesHome())
  const profilesDir =
    path.basename(path.dirname(resolved)) === 'profiles'
      ? path.dirname(resolved)
      : path.join(resolved, 'profiles')
  const names = [DEFAULT_PROFILE]
  try {
    for (const entry of fs.readdirSync(profilesDir, { withFileTypes: true })) {
      if (
        entry.isDirectory() &&
        !entry.name.startsWith('.') &&
        entry.name !== DEFAULT_PROFILE &&
        PROFILE_ID_RE.test(entry.name)
      ) {
        names.push(entry.name)
      }
    }
  } catch {
    // no profiles directory: only "default" exists
  }
  return names
}

/**
 * Numbered single-choice prompt. Returns the selected index.
 * Empty input accepts the default; invalid input re-asks; non-TTY stdin
 * returns defaultIndex without printing anything.
 */
export async function promptSelect({ title, items, defaultIndex = 0 }) {
  if (!process.stdin.isTTY) return defaultIndex
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  // Bun (<= 1.4.4) resolves the promise form of rl.question() with undefined;
  // wrap the callback form instead.
  const ask = prompt => new Promise(resolve => rl.question(prompt, resolve))
  try {
    console.log(title)
    items.forEach((label, i) => {
      console.log(`  ${i + 1}) ${label}`)
    })
    for (;;) {
      const answer = ((await ask(`Selection [1-${items.length}]: `)) ?? '').trim()
      if (answer === '') return defaultIndex
      const n = Number(answer)
      if (Number.isInteger(n) && n >= 1 && n <= items.length) return n - 1
      console.log('Invalid selection.')
    }
  } finally {
    rl.close()
  }
}

/**
 * Resolves the wizard choices. Anything already fixed by flags/env skips the
 * corresponding question. Returns { profile, mode } where mode is
 * 'lan' | 'tailscale' | 'tunnel'.
 */
export async function runWizard({
  profiles,
  lanUrl,
  tailscaleUrl,
  flags = {},
  defaultMode = null,
}) {
  const result = { profile: flags.profile || null, mode: flags.mode || null }
  const interactive = process.stdin.isTTY

  if (!result.profile && interactive && profiles.length > 1) {
    const idx = await promptSelect({
      title: 'Profile',
      items: profiles,
      defaultIndex: 0,
    })
    result.profile = profiles[idx]
  }
  if (!result.profile) result.profile = profiles[0] || DEFAULT_PROFILE

  const modeOrder = ['lan', 'tailscale', 'tunnel']
  let fallbackMode = 'tunnel'
  if (defaultMode === 'tunnel') {
    fallbackMode = 'tunnel'
  } else if (defaultMode === 'tailscale' && tailscaleUrl) {
    fallbackMode = 'tailscale'
  } else if (defaultMode === 'lan' && lanUrl) {
    fallbackMode = 'lan'
  } else if (lanUrl) {
    fallbackMode = 'lan'
  } else if (tailscaleUrl) {
    fallbackMode = 'tailscale'
  }

  if (!result.mode && interactive) {
    const items = [
      `Local Wi-Fi    ${lanUrl || 'address not detected'}`,
      `Tailscale      ${tailscaleUrl || 'not detected'}`,
      'Tunnel         Cloudflare (remote, no Tailscale needed)',
    ]
    const idx = await promptSelect({
      title: 'Connection',
      items,
      defaultIndex: modeOrder.indexOf(fallbackMode),
    })
    result.mode = modeOrder[idx]
  }
  if (!result.mode) result.mode = fallbackMode

  return result
}
