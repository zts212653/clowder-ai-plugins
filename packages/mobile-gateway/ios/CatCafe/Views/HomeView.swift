import CatCafeKit
import SwiftUI

/// Home: the host's stars as a list (`home.rows` in its order, the rest under "更多"), one merged
/// waiting card on top, the corner list, and a composer that talks to `composeTarget`. Long-press a
/// row to peek; pull down at the top to open the sky, push up there to come back. The app does not
/// re-sort or re-filter what the gateway sends.
struct HomeView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @State private var showAll = false
    @State private var afterSheet: Route?
    @State private var showStale = false
    @State private var showQuiet = false
    /// 「问问」 from the stale list: asked once the sheet has closed.
    @State private var askAfterSheet: WaitingItem?
    @State private var moreExpanded = false
    @State private var waitingExpanded = false
    @State private var peek: Peek?
    @State private var pressed: String?
    @State private var skyOpen = false
    @State private var skyTheme = SkyTheme.paper
    @State private var pull: CGFloat = 0
    @State private var scrollPosition = ScrollPosition(edge: .top)
    @State private var scrolling = false
    /// The row order the owner sees while his finger is on the list (pressing a row, scrolling): home's new order
    /// waits until he lets go (construction plan item 15). Nil: home's order as it comes.
    @State private var heldOrder: [String]?
    @State private var releaseTask: Task<Void, Never>?

    /// How far past the top the list must be pulled, then let go, to open the sky.
    private static let pullToSky: CGFloat = 110

    var body: some View {
        ZStack {
            list
                .sheet(isPresented: $showStale, onDismiss: {
                    if let item = askAfterSheet {
                        askAfterSheet = nil
                        app.ask(about: item)
                    }
                }) {
                    StaleSheet { item in
                        askAfterSheet = item
                        showStale = false
                    }
                }
                .sheet(isPresented: $showQuiet) { QuietSheet() }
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
                                // Kept before the request: if it fails, the item can be back on screen before
                                // the request returns, and its card opens with this reason.
                                for item in card.snooze { app.ignoreReasons[item.id] = reason }
                                Task {
                                    guard await app.dismissStale(card.snooze, reason: reason) else { return }
                                    for item in card.snooze { app.ignoreReasons[item.id] = nil }
                                }
                            },
                            onOpen: open,
                            onPin: { card, pinned in Task { await app.setHomePinned(card.conversationId, pinned) } },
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
        // The sky follows the system's light or dark while it is open: coming back to the app
        // (Control Center) and the automatic switch at sunset both land here.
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
        .sheet(isPresented: $showAll, onDismiss: {
            if let next = afterSheet {
                afterSheet = nil
                app.path.append(next)
            }
        }) {
            AllSheet { route in
                afterSheet = route
                showAll = false
            }
        }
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
            .padding(.bottom, 20)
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
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let target = app.home?.composeTarget, !skyOpen {
                HomeComposer(target: target).background(ComposerBackdrop())
            }
        }
        .animation(.easeOut(duration: 0.2), value: app.connection)
        .accessibilityAction(named: "打开星图") { openSky() }
        // On the scroll view itself, inline: a hidden large title would still push its first offset down.
        .navigationTitle("Cat Café")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .navigationBar)
    }

    /// "继续下拉，打开星图" in the gap a pull opens above the list.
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
        HStack(alignment: .center) {
            Text("Cat Café")
                .font(Fonts.brand)
                .foregroundStyle(Palette.ink)
            Spacer()
            Button { showAll = true } label: {
                HStack(spacing: 3) {
                    Text("全部")
                    Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold))
                }
                .font(.system(size: 14))
                .foregroundStyle(Palette.muted)
                .padding(.horizontal, 10)
                .frame(height: 36)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("allButton")
        }
        .padding(.top, 8)
        .padding(.horizontal, 18)
    }

    @ViewBuilder private func content(_ home: HomeResponse) -> some View {
        if !home.waiting.isEmpty || !home.stale.isEmpty || !home.quiet.isEmpty {
            WaitingCard(items: home.waiting, cats: home.waitingCats, nowMs: app.nowMs, expanded: $waitingExpanded,
                        stale: home.stale.count,
                        onPick: { item in peek = Peek(item: item, home: home, nowMs: app.nowMs) },
                        onSnoozeAll: { Task { await app.snooze(home.waiting) } },
                        onOpenStale: { showStale = true },
                        quiet: home.quiet.count,
                        onOpenQuiet: { showQuiet = true })
                .padding(.horizontal, 12)
                .padding(.bottom, 4)
        }
        if home.starsAsOf == nil && home.stars.isEmpty {
            note("家里的 Mac 还没给出常去的对话。猫咖更新到新版以后，这里会按你常去的程度列出来。", id: "homeNotReady")
        } else if home.stars.isEmpty {
            note("还没有常去的对话。在一条对话里说几次话，它就会出现在这里。", id: "homeEmpty")
        } else {
            // Not lazy: at most 24 rows, and a star moving between the rows and "更多" (pin, unpin)
            // must not be drawn from the view a lazy stack kept for its old place.
            VStack(spacing: 0) {
                ForEach(HeldOrder.apply(home.rows, shown: heldOrder ?? [])) { star in row(star, home: home) }
                if !home.more.isEmpty {
                    MoreStarsRow(count: home.more.count, expanded: moreExpanded) {
                        withAnimation(.easeOut(duration: 0.2)) { moreExpanded.toggle() }
                    }
                    if moreExpanded {
                        ForEach(home.more) { star in row(star, home: home) }
                    }
                }
            }
            // A new order from home slides in (unless held under the owner's hand, above).
            .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: home.rows.map(\.id))
        }
    }

    /// Tap opens the conversation; a long press peeks (the cat's @, or the status line).
    private func row(_ star: HomeStar, home: HomeResponse) -> some View {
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
            .accessibilityAction(named: star.homePinned ? LocalizedStringKey("取消固定") : LocalizedStringKey("固定到首页")) {
                Task { await app.setHomePinned(star.id, !star.homePinned) }
            }
            .accessibilityIdentifier("star-\(star.id)")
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

    /// While the owner touches the list the rows stay where they are; a moment after he lets go they move to
    /// home's order, sliding (about 0.2 s), so a row he answered is seen sinking rather than jumping away.
    private func holdOrder(while touching: Bool) {
        releaseTask?.cancel()
        if touching {
            if heldOrder == nil, let home = app.home { heldOrder = home.rows.map(\.id) }
            return
        }
        guard heldOrder != nil else { return }
        releaseTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(600))
            guard !Task.isCancelled else { return }
            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) { heldOrder = nil }
        }
    }

    /// On a cold start the navigation bar is there for a few frames before it hides; the top inset
    /// shrinks and the list is left pulled down with nobody touching it. A list at rest above its
    /// top is never where the owner left it: put it back.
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

/// The home composer: a big button named after `composeTarget` ("跟「总」说"); tap it to type
/// (or dictate with the keyboard). Sending opens that conversation.
struct HomeComposer: View {
    @Environment(AppModel.self) private var app
    let target: ComposeTarget
    @State private var expanded = false
    @State private var text = ""
    @FocusState private var focused: Bool

    var body: some View {
        Group {
            if expanded {
                ComposerBar(text: $text, placeholder: target.buttonLabel, offline: app.connection.isOffline, focused: $focused) {
                    guard app.sendFromHome(text) else { return }
                    text = ""
                    focused = false
                    expanded = false
                }
                .onAppear { focused = true }
                .onChange(of: focused) { _, isFocused in
                    if !isFocused, text.isEmpty { expanded = false }
                }
            } else {
                Button {
                    expanded = true
                } label: {
                    HStack(spacing: 10) {
                        if let cat = app.knownConversation(target.conversationId)?.cat {
                            AvatarView(cat: cat, size: 30, ring: false)
                                .overlay(Circle().strokeBorder(Palette.canvas.opacity(0.7), lineWidth: 2))
                        }
                        Text(target.buttonLabel)
                            .font(.system(size: 17, weight: .semibold))
                            .lineLimit(1)
                    }
                    .foregroundStyle(Palette.canvas)
                    .frame(maxWidth: .infinity)
                    .frame(height: 54)
                    .background(Palette.primary, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                    .shadow(color: Palette.primary.opacity(0.25), radius: 10, y: 4)
                }
                .buttonStyle(.plain)
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .accessibilityHint("打字或用键盘听写")
                .accessibilityIdentifier("homeComposeButton")
            }
        }
    }
}

extension ComposeTarget {
    /// The home composer's button, written here in the phone's language from the star's name.
    var buttonLabel: String { String(localized: "跟「\(name)」说") }
}
