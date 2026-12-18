import Foundation
import XCTest
@testable import CatCafeKit

/// Pairing again (for one, to move from the LAN onto a tunnel) unpairs first. Each pairing has its own folder and
/// nothing moves between folders: the same Mac finds everything where he left it, another Mac (or the same Mac with a
/// renewed certificate) never gets it, and it stays readable there. A pairing starts only once its folder is written,
/// and an old build's draft leaves its file only once its words are in the composer. Nothing here deletes his words.
final class PairAgainKeepsUnsentTests: XCTestCase {
    private let macA = String(repeating: "ab", count: 32)
    private let macB = String(repeating: "cd", count: 32)
    /// Mac A after its certificate was renewed: same Mac, same conversations, another fingerprint.
    private let macARenewed = String(repeating: "ef", count: 32)
    private var base: URL!
    private var folders: PairingFolders!
    private var lockedPaths: [String] = []

    override func setUpWithError() throws {
        base = FileManager.default.temporaryDirectory.appendingPathComponent("pair-again-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        folders = PairingFolders(base: base)
    }

    override func tearDownWithError() throws {
        for path in lockedPaths { try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: path) }
        try? FileManager.default.removeItem(at: base)
    }

    /// Takes a permission away to make the real file call fail; tearDown gives it back.
    private func lock(_ url: URL, _ mode: Int) throws {
        lockedPaths.append(url.path)
        try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: url.path)
    }

    /// A conversation in the state the bug report describes: a draft the host does not have, a send not confirmed
    /// (with a picture), a picture waiting in the composer, an old build's draft; plus copies of what the Mac has.
    private func fillWithUnsentWork(_ disk: DiskStore, tag: String = "") {
        disk.write(Data(#"{"text":"还没存到 Mac 的半句话\#(tag)","revision":3}"#.utf8), key: LocalKeys.pendingDraft("thread_a"))
        disk.write(Data(#"[{"clientId":"5f0c","text":"发出去还没确认\#(tag)","images":[{"type":"image/png","data":"iVBO"}]}]"#.utf8), key: LocalKeys.outbox("thread_a"))
        disk.write(Data(#"[{"type":"image/jpeg","data":"/9j/"}]"#.utf8), key: LocalKeys.pictures("thread_b"))
        disk.write(Data("old local draft\(tag)".utf8), key: LocalKeys.legacyDraft("thread_c"))
        disk.write(Data(#"{"stars":[]}"#.utf8), key: "home.json")
        disk.write(Data(#"{"messages":[]}"#.utf8), key: "conversation-thread_a")
    }

    private let unsentKeys = [LocalKeys.pendingDraft("thread_a"), LocalKeys.outbox("thread_a"), LocalKeys.pictures("thread_b"), LocalKeys.legacyDraft("thread_c")]

    private func snapshot(_ disk: DiskStore) -> [String: Data?] {
        Dictionary(uniqueKeysWithValues: unsentKeys.map { ($0, disk.read(key: $0)) })
    }

    private func assertHolds(_ disk: DiskStore, _ expected: [String: Data?], file: StaticString = #filePath, line: UInt = #line) {
        for (key, value) in expected { XCTAssertEqual(disk.read(key: key), value, key, file: file, line: line) }
    }

    private func close(_ disk: DiskStore, _ fingerprint: String, titles: [String: String] = [:]) -> Bool {
        folders.close(disk, fingerprint: fingerprint, macName: "home-mac", titles: titles)
    }

    /// Pairing with a Mac, as `AppModel.pair` does before asking it.
    private func pair(_ fingerprint: String) throws -> DiskStore {
        try folders.open(for: fingerprint, macName: "home-mac")
    }

    private func buffer(_ disk: DiskStore, _ id: String) -> PendingDraft? {
        disk.read(PendingDraft.self, key: LocalKeys.pendingDraft(id))
    }

    // MARK: Whose words are where

    func testMovingFromTheLanToTheTunnelOfTheSameMacFindsEverythingWhereItWas() throws {
        let lan = try PairingLink(parsing: "catcafe://pair?v=1&h=home-mac.local&ip=192.168.1.20&p=48124&fp=\(macA)&c=a")
        let tunnel = try PairingLink(parsing: "catcafe://pair?v=1&pub=mobile.example.com&p=48124&fp=\(macA)&c=b")
        let first = try pair(lan.endpoint.fingerprint)
        fillWithUnsentWork(first)
        let before = snapshot(first)

        XCTAssertTrue(close(first, lan.endpoint.fingerprint))
        let again = try pair(tunnel.endpoint.fingerprint)
        XCTAssertEqual(again.directory, first.directory)
        assertHolds(again, before)
        // The copies of what the Mac has are read again from it, not kept.
        XCTAssertNil(again.read(key: "home.json"))
        XCTAssertNil(again.read(key: "conversation-thread_a"))
        XCTAssertTrue(folders.earlier(excluding: again).isEmpty, "the current pairing is not an earlier one")
    }

    func testAnotherMacInBetweenNeitherSeesNorTouchesThem() throws {
        let a = try pair(macA)
        fillWithUnsentWork(a)
        let fromA = snapshot(a)
        _ = close(a, macA)

        let b = try pair(macB)
        for key in unsentKeys { XCTAssertNil(b.read(key: key), "B's store holds nothing of A: \(key)") }
        fillWithUnsentWork(b, tag: " (B)")
        let fromB = snapshot(b)
        XCTAssertEqual(folders.earlier(excluding: b).map(\.fileNames), [unsentKeys.sorted()], "A's words are listed while on B")
        _ = close(b, macB)

        let backOnA = try pair(macA)
        assertHolds(backOnA, fromA)
        assertHolds(DiskStore(directory: folders.folder(for: macB)), fromB)
    }

    func testTheSameMacWithARenewedCertificateShowsThemReadOnly() throws {
        let a = try pair(macA)
        fillWithUnsentWork(a)
        let before = snapshot(a)
        XCTAssertTrue(close(a, macA, titles: ["thread_a": "阳台种菜"]))

        let renewed = try pair(macARenewed)
        for key in unsentKeys { XCTAssertNil(renewed.read(key: key), "nothing comes in by itself: \(key)") }
        let earlier = try XCTUnwrap(folders.earlier(excluding: renewed).first)
        XCTAssertEqual(earlier.macName, "home-mac")
        XCTAssertEqual(earlier.titles["thread_a"], "阳台种菜", "titles as that Mac had them")
        XCTAssertNotNil(earlier.closedAt)
        XCTAssertEqual(earlier.fileNames, unsentKeys.sorted())
        for key in unsentKeys { XCTAssertEqual(earlier.read(key), before[key] ?? nil, key) }

        // Showing them changes nothing, in either folder.
        assertHolds(DiskStore(directory: folders.folder(for: macA)), before)
    }

    func testAPairingTheMacRefusesLeavesTheFolderListedAsBefore() throws {
        let a = try pair(macA)
        fillWithUnsentWork(a)
        XCTAssertTrue(close(a, macA, titles: ["thread_a": "阳台种菜"]))
        let shown = try XCTUnwrap(folders.earlier(excluding: try pair(macB)).first)
        _ = try pair(macA) // the folder is opened before asking the Mac, which then refuses (an expired code)
        let after = try XCTUnwrap(folders.earlier(excluding: folders.unpairedStore).first { $0.id == macA })
        XCTAssertEqual(after.closedAt, shown.closedAt)
        XCTAssertEqual(after.titles, ["thread_a": "阳台种菜"])
    }

    func testUnpairingWithNothingUnsentLeavesNothingListed() throws {
        let a = try pair(macA)
        a.write(Data("{}".utf8), key: "home.json")
        XCTAssertTrue(close(a, macA))
        XCTAssertTrue(folders.earlier(excluding: try pair(macB)).isEmpty)
    }

    // MARK: Opening a conversation with an old build's draft

    func testAnOldAndANewDraftOfOneConversationBothReachTheComposerAfterAToBToA() throws {
        let a = try pair(macA)
        a.write(Data("旧版草稿".utf8), key: LocalKeys.legacyDraft("thread_a"))
        a.write(PendingDraft(text: "新版草稿", revision: 3, savedText: "电脑上的"), key: LocalKeys.pendingDraft("thread_a"))
        _ = close(a, macA)
        _ = close(try pair(macB), macB)

        let backOnA = try pair(macA)
        XCTAssertTrue(PendingDraft.moveLegacy(of: "thread_a", in: backOnA)) // opening the conversation
        let composer = try XCTUnwrap(buffer(backOnA, "thread_a"))
        XCTAssertEqual(composer.text, "新版草稿\n\n旧版草稿", "both, the newer first")
        XCTAssertEqual(composer.revision, 3, "still over the host revision the newer edit saw")
        XCTAssertEqual(composer.savedText, "电脑上的")
        XCTAssertNil(backOnA.read(key: LocalKeys.legacyDraft("thread_a")))
        // Opening it again changes nothing.
        XCTAssertTrue(PendingDraft.moveLegacy(of: "thread_a", in: backOnA))
        XCTAssertEqual(buffer(backOnA, "thread_a")?.text, "新版草稿\n\n旧版草稿")
    }

    func testAnOldDraftAloneBecomesTheComposer() throws {
        let a = try pair(macA)
        a.write(Data("只有旧版".utf8), key: LocalKeys.legacyDraft("thread_a"))
        XCTAssertTrue(PendingDraft.moveLegacy(of: "thread_a", in: a))
        XCTAssertEqual(buffer(a, "thread_a"), PendingDraft(text: "只有旧版", revision: 0))
        XCTAssertNil(a.read(key: LocalKeys.legacyDraft("thread_a")))
    }

    func testOldWordsAlreadyInTheComposerAreNotRepeated() throws {
        let a = try pair(macA)
        a.write(Data("一样的话".utf8), key: LocalKeys.legacyDraft("thread_a"))
        a.write(PendingDraft(text: "一样的话，又补了半句", revision: 2), key: LocalKeys.pendingDraft("thread_a"))
        XCTAssertTrue(PendingDraft.moveLegacy(of: "thread_a", in: a))
        XCTAssertEqual(buffer(a, "thread_a")?.text, "一样的话，又补了半句")
        XCTAssertNil(a.read(key: LocalKeys.legacyDraft("thread_a")))
    }

    func testAnOldDraftStaysWhenItsWordsCannotBeWritten() throws {
        let a = try pair(macA)
        a.write(Data("旧版草稿".utf8), key: LocalKeys.legacyDraft("thread_a"))
        a.write(Data("另一段旧版".utf8), key: LocalKeys.legacyDraft("thread_b"))
        a.write(PendingDraft(text: "新版草稿", revision: 3), key: LocalKeys.pendingDraft("thread_b"))
        try lock(a.directory, 0o555) // nothing in it can be written or removed

        XCTAssertFalse(PendingDraft.moveLegacy(of: "thread_a", in: a))
        XCTAssertEqual(a.read(key: LocalKeys.legacyDraft("thread_a")), Data("旧版草稿".utf8))
        XCTAssertNil(a.read(key: LocalKeys.pendingDraft("thread_a")))
        XCTAssertFalse(PendingDraft.moveLegacy(of: "thread_b", in: a))
        XCTAssertEqual(a.read(key: LocalKeys.legacyDraft("thread_b")), Data("另一段旧版".utf8))
        XCTAssertEqual(buffer(a, "thread_b")?.text, "新版草稿")
    }

    func testAComposerBufferThatCannotBeReadLeavesBothFiles() throws {
        let a = try pair(macA)
        a.write(Data("旧版草稿".utf8), key: LocalKeys.legacyDraft("thread_a"))
        a.write(Data("not json".utf8), key: LocalKeys.pendingDraft("thread_a"))
        XCTAssertFalse(PendingDraft.moveLegacy(of: "thread_a", in: a))
        XCTAssertEqual(a.read(key: LocalKeys.legacyDraft("thread_a")), Data("旧版草稿".utf8))
        XCTAssertEqual(a.read(key: LocalKeys.pendingDraft("thread_a")), Data("not json".utf8))
    }

    func testANewerDraftThereButUnreadableIsNotWrittenOverByAnOldOne() throws {
        let a = try pair(macA)
        a.write(Data("旧版草稿".utf8), key: LocalKeys.legacyDraft("thread_a"))
        a.write(PendingDraft(text: "新版原话", revision: 3), key: LocalKeys.pendingDraft("thread_a"))
        let bufferFile = a.directory.appendingPathComponent(LocalKeys.pendingDraft("thread_a"))
        try lock(bufferFile, 0o000) // there but unreadable; the folder can still be written

        XCTAssertFalse(PendingDraft.moveLegacy(of: "thread_a", in: a), "not reported as moved")
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: bufferFile.path)
        XCTAssertEqual(buffer(a, "thread_a")?.text, "新版原话")
        XCTAssertEqual(a.read(key: LocalKeys.legacyDraft("thread_a")), Data("旧版草稿".utf8))
    }

    func testAnOldDraftThatCannotBeReadIsLeftAndNotReportedGone() throws {
        let a = try pair(macA)
        a.write(Data("旧版草稿".utf8), key: LocalKeys.legacyDraft("thread_a"))
        let legacyFile = a.directory.appendingPathComponent(LocalKeys.legacyDraft("thread_a"))
        try lock(legacyFile, 0o000)

        XCTAssertFalse(PendingDraft.moveLegacy(of: "thread_a", in: a))
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: legacyFile.path)
        XCTAssertEqual(a.read(key: LocalKeys.legacyDraft("thread_a")), Data("旧版草稿".utf8))
        XCTAssertNil(a.read(key: LocalKeys.pendingDraft("thread_a")))
    }

    // MARK: A file step fails

    func testCopiesThatCannotBeDeletedCostNothingAndReachNoOtherPairing() throws {
        let a = try pair(macA)
        fillWithUnsentWork(a)
        let before = snapshot(a)
        try lock(a.directory, 0o555) // no file in it can be removed

        XCTAssertFalse(close(a, macA), "reported, not hidden")
        assertHolds(a, before)
        let b = try pair(macB)
        XCTAssertNil(b.read(key: "home.json"), "the old copies stay in A's folder only")
        XCTAssertNil(b.read(key: "conversation-thread_a"))
    }

    func testAPairingWhoseFolderCannotBeWrittenDoesNotStartAndCanBeTriedAgain() throws {
        _ = folders.atLaunch(saved: nil)
        try lock(folders.root, 0o555) // no pairing folder can be made
        XCTAssertThrowsError(try pair(macB)) { XCTAssertEqual($0 as? PairingFolders.CannotWrite, PairingFolders.CannotWrite()) }
        XCTAssertFalse(FileManager.default.fileExists(atPath: folders.folder(for: macB).path))

        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: folders.root.path)
        let b = try pair(macB)
        XCTAssertTrue(b.write(PendingDraft(text: "离线写的", revision: 0), key: LocalKeys.pendingDraft("thread_a")))
        XCTAssertEqual(buffer(DiskStore(directory: folders.folder(for: macB)), "thread_a")?.text, "离线写的")
    }

    func testNothingCanBePairedBeforeThisLayoutCanBeWritten() throws {
        try lock(base, 0o555) // not even the folders' root can be made
        _ = folders.atLaunch(saved: nil)
        XCTAssertThrowsError(try pair(macB))
    }

    func testAFailedPairingAndARelaunchNeverGiveAnOldStoreOfUnknownOwnerToThatMac() throws {
        let old = DiskStore(directory: folders.legacy)
        fillWithUnsentWork(old)
        let before = snapshot(old)
        _ = folders.atLaunch(saved: nil) // this layout's first launch, unpaired: the old store's Mac is not known
        try lock(folders.root, 0o555)
        XCTAssertThrowsError(try pair(macB))
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: folders.root.path)

        // Relaunching with B saved (as if the pairing had been saved anyway): B never gets the old store.
        let b = folders.atLaunch(saved: macB)
        XCTAssertEqual(b.directory.standardizedFileURL, folders.folder(for: macB).standardizedFileURL)
        for key in unsentKeys { XCTAssertNil(b.read(key: key), key) }
        assertHolds(old, before)
        let earlier = try XCTUnwrap(folders.earlier(excluding: b).first)
        XCTAssertEqual(earlier.id, "CatCafe")
        XCTAssertNil(earlier.macName)
    }

    // MARK: The store of builds before folders

    func testTheFirstLaunchPairedRecordsAndTakesOverTheOldStore() throws {
        let old = DiskStore(directory: folders.legacy)
        fillWithUnsentWork(old)
        let before = snapshot(old)

        let a = folders.atLaunch(saved: macA)
        XCTAssertEqual(a.directory.lastPathComponent, macA)
        assertHolds(a, before)
        XCTAssertFalse(FileManager.default.fileExists(atPath: folders.legacy.path), "moved by one rename, nothing left behind")
        XCTAssertEqual(folders.atLaunch(saved: macA).directory, a.directory)
    }

    func testWhenTheOldStoreCannotBeMarkedItIsUsedWhereItIsUntilItCan() throws {
        let old = DiskStore(directory: folders.legacy)
        fillWithUnsentWork(old)
        let before = snapshot(old)
        try lock(folders.legacy, 0o555) // its record cannot be written

        XCTAssertEqual(folders.atLaunch(saved: macA).directory.standardizedFileURL, folders.legacy.standardizedFileURL)
        XCTAssertFalse(FileManager.default.fileExists(atPath: folders.layoutMark.path), "the next launch tries again")

        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: folders.legacy.path)
        let a = folders.atLaunch(saved: macA)
        XCTAssertEqual(a.directory.lastPathComponent, macA)
        assertHolds(a, before)
    }

    func testWhenTheRenameFailsTheOldStoreIsUsedWhereItIsAndTakenOverLater() throws {
        let old = DiskStore(directory: folders.legacy)
        fillWithUnsentWork(old)
        let before = snapshot(old)
        try lock(base, 0o555) // no folder can be made or moved here

        let inPlace = folders.atLaunch(saved: macA)
        XCTAssertEqual(inPlace.directory.standardizedFileURL, folders.legacy.standardizedFileURL)
        assertHolds(inPlace, before)

        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: base.path)
        let a = folders.atLaunch(saved: macA)
        XCTAssertEqual(a.directory.lastPathComponent, macA)
        assertHolds(a, before)
    }

    func testAnOldStoreOfUnknownOwnerIsNeverTakenByAnotherMac() throws {
        let old = DiskStore(directory: folders.legacy)
        fillWithUnsentWork(old)
        let before = snapshot(old)
        _ = folders.atLaunch(saved: nil)

        let b = try pair(macB)
        for key in unsentKeys { XCTAssertNil(b.read(key: key), key) }
        XCTAssertEqual(folders.atLaunch(saved: macB).directory, b.directory, "nor on its next launch")
        let earlier = try XCTUnwrap(folders.earlier(excluding: b).first)
        XCTAssertEqual(earlier.id, "CatCafe")
        XCTAssertNil(earlier.macName)
        assertHolds(old, before)
    }

    func testAnOldStoreClosedForAMacIsTakenBackByThatMac() throws {
        let old = DiskStore(directory: folders.legacy)
        fillWithUnsentWork(old)
        let before = snapshot(old)
        _ = close(old, macA) // the rename had failed, then he unpaired
        _ = folders.atLaunch(saved: nil)

        XCTAssertNil(try pair(macB).read(key: LocalKeys.pendingDraft("thread_a")))
        let a = try pair(macA)
        XCTAssertEqual(a.directory.standardizedFileURL, folders.legacy.standardizedFileURL, "used where it is while the app runs")
        assertHolds(a, before)
        let later = folders.atLaunch(saved: macA)
        XCTAssertEqual(later.directory.lastPathComponent, macA, "taken over at the next launch")
        assertHolds(later, before)
    }

    // MARK: Names

    func testOnlyHisOwnUnsentFilesCount() {
        for name in ["draft-pending-thread_a", "draft-thread_a", "outbox-thread_a", "pictures-thread_a"] {
            XCTAssertTrue(LocalKeys.isUnsent(fileName: name), name)
        }
        for name in ["home.json", "conversation-thread_a", "home-ledger", "avatars", ".pairing.json"] {
            XCTAssertFalse(LocalKeys.isUnsent(fileName: name), name)
        }
    }

    func testAnUnsentFileSaysWhatItHoldsAndForWhichConversation() {
        XCTAssertEqual(LocalKeys.Unsent(fileName: "draft-pending-thread_a"), .pendingDraft(conversationId: "thread_a"))
        XCTAssertEqual(LocalKeys.Unsent(fileName: "draft-thread_a"), .legacyDraft(conversationId: "thread_a"))
        XCTAssertEqual(LocalKeys.Unsent(fileName: "outbox-thread_a"), .outbox(conversationId: "thread_a"))
        XCTAssertEqual(LocalKeys.Unsent(fileName: "pictures-thread_a")?.conversationId, "thread_a")
        XCTAssertNil(LocalKeys.Unsent(fileName: "home.json"))
        XCTAssertNil(LocalKeys.Unsent(fileName: "outbox-"))
    }

    // MARK: What the phone could not write when the pairing ends

    private struct Sent: Codable, Equatable, Sendable {
        var id: String
        var text: String
    }

    /// The old draft on disk, the new one not written (no room), room again, then unpairing and pairing the same Mac.
    func testWordsOnlyOnTheScreenAreWrittenAsThePairingEndsWhenThePhoneCanByThen() throws {
        let a = try pair(macA)
        var copies = UnsentCopies<Sent>(disk: a, conversationId: "thread_a")
        XCTAssertTrue(copies.saveDraft(PendingDraft(text: "旧稿", revision: 1)))
        try lock(a.directory, 0o555)
        XCTAssertFalse(copies.saveDraft(PendingDraft(text: "新稿", revision: 1)))
        try lock(a.directory, 0o755)

        var held = HeldCopies<Sent>()
        held.letGo(copies) // the conversation is let go as the pairing ends
        XCTAssertTrue(held.isEmpty, "written as it was let go: nothing left to keep")
        XCTAssertTrue(close(a, macA))
        let again = try pair(macA)
        XCTAssertEqual(buffer(again, "thread_a")?.text, "新稿")
    }

    /// The Mac stops knowing the phone while the phone has no room: the words stay with the app and are written once
    /// the phone can (the app becoming active retries).
    func testWordsThePhoneCannotWriteAsThePairingEndsAreKeptAndWrittenOnceItCan() throws {
        let a = try pair(macA)
        var copies = UnsentCopies<Sent>(disk: a, conversationId: "thread_a")
        XCTAssertTrue(copies.saveDraft(PendingDraft(text: "旧稿", revision: 1)))
        XCTAssertTrue(copies.add(toOutbox: [Sent(id: "m1", text: "没确认的")]))
        try lock(a.directory, 0o555)
        XCTAssertFalse(copies.saveDraft(PendingDraft(text: "新稿", revision: 1)))
        XCTAssertFalse(copies.saveOutbox([]), "confirmed meanwhile: the outbox file cannot be emptied either")

        var held = HeldCopies<Sent>()
        held.letGo(copies)
        XCTAssertFalse(held.isEmpty, "kept by the app")
        close(a, macA)
        held.retry()
        XCTAssertFalse(held.isEmpty, "still no room")
        XCTAssertEqual(buffer(a, "thread_a")?.text, "旧稿")

        try lock(a.directory, 0o755)
        held.retry()
        XCTAssertTrue(held.isEmpty)
        XCTAssertEqual(buffer(a, "thread_a")?.text, "新稿")
        XCTAssertNil(a.read(key: LocalKeys.outbox("thread_a")))
    }

    /// Kept words come back to the screen when the conversation opens again in the same folder, not what is on disk.
    func testWordsKeptAsThePairingEndedAreOnTheScreenWhenTheSameMacIsPairedAgain() throws {
        let a = try pair(macA)
        var copies = UnsentCopies<Sent>(disk: a, conversationId: "thread_a")
        XCTAssertTrue(copies.saveDraft(PendingDraft(text: "旧稿", revision: 1)))
        try lock(a.directory, 0o555)
        XCTAssertFalse(copies.saveDraft(PendingDraft(text: "新稿", revision: 1)))
        var held = HeldCopies<Sent>()
        held.letGo(copies)
        try lock(a.directory, 0o755)

        let b = try pair(macB)
        XCTAssertNil(held.take(folder: b.directory, conversationId: "thread_a"), "another Mac's conversation of that id gets nothing")
        let again = try pair(macA)
        var reopened = try XCTUnwrap(held.take(folder: again.directory, conversationId: "thread_a"))
        XCTAssertEqual(reopened.screenDraft?.text, "新稿", "the screen as he left it")
        XCTAssertTrue(reopened.retry())
        XCTAssertEqual(buffer(again, "thread_a")?.text, "新稿")
    }

    /// Kept words beside a file that could not be read: once it can be, both are written, nothing over the other.
    func testKeptWordsBesideAFileThatCouldNotBeReadAreWrittenWithItOnceItCanBe() throws {
        let a = try pair(macA)
        a.write(PendingDraft(text: "读不出时的旧稿", revision: 2), key: LocalKeys.pendingDraft("thread_a"))
        let file = a.directory.appendingPathComponent(LocalKeys.pendingDraft("thread_a"))
        try lock(file, 0o000)
        var copies = UnsentCopies<Sent>(disk: a, conversationId: "thread_a")
        XCTAssertFalse(copies.saveDraft(PendingDraft(text: "屏幕上新写的", revision: 2)))
        var held = HeldCopies<Sent>()
        held.letGo(copies)
        XCTAssertFalse(held.isEmpty)

        try lock(file, 0o644)
        held.retry()
        XCTAssertTrue(held.isEmpty)
        XCTAssertEqual(buffer(a, "thread_a")?.text, "屏幕上新写的\n\n读不出时的旧稿")
    }

    /// The old store used where it is (its rename failed at launch). While the app runs it is never moved, so what is
    /// still addressed to it lands in the folder the pairing reads: new words the phone could not write, kept as the
    /// Mac forgot the phone, and a picture ready only after the conversation was let go. Pairing the same Mac again
    /// uses it where it is; a later launch, before anything refers to a folder, takes it over with all of that.
    func testTheOldStoreUsedWhereItIsIsMovedOnlyAtALaterLaunch() throws {
        let old = DiskStore(directory: folders.legacy)
        old.write(PendingDraft(text: "旧稿", revision: 1), key: LocalKeys.pendingDraft("thread_a"))
        try lock(base, 0o555) // the rename fails at launch
        let inPlace = folders.atLaunch(saved: macA)
        XCTAssertEqual(inPlace.directory.standardizedFileURL, folders.legacy.standardizedFileURL)
        try lock(base, 0o755)
        var copies = UnsentCopies<Sent>(disk: inPlace, conversationId: "thread_a")
        try lock(folders.legacy, 0o555)
        XCTAssertFalse(copies.saveDraft(PendingDraft(text: "新稿", revision: 1)))
        var held = HeldCopies<Sent>()
        held.letGo(copies)
        close(inPlace, macA)
        try lock(folders.legacy, 0o755)

        let again = try pair(macA)
        XCTAssertEqual(again.directory.standardizedFileURL, inPlace.directory.standardizedFileURL, "used where it is")
        let reopened = try XCTUnwrap(held.take(folder: again.directory, conversationId: "thread_a"))
        XCTAssertEqual(reopened.screenDraft?.text, "新稿", "the screen as he left it")
        held.letGo(reopened)
        XCTAssertTrue(held.isEmpty)
        XCTAssertEqual(buffer(again, "thread_a")?.text, "新稿")
        // A picture ready only now, sent to the folder its conversation was opened in before the pairing ended.
        let picture = OutgoingImage(type: "image/png", data: Data([1, 2, 3]))
        var late = UnsentCopies<Sent>(disk: DiskStore(directory: inPlace.directory), conversationId: "thread_b")
        XCTAssertTrue(late.savePictures(late.screenPictures + [picture]))
        XCTAssertEqual(UnsentCopies<Sent>(disk: again, conversationId: "thread_b").screenPictures, [picture], "where this pairing reads")

        let later = folders.atLaunch(saved: macA)
        XCTAssertEqual(later.directory.lastPathComponent, macA, "taken over at a later launch")
        XCTAssertFalse(FileManager.default.fileExists(atPath: folders.legacy.path))
        XCTAssertEqual(buffer(later, "thread_a")?.text, "新稿")
        XCTAssertEqual(UnsentCopies<Sent>(disk: later, conversationId: "thread_b").screenPictures, [picture])
    }

    func testAFileSetAsideIsKeptOnUnpairingAndNotListed() throws {
        let a = try pair(macA)
        a.write(Data("written by a build this one cannot read".utf8), key: LocalKeys.pendingDraft("thread_a"))
        XCTAssertEqual(UnsentCopies<Sent>(disk: a, conversationId: "thread_a").setAside, [.draft])
        XCTAssertTrue(close(a, macA))
        let names = try FileManager.default.contentsOfDirectory(atPath: a.directory.path)
        XCTAssertEqual(names.filter { $0.hasPrefix("unreadable-") }.count, 1, "kept")
        let b = try pair(macB)
        XCTAssertTrue(folders.earlier(excluding: b).isEmpty, "nothing of his there to show")
    }
}
