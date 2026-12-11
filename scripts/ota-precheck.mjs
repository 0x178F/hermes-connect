#!/usr/bin/env bun
// OTA precheck: verifies native runtime-pin fingerprint and blocks dirty trees
// unless HERMES_OTA_FORCE=1 (or `bun run update:ota:force`) is set.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import process from 'node:process'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const MOBILE_DIR = resolve(REPO_ROOT, 'mobile')
const FORCE = process.env.HERMES_OTA_FORCE === '1'

function collectWatchSources(watchDir, currentDir = watchDir, out = []) {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === '.build') continue
      collectWatchSources(watchDir, resolve(currentDir, entry.name), out)
    } else if (entry.isFile()) {
      if (entry.name.endsWith('.swift') || entry.name === 'Package.swift') {
        const fullPath = resolve(currentDir, entry.name)
        const relPath = relative(watchDir, fullPath).split('\\').join('/')
        out.push({ relPath, fullPath })
      }
    }
  }
  return out
}

export function computeRuntimePinDigest(mobileDir = MOBILE_DIR) {
  const lockBytes = readFileSync(resolve(mobileDir, 'bun.lock'))
  const appJsonBytes = readFileSync(resolve(mobileDir, 'app.json'))
  const hash = createHash('sha256')
  hash.update(lockBytes)
  hash.update('\0')
  hash.update(appJsonBytes)
  const pluginsDir = resolve(mobileDir, 'config-plugins')
  if (existsSync(pluginsDir)) {
    const entries = readdirSync(pluginsDir)
      .filter((name) => name.endsWith('.js') || name.endsWith('.ts'))
      .sort()
    for (const name of entries) {
      hash.update('\0')
      hash.update(name)
      hash.update('\0')
      hash.update(readFileSync(resolve(pluginsDir, name)))
    }
  }
  const watchDir = resolve(mobileDir, 'watch')
  if (existsSync(watchDir)) {
    const watchFiles = collectWatchSources(watchDir).sort((a, b) =>
      a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0,
    )
    for (const file of watchFiles) {
      hash.update('\0')
      hash.update(`watch/${file.relPath}`)
      hash.update('\0')
      hash.update(readFileSync(file.fullPath))
    }
  }
  return `sha256:${hash.digest('hex')}`
}

function checkRuntimePin() {
  const pinPath = resolve(MOBILE_DIR, '.runtime-pin')
  if (!existsSync(pinPath)) {
    console.error('ota-precheck: mobile/.runtime-pin missing; refusing OTA without runtime pin')
    process.exit(1)
  }
  const pin = readFileSync(pinPath, 'utf8').trim()
  if (!pin || !pin.startsWith('sha256:')) {
    console.error(
      'ota-precheck: mobile/.runtime-pin must contain a sha256:... digest; refusing OTA',
    )
    process.exit(1)
  }

  const actual = computeRuntimePinDigest(MOBILE_DIR)
  if (actual !== pin) {
    console.error(
      'ota-precheck: bun.lock, app.json, config-plugins, or watch sources changed since runtime pin; native build and runtimeVersion bump required',
    )
    process.exit(1)
  }
}

const invokedDirectly =
  import.meta.main ??
  (process.argv[1] ? resolve(process.argv[1]) === fileURLToPath(import.meta.url) : false)

if (invokedDirectly) {
  if (process.argv.includes('--print-pin')) {
    console.log(computeRuntimePinDigest(MOBILE_DIR))
    process.exit(0)
  }
  checkRuntimePin()

  const git = spawnSync('git', ['status', '--porcelain'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  })

  if (git.error) {
    console.error(`ota-precheck: git unavailable (${git.error.message})`)
    process.exit(1)
  }
  if (git.status !== 0) {
    console.error(
      `ota-precheck: git status failed (exit ${git.status})${git.stderr ? `: ${git.stderr.trim()}` : ''}`,
    )
    process.exit(1)
  }

  const dirty = git.stdout.split('\n').filter(Boolean)

  if (dirty.length === 0) {
    console.log('ota-precheck: working tree clean and runtime pin verified')
    process.exit(0)
  }

  console.error(`ota-precheck: working tree has ${dirty.length} uncommitted change(s):`)
  for (const line of dirty) {
    console.error(`  ${line}`)
  }

  if (FORCE) {
    console.error('ota-precheck: HERMES_OTA_FORCE=1 set, proceeding')
    process.exit(0)
  }

  console.error(
    'ota-precheck: uncommitted changes blocked; set HERMES_OTA_FORCE=1 or run bun run update:ota:force to override',
  )
  process.exit(1)
}
