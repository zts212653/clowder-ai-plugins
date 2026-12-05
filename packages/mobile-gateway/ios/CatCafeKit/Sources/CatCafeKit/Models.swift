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

    public init(id: String, name: String, model: String? = nil, avatarUrl: String? = nil) {
        self.id = id
        self.name = name
        self.model = model
        self.avatarUrl = avatarUrl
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

    public init(kind: StatusKind, text: String, at: EpochMs? = nil, executionId: String? = nil, invocationId: String? = nil) {
        self.kind = kind
        self.text = text
        self.at = at
        self.executionId = executionId
        self.invocationId = invocationId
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
    /// `lead` exactly when the conversation carries the home label (it is on home), `plain` otherwise.
    public var presentation: Presentation

    public init(id: String, title: String, pinned: Bool = false, cat: CatRef?, status: ConversationStatus,
                running: Int = 0, needsYou: Int = 0, unread: Int = 0, lastHumanAt: EpochMs? = nil, parentId: String? = nil,
                presentation: Presentation = .plain) {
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
    }

    enum CodingKeys: String, CodingKey {
        case id, title, pinned, cat, status, running, needsYou, unread, lastHumanAt, parentId, presentation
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
    }
}

// MARK: - Home

public struct Choice: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var label: String
}

public struct NeedsYouItem: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    /// `mention`, `decision` or `error` today; kept as a string so a new kind still decodes.
    public var kind: String
    public var conversationId: String
    public var conversationTitle: String
    public var cat: CatRef?
    public var summary: String
    public var messageId: String?
    public var at: EpochMs
    public var choices: [Choice]?
}

public struct WorkingItem: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var title: String
    /// The conversation it was opened from, or `group:<id>` when it belongs to a talking group.
    public var parentId: String?
    public var cat: CatRef?
    public var startedAt: EpochMs
}

public struct ComposeTarget: Codable, Hashable, Sendable {
    public var conversationId: String
    public var label: String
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
    /// The lead conversations, owner-last-message first (pinned first among equals). The home screen.
    public var lines: [Conversation]
    /// Lead conversations that went quiet, same shape and order; home folds them into one row.
    public var olderLines: [Conversation]
    /// Where the home composer sends: the lead conversation the owner spoke in last, or nil.
    public var composeTarget: ComposeTarget?
    // For the corner list.
    public var needsYou: [NeedsYouItem]
    public var talking: [TalkingSlot]
    public var working: [WorkingItem]

    enum CodingKeys: String, CodingKey { case v, serverTime, lines, olderLines, composeTarget, needsYou, talking, working }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        v = try c.decode(Int.self, forKey: .v)
        serverTime = try c.decode(EpochMs.self, forKey: .serverTime)
        lines = try c.decodeIfPresent([Conversation].self, forKey: .lines) ?? []
        olderLines = try c.decodeIfPresent([Conversation].self, forKey: .olderLines) ?? []
        composeTarget = try c.decodeIfPresent(ComposeTarget.self, forKey: .composeTarget)
        needsYou = try c.decodeIfPresent([NeedsYouItem].self, forKey: .needsYou) ?? []
        talking = try c.decodeIfPresent([TalkingSlot].self, forKey: .talking) ?? []
        working = try c.decodeIfPresent([WorkingItem].self, forKey: .working) ?? []
    }

    /// Applies a `status` event to every place this conversation shows on home.
    public mutating func apply(status: ConversationStatus, to conversationId: String) {
        for index in lines.indices where lines[index].id == conversationId {
            lines[index].status = status
        }
        for index in olderLines.indices where olderLines[index].id == conversationId {
            olderLines[index].status = status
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
}

/// A card a cat attached to a message. Version 1 passes `card` through; any other kind
/// arrives as `unsupported` and is shown as a one-line placeholder.
public enum MessageBlock: Codable, Hashable, Sendable {
    case card(Card)
    case unsupported(title: String?)

    public struct Card: Codable, Hashable, Sendable {
        public var title: String
        /// Markdown.
        public var body: String?
        public var tone: String?
        public var fields: [Field]?
        public var links: [Link]?
        public var actions: [Action]?
    }

    public struct Field: Codable, Hashable, Sendable {
        public var label: String
        public var value: String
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

    public init(conversation: Conversation, children: ChildrenSummary, hasMore: Bool, messages: [Message],
                processView: ProcessView = .brief, draft: Draft = .empty) {
        self.conversation = conversation
        self.children = children
        self.hasMore = hasMore
        self.messages = messages
        self.processView = processView
        self.draft = draft
    }

    enum CodingKeys: String, CodingKey { case conversation, children, hasMore, messages, processView, draft }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        conversation = try c.decode(Conversation.self, forKey: .conversation)
        children = try c.decode(ChildrenSummary.self, forKey: .children)
        hasMore = try c.decode(Bool.self, forKey: .hasMore)
        messages = try c.decode([Message].self, forKey: .messages)
        processView = try c.decodeIfPresent(ProcessView.self, forKey: .processView) ?? .brief
        draft = try c.decodeIfPresent(Draft.self, forKey: .draft) ?? .empty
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
}

public struct SendMessageResponse: Codable, Hashable, Sendable {
    public var clientId: String
    public var messageId: String?
    /// When the send carried `draftRevision` and the gateway cleared that draft: the host draft's
    /// revision now (empty text). Nil when it did not clear it or does not know.
    public var draftRevision: Int?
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

public struct SetHomeResponse: Codable, Hashable, Sendable {
    public var conversationId: String
    public var onHome: Bool

    public init(conversationId: String, onHome: Bool) {
        self.conversationId = conversationId
        self.onHome = onHome
    }
}

public struct ErrorBody: Codable, Hashable, Sendable {
    public var code: String
    public var message: String?
}

struct EmptyBody: Codable, Sendable {}
