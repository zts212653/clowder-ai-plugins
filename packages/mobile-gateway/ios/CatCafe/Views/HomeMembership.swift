import CatCafeKit
import SwiftUI

@MainActor
@Observable
final class HomeLineControls {
    enum Editor: Identifiable {
        case name(HomeStar)
        case face(HomeStar)

        var id: String {
            switch self {
            case .name(let star): return "name-\(star.id)"
            case .face(let star): return "face-\(star.id)"
            }
        }
    }

    struct Removal: Equatable {
        let threadId: String
        let token = UUID()
    }

    var editor: Editor?
    private(set) var faces: HomeFaces?
    var removal: Removal?
    private(set) var editingMembership = false
    @ObservationIgnored private var clientIdentity: ObjectIdentifier?
    @ObservationIgnored private var readSequence = 0

    func useClient(_ client: GatewayClient?) {
        let identity = client.map(ObjectIdentifier.init)
        guard clientIdentity != identity else { return }
        clientIdentity = identity
        readSequence += 1
        editor = nil
        removal = nil
        faces = nil
    }

    func refresh(on client: GatewayClient, app: AppModel) async {
        readSequence += 1
        let request = readSequence
        do {
            let fresh = try await client.readHomeFaces()
            guard request == readSequence, app.isCurrent(client), !Task.isCancelled else { return }
            faces = fresh
        } catch {
            guard request == readSequence, app.isCurrent(client), !Task.isCancelled else { return }
            app.handle(error)
        }
    }

    func applyFaceReceipt(_ receipt: HomeFaces) {
        readSequence += 1
        faces = receipt
    }

    func display(_ home: HomeResponse) -> HomeResponse {
        guard let faces, let portraits = faces.primaryAvatarRefs, !portraits.isEmpty else { return home }
        var result = home
        result.stars = home.stars.map { current in
            guard var cat = current.conversation.cat,
                  faces.primaryCats?[current.id] == cat.id,
                  let ref = portraits[current.id],
                  current.homeFields?.leadCatSource == nil || current.homeFields?.leadCatSource == "owner" else { return current }
            cat.avatarUrl = HomePortrait.imagePath(catId: cat.id, ref: ref)
            var star = current
            star.conversation.cat = cat
            return star
        }
        return result
    }

    func exclude(_ id: String, excluded: Bool, app: AppModel) async {
        guard !editingMembership, let client = app.client else { return }
        editingMembership = true
        defer { editingMembership = false }
        do {
            let receipt = try await client.setHomeExcluded(id, excluded: excluded)
            guard app.isCurrent(client) else { return }
            guard receipt.id == id, receipt.homeExcluded == excluded else {
                app.toast = app.todo.t("homeConstellationCopy.changeHomeFailed")
                return
            }
            removal = excluded ? Removal(threadId: id) : nil
            await app.refreshHome()
        } catch {
            guard app.isCurrent(client) else { return }
            app.handle(error)
            app.toast = app.todo.t("homeConstellationCopy.changeHomeFailed")
        }
    }
}

struct HomeRowMenu: View {
    @Environment(AppModel.self) private var app
    let star: HomeStar
    let controls: HomeLineControls

    var body: some View {
        Menu {
            Button(app.todo.t("homeConstellationCopy.renameAction"), systemImage: "pencil") {
                controls.editor = .name(star)
            }
            Button(app.todo.t("homeConstellationCopy.pickCatAction"), systemImage: "person.crop.circle") {
                controls.editor = .face(star)
            }
            Button(app.todo.t(star.homePinned ? "homeConstellationCopy.unpin" : "homeConstellationCopy.pin"),
                   systemImage: star.homePinned ? "pin.slash" : "pin") {
                Task { await app.setHomePinned(star.id, !star.homePinned) }
            }
            if !star.homePinned && !star.folded {
                Button(app.todo.t("homeConstellationCopy.removeFromHome"), systemImage: "minus.circle") {
                    Task { await controls.exclude(star.id, excluded: true, app: app) }
                }
                .disabled(controls.editingMembership)
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: 16))
                .frame(width: 44, height: 44)
                .foregroundStyle(Palette.faint)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(app.todo.t("homeConstellationCopy.moreRowActions"))
        .accessibilityIdentifier("homeActions-\(star.id)")
    }
}

struct HomeRemovalNotice: View {
    @Environment(AppModel.self) private var app
    let controls: HomeLineControls
    let removal: HomeLineControls.Removal

    var body: some View {
        HStack {
            Text(app.todo.t("homeConstellationCopy.removedFromHome"))
            Spacer()
            Button(app.todo.t("homeConstellationCopy.undoRemoval")) {
                Task { await controls.exclude(removal.threadId, excluded: false, app: app) }
            }
            .disabled(controls.editingMembership)
            .accessibilityIdentifier("homeRemovalUndo")
        }
        .font(.footnote)
        .padding(.horizontal, 16)
        .padding(.vertical, 6)
        .background(Palette.surface2)
        .task(id: removal.token) {
            do {
                try await Task.sleep(for: .seconds(5))
                if controls.removal == removal, !controls.editingMembership { controls.removal = nil }
            } catch { return }
        }
    }
}
