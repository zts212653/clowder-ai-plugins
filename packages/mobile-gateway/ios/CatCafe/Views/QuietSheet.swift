import CatCafeKit
import SwiftUI

/// 「猫说不用你做的」: the @s the host's status cat read as asking nothing of him (a report, a sample,
/// "无需操作"), oldest first, each with its words and the reason, or 「你已改为不用你做」 where he said
/// so. None of them is on the waiting card, a peek card or a star's ring. 「要我做」 moves one back to
/// waiting, and his word stands over any later reading; 「忽略」 closes it for good. Neither wakes a cat.
/// The list is `home.quiet` as shown, so a move on its way is already there; the sheet closes once
/// nothing is left and nothing is on its way.
struct QuietSheet: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    /// Items whose words show in full.
    @State private var expanded: Set<String> = []
    /// Moves and dismissals on their way: the sheet does not close under them.
    @State private var sending = 0

    private var items: [WaitingItem] { app.home?.quiet ?? [] }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    Text("小猫读过，这些没有要你做的事。判错了点「要我做」。")
                        .font(.system(size: 13))
                        .foregroundStyle(Palette.muted)
                        .padding(.horizontal, 2)
                    ForEach(items) { item in row(item) }
                }
                .padding(.horizontal, 14)
                .padding(.top, 6)
                .padding(.bottom, 30)
            }
            .background(Palette.surface1)
            .navigationTitle("猫说不用你做的")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("完成") { dismiss() }.accessibilityIdentifier("quietDone")
                }
            }
            .toast(Bindable(app).toast)
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationBackground(Palette.surface1)
        .onChange(of: items.isEmpty) { _, empty in
            if empty, sending == 0 { dismiss() }
        }
    }

    private func row(_ item: WaitingItem) -> some View {
        let words = item.text.isEmpty ? item.line : item.text
        let open = expanded.contains(item.id)
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 7) {
                if let cat = item.cat { AvatarView(cat: cat, size: 22, ring: false) }
                (Text(item.cat.map(\.name) ?? String(localized: "猫")).font(.system(size: 13.5, weight: .semibold)).foregroundColor(Palette.ink)
                    + Text(verbatim: " · \(item.conversationName)").font(.system(size: 12.5)).foregroundColor(Palette.faint))
                    .lineLimit(1)
                Spacer(minLength: 4)
                Text(TimeText.ago(item.at, nowMs: app.nowMs)).font(.system(size: 12)).foregroundStyle(Palette.faint).lineLimit(1).fixedSize()
            }
            Text(MessageText.inline(words))
                .font(.system(size: 13.5))
                .foregroundStyle(Palette.body)
                .lineSpacing(2)
                .lineLimit(open ? nil : 4)
            if Self.long(words) {
                Button(open ? LocalizedStringKey("收起") : LocalizedStringKey("展开原话")) {
                    withAnimation(.easeOut(duration: 0.18)) {
                        if open { expanded.remove(item.id) } else { expanded.insert(item.id) }
                    }
                }
                .font(.system(size: 12))
                .foregroundStyle(Palette.faint)
                .buttonStyle(.plain)
                .accessibilityIdentifier("quietMore-\(item.id)")
            }
            reason(item)
            HStack(spacing: 8) {
                Spacer()
                Button("忽略") { Task { await send { await app.dismissStale([item]) } } }
                    .buttonStyle(QuietPill())
                    .accessibilityIdentifier("quietDismiss-\(item.id)")
                Button("要我做") { Task { await send { await app.correct(item, needsOwner: true) } } }
                    .buttonStyle(PrimaryPill())
                    .accessibilityIdentifier("quietNeedsMe-\(item.id)")
            }
        }
        .padding(12)
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.hairline))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("quiet-\(item.id)")
    }

    /// Why it is here: his own word, or the status cat's reason when it gave one.
    @ViewBuilder private func reason(_ item: WaitingItem) -> some View {
        if item.judgement?.byOwner == true {
            Text("你已改为不用你做").font(.system(size: 12)).foregroundStyle(Palette.faint)
                .accessibilityIdentifier("quietReason-\(item.id)")
        } else if let reason = item.judgement?.reason.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty {
            (Text("判断理由 · ").fontWeight(.medium) + Text(verbatim: reason))
                .font(.system(size: 12))
                .foregroundStyle(Palette.faint)
                .lineLimit(3)
                .accessibilityIdentifier("quietReason-\(item.id)")
        }
    }

    /// One move or dismissal; the sheet closes after the last one once nothing is left.
    private func send(_ write: () async -> Bool) async {
        sending += 1
        _ = await write()
        sending -= 1
        if items.isEmpty, sending == 0 { dismiss() }
    }

    /// Words that four lines may not hold.
    private static func long(_ words: String) -> Bool {
        words.count > 90 || words.components(separatedBy: .newlines).count > 4
    }
}
