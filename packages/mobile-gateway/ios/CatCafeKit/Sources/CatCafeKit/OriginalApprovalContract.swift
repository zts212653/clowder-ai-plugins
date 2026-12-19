import Foundation

/// The two producers that keep the human-readable content on a published rich card.
/// A matching status read by itself does not grant write eligibility.
public enum OriginalApprovalProducer: String, Sendable, CaseIterable {
    case handoff = "F225"
    case profile = "F231"

    public var route: String { self == .handoff ? "session-handoff" : "profile-updates" }
    private var prefix: String { self == .handoff ? "handoff" : "profile-update" }

    func matches(_ item: ApprovalHubItem, proof: JSONValue?) -> Bool {
        guard item.sourceFeatureId == rawValue, item.resolution == "open",
              item.navigation.state == "anchored", let ref = item.navigation.approvalCardRef,
              let card = proof?["cardRef"], let block = proof?["block"],
              card["threadId"] == .string(ref.threadId), card["messageId"] == .string(ref.messageId),
              card["blockId"] == .string(prefix + "-" + item.proposalId),
              block["id"] == card["blockId"], block["kind"] == .string("card"), block["v"] == .int(1),
              block["title"]?.stringValue != nil,
              block["meta"]?["approval"] == .object([
                "producerId": .string(rawValue), "canonicalProposalId": .string(item.proposalId)
              ]),
              let actions = block["actions"]?.arrayValue, actions.count == 2 else { return false }
        if let body = block["bodyMarkdown"], body.stringValue == nil { return false }
        if let tone = block["tone"], !["info", "success", "warning", "danger"].contains(tone.stringValue ?? "") {
            return false
        }
        if let fields = block["fields"] {
            guard let rows = fields.arrayValue, rows.allSatisfy({
                $0["label"]?.stringValue != nil && $0["value"]?.stringValue != nil
            }) else { return false }
        }
        return ["approve", "reject"].allSatisfy { verb in
            actions.contains {
                $0["action"] == .string(prefix + ":" + verb)
                    && $0["payload"] == .object(["proposalId": .string(item.proposalId)])
            }
        }
    }

    public func receiptKey(_ status: String) -> String? {
        receipt(status).map { "originalApprovalCopy." + $0 }
    }

    private func receipt(_ status: String) -> String? {
        switch (self, status) {
        case (.handoff, "approved"): "handoffApproved"
        case (.handoff, "rejected"): "handoffRejected"
        case (.handoff, "expired"): "expired"
        case (.profile, "approved"): "approvedProfile"
        case (.profile, "rejected"): "rejectedProfile"
        default: nil
        }
    }

    func derive(_ input: ApprovalCardContractInput, version: Int, verified: Bool) -> ApprovalCardDerivation {
        let item = input.item
        let known = verified && item.ownerUserId?.isEmpty == false && matches(item, proof: input.originalCard)
        let status = known ? input.original?["status"]?.stringValue ?? "unknown" : "unknown"
        let enabled = known && status == "pending" && input.ui.busy != true && input.ui.writeBlocked != true
        let id = item.proposalId.addingPercentEncoding(withAllowedCharacters: Self.segmentCharacters) ?? item.proposalId
        let read = "/api/\(route)/\(id)"
        let block = input.originalCard?["block"]
        var title = block?["title"]?.stringValue ?? item.summary
        if self == .handoff && title.hasPrefix("🔄") {
            title = String(title.dropFirst().drop(while: \.isWhitespace))
        }
        let fields = block?["fields"]?.arrayValue ?? []
        let body = block?["bodyMarkdown"]?.stringValue ?? ""
        var content: [String: JSONValue] = ["bodyMarkdown": .string(body), "originalFields": .array(fields)]
        var rows: [ApprovalContractField] = []
        switch self {
        case .handoff:
            let handoff = Self.handoffContent(fields)
            rows = handoff.rows
            content["handoff"] = handoff.value
            content["rejection"] = HandoffFeedback.policy
            if title == "提议 session 接力（封印当前 → 续接 fresh 自己）" {
                content["titleKey"] = .string("originalApprovalCopy.handoffTitle")
            }
            if body.hasSuffix(" 想在干净断点封印当前 session，把这份亲手写的交接带给续接的自己。") {
                content["bodyCopyKey"] = .string("originalApprovalCopy.handoffReason")
            }
        case .profile:
            if Self.defaultProfileTitles.contains(title)
                || title.range(of: #"^提议更新 .+ 的关系档案（primer）$"#, options: .regularExpression) != nil {
                content["titleKey"] = .string("originalApprovalCopy.profileTitle")
            }
            let capsule = fields.contains { $0["label"] == .string("目标") && $0["value"] == .string("capsule.md") }
            let target = capsule ? "openingCapsule" : (title.contains("（corpus）") ? "sharedProfile" : "relationshipProfile")
            content["targetKey"] = block == nil ? .null : .string("originalApprovalCopy." + target)
            content["signal"] = fields.first { $0["label"] == .string("来源") }?["value"] ?? .null
            content["diff"] = Self.profileDiff(body)
        }
        let settled = receiptKey(status)
        let approveKey = self == .profile ? "approveProfile" : (input.ui.busy == true ? "processing" : "approveHandoff")
        let actions: [ApprovalContractAction] = settled == nil ? ["approve", "reject"].map { verb in
            let feedback = self == .handoff && verb == "reject" ? input.feedback : nil
            let payload: JSONValue = feedback.map { .object(["feedback": $0]) } ?? .object([:])
            return ApprovalContractAction(
                id: verb, enabled: enabled, copyKey: "originalApprovalCopy." + (verb == "approve" ? approveKey : "reject"),
                request: ApprovalContractRequest(path: read + "/" + verb, body: payload)
            )
        } : []
        return ApprovalCardDerivation(
            producerId: rawValue, cardContractVersion: version, proposalId: item.proposalId,
            title: title, mode: known ? "native" : "read-only", read: read, fields: rows, context: nil,
            changes: nil, noticeKeys: nil, content: .object(content), originalText: nil, actions: actions,
            receiptKeys: settled.map { [$0] } ?? [], isVersionFallback: false
        )
    }

    // Only the publisher's templates use shared copy. An author's title stays verbatim in every state.
    private static let defaultProfileTitles: Set<String> = [
        "提议更新开场简介",
        "提议更新共享事实档案（corpus）",
        "守望猫提议更新关系档案（primer）",
    ]

    private static let segmentCharacters = CharacterSet(
        charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.!~*'()"
    )

    private static func handoffContent(_ fields: [JSONValue]) -> (value: JSONValue, rows: [ApprovalContractField]) {
        let metadata = ["封印 session": "session", "本线程交接": "history", "本会话压缩": "compression",
                        "worktree": "worktree", "commits": "commits"]
        let labels = ["已完成": "done", "下一步": "next", "gotchas": "gotchas"]
        var handoff: [String: JSONValue] = [:]
        var content: [JSONValue] = []
        var rows: [ApprovalContractField] = []
        for field in fields {
            let label = field["label"]?.stringValue ?? ""
            if let key = metadata[label] {
                if handoff[key] == nil { handoff[key] = field }
            } else {
                content.append(field)
                rows.append(ApprovalContractField(
                    copyKey: "originalApprovalCopy." + (labels[label] ?? "details"), value: field["value"] ?? .null,
                    emptyCopyKey: nil, valueCopyKey: nil, kind: nil, originalLabel: labels[label] == nil ? label : nil
                ))
            }
        }
        handoff["content"] = .array(content)
        return (.object(handoff), rows)
    }

    /// Only the producer's *matching* fenced sections are structural. A note can itself contain Markdown fences.
    static func profileDiff(_ body: String) -> JSONValue {
        guard let match = profileBody.firstMatch(in: body, range: NSRange(body.startIndex..., in: body)) else {
            return .null
        }
        let source = body as NSString
        var rationale = source.substring(with: match.range(at: 1))
        if let section = generatedDiff.firstMatch(in: rationale, range: NSRange(rationale.startIndex..., in: rationale)) {
            rationale = (rationale as NSString).substring(with: section.range(at: 1))
        }
        return .object([
            "rationale": .string(rationale), "before": .string(source.substring(with: match.range(at: 3))),
            "after": .string(source.substring(with: match.range(at: 4)))
        ])
    }

    private static let profileBody = try! NSRegularExpression(
        pattern: #"^([\s\S]*)\n\n\*\*当前内容：\*\*\n(\x60{3,})\n([\s\S]*?)\n\2\n\n\*\*提议改为：\*\*\n\2\n([\s\S]*?)\n\2\z"#
    )
    private static let generatedDiff = try! NSRegularExpression(
        pattern: #"^([\s\S]*)\n\n\*\*改动（[^*\n]+）：\*\*\n(~{3,})diff\n[\s\S]*?\n\2\z"#
    )
}

public enum HandoffFeedback {
    public static let reasonCodes = ["not_important", "wrong_lane", "bad_evidence", "not_now", "wrong", "other"]
    public static let maxDetailLength = 500

    static let policy: JSONValue = .object([
        "reasonCodes": .array(reasonCodes.map { .string($0) }), "copyPrefix": .string("humanDispositionCopy"),
        "maxDetailLength": .int(maxDetailLength), "otherRequiresDetail": .bool(true), "allowSkip": .bool(true)
    ])

    public static func make(reason: String, detail: String) -> JSONValue? {
        guard reasonCodes.contains(reason) else { return nil }
        var feedback: [String: JSONValue] = ["reasonCode": .string(reason)]
        if reason == "other" {
            let trimmed = detail.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, trimmed.utf16.count <= maxDetailLength else { return nil }
            feedback["detail"] = .string(trimmed)
        }
        return .object(feedback)
    }
}
