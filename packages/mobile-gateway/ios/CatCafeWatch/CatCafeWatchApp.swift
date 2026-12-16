import CatCafeKit
import SwiftUI

@main
struct CatCafeWatchApp: App {
    @State private var model = WatchModel.live()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .tint(WatchPalette.primary)
                .task {
                    #if DEBUG
                    // Simulator only, to see each screen against DevMock/mock_gateway.py without dictating.
                    let env = ProcessInfo.processInfo.environment
                    if let link = env["CATCAFE_PAIR_LINK"], !link.isEmpty { await model.debugPair(link: link) }
                    if let open = env["CATCAFE_OPEN"], !open.isEmpty {
                        try? await Task.sleep(nanoseconds: 2_000_000_000)
                        model.path = [open]
                        if let say = env["CATCAFE_SAY"], !say.isEmpty {
                            try? await Task.sleep(nanoseconds: 2_000_000_000)
                            model.send(say, to: open)
                        }
                    }
                    #endif
                }
        }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .active: model.start()
            case .background: model.stop()
            default: break
            }
        }
    }
}

struct RootView: View {
    @Environment(WatchModel.self) private var model

    var body: some View {
        @Bindable var model = model
        if model.link == .unpaired {
            UnpairedView()
        } else {
            NavigationStack(path: $model.path) {
                HomeView()
                    .navigationDestination(for: String.self) { ConversationView(conversationId: $0) }
            }
        }
    }
}

struct UnpairedView: View {
    @Environment(WatchModel.self) private var model

    var body: some View {
        VStack(spacing: 10) {
            if model.keyRefused {
                // Turned off on the Mac: nothing happens until he pairs it again on the phone.
                Image(systemName: "applewatch.slash").font(.title2).foregroundStyle(WatchPalette.muted)
                Text("This watch's key was turned off. To use it again, pair it from Cat Café on your iPhone.")
                    .font(.footnote)
                    .multilineTextAlignment(.center)
            } else {
                ProgressView()
                Text("Open Cat Café on your iPhone")
                    .font(.footnote)
                    .multilineTextAlignment(.center)
            }
        }
        .accessibilityIdentifier("unpaired")
    }
}

/// A cat's round avatar (the gateway's small PNG), or its initial while it loads.
struct CatAvatar: View {
    @Environment(WatchModel.self) private var model
    let cat: CatRef?
    var size: CGFloat = 22

    var body: some View {
        Group {
            if let data = model.avatar(cat), let image = UIImage(data: data) {
                Image(uiImage: image).resizable().scaledToFill()
            } else {
                Text(String((cat?.name ?? "?").prefix(1)))
                    .font(.system(size: size * 0.5, weight: .semibold))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(WatchPalette.card)
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
    }
}
