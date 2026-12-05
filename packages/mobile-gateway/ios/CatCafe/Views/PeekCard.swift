import CatCafeKit
import SwiftUI

/// What a peek card shows and what its two sides do. Built from a home row, a waiting item, a
/// star or a moon; the same card everywhere (list and sky), like the desktop's.
struct Peek: Identifiable, Equatable {
    let id = UUID()
    var cat: CatRef?
    var title: String
    var since: String
    /// The cat's words after the @ (under an "@你" chip); nil shows `latest` instead.
    var mention: String?
    var latest: String = ""
    /// Not now puts these off for three days; empty means the left side just closes.
    var snooze: [WaitingItem] = []
    var conversationId: String
    var conversationTitle: String
    var focusMessageId: String?
    /// The conversation's pin state for the "⋯" menu; nil hides the menu.
    var homePinned: Bool?
    /// Waiting items in the same conversation besides the one shown.
    var moreWaiting = 0
    /// The sky star this card belongs to, so the sky lifts it above the card.
    var starId: String?

    static func == (a: Peek, b: Peek) -> Bool { a.id == b.id }
}

extension Peek {
    /// A home row or a star: the cat's @ when it is waiting for the owner, else its status line.
    init(star: HomeStar, home: HomeResponse, nowMs: EpochMs) {
        let waiting = home.waiting(in: star.id)
        let conversation = star.conversation
        if let first = waiting.first {
            self.init(cat: first.cat ?? conversation.cat, title: star.name, since: TimeText.ago(first.at, nowMs: nowMs), mention: first.text,
                      snooze: waiting, conversationId: star.id, conversationTitle: conversation.title, focusMessageId: first.messageId,
                      homePinned: star.homePinned, moreWaiting: waiting.count - 1, starId: star.id)
        } else {
            let latest = star.note?.text ?? (conversation.cat.map { "\($0.name) · " } ?? "") + conversation.status.displayText
            self.init(cat: conversation.cat, title: star.name, since: TimeText.ago(star.lastActiveAt, nowMs: nowMs), mention: nil,
                      latest: latest.isEmpty ? String(localized: "还没有近况") : latest, conversationId: star.id, conversationTitle: conversation.title,
                      homePinned: star.homePinned, starId: star.id)
        }
    }

    /// One waiting item from the merged card: Not now puts off just this one.
    init(item: WaitingItem, home: HomeResponse, nowMs: EpochMs) {
        let star = home.stars.first { $0.id == item.conversationId }
        self.init(cat: item.cat, title: item.conversationName, since: TimeText.ago(item.at, nowMs: nowMs), mention: item.text,
                  snooze: [item], conversationId: item.conversationId, conversationTitle: star?.conversation.title ?? item.conversationName,
                  focusMessageId: item.messageId, homePinned: star?.homePinned, starId: star?.id)
    }
}

/// The dimmed layer and the card. Swipe left = Not now (or close), right or tap = open.
struct PeekOverlay: View {
    let peek: Peek
    var night = false
    /// The card sits lower when a sky star is lifted above it.
    var lowered = false
    var onClose: () -> Void
    var onNotNow: (Peek) -> Void
    var onOpen: (Peek) -> Void
    var onPin: (Peek, Bool) -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var dx: CGFloat = 0
    @State private var shown = false
    @State private var leaving: HorizontalEdge?
    @State private var done = false

    private static let decide: CGFloat = 80

    var body: some View {
        GeometryReader { geo in
            ZStack {
                (night ? Color(.sRGB, red: 8 / 255, green: 8 / 255, blue: 20 / 255, opacity: 0.38)
                       : Color(.sRGB, red: 20 / 255, green: 20 / 255, blue: 19 / 255, opacity: 0.22))
                    .ignoresSafeArea()
                    .onTapGesture { dismiss(nil) }
                    .accessibilityHidden(true)
                card
                    .frame(width: min(340, geo.size.width * 0.86))
                    .offset(x: offsetX(geo.size.width), y: lowered ? geo.size.height * 0.12 : 0)
                    .rotationEffect(.degrees(rotation))
                    .scaleEffect(shown ? 1 : 0.96)
                    .opacity(leaving == nil && shown ? 1 : 0)
            }
        }
        .onAppear {
            withAnimation(reduceMotion ? nil : .spring(response: 0.26, dampingFraction: 0.86)) { shown = true }
        }
        .sensoryFeedback(.impact(weight: .light), trigger: abs(dx) > Self.decide)
    }

    private var rotation: Double {
        switch leaving {
        case .leading: -10
        case .trailing: 8
        case nil: Double(dx / 40)
        }
    }

    private func offsetX(_ width: CGFloat) -> CGFloat {
        switch leaving {
        case .leading: -width * 1.1
        case .trailing: width * 0.7
        case nil: dx
        }
    }

    private var ink: Color { night ? Color(hex: 0xFAF9F5) : Palette.ink }
    private var secondary: Color { night ? Color(hex: 0xA09D96) : Palette.faint }
    private var openColor: Color { night ? Color(hex: 0xE39A7E) : Palette.primary }
    private var leftLabel: String { peek.snooze.isEmpty ? String(localized: "关闭") : String(localized: "以后再说") }

    private var card: some View {
        VStack(alignment: .leading, spacing: 0) {
            header.padding(.bottom, 7)
            body(text: peek.mention ?? peek.latest)
                .contentShape(Rectangle())
                .onTapGesture { dismiss(.trailing) }
            footer.padding(.top, 10)
        }
        .padding(.top, 12)
        .padding(.horizontal, 14)
        .background(night ? Color(hex: 0x1F1E1B) : Palette.canvas)
        .overlay { tints }
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .shadow(color: .black.opacity(night ? 0.5 : 0.30), radius: 20, y: 7)
        // High priority: the body's tap would otherwise swallow the swipe. A touch that does not
        // move falls through to the tap and the buttons.
        .highPriorityGesture(
            DragGesture(minimumDistance: 10)
                .onChanged { dx = $0.translation.width }
                .onEnded { value in
                    let d = value.translation.width
                    if d < -Self.decide { dismiss(.leading) } else if d > Self.decide { dismiss(.trailing) } else {
                        withAnimation(.spring(response: 0.3, dampingFraction: 0.8)) { dx = 0 }
                    }
                }
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("peekCard")
    }

    private var header: some View {
        HStack(alignment: .top, spacing: 8) {
            if let cat = peek.cat { AvatarView(cat: cat, size: 26, ring: false) }
            (Text(peek.cat?.name ?? "").font(.system(size: 14, weight: .semibold)).foregroundColor(ink)
                + Text(peek.cat == nil ? peek.title : " · \(peek.title)").font(.system(size: 12)).foregroundColor(secondary))
                .lineLimit(2)
                .padding(.top, 4)
            Spacer(minLength: 4)
            Text(peek.since).font(.system(size: 12)).foregroundStyle(secondary).lineLimit(1).fixedSize().padding(.top, 5)
            if let pinned = peek.homePinned {
                Menu {
                    Button(pinned ? LocalizedStringKey("取消固定") : LocalizedStringKey("固定到首页"), systemImage: pinned ? "pin.slash" : "pin") {
                        onPin(peek, !pinned)
                        dismiss(nil)
                    }
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(secondary)
                        .frame(width: 30, height: 26)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("更多操作")
                .accessibilityIdentifier("peekMore")
            }
        }
    }

    private func body(text: String) -> some View {
        let chip = peek.mention != nil
        return VStack(alignment: .leading, spacing: 6) {
            (chip ? Text("@你 ").font(.system(size: 11, weight: .semibold)).foregroundColor(openColor) : Text("最新 · ").font(.system(size: 12)).foregroundColor(secondary))
                + Text(chip ? MessageText.inline(text) : AttributedString(text)).font(.system(size: 13.5)).foregroundColor(ink)
            if peek.moreWaiting > 0 {
                Text("这里还有 \(peek.moreWaiting) 件在等你").font(.system(size: 12)).foregroundStyle(secondary)
            }
        }
        .lineSpacing(3)
        .frame(maxWidth: .infinity, maxHeight: 156, alignment: .topLeading)
        .fixedSize(horizontal: false, vertical: true)
        .mask(LinearGradient(stops: [.init(color: .black, location: 0.8), .init(color: .clear, location: 1)], startPoint: .top, endPoint: .bottom))
        .accessibilityElement(children: .combine)
    }

    private var footer: some View {
        HStack(spacing: 0) {
            Button("← " + leftLabel) { dismiss(.leading) }
                .foregroundStyle(secondary)
                .frame(maxWidth: .infinity)
                .accessibilityIdentifier("peekNotNow")
            Rectangle().fill(night ? Color(hex: 0x3A3833) : Palette.hairline).frame(width: 1, height: 18)
            Button("打开 →") { dismiss(.trailing) }
                .foregroundStyle(openColor)
                .fontWeight(.medium)
                .frame(maxWidth: .infinity)
                .accessibilityIdentifier("peekOpen")
        }
        .font(.system(size: 13))
        .buttonStyle(.plain)
        .padding(.vertical, 10)
        .overlay(alignment: .top) { Rectangle().fill(night ? Color(hex: 0x2E2C28) : Palette.surface3).frame(height: 1).padding(.horizontal, -14) }
    }

    /// The colour wash and stamp that say which way a swipe will go.
    private var tints: some View {
        let a = min(1, abs(dx) / 90)
        return ZStack {
            LinearGradient(colors: [Palette.waitingDot.opacity(0.35), .clear], startPoint: .leading, endPoint: .init(x: 0.6, y: 0.5))
                .opacity(dx < 0 ? a : 0)
            LinearGradient(colors: [Palette.primary.opacity(0.30), .clear], startPoint: .trailing, endPoint: .init(x: 0.4, y: 0.5))
                .opacity(dx > 0 ? a : 0)
            VStack {
                HStack {
                    stamp(String(localized: "打开"), color: Palette.primary).opacity(dx > 0 ? a : 0)
                    Spacer()
                    stamp(leftLabel, color: Palette.warning).opacity(dx < 0 ? a : 0)
                }
                Spacer()
            }
            .padding(12)
        }
        .allowsHitTesting(false)
    }

    private func stamp(_ text: String, color: Color) -> some View {
        Text(verbatim: text).font(.system(size: 13, weight: .bold)).foregroundStyle(color)
            .padding(.horizontal, 8).padding(.vertical, 2)
            .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(color, lineWidth: 2))
    }

    /// Leading = Not now (or close), trailing = open, nil = close without deciding.
    private func dismiss(_ edge: HorizontalEdge?) {
        guard !done else { return }
        done = true
        withAnimation(reduceMotion ? nil : .easeIn(duration: 0.22)) {
            if let edge { leaving = edge } else { shown = false }
        }
        let peek = peek
        DispatchQueue.main.asyncAfter(deadline: .now() + (reduceMotion ? 0 : 0.22)) {
            switch edge {
            case .leading?: peek.snooze.isEmpty ? onClose() : onNotNow(peek)
            case .trailing?: onOpen(peek)
            case nil: onClose()
            }
        }
    }
}
