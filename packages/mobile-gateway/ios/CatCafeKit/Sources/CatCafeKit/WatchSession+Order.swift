import Foundation

/// What the gateway sends replaces what the watch shows only when it orders after it, never by when it
/// arrives: a read answering late and an event cross in either order (a home read is built when asked and
/// not pushed, so it can be newer than the last home event and older than a status event already here).
/// - Home: by the gateway's run and then version (`HomeLedger`, as on the phone).
/// - A conversation's status: by its `at`, the time of what the cat did. A status event or a conversation
///   read keeps one over an older one; a home keeps the statuses newer than the one it lists.
/// - A conversation's newest cat message: by time and then id (`Timeline`, as on the phone).
extension WatchSession {
    /// What a conversation's lead cat is doing: the newer of the one told last and the one home lists.
    public func status(of conversationId: String) -> ConversationStatus? {
        let listed = home?.stars.first(where: { $0.id == conversationId })?.conversation.status
        guard let told = statuses[conversationId] else { return listed }
        guard let listed, Self.isNewer(listed, than: told) else { return told }
        return listed
    }

    /// A home from the gateway, used only when it was built after the one shown; a status newer than the
    /// one it lists for a conversation stays.
    func show(_ fresh: HomeResponse) {
        guard homes.receive(fresh) else { return }
        for star in fresh.stars {
            if let held = statuses[star.id], !Self.isNewer(held, than: star.conversation.status) { statuses[star.id] = nil }
        }
    }

    /// A conversation's status, kept only over an older one.
    func keep(_ status: ConversationStatus, of conversationId: String) {
        if let held = statuses[conversationId], Self.isNewer(held, than: status) { return }
        statuses[conversationId] = status
    }

    /// By the gateway's time of what the cat did (a status without one orders first).
    private static func isNewer(_ a: ConversationStatus, than b: ConversationStatus) -> Bool {
        (a.at ?? 0) > (b.at ?? 0)
    }

    /// A conversation's newest cat message, kept only over an older one.
    func keepLatest(_ message: Message) {
        if let held = latest[message.conversationId], held.id != message.id,
           Timeline.precedes((message.at, message.id), (held.at, held.id)) { return }
        latest[message.conversationId] = message
    }
}
