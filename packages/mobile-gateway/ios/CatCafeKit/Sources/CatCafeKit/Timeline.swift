import Foundation

/// Pure rules for keeping a conversation's messages on the phone: ordering, merging pages,
/// deciding when the latest page leaves a hole after the cache, and matching the owner's
/// pending sends to the messages that confirm them.
public enum Timeline {
    /// The newest message the phone had, by `at` then `id` (ids break ties).
    public struct Anchor: Hashable, Sendable {
        public var id: String
        public var at: EpochMs

        public init(id: String, at: EpochMs) {
            self.id = id
            self.at = at
        }

        public init(_ message: Message) {
            self.init(id: message.id, at: message.at)
        }
    }

    /// `a` comes before `b`: earlier time first, then the id when the times are equal.
    public static func precedes(_ a: (at: EpochMs, id: String), _ b: (at: EpochMs, id: String)) -> Bool {
        a.at != b.at ? a.at < b.at : a.id < b.id
    }

    public static func sorted(_ messages: [Message]) -> [Message] {
        messages.sorted { precedes(($0.at, $0.id), ($1.at, $1.id)) }
    }

    public static func newest(_ messages: [Message]) -> Anchor? {
        messages.max { precedes(($0.at, $0.id), ($1.at, $1.id)) }.map(Anchor.init)
    }

    private static func isTerminal(_ resolution: MessageBlock.Card.Resolution?) -> Bool {
        guard let resolution else { return false }
        if case .unknown = resolution.status { return false }
        return true
    }

    /// Merges an incoming copy of the same message over an existing one while refusing to regress
    /// a decided proposal card's terminal `resolution` back to pending (`nil`) or unconfirmed
    /// (`.unknown`) if an older GET lands after a live `proposal_updated` push.
    public static func mergeMessage(_ existing: Message, incoming: Message) -> Message {
        guard existing.id == incoming.id, existing.blocks.count == incoming.blocks.count else {
            return incoming
        }
        var mergedBlocks = incoming.blocks
        var changed = false
        for idx in mergedBlocks.indices {
            if case .card(let oldCard) = existing.blocks[idx],
               case .card(var newCard) = mergedBlocks[idx],
               oldCard.title == newCard.title,
               isTerminal(oldCard.resolution),
               !isTerminal(newCard.resolution) {
                newCard.resolution = oldCard.resolution
                newCard.actions = nil
                mergedBlocks[idx] = .card(newCard)
                changed = true
            }
        }
        guard changed else { return incoming }
        var out = incoming
        out.blocks = mergedBlocks
        return out
    }

    /// Union by id (the incoming copy wins, except decided proposal cards never regress), in order.
    public static func merge(_ existing: [Message], _ incoming: [Message]) -> [Message] {
        var byId = Dictionary(existing.map { ($0.id, $0) }, uniquingKeysWith: { old, next in
            mergeMessage(old, incoming: next)
        })
        for message in incoming {
            if let current = byId[message.id] {
                byId[message.id] = mergeMessage(current, incoming: message)
            } else {
                byId[message.id] = message
            }
        }
        return sorted(Array(byId.values))
    }

    /// The latest page does not reach back to `anchor` (more than a page arrived since):
    /// it has more behind it, does not contain the anchor, and starts after it. Merging it
    /// would leave a hole that loading older pages (which starts from the oldest message
    /// held) never fills.
    public static func leavesGap(page: [Message], pageHasMore: Bool, after anchor: Anchor?) -> Bool {
        guard let anchor, pageHasMore, let oldest = page.min(by: { precedes(($0.at, $0.id), ($1.at, $1.id)) }) else {
            return false
        }
        if page.contains(where: { $0.id == anchor.id }) { return false }
        return precedes((anchor.at, anchor.id), (oldest.at, oldest.id))
    }

    public struct LatestPage: Equatable, Sendable {
        public var messages: [Message]
        /// The cache was dropped because the page did not reach it.
        public var startedOver: Bool
    }

    /// Applies the latest page of a conversation to what the phone holds.
    ///
    /// `snapshot` is the newest message held when the screen reappeared, taken before focus
    /// was sent, so messages pushed live in between (which are newer, and also in the page)
    /// cannot make the page look as if it reached the cache. On a gap the cache is dropped;
    /// messages that arrived after the snapshot are kept.
    public static func applyLatestPage(_ page: [Message], hasMore: Bool, to held: [Message], snapshot: Anchor?) -> LatestPage {
        guard !held.isEmpty else { return LatestPage(messages: sorted(page), startedOver: false) }
        if leavesGap(page: page, pageHasMore: hasMore, after: snapshot), let snapshot {
            let arrivedSince = held.filter { precedes((snapshot.at, snapshot.id), ($0.at, $0.id)) }
            return LatestPage(messages: merge(page, arrivedSince), startedOver: true)
        }
        return LatestPage(messages: merge(held, page), startedOver: false)
    }

    // MARK: Client ids

    /// Client ids compare without case: the phone used to send uppercase UUIDs, the gateway
    /// answers in lowercase.
    public static func normalizedClientId(_ clientId: String) -> String {
        clientId.lowercased()
    }

    /// Which of the pending client ids appear (in any case) on a message; returned normalized.
    public static func confirmedClientIds(_ pending: [String], by messages: [Message]) -> Set<String> {
        let seen = Set(messages.compactMap { $0.clientId.map(normalizedClientId) })
        return Set(pending.map(normalizedClientId).filter { seen.contains($0) })
    }
}
