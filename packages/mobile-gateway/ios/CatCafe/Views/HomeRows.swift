import CatCafeKit
import SwiftUI

/// One conversation row on the v6 home list: lead cat avatar, pin icon when pinned,
/// title (bold when unread), running cat glyph, relative time, terracotta unread dot,
/// and 2-line summary (with amber dot + 「等你」 when waiting).
struct StarRow: View {
    @Environment(AppModel.self) private var app
    let star: HomeStar
    let nowMs: EpochMs
    /// The first waiting line here, used when the status cat has not written a line yet.
    var waitingLine: String?

    private var running: Bool {
        if let count = star.homeFields?.ownRunningCount { return count > 0 }
        return star.conversation.running > 0 || star.conversation.status.kind.isActive
    }
    private var activityAt: EpochMs {
        if !star.folded, let lastOther = star.homeFields?.lastOtherAt, lastOther > 0 { return lastOther }
        return star.lastActiveAt
    }
    private var unread: Bool { star.conversation.unread > 0 }

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            CatAvatarOrBlank(cat: star.conversation.cat, size: 40)
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .center, spacing: 5) {
                    if star.homePinned {
                        Image(systemName: "pin.fill")
                            .font(.system(size: 11))
                            .foregroundStyle(Palette.muted)
                            .accessibilityLabel(app.todo.t("homeConstellationCopy.pinned"))
                    }
                    Text(star.name)
                        .font(.system(size: 15, weight: (star.waiting != nil || star.conversation.status.kind == .error) ? .bold : .medium))
                        .foregroundStyle(Palette.ink)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if running {
                        Text("ᓚᘏᗢ")
                            .font(.system(size: 13))
                            .foregroundStyle(Palette.info)
                            .accessibilityLabel(app.todo.t("threadSignalsCopy.working"))
                    }
                    Text(HomeWords.activityTime(activityAt, now: nowMs, copy: app.todo))
                        .font(.system(size: 13))
                        .foregroundStyle(Palette.faint)
                        .monospacedDigit()
                        .lineLimit(1)
                    if unread {
                        Circle()
                            .fill(Palette.primary)
                            .frame(width: 8, height: 8)
                            .accessibilityLabel(app.todo.t("threadSignalsCopy.unreadBadge"))
                    }
                }
                line
                    .font(.system(size: 13))
                    .lineSpacing(2)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.vertical, 10)
        .padding(.horizontal, 16)
        .contentShape(Rectangle())
    }

    private var line: Text {
        let rest = star.note?.text ?? (star.waiting != nil ? waitingLine.map(MarkdownBlock.plainLine) : nil)
        if star.waiting != nil {
            return Text("● ").foregroundColor(Palette.waitingDot)
                + Text(app.todo.t("homeConstellationCopy.needsYou")).foregroundColor(Palette.waitingLabel).fontWeight(.medium)
                + Text(rest.map { " · \($0)" } ?? "").foregroundColor(Palette.muted)
        }
        if let rest { return Text(rest).foregroundColor(Palette.muted) }
        let status = star.conversation.status
        let name = star.conversation.displayCat.map { Text("\($0.name) · ").foregroundColor(Palette.body) } ?? Text("")
        return name + Text(status.displayText).foregroundColor(Palette.statusColor(status.kind))
    }
}

/// Card 1 on v6 home: cats currently waiting on the owner (`home.waiting`).
struct WaitingCard: View {
    @Environment(AppModel.self) private var app
    let items: [WaitingItem]
    let nowMs: EpochMs
    @Binding var expanded: Bool
    var onPick: (WaitingItem) -> Void
    var onSnoozeAll: () -> Void

    private static let folded = 3

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline) {
                Text(app.todo.t("homeConstellationCopy.buckets.waiting"))
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(Palette.ink)
                Spacer()
                Button(app.todo.mobileText("mobile.home.snoozeWaitingPreview"), action: onSnoozeAll)
                    .font(.system(size: 12.5))
                    .foregroundStyle(Palette.faint)
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("snoozeAll")
            }
            .padding(.bottom, 4)

            ForEach(Array(shown.enumerated()), id: \.element.id) { index, item in
                if index > 0 { Rectangle().fill(Palette.surface3).frame(height: 1) }
                Button { onPick(item) } label: { row(item) }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("waiting-\(item.id)")
                    .accessibilityHint(app.todo.t("homeConstellationCopy.peekAction"))
            }

            if items.count > Self.folded {
                HStack {
                    Spacer()
                    Button(expanded ? LocalizedStringKey("收起 ⌃") : LocalizedStringKey("还有 \(items.count - Self.folded) 件 ⌄")) {
                        withAnimation(.easeOut(duration: 0.2)) { expanded.toggle() }
                    }
                    .font(.system(size: 13))
                    .foregroundStyle(Palette.faint)
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("waitingMore")
                }
                .padding(.top, 4)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Palette.hairline))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("waitingCard")
    }

    private var shown: [WaitingItem] { expanded ? items : Array(items.prefix(Self.folded)) }

    private func row(_ item: WaitingItem) -> some View {
        HStack(spacing: 8) {
            if let cat = item.cat { AvatarView(cat: cat, size: 20, ring: false) }
            (item.cat.map { Text($0.name) } ?? Text("猫"))
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(Palette.ink)
                .lineLimit(1)
                .fixedSize()
            Text(MarkdownBlock.plainLine(item.summary))
                .font(.system(size: 13))
                .foregroundStyle(Palette.body)
                .lineLimit(1)
            Spacer(minLength: 4)
            Text(HomeWords.activityTime(item.at, now: nowMs, copy: app.todo))
                .font(.system(size: 12.5))
                .foregroundStyle(Palette.faint)
                .lineLimit(1)
                .fixedSize()
        }
        .padding(.vertical, 5)
        .contentShape(Rectangle())
    }
}

/// Card 2 on v6 home: warm amber card for shelved items (`home.stale`).
/// Reply opens the original conversation with a quote. Ignore ends the reminder.
struct ShelvedCard: View {
    @Environment(AppModel.self) private var app
    let item: WaitingItem
    let totalCount: Int
    var onResume: () -> Void
    var onLeave: () -> Void
    var onOpenAll: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                Text(app.todo.t("mailboxV2Copy.staleGroupTitle"))
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(Palette.ink)
                Spacer()
                if totalCount > 1 {
                    Button {
                        onOpenAll()
                    } label: {
                        HStack(spacing: 2) {
                            Text(app.todo.t("mailboxV2Copy.staleCount", args: [.number(Double(totalCount - 1))]))
                            Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold))
                        }
                        .font(.system(size: 12.5))
                        .foregroundStyle(Palette.muted)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("shelvedMore")
                }
            }

            Text(descriptionText)
                .font(.system(size: 14))
                .foregroundStyle(Palette.body)
                .lineSpacing(3)
                .lineLimit(3)
                .fixedSize(horizontal: false, vertical: true)

            HStack(spacing: 8) {
                Button(app.todo.t("mailboxV2Copy.reply"), action: onResume)
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 5)
                    .background(Palette.primary, in: Capsule())
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("shelvedResume")

                Button(app.todo.t("mailboxV2Copy.ignore"), action: onLeave)
                    .font(.system(size: 14))
                    .foregroundStyle(Palette.ink)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 5)
                    .background(Palette.canvas, in: Capsule())
                    .overlay(Capsule().strokeBorder(Palette.hairlineStrong))
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("shelvedLeave")
            }
            .padding(.top, 4)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.amberSoft, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Palette.amberBorder))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("shelvedCard")
    }

    private var descriptionText: String {
        let summary = MarkdownBlock.plainLine(item.summary)
        if !item.conversationName.isEmpty && !summary.contains(item.conversationName) {
            return "\(item.conversationName)：\(summary)"
        }
        return summary
    }
}

/// The row that folds stars past the first twelve.
struct MoreStarsRow: View {
    let count: Int
    let expanded: Bool
    var toggle: () -> Void

    var body: some View {
        Button(action: toggle) {
            HStack(spacing: 6) {
                Text(expanded ? LocalizedStringKey("收起") : LocalizedStringKey("更多 \(count) 条")).font(.system(size: 14, weight: .medium))
                Image(systemName: expanded ? "chevron.up" : "chevron.down").font(.system(size: 12, weight: .semibold))
                Spacer()
            }
            .foregroundStyle(Palette.muted)
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("moreStars")
    }
}
