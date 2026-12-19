import CatCafeKit
import SwiftUI

/// Full mobile To-do sheet matching desktop `MailboxV2Panel`:
/// - Same title, tabs (`Needs me` with authoritative host badge count, `Handled`), 7 first-layer groups in exact order,
///   Kind filter, Clear expired, grouped Rounds, version-matched native cards, read-only fallback cards,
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
                } else if todo.snapshot != nil {
                    let decisions = todo.visibleItems(in: .decisions)
                    let other = todo.visibleItems(in: .other)
                    let mentions = todo.visibleItems(in: .mentions)
                    let stale = todo.visibleItems(in: .staleMentions)
                    let drafts = todo.visibleItems(in: .drafts)
                    let reminders = todo.visibleItems(in: .reminders)
                    let quiet = todo.visibleItems(in: .quiet)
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
                let waiting = stale.filter { todo.receiptsByItemId[$0.id] == nil && !todo.decidedItemIds.contains($0.id) }
                let unconfirmed = stale.filter { todo.receiptsByItemId[$0.id]?.isUnconfirmed == true }
                let waitingBusy = waiting.contains { todo.writingItemIds.contains($0.id) }
                let rereadingAny = unconfirmed.contains { todo.rereadingItemIds.contains($0.id) }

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
                                if !waiting.isEmpty {
                                    Text(todo.t("mailboxV2Copy.staleCount", args: [.int(waiting.count)]))
                                        .font(.system(size: 12))
                                        .foregroundStyle(Palette.faint)
                                }
                            }
                        }
                        .buttonStyle(.plain)
                        Spacer()
                        if !waiting.isEmpty {
                            Button {
                                Task { await todo.performAttentionAction("ignore", items: waiting, client: app.client) }
                            } label: {
                                Text(todo.t("mailboxV2Copy.ignoreAll"))
                                    .font(.system(size: 12, weight: .medium))
                                    .foregroundStyle(Palette.muted)
                                    .opacity(waitingBusy ? 0.45 : 1)
                            }
                            .buttonStyle(.plain)
                            .disabled(waitingBusy)
                            .accessibilityIdentifier("todoStaleIgnoreAll")
                        } else if !unconfirmed.isEmpty {
                            Button {
                                Task {
                                    for item in unconfirmed {
                                        await todo.rereadItem(item.id, client: app.client)
                                    }
                                }
                            } label: {
                                Text(todo.t("mailboxV2Copy.reread"))
                                    .font(.system(size: 12, weight: .medium))
                                    .foregroundStyle(Palette.primary)
                                    .opacity(rereadingAny ? 0.45 : 1)
                            }
                            .buttonStyle(.plain)
                            .disabled(rereadingAny)
                            .accessibilityIdentifier("todoStaleRereadAll")
                        }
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
        let activeEmpty = historyTab == .history
            ? (todo.historyItems.isEmpty && todo.handledMentions.isEmpty)
            : todo.ignoredItems.isEmpty

        return VStack(spacing: 0) {
            HStack(spacing: 6) {
                historySubTab(.history, title: todo.t("mailboxV2Copy.handledFooter"))
                    .accessibilityIdentifier("todoHistoryTabHandled")
                historySubTab(.ignored, title: todo.t("mailboxV2Copy.mentionHandled.ignored"))
                    .accessibilityIdentifier("todoHistoryTabIgnored")
                Spacer()
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(Palette.surface1)

            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if let actionErr = todo.historyActionError {
                    Text(actionErr)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(Palette.criticalText)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Palette.criticalSoft, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }

                if todo.historyLoading && activeEmpty {
                    ProgressView().frame(maxWidth: .infinity).padding(.top, 48)
                } else if historyTab == .history && todo.historyPreparing && todo.handledMentions.isEmpty {
                    Text(todo.t("mailboxV2Copy.rereading"))
                        .font(.system(size: 13.5))
                        .foregroundStyle(Palette.muted)
                        .frame(maxWidth: .infinity)
                        .padding(.top, 40)
                } else if let err = todo.historyError, activeEmpty {
                    RetryNote(text: err) {
                        Task { await todo.loadHandledHistory(client: app.client, showIgnored: historyTab == .ignored) }
                    }
                } else if historyTab == .history {
                    if todo.historyItems.isEmpty && todo.handledMentions.isEmpty {
                        Text(todo.t("handledHistoryCopy.empty"))
                            .font(.system(size: 14))
                            .foregroundStyle(Palette.muted)
                            .frame(maxWidth: .infinity)
                            .padding(.top, 48)
                    } else {
                        if !todo.historyItems.isEmpty {
                            groupHeader(todo.t("handledHistoryCopy.decisions"), count: todo.historyItems.count)
                            ForEach(todo.historyItems) { settled in
                                settledRow(settled)
                            }
                            if todo.historyPage?.page.hasMore == true {
                                let remaining = max(1, (todo.historyPage?.count ?? todo.historyItems.count) - todo.historyItems.count)
                                Button {
                                    Task { await todo.loadMoreSettledApprovals(client: app.client) }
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
                                .accessibilityIdentifier("todoHistorySettledLoadMore")
                            }
                        }

                        if !todo.handledMentions.isEmpty {
                            groupHeader(todo.t("handledHistoryCopy.mentions"), count: todo.handledMentions.count)
                            ForEach(Array(todo.handledMentions.enumerated()), id: \.offset) { idx, raw in
                                handledAttentionRow(raw, ignored: false, index: idx)
                            }
                            if todo.handledMentionsHasMore {
                                Button {
                                    Task { await todo.loadMoreHandledMentions(client: app.client) }
                                } label: {
                                    Text(todo.handledMentionsLoadingMore
                                         ? todo.t("handledHistoryCopy.readingMore")
                                         : todo.t("handledHistoryCopy.readMore"))
                                        .font(.system(size: 13.5, weight: .medium))
                                        .foregroundStyle(Palette.primary)
                                        .frame(maxWidth: .infinity)
                                        .padding(.vertical, 10)
                                        .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                }
                                .buttonStyle(.plain)
                                .disabled(todo.handledMentionsLoadingMore)
                                .accessibilityIdentifier("todoHistoryMentionsLoadMore")
                            }
                        }
                    }
                } else {
                    if todo.ignoredItems.isEmpty {
                        Text(todo.t("handledHistoryCopy.ignoredEmpty"))
                            .font(.system(size: 14))
                            .foregroundStyle(Palette.muted)
                            .frame(maxWidth: .infinity)
                            .padding(.top, 48)
                    } else {
                        ForEach(Array(todo.ignoredItems.enumerated()), id: \.offset) { idx, raw in
                            handledAttentionRow(raw, ignored: true, index: idx)
                        }
                        if todo.ignoredItemsHasMore {
                            Button {
                                Task { await todo.loadMoreIgnoredItems(client: app.client) }
                            } label: {
                                Text(todo.ignoredItemsLoadingMore
                                     ? todo.t("handledHistoryCopy.readingMore")
                                     : todo.t("handledHistoryCopy.readMore"))
                                    .font(.system(size: 13.5, weight: .medium))
                                    .foregroundStyle(Palette.primary)
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 10)
                                    .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            }
                            .buttonStyle(.plain)
                            .disabled(todo.ignoredItemsLoadingMore)
                            .accessibilityIdentifier("todoHistoryIgnoredLoadMore")
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
        }
        .accessibilityIdentifier("todoHandledScroll")
        }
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

    /// Renders one handled `@` mention or ignored item matching desktop `HandledAttentionRow` + `UserMentionDetails`.
    /// Reads real message text and coordinates from `userMention` (never the generic `"对话中的请求"` summary)
    /// and distinguishes restorable items from non-restorable ones.
    private func handledAttentionRow(_ raw: JSONValue, ignored: Bool, index: Int) -> some View {
        let rowKey = TodoStore.historyRowKey(raw)
        let mention = raw["userMention"]
        let isMention = mention != nil && mention?.isNull != true
        let handledReason = mention?["handledReason"]?.stringValue
        let statusLabel: String = {
            if ignored || handledReason == "ignored" { return todo.t("handledHistoryCopy.ignoredResult") }
            switch handledReason {
            case "replied": return todo.t("handledHistoryCopy.replied")
            case "done": return todo.t("handledHistoryCopy.done")
            case "viewed": return todo.t("handledHistoryCopy.viewed")
            default: return todo.t("handledHistoryCopy.handledJustNow")
            }
        }()
        let kindLabel = isMention ? todo.t("handledHistoryCopy.mentions") : todo.t("handledHistoryCopy.decisions")
        let catId = mention?["catId"]?.stringValue ?? raw["approval"]?["requesterCatId"]?.stringValue
        let catName = todo.catDisplayName(catId, fallbackCats: app.mentionCats)
        let threadTitle = mention?["threadTitle"]?.stringValue ?? raw["threadTitle"]?.stringValue
        let timestamp = mention?["handledAt"]?.int64Value
            ?? mention?["timestamp"]?.int64Value
            ?? raw["approval"]?["createdAt"]?.int64Value

        let bodyText: String = {
            if let content = mention?["content"]?.stringValue, !content.isEmpty {
                return content
            }
            if let approvalSummary = raw["approval"]?["summary"]?.stringValue, !approvalSummary.isEmpty {
                return approvalSummary
            }
            return raw["summary"]?.stringValue ?? raw["title"]?.stringValue ?? raw["decisionRef"]?.stringValue ?? ""
        }()

        let openCoords: (threadId: String, messageId: String?)? = {
            if let tid = mention?["threadId"]?.stringValue, !tid.isEmpty {
                return (tid, mention?["messageId"]?.stringValue)
            }
            let nav = raw["approval"]?["navigation"]
            if let tid = nav?["originRef"]?["threadId"]?.stringValue, !tid.isEmpty {
                return (tid, nav?["approvalCardRef"]?["messageId"]?.stringValue)
            }
            if let tid = nav?["approvalCardRef"]?["threadId"]?.stringValue, !tid.isEmpty {
                return (tid, nav?["approvalCardRef"]?["messageId"]?.stringValue)
            }
            if let tid = nav?["legacyThreadId"]?.stringValue ?? raw["threadId"]?.stringValue, !tid.isEmpty {
                return (tid, nil)
            }
            return nil
        }()

        let canRestoreMention = isMention
            && mention?["handled"]?.boolValue == true
            && mention?["expectedRevision"]?.intValue != nil
        let canRestoreDecision = ignored && !isMention && raw["preferenceCoordinate"] != nil && raw["preferenceCoordinate"]?.isNull != true
        let isRestoring = todo.restoringHistoryKeys.contains(rowKey)
        let isRestored = todo.restoredHistoryKeys.contains(rowKey)

        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Circle()
                    .fill(ignored ? Palette.muted : Palette.info)
                    .frame(width: 6, height: 6)
                Text(statusLabel)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(ignored ? Palette.muted : Palette.ink)
                Text(kindLabel)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(Palette.faint)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Palette.surface2, in: Capsule())
                if !catName.isEmpty {
                    Text(catName)
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(Palette.catNameColor(catId))
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                if let timestamp, timestamp > 0 {
                    Text(TimeText.short(timestamp))
                        .font(.system(size: 11.5))
                        .foregroundStyle(Palette.faint)
                }
            }

            if let threadTitle, !threadTitle.isEmpty {
                Text(threadTitle)
                    .font(.system(size: 12))
                    .foregroundStyle(Palette.muted)
                    .lineLimit(1)
            }

            Text(bodyText)
                .font(.system(size: 13.5))
                .foregroundStyle(Palette.ink)
                .fixedSize(horizontal: false, vertical: true)

            HStack(spacing: 10) {
                if let openCoords {
                    Button {
                        openConversation(openCoords.threadId, openCoords.messageId)
                    } label: {
                        Text(todo.t("mailboxV2Copy.openInPlace"))
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(Palette.primary)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("todoHistoryOpen-\(index)")
                }

                if !isRestored && (canRestoreMention || canRestoreDecision) {
                    Button {
                        Task {
                            if canRestoreMention {
                                await todo.restoreHandledMention(raw: raw, client: app.client)
                            } else if canRestoreDecision {
                                await todo.restoreIgnoredDecision(raw: raw, client: app.client)
                            }
                        }
                    } label: {
                        Text(isRestoring
                             ? todo.t("mailboxEntryCopy.mentionRestoring")
                             : todo.t(canRestoreMention ? "mailboxEntryCopy.mentionRestore" : "mailboxEntryCopy.restore"))
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(Palette.body)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(Palette.surface2, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isRestoring)
                    .accessibilityIdentifier("todoHistoryRestore-\(index)")
                }
                Spacer(minLength: 0)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(Palette.hairline, lineWidth: 1)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("todoHistoryRow-\(ignored ? "ignored" : "handled")-\(index)")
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
            if OriginalApprovalProducer(rawValue: pid) != nil { return todo.t("originalApprovalCopy.kind.\(pid)") }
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
