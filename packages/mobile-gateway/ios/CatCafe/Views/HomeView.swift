import CatCafeKit
import SwiftUI

/// v6 Screen 1 (首页): left drawer button, serif Cat Café title, right new-conversation button.
/// Top shows at most two cards (waiting + shelved). Below are pinned conversations first (with pin icon
/// and hairline divider after the last pinned row), then remaining conversations sorted by activity time.
/// Long-press a row to peek; pull down at the top to open the untouched star map.
struct HomeView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @State private var moreExpanded = false
    @State private var waitingExpanded = false
    @State private var peek: Peek?
    @State private var pressed: String?
    @State private var skyOpen = false
    @State private var skyTheme = SkyTheme.paper
    @State private var pull: CGFloat = 0
    @State private var scrollPosition = ScrollPosition(edge: .top)
    @State private var scrolling = false
    /// Row order held while the owner's finger is on the list (`HeldOrder`).
    @State private var heldOrder: [String]?
    @State private var releaseTask: Task<Void, Never>?

    /// How far past the top the list must be pulled, then let go, to open the sky.
    private static let pullToSky: CGFloat = 110

    var body: some View {
        ZStack {
            list
            if skyOpen, let home = app.home {
                SkyView(home: home, theme: skyTheme, peek: $peek, onOpen: open, onClose: closeSky)
                    .transition(reduceMotion ? .opacity : .move(edge: .top).combined(with: .opacity))
                    .zIndex(1)
            }
            if let peek {
                PeekOverlay(peek: peek, night: skyOpen && skyTheme.night, lowered: skyOpen && peek.starId != nil,
                            onClose: { self.peek = nil },
                            onNotNow: { card in
                                self.peek = nil
                                Task { await app.snooze(card.snooze) }
                            },
                            onIgnore: { card, reason in
                                self.peek = nil
                                for item in card.snooze { app.ignoreReasons[item.id] = reason }
                                Task {
                                    guard await app.dismissStale(card.snooze, reason: reason) else { return }
                                    for item in card.snooze { app.ignoreReasons[item.id] = nil }
                                }
                            },
                            onOpen: open,
                            onPin: { card, pinned in Task { await app.setHomePinned(card.conversationId, pinned) } },
                            onSetGeneral: { card in
                                let conv = app.knownConversation(card.conversationId) ?? Conversation(
                                    id: card.conversationId,
                                    title: card.conversationTitle,
                                    cat: card.cat,
                                    status: ConversationStatus(kind: .idle, text: "")
                                )
                                Task { await app.setGeneral(conv) }
                            },
                            onNotNeeded: { item in
                                self.peek = nil
                                Task { await app.correct(item, needsOwner: false) }
                            },
                            draftReason: peek.snooze.first.flatMap { app.ignoreReasons[$0.id] })
                    .id(peek.id)
                    .zIndex(2)
            }
        }
        .sensoryFeedback(.impact(weight: .medium), trigger: peek?.id) { _, new in new != nil }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active, skyOpen { skyTheme = SkyTheme.current() }
        }
        .task(id: skyOpen) {
            while skyOpen, !Task.isCancelled {
                try? await Task.sleep(for: .seconds(2))
                let now = SkyTheme.current()
                if now.night != skyTheme.night { withAnimation(.easeInOut(duration: 0.4)) { skyTheme = now } }
            }
        }
        .toast(Bindable(app).toast)
    }

    private var list: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 6) {
                top
                if let home = app.home {
                    content(home)
                } else if let error = app.homeError {
                    RetryNote(text: error) { Task { await app.refreshHome() } }
                } else {
                    VStack(spacing: 10) {
                        ProgressView()
                        Text("正在连家里…").font(.system(size: 14)).foregroundStyle(Palette.muted)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.top, 80)
                }
            }
            .padding(.bottom, 16)
        }
        .background(Palette.surface1.ignoresSafeArea())
        .overlay(alignment: .top) { pullHint }
        .onScrollGeometryChange(for: CGFloat.self) { geo in
            -(geo.contentOffset.y + geo.contentInsets.top)
        } action: { _, distance in
            pull = max(0, distance)
            settleIfStuck()
        }
        .onScrollPhaseChange { old, new in
            scrolling = new != .idle
            holdOrder(while: scrolling || pressed != nil)
            if old == .interacting, new != .interacting, pull > Self.pullToSky, app.home != nil { openSky() }
            settleIfStuck()
        }
        .scrollPosition($scrollPosition)
        .sensoryFeedback(.impact(weight: .light), trigger: pull > Self.pullToSky) { _, past in past }
        .safeAreaInset(edge: .top, spacing: 0) { OfflineBar() }
        .animation(.easeOut(duration: 0.2), value: app.connection)
        .accessibilityAction(named: "打开星图") { openSky() }
        .navigationTitle("Cat Café")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .navigationBar)
    }

    private var pullHint: some View {
        Text(pull > Self.pullToSky ? LocalizedStringKey("松手打开星图") : LocalizedStringKey("继续下拉，打开星图"))
            .font(.system(size: 13))
            .foregroundStyle(Palette.faint)
            .padding(.top, max(0, pull / 2 - 8))
            .opacity(Double(min(1, max(0, (pull - 20) / 50))))
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }

    private var top: some View {
        HStack(alignment: .center, spacing: 12) {
            HeaderCircleButton(systemName: "line.3.horizontal", accessibilityLabel: "打开抽屉", identifier: "drawerButton") {
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.22)) {
                    app.drawerOpen = true
                }
            }
            Text("Cat Café")
                .font(Fonts.brand)
                .foregroundStyle(Palette.ink)
            Spacer()
            Button {
                app.showTodo = true
            } label: {
                ZStack(alignment: .topTrailing) {
                    Image(systemName: "tray")
                        .font(.system(size: 15, weight: .medium))
                        .foregroundStyle(Palette.ink)
                        .frame(width: 34, height: 34)
                        .background(Palette.surface2, in: Circle())
                        .overlay(Circle().strokeBorder(Palette.hairline, lineWidth: 1))
                    if let count = app.todo.badgeCount, count > 0 {
                        Text(count > 99 ? "99+" : "\(count)")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(Color.white)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1.5)
                            .background(Palette.primary, in: Capsule())
                            .offset(x: 6, y: -4)
                    } else if app.todo.badgeHasUnknownItems {
                        Circle()
                            .fill(Palette.waitingDot)
                            .frame(width: 8, height: 8)
                            .offset(x: 2, y: -1)
                    }
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel(app.todo.t("mailboxV2Copy.title"))
            .accessibilityIdentifier("openTodoButton")

            HeaderCircleButton(systemName: "square.and.pencil", accessibilityLabel: "新对话", identifier: "newConversationButton") {
                app.openNewConversation()
            }
        }
        .padding(.top, 6)
        .padding(.bottom, 4)
        .padding(.horizontal, 18)
    }

    @ViewBuilder private func content(_ home: HomeResponse) -> some View {
        // At most two cards on top: Card 1 = waiting, Card 2 = shelved (stale).
        if !home.waiting.isEmpty {
            WaitingCard(items: home.waiting, cats: home.waitingCats, nowMs: app.nowMs, expanded: $waitingExpanded,
                        onPick: { item in peek = Peek(item: item, home: home, nowMs: app.nowMs) },
                        onSnoozeAll: { Task { await app.snooze(home.waiting) } })
                .padding(.horizontal, 16)
                .padding(.bottom, 4)
        }
        if let firstStale = home.stale.first {
            ShelvedCard(
                item: firstStale,
                totalCount: home.stale.count,
                onResume: { app.ask(about: firstStale) },
                onLeave: { Task { await app.dismissStale([firstStale]) } },
                onOpenAll: { app.showStale = true }
            )
            .padding(.horizontal, 16)
            .padding(.bottom, 4)
        }

        if home.starsAsOf == nil && home.stars.isEmpty {
            note("家里的 Mac 还没给出常去的对话。猫咖更新到新版以后，这里会按你常去的程度列出来。", id: "homeNotReady")
        } else if home.stars.isEmpty {
            note("还没有常去的对话。在一条对话里说几次话，它就会出现在这里。", id: "homeEmpty")
        } else {
            let ordered = displayedOrder(for: home)
            let pinned = ordered.filter(\.homePinned)
            let unpinned = ordered.filter { !$0.homePinned }
            VStack(spacing: 0) {
                ForEach(Array(pinned.enumerated()), id: \.element.id) { index, star in
                    let showDivider = index == pinned.count - 1 && !unpinned.isEmpty
                    row(star, home: home, dividerBelow: showDivider)
                }
                ForEach(unpinned) { star in
                    row(star, home: home, dividerBelow: false)
                }
                if !home.more.isEmpty {
                    MoreStarsRow(count: home.more.count, expanded: moreExpanded) {
                        withAnimation(.easeOut(duration: 0.2)) { moreExpanded.toggle() }
                    }
                    if moreExpanded {
                        ForEach(home.more) { star in row(star, home: home, dividerBelow: false) }
                    }
                }
            }
            .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: ordered.map(\.id))
        }
    }

    private func displayedOrder(for home: HomeResponse) -> [HomeStar] {
        let natural = home.v6PinnedRows + home.v6UnpinnedRows
        return HeldOrder.apply(natural, shown: heldOrder ?? [])
    }

    /// Tap opens the conversation; a long press peeks (the cat's @, or the status line).
    private func row(_ star: HomeStar, home: HomeResponse, dividerBelow: Bool) -> some View {
        VStack(spacing: 0) {
            StarRow(star: star, nowMs: app.nowMs, waitingLine: home.waiting(in: star.id).first?.summary)
                .background(pressed == star.id ? Palette.surface3 : Color.clear)
                .onTapGesture { app.open(star.conversation) }
                .onLongPressGesture(minimumDuration: 0.38) {
                    pressed = nil
                    peek = Peek(star: star, home: home, nowMs: app.nowMs)
                } onPressingChanged: { pressing in
                    withAnimation(.easeOut(duration: 0.12)) { pressed = pressing ? star.id : nil }
                    holdOrder(while: pressing || scrolling)
                }
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(.isButton)
                .accessibilityAction { app.open(star.conversation) }
                .accessibilityAction(named: "偷看") { peek = Peek(star: star, home: home, nowMs: app.nowMs) }
                .accessibilityAction(named: star.homePinned ? LocalizedStringKey("取消置顶") : LocalizedStringKey("置顶")) {
                    Task { await app.setHomePinned(star.id, !star.homePinned) }
                }
                .accessibilityIdentifier("star-\(star.id)")

            if dividerBelow {
                Rectangle()
                    .fill(Palette.hairline)
                    .frame(height: 1)
                    .padding(.horizontal, 16)
                    .accessibilityIdentifier("pinnedSeparator")
            }
        }
    }

    private func note(_ text: LocalizedStringKey, id: String) -> some View {
        Text(text)
            .font(.system(size: 15))
            .lineSpacing(4)
            .foregroundStyle(Palette.body)
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 28)
            .padding(.top, 60)
            .accessibilityIdentifier(id)
    }

    // MARK: Actions

    private func holdOrder(while touching: Bool) {
        releaseTask?.cancel()
        if touching {
            if heldOrder == nil, let home = app.home {
                heldOrder = (home.v6PinnedRows + home.v6UnpinnedRows).map(\.id)
            }
            return
        }
        guard heldOrder != nil else { return }
        releaseTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(600))
            guard !Task.isCancelled else { return }
            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) { heldOrder = nil }
        }
    }

    private func settleIfStuck() {
        guard !scrolling, pull > 1, !skyOpen else { return }
        withAnimation(.easeOut(duration: 0.2)) { scrollPosition.scrollTo(edge: .top) }
    }

    private func open(_ card: Peek) {
        peek = nil
        app.open(conversationId: card.conversationId, title: card.conversationTitle, focusMessageId: card.focusMessageId)
    }

    private func openSky() {
        skyTheme = SkyTheme.current()
        withAnimation(reduceMotion ? nil : .spring(response: 0.34, dampingFraction: 0.9)) { skyOpen = true }
    }

    private func closeSky() {
        peek = nil
        withAnimation(reduceMotion ? nil : .spring(response: 0.3, dampingFraction: 0.95)) { skyOpen = false }
    }
}
