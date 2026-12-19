import CatCafeKit
import Foundation
import Observation

enum TodoDraftFullTextState: Equatable {
    case idle
    case loading
    case loaded(String)
    case gone
    case failed
}

/// Truthful outcome of delivering a To-do `@you` inline reply through the conversation outbox and gateway.
enum TodoMentionDeliveryOutcome: Equatable {
    /// Gateway returned 202 (`accepted` or `delivered`) or the message is already confirmed in the timeline.
    case admitted
    /// Host receipt says the message was withdrawn/deleted elsewhere after admission.
    case removed
    /// Host receipt says the queue withdrew the message before any cat received it (not sent).
    case canceled(String)
    /// Gateway definitively refused admission before sending (e.g. 409 `target_unavailable` / `recipients_changed`).
    case refused(String)
    /// Outcome is unknown (network drop, 5xx, 409 `send_unsettled`); kept in outbox with same `clientId`.
    case unsettled(String)
    /// Local outbox persistence failed before touching the wire; nothing was sent.
    case localSaveFailed(String)
}

@MainActor
protocol TodoMentionReplySender: AnyObject {
    func hasTransmittedPending(clientId rawClientId: String) -> Bool
    func sendTodoMentionReply(
        _ text: String,
        replyTo: String?,
        mentions: [String]?,
        clientId: String
    ) async -> TodoMentionDeliveryOutcome
}

struct TodoTransientReceipt: Equatable {
    let text: String
    let isError: Bool
    let isUnconfirmed: Bool
    /// Non-nil when this receipt came from a mailbox-owned action (`mark_done`, `ignore`, `not_now`, ...),
    /// nil for producer approval card writes (mirrors desktop `HostAttentionOutcome.unconfirmed.action`).
    let mailboxAction: String?
    let undoId: String?
    let undoAction: String?
    let targets: [OwnerAttentionActionTarget]

    init(
        text: String,
        isError: Bool,
        isUnconfirmed: Bool = false,
        mailboxAction: String? = nil,
        undoId: String? = nil,
        undoAction: String? = nil,
        targets: [OwnerAttentionActionTarget] = []
    ) {
        self.text = text
        self.isError = isError
        self.isUnconfirmed = isUnconfirmed
        self.mailboxAction = mailboxAction
        self.undoId = undoId
        self.undoAction = undoAction
        self.targets = targets
    }
}

/// One rejected handoff's edits belong to the exact published revision, across presentations.
@MainActor
@Observable
final class HandoffRejectionDraft: Identifiable {
    let item: OwnerAttentionItem
    var reason = ""
    var detail = ""

    init(item: OwnerAttentionItem) { self.item = item }
    var feedback: JSONValue? { HandoffFeedback.make(reason: reason, detail: detail) }
}

private struct DecisionWriteSeen {
    let lost: Bool
    let status: Int?
}

/// Authoritative mobile To-do state matching desktop `HostAttentionStore` + `MailboxV2Panel`:
/// - Reads lossless `OwnerAttentionSnapshotV1` from `GET /v1/todo` with strict monotonic `snapshotVersion` per owner.
/// - Rebinds outer snapshot `ownerUserId` onto host-projected `decision.approval` at the trusted snapshot boundary.
/// - Reads `ApprovalProducerManifestEntry` from `GET /v1/approval-hub/pending` for runtime `cardContractVersion` gating
///   (failing closed when the manifest read fails or mismatches).
/// - Re-reads original producer records (F128 / F139 / F221) before enabling any write (single, round, or clear-expired).
/// - Confirms every write via host readback (`outcome` / `attempt` / real `settled` resolution); never trusts 2xx alone
///   and never auto-rewrites an unconfirmed attempt.
/// - Fetches runtime desktop copy from `GET /v1/ui/shell-copy` (ETag/304) with bundled fallback & zh/en switching.
@MainActor
@Observable
final class TodoStore {
    let copyStore: ShellCopyStore
    private var runtimeCopyVersion: String?

    var language: ShellLanguage {
        didSet {
            UserDefaults.standard.set(language.rawValue, forKey: Self.languageDefaultsKey)
        }
    }

    private(set) var snapshot: OwnerAttentionSnapshotV1?
    private(set) var manifest: [ApprovalProducerManifestEntry] = []
    private(set) var attentionGroups: [ThreadAttentionGroup] = []
    private(set) var catsMetadata: [HostCatMetadata] = []
    private(set) var loading = false
    private(set) var errorMessage: String?
    private(set) var hostCopyOlderFallback = false

    /// Original producer GET records keyed by `proposalId` (separate from Hub projections).
    private(set) var originalRecords: [String: JSONValue] = [:]
    private(set) var verifiedProposalIds: Set<String> = []
    /// Schedule proposals blocked by 409 `SCHEDULE_TASK_DRIFT`, holding the exact original record snapshot
    /// seen at drift time until a subsequent original read genuinely changes.
    private(set) var driftedProposals: [String: JSONValue] = [:]
    var driftedProposalIds: Set<String> { Set(driftedProposals.keys) }

    /// Per-card F128 local edits (project / group / pin / memberEfforts).
    var f128Drafts: [String: ThreadApproveDraft] = [:]
    /// Per-mention inline reply drafts keyed by `OwnerAttentionItem.id`; survives refreshes until sent or pairing resets.
    private(set) var mentionDrafts: [String: String] = [:]
    private(set) var handoffRejections: [String: HandoffRejectionDraft] = [:]
    /// Per-card F128 inline revision instructions keyed by `proposalId`.
    var f128Instructions: [String: String] = [:]
    /// Per-round F128 revision instructions keyed by `round.key`.
    var roundInstructions: [String: String] = [:]
    /// Per-round local acknowledgement state (`sending`, `sent`, `approving`) matching desktop `RoundLocalAsk`.
    private(set) var roundLocalAsks: [String: ApprovalRoundLocalAsk] = [:]
    private(set) var revisionSentProposalIds: Set<String> = []
    private(set) var revisionSendingProposalIds: Set<String> = []

    /// Items currently submitting a write (`OwnerAttentionItem.id`).
    private(set) var writingItemIds: Set<String> = []
    /// Items currently running a read-only re-read (`rereadItem`).
    private(set) var rereadingItemIds: Set<String> = []
    /// Items actively being edited so a background refresh never unmounts them.
    private(set) var editingItemIds: Set<String> = []
    /// Items confirmed settled/gone during the current panel opening; kept visible with receipts until panel closes.
    private(set) var decidedItemIds: Set<String> = []
    private(set) var receiptsByItemId: [String: TodoTransientReceipt] = [:]
    /// Open-row warning notices (non-blocking; mirrors desktop `state.notices` vs `resultsById`).
    private(set) var noticesByItemId: [String: String] = [:]
    private(set) var lastUndoBanner: TodoTransientReceipt?

    /// Display order & retained copies of rows kept in place while writing, editing, or showing a receipt
    /// (mirrors desktop `host-attention-store.ts` `order` + `retainedItemsById` + `getVisibleItems()`).
    private(set) var displayOrder: [String] = []
    private(set) var retainedItemsById: [String: OwnerAttentionItem] = [:]

    /// Pending write attempts & observed HTTP status for read-only re-read (`rereadItem`), never re-written.
    private var pendingAttempts: [String: OwnerAttentionAttemptQuery] = [:]
    private var writeSeenByItemId: [String: DecisionWriteSeen] = [:]
    /// Stable client idempotency key per `(item.id, trimmedText)` for inline `@you` replies (mirrors `use-mailbox-reply.ts`).
    private var mentionReplyKeys: [String: (said: String, clientId: String)] = [:]

    /// On-demand full draft text reads keyed by `threadId`.
    private(set) var draftFullText: [String: TodoDraftFullTextState] = [:]

    /// Second-layer Handled / Ignored history (loaded only when user opens Handled).
    private(set) var historyPage: ApprovalHistoryPage?
    private(set) var historyItems: [SettledApprovalHubItem] = []
    private(set) var historyLoading = false
    private(set) var historyPreparing = false
    private(set) var historyLoadingMore = false
    private(set) var historyError: String?

    private(set) var handledMentions: [JSONValue] = []
    private(set) var handledMentionsHasMore = false
    private(set) var handledMentionsLoadingMore = false
    private var handledMentionsNextOffset = 0

    private(set) var ignoredItems: [JSONValue] = []
    private(set) var ignoredItemsHasMore = false
    private(set) var ignoredItemsLoadingMore = false
    private var ignoredItemsNextOffset = 0

    private(set) var historyActionError: String?
    private(set) var restoringHistoryKeys: Set<String> = []
    private(set) var restoredHistoryKeys: Set<String> = []

    private var refreshTask: Task<Void, Never>?
    private var pairingEpoch = 0
    private var refreshSeq = 0
    private var historySeq = 0
    private var activeClientKey: String?
    private var activeOwnerUserId: String?
    private var lastAppliedSnapshotVersion = -1
    private static let languageDefaultsKey = "catcafe.shell.language"

    init(copyStore: ShellCopyStore = ShellCopyStore()) {
        self.copyStore = copyStore
        if let envLang = ProcessInfo.processInfo.environment["CATCAFE_UI_LANGUAGE"],
           let parsed = ShellLanguage(rawValue: envLang.lowercased()) {
            self.language = parsed
        } else if let saved = UserDefaults.standard.string(forKey: Self.languageDefaultsKey),
                  let parsed = ShellLanguage(rawValue: saved) {
            self.language = parsed
        } else {
            let preferred = Locale.preferredLanguages.first ?? "zh"
            self.language = preferred.lowercased().hasPrefix("en") ? .en : .zh
        }
    }

    // MARK: - Copy Helpers

    func t(_ key: String, args: [JSONValue?] = []) -> String {
        // Observe an arriving host table even on screens that have no dependency on the To-do snapshot.
        _ = runtimeCopyVersion
        return copyStore.text(key, args: args, language: language)
    }

    func mobileText(_ key: String) -> String {
        MobileOnlyCopy.text(key, language: language)
    }

    func catDisplayName(_ catId: String?, fallbackCats: [MentionCat]) -> String {
        guard let catId, !catId.isEmpty else { return "" }
        if let meta = catsMetadata.first(where: { $0.id == catId }) { return meta.label }
        if let mention = fallbackCats.first(where: { $0.id == catId }) { return mention.name }
        return catId
    }

    /// Authoritative To-do badge state matching desktop `host-attention-badge.ts`.
    /// Never turns an unknown count into `0`.
    var badgeCount: Int? {
        snapshot?.counts.badge.count
    }

    var badgeHasUnknownItems: Bool {
        guard let badge = snapshot?.counts.badge else { return false }
        return badge.count == nil && badge.known > 0
    }

    /// True if host manifest does not advertise `cardContractVersion` on any known Batch 1 producer.
    var manifestLacksContractVersions: Bool {
        !manifest.isEmpty && manifest.allSatisfy { $0.cardContractVersion == nil }
    }

    func reset() {
        refreshTask?.cancel()
        refreshTask = nil
        pairingEpoch += 1
        refreshSeq += 1
        historySeq += 1
        activeClientKey = nil
        activeOwnerUserId = nil
        lastAppliedSnapshotVersion = -1
        snapshot = nil
        manifest = []
        attentionGroups = []
        catsMetadata = []
        loading = false
        errorMessage = nil
        hostCopyOlderFallback = false
        originalRecords = [:]
        verifiedProposalIds = []
        driftedProposals = [:]
        f128Drafts = [:]
        mentionDrafts = [:]
        handoffRejections = [:]
        f128Instructions = [:]
        roundInstructions = [:]
        roundLocalAsks = [:]
        revisionSentProposalIds = []
        revisionSendingProposalIds = []
        writingItemIds = []
        rereadingItemIds = []
        editingItemIds = []
        decidedItemIds = []
        receiptsByItemId = [:]
        noticesByItemId = [:]
        lastUndoBanner = nil
        displayOrder = []
        retainedItemsById = [:]
        pendingAttempts = [:]
        writeSeenByItemId = [:]
        mentionReplyKeys = [:]
        draftFullText = [:]
        historyPage = nil
        historyItems = []
        historyLoading = false
        historyPreparing = false
        historyLoadingMore = false
        historyError = nil
        handledMentions = []
        handledMentionsHasMore = false
        handledMentionsLoadingMore = false
        handledMentionsNextOffset = 0
        ignoredItems = []
        ignoredItemsHasMore = false
        ignoredItemsLoadingMore = false
        ignoredItemsNextOffset = 0
        historyActionError = nil
        restoringHistoryKeys = []
        restoredHistoryKeys = []
    }

    /// Mirrors `mustKeep` in desktop `host-attention-store-state.ts`.
    private func mustKeep(_ id: String) -> Bool {
        editingItemIds.contains(id) || writingItemIds.contains(id) || receiptsByItemId[id] != nil
    }

    /// Mirrors `getVisibleItems()` in desktop `host-attention-store.ts`:
    /// listed items in host order, with kept rows (writing / editing / settled / unconfirmed) left in place.
    /// Authoritative badge count always reads raw `snapshot?.counts.badge`, never `visibleItems`.
    var visibleItems: [OwnerAttentionItem] {
        let listedList = snapshot?.items ?? []
        var listed: [String: OwnerAttentionItem] = [:]
        listed.reserveCapacity(listedList.count)
        for item in listedList { listed[item.id] = item }
        var rows: [OwnerAttentionItem] = []
        var seen = Set<String>()
        for id in displayOrder + listedList.map(\.id) {
            guard !seen.contains(id) else { continue }
            let now = listed[id]
            let kept = mustKeep(id) ? retainedItemsById[id] : nil
            let item: OwnerAttentionItem? = (now != nil && !(now?.group == nil && kept != nil)) ? now : kept
            guard let item else { continue }
            seen.insert(id)
            rows.append(item)
        }
        return rows
    }

    func visibleItems(in group: OwnerAttentionGroup) -> [OwnerAttentionItem] {
        visibleItems.filter { $0.group == group }
    }

    /// Mirrors `mergeDisplayOrder` in desktop `host-attention-order.ts`.
    private static func mergeDisplayOrder(
        previousOrder: [String],
        incomingIds: [String],
        keptIds: Set<String>
    ) -> [String] {
        let incoming = Set(incomingIds)
        var attachedBeforeFirst: [String] = []
        var attachedAfter: [String: [String]] = [:]
        var anchor: String? = nil
        for id in previousOrder {
            if incoming.contains(id) {
                anchor = id
                continue
            }
            guard keptIds.contains(id) else { continue }
            if let anchor {
                attachedAfter[anchor, default: []].append(id)
            } else {
                attachedBeforeFirst.append(id)
            }
        }
        var placed = Set<String>()
        var order: [String] = []
        func push(_ id: String) {
            guard !placed.contains(id) else { return }
            placed.insert(id)
            order.append(id)
        }
        for id in attachedBeforeFirst { push(id) }
        for id in incomingIds {
            push(id)
            for kept in attachedAfter[id] ?? [] { push(kept) }
        }
        for id in keptIds.sorted() { push(id) }
        return order
    }

    func setEditing(_ itemId: String, editing: Bool) {
        if editing {
            editingItemIds.insert(itemId)
            if let current = snapshot?.items.first(where: { $0.id == itemId }) ?? retainedItemsById[itemId] {
                retainedItemsById[itemId] = current
            }
        } else {
            editingItemIds.remove(itemId)
            if !mustKeep(itemId) {
                retainedItemsById.removeValue(forKey: itemId)
            }
        }
    }

    /// Mirrors `setMentionDraft` in desktop `host-attention-store.ts:247-253`.
    func setMentionDraft(_ itemId: String, text: String) {
        guard !writingItemIds.contains(itemId) else { return }
        if text.isEmpty {
            mentionDrafts.removeValue(forKey: itemId)
        } else {
            mentionDrafts[itemId] = text
        }
        if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            setEditing(itemId, editing: true)
        }
    }

    /// Mirrors `markReplied` in desktop `host-attention-store.ts:315-324`.
    func markReplied(_ itemId: String) {
        let item = snapshot?.items.first(where: { $0.id == itemId }) ?? retainedItemsById[itemId]
        mentionDrafts.removeValue(forKey: itemId)
        mentionReplyKeys.removeValue(forKey: itemId)
        editingItemIds.remove(itemId)
        guard let item else { return }
        decidedItemIds.insert(itemId)
        noticesByItemId.removeValue(forKey: itemId)
        retainedItemsById[itemId] = item
        receiptsByItemId[itemId] = TodoTransientReceipt(
            text: t("mailboxV2Copy.mentionHandled.replied"),
            isError: false,
            mailboxAction: "reply"
        )
    }

    /// Mirrors desktop `use-mailbox-reply.ts` + `MailboxV2MentionsGroup.tsx`:
    /// 1. Resolves routing via host `routingPreview` when `item.catId` is set: explicit `@` in the reply goes where
    ///    the router reads it (`mentions: nil`); a plain reply goes to `[item.catId]` instead of the thread's last recipient.
    ///    A preview failure aborts without sending and keeps the user's draft.
    /// 2. Sends through `ConversationStore.sendAndAwait` carrying `replyTo = item.mention?.messageId` and `mentions`,
    ///    using a stable `clientId` per `(item.id, trimmedText)` so retries after unknown outcomes settle as one message.
    /// 3. Marks `replied` ONLY after truthful host admission (202 `accepted`/`delivered`/`removed`), never on local outbox
    ///    enqueue; explicit refusals (e.g. 409 `target_unavailable`) keep the mention open and its To-do draft intact.
    @discardableResult
    func sendMentionReply(
        for item: OwnerAttentionItem,
        conversationStore: any TodoMentionReplySender,
        client: GatewayClient?
    ) async -> Bool {
        guard let client, let threadId = item.threadId, !threadId.isEmpty else { return false }
        let trimmed = (mentionDrafts[item.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        guard !writingItemIds.contains(item.id),
              !decidedItemIds.contains(item.id),
              receiptsByItemId[item.id]?.isUnconfirmed != true
        else { return false }

        let epoch = ensurePairingScope(for: client)
        retainedItemsById[item.id] = item
        noticesByItemId.removeValue(forKey: item.id)
        writingItemIds.insert(item.id)
        defer {
            if epoch == pairingEpoch {
                writingItemIds.remove(item.id)
            }
        }

        let heldKey = mentionReplyKeys[item.id]
        let reusingTransmittedRetry = heldKey?.said == trimmed
            && conversationStore.hasTransmittedPending(clientId: heldKey!.clientId)

        let targets: [String]?
        if reusingTransmittedRetry {
            // Re-settling an already-transmitted outbox send uses the persisted targets on `PendingMessage`
            // via host receipt (`retry: true`) without re-running routing preview.
            targets = nil
        } else if let askingCatId = item.catId, !askingCatId.isEmpty {
            do {
                let preview = try await client.routingPreview(threadId, text: trimmed)
                guard epoch == pairingEpoch else { return false }
                targets = preview.byMention ? nil : [askingCatId]
            } catch {
                guard epoch == pairingEpoch else { return false }
                setEditing(item.id, editing: true)
                let detail = AppModel.describe(error).trimmingCharacters(in: .whitespacesAndNewlines)
                noticesByItemId[item.id] = detail.isEmpty
                    ? t("mailboxV2Copy.replyFailed")
                    : "\(t("mailboxV2Copy.replyFailed")) \(detail)"
                return false
            }
        } else {
            targets = nil
        }

        let clientId: String
        if let heldKey, heldKey.said == trimmed {
            clientId = heldKey.clientId
        } else {
            let fresh = UUID().uuidString.lowercased()
            mentionReplyKeys[item.id] = (said: trimmed, clientId: fresh)
            clientId = fresh
        }

        let replyTo = item.mention?.messageId.trimmingCharacters(in: .whitespacesAndNewlines)
        let outcome = await conversationStore.sendTodoMentionReply(
            trimmed,
            replyTo: replyTo?.isEmpty == false ? replyTo : nil,
            mentions: targets,
            clientId: clientId
        )
        guard epoch == pairingEpoch else { return false }

        switch outcome {
        case .admitted, .removed:
            markReplied(item.id)
            await refresh(client: client, fresh: false)
            return true
        case .refused(let reason), .canceled(let reason):
            mentionReplyKeys.removeValue(forKey: item.id)
            setEditing(item.id, editing: true)
            let detail = reason.trimmingCharacters(in: .whitespacesAndNewlines)
            noticesByItemId[item.id] = detail.isEmpty
                ? t("mailboxV2Copy.replyFailed")
                : "\(t("mailboxV2Copy.replyFailed")) \(detail)"
            return false
        case .localSaveFailed(let reason), .unsettled(let reason):
            setEditing(item.id, editing: true)
            let detail = reason.trimmingCharacters(in: .whitespacesAndNewlines)
            noticesByItemId[item.id] = detail.isEmpty
                ? t("mailboxV2Copy.replyFailed")
                : "\(t("mailboxV2Copy.replyFailed")) \(detail)"
            return false
        }
    }

    /// Mirrors `onPanelClose()` in desktop `host-attention-store.ts`:
    /// Confirmed/settled result rows leave when the panel closes; open rows with transient revision errors stay,
    /// and unconfirmed or in-flight rows keep their retained snapshots and `pendingAttempts` across close/reopen.
    func onPanelClose() {
        // Revision feedback may refer to a proposal that is still open: only remove genuinely decided items.
        let leaving = decidedItemIds
        let keptReceipts = receiptsByItemId.filter { $0.value.isUnconfirmed }
        // A by-id confirmation can still be in flight before the first receipt lands: preserve its attempt/seen state.
        let keptIds = Set(keptReceipts.keys).union(writingItemIds)
        receiptsByItemId = keptReceipts
        decidedItemIds = []
        pendingAttempts = pendingAttempts.filter { keptIds.contains($0.key) }
        writeSeenByItemId = writeSeenByItemId.filter { keptIds.contains($0.key) }
        retainedItemsById = retainedItemsById.filter { keptIds.contains($0.key) || editingItemIds.contains($0.key) }
        displayOrder = displayOrder.filter { !leaving.contains($0) }
        if let current = snapshot, !leaving.isEmpty {
            snapshot = OwnerAttentionSnapshotV1(
                v: current.v,
                ownerUserId: current.ownerUserId,
                snapshotVersion: current.snapshotVersion,
                generatedAt: current.generatedAt,
                status: current.status,
                sources: current.sources,
                consistency: current.consistency,
                counts: current.counts,
                items: current.items.filter { !leaving.contains($0.id) }
            )
        }
        lastUndoBanner = nil
        noticesByItemId = [:]
    }

    private func ensurePairingScope(for client: GatewayClient) -> Int {
        let ep = client.endpoint
        let key = "\(ep.fingerprint)|\(ep.tunnelHost ?? ep.ip ?? ""):\(ep.port)"
        if let active = activeClientKey, active != key {
            reset()
        }
        activeClientKey = key
        return pairingEpoch
    }

    // MARK: - Runtime Refresh

    func syncRuntimeCopy(client: GatewayClient?) async {
        guard let client else { return }
        let epoch = ensurePairingScope(for: client)
        do {
            let result = try await client.fetchShellCopy(ifNoneMatch: copyStore.currentETag)
            guard epoch == pairingEpoch else { return }
            switch result {
            case .updated(let table, let etag):
                copyStore.updateRuntime(table, etag: etag)
                runtimeCopyVersion = table.version
                hostCopyOlderFallback = false
            case .notModified:
                hostCopyOlderFallback = false
            case .unavailable:
                hostCopyOlderFallback = true
            }
        } catch {
            // Keep bundled fallback table seamlessly on transient failure.
        }
    }

    func handleAttentionEvent(_ event: AttentionChangedEvent, client: GatewayClient?) {
        if let v = event.snapshotVersion, v <= lastAppliedSnapshotVersion { return }
        Task { await refresh(client: client, fresh: false) }
    }

    func refresh(client: GatewayClient?, fresh: Bool = false) async {
        guard let client else { return }
        let epoch = ensurePairingScope(for: client)
        refreshSeq += 1
        let seq = refreshSeq
        loading = snapshot == nil
        errorMessage = nil
        defer {
            if epoch == pairingEpoch && seq == refreshSeq {
                loading = false
            }
        }

        async let copyTask: Void = syncRuntimeCopy(client: client)
        async let todoTask: Result<OwnerAttentionSnapshotV1, Error> = {
            do { return .success(try await client.fetchTodo(fresh: fresh)) }
            catch { return .failure(error) }
        }()
        async let hubTask: Result<ApprovalHubPendingResponse, Error> = {
            do { return .success(try await client.fetchApprovalHubPending()) }
            catch { return .failure(error) }
        }()
        async let groupsTask: ThreadAttentionConfigResponse? = try? client.fetchThreadAttentionConfig()
        async let catsTask: [HostCatMetadata]? = try? client.fetchCatsMetadata()

        _ = await copyTask
        let todoResult = await todoTask
        let hubResult = await hubTask
        let groupsResult = await groupsTask
        let catsResult = await catsTask

        // Reject any response from a previous pairing or superseded refresh request.
        guard epoch == pairingEpoch && seq == refreshSeq else { return }

        switch todoResult {
        case .success(let next):
            if let owner = activeOwnerUserId, owner != next.ownerUserId {
                // Never mix another owner's snapshot into the active pairing session.
                errorMessage = t("mailboxV2Copy.unavailableBanner")
                manifest = []
                verifiedProposalIds = []
                return
            }
            // Strictly increasing per owner (even on fresh=1): lower or equal snapshotVersion never overwrites newer state.
            if snapshot == nil || next.snapshotVersion > lastAppliedSnapshotVersion {
                let incomingIds = next.items.map(\.id)
                var retained: [String: OwnerAttentionItem] = [:]
                for existing in (snapshot?.items ?? []) + Array(retainedItemsById.values) {
                    if mustKeep(existing.id), retained[existing.id] == nil {
                        retained[existing.id] = retainedItemsById[existing.id] ?? existing
                    }
                }
                let listed = Set(incomingIds)
                let kept = Set(retained.keys.filter { !listed.contains($0) })
                displayOrder = Self.mergeDisplayOrder(
                    previousOrder: displayOrder,
                    incomingIds: incomingIds,
                    keptIds: kept
                )
                retainedItemsById = retained
                activeOwnerUserId = next.ownerUserId
                lastAppliedSnapshotVersion = next.snapshotVersion
                snapshot = next
            }
        case .failure(let error):
            errorMessage = AppModel.describe(error)
        }

        switch hubResult {
        case .success(let hub):
            if let hubOwner = hub.identity?["ownerUserId"]?.stringValue,
               let activeOwner = activeOwnerUserId,
               !hubOwner.isEmpty,
               hubOwner != activeOwner {
                manifest = []
            } else {
                manifest = hub.manifest
            }
        case .failure:
            // Fail closed: an unavailable manifest withdraws native write eligibility until re-verified.
            manifest = []
        }

        if let groups = groupsResult {
            attentionGroups = groups.groups
        }
        if let cats = catsResult {
            catsMetadata = cats
        }

        if let current = snapshot {
            await verifyOriginalProducers(for: current.items, client: client, expectedEpoch: epoch, expectedSeq: seq)
        }
    }

    /// Re-reads the enabled producers' own GET records
    /// so write buttons are never authorized from Hub summaries alone.
    func verifyOriginalProducers(for items: [OwnerAttentionItem], client: GatewayClient) async {
        let epoch = ensurePairingScope(for: client)
        await verifyOriginalProducers(for: items, client: client, expectedEpoch: epoch, expectedSeq: nil)
    }

    private func verifyOriginalProducers(
        for items: [OwnerAttentionItem],
        client: GatewayClient,
        expectedEpoch: Int,
        expectedSeq: Int?
    ) async {
        let approvals = items.compactMap { boundApproval(for: $0) }
        var disallowedIds = Set<String>()
        let uniqueByKey: [(producerId: String, proposalId: String)] = {
            var seen = Set<String>()
            var out: [(String, String)] = []
            for a in approvals {
                let k = "\(a.sourceFeatureId):\(a.proposalId)"
                guard !seen.contains(k) else { continue }
                seen.insert(k)
                if ApprovalCardVersionGate.canRenderNatively(producerId: a.sourceFeatureId, manifest: manifest) {
                    out.append((a.sourceFeatureId, a.proposalId))
                } else {
                    disallowedIds.insert(Self.recordKey(a.sourceFeatureId, a.proposalId))
                }
            }
            return out
        }()

        if expectedEpoch == pairingEpoch && (expectedSeq == nil || expectedSeq == refreshSeq) {
            // Original cards must bind the current proof to this read, even if a previous read was pending.
            for entry in uniqueByKey where OriginalApprovalProducer(rawValue: entry.producerId) != nil {
                verifiedProposalIds.remove(Self.recordKey(entry.producerId, entry.proposalId))
            }
            for id in disallowedIds {
                verifiedProposalIds.remove(id)
            }
        }

        await withTaskGroup(of: (String, JSONValue?)?.self) { group in
            for entry in uniqueByKey {
                group.addTask {
                    let key = Self.recordKey(entry.producerId, entry.proposalId)
                    do {
                        if let producer = OriginalApprovalProducer(rawValue: entry.producerId) {
                            let record = try await client.fetchOriginalProposal(producer, id: entry.proposalId)
                            return (key, record)
                        }
                        switch entry.producerId {
                        case "F128":
                            let record = try await client.fetchThreadProposal(id: entry.proposalId)
                            return (key, record)
                        case "F139":
                            let record = try await client.fetchScheduleProposal(id: entry.proposalId)
                            return (key, record)
                        case "F221":
                            let record = try await client.fetchTasteProposal(id: entry.proposalId)
                            return (key, record)
                        default:
                            return nil
                        }
                    } catch {
                        return (key, nil)
                    }
                }
            }
            var fetched: [(String, JSONValue?)] = []
            for await result in group {
                if let pair = result { fetched.append(pair) }
            }
            guard expectedEpoch == pairingEpoch && (expectedSeq == nil || expectedSeq == refreshSeq) else { return }
            for (proposalId, record) in fetched {
                if let record {
                    // Hold F139 drift block until the original producer record genuinely changes.
                    if let driftedSnapshot = driftedProposals[proposalId],
                       !JSONValue.structurallyEqual(record, driftedSnapshot) {
                        driftedProposals.removeValue(forKey: proposalId)
                    }
                    originalRecords[proposalId] = record
                    verifiedProposalIds.insert(proposalId)
                } else {
                    verifiedProposalIds.remove(proposalId)
                }
            }
        }
    }

    // Original proposals come from separate stores whose IDs are scoped to the producer.
    private nonisolated static func recordKey(_ producer: String, _ id: String) -> String {
        OriginalApprovalProducer(rawValue: producer) == nil ? id : producer + "/" + id
    }

    // MARK: - Unified Card & Round Derivation

    /// Rebinds the outer trusted snapshot's `ownerUserId` onto a host-projected `decision.approval`
    /// (`companion-decision-items.ts` intentionally leaves `ownerUserId` on the outer snapshot).
    private func boundApproval(for item: OwnerAttentionItem) -> ApprovalHubItem? {
        guard let approval = item.decision?.approval else { return nil }
        guard let owner = snapshot?.ownerUserId, !owner.isEmpty else { return approval }
        return approval.withBoundOwner(owner)
    }

    func deriveCard(
        for item: OwnerAttentionItem, nowMs: Int64, knownHandles: [String], feedback: JSONValue? = nil
    ) -> ApprovalCardDerivation? {
        guard let approval = boundApproval(for: item) else { return nil }
        let proposalId = approval.proposalId
        let recordKey = Self.recordKey(approval.sourceFeatureId, proposalId)
        let original = originalRecords[recordKey]
        let verified = verifiedProposalIds.contains(recordKey) && approval.ownerUserId == snapshot?.ownerUserId
        let isUnconfirmed = receiptsByItemId[item.id]?.isUnconfirmed == true
        let ui = ApprovalCardUIState(
            verified: verified,
            now: nowMs,
            writeBlocked: writingItemIds.contains(item.id) || decidedItemIds.contains(item.id) || isUnconfirmed,
            busy: writingItemIds.contains(item.id),
            instruction: f128Instructions[proposalId],
            revisionSending: revisionSendingProposalIds.contains(proposalId),
            revisionSent: revisionSentProposalIds.contains(proposalId),
            drifted: driftedProposals[proposalId] != nil,
            knownHandles: knownHandles
        )
        let input = ApprovalCardContractInput(
            name: proposalId,
            item: approval,
            original: original,
            ui: ui,
            draft: f128Drafts[proposalId],
            originalCard: item.decision?.raw["originalApprovalCard"],
            feedback: feedback
        )
        return ApprovalCardContract.deriveForApp(input: input, manifest: manifest)
    }

    private struct CardEligibility {
        let derivation: ApprovalCardDerivation?
        let canApprove: Bool
        let canReject: Bool
        let canRoundRevise: Bool
    }

    private func eligibility(for item: OwnerAttentionItem, nowMs: Int64) -> CardEligibility {
        guard let derivation = deriveCard(for: item, nowMs: nowMs, knownHandles: []) else {
            return CardEligibility(derivation: nil, canApprove: false, canReject: false, canRoundRevise: false)
        }
        let isNative = !derivation.isVersionFallback && derivation.mode == "native"
        let canApprove = isNative && derivation.actions.contains(where: { $0.id == "approve" && $0.enabled })
        let canReject = isNative && derivation.actions.contains(where: { $0.id == "reject" && $0.enabled })
        let isUnconfirmed = receiptsByItemId[item.id]?.isUnconfirmed == true
        let canRoundRevise = isNative
            && derivation.producerId == "F128"
            && derivation.receiptKeys.isEmpty
            && !writingItemIds.contains(item.id)
            && !decidedItemIds.contains(item.id)
            && !isUnconfirmed
        return CardEligibility(
            derivation: derivation,
            canApprove: canApprove,
            canReject: canReject,
            canRoundRevise: canRoundRevise
        )
    }

    func deriveRound(
        for items: [OwnerAttentionItem],
        roundKey: String,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) -> ApprovalRoundDerivation {
        var eligibleApproveIds = Set<String>()
        var eligibleRevisionIds = Set<String>()
        for item in items {
            let check = eligibility(for: item, nowMs: nowMs)
            if check.canApprove { eligibleApproveIds.insert(item.id) }
            if check.canRoundRevise { eligibleRevisionIds.insert(item.id) }
        }
        let input = ApprovalRoundContractInput(
            name: roundKey,
            items: items,
            instruction: roundInstructions[roundKey] ?? "",
            decidedIds: Array(decidedItemIds),
            writingIds: Array(writingItemIds),
            ownerUserId: snapshot?.ownerUserId ?? "",
            drafts: f128Drafts,
            localAsk: roundLocalAsks[roundKey]
        )
        return ApprovalCardContract.deriveRound(
            input,
            eligibleApproveItemIds: eligibleApproveIds,
            eligibleRevisionItemIds: eligibleRevisionIds
        )
    }

    // MARK: - Single Card & Round Execution

    func executeCardAction(
        _ action: ApprovalContractAction, for item: OwnerAttentionItem, client: GatewayClient?, feedback: JSONValue? = nil
    ) async {
        guard let client, action.enabled, let approval = boundApproval(for: item) else { return }
        let epoch = ensurePairingScope(for: client)
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        // Re-verify live eligibility from current manifest + verified original before sending.
        let originalProducer = OriginalApprovalProducer(rawValue: approval.sourceFeatureId)
        if originalProducer != nil && !isCurrentOriginal(item) {
            noticesByItemId[item.id] = t("originalApprovalCopy.changed")
            return
        }
        guard let liveDerivation = deriveCard(for: item, nowMs: nowMs, knownHandles: [], feedback: feedback),
              !liveDerivation.isVersionFallback,
              liveDerivation.mode == "native",
              let currentAction = liveDerivation.actions.first(where: { $0.id == action.id && $0.enabled })
        else { return }

        let proposalId = approval.proposalId
        retainedItemsById[item.id] = item
        noticesByItemId.removeValue(forKey: item.id)
        writingItemIds.insert(item.id)
        if action.id == "request-revision" {
            revisionSendingProposalIds.insert(proposalId)
        }
        defer {
            writingItemIds.remove(item.id)
            revisionSendingProposalIds.remove(proposalId)
        }

        if approval.sourceFeatureId == "F128" && action.id == "request-revision" {
            do {
                _ = try await client.requestThreadProposalRevision(id: proposalId, body: action.request.body ?? .object([:]))
                guard epoch == pairingEpoch else { return }
                revisionSentProposalIds.insert(proposalId)
                f128Instructions[proposalId] = ""
                receiptsByItemId[item.id] = TodoTransientReceipt(
                    text: t("mailboxV2RoundCopy.waitingNew"),
                    isError: false
                )
                await refresh(client: client, fresh: true)
            } catch {
                guard epoch == pairingEpoch else { return }
                // Keep typed revision instruction on failure so user never loses input.
                receiptsByItemId[item.id] = TodoTransientReceipt(
                    text: AppModel.describe(error),
                    isError: true
                )
            }
            return
        }

        let seen = await sendProducerDecision(
            sourceFeatureId: approval.sourceFeatureId,
            proposalId: proposalId,
            actionId: action.id,
            body: originalProducer == nil ? action.request.body : currentAction.request.body,
            item: item,
            client: client,
            epoch: epoch
        )
        guard epoch == pairingEpoch else { return }

        if seen.isScheduleDrift {
            let driftSnapshot = originalRecords[proposalId] ?? .null
            driftedProposals[proposalId] = driftSnapshot
            receiptsByItemId.removeValue(forKey: item.id)
            // Re-read original record; drift lock remains active until the original record actually changes.
            await verifyOriginalProducers(for: [item], client: client, expectedEpoch: epoch, expectedSeq: nil)
            return
        }

        await confirmDecisionOutcome(
            item: item,
            approval: approval,
            intent: action.id,
            seen: seen.writeSeen,
            client: client,
            epoch: epoch,
            refreshAfter: true
        )
    }

    /// A retained row or an open feedback sheet may predate the current published card.
    func isCurrentOriginal(_ item: OwnerAttentionItem) -> Bool {
        guard let current = snapshot?.items.first(where: { $0.id == item.id }) else { return false }
        return Self.sameOriginal(current, item)
    }

    private static func sameOriginal(_ current: OwnerAttentionItem, _ item: OwnerAttentionItem) -> Bool {
        current.id == item.id && current.version == item.version && current.decision?.approval == item.decision?.approval
            && current.decision?.raw["originalApprovalCard"] == item.decision?.raw["originalApprovalCard"]
    }

    func handoffRejection(for item: OwnerAttentionItem) -> HandoffRejectionDraft? {
        guard item.decision?.approval?.sourceFeatureId == "F225", isCurrentOriginal(item),
              !decidedItemIds.contains(item.id) else { return nil }
        if let draft = handoffRejections[item.id], Self.sameOriginal(draft.item, item) { return draft }
        let draft = HandoffRejectionDraft(item: item)
        handoffRejections[item.id] = draft
        return draft
    }

    func cancelHandoffRejection(_ draft: HandoffRejectionDraft) {
        // A delayed dismissal cannot erase edits for a newer revision.
        if handoffRejections[draft.item.id] === draft {
            handoffRejections.removeValue(forKey: draft.item.id)
        }
    }

    private struct ProducerSendResult {
        let writeSeen: DecisionWriteSeen
        let isScheduleDrift: Bool
    }

    private func sendProducerDecision(
        sourceFeatureId: String,
        proposalId: String,
        actionId: String,
        body: JSONValue?,
        item: OwnerAttentionItem,
        client: GatewayClient,
        epoch: Int
    ) async -> ProducerSendResult {
        do {
            switch (sourceFeatureId, actionId) {
            case ("F128", "approve"):
                _ = try await client.approveThreadProposal(id: proposalId, body: body ?? .object([:]))
            case ("F128", "reject"):
                _ = try await client.rejectThreadProposal(id: proposalId, body: body ?? .object([:]))
            case ("F139", "approve"):
                _ = try await client.approveScheduleProposal(id: proposalId, body: body ?? .object([:]))
            case ("F139", "reject"):
                _ = try await client.rejectScheduleProposal(id: proposalId, body: body ?? .object([:]))
            case ("F221", "approve"):
                let digest = body?["decisionDigest"]?.stringValue
                _ = try await client.approveTasteProposal(id: proposalId, decisionDigest: digest)
            case ("F221", "reject"):
                _ = try await client.rejectTasteProposal(id: proposalId)
            default:
                guard let producer = OriginalApprovalProducer(rawValue: sourceFeatureId),
                      let decision = OriginalApprovalDecision(rawValue: actionId), isCurrentOriginal(item)
                else { return ProducerSendResult(writeSeen: DecisionWriteSeen(lost: false, status: nil), isScheduleDrift: false) }
                try await client.decideOriginalProposal(producer, id: proposalId, decision: decision, body: body ?? .object([:]))
            }
            return ProducerSendResult(writeSeen: DecisionWriteSeen(lost: false, status: 200), isScheduleDrift: false)
        } catch let error as GatewayError {
            if case .http(let status, let code, _) = error {
                let mutationKind = originalRecords[proposalId]?["mutation"]?["kind"]?.stringValue
                    ?? item.decision?.approval?.detail["mutationKind"]?.stringValue
                let isDrift = sourceFeatureId == "F139"
                    && actionId == "approve"
                    && mutationKind != "create"
                    && status == 409
                    && code == "SCHEDULE_TASK_DRIFT"
                let lost = status >= 500
                return ProducerSendResult(writeSeen: DecisionWriteSeen(lost: lost, status: status), isScheduleDrift: isDrift)
            }
            return ProducerSendResult(writeSeen: DecisionWriteSeen(lost: true, status: nil), isScheduleDrift: false)
        } catch {
            return ProducerSendResult(writeSeen: DecisionWriteSeen(lost: true, status: nil), isScheduleDrift: false)
        }
    }

    private func confirmDecisionOutcome(
        item: OwnerAttentionItem,
        approval: ApprovalHubItem,
        intent: String,
        seen: DecisionWriteSeen,
        client: GatewayClient,
        epoch: Int,
        refreshAfter: Bool
    ) async {
        let attempt = OwnerAttentionAttemptQuery(
            intent: (intent == "approve" || intent == "reject") ? intent : nil,
            decisionDigest: approval.sourceFeatureId == "F221" ? approval.detail["decisionDigest"]?.stringValue : nil
        )
        pendingAttempts[item.id] = attempt
        writeSeenByItemId[item.id] = seen
        retainedItemsById[item.id] = item

        await verifyOriginalProducers(for: [item], client: client, expectedEpoch: epoch, expectedSeq: nil)
        guard epoch == pairingEpoch else { return }

        do {
            let read = try await client.fetchTodoItem(id: item.id, attempt: attempt)
            guard epoch == pairingEpoch else { return }
            applyItemRead(read, itemId: item.id, itemSnapshot: item)
        } catch {
            guard epoch == pairingEpoch else { return }
            // Readback failed (e.g. 503 offline): hold unconfirmed, keep user inputs, NEVER mark decided or re-write.
            retainedItemsById[item.id] = item
            noticesByItemId.removeValue(forKey: item.id)
            receiptsByItemId[item.id] = TodoTransientReceipt(
                text: t("mailboxV2Copy.unconfirmedRead"),
                isError: true,
                isUnconfirmed: true
            )
        }

        if refreshAfter {
            await refresh(client: client, fresh: true)
        }
    }

    /// Read-only confirmation re-read for an unconfirmed item (matches desktop `store.rereadItem`).
    /// Never sends another write request.
    func rereadItem(_ itemId: String, client: GatewayClient?) async {
        guard let client, !rereadingItemIds.contains(itemId) else { return }
        let epoch = ensurePairingScope(for: client)
        let snapshotItem = snapshot?.items.first(where: { $0.id == itemId }) ?? retainedItemsById[itemId]
        let attempt = pendingAttempts[itemId]
        let priorMailboxAction = receiptsByItemId[itemId]?.mailboxAction
        rereadingItemIds.insert(itemId)
        defer {
            if epoch == pairingEpoch { rereadingItemIds.remove(itemId) }
        }
        do {
            let read = try await client.fetchTodoItem(id: itemId, attempt: attempt)
            guard epoch == pairingEpoch else { return }
            if let snapshotItem {
                applyItemRead(read, itemId: itemId, itemSnapshot: snapshotItem)
                if snapshotItem.kind == "decision" {
                    await verifyOriginalProducers(for: [snapshotItem], client: client, expectedEpoch: epoch, expectedSeq: nil)
                }
            } else if read.state == "settled" || read.state == "gone" {
                handoffRejections.removeValue(forKey: itemId)
                decidedItemIds.insert(itemId)
                pendingAttempts.removeValue(forKey: itemId)
                writeSeenByItemId.removeValue(forKey: itemId)
                noticesByItemId.removeValue(forKey: itemId)
                receiptsByItemId[itemId] = receiptForTerminalRead(read)
            }
        } catch {
            guard epoch == pairingEpoch else { return }
            if let snapshotItem {
                retainedItemsById[itemId] = snapshotItem
            }
            receiptsByItemId[itemId] = TodoTransientReceipt(
                text: t("mailboxV2Copy.unconfirmedRead"),
                isError: true,
                isUnconfirmed: true,
                mailboxAction: priorMailboxAction
            )
        }
    }

    /// Mirrors `applyItemRead` in desktop `host-attention-decision-writes.ts` + `describeOutcome` in `mailbox-v2-outcome.ts`.
    /// Judges truth strictly from the host's by-id read, never from HTTP 2xx or local intent.
    private func applyItemRead(_ read: OwnerAttentionItemReadV1, itemId: String, itemSnapshot: OwnerAttentionItem) {
        let seen = writeSeenByItemId[itemId]
        let prior = receiptsByItemId[itemId]
        let previouslyUnconfirmed = prior?.isUnconfirmed == true
        let ownAction = previouslyUnconfirmed && prior?.mailboxAction != nil
        let lost = seen?.lost == true || previouslyUnconfirmed
        if read.state == "settled" || read.state == "gone" {
            handoffRejections.removeValue(forKey: itemId)
        }

        switch read.state {
        case "settled":
            pendingAttempts.removeValue(forKey: itemId)
            writeSeenByItemId.removeValue(forKey: itemId)
            noticesByItemId.removeValue(forKey: itemId)
            editingItemIds.remove(itemId)
            decidedItemIds.insert(itemId)
            retainedItemsById[itemId] = itemSnapshot
            receiptsByItemId[itemId] = receiptForTerminalRead(read)
            return

        case "gone":
            pendingAttempts.removeValue(forKey: itemId)
            writeSeenByItemId.removeValue(forKey: itemId)
            noticesByItemId.removeValue(forKey: itemId)
            editingItemIds.remove(itemId)
            decidedItemIds.insert(itemId)
            retainedItemsById[itemId] = itemSnapshot
            let reasonKey = read.reason.map { "mailboxV2Copy.gone.\($0)" } ?? "mailboxV2Copy.gone.missing"
            let text = copyStore.hasKey(reasonKey) ? t(reasonKey) : t("mailboxV2Copy.gone.missing")
            receiptsByItemId[itemId] = TodoTransientReceipt(text: text, isError: false)
            return

        case "unknown":
            retainedItemsById[itemId] = itemSnapshot
            noticesByItemId.removeValue(forKey: itemId)
            receiptsByItemId[itemId] = TodoTransientReceipt(
                text: t("mailboxV2Copy.unconfirmedRead"),
                isError: true,
                isUnconfirmed: true,
                mailboxAction: prior?.mailboxAction
            )
            return

        default:
            break
        }

        // `state == "open"`: item is still waiting at the producer. Never mark decided.
        if let updatedItem = read.item {
            replaceSnapshotItem(updatedItem)
        }
        if let judged = read.attempt {
            if judged.outcome == "unconfirmed" {
                retainedItemsById[itemId] = read.item ?? itemSnapshot
                noticesByItemId.removeValue(forKey: itemId)
                receiptsByItemId[itemId] = TodoTransientReceipt(
                    text: t("mailboxV2Copy.unconfirmedWrite"),
                    isError: true,
                    isUnconfirmed: true
                )
                return
            }
            if judged.outcome == "done" {
                clearStillOpen(itemId: itemId, noticeText: t("mailboxV2Copy.decisionNotice.partly_done"))
                return
            }
            if judged.outcome == "not_done" {
                let noticeKey: String?
                if judged.reason == "changed" || judged.reason == "decided_otherwise" {
                    noticeKey = "mailboxV2Copy.decisionNotice.changed"
                } else {
                    noticeKey = seen != nil ? decisionNoticeKey(for: seen) : nil
                }
                clearStillOpen(itemId: itemId, noticeText: noticeKey.map { t($0) })
                return
            }
        }

        // No judgement (host-attention-decision-writes.ts:130-137):
        // A lost producer write on the same version may still land -> keep unconfirmed read-only.
        // A mailbox own action (mark_done / ignore / not_now / ...) is written before the host answers,
        // so reading it back open on the same version means it did not land -> unlock immediately.
        let sameVersion = read.item == nil || read.item?.version == itemSnapshot.version
        if sameVersion && lost && !ownAction {
            retainedItemsById[itemId] = read.item ?? itemSnapshot
            noticesByItemId.removeValue(forKey: itemId)
            receiptsByItemId[itemId] = TodoTransientReceipt(
                text: t("mailboxV2Copy.unconfirmedWrite"),
                isError: true,
                isUnconfirmed: true
            )
            return
        }
        let noticeText: String? = (sameVersion && seen != nil) ? t(decisionNoticeKey(for: seen)) : nil
        clearStillOpen(itemId: itemId, noticeText: noticeText)
    }

    private func clearStillOpen(itemId: String, noticeText: String?) {
        pendingAttempts.removeValue(forKey: itemId)
        writeSeenByItemId.removeValue(forKey: itemId)
        decidedItemIds.remove(itemId)
        receiptsByItemId.removeValue(forKey: itemId)
        if !mustKeep(itemId) {
            retainedItemsById.removeValue(forKey: itemId)
        }
        if let noticeText, !noticeText.isEmpty {
            noticesByItemId[itemId] = noticeText
        } else {
            noticesByItemId.removeValue(forKey: itemId)
        }
    }

    private func receiptForTerminalRead(_ read: OwnerAttentionItemReadV1) -> TodoTransientReceipt {
        let elsewhere = read.attempt?.outcome == "not_done" && read.attempt?.reason == "decided_otherwise"
        let baseLabel: String = {
            guard let settled = read.settled else { return t("mailboxV2Copy.outcome.closed") }
            let kind = settled["kind"]?.stringValue
            if kind == "approval" || settled["approval"] != nil {
                let approval = settled["approval"]
                let resolution = approval?["resolution"]?.stringValue
                if let producer = approval?["sourceFeatureId"]?.stringValue.flatMap(OriginalApprovalProducer.init(rawValue:)) {
                    let status = resolution == "accepted" && approval?["materialization"]?["state"] == .string("succeeded")
                        ? "approved" : resolution == "rejected" ? "rejected" : approval?["closedReason"]?.stringValue
                    if let status, let key = producer.receiptKey(status) { return t(key) }
                }
                if resolution == "accepted" {
                    let matState = approval?["materialization"]?["state"]?.stringValue
                    let base = t("decisionResultCopy.approved")
                    if let matState, matState != "not_started" {
                        let execKey = "mailboxV2Copy.execution.\(matState)"
                        if copyStore.hasKey(execKey) {
                            return "\(base) · \(t(execKey))"
                        }
                    }
                    return base
                }
                if resolution == "rejected" {
                    return t("decisionResultCopy.declined")
                }
                return t("mailboxV2Copy.outcome.closed")
            }
            if kind == "interaction" {
                return settled["status"]?.stringValue == "answered"
                    ? t("mailboxV2Copy.outcome.answered")
                    : t("mailboxV2Copy.outcome.declined")
            }
            if kind == "mention" {
                let reason = settled["handledReason"]?.stringValue
                let key = reason.map { "mailboxV2Copy.mentionHandled.\($0)" } ?? "mailboxV2Copy.mentionHandled.other"
                return copyStore.hasKey(key) ? t(key) : t("mailboxV2Copy.mentionHandled.other")
            }
            return t("mailboxV2Copy.outcome.closed")
        }()

        if elsewhere {
            return TodoTransientReceipt(
                text: "\(baseLabel) · \(t("mailboxV2Copy.decidedElsewhere"))",
                isError: true
            )
        }
        return TodoTransientReceipt(text: baseLabel, isError: false)
    }

    private func decisionNoticeKey(for seen: DecisionWriteSeen?) -> String {
        guard let seen, !seen.lost, let status = seen.status, status >= 400 else {
            return "mailboxV2Copy.decisionNotice.still_open"
        }
        if status == 401 { return "mailboxV2Copy.decisionNotice.needs_login" }
        if status == 403 { return "mailboxV2Copy.decisionNotice.no_permission" }
        return "mailboxV2Copy.decisionNotice.refused"
    }

    private func replaceSnapshotItem(_ updated: OwnerAttentionItem) {
        if let current = snapshot,
           let idx = current.items.firstIndex(where: { $0.id == updated.id }) {
            var nextItems = current.items
            nextItems[idx] = updated
            snapshot = OwnerAttentionSnapshotV1(
                v: current.v,
                ownerUserId: current.ownerUserId,
                snapshotVersion: current.snapshotVersion,
                generatedAt: current.generatedAt,
                status: current.status,
                sources: current.sources,
                consistency: current.consistency,
                counts: current.counts,
                items: nextItems
            )
            if retainedItemsById[updated.id] != nil {
                retainedItemsById[updated.id] = updated
            }
        } else {
            retainedItemsById[updated.id] = updated
        }
    }

    func executeRoundApprove(roundKey: String, items: [OwnerAttentionItem], client: GatewayClient?) async {
        guard let client else { return }
        let epoch = ensurePairingScope(for: client)
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let plan = deriveRound(for: items, roundKey: roundKey, nowMs: nowMs)
        guard let approve = plan.approve, approve.enabled, !approve.boundRequests.isEmpty else { return }

        var local = roundLocalAsks[roundKey] ?? ApprovalRoundLocalAsk()
        local.approving = true
        roundLocalAsks[roundKey] = local
        defer {
            if epoch == pairingEpoch {
                var next = roundLocalAsks[roundKey] ?? ApprovalRoundLocalAsk()
                next.approving = nil
                roundLocalAsks[roundKey] = next
            }
        }

        // Iterate strictly by proposalId-bound requests; never zip `ids` and `requests` positionally.
        for bound in approve.boundRequests {
            guard epoch == pairingEpoch else { return }
            guard let item = items.first(where: { $0.id == bound.itemId && $0.decision?.approval?.proposalId == bound.proposalId }),
                  let approval = boundApproval(for: item),
                  eligibility(for: item, nowMs: nowMs).canApprove
            else { continue }

            retainedItemsById[item.id] = item
            noticesByItemId.removeValue(forKey: item.id)
            writingItemIds.insert(item.id)
            defer { writingItemIds.remove(item.id) }

            let seen = await sendProducerDecision(
                sourceFeatureId: approval.sourceFeatureId,
                proposalId: approval.proposalId,
                actionId: "approve",
                body: bound.request.body,
                item: item,
                client: client,
                epoch: epoch
            )
            guard epoch == pairingEpoch else { return }

            if seen.isScheduleDrift {
                driftedProposals[approval.proposalId] = originalRecords[approval.proposalId] ?? .null
                receiptsByItemId.removeValue(forKey: item.id)
                await verifyOriginalProducers(for: [item], client: client, expectedEpoch: epoch, expectedSeq: nil)
                continue
            }

            await confirmDecisionOutcome(
                item: item,
                approval: approval,
                intent: "approve",
                seen: seen.writeSeen,
                client: client,
                epoch: epoch,
                refreshAfter: false
            )
        }
        if epoch == pairingEpoch {
            await refresh(client: client, fresh: true)
        }
    }

    func executeRoundRevision(roundKey: String, items: [OwnerAttentionItem], client: GatewayClient?) async {
        guard let client else { return }
        let epoch = ensurePairingScope(for: client)
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let plan = deriveRound(for: items, roundKey: roundKey, nowMs: nowMs)
        guard let rev = plan.revision,
              let req = rev.request,
              let body = req.body,
              let text = body["instruction"]?.stringValue, !text.isEmpty,
              let proposalIds = body["proposalIds"]?.arrayValue?.compactMap(\.stringValue),
              proposalIds.count >= 2
        else { return }

        // Fail closed unless EVERY proposalId in the revision payload is currently verified & native.
        let targetItems = items.filter { item in
            guard let pid = item.decision?.approval?.proposalId else { return false }
            return proposalIds.contains(pid)
        }
        guard targetItems.count == proposalIds.count,
              targetItems.allSatisfy({ eligibility(for: $0, nowMs: nowMs).canRoundRevise })
        else { return }

        var local = roundLocalAsks[roundKey] ?? ApprovalRoundLocalAsk()
        local.sending = true
        roundLocalAsks[roundKey] = local
        let ids = targetItems.map(\.id)
        for id in ids { writingItemIds.insert(id) }
        defer {
            for id in ids { writingItemIds.remove(id) }
            if epoch == pairingEpoch && roundLocalAsks[roundKey]?.sending == true {
                var next = roundLocalAsks[roundKey] ?? ApprovalRoundLocalAsk()
                next.sending = nil
                roundLocalAsks[roundKey] = next
            }
        }
        do {
            _ = try await client.requestRoundProposalRevision(body: body)
            guard epoch == pairingEpoch else { return }
            roundInstructions[roundKey] = ""
            roundLocalAsks[roundKey] = ApprovalRoundLocalAsk(
                sending: nil,
                sent: ApprovalRoundLocalAskSent(text: text, at: Int64(Date().timeIntervalSince1970 * 1000)),
                approving: nil
            )
            await refresh(client: client, fresh: true)
        } catch {
            guard epoch == pairingEpoch else { return }
            // Keep `roundInstructions[roundKey]` intact so user never loses input on failure.
            if let first = targetItems.first {
                receiptsByItemId[first.id] = TodoTransientReceipt(
                    text: AppModel.describe(error),
                    isError: true
                )
            }
        }
    }

    func clearExpired(items: [OwnerAttentionItem], client: GatewayClient?) async {
        guard let client else { return }
        let epoch = ensurePairingScope(for: client)
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        for item in items {
            guard epoch == pairingEpoch else { return }
            guard let approval = boundApproval(for: item),
                  approval.isExpired(at: nowMs),
                  eligibility(for: item, nowMs: nowMs).canReject
            else { continue }

            retainedItemsById[item.id] = item
            noticesByItemId.removeValue(forKey: item.id)
            writingItemIds.insert(item.id)
            defer { writingItemIds.remove(item.id) }

            let seen = await sendProducerDecision(
                sourceFeatureId: approval.sourceFeatureId,
                proposalId: approval.proposalId,
                actionId: "reject",
                body: .object([:]),
                item: item,
                client: client,
                epoch: epoch
            )
            guard epoch == pairingEpoch else { return }

            await confirmDecisionOutcome(
                item: item,
                approval: approval,
                intent: "reject",
                seen: seen.writeSeen,
                client: client,
                epoch: epoch,
                refreshAfter: false
            )
        }
        if epoch == pairingEpoch {
            await refresh(client: client, fresh: true)
        }
    }

    // MARK: - Owner-Attention Actions (@you / Stale / Drafts / Quiet)

    func performAttentionAction(
        _ action: String,
        items: [OwnerAttentionItem],
        needsOwner: Bool? = nil,
        client: GatewayClient?
    ) async {
        guard let client, !items.isEmpty else { return }
        // Mirrors host-attention-store.ts:276-281: refuse duplicate in-flight writes and never re-write
        // an unconfirmed or already-decided item (only undo_ignore / restore_decision bypass the unconfirmed lock).
        let isUndoOrRestore = action == "undo_ignore" || action == "restore_decision"
        if items.contains(where: { writingItemIds.contains($0.id) }) { return }
        if !isUndoOrRestore && items.contains(where: {
            receiptsByItemId[$0.id]?.isUnconfirmed == true || decidedItemIds.contains($0.id)
        }) { return }

        let epoch = ensurePairingScope(for: client)
        let targets = items.map { OwnerAttentionActionTarget(id: $0.id, version: $0.version) }
        for item in items {
            retainedItemsById[item.id] = item
            noticesByItemId.removeValue(forKey: item.id)
            writingItemIds.insert(item.id)
        }
        defer { for item in items { writingItemIds.remove(item.id) } }

        do {
            let req = OwnerAttentionActionRequest(action: action, items: targets, needsOwner: needsOwner)
            let res = try await client.performTodoAction(req)
            guard epoch == pairingEpoch else { return }
            applyAttentionActionResult(action: action, items: items, targets: targets, res: res)
            if res.outcome == "done" || (res.outcome == "not_done" && res.reason == "changed") {
                await refresh(client: client, fresh: false)
            }
        } catch {
            guard epoch == pairingEpoch else { return }
            let receipt = TodoTransientReceipt(
                text: t("mailboxV2Copy.unconfirmedWrite"),
                isError: true,
                isUnconfirmed: true,
                mailboxAction: action,
                targets: targets
            )
            for item in items {
                retainedItemsById[item.id] = item
                receiptsByItemId[item.id] = receipt
            }
        }
    }

    /// Mirrors `applyActionResult` in desktop `host-attention-action-result.ts`.
    private func applyAttentionActionResult(
        action: String,
        items: [OwnerAttentionItem],
        targets: [OwnerAttentionActionTarget],
        res: OwnerAttentionActionResponse
    ) {
        let outcome = res.outcome ?? (res.ok == true ? "done" : "unconfirmed")

        if outcome == "unconfirmed" {
            let receipt = TodoTransientReceipt(
                text: t("mailboxV2Copy.unconfirmedWrite"),
                isError: true,
                isUnconfirmed: true,
                mailboxAction: action,
                targets: targets
            )
            for item in items {
                decidedItemIds.remove(item.id)
                noticesByItemId.removeValue(forKey: item.id)
                retainedItemsById[item.id] = item
                receiptsByItemId[item.id] = receipt
            }
            return
        }

        let readsById = Dictionary(uniqueKeysWithValues: (res.items ?? []).map { ($0.id, $0) })

        if outcome == "not_done" {
            let noticeKey: String = {
                switch res.reason {
                case "changed": return "mailboxV2Copy.decisionNotice.changed"
                case "not_applicable": return "mailboxV2Copy.decisionNotice.not_applicable"
                case "read_failed": return "mailboxV2Copy.decisionNotice.read_failed"
                case "not_landed": return "mailboxV2Copy.decisionNotice.still_open"
                default: return "mailboxV2Copy.decisionNotice.still_open"
                }
            }()
            for item in items {
                if let read = readsById[item.id] {
                    if read.state != "open" {
                        applyItemRead(read, itemId: item.id, itemSnapshot: item)
                        continue
                    }
                    if let updated = read.item {
                        replaceSnapshotItem(updated)
                    }
                }
                clearStillOpen(itemId: item.id, noticeText: t(noticeKey))
            }
            return
        }

        guard outcome == "done" else {
            let receipt = TodoTransientReceipt(
                text: t("mailboxV2Copy.unconfirmedWrite"),
                isError: true,
                isUnconfirmed: true,
                mailboxAction: action,
                targets: targets
            )
            for item in items {
                decidedItemIds.remove(item.id)
                noticesByItemId.removeValue(forKey: item.id)
                retainedItemsById[item.id] = item
                receiptsByItemId[item.id] = receipt
            }
            return
        }

        if action == "mark_seen" {
            return
        }
        if action == "set_verdict" || action == "undo_ignore" || action == "restore_decision" {
            for item in items {
                if let read = readsById[item.id], read.state == "open", let updated = read.item {
                    replaceSnapshotItem(updated)
                }
                clearStillOpen(itemId: item.id, noticeText: nil)
            }
            return
        }

        let doneKey = "mailboxV2Copy.actionDone.\(action)"
        let doneLabel = copyStore.hasKey(doneKey) ? t(doneKey) : t("mailboxV2Copy.actionDone.other")
        let receipt = TodoTransientReceipt(
            text: doneLabel,
            isError: false,
            mailboxAction: action,
            undoId: res.undoId,
            undoAction: (action == "ignore" || action == "mark_done") ? "undo_ignore" : nil,
            targets: targets
        )
        for item in items {
            editingItemIds.remove(item.id)
            decidedItemIds.insert(item.id)
            noticesByItemId.removeValue(forKey: item.id)
            retainedItemsById[item.id] = item
            receiptsByItemId[item.id] = receipt
        }
        if res.undoId != nil {
            lastUndoBanner = receipt
        }
    }

    func undoLastAction(client: GatewayClient?) async {
        guard let client, let banner = lastUndoBanner, let undoId = banner.undoId else { return }
        let epoch = ensurePairingScope(for: client)
        lastUndoBanner = nil
        do {
            let req = OwnerAttentionActionRequest(action: "undo_ignore", items: banner.targets, undoId: undoId)
            let res = try await client.performTodoAction(req)
            guard epoch == pairingEpoch else { return }
            if res.outcome == "done" || (res.outcome == nil && res.ok == true) {
                for target in banner.targets {
                    decidedItemIds.remove(target.id)
                    receiptsByItemId.removeValue(forKey: target.id)
                }
                await refresh(client: client, fresh: false)
            } else {
                errorMessage = t(res.outcome == "unconfirmed" ? "mailboxV2Copy.unconfirmedWrite" : "mailboxV2Copy.decisionNotice.still_open")
            }
        } catch {
            guard epoch == pairingEpoch else { return }
            errorMessage = AppModel.describe(error)
        }
    }

    // MARK: - Draft Full Text

    func loadDraftFullText(threadId: String, client: GatewayClient?) async {
        guard let client else { return }
        let epoch = ensurePairingScope(for: client)
        draftFullText[threadId] = .loading
        do {
            let raw = try await client.fetchConversationDraft(conversationId: threadId)
            guard epoch == pairingEpoch else { return }
            let draft = raw["draft"] ?? raw
            if let text = draft["text"]?.stringValue, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                draftFullText[threadId] = .loaded(text)
            } else {
                draftFullText[threadId] = .gone
            }
        } catch {
            guard epoch == pairingEpoch else { return }
            draftFullText[threadId] = .failed
        }
    }

    // MARK: - Handled / Ignored History (Separate Pagination & Restore)

    static func historyRowKey(_ raw: JSONValue) -> String {
        let ref = raw["decisionRef"]?.stringValue ?? raw["id"]?.stringValue ?? ""
        if let mention = raw["userMention"],
           let msgId = mention["messageId"]?.stringValue, !msgId.isEmpty {
            if let rev = mention["expectedRevision"]?.intValue {
                return "\(ref)::\(msgId)::rev:\(rev)"
            }
            return "\(ref)::\(msgId)"
        }
        return ref
    }

    private static func parseMentionsPage(_ payload: JSONValue, requestedOffset: Int) -> (items: [JSONValue], nextOffset: Int, hasMore: Bool) {
        let items = payload["items"]?.arrayValue ?? []
        let pageOffset = payload["page"]?["offset"]?.intValue ?? payload["offset"]?.intValue ?? requestedOffset
        let nextOffset = pageOffset + items.count
        let hasMore: Bool = {
            if let explicit = payload["page"]?["hasMore"]?.boolValue { return explicit }
            if let total = payload["totalCount"]?.intValue { return nextOffset < total }
            return false
        }()
        return (items, nextOffset, hasMore)
    }

    func loadHandledHistory(client: GatewayClient?, showIgnored: Bool = false) async {
        guard let client else { return }
        let epoch = ensurePairingScope(for: client)
        historySeq += 1
        let seq = historySeq
        historyLoading = true
        historyError = nil
        historyActionError = nil
        historyPreparing = false
        defer {
            if epoch == pairingEpoch && seq == historySeq {
                historyLoading = false
            }
        }

        if showIgnored {
            do {
                let raw = try await client.fetchHandledMentions(
                    personalView: "ignored",
                    mentionPeriod: "all",
                    offset: 0,
                    limit: 20
                )
                guard epoch == pairingEpoch && seq == historySeq else { return }
                let parsed = Self.parseMentionsPage(raw, requestedOffset: 0)
                ignoredItems = parsed.items
                ignoredItemsNextOffset = parsed.nextOffset
                ignoredItemsHasMore = parsed.hasMore
            } catch {
                guard epoch == pairingEpoch && seq == historySeq else { return }
                historyError = AppModel.describe(error)
            }
            return
        }

        async let settledTask: Result<ApprovalHistoryPageResult, Error> = {
            do { return .success(try await client.fetchApprovalHistoryPage(limit: 30)) }
            catch { return .failure(error) }
        }()
        async let mentionsTask: Result<JSONValue, Error> = {
            do {
                return .success(try await client.fetchHandledMentions(
                    personalView: "visible",
                    mentionPeriod: "handled",
                    offset: 0,
                    limit: 20
                ))
            } catch {
                return .failure(error)
            }
        }()

        let settledResult = await settledTask
        let mentionsResult = await mentionsTask
        guard epoch == pairingEpoch && seq == historySeq else { return }

        switch settledResult {
        case .success(let result):
            switch result {
            case .ready(let page):
                historyPage = page
                historyItems = page.items
                historyPreparing = false
            case .preparing:
                historyPreparing = true
            }
        case .failure(let error):
            historyError = AppModel.describe(error)
        }

        switch mentionsResult {
        case .success(let raw):
            let parsed = Self.parseMentionsPage(raw, requestedOffset: 0)
            handledMentions = parsed.items
            handledMentionsNextOffset = parsed.nextOffset
            handledMentionsHasMore = parsed.hasMore
        case .failure(let error):
            if historyError == nil && historyItems.isEmpty {
                historyError = AppModel.describe(error)
            }
        }
    }

    func loadMoreHandledHistory(client: GatewayClient?, showIgnored: Bool = false) async {
        guard let client else { return }
        if showIgnored {
            await loadMoreIgnoredItems(client: client)
            return
        }
        let hasMoreSettled = historyPage?.page.hasMore == true && historyPage?.page.nextCursor != nil
        if hasMoreSettled {
            await loadMoreSettledApprovals(client: client)
        }
        if handledMentionsHasMore {
            await loadMoreHandledMentions(client: client)
        }
    }

    func loadMoreSettledApprovals(client: GatewayClient?) async {
        guard let client,
              !historyLoadingMore,
              let cursor = historyPage?.page.nextCursor,
              historyPage?.page.hasMore == true
        else { return }
        let epoch = ensurePairingScope(for: client)
        let seq = historySeq
        historyLoadingMore = true
        defer {
            if epoch == pairingEpoch { historyLoadingMore = false }
        }
        do {
            let result = try await client.fetchApprovalHistoryPage(limit: 30, cursor: cursor)
            guard epoch == pairingEpoch && seq == historySeq else { return }
            if case .ready(let page) = result {
                historyPage = page
                let existingIds = Set(historyItems.map(\.id))
                historyItems.append(contentsOf: page.items.filter { !existingIds.contains($0.id) })
            }
        } catch {
            guard epoch == pairingEpoch && seq == historySeq else { return }
            historyError = AppModel.describe(error)
        }
    }

    func loadMoreHandledMentions(client: GatewayClient?) async {
        guard let client, !handledMentionsLoadingMore, handledMentionsHasMore else { return }
        let epoch = ensurePairingScope(for: client)
        let seq = historySeq
        let offset = handledMentionsNextOffset
        handledMentionsLoadingMore = true
        defer {
            if epoch == pairingEpoch { handledMentionsLoadingMore = false }
        }
        do {
            let raw = try await client.fetchHandledMentions(
                personalView: "visible",
                mentionPeriod: "handled",
                offset: offset,
                limit: 20
            )
            guard epoch == pairingEpoch && seq == historySeq else { return }
            let parsed = Self.parseMentionsPage(raw, requestedOffset: offset)
            let existing = Set(handledMentions.map(Self.historyRowKey))
            let fresh = parsed.items.filter { !existing.contains(Self.historyRowKey($0)) }
            handledMentions.append(contentsOf: fresh)
            handledMentionsNextOffset = parsed.nextOffset
            handledMentionsHasMore = parsed.hasMore && !parsed.items.isEmpty
        } catch {
            guard epoch == pairingEpoch && seq == historySeq else { return }
            historyError = AppModel.describe(error)
        }
    }

    func loadMoreIgnoredItems(client: GatewayClient?) async {
        guard let client, !ignoredItemsLoadingMore, ignoredItemsHasMore else { return }
        let epoch = ensurePairingScope(for: client)
        let seq = historySeq
        let offset = ignoredItemsNextOffset
        ignoredItemsLoadingMore = true
        defer {
            if epoch == pairingEpoch { ignoredItemsLoadingMore = false }
        }
        do {
            let raw = try await client.fetchHandledMentions(
                personalView: "ignored",
                mentionPeriod: "all",
                offset: offset,
                limit: 20
            )
            guard epoch == pairingEpoch && seq == historySeq else { return }
            let parsed = Self.parseMentionsPage(raw, requestedOffset: offset)
            let existing = Set(ignoredItems.map(Self.historyRowKey))
            let fresh = parsed.items.filter { !existing.contains(Self.historyRowKey($0)) }
            ignoredItems.append(contentsOf: fresh)
            ignoredItemsNextOffset = parsed.nextOffset
            ignoredItemsHasMore = parsed.hasMore && !parsed.items.isEmpty
        } catch {
            guard epoch == pairingEpoch && seq == historySeq else { return }
            historyError = AppModel.describe(error)
        }
    }

    /// Clears local decided/receipt/retained/undo state for items explicitly restored back onto To-do.
    private func clearLocalAttentionResult(for ids: Set<String>) {
        guard !ids.isEmpty else { return }
        for id in ids {
            decidedItemIds.remove(id)
            receiptsByItemId.removeValue(forKey: id)
            retainedItemsById.removeValue(forKey: id)
            pendingAttempts.removeValue(forKey: id)
            writeSeenByItemId.removeValue(forKey: id)
            noticesByItemId.removeValue(forKey: id)
        }
        if let banner = lastUndoBanner, banner.targets.contains(where: { ids.contains($0.id) }) {
            let remaining = banner.targets.filter { !ids.contains($0.id) }
            if remaining.isEmpty {
                lastUndoBanner = nil
            } else {
                lastUndoBanner = TodoTransientReceipt(
                    text: banner.text,
                    isError: banner.isError,
                    isUnconfirmed: banner.isUnconfirmed,
                    mailboxAction: banner.mailboxAction,
                    undoId: banner.undoId,
                    undoAction: banner.undoAction,
                    targets: remaining
                )
            }
        }
    }

    /// Put a handled `@` mention back on To-do via `POST /v1/todo/history/mentions/restore`.
    func restoreHandledMention(raw: JSONValue, client: GatewayClient?) async {
        guard let client,
              let mention = raw["userMention"],
              mention["handled"]?.boolValue == true,
              let threadId = mention["threadId"]?.stringValue, !threadId.isEmpty,
              let messageId = mention["messageId"]?.stringValue, !messageId.isEmpty,
              let expectedRevision = mention["expectedRevision"]?.intValue
        else { return }
        let key = Self.historyRowKey(raw)
        let epoch = ensurePairingScope(for: client)
        restoringHistoryKeys.insert(key)
        historyActionError = nil
        defer { restoringHistoryKeys.remove(key) }
        do {
            _ = try await client.restoreHandledMention(
                threadId: threadId,
                messageId: messageId,
                expectedRevision: expectedRevision
            )
            guard epoch == pairingEpoch else { return }
            restoredHistoryKeys.insert(key)
            // Host `domains/home/requests.ts` uses stable `mention:<messageId>` ids: clear any prior local
            // "handled" result/receipt/undo for this mention so the restored open item is immediately actionable.
            var clearedIds: Set<String> = ["mention:\(messageId)"]
            for candidate in (snapshot?.items ?? []) + Array(retainedItemsById.values) {
                if candidate.mention?.messageId == messageId && (candidate.threadId == nil || candidate.threadId == threadId) {
                    clearedIds.insert(candidate.id)
                }
            }
            clearLocalAttentionResult(for: clearedIds)
            await refresh(client: client, fresh: false)
        } catch let error as GatewayError {
            guard epoch == pairingEpoch else { return }
            if case .http(409, _, _) = error {
                historyActionError = t("mailboxEntryCopy.mentionRestoreChanged")
            } else {
                historyActionError = t("mailboxEntryCopy.mentionRestoreFailed")
            }
        } catch {
            guard epoch == pairingEpoch else { return }
            historyActionError = t("mailboxEntryCopy.mentionRestoreFailed")
        }
    }

    /// Put an ignored decision back on To-do via `POST /v1/todo/actions` (`restore_decision`).
    func restoreIgnoredDecision(raw: JSONValue, client: GatewayClient?) async {
        guard let client, raw["preferenceCoordinate"] != nil else { return }
        let itemId: String? = {
            if let approval = raw["approval"],
               let feature = approval["sourceFeatureId"]?.stringValue,
               let pid = approval["proposalId"]?.stringValue {
                return "approval:\(feature):\(pid)"
            }
            return raw["decisionRef"]?.stringValue
        }()
        guard let itemId, !itemId.isEmpty else { return }
        let key = Self.historyRowKey(raw)
        let epoch = ensurePairingScope(for: client)
        restoringHistoryKeys.insert(key)
        historyActionError = nil
        defer { restoringHistoryKeys.remove(key) }
        do {
            let req = OwnerAttentionActionRequest(
                action: "restore_decision",
                items: [OwnerAttentionActionTarget(id: itemId, version: "")]
            )
            let res = try await client.performTodoAction(req)
            guard epoch == pairingEpoch else { return }
            if res.outcome == "done" || (res.outcome == nil && res.ok == true) {
                restoredHistoryKeys.insert(key)
                ignoredItems.removeAll { Self.historyRowKey($0) == key }
                clearLocalAttentionResult(for: [itemId])
                await refresh(client: client, fresh: false)
            } else {
                historyActionError = t(res.outcome == "unconfirmed" ? "mailboxV2Copy.unconfirmedWrite" : "mailboxV2Copy.decisionNotice.still_open")
            }
        } catch {
            guard epoch == pairingEpoch else { return }
            historyActionError = AppModel.describe(error)
        }
    }
}
