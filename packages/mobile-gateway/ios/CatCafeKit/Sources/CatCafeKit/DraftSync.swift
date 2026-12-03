import Foundation

/// An edit the host does not have yet, kept on disk until it does (so it survives a restart).
public struct PendingDraft: Codable, Hashable, Sendable {
    public var text: String
    /// The host revision the edit was made over.
    public var revision: Int

    public init(text: String, revision: Int) {
        self.text = text
        self.revision = revision
    }
}

/// The composer's text kept in step with the host draft (PROTOCOL.md `ConversationDetail.draft`).
/// The host holds the draft; the phone holds an edit only until the host has saved it. Pure
/// state: the conversation store sends the saves and keeps `pendingBuffer` on disk.
public struct DraftSync: Equatable, Sendable {
    /// What the composer shows.
    public private(set) var text = ""
    /// The host revision the phone last knew; saves send it as `expectedRevision`.
    public private(set) var revision = 0
    /// The host's text at `revision`, as far as the phone knows.
    public private(set) var savedText = ""
    /// The text of the save on its way, if one is.
    public private(set) var inFlight: String?
    /// This edit already used its one save over a newer host revision.
    private var retried = false

    public init() {}

    public enum ConflictOutcome: Equatable, Sendable {
        /// Nothing of the phone's own was left: it shows the host text now.
        case adopted
        /// The phone keeps its text and saves once more over the host's revision.
        case retry
        /// A second conflict in a row: the text stays pending until the next edit or fetch.
        case keptLocal
    }

    /// The composer holds an edit the host does not have.
    public var isPending: Bool { text != savedText }

    /// What to keep on disk: the pending edit, or nil once the host has it.
    public var pendingBuffer: PendingDraft? {
        isPending ? PendingDraft(text: text, revision: revision) : nil
    }

    /// The host draft as a conversation fetch (or its cache) reported it. Taken as it is unless
    /// the composer holds an edit the host does not have; that edit is saved next instead.
    public mutating func hostLoaded(_ draft: Draft) {
        retried = false
        guard !isPending, inFlight == nil else { return }
        text = draft.text
        savedText = draft.text
        revision = draft.revision
    }

    /// An edit left from an earlier launch (or an old build's local draft, at revision 0).
    public mutating func restore(_ buffer: PendingDraft) {
        text = buffer.text
        revision = buffer.revision
        retried = false
    }

    /// The owner typed, or a choice wrote, into the composer.
    public mutating func edit(_ newText: String) {
        text = newText
        retried = false
    }

    /// The save to send now; nil when the host has the text or a save is already on its way.
    public mutating func beginSave() -> SaveDraftRequest? {
        guard inFlight == nil, isPending else { return nil }
        inFlight = text
        return SaveDraftRequest(text: text, expectedRevision: revision)
    }

    public mutating func saved(_ draft: Draft) {
        inFlight = nil
        revision = draft.revision
        savedText = draft.text
        retried = false
    }

    /// `draft_changed`: another device changed the host draft since `revision`. When the
    /// composer still shows what was last saved, the host text replaces it; otherwise the
    /// phone is the device being typed on, keeps its text, and saves once more over the
    /// host's revision.
    public mutating func conflicted(host: Draft) -> ConflictOutcome {
        inFlight = nil
        if text == savedText {
            text = host.text
            savedText = host.text
            revision = host.revision
            retried = false
            return .adopted
        }
        revision = host.revision
        savedText = host.text
        if !isPending { return .adopted }
        if retried { return .keptLocal }
        retried = true
        return .retry
    }

    /// The save did not arrive (offline, an error): the edit stays pending.
    public mutating func saveFailed() {
        inFlight = nil
    }

    /// The composer's text was sent. The composer empties, and the gateway clears the host draft
    /// at the returned revision; a save still on its way that lands later is cleared by the next save.
    public mutating func sent() -> Int {
        text = ""
        savedText = ""
        retried = false
        return revision
    }
}
