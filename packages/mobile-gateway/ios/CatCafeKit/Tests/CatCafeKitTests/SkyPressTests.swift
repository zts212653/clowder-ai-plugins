import XCTest
@testable import CatCafeKit

/// What one touch in the sky means. A push-up past the line closes it, whatever came before in the
/// same touch: a pause on empty sky, or a hold on a star (round 2 of the #288 review).
final class SkyPressTests: XCTestCase {
    func testPushUpClosesAfterAHoldOnAStar() {
        XCTAssertEqual(SkyPress.outcome(dx: 4, dy: -140, moved: true, held: true), .close)
    }

    func testPushUpClosesAfterAPauseOnEmptySky() {
        XCTAssertEqual(SkyPress.outcome(dx: 0, dy: -120, moved: true, held: false), .close)
    }

    func testAHoldThatEndsInPlaceIsNotATap() {
        XCTAssertEqual(SkyPress.outcome(dx: 2, dy: 1, moved: false, held: true), .none)
    }

    func testAShortPressIsATap() {
        XCTAssertEqual(SkyPress.outcome(dx: 3, dy: -2, moved: false, held: false), .tap)
    }

    func testSidewaysOrShortDragsDoNothing() {
        XCTAssertEqual(SkyPress.outcome(dx: -150, dy: -100, moved: true, held: false), .none, "more sideways than up")
        XCTAssertEqual(SkyPress.outcome(dx: 0, dy: -60, moved: true, held: true), .none, "not far enough")
        XCTAssertEqual(SkyPress.outcome(dx: 0, dy: 160, moved: true, held: false), .none, "pulling down")
    }
}
