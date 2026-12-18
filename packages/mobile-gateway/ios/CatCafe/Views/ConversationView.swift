import CatCafeKit
import SwiftUI

/// One conversation. Its presentation comes from `conversation.presentation`: a lead
/// conversation reads as bubbles with each reply's process folded into a card, and
/// "看原对话" shows it plainly instead.
struct ConversationView: View {
    @Environment(AppModel.self) private var app
    let conversationId: String
    let focusMessageId: String?

    var body: some View {
        ConversationScreen(store: app.store(for: conversationId), focusMessageId: focusMessageId)
    }
}

private struct ConversationScreen: View {
    @Environment(AppModel.self) private var app
    @Bindable var store: ConversationStore
    let focusMessageId: String?

    @State private var showChildren = false
    /// "看原对话": a lead conversation shown in the plain presentation on this screen.
    @State private var showOriginal = false
    @State private var afterSheet: Route?
    @State private var atBottom = true
    /// Rows with any part on screen (ids as in `store.rows`); kept while the owner is away from the end.
    @State private var visibleRows: Set<String> = []
    @Environment(\.scenePhase) private var scenePhase
    @State private var pagingReady = false
    /// Points between the top of the visible area and the top of the content.
    @State private var distanceFromTop: CGFloat = .infinity
    @State private var highlightId: String?
    @FocusState private var composerFocused: Bool

    private var isLead: Bool { store.conversation?.presentation == .lead }

    /// What this screen shows now.
    private var presentation: Presentation { isLead && !showOriginal ? .lead : .plain }

    var body: some View {
        VStack(spacing: 0) {
            OfflineBar()
            titleStrip
            childrenRow
            messages
        }
        .background(Palette.surface1.ignoresSafeArea())
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 0) {
                if store.draftSync.conflict != nil {
                    DraftConflictBar(onUseHost: store.useHostDraft, onUseLocal: store.useLocalDraft)
                        .padding(.top, 8)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
                if store.replacedDraft != nil {
                    UndoDraftChip { store.undoReplacedDraft() }
                        .padding(.top, 8)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
                // The host's draft: typing is saved there, so the desktop composer shows it too.
                ComposerBar(
                    text: Binding(get: { store.draft }, set: { store.editDraft($0) }),
                    placeholder: composerPlaceholder,
                    offline: app.connection.isOffline,
                    focused: $composerFocused,
                    routing: store.routing,
                    pictures: store.pictures,
                    onPick: store.attach,
                    onRemovePicture: store.detach
                ) {
                    store.sendComposer()
                }
            }
            .animation(.easeOut(duration: 0.2), value: store.replacedDraft)
            // Whom the text goes to follows the text, however it changed.
            .onChange(of: store.draft) { _, _ in store.refreshRouting() }
            .onChange(of: app.connection.isOffline) { _, offline in if !offline { store.refreshRouting(after: .zero) } }
            .task { store.refreshRouting(after: .zero) }
            .animation(.easeOut(duration: 0.2), value: store.draftSync.conflict)
            .background(ComposerBackdrop())
        }
        .task(id: store.replacedDraft) {
            // The 撤销 offer stays for a moment only.
            guard store.replacedDraft != nil else { return }
            try? await Task.sleep(for: .seconds(5))
            guard !Task.isCancelled else { return }
            store.replacedDraft = nil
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
        .onAppear {
            // Before focus is sent and live messages merge: what the latest page must reach.
            store.willAppear()
            app.didOpen(store.id)
        }
        .onDisappear {
            store.leftEnd()
            app.didClose(store.id)
        }
        // Read is what he has open in the foreground: this conversation on top with no sheet or dialog
        // over it and the app active. Scrolling up through older history still counts incoming messages
        // as read (unread watermark only; an unanswered @ still waits when he leaves). Coming back into
        // view starts a new visit, which says what is shown again.
        .onChange(of: readWhileViewing, initial: true) { _, shown in
            if let shown { store.showed(shown) } else { store.leftEnd() }
        }
        .animation(.easeOut(duration: 0.2), value: app.connection)
    }

    /// The delivered messages to mark read while the owner is viewing this conversation in the foreground;
    /// nil when another screen, sheet, dialog or the background is in the way.
    private var readWhileViewing: [String]? {
        guard !showChildren, scenePhase == .active, app.isForegroundVisible(store.id) else { return nil }
        var ids = store.messageIds(inRows: visibleRows)
        if let latest = store.messages.last?.id, !ids.contains(latest) {
            ids.append(latest)
        }
        return ids
    }

    private func pushAfterSheet() {
        guard let next = afterSheet else { return }
        afterSheet = nil
        app.path.append(next)
    }

    private var composerPlaceholder: String {
        if let name = store.conversation?.cat?.name { return "跟\(name)说话…" }
        return "说点什么…"
    }

    // MARK: Header

    private var header: some View {
        let conversation = store.conversation
        return HStack(spacing: 9) {
            if let cat = conversation?.cat {
                AvatarView(cat: cat, size: 30, spinning: conversation?.status.kind.isActive ?? false)
            }
            VStack(alignment: .leading, spacing: 1) {
                Text(headerTitle)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(Palette.ink)
                    .lineLimit(1)
                if let status = conversation?.status, !status.text.isEmpty {
                    HStack(spacing: 5) {
                        StatusDot(kind: status.kind)
                        Text(status.displayText)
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
        store.conversation?.cat?.nameWithModel ?? store.conversation?.title ?? "对话"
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

    // MARK: Strips

    /// Which conversation this is, and on a lead conversation the "看原对话" switch.
    @ViewBuilder private var titleStrip: some View {
        if let title = store.conversation?.title, !title.isEmpty {
            HStack(spacing: 10) {
                Text(title)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(Palette.body)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if isLead { originalToggle }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, isLead ? 5 : 7)
            .background(Palette.surface2)
            .overlay(alignment: .bottom) { Rectangle().fill(Palette.hairline).frame(height: 1) }
        }
    }

    /// Switches this screen between the lead presentation and the original conversation.
    private var originalToggle: some View {
        Button {
            withAnimation(.easeOut(duration: 0.2)) { showOriginal.toggle() }
        } label: {
            HStack(spacing: 4) {
                if showOriginal {
                    Image(systemName: "checkmark").font(.system(size: 10.5, weight: .bold))
                }
                Text("看原对话")
            }
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(showOriginal ? Palette.primaryActive : Palette.body)
            .padding(.horizontal, 10)
            .frame(height: 26)
            .background(showOriginal ? Palette.primarySoft : Palette.canvas, in: Capsule())
            .overlay(Capsule().strokeBorder(showOriginal ? Palette.primary.opacity(0.35) : Palette.hairlineStrong))
            .fixedSize()
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(showOriginal ? .isSelected : [])
        .accessibilityHint(showOriginal ? "回到气泡和过程卡" : "每条回复的全部过程")
        .accessibilityIdentifier("originalToggle")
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
                .scrollTargetLayout()
                .padding(.horizontal, 16)
                .padding(.top, 14)
                .padding(.bottom, 10)
            }
            // Any part on screen counts: a reply taller than the screen never shows half of itself at once.
            .onScrollTargetVisibilityChange(idType: String.self, threshold: 0.01) { visibleRows = Set($0) }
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
                    let hadMessages = !store.messages.isEmpty
                    await store.loadIfNeeded()
                    if !hadMessages {
                        // The first page arrived after the list appeared (a running conversation
                        // shows its thinking row before any message): land on the newest message.
                        for delay in [0, 80, 250] {
                            try? await Task.sleep(for: .milliseconds(delay))
                            guard !Task.isCancelled else { return }
                            proxy.scrollTo("bottom", anchor: .bottom)
                        }
                        atBottom = true
                    }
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
            OwnerBubble(text: pending.text, quote: nil, meta: pendingMeta(pending), fill: ownerFill,
                        localPictures: pending.images?.map(\.data) ?? []) {
                store.retry(pending.clientId)
            }
        case .stream(let stream):
            StreamingText(text: stream.text, author: streamAuthor(stream, previous: previous),
                          live: store.conversation?.status.kind.isActive ?? false, lead: presentation == .lead)
        case .thinking(let text):
            ThinkingRow(text: text)
        }
    }

    @ViewBuilder private func messageView(_ message: Message, previous: ConversationRow?) -> some View {
        let highlighted = highlightId == message.id
        switch message.author.kind {
        case .user:
            OwnerBubble(text: message.text, quote: message.quote, meta: ownerMeta(message), highlighted: highlighted, fill: ownerFill,
                        blocks: message.blocks)
        case .cat:
            if presentation == .lead, let cat = Self.catRef(message.author) {
                // Every cat's replies as bubbles, its name plate at the start of each run.
                LeadReplyView(message: message, cat: cat, startsRun: !Self.sameCat(previous, as: cat.id), store: store,
                              highlighted: highlighted, onLink: app.open) { card, action in
                    store.choose(action, on: card)
                    composerFocused = true
                }
            } else if let cat = Self.catRef(message.author), let lead = store.leadCatId, cat.id != lead {
                OtherCatFold(message: message, cat: cat, highlighted: highlighted, onLink: app.open)
            } else {
                CatMessageView(message: message, highlighted: highlighted, onLink: app.open)
            }
        case .other, .unknown:
            SystemNotice(text: message.text)
        }
    }

    /// The owner's bubble: cocoa in the lead presentation.
    private var ownerFill: Color { presentation == .lead ? Palette.cocoa : Palette.surface3 }

    /// Who to name above a reply arriving word by word: in the lead presentation the cat
    /// starting a run, in the plain one a cat other than the lead cat.
    private func streamAuthor(_ stream: LiveStream, previous: ConversationRow?) -> CatRef? {
        guard let catId = stream.catId else { return nil }
        if Self.sameCat(previous, as: catId) || (presentation == .plain && catId == store.leadCatId) { return nil }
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
        let confirmedHere = message.clientId.map { store.confirmedClientIds.contains(Timeline.normalizedClientId($0)) } ?? false
        if confirmedHere || message.id == store.lastOwnerMessageId && store.pending.isEmpty {
            return .time(message.at, delivered: true)
        }
        return .none
    }

    private func pendingMeta(_ pending: PendingMessage) -> OwnerBubble.Meta {
        switch pending.state {
        case .sending: .sending
        // The host has it (it may wait in the cat's queue); words are confirmed at once by their echo, pictures
        // once the host's copy of the message, pictures and all, is read back.
        case .accepted: .time(pending.createdAt, delivered: false)
        case .failed(let reason): .failed(reason, notSent: pending.transmitted == false)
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
