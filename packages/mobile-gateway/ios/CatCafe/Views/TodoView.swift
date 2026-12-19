import CatCafeKit
import SwiftUI

/// Full mobile To-do sheet matching desktop `MailboxV2Panel`:
/// - Same title, tabs (`Needs me` with authoritative host badge count, `Handled`), 7 first-layer groups in exact order,
///   Kind filter, Clear expired, grouped Rounds, F128/F139/F221 native cards, read-only fallback cards,
///   `@you` + folded week-old asks, Drafts full-text expand, Reminders, Quiet, and Handled/Ignored pagination.
/// - All shared words come from runtime `ShellCopyStore` (zh + en); mobile-only strings come from `MobileOnlyCopy`.
struct TodoPanelSheet: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss

    enum Section: Hashable {
        case needsMe
        case handled
    }

    enum HistoryTab: Hashable {
        case history
        case ignored
    }

    @State private var section: Section = .needsMe
    @State private var historyTab: HistoryTab = .history
    @State private var selectedKind: String? = nil
    @State private var expandedRowId: String? = nil
    @State private var staleExpanded = false
    @State private var quietExpanded = false

    private var todo: TodoStore { app.todo }

    var body: some View {
        VStack(spacing: 0) {
            header
            statusBanners
            Group {
                switch section {
                case .needsMe:
                    needsMeBody
                case .handled:
                    handledBody
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            if let undo = todo.lastUndoBanner, undo.undoId != nil {
                undoBar(undo)
            }
        }
        .background(Palette.surface1.ignoresSafeArea())
        .task {
            await todo.refresh(client: app.client, fresh: false)
        }
        .onChange(of: section) { _, next in
            if next == .handled {
                Task { await todo.loadHandledHistory(client: app.client, showIgnored: historyTab == .ignored) }
            }
        }
        .onChange(of: historyTab) { _, next in
            if section == .handled {
                Task { await todo.loadHandledHistory(client: app.client, showIgnored: next == .ignored) }
            }
        }
        .onDisappear {
            todo.onPanelClose()
        }
    }

    // MARK: - Header

    private var header: some View {
        VStack(spacing: 10) {
            HStack(spacing: 10) {
                Text(todo.t("mailboxV2Copy.title"))
                    .font(.system(size: 20, weight: .semibold))
                    .foregroundStyle(Palette.ink)
                    .accessibilityIdentifier("todoTitle")

                Spacer()

                // Bilingual zh/en language switch (matches desktop shell language).
                Button {
                    todo.language = (todo.language == .zh) ? .en : .zh
                } label: {
                    Text(todo.language == .zh ? "EN" : "中文")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(Palette.body)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(Palette.surface2, in: Capsule())
                        .overlay(Capsule().strokeBorder(Palette.hairline, lineWidth: 1))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(todo.mobileText("mobile.todo.languageSetting"))
                .accessibilityIdentifier("todoLanguageToggle")

                Button {
                    Task {
                        if section == .needsMe {
                            await todo.refresh(client: app.client, fresh: true)
                        } else {
                            await todo.loadHandledHistory(client: app.client, showIgnored: historyTab == .ignored)
                        }
                    }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(Palette.body)
                        .frame(width: 32, height: 32)
                        .background(Palette.surface2, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("todoRefreshButton")

                Button {
                    dismiss()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(Palette.body)
                        .frame(width: 32, height: 32)
                        .background(Palette.surface2, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(todo.t("mailboxV2Copy.close"))
                .accessibilityIdentifier("todoCloseButton")
            }

            // Section switcher: Needs me (with host badge) / Handled.
            HStack(spacing: 6) {
                sectionPill(.needsMe, label: todo.t("mailboxV2Copy.tabNeedsMe"), count: todo.badgeCount, unknownDot: todo.badgeHasUnknownItems, id: "todoTabNeedsMe")
                sectionPill(.handled, label: todo.t("mailboxV2Copy.handledFooter"), count: nil, unknownDot: false, id: "todoTabHandled")
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 14)
        .padding(.bottom, 10)
        .background(Palette.surface1)
        .overlay(alignment: .bottom) {
            Rectangle().fill(Palette.hairline).frame(height: 1)
        }
    }

    private func sectionPill(_ target: Section, label: String, count: Int?, unknownDot: Bool, id: String) -> some View {
        let active = section == target
        return Button {
            withAnimation(.easeOut(duration: 0.16)) { section = target }
        } label: {
            HStack(spacing: 6) {
                Text(label)
                    .font(.system(size: 13.5, weight: active ? .semibold : .medium))
                    .foregroundStyle(active ? Palette.ink : Palette.muted)
                if let count, count > 0 {
                    Text("\(count)")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(Color.white)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(Palette.primary, in: Capsule())
                        .accessibilityIdentifier("todoBadgeCount")
                } else if unknownDot {
                    Circle()
                        .fill(Palette.waitingDot)
                        .frame(width: 7, height: 7)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity)
            .background(active ? Palette.canvas : Palette.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(active ? Palette.hairlineStrong : Color.clear, lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(id)
    }

    // MARK: - Status Banners

    @ViewBuilder
    private var statusBanners: some View {
        if let snap = todo.snapshot, snap.status == "partial" {
            bannerRow(todo.t("mailboxV2Copy.partialBanner"), tone: Palette.warningSoft, fg: Palette.warningText)
        } else if let snap = todo.snapshot, snap.status == "unavailable" {
            bannerRow(todo.t("mailboxV2Copy.unavailableBanner"), tone: Palette.criticalSoft, fg: Palette.criticalText)
        }
        if todo.manifestLacksContractVersions {
            bannerRow(todo.mobileText("mobile.todo.olderHostCopyFallback"), tone: Palette.surface2, fg: Palette.muted)
        }
    }

    private func bannerRow(_ text: String, tone: Color, fg: Color) -> some View {
        Text(text)
            .font(.system(size: 12.5))
            .foregroundStyle(fg)
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(tone)
    }

    // MARK: - Needs Me Tab (7 desktop groups in exact order)

    private var needsMeBody: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                if todo.loading && todo.snapshot == nil {
                    VStack(spacing: 10) {
                        ProgressView()
                        Text(todo.mobileText("mobile.todo.loading"))
                            .font(.system(size: 13.5))
                            .foregroundStyle(Palette.muted)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.top, 64)
                } else if let err = todo.errorMessage, todo.snapshot == nil {
                    RetryNote(text: err) {
                        Task { await todo.refresh(client: app.client, fresh: true) }
                    }
                    .padding(.top, 40)
                } else if let snap = todo.snapshot {
                    let decisions = snap.items(in: .decisions)
                    let other = snap.items(in: .other)
                    let mentions = snap.items(in: .mentions)
                    let stale = snap.items(in: .staleMentions)
                    let drafts = snap.items(in: .drafts)
                    let reminders = snap.items(in: .reminders)
                    let quiet = snap.items(in: .quiet)
                    let allEmpty = decisions.isEmpty && other.isEmpty && mentions.isEmpty && stale.isEmpty && drafts.isEmpty && reminders.isEmpty && quiet.isEmpty

                    if allEmpty {
                        VStack(spacing: 8) {
                            Image(systemName: "checkmark.circle")
                                .font(.system(size: 28, weight: .light))
                                .foregroundStyle(Palette.faint)
                            Text(todo.t("mailboxV2Copy.emptyAll"))
                                .font(.system(size: 15))
                                .foregroundStyle(Palette.muted)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.top, 72)
                        .accessibilityIdentifier("todoEmptyAll")
                    } else {
                        if !decisions.isEmpty {
                            decisionsSection(decisions)
                        }
                        if !other.isEmpty {
                            otherSection(other)
                        }
                        if !mentions.isEmpty || !stale.isEmpty {
                            mentionsSection(mentions: mentions, stale: stale)
                        }
                        if !drafts.isEmpty {
                            draftsSection(drafts)
                        }
                        if !reminders.isEmpty {
                            remindersSection(reminders)
                        }
                        if !quiet.isEmpty {
                            quietSection(quiet)
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
        }
        .refreshable {
            await todo.refresh(client: app.client, fresh: true)
        }
        .accessibilityIdentifier("todoNeedsMeScroll")
    }

    // Group 1: Waiting for your decision (`decisions`)
    private func decisionsSection(_ items: [OwnerAttentionItem]) -> some View {
        let kinds = uniqueKinds(in: items)
        let expired = items.filter { $0.decision?.approval?.isExpired(at: app.nowMs) == true }
        let filtered = selectedKind == nil ? items : items.filter { $0.decision?.decisionKindKey == selectedKind }
        let entries = ApprovalCardContract.decisionEntries(filtered)

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                groupHeader(todo.t("mailboxV2Copy.groups.decisions"), count: items.count)
                Spacer()
                if !expired.isEmpty {
                    Button {
                        Task { await todo.clearExpired(items: expired, client: app.client) }
                    } label: {
                        Text(todo.t("mailboxV2Copy.clearExpired"))
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(Palette.muted)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(Palette.surface2, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("todoClearExpiredButton")
                }
                if kinds.count > 1 {
                    Menu {
                        Button(todo.t("mailboxV2Copy.allKinds")) { selectedKind = nil }
                        ForEach(kinds, id: \.self) { key in
                            let cnt = items.filter { $0.decision?.decisionKindKey == key }.count
                            Button("\(kindLabel(key)) (\(cnt))") { selectedKind = key }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Text(selectedKind.map(kindLabel) ?? todo.t("mailboxV2Copy.allKinds"))
                                .font(.system(size: 12, weight: .medium))
                            Image(systemName: "chevron.down")
                                .font(.system(size: 10, weight: .semibold))
                        }
                        .foregroundStyle(Palette.body)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(Palette.surface2, in: Capsule())
                    }
                    .accessibilityIdentifier("todoKindFilter")
                }
            }

            ForEach(Array(entries.enumerated()), id: \.offset) { _, entry in
                switch entry {
                case .card(let item):
                    TodoDecisionCardView(item: item, onOpenThread: openConversation)
                case .round(let key, let roundItems):
                    TodoRoundCardView(roundKey: key, items: roundItems, onOpenThread: openConversation)
                }
            }
        }
    }

    // Group 2: Other pending (`other`)
    private func otherSection(_ items: [OwnerAttentionItem]) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            groupHeader(todo.t("mailboxV2Copy.groups.other"), count: items.count)
            ForEach(items) { item in
                TodoDecisionCardView(item: item, onOpenThread: openConversation)
            }
        }
    }

    // Group 3 + 4: @you (`mentions`) + folded week-old asks (`stale_mentions`)
    private func mentionsSection(mentions: [OwnerAttentionItem], stale: [OwnerAttentionItem]) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            groupHeader(todo.t("mailboxV2Copy.groups.mentions"), count: mentions.count + stale.count)
            ForEach(mentions) { item in
                TodoMentionRowView(
                    item: item,
                    isExpanded: expandedRowId == item.id,
                    onToggleExpand: { toggleExpand(item.id) },
                    onOpenThread: openConversation
                )
            }

            if !stale.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 8) {
                        Button {
                            withAnimation(.easeOut(duration: 0.16)) { staleExpanded.toggle() }
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: staleExpanded ? "chevron.down" : "chevron.right")
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(Palette.faint)
                                Text(todo.t("mailboxV2Copy.staleGroupTitle"))
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(Palette.muted)
                                Text(todo.t("mailboxV2Copy.staleCount", args: [.int(stale.count)]))
                                    .font(.system(size: 12))
                                    .foregroundStyle(Palette.faint)
                            }
                        }
                        .buttonStyle(.plain)
                        Spacer()
                        Button {
                            Task { await todo.performAttentionAction("ignore", items: stale, client: app.client) }
                        } label: {
                            Text(todo.t("mailboxV2Copy.ignoreAll"))
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(Palette.muted)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.vertical, 4)

                    if staleExpanded {
                        ForEach(stale) { item in
                            TodoMentionRowView(
                                item: item,
                                isExpanded: expandedRowId == item.id,
                                onToggleExpand: { toggleExpand(item.id) },
                                onOpenThread: openConversation
                            )
                        }
                    }
                }
                .padding(10)
                .background(Palette.surface2.opacity(0.65), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
        }
    }

    // Group 5: Drafts (`drafts`)
    private func draftsSection(_ items: [OwnerAttentionItem]) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            groupHeader(todo.t("mailboxV2Copy.groups.drafts"), count: items.count)
            ForEach(items) { item in
                TodoDraftRowView(
                    item: item,
                    isExpanded: expandedRowId == item.id,
                    onToggleExpand: { toggleExpand(item.id) },
                    onOpenThread: openConversation
                )
            }
        }
    }

    // Group 6: Reminders (`reminders`)
    private func remindersSection(_ items: [OwnerAttentionItem]) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            groupHeader(todo.t("mailboxV2Copy.groups.reminders"), count: items.count)
            ForEach(items) { item in
                TodoReminderRowView(item: item, onOpenThread: openConversation)
            }
        }
    }

    // Group 7: Cat says not needed (`quiet`)
    private func quietSection(_ items: [OwnerAttentionItem]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.easeOut(duration: 0.16)) { quietExpanded.toggle() }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: quietExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(Palette.faint)
                    groupHeader(todo.t("mailboxV2Copy.groups.quiet"), count: items.count)
                    Spacer()
                }
            }
            .buttonStyle(.plain)

            if quietExpanded {
                ForEach(items) { item in
                    TodoQuietRowView(item: item, onOpenThread: openConversation)
                }
            }
        }
    }

    // MARK: - Handled / Ignored Tab

    private var handledBody: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 6) {
                    historySubTab(.history, title: todo.t("mailboxV2Copy.handledFooter"))
                    historySubTab(.ignored, title: todo.t("mailboxV2Copy.mentionHandled.ignored"))
                }

                if todo.historyLoading && todo.historyItems.isEmpty {
                    ProgressView().frame(maxWidth: .infinity).padding(.top, 48)
                } else if todo.historyPreparing {
                    Text(todo.t("mailboxV2Copy.rereading"))
                        .font(.system(size: 13.5))
                        .foregroundStyle(Palette.muted)
                        .frame(maxWidth: .infinity)
                        .padding(.top, 40)
                } else if let err = todo.historyError, todo.historyItems.isEmpty {
                    RetryNote(text: err) {
                        Task { await todo.loadHandledHistory(client: app.client, showIgnored: historyTab == .ignored) }
                    }
                } else if historyTab == .history {
                    if todo.historyItems.isEmpty && todo.handledMentions.isEmpty {
                        Text(todo.t("approvalHistoryCopy.empty"))
                            .font(.system(size: 14))
                            .foregroundStyle(Palette.muted)
                            .frame(maxWidth: .infinity)
                            .padding(.top, 48)
                    } else {
                        ForEach(todo.historyItems) { settled in
                            settledRow(settled)
                        }
                        if todo.historyPage?.page.hasMore == true {
                            let remaining = max(1, (todo.historyPage?.count ?? todo.historyItems.count) - todo.historyItems.count)
                            Button {
                                Task { await todo.loadMoreHandledHistory(client: app.client) }
                            } label: {
                                Text(todo.historyLoadingMore
                                     ? todo.t("approvalHistoryCopy.loading")
                                     : todo.t("approvalHistoryCopy.more", args: [.int(remaining)]))
                                    .font(.system(size: 13.5, weight: .medium))
                                    .foregroundStyle(Palette.primary)
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 10)
                                    .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            }
                            .buttonStyle(.plain)
                            .disabled(todo.historyLoadingMore)
                        }
                        if !todo.handledMentions.isEmpty {
                            ForEach(Array(todo.handledMentions.enumerated()), id: \.offset) { _, raw in
                                ignoredRow(raw)
                            }
                        }
                    }
                } else {
                    if todo.ignoredItems.isEmpty {
                        Text(todo.t("mailboxV2Copy.emptyAll"))
                            .font(.system(size: 14))
                            .foregroundStyle(Palette.muted)
                            .frame(maxWidth: .infinity)
                            .padding(.top, 48)
                    } else {
                        ForEach(Array(todo.ignoredItems.enumerated()), id: \.offset) { _, raw in
                            ignoredRow(raw)
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
        }
        .accessibilityIdentifier("todoHandledScroll")
    }

    private func historySubTab(_ target: HistoryTab, title: String) -> some View {
        let active = historyTab == target
        return Button {
            historyTab = target
        } label: {
            Text(title)
                .font(.system(size: 12.5, weight: active ? .semibold : .medium))
                .foregroundStyle(active ? Palette.ink : Palette.muted)
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(active ? Palette.canvas : Palette.surface2, in: Capsule())
        }
        .buttonStyle(.plain)
    }

    private func settledRow(_ item: SettledApprovalHubItem) -> some View {
        let resKey: String = {
            if let closed = item.closedReason {
                return "approvalResultLineCopy.closedReasons.\(closed)"
            }
            return "approvalResultLineCopy.resolutions.\(item.resolution)"
        }()
        return VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                Text(item.sourceFeatureId)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(Palette.muted)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Palette.surface2, in: Capsule())
                Text(todo.t(resKey))
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(item.resolution == "accepted" ? Palette.successText : Palette.muted)
                Spacer()
                Text(TimeText.short(item.decidedAt))
                    .font(.system(size: 11.5))
                    .foregroundStyle(Palette.faint)
            }
            Text(item.summary)
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(Palette.ink)
            if let threadId = item.navigation?.threadId {
                Button {
                    openConversation(threadId, item.navigation?.approvalCardRef?.messageId)
                } label: {
                    Text(todo.t("mailboxV2Copy.openInPlace"))
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(Palette.primary)
                }
                .buttonStyle(.plain)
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

    private func ignoredRow(_ raw: JSONValue) -> some View {
        let title = raw["summary"]?.stringValue
            ?? raw["approval"]?["summary"]?.stringValue
            ?? raw["mention"]?["content"]?.stringValue
            ?? raw["title"]?.stringValue
            ?? raw["id"]?.stringValue
            ?? ""
        return VStack(alignment: .leading, spacing: 4) {
            Text(title)
                .font(.system(size: 13.5))
                .foregroundStyle(Palette.body)
                .lineLimit(3)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(Palette.hairline, lineWidth: 1)
        )
    }

    // MARK: - Helpers

    private func undoBar(_ receipt: TodoTransientReceipt) -> some View {
        HStack(spacing: 12) {
            Text(receipt.text)
                .font(.system(size: 13.5, weight: .medium))
                .foregroundStyle(Color.white)
            Spacer()
            Button {
                Task { await todo.undoLastAction(client: app.client) }
            } label: {
                Text(todo.t("mailboxV2Copy.undo"))
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(Palette.amberSoft)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("todoUndoButton")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background(Palette.ink)
    }

    private func groupHeader(_ title: String, count: Int) -> some View {
        HStack(spacing: 6) {
            Text(title)
                .font(Fonts.section)
                .foregroundStyle(Palette.muted)
            Text("\(count)")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(Palette.faint)
        }
    }

    private func toggleExpand(_ id: String) {
        withAnimation(.easeOut(duration: 0.16)) {
            expandedRowId = (expandedRowId == id) ? nil : id
        }
    }

    private func openConversation(_ threadId: String, _ focusMessageId: String?) {
        dismiss()
        app.open(conversationId: threadId, title: app.knownConversation(threadId)?.title ?? "", focusMessageId: focusMessageId)
    }

    private func uniqueKinds(in items: [OwnerAttentionItem]) -> [String] {
        var seen = Set<String>()
        var out: [String] = []
        for item in items {
            let key = item.decision?.decisionKindKey ?? "other"
            if !seen.contains(key) {
                seen.insert(key)
                out.append(key)
            }
        }
        return out
    }

    private func kindLabel(_ key: String) -> String {
        if key.hasPrefix("approval:") {
            let pid = String(key.dropFirst("approval:".count))
            if let entry = todo.manifest.first(where: { $0.id == pid }) {
                let lbl = todo.language == .en ? (entry.badgeLabel ?? entry.label) : (entry.label ?? entry.badgeLabel)
                if let lbl, !lbl.isEmpty { return lbl }
            }
            return pid
        }
        let copyKey = "mailboxV2Copy.nonApprovalKinds.\(key)"
        return todo.copyStore.hasKey(copyKey) ? todo.t(copyKey) : key
    }
}
