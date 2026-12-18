import Foundation

extension PendingDraft {
    /// Two drafts of one conversation side by side, a newer and an older one: both are kept, the newer first, for him
    /// to keep or cut. Nil when the older adds nothing (empty, or its words are already in the newer).
    public static func joining(_ newer: String, _ older: String) -> String? {
        let words = older.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !words.isEmpty, !newer.contains(words) else { return nil }
        let current = newer.trimmingCharacters(in: .whitespacesAndNewlines)
        return current.isEmpty ? older : newer + "\n\n" + older
    }

    /// Builds before the host draft kept a local draft under `draft-<id>`. Opening the conversation moves its words into
    /// the pending buffer (saved to the host from there). Nothing he wrote is dropped:
    /// - the old file goes only once its words are written into the buffer, or are already in it;
    /// - when the buffer holds other words (an old and a newer draft of one conversation side by side), the old words
    ///   are added after them (`joining`), so both are in the composer for him to keep or cut;
    /// - a file that is there but cannot be read, or that the phone cannot tell is there or not (either of them),
    ///   leaves both as they are.
    /// Returns whether the old file is gone.
    @discardableResult
    public static func moveLegacy(of conversationId: String, in disk: DiskStore) -> Bool {
        let legacyKey = LocalKeys.legacyDraft(conversationId)
        let bufferKey = LocalKeys.pendingDraft(conversationId)
        guard let legacy = disk.read(key: legacyKey) else { return disk.presence(key: legacyKey) == .absent }
        let old = String(decoding: legacy, as: UTF8.self)
        let moved: Bool
        if old.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            moved = true
        } else if let data = disk.read(key: bufferKey) {
            guard var buffer = try? JSONDecoder().decode(PendingDraft.self, from: data) else { return false }
            if let joined = joining(buffer.text, old) {
                buffer.text = joined
                moved = disk.write(buffer, key: bufferKey)
            } else {
                moved = true
            }
        } else if disk.presence(key: bufferKey) != .absent {
            return false // there, or cannot tell, but it cannot be read now: not taken for "no newer draft"
        } else {
            moved = disk.write(PendingDraft(text: old, revision: 0), key: bufferKey)
        }
        guard moved else { return false }
        return disk.remove(key: legacyKey)
    }
}
