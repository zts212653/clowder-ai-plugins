import Foundation

/// One line the owner sent from the watch, followed until a cat answers it: what the watch shows after
/// he lowers his wrist and raises it again. What came of the send follows the gateway's contract
/// (PROTOCOL.md, `POST /v1/conversations/:id/messages`): "not sent" only when the gateway is certain,
/// and a send whose outcome is unknown is finished, never made twice.
public struct SentLine: Hashable, Sendable {
    public enum State: Hashable, Sendable {
        /// On its way to the gateway.
        case sending
        /// The host has it.
        case sent
        /// Not sent, for certain. Nothing is rerouted on his behalf; sent again, the words are a new message.
        case notSent(NotSent)
        /// What came of it is not known (the answer was lost, the gateway out of reach, the host could not
        /// say yet): Retry finishes that send.
        case unconfirmed
        /// A cat answered after it.
        case replied(Message)
    }

    public enum NotSent: String, Codable, Hashable, Sendable {
        /// `409 recipients_changed`: the host would now send it to other cats than it was pinned to.
        case recipientsChanged
        /// `409 target_unavailable`: a cat it names cannot be reached now.
        case targetUnavailable
        /// A `canceled` receipt: the host's queue withdrew it (from another device) before any cat got it.
        case canceled
    }

    public let conversationId: String
    public let clientId: String
    public let text: String
    /// The watch's clock when he sent it, for "· 12 s".
    public let sentAt: Date
    /// The cats it is pinned to (the host's routing just before the first send); empty when not pinned.
    public private(set) var targets: [RoutingPreview.Cat]
    public private(set) var state: State
    /// The id of his own message once the host took it.
    public private(set) var messageId: String?
    /// When the host says his line was written; nil until it is seen.
    private var ownAt: EpochMs?

    public init(conversationId: String, clientId: String, text: String, sentAt: Date) {
        self.conversationId = conversationId
        self.clientId = clientId
        self.text = text
        self.sentAt = sentAt
        targets = []
        state = .sending
    }

    /// Before the first send: the cats the host would send it to now. The send names them (`expectTo`),
    /// so "Sent to …" is true, and a retry names the same ones.
    public mutating func pin(_ cats: [RoutingPreview.Cat]) {
        guard case .sending = state else { return }
        targets = cats
    }

    /// What the send names as `expectTo`.
    public var expectTo: [String]? {
        targets.isEmpty ? nil : targets.map(\.catId)
    }

    /// The gateway's 202. False when the message is gone (removed since): nothing is left to follow.
    @discardableResult
    public mutating func accepted(messageId: String?, status: SendMessageResponse.Status) -> Bool {
        guard case .sending = state else { return true }
        switch status {
        case .accepted, .delivered:
            self.messageId = messageId ?? self.messageId
            state = .sent
        case .canceled:
            state = .notSent(.canceled)
        case .removed:
            return false
        }
        return true
    }

    /// The send failed with this gateway error code (nil when no answer came at all).
    public mutating func failed(code: String?) {
        guard case .sending = state else { return }
        switch code {
        case "recipients_changed":
            state = .notSent(.recipientsChanged)
        case "target_unavailable":
            state = .notSent(.targetUnavailable)
        default:
            // The host echoes only a line it received: seen already, it was sent.
            state = ownAt == nil ? .unconfirmed : .sent
        }
    }

    /// The same send again, for a line whose outcome is unknown: the same client id and the same cats, so
    /// the gateway finishes that send rather than making a second message. Nil for any other line.
    public func retried(at date: Date) -> SentLine? {
        guard case .unconfirmed = state else { return nil }
        var line = SentLine(conversationId: conversationId, clientId: clientId, text: text, sentAt: date)
        line.targets = targets
        line.messageId = messageId
        line.ownAt = ownAt
        return line
    }

    /// A message of this conversation, as it became final or as the conversation is read again (oldest
    /// first). His own line comes first (known by its id, or by its client id); the first cat message after
    /// it and not older than it, from a cat it was pinned to (any cat when not pinned), is the reply. The
    /// conversation's last word from before his line is never taken for one.
    @discardableResult
    public mutating func take(_ message: Message) -> Bool {
        guard message.conversationId == conversationId else { return false }
        // His echo can come before the gateway answers the send, or after the answer was lost.
        if message.id == messageId || message.clientId?.lowercased() == clientId.lowercased() {
            ownAt = message.at
            if case .unconfirmed = state {
                messageId = message.id
                state = .sent
            }
            return false
        }
        guard case .sent = state, let ownAt, message.at >= ownAt, message.author.kind == .cat else { return false }
        if !targets.isEmpty, !targets.contains(where: { $0.catId == message.author.catId }) { return false }
        state = .replied(message)
        return true
    }

    /// His words are not at a cat yet, so they are kept until he handles them: on their way, not
    /// confirmed (Retry finishes that send), or not sent (Send again, or he says something else after
    /// Forget). Another Reply, a relaunch or a new key does not lose them.
    public var isKept: Bool {
        switch state {
        case .sending, .unconfirmed, .notSent: true
        case .sent, .replied: false
        }
    }

    /// What is kept of the line: the words, the client id, the cats, and whether it was not sent. Nil once
    /// it reached the host.
    public var kept: KeptLine? {
        guard isKept else { return nil }
        let why: NotSent? = if case .notSent(let why) = state { why } else { nil }
        return KeptLine(conversationId: conversationId, clientId: clientId, text: text, sentAt: sentAt, targets: targets, notSent: why)
    }

    /// A kept line after a relaunch or a new key. One not sent stays not sent; any other comes back not
    /// confirmed, since a send cut off then may or may not have reached home: Retry finishes it as the same
    /// send, and his echo, when the conversation is read, settles it.
    public init(restoring kept: KeptLine) {
        self.init(conversationId: kept.conversationId, clientId: kept.clientId, text: kept.text, sentAt: kept.sentAt)
        targets = kept.targets
        state = kept.notSent.map(State.notSent) ?? .unconfirmed
    }

    /// Who it went to, for "Sent to …": the pinned cats' names joined, or nil.
    public var recipientNames: String? {
        targets.isEmpty ? nil : ListFormatter.localizedString(byJoining: targets.map(\.name))
    }
}

/// A line kept on the watch until he handles it (`SentLine.kept`).
public struct KeptLine: Codable, Hashable, Sendable {
    public var conversationId: String
    public var clientId: String
    public var text: String
    public var sentAt: Date
    public var targets: [RoutingPreview.Cat]
    /// Why it was not sent; nil when what came of it is not known.
    public var notSent: SentLine.NotSent?
}

/// The watch's kept lines on disk, one per conversation of each gateway it was paired with (`source`: the
/// gateway's certificate fingerprint, the identity the pairing pinned). Every host has a lobby with the same
/// id, so a line said on one gateway is never shown or sent on another: it stays on disk, untouched, until
/// the watch is back with that gateway. A gateway whose certificate was replaced (which needs the phone to
/// pair again) counts as another.
public struct SentLineStore {
    private static let key = "catcafe.watchKeptLines.v2"
    private let defaults: UserDefaults

    private struct Entry: Codable {
        var source: String
        var line: KeptLine
    }

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    /// The kept lines of this gateway, by conversation.
    public func load(source: String) -> [String: SentLine] {
        let lines = entries().filter { $0.source == source }.map(\.line)
        return Dictionary(lines.map { ($0.conversationId, SentLine(restoring: $0)) }, uniquingKeysWith: { first, _ in first })
    }

    /// Writes this gateway's lines still kept (settled ones fall away); other gateways' lines stay as they are.
    public func save(_ lines: some Sequence<SentLine>, source: String) {
        write(entries().filter { $0.source != source } + lines.compactMap(\.kept).map { Entry(source: source, line: $0) })
    }

    /// The kept lines of every other gateway: words from another pairing (another Mac, or this one before
    /// its certificate was replaced). The watch shows them apart, never sends them from here, and he lets
    /// them go one by one.
    public func others(than source: String) -> [StrayLine] {
        entries().filter { $0.source != source }.map { StrayLine(source: $0.source, line: $0.line) }
    }

    /// He let these words go.
    public func forget(_ stray: StrayLine) {
        write(entries().filter { !($0.source == stray.source && $0.line.clientId == stray.line.clientId) })
    }

    private func write(_ all: [Entry]) {
        guard !all.isEmpty, let data = try? JSONEncoder().encode(all) else {
            defaults.removeObject(forKey: Self.key)
            return
        }
        defaults.set(data, forKey: Self.key)
    }

    private func entries() -> [Entry] {
        guard let data = defaults.data(forKey: Self.key) else { return [] }
        return (try? JSONDecoder().decode([Entry].self, from: data)) ?? []
    }
}

/// Words kept from another pairing than the watch's current one (`SentLineStore.others(than:)`).
public struct StrayLine: Hashable, Sendable, Identifiable {
    public var source: String
    public var line: KeptLine
    public var id: String { source + "/" + line.clientId }
}
