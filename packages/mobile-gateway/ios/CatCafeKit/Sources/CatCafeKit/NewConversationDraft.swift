import Foundation

/// Tiny metadata-only index of active `pendingCreations` (request IDs, first-message client IDs,
/// optional destination conversation IDs, and boolean follow-up presence flags — NEVER draft text or
/// attachment bytes). Kept on disk ONLY while `pendingCreations` is non-empty so ordinary chats
/// never read or decode a potentially multi-megabyte `new-conversation-draft` while typing.
public struct HandoffIndex: Codable, Equatable, Sendable {
    public struct Entry: Codable, Equatable, Sendable {
        public var requestId: String
        public var firstMessageClientId: String
        public var conversationId: String?
        public var hasFollowUpText: Bool
        public var hasFollowUpFiles: Bool
        public var hasFollowUpPictures: Bool

        public init(
            requestId: String,
            firstMessageClientId: String,
            conversationId: String? = nil,
            hasFollowUpText: Bool = false,
            hasFollowUpFiles: Bool = false,
            hasFollowUpPictures: Bool = false
        ) {
            self.requestId = requestId
            self.firstMessageClientId = firstMessageClientId.lowercased()
            self.conversationId = conversationId
            self.hasFollowUpText = hasFollowUpText
            self.hasFollowUpFiles = hasFollowUpFiles
            self.hasFollowUpPictures = hasFollowUpPictures
        }
    }

    public var entries: [Entry]

    public init(entries: [Entry] = []) {
        self.entries = entries
    }

    /// Fast `lstat`-only check (0 bytes read). Returns `false` whenever 0 creations are pending.
    public static func exists(in disk: DiskStore) -> Bool {
        disk.presence(key: LocalKeys.handoffIndex) == .present
    }

    public static func load(in disk: DiskStore) -> HandoffIndex {
        guard exists(in: disk) else { return HandoffIndex() }
        return disk.read(HandoffIndex.self, key: LocalKeys.handoffIndex) ?? HandoffIndex()
    }

    @discardableResult
    public static func write(from pendingCreations: [NewConversationDraft.PendingCreation], in disk: DiskStore) -> Bool {
        guard !pendingCreations.isEmpty else {
            prune(in: disk)
            return true
        }
        let entries = pendingCreations.map { pending in
            Entry(
                requestId: pending.requestId,
                firstMessageClientId: pending.firstMessageClientId,
                conversationId: pending.createdConversationId,
                hasFollowUpText: !pending.followUp.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                hasFollowUpFiles: !pending.followUp.files.isEmpty,
                hasFollowUpPictures: !pending.followUp.pictures.isEmpty
            )
        }
        return disk.write(HandoffIndex(entries: entries), key: LocalKeys.handoffIndex)
    }

    public static func prune(in disk: DiskStore) {
        if disk.presence(key: LocalKeys.handoffIndex) != .absent {
            _ = disk.remove(key: LocalKeys.handoffIndex)
        }
    }
}

/// Minimal monotonic handoff completion receipts stored separately from `new-conversation-draft`
/// and mutable `outbox-*` / `draft-pending-*` / `files-*` / `pictures-*` files.
/// Stores ONLY matching creation/message IDs for active `pendingCreations` — NEVER arbitrary
/// draft text or attachment histories from unrelated conversations, and performs 0 reads of
/// `new-conversation-draft` whenever no creation handoff targets the edited conversation.
public struct HandoffReceipts: Codable, Equatable, Sendable {
    /// Stable lowercase `firstMessageClientId` -> destination `conversationId` once enqueued or confirmed.
    public var enqueuedClientIds: [String: String]
    /// Creation `requestId`s whose follow-up draft was explicitly confirmed adopted into destination.
    public var adoptedRequestIds: Set<String>
    /// Creation `requestId`s whose adopted follow-up text was subsequently edited or cleared in destination.
    public var retiredDraftRequestIds: Set<String>
    /// Creation `requestId`s whose adopted follow-up files were subsequently removed in destination.
    public var retiredFilesRequestIds: Set<String>
    /// Creation `requestId`s whose adopted follow-up pictures were subsequently removed in destination.
    public var retiredPicturesRequestIds: Set<String>

    public init(
        enqueuedClientIds: [String: String] = [:],
        adoptedRequestIds: Set<String> = [],
        retiredDraftRequestIds: Set<String> = [],
        retiredFilesRequestIds: Set<String> = [],
        retiredPicturesRequestIds: Set<String> = []
    ) {
        self.enqueuedClientIds = enqueuedClientIds
        self.adoptedRequestIds = adoptedRequestIds
        self.retiredDraftRequestIds = retiredDraftRequestIds
        self.retiredFilesRequestIds = retiredFilesRequestIds
        self.retiredPicturesRequestIds = retiredPicturesRequestIds
    }

    public static func load(in disk: DiskStore) -> HandoffReceipts {
        guard disk.presence(key: LocalKeys.handoffReceipts) == .present else { return HandoffReceipts() }
        return disk.read(HandoffReceipts.self, key: LocalKeys.handoffReceipts) ?? HandoffReceipts()
    }

    /// Lightweight filter using ONLY `HandoffIndex` + `HandoffReceipts` (0 bytes read from `new-conversation-draft`).
    private static func candidateRequestIds(
        targeting conversationId: String,
        in disk: DiskStore,
        receipts: HandoffReceipts,
        where predicate: (HandoffIndex.Entry) -> Bool
    ) -> Set<String> {
        let index = HandoffIndex.load(in: disk)
        guard !index.entries.isEmpty else { return [] }
        var matched = Set<String>()
        for entry in index.entries where predicate(entry) {
            guard !receipts.adoptedRequestIds.contains(entry.requestId) else { continue }
            let targetsChat = entry.conversationId == conversationId
                || receipts.enqueuedClientIds[entry.firstMessageClientId] == conversationId
            if targetsChat { matched.insert(entry.requestId) }
        }
        return matched
    }

    /// Reads `new-conversation-draft` ONLY for already-matched active handoff request IDs.
    private static func loadPendingCreations(matching requestIds: Set<String>, in disk: DiskStore) -> [NewConversationDraft.PendingCreation] {
        guard !requestIds.isEmpty,
              disk.presence(key: LocalKeys.newConversationDraft) == .present,
              let draft = disk.read(NewConversationDraft.self, key: LocalKeys.newConversationDraft)
        else { return [] }
        return draft.pendingCreations.filter { requestIds.contains($0.requestId) }
    }

    /// Records `enqueuedClientIds` directly (used by `NewConversationCopies.markFirstMessageEnqueued`).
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

    /// Scoped hook for `UnsentCopies.saveOutbox`: checks ONLY lightweight `HandoffIndex` (never reads
    /// `new-conversation-draft`) and writes ONLY clientIds matching an active `PendingCreation`.
    public static func recordMatchingOutboxClientIds(_ clientIds: [String], conversationId: String, in disk: DiskStore) {
        guard HandoffIndex.exists(in: disk) else { return }
        let index = HandoffIndex.load(in: disk)
        guard !index.entries.isEmpty else { return }
        let pendingIds = Set(index.entries.map(\.firstMessageClientId))
        let matched = clientIds.map { $0.lowercased() }.filter { pendingIds.contains($0) }
        guard !matched.isEmpty else { return }
        _ = recordEnqueuedClientIds(matched, conversationId: conversationId, in: disk)
    }

    @discardableResult
    public static func recordFollowUpAdopted(requestId: String, in disk: DiskStore) -> Bool {
        guard !requestId.isEmpty else { return true }
        var receipts = load(in: disk)
        guard receipts.adoptedRequestIds.insert(requestId).inserted else { return true }
        return disk.write(receipts, key: LocalKeys.handoffReceipts)
    }

    /// Scoped hook for `UnsentCopies.saveDraft`: fast-paths via `HandoffIndex` (0 bytes read from
    /// `new-conversation-draft` when 0 creations are pending or when editing any unrelated conversation).
    public static func recordMatchingRetiredDraft(_ previousText: String, conversationId: String, in disk: DiskStore) {
        guard HandoffIndex.exists(in: disk) else { return }
        let trimmedPrev = previousText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedPrev.isEmpty else { return }
        var receipts = load(in: disk)
        let alreadyRetired = receipts.retiredDraftRequestIds
        let candidates = candidateRequestIds(targeting: conversationId, in: disk, receipts: receipts) {
            $0.hasFollowUpText && !alreadyRetired.contains($0.requestId)
        }
        guard !candidates.isEmpty else { return }
        let matched = loadPendingCreations(matching: candidates, in: disk).filter { pending in
            let follow = pending.followUp.text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !follow.isEmpty else { return false }
            return previousText == pending.followUp.text || trimmedPrev == follow || previousText.contains(follow)
        }
        guard !matched.isEmpty else { return }
        var changed = false
        for pending in matched {
            if receipts.retiredDraftRequestIds.insert(pending.requestId).inserted { changed = true }
        }
        guard changed else { return }
        _ = disk.write(receipts, key: LocalKeys.handoffReceipts)
    }

    /// Scoped hook for `UnsentCopies.saveFiles`: fast-paths via `HandoffIndex` (0 bytes read from
    /// `new-conversation-draft` for unrelated chats or when 0 creations are pending).
    public static func recordMatchingRetiredFiles(_ removed: [OutgoingFile], conversationId: String, in disk: DiskStore) {
        guard !removed.isEmpty, HandoffIndex.exists(in: disk) else { return }
        var receipts = load(in: disk)
        let alreadyRetired = receipts.retiredFilesRequestIds
        let candidates = candidateRequestIds(targeting: conversationId, in: disk, receipts: receipts) {
            $0.hasFollowUpFiles && !alreadyRetired.contains($0.requestId)
        }
        guard !candidates.isEmpty else { return }
        let matched = loadPendingCreations(matching: candidates, in: disk).filter { pending in
            !pending.followUp.files.isEmpty && pending.followUp.files.contains(where: { removed.contains($0) })
        }
        guard !matched.isEmpty else { return }
        var changed = false
        for pending in matched {
            if receipts.retiredFilesRequestIds.insert(pending.requestId).inserted { changed = true }
        }
        guard changed else { return }
        _ = disk.write(receipts, key: LocalKeys.handoffReceipts)
    }

    /// Scoped hook for `UnsentCopies.savePictures`: fast-paths via `HandoffIndex` (0 bytes read from
    /// `new-conversation-draft` for unrelated chats or when 0 creations are pending).
    public static func recordMatchingRetiredPictures(_ removed: [OutgoingImage], conversationId: String, in disk: DiskStore) {
        guard !removed.isEmpty, HandoffIndex.exists(in: disk) else { return }
        var receipts = load(in: disk)
        let alreadyRetired = receipts.retiredPicturesRequestIds
        let candidates = candidateRequestIds(targeting: conversationId, in: disk, receipts: receipts) {
            $0.hasFollowUpPictures && !alreadyRetired.contains($0.requestId)
        }
        guard !candidates.isEmpty else { return }
        let matched = loadPendingCreations(matching: candidates, in: disk).filter { pending in
            !pending.followUp.pictures.isEmpty && pending.followUp.pictures.contains(where: { removed.contains($0) })
        }
        guard !matched.isEmpty else { return }
        var changed = false
        for pending in matched {
            if receipts.retiredPicturesRequestIds.insert(pending.requestId).inserted { changed = true }
        }
        guard changed else { return }
        _ = disk.write(receipts, key: LocalKeys.handoffReceipts)
    }

    /// Removes the receipt file once `new-conversation-draft` no longer holds any `pendingCreations`.
    public static func prune(in disk: DiskStore) {
        if disk.presence(key: LocalKeys.handoffReceipts) != .absent {
            _ = disk.remove(key: LocalKeys.handoffReceipts)
        }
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
        public var requestId: String
        public var createClientId: String
        public var firstMessageClientId: String
        public var editorSessionId: String?
        public var originSessionId: String?
        public var text: String
        public var pictures: [OutgoingImage]
        public var files: [OutgoingFile]
        public var preferredCats: [String]
        public var expectTo: [String]?
        public var followUp: EditorContent
        public var createdConversationId: String?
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
    public var createClientId: String?
    public var firstMessageClientId: String?
    public var pendingCreations: [PendingCreation]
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
/// - Standalone draft editing ownership is strictly bound to an explicitly claimed `activeEditorSessionId`
///   so departed views (including post-unpair `onDisappear`) can NEVER auto-claim or overwrite another store.
/// - Loading a `SavedDraft` rotates the active session token so any still-preparing photo for the outgoing
///   draft lands strictly on that parked `SavedDraft`, never into the newly loaded draft.
/// - Handoff completion is verified against minimal ID-only `HandoffReceipts` (0 bytes when no handoff is pending).
public struct NewConversationCopies: Sendable {
    private let disk: DiskStore
    public private(set) var saved: NewConversationDraft?
    public private(set) var screen: NewConversationDraft = NewConversationDraft()
    public private(set) var unreadable = true
    public private(set) var failing = false
    public private(set) var setAside = false
    /// Session currently mounted on screen for the standalone New Conversation composer.
    public private(set) var activeEditorSessionId: String?
    /// Most recent session that owned the standalone composer.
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

    /// Explicitly claims ownership of the standalone New Conversation composer when a screen appears.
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
    /// or the explicitly claimed standalone composer (`activeEditorSessionId == sessionId`).
    /// Never auto-claims an unclaimed store (prevents post-unpair `onDisappear` from writing into `unpaired`).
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
        guard activeEditorSessionId == sessionId else {
            return true
        }
        next.text = text
        next.pictures = pictures
        next.files = files
        return save(next)
    }

    /// Appends a single prepared picture for `sessionId` without overwriting any text or files from view state:
    /// - If `sessionId` owns an in-flight creation, appends to that creation's `followUp.pictures`.
    /// - If `sessionId` is still the active standalone editor (or departed with no successor session since),
    ///   appends to standalone `screen.pictures`.
    /// - If another session or rotated draft took over (e.g. via `loadSavedDraft` or reopening New Conversation),
    ///   attaches to the matching parked `SavedDraft` (`originSessionId == sessionId`) or creates one, leaving
    ///   the current standalone composer 100% untouched.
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
            || (activeEditorSessionId == nil && lastEditorSessionId == sessionId)
        if ownsStandalone {
            if !next.pictures.contains(picture) {
                next.pictures.append(picture)
            }
            _ = save(next)
            return activeEditorSessionId == sessionId
        }
        // 3. Another session or draft took over (e.g. reopened view or loadSavedDraft rotated session):
        // attach back to the matching parked SavedDraft or create one — NEVER touch the active draft.
        _ = parkPicture(picture, originSessionId: sessionId, reason: "之前选的图片已准备好")
        return false
    }

    /// Parks a delayed picture directly into an isolated `SavedDraft` (matching `originSessionId` if present)
    /// without ever modifying the standalone draft.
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

    // MARK: Saved Drafts Management (Isolated Recovery + Session Rotation)

    /// Loads an isolated `SavedDraft` into the standalone composer, parking any current outgoing composer
    /// content under `fromSession` (`originSessionId: fromSession`) and rotating ownership to `newSessionId`.
    /// Returns the new active session token on success (or `nil` if rejected/failed) so any delayed media pick
    /// started under `fromSession` routes back to the parked outgoing draft instead of the newly loaded draft!
    @discardableResult
    public mutating func loadSavedDraft(
        id: String,
        fromSession currentSessionId: String,
        toSession newSessionId: String = UUID().uuidString.lowercased()
    ) -> String? {
        guard !hasActiveCreation(for: currentSessionId),
              activeEditorSessionId == currentSessionId,
              let index = screen.savedDrafts.firstIndex(where: { $0.id == id })
        else { return nil }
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
                originSessionId: currentSessionId
            ))
        }
        next.text = picked.text
        next.pictures = picked.pictures
        next.files = picked.files
        next.createClientId = picked.createClientId
        next.firstMessageClientId = picked.firstMessageClientId
        let before = (screen, failing)
        guard save(next) else {
            (screen, failing) = before
            return nil
        }
        activeEditorSessionId = newSessionId
        lastEditorSessionId = newSessionId
        return newSessionId
    }

    @discardableResult
    public mutating func discardSavedDraft(id: String) -> Bool {
        guard let index = screen.savedDrafts.firstIndex(where: { $0.id == id }) else { return true }
        var next = screen
        next.savedDrafts.remove(at: index)
        let before = (screen, failing)
        guard save(next) else {
            (screen, failing) = before
            return false
        }
        return true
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

    /// Records an immutable ID-only receipt confirming that `requestId`'s follow-up was persisted into destination.
    @discardableResult
    public mutating func markFollowUpAdopted(requestId: String) -> Bool {
        HandoffReceipts.recordFollowUpAdopted(requestId: requestId, in: disk)
    }

    /// Removes a completed creation from `pendingCreations` and persists the updated draft (or deletes the file
    /// when nothing else remains). Prunes `HandoffReceipts` once no pending creations remain.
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
    ///   `firstMessageClientId`).
    /// - Otherwise parks this creation + its own follow-up as an isolated `SavedDraft`, leaving the active draft clean.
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
        let savedOK = save(next)
        if savedOK && screen.pendingCreations.isEmpty {
            HandoffReceipts.prune(in: disk)
        }
        return savedOK
    }

    // MARK: Persistence & Recovery

    @discardableResult
    public mutating func save(_ draft: NewConversationDraft) -> Bool {
        let normalized: NewConversationDraft? = draft.isEmpty ? nil : draft
        let hasPending = !draft.pendingCreations.isEmpty
        screen = draft
        guard !unreadable else {
            failing = normalized != nil
            return !failing
        }
        guard normalized != saved || (hasPending && !HandoffIndex.exists(in: disk)) else {
            if !hasPending {
                HandoffIndex.prune(in: disk)
            }
            failing = false
            return true
        }
        if hasPending {
            guard HandoffIndex.write(from: draft.pendingCreations, in: disk) else {
                failing = true
                return false
            }
        }
        let key = LocalKeys.newConversationDraft
        let written = normalized.map { disk.write($0, key: key) } ?? disk.remove(key: key)
        if written {
            saved = normalized
            if !hasPending {
                HandoffIndex.prune(in: disk)
                HandoffReceipts.prune(in: disk)
            }
        }
        failing = !written
        return written
    }

    /// Retries any pending destination handoffs and source draft saves/deletions. Returns `allSaved`.
    @discardableResult
    public mutating func retry() -> Bool {
        _ = reconcilePendingHandoffs()
        if failing { _ = save(screen) }
        if !failing && screen.pendingCreations.isEmpty {
            HandoffIndex.prune(in: disk)
            HandoffReceipts.prune(in: disk)
        }
        return allSaved
    }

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
            let filtered = Self.filterRetiredFollowUp(pending.followUp, requestId: pending.requestId, receipts: receipts)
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

    private mutating func reconcileOnLaunch() {
        guard !screen.pendingCreations.isEmpty else {
            if !unreadable && !failing {
                HandoffIndex.prune(in: disk)
                HandoffReceipts.prune(in: disk)
            }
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
                let filtered = Self.filterRetiredFollowUp(pending.followUp, requestId: pending.requestId, receipts: receipts)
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
        requestId: String,
        receipts: HandoffReceipts
    ) -> NewConversationDraft.EditorContent {
        NewConversationDraft.EditorContent(
            text: receipts.retiredDraftRequestIds.contains(requestId) ? "" : followUp.text,
            pictures: receipts.retiredPicturesRequestIds.contains(requestId) ? [] : followUp.pictures,
            files: receipts.retiredFilesRequestIds.contains(requestId) ? [] : followUp.files
        )
    }

    private struct OutboxClientIdEntry: Decodable {
        let clientId: String
    }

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
