import CatCafeKit
import SwiftUI

/// Renders one `@you` mention row matching desktop `MailboxV2MentionRow`:
/// cat + thread + ask + context + expandable full words + inline quick-reply + Done / Not now / Ignore / Not for me / Open.
struct TodoMentionRowView: View {
    @Environment(AppModel.self) private var app
    let item: OwnerAttentionItem
    let isExpanded: Bool
    let onToggleExpand: () -> Void
    let onOpenThread: (String, String?) -> Void

    @FocusState private var replyFocused: Bool

    private var todo: TodoStore { app.todo }

    var body: some View {
        let mention = item.mention
        let catName = todo.catDisplayName(item.catId, fallbackCats: app.mentionCats)
        let busy = todo.writingItemIds.contains(item.id)
        let receipt = todo.receiptsByItemId[item.id]

        VStack(alignment: .leading, spacing: 8) {
            Button(action: onToggleExpand) {
                VStack(alignment: .leading, spacing: 5) {
                    HStack(spacing: 6) {
                        if !catName.isEmpty {
                            Text(catName)
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(Palette.catNameColor(item.catId))
                        }
                        if let title = item.threadTitle, !title.isEmpty {
                            Text(title)
                                .font(.system(size: 12.5))
                                .foregroundStyle(Palette.muted)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 4)
                        if let at = item.at {
                            Text(TimeText.short(at))
                                .font(.system(size: 11.5))
                                .foregroundStyle(Palette.faint)
                        }
                    }

                    Text(item.ask ?? mention?.content ?? "")
                        .font(.system(size: 14.5, weight: .medium))
                        .foregroundStyle(Palette.ink)
                        .lineLimit(isExpanded ? nil : 2)
                        .multilineTextAlignment(.leading)

                    if let openCount = mention?.thread?.open, openCount > 1 {
                        Text(todo.t("mailboxV2Copy.moreInThread", args: [.int(openCount - 1)]))
                            .font(.system(size: 11.5))
                            .foregroundStyle(Palette.faint)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("todoMentionToggle-\(item.id)")

            if isExpanded, let mention {
                if let ctx = mention.context, !ctx.isEmpty {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 4) {
                            Text(todo.t("mailboxV2Copy.contextTitle"))
                                .font(.system(size: 11.5, weight: .semibold))
                                .foregroundStyle(Palette.muted)
                            Text("· \(todo.t("mailboxV2Copy.contextAttribution"))")
                                .font(.system(size: 11))
                                .foregroundStyle(Palette.faint)
                        }
                        Text(ctx)
                            .font(.system(size: 13))
                            .foregroundStyle(Palette.body)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }

                VStack(alignment: .leading, spacing: 4) {
                    Text(todo.t("mailboxV2Copy.originalMessageHeader", args: [.string(catName.isEmpty ? "Cat" : catName)]))
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(Palette.faint)
                    MarkdownView(text: mention.content, fontSize: 13.5, fill: true)
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Palette.surface1, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(Palette.hairline, lineWidth: 1)
                )

                // Quick inline reply directly into the mention's conversation (draft & editing retained in TodoStore).
                if let threadId = item.threadId,
                   !threadId.isEmpty,
                   !todo.decidedItemIds.contains(item.id),
                   receipt?.isUnconfirmed != true {
                    let replyText = todo.mentionDrafts[item.id] ?? ""
                    let replyBinding = Binding<String>(
                        get: { todo.mentionDrafts[item.id] ?? "" },
                        set: { next in
                            guard !todo.writingItemIds.contains(item.id) else { return }
                            todo.setMentionDraft(item.id, text: next)
                            let hasText = !next.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            todo.setEditing(item.id, editing: replyFocused || hasText)
                        }
                    )
                    HStack(spacing: 8) {
                        TextField(todo.t("mailboxV2Copy.replyPlaceholder"), text: replyBinding, axis: .vertical)
                            .font(.system(size: 13.5))
                            .lineLimit(1...4)
                            .focused($replyFocused)
                            .disabled(busy)
                            .onChange(of: replyFocused) { _, focused in
                                guard !todo.writingItemIds.contains(item.id) else { return }
                                let hasText = !(todo.mentionDrafts[item.id] ?? "")
                                    .trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                todo.setEditing(item.id, editing: focused || hasText)
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 7)
                            .background(Palette.surface1, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .strokeBorder(Palette.hairline, lineWidth: 1)
                            )
                            .accessibilityIdentifier("todoMentionReplyInput-\(item.id)")

                        let trimmed = replyText.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !trimmed.isEmpty {
                            Button {
                                Task {
                                    let ok = await todo.sendMentionReply(
                                        for: item,
                                        conversationStore: app.store(for: threadId),
                                        client: app.client
                                    )
                                    if ok {
                                        replyFocused = false
                                    }
                                }
                            } label: {
                                Text(busy ? todo.t("mailboxV2Copy.sending") : todo.t("mailboxV2Copy.reply"))
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(Color.white)
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 8)
                                    .background(Palette.primary, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            }
                            .buttonStyle(.plain)
                            .disabled(busy)
                            .accessibilityIdentifier("todoMentionReplySend-\(item.id)")
                        }
                    }
                }
            }

            if let openNotice = todo.noticesByItemId[item.id], !openNotice.isEmpty {
                Text(openNotice)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(Palette.warningText)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("todoMentionNotice-\(item.id)")
            }

            if let receipt {
                HStack(spacing: 8) {
                    Text(receipt.text)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(receipt.isError ? Palette.criticalText : Palette.successText)
                        .accessibilityIdentifier("todoMentionReceipt-\(item.id)")
                    if receipt.isUnconfirmed {
                        Spacer(minLength: 4)
                        Button {
                            Task { await todo.rereadItem(item.id, client: app.client) }
                        } label: {
                            Text(todo.t("mailboxV2Copy.reread"))
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(Palette.primary)
                                .opacity(todo.rereadingItemIds.contains(item.id) ? 0.45 : 1)
                        }
                        .buttonStyle(.plain)
                        .disabled(todo.rereadingItemIds.contains(item.id))
                        .accessibilityIdentifier("todoReread-\(item.id)")
                    }
                }
            }
            if !todo.decidedItemIds.contains(item.id) && receipt?.isUnconfirmed != true {
                TodoChipFlowLayout(spacing: 6, rowSpacing: 6) {
                    actionChip(todo.t("mailboxV2Copy.markDone"), emphasized: true, disabled: busy) {
                        Task { await todo.performAttentionAction("mark_done", items: [item], client: app.client) }
                    }
                    .accessibilityIdentifier("todoMentionDone-\(item.id)")
                    actionChip(todo.t("mailboxV2Copy.notNow"), disabled: busy) {
                        Task { await todo.performAttentionAction("not_now", items: [item], client: app.client) }
                    }
                    actionChip(todo.t("mailboxV2Copy.ignore"), disabled: busy) {
                        Task { await todo.performAttentionAction("ignore", items: [item], client: app.client) }
                    }
                    .accessibilityIdentifier("todoMentionIgnore-\(item.id)")
                    actionChip(todo.t("mailboxV2Copy.notForMe"), disabled: busy) {
                        Task { await todo.performAttentionAction("set_verdict", items: [item], needsOwner: false, client: app.client) }
                    }
                    if let threadId = item.threadId, !threadId.isEmpty {
                        actionChip(todo.t("mailboxV2Copy.openInPlace"), disabled: false) {
                            onOpenThread(threadId, mention?.messageId)
                        }
                    }
                }
            }
        }
        .padding(12)
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(Palette.hairline, lineWidth: 1)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("todoMention-\(item.id)")
    }

    private func actionChip(_ label: String, emphasized: Bool = false, disabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label)
                .font(.system(size: 12, weight: emphasized ? .semibold : .medium))
                .foregroundStyle(emphasized ? Palette.primary : Palette.body)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(emphasized ? Palette.primarySoft : Palette.surface2, in: Capsule())
                .opacity(disabled ? 0.45 : 1)
        }
        .buttonStyle(.plain)
        .disabled(disabled)
    }
}

/// Renders one host Draft row matching desktop `MailboxV2DraftRow`:
/// preview + length + attachments/whisper tags + expand to read whole text + Continue / Discard.
struct TodoDraftRowView: View {
    @Environment(AppModel.self) private var app
    let item: OwnerAttentionItem
    let isExpanded: Bool
    let onToggleExpand: () -> Void
    let onOpenThread: (String, String?) -> Void

    private var todo: TodoStore { app.todo }

    var body: some View {
        let draft = item.draft
        let threadId = item.threadId ?? ""
        let fullState = todo.draftFullText[threadId] ?? .idle
        let busy = todo.writingItemIds.contains(item.id)
        let receipt = todo.receiptsByItemId[item.id]

        VStack(alignment: .leading, spacing: 8) {
            Button {
                onToggleExpand()
                if !isExpanded, !threadId.isEmpty {
                    Task { await todo.loadDraftFullText(threadId: threadId, client: app.client) }
                }
            } label: {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(item.threadTitle ?? threadId)
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(Palette.ink)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        if let updatedAt = draft?.updatedAt {
                            Text(TimeText.short(updatedAt))
                                .font(.system(size: 11.5))
                                .foregroundStyle(Palette.faint)
                        }
                    }
                    if let preview = draft?.preview, !preview.isEmpty {
                        Text(preview)
                            .font(.system(size: 13.5))
                            .foregroundStyle(Palette.body)
                            .lineLimit(isExpanded ? nil : 2)
                            .multilineTextAlignment(.leading)
                    }
                    HStack(spacing: 8) {
                        if let length = draft?.length, length > 0 {
                            Text(todo.t("mailboxV2Copy.originalCharCount", args: [.int(length)]))
                                .font(.system(size: 11.5))
                                .foregroundStyle(Palette.faint)
                        }
                        if draft?.hasAttachments == true {
                            Text(todo.t("mailboxV2Copy.draftAttachments"))
                                .font(.system(size: 11.5))
                                .foregroundStyle(Palette.infoText)
                        }
                        if draft?.isPrivate == true {
                            Text(todo.t("mailboxV2Copy.draftWhisper"))
                                .font(.system(size: 11.5))
                                .foregroundStyle(Palette.warningText)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("todoDraftToggle-\(item.id)")

            if isExpanded {
                VStack(alignment: .leading, spacing: 4) {
                    Text(todo.t("mailboxV2Copy.draftWholeHeader"))
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(Palette.faint)
                    switch fullState {
                    case .idle, .loading:
                        Text(todo.t("mailboxV2Copy.draftReading"))
                            .font(.system(size: 12.5))
                            .foregroundStyle(Palette.muted)
                    case .loaded(let full):
                        Text(full)
                            .font(.system(size: 13.5))
                            .foregroundStyle(Palette.ink)
                            .fixedSize(horizontal: false, vertical: true)
                    case .gone:
                        Text(todo.t("mailboxV2Copy.draftGone"))
                            .font(.system(size: 12.5))
                            .foregroundStyle(Palette.muted)
                    case .failed:
                        Text(todo.t("mailboxV2Copy.draftUnreadable"))
                            .font(.system(size: 12.5))
                            .foregroundStyle(Palette.warningText)
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            if let receipt {
                HStack(spacing: 8) {
                    Text(receipt.text)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(receipt.isError ? Palette.criticalText : Palette.successText)
                    if receipt.isUnconfirmed {
                        Spacer(minLength: 4)
                        Button {
                            Task { await todo.rereadItem(item.id, client: app.client) }
                        } label: {
                            Text(todo.t("mailboxV2Copy.reread"))
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(Palette.primary)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            if !todo.decidedItemIds.contains(item.id) && receipt?.isUnconfirmed != true {
                HStack(spacing: 8) {
                    if !threadId.isEmpty {
                        Button {
                            onOpenThread(threadId, nil)
                        } label: {
                            Text(todo.t("mailboxV2Copy.draftContinue"))
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(Palette.primary)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(Palette.primarySoft, in: Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                    Button {
                        Task { await todo.performAttentionAction("discard_draft", items: [item], client: app.client) }
                    } label: {
                        Text(todo.t("mailboxV2Copy.draftClear"))
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(Palette.body)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(Palette.surface2, in: Capsule())
                            .opacity(busy ? 0.45 : 1)
                    }
                    .buttonStyle(.plain)
                    .disabled(busy)
                }
            }
        }
        .padding(12)
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(Palette.hairline, lineWidth: 1)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("todoDraft-\(item.id)")
    }
}

/// Renders one system reminder (`MailboxV2RemindersGroup`).
struct TodoReminderRowView: View {
    @Environment(AppModel.self) private var app
    let item: OwnerAttentionItem
    let onOpenThread: (String, String?) -> Void

    private var todo: TodoStore { app.todo }

    var body: some View {
        let reminder = item.reminder
        let catKey = "mailboxV2Copy.reminderCategories.\(reminder?.category ?? "")"
        let categoryLabel = todo.copyStore.hasKey(catKey) ? todo.t(catKey) : (reminder?.category ?? "")

        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                if !categoryLabel.isEmpty {
                    Text(categoryLabel)
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(Palette.infoText)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(Palette.infoSoft, in: Capsule())
                }
                Spacer()
                if let threadId = item.threadId, !threadId.isEmpty {
                    Button {
                        onOpenThread(threadId, nil)
                    } label: {
                        Text(todo.t("mailboxV2Copy.openShort"))
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(Palette.muted)
                    }
                    .buttonStyle(.plain)
                }
            }
            Text(reminder?.title ?? item.ask ?? "")
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(Palette.ink)
            if let detail = reminder?.detail, !detail.isEmpty {
                Text(detail)
                    .font(.system(size: 13))
                    .foregroundStyle(Palette.body)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(Palette.hairline, lineWidth: 1)
        )
    }
}

/// Renders one `quiet` row ("Cat says not needed") with `For me` (`set_verdict(needsOwner: true)`) and `Ignore`.
struct TodoQuietRowView: View {
    @Environment(AppModel.self) private var app
    let item: OwnerAttentionItem
    let onOpenThread: (String, String?) -> Void

    private var todo: TodoStore { app.todo }

    var body: some View {
        let catName = todo.catDisplayName(item.catId, fallbackCats: app.mentionCats)
        let busy = todo.writingItemIds.contains(item.id)
        let receipt = todo.receiptsByItemId[item.id]

        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                if !catName.isEmpty {
                    Text(catName)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(Palette.catNameColor(item.catId))
                }
                if let title = item.threadTitle, !title.isEmpty {
                    Text(title)
                        .font(.system(size: 12))
                        .foregroundStyle(Palette.muted)
                        .lineLimit(1)
                }
                Spacer()
            }
            Text(item.ask ?? item.mention?.content ?? "")
                .font(.system(size: 13.5))
                .foregroundStyle(Palette.body)
                .lineLimit(2)

            if let receipt {
                HStack(spacing: 8) {
                    Text(receipt.text)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(receipt.isError ? Palette.criticalText : Palette.successText)
                    if receipt.isUnconfirmed {
                        Spacer(minLength: 4)
                        Button {
                            Task { await todo.rereadItem(item.id, client: app.client) }
                        } label: {
                            Text(todo.t("mailboxV2Copy.reread"))
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(Palette.primary)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            if !todo.decidedItemIds.contains(item.id) && receipt?.isUnconfirmed != true {
                HStack(spacing: 8) {
                    Button {
                        Task { await todo.performAttentionAction("set_verdict", items: [item], needsOwner: true, client: app.client) }
                    } label: {
                        Text(todo.t("mailboxV2Copy.forMe"))
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(Palette.primary)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(Palette.primarySoft, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(busy)

                    Button {
                        Task { await todo.performAttentionAction("ignore", items: [item], client: app.client) }
                    } label: {
                        Text(todo.t("mailboxV2Copy.ignore"))
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(Palette.muted)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(Palette.surface2, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(busy)

                    if let threadId = item.threadId, !threadId.isEmpty {
                        Button {
                            onOpenThread(threadId, item.mention?.messageId)
                        } label: {
                            Text(todo.t("mailboxV2Copy.openShort"))
                                .font(.system(size: 12))
                                .foregroundStyle(Palette.faint)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(Palette.hairline, lineWidth: 1)
        )
    }
}

/// Simple wrapping row layout for compact mobile action chips without nested horizontal scroll views.
struct TodoChipFlowLayout: Layout {
    var spacing: CGFloat = 6
    var rowSpacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .greatestFiniteMagnitude
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        var maxRowWidth: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > 0 && x + size.width > maxWidth {
                maxRowWidth = max(maxRowWidth, x - spacing)
                x = 0
                y += rowHeight + rowSpacing
                rowHeight = 0
            }
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
        maxRowWidth = max(maxRowWidth, max(0, x - spacing))
        return CGSize(width: proposal.width ?? maxRowWidth, height: y + rowHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        var y = bounds.minY
        var rowHeight: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > bounds.minX && x + size.width > bounds.maxX {
                x = bounds.minX
                y += rowHeight + rowSpacing
                rowHeight = 0
            }
            subview.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
    }
}
