import { createHash, hkdfSync, timingSafeEqual } from 'node:crypto'

import {
  deriveSessionKey,
  exportPublicKeyRaw,
  fingerprint,
  generateDeviceKeyPair,
  openAeadBox,
  openFrame,
  sealAeadBox,
  sealFrame,
} from '../lib/e2e-primitives.mjs'

const PROTOCOL_VERSION = 2
const CLAIM_SALT_C2S = Buffer.from('hermes-claim-v2:c2s')
const CLAIM_SALT_S2C = Buffer.from('hermes-claim-v2:s2c')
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

export function createSealedClaimClient(serverStaticPublicRaw) {
  const eph = generateDeviceKeyPair()
  const ephPubRaw = exportPublicKeyRaw(eph.publicKey)
  const keyC2S = deriveSessionKey(eph.privateKey, serverStaticPublicRaw, CLAIM_SALT_C2S)
  const keyS2C = deriveSessionKey(eph.privateKey, serverStaticPublicRaw, CLAIM_SALT_S2C)
  return {
    sealRequest(payload) {
      const pt = Buffer.from(JSON.stringify(payload), 'utf8')
      return {
        v: 2,
        eph: ephPubRaw.toString('base64url'),
        ct: sealAeadBox(keyC2S, pt).toString('base64url'),
      }
    },
    openResponse(envelope) {
      if (!envelope || envelope.v !== 2 || typeof envelope.ct !== 'string') {
        throw new Error('bad sealed claim response')
      }
      const pt = openAeadBox(keyS2C, Buffer.from(envelope.ct, 'base64url'))
      return JSON.parse(pt.toString('utf8'))
    },
  }
}

export function createE2EClient(serverStaticPublicRaw) {
  const eph = generateDeviceKeyPair()
  const ephRaw = exportPublicKeyRaw(eph.publicKey)
  let state = null

  return {
    hello: () => ({
      type: 'e2e.hello',
      v: PROTOCOL_VERSION,
      eph: b64(ephRaw),
    }),

    complete(frame) {
      if (!frame || frame.type !== 'e2e.ready' || frame.v !== PROTOCOL_VERSION) {
        throw new Error('bad ready frame')
      }
      const serverEphRaw = unb64(frame.eph)
      if (serverEphRaw.length !== 32) throw new Error('bad server key')
      const prefixC2S = unb64(frame.npx)
      const prefixS2C = unb64(frame.npx2)
      if (prefixC2S.length !== 4 || prefixS2C.length !== 4) {
        throw new Error('bad nonce prefix')
      }
      const expectedSid = createHash('sha256')
        .update(SID_DOMAIN)
        .update(ephRaw)
        .update(serverEphRaw)
        .update(prefixC2S)
        .update(prefixS2C)
        .digest('hex')
        .slice(0, 32)
      const gotSid = String(frame.sid ?? '')
      if (
        gotSid.length !== expectedSid.length ||
        !timingSafeEqual(Buffer.from(gotSid), Buffer.from(expectedSid))
      ) {
        throw new Error('handshake transcript mismatch')
      }
      const transcriptHash = createHash('sha256')
        .update(TRANSCRIPT_DOMAIN)
        .update(serverStaticPublicRaw)
        .update(ephRaw)
        .update(serverEphRaw)
        .update(prefixC2S)
        .update(prefixS2C)
        .digest()
      const sharedStatic = deriveSessionKey(
        eph.privateKey,
        serverStaticPublicRaw,
        STATIC_SALT,
      )
      const sharedEph = deriveSessionKey(eph.privateKey, serverEphRaw, EPH_SALT)
      const ikm = Buffer.concat([sharedStatic, sharedEph])
      const keyC2S = Buffer.from(hkdfSync('sha256', ikm, transcriptHash, INFO_C2S, 32))
      const keyS2C = Buffer.from(hkdfSync('sha256', ikm, transcriptHash, INFO_S2C, 32))
      state = {
        keyC2S,
        keyS2C,
        prefixC2S,
        prefixS2C,
        aadC2S: Buffer.concat([DIR_C2S, transcriptHash]),
        aadS2C: Buffer.concat([DIR_S2C, transcriptHash]),
        sendCounter: 0,
        recvCounter: 0,
        sid: expectedSid,
        fingerprint: fingerprint(serverStaticPublicRaw),
      }
      return { sid: state.sid, fingerprint: state.fingerprint }
    },

    seal(obj) {
      if (!state) throw new Error('channel not ready')
      const ct = sealFrame(
        state.keyC2S,
        state.sendCounter,
        Buffer.from(JSON.stringify(obj), 'utf8'),
        state.prefixC2S,
        state.aadC2S,
      )
      state.sendCounter += 1
      return { type: 'e2e.data', sid: state.sid, ct: b64(ct) }
    },

    open(frame) {
      if (!state) throw new Error('channel not ready')
      const plaintext = openFrame(
        state.keyS2C,
        state.recvCounter,
        unb64(frame.ct),
        state.prefixS2C,
        state.aadS2C,
      )
      state.recvCounter += 1
      return JSON.parse(plaintext.toString('utf8'))
    },

    get ready() {
      return Boolean(state)
    },
  }
}
