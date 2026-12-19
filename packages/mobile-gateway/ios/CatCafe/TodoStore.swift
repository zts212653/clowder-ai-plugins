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

struct TodoTransientReceipt: Equatable {
    let text: String
    let isError: Bool
    let undoId: String?
    let undoAction: String?
    let targets: [OwnerAttentionActionTarget]
}

/// Authoritative mobile To-do state matching desktop `HostAttentionStore` + `MailboxV2Panel`:
/// - Reads lossless `OwnerAttentionSnapshotV1` from `GET /v1/todo` (never substituting Home's truncated model).
/// - Reads `ApprovalProducerManifestEntry` from `GET /v1/approval-hub/pending` for runtime `cardContractVersion` gating.
/// - Re-reads original producer records (F128 / F139 / F221) before enabling write buttons.
/// - Fetches runtime desktop copy from `GET /v1/ui/shell-copy` (ETag/304) with bundled fallback & zh/en switching.
@MainActor
@Observable
final class TodoStore {
    let copyStore: ShellCopyStore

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
    private(set) var driftedProposalIds: Set<String> = []

    /// Per-card F128 local edits (project / group / pin / memberEfforts).
    var f128Drafts: [String: ThreadApproveDraft] = [:]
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
    /// Items settled during the current panel opening; kept visible with receipts until panel closes.
    private(set) var decidedItemIds: Set<String> = []
    private(set) var receiptsByItemId: [String: TodoTransientReceipt] = [:]
    private(set) var lastUndoBanner: TodoTransientReceipt?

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
    private(set) var ignoredItems: [JSONValue] = []

    private var refreshTask: Task<Void, Never>?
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
        copyStore.text(key, args: args, language: language)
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
        snapshot = nil
        manifest = []
        attentionGroups = []
        catsMetadata = []
        loading = false
        errorMessage = nil
        hostCopyOlderFallback = false
        originalRecords = [:]
        verifiedProposalIds = []
        driftedProposalIds = []
        f128Drafts = [:]
        f128Instructions = [:]
        roundInstructions = [:]
        roundLocalAsks = [:]
        revisionSentProposalIds = []
        revisionSendingProposalIds = []
        writingItemIds = []
        decidedItemIds = []
        receiptsByItemId = [:]
        lastUndoBanner = nil
        draftFullText = [:]
        historyPage = nil
        historyItems = []
        historyLoading = false
        historyPreparing = false
        historyLoadingMore = false
        historyError = nil
        handledMentions = []
        ignoredItems = []
        lastAppliedSnapshotVersion = -1
    }

    func onPanelClose() {
        decidedItemIds = []
        receiptsByItemId = [:]
        lastUndoBanner = nil
    }

    // MARK: - Runtime Refresh

    func syncRuntimeCopy(client: GatewayClient?) async {
        guard let client else { return }
        do {
            let result = try await client.fetchShellCopy(ifNoneMatch: copyStore.currentETag)
            switch result {
            case .updated(let table, let etag):
                copyStore.updateRuntime(table, etag: etag)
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
        loading = snapshot == nil
        errorMessage = nil
        defer { loading = false }

        async let copyTask: Void = syncRuntimeCopy(client: client)
        async let todoTask: OwnerAttentionSnapshotV1 = client.fetchTodo(fresh: fresh)
        async let hubTask: ApprovalHubPendingResponse? = try? client.fetchApprovalHubPending()
        async let groupsTask: ThreadAttentionConfigResponse? = try? client.fetchThreadAttentionConfig()
        async let catsTask: [HostCatMetadata]? = try? client.fetchCatsMetadata()

        _ = await copyTask
        do {
            let next = try await todoTask
            if fresh || next.snapshotVersion >= lastAppliedSnapshotVersion {
                lastAppliedSnapshotVersion = next.snapshotVersion
                snapshot = next
            }
        } catch {
            errorMessage = AppModel.describe(error)
        }

        if let hub = await hubTask {
            manifest = hub.manifest
        }
        if let groups = await groupsTask {
            attentionGroups = groups.groups
        }
        if let cats = await catsTask {
            catsMetadata = cats
        }

        if let current = snapshot {
            await verifyOriginalProducers(for: current.items, client: client)
        }
    }

    /// Re-reads original producer GET records for Batch 1 approvals (F128 / F139 / F221)
    /// so write buttons are never authorized from Hub summaries alone.
    func verifyOriginalProducers(for items: [OwnerAttentionItem], client: GatewayClient) async {
        let approvals = items.compactMap { $0.decision?.approval }
        let uniqueByKey: [(producerId: String, proposalId: String)] = {
            var seen = Set<String>()
            var out: [(String, String)] = []
            for a in approvals {
                let k = "\(a.sourceFeatureId):\(a.proposalId)"
                guard !seen.contains(k), ApprovalCardVersionGate.canRenderNatively(producerId: a.sourceFeatureId, manifest: manifest) else { continue }
                seen.insert(k)
                out.append((a.sourceFeatureId, a.proposalId))
            }
            return out
        }()

        await withTaskGroup(of: (String, JSONValue?)?.self) { group in
            for entry in uniqueByKey {
                group.addTask {
                    do {
                        switch entry.producerId {
                        case "F128":
                            let record = try await client.fetchThreadProposal(id: entry.proposalId)
                            return (entry.proposalId, record)
                        case "F139":
                            let record = try await client.fetchScheduleProposal(id: entry.proposalId)
                            return (entry.proposalId, record)
                        case "F221":
                            let record = try await client.fetchTasteProposal(id: entry.proposalId)
                            return (entry.proposalId, record)
                        default:
                            return nil
                        }
                    } catch {
                        return (entry.proposalId, nil)
                    }
                }
            }
            for await result in group {
                guard let (proposalId, record) = result else { continue }
                if let record {
                    originalRecords[proposalId] = record
                    verifiedProposalIds.insert(proposalId)
                } else {
                    verifiedProposalIds.remove(proposalId)
                }
            }
        }
    }

    func deriveCard(for item: OwnerAttentionItem, nowMs: Int64, knownHandles: [String]) -> ApprovalCardDerivation? {
        guard let approval = item.decision?.approval else { return nil }
        let proposalId = approval.proposalId
        let original = originalRecords[proposalId]
        let verified = verifiedProposalIds.contains(proposalId)
        let ui = ApprovalCardUIState(
            verified: verified,
            now: nowMs,
            writeBlocked: writingItemIds.contains(item.id) || decidedItemIds.contains(item.id),
            busy: writingItemIds.contains(item.id),
            instruction: f128Instructions[proposalId],
            revisionSending: revisionSendingProposalIds.contains(proposalId),
            revisionSent: revisionSentProposalIds.contains(proposalId),
            drifted: driftedProposalIds.contains(proposalId),
            knownHandles: knownHandles
        )
        let input = ApprovalCardContractInput(
            name: proposalId,
            item: approval,
            original: original,
            ui: ui,
            draft: f128Drafts[proposalId]
        )
        return ApprovalCardContract.deriveForApp(input: input, manifest: manifest)
    }

    func deriveRound(for items: [OwnerAttentionItem], roundKey: String) -> ApprovalRoundDerivation {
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
        return ApprovalCardContract.deriveRound(input)
    }

    // MARK: - Single Card & Round Execution

    func executeCardAction(_ action: ApprovalContractAction, for item: OwnerAttentionItem, client: GatewayClient?) async {
        guard let client, action.enabled, let approval = item.decision?.approval else { return }
        let proposalId = approval.proposalId
        writingItemIds.insert(item.id)
        if action.id == "request-revision" {
            revisionSendingProposalIds.insert(proposalId)
        }
        defer {
            writingItemIds.remove(item.id)
            revisionSendingProposalIds.remove(proposalId)
        }

        do {
            switch (approval.sourceFeatureId, action.id) {
            case ("F128", "approve"):
                _ = try await client.approveThreadProposal(id: proposalId, body: action.request.body ?? .object([:]))
            case ("F128", "reject"):
                _ = try await client.rejectThreadProposal(id: proposalId, body: action.request.body ?? .object([:]))
            case ("F128", "request-revision"):
                _ = try await client.requestThreadProposalRevision(id: proposalId, body: action.request.body ?? .object([:]))
                revisionSentProposalIds.insert(proposalId)
                f128Instructions[proposalId] = ""
                receiptsByItemId[item.id] = TodoTransientReceipt(
                    text: t("mailboxV2RoundCopy.waitingNew"),
                    isError: false,
                    undoId: nil,
                    undoAction: nil,
                    targets: []
                )
                await refresh(client: client, fresh: true)
                return
            case ("F139", "approve"):
                _ = try await client.approveScheduleProposal(id: proposalId, body: action.request.body ?? .object([:]))
            case ("F139", "reject"):
                _ = try await client.rejectScheduleProposal(id: proposalId, body: action.request.body ?? .object([:]))
            case ("F221", "approve"):
                let digest = action.request.body?["decisionDigest"]?.stringValue
                _ = try await client.approveTasteProposal(id: proposalId, decisionDigest: digest)
            case ("F221", "reject"):
                _ = try await client.rejectTasteProposal(id: proposalId)
            default:
                return
            }

            // Re-read authoritative producer record & item state to confirm real outcome.
            await confirmDecisionOutcome(item: item, approval: approval, intent: action.id, client: client)
        } catch {
            receiptsByItemId[item.id] = TodoTransientReceipt(
                text: AppModel.describe(error),
                isError: true,
                undoId: nil,
                undoAction: nil,
                targets: []
            )
            // Re-read on error to reflect host truth (e.g. decided elsewhere or drifted).
            await verifyOriginalProducers(for: [item], client: client)
        }
    }

    private func confirmDecisionOutcome(
        item: OwnerAttentionItem,
        approval: ApprovalHubItem,
        intent: String,
        client: GatewayClient
    ) async {
        await verifyOriginalProducers(for: [item], client: client)
        let attempt = OwnerAttentionAttemptQuery(
            intent: (intent == "approve" || intent == "reject") ? intent : nil,
            decisionDigest: approval.detail["decisionDigest"]?.stringValue
        )
        let read = try? await client.fetchTodoItem(id: item.id, attempt: attempt)
        if let read {
            if read.state == "settled" || read.attempt?.outcome == "done" {
                decidedItemIds.insert(item.id)
                let label = intent == "approve" ? t("approvalResultLineCopy.resolutions.accepted") : t("approvalResultLineCopy.resolutions.rejected")
                receiptsByItemId[item.id] = TodoTransientReceipt(text: label, isError: false, undoId: nil, undoAction: nil, targets: [])
            } else if read.attempt?.outcome == "unconfirmed" || read.state == "unknown" {
                receiptsByItemId[item.id] = TodoTransientReceipt(text: t("mailboxV2Copy.unconfirmedWrite"), isError: true, undoId: nil, undoAction: nil, targets: [])
            } else if read.attempt?.reason == "decided_otherwise" {
                decidedItemIds.insert(item.id)
                receiptsByItemId[item.id] = TodoTransientReceipt(text: t("mailboxV2Copy.decidedElsewhere"), isError: false, undoId: nil, undoAction: nil, targets: [])
            } else {
                decidedItemIds.insert(item.id)
                let label = intent == "approve" ? t("approvalResultLineCopy.resolutions.accepted") : t("approvalResultLineCopy.resolutions.rejected")
                receiptsByItemId[item.id] = TodoTransientReceipt(text: label, isError: false, undoId: nil, undoAction: nil, targets: [])
            }
        } else {
            decidedItemIds.insert(item.id)
            let label = intent == "approve" ? t("approvalResultLineCopy.resolutions.accepted") : t("approvalResultLineCopy.resolutions.rejected")
            receiptsByItemId[item.id] = TodoTransientReceipt(text: label, isError: false, undoId: nil, undoAction: nil, targets: [])
        }
        await refresh(client: client, fresh: true)
    }

    func executeRoundApprove(roundKey: String, items: [OwnerAttentionItem], client: GatewayClient?) async {
        guard let client else { return }
        let plan = deriveRound(for: items, roundKey: roundKey)
        guard let approve = plan.approve, approve.enabled else { return }
        var local = roundLocalAsks[roundKey] ?? ApprovalRoundLocalAsk()
        local.approving = true
        roundLocalAsks[roundKey] = local
        defer {
            var next = roundLocalAsks[roundKey] ?? ApprovalRoundLocalAsk()
            next.approving = nil
            roundLocalAsks[roundKey] = next
        }
        for (idx, req) in approve.requests.enumerated() {
            let proposalId = approve.ids.indices.contains(idx) ? approve.ids[idx] : nil
            let item = items.first(where: { $0.decision?.approval?.proposalId == proposalId })
            if let item { writingItemIds.insert(item.id) }
            defer { if let item { writingItemIds.remove(item.id) } }
            do {
                let featureId = item?.decision?.approval?.sourceFeatureId ?? plan.producerId
                if featureId == "F128", let proposalId {
                    _ = try await client.approveThreadProposal(id: proposalId, body: req.body ?? .object([:]))
                } else if featureId == "F139", let proposalId {
                    _ = try await client.approveScheduleProposal(id: proposalId, body: req.body ?? .object([:]))
                }
                if let item {
                    decidedItemIds.insert(item.id)
                    receiptsByItemId[item.id] = TodoTransientReceipt(
                        text: t("approvalResultLineCopy.resolutions.accepted"),
                        isError: false,
                        undoId: nil,
                        undoAction: nil,
                        targets: []
                    )
                }
            } catch {
                if let item {
                    receiptsByItemId[item.id] = TodoTransientReceipt(
                        text: AppModel.describe(error),
                        isError: true,
                        undoId: nil,
                        undoAction: nil,
                        targets: []
                    )
                }
            }
        }
        await refresh(client: client, fresh: true)
    }

    func executeRoundRevision(roundKey: String, items: [OwnerAttentionItem], client: GatewayClient?) async {
        guard let client else { return }
        let plan = deriveRound(for: items, roundKey: roundKey)
        guard let rev = plan.revision,
              let req = rev.request,
              let body = req.body,
              let text = body["instruction"]?.stringValue, !text.isEmpty
        else { return }
        var local = roundLocalAsks[roundKey] ?? ApprovalRoundLocalAsk()
        local.sending = true
        roundLocalAsks[roundKey] = local
        let ids = items.map(\.id)
        for id in ids { writingItemIds.insert(id) }
        defer {
            for id in ids { writingItemIds.remove(id) }
            if roundLocalAsks[roundKey]?.sending == true {
                var next = roundLocalAsks[roundKey] ?? ApprovalRoundLocalAsk()
                next.sending = nil
                roundLocalAsks[roundKey] = next
            }
        }
        do {
            _ = try await client.requestRoundProposalRevision(body: body)
            roundInstructions[roundKey] = ""
            roundLocalAsks[roundKey] = ApprovalRoundLocalAsk(
                sending: nil,
                sent: ApprovalRoundLocalAskSent(text: text, at: Int64(Date().timeIntervalSince1970 * 1000)),
                approving: nil
            )
            await refresh(client: client, fresh: true)
        } catch {
            if let first = items.first {
                receiptsByItemId[first.id] = TodoTransientReceipt(
                    text: AppModel.describe(error),
                    isError: true,
                    undoId: nil,
                    undoAction: nil,
                    targets: []
                )
            }
        }
    }

    func clearExpired(items: [OwnerAttentionItem], client: GatewayClient?) async {
        guard let client else { return }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        for item in items {
            guard let approval = item.decision?.approval,
                  approval.isExpired(at: nowMs),
                  ApprovalCardVersionGate.canRenderNatively(producerId: approval.sourceFeatureId, manifest: manifest)
            else { continue }
            writingItemIds.insert(item.id)
            defer { writingItemIds.remove(item.id) }
            do {
                switch approval.sourceFeatureId {
                case "F128":
                    _ = try await client.rejectThreadProposal(id: approval.proposalId)
                case "F139":
                    _ = try await client.rejectScheduleProposal(id: approval.proposalId)
                case "F221":
                    _ = try await client.rejectTasteProposal(id: approval.proposalId)
                default:
                    continue
                }
                decidedItemIds.insert(item.id)
                receiptsByItemId[item.id] = TodoTransientReceipt(
                    text: t("approvalResultLineCopy.resolutions.rejected"),
                    isError: false,
                    undoId: nil,
                    undoAction: nil,
                    targets: []
                )
            } catch {
                receiptsByItemId[item.id] = TodoTransientReceipt(
                    text: AppModel.describe(error),
                    isError: true,
                    undoId: nil,
                    undoAction: nil,
                    targets: []
                )
            }
        }
        await refresh(client: client, fresh: true)
    }

    // MARK: - Owner-Attention Actions (@you / Stale / Drafts / Quiet)

    func performAttentionAction(
        _ action: String,
        items: [OwnerAttentionItem],
        needsOwner: Bool? = nil,
        client: GatewayClient?
    ) async {
        guard let client, !items.isEmpty else { return }
        let targets = items.map { OwnerAttentionActionTarget(id: $0.id, version: $0.version) }
        for item in items { writingItemIds.insert(item.id) }
        defer { for item in items { writingItemIds.remove(item.id) } }

        do {
            let req = OwnerAttentionActionRequest(action: action, items: targets, needsOwner: needsOwner)
            let res = try await client.performTodoAction(req)
            let doneKey = "mailboxV2Copy.actionDone.\(action)"
            let doneLabel = copyStore.hasKey(doneKey) ? t(doneKey) : t("mailboxV2Copy.actionDone.other")
            let receipt = TodoTransientReceipt(
                text: doneLabel,
                isError: false,
                undoId: res.undoId,
                undoAction: (action == "ignore" || action == "mark_done") ? "undo_ignore" : nil,
                targets: targets
            )
            for item in items {
                decidedItemIds.insert(item.id)
                receiptsByItemId[item.id] = receipt
            }
            if res.undoId != nil {
                lastUndoBanner = receipt
            }
            await refresh(client: client, fresh: false)
        } catch {
            let receipt = TodoTransientReceipt(text: AppModel.describe(error), isError: true, undoId: nil, undoAction: nil, targets: targets)
            for item in items { receiptsByItemId[item.id] = receipt }
        }
    }

    func undoLastAction(client: GatewayClient?) async {
        guard let client, let banner = lastUndoBanner, let undoId = banner.undoId else { return }
        lastUndoBanner = nil
        do {
            let req = OwnerAttentionActionRequest(action: "undo_ignore", items: banner.targets, undoId: undoId)
            _ = try await client.performTodoAction(req)
            for target in banner.targets {
                decidedItemIds.remove(target.id)
                receiptsByItemId.removeValue(forKey: target.id)
            }
            await refresh(client: client, fresh: false)
        } catch {
            errorMessage = AppModel.describe(error)
        }
    }

    // MARK: - Draft Full Text

    func loadDraftFullText(threadId: String, client: GatewayClient?) async {
        guard let client else { return }
        draftFullText[threadId] = .loading
        do {
            let raw = try await client.fetchConversationDraft(conversationId: threadId)
            let draft = raw["draft"] ?? raw
            if let text = draft["text"]?.stringValue, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                draftFullText[threadId] = .loaded(text)
            } else {
                draftFullText[threadId] = .gone
            }
        } catch {
            draftFullText[threadId] = .failed
        }
    }

    // MARK: - Handled / Ignored History

    func loadHandledHistory(client: GatewayClient?, showIgnored: Bool = false) async {
        guard let client else { return }
        historyLoading = true
        historyError = nil
        historyPreparing = false
        defer { historyLoading = false }

        async let settledTask: ApprovalHistoryPageResult = client.fetchApprovalHistoryPage(limit: 30)
        async let mentionsTask: JSONValue? = try? client.fetchHandledMentions(
            personalView: showIgnored ? "ignored" : "visible",
            mentionPeriod: showIgnored ? "all" : "handled",
            offset: 0,
            limit: 20
        )

        do {
            let result = try await settledTask
            switch result {
            case .ready(let page):
                historyPage = page
                historyItems = page.items
                historyPreparing = false
            case .preparing:
                historyPreparing = true
            }
        } catch {
            historyError = AppModel.describe(error)
        }

        if let m = await mentionsTask {
            let list = m["items"]?.arrayValue ?? []
            if showIgnored {
                ignoredItems = list
            } else {
                handledMentions = list
            }
        }
    }

    func loadMoreHandledHistory(client: GatewayClient?) async {
        guard let client,
              !historyLoadingMore,
              let cursor = historyPage?.page.nextCursor,
              historyPage?.page.hasMore == true
        else { return }
        historyLoadingMore = true
        defer { historyLoadingMore = false }
        do {
            let result = try await client.fetchApprovalHistoryPage(limit: 30, cursor: cursor)
            if case .ready(let page) = result {
                historyPage = page
                let existingIds = Set(historyItems.map(\.id))
                historyItems.append(contentsOf: page.items.filter { !existingIds.contains($0.id) })
            }
        } catch {
            historyError = AppModel.describe(error)
        }
    }
}
