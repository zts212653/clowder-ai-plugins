import CatCafeKit
import SwiftUI

/// One star on the home list: the lead cat (an amber dot when a cat is waiting), the short name,
/// a small running cat while something runs under it, how long ago, and the status cat's line.
struct StarRow: View {
    let star: HomeStar
    let nowMs: EpochMs
    /// The first waiting line here, used when the status cat has not written a line yet.
    var waitingLine: String?

    private var running: Bool { star.conversation.running > 0 || star.conversation.status.kind.isActive }

    var body: some View {
        HStack(alignment: .top, spacing: 11) {
            CatAvatarOrBlank(cat: star.conversation.cat, size: 40)
                .overlay(alignment: .bottomTrailing) {
                    if star.waiting != nil {
                        Circle().fill(Palette.waitingDot)
                            .frame(width: 11, height: 11)
                            .overlay(Circle().strokeBorder(Palette.surface1, lineWidth: 2))
                            .offset(x: 1, y: 1)
                    }
                }
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    if star.homePinned {
                        Image(systemName: "pin.fill").font(.system(size: 10)).foregroundStyle(Palette.muted)
                            .accessibilityLabel("已固定")
                    }
                    // Unread (others wrote after his read position) is a bolder name, as in a mailbox.
                    Text(star.name)
                        .font(.system(size: 15, weight: star.conversation.unread > 0 ? .bold : .medium))
                        .foregroundStyle(Palette.ink)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if running {
                        Text("ᓚᘏᗢ").font(.system(size: 13)).foregroundStyle(Palette.info)
                            .accessibilityLabel("有猫在干活")
                    }
                    Text(TimeText.ago(star.lastActiveAt, nowMs: nowMs))
                        .font(.system(size: 12))
                        .foregroundStyle(Palette.faint)
                        .monospacedDigit()
                        .lineLimit(1)
                }
                line
                    .font(.system(size: 13))
                    .lineSpacing(2)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.vertical, 9)
        .padding(.horizontal, 14)
        .contentShape(Rectangle())
    }

    private var line: Text {
        let rest = star.note?.text ?? (star.waiting != nil ? waitingLine.map(MarkdownBlock.plainLine) : nil)
        if star.waiting != nil {
            return Text("● ").foregroundColor(Palette.waitingDot)
                + Text("待你处理").foregroundColor(Palette.ink).fontWeight(.medium)
                + Text(rest.map { " · \($0)" } ?? "").foregroundColor(Palette.muted)
        }
        if let rest { return Text(rest).foregroundColor(Palette.muted) }
        let status = star.conversation.status
        let name = star.conversation.cat.map { Text("\($0.name) · ").foregroundColor(Palette.body) } ?? Text("")
        return name + Text(status.displayText).foregroundColor(Palette.statusColor(status.kind))
    }
}

/// The one merged card above the list: how many cats are waiting, what each asks of him (else its
/// first line; three until expanded), "全部先不看" and "还有 N 件"; at the bottom, when some were left a
/// week or more, one row 「N 件放了一周以上 ›」 that opens their list, and when some ask nothing of him,
/// one row 「猫说不用你做的 · N ›」 that opens theirs. Only those rows when nothing else waits.
struct WaitingCard: View {
    let items: [WaitingItem]
    let cats: Int
    let nowMs: EpochMs
    @Binding var expanded: Bool
    /// How many items were left a week or more.
    var stale = 0
    var onPick: (WaitingItem) -> Void
    var onSnoozeAll: () -> Void
    var onOpenStale: () -> Void = {}
    /// How many @s ask nothing of him.
    var quiet = 0
    var onOpenQuiet: () -> Void = {}

    private static let folded = 3

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !items.isEmpty { waiting }
            if stale > 0 {
                if !items.isEmpty { Rectangle().fill(Palette.hairline).frame(height: 1).padding(.top, 8) }
                footRow(Text("\(stale) 件放了一周以上"), first: items.isEmpty, action: onOpenStale)
                    .accessibilityIdentifier("staleRow")
            }
            if quiet > 0 {
                if !items.isEmpty || stale > 0 { Rectangle().fill(Palette.hairline).frame(height: 1).padding(.top, 8) }
                footRow(Text("猫说不用你做的 · \(quiet)"), first: items.isEmpty && stale == 0, action: onOpenQuiet)
                    .accessibilityIdentifier("quietRow")
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(Palette.hairline))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("waitingCard")
    }

    @ViewBuilder private var waiting: some View {
        Text("\(cats) 只猫在等你")
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(Palette.ink)
            .padding(.bottom, 4)
        ForEach(Array(shown.enumerated()), id: \.element.id) { index, item in
            if index > 0 { Rectangle().fill(Palette.surface3).frame(height: 1) }
            Button { onPick(item) } label: { row(item) }
                .buttonStyle(.plain)
                .accessibilityIdentifier("waiting-\(item.id)")
                .accessibilityHint("偷看原话")
        }
        HStack {
            Button("全部先不看", action: onSnoozeAll)
                .accessibilityIdentifier("snoozeAll")
            Spacer()
            if items.count > Self.folded {
                Button(expanded ? LocalizedStringKey("收起 ⌃") : LocalizedStringKey("还有 \(items.count - Self.folded) 件 ⌄")) {
                    withAnimation(.easeOut(duration: 0.2)) { expanded.toggle() }
                }
                .accessibilityIdentifier("waitingMore")
            }
        }
        .font(.system(size: 13))
        .foregroundStyle(Palette.faint)
        .buttonStyle(.plain)
        .padding(.top, 6)
    }

    private var shown: [WaitingItem] { expanded ? items : Array(items.prefix(Self.folded)) }

    /// A row at the card's foot that opens a list.
    private func footRow(_ label: Text, first: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 6) {
                label
                Spacer()
                Image(systemName: "chevron.right").font(.system(size: 12, weight: .semibold))
            }
            .font(.system(size: 13))
            .foregroundStyle(Palette.muted)
            .padding(.top, first ? 0 : 8)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func row(_ item: WaitingItem) -> some View {
        HStack(spacing: 7) {
            if let cat = item.cat { AvatarView(cat: cat, size: 18, ring: false) }
            (item.cat.map { Text($0.name) } ?? Text("猫")).font(.system(size: 13, weight: .medium)).foregroundStyle(Palette.ink).lineLimit(1)
                .fixedSize()
            Text(MarkdownBlock.plainLine(item.summary)).font(.system(size: 13)).foregroundStyle(Palette.muted).lineLimit(1)
            Spacer(minLength: 4)
            Text(TimeText.ago(item.at, nowMs: nowMs)).font(.system(size: 12)).foregroundStyle(Palette.faint).lineLimit(1).fixedSize()
        }
        .padding(.vertical, 6)
        .contentShape(Rectangle())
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
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("moreStars")
    }
}
