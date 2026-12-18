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
        c1.claimEditor(sessionId: "s1")
        XCTAssertTrue(c1.saveEditor(sessionId: "s1", text: "第一句", pictures: [img], files: [file]))
        XCTAssertTrue(LocalKeys.isUnsent(fileName: LocalKeys.newConversationDraft))
        XCTAssertEqual(LocalKeys.Unsent(fileName: LocalKeys.newConversationDraft), .newConversationDraft)

        var c2 = NewConversationCopies(disk: disk)
        c2.claimEditor(sessionId: "s2")
        XCTAssertEqual(c2.editorContent(for: "s2").text, "第一句")
        XCTAssertEqual(c2.editorContent(for: "s2").pictures, [img])
        XCTAssertEqual(c2.editorContent(for: "s2").files, [file])

        // 2. Clicking send freezes batch 1 + createClientId; typing second sentence on same session stays bound to it.
        let frozen = try XCTUnwrap(c2.beginCreation(editorSessionId: "s2", preferredCats: ["gemini-neon"], expectTo: ["gemini-neon"]))
        XCTAssertEqual(frozen.text, "第一句")
        XCTAssertEqual(frozen.pictures, [img])
        XCTAssertEqual(frozen.files, [file])
        XCTAssertTrue(c2.hasActiveCreation(for: "s2"))
        XCTAssertEqual(c2.editorContent(for: "s2").text, "")
        XCTAssertNil(c2.screen.createClientId)
        XCTAssertTrue(c2.saveEditor(sessionId: "s2", text: "第二句继续写", pictures: [], files: []))
        XCTAssertEqual(c2.editorContent(for: "s2").text, "第二句继续写")

        // 3. If app exits mid-create (before any outbox write), relaunch folds frozen + follow-up back and keeps createClientId.
        let recovered = NewConversationCopies(disk: disk)
        XCTAssertEqual(recovered.screen.createClientId, frozen.createClientId)
        XCTAssertEqual(recovered.screen.text, "第一句\n\n第二句继续写")
        XCTAssertEqual(recovered.screen.pictures, [img])
        XCTAssertEqual(recovered.screen.files, [file])

        // 4. Normal success hands follow-up to the created thread and clears disk only on finishCreation.
        var c3 = NewConversationCopies(disk: disk)
        c3.claimEditor(sessionId: "s3")
        XCTAssertTrue(c3.save(NewConversationDraft(text: "第一句", pictures: [img])))
        let frozen3 = try XCTUnwrap(c3.beginCreation(editorSessionId: "s3", preferredCats: ["opus55"], expectTo: ["opus55"]))
        XCTAssertTrue(c3.saveEditor(sessionId: "s3", text: "补充说明", pictures: [], files: []))
        let checkpoint = try XCTUnwrap(c3.markFirstMessageEnqueued(requestId: frozen3.requestId, conversationId: "thread_new_3"))
        XCTAssertEqual(checkpoint.text, "第一句")
        XCTAssertEqual(checkpoint.followUp.text, "补充说明")
        XCTAssertTrue(c3.finishCreation(requestId: frozen3.requestId))
        XCTAssertTrue(c3.screen.isEmpty)
        XCTAssertTrue(NewConversationCopies(disk: disk).screen.isEmpty)

        // 5. Failed creation restores frozen ahead of follow-up and keeps createClientId for idempotent retry.
        var c4 = NewConversationCopies(disk: disk)
        c4.claimEditor(sessionId: "s4")
        XCTAssertTrue(c4.saveEditor(sessionId: "s4", text: "初始句", pictures: [], files: [file]))
        let frozen4 = try XCTUnwrap(c4.beginCreation(editorSessionId: "s4", preferredCats: [], expectTo: nil))
        XCTAssertTrue(c4.saveEditor(sessionId: "s4", text: "追写一句", pictures: [], files: []))
        XCTAssertTrue(c4.restoreFailedCreation(requestId: frozen4.requestId))
        XCTAssertEqual(c4.screen.createClientId, frozen4.createClientId)
        XCTAssertEqual(c4.screen.text, "初始句\n\n追写一句")
        XCTAssertEqual(c4.screen.files, [file])
    }

    /// R3 P0 + P1 regression:
    /// - Delayed media callback / stale write from departed View A must NEVER overwrite View B's draft; delayed photo
    ///   is parked in an isolated recoverable SavedDraft (and cross-pairing picks stay in the origin pairing folder).
    /// - Background failure of A after B opened must NOT merge A into B; B's actual send contains ONLY B.
    /// - Two concurrent creations interrupted on restart recover as two separate SavedDrafts with independent IDs
    ///   and recipient intents, never concatenated into one message.
    func testNewConversationMultiSessionIsolationAndConcurrentCreations() throws {
        let alphaFile = OutgoingFile(name: "alpha.txt", type: "text/plain", data: Data("a".utf8))
        let betaFile = OutgoingFile(name: "beta.txt", type: "text/plain", data: Data("b".utf8))
        let delayedPic = OutgoingImage(type: "image/jpeg", data: Data([0xFF, 0xD8, 0xFF, 0xE0]))

        // Case 1 (R3 P0): Delayed picture callback & stale save from departed View A must NOT overwrite View B.
        do {
            let dir = FileManager.default.temporaryDirectory.appendingPathComponent("catcafe-delayed-pic-\(UUID().uuidString)")
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: dir) }

            var copies = NewConversationCopies(disk: DiskStore(directory: dir))
            copies.claimEditor(sessionId: "viewA")
            XCTAssertTrue(copies.saveEditor(sessionId: "viewA", text: "@opus alpha", pictures: [], files: [alphaFile]))
            copies.detachEditor(sessionId: "viewA")

            copies.claimEditor(sessionId: "viewB")
            XCTAssertTrue(copies.saveEditor(sessionId: "viewB", text: "@gemini beta", pictures: [], files: [betaFile]))

            // Stale View A saveEditor AND delayed View A onPick arrive after View B took over.
            _ = copies.saveEditor(sessionId: "viewA", text: "@opus alpha", pictures: [delayedPic], files: [alphaFile])
            let landedInA = copies.attachPicture(delayedPic, fromSession: "viewA")
            XCTAssertFalse(landedInA)

            // View B's draft is 100% untouched; delayed picture is preserved on disk in an isolated SavedDraft.
            let bContent = copies.editorContent(for: "viewB")
            XCTAssertEqual(bContent.text, "@gemini beta")
            XCTAssertEqual(bContent.files, [betaFile])
            XCTAssertTrue(bContent.pictures.isEmpty)
            XCTAssertEqual(copies.savedDrafts.count, 1)
            XCTAssertEqual(copies.savedDrafts[0].pictures, [delayedPic])
            XCTAssertEqual(copies.savedDrafts[0].originSessionId, "viewA")

            // Reloading from disk preserves both B and the parked delayed picture cleanly.
            let reloaded = NewConversationCopies(disk: DiskStore(directory: dir))
            XCTAssertEqual(reloaded.screen.text, "@gemini beta")
            XCTAssertEqual(reloaded.screen.files, [betaFile])
            XCTAssertEqual(reloaded.savedDrafts.first?.pictures, [delayedPic])
        }

        // Case 2: Reopen & type B, late success of A leaves B intact; reopen & send B gives distinct IDs,
        // and mid-flight restart recovers A and B as TWO separate SavedDrafts (never concatenated!).
        do {
            let dir = FileManager.default.temporaryDirectory.appendingPathComponent("catcafe-multisession-\(UUID().uuidString)")
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: dir) }

            let disk = DiskStore(directory: dir)
            var copies = NewConversationCopies(disk: disk)

            copies.claimEditor(sessionId: "view1")
            XCTAssertTrue(copies.saveEditor(sessionId: "view1", text: "@opus alpha", pictures: [], files: [alphaFile]))
            let reqA = try XCTUnwrap(copies.beginCreation(editorSessionId: "view1", preferredCats: ["opus55"], expectTo: ["opus55"]))
            XCTAssertTrue(copies.hasActiveCreation(for: "view1"))
            XCTAssertNil(copies.beginCreation(editorSessionId: "view1", preferredCats: ["opus55"], expectTo: nil))

            copies.detachEditor(sessionId: "view1")
            copies.claimEditor(sessionId: "view2")
            XCTAssertEqual(copies.editorContent(for: "view2").text, "")
            XCTAssertTrue(copies.saveEditor(sessionId: "view2", text: "@gemini beta", pictures: [], files: [betaFile]))

            // Late success of A must NOT steal B.
            let doneA = try XCTUnwrap(copies.markFirstMessageEnqueued(requestId: reqA.requestId, conversationId: "thread_A"))
            XCTAssertTrue(doneA.followUp.isEmpty)
            XCTAssertTrue(copies.finishCreation(requestId: reqA.requestId))
            XCTAssertEqual(copies.editorContent(for: "view2").text, "@gemini beta")
            XCTAssertEqual(copies.editorContent(for: "view2").files, [betaFile])

            // Two concurrent creations in flight (B and C) get distinct createClientIds & firstMessageClientIds.
            let reqB = try XCTUnwrap(copies.beginCreation(editorSessionId: "view2", preferredCats: ["opus55"], expectTo: ["opus55"]))
            copies.detachEditor(sessionId: "view2")
            copies.claimEditor(sessionId: "view3")
            XCTAssertTrue(copies.saveEditor(sessionId: "view3", text: "@gemini gamma", pictures: [], files: [alphaFile]))
            let reqC = try XCTUnwrap(copies.beginCreation(editorSessionId: "view3", preferredCats: ["gemini-neon"], expectTo: ["gemini-neon"]))
            XCTAssertNotEqual(reqB.createClientId, reqC.createClientId)
            XCTAssertNotEqual(reqB.firstMessageClientId, reqC.firstMessageClientId)

            // Mid-flight restart must NOT merge B and C into one draft; each becomes its own SavedDraft!
            let reloaded = NewConversationCopies(disk: DiskStore(directory: dir))
            XCTAssertEqual(reloaded.screen.text, "", "unrelated in-flight creations must never concatenate into active composer")
            XCTAssertTrue(reloaded.screen.files.isEmpty)
            XCTAssertEqual(reloaded.savedDrafts.count, 2)
            XCTAssertEqual(reloaded.savedDrafts[0].text, "@gemini beta")
            XCTAssertEqual(reloaded.savedDrafts[0].files, [betaFile])
            XCTAssertEqual(reloaded.savedDrafts[0].createClientId, reqB.createClientId)
            XCTAssertEqual(reloaded.savedDrafts[0].firstMessageClientId, reqB.firstMessageClientId)
            XCTAssertEqual(reloaded.savedDrafts[0].preferredCats, ["opus55"])
            XCTAssertEqual(reloaded.savedDrafts[1].text, "@gemini gamma")
            XCTAssertEqual(reloaded.savedDrafts[1].files, [alphaFile])
            XCTAssertEqual(reloaded.savedDrafts[1].createClientId, reqC.createClientId)
            XCTAssertEqual(reloaded.savedDrafts[1].firstMessageClientId, reqC.firstMessageClientId)
            XCTAssertEqual(reloaded.savedDrafts[1].preferredCats, ["gemini-neon"])
        }

        // Case 3 (R3 P1): A fails after B opened -> A parks in savedDrafts; B sends ONLY B (never A+B)!
        do {
            let dir = FileManager.default.temporaryDirectory.appendingPathComponent("catcafe-multifail-\(UUID().uuidString)")
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: dir) }

            var copies = NewConversationCopies(disk: DiskStore(directory: dir))
            copies.claimEditor(sessionId: "v1")
            XCTAssertTrue(copies.saveEditor(sessionId: "v1", text: "@opus alpha", pictures: [], files: [alphaFile]))
            let reqA = try XCTUnwrap(copies.beginCreation(editorSessionId: "v1", preferredCats: ["opus55"], expectTo: ["opus55"]))
            copies.detachEditor(sessionId: "v1")

            copies.claimEditor(sessionId: "v2")
            XCTAssertTrue(copies.saveEditor(sessionId: "v2", text: "@gemini beta", pictures: [], files: [betaFile]))

            // A fails late -> A goes to isolated savedDrafts, B stays untouched!
            XCTAssertTrue(copies.restoreFailedCreation(requestId: reqA.requestId, reason: "network error"))
            XCTAssertEqual(copies.editorContent(for: "v2").text, "@gemini beta")
            XCTAssertEqual(copies.editorContent(for: "v2").files, [betaFile])
            XCTAssertEqual(copies.savedDrafts.count, 1)
            XCTAssertEqual(copies.savedDrafts[0].text, "@opus alpha")
            XCTAssertEqual(copies.savedDrafts[0].files, [alphaFile])
            XCTAssertEqual(copies.savedDrafts[0].createClientId, reqA.createClientId)
            XCTAssertEqual(copies.savedDrafts[0].firstMessageClientId, reqA.firstMessageClientId)

            // Submitting B sends ONLY B (zero contamination from A)!
            let reqB = try XCTUnwrap(copies.beginCreation(editorSessionId: "v2", preferredCats: ["gemini-neon"], expectTo: ["gemini-neon"]))
            XCTAssertEqual(reqB.text, "@gemini beta")
            XCTAssertEqual(reqB.files, [betaFile])
            XCTAssertNotEqual(reqB.createClientId, reqA.createClientId)
            XCTAssertNotEqual(reqB.firstMessageClientId, reqA.firstMessageClientId)

            // Later, loading A's SavedDraft rotates the session and restores A with its original IDs!
            XCTAssertTrue(copies.finishCreation(requestId: reqB.requestId))
            copies.detachEditor(sessionId: "v2")
            copies.claimEditor(sessionId: "v3")
            let rotated = try XCTUnwrap(copies.loadSavedDraft(id: copies.savedDrafts[0].id, fromSession: "v3"))
            XCTAssertNotEqual(rotated, "v3")
            XCTAssertEqual(copies.editorContent(for: rotated).text, "@opus alpha")
            XCTAssertEqual(copies.editorContent(for: rotated).files, [alphaFile])
            let retryA = try XCTUnwrap(copies.beginCreation(editorSessionId: rotated, preferredCats: ["opus55"], expectTo: ["opus55"]))
            XCTAssertEqual(retryA.createClientId, reqA.createClientId)
            XCTAssertEqual(retryA.firstMessageClientId, reqA.firstMessageClientId)
        }
    }

    /// R4 P1 #1 regression:
    /// Loading a parked SavedDraft A while draft B has a photo still preparing rotates session ownership so
    /// B's delayed photo attaches strictly to parked B, NEVER to loaded A; submitting A sends ONLY A's
    /// text/files with zero B images, while parked B retains its text, files, and photo.
    func testNewConversationLoadSavedDraftWhilePhotoPreparingIsolatesByDraft() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("catcafe-r4-load-pic-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let alphaFile = OutgoingFile(name: "alpha.txt", type: "text/plain", data: Data("a".utf8))
        let betaFile = OutgoingFile(name: "beta.txt", type: "text/plain", data: Data("b".utf8))
        let betaPhoto = OutgoingImage(type: "image/jpeg", data: Data([0xFF, 0xD8, 0xFF, 0xE1, 0x01, 0x02]))

        let disk = DiskStore(directory: dir)
        var copies = NewConversationCopies(disk: disk)

        // 1. A (for opus) starts creation and leaves; B (for gemini) takes over; A fails late -> parked.
        copies.claimEditor(sessionId: "sessionA")
        XCTAssertTrue(copies.saveEditor(sessionId: "sessionA", text: "@opus alpha", pictures: [], files: [alphaFile]))
        let reqA = try XCTUnwrap(copies.beginCreation(editorSessionId: "sessionA", preferredCats: ["opus55"], expectTo: ["opus55"]))
        copies.detachEditor(sessionId: "sessionA")

        copies.claimEditor(sessionId: "sessionB")
        XCTAssertTrue(copies.saveEditor(sessionId: "sessionB", text: "@gemini beta", pictures: [], files: [betaFile]))
        XCTAssertTrue(copies.restoreFailedCreation(requestId: reqA.requestId, reason: "network error"))
        XCTAssertEqual(copies.savedDrafts.count, 1)
        let savedAId = copies.savedDrafts[0].id

        // 2. B starts preparing a photo (capturing `sessionB`), then BEFORE prepare finishes, user loads A.
        let capturedPickSession = "sessionB"
        let sessionAfterLoad = try XCTUnwrap(copies.loadSavedDraft(id: savedAId, fromSession: "sessionB"))
        XCTAssertNotEqual(sessionAfterLoad, capturedPickSession)

        // 3. B's delayed photo finishes preparing and fires its captured callback under `sessionB`.
        let landedInActive = copies.attachPicture(betaPhoto, fromSession: capturedPickSession)
        XCTAssertFalse(landedInActive, "B's delayed photo must NEVER land in loaded draft A")

        // 4. Verify active A has 0 photos and parked B has B's text, beta.txt, and betaPhoto.
        let activeA = copies.editorContent(for: sessionAfterLoad)
        XCTAssertEqual(activeA.text, "@opus alpha")
        XCTAssertEqual(activeA.files, [alphaFile])
        XCTAssertTrue(activeA.pictures.isEmpty)

        XCTAssertEqual(copies.savedDrafts.count, 1)
        XCTAssertEqual(copies.savedDrafts[0].text, "@gemini beta")
        XCTAssertEqual(copies.savedDrafts[0].files, [betaFile])
        XCTAssertEqual(copies.savedDrafts[0].pictures, [betaPhoto])

        // 5. Submitting A sends ONLY A + alpha.txt to opus with ZERO B images; parked B stays intact on disk.
        let sentA = try XCTUnwrap(copies.beginCreation(editorSessionId: sessionAfterLoad, preferredCats: ["opus55"], expectTo: ["opus55"]))
        XCTAssertEqual(sentA.text, "@opus alpha")
        XCTAssertEqual(sentA.files, [alphaFile])
        XCTAssertEqual(sentA.expectTo, ["opus55"])
        XCTAssertTrue(sentA.pictures.isEmpty, "B's image must NEVER be sent with A")
        XCTAssertTrue(copies.finishCreation(requestId: sentA.requestId))

        let reloaded = NewConversationCopies(disk: disk)
        XCTAssertEqual(reloaded.savedDrafts.count, 1)
        XCTAssertEqual(reloaded.savedDrafts[0].text, "@gemini beta")
        XCTAssertEqual(reloaded.savedDrafts[0].files, [betaFile])
        XCTAssertEqual(reloaded.savedDrafts[0].pictures, [betaPhoto])

        // 6. Control case: photo finishes BEFORE loading another draft -> stays with B when parked.
        let controlDir = FileManager.default.temporaryDirectory.appendingPathComponent("catcafe-r4-load-ctrl-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: controlDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: controlDir) }
        var ctrl = NewConversationCopies(disk: DiskStore(directory: controlDir))
        ctrl.claimEditor(sessionId: "cA")
        XCTAssertTrue(ctrl.saveEditor(sessionId: "cA", text: "@opus alpha", pictures: [], files: [alphaFile]))
        let ctrlReqA = try XCTUnwrap(ctrl.beginCreation(editorSessionId: "cA", preferredCats: ["opus55"], expectTo: ["opus55"]))
        ctrl.detachEditor(sessionId: "cA")
        ctrl.claimEditor(sessionId: "cB")
        XCTAssertTrue(ctrl.saveEditor(sessionId: "cB", text: "@gemini beta", pictures: [], files: [betaFile]))
        XCTAssertTrue(ctrl.restoreFailedCreation(requestId: ctrlReqA.requestId))
        XCTAssertTrue(ctrl.attachPicture(betaPhoto, fromSession: "cB"))
        let ctrlLoaded = try XCTUnwrap(ctrl.loadSavedDraft(id: ctrl.savedDrafts[0].id, fromSession: "cB"))
        XCTAssertTrue(ctrl.editorContent(for: ctrlLoaded).pictures.isEmpty)
        XCTAssertEqual(ctrl.savedDrafts.first?.pictures, [betaPhoto])
    }

    /// R4 P1 #2 regression:
    /// After unpair switches to `unpaired`, a departed NewConversationView's `onDisappear` save/detach/load
    /// MUST NOT auto-claim the unclaimed `unpaired` store or write any draft into `unpaired`; original pairing
    /// folder preserves the draft, file, and any delayed picture cleanly.
    func testNewConversationDepartedEditorAfterUnpairDoesNotWriteUnpairedFolder() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("catcafe-r4-unpair-\(UUID().uuidString)")
        let pairedDir = root.appendingPathComponent("paired-mac", isDirectory: true)
        let unpairedDir = root.appendingPathComponent("unpaired", isDirectory: true)
        try FileManager.default.createDirectory(at: pairedDir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: unpairedDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }

        let oldFile = OutgoingFile(name: "old.txt", type: "text/plain", data: Data("keep me".utf8))
        let delayedPic = OutgoingImage(type: "image/jpeg", data: Data([0xFF, 0xD8, 0xFF, 0xE2]))

        let pairedDisk = DiskStore(directory: pairedDir)
        let unpairedDisk = DiskStore(directory: unpairedDir)

        var pairedCopies = NewConversationCopies(disk: pairedDisk)
        pairedCopies.claimEditor(sessionId: "oldView")
        XCTAssertTrue(pairedCopies.saveEditor(sessionId: "oldView", text: "draft-1", pictures: [], files: [oldFile]))

        // Unpair swaps to fresh unpaired store (unclaimed: activeEditorSessionId == nil).
        var unpairedCopies = NewConversationCopies(disk: unpairedDisk)
        XCTAssertNil(unpairedCopies.activeEditorSessionId)
        XCTAssertEqual(unpairedDisk.presence(key: LocalKeys.newConversationDraft), .absent)

        // Departed view fires `onDisappear` save & detach against the swapped store -> must be a no-op.
        XCTAssertTrue(unpairedCopies.saveEditor(sessionId: "oldView", text: "draft-1", pictures: [], files: [oldFile]))
        unpairedCopies.detachEditor(sessionId: "oldView")
        XCTAssertEqual(unpairedDisk.presence(key: LocalKeys.newConversationDraft), .absent, "unpaired folder must stay absent after departed onDisappear")
        XCTAssertTrue(unpairedCopies.screen.isEmpty)

        // Delayed photo from old pairing lands in original folder; unpaired folder still has 0 files.
        var origAgain = NewConversationCopies(disk: pairedDisk)
        XCTAssertTrue(origAgain.parkPicture(delayedPic, originSessionId: "oldView"))
        let restoredOrig = NewConversationCopies(disk: pairedDisk)
        XCTAssertEqual(restoredOrig.screen.text, "draft-1")
        XCTAssertEqual(restoredOrig.screen.files, [oldFile])
        XCTAssertEqual(restoredOrig.savedDrafts.first?.pictures, [delayedPic])
        XCTAssertEqual(unpairedDisk.presence(key: LocalKeys.newConversationDraft), .absent)
        XCTAssertEqual((try FileManager.default.contentsOfDirectory(atPath: unpairedDir.path)).count, 0)
    }

    /// R5 P0 regression:
    /// When tapping 「载入」 on a parked SavedDraft A while disk is read-only, `loadSavedDraft` MUST roll back
    /// `(screen, failing)` and keep B's active ownership/IDs intact so that restoring writability and either
    /// leaving (`onDisappear` saving B) or continuing to type in B preserves BOTH A (`alpha.txt`, A's IDs)
    /// and B (`beta.txt`, B's own IDs) across relaunch. Also verifies `discardSavedDraft` rolls back cleanly.
    func testNewConversationLoadAndDiscardSavedDraftWriteFailureRollsBack() throws {
        let alphaFile = OutgoingFile(name: "alpha.txt", type: "text/plain", data: Data("a".utf8))
        let betaFile = OutgoingFile(name: "beta.txt", type: "text/plain", data: Data("b".utf8))

        for action in ["leave", "edit"] {
            let dir = FileManager.default.temporaryDirectory.appendingPathComponent("catcafe-r5-loadfail-\(action)-\(UUID().uuidString)")
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            defer {
                try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)
                try? FileManager.default.removeItem(at: dir)
            }

            let disk = DiskStore(directory: dir)
            var copies = NewConversationCopies(disk: disk)

            // 1. A starts creation, leaves; B opens and writes beta + beta.txt; A fails late -> parked with A's IDs.
            copies.claimEditor(sessionId: "sA")
            XCTAssertTrue(copies.saveEditor(sessionId: "sA", text: "@opus alpha", pictures: [], files: [alphaFile]))
            let reqA = try XCTUnwrap(copies.beginCreation(editorSessionId: "sA", preferredCats: ["opus55"], expectTo: ["opus55"]))
            copies.detachEditor(sessionId: "sA")

            copies.claimEditor(sessionId: "sB")
            XCTAssertTrue(copies.saveEditor(sessionId: "sB", text: "@gemini beta", pictures: [], files: [betaFile]))
            XCTAssertTrue(copies.restoreFailedCreation(requestId: reqA.requestId, reason: "network error"))
            let savedA = try XCTUnwrap(copies.savedDrafts.first)
            XCTAssertEqual(savedA.createClientId, reqA.createClientId)
            XCTAssertEqual(savedA.firstMessageClientId, reqA.firstMessageClientId)

            // 2. Lock directory read-only and tap 「载入 A」 (and also attempt discard A): both must fail & roll back.
            try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: dir.path)
            XCTAssertNil(copies.loadSavedDraft(id: savedA.id, fromSession: "sB"))
            XCTAssertEqual(copies.activeEditorSessionId, "sB")
            XCTAssertFalse(copies.failing, "rolled-back loadSavedDraft must restore prior failing=false")
            XCTAssertEqual(copies.screen.text, "@gemini beta")
            XCTAssertEqual(copies.screen.files, [betaFile])
            XCTAssertNil(copies.screen.createClientId)
            XCTAssertNil(copies.screen.firstMessageClientId)
            XCTAssertEqual(copies.savedDrafts.map(\.id), [savedA.id])

            XCTAssertFalse(copies.discardSavedDraft(id: savedA.id))
            XCTAssertFalse(copies.failing, "rolled-back discardSavedDraft must restore prior failing=false")
            XCTAssertEqual(copies.savedDrafts.map(\.id), [savedA.id])

            // 3. Restore writable and either save-on-leave or continue typing in B, then reopen from disk.
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)
            if action == "leave" {
                XCTAssertTrue(copies.saveEditor(sessionId: "sB", text: "@gemini beta", pictures: [], files: [betaFile]))
                copies.detachEditor(sessionId: "sB")
            } else {
                XCTAssertTrue(copies.saveEditor(sessionId: "sB", text: "@gemini beta-more", pictures: [], files: [betaFile]))
            }

            let reopened = NewConversationCopies(disk: disk)
            let expectedBText = action == "leave" ? "@gemini beta" : "@gemini beta-more"
            XCTAssertEqual(reopened.screen.text, expectedBText)
            XCTAssertEqual(reopened.screen.files, [betaFile])
            XCTAssertNotEqual(reopened.screen.createClientId, savedA.createClientId, "B must NEVER inherit A's createClientId")
            XCTAssertNotEqual(reopened.screen.firstMessageClientId, savedA.firstMessageClientId, "B must NEVER inherit A's firstMessageClientId")
            XCTAssertEqual(reopened.savedDrafts.count, 1, "parked draft A must be preserved after \(action)")
            XCTAssertEqual(reopened.savedDrafts[0].text, "@opus alpha")
            XCTAssertEqual(reopened.savedDrafts[0].files, [alphaFile])
            XCTAssertEqual(reopened.savedDrafts[0].createClientId, savedA.createClientId)
            XCTAssertEqual(reopened.savedDrafts[0].firstMessageClientId, savedA.firstMessageClientId)
        }
    }

    /// R4 P1 #3 + R5 P2 regression:
    /// `HandoffIndex` + `HandoffReceipts` avoid both unbounded history bloat and large-file decoding on keystrokes:
    /// - With a standalone offline New Conversation draft holding a 1 MiB file (0 pending creations), typing 4+128
    ///   edits + attachments + clear in an ordinary chat reads 0 bytes from `new-conversation-draft` and writes 0 bytes.
    /// - With creation A in flight (with a 1 MiB file in `new-conversation-draft`) targeting `thread_A`, typing 128
    ///   edits + attachments + outbox in unrelated `thread_B` reads 0 bytes from `new-conversation-draft` and adds
    ///   0 bytes to `HandoffReceipts`.
    func testHandoffReceiptsZeroBloatForStandaloneDraftAndUnrelatedChatEdits() throws {
        struct StubPending: Codable, Equatable, Sendable {
            var clientId: String
            var text: String
        }
        final class ReadProbe: @unchecked Sendable {
            private let lock = NSLock()
            private var reads: [(String, Int)] = []
            func record(key: String, bytes: Int) {
                lock.lock()
                reads.append((key, bytes))
                lock.unlock()
            }
            func reset() {
                lock.lock()
                reads.removeAll()
                lock.unlock()
            }
            func stats(for key: String) -> (count: Int, bytes: Int) {
                lock.lock()
                defer { lock.unlock() }
                let matched = reads.filter { $0.0 == key }
                return (matched.count, matched.reduce(0) { $0 + $1.1 })
            }
        }

        let report = OutgoingFile(name: "report.txt", type: "text/plain", data: Data("item".utf8))
        let oneMiBFile = OutgoingFile(name: "document.dat", type: "application/octet-stream", data: Data(repeating: 0x55, count: 1_048_576))
        let pic = OutgoingImage(type: "image/jpeg", data: Data([0xFF, 0xD8, 0xFF, 0xE3]))

        // Subcase A: Standalone offline New Conversation draft with 1 MiB file (0 pending creations) + edits in other chat.
        do {
            let dir = FileManager.default.temporaryDirectory.appendingPathComponent("catcafe-r4-standalone-\(UUID().uuidString)")
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: dir) }

            let probe = ReadProbe()
            let disk = DiskStore(directory: dir) { key, bytes in probe.record(key: key, bytes: bytes) }
            var newDraft = NewConversationCopies(disk: disk)
            newDraft.claimEditor(sessionId: "offline")
            XCTAssertTrue(newDraft.saveEditor(sessionId: "offline", text: "standalone offline draft", pictures: [], files: [oneMiBFile]))
            XCTAssertTrue(newDraft.screen.pendingCreations.isEmpty)
            XCTAssertEqual(disk.presence(key: LocalKeys.handoffIndex), .absent)

            var otherChat = UnsentCopies<StubPending>(disk: disk, conversationId: "ordinary_chat")
            probe.reset()
            for i in 1...128 {
                let text = "ordinary edit \(i) " + String(repeating: "x", count: i)
                XCTAssertTrue(otherChat.saveDraft(PendingDraft(text: text, revision: i)))
                if i == 4 || i == 32 || i == 64 || i == 128 {
                    XCTAssertEqual(disk.presence(key: LocalKeys.handoffReceipts), .absent, "0 pending creations must write 0 receipt bytes at edit \(i)")
                }
            }
            XCTAssertTrue(otherChat.saveFiles([report]))
            XCTAssertTrue(otherChat.saveFiles([]))
            XCTAssertTrue(otherChat.savePictures([pic]))
            XCTAssertTrue(otherChat.savePictures([]))
            XCTAssertTrue(otherChat.add(toOutbox: [StubPending(clientId: "other-msg-1", text: "hi")]))
            XCTAssertTrue(otherChat.saveOutbox([]))
            XCTAssertTrue(otherChat.saveDraft(nil))
            XCTAssertEqual(disk.presence(key: LocalKeys.handoffReceipts), .absent, "clearing unrelated chat draft must leave receipts absent (0 bytes)")
            XCTAssertEqual(disk.presence(key: LocalKeys.handoffIndex), .absent)
            let draftReads = probe.stats(for: LocalKeys.newConversationDraft)
            XCTAssertEqual(draftReads.count, 0, "ordinary chat edits must NEVER read new-conversation-draft when 0 creations are pending")
            XCTAssertEqual(draftReads.bytes, 0)
        }

        // Subcase B: Creation A in flight targeting `thread_A` (with 1 MiB file in new-conversation-draft) + edits in unrelated `thread_B`.
        do {
            let dir = FileManager.default.temporaryDirectory.appendingPathComponent("catcafe-r4-unrelated-\(UUID().uuidString)")
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: dir) }

            let probe = ReadProbe()
            let disk = DiskStore(directory: dir) { key, bytes in probe.record(key: key, bytes: bytes) }
            var src = NewConversationCopies(disk: disk)
            src.claimEditor(sessionId: "sA")
            XCTAssertTrue(src.saveEditor(sessionId: "sA", text: "first-A", pictures: [], files: [oneMiBFile]))
            let pA = try XCTUnwrap(src.beginCreation(editorSessionId: "sA", preferredCats: ["opus55"], expectTo: ["opus55"]))
            XCTAssertTrue(src.saveEditor(sessionId: "sA", text: "followup-A", pictures: [pic], files: [report]))
            XCTAssertEqual(disk.presence(key: LocalKeys.handoffIndex), .present)

            // Before A even reaches destination outbox, editing unrelated thread_B reads 0 bytes from new-conversation-draft and writes 0 receipt bytes.
            var chatB = UnsentCopies<StubPending>(disk: disk, conversationId: "thread_B")
            probe.reset()
            XCTAssertTrue(chatB.saveDraft(PendingDraft(text: "followup-A", revision: 1)))
            XCTAssertTrue(chatB.saveDraft(nil))
            XCTAssertEqual(disk.presence(key: LocalKeys.handoffReceipts), .absent)
            XCTAssertEqual(probe.stats(for: LocalKeys.newConversationDraft).count, 0)

            // Now enqueue A into `thread_A` -> receipts holds ONLY A's minimal clientId mapping.
            var chatA = UnsentCopies<StubPending>(disk: disk, conversationId: "thread_A")
            XCTAssertTrue(chatA.add(toOutbox: [StubPending(clientId: pA.firstMessageClientId, text: "first-A")]))
            _ = try XCTUnwrap(src.markFirstMessageEnqueued(requestId: pA.requestId, conversationId: "thread_A"))
            let receiptBeforeB = try XCTUnwrap(disk.read(key: LocalKeys.handoffReceipts))
            let decodedBeforeB = HandoffReceipts.load(in: disk)

            // 128 edits + identical text + file/pic removals + outbox send/ack in unrelated `thread_B`.
            probe.reset()
            for i in 1...128 {
                let text = i == 50 ? "followup-A" : "unrelated B edit \(i) secret-text-\(i)"
                XCTAssertTrue(chatB.saveDraft(PendingDraft(text: text, revision: i)))
            }
            XCTAssertTrue(chatB.saveDraft(nil))
            XCTAssertTrue(chatB.saveFiles([report]))
            XCTAssertTrue(chatB.saveFiles([]))
            XCTAssertTrue(chatB.savePictures([pic]))
            XCTAssertTrue(chatB.savePictures([]))
            XCTAssertTrue(chatB.add(toOutbox: [StubPending(clientId: "b-msg-1", text: "b")]))
            XCTAssertTrue(chatB.saveOutbox([]))

            let bDraftReads = probe.stats(for: LocalKeys.newConversationDraft)
            XCTAssertEqual(bDraftReads.count, 0, "unrelated thread_B edits must NEVER read new-conversation-draft even while A is pending")
            XCTAssertEqual(bDraftReads.bytes, 0)

            let receiptAfterB = try XCTUnwrap(disk.read(key: LocalKeys.handoffReceipts))
            XCTAssertEqual(receiptAfterB, receiptBeforeB, "unrelated thread_B edits must add 0 bytes to HandoffReceipts")
            let decodedAfterB = HandoffReceipts.load(in: disk)
            XCTAssertEqual(decodedAfterB, decodedBeforeB)
            XCTAssertTrue(decodedAfterB.retiredDraftRequestIds.isEmpty)
            XCTAssertTrue(decodedAfterB.retiredFilesRequestIds.isEmpty)
            XCTAssertTrue(decodedAfterB.retiredPicturesRequestIds.isEmpty)
            let rawText = String(decoding: receiptAfterB, as: UTF8.self)
            XCTAssertFalse(rawText.contains("secret-text"), "receipts must NEVER store conversation text")
            XCTAssertFalse(rawText.contains("b-msg-1"), "receipts must NEVER store unrelated outbox clientIds")

            // Finishing A prunes both index and receipt files completely (0 bytes).
            XCTAssertTrue(src.finishCreation(requestId: pA.requestId))
            XCTAssertEqual(disk.presence(key: LocalKeys.handoffIndex), .absent)
            XCTAssertEqual(disk.presence(key: LocalKeys.handoffReceipts), .absent)
        }
    }

    /// R3 P1 regression: durable handoff receipts independent of mutable outbox & draft files across all 6 failure
    /// and ack/edit sequences (`dest blocked`, `unmarked + outbox retained`, `unmarked then acked`, `cleanup blocked`,
    /// `cleanup blocked then acked and edited`, and explicit adoption receipt + owner edit).
    func testNewConversationDurableDestinationFirstHandoffAcrossDiskFailures() throws {
        struct StubPending: Codable, Equatable, Sendable {
            var clientId: String
            var text: String
            var transmitted: Bool
        }
        let report = OutgoingFile(name: "report.txt", type: "text/plain", data: Data("item".utf8))

        func runMode(_ mode: String, hasFollowUp: Bool = true) throws -> (
            newText: String,
            newSavedCount: Int,
            restartedBegin: NewConversationDraft.PendingCreation?,
            original: NewConversationDraft.PendingCreation,
            destDraft: String?,
            destFiles: [OutgoingFile],
            destOutboxCount: Int
        ) {
            let dir = FileManager.default.temporaryDirectory.appendingPathComponent("catcafe-ack-\(mode)-\(UUID().uuidString)")
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            defer {
                try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)
                try? FileManager.default.removeItem(at: dir)
            }
            let disk = DiskStore(directory: dir)
            var src = NewConversationCopies(disk: disk)
            var dst = UnsentCopies<StubPending>(disk: disk, conversationId: "demo")

            src.claimEditor(sessionId: "s1")
            XCTAssertTrue(src.saveEditor(sessionId: "s1", text: "first", pictures: [], files: []))
            let p = try XCTUnwrap(src.beginCreation(editorSessionId: "s1", preferredCats: ["demo"], expectTo: ["demo"]))
            if hasFollowUp {
                XCTAssertTrue(src.saveEditor(sessionId: "s1", text: "followup", pictures: [], files: [report]))
            }
            var pending = StubPending(clientId: p.firstMessageClientId, text: p.text, transmitted: false)
            XCTAssertTrue(dst.add(toOutbox: [pending]))

            if mode.contains("unmarked") {
                try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: dir.path)
            }
            let cp = try XCTUnwrap(src.markFirstMessageEnqueued(requestId: p.requestId, conversationId: "demo"))
            if mode == "dest blocked" {
                try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: dir.path)
            }
            if !cp.followUp.isEmpty {
                _ = dst.saveFiles(cp.followUp.files)
                _ = dst.saveDraft(PendingDraft(text: cp.followUp.text, revision: 0))
            }
            let adopted = cp.followUp.isEmpty || dst.composerSaved
            if adopted && mode == "explicit-receipt-edited" {
                XCTAssertTrue(src.markFollowUpAdopted(requestId: p.requestId))
            }
            if mode.contains("cleanup") || mode == "explicit-receipt-edited" {
                try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: dir.path)
            }
            if adopted {
                _ = src.finishCreation(requestId: p.requestId)
            }
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)

            if mode.contains("acked") || mode == "explicit-receipt-edited" {
                pending.transmitted = true
                XCTAssertTrue(dst.commitOutbox([pending]))
                // Host confirmed firstMessageClientId -> outbox emptied.
                XCTAssertTrue(dst.saveOutbox([]))
            }
            if mode.contains("edited") {
                if mode == "explicit-receipt-edited" {
                    XCTAssertTrue(dst.saveDraft(PendingDraft(text: "owner-new-draft", revision: 1)))
                    XCTAssertTrue(dst.saveFiles([]))
                } else {
                    XCTAssertTrue(dst.saveDraft(nil))
                    XCTAssertTrue(dst.saveFiles([]))
                }
            }

            var again = NewConversationCopies(disk: disk)
            let reopened = UnsentCopies<StubPending>(disk: disk, conversationId: "demo")
            let next = again.beginCreation(editorSessionId: "s2", preferredCats: ["demo"], expectTo: ["demo"])
            return (
                again.screen.text,
                again.savedDrafts.count,
                next,
                p,
                reopened.screenDraft?.text,
                reopened.screenFiles,
                reopened.screenOutbox.count
            )
        }

        // 1. dest blocked: follow-up recovered into destination, batch 1 does not return.
        let r1 = try runMode("dest blocked")
        XCTAssertEqual(r1.newText, "")
        XCTAssertEqual(r1.newSavedCount, 0)
        XCTAssertNil(r1.restartedBegin)
        XCTAssertEqual(r1.destDraft, "followup")
        XCTAssertEqual(r1.destFiles, [report])
        XCTAssertEqual(r1.destOutboxCount, 1)

        // 2. unmarked + outbox retained: batch 1 does not return.
        let r2 = try runMode("unmarked + outbox retained", hasFollowUp: false)
        XCTAssertEqual(r2.newText, "")
        XCTAssertNil(r2.restartedBegin)
        XCTAssertEqual(r2.destOutboxCount, 1)

        // 3. unmarked then acked (outbox emptied after confirmation!):
        // immutable receipt proves batch 1 was already sent -> NEVER resurrects "first" or mints a new message ID!
        let r3 = try runMode("unmarked then acked", hasFollowUp: false)
        XCTAssertEqual(r3.newText, "", "already-acked first message must NOT reappear in New Conversation")
        XCTAssertEqual(r3.newSavedCount, 0)
        XCTAssertNil(r3.restartedBegin)
        XCTAssertEqual(r3.destOutboxCount, 0)

        // 4. cleanup blocked: batch 1 does not return, follow-up stays once (not duplicated).
        let r4 = try runMode("cleanup blocked")
        XCTAssertEqual(r4.newText, "")
        XCTAssertEqual(r4.destDraft, "followup")
        XCTAssertEqual(r4.destFiles, [report])
        XCTAssertEqual(r4.destOutboxCount, 1)

        // 5. cleanup blocked then acked and edited (owner cleared follow-up draft & report.txt!):
        // restart must NOT resurrect owner-cleared draft or attachment!
        let r5 = try runMode("cleanup blocked then acked and edited")
        XCTAssertEqual(r5.newText, "")
        XCTAssertEqual(r5.newSavedCount, 0)
        XCTAssertNil(r5.restartedBegin)
        XCTAssertNil(r5.destDraft, "owner-cleared destination draft must NOT be resurrected on restart")
        XCTAssertTrue(r5.destFiles.isEmpty, "owner-removed destination file must NOT be resurrected on restart")
        XCTAssertEqual(r5.destOutboxCount, 0)

        // 6. explicit adoption receipt + owner edits destination draft to new text -> preserved cleanly.
        let r6 = try runMode("explicit-receipt-edited")
        XCTAssertEqual(r6.newText, "")
        XCTAssertEqual(r6.destDraft, "owner-new-draft")
        XCTAssertTrue(r6.destFiles.isEmpty)
        XCTAssertEqual(r6.destOutboxCount, 0)
    }

    func testSendLimitsAlignWithGatewayProtocolAndUTF16QuoteTruncation() throws {
        XCTAssertEqual(SendLimits.maxImages, 4)
        XCTAssertEqual(SendLimits.maxFiles, 4)
        XCTAssertEqual(SendLimits.maxTotalAttachments, 5)
        XCTAssertEqual(SendLimits.maxAttachmentBytes, 10 * 1024 * 1024)
        XCTAssertEqual(SendLimits.maxRequestBodyBytes, 60 * 1024 * 1024)
        XCTAssertEqual(SendLimits.maxQuoteUTF16Units, 20_000)

        // P1 #3: Shared wire encoder disables `/` escaping so 0xFF bytes encode as "////", NOT "\/\/\/\/".
        let slashSample = String(decoding: try SendLimits.makeWireEncoder().encode(Data([255, 255, 255])), as: UTF8.self)
        XCTAssertEqual(slashSample, "\"////\"")

        // Three 3072x3000 white grayscale PGMs (9,216,017 bytes each, base64 full of `/`):
        // without slash-escaping fix this expanded to 73.7 MB (> 60 MiB); with shared wire encoder it stays ~36.86 MB.
        let pgm = Data("P5\n3072 3000\n255\n".utf8) + Data(repeating: 255, count: 3072 * 3000)
        let pgmFiles = (1...3).map { OutgoingFile(name: "scan-\($0).pgm", type: "application/octet-stream", data: pgm) }
        let initialBytes = try XCTUnwrap(SendLimits.encodedRequestBodyBytes(text: "scans", files: pgmFiles, expectTo: ["demo"], retry: false))
        let retryBytes = try XCTUnwrap(SendLimits.encodedRequestBodyBytes(text: "scans", files: pgmFiles, expectTo: ["demo"], retry: true))
        XCTAssertLessThan(initialBytes, 38 * 1024 * 1024, "base64 slashes must not double encoded body size")
        XCTAssertGreaterThan(retryBytes, initialBytes, "retry payload includes retry:true bytes")
        XCTAssertLessThanOrEqual(retryBytes, SendLimits.maxRequestBodyBytes)
        XCTAssertFalse(SendLimits.exceedsRequestBodyLimit(text: "scans", images: [], files: pgmFiles, expectTo: ["demo"]))
        XCTAssertFalse(SendLimits.exactEncodedRequestExceedsLimit(text: "scans", images: [], files: pgmFiles, expectTo: ["demo"]))

        // 5 x 10 MiB raw exceeds 60 MiB once base64-encoded (~66.7 MiB); 4 x 10 MiB fits (~53.3 MiB).
        let tenMiB = 10 * 1024 * 1024
        XCTAssertTrue(SendLimits.exceedsRequestBodyLimit(text: "hi", imageByteCounts: [tenMiB, tenMiB, tenMiB], fileByteCounts: [tenMiB, tenMiB]))
        XCTAssertFalse(SendLimits.exceedsRequestBodyLimit(text: "hi", imageByteCounts: [tenMiB, tenMiB], fileByteCounts: [tenMiB, tenMiB]))

        // Boundary check: exactEncodedRequestExceedsLimit catches when `retry: true` (+13 bytes) crosses 60 MiB.
        let fourTenFiles = (1...4).map { OutgoingFile(name: "f\($0).bin", type: "application/octet-stream", data: Data(repeating: 0xAA, count: tenMiB)) }
        let baseNoText = try XCTUnwrap(SendLimits.encodedRequestBodyBytes(text: "", files: fourTenFiles, retry: false))
        let padNeeded = SendLimits.maxRequestBodyBytes - baseNoText - 4 // fits initial (4 bytes under), exceeds retry (+13 bytes -> 9 bytes over)
        let boundaryText = String(repeating: "x", count: padNeeded)
        let initialAtBoundary = try XCTUnwrap(SendLimits.encodedRequestBodyBytes(text: boundaryText, files: fourTenFiles, retry: false))
        let retryAtBoundary = try XCTUnwrap(SendLimits.encodedRequestBodyBytes(text: boundaryText, files: fourTenFiles, retry: true))
        XCTAssertLessThanOrEqual(initialAtBoundary, SendLimits.maxRequestBodyBytes)
        XCTAssertGreaterThan(retryAtBoundary, SendLimits.maxRequestBodyBytes)
        XCTAssertTrue(SendLimits.exactEncodedRequestExceedsLimit(text: boundaryText, files: fourTenFiles))
        XCTAssertTrue(SendLimits.exceedsRequestBodyLimit(text: boundaryText, images: [], files: fourTenFiles))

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
