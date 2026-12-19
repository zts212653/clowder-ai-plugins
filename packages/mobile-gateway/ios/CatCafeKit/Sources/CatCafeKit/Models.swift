import Foundation

// Models for mobile protocol v1 (packages/mobile-gateway/protocol/PROTOCOL.md).
// Times are Unix epoch milliseconds. Counters that list endpoints may leave out
// decode as 0 so a lighter list item still decodes as a Conversation.

public typealias EpochMs = Int64

public extension Date {
    init(epochMs: EpochMs) {
        self.init(timeIntervalSince1970: TimeInterval(epochMs) / 1000)
    }

    var epochMs: EpochMs { EpochMs((timeIntervalSince1970 * 1000).rounded()) }
}

// MARK: - Cat

public struct CatRef: Codable, Hashable, Sendable {
    public var id: String
    public var name: String
    public var model: String?
    public var avatarUrl: String?
    /// On waiting and stale items: the @ that reaches this cat on the host now; nil when it cannot be
    /// reached (or the gateway does not say).
    public var handle: String?

    public init(id: String, name: String, model: String? = nil, avatarUrl: String? = nil, handle: String? = nil) {
        self.id = id
        self.name = name
        self.model = model
        self.avatarUrl = avatarUrl
        self.handle = handle
    }

    /// "宪宪 · Opus 5.5", or just the name when the model is unknown.
    public var nameWithModel: String {
        if let model, !model.isEmpty { return "\(name) · \(model)" }
        return name
    }
}

// MARK: - Status

public enum StatusKind: Hashable, Sendable, Codable {
    case idle, thinking, working, replying, replied, error
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "idle": self = .idle
        case "thinking": self = .thinking
        case "working": self = .working
        case "replying": self = .replying
        case "replied": self = .replied
        case "error": self = .error
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .idle: "idle"
        case .thinking: "thinking"
        case .working: "working"
        case .replying: "replying"
        case .replied: "replied"
        case .error: "error"
        case .unknown(let raw): raw
        }
    }

    /// The cat is on a run that the owner can stop.
    public var isActive: Bool {
        switch self {
        case .thinking, .working, .replying: true
        default: false
        }
    }

    public init(from decoder: Decoder) throws {
        self.init(rawValue: try decoder.singleValueContainer().decode(String.self))
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

public struct ConversationStatus: Codable, Hashable, Sendable {
    public var kind: StatusKind
    /// The one human line the gateway composed. The app never composes it.
    public var text: String
    public var at: EpochMs?
    public var executionId: String?
    public var invocationId: String?
    /// Names `text` when it is one of the gateway's own phrases (`idle`, `tool.runCommand`, …), so the
    /// app can show it in its own language; nil when `text` is the cat's own words.
    public var key: String?
    /// The one value a keyed phrase takes: the cat a run is handed to, for `handoff`.
    public var arg: String?
    /// The cat whose activity or active run this status belongs to.
    public var cat: CatRef?

    public init(kind: StatusKind, text: String, at: EpochMs? = nil, executionId: String? = nil, invocationId: String? = nil,
                key: String? = nil, arg: String? = nil, cat: CatRef? = nil) {
        self.kind = kind
        self.text = text
        self.at = at
        self.executionId = executionId
        self.invocationId = invocationId
        self.key = key
        self.arg = arg
        self.cat = cat
    }

    /// Both ids the stop call needs, present only while a run is active.
    public var stoppableRun: (executionId: String, invocationId: String)? {
        guard kind.isActive, let executionId, let invocationId else { return nil }
        return (executionId, invocationId)
    }
}

// MARK: - Conversation

/// How a conversation is shown: lead conversations fold each reply's earlier parts.
public enum Presentation: String, Codable, Hashable, Sendable {
    case lead, plain

    public init(from decoder: Decoder) throws {
        // Anything this build does not know is shown plainly.
        self = Presentation(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .plain
    }
}

public struct Conversation: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var title: String
    public var pinned: Bool
    /// The cat that leads this conversation; `nil` when it has no cat at all.
    public var cat: CatRef?
    public var status: ConversationStatus
    /// Conversations opened from this one that are running now.
    public var running: Int
    public var needsYou: Int
    public var unread: Int
    public var lastHumanAt: EpochMs?
    /// Present on children and full-list items when the gateway knows the parent.
    public var parentId: String?
    /// `lead` exactly when the conversation carries the 「指挥」 label, `plain` otherwise.
    public var presentation: Presentation
    /// Carries the 「首页」 label: pinned to home, it never folds under "更多".
    public var homePinned: Bool
    /// Carries the 「总」 label: shown on the bottom 「总」 tab.
    public var isGeneral: Bool

    public init(id: String, title: String, pinned: Bool = false, cat: CatRef?, status: ConversationStatus,
                running: Int = 0, needsYou: Int = 0, unread: Int = 0, lastHumanAt: EpochMs? = nil, parentId: String? = nil,
                presentation: Presentation = .plain, homePinned: Bool = false, isGeneral: Bool = false) {
        self.id = id
        self.title = title
        self.pinned = pinned
        self.cat = cat
        self.status = status
        self.running = running
        self.needsYou = needsYou
        self.unread = unread
        self.lastHumanAt = lastHumanAt
        self.parentId = parentId
        self.presentation = presentation
        self.homePinned = homePinned
        self.isGeneral = isGeneral
    }

    enum CodingKeys: String, CodingKey {
        case id, title, pinned, cat, status, running, needsYou, unread, lastHumanAt, parentId, presentation, homePinned, isGeneral
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decode(String.self, forKey: .title)
        pinned = try c.decodeIfPresent(Bool.self, forKey: .pinned) ?? false
        cat = try c.decodeIfPresent(CatRef.self, forKey: .cat)
        status = try c.decode(ConversationStatus.self, forKey: .status)
        running = try c.decodeIfPresent(Int.self, forKey: .running) ?? 0
        needsYou = try c.decodeIfPresent(Int.self, forKey: .needsYou) ?? 0
        unread = try c.decodeIfPresent(Int.self, forKey: .unread) ?? 0
        lastHumanAt = try c.decodeIfPresent(EpochMs.self, forKey: .lastHumanAt)
        parentId = try c.decodeIfPresent(String.self, forKey: .parentId)
        presentation = try c.decodeIfPresent(Presentation.self, forKey: .presentation) ?? .plain
        homePinned = try c.decodeIfPresent(Bool.self, forKey: .homePinned) ?? false
        isGeneral = try c.decodeIfPresent(Bool.self, forKey: .isGeneral) ?? false
    }

    /// The cat shown for this conversation: the actively running cat when a run is in flight, else the lead cat.
    public var displayCat: CatRef? {
        if status.kind.isActive, let activeCat = status.cat { return activeCat }
        return cat
    }
}

// MARK: - Home

/// Why a star is on home: small chips under its peek bubble. Kinds this build does not know decode as `.other`.
public enum HomeReason: Codable, Hashable, Sendable {
    case visits(days14: Int, days60: Int)
    case rhythm(everyDays: Int, due: Bool)
    case galaxy(activeKids14d: Int)
    case waiting
    case pinned
    case other(String)

    private enum Keys: String, CodingKey { case kind, days14, days60, everyDays, due, activeKids14d }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        let kind = try c.decode(String.self, forKey: .kind)
        switch kind {
        case "visits": self = .visits(days14: try c.decode(Int.self, forKey: .days14), days60: try c.decode(Int.self, forKey: .days60))
        case "rhythm": self = .rhythm(everyDays: try c.decode(Int.self, forKey: .everyDays), due: try c.decode(Bool.self, forKey: .due))
        case "galaxy": self = .galaxy(activeKids14d: try c.decode(Int.self, forKey: .activeKids14d))
        case "waiting": self = .waiting
        case "pinned": self = .pinned
        default: self = .other(kind)
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        switch self {
        case .visits(let d14, let d60):
            try c.encode("visits", forKey: .kind); try c.encode(d14, forKey: .days14); try c.encode(d60, forKey: .days60)
        case .rhythm(let every, let due):
            try c.encode("rhythm", forKey: .kind); try c.encode(every, forKey: .everyDays); try c.encode(due, forKey: .due)
        case .galaxy(let kids):
            try c.encode("galaxy", forKey: .kind); try c.encode(kids, forKey: .activeKids14d)
        case .waiting: try c.encode("waiting", forKey: .kind)
        case .pinned: try c.encode("pinned", forKey: .kind)
        case .other(let kind): try c.encode(kind, forKey: .kind)
        }
    }
}

/// A conversation opened from a star: one of its moons in the sky.
public struct StarKid: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var title: String
    public var lastActiveAt: EpochMs
    public var running: Bool
    public var waiting: Bool

    public init(id: String, title: String, lastActiveAt: EpochMs, running: Bool = false, waiting: Bool = false) {
        self.id = id
        self.title = title
        self.lastActiveAt = lastActiveAt
        self.running = running
        self.waiting = waiting
    }
}

/// One of the host's ranked conversations: a home row and a star in the sky.
public struct HomeStar: Codable, Hashable, Sendable, Identifiable {
    public struct Note: Codable, Hashable, Sendable {
        public var text: String
        public var asOf: EpochMs
    }

    public struct Waiting: Codable, Hashable, Sendable {
        public var count: Int
        public var oldestAt: EpochMs
    }

    public var conversation: Conversation
    /// The short name the host's status cat wrote (or the title until it wrote one).
    public var name: String
    public var rank: Int
    /// Past the first twelve and not pinned: folded under "更多" on the list, the outer ring in the sky.
    public var folded: Bool
    /// The status cat's one line on where it stands; nil until it wrote one.
    public var note: Note?
    public var waiting: Waiting?
    public var lastActiveAt: EpochMs
    public var why: [HomeReason]
    public var kids: [StarKid]
    public var homeFields: HomeStarFields?

    public var id: String { conversation.id }
    public var homePinned: Bool {
        get { conversation.homePinned }
        set { conversation.homePinned = newValue }
    }

    enum CodingKeys: String, CodingKey { case name, rank, folded, note, waiting, lastActiveAt, why, kids, homeFields }

    public init(conversation: Conversation, name: String, rank: Int, folded: Bool = false, note: Note? = nil, waiting: Waiting? = nil,
                lastActiveAt: EpochMs, why: [HomeReason] = [], kids: [StarKid] = []) {
        self.conversation = conversation
        self.name = name
        self.rank = rank
        self.folded = folded
        self.note = note
        self.waiting = waiting
        self.lastActiveAt = lastActiveAt
        self.why = why
        self.kids = kids
    }

    public init(from decoder: Decoder) throws {
        conversation = try Conversation(from: decoder)
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? conversation.title
        rank = try c.decode(Int.self, forKey: .rank)
        folded = try c.decodeIfPresent(Bool.self, forKey: .folded) ?? false
        note = try c.decodeIfPresent(Note.self, forKey: .note)
        waiting = try c.decodeIfPresent(Waiting.self, forKey: .waiting)
        lastActiveAt = try c.decodeIfPresent(EpochMs.self, forKey: .lastActiveAt) ?? 0
        why = try c.decodeIfPresent([HomeReason].self, forKey: .why) ?? []
        kids = try c.decodeIfPresent([StarKid].self, forKey: .kids) ?? []
        homeFields = try c.decodeIfPresent(HomeStarFields.self, forKey: .homeFields)
    }

    public func encode(to encoder: Encoder) throws {
        try conversation.encode(to: encoder)
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(name, forKey: .name)
        try c.encode(rank, forKey: .rank)
        try c.encode(folded, forKey: .folded)
        try c.encodeIfPresent(note, forKey: .note)
        try c.encodeIfPresent(waiting, forKey: .waiting)
        try c.encode(lastActiveAt, forKey: .lastActiveAt)
        try c.encode(why, forKey: .why)
        try c.encode(kids, forKey: .kids)
        try c.encodeIfPresent(homeFields, forKey: .homeFields)
    }
}

/// A cat waiting for the owner: an @-mention or an approval. The merged card and the peek cards.
public struct WaitingItem: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    /// `mention` or `approval` today; kept as a string so a new kind still decodes.
    public var kind: String
    public var conversationId: String
    public var conversationName: String
    public var cat: CatRef?
    /// The first line under the @ (an approval's title).
    public var line: String
    /// The message after the @, for the peek card.
    public var text: String
    public var messageId: String?
    public var at: EpochMs
    /// On a `stale` item: when it had waited seven days. Nil on a `waiting` item.
    public var staleSince: EpochMs?
    /// How much the conversation moved after this @; nil when the host does not say.
    public var after: After?
    /// What he is asked to do, one line, written by the host's status cat; shown before `line`. Nil until
    /// judged, on approvals, and after his correction unless both he and the status cat say he is needed.
    public var ask: String?
    /// Whether this @ asks anything of him, and who said so; nil until judged and on approvals.
    public var judgement: Judgement?

    public struct Judgement: Codable, Hashable, Sendable {
        public var needsOwner: Bool
        /// The status cat's reason (kept on his correction); may be empty.
        public var reason: String
        /// `status-cat`, or `owner` once he corrected it.
        public var by: String
        public var at: EpochMs

        public var byOwner: Bool { by == "owner" }

        public init(needsOwner: Bool, reason: String, by: String, at: EpochMs) {
            self.needsOwner = needsOwner
            self.reason = reason
            self.by = by
            self.at = at
        }
    }

    public struct After: Codable, Hashable, Sendable {
        public var messages: Int
        public var lastAt: EpochMs?

        public init(messages: Int, lastAt: EpochMs?) {
            self.messages = messages
            self.lastAt = lastAt
        }
    }

    public init(id: String, kind: String, conversationId: String, conversationName: String, cat: CatRef?, line: String, text: String,
                messageId: String?, at: EpochMs, staleSince: EpochMs? = nil, after: After? = nil, ask: String? = nil,
                judgement: Judgement? = nil) {
        self.id = id
        self.kind = kind
        self.conversationId = conversationId
        self.conversationName = conversationName
        self.cat = cat
        self.line = line
        self.text = text
        self.messageId = messageId
        self.at = at
        self.staleSince = staleSince
        self.after = after
        self.ask = ask
        self.judgement = judgement
    }
}

extension WaitingItem {
    /// What a row and the peek card lead with: what he is asked to do, else the first line under the @.
    public var summary: String {
        if let ask = ask?.trimmingCharacters(in: .whitespacesAndNewlines), !ask.isEmpty { return ask }
        return line
    }

    /// An @-mention he can correct (不用我做 / 要我做); approvals are not judged.
    public var correctable: Bool { kind == "mention" }

    /// What 「问问」 writes into the composer: the cat's handle alone on the first line, then an excerpt of
    /// its words as a Markdown quote and an empty line, after which the owner writes his question.
    /// - The handle comes first so nothing before it can hide it from the host's routing (the host skips
    ///   an @ inside quotes, quote lines and code, all of which open after it). It is plain text the
    ///   owner can change. Without a handle (the cat cannot be reached) there is no first line.
    /// - The excerpt keeps the cat's words exactly, at most three lines and `quoteLimit` characters, and
    ///   ends in "…" when anything was cut, by the phone or by the host (which cuts `text` at
    ///   `hostTextLimit` code points without a mark). An @ in a quote line routes nowhere on the host.
    public var replyDraft: String {
        let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let source = words.isEmpty ? line : words
        let lines = source.components(separatedBy: .newlines).map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        var cut = lines.count > 3 || text.unicodeScalars.count >= Self.hostTextLimit
        var budget = Self.quoteLimit
        var kept: [String] = []
        for line in lines.prefix(3) {
            if budget == 0 { cut = true; break }
            if line.count > budget {
                kept.append(String(line.prefix(budget)))
                cut = true
                break
            }
            kept.append(line)
            budget -= line.count
        }
        if cut, let last = kept.popLast() { kept.append(last + "…") }
        let who = cat.map { "\($0.name)：" } ?? ""
        let quote = kept.enumerated().map { "> " + ($0.offset == 0 ? who : "") + $0.element }.joined(separator: "\n")
        let address = cat?.handle.map { $0 + "\n" } ?? ""
        return address + quote + "\n\n"
    }

    /// The most characters of the cat's words 「问问」 quotes.
    public static let quoteLimit = 200
    /// The host cuts `text` at this many Unicode code points, without a mark.
    public static let hostTextLimit = 600
}

public struct WorkingItem: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var title: String
    /// The conversation it was opened from, or `group:<id>` when it belongs to a talking group.
    public var parentId: String?
    public var cat: CatRef?
    public var startedAt: EpochMs
}

/// Where the home composer sends: the star the owner spoke in last. The app writes the button label.
public struct ComposeTarget: Codable, Hashable, Sendable {
    public var conversationId: String
    public var name: String

    public init(conversationId: String, name: String) {
        self.conversationId = conversationId
        self.name = name
    }
}

/// A group the owner made by hand, taking one of the home slots.
public struct GroupSlot: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var name: String
    public var conversationCount: Int
    /// The member the owner spoke in last.
    public var latest: Conversation
    public var running: Int
    public var needsYou: Int
    public var unread: Int
    public var lastHumanAt: EpochMs?
    public var pinned: Bool

    enum CodingKeys: String, CodingKey {
        case id, name, conversationCount, latest, running, needsYou, unread, lastHumanAt, pinned
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        conversationCount = try c.decodeIfPresent(Int.self, forKey: .conversationCount) ?? 0
        latest = try c.decode(Conversation.self, forKey: .latest)
        running = try c.decodeIfPresent(Int.self, forKey: .running) ?? 0
        needsYou = try c.decodeIfPresent(Int.self, forKey: .needsYou) ?? 0
        unread = try c.decodeIfPresent(Int.self, forKey: .unread) ?? 0
        lastHumanAt = try c.decodeIfPresent(EpochMs.self, forKey: .lastHumanAt)
        pinned = try c.decodeIfPresent(Bool.self, forKey: .pinned) ?? false
    }
}

/// One of the up-to-five `talking` slots: a conversation or one of the owner's groups.
public enum TalkingSlot: Codable, Hashable, Sendable, Identifiable {
    case conversation(Conversation)
    case group(GroupSlot)
    /// A slot kind this build does not know; kept so the rest of home still decodes.
    case unknown(kind: String, id: String)

    private enum KindKey: String, CodingKey { case kind, id }

    public var id: String {
        switch self {
        case .conversation(let c): "conversation:\(c.id)"
        case .group(let g): "group-slot:\(g.id)"
        case .unknown(let kind, let id): "\(kind):\(id)"
        }
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: KindKey.self)
        // A slot without `kind` is a conversation (the shape before groups existed).
        let kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "conversation"
        switch kind {
        case "conversation": self = .conversation(try Conversation(from: decoder))
        case "group": self = .group(try GroupSlot(from: decoder))
        default: self = .unknown(kind: kind, id: (try? c.decode(String.self, forKey: .id)) ?? "")
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: KindKey.self)
        switch self {
        case .conversation(let conversation):
            try c.encode("conversation", forKey: .kind)
            try conversation.encode(to: encoder)
        case .group(let group):
            try c.encode("group", forKey: .kind)
            try group.encode(to: encoder)
        case .unknown(let kind, let id):
            try c.encode(kind, forKey: .kind)
            try c.encode(id, forKey: .id)
        }
    }
}

public struct HomeResponse: Codable, Hashable, Sendable {
    public var v: Int
    public var serverTime: EpochMs
    /// The gateway's run (its starts, counted) and its counter within that run; 0 when unknown.
    public var run: Int64
    public var version: Int64
    /// The host's ranking, best first. The app does not re-sort or re-filter it.
    public var stars: [HomeStar]
    /// When the host computed the stars; nil when the gateway has not got them (an older host).
    public var starsAsOf: EpochMs?
    /// The merged waiting card, in the host's order.
    public var waiting: [WaitingItem]
    /// Items left waiting for seven days or more (they woke no cat), in the host's order; not in `waiting`.
    public var stale: [WaitingItem]
    /// The @s that ask nothing of him (the host's status cat read them, or he said so), oldest first; in
    /// neither list above and on no star.
    public var quiet: [WaitingItem]
    public var allCount: Int
    /// Where the home composer sends: the star the owner spoke in last, or nil.
    public var composeTarget: ComposeTarget?
    /// Conversation tagged with 「总」 (most recently active if multiple carry it), or nil if none tagged yet.
    public var generalConversationId: String?
    public var generalConversation: Conversation?
    // For the corner list.
    public var talking: [TalkingSlot]
    public var working: [WorkingItem]

    enum CodingKeys: String, CodingKey {
        case v, serverTime, run, version, stars, starsAsOf, waiting, stale, quiet, allCount, composeTarget
        case generalConversationId, generalConversation, talking, working
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        v = try c.decode(Int.self, forKey: .v)
        serverTime = try c.decode(EpochMs.self, forKey: .serverTime)
        run = try c.decodeIfPresent(Int64.self, forKey: .run) ?? 0
        version = try c.decodeIfPresent(Int64.self, forKey: .version) ?? 0
        stars = try c.decodeIfPresent([HomeStar].self, forKey: .stars) ?? []
        starsAsOf = try c.decodeIfPresent(EpochMs.self, forKey: .starsAsOf)
        waiting = try c.decodeIfPresent([WaitingItem].self, forKey: .waiting) ?? []
        stale = try c.decodeIfPresent([WaitingItem].self, forKey: .stale) ?? []
        quiet = try c.decodeIfPresent([WaitingItem].self, forKey: .quiet) ?? []
        allCount = try c.decodeIfPresent(Int.self, forKey: .allCount) ?? 0
        composeTarget = try c.decodeIfPresent(ComposeTarget.self, forKey: .composeTarget)
        generalConversationId = try c.decodeIfPresent(String.self, forKey: .generalConversationId)
        generalConversation = try c.decodeIfPresent(Conversation.self, forKey: .generalConversation)
        talking = try c.decodeIfPresent([TalkingSlot].self, forKey: .talking) ?? []
        working = try c.decodeIfPresent([WorkingItem].self, forKey: .working) ?? []
    }

    /// Home rows: the stars that do not fold, in the host's order.
    public var rows: [HomeStar] { stars.filter { !$0.folded } }
    /// Stars folded under "更多".
    public var more: [HomeStar] { stars.filter(\.folded) }

    /// v6 Home list top section: pinned conversations first, newest activity first (tie-break rank).
    public var v6PinnedRows: [HomeStar] {
        stars.filter(\.homePinned).sorted {
            if $0.lastActiveAt != $1.lastActiveAt { return $0.lastActiveAt > $1.lastActiveAt }
            return $0.rank < $1.rank
        }
    }

    /// v6 Home list main section: unpinned visible home conversations, newest activity first (tie-break rank).
    public var v6UnpinnedRows: [HomeStar] {
        stars.filter { !$0.homePinned && !$0.folded }.sorted {
            if $0.lastActiveAt != $1.lastActiveAt { return $0.lastActiveAt > $1.lastActiveAt }
            return $0.rank < $1.rank
        }
    }

    /// How many different cats are waiting (a waiting item without a cat counts once).
    public var waitingCats: Int {
        Set(waiting.map { $0.cat?.id ?? "" }).count
    }

    /// The waiting items in one conversation, in the host's order.
    public func waiting(in conversationId: String) -> [WaitingItem] {
        waiting.filter { $0.conversationId == conversationId }
    }

    /// Takes waiting, stale or quiet items out at once (Not now, 忽略); the next home is the truth.
    public mutating func removeWaiting(_ ids: Set<String>) {
        stale.removeAll { ids.contains($0.id) }
        quiet.removeAll { ids.contains($0.id) }
        let gone = waiting.filter { ids.contains($0.id) }
        guard !gone.isEmpty else { return }
        waiting.removeAll { ids.contains($0.id) }
        recountWaiting(in: Set(gone.map(\.conversationId)))
    }

    /// The waiting marks of these conversations, counted from the items on home: a star's own summary,
    /// count and "waiting" reason; a moon's ring. Conversations not listed keep what the host sent.
    private mutating func recountWaiting(in threads: Set<String>) {
        for index in stars.indices where threads.contains(stars[index].id) {
            let own = waiting(in: stars[index].id)
            stars[index].conversation.needsYou = own.count
            stars[index].waiting = own.map(\.at).min().map { HomeStar.Waiting(count: own.count, oldestAt: $0) }
            if own.isEmpty {
                stars[index].why.removeAll { $0 == .waiting }
            } else if !stars[index].why.contains(.waiting) {
                stars[index].why.append(.waiting)
            }
        }
        for index in stars.indices {
            for k in stars[index].kids.indices where threads.contains(stars[index].kids[k].id) {
                stars[index].kids[k].waiting = waiting.contains { $0.conversationId == stars[index].kids[k].id }
            }
        }
    }

    /// His correction of one @ (不用我做 / 要我做), as the gateway applies it once the host took it: not
    /// needed moves it from waiting or stale into quiet; needed moves it from quiet into waiting, or into
    /// stale once it has waited seven days. The judgement becomes his and keeps the status cat's reason; the
    /// status cat's `ask` stays only when he says needed. An id in none of the lists changes nothing.
    public mutating func applyVerdict(_ id: String, needsOwner: Bool, nowMs: EpochMs) {
        guard var item = (waiting + stale + quiet).first(where: { $0.id == id }) else { return }
        let wasWaiting = waiting.contains { $0.id == id }
        waiting.removeAll { $0.id == id }
        stale.removeAll { $0.id == id }
        quiet.removeAll { $0.id == id }
        item.judgement = WaitingItem.Judgement(needsOwner: needsOwner, reason: item.judgement?.reason ?? "", by: "owner", at: nowMs)
        item.staleSince = nil
        if !needsOwner {
            item.ask = nil
            Self.insertInTimeOrder(&quiet, item)
        } else if nowMs - item.at >= Self.staleAfterMs {
            item.staleSince = item.at + Self.staleAfterMs
            Self.insertInTimeOrder(&stale, item)
        } else {
            waiting.append(item)
        }
        if wasWaiting || waiting.contains(where: { $0.id == id }) { recountWaiting(in: [item.conversationId]) }
    }

    /// An item that has waited this long is stale, as the host lists it.
    public static let staleAfterMs: EpochMs = 7 * 86_400_000

    /// Before the first item that came after it; the host's order of the rest stays.
    private static func insertInTimeOrder(_ list: inout [WaitingItem], _ item: WaitingItem) {
        list.insert(item, at: list.firstIndex { $0.at > item.at } ?? list.endIndex)
    }

    /// Pins or unpins a star at once; a star past the first twelve folds again when unpinned.
    public mutating func setHomePinned(_ pinned: Bool, for conversationId: String) {
        for index in stars.indices where stars[index].id == conversationId {
            stars[index].homePinned = pinned
            stars[index].folded = !pinned && stars[index].rank > Self.homeRows
        }
    }

    /// Marks `conversationId` as the sole 「总」 conversation immediately until the next home arrives.
    public mutating func setGeneral(_ conversationId: String, conversation fallback: Conversation? = nil) {
        generalConversationId = conversationId
        var resolved: Conversation?
        for index in stars.indices {
            let match = stars[index].id == conversationId
            stars[index].conversation.isGeneral = match
            if match { resolved = stars[index].conversation }
        }
        for index in talking.indices {
            switch talking[index] {
            case .conversation(var c):
                c.isGeneral = c.id == conversationId
                if c.isGeneral, resolved == nil { resolved = c }
                talking[index] = .conversation(c)
            case .group(var g):
                g.latest.isGeneral = g.latest.id == conversationId
                if g.latest.isGeneral, resolved == nil { resolved = g.latest }
                talking[index] = .group(g)
            case .unknown:
                break
            }
        }
        if resolved == nil {
            if var existing = generalConversation, existing.id == conversationId {
                existing.isGeneral = true
                resolved = existing
            } else if var fb = fallback, fb.id == conversationId {
                fb.isGeneral = true
                resolved = fb
            }
        }
        generalConversation = resolved
    }

    public static let homeRows = 12

    /// Applies a `status` event to every place this conversation shows on home.
    public mutating func apply(status: ConversationStatus, to conversationId: String) {
        for index in stars.indices where stars[index].id == conversationId {
            stars[index].conversation.status = status
        }
        for index in talking.indices {
            switch talking[index] {
            case .conversation(var c) where c.id == conversationId:
                c.status = status
                talking[index] = .conversation(c)
            case .group(var g) where g.latest.id == conversationId:
                g.latest.status = status
                talking[index] = .group(g)
            default:
                break
            }
        }
    }
}

// MARK: - Group

public struct GroupInfo: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var name: String
    public var conversationCount: Int
}

/// `GET /v1/groups/:id`: its conversations, owner-last-message first.
public struct GroupDetail: Codable, Hashable, Sendable {
    public var group: GroupInfo
    public var conversations: [Conversation]
}

// MARK: - Messages

public struct Author: Codable, Hashable, Sendable {
    public enum Kind: Hashable, Sendable, Codable {
        case user, cat, other
        case unknown(String)

        public init(from decoder: Decoder) throws {
            switch try decoder.singleValueContainer().decode(String.self) {
            case "user": self = .user
            case "cat": self = .cat
            case "other": self = .other
            case let raw: self = .unknown(raw)
            }
        }

        public func encode(to encoder: Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .user: try container.encode("user")
            case .cat: try container.encode("cat")
            case .other: try container.encode("other")
            case .unknown(let raw): try container.encode(raw)
            }
        }
    }

    public var kind: Kind
    public var catId: String?
    public var name: String?
    public var model: String?

    public init(kind: Kind, catId: String? = nil, name: String? = nil, model: String? = nil) {
        self.kind = kind
        self.catId = catId
        self.name = name
        self.model = model
    }

    public static let owner = Author(kind: .user)
}

public struct Quote: Codable, Hashable, Sendable {
    public var text: String
    public var sourceMessageId: String?

    public init(text: String, sourceMessageId: String? = nil) {
        self.text = text
        self.sourceMessageId = sourceMessageId
    }
}

/// A card a cat attached to a message. Version 1 passes `card` through; any other kind
/// arrives as `unsupported` and is shown as a one-line placeholder.
public enum MessageBlock: Codable, Hashable, Sendable {
    case card(Card)
    /// A published work (HTML page, image, or video) attached to a message. Tapping opens the full-screen viewer.
    case work(Work)
    /// Pictures: a cat's gallery, or the pictures a message carries. Each `src` is a gateway path
    /// (`/v1/media?u=…`) read with the device key.
    case images(Images)
    /// Generic files attached to a message.
    case files(Files)
    case unsupported(title: String?)

    public struct Work: Codable, Hashable, Sendable {
        public var contentRef: String
        public var ownerRevision: Int
        public var title: String
        public var mediaKind: WorkMediaKind
        public var mime: String?
        public var coverSrc: String?

        public init(contentRef: String, ownerRevision: Int, title: String, mediaKind: WorkMediaKind,
                    mime: String? = nil, coverSrc: String? = nil) {
            self.contentRef = contentRef
            self.ownerRevision = ownerRevision
            self.title = title
            self.mediaKind = mediaKind
            self.mime = mime
            self.coverSrc = coverSrc
        }
    }

    public struct Files: Codable, Hashable, Sendable {
        public var items: [Item]

        public struct Item: Codable, Hashable, Sendable {
            public var name: String
            public var mimeType: String?
            public var size: Int?

            public init(name: String, mimeType: String? = nil, size: Int? = nil) {
                self.name = name
                self.mimeType = mimeType
                self.size = size
            }
        }

        public init(items: [Item]) {
            self.items = items
        }
    }

    public struct Images: Codable, Hashable, Sendable {
        public var title: String?
        public var items: [Item]

        public struct Item: Codable, Hashable, Sendable {
            public var src: String
            public var alt: String?
            public var caption: String?

            public init(src: String, alt: String? = nil, caption: String? = nil) {
                self.src = src
                self.alt = alt
                self.caption = caption
            }
        }

        public init(title: String? = nil, items: [Item]) {
            self.title = title
            self.items = items
        }
    }

    public struct Card: Codable, Hashable, Sendable {
        public struct Resolution: Codable, Hashable, Sendable {
            public enum Status: Hashable, Sendable, Codable {
                case approved, rejected, withdrawn, expired, superseded
                case unknown(String)

                public init(rawValue: String) {
                    switch rawValue {
                    case "approved": self = .approved
                    case "rejected": self = .rejected
                    case "withdrawn": self = .withdrawn
                    case "expired": self = .expired
                    case "superseded": self = .superseded
                    default: self = .unknown(rawValue)
                    }
                }

                public var rawValue: String {
                    switch self {
                    case .approved: "approved"
                    case .rejected: "rejected"
                    case .withdrawn: "withdrawn"
                    case .expired: "expired"
                    case .superseded: "superseded"
                    case .unknown(let raw): raw
                    }
                }

                public init(from decoder: Decoder) throws {
                    self.init(rawValue: try decoder.singleValueContainer().decode(String.self))
                }

                public func encode(to encoder: Encoder) throws {
                    var container = encoder.singleValueContainer()
                    try container.encode(rawValue)
                }
            }

            public var status: Status
            public var threadId: String?
            public var threadTitle: String?
            public var reason: String?
            public var decidedAt: EpochMs?

            public init(status: Status, threadId: String? = nil, threadTitle: String? = nil, reason: String? = nil, decidedAt: EpochMs? = nil) {
                self.status = status
                self.threadId = threadId
                self.threadTitle = threadTitle
                self.reason = reason
                self.decidedAt = decidedAt
            }
        }

        public var title: String
        /// Markdown.
        public var body: String?
        public var tone: String?
        public var fields: [Field]?
        public var links: [Link]?
        public var actions: [Action]?
        public var resolution: Resolution?

        public init(title: String, body: String? = nil, tone: String? = nil, fields: [Field]? = nil,
                    links: [Link]? = nil, actions: [Action]? = nil, resolution: Resolution? = nil) {
            self.title = title
            self.body = body
            self.tone = tone
            self.fields = fields
            self.links = links
            self.actions = actions
            self.resolution = resolution
        }
    }

    public struct Field: Codable, Hashable, Sendable {
        public var label: String
        public var value: String

        public init(label: String, value: String) {
            self.label = label
            self.value = value
        }
    }

    /// Points at a conversation (optionally a message in it) or a group.
    public struct Link: Codable, Hashable, Sendable {
        public var label: String
        public var conversationId: String?
        public var messageId: String?
        public var groupId: String?
    }

    /// A choice the cat offers. In the lead presentation pressing it writes
    /// `draftSentence(for:)` into the host draft (it never acts by itself); in the plain
    /// presentation it is shown but not pressable.
    public struct Action: Codable, Hashable, Sendable {
        public var label: String

        public init(label: String) { self.label = label }
    }

    private enum KindKey: String, CodingKey { case kind, title }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: KindKey.self)
        let kind = try c.decodeIfPresent(String.self, forKey: .kind)
        if kind == "card", let card = try? Card(from: decoder) {
            self = .card(card)
        } else if kind == "work", let work = try? Work(from: decoder), !work.contentRef.isEmpty, work.ownerRevision >= 1 {
            self = .work(work)
        } else if kind == "images", let images = try? Images(from: decoder), !images.items.isEmpty {
            self = .images(images)
        } else if kind == "files", let files = try? Files(from: decoder), !files.items.isEmpty {
            self = .files(files)
        } else {
            self = .unsupported(title: try? c.decodeIfPresent(String.self, forKey: .title))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: KindKey.self)
        switch self {
        case .card(let card):
            try c.encode("card", forKey: .kind)
            try card.encode(to: encoder)
        case .work(let work):
            try c.encode("work", forKey: .kind)
            try work.encode(to: encoder)
        case .images(let images):
            try c.encode("images", forKey: .kind)
            try images.encode(to: encoder)
        case .files(let files):
            try c.encode("files", forKey: .kind)
            try files.encode(to: encoder)
        case .unsupported(let title):
            try c.encode("unsupported", forKey: .kind)
            try c.encodeIfPresent(title, forKey: .title)
        }
    }
}

/// One earlier part of a cat reply (split as the web's "收进执行记录" setting splits it).
public struct EarlierPart: Codable, Hashable, Sendable {
    public var text: String

    public init(text: String) { self.text = text }
}

public struct Message: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var clientId: String?
    public var conversationId: String
    public var author: Author
    /// Markdown; `/thread/<id>?message=<mid>`, `/thread/<id>` and `/group/<gid>` are in-app links.
    public var text: String
    public var at: EpochMs
    public var quote: Quote?
    public var blocks: [MessageBlock]
    /// Cat replies only: the reply's earlier parts; `text` is the final part.
    public var earlier: [EarlierPart]
    /// Cat replies only: `text` split into paragraphs for the lead presentation (empty for
    /// other authors, and on events from gateways older than the lead presentation).
    public var bubbles: [String]
    /// Cat replies only: what the cat did on the way, or `nil` when it had no earlier parts
    /// and no tool calls (and on older events).
    public var process: ProcessSummary?

    public init(id: String, clientId: String? = nil, conversationId: String, author: Author, text: String,
                at: EpochMs, quote: Quote? = nil, blocks: [MessageBlock] = [], earlier: [EarlierPart] = [],
                bubbles: [String] = [], process: ProcessSummary? = nil) {
        self.id = id
        self.clientId = clientId
        self.conversationId = conversationId
        self.author = author
        self.text = text
        self.at = at
        self.quote = quote
        self.blocks = blocks
        self.earlier = earlier
        self.bubbles = bubbles
        self.process = process
    }

    enum CodingKeys: String, CodingKey { case id, clientId, conversationId, author, text, at, quote, blocks, earlier, bubbles, process }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        clientId = try c.decodeIfPresent(String.self, forKey: .clientId)
        conversationId = try c.decode(String.self, forKey: .conversationId)
        author = try c.decode(Author.self, forKey: .author)
        text = try c.decodeIfPresent(String.self, forKey: .text) ?? ""
        at = try c.decode(EpochMs.self, forKey: .at)
        quote = try c.decodeIfPresent(Quote.self, forKey: .quote)
        blocks = try c.decodeIfPresent([MessageBlock].self, forKey: .blocks) ?? []
        earlier = try c.decodeIfPresent([EarlierPart].self, forKey: .earlier) ?? []
        bubbles = try c.decodeIfPresent([String].self, forKey: .bubbles) ?? []
        process = try c.decodeIfPresent(ProcessSummary.self, forKey: .process)
    }
}

// MARK: - Conversation detail and lists

public struct ChildrenSummary: Codable, Hashable, Sendable {
    public var total: Int
    public var running: Int
}

public struct ConversationDetail: Codable, Hashable, Sendable {
    public var conversation: Conversation
    public var children: ChildrenSummary
    public var hasMore: Bool
    /// Newest last.
    public var messages: [Message]
    /// The process card view remembered for this conversation on the host; `brief` when missing.
    public var processView: ProcessView
    /// The host's draft for this conversation; empty at revision 0 when missing.
    public var draft: Draft
    /// Whether a paired iPhone currently has this conversation open in the foreground; `false` when missing.
    public var phoneFocused: Bool
    /// Cats that have spoken in or participate in this conversation (most recent speaker first).
    public var inThreadCatIds: [String]
    /// Whom the host's routing preview (`content: ""`) would send the next plain message to; `nil` when omitted.
    public var defaultRecipients: [CatRef]?

    public init(conversation: Conversation, children: ChildrenSummary, hasMore: Bool, messages: [Message],
                processView: ProcessView = .brief, draft: Draft = .empty, phoneFocused: Bool = false,
                inThreadCatIds: [String] = [], defaultRecipients: [CatRef]? = nil) {
        self.conversation = conversation
        self.children = children
        self.hasMore = hasMore
        self.messages = messages
        self.processView = processView
        self.draft = draft
        self.phoneFocused = phoneFocused
        self.inThreadCatIds = inThreadCatIds
        self.defaultRecipients = defaultRecipients
    }

    enum CodingKeys: String, CodingKey {
        case conversation, children, hasMore, messages, processView, draft, phoneFocused, inThreadCatIds, defaultRecipients
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        conversation = try c.decode(Conversation.self, forKey: .conversation)
        children = try c.decode(ChildrenSummary.self, forKey: .children)
        hasMore = try c.decode(Bool.self, forKey: .hasMore)
        messages = try c.decode([Message].self, forKey: .messages)
        processView = try c.decodeIfPresent(ProcessView.self, forKey: .processView) ?? .brief
        draft = try c.decodeIfPresent(Draft.self, forKey: .draft) ?? .empty
        phoneFocused = try c.decodeIfPresent(Bool.self, forKey: .phoneFocused) ?? false
        inThreadCatIds = try c.decodeIfPresent([String].self, forKey: .inThreadCatIds) ?? []
        defaultRecipients = try c.decodeIfPresent([CatRef].self, forKey: .defaultRecipients)
    }
}

/// `GET /v1/conversations/:id/messages?before=&limit=`: older messages, newest last.
public struct MessagesPage: Codable, Hashable, Sendable {
    public var messages: [Message]
    public var hasMore: Bool
}

/// `GET /v1/conversations?scope=all&cursor=` (`nextCursor`) and
/// `GET /v1/conversations/:id/children` (`conversationId`, `total`, `running`).
public struct ConversationList: Codable, Hashable, Sendable {
    public var conversations: [Conversation]
    public var nextCursor: String?
    public var conversationId: String?
    public var total: Int?
    public var running: Int?
}

// MARK: - Pairing, send, stop

public struct PairRequest: Codable, Hashable, Sendable {
    public var code: String
    public var deviceName: String
    public var platform: String

    public init(code: String, deviceName: String, platform: String) {
        self.code = code
        self.deviceName = deviceName
        self.platform = platform
    }
}

public struct PairResponse: Codable, Hashable, Sendable {
    public var deviceId: String
    public var deviceKey: String
    public var ownerName: String
}

public struct SendMessageRequest: Codable, Hashable, Sendable {
    public var clientId: String
    public var text: String
    /// The host draft revision the composer showed, so the gateway clears that draft; left
    /// out when the message was not written in the conversation's composer.
    public var draftRevision: Int?
    /// The cats the composer showed; the gateway sends to exactly them, or answers 409 `recipients_changed`.
    public var expectTo: [String]?
    /// Source message id this send replies to (e.g. To-do `@you` inline reply). Left out when none.
    public var replyTo: String? = nil
    /// Explicit target cats when overriding ordinary thread routing (mutually exclusive with `expectTo`).
    public var mentions: [String]? = nil
    /// True when this clientId was sent before and what came of it is not known: the gateway finishes that
    /// send (to the cats it named then) and never answers "not sent" unless that is certain. Left out otherwise.
    public var retry: Bool?
    /// Pictures sent with the text (1 to 4); the text may then be empty. Left out when there are none.
    public var images: [OutgoingImage]? = nil
    /// Generic files sent alongside text/images (combined images + files at most 5). Left out when none.
    public var files: [OutgoingFile]? = nil
    /// Message excerpt quoted by the owner (host v1 `contextAttachments` quote). Left out when none.
    public var quote: OutgoingQuote? = nil
}

/// A picture the owner sends: JPEG or PNG bytes (base64 on the wire, as `Data` encodes).
public struct OutgoingImage: Codable, Hashable, Sendable {
    public var type: String
    public var data: Data

    public init(type: String, data: Data) {
        self.type = type
        self.data = data
    }
}

/// A generic file the owner attaches from the phone's file picker.
public struct OutgoingFile: Codable, Hashable, Sendable {
    public var name: String
    public var type: String?
    public var data: Data

    public init(name: String, type: String? = nil, data: Data) {
        self.name = name
        self.type = type
        self.data = data
    }
}

/// A message excerpt quoted by the owner; the gateway translates it into a host `contextAttachments` quote.
public struct OutgoingQuote: Codable, Hashable, Sendable {
    public var messageId: String
    public var text: String
    public var senderCatId: String?

    public init(messageId: String, text: String, senderCatId: String? = nil) {
        self.messageId = messageId
        self.text = text
        self.senderCatId = senderCatId
    }
}

/// A routable cat for the `@` mention picker (`GET /v1/cats`), in the desktop's catalog order.
public struct MentionCat: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var name: String
    public var nickname: String?
    public var displayName: String?
    public var handle: String
    public var handles: [String]
    public var model: String?
    public var breedId: String?
    public var breedName: String?
    public var role: String?
    public var avatarUrl: String
    public var isLead: Bool

    public init(id: String, name: String, nickname: String? = nil, displayName: String? = nil, handle: String,
                handles: [String] = [], model: String? = nil, breedId: String? = nil, breedName: String? = nil,
                role: String? = nil, avatarUrl: String, isLead: Bool = false) {
        self.id = id
        self.name = name
        self.nickname = nickname
        self.displayName = displayName
        self.handle = handle
        self.handles = handles.isEmpty ? [handle] : handles
        self.model = model
        self.breedId = breedId
        self.breedName = breedName
        self.role = role
        self.avatarUrl = avatarUrl
        self.isLead = isLead
    }

    enum CodingKeys: String, CodingKey {
        case id, name, nickname, displayName, handle, handles, model, breedId, breedName, role, avatarUrl, isLead
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        nickname = try c.decodeIfPresent(String.self, forKey: .nickname)
        displayName = try c.decodeIfPresent(String.self, forKey: .displayName)
        handle = try c.decode(String.self, forKey: .handle)
        handles = try c.decodeIfPresent([String].self, forKey: .handles) ?? [handle]
        model = try c.decodeIfPresent(String.self, forKey: .model)
        breedId = try c.decodeIfPresent(String.self, forKey: .breedId)
        breedName = try c.decodeIfPresent(String.self, forKey: .breedName)
        role = try c.decodeIfPresent(String.self, forKey: .role)
        avatarUrl = try c.decodeIfPresent(String.self, forKey: .avatarUrl) ?? "/v1/avatars/\(id)"
        isLead = try c.decodeIfPresent(Bool.self, forKey: .isLead) ?? false
    }
}

public struct MentionCatsResponse: Codable, Hashable, Sendable {
    public var cats: [MentionCat]
}

public struct CreateConversationRequest: Codable, Hashable, Sendable {
    public var clientId: String?
    public var title: String?
    public var preferredCats: [String]?

    public init(clientId: String? = nil, title: String? = nil, preferredCats: [String]? = nil) {
        self.clientId = clientId
        self.title = title
        self.preferredCats = preferredCats
    }
}

public struct CreateConversationResponse: Codable, Hashable, Sendable {
    public var conversation: Conversation
}

public struct SetGeneralResponse: Codable, Hashable, Sendable {
    public var conversationId: String
    public var run: Int64
    public var version: Int64

    public init(conversationId: String, run: Int64, version: Int64) {
        self.conversationId = conversationId
        self.run = run
        self.version = version
    }
}

/// Whom the host would send a conversation's text to now (its routing preview, read-only).
public struct RoutingPreview: Codable, Hashable, Sendable {
    public struct Cat: Codable, Hashable, Sendable {
        public var catId: String
        public var name: String

        public init(catId: String, name: String) {
            self.catId = catId
            self.name = name
        }
    }

    public var targets: [Cat]
    /// The host's reason, e.g. `current_message_mentions`, `recent_replier`; unknown ones decode as written.
    public var reason: String
    /// @-ed cats the host cannot run.
    public var unavailable: [Cat]
    /// The host would refuse the send as it stands.
    public var requiresConfirmation: Bool

    public init(targets: [Cat], reason: String, unavailable: [Cat] = [], requiresConfirmation: Bool = false) {
        self.targets = targets
        self.reason = reason
        self.unavailable = unavailable
        self.requiresConfirmation = requiresConfirmation
    }

    enum CodingKeys: String, CodingKey { case targets, reason, unavailable, requiresConfirmation }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        targets = try c.decodeIfPresent([Cat].self, forKey: .targets) ?? []
        reason = try c.decodeIfPresent(String.self, forKey: .reason) ?? ""
        unavailable = try c.decodeIfPresent([Cat].self, forKey: .unavailable) ?? []
        requiresConfirmation = try c.decodeIfPresent(Bool.self, forKey: .requiresConfirmation) ?? false
    }

    /// Desktop ComposerRoutingPreview uses the host's reason, independent of the cat in the header.
    public var reasonCopyKey: String? {
        switch reason {
        case "current_message_mentions": "composerRoutingCopy.currentMentions"
        case "previous_user_mentions": "composerRoutingCopy.previousMentions"
        case "recent_replier": "composerRoutingCopy.recentReplier"
        case "preferred_cat": "composerRoutingCopy.preferredReason"
        case "preferred_parallel": "composerRoutingCopy.preferredParallel"
        case "concierge_preferred": "composerRoutingCopy.conciergePreferred"
        case "default_cat": "composerRoutingCopy.defaultReason"
        case "available_participant": "composerRoutingCopy.availableParticipant"
        case "thread_policy": "composerRoutingCopy.threadPolicy"
        default: nil
        }
    }

    /// The text's own @s decide it (no fallback to the conversation's rule).
    public var byMention: Bool { reason == "current_message_mentions" }
}

struct RoutingPreviewRequest: Encodable {
    var text: String
}

struct NewConversationRoutingPreviewRequest: Encodable {
    var text: String
    var preferredCats: [String]?
}

public struct SendMessageResponse: Codable, Hashable, Sendable {
    /// What the host did with the message: received it (`accepted`, also from a gateway that does not say),
    /// delivered it, or, for a retry it had received before, canceled or removed it since.
    public enum Status: String, Codable, Hashable, Sendable {
        case accepted, delivered, canceled, removed
    }

    public var clientId: String
    public var messageId: String?
    public var status: Status
    /// When the send carried `draftRevision` and the gateway cleared that draft: the host draft's
    /// revision now (empty text). Nil when it did not clear it or does not know.
    public var draftRevision: Int?

    enum CodingKeys: String, CodingKey { case clientId, messageId, status, draftRevision }

    public init(clientId: String, messageId: String?, status: Status, draftRevision: Int? = nil) {
        self.clientId = clientId
        self.messageId = messageId
        self.status = status
        self.draftRevision = draftRevision
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        clientId = try c.decode(String.self, forKey: .clientId)
        messageId = try c.decodeIfPresent(String.self, forKey: .messageId)
        status = try c.decodeIfPresent(String.self, forKey: .status).flatMap(Status.init(rawValue:)) ?? .accepted
        draftRevision = try c.decodeIfPresent(Int.self, forKey: .draftRevision)
    }
}

public struct StopRequest: Codable, Hashable, Sendable {
    public var executionId: String
    public var invocationId: String
}

public struct FocusRequest: Codable, Hashable, Sendable {
    public var conversationId: String?

    public func encode(to encoder: Encoder) throws {
        // `null` must be sent explicitly when no conversation is open.
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(conversationId, forKey: .conversationId)
    }
}

/// `PUT /v1/conversations/:id/home`: put the conversation on home or take it off.
public struct SetHomeRequest: Codable, Hashable, Sendable {
    public var onHome: Bool
}

struct SnoozeRequest: Encodable {
    var ids: [String]
}

struct DismissRequest: Encodable {
    var ids: [String]
    /// Left out when nil.
    var reason: String?
}

public struct SnoozeResponse: Codable, Hashable, Sendable {
    /// Until when the host hides them.
    public var snoozedUntil: EpochMs
    /// The run and version of this write: every home built after it orders above them.
    public var run: Int64
    public var version: Int64
}

public struct DismissResponse: Codable, Hashable, Sendable {
    /// What left the list: can be more than was sent (the host closes older @-mentions in the same
    /// conversation with it).
    public var dismissed: [String]
    /// The run and version of this write: every home built after it orders above them.
    public var run: Int64
    public var version: Int64

    public init(dismissed: [String], run: Int64, version: Int64) {
        self.dismissed = dismissed
        self.run = run
        self.version = version
    }

    enum CodingKeys: String, CodingKey { case dismissed, run, version }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        dismissed = try c.decodeIfPresent([String].self, forKey: .dismissed) ?? []
        run = try c.decode(Int64.self, forKey: .run)
        version = try c.decode(Int64.self, forKey: .version)
    }
}

public struct SetHomeResponse: Codable, Hashable, Sendable {
    public var conversationId: String
    public var onHome: Bool
    /// The run and version of this write: every home built after it orders above them.
    public var run: Int64
    public var version: Int64

    public init(conversationId: String, onHome: Bool, run: Int64, version: Int64) {
        self.conversationId = conversationId
        self.onHome = onHome
        self.run = run
        self.version = version
    }
}

struct VerdictRequest: Encodable {
    var id: String
    var needsOwner: Bool
}

public struct VerdictResponse: Codable, Hashable, Sendable {
    public var id: String
    public var needsOwner: Bool
    /// The run and version of this write: every home built after it orders above them.
    public var run: Int64
    public var version: Int64

    public init(id: String, needsOwner: Bool, run: Int64, version: Int64) {
        self.id = id
        self.needsOwner = needsOwner
        self.run = run
        self.version = version
    }
}

public struct ErrorBody: Codable, Hashable, Sendable {
    public var code: String
    public var message: String?
}

struct EmptyBody: Codable, Sendable {}

// MARK: - PR2: Works, Annotations, Rename & Tasks

public enum WorkMediaKind: String, Codable, Hashable, Sendable {
    case html
    case image
    case video

    public var copyKey: String {
        switch self {
        case .html: WorksFilter.html.copyKey
        case .image: WorksFilter.image.copyKey
        case .video: WorksFilter.video.copyKey
        }
    }

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = WorkMediaKind(rawValue: raw) ?? .html
    }
}

public enum WorksFilter: String, Codable, Hashable, Sendable, CaseIterable, Identifiable {
    case recent
    case placed
    case html
    case image
    case video

    public var id: String { rawValue }

    /// Desktop key for the same filter; wire values stay independent of the interface language.
    public var copyKey: String {
        switch self {
        case .recent: "worksPanelCopy.filters.all"
        case .placed: "worksPanelCopy.onHome"
        case .html: "worksPanelCopy.filters.widget"
        case .image: "worksPanelCopy.filters.image"
        case .video: "worksPanelCopy.filters.video"
        }
    }
}

public struct WorkSummary: Codable, Hashable, Sendable, Identifiable {
    public var contentRef: String
    public var ownerRevision: Int
    public var currentOwnerRevision: Int
    public var title: String
    public var kind: WorkMediaKind
    public var mime: String?
    public var threadId: String
    public var threadTitle: String
    public var cat: CatRef?
    public var updatedAt: EpochMs
    public var coverSrc: String?
    public var sourceMessageId: String?

    public var id: String { "\(contentRef)#\(ownerRevision)" }

    public init(contentRef: String, ownerRevision: Int, currentOwnerRevision: Int? = nil, title: String,
                kind: WorkMediaKind, mime: String? = nil, threadId: String, threadTitle: String,
                cat: CatRef? = nil, updatedAt: EpochMs = 0, coverSrc: String? = nil, sourceMessageId: String? = nil) {
        self.contentRef = contentRef
        self.ownerRevision = ownerRevision
        self.currentOwnerRevision = currentOwnerRevision ?? ownerRevision
        self.title = title
        self.kind = kind
        self.mime = mime
        self.threadId = threadId
        self.threadTitle = threadTitle
        self.cat = cat
        self.updatedAt = updatedAt
        self.coverSrc = coverSrc
        self.sourceMessageId = sourceMessageId
    }

    enum CodingKeys: String, CodingKey {
        case contentRef, ownerRevision, currentOwnerRevision, title, kind, mime, threadId, threadTitle, cat, updatedAt, coverSrc, sourceMessageId
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        contentRef = try c.decode(String.self, forKey: .contentRef)
        ownerRevision = try c.decodeIfPresent(Int.self, forKey: .ownerRevision) ?? 1
        currentOwnerRevision = try c.decodeIfPresent(Int.self, forKey: .currentOwnerRevision) ?? ownerRevision
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? "作品"
        kind = try c.decodeIfPresent(WorkMediaKind.self, forKey: .kind) ?? .html
        mime = try c.decodeIfPresent(String.self, forKey: .mime)
        threadId = try c.decodeIfPresent(String.self, forKey: .threadId) ?? ""
        threadTitle = try c.decodeIfPresent(String.self, forKey: .threadTitle) ?? ""
        cat = try c.decodeIfPresent(CatRef.self, forKey: .cat)
        updatedAt = try c.decodeIfPresent(EpochMs.self, forKey: .updatedAt) ?? 0
        coverSrc = try c.decodeIfPresent(String.self, forKey: .coverSrc)
        sourceMessageId = try c.decodeIfPresent(String.self, forKey: .sourceMessageId)
    }
}

public struct WorksPage: Codable, Hashable, Sendable {
    public var works: [WorkSummary]
    public var nextCursor: String?
    public var complete: Bool

    public init(works: [WorkSummary], nextCursor: String? = nil, complete: Bool = true) {
        self.works = works
        self.nextCursor = nextCursor
        self.complete = complete
    }

    enum CodingKeys: String, CodingKey { case works, nextCursor, complete }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        works = try c.decodeIfPresent([WorkSummary].self, forKey: .works) ?? []
        nextCursor = try c.decodeIfPresent(String.self, forKey: .nextCursor)
        complete = try c.decodeIfPresent(Bool.self, forKey: .complete) ?? (nextCursor == nil)
    }
}

public struct WorkDetail: Codable, Hashable, Sendable, Identifiable {
    public var contentRef: String
    public var title: String
    public var kind: WorkMediaKind
    public var mime: String
    public var ownerRevision: Int
    public var currentOwnerRevision: Int
    public var revisions: [Int]
    public var threadId: String?
    public var threadTitle: String?
    public var cat: CatRef?
    public var coverSrc: String?
    public var contentUrl: String
    public var updatedAt: EpochMs?

    public var id: String { "\(contentRef)#\(ownerRevision)" }

    public init(contentRef: String, title: String, kind: WorkMediaKind, mime: String,
                ownerRevision: Int, currentOwnerRevision: Int, revisions: [Int],
                threadId: String? = nil, threadTitle: String? = nil, cat: CatRef? = nil,
                coverSrc: String? = nil, contentUrl: String, updatedAt: EpochMs? = nil) {
        self.contentRef = contentRef
        self.title = title
        self.kind = kind
        self.mime = mime
        self.ownerRevision = ownerRevision
        self.currentOwnerRevision = currentOwnerRevision
        self.revisions = revisions
        self.threadId = threadId
        self.threadTitle = threadTitle
        self.cat = cat
        self.coverSrc = coverSrc
        self.contentUrl = contentUrl
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case contentRef, title, kind, mime, ownerRevision, currentOwnerRevision, revisions, threadId, threadTitle, cat, coverSrc, contentUrl, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        contentRef = try c.decode(String.self, forKey: .contentRef)
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? "作品"
        kind = try c.decodeIfPresent(WorkMediaKind.self, forKey: .kind) ?? .html
        mime = try c.decodeIfPresent(String.self, forKey: .mime) ?? "application/octet-stream"
        ownerRevision = try c.decodeIfPresent(Int.self, forKey: .ownerRevision) ?? 1
        currentOwnerRevision = try c.decodeIfPresent(Int.self, forKey: .currentOwnerRevision) ?? ownerRevision
        revisions = try c.decodeIfPresent([Int].self, forKey: .revisions) ?? Array(1...max(1, currentOwnerRevision))
        threadId = try c.decodeIfPresent(String.self, forKey: .threadId)
        threadTitle = try c.decodeIfPresent(String.self, forKey: .threadTitle)
        cat = try c.decodeIfPresent(CatRef.self, forKey: .cat)
        coverSrc = try c.decodeIfPresent(String.self, forKey: .coverSrc)
        contentUrl = try c.decode(String.self, forKey: .contentUrl)
        updatedAt = try c.decodeIfPresent(EpochMs.self, forKey: .updatedAt)
    }
}

public struct WorkDetailResponse: Codable, Hashable, Sendable {
    public var work: WorkDetail
}

public struct WorkAnnotation: Codable, Hashable, Sendable, Identifiable {
    public enum AuthorKind: String, Codable, Hashable, Sendable {
        case human
        case cat

        public init(from decoder: Decoder) throws {
            let raw = try decoder.singleValueContainer().decode(String.self)
            self = AuthorKind(rawValue: raw) ?? .human
        }
    }

    public var id: String
    public var index: Int
    public var body: String
    public var quote: String
    public var prefix: String?
    public var suffix: String?
    public var ownerRevision: Int
    public var authorName: String
    public var authorKind: AuthorKind
    public var createdAt: EpochMs
    public var resolved: Bool

    public init(id: String, index: Int, body: String, quote: String, prefix: String? = nil, suffix: String? = nil,
                ownerRevision: Int = 1, authorName: String = "我", authorKind: AuthorKind = .human,
                createdAt: EpochMs = 0, resolved: Bool = false) {
        self.id = id
        self.index = index
        self.body = body
        self.quote = quote
        self.prefix = prefix
        self.suffix = suffix
        self.ownerRevision = ownerRevision
        self.authorName = authorName
        self.authorKind = authorKind
        self.createdAt = createdAt
        self.resolved = resolved
    }

    enum CodingKeys: String, CodingKey {
        case id, index, body, quote, prefix, suffix, ownerRevision, authorName, authorKind, createdAt, resolved
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        index = try c.decodeIfPresent(Int.self, forKey: .index) ?? 1
        body = try c.decode(String.self, forKey: .body)
        quote = try c.decodeIfPresent(String.self, forKey: .quote) ?? ""
        prefix = try c.decodeIfPresent(String.self, forKey: .prefix)
        suffix = try c.decodeIfPresent(String.self, forKey: .suffix)
        ownerRevision = try c.decodeIfPresent(Int.self, forKey: .ownerRevision) ?? 1
        authorName = try c.decodeIfPresent(String.self, forKey: .authorName) ?? "我"
        authorKind = try c.decodeIfPresent(AuthorKind.self, forKey: .authorKind) ?? .human
        createdAt = try c.decodeIfPresent(EpochMs.self, forKey: .createdAt) ?? 0
        resolved = try c.decodeIfPresent(Bool.self, forKey: .resolved) ?? false
    }
}

public struct WorkAnnotationsResponse: Codable, Hashable, Sendable {
    public var reviewId: String?
    public var revision: Int?
    public var authorCatId: String?
    public var annotations: [WorkAnnotation]

    public init(reviewId: String? = nil, revision: Int? = nil, authorCatId: String? = nil, annotations: [WorkAnnotation] = []) {
        self.reviewId = reviewId
        self.revision = revision
        self.authorCatId = authorCatId
        self.annotations = annotations
    }

    enum CodingKeys: String, CodingKey { case reviewId, revision, authorCatId, annotations }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        reviewId = try c.decodeIfPresent(String.self, forKey: .reviewId)
        revision = try c.decodeIfPresent(Int.self, forKey: .revision)
        authorCatId = try c.decodeIfPresent(String.self, forKey: .authorCatId)
        annotations = try c.decodeIfPresent([WorkAnnotation].self, forKey: .annotations) ?? []
    }
}

public struct CreateWorkAnnotationRequest: Encodable, Sendable {
    public var revision: Int
    public var threadId: String?
    public var kind: WorkMediaKind?
    public var quote: String
    public var prefix: String?
    public var suffix: String?
    public var body: String
    public var operationId: String
}

public struct CreateWorkAnnotationResponse: Codable, Hashable, Sendable {
    public var reviewId: String
    public var revision: Int
    public var annotation: WorkAnnotation?
    public var annotations: [WorkAnnotation]
    public var replayed: Bool

    enum CodingKeys: String, CodingKey { case reviewId, revision, annotation, annotations, replayed }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        reviewId = try c.decode(String.self, forKey: .reviewId)
        revision = try c.decodeIfPresent(Int.self, forKey: .revision) ?? 1
        annotation = try c.decodeIfPresent(WorkAnnotation.self, forKey: .annotation)
        annotations = try c.decodeIfPresent([WorkAnnotation].self, forKey: .annotations) ?? []
        replayed = try c.decodeIfPresent(Bool.self, forKey: .replayed) ?? false
    }
}

/// Pure state machine for composing and submitting one work annotation:
/// locks text while a submit is in flight so late typing is never dropped on dismiss,
/// keeps `operationId` stable when retrying the exact failed text, and rotates
/// `operationId` once the text is edited after a failed attempt.
public struct AnnotationSubmissionDraft: Equatable, Sendable {
    public private(set) var text: String
    public private(set) var submitting: Bool = false
    public private(set) var operationId: String
    private var attemptedText: String?

    public init(text: String = "", operationId: String = UUID().uuidString.lowercased()) {
        self.text = text
        self.operationId = operationId
    }

    @discardableResult
    public mutating func setText(_ next: String, newOperationId: () -> String = { UUID().uuidString.lowercased() }) -> Bool {
        guard !submitting else { return false }
        text = next
        if let attemptedText, next.trimmingCharacters(in: .whitespacesAndNewlines) != attemptedText {
            operationId = newOperationId()
            self.attemptedText = nil
        }
        return true
    }

    public mutating func beginSubmit() -> (body: String, operationId: String)? {
        guard !submitting else { return nil }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        submitting = true
        attemptedText = trimmed
        return (trimmed, operationId)
    }

    public mutating func finishFailure() {
        submitting = false
    }

    public mutating func finishSuccess() {
        submitting = false
    }
}

/// Keeps one sticky `decisionId` per viewed entrusted-task revision across retries,
/// rotating automatically when the task refreshes to a newer revision.
public struct EntrustedDecisionAttempt: Equatable, Sendable {
    public private(set) var revision: Int?
    public private(set) var decisionId: String?

    public init() {}

    public mutating func token(for revision: Int?, newId: () -> String = { UUID().uuidString.lowercased() }) -> String? {
        guard let revision else { return nil }
        if self.revision == revision, let decisionId { return decisionId }
        let fresh = newId()
        self.revision = revision
        self.decisionId = fresh
        return fresh
    }

    public mutating func reset() {
        revision = nil
        decisionId = nil
    }
}

public struct RenameConversationRequest: Encodable, Sendable {
    public var title: String
}

public struct RenameConversationResponse: Codable, Hashable, Sendable {
    public var conversation: Conversation
}

public enum TaskStatusKind: Hashable, Sendable, Codable {
    case todo
    case doing
    case awaitingReview
    case done
    case cancelled
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "todo": self = .todo
        case "doing": self = .doing
        case "awaiting_review": self = .awaitingReview
        case "done": self = .done
        case "cancelled": self = .cancelled
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .todo: "todo"
        case .doing: "doing"
        case .awaitingReview: "awaiting_review"
        case .done: "done"
        case .cancelled: "cancelled"
        case .unknown(let raw): raw
        }
    }

    public init(from decoder: Decoder) throws {
        self.init(rawValue: try decoder.singleValueContainer().decode(String.self))
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(rawValue)
    }
}

public struct TaskStep: Codable, Hashable, Sendable, Identifiable {
    public enum Status: String, Codable, Hashable, Sendable {
        case done, doing, todo

        public init(from decoder: Decoder) throws {
            let raw = try decoder.singleValueContainer().decode(String.self)
            self = Status(rawValue: raw) ?? .todo
        }
    }

    public var title: String
    public var status: Status
    public var note: String?
    public var at: EpochMs?

    public var id: String { "\(status.rawValue):\(title)" }

    public init(title: String, status: Status, note: String? = nil, at: EpochMs? = nil) {
        self.title = title
        self.status = status
        self.note = note
        self.at = at
    }
}

public struct TaskSummary: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var title: String
    public var plan: String
    public var status: TaskStatusKind
    public var statusLabel: String
    public var updatedAt: EpochMs
    public var threadId: String
    public var targetThreadId: String
    public var targetThreadTitle: String
    public var ownerCat: CatRef?
    public var isEntrusted: Bool

    public init(id: String, title: String, plan: String = "", status: TaskStatusKind = .doing, statusLabel: String = "进行中",
                updatedAt: EpochMs = 0, threadId: String, targetThreadId: String, targetThreadTitle: String = "",
                ownerCat: CatRef? = nil, isEntrusted: Bool = false) {
        self.id = id
        self.title = title
        self.plan = plan
        self.status = status
        self.statusLabel = statusLabel
        self.updatedAt = updatedAt
        self.threadId = threadId
        self.targetThreadId = targetThreadId
        self.targetThreadTitle = targetThreadTitle
        self.ownerCat = ownerCat
        self.isEntrusted = isEntrusted
    }

    enum CodingKeys: String, CodingKey {
        case id, title, plan, status, statusLabel, updatedAt, threadId, targetThreadId, targetThreadTitle, ownerCat, isEntrusted
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? "未命名任务"
        plan = try c.decodeIfPresent(String.self, forKey: .plan) ?? ""
        status = try c.decodeIfPresent(TaskStatusKind.self, forKey: .status) ?? .doing
        statusLabel = try c.decodeIfPresent(String.self, forKey: .statusLabel) ?? ""
        updatedAt = try c.decodeIfPresent(EpochMs.self, forKey: .updatedAt) ?? 0
        threadId = try c.decodeIfPresent(String.self, forKey: .threadId) ?? ""
        targetThreadId = try c.decodeIfPresent(String.self, forKey: .targetThreadId) ?? threadId
        targetThreadTitle = try c.decodeIfPresent(String.self, forKey: .targetThreadTitle) ?? ""
        ownerCat = try c.decodeIfPresent(CatRef.self, forKey: .ownerCat)
        isEntrusted = try c.decodeIfPresent(Bool.self, forKey: .isEntrusted) ?? false
    }
}

public enum TaskStopActionKind: Hashable, Sendable, Codable {
    case cancelEntrusted
    case cancelWait
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "cancel_entrusted": self = .cancelEntrusted
        case "cancel_wait": self = .cancelWait
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .cancelEntrusted: "cancel_entrusted"
        case .cancelWait: "cancel_wait"
        case .unknown(let raw): raw
        }
    }

    public init(from decoder: Decoder) throws {
        self.init(rawValue: try decoder.singleValueContainer().decode(String.self))
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(rawValue)
    }
}

public enum TaskExecutionStopState: Hashable, Sendable, Codable {
    case notRequested
    case notRunning
    case preventedStart
    case stopped
    case notStopped
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "not_requested": self = .notRequested
        case "not_running": self = .notRunning
        case "prevented_start": self = .preventedStart
        case "stopped": self = .stopped
        case "not_stopped": self = .notStopped
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .notRequested: "not_requested"
        case .notRunning: "not_running"
        case .preventedStart: "prevented_start"
        case .stopped: "stopped"
        case .notStopped: "not_stopped"
        case .unknown(let raw): raw
        }
    }

    public init(from decoder: Decoder) throws {
        self.init(rawValue: try decoder.singleValueContainer().decode(String.self))
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(rawValue)
    }
}

public struct TaskStopOutcome: Codable, Hashable, Sendable {
    public var kind: String
    public var executionStopState: TaskExecutionStopState?
    public var executionStopReasonCode: String?

    public init(kind: String, executionStopState: TaskExecutionStopState? = nil, executionStopReasonCode: String? = nil) {
        self.kind = kind
        self.executionStopState = executionStopState
        self.executionStopReasonCode = executionStopReasonCode
    }
}

public struct TaskDetail: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var title: String
    public var plan: String
    public var status: TaskStatusKind
    public var statusLabel: String
    public var updatedAt: EpochMs
    public var threadId: String
    public var targetThreadId: String
    public var targetThreadTitle: String
    public var ownerCat: CatRef?
    public var isEntrusted: Bool
    public var steps: [TaskStep]
    public var works: [WorkSummary]
    /// Works on the execution thread not explicitly attributed to this task.
    public var threadWorks: [WorkSummary]
    public var blocker: String?
    public var nextStep: String?
    public var canAccept: Bool
    public var canStop: Bool
    public var stopAction: TaskStopActionKind?
    public var entrustedRevision: Int?

    public init(id: String, title: String, plan: String = "", status: TaskStatusKind = .doing, statusLabel: String = "进行中",
                updatedAt: EpochMs = 0, threadId: String, targetThreadId: String, targetThreadTitle: String = "",
                ownerCat: CatRef? = nil, isEntrusted: Bool = false, steps: [TaskStep] = [], works: [WorkSummary] = [],
                threadWorks: [WorkSummary] = [], blocker: String? = nil, nextStep: String? = nil,
                canAccept: Bool = false, canStop: Bool = false, stopAction: TaskStopActionKind? = nil,
                entrustedRevision: Int? = nil) {
        self.id = id
        self.title = title
        self.plan = plan
        self.status = status
        self.statusLabel = statusLabel
        self.updatedAt = updatedAt
        self.threadId = threadId
        self.targetThreadId = targetThreadId
        self.targetThreadTitle = targetThreadTitle
        self.ownerCat = ownerCat
        self.isEntrusted = isEntrusted
        self.steps = steps
        self.works = works
        self.threadWorks = threadWorks
        self.blocker = blocker
        self.nextStep = nextStep
        self.canAccept = canAccept
        self.canStop = canStop
        self.stopAction = stopAction
        self.entrustedRevision = entrustedRevision
    }

    enum CodingKeys: String, CodingKey {
        case id, title, plan, status, statusLabel, updatedAt, threadId, targetThreadId, targetThreadTitle, ownerCat, isEntrusted
        case steps, works, threadWorks, blocker, nextStep, canAccept, canStop, stopAction, entrustedRevision
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? "未命名任务"
        plan = try c.decodeIfPresent(String.self, forKey: .plan) ?? ""
        status = try c.decodeIfPresent(TaskStatusKind.self, forKey: .status) ?? .doing
        statusLabel = try c.decodeIfPresent(String.self, forKey: .statusLabel) ?? ""
        updatedAt = try c.decodeIfPresent(EpochMs.self, forKey: .updatedAt) ?? 0
        threadId = try c.decodeIfPresent(String.self, forKey: .threadId) ?? ""
        targetThreadId = try c.decodeIfPresent(String.self, forKey: .targetThreadId) ?? threadId
        targetThreadTitle = try c.decodeIfPresent(String.self, forKey: .targetThreadTitle) ?? ""
        ownerCat = try c.decodeIfPresent(CatRef.self, forKey: .ownerCat)
        isEntrusted = try c.decodeIfPresent(Bool.self, forKey: .isEntrusted) ?? false
        steps = try c.decodeIfPresent([TaskStep].self, forKey: .steps) ?? []
        works = try c.decodeIfPresent([WorkSummary].self, forKey: .works) ?? []
        threadWorks = try c.decodeIfPresent([WorkSummary].self, forKey: .threadWorks) ?? []
        blocker = try c.decodeIfPresent(String.self, forKey: .blocker)
        nextStep = try c.decodeIfPresent(String.self, forKey: .nextStep)
        canAccept = try c.decodeIfPresent(Bool.self, forKey: .canAccept) ?? false
        canStop = try c.decodeIfPresent(Bool.self, forKey: .canStop) ?? false
        stopAction = try c.decodeIfPresent(TaskStopActionKind.self, forKey: .stopAction)
        entrustedRevision = try c.decodeIfPresent(Int.self, forKey: .entrustedRevision)
    }
}

public struct TasksListResponse: Codable, Hashable, Sendable {
    public var tasks: [TaskSummary]
}

public struct TaskDetailResponse: Codable, Hashable, Sendable {
    public var task: TaskDetail
}

public struct StopTaskResponse: Codable, Hashable, Sendable {
    public var task: TaskDetail
    public var stopOutcome: TaskStopOutcome?

    public init(task: TaskDetail, stopOutcome: TaskStopOutcome? = nil) {
        self.task = task
        self.stopOutcome = stopOutcome
    }
}

struct RenameTaskRequest: Encodable {
    var title: String
}

struct AcceptTaskRequest: Encodable {
    var expectedRevision: Int?
    var decisionId: String?
}

struct StopTaskRequest: Encodable {
    var reason: String?
    var expectedRevision: Int?
    var decisionId: String?
}
