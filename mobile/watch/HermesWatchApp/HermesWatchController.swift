import Foundation
import ImageIO
import SwiftUI
import UIKit
import WatchKit

@MainActor
final class HermesWatchController: ObservableObject {
    @Published var credentials: WatchCredentials?
    @Published var connectionState: ConnectionState = .idle
    @Published var connectionError: String?
    @Published var state = WatchChatState()
    @Published var isLoadingSessions = false
    @Published var isLoadingOlder = false
    @Published var isSwitchingSession = false
    @Published var slashCompletions: [SlashCompletionItem] = []
    @Published var previewImages: [String: UIImage] = [:]
    @Published var loadingPreviews: Set<String> = []
    @Published var failedPreviews: Set<String> = []
    @Published var selectedTab: Int = 1 // 0 = Sessions, 1 = Chat, 2 = Tools/Settings
    @Published var inFlightApprovalPromptId: String?

    private let client = HermesGatewayClient()
    private var bridgeDelegate: ClientDelegateProxy?
    private var connectTask: Task<Void, Never>?
    private var inactiveDisconnectTask: Task<Void, Never>?
    private var isSceneActive = false
    private var switchNonce: UInt64 = 0
    private var sessionsLoadNonce: UInt64 = 0
    private var inFlightClarifyKey: String?
    private var previewImageOrder: [String] = []
    private static let maxPreviewImages = 12
    private static let supportedPreviewImageExts: Set<String> = [
        "png", "jpg", "jpeg", "webp", "gif", "heic", "heif"
    ]

    init() {
        state.pinnedSessionIds = WatchKeychainStore.loadPinnedSessionIds()
        let proxy = ClientDelegateProxy(owner: self)
        self.bridgeDelegate = proxy
        client.delegate = proxy

        WatchSessionManager.shared.onReceiveCredentials = { [weak self] creds in
            self?.applySyncedCredentials(creds)
        }
        WatchSessionManager.shared.onClearCredentials = { [weak self] in
            self?.resetCredentials(markLocalClear: false)
        }
        WatchSessionManager.shared.activate()

        if let stored = WatchKeychainStore.loadCredentials() {
            self.credentials = stored
        } else {
            WatchSessionManager.shared.requestSyncFromPhone()
        }
    }

    var isPaired: Bool {
        credentials?.isUsable ?? false
    }

    var activeProfile: String {
        credentials?.profile ?? "default"
    }

    // MARK: - Pairing & Connection

    private func clearSessionScopeState() {
        switchNonce &+= 1
        sessionsLoadNonce &+= 1
        inFlightApprovalPromptId = nil
        inFlightClarifyKey = nil
        inactiveDisconnectTask?.cancel()
        inactiveDisconnectTask = nil
        connectTask?.cancel()
        connectTask = nil
        client.disconnect()
        WatchKeychainStore.saveLastSessionId(nil)
        WatchKeychainStore.savePinnedSessionIds([])
        state = WatchChatState()
        isSwitchingSession = false
        isLoadingSessions = false
        isLoadingOlder = false
        slashCompletions = []
        previewImages.removeAll()
        previewImageOrder.removeAll()
        loadingPreviews.removeAll()
        failedPreviews.removeAll()
        connectionState = .idle
    }

    func applySyncedCredentials(_ creds: WatchCredentials) {
        let prev = credentials
        let changed = creds != prev
        let serverScopeChanged =
            prev != nil && (
                prev?.serverPublicKey != creds.serverPublicKey
                || prev?.profile != creds.profile
            )
        if serverScopeChanged {
            clearSessionScopeState()
        }
        credentials = creds
        WatchKeychainStore.saveCredentials(creds)
        connectionError = nil
        if isSceneActive && (changed || connectionState != .open) {
            WKInterfaceDevice.current().play(.notification)
            connectNow()
        }
    }

    func requestPhoneSync() {
        WatchSessionManager.shared.requestSyncFromPhone()
        WKInterfaceDevice.current().play(.click)
    }

    func resetCredentials(markLocalClear: Bool = true) {
        clearSessionScopeState()
        if markLocalClear {
            WatchSessionManager.shared.markLocalClear()
        }
        WatchKeychainStore.clearCredentials()
        credentials = nil
        connectionError = nil
    }

    func connectNow() {
        guard let creds = credentials, creds.isUsable else { return }
        connectTask?.cancel()
        connectTask = Task { [weak self] in
            guard let self else { return }
            do {
                try await self.client.connect(credentials: creds)
                guard !Task.isCancelled,
                      self.isSceneActive,
                      self.credentials == creds,
                      self.client.isOpen else {
                    return
                }
                self.connectionState = .open
                self.connectionError = nil
                await self.bootstrapAfterConnect()
            } catch {
                guard !Task.isCancelled, self.isSceneActive else { return }
                self.connectionError = error.localizedDescription
            }
        }
    }

    func handleBecomeActive() {
        isSceneActive = true
        inactiveDisconnectTask?.cancel()
        inactiveDisconnectTask = nil
        guard isPaired else {
            WatchSessionManager.shared.requestSyncFromPhone()
            return
        }
        if connectionState != .open && connectionState != .connecting {
            connectNow()
        } else if connectionState == .open {
            Task { await refreshWorkers() }
        }
    }

    func handleBecomeInactive() {
        isSceneActive = false
        inactiveDisconnectTask?.cancel()
        inactiveDisconnectTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            guard let self, !Task.isCancelled, !self.isSceneActive else { return }
            self.disconnectForSleep()
        }
    }

    func handleEnterBackground() {
        isSceneActive = false
        inactiveDisconnectTask?.cancel()
        inactiveDisconnectTask = nil
        disconnectForSleep()
    }

    private func disconnectForSleep() {
        connectTask?.cancel()
        connectTask = nil
        client.disconnect()
        if connectionState != .idle {
            connectionState = .closed
        }
    }

    private var isBootstrapping = false

    private func bootstrapAfterConnect() async {
        guard !isBootstrapping else { return }
        isBootstrapping = true
        defer { isBootstrapping = false }
        let capturedServerKey = credentials?.serverPublicKey
        let capturedProfile = credentials?.profile
        Task { [weak self] in
            guard let self else { return }
            if let rdv = try? await self.client.call(method: "rendezvous.info", params: [:]),
               let base = rdv["base"]?.stringValue, base.lowercased().hasPrefix("https://"),
               let topic = rdv["topic"]?.stringValue, topic.count >= 16,
               let key = rdv["key"]?.stringValue, key.count >= 16 {
                if var creds = self.credentials,
                   creds.serverPublicKey == capturedServerKey,
                   creds.profile == capturedProfile {
                    let rdvConfig = WatchRendezvousConfig(base: base, topic: topic, key: key)
                    creds.rendezvous = rdvConfig
                    self.credentials = creds
                    self.client.updateRendezvous(rdvConfig)
                    WatchKeychainStore.saveCredentials(creds)
                }
            }
        }

        async let sessionsTask: Void = loadSessions()
        async let modelsTask: Void = refreshModelInventory()
        _ = await (sessionsTask, modelsTask)

        guard !Task.isCancelled,
              credentials?.serverPublicKey == capturedServerKey,
              credentials?.profile == capturedProfile else {
            return
        }

        if let active = state.storedSessionId ?? state.activeSessionId {
            await resumeSession(id: active)
        } else if let lastId = WatchKeychainStore.loadLastSessionId(),
                  state.sessions.contains(where: { $0.id == lastId || $0.resolvedId == lastId }) {
            await resumeSession(id: lastId)
        } else if let firstChat = state.sessions.first(where: { !$0.isCron }) {
            await resumeSession(id: firstChat.id)
        }
    }

    // MARK: - Sessions

    func loadSessions(query: String? = nil) async {
        guard connectionState == .open else { return }
        let capturedServerKey = credentials?.serverPublicKey
        let capturedProfile = credentials?.profile
        sessionsLoadNonce &+= 1
        let myNonce = sessionsLoadNonce
        isLoadingSessions = true
        defer {
            if sessionsLoadNonce == myNonce,
               credentials?.serverPublicKey == capturedServerKey,
               credentials?.profile == capturedProfile {
                isLoadingSessions = false
            }
        }
        var params: [String: JSONValue] = [
            "profile": .string(activeProfile),
            "scope": .string("stored"),
            "picker": .bool(true),
            "limit": .number(60),
        ]
        if let q = query?.trimmingCharacters(in: .whitespacesAndNewlines), !q.isEmpty {
            params["query"] = .string(q)
        }
        do {
            let res = try await client.call(method: "session.list", params: params)
            guard sessionsLoadNonce == myNonce,
                  credentials?.serverPublicKey == capturedServerKey,
                  credentials?.profile == capturedProfile else {
                return
            }
            let rows = (res["sessions"]?.arrayValue ?? []).compactMap { SessionListRow.from($0) }
            state.sessions = rows
        } catch {
            guard sessionsLoadNonce == myNonce,
                  credentials?.serverPublicKey == capturedServerKey,
                  credentials?.profile == capturedProfile else {
                return
            }
            state.lastError = error.localizedDescription
        }
    }

    func resumeSession(id: String) async {
        guard connectionState == .open else { return }
        switchNonce &+= 1
        let myNonce = switchNonce
        isSwitchingSession = true
        state.lastError = nil
        defer {
            if switchNonce == myNonce {
                isSwitchingSession = false
            }
        }

        if let prevId = state.activeSessionId, let prevSub = state.subscriptionId, prevId != id {
            client.forgetSession(prevId)
            Task {
                _ = try? await client.call(method: "session.detach", params: [
                    "session_id": .string(prevId),
                    "subscription_id": .string(prevSub),
                ])
            }
        }

        do {
            let res = try await callResumeWithFallback(sessionId: id)
            guard switchNonce == myNonce else { return }
            let sid = res["session_id"]?.stringValue ?? id
            state.activeSessionId = sid
            state.storedSessionId = res["stored_session_id"]?.stringValue ?? sid
            state.subscriptionId = res["subscription_id"]?.stringValue
            WatchKeychainStore.saveLastSessionId(sid)

            var info = SessionLiveInfo.from(res["info"])
            if let rev = res["revision"]?.intValue { info.revision = rev }
            if let gen = res["execution_generation"]?.intValue { info.executionGeneration = gen }
            if let title = res["title"]?.stringValue, !title.isEmpty { info.title = title }
            if let running = res["running"]?.boolValue { info.running = running }
            state.sessionInfo = info
            state.isStreaming = info.running || (res["inflight"]?["streaming"]?.boolValue ?? false)

            hydratePendingPrompts(from: res)

            let inlineRows = res["messages"]?.arrayValue ?? []
            if !inlineRows.isEmpty {
                state.messages = TranscriptMapper.mapRows(inlineRows)
                state.olderMessagesCursor = nil
            } else {
                await loadLatestTranscript(sessionId: sid)
                guard switchNonce == myNonce else { return }
            }

            if let inflightText = res["inflight"]?["assistant"]?.stringValue, !inflightText.isEmpty {
                if state.messages.last?.streaming != true {
                    state.messages.append(ChatMessageItem(
                        id: "inflight-\(sid)",
                        role: "assistant",
                        text: inflightText,
                        streaming: true,
                        previewFileNames: TranscriptMapper.extractPreviewFileNames(from: inflightText)
                    ))
                }
            }
            selectedTab = 1
            await refreshWorkers()
        } catch {
            if switchNonce == myNonce {
                state.lastError = error.localizedDescription
            }
        }
    }

    private func callResumeWithFallback(sessionId: String) async throws -> JSONValue {
        do {
            return try await client.call(method: "session.resume", params: [
                "session_id": .string(sessionId),
                "profile": .string(activeProfile),
                "defer_history": .bool(true),
                "omit_messages": .bool(true),
            ])
        } catch {
            return try await client.call(method: "session.resume", params: [
                "session_id": .string(sessionId),
                "profile": .string(activeProfile),
            ])
        }
    }

    private func loadLatestTranscript(sessionId: String, clearOnError: Bool = true) async {
        let myNonce = switchNonce
        do {
            let res = try await client.call(method: "session.transcript", params: [
                "session_id": .string(sessionId),
                "profile": .string(activeProfile),
                "limit": .number(30),
                "order": .string("latest"),
            ])
            guard switchNonce == myNonce,
                  state.activeSessionId == sessionId || state.storedSessionId == sessionId else { return }
            let rows = res["rows"]?.arrayValue ?? []
            state.messages = TranscriptMapper.mapRows(rows)
            state.olderMessagesCursor = res["next_cursor"]?.stringValue
        } catch {
            guard clearOnError, switchNonce == myNonce else { return }
            state.messages = []
            state.olderMessagesCursor = nil
        }
    }

    func loadOlderMessages() async {
        guard connectionState == .open,
              let sid = state.activeSessionId,
              let cursor = state.olderMessagesCursor,
              !isLoadingOlder else { return }
        let myNonce = switchNonce
        isLoadingOlder = true
        defer {
            if switchNonce == myNonce {
                isLoadingOlder = false
            }
        }
        do {
            let res = try await client.call(method: "session.transcript", params: [
                "session_id": .string(sid),
                "profile": .string(activeProfile),
                "cursor": .string(cursor),
                "limit": .number(25),
                "order": .string("latest"),
            ])
            guard switchNonce == myNonce, state.activeSessionId == sid else { return }
            let older = TranscriptMapper.mapRows(res["rows"]?.arrayValue ?? [])
            let existingIds = Set(state.messages.map(\.id))
            let fresh = older.filter { !existingIds.contains($0.id) }
            state.messages = fresh + state.messages
            state.olderMessagesCursor = res["next_cursor"]?.stringValue
        } catch {
            guard switchNonce == myNonce else { return }
            state.lastError = error.localizedDescription
        }
    }

    func createNewSession() async {
        guard connectionState == .open else { return }
        switchNonce &+= 1
        let myNonce = switchNonce
        isSwitchingSession = true
        state.lastError = nil
        defer {
            if switchNonce == myNonce {
                isSwitchingSession = false
            }
        }

        if let prevId = state.activeSessionId {
            let prevSub = state.subscriptionId
            client.forgetSession(prevId)
            if let prevSub {
                Task {
                    _ = try? await client.call(method: "session.detach", params: [
                        "session_id": .string(prevId),
                        "subscription_id": .string(prevSub),
                    ])
                }
            }
        }

        do {
            let res = try await client.call(method: "session.create", params: [
                "profile": .string(activeProfile),
                "source": .string("gui"),
            ])
            guard switchNonce == myNonce else { return }
            let sid = res["session_id"]?.stringValue ?? ""
            state.activeSessionId = sid
            state.storedSessionId = res["stored_session_id"]?.stringValue ?? sid
            state.subscriptionId = res["subscription_id"]?.stringValue
            var info = SessionLiveInfo.from(res["info"])
            if let rev = res["revision"]?.intValue { info.revision = rev }
            if let gen = res["execution_generation"]?.intValue { info.executionGeneration = gen }
            state.sessionInfo = info
            state.messages = []
            state.olderMessagesCursor = nil
            state.pendingApproval = nil
            state.pendingClarify = nil
            state.isStreaming = false
            WatchKeychainStore.saveLastSessionId(sid)
            selectedTab = 1
            WKInterfaceDevice.current().play(.click)
            await loadSessions()
        } catch {
            if switchNonce == myNonce {
                state.lastError = error.localizedDescription
            }
        }
    }

    func togglePin(sessionId: String) {
        if state.pinnedSessionIds.contains(sessionId) {
            state.pinnedSessionIds.remove(sessionId)
        } else {
            state.pinnedSessionIds.insert(sessionId)
        }
        WatchKeychainStore.savePinnedSessionIds(state.pinnedSessionIds)
        WKInterfaceDevice.current().play(.click)
    }

    func renameSession(id: String, newTitle: String) async {
        let trimmed = newTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, connectionState == .open else { return }
        do {
            _ = try await mutateSession(sessionId: id, operation: "rename", payload: ["title": .string(trimmed)], needsGeneration: false)
            if let idx = state.sessions.firstIndex(where: { $0.id == id }) {
                state.sessions[idx].title = trimmed
            }
            if state.activeSessionId == id || state.storedSessionId == id {
                state.sessionInfo.title = trimmed
            }
            WKInterfaceDevice.current().play(.success)
        } catch {
            state.lastError = error.localizedDescription
        }
    }

    func forkSession(id: String) async {
        guard connectionState == .open else { return }
        do {
            let res = try await mutateSession(sessionId: id, operation: "branch", payload: [:], needsGeneration: true)
            await loadSessions()
            if let branched = res["branched_session_id"]?.stringValue, !branched.isEmpty {
                await resumeSession(id: branched)
            }
            WKInterfaceDevice.current().play(.success)
        } catch {
            state.lastError = error.localizedDescription
        }
    }

    func deleteSession(id: String) async {
        guard connectionState == .open else { return }
        do {
            _ = try await mutateSession(sessionId: id, operation: "delete", payload: [:], needsGeneration: true)
            state.sessions.removeAll { $0.id == id || $0.resolvedId == id }
            state.pinnedSessionIds.remove(id)
            WatchKeychainStore.savePinnedSessionIds(state.pinnedSessionIds)
            if state.activeSessionId == id || state.storedSessionId == id {
                if let active = state.activeSessionId {
                    client.forgetSession(active)
                }
                state.activeSessionId = nil
                state.storedSessionId = nil
                state.subscriptionId = nil
                state.messages = []
                WatchKeychainStore.saveLastSessionId(nil)
            }
            WKInterfaceDevice.current().play(.success)
        } catch {
            state.lastError = error.localizedDescription
        }
    }

    private func mutateSession(
        sessionId: String,
        operation: String,
        payload: [String: JSONValue],
        needsGeneration: Bool
    ) async throws -> JSONValue {
        let reqId = "wmut-\(UUID().uuidString.prefix(8))"
        if let active = state.activeSessionId, (sessionId == active || sessionId == state.storedSessionId) {
            var params: [String: JSONValue] = [
                "session_id": .string(active),
                "request_id": .string(reqId),
                "expected_revision": .number(Double(state.sessionInfo.revision)),
                "operation": .string(operation),
                "payload": .object(payload),
                "profile": .string(activeProfile),
            ]
            if needsGeneration {
                params["expected_generation"] = .number(Double(state.sessionInfo.executionGeneration))
            }
            let res = try await client.call(method: "session.mutate", params: params)
            if let rev = res["revision"]?.intValue { state.sessionInfo.revision = rev }
            if let gen = res["execution_generation"]?.intValue { state.sessionInfo.executionGeneration = gen }
            return res
        }

        let snap = try await callResumeWithFallback(sessionId: sessionId)
        let resolvedSid = snap["session_id"]?.stringValue ?? sessionId
        defer {
            client.forgetSession(resolvedSid)
            if resolvedSid != sessionId {
                client.forgetSession(sessionId)
            }
            if let sub = snap["subscription_id"]?.stringValue {
                Task {
                    _ = try? await client.call(method: "session.detach", params: [
                        "session_id": .string(resolvedSid),
                        "subscription_id": .string(sub),
                    ])
                }
            }
        }
        var params: [String: JSONValue] = [
            "session_id": .string(resolvedSid),
            "request_id": .string(reqId),
            "expected_revision": .number(Double(snap["revision"]?.intValue ?? 0)),
            "operation": .string(operation),
            "payload": .object(payload),
            "profile": .string(activeProfile),
        ]
        if needsGeneration {
            params["expected_generation"] = .number(Double(snap["execution_generation"]?.intValue ?? 0))
        }
        return try await client.call(method: "session.mutate", params: params)
    }

    // MARK: - Messaging, Interrupt, Approval, Clarify

    func sendPrompt(_ rawText: String, allowSlashDispatch: Bool = true) async {
        let text = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, connectionState == .open else { return }

        if allowSlashDispatch && text.hasPrefix("/") {
            await runSlashCommand(text)
            return
        }

        if state.activeSessionId == nil {
            await createNewSession()
        }
        guard let sid = state.activeSessionId else { return }

        let wasStreaming = state.isStreaming
        state.messages.append(ChatMessageItem(
            id: "user-\(UUID().uuidString)",
            role: "user",
            text: text,
            timestamp: Date().timeIntervalSince1970
        ))
        state.isStreaming = true
        state.lastError = nil
        WKInterfaceDevice.current().play(.click)

        var params: [String: JSONValue] = [
            "session_id": .string(sid),
            "profile": .string(activeProfile),
            "text": .string(text),
            "submission_id": .string("wsub-\(UUID().uuidString)"),
        ]
        if wasStreaming {
            params["queued"] = .bool(true)
        }
        do {
            _ = try await client.call(method: "prompt.submit", params: params)
        } catch {
            state.isStreaming = wasStreaming
            state.lastError = error.localizedDescription
            WKInterfaceDevice.current().play(.failure)
        }
    }

    func interrupt() async {
        guard connectionState == .open, let sid = state.activeSessionId else { return }
        do {
            _ = try await client.call(method: "session.interrupt", params: [
                "session_id": .string(sid),
                "profile": .string(activeProfile),
                "execution_generation": .number(Double(state.sessionInfo.executionGeneration)),
            ])
            state.isStreaming = false
            WKInterfaceDevice.current().play(.stop)
        } catch {
            state.lastError = error.localizedDescription
        }
    }

    func respondApproval(choice: String, expectedPromptId: String? = nil) async {
        guard connectionState == .open, let approval = state.pendingApproval else { return }
        if let expectedPromptId, approval.promptId != expectedPromptId { return }
        guard inFlightApprovalPromptId != approval.promptId else { return }
        inFlightApprovalPromptId = approval.promptId
        defer {
            if inFlightApprovalPromptId == approval.promptId {
                inFlightApprovalPromptId = nil
            }
        }
        let sid = state.activeSessionId
        do {
            if approval.promptId.hasPrefix("srq-") {
                try client.respondRaw(id: approval.promptId, result: ["choice": .string(choice)])
            } else if let sid, !sid.isEmpty {
                _ = try await client.call(method: "approval.respond", params: [
                    "session_id": .string(sid),
                    "prompt_id": .string(approval.promptId),
                    "execution_generation": .number(Double(state.sessionInfo.executionGeneration)),
                    "choice": .string(choice),
                ], timeoutSeconds: 15)
            } else {
                throw GatewayClientError.rpcError(code: nil, message: "No active session for approval")
            }
            if state.pendingApproval?.promptId == approval.promptId {
                state.pendingApproval = nil
            }
            WKInterfaceDevice.current().play(.success)
        } catch {
            state.lastError = error.localizedDescription
            WKInterfaceDevice.current().play(.failure)
        }
    }

    func respondClarify(answer: String) async {
        guard connectionState == .open, let clarify = state.pendingClarify else { return }
        let trimmed = answer.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let clarifyKey = "\(clarify.promptId):\(clarify.qid ?? "")"
        guard inFlightClarifyKey != clarifyKey else { return }
        inFlightClarifyKey = clarifyKey
        defer {
            if inFlightClarifyKey == clarifyKey {
                inFlightClarifyKey = nil
            }
        }
        let reqId = clarify.requestId ?? clarify.promptId
        do {
            if let qid = clarify.qid {
                _ = try await client.call(method: "clarify.lock", params: [
                    "request_id": .string(reqId),
                    "question_id": .string(qid),
                    "answer": .string(trimmed),
                ])
                if let next = clarify.remainingQuestions.first {
                    guard state.pendingClarify?.promptId == clarify.promptId,
                          state.pendingClarify?.qid == clarify.qid else { return }
                    let rest = Array(clarify.remainingQuestions.dropFirst())
                    state.pendingClarify = PendingClarify(
                        promptId: clarify.promptId,
                        requestId: clarify.requestId,
                        qid: next.qid,
                        question: next.question,
                        choices: next.choices,
                        multiSelect: next.multiSelect,
                        remainingQuestions: rest
                    )
                    WKInterfaceDevice.current().play(.click)
                    return
                }
            } else {
                guard let sid = state.activeSessionId, !sid.isEmpty else {
                    throw GatewayClientError.rpcError(code: nil, message: "No active session for clarify")
                }
                _ = try await client.call(method: "clarify.respond", params: [
                    "session_id": .string(sid),
                    "execution_generation": .number(Double(state.sessionInfo.executionGeneration)),
                    "prompt_id": .string(clarify.promptId),
                    "answer": .string(trimmed),
                ])
            }
            if state.pendingClarify?.promptId == clarify.promptId && state.pendingClarify?.qid == clarify.qid {
                state.pendingClarify = nil
            }
            WKInterfaceDevice.current().play(.success)
        } catch {
            state.lastError = error.localizedDescription
            WKInterfaceDevice.current().play(.failure)
        }
    }

    // MARK: - Models, Reasoning, Slash, Workers, Previews, Profiles

    func refreshModelInventory() async {
        guard connectionState == .open else { return }
        let capturedServerKey = credentials?.serverPublicKey
        let capturedProfile = credentials?.profile
        var params: [String: JSONValue] = ["profile": .string(activeProfile)]
        if let sid = state.activeSessionId { params["session_id"] = .string(sid) }
        if let res = try? await client.call(method: "model.options", params: params) {
            guard credentials?.serverPublicKey == capturedServerKey,
                  credentials?.profile == capturedProfile else {
                return
            }
            state.modelProviders = ModelProviderOption.parseList(from: res)
            if state.sessionInfo.model == nil, let m = res["model"]?.stringValue {
                state.sessionInfo.model = m
            }
            if state.sessionInfo.provider == nil, let p = res["provider"]?.stringValue {
                state.sessionInfo.provider = p
            }
        }
    }

    func switchModel(model: String, provider: String) async {
        guard connectionState == .open else { return }
        if state.activeSessionId == nil {
            await createNewSession()
        }
        guard let sid = state.activeSessionId else { return }
        do {
            let first = try await mutateSession(
                sessionId: sid,
                operation: "model",
                payload: ["model": .string(model), "provider": .string(provider)],
                needsGeneration: true
            )
            if first["status"]?.stringValue == "confirmation_required",
               let confirm = first["confirm"]?.stringValue {
                _ = try await mutateSession(
                    sessionId: sid,
                    operation: "model",
                    payload: ["model": .string(model), "provider": .string(provider), "confirm": .string(confirm)],
                    needsGeneration: true
                )
            }
            state.sessionInfo.model = model
            state.sessionInfo.provider = provider
            WKInterfaceDevice.current().play(.success)
        } catch {
            state.lastError = error.localizedDescription
            WKInterfaceDevice.current().play(.failure)
        }
    }

    func setReasoningEffort(_ effort: String) async {
        guard connectionState == .open else { return }
        if let sid = state.activeSessionId {
            do {
                _ = try await mutateSession(
                    sessionId: sid,
                    operation: "reasoning",
                    payload: ["effort": .string(effort)],
                    needsGeneration: true
                )
                state.sessionInfo.reasoningEffort = effort
                WKInterfaceDevice.current().play(.success)
            } catch {
                do {
                    _ = try await client.call(method: "config.set", params: [
                        "key": .string("reasoning"),
                        "value": .string(effort),
                        "session_id": .string(sid),
                        "profile": .string(activeProfile),
                    ])
                    state.sessionInfo.reasoningEffort = effort
                    WKInterfaceDevice.current().play(.success)
                } catch {
                    state.lastError = error.localizedDescription
                    WKInterfaceDevice.current().play(.failure)
                }
            }
        }
    }

    func fetchSlashCompletions(prefix: String = "/") async {
        guard connectionState == .open else { return }
        var params: [String: JSONValue] = [
            "text": .string(prefix),
            "profile": .string(activeProfile),
        ]
        if let sid = state.activeSessionId { params["session_id"] = .string(sid) }
        if let res = try? await client.call(method: "complete.slash", params: params) {
            slashCompletions = (res["items"]?.arrayValue ?? []).compactMap { item in
                guard let text = item["text"]?.stringValue else { return nil }
                return SlashCompletionItem(
                    text: text,
                    display: item["display"]?.stringValue ?? text,
                    meta: item["meta"]?.stringValue ?? ""
                )
            }
        }
    }

    func runSlashCommand(_ command: String) async {
        guard connectionState == .open else { return }
        if state.activeSessionId == nil { await createNewSession() }
        guard let sid = state.activeSessionId else { return }
        let myNonce = switchNonce
        let capturedServerKey = credentials?.serverPublicKey
        let capturedProfile = credentials?.profile
        let isCurrentScope = {
            self.switchNonce == myNonce &&
            self.state.activeSessionId == sid &&
            self.credentials?.serverPublicKey == capturedServerKey &&
            self.credentials?.profile == capturedProfile
        }
        let stripped = command.trimmingCharacters(in: .whitespacesAndNewlines)
            .drop(while: { $0 == "/" })
        let parts = stripped.split(maxSplits: 1, whereSeparator: { $0.isWhitespace })
        guard let rawName = parts.first, !rawName.isEmpty else { return }
        let name = String(rawName).lowercased()
        let arg = parts.count > 1 ? String(parts[1]).trimmingCharacters(in: .whitespaces) : ""
        do {
            var dispatchParams: [String: JSONValue] = [
                "session_id": .string(sid),
                "profile": .string(activeProfile),
                "name": .string(name),
            ]
            if !arg.isEmpty {
                dispatchParams["arg"] = .string(arg)
            }
            let res: JSONValue
            if let canonical = try? await client.call(method: "command.dispatch", params: dispatchParams) {
                guard isCurrentScope() else { return }
                res = canonical
            } else {
                guard isCurrentScope() else { return }
                res = try await client.call(method: "slash.exec", params: [
                    "session_id": .string(sid),
                    "command": .string(String(stripped)),
                    "profile": .string(activeProfile),
                ])
                guard isCurrentScope() else { return }
            }
            let kind = res["type"]?.stringValue
            if (kind == "skill" || kind == "send"),
               let expanded = res["message"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
               !expanded.isEmpty {
                await sendPrompt(expanded, allowSlashDispatch: false)
                return
            }
            let output = res["output"]?.stringValue
                ?? res["notice"]?.stringValue
                ?? res["message"]?.stringValue
                ?? res["status"]?.stringValue
                ?? "Command executed"
            state.messages.append(ChatMessageItem(
                id: "slash-\(UUID().uuidString)",
                role: "assistant",
                text: "\(command)\n\(output)",
                timestamp: Date().timeIntervalSince1970
            ))
            WKInterfaceDevice.current().play(.success)
        } catch {
            guard isCurrentScope() else { return }
            state.lastError = error.localizedDescription
            WKInterfaceDevice.current().play(.failure)
        }
    }

    func refreshWorkers() async {
        guard connectionState == .open, let sid = state.activeSessionId else {
            state.activeWorkers = []
            return
        }
        let myNonce = switchNonce
        var items = [ActiveWorkerItem]()
        if let subs = try? await client.call(method: "subagent.list", params: [
            "session_id": .string(sid),
            "profile": .string(activeProfile),
        ]) {
            for s in subs["subagents"]?.arrayValue ?? [] {
                let status = s["status"]?.stringValue ?? ""
                if status == "running" || status == "active" || status.isEmpty {
                    let id = s["subagent_id"]?.stringValue ?? UUID().uuidString
                    let label = s["goal"]?.stringValue ?? s["model"]?.stringValue ?? "Subagent"
                    items.append(ActiveWorkerItem(id: "sub-\(id)", kind: "worker", label: label, detail: s["last_tool"]?.stringValue))
                }
            }
        }
        guard switchNonce == myNonce, state.activeSessionId == sid else { return }
        if let procs = try? await client.call(method: "process.list", params: [
            "session_id": .string(sid),
            "profile": .string(activeProfile),
        ]) {
            for p in procs["processes"]?.arrayValue ?? [] {
                let status = p["status"]?.stringValue ?? ""
                if status == "running" || status.isEmpty {
                    let id = p["session_id"]?.stringValue ?? UUID().uuidString
                    let label = p["label"]?.stringValue ?? p["command"]?.stringValue ?? "Process"
                    items.append(ActiveWorkerItem(id: "proc-\(id)", kind: "process", label: label, detail: p["command"]?.stringValue))
                }
            }
        }
        guard switchNonce == myNonce, state.activeSessionId == sid else { return }
        state.activeWorkers = items
    }

    private nonisolated static func decodeWatchThumbnail(from data: Data, maxPixelSize: Int = 400) -> UIImage? {
        guard let src = CGImageSourceCreateWithData(data as CFData, nil) else {
            return UIImage(data: data)
        }
        let opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
        ]
        if let cgImage = CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary) {
            return UIImage(cgImage: cgImage)
        }
        return UIImage(data: data)
    }

    static func isSupportedPreviewImage(_ fileName: String) -> Bool {
        let ext = (fileName as NSString).pathExtension.lowercased()
        return supportedPreviewImageExts.contains(ext)
    }

    func fetchPreviewImage(fileName: String) async {
        guard Self.isSupportedPreviewImage(fileName),
              connectionState == .open,
              previewImages[fileName] == nil,
              !loadingPreviews.contains(fileName),
              !failedPreviews.contains(fileName) else { return }
        let capturedServerKey = credentials?.serverPublicKey
        let capturedProfile = credentials?.profile
        loadingPreviews.insert(fileName)
        defer { loadingPreviews.remove(fileName) }
        if let res = try? await client.call(method: "preview.fetch", params: ["fileName": .string(fileName)]),
           res["ok"]?.boolValue == true,
           let b64 = res["dataB64"]?.stringValue,
           let data = Data(base64Encoded: b64) ?? Base64URL.decode(b64) {
            let decoded = await Task.detached(priority: .userInitiated) {
                Self.decodeWatchThumbnail(from: data)
            }.value
            guard credentials != nil,
                  credentials?.serverPublicKey == capturedServerKey,
                  credentials?.profile == capturedProfile else {
                return
            }
            if let decoded {
                previewImages[fileName] = decoded
                previewImageOrder.removeAll { $0 == fileName }
                previewImageOrder.append(fileName)
                while previewImageOrder.count > Self.maxPreviewImages {
                    let evicted = previewImageOrder.removeFirst()
                    previewImages.removeValue(forKey: evicted)
                }
                return
            }
        }
        guard credentials != nil,
              credentials?.serverPublicKey == capturedServerKey,
              credentials?.profile == capturedProfile else {
            return
        }
        failedPreviews.insert(fileName)
    }

    private func hydratePendingPrompts(from res: JSONValue) {
        state.pendingApproval = nil
        state.pendingClarify = nil
        if let pa = res["pending_approval"]?.objectValue, !pa.isEmpty {
            state.pendingApproval = PendingApproval(
                promptId: pa["prompt_id"]?.stringValue ?? pa["request_id"]?.stringValue ?? UUID().uuidString,
                requestId: pa["request_id"]?.stringValue,
                command: pa["command"]?.stringValue ?? "",
                description: pa["description"]?.stringValue,
                choices: pa["choices"]?.arrayValue?.compactMap { $0.stringValue } ?? ["once", "session", "always", "deny"]
            )
        }
        for p in res["prompts"]?.arrayValue ?? [] {
            let kind = p["kind"]?.stringValue ?? ""
            let pid = p["prompt_id"]?.stringValue ?? UUID().uuidString
            if kind == "approval" {
                state.pendingApproval = PendingApproval(
                    promptId: pid,
                    command: p["command"]?.stringValue ?? "",
                    description: p["description"]?.stringValue,
                    choices: p["choices"]?.arrayValue?.compactMap { $0.stringValue } ?? ["once", "session", "always", "deny"]
                )
            } else if kind == "clarify" {
                state.pendingClarify = PendingClarify(
                    promptId: pid,
                    question: p["question"]?.stringValue ?? "",
                    choices: p["choices"]?.arrayValue?.compactMap { $0.stringValue } ?? [],
                    multiSelect: p["multi_select"]?.boolValue ?? false
                )
            }
        }
    }

    // MARK: - Delegate callbacks

    fileprivate func handleStateChange(_ next: ConnectionState, error: String?) {
        let wasOpen = connectionState == .open
        connectionState = next
        if let error { connectionError = error }
        if next == .open {
            connectionError = nil
            state.lastError = nil
            if !wasOpen && isSceneActive && !isBootstrapping {
                if state.sessions.isEmpty && !isLoadingSessions {
                    Task { await bootstrapAfterConnect() }
                } else if let active = state.storedSessionId ?? state.activeSessionId {
                    Task { await resumeSession(id: active) }
                }
            }
        }
    }

    fileprivate func handleEvent(_ event: GatewayEvent) {
        let hadApproval = state.pendingApproval != nil
        let hadClarify = state.pendingClarify != nil
        state.apply(event: event)

        if !hadApproval && state.pendingApproval != nil {
            WKInterfaceDevice.current().play(.notification)
        }
        if !hadClarify && state.pendingClarify != nil {
            WKInterfaceDevice.current().play(.notification)
        }
        if event.type == "message.complete" {
            WKInterfaceDevice.current().play(.success)
            Task { await refreshWorkers() }
        }
        if event.type == "sessions.changed" || event.type == "cron.changed" {
            Task { await loadSessions() }
        }
    }

    fileprivate func handleTunnelRotation(_ newURL: String, serverPublicKey: String, profile: String) {
        guard var creds = credentials,
              creds.serverPublicKey == serverPublicKey,
              creds.profile == profile else { return }
        creds.gatewayUrl = newURL
        credentials = creds
        WatchKeychainStore.saveCredentials(creds)
        if isSceneActive && connectionState != .open {
            connectNow()
        }
    }

    fileprivate func handleReplayGap(_ sessionId: String) {
        if sessionId == state.activeSessionId || sessionId == state.storedSessionId {
            Task { await loadLatestTranscript(sessionId: sessionId, clearOnError: false) }
        }
    }
}

private final class ClientDelegateProxy: GatewayClientDelegate, @unchecked Sendable {
    weak var owner: HermesWatchController?

    init(owner: HermesWatchController) {
        self.owner = owner
    }

    func gatewayClient(_ client: HermesGatewayClient, didChangeState state: ConnectionState, error: String?) {
        DispatchQueue.main.async { [weak owner] in
            MainActor.assumeIsolated {
                owner?.handleStateChange(state, error: error)
            }
        }
    }

    func gatewayClient(_ client: HermesGatewayClient, didReceiveEvent event: GatewayEvent) {
        DispatchQueue.main.async { [weak owner] in
            MainActor.assumeIsolated {
                owner?.handleEvent(event)
            }
        }
    }

    func gatewayClient(
        _ client: HermesGatewayClient,
        didRotateTunnelURL newURL: String,
        serverPublicKey: String,
        profile: String
    ) {
        Task { @MainActor [weak owner] in
            owner?.handleTunnelRotation(newURL, serverPublicKey: serverPublicKey, profile: profile)
        }
    }

    func gatewayClient(_ client: HermesGatewayClient, didDetectReplayGap sessionId: String) {
        Task { @MainActor [weak owner] in
            owner?.handleReplayGap(sessionId)
        }
    }
}
