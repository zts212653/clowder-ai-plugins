import XCTest
@testable import CatCafeKit

/// 「问问」's draft (#289 review rounds 1–2): addressed to the cat that asked on the first line, an
/// honest excerpt of its words under it.
final class ReplyDraftTests: XCTestCase {
    private let xianxian = CatRef(id: "opus55", name: "宪宪", handle: "@opus55")

    private func item(_ text: String, cat: CatRef?) -> WaitingItem {
        WaitingItem(id: "wait_demo", kind: "mention", conversationId: "thread_demo", conversationName: "示例", cat: cat,
                    line: "第一行", text: text, messageId: "msg_demo", at: 0, staleSince: 7 * 86_400_000)
    }

    private func item(_ text: String) -> WaitingItem { item(text, cat: xianxian) }

    func testTheHandleIsAloneOnTheFirstLineSoNothingBeforeItCanHideIt() {
        let draft = item("要不要发？").replyDraft
        XCTAssertEqual(draft, "@opus55\n> 宪宪：要不要发？\n\n")
    }

    /// Round 2: an opening quote in the excerpt and a closing one in the owner's question used to wrap
    /// a handle written after the excerpt. Now every quote mark comes after it.
    func testQuoteMarksInTheExcerptComeAfterTheHandle() {
        let draft = item("他们在讨论“方案\n细节\n请看\n下面的说明”").replyDraft + "这项“需要继续”吗？"
        XCTAssertTrue(draft.hasPrefix("@opus55\n"))
        XCTAssertNil(draft.prefix(while: { $0 != "\n" }).first { "“”‘’'\"「」`>".contains($0) })
    }

    /// Round 2: the cat's words are kept exactly; an @ in a quote line routes nowhere on the host.
    func testTheExcerptKeepsAddressesAndPackageNamesAsWritten() {
        let draft = item("发到 hello@example.com\n@scope/pkg 装好了").replyDraft
        XCTAssertTrue(draft.contains("> 宪宪：发到 hello@example.com\n> @scope/pkg 装好了"))
        XCTAssertFalse(draft.contains("＠"))
    }

    func testWithoutAHandleThereIsNoFirstLine() {
        XCTAssertEqual(item("要不要发？", cat: CatRef(id: "retired-cat", name: "旧猫")).replyDraft, "> 旧猫：要不要发？\n\n")
        XCTAssertEqual(item("要不要发？", cat: nil).replyDraft, "> 要不要发？\n\n")
    }

    func testALongRequestIsQuotedAsAMarkedExcerpt() {
        let long = String(repeating: "很", count: 590) + "末尾标记"
        let quoted = item(long).replyDraft.components(separatedBy: "\n\n")[0]
        XCTAssertTrue(quoted.hasSuffix("…"), "cut, and it says so")
        XCTAssertFalse(quoted.contains("末尾标记"))
        XCTAssertEqual(quoted.split(separator: "\n").last!.count, "> 宪宪：".count + WaitingItem.quoteLimit + 1)
    }

    /// Round 2: the host cuts at 600 code points; 150 people-at-a-computer emoji are 600 code points but
    /// 150 characters, under the phone's own limit. The host's cut is still marked.
    func testTheHostsCutIsMarkedEvenWhenTheExcerptFitsOnThePhone() {
        let hostText = String(String.UnicodeScalarView((String(repeating: "👩🏽‍💻", count: 150) + "末尾标记").unicodeScalars.prefix(600)))
        XCTAssertEqual(hostText.count, 150)
        XCTAssertTrue(item(hostText).replyDraft.hasSuffix("…\n\n"))
    }

    func testMoreThanThreeLinesKeepsTheFirstThreeAndMarksTheCut() {
        XCTAssertEqual(item("一\n二\n\n三\n四").replyDraft, "@opus55\n> 宪宪：一\n> 二\n> 三…\n\n")
    }

    func testAShortRequestIsQuotedWhole() {
        XCTAssertFalse(item("一\n二").replyDraft.contains("…"))
    }

    // MARK: Whom the send names (round 3)

    func testTheSendNamesTheCatWhileTheDraftStartsWithItsHandle() {
        let target = AskTarget(item: item("要不要发？"))
        let draft = item("要不要发？").replyDraft
        XCTAssertEqual(target.recipient(for: draft + "钢琴吧"), .cat(id: "opus55", name: "宪宪"))
        XCTAssertEqual(target.recipient(for: "@Opus55 钢琴吧\n> 宪宪：要不要发？"), .cat(id: "opus55", name: "宪宪"), "written on the handle line, any case")
    }

    func testTheOwnerChangingTheFirstLineIsHisChoice() {
        let target = AskTarget(item: item("要不要发？"))
        XCTAssertNil(target.recipient(for: "@codex 你看看\n> 宪宪：要不要发？"))
        XCTAssertNil(target.recipient(for: "> 宪宪：要不要发？\n\n钢琴吧"), "handle line removed")
        XCTAssertNil(target.recipient(for: "@opus55x 你看看"), "a longer handle is another one")
        XCTAssertNil(target.recipient(for: "  \n"), "an empty draft goes nowhere")
    }

    func testACatWithoutAHandleIsUnreachable() {
        let target = AskTarget(item: item("要不要发？", cat: CatRef(id: "retired-cat", name: "旧猫")))
        XCTAssertEqual(target.recipient(for: "> 旧猫：要不要发？\n\n还要吗"), .unreachable)
    }
}
