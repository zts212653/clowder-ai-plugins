import CatCafeKit
import SwiftUI

/// The corner list ("全部"), secondary to the front desk: what waits for the owner, the
/// conversations he is talking in, what is running, then the full list. Picking anything
/// closes the sheet and opens it on the main stack.
struct AllSheet: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    var onPick: (Route) -> Void

    @State private var everything: [Conversation] = []
    @State private var nextCursor: String?
    @State private var listError: String?
    @State private var loadingList = false
    @State private var confirmUnpair = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    if let home = app.home {
                        if !home.waiting.isEmpty { waitingSection(home.waiting) }
                        if !home.talking.isEmpty { talkingSection(home) }
                        if !home.working.isEmpty { workingSection(home.working) }
                    }
                    fullList
                    EarlierPairingSection()
                    macSection
                }
                .padding(.horizontal, 14)
                .padding(.top, 6)
                .padding(.bottom, 30)
            }
            .background(Palette.surface1)
            // Other pairings' folders as they are now (something may have been written there since).
            .onAppear { app.refreshEarlier() }
            .navigationTitle("全部")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("完成") { dismiss() }.accessibilityIdentifier("allDone")
                }
            }
            .refreshable {
                await app.refreshHome()
                await fetch(reset: true)
            }
            .toast(Bindable(app).toast)
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationBackground(Palette.surface1)
        .task { if everything.isEmpty { await fetch(reset: true) } }
        .confirmationDialog("和这台 Mac 断开？", isPresented: $confirmUnpair, titleVisibility: .visible) {
            Button("断开并重新配对", role: .destructive) { app.disconnect() }
        } message: {
            Text("断开后要重新扫 Mac 上的配对码。还没发到 Mac 的草稿、消息和图片留在手机上：重新连上同一台 Mac 后原样还在，换了 Mac 也能在「全部」里看到。")
        }
    }

    private func sectionHead(_ title: String, _ count: String?) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(title).font(Fonts.section).foregroundStyle(Palette.muted)
            Spacer()
            if let count { Text(count).font(Fonts.meta).foregroundStyle(Palette.muted) }
        }
        .padding(.horizontal, 4)
    }

    private func pick(_ conversation: Conversation, focus: String? = nil) {
        app.seed(conversation)
        onPick(.conversation(id: conversation.id, focusMessageId: focus))
    }

    // MARK: 等你

    private func waitingSection(_ items: [WaitingItem]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            sectionHead("等你", "\(items.count)")
            ForEach(items) { item in
                Button {
                    let known = app.knownConversation(item.conversationId)
                    pick(known ?? Conversation(id: item.conversationId, title: item.conversationName, cat: item.cat,
                                               status: ConversationStatus(kind: .idle, text: "")),
                         focus: item.messageId)
                } label: { WaitingRowCard(item: item) }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("allWaiting-\(item.id)")
            }
        }
    }

    // MARK: 最近在说

    private func talkingSection(_ home: HomeResponse) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            sectionHead("最近在说", "\(home.talking.count)")
            VStack(spacing: 2) {
                ForEach(home.talking) { slot in
                    switch slot {
                    case .conversation(let conversation):
                        Button { pick(conversation) } label: { ConversationRowView(conversation: conversation) }
                            .buttonStyle(RowButtonStyle())
                            .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: 12))
                            .contextMenu { homeToggle(conversation) }
                            .accessibilityIdentifier("talking-\(conversation.id)")
                    case .group(let group):
                        Button { onPick(.group(id: group.id, name: group.name)) } label: { GroupRowView(group: group) }
                            .buttonStyle(RowButtonStyle())
                            .accessibilityIdentifier("group-\(group.id)")
                    case .unknown:
                        EmptyView()
                    }
                }
            }
        }
    }

    // MARK: 正在干活

    private func workingSection(_ items: [WorkingItem]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            sectionHead("正在干活", "\(items.count) 条")
            TimelineView(.periodic(from: .now, by: 30)) { _ in
                VStack(spacing: 5) {
                    ForEach(items) { item in
                        Button {
                            pick(app.knownConversation(item.id) ?? Conversation(
                                id: item.id, title: item.title, cat: item.cat,
                                status: ConversationStatus(kind: .working, text: "在干活", key: "working"), parentId: item.parentId))
                        } label: {
                            WorkingRowView(item: item, nowMs: app.nowMs)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("working-\(item.id)")
                    }
                }
            }
        }
    }

    // MARK: 全部对话

    @ViewBuilder private var fullList: some View {
        VStack(alignment: .leading, spacing: 4) {
            sectionHead("全部对话", everything.isEmpty ? nil : "\(everything.count)\(nextCursor == nil ? "" : "+")")
            if everything.isEmpty, let listError {
                RetryNote(text: listError) { Task { await fetch(reset: true) } }
            } else if everything.isEmpty {
                ProgressView().frame(maxWidth: .infinity).padding(.vertical, 20)
            } else {
                LazyVStack(spacing: 2) {
                    ForEach(everything) { conversation in
                        Button { pick(conversation) } label: { ConversationRowView(conversation: conversation) }
                            .buttonStyle(RowButtonStyle())
                            .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: 12))
                            .contextMenu { homeToggle(conversation) }
                            .accessibilityIdentifier("row-\(conversation.id)")
                    }
                    if nextCursor != nil {
                        ProgressView()
                            .padding(.vertical, 14)
                            .onAppear { Task { await fetch(reset: false) } }
                    }
                }
            }
        }
    }

    /// Long-press in 最近在说 and the full list: 「固定到首页」 or 「取消固定」 (the 「首页」 label), so a
    /// conversation that is not a star yet can be pinned from the phone too.
    @ViewBuilder private func homeToggle(_ conversation: Conversation) -> some View {
        let pinned = conversation.homePinned
        Button(pinned ? LocalizedStringKey("取消固定") : LocalizedStringKey("固定到首页"), systemImage: pinned ? "pin.slash" : "pin") {
            Task {
                guard await app.setHomePinned(conversation.id, !pinned) else { return }
                if let index = everything.firstIndex(where: { $0.id == conversation.id }) {
                    everything[index].homePinned = !pinned
                }
            }
        }
    }

    private var macSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            sectionHead("这台 Mac", nil)
            HStack {
                Text(app.paired?.endpoint.displayName ?? "Mac")
                    .font(.system(size: 14))
                    .foregroundStyle(Palette.body)
                    .lineLimit(1)
                Spacer()
                Button("重新配对") { confirmUnpair = true }
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(Palette.primaryActive)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.hairline))
            if app.watchInstalled || app.watchAsked {
                HStack {
                    Text(app.watchAsked ? "Apple Watch 连不上" : "Apple Watch")
                        .font(.system(size: 14))
                        .foregroundStyle(Palette.body)
                        .lineLimit(1)
                    Spacer()
                    Button("重新配对") { Task { await app.connectWatch() } }
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(Palette.primaryActive)
                        .accessibilityIdentifier("watchRepair")
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 11)
                .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.hairline))
            }
        }
    }

    private func fetch(reset: Bool) async {
        guard let client = app.client, !loadingList else { return }
        loadingList = true
        defer { loadingList = false }
        do {
            let page = try await client.allConversations(cursor: reset ? nil : nextCursor)
            if reset {
                everything = page.conversations
            } else {
                let known = Set(everything.map(\.id))
                everything += page.conversations.filter { !known.contains($0.id) }
            }
            nextCursor = page.nextCursor
            listError = nil
        } catch {
            app.handle(error)
            listError = AppModel.describe(error)
            nextCursor = nil
        }
    }
}

/// One waiting item in the corner list: what it asks of him (else the cat's first line under the @), who, and where.
struct WaitingRowCard: View {
    let item: WaitingItem

    var body: some View {
        HStack(spacing: 10) {
            if let cat = item.cat { AvatarView(cat: cat, size: 30) }
            VStack(alignment: .leading, spacing: 3) {
                Text(MarkdownBlock.plainLine(item.summary))
                    .font(.system(size: 14.5, weight: .semibold))
                    .foregroundStyle(Palette.ink)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                (Text("● ").foregroundColor(Palette.warningText)
                    + Text(item.kind == "approval" ? LocalizedStringKey("待你批准") : LocalizedStringKey("@你")).foregroundColor(Palette.warningText).fontWeight(.medium)
                    + Text(item.cat.map { " · \($0.name)" } ?? "").foregroundColor(Palette.muted)
                    + Text(" · 来自\(item.conversationName)").foregroundColor(Palette.muted))
                    .font(.system(size: 12.5))
                    .lineLimit(1)
            }
            Spacer(minLength: 4)
            Image(systemName: "chevron.right").font(.system(size: 12, weight: .semibold)).foregroundStyle(Palette.muted)
        }
        .padding(.leading, 14)
        .padding(.trailing, 12)
        .padding(.vertical, 10)
        .background(Palette.canvas)
        .overlay(alignment: .leading) { Rectangle().fill(Palette.warning).frame(width: 3.5) }
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.warningBorder))
        .shadow(color: Palette.warning.opacity(0.06), radius: 6, y: 2)
        .contentShape(Rectangle())
    }
}

struct GroupRowView: View {
    let group: GroupSlot

    var body: some View {
        HStack(spacing: 11) {
            CatAvatarOrBlank(cat: group.latest.cat, size: 38, spinning: group.latest.status.kind.isActive)
                .overlay(alignment: .bottomTrailing) {
                    Image(systemName: "square.stack.fill")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(Palette.body)
                        .frame(width: 17, height: 17)
                        .background(Palette.canvas, in: Circle())
                        .overlay(Circle().strokeBorder(Palette.hairlineStrong))
                        .offset(x: 3, y: 3)
                }
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(group.name)
                        .font(Fonts.rowTitle)
                        .foregroundStyle(Palette.ink)
                        .lineLimit(2)
                    Text("\(group.conversationCount) 条")
                        .font(Fonts.meta)
                        .foregroundStyle(Palette.muted)
                        .fixedSize()
                }
                (Text("最近：\(group.latest.title)").foregroundColor(Palette.muted)
                    + Text(group.latest.cat.map { " · \($0.name)" } ?? "").foregroundColor(Palette.body)
                    + Text(" · ").foregroundColor(Palette.muted)
                    + Text(group.latest.status.displayText).foregroundColor(Palette.statusColor(group.latest.status.kind)))
                    .font(Fonts.rowSub)
                    .lineLimit(1)
            }
            Spacer(minLength: 4)
            Badges(running: group.running, needsYou: group.needsYou, unread: group.unread)
        }
        .padding(.vertical, 8)
        .padding(.horizontal, 10)
        .contentShape(Rectangle())
    }
}

struct WorkingRowView: View {
    let item: WorkingItem
    let nowMs: EpochMs

    var body: some View {
        HStack(spacing: 9) {
            CatAvatarOrBlank(cat: item.cat, size: 22)
            Text(item.title)
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(Palette.ink)
                .lineLimit(1)
            Spacer(minLength: 6)
            Text([item.cat?.name, TimeText.elapsed(fromMs: item.startedAt, nowMs: nowMs)].compactMap { $0 }.joined(separator: " · "))
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(Palette.infoText)
                .fixedSize()
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 9)
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Palette.hairline))
        .contentShape(Rectangle())
    }
}
