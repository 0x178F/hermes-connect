const {
  withEntitlementsPlist,
  withInfoPlist,
  withXcodeProject,
} = require('@expo/config-plugins')
const fs = require('fs')
const path = require('path')
const {
  addMainBridgeFiles,
  ensureIosAppExtensionTarget,
} = require('./xcodeExtensionHelpers')

const EXTENSION_NAME = 'HermesNotificationService'
const DEFAULT_BUNDLE_ID = 'dev.hermesconnect.app'
const PUSH_KEY_SERVICE = 'com.hermes.push.key'
const PUSH_KEY_ACCOUNT = 'default'

function buildExtensionInfoPlist(pushKeychainGroup) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>$(DEVELOPMENT_LANGUAGE)</string>
  <key>CFBundleDisplayName</key>
  <string>${EXTENSION_NAME}</string>
  <key>CFBundleExecutable</key>
  <string>$(EXECUTABLE_NAME)</string>
  <key>CFBundleIdentifier</key>
  <string>$(PRODUCT_BUNDLE_IDENTIFIER)</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>$(PRODUCT_NAME)</string>
  <key>CFBundlePackageType</key>
  <string>$(PRODUCT_BUNDLE_PACKAGE_TYPE)</string>
  <key>CFBundleShortVersionString</key>
  <string>$(MARKETING_VERSION)</string>
  <key>CFBundleVersion</key>
  <string>$(CURRENT_PROJECT_VERSION)</string>
  <key>HermesPushKeychainGroup</key>
  <string>${pushKeychainGroup}</string>
  <key>NSExtension</key>
  <dict>
    <key>NSExtensionPointIdentifier</key>
    <string>com.apple.usernotifications.service</string>
    <key>NSExtensionPrincipalClass</key>
    <string>$(PRODUCT_MODULE_NAME).NotificationService</string>
  </dict>
</dict>
</plist>
`
}

function buildExtensionEntitlements(pushKeychainGroup) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>keychain-access-groups</key>
  <array>
    <string>${pushKeychainGroup}</string>
  </array>
</dict>
</plist>
`
}

const NOTIFICATION_SERVICE_SWIFT = `import CryptoKit
import Foundation
import Security
import UserNotifications

final class NotificationService: UNNotificationServiceExtension {
    private static let keyService = "${PUSH_KEY_SERVICE}"
    private static let keyAccount = "${PUSH_KEY_ACCOUNT}"
    private static let aad = Data("hermes-push-v1".utf8)
    private static let maxAgeSeconds: TimeInterval = 24 * 60 * 60

    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var bestAttemptContent: UNMutableNotificationContent?
    private var decrypted = false

    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
    ) {
        self.contentHandler = contentHandler
        let mutable = (request.content.mutableCopy() as? UNMutableNotificationContent)
            ?? UNMutableNotificationContent()
        self.bestAttemptContent = mutable
        self.decrypted = false

        if let keyData = loadPushKey() {
            if !decryptInPlace(content: mutable, keyData: keyData) {
                sanitizeUnverifiedContent(mutable)
            } else {
                self.decrypted = true
            }
        } else {
            sanitizeUnverifiedContent(mutable)
        }
        contentHandler(mutable)
    }

    private func sanitizeUnverifiedContent(_ mutable: UNMutableNotificationContent) {
        // Prevent spoofed plaintext phishing and routing/category injection
        // if an attacker obtains the Expo push token or before first unlock.
        let isTunnel = isTunnelNotification(userInfo: mutable.userInfo)
        mutable.title = "Hermes Connect"
        mutable.subtitle = ""
        mutable.body = isTunnel ? "Connection updated" : "New notification"
        mutable.categoryIdentifier = ""
        mutable.threadIdentifier = ""
        if !isTunnel {
            mutable.userInfo = [:]
        }
    }

    private func isTunnelNotification(userInfo: [AnyHashable: Any]) -> Bool {
        if let nested = userInfo["body"] as? [String: Any],
           let type = nested["type"] as? String
        {
            return type == "tunnel"
        }
        if let bodyStr = userInfo["body"] as? String,
           let raw = bodyStr.data(using: .utf8),
           let parsed = (try? JSONSerialization.jsonObject(with: raw)) as? [String: Any],
           let type = parsed["type"] as? String
        {
            return type == "tunnel"
        }
        return (userInfo["type"] as? String) == "tunnel"
    }

    override func serviceExtensionTimeWillExpire() {
        if let handler = contentHandler, let content = bestAttemptContent {
            if !decrypted {
                content.title = "Hermes Connect"
                content.subtitle = ""
                content.body = "New notification"
                content.categoryIdentifier = ""
                content.threadIdentifier = ""
                content.userInfo = [:]
            }
            handler(content)
        }
    }

    private func loadPushKey() -> Data? {
        guard let accessGroup = Bundle.main.object(forInfoDictionaryKey: "HermesPushKeychainGroup") as? String,
              !accessGroup.isEmpty
        else {
            return nil
        }
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.keyService,
            kSecAttrAccount as String: Self.keyAccount,
            kSecAttrAccessGroup as String: accessGroup,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data, data.count == 32 else {
            return nil
        }
        return data
    }

    private func decryptInPlace(content: UNMutableNotificationContent, keyData: Data) -> Bool {
        var userInfo = content.userInfo
        var bodyDict: [String: Any]?
        var enc: [String: Any]?
        var bodyWasString = false

        if let nested = userInfo["body"] as? [String: Any] {
            bodyDict = nested
            enc = nested["enc"] as? [String: Any]
        } else if let bodyStr = userInfo["body"] as? String,
                  let raw = bodyStr.data(using: .utf8),
                  let parsed = (try? JSONSerialization.jsonObject(with: raw)) as? [String: Any]
        {
            bodyDict = parsed
            enc = parsed["enc"] as? [String: Any]
            bodyWasString = true
        } else if let topEnc = userInfo["enc"] as? [String: Any] {
            enc = topEnc
        }

        guard let encDict = enc,
              let version = encDict["v"] as? Int, version == 1,
              let nonceB64 = encDict["n"] as? String,
              let cipherB64 = encDict["c"] as? String,
              let nonceData = decodeBase64Url(nonceB64), nonceData.count == 12,
              let cipherAndTag = decodeBase64Url(cipherB64), cipherAndTag.count >= 18
        else {
            return false
        }

        let ciphertext = cipherAndTag.prefix(cipherAndTag.count - 16)
        let tag = cipherAndTag.suffix(16)

        guard let nonce = try? ChaChaPoly.Nonce(data: nonceData),
              let sealedBox = try? ChaChaPoly.SealedBox(nonce: nonce, ciphertext: ciphertext, tag: tag),
              let plaintext = try? ChaChaPoly.open(
                  sealedBox,
                  using: SymmetricKey(data: keyData),
                  authenticating: Self.aad
              ),
              plaintext.count >= 2
        else {
            return false
        }

        let jsonLen = (Int(plaintext[0]) << 8) | Int(plaintext[1])
        guard jsonLen > 0, 2 + jsonLen <= plaintext.count else {
            return false
        }
        let jsonData = plaintext.subdata(in: 2 ..< (2 + jsonLen))
        guard let payload = (try? JSONSerialization.jsonObject(with: jsonData)) as? [String: Any] else {
            return false
        }

        let issuedAt: Double? =
            (payload["at"] as? Double)
            ?? (payload["at"] as? Int).map(Double.init)
            ?? (payload["at"] as? NSNumber)?.doubleValue
        guard let ts = issuedAt,
              ts.isFinite,
              abs(Date().timeIntervalSince1970 - ts) <= Self.maxAgeSeconds
        else {
            return false
        }

        content.subtitle = ""
        if let title = payload["t"] as? String, !title.isEmpty {
            content.title = title
        } else {
            content.title = "Hermes"
        }
        if let body = payload["b"] as? String, !body.isEmpty {
            content.body = body
        } else {
            content.body = "New message"
        }

        let decryptedDataTitle = payload["dt"] as? String
        if var updatedBody = bodyDict {
            updatedBody.removeValue(forKey: "enc")
            if let dt = decryptedDataTitle, !dt.isEmpty {
                updatedBody["title"] = dt
            }
            if bodyWasString,
               let encoded = try? JSONSerialization.data(withJSONObject: updatedBody),
               let encodedStr = String(data: encoded, encoding: .utf8)
            {
                userInfo["body"] = encodedStr
            } else {
                userInfo["body"] = updatedBody
            }
            content.userInfo = userInfo
        } else {
            userInfo.removeValue(forKey: "enc")
            if let dt = decryptedDataTitle, !dt.isEmpty {
                userInfo["title"] = dt
            }
            content.userInfo = userInfo
        }
        return true
    }

    private func decodeBase64Url(_ value: String) -> Data? {
        var s = value
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let rem = s.count % 4
        if rem != 0 {
            s.append(String(repeating: "=", count: 4 - rem))
        }
        return Data(base64Encoded: s)
    }
}
`

const PUSH_KEY_STORE_SWIFT = `import Foundation
import React
import Security

@objc(HermesPushKeyStore)
public class HermesPushKeyStore: NSObject {
    private static let keyService = "${PUSH_KEY_SERVICE}"
    private static let keyAccount = "${PUSH_KEY_ACCOUNT}"

    @objc
    public static func requiresMainQueueSetup() -> Bool {
        return false
    }

    private func accessGroup() -> String? {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "HermesPushKeychainGroup") as? String,
              !group.isEmpty
        else {
            return nil
        }
        return group
    }

    private func encodeBase64Url(_ data: Data) -> String {
        return data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    @objc
    public func getOrCreatePushKey(
        _ resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let group = accessGroup() else {
            resolve(NSNull())
            return
        }

        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.keyService,
            kSecAttrAccount as String: Self.keyAccount,
            kSecAttrAccessGroup as String: group,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let readStatus = SecItemCopyMatching(query as CFDictionary, &item)
        if readStatus == errSecSuccess, let existing = item as? Data, existing.count == 32 {
            resolve(encodeBase64Url(existing))
            return
        }
        if readStatus != errSecItemNotFound {
            reject("E_KEYCHAIN_READ", "Failed to read push key (OSStatus \\(readStatus))", nil)
            return
        }

        var bytes = Data(count: 32)
        let randStatus = bytes.withUnsafeMutableBytes { buf -> Int32 in
            guard let ptr = buf.baseAddress else { return errSecParam }
            return SecRandomCopyBytes(kSecRandomDefault, 32, ptr)
        }
        guard randStatus == errSecSuccess else {
            reject("E_RNG", "Failed to generate push key", nil)
            return
        }

        let addQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.keyService,
            kSecAttrAccount as String: Self.keyAccount,
            kSecAttrAccessGroup as String: group,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            kSecValueData as String: bytes,
        ]
        let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
        if addStatus == errSecSuccess {
            resolve(encodeBase64Url(bytes))
            return
        }
        if addStatus == errSecDuplicateItem {
            var raced: CFTypeRef?
            if SecItemCopyMatching(query as CFDictionary, &raced) == errSecSuccess,
               let existing = raced as? Data, existing.count == 32
            {
                resolve(encodeBase64Url(existing))
                return
            }
        }
        reject("E_KEYCHAIN_WRITE", "Failed to persist push key (OSStatus \\(addStatus))", nil)
    }
}
`

const PUSH_KEY_STORE_OBJC = `#import <React/RCTBridgeModule.h>

@interface RCT_EXTERN_MODULE(HermesPushKeyStore, NSObject)

RCT_EXTERN_METHOD(getOrCreatePushKey:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

@end
`

function withHermesPushDecrypt(config) {
  const bundleId = config.ios?.bundleIdentifier || DEFAULT_BUNDLE_ID
  const defaultGroup = `$(AppIdentifierPrefix)${bundleId}`
  const pushGroup = `$(AppIdentifierPrefix)${bundleId}.push`

  config = withInfoPlist(config, mod => {
    mod.modResults.HermesPushKeychainGroup = pushGroup
    return mod
  })

  config = withEntitlementsPlist(config, mod => {
    const existing = Array.isArray(mod.modResults['keychain-access-groups'])
      ? mod.modResults['keychain-access-groups']
      : []
    // Keep the app's own default access group first so pre-existing
    // expo-secure-store Keychain entries remain accessible across upgrades.
    const merged = [defaultGroup, pushGroup, ...existing]
    mod.modResults['keychain-access-groups'] = [...new Set(merged)]
    return mod
  })

  config = withXcodeProject(config, mod => {
    const pbxProject = mod.modResults
    const platformRoot = mod.modRequest.platformProjectRoot
    const projectName = mod.modRequest.projectName || 'HermesConnect'

    const extDir = path.join(platformRoot, EXTENSION_NAME)
    fs.mkdirSync(extDir, { recursive: true })
    fs.writeFileSync(path.join(extDir, 'Info.plist'), buildExtensionInfoPlist(pushGroup))
    fs.writeFileSync(
      path.join(extDir, `${EXTENSION_NAME}.entitlements`),
      buildExtensionEntitlements(pushGroup),
    )
    fs.writeFileSync(
      path.join(extDir, 'NotificationService.swift'),
      NOTIFICATION_SERVICE_SWIFT,
    )

    addMainBridgeFiles(pbxProject, platformRoot, projectName, [
      ['HermesPushKeyStore.swift', PUSH_KEY_STORE_SWIFT],
      ['HermesPushKeyStore.m', PUSH_KEY_STORE_OBJC],
    ])

    ensureIosAppExtensionTarget(pbxProject, {
      extensionName: EXTENSION_NAME,
      extensionBundleId: `${bundleId}.NotificationService`,
      sourceFile: 'NotificationService.swift',
      deploymentTarget: '15.0',
      marketingVersion: config.version || '0.1.0',
      buildVersion: String(config.ios?.buildNumber || '1'),
      extraBuildSettings: {
        CODE_SIGN_ENTITLEMENTS: `${EXTENSION_NAME}/${EXTENSION_NAME}.entitlements`,
      },
    })

    return mod
  })

  return config
}

withHermesPushDecrypt._swiftSources = {
  NOTIFICATION_SERVICE_SWIFT,
  PUSH_KEY_STORE_SWIFT,
}

module.exports = withHermesPushDecrypt
