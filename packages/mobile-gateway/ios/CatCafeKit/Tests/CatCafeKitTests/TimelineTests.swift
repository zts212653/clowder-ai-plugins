import Foundation
import XCTest
@testable import CatCafeKit

final class TimelineTests: XCTestCase {
    private func cat(_ id: String, at: EpochMs, clientId: String? = nil, owner: Bool = false) -> Message {
        Message(id: id, clientId: clientId, conversationId: "thread_demo_main",
                author: owner ? .owner : Author(kind: .cat, catId: "opus55", name: "宪宪"), text: id, at: at)
    }

    // MARK: Client ids (P1)

    func testPendingSendsReconcileWithoutCase() {
        let pendingUpper = "6F1C2B9E-2D4A-4C1B-9E0A-1B2C3D4E5F60"   // an outbox saved by an older build
        let pendingLower = "0a1b2c3d-0000-4000-8000-000000000001"
        let stillOut = "0a1b2c3d-0000-4000-8000-000000000002"
        let messages = [
            cat("msg_demo_1", at: 1, clientId: pendingUpper.lowercased(), owner: true), // the gateway answers lowercase
            cat("msg_demo_2", at: 2, clientId: pendingLower.uppercased(), owner: true),  // and in any case still matches
            cat("msg_demo_3", at: 3),
        ]
        let confirmed = Timeline.confirmedClientIds([pendingUpper, pendingLower, stillOut], by: messages)
        XCTAssertEqual(confirmed, [pendingUpper.lowercased(), pendingLower])
        XCTAssertFalse(confirmed.contains(Timeline.normalizedClientId(stillOut)))
        XCTAssertEqual(Timeline.normalizedClientId(pendingUpper), "6f1c2b9e-2d4a-4c1b-9e0a-1b2c3d4e5f60")
    }

    // MARK: Ordering

    func testOrderingBreaksTiesById() {
        let a = cat("msg_demo_a", at: 5), b = cat("msg_demo_b", at: 5), c = cat("msg_demo_c", at: 4)
        XCTAssertEqual(Timeline.sorted([b, a, c]).map(\.id), ["msg_demo_c", "msg_demo_a", "msg_demo_b"])
        XCTAssertEqual(Timeline.newest([a, b, c]), Timeline.Anchor(id: "msg_demo_b", at: 5))
        XCTAssertEqual(Timeline.merge([a, c], [b, a]).map(\.id), ["msg_demo_c", "msg_demo_a", "msg_demo_b"])
    }

    // MARK: Gap after the cache (P2)

    func testGapWhenTheLatestPageStartsAfterTheCache() {
        let cached = [cat("m01", at: 10), cat("m02", at: 20)]
        let page = [cat("m10", at: 100), cat("m11", at: 110)]
        let snapshot = Timeline.newest(cached)
        XCTAssertTrue(Timeline.leavesGap(page: page, pageHasMore: true, after: snapshot))
        XCTAssertFalse(Timeline.leavesGap(page: page, pageHasMore: false, after: snapshot), "the page is all there is")
        XCTAssertFalse(Timeline.leavesGap(page: page + [cat("m02", at: 20)], pageHasMore: true, after: snapshot), "it reaches the cache")
        XCTAssertFalse(Timeline.leavesGap(page: [cat("m00", at: 15)] + page, pageHasMore: true, after: snapshot), "it starts before the newest held")
        XCTAssertFalse(Timeline.leavesGap(page: page, pageHasMore: true, after: nil), "nothing held")
    }

    func testGapTieBreakUsesTheIdWhenTimesAreEqual() {
        let snapshot = Timeline.Anchor(id: "m05", at: 50)
        XCTAssertTrue(Timeline.leavesGap(page: [cat("m06", at: 50)], pageHasMore: true, after: snapshot), "same time, later id: after")
        XCTAssertFalse(Timeline.leavesGap(page: [cat("m04", at: 50)], pageHasMore: true, after: snapshot), "same time, earlier id: before")
    }

    /// The race from review: focus is sent when the screen reappears, a live message is merged
    /// before the latest page arrives, and that live message is also in the page. Deciding from
    /// what is held now would see an overlap and merge, leaving a hole; deciding from the
    /// snapshot taken on reappearing starts over and keeps the live message.
    func testLiveMessageMergedAfterReappearingDoesNotHideTheGap() {
        let cached = [cat("m01", at: 10), cat("m02", at: 20)]
        let snapshot = Timeline.newest(cached)                    // taken on reappear, before focus
        let live = cat("m12", at: 120)                            // pushed live right after focus
        let held = Timeline.merge(cached, [live])
        let page = [cat("m10", at: 100), cat("m11", at: 110), live] // newest page, more behind it

        XCTAssertFalse(Timeline.leavesGap(page: page, pageHasMore: true, after: Timeline.newest(held)),
                       "deciding from what is held now misses the gap")
        let result = Timeline.applyLatestPage(page, hasMore: true, to: held, snapshot: snapshot)
        XCTAssertTrue(result.startedOver)
        XCTAssertEqual(result.messages.map(\.id), ["m10", "m11", "m12"], "the cache is dropped, nothing newer is lost")
    }

    func testLatestPageMergesWhenItReachesTheCache() {
        let held = [cat("m01", at: 10), cat("m02", at: 20)]
        let page = [cat("m02", at: 20), cat("m03", at: 30)]
        let result = Timeline.applyLatestPage(page, hasMore: true, to: held, snapshot: Timeline.newest(held))
        XCTAssertFalse(result.startedOver)
        XCTAssertEqual(result.messages.map(\.id), ["m01", "m02", "m03"])
        XCTAssertEqual(Timeline.applyLatestPage(page, hasMore: true, to: [], snapshot: nil).messages.map(\.id), ["m02", "m03"])
    }
}
