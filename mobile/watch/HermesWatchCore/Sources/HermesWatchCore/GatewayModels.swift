import Foundation

// MARK: - Type-safe JSONValue

public enum JSONValue: Equatable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    public var stringValue: String? {
        if case .string(let v) = self { return v }
        return nil
    }

    public var boolValue: Bool? {
        if case .bool(let v) = self { return v }
        return nil
    }

    public var doubleValue: Double? {
        if case .number(let v) = self { return v }
        return nil
    }

    public var intValue: Int? {
        if case .number(let v) = self, v.isFinite { return Int(v) }
        return nil
    }

    public var arrayValue: [JSONValue]? {
        if case .array(let v) = self { return v }
        return nil
    }

    public var objectValue: [String: JSONValue]? {
        if case .object(let v) = self { return v }
        return nil
    }

    public subscript(key: String) -> JSONValue? {
        objectValue?[key]
    }

    public func toAny() -> Any {
        switch self {
        case .null: return NSNull()
        case .bool(let v): return v
        case .number(let v): return v
        case .string(let v): return v
        case .array(let arr): return arr.map { $0.toAny() }
        case .object(let obj): return obj.mapValues { $0.toAny() }
        }
    }

    public static func from(any value: Any?) -> JSONValue {
        guard let value else { return .null }
        switch value {
        case is NSNull:
            return .null
        case let b as Bool:
            return .bool(b)
        case let n as NSNumber:
            if CFGetTypeID(n) == CFBooleanGetTypeID() {
                return .bool(n.boolValue)
            }
            return .number(n.doubleValue)
        case let s as String:
            return .string(s)
        case let arr as [Any]:
            return .array(arr.map { from(any: $0) })
        case let dict as [String: Any]:
            return .object(dict.mapValues { from(any: $0) })
        default:
            return .string(String(describing: value))
        }
    }

    public static func parse(data: Data) throws -> JSONValue {
        let obj = try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
        return from(any: obj)
    }

    public func encodeData() throws -> Data {
        try JSONSerialization.data(withJSONObject: toAny(), options: [])
    }
}

// MARK: - Credentials & Connection

public struct WatchRendezvousConfig: Codable, Equatable, Sendable {
    public var base: String
    public var topic: String
    public var key: String

    public init(base: String, topic: String, key: String) {
        self.base = base
        self.topic = topic
        self.key = key
    }
}

public struct WatchCredentials: Codable, Equatable, Sendable {
    public var gatewayUrl: String
    public var sessionToken: String
    public var serverPublicKey: String
    public var popPrivateKey: String
    public var profile: String
    public var serverLabel: String
    public var rendezvous: WatchRendezvousConfig?

    public init(
        gatewayUrl: String,
        sessionToken: String,
        serverPublicKey: String,
        popPrivateKey: String,
        profile: String = "default",
        serverLabel: String = "Hermes",
        rendezvous: WatchRendezvousConfig? = nil
    ) {
        self.gatewayUrl = gatewayUrl
        self.sessionToken = sessionToken
        self.serverPublicKey = serverPublicKey
        self.popPrivateKey = popPrivateKey
        self.profile = profile
        self.serverLabel = serverLabel
        self.rendezvous = rendezvous
    }

    public var isUsable: Bool {
        !gatewayUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        !sessionToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        !serverPublicKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        !popPrivateKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    public static func fromTransferDictionary(_ dict: [String: Any]) -> WatchCredentials? {
        guard let gatewayUrl = dict["gatewayUrl"] as? String,
              let sessionToken = dict["sessionToken"] as? String,
              let serverPublicKey = dict["serverPublicKey"] as? String,
              let popPrivateKey = dict["popPrivateKey"] as? String else {
            return nil
        }
        let profile = (dict["profile"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let serverLabel = (dict["serverLabel"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        var rdv: WatchRendezvousConfig?
        if let rBase = dict["rendezvousBase"] as? String, !rBase.isEmpty,
           let rTopic = dict["rendezvousTopic"] as? String, !rTopic.isEmpty,
           let rKey = dict["rendezvousKey"] as? String, !rKey.isEmpty {
            rdv = WatchRendezvousConfig(base: rBase, topic: rTopic, key: rKey)
        }
        let creds = WatchCredentials(
            gatewayUrl: gatewayUrl.trimmingCharacters(in: .whitespacesAndNewlines),
            sessionToken: sessionToken.trimmingCharacters(in: .whitespacesAndNewlines),
            serverPublicKey: serverPublicKey.trimmingCharacters(in: .whitespacesAndNewlines),
            popPrivateKey: popPrivateKey.trimmingCharacters(in: .whitespacesAndNewlines),
            profile: (profile?.isEmpty == false ? profile! : "default"),
            serverLabel: (serverLabel?.isEmpty == false ? serverLabel! : "Hermes"),
            rendezvous: rdv
        )
        return creds.isUsable ? creds : nil
    }
}

public enum ConnectionState: String, Equatable, Sendable {
    case idle
    case connecting
    case open
    case reconnecting
    case closed
    case error
}

// MARK: - Domain Models

public struct ToolCallEntry: Identifiable, Equatable, Sendable {
    public let id: String
    public var name: String
    public var context: String?
    public var status: String // "running" | "done" | "error"
    public var summary: String?

    public init(id: String, name: String, context: String? = nil, status: String = "running", summary: String? = nil) {
        self.id = id
        self.name = name
        self.context = context
        self.status = status
        self.summary = summary
    }
}

public struct ChatMessageItem: Identifiable, Equatable, Sendable {
    public let id: String
    public var role: String // "user" | "assistant" | "system" | "tool"
    public var text: String
    public var reasoning: String?
    public var streaming: Bool
    public var timestamp: Double?
    public var tools: [ToolCallEntry]
    public var previewFileNames: [String]

    public init(
        id: String,
        role: String,
        text: String,
        reasoning: String? = nil,
        streaming: Bool = false,
        timestamp: Double? = nil,
        tools: [ToolCallEntry] = [],
        previewFileNames: [String] = []
    ) {
        self.id = id
        self.role = role
        self.text = text
        self.reasoning = reasoning
        self.streaming = streaming
        self.timestamp = timestamp
        self.tools = tools
        self.previewFileNames = previewFileNames
    }
}

public struct SessionLiveInfo: Equatable, Sendable {
    public var executionGeneration: Int
    public var revision: Int
    public var title: String?
    public var model: String?
    public var provider: String?
    public var reasoningEffort: String?
    public var cwd: String?
    public var branch: String?
    public var running: Bool

    public init(
        executionGeneration: Int = 0,
        revision: Int = 0,
        title: String? = nil,
        model: String? = nil,
        provider: String? = nil,
        reasoningEffort: String? = nil,
        cwd: String? = nil,
        branch: String? = nil,
        running: Bool = false
    ) {
        self.executionGeneration = executionGeneration
        self.revision = revision
        self.title = title
        self.model = model
        self.provider = provider
        self.reasoningEffort = reasoningEffort
        self.cwd = cwd
        self.branch = branch
        self.running = running
    }

    public static func from(_ json: JSONValue?) -> SessionLiveInfo {
        guard let obj = json?.objectValue else { return SessionLiveInfo() }
        return SessionLiveInfo(
            executionGeneration: obj["execution_generation"]?.intValue ?? 0,
            revision: obj["revision"]?.intValue ?? 0,
            title: obj["title"]?.stringValue,
            model: obj["model"]?.stringValue,
            provider: obj["provider"]?.stringValue,
            reasoningEffort: obj["reasoning_effort"]?.stringValue ?? obj["reasoning_effort_wire"]?.stringValue,
            cwd: obj["cwd"]?.stringValue,
            branch: obj["branch"]?.stringValue,
            running: obj["running"]?.boolValue ?? false
        )
    }
}

public struct SessionListRow: Identifiable, Equatable, Sendable {
    public let id: String
    public var resolvedId: String?
    public var title: String
    public var preview: String?
    public var lastActive: Double
    public var messageCount: Int
    public var source: String?

    public init(
        id: String,
        resolvedId: String? = nil,
        title: String,
        preview: String? = nil,
        lastActive: Double = 0,
        messageCount: Int = 0,
        source: String? = nil
    ) {
        self.id = id
        self.resolvedId = resolvedId
        self.title = title
        self.preview = preview
        self.lastActive = lastActive
        self.messageCount = messageCount
        self.source = source
    }

    public var isCron: Bool {
        let s = (source ?? "").lowercased()
        return s == "cron" || s.hasPrefix("cron:")
    }

    public var displayTitle: String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        if let p = preview?.trimmingCharacters(in: .whitespacesAndNewlines), !p.isEmpty {
            return String(p.prefix(48))
        }
        return "New Chat"
    }

    public static func from(_ json: JSONValue) -> SessionListRow? {
        guard let id = json["id"]?.stringValue, !id.isEmpty else { return nil }
        let lastActive = json["last_active_at"]?.doubleValue
            ?? json["last_active"]?.doubleValue
            ?? json["started_at"]?.doubleValue
            ?? 0
        return SessionListRow(
            id: id,
            resolvedId: json["resolved_id"]?.stringValue,
            title: json["title"]?.stringValue ?? "",
            preview: json["preview"]?.stringValue,
            lastActive: lastActive,
            messageCount: json["live_message_count"]?.intValue ?? json["message_count"]?.intValue ?? 0,
            source: json["source"]?.stringValue
        )
    }
}

public struct PendingApproval: Identifiable, Equatable, Sendable {
    public var id: String { promptId }
    public let promptId: String
    public let requestId: String?
    public let command: String
    public let description: String?
    public let choices: [String]

    public init(promptId: String, requestId: String? = nil, command: String, description: String? = nil, choices: [String] = ["once", "session", "always", "deny"]) {
        self.promptId = promptId
        self.requestId = requestId
        self.command = command
        self.description = description
        self.choices = choices.isEmpty ? ["once", "session", "always", "deny"] : choices
    }
}

public struct ClarifyQuestionItem: Equatable, Sendable {
    public let qid: String?
    public let question: String
    public let choices: [String]
    public let multiSelect: Bool

    public init(qid: String? = nil, question: String, choices: [String] = [], multiSelect: Bool = false) {
        self.qid = qid
        self.question = question
        self.choices = choices
        self.multiSelect = multiSelect
    }
}

public struct PendingClarify: Identifiable, Equatable, Sendable {
    public var id: String { promptId }
    public let promptId: String
    public let requestId: String?
    public let qid: String?
    public let question: String
    public let choices: [String]
    public let multiSelect: Bool
    public let remainingQuestions: [ClarifyQuestionItem]

    public init(
        promptId: String,
        requestId: String? = nil,
        qid: String? = nil,
        question: String,
        choices: [String] = [],
        multiSelect: Bool = false,
        remainingQuestions: [ClarifyQuestionItem] = []
    ) {
        self.promptId = promptId
        self.requestId = requestId
        self.qid = qid
        self.question = question
        self.choices = choices
        self.multiSelect = multiSelect
        self.remainingQuestions = remainingQuestions
    }
}

public struct ModelProviderOption: Identifiable, Equatable, Sendable {
    public var id: String { slug }
    public let slug: String
    public let name: String
    public let isCurrent: Bool
    public let models: [String]

    public init(slug: String, name: String, isCurrent: Bool, models: [String]) {
        self.slug = slug
        self.name = name
        self.isCurrent = isCurrent
        self.models = models
    }

    public static func parseList(from result: JSONValue) -> [ModelProviderOption] {
        guard let arr = result["providers"]?.arrayValue else { return [] }
        let items: [ModelProviderOption] = arr.compactMap { item in
            let isCurrent = item["is_current"]?.boolValue ?? false
            let authed = item["authenticated"]?.boolValue
            if !isCurrent && authed == false { return nil }
            let name = item["name"]?.stringValue ?? item["slug"]?.stringValue ?? ""
            let slug = item["slug"]?.stringValue ?? name
            guard !slug.isEmpty else { return nil }
            let models = item["models"]?.arrayValue?.compactMap { $0.stringValue } ?? []
            return ModelProviderOption(slug: slug, name: name, isCurrent: isCurrent, models: models)
        }
        return items.sorted { ($0.isCurrent ? 0 : 1) < ($1.isCurrent ? 0 : 1) }
    }
}

public struct SlashCompletionItem: Identifiable, Equatable, Sendable {
    public var id: String { text }
    public let text: String
    public let display: String
    public let meta: String

    public init(text: String, display: String, meta: String) {
        self.text = text
        self.display = display
        self.meta = meta
    }
}

public struct ActiveWorkerItem: Identifiable, Equatable, Sendable {
    public let id: String
    public let kind: String // "worker" | "process"
    public let label: String
    public let detail: String?

    public init(id: String, kind: String, label: String, detail: String? = nil) {
        self.id = id
        self.kind = kind
        self.label = label
        self.detail = detail
    }
}

public struct GatewayEvent: Equatable, Sendable {
    public let type: String
    public let sessionId: String?
    public let executionGeneration: Int?
    public let seq: Int?
    public let replayEpoch: String?
    public let replayed: Bool
    public let payload: JSONValue

    public init(
        type: String,
        sessionId: String? = nil,
        executionGeneration: Int? = nil,
        seq: Int? = nil,
        replayEpoch: String? = nil,
        replayed: Bool = false,
        payload: JSONValue = .object([:])
    ) {
        self.type = type
        self.sessionId = sessionId
        self.executionGeneration = executionGeneration
        self.seq = seq
        self.replayEpoch = replayEpoch
        self.replayed = replayed
        self.payload = payload
    }
}

// MARK: - Transcript Mapping & URL helpers

public enum GatewayURLBuilder {
    public static func normalizeBase(_ input: String) -> String {
        var trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        while trimmed.hasSuffix("/") { trimmed.removeLast() }
        return trimmed
    }

    private static func buildWatchHTTPURL(_ baseUrl: String, endpoint: String) -> URL? {
        let clean = normalizeBase(baseUrl)
        guard !clean.isEmpty else { return nil }
        var httpString = clean
        if httpString.lowercased().hasPrefix("wss://") {
            httpString = "https://" + httpString.dropFirst("wss://".count)
        } else if httpString.lowercased().hasPrefix("ws://") {
            httpString = "http://" + httpString.dropFirst("ws://".count)
        } else if !httpString.lowercased().hasPrefix("https://") && !httpString.lowercased().hasPrefix("http://") {
            httpString = "https://" + httpString
        }
        guard var comps = URLComponents(string: httpString) else { return nil }
        var path = comps.path
        if path.hasSuffix("/api/ws") {
            path = String(path.dropLast("/api/ws".count))
        }
        while path.hasSuffix("/") { path.removeLast() }
        comps.path = path + endpoint
        comps.query = nil
        comps.fragment = nil
        return comps.url
    }

    public static func buildWatchStreamURL(_ baseUrl: String) -> URL? {
        buildWatchHTTPURL(baseUrl, endpoint: "/api/watch/stream")
    }

    public static func buildWatchSendURL(_ baseUrl: String) -> URL? {
        buildWatchHTTPURL(baseUrl, endpoint: "/api/watch/send")
    }
}

public enum TranscriptMapper {
    private static let previewRegex = try? NSRegularExpression(
        pattern: #"(?:https?://[^\s)\]]+)?/preview/([A-Za-z0-9._-]+)"#,
        options: []
    )

    public static func extractPreviewFileNames(from text: String) -> [String] {
        guard let regex = previewRegex, !text.isEmpty else { return [] }
        let ns = text as NSString
        let matches = regex.matches(in: text, range: NSRange(location: 0, length: ns.length))
        var seen = Set<String>()
        var result = [String]()
        for m in matches where m.numberOfRanges >= 2 {
            let name = ns.substring(with: m.range(at: 1))
            if !name.isEmpty, !seen.contains(name) {
                seen.insert(name)
                result.append(name)
            }
        }
        return result
    }

    public static func extractText(from row: JSONValue) -> String {
        if let t = row["text"]?.stringValue, !t.isEmpty {
            return t
        }
        if let content = row["content"] {
            if let s = content.stringValue { return s }
            if let arr = content.arrayValue {
                let parts = arr.compactMap { part -> String? in
                    if let s = part.stringValue { return s }
                    if let t = part["text"]?.stringValue { return t }
                    return nil
                }
                return parts.joined(separator: "\n")
            }
        }
        return ""
    }

    public static func mapRows(_ rows: [JSONValue]) -> [ChatMessageItem] {
        var items = [ChatMessageItem]()
        for (idx, row) in rows.enumerated() {
            let role = row["role"]?.stringValue ?? "assistant"
            if role == "tool" || role == "system" { continue }
            let rowId = row["row_id"]?.intValue
            let id = rowId.map { "row-\($0)" } ?? "msg-\(idx)-\(role)"
            let text = extractText(from: row)
            let reasoning = row["reasoning"]?.stringValue
            let timestamp = row["timestamp"]?.doubleValue
            var tools = [ToolCallEntry]()
            if let calls = row["tool_calls"]?.arrayValue {
                for (tIdx, call) in calls.enumerated() {
                    let tid = call["id"]?.stringValue ?? "\(id)-tool-\(tIdx)"
                    let fnName = call["function"]?["name"]?.stringValue ?? call["name"]?.stringValue ?? "tool"
                    tools.append(ToolCallEntry(id: tid, name: fnName, status: "done"))
                }
            }
            if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && tools.isEmpty {
                continue
            }
            items.append(ChatMessageItem(
                id: id,
                role: role,
                text: text,
                reasoning: reasoning,
                streaming: false,
                timestamp: timestamp,
                tools: tools,
                previewFileNames: extractPreviewFileNames(from: text)
            ))
        }
        return items
    }
}
