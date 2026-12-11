import SwiftUI
import UIKit

struct ChatView: View {
    @ObservedObject var controller: HermesWatchController
    @State private var draft = ""
    @State private var expandedReasoningIds: Set<String> = []
    @State private var zoomedImage: UIImage?
    @State private var showSlashSheet = false

    private var statusColor: Color {
        switch controller.connectionState {
        case .open: return .green
        case .connecting, .reconnecting: return .orange
        case .error: return .red
        case .idle, .closed: return .gray
        }
    }

    private var headerTitle: String {
        let raw = controller.state.sessionInfo.title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !raw.isEmpty { return raw }
        return "Hermes"
    }

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 8) {
                        statusHeader

                        if let err = controller.connectionError ?? controller.state.lastError {
                            Text(err)
                                .font(.caption2)
                                .foregroundColor(.red)
                                .padding(6)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(Color.red.opacity(0.15))
                                .clipShape(RoundedRectangle(cornerRadius: 8))
                        }

                        if !controller.state.activeWorkers.isEmpty {
                            HStack(spacing: 4) {
                                Image(systemName: "bolt.fill")
                                    .font(.caption2)
                                    .foregroundColor(.yellow)
                                Text("\(controller.state.activeWorkers.count) active \(controller.state.activeWorkers.count == 1 ? "task" : "tasks")")
                                    .font(.caption2)
                                    .foregroundColor(.secondary)
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(Color.yellow.opacity(0.12))
                            .clipShape(Capsule())
                        }

                        if controller.state.olderMessagesCursor != nil {
                            Button {
                                Task { await controller.loadOlderMessages() }
                            } label: {
                                if controller.isLoadingOlder {
                                    ProgressView()
                                } else {
                                    Text("Older messages")
                                        .font(.caption2)
                                }
                            }
                            .buttonStyle(.bordered)
                            .frame(maxWidth: .infinity)
                        }

                        if controller.isSwitchingSession {
                            ProgressView()
                                .frame(maxWidth: .infinity, minHeight: 60)
                        } else if controller.state.messages.isEmpty {
                            VStack(spacing: 6) {
                                Image(systemName: "sparkles")
                                    .font(.title3)
                                    .foregroundColor(.secondary)
                                Text("Send or dictate a message")
                                    .font(.caption2)
                                    .foregroundColor(.secondary)
                                    .multilineTextAlignment(.center)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 20)
                        } else {
                            ForEach(controller.state.messages) { msg in
                                messageRow(msg)
                                    .id(msg.id)
                            }
                        }

                        if let approval = controller.state.pendingApproval {
                            ApprovalCardView(
                                approval: approval,
                                isSubmitting: controller.inFlightApprovalPromptId == approval.promptId
                            ) { choice in
                                let expectedId = approval.promptId
                                Task {
                                    await controller.respondApproval(
                                        choice: choice,
                                        expectedPromptId: expectedId
                                    )
                                }
                            }
                            .id(approval.promptId)
                        }

                        if let clarify = controller.state.pendingClarify {
                            ClarifyCardView(clarify: clarify) { answer in
                                Task { await controller.respondClarify(answer: answer) }
                            }
                            .id("clarify-card")
                        }

                        composerBar
                            .id("bottom-anchor")
                    }
                    .padding(.horizontal, 4)
                    .padding(.bottom, 8)
                }
                .onChange(of: controller.state.messages.last?.id) { _, next in
                    if next != nil {
                        withAnimation {
                            proxy.scrollTo("bottom-anchor", anchor: .bottom)
                        }
                    }
                }
                .onChange(of: controller.state.pendingApproval?.promptId) { _, next in
                    if let next {
                        withAnimation { proxy.scrollTo(next, anchor: .bottom) }
                    }
                }
                .onChange(of: controller.state.pendingClarify.map { "\($0.promptId):\($0.qid ?? "")" }) { _, next in
                    if next != nil {
                        withAnimation { proxy.scrollTo("clarify-card", anchor: .bottom) }
                    }
                }
            }
            .navigationTitle(headerTitle)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        controller.selectedTab = 0
                    } label: {
                        Image(systemName: "line.3.horizontal")
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Task { await controller.createNewSession() }
                    } label: {
                        Image(systemName: "square.and.pencil")
                    }
                    .disabled(controller.connectionState != .open)
                }
            }
            .sheet(isPresented: $showSlashSheet) {
                SlashQuickSheet(controller: controller)
            }
            .sheet(isPresented: Binding(
                get: { zoomedImage != nil },
                set: { if !$0 { zoomedImage = nil } }
            )) {
                if let uiImage = zoomedImage {
                    ScrollView([.horizontal, .vertical]) {
                        Image(uiImage: uiImage)
                            .resizable()
                            .scaledToFit()
                    }
                }
            }
        }
    }

    private var statusHeader: some View {
        HStack(spacing: 5) {
            Circle()
                .fill(statusColor)
                .frame(width: 6, height: 6)
            if let model = controller.state.sessionInfo.model, !model.isEmpty {
                Text(model)
                    .font(.system(size: 10))
                    .foregroundColor(.secondary)
                    .lineLimit(1)
            } else {
                Text(connectionStateLabel(controller.connectionState))
                    .font(.system(size: 10))
                    .foregroundColor(.secondary)
            }
            Spacer()
            if controller.state.isStreaming {
                ProgressView()
                    .scaleEffect(0.6)
            }
        }
        .padding(.horizontal, 4)
    }

    @ViewBuilder
    private func messageRow(_ msg: ChatMessageItem) -> some View {
        let isUser = msg.role == "user"
        VStack(alignment: isUser ? .trailing : .leading, spacing: 4) {
            if let reasoning = msg.reasoning, !reasoning.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                let expanded = expandedReasoningIds.contains(msg.id)
                Button {
                    if expanded { expandedReasoningIds.remove(msg.id) }
                    else { expandedReasoningIds.insert(msg.id) }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: expanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9))
                        Text("Thinking")
                            .font(.system(size: 10, weight: .medium))
                    }
                    .foregroundColor(.secondary)
                }
                .buttonStyle(.plain)

                if expanded {
                    Text(reasoning)
                        .font(.system(size: 11))
                        .foregroundColor(.secondary)
                        .padding(6)
                        .background(Color.white.opacity(0.06))
                        .clipShape(RoundedRectangle(cornerRadius: 8))
                        .privacySensitive()
                }
            }

            if !msg.tools.isEmpty {
                VStack(alignment: .leading, spacing: 3) {
                    ForEach(msg.tools) { tool in
                        HStack(spacing: 4) {
                            if tool.status == "running" {
                                ProgressView().scaleEffect(0.5)
                            } else {
                                Image(systemName: tool.status == "error" ? "xmark.circle.fill" : "checkmark.circle.fill")
                                    .font(.system(size: 10))
                                    .foregroundColor(tool.status == "error" ? .red : .green)
                            }
                            Text(tool.name)
                                .font(.system(size: 11, design: .monospaced))
                                .lineLimit(1)
                        }
                        .padding(.horizontal, 6)
                        .padding(.vertical, 3)
                        .background(Color.white.opacity(0.08))
                        .clipShape(Capsule())
                    }
                }
            }

            if !msg.text.isEmpty {
                Text(msg.text)
                    .font(.system(size: 13))
                    .foregroundColor(isUser ? .white : .primary)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 7)
                    .background(isUser ? Color.blue.opacity(0.85) : Color.white.opacity(0.12))
                    .clipShape(RoundedRectangle(cornerRadius: 12))
                    .frame(maxWidth: .infinity, alignment: isUser ? .trailing : .leading)
                    .privacySensitive()
            }

            if !msg.previewFileNames.isEmpty {
                ForEach(msg.previewFileNames, id: \.self) { fileName in
                    previewCard(fileName: fileName)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: isUser ? .trailing : .leading)
    }

    @ViewBuilder
    private func previewCard(fileName: String) -> some View {
        if !HermesWatchController.isSupportedPreviewImage(fileName) {
            HStack(spacing: 5) {
                Image(systemName: "doc")
                    .font(.caption2)
                Text(fileName)
                    .font(.caption2)
                    .lineLimit(1)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(Color.white.opacity(0.08))
            .clipShape(RoundedRectangle(cornerRadius: 8))
            .privacySensitive()
        } else if let uiImage = controller.previewImages[fileName] {
            Button {
                zoomedImage = uiImage
            } label: {
                Image(uiImage: uiImage)
                    .resizable()
                    .scaledToFit()
                    .frame(maxHeight: 110)
                    .clipShape(RoundedRectangle(cornerRadius: 10))
                    .privacySensitive()
            }
            .buttonStyle(.plain)
        } else {
            Button {
                controller.failedPreviews.remove(fileName)
                Task { await controller.fetchPreviewImage(fileName: fileName) }
            } label: {
                HStack(spacing: 5) {
                    if controller.loadingPreviews.contains(fileName) {
                        ProgressView().scaleEffect(0.6)
                    } else {
                        Image(systemName: controller.failedPreviews.contains(fileName) ? "arrow.clockwise" : "photo")
                            .font(.caption2)
                    }
                    Text(fileName)
                        .font(.caption2)
                        .lineLimit(1)
                }
            }
            .buttonStyle(.bordered)
            .onAppear {
                if !controller.failedPreviews.contains(fileName) {
                    Task { await controller.fetchPreviewImage(fileName: fileName) }
                }
            }
        }
    }

    private var composerBar: some View {
        VStack(spacing: 6) {
            if controller.state.isStreaming {
                Button(role: .destructive) {
                    Task { await controller.interrupt() }
                } label: {
                    Label("Stop", systemImage: "stop.fill")
                        .font(.caption)
                }
                .buttonStyle(.borderedProminent)
                .tint(.red)
            }

            HStack(spacing: 4) {
                TextField("Message / dictate...", text: $draft)
                    .onSubmit {
                        submitDraft()
                    }
                Button {
                    showSlashSheet = true
                } label: {
                    Text("/")
                        .font(.system(size: 13, weight: .bold, design: .monospaced))
                }
                .frame(width: 28)
                .buttonStyle(.bordered)
            }

            if !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Button {
                    submitDraft()
                } label: {
                    Label("Send", systemImage: "arrow.up.circle.fill")
                        .font(.caption)
                }
                .buttonStyle(.borderedProminent)
                .tint(.blue)
                .disabled(controller.connectionState != .open)
            }
        }
        .padding(.top, 4)
    }

    private func submitDraft() {
        guard controller.connectionState == .open else { return }
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        draft = ""
        Task { await controller.sendPrompt(text) }
    }
}

private func stripBidiAndControls(_ text: String) -> String {
    let filtered = text.unicodeScalars.filter { scalar in
        let v = scalar.value
        if (v < 0x20 && v != 0x09 && v != 0x0A) || v == 0x7F {
            return false
        }
        if (0x202A...0x202E).contains(v) || (0x2066...0x2069).contains(v) {
            return false
        }
        if v == 0x200E || v == 0x200F || v == 0x061C {
            return false
        }
        return true
    }
    return String(String.UnicodeScalarView(filtered))
}

private struct ApprovalCardView: View {
    let approval: PendingApproval
    let isSubmitting: Bool
    let onDecide: (String) -> Void
    @State private var confirmAlways = false

    var body: some View {
        let safeCommand = stripBidiAndControls(approval.command)
        let safeDesc = approval.description.map(stripBidiAndControls)

        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 4) {
                Image(systemName: "exclamationmark.shield.fill")
                    .foregroundColor(.orange)
                Text("Approval Required")
                    .font(.caption.bold())
                    .foregroundColor(.orange)
            }
            if !safeCommand.isEmpty {
                ScrollView {
                    Text(safeCommand)
                        .font(.system(size: 11, design: .monospaced))
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: 96)
            }
            if let desc = safeDesc, !desc.isEmpty {
                Text(desc)
                    .font(.caption2)
                    .foregroundColor(.secondary)
                    .lineLimit(3)
            }
            HStack(spacing: 4) {
                Button("Once") { onDecide("once") }
                    .buttonStyle(.borderedProminent)
                    .tint(.green)
                    .font(.caption2)
                Button("Deny") { onDecide("deny") }
                    .buttonStyle(.bordered)
                    .tint(.red)
                    .font(.caption2)
            }
            .disabled(isSubmitting)
            let allowSession = approval.choices.isEmpty || approval.choices.contains("session")
            let allowAlways = approval.choices.isEmpty || approval.choices.contains("always")
            if allowSession || allowAlways {
                HStack(spacing: 4) {
                    if allowSession {
                        Button("Session") { onDecide("session") }
                            .buttonStyle(.bordered)
                            .font(.caption2)
                    }
                    if allowAlways {
                        Button("Always") { confirmAlways = true }
                            .buttonStyle(.bordered)
                            .tint(.orange)
                            .font(.caption2)
                    }
                }
                .disabled(isSubmitting)
            }
        }
        .padding(8)
        .background(Color.orange.opacity(0.14))
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .privacySensitive()
        .onChange(of: approval.promptId) { _, _ in
            confirmAlways = false
        }
        .confirmationDialog(
            "Always allow this command?",
            isPresented: $confirmAlways,
            titleVisibility: .visible
        ) {
            Button("Always Allow", role: .destructive) {
                onDecide("always")
            }
            Button("Cancel", role: .cancel) {}
        }
    }
}

private struct ClarifyCardView: View {
    let clarify: PendingClarify
    let onAnswer: (String) -> Void
    @State private var freeText = ""
    @State private var selectedChoices: Set<String> = []

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 4) {
                Image(systemName: "questionmark.circle.fill")
                    .foregroundColor(.cyan)
                Text("Question")
                    .font(.caption.bold())
                    .foregroundColor(.cyan)
            }
            Text(stripBidiAndControls(clarify.question))
                .font(.caption)

            ForEach(clarify.choices, id: \.self) { choice in
                let isSelected = selectedChoices.contains(choice)
                Button {
                    if clarify.multiSelect {
                        if isSelected {
                            selectedChoices.remove(choice)
                        } else {
                            selectedChoices.insert(choice)
                        }
                    } else {
                        onAnswer(choice)
                    }
                } label: {
                    HStack(spacing: 4) {
                        if clarify.multiSelect {
                            Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                                .font(.caption2)
                        }
                        Text(stripBidiAndControls(choice))
                            .font(.caption2)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .buttonStyle(.bordered)
                .tint(clarify.multiSelect && isSelected ? .cyan : nil)
            }

            if clarify.multiSelect && !selectedChoices.isEmpty {
                Button {
                    let ordered = clarify.choices.filter { selectedChoices.contains($0) }
                    selectedChoices.removeAll()
                    onAnswer(ordered.joined(separator: ", "))
                } label: {
                    Text("Send (\(selectedChoices.count))")
                        .font(.caption2.bold())
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .tint(.cyan)
            }

            TextField("Type or dictate answer...", text: $freeText)
                .onSubmit {
                    let ans = freeText.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !ans.isEmpty else { return }
                    freeText = ""
                    selectedChoices.removeAll()
                    onAnswer(ans)
                }
        }
        .padding(8)
        .background(Color.cyan.opacity(0.14))
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .privacySensitive()
        .onChange(of: "\(clarify.promptId):\(clarify.qid ?? "")") { _, _ in
            freeText = ""
            selectedChoices.removeAll()
        }
    }
}

private struct SlashQuickSheet: View {
    @ObservedObject var controller: HermesWatchController
    @Environment(\.dismiss) private var dismiss

    private let defaults = ["/status", "/compact", "/usage", "/new", "/clear"]

    var body: some View {
        List {
            if !controller.slashCompletions.isEmpty {
                ForEach(controller.slashCompletions.prefix(15)) { item in
                    Button {
                        dismiss()
                        Task { await controller.runSlashCommand(item.text) }
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.display)
                                .font(.caption.bold())
                            if !item.meta.isEmpty {
                                Text(item.meta)
                                    .font(.caption2)
                                    .foregroundColor(.secondary)
                                    .lineLimit(1)
                            }
                        }
                    }
                }
            } else {
                ForEach(defaults, id: \.self) { cmd in
                    Button(cmd) {
                        dismiss()
                        Task { await controller.runSlashCommand(cmd) }
                    }
                }
            }
        }
        .navigationTitle("Commands")
        .onAppear {
            Task { await controller.fetchSlashCompletions() }
        }
    }
}
