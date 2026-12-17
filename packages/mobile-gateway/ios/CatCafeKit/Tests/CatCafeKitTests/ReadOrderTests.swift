import XCTest
@testable import CatCafeKit

/// The timeline and the full-screen view read the same picture; whichever answer was used last stands.
final class ReadOrderTests: XCTestCase {
    func testAnOlderAnswerArrivingAfterANewerOneWasUsedIsNotUsed() {
        var order = ReadOrder<String>()
        let timeline = order.start("work") // its 200 was read before the work was withdrawn, and is still on its way
        let viewer = order.start("work")   // finds it withdrawn: 404, used (the picture goes)
        XCTAssertTrue(order.use(viewer, of: "work"))
        XCTAssertFalse(order.use(timeline, of: "work"), "the old 200, arriving last, does not bring it back")
    }

    func testAnswersInTheOrderAskedAreAllUsed() {
        var order = ReadOrder<String>()
        let first = order.start("work")
        XCTAssertTrue(order.use(first, of: "work"))
        let second = order.start("work")
        XCTAssertTrue(order.use(second, of: "work"))
    }

    func testANewerReadNotUsedYetDoesNotHoldBackAnOlderAnswer() {
        var order = ReadOrder<String>()
        let older = order.start("work")
        _ = order.start("work") // failed on the way (offline): changed nothing, never used
        XCTAssertTrue(order.use(older, of: "work"), "its 404 still takes the picture away")
    }

    func testEachPictureIsOrderedOnItsOwn() {
        var order = ReadOrder<String>()
        let a = order.start("a")
        let b = order.start("b")
        XCTAssertTrue(order.use(b, of: "b"))
        XCTAssertTrue(order.use(a, of: "a"))
    }
}
