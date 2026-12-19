import CatCafeKit
import SwiftUI
import UIKit

/// Markdown in messages: blocks from CatCafeKit's parser, inline syntax (bold, italic,
/// inline code, links) through AttributedString. Links go through the environment's
/// `openURL`, which the conversation screen routes to in-app links or Safari.
@MainActor
enum MessageText {
    private static var blockCache: [String: [MarkdownBlock]] = [:]
    private static var inlineCache: [String: AttributedString] = [:]

    /// Parsed once per text: the list re-renders on every streamed word.
    static func blocks(_ text: String) -> [MarkdownBlock] {
        if let cached = blockCache[text] { return cached }
        let parsed = MarkdownBlock.parse(text)
        if blockCache.count > 400 { blockCache.removeAll(keepingCapacity: true) }
        blockCache[text] = parsed
        return parsed
    }

    static func inline(_ text: String, cache: Bool = true) -> AttributedString {
        if cache, let cached = inlineCache[text] { return cached }
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        var result = (try? AttributedString(markdown: text, options: options)) ?? AttributedString(text)
        for run in result.runs {
            if run.link != nil {
                result[run.range].foregroundColor = Palette.primaryActive
                result[run.range].underlineStyle = .single
            }
            if run.inlinePresentationIntent?.contains(.code) == true {
                result[run.range].font = .system(size: 14.5, design: .monospaced)
                result[run.range].backgroundColor = Palette.surface3
            }
        }
        if cache {
            if inlineCache.count > 800 { inlineCache.removeAll(keepingCapacity: true) }
            inlineCache[text] = result
        }
        return result
    }

    /// The first sentence, for a folded line (Markdown markers stripped roughly).
    static func firstSentence(_ text: String) -> String {
        let flat = text
            .replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "**", with: "")
            .replacingOccurrences(of: "`", with: "")
            .trimmingCharacters(in: .whitespaces)
        let plain = flat.drop(while: { $0 == "#" || $0 == " " || $0 == "-" || $0 == ">" })
        if let end = plain.firstIndex(where: { "。！？!?".contains($0) }) {
            return String(plain[...end])
        }
        return String(plain)
    }
}

/// Renders a message's Markdown as blocks. `caret` is set while a reply is streaming:
/// a terracotta bar is drawn after the last word.
struct MarkdownView: View {
    @Environment(\.openURL) private var openURL
    let text: String
    var fontSize: CGFloat = 16
    var caret: Bool? = nil
    /// Takes the full width (messages, cards); false hugs the text (bubbles).
    var fill = true
    /// When set on settled (non-streaming) text, uses a read-only `UITextView` so selecting characters
    /// surfaces 「引用回复」 directly beside 「拷贝」 in the native iOS edit menu.
    var onQuote: ((String) -> Void)? = nil

    var body: some View {
        let streaming = caret != nil
        let blocks = streaming ? MarkdownBlock.parse(MarkdownBlock.trimDanglingInline(text)) : MessageText.blocks(text)
        VStack(alignment: .leading, spacing: 9) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { index, block in
                blockView(block, last: index == blocks.count - 1)
            }
            if blocks.isEmpty, let caret { caretText(caret) }
        }
        .frame(maxWidth: fill ? .infinity : nil, alignment: .leading)
        .modifier(TextSelectionFallback(enabled: onQuote == nil || streaming))
    }

    @ViewBuilder private func blockView(_ block: MarkdownBlock, last: Bool) -> some View {
        switch block {
        case .paragraph(let text):
            selectableOrInline(text, fontSize: fontSize, lineSpacing: fontSize * 0.38, weight: .regular, color: Palette.ink, last: last, fillWidth: fill)
        case .heading(let level, let text):
            let size: CGFloat = level <= 1 ? fontSize + 4 : level == 2 ? fontSize + 2 : fontSize + 0.5
            selectableOrInline(text, fontSize: size, lineSpacing: size * 0.25, weight: .semibold, color: Palette.ink, last: last, fillWidth: fill)
                .padding(.top, 2)
        case .listItem(let number, let depth, let text):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                if let number {
                    Text("\(number).")
                        .font(.system(size: fontSize))
                        .monospacedDigit()
                        .foregroundStyle(Palette.muted)
                } else {
                    Text("●")
                        .font(.system(size: fontSize * 0.42))
                        .foregroundStyle(Palette.primary)
                        .baselineOffset(fontSize * 0.18)
                }
                selectableOrInline(text, fontSize: fontSize, lineSpacing: fontSize * 0.32, weight: .regular, color: Palette.ink, last: last, fillWidth: fill)
            }
            .padding(.leading, CGFloat(depth) * 16 + 2)
        case .code(_, let code):
            ScrollView(.horizontal, showsIndicators: false) {
                (Text(code) + (last && caret != nil ? caretText(caret ?? true) : Text("")))
                    .font(.system(size: 13.5, design: .monospaced))
                    .foregroundStyle(Palette.ink)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
            }
            .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Palette.hairline))
        case .quote(let text):
            selectableOrInline(text, fontSize: fontSize - 1, lineSpacing: 4, weight: .regular, color: Palette.body, last: last, fillWidth: fill)
                .padding(.leading, 12)
                .overlay(alignment: .leading) { Rectangle().fill(Palette.hairlineStrong).frame(width: 3) }
        case .rule:
            Rectangle().fill(Palette.hairline).frame(height: 1).padding(.vertical, 4)
        }
    }

    @ViewBuilder
    private func selectableOrInline(
        _ text: String,
        fontSize: CGFloat,
        lineSpacing: CGFloat,
        weight: UIFont.Weight,
        color: Color,
        last: Bool,
        fillWidth: Bool
    ) -> some View {
        if caret == nil, let onQuote {
            let (attr, key) = SelectableAttributed.inlineMarkdown(
                text,
                fontSize: fontSize,
                lineSpacing: lineSpacing,
                weight: weight,
                color: UIColor(color)
            )
            SelectableTextView(
                attributedText: attr,
                cacheKey: key,
                fill: fillWidth,
                onQuote: onQuote,
                onOpenURL: { url in openURL(url) }
            )
        } else {
            inlineText(text, last: last)
                .font(.system(size: fontSize, weight: weight == .semibold ? .semibold : .regular))
                .lineSpacing(lineSpacing)
                .foregroundStyle(color)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func inlineText(_ text: String, last: Bool) -> Text {
        let base = Text(MessageText.inline(text, cache: caret == nil))
        if last, let caret { return base + caretText(caret) }
        return base
    }

    private func caretText(_ on: Bool) -> Text {
        Text(" ▍").foregroundColor(Palette.primary.opacity(on ? 1 : 0.2))
    }
}

private struct TextSelectionFallback: ViewModifier {
    let enabled: Bool

    @ViewBuilder
    func body(content: Content) -> some View {
        if enabled {
            content.textSelection(.enabled)
        } else {
            content
        }
    }
}

struct OwnerBubble: View {
    @Environment(AppModel.self) private var app
    enum Meta: Equatable {
        case none
        case time(EpochMs, delivered: Bool)
        case sending
        case failed(String, notSent: Bool = false)
    }

    let text: String
    let quote: Quote?
    let meta: Meta
    var highlighted = false
    /// Cocoa in the lead presentation, the selected surface in the plain one.
    var fill = Palette.surface3
    /// The pictures the message carries, from the host (`images` blocks).
    var blocks: [MessageBlock] = []
    /// The pictures of a message still on its way: this phone's own bytes.
    var localPictures: [Data] = []
    var onQuote: ((String) -> Void)? = nil
    var onRetry: (() -> Void)?

    var body: some View {
        VStack(alignment: .trailing, spacing: 5) {
            // Pictures above the words, outside the bubble, as in Messages.
            ForEach(Array(pictureBlocks.enumerated()), id: \.offset) { _, images in
                ImagesBlockView(images: images, trailing: true)
            }
            if !localPictures.isEmpty {
                PictureGrid(count: localPictures.count, alignment: .trailing) { index, single in
                    LocalPicture(data: localPictures[index], single: single)
                }
            }
            ForEach(Array(fileBlocks.enumerated()), id: \.offset) { _, files in
                FileBlockView(files: files, trailing: true)
            }
            if quote != nil || !text.isEmpty {
                bubble
                    .contextMenu { MessageTextActions(text: text, onQuote: onQuote) }
            }
            metaLine
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.leading, 44)
    }

    private var pictureBlocks: [MessageBlock.Images] {
        blocks.compactMap { if case .images(let images) = $0 { images } else { nil } }
    }

    private var fileBlocks: [MessageBlock.Files] {
        blocks.compactMap { if case .files(let files) = $0 { files } else { nil } }
    }

    private var bubble: some View {
        VStack(alignment: .leading, spacing: 7) {
            if let quote {
                QuoteBlock(text: quote.text)
            }
            if !text.isEmpty {
                if let onQuote {
                    let (attr, key) = SelectableAttributed.plain(text)
                    SelectableTextView(attributedText: attr, cacheKey: key, fill: false, onQuote: onQuote)
                } else {
                    Text(text)
                        .font(.system(size: 16))
                        .lineSpacing(5)
                        .foregroundStyle(Palette.ink)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(
            UnevenRoundedRectangle(topLeadingRadius: 14, bottomLeadingRadius: 14, bottomTrailingRadius: 4, topTrailingRadius: 14)
                .fill(fill)
        )
        .overlay {
            if highlighted {
                UnevenRoundedRectangle(topLeadingRadius: 14, bottomLeadingRadius: 14, bottomTrailingRadius: 4, topTrailingRadius: 14)
                    .strokeBorder(Palette.warning, lineWidth: 2)
            }
        }
    }

    @ViewBuilder private var metaLine: some View {
        switch meta {
        case .none:
            EmptyView()
        case .time(let at, let delivered):
            HStack(spacing: 4) {
                Text(TimeText.short(at))
                if delivered {
                    Image(systemName: "checkmark").font(.system(size: 11, weight: .semibold)).foregroundStyle(Palette.success)
                }
            }
            .font(Fonts.meta)
            .foregroundStyle(Palette.muted)
            .padding(.trailing, 2)
        case .sending:
            HStack(spacing: 5) {
                ProgressView().controlSize(.mini)
                Text(app.todo.t("workConversationCopy.sending"))
            }
            .font(Fonts.meta)
            .foregroundStyle(Palette.muted)
            .padding(.trailing, 2)
        case .failed(let reason, let notSent):
            Button {
                onRetry?()
            } label: {
                HStack(spacing: 5) {
                    Circle().fill(Palette.critical).frame(width: 7, height: 7)
                    Text(app.todo.t(notSent ? "workConversationCopy.notDelivered" : "workConversationCopy.unknown")
                         + " · " + app.todo.t("messageReadingCopy.retry"))
                }
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(Palette.criticalText)
                .padding(.vertical, 2)
            }
            .buttonStyle(.plain)
            .accessibilityHint(reason)
            .accessibilityIdentifier("retryFailed")
        }
    }
}

/// Shared by the owner's bubble, plain replies, other-cat folds and grouped bubbles.
struct MessageTextActions: View {
    @Environment(AppModel.self) private var app
    let text: String
    let onQuote: ((String) -> Void)?

    var body: some View {
        if let onQuote, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            Button(app.todo.t("messageActionsCopy.reply"), systemImage: "quote.opening") { onQuote(text) }
        }
        if !text.isEmpty {
            Button(app.todo.t("clipboardCopy.copyMessageBody"), systemImage: "doc.on.doc") { UIPasteboard.general.string = text }
        }
    }
}

struct QuoteBlock: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.system(size: 13.5))
            .lineSpacing(2)
            .foregroundStyle(Palette.body)
            .lineLimit(4)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Palette.primary.opacity(0.07), in: UnevenRoundedRectangle(bottomTrailingRadius: 6, topTrailingRadius: 6))
            .overlay(alignment: .leading) { Rectangle().fill(Palette.primary).frame(width: 2.5) }
    }
}

/// The writer's face, name and time above a cat message (on the front desk, whoever is on
/// duty can change, so each message shows its own author).
struct AuthorLine: View {
    let cat: CatRef
    var at: EpochMs?

    var body: some View {
        HStack(spacing: 7) {
            AvatarView(cat: cat, size: 22)
            Text(cat.name)
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(Palette.catNameColor(cat.id))
            if let at {
                Text(TimeText.short(at))
                    .font(Fonts.meta)
                    .foregroundStyle(Palette.muted)
            }
        }
    }
}

/// A cat's message in the plain presentation: an optional quote, its earlier parts and its
/// Markdown text, and its cards. (The lead presentation is `LeadReplyView`.)
struct CatMessageView: View {
    let message: Message
    var author: CatRef?
    var highlighted = false
    var onLink: (InAppLink) -> Void
    var onQuote: ((String) -> Void)? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let author { AuthorLine(cat: author, at: message.at) }
            if let quote = message.quote { QuoteBlock(text: quote.text) }
            MessageContent(message: message, onLink: onLink, onQuote: onQuote)
        }
        .padding(.vertical, 6)
        .padding(.horizontal, 10)
        .background {
            // The message a link or needs-you item pointed at: a warm wash and the warning edge.
            RoundedRectangle(cornerRadius: 10)
                .fill(Palette.warning.opacity(highlighted ? 0.14 : 0))
                .overlay(alignment: .leading) {
                    Rectangle().fill(Palette.warning.opacity(highlighted ? 1 : 0)).frame(width: 3)
                }
                .clipShape(RoundedRectangle(cornerRadius: 10))
        }
        .padding(.horizontal, -10)
        .padding(.vertical, -6)
        .contextMenu { MessageTextActions(text: message.text, onQuote: onQuote) }
    }
}

/// The body of a cat reply in the plain presentation: the earlier parts, then the final part,
/// as consecutive messages, then its cards (their actions shown but not pressable).
struct MessageContent: View {
    let message: Message
    var fontSize: CGFloat = 16
    var onLink: (InAppLink) -> Void
    var onQuote: ((String) -> Void)? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(message.earlier.enumerated()), id: \.offset) { _, part in
                MarkdownView(text: part.text, fontSize: fontSize, onQuote: onQuote)
                    .padding(.bottom, 6)
            }
            if !message.text.isEmpty { MarkdownView(text: message.text, fontSize: fontSize, onQuote: onQuote) }
            let authorCat: CatRef? = message.author.catId.map {
                CatRef(id: $0, name: message.author.name ?? $0, model: message.author.model, avatarUrl: "/v1/avatars/\($0)")
            }
            ForEach(Array(message.blocks.enumerated()), id: \.offset) { _, block in
                BlockView(
                    block: block,
                    conversationId: message.conversationId,
                    authorCat: authorCat,
                    onLink: onLink
                )
            }
        }
    }
}

/// A reply's earlier parts behind 「前面还有 N 段话 ›」, expanding inline: the lead presentation's
/// fold for replies that carry no process card (from gateways older than the process card).
struct EarlierFold: View {
    @Environment(AppModel.self) private var app
    let message: Message
    var fontSize: CGFloat = 16
    @State private var earlierOpen = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            earlierToggle
            if earlierOpen {
                VStack(alignment: .leading, spacing: 12) {
                    ForEach(Array(message.earlier.enumerated()), id: \.offset) { _, part in
                        MarkdownView(text: part.text, fontSize: fontSize - 1)
                    }
                }
                .padding(.leading, 12)
                .overlay(alignment: .leading) { Rectangle().fill(Palette.hairlineStrong).frame(width: 2) }
                .transition(.opacity)
            }
        }
    }

    private var earlierToggle: some View {
        Button {
            withAnimation(.easeOut(duration: 0.18)) { earlierOpen.toggle() }
        } label: {
            HStack(spacing: 4) {
                Text(earlierOpen ? app.todo.t("messageReadingCopy.collapse")
                     : app.todo.t("processTalkCopy.earlier", args: [.int(message.earlier.count)]))
                Image(systemName: earlierOpen ? "chevron.up" : "chevron.right")
                    .font(.system(size: 10.5, weight: .semibold))
            }
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(Palette.muted)
            .padding(.horizontal, 10)
            .frame(height: 26)
            .background(Palette.surface2, in: Capsule())
            .overlay(Capsule().strokeBorder(Palette.hairline))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("earlier-\(message.id)")
    }
}

/// Another cat speaking in a conversation it does not lead: one line (avatar, name,
/// first sentence); tap to read it all.
struct OtherCatFold: View {
    let message: Message
    let cat: CatRef
    var highlighted = false
    var onLink: (InAppLink) -> Void
    var onQuote: ((String) -> Void)? = nil
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.easeOut(duration: 0.18)) { expanded.toggle() }
            } label: {
                HStack(spacing: 8) {
                    AvatarView(cat: cat, size: 20)
                    Text(cat.name)
                        .font(.system(size: 13.5, weight: .medium))
                        .foregroundStyle(Palette.catNameColor(cat.id))
                        .fixedSize()
                    if !expanded {
                        Text(MessageText.firstSentence(message.text.isEmpty ? (message.blocks.first.map(Self.blockTitle) ?? "") : message.text))
                            .font(.system(size: 13.5))
                            .foregroundStyle(Palette.muted)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    Image(systemName: expanded ? "chevron.up" : "chevron.down")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(Palette.muted)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if expanded {
                MessageContent(message: message, fontSize: 15, onLink: onLink, onQuote: onQuote)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(highlighted ? Palette.warning : Palette.hairline, lineWidth: highlighted ? 1.5 : 1))
        .onAppear { if highlighted { expanded = true } }
        .contextMenu { MessageTextActions(text: message.text, onQuote: onQuote) }
    }

    private static func blockTitle(_ block: MessageBlock) -> String {
        switch block {
        case .card(let card): card.title
        case .work(let work): work.title
        case .images(let images): images.title ?? String(localized: "图片")
        case .files(let files): files.items.first?.name ?? String(localized: "文件")
        case .unsupported(let title): title ?? ""
        }
    }
}

// MARK: - Blocks

struct BlockView: View {
    @Environment(AppModel.self) private var app
    let block: MessageBlock
    var conversationId: String? = nil
    var authorCat: CatRef? = nil
    var onLink: (InAppLink) -> Void
    /// Lead presentation: the card's actions are choices that write the draft.
    var choices: CardView.Choices?

    var body: some View {
        switch block {
        case .card(let card):
            CardView(card: card, onLink: onLink, choices: choices)
        case .work(let work):
            WorkCardView(
                title: work.title,
                kind: work.mediaKind,
                revision: work.ownerRevision,
                coverSrc: work.coverSrc,
                accessibilityId: "messageWork-\(work.contentRef)"
            ) {
                let threadTitle = conversationId.flatMap { id in
                    app.knownConversation(id)?.title ?? app.store(for: id).conversation?.title
                }
                app.openWork(block: work, threadId: conversationId, threadTitle: threadTitle, cat: authorCat)
            }
        case .images(let images):
            ImagesBlockView(images: images)
        case .files(let files):
            FileBlockView(files: files)
        case .unsupported(let title):
            UnsupportedLine(title: title)
        }
    }
}

/// Renders attached generic files (`MessageBlock.files`) as clean file cards.
struct FileBlockView: View {
    let files: MessageBlock.Files
    var trailing: Bool = false

    var body: some View {
        VStack(alignment: trailing ? .trailing : .leading, spacing: 6) {
            ForEach(Array(files.items.enumerated()), id: \.offset) { _, item in
                HStack(spacing: 8) {
                    Image(systemName: "doc.fill")
                        .font(.system(size: 15))
                        .foregroundStyle(Palette.primary)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(item.name)
                            .font(.system(size: 13.5, weight: .medium))
                            .foregroundStyle(Palette.ink)
                            .lineLimit(1)
                        if let size = item.size {
                            Text(ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file))
                                .font(.system(size: 11.5))
                                .foregroundStyle(Palette.faint)
                        }
                    }
                }
                .padding(.horizontal, 11)
                .padding(.vertical, 8)
                .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(Palette.hairline))
            }
        }
    }
}

/// One line for what the phone cannot show yet (a chart, a page, a video), sending him to the desktop.
struct UnsupportedLine: View {
    let title: String?

    var body: some View {
        HStack(spacing: 7) {
            Image(systemName: "rectangle.dashed").font(.system(size: 13))
            Text(title.map { "「\($0)」手机上还看不了，在电脑上打开" } ?? "这里有一张手机上还看不了的卡片")
                .font(.system(size: 13))
                .lineLimit(1)
        }
        .foregroundStyle(Palette.muted)
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 8))
    }
}

/// A card a cat attached: title, Markdown body, label/value rows, links to conversations
/// or groups, and its actions. In the lead presentation the actions are full-width choices
/// that write the draft and the links read 「依据：…」; in the plain one the actions are shown
/// but not pressable.
struct CardView: View {
    @Environment(AppModel.self) private var app
    let card: MessageBlock.Card
    var onLink: (InAppLink) -> Void
    var choices: Choices?

    struct Choices {
        /// The composer holds this card's sentence for this choice now.
        var chosen: (MessageBlock.Card, MessageBlock.Action) -> Bool
        var choose: (MessageBlock.Card, MessageBlock.Action) -> Void
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 7) {
                Circle().fill(tone).frame(width: 7, height: 7)
                Text(card.title)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(Palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let body = card.body, !body.isEmpty {
                MarkdownView(text: body, fontSize: 15)
            }
            if let fields = card.fields, !fields.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(fields.enumerated()), id: \.offset) { _, field in
                        if CardFieldPresentation.isBlock(field.value) {
                            VStack(alignment: .leading, spacing: 5) {
                                Text(field.label)
                                    .font(.system(size: 12.5, weight: .medium))
                                    .foregroundStyle(Palette.muted)
                                MarkdownView(text: field.value, fontSize: 14.5)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .accessibilityIdentifier("cardFieldBlock")
                        } else {
                            HStack(alignment: .firstTextBaseline, spacing: 10) {
                                Text(field.label)
                                    .font(.system(size: 13))
                                    .foregroundStyle(Palette.muted)
                                    .frame(minWidth: 44, alignment: .leading)
                                Text(MessageText.inline(field.value))
                                    .font(.system(size: 14, weight: .medium))
                                    .foregroundStyle(Palette.ink)
                                    .monospacedDigit()
                                    .fixedSize(horizontal: false, vertical: true)
                                Spacer(minLength: 0)
                            }
                            .accessibilityIdentifier("cardFieldInline")
                        }
                    }
                }
                .padding(.top, 9)
                .overlay(alignment: .top) { Rectangle().fill(Palette.hairline).frame(height: 1) }
            }
            if let resolution = card.resolution {
                cardResolutionView(resolution)
            }
            if card.resolution == nil, let choices, let actions = card.actions, !actions.isEmpty {
                VStack(spacing: 6) {
                    ForEach(Array(actions.enumerated()), id: \.offset) { _, action in
                        ChoiceButton(label: action.label, chosen: choices.chosen(card, action)) {
                            choices.choose(card, action)
                        }
                    }
                }
            }
            if let links = card.links, !links.isEmpty {
                if choices != nil {
                    SourceRow(links: links, onLink: onLink)
                } else {
                    FlowLayout(spacing: 8) {
                        ForEach(Array(links.enumerated()), id: \.offset) { _, link in
                            LinkChip(link: link, onLink: onLink)
                        }
                    }
                }
            }
            if card.resolution == nil, choices == nil, let actions = card.actions, !actions.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    FlowLayout(spacing: 8) {
                        ForEach(Array(actions.enumerated()), id: \.offset) { _, action in
                            Button(action.label) {}
                                .font(.system(size: 13.5, weight: .medium))
                                .foregroundStyle(Palette.muted)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 7)
                                .background(Palette.surface3, in: RoundedRectangle(cornerRadius: 9))
                                .buttonStyle(.plain)
                                .disabled(true)
                                .accessibilityHint("在电脑上处理")
                        }
                    }
                    Label("在电脑上处理", systemImage: "desktopcomputer")
                        .font(.system(size: 12))
                        .foregroundStyle(Palette.muted)
                }
            }
        }
        .padding(.leading, 15)
        .padding(.trailing, 13)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.canvas)
        .overlay(alignment: .leading) { Rectangle().fill(tone).frame(width: 3) }
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.hairline))
        .shadow(color: Palette.ink.opacity(0.04), radius: 4, y: 1)
    }

    /// Decided proposal receipt aligned with desktop `ThreadProposalResult` / `ApprovalResultRow`
    /// (`proposal-result.shell-copy.ts` and `decision-result.shell-copy.ts`).
    @ViewBuilder
    private func cardResolutionView(_ resolution: MessageBlock.Card.Resolution) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Circle()
                    .fill(resolutionDotColor(resolution.status))
                    .frame(width: 7, height: 7)
                    .alignmentGuide(.firstTextBaseline) { d in d[VerticalAlignment.center] + 3 }
                Text(resolutionLabel(resolution))
                    .font(.system(size: 13.5, weight: .medium))
                    .foregroundStyle(Palette.body)
                    .fixedSize(horizontal: false, vertical: true)
                if resolution.status == .approved, let threadId = resolution.threadId, !threadId.isEmpty {
                    Text("·")
                        .font(.system(size: 13.5))
                        .foregroundStyle(Palette.muted)
                    Button {
                        onLink(.conversation(id: threadId, messageId: nil))
                    } label: {
                        Text(app.todo.t("proposalResultCopy.open"))
                            .font(.system(size: 13.5, weight: .medium))
                            .foregroundStyle(Palette.primaryActive)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("cardResolutionOpen")
                }
                Spacer(minLength: 0)
            }
            if resolution.status == .rejected, let reason = resolution.reason?.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty {
                Text(app.todo.t("proposalResultCopy.reason") + reason)
                    .font(.system(size: 13))
                    .foregroundStyle(Palette.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.top, 9)
        .overlay(alignment: .top) { Rectangle().fill(Palette.hairline).frame(height: 1) }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("cardResolution")
    }

    private func resolutionDotColor(_ status: MessageBlock.Card.Resolution.Status) -> Color {
        switch status {
        case .approved: Palette.success
        case .rejected: Palette.critical
        case .withdrawn, .expired, .superseded, .unknown: Palette.muted
        }
    }

    private func resolutionLabel(_ resolution: MessageBlock.Card.Resolution) -> String {
        switch resolution.status {
        case .approved:
            if let threadId = resolution.threadId, !threadId.isEmpty {
                return app.todo.t("proposalResultCopy.approved") + " · " + app.todo.t("proposalResultCopy.opened")
            }
            return app.todo.t("proposalResultCopy.approved")
        case .rejected:
            return app.todo.t("proposalResultCopy.declined")
        case .withdrawn:
            return app.todo.t("proposalCardCopy.withdrawn")
        case .expired:
            return app.todo.t("originalApprovalCopy.expired")
        case .superseded:
            return app.todo.t("proposalResultCopy.superseded")
        case .unknown:
            return app.todo.t("mailboxV2Copy.outcome.unconfirmed")
        }
    }

    private var tone: Color {
        switch card.tone {
        case "info", "progress": Palette.info
        case "warning", "decision": Palette.warning
        case "success", "done": Palette.success
        case "error", "critical", "danger": Palette.critical
        default: Palette.hairlineStrong
        }
    }
}

struct LinkChip: View {
    let link: MessageBlock.Link
    var onLink: (InAppLink) -> Void

    var body: some View {
        let target = InAppLink(link)
        Button {
            if let target { onLink(target) }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: link.groupId != nil ? "square.stack" : "bubble.left")
                    .font(.system(size: 11, weight: .medium))
                Text(link.label)
                    .font(.system(size: 13.5, weight: .medium))
                Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold))
            }
            .foregroundStyle(target == nil ? Palette.muted : Palette.primaryActive)
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 9))
            .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(Palette.hairlineStrong))
        }
        .buttonStyle(.plain)
        .disabled(target == nil)
        .accessibilityIdentifier("cardLink-\(link.label)")
    }
}

/// Wraps chips onto as many lines as they need.
struct FlowLayout: Layout {
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        var x: CGFloat = 0, y: CGFloat = 0, lineHeight: CGFloat = 0, widest: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            // Half a point of slack: a row measured to fit exactly must not wrap after pixel rounding.
            if x > 0, x + size.width > width + 0.5 {
                y += lineHeight + spacing
                x = 0
                lineHeight = 0
            }
            x += size.width + spacing
            lineHeight = max(lineHeight, size.height)
            widest = max(widest, x - spacing)
        }
        return CGSize(width: min(widest, width), height: y + lineHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX, y = bounds.minY, lineHeight: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > bounds.minX, x + size.width > bounds.maxX + 0.5 {
                y += lineHeight + spacing
                x = bounds.minX
                lineHeight = 0
            }
            subview.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            lineHeight = max(lineHeight, size.height)
        }
    }
}

// MARK: - Small rows

struct SystemNotice: View {
    let text: String

    var body: some View {
        Text(text)
            .font(Fonts.meta)
            .foregroundStyle(Palette.muted)
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 24)
    }
}

/// A reply arriving word by word, with the terracotta caret at the end.
struct StreamingText: View {
    let text: String
    var author: CatRef?
    /// The caret blinks only while the cat is still on its run.
    var live: Bool
    /// The lead presentation: the name plate, and the words in a bubble.
    var lead = false

    var body: some View {
        VStack(alignment: .leading, spacing: lead ? 6 : 10) {
            if let author {
                if lead { NamePlate(cat: author) } else { AuthorLine(cat: author) }
            }
            if lead {
                words(fill: false).bubble()
            } else {
                words(fill: true)
            }
        }
    }

    @ViewBuilder private func words(fill: Bool) -> some View {
        if live {
            TimelineView(.periodic(from: .now, by: 0.5)) { context in
                MarkdownView(text: text, caret: Int(context.date.timeIntervalSinceReferenceDate * 2) % 2 == 0, fill: fill)
            }
        } else {
            MarkdownView(text: text, caret: false, fill: fill)
        }
    }
}

/// The cat started a run but no words yet: say so near where the reply will appear.
struct ThinkingRow: View {
    let text: String

    var body: some View {
        HStack(spacing: 8) {
            TimelineView(.animation(minimumInterval: 1.0 / 20)) { context in
                let t = context.date.timeIntervalSinceReferenceDate * 4
                HStack(spacing: 4) {
                    ForEach(0..<3) { index in
                        Circle()
                            .fill(Palette.info)
                            .frame(width: 6, height: 6)
                            .opacity(0.3 + 0.7 * max(0, sin(t - Double(index) * 0.9)))
                    }
                }
            }
            Text(text)
                .font(.system(size: 14))
                .foregroundStyle(Palette.infoText)
                .lineLimit(1)
        }
        .padding(.vertical, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct TimeDivider: View {
    let text: String
    var body: some View {
        Text(text)
            .font(Fonts.meta)
            .foregroundStyle(Palette.muted)
            .frame(maxWidth: .infinity)
            .padding(.top, 4)
    }
}
