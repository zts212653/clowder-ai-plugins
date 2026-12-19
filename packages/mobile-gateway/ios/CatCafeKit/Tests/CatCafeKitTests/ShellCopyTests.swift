import XCTest
@testable import CatCafeKit

final class ShellCopyTests: XCTestCase {
    func testBundledFallbackLoadsAndRendersBilingualDesktopKeys() {
        let store = ShellCopyStore()
        XCTAssertTrue(store.hasKey("mailboxV2Copy.title"))
        XCTAssertTrue(store.hasKey("proposalCardCopy.agree"))
        XCTAssertTrue(store.hasKey("scheduleApprovalCopy.approveCreate"))
        XCTAssertTrue(store.hasKey("domainApprovalCopy.approve"))
        XCTAssertTrue(store.hasKey("mailboxV2RoundCopy.approveAll"))

        XCTAssertEqual(store.text("proposalCardCopy.agree", language: .zh), "同意")
        XCTAssertEqual(store.text("proposalCardCopy.agree", language: .en), "Approve")
        XCTAssertEqual(store.text("mailboxV2Copy.title", language: .en), "To-do")
        XCTAssertFalse(store.text("mailboxV2Copy.title", language: .zh).isEmpty)

        // Dynamic plural / parameterized expressions from host shell-copy.generated.json.
        let restZh = store.text("mailboxV2RoundCopy.approveRest", args: [.int(3)], language: .zh)
        let restEn = store.text("mailboxV2RoundCopy.approveRest", args: [.int(3)], language: .en)
        XCTAssertTrue(restZh.contains("3"), "Expected count in zh copy, got: \(restZh)")
        XCTAssertTrue(restEn.contains("3"), "Expected count in en copy, got: \(restEn)")
        XCTAssertNotEqual(restZh, restEn)

        XCTAssertEqual(store.currentVersion, "f0b6ae1dacddf340baf67cb705d515c20c54724ff8b0732fb824bd9ef6619329")
        XCTAssertEqual(store.text("trajectoryCopy.triggerInput", language: .zh), "触发输入")
        XCTAssertEqual(store.text("trajectoryCopy.toolDetails", language: .en), "View input and result")
        XCTAssertEqual(store.text("headerCountsCopy.subThreads", language: .zh), "子对话")
        XCTAssertEqual(store.text("headerCountsCopy.subThreads", language: .en), "Sub-threads")
        XCTAssertEqual(store.text("headerCountsCopy.subThreadsRunning", args: [.int(2)], language: .zh), "2 条在跑")
        XCTAssertEqual(store.text("headerCountsCopy.subThreadsRunning", args: [.int(2)], language: .en), "2 running")
        XCTAssertEqual(store.text("headerCountsCopy.subThreadsSummary", args: [.int(3), .int(2)], language: .zh), "3 · 2 条在跑")
        XCTAssertEqual(store.text("headerCountsCopy.subThreadsSummary", args: [.int(3), .int(0)], language: .en), "3")
        XCTAssertEqual(store.text("domainApprovalCopy.corrections.outdated", language: .zh), "原记录已经过时")
        XCTAssertEqual(store.text("domainApprovalCopy.corrections.outdated", language: .en), "The original record is outdated")
        XCTAssertTrue(store.hasKey("effortCopy.shortDefault"))
        XCTAssertTrue(store.hasKey("handledHistoryCopy.readMore"))
        XCTAssertTrue(store.hasKey("mailboxEntryCopy.mentionRestore"))
    }

    func testUnknownRuntimeOpFallsBackToBundledSameKey() throws {
        let json = """
        {
          "v": 1,
          "version": "future-runtime-v99",
          "entries": {
            "proposalCardCopy.agree": {
              "parameters": [],
              "zh": { "op": "future_magic_op", "payload": 123 },
              "en": { "op": "future_magic_op", "payload": 123 }
            },
            "mailboxV2Copy.title": {
              "parameters": [],
              "zh": { "op": "literal", "value": "运行时待办" },
              "en": { "op": "literal", "value": "Runtime To-do" }
            }
          }
        }
        """
        let table = try JSONDecoder().decode(ShellCopyTableV1.self, from: Data(json.utf8))
        let store = ShellCopyStore()
        store.updateRuntime(table, etag: "\"future-runtime-v99\"")

        // Recognized runtime override wins.
        XCTAssertEqual(store.text("mailboxV2Copy.title", language: .zh), "运行时待办")
        XCTAssertEqual(store.text("mailboxV2Copy.title", language: .en), "Runtime To-do")
        // Unrecognized future op gracefully falls back to bundled copy for the exact same key.
        XCTAssertEqual(store.text("proposalCardCopy.agree", language: .zh), "同意")
        XCTAssertEqual(store.text("proposalCardCopy.agree", language: .en), "Approve")
        // Missing key in runtime falls back to bundled copy.
        XCTAssertEqual(store.text("domainApprovalCopy.approve", language: .en), "Approve")
    }

    func testExpressionEvaluatorOperations() throws {
        // Conditional plural: count === 1 ? "1 item" : count + " items"
        let exprJSON = """
        {
          "op": "if",
          "test": { "op": "binary", "kind": "===", "left": { "op": "arg", "index": 0 }, "right": { "op": "literal", "value": 1 } },
          "yes": { "op": "literal", "value": "1 item" },
          "no": { "op": "concat", "args": [{ "op": "arg", "index": 0 }, { "op": "literal", "value": " items" }] }
        }
        """
        let expr = try JSONDecoder().decode(CopyExpression.self, from: Data(exprJSON.utf8))
        XCTAssertEqual(try ShellCopyEvaluator.renderString(expr, args: [.int(1)]), "1 item")
        XCTAssertEqual(try ShellCopyEvaluator.renderString(expr, args: [.int(4)]), "4 items")

        // Calls: filterTruthy + join + trimDecimalZero + slice + regexTest.
        let joinJSON = """
        {
          "op": "call",
          "name": "join",
          "args": [
            { "op": "call", "name": "filterTruthy", "args": [{ "op": "array", "args": [
              { "op": "literal", "value": "alpha" },
              { "op": "literal", "value": "" },
              { "op": "literal", "value": "beta" }
            ]}]},
            { "op": "literal", "value": " · " }
          ]
        }
        """
        let joinExpr = try JSONDecoder().decode(CopyExpression.self, from: Data(joinJSON.utf8))
        XCTAssertEqual(try ShellCopyEvaluator.renderString(joinExpr), "alpha · beta")

        let trimJSON = """
        { "op": "call", "name": "trimDecimalZero", "args": [{ "op": "call", "name": "toFixed", "args": [{ "op": "literal", "value": 2 }, { "op": "literal", "value": 1 }] }] }
        """
        let trimExpr = try JSONDecoder().decode(CopyExpression.self, from: Data(trimJSON.utf8))
        XCTAssertEqual(try ShellCopyEvaluator.renderString(trimExpr), "2")
    }

    func testMobileOnlyCopyRegistryCoversFallbackAndHasBilingualEntries() {
        XCTAssertEqual(MobileOnlyCopy.text("mobile.todo.unsupportedCardNotice", language: .zh), "这一类暂时到电脑上处理")
        XCTAssertEqual(MobileOnlyCopy.text("mobile.todo.unsupportedCardNotice", language: .en), "Handle this one on desktop for now")
        for entry in MobileOnlyCopy.allEntries {
            XCTAssertFalse(entry.scene.isEmpty, "Scene required for \(entry.key)")
            XCTAssertFalse(entry.reason.isEmpty, "Reason required for \(entry.key)")
            XCTAssertFalse(entry.zh.isEmpty, "zh required for \(entry.key)")
            XCTAssertFalse(entry.en.isEmpty, "en required for \(entry.key)")
        }
    }
}
