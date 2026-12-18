import Foundation

/// Persisted draft state for the New Conversation flow, scoped per pairing folder so offline edits,
/// attachments, and in-flight thread creations survive app termination, multi-view navigation, and
/// partial handoff disk failures without losing content or cross-wiring drafts across screens.
public struct NewConversationDraft: Codable, Equatable, Sendable {
    /// Editable composer content (either the standalone New Conversation draft or follow-up edits
    /// typed on the same editor session while its own creation request is in flight).
    public struct EditorContent: Codable, Equatable, Sendable {
        public var text: String
        public var pictures: [OutgoingImage]
        public var files: [OutgoingFile]

        public init(
            text: String = "",
            pictures: [OutgoingImage] = [],
            files: [OutgoingFile] = []
        ) {
            self.text = text
            self.pictures = pictures
            self.files = files
        }

        public var isEmpty: Bool {
            text.isEmpty && pictures.isEmpty && files.isEmpty
        }
    }

    /// One in-flight (or handing-off) New Conversation creation request.
    /// Scoped by its own `requestId`, `createClientId`, `firstMessageClientId`, and originating
    /// `editorSessionId` so a reopened New Conversation screen has independent draft state and
    /// late responses never steal or collide with another screen's edits.
    public struct PendingCreation: Codable, Equatable, Sendable {
        /// Unique identifier for this creation attempt.
        public var requestId: String
        /// Idempotency key sent to `POST /v1/conversations`.
        public var createClientId: String
        /// Stable lowercase clientId for the first message enqueued into the created conversation.
        /// Reused across any recovery check so replay can never enqueue or send batch 1 twice.
        public var firstMessageClientId: String
        /// Editor session currently attached to this creation (`nil` once the screen disappears or after restart).
        public var editorSessionId: String?
        /// Frozen batch 1 payload.
        public var text: String
        public var pictures: [OutgoingImage]
        public var files: [OutgoingFile]
        public var preferredCats: [String]
        public var expectTo: [String]?
        /// Follow-up edits typed on the SAME editor session while `POST /v1/conversations` was in flight.
        public var followUp: EditorContent
        /// Durable handoff checkpoint: set once `POST /v1/conversations` returned a conversation id.
        public var createdConversationId: String?
        /// Durable handoff checkpoint: set once batch 1 is confirmed persisted in the destination outbox.
        public var firstMessageEnqueued: Bool

        public init(
            requestId: String = UUID().uuidString.lowercased(),
            createClientId: String,
            firstMessageClientId: String = UUID().uuidString.lowercased(),
            editorSessionId: String? = nil,
            text: String,
            pictures: [OutgoingImage] = [],
            files: [OutgoingFile] = [],
            preferredCats: [String] = [],
            expectTo: [String]? = nil,
            followUp: EditorContent = EditorContent(),
            createdConversationId: String? = nil,
            firstMessageEnqueued: Bool = false
        ) {
            self.requestId = requestId
            self.createClientId = createClientId
            self.firstMessageClientId = firstMessageClientId
            self.editorSessionId = editorSessionId
            self.text = text
            self.pictures = pictures
            self.files = files
            self.preferredCats = preferredCats
            self.expectTo = expectTo
            self.followUp = followUp
            self.createdConversationId = createdConversationId
            self.firstMessageEnqueued = firstMessageEnqueued
        }
    }

    public var text: String
    public var pictures: [OutgoingImage]
    public var files: [OutgoingFile]
    /// Reused across retries of the standalone draft; cleared once a creation starts so a subsequent
    /// creation on a reopened screen always receives a fresh `createClientId`.
    public var createClientId: String?
    /// Active creations in flight or waiting for durable destination handoff.
    public var pendingCreations: [PendingCreation]

    public init(
        text: String = "",
        pictures: [OutgoingImage] = [],
        files: [OutgoingFile] = [],
        createClientId: String? = nil,
        pendingCreations: [PendingCreation] = []
    ) {
        self.text = text
        self.pictures = pictures
        self.files = files
        self.createClientId = createClientId
        self.pendingCreations = pendingCreations
    }

    private enum CodingKeys: String, CodingKey {
        case text, pictures, files, createClientId, pendingCreations, inFlight
    }

    /// Legacy v1 single-inFlight payload decoded seamlessly when reading drafts written by earlier builds.
    private struct LegacyFrozenSend: Codable {
        var createClientId: String
        var text: String
        var pictures: [OutgoingImage]
        var files: [OutgoingFile]
        var preferredCats: [String]
        var expectTo: [String]?
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        text = try container.decodeIfPresent(String.self, forKey: .text) ?? ""
        pictures = try container.decodeIfPresent([OutgoingImage].self, forKey: .pictures) ?? []
        files = try container.decodeIfPresent([OutgoingFile].self, forKey: .files) ?? []
        createClientId = try container.decodeIfPresent(String.self, forKey: .createClientId)
        var list = try container.decodeIfPresent([PendingCreation].self, forKey: .pendingCreations) ?? []
        if list.isEmpty, let legacy = try container.decodeIfPresent(LegacyFrozenSend.self, forKey: .inFlight) {
            list.append(PendingCreation(
                createClientId: legacy.createClientId,
                text: legacy.text,
                pictures: legacy.pictures,
                files: legacy.files,
                preferredCats: legacy.preferredCats,
                expectTo: legacy.expectTo
            ))
        }
        pendingCreations = list
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(text, forKey: .text)
        try container.encode(pictures, forKey: .pictures)
        try container.encode(files, forKey: .files)
        try container.encodeIfPresent(createClientId, forKey: .createClientId)
        try container.encode(pendingCreations, forKey: .pendingCreations)
    }

    public var isEmpty: Bool {
        text.isEmpty && pictures.isEmpty && files.isEmpty && createClientId == nil && pendingCreations.isEmpty
    }

    /// All unsent content suitable for read-only display in an earlier pairing's folder:
    /// excludes batch 1 of creations already enqueued into a conversation outbox.
    public var allUnsentContent: EditorContent {
        var texts: [String] = []
        var pics: [OutgoingImage] = []
        var allFiles: [OutgoingFile] = []
        for creation in pendingCreations {
            if !creation.firstMessageEnqueued {
                let t = creation.text.trimmingCharacters(in: .whitespacesAndNewlines)
                if !t.isEmpty { texts.append(t) }
                pics.append(contentsOf: creation.pictures)
                allFiles.append(contentsOf: creation.files)
            }
            let ft = creation.followUp.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !ft.isEmpty { texts.append(ft) }
            pics.append(contentsOf: creation.followUp.pictures)
            allFiles.append(contentsOf: creation.followUp.files)
        }
        let own = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !own.isEmpty { texts.append(own) }
        pics.append(contentsOf: pictures)
        allFiles.append(contentsOf: files)
        return EditorContent(text: texts.joined(separator: "\n\n"), pictures: pics, files: allFiles)
    }
}

/// Disk-backed persistence for `NewConversationDraft` following the same no-loss rules as `UnsentCopies`:
/// - An unreadable file is never overwritten; a corrupted file is moved aside; failed writes stay `failing`.
/// - Multiple New Conversation editor sessions are isolated by `editorSessionId` + `requestId`, each with
///   its own `createClientId` and `firstMessageClientId`.
/// - Source creation records are removed ONLY after destination persistence succeeds; on launch or retry,
///   any creation whose `firstMessageClientId` already reached a conversation's outbox (or whose checkpoint
///   recorded `firstMessageEnqueued`) completes follow-up handoff without ever re-queuing batch 1.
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
        reconcileOnLaunch()
    }

    public var folder: URL { disk.directory }
    public var allSaved: Bool { !failing && !hasPendingHandoffs }
    public var hasPendingHandoffs: Bool {
        screen.pendingCreations.contains { $0.firstMessageEnqueued && $0.createdConversationId != nil }
    }

    // MARK: Session-Scoped Editor State

    /// Whether `sessionId` currently owns an in-flight creation request.
    public func hasActiveCreation(for sessionId: String) -> Bool {
        screen.pendingCreations.contains { $0.editorSessionId == sessionId }
    }

    /// Returns the editable draft visible to `sessionId`:
    /// - If `sessionId` owns an in-flight creation, returns that creation's follow-up draft.
    /// - Otherwise returns the standalone New Conversation draft (isolated from any background creations).
    public func editorContent(for sessionId: String) -> NewConversationDraft.EditorContent {
        if let pending = screen.pendingCreations.first(where: { $0.editorSessionId == sessionId }) {
            return pending.followUp
        }
        return NewConversationDraft.EditorContent(text: screen.text, pictures: screen.pictures, files: screen.files)
    }

    /// Persists editor mutations for `sessionId` into the right owner (either that session's active creation
    /// follow-up or the standalone New Conversation draft).
    @discardableResult
    public mutating func saveEditor(
        sessionId: String,
        text: String,
        pictures: [OutgoingImage],
        files: [OutgoingFile]
    ) -> Bool {
        var next = screen
        if let index = next.pendingCreations.firstIndex(where: { $0.editorSessionId == sessionId }) {
            next.pendingCreations[index].followUp = NewConversationDraft.EditorContent(
                text: text,
                pictures: pictures,
                files: files
            )
        } else {
            next.text = text
            next.pictures = pictures
            next.files = files
        }
        return save(next)
    }

    /// Detaches an editor session when its screen disappears: preserves any follow-up already typed for that
    /// session's creation, while guaranteeing the departed screen will never capture future edits or collide
    /// with a newly opened New Conversation screen.
    public mutating func detachEditor(sessionId: String) {
        guard let index = screen.pendingCreations.firstIndex(where: { $0.editorSessionId == sessionId }) else { return }
        var next = screen
        next.pendingCreations[index].editorSessionId = nil
        _ = save(next)
    }

    // MARK: Creation & Durable Handoff

    /// Atomically freezes the standalone draft for `editorSessionId` into a new `PendingCreation` with its own
    /// `requestId`, `createClientId`, and `firstMessageClientId`, and clears the standalone draft (including
    /// `createClientId`) so a subsequent reopened New Conversation screen gets an independent draft and ID.
    /// Returns `nil` when nothing is present, `editorSessionId` already has an active creation, or disk write fails.
    public mutating func beginCreation(
        editorSessionId: String,
        preferredCats: [String],
        expectTo: [String]?
    ) -> NewConversationDraft.PendingCreation? {
        guard !hasActiveCreation(for: editorSessionId) else { return nil }
        let trimmed = screen.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !screen.pictures.isEmpty || !screen.files.isEmpty else { return nil }

        let createClientId = screen.createClientId ?? UUID().uuidString.lowercased()
        let pending = NewConversationDraft.PendingCreation(
            requestId: UUID().uuidString.lowercased(),
            createClientId: createClientId,
            firstMessageClientId: UUID().uuidString.lowercased(),
            editorSessionId: editorSessionId,
            text: trimmed,
            pictures: screen.pictures,
            files: screen.files,
            preferredCats: preferredCats,
            expectTo: expectTo
        )
        let before = (screen, failing)
        var next = screen
        next.text = ""
        next.pictures = []
        next.files = []
        next.createClientId = nil
        next.pendingCreations.append(pending)
        guard save(next) else {
            (screen, failing) = before
            return nil
        }
        return pending
    }

    /// Records the durable handoff checkpoint once batch 1 (`firstMessageClientId`) is confirmed written into
    /// `conversationId`'s outbox on disk. Returns the latest `PendingCreation` (including any follow-up typed
    /// on the originating editor session before this point).
    @discardableResult
    public mutating func markFirstMessageEnqueued(
        requestId: String,
        conversationId: String
    ) -> NewConversationDraft.PendingCreation? {
        guard let index = screen.pendingCreations.firstIndex(where: { $0.requestId == requestId }) else { return nil }
        var next = screen
        next.pendingCreations[index].createdConversationId = conversationId
        next.pendingCreations[index].firstMessageEnqueued = true
        // Detach editor now so any further typing doesn't attach to a handoff that is already completing.
        next.pendingCreations[index].editorSessionId = nil
        let updated = next.pendingCreations[index]
        _ = save(next)
        return updated
    }

    /// Removes a completed creation from `pendingCreations` and persists the updated draft (or deletes the file
    /// when nothing else remains). Must ONLY be called after the destination conversation has durably persisted
    /// both batch 1 (outbox) and any follow-up edits (`composerSaved == true`).
    @discardableResult
    public mutating func finishCreation(requestId: String) -> Bool {
        guard let index = screen.pendingCreations.firstIndex(where: { $0.requestId == requestId }) else { return true }
        var next = screen
        next.pendingCreations.remove(at: index)
        return save(next)
    }

    /// Restores a creation that failed before batch 1 was enqueued (e.g., `POST /v1/conversations` error or
    /// destination outbox write failure) back into the standalone draft without clobbering any newer draft
    /// typed on another New Conversation screen.
    @discardableResult
    public mutating func restoreFailedCreation(requestId: String) -> Bool {
        guard let index = screen.pendingCreations.firstIndex(where: { $0.requestId == requestId }) else { return true }
        var next = screen
        let failed = next.pendingCreations.remove(at: index)
        let hadUnrelatedDraft = !next.text.isEmpty || !next.pictures.isEmpty || !next.files.isEmpty
        let failedCombinedText = Self.merge(frozen: failed.text, followUp: failed.followUp.text)
        next.text = Self.merge(frozen: failedCombinedText, followUp: next.text)
        next.pictures = failed.pictures + failed.followUp.pictures + next.pictures
        next.files = failed.files + failed.followUp.files + next.files
        if !hadUnrelatedDraft {
            next.createClientId = failed.createClientId
        }
        return save(next)
    }

    // MARK: Persistence & Recovery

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

    /// Retries any pending destination handoffs (where batch 1 was enqueued but destination follow-up write
    /// failed) and then retries saving/removing the source draft file. Returns `allSaved`.
    @discardableResult
    public mutating func retry() -> Bool {
        _ = reconcilePendingHandoffs()
        if failing { _ = save(screen) }
        return allSaved
    }

    /// Completes any creation whose batch 1 was already enqueued (`firstMessageEnqueued == true`) by persisting
    /// its follow-up edits directly to the destination conversation's files and removing the source record only
    /// once destination writes succeed.
    @discardableResult
    public mutating func reconcilePendingHandoffs() -> Bool {
        guard !screen.pendingCreations.isEmpty else { return true }
        var next = screen
        var changed = false
        var allCompleted = true
        var remaining: [NewConversationDraft.PendingCreation] = []
        for var pending in next.pendingCreations {
            guard pending.firstMessageEnqueued, let targetCid = pending.createdConversationId else {
                remaining.append(pending)
                continue
            }
            if pending.followUp.isEmpty || Self.persistFollowUpToDisk(pending.followUp, conversationId: targetCid, in: disk) {
                changed = true
            } else {
                pending.editorSessionId = nil
                remaining.append(pending)
                allCompleted = false
            }
        }
        if changed {
            next.pendingCreations = remaining
            if !save(next) { allCompleted = false }
        }
        return allCompleted
    }

    /// Reconciles `pendingCreations` found on disk at app launch:
    /// - If a creation's `firstMessageEnqueued` checkpoint is set OR its `firstMessageClientId` already exists
    ///   in any `outbox-<cid>` file on disk, batch 1 is NEVER restored back to New Conversation (preventing
    ///   duplicate sends); instead any unpersisted follow-up is durably adopted into `<cid>` before removing
    ///   the source creation entry.
    /// - Otherwise (app exited mid-`POST /v1/conversations` before batch 1 reached any outbox), restores all
    ///   in-flight creations' text and attachments into the standalone draft so nothing is lost.
    private mutating func reconcileOnLaunch() {
        guard !screen.pendingCreations.isEmpty else { return }
        var next = screen
        let existingCreations = next.pendingCreations
        next.pendingCreations = []

        var unqueued: [NewConversationDraft.PendingCreation] = []
        var stillPendingHandoff: [NewConversationDraft.PendingCreation] = []

        for var pending in existingCreations {
            pending.editorSessionId = nil
            let targetCid: String? = if pending.firstMessageEnqueued, let cid = pending.createdConversationId {
                cid
            } else {
                Self.findOutboxConversation(containingClientId: pending.firstMessageClientId, in: disk)
            }

            if let targetCid {
                // Batch 1 is already safely in (or sent through) `targetCid`; never re-queue it!
                if pending.followUp.isEmpty || Self.persistFollowUpToDisk(pending.followUp, conversationId: targetCid, in: disk) {
                    // Handoff complete — drop this creation record.
                    continue
                } else {
                    pending.createdConversationId = targetCid
                    pending.firstMessageEnqueued = true
                    stillPendingHandoff.append(pending)
                }
            } else {
                unqueued.append(pending)
            }
        }

        if !unqueued.isEmpty {
            let hadStandaloneDraft = !next.text.isEmpty || !next.pictures.isEmpty || !next.files.isEmpty
            var restoredText = ""
            var restoredPictures: [OutgoingImage] = []
            var restoredFiles: [OutgoingFile] = []
            for pending in unqueued {
                let piece = Self.merge(frozen: pending.text, followUp: pending.followUp.text)
                restoredText = Self.merge(frozen: restoredText, followUp: piece)
                restoredPictures.append(contentsOf: pending.pictures + pending.followUp.pictures)
                restoredFiles.append(contentsOf: pending.files + pending.followUp.files)
            }
            next.text = Self.merge(frozen: restoredText, followUp: next.text)
            next.pictures = restoredPictures + next.pictures
            next.files = restoredFiles + next.files
            if unqueued.count == 1 && !hadStandaloneDraft {
                next.createClientId = unqueued[0].createClientId
            } else {
                next.createClientId = nil
            }
        }

        next.pendingCreations = stillPendingHandoff
        _ = save(next)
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
                let seenIds = Set(screen.pendingCreations.map(\.requestId))
                merged.pendingCreations = loaded.pendingCreations.filter { !seenIds.contains($0.requestId) } + screen.pendingCreations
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

    // MARK: Helpers

    private struct OutboxClientIdEntry: Decodable {
        let clientId: String
    }

    /// Read-only scan of `outbox-*` files in `disk` looking for a message whose `clientId` matches
    /// `clientId` (case-insensitive). Never modifies or sets aside any outbox file.
    private static func findOutboxConversation(containingClientId clientId: String, in disk: DiskStore) -> String? {
        let target = clientId.lowercased()
        guard !target.isEmpty,
              let names = try? FileManager.default.contentsOfDirectory(atPath: disk.directory.path)
        else { return nil }
        let decoder = JSONDecoder()
        for name in names {
            guard case .outbox(let cid) = LocalKeys.Unsent(fileName: name),
                  let data = disk.read(key: name),
                  let entries = try? decoder.decode([OutboxClientIdEntry].self, from: data)
            else { continue }
            if entries.contains(where: { $0.clientId.lowercased() == target }) {
                return cid
            }
        }
        return nil
    }

    /// Persists `followUp` directly into `conversationId`'s composer files (`draft-pending-*`, `pictures-*`,
    /// `files-*`), deduplicating against anything already on disk and never touching `outbox-*`.
    /// Returns `true` ONLY when every non-empty part of `followUp` is confirmed written on disk.
    public static func persistFollowUpToDisk(
        _ followUp: NewConversationDraft.EditorContent,
        conversationId: String,
        in disk: DiskStore
    ) -> Bool {
        if followUp.isEmpty { return true }
        let decoder = JSONDecoder()

        if !followUp.pictures.isEmpty {
            let key = LocalKeys.pictures(conversationId)
            var current: [OutgoingImage] = []
            if let data = disk.read(key: key) {
                guard let decoded = try? decoder.decode([OutgoingImage].self, from: data) else { return false }
                current = decoded
            } else if disk.presence(key: key) != .absent {
                return false
            }
            let additions = followUp.pictures.filter { !current.contains($0) }
            if !additions.isEmpty {
                guard disk.write(current + additions, key: key) else { return false }
            }
        }

        if !followUp.files.isEmpty {
            let key = LocalKeys.files(conversationId)
            var current: [OutgoingFile] = []
            if let data = disk.read(key: key) {
                guard let decoded = try? decoder.decode([OutgoingFile].self, from: data) else { return false }
                current = decoded
            } else if disk.presence(key: key) != .absent {
                return false
            }
            let additions = followUp.files.filter { !current.contains($0) }
            if !additions.isEmpty {
                guard disk.write(current + additions, key: key) else { return false }
            }
        }

        if !followUp.text.isEmpty {
            let key = LocalKeys.pendingDraft(conversationId)
            var current: PendingDraft?
            if let data = disk.read(key: key) {
                guard let decoded = try? decoder.decode(PendingDraft.self, from: data) else { return false }
                current = decoded
            } else if disk.presence(key: key) != .absent {
                return false
            }
            if let existing = current {
                if existing.text != followUp.text && !existing.text.contains(followUp.text) {
                    let joined = PendingDraft.joining(existing.text, followUp.text) ?? (existing.text + "\n\n" + followUp.text)
                    let updated = PendingDraft(text: joined, revision: existing.revision, savedText: existing.savedText, quote: existing.quote)
                    guard disk.write(updated, key: key) else { return false }
                }
            } else {
                let fresh = PendingDraft(text: followUp.text, revision: 0)
                guard disk.write(fresh, key: key) else { return false }
            }
        }

        return true
    }

    private static func merge(frozen: String, followUp: String) -> String {
        let a = frozen.trimmingCharacters(in: .whitespacesAndNewlines)
        let b = followUp.trimmingCharacters(in: .whitespacesAndNewlines)
        if a.isEmpty { return b }
        if b.isEmpty { return a }
        return a + "\n\n" + b
    }
}
