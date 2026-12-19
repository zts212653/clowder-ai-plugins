import XCTest
@testable import CatCafeKit

final class OriginalApprovalTests: XCTestCase {
    private func firstInput(_ producer: OriginalApprovalProducer) throws -> ApprovalCardContractInput {
        let file = try XCTUnwrap(Bundle.module.url(forResource: producer.rawValue + ".v2", withExtension: "json",
                                                    subdirectory: "Fixtures"))
        let raw = try JSONDecoder().decode(JSONValue.self, from: Data(contentsOf: file))
        let input = try XCTUnwrap(raw["cases"]?.arrayValue?.first?["input"])
        return try JSONDecoder().decode(ApprovalCardContractInput.self, from: JSONEncoder().encode(input))
    }

    func testReadOnlyUntilBothPublishedProofAndRecordAreVerified() throws {
        for producer in OriginalApprovalProducer.allCases {
            let input = try firstInput(producer)
            for version: Int? in [nil, 1, 3] {
                let entry = ApprovalProducerManifestEntry(id: producer.rawValue, cardContractVersion: version)
                let result = ApprovalCardContract.deriveForApp(input: input, manifest: [entry])
                XCTAssertTrue(result.isVersionFallback && result.actions.isEmpty)
                XCTAssertEqual(result.originalText?["original.bodyMarkdown"], input.originalCard?["block"]?["bodyMarkdown"])
            }
            let record = try XCTUnwrap(input.original)
            var proof = try XCTUnwrap(input.originalCard?.objectValue)
            let block = try XCTUnwrap(proof["block"]?.objectValue)
            var actions = try XCTUnwrap(block["actions"]?.arrayValue)
            var second = try XCTUnwrap(actions[1].objectValue)
            second["payload"] = .object(["proposalId": .string(input.item.proposalId), "extra": .bool(true)])
            actions[1] = .object(second)
            var invalid: [JSONValue?] = [nil]
            let changes: [(String, JSONValue)] = [
                ("v", .int(2)), ("tone", .string("unknown")), ("bodyMarkdown", .int(1)),
                ("fields", .array([.object([:])])), ("meta", .object([:])),
                ("actions", .array([actions[0], actions[0]])), ("actions", .array(actions)),
            ]
            for (key, value) in changes {
                var different = block
                different[key] = value
                proof["block"] = .object(different)
                invalid.append(.object(proof))
            }
            for bad in invalid {
                let candidate = ApprovalCardContractInput(item: input.item, original: record, ui: input.ui, originalCard: bad)
                let result = ApprovalCardContract.deriveCard(candidate)
                XCTAssertEqual(result.mode, "read-only")
                XCTAssertFalse(result.actions.contains(where: \.enabled))
            }
            let unrelated = ApprovalCardContractInput(
                item: input.item, original: .object(["proposalId": .string("foreign"), "status": .string("pending")]),
                ui: input.ui, originalCard: input.originalCard
            )
            XCTAssertFalse(ApprovalCardContract.deriveCard(unrelated).actions.contains(where: \.enabled))
        }
    }

    func testHandoffReasonsUseTrimmedUTF16LimitAndExcludeStaleText() {
        XCTAssertNil(HandoffFeedback.make(reason: "not-a-reason", detail: ""))
        XCTAssertNil(HandoffFeedback.make(reason: "other", detail: " \n"))
        XCTAssertNil(HandoffFeedback.make(reason: "other", detail: String(repeating: "🐾", count: 251)))
        XCTAssertNotNil(HandoffFeedback.make(reason: "other", detail: String(repeating: "🐾", count: 250)))
        XCTAssertEqual(HandoffFeedback.make(reason: "wrong", detail: "stale"), .object(["reasonCode": .string("wrong")]))
        XCTAssertEqual(HandoffFeedback.make(reason: "other", detail: " wait \n")?["detail"], .string("wait"))
    }

    func testProfileDiffKeepsEmbeddedFencesAndDeclinesLegacyProse() {
        let old = "Example 🐾\n```\nA"
        let text = "Notes\n\n**改动（+1）：**\n~~~diff\n+ A\n~~~\n\n**当前内容：**\n````\n\(old)\n````\n\n**提议改为：**\n````\nB\n````"
        let diff = OriginalApprovalProducer.profileDiff(text)
        XCTAssertEqual(diff["rationale"], .string("Notes"))
        XCTAssertEqual(diff["before"], .string(old))
        XCTAssertEqual(diff["after"], .string("B"))
        XCTAssertEqual(OriginalApprovalProducer.profileDiff(String(text.dropLast())), .null)
        XCTAssertEqual(OriginalApprovalProducer.profileDiff("Original notes"), .null)
    }

    func testLineChangesKeepOneLineOfContextAndTheFinalNewline() {
        let delta = ProfileLineChanges(before: "a\nb\nc\nd\ne", after: "a!\nb\nc\nd\ne\n")
        XCTAssertEqual(delta.lines, [
            .removed(1, "a\n"), .added(1, "a!\n"), .context(2, "b\n"), .omitted(1),
            .context(4, "d\n"), .removed(5, "e"), .added(5, "e\n")
        ])
        XCTAssertEqual(delta.added, 2)
        XCTAssertEqual(delta.removed, 2)
        XCTAssertTrue(ProfileLineChanges(before: "（空 — 首次写入）", after: "a\n").initial)
        XCTAssertTrue(ProfileLineChanges(before: "", after: "").lines.isEmpty)
        XCTAssertTrue(ProfileLineChanges(before: "a\n", after: "a\n").lines.isEmpty)
    }
}
