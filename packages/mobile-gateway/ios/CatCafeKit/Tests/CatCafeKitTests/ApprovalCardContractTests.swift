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

    func testHandoffAndProfileFixturesMatchHostExactly() throws {
        try verifyFixture("F225.v2", expectedCases: 12, expectedRounds: 0)
        try verifyFixture("F231.v2", expectedCases: 30, expectedRounds: 0)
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

        // Prior handoff version and unimplemented producers remain read-only.
        let f225Manifest = [ApprovalProducerManifestEntry(id: "F225", cardContractVersion: 1)]
        XCTAssertFalse(ApprovalCardVersionGate.canRenderNatively(producerId: "F225", manifest: f225Manifest))
        XCTAssertFalse(ApprovalCardVersionGate.canRenderNatively(producerId: "F260", manifest: [ApprovalProducerManifestEntry(id: "F260", cardContractVersion: 1)]))
        XCTAssertFalse(ApprovalCardVersionGate.canRenderNatively(producerId: "F306", manifest: [ApprovalProducerManifestEntry(id: "F306", cardContractVersion: 1)]))
    }

    func testNestedHostProjectionOwnerRebindingPreservesVerificationAndRejectsMismatch() throws {
        // Real host companion-decision-items.ts strips `ownerUserId` from inner `decision.approval`
        // and leaves it on outer `OwnerAttentionSnapshotV1.ownerUserId`.
        for (fixtureName, producerId) in [("F128.v2", "F128"), ("F139.v2", "F139")] {
            let fixture = try loadFixture(fixtureName)
            let pending = try XCTUnwrap(fixture.cases.first)
            let originalOwner = try XCTUnwrap(pending.input.item.ownerUserId)
            let stripped = ApprovalHubItem(
                proposalId: pending.input.item.proposalId,
                sourceFeatureId: pending.input.item.sourceFeatureId,
                ownerUserId: nil,
                requesterCatId: pending.input.item.requesterCatId,
                createdAt: pending.input.item.createdAt,
                expiresAt: pending.input.item.expiresAt,
                inlineApprovable: pending.input.item.inlineApprovable,
                decisionMode: pending.input.item.decisionMode,
                summary: pending.input.item.summary,
                detail: pending.input.item.detail,
                navigation: pending.input.item.navigation,
                resolution: pending.input.item.resolution,
                materialization: pending.input.item.materialization,
                round: pending.input.item.round
            )
            let manifest = [ApprovalProducerManifestEntry(id: producerId, cardContractVersion: 2)]

            // Without owner rebinding, strict identity verification fails closed to read-only.
            let unboundInput = ApprovalCardContractInput(
                name: stripped.proposalId,
                item: stripped,
                original: pending.input.original,
                ui: pending.input.ui,
                draft: pending.input.draft
            )
            let unbound = ApprovalCardContract.deriveForApp(input: unboundInput, manifest: manifest)
            XCTAssertEqual(unbound.mode, "read-only", "\(producerId) without owner must stay read-only")
            XCTAssertTrue(unbound.actions.allSatisfy { !$0.enabled })

            // Rebinding trusted snapshot owner restores native mode + approve/reject.
            let reboundInput = ApprovalCardContractInput(
                name: stripped.proposalId,
                item: stripped.withBoundOwner(originalOwner),
                original: pending.input.original,
                ui: pending.input.ui,
                draft: pending.input.draft
            )
            let rebound = ApprovalCardContract.deriveForApp(input: reboundInput, manifest: manifest)
            XCTAssertEqual(rebound.mode, "native", "\(producerId) rebound to snapshot owner must be native")
            XCTAssertEqual(rebound.actions.filter(\.enabled).map(\.id), ["approve", "reject"])

            // Rebinding a WRONG owner must STILL fail closed to read-only.
            let wrongOwnerInput = ApprovalCardContractInput(
                name: stripped.proposalId,
                item: stripped.withBoundOwner("wrong-owner"),
                original: pending.input.original,
                ui: pending.input.ui,
                draft: pending.input.draft
            )
            let wrong = ApprovalCardContract.deriveForApp(input: wrongOwnerInput, manifest: manifest)
            XCTAssertEqual(wrong.mode, "read-only", "\(producerId) with mismatched owner must stay read-only")
            XCTAssertTrue(wrong.actions.allSatisfy { !$0.enabled })

            // Existing non-nil mismatched owner is NEVER overwritten by `withBoundOwner`.
            let explicitMismatch = ApprovalHubItem(
                proposalId: pending.input.item.proposalId,
                sourceFeatureId: pending.input.item.sourceFeatureId,
                ownerUserId: "other-owner",
                requesterCatId: pending.input.item.requesterCatId,
                createdAt: pending.input.item.createdAt,
                expiresAt: pending.input.item.expiresAt,
                inlineApprovable: pending.input.item.inlineApprovable,
                decisionMode: pending.input.item.decisionMode,
                summary: pending.input.item.summary,
                detail: pending.input.item.detail,
                navigation: pending.input.item.navigation,
                resolution: pending.input.item.resolution,
                materialization: pending.input.item.materialization,
                round: pending.input.item.round
            )
            XCTAssertEqual(explicitMismatch.withBoundOwner(originalOwner).ownerUserId, "other-owner")
        }
    }

    func testRoundEligibilityOmitsUnverifiedCardsAndBindsRequestsByProposalId() throws {
        let f128 = try loadFixture("F128.v2")
        let roundInput = try XCTUnwrap(f128.rounds.first).input
        XCTAssertGreaterThanOrEqual(roundInput.items.count, 2)
        let firstItem = roundInput.items[0]
        let secondItem = roundInput.items[1]
        let firstProposalId = try XCTUnwrap(firstItem.decision?.approval?.proposalId)
        let secondProposalId = try XCTUnwrap(secondItem.decision?.approval?.proposalId)

        // Only first card verified: Approve omits second card and binds explicitly by proposalId;
        // whole-round revision is disabled because fewer than 2 cards are verified.
        let withInstruction = ApprovalRoundContractInput(
            name: roundInput.name,
            items: roundInput.items,
            instruction: "please revise both",
            decidedIds: [],
            writingIds: [],
            ownerUserId: roundInput.ownerUserId,
            drafts: roundInput.drafts,
            localAsk: nil
        )
        let partial = ApprovalCardContract.deriveRound(
            withInstruction,
            eligibleApproveItemIds: [firstItem.id],
            eligibleRevisionItemIds: [firstItem.id]
        )
        XCTAssertNil(partial.revision, "Whole-round revision must not run when an unverified card leaves <2 verified cards")
        XCTAssertNil(partial.approve, "Approve is hidden while instruction text is typed")

        let partialApproveOnly = ApprovalCardContract.deriveRound(
            roundInput,
            eligibleApproveItemIds: [firstItem.id],
            eligibleRevisionItemIds: [firstItem.id]
        )
        let plan = try XCTUnwrap(partialApproveOnly.approve)
        XCTAssertEqual(plan.boundRequests.map(\.proposalId), [firstProposalId])
        XCTAssertEqual(plan.boundRequests.map(\.itemId), [firstItem.id])
        XCTAssertFalse(plan.boundRequests.contains(where: { $0.proposalId == secondProposalId }))
        XCTAssertEqual(plan.copyKey, "mailboxV2RoundCopy.approveRest")
        XCTAssertEqual(plan.parameters, [1])

        // Empty eligibility (e.g. manifest unavailable / version mismatch): neither approve nor revision is offered.
        let offline = ApprovalCardContract.deriveRound(
            withInstruction,
            eligibleApproveItemIds: [],
            eligibleRevisionItemIds: []
        )
        XCTAssertNil(offline.approve)
        XCTAssertNil(offline.revision)
    }

    func testNonApprovalFullSummaryWorkDetailAndCatEffortOptions() throws {
        let json = """
        {
          "decisionRef": "f309.content_review:rev-1",
          "kind": "judgment",
          "summary": "A complete work review needs a decision on the new revision before this evening, including the final line. END MARKER",
          "linkedNeedsMe": [
            {
              "receipt": {
                "eligible": true,
                "kind": "judgment",
                "producer": { "producerId": "f309.content_review", "subjectRef": "rev-1" },
                "recommendation": "Approve after checking bilingual screenshots."
              },
              "ownerRead": {
                "work": { "title": "Mobile To-do walkthrough", "ownerCatId": "gemini-neon" },
                "brief": { "outcome": { "state": "known", "value": "Full desktop parity" } },
                "preparedArtifact": {
                  "artifactRef": "a", "artifactRevision": "1",
                  "completenessRef": "c", "previewRef": "p", "openInWorkspaceRef": "w"
                }
              }
            }
          ]
        }
        """
        let decision = try JSONDecoder().decode(UnifiedAttentionDecision.self, from: Data(json.utf8))
        XCTAssertTrue(decision.fullSummary?.hasSuffix("END MARKER") == true)
        let work = decision.workDetail
        XCTAssertEqual(work.workTitle, "Mobile To-do walkthrough")
        XCTAssertEqual(work.recommendation, "Approve after checking bilingual screenshots.")
        XCTAssertEqual(work.goal, "Full desktop parity")
        XCTAssertTrue(work.hasPreparedWork)

        let catsJSON = """
        [
          {"id":"opus55","clientId":"anthropic","defaultModel":"claude-opus-5-5","cli":{"effort":"max"}},
          {"id":"codex63-astra","clientId":"openai","defaultModel":"gpt-6.3-astra","cli":{"effort":"medium"}},
          {"id":"gemini-neon","clientId":"google","defaultModel":"gemini-4-neon-xhigh"},
          {"id":"codex61-sol","clientId":"openai","defaultModel":"gpt-6.1-sol"},
          {"id":"codex62-sol","clientId":"openai","defaultModel":"gpt-6.2-sol"},
          {"id":"codex6-luna","clientId":"openai","defaultModel":"gpt-6-luna"},
          {"id":"codex6-sol","clientId":"openai","defaultModel":"gpt-6-sol"},
          {"id":"haiku55","clientId":"anthropic","defaultModel":"claude-haiku-5-5"},
          {"id":"opus46","clientId":"anthropic","defaultModel":"claude-opus-4-6"},
          {"id":"haiku45","clientId":"anthropic","defaultModel":"claude-haiku-4-5"},
          {"id":"gemini-carbon","clientId":"google","defaultModel":"Gemini 4 Carbon (High)"},
          {"id":"gemini-helium","clientId":"google","defaultModel":"gemini-helium-xhigh"},
          {"id":"kimi-k3","clientId":"kimi","defaultModel":"kimi-code/k3-pro"},
          {"id":"kimi-k2","clientId":"kimi","defaultModel":"kimi-for-coding"},
          {"id":"deepseek","clientId":"deepseek","defaultModel":"deepseek-flash"}
        ]
        """
        let cats = try JSONDecoder().decode([HostCatMetadata].self, from: Data(catsJSON.utf8))
        // Matches packages/shared/src/cli-effort.ts exact model ladders.
        XCTAssertEqual(cats[0].effortOptions?.options, ["low", "medium", "high", "xhigh", "max"])
        XCTAssertEqual(cats[0].effortOptions?.inherited, "max")
        XCTAssertEqual(cats[1].effortOptions?.options, ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"])
        XCTAssertEqual(cats[1].effortOptions?.inherited, "medium")
        XCTAssertEqual(cats[2].effortOptions?.options, ["low", "medium", "high", "xhigh"])
        XCTAssertEqual(cats[2].effortOptions?.inherited, "xhigh")
        XCTAssertEqual(cats[3].effortOptions?.options, ["low", "medium", "high", "xhigh"])
        XCTAssertEqual(cats[4].effortOptions?.options, ["low", "medium", "high", "xhigh"])
        XCTAssertEqual(cats[5].effortOptions?.options, ["low", "medium", "high", "xhigh", "max"])
        XCTAssertEqual(cats[6].effortOptions?.options, ["low", "medium", "high", "xhigh", "max", "ultra"])
        XCTAssertEqual(cats[7].effortOptions?.options, ["low", "medium", "high", "xhigh", "max"])
        XCTAssertEqual(cats[8].effortOptions?.options, ["low", "medium", "high", "max"])
        XCTAssertEqual(cats[9].effortOptions?.options, ["low", "medium", "high", "max"])
        XCTAssertEqual(cats[10].effortOptions?.options, ["low", "medium", "high"])
        XCTAssertEqual(cats[10].effortOptions?.inherited, "high")
        XCTAssertNil(cats[11].effortOptions)
        XCTAssertEqual(cats[12].effortOptions?.options, ["low", "high", "max"])
        XCTAssertNil(cats[13].effortOptions)
        XCTAssertNil(cats[14].effortOptions)
    }
}
