import Foundation

public enum GatewayClientError: Error, LocalizedError, Equatable, Sendable {
    case invalidURL
    case notConnected
    case missingCredentials
    case handshakeFailed(String)
    case authRejected
    case rpcError(code: Int?, message: String)
    case timeout(String)
    case closed

    public var errorDescription: String? {
        switch self {
        case .invalidURL: return "Invalid server URL"
        case .notConnected: return "Hermes Gateway not connected"
        case .missingCredentials: return "Missing pairing credentials"
        case .handshakeFailed(let reason): return "Encryption handshake failed: \(reason)"
        case .authRejected: return "Authentication rejected"
        case .rpcError(_, let message): return message
        case .timeout(let method): return "Request timed out (\(method))"
        case .closed: return "Connection closed"
        }
    }
}

public protocol GatewayClientDelegate: AnyObject, Sendable {
    func gatewayClient(_ client: HermesGatewayClient, didChangeState state: ConnectionState, error: String?)
    func gatewayClient(_ client: HermesGatewayClient, didReceiveEvent event: GatewayEvent)
    func gatewayClient(
        _ client: HermesGatewayClient,
        didRotateTunnelURL newURL: String,
        serverPublicKey: String,
        profile: String
    )
    func gatewayClient(_ client: HermesGatewayClient, didDetectReplayGap sessionId: String)
}

/// Uses high-level HTTPS streaming (`URLSession.bytes(for:)` SSE + batched POST)
/// rather than `URLSessionWebSocketTask`, which Apple TN3135 blocks on physical
/// Apple Watch hardware outside audio/VoIP sessions.
public final class HermesGatewayClient: NSObject, @unchecked Sendable {
    public weak var delegate: GatewayClientDelegate?

    private let lock = NSLock()
    private let streamSession: URLSession
    private let sendSession: URLSession
    private var streamTask: Task<Void, Never>?
    private var sendTask: Task<Void, Never>?
    private var sendURL: URL?
    private var credentials: WatchCredentials?
    private var e2e: E2EChannel?
    private var popSigner: Ed25519PopSigner?
    private var state: ConnectionState = .idle
    private var manualClose = false
    private var connectGeneration: UInt64 = 0
    private var nextRequestId: Int = 1
    private var authorizedInChannel = false
    private var e2eQueue: [Data] = []
    private var outboundQueue: [Data] = []
    private var isDrainingSendQueue = false
    private var lastInboundAt: Date = Date()
    private var reconnectAttempt: Int = 0
    private var reconnectWorkItem: DispatchWorkItem?
    private var heartbeatTimer: DispatchSourceTimer?
    private var handshakeWorkItem: DispatchWorkItem?
    private var authWorkItem: DispatchWorkItem?
    private var lastRendezvousPollAt: Date = .distantPast
    private var lastTunnelWatermarkAt: Double = 0
    private var replayEpoch: String?
    private var sessionReplayEpoch: [String: String] = [:]
    private var lastSeenSeq: [String: Int] = [:]

    private struct PendingRequest {
        let continuation: CheckedContinuation<JSONValue, Error>
        let timer: DispatchWorkItem
    }
    private var pending: [String: PendingRequest] = [:]
    private var connectWaiters: [CheckedContinuation<Void, Error>] = []

    private let workQueue = DispatchQueue(label: "com.hermes.connect.watch.gateway")

    public init(configuration: URLSessionConfiguration = .default) {
        let streamCfg = (configuration.copy() as? URLSessionConfiguration) ?? .default
        streamCfg.waitsForConnectivity = true
        streamCfg.timeoutIntervalForRequest = 45
        streamCfg.timeoutIntervalForResource = 60 * 60 * 24
        streamCfg.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        streamCfg.urlCache = nil
        self.streamSession = URLSession(configuration: streamCfg)

        let sendCfg = (configuration.copy() as? URLSessionConfiguration) ?? .default
        sendCfg.waitsForConnectivity = true
        sendCfg.timeoutIntervalForRequest = 15
        sendCfg.timeoutIntervalForResource = 20
        sendCfg.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        sendCfg.urlCache = nil
        self.sendSession = URLSession(configuration: sendCfg)

        super.init()
    }

    deinit {
        let reset = lock.withLock { () -> (stream: Task<Void, Never>?, send: Task<Void, Never>?, waiters: [CheckedContinuation<Void, Error>], pending: [PendingRequest]) in
            manualClose = true
            let r = resetTransportLocked(cancelReconnect: true)
            let p = Array(pending.values)
            pending.removeAll()
            return (r.stream, r.send, r.waiters, p)
        }
        reset.stream?.cancel()
        reset.send?.cancel()
        for w in reset.waiters {
            w.resume(throwing: GatewayClientError.closed)
        }
        for req in reset.pending {
            req.timer.cancel()
            req.continuation.resume(throwing: GatewayClientError.closed)
        }
        streamSession.invalidateAndCancel()
        sendSession.invalidateAndCancel()
    }

    /// Resets in-flight transport timers, queues, and E2E channel state.
    /// Caller must hold `lock`.
    private func resetTransportLocked(
        cancelReconnect: Bool,
        nextChannel: E2EChannel? = nil,
        nextSendURL: URL? = nil
    ) -> (generation: UInt64, stream: Task<Void, Never>?, send: Task<Void, Never>?, waiters: [CheckedContinuation<Void, Error>]) {
        connectGeneration &+= 1
        if cancelReconnect {
            reconnectWorkItem?.cancel()
            reconnectWorkItem = nil
        }
        handshakeWorkItem?.cancel()
        handshakeWorkItem = nil
        authWorkItem?.cancel()
        authWorkItem = nil
        heartbeatTimer?.cancel()
        heartbeatTimer = nil
        e2e = nextChannel
        e2eQueue = []
        outboundQueue = []
        isDrainingSendQueue = false
        authorizedInChannel = false
        sendURL = nextSendURL
        let prevStream = streamTask
        streamTask = nil
        let prevSend = sendTask
        sendTask = nil
        let prevWaiters = connectWaiters
        connectWaiters = []
        return (connectGeneration, prevStream, prevSend, prevWaiters)
    }

    public var isOpen: Bool {
        lock.withLock { state == .open }
    }

    public func updateRendezvous(_ rendezvous: WatchRendezvousConfig) {
        lock.withLock {
            if var creds = self.credentials {
                creds.rendezvous = rendezvous
                self.credentials = creds
            }
        }
    }

    public func connect(credentials: WatchCredentials) async throws {
        guard credentials.isUsable else { throw GatewayClientError.missingCredentials }
        let signer: Ed25519PopSigner
        do {
            signer = try Ed25519PopSigner(popPrivateKeyB64: credentials.popPrivateKey)
        } catch {
            throw GatewayClientError.handshakeFailed("invalid-pop-key")
        }

        lock.withLock {
            let serverChanged =
                self.credentials?.serverPublicKey != credentials.serverPublicKey
                || self.credentials?.profile != credentials.profile
            if serverChanged {
                self.lastSeenSeq.removeAll()
                self.sessionReplayEpoch.removeAll()
                self.replayEpoch = nil
                self.lastTunnelWatermarkAt = 0
                self.lastRendezvousPollAt = .distantPast
            }
            self.credentials = credentials
            self.popSigner = signer
            self.manualClose = false
            self.reconnectAttempt = 0
        }

        try await openSocket(isReconnect: false)
    }

    public func disconnect() {
        let reset = lock.withLock { () -> (stream: Task<Void, Never>?, send: Task<Void, Never>?, waiters: [CheckedContinuation<Void, Error>], pending: [PendingRequest], stateChanged: Bool) in
            manualClose = true
            let r = resetTransportLocked(cancelReconnect: true)
            let p = Array(pending.values)
            pending.removeAll()
            let changed = self.state != .closed
            self.state = .closed
            return (r.stream, r.send, r.waiters, p, changed)
        }
        reset.stream?.cancel()
        reset.send?.cancel()
        for w in reset.waiters {
            w.resume(throwing: GatewayClientError.closed)
        }
        for item in reset.pending {
            item.timer.cancel()
            item.continuation.resume(throwing: GatewayClientError.closed)
        }
        if reset.stateChanged {
            delegate?.gatewayClient(self, didChangeState: .closed, error: nil)
        }
    }

    public func forgetSession(_ sessionId: String) {
        lock.withLock {
            lastSeenSeq.removeValue(forKey: sessionId)
            sessionReplayEpoch.removeValue(forKey: sessionId)
        }
    }

    public func call(
        method: String,
        params: [String: JSONValue] = [:],
        timeoutSeconds: TimeInterval = 25
    ) async throws -> JSONValue {
        let reqId: String = lock.withLock {
            let id = "w\(nextRequestId)"
            nextRequestId += 1
            return id
        }

        let payload: JSONValue = .object([
            "jsonrpc": .string("2.0"),
            "id": .string(reqId),
            "method": .string(method),
            "params": .object(params),
        ])
        let frameData = try payload.encodeData()

        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let timer = DispatchWorkItem { [weak self] in
                    guard let self else { return }
                    let removed = self.lock.withLock { self.pending.removeValue(forKey: reqId) }
                    removed?.continuation.resume(throwing: GatewayClientError.timeout(method))
                }

                let shouldPump: (Bool, UInt64)? = lock.withLock {
                    guard self.streamTask != nil else {
                        return nil
                    }
                    if Task.isCancelled {
                        return nil
                    }
                    self.pending[reqId] = PendingRequest(continuation: continuation, timer: timer)
                    self.workQueue.asyncAfter(deadline: .now() + timeoutSeconds, execute: timer)

                    guard let e2e = self.e2e, e2e.isReady, self.authorizedInChannel else {
                        self.e2eQueue.append(frameData)
                        return (false, self.connectGeneration)
                    }
                    self.outboundQueue.append(frameData)
                    if !self.isDrainingSendQueue {
                        self.isDrainingSendQueue = true
                        return (true, self.connectGeneration)
                    }
                    return (false, self.connectGeneration)
                }

                if let (pump, gen) = shouldPump {
                    if pump {
                        self.startSendPump(generation: gen)
                    }
                } else {
                    timer.cancel()
                    continuation.resume(throwing: Task.isCancelled ? CancellationError() : GatewayClientError.notConnected)
                }
            }
        } onCancel: { [weak self] in
            guard let self else { return }
            let removed = self.lock.withLock { self.pending.removeValue(forKey: reqId) }
            removed?.timer.cancel()
            removed?.continuation.resume(throwing: CancellationError())
        }
    }

    /// Raw JSON-RPC response for server-initiated requests (e.g. srq-* prompts).
    public func respondRaw(id: String, result: [String: JSONValue]) throws {
        let payload: JSONValue = .object([
            "jsonrpc": .string("2.0"),
            "id": .string(id),
            "result": .object(result),
        ])
        let frameData = try payload.encodeData()
        try sendSealedOrQueue(frameData)
    }

    // MARK: - HTTPS Stream lifecycle (TN3135 compliant)

    private func openSocket(isReconnect: Bool, expectedGeneration: UInt64? = nil) async throws {
        let creds: WatchCredentials = try lock.withLock {
            if isReconnect {
                guard !manualClose else { throw GatewayClientError.closed }
                if let expectedGeneration, self.connectGeneration != expectedGeneration {
                    throw GatewayClientError.closed
                }
            }
            guard let c = credentials, c.isUsable else {
                throw GatewayClientError.missingCredentials
            }
            return c
        }

        guard let streamURL = GatewayURLBuilder.buildWatchStreamURL(creds.gatewayUrl),
              let sendEndpoint = GatewayURLBuilder.buildWatchSendURL(creds.gatewayUrl) else {
            setState(.error, error: GatewayClientError.invalidURL.localizedDescription)
            throw GatewayClientError.invalidURL
        }

        let channel: E2EChannel
        do {
            channel = try E2EChannel(serverStaticPublicKeyB64: creds.serverPublicKey)
        } catch {
            setState(.error, error: error.localizedDescription)
            throw GatewayClientError.handshakeFailed("bad-server-key")
        }

        let helloBody = try JSONEncoder().encode(channel.hello())
        let nextState: ConnectionState = isReconnect ? .reconnecting : .connecting

        let reset: (generation: UInt64, stream: Task<Void, Never>?, send: Task<Void, Never>?, waiters: [CheckedContinuation<Void, Error>], pending: [PendingRequest], stateChanged: Bool) = try lock.withLock {
            if isReconnect {
                guard !manualClose else { throw GatewayClientError.closed }
                if let expectedGeneration, self.connectGeneration != expectedGeneration {
                    throw GatewayClientError.closed
                }
            }
            let r = resetTransportLocked(
                cancelReconnect: true,
                nextChannel: channel,
                nextSendURL: sendEndpoint
            )
            let p = Array(pending.values)
            pending.removeAll()
            lastInboundAt = Date()
            let changed = self.state != nextState
            self.state = nextState
            return (r.generation, r.stream, r.send, r.waiters, p, changed)
        }
        let generation = reset.generation
        reset.stream?.cancel()
        reset.send?.cancel()
        for waiter in reset.waiters {
            waiter.resume(throwing: GatewayClientError.closed)
        }
        for item in reset.pending {
            item.timer.cancel()
            item.continuation.resume(throwing: GatewayClientError.closed)
        }

        let hsTimeout = DispatchWorkItem { [weak self] in
            self?.handleHandshakeTimeout(generation: generation)
        }
        let installed: Bool = lock.withLock {
            guard self.connectGeneration == generation else { return false }
            handshakeWorkItem = hsTimeout
            return true
        }
        guard installed else {
            hsTimeout.cancel()
            throw GatewayClientError.closed
        }
        if reset.stateChanged {
            delegate?.gatewayClient(self, didChangeState: nextState, error: nil)
        }

        var request = URLRequest(url: streamURL)
        request.httpMethod = "POST"
        request.httpBody = helloBody
        request.timeoutInterval = 45
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")

        workQueue.asyncAfter(deadline: .now() + 12, execute: hsTimeout)

        let readerTask: Task<Void, Never> = Task { [weak self] in
            guard let self else { return }
            await self.runStreamLoop(request: request, generation: generation)
        }
        lock.withLock {
            if self.connectGeneration == generation {
                self.streamTask = readerTask
            } else {
                readerTask.cancel()
            }
        }

        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                enum ConnectOutcome { case alreadyOpen, superseded, queued }
                let outcome = lock.withLock { () -> ConnectOutcome in
                    if Task.isCancelled || self.connectGeneration != generation || self.streamTask == nil {
                        return .superseded
                    }
                    if self.state == .open && self.authorizedInChannel { return .alreadyOpen }
                    self.connectWaiters.append(cont)
                    return .queued
                }
                switch outcome {
                case .alreadyOpen:
                    cont.resume()
                case .superseded:
                    cont.resume(throwing: GatewayClientError.closed)
                case .queued:
                    break
                }
            }
        } onCancel: {
            let reset = lock.withLock { () -> (stream: Task<Void, Never>?, send: Task<Void, Never>?, waiters: [CheckedContinuation<Void, Error>], pending: [PendingRequest], stateChanged: Bool) in
                guard self.connectGeneration == generation,
                      self.state == .connecting || self.state == .reconnecting else {
                    return (nil, nil, [], [], false)
                }
                let r = self.resetTransportLocked(cancelReconnect: false)
                let p = Array(self.pending.values)
                self.pending.removeAll()
                self.state = .closed
                return (r.stream, r.send, r.waiters, p, true)
            }
            reset.stream?.cancel()
            reset.send?.cancel()
            for w in reset.waiters {
                w.resume(throwing: CancellationError())
            }
            for req in reset.pending {
                req.timer.cancel()
                req.continuation.resume(throwing: CancellationError())
            }
            if reset.stateChanged {
                delegate?.gatewayClient(self, didChangeState: .closed, error: nil)
            }
        }
    }

    private func runStreamLoop(request: URLRequest, generation: UInt64) async {
        do {
            let (bytes, response) = try await streamSession.bytes(for: request)
            guard let http = response as? HTTPURLResponse else {
                handleSocketDrop(generation: generation, error: GatewayClientError.closed)
                return
            }
            guard http.statusCode == 200 else {
                let err = GatewayClientError.rpcError(
                    code: http.statusCode,
                    message: "Server error: HTTP \(http.statusCode)"
                )
                handleSocketDrop(generation: generation, error: err)
                return
            }

            for try await rawLine in bytes.lines {
                if Task.isCancelled { return }
                let active = lock.withLock { self.connectGeneration == generation }
                guard active else { return }
                lock.withLock { self.lastInboundAt = Date() }

                let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
                if line.isEmpty || line.hasPrefix(":") {
                    continue
                }
                guard line.hasPrefix("data:") else {
                    continue
                }
                let payload = String(line.dropFirst(5)).trimmingCharacters(in: .whitespaces)
                if !payload.isEmpty {
                    handleRawPayload(payload, generation: generation)
                }
            }

            if !Task.isCancelled {
                handleSocketDrop(generation: generation, error: GatewayClientError.closed)
            }
        } catch {
            if Task.isCancelled { return }
            handleSocketDrop(generation: generation, error: error)
        }
    }

    private func startSendPump(generation: UInt64) {
        let pumpTask: Task<Void, Never> = Task { [weak self] in
            guard let self else { return }
            await self.drainSendQueue(generation: generation)
        }
        lock.withLock {
            if self.connectGeneration == generation {
                self.sendTask = pumpTask
            } else {
                pumpTask.cancel()
            }
        }
    }

    private func drainSendQueue(generation: UInt64) async {
        while !Task.isCancelled {
            let batch: (URL, String, [E2EData])? = lock.withLock {
                guard self.connectGeneration == generation else {
                    return nil
                }
                guard let url = self.sendURL,
                      let ch = self.e2e,
                      ch.isReady,
                      let sid = ch.sid else {
                    self.isDrainingSendQueue = false
                    return nil
                }
                guard !self.outboundQueue.isEmpty else {
                    self.isDrainingSendQueue = false
                    return nil
                }
                let count = min(self.outboundQueue.count, 32)
                let slice = Array(self.outboundQueue.prefix(count))
                self.outboundQueue.removeFirst(count)
                var sealedFrames: [E2EData] = []
                sealedFrames.reserveCapacity(slice.count)
                for item in slice {
                    guard let sealed = try? ch.seal(plaintext: item) else {
                        self.isDrainingSendQueue = false
                        return nil
                    }
                    sealedFrames.append(sealed)
                }
                return (url, sid, sealedFrames)
            }

            guard let (url, sid, frames) = batch else {
                return
            }

            struct SendBatch: Encodable {
                let sid: String
                let frames: [E2EData]
            }

            do {
                let body = try JSONEncoder().encode(SendBatch(sid: sid, frames: frames))
                var req = URLRequest(url: url)
                req.httpMethod = "POST"
                req.httpBody = body
                req.timeoutInterval = 15
                req.setValue("application/json", forHTTPHeaderField: "Content-Type")

                let (_, resp) = try await sendSession.data(for: req)
                guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                    let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
                    handleSocketDrop(
                        generation: generation,
                        error: GatewayClientError.rpcError(code: code, message: "Send failed (HTTP \(code))")
                    )
                    return
                }
            } catch {
                if Task.isCancelled { return }
                handleSocketDrop(generation: generation, error: error)
                return
            }
        }
    }

    private func handleRawPayload(_ raw: String, generation: UInt64) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("{"), let data = trimmed.data(using: .utf8) else {
            failClosed(reason: "frame-rejected", generation: generation)
            return
        }

        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = obj["type"] as? String else {
            failClosed(reason: "frame-rejected", generation: generation)
            return
        }

        let lookup: (isCurrent: Bool, channel: E2EChannel?) = lock.withLock {
            guard self.connectGeneration == generation else { return (false, nil) }
            return (true, self.e2e)
        }
        guard lookup.isCurrent else { return }
        guard let channel = lookup.channel else {
            failClosed(reason: "channel-missing", generation: generation)
            return
        }

        if type == "e2e.ready", !channel.isReady {
            do {
                let ready = try JSONDecoder().decode(E2EReady.self, from: data)
                let res = try channel.complete(ready)
                let stillCurrent: Bool = lock.withLock {
                    guard self.connectGeneration == generation else { return false }
                    handshakeWorkItem?.cancel()
                    handshakeWorkItem = nil
                    return true
                }
                guard stillCurrent else { return }
                sendInChannelAuth(sid: res.sid, generation: generation)
            } catch {
                failClosed(reason: "handshake-rejected", generation: generation)
            }
            return
        }

        if type == "e2e.data", channel.isReady {
            do {
                let envelope = try JSONDecoder().decode(E2EData.self, from: data)
                let plainData = try channel.open(envelope)
                let frame = try JSONValue.parse(data: plainData)
                handleParsedFrame(frame, generation: generation)
            } catch {
                failClosed(reason: "frame-rejected", generation: generation)
            }
            return
        }

        failClosed(reason: "frame-rejected", generation: generation)
    }

    private func sendInChannelAuth(sid: String, generation: UInt64) {
        let info: (WatchCredentials, Ed25519PopSigner)? = lock.withLock {
            guard self.connectGeneration == generation,
                  let creds = self.credentials,
                  let signer = self.popSigner else { return nil }
            return (creds, signer)
        }
        guard let (creds, signer) = info else { return }

        do {
            let sig = try signer.sign(sid: sid, token: creds.sessionToken)
            let authPayload: JSONValue = .object([
                "type": .string("auth.token"),
                "token": .string(creds.sessionToken),
                "sig": .string(sig),
            ])
            let authData = try authPayload.encodeData()

            let authTimeout = DispatchWorkItem { [weak self] in
                guard let self else { return }
                let stillUnauthed = self.lock.withLock {
                    self.connectGeneration == generation && !self.authorizedInChannel
                }
                if stillUnauthed {
                    self.handleSocketDrop(
                        generation: generation,
                        error: GatewayClientError.timeout("auth.ok")
                    )
                }
            }
            let shouldPump: Bool = lock.withLock {
                guard self.connectGeneration == generation else { return false }
                authWorkItem = authTimeout
                self.outboundQueue.insert(authData, at: 0)
                if !self.isDrainingSendQueue {
                    self.isDrainingSendQueue = true
                    return true
                }
                return false
            }
            workQueue.asyncAfter(deadline: .now() + 10, execute: authTimeout)
            if shouldPump {
                startSendPump(generation: generation)
            }
        } catch {
            failClosed(reason: "auth-send-failed", generation: generation)
        }
    }

    private func handleParsedFrame(_ frame: JSONValue, generation: UInt64) {
        if let type = frame["type"]?.stringValue {
            if type == "auth.ok" {
                let outcome: (waiters: [CheckedContinuation<Void, Error>], shouldPump: Bool, stateChanged: Bool)? = lock.withLock {
                    guard self.connectGeneration == generation else { return nil }
                    authorizedInChannel = true
                    reconnectAttempt = 0
                    authWorkItem?.cancel()
                    authWorkItem = nil
                    let changed = self.state != .open
                    self.state = .open
                    let w = connectWaiters
                    connectWaiters = []
                    let q = e2eQueue
                    e2eQueue = []
                    if !q.isEmpty {
                        self.outboundQueue.append(contentsOf: q)
                    }
                    let pump = !self.outboundQueue.isEmpty && !self.isDrainingSendQueue
                    if pump {
                        self.isDrainingSendQueue = true
                    }
                    return (w, pump, changed)
                }
                guard let outcome else { return }
                if outcome.stateChanged {
                    delegate?.gatewayClient(self, didChangeState: .open, error: nil)
                }
                startHeartbeat(generation: generation)
                if outcome.shouldPump {
                    startSendPump(generation: generation)
                }
                for w in outcome.waiters { w.resume() }
                replayMissedSessions(generation: generation)
                return
            }

            if type == "auth.fail" {
                if frame["reason"]?.stringValue == "upstream" {
                    handleSocketDrop(generation: generation, error: GatewayClientError.closed)
                    return
                }
                failClosed(reason: "auth-rejected", generation: generation, isAuthError: true)
                return
            }
        }

        if let idVal = frame["id"], (frame["result"] != nil || frame["error"] != nil) {
            let idStr = idVal.stringValue ?? idVal.intValue.map(String.init) ?? ""
            let entry = lock.withLock { pending.removeValue(forKey: idStr) }
            guard let entry else { return }
            entry.timer.cancel()

            if let errObj = frame["error"]?.objectValue {
                let msg = errObj["message"]?.stringValue ?? "Gateway RPC error"
                let code = errObj["code"]?.intValue
                entry.continuation.resume(throwing: GatewayClientError.rpcError(code: code, message: msg))
            } else {
                let res = frame["result"] ?? .null
                if let sid = res["session_id"]?.stringValue, !sid.isEmpty {
                    lock.withLock {
                        guard self.connectGeneration == generation else { return }
                        if let epoch = res["replay_epoch"]?.stringValue, !epoch.isEmpty {
                            sessionReplayEpoch[sid] = epoch
                        }
                        if let seq = res["last_sequence"]?.intValue, seq > (lastSeenSeq[sid] ?? 0) {
                            lastSeenSeq[sid] = seq
                        }
                    }
                }
                entry.continuation.resume(returning: res)
            }
            return
        }

        guard lock.withLock({ self.connectGeneration == generation }) else { return }

        if let idVal = frame["id"], let method = frame["method"]?.stringValue {
            let reqId = idVal.stringValue ?? idVal.intValue.map(String.init) ?? ""
            let params = frame["params"]?.objectValue ?? [:]
            let sid = params["session_id"]?.stringValue

            if method == "approval" || method == "approval.request" {
                let approvalReqId = params["request_id"]?.stringValue ?? reqId
                if let sid, !approvalReqId.isEmpty {
                    Task { [weak self] in
                        _ = try? await self?.call(method: "approval.received", params: [
                            "session_id": .string(sid),
                            "request_id": .string(approvalReqId),
                        ])
                    }
                }
                var merged = params
                merged["prompt_id"] = .string(params["prompt_id"]?.stringValue ?? reqId)
                merged["request_id"] = .string(approvalReqId)
                emitEvent(GatewayEvent(type: "approval.request", sessionId: sid, payload: .object(merged)))
            } else if method == "clarify" || method == "clarify.request" {
                var merged = params
                merged["prompt_id"] = .string(params["prompt_id"]?.stringValue ?? reqId)
                merged["request_id"] = .string(reqId)
                if merged["question"] == nil,
                   let firstQ = params["questions"]?.arrayValue?.first?.objectValue {
                    if let q = firstQ["question"] { merged["question"] = q }
                    if let qid = firstQ["qid"] { merged["qid"] = qid }
                    if let ch = firstQ["choices"] { merged["choices"] = ch }
                    if let ms = firstQ["multi_select"] { merged["multi_select"] = ms }
                }
                emitEvent(GatewayEvent(type: "clarify.request", sessionId: sid, payload: .object(merged)))
            }
            return
        }

        if frame["method"]?.stringValue == "request.cancel", let params = frame["params"]?.objectValue {
            let m = params["method"]?.stringValue
            let sid = params["session_id"]?.stringValue
            let pid = params["id"]?.stringValue ?? ""
            if m == "approval" {
                emitEvent(GatewayEvent(type: "approval.settled", sessionId: sid, payload: .object(["prompt_id": .string(pid)])))
            } else if m == "clarify" {
                emitEvent(GatewayEvent(type: "clarify.settled", sessionId: sid, payload: .object(["prompt_id": .string(pid)])))
            }
            return
        }

        if frame["method"]?.stringValue == "event", let evObj = frame["params"]?.objectValue {
            processGatewayEvent(evObj, replayed: false, expectedGeneration: generation)
        }
    }

    private func processGatewayEvent(
        _ evObj: [String: JSONValue],
        replayed: Bool,
        expectedGeneration: UInt64
    ) {
        guard let type = evObj["type"]?.stringValue else { return }
        guard lock.withLock({ self.connectGeneration == expectedGeneration }) else { return }
        let sid = evObj["session_id"]?.stringValue
        let execGen = evObj["execution_generation"]?.intValue
        let seq = evObj["seq"]?.intValue
        let epoch = evObj["replay_epoch"]?.stringValue
        let payload = evObj["payload"] ?? .object([:])

        if type == "gateway.ready" {
            let nextEpoch = payload["replay_epoch"]?.stringValue ?? epoch
            let readyOutcome: (isCurrent: Bool, gaps: [String]) = lock.withLock {
                guard self.connectGeneration == expectedGeneration else { return (false, []) }
                var gaps = [String]()
                if let prev = replayEpoch, let next = nextEpoch, prev != next {
                    gaps = Array(lastSeenSeq.keys)
                    lastSeenSeq.removeAll()
                }
                if let next = nextEpoch, !next.isEmpty {
                    replayEpoch = next
                }
                return (true, gaps)
            }
            guard readyOutcome.isCurrent else { return }
            for s in readyOutcome.gaps {
                delegate?.gatewayClient(self, didDetectReplayGap: s)
            }
        }

        if type == "session.replay_gap", let sid {
            let stillCurrent: Bool = lock.withLock {
                guard self.connectGeneration == expectedGeneration else { return false }
                if let ep = payload["replay_epoch"]?.stringValue, !ep.isEmpty {
                    sessionReplayEpoch[sid] = ep
                }
                return true
            }
            guard stillCurrent else { return }
            delegate?.gatewayClient(self, didDetectReplayGap: sid)
            return
        }

        if let sid, let epoch, !epoch.isEmpty {
            let stillCurrent: Bool = lock.withLock {
                guard self.connectGeneration == expectedGeneration else { return false }
                sessionReplayEpoch[sid] = epoch
                return true
            }
            guard stillCurrent else { return }
        }

        if let sid, let seq {
            let skip = lock.withLock { () -> Bool in
                guard self.connectGeneration == expectedGeneration else { return true }
                let prev = lastSeenSeq[sid] ?? 0
                if seq <= prev && replayed { return true }
                if seq > prev { lastSeenSeq[sid] = seq }
                return false
            }
            if skip { return }
        }

        guard lock.withLock({ self.connectGeneration == expectedGeneration }) else { return }
        emitEvent(GatewayEvent(
            type: type,
            sessionId: sid,
            executionGeneration: execGen,
            seq: seq,
            replayEpoch: epoch,
            replayed: replayed,
            payload: payload
        ))
    }

    private func replayMissedSessions(generation: UInt64) {
        let targets: [(String, Int, String?)] = lock.withLock {
            guard self.connectGeneration == generation else { return [] }
            return lastSeenSeq.map { ($0.key, $0.value, sessionReplayEpoch[$0.key] ?? replayEpoch) }
        }
        guard !targets.isEmpty else { return }
        Task { [weak self] in
            guard let self else { return }
            for (sid, since, ep) in targets {
                let isStillCurrent = self.lock.withLock {
                    self.connectGeneration == generation && !self.manualClose
                }
                guard isStillCurrent else { return }
                var params: [String: JSONValue] = [
                    "session_id": .string(sid),
                    "last_seen": .number(Double(since)),
                ]
                if let ep { params["replay_epoch"] = .string(ep) }
                do {
                    let res = try await self.call(method: "session.events.since", params: params, timeoutSeconds: 12)
                    guard self.lock.withLock({ self.connectGeneration == generation && !self.manualClose }) else {
                        return
                    }
                    if res["truncated"]?.boolValue == true {
                        self.forgetSession(sid)
                        self.delegate?.gatewayClient(self, didDetectReplayGap: sid)
                        continue
                    }
                    for ev in res["events"]?.arrayValue ?? [] {
                        if let obj = ev.objectValue {
                            self.processGatewayEvent(obj, replayed: true, expectedGeneration: generation)
                        }
                    }
                } catch {
                    guard self.lock.withLock({ self.connectGeneration == generation && !self.manualClose }) else {
                        return
                    }
                    self.forgetSession(sid)
                    self.delegate?.gatewayClient(self, didDetectReplayGap: sid)
                }
            }
        }
    }

    private func sendSealedOrQueue(_ frameData: Data) throws {
        let pumpGen: UInt64? = try lock.withLock {
            guard self.streamTask != nil else { throw GatewayClientError.notConnected }
            guard let ch = self.e2e, ch.isReady, self.authorizedInChannel else {
                self.e2eQueue.append(frameData)
                return nil
            }
            self.outboundQueue.append(frameData)
            if !self.isDrainingSendQueue {
                self.isDrainingSendQueue = true
                return self.connectGeneration
            }
            return nil
        }
        if let gen = pumpGen {
            startSendPump(generation: gen)
        }
    }

    private func handleHandshakeTimeout(generation: UInt64) {
        let stillConnecting = lock.withLock {
            self.connectGeneration == generation && !(self.e2e?.isReady ?? false)
        }
        if stillConnecting {
            handleSocketDrop(generation: generation, error: GatewayClientError.timeout("e2e.ready"))
        }
    }

    private func failClosed(reason: String, generation: UInt64, isAuthError: Bool = false) {
        let err: GatewayClientError = isAuthError ? .authRejected : .handshakeFailed(reason)
        let reset: (waiters: [CheckedContinuation<Void, Error>], pending: [PendingRequest], stream: Task<Void, Never>?, send: Task<Void, Never>?)? = lock.withLock {
            guard self.connectGeneration == generation else { return nil }
            manualClose = true
            let r = resetTransportLocked(cancelReconnect: true)
            let p = Array(pending.values)
            pending.removeAll()
            self.state = .error
            return (r.waiters, p, r.stream, r.send)
        }
        guard let reset else { return }
        reset.stream?.cancel()
        reset.send?.cancel()
        for w in reset.waiters { w.resume(throwing: err) }
        for item in reset.pending {
            item.timer.cancel()
            item.continuation.resume(throwing: err)
        }
        delegate?.gatewayClient(self, didChangeState: .error, error: err.localizedDescription)
    }

    private func handleSocketDrop(generation: UInt64, error: Error) {
        let drop: (nextGen: UInt64, shouldReconnect: Bool, waiters: [CheckedContinuation<Void, Error>], pending: [PendingRequest], creds: WatchCredentials?, stream: Task<Void, Never>?, send: Task<Void, Never>?, closedStateChanged: Bool)? = lock.withLock {
            guard self.connectGeneration == generation else { return nil }
            let r = resetTransportLocked(cancelReconnect: false)
            let p = Array(pending.values)
            pending.removeAll()
            let shouldReconnect = !manualClose && credentials != nil
            let closedChanged = !shouldReconnect && self.state != .closed
            if !shouldReconnect {
                self.state = .closed
            }
            return (r.generation, shouldReconnect, r.waiters, p, credentials, r.stream, r.send, closedChanged)
        }
        guard let drop else { return }
        drop.stream?.cancel()
        drop.send?.cancel()
        for w in drop.waiters { w.resume(throwing: error) }
        for item in drop.pending {
            item.timer.cancel()
            item.continuation.resume(throwing: GatewayClientError.closed)
        }

        if drop.shouldReconnect {
            scheduleReconnect(creds: drop.creds, expectedGeneration: drop.nextGen)
        } else if drop.closedStateChanged {
            delegate?.gatewayClient(self, didChangeState: .closed, error: nil)
        }
    }

    private func scheduleReconnect(creds: WatchCredentials?, expectedGeneration: UInt64) {
        let transition: (attempt: Int, stateChanged: Bool)? = lock.withLock {
            guard self.connectGeneration == expectedGeneration, !self.manualClose else { return nil }
            let a = reconnectAttempt
            reconnectAttempt += 1
            let changed = self.state != .reconnecting
            self.state = .reconnecting
            return (a, changed)
        }
        guard let transition else { return }
        let delay = min(1.0 * pow(1.8, Double(transition.attempt)), 20.0)
        if transition.stateChanged {
            delegate?.gatewayClient(self, didChangeState: .reconnecting, error: nil)
        }

        if let creds, let rdv = creds.rendezvous, RendezvousVerifier.isTryCloudflareURL(creds.gatewayUrl) {
            Task { [weak self] in
                await self?.pollRendezvousIfDue(creds: creds, rdv: rdv)
            }
        }

        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            let canRetry = self.lock.withLock {
                self.connectGeneration == expectedGeneration && !self.manualClose && self.credentials != nil
            }
            guard canRetry else { return }
            Task {
                _ = try? await self.openSocket(
                    isReconnect: true,
                    expectedGeneration: expectedGeneration
                )
            }
        }
        let installed: Bool = lock.withLock {
            guard self.connectGeneration == expectedGeneration, !self.manualClose else { return false }
            reconnectWorkItem?.cancel()
            reconnectWorkItem = item
            return true
        }
        if installed {
            workQueue.asyncAfter(deadline: .now() + delay, execute: item)
        } else {
            item.cancel()
        }
    }

    private func pollRendezvousIfDue(creds: WatchCredentials, rdv: WatchRendezvousConfig) async {
        let due: Bool = lock.withLock {
            if Date().timeIntervalSince(lastRendezvousPollAt) < 20 { return false }
            lastRendezvousPollAt = Date()
            return true
        }
        guard due else { return }
        let base = rdv.base.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard base.lowercased().hasPrefix("https://"),
              let url = URL(string: "\(base)/\(rdv.topic)/json?poll=1&since=24h") else { return }
        var req = URLRequest(url: url)
        req.timeoutInterval = 6
        guard let (data, resp) = try? await sendSession.data(for: req),
              let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode),
              let text = String(data: data, encoding: .utf8) else {
            return
        }

        var newest: RendezvousVerifier.Announcement?
        for line in text.split(separator: "\n") {
            guard let lineData = String(line).data(using: .utf8),
                  let outer = try? JSONSerialization.jsonObject(with: lineData) as? [String: Any],
                  let msg = outer["message"] as? String,
                  let ann = RendezvousVerifier.openRendezvousPayload(secret: rdv.key, rawMessage: msg) else {
                continue
            }
            guard RendezvousVerifier.verifyTunnelPushFresh(
                url: ann.url,
                sig2: ann.sig2,
                at: ann.at,
                deviceToken: rdv.key
            ) else { continue }

            if newest.map({ ann.at > $0.at }) ?? true {
                newest = ann
            }
        }

        guard let best = newest else { return }
        let watermarkKey = "hermes.watch.rdv.watermark.\(rdv.topic)"
        let persistedWatermark = UserDefaults.standard.double(forKey: watermarkKey)
        let rotated: Bool = lock.withLock {
            guard !manualClose,
                  credentials?.serverPublicKey == creds.serverPublicKey,
                  credentials?.profile == creds.profile,
                  credentials?.rendezvous?.topic == rdv.topic else {
                return false
            }
            let floorAt = max(lastTunnelWatermarkAt, persistedWatermark)
            guard best.at > floorAt,
                  best.url.lowercased() != credentials?.gatewayUrl.lowercased() else {
                return false
            }
            lastTunnelWatermarkAt = best.at
            credentials?.gatewayUrl = best.url
            return true
        }
        if rotated {
            UserDefaults.standard.set(best.at, forKey: watermarkKey)
            delegate?.gatewayClient(
                self,
                didRotateTunnelURL: best.url,
                serverPublicKey: creds.serverPublicKey,
                profile: creds.profile
            )
        }
    }

    private func startHeartbeat(generation: UInt64) {
        let timer = DispatchSource.makeTimerSource(queue: workQueue)
        timer.schedule(deadline: .now() + 25, repeating: 25)
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            let shouldPing = self.lock.withLock {
                self.connectGeneration == generation &&
                self.state == .open &&
                Date().timeIntervalSince(self.lastInboundAt) >= 20
            }
            guard shouldPing else { return }
            Task {
                do {
                    _ = try await self.call(method: "ping", params: [:], timeoutSeconds: 10)
                } catch {
                    self.handleSocketDrop(generation: generation, error: error)
                }
            }
        }
        let installed: Bool = lock.withLock {
            guard self.connectGeneration == generation && self.state == .open else {
                return false
            }
            heartbeatTimer?.cancel()
            heartbeatTimer = timer
            return true
        }
        if installed {
            timer.resume()
        } else {
            timer.cancel()
        }
    }

    private func setState(_ next: ConnectionState, error: String?) {
        let changed = lock.withLock { () -> Bool in
            if state == next && error == nil { return false }
            state = next
            return true
        }
        if changed {
            delegate?.gatewayClient(self, didChangeState: next, error: error)
        }
    }

    private func emitEvent(_ event: GatewayEvent) {
        delegate?.gatewayClient(self, didReceiveEvent: event)
    }
}
