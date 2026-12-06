import XCTest
@testable import CatCafeKit

/// The shown and cached home while Not now requests, pins and home reads cross
/// (PROTOCOL.md "What the app shows while the owner's actions cross reads"; rounds 3–5 of the #288 review).
/// Versions: homes 1, 2, 3 … of run 1 unless a test says otherwise; a write answering with version 5 is
/// confirmed by home 6 or later of that run, or by any home of a later run (rounds 6 and 7).
final class HomeLedgerTests: XCTestCase {
    private let decoder = JSONDecoder()
    private let a = "wait_demo_rank"       // thread_demo_main
    private let b = "wait_demo_ledger"     // thread_demo_learning
    private let shop = "thread_demo_shop"  // rank 14, not pinned

    private func home(_ version: Int64, run: Int64 = 1, without ids: Set<String> = [], change: (inout HomeResponse) -> Void = { _ in }) throws -> HomeResponse {
        var home = try decoder.decode(HomeResponse.self, from: Fixtures.data("home.json"))
        home.run = run
        home.version = version
        home.serverTime = 100
        home.removeWaiting(ids)
        change(&home)
        return home
    }

    private func pinned(_ version: Int64, _ value: Bool, run: Int64 = 1) throws -> HomeResponse {
        try home(version, run: run) { $0.setHomePinned(value, for: "thread_demo_shop") }
    }

    private func ids(_ home: HomeResponse?) -> [String] { home?.waiting.map(\.id) ?? [] }
    private func star(_ home: HomeResponse?, _ id: String) -> HomeStar { home!.stars.first { $0.id == id }! }

    // MARK: Order

    func testAHomeBuiltEarlierIsNotUsedEvenInTheSameMillisecond() throws {
        var ledger = HomeLedger()
        ledger.receive(try home(1))
        ledger.begin([a])
        ledger.succeeded([a], run: 1, version: 2)
        XCTAssertTrue(ledger.receive(try home(3, without: [a])))
        XCTAssertFalse(ledger.receive(try home(1)), "built earlier: not used")
        XCTAssertFalse(ids(ledger.shown).contains(a))
    }

    /// Round 6 (a): the app opens on a cached home of the last run; the gateway has started again
    /// and counts from 1. No event has to say so.
    func testAColdStartUsesTheFirstHomeOfANewRunWhateverItsVersion() throws {
        var ledger = HomeLedger(server: try home(100, run: 1))
        XCTAssertTrue(ledger.receive(try home(3, run: 2, without: [a])), "a new run, counting from 1 again")
        XCTAssertFalse(ids(ledger.shown).contains(a))
        XCTAssertFalse(ledger.receive(try home(2, run: 2)), "then order applies within the run")
    }

    /// Round 6 (a): the host link came back but the gateway did not restart; a read sent before it
    /// answers last.
    func testWithinOneRunAReadThatAnswersLateIsNotUsed() throws {
        var ledger = HomeLedger()
        ledger.receive(try home(7, without: [a]))
        XCTAssertFalse(ledger.receive(try home(5)), "built before: not used, whatever was said in between")
        XCTAssertFalse(ids(ledger.shown).contains(a))
    }

    func testAnEarlierRunNeverComesBack() throws {
        var ledger = HomeLedger()
        ledger.receive(try home(100, run: 1))
        ledger.receive(try home(2, run: 2, without: [a]))
        XCTAssertFalse(ledger.receive(try home(101, run: 1)), "an old gateway's read, answering late")
        XCTAssertFalse(ids(ledger.shown).contains(a))
    }

    /// Round 7: a read answered by a run the app never saw a home of arrives after the next run's home.
    /// It orders below, whatever order they came in, and the newer run keeps going.
    func testALateAnswerFromARunNeverSeenDoesNotShadowTheNewerOne() throws {
        var ledger = HomeLedger(server: try home(40, run: 1))
        XCTAssertTrue(ledger.receive(try home(1, run: 3, without: [a])))
        XCTAssertFalse(ledger.receive(try home(9, run: 2)), "run 2 started before run 3")
        XCTAssertFalse(ids(ledger.shown).contains(a))
        XCTAssertTrue(ledger.receive(try home(2, run: 3)), "run 3's next home is still used")
    }

    func testAHomeWithoutARunOrdersFirst() throws {
        var ledger = HomeLedger(server: try home(900, run: 0)) // cached before homes carried a run
        XCTAssertTrue(ledger.receive(try home(1, run: 1)))
    }

    // MARK: Not now

    func testAHomeBuiltBeforeTheWriteDoesNotConfirmIt() throws {
        var ledger = HomeLedger()
        ledger.receive(try home(1))
        ledger.begin([a])
        ledger.receive(try home(2))                // built before the write, arriving late
        ledger.succeeded([a], run: 1, version: 3)
        ledger.receive(try home(3))                // same build as the write: not after it
        XCTAssertFalse(ids(ledger.shown).contains(a))
        XCTAssertFalse(ids(ledger.settled).contains(a))
        ledger.receive(try home(4, without: [a]))  // built after the write
        ledger.receive(try home(5))                // three days on, listed again
        XCTAssertTrue(ids(ledger.shown).contains(a))
    }

    func testAWriteAlreadyShownByTheNewestHomeNeedsNoHiding() throws {
        var ledger = HomeLedger()
        ledger.receive(try home(1))
        ledger.begin([a])
        ledger.receive(try home(4, without: [a]))  // the event after the write came first
        ledger.succeeded([a], run: 1, version: 3)
        ledger.receive(try home(5))                // listed again later
        XCTAssertTrue(ids(ledger.shown).contains(a))
    }

    func testAnItemOnItsWayStaysHiddenInEveryHomeMeanwhile() throws {
        var ledger = HomeLedger()
        ledger.receive(try home(1))
        ledger.begin([a])
        ledger.receive(try home(2))
        XCTAssertFalse(ids(ledger.shown).contains(a))
        XCTAssertNil(star(ledger.shown, "thread_demo_main").waiting, "its conversation's mark follows")
        XCTAssertTrue(ids(ledger.settled).contains(a), "on its way: unknown if the app closes now")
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
        XCTAssertTrue(ids(ledger.settled).contains(a))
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
        })
        ledger.begin([a])
        ledger.begin(["wait_demo_rank_2", b])
        ledger.succeeded(["wait_demo_rank_2", b], run: 1, version: 2)
        ledger.failed([a])
        XCTAssertEqual(ids(ledger.shown).filter { $0.hasPrefix("wait_demo_rank") }, [a])
        XCTAssertEqual(star(ledger.shown, "thread_demo_main").waiting?.count, 1)
        XCTAssertEqual(star(ledger.shown, "thread_demo_main").conversation.needsYou, 1)
        XCTAssertNil(star(ledger.shown, "thread_demo_learning").waiting, "the other conversation stays clear")
    }

    /// 不处理 follows the Not now rules: hidden on its way and until a home after the write confirms it.
    func testADismissedStaleItemStaysHiddenUntilAHomeAfterTheWrite() throws {
        let music = "wait_demo_stale_music"
        var ledger = HomeLedger()
        ledger.receive(try home(1))
        ledger.begin([music])
        XCTAssertFalse(ledger.shown!.stale.contains { $0.id == music })
        XCTAssertTrue(ledger.settled!.stale.contains { $0.id == music }, "on its way: unknown if the app closes now")
        ledger.succeeded([music], run: 1, version: 3)
        ledger.receive(try home(3))                // the write's own build
        XCTAssertFalse(ledger.shown!.stale.contains { $0.id == music })
        ledger.receive(try home(4, without: [music]))
        XCTAssertEqual(ledger.shown!.stale.map(\.id), ["wait_demo_stale_disk"])
        XCTAssertEqual(ledger.shown!.waiting.count, 3, "waiting items are untouched")
    }

    /// The host closed more than was sent (older @-mentions in the same conversation): those leave at once too.
    func testWhatTheHostClosedWithADismissalLeavesAtOnce() throws {
        let music = "wait_demo_stale_music", disk = "wait_demo_stale_disk"
        var ledger = HomeLedger()
        ledger.receive(try home(1))
        ledger.begin([music])
        ledger.succeeded([music, disk], run: 1, version: 2)
        XCTAssertTrue(ledger.shown!.stale.isEmpty)
        XCTAssertTrue(ledger.settled!.stale.isEmpty, "both went through")
        ledger.receive(try home(3, without: [music, disk]))
        XCTAssertTrue(ledger.shown!.stale.isEmpty)
    }

    // MARK: Pins

    func testAPinIsShownUntilAHomeBuiltAfterItsWrite() throws {
        var ledger = HomeLedger()
        ledger.receive(try home(1))
        let pin = ledger.beginPin(shop, true)
        ledger.receive(try home(2))
        XCTAssertTrue(star(ledger.shown, shop).homePinned, "on its way")
        XCTAssertFalse(star(ledger.shown, shop).folded)
        XCTAssertFalse(star(ledger.settled, shop).homePinned, "unknown if the app closes now")
        ledger.pinSucceeded(shop, action: pin, run: 1, version: 3)
        XCTAssertTrue(star(ledger.settled, shop).homePinned)
        ledger.receive(try home(3))
        XCTAssertTrue(star(ledger.shown, shop).homePinned, "the write's own build is not after it")
        ledger.receive(try pinned(4, true))
        ledger.receive(try pinned(5, false)) // unpinned on the desktop afterwards
        XCTAssertFalse(star(ledger.shown, shop).homePinned, "once confirmed, the Mac's later changes win")
    }

    /// Round 5: pin A goes through, unpin B fails before any home confirms A.
    func testAWrittenPinStaysWhenTheNewerOneFails() throws {
        var ledger = HomeLedger()
        ledger.receive(try home(1))
        let pin = ledger.beginPin(shop, true)
        let unpin = ledger.beginPin(shop, false)
        XCTAssertFalse(star(ledger.shown, shop).homePinned, "the newest ask shows")
        ledger.pinSucceeded(shop, action: pin, run: 1, version: 2)
        ledger.pinFailed(shop, action: unpin)
        XCTAssertTrue(star(ledger.shown, shop).homePinned, "the pin went through")
        XCTAssertTrue(star(ledger.settled, shop).homePinned)
    }

    /// Round 5: both go through; homes from before either write, and from between them, confirm nothing newer.
    func testOnlyAHomeBuiltAfterTheLastWriteSettlesIt() throws {
        var ledger = HomeLedger()
        ledger.receive(try home(1))
        let pin = ledger.beginPin(shop, true)
        let unpin = ledger.beginPin(shop, false)
        ledger.pinSucceeded(shop, action: pin, run: 1, version: 3)
        ledger.pinSucceeded(shop, action: unpin, run: 1, version: 5)
        ledger.receive(try pinned(2, false))  // before both writes
        XCTAssertFalse(star(ledger.shown, shop).homePinned)
        ledger.receive(try pinned(4, true))   // after the pin, before the unpin
        XCTAssertFalse(star(ledger.shown, shop).homePinned, "the unpin is not confirmed yet")
        ledger.receive(try pinned(6, false))  // after both
        ledger.receive(try pinned(7, true))   // pinned again elsewhere
        XCTAssertTrue(star(ledger.shown, shop).homePinned, "both settled: the Mac decides")
    }

    func testFailuresSettleOnlyTheirOwnPinAction() throws {
        var ledger = HomeLedger()
        ledger.receive(try home(1))
        let pin = ledger.beginPin(shop, true)
        let unpin = ledger.beginPin(shop, false)
        ledger.pinFailed(shop, action: pin)
        XCTAssertFalse(star(ledger.shown, shop).homePinned, "the newer unpin still holds")
        ledger.pinFailed(shop, action: unpin)
        XCTAssertFalse(star(ledger.shown, shop).homePinned, "back to what the Mac says")
        XCTAssertTrue(star(ledger.shown, shop).folded)
    }

    // MARK: Across runs (round 6 (b))

    /// A write answered by the last run, then the gateway starts again: its first home was built
    /// after the write, so it settles it, and later changes on the desktop show.
    func testAHomeOfALaterRunSettlesWritesOfAnEarlierOne() throws {
        var ledger = HomeLedger(server: try home(100, run: 1))
        ledger.begin([a])
        ledger.succeeded([a], run: 1, version: 101)
        let pin = ledger.beginPin(shop, true)
        ledger.pinSucceeded(shop, action: pin, run: 1, version: 102)
        ledger.receive(try pinned(3, false, run: 2))  // unpinned on the desktop, a's three days passed
        XCTAssertFalse(star(ledger.shown, shop).homePinned, "the Mac's later change wins")
        XCTAssertTrue(ids(ledger.shown).contains(a))
        XCTAssertFalse(star(ledger.settled, shop).homePinned)
    }

    /// The gateway started again before the app saw any home of the new run: a write it answers
    /// waits for a home of that run built after it.
    func testAWriteOfARunNotSeenYetWaitsForAHomeOfThatRun() throws {
        var ledger = HomeLedger(server: try home(100, run: 1))
        let pin = ledger.beginPin(shop, true)
        ledger.pinSucceeded(shop, action: pin, run: 2, version: 4)
        ledger.receive(try pinned(3, false, run: 2))  // built before the write
        XCTAssertTrue(star(ledger.shown, shop).homePinned)
        ledger.receive(try pinned(5, true, run: 2))
        ledger.receive(try pinned(6, false, run: 2))  // unpinned on the desktop afterwards
        XCTAssertFalse(star(ledger.shown, shop).homePinned)
    }

    func testAnOldRunsAnswerAfterANewRunsHomeIsAlreadySettled() throws {
        var ledger = HomeLedger(server: try home(100, run: 1))
        ledger.begin([a])
        ledger.receive(try home(2, run: 2, without: [a]))  // the new gateway's home came first
        ledger.succeeded([a], run: 1, version: 101)        // then the old one's answer
        ledger.receive(try home(3, run: 2))                // listed again later
        XCTAssertTrue(ids(ledger.shown).contains(a))
    }

    func testACachedHomeKeepsItsRun() throws {
        let cached = try home(9, run: 7)
        let copy = try decoder.decode(HomeResponse.self, from: JSONEncoder().encode(cached))
        XCTAssertEqual(copy.run, 7)
        XCTAssertEqual(copy.version, 9)
    }
}
