import Foundation

extension PendingDraft {
    /// Builds before the host draft kept a local draft under `draft-<id>`. Opening the conversation moves its words into
    /// the pending buffer (saved to the host from there). Nothing he wrote is dropped:
    /// - the old file goes only once its words are written into the buffer, or are already in it;
    /// - when the buffer holds other words (an old and a newer draft of one conversation side by side), the old words
    ///   are added after them, so both are in the composer for him to keep or cut;
    /// - a buffer that cannot be read leaves both files as they are.
    /// Returns whether the old file is gone.
    @discardableResult
    public static func moveLegacy(of conversationId: String, in disk: DiskStore) -> Bool {
        let legacyKey = LocalKeys.legacyDraft(conversationId)
        let bufferKey = LocalKeys.pendingDraft(conversationId)
        guard let legacy = disk.read(key: legacyKey) else { return true }
        let old = String(decoding: legacy, as: UTF8.self)
        let words = old.trimmingCharacters(in: .whitespacesAndNewlines)
        let moved: Bool
        if words.isEmpty {
            moved = true
        } else if let data = disk.read(key: bufferKey) {
            guard var buffer = try? JSONDecoder().decode(PendingDraft.self, from: data) else { return false }
            if buffer.text.contains(words) {
                moved = true
            } else {
                let current = buffer.text.trimmingCharacters(in: .whitespacesAndNewlines)
                buffer.text = current.isEmpty ? old : buffer.text + "\n\n" + old
                moved = disk.write(buffer, key: bufferKey)
            }
        } else {
            moved = disk.write(PendingDraft(text: old, revision: 0), key: bufferKey)
        }
        guard moved else { return false }
        disk.remove(key: legacyKey)
        return disk.read(key: legacyKey) == nil
    }
}
