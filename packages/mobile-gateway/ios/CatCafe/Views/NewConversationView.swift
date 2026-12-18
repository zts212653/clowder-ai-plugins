import CatCafeKit
import SwiftUI

/// v6 Screen 4: New Conversation — empty chat screen with auto-focused keyboard, shared composer
/// (`+` attachment menu and `@` cat picker), creating the thread on first send and transitioning smoothly.
struct NewConversationView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss

    @State private var text = ""
    @State private var pictures: [ComposerPicture] = []
    @State private var files: [ComposerFile] = []
    @State private var createClientId = UUID().uuidString.lowercased()
    @State private var creating = false
    @State private var errorToast: String?
    @FocusState private var composerFocused: Bool

    private var defaultCat: CatRef? {
        if let cat = app.home?.generalConversation?.cat { return cat }
        if let lead = app.mentionCats.first(where: \.isLead) ?? app.mentionCats.first {
            return CatRef(id: lead.id, name: lead.name, model: lead.model, avatarUrl: lead.avatarUrl)
        }
        return nil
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
                text: $text,
                placeholder: "说点什么，或打 @ 选猫…",
                offline: app.connection.isOffline || creating,
                focused: $composerFocused,
                pictures: pictures,
                files: files,
                mentionCats: app.mentionCats,
                inThreadCatIds: [],
                includeThreadGroup: false,
                onPick: { pictures.append($0) },
                onRemovePicture: { id in pictures.removeAll { $0.id == id } },
                onPickFile: { file in
                    guard file.data.count <= ComposerFile.maxBytes else {
                        errorToast = "单个文件不能超过 10 MB"
                        return
                    }
                    guard pictures.count + files.count < ComposerFile.maxTotalAttachments else {
                        errorToast = "一条最多附 \(ComposerFile.maxTotalAttachments) 个图片或文件"
                        return
                    }
                    files.append(ComposerFile(file: file))
                },
                onRemoveFile: { id in files.removeAll { $0.id == id } },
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
            composerFocused = true
            if app.mentionCats.isEmpty { Task { await app.refreshCats() } }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("newConversationView")
    }

    private func createAndSend() async {
        guard !creating, let client = app.client else { return }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !pictures.isEmpty || !files.isEmpty else { return }
        creating = true
        defer { creating = false }
        do {
            let created = try await client.createConversation(clientId: createClientId)
            app.seed(created)
            let store = app.store(for: created.id)
            let sent = store.send(trimmed, images: pictures.map(\.image), files: files.map(\.file))
            guard sent else {
                errorToast = store.toast ?? "手机存储写不进去，这条没发出去"
                store.toast = nil
                return
            }
            text = ""
            pictures = []
            files = []
            // Replace `.newConversation` on top of the stack with the live conversation so Back skips the empty page.
            if app.path.last == .newConversation {
                app.path.removeLast()
            }
            app.path.append(.conversation(id: created.id, focusMessageId: nil))
        } catch {
            app.handle(error)
            errorToast = "没能建起新对话：\(AppModel.describe(error))"
        }
    }
}
