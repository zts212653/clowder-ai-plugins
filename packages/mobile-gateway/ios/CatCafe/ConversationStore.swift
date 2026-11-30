import CatCafeKit
import Foundation
import Observation

/// A message the owner wrote on this phone that the gateway has not confirmed yet.
struct PendingMessage: Codable, Hashable, Identifiable {
    enum State: Codable, Hashable {
        case sending
        /// `202` came back; waiting for the `message` event with this clientId.
        case accepted
        case failed(String)
    }

    var clientId: String
    var text: String
    var createdAt: EpochMs
    var state: State

    var id: String { clientId }
}

/// A cat reply arriving word by word from `delta` events.
struct LiveStream: Hashable, Identifiable {
    var streamId: String
    var catId: String?
    var text: String
    var startedAt: EpochMs

    var id: String { streamId }
}

/// One row on the conversation screen.
enum ConversationRow: Identifiable, Hashable {
    case divider(id: String, text: String)
    case message(Message)
    case pending(PendingMessage)
    case stream(LiveStream)
    case thinking(String)

    var id: String {
        switch self {
        case .divider(let id, _): "divider:\(id)"
        // Client ids compare without case, so a pending bubble and its confirmed message share a row.
        case .message(let m): m.clientId.map { "client:\(Timeline.normalizedClientId($0))" } ?? "message:\(m.id)"
        case .pending(let p): "client:\(Timeline.normalizedClientId(p.clientId))"
        case .stream(let s): "stream:\(s.streamId)"
        case .thinking: "thinking"
        }
    }
}

@MainActor
@Observable
final class ConversationStore {
    enum LoadState: Equatable {
        case idle, loading, loaded
        case failed(String)
    }

    let id: String
    var conversation: Conversation?
    private(set) var children: ChildrenSummary?
    private(set) var messages: [Message] = []
    private(set) var hasMore = false
    private(set) var pending: [PendingMessage] = []
    private(set) var streams: [LiveStream] = []
    private(set) var loadState: LoadState = .idle
    private(set) var loadingOlder = false
    private(set) var stopping = false
    /// Owner messages confirmed during this session (normalized client ids): shown with ✓.
    private(set) var confirmedClientIds: Set<String> = []
    /// Bumped whenever rows change, so the view can follow the bottom.
    private(set) var version = 0
    var toast: String?
    var draft: String {
        didSet { app?.disk.write(Data(draft.utf8), key: "draft-\(id)") }
    }

    @ObservationIgnored private weak var app: AppModel?
    /// The newest message held when the screen last reappeared, taken before focus is sent;
    /// the next latest-page fetch decides "does it reach the cache" from this, not from what
    /// live events merged since. `nil` when no reappearance is waiting for its fetch.
    @ObservationIgnored private var reappearSnapshot: Timeline.Anchor??

    init(id: String, app: AppModel) {
        self.id = id
        self.app = app
        draft = app.disk.read(key: "draft-\(id)").map { String(decoding: $0, as: UTF8.self) } ?? ""
        pending = app.disk.read([PendingMessage].self, key: "outbox-\(id)") ?? []
        // Anything still "sending" from a previous launch is unknown; offer 重试 (same clientId, no duplicate).
        for index in pending.indices {
            // Older builds saved uppercase ids; the gateway uses lowercase.
            pending[index].clientId = Timeline.normalizedClientId(pending[index].clientId)
            if case .failed = pending[index].state { continue }
            pending[index].state = .failed("上次没送完")
        }
        if let data = app.disk.read(key: "conversation-\(id)"),
           let cached = try? JSONDecoder().decode(ConversationDetail.self, from: data) {
            apply(detail: cached, replacing: true)
        }
    }

    private var client: GatewayClient? { app?.client }

    // MARK: Rows

    var rows: [ConversationRow] {
        var rows: [ConversationRow] = []
        var previousAt: EpochMs?
        for message in messages {
            if let previousAt, message.at - previousAt > 30 * 60 * 1000 {
                rows.append(.divider(id: message.id, text: TimeText.short(message.at)))
            }
            previousAt = message.at
            rows.append(.message(message))
        }
        let local: [(EpochMs, ConversationRow)] =
            pending.map { ($0.createdAt, .pending($0)) } + streams.map { ($0.startedAt, .stream($0)) }
        rows += local.sorted { $0.0 < $1.0 }.map(\.1)
        if streams.isEmpty, let status = conversation?.status, status.kind.isActive {
            rows.append(.thinking(status.text))
        }
        return rows
    }

    var leadCatId: String? { conversation?.cat?.id }

    /// The last owner message on screen, which carries the time and ✓ line.
    var lastOwnerMessageId: String? {
        messages.last(where: { $0.author.kind == .user })?.id
    }

    // MARK: Loading

    /// Called whenever the screen appears. A conversation loaded earlier keeps showing what it
    /// has while the latest page is fetched and merged: replies that arrived while it was not
    /// focused are not pushed (the gateway only streams the focused and lead conversations).
    func loadIfNeeded() async {
        if loadState == .loading { return }
        await refresh()
    }

    /// The screen is (re)appearing: remember the newest message held before focus is sent and
    /// live messages start to merge.
    func willAppear() {
        reappearSnapshot = .some(Timeline.newest(messages))
    }

    func refresh() async {
        guard let client else { return }
        if messages.isEmpty { loadState = .loading }
        let snapshot = reappearSnapshot ?? Timeline.newest(messages)
        reappearSnapshot = nil
        do {
            let (detail, raw) = try await client.conversation(id)
            apply(detail: detail, replacing: false, snapshot: snapshot)
            app?.disk.write(raw, key: "conversation-\(id)")
            loadState = .loaded
        } catch {
            app?.handle(error)
            loadState = messages.isEmpty ? .failed(AppModel.describe(error)) : .loaded
        }
    }

    private func apply(detail: ConversationDetail, replacing: Bool, snapshot: Timeline.Anchor? = nil) {
        conversation = detail.conversation
        children = detail.children
        let olderThanPage = messages.first.map { first in detail.messages.first.map { first.at < $0.at } ?? false } ?? false
        if replacing || messages.isEmpty {
            messages = Timeline.sorted(detail.messages)
            hasMore = detail.hasMore
        } else {
            // When the latest page does not reach back to what was held (more than a page arrived
            // while the conversation was closed), the cache is dropped instead of merged, so
            // loading older pages continues from this page and leaves no hole (Timeline.applyLatestPage).
            let result = Timeline.applyLatestPage(detail.messages, hasMore: detail.hasMore, to: messages, snapshot: snapshot)
            messages = result.messages
            // Keep the paging state of older pages already loaded.
            if result.startedOver || !olderThanPage { hasMore = detail.hasMore }
        }
        reconcilePending()
        version += 1
    }

    func loadOlder() async {
        guard hasMore, !loadingOlder, let client, let oldest = messages.first else { return }
        loadingOlder = true
        defer { loadingOlder = false }
        do {
            let page = try await client.messages(id, before: oldest.id)
            merge(page.messages)
            hasMore = page.hasMore && !page.messages.isEmpty
        } catch {
            app?.handle(error)
        }
    }

    private func merge(_ incoming: [Message]) {
        messages = Timeline.merge(messages, incoming)
    }

    // MARK: Sending

    func send(_ raw: String) {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        // Lowercase, as the gateway returns client ids.
        let message = PendingMessage(clientId: UUID().uuidString.lowercased(), text: text, createdAt: Date().epochMs, state: .sending)
        pending.append(message)
        persistOutbox()
        version += 1
        Task { await deliver(message.clientId) }
    }

    func retry(_ clientId: String) {
        guard let index = pending.firstIndex(where: { $0.clientId == clientId }) else { return }
        pending[index].state = .sending
        persistOutbox()
        version += 1
        Task { await deliver(clientId) }
    }

    private func deliver(_ clientId: String) async {
        guard let message = pending.first(where: { $0.clientId == clientId }) else { return }
        guard let client else {
            setPending(clientId, .failed("没有配对"))
            return
        }
        do {
            _ = try await client.send(id, clientId: clientId, text: message.text)
            // Still waiting for the `message` event; if the stream is down, look it up after a while.
            if pending.contains(where: { $0.clientId == clientId }) { setPending(clientId, .accepted) }
            try? await Task.sleep(for: .seconds(12))
            if pending.contains(where: { $0.clientId == clientId && $0.state == .accepted }) { await refresh() }
        } catch {
            app?.handle(error)
            setPending(clientId, .failed(AppModel.describe(error)))
        }
    }

    private func setPending(_ clientId: String, _ state: PendingMessage.State) {
        guard let index = pending.firstIndex(where: { $0.clientId == clientId }) else { return }
        pending[index].state = state
        persistOutbox()
        version += 1
    }

    /// Drops pending sends that a message now confirms (client ids compare without case).
    private func reconcilePending() {
        let confirmed = Timeline.confirmedClientIds(pending.map(\.clientId), by: messages)
        guard !confirmed.isEmpty else { return }
        confirmedClientIds.formUnion(confirmed)
        pending.removeAll { confirmed.contains(Timeline.normalizedClientId($0.clientId)) }
        persistOutbox()
    }

    private func persistOutbox() {
        guard let disk = app?.disk else { return }
        if pending.isEmpty { disk.remove(key: "outbox-\(id)") } else { disk.write(pending, key: "outbox-\(id)") }
    }

    // MARK: Stop

    func stop() async {
        guard let client, let run = conversation?.status.stoppableRun, !stopping else { return }
        stopping = true
        defer { stopping = false }
        do {
            switch try await client.stop(id, executionId: run.executionId, invocationId: run.invocationId) {
            case .stopped:
                break // the `status` event brings the new state
            case .notStopped(let code):
                toast = code == "execution_replaced" ? "它已经开始新一轮了" : "它这一轮已经结束了"
                await refresh()
            }
        } catch {
            app?.handle(error)
            toast = "没停下来：\(AppModel.describe(error))"
        }
    }

    // MARK: Events

    func apply(status: ConversationStatus) {
        conversation?.status = status
        version += 1
        guard !status.kind.isActive, !streams.isEmpty else { return }
        // The run ended. The final `message` normally replaces the stream; if it never
        // comes (stream dropped, run errored), do not leave half a reply on screen.
        Task {
            try? await Task.sleep(for: .seconds(3))
            guard !streams.isEmpty, conversation?.status.kind.isActive == false else { return }
            streams.removeAll()
            version += 1
            await refresh()
        }
    }

    func apply(delta: DeltaEvent) {
        if let index = streams.firstIndex(where: { $0.streamId == delta.streamId }) {
            switch delta.mode {
            case .append: streams[index].text += delta.text
            case .replace: streams[index].text = delta.text
            }
        } else {
            streams.append(LiveStream(streamId: delta.streamId, catId: delta.catId, text: delta.text, startedAt: Date().epochMs))
        }
        version += 1
    }

    func apply(message event: MessageEvent) {
        if let streamId = event.replacesStreamId { streams.removeAll { $0.streamId == streamId } }
        merge([event.message])
        reconcilePending()
        version += 1
    }

    // MARK: Focus target

    /// Loads older pages until `messageId` is on screen (or there is nothing older).
    func ensureLoaded(messageId: String, maxPages: Int = 6) async -> Bool {
        var pages = 0
        while !messages.contains(where: { $0.id == messageId }), hasMore, pages < maxPages {
            await loadOlder()
            pages += 1
        }
        return messages.contains { $0.id == messageId }
    }
}
