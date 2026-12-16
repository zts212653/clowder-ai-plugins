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
    /// The gateway refused this watch's key (turned off on the Mac): it waits for him to pair it again on
    /// the phone, and does not take that key up again.
    private(set) var keyRefused = false
    /// Words kept from another pairing (another Mac, or this one before its certificate was replaced): shown
    /// on home apart from the conversations, never sent from here; he lets them go.
    private(set) var earlier: [StrayLine] = []
    var path: [String] = []

    @ObservationIgnored private let store = PairingStore()
    /// His words not at a cat yet, kept until he handles them (see `SentLine.isKept`).
    @ObservationIgnored private let lines = SentLineStore()
    /// The gateway the kept lines in `sent` belong to (its pinned certificate); not cleared when its key is
    /// refused, so a send still on its way when that happens is kept with them.
    @ObservationIgnored private var lineSource: String?
    @ObservationIgnored private let receiver = WatchReceiver()
    @ObservationIgnored private var paired: PairedGateway?
    @ObservationIgnored private var events: Task<Void, Never>?
    @ObservationIgnored private var lastEventId: String?
    @ObservationIgnored private var focused: String?
    @ObservationIgnored private var avatarLoads: Set<String> = []
    /// The current connection: a key for a gateway. Everything that asks the gateway something takes it
    /// whole, in the same step as it decides to ask (never the client now and the connection later), and
    /// what comes back changes the model only while that connection is still the current one. So an answer
    /// on an earlier key or gateway, late or queued, changes nothing: an old 401 does not refuse the new key,
    /// an old home does not show over the new one, an old conversation is not focused on the new gateway.
    @ObservationIgnored private var connection: Connection?
    @ObservationIgnored private var connections = 0

    private struct Connection {
        let id: Int
        let client: GatewayClient
        /// The gateway, by its pinned certificate: another one has other conversations (every host has a
        /// lobby with the same id).
        let source: String
    }

    private func isCurrent(_ asked: Connection) -> Bool {
        connection?.id == asked.id
    }

    /// The device id of the key the gateway refused last; a handoff still carrying it is left alone.
    private static let refusedKey = "catcafe.watchRefusedKey.v1"
    private var refusedDeviceId: String? { UserDefaults.standard.string(forKey: Self.refusedKey) }

    init() {
        keyRefused = refusedDeviceId != nil
        if let saved = store.load() { adopt(saved.gateway, key: saved.deviceKey) }
        receiver.onHandoff = { [weak self] handoff in self?.receive(handoff) }
        receiver.activate()
    }

    // MARK: Key

    private func receive(_ handoff: WatchHandoff) {
        guard handoff.gateway.deviceId != paired?.deviceId, handoff.gateway.deviceId != refusedDeviceId else { return }
        UserDefaults.standard.removeObject(forKey: Self.refusedKey)
        keyRefused = false
        // Kept for the next launch; when the Keychain refuses, the key still works until the app quits.
        try? store.save(handoff.gateway, deviceKey: handoff.deviceKey)
        adopt(handoff.gateway, key: handoff.deviceKey)
        stop()
        start()
    }

    private func adopt(_ gateway: PairedGateway, key: String) {
        let source = gateway.endpoint.fingerprint
        if lineSource != source {
            // Another gateway: the conversation on screen is one of the old gateway's.
            path = []
            focused = nil
        }
        connections += 1
        connection = Connection(id: connections, client: GatewayClient(endpoint: gateway.endpoint, deviceKey: key), source: source)
        paired = gateway
        home = nil
        statuses = [:]
        latest = [:]
        avatars = [:]
        avatarLoads = []
        lineSource = source
        sent = lines.load(source: source)
        earlier = lines.others(than: source)
        lastEventId = nil
        link = .connecting
    }

    /// The gateway refused this watch's key (turned off on the Mac, or replaced by a newer one). The
    /// phone hands a new one over only when he asks for it there; a newer one already handed is taken up.
    private func forgetKey() {
        connection = nil
        let refused = paired?.deviceId
        if let refused { UserDefaults.standard.set(refused, forKey: Self.refusedKey) }
        keyRefused = true
        stop()
        store.clear()
        paired = nil
        home = nil
        path = []
        focused = nil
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
        guard let connection else {
            receiver.askForKey(refusedDeviceId: refusedDeviceId)
            return
        }
        Task { await refreshHome(on: connection) }
        if events == nil { startEvents(on: connection) }
        if let focused { open(focused) }
    }

    func stop() {
        events?.cancel()
        events = nil
    }

    private func refreshHome(on asked: Connection) async {
        guard isCurrent(asked) else { return }
        do {
            let (fresh, _) = try await asked.client.home()
            guard isCurrent(asked) else { return }
            home = fresh
            statuses = [:]
            link = .online
        } catch {
            guard isCurrent(asked) else { return }
            handle(error)
        }
    }

    private func startEvents(on asked: Connection) {
        events = Task { [weak self] in
            var backoff: UInt64 = 2
            while !Task.isCancelled {
                do {
                    for try await item in asked.client.events(lastEventId: self?.lastEventId) {
                        guard let self, self.isCurrent(asked) else { return }
                        switch item {
                        case .opened:
                            self.link = .online
                            backoff = 2
                            if let focused = self.focused { try? await asked.client.focus(focused) }
                        case .event(let event):
                            if let id = event.id { self.lastEventId = id }
                            self.apply(event, on: asked)
                        case .comment:
                            break
                        }
                    }
                } catch {
                    guard let self, !Task.isCancelled, self.isCurrent(asked) else { return }
                    if self.handle(error) { return }
                }
                guard !Task.isCancelled, self?.isCurrent(asked) == true else { return }
                self?.link = .offline
                try? await Task.sleep(nanoseconds: backoff * 1_000_000_000)
                backoff = min(backoff * 2, 20)
            }
        }
    }

    private func apply(_ raw: SSEEvent, on asked: Connection) {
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
                put(line) // also when it was his own echo: that is where replies start
                if replied { WKInterfaceDevice.current().play(.notification) }
            }
        case .reset:
            lastEventId = nil
            Task {
                await refreshHome(on: asked)
                if let focused { await load(focused, on: asked) }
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
        guard let asked = connection else { return }
        Task {
            guard isCurrent(asked) else { return }
            try? await asked.client.focus(conversationId)
            await load(conversationId, on: asked)
        }
    }

    func close(_ conversationId: String) {
        guard focused == conversationId else { return }
        focused = nil
        guard let asked = connection else { return }
        Task {
            guard isCurrent(asked) else { return }
            try? await asked.client.focus(nil)
        }
    }

    private func load(_ conversationId: String, on asked: Connection) async {
        guard isCurrent(asked) else { return }
        do {
            let (detail, _) = try await asked.client.conversation(conversationId)
            guard isCurrent(asked) else { return }
            if let last = detail.messages.last(where: { $0.author.kind == .cat }) { latest[conversationId] = last }
            statuses[conversationId] = detail.conversation.status
            if var line = sent[conversationId] {
                for message in detail.messages where line.take(message) {
                    WKInterfaceDevice.current().play(.notification)
                    break
                }
                put(line)
            }
        } catch {
            guard isCurrent(asked) else { return }
            handle(error)
        }
    }

    // MARK: Sending

    /// Sends what he said, pinned to the cats the host would route it to right now, so "Sent to …" is true.
    /// Not while words of his are still kept in this conversation: those he handles first.
    func send(_ text: String, to conversationId: String) {
        let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !words.isEmpty, sent[conversationId]?.isKept != true else { return }
        deliverNew(words, to: conversationId)
    }

    /// "Send again" on a line that was not sent: the same words as a new message (a new client id), routed anew.
    func sendAgain(_ conversationId: String) {
        guard let line = sent[conversationId], case .notSent = line.state else { return }
        deliverNew(line.text, to: conversationId)
    }

    private func deliverNew(_ words: String, to conversationId: String) {
        guard let asked = connection else { return }
        let line = SentLine(conversationId: conversationId, clientId: UUID().uuidString.lowercased(), text: words, sentAt: Date())
        put(line)
        Task { await deliver(line, on: asked, retry: false) }
    }

    /// Sends a line whose outcome is unknown again: the same client id and cats, so the gateway finishes
    /// that send rather than making a second message.
    func retry(_ conversationId: String) {
        guard let asked = connection, let line = sent[conversationId]?.retried(at: Date()) else { return }
        put(line)
        Task { await deliver(line, on: asked, retry: true) }
    }

    /// He lets kept words go (Forget): not sent, or not confirmed (which may still have reached home; the
    /// watch just stops following it). Reply is back.
    func forget(_ conversationId: String) {
        switch sent[conversationId]?.state {
        case .unconfirmed, .notSent:
            sent[conversationId] = nil
            keep()
        default:
            break
        }
    }

    /// He lets go of words kept from another pairing.
    func forget(_ stray: StrayLine) {
        lines.forget(stray)
        earlier.removeAll { $0.id == stray.id }
    }

    /// A send asked on a connection that is no longer current (not started yet, or still on its way) changes
    /// nothing: its line is on disk as it was and came back with the new connection (not confirmed), to be
    /// finished there, or, from another gateway, among the words from an earlier pairing.
    private func deliver(_ first: SentLine, on asked: Connection, retry: Bool) async {
        guard isCurrent(asked) else { return }
        var line = first
        if !retry {
            let preview = try? await asked.client.routingPreview(line.conversationId, text: line.text)
            guard isCurrent(asked) else { return }
            if let preview, !preview.requiresConfirmation {
                line.pin(preview.targets)
                update(line) { $0.pin(preview.targets) }
            }
        }
        do {
            let answer = try await asked.client.send(line.conversationId, clientId: line.clientId, text: line.text,
                                                     expectTo: line.expectTo, retry: retry)
            guard isCurrent(asked) else { return }
            var kept = true
            update(line) { kept = $0.accepted(messageId: answer.messageId, status: answer.status) }
            guard kept else {
                // Withdrawn or deleted since, on another device: nothing left to follow.
                if sent[line.conversationId]?.clientId == line.clientId {
                    sent[line.conversationId] = nil
                    keep()
                }
                return
            }
            settled(line)
            if focused == line.conversationId { await load(line.conversationId, on: asked) }
        } catch {
            guard isCurrent(asked) else { return }
            let gateway = error as? GatewayError
            if gateway?.isDeviceRevoked == true {
                forgetKey()
                return
            }
            // A 409 is an answer from home; only no answer at all means home is out of reach.
            if gateway?.isUnreachable == true { link = .offline }
            update(line) { $0.failed(code: gateway?.code) }
            settled(line)
        }
    }

    private func update(_ line: SentLine, _ change: (inout SentLine) -> Void) {
        guard var current = sent[line.conversationId], current.clientId == line.clientId else { return }
        change(&current)
        put(current)
    }

    private func put(_ line: SentLine) {
        sent[line.conversationId] = line
        keep()
    }

    private func keep() {
        guard let lineSource else { return }
        lines.save(sent.values, source: lineSource)
    }

    /// A tap on the wrist for how the send came out.
    private func settled(_ line: SentLine) {
        guard let current = sent[line.conversationId], current.clientId == line.clientId else { return }
        switch current.state {
        case .sent, .replied: WKInterfaceDevice.current().play(.success)
        case .notSent, .unconfirmed: WKInterfaceDevice.current().play(.failure)
        case .sending: break
        }
    }

    // MARK: Avatars

    func avatar(_ cat: CatRef?) -> Data? {
        guard let cat, let url = cat.avatarUrl else { return nil }
        if let data = avatars[cat.id] { return data }
        if !avatarLoads.contains(cat.id), let asked = connection {
            avatarLoads.insert(cat.id)
            Task {
                if let data = try? await asked.client.resource(url), isCurrent(asked) { avatars[cat.id] = data }
            }
        }
        return nil
    }
}
