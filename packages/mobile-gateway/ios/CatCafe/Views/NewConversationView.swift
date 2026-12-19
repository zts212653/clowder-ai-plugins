import CatCafeKit
import SwiftUI

/// v6 Screen 4: New Conversation — empty chat screen backed by per-pairing disk persistence
/// (`AppModel.newConversationCopies`), live host new-thread routing preview, shared composer
/// (`+` attachment menu and `@` cat picker), session-scoped editing & creation ownership so
/// departed screens and delayed media callbacks never clobber another draft, isolated recovery
/// for failed/interrupted creations, and durable destination-first handoff with monotonic receipts.
struct NewConversationView: View {
    @Environment(AppModel.self) private var app

    @State private var sessionId = UUID().uuidString.lowercased()
    @State private var originFolder: URL?
    @State private var text = ""
    @State private var pictures: [ComposerPicture] = []
    @State private var files: [ComposerFile] = []
    @State private var isOnScreen = false
    @State private var completedAndLeaving = false
    @State private var preparingMedia = false
    @State private var errorToast: String?
    @State private var routing: ConversationStore.RoutingLine?
    @State private var routedText: String?
    @State private var routedPreferredCats: [String]?
    @State private var routingTask: Task<Void, Never>?
    @FocusState private var composerFocused: Bool

    private var isCreating: Bool {
        app.isCreatingNewConversation(for: sessionId)
    }

    private var defaultCat: CatRef? {
        if let cat = app.home?.generalConversation?.cat { return cat }
        if let lead = app.mentionCats.first(where: \.isLead) ?? app.mentionCats.first {
            return CatRef(id: lead.id, name: lead.name, model: lead.model, avatarUrl: lead.avatarUrl)
        }
        return nil
    }

    /// Preferred cats bound to the new thread when the owner does not explicitly `@` another cat:
    /// the current 「总」 conversation's cat when one is tagged, else empty (host default).
    private var preferredCats: [String] {
        if let catId = app.home?.generalConversation?.cat?.id { return [catId] }
        return []
    }

    private var hasContent: Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !pictures.isEmpty || !files.isEmpty
    }

    private var emptyCaption: String {
        if let cat = defaultCat {
            if let breed = app.mentionCats.first(where: { $0.id == cat.id })?.breedName, !breed.isEmpty {
                return "不 @ 谁，就交给「总」那只\(breed)。"
            }
            return "不 @ 谁，就交给「总」的\(cat.name)。"
        }
        return "不 @ 谁，就交给「总」那只布偶猫。"
    }

    var body: some View {
        VStack(spacing: 0) {
            OfflineBar()
            if !app.newConversationSavedDrafts.isEmpty {
                savedDraftsStrip
            }
            Spacer(minLength: 0)
            VStack(spacing: 12) {
                CatAvatarOrBlank(cat: defaultCat, size: 46)
                Text(emptyCaption)
                    .font(.system(size: 15))
                    .foregroundStyle(Palette.muted)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 28)
            }
            .padding(.top, 56)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .contentShape(Rectangle())
            .onTapGesture { composerFocused = false }
        }
        .background(Palette.surface1.ignoresSafeArea())
        .safeAreaInset(edge: .bottom, spacing: 0) {
            // Freeze the current draft session & pairing folder by value so an in-flight photo/camera
            // prepare routes back to the originating draft even if `sessionId` rotates via 「载入」.
            let capturedSessionId = sessionId
            let capturedFolder = originFolder ?? app.disk.directory
            ComposerBar(
                text: Binding(
                    get: { text },
                    set: { newValue in
                        guard isOnScreen else { return }
                        text = newValue
                        persistCurrentDraft()
                    }
                ),
                placeholder: "说点什么，或打 @ 选猫…",
                offline: app.connection.isOffline,
                busy: isCreating,
                busyText: "正在新建对话…",
                focused: $composerFocused,
                routing: routing,
                pictures: pictures,
                files: files,
                mentionCats: app.mentionCats,
                inThreadCatIds: [],
                includeThreadGroup: false,
                onPick: { picture in
                    handlePickedPicture(picture, forSession: capturedSessionId, originFolder: capturedFolder)
                },
                onRemovePicture: { id in
                    guard isOnScreen else { return }
                    pictures.removeAll { $0.id == id }
                    persistCurrentDraft()
                    refreshRouting(after: .zero)
                },
                onPickFile: { file in
                    guard isOnScreen else { return }
                    guard file.data.count <= ComposerFile.maxBytes else {
                        errorToast = "单个文件不能超过 10 MB"
                        return
                    }
                    guard files.count < ComposerFile.maxCount else {
                        errorToast = "一条最多附 \(ComposerFile.maxCount) 个文件"
                        return
                    }
                    guard pictures.count + files.count < ComposerFile.maxTotalAttachments else {
                        errorToast = "一条最多附 \(ComposerFile.maxTotalAttachments) 个图片或文件"
                        return
                    }
                    let nextFiles = files.map(\.file) + [file]
                    guard !SendLimits.exceedsRequestBodyLimit(
                        text: text,
                        images: pictures.map(\.image),
                        files: nextFiles
                    ) else {
                        errorToast = "这条附件总大小超过单次发送上限（60 MB），先去掉部分附件再添加"
                        return
                    }
                    files.append(ComposerFile(file: file))
                    persistCurrentDraft()
                    refreshRouting(after: .zero)
                },
                onRemoveFile: { id in
                    guard isOnScreen else { return }
                    files.removeAll { $0.id == id }
                    persistCurrentDraft()
                    refreshRouting(after: .zero)
                },
                onNotice: { errorToast = $0 },
                onPreparingChanged: { preparingMedia = $0 }
            ) {
                Task { await createAndSend() }
            }
            .background(ComposerBackdrop())
        }
        .navigationTitle("新对话")
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(Palette.surface1, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .toast($errorToast)
        .onAppear {
            guard case .paired = app.phase else { return }
            if originFolder == nil { originFolder = app.disk.directory }
            guard let folder = originFolder else { return }
            isOnScreen = true
            app.claimNewConversationEditor(sessionId: sessionId, originFolder: folder)
            syncFromStore()
            composerFocused = true
            if app.mentionCats.isEmpty { Task { await app.refreshCats() } }
            refreshRouting(after: .zero)
        }
        .onDisappear {
            isOnScreen = false
            routingTask?.cancel()
            guard let folder = originFolder else { return }
            if !completedAndLeaving {
                persistCurrentDraft()
            }
            app.detachNewConversationEditor(sessionId: sessionId, originFolder: folder)
        }
        .onChange(of: text) { _, _ in refreshRouting() }
        .onChange(of: preferredCats) { _, _ in refreshRouting(after: .zero) }
        .onChange(of: app.connection) { _, state in
            if !state.isOffline { refreshRouting(after: .zero) }
        }
        .onChange(of: app.newConversationVersion) { _, _ in
            if isOnScreen { syncFromStore() }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("newConversationView")
    }

    private var savedDraftsStrip: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(app.newConversationSavedDrafts) { item in
                HStack(spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(item.reason ?? "未发出的新对话")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(Palette.warningText)
                        Text(savedDraftPreview(item))
                            .font(.system(size: 13))
                            .foregroundStyle(Palette.ink)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    if !isCreating {
                        Button("载入") {
                            guard !preparingMedia, let folder = originFolder else { return }
                            if let nextSession = app.loadNewConversationSavedDraft(
                                id: item.id,
                                fromSession: sessionId,
                                originFolder: folder
                            ) {
                                sessionId = nextSession
                                syncFromStore()
                                refreshRouting(after: .zero)
                            } else if app.newConversationSavedDrafts.contains(where: { $0.id == item.id }) {
                                errorToast = "手机存储写不进去，这次没能载入暂存草稿。空出一些空间后再试"
                            }
                        }
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(preparingMedia ? Palette.muted : Palette.primaryActive)
                        .buttonStyle(.plain)
                        .disabled(preparingMedia)
                        .accessibilityIdentifier("loadSavedNewDraft")
                    }
                    Button {
                        guard let folder = originFolder else { return }
                        if !app.discardNewConversationSavedDraft(id: item.id, originFolder: folder) {
                            errorToast = "手机存储写不进去，暂时没能删除这条暂存草稿。空出一些空间后再试"
                        }
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(Palette.muted)
                            .frame(width: 24, height: 24)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("删除暂存草稿")
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(Palette.warningSoft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Palette.warningBorder))
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("savedNewDraftsStrip")
    }

    private func savedDraftPreview(_ item: NewConversationDraft.SavedDraft) -> String {
        var parts: [String] = []
        let trimmed = item.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { parts.append(trimmed) }
        if !item.pictures.isEmpty { parts.append("\(item.pictures.count) 张图") }
        if !item.files.isEmpty { parts.append(item.files.map(\.name).joined(separator: "、")) }
        return parts.joined(separator: " · ")
    }

    private func handlePickedPicture(
        _ picture: ComposerPicture,
        forSession pickSessionId: String,
        originFolder pickFolder: URL
    ) {
        let landedInSelf = app.attachNewConversationPicture(
            picture,
            fromSession: pickSessionId,
            originFolder: pickFolder
        )
        if landedInSelf && isOnScreen && pickSessionId == sessionId {
            syncFromStore()
            refreshRouting(after: .zero)
        }
    }

    private func syncFromStore() {
        let content = app.newConversationEditorContent(for: sessionId)
        if text != content.text { text = content.text }
        if pictures.map(\.image) != content.pictures {
            pictures = content.pictures.compactMap(ComposerPicture.init(sending:))
        }
        if files.map(\.file) != content.files {
            files = content.files.map { ComposerFile(file: $0) }
        }
    }

    private func persistCurrentDraft() {
        guard let folder = originFolder else { return }
        let saved = app.saveNewConversationEditor(
            sessionId: sessionId,
            originFolder: folder,
            text: text,
            pictures: pictures.map(\.image),
            files: files.map(\.file)
        )
        if !saved {
            errorToast = "手机存储写不进去：没发出去的内容暂时只在屏幕上，先别关 App"
        }
    }

    private func refreshRouting(after delay: Duration = .milliseconds(300)) {
        routingTask?.cancel()
        let currentText = text
        let currentPref = preferredCats
        guard hasContent, !app.connection.isOffline, let client = app.client else {
            routing = nil
            routedText = nil
            routedPreferredCats = nil
            return
        }
        if routedText != currentText || routedPreferredCats != currentPref {
            routing = .checking
            routedText = nil
            routedPreferredCats = nil
        }
        routingTask = Task {
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled else { return }
            let preview = try? await client.newConversationRoutingPreview(text: currentText, preferredCats: currentPref)
            guard !Task.isCancelled, app.isCurrent(client),
                  text == currentText, preferredCats == currentPref
            else { return }
            routing = preview.map { .ready($0) } ?? .unknown
            routedText = currentText
            routedPreferredCats = currentPref
        }
    }

    private func createAndSend() async {
        guard !isCreating, !preparingMedia, let folder = originFolder, let startedClient = app.client else { return }
        let submitSessionId = sessionId
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let outgoingImages = pictures.map(\.image)
        let outgoingFiles = files.map(\.file)
        guard !trimmed.isEmpty || !outgoingImages.isEmpty || !outgoingFiles.isEmpty else { return }
        guard pictures.count <= ComposerPicture.maxCount,
              files.count <= ComposerFile.maxCount,
              pictures.count + files.count <= ComposerFile.maxTotalAttachments
        else { return }

        let currentPref = preferredCats
        let routingMatches = routedText == text && routedPreferredCats == currentPref
        var readyPreview: RoutingPreview?
        var expectTo: [String]?
        if case .ready(let preview)? = routing, routingMatches {
            readyPreview = preview
            if !preview.targets.isEmpty {
                expectTo = preview.targets.map(\.catId)
            }
        }
        let submission = NewConversationSubmission.resolve(
            text: trimmed,
            routing: readyPreview,
            routingMatchesInput: routingMatches,
            defaultPreferredCats: currentPref,
            mentionCats: app.mentionCats
        )

        // Exact wire-encoder pre-enqueue check covering both initial and retry payloads;
        // keeps everything editable if oversized.
        guard !SendLimits.exactEncodedRequestExceedsLimit(
            text: trimmed,
            images: outgoingImages,
            files: outgoingFiles,
            expectTo: expectTo
        ) else {
            errorToast = "这条附件总大小超过单次发送上限（60 MB），先去掉部分附件再发"
            return
        }

        // Persist latest editor state first, then freeze batch 1 into a session-owned `PendingCreation`
        // and clear the active editor so follow-up edits typed on THIS screen bind to this creation alone.
        persistCurrentDraft()
        guard let pending = app.beginNewConversationCreation(
            editorSessionId: submitSessionId,
            originFolder: folder,
            preferredCats: submission.preferredCats,
            expectTo: expectTo
        ) else {
            errorToast = "手机存储写不进去，这条没发出去。空出一些空间后再发"
            return
        }
        text = ""
        pictures = []
        files = []
        routing = nil
        routedText = nil
        routedPreferredCats = nil

        do {
            let created = try await startedClient.createConversation(
                clientId: pending.createClientId,
                preferredCats: pending.preferredCats
            )
            // Guard against pairing switch while POST /v1/conversations was on the wire.
            guard app.isCurrent(startedClient) else { return }

            // Flush any final keystroke from this screen BEFORE detaching and handing off.
            if isOnScreen { persistCurrentDraft() }

            app.seed(created)
            let store = app.store(for: created.id)
            store.seedNewConversation(cat: submission.optimisticCat, defaultRecipients: submission.defaultRecipients)
            let sent = store.send(
                pending.text,
                images: pending.pictures,
                files: pending.files,
                expectTo: pending.expectTo,
                clientId: pending.firstMessageClientId
            )
            guard sent else {
                let msg = store.toast ?? "手机存储写不进去，这条没发出去"
                store.toast = nil
                _ = app.restoreFailedNewConversationCreation(requestId: pending.requestId, reason: msg)
                if isOnScreen {
                    syncFromStore()
                    errorToast = msg
                } else {
                    app.toast = msg
                }
                return
            }

            // Record completed target for this editor session so delayed media callbacks land in the new thread.
            app.recordNewConversationSessionTarget(sessionId: submitSessionId, conversationId: created.id)

            // Durable checkpoint 1: batch 1 is confirmed in destination outbox; capture latest follow-up.
            let checkpoint = app.markNewConversationFirstMessageEnqueued(
                requestId: pending.requestId,
                conversationId: created.id
            ) ?? pending

            // Durable handoff: persist follow-up in destination FIRST, record immutable adoption receipt,
            // and consume source ONLY after destination confirms every composer part is safely on disk.
            let adoptedOK = store.adoptDraft(
                text: checkpoint.followUp.text,
                pictures: checkpoint.followUp.pictures,
                files: checkpoint.followUp.files
            )
            if adoptedOK {
                _ = app.markNewConversationFollowUpAdopted(requestId: pending.requestId)
                _ = app.finishNewConversationCreation(requestId: pending.requestId)
            } else {
                store.toast = "手机存储写不进去：追写的内容已暂留在新对话草稿里，空出空间后会自动补存"
            }

            // Only update local editor and navigate if THIS originating view is still on screen.
            if isOnScreen {
                syncFromStore()
                if app.path.last == .newConversation {
                    completedAndLeaving = true
                    app.path.removeLast()
                    app.path.append(.conversation(id: created.id, focusMessageId: nil))
                }
            }
        } catch {
            guard app.isCurrent(startedClient) else { return }
            app.handle(error)
            guard app.isCurrent(startedClient) else { return }
            if isOnScreen { persistCurrentDraft() }
            let message = "没能建起新对话：\(AppModel.describe(error))"
            _ = app.restoreFailedNewConversationCreation(requestId: pending.requestId, reason: message)
            if isOnScreen {
                syncFromStore()
                refreshRouting(after: .zero)
                errorToast = message
            } else {
                app.toast = message
            }
        }
    }
}
