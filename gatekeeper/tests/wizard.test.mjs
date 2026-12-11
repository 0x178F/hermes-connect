import { afterEach, describe, expect, it } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { listProfiles, promptSelect, runWizard } from '../lib/wizard.mjs'

const tempDirs = []

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-wizard-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true })
  }
})

describe('wizard', () => {
  it('lists default plus every profiles directory entry', () => {
    const dir = makeTempDir()
    fs.mkdirSync(path.join(dir, 'profiles', 'work'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'profiles', '.hidden'), { recursive: true })
    expect(listProfiles(dir)).toEqual(['default', 'work'])
  })

  it('lists only default when no profiles directory exists', () => {
    const dir = makeTempDir()
    expect(listProfiles(dir)).toEqual(['default'])
  })

  it('promptSelect returns the default without prompting on non-TTY stdin', async () => {
    const idx = await promptSelect({ title: 'T', items: ['a', 'b'], defaultIndex: 1 })
    expect(idx).toBe(1)
  })

  it('runWizard skips both questions when flags fix the choices', async () => {
    const result = await runWizard({
      profiles: ['default', 'work'],
      lanUrl: 'http://192.168.1.10:19119',
      tailscaleUrl: 'http://100.64.0.42:19119',
      flags: { profile: 'work', mode: 'tailscale' },
    })
    expect(result).toEqual({ profile: 'work', mode: 'tailscale' })
  })

  it('runWizard falls back to default profile + lan on non-TTY stdin', async () => {
    const result = await runWizard({
      profiles: ['default', 'work'],
      lanUrl: 'http://192.168.1.10:19119',
      tailscaleUrl: null,
      flags: {},
    })
    expect(result).toEqual({ profile: 'default', mode: 'lan' })
  })

  it('runWizard falls back to tunnel when lanUrl and tailscaleUrl are unavailable', async () => {
    const result = await runWizard({
      profiles: ['default'],
      lanUrl: null,
      tailscaleUrl: null,
      flags: {},
    })
    expect(result).toEqual({ profile: 'default', mode: 'tunnel' })
  })

  it('runWizard falls back to tailscale when lanUrl is unavailable and tailscale exists', async () => {
    const result = await runWizard({
      profiles: ['default'],
      lanUrl: null,
      tailscaleUrl: 'http://100.64.0.42:19119',
      flags: {},
    })
    expect(result).toEqual({ profile: 'default', mode: 'tailscale' })
  })

  it('runWizard honors defaultMode=tunnel even when lanUrl is present', async () => {
    const result = await runWizard({
      profiles: ['default'],
      lanUrl: 'http://192.168.1.10:19119',
      tailscaleUrl: null,
      flags: {},
      defaultMode: 'tunnel',
    })
    expect(result).toEqual({ profile: 'default', mode: 'tunnel' })
  })

  it('runWizard ignores unreachable defaultMode=lan when lanUrl is null', async () => {
    const result = await runWizard({
      profiles: ['default'],
      lanUrl: null,
      tailscaleUrl: null,
      flags: {},
      defaultMode: 'lan',
    })
    expect(result).toEqual({ profile: 'default', mode: 'tunnel' })
  })
})
