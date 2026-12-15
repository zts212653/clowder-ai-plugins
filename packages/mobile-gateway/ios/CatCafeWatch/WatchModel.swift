import CatCafeKit
import Foundation
import Observation
import WatchKit

/// The watch's whole state: the gateway it talks to (its own key, handed over by the phone), home, the
/// live line of each conversation, and the line he sent last in each, followed until a cat answers.
@MainActor
@Observable
final class WatchModel {
    enum Link: Equatable {
        /// No key yet: the phone has not handed one over.
        case unpaired
        case connecting
        case online
        /// The gateway did not answer (not home, the Mac asleep, its firewall).
        case offline
    }

    private(set) var link: Link = .unpaired
    private(set) var home: HomeResponse?
    /// What each conversation's lead cat is doing, from status events (newer than home's).
    private(set) var statuses: [String: ConversationStatus] = [:]
    /// The newest cat message of each conversation he opened.
    private(set) var latest: [String: Message] = [:]
    /// The line he sent last in each conversation.
    private(set) var sent: [String: SentLine] = [:]
    private(set) var avatars: [String: Data] = [:]
    var path: [String] = []

    @ObservationIgnored private let store = PairingStore()
    @ObservationIgnored private let receiver = WatchReceiver()
    @ObservationIgnored private var paired: PairedGateway?
    @ObservationIgnored private var client: GatewayClient?
    @ObservationIgnored private var events: Task<Void, Never>?
    @ObservationIgnored private var lastEventId: String?
    @ObservationIgnored private var focused: String?
    @ObservationIgnored private var avatarLoads: Set<String> = []

    init() {
        if let saved = store.load() { adopt(saved.gateway, key: saved.deviceKey) }
        receiver.onHandoff = { [weak self] handoff in self?.receive(handoff) }
        receiver.activate()
    }

    // MARK: Key

    private func receive(_ handoff: WatchHandoff) {
        guard handoff.gateway.deviceId != paired?.deviceId else { return }
        // Kept for the next launch; when the Keychain refuses, the key still works until the app quits.
        try? store.save(handoff.gateway, deviceKey: handoff.deviceKey)
        adopt(handoff.gateway, key: handoff.deviceKey)
        stop()
        start()
    }

    private func adopt(_ gateway: PairedGateway, key: String) {
        paired = gateway
        client = GatewayClient(endpoint: gateway.endpoint, deviceKey: key)
        home = nil
        statuses = [:]
        latest = [:]
        sent = [:]
        lastEventId = nil
        link = .connecting
    }

    /// The gateway refused this watch's key (revoked, or replaced by a newer one): ask the phone again.
    private func forgetKey() {
        let refused = paired?.deviceId
        stop()
        store.clear()
        paired = nil
        client = nil
        home = nil
        path = []
        link = .unpaired
        receiver.askForKey(refusedDeviceId: refused)
    }

    #if DEBUG
    /// Simulator only: pair straight from a `catcafe://pair` link (the mock gateway takes any code), as
    /// the phone would hand over. A real watch never scans or pairs by itself.
    func debugPair(link raw: String) async {
        guard paired == nil, let pairing = try? PairingLink(parsing: raw) else { return }
        do {
            let answer = try await GatewayClient(endpoint: pairing.endpoint, deviceKey: nil).pair(code: pairing.code, deviceName: "Watch Simulator", platform: "watchos")
            receive(WatchHandoff(gateway: PairedGateway(endpoint: pairing.endpoint, deviceId: answer.deviceId, ownerName: answer.ownerName,
                                                        pairedAt: Date().epochMs), deviceKey: answer.deviceKey))
        } catch {
            link = .offline
        }
    }
    #endif

    // MARK: Lifecycle

    func start() {
        guard client != nil else {
            receiver.askForKey(refusedDeviceId: nil)
            return
        }
        Task { await refreshHome() }
        if events == nil { startEvents() }
        if let focused { open(focused) }
    }

    func stop() {
        events?.cancel()
        events = nil
    }

    func refreshHome() async {
        guard let client else { return }
        do {
            let (fresh, _) = try await client.home()
            home = fresh
            statuses = [:]
            link = .online
        } catch {
            handle(error)
        }
    }

    private func startEvents() {
        guard let client else { return }
        events = Task { [weak self] in
            var backoff: UInt64 = 2
            while !Task.isCancelled {
                do {
                    for try await item in client.events(lastEventId: self?.lastEventId) {
                        guard let self else { return }
                        switch item {
                        case .opened:
                            self.link = .online
                            backoff = 2
                            if let focused = self.focused { try? await client.focus(focused) }
                        case .event(let event):
                            if let id = event.id { self.lastEventId = id }
                            self.apply(event)
                        case .comment:
                            break
                        }
                    }
                } catch {
                    guard let self, !Task.isCancelled else { return }
                    if self.handle(error) { return }
                }
                guard !Task.isCancelled else { return }
                self?.link = .offline
                try? await Task.sleep(nanoseconds: backoff * 1_000_000_000)
                backoff = min(backoff * 2, 20)
            }
        }
    }

    private func apply(_ raw: SSEEvent) {
        guard let event = try? GatewayEvent(raw) else { return }
        switch event {
        case .home(let fresh):
            home = fresh
            statuses = [:]
        case .status(let change):
            statuses[change.conversationId] = change.status
        case .message(let change):
            let message = change.message
            if message.author.kind == .cat { latest[message.conversationId] = message }
            if var line = sent[message.conversationId] {
                let replied = line.take(message)
                sent[message.conversationId] = line // also when it was his own echo: that is where replies start
                if replied { WKInterfaceDevice.current().play(.notification) }
            }
        case .reset:
            lastEventId = nil
            Task {
                await refreshHome()
                if let focused { await load(focused) }
            }
        case .delta, .unknown:
            break
        }
    }

    /// True when the key is gone and the watch went back to waiting for the phone.
    @discardableResult
    private func handle(_ error: Error) -> Bool {
        if let gateway = error as? GatewayError, gateway.isDeviceRevoked {
            forgetKey()
            return true
        }
        link = .offline
        return false
    }

    // MARK: Conversations

    func status(of conversationId: String) -> ConversationStatus? {
        statuses[conversationId] ?? home?.stars.first(where: { $0.id == conversationId })?.conversation.status
    }

    func name(of conversationId: String) -> String {
        if let star = home?.stars.first(where: { $0.id == conversationId }) { return star.name }
        if let item = home?.waiting.first(where: { $0.conversationId == conversationId }) { return item.conversationName }
        return ""
    }

    /// The conversation is on screen: its final messages come as events while it stays open.
    func open(_ conversationId: String) {
        focused = conversationId
        Task {
            try? await client?.focus(conversationId)
            await load(conversationId)
        }
    }

    func close(_ conversationId: String) {
        guard focused == conversationId else { return }
        focused = nil
        Task { try? await client?.focus(nil) }
    }

    private func load(_ conversationId: String) async {
        guard let client else { return }
        do {
            let (detail, _) = try await client.conversation(conversationId)
            if let last = detail.messages.last(where: { $0.author.kind == .cat }) { latest[conversationId] = last }
            statuses[conversationId] = detail.conversation.status
            if var line = sent[conversationId] {
                for message in detail.messages where line.take(message) {
                    WKInterfaceDevice.current().play(.notification)
                    break
                }
                sent[conversationId] = line
            }
        } catch {
            handle(error)
        }
    }

    // MARK: Sending

    /// Sends what he said, pinned to the cats the host would route it to right now, so "Sent to …" is true.
    func send(_ text: String, to conversationId: String) {
        let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let client, !words.isEmpty else { return }
        let line = SentLine(conversationId: conversationId, clientId: UUID().uuidString.lowercased(), text: words, sentAt: Date())
        sent[conversationId] = line
        Task { await deliver(line, with: client, retry: false) }
    }

    /// Sends a line whose outcome is unknown again, with the same client id: the gateway finishes that send.
    func retry(_ conversationId: String) {
        guard let client, let old = sent[conversationId], case .failed = old.state else { return }
        let line = SentLine(conversationId: conversationId, clientId: old.clientId, text: old.text, sentAt: Date(), targets: old.targets)
        sent[conversationId] = line
        Task { await deliver(line, with: client, retry: true) }
    }

    private func deliver(_ line: SentLine, with client: GatewayClient, retry: Bool) async {
        var targets = line.targets
        if !retry, let preview = try? await client.routingPreview(line.conversationId, text: line.text), !preview.requiresConfirmation {
            targets = preview.targets
        }
        do {
            let answer = try await client.send(line.conversationId, clientId: line.clientId, text: line.text,
                                               expectTo: targets.isEmpty ? nil : targets.map(\.catId), retry: retry)
            update(line) { $0.accepted(messageId: answer.messageId, targets: targets) }
            WKInterfaceDevice.current().play(.success)
            if focused == line.conversationId { await load(line.conversationId) }
        } catch let error as GatewayError where error.code == "recipients_changed" {
            // The routing moved between the check and the send: nothing was sent; send it unpinned.
            do {
                let answer = try await client.send(line.conversationId, clientId: UUID().uuidString.lowercased(), text: line.text)
                update(line) { $0.accepted(messageId: answer.messageId, targets: []) }
                WKInterfaceDevice.current().play(.success)
            } catch {
                update(line) { $0.failed(code: (error as? GatewayError)?.code) }
                WKInterfaceDevice.current().play(.failure)
            }
        } catch {
            if handle(error) { return }
            update(line) { $0.failed(code: (error as? GatewayError)?.code) }
            WKInterfaceDevice.current().play(.failure)
        }
    }

    private func update(_ line: SentLine, _ change: (inout SentLine) -> Void) {
        guard var current = sent[line.conversationId], current.clientId == line.clientId else { return }
        change(&current)
        sent[line.conversationId] = current
    }

    // MARK: Avatars

    func avatar(_ cat: CatRef?) -> Data? {
        guard let cat, let url = cat.avatarUrl else { return nil }
        if let data = avatars[cat.id] { return data }
        if !avatarLoads.contains(cat.id), let client {
            avatarLoads.insert(cat.id)
            Task {
                if let data = try? await client.resource(url) { avatars[cat.id] = data }
            }
        }
        return nil
    }
}
