import Foundation

/// One dispatched Server-Sent Event.
public struct SSEEvent: Hashable, Sendable {
    /// The last event id at dispatch time (persists across events, per the SSE spec).
    public var id: String?
    /// `event:` field; `message` when absent.
    public var event: String
    public var data: String

    public init(id: String?, event: String, data: String) {
        self.id = id
        self.event = event
        self.data = data
    }
}

/// Line-level SSE parser following the WHATWG event-stream rules:
/// `:` lines are comments, `data:` lines join with `\n`, a blank line dispatches,
/// an event with no data is dropped, `id` without NUL updates the last event id.
public struct SSEParser: Sendable {
    public enum Output: Hashable, Sendable {
        case event(SSEEvent)
        /// A comment line such as `: ping` (text after the colon, leading space removed).
        case comment(String)
    }

    public private(set) var lastEventId: String?
    public private(set) var retryMilliseconds: Int?
    private var eventName: String?
    private var dataLines: [String] = []

    public init(lastEventId: String? = nil) {
        self.lastEventId = lastEventId
    }

    public mutating func feed(line: String) -> Output? {
        if line.isEmpty {
            defer {
                eventName = nil
                dataLines = []
            }
            guard !dataLines.isEmpty else { return nil }
            return .event(SSEEvent(id: lastEventId, event: eventName ?? "message", data: dataLines.joined(separator: "\n")))
        }
        if line.hasPrefix(":") {
            return .comment(Self.dropOneLeadingSpace(line.dropFirst()))
        }
        let field: Substring
        let value: String
        if let colon = line.firstIndex(of: ":") {
            field = line[..<colon]
            value = Self.dropOneLeadingSpace(line[line.index(after: colon)...])
        } else {
            field = Substring(line)
            value = ""
        }
        switch field {
        case "event": eventName = value
        case "data": dataLines.append(value)
        case "id": if !value.contains("\u{0}") { lastEventId = value }
        case "retry": if let ms = Int(value), ms >= 0 { retryMilliseconds = ms }
        default: break
        }
        return nil
    }

    /// Parses a whole stream body (used by tests and fixtures).
    public static func parse(_ text: String) -> [Output] {
        var splitter = SSELineSplitter()
        var parser = SSEParser()
        var outputs: [Output] = []
        for byte in Array(text.utf8) {
            if let line = splitter.push(byte), let output = parser.feed(line: line) {
                outputs.append(output)
            }
        }
        return outputs
    }

    private static func dropOneLeadingSpace(_ text: Substring) -> String {
        text.first == " " ? String(text.dropFirst()) : String(text)
    }
}

/// Splits a byte stream into lines on LF, CRLF or a lone CR. Splitting happens
/// on bytes, which never occur inside a multi-byte UTF-8 sequence, so each
/// complete line decodes on its own.
public struct SSELineSplitter: Sendable {
    private var buffer: [UInt8] = []
    private var lastWasCR = false

    public init() {}

    public mutating func push(_ byte: UInt8) -> String? {
        switch byte {
        case 0x0A:
            if lastWasCR {
                lastWasCR = false
                return nil
            }
            return flush()
        case 0x0D:
            lastWasCR = true
            return flush()
        default:
            lastWasCR = false
            buffer.append(byte)
            return nil
        }
    }

    private mutating func flush() -> String {
        defer { buffer.removeAll(keepingCapacity: true) }
        return String(decoding: buffer, as: UTF8.self)
    }
}

// MARK: - Typed gateway events

public struct DeltaEvent: Codable, Hashable, Sendable {
    public enum Mode: String, Codable, Sendable { case append, replace }
    public var conversationId: String
    public var streamId: String
    public var catId: String?
    public var text: String
    public var mode: Mode
}

public struct MessageEvent: Codable, Hashable, Sendable {
    public var conversationId: String
    public var message: Message
    public var replacesStreamId: String?
    /// Whether a paired iPhone had this conversation open in the foreground when this event was published.
    public var phoneFocused: Bool

    public init(conversationId: String, message: Message, replacesStreamId: String? = nil, phoneFocused: Bool = false) {
        self.conversationId = conversationId
        self.message = message
        self.replacesStreamId = replacesStreamId
        self.phoneFocused = phoneFocused
    }

    enum CodingKeys: String, CodingKey { case conversationId, message, replacesStreamId, phoneFocused }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        conversationId = try c.decode(String.self, forKey: .conversationId)
        message = try c.decode(Message.self, forKey: .message)
        replacesStreamId = try c.decodeIfPresent(String.self, forKey: .replacesStreamId)
        phoneFocused = try c.decodeIfPresent(Bool.self, forKey: .phoneFocused) ?? false
    }
}

public struct StatusEvent: Codable, Hashable, Sendable {
    public var conversationId: String
    public var status: ConversationStatus
}

/// The events of `GET /v1/events`, decoded.
public enum GatewayEvent: Hashable, Sendable {
    case status(StatusEvent)
    case delta(DeltaEvent)
    case message(MessageEvent)
    case home(HomeResponse)
    case attention(AttentionChangedEvent)
    case threadAttentionChanged
    case reset
    case unknown(name: String)

    public init(_ event: SSEEvent) throws {
        let data = Data(event.data.utf8)
        let decoder = JSONDecoder()
        switch event.event {
        case "status": self = .status(try decoder.decode(StatusEvent.self, from: data))
        case "delta": self = .delta(try decoder.decode(DeltaEvent.self, from: data))
        case "message": self = .message(try decoder.decode(MessageEvent.self, from: data))
        case "home": self = .home(try decoder.decode(HomeResponse.self, from: data))
        case "attention": self = .attention(try decoder.decode(AttentionChangedEvent.self, from: data))
        case "thread_attention_changed": self = .threadAttentionChanged
        case "reset": self = .reset
        default: self = .unknown(name: event.event)
        }
    }
}
