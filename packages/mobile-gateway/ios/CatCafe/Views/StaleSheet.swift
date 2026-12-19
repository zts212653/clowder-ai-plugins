import CatCafeKit
import SwiftUI

/// 「放了一周以上」: what cats left waiting for the owner a week or more. None of it woke a cat. Each
/// item can be dismissed (「忽略」, with a reason or without; still no cat wakes) or asked about
/// (「问问」: back in its conversation with the cat's words quoted in the composer, so the cat wakes
/// only when the owner sends). 「全部忽略」 dismisses the whole list. The list is `home.stale` as
/// shown, so a dismissal on its way is already gone; the sheet closes once nothing is left and no
/// dismissal is on its way. A reason stays with its item until its dismissal went through: when one
/// fails, the item comes back with its reason open again.
struct StaleSheet: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    var onAsk: (WaitingItem) -> Void

    /// The item whose 「忽略」 is open for a reason.
    @State private var reasonFor: String?
    /// What was written per item, kept until its dismissal went through.
    @State private var reasons: [String: String] = [:]
    /// Dismissals on their way: the sheet does not close under them.
    @State private var sending = 0
    @State private var confirmAll = false
    @FocusState private var reasonFocused: Bool

    private var items: [WaitingItem] { app.home?.stale ?? [] }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    Text("这些等了你一周以上，没有再叫醒发起的猫。")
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
            .navigationTitle(app.todo.t("mailboxV2Copy.staleGroupTitle"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("完成") { dismiss() }.accessibilityIdentifier("staleDone")
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(app.todo.t("mailboxV2Copy.ignoreAll")) { confirmAll = true }
                        .disabled(items.isEmpty)
                        .accessibilityIdentifier("staleDismissAll")
                }
            }
            .confirmationDialog("这 \(items.count) 件都忽略？", isPresented: $confirmAll, titleVisibility: .visible) {
                Button(app.todo.t("mailboxV2Copy.ignoreAll"), role: .destructive) {
                    let all = items
                    Task { await send(all, reason: nil) }
                }
                .accessibilityIdentifier("staleDismissAllConfirm")
            } message: {
                Text("不会叫醒任何猫。")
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
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 7) {
                if let cat = item.cat { AvatarView(cat: cat, size: 22, ring: false) }
                (Text(item.cat.map(\.name) ?? String(localized: "猫")).font(.system(size: 13.5, weight: .semibold)).foregroundColor(Palette.ink)
                    + Text(verbatim: " · \(item.conversationName)").font(.system(size: 12.5)).foregroundColor(Palette.faint))
                    .lineLimit(1)
                Spacer(minLength: 4)
                Text("等了 \(daysWaited(item)) 天").font(.system(size: 12)).foregroundStyle(Palette.faint).lineLimit(1).fixedSize()
            }
            if let ask = Peek.askLine(item) {
                // What it asks first, its own words under it in grey, as on the desktop.
                Text(verbatim: ask).font(.system(size: 13.5, weight: .medium)).foregroundStyle(Palette.ink)
                    .accessibilityIdentifier("staleAskLine-\(item.id)")
            }
            Text(MessageText.inline(item.text.isEmpty ? item.line : item.text))
                .font(.system(size: Peek.askLine(item) == nil ? 13.5 : 12.5))
                .foregroundStyle(Peek.askLine(item) == nil ? Palette.body : Palette.faint)
                .lineSpacing(2)
                .lineLimit(4)
            if let cat = item.cat, cat.handle == nil {
                // Said before he asks: the cat that asked cannot be reached now (from home, the same on every device).
                HStack(alignment: .firstTextBaseline, spacing: 5) {
                    Image(systemName: "exclamationmark.circle").accessibilityHidden(true)
                    Text("现在叫不到\(cat.name)：问问会发给这条线平常回话的猫")
                }
                .font(.system(size: 12))
                .foregroundStyle(Palette.warningText)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("staleUnreachable-\(item.id)")
            }
            if reasonFor == item.id { reasonField(item) } else { actions(item) }
        }
        .padding(12)
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.hairline))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("stale-\(item.id)")
    }

    private func actions(_ item: WaitingItem) -> some View {
        HStack(spacing: 8) {
            if item.correctable {
                // The status cat read it wrong: it moves to 「猫说不用你做的」, wakes no cat.
                Button(app.todo.t("mailboxV2Copy.notForMe")) { Task { await notNeeded(item) } }
                    .font(.system(size: 12.5))
                    .foregroundStyle(Palette.faint)
                    .buttonStyle(.plain)
                    .frame(minHeight: 30)
                    .contentShape(Rectangle())
                    .accessibilityIdentifier("staleNotForMe-\(item.id)")
            }
            Spacer()
            Button(app.todo.t("mailboxV2Copy.ignore")) {
                withAnimation(.easeOut(duration: 0.18)) { reasonFor = item.id }
                reasonFocused = true
            }
            .buttonStyle(QuietPill())
            .accessibilityIdentifier("staleDismiss-\(item.id)")
            Button(app.todo.t("mailboxV2Copy.reply")) { onAsk(item) }
                .buttonStyle(PrimaryPill())
                .accessibilityIdentifier("staleAsk-\(item.id)")
        }
    }

    private func reasonField(_ item: WaitingItem) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            TextField("理由（可不写）", text: Binding(get: { reasons[item.id] ?? "" }, set: { reasons[item.id] = $0 }), axis: .vertical)
                .lineLimit(1...3)
                .font(.system(size: 13.5))
                .focused($reasonFocused)
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(Palette.surface1, in: RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Palette.hairline))
                .accessibilityIdentifier("staleReason-\(item.id)")
            HStack(spacing: 8) {
                Spacer()
                Button(app.todo.t("homeConstellationCopy.peek.ignoreCancel")) { withAnimation(.easeOut(duration: 0.18)) { reasonFor = nil } }
                    .buttonStyle(QuietPill())
                    .accessibilityIdentifier("staleReasonCancel-\(item.id)")
                Button(app.todo.t("mailboxV2Copy.ignore")) {
                    reasonFor = nil
                    Task { await send([item], reason: reasons[item.id]) }
                }
                .buttonStyle(PrimaryPill())
                .accessibilityIdentifier("staleConfirm-\(item.id)")
            }
        }
    }

    /// Sends 忽略 and settles the sheet by its outcome: reasons of what went through are dropped; a
    /// single item that failed opens its reason again (it is back on the list as the newest home has it).
    private func send(_ batch: [WaitingItem], reason: String?) async {
        sending += 1
        let ok = await app.dismissStale(batch, reason: reason)
        sending -= 1
        if ok {
            for item in batch { reasons[item.id] = nil }
        } else if batch.count == 1, items.contains(where: { $0.id == batch[0].id }) {
            withAnimation(.easeOut(duration: 0.18)) { reasonFor = batch[0].id }
        }
        if items.isEmpty, sending == 0 { dismiss() }
    }

    private func notNeeded(_ item: WaitingItem) async {
        sending += 1
        _ = await app.correct(item, needsOwner: false)
        sending -= 1
        if items.isEmpty, sending == 0 { dismiss() }
    }

    private func daysWaited(_ item: WaitingItem) -> Int64 {
        max(7, (app.nowMs - item.at) / 86_400_000)
    }
}

/// A small filled button: the action a row leads with.
struct PrimaryPill: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(.white)
            .padding(.horizontal, 14)
            .padding(.vertical, 6)
            .background(configuration.isPressed ? Palette.primaryActive : Palette.primary, in: Capsule())
    }
}

/// A small outlined button beside it.
struct QuietPill: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 13))
            .foregroundStyle(Palette.muted)
            .padding(.horizontal, 14)
            .padding(.vertical, 6)
            .background(configuration.isPressed ? Palette.surface3 : .clear, in: Capsule())
            .overlay(Capsule().strokeBorder(Palette.hairlineStrong))
    }
}
