import CatCafeKit
import SwiftUI

/// v6 Screen 4: New Conversation — empty chat screen backed by per-pairing disk persistence
/// (`AppModel.newConversationCopies`), live host new-thread routing preview, shared composer
/// (`+` attachment menu and `@` cat picker), freezing the first send while keeping any follow-up
/// edits typed during creation and handing them off to the newly created conversation.
struct NewConversationView: View {
    @Environment(AppModel.self) private var app

    @State private var text = ""
    @State private var pictures: [ComposerPicture] = []
    @State private var files: [ComposerFile] = []
    @State private var creating = false
    @State private var isOnScreen = false
    @State private var errorToast: String?
    @State private var routing: ConversationStore.RoutingLine?
    @State private var routedText: String?
    @State private var routedPreferredCats: [String]?
    @State private var routingTask: Task<Void, Never>?
    @FocusState private var composerFocused: Bool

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
            ComposerBar(
                text: Binding(
                    get: { text },
                    set: { newValue in
                        text = newValue
                        persistCurrentDraft()
                    }
                ),
                placeholder: "说点什么，或打 @ 选猫…",
                offline: app.connection.isOffline,
                busy: creating,
                busyText: "正在新建对话…",
                focused: $composerFocused,
                routing: routing,
                pictures: pictures,
                files: files,
                mentionCats: app.mentionCats,
                inThreadCatIds: [],
                includeThreadGroup: false,
                onPick: { picture in
                    pictures.append(picture)
                    persistCurrentDraft()
                    refreshRouting(after: .zero)
                },
                onRemovePicture: { id in
                    pictures.removeAll { $0.id == id }
                    persistCurrentDraft()
                    refreshRouting(after: .zero)
                },
                onPickFile: { file in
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
                    let nextFileBytes = files.map(\.file.data.count) + [file.data.count]
                    guard !SendLimits.exceedsRequestBodyLimit(
                        text: text,
                        imageByteCounts: pictures.map(\.image.data.count),
                        fileByteCounts: nextFileBytes
                    ) else {
                        errorToast = "这条附件总大小超过单次发送上限（60 MB），先去掉部分附件再添加"
                        return
                    }
                    files.append(ComposerFile(file: file))
                    persistCurrentDraft()
                    refreshRouting(after: .zero)
                },
                onRemoveFile: { id in
                    files.removeAll { $0.id == id }
                    persistCurrentDraft()
                    refreshRouting(after: .zero)
                },
                onNotice: { errorToast = $0 }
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
            isOnScreen = true
            syncFromStore()
            composerFocused = true
            if app.mentionCats.isEmpty { Task { await app.refreshCats() } }
            refreshRouting(after: .zero)
        }
        .onDisappear {
            isOnScreen = false
            routingTask?.cancel()
            persistCurrentDraft()
        }
        .onChange(of: text) { _, _ in refreshRouting() }
        .onChange(of: preferredCats) { _, _ in refreshRouting(after: .zero) }
        .onChange(of: app.connection) { _, state in
            if !state.isOffline { refreshRouting(after: .zero) }
        }
        .onChange(of: app.newConversationVersion) { _, _ in
            if !creating { syncFromStore() }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("newConversationView")
    }

    private func syncFromStore() {
        let draft = app.newConversationCopies.screen
        if text != draft.text { text = draft.text }
        if pictures.map(\.image) != draft.pictures {
            pictures = draft.pictures.compactMap(ComposerPicture.init(sending:))
        }
        if files.map(\.file) != draft.files {
            files = draft.files.map { ComposerFile(file: $0) }
        }
    }

    private func persistCurrentDraft() {
        let saved = app.saveNewConversationDraft { draft in
            draft.text = text
            draft.pictures = pictures.map(\.image)
            draft.files = files.map(\.file)
        }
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
        guard !creating, let startedClient = app.client else { return }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let outgoingImages = pictures.map(\.image)
        let outgoingFiles = files.map(\.file)
        guard !trimmed.isEmpty || !outgoingImages.isEmpty || !outgoingFiles.isEmpty else { return }
        guard pictures.count <= ComposerPicture.maxCount,
              files.count <= ComposerFile.maxCount,
              pictures.count + files.count <= ComposerFile.maxTotalAttachments,
              !SendLimits.exceedsRequestBodyLimit(
                  text: trimmed,
                  imageByteCounts: outgoingImages.map(\.data.count),
                  fileByteCounts: outgoingFiles.map(\.data.count)
              )
        else { return }

        let currentPref = preferredCats
        var expectTo: [String]?
        if case .ready(let preview)? = routing,
           routedText == text,
           routedPreferredCats == currentPref,
           !preview.targets.isEmpty {
            expectTo = preview.targets.map(\.catId)
        }

        // Persist latest editor state first, then freeze batch 1 onto disk and clear active editor so
        // anything typed while POST /v1/conversations is in flight stays preserved as a follow-up draft.
        persistCurrentDraft()
        guard let frozen = app.freezeNewConversationSend(preferredCats: currentPref, expectTo: expectTo) else {
            errorToast = "手机存储写不进去，这条没发出去。空出一些空间后再发"
            return
        }
        text = ""
        pictures = []
        files = []
        routing = nil
        routedText = nil
        routedPreferredCats = nil
        creating = true
        defer { creating = false }

        do {
            let created = try await startedClient.createConversation(
                clientId: frozen.createClientId,
                preferredCats: frozen.preferredCats.isEmpty ? nil : frozen.preferredCats
            )
            // Guard against pairing switch while POST /v1/conversations was on the wire.
            guard app.isCurrent(startedClient) else { return }
            app.seed(created)
            let store = app.store(for: created.id)
            let sent = store.send(
                frozen.text,
                images: frozen.pictures,
                files: frozen.files,
                expectTo: frozen.expectTo
            )
            guard sent else {
                _ = app.restoreFailedNewConversationSend(frozen)
                syncFromStore()
                errorToast = store.toast ?? "手机存储写不进去，这条没发出去"
                store.toast = nil
                return
            }
            // Hand off any follow-up edits typed during creation to the newly created thread.
            if isOnScreen { persistCurrentDraft() }
            let followUp = app.consumeNewConversationAfterCreate()
            store.adoptDraft(text: followUp.text, pictures: followUp.pictures, files: followUp.files)
            text = ""
            pictures = []
            files = []
            // Only replace `.newConversation` if the owner is still on this screen (never hijack navigation).
            if isOnScreen, app.path.last == .newConversation {
                app.path.removeLast()
                app.path.append(.conversation(id: created.id, focusMessageId: nil))
            }
        } catch {
            guard app.isCurrent(startedClient) else { return }
            app.handle(error)
            guard app.isCurrent(startedClient) else { return }
            if isOnScreen { persistCurrentDraft() }
            _ = app.restoreFailedNewConversationSend(frozen)
            syncFromStore()
            refreshRouting(after: .zero)
            errorToast = "没能建起新对话：\(AppModel.describe(error))"
        }
    }
}
