import CatCafeKit
import SwiftUI

extension ConversationStatus {
    /// The status line on the watch: the gateway's own phrases by their key, the cat's own words as written.
    var watchText: String {
        switch key {
        case "idle": String(localized: "Quiet")
        case "thinking": String(localized: "Thinking…")
        case "working": String(localized: "Working")
        case "replying": String(localized: "Replying")
        case "replied": String(localized: "Just replied")
        case "error": String(localized: "Error")
        case "tool.memory": String(localized: "Searching memory")
        case "tool.readFile": String(localized: "Reading files")
        case "tool.searchCode": String(localized: "Searching code")
        case "tool.editCode": String(localized: "Editing code")
        case "tool.runCommand": String(localized: "Running a command")
        case "tool.web": String(localized: "Browsing")
        case "tool.delegate": String(localized: "Handing off")
        case "tool.message": String(localized: "Sending a message")
        case "tool.plan": String(localized: "Planning")
        case "tool.waitExternal": String(localized: "Waiting on something")
        case "tool.image": String(localized: "Drawing")
        case "handoff": arg.map { String(localized: "Handing off to \($0)") } ?? text
        default: text
        }
    }

    /// A cat is on it now (blue on the watch, as on the phone and the desktop).
    var isActive: Bool {
        switch kind {
        case .thinking, .working, .replying: true
        default: false
        }
    }
}

enum WatchPalette {
    static let waiting = Color(red: 0.88, green: 0.66, blue: 0.29)
    static let active = Color(red: 0.50, green: 0.69, blue: 0.84)
    static let primary = Color(red: 0.83, green: 0.53, blue: 0.42)
    static let muted = Color.white.opacity(0.62)
    static let card = Color.white.opacity(0.10)
}

extension Message {
    /// What the watch reads out of a reply: its final part, paragraph by paragraph.
    var watchText: String {
        bubbles.isEmpty ? text : bubbles.joined(separator: "\n\n")
    }
}

/// A cat's Markdown on the wrist: paragraphs, list items and quotes, bold and code kept; a link keeps
/// its words (its target is a page on the Mac or the phone, not something to open here).
struct WatchMarkdown: View {
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(MarkdownBlock.parse(text).enumerated()), id: \.offset) { _, block in
                switch block {
                case .paragraph(let words): Text(Self.inline(words))
                case .heading(_, let words): Text(Self.inline(words)).bold()
                case .listItem(let number, let depth, let words):
                    HStack(alignment: .firstTextBaseline, spacing: 4) {
                        Text(number.map { "\($0)." } ?? "•").foregroundStyle(WatchPalette.muted)
                        Text(Self.inline(words))
                    }
                    .padding(.leading, CGFloat(depth) * 8)
                case .quote(let words): Text(Self.inline(words)).foregroundStyle(WatchPalette.muted)
                case .code(_, let code): Text(code).font(.system(.footnote, design: .monospaced))
                case .rule: Divider()
                }
            }
        }
    }

    static func inline(_ words: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        guard var attributed = try? AttributedString(markdown: words, options: options) else { return AttributedString(words) }
        for run in attributed.runs where run.link != nil { attributed[run.range].link = nil }
        return attributed
    }
}
