import Foundation

/// One line the owner sent from the watch, followed until a cat answers it: what the watch shows after
/// he lowers his wrist and raises it again.
public struct SentLine: Hashable, Sendable {
    public enum State: Hashable, Sendable {
        /// On its way to the gateway.
        case sending
        /// The host has it; the cats it went to, by name (empty when the watch could not ask).
        case sent
        /// Not sent, for certain (`recipients_changed`, `target_unavailable`) or not confirmed (anything else).
        case failed(code: String?)
        /// A cat answered after it.
        case replied(Message)
    }

    public let conversationId: String
    public let clientId: String
    public let text: String
    /// The watch's clock when he sent it, for "· 12 s".
    public let sentAt: Date
    /// The cats it was pinned to (the host's routing just before the send); empty when not pinned.
    public private(set) var targets: [RoutingPreview.Cat]
    public private(set) var state: State
    /// The id of his own message once the host took it.
    public private(set) var messageId: String?

    public init(conversationId: String, clientId: String, text: String, sentAt: Date, targets: [RoutingPreview.Cat] = []) {
        self.conversationId = conversationId
        self.clientId = clientId
        self.text = text
        self.sentAt = sentAt
        self.targets = targets
        state = .sending
    }

    public mutating func accepted(messageId: String?, targets: [RoutingPreview.Cat]) {
        guard case .sending = state else { return }
        self.messageId = messageId
        self.targets = targets
        state = .sent
    }

    public mutating func failed(code: String?) {
        guard case .sending = state else { return }
        state = .failed(code: code)
    }

    /// A message of this conversation, as it became final or as the conversation is read again (oldest
    /// first). His own line comes first (known by its id, or by its client id); the first cat message after
    /// it and not older than it, from a cat it was pinned to (any cat when not pinned), is the reply. The
    /// conversation's last word from before his line is never taken for one.
    @discardableResult
    public mutating func take(_ message: Message) -> Bool {
        guard message.conversationId == conversationId else { return false }
        // His echo can come before the gateway answers the send.
        if message.id == messageId || message.clientId?.lowercased() == clientId.lowercased() {
            ownAt = message.at
            return false
        }
        guard case .sent = state, let ownAt, message.at >= ownAt, message.author.kind == .cat else { return false }
        if !targets.isEmpty, !targets.contains(where: { $0.catId == message.author.catId }) { return false }
        state = .replied(message)
        return true
    }

    /// When the host says his line was written; nil until it is seen.
    private var ownAt: EpochMs?

    /// Who it went to, for "Sent to …": the pinned cats' names joined, or nil.
    public var recipientNames: String? {
        targets.isEmpty ? nil : ListFormatter.localizedString(byJoining: targets.map(\.name))
    }
}
