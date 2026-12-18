import Foundation

/// His words in one conversation that the Mac does not have yet, on disk: the composer draft (`draft-pending-`), the
/// pictures picked into the composer (`pictures-`) and the sends not confirmed (`outbox-`).
///
/// The rule: what the screen holds is never only in memory without him being told, is let go only once it is on disk,
/// and no copy on disk is given up before the next one is written. Each part is in one of three states:
/// - saved: the screen's copy is on disk.
/// - failing: its last write failed. The screen says so; `retry` and its next save write it again. Whoever holds these
///   copies lets go of them only when `allSaved`, else keeps them and retries (`ConversationStore.letGo`, `AppModel`).
/// - unreadable: the file is there, or the phone cannot tell, but it cannot be read now. It is never written over or
///   removed; what the screen adds meanwhile is failing. `reread` reads it again: what it holds joins the screen's
///   copy (both kept), and only then is the part written.
/// A file is written in place only when it was read or is absent for certain (`DiskStore.Presence`). A file that is
/// read but cannot be decoded never will be: it is moved aside under a name kept on unpairing (`DiskStore.setAside`)
/// and the part starts empty; if it cannot be moved, the part is unreadable.
/// A new send goes into the outbox file first (`add`); when that cannot be written nothing is sent and the composer
/// keeps it. Words given back to the composer stay in the outbox file until the composer holds them on disk (`gaveBack`).
public struct UnsentCopies<Message: Codable & Equatable & Sendable>: Sendable {
    public enum Part: Hashable, Sendable { case draft, pictures, files, outbox }

    /// What `reread` read in parts that could not be read before (nil: not read now). It has joined the screen's copy.
    public struct Found: Sendable {
        public var draft: PendingDraft?
        public var pictures: [OutgoingImage]?
        public var files: [OutgoingFile]?
        public var outbox: [Message]?
    }

    private let disk: DiskStore
    public let conversationId: String
    /// What each part holds on disk, as read or as last written.
    public private(set) var savedDraft: PendingDraft?
    public private(set) var savedPictures: [OutgoingImage] = []
    public private(set) var savedFiles: [OutgoingFile] = []
    public private(set) var savedOutbox: [Message] = []
    public private(set) var unreadable: Set<Part> = []
    public private(set) var failing: Set<Part> = []
    /// Parts whose file could not be decoded and was moved aside when they were read.
    public private(set) var setAside: Set<Part> = []
    /// What the screen holds: written by `retry`, and what a screen opened from these copies shows.
    public private(set) var screenDraft: PendingDraft?
    public private(set) var screenPictures: [OutgoingImage] = []
    public private(set) var screenFiles: [OutgoingFile] = []
    public private(set) var screenOutbox: [Message] = []
    /// Given back to the composer while the composer could not be written: kept in the outbox file meanwhile.
    private var heldForComposer: [Message] = []

    public init(disk: DiskStore, conversationId: String) {
        self.disk = disk
        self.conversationId = conversationId
        unreadable = [.draft, .pictures, .files, .outbox]
        _ = reread()
    }

    /// The pairing folder these copies are written in.
    public var folder: URL { disk.directory }

    /// Whether what the composer shows is on disk.
    public var composerSaved: Bool { failing.isDisjoint(with: [.draft, .pictures, .files]) }

    /// Whether everything the screen holds is on disk.
    public var allSaved: Bool { failing.isEmpty && heldForComposer.isEmpty }

    @discardableResult
    public mutating func saveDraft(_ buffer: PendingDraft?) -> Bool {
        screenDraft = buffer
        guard !unreadable.contains(.draft) else { return record(.draft, buffer == nil) }
        guard buffer != savedDraft else { return record(.draft, true) }
        let previousText = savedDraft?.text
        let key = LocalKeys.pendingDraft(conversationId)
        let written = buffer.map { disk.write($0, key: key) } ?? disk.remove(key: key)
        if written {
            if let old = previousText, !old.isEmpty, old != buffer?.text,
               disk.presence(key: LocalKeys.newConversationDraft) == .present {
                HandoffReceipts.recordRetiredDraft(old, conversationId: conversationId, in: disk)
            }
            savedDraft = buffer
        }
        return record(.draft, written)
    }

    @discardableResult
    public mutating func savePictures(_ pictures: [OutgoingImage]) -> Bool {
        screenPictures = pictures
        guard !unreadable.contains(.pictures) else { return record(.pictures, pictures.isEmpty) }
        guard pictures != savedPictures else { return record(.pictures, true) }
        let removed = savedPictures.filter { !pictures.contains($0) }
        let key = LocalKeys.pictures(conversationId)
        let written = pictures.isEmpty ? disk.remove(key: key) : disk.write(pictures, key: key)
        if written {
            if !removed.isEmpty, disk.presence(key: LocalKeys.newConversationDraft) == .present {
                HandoffReceipts.recordRetiredPictures(removed, conversationId: conversationId, in: disk)
            }
            savedPictures = pictures
        }
        return record(.pictures, written)
    }

    @discardableResult
    public mutating func saveFiles(_ files: [OutgoingFile]) -> Bool {
        screenFiles = files
        guard !unreadable.contains(.files) else { return record(.files, files.isEmpty) }
        guard files != savedFiles else { return record(.files, true) }
        let removed = savedFiles.filter { !files.contains($0) }
        let key = LocalKeys.files(conversationId)
        let written = files.isEmpty ? disk.remove(key: key) : disk.write(files, key: key)
        if written {
            if !removed.isEmpty, disk.presence(key: LocalKeys.newConversationDraft) == .present {
                HandoffReceipts.recordRetiredFiles(removed, conversationId: conversationId, in: disk)
            }
            savedFiles = files
        }
        return record(.files, written)
    }

    /// The sends not confirmed, as the screen has them. Words given back to a composer not yet on disk stay in the file.
    @discardableResult
    public mutating func saveOutbox(_ messages: [Message]) -> Bool {
        screenOutbox = messages
        if composerSaved { heldForComposer = [] }
        let all = messages + heldForComposer.filter { !messages.contains($0) }
        guard !unreadable.contains(.outbox) else { return record(.outbox, all.isEmpty) }
        guard all != savedOutbox else { return record(.outbox, true) }
        let previousOutbox = savedOutbox
        let key = LocalKeys.outbox(conversationId)
        let hasPendingNewDraft = disk.presence(key: LocalKeys.newConversationDraft) == .present
        let retiredIds = hasPendingNewDraft ? Self.extractClientIds(from: previousOutbox) : []
        // Record retired outbox clientIds BEFORE deleting the outbox file so a crash between the two
        // operations can never lose proof that an already-confirmed first message was delivered.
        if !retiredIds.isEmpty {
            HandoffReceipts.recordEnqueuedClientIds(retiredIds, conversationId: conversationId, in: disk)
        }
        let written = all.isEmpty ? disk.remove(key: key) : disk.write(all, key: key)
        if written {
            if hasPendingNewDraft {
                let addedIds = Self.extractClientIds(from: all)
                if !addedIds.isEmpty {
                    HandoffReceipts.recordEnqueuedClientIds(addedIds, conversationId: conversationId, in: disk)
                }
            }
            savedOutbox = all
        }
        return record(.outbox, written)
    }

    private struct ClientIdProbe: Decodable {
        let clientId: String
    }

    private static func extractClientIds(from messages: [Message]) -> [String] {
        guard !messages.isEmpty, let data = try? JSONEncoder().encode(messages) else { return [] }
        guard let probes = try? JSONDecoder().decode([ClientIdProbe].self, from: data) else { return [] }
        return Array(Set(probes.map { $0.clientId.lowercased() }.filter { !$0.isEmpty }))
    }

    /// A new send, `messages` being the outbox with it: written, or else nothing changes (false: the caller does not
    /// send, and the composer keeps it).
    public mutating func add(toOutbox messages: [Message]) -> Bool {
        commitOutbox(messages)
    }

    /// Writes `messages` to the outbox atomically before an external action (such as marking a send transmitted before
    /// putting it on the wire): when the disk cannot be written, memory and failing state roll back and false is returned.
    public mutating func commitOutbox(_ messages: [Message]) -> Bool {
        let before = (screenOutbox, failing)
        if saveOutbox(messages) { return true }
        (screenOutbox, failing) = before
        return false
    }

    /// A send went back into the composer, which `saveDraft` / `savePictures` have saved (or not); `messages` is the
    /// outbox without it. It leaves the outbox file only once the composer holds it on disk. Returns whether it did.
    @discardableResult
    public mutating func gaveBack(_ message: Message, outbox messages: [Message]) -> Bool {
        let held = !composerSaved
        if held { heldForComposer.append(message) }
        saveOutbox(messages)
        return !held
    }

    /// Saves again what did not reach the disk (the phone may have room again). Returns `allSaved`.
    @discardableResult
    public mutating func retry() -> Bool {
        if failing.contains(.draft) { saveDraft(screenDraft) }
        if failing.contains(.pictures) { savePictures(screenPictures) }
        if failing.contains(.files) { saveFiles(screenFiles) }
        if failing.contains(.outbox) || !heldForComposer.isEmpty { saveOutbox(screenOutbox) }
        return allSaved
    }

    /// Reads again the parts that could not be read. What a file holds joins the screen's copy, older first, with
    /// nothing dropped (`PendingDraft.joining`); a part whose file is gone for certain, or set aside, is readable now
    /// and empty on disk. Nothing is written here: `retry` (or the screen's next save) writes the joined copy.
    public mutating func reread() -> Found {
        let wasUnreadable = unreadable
        var found = Found()
        if unreadable.contains(.draft), let draft = take(PendingDraft.self, .draft, LocalKeys.pendingDraft(conversationId)) {
            savedDraft = draft
            found.draft = draft
            if let screen = screenDraft {
                let mergedQuote = screen.quote ?? draft.quote
                if let joined = PendingDraft.joining(screen.text, draft.text) {
                    screenDraft = PendingDraft(text: joined, revision: screen.revision, savedText: screen.savedText, quote: mergedQuote)
                } else if screen.quote == nil, let quote = draft.quote {
                    screenDraft = PendingDraft(text: screen.text, revision: screen.revision, savedText: screen.savedText, quote: quote)
                }
            } else {
                screenDraft = draft
            }
        }
        if unreadable.contains(.pictures), let pictures = take([OutgoingImage].self, .pictures, LocalKeys.pictures(conversationId)) {
            savedPictures = pictures
            found.pictures = pictures
            screenPictures = pictures.filter { !screenPictures.contains($0) } + screenPictures
        }
        if unreadable.contains(.files), let files = take([OutgoingFile].self, .files, LocalKeys.files(conversationId)) {
            savedFiles = files
            found.files = files
            screenFiles = files.filter { !screenFiles.contains($0) } + screenFiles
        }
        if unreadable.contains(.outbox), let outbox = take([Message].self, .outbox, LocalKeys.outbox(conversationId)) {
            savedOutbox = outbox
            found.outbox = outbox
            screenOutbox = outbox.filter { !screenOutbox.contains($0) } + screenOutbox
        }
        // A part readable now whose screen copy is not what is on disk is to be written: `retry` does that.
        for part in wasUnreadable.subtracting(unreadable) where differs(part) { failing.insert(part) }
        return found
    }

    private func differs(_ part: Part) -> Bool {
        switch part {
        case .draft: screenDraft != savedDraft
        case .pictures: screenPictures != savedPictures
        case .files: screenFiles != savedFiles
        case .outbox: screenOutbox != savedOutbox
        }
    }

    private mutating func record(_ part: Part, _ saved: Bool) -> Bool {
        if saved { failing.remove(part) } else { failing.insert(part) }
        return saved
    }

    /// Reads an unreadable part. Returns what it holds when read; marks it readable when read, absent for certain, or
    /// set aside (nil then, as for "still unreadable").
    private mutating func take<Value: Decodable>(_ type: Value.Type, _ part: Part, _ key: String) -> Value? {
        guard let data = disk.read(key: key) else {
            if disk.presence(key: key) == .absent { unreadable.remove(part) }
            return nil
        }
        if let value = try? JSONDecoder().decode(type, from: data) {
            unreadable.remove(part)
            return value
        }
        if disk.setAside(key: key) {
            unreadable.remove(part)
            setAside.insert(part)
        }
        return nil
    }
}
