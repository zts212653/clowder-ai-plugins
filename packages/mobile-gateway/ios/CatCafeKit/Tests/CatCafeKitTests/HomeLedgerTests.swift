import XCTest
@testable import CatCafeKit

/// The shown and cached home while Not now requests, pins and home reads cross
/// (PROTOCOL.md "What the app shows while the owner's actions cross reads"; rounds 3–4 of the #288 review).
final class HomeLedgerTests: XCTestCase {
    private let decoder = JSONDecoder()
    private let a = "wait_demo_rank"       // thread_demo_main
    private let b = "wait_demo_ledger"     // thread_demo_learning
    private let shop = "thread_demo_shop"  // rank 14, not pinned

    private func home(_ version: Int64, serverTime: EpochMs = 100, without ids: Set<String> = [], change: (inout HomeResponse) -> Void = { _ in }) throws -> HomeResponse {
        var home = try decoder.decode(HomeResponse.self, from: Fixtures.data("home.json"))
        home.version = version
        home.serverTime = serverTime
        home.removeWaiting(ids)
        change(&home)
        return home
    }

    private func ids(_ home: HomeResponse?) -> [String] { home?.waiting.map(\.id) ?? [] }
    private func star(_ home: HomeResponse?, _ id: String) -> HomeStar { home!.stars.first { $0.id == id }! }

    // MARK: Order

    func testAHomeBuiltEarlierIsNotUsedEvenInTheSameMillisecond() throws {
        var ledger = HomeLedger()
        ledger.receive(try home(1))
        ledger.begin([a])
        ledger.succeeded([a])
        XCTAssertTrue(ledger.receive(try home(2, without: [a])), "the Mac confirms it is gone")
        XCTAssertFalse(ledger.receive(try home(1)), "built earlier in the same millisecond: not used")
        XCTAssertFalse(ids(ledger.shown).contains(a))
    }

    // MARK: Not now

    func testAReadSentBeforeASuccessfulNotNowCannotBringTheItemBack() throws {
        var ledger = HomeLedger()
        ledger.receive(try home(1))
        ledger.begin([a])
        ledger.succeeded([a])
        ledger.receive(try home(2)) // built before the gateway took it, arriving now
        XCTAssertFalse(ids(ledger.shown).contains(a))
    }

    func testTheItemShowsAgainWhenTheMacListsItAgainLater() throws {
        var ledger = HomeLedger()
        ledger.receive(try home(1))
        ledger.begin([a])
        ledger.succeeded([a])
        ledger.receive(try home(2, without: [a]))
        ledger.receive(try home(3)) // three days on
        XCTAssertTrue(ids(ledger.shown).contains(a))
    }

    func testAnItemOnItsWayStaysHiddenInEveryHomeMeanwhile() throws {
        var ledger = HomeLedger()
        ledger.receive(try home(1))
        ledger.begin([a])
        ledger.receive(try home(2))
        XCTAssertFalse(ids(ledger.shown).contains(a))
        XCTAssertNil(star(ledger.shown, "thread_demo_main").waiting, "its conversation's mark follows")
    }

    func testAFailedNotNowShowsTheItemAsTheNewestHomeHasIt() throws {
        var ledger = HomeLedger()
        ledger.receive(try home(1))
        ledger.begin([a])
        ledger.receive(try home(2) { home in
            let i = home.waiting.firstIndex { $0.id == "wait_demo_rank" }!
            var item = home.waiting.remove(at: i)
            item.text = "Newest request text"
            home.waiting.insert(item, at: 0)
        })
        ledger.failed([a])
        XCTAssertEqual(ledger.shown?.waiting.first?.id, a, "in the Mac's newest order")
        XCTAssertEqual(ledger.shown?.waiting.first?.text, "Newest request text", "with the Mac's newest words")
    }

    func testAFailedNotNowDoesNotBringBackWhatTheMacNoLongerLists() throws {
        var ledger = HomeLedger()
        ledger.receive(try home(1))
        ledger.begin([a])
        ledger.receive(try home(2, without: [a])) // put off from the desktop meanwhile
        ledger.failed([a])
        XCTAssertFalse(ids(ledger.shown).contains(a))
    }

    func testTwoNotNowsThatCrossKeepEachOthersResult() throws {
        var ledger = HomeLedger()
        ledger.receive(try home(1) { home in
            var second = home.waiting.first { $0.id == "wait_demo_rank" }!
            second.id = "wait_demo_rank_2"
            home.waiting.append(second)
            home.stars[0].waiting = .init(count: 2, oldestAt: second.at)
            home.stars[0].conversation.needsYou = 2
        })
        ledger.begin([a])
        ledger.begin(["wait_demo_rank_2", b])
        ledger.succeeded(["wait_demo_rank_2", b])
        ledger.failed([a])
        XCTAssertEqual(ids(ledger.shown).filter { $0.hasPrefix("wait_demo_rank") }, [a])
        XCTAssertEqual(star(ledger.shown, "thread_demo_main").waiting?.count, 1)
        XCTAssertEqual(star(ledger.shown, "thread_demo_main").conversation.needsYou, 1)
        XCTAssertNil(star(ledger.shown, "thread_demo_learning").waiting, "the other conversation stays clear")
    }

    // MARK: Cache

    func testTheCacheKeepsSettledActionsOnly() throws {
        var ledger = HomeLedger()
        ledger.receive(try home(1))
        ledger.begin([a])
        ledger.receive(try home(2))
        XCTAssertTrue(ids(ledger.settled).contains(a), "on its way: unknown if the app closes now")
        ledger.failed([a])
        XCTAssertTrue(ids(ledger.settled).contains(a), "failed: still waiting")
        ledger.begin([a])
        ledger.succeeded([a])
        XCTAssertFalse(ids(ledger.settled).contains(a), "went through: gone, before the Mac confirms")
        let pin = ledger.beginPin(shop, true)
        XCTAssertFalse(star(ledger.settled, shop).homePinned)
        ledger.pinSucceeded(shop, action: pin)
        XCTAssertTrue(star(ledger.settled, shop).homePinned)
    }

    // MARK: Pins

    func testAPinOnItsWayOrNotYetSeenIsNotUndoneByAHomeMeanwhile() throws {
        var ledger = HomeLedger()
        ledger.receive(try home(1))
        let pin = ledger.beginPin(shop, true)
        ledger.receive(try home(2))
        XCTAssertTrue(star(ledger.shown, shop).homePinned, "on its way")
        XCTAssertFalse(star(ledger.shown, shop).folded)
        ledger.pinSucceeded(shop, action: pin)
        ledger.receive(try home(3))
        XCTAssertTrue(star(ledger.shown, shop).homePinned, "done, not yet seen from the Mac")
        ledger.receive(try home(4) { $0.setHomePinned(true, for: "thread_demo_shop") })
        ledger.receive(try home(5)) // unpinned on the desktop afterwards
        XCTAssertFalse(star(ledger.shown, shop).homePinned, "once seen, the Mac's later changes win")
    }

    func testAnOlderPinsAnswerDoesNotSettleANewerOne() throws {
        var ledger = HomeLedger()
        ledger.receive(try home(1))
        let pin = ledger.beginPin(shop, true)
        let unpin = ledger.beginPin(shop, false)
        ledger.pinSucceeded(shop, action: pin)
        ledger.receive(try home(2) { $0.setHomePinned(true, for: "thread_demo_shop") }) // the first one's result
        XCTAssertFalse(star(ledger.shown, shop).homePinned, "the unpin is still on its way")
        ledger.pinSucceeded(shop, action: unpin)
        ledger.receive(try home(3))
        XCTAssertFalse(star(ledger.shown, shop).homePinned)
    }

    func testFailuresSettleOnlyTheirOwnPinAction() throws {
        var ledger = HomeLedger()
        ledger.receive(try home(1))
        let pin = ledger.beginPin(shop, true)
        let unpin = ledger.beginPin(shop, false)
        ledger.pinFailed(shop, action: pin)
        XCTAssertFalse(star(ledger.shown, shop).homePinned, "the newer unpin still holds")
        let again = ledger.beginPin(shop, true)
        ledger.pinFailed(shop, action: unpin)
        XCTAssertTrue(star(ledger.shown, shop).homePinned, "the newest pin still holds")
        ledger.pinFailed(shop, action: again)
        XCTAssertFalse(star(ledger.shown, shop).homePinned, "back to what the Mac says")
        XCTAssertTrue(star(ledger.shown, shop).folded)
    }
}
