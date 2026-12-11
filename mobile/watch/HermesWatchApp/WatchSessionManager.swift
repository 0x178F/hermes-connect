import Foundation
import WatchConnectivity

final class WatchSessionManager: NSObject, WCSessionDelegate {
    static let shared = WatchSessionManager()

    var onReceiveCredentials: ((WatchCredentials) -> Void)?
    var onClearCredentials: (() -> Void)?
    private var pendingSyncRequest = false

    private override init() {
        super.init()
    }

    func activate() {
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        session.delegate = self
        session.activate()
    }

    func requestSyncFromPhone() {
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        guard session.activationState == .activated else {
            pendingSyncRequest = true
            session.activate()
            return
        }
        pendingSyncRequest = false
        let existing = session.receivedApplicationContext
        if !existing.isEmpty {
            handleIncomingPayload(existing)
        }
        if session.isReachable {
            session.sendMessage(["type": "requestSync"], replyHandler: { [weak self] reply in
                self?.handleIncomingPayload(reply)
            }, errorHandler: { _ in
                session.transferUserInfo(["type": "requestSync", "ts": Date().timeIntervalSince1970])
            })
        } else {
            session.transferUserInfo(["type": "requestSync", "ts": Date().timeIntervalSince1970])
        }
    }

    private static let clearedAtKey = "hermes.watch.clearedAtTs"
    private static let lastSyncedAtKey = "hermes.watch.lastSyncedAtTs"
    private var clearedAtTs: Double = UserDefaults.standard.double(forKey: WatchSessionManager.clearedAtKey)
    private var lastSyncedAtTs: Double = UserDefaults.standard.double(forKey: WatchSessionManager.lastSyncedAtKey)

    func markLocalClear() {
        let now = Date().timeIntervalSince1970
        let next = max(clearedAtTs, now)
        clearedAtTs = next
        UserDefaults.standard.set(next, forKey: Self.clearedAtKey)
    }

    private func handleIncomingPayload(_ payload: [String: Any]) {
        let payloadTs =
            (payload["syncedAt"] as? Double)
            ?? (payload["ts"] as? Double)
            ?? (payload["updatedAt"] as? Double)
            ?? 0
        let isClear = (payload["action"] as? String) == "clear"
        let creds = isClear ? nil : WatchCredentials.fromTransferDictionary(payload)
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if isClear {
                // Ignore a delayed clear transfer older than the credentials
                // we already applied or an earlier clear watermark.
                if payloadTs > 0 && (payloadTs <= self.clearedAtTs || payloadTs < self.lastSyncedAtTs) {
                    return
                }
                let ts = max(
                    self.clearedAtTs,
                    payloadTs > 0 ? payloadTs : Date().timeIntervalSince1970
                )
                self.clearedAtTs = ts
                UserDefaults.standard.set(ts, forKey: Self.clearedAtKey)
                self.onClearCredentials?()
                return
            }
            if self.clearedAtTs > 0 && (payloadTs <= 0 || payloadTs <= self.clearedAtTs) {
                return
            }
            if let creds {
                if payloadTs > self.lastSyncedAtTs {
                    self.lastSyncedAtTs = payloadTs
                    UserDefaults.standard.set(payloadTs, forKey: Self.lastSyncedAtKey)
                }
                self.onReceiveCredentials?(creds)
            }
        }
    }

    // MARK: - WCSessionDelegate

    func session(
        _ session: WCSession,
        activationDidCompleteWith activationState: WCSessionActivationState,
        error: Error?
    ) {
        guard activationState == .activated else { return }
        let ctx = session.receivedApplicationContext
        if !ctx.isEmpty {
            handleIncomingPayload(ctx)
        }
        DispatchQueue.main.async { [weak self] in
            guard let self, self.pendingSyncRequest else { return }
            self.pendingSyncRequest = false
            self.requestSyncFromPhone()
        }
    }

    func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
        handleIncomingPayload(applicationContext)
    }

    func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
        handleIncomingPayload(userInfo)
    }

    func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        handleIncomingPayload(message)
    }

    func session(
        _ session: WCSession,
        didReceiveMessage message: [String: Any],
        replyHandler: @escaping ([String: Any]) -> Void
    ) {
        handleIncomingPayload(message)
        replyHandler(["ok": true])
    }
}
