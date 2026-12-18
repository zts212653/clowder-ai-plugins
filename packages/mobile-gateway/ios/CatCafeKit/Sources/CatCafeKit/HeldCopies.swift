import Foundation

/// Conversations let go while some of what they held was not on disk (`UnsentCopies.allSaved` false): the Mac stopped
/// knowing this phone while the phone had no room, say. Their copies are kept here, saved once the phone can (`retry`),
/// and handed back when their conversation opens again in the same pairing folder (`take`), as he left it.
public struct HeldCopies<Message: Codable & Equatable & Sendable>: Sendable {
    private var held: [String: UnsentCopies<Message>] = [:]

    public init() {}

    public var isEmpty: Bool { held.isEmpty }

    /// The folders words are kept for. They are not moved while words are kept for them (`PairingFolders.open`):
    /// the copies are written where they were read from and handed back by that folder.
    public var folders: [URL] { held.values.map(\.folder) }

    /// A conversation let go (the pairing ended): what could not be written before is written now; copies still not
    /// all on disk are kept.
    public mutating func letGo(_ copies: UnsentCopies<Message>) {
        var copies = copies
        guard !copies.retry() else { return }
        held[Self.key(copies.folder, copies.conversationId)] = copies
    }

    /// The copies of a conversation opening in `folder`, if they were let go before they were on disk.
    public mutating func take(folder: URL, conversationId: String) -> UnsentCopies<Message>? {
        held.removeValue(forKey: Self.key(folder, conversationId))
    }

    /// Reads again what could not be read and saves what could not be written; copies all on disk are let go.
    public mutating func retry() {
        for (key, var copies) in held {
            _ = copies.reread()
            held[key] = copies.retry() ? nil : copies
        }
    }

    private static func key(_ folder: URL, _ conversationId: String) -> String {
        folder.standardizedFileURL.path + "\n" + conversationId
    }
}
