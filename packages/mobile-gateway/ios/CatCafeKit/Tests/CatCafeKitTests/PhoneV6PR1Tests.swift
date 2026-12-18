import Foundation
import XCTest
@testable import CatCafeKit

final class PhoneV6PR1Tests: XCTestCase {
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()

    func testHomeFixtureDecodesGeneralAndV6PinnedFirstSorting() throws {
        var home = try decoder.decode(HomeResponse.self, from: Fixtures.data("home.json"))
        XCTAssertEqual(home.generalConversationId, "thread_demo_main")
        XCTAssertEqual(home.generalConversation?.isGeneral, true)

        // Ensure pinned rows always come first, sorted by lastActiveAt desc, and unpinned visible rows by lastActiveAt desc.
        let pinned = home.v6PinnedRows
        let unpinned = home.v6UnpinnedRows
        XCTAssertFalse(pinned.isEmpty)
        XCTAssertTrue(pinned.allSatisfy(\.homePinned))
        XCTAssertTrue(unpinned.allSatisfy { !$0.homePinned && !$0.folded })
        for i in 1..<pinned.count {
            XCTAssertGreaterThanOrEqual(pinned[i - 1].lastActiveAt, pinned[i].lastActiveAt)
        }
        for i in 1..<unpinned.count {
            XCTAssertGreaterThanOrEqual(unpinned[i - 1].lastActiveAt, unpinned[i].lastActiveAt)
        }

        // Switching general updates generalConversationId and isGeneral flags cleanly.
        home.setGeneral("thread_demo_learning")
        XCTAssertEqual(home.generalConversationId, "thread_demo_learning")
        XCTAssertEqual(home.generalConversation?.id, "thread_demo_learning")
        XCTAssertEqual(home.stars.first(where: { $0.id == "thread_demo_main" })?.conversation.isGeneral, false)
        XCTAssertEqual(home.stars.first(where: { $0.id == "thread_demo_learning" })?.conversation.isGeneral, true)
    }

    func testHomeLedgerGeneralSwitchOptimisticAndSettled() throws {
        var home = try decoder.decode(HomeResponse.self, from: Fixtures.data("home.json"))
        home.run = 1
        home.version = 10
        var ledger = HomeLedger(server: home)

        let action = ledger.beginGeneral("thread_demo_learning")
        XCTAssertEqual(ledger.shown?.generalConversationId, "thread_demo_learning")
        // Still in-flight -> settled keeps server's general until write succeeds.
        XCTAssertEqual(ledger.settled?.generalConversationId, "thread_demo_main")

        ledger.generalSucceeded(action: action, run: 1, version: 12)
        XCTAssertEqual(ledger.settled?.generalConversationId, "thread_demo_learning")

        // Stale home (version 11 <= 12) does not revert the settled switch.
        var staleHome = home
        staleHome.version = 11
        ledger.receive(staleHome)
        XCTAssertEqual(ledger.shown?.generalConversationId, "thread_demo_learning")

        // Newer home built after write (version 13 > 12) confirms and takes over.
        var freshHome = home
        freshHome.version = 13
        freshHome.setGeneral("thread_demo_lead_inference")
        ledger.receive(freshHome)
        XCTAssertEqual(ledger.shown?.generalConversationId, "thread_demo_lead_inference")
    }

    func testDraftSyncPersistsQuoteWithoutTextAndDecodesLegacyPendingDraft() throws {
        // Legacy PendingDraft JSON (without "quote") decodes cleanly with quote == nil.
        let legacyJSON = #"{"text":"旧草稿","revision":2,"savedText":""}"#.data(using: .utf8)!
        let legacy = try decoder.decode(PendingDraft.self, from: legacyJSON)
        XCTAssertEqual(legacy.text, "旧草稿")
        XCTAssertNil(legacy.quote)

        // Quote alone (empty text) still produces a pendingBuffer so quote survives restart.
        var sync = DraftSync()
        sync.hostLoaded(Draft(text: "", revision: 3))
        XCTAssertNil(sync.pendingBuffer)

        let quote = DraftQuote(messageId: "msg_1", text: "选中这一段", authorName: "宪宪", senderCatId: "opus55")
        sync.setQuote(quote)
        XCTAssertFalse(sync.isPending, "quote alone does not trigger host text draft save")
        XCTAssertNil(sync.beginSave())
        XCTAssertEqual(sync.pendingBuffer?.quote, quote)

        let encoded = try encoder.encode(sync.pendingBuffer)
        let decoded = try decoder.decode(PendingDraft.self, from: encoded)
        var restored = DraftSync()
        restored.restore(decoded)
        XCTAssertEqual(restored.quote, quote)

        // Loading unchanged host draft preserves the local quote.
        restored.hostLoaded(Draft(text: "", revision: 3))
        XCTAssertEqual(restored.quote, quote)

        // Sending clears text and quote.
        _ = restored.sent()
        XCTAssertNil(restored.quote)
        XCTAssertNil(restored.pendingBuffer)
    }

    func testMessageBlockFilesAndSendMessageWireEncoding() throws {
        let blockJSON = #"{"kind":"files","items":[{"name":"notes.txt","mimeType":"text/plain","size":42}]}"#.data(using: .utf8)!
        let block = try decoder.decode(MessageBlock.self, from: blockJSON)
        XCTAssertEqual(block, .files(.init(items: [.init(name: "notes.txt", mimeType: "text/plain", size: 42)])))

        let req = SendMessageRequest(
            clientId: "11111111-1111-4111-8111-111111111111",
            text: "",
            files: [OutgoingFile(name: "plan.md", type: "text/markdown", data: Data("hello".utf8))],
            quote: OutgoingQuote(messageId: "msg_demo_0203", text: "目标是单卡 18 ms 以内", senderCatId: "opus55")
        )
        let wire = try encoder.encode(req)
        let decoded = try decoder.decode(SendMessageRequest.self, from: wire)
        XCTAssertEqual(decoded.quote?.messageId, "msg_demo_0203")
        XCTAssertEqual(decoded.files?.first?.name, "plan.md")
    }

    func testMentionPickerTriggerDetectionOrderingPinyinAndApply() {
        // Trigger detection rules.
        XCTAssertEqual(MentionPicker.detectTrigger(in: "@")?.query, "")
        XCTAssertEqual(MentionPicker.detectTrigger(in: "你好 @xx")?.query, "xx")
        XCTAssertNil(MentionPicker.detectTrigger(in: "user@example.com"))
        XCTAssertNil(MentionPicker.detectTrigger(in: "@opus55 "))
        XCTAssertNil(MentionPicker.detectTrigger(in: "@1234567890123")) // > 12 chars

        let cats: [MentionCat] = [
            MentionCat(id: "opus55", name: "宪宪", nickname: "宪宪", displayName: "布偶猫 Opus 5.5",
                       handle: "@opus55", handles: ["@opus55"], model: "Opus 5.5",
                       breedId: "ragdoll", breedName: "布偶猫", avatarUrl: "/v1/avatars/opus55", isLead: true),
            MentionCat(id: "gemini-neon", name: "奶盖", nickname: "奶盖·烁烁", displayName: "暹罗猫 Neon",
                       handle: "@gemini-neon", handles: ["@gemini-neon", "@neon"], model: "Gemini 4 Neon",
                       breedId: "siamese", breedName: "暹罗猫", avatarUrl: "/v1/avatars/gemini-neon"),
            MentionCat(id: "gemini-carbon", name: "碳碳", nickname: "碳碳·烁烁", displayName: "暹罗猫 Carbon",
                       handle: "@gemini-carbon", handles: ["@gemini-carbon"], model: "Gemini 4 Carbon",
                       breedId: "siamese", breedName: "暹罗猫", avatarUrl: "/v1/avatars/gemini-carbon"),
        ]

        // Empty query puts in-thread cats first (most recent first), then remaining desktop catalog order, then groups.
        let empty = MentionPicker.options(cats: cats, inThreadCatIds: ["gemini-carbon", "opus55"], query: "", includeThreadGroup: true)
        XCTAssertEqual(empty.prefix(3).map(\.handle), ["@gemini-carbon", "@opus55", "@gemini-neon"])
        XCTAssertTrue(empty.contains(where: { $0.handle == "@thread" }))
        XCTAssertTrue(empty.contains(where: { $0.handle == "@all" }))
        XCTAssertTrue(empty.contains(where: { $0.handle == "@siamese" })) // 2 siamese cats
        XCTAssertFalse(empty.contains(where: { $0.handle == "@ragdoll" })) // only 1 ragdoll cat

        // New conversation hides @thread.
        let newConv = MentionPicker.options(cats: cats, inThreadCatIds: [], query: "", includeThreadGroup: false)
        XCTAssertFalse(newConv.contains(where: { $0.handle == "@thread" }))
        XCTAssertEqual(newConv.prefix(3).map(\.handle), ["@opus55", "@gemini-neon", "@gemini-carbon"])

        // Pinyin initials & full match.
        let byInitials = MentionPicker.options(cats: cats, inThreadCatIds: [], query: "ng")
        XCTAssertEqual(byInitials.first?.handle, "@gemini-neon")
        let byFullPinyin = MentionPicker.options(cats: cats, inThreadCatIds: [], query: "xianxian")
        XCTAssertEqual(byFullPinyin.first?.handle, "@opus55")

        // Apply replaces `@ng` cleanly with trailing space.
        let trigger = MentionPicker.detectTrigger(in: "请 @ng 看一下", cursorUTF16: 5)!
        let applied = MentionPicker.apply(byInitials.first!, to: "请 @ng 看一下", trigger: trigger)
        XCTAssertEqual(applied.text, "请 @gemini-neon 看一下")
    }
}
