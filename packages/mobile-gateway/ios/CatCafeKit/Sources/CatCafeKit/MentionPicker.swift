import Foundation

/// Active `@` mention query detected at the composer cursor.
public struct MentionTrigger: Equatable, Hashable, Sendable {
    /// Text typed after `@` (without `@`).
    public var query: String
    /// UTF-16 offset of `@` in the composer string.
    public var startUTF16: Int
    /// UTF-16 offset of the end of the `@query` token.
    public var endUTF16: Int

    public init(query: String, startUTF16: Int, endUTF16: Int) {
        self.query = query
        self.startUTF16 = startUTF16
        self.endUTF16 = endUTF16
    }
}

/// One row in the `@` mention picker popup, aligned with the desktop picker (`mention-picker-model.ts`).
public enum MentionOption: Identifiable, Hashable, Sendable {
    case cat(MentionCat, inThread: Bool)
    case group(GroupOption)

    public struct GroupOption: Hashable, Sendable {
        public var id: String
        public var handle: String
        public var label: String
        public var subtitle: String
        public var searchTerms: [String]

        public init(id: String, handle: String, label: String, subtitle: String, searchTerms: [String]) {
            self.id = id
            self.handle = handle
            self.label = label
            self.subtitle = subtitle
            self.searchTerms = searchTerms
        }
    }

    public var id: String {
        switch self {
        case .cat(let cat, _): "cat:\(cat.id)"
        case .group(let g): "group:\(g.id)"
        }
    }

    public var handle: String {
        switch self {
        case .cat(let cat, _): cat.handle
        case .group(let g): g.handle
        }
    }
}

/// Pure-Swift `@` mention trigger detection, desktop-aligned ordering, and pinyin/handle filtering.
public enum MentionPicker {
    public static let maxQueryLength = 12

    /// Detects an active `@query` immediately before `cursorUTF16` (or the end of `text` when omitted).
    /// Trigger rules match the desktop composer: `@` must be at the start of the text or preceded by whitespace,
    /// and the fragment after `@` contains no whitespace and at most `maxQueryLength` characters.
    public static func detectTrigger(in text: String, cursorUTF16: Int? = nil) -> MentionTrigger? {
        let utf16 = text.utf16
        let end = min(max(0, cursorUTF16 ?? utf16.count), utf16.count)
        guard end > 0 else { return nil }
        let prefix = String(utf16.prefix(end)) ?? ""
        guard let atIdx = prefix.lastIndex(of: "@") else { return nil }
        if atIdx > prefix.startIndex {
            let before = prefix[prefix.index(before: atIdx)]
            if !before.isWhitespace && !before.isNewline { return nil }
        }
        let queryStart = prefix.index(after: atIdx)
        let query = String(prefix[queryStart...])
        if query.count > maxQueryLength { return nil }
        if query.contains(where: { $0.isWhitespace || $0.isNewline }) { return nil }
        let startUTF16 = prefix[..<atIdx].utf16.count
        return MentionTrigger(query: query, startUTF16: startUTF16, endUTF16: end)
    }

    /// Replaces the triggered `@query` with `<handle> ` and returns the updated text and new UTF-16 cursor offset.
    public static func apply(_ option: MentionOption, to text: String, trigger: MentionTrigger) -> (text: String, cursorUTF16: Int) {
        let utf16 = text.utf16
        let safeStart = min(max(0, trigger.startUTF16), utf16.count)
        let safeEnd = min(max(safeStart, trigger.endUTF16), utf16.count)
        let startIndex = utf16.index(utf16.startIndex, offsetBy: safeStart)
        let endIndex = utf16.index(utf16.startIndex, offsetBy: safeEnd)
        let head = String(text[..<startIndex])
        let tail = String(text[endIndex...])
        let needsSpace = tail.first.map { !$0.isWhitespace && !$0.isNewline } ?? true
        let inserted = option.handle + (needsSpace ? " " : "")
        let next = head + inserted + tail
        return (next, safeStart + inserted.utf16.count)
    }

    /// Returns the cat explicitly `@`-mentioned by the first token of `text`, if any.
    /// Matches case-insensitively against each cat's `handle`, `handles`, or `@<id>`.
    public static func leadingMentionedCat(in text: String, cats: [MentionCat]) -> MentionCat? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("@") else { return nil }
        let delimiters = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ":,，：.。;；!?！？()（）[]【】"))
        let rawToken = String(trimmed.prefix { ch in
            !ch.unicodeScalars.allSatisfy { delimiters.contains($0) }
        })
        let token = rawToken.lowercased()
        guard token.count > 1 else { return nil }
        let bare = String(token.dropFirst())
        for cat in cats {
            var candidates: [String] = [cat.handle, "@\(cat.id)"]
            candidates.append(contentsOf: cat.handles)
            for candidate in candidates {
                let norm = candidate.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                let normWithAt = norm.hasPrefix("@") ? norm : "@\(norm)"
                if normWithAt == token || norm == bare {
                    return cat
                }
            }
        }
        return nil
    }

    /// Builds ordered, filtered mention candidates matching the desktop's ordering:
    /// 1. Cats that have spoken in this thread (`inThreadCatIds`, most recent speaker first)
    /// 2. Remaining available cats in the desktop's catalog order (`cats` from `GET /v1/cats`)
    /// 3. Group handles (`@thread` when `includeThreadGroup`, `@all`, and breed groups with ≥2 cats).
    public static func options(
        cats: [MentionCat],
        inThreadCatIds: [String],
        query: String,
        includeThreadGroup: Bool = true
    ) -> [MentionOption] {
        let byId = Dictionary(uniqueKeysWithValues: cats.map { ($0.id, $0) })
        var orderedCats: [(MentionCat, Bool)] = []
        var placed = Set<String>()
        for id in inThreadCatIds {
            if placed.insert(id).inserted, let cat = byId[id] {
                orderedCats.append((cat, true))
            }
        }
        for cat in cats where placed.insert(cat.id).inserted {
            orderedCats.append((cat, false))
        }

        let groups = groupOptions(cats: cats, includeThreadGroup: includeThreadGroup)
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        if trimmed.isEmpty {
            return orderedCats.map { MentionOption.cat($0.0, inThread: $0.1) } + groups.map { MentionOption.group($0) }
        }

        var scored: [(option: MentionOption, score: Int, order: Int)] = []
        var order = 0
        for (cat, inThread) in orderedCats {
            if let s = scoreCat(cat, query: trimmed) {
                // Keep in-thread boost at equal match tier.
                scored.append((.cat(cat, inThread: inThread), s - (inThread ? 5 : 0), order))
            }
            order += 1
        }
        for group in groups {
            if let s = scoreTerms(group.searchTerms, query: trimmed) {
                scored.append((.group(group), s + 15, order))
            }
            order += 1
        }
        return scored
            .sorted { a, b in a.score != b.score ? a.score < b.score : a.order < b.order }
            .map(\.option)
    }

    private static func groupOptions(cats: [MentionCat], includeThreadGroup: Bool) -> [MentionOption.GroupOption] {
        var out: [MentionOption.GroupOption] = []
        if includeThreadGroup {
            out.append(.init(
                id: "thread",
                handle: "@thread",
                label: "本帖的猫",
                subtitle: "叫本对话里参与过的猫",
                searchTerms: ["thread", "@thread", "本帖", "当前", "bentie"]
            ))
        }
        if cats.count >= 2 {
            out.append(.init(
                id: "all",
                handle: "@all",
                label: "全部猫",
                subtitle: "叫家里所有可用猫（\(cats.count) 只）",
                searchTerms: ["all", "@all", "全体", "全部", "所有", "quanti", "quanbu"]
            ))
        }
        var breedCounts: [(id: String, name: String, count: Int)] = []
        var breedIndex: [String: Int] = [:]
        for cat in cats {
            guard let bid = cat.breedId, !bid.isEmpty else { continue }
            let bname = cat.breedName?.trimmingCharacters(in: .whitespacesAndNewlines)
            if let idx = breedIndex[bid] {
                breedCounts[idx].count += 1
            } else {
                breedIndex[bid] = breedCounts.count
                breedCounts.append((bid, (bname?.isEmpty == false ? bname! : bid), 1))
            }
        }
        for breed in breedCounts where breed.count >= 2 {
            // Match desktop (`chat-input-options.ts`) and host (`AgentRouter.ts:1165-1169`):
            // breed groups expand on `@全体{displayName}` and `@all-{breedId}` (NOT `@<breedId>`).
            let groupHandle = "@全体\(breed.name)"
            let asciiHandle = "@all-\(breed.id.lowercased())"
            let shortLabel = breed.name.hasSuffix("猫") ? String(breed.name.dropLast()) : breed.name
            var terms = [
                groupHandle.lowercased(),
                "全体\(breed.name)".lowercased(),
                asciiHandle,
                "all-\(breed.id.lowercased())",
                breed.id.lowercased(),
                breed.name.lowercased(),
                shortLabel.lowercased(),
            ]
            terms.append(contentsOf: pinyinForms(of: "全体\(breed.name)"))
            terms.append(contentsOf: pinyinForms(of: breed.name))
            out.append(.init(
                id: "breed:\(breed.id)",
                handle: groupHandle,
                label: "全体\(breed.name)",
                subtitle: "\(breed.name)全体（\(breed.count) 只）",
                searchTerms: terms
            ))
        }
        return out
    }

    private static func scoreCat(_ cat: MentionCat, query: String) -> Int? {
        var direct: [String] = [cat.name, cat.id, cat.handle]
        if let nick = cat.nickname { direct.append(nick) }
        if let disp = cat.displayName { direct.append(disp) }
        direct.append(contentsOf: cat.handles)
        let directNorm = direct.flatMap { variants(of: $0) }
        if let s = scoreTerms(directNorm, query: query) { return s }

        var secondary: [String] = []
        if let model = cat.model { secondary.append(contentsOf: variants(of: model)) }
        if let bid = cat.breedId { secondary.append(bid.lowercased()) }
        if let bname = cat.breedName { secondary.append(contentsOf: variants(of: bname)) }
        if let role = cat.role { secondary.append(role.lowercased()) }
        if let s = scoreTerms(secondary, query: query) { return s + 40 }

        // Pinyin full & initials for Chinese names/nicknames/breeds.
        let pinyinSources = [cat.name, cat.nickname, cat.displayName, cat.breedName].compactMap { $0 }
        let pinyinTerms = pinyinSources.flatMap { pinyinForms(of: $0) }
        if let s = scoreTerms(pinyinTerms, query: query) { return s + 20 }

        // Fuzzy subsequence match across id/handle/name.
        for term in directNorm where isSubsequence(query, of: term) {
            return 90
        }
        return nil
    }

    private static func variants(of raw: String) -> [String] {
        let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !lower.isEmpty else { return [] }
        var out = [lower]
        if lower.hasPrefix("@") { out.append(String(lower.dropFirst())) }
        let compact = lower.replacingOccurrences(of: "-", with: "").replacingOccurrences(of: " ", with: "")
        if compact != lower { out.append(compact) }
        return out
    }

    private static func scoreTerms(_ terms: [String], query: String) -> Int? {
        var best: Int?
        for term in terms where !term.isEmpty {
            let candidate: Int?
            if term == query { candidate = 0 }
            else if term.hasPrefix(query) { candidate = 10 }
            else if term.contains(query) { candidate = 30 }
            else { candidate = nil }
            if let candidate, best == nil || candidate < best! { best = candidate }
        }
        return best
    }

    private static func isSubsequence(_ needle: String, of haystack: String) -> Bool {
        var i = needle.startIndex
        var j = haystack.startIndex
        while i < needle.endIndex && j < haystack.endIndex {
            if needle[i] == haystack[j] { i = needle.index(after: i) }
            j = haystack.index(after: j)
        }
        return i == needle.endIndex
    }

    /// Returns `[fullPinyin, initials]` for strings containing non-ASCII characters (e.g. "宪宪" -> ["xianxian", "xx"]).
    static func pinyinForms(of text: String) -> [String] {
        guard text.unicodeScalars.contains(where: { !$0.isASCII }) else { return [] }
        guard let latin = text.applyingTransform(.toLatin, reverse: false)?
            .applyingTransform(.stripDiacritics, reverse: false)?
            .lowercased()
        else { return [] }
        let words = latin
            .components(separatedBy: CharacterSet.alphanumerics.inverted)
            .filter { !$0.isEmpty }
        guard !words.isEmpty else { return [] }
        let full = words.joined()
        let initials = words.compactMap(\.first).map(String.init).joined()
        return initials == full ? [full] : [full, initials]
    }
}
