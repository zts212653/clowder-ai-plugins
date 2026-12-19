import Foundation

/// Shared desktop/mobile UI language selection (matches `packages/web/src/components/shell/shell-language.ts`).
public enum ShellLanguage: String, Codable, Sendable, CaseIterable, Hashable {
    case zh
    case en
}

/// Data-only portable copy expression emitted by `GET /api/ui/shell-copy`.
/// Mirrors `packages/shared/src/types/shell-copy-table.ts` and decodes unknown future ops
/// as `.unsupported` so a newer host table never fails decoding.
public indirect enum CopyExpression: Sendable, Hashable, Decodable {
    case undefined
    case literal(JSONValue)
    case arg(Int)
    case concat([CopyExpression])
    case array([CopyExpression])
    case object([String: CopyExpression])
    case spread(CopyExpression)
    case get(value: CopyExpression, key: CopyExpression)
    case `if`(test: CopyExpression, yes: CopyExpression, no: CopyExpression)
    case binary(kind: String, left: CopyExpression, right: CopyExpression)
    case not(CopyExpression)
    case call(name: String, args: [CopyExpression])
    case unsupported(String)

    private enum CodingKeys: String, CodingKey {
        case op, value, index, args, fields, key, test, yes, no, kind, left, right, name
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let op = try c.decode(String.self, forKey: .op)
        switch op {
        case "undefined":
            self = .undefined
        case "literal":
            self = .literal(try c.decode(JSONValue.self, forKey: .value))
        case "arg":
            self = .arg(try c.decode(Int.self, forKey: .index))
        case "concat":
            self = .concat(try c.decode([CopyExpression].self, forKey: .args))
        case "array":
            self = .array(try c.decode([CopyExpression].self, forKey: .args))
        case "object":
            self = .object(try c.decode([String: CopyExpression].self, forKey: .fields))
        case "spread":
            self = .spread(try c.decode(CopyExpression.self, forKey: .value))
        case "get":
            self = .get(
                value: try c.decode(CopyExpression.self, forKey: .value),
                key: try c.decode(CopyExpression.self, forKey: .key)
            )
        case "if":
            self = .if(
                test: try c.decode(CopyExpression.self, forKey: .test),
                yes: try c.decode(CopyExpression.self, forKey: .yes),
                no: try c.decode(CopyExpression.self, forKey: .no)
            )
        case "binary":
            self = .binary(
                kind: try c.decode(String.self, forKey: .kind),
                left: try c.decode(CopyExpression.self, forKey: .left),
                right: try c.decode(CopyExpression.self, forKey: .right)
            )
        case "not":
            self = .not(try c.decode(CopyExpression.self, forKey: .value))
        case "call":
            self = .call(
                name: try c.decode(String.self, forKey: .name),
                args: try c.decode([CopyExpression].self, forKey: .args)
            )
        default:
            self = .unsupported(op)
        }
    }
}

public struct ShellCopyEntryV1: Decodable, Sendable, Hashable {
    public let parameters: [String]
    public let zh: CopyExpression
    public let en: CopyExpression

    public init(parameters: [String] = [], zh: CopyExpression, en: CopyExpression) {
        self.parameters = parameters
        self.zh = zh
        self.en = en
    }

    public func expression(for language: ShellLanguage) -> CopyExpression {
        language == .en ? en : zh
    }
}

public struct ShellCopyTableV1: Decodable, Sendable {
    public let v: Int
    public let version: String
    public let entries: [String: ShellCopyEntryV1]

    public init(v: Int = 1, version: String, entries: [String: ShellCopyEntryV1]) {
        self.v = v
        self.version = version
        self.entries = entries
    }
}

public enum ShellCopyEvaluationError: Error, Sendable, Equatable {
    case unsupportedOp(String)
    case unsupportedOperator(String)
    case unsupportedCall(String)
}

/// Exact Swift port of `packages/shared/src/render-shell-copy.ts#evaluateCopyExpression`.
public enum ShellCopyEvaluator {
    public static func evaluate(_ expression: CopyExpression, args: [JSONValue?] = []) throws -> JSONValue? {
        func run(_ expr: CopyExpression) throws -> JSONValue? {
            try evaluate(expr, args: args)
        }

        switch expression {
        case .undefined:
            return nil
        case .literal(let value):
            return value
        case .arg(let index):
            return args.indices.contains(index) ? args[index] : nil
        case .concat(let parts):
            let pieces = try parts.map { jsString(try run($0)) }
            return .string(pieces.joined())
        case .object(let fields):
            var result: [String: JSONValue] = [:]
            result.reserveCapacity(fields.count)
            for (k, v) in fields {
                result[k] = try run(v) ?? .null
            }
            return .object(result)
        case .array(let parts):
            var result: [JSONValue] = []
            for part in parts {
                if case .spread(let inner) = part {
                    if case .array(let spreadItems) = try run(inner) {
                        result.append(contentsOf: spreadItems)
                    }
                } else {
                    result.append(try run(part) ?? .null)
                }
            }
            return .array(result)
        case .spread(let inner):
            return try run(inner)
        case .not(let inner):
            return .bool(!isTruthy(try run(inner)))
        case .get(let targetExpr, let keyExpr):
            let target = try run(targetExpr)
            let key = jsString(try run(keyExpr))
            if key == "length" {
                if case .string(let s) = target { return .number(Double(s.utf16.count)) }
                if case .array(let arr) = target { return .number(Double(arr.count)) }
            }
            if case .object(let obj) = target {
                return obj[key]
            }
            if case .array(let arr) = target, let idx = Int(key), arr.indices.contains(idx) {
                return arr[idx]
            }
            return nil
        case .if(let testExpr, let yesExpr, let noExpr):
            return isTruthy(try run(testExpr)) ? try run(yesExpr) : try run(noExpr)
        case .binary(let kind, let leftExpr, let rightExpr):
            let left = try run(leftExpr)
            if kind == "&&" { return isTruthy(left) ? try run(rightExpr) : left }
            if kind == "||" { return isTruthy(left) ? left : try run(rightExpr) }
            if kind == "??" {
                if let left, !left.isNull { return left }
                return try run(rightExpr)
            }
            let right = try run(rightExpr)
            switch kind {
            case "===":
                return .bool(strictEquals(left, right))
            case "!==":
                return .bool(!strictEquals(left, right))
            case ">":
                return .bool(jsNumber(left) > jsNumber(right))
            case "<":
                return .bool(jsNumber(left) < jsNumber(right))
            case ">=":
                return .bool(jsNumber(left) >= jsNumber(right))
            case "<=":
                return .bool(jsNumber(left) <= jsNumber(right))
            case "+":
                if isString(left) || isString(right) {
                    return .string(jsString(left) + jsString(right))
                }
                return .number(jsNumber(left) + jsNumber(right))
            case "-":
                return .number(jsNumber(left) - jsNumber(right))
            case "*":
                return .number(jsNumber(left) * jsNumber(right))
            case "/":
                return .number(jsNumber(left) / jsNumber(right))
            case "%":
                return .number(jsNumber(left).truncatingRemainder(dividingBy: jsNumber(right)))
            default:
                throw ShellCopyEvaluationError.unsupportedOperator(kind)
            }
        case .call(let name, let argExprs):
            let evaluated = try argExprs.map(run)
            return try invoke(name, args: evaluated)
        case .unsupported(let op):
            throw ShellCopyEvaluationError.unsupportedOp(op)
        }
    }

    public static func renderString(_ expression: CopyExpression, args: [JSONValue?] = []) throws -> String {
        let value = try evaluate(expression, args: args)
        return jsString(value)
    }

    private static func invoke(_ name: String, args: [JSONValue?]) throws -> JSONValue? {
        let value = args.indices.contains(0) ? args[0] : nil
        let first = args.indices.contains(1) ? args[1] : nil
        let second = args.indices.contains(2) ? args[2] : nil

        switch name {
        case "String":
            return .string(jsString(value))
        case "Number":
            return .number(jsNumber(value))
        case "Math.floor":
            return .number(floor(jsNumber(value)))
        case "Math.round":
            let n = jsNumber(value)
            return .number(n.isNaN || n.isInfinite ? n : floor(n + 0.5))
        case "Math.ceil":
            return .number(ceil(jsNumber(value)))
        case "Math.max":
            if args.isEmpty { return .number(-.infinity) }
            var best = -Double.infinity
            for a in args {
                let n = jsNumber(a)
                if n.isNaN { return .number(.nan) }
                if n > best { best = n }
            }
            return .number(best)
        case "Math.min":
            if args.isEmpty { return .number(.infinity) }
            var best = Double.infinity
            for a in args {
                let n = jsNumber(a)
                if n.isNaN { return .number(.nan) }
                if n < best { best = n }
            }
            return .number(best)
        case "join":
            let sep = first == nil ? "," : jsString(first)
            if case .array(let arr) = value {
                let parts = arr.map { elem -> String in
                    if case .null = elem { return "" }
                    return jsString(elem)
                }
                return .string(parts.joined(separator: sep))
            }
            return .string("")
        case "filterTruthy":
            if case .array(let arr) = value {
                return .array(arr.filter { isTruthy($0) })
            }
            return .array([])
        case "toLowerCase":
            return .string(jsString(value).lowercased())
        case "toUpperCase":
            return .string(jsString(value).uppercased())
        case "startsWith":
            return .bool(jsString(value).hasPrefix(jsString(first)))
        case "includes":
            if case .array(let arr) = value {
                return .bool(arr.contains { strictEquals($0, first) })
            }
            return .bool(jsString(value).contains(jsString(first)))
        case "slice":
            let startIdx = Int(jsNumber(first).isNaN ? 0 : jsNumber(first))
            let endIdx: Int? = second == nil ? nil : Int(jsNumber(second).isNaN ? 0 : jsNumber(second))
            if case .string(let s) = value {
                return .string(jsSliceString(s, start: startIdx, end: endIdx))
            }
            if case .array(let arr) = value {
                return .array(jsSliceArray(arr, start: startIdx, end: endIdx))
            }
            return .string("")
        case "toFixed":
            let digits = max(0, min(20, Int(jsNumber(first).isNaN ? 0 : jsNumber(first))))
            return .string(String(format: "%.\(digits)f", jsNumber(value)))
        case "trimDecimalZero":
            let s = jsString(value)
            return .string(s.hasSuffix(".0") ? String(s.dropLast(2)) : s)
        case "toLocaleString":
            let n = jsNumber(value)
            let formatter = NumberFormatter()
            formatter.numberStyle = .decimal
            if let loc = first?.stringValue, !loc.isEmpty {
                formatter.locale = Locale(identifier: loc)
            }
            return .string(formatter.string(from: NSNumber(value: n)) ?? jsString(.number(n)))
        case "dateTime":
            let ms = jsNumber(value)
            guard ms.isFinite else { return .string("Invalid Date") }
            let date = Date(timeIntervalSince1970: ms / 1000.0)
            let formatter = DateFormatter()
            formatter.dateStyle = .short
            formatter.timeStyle = .medium
            if let loc = first?.stringValue, !loc.isEmpty {
                formatter.locale = Locale(identifier: loc)
            }
            return .string(formatter.string(from: date))
        case "regexTest":
            let pattern = jsString(value)
            let flags = jsString(first)
            let target = jsString(second)
            var options: NSRegularExpression.Options = []
            if flags.contains("i") { options.insert(.caseInsensitive) }
            if flags.contains("m") { options.insert(.anchorsMatchLines) }
            if flags.contains("s") { options.insert(.dotMatchesLineSeparators) }
            guard let regex = try? NSRegularExpression(pattern: pattern, options: options) else {
                return .bool(false)
            }
            let range = NSRange(target.startIndex..<target.endIndex, in: target)
            return .bool(regex.firstMatch(in: target, options: [], range: range) != nil)
        default:
            throw ShellCopyEvaluationError.unsupportedCall(name)
        }
    }

    private static func isString(_ value: JSONValue?) -> Bool {
        if case .string = value { return true }
        return false
    }

    private static func isTruthy(_ value: JSONValue?) -> Bool {
        guard let value else { return false }
        switch value {
        case .null: return false
        case .bool(let b): return b
        case .number(let n): return n != 0 && !n.isNaN
        case .string(let s): return !s.isEmpty
        case .array, .object: return true
        }
    }

    private static func strictEquals(_ lhs: JSONValue?, _ rhs: JSONValue?) -> Bool {
        switch (lhs, rhs) {
        case (nil, nil): return true
        case (nil, _), (_, nil): return false
        case (.some(let a), .some(let b)):
            return JSONValue.structurallyEqual(a, b)
        }
    }

    public static func jsString(_ value: JSONValue?) -> String {
        guard let value else { return "undefined" }
        switch value {
        case .null: return "null"
        case .bool(let b): return b ? "true" : "false"
        case .number(let n):
            if n.isNaN { return "NaN" }
            if n.isInfinite { return n > 0 ? "Infinity" : "-Infinity" }
            if n == 0 { return "0" }
            if n.rounded() == n && abs(n) < 1e15 {
                return String(Int64(n))
            }
            return String(n)
        case .string(let s): return s
        case .array(let arr): return arr.map { jsString($0) }.joined(separator: ",")
        case .object: return "[object Object]"
        }
    }

    private static func jsNumber(_ value: JSONValue?) -> Double {
        guard let value else { return .nan }
        switch value {
        case .null: return 0
        case .bool(let b): return b ? 1 : 0
        case .number(let n): return n
        case .string(let s):
            let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { return 0 }
            return Double(trimmed) ?? .nan
        case .array(let arr):
            if arr.isEmpty { return 0 }
            if arr.count == 1 { return jsNumber(arr[0]) }
            return .nan
        case .object:
            return .nan
        }
    }

    private static func jsSliceString(_ s: String, start: Int, end: Int?) -> String {
        let units = Array(s.utf16)
        let len = units.count
        let sIdx = start < 0 ? max(len + start, 0) : min(start, len)
        let rawEnd = end ?? len
        let eIdx = rawEnd < 0 ? max(len + rawEnd, 0) : min(rawEnd, len)
        guard eIdx > sIdx else { return "" }
        return String(decoding: units[sIdx..<eIdx], as: UTF16.self)
    }

    private static func jsSliceArray<T>(_ arr: [T], start: Int, end: Int?) -> [T] {
        let len = arr.count
        let sIdx = start < 0 ? max(len + start, 0) : min(start, len)
        let rawEnd = end ?? len
        let eIdx = rawEnd < 0 ? max(len + rawEnd, 0) : min(rawEnd, len)
        guard eIdx > sIdx else { return [] }
        return Array(arr[sIdx..<eIdx])
    }
}

/// Runtime shell-copy store backed by a bundled fallback snapshot (`todo-shell-copy-fallback.json`)
/// plus optional runtime updates fetched from `GET /v1/ui/shell-copy`.
/// Unknown expressions or keys missing from a runtime table automatically fall back to the bundled table.
public final class ShellCopyStore: @unchecked Sendable {
    private let lock = NSLock()
    private let bundled: ShellCopyTableV1
    private var runtime: ShellCopyTableV1?
    private var etagValue: String?

    public init(bundled: ShellCopyTableV1? = nil, runtime: ShellCopyTableV1? = nil) {
        self.bundled = bundled ?? Self.loadBundledFallback()
        self.runtime = runtime
    }

    public static func loadBundledFallback() -> ShellCopyTableV1 {
        guard let url = Bundle.module.url(forResource: "todo-shell-copy-fallback", withExtension: "json"),
              let data = try? Data(contentsOf: url),
              let table = try? JSONDecoder().decode(ShellCopyTableV1.self, from: data)
        else {
            return ShellCopyTableV1(v: 1, version: "empty-fallback", entries: [:])
        }
        return table
    }

    public var currentVersion: String {
        lock.lock()
        defer { lock.unlock() }
        return runtime?.version ?? bundled.version
    }

    public var currentETag: String? {
        lock.lock()
        defer { lock.unlock() }
        return etagValue
    }

    public func updateRuntime(_ table: ShellCopyTableV1, etag: String?) {
        lock.lock()
        defer { lock.unlock() }
        self.runtime = table
        self.etagValue = etag ?? "\"\(table.version)\""
    }

    public func hasKey(_ key: String) -> Bool {
        lock.lock()
        let rt = runtime
        lock.unlock()
        return rt?.entries[key] != nil || bundled.entries[key] != nil
    }

    /// Evaluates `key` in `language` with positional `args`.
    /// Tries the runtime table first; if missing or if the runtime expression contains an unknown op/call,
    /// falls back to the bundled entry for the same key.
    public func text(_ key: String, args: [JSONValue?] = [], language: ShellLanguage) -> String {
        lock.lock()
        let rtEntry = runtime?.entries[key]
        lock.unlock()

        if let rtEntry, let rendered = try? ShellCopyEvaluator.renderString(rtEntry.expression(for: language), args: args) {
            return rendered
        }
        if let fallbackEntry = bundled.entries[key],
           let rendered = try? ShellCopyEvaluator.renderString(fallbackEntry.expression(for: language), args: args)
        {
            return rendered
        }
        return key
    }

    /// Evaluates a raw expression value (used for copy entries that return structured objects/arrays).
    public func value(_ key: String, args: [JSONValue?] = [], language: ShellLanguage) -> JSONValue? {
        lock.lock()
        let rtEntry = runtime?.entries[key]
        lock.unlock()

        if let rtEntry, let evaluated = try? ShellCopyEvaluator.evaluate(rtEntry.expression(for: language), args: args) {
            return evaluated
        }
        if let fallbackEntry = bundled.entries[key],
           let evaluated = try? ShellCopyEvaluator.evaluate(fallbackEntry.expression(for: language), args: args)
        {
            return evaluated
        }
        return nil
    }
}
