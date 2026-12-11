const { withXcodeProject, withInfoPlist } = require('@expo/config-plugins')
const fs = require('fs')
const path = require('path')
const {
  addMainBridgeFiles,
  ensureIosAppExtensionTarget,
} = require('./xcodeExtensionHelpers')

const EXTENSION_NAME = 'HermesLiveActivity'
const DEFAULT_BUNDLE_ID = 'dev.hermesconnect.app'

const WIDGET_INFO_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>$(DEVELOPMENT_LANGUAGE)</string>
  <key>CFBundleDisplayName</key>
  <string>HermesLiveActivity</string>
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
  <key>NSExtension</key>
  <dict>
    <key>NSExtensionPointIdentifier</key>
    <string>com.apple.widgetkit-extension</string>
  </dict>
</dict>
</plist>
`

const ACTIVITY_ATTRIBUTES_SWIFT = `public struct HermesActivityAttributes: ActivityAttributes {
    public struct ContentState: Codable, Hashable {
        public var status: String
        public var toolName: String
        public var modelName: String
        public var startedAt: Date

        public init(status: String, toolName: String, modelName: String, startedAt: Date = Date()) {
            self.status = status
            self.toolName = toolName
            self.modelName = modelName
            self.startedAt = startedAt
        }
    }

    public var sessionTitle: String

    public init(sessionTitle: String) {
        self.sessionTitle = sessionTitle
    }
}`

const WIDGET_SWIFT_CODE = `import ActivityKit
import WidgetKit
import SwiftUI

${ACTIVITY_ATTRIBUTES_SWIFT}

@available(iOS 16.2, *)
struct HermesLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: HermesActivityAttributes.self) { context in
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    Circle()
                        .fill(context.state.status == "approval" ? Color.orange : Color.green)
                        .frame(width: 8, height: 8)
                    Text(context.state.status == "approval" ? "Hermes Connect · Approval Required" : "Hermes Connect · Running")
                        .font(.system(size: 13, weight: .bold))
                        .foregroundColor(context.state.status == "approval" ? .orange : .white)
                    Spacer()
                    Text(context.state.startedAt, style: .timer)
                        .font(.system(size: 12, weight: .semibold, design: .monospaced))
                        .foregroundColor(.gray)
                        .multilineTextAlignment(.trailing)
                }
                HStack {
                    Text("$ \\(context.state.toolName)")
                        .font(.system(size: 12, weight: .medium, design: .monospaced))
                        .foregroundColor(Color(white: 0.9))
                        .lineLimit(1)
                        .privacySensitive()
                    Spacer()
                    Text(context.state.modelName)
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundColor(.gray)
                        .privacySensitive()
                }
            }
            .padding(16)
            .activityBackgroundTint(Color.black.opacity(0.92))
            .activitySystemActionForegroundColor(Color.white)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(context.state.status == "approval" ? Color.orange : Color.green)
                            .frame(width: 8, height: 8)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(context.state.status == "approval" ? "Approval Required" : "Hermes Connect is running")
                                .font(.system(size: 13, weight: .bold))
                                .foregroundColor(context.state.status == "approval" ? .orange : .white)
                            Text(context.state.modelName)
                                .font(.system(size: 11))
                                .foregroundColor(.gray)
                                .privacySensitive()
                        }
                    }
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Text(context.state.startedAt, style: .timer)
                        .font(.system(size: 12, weight: .semibold, design: .monospaced))
                        .foregroundColor(.white)
                        .multilineTextAlignment(.trailing)
                        .frame(width: 54)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    HStack {
                        Text("$ \\(context.state.toolName)")
                            .font(.system(size: 12, weight: .medium, design: .monospaced))
                            .foregroundColor(Color(white: 0.9))
                            .lineLimit(1)
                            .privacySensitive()
                        Spacer()
                        Text(context.state.status == "approval" ? "APPROVAL" : "ACTIVE")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundColor(context.state.status == "approval" ? .orange : .green)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(Color(white: 0.1))
                    .cornerRadius(10)
                }
            } compactLeading: {
                HStack(spacing: 4) {
                    Circle()
                        .fill(context.state.status == "approval" ? Color.orange : Color.green)
                        .frame(width: 7, height: 7)
                    Text(context.state.status == "approval" ? "Approve" : "⚡")
                        .font(.system(size: 11, weight: .bold))
                        .foregroundColor(context.state.status == "approval" ? .orange : .white)
                }
            } compactTrailing: {
                Text(context.state.startedAt, style: .timer)
                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    .foregroundColor(context.state.status == "approval" ? .orange : .white)
                    .multilineTextAlignment(.trailing)
                    .frame(width: 42)
            } minimal: {
                Circle()
                    .fill(context.state.status == "approval" ? Color.orange : Color.green)
                    .frame(width: 8, height: 8)
            }
        }
    }
}

@main
@available(iOS 16.2, *)
struct HermesWidgetBundle: WidgetBundle {
    var body: some Widget {
        HermesLiveActivityWidget()
    }
}
`

const BRIDGE_SWIFT_CODE = `import Foundation
import ActivityKit
import React

${ACTIVITY_ATTRIBUTES_SWIFT}

@objc(HermesLiveActivity)
public class HermesLiveActivityBridge: NSObject {
    private static var currentStartedAt: Date = Date()

    private static let lock = NSLock()
    private static var opChain: Task<Void, Never>?

    private static func enqueue(_ work: @escaping () async -> Void) {
        lock.lock()
        let prev = opChain
        let next = Task {
            await prev?.value
            await work()
        }
        opChain = next
        lock.unlock()
    }

    @objc
    public static func requiresMainQueueSetup() -> Bool {
        return false
    }

    @objc
    public func startOrUpdate(_ status: String, toolName: String, modelName: String, sessionTitle: String) {
        if #available(iOS 16.2, *) {
            Self.enqueue {
                guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }
                let existing = Activity<HermesActivityAttributes>.activities
                let staleDate = Date().addingTimeInterval(3600)
                if let first = existing.first {
                    let state = HermesActivityAttributes.ContentState(
                        status: status,
                        toolName: toolName,
                        modelName: modelName,
                        startedAt: Self.currentStartedAt
                    )
                    let content = ActivityContent(state: state, staleDate: staleDate)
                    await first.update(content)
                } else {
                    Self.currentStartedAt = Date()
                    let attrs = HermesActivityAttributes(sessionTitle: sessionTitle)
                    let state = HermesActivityAttributes.ContentState(
                        status: status,
                        toolName: toolName,
                        modelName: modelName,
                        startedAt: Self.currentStartedAt
                    )
                    let content = ActivityContent(state: state, staleDate: staleDate)
                    do {
                        _ = try Activity.request(attributes: attrs, content: content, pushType: nil)
                    } catch {
                    }
                }
            }
        }
    }

    @objc
    public func stopAll() {
        if #available(iOS 16.2, *) {
            Self.enqueue {
                for activity in Activity<HermesActivityAttributes>.activities {
                    await activity.end(nil, dismissalPolicy: .immediate)
                }
            }
        }
    }
}
`

const BRIDGE_OBJC_CODE = `#import <React/RCTBridgeModule.h>

@interface RCT_EXTERN_MODULE(HermesLiveActivity, NSObject)

RCT_EXTERN_METHOD(startOrUpdate:(NSString *)status
                  toolName:(NSString *)toolName
                  modelName:(NSString *)modelName
                  sessionTitle:(NSString *)sessionTitle)

RCT_EXTERN_METHOD(stopAll)

@end
`

module.exports = function withHermesLiveActivity(config) {
  config = withInfoPlist(config, mod => {
    mod.modResults.NSSupportsLiveActivities = true
    mod.modResults.NSSupportsLiveActivitiesFrequentUpdates = true
    return mod
  })

  config = withXcodeProject(config, mod => {
    const pbxProject = mod.modResults
    const platformRoot = mod.modRequest.platformProjectRoot
    const projectName = mod.modRequest.projectName || 'HermesConnect'

    const extDir = path.join(platformRoot, EXTENSION_NAME)
    fs.mkdirSync(extDir, { recursive: true })
    fs.writeFileSync(path.join(extDir, 'Info.plist'), WIDGET_INFO_PLIST)
    fs.writeFileSync(path.join(extDir, 'HermesLiveActivity.swift'), WIDGET_SWIFT_CODE)

    addMainBridgeFiles(pbxProject, platformRoot, projectName, [
      ['HermesLiveActivityBridge.swift', BRIDGE_SWIFT_CODE],
      ['HermesLiveActivityBridge.m', BRIDGE_OBJC_CODE],
    ])

    ensureIosAppExtensionTarget(pbxProject, {
      extensionName: EXTENSION_NAME,
      extensionBundleId: `${config.ios?.bundleIdentifier || DEFAULT_BUNDLE_ID}.LiveActivity`,
      sourceFile: 'HermesLiveActivity.swift',
      deploymentTarget: '16.2',
      marketingVersion: config.version || '0.1.0',
      buildVersion: String(config.ios?.buildNumber || '1'),
      extraBuildSettings: { SWIFT_EMIT_LOC_STRINGS: 'YES' },
    })

    return mod
  })

  return config
}
