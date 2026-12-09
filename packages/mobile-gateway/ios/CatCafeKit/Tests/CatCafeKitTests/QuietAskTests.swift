import XCTest
@testable import CatCafeKit

/// 「猫说不用你做的」 (construction plan item 10): the ask and judgement on a cat's @, the quiet list, and his
/// correction moving one between the lists at once (PROTOCOL.md `quiet`, `POST /v1/ask/verdict`).
final class QuietAskTests: XCTestCase {
    private let decoder = JSONDecoder()
    private let launch = "wait_demo_launch"        // mention, thread_demo_launch_check, with an ask
    private let ledger = "wait_demo_ledger"        // approval
    private let report = "wait_demo_quiet_report"  // quiet, thread_demo_launch_check
    private let music = "wait_demo_stale_music"    // stale mention, 12 days old

    private func fixture() throws -> HomeResponse {
        try decoder.decode(HomeResponse.self, from: Fixtures.data("home.json"))
    }

    private func star(_ home: HomeResponse, _ id: String) -> HomeStar { home.stars.first { $0.id == id }! }

    func testTheAskAndJudgementDecodeAndLeadTheRow() throws {
        let home = try fixture()
        let item = home.waiting.first { $0.id == launch }!
        XCTAssertEqual(item.ask, "回一句「发」或「先不发」")
        XCTAssertEqual(item.summary, "回一句「发」或「先不发」", "the row leads with the ask")
        XCTAssertEqual(item.judgement?.needsOwner, true)
        XCTAssertEqual(item.judgement?.byOwner, false)
        XCTAssertTrue(item.correctable)
        let approval = home.waiting.first { $0.id == ledger }!
        XCTAssertNil(approval.ask)
        XCTAssertEqual(approval.summary, approval.line, "no ask: its line")
        XCTAssertFalse(approval.correctable, "an approval is not corrected")
        XCTAssertEqual(home.quiet.map(\.id), [report])
        XCTAssertEqual(home.quiet.first?.judgement?.reason, "只是告知样本跑完了，写明无需操作")
    }

    func testAHomeWithoutQuietDecodesWithAnEmptyList() throws {
        var json = try JSONSerialization.jsonObject(with: Fixtures.data("home.json")) as! [String: Any]
        json["quiet"] = nil
        var waiting = json["waiting"] as! [[String: Any]]
        waiting[0]["ask"] = nil
        waiting[0]["judgement"] = nil
        json["waiting"] = waiting
        let home = try decoder.decode(HomeResponse.self, from: JSONSerialization.data(withJSONObject: json))
        XCTAssertEqual(home.quiet, [])
        XCTAssertNil(home.waiting[0].ask)
        XCTAssertEqual(home.waiting[0].summary, home.waiting[0].line)
    }

    func testTheQuietListSurvivesTheCache() throws {
        let home = try fixture()
        let again = try decoder.decode(HomeResponse.self, from: JSONEncoder().encode(home))
        XCTAssertEqual(again.quiet, home.quiet)
        XCTAssertEqual(again.waiting.first { $0.id == launch }?.judgement, home.waiting.first { $0.id == launch }?.judgement)
    }

    func testNotNeededMovesItToQuietWithHisWordAndRecountsItsStar() throws {
        var home = try fixture()
        let before = star(home, "thread_demo_launch_check").waiting?.count ?? 0
        home.applyVerdict(launch, needsOwner: false, nowMs: home.serverTime)
        XCTAssertFalse(home.waiting.contains { $0.id == launch })
        let moved = home.quiet.first { $0.id == launch }!
        XCTAssertNil(moved.ask, "the ask goes with it")
        XCTAssertEqual(moved.judgement?.byOwner, true)
        XCTAssertEqual(moved.judgement?.needsOwner, false)
        XCTAssertEqual(moved.judgement?.reason, "要他决定发不发给内测用户", "the status cat's reason is kept")
        XCTAssertEqual(home.quiet.map(\.id), [report, launch], "oldest first")
        XCTAssertEqual(star(home, "thread_demo_launch_check").waiting?.count ?? 0, before - 1)
    }

    func testAWeekOldNotNeededLeavesTheStaleList() throws {
        var home = try fixture()
        home.applyVerdict(music, needsOwner: false, nowMs: home.serverTime)
        XCTAssertFalse(home.stale.contains { $0.id == music })
        XCTAssertNil(home.quiet.first { $0.id == music }?.staleSince)
        XCTAssertEqual(home.quiet.map(\.id), [music, report], "oldest first")
    }

    func testNeededMovesItBackToWaitingAndLightsItsStar() throws {
        var home = try fixture()
        home.removeWaiting([launch])
        XCTAssertNil(star(home, "thread_demo_launch_check").waiting)
        home.applyVerdict(report, needsOwner: true, nowMs: home.serverTime)
        XCTAssertEqual(home.quiet, [])
        XCTAssertEqual(home.waiting.last?.id, report, "at the end: the host orders it on its next read")
        XCTAssertEqual(home.waiting.last?.judgement?.byOwner, true)
        XCTAssertEqual(star(home, "thread_demo_launch_check").waiting?.count, 1)
        XCTAssertTrue(star(home, "thread_demo_launch_check").why.contains(.waiting))
    }

    func testNeededAWeekOnGoesToTheStaleList() throws {
        var home = try fixture()
        home.applyVerdict(music, needsOwner: false, nowMs: home.serverTime)
        home.applyVerdict(music, needsOwner: true, nowMs: home.serverTime)
        let back = home.stale.first { $0.id == music }!
        XCTAssertEqual(back.staleSince, back.at + HomeResponse.staleAfterMs)
        XCTAssertFalse(home.waiting.contains { $0.id == music })
        XCTAssertEqual(home.stale.map(\.at), home.stale.map(\.at).sorted(), "oldest first")
    }

    func testAnIdNotListedChangesNothing() throws {
        var home = try fixture()
        let before = home
        home.applyVerdict("nowhere", needsOwner: false, nowMs: home.serverTime)
        XCTAssertEqual(home, before)
    }

    func testIgnoringAQuietItemTakesItOff() throws {
        var home = try fixture()
        home.removeWaiting([report])
        XCTAssertEqual(home.quiet, [])
    }

    // MARK: While the correction is on its way

    func testACorrectionShowsAtOnceAndSettlesWithAHomeAfterItsWrite() throws {
        var ledger = HomeLedger()
        var first = try fixture()
        first.run = 1
        first.version = 1
        ledger.receive(first)
        let action = ledger.beginVerdict(launch, needsOwner: false)
        XCTAssertTrue(ledger.shown!.quiet.contains { $0.id == launch }, "moved at once")
        XCTAssertTrue(ledger.settled!.waiting.contains { $0.id == launch }, "unknown if the app closes now")
        var stillWaiting = first
        stillWaiting.version = 2
        ledger.receive(stillWaiting)
        XCTAssertTrue(ledger.shown!.quiet.contains { $0.id == launch }, "a home read before the write does not undo it")
        ledger.verdictSucceeded(launch, action: action, run: 1, version: 3)
        XCTAssertTrue(ledger.settled!.quiet.contains { $0.id == launch })
        var after = first
        after.version = 4
        after.applyVerdict(launch, needsOwner: false, nowMs: after.serverTime)
        after.applyVerdict(launch, needsOwner: true, nowMs: after.serverTime) // changed back on the desktop since
        ledger.receive(after)
        XCTAssertTrue(ledger.shown!.waiting.contains { $0.id == launch }, "once confirmed, the Mac's later word wins")
    }

    func testAFailedCorrectionPutsItBack() throws {
        var ledger = HomeLedger()
        var first = try fixture()
        first.run = 1
        first.version = 1
        ledger.receive(first)
        let action = ledger.beginVerdict(report, needsOwner: true)
        XCTAssertTrue(ledger.shown!.waiting.contains { $0.id == report })
        ledger.verdictFailed(report, action: action)
        XCTAssertEqual(ledger.shown!.quiet.map(\.id), [report], "back where the Mac has it")
        XCTAssertFalse(ledger.shown!.waiting.contains { $0.id == report })
    }
}
