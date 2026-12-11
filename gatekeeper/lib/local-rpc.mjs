import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { EXPO_PUSH_TOKEN_RE } from './constants.mjs'
import { prunePrefixedFiles, resolvePreviewFile } from './media-staging.mjs'
import { persistPushRegistration, removePushRegistration } from './push.mjs'
import { rendezvousInfoPayload } from './rendezvous.mjs'
import { resolveProfileHome } from './state.mjs'

const MAX_PREVIEW_BYTES = 8 * 1024 * 1024
const MAX_ATTACH_DIR_BYTES = 256 * 1024 * 1024
const MAX_ATTACH_AGE_MS = 24 * 60 * 60 * 1000

export function stageLocalFileAttachment({
  dataUrl,
  name,
  statePath = null,
  profile = 'default',
  hermesHome = null,
  maxBytes = MAX_PREVIEW_BYTES,
  maxDirBytes = MAX_ATTACH_DIR_BYTES,
  maxAgeMs = MAX_ATTACH_AGE_MS,
}) {
  const match = /^data:([^,]*);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl ?? ''))
  if (!match) {
    throw new Error('data_url required')
  }
  const bytes = Buffer.from(match[2].replace(/\s+/g, ''), 'base64')
  if (bytes.length === 0 || bytes.length > maxBytes) {
    throw new Error('attachment size out of bounds')
  }
  if (bytes.length > maxDirBytes) {
    throw new Error('attachment storage quota exceeded')
  }
  const prof = resolveProfileHome({ statePath, profile, hermesHome })
  if (!prof) {
    throw new Error('invalid profile')
  }
  const attachDir = path.join(prof.dir, 'attachments')
  fs.mkdirSync(attachDir, { recursive: true, mode: 0o700 })
  if (fs.lstatSync(attachDir).isSymbolicLink()) {
    throw new Error('attachments directory must not be a symlink')
  }
  if (!prunePrefixedFiles(attachDir, 'upload-', bytes.length, maxDirBytes, maxAgeMs)) {
    throw new Error('attachment storage quota exceeded')
  }

  const baseName = path.basename(String(name || 'attachment').trim() || 'attachment')
  const safeName = baseName.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'attachment'
  const nonce = crypto.randomBytes(4).toString('hex')
  const destPath = path.join(attachDir, `upload-${Date.now()}-${nonce}-${safeName}`)
  fs.writeFileSync(destPath, bytes, { mode: 0o600, flag: 'wx' })
  const refText = `@file:${/\s/.test(destPath) ? JSON.stringify(destPath) : destPath}`
  return {
    attached: true,
    name: safeName,
    path: destPath,
    ref_path: destPath,
    ref_text: refText,
    uploaded: true,
  }
}

/**
 * Handles JSON-RPC methods consumed directly at the gatekeeper instead of
 * forwarding them upstream (`rendezvous.info`, `push.register`,
 * `push.unregister`, `preview.fetch`, and canonical-leg `file.attach`).
 * Returns `false` when consumed.
 */
export function createLocalRpcHandler({
  statePath,
  getContext,
  sendControl,
}) {
  return frame => {
    const { authOk, authedDevice, upstreamLeg } = getContext()
    if (!authOk || !authedDevice || !frame) return undefined

    const isGatekeeperOnly =
      frame.method === 'rendezvous.info' ||
      frame.method === 'push.register' ||
      frame.method === 'push.unregister' ||
      frame.method === 'preview.fetch' ||
      (frame.method === 'file.attach' && Boolean(upstreamLeg) && upstreamLeg !== 'serve')
    if (frame.id === undefined) {
      // Never forward notification-form gatekeeper RPCs (e.g. push.register
      // carrying pushKey/pushToken) upstream.
      return isGatekeeperOnly ? false : undefined
    }

    if (frame.method === 'rendezvous.info') {
      sendControl({
        jsonrpc: '2.0',
        id: frame.id,
        result: rendezvousInfoPayload(statePath),
      })
      return false
    }

    if (frame.method === 'push.register') {
      const pushToken = String(frame.params?.pushToken ?? '').trim()
      if (EXPO_PUSH_TOKEN_RE.test(pushToken)) {
        try {
          const ok = persistPushRegistration({
            statePath,
            pushToken,
            deviceId: authedDevice.deviceId,
            profile: authedDevice.profile,
            locale: frame.params?.locale,
            ...(typeof frame.params?.pushKey === 'string'
              ? { pushKey: frame.params.pushKey }
              : {}),
          })
          if (ok) {
            sendControl({ jsonrpc: '2.0', id: frame.id, result: { ok: true } })
          } else {
            sendControl({
              jsonrpc: '2.0',
              id: frame.id,
              error: { code: -32001, message: 'device not trusted' },
            })
          }
        } catch {
          sendControl({
            jsonrpc: '2.0',
            id: frame.id,
            error: { code: -32000, message: 'register failed' },
          })
        }
      } else {
        sendControl({
          jsonrpc: '2.0',
          id: frame.id,
          error: { code: -32602, message: 'invalid push token' },
        })
      }
      return false
    }

    if (frame.method === 'push.unregister') {
      try {
        const pushToken =
          typeof frame.params?.pushToken === 'string' ? frame.params.pushToken : undefined
        const removed = removePushRegistration({
          statePath,
          deviceId: authedDevice.deviceId,
          profile: authedDevice.profile,
          pushToken,
        })
        sendControl({ jsonrpc: '2.0', id: frame.id, result: { ok: true, removed } })
      } catch {
        sendControl({
          jsonrpc: '2.0',
          id: frame.id,
          error: { code: -32000, message: 'unregister failed' },
        })
      }
      return false
    }

    if (frame.method === 'preview.fetch') {
      const rawName = String(frame.params?.fileName ?? '').trim()
      const resolved = resolvePreviewFile(rawName, {
        maxBytes: MAX_PREVIEW_BYTES,
        statePath,
        profile: authedDevice.profile || 'default',
      })
      if (!resolved || resolved.fileName !== rawName || !resolved.path) {
        sendControl({
          jsonrpc: '2.0',
          id: frame.id,
          result: { ok: false, error: 'not_found' },
        })
        return false
      }
      let fd = null
      try {
        const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)
        fd = fs.openSync(resolved.path, flags)
        const st = fs.fstatSync(fd)
        if (!st.isFile() || st.size > MAX_PREVIEW_BYTES) {
          sendControl({
            jsonrpc: '2.0',
            id: frame.id,
            result: { ok: false, error: 'not_found' },
          })
          return false
        }
        const bytes = fs.readFileSync(fd)
        sendControl({
          jsonrpc: '2.0',
          id: frame.id,
          result: {
            ok: true,
            mime: resolved.mime,
            dataB64: bytes.toString('base64url'),
          },
        })
      } catch {
        sendControl({
          jsonrpc: '2.0',
          id: frame.id,
          result: { ok: false, error: 'read_failed' },
        })
      } finally {
        if (fd !== null) {
          try { fs.closeSync(fd) } catch {}
        }
      }
      return false
    }

    if (frame.method === 'file.attach' && upstreamLeg && upstreamLeg !== 'serve') {
      try {
        const result = stageLocalFileAttachment({
          dataUrl: frame.params?.data_url,
          name: frame.params?.name,
          statePath,
          profile: authedDevice.profile,
        })
        sendControl({ jsonrpc: '2.0', id: frame.id, result })
      } catch (err) {
        sendControl({
          jsonrpc: '2.0',
          id: frame.id,
          error: {
            code: 5028,
            message: err instanceof Error ? err.message : 'file attach failed',
          },
        })
      }
      return false
    }

    return undefined
  }
}
