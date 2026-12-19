import Foundation

// The lead presentation (PROTOCOL.md "What the app shows"): reply bubbles, the process card
// and its remembered view, the process detail, and the host draft that choices write into.

// MARK: - Process card

/// What a cat did on the way to a reply, folded into one card above its bubbles.
public struct ProcessSummary: Codable, Hashable, Sendable {
    public var toolCalls: Int
    public var durationMs: Int64?
    /// One line per earlier part (what the cat wrote between tool calls), or one mechanical
    /// line counting the tools by kind when it wrote none.
    public var brief: [String]

    public struct ToolCount: Codable, Hashable, Sendable {
        public var tool: String
        public var toolCopyKey: String?
        public var count: Int
    }

    /// Present only for generated summaries. Never interpret the author's own lines as tool labels.
    public var briefTools: [ToolCount]?

    public func briefLines(label: (String) -> String?) -> [String] {
        guard let tools = briefTools, !tools.isEmpty else { return brief }
        var parts = tools.map { entry in
            (entry.toolCopyKey.flatMap(label) ?? entry.tool) + " ×" + String(entry.count)
        }
        if tools.reduce(0, { $0 + $1.count }) < toolCalls { parts.append("…") }
        return [parts.joined(separator: " · ")]
    }

    public init(toolCalls: Int, durationMs: Int64? = nil, brief: [String] = []) {
        self.toolCalls = toolCalls
        self.durationMs = durationMs
        self.brief = brief
    }

    enum CodingKeys: String, CodingKey { case toolCalls, durationMs, brief, briefTools }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        toolCalls = try c.decodeIfPresent(Int.self, forKey: .toolCalls) ?? 0
        durationMs = try c.decodeIfPresent(Int64.self, forKey: .durationMs)
        brief = try c.decodeIfPresent([String].self, forKey: .brief) ?? []
        briefTools = try c.decodeIfPresent([ToolCount].self, forKey: .briefTools)
    }

    /// The card's header: 「6 次工具调用 · 1 分 35 秒」, or 「过程记录」 for a reply that has earlier
    /// parts but called no tools; without the duration when it is unknown.
    public var headline: String {
        let what = toolCalls > 0 ? "\(toolCalls) 次工具调用" : "过程记录"
        guard let durationMs else { return what }
        return "\(what) · \(Self.durationText(ms: durationMs))"
    }

    /// 「42 秒」, 「1 分 40 秒」, 「2 分」, 「1 小时 5 分」.
    public static func durationText(ms: Int64) -> String {
        let seconds = max(1, Int((Double(ms) / 1000).rounded()))
        if seconds < 60 { return "\(seconds) 秒" }
        let minutes = seconds / 60, restSeconds = seconds % 60
        if minutes < 60 { return restSeconds == 0 ? "\(minutes) 分" : "\(minutes) 分 \(restSeconds) 秒" }
        let hours = minutes / 60, restMinutes = minutes % 60
        return restMinutes == 0 ? "\(hours) 小时" : "\(hours) 小时 \(restMinutes) 分"
    }
}

/// The process card's view, remembered per conversation on the host. Anything this build
/// does not know (and a missing value) is brief.
public enum ProcessView: String, Codable, Hashable, Sendable {
    case brief, detail

    public init(from decoder: Decoder) throws {
        self = ProcessView(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .brief
    }
}

/// `GET /v1/conversations/:id/messages/:messageId/process`: the tool calls of one reply.
public struct ProcessDetail: Codable, Hashable, Sendable {
    public var messageId: String
    /// At most 80.
    public var steps: [ProcessStep]
    /// How many steps were left out.
    public var more: Int

    public init(messageId: String, steps: [ProcessStep], more: Int = 0) {
        self.messageId = messageId
        self.steps = steps
        self.more = more
    }

    enum CodingKeys: String, CodingKey { case messageId, steps, more }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        messageId = try c.decode(String.self, forKey: .messageId)
        steps = try c.decodeIfPresent([ProcessStep].self, forKey: .steps) ?? []
        more = try c.decodeIfPresent(Int.self, forKey: .more) ?? 0
    }
}

public struct ProcessStep: Codable, Hashable, Sendable {
    public enum Status: Hashable, Sendable, Codable {
        case ok, error, running
        case unknown(String)

        public init(from decoder: Decoder) throws {
            switch try decoder.singleValueContainer().decode(String.self) {
            case "ok": self = .ok
            case "error": self = .error
            case "running": self = .running
            case let raw: self = .unknown(raw)
            }
        }

        public func encode(to encoder: Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .ok: try container.encode("ok")
            case .error: try container.encode("error")
            case .running: try container.encode("running")
            case .unknown(let raw): try container.encode(raw)
            }
        }
    }

    /// The tool's human name, e.g. 「运行命令」.
    public var tool: String
    public var toolCopyKey: String?
    /// One line about what it did or found.
    public var summary: String
    public var status: Status
    public var at: EpochMs?

    public init(tool: String, summary: String, status: Status = .ok, at: EpochMs? = nil) {
        self.tool = tool
        self.summary = summary
        self.status = status
        self.at = at
    }

    enum CodingKeys: String, CodingKey { case tool, toolCopyKey, summary, status, at }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        tool = try c.decodeIfPresent(String.self, forKey: .tool) ?? ""
        toolCopyKey = try c.decodeIfPresent(String.self, forKey: .toolCopyKey)
        summary = try c.decodeIfPresent(String.self, forKey: .summary) ?? ""
        status = try c.decodeIfPresent(Status.self, forKey: .status) ?? .ok
        at = try c.decodeIfPresent(EpochMs.self, forKey: .at)
    }
}

/// `PUT /v1/conversations/:id/process-view`.
public struct SetProcessViewRequest: Codable, Hashable, Sendable {
    public var view: ProcessView
}

public struct SetProcessViewResponse: Codable, Hashable, Sendable {
    public var conversationId: String
    public var processView: ProcessView

    public init(conversationId: String, processView: ProcessView) {
        self.conversationId = conversationId
        self.processView = processView
    }
}

// MARK: - Host draft

/// The host's draft of a conversation (the same one the desktop composer shows).
public struct Draft: Codable, Hashable, Sendable {
    public var text: String
    public var revision: Int

    public init(text: String, revision: Int) {
        self.text = text
        self.revision = revision
    }

    public static let empty = Draft(text: "", revision: 0)

    enum CodingKeys: String, CodingKey { case text, revision }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        text = try c.decodeIfPresent(String.self, forKey: .text) ?? ""
        revision = try c.decodeIfPresent(Int.self, forKey: .revision) ?? 0
    }
}

/// `PUT /v1/conversations/:id/draft`.
public struct SaveDraftRequest: Codable, Hashable, Sendable {
    public var text: String
    public var expectedRevision: Int
}

/// What a draft save came back with.
public enum DraftSaveResult: Equatable, Sendable {
    case saved(Draft)
    /// `409 draft_changed`: the host draft changed since `expectedRevision` (another device typed).
    case draftChanged(Draft)
}

/// The body of `409 draft_changed`.
struct DraftChangedBody: Decodable {
    var code: String
    var draft: Draft?
}

// MARK: - Presentation helpers

public extension Message {
    /// The bubbles the lead presentation shows: `bubbles`, or the whole text as one bubble
    /// when an older gateway sent none.
    var leadBubbles: [String] {
        if !bubbles.isEmpty { return bubbles }
        return text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? [] : [text]
    }
}

public extension MessageBlock.Card {
    /// What pressing a choice writes into the draft: 「<card title>：选「<label>」」.
    func draftSentence(for action: MessageBlock.Action) -> String {
        "\(title)：选「\(action.label)」"
    }
}
