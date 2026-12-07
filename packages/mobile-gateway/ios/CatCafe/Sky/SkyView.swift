import CatCafeKit
import SwiftUI

/// The sky: the same stars as the home list, drawn as a constellation over the whole screen
/// (F124 final design §3), placed by score (`rank`), not by the list's order. Tap or hold a star to
/// focus it: a waiting star opens the peek card, any other shows a bubble with its line; tap it again
/// to open. Tap a moon to peek at that conversation (lit moons at any zoom). 「N 只猫在等你」 lists what
/// is waiting; a tap there lifts its star and opens the card. Push up anywhere to go back to the list.
/// The frame loop only runs while the sky is on screen and the app is active.
struct SkyView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let home: HomeResponse
    let theme: SkyTheme
    @Binding var peek: Peek?
    var onOpen: (Peek) -> Void
    var onClose: () -> Void

    @State private var scene = SkyScene()
    @State private var focused: String?
    @State private var showWaitLines = false
    @State private var showWaitList = false
    @State private var onScreen = false
    @State private var downAt: CGPoint?
    @State private var moved = false
    @State private var held = false
    @State private var holdTask: Task<Void, Never>?


    var body: some View {
        GeometryReader { geo in
            let bottomInset = 44 + geo.safeAreaInsets.bottom
            ZStack(alignment: .top) {
                RadialGradient(stops: [.init(color: theme.background.0, location: 0),
                                       .init(color: theme.background.1, location: theme.middleStop),
                                       .init(color: theme.background.2, location: 1)],
                               center: UnitPoint(x: 0.5, y: 0.47), startRadius: 0,
                               endRadius: max(geo.size.width, geo.size.height) * 0.7)
                TimelineView(.animation(minimumInterval: nil, paused: !onScreen || scenePhase != .active)) { context in
                    Canvas { cx, size in
                        scene.inset = bottomInset
                        scene.frame(&cx, size: size, t: context.date.timeIntervalSinceReferenceDate * 1000, theme: theme) { app.avatars.image(for: $0) }
                    }
                }
                .contentShape(Rectangle())
                .gesture(press)
                .accessibilityLabel("星图，\(home.stars.count) 颗星")
                .accessibilityAddTraits(.allowsDirectInteraction)
                bubble(bottomInset: bottomInset)
                hud.padding(.top, geo.safeAreaInsets.top + 8)
                if showWaitList {
                    waitList
                        .padding(.top, geo.safeAreaInsets.top + 46)
                        .padding(.horizontal, 14)
                        .transition(.opacity.combined(with: .offset(y: -6)))
                }
                VStack {
                    Spacer()
                    Button(action: onClose) {
                        Text("↑ 上推返回列表").font(.system(size: 13)).foregroundStyle(theme.night ? Color(hex: 0xCFC3B2) : Palette.muted)
                            .padding(.horizontal, 16).padding(.vertical, 8)
                    }
                    .buttonStyle(.plain)
                    .padding(.bottom, geo.safeAreaInsets.bottom + 8)
                    .accessibilityIdentifier("skyClose")
                }
            }
            .ignoresSafeArea()
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("sky")
        .onAppear {
            scene.reduceMotion = reduceMotion
            scene.update(Self.byScore(home.stars))
            onScreen = true
        }
        .onDisappear { onScreen = false }
        .onChange(of: home.stars) { _, stars in scene.update(Self.byScore(stars)) }
        .onChange(of: peek == nil) { _, closed in
            // A card from a star closed: let the star drop back into the overview.
            if closed, scene.lifted { backToAll() }
        }
        .task(id: home.stars.map(\.id)) {
            for star in home.stars {
                if let path = star.conversation.cat?.avatarUrl { await app.avatars.load(path) }
            }
        }
    }

    // MARK: Gestures

    /// One gesture for tap, hold and push-up, like the desktop's pointer handlers.
    private var press: some Gesture {
        DragGesture(minimumDistance: 0)
            .onChanged { value in
                if downAt == nil {
                    downAt = value.startLocation
                    moved = false
                    held = false
                    if case .star(let id)? = scene.hit(value.startLocation) { scene.pressedId = id }
                    holdTask?.cancel()
                    holdTask = Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(260))
                        guard !Task.isCancelled, !moved, let at = downAt else { return }
                        // Only a hold on a star is a hold; a pause on empty sky still lets a push-up close it.
                        guard case .star(let id)? = scene.hit(at) else { return }
                        held = true
                        focus(id)
                    }
                }
                if hypot(value.translation.width, value.translation.height) > 10 {
                    moved = true
                    holdTask?.cancel()
                    scene.pressedId = nil
                }
            }
            .onEnded { value in
                holdTask?.cancel()
                scene.pressedId = nil
                defer { downAt = nil }
                switch SkyPress.outcome(dx: value.translation.width, dy: value.translation.height, moved: moved, held: held) {
                case .close: onClose()
                case .tap: tap(value.location)
                case .none: break
                }
            }
    }

    private func tap(_ point: CGPoint) {
        switch scene.hit(point) {
        case .moon(let starId, let kidId)?:
            peekMoon(starId: starId, kidId: kidId)
        case .star(let id)?:
            if id == focused, peek == nil, let star = star(id) {
                onOpen(Peek(star: star, home: home, nowMs: app.nowMs))
            } else {
                focus(id)
            }
        case nil:
            if focused != nil { backToAll() }
        }
    }

    private func focus(_ id: String) {
        guard let star = star(id) else { return }
        let waiting = !home.waiting(in: id).isEmpty
        withAnimation(.easeOut(duration: 0.18)) {
            focused = id
            scene.focus(id, lifted: waiting)
        }
        if waiting { peek = Peek(star: star, home: home, nowMs: app.nowMs) }
    }

    private func backToAll() {
        withAnimation(.easeOut(duration: 0.18)) { focused = nil }
        scene.home()
    }

    private func peekMoon(starId: String, kidId: String) {
        guard let kid = star(starId)?.kids.first(where: { $0.id == kidId }) else { return }
        scene.focus(starId, lifted: true)
        if let item = home.waiting.first(where: { $0.conversationId == kidId }) {
            var card = Peek(item: item, home: home, nowMs: app.nowMs)
            card.starId = starId
            peek = card
        } else {
            let ago = TimeText.ago(kid.lastActiveAt, nowMs: app.nowMs)
            peek = Peek(cat: nil, title: kid.title, since: ago, mention: nil,
                        latest: kid.running ? String(localized: "有猫在这里干活") : String(localized: "最近一次有动静：\(ago)"),
                        conversationId: kid.id, conversationTitle: kid.title, starId: starId)
        }
    }

    private func star(_ id: String) -> HomeStar? { home.stars.first { $0.id == id } }

    /// The sky's order: by score, so a star keeps its size and place whatever the list's order.
    static func byScore(_ stars: [HomeStar]) -> [HomeStar] { stars.sorted { $0.rank < $1.rank } }

    /// A waiting item from the list: its star lifted (the star itself, or the one its moon circles)
    /// and its peek card open.
    private func peekItem(_ item: WaitingItem) {
        withAnimation(.easeOut(duration: 0.18)) { showWaitList = false }
        showWaitLines = false
        scene.showWaitLines = false
        var card = Peek(item: item, home: home, nowMs: app.nowMs)
        if let owner = home.stars.first(where: { $0.id == item.conversationId || $0.kids.contains { $0.id == item.conversationId } }) {
            withAnimation(.easeOut(duration: 0.18)) {
                focused = owner.id
                scene.focus(owner.id, lifted: true)
            }
            card.starId = owner.id
        }
        peek = card
    }

    /// What is waiting, in the host's order: the cat, its first line; a tap opens its card.
    private var waitList: some View {
        let ink = theme.night ? Color(hex: 0xFAF9F5) : Palette.ink
        let soft = theme.night ? Color(hex: 0xA09D96) : Palette.faint
        return ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(home.waiting.enumerated()), id: \.element.id) { index, item in
                    if index > 0 { Rectangle().fill(theme.night ? Color.white.opacity(0.08) : Palette.surface3).frame(height: 1) }
                    Button { peekItem(item) } label: {
                        HStack(spacing: 7) {
                            if let cat = item.cat { AvatarView(cat: cat, size: 20, ring: false) }
                            Text(item.cat?.name ?? String(localized: "猫")).font(.system(size: 13, weight: .medium)).foregroundStyle(ink).lineLimit(1).fixedSize()
                            Text(MarkdownBlock.plainLine(item.summary)).font(.system(size: 13)).foregroundStyle(soft).lineLimit(1)
                            Spacer(minLength: 4)
                            Text(TimeText.ago(item.at, nowMs: app.nowMs)).font(.system(size: 12)).foregroundStyle(soft).lineLimit(1).fixedSize()
                        }
                        .padding(.vertical, 8)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("skyWait-\(item.id)")
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 4)
        }
        .scrollBounceBehavior(.basedOnSize)
        .frame(maxHeight: 260)
        .fixedSize(horizontal: false, vertical: true)
        .background(theme.night ? Color(hex: 0x1F1E1B) : Palette.canvas, in: RoundedRectangle(cornerRadius: 14))
        .shadow(color: .black.opacity(0.2), radius: 12, y: 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("skyWaitList")
    }

    // MARK: Chrome

    private var hud: some View {
        HStack(spacing: 8) {
            if home.waitingCats > 0 {
                chip {
                    HStack(spacing: 6) {
                        Circle().fill(Color(hex: 0xE0A43A)).frame(width: 8, height: 8).shadow(color: Color(hex: 0xE0A43A), radius: 4)
                        Text("\(home.waitingCats) 只猫在等你")
                    }
                } action: {
                    withAnimation(.easeOut(duration: 0.18)) { showWaitList.toggle() }
                    showWaitLines = showWaitList
                    scene.showWaitLines = showWaitList
                }
                .overlay(Capsule().strokeBorder(Color(hex: 0xC08A2A, opacity: showWaitLines ? 0.6 : 0)))
                .accessibilityHint("列出在等你的件")
                .accessibilityIdentifier("skyWaiting")
            }
            if focused != nil {
                chip { Text("← 全部") } action: { backToAll() }
                    .accessibilityIdentifier("skyBack")
            }
            Spacer()
        }
        .padding(.horizontal, 14)
    }

    private func chip<Label: View>(@ViewBuilder _ label: () -> Label, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            label()
                .font(.system(size: 13))
                .foregroundStyle(theme.night ? Color(hex: 0xF6EEE0) : Palette.body)
                .padding(.horizontal, 11)
                .padding(.vertical, 5)
                .background(theme.night ? Color.white.opacity(0.08) : Color.black.opacity(0.05), in: Capsule())
                .overlay(Capsule().strokeBorder(theme.night ? Color.white.opacity(0.16) : Color.black.opacity(0.12)))
        }
        .buttonStyle(.plain)
    }

    /// The focused star's bubble (not waiting): name, how long ago, its line, why it is here, "打开 ›".
    @ViewBuilder private func bubble(bottomInset: CGFloat) -> some View {
        if let id = focused, peek == nil, let star = star(id), let spot = scene.settledFocus(), !scene.lifted {
            let ink = theme.night ? Color(hex: 0xFAF9F5) : Palette.ink
            let soft = theme.night ? Color(hex: 0xA09D96) : Palette.faint
            VStack(spacing: 0) {
                Spacer(minLength: 0)
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 7) {
                        if let cat = star.conversation.cat { AvatarView(cat: cat, size: 22, ring: false) }
                        Text(star.name).font(.system(size: 13.5, weight: .semibold)).foregroundStyle(ink).lineLimit(1)
                        Spacer(minLength: 4)
                        Text(TimeText.ago(star.lastActiveAt, nowMs: app.nowMs)).font(.system(size: 12)).foregroundStyle(soft)
                    }
                    Text(star.note?.text ?? star.conversation.status.displayText)
                        .font(.system(size: 13.5)).foregroundStyle(ink).lineLimit(4).fixedSize(horizontal: false, vertical: true)
                    let chips = star.why.compactMap(Self.reason)
                    if !chips.isEmpty {
                        HStack(spacing: 4) {
                            ForEach(chips, id: \.self) { chip in
                                Text(verbatim: chip).font(.system(size: 11.5)).foregroundStyle(theme.night ? Color(hex: 0xCFCAC0) : Palette.muted)
                                    .padding(.horizontal, 5).padding(.vertical, 1)
                                    .background(theme.night ? Color(hex: 0x2C2A26) : Palette.surface3, in: RoundedRectangle(cornerRadius: 5))
                            }
                        }
                    }
                    Button("打开 ›") { onOpen(Peek(star: star, home: home, nowMs: app.nowMs)) }
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(theme.night ? Color(hex: 0xE39A7E) : Palette.primary)
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("skyOpen")
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .frame(maxWidth: 300, alignment: .leading)
                .background(theme.night ? Color(hex: 0x1F1E1B) : Palette.canvas,
                            in: UnevenRoundedRectangle(topLeadingRadius: 14, bottomLeadingRadius: 14, bottomTrailingRadius: 14, topTrailingRadius: 14))
                .shadow(color: .black.opacity(0.25), radius: 14, y: 4)
                .padding(.bottom, 14)
                .transition(.opacity.combined(with: .offset(y: 4)))
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("skyBubble")
            }
            .frame(height: max(0, spot.center.y - spot.radius))
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 16)
        }
    }

    /// Why a star is here, in the words of the chips under its bubble.
    static func reason(_ why: HomeReason) -> String? {
        switch why {
        case .visits(let d14, let d60): d14 > 0 ? String(localized: "近两周来过 \(d14) 天") : String(localized: "两个月里来过 \(d60) 天")
        case .rhythm(let every, let due): due ? String(localized: "每 \(every) 天一次 · 到日子了") : String(localized: "每 \(every) 天一次")
        case .galaxy(let kids): String(localized: "下面 \(kids) 条在动")
        case .waiting: String(localized: "在等你")
        case .pinned: String(localized: "已固定")
        case .other: nil
        }
    }
}
