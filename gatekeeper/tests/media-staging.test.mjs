import { afterEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  createMediaStager,
  resolvePreviewFile,
  rewriteMediaLines,
  stageAssistantMediaPath,
} from '../lib/media-staging.mjs'

const PNG_HEADER = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])

const tempDirs = []
function mkTmp(prefix = 'hermes-media-stage-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const origHermesHome = process.env.HERMES_HOME

afterEach(() => {
  if (origHermesHome === undefined) delete process.env.HERMES_HOME
  else process.env.HERMES_HOME = origHermesHome
  while (tempDirs.length > 0) {
    try {
      fs.rmSync(tempDirs.pop(), { recursive: true, force: true })
    } catch {}
  }
})

describe('media-staging', () => {
  test('stages arbitrary host image for default profile and makes it readable via resolvePreviewFile', () => {
    const hermesHome = mkTmp('hermes-home-')
    const desktopDir = mkTmp('hermes-desktop-')
    const imgPath = path.join(desktopDir, 'preview-sample.png')
    fs.writeFileSync(imgPath, PNG_HEADER)
    process.env.HERMES_HOME = hermesHome

    const stagedName = stageAssistantMediaPath(imgPath, {
      profile: 'default',
      hermesHome,
    })
    expect(stagedName).toMatch(/^media-[0-9a-f]{16}-preview-sample\.png$/)

    const resolved = resolvePreviewFile(stagedName, { profile: 'default' })
    expect(resolved?.path).toBeTruthy()
    expect(resolved?.mime).toBe('image/png')
    expect(fs.readFileSync(resolved.path)).toEqual(PNG_HEADER)

    // Second call is idempotent and returns the same deterministic name
    const second = stageAssistantMediaPath(imgPath, { profile: 'default', hermesHome })
    expect(second).toBe(stagedName)
  })

  test('stages PDF, office documents, archives, audio, and video with clean names', () => {
    const hermesHome = mkTmp('hermes-home-')
    const docsDir = mkTmp('hermes-docs-')
    process.env.HERMES_HOME = hermesHome

    const cases = [
      ['Sample Doc.pdf', '%PDF-1.7\n', 'application/pdf'],
      ['report.docx', 'PK\x03\x04', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
      ['bundle.zip', 'PK\x03\x04', 'application/zip'],
      ['voice.mp3', 'ID3\x03', 'audio/mpeg'],
      ['clip.mp4', '\x00\x00\x00\x18ftypmp42', 'video/mp4'],
    ]

    for (const [name, body, expectedMime] of cases) {
      const fullPath = path.join(docsDir, name)
      fs.writeFileSync(fullPath, body)
      const staged = stageAssistantMediaPath(fullPath, { profile: 'default', hermesHome })
      expect(staged).toBeTruthy()
      const resolved = resolvePreviewFile(staged, { profile: 'default' })
      expect(resolved?.path).toBeTruthy()
      expect(resolved?.mime).toBe(expectedMime)
    }
  })

  test('reuses flat files already inside scratch/ without copying', () => {
    const hermesHome = mkTmp('hermes-home-')
    const scratchDir = path.join(hermesHome, 'cache', 'scratch')
    fs.mkdirSync(scratchDir, { recursive: true })
    const scratchImg = path.join(scratchDir, 'direct.png')
    fs.writeFileSync(scratchImg, PNG_HEADER)

    const stagedName = stageAssistantMediaPath(scratchImg, {
      profile: 'default',
      hermesHome,
    })
    expect(stagedName).toBe('direct.png')
  })

  test('stages nested files under scratch subdirectories too', () => {
    const hermesHome = mkTmp('hermes-home-')
    const subDir = path.join(hermesHome, 'cache', 'scratch', 'nested')
    fs.mkdirSync(subDir, { recursive: true })
    const nestedImg = path.join(subDir, 'page-1.png')
    fs.writeFileSync(nestedImg, PNG_HEADER)

    const stagedName = stageAssistantMediaPath(nestedImg, {
      profile: 'default',
      hermesHome,
    })
    expect(stagedName).toMatch(/^media-[0-9a-f]{16}-page-1\.png$/)
  })

  test('rejects symlinks, disallowed extensions, and oversized files', () => {
    const hermesHome = mkTmp('hermes-home-')
    const dir = mkTmp('hermes-sec-')
    const realImg = path.join(dir, 'real.png')
    const linkImg = path.join(dir, 'link.png')
    const secretFile = path.join(dir, 'secret.env')
    const hugeImg = path.join(dir, 'huge.png')
    fs.writeFileSync(realImg, PNG_HEADER)
    fs.symlinkSync(realImg, linkImg)
    fs.writeFileSync(secretFile, 'API_KEY=123')
    fs.writeFileSync(hugeImg, Buffer.alloc(64))

    expect(stageAssistantMediaPath(linkImg, { profile: 'default', hermesHome })).toBeNull()
    expect(stageAssistantMediaPath(secretFile, { profile: 'default', hermesHome })).toBeNull()
    expect(
      stageAssistantMediaPath(hugeImg, { profile: 'default', hermesHome, maxBytes: 32 }),
    ).toBeNull()
  })

  test('confines named profiles to their own profile home', () => {
    const hermesHome = mkTmp('hermes-home-')
    const outsideDir = mkTmp('hermes-outside-')
    const outsideImg = path.join(outsideDir, 'outside.png')
    fs.writeFileSync(outsideImg, PNG_HEADER)

    const profWorkDir = path.join(hermesHome, 'profiles', 'work', 'exports')
    fs.mkdirSync(profWorkDir, { recursive: true })
    const insideImg = path.join(profWorkDir, 'inside.png')
    fs.writeFileSync(insideImg, PNG_HEADER)

    expect(stageAssistantMediaPath(outsideImg, { profile: 'work', hermesHome })).toBeNull()
    expect(stageAssistantMediaPath(insideImg, { profile: 'work', hermesHome })).toMatch(
      /^media-[0-9a-f]{16}-inside\.png$/,
    )
  })

  test('rewrites assistant messages and live events but never user messages', () => {
    const hermesHome = mkTmp('hermes-home-')
    const desktopDir = mkTmp('hermes-desktop-')
    const imgPath = path.join(desktopDir, 'shot.png')
    fs.writeFileSync(imgPath, PNG_HEADER)

    const stager = createMediaStager({
      getProfile: () => 'default',
      hermesHome,
    })

    const resumeResp = stager.rewriteResponse({
      jsonrpc: '2.0',
      id: 7,
      result: {
        messages: [
          { role: 'user', content: `MEDIA:${imgPath}` },
          { role: 'assistant', content: `Here it is:\nMEDIA:${imgPath}\nDone.` },
        ],
      },
    })

    expect(resumeResp.result.messages[0].content).toBe(`MEDIA:${imgPath}`)
    expect(resumeResp.result.messages[1].content).toMatch(
      /^Here it is:\n\/preview\/media-[0-9a-f]{16}-shot\.png\nDone\.$/,
    )

    const turnEvent = stager.rewriteResponse({
      jsonrpc: '2.0',
      method: 'session.event',
      params: {
        type: 'message.complete',
        payload: { text: `MEDIA:${imgPath}` },
      },
    })
    expect(turnEvent.params.payload.text).toMatch(/^\/preview\/media-[0-9a-f]{16}-shot\.png$/)

    // message.delta text must not be mutated so stream offsets stay aligned
    const deltaEvent = stager.rewriteResponse({
      jsonrpc: '2.0',
      method: 'session.event',
      params: {
        type: 'message.delta',
        payload: { text: `MEDIA:${imgPath}`, turn_id: 't1', segment: 0, offset: 0 },
      },
    })
    expect(deltaEvent.params.payload.text).toBe(`MEDIA:${imgPath}`)
  })

  test('leaves lines untouched when file does not exist', () => {
    const hermesHome = mkTmp('hermes-home-')
    const line = 'MEDIA:/nonexistent/path/missing.png'
    expect(rewriteMediaLines(line, { profile: 'default', hermesHome })).toBe(line)
  })

  test('does not double-nest profiles/<name> when HERMES_HOME is already profile-scoped', () => {
    const base = mkTmp('hermes-scoped-')
    const scopedHome = path.join(base, 'profiles', 'work')
    const workDir = path.join(scopedHome, 'docs')
    fs.mkdirSync(workDir, { recursive: true })
    const pdfPath = path.join(workDir, 'plan.pdf')
    fs.writeFileSync(pdfPath, '%PDF-1.7\n')
    process.env.HERMES_HOME = scopedHome

    const staged = stageAssistantMediaPath(pdfPath, { profile: 'work', hermesHome: scopedHome })
    expect(staged).toMatch(/^media-[0-9a-f]{16}-plan\.pdf$/)
    const resolved = resolvePreviewFile(staged, { profile: 'work' })
    expect(resolved?.path).toBeTruthy()
    expect(resolved?.path).not.toContain(path.join('profiles', 'work', 'profiles', 'work'))
  })

  test('blocks default profile from staging files inside other profiles or credentials dirs', () => {
    const hermesHome = mkTmp('hermes-denied-')
    const otherProfileFile = path.join(hermesHome, 'profiles', 'work', 'secret.txt')
    const credFile = path.join(hermesHome, 'credentials', 'notes.txt')
    fs.mkdirSync(path.dirname(otherProfileFile), { recursive: true })
    fs.mkdirSync(path.dirname(credFile), { recursive: true })
    fs.writeFileSync(otherProfileFile, 'work secret')
    fs.writeFileSync(credFile, 'cred secret')

    expect(
      stageAssistantMediaPath(otherProfileFile, { profile: 'default', hermesHome }),
    ).toBeNull()
    expect(
      stageAssistantMediaPath(credFile, { profile: 'default', hermesHome }),
    ).toBeNull()
  })

  test('isolates statePath-scoped staging and ignores non-assistant tool/user live events', () => {
    const isolatedHome = mkTmp('hermes-isolated-')
    const statePath = path.join(isolatedHome, 'mobile-pair.json')
    const desktopDir = mkTmp('hermes-desktop-')
    const imgPath = path.join(desktopDir, 'card.png')
    fs.writeFileSync(imgPath, PNG_HEADER)

    const stager = createMediaStager({
      statePath,
      getProfile: () => 'default',
    })

    const toolEvent = stager.rewriteResponse({
      jsonrpc: '2.0',
      method: 'session.event',
      params: {
        type: 'tool.output',
        payload: { text: `MEDIA:${imgPath}` },
      },
    })
    expect(toolEvent.params.payload.text).toBe(`MEDIA:${imgPath}`)

    const completeEvent = stager.rewriteResponse({
      jsonrpc: '2.0',
      method: 'session.event',
      params: {
        type: 'message.complete',
        payload: { text: `MEDIA:${imgPath}` },
      },
    })
    const stagedName = completeEvent.params.payload.text.replace(/^\/preview\//, '')
    expect(stagedName).toMatch(/^media-[0-9a-f]{16}-card\.png$/)
    const resolved = resolvePreviewFile(stagedName, { statePath, profile: 'default' })
    expect(resolved?.path).toBeTruthy()
    expect(resolved?.path?.startsWith(fs.realpathSync(isolatedHome) + path.sep)).toBe(true)
  })
})
