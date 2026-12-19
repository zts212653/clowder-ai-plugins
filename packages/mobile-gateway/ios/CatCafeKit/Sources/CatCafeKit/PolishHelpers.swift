import Foundation

/// Decides whether a card field should stack vertically with full-width Markdown rendering
/// instead of sharing a horizontal row with its label (avoiding huge left gutters and raw `**`).
public enum CardFieldPresentation {
    /// Character threshold above which a single-line value is still easier to read stacked full-width.
    public static let inlineLengthLimit = 48

    public static func isBlock(_ value: String) -> Bool {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return false }
        if trimmed.contains("\n") || trimmed.contains("\r") { return true }
        if trimmed.count > inlineLengthLimit { return true }
        if trimmed.contains("**") || trimmed.contains("__") || trimmed.contains("`") { return true }
        if trimmed.hasPrefix("# ") || trimmed.hasPrefix("## ") || trimmed.hasPrefix("### ")
            || trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") || trimmed.hasPrefix("> ") {
            return true
        }
        if let open = trimmed.firstIndex(of: "["),
           let mid = trimmed[open...].range(of: "]("),
           trimmed[mid.upperBound...].contains(")") {
            return true
        }
        // Ordered list prefix like `1. ...` or `1) ...`.
        if let first = trimmed.first, first.isNumber {
            var idx = trimmed.startIndex
            while idx < trimmed.endIndex, trimmed[idx].isNumber { idx = trimmed.index(after: idx) }
            if idx < trimmed.endIndex, (trimmed[idx] == "." || trimmed[idx] == ")") {
                let next = trimmed.index(after: idx)
                if next < trimmed.endIndex, trimmed[next] == " " { return true }
            }
        }
        return false
    }
}

/// Resolves which cat is displayed in a conversation's top bar, aligned with desktop's active-run
/// (`ExecutionRow` / `HomeStatusSummary`) and lead-cat (`lead-cat.ts`) rules.
public enum ConversationHeaderCat {
    public static func resolve(
        conversation: Conversation?,
        optimisticCat: CatRef?,
        hasCatReplies: Bool
    ) -> CatRef? {
        if let status = conversation?.status, status.kind.isActive, let activeCat = status.cat {
            return activeCat
        }
        if !hasCatReplies, let optimisticCat {
            return optimisticCat
        }
        return conversation?.cat
    }
}

/// Joins host-provided default recipient names for the conversation composer placeholder.
public enum ConversationPlaceholder {
    public static func joinedNames(from recipients: [CatRef], separator: String) -> String? {
        let names = recipients
            .map { $0.name.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        guard !names.isEmpty else { return nil }
        return names.joined(separator: separator)
    }
}

/// Resolves new-conversation creation arguments and optimistic top-bar/placeholder cats when the
/// first message explicitly `@`-mentions a cat vs plain text.
public enum NewConversationSubmission {
    public struct Plan: Equatable, Sendable {
        /// Preferred cats sent to `POST /v1/conversations`. Empty array `[]` explicitly tells the
        /// gateway not to fall back to the 「总」 cat (matching desktop `NewConversationPage`).
        public var preferredCats: [String]
        public var optimisticCat: CatRef?
        public var defaultRecipients: [CatRef]

        public init(preferredCats: [String], optimisticCat: CatRef?, defaultRecipients: [CatRef]) {
            self.preferredCats = preferredCats
            self.optimisticCat = optimisticCat
            self.defaultRecipients = defaultRecipients
        }
    }

    public static func resolve(
        text: String,
        routing: RoutingPreview?,
        routingMatchesInput: Bool,
        defaultPreferredCats: [String],
        mentionCats: [MentionCat]
    ) -> Plan {
        let byId = Dictionary(uniqueKeysWithValues: mentionCats.map { ($0.id, $0) })
        let refFor: (String, String?) -> CatRef = { id, fallbackName in
            if let cat = byId[id] {
                return CatRef(id: cat.id, name: cat.name, model: cat.model, avatarUrl: cat.avatarUrl)
            }
            return CatRef(id: id, name: fallbackName ?? id, avatarUrl: "/v1/avatars/\(id)")
        }

        if routingMatchesInput, let preview = routing, preview.byMention, !preview.targets.isEmpty {
            let recipients = preview.targets.map { refFor($0.catId, $0.name) }
            return Plan(preferredCats: [], optimisticCat: recipients.first, defaultRecipients: recipients)
        }

        if let mentioned = MentionPicker.leadingMentionedCat(in: text, cats: mentionCats) {
            let catRef = CatRef(id: mentioned.id, name: mentioned.name, model: mentioned.model, avatarUrl: mentioned.avatarUrl)
            return Plan(preferredCats: [], optimisticCat: catRef, defaultRecipients: [catRef])
        }

        let fallbackRecipients: [CatRef]
        if routingMatchesInput, let preview = routing, !preview.targets.isEmpty {
            fallbackRecipients = preview.targets.map { refFor($0.catId, $0.name) }
        } else {
            fallbackRecipients = defaultPreferredCats.map { refFor($0, nil) }
        }
        return Plan(
            preferredCats: defaultPreferredCats,
            optimisticCat: fallbackRecipients.first,
            defaultRecipients: fallbackRecipients
        )
    }
}
