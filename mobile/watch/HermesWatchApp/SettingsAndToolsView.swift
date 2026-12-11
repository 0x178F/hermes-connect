import SwiftUI

struct SettingsAndToolsView: View {
    @ObservedObject var controller: HermesWatchController
    @State private var confirmReset = false

    private let efforts = ["none", "low", "medium", "high", "xhigh", "max"]

    var body: some View {
        NavigationStack {
            List {
                Section("Model & Reasoning") {
                    NavigationLink {
                        WatchModelPickerView(controller: controller)
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Model")
                                .font(.caption)
                            Text(controller.state.sessionInfo.model ?? "Not selected")
                                .font(.caption2)
                                .foregroundColor(.secondary)
                                .lineLimit(1)
                        }
                    }

                    NavigationLink {
                        List {
                            ForEach(efforts, id: \.self) { eff in
                                Button {
                                    Task { await controller.setReasoningEffort(eff) }
                                } label: {
                                    HStack {
                                        Text(eff.uppercased())
                                            .font(.caption)
                                        Spacer()
                                        if controller.state.sessionInfo.reasoningEffort?.lowercased() == eff {
                                            Image(systemName: "checkmark")
                                                .foregroundColor(.green)
                                        }
                                    }
                                }
                            }
                        }
                        .navigationTitle("Reasoning")
                    } label: {
                        HStack {
                            Text("Reasoning")
                                .font(.caption)
                            Spacer()
                            Text(controller.state.sessionInfo.reasoningEffort ?? "default")
                                .font(.caption2)
                                .foregroundColor(.secondary)
                        }
                    }
                }

                Section("Tools") {
                    NavigationLink {
                        WatchWorkersView(controller: controller)
                    } label: {
                        HStack {
                            Label("Active Tasks", systemImage: "bolt.fill")
                                .font(.caption)
                            Spacer()
                            Text("\(controller.state.activeWorkers.count)")
                                .font(.caption2)
                                .foregroundColor(.secondary)
                        }
                    }

                    if controller.activeProfile != "default" {
                        // Gatekeeper pins each paired token to one profile; switching profiles requires re-pairing.
                        HStack {
                            Text("Profile")
                                .font(.caption)
                            Spacer()
                            Text(controller.activeProfile)
                                .font(.caption2)
                                .foregroundColor(.secondary)
                        }
                    }
                }

                Section("Connection") {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(controller.credentials?.serverLabel ?? "Hermes")
                            .font(.caption.bold())
                        Text(connectionStateLabel(controller.connectionState))
                            .font(.caption2)
                            .foregroundColor(controller.connectionState == .open ? .green : .orange)
                    }

                    Button {
                        controller.connectNow()
                    } label: {
                        Label("Reconnect", systemImage: "arrow.triangle.2.circlepath")
                            .font(.caption)
                    }

                    Button {
                        controller.requestPhoneSync()
                    } label: {
                        Label("Sync from iPhone", systemImage: "iphone.and.arrow.forward")
                            .font(.caption)
                    }

                    Button(role: .destructive) {
                        confirmReset = true
                    } label: {
                        Label("Reset Connection", systemImage: "trash")
                            .font(.caption)
                    }
                }
            }
            .navigationTitle("Settings")
            .alert("Reset Watch Pairing?", isPresented: $confirmReset) {
                Button("Reset", role: .destructive) {
                    controller.resetCredentials()
                }
                Button("Cancel", role: .cancel) {}
            }
        }
    }
}

private struct WatchModelPickerView: View {
    @ObservedObject var controller: HermesWatchController
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        List {
            if controller.state.modelProviders.isEmpty {
                ProgressView()
            } else {
                ForEach(controller.state.modelProviders) { prov in
                    Section(prov.name) {
                        ForEach(prov.models, id: \.self) { model in
                            let selected = controller.state.sessionInfo.model == model
                            Button {
                                Task {
                                    await controller.switchModel(model: model, provider: prov.slug)
                                    dismiss()
                                }
                            } label: {
                                HStack {
                                    Text(model)
                                        .font(.caption2)
                                        .lineLimit(2)
                                    Spacer()
                                    if selected {
                                        Image(systemName: "checkmark")
                                            .foregroundColor(.green)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        .navigationTitle("Select Model")
        .onAppear {
            Task { await controller.refreshModelInventory() }
        }
    }
}

private struct WatchWorkersView: View {
    @ObservedObject var controller: HermesWatchController

    var body: some View {
        List {
            if controller.state.activeWorkers.isEmpty {
                Text("No running tasks")
                    .font(.caption2)
                    .foregroundColor(.secondary)
            } else {
                ForEach(controller.state.activeWorkers) { worker in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(worker.label)
                            .font(.caption.bold())
                            .lineLimit(2)
                        if let detail = worker.detail, !detail.isEmpty {
                            Text(detail)
                                .font(.caption2)
                                .foregroundColor(.secondary)
                                .lineLimit(2)
                        }
                    }
                }
            }
        }
        .navigationTitle("Tasks")
        .onAppear {
            Task { await controller.refreshWorkers() }
        }
    }
}

func connectionStateLabel(_ state: ConnectionState) -> String {
    switch state {
    case .open: return "Connected"
    case .connecting: return "Connecting…"
    case .reconnecting: return "Reconnecting…"
    case .error: return "Connection error"
    case .idle, .closed: return "Disconnected"
    }
}
