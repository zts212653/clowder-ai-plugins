import Foundation

/// A quoted excerpt waiting in the composer above the text field (saved alongside `PendingDraft`).
public struct DraftQuote: Codable, Hashable, Sendable {
    public var messageId: String
    public var text: String
    public var authorName: String?
    public var senderCatId: String?

    public init(messageId: String, text: String, authorName: String? = nil, senderCatId: String? = nil) {
        self.messageId = messageId
        self.text = SendLimits.truncateQuoteUTF16(text)
        self.authorName = authorName
        self.senderCatId = senderCatId
    }

    public var outgoing: OutgoingQuote {
        OutgoingQuote(messageId: messageId, text: SendLimits.truncateQuoteUTF16(text), senderCatId: senderCatId)
    }
}

/// An edit the host does not have yet, kept on disk until it does (so it survives a restart).
public struct PendingDraft: Codable, Hashable, Sendable {
    public var text: String
    /// The host revision the edit was made over.
    public var revision: Int
    /// The host's text at `revision` as this device knew it; nil when it did not know it (an old
    /// build's local draft, or right after a send): the host draft is read before anything is saved.
    public var savedText: String?
    /// An excerpt the owner quoted into the composer; nil when none (older drafts decode as nil).
    public var quote: DraftQuote?

    public init(text: String, revision: Int, savedText: String? = nil, quote: DraftQuote? = nil) {
        self.text = text
        self.revision = revision
        self.savedText = savedText
        self.quote = quote
    }
}

/// The composer's text kept in step with the host draft (PROTOCOL.md `ConversationDetail.draft`).
/// The host holds the draft; the phone holds an edit only until the host has saved it, and never
/// writes over text another device put there without the owner choosing to. Pure state: the
/// conversation store sends the saves and keeps `pendingBuffer` on disk.
public struct DraftSync: Equatable, Sendable {
    /// What the composer shows.
    public private(set) var text = ""
    /// Optional quoted excerpt kept above the composer (persisted locally in `pendingBuffer`).
    public private(set) var quote: DraftQuote?
    /// The host revision the phone last knew; saves send it as `expectedRevision`.
    public private(set) var revision = 0
    /// The host's text at `revision` as this device knows it: what it last saved or read there.
    public private(set) var savedText = ""
    /// The text of the save on its way, if one is.
    public private(set) var inFlight: String?
    /// Another device changed the host draft to this while the phone held its own edit. Saving
    /// stops until the owner picks one (`useHost` / `useLocal`).
    public private(set) var conflict: Draft?
    /// The phone knows the host revision but not its text (after a send, whose 202 reports where
    /// the draft is but not whether another device's words are in it; or an old build's draft).
    /// Nothing is saved until a read of the host draft (`hostLoaded`) settles it.
    public private(set) var needsHostRead = false
    /// This edit already used its one save over a newer host revision.
    private var retried = false

    public init() {}

    public enum ConflictOutcome: Equatable, Sendable {
        /// Nothing of the phone's own was left (or the host already had it): it shows the host text.
        case adopted
        /// The host text was empty or what this device last saved: save again over its revision.
        case retry
        /// The host has other text: keep both and ask the owner (`conflict`).
        case conflict
        /// A second automatic retry in a row also met a newer revision: stay pending until the
        /// next edit or fetch.
        case keptLocal
    }

    /// The composer holds an edit the host does not have.
    public var isPending: Bool { text != savedText }

    /// What to keep on disk: the pending edit or active quote, or nil once the host has the text and no quote is attached.
    public var pendingBuffer: PendingDraft? {
        (isPending || quote != nil)
            ? PendingDraft(text: text, revision: revision, savedText: needsHostRead ? nil : savedText, quote: quote)
            : nil
    }

    /// The host draft as a live conversation read reported it. Taken as it is unless the composer
    /// holds an edit the host does not have. Then the same rule as `conflicted` holds: the edit is
    /// saved over the host revision only when that loses nothing, otherwise the owner picks.
    public mutating func hostLoaded(_ draft: Draft) {
        retried = false
        if conflict != nil {
            if draft.text == text {
                // Both sides hold the same text now: nothing left to choose.
                conflict = nil
                savedText = draft.text
                revision = draft.revision
            } else {
                conflict = draft
            }
            return
        }
        guard inFlight == nil else { return } // the save on its way settles it
        let knewHostText = !needsHostRead
        needsHostRead = false
        if !isPending || draft.text == text {
            text = draft.text
            savedText = draft.text
            revision = draft.revision
            return
        }
        // The host has not moved since what this device knew: the edit is saved over it as planned.
        if knewHostText, draft.revision == revision { return }
        if draft.text.isEmpty || (knewHostText && draft.text == savedText) {
            savedText = draft.text
            revision = draft.revision
            return
        }
        conflict = draft
    }

    /// An edit left from an earlier launch (or an old build's local draft, at revision 0).
    public mutating func restore(_ buffer: PendingDraft) {
        text = buffer.text
        revision = buffer.revision
        savedText = buffer.savedText ?? ""
        needsHostRead = buffer.savedText == nil
        quote = buffer.quote
        retried = false
    }

    /// The owner typed, or a choice wrote, into the composer.
    public mutating func edit(_ newText: String) {
        text = newText
        retried = false
    }

    /// Attaches or clears a quoted excerpt above the composer.
    public mutating func setQuote(_ newQuote: DraftQuote?) {
        quote = newQuote
    }

    /// The save to send now; nil when the host has the text, a save is already on its way, a
    /// conflict waits for the owner, or the host draft must be read first (`needsHostRead`).
    public mutating func beginSave() -> SaveDraftRequest? {
        guard inFlight == nil, conflict == nil, !needsHostRead, isPending else { return nil }
        inFlight = text
        return SaveDraftRequest(text: text, expectedRevision: revision)
    }

    public mutating func saved(_ draft: Draft) {
        inFlight = nil
        needsHostRead = false
        revision = draft.revision
        savedText = draft.text
        retried = false
    }

    /// `draft_changed`: the host draft moved on since `revision`. The phone saves over it on its
    /// own only when that loses nothing: the host text is empty or is what this device last saved.
    /// Any other text came from another device: both are kept and the owner picks.
    public mutating func conflicted(host: Draft) -> ConflictOutcome {
        inFlight = nil
        needsHostRead = false
        if text == savedText || text == host.text {
            text = host.text
            savedText = host.text
            revision = host.revision
            retried = false
            return .adopted
        }
        guard host.text.isEmpty || host.text == savedText else {
            conflict = host
            return .conflict
        }
        revision = host.revision
        savedText = host.text
        if retried { return .keptLocal }
        retried = true
        return .retry
    }

    /// 「用电脑上的」: the composer takes the host draft; the phone's edit is dropped.
    public mutating func useHost() {
        guard let host = conflict else { return }
        conflict = nil
        text = host.text
        savedText = host.text
        revision = host.revision
        retried = false
    }

    /// 「用这里的」: the phone's text is saved over the host draft it saw.
    public mutating func useLocal() {
        guard let host = conflict else { return }
        conflict = nil
        savedText = host.text
        revision = host.revision
        retried = false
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
        quote = nil
        conflict = nil
        retried = false
        return revision
    }

    /// The send was accepted; its 202 says the host draft is at `newRevision` now. Usually the
    /// gateway took the sent text out, but a draft another device changed since is left as it is
    /// and reported the same way, so the next save first reads the host draft (`needsHostRead`).
    /// A newer revision this device already saw wins.
    public mutating func sendAccepted(draftRevision newRevision: Int) {
        guard newRevision > revision else { return }
        revision = newRevision
        needsHostRead = true
    }
}
