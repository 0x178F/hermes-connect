import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { computeRuntimePinDigest } from '../../scripts/ota-precheck.mjs'

describe('ota-precheck runtime pin digest', () => {
  it('changes when bun.lock, app.json, config-plugins, or watch Swift sources change, and ignores watch/.build', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-ota-pin-'))
    try {
      fs.mkdirSync(path.join(dir, 'config-plugins'), { recursive: true })
      fs.mkdirSync(path.join(dir, 'watch', 'HermesWatchCore', 'Sources'), {
        recursive: true,
      })
      fs.mkdirSync(path.join(dir, 'watch', 'HermesWatchCore', '.build'), {
        recursive: true,
      })
      fs.writeFileSync(path.join(dir, 'bun.lock'), 'lock-v1\n')
      fs.writeFileSync(path.join(dir, 'app.json'), '{"runtimeVersion":"v1"}\n')
      fs.writeFileSync(
        path.join(dir, 'config-plugins', 'withA.js'),
        'module.exports = x => x\n',
      )
      fs.writeFileSync(
        path.join(dir, 'watch', 'HermesWatchCore', 'Sources', 'Core.swift'),
        'public let version = 1\n',
      )
      fs.writeFileSync(
        path.join(dir, 'watch', 'HermesWatchCore', '.build', 'artifact.swift'),
        'let ignored = 1\n',
      )

      const base = computeRuntimePinDigest(dir)
      expect(base).toMatch(/^sha256:[0-9a-f]{64}$/)
      expect(computeRuntimePinDigest(dir)).toBe(base)

      // Build artifacts under watch/**/.build do not affect the digest.
      fs.writeFileSync(
        path.join(dir, 'watch', 'HermesWatchCore', '.build', 'artifact.swift'),
        'let ignored = 2\n',
      )
      expect(computeRuntimePinDigest(dir)).toBe(base)

      fs.writeFileSync(
        path.join(dir, 'watch', 'HermesWatchCore', 'Sources', 'Core.swift'),
        'public let version = 2\n',
      )
      const afterWatch = computeRuntimePinDigest(dir)
      expect(afterWatch).not.toBe(base)

      fs.writeFileSync(
        path.join(dir, 'config-plugins', 'withA.js'),
        'module.exports = x => ({ ...x })\n',
      )
      const afterPlugin = computeRuntimePinDigest(dir)
      expect(afterPlugin).not.toBe(afterWatch)

      fs.writeFileSync(path.join(dir, 'app.json'), '{"runtimeVersion":"v2"}\n')
      const afterAppJson = computeRuntimePinDigest(dir)
      expect(afterAppJson).not.toBe(afterPlugin)

      fs.writeFileSync(path.join(dir, 'bun.lock'), 'lock-v2\n')
      expect(computeRuntimePinDigest(dir)).not.toBe(afterAppJson)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
