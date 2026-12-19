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
