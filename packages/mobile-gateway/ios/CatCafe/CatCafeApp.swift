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
                        if app.disconnect() { incomingLink = link }
                    }
                } message: {
                    Text("这台手机已经连着一台 Mac。重新配对会断开现在这台。")
                }
                .onChange(of: relinkOffer != nil) { _, shown in app.dialogShown = shown }
        }
        .onChange(of: scenePhase, initial: true) { _, phase in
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
    /// 「问问」 from the stale sheet: asked once the sheet closes.
    @State private var askAfterStale: WaitingItem?

    var body: some View {
        @Bindable var app = app
        switch app.phase {
        case .pairing(let notice):
            PairingView(notice: notice, incomingLink: $incomingLink)
        case .paired:
            ZStack(alignment: .leading) {
                NavigationStack(path: $app.path) {
                    VStack(spacing: 0) {
                        Group {
                            switch app.selectedTab {
                            case .home:
                                HomeView()
                            case .works:
                                WorksTabView()
                            case .general:
                                GeneralTabView()
                            }
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)

                        BottomTabBar(selection: $app.selectedTab)
                    }
                    .background(Palette.surface1.ignoresSafeArea())
                    .toolbar(.hidden, for: .navigationBar)
                    .navigationDestination(for: Route.self) { route in
                        switch route {
                        case .conversation(let id, let focus):
                            ConversationView(conversationId: id, focusMessageId: focus)
                        case .group(let id, let name):
                            GroupView(groupId: id, name: name)
                        case .newConversation:
                            NewConversationView()
                        case .task(let id, let title):
                            TaskDetailView(taskId: id, initialTitle: title)
                        }
                    }
                }
                .fullScreenCover(item: $app.presentedWork) { work in
                    WorkViewerScreen(work: work)
                        .id(work.id)
                        .interactiveDismissDisabled(true)
                }
                .sheet(isPresented: $app.showMore) {
                    MoreSheet { groupId, name in
                        app.path.append(.group(id: groupId, name: name))
                    }
                }
                .sheet(isPresented: $app.showSettings) {
                    SettingsSheet()
                }
                .sheet(isPresented: $app.showStale, onDismiss: {
                    if let item = askAfterStale {
                        askAfterStale = nil
                        app.ask(about: item)
                    }
                }) {
                    StaleSheet { item in
                        askAfterStale = item
                        app.showStale = false
                    }
                }
                .sheet(isPresented: $app.showQuiet) {
                    QuietSheet()
                }
                .sheet(isPresented: $app.showTodo) {
                    TodoPanelSheet()
                }

                if app.drawerOpen {
                    DrawerOverlay()
                        .zIndex(10)
                }
            }
            .animation(.easeOut(duration: 0.22), value: app.drawerOpen)
        }
    }
}

/// v6 bottom 3-tab bar: 「首页 · 作品 · 总」.
struct BottomTabBar: View {
    @Environment(AppModel.self) private var app
    @Binding var selection: AppTab

    var body: some View {
        HStack(spacing: 6) {
            tabButton(.home, title: app.todo.t("homeConstellationCopy.homeTab"), id: "tabHome") { active in
                Image(systemName: active ? "house.fill" : "house")
                    .font(.system(size: 18, weight: .regular))
                    .foregroundStyle(active ? Palette.ink : Palette.faint)
            }
            tabButton(.works, title: app.todo.t("worksPanelCopy.title"), id: "tabWorks") { active in
                Image(systemName: active ? "square.grid.2x2.fill" : "square.grid.2x2")
                    .font(.system(size: 18, weight: .regular))
                    .foregroundStyle(active ? Palette.ink : Palette.faint)
            }
            tabButton(.general, title: "总", id: "tabGeneral") { active in
                CatTabIcon(active: active)
            }
        }
        .padding(.horizontal, 22)
        .padding(.top, 8)
        .padding(.bottom, 6)
        .background(Palette.surface1.ignoresSafeArea(edges: .bottom))
        .overlay(alignment: .top) { Rectangle().fill(Palette.hairline).frame(height: 1) }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("bottomTabBar")
    }

    private func tabButton<Icon: View>(_ tab: AppTab, title: String, id: String, @ViewBuilder icon: (Bool) -> Icon) -> some View {
        let active = selection == tab
        return Button {
            selection = tab
        } label: {
            VStack(spacing: 2) {
                icon(active)
                    .frame(height: 22)
                Text(title)
                    .font(.system(size: 13, weight: active ? .semibold : .regular))
                    .foregroundStyle(active ? Palette.ink : Palette.faint)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 5)
            .background(active ? Palette.surface3 : Color.clear, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(active ? .isSelected : [])
        .accessibilityIdentifier(id)
    }
}
