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
        // Breed group matches AgentRouter (`@全体{displayName}` / `@all-{breedId}`), NOT `@<breedId>`.
        XCTAssertTrue(empty.contains(where: { $0.handle == "@全体暹罗猫" })) // 2 siamese cats
        XCTAssertFalse(empty.contains(where: { $0.handle == "@siamese" }))
        XCTAssertFalse(empty.contains(where: { $0.handle == "@全体布偶猫" })) // only 1 ragdoll cat

        // Searching by `@all-siamese`, `siamese`, or Chinese `全体暹罗` finds the breed group and inserts `@全体暹罗猫 `.
        let byAsciiBreed = MentionPicker.options(cats: cats, inThreadCatIds: [], query: "all-siamese")
        XCTAssertEqual(byAsciiBreed.first?.handle, "@全体暹罗猫")
        let breedTrigger = MentionPicker.detectTrigger(in: "@all-siamese")!
        let breedApplied = MentionPicker.apply(byAsciiBreed.first!, to: "@all-siamese", trigger: breedTrigger)
        XCTAssertEqual(breedApplied.text, "@全体暹罗猫 ")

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

    func testUnsentCopiesPersistsFilesAcrossGiveBackWriteFailureAndRelaunch() throws {
        struct StubOutbox: Codable, Equatable, Sendable {
            var id: String
            var files: [OutgoingFile]
        }

        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("catcafe-files-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer {
            try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: dir.path)
            try? FileManager.default.removeItem(at: dir)
        }

        let report = OutgoingFile(name: "report.txt", type: "text/plain", data: Data("quarterly numbers".utf8))
        let disk = DiskStore(directory: dir)
        var copies = UnsentCopies<StubOutbox>(disk: disk, conversationId: "thread_files")

        // 1. Outbox holds a message with report.txt; simulate 409 bounce-back while folder is read-only.
        let msg = StubOutbox(id: "m1", files: [report])
        XCTAssertTrue(copies.add(toOutbox: [msg]))
        try FileManager.default.setAttributes([.posixPermissions: 0o555], ofItemAtPath: dir.path)

        XCTAssertFalse(copies.saveFiles([report]))
        XCTAssertFalse(copies.composerSaved, "composerSaved must be false when files failed to persist")
        let droppedFromOutbox = copies.gaveBack(msg, outbox: [])
        XCTAssertFalse(droppedFromOutbox, "outbox must keep message until files reach disk")
        XCTAssertEqual(copies.savedOutbox, [msg], "disk outbox still holds the bounced message while files are unsaved")

        // 2. Restore writable -> retry persists composer files AND clears held outbox entry.
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: dir.path)
        XCTAssertTrue(copies.retry())
        XCTAssertTrue(copies.composerSaved)
        XCTAssertTrue(copies.allSaved)
        XCTAssertTrue(copies.savedOutbox.isEmpty)
        XCTAssertEqual(copies.savedFiles, [report])

        // 3. Relaunch in same pairing folder restores report.txt cleanly; LocalKeys recognizes files as unsent.
        let reopened = UnsentCopies<StubOutbox>(disk: disk, conversationId: "thread_files")
        XCTAssertEqual(reopened.screenFiles, [report])
        XCTAssertTrue(LocalKeys.isUnsent(fileName: LocalKeys.files("thread_files")))
        XCTAssertEqual(LocalKeys.Unsent(fileName: LocalKeys.files("thread_files")), .files(conversationId: "thread_files"))
    }

    func testNewConversationCopiesPersistsOfflineDraftFreezesInFlightAndRecoversAfterExit() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("catcafe-newconv-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let disk = DiskStore(directory: dir)
        let img = OutgoingImage(type: "image/jpeg", data: Data([0xFF, 0xD8, 0xFF, 0x00]))
        let file = OutgoingFile(name: "spec.md", type: "text/markdown", data: Data("# hi".utf8))

        // 1. Offline edit persists text, attachments, and survives relaunch.
        var c1 = NewConversationCopies(disk: disk)
        XCTAssertTrue(c1.save(NewConversationDraft(text: "第一句", pictures: [img], files: [file])))
        XCTAssertTrue(LocalKeys.isUnsent(fileName: LocalKeys.newConversationDraft))
        XCTAssertEqual(LocalKeys.Unsent(fileName: LocalKeys.newConversationDraft), .newConversationDraft)

        var c2 = NewConversationCopies(disk: disk)
        XCTAssertEqual(c2.screen.text, "第一句")
        XCTAssertEqual(c2.screen.pictures, [img])
        XCTAssertEqual(c2.screen.files, [file])

        // 2. Clicking send freezes batch 1 + createClientId; typing second sentence during await is kept separately.
        let frozen = try XCTUnwrap(c2.freezeForSend(preferredCats: ["gemini-neon"], expectTo: ["gemini-neon"]))
        XCTAssertEqual(frozen.text, "第一句")
        XCTAssertEqual(frozen.pictures, [img])
        XCTAssertEqual(frozen.files, [file])
        XCTAssertEqual(c2.screen.text, "")
        XCTAssertTrue(c2.screen.pictures.isEmpty)
        XCTAssertTrue(c2.screen.files.isEmpty)

        var duringFlight = c2.screen
        duringFlight.text = "第二句继续写"
        XCTAssertTrue(c2.save(duringFlight))

        // 3. If app exits mid-create, relaunch folds frozen + follow-up back without losing either and keeps createClientId.
        let recovered = NewConversationCopies(disk: disk)
        XCTAssertEqual(recovered.screen.createClientId, frozen.createClientId)
        XCTAssertEqual(recovered.screen.text, "第一句\n\n第二句继续写")
        XCTAssertEqual(recovered.screen.pictures, [img])
        XCTAssertEqual(recovered.screen.files, [file])

        // 4. Normal success hands follow-up draft to the created thread and clears disk.
        var c3 = NewConversationCopies(disk: disk)
        XCTAssertTrue(c3.save(NewConversationDraft(text: "第一句", pictures: [img])))
        let frozen3 = try XCTUnwrap(c3.freezeForSend(preferredCats: ["opus55"], expectTo: ["opus55"]))
        var followUpDraft = c3.screen
        followUpDraft.text = "补充说明"
        XCTAssertTrue(c3.save(followUpDraft))
        let handed = c3.consumeAfterCreate()
        XCTAssertEqual(frozen3.text, "第一句")
        XCTAssertEqual(handed.text, "补充说明")
        XCTAssertTrue(c3.screen.isEmpty)
        XCTAssertTrue(NewConversationCopies(disk: disk).screen.isEmpty)

        // 5. Failed creation restores frozen ahead of follow-up and keeps createClientId for idempotent retry.
        var c4 = NewConversationCopies(disk: disk)
        XCTAssertTrue(c4.save(NewConversationDraft(text: "初始句", files: [file])))
        let frozen4 = try XCTUnwrap(c4.freezeForSend(preferredCats: [], expectTo: nil))
        var editedWhileWaiting = c4.screen
        editedWhileWaiting.text = "追写一句"
        XCTAssertTrue(c4.save(editedWhileWaiting))
        XCTAssertTrue(c4.restoreFailedSend(frozen4))
        XCTAssertEqual(c4.screen.createClientId, frozen4.createClientId)
        XCTAssertEqual(c4.screen.text, "初始句\n\n追写一句")
        XCTAssertEqual(c4.screen.files, [file])
    }

    func testSendLimitsAlignWithGatewayProtocolAndUTF16QuoteTruncation() {
        XCTAssertEqual(SendLimits.maxImages, 4)
        XCTAssertEqual(SendLimits.maxFiles, 4)
        XCTAssertEqual(SendLimits.maxTotalAttachments, 5)
        XCTAssertEqual(SendLimits.maxAttachmentBytes, 10 * 1024 * 1024)
        XCTAssertEqual(SendLimits.maxRequestBodyBytes, 60 * 1024 * 1024)
        XCTAssertEqual(SendLimits.maxQuoteUTF16Units, 20_000)

        // 5 x 10 MiB raw exceeds 60 MiB once base64-encoded (~66.7 MiB); 4 x 10 MiB fits (~53.3 MiB).
        let tenMiB = 10 * 1024 * 1024
        XCTAssertTrue(SendLimits.exceedsRequestBodyLimit(text: "hi", imageByteCounts: [tenMiB, tenMiB, tenMiB], fileByteCounts: [tenMiB, tenMiB]))
        XCTAssertFalse(SendLimits.exceedsRequestBodyLimit(text: "hi", imageByteCounts: [tenMiB, tenMiB], fileByteCounts: [tenMiB, tenMiB]))

        // Emoji 📌 is 1 Swift Character but 2 UTF-16 code units: 20,000 Swift chars = 40,000 UTF-16 units!
        let heavyEmoji = String(repeating: "📌", count: 10_500) + "尾"
        XCTAssertEqual(heavyEmoji.count, 10_501)
        XCTAssertEqual(heavyEmoji.utf16.count, 21_001)
        let truncated = SendLimits.truncateQuoteUTF16(heavyEmoji)
        XCTAssertLessThanOrEqual(truncated.utf16.count, SendLimits.maxQuoteUTF16Units)
        XCTAssertEqual(truncated.utf16.count, 20_000)
        XCTAssertEqual(truncated.count, 10_000)

        // DraftQuote automatically enforces UTF-16 truncation on init.
        let dq = DraftQuote(messageId: "m1", text: String(repeating: "a", count: 18_461) + String(repeating: "📌", count: 1_539))
        XCTAssertLessThanOrEqual(dq.text.utf16.count, SendLimits.maxQuoteUTF16Units)
    }
}
