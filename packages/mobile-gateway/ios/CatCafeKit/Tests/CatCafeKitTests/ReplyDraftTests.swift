import XCTest
@testable import CatCafeKit

/// 「问问」's draft (#289 review round 1): addressed to the cat that asked, an honest excerpt of its words.
final class ReplyDraftTests: XCTestCase {
    private func item(_ text: String, cat: CatRef? = CatRef(id: "opus55", name: "宪宪", model: nil, avatarUrl: nil)) -> WaitingItem {
        WaitingItem(id: "wait_demo", kind: "mention", conversationId: "thread_demo", conversationName: "示例", cat: cat,
                    line: "第一行", text: text, messageId: "msg_demo", at: 0, staleSince: 7 * 86_400_000)
    }

    func testTheDraftEndsWithTheCatsHandleSoTheHostRoutesTheReplyToIt() {
        let draft = item("要不要发？").replyDraft
        XCTAssertEqual(draft, "> 宪宪：要不要发？\n\n@opus55 ")
        XCTAssertTrue(draft.components(separatedBy: "\n").last!.hasPrefix("@opus55 "), "the owner writes after the handle")
    }

    func testAnAtInTheQuotedWordsWakesNoOneElse() {
        let draft = item("@codex 先看一眼，再问 @gemini-neon").replyDraft
        XCTAssertEqual(draft.components(separatedBy: "@").count - 1, 1, "only the asking cat's handle is a live @")
        XCTAssertTrue(draft.contains("＠codex 先看一眼，再问 ＠gemini-neon"))
    }

    func testALongRequestIsQuotedAsAMarkedExcerpt() {
        let long = String(repeating: "很", count: 590) + "末尾标记"
        let draft = item(long).replyDraft
        let quoted = draft.components(separatedBy: "\n\n")[0]
        XCTAssertTrue(quoted.hasSuffix("…"), "cut, and it says so")
        XCTAssertFalse(quoted.contains("末尾标记"))
        XCTAssertEqual(quoted.count, "> 宪宪：".count + WaitingItem.quoteLimit + 1)
    }

    func testMoreThanThreeLinesKeepsTheFirstThreeAndMarksTheCut() {
        let draft = item("一\n二\n\n三\n四").replyDraft
        XCTAssertEqual(draft, "> 宪宪：一\n> 二\n> 三…\n\n@opus55 ")
    }

    func testAShortRequestIsQuotedWhole() {
        XCTAssertFalse(item("一\n二").replyDraft.contains("…"))
    }

    func testWithoutACatTheDraftHasNoHandle() {
        XCTAssertEqual(item("要不要发？", cat: nil).replyDraft, "> 要不要发？\n\n")
    }
}
