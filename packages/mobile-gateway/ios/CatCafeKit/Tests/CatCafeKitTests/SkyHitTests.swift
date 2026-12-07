import XCTest
@testable import CatCafeKit

/// Taps in the sky (F124 12-05: the owner could not tap the moons).
final class SkyHitTests: XCTestCase {
    private let stars = [
        SkyHit.Star(id: "a", x: 100, y: 100, r: 20, moons: [
            SkyHit.Moon(kid: "a-hot", x: 140, y: 100, lit: true),
            SkyHit.Moon(kid: "a-plain", x: 100, y: 140, lit: false),
        ]),
        SkyHit.Star(id: "b", x: 300, y: 100, r: 12, moons: []),
    ]

    func testATapOnAStarsDiscIsThatStarEvenWithALitMoonNear() {
        XCTAssertEqual(SkyHit.pick(x: 118, y: 100, stars: stars), .star("a"))
    }

    func testALitMoonCanBeTappedWithoutZooming() {
        XCTAssertEqual(SkyHit.pick(x: 150, y: 108, stars: stars), .moon(star: "a", kid: "a-hot"))
    }

    func testAPlainMoonWithoutZoomingFallsToItsStarOrNothing() {
        XCTAssertEqual(SkyHit.pick(x: 100, y: 125, stars: stars), .star("a"), "within the star's slack")
        XCTAssertNil(SkyHit.pick(x: 100, y: 142, stars: stars))
    }

    func testZoomedOnAStarAnyOfItsMoonsAnswersWithAWiderReach() {
        XCTAssertEqual(SkyHit.pick(x: 100, y: 168, stars: stars, zoomedOn: "a"), .moon(star: "a", kid: "a-plain"))
        XCTAssertEqual(SkyHit.pick(x: 300, y: 105, stars: stars, zoomedOn: "a"), .star("b"), "another star still answers")
    }

    func testTheNearestWins() {
        XCTAssertEqual(SkyHit.pick(x: 300, y: 118, stars: stars), .star("b"))
        XCTAssertNil(SkyHit.pick(x: 200, y: 300, stars: stars))
    }
}
