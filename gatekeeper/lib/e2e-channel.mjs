// E2E channel: JSON-level envelope so the relay only sees opaque blobs.
//
// Handshake (one round trip):
//   C -> S  {type:'e2e.hello', v:2, eph:<b64 32B>}
//   S -> C  {type:'e2e.ready', v:2, sid, eph:<b64 32B>, npx:<b64 4B>, npx2:<b64 4B>}
//   key = HKDF( DH(clientEph, serverStatic) || DH(clientEph, serverEph) )
//
// Each direction derives its own key and nonce prefix: npx/keyC2S for
// client->server, npx2/keyS2C for server->client. AES-GCM is only safe while an
// (key, nonce) pair is never reused, and both peers start their counter at zero.
// Sharing one key across both directions would therefore seal two different
// plaintexts under the same nonce on the very first frame in each direction.

import { createHash, hkdfSync } from 'node:crypto'
import {
  deriveSessionKey,
  exportPublicKeyRaw,
  generateDeviceKeyPair,
  newNoncePrefix,
  openFrame,
  publicKeyRawFromPrivate,
  sealFrame,
} from './e2e-primitives.mjs'

const PROTOCOL_VERSION = 2

const INFO_C2S = Buffer.from('hermes-connect-e2e-channel-v1:c2s')
const INFO_S2C = Buffer.from('hermes-connect-e2e-channel-v1:s2c')
const STATIC_SALT = Buffer.from('static')
const EPH_SALT = Buffer.from('ephemeral')
const SID_DOMAIN = Buffer.from('hermes-e2e-sid-v2')
const TRANSCRIPT_DOMAIN = Buffer.from('hermes-e2e-transcript-v2')
const DIR_C2S = Buffer.from([0x01])
const DIR_S2C = Buffer.from([0x02])

const b64 = buf => Buffer.from(buf).toString('base64url')
const unb64 = s => Buffer.from(String(s), 'base64url')

function computeHandshakeSid(clientEphRaw, serverEphRaw, prefixC2S, prefixS2C) {
  return createHash('sha256')
    .update(SID_DOMAIN)
    .update(clientEphRaw)
    .update(serverEphRaw)
    .update(prefixC2S)
    .update(prefixS2C)
    .digest('hex')
    .slice(0, 32)
}

function computeTranscriptHash(
  serverStaticRaw,
  clientEphRaw,
  serverEphRaw,
  prefixC2S,
  prefixS2C,
) {
  return createHash('sha256')
    .update(TRANSCRIPT_DOMAIN)
    .update(serverStaticRaw)
    .update(clientEphRaw)
    .update(serverEphRaw)
    .update(prefixC2S)
    .update(prefixS2C)
    .digest()
}

function mix(a, b, salt, info) {
  return Buffer.from(
    hkdfSync('sha256', Buffer.concat([a, b]), salt, info, 32),
  )
}

function derivePair(sharedStatic, sharedEph, transcriptHash) {
  return {
    keyC2S: mix(sharedStatic, sharedEph, transcriptHash, INFO_C2S),
    keyS2C: mix(sharedStatic, sharedEph, transcriptHash, INFO_S2C),
  }
}

const MAX_SESSIONS = 128

export function createE2EServer(staticPrivateKey) {
  const serverStaticRaw = publicKeyRawFromPrivate(staticPrivateKey)
  const sessions = new Map()

  return {
    handleHello(frame) {
      if (!frame || frame.type !== 'e2e.hello') return null
      if (frame.v !== PROTOCOL_VERSION) return null
      const clientEphRaw = unb64(frame.eph)
      if (clientEphRaw.length !== 32) return null

      const eph = generateDeviceKeyPair()
      const serverEphRaw = exportPublicKeyRaw(eph.publicKey)
      const prefixC2S = newNoncePrefix()
      const prefixS2C = newNoncePrefix()
      const sid = computeHandshakeSid(
        clientEphRaw,
        serverEphRaw,
        prefixC2S,
        prefixS2C,
      )
      const transcriptHash = computeTranscriptHash(
        serverStaticRaw,
        clientEphRaw,
        serverEphRaw,
        prefixC2S,
        prefixS2C,
      )
      const sharedStatic = deriveSessionKey(
        staticPrivateKey,
        clientEphRaw,
        STATIC_SALT,
      )
      const sharedEph = deriveSessionKey(eph.privateKey, clientEphRaw, EPH_SALT)
      const { keyC2S, keyS2C } = derivePair(
        sharedStatic,
        sharedEph,
        transcriptHash,
      )

      if (sessions.size >= MAX_SESSIONS) {
        const oldest = sessions.keys().next().value
        if (oldest !== undefined) sessions.delete(oldest)
      }

      sessions.set(sid, {
        keyC2S,
        keyS2C,
        prefixC2S,
        prefixS2C,
        aadC2S: Buffer.concat([DIR_C2S, transcriptHash]),
        aadS2C: Buffer.concat([DIR_S2C, transcriptHash]),
        sendCounter: 0,
        recvCounter: 0,
      })

      const reply = {
        type: 'e2e.ready',
        v: PROTOCOL_VERSION,
        sid,
        eph: b64(serverEphRaw),
        npx: b64(prefixC2S),
        npx2: b64(prefixS2C),
      }
      return { sessionId: sid, reply }
    },

    open(sessionId, frame) {
      const s = sessions.get(sessionId)
      if (!s || !frame || frame.type !== 'e2e.data') {
        throw new Error('no session')
      }
      let plaintext
      try {
        plaintext = openFrame(
          s.keyC2S,
          s.recvCounter,
          unb64(frame.ct),
          s.prefixC2S,
          s.aadC2S,
        )
      } catch (err) {
        // Diagnosis detail: counter vs key failure vs payload shape.
        throw new Error(
          `recvCounter=${s.recvCounter} ctLen=${String(frame.ct ?? '').length} cause=${err.message}`,
        )
      }
      s.recvCounter += 1
      return JSON.parse(plaintext.toString('utf8'))
    },

    sealBytes(sessionId, rawBytes) {
      const s = sessions.get(sessionId)
      if (!s) throw new Error('no session')
      const ct = sealFrame(
        s.keyS2C,
        s.sendCounter,
        Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes),
        s.prefixS2C,
        s.aadS2C,
      )
      s.sendCounter += 1
      return { type: 'e2e.data', sid: sessionId, ct: b64(ct) }
    },

    seal(sessionId, obj) {
      return this.sealBytes(sessionId, Buffer.from(JSON.stringify(obj), 'utf8'))
    },

    close(sessionId) {
      sessions.delete(sessionId)
    },
  }
}
