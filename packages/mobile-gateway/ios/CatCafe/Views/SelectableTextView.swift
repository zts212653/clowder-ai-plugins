import CatCafeKit
import SwiftUI
import UIKit

/// Read-only `UITextView` that supports native character-level text selection with a custom 「引用回复」
/// action inserted right beside 「拷贝」 in the iOS edit menu (`UITextViewDelegate.editMenuForTextIn`),
/// while matching `MarkdownView` / `OwnerBubble` typography and routing tapped links through `openURL`.
struct SelectableTextView: UIViewRepresentable {
    @Environment(AppModel.self) private var app
    let attributedText: NSAttributedString
    let cacheKey: String
    /// True fills the available width (plain messages); false hugs its text width (chat bubbles).
    var fill: Bool = true
    var onQuote: ((String) -> Void)?
    var onOpenURL: ((URL) -> Void)?

    func makeCoordinator() -> Coordinator {
        Coordinator(quoteTitle: app.todo.t("messageActionsCopy.reply"), onQuote: onQuote, onOpenURL: onOpenURL)
    }

    func makeUIView(context: Context) -> QuoteTextView {
        let view = QuoteTextView()
        view.isEditable = false
        view.isSelectable = true
        view.isScrollEnabled = false
        view.backgroundColor = .clear
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.textContainer.lineBreakMode = .byWordWrapping
        view.dataDetectorTypes = []
        view.linkTextAttributes = [
            .foregroundColor: UIColor(Palette.primaryActive),
            .underlineStyle: NSUnderlineStyle.single.rawValue,
        ]
        view.delegate = context.coordinator
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.setContentHuggingPriority(fill ? .defaultLow : .required, for: .horizontal)
        view.setContentHuggingPriority(.required, for: .vertical)
        view.apply(attributedText, key: cacheKey)
        return view
    }

    func updateUIView(_ uiView: QuoteTextView, context: Context) {
        context.coordinator.quoteTitle = app.todo.t("messageActionsCopy.reply")
        context.coordinator.onQuote = onQuote
        context.coordinator.onOpenURL = onOpenURL
        uiView.setContentHuggingPriority(fill ? .defaultLow : .required, for: .horizontal)
        uiView.apply(attributedText, key: cacheKey)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: QuoteTextView, context: Context) -> CGSize? {
        let maxWidth = proposal.width ?? UIScreen.main.bounds.width
        let fitted = uiView.sizeThatFits(CGSize(width: maxWidth, height: .greatestFiniteMagnitude))
        let width = fill ? maxWidth : min(maxWidth, ceil(fitted.width))
        return CGSize(width: max(1, width), height: max(1, ceil(fitted.height)))
    }

    final class QuoteTextView: UITextView {
        private var renderedKey: String?

        func apply(_ attributed: NSAttributedString, key: String) {
            guard renderedKey != key else { return }
            renderedKey = key
            let previousSelection = selectedRange
            attributedText = attributed
            if previousSelection.location + previousSelection.length <= attributed.length {
                selectedRange = previousSelection
            }
            invalidateIntrinsicContentSize()
        }
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var onQuote: ((String) -> Void)?
        var onOpenURL: ((URL) -> Void)?

        var quoteTitle: String

        init(quoteTitle: String, onQuote: ((String) -> Void)?, onOpenURL: ((URL) -> Void)?) {
            self.quoteTitle = quoteTitle
            self.onQuote = onQuote
            self.onOpenURL = onOpenURL
        }

        func textView(
            _ textView: UITextView,
            editMenuForTextIn range: NSRange,
            suggestedActions: [UIMenuElement]
        ) -> UIMenu? {
            guard let onQuote, range.length > 0, let full = textView.text as NSString?,
                  range.location + range.length <= full.length
            else {
                return UIMenu(children: suggestedActions)
            }
            let selected = full.substring(with: range).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !selected.isEmpty else { return UIMenu(children: suggestedActions) }
            let quoteAction = UIAction(title: quoteTitle, image: UIImage(systemName: "quote.opening")) { _ in
                textView.selectedRange = NSRange(location: 0, length: 0)
                onQuote(selected)
            }
            return UIMenu(children: [quoteAction] + suggestedActions)
        }

        func textView(
            _ textView: UITextView,
            primaryActionFor textItem: UITextItem,
            defaultAction: UIAction
        ) -> UIAction? {
            if case .link(let url) = textItem.content, let onOpenURL {
                return UIAction { _ in onOpenURL(url) }
            }
            return defaultAction
        }
    }
}

/// Cached `NSAttributedString` builders matching `MessageText.inline` / `OwnerBubble` typography.
@MainActor
enum SelectableAttributed {
    private static var cache: [String: NSAttributedString] = [:]

    static func inlineMarkdown(
        _ text: String,
        fontSize: CGFloat,
        lineSpacing: CGFloat,
        weight: UIFont.Weight = .regular,
        color: UIColor = UIColor(Palette.ink),
        cacheable: Bool = true
    ) -> (NSAttributedString, String) {
        let key = "md|\(fontSize)|\(lineSpacing)|\(weight.rawValue)|\(color.description)|\(text)"
        if cacheable, let hit = cache[key] { return (hit, key) }

        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        let parsed = (try? AttributedString(markdown: text, options: options)) ?? AttributedString(text)
        let baseFont = UIFont.systemFont(ofSize: fontSize, weight: weight)
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = lineSpacing
        paragraph.lineBreakMode = .byWordWrapping

        let mutable = NSMutableAttributedString(parsed)
        let fullRange = NSRange(location: 0, length: mutable.length)
        mutable.addAttribute(.paragraphStyle, value: paragraph, range: fullRange)
        mutable.addAttribute(.foregroundColor, value: color, range: fullRange)

        // Apply base/styled fonts per run so bold, italic, inline code and links match SwiftUI MarkdownView.
        mutable.enumerateAttributes(in: fullRange, options: []) { attrs, range, _ in
            var runFont = baseFont
            if let intent = attrs[NSAttributedString.Key("NSInlinePresentationIntent")] as? NSNumber {
                let bits = InlinePresentationIntent(rawValue: intent.uintValue)
                if bits.contains(.code) {
                    runFont = UIFont.monospacedSystemFont(ofSize: max(12, fontSize - 1.5), weight: .regular)
                    mutable.addAttribute(.backgroundColor, value: UIColor(Palette.surface3), range: range)
                } else {
                    var traits: UIFontDescriptor.SymbolicTraits = []
                    if bits.contains(.stronglyEmphasized) { traits.insert(.traitBold) }
                    if bits.contains(.emphasized) { traits.insert(.traitItalic) }
                    if !traits.isEmpty, let desc = baseFont.fontDescriptor.withSymbolicTraits(traits) {
                        runFont = UIFont(descriptor: desc, size: fontSize)
                    }
                }
            }
            mutable.addAttribute(.font, value: runFont, range: range)
            if attrs[.link] != nil {
                mutable.addAttribute(.foregroundColor, value: UIColor(Palette.primaryActive), range: range)
                mutable.addAttribute(.underlineStyle, value: NSUnderlineStyle.single.rawValue, range: range)
            }
        }

        // Also handle SwiftUI AttributedString inlinePresentationIntent directly in case UIKit omitted NSInlinePresentationIntent.
        var utf16Offset = 0
        for run in parsed.runs {
            let chunk = String(parsed[run.range].characters)
            let len = chunk.utf16.count
            defer { utf16Offset += len }
            guard len > 0, utf16Offset + len <= mutable.length else { continue }
            let range = NSRange(location: utf16Offset, length: len)
            if let intent = run.inlinePresentationIntent {
                if intent.contains(.code) {
                    mutable.addAttribute(.font, value: UIFont.monospacedSystemFont(ofSize: max(12, fontSize - 1.5), weight: .regular), range: range)
                    mutable.addAttribute(.backgroundColor, value: UIColor(Palette.surface3), range: range)
                } else {
                    var traits: UIFontDescriptor.SymbolicTraits = []
                    if intent.contains(.stronglyEmphasized) { traits.insert(.traitBold) }
                    if intent.contains(.emphasized) { traits.insert(.traitItalic) }
                    if !traits.isEmpty, let desc = baseFont.fontDescriptor.withSymbolicTraits(traits) {
                        mutable.addAttribute(.font, value: UIFont(descriptor: desc, size: fontSize), range: range)
                    }
                }
            }
            if let link = run.link {
                mutable.addAttribute(.link, value: link, range: range)
                mutable.addAttribute(.foregroundColor, value: UIColor(Palette.primaryActive), range: range)
                mutable.addAttribute(.underlineStyle, value: NSUnderlineStyle.single.rawValue, range: range)
            }
        }

        let frozen = NSAttributedString(attributedString: mutable)
        if cacheable {
            if cache.count > 1200 { cache.removeAll(keepingCapacity: true) }
            cache[key] = frozen
        }
        return (frozen, key)
    }

    static func plain(
        _ text: String,
        fontSize: CGFloat = 16,
        lineSpacing: CGFloat = 5,
        color: UIColor = UIColor(Palette.ink)
    ) -> (NSAttributedString, String) {
        let key = "plain|\(fontSize)|\(lineSpacing)|\(color.description)|\(text)"
        if let hit = cache[key] { return (hit, key) }
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = lineSpacing
        paragraph.lineBreakMode = .byWordWrapping
        let attrs: [NSAttributedString.Key: Any] = [
            .font: UIFont.systemFont(ofSize: fontSize),
            .foregroundColor: color,
            .paragraphStyle: paragraph,
        ]
        let built = NSAttributedString(string: text, attributes: attrs)
        if cache.count > 1200 { cache.removeAll(keepingCapacity: true) }
        cache[key] = built
        return (built, key)
    }
}
