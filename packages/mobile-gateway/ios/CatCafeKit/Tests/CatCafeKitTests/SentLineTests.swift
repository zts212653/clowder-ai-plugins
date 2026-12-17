import Foundation
import XCTest
@testable import CatCafeKit

/// The watch follows one sent line until a cat answers it. Made-up ids (public repository).
final class SentLineTests: XCTestCase {
    private let room = "thread_demo_main"
    private let lead = RoutingPreview.Cat(catId: "cat_demo_lead", name: "Lead")
    private let clientId = "00000000-0000-4000-8000-000000000001"

    private func cat(_ id: String, _ catId: String, in conversation: String? = nil, at: EpochMs = 20) -> Message {
        Message(id: id, conversationId: conversation ?? room, author: Author(kind: .cat, catId: catId), text: "reply \(id)", at: at)
    }

    /// His own line as the host echoes it (by id, or before the 202 named an id, by its client id).
    private func own(id: String = "msg_demo_mine", clientId: String? = nil, at: EpochMs = 10) -> Message {
        Message(id: id, clientId: clientId, conversationId: room, author: Author(kind: .user), text: "hi", at: at)
    }

    private func line(pinned: [RoutingPreview.Cat] = []) -> SentLine {
        var line = SentLine(conversationId: room, clientId: clientId, text: "hi", sentAt: Date(timeIntervalSince1970: 0))
        line.pin(pinned)
        return line
    }

    func testNothingCountsAsTheReplyBeforeTheHostTookTheLine() {
        var sent = line()
        XCTAssertFalse(sent.take(cat("msg_demo_early", "cat_demo_lead")))
        XCTAssertEqual(sent.state, .sending)
    }

    func testTheFirstCatMessageAfterHisOwnLineIsTheReply() {
        var sent = line(pinned: [lead])
        XCTAssertEqual(sent.expectTo, ["cat_demo_lead"])
        XCTAssertTrue(sent.accepted(messageId: "msg_demo_mine", status: .accepted))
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
        var sent = line(pinned: [lead])
        sent.accepted(messageId: "msg_demo_mine", status: .delivered)
        // The conversation as read after the send, oldest first: the cat's earlier words, then his line.
        for message in [cat("msg_demo_before", "cat_demo_lead", at: 5), own()] { sent.take(message) }
        XCTAssertEqual(sent.state, .sent)
        for message in [cat("msg_demo_before", "cat_demo_lead", at: 5), own(), cat("msg_demo_reply", "cat_demo_lead")] { sent.take(message) }
        XCTAssertEqual(sent.state, .replied(cat("msg_demo_reply", "cat_demo_lead")))
    }

    func testHisEchoCanArriveBeforeTheGatewayAnswersTheSend() {
        var sent = line(pinned: [lead])
        XCTAssertFalse(sent.take(own(clientId: clientId)), "the host echoes his line before the 202 comes back")
        sent.accepted(messageId: "msg_demo_mine", status: .accepted)
        XCTAssertTrue(sent.take(cat("msg_demo_reply", "cat_demo_lead")))
    }

    func testWithoutAMessageIdHisLineIsKnownByItsClientId() {
        var sent = line()
        sent.accepted(messageId: nil, status: .accepted)
        XCTAssertNil(sent.recipientNames)
        XCTAssertNil(sent.expectTo)
        XCTAssertFalse(sent.take(cat("msg_demo_before", "cat_demo_helper", at: 5)))
        XCTAssertFalse(sent.take(own(id: "msg_demo_queued", clientId: clientId.uppercased())))
        XCTAssertTrue(sent.take(cat("msg_demo_reply", "cat_demo_helper")), "not pinned: any cat answers")
    }

    // MARK: What came of the send (PROTOCOL.md, POST /v1/conversations/:id/messages)

    func testRecipientsChangedAndTargetUnavailableMeanNotSentForCertain() {
        var changed = line(pinned: [lead])
        changed.failed(code: "recipients_changed")
        XCTAssertEqual(changed.state, .notSent(.recipientsChanged))
        XCTAssertNil(changed.retried(at: Date()), "nothing was sent: there is no send to finish, sent again it is a new message")

        var unreachable = line()
        unreachable.failed(code: "target_unavailable")
        XCTAssertEqual(unreachable.state, .notSent(.targetUnavailable))
        unreachable.accepted(messageId: "msg_demo_late", status: .accepted)
        XCTAssertEqual(unreachable.state, .notSent(.targetUnavailable), "settled: a late answer does not change it")
        XCTAssertFalse(unreachable.take(cat("msg_demo_reply", "cat_demo_lead")))
    }

    func testARetryFinishesTheSameSendWithTheSameCats() throws {
        var sent = line(pinned: [lead])
        sent.failed(code: "send_unsettled")
        XCTAssertEqual(sent.state, .unconfirmed)
        sent.failed(code: nil)
        XCTAssertEqual(sent.state, .unconfirmed)

        let again = try XCTUnwrap(sent.retried(at: Date(timeIntervalSince1970: 30)))
        XCTAssertEqual(again.clientId, clientId, "the same client id: the gateway finishes that send, never a second message")
        XCTAssertEqual(again.expectTo, ["cat_demo_lead"], "pinned to the cats the first attempt named")
        XCTAssertEqual(again.text, "hi")
        XCTAssertEqual(again.state, .sending)
        XCTAssertEqual(again.sentAt, Date(timeIntervalSince1970: 30))
    }

    func testACanceledReceiptIsNotSentAndARemovedOneIsGone() {
        var canceled = line(pinned: [lead])
        XCTAssertTrue(canceled.accepted(messageId: "msg_demo_mine", status: .canceled))
        XCTAssertEqual(canceled.state, .notSent(.canceled), "the queue withdrew it before any cat got it")
        XCTAssertNil(canceled.retried(at: Date()))

        var removed = line()
        XCTAssertFalse(removed.accepted(messageId: "msg_demo_mine", status: .removed), "withdrawn or deleted since: nothing to follow")
    }

    func testHisEchoSettlesALineWhoseOutcomeWasUnknown() {
        var later = line(pinned: [lead])
        later.failed(code: nil)
        XCTAssertFalse(later.take(own(clientId: clientId)))
        XCTAssertEqual(later.state, .sent, "the host shows his line: it was sent")
        XCTAssertTrue(later.take(cat("msg_demo_reply", "cat_demo_lead")))

        var before = line(pinned: [lead])
        before.take(own(clientId: clientId))
        before.failed(code: nil)
        XCTAssertEqual(before.state, .sent, "echoed before the answer was lost")
        XCTAssertEqual(before.recipientNames, "Lead")
    }

    // MARK: Kept until he handles it (a relaunch, a new key, another gateway)

    func testALineIsKeptUntilItIsSentOrHeLetsItGo() throws {
        XCTAssertTrue(line().isKept, "still on its way")
        var sent = line()
        sent.accepted(messageId: "msg_demo_mine", status: .accepted)
        XCTAssertFalse(sent.isKept)
        XCTAssertNil(sent.kept)

        var unknown = line(pinned: [lead])
        unknown.failed(code: nil)
        var notSent = line()
        notSent.failed(code: "target_unavailable")
        for line in [unknown, notSent] {
            XCTAssertTrue(line.isKept, "his words, not at a cat: \(line.state)")
            let kept = try XCTUnwrap(line.kept)
            XCTAssertEqual(try JSONDecoder().decode(KeptLine.self, from: JSONEncoder().encode(kept)), kept)
        }
    }

    func testAKeptLineComesBackNotConfirmedAndRetriesAsTheSameSend() throws {
        let cutOff = line(pinned: [lead]) // the app closed mid-send
        var restored = SentLine(restoring: try XCTUnwrap(cutOff.kept))
        XCTAssertEqual(restored.state, .unconfirmed, "a send cut off may or may not have reached home")
        XCTAssertEqual(restored.text, "hi")
        XCTAssertEqual(restored.recipientNames, "Lead")
        let again = try XCTUnwrap(restored.retried(at: Date()))
        XCTAssertEqual(again.clientId, clientId)
        XCTAssertEqual(again.expectTo, ["cat_demo_lead"])
        restored.take(own(clientId: clientId))
        XCTAssertEqual(restored.state, .sent, "the conversation read again shows his line")
    }

    func testWordsThatWereNotSentComeBackNotSent() throws {
        for (code, why) in [("target_unavailable", SentLine.NotSent.targetUnavailable), ("recipients_changed", .recipientsChanged)] {
            var refused = line(pinned: [lead])
            refused.failed(code: code)
            let restored = SentLine(restoring: try XCTUnwrap(refused.kept))
            XCTAssertEqual(restored.state, .notSent(why))
            XCTAssertEqual(restored.text, "hi")
            XCTAssertNil(restored.retried(at: Date()), "not sent: sent again it is a new message")
        }
        var canceled = line()
        canceled.accepted(messageId: "msg_demo_mine", status: .canceled)
        XCTAssertEqual(SentLine(restoring: try XCTUnwrap(canceled.kept)).state, .notSent(.canceled))
    }

    func testTheStoreKeepsEachGatewaysLinesApart() throws {
        let suite = "SentLineTests.store"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        // Every host has a lobby with the same id: a line said on one is never shown or sent on another.
        var onA = SentLine(conversationId: "default", clientId: clientId, text: "words for A", sentAt: Date(timeIntervalSince1970: 0))
        onA.failed(code: nil)
        var refusedOnA = SentLine(conversationId: "thread_demo_second", clientId: "00000000-0000-4000-8000-000000000002", text: "two", sentAt: Date(timeIntervalSince1970: 0))
        refusedOnA.failed(code: "target_unavailable")
        var done = SentLine(conversationId: "thread_demo_done", clientId: "00000000-0000-4000-8000-000000000003", text: "three", sentAt: Date(timeIntervalSince1970: 0))
        done.accepted(messageId: "msg_demo_done", status: .delivered)
        SentLineStore(defaults: defaults).save([onA, refusedOnA, done], source: "gateway-a")

        let onB = SentLineStore(defaults: defaults).load(source: "gateway-b")
        XCTAssertTrue(onB.isEmpty, "A's words are not B's")
        var saidOnB = SentLine(conversationId: "default", clientId: "00000000-0000-4000-8000-000000000004", text: "words for B", sentAt: Date(timeIntervalSince1970: 0))
        saidOnB.failed(code: nil)
        SentLineStore(defaults: defaults).save([saidOnB], source: "gateway-b")

        let backOnA = SentLineStore(defaults: defaults).load(source: "gateway-a")
        XCTAssertEqual(Set(backOnA.keys), ["default", "thread_demo_second"], "kept through B; settled lines are not kept")
        XCTAssertEqual(backOnA["default"]?.text, "words for A")
        XCTAssertEqual(backOnA["default"]?.state, .unconfirmed)
        XCTAssertEqual(backOnA["thread_demo_second"]?.state, .notSent(.targetUnavailable))
        XCTAssertEqual(SentLineStore(defaults: defaults).load(source: "gateway-b")["default"]?.text, "words for B")

        SentLineStore(defaults: defaults).save([], source: "gateway-b")
        XCTAssertTrue(SentLineStore(defaults: defaults).load(source: "gateway-b").isEmpty, "let go on B")
        XCTAssertEqual(SentLineStore(defaults: defaults).load(source: "gateway-a").count, 2, "A's still there")
    }

    func testWordsFromAnotherPairingAreListedApartAndLetGoOneByOne() throws {
        let suite = "SentLineTests.earlier"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        // Said while the old certificate was failing; the phone then paired again with the renewed one.
        var underOld = SentLine(conversationId: "default", clientId: clientId, text: "words before the renewal", sentAt: Date(timeIntervalSince1970: 0))
        underOld.failed(code: nil)
        var alsoOld = SentLine(conversationId: "thread_demo_second", clientId: "00000000-0000-4000-8000-000000000002", text: "two", sentAt: Date(timeIntervalSince1970: 0))
        alsoOld.failed(code: "target_unavailable")
        var current = SentLine(conversationId: "default", clientId: "00000000-0000-4000-8000-000000000004", text: "words now", sentAt: Date(timeIntervalSince1970: 0))
        current.failed(code: nil)
        let store = SentLineStore(defaults: defaults)
        store.save([underOld, alsoOld], source: "certificate-old")
        store.save([current], source: "certificate-new")

        let earlier = store.others(than: "certificate-new")
        XCTAssertEqual(earlier.map(\.line.text).sorted(), ["two", "words before the renewal"])
        XCTAssertEqual(Set(earlier.map(\.source)), ["certificate-old"])
        XCTAssertNotEqual(earlier[0].id, earlier[1].id)

        store.forget(earlier.first { $0.line.text == "two" }!)
        XCTAssertEqual(store.others(than: "certificate-new").map(\.line.text), ["words before the renewal"])
        XCTAssertEqual(store.load(source: "certificate-new")["default"]?.text, "words now", "the current pairing's line stays")
    }
}
