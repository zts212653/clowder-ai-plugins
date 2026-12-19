import Foundation

public struct HomeStopReceipt: Decodable, Sendable {
    public let stopIntentPersistence: String?
}

public extension GatewayClient {
    func readHomeHappeningNow() async throws -> HomeHappeningNow {
        let (data, _) = try await perform("GET", path: ["v1", "home", "happening-now"], timeout: 15)
        let projection = try decode(HomeHappeningNow.self, data)
        guard projection.v == 1 else { throw GatewayError.decoding("Unsupported Home projection") }
        return projection
    }

    func stopHomeLiveExecution(_ execution: HomeLiveExecution) async throws -> HomeStopReceipt {
        guard execution.canStop, let invocation = execution.turnInvocationId else {
            throw GatewayError.decoding("Live execution identity unavailable")
        }
        let path = ["v1", "conversations", execution.threadId, "executions", execution.executionId, "cancel"]
        let body = try encoder.encode(["catId": execution.catId, "expectedInvocationId": invocation])
        let (data, _) = try await perform("POST", path: path, body: body, timeout: 15)
        return try decode(HomeStopReceipt.self, data)
    }

    func cancelHomeHold(_ taskId: String) async throws {
        // The host uses 404 when a wait already fired or was cancelled elsewhere.
        _ = try await perform("DELETE", path: ["v1", "home", "holds", taskId], passing: [404])
    }

    func readHomeJob(_ taskId: String) async throws -> JSONValue {
        let (data, _) = try await perform("GET", path: ["v1", "home", "holds", taskId])
        return try decode(JSONValue.self, data)
    }

    func readHomeTrajectory(_ execution: HomeLiveExecution) async throws -> JSONValue {
        guard let invocation = execution.turnInvocationId else {
            throw GatewayError.decoding("Live execution identity unavailable")
        }
        let path = ["v1", "conversations", execution.threadId, "trajectory", invocation]
        let (data, _) = try await perform("GET", path: path)
        let resolution = try decode(JSONValue.self, data)
        guard resolution["threadId"]?.stringValue == execution.threadId,
              resolution["invocationId"]?.stringValue == invocation,
              let session = resolution["sessionId"]?.stringValue, !session.isEmpty else {
            throw GatewayError.decoding("Trajectory identity did not match")
        }
        let (detail, _) = try await perform("GET", path: ["v1", "home", "sessions", session, "invocations", invocation])
        let transcript = try decode(JSONValue.self, detail)
        guard transcript["invocationId"]?.stringValue == invocation,
              let summary = transcript["summary"], let events = transcript["events"]?.arrayValue,
              summary["sessionId"]?.stringValue == session, summary["threadId"]?.stringValue == execution.threadId,
              summary["invocationId"]?.stringValue == invocation,
              events.allSatisfy({
                  $0["invocationId"]?.stringValue == invocation && $0["sessionId"]?.stringValue == session
                      && $0["threadId"]?.stringValue == execution.threadId
              }) else {
            throw GatewayError.decoding("Trajectory detail did not match")
        }
        return transcript
    }
}
