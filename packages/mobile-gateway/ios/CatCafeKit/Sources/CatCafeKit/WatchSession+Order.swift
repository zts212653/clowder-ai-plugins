import Foundation

/// What the gateway sends replaces what the watch shows only when it was produced after it, never by when it
/// arrives. The event stream is in the gateway's own order (one connection; a status event carries the value
/// of the moment it goes). A read is only known to be newer than what the stream brought before it was asked:
/// what comes on the stream while it is on its way may be older or newer, and any later change comes on the
/// stream too, so the stream wins. `heard` counts stream items; a read counts as heard when it was asked.
/// - Home: by the gateway's run and then version (`HomeLedger`, as on the phone). The home shown is newer
///   than what was heard before any home that came, used or not (one not used is older than the one shown).
/// - A conversation's status: the one heard last, from home or on its own. Not by its `at`: that is the time
///   of one cat's last step, and when the lead finishes the conversation shows another cat still running,
///   whose last step can be older.
/// - A conversation's newest cat message: by time and then id (`Timeline`, as on the phone).
extension WatchSession {
    /// What a conversation's lead cat is doing: the status heard last, from home or on its own.
    public func status(of conversationId: String) -> ConversationStatus? {
        let listed = home?.stars.first(where: { $0.id == conversationId })?.conversation.status
        guard let told = statuses[conversationId] else { return listed }
        guard let listed, homeHeard >= statusHeard[conversationId] ?? 0 else { return told }
        return listed
    }

    /// A home from the gateway, read or pushed as of `heard`; shown only when built after the one shown.
    func show(_ fresh: HomeResponse, heard: Int) {
        homes.receive(fresh)
        homeHeard = max(homeHeard, heard)
    }

    /// A conversation's status as of `heard`, kept only over one heard before it.
    func keep(_ status: ConversationStatus, of conversationId: String, heard: Int) {
        if let held = statusHeard[conversationId], held > heard { return }
        statuses[conversationId] = status
        statusHeard[conversationId] = heard
    }

    /// A conversation's newest cat message, kept only over an older one.
    func keepLatest(_ message: Message) {
        if let held = latest[message.conversationId], held.id != message.id,
           Timeline.precedes((message.at, message.id), (held.at, held.id)) { return }
        latest[message.conversationId] = message
    }
}
