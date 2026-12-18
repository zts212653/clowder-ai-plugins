import Foundation

/// Persisted draft state for the New Conversation screen, scoped per pairing folder so offline edits,
/// attachments, and an in-flight thread creation idempotency key survive app termination and pairing switches.
public struct NewConversationDraft: Codable, Equatable, Sendable {
    /// Frozen snapshot of a first send while `POST /v1/conversations` is in flight (or waiting to retry).
    /// Separate from the active composer fields so follow-up edits typed during creation are never lost.
    public struct FrozenSend: Codable, Equatable, Sendable {
        public var createClientId: String
        public var text: String
        public var pictures: [OutgoingImage]
        public var files: [OutgoingFile]
        public var preferredCats: [String]
        public var expectTo: [String]?

        public init(
            createClientId: String,
            text: String,
            pictures: [OutgoingImage] = [],
            files: [OutgoingFile] = [],
            preferredCats: [String] = [],
            expectTo: [String]? = nil
        ) {
            self.createClientId = createClientId
            self.text = text
            self.pictures = pictures
            self.files = files
            self.preferredCats = preferredCats
            self.expectTo = expectTo
        }
    }

    public var text: String
    public var pictures: [OutgoingImage]
    public var files: [OutgoingFile]
    /// Reused across retries of the same thread creation so replay stays idempotent.
    public var createClientId: String?
    /// Snapshot of the send currently creating a thread (persisted in case the app exits mid-request).
    public var inFlight: FrozenSend?

    public init(
        text: String = "",
        pictures: [OutgoingImage] = [],
        files: [OutgoingFile] = [],
        createClientId: String? = nil,
        inFlight: FrozenSend? = nil
    ) {
        self.text = text
        self.pictures = pictures
        self.files = files
        self.createClientId = createClientId
        self.inFlight = inFlight
    }

    public var isEmpty: Bool {
        text.isEmpty && pictures.isEmpty && files.isEmpty && createClientId == nil && inFlight == nil
    }
}

/// Disk-backed persistence for `NewConversationDraft` following the same no-loss rules as `UnsentCopies`:
/// an unreadable file is never overwritten, a corrupted file is moved aside, and failed writes stay marked
/// `failing` until `retry()` succeeds.
public struct NewConversationCopies: Sendable {
    private let disk: DiskStore
    public private(set) var saved: NewConversationDraft?
    public private(set) var screen: NewConversationDraft = NewConversationDraft()
    public private(set) var unreadable = true
    public private(set) var failing = false
    public private(set) var setAside = false

    public init(disk: DiskStore) {
        self.disk = disk
        _ = reread()
        // If a previous launch exited mid-create with an `inFlight` snapshot on disk, fold it back ahead
        // of any follow-up text while keeping `createClientId` so the owner sees everything and can retry idempotently.
        if let stuck = screen.inFlight {
            var restored = screen
            restored.inFlight = nil
            restored.createClientId = stuck.createClientId
            restored.text = Self.merge(frozen: stuck.text, followUp: restored.text)
            restored.pictures = stuck.pictures + restored.pictures
            restored.files = stuck.files + restored.files
            _ = save(restored)
        }
    }

    public var folder: URL { disk.directory }
    public var allSaved: Bool { !failing }

    /// Freezes the current composer text and attachments into `inFlight` (persisted on disk) and clears the
    /// active composer fields so anything the owner types while `POST /v1/conversations` is on the wire stays
    /// cleanly separated as a follow-up draft for the newly created thread.
    /// Returns nil when the draft cannot be persisted to disk (nothing is sent; composer keeps everything).
    public mutating func freezeForSend(
        preferredCats: [String],
        expectTo: [String]?
    ) -> NewConversationDraft.FrozenSend? {
        let trimmed = screen.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !screen.pictures.isEmpty || !screen.files.isEmpty else { return nil }
        let clientId = screen.createClientId ?? UUID().uuidString.lowercased()
        let frozen = NewConversationDraft.FrozenSend(
            createClientId: clientId,
            text: trimmed,
            pictures: screen.pictures,
            files: screen.files,
            preferredCats: preferredCats,
            expectTo: expectTo
        )
        let before = (screen, failing)
        var next = NewConversationDraft(text: "", pictures: [], files: [], createClientId: clientId, inFlight: frozen)
        // Preserve any previous inFlight only shouldn't happen since caller guards `creating`; overwrite cleanly.
        next.inFlight = frozen
        guard save(next) else {
            (screen, failing) = before
            return nil
        }
        return frozen
    }

    /// Restores a failed `inFlight` send back into the composer ahead of any follow-up edits typed meanwhile,
    /// keeping `createClientId` so a retry replays idempotently.
    @discardableResult
    public mutating func restoreFailedSend(_ frozen: NewConversationDraft.FrozenSend) -> Bool {
        var next = screen
        next.inFlight = nil
        next.createClientId = frozen.createClientId
        next.text = Self.merge(frozen: frozen.text, followUp: screen.text)
        next.pictures = frozen.pictures + screen.pictures
        next.files = frozen.files + screen.files
        return save(next)
    }

    /// Clears the new-conversation draft after the created thread has durably adopted the frozen send and
    /// any follow-up draft. Returns the follow-up draft captured right before clearing.
    public mutating func consumeAfterCreate() -> (text: String, pictures: [OutgoingImage], files: [OutgoingFile]) {
        let followUp = (screen.text, screen.pictures, screen.files)
        _ = save(NewConversationDraft())
        return followUp
    }

    @discardableResult
    public mutating func save(_ draft: NewConversationDraft) -> Bool {
        let normalized: NewConversationDraft? = draft.isEmpty ? nil : draft
        screen = draft
        guard !unreadable else {
            failing = normalized != nil
            return !failing
        }
        guard normalized != saved else {
            failing = false
            return true
        }
        let key = LocalKeys.newConversationDraft
        let written = normalized.map { disk.write($0, key: key) } ?? disk.remove(key: key)
        if written { saved = normalized }
        failing = !written
        return written
    }

    @discardableResult
    public mutating func retry() -> Bool {
        if failing { _ = save(screen) }
        return allSaved
    }

    @discardableResult
    public mutating func reread() -> NewConversationDraft? {
        guard unreadable else { return nil }
        let key = LocalKeys.newConversationDraft
        guard let data = disk.read(key: key) else {
            if disk.presence(key: key) == .absent {
                unreadable = false
                if !screen.isEmpty { failing = true }
            }
            return nil
        }
        if let loaded = try? JSONDecoder().decode(NewConversationDraft.self, from: data) {
            unreadable = false
            saved = loaded.isEmpty ? nil : loaded
            if screen.isEmpty {
                screen = loaded
            } else {
                var merged = screen
                merged.text = Self.merge(frozen: loaded.text, followUp: screen.text)
                merged.pictures = loaded.pictures + screen.pictures.filter { !loaded.pictures.contains($0) }
                merged.files = loaded.files + screen.files.filter { !loaded.files.contains($0) }
                merged.createClientId = screen.createClientId ?? loaded.createClientId
                merged.inFlight = screen.inFlight ?? loaded.inFlight
                screen = merged
                failing = true
            }
            return loaded
        }
        if disk.setAside(key: key) {
            unreadable = false
            setAside = true
            if !screen.isEmpty { failing = true }
        }
        return nil
    }

    private static func merge(frozen: String, followUp: String) -> String {
        let a = frozen.trimmingCharacters(in: .whitespacesAndNewlines)
        let b = followUp.trimmingCharacters(in: .whitespacesAndNewlines)
        if a.isEmpty { return followUp }
        if b.isEmpty { return frozen }
        return frozen + "\n\n" + followUp
    }
}
