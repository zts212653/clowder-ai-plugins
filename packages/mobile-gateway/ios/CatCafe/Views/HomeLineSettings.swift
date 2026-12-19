import CatCafeKit
import SwiftUI

@MainActor
enum HomeWords {
    static func activityTime(_ at: EpochMs, now: EpochMs, copy: TodoStore) -> String {
        guard at > 0 else { return "" }
        let minutes = max(0, (now - at) / 60_000)
        let prefix = "threadSignalsCopy.activity."
        if minutes == 0 { return copy.t(prefix + "now") }
        if minutes < 60 { return copy.t(prefix + "minutes", args: [.number(Double(minutes))]) }
        if minutes < 1_440 { return copy.t(prefix + "hours", args: [.number(Double(minutes / 60))]) }
        return copy.t(prefix + "days", args: [.number(Double(minutes / 1_440))])
    }
}

struct HomeRenameSheet: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var name: String
    @State private var saving = false
    @State private var failed = false
    let star: HomeStar

    init(star: HomeStar) {
        self.star = star
        _name = State(initialValue: star.name)
    }

    var body: some View {
        NavigationStack {
            Form {
                TextField(app.todo.t("homeConstellationCopy.renamePlaceholder"), text: $name)
                    .accessibilityLabel(app.todo.t("homeConstellationCopy.renameInputLabel"))
                    .accessibilityIdentifier("homeNameInput")
                    .submitLabel(.done)
                    .onSubmit { Task { await save() } }
                if failed {
                    Text(app.todo.t("homeConstellationCopy.renameFailedToast"))
                        .foregroundStyle(Palette.warningText)
                }
            }
            .navigationTitle(app.todo.t("homeConstellationCopy.renameAction"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(app.todo.t("homeConstellationCopy.renameCancel")) { dismiss() }
                        .disabled(saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(app.todo.t("homeConstellationCopy.renameSave")) { Task { await save() } }
                        .accessibilityIdentifier("saveHomeName")
                        .disabled(saving || name.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count > 200)
                }
            }
            .interactiveDismissDisabled(saving)
        }
        .presentationDetents([.medium])
    }

    private func save() async {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !saving, trimmed.utf16.count <= 200, let client = app.client else { return }
        if trimmed == star.name || (trimmed.isEmpty && star.homeFields?.nameSource != "home") {
            dismiss()
            return
        }
        saving = true
        failed = false
        defer { saving = false }
        do {
            try await client.setHomeName(star.id, name: trimmed.isEmpty ? nil : trimmed)
            guard app.isCurrent(client) else { return }
            await app.refreshHome()
            dismiss()
        } catch {
            guard app.isCurrent(client) else { return }
            app.handle(error)
            failed = true
        }
    }
}

struct HomeFaceSheet: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var saving = false
    @State private var failed = false
    @State private var catalog: [HostCatMetadata] = []
    let star: HomeStar
    let controls: HomeLineControls

    private var selected: String? { controls.faces?.primaryCats?[star.id] }

    var body: some View {
        NavigationStack {
            List {
                choice(app.todo.t("homeConstellationCopy.pickCatAuto"), active: selected == nil) {
                    await save(catId: nil)
                }
                let appeared = (star.homeFields?.appearedCatIds ?? []).uniqued()
                    .compactMap { id in app.mentionCats.first { $0.id == id } }
                ForEach(appeared) { cat in
                    let defaultFace = selected == nil && star.conversation.cat?.id == cat.id
                    choice(cat.name, cat: reference(cat.id, name: cat.name), active: selected == cat.id,
                           automatic: defaultFace) { await save(catId: cat.id) }
                }
                NavigationLink(app.todo.t("homeConstellationCopy.pickCatMore")) {
                    List(allCats, id: \.id) { cat in
                        NavigationLink {
                            HomePortraitSheet(cat: cat, threadId: star.id, controls: controls,
                                              saving: saving, failed: failed) { ref in
                                await save(catId: cat.id, portrait: ref)
                            }
                        } label: {
                            HStack {
                                AvatarView(cat: cat, size: 24, ring: false)
                                Text(cat.name)
                            }
                        }
                        .accessibilityIdentifier("homePickCat-\(cat.id)")
                    }
                    .navigationTitle(app.todo.t("homeConstellationCopy.pickCatMore"))
                    .navigationBarTitleDisplayMode(.inline)
                }
                if failed {
                    Text(app.todo.t("homeConstellationCopy.pickCatFailedToast"))
                        .foregroundStyle(Palette.warningText)
                }
            }
            .navigationTitle(app.todo.t("homeConstellationCopy.pickCatAction"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(app.todo.t("homeConstellationCopy.renameCancel")) { dismiss() }
                        .disabled(saving)
                }
            }
            .interactiveDismissDisabled(saving)
            .task {
                guard let client = app.client, let result = try? await client.fetchCatsMetadata(),
                      app.isCurrent(client), !Task.isCancelled else { return }
                catalog = result
            }
        }
    }

    private var allCats: [CatRef] {
        if catalog.isEmpty {
            return app.mentionCats.map { reference($0.id, name: $0.name) }
        }
        return catalog.map { reference($0.id, name: $0.label) }
    }

    private func reference(_ id: String, name: String) -> CatRef {
        CatRef(id: id, name: name, avatarUrl: app.mentionCats.first { $0.id == id }?.avatarUrl ?? "/v1/avatars/\(id)")
    }

    private func choice(_ title: String, cat: CatRef? = nil, active: Bool, automatic: Bool = false,
                        action: @escaping @MainActor () async -> Void) -> some View {
        Button {
            Task { await action() }
        } label: {
            HStack {
                if let cat { AvatarView(cat: cat, size: 24, ring: false) }
                Text(title)
                Spacer()
                if automatic {
                    Text(app.todo.t("homeConstellationCopy.pickCatDefaultTag"))
                        .font(.caption)
                        .foregroundStyle(Palette.muted)
                }
                if active { Image(systemName: "checkmark").accessibilityHidden(true) }
            }
        }
        .disabled(saving)
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    private func save(catId: String?, portrait: String? = nil) async {
        guard !saving, let client = app.client else { return }
        saving = true
        failed = false
        defer { saving = false }
        do {
            let updated = try await client.setHomeFace(star.id, catId: catId, portrait: portrait)
            guard app.isCurrent(client) else { return }
            controls.applyFaceReceipt(updated)
            async let readAfterSave: Void = controls.refresh(on: client, app: app)
            await app.refreshHome()
            if app.isCurrent(client) { dismiss() }
            await readAfterSave
        } catch {
            guard app.isCurrent(client) else { return }
            app.handle(error)
            failed = true
        }
    }
}

private struct HomePortraitSheet: View {
    @Environment(AppModel.self) private var app
    @State private var portraits: [HomePortrait]?
    @State private var loadFailed = false
    let cat: CatRef
    let threadId: String
    let controls: HomeLineControls
    let saving: Bool
    let failed: Bool
    var onPick: (String?) async -> Void

    var body: some View {
        List {
            option(cat, title: app.todo.t("identityCopy.follow"), ref: nil)
                .accessibilityIdentifier("homePortraitFollow")
            if loadFailed {
                Button(app.todo.t("identityCopy.retryPortraits")) { Task { await load() } }
            } else if let portraits {
                ForEach(portraits) { portrait in
                    let path = HomePortrait.imagePath(catId: cat.id, ref: portrait.id)
                    let image = CatRef(id: cat.id, name: cat.name, avatarUrl: path)
                    let title = (portrait.record.name.replacingOccurrences(of: "\\", with: "/") as NSString)
                        .lastPathComponent
                    option(image, title: (title as NSString).deletingPathExtension, ref: portrait.id)
                        .accessibilityIdentifier("homePortrait-\(portrait.id)")
                }
            } else {
                ProgressView()
            }
            if failed {
                Text(app.todo.t("homeConstellationCopy.pickCatFailedToast"))
                    .foregroundStyle(Palette.warningText)
            }
        }
        .navigationTitle(cat.name)
        .navigationBarTitleDisplayMode(.inline)
        .task(id: cat.id) { await load() }
    }

    private func option(_ image: CatRef, title: String, ref: String?) -> some View {
        let faces = controls.faces
        let active = faces?.primaryCats?[threadId] == cat.id && faces?.primaryAvatarRefs?[threadId] == ref
        return Button {
            Task { await onPick(ref) }
        } label: {
            HStack {
                AvatarView(cat: image, size: 40, ring: false)
                Text(title.isEmpty ? cat.name : title)
                Spacer()
                if active { Image(systemName: "checkmark").accessibilityHidden(true) }
            }
        }
        .disabled(saving)
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    private func load() async {
        guard let client = app.client else { return }
        loadFailed = false
        do {
            let items = try await client.readHomePortraits(cat.id)
            guard app.isCurrent(client), !Task.isCancelled else { return }
            portraits = items
        } catch {
            guard app.isCurrent(client), !Task.isCancelled else { return }
            loadFailed = true
        }
    }
}

private extension Array where Element == String {
    func uniqued() -> [String] {
        var seen: Set<String> = []
        return filter { seen.insert($0).inserted }
    }
}
