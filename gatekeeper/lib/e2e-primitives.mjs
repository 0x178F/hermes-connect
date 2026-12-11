// End-to-end envelope for the phone <-> gatekeeper leg.
// The relay (Cloudflare tunnel) only ever sees sealed frames.
//
// Design: X25519 key agreement -> HKDF-SHA256 -> AES-256-GCM per frame.
// Nonce = 4-byte prefix + 8-byte monotonic counter (replay protection).
// Wire format: [1 byte version][12 byte nonce][16 byte tag][ciphertext]

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const ENVELOPE_VERSION = 1
const PREFIX_LEN = 4
const NONCE_LEN = 12
const TAG_LEN = 16
const HEADER_LEN = 1 + NONCE_LEN + TAG_LEN
const HKDF_INFO = Buffer.from('hermes-connect-e2e-v1')

export function generateDeviceKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }),
    privateKey,
  }
}

export function exportPublicKeyRaw(publicKeyDer) {
  // SPKI for X25519 ends with the 32-byte raw key.
  return Buffer.from(publicKeyDer).subarray(-32)
}

export function publicKeyRawFromPrivate(privateKey) {
  return exportPublicKeyRaw(
    createPublicKey(privateKey).export({ type: 'spki', format: 'der' }),
  )
}

function importPeerPublicKey(raw32) {
  const der = Buffer.concat([
    Buffer.from('302a300506032b656e032100', 'hex'),
    Buffer.from(raw32),
  ])
  return createPublicKey({ key: der, format: 'der', type: 'spki' })
}

export function deriveSessionKey(privateKey, peerRawPublicKey, salt) {
  const shared = diffieHellman({
    privateKey,
    publicKey: importPeerPublicKey(peerRawPublicKey),
  })
  const okm = hkdfSync(
    'sha256',
    shared,
    salt ?? Buffer.alloc(0),
    HKDF_INFO,
    32,
  )
  return Buffer.from(okm)
}

export function newNoncePrefix() {
  return randomBytes(PREFIX_LEN)
}

export function sealFrame(key, counter, plaintext, prefix, aad) {
  if (!Number.isSafeInteger(counter) || counter < 0 || counter > 0xffffffffffff) {
    throw new Error('counter out of range')
  }
  const nonce = Buffer.alloc(NONCE_LEN)
  prefix.copy(nonce, 0, 0, PREFIX_LEN)
  nonce.writeBigUInt64BE(BigInt(counter), PREFIX_LEN)
  const headerAad = aad
    ? Buffer.concat([Buffer.from([ENVELOPE_VERSION]), Buffer.from(aad)])
    : Buffer.from([ENVELOPE_VERSION])
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(headerAad)
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return Buffer.concat([
    Buffer.from([ENVELOPE_VERSION]),
    nonce,
    cipher.getAuthTag(),
    body,
  ])
}

export function openFrame(key, counter, frame, prefix, aad) {
  if (!Number.isSafeInteger(counter) || counter < 0 || counter > 0xffffffffffff) {
    throw new Error('counter out of range')
  }
  if (frame.length < HEADER_LEN) throw new Error('short frame')
  const version = frame[0]
  if (version !== ENVELOPE_VERSION) throw new Error('bad version')
  const nonce = frame.subarray(1, 1 + NONCE_LEN)
  const expected = Buffer.alloc(NONCE_LEN)
  prefix.copy(expected, 0, 0, PREFIX_LEN)
  expected.writeBigUInt64BE(BigInt(counter), PREFIX_LEN)
  if (!timingSafeEqual(nonce, expected)) throw new Error('nonce mismatch')
  const tag = frame.subarray(1 + NONCE_LEN, HEADER_LEN)
  const body = frame.subarray(HEADER_LEN)
  const headerAad = aad
    ? Buffer.concat([Buffer.from([ENVELOPE_VERSION]), Buffer.from(aad)])
    : Buffer.from([ENVELOPE_VERSION])
  const decipher = createDecipheriv('aes-256-gcm', key, nonce)
  decipher.setAAD(headerAad)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(body), decipher.final()])
}

export function fingerprint(rawPublicKey) {
  return createHash('sha256')
    .update(rawPublicKey)
    .digest('hex')
    .slice(0, 16)
}

// Persistent static X25519 keypair for the E2E channel.
// The private half never leaves the host; the public half is published in the
// pairing QR so clients can pin it (TOFU).
const FILE = 'e2e-key.json'

const CLAIM_SALT_C2S = Buffer.from('hermes-claim-v2:c2s')
const CLAIM_SALT_S2C = Buffer.from('hermes-claim-v2:s2c')

export function sealAeadBox(key, plaintextBytes) {
  const iv = randomBytes(NONCE_LEN)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ct = Buffer.concat([cipher.update(plaintextBytes), cipher.final()])
  return Buffer.concat([iv, ct, cipher.getAuthTag()])
}

export function openAeadBox(key, boxBytes) {
  if (boxBytes.length < NONCE_LEN + TAG_LEN) throw new Error('short box')
  const iv = boxBytes.subarray(0, NONCE_LEN)
  const ct = boxBytes.subarray(NONCE_LEN, boxBytes.length - TAG_LEN)
  const tag = boxBytes.subarray(boxBytes.length - TAG_LEN)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ct), decipher.final()])
}

export function openSealedClaimRequest(serverStaticPrivateKey, envelope) {
  if (
    !envelope ||
    envelope.v !== 2 ||
    typeof envelope.eph !== 'string' ||
    typeof envelope.ct !== 'string'
  ) {
    throw new Error('sealed claim envelope required')
  }
  const ephPubRaw = Buffer.from(envelope.eph, 'base64url')
  if (ephPubRaw.length !== 32) throw new Error('bad ephemeral key')
  const keyC2S = deriveSessionKey(serverStaticPrivateKey, ephPubRaw, CLAIM_SALT_C2S)
  const keyS2C = deriveSessionKey(serverStaticPrivateKey, ephPubRaw, CLAIM_SALT_S2C)
  const pt = openAeadBox(keyC2S, Buffer.from(envelope.ct, 'base64url'))
  const payload = JSON.parse(pt.toString('utf8'))
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('bad sealed claim payload')
  }
  return {
    payload,
    sealResponse(replyObj) {
      const replyBytes = Buffer.from(JSON.stringify(replyObj), 'utf8')
      return {
        v: 2,
        ct: sealAeadBox(keyS2C, replyBytes).toString('base64url'),
      }
    },
  }
}

const e2eKeyCache = new Map()

export function loadOrCreateE2EKeys(statePath, _retried = false) {
  const dir = path.dirname(statePath)
  const file = path.join(dir, FILE)
  try {
    const st = fs.statSync(file)
    const cached = e2eKeyCache.get(file)
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.keys
    }
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (raw?.privateKeyPem && raw?.publicKeyB64) {
      const privateKey = createPrivateKey(raw.privateKeyPem)
      const publicKeyRaw = Buffer.from(raw.publicKeyB64, 'base64url')
      const derivedPublic = publicKeyRawFromPrivate(privateKey)
      if (
        publicKeyRaw.length !== 32 ||
        !timingSafeEqual(publicKeyRaw, derivedPublic)
      ) {
        throw new Error('Malformed E2E key file: publicKeyB64 does not match privateKeyPem')
      }
      const keys = {
        privateKey,
        publicKeyRaw,
        publicKeyB64: raw.publicKeyB64,
        fingerprint: fingerprint(publicKeyRaw),
      }
      if (e2eKeyCache.size >= 16) e2eKeyCache.clear()
      e2eKeyCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, keys })
      return keys
    }
    throw new Error('Malformed E2E key file: missing privateKeyPem or publicKeyB64')
  } catch (err) {
    if (err?.code === 'ENOENT') {
      const memCached = e2eKeyCache.get(file)
      if (memCached && memCached.mtimeMs === -1) {
        return memCached.keys
      }
      e2eKeyCache.delete(file)
    } else if (err instanceof SyntaxError) {
      // Only quarantine genuinely corrupt key files; OS errors (EMFILE/EACCES)
      // must never destroy a valid host identity key.
      e2eKeyCache.delete(file)
      try {
        fs.renameSync(file, `${file}.corrupt-${Date.now()}`)
      } catch {}
    } else {
      throw err
    }
  }

  const pair = generateDeviceKeyPair()
  const publicKeyRaw = exportPublicKeyRaw(pair.publicKey)
  const privateKeyPem = pair.privateKey.export({
    type: 'pkcs8',
    format: 'pem',
  })
  const record = {
    privateKeyPem,
    publicKeyB64: publicKeyRaw.toString('base64url'),
    createdAt: new Date().toISOString(),
  }
  const keys = {
    privateKey: pair.privateKey,
    publicKeyRaw,
    publicKeyB64: record.publicKeyB64,
    fingerprint: fingerprint(publicKeyRaw),
  }
  try {
    fs.mkdirSync(dir, { recursive: true })
    // Use exclusive creation ('wx') so concurrent starts do not overwrite an
    // existing static X25519 key; on EEXIST, reload the file created by the peer.
    fs.writeFileSync(file, JSON.stringify(record, null, 2), { mode: 0o600, flag: 'wx' })
    const st = fs.statSync(file)
    if (e2eKeyCache.size >= 16) e2eKeyCache.clear()
    e2eKeyCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, keys })
  } catch (err) {
    if (err && err.code === 'EEXIST' && !_retried) {
      return loadOrCreateE2EKeys(statePath, true)
    }
    // Keep using a single consistent in-memory key for this process if
    // persistence fails (e.g. read-only filesystem).
    if (e2eKeyCache.size >= 16) e2eKeyCache.clear()
    e2eKeyCache.set(file, { mtimeMs: -1, size: -1, keys })
  }
  return keys
}
