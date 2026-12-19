import Foundation

public enum OriginalApprovalDecision: String, CaseIterable, Sendable {
    case approve, reject
}

public enum ShellCopyFetchResult: Sendable {
    case updated(table: ShellCopyTableV1, etag: String?)
    case notModified
    case unavailable
}

public extension GatewayClient {
    /// `GET /v1/ui/shell-copy` with ETag / `If-None-Match` 304 support.
    /// Returns `.unavailable` on 404 (older host) so the app cleanly uses its bundled fallback table.
    func fetchShellCopy(ifNoneMatch: String? = nil) async throws -> ShellCopyFetchResult {
        var headers: [String: String] = [:]
        if let ifNoneMatch, !ifNoneMatch.isEmpty {
            headers["If-None-Match"] = ifNoneMatch
        }
        let (data, http) = try await perform(
            "GET",
            path: ["v1", "ui", "shell-copy"],
            headers: headers,
            timeout: 15,
            passing: [304, 404]
        )
        if http.statusCode == 304 { return .notModified }
        if http.statusCode == 404 { return .unavailable }
        let table = try decode(ShellCopyTableV1.self, data)
        let etag = http.value(forHTTPHeaderField: "ETag")
        return .updated(table: table, etag: etag)
    }

    /// `GET /v1/todo` (`?fresh=1` optional) → lossless `OwnerAttentionSnapshotV1`.
    func fetchTodo(fresh: Bool = false) async throws -> OwnerAttentionSnapshotV1 {
        let query = fresh ? [URLQueryItem(name: "fresh", value: "1")] : []
        let (data, _) = try await perform("GET", path: ["v1", "todo"], query: query, timeout: 15)
        return try decode(OwnerAttentionSnapshotV1.self, data)
    }

    /// `GET /v1/todo/items/:id` → authoritative single-item confirmation read.
    func fetchTodoItem(id: String, attempt: OwnerAttentionAttemptQuery? = nil) async throws -> OwnerAttentionItemReadV1 {
        let (data, _) = try await perform(
            "GET",
            path: ["v1", "todo", "items", id],
            query: attempt?.queryItems ?? []
        )
        return try decode(OwnerAttentionItemReadV1.self, data)
    }

    /// `POST /v1/todo/actions` → mailbox-owned actions (`mark_seen`, `mark_done`, `not_now`, `ignore`, `undo_ignore`, `set_verdict`, `ignore_decision`, `restore_decision`, `discard_draft`).
    func performTodoAction(_ action: OwnerAttentionActionRequest) async throws -> OwnerAttentionActionResponse {
        let body = try encoder.encode(action)
        let (data, _) = try await perform("POST", path: ["v1", "todo", "actions"], body: body, timeout: 15)
        return try decode(OwnerAttentionActionResponse.self, data)
    }

    /// `GET /v1/approval-hub/pending` → carries `manifest` with per-producer `cardContractVersion`.
    func fetchApprovalHubPending() async throws -> ApprovalHubPendingResponse {
        let (data, _) = try await perform("GET", path: ["v1", "approval-hub", "pending"], timeout: 15)
        return try decode(ApprovalHubPendingResponse.self, data)
    }

    /// `GET /v1/approval-hub/settled/page` → paginated Handled history (preserves 503 `APPROVAL_HISTORY_PREPARING`).
    func fetchApprovalHistoryPage(
        limit: Int = 30,
        cursor: String? = nil,
        producer: String? = nil,
        resolution: String? = nil
    ) async throws -> ApprovalHistoryPageResult {
        var query = [URLQueryItem(name: "limit", value: String(limit))]
        if let cursor, !cursor.isEmpty { query.append(URLQueryItem(name: "cursor", value: cursor)) }
        if let producer, !producer.isEmpty { query.append(URLQueryItem(name: "producer", value: producer)) }
        if let resolution, !resolution.isEmpty { query.append(URLQueryItem(name: "resolution", value: resolution)) }
        let (data, http) = try await perform(
            "GET",
            path: ["v1", "approval-hub", "settled", "page"],
            query: query,
            timeout: 15,
            passing: [503]
        )
        if http.statusCode == 503 {
            if let raw = try? decode(JSONValue.self, data), raw["code"]?.stringValue == "APPROVAL_HISTORY_PREPARING" {
                return .preparing
            }
            throw GatewayError.http(status: 503, code: "APPROVAL_HISTORY_UNAVAILABLE", message: nil)
        }
        return .ready(try decode(ApprovalHistoryPage.self, data))
    }

    /// `GET /v1/todo/history/mentions` → read-only Handled `@`s and Ignored items.
    func fetchHandledMentions(
        personalView: String = "visible",
        mentionPeriod: String = "handled",
        offset: Int = 0,
        limit: Int = 20
    ) async throws -> JSONValue {
        let query = [
            URLQueryItem(name: "personalView", value: personalView),
            URLQueryItem(name: "mentionPeriod", value: mentionPeriod),
            URLQueryItem(name: "offset", value: String(offset)),
            URLQueryItem(name: "limit", value: String(limit)),
        ]
        let (data, _) = try await perform("GET", path: ["v1", "todo", "history", "mentions"], query: query, timeout: 15)
        return try decode(JSONValue.self, data)
    }

    /// `POST /v1/todo/history/mentions/restore` → put a handled `@` back on To-do.
    func restoreHandledMention(threadId: String, messageId: String, expectedRevision: Int) async throws -> JSONValue {
        let body: JSONValue = .object([
            "threadId": .string(threadId),
            "messageId": .string(messageId),
            "expectedRevision": .int(expectedRevision),
        ])
        let encoded = try encoder.encode(body)
        let (data, _) = try await perform("POST", path: ["v1", "todo", "history", "mentions", "restore"], body: encoded, timeout: 15)
        return try decode(JSONValue.self, data)
    }

    /// `GET /v1/config/thread-attention` → attention groups for F128 group choice.
    func fetchThreadAttentionConfig() async throws -> ThreadAttentionConfigResponse {
        let (data, _) = try await perform("GET", path: ["v1", "config", "thread-attention"])
        return try decode(ThreadAttentionConfigResponse.self, data)
    }

    /// `GET /v1/cats/metadata` → full cat catalog for F128 effort & provider metadata.
    func fetchCatsMetadata() async throws -> [HostCatMetadata] {
        let (data, _) = try await perform("GET", path: ["v1", "cats", "metadata"])
        return try decode(HostCatsMetadataResponse.self, data).cats
    }

    /// `GET /v1/conversations/:id/draft` → full composer draft text for the To-do Drafts group.
    func fetchConversationDraft(conversationId: String) async throws -> JSONValue {
        let (data, _) = try await perform("GET", path: ["v1", "conversations", conversationId, "draft"])
        return try decode(JSONValue.self, data)
    }

    // MARK: - Producer F128 (Thread Proposals)

    func fetchThreadProposal(id: String) async throws -> JSONValue {
        let (data, _) = try await perform("GET", path: ["v1", "proposals", id])
        let raw = try decode(JSONValue.self, data)
        return raw["proposal"] ?? raw
    }

    func approveThreadProposal(id: String, body: JSONValue) async throws -> JSONValue {
        let encoded = try encoder.encode(body)
        let (data, _) = try await perform("POST", path: ["v1", "proposals", id, "approve"], body: encoded, timeout: 20)
        return try decode(JSONValue.self, data)
    }

    func rejectThreadProposal(id: String, body: JSONValue = .object([:])) async throws -> JSONValue {
        let encoded = try encoder.encode(body)
        let (data, _) = try await perform("POST", path: ["v1", "proposals", id, "reject"], body: encoded, timeout: 15)
        return try decode(JSONValue.self, data)
    }

    func requestThreadProposalRevision(id: String, body: JSONValue) async throws -> JSONValue {
        let encoded = try encoder.encode(body)
        let (data, _) = try await perform("POST", path: ["v1", "proposals", id, "request-revision"], body: encoded, timeout: 15)
        return try decode(JSONValue.self, data)
    }

    func requestRoundProposalRevision(body: JSONValue) async throws -> JSONValue {
        let encoded = try encoder.encode(body)
        let (data, _) = try await perform("POST", path: ["v1", "proposals", "request-revision"], body: encoded, timeout: 15)
        return try decode(JSONValue.self, data)
    }

    // MARK: - Producer F139 (Schedule Mutation Proposals)

    func fetchScheduleProposal(id: String) async throws -> JSONValue {
        let (data, _) = try await perform("GET", path: ["v1", "schedule-proposals", id])
        let raw = try decode(JSONValue.self, data)
        return raw["proposal"] ?? raw
    }

    func approveScheduleProposal(id: String, body: JSONValue = .object([:])) async throws -> JSONValue {
        let encoded = try encoder.encode(body)
        let (data, _) = try await perform("POST", path: ["v1", "schedule-proposals", id, "approve"], body: encoded, timeout: 20)
        return try decode(JSONValue.self, data)
    }

    func rejectScheduleProposal(id: String, body: JSONValue = .object([:])) async throws -> JSONValue {
        let encoded = try encoder.encode(body)
        let (data, _) = try await perform("POST", path: ["v1", "schedule-proposals", id, "reject"], body: encoded, timeout: 15)
        return try decode(JSONValue.self, data)
    }

    // A handoff read wraps its status, a profile read returns the record directly.
    func fetchOriginalProposal(_ producer: OriginalApprovalProducer, id: String) async throws -> JSONValue {
        let (data, _) = try await perform("GET", path: ["v1", producer.route, id])
        let response = try decode(JSONValue.self, data)
        let record = producer == .handoff ? response["proposal"] : response
        guard let record, record["proposalId"] == .string(id), record["status"]?.stringValue != nil else {
            throw GatewayError.decoding("Invalid original approval status")
        }
        return record
    }

    func decideOriginalProposal(
        _ producer: OriginalApprovalProducer, id: String, decision: OriginalApprovalDecision, body: JSONValue
    ) async throws {
        _ = try await perform("POST", path: ["v1", producer.route, id, decision.rawValue],
                              body: try encoder.encode(body), timeout: 20)
    }

    // MARK: - Producer F221 (Taste Proposals)

    func fetchTasteProposal(id: String) async throws -> JSONValue {
        let (data, _) = try await perform("GET", path: ["v1", "taste-proposals", id])
        let raw = try decode(JSONValue.self, data)
        return raw["proposal"] ?? raw
    }

    func fetchTasteDecisionPreview(id: String) async throws -> JSONValue {
        let (data, _) = try await perform("GET", path: ["v1", "taste-proposals", id, "decision-preview"])
        return try decode(JSONValue.self, data)
    }

    func approveTasteProposal(id: String, decisionDigest: String?) async throws -> JSONValue {
        let body: JSONValue = decisionDigest.map { .object(["decisionDigest": .string($0)]) } ?? .object([:])
        let encoded = try encoder.encode(body)
        let (data, _) = try await perform("POST", path: ["v1", "taste-proposals", id, "approve"], body: encoded, timeout: 20)
        return try decode(JSONValue.self, data)
    }

    func rejectTasteProposal(id: String) async throws -> JSONValue {
        let encoded = try encoder.encode(JSONValue.object([:]))
        let (data, _) = try await perform("POST", path: ["v1", "taste-proposals", id, "reject"], body: encoded, timeout: 15)
        return try decode(JSONValue.self, data)
    }
}
