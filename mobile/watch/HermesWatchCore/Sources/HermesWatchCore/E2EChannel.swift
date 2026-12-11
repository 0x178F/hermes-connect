import CryptoKit
import Foundation

public enum E2EError: Error, LocalizedError, Equatable, Sendable {
    case invalidServerPublicKey
    case invalidReadyFrame
    case invalidNoncePrefix
    case handshakeTranscriptMismatch
    case channelNotReady
    case counterOutOfRange
    case shortFrame
    case badEnvelopeVersion
    case nonceMismatch
    case decryptionFailed
    case invalidPopKey
    case encodingFailed

    public var errorDescription: String? {
        switch self {
        case .invalidServerPublicKey: return "Invalid server static public key"
        case .invalidReadyFrame: return "Invalid e2e.ready frame"
        case .invalidNoncePrefix: return "Invalid nonce prefix"
        case .handshakeTranscriptMismatch: return "Handshake transcript mismatch"
        case .channelNotReady: return "E2E channel not ready"
        case .counterOutOfRange: return "Frame counter out of range"
        case .shortFrame: return "Encrypted frame too short"
        case .badEnvelopeVersion: return "Unsupported E2E envelope version"
        case .nonceMismatch: return "Frame nonce mismatch"
        case .decryptionFailed: return "E2E decryption failed"
        case .invalidPopKey: return "Invalid Ed25519 PoP private key"
        case .encodingFailed: return "JSON encoding failed"
        }
    }
}

public struct E2EHello: Codable, Equatable, Sendable {
    public let type: String
    public let v: Int
    public let eph: String

    public init(v: Int = 2, eph: String) {
        self.type = "e2e.hello"
        self.v = v
        self.eph = eph
    }
}

public struct E2EReady: Codable, Equatable, Sendable {
    public let type: String
    public let v: Int
    public let sid: String
    public let eph: String
    public let npx: String
    public let npx2: String

    public init(type: String = "e2e.ready", v: Int = 2, sid: String, eph: String, npx: String, npx2: String) {
        self.type = type
        self.v = v
        self.sid = sid
        self.eph = eph
        self.npx = npx
        self.npx2 = npx2
    }
}

public struct E2EData: Codable, Equatable, Sendable {
    public let type: String
    public let sid: String?
    public let ct: String

    public init(sid: String?, ct: String) {
        self.type = "e2e.data"
        self.sid = sid
        self.ct = ct
    }
}

public struct E2EHandshakeResult: Equatable, Sendable {
    public let sid: String
    public let fingerprint: String
}

/// Byte-for-byte mirror of mobile/src/core/gateway/e2e.ts & gatekeeper/lib/e2e-channel.mjs.
public final class E2EChannel {
    private static let envelopeVersion: UInt8 = 1
    private static let protocolVersion: Int = 2
    private static let infoC2S = Data("hermes-connect-e2e-channel-v1:c2s".utf8)
    private static let infoS2C = Data("hermes-connect-e2e-channel-v1:s2c".utf8)
    private static let dhInfo = Data("hermes-connect-e2e-v1".utf8)
    private static let staticSalt = Data("static".utf8)
    private static let ephSalt = Data("ephemeral".utf8)
    private static let sidDomain = Data("hermes-e2e-sid-v2".utf8)
    private static let transcriptDomain = Data("hermes-e2e-transcript-v2".utf8)
    private static let dirC2S = Data([0x01])
    private static let dirS2C = Data([0x02])
    private static let prefixLen = 4
    private static let nonceLen = 12
    private static let tagLen = 16
    private static let headerLen = 1 + nonceLen + tagLen
    private static let maxCounter: UInt64 = 0xFFFF_FFFF_FFFF

    private let serverStaticPublicKey: Curve25519.KeyAgreement.PublicKey
    private let serverStaticRaw: Data
    private let ephemeralPrivateKey: Curve25519.KeyAgreement.PrivateKey
    private let ephemeralPublicRaw: Data

    private struct SessionState {
        let keyC2S: SymmetricKey
        let keyS2C: SymmetricKey
        let prefixC2S: Data
        let prefixS2C: Data
        let aadC2S: Data
        let aadS2C: Data
        let sid: String
        var sendCounter: UInt64
        var recvCounter: UInt64
        let fingerprint: String
    }

    private let lock = NSLock()
    private var state: SessionState?

    public var isReady: Bool { lock.withLock { state != nil } }
    public var sid: String? { lock.withLock { state?.sid } }

    public init(serverStaticPublicKeyB64: String, ephemeralPrivateKey: Curve25519.KeyAgreement.PrivateKey = .init()) throws {
        guard let raw = Base64URL.decode(serverStaticPublicKeyB64), raw.count == 32 else {
            throw E2EError.invalidServerPublicKey
        }
        do {
            self.serverStaticPublicKey = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: raw)
        } catch {
            throw E2EError.invalidServerPublicKey
        }
        self.serverStaticRaw = raw
        self.ephemeralPrivateKey = ephemeralPrivateKey
        self.ephemeralPublicRaw = ephemeralPrivateKey.publicKey.rawRepresentation
    }

    public func hello() -> E2EHello {
        E2EHello(v: Self.protocolVersion, eph: Base64URL.encode(ephemeralPublicRaw))
    }

    public func complete(_ ready: E2EReady) throws -> E2EHandshakeResult {
        guard ready.type == "e2e.ready", ready.v == Self.protocolVersion else {
            throw E2EError.invalidReadyFrame
        }
        guard let serverEphRaw = Base64URL.decode(ready.eph), serverEphRaw.count == 32 else {
            throw E2EError.invalidReadyFrame
        }
        guard let prefixC2S = Base64URL.decode(ready.npx), prefixC2S.count == Self.prefixLen,
              let prefixS2C = Base64URL.decode(ready.npx2), prefixS2C.count == Self.prefixLen else {
            throw E2EError.invalidNoncePrefix
        }

        let expectedSid = Self.computeHandshakeSid(
            clientEph: ephemeralPublicRaw,
            serverEph: serverEphRaw,
            prefixC2S: prefixC2S,
            prefixS2C: prefixS2C
        )
        guard Base64URL.constantTimeEqual(ready.sid, expectedSid) else {
            throw E2EError.handshakeTranscriptMismatch
        }

        let transcriptHash = Self.computeTranscriptHash(
            serverStatic: serverStaticRaw,
            clientEph: ephemeralPublicRaw,
            serverEph: serverEphRaw,
            prefixC2S: prefixC2S,
            prefixS2C: prefixS2C
        )

        let serverEphKey: Curve25519.KeyAgreement.PublicKey
        do {
            serverEphKey = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: serverEphRaw)
        } catch {
            throw E2EError.invalidReadyFrame
        }

        let sharedStaticSecret = try ephemeralPrivateKey.sharedSecretFromKeyAgreement(with: serverStaticPublicKey)
        let sharedStatic = sharedStaticSecret.hkdfDerivedSymmetricKey(
            using: SHA256.self,
            salt: Self.staticSalt,
            sharedInfo: Self.dhInfo,
            outputByteCount: 32
        )
        let sharedEphSecret = try ephemeralPrivateKey.sharedSecretFromKeyAgreement(with: serverEphKey)
        let sharedEph = sharedEphSecret.hkdfDerivedSymmetricKey(
            using: SHA256.self,
            salt: Self.ephSalt,
            sharedInfo: Self.dhInfo,
            outputByteCount: 32
        )

        let material = Data(sharedStatic.withUnsafeBytes { Data($0) } + sharedEph.withUnsafeBytes { Data($0) })
        let ikm = SymmetricKey(data: material)
        let keyC2S = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: ikm,
            salt: transcriptHash,
            info: Self.infoC2S,
            outputByteCount: 32
        )
        let keyS2C = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: ikm,
            salt: transcriptHash,
            info: Self.infoS2C,
            outputByteCount: 32
        )

        let fpDigest = Data(SHA256.hash(data: serverStaticRaw)).prefix(8)
        let fingerprint = Base64URL.encode(Data(fpDigest))

        var aadC2S = Data()
        aadC2S.append(Self.dirC2S)
        aadC2S.append(transcriptHash)

        var aadS2C = Data()
        aadS2C.append(Self.dirS2C)
        aadS2C.append(transcriptHash)

        lock.withLock {
            state = SessionState(
                keyC2S: keyC2S,
                keyS2C: keyS2C,
                prefixC2S: prefixC2S,
                prefixS2C: prefixS2C,
                aadC2S: aadC2S,
                aadS2C: aadS2C,
                sid: expectedSid,
                sendCounter: 0,
                recvCounter: 0,
                fingerprint: fingerprint
            )
        }

        return E2EHandshakeResult(sid: expectedSid, fingerprint: fingerprint)
    }

    public func seal(plaintext: Data) throws -> E2EData {
        try lock.withLock {
            guard var current = state else { throw E2EError.channelNotReady }
            let frame = try Self.sealFrame(
                key: current.keyC2S,
                counter: current.sendCounter,
                plaintext: plaintext,
                prefix: current.prefixC2S,
                aad: current.aadC2S
            )
            current.sendCounter += 1
            state = current
            return E2EData(sid: current.sid, ct: Base64URL.encode(frame))
        }
    }

    public func open(_ frame: E2EData) throws -> Data {
        try lock.withLock {
            guard var current = state else { throw E2EError.channelNotReady }
            guard let raw = Base64URL.decode(frame.ct) else { throw E2EError.shortFrame }
            let plain = try Self.openFrame(
                key: current.keyS2C,
                counter: current.recvCounter,
                frame: raw,
                prefix: current.prefixS2C,
                aad: current.aadS2C
            )
            current.recvCounter += 1
            state = current
            return plain
        }
    }

    // MARK: - Primitives

    private static func computeHandshakeSid(
        clientEph: Data,
        serverEph: Data,
        prefixC2S: Data,
        prefixS2C: Data
    ) -> String {
        var hasher = SHA256()
        hasher.update(data: sidDomain)
        hasher.update(data: clientEph)
        hasher.update(data: serverEph)
        hasher.update(data: prefixC2S)
        hasher.update(data: prefixS2C)
        let digest = Data(hasher.finalize())
        return String(Base64URL.hexString(digest).prefix(32))
    }

    private static func computeTranscriptHash(
        serverStatic: Data,
        clientEph: Data,
        serverEph: Data,
        prefixC2S: Data,
        prefixS2C: Data
    ) -> Data {
        var hasher = SHA256()
        hasher.update(data: transcriptDomain)
        hasher.update(data: serverStatic)
        hasher.update(data: clientEph)
        hasher.update(data: serverEph)
        hasher.update(data: prefixC2S)
        hasher.update(data: prefixS2C)
        return Data(hasher.finalize())
    }

    private static func nonceFor(prefix: Data, counter: UInt64) -> Data {
        var out = Data(capacity: nonceLen)
        out.append(prefix.prefix(prefixLen))
        var be = counter.bigEndian
        withUnsafeBytes(of: &be) { out.append(contentsOf: $0) }
        return out
    }

    private static func sealFrame(
        key: SymmetricKey,
        counter: UInt64,
        plaintext: Data,
        prefix: Data,
        aad: Data
    ) throws -> Data {
        guard counter <= maxCounter else { throw E2EError.counterOutOfRange }
        let nonceData = nonceFor(prefix: prefix, counter: counter)
        let nonce = try AES.GCM.Nonce(data: nonceData)
        var headerAad = Data([envelopeVersion])
        headerAad.append(aad)
        let sealed = try AES.GCM.seal(plaintext, using: key, nonce: nonce, authenticating: headerAad)
        var out = Data(capacity: headerLen + sealed.ciphertext.count)
        out.append(envelopeVersion)
        out.append(nonceData)
        out.append(sealed.tag)
        out.append(sealed.ciphertext)
        return out
    }

    private static func openFrame(
        key: SymmetricKey,
        counter: UInt64,
        frame: Data,
        prefix: Data,
        aad: Data
    ) throws -> Data {
        guard counter <= maxCounter else { throw E2EError.counterOutOfRange }
        guard frame.count >= headerLen else { throw E2EError.shortFrame }
        guard frame[frame.startIndex] == envelopeVersion else { throw E2EError.badEnvelopeVersion }
        let nonceSlice = frame.subdata(in: 1..<(1 + nonceLen))
        let expected = nonceFor(prefix: prefix, counter: counter)
        guard Base64URL.constantTimeEqual(nonceSlice, expected) else {
            throw E2EError.nonceMismatch
        }
        let tagSlice = frame.subdata(in: (1 + nonceLen)..<headerLen)
        let bodySlice = frame.subdata(in: headerLen..<frame.count)
        var headerAad = Data([envelopeVersion])
        headerAad.append(aad)
        do {
            let nonce = try AES.GCM.Nonce(data: nonceSlice)
            let box = try AES.GCM.SealedBox(nonce: nonce, ciphertext: bodySlice, tag: tagSlice)
            return try AES.GCM.open(box, using: key, authenticating: headerAad)
        } catch {
            throw E2EError.decryptionFailed
        }
    }
}

/// Ed25519 Proof-of-Possession signer (mirrors gatekeeper/lib/pop.mjs & mobile e2e.ts).
public struct Ed25519PopSigner: Sendable {
    private let privateKeyData: Data

    public init(popPrivateKeyB64: String) throws {
        guard let raw = Base64URL.decode(popPrivateKeyB64), raw.count == 32 else {
            throw E2EError.invalidPopKey
        }
        _ = try Curve25519.Signing.PrivateKey(rawRepresentation: raw)
        self.privateKeyData = raw
    }

    public func sign(sid: String, token: String) throws -> String {
        let key = try Curve25519.Signing.PrivateKey(rawRepresentation: privateKeyData)
        let msg = Data("hermes-pop-v1:\(sid):\(token)".utf8)
        let signature = try key.signature(for: msg)
        return Base64URL.encode(signature)
    }
}

/// Rendezvous ntfy bulletin-board unsealer and HMAC-SHA256 freshness verifier.
public enum RendezvousVerifier {
    private static let rdvSalt = Data("hermes-rendezvous-v2".utf8)
    private static let rdvInfo = Data("hermes-connect-rdv-seal-v2".utf8)
    private static let freshnessWindowMs: Double = 24 * 60 * 60 * 1000

    public struct Announcement: Equatable, Sendable {
        public let url: String
        public let sig2: String
        public let at: Double
    }

    public static func openRendezvousPayload(secret: String, rawMessage: String) -> Announcement? {
        guard let outerData = rawMessage.data(using: .utf8),
              let outer = try? JSONSerialization.jsonObject(with: outerData) as? [String: Any],
              let t = outer["t"] as? String, t == "rdv2",
              let ctB64 = outer["ct"] as? String,
              let boxBytes = Base64URL.decode(ctB64),
              boxBytes.count >= 28 else {
            return nil
        }

        let key = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: Data(secret.utf8)),
            salt: rdvSalt,
            info: rdvInfo,
            outputByteCount: 32
        )

        let iv = boxBytes.prefix(12)
        let bodyAndTag = boxBytes.dropFirst(12)
        let body = bodyAndTag.dropLast(16)
        let tag = bodyAndTag.suffix(16)

        guard let nonce = try? AES.GCM.Nonce(data: iv),
              let sealed = try? AES.GCM.SealedBox(nonce: nonce, ciphertext: body, tag: tag),
              let pt = try? AES.GCM.open(sealed, using: key),
              let inner = try? JSONSerialization.jsonObject(with: pt) as? [String: Any],
              let url = inner["url"] as? String,
              let sig2 = inner["sig2"] as? String,
              let at = (inner["at"] as? NSNumber)?.doubleValue else {
            return nil
        }
        return Announcement(url: url.trimmingCharacters(in: .whitespacesAndNewlines), sig2: sig2, at: at)
    }

    public static func isTryCloudflareURL(_ url: String) -> Bool {
        let lower = url.lowercased()
        guard lower.hasPrefix("https://"), lower.hasSuffix(".trycloudflare.com") else { return false }
        let host = String(lower.dropFirst("https://".count).dropLast(".trycloudflare.com".count))
        guard !host.isEmpty else { return false }
        return host.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }
    }

    public static func verifyTunnelPushFresh(
        url: String,
        sig2: String,
        at: Double,
        deviceToken: String,
        nowMs: Double = Date().timeIntervalSince1970 * 1000
    ) -> Bool {
        guard isTryCloudflareURL(url), !sig2.isEmpty, !deviceToken.isEmpty else { return false }
        let maxFutureSkewMs: Double = 5 * 60 * 1000
        guard at.isFinite, (nowMs - at) <= freshnessWindowMs, (at - nowMs) <= maxFutureSkewMs else { return false }
        let atString: String
        if at.rounded(.towardZero) == at {
            atString = String(Int64(at))
        } else {
            atString = String(at)
        }
        let key = SymmetricKey(data: Data(deviceToken.utf8))
        let mac = HMAC<SHA256>.authenticationCode(for: Data("\(url)|\(atString)".utf8), using: key)
        let expected = Base64URL.encode(Data(mac))
        return Base64URL.constantTimeEqual(sig2, expected)
    }
}
