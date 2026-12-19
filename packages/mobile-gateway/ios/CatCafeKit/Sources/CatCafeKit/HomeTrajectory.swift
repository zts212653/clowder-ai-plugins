import Foundation

/// The trigger messages and useful timeline rows of a canonical invocation transcript.
public struct HomeTrajectory: Sendable {
    public struct TriggerMessage: Equatable, Identifiable, Sendable {
        public enum Content: Equatable, Sendable {
            case available(excerpt: String)
            case deleted, invisible, missing
        }

        public let id: String
        public let content: Content

        fileprivate init?(_ value: JSONValue) {
            guard let id = value["messageId"]?.stringValue else { return nil }
            self.id = id
            switch value["status"]?.stringValue {
            case "available":
                guard let excerpt = value["excerpt"]?.stringValue else { return nil }
                content = .available(excerpt: excerpt)
            case "deleted": content = .deleted
            case "invisible": content = .invisible
            case "missing": content = .missing
            default: return nil
            }
        }
    }

    public struct Tool: Equatable, Sendable {
        public enum Status: String, Sendable { case running, done, error, unknownResult }

        public fileprivate(set) var name: String?
        public fileprivate(set) var status: Status
        public fileprivate(set) var input: JSONValue?
        public fileprivate(set) var result: JSONValue?

        public var inputText: String? { input.flatMap(HomeTrajectory.prettyJSON) }

        public var resultText: String? {
            guard let result else { return nil }
            if let text = result.stringValue { return text }
            if let parts = result.arrayValue {
                let texts = parts.compactMap(HomeTrajectory.textPart)
                if !texts.isEmpty && texts.count == parts.count { return texts.joined(separator: "\n") }
            }
            return HomeTrajectory.prettyJSON(result)
        }
    }

    public struct Row: Identifiable, Sendable {
        public enum Content: Equatable, Sendable {
            case text(String)
            case tool(Tool)
        }

        public let id: Int
        public let content: Content
    }

    public let triggerMessages: [TriggerMessage]?
    public let rows: [Row]

    public init(_ envelope: JSONValue) {
        let trigger = envelope["promptInput"]
        triggerMessages = trigger?["status"]?.stringValue == "available"
            ? trigger?["messages"]?.arrayValue?.compactMap(TriggerMessage.init)
            : nil
        rows = Self.timeline(envelope["events"]?.arrayValue ?? [])
    }

    private static func timeline(_ records: [JSONValue]) -> [Row] {
        var rows: [Row] = []
        var pendingTools: [[String]: Int] = [:]
        for (index, record) in records.enumerated() {
            guard let event = record["event"] else { continue }
            let name = event["toolName"]?.stringValue ?? event["name"]?.stringValue
            switch event["type"]?.stringValue {
            case "tool_use", "tool_start":
                let nativeId = event["toolUseId"]?.stringValue ?? event["id"]?.stringValue
                if let key = toolKey(record, event: event, nativeId: nativeId) { pendingTools[key] = rows.count }
                let tool = Tool(name: name, status: .running, input: event["toolInput"] ?? event["input"], result: nil)
                rows.append(Row(id: index, content: .tool(tool)))
            case "tool_result":
                let nativeId = event["toolUseId"]?.stringValue ?? event["tool_use_id"]?.stringValue
                let key = toolKey(record, event: event, nativeId: nativeId)
                let previous = key.flatMap { pendingTools.removeValue(forKey: $0) }
                var tool = Tool(name: name, status: .unknownResult, input: nil, result: nil)
                if let previous, case .tool(let pending) = rows[previous].content { tool = pending }
                tool.name = tool.name ?? name
                tool.input = event["toolInput"] ?? tool.input
                tool.result = event["content"]
                tool.status = resultStatus(event)
                if let previous {
                    rows[previous] = Row(id: rows[previous].id, content: .tool(tool))
                } else {
                    rows.append(Row(id: index, content: .tool(tool)))
                }
            default:
                if let text = eventText(event) { rows.append(Row(id: index, content: .text(text))) }
            }
        }
        return rows
    }

    // Match desktop scoping: explicit child execution takes precedence over the transcript envelope.
    private static func toolKey(_ record: JSONValue, event: JSONValue, nativeId: String?) -> [String]? {
        guard let nativeId, !nativeId.isEmpty else { return nil }
        let execution = [event["toolExecutionRef"], event["executionRef"], event["turnInvocationId"], record["invocationId"]]
            .compactMap { $0?.stringValue }.first { !$0.isEmpty }
        return [record["threadId"]?.stringValue ?? "", record["catId"]?.stringValue ?? "",
                record["sessionId"]?.stringValue ?? "", execution ?? "", nativeId]
    }

    private static func resultStatus(_ event: JSONValue) -> Tool.Status {
        switch event["toolResultStatus"]?.stringValue {
        case "ok": return .done
        case "error": return .error
        case "unknown": return .unknownResult
        default:
            guard let failed = event["is_error"]?.boolValue else { return .unknownResult }
            return failed ? .error : .done
        }
    }

    private static func eventText(_ event: JSONValue) -> String? {
        switch event["type"]?.stringValue {
        case "assistant", "text", "assistant_text", "user", "context", "system":
            if let content = event["content"]?.stringValue { return content }
            let parts = event["content"]?.arrayValue ?? event["message"]?["content"]?.arrayValue ?? []
            let text = parts.compactMap(textPart).joined(separator: "\n")
            return text.isEmpty ? event["text"]?.stringValue : text
        case "error":
            return event["error"]?.stringValue ?? event["message"]?.stringValue
        default:
            return nil
        }
    }

    private static func textPart(_ value: JSONValue) -> String? {
        value["type"]?.stringValue == "text" ? value["text"]?.stringValue : nil
    }

    private static func prettyJSON(_ value: JSONValue) -> String? {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        return (try? encoder.encode(value)).map { String(decoding: $0, as: UTF8.self) }
    }
}
