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
        XCTAssertTrue(c1.saveEditor(sessionId: "s1", text: "第一句", pictures: [img], files: [file]))
        XCTAssertTrue(LocalKeys.isUnsent(fileName: LocalKeys.newConversationDraft))
        XCTAssertEqual(LocalKeys.Unsent(fileName: LocalKeys.newConversationDraft), .newConversationDraft)

        var c2 = NewConversationCopies(disk: disk)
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
        XCTAssertTrue(c4.saveEditor(sessionId: "s4", text: "初始句", pictures: [], files: [file]))
        let frozen4 = try XCTUnwrap(c4.beginCreation(editorSessionId: "s4", preferredCats: [], expectTo: nil))
        XCTAssertTrue(c4.saveEditor(sessionId: "s4", text: "追写一句", pictures: [], files: []))
        XCTAssertTrue(c4.restoreFailedCreation(requestId: frozen4.requestId))
        XCTAssertEqual(c4.screen.createClientId, frozen4.createClientId)
        XCTAssertEqual(c4.screen.text, "初始句\n\n追写一句")
        XCTAssertEqual(c4.screen.files, [file])
    }

    /// P0 #1 regression: leaving a New Conversation screen while POST /v1/conversations is in flight and
    /// opening another New Conversation screen isolates drafts, createClientIds, late completions, and crashes.
    func testNewConversationMultiSessionIsolationAndConcurrentCreations() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("catcafe-multisession-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let disk = DiskStore(directory: dir)
        var copies = NewConversationCopies(disk: disk)

        // Case A: View 1 starts "A", disappears; View 2 opens and types "B"; late completion of View 1 must NOT steal "B".
        XCTAssertTrue(copies.saveEditor(sessionId: "view1", text: "A", pictures: [], files: []))
        let reqA = try XCTUnwrap(copies.beginCreation(editorSessionId: "view1", preferredCats: ["opus55"], expectTo: ["opus55"]))
        XCTAssertTrue(copies.hasActiveCreation(for: "view1"))
        XCTAssertNil(copies.beginCreation(editorSessionId: "view1", preferredCats: ["opus55"], expectTo: nil), "same session cannot double-submit")

        copies.detachEditor(sessionId: "view1")
        XCTAssertFalse(copies.hasActiveCreation(for: "view1"))
        XCTAssertEqual(copies.editorContent(for: "view2").text, "")
        XCTAssertTrue(copies.saveEditor(sessionId: "view2", text: "B", pictures: [], files: []))

        let doneA = try XCTUnwrap(copies.markFirstMessageEnqueued(requestId: reqA.requestId, conversationId: "thread_A"))
        XCTAssertTrue(doneA.followUp.isEmpty, "late completion of View 1 must NOT steal View 2's draft B")
        XCTAssertTrue(copies.finishCreation(requestId: reqA.requestId))
        XCTAssertEqual(copies.editorContent(for: "view2").text, "B", "View 2 draft B remains intact after View 1 finishes")

        // Case B: View 2 ALSO submits while another View 3 is in flight -> distinct createClientIds & both survive crash!
        let reqB = try XCTUnwrap(copies.beginCreation(editorSessionId: "view2", preferredCats: ["opus55"], expectTo: ["opus55"]))
        XCTAssertNotEqual(reqA.createClientId, reqB.createClientId)
        copies.detachEditor(sessionId: "view2")
        XCTAssertTrue(copies.saveEditor(sessionId: "view3", text: "C", pictures: [], files: []))
        let reqC = try XCTUnwrap(copies.beginCreation(editorSessionId: "view3", preferredCats: ["gemini-neon"], expectTo: ["gemini-neon"]))
        XCTAssertNotEqual(reqB.createClientId, reqC.createClientId, "two distinct creations must never share createClientId")
        XCTAssertNotEqual(reqB.firstMessageClientId, reqC.firstMessageClientId)

        // Mid-flight restart before either hits any outbox recovers BOTH "B" and "C" without dropping either.
        let reloaded = NewConversationCopies(disk: DiskStore(directory: dir))
        XCTAssertTrue(reloaded.screen.text.contains("B"), "mid-flight restart must keep B; saw '\(reloaded.screen.text)'")
        XCTAssertTrue(reloaded.screen.text.contains("C"), "mid-flight restart must keep C; saw '\(reloaded.screen.text)'")

        // Case C: If View 1's late creation fails while View 2 already typed "D", failure merges without losing "D".
        let dir2 = FileManager.default.temporaryDirectory.appendingPathComponent("catcafe-multifail-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir2, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir2) }
        var copies2 = NewConversationCopies(disk: DiskStore(directory: dir2))
        XCTAssertTrue(copies2.saveEditor(sessionId: "v1", text: "A", pictures: [], files: []))
        let failReq = try XCTUnwrap(copies2.beginCreation(editorSessionId: "v1", preferredCats: [], expectTo: nil))
        copies2.detachEditor(sessionId: "v1")
        XCTAssertTrue(copies2.saveEditor(sessionId: "v2", text: "D", pictures: [], files: []))
        XCTAssertTrue(copies2.restoreFailedCreation(requestId: failReq.requestId))
        XCTAssertEqual(copies2.editorContent(for: "v2").text, "A\n\nD")
    }

    /// P0 #2 regression: destination-first handoff under both destination-write failure and source-delete failure
    /// preserves follow-up edits without ever restoring or re-sending an already-enqueued batch 1.
    func testNewConversationDurableDestinationFirstHandoffAcrossDiskFailures() throws {
        struct StubPending: Codable, Equatable, Sendable {
            let clientId: String
            let text: String
        }
        let report = OutgoingFile(name: "report.txt", type: "text/plain", data: Data("item".utf8))

        // Mode 1: writeFails AFTER markFirstMessageEnqueued checkpoint -> destination fails write, source is NOT cleared,
        // and restart completes adopting follow-up into destination without putting batch 1 back into New Conversation.
        do {
            let dir = FileManager.default.temporaryDirectory.appendingPathComponent("catcafe-handoff-wf-\(UUID().uuidString)")
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            defer {
                try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)
                try? FileManager.default.removeItem(at: dir)
            }
            let disk = DiskStore(directory: dir)
            var source = NewConversationCopies(disk: disk)
            XCTAssertTrue(source.saveEditor(sessionId: "s1", text: "first", pictures: [], files: []))
            let pending = try XCTUnwrap(source.beginCreation(editorSessionId: "s1", preferredCats: ["demo"], expectTo: ["demo"]))
            XCTAssertTrue(source.saveEditor(sessionId: "s1", text: "followup", pictures: [], files: [report]))

            var dest = UnsentCopies<StubPending>(disk: disk, conversationId: "demo")
            XCTAssertTrue(dest.add(toOutbox: [StubPending(clientId: pending.firstMessageClientId, text: pending.text)]))
            let checkpoint = try XCTUnwrap(source.markFirstMessageEnqueued(requestId: pending.requestId, conversationId: "demo"))

            // Lock folder before destination composer writes -> destination fails, so source MUST NOT finishCreation.
            try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: dir.path)
            XCTAssertFalse(dest.saveFiles(checkpoint.followUp.files))
            XCTAssertFalse(dest.saveDraft(PendingDraft(text: checkpoint.followUp.text, revision: 0)))
            XCTAssertFalse(dest.composerSaved)
            // Unlock & simulate app restart.
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)

            let recovered = NewConversationCopies(disk: disk)
            let reentered = UnsentCopies<StubPending>(disk: disk, conversationId: "demo")
            XCTAssertEqual(recovered.screen.text, "", "batch 1 already in outbox must not return to New Conversation")
            XCTAssertTrue(recovered.screen.files.isEmpty)
            XCTAssertEqual(reentered.screenDraft?.text, "followup", "follow-up text recovered into destination")
            XCTAssertEqual(reentered.screenFiles, [report], "follow-up report.txt recovered into destination")
            XCTAssertEqual(reentered.screenOutbox, [StubPending(clientId: pending.firstMessageClientId, text: "first")])
        }

        // Mode 2: writeFails IMMEDIATELY after outbox write (even BEFORE markFirstMessageEnqueued could write disk!) ->
        // restart discovers firstMessageClientId in outbox-demo and completes handoff without re-queuing batch 1.
        do {
            let dir = FileManager.default.temporaryDirectory.appendingPathComponent("catcafe-handoff-early-\(UUID().uuidString)")
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            defer {
                try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)
                try? FileManager.default.removeItem(at: dir)
            }
            let disk = DiskStore(directory: dir)
            var source = NewConversationCopies(disk: disk)
            XCTAssertTrue(source.saveEditor(sessionId: "s1", text: "first", pictures: [], files: []))
            let pending = try XCTUnwrap(source.beginCreation(editorSessionId: "s1", preferredCats: ["demo"], expectTo: ["demo"]))
            XCTAssertTrue(source.saveEditor(sessionId: "s1", text: "followup", pictures: [], files: [report]))

            var dest = UnsentCopies<StubPending>(disk: disk, conversationId: "demo")
            XCTAssertTrue(dest.add(toOutbox: [StubPending(clientId: pending.firstMessageClientId, text: pending.text)]))

            // Lock immediately BEFORE checkpoint write and destination follow-up writes!
            try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: dir.path)
            let checkpoint = try XCTUnwrap(source.markFirstMessageEnqueued(requestId: pending.requestId, conversationId: "demo"))
            XCTAssertFalse(dest.saveFiles(checkpoint.followUp.files))
            XCTAssertFalse(dest.saveDraft(PendingDraft(text: checkpoint.followUp.text, revision: 0)))
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)

            let recovered = NewConversationCopies(disk: disk)
            let reentered = UnsentCopies<StubPending>(disk: disk, conversationId: "demo")
            XCTAssertEqual(recovered.screen.text, "")
            XCTAssertEqual(reentered.screenDraft?.text, "followup")
            XCTAssertEqual(reentered.screenFiles, [report])
            XCTAssertEqual(reentered.screenOutbox.count, 1)
        }

        // Mode 3: cannotRemove -> destination wrote both outbox & follow-up, only clearing new-conversation-draft failed;
        // restart must NOT bring batch 1 back to New Conversation and must NOT duplicate follow-up in destination.
        do {
            let dir = FileManager.default.temporaryDirectory.appendingPathComponent("catcafe-handoff-cr-\(UUID().uuidString)")
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            defer {
                try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)
                try? FileManager.default.removeItem(at: dir)
            }
            let disk = DiskStore(directory: dir)
            var source = NewConversationCopies(disk: disk)
            XCTAssertTrue(source.saveEditor(sessionId: "s1", text: "first", pictures: [], files: []))
            let pending = try XCTUnwrap(source.beginCreation(editorSessionId: "s1", preferredCats: ["demo"], expectTo: ["demo"]))
            XCTAssertTrue(source.saveEditor(sessionId: "s1", text: "followup", pictures: [], files: [report]))

            var dest = UnsentCopies<StubPending>(disk: disk, conversationId: "demo")
            XCTAssertTrue(dest.add(toOutbox: [StubPending(clientId: pending.firstMessageClientId, text: pending.text)]))
            let checkpoint = try XCTUnwrap(source.markFirstMessageEnqueued(requestId: pending.requestId, conversationId: "demo"))
            XCTAssertTrue(dest.saveFiles(checkpoint.followUp.files))
            XCTAssertTrue(dest.saveDraft(PendingDraft(text: checkpoint.followUp.text, revision: 0)))
            XCTAssertTrue(dest.composerSaved)

            // Lock folder right before removing source draft -> source removal fails cleanly.
            try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: dir.path)
            XCTAssertFalse(source.finishCreation(requestId: pending.requestId))
            XCTAssertTrue(source.failing)
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)

            // Restart must clean up source without restoring "first" or duplicating "followup"/report.txt!
            let recovered = NewConversationCopies(disk: disk)
            let reentered = UnsentCopies<StubPending>(disk: disk, conversationId: "demo")
            XCTAssertEqual(recovered.screen.text, "", "already-enqueued first message must never reappear in New Conversation")
            XCTAssertTrue(recovered.screen.files.isEmpty)
            XCTAssertTrue(recovered.screen.isEmpty)
            XCTAssertEqual(reentered.screenDraft?.text, "followup", "follow-up text must not be duplicated")
            XCTAssertEqual(reentered.screenFiles, [report], "follow-up file must not be duplicated")
            XCTAssertEqual(reentered.screenOutbox, [StubPending(clientId: pending.firstMessageClientId, text: "first")])
        }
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
