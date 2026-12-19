import CatCafeKit
import SwiftUI

/// A cat's avatar, or an empty circle for a conversation that has no cat.
struct CatAvatarOrBlank: View {
    let cat: CatRef?
    var size: CGFloat
    var spinning = false

    var body: some View {
        if let cat {
            AvatarView(cat: cat, size: size, spinning: spinning)
        } else {
            Circle()
                .fill(Palette.surface2)
                .overlay(Circle().strokeBorder(Palette.hairlineStrong))
                .overlay(Image(systemName: "bubble.left").font(.system(size: size * 0.36)).foregroundStyle(Palette.muted))
                .frame(width: size, height: size)
        }
    }
}

/// One conversation in any list (the corner list, children, a group): lead cat avatar,
/// title up to two lines, "猫名 · status.text", and small count badges.
struct ConversationRowView: View {
    let conversation: Conversation
    /// Adds the model to the cat's name (home does this when two cats share a name).
    var showModel = false

    var body: some View {
        HStack(alignment: .center, spacing: 11) {
            CatAvatarOrBlank(cat: conversation.displayCat, size: 38, spinning: conversation.status.kind.isActive)
                .overlay(alignment: .topTrailing) {
                    if conversation.needsYou > 0 {
                        Circle().fill(Palette.warning)
                            .frame(width: 10, height: 10)
                            .overlay(Circle().strokeBorder(Palette.canvas, lineWidth: 1.5))
                            .offset(x: 2, y: -2)
                    }
                }
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 5) {
                    if conversation.pinned {
                        Image(systemName: "pin.fill").font(.system(size: 10)).foregroundStyle(Palette.muted)
                    }
                    Text(conversation.title)
                        .font(Fonts.rowTitle)
                        .foregroundStyle(Palette.ink)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                }
                StatusLine(cat: conversation.displayCat, status: conversation.status, showModel: showModel)
            }
            Spacer(minLength: 4)
            Badges(running: conversation.running, needsYou: conversation.needsYou, unread: conversation.unread)
        }
        .padding(.vertical, 8)
        .padding(.horizontal, 10)
        .contentShape(Rectangle())
    }
}

/// "宪宪 · 在回你" with the status coloured by what the cat is doing.
struct StatusLine: View {
    let cat: CatRef?
    let status: ConversationStatus
    var showModel = false

    var body: some View {
        let name = cat.map {
            Text(showModel ? $0.nameWithModel : $0.name).foregroundColor(Palette.body).fontWeight(.medium)
                + Text(" · ").foregroundColor(Palette.muted)
        } ?? Text("")
        (name + Text(status.displayText).foregroundColor(Palette.statusColor(status.kind)))
            .font(Fonts.rowSub)
            .lineLimit(1)
    }
}

struct Badges: View {
    let running: Int
    let needsYou: Int
    let unread: Int

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            if needsYou > 0 { CountBadge(count: needsYou, style: .needsYou) }
            if running > 0 { CountBadge(count: running, style: .running) }
            if unread > 0 { CountBadge(count: unread, style: .unread) }
        }
    }
}

/// A list screen body shared by children and groups.
private struct ConversationListBody: View {
    let conversations: [Conversation]
    var onPick: (Conversation) -> Void

    var body: some View {
        LazyVStack(spacing: 2) {
            ForEach(conversations) { conversation in
                Button { onPick(conversation) } label: {
                    ConversationRowView(conversation: conversation)
                }
                .buttonStyle(RowButtonStyle())
                .accessibilityIdentifier("row-\(conversation.id)")
            }
        }
        .padding(.horizontal, 8)
    }
}

struct RowButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(configuration.isPressed ? Palette.surface3 : Color.clear, in: RoundedRectangle(cornerRadius: 12))
    }
}

private enum ListLoad<T> {
    case loading
    case loaded(T)
    case failed(String)
}

// MARK: - Children sheet

/// "子对话": everything opened from this conversation, as a sheet from its screen.
struct ChildrenSheet: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    let parentId: String
    let summary: ChildrenSummary?
    var onPick: (Conversation) -> Void
    @State private var load: ListLoad<ConversationList> = .loading

    var body: some View {
        NavigationStack {
            ScrollView {
                switch load {
                case .loading:
                    ProgressView().padding(.top, 40)
                case .failed(let reason):
                    RetryNote(text: reason) { Task { await fetch() } }
                case .loaded(let list):
                    if list.conversations.isEmpty {
                        Text("还没有子对话").font(.system(size: 14)).foregroundStyle(Palette.muted).padding(.top, 40)
                    } else {
                        ConversationListBody(conversations: list.conversations, onPick: onPick).padding(.top, 4)
                    }
                }
            }
            .background(Palette.surface1)
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("完成") { dismiss() }
                        .accessibilityIdentifier("childrenDone")
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(Palette.surface1)
        .task { await fetch() }
    }

    /// The fetched list's own counts win over the conversation header's.
    private var title: String {
        var total = summary?.total
        var running = summary?.running
        if case .loaded(let list) = load {
            total = list.total ?? total
            running = list.running ?? running
        }
        let base = app.todo.t("headerCountsCopy.subThreads")
        guard let total else { return base }
        let summaryText = app.todo.t("headerCountsCopy.subThreadsSummary", args: [.int(total), .int(running ?? 0)])
        return "\(base) \(summaryText)"
    }

    private func fetch() async {
        guard let client = app.client else { return }
        do {
            load = .loaded(try await client.children(parentId))
        } catch {
            app.handle(error)
            load = .failed(AppModel.describe(error))
        }
    }
}

// MARK: - Group screen

struct GroupView: View {
    @Environment(AppModel.self) private var app
    let groupId: String
    let name: String
    @State private var load: ListLoad<GroupDetail> = .loading

    var body: some View {
        ScrollView {
            OfflineBar()
            switch load {
            case .loading:
                ProgressView().padding(.top, 40)
            case .failed(let reason):
                RetryNote(text: reason) { Task { await fetch() } }
            case .loaded(let detail):
                ConversationListBody(conversations: detail.conversations) { app.open($0) }
                    .padding(.top, 6)
            }
        }
        .background(Palette.surface1.ignoresSafeArea())
        .navigationTitle(navigationTitle)
        .navigationBarTitleDisplayMode(.inline)
        .toolbarRole(.editor)
        .toolbarBackground(Palette.surface1, for: .navigationBar)
        .refreshable { await fetch() }
        .task { await fetch() }
    }

    private var navigationTitle: String {
        if case .loaded(let detail) = load { return "\(detail.group.name) · \(detail.group.conversationCount) 条" }
        return name
    }

    private func fetch() async {
        guard let client = app.client else { return }
        do {
            load = .loaded(try await client.group(groupId))
        } catch {
            app.handle(error)
            if case .loaded = load { return }
            load = .failed(AppModel.describe(error))
        }
    }
}

struct RetryNote: View {
    let text: String
    var retry: () -> Void

    var body: some View {
        VStack(spacing: 10) {
            Text(text).font(.system(size: 14)).foregroundStyle(Palette.muted).multilineTextAlignment(.center)
            Button("重试", action: retry).buttonStyle(.bordered).tint(Palette.primary)
        }
        .padding(.top, 40)
        .frame(maxWidth: .infinity)
    }
}
