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

    func testConversationAndQuoteUseTheSameDesktopKeysInBothLanguages() {
        let copy = ShellCopyStore()
        XCTAssertEqual(copy.text("conversationViewCopy.group", language: .en), "Group chat")
        XCTAssertEqual(copy.text("conversationViewCopy.onlyCat", args: [.string("Example")], language: .en), "Only Example")
        XCTAssertEqual(copy.text("messageActionsCopy.reply", language: .zh), "引用回复")
        XCTAssertEqual(copy.text("messageActionsCopy.reply", language: .en), "Reply")
    }
}
