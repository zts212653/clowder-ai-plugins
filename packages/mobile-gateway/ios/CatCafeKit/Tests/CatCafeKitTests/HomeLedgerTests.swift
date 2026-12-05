import XCTest
@testable import CatCafeKit

/// Which home the app shows while Not now requests and home reads cross (round 3 of the #288 review).
final class HomeLedgerTests: XCTestCase {
    private let decoder = JSONDecoder()

    private func fixture(at serverTime: EpochMs) throws -> HomeResponse {
        var home = try decoder.decode(HomeResponse.self, from: Fixtures.data("home.json"))
        home.serverTime = serverTime
        return home
    }

    private func without(_ id: String, _ home: HomeResponse, at serverTime: EpochMs) -> HomeResponse {
        var next = home
        next.removeWaiting([id])
        next.serverTime = serverTime
        return next
    }

    private let a = "wait_demo_rank"

    func testAReadSentBeforeASuccessfulNotNowCannotBringTheItemBack() throws {
        var ledger = HomeLedger()
        let old = try fixture(at: 100)
        _ = ledger.receive(old)
        ledger.begin([a])
        ledger.succeeded([a])
        // A GET that left before the Not now answers now, still listing the item.
        let shown = try XCTUnwrap(ledger.receive(try fixture(at: 100)))
        XCTAssertFalse(shown.waiting.contains { $0.id == a })
    }

    func testAnOlderHomeThanTheOneShownIsDropped() throws {
        var ledger = HomeLedger()
        let first = try fixture(at: 100)
        _ = ledger.receive(first)
        ledger.begin([a])
        ledger.succeeded([a])
        _ = ledger.receive(without(a, first, at: 200))   // the Mac confirms it is gone
        XCTAssertNil(ledger.receive(try fixture(at: 150)), "a read older than what is shown is not used")
    }

    func testTheItemComesBackWhenTheMacListsItAgainLater() throws {
        var ledger = HomeLedger()
        let first = try fixture(at: 100)
        _ = ledger.receive(first)
        ledger.begin([a])
        ledger.succeeded([a])
        _ = ledger.receive(without(a, first, at: 200))
        // Three days later the host lists it again.
        let later = try XCTUnwrap(ledger.receive(try fixture(at: 300)))
        XCTAssertTrue(later.waiting.contains { $0.id == a })
    }

    func testAnItemOnItsWayStaysHiddenInEveryHomeMeanwhile() throws {
        var ledger = HomeLedger()
        _ = ledger.receive(try fixture(at: 100))
        ledger.begin([a])
        let meanwhile = try XCTUnwrap(ledger.receive(try fixture(at: 120)))
        XCTAssertFalse(meanwhile.waiting.contains { $0.id == a })
        XCTAssertNil(meanwhile.stars[0].waiting, "its conversation's mark follows")
    }

    func testAFailedNotNowPutsBackTheNewestItemInTheNewestOrder() throws {
        var ledger = HomeLedger()
        _ = ledger.receive(try fixture(at: 100))
        ledger.begin([a])
        var newer = try fixture(at: 120)
        let index = newer.waiting.firstIndex { $0.id == a }!
        newer.waiting[index].text = "Newest request text"
        let moved = newer.waiting.remove(at: index)
        newer.waiting.insert(moved, at: 0)
        var shown = try XCTUnwrap(ledger.receive(newer))
        let back = ledger.failed([a])
        shown.reinstateWaiting(back, from: try XCTUnwrap(ledger.server))
        XCTAssertEqual(shown.waiting.first?.id, a, "in the Mac's newest order")
        XCTAssertEqual(shown.waiting.first?.text, "Newest request text", "with the Mac's newest words")
    }

    func testAFailedNotNowDoesNotBringBackWhatTheMacNoLongerLists() throws {
        var ledger = HomeLedger()
        let first = try fixture(at: 100)
        _ = ledger.receive(first)
        ledger.begin([a])
        _ = ledger.receive(without(a, first, at: 120))   // put off from the desktop meanwhile
        XCTAssertEqual(ledger.failed([a]), [])
    }

    // Pins cross reads the same way.
    private let shop = "thread_demo_shop"

    func testAPinOnItsWayOrNotYetSeenIsNotUndoneByAHomeMeanwhile() throws {
        var ledger = HomeLedger()
        _ = ledger.receive(try fixture(at: 100))
        ledger.beginPin(shop, true)
        let meanwhile = try XCTUnwrap(ledger.receive(try fixture(at: 120)))
        XCTAssertTrue(meanwhile.stars.first { $0.id == shop }!.homePinned, "on its way")
        XCTAssertFalse(meanwhile.stars.first { $0.id == shop }!.folded)
        ledger.pinSucceeded(shop)
        let notYet = try XCTUnwrap(ledger.receive(try fixture(at: 130)))
        XCTAssertTrue(notYet.stars.first { $0.id == shop }!.homePinned, "done, not yet seen from the Mac")
        var pinned = try fixture(at: 140)
        pinned.setHomePinned(true, for: shop)
        _ = ledger.receive(pinned)
        var unpinnedOnDesktop = try fixture(at: 150)
        unpinnedOnDesktop.setHomePinned(false, for: shop)
        let later = try XCTUnwrap(ledger.receive(unpinnedOnDesktop))
        XCTAssertFalse(later.stars.first { $0.id == shop }!.homePinned, "once seen, the Mac's later changes win")
    }

    func testAFailedPinShowsWhatTheMacSays() throws {
        var ledger = HomeLedger()
        _ = ledger.receive(try fixture(at: 100))
        ledger.beginPin(shop, true)
        ledger.pinFailed(shop)
        let shown = try XCTUnwrap(ledger.shown)
        XCTAssertFalse(shown.stars.first { $0.id == shop }!.homePinned)
        XCTAssertTrue(shown.stars.first { $0.id == shop }!.folded)
    }
}
