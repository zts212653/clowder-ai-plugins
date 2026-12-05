import CatCafeKit
import Foundation
import Observation
import SwiftUI
import UIKit

enum Route: Hashable {
    case conversation(id: String, focusMessageId: String?)
    case group(id: String, name: String)
}

enum ConnectionState: Equatable {
    /// First attempt, or a quiet retry after the server closed the stream.
    case connecting
    case online
    /// The last attempt failed; the next one is scheduled.
    case offline(retryAt: Date)

    var isOffline: Bool {
        if case .offline = self { return true }
        return false
    }
}

/// App-wide state: pairing, the gateway client, the quiet view, the event stream,
/// and one store per conversation that has been opened.
@MainActor
@Observable
final class AppModel {
    enum Phase: Equatable {
        case pairing(notice: String?)
        case paired
    }

    private(set) var phase: Phase
    private(set) var paired: PairedGateway?
    private(set) var client: GatewayClient?
    private(set) var home: HomeResponse?
    /// serverTime − local clock at the last home, so "跑了多久" is not off by the phone's clock.
    private(set) var serverSkewMs: EpochMs = 0
    private(set) var homeError: String?
    private(set) var connection: ConnectionState = .connecting
    var path: [Route] = []
    /// A short notice on home and the corner list (固定到首页, 以后再说).
    var toast: String?

    @ObservationIgnored let disk = DiskStore()
    @ObservationIgnored let avatars = AvatarCache()
    @ObservationIgnored private let pairingStore = PairingStore()
    @ObservationIgnored private var stores: [String: ConversationStore] = [:]
    @ObservationIgnored private var eventTask: Task<Void, Never>?
    @ObservationIgnored private var lastEventId: String?
    /// Conversation screens currently on the navigation stack, newest last; the last one is focused.
    @ObservationIgnored private var openScreens: [String] = []
    @ObservationIgnored private var focusedConversationId: String?
    @ObservationIgnored private var waker: Waker?
    /// Bumped whenever a home from the gateway lands, so a failed pin does not undo newer truth.
    @ObservationIgnored private var homeGeneration = 0
    /// Waiting items with a Not now on its way to the Mac.
    @ObservationIgnored private var pendingSnooze: Set<String> = []
    /// The waiting items the gateway's latest home listed (before hiding the pending ones).
    @ObservationIgnored private var serverWaiting: Set<String> = []

    init() {
        if let saved = pairingStore.load() {
            paired = saved.gateway
            client = GatewayClient(endpoint: saved.gateway.endpoint, deviceKey: saved.deviceKey)
            phase = .paired
            if let data = disk.read(key: "home.json"), let cached = try? JSONDecoder().decode(HomeResponse.self, from: data) {
                home = cached
                serverWaiting = Set(cached.waiting.map(\.id))
            }
            avatars.client = client
        } else {
            phase = .pairing(notice: nil)
        }
    }

    var nowMs: EpochMs { Date().epochMs + serverSkewMs }

    // MARK: Pairing

    func pair(with link: PairingLink) async throws {
        let pairing = GatewayClient(endpoint: link.endpoint, deviceKey: nil)
        let response = try await pairing.pair(code: link.code, deviceName: UIDevice.current.name)
        let gateway = PairedGateway(endpoint: link.endpoint, deviceId: response.deviceId, ownerName: response.ownerName, pairedAt: Date().epochMs)
        try pairingStore.save(gateway, deviceKey: response.deviceKey)
        disk.removeAll()
        stores = [:]
        home = nil
        lastEventId = nil
        paired = gateway
        client = GatewayClient(endpoint: link.endpoint, deviceKey: response.deviceKey)
        avatars.client = client
        avatars.clear()
        path = []
        phase = .paired
        start()
    }

    func unpair(notice: String? = nil) {
        eventTask?.cancel()
        eventTask = nil
        pairingStore.clear()
        disk.removeAll()
        stores = [:]
        home = nil
        client = nil
        paired = nil
        lastEventId = nil
        path = []
        connection = .connecting
        phase = .pairing(notice: notice)
    }

    /// Any call that got `401 device_unknown` ends up here.
    func handle(_ error: Error) {
        if let gateway = error as? GatewayError, gateway.isDeviceRevoked {
            unpair(notice: "这台 Mac 不再认这台手机了，请重新扫码配对。")
        } else if let gateway = error as? GatewayError, gateway.isUnreachable, connection == .online {
            // REST failed while the stream still looks alive: let the stream loop decide.
            retryNow()
        }
    }

    // MARK: Lifecycle

    /// Called when the app becomes active and after pairing. Safe to call repeatedly.
    func start() {
        guard client != nil else { return }
        Task { await refreshHome() }
        if eventTask == nil { startEvents() }
    }

    func enterBackground() {
        eventTask?.cancel()
        eventTask = nil
        connection = .connecting
    }

    func retryNow() {
        if let waker {
            waker.fire()
        } else if eventTask == nil {
            startEvents()
        }
    }

    func refreshHome() async {
        guard let client else { return }
        for attempt in 0..<8 {
            do {
                let (fresh, raw) = try await client.home()
                setHome(fresh, raw: raw)
                homeError = nil
                return
            } catch GatewayError.http(503, "warming_up", _) where attempt < 7 {
                // The gateway is still reading history after a start.
                if home == nil { homeError = "家里的 Mac 刚启动，正在准备…" }
                try? await Task.sleep(for: .seconds(2))
            } catch {
                handle(error)
                if home == nil { homeError = Self.describe(error) }
                return
            }
        }
    }

    private func setHome(_ fresh: HomeResponse, raw: Data) {
        serverWaiting = Set(fresh.waiting.map(\.id))
        var shown = fresh
        // A Not now still on its way: the Mac has not taken it yet, so a home sent meanwhile still
        // lists those items. They stay hidden until the request settles.
        shown.removeWaiting(pendingSnooze)
        home = shown
        homeGeneration += 1
        serverSkewMs = fresh.serverTime - Date().epochMs
        disk.write(raw, key: "home.json")
    }

    // MARK: Pin to home and Not now

    /// 「固定到首页」 / 「取消固定」 (the 「首页」 label). The star flips at once and flips back if the
    /// gateway refuses; the next `GET /v1/home` or `home` event is the truth. Returns whether it agreed.
    @discardableResult
    func setHomePinned(_ id: String, _ pinned: Bool) async -> Bool {
        guard let client else { return false }
        let generation = homeGeneration
        withAnimation(.easeOut(duration: 0.2)) { home?.setHomePinned(pinned, for: id) }
        do {
            try await client.setHome(id, onHome: pinned)
        } catch {
            handle(error)
            if homeGeneration == generation {
                withAnimation(.easeOut(duration: 0.2)) { home?.setHomePinned(!pinned, for: id) }
            }
            toast = (pinned ? String(localized: "没能固定到首页：") : String(localized: "没能取消固定：")) + Self.describe(error)
            return false
        }
        stores[id]?.conversation?.homePinned = pinned
        toast = pinned ? String(localized: "已固定到首页") : String(localized: "已取消固定")
        return true
    }

    /// Not now: the waiting items leave home at once and the host hides them for three days (the
    /// desktop too). A long list (「全部以后再说」) goes in requests of at most `snoozeBatch`, one
    /// after another. When one fails or the Mac cannot be reached, it and the ones after it come
    /// back at once (the ones before stay put off), but only those the gateway's latest home still
    /// lists; then home is fetched again for the truth.
    func snooze(_ items: [WaitingItem]) async {
        guard let client, let before = home, !items.isEmpty else { return }
        pendingSnooze.formUnion(items.map(\.id))
        withAnimation(.easeOut(duration: 0.2)) { home?.removeWaiting(Set(items.map(\.id))) }
        let batches = stride(from: 0, to: items.count, by: Self.snoozeBatch).map { Array(items[$0..<min($0 + Self.snoozeBatch, items.count)]) }
        for (index, batch) in batches.enumerated() {
            do {
                try await client.snooze(batch.map(\.id))
                pendingSnooze.subtract(batch.map(\.id))
            } catch {
                handle(error)
                let unsent = batches[index...].flatMap { $0 }
                pendingSnooze.subtract(unsent.map(\.id))
                let back = unsent.filter { serverWaiting.contains($0.id) }
                withAnimation(.easeOut(duration: 0.2)) { home?.reinstateWaiting(back, from: before) }
                toast = String(localized: "没能推迟：") + Self.describe(error)
                await refreshHome()
                return
            }
        }
        let cats = Set(items.compactMap { $0.cat?.name })
        toast = cats.count == 1 ? String(localized: "以后再说 · \(cats.first!) 3 天后再来提醒") : String(localized: "以后再说 · 3 天后再来提醒")
    }

    /// Ids per Not now request: the host's per-call limit (protocol v1, `POST /v1/waiting/snooze`).
    static let snoozeBatch = 200

    // MARK: Conversations

    func store(for id: String) -> ConversationStore {
        if let existing = stores[id] { return existing }
        let store = ConversationStore(id: id, app: self)
        stores[id] = store
        return store
    }

    /// Seeds a store with what home already knows, so the header is right before the fetch returns.
    func seed(_ conversation: Conversation) {
        let store = store(for: conversation.id)
        if store.conversation == nil { store.conversation = conversation }
    }

    func open(_ conversation: Conversation, focusMessageId: String? = nil) {
        seed(conversation)
        path.append(.conversation(id: conversation.id, focusMessageId: focusMessageId))
    }

    /// An in-app link from a message or a card: push that conversation (scrolled to the
    /// message) or that group; the back button returns to where the owner was.
    func open(_ link: InAppLink) {
        switch link {
        case .conversation(let id, let messageId):
            if let known = knownConversation(id) { seed(known) }
            path.append(.conversation(id: id, focusMessageId: messageId))
        case .group(let id):
            path.append(.group(id: id, name: knownGroupName(id) ?? "这件事"))
        }
    }

    /// What home already knows about a conversation (for the header before the fetch returns).
    func knownConversation(_ id: String) -> Conversation? {
        guard let home else { return nil }
        if let star = home.stars.first(where: { $0.id == id }) { return star.conversation }
        for slot in home.talking {
            switch slot {
            case .conversation(let c) where c.id == id: return c
            case .group(let g) where g.latest.id == id: return g.latest
            default: continue
            }
        }
        if let item = home.working.first(where: { $0.id == id }) {
            return Conversation(id: item.id, title: item.title, cat: item.cat,
                                status: ConversationStatus(kind: .working, text: "在干活", key: "working"), parentId: item.parentId)
        }
        if let item = home.waiting.first(where: { $0.conversationId == id }) {
            return Conversation(id: id, title: item.conversationName, cat: item.cat, status: ConversationStatus(kind: .idle, text: ""))
        }
        return nil
    }

    /// Opens a conversation home knows by id (a star, a waiting item, a moon), scrolled to a message if given.
    func open(conversationId id: String, title: String, focusMessageId: String? = nil) {
        if let known = knownConversation(id) {
            seed(known)
        } else {
            seed(Conversation(id: id, title: title, cat: nil, status: ConversationStatus(kind: .idle, text: "")))
        }
        path.append(.conversation(id: id, focusMessageId: focusMessageId))
    }

    private func knownGroupName(_ id: String) -> String? {
        home?.talking.lazy.compactMap { slot -> String? in
            if case .group(let g) = slot, g.id == id { return g.name }
            return nil
        }.first
    }

    func didOpen(_ id: String) {
        openScreens.append(id)
        updateFocus()
    }

    func didClose(_ id: String) {
        if let index = openScreens.lastIndex(of: id) { openScreens.remove(at: index) }
        updateFocus()
    }

    private func updateFocus() {
        let next = openScreens.last
        guard next != focusedConversationId else { return }
        focusedConversationId = next
        sendFocus()
    }

    private func sendFocus() {
        guard let client else { return }
        let id = focusedConversationId
        Task {
            do { try await client.focus(id) } catch { handle(error) }
        }
    }

    /// The home composer sends to `composeTarget` (the lead conversation the owner spoke in
    /// last), then shows that conversation with the message on its way.
    func sendFromHome(_ text: String) {
        guard let target = home?.composeTarget else { return }
        if let known = knownConversation(target.conversationId) { seed(known) }
        store(for: target.conversationId).send(text)
        path.append(.conversation(id: target.conversationId, focusMessageId: nil))
    }

    // MARK: Events

    private func startEvents() {
        eventTask?.cancel()
        eventTask = Task { [weak self] in
            await self?.runEventLoop()
        }
    }

    private func runEventLoop() async {
        var backoff: Double = 1
        while !Task.isCancelled {
            guard let client else { return }
            var failed = false
            do {
                for try await item in client.events(lastEventId: lastEventId) {
                    switch item {
                    case .opened:
                        let wasOffline = connection.isOffline
                        connection = .online
                        backoff = 1
                        sendFocus()
                        if wasOffline { Task { await refreshAfterReconnect() } }
                    case .event(let event):
                        if let id = event.id { lastEventId = id }
                        apply(event)
                    case .comment:
                        break
                    }
                }
            } catch is CancellationError {
                return
            } catch {
                if let gateway = error as? GatewayError, gateway.isDeviceRevoked {
                    handle(error)
                    return
                }
                failed = true
            }
            if Task.isCancelled { return }
            let delay = failed ? backoff * Double.random(in: 0.85...1.15) : 0.5
            if failed {
                connection = .offline(retryAt: Date().addingTimeInterval(delay))
                backoff = min(backoff * 2, 30)
            } else {
                connection = .connecting
            }
            await sleepOrWake(seconds: delay)
        }
    }

    /// Sleeps for the backoff; returns early when the owner taps 重试 or the event loop is
    /// cancelled (leaving the foreground), which also cancels the timer.
    private func sleepOrWake(seconds: Double) async {
        let waker = Waker()
        self.waker = waker
        await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                waker.wait(continuation)
                waker.timer = Task { @MainActor in
                    do {
                        try await Task.sleep(for: .seconds(seconds))
                        waker.fire()
                    } catch {
                        // Cancelled by fire(): already resumed.
                    }
                }
            }
        } onCancel: {
            Task { @MainActor in waker.fire() }
        }
        if self.waker === waker { self.waker = nil }
    }

    private func refreshAfterReconnect() async {
        await refreshHome()
        if let id = focusedConversationId { await stores[id]?.refresh() }
    }

    private func apply(_ event: SSEEvent) {
        guard let typed = try? GatewayEvent(event) else { return }
        switch typed {
        case .home(let fresh):
            setHome(fresh, raw: Data(event.data.utf8))
        case .status(let s):
            home?.apply(status: s.status, to: s.conversationId)
            stores[s.conversationId]?.apply(status: s.status)
        case .delta(let d):
            stores[d.conversationId]?.apply(delta: d)
        case .message(let m):
            stores[m.conversationId]?.apply(message: m)
        case .reset:
            Task { await refreshAfterReconnect() }
        case .unknown:
            break
        }
    }

    /// Resumes one sleep exactly once, whichever comes first: the timer or 重试.
    @MainActor
    private final class Waker {
        private var continuation: CheckedContinuation<Void, Never>?
        private var fired = false
        var timer: Task<Void, Never>?

        /// A fire that came first (cancellation before the wait began) resumes at once.
        func wait(_ continuation: CheckedContinuation<Void, Never>) {
            if fired { continuation.resume() } else { self.continuation = continuation }
        }

        func fire() {
            fired = true
            timer?.cancel()
            timer = nil
            continuation?.resume()
            continuation = nil
        }
    }

    static func describe(_ error: Error) -> String {
        switch error {
        case GatewayError.unreachable: String(localized: "连不上家里的 Mac")
        case GatewayError.certificateMismatch: String(localized: "家里 Mac 的证书对不上，可能不是配对时那台")
        case GatewayError.http(_, "upstream_unavailable", _): String(localized: "Mac 上的 Cat Café 现在没响应")
        case GatewayError.http(_, "warming_up", _): String(localized: "家里的 Mac 刚启动，正在准备…")
        case GatewayError.http(_, _, let message?) where !message.isEmpty: message
        case GatewayError.http(let status, let code, nil): String(localized: "出错了（\(status)\(code.map { " \($0)" } ?? "")）")
        case GatewayError.decoding: String(localized: "家里传来的数据这一版看不懂")
        default: String(localized: "出错了")
        }
    }
}
