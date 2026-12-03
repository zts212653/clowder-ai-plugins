import CatCafeKit
import SwiftUI

/// Home: the household's lead conversations (`home.lines`, in the gateway's order), the
/// quiet ones folded into one row at the bottom (`home.olderLines`), the corner list, and a
/// composer that talks to `composeTarget`. The app does not re-sort or re-filter either list.
struct HomeView: View {
    @Environment(AppModel.self) private var app
    @State private var showAll = false
    @State private var afterSheet: Route?
    @State private var olderExpanded = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                top
                if let home = app.home {
                    if home.lines.isEmpty && home.olderLines.isEmpty {
                        emptyLines
                    } else {
                        lines(home)
                    }
                } else if let error = app.homeError {
                    RetryNote(text: error) { Task { await app.refreshHome() } }
                } else {
                    VStack(spacing: 10) {
                        ProgressView()
                        Text("正在连家里…").font(.system(size: 14)).foregroundStyle(Palette.muted)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.top, 80)
                }
            }
            .padding(.horizontal, 14)
            .padding(.bottom, 20)
        }
        .background(Palette.surface1.ignoresSafeArea())
        .safeAreaInset(edge: .top, spacing: 0) { OfflineBar() }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let target = app.home?.composeTarget {
                HomeComposer(target: target).background(ComposerBackdrop())
            }
        }
        .refreshable { await app.refreshHome() }
        .toast(Bindable(app).toast)
        .toolbar(.hidden, for: .navigationBar)
        .navigationTitle("Cat Café")
        .animation(.easeOut(duration: 0.2), value: app.connection)
        .sheet(isPresented: $showAll, onDismiss: {
            if let next = afterSheet {
                afterSheet = nil
                app.path.append(next)
            }
        }) {
            AllSheet { route in
                afterSheet = route
                showAll = false
            }
        }
    }

    private var top: some View {
        HStack(alignment: .center) {
            Text("Cat Café")
                .font(Fonts.brand)
                .foregroundStyle(Palette.ink)
            Spacer()
            Button { showAll = true } label: {
                HStack(spacing: 5) {
                    Image(systemName: "list.bullet")
                        .font(.system(size: 15, weight: .semibold))
                    if let waiting = app.home?.needsYou.count, waiting > 0 {
                        Text("\(waiting)")
                            .font(.system(size: 12, weight: .bold))
                            .monospacedDigit()
                            .foregroundStyle(Palette.canvas)
                            .padding(.horizontal, 6)
                            .frame(minWidth: 18, minHeight: 18)
                            .background(Palette.warning, in: Capsule())
                    }
                }
                .foregroundStyle(Palette.body)
                .padding(.horizontal, 12)
                .frame(height: 36)
                .background(Palette.canvas, in: Capsule())
                .overlay(Capsule().strokeBorder(Palette.hairlineStrong))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(app.home.map { $0.needsYou.isEmpty ? "全部" : "全部，\($0.needsYou.count) 件等你" } ?? "全部")
            .accessibilityIdentifier("allButton")
        }
        .padding(.top, 8)
        .padding(.horizontal, 4)
    }

    @ViewBuilder private func lines(_ home: HomeResponse) -> some View {
        let collide = Self.collidingNames(home.lines + home.olderLines)
        VStack(spacing: 6) {
            ForEach(home.lines) { line in
                lineButton(line, collide: collide)
            }
            if !home.olderLines.isEmpty {
                Button {
                    withAnimation(.easeOut(duration: 0.2)) { olderExpanded.toggle() }
                } label: {
                    HStack(spacing: 6) {
                        Text(olderExpanded ? "收起更早的 \(home.olderLines.count) 条" : "更早的 \(home.olderLines.count) 条")
                            .font(.system(size: 14, weight: .medium))
                        Image(systemName: olderExpanded ? "chevron.up" : "chevron.right")
                            .font(.system(size: 12, weight: .semibold))
                        Spacer()
                    }
                    .foregroundStyle(Palette.muted)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 12)
                    .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 12))
                    .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.hairline))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("olderLines")
                if olderExpanded {
                    ForEach(home.olderLines) { line in
                        lineButton(line, collide: collide)
                    }
                }
            }
        }
    }

    /// Tap opens the conversation; long-press takes it off home (it leaves the list at once).
    private func lineButton(_ line: Conversation, collide: Set<String>) -> some View {
        Button { app.open(line) } label: {
            ConversationRowView(conversation: line, showModel: line.cat.map { collide.contains($0.name) } ?? false)
                .padding(.vertical, 2)
                .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 14))
                .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(Palette.hairline))
        }
        .buttonStyle(RowButtonStyle())
        .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: 14))
        .contextMenu {
            Button("从首页拿掉", systemImage: "minus.circle") {
                Task { await app.setOnHome(line.id, false) }
            }
        }
        .accessibilityIdentifier("line-\(line.id)")
    }

    /// Cat names shared by different cats among the lines: those rows add the model.
    private static func collidingNames(_ lines: [Conversation]) -> Set<String> {
        var catsByName: [String: Set<String>] = [:]
        for cat in lines.compactMap(\.cat) {
            catsByName[cat.name, default: []].insert("\(cat.id)|\(cat.model ?? "")")
        }
        return Set(catsByName.filter { $0.value.count > 1 }.keys)
    }

    private var emptyLines: some View {
        VStack(spacing: 10) {
            Image(systemName: "text.bubble")
                .font(.system(size: 30))
                .foregroundStyle(Palette.muted)
            Text("首页还空着。点右上角的列表，长按一个对话选「放进首页」，它就会列在这里。")
                .font(.system(size: 15))
                .lineSpacing(4)
                .foregroundStyle(Palette.body)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 24)
        .padding(.top, 80)
        .accessibilityIdentifier("emptyLines")
    }
}

/// The home composer: a big button named after `composeTarget` ("跟「总」说"); tap it to type
/// (or dictate with the keyboard). Sending opens that conversation.
struct HomeComposer: View {
    @Environment(AppModel.self) private var app
    let target: ComposeTarget
    @State private var expanded = false
    @State private var text = ""
    @FocusState private var focused: Bool

    var body: some View {
        Group {
            if expanded {
                ComposerBar(text: $text, placeholder: target.label, offline: app.connection.isOffline, focused: $focused) {
                    app.sendFromHome(text)
                    text = ""
                    focused = false
                    expanded = false
                }
                .onAppear { focused = true }
                .onChange(of: focused) { _, isFocused in
                    if !isFocused, text.isEmpty { expanded = false }
                }
            } else {
                Button {
                    expanded = true
                } label: {
                    HStack(spacing: 10) {
                        if let cat = app.knownConversation(target.conversationId)?.cat {
                            AvatarView(cat: cat, size: 30, ring: false)
                                .overlay(Circle().strokeBorder(Palette.canvas.opacity(0.7), lineWidth: 2))
                        }
                        Text(target.label)
                            .font(.system(size: 17, weight: .semibold))
                            .lineLimit(1)
                    }
                    .foregroundStyle(Palette.canvas)
                    .frame(maxWidth: .infinity)
                    .frame(height: 54)
                    .background(Palette.primary, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                    .shadow(color: Palette.primary.opacity(0.25), radius: 10, y: 4)
                }
                .buttonStyle(.plain)
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .accessibilityHint("打字或用键盘听写")
                .accessibilityIdentifier("homeComposeButton")
            }
        }
    }
}
