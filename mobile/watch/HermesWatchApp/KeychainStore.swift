import Foundation
import Security

enum WatchKeychainStore {
    private static let service = (Bundle.main.bundleIdentifier ?? "com.hermes.connect.watch") + ".credentials"
    private static let account = "default"
    private static let pinnedKey = "hermes.watch.pinnedSessionIds"
    private static let lastSessionKey = "hermes.watch.lastSessionId"

    static func saveCredentials(_ creds: WatchCredentials) {
        guard let data = try? JSONEncoder().encode(creds) else { return }
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        let attrs: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let status = SecItemUpdate(query as CFDictionary, attrs as CFDictionary)
        if status == errSecItemNotFound {
            var add = query
            add[kSecValueData as String] = data
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            SecItemAdd(add as CFDictionary, nil)
        }
    }

    static func loadCredentials() -> WatchCredentials? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data,
              let creds = try? JSONDecoder().decode(WatchCredentials.self, from: data),
              creds.isUsable else {
            return nil
        }
        return creds
    }

    static func clearCredentials() {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
    }

    static func loadPinnedSessionIds() -> Set<String> {
        let arr = UserDefaults.standard.stringArray(forKey: pinnedKey) ?? []
        return Set(arr)
    }

    static func savePinnedSessionIds(_ ids: Set<String>) {
        UserDefaults.standard.set(Array(ids), forKey: pinnedKey)
    }

    static func loadLastSessionId() -> String? {
        UserDefaults.standard.string(forKey: lastSessionKey)
    }

    static func saveLastSessionId(_ id: String?) {
        if let id, !id.isEmpty {
            UserDefaults.standard.set(id, forKey: lastSessionKey)
        } else {
            UserDefaults.standard.removeObject(forKey: lastSessionKey)
        }
    }
}
