import CryptoKit
import Foundation
import HermesWatchCore

@inline(__always)
func check(_ condition: @autoclosure () -> Bool, _ message: String, file: StaticString = #file, line: UInt = #line) {
    if !condition() {
        fputs("FAIL \(file):\(line): \(message)\n", stderr)
        exit(1)
    }
}

func runUnitTests() throws {
    let raw = Data([0x00, 0xff, 0xfe, 0xfd, 0x10, 0x20, 0x3b, 0x7f, 0x80])
    let encoded = Base64URL.encode(raw)
    check(!encoded.contains("+") && !encoded.contains("/") && !encoded.contains("="), "base64url charset")
    check(Base64URL.decode(encoded) == raw, "base64url roundtrip")
    check(Base64URL.constantTimeEqual("abc123", "abc123"), "ct equal true")
    check(!Base64URL.constantTimeEqual("abc123", "abc124"), "ct equal false")

    let serverStaticPriv = Curve25519.KeyAgreement.PrivateKey()
    let serverStaticPubB64 = Base64URL.encode(serverStaticPriv.publicKey.rawRepresentation)
    let client = try E2EChannel(serverStaticPublicKeyB64: serverStaticPubB64)
    let hello = client.hello()
    check(hello.type == "e2e.hello" && hello.v == 2, "hello shape")
    guard let clientEphRaw = Base64URL.decode(hello.eph), clientEphRaw.count == 32 else {
        check(false, "client eph length")
        exit(1)
    }
    let clientEphPub = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: clientEphRaw)
    let serverEphPriv = Curve25519.KeyAgreement.PrivateKey()
    let serverEphRaw = serverEphPriv.publicKey.rawRepresentation
    let prefixC2S = Data([0x01, 0x02, 0x03, 0x04])
    let prefixS2C = Data([0xaa, 0xbb, 0xcc, 0xdd])

    var sidHash = SHA256()
    sidHash.update(data: Data("hermes-e2e-sid-v2".utf8))
    sidHash.update(data: clientEphRaw)
    sidHash.update(data: serverEphRaw)
    sidHash.update(data: prefixC2S)
    sidHash.update(data: prefixS2C)
    let sid = String(Base64URL.hexString(Data(sidHash.finalize())).prefix(32))

    var trHash = SHA256()
    trHash.update(data: Data("hermes-e2e-transcript-v2".utf8))
    trHash.update(data: serverStaticPriv.publicKey.rawRepresentation)
    trHash.update(data: clientEphRaw)
    trHash.update(data: serverEphRaw)
    trHash.update(data: prefixC2S)
    trHash.update(data: prefixS2C)
    let transcript = Data(trHash.finalize())

    let sharedStatic = try serverStaticPriv.sharedSecretFromKeyAgreement(with: clientEphPub)
        .hkdfDerivedSymmetricKey(using: SHA256.self, salt: Data("static".utf8), sharedInfo: Data("hermes-connect-e2e-v1".utf8), outputByteCount: 32)
    let sharedEph = try serverEphPriv.sharedSecretFromKeyAgreement(with: clientEphPub)
        .hkdfDerivedSymmetricKey(using: SHA256.self, salt: Data("ephemeral".utf8), sharedInfo: Data("hermes-connect-e2e-v1".utf8), outputByteCount: 32)
    let ikm = SymmetricKey(data: Data(sharedStatic.withUnsafeBytes { Data($0) } + sharedEph.withUnsafeBytes { Data($0) }))
    let keyC2S = HKDF<SHA256>.deriveKey(inputKeyMaterial: ikm, salt: transcript, info: Data("hermes-connect-e2e-channel-v1:c2s".utf8), outputByteCount: 32)
    let keyS2C = HKDF<SHA256>.deriveKey(inputKeyMaterial: ikm, salt: transcript, info: Data("hermes-connect-e2e-channel-v1:s2c".utf8), outputByteCount: 32)

    let ready = E2EReady(sid: sid, eph: Base64URL.encode(serverEphRaw), npx: Base64URL.encode(prefixC2S), npx2: Base64URL.encode(prefixS2C))
    let completed = try client.complete(ready)
    check(completed.sid == sid && client.isReady, "handshake complete")

    let c2sPlain = Data("{\"type\":\"auth.token\",\"token\":\"tok123\"}".utf8)
    let c2sEnv = try client.seal(plaintext: c2sPlain)
    let c2sBytes = Base64URL.decode(c2sEnv.ct)!
    let openedC2S = try AES.GCM.open(
        try AES.GCM.SealedBox(
            nonce: try AES.GCM.Nonce(data: c2sBytes.subdata(in: 1..<13)),
            ciphertext: c2sBytes.subdata(in: 29..<c2sBytes.count),
            tag: c2sBytes.subdata(in: 13..<29)
        ),
        using: keyC2S,
        authenticating: Data([0x01, 0x01]) + transcript
    )
    check(openedC2S == c2sPlain, "c2s decrypt match")

    var s2cNonce = prefixS2C
    var zeroBE: UInt64 = 0
    withUnsafeBytes(of: &zeroBE) { s2cNonce.append(contentsOf: $0) }
    let s2cPlain = Data("{\"type\":\"auth.ok\"}".utf8)
    let s2cSealed = try AES.GCM.seal(s2cPlain, using: keyS2C, nonce: try AES.GCM.Nonce(data: s2cNonce), authenticating: Data([0x01, 0x02]) + transcript)
    var s2cWire = Data([0x01])
    s2cWire.append(s2cNonce)
    s2cWire.append(s2cSealed.tag)
    s2cWire.append(s2cSealed.ciphertext)
    let openedS2C = try client.open(E2EData(sid: sid, ct: Base64URL.encode(s2cWire)))
    check(openedS2C == s2cPlain, "s2c decrypt match")

    var replayFailed = false
    do { _ = try client.open(E2EData(sid: sid, ct: Base64URL.encode(s2cWire))) } catch { replayFailed = true }
    check(replayFailed, "replay rejected")

    let popPriv = Curve25519.Signing.PrivateKey()
    let popSigner = try Ed25519PopSigner(popPrivateKeyB64: Base64URL.encode(popPriv.rawRepresentation))
    let sigB64 = try popSigner.sign(sid: "deadbeef1234", token: "tok_secret")
    let sigData = Base64URL.decode(sigB64)!
    check(popPriv.publicKey.isValidSignature(sigData, for: Data("hermes-pop-v1:deadbeef1234:tok_secret".utf8)), "pop signature valid")

    let secret = "rdv-secret-key-123"
    let deviceToken = "dev_token_xyz"
    let url = "https://primary.trycloudflare.com"
    let nowMs = 1_796_000_000_000.0
    let atMs = nowMs - 5_000.0
    let mac = HMAC<SHA256>.authenticationCode(for: Data("\(url)|\(Int64(atMs))".utf8), using: SymmetricKey(data: Data(deviceToken.utf8)))
    let sig2 = Base64URL.encode(Data(mac))
    let innerData = try JSONSerialization.data(withJSONObject: ["url": url, "sig2": sig2, "at": atMs])
    let rdvKey = HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: Data(secret.utf8)), salt: Data("hermes-rendezvous-v2".utf8), info: Data("hermes-connect-rdv-seal-v2".utf8), outputByteCount: 32)
    let rdvNonce = AES.GCM.Nonce()
    let rdvSealed = try AES.GCM.seal(innerData, using: rdvKey, nonce: rdvNonce)
    var box = Data(rdvNonce)
    box.append(rdvSealed.ciphertext)
    box.append(rdvSealed.tag)
    let rawMsg = String(data: try JSONSerialization.data(withJSONObject: ["t": "rdv2", "ct": Base64URL.encode(box)]), encoding: .utf8)!
    let opened = RendezvousVerifier.openRendezvousPayload(secret: secret, rawMessage: rawMsg)
    check(opened?.url == url, "rdv url")
    check(RendezvousVerifier.verifyTunnelPushFresh(url: url, sig2: opened!.sig2, at: opened!.at, deviceToken: deviceToken, nowMs: nowMs), "rdv fresh")
    check(!RendezvousVerifier.verifyTunnelPushFresh(url: url, sig2: opened!.sig2, at: opened!.at, deviceToken: deviceToken, nowMs: nowMs + 90_000_000), "rdv stale rejected")

    var state = WatchChatState()
    state.activeSessionId = "s1"
    state.apply(event: GatewayEvent(type: "message.start", sessionId: "s1"))
    state.apply(event: GatewayEvent(type: "tool.start", sessionId: "s1", payload: .object(["tool_call_id": .string("tc1"), "name": .string("terminal")])))
    state.apply(event: GatewayEvent(type: "tool.complete", sessionId: "s1", payload: .object(["tool_call_id": .string("tc1"), "summary": .string("ok")])))
    state.apply(event: GatewayEvent(type: "message.delta", sessionId: "s1", payload: .object(["text": .string("Hello /preview/chart.png")])))
    state.apply(event: GatewayEvent(type: "approval.request", sessionId: "s1", payload: .object(["prompt_id": .string("srq-1"), "command": .string("echo hi")])))
    check(state.pendingApproval?.promptId == "srq-1", "approval set")
    state.apply(event: GatewayEvent(type: "approval.settled", sessionId: "s1", payload: .object(["prompt_id": .string("srq-1")])))
    check(state.pendingApproval == nil, "approval settled")
    state.apply(event: GatewayEvent(type: "message.complete", sessionId: "s1"))
    check(!state.isStreaming && state.messages.first?.previewFileNames == ["chart.png"], "stream complete")

    check(GatewayURLBuilder.buildWatchStreamURL("https://abc.trycloudflare.com/")?.absoluteString == "https://abc.trycloudflare.com/api/watch/stream", "watch stream url builder")
    check(GatewayURLBuilder.buildWatchSendURL("wss://abc.trycloudflare.com/api/ws")?.absoluteString == "https://abc.trycloudflare.com/api/watch/send", "watch send url builder")
    check(GatewayURLBuilder.buildWatchStreamURL("http://192.168.1.10:19119")?.absoluteString == "http://192.168.1.10:19119/api/watch/stream", "watch lan stream url builder")
    print("HermesWatchCoreCheck: ALL UNIT CHECKS PASSED")
}

final class StreamInteropDelegate: GatewayClientDelegate, @unchecked Sendable {
    private let lock = NSLock()
    var events: [GatewayEvent] = []
    var onEvent: ((GatewayEvent) -> Void)?
    func gatewayClient(_ client: HermesGatewayClient, didChangeState state: ConnectionState, error: String?) {}
    func gatewayClient(_ client: HermesGatewayClient, didReceiveEvent event: GatewayEvent) {
        let cb: ((GatewayEvent) -> Void)? = lock.withLock {
            events.append(event)
            return onEvent
        }
        cb?(event)
    }
    func gatewayClient(
        _ client: HermesGatewayClient,
        didRotateTunnelURL newURL: String,
        serverPublicKey: String,
        profile: String
    ) {}
    func gatewayClient(_ client: HermesGatewayClient, didDetectReplayGap sessionId: String) {}
}

func runInteropStream(gatewayUrl: String, serverPubB64: String, popPrivB64: String, token: String, profile: String) throws {
    let sem = DispatchSemaphore(value: 0)
    var outError: Error?
    var outputLine: String?
    Task {
        do {
            let client = HermesGatewayClient()
            let del = StreamInteropDelegate()
            let evSem = DispatchSemaphore(value: 0)
            var gotDelta: String?
            del.onEvent = { ev in
                if ev.type == "message.delta", let t = ev.payload["text"]?.stringValue {
                    gotDelta = t
                    evSem.signal()
                }
            }
            client.delegate = del
            let creds = WatchCredentials(
                gatewayUrl: gatewayUrl,
                sessionToken: token,
                serverPublicKey: serverPubB64,
                popPrivateKey: popPrivB64,
                profile: profile
            )
            try await client.connect(credentials: creds)
            let listRes = try await client.call(method: "session.list", params: ["profile": .string(profile)], timeoutSeconds: 8)
            let sessions = listRes["sessions"]?.arrayValue ?? []
            _ = evSem.wait(timeout: .now() + 3)
            client.disconnect()
            let summary: [String: Any] = [
                "ok": true,
                "sessionCount": sessions.count,
                "delta": gotDelta ?? "",
            ]
            outputLine = String(data: try JSONSerialization.data(withJSONObject: summary), encoding: .utf8)
        } catch {
            outError = error
        }
        sem.signal()
    }
    _ = sem.wait(timeout: .now() + 15)
    if let err = outError { throw err }
    guard let line = outputLine else { throw GatewayClientError.timeout("interop-stream") }
    print(line)
    fflush(stdout)
}

/// Interactive line-delimited JSON interop mode driven by Node/Bun gatekeeper tests.
/// Commands:
///   --interop-client <serverStaticPubB64> <popPrivB64> <token>
/// Reads one line JSON `e2e.ready` from stdin, prints sealed `auth.token` line,
/// then reads one line `e2e.data` from stdin and prints decrypted plaintext JSON.
func runInteropClient(serverPubB64: String, popPrivB64: String, token: String) throws {
    let channel = try E2EChannel(serverStaticPublicKeyB64: serverPubB64)
    let signer = try Ed25519PopSigner(popPrivateKeyB64: popPrivB64)

    let helloLine = String(data: try JSONEncoder().encode(channel.hello()), encoding: .utf8)!
    print(helloLine)
    fflush(stdout)

    guard let readyLine = readLine(), let readyData = readyLine.data(using: .utf8) else {
        throw E2EError.invalidReadyFrame
    }
    let ready = try JSONDecoder().decode(E2EReady.self, from: readyData)
    let hs = try channel.complete(ready)
    let sig = try signer.sign(sid: hs.sid, token: token)
    let authPayload: [String: Any] = ["type": "auth.token", "token": token, "sig": sig]
    let sealedAuth = try channel.seal(plaintext: try JSONSerialization.data(withJSONObject: authPayload))
    print(String(data: try JSONEncoder().encode(sealedAuth), encoding: .utf8)!)
    fflush(stdout)

    guard let s2cLine = readLine(), let s2cData = s2cLine.data(using: .utf8) else {
        throw E2EError.shortFrame
    }
    let s2cEnv = try JSONDecoder().decode(E2EData.self, from: s2cData)
    let plain = try channel.open(s2cEnv)
    print(String(data: plain, encoding: .utf8)!)
    fflush(stdout)
}

func runInteropRendezvous(secret: String, deviceToken: String) throws {
    guard let line = readLine() else { exit(2) }
    guard let ann = RendezvousVerifier.openRendezvousPayload(secret: secret, rawMessage: line) else {
        fputs("RDV_UNSEAL_FAILED\n", stderr)
        exit(3)
    }
    let valid = RendezvousVerifier.verifyTunnelPushFresh(url: ann.url, sig2: ann.sig2, at: ann.at, deviceToken: deviceToken)
    let out: [String: Any] = ["url": ann.url, "at": ann.at, "valid": valid]
    print(String(data: try JSONSerialization.data(withJSONObject: out), encoding: .utf8)!)
}

let args = CommandLine.arguments
do {
    if args.count == 5 && args[1] == "--interop-client" {
        try runInteropClient(serverPubB64: args[2], popPrivB64: args[3], token: args[4])
    } else if args.count == 4 && args[1] == "--interop-rdv" {
        try runInteropRendezvous(secret: args[2], deviceToken: args[3])
    } else if args.count == 7 && args[1] == "--interop-stream" {
        try runInteropStream(gatewayUrl: args[2], serverPubB64: args[3], popPrivB64: args[4], token: args[5], profile: args[6])
    } else {
        try runUnitTests()
    }
} catch {
    fputs("ERROR: \(error)\n", stderr)
    exit(1)
}
