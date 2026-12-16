import Foundation
import Observation

/// The watch's whole state: the gateway it talks to (its own key, handed over by the phone), home, the
/// live line of each conversation, and the line he sent last in each, followed until a cat answers.
///
/// How it holds together when the key or the gateway changes:
/// - `connection` is one value: a gateway client, an id, and the gateway's source (its pinned certificate).
///   Everything that asks the gateway something takes it whole, in the same step as it decides to ask, and
///   what comes back changes the model only while that connection is still the current one. An answer on
///   an earlier key or gateway, late or queued, changes nothing.
/// - A refused key leaves the screen as it is (the watch shows it is waiting for the phone). A new key for
///   the same gateway keeps the conversation on screen; another gateway leaves it, since its conversations
///   are other ones (every host has a lobby with the same id).
/// - The gateway is told which conversation is on screen by one request at a time, always the latest, and
///   the conversation is read again once it is focused (a final message before that is not pushed).
/// - His words not at a cat yet are kept per gateway until he handles them (`SentLineStore`): this
///   gateway's in `sent` (and on home under "Your words"), another's under "Words from an earlier pairing".
@MainActor
@Observable
public final class WatchSession {
    public enum Link: Equatable, Sendable {
        /// No key yet: the phone has not handed one over.
        case unpaired
        case connecting
        case online
        /// The gateway did not answer (not home, the Mac asleep, its firewall).
        case offline
    }

    public private(set) var link: Link = .unpaired
    public private(set) var home: HomeResponse?
    /// What each conversation's lead cat is doing, from status events (newer than home's).
    public private(set) var statuses: [String: ConversationStatus] = [:]
    /// The newest cat message of each conversation he opened.
    public private(set) var latest: [String: Message] = [:]
    /// The line he sent last in each conversation of this gateway.
    public internal(set) var sent: [String: SentLine] = [:]
    public private(set) var avatars: [String: Data] = [:]
    /// The gateway refused this watch's key (turned off on the Mac): it waits for him to pair it again on
    /// the phone, and does not take that key up again.
    public private(set) var keyRefused = false
    /// Words kept from another pairing (another Mac, or this one before its certificate was replaced).
    public internal(set) var earlier: [StrayLine] = []
    public var path: [String] = []

    /// His words in this gateway's conversations that are not at a cat yet, oldest first: home lists them,
    /// so each can be opened and handled even when its conversation is on no home row.
    public var pendingWords: [SentLine] {
        sent.values.filter(\.isKept).sorted { $0.sentAt < $1.sentAt }
    }

    struct Connection {
        let id: Int
        let gateway: any WatchGateway
        /// The gateway, by its pinned certificate.
        let source: String
    }

    @ObservationIgnored var connection: Connection?
    @ObservationIgnored private var connections = 0
    @ObservationIgnored private let keys: any WatchKeyStore
    @ObservationIgnored private let keyLink: any WatchKeyLink
    @ObservationIgnored let lines: SentLineStore
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let makeGateway: (PairedGateway, String) -> any WatchGateway
    @ObservationIgnored let haptic: (WatchHaptic) -> Void
    /// The gateway the kept lines in `sent` belong to; kept while the key is refused, so a send still on
    /// its way then stays with them, and so a new key tells the same gateway from another.
    @ObservationIgnored var lineSource: String?
    @ObservationIgnored private var paired: PairedGateway?
    @ObservationIgnored private var events: Task<Void, Never>?
    @ObservationIgnored private var lastEventId: String?
    /// The conversation on screen, which the gateway should push final messages of.
    @ObservationIgnored private(set) var focused: String?
    /// What the gateway was last told, on which connection; and the connection whose focus requests are running.
    @ObservationIgnored private var focusTold: (connection: Int, conversationId: String?)?
    @ObservationIgnored private var focusing: Int?
    @ObservationIgnored private var avatarLoads: Set<String> = []

    /// The device id of the key the gateway refused last; a handoff still carrying it is left alone.
    private static let refusedKey = "catcafe.watchRefusedKey.v1"
    private var refusedDeviceId: String? { defaults.string(forKey: Self.refusedKey) }

    public init(keys: any WatchKeyStore, keyLink: any WatchKeyLink, defaults: UserDefaults = .standard,
                gateway makeGateway: @escaping (PairedGateway, String) -> any WatchGateway,
                haptic: @escaping (WatchHaptic) -> Void = { _ in }) {
        self.keys = keys
        self.keyLink = keyLink
        self.defaults = defaults
        self.lines = SentLineStore(defaults: defaults)
        self.makeGateway = makeGateway
        self.haptic = haptic
        keyRefused = refusedDeviceId != nil
        if let saved = keys.load() { adopt(saved.gateway, key: saved.deviceKey) }
        keyLink.onHandoff = { [weak self] handoff in self?.take(handoff) }
        keyLink.activate()
    }

    func isCurrent(_ asked: Connection) -> Bool {
        connection?.id == asked.id
    }

    // MARK: Key

    /// A key the phone handed over (or, on the simulator, one paired straight from a link).
    public func take(_ handoff: WatchHandoff) {
        guard handoff.gateway.deviceId != paired?.deviceId, handoff.gateway.deviceId != refusedDeviceId else { return }
        defaults.removeObject(forKey: Self.refusedKey)
        keyRefused = false
        // Kept for the next launch; when the Keychain refuses, the key still works until the app quits.
        try? keys.save(handoff.gateway, deviceKey: handoff.deviceKey)
        adopt(handoff.gateway, key: handoff.deviceKey)
        stop()
        start()
    }

    private func adopt(_ gateway: PairedGateway, key: String) {
        let source = gateway.endpoint.fingerprint
        if lineSource != source {
            path = []
            focused = nil
        }
        connections += 1
        connection = Connection(id: connections, gateway: makeGateway(gateway, key), source: source)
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

    /// The gateway refused this watch's key (turned off on the Mac, or replaced by a newer one). The phone
    /// hands a new one over only when he asks for it there; a newer one already handed is taken up.
    private func forgetKey() {
        connection = nil
        let refused = paired?.deviceId
        if let refused { defaults.set(refused, forKey: Self.refusedKey) }
        keyRefused = true
        stop()
        keys.clear()
        paired = nil
        home = nil
        link = .unpaired
        keyLink.askForKey(refusedDeviceId: refused)
    }

    // MARK: Lifecycle

    public func start() {
        guard let connection else {
            keyLink.askForKey(refusedDeviceId: refusedDeviceId)
            return
        }
        Task { await refreshHome(on: connection) }
        if events == nil { startEvents(on: connection) }
        focusTold = nil
        syncFocus()
    }

    public func stop() {
        events?.cancel()
        events = nil
    }

    func refreshHome(on asked: Connection) async {
        guard isCurrent(asked) else { return }
        do {
            let fresh = try await asked.gateway.readHome()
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
                    for try await item in asked.gateway.stream(lastEventId: self?.lastEventId) {
                        guard let self, self.isCurrent(asked) else { return }
                        switch item {
                        case .opened:
                            self.link = .online
                            backoff = 2
                            // A new stream is a new session at the gateway: tell it the screen again.
                            self.focusTold = nil
                            self.syncFocus()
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
            received(change.message)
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

    /// A send got no answer at all: home is out of reach (a 409 is an answer).
    func markOffline() {
        link = .offline
    }

    /// True when the key is gone and the watch went back to waiting for the phone.
    @discardableResult
    func handle(_ error: Error) -> Bool {
        if let gateway = error as? GatewayError, gateway.isDeviceRevoked {
            forgetKey()
            return true
        }
        link = .offline
        return false
    }

    // MARK: Conversations

    public func status(of conversationId: String) -> ConversationStatus? {
        statuses[conversationId] ?? home?.stars.first(where: { $0.id == conversationId })?.conversation.status
    }

    public func name(of conversationId: String) -> String {
        if let star = home?.stars.first(where: { $0.id == conversationId }) { return star.name }
        if let item = home?.waiting.first(where: { $0.conversationId == conversationId }) { return item.conversationName }
        return ""
    }

    /// The conversation is on screen: its final messages come as events while it stays open.
    public func open(_ conversationId: String) {
        focused = conversationId
        syncFocus()
    }

    public func close(_ conversationId: String) {
        guard focused == conversationId else { return }
        focused = nil
        syncFocus()
    }

    /// Tells the gateway the conversation on screen: one request at a time on the current connection, each
    /// for what is on screen when it goes, until the gateway has the latest; then reads that conversation,
    /// so a final message from before the focus took is not missed.
    private func syncFocus() {
        guard let asked = connection, focusing != asked.id else { return }
        focusing = asked.id
        Task {
            while isCurrent(asked) {
                let wanted = focused
                if let told = focusTold, told.connection == asked.id, told.conversationId == wanted { break }
                do {
                    try await asked.gateway.setFocus(wanted)
                } catch {
                    break // out of reach: the next stream opening tells it again
                }
                guard isCurrent(asked) else { break }
                focusTold = (asked.id, wanted)
                if let wanted, wanted == focused { await load(wanted, on: asked) }
            }
            if focusing == asked.id { focusing = nil }
        }
    }

    func load(_ conversationId: String, on asked: Connection) async {
        guard isCurrent(asked) else { return }
        do {
            let detail = try await asked.gateway.readConversation(conversationId)
            guard isCurrent(asked) else { return }
            if let last = detail.messages.last(where: { $0.author.kind == .cat }) { latest[conversationId] = last }
            statuses[conversationId] = detail.conversation.status
            if var line = sent[conversationId] {
                for message in detail.messages where line.take(message) {
                    haptic(.notification)
                    break
                }
                put(line)
            }
        } catch {
            guard isCurrent(asked) else { return }
            handle(error)
        }
    }

    /// A message became final: the conversation's newest cat word, and his line's echo or its reply.
    private func received(_ message: Message) {
        if message.author.kind == .cat { latest[message.conversationId] = message }
        if var line = sent[message.conversationId] {
            let replied = line.take(message)
            put(line) // also when it was his own echo: that is where replies start
            if replied { haptic(.notification) }
        }
    }

    // MARK: Avatars

    public func avatar(_ cat: CatRef?) -> Data? {
        guard let cat, let url = cat.avatarUrl else { return nil }
        if let data = avatars[cat.id] { return data }
        if !avatarLoads.contains(cat.id), let asked = connection {
            avatarLoads.insert(cat.id)
            Task {
                if let data = try? await asked.gateway.fetch(url), isCurrent(asked) { avatars[cat.id] = data }
            }
        }
        return nil
    }
}
