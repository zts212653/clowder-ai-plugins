import CatCafeKit
import SwiftUI

@main
struct CatCafeApp: App {
    @State private var app = AppModel()
    @State private var incomingLink: String?
    @State private var relinkOffer: String?
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView(incomingLink: $incomingLink)
                .environment(app)
                .tint(Palette.primary)
                .preferredColorScheme(.light)
                .onOpenURL { url in
                    guard url.scheme?.lowercased() == "catcafe" else { return }
                    if case .pairing = app.phase {
                        incomingLink = url.absoluteString
                    } else {
                        relinkOffer = url.absoluteString
                    }
                }
                .confirmationDialog("换成这台 Mac？", isPresented: Binding(
                    get: { relinkOffer != nil },
                    set: { if !$0 { relinkOffer = nil } }
                ), titleVisibility: .visible) {
                    Button("用新的配对码重新配对") {
                        let link = relinkOffer
                        relinkOffer = nil
                        app.unpair()
                        incomingLink = link
                    }
                } message: {
                    Text("这台手机已经连着一台 Mac。重新配对会断开现在这台。")
                }
                .onChange(of: relinkOffer != nil) { _, shown in app.dialogShown = shown }
        }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .active: app.start()
            case .background: app.enterBackground()
            default: break
            }
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var app
    @Binding var incomingLink: String?

    var body: some View {
        @Bindable var app = app
        switch app.phase {
        case .pairing(let notice):
            PairingView(notice: notice, incomingLink: $incomingLink)
        case .paired:
            NavigationStack(path: $app.path) {
                HomeView()
                    .navigationDestination(for: Route.self) { route in
                        switch route {
                        case .conversation(let id, let focus):
                            ConversationView(conversationId: id, focusMessageId: focus)
                        case .group(let id, let name):
                            GroupView(groupId: id, name: name)
                        }
                    }
            }
        }
    }
}
