import Foundation

/// Mailbox first-layer groups in desktop display order (`packages/shared/src/types/owner-attention.ts`).
public enum OwnerAttentionGroup: String, Codable, Sendable, CaseIterable, Hashable {
    case decisions
    case other
    case mentions
    case staleMentions = "stale_mentions"
    case drafts
    case reminders
    case quiet
}

public struct OwnerAttentionSourceState: Codable, Sendable, Hashable {
    public let status: String
    public let exhaustiveness: String

    public init(status: String, exhaustiveness: String) {
        self.status = status
        self.exhaustiveness = exhaustiveness
    }
}

public struct OwnerAttentionSources: Codable, Sendable, Hashable {
    public let decisions: OwnerAttentionSourceState
    public let mentions: OwnerAttentionSourceState
    public let asks: OwnerAttentionSourceState
    public let drafts: OwnerAttentionSourceState
    public let reminders: OwnerAttentionSourceState
}

public struct OwnerAttentionConsistency: Codable, Sendable, Hashable {
    public let state: String
    public let reasons: [String]
}

public struct OwnerAttentionBadgeCount: Codable, Sendable, Hashable {
    public let count: Int?
    public let known: Int
}

public struct OwnerAttentionCounts: Codable, Sendable, Hashable {
    public let badge: OwnerAttentionBadgeCount
    public let groups: [String: Int]

    public func count(for group: OwnerAttentionGroup) -> Int {
        groups[group.rawValue] ?? 0
    }
}

public struct OwnerAttentionHomePlacement: Codable, Sendable, Hashable {
    public let list: String
    public let staleSince: Int64?
}

public struct ApprovalMaterialization: Codable, Sendable, Hashable {
    public let state: String
    public let detail: String?
    public let updatedAt: Int64?

    public init(state: String, detail: String? = nil, updatedAt: Int64? = nil) {
        self.state = state
        self.detail = detail
        self.updatedAt = updatedAt
    }
}

public struct ApprovalRoundAnswer: Codable, Sendable, Hashable {
    public let count: Int
    public let at: Int64
}

public struct ApprovalRoundAsk: Codable, Sendable, Hashable {
    public let messageId: String
    public let instruction: String
    public let requestedAt: Int64
    public let answer: ApprovalRoundAnswer?
}

public struct ApprovalRoundReplaced: Codable, Sendable, Hashable {
    public let proposalId: String?
    public let ask: ApprovalRoundAsk?
    public let before: [String: JSONValue]?
}

public struct ApprovalRoundInfo: Codable, Sendable, Hashable {
    public let key: String
    public let ask: ApprovalRoundAsk?
    public let replaced: ApprovalRoundReplaced?
}

public struct ApprovalCardCoordinate: Codable, Sendable, Hashable {
    public let threadId: String
    public let messageId: String
}

public struct ApprovalNavigation: Codable, Sendable, Hashable {
    public let state: String
    public let originRef: JSONValue?
    public let approvalCardRef: ApprovalCardCoordinate?
    public let legacyThreadId: String?

    public var threadId: String? {
        if state == "anchored" {
            if let t = originRef?["threadId"]?.stringValue, !t.isEmpty { return t }
            return approvalCardRef?.threadId
        }
        if state == "legacy_unanchored" {
            return legacyThreadId
        }
        return nil
    }
}

/// Lossless `ApprovalHubItem` matching `packages/shared/src/types/approval-hub.ts`.
/// `ownerUserId` is optional because `UnifiedAttentionItemV1.approval` inherits `ownerUserId` from the parent snapshot.
public struct ApprovalHubItem: Codable, Sendable, Hashable {
    public let proposalId: String
    public let sourceFeatureId: String
    public let ownerUserId: String?
    public let requesterCatId: String
    public let createdAt: Int64
    public let expiresAt: Int64?
    public let inlineApprovable: Bool
    public let decisionMode: String?
    public let summary: String
    public let detail: [String: JSONValue]
    public let navigation: ApprovalNavigation
    public let resolution: String
    public let materialization: ApprovalMaterialization
    public let round: ApprovalRoundInfo?

    public init(
        proposalId: String,
        sourceFeatureId: String,
        ownerUserId: String?,
        requesterCatId: String,
        createdAt: Int64,
        expiresAt: Int64?,
        inlineApprovable: Bool,
        decisionMode: String?,
        summary: String,
        detail: [String: JSONValue],
        navigation: ApprovalNavigation,
        resolution: String,
        materialization: ApprovalMaterialization,
        round: ApprovalRoundInfo?
    ) {
        self.proposalId = proposalId
        self.sourceFeatureId = sourceFeatureId
        self.ownerUserId = ownerUserId
        self.requesterCatId = requesterCatId
        self.createdAt = createdAt
        self.expiresAt = expiresAt
        self.inlineApprovable = inlineApprovable
        self.decisionMode = decisionMode
        self.summary = summary
        self.detail = detail
        self.navigation = navigation
        self.resolution = resolution
        self.materialization = materialization
        self.round = round
    }

    /// Rebinds the outer snapshot's `ownerUserId` onto a host-projected `decision.approval`
    /// (`companion-decision-items.ts` strips `ownerUserId` onto the outer snapshot).
    /// Preserves any already-present `ownerUserId` so mismatched-owner checks stay strict.
    public func withBoundOwner(_ snapshotOwnerUserId: String) -> ApprovalHubItem {
        guard ownerUserId == nil, !snapshotOwnerUserId.isEmpty else { return self }
        return ApprovalHubItem(
            proposalId: proposalId,
            sourceFeatureId: sourceFeatureId,
            ownerUserId: snapshotOwnerUserId,
            requesterCatId: requesterCatId,
            createdAt: createdAt,
            expiresAt: expiresAt,
            inlineApprovable: inlineApprovable,
            decisionMode: decisionMode,
            summary: summary,
            detail: detail,
            navigation: navigation,
            resolution: resolution,
            materialization: materialization,
            round: round
        )
    }

    public var isExpiredAtNow: Bool {
        guard let expiresAt else { return false }
        return expiresAt < Int64(Date().timeIntervalSince1970 * 1000)
    }

    public func isExpired(at nowMs: Int64) -> Bool {
        guard let expiresAt else { return false }
        return expiresAt < nowMs
    }
}

public struct ApprovalProducerManifestEntry: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let badgeLabel: String?
    public let label: String?
    public let cardContractVersion: Int?
    public let lifecycleVersion: Int?
    public let decisionSurface: String?
    public let decisionEndpointBase: String?

    public init(
        id: String,
        badgeLabel: String? = nil,
        label: String? = nil,
        cardContractVersion: Int? = nil,
        lifecycleVersion: Int? = nil,
        decisionSurface: String? = nil,
        decisionEndpointBase: String? = nil
    ) {
        self.id = id
        self.badgeLabel = badgeLabel
        self.label = label
        self.cardContractVersion = cardContractVersion
        self.lifecycleVersion = lifecycleVersion
        self.decisionSurface = decisionSurface
        self.decisionEndpointBase = decisionEndpointBase
    }
}

public struct ApprovalHubPendingResponse: Codable, Sendable {
    public let items: [ApprovalHubItem]
    public let count: Int
    public let manifest: [ApprovalProducerManifestEntry]
    public let identity: JSONValue?
    public let coverage: JSONValue?
}

public struct SettledApprovalHubItem: Codable, Sendable, Hashable, Identifiable {
    public var id: String { "\(sourceFeatureId):\(proposalId)" }
    public let proposalId: String
    public let sourceFeatureId: String
    public let ownerUserId: String
    public let requesterCatId: String?
    public let summary: String
    public let resolution: String
    public let decidedAt: Int64
    public let decidedBy: String?
    public let closedReason: String?
    public let detail: [String: JSONValue]?
    public let navigation: ApprovalNavigation?
    public let materialization: ApprovalMaterialization?
}

public struct ApprovalHistoryPageMeta: Codable, Sendable, Hashable {
    public let limit: Int
    public let nextCursor: String?
    public let hasMore: Bool
}

public struct ApprovalHistoryPage: Codable, Sendable {
    public let items: [SettledApprovalHubItem]
    public let count: Int
    public let manifest: [ApprovalProducerManifestEntry]
    public let page: ApprovalHistoryPageMeta
    public let identity: JSONValue?
    public let coverage: JSONValue?
}

public enum ApprovalHistoryPageResult: Sendable {
    case ready(ApprovalHistoryPage)
    case preparing
}

/// Structured work detail extracted from `linkedNeedsMe` matching desktop `work-detail.ts`.
public struct NonApprovalWorkDetail: Sendable, Hashable {
    public let workTitle: String?
    public let recommendation: String?
    public let systemRecommendationKey: String?
    public let goal: String?
    public let ownerCatId: String?
    public let hasPreparedWork: Bool

    public var isEmpty: Bool {
        workTitle == nil && recommendation == nil && systemRecommendationKey == nil && goal == nil && !hasPreparedWork
    }
}

/// Lossless `UnifiedAttentionItemV1` wrapper for `OwnerAttentionDecisionItem.decision`.
public struct UnifiedAttentionDecision: Codable, Sendable, Hashable {
    public let approval: ApprovalHubItem?
    public let runtimeInteraction: JSONValue?
    public let choiceRequest: JSONValue?
    public let collectiveAccountabilityRequest: JSONValue?
    public let collectiveProjectAttention: JSONValue?
    public let linkedNeedsMe: [JSONValue]?
    public let raw: JSONValue

    private enum CodingKeys: String, CodingKey {
        case approval
        case runtimeInteraction
        case choiceRequest
        case collectiveAccountabilityRequest
        case collectiveProjectAttention
        case linkedNeedsMe
    }

    public init(from decoder: Decoder) throws {
        let rawVal = try JSONValue(from: decoder)
        self.raw = rawVal
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.approval = try c.decodeIfPresent(ApprovalHubItem.self, forKey: .approval)
        self.runtimeInteraction = try c.decodeIfPresent(JSONValue.self, forKey: .runtimeInteraction)
        self.choiceRequest = try c.decodeIfPresent(JSONValue.self, forKey: .choiceRequest)
        self.collectiveAccountabilityRequest = try c.decodeIfPresent(JSONValue.self, forKey: .collectiveAccountabilityRequest)
        self.collectiveProjectAttention = try c.decodeIfPresent(JSONValue.self, forKey: .collectiveProjectAttention)
        self.linkedNeedsMe = try c.decodeIfPresent([JSONValue].self, forKey: .linkedNeedsMe)
    }

    public func encode(to encoder: Encoder) throws {
        try raw.encode(to: encoder)
    }

    /// Full untruncated host decision summary (unlike `OwnerAttentionItem.ask` which the host clips to 80 chars).
    public var fullSummary: String? {
        guard let s = raw["summary"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else {
            return nil
        }
        return s
    }

    public var decisionRef: String? {
        raw["decisionRef"]?.stringValue
    }

    public var preferenceCoordinate: JSONValue? {
        raw["preferenceCoordinate"]
    }

    /// Mirrors `readWorkDetail` + `readWorkSystemRecommendation` in desktop `work-detail.ts`.
    public var workDetail: NonApprovalWorkDetail {
        let rowKind = raw["kind"]?.stringValue
        guard let linkedNeedsMe, let rowKind else {
            return NonApprovalWorkDetail(
                workTitle: nil,
                recommendation: nil,
                systemRecommendationKey: nil,
                goal: nil,
                ownerCatId: nil,
                hasPreparedWork: false
            )
        }
        let found = linkedNeedsMe.first { entry in
            entry["receipt"]?["eligible"]?.boolValue == true
                && entry["receipt"]?["kind"]?.stringValue == rowKind
                && entry["ownerRead"]?.objectValue != nil
        }
        guard let entry = found,
              let receipt = entry["receipt"],
              let ownerRead = entry["ownerRead"]
        else {
            return NonApprovalWorkDetail(
                workTitle: nil,
                recommendation: nil,
                systemRecommendationKey: nil,
                goal: nil,
                ownerCatId: nil,
                hasPreparedWork: false
            )
        }
        func nonBlank(_ v: JSONValue?) -> String? {
            guard let s = v?.stringValue, !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            return s
        }
        let outcome = ownerRead["brief"]?["outcome"]
        let goal = outcome?["state"]?.stringValue == "known" ? nonBlank(outcome?["value"]) : nil
        let prepared = ownerRead["preparedArtifact"]
        let preparedFields = ["artifactRef", "artifactRevision", "completenessRef", "previewRef", "openInWorkspaceRef"]
        let hasPreparedWork = prepared?.objectValue != nil && preparedFields.allSatisfy { nonBlank(prepared?[$0]) != nil }
        let producerId = receipt["producer"]?["producerId"]?.stringValue
        let subjectRef = receipt["producer"]?["subjectRef"]?.stringValue
        let sysKey: String? = (producerId == "f290.collective_work_result"
            && subjectRef != nil
            && decisionRef == "\(producerId!):\(subjectRef!)")
            ? "mailboxEntryCopy.collectiveResultReady"
            : nil
        return NonApprovalWorkDetail(
            workTitle: nonBlank(ownerRead["work"]?["title"]),
            recommendation: nonBlank(receipt["recommendation"]),
            systemRecommendationKey: sysKey,
            goal: goal,
            ownerCatId: nonBlank(ownerRead["work"]?["ownerCatId"]),
            hasPreparedWork: hasPreparedWork
        )
    }

    /// Mirrors `decisionKindKey` in `host-attention-decision-kind.ts`.
    public var decisionKindKey: String {
        if let approval { return "approval:\(approval.sourceFeatureId)" }
        if let runtime = runtimeInteraction {
            switch runtime["kind"]?.stringValue {
            case "conversation_decision": return "conversation_decision"
            case "approval": return "runtime_approval"
            case "elicitation": return "runtime_elicitation"
            default: return "runtime_question"
            }
        }
        if choiceRequest != nil { return "runtime_question" }
        if collectiveAccountabilityRequest != nil || collectiveProjectAttention != nil { return "collective" }
        if hasLinkedProducer("f290.collective_work_result") { return "collective" }
        if hasLinkedProducer("f309.content_review") { return "content_review" }
        return "other"
    }

    private func hasLinkedProducer(_ producerId: String) -> Bool {
        guard let linkedNeedsMe else { return false }
        return linkedNeedsMe.contains { $0["receipt"]?["producer"]?["producerId"]?.stringValue == producerId }
    }
}

public struct OwnerAttentionMentionAfter: Codable, Sendable, Hashable {
    public let messages: Int
    public let lastAt: Int64?
}

public struct OwnerAttentionMentionThread: Codable, Sendable, Hashable {
    public let leadId: String
    public let open: Int
}

public struct OwnerAttentionMentionPayload: Codable, Sendable, Hashable {
    public let messageId: String
    public let content: String
    public let context: String?
    public let judgement: JSONValue?
    public let after: OwnerAttentionMentionAfter?
    public let thread: OwnerAttentionMentionThread?
    public let snoozedUntil: Int64?
    public let expectedRevision: Int?
}

public struct OwnerAttentionDraftPayload: Codable, Sendable, Hashable {
    public let revision: Int
    public let updatedAt: Int64
    public let preview: String
    public let length: Int
    public let hasAttachments: Bool
    public let isPrivate: Bool

    private enum CodingKeys: String, CodingKey {
        case revision, updatedAt, preview, length, hasAttachments
        case isPrivate = "private"
    }
}

public struct OwnerAttentionReminderPayload: Codable, Sendable, Hashable {
    public let key: String
    public let category: String
    public let title: String
    public let detail: String?
}

/// Lossless `OwnerAttentionItem` matching `packages/shared/src/types/owner-attention.ts`.
public struct OwnerAttentionItem: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let version: String
    public let group: OwnerAttentionGroup?
    public let threadId: String?
    public let threadTitle: String?
    public let catId: String?
    public let ask: String?
    public let at: Int64?
    public let home: OwnerAttentionHomePlacement?
    public let kind: String
    public let decision: UnifiedAttentionDecision?
    public let mention: OwnerAttentionMentionPayload?
    public let draft: OwnerAttentionDraftPayload?
    public let reminder: OwnerAttentionReminderPayload?
}

public struct OwnerAttentionSnapshotV1: Codable, Sendable {
    public let v: Int
    public let ownerUserId: String
    public let snapshotVersion: Int
    public let generatedAt: Int64
    public let status: String
    public let sources: OwnerAttentionSources
    public let consistency: OwnerAttentionConsistency
    public let counts: OwnerAttentionCounts
    public let items: [OwnerAttentionItem]

    public init(
        v: Int,
        ownerUserId: String,
        snapshotVersion: Int,
        generatedAt: Int64,
        status: String,
        sources: OwnerAttentionSources,
        consistency: OwnerAttentionConsistency,
        counts: OwnerAttentionCounts,
        items: [OwnerAttentionItem]
    ) {
        self.v = v
        self.ownerUserId = ownerUserId
        self.snapshotVersion = snapshotVersion
        self.generatedAt = generatedAt
        self.status = status
        self.sources = sources
        self.consistency = consistency
        self.counts = counts
        self.items = items
    }

    public func items(in group: OwnerAttentionGroup) -> [OwnerAttentionItem] {
        items.filter { $0.group == group }
    }
}

public struct OwnerAttentionActionTarget: Codable, Sendable, Hashable {
    public let id: String
    public let version: String

    public init(id: String, version: String) {
        self.id = id
        self.version = version
    }
}

public struct OwnerAttentionActionRequest: Encodable, Sendable {
    public let action: String
    public let items: [OwnerAttentionActionTarget]
    public let undoId: String?
    public let needsOwner: Bool?

    public init(action: String, items: [OwnerAttentionActionTarget], undoId: String? = nil, needsOwner: Bool? = nil) {
        self.action = action
        self.items = items
        self.undoId = undoId
        self.needsOwner = needsOwner
    }
}

public struct OwnerAttentionAttemptQuery: Sendable, Hashable {
    public let intent: String?
    public let decisionId: String?
    public let selectedDraftIds: [String]?
    public let decisionDigest: String?
    public let operationId: String?

    public init(
        intent: String? = nil,
        decisionId: String? = nil,
        selectedDraftIds: [String]? = nil,
        decisionDigest: String? = nil,
        operationId: String? = nil
    ) {
        self.intent = intent
        self.decisionId = decisionId
        self.selectedDraftIds = selectedDraftIds
        self.decisionDigest = decisionDigest
        self.operationId = operationId
    }

    public var queryItems: [URLQueryItem] {
        var out: [URLQueryItem] = []
        if let intent { out.append(URLQueryItem(name: "intent", value: intent)) }
        if let decisionId { out.append(URLQueryItem(name: "decisionId", value: decisionId)) }
        if let selectedDraftIds, !selectedDraftIds.isEmpty {
            out.append(URLQueryItem(name: "selectedDraftIds", value: selectedDraftIds.joined(separator: ",")))
        }
        if let decisionDigest { out.append(URLQueryItem(name: "decisionDigest", value: decisionDigest)) }
        if let operationId { out.append(URLQueryItem(name: "operationId", value: operationId)) }
        return out
    }
}

public struct OwnerAttentionAttemptResult: Codable, Sendable, Hashable {
    public let outcome: String
    public let reason: String?
}

public struct OwnerAttentionItemReadV1: Codable, Sendable {
    public let v: Int
    public let ownerUserId: String
    public let id: String
    public let readAt: Int64
    public let state: String
    public let item: OwnerAttentionItem?
    public let hiddenBy: String?
    public let settled: JSONValue?
    public let reason: String?
    public let attempt: OwnerAttentionAttemptResult?
}

public struct OwnerAttentionActionResponse: Codable, Sendable {
    public let ok: Bool?
    public let outcome: String?
    public let reason: String?
    public let undoId: String?
    public let items: [OwnerAttentionItemReadV1]?
}

public struct ThreadAttentionGroup: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String?
    public let threadIds: [String]?
}

public struct ThreadAttentionConfigResponse: Codable, Sendable {
    public let groups: [ThreadAttentionGroup]
}

public struct CatEffortOptions: Sendable, Hashable {
    public let inherited: String
    public let options: [String]

    public init(inherited: String, options: [String]) {
        self.inherited = inherited
        self.options = options
    }
}

public struct HostCatMetadata: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let displayName: String?
    public let nickname: String?
    public let variantLabel: String?
    public let defaultModel: String?
    public let clientId: String?
    public let mentionPatterns: [String]?
    public let cli: JSONValue?
    public let agyProfile: JSONValue?
    public let configurationSource: String?

    public var label: String {
        if let nickname, !nickname.isEmpty { return nickname }
        if let displayName, !displayName.isEmpty { return displayName }
        return id
    }

    /// Mirrors `effortOptions(cat)` in desktop `member-effort.ts` + `packages/shared/src/cli-effort.ts`.
    public var effortOptions: CatEffortOptions? {
        guard let provider = clientId?.lowercased() else { return nil }
        let model: String? = {
            if agyProfile?["carrier"]?.stringValue == "native",
               let m = agyProfile?["model"]?.stringValue, !m.isEmpty {
                return m
            }
            return defaultModel
        }()
        let slug = Self.normalizeModelSlug(model)
        let options: [String]? = {
            switch provider {
            case "anthropic":
                return Self.anthropicModelPredatesXhigh(slug)
                    ? ["low", "medium", "high", "max"]
                    : ["low", "medium", "high", "xhigh", "max"]
            case "openai":
                if slug == "gpt-6.3-astra" {
                    return ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]
                }
                if let slug, Self.openAiMaxUltraModels.contains(slug) {
                    return ["low", "medium", "high", "xhigh", "max", "ultra"]
                }
                if let slug, Self.openAiMaxModels.contains(slug) {
                    return ["low", "medium", "high", "xhigh", "max"]
                }
                return ["low", "medium", "high", "xhigh"]
            case "kimi":
                return Self.isKimiEffortCapableModel(slug) ? ["low", "high", "max"] : nil
            case "google", "antigravity":
                return Self.googleEffortOptions(for: slug)
            default:
                return nil
            }
        }()
        guard let options else { return nil }
        let cliEffort = cli?["effort"]?.stringValue
        let inferredGoogle = (provider == "google") ? Self.inferGoogleEffort(slug: slug, options: options) : nil
        let providerDefault: String = {
            if configurationSource == "native_tool" { return "" }
            switch provider {
            case "anthropic": return "max"
            case "openai": return "xhigh"
            case "kimi", "google", "antigravity": return "high"
            default: return ""
            }
        }()
        let inherited = (cliEffort?.isEmpty == false ? cliEffort! : nil) ?? inferredGoogle ?? providerDefault
        return CatEffortOptions(inherited: inherited, options: options)
    }

    private static let openAiMaxModels: Set<String> = ["gpt-5.6-luna", "gpt-6-luna"]
    private static let openAiMaxUltraModels: Set<String> = [
        "gpt-5.6", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-6-astra", "gpt-6-sol",
    ]

    private static func normalizeModelSlug(_ model: String?) -> String? {
        guard let model else { return nil }
        let parts = model.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().split(separator: "/").filter { !$0.isEmpty }
        guard let last = parts.last else { return nil }
        let raw = String(last)
        if let regex = try? NSRegularExpression(pattern: #"^(gemini\s+[0-9.]+(?:\s+[a-z0-9]+)+?)(?:\s*\((low|medium|high|xhigh|max)\))?$"#),
           let match = regex.firstMatch(in: raw, range: NSRange(raw.startIndex..., in: raw)),
           let nameRange = Range(match.range(at: 1), in: raw) {
            let slug = raw[nameRange]
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .replacingOccurrences(of: #"\s+"#, with: "-", options: .regularExpression)
            if let tierRange = Range(match.range(at: 2), in: raw) {
                return "\(slug)-\(raw[tierRange])"
            }
            return slug
        }
        return raw
    }

    /// Mirrors `anthropicModelPredatesXhigh` in `packages/shared/src/cli-effort.ts`:
    /// Opus < 4.7 and Sonnet/Haiku < 5 stop at low/medium/high/max; Sonnet/Haiku 5+, Opus 4.7+, Fable/Mythos include xhigh.
    private static func anthropicModelPredatesXhigh(_ slug: String?) -> Bool {
        guard let slug,
              let regex = try? NSRegularExpression(pattern: #"^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d{1,2})(?!\d))?"#),
              let match = regex.firstMatch(in: slug, range: NSRange(slug.startIndex..., in: slug)),
              let familyRange = Range(match.range(at: 1), in: slug),
              let majorRange = Range(match.range(at: 2), in: slug),
              let major = Int(slug[majorRange])
        else { return false }
        let minor: Int = {
            if let minorRange = Range(match.range(at: 3), in: slug), let v = Int(slug[minorRange]) {
                return v
            }
            return 0
        }()
        if slug[familyRange] == "opus" {
            return major < 4 || (major == 4 && minor < 7)
        }
        return major < 5
    }

    private static func isKimiEffortCapableModel(_ slug: String?) -> Bool {
        guard let slug else { return false }
        return slug.range(of: #"^k3(?:-|$)"#, options: .regularExpression) != nil
    }

    private static func googleEffortOptions(for slug: String?) -> [String]? {
        guard let slug else { return ["low", "medium", "high"] }
        let suffixes = ["-low", "-medium", "-high", "-xhigh", "-max"]
        var base = slug
        for s in suffixes where base.hasSuffix(s) {
            base = String(base.dropLast(s.count))
            break
        }
        if base.hasPrefix("gemini-4-hydrogen") || base.hasPrefix("gemini-4-neon") {
            return ["low", "medium", "high", "xhigh"]
        }
        if base.hasPrefix("gemini-3.1-pro") {
            return ["low", "high"]
        }
        if base.hasPrefix("gemini-4-carbon")
            || base.hasPrefix("gemini-4-argon")
            || base.range(of: #"^gemini-3\.(?:5|6|7|8)-flash(?:-|$)"#, options: .regularExpression) != nil {
            return ["low", "medium", "high"]
        }
        return nil
    }

    private static func inferGoogleEffort(slug: String?, options: [String]) -> String? {
        guard let slug else { return nil }
        for tier in ["low", "medium", "high", "xhigh", "max"] where slug.hasSuffix("-\(tier)") {
            return options.contains(tier) ? tier : nil
        }
        return nil
    }
}

public struct HostCatsMetadataResponse: Codable, Sendable {
    public let cats: [HostCatMetadata]
}

public struct AttentionChangedEvent: Codable, Sendable, Hashable {
    public let snapshotVersion: Int?
    public let generatedAt: Int64
}
