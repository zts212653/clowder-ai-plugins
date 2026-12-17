import Foundation

/// His words in one conversation that the Mac does not have yet, on disk: the composer draft (`draft-pending-`), the
/// pictures picked into the composer (`pictures-`) and the sends not confirmed (`outbox-`).
///
/// The rule: they are never kept only in memory without him being told, and no copy is given up before the next one
/// is written.
/// - A part counts as saved only once its write succeeded. A part whose last save failed is `failing` (the screen says
///   so) and is saved again by `retry` and by its next save.
/// - A new send goes into the outbox file first (`add`); when that cannot be written nothing is sent and the composer
///   keeps it. Words given back to the composer stay in the outbox file until the composer holds them on disk
///   (`gaveBack`).
/// - A file that is there but cannot be read is never written over or removed: that part is `unreadable`, is not
///   saved while this conversation is open, and is read again the next time it is opened.
public struct UnsentCopies<Message: Codable & Equatable & Sendable>: Sendable {
    public enum Part: Hashable, Sendable { case draft, pictures, outbox }

    private let disk: DiskStore
    private let conversationId: String
    /// What each part holds on disk, as read when the conversation was opened or as last written.
    public private(set) var savedDraft: PendingDraft?
    public private(set) var savedPictures: [OutgoingImage] = []
    public private(set) var savedOutbox: [Message] = []
    public private(set) var unreadable: Set<Part> = []
    public private(set) var failing: Set<Part> = []
    /// What the screen holds, for `retry`.
    private var wantedDraft: PendingDraft?
    private var wantedPictures: [OutgoingImage] = []
    private var wantedOutbox: [Message] = []
    /// Given back to the composer while the composer could not be written: kept in the outbox file meanwhile.
    private var heldForComposer: [Message] = []

    public init(disk: DiskStore, conversationId: String) {
        self.disk = disk
        self.conversationId = conversationId
        switch Self.load(PendingDraft.self, disk, LocalKeys.pendingDraft(conversationId)) {
        case .absent: break
        case .loaded(let draft): savedDraft = draft
        case .unreadable: unreadable.insert(.draft)
        }
        switch Self.load([OutgoingImage].self, disk, LocalKeys.pictures(conversationId)) {
        case .absent: break
        case .loaded(let pictures): savedPictures = pictures
        case .unreadable: unreadable.insert(.pictures)
        }
        switch Self.load([Message].self, disk, LocalKeys.outbox(conversationId)) {
        case .absent: break
        case .loaded(let outbox): savedOutbox = outbox
        case .unreadable: unreadable.insert(.outbox)
        }
        wantedDraft = savedDraft
        wantedPictures = savedPictures
        wantedOutbox = savedOutbox
    }

    /// Whether what the composer shows is on disk.
    public var composerSaved: Bool { failing.isDisjoint(with: [.draft, .pictures]) }

    @discardableResult
    public mutating func saveDraft(_ buffer: PendingDraft?) -> Bool {
        wantedDraft = buffer
        guard !unreadable.contains(.draft) else { return record(.draft, false) }
        guard buffer != savedDraft else { return record(.draft, true) }
        let key = LocalKeys.pendingDraft(conversationId)
        let written = buffer.map { disk.write($0, key: key) } ?? disk.remove(key: key)
        if written { savedDraft = buffer }
        return record(.draft, written)
    }

    @discardableResult
    public mutating func savePictures(_ pictures: [OutgoingImage]) -> Bool {
        wantedPictures = pictures
        guard !unreadable.contains(.pictures) else { return record(.pictures, false) }
        guard pictures != savedPictures else { return record(.pictures, true) }
        let key = LocalKeys.pictures(conversationId)
        let written = pictures.isEmpty ? disk.remove(key: key) : disk.write(pictures, key: key)
        if written { savedPictures = pictures }
        return record(.pictures, written)
    }

    /// The sends not confirmed, as the screen has them. Words given back to a composer not yet on disk stay in the file.
    @discardableResult
    public mutating func saveOutbox(_ messages: [Message]) -> Bool {
        wantedOutbox = messages
        guard !unreadable.contains(.outbox) else { return record(.outbox, false) }
        if composerSaved { heldForComposer = [] }
        let all = messages + heldForComposer.filter { !messages.contains($0) }
        guard all != savedOutbox else { return record(.outbox, true) }
        let key = LocalKeys.outbox(conversationId)
        let written = all.isEmpty ? disk.remove(key: key) : disk.write(all, key: key)
        if written { savedOutbox = all }
        return record(.outbox, written)
    }

    /// A new send, `messages` being the outbox with it: written, or else nothing changes (false: the caller does not
    /// send, and the composer keeps it).
    public mutating func add(toOutbox messages: [Message]) -> Bool {
        let before = (wantedOutbox, failing)
        if saveOutbox(messages) { return true }
        (wantedOutbox, failing) = before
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

    /// Saves again what did not reach the disk (the phone may have room again). Returns whether everything is saved.
    @discardableResult
    public mutating func retry() -> Bool {
        if failing.contains(.draft) { saveDraft(wantedDraft) }
        if failing.contains(.pictures) { savePictures(wantedPictures) }
        if failing.contains(.outbox) || !heldForComposer.isEmpty { saveOutbox(wantedOutbox) }
        return failing.isEmpty && heldForComposer.isEmpty
    }

    private mutating func record(_ part: Part, _ saved: Bool) -> Bool {
        if saved { failing.remove(part) } else { failing.insert(part) }
        return saved
    }

    private enum Loaded<Value> { case absent, loaded(Value), unreadable }

    private static func load<Value: Decodable>(_ type: Value.Type, _ disk: DiskStore, _ key: String) -> Loaded<Value> {
        guard let data = disk.read(key: key) else { return disk.exists(key: key) ? .unreadable : .absent }
        guard let value = try? JSONDecoder().decode(type, from: data) else { return .unreadable }
        return .loaded(value)
    }
}
