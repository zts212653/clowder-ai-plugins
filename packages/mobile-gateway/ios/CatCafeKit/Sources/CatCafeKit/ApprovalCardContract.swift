import Foundation

/// Runtime version gate enforcing `approval-cards-architecture.md`:
/// a mobile approval card renders natively ONLY when both the producer is implemented on iOS
/// and the host's manifest `cardContractVersion` exactly equals the supported version.
/// Any missing version (older host), mismatched version, or unimplemented producer falls back
/// to read-only full text + `mobile.todo.unsupportedCardNotice`.
public enum ApprovalCardVersionGate {
    public static let supportedVersions: [String: Int] = [
        "F128": 2,
        "F139": 2,
        "F221": 1,
        "F225": 2,
        "F231": 2,
    ]

    public static func supportedVersion(for producerId: String) -> Int? {
        supportedVersions[producerId]
    }

    public static func canRenderNatively(
        producerId: String,
        manifest: [ApprovalProducerManifestEntry]
    ) -> Bool {
        guard let supported = supportedVersions[producerId] else { return false }
        guard let entry = manifest.first(where: { $0.id == producerId }),
              let hostVersion = entry.cardContractVersion
        else {
            return false
        }
        return hostVersion == supported
    }
}

// MARK: - Contract Input & Output Types

public struct ApprovalCardUIState: Codable, Sendable, Hashable {
    public let verified: Bool
    public let now: Int64
    public let writeBlocked: Bool?
    public let busy: Bool?
    public let instruction: String?
    public let revisionSending: Bool?
    public let revisionSent: Bool?
    public let drifted: Bool?
    public let knownHandles: [String]?

    public init(
        verified: Bool,
        now: Int64,
        writeBlocked: Bool? = nil,
        busy: Bool? = nil,
        instruction: String? = nil,
        revisionSending: Bool? = nil,
        revisionSent: Bool? = nil,
        drifted: Bool? = nil,
        knownHandles: [String]? = nil
    ) {
        self.verified = verified
        self.now = now
        self.writeBlocked = writeBlocked
        self.busy = busy
        self.instruction = instruction
        self.revisionSending = revisionSending
        self.revisionSent = revisionSent
        self.drifted = drifted
        self.knownHandles = knownHandles
    }
}

public struct ThreadApproveDraft: Codable, Sendable, Hashable {
    public var projectPath: String?
    public var attentionGroupId: String?
    public var pinned: Bool?
    public var memberEfforts: [String: String]?

    public init(
        projectPath: String? = nil,
        attentionGroupId: String? = nil,
        pinned: Bool? = nil,
        memberEfforts: [String: String]? = nil
    ) {
        self.projectPath = projectPath
        self.attentionGroupId = attentionGroupId
        self.pinned = pinned
        self.memberEfforts = memberEfforts
    }
}

public struct ApprovalCardContractInput: Codable, Sendable {
    public let name: String
    public let item: ApprovalHubItem
    public let original: JSONValue?
    public let ui: ApprovalCardUIState
    public let draft: ThreadApproveDraft?
    public let originalCard: JSONValue?
    public let feedback: JSONValue?

    public init(
        name: String = "",
        item: ApprovalHubItem,
        original: JSONValue?,
        ui: ApprovalCardUIState,
        draft: ThreadApproveDraft? = nil,
        originalCard: JSONValue? = nil,
        feedback: JSONValue? = nil
    ) {
        self.name = name
        self.item = item
        self.original = original
        self.ui = ui
        self.draft = draft
        self.originalCard = originalCard
        self.feedback = feedback
    }
}

public struct ApprovalRoundLocalAskSent: Codable, Sendable, Hashable {
    public let text: String
    public let at: Int64

    public init(text: String, at: Int64) {
        self.text = text
        self.at = at
    }
}

public struct ApprovalRoundLocalAsk: Codable, Sendable, Hashable {
    public var sending: Bool?
    public var sent: ApprovalRoundLocalAskSent?
    public var approving: Bool?

    public init(
        sending: Bool? = nil,
        sent: ApprovalRoundLocalAskSent? = nil,
        approving: Bool? = nil
    ) {
        self.sending = sending
        self.sent = sent
        self.approving = approving
    }
}

public struct ApprovalRoundContractInput: Codable, Sendable {
    public let name: String
    public let items: [OwnerAttentionItem]
    public let instruction: String
    public let decidedIds: [String]
    public let writingIds: [String]
    public let ownerUserId: String
    public let drafts: [String: ThreadApproveDraft]?
    public let localAsk: ApprovalRoundLocalAsk?

    public init(
        name: String = "",
        items: [OwnerAttentionItem],
        instruction: String = "",
        decidedIds: [String] = [],
        writingIds: [String] = [],
        ownerUserId: String,
        drafts: [String: ThreadApproveDraft]? = nil,
        localAsk: ApprovalRoundLocalAsk? = nil
    ) {
        self.name = name
        self.items = items
        self.instruction = instruction
        self.decidedIds = decidedIds
        self.writingIds = writingIds
        self.ownerUserId = ownerUserId
        self.drafts = drafts
        self.localAsk = localAsk
    }
}

public struct ApprovalContractRequest: Codable, Sendable, Hashable {
    public let method: String
    public let path: String
    public let body: JSONValue?

    public init(method: String = "POST", path: String, body: JSONValue? = nil) {
        self.method = method
        self.path = path
        self.body = body
    }

    public func toJSON() -> JSONValue {
        var obj: [String: JSONValue] = [
            "method": .string(method),
            "path": .string(path),
        ]
        if let body { obj["body"] = body }
        return .object(obj)
    }
}

public struct ApprovalContractAction: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let enabled: Bool
    public let copyKey: String
    public let request: ApprovalContractRequest

    public func toJSON() -> JSONValue {
        .object([
            "id": .string(id),
            "enabled": .bool(enabled),
            "copyKey": .string(copyKey),
            "request": request.toJSON(),
        ])
    }
}

public struct ApprovalContractField: Sendable, Hashable {
    public let copyKey: String
    public let value: JSONValue
    public let emptyCopyKey: String?
    public let valueCopyKey: String?
    public let kind: String?
    public var originalLabel: String? = nil

    public func toJSON() -> JSONValue {
        var obj: [String: JSONValue] = [
            "copyKey": .string(copyKey),
            "value": value,
        ]
        if let emptyCopyKey { obj["emptyCopyKey"] = .string(emptyCopyKey) }
        if let valueCopyKey { obj["valueCopyKey"] = .string(valueCopyKey) }
        if let kind { obj["kind"] = .string(kind) }
        if let originalLabel { obj["originalLabel"] = .string(originalLabel) }
        return .object(obj)
    }
}

public struct ApprovalCardDerivation: Sendable {
    public let producerId: String
    public let cardContractVersion: Int
    public let proposalId: String
    public let title: String
    public let mode: String
    public let read: String?
    public let fields: [ApprovalContractField]
    public let context: JSONValue?
    public let changes: [JSONValue]?
    public let noticeKeys: [String]?
    public let content: JSONValue?
    public let originalText: [String: JSONValue]?
    public let actions: [ApprovalContractAction]
    public let receiptKeys: [String]
    public let isVersionFallback: Bool

    public func toJSON() -> JSONValue {
        var obj: [String: JSONValue] = [
            "producerId": .string(producerId),
            "cardContractVersion": .int(cardContractVersion),
            "proposalId": .string(proposalId),
            "title": .string(title),
            "mode": .string(mode),
            "actions": .array(actions.map { $0.toJSON() }),
            "receiptKeys": .array(receiptKeys.map { .string($0) }),
        ]
        if let read { obj["read"] = .string(read) }
        if !isVersionFallback && originalText == nil {
            obj["fields"] = .array(fields.map { $0.toJSON() })
        }
        if let context { obj["context"] = context }
        if let changes { obj["changes"] = .array(changes) }
        if let noticeKeys { obj["noticeKeys"] = .array(noticeKeys.map { .string($0) }) }
        if let content { obj["content"] = content }
        if let originalText { obj["originalText"] = .object(originalText) }
        return .object(obj)
    }
}

public enum DecisionRoundEntry: Sendable, Hashable {
    case card(OwnerAttentionItem)
    case round(key: String, items: [OwnerAttentionItem])
}

public struct ApprovalRoundButton: Sendable, Hashable {
    public let copyKey: String
    public let enabled: Bool

    public func toJSON() -> JSONValue {
        .object([
            "copyKey": .string(copyKey),
            "enabled": .bool(enabled),
        ])
    }
}

public struct ApprovalRoundBoundRequest: Sendable, Hashable {
    public let itemId: String
    public let proposalId: String
    public let sourceFeatureId: String
    public let request: ApprovalContractRequest

    public init(itemId: String, proposalId: String, sourceFeatureId: String, request: ApprovalContractRequest) {
        self.itemId = itemId
        self.proposalId = proposalId
        self.sourceFeatureId = sourceFeatureId
        self.request = request
    }
}

public struct ApprovalRoundApprovePlan: Sendable {
    public let copyKey: String
    public let parameters: [Int]
    public let enabled: Bool
    public let ids: [String]
    public let requests: [ApprovalContractRequest]
    /// Requests explicitly paired with their `(itemId, proposalId, sourceFeatureId)` — never zip `ids` and `requests` positionally.
    public let boundRequests: [ApprovalRoundBoundRequest]

    public func toJSON() -> JSONValue {
        .object([
            "copyKey": .string(copyKey),
            "parameters": .array(parameters.map { .int($0) }),
            "enabled": .bool(enabled),
            "ids": .array(ids.map { .string($0) }),
            "requests": .array(requests.map { $0.toJSON() }),
        ])
    }
}

public struct ApprovalRoundRevisionPlan: Sendable {
    public let copyKey: String
    public let count: Int
    public let inputDisabled: Bool
    public let clear: ApprovalRoundButton?
    public let send: ApprovalRoundButton?
    public let request: ApprovalContractRequest?

    public func toJSON() -> JSONValue {
        .object([
            "copyKey": .string(copyKey),
            "count": .int(count),
            "inputDisabled": .bool(inputDisabled),
            "clear": clear?.toJSON() ?? .null,
            "send": send?.toJSON() ?? .null,
            "request": request?.toJSON() ?? .null,
        ])
    }
}

public struct ApprovalRoundDerivation: Sendable {
    public let producerId: String
    public let cardContractVersion: Int
    public let entries: [DecisionRoundEntry]
    public let askPhase: String
    public let waitingIds: [String]
    public let changesByItemId: [(id: String, changes: [JSONValue])]
    public let approve: ApprovalRoundApprovePlan?
    public let revision: ApprovalRoundRevisionPlan?

    public func toJSON() -> JSONValue {
        .object([
            "producerId": .string(producerId),
            "cardContractVersion": .int(cardContractVersion),
            "entries": .array(entries.map { entry in
                switch entry {
                case .card(let item):
                    return .object(["kind": .string("card"), "id": .string(item.id)])
                case .round(let key, let items):
                    return .object([
                        "kind": .string("round"),
                        "key": .string(key),
                        "ids": .array(items.map { .string($0.id) }),
                    ])
                }
            }),
            "askPhase": .string(askPhase),
            "waitingIds": .array(waitingIds.map { .string($0) }),
            "changes": .array(changesByItemId.map { pair in
                .object(["id": .string(pair.id), "changes": .array(pair.changes)])
            }),
            "approve": approve?.toJSON() ?? .null,
            "revision": revision?.toJSON() ?? .null,
        ])
    }
}

// MARK: - Approval Card Contract Engine

/// Exact Swift port of desktop `packages/web/src/components/rich/approval-card-contract.ts`
/// plus runtime manifest version gating for iOS.
public enum ApprovalCardContract {
    public static let cliEffortValues: Set<String> = [
        "low", "medium", "high", "max", "xhigh", "ultra", "persistent",
    ]
    public static let knownTasteDimensions: Set<String> = [
        "architecture-aesthetics",
        "authentic-expression",
        "cognitive-honesty",
        "creative-craft",
        "relationship-stance",
        "system-philosophy",
        "visual-quality",
    ]
    private static let validReportingModes: Set<String> = [
        "none", "final-only", "state-transitions", "blocking-ack",
    ]
    private static let validWorkModes: Set<String> = [
        "subtask", "parallel", "investigation", "standalone",
    ]
    private static let writesRecordsProducers: Set<String> = [
        "F221", "F231", "F260", "F276", "F321",
    ]
    private static let producerEndpointBases: [String: String] = [
        "F128": "/api/proposals",
        "F139": "/api/schedule-proposals",
        "F221": "/api/taste-proposals",
        "F225": "/api/session-handoff",
        "F231": "/api/profile-updates",
        "F260": "/api/entity-proposals",
        "F266": "/api/eval-repair-proposals",
        "F276": "/api/person-memory-proposals",
        "F321": "/api/event-memory-corrections",
    ]

    /// Live app entrypoint: enforces `ApprovalCardVersionGate` against the host manifest first,
    /// degrading unknown producers or mismatched `cardContractVersion` to read-only full text.
    public static func deriveForApp(
        input: ApprovalCardContractInput,
        manifest: [ApprovalProducerManifestEntry]
    ) -> ApprovalCardDerivation {
        let producerId = input.item.sourceFeatureId
        guard ApprovalCardVersionGate.canRenderNatively(producerId: producerId, manifest: manifest) else {
            let hostVersion = manifest.first(where: { $0.id == producerId })?.cardContractVersion ?? 0
            var fullText = input.item.detail
            if OriginalApprovalProducer(rawValue: producerId) != nil, let block = input.originalCard?["block"] {
                // A prior or future version may carry text absent from the short hub summary.
                for key in ["title", "bodyMarkdown", "fields"] {
                    if let value = block[key] { fullText["original." + key] = value }
                }
            }
            return ApprovalCardDerivation(
                producerId: producerId,
                cardContractVersion: hostVersion,
                proposalId: input.item.proposalId,
                title: input.item.summary,
                mode: "read-only",
                read: nil,
                fields: [],
                context: nil,
                changes: nil,
                noticeKeys: nil,
                content: nil,
                originalText: fullText,
                actions: [],
                receiptKeys: [],
                isVersionFallback: true
            )
        }
        return deriveCard(input)
    }

    /// Direct contract derivation matching `approvalCardContract(example)` for host fixture parity tests.
    public static func deriveCard(_ input: ApprovalCardContractInput) -> ApprovalCardDerivation {
        let item = input.item
        let original = (input.original?.isNull == true) ? nil : input.original
        let ui = input.ui
        let producerId = item.sourceFeatureId
        let version = ApprovalCardVersionGate.supportedVersion(for: producerId) ?? 1
        let verified = ui.verified && original?["proposalId"]?.stringValue == item.proposalId
        let blocked = !verified || (ui.writeBlocked == true)

        if let producer = OriginalApprovalProducer(rawValue: producerId) {
            return producer.derive(input, version: version, verified: verified)
        }
        if producerId == "F128", let p = original {
            return deriveF128(item: item, p: p, ui: ui, draft: input.draft, blocked: blocked, version: version)
        }
        if producerId == "F139", let p = original {
            return deriveF139(item: item, p: p, ui: ui, blocked: blocked, version: version)
        }
        if producerId == "F221" {
            return deriveF221(item: item, original: original, ui: ui, verified: verified, blocked: blocked, version: version)
        }
        return ApprovalCardDerivation(
            producerId: producerId,
            cardContractVersion: version,
            proposalId: item.proposalId,
            title: item.summary,
            mode: "read-only",
            read: nil,
            fields: [],
            context: nil,
            changes: nil,
            noticeKeys: nil,
            content: nil,
            originalText: item.detail,
            actions: [],
            receiptKeys: [],
            isVersionFallback: true
        )
    }

    // MARK: - F128 Thread Proposal

    private static func deriveF128(
        item: ApprovalHubItem,
        p: JSONValue,
        ui: ApprovalCardUIState,
        draft: ThreadApproveDraft?,
        blocked: Bool,
        version: Int
    ) -> ApprovalCardDerivation {
        let status = p["status"]?.stringValue ?? ""
        let proposalId = p["proposalId"]?.stringValue ?? item.proposalId
        let matches = status != "pending" || matchingThreadProposal(p, item: item)
        let locked = blocked || !matches

        let choices = proposalCardChoices(p: p, draft: draft)
        let approveBody = threadApproveBody(detail: p, choices: choices)
        let reportingMode = p["reportingMode"]?.stringValue
            ?? suggestedReportingMode(forWorkMode: p["declaredWorkMode"]?.stringValue)

        let preferredCats = stringArray(p["preferredCats"])
        let bodyProjectPath = approveBody["projectPath"]?.stringValue ?? ""
        let bodyGroupId = approveBody["attentionGroupId"]?.stringValue ?? ""
        let bodyPinned = approveBody["pinned"]?.boolValue == true

        let fields: [ApprovalContractField] = [
            ApprovalContractField(
                copyKey: "proposalCardCopy.assigned",
                value: .array(preferredCats.map { .string($0) }),
                emptyCopyKey: "proposalCardCopy.unspecified",
                valueCopyKey: nil,
                kind: nil
            ),
            ApprovalContractField(
                copyKey: "proposalCardCopy.project",
                value: .string(bodyProjectPath.isEmpty ? "default" : bodyProjectPath),
                emptyCopyKey: "proposalCardCopy.unclassified",
                valueCopyKey: nil,
                kind: nil
            ),
            ApprovalContractField(
                copyKey: "proposalCardCopy.group",
                value: .string(bodyGroupId),
                emptyCopyKey: "proposalCardCopy.noGroup",
                valueCopyKey: nil,
                kind: nil
            ),
            ApprovalContractField(
                copyKey: "proposalCardCopy.report",
                value: .string(reportingMode),
                emptyCopyKey: nil,
                valueCopyKey: "proposalCardCopy.reportingMode.\(reportingMode)",
                kind: nil
            ),
            ApprovalContractField(
                copyKey: "proposalCardCopy.pinned",
                value: .bool(bodyPinned),
                emptyCopyKey: nil,
                valueCopyKey: nil,
                kind: nil
            ),
            ApprovalContractField(
                copyKey: "proposalCardCopy.firstMessage",
                value: .string(p["initialMessage"]?.stringValue ?? ""),
                emptyCopyKey: nil,
                valueCopyKey: nil,
                kind: nil
            ),
        ]

        let loading = ui.busy == true
        let revisionSending = ui.revisionSending == true
        let revisionSent = ui.revisionSent == true
        let instruction = ui.instruction ?? ""
        let asking = !revisionSent && !instruction.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let terminal = ["approved", "rejected", "withdrawn"].contains(status)
        let policyWriteBlocked = locked || loading
        let policyBlocked = policyWriteBlocked || revisionSending
        let decisions = status == "pending" && !asking
        let revision = status == "pending" && !revisionSent
        let approveKey = loading ? "submitting" : "agree"

        let encodedId = encodePathSegment(proposalId)
        var actions: [ApprovalContractAction] = []
        if decisions {
            actions.append(ApprovalContractAction(
                id: "approve",
                enabled: !policyBlocked,
                copyKey: "proposalCardCopy.\(approveKey)",
                request: ApprovalContractRequest(
                    method: "POST",
                    path: "/api/proposals/\(encodedId)/approve",
                    body: .object(approveBody)
                )
            ))
            actions.append(ApprovalContractAction(
                id: "reject",
                enabled: !policyBlocked,
                copyKey: "proposalCardCopy.reject",
                request: ApprovalContractRequest(
                    method: "POST",
                    path: "/api/proposals/\(encodedId)/reject",
                    body: .object([:])
                )
            ))
        }
        if revision && asking {
            let revProject = choices.projectPath.isEmpty ? (p["projectPath"]?.stringValue ?? "") : choices.projectPath
            let revGroup: String? = choices.attentionGroupId.isEmpty ? nil : choices.attentionGroupId
            let revBody = proposalRevisionBody(
                p: p,
                instruction: instruction,
                memberEfforts: choices.memberEfforts,
                suggestedGroupId: revGroup,
                projectPath: revProject,
                pinned: choices.pinned
            )
            actions.append(ApprovalContractAction(
                id: "request-revision",
                enabled: !policyBlocked,
                copyKey: "proposalCardCopy.sendPrefix",
                request: ApprovalContractRequest(
                    method: "POST",
                    path: "/api/proposals/\(encodedId)/request-revision",
                    body: .object(revBody)
                )
            ))
        }

        let displayMessage = proposalInitialMessage(p: p, knownHandles: ui.knownHandles ?? [])
        let displayEffortsJSON = JSONValue.object(choices.displayMemberEfforts.mapValues { .string($0) })
        let context = JSONValue.object([
            "reason": p["reason"] ?? .string(""),
            "sourceThreadId": p["sourceThreadId"] ?? .string(""),
            "displayMessage": .string(displayMessage),
            "memberEfforts": displayEffortsJSON,
            "homeCoordinates": p["homeCoordinates"] ?? .null,
        ])

        let createdThreadId = p["createdThreadId"]?.stringValue
        let receiptKeys: [String] = terminal
            ? proposalResultKeys(
                status: status,
                superseded: nonEmptyString(p["supersededByProposalId"]) != nil,
                threadId: createdThreadId,
                effectFailed: item.materialization.state == "failed" && createdThreadId == nil,
                effectInProgress: item.materialization.state == "in_progress" && createdThreadId == nil,
                effectUnknown: item.materialization.state == "outcome_unknown"
            )
            : []

        return ApprovalCardDerivation(
            producerId: "F128",
            cardContractVersion: version,
            proposalId: proposalId,
            title: p["title"]?.stringValue ?? item.summary,
            mode: locked ? "read-only" : "native",
            read: "/api/proposals/\(encodedId)",
            fields: fields,
            context: context,
            changes: nil,
            noticeKeys: nil,
            content: nil,
            originalText: nil,
            actions: actions,
            receiptKeys: receiptKeys,
            isVersionFallback: false
        )
    }

    private struct F128Choices {
        let memberEfforts: [String: String]?
        let displayMemberEfforts: [String: String]
        let pinned: Bool
        let attentionGroupId: String
        let projectPath: String
    }

    private static func proposalCardChoices(p: JSONValue, draft: ThreadApproveDraft?) -> F128Choices {
        let pEfforts = stringDictionary(p["memberEfforts"])
        let hasAttentionKey = p.objectValue?.keys.contains("attentionGroupId") == true
        let defaultGroup: String
        if hasAttentionKey {
            defaultGroup = p["attentionGroupId"]?.stringValue ?? ""
        } else {
            defaultGroup = p["suggestedGroupId"]?.stringValue ?? ""
        }
        let rawProject = p["projectPath"]?.stringValue ?? ""
        let defaultProject = rawProject == "default" ? "" : rawProject
        return F128Choices(
            memberEfforts: draft?.memberEfforts,
            displayMemberEfforts: draft?.memberEfforts ?? pEfforts ?? [:],
            pinned: draft?.pinned ?? (p["suggestedPinned"]?.boolValue ?? false),
            attentionGroupId: draft?.attentionGroupId ?? defaultGroup,
            projectPath: draft?.projectPath ?? defaultProject
        )
    }

    private static func threadApproveBody(detail: JSONValue, choices: F128Choices) -> [String: JSONValue] {
        var out: [String: JSONValue] = [:]
        let trimmedProject = choices.projectPath.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedProject.isEmpty {
            out["projectPath"] = .string(trimmedProject)
        }
        if let efforts = choices.memberEfforts {
            out["memberEfforts"] = .object(efforts.mapValues { .string($0) })
        }
        out["attentionGroupId"] = choices.attentionGroupId.isEmpty ? .null : .string(choices.attentionGroupId)
        if choices.pinned {
            out["pinned"] = .bool(true)
        }
        return out
    }

    private static func threadApproveBody(detail: [String: JSONValue], draft: ThreadApproveDraft?) -> [String: JSONValue] {
        let rawProj = detail["projectPath"]?.stringValue
        let suggestedProject = (rawProj != nil && rawProj != "default") ? rawProj! : ""
        let suggestedGroup = detail["suggestedGroupId"]?.stringValue ?? ""
        let pinned = draft?.pinned ?? (detail["suggestedPinned"]?.boolValue == true)
        var out: [String: JSONValue] = [:]
        let project = (draft?.projectPath ?? suggestedProject).trimmingCharacters(in: .whitespacesAndNewlines)
        if !project.isEmpty {
            out["projectPath"] = .string(project)
        }
        if let efforts = draft?.memberEfforts {
            out["memberEfforts"] = .object(efforts.mapValues { .string($0) })
        }
        let group = draft?.attentionGroupId ?? suggestedGroup
        out["attentionGroupId"] = group.isEmpty ? .null : .string(group)
        if pinned {
            out["pinned"] = .bool(true)
        }
        return out
    }

    private static func proposalRevisionBody(
        p: JSONValue,
        instruction: String,
        memberEfforts: [String: String]?,
        suggestedGroupId: String?,
        projectPath: String,
        pinned: Bool
    ) -> [String: JSONValue] {
        var out: [String: JSONValue] = [
            "instruction": .string(instruction.trimmingCharacters(in: .whitespacesAndNewlines)),
        ]
        if let memberEfforts {
            out["memberEfforts"] = .object(memberEfforts.mapValues { .string($0) })
        }
        let origGroup: String? = p["suggestedGroupId"]?.stringValue
        if suggestedGroupId != origGroup {
            out["suggestedGroupId"] = suggestedGroupId.map { .string($0) } ?? .null
        }
        if projectPath != (p["projectPath"]?.stringValue ?? "") {
            out["projectPath"] = .string(projectPath)
        }
        if pinned != (p["suggestedPinned"]?.boolValue ?? false) {
            out["pinned"] = .bool(pinned)
        }
        return out
    }

    public static func stripProposalLeadingMentions(_ text: String, handles: [String]) -> String {
        var body = trimLeadingWhitespace(text)
        let ordered = Array(Set(handles)).sorted { $0.count > $1.count }
        while body.hasPrefix("@") {
            guard let matched = ordered.first(where: { handle in
                guard body.hasPrefix(handle) else { return false }
                if body.count == handle.count { return true }
                let nextIdx = body.index(body.startIndex, offsetBy: handle.count)
                return body[nextIdx].isWhitespace
            }) else {
                break
            }
            body = trimLeadingWhitespace(String(body.dropFirst(matched.count)))
        }
        return body
    }

    private static func proposalInitialMessage(p: JSONValue, knownHandles: [String]) -> String {
        let raw = p["initialMessage"]?.stringValue ?? ""
        let preferred = stringArray(p["preferredCats"])
        guard !preferred.isEmpty else { return raw }
        return stripProposalLeadingMentions(raw, handles: knownHandles + preferred.map { "@\($0)" })
    }

    private static func suggestedReportingMode(forWorkMode mode: String?) -> String {
        (mode == "parallel" || mode == "standalone") ? "none" : "final-only"
    }

    private static func proposalResultKeys(
        status: String,
        superseded: Bool,
        threadId: String?,
        effectFailed: Bool,
        effectInProgress: Bool,
        effectUnknown: Bool
    ) -> [String] {
        if superseded { return ["proposalResultCopy.superseded"] }
        if status != "approved" {
            return [status == "rejected" ? "proposalResultCopy.declined" : "decisionResultCopy.\(status)"]
        }
        let effect: String? = effectFailed
            ? "failed"
            : effectInProgress
                ? "inProgress"
                : effectUnknown
                    ? "effectUnknown"
                    : (threadId != nil && !threadId!.isEmpty) ? "opened" : nil
        return ["proposalResultCopy.approved"] + (effect.map { ["proposalResultCopy.\($0)"] } ?? [])
    }

    private static func matchingThreadProposal(_ p: JSONValue, item: ApprovalHubItem) -> Bool {
        guard case .object(let obj) = p, obj["status"]?.stringValue == "pending" else { return false }
        guard obj["proposalId"]?.stringValue == item.proposalId,
              obj["createdBy"]?.stringValue == item.ownerUserId,
              obj["createdAt"]?.int64Value == item.createdAt,
              obj["sourceCatId"]?.stringValue == item.requesterCatId
        else { return false }
        guard nonEmptyString(obj["sourceThreadId"]) != nil else { return false }
        for req in ["reason", "projectPath", "parentThreadId", "title"] {
            guard nonEmptyString(obj[req]) != nil else { return false }
        }
        if let rm = obj["reportingMode"], !rm.isNull {
            guard let s = rm.stringValue, validReportingModes.contains(s) else { return false }
        }
        if let wm = obj["declaredWorkMode"], !wm.isNull {
            guard let s = wm.stringValue, validWorkModes.contains(s) else { return false }
        }
        guard case .array(let catArr) = obj["preferredCats"] else { return false }
        let assigned = catArr.compactMap { $0.stringValue }.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        guard assigned.count == catArr.count else { return false }
        guard validMemberEfforts(obj["memberEfforts"], members: assigned) else { return false }
        if let im = obj["initialMessage"], !im.isNull, im.stringValue == nil { return false }

        for field in ["title", "reason", "parentThreadId", "projectPath", "initialMessage", "reportingMode"] {
            let lhs = obj[field]
            let rhs = item.detail[field]
            switch (lhs, rhs) {
            case (nil, nil): break
            case (.some(let a), .some(let b)):
                guard JSONValue.structurallyEqual(a, b) else { return false }
            default:
                return false
            }
        }
        let detailCats = item.detail["preferredCats"] ?? .null
        guard JSONValue.structurallyEqual(.array(catArr), detailCats) else { return false }
        guard validMemberEfforts(item.detail["memberEfforts"], members: assigned) else { return false }
        for id in assigned {
            if memberEffort(obj["memberEfforts"], id: id) != memberEffort(item.detail["memberEfforts"], id: id) {
                return false
            }
        }
        return publicationMatchesF128(obj["publication"], item: item)
    }

    private static func publicationMatchesF128(_ pub: JSONValue?, item: ApprovalHubItem) -> Bool {
        guard let pub, !pub.isNull else { return true }
        guard case .object(let obj) = pub else { return false }
        if obj["state"]?.stringValue == "legacy_unanchored" { return true }
        guard obj["state"]?.stringValue == "anchored",
              case .object(let env) = obj["envelope"]
        else { return false }
        return env["canonicalProposalId"]?.stringValue == item.proposalId
            && env["ownerUserId"]?.stringValue == item.ownerUserId
            && env["requesterCatId"]?.stringValue == item.requesterCatId
            && env["sourceFeatureId"]?.stringValue == "F128"
            && env["createdAt"]?.int64Value == item.createdAt
            && env["originRef"]?.objectValue != nil
            && env["approvalCardRef"]?.objectValue != nil
    }

    // MARK: - F139 Schedule Mutation Proposal

    private static func deriveF139(
        item: ApprovalHubItem,
        p: JSONValue,
        ui: ApprovalCardUIState,
        blocked: Bool,
        version: Int
    ) -> ApprovalCardDerivation {
        let proposalId = p["proposalId"]?.stringValue ?? item.proposalId
        let status = p["status"]?.stringValue ?? ""
        let mutation = p["mutation"] ?? .null
        let kind = mutation["kind"]?.stringValue ?? ""
        let task = (kind == "create") ? (mutation["task"] ?? .null) : (mutation["taskSnapshot"] ?? .null)
        let locked = blocked || !matchesScheduleItem(p: p, item: item)
        let busy = ui.busy == true
        let drifted = ui.drifted == true
        let policyBlocked = locked || busy
        let terminal = status == "approved" || status == "rejected"

        let approveKey: String
        if busy {
            approveKey = "submitting"
        } else if status == "applying" {
            approveKey = "resume"
        } else if kind == "create" {
            approveKey = "approveCreate"
        } else if kind == "update" {
            approveKey = "approveUpdate"
        } else {
            approveKey = "approveDelete"
        }

        let encodedId = encodePathSegment(proposalId)
        var actions: [ApprovalContractAction] = []
        if !terminal {
            actions.append(ApprovalContractAction(
                id: "approve",
                enabled: !(policyBlocked || drifted),
                copyKey: "scheduleApprovalCopy.\(approveKey)",
                request: ApprovalContractRequest(
                    method: "POST",
                    path: "/api/schedule-proposals/\(encodedId)/approve",
                    body: .object([:])
                )
            ))
        }
        if status == "pending" {
            actions.append(ApprovalContractAction(
                id: "reject",
                enabled: !policyBlocked,
                copyKey: "scheduleApprovalCopy.reject",
                request: ApprovalContractRequest(
                    method: "POST",
                    path: "/api/schedule-proposals/\(encodedId)/reject",
                    body: .object([:])
                )
            ))
        }

        var fields: [ApprovalContractField] = [
            ApprovalContractField(
                copyKey: "scheduleApprovalCopy.\(kind)",
                value: task["display"]?["label"] ?? .string(""),
                emptyCopyKey: nil,
                valueCopyKey: nil,
                kind: nil
            ),
            ApprovalContractField(
                copyKey: "scheduleApprovalCopy.time",
                value: classicScheduleTimeModel(p: p, task: task),
                emptyCopyKey: nil,
                valueCopyKey: nil,
                kind: nil
            ),
            ApprovalContractField(
                copyKey: "scheduleApprovalCopy.destination",
                value: task["deliveryThreadId"] ?? .null,
                emptyCopyKey: nil,
                valueCopyKey: nil,
                kind: nil
            ),
            ApprovalContractField(
                copyKey: "scheduleApprovalCopy.template",
                value: task["templateId"] ?? .string(""),
                emptyCopyKey: nil,
                valueCopyKey: nil,
                kind: nil
            ),
        ]
        if kind == "create" {
            fields.append(ApprovalContractField(
                copyKey: "scheduleApprovalCopy.state",
                value: task["enabled"] ?? .bool(false),
                emptyCopyKey: nil,
                valueCopyKey: nil,
                kind: nil
            ))
        }
        fields.append(ApprovalContractField(
            copyKey: "scheduleApprovalCopy.details",
            value: .object([
                "description": task["display"]?["description"] ?? .null,
                "trigger": task["trigger"] ?? .null,
                "params": task["params"] ?? .object([:]),
            ]),
            emptyCopyKey: nil,
            valueCopyKey: nil,
            kind: nil
        ))

        let changes = scheduleChanges(mutation: mutation, task: task)
        var noticeKeys: [String] = []
        if status == "applying" {
            noticeKeys.append("scheduleApprovalCopy.applying")
        }
        if drifted && status == "pending" {
            let driftLeaf = kind == "update" ? "scheduleUpdateDrift" : "scheduleDeleteDrift"
            noticeKeys.append("approvalResultLineCopy.\(driftLeaf)")
        }
        let effect = scheduleEffect(p: p, task: task)
        let receiptKeys: [String] = terminal
            ? approvalResultWordKeys(
                resolution: status == "approved" ? "accepted" : "rejected",
                effectUnknown: status == "approved" && effect == nil,
                sourceFeatureId: "F139",
                originalEffect: effect,
                materialization: item.materialization
            )
            : []

        return ApprovalCardDerivation(
            producerId: "F139",
            cardContractVersion: version,
            proposalId: proposalId,
            title: item.summary,
            mode: locked ? "read-only" : "native",
            read: "/api/schedule-proposals/\(encodedId)",
            fields: fields,
            context: nil,
            changes: changes,
            noticeKeys: noticeKeys,
            content: nil,
            originalText: nil,
            actions: actions,
            receiptKeys: receiptKeys,
            isVersionFallback: false
        )
    }

    private static func scheduleDurationModel(_ ms: Double) -> JSONValue {
        let units: [(String, Double)] = [
            ("days", 86_400_000),
            ("hours", 3_600_000),
            ("minutes", 60_000),
            ("seconds", 1_000),
        ]
        for (unitKey, size) in units {
            if ms >= size && ms.truncatingRemainder(dividingBy: size) == 0 {
                return .object(["count": .number(ms / size), "unitKey": .string(unitKey)])
            }
        }
        return .object(["count": .number(ms / 1_000), "unitKey": .string("seconds")])
    }

    private static func classicScheduleTimeModel(p: JSONValue, task: JSONValue) -> JSONValue {
        let mutation = p["mutation"] ?? .null
        let trigger = task["trigger"] ?? .null
        if mutation["kind"]?.stringValue == "create", let delay = mutation["relativeOnceDelayMs"]?.doubleValue {
            return .object(["kind": .string("relative"), "duration": scheduleDurationModel(delay)])
        }
        let triggerType = trigger["type"]?.stringValue ?? ""
        if triggerType == "interval", let ms = trigger["ms"]?.doubleValue {
            return .object(["kind": .string("interval"), "duration": scheduleDurationModel(ms)])
        }
        if triggerType == "once", let fireAt = trigger["fireAt"] {
            return .object(["kind": .string("once"), "fireAt": fireAt])
        }
        let expr = trigger["expression"]?.stringValue ?? ""
        if let regex = try? NSRegularExpression(pattern: #"^(\d{1,2}) (\d{1,2}) \* \* (\*|[0-6])$"#),
           let match = regex.firstMatch(in: expr, range: NSRange(expr.startIndex..<expr.endIndex, in: expr)),
           let r1 = Range(match.range(at: 1), in: expr),
           let r2 = Range(match.range(at: 2), in: expr),
           let r3 = Range(match.range(at: 3), in: expr),
           let minute = Int(expr[r1]), minute <= 59,
           let hour = Int(expr[r2]), hour <= 23
        {
            let clock = String(format: "%02d:%02d", hour, minute)
            return .object([
                "kind": .string("cron"),
                "day": .string(String(expr[r3])),
                "clock": .string(clock),
                "timezone": trigger["timezone"] ?? .null,
            ])
        }
        return .object(["kind": .string("custom-cron")])
    }

    private static func scheduleChanges(mutation: JSONValue, task: JSONValue) -> [JSONValue] {
        guard mutation["kind"]?.stringValue == "update",
              case .object(let nextParams) = mutation["params"],
              case .object(let prevParams) = task["params"]
        else { return [] }
        var out: [JSONValue] = []
        for key in nextParams.keys.sorted() {
            let after = nextParams[key] ?? .null
            let before = prevParams[key]
            if let before, JSONValue.structurallyEqual(before, after) { continue }
            var entry: [String: JSONValue] = ["name": .string(key), "after": after]
            if let before { entry["before"] = before }
            out.append(.object(entry))
        }
        return out
    }

    private static func matchesScheduleItem(p: JSONValue, item: ApprovalHubItem) -> Bool {
        guard p["publication"]?["state"]?.stringValue == "anchored",
              item.navigation.state == "anchored",
              let env = p["publication"]?["envelope"],
              let pCardRef = env["approvalCardRef"],
              let itemCardRef = item.navigation.approvalCardRef
        else { return false }
        guard item.sourceFeatureId == "F139",
              item.proposalId == p["proposalId"]?.stringValue,
              item.ownerUserId == p["ownerUserId"]?.stringValue,
              item.requesterCatId == p["requesterCatId"]?.stringValue,
              item.createdAt == p["createdAt"]?.int64Value,
              itemCardRef.threadId == pCardRef["threadId"]?.stringValue,
              itemCardRef.messageId == pCardRef["messageId"]?.stringValue
        else { return false }
        if let pOrigin = env["originRef"], let itemOrigin = item.navigation.originRef {
            guard JSONValue.structurallyEqual(pOrigin, itemOrigin) else { return false }
        } else if env["originRef"] != nil || item.navigation.originRef != nil {
            return false
        }
        let mutation = p["mutation"] ?? .null
        let kind = mutation["kind"]?.stringValue ?? ""
        let task = (kind == "create") ? (mutation["task"] ?? .null) : (mutation["taskSnapshot"] ?? .null)
        var expectedDetail: [String: JSONValue] = [
            "mutationKind": .string(kind),
            "taskId": task["id"] ?? .null,
            "trigger": task["trigger"] ?? .null,
            "deliveryThreadId": task["deliveryThreadId"] ?? .null,
        ]
        if kind == "create" {
            expectedDetail["templateId"] = task["templateId"] ?? .null
        } else {
            expectedDetail["expectedFingerprint"] = mutation["expectedFingerprint"] ?? .null
        }
        if kind == "update" {
            expectedDetail["previousParams"] = task["params"] ?? .null
            expectedDetail["params"] = mutation["params"] ?? .null
        }
        return JSONValue.structurallyEqual(.object(expectedDetail), .object(item.detail))
    }

    private static func scheduleEffect(p: JSONValue, task: JSONValue) -> String? {
        guard p["status"]?.stringValue == "approved",
              case .object(let cp) = p["effectCheckpoint"]
        else { return nil }
        let mutation = p["mutation"] ?? .null
        let kind = mutation["kind"]?.stringValue ?? ""
        guard cp["kind"]?.stringValue == kind,
              cp["taskId"]?.stringValue == task["id"]?.stringValue
        else { return nil }
        if kind == "create" {
            return isFiniteTime(cp["appliedAt"]) ? "schedule-created" : nil
        }
        if kind == "update" {
            return cp["expectedFingerprint"]?.stringValue == mutation["expectedFingerprint"]?.stringValue
                && nonEmptyString(cp["resultingFingerprint"]) != nil
                && isFiniteTime(cp["appliedAt"])
                ? "schedule-updated"
                : nil
        }
        if kind == "delete" {
            return cp["expectedFingerprint"]?.stringValue == mutation["expectedFingerprint"]?.stringValue
                && isFiniteTime(cp["deletedAt"])
                ? "schedule-deleted"
                : nil
        }
        return nil
    }

    private static func approvalResultWordKeys(
        resolution: String,
        effectUnknown: Bool,
        sourceFeatureId: String,
        originalEffect: String?,
        materialization: ApprovalMaterialization
    ) -> [String] {
        let effect = resolution == "accepted" ? originalEffect : nil
        let originalResult: String?
        if effect == "handoff-started" {
            originalResult = "originalApprovalCopy.handoffApproved"
        } else if effect == "profile-written" {
            originalResult = "originalApprovalCopy.approvedProfile"
        } else if resolution == "rejected" && sourceFeatureId == "F225" {
            originalResult = "originalApprovalCopy.handoffRejected"
        } else {
            originalResult = nil
        }
        var keys = [originalResult ?? "approvalResultLineCopy.resolutions.\(resolution)"]
        if let effect, originalResult == nil {
            keys.append("approvalEffectCopy.effects.\(effect)")
        } else if effect == nil && resolution == "accepted" {
            if materialization.state == "in_progress" {
                keys.append("approvalResultLineCopy.inProgress")
            } else if materialization.state == "failed" {
                keys.append(writesRecordsProducers.contains(sourceFeatureId)
                    ? "approvalResultLineCopy.writeFailed"
                    : "approvalResultLineCopy.failed")
            } else if effectUnknown {
                keys.append("approvalResultLineCopy.effectUnknown")
            }
        }
        return keys
    }

    // MARK: - F221 Taste Proposal

    private static func deriveF221(
        item: ApprovalHubItem,
        original: JSONValue?,
        ui: ApprovalCardUIState,
        verified: Bool,
        blocked: Bool,
        version: Int
    ) -> ApprovalCardDerivation {
        let status: String? = verified ? original?["status"]?.stringValue : nil
        let stale = item.expiresAt != nil && item.expiresAt! < ui.now
        let pending = item.resolution == "open"
        let recovering = status == "approving"
        let policyLocked = status != "pending" && !recovering
        let canApprove = recovering || (pending && item.inlineApprovable && !stale)
        let canReject = pending && !recovering
        let busy = ui.busy == true
        let disabled = busy || blocked || policyLocked
        let approveKey = busy ? "submitting" : recovering ? "resume" : "approve"
        let rejectKey = stale ? "clear" : "reject"

        var actions: [ApprovalContractAction] = []
        if canApprove {
            let digest = item.detail["decisionDigest"]?.stringValue
            actions.append(ApprovalContractAction(
                id: "approve",
                enabled: !disabled,
                copyKey: "domainApprovalCopy.\(approveKey)",
                request: ApprovalContractRequest(
                    method: "POST",
                    path: "/api/taste-proposals/\(item.proposalId)/approve",
                    body: digest.map { .object(["decisionDigest": .string($0)]) }
                )
            ))
        }
        if canReject {
            actions.append(ApprovalContractAction(
                id: "reject",
                enabled: !disabled,
                copyKey: "domainApprovalCopy.\(rejectKey)",
                request: ApprovalContractRequest(
                    method: "POST",
                    path: "/api/taste-proposals/\(item.proposalId)/reject",
                    body: nil
                )
            ))
        }

        let takeaway = item.detail["takeaway"]?.stringValue ?? ""
        let scene = item.detail["scene"]?.stringValue ?? ""
        let dimension = item.detail["dimension"]?.stringValue ?? ""
        let tags = stringArray(item.detail["tags"])
        let rawPrivacy = item.detail["privacy"]?.stringValue
        let privacy = rawPrivacy == "sensitive" ? "sensitive" : rawPrivacy == "public" ? "public" : "privacyUnknown"
        let originalOpen = rawPrivacy == "public"
        let quotes: [String]
        if let arr = item.detail["quotes"]?.arrayValue {
            quotes = arr.compactMap { $0.stringValue }
        } else {
            quotes = [item.detail["quote"]?.stringValue ?? ""]
        }
        let correction = item.detail["correction"]
        let correctionReason: JSONValue = (correction?.objectValue != nil && correction?["reason"] != nil)
            ? .string(correction?["reason"]?.stringValue ?? "")
            : .null
        let patch: JSONValue = (correction?.objectValue != nil && correction?["suggestedPatch"] != nil)
            ? (correction?["suggestedPatch"] ?? .null)
            : .null

        let content = JSONValue.object([
            "takeaway": .string(takeaway),
            "scene": .string(scene),
            "dimension": .string(dimension),
            "tags": .array(tags.map { .string($0) }),
            "privacy": .string(privacy),
            "originalOpen": .bool(originalOpen),
            "quotes": .array(quotes.map { .string($0) }),
            "correctionReason": correctionReason,
            "patch": patch,
        ])

        let dimValue = knownTasteDimensions.contains(dimension)
            ? "domainApprovalCopy.dimensions.\(dimension)"
            : "domainApprovalCopy.unknown"
        let fields: [ApprovalContractField] = [
            ApprovalContractField(copyKey: "domainApprovalCopy.scene", value: .string(scene), emptyCopyKey: nil, valueCopyKey: nil, kind: "text"),
            ApprovalContractField(copyKey: "domainApprovalCopy.dimension", value: .string(dimValue), emptyCopyKey: nil, valueCopyKey: nil, kind: "copy"),
            ApprovalContractField(copyKey: "domainApprovalCopy.tags", value: .string(tags.joined(separator: " · ")), emptyCopyKey: nil, valueCopyKey: nil, kind: "text"),
            ApprovalContractField(copyKey: "domainApprovalCopy.privacy", value: .string("domainApprovalCopy.\(privacy)"), emptyCopyKey: nil, valueCopyKey: nil, kind: "copy"),
        ]

        let receiptLeaf: String?
        if item.resolution == "open" {
            receiptLeaf = nil
        } else if item.resolution == "accepted" {
            receiptLeaf = "accepted.\(item.materialization.state)"
        } else if item.resolution == "rejected" {
            receiptLeaf = "rejectedResult"
        } else {
            receiptLeaf = "closedResult"
        }
        let receiptKeys = receiptLeaf.map { ["domainApprovalCopy.\($0)"] } ?? []

        return ApprovalCardDerivation(
            producerId: "F221",
            cardContractVersion: version,
            proposalId: item.proposalId,
            title: item.summary,
            mode: verified ? "native" : "read-only",
            read: "/api/taste-proposals/\(encodePathSegment(item.proposalId))",
            fields: fields,
            context: nil,
            changes: nil,
            noticeKeys: nil,
            content: content,
            originalText: nil,
            actions: actions,
            receiptKeys: receiptKeys,
            isVersionFallback: false
        )
    }

    // MARK: - Rounds (`approvalRoundContract`)

    public static func decisionEntries(_ items: [OwnerAttentionItem]) -> [DecisionRoundEntry] {
        var counts: [String: Int] = [:]
        for item in items {
            if let key = item.decision?.approval?.round?.key {
                counts[key, default: 0] += 1
            }
        }
        var entries: [DecisionRoundEntry] = []
        var roundIndices: [String: Int] = [:]
        for item in items {
            guard let key = item.decision?.approval?.round?.key, (counts[key] ?? 0) >= 2 else {
                entries.append(.card(item))
                continue
            }
            if let idx = roundIndices[key], case .round(let rk, var list) = entries[idx] {
                list.append(item)
                entries[idx] = .round(key: rk, items: list)
            } else {
                roundIndices[key] = entries.count
                entries.append(.round(key: key, items: [item]))
            }
        }
        return entries
    }

    public static func roundChanges(for item: OwnerAttentionItem) -> [JSONValue] {
        guard let approval = item.decision?.approval,
              let before = approval.round?.replaced?.before
        else { return [] }
        let after = approval.detail
        var changes: [JSONValue] = []
        let was = stringArray(before["preferredCats"])
        let now = stringArray(after["preferredCats"])
        if was.joined(separator: "\n") != now.joined(separator: "\n") {
            changes.append(.object([
                "field": .string("preferredCats"),
                "removed": .array(was.filter { !now.contains($0) }.map { .string($0) }),
                "added": .array(now.filter { !was.contains($0) }.map { .string($0) }),
                "kept": .array(now.filter { was.contains($0) }.map { .string($0) }),
            ]))
        }
        for catId in now {
            let from = memberEffort(before["memberEfforts"], id: catId)
            let to = memberEffort(after["memberEfforts"], id: catId)
            if from != to {
                changes.append(.object([
                    "field": .string("memberEfforts"),
                    "catId": .string(catId),
                    "before": from.map { .string($0) } ?? .null,
                    "after": to.map { .string($0) } ?? .null,
                ]))
            }
        }
        if nonEmptyRawText(before["title"]) != nonEmptyRawText(after["title"]) {
            changes.append(.object(["field": .string("title")]))
        }
        for field in ["projectPath", "reportingMode"] {
            let b = nonEmptyRawText(before[field])
            let a = nonEmptyRawText(after[field])
            if b != a {
                changes.append(.object([
                    "field": .string(field),
                    "before": b.map { .string($0) } ?? .null,
                    "after": a.map { .string($0) } ?? .null,
                ]))
            }
        }
        if nonEmptyRawText(before["suggestedGroupId"]) != nonEmptyRawText(after["suggestedGroupId"]) {
            changes.append(.object(["field": .string("suggestedGroupId")]))
        }
        if nonEmptyRawText(before["initialMessage"]) != nonEmptyRawText(after["initialMessage"]) {
            changes.append(.object(["field": .string("initialMessage")]))
        }
        return changes
    }

    public static func deriveRound(
        _ input: ApprovalRoundContractInput,
        eligibleApproveItemIds: Set<String>? = nil,
        eligibleRevisionItemIds: Set<String>? = nil
    ) -> ApprovalRoundDerivation {
        let decidedSet = Set(input.decidedIds)
        let writingSet = Set(input.writingIds)
        let free = input.items.filter { !decidedSet.contains($0.id) && !writingSet.contains($0.id) }
        let local = input.localAsk ?? ApprovalRoundLocalAsk()

        // roundAskState
        var latestAsk: ApprovalRoundAsk?
        for item in input.items {
            let round = item.decision?.approval?.round
            for candidate in [round?.ask, round?.replaced?.ask].compactMap({ $0 }) {
                let later = latestAsk == nil || candidate.requestedAt > latestAsk!.requestedAt
                let sameButAnswered = latestAsk?.messageId == candidate.messageId && candidate.answer != nil && latestAsk?.answer == nil
                if later || sameButAnswered {
                    latestAsk = candidate
                }
            }
        }
        let askedAnswer: ApprovalRoundAnswer?
        let askedWaitingIds: [String]
        if let latest = latestAsk {
            let after = input.items
                .map { $0.decision?.approval?.createdAt ?? 0 }
                .filter { $0 > latest.requestedAt }
            askedAnswer = latest.answer ?? (after.isEmpty ? nil : ApprovalRoundAnswer(count: after.count, at: after.max()!))
            if askedAnswer != nil {
                askedWaitingIds = []
            } else {
                askedWaitingIds = input.items
                    .filter { !decidedSet.contains($0.id) && $0.decision?.approval?.round?.ask?.messageId == latest.messageId }
                    .map(\.id)
            }
        } else {
            askedAnswer = nil
            askedWaitingIds = []
        }

        // roundLocalAskState
        let sentUnlisted = local.sent != nil && latestAsk?.instruction != local.sent?.text
        let waitingIds: [String] = sentUnlisted ? free.map(\.id) : askedWaitingIds
        let askPhase: String
        if local.sending == true {
            askPhase = "sending"
        } else if sentUnlisted {
            askPhase = "sent-unlisted"
        } else if askedAnswer != nil {
            askPhase = "answered"
        } else if !waitingIds.isEmpty {
            askPhase = "waiting"
        } else {
            askPhase = "idle"
        }

        let waitingSet = Set(waitingIds)
        let producer = input.items.first?.decision?.approval?.sourceFeatureId ?? "F128"
        let version = ApprovalCardVersionGate.supportedVersion(for: producer) ?? 1

        // roundFooterPolicy — apply per-card verified/version eligibility when provided by the app store.
        let actionable = free.filter { item in
            guard !waitingSet.contains(item.id) else { return false }
            if let eligibleApproveItemIds { return eligibleApproveItemIds.contains(item.id) }
            return true
        }
        let revisionFree = free.filter { item in
            if let eligibleRevisionItemIds { return eligibleRevisionItemIds.contains(item.id) }
            return true
        }
        let trimmedInstruction = input.instruction.trimmingCharacters(in: .whitespacesAndNewlines)
        let typing = !trimmedInstruction.isEmpty
        let sending = local.sending == true
        let approving = local.approving == true
        let schedules = producer == "F139"
        let showApprove = !typing && !sending && !actionable.isEmpty
        let approveEnabled = !approving
        let inputDisabled = sending
        let canSend = typing && !sending
        let showAskActions = typing
        let sendKey = sending ? "askSending" : "askSend"
        let clearKey = "askClear"
        let canAsk = producer == "F128" && revisionFree.count >= 2 && waitingSet.isEmpty
        let allActionable = actionable.count == input.items.count
        let approveKey: String
        if approving {
            approveKey = "approving"
        } else if allActionable {
            approveKey = schedules ? "approveAllSchedules" : "approveAll"
        } else {
            approveKey = schedules ? "approveRestSchedules" : "approveRest"
        }
        let approveArgs = allActionable ? [] : [actionable.count]

        // roundApproveTargets
        let native = actionable.filter { $0.decision?.approval?.sourceFeatureId == "F128" }
        let nativeIds = Set(native.map(\.id))
        let batchable = actionable.filter { !nativeIds.contains($0.id) && isDecisionBatchable($0) }
        let writeItems = native + batchable

        let boundRequests: [ApprovalRoundBoundRequest] = writeItems.compactMap { item in
            guard let approval = item.decision?.approval else { return nil }
            if approval.sourceFeatureId == "F128" {
                let body = threadApproveBody(detail: approval.detail, draft: input.drafts?[approval.proposalId])
                return ApprovalRoundBoundRequest(
                    itemId: item.id,
                    proposalId: approval.proposalId,
                    sourceFeatureId: approval.sourceFeatureId,
                    request: ApprovalContractRequest(
                        method: "POST",
                        path: "/api/proposals/\(encodePathSegment(approval.proposalId))/approve",
                        body: .object(body)
                    )
                )
            }
            guard let base = producerEndpointBases[approval.sourceFeatureId] else { return nil }
            return ApprovalRoundBoundRequest(
                itemId: item.id,
                proposalId: approval.proposalId,
                sourceFeatureId: approval.sourceFeatureId,
                request: ApprovalContractRequest(
                    method: "POST",
                    path: "\(base)/\(approval.proposalId)/approve",
                    body: nil
                )
            )
        }

        let approvePlan: ApprovalRoundApprovePlan? = (showApprove && (eligibleApproveItemIds == nil || !boundRequests.isEmpty))
            ? ApprovalRoundApprovePlan(
                copyKey: "mailboxV2RoundCopy.\(approveKey)",
                parameters: approveArgs,
                enabled: approveEnabled,
                ids: actionable.compactMap { $0.decision?.approval?.proposalId },
                requests: boundRequests.map(\.request),
                boundRequests: boundRequests
            )
            : nil

        let freeProposalIds = revisionFree.compactMap { $0.decision?.approval?.proposalId }
        let revisionRequest: ApprovalContractRequest?
        if canAsk && canSend && !freeProposalIds.isEmpty {
            var effortEdits: [String: JSONValue] = [:]
            for id in freeProposalIds {
                if let efforts = input.drafts?[id]?.memberEfforts {
                    effortEdits[id] = .object(efforts.mapValues { .string($0) })
                }
            }
            var body: [String: JSONValue] = [
                "proposalIds": .array(freeProposalIds.map { .string($0) }),
                "instruction": .string(trimmedInstruction),
            ]
            if !effortEdits.isEmpty {
                body["memberEffortsByProposal"] = .object(effortEdits)
            }
            revisionRequest = ApprovalContractRequest(
                method: "POST",
                path: "/api/proposals/request-revision",
                body: .object(body)
            )
        } else {
            revisionRequest = nil
        }

        let revisionPlan: ApprovalRoundRevisionPlan? = canAsk
            ? ApprovalRoundRevisionPlan(
                copyKey: "mailboxV2RoundCopy.askPlaceholder",
                count: revisionFree.count,
                inputDisabled: inputDisabled,
                clear: showAskActions ? ApprovalRoundButton(copyKey: "mailboxV2RoundCopy.\(clearKey)", enabled: !inputDisabled) : nil,
                send: showAskActions ? ApprovalRoundButton(copyKey: "mailboxV2RoundCopy.\(sendKey)", enabled: canSend) : nil,
                request: revisionRequest
            )
            : nil

        return ApprovalRoundDerivation(
            producerId: producer,
            cardContractVersion: version,
            entries: decisionEntries(input.items),
            askPhase: askPhase,
            waitingIds: waitingIds,
            changesByItemId: input.items.map { ($0.id, roundChanges(for: $0)) },
            approve: approvePlan,
            revision: revisionPlan
        )
    }

    public static func isDecisionBatchable(_ item: OwnerAttentionItem) -> Bool {
        guard item.group == .decisions, let approval = item.decision?.approval else { return false }
        if let expiresAt = approval.expiresAt, expiresAt < Int64(Date().timeIntervalSince1970 * 1000) {
            return false
        }
        let hasEntityConflict = approval.sourceFeatureId == "F260" && approval.detail["conflict"] != nil && approval.detail["conflict"]?.isNull == false
        return approval.resolution == "open"
            && approval.inlineApprovable
            && approval.decisionMode != "claim-select"
            && !hasEntityConflict
    }

    // MARK: - Small Helpers

    public static func memberEffort(_ value: JSONValue?, id: String) -> String? {
        guard case .object(let obj) = value,
              let raw = obj[id]?.stringValue,
              cliEffortValues.contains(raw)
        else { return nil }
        return raw
    }

    private static func validMemberEfforts(_ value: JSONValue?, members: [String]) -> Bool {
        guard let value else { return true }
        guard case .object(let obj) = value else { return false }
        return obj.keys.allSatisfy { id in
            !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                && members.contains(id)
                && memberEffort(value, id: id) != nil
        }
    }

    private static func nonEmptyString(_ value: JSONValue?) -> String? {
        guard let s = value?.stringValue else { return nil }
        let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private static func nonEmptyRawText(_ value: JSONValue?) -> String? {
        guard let s = value?.stringValue, !s.isEmpty else { return nil }
        return s
    }

    private static func isFiniteTime(_ value: JSONValue?) -> Bool {
        if let n = value?.doubleValue { return n.isFinite }
        if let s = value?.stringValue { return !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        return false
    }

    private static func stringArray(_ value: JSONValue?) -> [String] {
        guard case .array(let arr) = value else { return [] }
        return arr.compactMap { $0.stringValue }
    }

    private static func stringDictionary(_ value: JSONValue?) -> [String: String]? {
        guard case .object(let obj) = value else { return nil }
        var out: [String: String] = [:]
        for (k, v) in obj {
            if let s = v.stringValue { out[k] = s }
        }
        return out
    }

    private static func trimLeadingWhitespace(_ text: String) -> String {
        var idx = text.startIndex
        while idx < text.endIndex && text[idx].isWhitespace {
            idx = text.index(after: idx)
        }
        return String(text[idx...])
    }

    private static func encodePathSegment(_ raw: String) -> String {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove("/")
        allowed.remove("?")
        allowed.remove("#")
        return raw.addingPercentEncoding(withAllowedCharacters: allowed) ?? raw
    }
}
