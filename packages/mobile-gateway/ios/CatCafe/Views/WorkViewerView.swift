import AVFoundation
import AVKit
import CatCafeKit
import os
import SwiftUI
import UIKit
import UniformTypeIdentifiers
import WebKit

/// v6 Screen 8: full-screen work viewer for HTML pages, images, and videos.
/// Supports revision switching, inline HTML selection annotations with red numbered pins,
/// quoting selections into the work's conversation, on-demand video streaming (cover first,
/// zero auto-download), and a bottom bar that raises the source conversation sheet.
struct WorkViewerScreen: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss

    let work: PresentedWork

    @State private var detail: WorkDetail?
    @State private var activeRevision: Int
    @State private var htmlContent: String?
    @State private var imageContent: UIImage?
    @State private var contentLoading = false
    @State private var contentError: String?
    @State private var loadGeneration = 0

    @State private var annotations: [WorkAnnotation] = []
    @State private var showAnnotationsList = false
    @State private var focusedAnnotation: WorkAnnotation?
    @State private var scrollToPinId: String?

    @State private var pendingSelection: WebSelectionPayload?
    @State private var showChatSheet = false
    @State private var videoPlaying = false
    @State private var toast: String?

    init(work: PresentedWork) {
        self.work = work
        _activeRevision = State(initialValue: max(1, work.ownerRevision))
    }

    private var effectiveTitle: String { detail?.title ?? work.title }
    private var effectiveKind: WorkMediaKind { detail?.kind ?? work.kind }
    private func revisionTitle(_ revision: Int) -> String {
        app.todo.t("worksPanelCopy.version", args: [.int(revision)])
    }
    private var effectiveMime: String { detail?.mime ?? work.mime ?? "application/octet-stream" }
    private var effectiveCoverSrc: String? { detail?.coverSrc ?? work.coverSrc }
    private var effectiveThreadId: String? { detail?.threadId ?? work.threadId }
    private var effectiveThreadTitle: String {
        if let t = detail?.threadTitle, !t.isEmpty { return t }
        if let t = work.threadTitle, !t.isEmpty { return t }
        if let tid = effectiveThreadId, let known = app.knownConversation(tid) { return known.title }
        return "来源对话"
    }
    private var effectiveCat: CatRef? { detail?.cat ?? work.cat }
    private var revisions: [Int] {
        if let list = detail?.revisions, !list.isEmpty { return list }
        return Array(1...max(1, activeRevision))
    }

    var body: some View {
        VStack(spacing: 0) {
            topBar
            OfflineBar()
            contentStage
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            bottomChatBar
        }
        .background(Palette.surface1.ignoresSafeArea())
        .toast($toast)
        .task(id: activeRevision) {
            await loadAll(revision: activeRevision)
        }
        .sheet(item: $pendingSelection) { selection in
            AnnotationComposerSheet(
                workTitle: effectiveTitle,
                revision: activeRevision,
                selection: selection
            ) { bodyText, operationId in
                try await submitAnnotation(selection: selection, body: bodyText, operationId: operationId)
            }
            .presentationDetents([.medium])
            .presentationDragIndicator(.visible)
        }
        .onChange(of: app.workChatConversationId) { _, next in
            if next == nil && showChatSheet {
                showChatSheet = false
            }
        }
        .sheet(isPresented: $showAnnotationsList) {
            AnnotationsListSheet(
                annotations: annotations,
                revision: activeRevision,
                canJumpToPin: effectiveKind == .html
            ) { ann in
                showAnnotationsList = false
                if effectiveKind == .html {
                    scrollToPinId = ann.id
                    focusedAnnotation = ann
                } else {
                    focusedAnnotation = ann
                }
            }
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .sheet(item: $focusedAnnotation) { ann in
            AnnotationDetailSheet(annotation: ann, canQuoteToChat: effectiveThreadId != nil) {
                let quoteText = ann.quote.isEmpty ? ann.body : ann.quote
                focusedAnnotation = nil
                quoteIntoConversation(excerpt: quoteText)
            }
            .presentationDetents([.fraction(0.38), .medium])
            .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showChatSheet, onDismiss: {
            app.workChatConversationId = nil
        }) {
            if let tid = effectiveThreadId {
                WorkConversationSheet(conversationId: tid, title: effectiveThreadTitle) {
                    showChatSheet = false
                }
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
                .onAppear {
                    app.workChatConversationId = tid
                }
            }
        }
        .onDisappear {
            videoPlaying = false
            app.workChatConversationId = nil
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("workViewer")
    }

    // MARK: Top Bar

    private var topBar: some View {
        HStack(spacing: 10) {
            Button {
                videoPlaying = false
                app.presentedWork = nil
                dismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(Palette.ink)
                    .frame(width: 36, height: 36)
                    .background(Palette.canvas, in: Circle())
                    .overlay(Circle().strokeBorder(Palette.hairline))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(app.todo.t("worksPanelCopy.close"))
            .accessibilityIdentifier("workViewerClose")

            Spacer(minLength: 4)

            VStack(spacing: 2) {
                Text(effectiveTitle)
                    .font(.system(size: 14.5, weight: .semibold))
                    .foregroundStyle(Palette.ink)
                    .lineLimit(1)

                if revisions.count > 1 {
                    Menu {
                        ForEach(revisions.reversed(), id: \.self) { rev in
                            Button {
                                guard rev != activeRevision else { return }
                                videoPlaying = false
                                activeRevision = rev
                            } label: {
                                if rev == activeRevision {
                                    Label(revisionTitle(rev), systemImage: "checkmark")
                                } else {
                                    Text(revisionTitle(rev))
                                }
                            }
                            .accessibilityAddTraits(rev == activeRevision ? .isSelected : [])
                        }
                    } label: {
                        HStack(spacing: 3) {
                            Text(revisionTitle(activeRevision))
                                .font(.system(size: 12, weight: .medium))
                            Image(systemName: "chevron.down")
                                .font(.system(size: 9.5, weight: .semibold))
                        }
                        .foregroundStyle(Palette.primaryActive)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 2)
                        .background(Palette.primarySoft.opacity(0.65), in: Capsule())
                    }
                    .accessibilityIdentifier("workRevisionMenu")
                } else {
                    Text(verbatim: "\(app.todo.t(effectiveKind.copyKey)) · \(revisionTitle(activeRevision))")
                        .font(.system(size: 12))
                        .foregroundStyle(Palette.muted)
                        .accessibilityIdentifier("workViewerMetadata")
                }
            }
            .frame(maxWidth: 230)

            Spacer(minLength: 4)

            Menu {
                Button("全部批注（\(annotations.count)）", systemImage: "pin") {
                    showAnnotationsList = true
                }
                if let tid = effectiveThreadId {
                    Button("在对话中打开", systemImage: "bubble.left.and.bubble.right") {
                        videoPlaying = false
                        let title = effectiveThreadTitle
                        app.presentedWork = nil
                        dismiss()
                        app.open(conversationId: tid, title: title)
                    }
                }
                Button("刷新", systemImage: "arrow.clockwise") {
                    Task { await loadAll(revision: activeRevision) }
                }
            } label: {
                Image(systemName: "ellipsis")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(Palette.ink)
                    .frame(width: 36, height: 36)
                    .background(Palette.canvas, in: Circle())
                    .overlay(Circle().strokeBorder(Palette.hairline))
            }
            .accessibilityLabel("更多操作")
            .accessibilityIdentifier("workViewerMore")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(Palette.surface1)
        .overlay(alignment: .bottom) { Rectangle().fill(Palette.hairline).frame(height: 1) }
    }

    // MARK: Main Content Stage

    @ViewBuilder
    private var contentStage: some View {
        switch effectiveKind {
        case .html:
            htmlStage
        case .image:
            imageStage
        case .video:
            videoStage
        }
    }

    @ViewBuilder
    private var htmlStage: some View {
        if let html = htmlContent {
            ZStack(alignment: .topTrailing) {
                HTMLWorkWebView(
                    html: html,
                    revisionKey: "\(work.contentRef)#\(activeRevision)",
                    annotations: annotations,
                    scrollToPinId: $scrollToPinId,
                    onAnnotate: { selection in
                        pendingSelection = selection
                    },
                    onQuoteToChat: { selection in
                        quoteIntoConversation(excerpt: selection.quote)
                    },
                    onPinTap: { annId in
                        if let match = annotations.first(where: { $0.id == annId }) {
                            focusedAnnotation = match
                        }
                    }
                )
                .background(Color.white)

                if !annotations.isEmpty {
                    Button {
                        showAnnotationsList = true
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "pin.fill")
                                .font(.system(size: 11, weight: .semibold))
                            Text("\(annotations.count)")
                                .font(.system(size: 12, weight: .bold).monospacedDigit())
                        }
                        .foregroundStyle(.white)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Palette.critical, in: Capsule())
                        .shadow(color: Color.black.opacity(0.18), radius: 4, y: 2)
                    }
                    .buttonStyle(.plain)
                    .padding(.top, 12)
                    .padding(.trailing, 12)
                    .accessibilityLabel("查看 \(annotations.count) 条批注")
                    .accessibilityIdentifier("workPinsBadge")
                }
            }
        } else if contentLoading {
            loadingView("正在打开网页作品…")
        } else if let contentError {
            errorView(contentError)
        } else {
            loadingView("准备中…")
        }
    }

    @ViewBuilder
    private var imageStage: some View {
        if let image = imageContent {
            WorkZoomableImage(image: image)
                .background(Palette.surface2)
        } else if contentLoading {
            loadingView("正在加载图片…")
        } else if let contentError {
            errorView(contentError)
        } else {
            loadingView("准备中…")
        }
    }

    @ViewBuilder
    private var videoStage: some View {
        if videoPlaying, let client = app.client {
            GatewayVideoPlayerView(
                client: client,
                contentRef: work.contentRef,
                revision: activeRevision,
                mimeType: effectiveMime
            ) { errText in
                videoPlaying = false
                toast = errText
            }
            .id("vid-\(work.contentRef)-\(activeRevision)")
            .background(Color.black)
        } else {
            // Cover poster first: zero automatic video download until the owner taps Play.
            ZStack {
                Color.black
                if let coverSrc = effectiveCoverSrc, case .loaded(let img)? = app.pictures.state(for: coverSrc) {
                    Image(uiImage: img)
                        .resizable()
                        .aspectRatio(contentMode: .fit)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    VStack(spacing: 10) {
                        Image(systemName: "film")
                            .font(.system(size: 40, weight: .light))
                            .foregroundStyle(.white.opacity(0.45))
                        Text(effectiveTitle)
                            .font(.system(size: 15, weight: .medium))
                            .foregroundStyle(.white.opacity(0.75))
                            .lineLimit(2)
                            .padding(.horizontal, 28)
                    }
                }

                Button {
                    videoPlaying = true
                } label: {
                    VStack(spacing: 10) {
                        Circle()
                            .fill(Color.black.opacity(0.62))
                            .frame(width: 72, height: 72)
                            .overlay(Circle().strokeBorder(Color.white.opacity(0.35), lineWidth: 1.5))
                            .overlay {
                                Image(systemName: "play.fill")
                                    .font(.system(size: 28, weight: .bold))
                                    .foregroundStyle(.white)
                                    .offset(x: 2.5)
                            }
                        Text("点一下开始播放")
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(.white.opacity(0.92))
                            .padding(.horizontal, 12)
                            .padding(.vertical, 5)
                            .background(Color.black.opacity(0.55), in: Capsule())
                    }
                }
                .buttonStyle(.plain)
                .accessibilityLabel("开始播放视频")
                .accessibilityIdentifier("workVideoPlayButton")
            }
            .task(id: effectiveCoverSrc) {
                if let coverSrc = effectiveCoverSrc, !coverSrc.isEmpty {
                    await app.pictures.load(coverSrc)
                }
            }
        }
    }

    private func loadingView(_ label: String) -> some View {
        VStack(spacing: 10) {
            ProgressView()
            Text(label)
                .font(.system(size: 14))
                .foregroundStyle(Palette.muted)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func errorView(_ message: String) -> some View {
        VStack(spacing: 12) {
            Image(systemName: "exclamationmark.triangle")
                .font(.system(size: 26))
                .foregroundStyle(Palette.warning)
            Text(message)
                .font(.system(size: 14))
                .foregroundStyle(Palette.muted)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 24)
            Button("再试一次") {
                Task { await loadAll(revision: activeRevision) }
            }
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(Palette.primary)
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .background(Palette.primarySoft, in: Capsule())
            .buttonStyle(.plain)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: Bottom Chat Strip

    private var bottomChatBar: some View {
        let canOpenChat = effectiveThreadId != nil
        return Button {
            guard canOpenChat else { return }
            showChatSheet = true
        } label: {
            HStack(spacing: 10) {
                if let cat = effectiveCat {
                    AvatarView(cat: cat, size: 28, ring: false)
                } else {
                    Image(systemName: "bubble.left.and.bubble.right.fill")
                        .font(.system(size: 13))
                        .foregroundStyle(Palette.primary)
                        .frame(width: 28, height: 28)
                        .background(Palette.primarySoft, in: Circle())
                }

                VStack(alignment: .leading, spacing: 1) {
                    Text(canOpenChat ? "聊这件作品 · \(effectiveThreadTitle)" : "暂无来源对话")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(canOpenChat ? Palette.ink : Palette.faint)
                        .lineLimit(1)
                    if effectiveKind == .html {
                        Text("长按选字可批注或引用到对话")
                            .font(.system(size: 11.5))
                            .foregroundStyle(Palette.faint)
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 4)

                if !annotations.isEmpty {
                    Text("\(annotations.count) 条批注")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(Palette.criticalText)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Palette.criticalSoft, in: Capsule())
                }

                if canOpenChat {
                    Image(systemName: "chevron.up")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(Palette.muted)
                        .frame(width: 28, height: 28)
                        .background(Palette.surface2, in: Circle())
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(Palette.canvas)
            .overlay(alignment: .top) { Rectangle().fill(Palette.hairline).frame(height: 1) }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!canOpenChat)
        .gesture(
            DragGesture(minimumDistance: 16).onEnded { value in
                if canOpenChat && value.translation.height < -24 {
                    showChatSheet = true
                }
            }
        )
        .accessibilityIdentifier("workBottomChatBar")
    }

    // MARK: Data Loading & Actions

    private func loadAll(revision: Int) async {
        guard let client = app.client else { return }
        loadGeneration += 1
        let gen = loadGeneration
        contentLoading = true
        contentError = nil
        htmlContent = nil
        imageContent = nil
        annotations = []

        defer {
            if gen == loadGeneration { contentLoading = false }
        }

        // 1. Metadata & revisions list (passes threadId & kind so HTML works route via /api/works/command).
        var loadedDetail: WorkDetail?
        do {
            let fetched = try await client.workDetail(
                work.contentRef,
                revision: revision,
                threadId: effectiveThreadId,
                kind: effectiveKind
            )
            guard app.isCurrent(client), gen == loadGeneration else { return }
            detail = fetched
            loadedDetail = fetched
        } catch is CancellationError {
            return
        } catch {
            guard app.isCurrent(client), gen == loadGeneration else { return }
            app.handle(error)
            if detail == nil {
                contentError = "没能读取作品详情：\(AppModel.describe(error))"
                return
            }
        }

        let kind = loadedDetail?.kind ?? effectiveKind
        let tid = loadedDetail?.threadId ?? effectiveThreadId

        // 2. Load read-only annotations in parallel with HTML/image content (never auto-downloads video!).
        async let annotationsTask: WorkAnnotationsResponse? = {
            try? await client.workAnnotations(work.contentRef, revision: revision, threadId: tid, kind: kind)
        }()

        switch kind {
        case .html:
            do {
                let (data, _) = try await client.workContent(work.contentRef, revision: revision, threadId: tid, kind: .html)
                guard app.isCurrent(client), gen == loadGeneration else { return }
                if let text = String(data: data, encoding: .utf8) ?? String(data: data, encoding: .isoLatin1) {
                    htmlContent = text
                } else {
                    contentError = "这份网页内容无法解码"
                }
            } catch is CancellationError {
                return
            } catch {
                guard app.isCurrent(client), gen == loadGeneration else { return }
                app.handle(error)
                contentError = "没能打开这份网页：\(AppModel.describe(error))"
            }

        case .image:
            do {
                let (data, _) = try await client.workContent(work.contentRef, revision: revision, threadId: tid, kind: .image)
                guard app.isCurrent(client), gen == loadGeneration else { return }
                if let image = UIImage(data: data) {
                    imageContent = image
                } else {
                    contentError = "这张图片无法解码"
                }
            } catch is CancellationError {
                return
            } catch {
                guard app.isCurrent(client), gen == loadGeneration else { return }
                app.handle(error)
                contentError = "没能打开这张图片：\(AppModel.describe(error))"
            }

        case .video:
            // Video stays on cover poster until user taps Play.
            break
        }

        if let annResp = await annotationsTask, gen == loadGeneration {
            annotations = annResp.annotations
        }
    }

    private func submitAnnotation(selection: WebSelectionPayload, body: String, operationId: String) async throws {
        guard let client = app.client else { throw GatewayError.notPaired }
        let resp = try await client.createWorkAnnotation(
            work.contentRef,
            revision: activeRevision,
            threadId: effectiveThreadId,
            kind: effectiveKind,
            quote: selection.quote,
            prefix: selection.prefix.isEmpty ? nil : selection.prefix,
            suffix: selection.suffix.isEmpty ? nil : selection.suffix,
            body: body,
            operationId: operationId
        )
        guard app.isCurrent(client) else { return }
        annotations = resp.annotations
        toast = "已记下第 \(resp.annotation?.index ?? resp.annotations.count) 条批注"
    }

    private func quoteIntoConversation(excerpt: String) {
        guard let tid = effectiveThreadId else {
            toast = "这件作品没有关联的来源对话"
            return
        }
        let store = app.store(for: tid)
        if store.conversation == nil {
            if let known = app.knownConversation(tid) {
                app.seed(known)
            } else {
                app.seed(Conversation(id: tid, title: effectiveThreadTitle, cat: effectiveCat, status: ConversationStatus(kind: .idle, text: "")))
            }
        }
        store.insertWorkQuote(workTitle: effectiveTitle, revision: activeRevision, excerpt: excerpt)
        showChatSheet = true
    }
}

// MARK: - HTML Work WKWebView + Native Selection Menu + Red Numbered Pins

struct WebSelectionPayload: Identifiable, Equatable {
    let id = UUID()
    let quote: String
    let prefix: String
    let suffix: String
}

/// Subclass of `WKWebView` that inserts 「批注」 and 「引用到对话」 beside 「拷贝」 in the native iOS edit menu.
final class AnnotatableWKWebView: WKWebView {
    var onAnnotateSelection: (() -> Void)?
    var onQuoteSelection: (() -> Void)?

    override func buildMenu(with builder: any UIMenuBuilder) {
        super.buildMenu(with: builder)
        // iOS text selection callout bar uses `.context` (WWDC22 10071).
        guard builder.system == .context else { return }
        let annotate = UIAction(title: "批注", image: UIImage(systemName: "pin.fill")) { [weak self] _ in
            self?.onAnnotateSelection?()
        }
        let quote = UIAction(title: "引用到对话", image: UIImage(systemName: "quote.bubble")) { [weak self] _ in
            self?.onQuoteSelection?()
        }
        let menu = UIMenu(title: "", options: .displayInline, children: [annotate, quote])
        if builder.menu(for: .standardEdit) != nil {
            builder.insertSibling(menu, beforeMenu: .standardEdit)
        } else {
            builder.insertChild(menu, atStartOfMenu: .root)
        }
    }
}

private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: (any WKScriptMessageHandler)?
    init(_ target: any WKScriptMessageHandler) { self.target = target }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

struct HTMLWorkWebView: UIViewRepresentable {
    let html: String
    let revisionKey: String
    let annotations: [WorkAnnotation]
    @Binding var scrollToPinId: String?
    var onAnnotate: (WebSelectionPayload) -> Void
    var onQuoteToChat: (WebSelectionPayload) -> Void
    var onPinTap: (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> AnnotatableWKWebView {
        let controller = WKUserContentController()
        let script = WKUserScript(source: Self.bridgeScript, injectionTime: .atDocumentEnd, forMainFrameOnly: true)
        controller.addUserScript(script)
        controller.add(WeakScriptMessageHandler(context.coordinator), name: "catcafe")

        let config = WKWebViewConfiguration()
        config.userContentController = controller
        config.allowsInlineMediaPlayback = true

        let webView = AnnotatableWKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = .white
        webView.scrollView.contentInsetAdjustmentBehavior = .automatic
        webView.onAnnotateSelection = { [weak coordinator = context.coordinator, weak webView] in
            guard let coordinator, let webView else { return }
            coordinator.extractSelection(in: webView, action: .annotate)
        }
        webView.onQuoteSelection = { [weak coordinator = context.coordinator, weak webView] in
            guard let coordinator, let webView else { return }
            coordinator.extractSelection(in: webView, action: .quote)
        }

        context.coordinator.loadedKey = revisionKey
        context.coordinator.loadedHTML = html
        webView.load(Data(html.utf8), mimeType: "text/html", characterEncodingName: "utf-8", baseURL: URL(string: "about:blank")!)
        return webView
    }

    func updateUIView(_ webView: AnnotatableWKWebView, context: Context) {
        let c = context.coordinator
        c.parent = self
        if c.loadedKey != revisionKey || c.loadedHTML != html {
            c.loadedKey = revisionKey
            c.loadedHTML = html
            c.isReady = false
            webView.load(Data(html.utf8), mimeType: "text/html", characterEncodingName: "utf-8", baseURL: URL(string: "about:blank")!)
        } else if c.isReady {
            c.syncPins(in: webView, annotations: annotations)
            if let pinId = scrollToPinId {
                c.scrollToPin(pinId, in: webView)
                DispatchQueue.main.async { self.scrollToPinId = nil }
            }
        }
    }

    static func dismantleUIView(_ webView: AnnotatableWKWebView, coordinator: Coordinator) {
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "catcafe")
        webView.navigationDelegate = nil
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        enum SelectionAction { case annotate, quote }

        var parent: HTMLWorkWebView
        var loadedKey: String = ""
        var loadedHTML: String = ""
        var isReady = false
        private var lastPinsHash: Int?

        init(_ parent: HTMLWorkWebView) { self.parent = parent }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            isReady = true
            lastPinsHash = nil
            syncPins(in: webView, annotations: parent.annotations)
        }

        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
            if navigationAction.navigationType == .linkActivated, let url = navigationAction.request.url {
                if url.scheme == "http" || url.scheme == "https" {
                    UIApplication.shared.open(url)
                }
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.name == "catcafe",
                  let dict = message.body as? [String: Any],
                  let type = dict["type"] as? String else { return }
            if type == "pinTap", let id = dict["id"] as? String {
                Task { @MainActor in self.parent.onPinTap(id) }
            }
        }

        func extractSelection(in webView: WKWebView, action: SelectionAction) {
            webView.evaluateJavaScript("window.__catcafeExtractSelection && window.__catcafeExtractSelection()") { [weak self] result, _ in
                guard let self, let dict = result as? [String: Any],
                      let quote = dict["quote"] as? String, !quote.isEmpty else { return }
                let prefix = dict["prefix"] as? String ?? ""
                let suffix = dict["suffix"] as? String ?? ""
                let payload = WebSelectionPayload(quote: quote, prefix: prefix, suffix: suffix)
                Task { @MainActor in
                    switch action {
                    case .annotate: self.parent.onAnnotate(payload)
                    case .quote: self.parent.onQuoteToChat(payload)
                    }
                }
            }
        }

        func syncPins(in webView: WKWebView, annotations: [WorkAnnotation]) {
            let hash = annotations.hashValue
            guard hash != lastPinsHash else { return }
            lastPinsHash = hash
            struct PinPayload: Encodable {
                let id: String
                let index: Int
                let quote: String
                let prefix: String
                let suffix: String
                let resolved: Bool
            }
            let payload = annotations.map {
                PinPayload(id: $0.id, index: $0.index, quote: $0.quote, prefix: $0.prefix ?? "", suffix: $0.suffix ?? "", resolved: $0.resolved)
            }
            guard let data = try? JSONEncoder().encode(payload),
                  let json = String(data: data, encoding: .utf8) else { return }
            webView.evaluateJavaScript("window.__catcafeRenderPins && window.__catcafeRenderPins(\(json))", completionHandler: nil)
        }

        func scrollToPin(_ id: String, in webView: WKWebView) {
            guard let data = try? JSONEncoder().encode(id), let literal = String(data: data, encoding: .utf8) else { return }
            webView.evaluateJavaScript("window.__catcafeScrollToPin && window.__catcafeScrollToPin(\(literal))", completionHandler: nil)
        }
    }

    private static let bridgeScript = """
    (function() {
      if (window.__catcafeBridgeInstalled) return;
      window.__catcafeBridgeInstalled = true;

      var style = document.createElement('style');
      style.textContent = [
        'body { padding-bottom: 56px !important; -webkit-user-select: text; user-select: text; }',
        '.cc-pin-hl { background: rgba(198, 69, 69, 0.14); border-bottom: 1.5px solid rgba(198, 69, 69, 0.6); border-radius: 2px; }',
        '.cc-pin-hl.cc-pin-flash { background: rgba(198, 69, 69, 0.34); transition: background 0.6s ease; }',
        '.cc-pin-badge { display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; margin-left: 3px; border-radius: 999px; border: 1.5px solid #fff; background: #C64545; color: #fff; font: 700 11px/1 -apple-system, sans-serif; vertical-align: middle; box-shadow: 0 1px 4px rgba(0,0,0,0.22); padding: 0; cursor: pointer; }',
        '.cc-pin-badge.cc-resolved { background: #8A867E; }'
      ].join('\\n');
      document.head && document.head.appendChild(style);

      function collapse(s) {
        return String(s || '').replace(/\\s+/g, ' ').trim();
      }

      var BLOCK_TAGS = {
        ADDRESS: 1, ARTICLE: 1, ASIDE: 1, BLOCKQUOTE: 1, DD: 1, DETAILS: 1, DIALOG: 1, DIV: 1,
        DL: 1, DT: 1, FIELDSET: 1, FIGCAPTION: 1, FIGURE: 1, FOOTER: 1, FORM: 1, H1: 1, H2: 1,
        H3: 1, H4: 1, H5: 1, H6: 1, HEADER: 1, HGROUP: 1, HR: 1, LI: 1, MAIN: 1, NAV: 1, OL: 1,
        P: 1, PRE: 1, SECTION: 1, TABLE: 1, TBODY: 1, TD: 1, TFOOT: 1, TH: 1, THEAD: 1, TR: 1, UL: 1
      };

      // Single canonical text index shared by BOTH selection extraction and pin anchoring:
      // excludes injected `.cc-pin-badge` elements and normalizes block boundaries to a single space
      // so cross-paragraph selections and repeated quotes with existing pins round-trip identically.
      function buildCleanIndex() {
        var chars = [];
        var map = [];
        var lastWasSpace = true;

        function pushSeparator() {
          if (chars.length > 0 && !lastWasSpace) {
            chars.push(' ');
            map.push(null);
            lastWasSpace = true;
          }
        }

        function walk(node) {
          if (!node) return;
          if (node.nodeType === 1) {
            var tag = node.tagName;
            if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return;
            if (node.classList && node.classList.contains('cc-pin-badge')) return;
            if (tag === 'BR') {
              pushSeparator();
              return;
            }
            var isBlock = Boolean(BLOCK_TAGS[tag]);
            if (isBlock) pushSeparator();
            for (var child = node.firstChild; child; child = child.nextSibling) {
              walk(child);
            }
            if (isBlock) pushSeparator();
            return;
          }
          if (node.nodeType === 3) {
            var val = node.nodeValue || '';
            for (var j = 0; j < val.length; j++) {
              var ch = val[j];
              if (/\\s/.test(ch)) {
                if (chars.length > 0 && !lastWasSpace) {
                  chars.push(' ');
                  map.push({ node: node, offset: j });
                  lastWasSpace = true;
                }
              } else {
                chars.push(ch);
                map.push({ node: node, offset: j });
                lastWasSpace = false;
              }
            }
          }
        }

        if (document.body) walk(document.body);
        while (chars.length > 0 && chars[chars.length - 1] === ' ') {
          chars.pop();
          map.pop();
        }
        return { text: chars.join(''), map: map };
      }

      window.__catcafeExtractSelection = function() {
        var sel = window.getSelection();
        if (!sel || sel.rangeCount === 0) return null;
        var range = sel.getRangeAt(0);
        if (range.collapsed) return null;

        var indexed = buildCleanIndex();
        var startIdx = -1;
        var endIdx = -1;
        for (var i = 0; i < indexed.map.length; i++) {
          var pos = indexed.map[i];
          if (!pos) continue;
          try {
            if (range.comparePoint(pos.node, pos.offset) >= 0 && range.comparePoint(pos.node, pos.offset + 1) <= 0) {
              if (startIdx < 0) startIdx = i;
              endIdx = i + 1;
            }
          } catch (_) {}
        }
        if (startIdx < 0 || endIdx <= startIdx) return null;

        // Trim leading/trailing synthetic or whitespace characters from selection bounds.
        while (startIdx < endIdx && indexed.text[startIdx] === ' ') startIdx++;
        while (endIdx > startIdx && indexed.text[endIdx - 1] === ' ') endIdx--;
        if (endIdx <= startIdx) return null;

        var quote = indexed.text.slice(startIdx, endIdx);
        if (!quote) return null;
        if (quote.length > 1000) {
          quote = quote.slice(0, 1000);
          endIdx = startIdx + quote.length;
        }
        var prefix = indexed.text.slice(Math.max(0, startIdx - 64), startIdx).trim();
        var suffix = indexed.text.slice(endIdx, Math.min(indexed.text.length, endIdx + 64)).trim();
        return { quote: quote, prefix: prefix, suffix: suffix };
      };

      function clearPins() {
        document.querySelectorAll('.cc-pin-badge').forEach(function(el) { el.remove(); });
        document.querySelectorAll('.cc-pin-hl').forEach(function(el) {
          var parent = el.parentNode;
          if (!parent) return;
          while (el.firstChild) parent.insertBefore(el.firstChild, el);
          parent.removeChild(el);
          parent.normalize();
        });
      }

      function findQuoteIndex(text, quote, prefix, suffix) {
        if (!quote) return -1;
        var matches = [];
        var pos = 0;
        while ((pos = text.indexOf(quote, pos)) !== -1) {
          matches.push(pos);
          pos += Math.max(1, quote.length);
        }
        if (matches.length === 0) return -1;
        if (matches.length === 1) return matches[0];
        var best = -1;
        var bestScore = -1;
        var tieCount = 0;
        for (var i = 0; i < matches.length; i++) {
          var m = matches[i];
          var score = 0;
          if (prefix) {
            var before = text.slice(Math.max(0, m - prefix.length - 4), m).trim();
            if (before.endsWith(prefix)) {
              score += prefix.length;
            } else if (before.length > 0 && prefix.endsWith(before) && m <= prefix.length + 4) {
              score += before.length;
            }
          }
          if (suffix) {
            var after = text.slice(m + quote.length, m + quote.length + suffix.length + 4).trim();
            if (after.startsWith(suffix)) {
              score += suffix.length;
            } else if (after.length > 0 && suffix.startsWith(after) && (m + quote.length + suffix.length + 4) >= text.length) {
              score += after.length;
            }
          }
          if (score > bestScore) {
            bestScore = score;
            best = m;
            tieCount = 1;
          } else if (score === bestScore) {
            tieCount++;
          }
        }
        // Ambiguous repeated quote without disambiguating context: do not silently jump to the first match.
        if (bestScore <= 0 || tieCount > 1) return -1;
        return best;
      }

      window.__catcafeRenderPins = function(annotations) {
        clearPins();
        if (!Array.isArray(annotations) || annotations.length === 0) return;
        for (var k = 0; k < annotations.length; k++) {
          var ann = annotations[k];
          var quote = collapse(ann.quote);
          if (!quote) continue;
          var indexed = buildCleanIndex();
          var start = findQuoteIndex(indexed.text, quote, collapse(ann.prefix), collapse(ann.suffix));
          if (start < 0) continue;
          var end = Math.min(indexed.map.length - 1, start + quote.length - 1);

          // Group real character positions by text node so cross-paragraph selections highlight cleanly.
          var segments = [];
          for (var idx = start; idx <= end; idx++) {
            var p = indexed.map[idx];
            if (!p) continue;
            var prevSeg = segments.length > 0 ? segments[segments.length - 1] : null;
            if (prevSeg && prevSeg.node === p.node) {
              prevSeg.endOffset = p.offset + 1;
            } else {
              segments.push({ node: p.node, startOffset: p.offset, endOffset: p.offset + 1 });
            }
          }
          if (segments.length === 0) continue;

          try {
            var badge = document.createElement('button');
            badge.type = 'button';
            badge.className = 'cc-pin-badge' + (ann.resolved ? ' cc-resolved' : '');
            badge.setAttribute('data-pin-id', ann.id);
            badge.setAttribute('aria-label', '批注 ' + String(ann.index || (k + 1)));
            badge.textContent = String(ann.index || (k + 1));
            (function(pinId) {
              badge.addEventListener('click', function(ev) {
                ev.preventDefault();
                ev.stopPropagation();
                window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.catcafe &&
                  window.webkit.messageHandlers.catcafe.postMessage({ type: 'pinTap', id: pinId });
              });
            })(ann.id);

            // Wrap segments in reverse order so splitting text nodes never shifts earlier offsets.
            var lastSpan = null;
            for (var s = segments.length - 1; s >= 0; s--) {
              var seg = segments[s];
              var len = (seg.node.nodeValue || '').length;
              var clampedStart = Math.max(0, Math.min(len, seg.startOffset));
              var clampedEnd = Math.max(clampedStart, Math.min(len, seg.endOffset));
              if (clampedEnd <= clampedStart) continue;
              var segRange = document.createRange();
              segRange.setStart(seg.node, clampedStart);
              segRange.setEnd(seg.node, clampedEnd);
              var span = document.createElement('span');
              span.className = 'cc-pin-hl';
              span.setAttribute('data-hl-id', ann.id);
              segRange.surroundContents(span);
              if (!lastSpan) lastSpan = span;
            }
            if (lastSpan) {
              lastSpan.insertAdjacentElement('afterend', badge);
            }
          } catch (_) {}
        }
      };

      window.__catcafeScrollToPin = function(id) {
        var el = document.querySelector('[data-pin-id="' + CSS.escape(id) + '"]') ||
                 document.querySelector('[data-hl-id="' + CSS.escape(id) + '"]');
        if (!el) return;
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        var hl = document.querySelector('[data-hl-id="' + CSS.escape(id) + '"]');
        if (hl) {
          hl.classList.add('cc-pin-flash');
          setTimeout(function() { hl.classList.remove('cc-pin-flash'); }, 900);
        }
      };
    })();
    """
}

// MARK: - Zoomable Image (no swipe-down dismiss)

private struct WorkZoomableImage: UIViewRepresentable {
    let image: UIImage

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> ZoomablePicture.FittingScrollView {
        let scroll = ZoomablePicture.FittingScrollView()
        scroll.delegate = context.coordinator
        scroll.minimumZoomScale = 1
        scroll.maximumZoomScale = 4
        scroll.showsHorizontalScrollIndicator = false
        scroll.showsVerticalScrollIndicator = false
        scroll.contentInsetAdjustmentBehavior = .never
        scroll.backgroundColor = .clear
        scroll.imageView.image = image
        scroll.addSubview(scroll.imageView)

        let doubleTap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.doubleTapped(_:)))
        doubleTap.numberOfTapsRequired = 2
        scroll.addGestureRecognizer(doubleTap)
        return scroll
    }

    func updateUIView(_ scroll: ZoomablePicture.FittingScrollView, context: Context) {
        if scroll.imageView.image !== image {
            scroll.imageView.image = image
            scroll.refit()
        }
    }

    final class Coordinator: NSObject, UIScrollViewDelegate {
        func viewForZooming(in scrollView: UIScrollView) -> UIView? {
            (scrollView as? ZoomablePicture.FittingScrollView)?.imageView
        }

        func scrollViewDidZoom(_ scrollView: UIScrollView) {
            (scrollView as? ZoomablePicture.FittingScrollView)?.centre()
        }

        @objc func doubleTapped(_ gesture: UITapGestureRecognizer) {
            guard let scroll = gesture.view as? ZoomablePicture.FittingScrollView else { return }
            if scroll.zoomScale > scroll.minimumZoomScale + 0.01 {
                scroll.setZoomScale(scroll.minimumZoomScale, animated: true)
            } else {
                let pt = gesture.location(in: scroll.imageView)
                let scale: CGFloat = 2.5
                let size = CGSize(width: scroll.bounds.width / scale, height: scroll.bounds.height / scale)
                scroll.zoom(to: CGRect(x: pt.x - size.width / 2, y: pt.y - size.height / 2, width: size.width, height: size.height), animated: true)
            }
        }
    }
}

// MARK: - Authenticated Range-206 Video Player

/// Streams video bytes on-demand via `GatewayClient.workContent(..., range:)` so both pinned LAN TLS
/// and Bearer authentication work seamlessly with native `AVPlayerViewController` seeking.
private final class GatewayVideoResourceLoader: NSObject, AVAssetResourceLoaderDelegate, @unchecked Sendable {
    private struct State {
        var inFlight: [ObjectIdentifier: Task<Void, Never>] = [:]
        var totalLength: Int64?
        var resolvedContentType: String?
    }

    private let client: GatewayClient
    private let contentRef: String
    private let revision: Int
    private let mimeType: String
    private let onError: @Sendable (String) -> Void
    private let state = OSAllocatedUnfairLock(initialState: State())

    init(client: GatewayClient, contentRef: String, revision: Int, mimeType: String, onError: @escaping @Sendable (String) -> Void) {
        self.client = client
        self.contentRef = contentRef
        self.revision = revision
        self.mimeType = mimeType
        self.onError = onError
    }

    func cancelAll() {
        let tasks = state.withLock { s -> [Task<Void, Never>] in
            let all = Array(s.inFlight.values)
            s.inFlight.removeAll()
            return all
        }
        for task in tasks { task.cancel() }
    }

    func resourceLoader(_ resourceLoader: AVAssetResourceLoader, shouldWaitForLoadingOfRequestedResource loadingRequest: AVAssetResourceLoadingRequest) -> Bool {
        let key = ObjectIdentifier(loadingRequest)
        let task = Task { [weak self] in
            guard let self else { return }
            defer {
                _ = self.state.withLock { $0.inFlight.removeValue(forKey: key) }
            }
            await self.fulfill(loadingRequest)
        }
        state.withLock { $0.inFlight[key] = task }
        return true
    }

    func resourceLoader(_ resourceLoader: AVAssetResourceLoader, didCancel loadingRequest: AVAssetResourceLoadingRequest) {
        let key = ObjectIdentifier(loadingRequest)
        let task = state.withLock { $0.inFlight.removeValue(forKey: key) }
        task?.cancel()
    }

    private func fulfill(_ loadingRequest: AVAssetResourceLoadingRequest) async {
        do {
            if let info = loadingRequest.contentInformationRequest {
                var (total, contentType) = state.withLock { ($0.totalLength, $0.resolvedContentType) }
                if total == nil {
                    let (data, response) = try await client.workContent(contentRef, revision: revision, kind: .video, range: "bytes=0-1")
                    guard !Task.isCancelled else { return }
                    let parsed = Self.parseTotalLength(from: response) ?? Int64(data.count)
                    let uti = Self.uti(for: response.mimeType ?? mimeType)
                    state.withLock {
                        $0.totalLength = parsed
                        $0.resolvedContentType = uti
                    }
                    total = parsed
                    contentType = uti
                }
                info.contentType = contentType ?? UTType.mpeg4Movie.identifier
                info.isByteRangeAccessSupported = true
                if let total { info.contentLength = total }
            }

            if let dataReq = loadingRequest.dataRequest {
                let start = dataReq.currentOffset
                let knownTotal = state.withLock { $0.totalLength }
                let requestedEnd: Int64
                if dataReq.requestsAllDataToEndOfResource, let knownTotal {
                    requestedEnd = max(start, knownTotal - 1)
                } else {
                    requestedEnd = start + Int64(max(1, dataReq.requestedLength)) - 1
                }
                // Stream in bounded chunks (1 MiB) so scrubbing stays responsive and RAM stays low.
                let chunkLimit: Int64 = 1_048_576
                var cursor = start
                while cursor <= requestedEnd {
                    guard !Task.isCancelled else { return }
                    let chunkEnd = min(requestedEnd, cursor + chunkLimit - 1)
                    let (chunk, response) = try await client.workContent(
                        contentRef,
                        revision: revision,
                        kind: .video,
                        range: "bytes=\(cursor)-\(chunkEnd)"
                    )
                    guard !Task.isCancelled else { return }
                    if let parsed = Self.parseTotalLength(from: response) {
                        state.withLock { if $0.totalLength == nil { $0.totalLength = parsed } }
                    }
                    if chunk.isEmpty { break }
                    dataReq.respond(with: chunk)
                    cursor += Int64(chunk.count)
                    if response.statusCode == 200 { break }
                    if let total = state.withLock({ $0.totalLength }), cursor >= total { break }
                }
            }

            guard !Task.isCancelled else { return }
            loadingRequest.finishLoading()
        } catch is CancellationError {
            return
        } catch {
            loadingRequest.finishLoading(with: error)
            onError("视频加载中断：\(error.localizedDescription)")
        }
    }

    private static func parseTotalLength(from response: HTTPURLResponse) -> Int64? {
        if let range = response.value(forHTTPHeaderField: "Content-Range"),
           let slash = range.lastIndex(of: "/") {
            let totalStr = String(range[range.index(after: slash)...]).trimmingCharacters(in: .whitespaces)
            if let total = Int64(totalStr), total > 0 { return total }
        }
        if let lenStr = response.value(forHTTPHeaderField: "Content-Length"),
           let len = Int64(lenStr), len > 0 {
            return len
        }
        return nil
    }

    private static func uti(for mime: String) -> String {
        let base = mime.split(separator: ";").first.map { String($0).trimmingCharacters(in: .whitespaces).lowercased() } ?? ""
        if let ut = UTType(mimeType: base) { return ut.identifier }
        return UTType.mpeg4Movie.identifier
    }
}

private struct GatewayVideoPlayerView: UIViewControllerRepresentable {
    let client: GatewayClient
    let contentRef: String
    let revision: Int
    let mimeType: String
    let onError: (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIViewController(context: Context) -> AVPlayerViewController {
        let vc = AVPlayerViewController()
        vc.showsPlaybackControls = true
        vc.allowsPictureInPicturePlayback = false

        let loader = GatewayVideoResourceLoader(
            client: client,
            contentRef: contentRef,
            revision: revision,
            mimeType: mimeType
        ) { message in
            Task { @MainActor in onError(message) }
        }
        let ext = mimeType.lowercased().contains("quicktime") ? "mov" : "mp4"
        let customURL = URL(string: "catcafe-work://video/\(revision).\(ext)")!
        let asset = AVURLAsset(url: customURL)
        asset.resourceLoader.setDelegate(loader, queue: DispatchQueue(label: "catcafe.video.avloader"))
        let item = AVPlayerItem(asset: asset)
        let player = AVPlayer(playerItem: item)
        vc.player = player
        context.coordinator.loader = loader
        context.coordinator.player = player
        player.play()
        return vc
    }

    func updateUIViewController(_ uiViewController: AVPlayerViewController, context: Context) {}

    static func dismantleUIViewController(_ uiViewController: AVPlayerViewController, coordinator: Coordinator) {
        coordinator.player?.pause()
        coordinator.player?.replaceCurrentItem(with: nil)
        uiViewController.player = nil
        coordinator.loader?.cancelAll()
        coordinator.loader = nil
        coordinator.player = nil
    }

    final class Coordinator {
        var loader: GatewayVideoResourceLoader?
        var player: AVPlayer?
    }
}

// MARK: - Annotation Sheets

private struct AnnotationComposerSheet: View {
    @Environment(\.dismiss) private var dismiss
    let workTitle: String
    let revision: Int
    let selection: WebSelectionPayload
    let onSubmit: (String, String) async throws -> Void

    @State private var draft = AnnotationSubmissionDraft()
    @State private var errorMessage: String?
    @FocusState private var inputFocused: Bool

    private var lockedTextBinding: Binding<String> {
        Binding(
            get: { draft.text },
            set: { draft.setText($0) }
        )
    }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
                HStack(alignment: .top, spacing: 8) {
                    RoundedRectangle(cornerRadius: 2)
                        .fill(Palette.critical)
                        .frame(width: 3)
                    Text(selection.quote)
                        .font(.system(size: 13.5))
                        .foregroundStyle(Palette.muted)
                        .lineLimit(4)
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))

                TextEditor(text: lockedTextBinding)
                    .font(.system(size: 15.5))
                    .foregroundStyle(Palette.ink)
                    .scrollContentBackground(.hidden)
                    .padding(10)
                    .frame(minHeight: 100)
                    .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Palette.hairline))
                    .disabled(draft.submitting)
                    .opacity(draft.submitting ? 0.65 : 1)
                    .focused($inputFocused)
                    .overlay(alignment: .topLeading) {
                        if draft.text.isEmpty {
                            Text("写下你想改的或想问的…")
                                .font(.system(size: 15.5))
                                .foregroundStyle(Palette.faint)
                                .padding(.horizontal, 15)
                                .padding(.vertical, 18)
                                .allowsHitTesting(false)
                        }
                    }
                    .accessibilityIdentifier("annotationInput")

                if let errorMessage {
                    Text(errorMessage)
                        .font(.system(size: 13))
                        .foregroundStyle(Palette.criticalText)
                }

                Spacer(minLength: 0)
            }
            .padding(16)
            .background(Palette.surface1.ignoresSafeArea())
            .navigationTitle("批注 · 第 \(revision) 版")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("取消") { dismiss() }
                        .disabled(draft.submitting)
                        .accessibilityIdentifier("annotationCancelButton")
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        submit()
                    } label: {
                        if draft.submitting {
                            ProgressView().controlSize(.small)
                        } else {
                            Text("存批注").fontWeight(.semibold)
                        }
                    }
                    .disabled(draft.submitting || draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("annotationSubmitButton")
                }
            }
            .onAppear { inputFocused = true }
            .interactiveDismissDisabled(draft.submitting || !draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
    }

    private func submit() {
        inputFocused = false
        guard let payload = draft.beginSubmit() else { return }
        errorMessage = nil
        Task {
            do {
                try await onSubmit(payload.body, payload.operationId)
                draft.finishSuccess()
                dismiss()
            } catch GatewayError.http(409, "operation_reused", _) {
                draft.finishFailure()
                let current = draft.text
                draft = AnnotationSubmissionDraft(text: current)
                errorMessage = "批注内容已更新，请再点一次「存批注」保存。"
            } catch {
                draft.finishFailure()
                errorMessage = "没能存下批注，文字还在，再点一次重试：\(AppModel.describe(error))"
            }
        }
    }
}

private struct AnnotationsListSheet: View {
    @Environment(\.dismiss) private var dismiss
    let annotations: [WorkAnnotation]
    let revision: Int
    let canJumpToPin: Bool
    let onSelect: (WorkAnnotation) -> Void

    var body: some View {
        NavigationStack {
            Group {
                if annotations.isEmpty {
                    VStack(spacing: 8) {
                        Image(systemName: "pin.slash")
                            .font(.system(size: 26))
                            .foregroundStyle(Palette.faint)
                        Text("第 \(revision) 版还没有批注")
                            .font(.system(size: 15, weight: .medium))
                            .foregroundStyle(Palette.ink)
                        if canJumpToPin {
                            Text("在网页里长按选中文字，点「批注」就能记下红图钉。")
                                .font(.system(size: 13.5))
                                .foregroundStyle(Palette.muted)
                                .multilineTextAlignment(.center)
                                .padding(.horizontal, 28)
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ScrollView {
                        VStack(spacing: 10) {
                            ForEach(annotations) { ann in
                                Button {
                                    onSelect(ann)
                                } label: {
                                    HStack(alignment: .top, spacing: 10) {
                                        Text("\(ann.index)")
                                            .font(.system(size: 12, weight: .bold).monospacedDigit())
                                            .foregroundStyle(.white)
                                            .frame(width: 24, height: 24)
                                            .background(ann.resolved ? Palette.faint : Palette.critical, in: Circle())

                                        VStack(alignment: .leading, spacing: 5) {
                                            if !ann.quote.isEmpty {
                                                Text("「\(ann.quote)」")
                                                    .font(.system(size: 13))
                                                    .foregroundStyle(Palette.muted)
                                                    .lineLimit(2)
                                            }
                                            Text(ann.body)
                                                .font(.system(size: 14.5))
                                                .foregroundStyle(Palette.ink)
                                                .multilineTextAlignment(.leading)
                                            HStack(spacing: 6) {
                                                Text(ann.authorName)
                                                if ann.createdAt > 0 {
                                                    Text("·")
                                                    Text(TimeText.short(ann.createdAt))
                                                }
                                                if ann.resolved {
                                                    Text("· 已处理")
                                                }
                                            }
                                            .font(.system(size: 12))
                                            .foregroundStyle(Palette.faint)
                                        }
                                        Spacer(minLength: 0)
                                        if canJumpToPin {
                                            Image(systemName: "chevron.right")
                                                .font(.system(size: 11, weight: .semibold))
                                                .foregroundStyle(Palette.faint)
                                                .padding(.top, 4)
                                        }
                                    }
                                    .padding(13)
                                    .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
                                    .overlay(RoundedRectangle(cornerRadius: 13, style: .continuous).strokeBorder(Palette.hairline))
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(16)
                    }
                }
            }
            .background(Palette.surface1.ignoresSafeArea())
            .navigationTitle("全部批注（\(annotations.count)）")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("完成") { dismiss() }
                        .accessibilityIdentifier("annotationsDone")
                }
            }
        }
    }
}

private struct AnnotationDetailSheet: View {
    @Environment(\.dismiss) private var dismiss
    let annotation: WorkAnnotation
    let canQuoteToChat: Bool
    let onQuoteToChat: () -> Void

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    HStack(spacing: 8) {
                        Text("\(annotation.index)")
                            .font(.system(size: 12, weight: .bold).monospacedDigit())
                            .foregroundStyle(.white)
                            .frame(width: 24, height: 24)
                            .background(annotation.resolved ? Palette.faint : Palette.critical, in: Circle())
                        Text(annotation.authorName)
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(Palette.ink)
                        if annotation.createdAt > 0 {
                            Text(TimeText.short(annotation.createdAt))
                                .font(.system(size: 12.5))
                                .foregroundStyle(Palette.faint)
                        }
                        Spacer()
                        if annotation.resolved {
                            Text("已处理")
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(Palette.successText)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(Palette.surface2, in: Capsule())
                        }
                    }

                    if !annotation.quote.isEmpty {
                        HStack(alignment: .top, spacing: 8) {
                            RoundedRectangle(cornerRadius: 2).fill(Palette.critical).frame(width: 3)
                            Text(annotation.quote)
                                .font(.system(size: 13.5))
                                .foregroundStyle(Palette.muted)
                        }
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }

                    Text(annotation.body)
                        .font(.system(size: 15.5))
                        .foregroundStyle(Palette.ink)
                        .lineSpacing(4)

                    if canQuoteToChat {
                        Button {
                            onQuoteToChat()
                        } label: {
                            Label("引用到对话里接着聊", systemImage: "quote.bubble")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(Palette.primary)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 10)
                                .background(Palette.primarySoft, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                        }
                        .buttonStyle(.plain)
                        .padding(.top, 4)
                    }
                }
                .padding(16)
            }
            .background(Palette.surface1.ignoresSafeArea())
            .navigationTitle("批注 #\(annotation.index)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("关闭") { dismiss() }
                        .accessibilityIdentifier("annotationDetailDone")
                }
            }
        }
    }
}

private struct WorkConversationSheet: View {
    @Environment(AppModel.self) private var app
    let conversationId: String
    let title: String
    let onClose: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Text(title)
                    .font(.system(size: 15.5, weight: .semibold))
                    .foregroundStyle(Palette.ink)
                    .lineLimit(1)
                Spacer()
                Button("收起") { onClose() }
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(Palette.primary)
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("workChatCollapse")
            }
            .padding(.horizontal, 16)
            .padding(.top, 14)
            .padding(.bottom, 10)
            .background(Palette.surface1)
            .overlay(alignment: .bottom) { Rectangle().fill(Palette.hairline).frame(height: 1) }

            ConversationScreen(
                store: app.store(for: conversationId),
                focusMessageId: nil,
                embeddedInWorkSheet: true
            )
        }
        .background(Palette.surface1.ignoresSafeArea())
    }
}
