import XCTest
@testable import CatCafeKit

private struct ApprovalContractFixtureFile: Decodable {
    struct SingleCase: Decodable {
        let input: ApprovalCardContractInput
        let expected: JSONValue
    }
    struct RoundCase: Decodable {
        let input: ApprovalRoundContractInput
        let expected: JSONValue
    }
    let v: Int
    let producerId: String
    let cardContractVersion: Int
    let cases: [SingleCase]
    let rounds: [RoundCase]
}

final class ApprovalCardContractTests: XCTestCase {
    private func loadFixture(_ name: String) throws -> ApprovalContractFixtureFile {
        guard let url = Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Fixtures") else {
            XCTFail("Missing fixture \(name).json in Bundle.module/Fixtures")
            throw NSError(domain: "ApprovalCardContractTests", code: 1)
        }
        let data = try Data(contentsOf: url)
        return try JSONDecoder().decode(ApprovalContractFixtureFile.self, from: data)
    }

    private func verifyFixture(_ name: String, expectedCases: Int, expectedRounds: Int) throws {
        let fixture = try loadFixture(name)
        XCTAssertEqual(fixture.cases.count, expectedCases, "\(name) case count")
        XCTAssertEqual(fixture.rounds.count, expectedRounds, "\(name) round count")

        for item in fixture.cases {
            let actual = ApprovalCardContract.deriveCard(item.input).toJSON()
            XCTAssertTrue(
                JSONValue.structurallyEqual(actual, item.expected),
                """
                [\(name) single case: \(item.input.name)] mismatch!
                ACTUAL:   \(actual.canonicalJSONString())
                EXPECTED: \(item.expected.canonicalJSONString())
                """
            )
        }

        for round in fixture.rounds {
            let actual = ApprovalCardContract.deriveRound(round.input).toJSON()
            XCTAssertTrue(
                JSONValue.structurallyEqual(actual, round.expected),
                """
                [\(name) round case: \(round.input.name)] mismatch!
                ACTUAL:   \(actual.canonicalJSONString())
                EXPECTED: \(round.expected.canonicalJSONString())
                """
            )
        }
    }

    func testF128ContractFixturesMatchHostExactly() throws {
        try verifyFixture("F128.v2", expectedCases: 11, expectedRounds: 11)
    }

    func testF139ContractFixturesMatchHostExactly() throws {
        try verifyFixture("F139.v2", expectedCases: 16, expectedRounds: 2)
    }

    func testF221ContractFixturesMatchHostExactly() throws {
        try verifyFixture("F221.v1", expectedCases: 9, expectedRounds: 0)
    }

    func testVersionGateDegradesUnknownMismatchedAndOlderHostsToReadOnlyFallback() throws {
        let f128 = try loadFixture("F128.v2")
        let pendingCase = try XCTUnwrap(f128.cases.first(where: { $0.input.name == "pending" }))

        // Matching version (v2) -> native mode with active actions.
        let matchingManifest = [ApprovalProducerManifestEntry(id: "F128", cardContractVersion: 2)]
        let native = ApprovalCardContract.deriveForApp(input: pendingCase.input, manifest: matchingManifest)
        XCTAssertFalse(native.isVersionFallback)
        XCTAssertEqual(native.mode, "native")
        XCTAssertEqual(native.actions.count, 2)

        // Older host (no cardContractVersion in manifest) -> read-only fallback with zero actions.
        let olderManifest = [ApprovalProducerManifestEntry(id: "F128", cardContractVersion: nil)]
        let older = ApprovalCardContract.deriveForApp(input: pendingCase.input, manifest: olderManifest)
        XCTAssertTrue(older.isVersionFallback)
        XCTAssertEqual(older.mode, "read-only")
        XCTAssertTrue(older.actions.isEmpty)
        XCTAssertNotNil(older.originalText)

        // Prior v1 host version (cardContractVersion: 1 != supported 2) -> read-only fallback with zero actions.
        let v1Manifest = [ApprovalProducerManifestEntry(id: "F128", cardContractVersion: 1)]
        let fromV1 = ApprovalCardContract.deriveForApp(input: pendingCase.input, manifest: v1Manifest)
        XCTAssertTrue(fromV1.isVersionFallback)
        XCTAssertEqual(fromV1.mode, "read-only")
        XCTAssertTrue(fromV1.actions.isEmpty)

        // Newer host version (cardContractVersion: 3 != supported 2) -> read-only fallback with zero actions.
        let newerManifest = [ApprovalProducerManifestEntry(id: "F128", cardContractVersion: 3)]
        let newer = ApprovalCardContract.deriveForApp(input: pendingCase.input, manifest: newerManifest)
        XCTAssertTrue(newer.isVersionFallback)
        XCTAssertEqual(newer.mode, "read-only")
        XCTAssertTrue(newer.actions.isEmpty)

        // F139 also requires exact v2; F221 requires exact v1.
        XCTAssertFalse(ApprovalCardVersionGate.canRenderNatively(producerId: "F139", manifest: [ApprovalProducerManifestEntry(id: "F139", cardContractVersion: 1)]))
        XCTAssertTrue(ApprovalCardVersionGate.canRenderNatively(producerId: "F139", manifest: [ApprovalProducerManifestEntry(id: "F139", cardContractVersion: 2)]))
        XCTAssertTrue(ApprovalCardVersionGate.canRenderNatively(producerId: "F221", manifest: [ApprovalProducerManifestEntry(id: "F221", cardContractVersion: 1)]))
        XCTAssertFalse(ApprovalCardVersionGate.canRenderNatively(producerId: "F221", manifest: [ApprovalProducerManifestEntry(id: "F221", cardContractVersion: 2)]))

        // Unimplemented producer (F225 / F260 / F306) even at v1 -> read-only fallback.
        let f225Manifest = [ApprovalProducerManifestEntry(id: "F225", cardContractVersion: 1)]
        XCTAssertFalse(ApprovalCardVersionGate.canRenderNatively(producerId: "F225", manifest: f225Manifest))
        XCTAssertFalse(ApprovalCardVersionGate.canRenderNatively(producerId: "F260", manifest: [ApprovalProducerManifestEntry(id: "F260", cardContractVersion: 1)]))
        XCTAssertFalse(ApprovalCardVersionGate.canRenderNatively(producerId: "F306", manifest: [ApprovalProducerManifestEntry(id: "F306", cardContractVersion: 1)]))
    }
}
