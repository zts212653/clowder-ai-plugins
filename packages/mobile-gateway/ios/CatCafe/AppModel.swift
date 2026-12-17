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
    /// A short notice on home and the corner list (固定到首页, 先不看).
    var toast: String?
    /// 忽略 reasons whose dismissal failed, by waiting item id: the item's card opens with its reason again.
    var ignoreReasons: [String: String] = [:]
    /// The Apple Watch asked for a key that does not go over by itself (its own was turned off on the Mac,
    /// or the watch app lost it): 重新配对 beside Apple Watch in the corner list hands it a new one. Kept on
    /// disk (`WatchKeyAsks`) until he answers it, since the app may be closed before he opens it.
    private(set) var watchAsked = false
    /// A watch with Cat Café on it is paired with this phone: 重新配对 for it is always there.
    private(set) var watchInstalled = false

    @ObservationIgnored let disk = DiskStore()
    @ObservationIgnored let avatars = AvatarCache()
    @ObservationIgnored let pictures = PictureCache()
    @ObservationIgnored private let pairingStore = PairingStore()
    @ObservationIgnored private let watchLink = WatchLink()
    @ObservationIgnored private var stores: [String: ConversationStore] = [:]
    @ObservationIgnored private var eventTask: Task<Void, Never>?
    @ObservationIgnored private var lastEventId: String?
    /// Conversation screens currently on the navigation stack, newest last; the last one is focused.
    @ObservationIgnored private var openScreens: [String] = []
    /// The conversation on top of the navigation stack (the one on screen), observed by its view.
    private(set) var frontConversationId: String?
    /// An app-wide dialog is over whatever is on screen (the relink offer), so a conversation under it is not being looked at.
    var dialogShown = false
    @ObservationIgnored private var focusedConversationId: String?
    @ObservationIgnored private var waker: Waker?
    /// Which home to show while Not now requests and home reads cross (CatCafeKit `HomeLedger`).
    @ObservationIgnored private var ledger = HomeLedger()
    /// The pin write in progress per conversation; the next one waits for it.
    @ObservationIgnored private var pinWrites: [String: Task<Bool, Never>] = [:]
    /// Corrections of an @ on their way, per item: one write at a time, in the order asked.
    @ObservationIgnored private var verdictWrites: [String: Task<Bool, Never>] = [:]

    init() {
        if let saved = pairingStore.load() {
            paired = saved.gateway
            if disk.storeOwner == nil { disk.setStoreOwner(saved.gateway.endpoint.fingerprint) }
            client = GatewayClient(endpoint: saved.gateway.endpoint, deviceKey: saved.deviceKey)
            phase = .paired
            if let data = disk.read(key: "home.json"), let cached = try? JSONDecoder().decode(HomeResponse.self, from: data) {
                home = cached
                ledger = HomeLedger(server: cached)
            }
            avatars.client = client
            pictures.client = client
        } else {
            phase = .pairing(notice: nil)
        }
        watchLink.current = { [weak self] in
            guard let self, let paired = self.paired, let client = self.client else { return nil }
            return (paired, client)
        }
        watchLink.asked = { [weak self] in
            guard let self, let paired = self.paired else { return }
            WatchKeyAsks().record(phoneDeviceId: paired.deviceId)
            self.watchAsked = true
        }
        watchLink.installed = { [weak self] in self?.watchInstalled = $0 }
        if let paired { watchAsked = WatchKeyAsks().isPending(phoneDeviceId: paired.deviceId) }
        watchLink.activate()
        refreshKept()
    }

    var nowMs: EpochMs { Date().epochMs + serverSkewMs }

    // MARK: Pairing

    /// Keeping his unsent words and pictures failed, so the step that would have removed them did not happen.
    struct KeepingFailed: LocalizedError {
        let underlying: Error
        var errorDescription: String? { underlying.localizedDescription }
    }

    func pair(with link: PairingLink) async throws {
        // Anything unsent still in the store (the Mac had revoked this phone and keeping failed then) is kept first;
        // if that fails, nothing is paired or emptied.
        do { try disk.setAside(for: disk.storeOwner ?? "", keeping: LocalKeys.isUnsent(fileName:)) } catch { throw KeepingFailed(underlying: error) }
        let pairing = GatewayClient(endpoint: link.endpoint, deviceKey: nil)
        let response = try await pairing.pair(code: link.code, deviceName: UIDevice.current.name)
        let gateway = PairedGateway(endpoint: link.endpoint, deviceId: response.deviceId, ownerName: response.ownerName, pairedAt: Date().epochMs)
        try pairingStore.save(gateway, deviceKey: response.deviceKey)
        disk.setStoreOwner(link.endpoint.fingerprint)
        // His unsent words and pictures from before come back when this is the same Mac (by its certificate,
        // over the LAN or a tunnel alike); unconfirmed sends come back as 「没确认送到」 for him to send again.
        // Sets of other pairings stay listed under 「全部」.
        do {
            try disk.restoreAside(for: link.endpoint.fingerprint)
        } catch {
            toast = String(localized: "之前没发出去的内容有些没放回来，在「全部」里还能找到")
        }
        refreshKept()
        dropStores()
        home = nil
        ledger = HomeLedger()
        lastEventId = nil
        paired = gateway
        client = GatewayClient(endpoint: link.endpoint, deviceKey: response.deviceKey)
        avatars.client = client
        avatars.clear()
        pictures.client = client
        pictures.clear()
        path = []
        phase = .paired
        start()
    }

    /// 重新配对 beside Apple Watch: a new key for the watch.
    func connectWatch() async {
        if await watchLink.connect() {
            WatchKeyAsks().clear()
            watchAsked = false
        } else {
            toast = String(localized: "没连上手表：Mac 没回应，或手表不在身边。稍后再试")
        }
    }

    /// Unpairs. `notice` set means the Mac no longer knows this phone: it unpairs whatever happens. Without it he
    /// asked to, and when his unsent words cannot be kept it stays paired, says why, and returns false.
    @discardableResult
    func unpair(notice: String? = nil) -> Bool {
        // Copies of what the Mac has go; what he wrote or picked that the Mac may not have yet is kept for this Mac
        // (pairing again to it, say to move onto a tunnel, brings it back). Kept only once copied; if keeping fails
        // the files stay in the store, which remembers its Mac, and pairing keeps them before anything else.
        do {
            try disk.setAside(for: paired?.endpoint.fingerprint ?? disk.storeOwner ?? "", keeping: LocalKeys.isUnsent(fileName:))
        } catch {
            if notice == nil {
                toast = String(localized: "没能先存好还没发出去的内容，先没断开：") + error.localizedDescription
                return false
            }
        }
        watchAsked = false
        eventTask?.cancel()
        eventTask = nil
        pairingStore.clear()
        // The pictures are his; they do not stay on a phone that is no longer paired.
        pictures.client = nil
        pictures.clear()
        dropStores()
        home = nil
        ledger = HomeLedger()
        client = nil
        paired = nil
        lastEventId = nil
        path = []
        connection = .connecting
        phase = .pairing(notice: notice)
        refreshKept()
        return true
    }

    // MARK: Kept from other pairings

    /// Sets of his unsent words no pairing took back (another Mac's, or this Mac's before its certificate changed).
    private(set) var kept: [KeptSet] = []

    func refreshKept() { kept = disk.keptSets() }

    /// He brings a set back. Open conversations go first so none writes over what comes in; unconfirmed sends come
    /// back as 「没确认送到」 and wait for him to retry.
    func bringBack(_ set: KeptSet) {
        path = []
        dropStores()
        do {
            let restored = try disk.restore(set)
            refreshKept()
            toast = kept.contains { $0.id == set.id }
                ? String(localized: "放回来 \(restored) 项；同一对话里已有更新的，旧的还留着")
                : String(localized: "放回来了")
        } catch {
            refreshKept()
            toast = String(localized: "没全放回来，剩下的还留着：") + error.localizedDescription
        }
    }

    func forget(_ set: KeptSet) {
        do { try disk.forget(set) } catch { toast = String(localized: "没删掉：") + error.localizedDescription }
        refreshKept()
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

    /// Whether `client` is still the one in use. What comes back after unpairing or pairing to another Mac
    /// belongs to the old one: it is dropped, never shown, kept or acted on (an old 401 must not unpair the new).
    private func isCurrent(_ client: GatewayClient) -> Bool { self.client === client }

    // MARK: Lifecycle

    /// Called when the app becomes active and after pairing. Safe to call repeatedly.
    func start() {
        guard client != nil else { return }
        watchLink.offer()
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
                let (fresh, _) = try await client.home()
                guard isCurrent(client) else { return }
                setHome(fresh)
                homeError = nil
                return
            } catch _ where !isCurrent(client) {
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

    /// A home from the gateway (a read or an event). One built before the one in hand is not used.
    private func setHome(_ fresh: HomeResponse) {
        guard ledger.receive(fresh) else { return }
        serverSkewMs = fresh.serverTime - Date().epochMs
        show()
        saveSettled()
    }

    /// The shown home is always computed by the ledger from the newest home and the unsettled actions.
    private func show(animated: Bool = false) {
        if animated {
            withAnimation(.easeOut(duration: 0.2)) { home = ledger.shown }
        } else {
            home = ledger.shown
        }
    }

    /// The cache keeps the newest home with the actions that went through (PROTOCOL.md).
    private func saveSettled() {
        if let settled = ledger.settled, let data = try? JSONEncoder().encode(settled) { disk.write(data, key: "home.json") }
    }

    // MARK: Pin to home and Not now

    /// 「固定到首页」 / 「取消固定」 (the 「首页」 label). The star flips at once and flips back if the
    /// gateway refuses; the next `GET /v1/home` or `home` event is the truth. Returns whether it agreed.
    @discardableResult
    func setHomePinned(_ id: String, _ pinned: Bool) async -> Bool {
        guard let client else { return false }
        let action = ledger.beginPin(id, pinned)
        show(animated: true)
        // One write at a time per conversation, in the order asked: the last one asked is the last
        // one the Mac writes.
        let previous = pinWrites[id]
        let write = Task { @MainActor [weak self] in
            _ = await previous?.value
            return await self?.writePin(client, id, pinned, action: action) ?? false
        }
        pinWrites[id] = write
        let done = await write.value
        if pinWrites[id] == write { pinWrites[id] = nil }
        return done
    }

    /// `client`: the one in use when he asked. A write still waiting its turn when he unpaired or paired to another
    /// Mac is not sent at all.
    private func writePin(_ client: GatewayClient, _ id: String, _ pinned: Bool, action: Int) async -> Bool {
        guard isCurrent(client) else { return false }
        let answer: SetHomeResponse
        do {
            answer = try await client.setHome(id, onHome: pinned)
        } catch _ where !isCurrent(client) {
            return false
        } catch {
            handle(error)
            ledger.pinFailed(id, action: action)
            show(animated: true)
            saveSettled()
            toast = (pinned ? String(localized: "没能固定到首页：") : String(localized: "没能取消固定：")) + Self.describe(error)
            return false
        }
        guard isCurrent(client) else { return false }
        ledger.pinSucceeded(id, action: action, run: answer.run, version: answer.version)
        show()
        saveSettled()
        stores[id]?.conversation?.homePinned = pinned
        toast = pinned ? String(localized: "已固定到首页") : String(localized: "已取消固定")
        return true
    }

    /// 不用我做 / 要我做: his correction of the status cat's reading of one @. The item moves at once (to
    /// 「猫说不用你做的」 or back to waiting) and moves back if the gateway refuses; the next home is the
    /// truth. One write at a time per item, in the order asked. Returns whether it went through.
    @discardableResult
    func correct(_ item: WaitingItem, needsOwner: Bool) async -> Bool {
        guard let client, item.correctable else { return false }
        let id = item.id
        let action = ledger.beginVerdict(id, needsOwner: needsOwner)
        show(animated: true)
        let previous = verdictWrites[id]
        let write = Task { @MainActor [weak self] in
            _ = await previous?.value
            return await self?.writeVerdict(client, id, needsOwner: needsOwner, action: action) ?? false
        }
        verdictWrites[id] = write
        let done = await write.value
        if verdictWrites[id] == write { verdictWrites[id] = nil }
        return done
    }

    /// `client` as for `writePin`.
    private func writeVerdict(_ client: GatewayClient, _ id: String, needsOwner: Bool, action: Int) async -> Bool {
        guard isCurrent(client) else { return false }
        let answer: VerdictResponse
        do {
            answer = try await client.correctAsk(id, needsOwner: needsOwner)
        } catch _ where !isCurrent(client) {
            return false
        } catch {
            handle(error)
            ledger.verdictFailed(id, action: action)
            show(animated: true)
            saveSettled()
            toast = String(localized: "暂时没能改，请稍后再试：") + Self.describe(error)
            return false
        }
        guard isCurrent(client) else { return false }
        ledger.verdictSucceeded(id, action: action, run: answer.run, version: answer.version)
        show()
        saveSettled()
        if !needsOwner {
            toast = String(localized: "已移到「猫说不用你做的」")
        } else {
            // Back where its age puts it: a week on, the week-old list.
            toast = home?.stale.contains { $0.id == id } == true ? String(localized: "已移回「放了一周以上」") : String(localized: "已移回在等你")
        }
        return true
    }

    /// Not now: the waiting items leave home at once and the host hides them for three days (the
    /// desktop too). Long lists (「全部先不看」) and failures go as `putAway` says.
    func snooze(_ items: [WaitingItem]) async {
        let done = await putAway(items, failure: String(localized: "没能推迟：")) { client, ids in
            let answer = try await client.snooze(ids)
            return (answer.run, answer.version, [])
        }
        guard done else { return }
        let cats = Set(items.compactMap { $0.cat?.name })
        toast = cats.count == 1 ? String(localized: "先不看 · \(cats.first!) 3 天后再来提醒") : String(localized: "先不看 · 3 天后再来提醒")
    }

    /// 忽略: the stale items leave home at once and the host closes them, waking no cat. Long lists
    /// (「全部忽略」) and failures go as for Not now. True when all of them went through.
    @discardableResult
    func dismissStale(_ items: [WaitingItem], reason: String? = nil) async -> Bool {
        let done = await putAway(items, failure: String(localized: "没能忽略：")) { client, ids in
            let answer = try await client.dismissStale(ids, reason: reason)
            return (answer.run, answer.version, answer.dismissed)
        }
        guard done else { return false }
        toast = items.count == 1 ? String(localized: "已忽略") : String(localized: "\(items.count) 件已忽略")
        return true
    }

    /// Takes items off home at once and writes that in requests of at most `snoozeBatch`, one after
    /// another. When one fails or the Mac cannot be reached, it and the ones after it come back at once
    /// as the Mac's newest home lists them (the ones before stay away); then home is fetched again for
    /// the truth. `HomeLedger` keeps them hidden from reads that cross. `send` also names what else the
    /// host took away with a request (`also`), which leaves at once too. True when every request went through.
    private func putAway(_ items: [WaitingItem], failure: String,
                         send: (GatewayClient, [String]) async throws -> (run: Int64, version: Int64, also: [String])) async -> Bool {
        guard let client, home != nil, !items.isEmpty else { return false }
        ledger.begin(items.map(\.id))
        show(animated: true)
        let batches = stride(from: 0, to: items.count, by: Self.snoozeBatch).map { Array(items[$0..<min($0 + Self.snoozeBatch, items.count)]) }
        for (index, batch) in batches.enumerated() {
            guard isCurrent(client) else { return false }
            do {
                let answer = try await send(client, batch.map(\.id))
                guard isCurrent(client) else { return false }
                ledger.succeeded(Set(batch.map(\.id)).union(answer.also), run: answer.run, version: answer.version)
                show(animated: true)
                saveSettled()
            } catch _ where !isCurrent(client) {
                return false
            } catch {
                handle(error)
                let unsent = batches[index...].flatMap { $0 }
                ledger.failed(unsent.map(\.id))
                show(animated: true)
                saveSettled()
                toast = failure + Self.describe(error)
                await refreshHome()
                return false
            }
        }
        return true
    }

    /// 问问: opens the item's conversation at the cat's message with its words quoted in the
    /// composer (and the host draft). Nothing is sent: the cat wakes when the owner sends.
    /// The composer then says above itself whom the text goes to (`ConversationStore.routing`).
    func ask(about item: WaitingItem) {
        open(conversationId: item.conversationId, title: item.conversationName, focusMessageId: item.messageId)
        store(for: item.conversationId).quote(item)
    }

    /// Ids per Not now or 忽略 request: the host's per-call limit (protocol v1).
    static let snoozeBatch = 200

    // MARK: Conversations

    /// Unpaired or paired to another Mac: the open conversations are let go, and what they still have on its way
    /// (a send, a picked picture, a draft save) can no longer reach the gateway, the disk or this app. Pin and
    /// correction writes still waiting their turn are not sent (they name the client they were asked with).
    private func dropStores() {
        for store in stores.values { store.release() }
        stores = [:]
        pinWrites = [:]
        verdictWrites = [:]
    }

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
        if frontConversationId != next { frontConversationId = next }
        guard next != focusedConversationId else { return }
        focusedConversationId = next
        sendFocus()
    }

    private func sendFocus() {
        guard let client else { return }
        let id = focusedConversationId
        Task {
            do { try await client.focus(id) } catch where isCurrent(client) { handle(error) } catch {}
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
            setHome(fresh)
        case .status(let s):
            ledger.apply(status: s.status, to: s.conversationId)
            show()
            stores[s.conversationId]?.apply(status: s.status)
        case .delta(let d):
            stores[d.conversationId]?.apply(delta: d)
        case .message(let m):
            stores[m.conversationId]?.apply(message: m)
        case .reset:
            // The gateway lost track (or started again): read everything again. Homes carry the
            // gateway's run, so the ledger needs no telling which ones came later.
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
        case GatewayError.http(_, "send_unsettled", _): String(localized: "还没确认送到：这次没能发过去，之前那次可能还在路上。过一会儿再点重试")
        case GatewayError.http(_, _, let message?) where !message.isEmpty: message
        case GatewayError.http(let status, let code, nil): String(localized: "出错了（\(status)\(code.map { " \($0)" } ?? "")）")
        case GatewayError.decoding: String(localized: "家里传来的数据这一版看不懂")
        default: String(localized: "出错了")
        }
    }
}
