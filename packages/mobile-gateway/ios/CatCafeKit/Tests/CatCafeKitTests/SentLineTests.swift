import Foundation
import XCTest
@testable import CatCafeKit

/// The watch follows one sent line until a cat answers it. Made-up ids (public repository).
final class SentLineTests: XCTestCase {
    private let room = "thread_demo_main"
    private let lead = RoutingPreview.Cat(catId: "cat_demo_lead", name: "Lead")

    private func cat(_ id: String, _ catId: String, in conversation: String? = nil, at: EpochMs = 20) -> Message {
        Message(id: id, conversationId: conversation ?? room, author: Author(kind: .cat, catId: catId), text: "reply \(id)", at: at)
    }

    /// His own line as the host echoes it (by id, or before the 202 named an id, by its client id).
    private func own(id: String = "msg_demo_mine", clientId: String? = nil, at: EpochMs = 10) -> Message {
        Message(id: id, clientId: clientId, conversationId: room, author: Author(kind: .user), text: "hi", at: at)
    }

    private func line(targets: [RoutingPreview.Cat] = []) -> SentLine {
        SentLine(conversationId: room, clientId: "00000000-0000-4000-8000-000000000001", text: "hi", sentAt: Date(timeIntervalSince1970: 0), targets: targets)
    }

    func testNothingCountsAsTheReplyBeforeTheHostTookTheLine() {
        var sent = line()
        XCTAssertFalse(sent.take(cat("msg_demo_early", "cat_demo_lead")))
        XCTAssertEqual(sent.state, .sending)
    }

    func testTheFirstCatMessageAfterHisOwnLineIsTheReply() {
        var sent = line()
        sent.accepted(messageId: "msg_demo_mine", targets: [lead])
        XCTAssertEqual(sent.state, .sent)
        XCTAssertEqual(sent.recipientNames, "Lead")
        XCTAssertFalse(sent.take(cat("msg_demo_before", "cat_demo_lead", at: 5)), "said before his line: the conversation's last word, not a reply")
        XCTAssertFalse(sent.take(own()), "his own echo")
        XCTAssertFalse(sent.take(cat("msg_demo_late_old", "cat_demo_lead", at: 9)), "finished after the echo but written before his line")
        XCTAssertFalse(sent.take(cat("msg_demo_elsewhere", "cat_demo_lead", in: "thread_demo_other")))
        XCTAssertFalse(sent.take(cat("msg_demo_other_cat", "cat_demo_helper")), "not a cat it went to")
        XCTAssertTrue(sent.take(cat("msg_demo_reply", "cat_demo_lead")))
        XCTAssertEqual(sent.state, .replied(cat("msg_demo_reply", "cat_demo_lead")))
        XCTAssertFalse(sent.take(cat("msg_demo_second", "cat_demo_lead")), "the first reply stays")
    }

    func testReadingTheConversationAgainFindsTheReplyOnlyAfterHisLine() {
        var sent = line()
        sent.accepted(messageId: "msg_demo_mine", targets: [lead])
        // The conversation as read after the send, oldest first: the cat's earlier words, then his line.
        for message in [cat("msg_demo_before", "cat_demo_lead", at: 5), own()] { sent.take(message) }
        XCTAssertEqual(sent.state, .sent)
        for message in [cat("msg_demo_before", "cat_demo_lead", at: 5), own(), cat("msg_demo_reply", "cat_demo_lead")] { sent.take(message) }
        XCTAssertEqual(sent.state, .replied(cat("msg_demo_reply", "cat_demo_lead")))
    }

    func testHisEchoCanArriveBeforeTheGatewayAnswersTheSend() {
        var sent = line(targets: [lead])
        XCTAssertFalse(sent.take(own(clientId: "00000000-0000-4000-8000-000000000001")), "the host echoes his line before the 202 comes back")
        sent.accepted(messageId: "msg_demo_mine", targets: [lead])
        XCTAssertTrue(sent.take(cat("msg_demo_reply", "cat_demo_lead")))
    }

    func testWithoutAMessageIdHisLineIsKnownByItsClientId() {
        var sent = line()
        sent.accepted(messageId: nil, targets: [])
        XCTAssertNil(sent.recipientNames)
        XCTAssertFalse(sent.take(cat("msg_demo_before", "cat_demo_helper", at: 5)))
        XCTAssertFalse(sent.take(own(id: "msg_demo_queued", clientId: "00000000-0000-4000-8000-000000000001".uppercased())))
        XCTAssertTrue(sent.take(cat("msg_demo_reply", "cat_demo_helper")), "not pinned: any cat answers")
    }

    func testAFailedLineTakesNoReplyAndStaysFailed() {
        var sent = line()
        sent.failed(code: "target_unavailable")
        sent.accepted(messageId: "msg_demo_late", targets: [])
        XCTAssertEqual(sent.state, .failed(code: "target_unavailable"))
        XCTAssertFalse(sent.take(cat("msg_demo_reply", "cat_demo_lead")))
    }
}
