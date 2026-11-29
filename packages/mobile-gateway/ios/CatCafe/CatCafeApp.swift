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
                FrontDeskRoot()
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

/// The app opens into the front desk conversation; until the first `/v1/home` arrives
/// (cached on disk after that) it says it is reaching home.
struct FrontDeskRoot: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        if let desk = app.home?.frontDesk {
            ConversationView(conversationId: desk.conversationId, focusMessageId: nil, mode: .frontDesk(desk))
                .id(desk.conversationId)
        } else {
            VStack(spacing: 0) {
                OfflineBar()
                Spacer()
                VStack(spacing: 14) {
                    Text("Cat Café").font(Fonts.brand).foregroundStyle(Palette.ink)
                    if let error = app.homeError {
                        RetryNote(text: error) { Task { await app.refreshHome() } }
                            .padding(.top, -30)
                    } else if app.home != nil {
                        Text("家里还没有前台对话。在电脑上打开一次「猫猫球」，前台就建好了，这里会自动接上。")
                            .font(.system(size: 14))
                            .foregroundStyle(Palette.muted)
                            .multilineTextAlignment(.center)
                    } else {
                        ProgressView()
                        Text("正在连家里…").font(.system(size: 14)).foregroundStyle(Palette.muted)
                    }
                }
                .padding(.horizontal, 32)
                Spacer()
            }
            .frame(maxWidth: .infinity)
            .background(Palette.surface1.ignoresSafeArea())
            .toolbar(.hidden, for: .navigationBar)
        }
    }
}
