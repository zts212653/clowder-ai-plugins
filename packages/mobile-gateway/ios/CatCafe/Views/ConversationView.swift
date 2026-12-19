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

struct ConversationScreen: View {
    @Environment(AppModel.self) private var app
    @Bindable var store: ConversationStore
    let focusMessageId: String?
    /// True when embedded inside the bottom 「总」 tab (Screen 3): uses the v6 Screen-3 top bar
    /// (`[☰] [🐱 总 · <cat>] [✎]`), keeps the bottom tab bar visible, and relies on `AppModel.embeddedGeneralId`
    /// for foreground focus rather than pushing into `openScreens`.
    var embeddedAsGeneral: Bool = false
    /// True when embedded inside Screen 8's bottom "聊这件作品" sheet: suppresses navigation bar & title strip
    /// and relies on `AppModel.workChatConversationId` for focus/read tracking.
    var embeddedInWorkSheet: Bool = false

    @State private var showChildren = false
    @State private var showTasks = false
    @State private var showRenameAlert = false
    @State private var renameText = ""
    /// These layouts present the same group conversation. Neither applies a single-cat filter.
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

    private var nextLayoutTitle: String {
        app.todo.t(showOriginal ? "replyLayersCopy.record.title" : "conversationViewCopy.group")
    }

    var body: some View {
        VStack(spacing: 0) {
            if !embeddedInWorkSheet {
                OfflineBar()
            }
            if embeddedAsGeneral {
                generalTopBar
            } else if !embeddedInWorkSheet {
                titleStrip
            }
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
                    quote: store.draftQuote,
                    pictures: store.pictures,
                    files: store.files,
                    mentionCats: app.mentionCats,
                    inThreadCatIds: store.inThreadCatIds,
                    includeThreadGroup: true,
                    onPick: store.attach,
                    onRemovePicture: store.detach,
                    onPickFile: store.attachFile,
                    onRemoveFile: store.detachFile,
                    onClearQuote: { store.setQuote(nil) },
                    onNotice: { store.toast = $0 }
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
        .toolbar((embeddedAsGeneral || embeddedInWorkSheet) ? .hidden : .visible, for: .navigationBar)
        .toolbarBackground(Palette.surface1, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .toolbar {
            if !embeddedAsGeneral && !embeddedInWorkSheet {
                ToolbarItem(placement: .principal) { header }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    if let status = store.conversation?.status, status.stoppableRun != nil {
                        stopButton
                    }
                    moreMenuButton
                }
            }
        }
        .toast($store.toast)
        // Links in Markdown: in-app ones push a conversation or group, the rest open Safari.
        .environment(\.openURL, OpenURLAction { url in
            if let link = InAppLink(url) {
                composerFocused = false
                if embeddedInWorkSheet {
                    app.presentedWork = nil
                }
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
        .sheet(isPresented: $showTasks, onDismiss: pushAfterSheet) {
            ConversationTasksSheet(
                conversationId: store.id,
                conversationTitle: store.conversation?.title ?? headerTitle
            ) { task in
                afterSheet = .task(id: task.id, title: task.title)
                showTasks = false
            }
        }
        .alert(app.todo.t("threadActionsCopy.rename"), isPresented: $showRenameAlert) {
            TextField(app.todo.t("threadActionsCopy.rename"), text: $renameText)
            Button(app.todo.t("composerContextCopy.cancel"), role: .cancel) {}
            Button(app.todo.t("composerContextCopy.save")) {
                let next = renameText.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !next.isEmpty else { return }
                Task { _ = await app.renameConversation(store.id, title: next) }
            }
        }
        .onAppear {
            // Before focus is sent and live messages merge: what the latest page must reach.
            store.willAppear()
            if !embeddedAsGeneral && !embeddedInWorkSheet {
                app.didOpen(store.id)
            }
            if app.mentionCats.isEmpty { Task { await app.refreshCats() } }
        }
        .onDisappear {
            store.leftEnd()
            if !embeddedAsGeneral && !embeddedInWorkSheet {
                app.didClose(store.id)
            }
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
        guard !showChildren, !showTasks, scenePhase == .active, app.isForegroundVisible(store.id) else { return nil }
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
        let separator = app.todo.language == .en ? ", " : "、"
        if let names = ConversationPlaceholder.joinedNames(from: store.defaultRecipients, separator: separator) {
            return app.todo.t("composerRoutingCopy.sendTo") + " " + names + "…"
        }
        return String(localized: "输入消息…")
    }

    // MARK: v6 Screen 3 top bar (embedded 「总」 tab) & `⋯` menu

    private var generalTopBar: some View {
        HStack(spacing: 12) {
            HeaderCircleButton(systemName: "line.3.horizontal", accessibilityLabel: app.todo.t("newConversationCopy.expandSidebar"), identifier: "drawerButton") {
                composerFocused = false
                withAnimation(.easeOut(duration: 0.22)) { app.drawerOpen = true }
            }

            Spacer(minLength: 4)

            Menu {
                if let status = store.conversation?.status, status.stoppableRun != nil {
                    Button(app.todo.t("chatComposerCopy.stop"), systemImage: "stop.fill") { Task { await store.stop() } }
                }
                if isLead {
                    Button(nextLayoutTitle, systemImage: "text.alignleft") {
                        withAnimation(.easeOut(duration: 0.2)) { showOriginal.toggle() }
                    }
                }
                if let children = store.children, children.total > 0 {
                    let subLabel = "\(app.todo.t("headerCountsCopy.subThreads")) \(app.todo.t("headerCountsCopy.subThreadsSummary", args: [.int(children.total), .int(children.running)]))"
                    Button(subLabel, systemImage: "arrow.turn.down.right") {
                        showChildren = true
                    }
                }
                Button(app.todo.t("headerCountsCopy.tasks"), systemImage: "checklist") {
                    composerFocused = false
                    showTasks = true
                }
                Button(app.todo.t("threadActionsCopy.rename"), systemImage: "pencil") {
                    composerFocused = false
                    renameText = store.conversation?.title ?? ""
                    showRenameAlert = true
                }
                let pinned = store.conversation?.homePinned ?? false
                Button(app.todo.t(pinned ? "homeConstellationCopy.unpin" : "homeConstellationCopy.pin"), systemImage: pinned ? "pin.slash" : "pin") {
                    Task { await app.setHomePinned(store.id, !pinned) }
                }
            } label: {
                HStack(spacing: 8) {
                    if let cat = store.headerCat {
                        AvatarView(cat: cat, size: 26, ring: false, spinning: store.conversation?.status.kind.isActive ?? false)
                    }
                    Text(generalHeaderTitle)
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(Palette.ink)
                        .lineLimit(1)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("generalHeaderTitle")

            Spacer(minLength: 4)

            HeaderCircleButton(systemName: "square.and.pencil", accessibilityLabel: app.todo.t("newConversationCopy.pageTitle"), identifier: "newConversationButton") {
                composerFocused = false
                app.openNewConversation()
            }
        }
        .padding(.horizontal, 18)
        .padding(.top, 6)
        .padding(.bottom, 10)
        .background(Palette.surface1)
        .overlay(alignment: .bottom) { Rectangle().fill(Palette.hairline).frame(height: 1) }
    }

    private var generalHeaderTitle: String {
        if let name = store.headerCat?.name, !name.isEmpty {
            return "总 · \(name)"
        }
        return "总"
    }

    private var moreMenuButton: some View {
        Menu {
            Button(app.todo.t("headerCountsCopy.tasks"), systemImage: "checklist") {
                composerFocused = false
                showTasks = true
            }
            Button(app.todo.t("threadActionsCopy.rename"), systemImage: "pencil") {
                composerFocused = false
                renameText = store.conversation?.title ?? ""
                showRenameAlert = true
            }
            Divider()
            let pinned = store.conversation?.homePinned ?? false
            Button(app.todo.t(pinned ? "homeConstellationCopy.unpin" : "homeConstellationCopy.pin"), systemImage: pinned ? "pin.slash" : "pin") {
                Task { await app.setHomePinned(store.id, !pinned) }
            }
            let isGeneral = store.conversation?.isGeneral ?? (app.home?.generalConversationId == store.id)
            if isGeneral {
                Button("当前已是「总」", systemImage: "checkmark") {}
                    .disabled(true)
            } else {
                Button("设为「总」", systemImage: "star") {
                    let conv = store.conversation ?? Conversation(
                        id: store.id,
                        title: headerTitle,
                        cat: nil,
                        status: ConversationStatus(kind: .idle, text: "")
                    )
                    Task { await app.setGeneral(conv) }
                }
            }
            if let children = store.children, children.total > 0 {
                let subLabel = "\(app.todo.t("headerCountsCopy.subThreads")) \(app.todo.t("headerCountsCopy.subThreadsSummary", args: [.int(children.total), .int(children.running)]))"
                Button(subLabel, systemImage: "arrow.turn.down.right") {
                    showChildren = true
                }
            }
            if isLead {
                Button(nextLayoutTitle, systemImage: "text.alignleft") {
                    withAnimation(.easeOut(duration: 0.2)) { showOriginal.toggle() }
                }
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(Palette.ink)
        }
        .accessibilityLabel(app.todo.t("threadActionsCopy.menu"))
        .accessibilityIdentifier("conversationMore")
    }

    // MARK: Header

    private var header: some View {
        let conversation = store.conversation
        let shownCat = store.headerCat
        return HStack(spacing: 9) {
            if let cat = shownCat {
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
        .accessibilityIdentifier("conversationHeader")
    }

    private var headerTitle: String {
        store.headerCat?.nameWithModel ?? store.conversation?.title ?? app.todo.t("conversationViewCopy.untitledConversation")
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
                Text(app.todo.t("chatComposerCopy.stop")).font(.system(size: 14, weight: .medium))
            }
            .foregroundStyle(Palette.body)
            .padding(.horizontal, 4)
        }
        .disabled(store.stopping)
        .accessibilityLabel(app.todo.t("chatComposerCopy.stop"))
        .accessibilityIdentifier("stopButton")
    }

    // MARK: Strips

    /// The conversation title and the layout switch for grouped replies.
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
                Image(systemName: showOriginal ? "list.bullet.rectangle" : "bubble.left.and.bubble.right")
                Text(nextLayoutTitle)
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
        .accessibilityHint(app.todo.t("conversationViewCopy.menuLabel"))
        .accessibilityIdentifier("originalToggle")
    }

    @ViewBuilder private var childrenRow: some View {
        if let children = store.children, children.total > 0 {
            Button { showChildren = true } label: {
                HStack(spacing: 6) {
                    Image(systemName: "arrow.turn.down.right")
                        .font(.system(size: 12, weight: .medium))
                    Text("\(app.todo.t("headerCountsCopy.subThreads")) \(children.total)")
                    if children.running > 0 {
                        Text("· \(app.todo.t("headerCountsCopy.subThreadsRunning", args: [.int(children.running)]))")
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
                // LazyVStack keeps 200-300 message threads smooth with read-only UITextView cells;
                // older paging is gated by ScrollEdges geometry (distanceFromTop < 240 + pagingReady).
                LazyVStack(alignment: .leading, spacing: 16) {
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
                Button(app.todo.t("messageReadingCopy.retry")) { Task { await store.refresh() } }
                    .buttonStyle(.bordered)
                    .tint(Palette.primary)
            }
        case .loaded:
            Text(app.todo.t("conversationViewCopy.emptyMessages")).font(.system(size: 14)).foregroundStyle(Palette.muted)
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
            let pendingQuote = pending.quote.map { Quote(text: $0.text, sourceMessageId: $0.messageId) }
            let pendingBlocks: [MessageBlock] = pending.files.map { items in
                items.isEmpty ? [] : [.files(.init(items: items.map { .init(name: $0.name, mimeType: $0.type, size: $0.data.count) }))]
            } ?? []
            OwnerBubble(text: pending.text, quote: pendingQuote, meta: pendingMeta(pending), fill: ownerFill,
                        blocks: pendingBlocks, localPictures: pending.images?.map(\.data) ?? []) {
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
        let quoteHandler: (String) -> Void = { excerpt in
            store.quoteMessage(message, excerpt: excerpt)
            composerFocused = true
        }
        switch message.author.kind {
        case .user:
            OwnerBubble(text: message.text, quote: message.quote, meta: ownerMeta(message), highlighted: highlighted, fill: ownerFill,
                        blocks: message.blocks, onQuote: quoteHandler)
        case .cat:
            if presentation == .lead, let cat = Self.catRef(message.author) {
                // Every cat's replies as bubbles, its name plate at the start of each run.
                LeadReplyView(message: message, cat: cat, startsRun: !Self.sameCat(previous, as: cat.id), store: store,
                              highlighted: highlighted, onLink: app.open, onQuote: quoteHandler) { card, action in
                    store.choose(action, on: card)
                    composerFocused = true
                }
            } else if let cat = Self.catRef(message.author), let lead = store.leadCatId, cat.id != lead {
                OtherCatFold(message: message, cat: cat, highlighted: highlighted, onLink: app.open, onQuote: quoteHandler)
            } else {
                CatMessageView(message: message, highlighted: highlighted, onLink: app.open, onQuote: quoteHandler)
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
        if let known = store.messages.last(where: { $0.author.catId == catId }).flatMap({ Self.catRef($0.author) }) {
            return known
        }
        if let header = store.headerCat, header.id == catId {
            return header
        }
        if let lead = store.conversation?.cat, lead.id == catId {
            return lead
        }
        if let listed = app.mentionCats.first(where: { $0.id == catId }) {
            return CatRef(id: listed.id, name: listed.name, model: listed.model, avatarUrl: listed.avatarUrl)
        }
        return CatRef(id: catId, name: catId, avatarUrl: "/v1/avatars/\(catId)")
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
