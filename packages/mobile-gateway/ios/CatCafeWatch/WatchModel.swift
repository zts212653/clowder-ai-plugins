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
    var path: [String] = []

    @ObservationIgnored private let store = PairingStore()
    @ObservationIgnored private let receiver = WatchReceiver()
    @ObservationIgnored private var paired: PairedGateway?
    @ObservationIgnored private var client: GatewayClient?
    @ObservationIgnored private var events: Task<Void, Never>?
    @ObservationIgnored private var lastEventId: String?
    @ObservationIgnored private var focused: String?
    @ObservationIgnored private var avatarLoads: Set<String> = []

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
        paired = gateway
        client = GatewayClient(endpoint: gateway.endpoint, deviceKey: key)
        home = nil
        statuses = [:]
        latest = [:]
        sent = keptLines(for: gateway)
        lastEventId = nil
        link = .connecting
    }

    /// The gateway refused this watch's key (turned off on the Mac, or replaced by a newer one). The
    /// phone hands a new one over only when he asks for it there; a newer one already handed is taken up.
    private func forgetKey() {
        let refused = paired?.deviceId
        if let refused { UserDefaults.standard.set(refused, forKey: Self.refusedKey) }
        keyRefused = true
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
            receiver.askForKey(refusedDeviceId: refusedDeviceId)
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
                put(line) // also when it was his own echo: that is where replies start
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
                put(line)
            }
        } catch {
            handle(error)
        }
    }

    // MARK: Sending

    /// Sends what he said, pinned to the cats the host would route it to right now, so "Sent to …" is true.
    /// "Send again" on a line that was not sent comes here too: the same words as a new message, routed anew.
    func send(_ text: String, to conversationId: String) {
        let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let client, !words.isEmpty else { return }
        // A line whose outcome is not known yet stays until it is settled or he lets it go.
        guard sent[conversationId]?.isUnsettled != true else { return }
        let line = SentLine(conversationId: conversationId, clientId: UUID().uuidString.lowercased(), text: words, sentAt: Date())
        put(line)
        Task { await deliver(line, with: client, retry: false) }
    }

    /// Sends a line whose outcome is unknown again: the same client id and cats, so the gateway finishes
    /// that send rather than making a second message.
    func retry(_ conversationId: String) {
        guard let client, let line = sent[conversationId]?.retried(at: Date()) else { return }
        put(line)
        Task { await deliver(line, with: client, retry: true) }
    }

    /// He lets a line whose outcome is unknown go (Forget). It may still have reached home; the watch just
    /// stops following it, and Reply is back.
    func forget(_ conversationId: String) {
        guard case .unconfirmed = sent[conversationId]?.state else { return }
        sent[conversationId] = nil
        keep()
    }

    private func deliver(_ first: SentLine, with client: GatewayClient, retry: Bool) async {
        var line = first
        if !retry, let preview = try? await client.routingPreview(line.conversationId, text: line.text), !preview.requiresConfirmation {
            line.pin(preview.targets)
            update(line) { $0.pin(preview.targets) }
        }
        do {
            let answer = try await client.send(line.conversationId, clientId: line.clientId, text: line.text,
                                               expectTo: line.expectTo, retry: retry)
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
            if focused == line.conversationId { await load(line.conversationId) }
        } catch {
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

    /// Lines whose outcome is not settled, kept across a relaunch and a new key from the same gateway (known
    /// by its certificate): they can still be finished as the same send.
    private static let keptKey = "catcafe.watchUnsettled.v1"
    private struct Kept: Codable {
        var fingerprint: String
        var lines: [UnsettledSend]
    }

    private func keep() {
        guard let paired else { return }
        let lines = sent.values.compactMap(\.unsettled)
        guard !lines.isEmpty, let data = try? JSONEncoder().encode(Kept(fingerprint: paired.endpoint.fingerprint, lines: lines)) else {
            UserDefaults.standard.removeObject(forKey: Self.keptKey)
            return
        }
        UserDefaults.standard.set(data, forKey: Self.keptKey)
    }

    private func keptLines(for gateway: PairedGateway) -> [String: SentLine] {
        guard let data = UserDefaults.standard.data(forKey: Self.keptKey),
              let kept = try? JSONDecoder().decode(Kept.self, from: data),
              kept.fingerprint == gateway.endpoint.fingerprint
        else { return [:] }
        return Dictionary(kept.lines.map { ($0.conversationId, SentLine(restoring: $0)) }, uniquingKeysWith: { first, _ in first })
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
        if !avatarLoads.contains(cat.id), let client {
            avatarLoads.insert(cat.id)
            Task {
                if let data = try? await client.resource(url) { avatars[cat.id] = data }
            }
        }
        return nil
    }
}
