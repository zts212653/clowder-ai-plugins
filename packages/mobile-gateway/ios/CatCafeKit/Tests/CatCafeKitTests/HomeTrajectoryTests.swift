import Foundation
import XCTest
@testable import CatCafeKit

final class HomeTrajectoryTests: XCTestCase {
    func testCanonicalTranscriptKeepsPromptStatesAndScopedToolInputsAndResults() throws {
        let source = """
        {
          "invocationId": "example-run",
          "promptInput": {
            "status": "available",
            "messages": [
              {"messageId":"example-trigger","status":"available","author":"user","excerpt":"Check the example."},
              {"messageId":"example-deleted","status":"deleted"},
              {"messageId":"example-invisible","status":"invisible"},
              {"messageId":"example-missing","status":"missing"}
            ]
          },
          "events": [
            {"sessionId":"example-session","threadId":"example-thread","invocationId":"example-run","catId":"example-cat",
             "event":{"type":"tool_use","toolUseId":"example-call","toolName":"check","toolInput":{"target":"fixture","extent":9223372036854775808}}},
            {"sessionId":"example-session","threadId":"example-thread","invocationId":"example-run","catId":"example-cat",
             "event":{"type":"tool_use","toolUseId":"example-call","toolExecutionRef":"example-child","toolName":"sample","toolInput":[1,2]}},
            {"sessionId":"example-session","threadId":"example-thread","invocationId":"example-run","catId":"example-cat",
             "event":{"type":"text","content":"Example progress"}},
            {"sessionId":"example-session","threadId":"example-thread","invocationId":"example-run","catId":"example-cat",
             "event":{"type":"tool_result","toolUseId":"example-call","toolExecutionRef":"example-child","toolResultStatus":"error","content":{"example":"Child result"}}},
            {"sessionId":"example-session","threadId":"example-thread","invocationId":"example-run","catId":"example-cat",
             "event":{"type":"tool_result","toolUseId":"example-call","toolResultStatus":"ok","content":[{"type":"text","text":"Example output"}]}},
            {"sessionId":"example-session","threadId":"example-thread","invocationId":"example-run","catId":"example-cat",
             "event":{"type":"tool_result","toolUseId":"example-unmatched","toolName":"read","content":"Standalone result"}}
          ]
        }
        """
        let detail = HomeTrajectory(try JSONDecoder().decode(JSONValue.self, from: Data(source.utf8)))
        XCTAssertEqual(detail.triggerMessages?.map(\.id), [
            "example-trigger", "example-deleted", "example-invisible", "example-missing",
        ])
        XCTAssertEqual(detail.triggerMessages?.map(\.content), [
            .available(excerpt: "Check the example."), .deleted, .invisible, .missing,
        ])
        XCTAssertEqual(detail.rows.map(\.id), [0, 1, 2, 5])
        guard detail.rows.count == 4, case .tool(let main) = detail.rows[0].content,
              case .tool(let child) = detail.rows[1].content, case .tool(let standalone) = detail.rows[3].content
        else { return XCTFail("Expected two paired calls and one standalone result") }
        XCTAssertEqual(main.name, "check")
        XCTAssertEqual(main.input?["target"]?.stringValue, "fixture")
        XCTAssertTrue(main.inputText?.contains("extent") == true)
        XCTAssertEqual(main.status, .done)
        XCTAssertEqual(main.resultText, "Example output")
        XCTAssertEqual(child.input?.arrayValue, [.int(1), .int(2)])
        XCTAssertEqual(child.status, .error)
        XCTAssertTrue(child.resultText?.contains("Child result") == true)
        XCTAssertEqual(detail.rows[2].content, .text("Example progress"))
        XCTAssertEqual(standalone.resultText, "Standalone result")
    }

    func testUnnumberedResultsConsumeTheNewestMatchingCallInTheirExecution() throws {
        let source = """
        {"events":[
          {"invocationId":"outer","event":{"type":"tool_use","toolName":"Read","toolInput":{"sample":"older"}}},
          {"invocationId":"outer","event":{"type":"tool_use","toolExecutionRef":"child","toolName":"Read","toolInput":{"sample":"child"}}},
          {"invocationId":"outer","event":{"type":"tool_use","toolName":"Read","toolInput":{"sample":"newer"}}},
          {"invocationId":"outer","event":{"type":"tool_use","toolName":"List"}},
          {"invocationId":"outer","event":{"type":"tool_result","toolName":"Read","toolResultStatus":"ok","content":"newer result"}},
          {"invocationId":"outer","event":{"type":"tool_result","executionRef":"other","toolName":"Read","toolResultStatus":"error","content":"other result"}},
          {"invocationId":"outer","event":{"type":"tool_result","executionRef":"child","toolName":"Read","toolResultStatus":"error","content":"child result"}},
          {"invocationId":"outer","event":{"type":"tool_result","toolName":"Read","toolResultStatus":"ok","content":"older result"}},
          {"invocationId":"outer","event":{"type":"tool_result","toolName":"Read","content":"unmatched result"}}
        ]}
        """
        let detail = HomeTrajectory(try JSONDecoder().decode(JSONValue.self, from: Data(source.utf8)))
        let tools = detail.rows.compactMap { row -> HomeTrajectory.Tool? in
            guard case .tool(let tool) = row.content else { return nil }
            return tool
        }
        XCTAssertEqual(detail.rows.map(\.id), [0, 1, 2, 3, 5, 8])
        XCTAssertEqual(tools.map { $0.input?["sample"]?.stringValue }, ["older", "child", "newer", nil, nil, nil])
        XCTAssertEqual(tools.map(\.status), [.done, .error, .done, .running, .error, .unknownResult])
        XCTAssertEqual(tools.map(\.resultText), [
            "older result", "child result", "newer result", nil, "other result", "unmatched result",
        ])
    }

    func testUnnumberedResultsRetireTheMatchedCallIdAndLeaveUnknownIdsSeparate() throws {
        let source = """
        {"events":[
          {"invocationId":"outer","event":{"type":"tool_start","id":"identified","name":"Read"}},
          {"invocationId":"outer","event":{"type":"tool_use","toolName":"Read"}},
          {"invocationId":"outer","event":{"type":"tool_result","toolUseId":"missing","toolName":"Read","content":"unknown id"}},
          {"invocationId":"outer","event":{"type":"tool_result","toolName":"Read","toolResultStatus":"ok","content":"name match"}},
          {"invocationId":"outer","event":{"type":"tool_result","toolResultStatus":"ok","content":"no name"}},
          {"invocationId":"outer","event":{"type":"tool_result","tool_use_id":"identified","toolName":"Read","content":"late numbered result"}}
        ]}
        """
        let detail = HomeTrajectory(try JSONDecoder().decode(JSONValue.self, from: Data(source.utf8)))
        let tools = detail.rows.compactMap { row -> HomeTrajectory.Tool? in
            guard case .tool(let tool) = row.content else { return nil }
            return tool
        }
        XCTAssertEqual(detail.rows.map(\.id), [0, 1, 2, 5])
        XCTAssertEqual(tools.map(\.status), [.done, .done, .unknownResult, .unknownResult])
        XCTAssertEqual(tools.map(\.resultText), ["no name", "name match", "unknown id", "late numbered result"])
    }

    func testUnavailablePromptDoesNotRenderAnExcerpt() {
        let detail = HomeTrajectory(.object([
            "promptInput": .object([
                "status": .string("unavailable"),
                "reason": .string("trigger_message_not_covered"),
                "messages": .array([]),
            ]),
        ]))
        XCTAssertNil(detail.triggerMessages)
        XCTAssertTrue(detail.rows.isEmpty)
    }
}
