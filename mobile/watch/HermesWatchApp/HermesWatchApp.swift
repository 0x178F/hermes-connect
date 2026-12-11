import SwiftUI

@main
struct HermesWatchApp: App {
    @StateObject private var controller = HermesWatchController()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            Group {
                if controller.isPaired {
                    TabView(selection: $controller.selectedTab) {
                        SessionsView(controller: controller)
                            .tag(0)
                        ChatView(controller: controller)
                            .tag(1)
                        SettingsAndToolsView(controller: controller)
                            .tag(2)
                    }
                    .tabViewStyle(.page)
                } else {
                    UnpairedWatchView(controller: controller)
                }
            }
            .onChange(of: scenePhase, initial: true) { _, phase in
                switch phase {
                case .active:
                    controller.handleBecomeActive()
                case .inactive:
                    controller.handleBecomeInactive()
                case .background:
                    controller.handleEnterBackground()
                @unknown default:
                    break
                }
            }
        }
    }
}

private struct UnpairedWatchView: View {
    @ObservedObject var controller: HermesWatchController

    var body: some View {
        ScrollView {
            VStack(spacing: 10) {
                Image(systemName: "applewatch.radiowaves.left.and.right")
                    .font(.title2)
                    .foregroundColor(.blue)
                Text("Hermes Connect")
                    .font(.headline)
                Text("Open Hermes Connect on iPhone to pair, then tap Sync.")
                    .font(.caption2)
                    .foregroundColor(.secondary)
                    .multilineTextAlignment(.center)
                Button {
                    controller.requestPhoneSync()
                } label: {
                    Label("Sync", systemImage: "arrow.triangle.2.circlepath")
                        .font(.caption)
                }
                .buttonStyle(.borderedProminent)
                .tint(.blue)
            }
            .padding()
        }
    }
}
