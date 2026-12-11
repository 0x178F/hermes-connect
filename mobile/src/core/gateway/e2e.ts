// Client half of the E2E envelope (mirror of gatekeeper/lib/e2e-channel.mjs;
// see that file for the per-direction key/nonce derivation rationale).

import { gcm } from '@noble/ciphers/aes.js'
import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'

import { b64, unb64 } from '@/core/crypto/b64'

// Frame layout version (separate from the handshake version below).
const ENVELOPE_VERSION = 1
const PROTOCOL_VERSION = 2
const INFO_C2S = new TextEncoder().encode('hermes-connect-e2e-channel-v1:c2s')
const INFO_S2C = new TextEncoder().encode('hermes-connect-e2e-channel-v1:s2c')
const DH_INFO = new TextEncoder().encode('hermes-connect-e2e-v1')
const STATIC_SALT = new TextEncoder().encode('static')
const EPH_SALT = new TextEncoder().encode('ephemeral')
const SID_DOMAIN = new TextEncoder().encode('hermes-e2e-sid-v2')
const TRANSCRIPT_DOMAIN = new TextEncoder().encode('hermes-e2e-transcript-v2')
const DIR_C2S = new Uint8Array([0x01])
const DIR_S2C = new Uint8Array([0x02])
const PREFIX_LEN = 4
const NONCE_LEN = 12
const TAG_LEN = 16
const HEADER_LEN = 1 + NONCE_LEN + TAG_LEN

interface E2EHello {
  type: 'e2e.hello'
  v: number
  eph: string
}

export interface E2EReady {
  type: 'e2e.ready'
  v: number
  sid: string
  eph: string
  npx: string
  npx2: string
}

export interface E2EData {
  type: 'e2e.data'
  sid?: string
  ct: string
}

function concat(...parts: Uint8Array[]): Uint8Array {
  let total = 0
  for (const p of parts) total += p.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.length
  }
  return out
}

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, '0')
  }
  return out
}

export function constantTimeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

export function createEd25519PopSigner(
  popPrivateKey: string,
): (message: string) => Promise<string | null> {
  const privBytes = unb64(popPrivateKey)
  return async (message: string): Promise<string | null> => {
    try {
      return b64(ed25519.sign(new TextEncoder().encode(message), privBytes))
    } catch {
      return null
    }
  }
}

function computeHandshakeSid(
  clientEph: Uint8Array,
  serverEph: Uint8Array,
  prefixC2S: Uint8Array,
  prefixS2C: Uint8Array,
): string {
  return bytesToHex(
    sha256(concat(SID_DOMAIN, clientEph, serverEph, prefixC2S, prefixS2C)),
  ).slice(0, 32)
}

function computeTranscriptHash(
  serverStatic: Uint8Array,
  clientEph: Uint8Array,
  serverEph: Uint8Array,
  prefixC2S: Uint8Array,
  prefixS2C: Uint8Array,
): Uint8Array {
  return sha256(
    concat(
      TRANSCRIPT_DOMAIN,
      serverStatic,
      clientEph,
      serverEph,
      prefixC2S,
      prefixS2C,
    ),
  )
}

function mix(
  a: Uint8Array,
  b: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
): Uint8Array {
  const material = concat(a, b)
  return hkdf(sha256, material, salt, info, 32)
}

function nonceFor(prefix: Uint8Array, counter: number): Uint8Array {
  const nonce = new Uint8Array(NONCE_LEN)
  nonce.set(prefix.subarray(0, PREFIX_LEN), 0)
  const view = new DataView(nonce.buffer)
  view.setBigUint64(PREFIX_LEN, BigInt(counter), false)
  return nonce
}

function sealFrame(
  key: Uint8Array,
  counter: number,
  plaintext: Uint8Array,
  prefix: Uint8Array,
  aad?: Uint8Array,
): Uint8Array {
  if (!Number.isSafeInteger(counter) || counter < 0 || counter > 0xffffffffffff) {
    throw new Error('counter out of range')
  }
  const nonce = nonceFor(prefix, counter)
  const headerAad = aad
    ? concat(new Uint8Array([ENVELOPE_VERSION]), aad)
    : new Uint8Array([ENVELOPE_VERSION])
  const sealed = gcm(key, nonce, headerAad).encrypt(plaintext)
  // noble appends the 16-byte tag to the ciphertext
  const body = sealed.subarray(0, sealed.length - TAG_LEN)
  const tag = sealed.subarray(sealed.length - TAG_LEN)
  return concat(new Uint8Array([ENVELOPE_VERSION]), nonce, tag, body)
}

function openFrame(
  key: Uint8Array,
  counter: number,
  frame: Uint8Array,
  prefix: Uint8Array,
  aad?: Uint8Array,
): Uint8Array {
  if (!Number.isSafeInteger(counter) || counter < 0 || counter > 0xffffffffffff) {
    throw new Error('counter out of range')
  }
  if (frame.length < HEADER_LEN) throw new Error('short frame')
  if (frame[0] !== ENVELOPE_VERSION) throw new Error('bad version')
  const nonce = frame.subarray(1, 1 + NONCE_LEN)
  const expected = nonceFor(prefix, counter)
  let diff = 0
  for (let i = 0; i < NONCE_LEN; i++) {
    diff |= (nonce[i] ?? 0) ^ (expected[i] ?? 0)
  }
  if (diff !== 0) throw new Error('nonce mismatch')
  const tag = frame.subarray(1 + NONCE_LEN, HEADER_LEN)
  const body = frame.subarray(HEADER_LEN)
  const sealed = concat(body, tag)
  const headerAad = aad
    ? concat(new Uint8Array([ENVELOPE_VERSION]), aad)
    : new Uint8Array([ENVELOPE_VERSION])
  return gcm(key, nonce, headerAad).decrypt(sealed)
}

const TEXT_ENCODER = new TextEncoder()
const TEXT_DECODER = new TextDecoder()

export interface E2EClient {
  hello(): E2EHello
  complete(ready: E2EReady): { sid: string; fingerprint: string }
  seal(payload: unknown): E2EData
  sealString(rawJson: string): E2EData
  open<T = unknown>(frame: E2EData): T
  readonly ready: boolean
}

// Hermes (RN) does not expose crypto.getRandomValues; noble's randomSecretKey
// needs it. Install a shim backed by expo-crypto before anything derives keys.
// Sync require (Metro-safe); on node/bun runtimes the global already exists and
// the require is never reached.
function ensureCryptoRandom(): void {
  try {
    const g = globalThis as {
      crypto?: { getRandomValues?: (buf: Uint8Array) => Uint8Array }
    }
    if (typeof g.crypto?.getRandomValues === 'function') return
    const ExpoCrypto = require('expo-crypto')
    if (typeof g.crypto !== 'object' || g.crypto === null) {
      ;(g as { crypto: unknown }).crypto = {}
    }
    ;(g.crypto as { getRandomValues: (buf: Uint8Array) => Uint8Array }).getRandomValues = (
      buf: Uint8Array,
    ): Uint8Array => {
      ExpoCrypto.getRandomValues(buf)
      return buf
    }
  } catch {}
}

export function createE2EClient(
  serverStaticPublicKey: Uint8Array,
): E2EClient {
  ensureCryptoRandom()
  const secret = x25519.utils.randomSecretKey()
  const publicKey = x25519.getPublicKey(secret)
  let state: {
    keyC2S: Uint8Array
    keyS2C: Uint8Array
    prefixC2S: Uint8Array
    prefixS2C: Uint8Array
    aadC2S: Uint8Array
    aadS2C: Uint8Array
    sid: string
    sendCounter: number
    recvCounter: number
    fingerprint: string
  } | null = null

  return {
    hello: () => ({ type: 'e2e.hello', v: PROTOCOL_VERSION, eph: b64(publicKey) }),

    complete(ready) {
      if (!ready || ready.type !== 'e2e.ready' || ready.v !== PROTOCOL_VERSION) {
        throw new Error('bad ready frame')
      }
      const serverEph = unb64(ready.eph)
      if (serverEph.length !== 32) throw new Error('bad server key')
      const prefixC2S = unb64(ready.npx)
      const prefixS2C = unb64(ready.npx2)
      if (prefixC2S.length !== PREFIX_LEN) throw new Error('bad nonce prefix')
      if (prefixS2C.length !== PREFIX_LEN) throw new Error('bad nonce prefix')
      const expectedSid = computeHandshakeSid(
        publicKey,
        serverEph,
        prefixC2S,
        prefixS2C,
      )
      if (!constantTimeEqualStr(String(ready.sid ?? ''), expectedSid)) {
        throw new Error('handshake transcript mismatch')
      }
      const transcriptHash = computeTranscriptHash(
        serverStaticPublicKey,
        publicKey,
        serverEph,
        prefixC2S,
        prefixS2C,
      )
      const sharedStatic = hkdf(
        sha256,
        x25519.getSharedSecret(secret, serverStaticPublicKey),
        STATIC_SALT,
        DH_INFO,
        32,
      )
      const sharedEph = hkdf(
        sha256,
        x25519.getSharedSecret(secret, serverEph),
        EPH_SALT,
        DH_INFO,
        32,
      )
      state = {
        keyC2S: mix(sharedStatic, sharedEph, transcriptHash, INFO_C2S),
        keyS2C: mix(sharedStatic, sharedEph, transcriptHash, INFO_S2C),
        prefixC2S,
        prefixS2C,
        aadC2S: concat(DIR_C2S, transcriptHash),
        aadS2C: concat(DIR_S2C, transcriptHash),
        sid: expectedSid,
        sendCounter: 0,
        recvCounter: 0,
        fingerprint: b64(sha256(serverStaticPublicKey).slice(0, 8)),
      }
      return { sid: state.sid, fingerprint: state.fingerprint }
    },

    sealString(rawJson: string) {
      if (!state) throw new Error('channel not ready')
      const bytes = TEXT_ENCODER.encode(rawJson)
      const frame = sealFrame(
        state.keyC2S,
        state.sendCounter,
        bytes,
        state.prefixC2S,
        state.aadC2S,
      )
      state.sendCounter += 1
      return { type: 'e2e.data', sid: state.sid, ct: b64(frame) }
    },

    seal(payload) {
      return this.sealString(JSON.stringify(payload))
    },

    open<T = unknown>(frame: E2EData) {
      if (!state) throw new Error('channel not ready')
      const plain = openFrame(
        state.keyS2C,
        state.recvCounter,
        unb64(String(frame.ct ?? '')),
        state.prefixS2C,
        state.aadS2C,
      )
      state.recvCounter += 1
      return JSON.parse(TEXT_DECODER.decode(plain)) as T
    },

    get ready() {
      return state !== null
    },
  }
}

export function decodeE2EPublicKey(value: string): Uint8Array {
  const key = unb64(value)
  if (key.length !== 32) throw new Error('bad server public key length')
  return key
}

const CLAIM_SALT_C2S = new TextEncoder().encode('hermes-claim-v2:c2s')
const CLAIM_SALT_S2C = new TextEncoder().encode('hermes-claim-v2:s2c')
const RDV_SALT = new TextEncoder().encode('hermes-rendezvous-v2')
const RDV_INFO = new TextEncoder().encode('hermes-connect-rdv-seal-v2')

function sealAeadBox(key: Uint8Array, plaintext: Uint8Array): Uint8Array {
  ensureCryptoRandom()
  const iv = new Uint8Array(NONCE_LEN)
  globalThis.crypto.getRandomValues(iv)
  const sealed = gcm(key, iv).encrypt(plaintext)
  return concat(iv, sealed)
}

function openAeadBox(key: Uint8Array, boxBytes: Uint8Array): Uint8Array {
  if (boxBytes.length < NONCE_LEN + TAG_LEN) throw new Error('short box')
  const iv = boxBytes.subarray(0, NONCE_LEN)
  const sealed = boxBytes.subarray(NONCE_LEN)
  return gcm(key, iv).decrypt(sealed)
}

export function createSealedClaimClient(serverStaticPublicKeyB64: string) {
  ensureCryptoRandom()
  const serverPub = decodeE2EPublicKey(serverStaticPublicKeyB64)
  const ephSecret = x25519.utils.randomSecretKey()
  const ephPub = x25519.getPublicKey(ephSecret)
  const shared = x25519.getSharedSecret(ephSecret, serverPub)
  const keyC2S = hkdf(sha256, shared, CLAIM_SALT_C2S, DH_INFO, 32)
  const keyS2C = hkdf(sha256, shared, CLAIM_SALT_S2C, DH_INFO, 32)
  return {
    sealRequest(payload: Record<string, unknown>) {
      const pt = new TextEncoder().encode(JSON.stringify(payload))
      return {
        v: 2,
        eph: b64(ephPub),
        ct: b64(sealAeadBox(keyC2S, pt)),
      }
    },
    openResponse<T = Record<string, unknown>>(envelope: unknown): T {
      const env = envelope as { v?: unknown; ct?: unknown } | null
      if (!env || env.v !== 2 || typeof env.ct !== 'string') {
        throw new Error('bad sealed claim response')
      }
      const pt = openAeadBox(keyS2C, unb64(env.ct))
      return JSON.parse(new TextDecoder().decode(pt)) as T
    },
  }
}

export function serverKeyFingerprint(serverPublicKeyB64: string): string | null {
  const trimmed = serverPublicKeyB64.trim()
  if (!trimmed) return null
  try {
    const raw = unb64(trimmed)
    if (raw.length !== 32) return null
    const digest = sha256(raw)
    let hex = ''
    for (let i = 0; i < 8; i++) {
      hex += digest[i]!.toString(16).padStart(2, '0')
    }
    return hex
  } catch {
    return null
  }
}

export function openRendezvousPayload(
  secret: string,
  rawMessage: string,
): { url?: unknown; sig2?: unknown; at?: unknown } | null {
  try {
    const outer = JSON.parse(rawMessage) as { t?: unknown; ct?: unknown }
    if (!outer || outer.t !== 'rdv2' || typeof outer.ct !== 'string') return null
    const key = hkdf(sha256, new TextEncoder().encode(secret), RDV_SALT, RDV_INFO, 32)
    const pt = openAeadBox(key, unb64(outer.ct))
    return JSON.parse(new TextDecoder().decode(pt)) as {
      url?: unknown
      sig2?: unknown
      at?: unknown
    }
  } catch {
    return null
  }
}

