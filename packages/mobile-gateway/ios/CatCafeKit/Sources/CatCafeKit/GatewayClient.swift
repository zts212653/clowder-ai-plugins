import Foundation
import os

public enum GatewayError: Error, Equatable, Sendable {
    /// Non-2xx with the protocol's `{"code", "message"}` body when there was one.
    case http(status: Int, code: String?, message: String?)
    /// The server presented a certificate other than the paired one.
    case certificateMismatch
    /// No candidate address answered (both the IP and the `.local` name).
    case unreachable(String)
    case decoding(String)
    case notPaired

    /// `401 device_unknown`: the Mac revoked this phone; go back to pairing.
    public var isDeviceRevoked: Bool {
        if case .http(401, _, _) = self { return true }
        return false
    }

    public var isUnreachable: Bool {
        if case .unreachable = self { return true }
        return false
    }

    public var code: String? {
        if case .http(_, let code, _) = self { return code }
        return nil
    }
}

/// Talks to the mobile gateway over HTTPS with the pinned certificate.
/// Tries the LAN IP first and then the `.local` name, and remembers the one that answered;
/// behind a tunnel it talks to the tunnel's hostname alone, checked by the system's trust store.
public final class GatewayClient: @unchecked Sendable {
    public let endpoint: GatewayEndpoint
    private let deviceKey: String?
    private let trust: PinnedTrustDelegate
    private let session: URLSession
    private let streamSession: URLSession
    private let preferredBase = OSAllocatedUnfairLock<URL?>(initialState: nil)
    let decoder = JSONDecoder()
    let encoder = SendLimits.makeWireEncoder()

    public enum StreamItem: Hashable, Sendable {
        /// The gateway answered `200`; the stream is live.
        case opened
        case event(SSEEvent)
        case comment(String)
    }

    public enum StopResult: Equatable, Sendable {
        case stopped
        /// `409`: `execution_replaced` or `execution_not_active`.
        case notStopped(code: String)
    }

    public convenience init(endpoint: GatewayEndpoint, deviceKey: String?) {
        self.init(endpoint: endpoint, deviceKey: deviceKey, protocolClasses: nil)
    }

    /// `protocolClasses` lets tests answer the REST calls without a network.
    init(endpoint: GatewayEndpoint, deviceKey: String?, protocolClasses: [AnyClass]?) {
        self.endpoint = endpoint
        self.deviceKey = deviceKey
        trust = PinnedTrustDelegate(expectedFingerprint: endpoint.fingerprint, systemTrustedHost: endpoint.tunnelHost)

        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 10
        config.waitsForConnectivity = false
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.httpAdditionalHeaders = ["Accept": "application/json"]
        if let protocolClasses { config.protocolClasses = protocolClasses }
        session = URLSession(configuration: config, delegate: trust, delegateQueue: nil)

        let streamConfig = URLSessionConfiguration.ephemeral
        // Pings arrive every 15 s; three missed pings count as a dead connection.
        streamConfig.timeoutIntervalForRequest = 45
        streamConfig.timeoutIntervalForResource = 7 * 24 * 3600
        streamConfig.waitsForConnectivity = false
        streamConfig.requestCachePolicy = .reloadIgnoringLocalCacheData
        streamSession = URLSession(configuration: streamConfig, delegate: trust, delegateQueue: nil)
    }

    deinit {
        session.invalidateAndCancel()
        streamSession.invalidateAndCancel()
    }

    // MARK: Endpoints

    public func pair(code: String, deviceName: String, platform: String = "ios") async throws -> PairResponse {
        let body = try encoder.encode(PairRequest(code: code, deviceName: deviceName, platform: platform))
        let (data, _) = try await perform("POST", path: ["v1", "pair"], body: body, authorized: false, timeout: 6)
        return try decode(PairResponse.self, data)
    }

    /// The watch's own key, asked for by the paired phone; a key it handed out before stops working.
    public func pairWatch(deviceName: String) async throws -> WatchKeyResponse {
        let body = try encoder.encode(["deviceName": deviceName])
        let (data, _) = try await perform("POST", path: ["v1", "devices", "watch"], body: body)
        return try decode(WatchKeyResponse.self, data)
    }

    /// Returns the decoded home and the raw body (for the on-disk cache).
    public func home() async throws -> (HomeResponse, Data) {
        let (data, _) = try await perform("GET", path: ["v1", "home"])
        return (try decode(HomeResponse.self, data), data)
    }

    /// Routable cats for the `@` mention picker, in the desktop's catalog order.
    public func cats() async throws -> [MentionCat] {
        let (data, _) = try await perform("GET", path: ["v1", "cats"])
        return try decode(MentionCatsResponse.self, data).cats
    }

    /// Creates a new empty conversation on the host (idempotent by `clientId`).
    public func createConversation(
        clientId: String = UUID().uuidString.lowercased(),
        title: String? = nil,
        preferredCats: [String]? = nil
    ) async throws -> Conversation {
        let body = try encoder.encode(CreateConversationRequest(clientId: clientId, title: title, preferredCats: preferredCats))
        let (data, _) = try await perform("POST", path: ["v1", "conversations"], body: body)
        return try decode(CreateConversationResponse.self, data).conversation
    }

    /// Whom the host would send `text` to in a prospective new conversation with `preferredCats` (read-only).
    public func newConversationRoutingPreview(text: String, preferredCats: [String]? = nil) async throws -> RoutingPreview {
        let body = try encoder.encode(NewConversationRoutingPreviewRequest(text: text, preferredCats: preferredCats))
        let (data, _) = try await perform("POST", path: ["v1", "conversations", "routing-preview"], body: body)
        return try decode(RoutingPreview.self, data)
    }

    /// Tags this conversation with 「总」 and removes 「总」 from any other conversation. A `home` event follows.
    @discardableResult
    public func setGeneral(_ conversationId: String) async throws -> SetGeneralResponse {
        let body = try encoder.encode(EmptyBody())
        let (data, _) = try await perform("PUT", path: ["v1", "conversations", conversationId, "general"], body: body)
        return try decode(SetGeneralResponse.self, data)
    }

    /// Renames a conversation on the host. A `home` event follows.
    public func renameConversation(_ conversationId: String, title: String) async throws -> Conversation {
        let body = try encoder.encode(RenameConversationRequest(title: title))
        let (data, _) = try await perform("PATCH", path: ["v1", "conversations", conversationId], body: body)
        return try decode(RenameConversationResponse.self, data).conversation
    }

    // MARK: PR2 Works, Annotations & Tasks

    /// Lists works for Screen 7 (Works tab) with optional filter, cursor pagination, and search query.
    public func works(filter: WorksFilter = .recent, cursor: String? = nil, query search: String? = nil) async throws -> WorksPage {
        var query = [URLQueryItem(name: "filter", value: filter.rawValue)]
        if let cursor, !cursor.isEmpty { query.append(URLQueryItem(name: "cursor", value: cursor)) }
        if let search = search?.trimmingCharacters(in: .whitespacesAndNewlines), !search.isEmpty {
            query.append(URLQueryItem(name: "q", value: search))
        }
        let (data, _) = try await perform("GET", path: ["v1", "works"], query: query, timeout: 20)
        return try decode(WorksPage.self, data)
    }

    /// Metadata and revision list for a single work (Screen 8).
    /// Passes `threadId` and `kind` so HTML works route directly through host `/api/works/command` (`read`).
    public func workDetail(_ contentRef: String, revision: Int? = nil, threadId: String? = nil, kind: WorkMediaKind? = nil) async throws -> WorkDetail {
        var query: [URLQueryItem] = []
        if let revision { query.append(URLQueryItem(name: "revision", value: String(revision))) }
        if let threadId, !threadId.isEmpty { query.append(URLQueryItem(name: "threadId", value: threadId)) }
        if let kind { query.append(URLQueryItem(name: "kind", value: kind.rawValue)) }
        let (data, _) = try await perform("GET", path: ["v1", "works", contentRef], query: query, timeout: 15)
        return try decode(WorkDetailResponse.self, data).work
    }

    /// Raw bytes for a published work (HTML via `/api/works/command` `read-body`, or image/video range slice)
    /// via pinned TLS + Bearer auth.
    public func workContent(_ contentRef: String, revision: Int, threadId: String? = nil, kind: WorkMediaKind? = nil, range: String? = nil) async throws -> (data: Data, response: HTTPURLResponse) {
        var query = [URLQueryItem(name: "revision", value: String(revision))]
        if let threadId, !threadId.isEmpty { query.append(URLQueryItem(name: "threadId", value: threadId)) }
        if let kind { query.append(URLQueryItem(name: "kind", value: kind.rawValue)) }
        var headers = ["Accept": "*/*"]
        if let range, !range.isEmpty { headers["Range"] = range }
        return try await perform(
            "GET",
            path: ["v1", "works", contentRef, "content"],
            query: query,
            headers: headers,
            timeout: 90,
            passing: [206]
        )
    }

    /// Reads existing annotations for a work revision (strictly read-only on the host).
    public func workAnnotations(_ contentRef: String, revision: Int, threadId: String? = nil, kind: WorkMediaKind? = nil) async throws -> WorkAnnotationsResponse {
        var query = [URLQueryItem(name: "revision", value: String(revision))]
        if let threadId, !threadId.isEmpty { query.append(URLQueryItem(name: "threadId", value: threadId)) }
        if let kind { query.append(URLQueryItem(name: "kind", value: kind.rawValue)) }
        let (data, _) = try await perform("GET", path: ["v1", "works", contentRef, "annotations"], query: query, timeout: 15)
        return try decode(WorkAnnotationsResponse.self, data)
    }

    /// Saves a new inline selection annotation on a work revision (idempotent by `operationId`).
    public func createWorkAnnotation(
        _ contentRef: String,
        revision: Int,
        threadId: String? = nil,
        kind: WorkMediaKind? = nil,
        quote: String,
        prefix: String? = nil,
        suffix: String? = nil,
        body noteBody: String,
        operationId: String = UUID().uuidString.lowercased()
    ) async throws -> CreateWorkAnnotationResponse {
        let payload = CreateWorkAnnotationRequest(
            revision: revision,
            threadId: threadId,
            kind: kind,
            quote: quote,
            prefix: prefix,
            suffix: suffix,
            body: noteBody,
            operationId: operationId
        )
        let encoded = try encoder.encode(payload)
        let (data, _) = try await perform("POST", path: ["v1", "works", contentRef, "annotations"], body: encoded, timeout: 20)
        return try decode(CreateWorkAnnotationResponse.self, data)
    }

    /// Lists tasks associated with a conversation (`⋯` -> `这条线里的任务`).
    public func conversationTasks(_ conversationId: String) async throws -> [TaskSummary] {
        let (data, _) = try await perform("GET", path: ["v1", "conversations", conversationId, "tasks"], timeout: 15)
        return try decode(TasksListResponse.self, data).tasks
    }

    /// Full task detail (plan, steps, produced works, accept/stop availability) for Screen 6.
    public func taskDetail(_ taskId: String) async throws -> TaskDetail {
        let (data, _) = try await perform("GET", path: ["v1", "tasks", taskId], timeout: 15)
        return try decode(TaskDetailResponse.self, data).task
    }

    /// Renames a task.
    public func renameTask(_ taskId: String, title: String) async throws -> TaskDetail {
        let body = try encoder.encode(RenameTaskRequest(title: title))
        let (data, _) = try await perform("PATCH", path: ["v1", "tasks", taskId], body: body, timeout: 15)
        return try decode(TaskDetailResponse.self, data).task
    }

    /// Accepts («收下») a task, bound to the exact entrusted revision the human viewed and a sticky `decisionId`.
    public func acceptTask(_ taskId: String, expectedRevision: Int? = nil, decisionId: String? = nil) async throws -> TaskDetail {
        let body = try encoder.encode(AcceptTaskRequest(expectedRevision: expectedRevision, decisionId: decisionId))
        let (data, _) = try await perform("POST", path: ["v1", "tasks", taskId, "accept"], body: body, timeout: 15)
        return try decode(TaskDetailResponse.self, data).task
    }

    /// Stops («停下这件事») a task, bound to the viewed entrusted revision and sticky `decisionId`,
    /// returning both the refreshed task and honest stop outcome (`executionStopState`).
    public func stopTask(_ taskId: String, reason: String? = nil, expectedRevision: Int? = nil, decisionId: String? = nil) async throws -> StopTaskResponse {
        let trimmed = reason?.trimmingCharacters(in: .whitespacesAndNewlines)
        let body = try encoder.encode(StopTaskRequest(
            reason: trimmed?.isEmpty == false ? trimmed : nil,
            expectedRevision: expectedRevision,
            decisionId: decisionId
        ))
        let (data, _) = try await perform("POST", path: ["v1", "tasks", taskId, "stop"], body: body, timeout: 15)
        return try decode(StopTaskResponse.self, data)
    }

    public func conversation(_ id: String) async throws -> (ConversationDetail, Data) {
        let (data, _) = try await perform("GET", path: ["v1", "conversations", id])
        return (try decode(ConversationDetail.self, data), data)
    }

    public func messages(_ id: String, before: String?, limit: Int = 30) async throws -> MessagesPage {
        var query = [URLQueryItem(name: "limit", value: String(limit))]
        if let before { query.append(URLQueryItem(name: "before", value: before)) }
        let (data, _) = try await perform("GET", path: ["v1", "conversations", id, "messages"], query: query)
        return try decode(MessagesPage.self, data)
    }

    /// `draftRevision` is the host draft revision the composer showed; the gateway clears that draft.
    /// The host decides whom it goes to from the text; an @ it cannot route answers 409 `target_unavailable`.
    /// `expectTo`: the cats the composer showed; sent to exactly them, or 409 `recipients_changed` and nothing sent.
    /// `retry`: this clientId was sent before and its outcome is unknown; the gateway finishes that send, and
    /// answers 409 `send_unsettled` (not "not sent") while the host cannot say.
    /// `images`: 1 to 4 pictures sent with the text (the text may then be empty); a retry sends them again.
    /// `files`: generic files sent alongside text/images (combined images + files at most 5).
    /// `quote`: optional quoted message excerpt sent as a host `contextAttachments` quote.
    /// `replyTo`: optional source message id this send replies to (e.g. To-do `@you` inline reply).
    /// `mentions`: optional explicit target cats (mutually exclusive with `expectTo`), forwarded to host `mentions`.
    public func send(_ id: String, clientId: String, text: String, images: [OutgoingImage]? = nil,
                     files: [OutgoingFile]? = nil, quote: OutgoingQuote? = nil,
                     draftRevision: Int? = nil, expectTo: [String]? = nil,
                     replyTo: String? = nil, mentions: [String]? = nil,
                     retry: Bool = false) async throws -> SendMessageResponse {
        let pictures = images?.isEmpty == false ? images : nil
        let attachments = files?.isEmpty == false ? files : nil
        let targetMentions = mentions?.isEmpty == false ? mentions : nil
        let body = try encoder.encode(SendMessageRequest(clientId: clientId, text: text, draftRevision: draftRevision, expectTo: expectTo,
                                                         replyTo: replyTo, mentions: targetMentions,
                                                         retry: retry ? true : nil, images: pictures, files: attachments, quote: quote))
        // If an earlier address timed out or dropped after the request may have reached the gateway,
        // subsequent candidate addresses must treat it as a retry so the host receipt settles it.
        let retryBody: (() throws -> Data)? = retry ? nil : { [encoder] in
            try encoder.encode(SendMessageRequest(clientId: clientId, text: text, draftRevision: draftRevision, expectTo: expectTo,
                                                  replyTo: replyTo, mentions: targetMentions,
                                                  retry: true, images: pictures, files: attachments, quote: quote))
        }
        // Pictures and files are megabytes over home Wi-Fi; the host also has to store them before it answers. Not 60: that is
        // URLRequest's default, which URLSession takes as unset and replaces with the session's 10 seconds.
        let hasMedia = pictures != nil || attachments != nil
        let (data, _) = try await perform("POST", path: ["v1", "conversations", id, "messages"], body: body,
                                          retryBody: retryBody, timeout: hasMedia ? 90 : 10)
        return try decode(SendMessageResponse.self, data)
    }

    /// Whom the host would send `text` to in this conversation now (read-only).
    public func routingPreview(_ id: String, text: String) async throws -> RoutingPreview {
        let body = try encoder.encode(RoutingPreviewRequest(text: text))
        let (data, _) = try await perform("POST", path: ["v1", "conversations", id, "routing-preview"], body: body)
        return try decode(RoutingPreview.self, data)
    }

    public func stop(_ id: String, executionId: String, invocationId: String) async throws -> StopResult {
        let body = try encoder.encode(StopRequest(executionId: executionId, invocationId: invocationId))
        do {
            _ = try await perform("POST", path: ["v1", "conversations", id, "stop"], body: body)
            return .stopped
        } catch GatewayError.http(409, let code, _) {
            return .notStopped(code: code ?? "execution_not_active")
        }
    }

    /// Not now: the host hides these waiting items for three days (the desktop too). A `home` event follows.
    @discardableResult
    public func snooze(_ waitingIds: [String]) async throws -> SnoozeResponse {
        let body = try encoder.encode(SnoozeRequest(ids: waitingIds))
        let (data, _) = try await perform("POST", path: ["v1", "waiting", "snooze"], body: body)
        return try decode(SnoozeResponse.self, data)
    }

    /// 忽略: the host closes these stale items (the inbox's ignore) and wakes no cat. A `home` event follows.
    /// An empty or blank reason is left out.
    @discardableResult
    public func dismissStale(_ staleIds: [String], reason: String? = nil) async throws -> DismissResponse {
        let trimmed = reason?.trimmingCharacters(in: .whitespacesAndNewlines)
        let body = try encoder.encode(DismissRequest(ids: staleIds, reason: trimmed?.isEmpty == false ? trimmed : nil))
        let (data, _) = try await perform("POST", path: ["v1", "stale", "dismiss"], body: body)
        return try decode(DismissResponse.self, data)
    }

    /// His correction of the status cat's reading of one @: 不用我做 (`needsOwner: false`) or 要我做 (`true`).
    /// The host keeps it and wakes no cat; a `home` event follows with the item moved.
    @discardableResult
    public func correctAsk(_ id: String, needsOwner: Bool) async throws -> VerdictResponse {
        let body = try encoder.encode(VerdictRequest(id: id, needsOwner: needsOwner))
        let (data, _) = try await perform("POST", path: ["v1", "ask", "verdict"], body: body)
        return try decode(VerdictResponse.self, data)
    }

    /// Pins a conversation to home (`onHome: true`, the 「首页」 label) or unpins it. A `home` event follows.
    @discardableResult
    public func setHome(_ conversationId: String, onHome: Bool) async throws -> SetHomeResponse {
        let body = try encoder.encode(SetHomeRequest(onHome: onHome))
        let (data, _) = try await perform("PUT", path: ["v1", "conversations", conversationId, "home"], body: body)
        return try decode(SetHomeResponse.self, data)
    }

    /// The detail of one reply's process card (its tool calls), fetched when the card shows detail.
    public func processDetail(conversationId: String, messageId: String) async throws -> ProcessDetail {
        let (data, _) = try await perform("GET", path: ["v1", "conversations", conversationId, "messages", messageId, "process"])
        return try decode(ProcessDetail.self, data)
    }

    /// Remembers the process card view for a conversation on the host.
    @discardableResult
    public func setProcessView(_ conversationId: String, view: ProcessView) async throws -> SetProcessViewResponse {
        let body = try encoder.encode(SetProcessViewRequest(view: view))
        let (data, _) = try await perform("PUT", path: ["v1", "conversations", conversationId, "process-view"], body: body)
        return try decode(SetProcessViewResponse.self, data)
    }

    /// Replaces the text of the host draft if it is still at `expectedRevision`; otherwise
    /// returns the host draft as it is now (`409 draft_changed`).
    public func saveDraft(_ conversationId: String, text: String, expectedRevision: Int) async throws -> DraftSaveResult {
        let body = try encoder.encode(SaveDraftRequest(text: text, expectedRevision: expectedRevision))
        let (data, response) = try await perform("PUT", path: ["v1", "conversations", conversationId, "draft"], body: body, passing: [409])
        guard response.statusCode == 409 else { return .saved(try decode(Draft.self, data)) }
        guard let changed = try? decoder.decode(DraftChangedBody.self, from: data), changed.code == "draft_changed",
              let draft = changed.draft else {
            throw httpError(status: 409, body: data)
        }
        return .draftChanged(draft)
    }

    public func children(_ id: String) async throws -> ConversationList {
        let (data, _) = try await perform("GET", path: ["v1", "conversations", id, "children"])
        return try decode(ConversationList.self, data)
    }

    public func group(_ id: String) async throws -> GroupDetail {
        let (data, _) = try await perform("GET", path: ["v1", "groups", id])
        return try decode(GroupDetail.self, data)
    }

    public func allConversations(cursor: String?, query search: String? = nil) async throws -> ConversationList {
        var query = [URLQueryItem(name: "scope", value: "all")]
        if let cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
        if let search = search?.trimmingCharacters(in: .whitespacesAndNewlines), !search.isEmpty {
            query.append(URLQueryItem(name: "q", value: search))
        }
        let (data, _) = try await perform("GET", path: ["v1", "conversations"], query: query)
        return try decode(ConversationList.self, data)
    }

    /// The owner was shown these delivered messages at this conversation's end, the app in front (1 to 50
    /// ids): the Mac moves his read position to the latest of them in its own order, so home on every device
    /// knows he has seen them. A message the phone did not show is never read.
    public func markRead(_ conversationId: String, seen messageIds: [String]) async throws {
        let body = try encoder.encode(["seen": messageIds])
        _ = try await perform("POST", path: ["v1", "conversations", conversationId, "read"], body: body, timeout: 5)
    }

    public func focus(_ conversationId: String?) async throws {
        let body = try encoder.encode(FocusRequest(conversationId: conversationId))
        _ = try await perform("POST", path: ["v1", "focus"], body: body, timeout: 5)
    }

    /// Fetches a gateway-relative resource such as `avatarUrl` (`/v1/avatars/opus55`).
    public func resource(_ relativePath: String) async throws -> Data {
        let (segments, query) = Self.split(relativePath)
        let (data, _) = try await perform("GET", path: segments, query: query)
        return data
    }

    /// A message picture (an `images` item's `src`, `/v1/media?u=…`, used as given), and whether it may be kept:
    /// only when the gateway's `Cache-Control` gives it a `max-age` (a picture that never changes).
    public func media(_ src: String) async throws -> MediaCache.Media {
        let (segments, query) = Self.split(src)
        let (data, response) = try await perform("GET", path: segments, query: query)
        return MediaCache.Media(data: data, keepFor: Self.keepFor(response.value(forHTTPHeaderField: "Cache-Control")))
    }

    /// How long a `Cache-Control` lets the phone keep what came with it: its `max-age` in seconds, unless it says
    /// `no-cache` or `no-store` (or nothing, or 0).
    static func keepFor(_ cacheControl: String?) -> TimeInterval? {
        let directives = (cacheControl ?? "").lowercased().split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
        guard !directives.contains("no-cache"), !directives.contains("no-store") else { return nil }
        let seconds = directives.lazy.compactMap { $0.hasPrefix("max-age=") ? TimeInterval($0.dropFirst("max-age=".count)) : nil }.first
        guard let seconds, seconds > 0 else { return nil }
        return seconds
    }

    private static func split(_ relativePath: String) -> (path: [String], query: [URLQueryItem]) {
        let parts = relativePath.split(separator: "?", maxSplits: 1)
        let segments = parts[0].split(separator: "/").map { $0.removingPercentEncoding ?? String($0) }
        let query = parts.count > 1 ? URLComponents(string: "?\(parts[1])")?.queryItems ?? [] : []
        return (segments, query)
    }

    // MARK: Events

    /// `GET /v1/events` as a stream. Finishes (or throws) when the connection ends;
    /// the caller reconnects with the last id it saw.
    public func events(lastEventId: String?) -> AsyncThrowingStream<StreamItem, Error> {
        AsyncThrowingStream { continuation in
            let task = Task { [self] in
                var lastError: Error = GatewayError.unreachable("no address")
                for base in orderedBases() {
                    var request = makeRequest("GET", base: base, path: ["v1", "events"], query: [], body: nil, authorized: true, timeout: 45)
                    request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                    request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
                    if let lastEventId { request.setValue(lastEventId, forHTTPHeaderField: "Last-Event-ID") }
                    var opened = false
                    do {
                        let (bytes, response) = try await streamSession.bytes(for: request)
                        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                        guard status == 200 else {
                            var body = Data()
                            for try await byte in bytes.prefix(4096) { body.append(byte) }
                            throw httpError(status: status, body: body)
                        }
                        opened = true
                        preferredBase.withLock { $0 = base }
                        continuation.yield(.opened)
                        var splitter = SSELineSplitter()
                        var parser = SSEParser(lastEventId: lastEventId)
                        for try await byte in bytes {
                            guard let line = splitter.push(byte), let output = parser.feed(line: line) else { continue }
                            switch output {
                            case .event(let event): continuation.yield(.event(event))
                            case .comment(let text): continuation.yield(.comment(text))
                            }
                        }
                        continuation.finish()
                        return
                    } catch {
                        let mapped = map(error, host: base.host() ?? "")
                        if !opened, Self.shouldTryNextAddress(mapped) {
                            lastError = mapped
                            continue
                        }
                        continuation.finish(throwing: mapped)
                        return
                    }
                }
                continuation.finish(throwing: lastError)
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    // MARK: Plumbing

    private func orderedBases() -> [URL] {
        let all = endpoint.baseURLs
        guard let preferred = preferredBase.withLock({ $0 }), let index = all.firstIndex(of: preferred) else { return all }
        return [all[index]] + all.enumerated().filter { $0.offset != index }.map(\.element)
    }

    private func makeRequest(_ method: String, base: URL, path: [String], query: [URLQueryItem], body: Data?,
                             headers: [String: String] = [:], authorized: Bool, timeout: TimeInterval) -> URLRequest {
        var components = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        var segmentAllowed = CharacterSet.urlPathAllowed
        segmentAllowed.remove("/")
        components.percentEncodedPath = "/" + path.map { $0.addingPercentEncoding(withAllowedCharacters: segmentAllowed) ?? $0 }.joined(separator: "/")
        if !query.isEmpty { components.queryItems = query }
        var request = URLRequest(url: components.url!, timeoutInterval: timeout)
        request.httpMethod = method
        for (field, value) in headers {
            request.setValue(value, forHTTPHeaderField: field)
        }
        if let body {
            request.httpBody = body
            request.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        }
        if authorized, let deviceKey {
            request.setValue("Bearer \(deviceKey)", forHTTPHeaderField: "Authorization")
        }
        return request
    }

    /// `passing`: non-2xx statuses returned to the caller instead of thrown (it reads their body).
    /// `retryBody`: optional body encoded lazily when falling back to another address after an `unreachable`
    /// failure whose request may already have reached the gateway.
    func perform(_ method: String, path: [String], query: [URLQueryItem] = [], body: Data? = nil,
                         headers: [String: String] = [:],
                         retryBody: (() throws -> Data)? = nil,
                         authorized: Bool = true, timeout: TimeInterval = 10, passing: Set<Int> = []) async throws -> (Data, HTTPURLResponse) {
        if authorized, deviceKey == nil { throw GatewayError.notPaired }
        var lastError: Error = GatewayError.unreachable("no address")
        var mayHaveReached = false
        for base in orderedBases() {
            let attemptBody = mayHaveReached ? (try retryBody?() ?? body) : body
            let request = makeRequest(method, base: base, path: path, query: query, body: attemptBody, headers: headers, authorized: authorized, timeout: timeout)
            do {
                let (data, response) = try await session.data(for: request)
                guard let http = response as? HTTPURLResponse else { throw GatewayError.unreachable("not HTTP") }
                preferredBase.withLock { $0 = base }
                guard (200..<300).contains(http.statusCode) || passing.contains(http.statusCode) else {
                    throw httpError(status: http.statusCode, body: data)
                }
                return (data, http)
            } catch let error as GatewayError {
                throw error
            } catch {
                let mapped = map(error, host: base.host() ?? "")
                guard Self.shouldTryNextAddress(mapped) else { throw mapped }
                if case GatewayError.unreachable = mapped { mayHaveReached = true }
                lastError = mapped
            }
        }
        throw lastError
    }

    private static func shouldTryNextAddress(_ error: Error) -> Bool {
        switch error {
        case GatewayError.unreachable, GatewayError.certificateMismatch: true
        default: false
        }
    }

    private func map(_ error: Error, host: String) -> Error {
        if error is GatewayError || error is CancellationError { return error }
        guard let urlError = error as? URLError else { return error }
        if urlError.code == .cancelled || urlError.code == .serverCertificateUntrusted || urlError.code == .secureConnectionFailed,
           trust.lastHandshakeMismatched(host: host) {
            return GatewayError.certificateMismatch
        }
        if urlError.code == .cancelled, Task.isCancelled { return CancellationError() }
        return GatewayError.unreachable("\(urlError.code.rawValue) \(urlError.localizedDescription)")
    }

    private func httpError(status: Int, body: Data) -> GatewayError {
        if let parsed = try? decoder.decode(ErrorBody.self, from: body) {
            return .http(status: status, code: parsed.code, message: parsed.message)
        }
        if let raw = try? decoder.decode(JSONValue.self, from: body) {
            let code = raw["code"]?.stringValue
            let message = raw["message"]?.stringValue ?? raw["error"]?.stringValue
            return .http(status: status, code: code, message: message)
        }
        return .http(status: status, code: nil, message: nil)
    }

    func decode<T: Decodable>(_ type: T.Type, _ data: Data) throws -> T {
        do {
            return try decoder.decode(type, from: data)
        } catch {
            throw GatewayError.decoding("\(T.self): \(error)")
        }
    }
}
