import CatCafeKit
import SwiftUI
import UIKit

/// v6 Screen 7: the 「作品」 bottom tab.
/// Lists published HTML pages, images, and videos across conversations with filter pills and search.
/// Tapping any work opens Screen 8 (`WorkViewerScreen`) full-screen.
struct WorksTabView: View {
    @Environment(AppModel.self) private var app
    @State private var filter: WorksFilter = .recent
    @State private var searchOpen = false
    @State private var searchText = ""
    @State private var works: [WorkSummary] = []
    @State private var nextCursor: String?
    @State private var loading = false
    @State private var loadingMore = false
    @State private var errorMessage: String?
    @State private var loadGeneration = 0
    @FocusState private var searchFocused: Bool

    var body: some View {
        VStack(spacing: 0) {
            OfflineBar()
            topBar
            if searchOpen {
                searchBar
                    .transition(.move(edge: .top).combined(with: .opacity))
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text("作品")
                        .font(.system(size: 28, weight: .semibold))
                        .foregroundStyle(Palette.ink)
                        .padding(.horizontal, 4)

                    filterStrip

                    contentBody
                }
                .padding(.horizontal, 16)
                .padding(.top, 4)
                .padding(.bottom, 28)
            }
            .refreshable {
                await loadWorks(reset: true)
            }
            .background(Palette.surface1.ignoresSafeArea())
        }
        .background(Palette.surface1.ignoresSafeArea())
        .toast(Binding(get: { app.toast }, set: { app.toast = $0 }))
        .task(id: queryKey) {
            // Brief debounce while typing search text so we don't flood the gateway.
            if !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                try? await Task.sleep(for: .milliseconds(250))
                guard !Task.isCancelled else { return }
            }
            await loadWorks(reset: true)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("worksTab")
    }

    private var queryKey: String {
        "\(filter.rawValue)|\(searchText.trimmingCharacters(in: .whitespacesAndNewlines))"
    }

    private var topBar: some View {
        HStack(spacing: 12) {
            HeaderCircleButton(systemName: "line.3.horizontal", accessibilityLabel: "打开抽屉", identifier: "drawerButton") {
                searchFocused = false
                withAnimation(.easeOut(duration: 0.22)) { app.drawerOpen = true }
            }
            Spacer()
            HeaderCircleButton(
                systemName: searchOpen ? "xmark" : "magnifyingglass",
                accessibilityLabel: searchOpen ? "收起搜索" : "搜索作品",
                identifier: "worksSearchButton"
            ) {
                withAnimation(.easeOut(duration: 0.2)) {
                    if searchOpen {
                        searchText = ""
                        searchOpen = false
                        searchFocused = false
                    } else {
                        searchOpen = true
                        searchFocused = true
                    }
                }
            }
        }
        .padding(.horizontal, 18)
        .padding(.top, 6)
        .padding(.bottom, 6)
    }

    private var searchBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(Palette.faint)
            TextField("搜作品名、对话或猫猫…", text: $searchText)
                .font(.system(size: 15))
                .foregroundStyle(Palette.ink)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.search)
                .focused($searchFocused)
                .accessibilityIdentifier("worksSearchField")
            if !searchText.isEmpty {
                Button {
                    searchText = ""
                } label: {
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
        .padding(.horizontal, 16)
        .padding(.bottom, 8)
    }

    private var filterStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(WorksFilter.allCases) { item in
                    let active = filter == item
                    Button {
                        guard filter != item else { return }
                        filter = item
                    } label: {
                        Text(item.label)
                            .font(.system(size: 13.5, weight: active ? .semibold : .medium))
                            .foregroundStyle(active ? Palette.canvas : Palette.body)
                            .padding(.horizontal, 13)
                            .padding(.vertical, 7)
                            .background(
                                active ? Palette.primary : Palette.canvas,
                                in: Capsule()
                            )
                            .overlay {
                                if !active {
                                    Capsule().strokeBorder(Palette.hairline)
                                }
                            }
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(active ? .isSelected : [])
                    .accessibilityIdentifier("worksFilter-\(item.rawValue)")
                }
            }
            .padding(.horizontal, 2)
            .padding(.vertical, 2)
        }
    }

    @ViewBuilder
    private var contentBody: some View {
        if loading && works.isEmpty {
            VStack(spacing: 12) {
                ProgressView()
                Text("正在读取作品…")
                    .font(Fonts.rowSub)
                    .foregroundStyle(Palette.muted)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 48)
        } else if let errorMessage, works.isEmpty {
            VStack(spacing: 10) {
                Image(systemName: "wifi.exclamationmark")
                    .font(.system(size: 24))
                    .foregroundStyle(Palette.muted)
                Text(errorMessage)
                    .font(.system(size: 14))
                    .foregroundStyle(Palette.muted)
                    .multilineTextAlignment(.center)
                Button("再试一次") {
                    Task { await loadWorks(reset: true) }
                }
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(Palette.primary)
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .background(Palette.primarySoft, in: Capsule())
                .buttonStyle(.plain)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 44)
        } else if works.isEmpty {
            emptyState
            if nextCursor != nil {
                loadMoreButton(idleTitle: searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "加载更多作品" : "继续往后找",
                               loadingTitle: "正在往后找…")
            }
        } else {
            VStack(spacing: 0) {
                ForEach(Array(works.enumerated()), id: \.element.id) { index, work in
                    if index > 0 {
                        Rectangle()
                            .fill(Palette.hairline)
                            .frame(height: 1)
                            .padding(.leading, 90)
                    }
                    WorkListRow(work: work, nowMs: app.nowMs) {
                        searchFocused = false
                        app.openWork(work)
                    }
                }
            }
            .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Palette.hairline))

            if nextCursor != nil {
                loadMoreButton(idleTitle: searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "加载更多作品" : "继续往后找",
                               loadingTitle: "加载中…")
            }
        }
    }

    private func loadMoreButton(idleTitle: String, loadingTitle: String) -> some View {
        Button {
            Task { await loadWorks(reset: false) }
        } label: {
            HStack(spacing: 8) {
                if loadingMore {
                    ProgressView().controlSize(.small)
                }
                Text(loadingMore ? loadingTitle : idleTitle)
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(Palette.primary)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 12)
            .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Palette.hairline))
        }
        .buttonStyle(.plain)
        .disabled(loadingMore)
        .accessibilityIdentifier("worksLoadMore")
    }

    private var emptyState: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                Image(systemName: emptySymbol)
                    .font(.system(size: 20, weight: .medium))
                    .foregroundStyle(Palette.primary)
                Text(emptyTitle)
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(Palette.ink)
            }
            Text(emptySubtitle)
                .font(.system(size: 14))
                .foregroundStyle(Palette.muted)
                .lineSpacing(4)
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Palette.hairline))
    }

    private var emptySymbol: String {
        if !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return "magnifyingglass" }
        switch filter {
        case .recent: return "square.grid.2x2"
        case .placed: return "pin"
        case .html: return "doc.richtext"
        case .image: return "photo"
        case .video: return "play.rectangle"
        }
    }

    private var emptyTitle: String {
        if !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return nextCursor != nil ? "前几页还没搜到匹配的作品" : "没找到匹配的作品"
        }
        switch filter {
        case .recent: return "还没有作品"
        case .placed: return "首页还没有摆出来的作品"
        case .html: return "还没有网页作品"
        case .image: return "还没有图片作品"
        case .video: return "还没有视频作品"
        }
    }

    private var emptySubtitle: String {
        if !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return nextCursor != nil
                ? "还有更早的作品未搜索，点下方「继续往后找」继续查下一页。"
                : "换个关键词试试，或切回「最近」看看全部作品。"
        }
        return "猫猫画的网页稿、图片和视频都会收在这里，点开就能按版本翻看、划字批注或回到原对话接着聊。"
    }

    private func loadWorks(reset: Bool) async {
        guard let client = app.client else { return }
        if reset {
            loadGeneration += 1
            loading = true
            errorMessage = nil
        } else {
            guard !loadingMore, nextCursor != nil else { return }
            loadingMore = true
        }
        let gen = loadGeneration
        let activeFilter = filter
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        let cursor = reset ? nil : nextCursor
        defer {
            if gen == loadGeneration {
                loading = false
                loadingMore = false
            }
        }
        do {
            let page = try await client.works(filter: activeFilter, cursor: cursor, query: query.isEmpty ? nil : query)
            guard app.isCurrent(client), gen == loadGeneration else { return }
            if reset {
                works = page.works
            } else {
                var seen = Set(works.map(\.contentRef))
                for item in page.works where seen.insert(item.contentRef).inserted {
                    works.append(item)
                }
            }
            nextCursor = page.complete ? nil : page.nextCursor
            errorMessage = nil
        } catch is CancellationError {
            return
        } catch {
            guard app.isCurrent(client), gen == loadGeneration else { return }
            app.handle(error)
            let msg = AppModel.describe(error)
            if reset && works.isEmpty {
                errorMessage = "没能读取作品列表：\(msg)"
            } else {
                app.toast = "没能加载更多作品：\(msg)"
            }
        }
    }
}

// MARK: - Rows & Reusable Work Cards

struct WorkListRow: View {
    let work: WorkSummary
    let nowMs: EpochMs
    let onTap: () -> Void

    var body: some View {
        Button(action: onTap) {
            HStack(spacing: 12) {
                WorkThumbnailView(kind: work.kind, coverSrc: work.coverSrc, width: 64, height: 48)

                VStack(alignment: .leading, spacing: 4) {
                    Text(work.title)
                        .font(.system(size: 15, weight: .medium))
                        .foregroundStyle(Palette.ink)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)

                    HStack(spacing: 5) {
                        if let cat = work.cat {
                            AvatarView(cat: cat, size: 15, ring: false)
                        }
                        Text(subtitleText)
                            .font(.system(size: 12.5))
                            .foregroundStyle(Palette.muted)
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 4)

                HStack(spacing: 6) {
                    if work.currentOwnerRevision > 1 {
                        Text("v\(work.ownerRevision)")
                            .font(.system(size: 11, weight: .semibold).monospacedDigit())
                            .foregroundStyle(Palette.muted)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Palette.surface2, in: Capsule())
                    }
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(Palette.faint)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("workRow-\(work.contentRef)")
    }

    private var subtitleText: String {
        var parts: [String] = [work.kind.label]
        if !work.threadTitle.isEmpty {
            parts.append(work.threadTitle)
        }
        if work.updatedAt > 0 {
            parts.append(TimeText.short(work.updatedAt))
        }
        return parts.joined(separator: " · ")
    }
}

/// Reusable tappable work card used inside conversation messages (`MessageBlock.work`)
/// and inside Task Detail's 「做出来的」 section.
struct WorkCardView: View {
    let title: String
    let kind: WorkMediaKind
    let revision: Int
    let coverSrc: String?
    var subtitleExtra: String? = nil
    var accessibilityId: String? = nil
    let onTap: () -> Void

    var body: some View {
        Button(action: onTap) {
            HStack(spacing: 12) {
                WorkThumbnailView(kind: kind, coverSrc: coverSrc, width: 64, height: 48)

                VStack(alignment: .leading, spacing: 3) {
                    Text(title)
                        .font(.system(size: 14.5, weight: .semibold))
                        .foregroundStyle(Palette.ink)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)

                    HStack(spacing: 4) {
                        Text(metaLine)
                            .font(.system(size: 12.5))
                            .foregroundStyle(Palette.muted)
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 4)

                Image(systemName: "chevron.right")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(Palette.faint)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 13, style: .continuous).strokeBorder(Palette.hairline))
            .shadow(color: Palette.ink.opacity(0.035), radius: 3, y: 1)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(title)，\(metaLine)")
        .accessibilityHint("点开全屏查看作品")
        .accessibilityIdentifier(accessibilityId ?? "workCard-\(title)")
    }

    private var metaLine: String {
        var parts = [kind.label, "第 \(revision) 版"]
        if let subtitleExtra, !subtitleExtra.isEmpty {
            parts.append(subtitleExtra)
        }
        return parts.joined(separator: " · ")
    }
}

/// Compact rounded preview thumbnail for HTML, image, and video works.
/// Never auto-downloads video payloads; only fetches cover images via `PictureCache`.
struct WorkThumbnailView: View {
    @Environment(AppModel.self) private var app
    let kind: WorkMediaKind
    let coverSrc: String?
    var width: CGFloat = 64
    var height: CGFloat = 48

    var body: some View {
        ZStack {
            switch kind {
            case .html:
                htmlPreview
            case .image, .video:
                mediaCoverPreview
            }
        }
        .frame(width: width, height: height)
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Palette.hairline))
        .task(id: coverSrc) {
            if let coverSrc, !coverSrc.isEmpty {
                await app.pictures.load(coverSrc)
            }
        }
    }

    private var htmlPreview: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 2) {
                Circle().fill(Palette.primary.opacity(0.55)).frame(width: 3.5, height: 3.5)
                Circle().fill(Palette.waitingDot.opacity(0.55)).frame(width: 3.5, height: 3.5)
                Circle().fill(Palette.success.opacity(0.55)).frame(width: 3.5, height: 3.5)
                Spacer(minLength: 2)
                Text("HTML")
                    .font(.system(size: 7, weight: .bold))
                    .lineLimit(1)
                    .fixedSize()
                    .foregroundStyle(Palette.primaryActive)
            }
            .padding(.horizontal, 5)
            .padding(.top, 5)

            VStack(alignment: .leading, spacing: 3) {
                RoundedRectangle(cornerRadius: 1.5).fill(Palette.ink.opacity(0.24)).frame(width: width * 0.56, height: 4)
                RoundedRectangle(cornerRadius: 1.5).fill(Palette.faint.opacity(0.25)).frame(width: width * 0.72, height: 3)
                RoundedRectangle(cornerRadius: 1.5).fill(Palette.faint.opacity(0.20)).frame(width: width * 0.44, height: 3)
            }
            .padding(.horizontal, 6)
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(
            LinearGradient(
                colors: [Palette.canvas, Palette.surface2],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )
        )
    }

    @ViewBuilder
    private var mediaCoverPreview: some View {
        let image: UIImage? = {
            guard let coverSrc, !coverSrc.isEmpty else { return nil }
            if case .loaded(let img)? = app.pictures.state(for: coverSrc) { return img }
            return nil
        }()

        ZStack {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
                    .frame(width: width, height: height)
                    .clipped()
            } else {
                Palette.surface2
                Image(systemName: kind == .video ? "film" : "photo")
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(Palette.faint)
            }

            if kind == .video {
                Circle()
                    .fill(Color.black.opacity(0.52))
                    .frame(width: 24, height: 24)
                    .overlay {
                        Image(systemName: "play.fill")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(.white)
                            .offset(x: 1)
                    }
            }
        }
    }
}
