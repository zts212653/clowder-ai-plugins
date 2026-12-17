import Foundation
import XCTest
@testable import CatCafeKit

/// Pairing again (for one, to move from the LAN onto a tunnel) unpairs first. Each pairing has its own folder and
/// nothing moves between folders: the same Mac finds everything where he left it, another Mac (or the same Mac with a
/// renewed certificate) never gets it, and it stays readable there. Nothing here deletes his words.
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

    // MARK: Whose words are where

    func testMovingFromTheLanToTheTunnelOfTheSameMacFindsEverythingWhereItWas() throws {
        let lan = try PairingLink(parsing: "catcafe://pair?v=1&h=home-mac.local&ip=192.168.1.20&p=48124&fp=\(macA)&c=a")
        let tunnel = try PairingLink(parsing: "catcafe://pair?v=1&pub=mobile.example.com&p=48124&fp=\(macA)&c=b")
        let first = folders.store(for: lan.endpoint.fingerprint)
        fillWithUnsentWork(first)
        let before = snapshot(first)

        XCTAssertTrue(close(first, lan.endpoint.fingerprint))
        let again = folders.store(for: tunnel.endpoint.fingerprint)
        XCTAssertEqual(again.directory, first.directory)
        assertHolds(again, before)
        // The copies of what the Mac has are read again from it, not kept.
        XCTAssertNil(again.read(key: "home.json"))
        XCTAssertNil(again.read(key: "conversation-thread_a"))
        XCTAssertTrue(folders.earlier(excluding: again).isEmpty, "the current pairing is not an earlier one")
    }

    func testAnotherMacInBetweenNeitherSeesNorTouchesThem() throws {
        let a = folders.store(for: macA)
        fillWithUnsentWork(a)
        let fromA = snapshot(a)
        _ = close(a, macA)

        let b = folders.store(for: macB)
        for key in unsentKeys { XCTAssertNil(b.read(key: key), "B's store holds nothing of A: \(key)") }
        fillWithUnsentWork(b, tag: " (B)")
        let fromB = snapshot(b)
        XCTAssertEqual(folders.earlier(excluding: b).map(\.fileNames), [unsentKeys.sorted()], "A's words are listed while on B")
        _ = close(b, macB)

        let backOnA = folders.store(for: macA)
        assertHolds(backOnA, fromA)
        assertHolds(folders.store(for: macB), fromB)
    }

    func testTheSameMacWithARenewedCertificateShowsThemReadOnly() throws {
        let a = folders.store(for: macA)
        fillWithUnsentWork(a)
        let before = snapshot(a)
        XCTAssertTrue(close(a, macA, titles: ["thread_a": "阳台种菜"]))

        let renewed = folders.store(for: macARenewed)
        for key in unsentKeys { XCTAssertNil(renewed.read(key: key), "nothing comes in by itself: \(key)") }
        let earlier = try XCTUnwrap(folders.earlier(excluding: renewed).first)
        XCTAssertEqual(earlier.macName, "home-mac")
        XCTAssertEqual(earlier.titles["thread_a"], "阳台种菜", "titles as that Mac had them")
        XCTAssertNotNil(earlier.closedAt)
        XCTAssertEqual(earlier.fileNames, unsentKeys.sorted())
        for key in unsentKeys { XCTAssertEqual(earlier.read(key), before[key] ?? nil, key) }

        // Showing them changes nothing, in either folder.
        assertHolds(folders.store(for: macA), before)
    }

    func testBothDraftFormatsOfOneConversationStayTogether() throws {
        // An old build's draft and a newer unsynced one in the same conversation: one folder holds both, untouched.
        let a = folders.store(for: macA)
        a.write(Data("旧版草稿".utf8), key: LocalKeys.legacyDraft("thread_a"))
        a.write(Data(#"{"text":"新版草稿","revision":3}"#.utf8), key: LocalKeys.pendingDraft("thread_a"))
        _ = close(a, macA)
        _ = folders.store(for: macB)
        let earlier = try XCTUnwrap(folders.earlier(excluding: folders.store(for: macB)).first)
        XCTAssertEqual(earlier.read(LocalKeys.legacyDraft("thread_a")), Data("旧版草稿".utf8))
        XCTAssertEqual(earlier.read(LocalKeys.pendingDraft("thread_a")), Data(#"{"text":"新版草稿","revision":3}"#.utf8))
    }

    func testUnpairingWithNothingUnsentLeavesNothingListed() throws {
        let a = folders.store(for: macA)
        a.write(Data("{}".utf8), key: "home.json")
        XCTAssertTrue(close(a, macA))
        XCTAssertTrue(folders.earlier(excluding: folders.store(for: macB)).isEmpty)
    }

    // MARK: A file step fails

    func testCopiesThatCannotBeDeletedCostNothingAndReachNoOtherPairing() throws {
        let a = folders.store(for: macA)
        fillWithUnsentWork(a)
        let before = snapshot(a)
        try lock(a.directory, 0o555) // no file in it can be removed

        XCTAssertFalse(close(a, macA), "reported, not hidden")
        assertHolds(a, before)
        let b = folders.store(for: macB)
        XCTAssertNil(b.read(key: "home.json"), "the old copies stay in A's folder only")
        XCTAssertNil(b.read(key: "conversation-thread_a"))
    }

    // MARK: The store of builds before folders

    func testLaunchingPairedTakesOverTheOldSingleStore() throws {
        let old = DiskStore(directory: folders.legacy)
        fillWithUnsentWork(old)
        let before = snapshot(old)

        let a = folders.store(for: macA, adoptingLegacy: true)
        XCTAssertEqual(a.directory.lastPathComponent, macA)
        assertHolds(a, before)
        XCTAssertFalse(FileManager.default.fileExists(atPath: folders.legacy.path), "moved by one rename, nothing left behind")
    }

    func testWhenTheRenameFailsTheOldStoreIsUsedWhereItIs() throws {
        let old = DiskStore(directory: folders.legacy)
        fillWithUnsentWork(old)
        let before = snapshot(old)
        try lock(base, 0o555) // no folder can be made or moved here

        let a = folders.store(for: macA, adoptingLegacy: true)
        XCTAssertEqual(a.directory.standardizedFileURL, folders.legacy.standardizedFileURL)
        assertHolds(a, before)
    }

    func testAnOldStoreOfUnknownOwnerIsNeverTakenByAnotherMac() throws {
        let old = DiskStore(directory: folders.legacy)
        fillWithUnsentWork(old)
        let before = snapshot(old)

        let b = folders.store(for: macB) // pairing, not launching: the old store's Mac is not known
        for key in unsentKeys { XCTAssertNil(b.read(key: key), key) }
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

        XCTAssertNil(folders.store(for: macB).read(key: LocalKeys.pendingDraft("thread_a")))
        let a = folders.store(for: macA)
        XCTAssertEqual(a.directory.lastPathComponent, macA)
        assertHolds(a, before)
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
}
