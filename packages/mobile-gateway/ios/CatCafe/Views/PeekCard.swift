import CatCafeKit
import SwiftUI

/// What a peek card shows and what it can do. Built from a home row, a waiting item, a star or a
/// moon; the same card everywhere (list and sky), like the desktop's.
struct Peek: Identifiable, Equatable {
    let id = UUID()
    var cat: CatRef?
    var title: String
    /// When the conversation last moved (a card with nothing waiting).
    var since: String
    /// The cat's words after the @ (under an "@你" chip); nil shows `latest` instead.
    var mention: String?
    /// What the @ asks of him in a few words (the host's reading), shown above the words; nil: the words only.
    var ask: String?
    var latest: String = ""
    /// On a waiting card, what the owner judges it by (stale, or still to do): how long ago the @ was,
    /// what others posted in the conversation since, and its status line now (nil when it repeats the @).
    var asked: String?
    var after: String?
    var status: String?
    /// The waiting items 先不看 puts off for three days and 忽略 closes; empty: the card only closes or opens.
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
    /// A home row or a star: the cat's @ when it is waiting for the owner, else its status line. The
    /// card's actions act on the @ it shows; the others in the conversation stay for their own card.
    init(star: HomeStar, home: HomeResponse, nowMs: EpochMs) {
        let waiting = home.waiting(in: star.id)
        let conversation = star.conversation
        if let first = waiting.first {
            self.init(cat: first.cat ?? conversation.cat, title: star.name, since: TimeText.ago(first.at, nowMs: nowMs), mention: first.text,
                      ask: Self.askLine(first), asked: TimeText.agoPhrase(first.at, nowMs: nowMs), after: Self.afterLine(first.after, nowMs: nowMs),
                      status: Self.statusLine(star.note?.text, beside: first.text),
                      snooze: [first], conversationId: star.id, conversationTitle: conversation.title, focusMessageId: first.messageId,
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
                  ask: Self.askLine(item), asked: TimeText.agoPhrase(item.at, nowMs: nowMs), after: Self.afterLine(item.after, nowMs: nowMs),
                  status: Self.statusLine(star?.note?.text, beside: item.text),
                  snooze: [item], conversationId: item.conversationId, conversationTitle: star?.conversation.title ?? item.conversationName,
                  focusMessageId: item.messageId, homePinned: star?.homePinned, starId: star?.id)
    }

    /// The item's ask, unless it is empty or says what the words say.
    static func askLine(_ item: WaitingItem) -> String? {
        guard let ask = item.ask?.trimmingCharacters(in: .whitespacesAndNewlines), !ask.isEmpty,
              ask != item.text.trimmingCharacters(in: .whitespacesAndNewlines) else { return nil }
        return ask
    }

    /// 「之后：N 条新消息 · 最近 …」: what others posted after the @; nil when the host does not say.
    static func afterLine(_ after: WaitingItem.After?, nowMs: EpochMs) -> String? {
        guard let after else { return nil }
        guard after.messages > 0 else { return String(localized: "之后：没有新消息") }
        guard let last = after.lastAt else { return String(localized: "之后：\(after.messages) 条新消息") }
        if nowMs - last < 60_000 { return String(localized: "之后：\(after.messages) 条新消息 · 刚刚") }
        return String(localized: "之后：\(after.messages) 条新消息 · 最近 \(TimeText.agoPhrase(last, nowMs: nowMs))")
    }

    /// The conversation's status line now, unless it says what the @ says.
    static func statusLine(_ note: String?, beside mention: String) -> String? {
        guard let note = note?.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty,
              note != mention.trimmingCharacters(in: .whitespacesAndNewlines) else { return nil }
        return note
    }
}

/// The dimmed layer and the card. Swipe left = 先不看 (or close), right or tap = open; on a waiting
/// card, 忽略 between them closes it for good, with a reason or without.
struct PeekOverlay: View {
    @Environment(AppModel.self) private var app
    let peek: Peek
    var night = false
    /// The card sits lower when a sky star is lifted above it.
    var lowered = false
    var onClose: () -> Void
    var onNotNow: (Peek) -> Void
    var onIgnore: (Peek, String?) -> Void
    var onOpen: (Peek) -> Void
    var onPin: (Peek, Bool) -> Void
    var onSetGeneral: ((Peek) -> Void)? = nil
    /// 不用我做 on a cat's @: it moves to 「猫说不用你做的」.
    var onNotNeeded: (WaitingItem) -> Void = { _ in }
    /// A reason written for 忽略 that did not go through: the card opens with it again.
    var draftReason: String?

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var dx: CGFloat = 0
    @State private var shown = false
    @State private var leaving: HorizontalEdge?
    @State private var done = false
    @State private var ignoring = false
    @State private var reason = ""
    @FocusState private var reasonFocused: Bool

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
            if let draftReason, !draftReason.isEmpty {
                reason = draftReason
                ignoring = true
            }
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
    private var leftLabel: String { app.todo.t(peek.snooze.isEmpty ? "homeConstellationCopy.peek.close" : "homeConstellationCopy.peek.notNow") }

    private var card: some View {
        VStack(alignment: .leading, spacing: 0) {
            header.padding(.bottom, 7)
            body(text: peek.mention ?? peek.latest)
                .contentShape(Rectangle())
                .onTapGesture { dismiss(.trailing) }
            context
            if ignoring { ignorePanel.padding(.top, 10) }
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
                .onChanged { if !ignoring { dx = $0.translation.width } }
                .onEnded { value in
                    guard !ignoring else { return } // writing a reason: a stray swipe decides nothing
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
            if peek.asked == nil {
                Text(peek.since).font(.system(size: 12)).foregroundStyle(secondary).lineLimit(1).fixedSize().padding(.top, 5)
            }
            if let pinned = peek.homePinned {
                Menu {
                    Button(app.todo.t(pinned ? "homeConstellationCopy.unpin" : "homeConstellationCopy.pin"), systemImage: pinned ? "pin.slash" : "pin") {
                        onPin(peek, !pinned)
                        dismiss(nil)
                    }
                    if let onSetGeneral {
                        Button("设为「总」", systemImage: "star") {
                            onSetGeneral(peek)
                            dismiss(nil)
                        }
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
            if chip, let asked = peek.asked {
                // When it asked, above its words, as on the desktop: a week-old @ reads differently.
                (Text("@你").font(.system(size: 11, weight: .semibold)).foregroundColor(openColor)
                    + Text(verbatim: " · \(asked)").font(.system(size: 12)).foregroundColor(secondary))
                    .padding(.trailing, correctable ? 80 : 0)
                if let ask = peek.ask {
                    // What it asks first, its own words under it in grey, as on the desktop.
                    Text(verbatim: ask).font(.system(size: 13.5, weight: .medium)).foregroundColor(ink)
                        .accessibilityIdentifier("peekAsk")
                    Text(MessageText.inline(text)).font(.system(size: 12.5)).foregroundColor(secondary).lineLimit(4)
                } else {
                    Text(MessageText.inline(text)).font(.system(size: 13.5)).foregroundColor(ink)
                }
            } else {
                (chip ? Text("@你 ").font(.system(size: 11, weight: .semibold)).foregroundColor(openColor) : Text("最新 · ").font(.system(size: 12)).foregroundColor(secondary))
                    + Text(chip ? MessageText.inline(text) : AttributedString(text)).font(.system(size: 13.5)).foregroundColor(ink)
            }
            if peek.moreWaiting > 0 {
                Text("这里还有 \(peek.moreWaiting) 件在等你").font(.system(size: 12)).foregroundStyle(secondary)
            }
        }
        .lineSpacing(3)
        .frame(maxWidth: .infinity, maxHeight: 156, alignment: .topLeading)
        .fixedSize(horizontal: false, vertical: true)
        .mask(LinearGradient(stops: [.init(color: .black, location: 0.8), .init(color: .clear, location: 1)], startPoint: .top, endPoint: .bottom))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("peekBody")
        // Over the body, not in it: the body reads as one element, and a button in it could not be found.
        .overlay(alignment: .topTrailing) {
            if correctable {
                Button(app.todo.t("homeConstellationCopy.peek.notNeeded"), action: notNeeded)
                    .font(.system(size: 12))
                    .foregroundStyle(secondary)
                    .buttonStyle(.plain)
                    .padding(.horizontal, 6)
                    .frame(minHeight: 28)
                    .contentShape(Rectangle())
                    .offset(x: 6, y: -6)
                    .accessibilityHint("小猫判错了：这件移到「猫说不用你做的」")
                    .accessibilityIdentifier("peekNotForMe")
            }
        }
    }

    /// A cat's @ shown with when it asked: he can say it asks nothing of him. Not an approval.
    private var correctable: Bool { peek.asked != nil && peek.snooze.first?.correctable == true }

    /// What came after the @ and where the conversation stands now, under a hairline.
    @ViewBuilder private var context: some View {
        if peek.after != nil || peek.status != nil {
            VStack(alignment: .leading, spacing: 3) {
                if let after = peek.after {
                    Text(verbatim: after).monospacedDigit().accessibilityIdentifier("peekAfter")
                }
                if let status = peek.status {
                    (Text("近况 · ").fontWeight(.medium).foregroundColor(ink) + Text(verbatim: status))
                        .lineLimit(2)
                        .accessibilityIdentifier("peekStatus")
                }
            }
            .font(.system(size: 12))
            .foregroundStyle(secondary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 8)
            .overlay(alignment: .top) { Rectangle().fill(divider).frame(height: 1) }
            .padding(.top, 10)
        }
    }

    /// 忽略's reason, written or not, and its confirmation.
    private var ignorePanel: some View {
        VStack(alignment: .leading, spacing: 8) {
            TextField(app.todo.t("homeConstellationCopy.peek.ignoreReasonPlaceholder"), text: $reason, axis: .vertical)
                .lineLimit(1...3)
                .font(.system(size: 13))
                .foregroundStyle(ink)
                .padding(.horizontal, 10).padding(.vertical, 7)
                .background(RoundedRectangle(cornerRadius: 8).strokeBorder(divider))
                .focused($reasonFocused)
                .submitLabel(.done)
                .onSubmit(ignore)
                .accessibilityLabel(app.todo.t("homeConstellationCopy.peek.ignoreReasonLabel"))
                .accessibilityIdentifier("peekIgnoreReason")
            HStack(spacing: 16) {
                Spacer()
                Button(app.todo.t("homeConstellationCopy.peek.ignoreCancel")) {
                    reasonFocused = false
                    reason = ""
                    withAnimation(.easeOut(duration: 0.15)) { ignoring = false }
                }
                .foregroundStyle(secondary)
                .accessibilityIdentifier("peekIgnoreCancel")
                Button(app.todo.t("homeConstellationCopy.peek.ignoreConfirm"), action: ignore)
                    .foregroundStyle(openColor)
                    .fontWeight(.medium)
                    .accessibilityIdentifier("peekIgnoreConfirm")
            }
            .font(.system(size: 13))
            .buttonStyle(.plain)
        }
    }

    private var divider: Color { night ? Color(hex: 0x3A3833) : Palette.hairline }

    private var footer: some View {
        HStack(spacing: 0) {
            Button(leftLabel) { dismiss(.leading) }
                .foregroundStyle(secondary)
                .frame(maxWidth: .infinity)
                .accessibilityIdentifier("peekNotNow")
            if !peek.snooze.isEmpty {
                Rectangle().fill(divider).frame(width: 1, height: 18)
                Button(app.todo.t("homeConstellationCopy.peek.ignore")) {
                    withAnimation(.easeOut(duration: 0.15)) { ignoring = true }
                    reasonFocused = true
                }
                .foregroundStyle(ignoring ? ink : secondary)
                .frame(maxWidth: .infinity)
                .disabled(ignoring)
                .accessibilityHint(app.todo.t("homeConstellationCopy.peek.ignoreReasonPlaceholder"))
                .accessibilityIdentifier("peekIgnore")
            }
            Rectangle().fill(divider).frame(width: 1, height: 18)
            Button(app.todo.t("homeConstellationCopy.peek.open")) { dismiss(.trailing) }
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

    /// 忽略: the card goes, and the items are closed for good with the reason, when one was written.
    private func ignore() {
        guard !done else { return }
        done = true
        reasonFocused = false
        let written = reason.trimmingCharacters(in: .whitespacesAndNewlines)
        withAnimation(reduceMotion ? nil : .easeIn(duration: 0.18)) { shown = false }
        let peek = peek
        DispatchQueue.main.asyncAfter(deadline: .now() + (reduceMotion ? 0 : 0.18)) {
            onIgnore(peek, written.isEmpty ? nil : written)
        }
    }

    /// 不用我做: the card goes, and the @ moves to 「猫说不用你做的」.
    private func notNeeded() {
        guard !done, let item = peek.snooze.first else { return }
        done = true
        withAnimation(reduceMotion ? nil : .easeIn(duration: 0.18)) { shown = false }
        DispatchQueue.main.asyncAfter(deadline: .now() + (reduceMotion ? 0 : 0.18)) { onNotNeeded(item) }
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
