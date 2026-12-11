import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { resolveProfileHome } from './state.mjs'

const PREVIEW_MIME_BY_EXT = new Map([
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['webp', 'image/webp'],
  ['gif', 'image/gif'],
  ['wav', 'audio/wav'],
  ['mp3', 'audio/mpeg'],
  ['m4a', 'audio/mp4'],
  ['ogg', 'audio/ogg'],
  ['mp4', 'video/mp4'],
  ['mov', 'video/quicktime'],
  ['webm', 'video/webm'],
  ['pdf', 'application/pdf'],
  ['doc', 'application/msword'],
  ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['xls', 'application/vnd.ms-excel'],
  ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['ppt', 'application/vnd.ms-powerpoint'],
  ['pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['odt', 'application/vnd.oasis.opendocument.text'],
  ['ods', 'application/vnd.oasis.opendocument.spreadsheet'],
  ['odp', 'application/vnd.oasis.opendocument.presentation'],
  ['rtf', 'application/rtf'],
  ['epub', 'application/epub+zip'],
  ['csv', 'text/csv'],
  ['tsv', 'text/tab-separated-values'],
  ['txt', 'text/plain'],
  ['md', 'text/markdown'],
  ['html', 'text/html'],
  ['htm', 'text/html'],
  ['svg', 'image/svg+xml'],
  ['tex', 'application/x-tex'],
  ['ics', 'text/calendar'],
  ['zip', 'application/zip'],
])

export function resolvePreviewFile(
  rawName,
  { maxBytes, profile = 'default', statePath = null, hermesHome = null } = {},
) {
  let fileName = ''
  try {
    fileName = path.basename(decodeURIComponent(String(rawName ?? '').trim()))
  } catch {
    return null
  }
  if (!fileName) return null
  const ext = fileName.includes('.')
    ? fileName.slice(fileName.lastIndexOf('.') + 1).toLowerCase()
    : ''
  const mime = PREVIEW_MIME_BY_EXT.get(ext)
  if (!mime) return null

  const prof = resolveProfileHome({ statePath, profile, hermesHome })
  if (!prof) return null
  const profileHome = prof.dir
  const previewRoots = [
    path.join(profileHome, 'cache', 'scratch'),
    path.join(profileHome, 'cache', 'mobile-previews'),
  ]
  for (const root of previewRoots) {
    const candidate = path.join(root, fileName)
    try {
      const lst = fs.lstatSync(candidate)
      if (lst.isSymbolicLink() || !lst.isFile()) continue
      const realRoot = fs.realpathSync(root)
      const realCandidate = fs.realpathSync(candidate)
      if (!realCandidate.startsWith(realRoot + path.sep)) continue
      if (maxBytes === undefined || lst.size <= maxBytes) {
        return { path: realCandidate, mime, fileName }
      }
    } catch {}
  }
  return { path: null, mime, fileName }
}

const MAX_STAGED_FILE_BYTES = 8 * 1024 * 1024
const MAX_STAGED_DIR_BYTES = 256 * 1024 * 1024
const MAX_STAGED_AGE_MS = 7 * 24 * 60 * 60 * 1000

const MEDIA_LINE_RE = /^([ \t]*)MEDIA:([^\r\n]+)$/gm
const ALREADY_FLAT_PREVIEW_RE =
  /(?:^|[\\/])cache[\\/](?:scratch|mobile-previews)[\\/]([^\\/\s]+)$/i

export function prunePrefixedFiles(dir, prefix, incomingBytes, maxDirBytes, maxAgeMs) {
  const now = Date.now()
  const staged = []
  let totalBytes = 0
  for (const entry of fs.readdirSync(dir)) {
    if (!entry.startsWith(prefix)) continue
    const fullPath = path.join(dir, entry)
    try {
      const lst = fs.lstatSync(fullPath)
      if (!lst.isFile() || lst.isSymbolicLink()) continue
      if (maxAgeMs > 0 && now - lst.mtimeMs > maxAgeMs) {
        fs.unlinkSync(fullPath)
        continue
      }
      staged.push({ fullPath, mtimeMs: lst.mtimeMs, size: lst.size })
      totalBytes += lst.size
    } catch {}
  }
  staged.sort((a, b) => a.mtimeMs - b.mtimeMs)
  for (const item of staged) {
    if (totalBytes + incomingBytes <= maxDirBytes) break
    try {
      fs.unlinkSync(item.fullPath)
      totalBytes -= item.size
    } catch {}
  }
  return totalBytes + incomingBytes <= maxDirBytes
}

/**
 * Copies a host-local media file referenced by an assistant `MEDIA:<path>` line
 * into `<profileHome>/cache/mobile-previews/` so the mobile client can fetch it
 * over the existing E2E `preview.fetch` RPC without allowing arbitrary host reads.
 */
export function stageAssistantMediaPath(
  rawPath,
  {
    statePath = null,
    profile = 'default',
    hermesHome = null,
    maxBytes = MAX_STAGED_FILE_BYTES,
    maxDirBytes = MAX_STAGED_DIR_BYTES,
    maxAgeMs = MAX_STAGED_AGE_MS,
  } = {},
) {
  const trimmed = String(rawPath ?? '').trim()
  if (!trimmed || trimmed.includes('\0')) return null

  const prof = resolveProfileHome({ statePath, profile, hermesHome })
  if (!prof) return null

  let candidate = trimmed
  if (candidate.startsWith('~/') || candidate.startsWith('~\\')) {
    candidate = path.join(os.homedir(), candidate.slice(2))
  }
  if (!path.isAbsolute(candidate)) return null

  const extIdx = candidate.lastIndexOf('.')
  const ext = extIdx > 0 ? candidate.slice(extIdx + 1).toLowerCase() : ''
  if (!PREVIEW_MIME_BY_EXT.has(ext)) return null

  let lst
  try {
    lst = fs.lstatSync(candidate)
  } catch {
    return null
  }
  if (!lst.isFile() || lst.isSymbolicLink()) return null
  if (lst.size <= 0 || lst.size > maxBytes) return null

  let realSource
  try {
    realSource = fs.realpathSync(candidate)
  } catch {
    return null
  }

  // Named profiles stay confined to their own profile home. The default profile
  // may stage files from the host workspace, but inside the Hermes home only
  // cache/ and attachments/ are allowed (blocking memories, config, backups,
  // credentials, and other profiles), and sensitive host config/system roots
  // are always denied.
  const resolveReal = p => {
    try {
      return fs.realpathSync(p)
    } catch {
      return p
    }
  }
  const isWithin = (target, root) =>
    target === root || target.startsWith(root + path.sep)

  if (prof.profile !== 'default') {
    const realProfDir = resolveReal(prof.dir)
    if (!realSource.startsWith(realProfDir + path.sep)) return null
    const deniedProfileSubdirs = [
      'memories',
      'credentials',
      'backups',
      'cron',
      'logs',
      'plugins',
      'hooks',
      'profiles',
    ].map(sub => resolveReal(path.join(prof.dir, sub)))
    if (deniedProfileSubdirs.some(root => isWithin(realSource, root))) {
      return null
    }
  } else {
    const realBaseDir = resolveReal(prof.baseDir)
    if (isWithin(realSource, realBaseDir)) {
      const allowedHermesSubdirs = [
        resolveReal(path.join(prof.dir, 'cache')),
        resolveReal(path.join(prof.dir, 'attachments')),
      ]
      if (!allowedHermesSubdirs.some(root => isWithin(realSource, root))) {
        return null
      }
    } else {
      const home = os.homedir()
      const deniedRoots = [
        path.join(home, '.ssh'),
        path.join(home, '.gnupg'),
        path.join(home, '.aws'),
        path.join(home, '.config'),
        path.join(home, '.kube'),
        path.join(home, 'Library'),
        '/etc',
        '/private/etc',
      ]
      for (const root of deniedRoots) {
        if (isWithin(realSource, resolveReal(root))) {
          return null
        }
      }
    }
  }

  const previewDir = path.join(prof.dir, 'cache', 'mobile-previews')
  try {
    fs.mkdirSync(previewDir, { recursive: true, mode: 0o700 })
    if (fs.lstatSync(previewDir).isSymbolicLink()) return null
  } catch {
    return null
  }

  // If the file is already a flat entry inside scratch/ or mobile-previews/
  // under this profile, reuse its filename directly.
  const flatMatch = ALREADY_FLAT_PREVIEW_RE.exec(realSource)
  if (flatMatch && flatMatch[1]) {
    const parentReal = path.dirname(realSource)
    const scratchDir = path.join(prof.dir, 'cache', 'scratch')
    const allowedParents = []
    for (const d of [scratchDir, previewDir]) {
      try {
        allowedParents.push(fs.realpathSync(d))
      } catch {}
    }
    if (allowedParents.includes(parentReal)) {
      return flatMatch[1]
    }
  }

  const hash = crypto
    .createHash('sha256')
    .update(`${realSource}:${lst.mtimeMs}:${lst.size}`)
    .digest('hex')
    .slice(0, 16)
  const rawBase = path.basename(realSource, path.extname(realSource))
  const safeStem = rawBase
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[_.-]+|[_.-]+$/g, '')
    .slice(0, 48)
  const stagedName = safeStem ? `media-${hash}-${safeStem}.${ext}` : `media-${hash}.${ext}`
  const destPath = path.join(previewDir, stagedName)

  try {
    const existing = fs.lstatSync(destPath)
    if (existing.isFile() && !existing.isSymbolicLink() && existing.size === lst.size) {
      return stagedName
    }
  } catch {}

  let fd = null
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)
    fd = fs.openSync(realSource, flags)
    const st = fs.fstatSync(fd)
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null
    const bytes = Buffer.alloc(st.size)
    let off = 0
    while (off < st.size) {
      const n = fs.readSync(fd, bytes, off, st.size - off, off)
      if (n <= 0) break
      off += n
    }
    const payload = off === st.size ? bytes : bytes.subarray(0, off)
    if (!prunePrefixedFiles(previewDir, 'media-', payload.length, maxDirBytes, maxAgeMs)) {
      return null
    }
    const tmpPath = `${destPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    fs.writeFileSync(tmpPath, payload, { mode: 0o600, flag: 'wx' })
    fs.renameSync(tmpPath, destPath)
    return stagedName
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {}
    }
  }
}

export function rewriteMediaLines(text, stageOpts) {
  if (typeof text !== 'string' || !text.includes('MEDIA:')) return text
  return text.replace(MEDIA_LINE_RE, (full, indent, rawPath) => {
    const staged = stageAssistantMediaPath(rawPath, stageOpts)
    return staged ? `${indent}/preview/${staged}` : full
  })
}

function rewriteContentField(content, stageOpts) {
  if (typeof content === 'string') {
    return rewriteMediaLines(content, stageOpts)
  }
  if (!Array.isArray(content)) return content
  let changed = false
  const next = content.map(part => {
    if (!part || typeof part !== 'object' || typeof part.text !== 'string') return part
    const updated = rewriteMediaLines(part.text, stageOpts)
    if (updated === part.text) return part
    changed = true
    return { ...part, text: updated }
  })
  return changed ? next : content
}

function rewriteMessageList(list, stageOpts) {
  if (!Array.isArray(list) || list.length === 0) return list
  let changed = false
  const next = list.map(row => {
    if (!row || typeof row !== 'object') return row
    if (row.role !== 'assistant') return row
    let rowChanged = false
    let copy = row
    for (const key of ['content', 'text', 'response']) {
      if (row[key] === undefined) continue
      const updated = rewriteContentField(row[key], stageOpts)
      if (updated !== row[key]) {
        if (!rowChanged) {
          copy = { ...row }
          rowChanged = true
        }
        copy[key] = updated
      }
    }
    if (rowChanged) changed = true
    return copy
  })
  return changed ? next : list
}

const ASSISTANT_OUTPUT_EVENT_TYPES = new Set([
  'message.complete',
  'turn.complete',
  'session.complete',
  'assistant.message',
])

function rewriteContainer(container, stageOpts, { skipDeltaText = false, allowDirectText = true } = {}) {
  if (!container || typeof container !== 'object' || Array.isArray(container)) {
    return container
  }
  let changed = false
  let copy = container

  const roleAllowed = container.role === undefined || container.role === 'assistant'
  if (allowDirectText && roleAllowed) {
    const textFields = skipDeltaText
      ? ['content', 'response']
      : ['content', 'text', 'response', 'delta']
    for (const field of textFields) {
      if (container[field] === undefined) continue
      const updated =
        field === 'content'
          ? rewriteContentField(container[field], stageOpts)
          : typeof container[field] === 'string' && container[field].includes('MEDIA:')
            ? rewriteMediaLines(container[field], stageOpts)
            : container[field]
      if (updated !== container[field]) {
        if (!changed) {
          copy = { ...container }
          changed = true
        }
        copy[field] = updated
      }
    }
  }

  if (container.payload && typeof container.payload === 'object' && !Array.isArray(container.payload)) {
    // Never mutate `message.delta` text length because the client tracks
    // `offset + text.length` across incremental chunks; `message.complete`
    // and transcript fetches carry the full settled text.
    const eventType = typeof container.type === 'string' ? container.type : ''
    const isDeltaEvent = eventType === 'message.delta'
    const allowPayloadDirectText = !eventType || ASSISTANT_OUTPUT_EVENT_TYPES.has(eventType)
    const updatedPayload = rewriteContainer(container.payload, stageOpts, {
      skipDeltaText: isDeltaEvent,
      allowDirectText: allowPayloadDirectText,
    })
    if (updatedPayload !== container.payload) {
      if (!changed) {
        copy = { ...container }
        changed = true
      }
      copy.payload = updatedPayload
    }
  }

  if (container.message && typeof container.message === 'object' && container.message.role === 'assistant') {
    const updatedMsg = rewriteContainer(container.message, stageOpts)
    if (updatedMsg !== container.message) {
      if (!changed) {
        copy = { ...container }
        changed = true
      }
      copy.message = updatedMsg
    }
  }

  for (const listKey of ['messages', 'transcript', 'rows']) {
    if (Array.isArray(container[listKey])) {
      const updatedList = rewriteMessageList(container[listKey], stageOpts)
      if (updatedList !== container[listKey]) {
        if (!changed) {
          copy = { ...container }
          changed = true
        }
        copy[listKey] = updatedList
      }
    }
  }

  return copy
}

export function createMediaStager({
  statePath = null,
  getProfile,
  hermesHome = null,
  maxBytes = MAX_STAGED_FILE_BYTES,
  maxDirBytes = MAX_STAGED_DIR_BYTES,
  maxAgeMs = MAX_STAGED_AGE_MS,
} = {}) {
  return {
    rewriteResponse(obj) {
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj
      const stageOpts = {
        statePath,
        profile: getProfile?.() || 'default',
        hermesHome,
        maxBytes,
        maxDirBytes,
        maxAgeMs,
      }
      let next = obj
      if (obj.result && typeof obj.result === 'object') {
        const updatedResult = rewriteContainer(obj.result, stageOpts)
        if (updatedResult !== obj.result) {
          next = { ...next, result: updatedResult }
        }
      }
      if (obj.params && typeof obj.params === 'object') {
        const paramType = typeof obj.params.type === 'string' ? obj.params.type : ''
        const updatedParams = rewriteContainer(obj.params, stageOpts, {
          skipDeltaText: paramType === 'message.delta',
          allowDirectText: !paramType || ASSISTANT_OUTPUT_EVENT_TYPES.has(paramType),
        })
        if (updatedParams !== obj.params) {
          next = { ...next, params: updatedParams }
        }
      }
      if (obj.payload && typeof obj.payload === 'object' && obj.type !== 'message.delta') {
        const topType = typeof obj.type === 'string' ? obj.type : ''
        const updatedPayload = rewriteContainer(obj.payload, stageOpts, {
          allowDirectText: !topType || ASSISTANT_OUTPUT_EVENT_TYPES.has(topType),
        })
        if (updatedPayload !== obj.payload) {
          next = { ...next, payload: updatedPayload }
        }
      }
      return next
    },
  }
}
