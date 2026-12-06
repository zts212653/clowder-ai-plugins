import XCTest
@testable import CatCafeKit

/// Home does not reorder under the owner's hand (construction plan item 15): while he presses or scrolls, the
/// rows keep the order he sees; home's order is taken once he lets go.
final class HeldOrderTests: XCTestCase {
    private struct Row: Identifiable, Equatable { let id: String }
    private func rows(_ ids: String...) -> [Row] { ids.map(Row.init) }

    func testRowsStillThereKeepTheirPlacesNewOnesFollowGoneOnesLeave() {
        let shown = ["a", "b", "c", "d"]
        let home = rows("c", "e", "a", "b") // c moved up, d left, e is new
        XCTAssertEqual(HeldOrder.apply(home, shown: shown).map(\.id), ["a", "b", "c", "e"])
    }

    func testTheRowsDataIsTheNewHomes() {
        struct Star: Identifiable, Equatable { let id: String; let name: String }
        let held = HeldOrder.apply([Star(id: "b", name: "new b"), Star(id: "a", name: "new a")], shown: ["a", "b"])
        XCTAssertEqual(held, [Star(id: "a", name: "new a"), Star(id: "b", name: "new b")])
    }

    func testNothingHeldIsHomesOrder() {
        XCTAssertEqual(HeldOrder.apply(rows("b", "a"), shown: []).map(\.id), ["b", "a"])
    }
}
