import CatCafeKit
import SwiftUI

/// v6 Screen 2: slide-over drawer from the left edge (search, 「更多」, 置顶, 全部, bottom 新对话 + 设置).
struct DrawerOverlay: View {
    @Environment(AppModel.self) private var app
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var query = ""
    @State private var everything: [Conversation] = []
    @State private var nextCursor: String?
    @State private var listError: String?
    @State private var loadingList = false
    @State private var searchResults: [Conversation] = []
    @State private var searchNextCursor: String?
    @State private var searching = false
    @State private var searchError: String?
    @State private var searchCompletedQuery: String?
    @State private var dragOffset: CGFloat = 0

    var body: some View {
        GeometryReader { geo in
            let panelWidth = min(318, geo.size.width * 0.82)
            ZStack(alignment: .leading) {
                Color(red: 40 / 255, green: 28 / 255, blue: 18 / 255, opacity: 0.24)
                    .ignoresSafeArea()
                    .onTapGesture { closeDrawer() }
                    .accessibilityLabel("关闭抽屉")
                    .accessibilityAddTraits(.isButton)
                    .accessibilityIdentifier("drawerScrim")

                panel(width: panelWidth)
                    .offset(x: min(0, dragOffset))
                    .gesture(
                        DragGesture(minimumDistance: 16)
                            .onChanged { value in
                                if value.translation.width < 0 { dragOffset = value.translation.width }
                            }
                            .onEnded { value in
                                if value.translation.width < -70 || value.predictedEndTranslation.width < -160 {
                                    closeDrawer()
                                }
                                withAnimation(.easeOut(duration: 0.2)) { dragOffset = 0 }
                            }
                    )
                    .transition(reduceMotion ? .opacity : .move(edge: .leading))
            }
        }
        .task {
            if everything.isEmpty { await fetch(reset: true) }
        }
        .task(id: trimmedQuery) {
            await runSearch(for: trimmedQuery, reset: true)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("drawerOverlay")
    }

    private func panel(width: CGFloat) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            searchBar
                .padding(.horizontal, 14)
                .padding(.top, 10)
                .padding(.bottom, 6)

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if trimmedQuery.isEmpty {
                        moreRow
                    }
                    let pinned = filteredPinned
                    if !pinned.isEmpty {
                        sectionHeader("置顶")
                        ForEach(pinned) { conversation in
                            drawerRow(conversation, prefix: "drawerPinned")
                        }
                    }
                    sectionHeader(trimmedQuery.isEmpty ? "全部" : "搜索结果")
                    if !trimmedQuery.isEmpty {
                        searchListSection
                    } else if everything.isEmpty, let listError {
                        RetryNote(text: listError) { Task { await fetch(reset: true) } }
                            .padding(.vertical, 8)
                    } else if everything.isEmpty && loadingList {
                        ProgressView().frame(maxWidth: .infinity).padding(.vertical, 16)
                    } else {
                        ForEach(filteredAll) { conversation in
                            drawerRow(conversation, prefix: "drawerRow")
                        }
                        if nextCursor != nil {
                            ProgressView()
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 12)
                                .onAppear { Task { await fetch(reset: false) } }
                        }
                    }
                }
                .padding(.bottom, 16)
            }

            bottomBar
        }
        .frame(width: width)
        .frame(maxHeight: .infinity)
        .background(Palette.surface2.ignoresSafeArea())
        .overlay(alignment: .trailing) {
            Rectangle().fill(Palette.hairlineStrong).frame(width: 1).ignoresSafeArea()
        }
    }

    @ViewBuilder
    private var searchListSection: some View {
        let searchDone = !searching && searchCompletedQuery == trimmedQuery
        let rows = filteredAll
        if !searchDone && rows.isEmpty {
            ProgressView()
                .frame(maxWidth: .infinity)
                .padding(.vertical, 16)
                .accessibilityIdentifier("drawerSearching")
        } else if let searchError, rows.isEmpty {
            RetryNote(text: searchError) { Task { await runSearch(for: trimmedQuery, reset: true) } }
                .padding(.vertical, 8)
        } else if searchDone && rows.isEmpty && filteredPinned.isEmpty {
            Text("没有匹配的对话")
                .font(.system(size: 14))
                .foregroundStyle(Palette.faint)
                .padding(.horizontal, 18)
                .padding(.vertical, 14)
        } else {
            ForEach(rows) { conversation in
                drawerRow(conversation, prefix: "drawerRow")
            }
            if !searchDone {
                ProgressView()
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)
                    .accessibilityIdentifier("drawerSearching")
            } else if searchNextCursor != nil {
                ProgressView()
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)
                    .onAppear { Task { await runSearch(for: trimmedQuery, reset: false) } }
            }
        }
    }

    private var searchBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(Palette.faint)
            TextField("搜索对话", text: $query)
                .font(.system(size: 15))
                .foregroundStyle(Palette.ink)
                .tint(Palette.primary)
                .autocorrectionDisabled()
                .accessibilityIdentifier("drawerSearch")
            if !query.isEmpty {
                Button { query = "" } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 15))
                        .foregroundStyle(Palette.faint)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("清空搜索")
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Palette.hairline))
    }

    private var moreRow: some View {
        Button {
            closeDrawer()
            app.showMore = true
        } label: {
            HStack(spacing: 10) {
                Image(systemName: "circle.grid.2x2")
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(Palette.body)
                    .frame(width: 20)
                Text("更多")
                    .font(.system(size: 15))
                    .foregroundStyle(Palette.ink)
                Spacer(minLength: 6)
                Text("记忆、定时任务")
                    .font(.system(size: 13))
                    .foregroundStyle(Palette.faint)
                    .lineLimit(1)
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 10)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("drawerMore")
    }

    private func sectionHeader(_ title: String) -> some View {
        Text(title)
            .font(.system(size: 13))
            .foregroundStyle(Palette.faint)
            .padding(.horizontal, 18)
            .padding(.top, 10)
            .padding(.bottom, 3)
    }

    private func drawerRow(_ conversation: Conversation, prefix: String) -> some View {
        Button {
            openConversation(conversation)
        } label: {
            HStack(spacing: 10) {
                CatAvatarOrBlank(cat: conversation.cat, size: 22)
                Text(displayName(for: conversation))
                    .font(.system(size: 15, weight: conversation.unread > 0 ? .semibold : .regular))
                    .foregroundStyle(Palette.ink)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if conversation.isGeneral {
                    Text("总")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(Palette.primaryActive)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Palette.primarySoft, in: Capsule())
                }
                if conversation.unread > 0 {
                    Circle().fill(Palette.primary).frame(width: 7, height: 7)
                }
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 8.5)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .contextMenu {
            let pinned = conversation.homePinned
            Button(pinned ? "取消置顶" : "置顶", systemImage: pinned ? "pin.slash" : "pin") {
                Task {
                    guard await app.setHomePinned(conversation.id, !pinned) else { return }
                    if let idx = everything.firstIndex(where: { $0.id == conversation.id }) {
                        everything[idx].homePinned = !pinned
                    }
                }
            }
            if !conversation.isGeneral {
                Button("设为「总」", systemImage: "star") {
                    Task {
                        guard await app.setGeneral(conversation) else { return }
                        for idx in everything.indices {
                            everything[idx].isGeneral = (everything[idx].id == conversation.id)
                        }
                    }
                }
            }
        }
        .accessibilityIdentifier("\(prefix)-\(conversation.id)")
    }

    private var bottomBar: some View {
        HStack(spacing: 10) {
            Button {
                closeDrawer()
                app.openNewConversation()
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: "square.and.pencil")
                        .font(.system(size: 15, weight: .semibold))
                    Text("新对话")
                        .font(.system(size: 15, weight: .semibold))
                }
                .foregroundStyle(.white)
                .frame(maxWidth: .infinity)
                .frame(height: 44)
                .background(Palette.primary, in: Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("drawerNewConversation")

            HeaderCircleButton(systemName: "gearshape", accessibilityLabel: "设置", identifier: "drawerSettings") {
                closeDrawer()
                app.showSettings = true
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 12)
        .padding(.bottom, 12)
        .overlay(alignment: .top) { Rectangle().fill(Palette.hairline).frame(height: 1) }
    }

    private var trimmedQuery: String { query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }

    private var pinnedConversations: [Conversation] {
        var out: [Conversation] = []
        var seen = Set<String>()
        for star in app.home?.v6PinnedRows ?? [] {
            if seen.insert(star.id).inserted { out.append(star.conversation) }
        }
        for conv in everything where conv.homePinned {
            if seen.insert(conv.id).inserted { out.append(conv) }
        }
        for conv in searchResults where conv.homePinned {
            if seen.insert(conv.id).inserted { out.append(conv) }
        }
        return out
    }

    private var filteredPinned: [Conversation] {
        guard !trimmedQuery.isEmpty else { return pinnedConversations }
        return pinnedConversations.filter { matches($0) }
    }

    private var filteredAll: [Conversation] {
        let pinnedIds = Set(pinnedConversations.map(\.id))
        if trimmedQuery.isEmpty {
            return everything.filter { !pinnedIds.contains($0.id) }
        }
        let source = searchCompletedQuery == trimmedQuery && searchError == nil ? searchResults : everything.filter { matches($0) }
        return source.filter { !pinnedIds.contains($0.id) }
    }

    private func displayName(for conversation: Conversation) -> String {
        if let star = app.home?.stars.first(where: { $0.id == conversation.id }), !star.name.isEmpty {
            return star.name
        }
        return conversation.title
    }

    private func matches(_ conversation: Conversation) -> Bool {
        let name = displayName(for: conversation).lowercased()
        let title = conversation.title.lowercased()
        let catName = conversation.cat?.name.lowercased() ?? ""
        return name.contains(trimmedQuery) || title.contains(trimmedQuery) || catName.contains(trimmedQuery)
    }

    private func openConversation(_ conversation: Conversation) {
        closeDrawer()
        app.open(conversation)
    }

    private func closeDrawer() {
        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.22)) {
            app.drawerOpen = false
        }
    }

    private func fetch(reset: Bool) async {
        guard let client = app.client, !loadingList else { return }
        loadingList = true
        defer { loadingList = false }
        do {
            let page = try await client.allConversations(cursor: reset ? nil : nextCursor)
            if reset {
                everything = page.conversations
            } else {
                let known = Set(everything.map(\.id))
                everything += page.conversations.filter { !known.contains($0.id) }
            }
            nextCursor = page.nextCursor
            listError = nil
        } catch {
            app.handle(error)
            listError = AppModel.describe(error)
            nextCursor = nil
        }
    }

    private func runSearch(for term: String, reset: Bool) async {
        guard !term.isEmpty else {
            searching = false
            searchResults = []
            searchNextCursor = nil
            searchError = nil
            searchCompletedQuery = nil
            return
        }
        guard let client = app.client else { return }
        if reset {
            searching = true
            searchError = nil
            searchResults = []
            searchNextCursor = nil
            searchCompletedQuery = nil
            try? await Task.sleep(for: .milliseconds(160))
            guard !Task.isCancelled, trimmedQuery == term else { return }
        } else {
            guard !searching, searchNextCursor != nil else { return }
            searching = true
        }
        defer {
            if trimmedQuery == term { searching = false }
        }
        do {
            let page = try await client.allConversations(cursor: reset ? nil : searchNextCursor, query: term)
            guard !Task.isCancelled, trimmedQuery == term else { return }
            if reset {
                searchResults = page.conversations
            } else {
                let known = Set(searchResults.map(\.id))
                searchResults += page.conversations.filter { !known.contains($0.id) }
            }
            searchNextCursor = page.nextCursor
            searchError = nil
            searchCompletedQuery = term
        } catch is CancellationError {
            return
        } catch {
            guard trimmedQuery == term else { return }
            app.handle(error)
            searchError = AppModel.describe(error)
            searchNextCursor = nil
            searchCompletedQuery = term
        }
    }
}

/// Secondary hub opened from the drawer's 「更多」 row: low-frequency entries (记忆、定时任务)
/// plus direct access to 放了一周以上, 猫说不用你做的 and 对话分组.
struct MoreSheet: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss

    var onOpenGroup: (String, String) -> Void

    private var groups: [GroupSlot] {
        (app.home?.talking ?? []).compactMap { if case .group(let g) = $0 { g } else { nil } }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    LazyVGrid(columns: [GridItem(.flexible(), spacing: 12), GridItem(.flexible(), spacing: 12)], spacing: 12) {
                        comingSoonTile(icon: "brain.head.profile", title: "记忆", note: "手机查看即将上线")
                        comingSoonTile(icon: "clock", title: "定时任务", note: "手机管理即将上线")
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        Text("收起来的提醒")
                            .font(Fonts.section)
                            .foregroundStyle(Palette.muted)
                            .padding(.horizontal, 4)
                        actionRow(
                            icon: "hourglass",
                            title: "放了一周以上",
                            badge: (app.home?.stale.count ?? 0) > 0 ? "\(app.home!.stale.count)" : nil,
                            id: "moreOpenStale"
                        ) {
                            dismiss()
                            app.showStale = true
                        }
                        actionRow(
                            icon: "checkmark.circle",
                            title: "猫说不用你做的",
                            badge: (app.home?.quiet.count ?? 0) > 0 ? "\(app.home!.quiet.count)" : nil,
                            id: "moreOpenQuiet"
                        ) {
                            dismiss()
                            app.showQuiet = true
                        }
                    }

                    if !groups.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("对话分组")
                                .font(Fonts.section)
                                .foregroundStyle(Palette.muted)
                                .padding(.horizontal, 4)
                            ForEach(groups) { group in
                                Button {
                                    dismiss()
                                    onOpenGroup(group.id, group.name)
                                } label: {
                                    GroupRowView(group: group)
                                        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 12))
                                        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.hairline))
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("moreGroup-\(group.id)")
                            }
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 12)
                .padding(.bottom, 28)
            }
            .background(Palette.surface1)
            .navigationTitle("更多")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("完成") { dismiss() }.accessibilityIdentifier("moreDone")
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(Palette.surface1)
    }

    private func comingSoonTile(icon: String, title: String, note: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Image(systemName: icon)
                .font(.system(size: 20, weight: .medium))
                .foregroundStyle(Palette.primary)
            Text(title)
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(Palette.ink)
            Text(note)
                .font(.system(size: 12.5))
                .foregroundStyle(Palette.faint)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Palette.hairline))
    }

    private func actionRow(icon: String, title: String, badge: String?, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: icon)
                    .font(.system(size: 15))
                    .foregroundStyle(Palette.body)
                    .frame(width: 22)
                Text(title)
                    .font(.system(size: 15))
                    .foregroundStyle(Palette.ink)
                Spacer()
                if let badge {
                    Text(badge)
                        .font(.system(size: 13))
                        .foregroundStyle(Palette.muted)
                        .monospacedDigit()
                }
                Image(systemName: "chevron.right")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(Palette.faint)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.hairline))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(id)
    }
}

/// Settings sheet opened from the drawer's bottom-right gear button:
/// Mac pairing / reconnect, Apple Watch pairing, and read-only unsent drafts from earlier pairings.
struct SettingsSheet: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var confirmUnpair = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    macSection
                    EarlierPairingSection()
                }
                .padding(.horizontal, 16)
                .padding(.top, 12)
                .padding(.bottom, 30)
            }
            .background(Palette.surface1)
            .onAppear { app.refreshEarlier() }
            .navigationTitle("设置")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("完成") { dismiss() }.accessibilityIdentifier("settingsDone")
                }
            }
            .toast(Bindable(app).toast)
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationBackground(Palette.surface1)
        .confirmationDialog("和这台 Mac 断开？", isPresented: $confirmUnpair, titleVisibility: .visible) {
            Button("断开并重新配对", role: .destructive) {
                if app.disconnect() { dismiss() }
            }
        } message: {
            Text("断开后要重新扫 Mac 上的配对码。还没发到 Mac 的草稿、消息和图片留在手机上：重新连上同一台 Mac 后原样还在，换了 Mac 也能在「设置」里看到。")
        }
    }

    private var macSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("连接与设备")
                .font(Fonts.section)
                .foregroundStyle(Palette.muted)
                .padding(.horizontal, 4)

            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(app.paired?.endpoint.displayName ?? "Mac")
                        .font(.system(size: 15, weight: .medium))
                        .foregroundStyle(Palette.ink)
                        .lineLimit(1)
                    if let host = app.paired?.endpoint.tunnelHost ?? app.paired?.endpoint.host {
                        Text(host)
                            .font(.system(size: 12.5))
                            .foregroundStyle(Palette.faint)
                            .lineLimit(1)
                    }
                }
                Spacer()
                Button("重新配对") { confirmUnpair = true }
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(Palette.primaryActive)
                    .accessibilityIdentifier("macRepair")
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.hairline))

            if app.watchInstalled || app.watchAsked {
                HStack {
                    Text(app.watchAsked ? "Apple Watch 连不上" : "Apple Watch")
                        .font(.system(size: 15))
                        .foregroundStyle(Palette.ink)
                        .lineLimit(1)
                    Spacer()
                    Button("重新配对") { Task { await app.connectWatch() } }
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(Palette.primaryActive)
                        .accessibilityIdentifier("watchRepair")
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
                .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.hairline))
            }
        }
    }
}
