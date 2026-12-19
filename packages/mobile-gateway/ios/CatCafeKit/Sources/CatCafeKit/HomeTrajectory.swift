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
        var pendingTools = PendingToolCalls()
        for (index, record) in records.enumerated() {
            guard let event = record["event"] else { continue }
            let name = event["toolName"]?.stringValue ?? event["name"]?.stringValue
            switch event["type"]?.stringValue {
            case "tool_use", "tool_start":
                let nativeId = event["toolUseId"]?.stringValue ?? event["id"]?.stringValue
                let scope = toolScope(record, event: event)
                pendingTools.append(scope: scope, nativeId: nativeId, name: name, rowIndex: rows.count)
                let tool = Tool(name: name, status: .running, input: event["toolInput"] ?? event["input"], result: nil)
                rows.append(Row(id: index, content: .tool(tool)))
            case "tool_result":
                let nativeId = event["toolUseId"]?.stringValue ?? event["tool_use_id"]?.stringValue
                let scope = toolScope(record, event: event)
                let previous = pendingTools.consume(scope: scope, nativeId: nativeId, name: name)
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

    // Explicit child execution takes precedence over the transcript envelope.
    private static func toolScope(_ record: JSONValue, event: JSONValue) -> [String] {
        let execution = [event["toolExecutionRef"], event["executionRef"], event["turnInvocationId"], record["invocationId"]]
            .compactMap { $0?.stringValue }.first { !$0.isEmpty }
        return [record["threadId"]?.stringValue ?? "", record["catId"]?.stringValue ?? "",
                record["sessionId"]?.stringValue ?? "", execution ?? ""]
    }

    private struct PendingToolCalls {
        private struct Call {
            let rowIndex: Int
            let name: String
            let key: [String]?
        }

        private var callsByScope: [[String]: [Call]] = [:]
        private var rowsByKey: [[String]: Int] = [:]

        mutating func append(scope: [String], nativeId: String?, name: String?, rowIndex: Int) {
            let key = Self.key(scope: scope, nativeId: nativeId)
            let toolName = name ?? ""
            callsByScope[scope, default: []].append(
                Call(rowIndex: rowIndex, name: toolName.isEmpty ? "unknown" : toolName, key: key)
            )
            if let key { rowsByKey[key] = rowIndex }
        }

        mutating func consume(scope: [String], nativeId: String?, name: String?) -> Int? {
            let index: Int?
            if let key = Self.key(scope: scope, nativeId: nativeId) {
                guard let rowIndex = rowsByKey[key] else { return nil }
                index = callsByScope[scope]?.lastIndex { $0.rowIndex == rowIndex }
            } else {
                // Some providers omit the ID. Match the newest pending call as desktop does.
                index = callsByScope[scope]?.lastIndex { name == nil || $0.name == name }
            }
            guard let index, let call = callsByScope[scope]?.remove(at: index) else { return nil }
            if let key = call.key { rowsByKey.removeValue(forKey: key) }
            return call.rowIndex
        }

        private static func key(scope: [String], nativeId: String?) -> [String]? {
            guard let nativeId, !nativeId.isEmpty else { return nil }
            return scope + [nativeId]
        }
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
