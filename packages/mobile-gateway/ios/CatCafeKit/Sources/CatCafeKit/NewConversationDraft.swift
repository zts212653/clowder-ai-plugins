import CryptoKit
import Foundation

/// Immutable / monotonic handoff completion receipts stored separately from `new-conversation-draft`
/// and mutable `outbox-*` / `draft-pending-*` / `files-*` / `pictures-*` files.
/// Ensures recovery after disk-write or cleanup failures never resurrects or re-sends already-confirmed
/// first messages and never resurrects follow-up drafts/attachments the owner already edited or removed.
public struct HandoffReceipts: Codable, Equatable, Sendable {
    /// Stable lowercase `firstMessageClientId` -> destination `conversationId` once enqueued or confirmed.
    public var enqueuedClientIds: [String: String]
    /// Creation `requestId`s whose follow-up draft was explicitly confirmed adopted into destination.
    public var adoptedRequestIds: Set<String>
    /// Draft texts previously saved on disk in `conversationId` that were later edited or cleared.
    public var retiredDrafts: [String: Set<String>]
    /// Content fingerprints of files previously saved on disk in `conversationId` that were later removed.
    public var retiredFiles: [String: Set<String>]
    /// Content fingerprints of pictures previously saved on disk in `conversationId` that were later removed.
    public var retiredPictures: [String: Set<String>]

    public init(
        enqueuedClientIds: [String: String] = [:],
        adoptedRequestIds: Set<String> = [],
        retiredDrafts: [String: Set<String>] = [:],
        retiredFiles: [String: Set<String>] = [:],
        retiredPictures: [String: Set<String>] = [:]
    ) {
        self.enqueuedClientIds = enqueuedClientIds
        self.adoptedRequestIds = adoptedRequestIds
        self.retiredDrafts = retiredDrafts
        self.retiredFiles = retiredFiles
        self.retiredPictures = retiredPictures
    }

    public static func load(in disk: DiskStore) -> HandoffReceipts {
        disk.read(HandoffReceipts.self, key: LocalKeys.handoffReceipts) ?? HandoffReceipts()
    }

    @discardableResult
    public static func recordEnqueuedClientIds(_ clientIds: [String], conversationId: String, in disk: DiskStore) -> Bool {
        let normalized = clientIds.map { $0.lowercased() }.filter { !$0.isEmpty }
        guard !normalized.isEmpty else { return true }
        var receipts = load(in: disk)
        var changed = false
        for cid in normalized where receipts.enqueuedClientIds[cid] != conversationId {
            receipts.enqueuedClientIds[cid] = conversationId
            changed = true
        }
        guard changed else { return true }
        return disk.write(receipts, key: LocalKeys.handoffReceipts)
    }

    @discardableResult
    public static func recordFollowUpAdopted(requestId: String, in disk: DiskStore) -> Bool {
        guard !requestId.isEmpty else { return true }
        var receipts = load(in: disk)
        guard receipts.adoptedRequestIds.insert(requestId).inserted else { return true }
        return disk.write(receipts, key: LocalKeys.handoffReceipts)
    }

    @discardableResult
    public static func recordRetiredDraft(_ text: String, conversationId: String, in disk: DiskStore) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return true }
        var receipts = load(in: disk)
        var set = receipts.retiredDrafts[conversationId] ?? []
        let a = set.insert(text).inserted
        let b = set.insert(trimmed).inserted
        guard a || b else { return true }
        receipts.retiredDrafts[conversationId] = set
        return disk.write(receipts, key: LocalKeys.handoffReceipts)
    }

    @discardableResult
    public static func recordRetiredFiles(_ files: [OutgoingFile], conversationId: String, in disk: DiskStore) -> Bool {
        guard !files.isEmpty else { return true }
        var receipts = load(in: disk)
        var set = receipts.retiredFiles[conversationId] ?? []
        var changed = false
        for f in files {
            if set.insert(fileFingerprint(f)).inserted { changed = true }
        }
        guard changed else { return true }
        receipts.retiredFiles[conversationId] = set
        return disk.write(receipts, key: LocalKeys.handoffReceipts)
    }

    @discardableResult
    public static func recordRetiredPictures(_ pictures: [OutgoingImage], conversationId: String, in disk: DiskStore) -> Bool {
        guard !pictures.isEmpty else { return true }
        var receipts = load(in: disk)
        var set = receipts.retiredPictures[conversationId] ?? []
        var changed = false
        for p in pictures {
            if set.insert(pictureFingerprint(p)).inserted { changed = true }
        }
        guard changed else { return true }
        receipts.retiredPictures[conversationId] = set
        return disk.write(receipts, key: LocalKeys.handoffReceipts)
    }

    /// Removes the receipt file once `new-conversation-draft` no longer holds any `pendingCreations`.
    public static func prune(in disk: DiskStore) {
        _ = disk.remove(key: LocalKeys.handoffReceipts)
    }

    public static func fileFingerprint(_ file: OutgoingFile) -> String {
        let digest = SHA256.hash(data: file.data).map { String(format: "%02x", $0) }.joined()
        return "\(file.name)|\(file.type ?? "")|\(file.data.count)|\(digest)"
    }

    public static func pictureFingerprint(_ picture: OutgoingImage) -> String {
        let digest = SHA256.hash(data: picture.data).map { String(format: "%02x", $0) }.joined()
        return "\(picture.type)|\(picture.data.count)|\(digest)"
    }
}

/// Persisted draft state for the New Conversation flow, scoped per pairing folder so offline edits,
/// attachments, recovered/failed independent drafts, and in-flight thread creations survive app termination,
/// multi-view navigation, delayed media callbacks, and partial handoff disk failures without ever losing
/// content or merging unrelated conversations into one send.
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

    /// An independent unsent New Conversation draft parked aside from the active composer (e.g., a background
    /// creation that failed after the owner moved to a new draft, multiple creations interrupted on restart,
    /// or a delayed photo from a departed editor session). Preserves its own recipient intent and idempotency IDs
    /// so unrelated conversations are never concatenated into one message.
    public struct SavedDraft: Codable, Equatable, Identifiable, Sendable {
        public var id: String
        public var createClientId: String?
        public var firstMessageClientId: String?
        public var text: String
        public var pictures: [OutgoingImage]
        public var files: [OutgoingFile]
        public var preferredCats: [String]
        public var expectTo: [String]?
        public var reason: String?
        public var originSessionId: String?

        public init(
            id: String = UUID().uuidString.lowercased(),
            createClientId: String? = nil,
            firstMessageClientId: String? = nil,
            text: String = "",
            pictures: [OutgoingImage] = [],
            files: [OutgoingFile] = [],
            preferredCats: [String] = [],
            expectTo: [String]? = nil,
            reason: String? = nil,
            originSessionId: String? = nil
        ) {
            self.id = id
            self.createClientId = createClientId
            self.firstMessageClientId = firstMessageClientId
            self.text = text
            self.pictures = pictures
            self.files = files
            self.preferredCats = preferredCats
            self.expectTo = expectTo
            self.reason = reason
            self.originSessionId = originSessionId
        }

        public var isEmpty: Bool {
            text.isEmpty && pictures.isEmpty && files.isEmpty
        }
    }

    /// One in-flight (or handing-off) New Conversation creation request.
    /// Scoped by its own `requestId`, `createClientId`, `firstMessageClientId`, and originating
    /// session identifiers so a reopened New Conversation screen has independent draft state and
    /// late responses never steal or collide with another screen's edits.
    public struct PendingCreation: Codable, Equatable, Sendable {
        /// Unique identifier for this creation attempt.
        public var requestId: String
        /// Idempotency key sent to `POST /v1/conversations`.
        public var createClientId: String
        /// Stable lowercase clientId for the first message enqueued into the created conversation.
        public var firstMessageClientId: String
        /// Editor session currently attached to this creation (`nil` once the screen disappears or after restart).
        public var editorSessionId: String?
        /// Immutable originating editor session id so delayed media callbacks still find this creation.
        public var originSessionId: String?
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
            originSessionId: String? = nil,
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
            self.originSessionId = originSessionId ?? editorSessionId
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
    /// Reused across retries of the standalone draft when restored from a single failed/interrupted creation.
    public var firstMessageClientId: String?
    /// Active creations in flight or waiting for durable destination handoff.
    public var pendingCreations: [PendingCreation]
    /// Isolated failed / interrupted / delayed-media drafts that must never be merged into an unrelated editor.
    public var savedDrafts: [SavedDraft]

    public init(
        text: String = "",
        pictures: [OutgoingImage] = [],
        files: [OutgoingFile] = [],
        createClientId: String? = nil,
        firstMessageClientId: String? = nil,
        pendingCreations: [PendingCreation] = [],
        savedDrafts: [SavedDraft] = []
    ) {
        self.text = text
        self.pictures = pictures
        self.files = files
        self.createClientId = createClientId
        self.firstMessageClientId = firstMessageClientId
        self.pendingCreations = pendingCreations
        self.savedDrafts = savedDrafts
    }

    private enum CodingKeys: String, CodingKey {
        case text, pictures, files, createClientId, firstMessageClientId, pendingCreations, savedDrafts, inFlight
    }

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
        firstMessageClientId = try container.decodeIfPresent(String.self, forKey: .firstMessageClientId)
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
        savedDrafts = try container.decodeIfPresent([SavedDraft].self, forKey: .savedDrafts) ?? []
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(text, forKey: .text)
        try container.encode(pictures, forKey: .pictures)
        try container.encode(files, forKey: .files)
        try container.encodeIfPresent(createClientId, forKey: .createClientId)
        try container.encodeIfPresent(firstMessageClientId, forKey: .firstMessageClientId)
        try container.encode(pendingCreations, forKey: .pendingCreations)
        try container.encode(savedDrafts, forKey: .savedDrafts)
    }

    public var isEmpty: Bool {
        text.isEmpty && pictures.isEmpty && files.isEmpty
            && createClientId == nil && firstMessageClientId == nil
            && pendingCreations.isEmpty && savedDrafts.isEmpty
    }

    /// All unsent content suitable for read-only display in an earlier pairing's folder:
    /// excludes batch 1 of creations already enqueued into a conversation outbox, while including
    /// all isolated `savedDrafts`.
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
        for saved in savedDrafts {
            let t = saved.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !t.isEmpty { texts.append(t) }
            pics.append(contentsOf: saved.pictures)
            allFiles.append(contentsOf: saved.files)
        }
        let own = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !own.isEmpty { texts.append(own) }
        pics.append(contentsOf: pictures)
        allFiles.append(contentsOf: files)
        return EditorContent(text: texts.joined(separator: "\n\n"), pictures: pics, files: allFiles)
    }
}

/// Disk-backed persistence for `NewConversationDraft` following the same no-loss rules as `UnsentCopies`:
/// - Standalone draft editing ownership is bound to the active editor session (`activeEditorSessionId`), so
///   delayed callbacks from departed views never overwrite another screen's draft.
/// - Unrelated failed/interrupted creations are parked in `savedDrafts` with their own `createClientId`,
///   `firstMessageClientId`, and recipient intent rather than concatenated into another draft.
/// - Handoff completion is verified against `HandoffReceipts` (independent of mutable outbox/draft files)
///   so confirmed first messages never reappear and owner-cleared destination drafts are never resurrected.
public struct NewConversationCopies: Sendable {
    private let disk: DiskStore
    public private(set) var saved: NewConversationDraft?
    public private(set) var screen: NewConversationDraft = NewConversationDraft()
    public private(set) var unreadable = true
    public private(set) var failing = false
    public private(set) var setAside = false
    /// Session currently mounted on screen for the standalone New Conversation composer.
    public private(set) var activeEditorSessionId: String?
    /// Most recent session that owned the standalone composer (lets a delayed photo return to the draft
    /// when nobody else has opened New Conversation since, while isolating it if a new session opened).
    private var lastEditorSessionId: String?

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
    public var savedDrafts: [NewConversationDraft.SavedDraft] { screen.savedDrafts }

    // MARK: Session-Scoped Editor Ownership

    /// Claims ownership of the standalone New Conversation composer when a screen appears.
    public mutating func claimEditor(sessionId: String) {
        activeEditorSessionId = sessionId
        lastEditorSessionId = sessionId
    }

    /// Whether `sessionId` currently owns an in-flight creation request.
    public func hasActiveCreation(for sessionId: String) -> Bool {
        screen.pendingCreations.contains { $0.editorSessionId == sessionId }
    }

    /// Returns the editable draft visible to `sessionId`:
    /// - If `sessionId` owns an in-flight creation, returns that creation's follow-up draft.
    /// - Otherwise returns the standalone New Conversation draft.
    public func editorContent(for sessionId: String) -> NewConversationDraft.EditorContent {
        if let pending = screen.pendingCreations.first(where: { $0.editorSessionId == sessionId }) {
            return pending.followUp
        }
        return NewConversationDraft.EditorContent(text: screen.text, pictures: screen.pictures, files: screen.files)
    }

    /// Persists editor mutations for `sessionId` ONLY when `sessionId` owns either an active creation
    /// or the standalone composer. Rejects stale writes from departed views so they can never clobber a new view.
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
            return save(next)
        }
        // Only the active session (or first session when none is claimed yet) may write the standalone draft.
        if let active = activeEditorSessionId, active != sessionId {
            return true
        }
        if activeEditorSessionId == nil, let last = lastEditorSessionId, last != sessionId {
            // A freshly opened session implicitly claims ownership if it writes before calling `claimEditor`.
            activeEditorSessionId = sessionId
            lastEditorSessionId = sessionId
        } else if activeEditorSessionId == nil {
            activeEditorSessionId = sessionId
            lastEditorSessionId = sessionId
        }
        next.text = text
        next.pictures = pictures
        next.files = files
        return save(next)
    }

    /// Appends a single prepared picture for `sessionId` without overwriting any text or files from view state:
    /// - If `sessionId` still owns an active creation (or its departed creation is still in flight), appends to
    ///   that creation's `followUp.pictures`.
    /// - If `sessionId` is still the active standalone editor (or no other session opened after it departed),
    ///   appends to standalone `screen.pictures`.
    /// - If another session has since opened the standalone editor, parks the picture in an isolated `SavedDraft`
    ///   tagged with `originSessionId` so the new editor's text/files/pictures are completely untouched and the
    ///   picture is still durably recoverable.
    /// Returns `true` when the picture landed in `sessionId`'s live composer (`false` when parked in background).
    @discardableResult
    public mutating func attachPicture(_ picture: OutgoingImage, fromSession sessionId: String) -> Bool {
        var next = screen
        // 1. Bound to an active or in-flight creation originating from this session.
        if let index = next.pendingCreations.firstIndex(where: {
            ($0.editorSessionId == sessionId || $0.originSessionId == sessionId) && !$0.firstMessageEnqueued
        }) {
            if !next.pendingCreations[index].followUp.pictures.contains(picture) {
                next.pendingCreations[index].followUp.pictures.append(picture)
            }
            _ = save(next)
            return next.pendingCreations[index].editorSessionId == sessionId
        }
        // 2. Currently active standalone editor, or departed with no successor session yet.
        let ownsStandalone = activeEditorSessionId == sessionId
            || (activeEditorSessionId == nil && (lastEditorSessionId == nil || lastEditorSessionId == sessionId))
        if ownsStandalone {
            if !next.pictures.contains(picture) {
                next.pictures.append(picture)
            }
            _ = save(next)
            return activeEditorSessionId == sessionId
        }
        // 3. Another session took over the standalone editor: never clobber it; park in an isolated SavedDraft.
        _ = parkPicture(picture, originSessionId: sessionId, reason: "之前选的图片已准备好")
        return false
    }

    /// Parks a delayed picture directly into an isolated `SavedDraft` (e.g. when the pairing changed while
    /// the photo was preparing) without ever modifying the standalone draft.
    @discardableResult
    public mutating func parkPicture(
        _ picture: OutgoingImage,
        originSessionId: String,
        reason: String = "之前选的图片已准备好"
    ) -> Bool {
        var next = screen
        if let savedIndex = next.savedDrafts.firstIndex(where: { $0.originSessionId == originSessionId }) {
            if !next.savedDrafts[savedIndex].pictures.contains(picture) {
                next.savedDrafts[savedIndex].pictures.append(picture)
            }
        } else {
            next.savedDrafts.append(NewConversationDraft.SavedDraft(
                pictures: [picture],
                reason: reason,
                originSessionId: originSessionId
            ))
        }
        return save(next)
    }

    /// Detaches an editor session when its screen disappears: releases standalone ownership and detaches any
    /// active creation's `editorSessionId` while preserving its `originSessionId` and `followUp`.
    public mutating func detachEditor(sessionId: String) {
        if activeEditorSessionId == sessionId {
            activeEditorSessionId = nil
        }
        guard let index = screen.pendingCreations.firstIndex(where: { $0.editorSessionId == sessionId }) else { return }
        var next = screen
        next.pendingCreations[index].editorSessionId = nil
        _ = save(next)
    }

    // MARK: Saved Drafts Management (Isolated Recovery Without Merging)

    /// Loads an isolated `SavedDraft` into the standalone composer for `sessionId`.
    /// If the standalone composer currently holds unsent content, parks it as its own `SavedDraft` first
    /// so nothing is lost and two drafts are never concatenated.
    @discardableResult
    public mutating func loadSavedDraft(id: String, forSession sessionId: String) -> Bool {
        guard !hasActiveCreation(for: sessionId),
              let index = screen.savedDrafts.firstIndex(where: { $0.id == id })
        else { return false }
        var next = screen
        let picked = next.savedDrafts.remove(at: index)
        let currentTrimmed = next.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !currentTrimmed.isEmpty || !next.pictures.isEmpty || !next.files.isEmpty {
            next.savedDrafts.append(NewConversationDraft.SavedDraft(
                createClientId: next.createClientId,
                firstMessageClientId: next.firstMessageClientId,
                text: next.text,
                pictures: next.pictures,
                files: next.files,
                reason: "暂存的草稿",
                originSessionId: sessionId
            ))
        }
        next.text = picked.text
        next.pictures = picked.pictures
        next.files = picked.files
        next.createClientId = picked.createClientId
        next.firstMessageClientId = picked.firstMessageClientId
        activeEditorSessionId = sessionId
        lastEditorSessionId = sessionId
        return save(next)
    }

    @discardableResult
    public mutating func discardSavedDraft(id: String) -> Bool {
        guard let index = screen.savedDrafts.firstIndex(where: { $0.id == id }) else { return true }
        var next = screen
        next.savedDrafts.remove(at: index)
        return save(next)
    }

    // MARK: Creation & Durable Handoff

    /// Atomically freezes the standalone draft for `editorSessionId` into a new `PendingCreation` with its own
    /// `requestId`, `createClientId`, and `firstMessageClientId`, and clears the standalone draft (including
    /// its idempotency keys) so a subsequent reopened New Conversation screen gets an independent draft and IDs.
    public mutating func beginCreation(
        editorSessionId: String,
        preferredCats: [String],
        expectTo: [String]?
    ) -> NewConversationDraft.PendingCreation? {
        guard !hasActiveCreation(for: editorSessionId) else { return nil }
        if let active = activeEditorSessionId, active != editorSessionId { return nil }
        let trimmed = screen.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !screen.pictures.isEmpty || !screen.files.isEmpty else { return nil }

        let createClientId = screen.createClientId ?? UUID().uuidString.lowercased()
        let firstMessageClientId = screen.firstMessageClientId ?? UUID().uuidString.lowercased()
        let pending = NewConversationDraft.PendingCreation(
            requestId: UUID().uuidString.lowercased(),
            createClientId: createClientId,
            firstMessageClientId: firstMessageClientId,
            editorSessionId: editorSessionId,
            originSessionId: editorSessionId,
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
        next.firstMessageClientId = nil
        next.pendingCreations.append(pending)
        guard save(next) else {
            (screen, failing) = before
            return nil
        }
        activeEditorSessionId = editorSessionId
        lastEditorSessionId = editorSessionId
        return pending
    }

    /// Records the durable handoff checkpoint (in both `HandoffReceipts` and `new-conversation-draft`) once
    /// batch 1 (`firstMessageClientId`) is confirmed written into `conversationId`'s outbox on disk.
    /// Returns the latest `PendingCreation` (including any follow-up typed on the originating editor session).
    @discardableResult
    public mutating func markFirstMessageEnqueued(
        requestId: String,
        conversationId: String
    ) -> NewConversationDraft.PendingCreation? {
        guard let index = screen.pendingCreations.firstIndex(where: { $0.requestId == requestId }) else { return nil }
        var next = screen
        let clientId = next.pendingCreations[index].firstMessageClientId
        _ = HandoffReceipts.recordEnqueuedClientIds([clientId], conversationId: conversationId, in: disk)
        next.pendingCreations[index].createdConversationId = conversationId
        next.pendingCreations[index].firstMessageEnqueued = true
        next.pendingCreations[index].editorSessionId = nil
        let updated = next.pendingCreations[index]
        _ = save(next)
        return updated
    }

    /// Records an immutable receipt confirming that `requestId`'s follow-up edits were durably persisted into
    /// the destination conversation's composer files, independent of later owner edits/deletions or cleanup failure.
    @discardableResult
    public mutating func markFollowUpAdopted(requestId: String) -> Bool {
        HandoffReceipts.recordFollowUpAdopted(requestId: requestId, in: disk)
    }

    /// Removes a completed creation from `pendingCreations` and persists the updated draft (or deletes the file
    /// when nothing else remains). Must ONLY be called after destination persistence succeeded.
    @discardableResult
    public mutating func finishCreation(requestId: String) -> Bool {
        guard let index = screen.pendingCreations.firstIndex(where: { $0.requestId == requestId }) else { return true }
        var next = screen
        next.pendingCreations.remove(at: index)
        let savedOK = save(next)
        if savedOK && screen.pendingCreations.isEmpty {
            HandoffReceipts.prune(in: disk)
        }
        return savedOK
    }

    /// Handles a creation that failed before batch 1 reached destination outbox:
    /// - If this creation was still attached to the active editor AND the standalone composer is empty, restores
    ///   ONLY this creation + its own follow-up directly into the composer (preserving `createClientId` &
    ///   `firstMessageClientId` for idempotent retry).
    /// - Otherwise (the owner left the page or started another draft B), NEVER merges into the active composer:
    ///   parks this creation + its own follow-up as an isolated `SavedDraft` preserving its own recipient intent
    ///   and IDs so draft B remains 100% clean.
    @discardableResult
    public mutating func restoreFailedCreation(requestId: String, reason: String? = nil) -> Bool {
        guard let index = screen.pendingCreations.firstIndex(where: { $0.requestId == requestId }) else { return true }
        var next = screen
        let failed = next.pendingCreations.remove(at: index)
        let ownCombinedText = Self.merge(frozen: failed.text, followUp: failed.followUp.text)
        let ownPictures = failed.pictures + failed.followUp.pictures
        let ownFiles = failed.files + failed.followUp.files

        let standaloneEmpty = next.text.isEmpty && next.pictures.isEmpty && next.files.isEmpty
        let sameActiveScreen = failed.editorSessionId != nil && failed.editorSessionId == activeEditorSessionId

        if sameActiveScreen && standaloneEmpty {
            next.text = ownCombinedText
            next.pictures = ownPictures
            next.files = ownFiles
            next.createClientId = failed.createClientId
            next.firstMessageClientId = failed.firstMessageClientId
        } else {
            next.savedDrafts.append(NewConversationDraft.SavedDraft(
                id: failed.requestId,
                createClientId: failed.createClientId,
                firstMessageClientId: failed.firstMessageClientId,
                text: ownCombinedText,
                pictures: ownPictures,
                files: ownFiles,
                preferredCats: failed.preferredCats,
                expectTo: failed.expectTo,
                reason: reason ?? "上次建线未完成",
                originSessionId: failed.originSessionId
            ))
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

    /// Retries any pending destination handoffs and source draft saves/deletions. Returns `allSaved`.
    @discardableResult
    public mutating func retry() -> Bool {
        _ = reconcilePendingHandoffs()
        if failing { _ = save(screen) }
        if !failing && screen.pendingCreations.isEmpty {
            HandoffReceipts.prune(in: disk)
        }
        return allSaved
    }

    /// Completes any creation whose batch 1 was already enqueued (`firstMessageEnqueued == true`) by persisting
    /// any not-yet-adopted follow-up edits to destination disk, consulting `HandoffReceipts` so owner-edited or
    /// owner-cleared follow-ups are never resurrected.
    @discardableResult
    public mutating func reconcilePendingHandoffs() -> Bool {
        guard !screen.pendingCreations.isEmpty else { return true }
        let receipts = HandoffReceipts.load(in: disk)
        var next = screen
        var changed = false
        var allCompleted = true
        var remaining: [NewConversationDraft.PendingCreation] = []
        for var pending in next.pendingCreations {
            guard pending.firstMessageEnqueued, let targetCid = pending.createdConversationId else {
                remaining.append(pending)
                continue
            }
            if receipts.adoptedRequestIds.contains(pending.requestId) {
                changed = true
                continue
            }
            let filtered = Self.filterRetiredFollowUp(pending.followUp, conversationId: targetCid, receipts: receipts)
            if filtered.isEmpty || Self.persistFollowUpToDisk(filtered, conversationId: targetCid, in: disk) {
                _ = HandoffReceipts.recordFollowUpAdopted(requestId: pending.requestId, in: disk)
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
        if !failing && screen.pendingCreations.isEmpty {
            HandoffReceipts.prune(in: disk)
        }
        return allCompleted
    }

    /// Reconciles `pendingCreations` found on disk at app launch:
    /// 1. Uses `firstMessageEnqueued` checkpoint, `HandoffReceipts.enqueuedClientIds`, OR read-only `outbox-*` scan
    ///    to detect any creation whose batch 1 already reached destination outbox (even if subsequently acked and
    ///    removed from `outbox-*`!) — NEVER restoring or re-sending batch 1!
    /// 2. For already-enqueued creations, consults `HandoffReceipts.adoptedRequestIds` and `retiredDrafts`/`retiredFiles`/
    ///    `retiredPictures` so follow-ups that were already adopted and later edited/cleared by the owner are NEVER
    ///    resurrected, while genuinely unpersisted follow-ups (e.g., destination write failure) are cleanly completed.
    /// 3. For creations interrupted before reaching any outbox:
    ///    - If there is exactly ONE and standalone draft + `savedDrafts` are empty, restores it into the standalone
    ///      composer preserving its `createClientId` and `firstMessageClientId`.
    ///    - If there are MULTIPLE (or standalone draft already holds another conversation), parks EACH as its own
    ///      isolated `SavedDraft` preserving its own IDs, text, files, and recipient intent — NEVER concatenating
    ///      two unrelated conversations into one send.
    private mutating func reconcileOnLaunch() {
        guard !screen.pendingCreations.isEmpty else {
            if !unreadable && !failing { HandoffReceipts.prune(in: disk) }
            return
        }
        let receipts = HandoffReceipts.load(in: disk)
        var next = screen
        let existingCreations = next.pendingCreations
        next.pendingCreations = []

        var unqueued: [NewConversationDraft.PendingCreation] = []
        var stillPendingHandoff: [NewConversationDraft.PendingCreation] = []

        for var pending in existingCreations {
            pending.editorSessionId = nil
            let targetCid: String? = if pending.firstMessageEnqueued, let cid = pending.createdConversationId {
                cid
            } else if let cid = receipts.enqueuedClientIds[pending.firstMessageClientId.lowercased()] {
                cid
            } else {
                Self.findOutboxConversation(containingClientId: pending.firstMessageClientId, in: disk)
            }

            if let targetCid {
                if receipts.adoptedRequestIds.contains(pending.requestId) {
                    continue
                }
                let filtered = Self.filterRetiredFollowUp(pending.followUp, conversationId: targetCid, receipts: receipts)
                if filtered.isEmpty || Self.persistFollowUpToDisk(filtered, conversationId: targetCid, in: disk) {
                    _ = HandoffReceipts.recordFollowUpAdopted(requestId: pending.requestId, in: disk)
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
            let standaloneEmpty = next.text.isEmpty && next.pictures.isEmpty && next.files.isEmpty
            if unqueued.count == 1 && standaloneEmpty && next.savedDrafts.isEmpty {
                let only = unqueued[0]
                next.text = Self.merge(frozen: only.text, followUp: only.followUp.text)
                next.pictures = only.pictures + only.followUp.pictures
                next.files = only.files + only.followUp.files
                next.createClientId = only.createClientId
                next.firstMessageClientId = only.firstMessageClientId
            } else {
                for pending in unqueued {
                    let combinedText = Self.merge(frozen: pending.text, followUp: pending.followUp.text)
                    next.savedDrafts.append(NewConversationDraft.SavedDraft(
                        id: pending.requestId,
                        createClientId: pending.createClientId,
                        firstMessageClientId: pending.firstMessageClientId,
                        text: combinedText,
                        pictures: pending.pictures + pending.followUp.pictures,
                        files: pending.files + pending.followUp.files,
                        preferredCats: pending.preferredCats,
                        expectTo: pending.expectTo,
                        reason: "上次未完成新建",
                        originSessionId: pending.originSessionId
                    ))
                }
            }
        }

        next.pendingCreations = stillPendingHandoff
        let savedOK = save(next)
        if savedOK && screen.pendingCreations.isEmpty {
            HandoffReceipts.prune(in: disk)
        }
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
                let loadedHasOwn = !loaded.text.isEmpty || !loaded.pictures.isEmpty || !loaded.files.isEmpty
                let screenHasOwn = !screen.text.isEmpty || !screen.pictures.isEmpty || !screen.files.isEmpty
                if loadedHasOwn && !screenHasOwn {
                    merged.text = loaded.text
                    merged.pictures = loaded.pictures
                    merged.files = loaded.files
                    merged.createClientId = loaded.createClientId
                    merged.firstMessageClientId = loaded.firstMessageClientId
                } else if loadedHasOwn && screenHasOwn && (loaded.text != screen.text || loaded.pictures != screen.pictures || loaded.files != screen.files) {
                    // Preserve unread disk draft as its own isolated SavedDraft rather than concatenating.
                    merged.savedDrafts.append(NewConversationDraft.SavedDraft(
                        createClientId: loaded.createClientId,
                        firstMessageClientId: loaded.firstMessageClientId,
                        text: loaded.text,
                        pictures: loaded.pictures,
                        files: loaded.files,
                        reason: "手机上原有的新对话草稿"
                    ))
                }
                let seenPending = Set(screen.pendingCreations.map(\.requestId))
                merged.pendingCreations = loaded.pendingCreations.filter { !seenPending.contains($0.requestId) } + screen.pendingCreations
                let seenSaved = Set(merged.savedDrafts.map(\.id))
                merged.savedDrafts = loaded.savedDrafts.filter { !seenSaved.contains($0.id) } + merged.savedDrafts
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

    private static func filterRetiredFollowUp(
        _ followUp: NewConversationDraft.EditorContent,
        conversationId: String,
        receipts: HandoffReceipts
    ) -> NewConversationDraft.EditorContent {
        let retiredTexts = receipts.retiredDrafts[conversationId] ?? []
        let retiredFileSet = receipts.retiredFiles[conversationId] ?? []
        let retiredPicSet = receipts.retiredPictures[conversationId] ?? []

        let trimmed = followUp.text.trimmingCharacters(in: .whitespacesAndNewlines)
        let keptText = (retiredTexts.contains(followUp.text) || (!trimmed.isEmpty && retiredTexts.contains(trimmed)))
            ? ""
            : followUp.text
        let keptFiles = followUp.files.filter { !retiredFileSet.contains(HandoffReceipts.fileFingerprint($0)) }
        let keptPictures = followUp.pictures.filter { !retiredPicSet.contains(HandoffReceipts.pictureFingerprint($0)) }
        return NewConversationDraft.EditorContent(text: keptText, pictures: keptPictures, files: keptFiles)
    }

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
