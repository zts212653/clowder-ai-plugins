import Foundation

/// The phone's own files for one conversation in its `DiskStore`, and which of them hold what the owner wrote or
/// picked that the Mac may not have yet.
public enum LocalKeys {
    /// The composer's edit the host draft does not have yet (`PendingDraft`).
    public static func pendingDraft(_ conversationId: String) -> String { "draft-pending-\(conversationId)" }
    /// Builds before the host draft kept the composer's text here; moved into `pendingDraft` on first open.
    public static func legacyDraft(_ conversationId: String) -> String { "draft-\(conversationId)" }
    /// Sends not yet confirmed (`[PendingMessage]`), pictures included.
    public static func outbox(_ conversationId: String) -> String { "outbox-\(conversationId)" }
    /// Pictures picked into the composer and not sent (`[OutgoingImage]`).
    public static func pictures(_ conversationId: String) -> String { "pictures-\(conversationId)" }

    /// Whether a `DiskStore` file holds his words or pictures not yet on the Mac. Everything else (home, pages of
    /// conversations) is a copy of what the Mac has and can be read again.
    public static func isUnsent(fileName: String) -> Bool {
        ["draft-", "outbox-", "pictures-"].contains { fileName.hasPrefix($0) }
    }
}
