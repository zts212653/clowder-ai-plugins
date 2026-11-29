import CatCafeKit
import SwiftUI

/// The front desk (where the app opens) or any other conversation.
enum ConversationMode: Equatable {
    case frontDesk(FrontDesk)
    case regular
}

struct ConversationView: View {
    @Environment(AppModel.self) private var app
    let conversationId: String
    let focusMessageId: String?
    var mode: ConversationMode = .regular

    var body: some View {
        ConversationScreen(store: app.store(for: conversationId), focusMessageId: focusMessageId, mode: mode)
    }
}

private struct ConversationScreen: View {
    @Environment(AppModel.self) private var app
    @Bindable var store: ConversationStore
    let focusMessageId: String?
    let mode: ConversationMode

    @State private var showChildren = false
    @State private var showAll = false
    @State private var afterSheet: Route?
    @State private var atBottom = true
    @State private var pagingReady = false
    /// Points between the top of the visible area and the top of the content.
    @State private var distanceFromTop: CGFloat = .infinity
    @State private var highlightId: String?
    @FocusState private var composerFocused: Bool

    private var isFrontDesk: Bool {
        if case .frontDesk = mode { return true }
        return false
    }

    var body: some View {
        VStack(spacing: 0) {
            OfflineBar()
            if !isFrontDesk { titleStrip }
            childrenRow
            messages
        }
        .background(Palette.surface1.ignoresSafeArea())
        .safeAreaInset(edge: .bottom, spacing: 0) {
            ComposerBar(
                text: $store.draft,
                placeholder: composerPlaceholder,
                offline: app.connection.isOffline,
                focused: $composerFocused
            ) {
                let text = store.draft
                store.draft = ""
                if isFrontDesk {
                    app.sendFromFrontDesk(text, frontDeskId: store.id)
                } else {
                    store.send(text)
                }
            }
            .background(ComposerBackdrop())
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbarRole(.editor)
        .toolbarBackground(Palette.surface1, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .toolbar {
            ToolbarItem(placement: .principal) { header }
            if let status = store.conversation?.status, status.stoppableRun != nil {
                ToolbarItem(placement: .topBarTrailing) { stopButton }
            }
            if isFrontDesk {
                ToolbarItem(placement: .topBarTrailing) { allButton }
            }
        }
        .toast($store.toast)
        // Links in Markdown: in-app ones push a conversation or group, the rest open Safari.
        .environment(\.openURL, OpenURLAction { url in
            if let link = InAppLink(url) {
                composerFocused = false
                app.open(link)
                return .handled
            }
            return url.scheme == "http" || url.scheme == "https" ? .systemAction : .discarded
        })
        .sheet(isPresented: $showChildren, onDismiss: pushAfterSheet) {
            ChildrenSheet(parentId: store.id, summary: store.children) { picked in
                app.seed(picked)
                afterSheet = .conversation(id: picked.id, focusMessageId: nil)
                showChildren = false
            }
        }
        .sheet(isPresented: $showAll, onDismiss: pushAfterSheet) {
            AllSheet { route in
                afterSheet = route
                showAll = false
            }
        }
        .onAppear { app.didOpen(store.id) }
        .onDisappear { app.didClose(store.id) }
        .animation(.easeOut(duration: 0.2), value: app.connection)
    }

    private func pushAfterSheet() {
        guard let next = afterSheet else { return }
        afterSheet = nil
        app.path.append(next)
    }

    private var composerPlaceholder: String {
        if isFrontDesk, let label = app.home?.composeTarget?.label { return label }
        if let name = store.conversation?.cat?.name { return "跟\(name)说话…" }
        return "说点什么…"
    }

    // MARK: Header

    private var header: some View {
        let conversation = store.conversation
        let deskCat: CatRef? = {
            if case .frontDesk(let desk) = mode { return app.home?.frontDesk?.dutyCat ?? desk.dutyCat ?? conversation?.cat }
            return conversation?.cat
        }()
        return HStack(spacing: 9) {
            if let cat = deskCat {
                AvatarView(cat: cat, size: 30, spinning: conversation?.status.kind.isActive ?? false)
            }
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 5) {
                    Text(headerTitle)
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(Palette.ink)
                    if isFrontDesk, let cat = deskCat {
                        Text("\(cat.name)值班")
                            .font(.system(size: 12.5))
                            .foregroundStyle(Palette.muted)
                    }
                }
                .lineLimit(1)
                if let status = conversation?.status, !status.text.isEmpty {
                    HStack(spacing: 5) {
                        StatusDot(kind: status.kind)
                        Text(status.text)
                            .font(.system(size: 12.5, weight: status.kind.isActive ? .medium : .regular))
                            .foregroundStyle(Palette.statusColor(status.kind))
                            .lineLimit(1)
                    }
                }
            }
        }
        .frame(maxWidth: 230, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private var headerTitle: String {
        if case .frontDesk(let desk) = mode { return app.home?.frontDesk?.displayName ?? desk.displayName }
        return store.conversation?.cat?.nameWithModel ?? store.conversation?.title ?? "对话"
    }

    private var stopButton: some View {
        Button {
            Task { await store.stop() }
        } label: {
            HStack(spacing: 5) {
                if store.stopping {
                    ProgressView().controlSize(.mini)
                } else {
                    RoundedRectangle(cornerRadius: 2).fill(Palette.info).frame(width: 8, height: 8)
                }
                Text("停止").font(.system(size: 14, weight: .medium))
            }
            .foregroundStyle(Palette.body)
            .padding(.horizontal, 4)
        }
        .disabled(store.stopping)
        .accessibilityLabel("停止这一轮")
        .accessibilityIdentifier("stopButton")
    }

    /// The corner button to the secondary list; shows how many things wait for the owner.
    private var allButton: some View {
        Button { showAll = true } label: {
            HStack(spacing: 4) {
                Image(systemName: "list.bullet")
                    .font(.system(size: 15, weight: .semibold))
                if let waiting = app.home?.needsYou.count, waiting > 0 {
                    Text("\(waiting)")
                        .font(.system(size: 12, weight: .bold))
                        .monospacedDigit()
                        .foregroundStyle(Palette.canvas)
                        .padding(.horizontal, 6)
                        .frame(minWidth: 18, minHeight: 18)
                        .background(Palette.warning, in: Capsule())
                }
            }
            .foregroundStyle(Palette.body)
            .padding(.horizontal, 2)
        }
        .accessibilityLabel(app.home.map { $0.needsYou.isEmpty ? "全部" : "全部，\($0.needsYou.count) 件等你" } ?? "全部")
        .accessibilityIdentifier("allButton")
    }

    // MARK: Strips

    /// Which conversation this is, for screens opened from a link or the list.
    @ViewBuilder private var titleStrip: some View {
        if let title = store.conversation?.title, !title.isEmpty {
            Text(title)
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(Palette.body)
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16)
                .padding(.vertical, 7)
                .background(Palette.surface2)
                .overlay(alignment: .bottom) { Rectangle().fill(Palette.hairline).frame(height: 1) }
        }
    }

    @ViewBuilder private var childrenRow: some View {
        if let children = store.children, children.total > 0 {
            Button { showChildren = true } label: {
                HStack(spacing: 6) {
                    Image(systemName: "arrow.turn.down.right")
                        .font(.system(size: 12, weight: .medium))
                    Text("它开出去的 · \(children.total)")
                    if children.running > 0 {
                        Text("· \(children.running) 条在跑")
                            .foregroundStyle(Palette.infoText)
                            .fontWeight(.medium)
                    }
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 12, weight: .semibold))
                }
                .font(.system(size: 13.5))
                .foregroundStyle(Palette.muted)
                .padding(.horizontal, 16)
                .padding(.vertical, 9)
                .background(Palette.surface2)
                .overlay(alignment: .bottom) { Rectangle().fill(Palette.hairline).frame(height: 1) }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("childrenRow")
        }
    }

    // MARK: Messages

    /// Until there is something to show, a spinner (or the error); the list is created only
    /// once it has content, so its bottom anchor lands on the newest message.
    @ViewBuilder private var messages: some View {
        if store.rows.isEmpty {
            emptyState
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .contentShape(Rectangle())
                .onTapGesture { composerFocused = false }
                .task { await store.loadIfNeeded() }
        } else {
            messageList
        }
    }

    private var messageList: some View {
        ScrollViewReader { proxy in
            ScrollView {
                // A plain VStack: with LazyVStack, the bottom anchor plus prepending older
                // pages made the "older" row appear and load at the wrong moments.
                VStack(alignment: .leading, spacing: 16) {
                    if store.hasMore { olderRow(proxy) }
                    let rows = store.rows
                    ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                        rowView(row, previous: index > 0 ? rows[index - 1] : nil).id(row.id)
                    }
                    Color.clear
                        .frame(height: 1)
                        .id("bottom")
                }
                .padding(.horizontal, 16)
                .padding(.top, 14)
                .padding(.bottom, 10)
            }
            .modifier(ScrollEdges { top, bottom in
                distanceFromTop = top
                // Follow the newest only while the end of the list is (nearly) on screen.
                atBottom = bottom < 120
                maybeLoadOlder(proxy)
            })
            .defaultScrollAnchor(.bottom)
            .scrollDismissesKeyboard(.interactively)
            // Tapping the history puts the keyboard away (buttons and links inside still work).
            .simultaneousGesture(TapGesture().onEnded { composerFocused = false })
            .onChange(of: store.version) {
                guard atBottom, highlightId == nil else { return }
                withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo("bottom", anchor: .bottom) }
            }
            .onChange(of: store.pending.count) { old, new in
                // The owner just sent: always follow to the bottom.
                if new > old { withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo("bottom", anchor: .bottom) } }
            }
            .task {
                if let target = focusMessageId {
                    await store.loadIfNeeded()
                    guard !Task.isCancelled else { return }
                    await scroll(to: target, proxy: proxy)
                } else {
                    // The first layout passes of a long list settle over a few frames; a single
                    // scroll before them is lost, so land on the newest message across them.
                    for delay in [0, 80, 250] {
                        try? await Task.sleep(for: .milliseconds(delay))
                        guard !Task.isCancelled else { return }
                        proxy.scrollTo("bottom", anchor: .bottom)
                    }
                    atBottom = true
                    // Content shown from the cache is refreshed in the background.
                    await store.loadIfNeeded()
                }
                try? await Task.sleep(for: .milliseconds(700))
                guard !Task.isCancelled else { return }
                pagingReady = true
                // Only a short conversation that fits on screen pages right away.
                if atBottom { maybeLoadOlder(proxy) }
            }
        }
    }

    /// The row above the oldest loaded message: a spinner while paging; on iOS 17, where
    /// the scroll position is not observable, a button to load the page before.
    @ViewBuilder private func olderRow(_ proxy: ScrollViewProxy) -> some View {
        HStack {
            Spacer()
            if store.loadingOlder {
                ProgressView().controlSize(.small)
            } else if !ScrollEdges.observable {
                Button("更早的消息") { Task { await loadOlder(proxy) } }
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(Palette.primaryActive)
            }
            Spacer()
        }
        .frame(height: 22)
    }

    /// Scrolling up near the oldest loaded message fetches the page before it.
    private func maybeLoadOlder(_ proxy: ScrollViewProxy) {
        guard pagingReady, store.hasMore, !store.loadingOlder, distanceFromTop < 240 else { return }
        Task { await loadOlder(proxy) }
    }

    /// Loads one older page and keeps the message that was on top where it was.
    private func loadOlder(_ proxy: ScrollViewProxy) async {
        let anchor = store.rows.first(where: { if case .message = $0 { true } else { false } })?.id
        await store.loadOlder()
        if let anchor { proxy.scrollTo(anchor, anchor: .top) }
    }

    @ViewBuilder private var emptyState: some View {
        switch store.loadState {
        case .loading, .idle:
            ProgressView()
        case .failed(let reason):
            VStack(spacing: 10) {
                Text(reason).font(.system(size: 14)).foregroundStyle(Palette.muted)
                Button("重试") { Task { await store.refresh() } }
                    .buttonStyle(.bordered)
                    .tint(Palette.primary)
            }
        case .loaded:
            Text("还没有消息").font(.system(size: 14)).foregroundStyle(Palette.muted)
        }
    }

    private func scroll(to messageId: String, proxy: ScrollViewProxy) async {
        guard await store.ensureLoaded(messageId: messageId),
              let message = store.messages.first(where: { $0.id == messageId })
        else {
            store.toast = "那条消息太早了，手机上翻不到"
            return
        }
        highlightId = messageId
        try? await Task.sleep(for: .milliseconds(150))
        withAnimation { proxy.scrollTo(ConversationRow.message(message).id, anchor: .center) }
        try? await Task.sleep(for: .seconds(4))
        withAnimation(.easeOut(duration: 0.6)) { highlightId = nil }
    }

    // MARK: Rows

    @ViewBuilder private func rowView(_ row: ConversationRow, previous: ConversationRow?) -> some View {
        switch row {
        case .divider(_, let text):
            TimeDivider(text: text)
        case .message(let message):
            messageView(message, previous: previous)
        case .pending(let pending):
            OwnerBubble(text: pending.text, quote: nil, meta: pendingMeta(pending)) {
                store.retry(pending.clientId)
            }
        case .stream(let stream):
            StreamingText(text: stream.text, author: streamAuthor(stream, previous: previous),
                          live: store.conversation?.status.kind.isActive ?? false)
        case .thinking(let text):
            ThinkingRow(text: text)
        }
    }

    @ViewBuilder private func messageView(_ message: Message, previous: ConversationRow?) -> some View {
        let highlighted = highlightId == message.id
        switch message.author.kind {
        case .user:
            OwnerBubble(text: message.text, quote: message.quote, meta: ownerMeta(message), highlighted: highlighted)
        case .cat:
            let cat = Self.catRef(message.author)
            if isFrontDesk {
                // On the front desk every cat message shows its own writer (duty can change);
                // consecutive messages from the same cat show the face once.
                CatMessageView(message: message, author: Self.sameCat(previous, as: message.author.catId) ? nil : cat,
                               highlighted: highlighted, onLink: app.open)
            } else if let cat, let lead = store.leadCatId, cat.id != lead {
                OtherCatFold(message: message, cat: cat, highlighted: highlighted, onLink: app.open)
            } else {
                CatMessageView(message: message, author: nil, highlighted: highlighted, onLink: app.open)
            }
        case .other, .unknown:
            SystemNotice(text: message.text)
        }
    }

    private func streamAuthor(_ stream: LiveStream, previous: ConversationRow?) -> CatRef? {
        guard let catId = stream.catId else { return nil }
        let isLead = catId == store.leadCatId
        if !isFrontDesk, isLead { return nil }
        if Self.sameCat(previous, as: catId) { return nil }
        let known = store.messages.last(where: { $0.author.catId == catId }).flatMap { Self.catRef($0.author) }
        return known ?? CatRef(id: catId, name: store.conversation?.cat?.id == catId ? store.conversation?.cat?.name ?? catId : catId,
                               avatarUrl: "/v1/avatars/\(catId)")
    }

    private static func catRef(_ author: Author) -> CatRef? {
        guard let catId = author.catId else { return nil }
        return CatRef(id: catId, name: author.name ?? catId, model: author.model, avatarUrl: "/v1/avatars/\(catId)")
    }

    private static func sameCat(_ row: ConversationRow?, as catId: String?) -> Bool {
        guard let catId else { return false }
        switch row {
        case .message(let m): return m.author.kind == .cat && m.author.catId == catId
        case .stream(let s): return s.catId == catId
        default: return false
        }
    }

    private func ownerMeta(_ message: Message) -> OwnerBubble.Meta {
        let confirmedHere = message.clientId.map { store.confirmedClientIds.contains($0) } ?? false
        if confirmedHere || message.id == store.lastOwnerMessageId && store.pending.isEmpty {
            return .time(message.at, delivered: true)
        }
        return .none
    }

    private func pendingMeta(_ pending: PendingMessage) -> OwnerBubble.Meta {
        switch pending.state {
        case .sending, .accepted: .sending
        case .failed(let reason): .failed(reason)
        }
    }
}

/// Reports how far the visible area is from the top and the bottom of the content.
/// iOS 18 can observe the scroll position; on iOS 17 nothing is reported (paging is a button).
private struct ScrollEdges: ViewModifier {
    var onChange: (_ fromTop: CGFloat, _ fromBottom: CGFloat) -> Void

    static var observable: Bool {
        if #available(iOS 18.0, *) { return true }
        return false
    }

    private struct Distances: Equatable {
        var top: CGFloat
        var bottom: CGFloat
    }

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content.onScrollGeometryChange(for: Distances.self) { geometry in
                Distances(top: geometry.visibleRect.minY,
                          bottom: geometry.contentSize.height - geometry.visibleRect.maxY)
            } action: { _, distances in
                onChange(distances.top, distances.bottom)
            }
        } else {
            content
        }
    }
}
