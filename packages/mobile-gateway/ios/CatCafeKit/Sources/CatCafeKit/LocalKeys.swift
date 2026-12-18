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
    /// Generic files picked into the composer and not sent (`[OutgoingFile]`).
    public static func files(_ conversationId: String) -> String { "files-\(conversationId)" }
    /// Unsent draft, attachments and pending creation state on the New Conversation screen.
    public static let newConversationDraft = "new-conversation-draft"
    /// Lightweight index of active `pendingCreations` (IDs + target conversation + follow-up flags only;
    /// zero draft text or attachment bytes). Absent whenever 0 creations are in flight so ordinary chats
    /// never read or decode `new-conversation-draft` while typing.
    public static let handoffIndex = "new-conversation-pending-index"
    /// Monotonic handoff completion receipts (outbox enqueue/retire & follow-up adoption/edit), kept
    /// across pairing close (`isUnsent == true`) but omitted from read-only earlier-pairing display.
    public static let handoffReceipts = "new-conversation-receipts"

    /// One of those files that could not be decoded, moved out of the way (`DiskStore.setAside`): kept like them on
    /// unpairing, never read or listed (`Unsent` does not take it).
    public static func setAside(_ fileName: String) -> String {
        "unreadable-\(fileName)-\(UUID().uuidString.prefix(8).lowercased())"
    }

    /// Whether a `DiskStore` file holds his words, pictures or files not yet on the Mac (or one set aside).
    /// Everything else (home, pages of conversations) is a copy of what the Mac has and can be read again.
    public static func isUnsent(fileName: String) -> Bool {
        ["draft-", "outbox-", "pictures-", "files-", "new-conversation-", "unreadable-"].contains { fileName.hasPrefix($0) }
    }

    /// Which of his unsent things a file holds, and for which conversation.
    public enum Unsent: Hashable, Sendable {
        case pendingDraft(conversationId: String)
        case legacyDraft(conversationId: String)
        case outbox(conversationId: String)
        case pictures(conversationId: String)
        case files(conversationId: String)
        case newConversationDraft

        public init?(fileName: String) {
            if fileName == LocalKeys.newConversationDraft {
                self = .newConversationDraft
                return
            }
            let kinds: [(String, (String) -> Unsent)] = [
                ("draft-pending-", { .pendingDraft(conversationId: $0) }),
                ("draft-", { .legacyDraft(conversationId: $0) }),
                ("outbox-", { .outbox(conversationId: $0) }),
                ("pictures-", { .pictures(conversationId: $0) }),
                ("files-", { .files(conversationId: $0) }),
            ]
            guard let (prefix, make) = kinds.first(where: { fileName.hasPrefix($0.0) }),
                  fileName.count > prefix.count
            else { return nil }
            self = make(String(fileName.dropFirst(prefix.count)))
        }

        public var conversationId: String {
            switch self {
            case .pendingDraft(let id), .legacyDraft(let id), .outbox(let id), .pictures(let id), .files(let id): id
            case .newConversationDraft: ""
            }
        }
    }
}
