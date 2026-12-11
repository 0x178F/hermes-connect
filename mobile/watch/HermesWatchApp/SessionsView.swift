import SwiftUI

struct SessionsView: View {
    @ObservedObject var controller: HermesWatchController
    @State private var showCron = false
    @State private var searchQuery = ""
    private enum PendingFollowUp {
        case rename(SessionListRow)
        case delete(SessionListRow)
    }

    @State private var actionRow: SessionListRow?
    @State private var pendingFollowUp: PendingFollowUp?
    @State private var renameRow: SessionListRow?
    @State private var renameDraft = ""
    @State private var deleteCandidate: SessionListRow?

    private var sections: [SessionSectionGroup] {
        SessionGrouping.group(
            rows: controller.state.sessions,
            pinnedIds: controller.state.pinnedSessionIds,
            cronOnly: showCron
        )
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Button {
                        Task { await controller.createNewSession() }
                    } label: {
                        Label("New Chat", systemImage: "plus.circle.fill")
                            .foregroundColor(.blue)
                    }
                    .disabled(controller.connectionState != .open)

                    HStack(spacing: 4) {
                        Button(showCron ? "Chats" : "• Chats") {
                            showCron = false
                        }
                        .font(.caption2)
                        .buttonStyle(.bordered)
                        .tint(showCron ? .gray : .blue)

                        Button(showCron ? "• Cron" : "Cron") {
                            showCron = true
                        }
                        .font(.caption2)
                        .buttonStyle(.bordered)
                        .tint(showCron ? .blue : .gray)
                    }

                    TextField("Search sessions...", text: $searchQuery)
                        .onSubmit {
                            Task { await controller.loadSessions(query: searchQuery) }
                        }
                }

                if controller.isLoadingSessions && controller.state.sessions.isEmpty {
                    ProgressView()
                } else if sections.isEmpty {
                    Text(showCron ? "No cron sessions" : "No sessions found")
                        .font(.caption2)
                        .foregroundColor(.secondary)
                } else {
                    ForEach(sections) { group in
                        Section(group.key.displayTitle) {
                            ForEach(group.rows) { row in
                                sessionRowButton(row)
                                    .privacySensitive()
                                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                        Button(role: .destructive) {
                                            deleteCandidate = row
                                        } label: {
                                            Label("Delete", systemImage: "trash")
                                        }
                                        Button {
                                            actionRow = row
                                        } label: {
                                            Label("Actions", systemImage: "ellipsis")
                                        }
                                        .tint(.blue)
                                    }
                            }
                        }
                    }
                }
            }
            .navigationTitle("Sessions")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Task { await controller.loadSessions(query: searchQuery.isEmpty ? nil : searchQuery) }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                }
            }
            .sheet(item: $actionRow, onDismiss: {
                guard let followUp = pendingFollowUp else { return }
                pendingFollowUp = nil
                switch followUp {
                case .rename(let row):
                    renameDraft = row.displayTitle
                    renameRow = row
                case .delete(let row):
                    deleteCandidate = row
                }
            }) { row in
                let pinned = isRowPinned(row)
                SessionActionsSheet(
                    row: row,
                    isPinned: pinned,
                    onTogglePin: {
                        let pinTarget = (row.resolvedId.map { controller.state.pinnedSessionIds.contains($0) } == true && !controller.state.pinnedSessionIds.contains(row.id))
                            ? (row.resolvedId ?? row.id)
                            : row.id
                        controller.togglePin(sessionId: pinTarget)
                        actionRow = nil
                    },
                    onRename: {
                        pendingFollowUp = .rename(row)
                        actionRow = nil
                    },
                    onFork: {
                        actionRow = nil
                        Task { await controller.forkSession(id: row.id) }
                    },
                    onDelete: {
                        pendingFollowUp = .delete(row)
                        actionRow = nil
                    }
                )
            }
            .sheet(item: $renameRow) { row in
                VStack(spacing: 8) {
                    Text("Rename")
                        .font(.caption.bold())
                    TextField("Title", text: $renameDraft)
                    Button("Save") {
                        let target = row
                        let title = renameDraft
                        renameRow = nil
                        Task { await controller.renameSession(id: target.id, newTitle: title) }
                    }
                    .buttonStyle(.borderedProminent)
                }
                .padding()
            }
            .alert("Delete Session?", isPresented: Binding(
                get: { deleteCandidate != nil },
                set: { if !$0 { deleteCandidate = nil } }
            )) {
                Button("Delete", role: .destructive) {
                    if let row = deleteCandidate {
                        deleteCandidate = nil
                        Task { await controller.deleteSession(id: row.id) }
                    }
                }
                Button("Cancel", role: .cancel) {
                    deleteCandidate = nil
                }
            } message: {
                Text(deleteCandidate?.displayTitle ?? "")
            }
        }
    }

    private func isRowPinned(_ row: SessionListRow) -> Bool {
        if controller.state.pinnedSessionIds.contains(row.id) { return true }
        if let resolved = row.resolvedId, controller.state.pinnedSessionIds.contains(resolved) {
            return true
        }
        return false
    }

    private func sessionRowButton(_ row: SessionListRow) -> some View {
        let isActive = row.id == controller.state.activeSessionId || row.id == controller.state.storedSessionId
        let isPinned = isRowPinned(row)
        return Button {
            Task { await controller.resumeSession(id: row.id) }
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 4) {
                    if isPinned {
                        Image(systemName: "pin.fill")
                            .font(.system(size: 9))
                            .foregroundColor(.yellow)
                    }
                    Text(row.displayTitle)
                        .font(.caption.weight(isActive ? .bold : .regular))
                        .foregroundColor(isActive ? .blue : .primary)
                        .lineLimit(2)
                }
                if row.messageCount > 0 {
                    Text("\(row.messageCount) \(row.messageCount == 1 ? "message" : "messages")")
                        .font(.system(size: 10))
                        .foregroundColor(.secondary)
                }
            }
        }
    }
}

private struct SessionActionsSheet: View {
    let row: SessionListRow
    let isPinned: Bool
    let onTogglePin: () -> Void
    let onRename: () -> Void
    let onFork: () -> Void
    let onDelete: () -> Void

    var body: some View {
        List {
            Button {
                onTogglePin()
            } label: {
                Label(isPinned ? "Unpin" : "Pin", systemImage: isPinned ? "pin.slash" : "pin")
            }
            Button {
                onRename()
            } label: {
                Label("Rename", systemImage: "pencil")
            }
            Button {
                onFork()
            } label: {
                Label("Fork", systemImage: "tuningfork")
            }
            Button(role: .destructive) {
                onDelete()
            } label: {
                Label("Delete", systemImage: "trash")
            }
        }
        .navigationTitle(row.displayTitle)
    }
}
