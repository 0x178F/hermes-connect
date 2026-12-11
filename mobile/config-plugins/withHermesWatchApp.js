const { withXcodeProject } = require('@expo/config-plugins')
const fs = require('fs')
const path = require('path')

const WATCH_TARGET_NAME = 'HermesWatch'
const DEFAULT_BUNDLE_ID = 'dev.hermesconnect.app'

function buildWatchInfoPlist(companionBundleId) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>$(DEVELOPMENT_LANGUAGE)</string>
  <key>CFBundleDisplayName</key>
  <string>Hermes Connect</string>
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
  <key>ITSAppUsesNonExemptEncryption</key>
  <false/>
  <key>WKApplication</key>
  <true/>
  <key>WKCompanionAppBundleIdentifier</key>
  <string>${companionBundleId}</string>
  <key>WKRunsIndependentlyOfCompanionApp</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
`
}

const WATCH_ASSETS_CONTENTS_JSON = JSON.stringify(
  {
    info: { author: 'xcode', version: 1 },
  },
  null,
  2,
)

const WATCH_APPICON_CONTENTS_JSON = JSON.stringify(
  {
    images: [
      {
        filename: 'AppIcon.png',
        idiom: 'universal',
        platform: 'watchos',
        size: '1024x1024',
      },
    ],
    info: { author: 'xcode', version: 1 },
  },
  null,
  2,
)

const WATCH_BRIDGE_SWIFT = `import Foundation
import React
import WatchConnectivity

@objc(HermesWatchBridge)
public final class HermesWatchBridge: RCTEventEmitter, WCSessionDelegate {
    private var hasListeners = false
    private var pendingCredentials: [String: Any]?
    private var pendingClear = false
    private var lastSyncedCredentials: [String: Any]?

    override init() {
        super.init()
        if WCSession.isSupported() {
            let session = WCSession.default
            session.delegate = self
            session.activate()
        }
    }

    @objc
    public override static func requiresMainQueueSetup() -> Bool {
        true
    }

    public override var methodQueue: DispatchQueue! {
        DispatchQueue.main
    }

    public override func supportedEvents() -> [String]! {
        ["hermesWatchSyncRequested"]
    }

    public override func startObserving() {
        hasListeners = true
    }

    public override func stopObserving() {
        hasListeners = false
    }

    public override func invalidate() {
        hasListeners = false
        super.invalidate()
    }

    @objc
    public func syncCredentials(
        _ payload: NSDictionary,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard WCSession.isSupported() else {
            resolve([
                "ok": false,
                "delivered": "unsupported",
                "paired": false,
                "installed": false,
            ])
            return
        }
        var dict = [String: Any]()
        for (k, v) in payload {
            guard let key = k as? String else { continue }
            if let s = v as? String {
                dict[key] = s
            } else if let n = v as? NSNumber {
                dict[key] = n
            }
        }
        dict["syncedAt"] = Date().timeIntervalSince1970
        pendingClear = false
        lastSyncedCredentials = dict

        let session = WCSession.default
        if session.activationState != .activated {
            pendingCredentials = dict
            session.delegate = self
            session.activate()
            resolve([
                "ok": true,
                "delivered": "queued",
                "paired": false,
                "installed": false,
            ])
            return
        }

        deliverToWatch(session: session, payload: dict, resolve: resolve)
    }

    private func deliverToWatch(
        session: WCSession,
        payload: [String: Any],
        resolve: RCTPromiseResolveBlock?
    ) {
        let paired = session.isPaired
        let installed = session.isWatchAppInstalled
        guard paired else {
            resolve?([
                "ok": false,
                "delivered": "unpaired",
                "paired": false,
                "installed": false,
            ])
            return
        }

        // Cancel any stale queued clear/sync userInfo transfers so an older
        // clear cannot arrive after these fresh credentials.
        for transfer in session.outstandingUserInfoTransfers {
            transfer.cancel()
        }

        do {
            try session.updateApplicationContext(payload)
        } catch {
            session.transferUserInfo(payload)
        }

        if session.isReachable {
            session.sendMessage(payload, replyHandler: nil, errorHandler: nil)
            resolve?([
                "ok": true,
                "delivered": "message",
                "paired": paired,
                "installed": installed,
            ])
        } else {
            resolve?([
                "ok": true,
                "delivered": "context",
                "paired": paired,
                "installed": installed,
            ])
        }
    }

    @objc
    public func clearCredentials(
        _ resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        pendingCredentials = nil
        lastSyncedCredentials = nil
        guard WCSession.isSupported() else {
            resolve(["ok": false])
            return
        }
        let session = WCSession.default
        if session.activationState != .activated {
            pendingClear = true
            session.activate()
            resolve(["ok": true, "delivered": "queued"])
            return
        }
        pendingClear = false
        guard session.isPaired else {
            resolve(["ok": false])
            return
        }
        deliverClearToWatch(session: session)
        resolve(["ok": true])
    }

    private func deliverClearToWatch(session: WCSession) {
        guard session.isPaired else { return }
        for transfer in session.outstandingUserInfoTransfers {
            transfer.cancel()
        }
        let payload: [String: Any] = ["action": "clear", "syncedAt": Date().timeIntervalSince1970]
        try? session.updateApplicationContext(payload)
        session.transferUserInfo(payload)
        if session.isReachable {
            session.sendMessage(payload, replyHandler: nil, errorHandler: nil)
        }
    }

    public func session(
        _ session: WCSession,
        activationDidCompleteWith activationState: WCSessionActivationState,
        error: Error?
    ) {
        DispatchQueue.main.async { [weak self] in
            guard let self, activationState == .activated else { return }
            if self.pendingClear {
                self.pendingClear = false
                self.deliverClearToWatch(session: session)
                return
            }
            if let pending = self.pendingCredentials {
                self.pendingCredentials = nil
                self.deliverToWatch(session: session, payload: pending, resolve: nil)
            }
        }
    }

    public func sessionDidBecomeInactive(_ session: WCSession) {}

    public func sessionDidDeactivate(_ session: WCSession) {
        session.activate()
    }

    public func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        handleIncomingWatchRequest(message)
    }

    public func session(
        _ session: WCSession,
        didReceiveMessage message: [String: Any],
        replyHandler: @escaping ([String: Any]) -> Void
    ) {
        let isRequestSync = (message["type"] as? String) == "requestSync"
        DispatchQueue.main.async { [weak self] in
            if isRequestSync, var fresh = self?.lastSyncedCredentials {
                // Stamp a fresh syncedAt so a Watch that recently ran Reset Connection
                // (advancing clearedAtTs) accepts this explicit resync reply.
                fresh["syncedAt"] = Date().timeIntervalSince1970
                replyHandler(fresh)
            } else {
                replyHandler(["ok": true])
            }
            if isRequestSync, let self, self.hasListeners {
                self.sendEvent(withName: "hermesWatchSyncRequested", body: [:])
            }
        }
    }

    public func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
        handleIncomingWatchRequest(userInfo)
    }

    private func handleIncomingWatchRequest(_ message: [String: Any]) {
        guard (message["type"] as? String) == "requestSync" else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self, self.hasListeners else { return }
            self.sendEvent(withName: "hermesWatchSyncRequested", body: [:])
        }
    }
}
`

const WATCH_BRIDGE_OBJC = `#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>

@interface RCT_EXTERN_MODULE(HermesWatchBridge, RCTEventEmitter)

RCT_EXTERN_METHOD(syncCredentials:(NSDictionary *)payload
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(clearCredentials:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

@end
`

function listSwiftFiles(dir) {
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter(name => name.endsWith('.swift'))
    .sort()
}

function withHermesWatchApp(config) {
  const bundleId = config.ios?.bundleIdentifier || DEFAULT_BUNDLE_ID
  const watchBundleId = `${bundleId}.watchkitapp`

  return withXcodeProject(config, mod => {
    const pbxProject = mod.modResults
    const platformRoot = mod.modRequest.platformProjectRoot
    const projectRoot = mod.modRequest.projectRoot
    const projectName = mod.modRequest.projectName || 'HermesConnect'

    const mainDir = path.join(platformRoot, projectName)
    fs.mkdirSync(mainDir, { recursive: true })
    fs.writeFileSync(path.join(mainDir, 'HermesWatchBridge.swift'), WATCH_BRIDGE_SWIFT)
    fs.writeFileSync(path.join(mainDir, 'HermesWatchBridge.m'), WATCH_BRIDGE_OBJC)

    const mainTarget = pbxProject.getFirstTarget()
    const mainGroupKey =
      pbxProject.findPBXGroupKey({ name: projectName }) ||
      pbxProject.findPBXGroupKey({ path: projectName })

    pbxProject.addSourceFile(
      `${projectName}/HermesWatchBridge.swift`,
      { target: mainTarget.uuid },
      mainGroupKey,
    )
    pbxProject.addSourceFile(
      `${projectName}/HermesWatchBridge.m`,
      { target: mainTarget.uuid },
      mainGroupKey,
    )
    pbxProject.addFramework('WatchConnectivity.framework', {
      target: mainTarget.uuid,
      weak: true,
    })

    const watchDir = path.join(platformRoot, WATCH_TARGET_NAME)
    fs.mkdirSync(watchDir, { recursive: true })
    fs.writeFileSync(
      path.join(watchDir, 'Info.plist'),
      buildWatchInfoPlist(bundleId),
    )

    const coreSrcDir = path.join(
      projectRoot,
      'watch',
      'HermesWatchCore',
      'Sources',
      'HermesWatchCore',
    )
    const appSrcDir = path.join(projectRoot, 'watch', 'HermesWatchApp')
    const copiedSwiftPaths = []

    const copiedSwiftNames = new Set()
    for (const dir of [coreSrcDir, appSrcDir]) {
      for (const fileName of listSwiftFiles(dir)) {
        const dest = path.join(watchDir, fileName)
        fs.copyFileSync(path.join(dir, fileName), dest)
        copiedSwiftNames.add(fileName)
        copiedSwiftPaths.push(`${WATCH_TARGET_NAME}/${fileName}`)
      }
    }
    const staleSwiftPaths = []
    for (const existingName of listSwiftFiles(watchDir)) {
      if (!copiedSwiftNames.has(existingName)) {
        try {
          fs.unlinkSync(path.join(watchDir, existingName))
        } catch {}
        staleSwiftPaths.push(`${WATCH_TARGET_NAME}/${existingName}`)
      }
    }

    const assetsDir = path.join(watchDir, 'Assets.xcassets')
    const appIconDir = path.join(assetsDir, 'AppIcon.appiconset')
    fs.mkdirSync(appIconDir, { recursive: true })
    fs.writeFileSync(
      path.join(assetsDir, 'Contents.json'),
      WATCH_ASSETS_CONTENTS_JSON,
    )
    fs.writeFileSync(
      path.join(appIconDir, 'Contents.json'),
      WATCH_APPICON_CONTENTS_JSON,
    )

    const watchIconSrc = path.join(projectRoot, 'assets', 'watch-icon.png')
    const fallbackIconSrc = path.join(projectRoot, 'assets', 'icon.png')
    const iconSrc = fs.existsSync(watchIconSrc) ? watchIconSrc : fallbackIconSrc
    if (fs.existsSync(iconSrc)) {
      fs.copyFileSync(iconSrc, path.join(appIconDir, 'AppIcon.png'))
    }

    const marketingVersion = config.version || '0.1.0'
    const buildVersion = String(config.ios?.buildNumber || '1')

    const nativeTargets = pbxProject.pbxNativeTargetSection() || {}
    const existingWatchTarget = Object.values(nativeTargets).find(
      t =>
        t &&
        typeof t === 'object' &&
        String(t.name || '').replace(/^"|"$/g, '') === WATCH_TARGET_NAME,
    )

    let watchTargetObj = existingWatchTarget
    let watchTargetUuid = null
    if (existingWatchTarget) {
      for (const [k, v] of Object.entries(nativeTargets)) {
        if (v === existingWatchTarget) {
          watchTargetUuid = k
          break
        }
      }
    }

    if (!existingWatchTarget) {
      // Ensure sections exist so xcode's addTargetDependency never silently no-ops
      // on a fresh Expo prebuild project.pbxproj.
      pbxProject.hash.project.objects.PBXTargetDependency =
        pbxProject.hash.project.objects.PBXTargetDependency || {}
      pbxProject.hash.project.objects.PBXContainerItemProxy =
        pbxProject.hash.project.objects.PBXContainerItemProxy || {}

      const target = pbxProject.addTarget(
        WATCH_TARGET_NAME,
        'watch2_app',
        WATCH_TARGET_NAME,
        watchBundleId,
      )
      watchTargetObj = target.pbxNativeTarget
      watchTargetUuid = target.uuid

      // Modern single-target SwiftUI watchOS app uses com.apple.product-type.application
      // (WKApplication = true, no separate WatchKit extension).
      target.pbxNativeTarget.productType = '"com.apple.product-type.application"'

      // Mark the embedded HermesWatch.app build file with RemoveHeadersOnCopy
      const buildFiles = pbxProject.pbxBuildFileSection()
      for (const bfKey of Object.keys(buildFiles)) {
        const bf = buildFiles[bfKey]
        if (
          bf &&
          typeof bf === 'object' &&
          bf.fileRef === target.pbxNativeTarget.productReference
        ) {
          bf.settings = { ATTRIBUTES: ['RemoveHeadersOnCopy'] }
        }
      }

      const watchGroup = pbxProject.pbxCreateGroup(WATCH_TARGET_NAME, '')
      const rootGroupKey = pbxProject.getFirstProject().firstProject.mainGroup
      pbxProject.addToPbxGroup(watchGroup, rootGroupKey)

      pbxProject.addBuildPhase(
        copiedSwiftPaths,
        'PBXSourcesBuildPhase',
        'Sources',
        target.uuid,
      )
      pbxProject.addBuildPhase(
        [],
        'PBXFrameworksBuildPhase',
        'Frameworks',
        target.uuid,
      )
      pbxProject.addBuildPhase(
        [`${WATCH_TARGET_NAME}/Assets.xcassets`],
        'PBXResourcesBuildPhase',
        'Resources',
        target.uuid,
      )
    } else if (watchTargetUuid) {
      const watchGroupKey = pbxProject.findPBXGroupKey({ name: WATCH_TARGET_NAME })
      for (const stalePath of staleSwiftPaths) {
        if (pbxProject.hasFile(stalePath)) {
          pbxProject.removeSourceFile(
            stalePath,
            { target: watchTargetUuid },
            watchGroupKey,
          )
        }
      }
      for (const swiftPath of copiedSwiftPaths) {
        if (!pbxProject.hasFile(swiftPath)) {
          pbxProject.addSourceFile(
            swiftPath,
            { target: watchTargetUuid },
            watchGroupKey,
          )
        }
      }
    }

    if (watchTargetObj) {
      const configs = pbxProject.pbxXCBuildConfigurationSection()
      const configList =
        pbxProject.pbxXCConfigurationList()[watchTargetObj.buildConfigurationList]
      const watchConfigIds = new Set(
        (configList?.buildConfigurations || []).map(c => c.value),
      )

      for (const key of Object.keys(configs)) {
        if (!watchConfigIds.has(key)) continue
        const cfg = configs[key]
        if (!cfg || typeof cfg !== 'object' || !cfg.buildSettings) continue

        cfg.buildSettings.SDKROOT = 'watchos'
        cfg.buildSettings.SUPPORTED_PLATFORMS = '"watchos watchsimulator"'
        cfg.buildSettings.WATCHOS_DEPLOYMENT_TARGET = '10.0'
        cfg.buildSettings.TARGETED_DEVICE_FAMILY = '4'
        cfg.buildSettings.SWIFT_VERSION = '5.0'
        cfg.buildSettings.PRODUCT_NAME = `"${WATCH_TARGET_NAME}"`
        cfg.buildSettings.PRODUCT_BUNDLE_IDENTIFIER = `"${watchBundleId}"`
        cfg.buildSettings.INFOPLIST_FILE = `${WATCH_TARGET_NAME}/Info.plist`
        cfg.buildSettings.GENERATE_INFOPLIST_FILE = 'NO'
        cfg.buildSettings.CURRENT_PROJECT_VERSION = buildVersion
        cfg.buildSettings.MARKETING_VERSION = marketingVersion
        cfg.buildSettings.SKIP_INSTALL = 'YES'
        cfg.buildSettings.SUPPORTS_MACCATALYST = 'NO'
        cfg.buildSettings.CLANG_ENABLE_MODULES = 'YES'
        cfg.buildSettings.ASSETCATALOG_COMPILER_APPICON_NAME = 'AppIcon'
        cfg.buildSettings.LD_RUNPATH_SEARCH_PATHS =
          '"$(inherited) @executable_path/Frameworks"'
        delete cfg.buildSettings.IPHONEOS_DEPLOYMENT_TARGET
      }
    }

    return mod
  })
}

withHermesWatchApp._swiftSources = {
  WATCH_BRIDGE_SWIFT,
}

module.exports = withHermesWatchApp
