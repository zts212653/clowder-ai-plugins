import XCTest
@testable import CatCafeKit

final class SecondBatchCopyAndGateTests: XCTestCase {
    func testHandoffAndProfileRequireTheImplementedContractVersion() {
        for producer in ["F225", "F231"] {
            XCTAssertTrue(ApprovalCardVersionGate.canRenderNatively(
                producerId: producer,
                manifest: [ApprovalProducerManifestEntry(id: producer, cardContractVersion: 2)]
            ))
            for oldOrFuture: Int? in [nil, 1, 3] {
                XCTAssertFalse(ApprovalCardVersionGate.canRenderNatively(
                    producerId: producer,
                    manifest: [ApprovalProducerManifestEntry(id: producer, cardContractVersion: oldOrFuture)]
                ))
            }
        }
    }

    func testWorksFiltersUseDesktopWordsWithoutChangingTheirWireValues() {
        let copy = ShellCopyStore()
        XCTAssertEqual(WorksFilter.recent.rawValue, "recent")
        XCTAssertEqual(WorksFilter.placed.rawValue, "placed")
        XCTAssertEqual(copy.text(WorksFilter.recent.copyKey, language: .zh), "全部")
        XCTAssertEqual(copy.text(WorksFilter.recent.copyKey, language: .en), "All")
        XCTAssertEqual(copy.text(WorksFilter.placed.copyKey, language: .en), "Show on Home")
        XCTAssertEqual(copy.text(WorksFilter.html.copyKey, language: .zh), "页面")
        XCTAssertEqual(copy.text(WorksFilter.html.copyKey, language: .en), "Pages")
    }

    func testFeedbackSheetAndCardWordsResolveOfflineInBothLanguages() {
        let copy = ShellCopyStore()
        let controls = ["title", "choose", "detail", "locked", "placeholder", "skip", "cancel", "submit", "submitting"]
        let reasons = HandoffFeedback.reasonCodes.map { "reasons.\($0).label" }
        for key in (controls + reasons).map({ "humanDispositionCopy." + $0 }) {
            let zh = copy.text(key, language: .zh)
            let en = copy.text(key, language: .en)
            XCTAssertTrue(copy.hasKey(key), key)
            XCTAssertFalse(zh.isEmpty || en.isEmpty || zh == key || en == key, key)
            XCTAssertNotEqual(zh, en, key)
        }
        XCTAssertEqual(copy.text("humanDispositionCopy.skip", language: .zh), "跳过原因")
        XCTAssertEqual(copy.text("humanDispositionCopy.submit", language: .en), "Submit and reject")
        XCTAssertEqual(copy.text("originalApprovalCopy.kind.F225", language: .zh), "会话接力")
        XCTAssertEqual(copy.text("originalApprovalCopy.kind.F231", language: .en), "Profile update")
    }

    func testOnlyGeneratedToolNamesAreTranslated() throws {
        let copy = ShellCopyStore()
        let raw = #"{"toolCalls":5,"brief":["读文件 ×2 · lookup ×1 · …"],"briefTools":[{"tool":"读文件","toolCopyKey":"replyLayersCopy.status.compact.read","count":2},{"tool":"lookup","count":1}]}"#
        let summary = try JSONDecoder().decode(ProcessSummary.self, from: Data(raw.utf8))
        XCTAssertEqual(summary.briefLines { copy.text($0, language: .en) }, ["Read ×2 · lookup ×1 · …"])
        let authored = ProcessSummary(toolCalls: 2, brief: ["读文件 ×2"])
        XCTAssertEqual(authored.briefLines { _ in XCTFail("Authored text"); return nil }, ["读文件 ×2"])
    }

    func testMessageAndProcessCopyUsesHostArguments() throws {
        let copy = ShellCopyStore()
        let reason = RoutingPreview(targets: [], reason: "recent_replier")
        let key = try XCTUnwrap(reason.reasonCopyKey)
        XCTAssertEqual(copy.text(key, args: [.string("Example")], language: .zh), "Example最近回过你")
        XCTAssertTrue(copy.text(key, args: [.string("Example")], language: .en).contains("Example"))
        XCTAssertNil(RoutingPreview(targets: [], reason: "future").reasonCopyKey)
        for lang in [ShellLanguage.zh, .en] {
            for key in ["replyLayersCopy.record.duration", "replyLayersCopy.record.toolCalls",
                        "processTalkCopy.earlier", "worksPanelCopy.version", "originalApprovalCopy.diffCounts"] {
                let value = copy.text(key, args: [.int(42000), .int(3)], language: lang)
                XCTAssertFalse(value.isEmpty || value == key, key)
            }
        }
        XCTAssertEqual(copy.text("clipboardCopy.copyMessageBody", language: .en), "Copy text")
        XCTAssertEqual(copy.text("workConversationCopy.unknown", language: .en), "Not sure it went out")
        XCTAssertEqual(copy.text("workConversationCopy.notDelivered", language: .zh), "没发出去")
    }

    func testConversationAndQuoteUseTheSameDesktopKeysInBothLanguages() {
        let copy = ShellCopyStore()
        XCTAssertEqual(copy.text("conversationViewCopy.group", language: .en), "Group chat")
        XCTAssertEqual(copy.text("conversationViewCopy.onlyCat", args: [.string("Example")], language: .en), "Only Example")
        XCTAssertEqual(copy.text("messageActionsCopy.reply", language: .zh), "引用回复")
        XCTAssertEqual(copy.text("messageActionsCopy.reply", language: .en), "Reply")
    }
}
