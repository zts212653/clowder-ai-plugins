import XCTest
@testable import CatCafeKit

/// What the phone says it showed the owner at a conversation's end: each shown message at least once per visit,
/// and neither a failed request nor coming back to the end swallows a report.
final class ReadReportsTests: XCTestCase {
    func testOneVisitSaysEachShownMessageOnceInTheOrderShown() {
        var r = ReadReports()
        r.showed(["a", "b"])
        r.showed(["b", "c"]) // scrolled a little: b is still on screen
        XCTAssertEqual(r.next(), ["a", "b", "c"])
        r.showed(["a", "c"])
        XCTAssertNil(r.next(), "said in this visit already")
    }

    func testAFailedRequestGoesBackInFrontOfWhatWasShownMeanwhile() {
        var r = ReadReports()
        r.showed(["a"])
        let first = r.next()! // on its way
        r.showed(["b"]) // shown while it is on its way
        r.failed(first)
        XCTAssertEqual(r.next(), ["a", "b"], "the failed one and the one shown meanwhile are both said")
    }

    func testANewVisitSaysAnIdAgainEvenWhileItIsOnItsWay() {
        var r = ReadReports()
        r.showed(["a"])
        _ = r.next() // a on its way
        r.leftEnd()
        r.showed(["a"]) // back at the end, the same message on screen
        XCTAssertEqual(r.next(), ["a"], "the new visit's report is not the one already on its way")
    }

    func testANewVisitSaysWhatIsOnScreenAgain() {
        var r = ReadReports()
        r.showed(["a", "b"])
        _ = r.next()
        r.leftEnd()
        r.showed(["a", "b"])
        XCTAssertEqual(r.next(), ["a", "b"])
    }

    func testARequestCarriesAtMostFiftyIds() {
        var r = ReadReports()
        let ids = (0..<60).map { "m\($0)" }
        r.showed(ids)
        XCTAssertEqual(r.next(), Array(ids.prefix(50)))
        XCTAssertEqual(r.next(), Array(ids.suffix(10)))
        XCTAssertNil(r.next())
    }
}
