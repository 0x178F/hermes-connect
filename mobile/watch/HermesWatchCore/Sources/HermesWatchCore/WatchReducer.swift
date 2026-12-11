import Foundation

/// Watch chat state and event reducer, kept independent of SwiftUI.
public struct WatchChatState: Equatable, Sendable {
    public var activeSessionId: String?
    public var storedSessionId: String?
    public var subscriptionId: String?
    public var sessionInfo: SessionLiveInfo = SessionLiveInfo()
    public var messages: [ChatMessageItem] = []
    public var olderMessagesCursor: String?
    public var isStreaming: Bool = false
    public var pendingApproval: PendingApproval?
    public var pendingClarify: PendingClarify?
    public var sessions: [SessionListRow] = []
    public var pinnedSessionIds: Set<String> = []
    public var modelProviders: [ModelProviderOption] = []
    public var activeWorkers: [ActiveWorkerItem] = []
    public var lastError: String?

    public init() {}

    public mutating func apply(event: GatewayEvent) {
        if let evSid = event.sessionId, !evSid.isEmpty {
            guard let current = activeSessionId, !current.isEmpty else {
                return
            }
            if evSid != current && evSid != storedSessionId {
                return
            }
        }

        switch event.type {
        case "message.start":
            isStreaming = true
            ensureStreamingAssistantBubble()

        case "message.delta":
            guard let delta = event.payload["text"]?.stringValue, !delta.isEmpty else { return }
            isStreaming = true
            let idx = ensureStreamingAssistantBubble()
            messages[idx].text += delta
            messages[idx].previewFileNames = TranscriptMapper.extractPreviewFileNames(from: messages[idx].text)

        case "message.interim":
            guard let text = event.payload["text"]?.stringValue, !text.isEmpty else { return }
            isStreaming = true
            let idx = ensureStreamingAssistantBubble()
            if messages[idx].text.isEmpty {
                messages[idx].text = text
            } else {
                messages[idx].text += "\n" + text
            }

        case "reasoning.delta", "thinking.delta":
            guard let delta = event.payload["text"]?.stringValue, !delta.isEmpty else { return }
            isStreaming = true
            let idx = ensureStreamingAssistantBubble()
            messages[idx].reasoning = (messages[idx].reasoning ?? "") + delta

        case "tool.start":
            isStreaming = true
            let idx = ensureStreamingAssistantBubble()
            let tid = event.payload["tool_call_id"]?.stringValue
                ?? event.payload["tool_id"]?.stringValue
                ?? UUID().uuidString
            let name = event.payload["name"]?.stringValue ?? "tool"
            let ctx = event.payload["context"]?.stringValue
            if let existing = messages[idx].tools.firstIndex(where: { $0.id == tid }) {
                messages[idx].tools[existing].status = "running"
                if let ctx { messages[idx].tools[existing].context = ctx }
            } else {
                messages[idx].tools.append(ToolCallEntry(id: tid, name: name, context: ctx, status: "running"))
            }

        case "tool.progress":
            let tid = event.payload["tool_call_id"]?.stringValue ?? event.payload["tool_id"]?.stringValue
            let msg = event.payload["message"]?.stringValue
            if let tid, let idx = messages.lastIndex(where: { $0.role == "assistant" }),
               let tIdx = messages[idx].tools.firstIndex(where: { $0.id == tid }),
               let msg {
                messages[idx].tools[tIdx].context = msg
            }

        case "tool.complete":
            let tid = event.payload["tool_call_id"]?.stringValue ?? event.payload["tool_id"]?.stringValue
            let err = event.payload["error"]?.stringValue
            let summary = event.payload["summary"]?.stringValue
            if let idx = messages.lastIndex(where: { $0.role == "assistant" }) {
                if let tid, let tIdx = messages[idx].tools.firstIndex(where: { $0.id == tid }) {
                    messages[idx].tools[tIdx].status = (err?.isEmpty == false) ? "error" : "done"
                    messages[idx].tools[tIdx].summary = summary ?? err
                }
            }

        case "message.complete":
            isStreaming = false
            let finalText = event.payload["text"]?.stringValue
            if let idx = messages.lastIndex(where: { $0.role == "assistant" && $0.streaming }) {
                messages[idx].streaming = false
                if let finalText, !finalText.isEmpty {
                    messages[idx].text = finalText
                }
                messages[idx].previewFileNames = TranscriptMapper.extractPreviewFileNames(from: messages[idx].text)
                for i in messages[idx].tools.indices where messages[idx].tools[i].status == "running" {
                    messages[idx].tools[i].status = "done"
                }
                if messages[idx].text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && messages[idx].tools.isEmpty {
                    messages.remove(at: idx)
                }
            } else if let finalText, !finalText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                let id = "a-\(UUID().uuidString.prefix(8))"
                messages.append(ChatMessageItem(
                    id: id,
                    role: "assistant",
                    text: finalText,
                    streaming: false,
                    previewFileNames: TranscriptMapper.extractPreviewFileNames(from: finalText)
                ))
            }

        case "approval.request":
            let pid = event.payload["prompt_id"]?.stringValue ?? UUID().uuidString
            let reqId = event.payload["request_id"]?.stringValue
            let cmd = event.payload["command"]?.stringValue ?? ""
            let desc = event.payload["description"]?.stringValue
            let choices = event.payload["choices"]?.arrayValue?.compactMap { $0.stringValue } ?? ["once", "session", "always", "deny"]
            pendingApproval = PendingApproval(promptId: pid, requestId: reqId, command: cmd, description: desc, choices: choices)

        case "approval.settled":
            let pid = event.payload["prompt_id"]?.stringValue
            if (pid ?? "").isEmpty || pendingApproval?.promptId == pid {
                pendingApproval = nil
            }

        case "clarify.request":
            let pid = event.payload["prompt_id"]?.stringValue ?? UUID().uuidString
            let reqId = event.payload["request_id"]?.stringValue
            let qid = event.payload["qid"]?.stringValue
            let question = event.payload["question"]?.stringValue ?? ""
            let choices = event.payload["choices"]?.arrayValue?.compactMap { $0.stringValue } ?? []
            let multi = event.payload["multi_select"]?.boolValue ?? false
            var remaining = [ClarifyQuestionItem]()
            if let qs = event.payload["questions"]?.arrayValue, qs.count > 1 {
                for q in qs.dropFirst() {
                    remaining.append(ClarifyQuestionItem(
                        qid: q["qid"]?.stringValue,
                        question: q["question"]?.stringValue ?? "",
                        choices: q["choices"]?.arrayValue?.compactMap { $0.stringValue } ?? [],
                        multiSelect: q["multi_select"]?.boolValue ?? false
                    ))
                }
            }
            pendingClarify = PendingClarify(
                promptId: pid,
                requestId: reqId,
                qid: qid,
                question: question,
                choices: choices,
                multiSelect: multi,
                remainingQuestions: remaining
            )

        case "clarify.settled":
            let pid = event.payload["prompt_id"]?.stringValue
            if (pid ?? "").isEmpty || pendingClarify?.promptId == pid {
                pendingClarify = nil
            }

        case "session.title":
            if let title = event.payload["title"]?.stringValue, !title.isEmpty {
                sessionInfo.title = title
                if let sid = event.payload["session_id"]?.stringValue ?? event.sessionId,
                   let idx = sessions.firstIndex(where: { $0.id == sid || $0.resolvedId == sid }) {
                    sessions[idx].title = title
                }
            }

        case "session.info":
            if let gen = event.payload["execution_generation"]?.intValue { sessionInfo.executionGeneration = gen }
            if let rev = event.payload["revision"]?.intValue { sessionInfo.revision = rev }
            if let m = event.payload["model"]?.stringValue { sessionInfo.model = m }
            if let p = event.payload["provider"]?.stringValue { sessionInfo.provider = p }
            if let re = event.payload["reasoning_effort"]?.stringValue ?? event.payload["reasoning_effort_wire"]?.stringValue {
                sessionInfo.reasoningEffort = re
            }
            if let cwd = event.payload["cwd"]?.stringValue { sessionInfo.cwd = cwd }
            if let br = event.payload["branch"]?.stringValue { sessionInfo.branch = br }
            if let running = event.payload["running"]?.boolValue {
                sessionInfo.running = running
                if !running { isStreaming = false }
            }
            if let stored = event.payload["stored_session_id"]?.stringValue, !stored.isEmpty {
                storedSessionId = stored
            }

        case "error":
            isStreaming = false
            lastError = event.payload["message"]?.stringValue ?? "Unexpected error"

        default:
            break
        }
    }

    @discardableResult
    private mutating func ensureStreamingAssistantBubble() -> Int {
        if let idx = messages.lastIndex(where: { $0.role == "assistant" && $0.streaming }) {
            return idx
        }
        messages.append(ChatMessageItem(
            id: "stream-\(UUID().uuidString)",
            role: "assistant",
            text: "",
            streaming: true,
            timestamp: Date().timeIntervalSince1970
        ))
        return messages.count - 1
    }
}

public enum SessionSectionKey: String, CaseIterable, Sendable {
    case pinned
    case today
    case yesterday
    case prev7Days
    case older

    public var displayTitle: String {
        switch self {
        case .pinned: return "Pinned"
        case .today: return "Today"
        case .yesterday: return "Yesterday"
        case .prev7Days: return "Last 7 Days"
        case .older: return "Older"
        }
    }
}

public struct SessionSectionGroup: Identifiable, Equatable, Sendable {
    public var id: String { key.rawValue }
    public let key: SessionSectionKey
    public let rows: [SessionListRow]
}

public enum SessionGrouping {
    public static func group(
        rows: [SessionListRow],
        pinnedIds: Set<String>,
        cronOnly: Bool,
        now: Date = Date(),
        calendar: Calendar = .current
    ) -> [SessionSectionGroup] {
        let filtered = rows
            .filter { cronOnly ? $0.isCron : !$0.isCron }
            .sorted { $0.lastActive > $1.lastActive }

        var buckets: [SessionSectionKey: [SessionListRow]] = [:]
        let startOfToday = calendar.startOfDay(for: now)
        let startOfYesterday = calendar.date(byAdding: .day, value: -1, to: startOfToday) ?? startOfToday
        let startOf7Days = calendar.date(byAdding: .day, value: -7, to: startOfToday) ?? startOfToday

        for row in filtered {
            let key: SessionSectionKey
            if pinnedIds.contains(row.id) || (row.resolvedId != nil && pinnedIds.contains(row.resolvedId!)) {
                key = .pinned
            } else {
                let ts = row.lastActive > 1_000_000_000_000 ? row.lastActive / 1000.0 : row.lastActive
                let d = Date(timeIntervalSince1970: ts)
                if d >= startOfToday {
                    key = .today
                } else if d >= startOfYesterday {
                    key = .yesterday
                } else if d >= startOf7Days {
                    key = .prev7Days
                } else {
                    key = .older
                }
            }
            buckets[key, default: []].append(row)
        }

        return SessionSectionKey.allCases.compactMap { key in
            guard let list = buckets[key], !list.isEmpty else { return nil }
            return SessionSectionGroup(key: key, rows: list)
        }
    }
}
