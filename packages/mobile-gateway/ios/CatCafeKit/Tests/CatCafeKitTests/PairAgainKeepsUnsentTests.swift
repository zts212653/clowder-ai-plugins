import Foundation
import XCTest
@testable import CatCafeKit

/// Pairing again (for one, to move from the LAN onto a tunnel) unpairs first. What he wrote or picked that a Mac may
/// not have yet is kept per unpairing: the same Mac gets it back, another Mac never does by itself, and a set no
/// pairing took back stays until he brings it back or forgets it. A failing file step never costs the only copy.
final class PairAgainKeepsUnsentTests: XCTestCase {
    private let macA = String(repeating: "ab", count: 32)
    private let macB = String(repeating: "cd", count: 32)
    /// Mac A after its certificate was renewed: same Mac, same conversations, another fingerprint.
    private let macARenewed = String(repeating: "ef", count: 32)
    private var root: URL!
    private var disk: DiskStore!
    private var lockedPaths: [String] = []

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("pair-again-\(UUID().uuidString)", isDirectory: true)
        disk = DiskStore(directory: root.appendingPathComponent("CatCafe", isDirectory: true))
    }

    override func tearDownWithError() throws {
        for path in lockedPaths { try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: path) }
        try? FileManager.default.removeItem(at: root)
    }

    /// Takes a permission away to make the real file call fail; tearDown gives it back.
    private func lock(_ url: URL, _ mode: Int) throws {
        lockedPaths.append(url.path)
        try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: url.path)
    }

    private func unlock(_ url: URL) throws {
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: url.path)
    }

    /// A conversation in the state the bug report describes: a draft the host does not have, a send not
    /// confirmed (with a picture), a picture waiting in the composer; plus the copies of what the Mac has.
    private func fillWithUnsentWork() {
        disk.write(Data(#"{"text":"还没存到 Mac 的半句话","revision":3}"#.utf8), key: LocalKeys.pendingDraft("thread_a"))
        disk.write(Data(#"[{"clientId":"5f0c","text":"发出去还没确认","images":[{"type":"image/png","data":"iVBO"}]}]"#.utf8), key: LocalKeys.outbox("thread_a"))
        disk.write(Data(#"[{"type":"image/jpeg","data":"/9j/"}]"#.utf8), key: LocalKeys.pictures("thread_b"))
        disk.write(Data("old local draft".utf8), key: LocalKeys.legacyDraft("thread_c"))
        disk.write(Data(#"{"stars":[]}"#.utf8), key: "home")
        disk.write(Data(#"{"messages":[]}"#.utf8), key: "conversation-thread_a")
    }

    private var unsentKeys: [String] {
        [LocalKeys.pendingDraft("thread_a"), LocalKeys.outbox("thread_a"), LocalKeys.pictures("thread_b"), LocalKeys.legacyDraft("thread_c")]
    }

    private func snapshot() -> [String: Data?] {
        Dictionary(uniqueKeysWithValues: unsentKeys.map { ($0, disk.read(key: $0)) })
    }

    private func assertStoreHolds(_ expected: [String: Data?], file: StaticString = #filePath, line: UInt = #line) {
        for (key, value) in expected { XCTAssertEqual(disk.read(key: key), value, key, file: file, line: line) }
    }

    private var storeIsEmpty: Bool {
        ((try? FileManager.default.contentsOfDirectory(atPath: disk.directory.path)) ?? []).isEmpty
    }

    // MARK: Whose words come back

    func testMovingFromTheLanToTheTunnelOfTheSameMacKeepsDraftsUnsentMessagesAndPictures() throws {
        let lan = try PairingLink(parsing: "catcafe://pair?v=1&h=home-mac.local&ip=192.168.1.20&p=48124&fp=\(macA)&c=a")
        let tunnel = try PairingLink(parsing: "catcafe://pair?v=1&pub=mobile.example.com&p=48124&fp=\(macA)&c=b")
        fillWithUnsentWork()
        let before = snapshot()

        XCTAssertEqual(try disk.setAside(for: lan.endpoint.fingerprint, keeping: LocalKeys.isUnsent(fileName:)), 4)
        // While unpaired nothing is in the store: no conversation shows the old pairing's state.
        XCTAssertTrue(storeIsEmpty)

        XCTAssertEqual(try disk.restoreAside(for: tunnel.endpoint.fingerprint), 4)
        assertStoreHolds(before)
        // The copies of what the Mac has are read again from it, not kept.
        XCTAssertNil(disk.read(key: "home"))
        XCTAssertNil(disk.read(key: "conversation-thread_a"))
        XCTAssertTrue(disk.keptSets().isEmpty, "nothing stays kept once the same Mac took it back")
    }

    func testAnotherMacInBetweenNeitherGetsNorDestroysThem() throws {
        fillWithUnsentWork()
        let fromA = snapshot()
        try disk.setAside(for: macA, keeping: LocalKeys.isUnsent(fileName:))

        // Paired to B: A's words are not brought in, and are still kept, listed as A's.
        XCTAssertEqual(try disk.restoreAside(for: macB), 0)
        for key in unsentKeys { XCTAssertNil(disk.read(key: key), key) }
        XCTAssertEqual(disk.keptSets().map(\.owner), [macA])

        // B gets words of its own, then he goes back to A.
        disk.write(Data(#"{"text":"写给 B 的","revision":1}"#.utf8), key: LocalKeys.pendingDraft("thread_b1"))
        try disk.setAside(for: macB, keeping: LocalKeys.isUnsent(fileName:))
        XCTAssertEqual(Set(disk.keptSets().map(\.owner)), [macA, macB])

        XCTAssertEqual(try disk.restoreAside(for: macA), 4)
        assertStoreHolds(fromA)
        XCTAssertNil(disk.read(key: LocalKeys.pendingDraft("thread_b1")), "B's words do not come to A")
        XCTAssertEqual(disk.keptSets().map(\.owner), [macB], "B's words wait for B")
    }

    func testTheSameMacWithARenewedCertificateFindsThemListedAndCanBringThemBack() throws {
        fillWithUnsentWork()
        let before = snapshot()
        try disk.setAside(for: macA, keeping: LocalKeys.isUnsent(fileName:))

        // The fingerprint changed: nothing comes back by itself, nothing is dropped either.
        XCTAssertEqual(try disk.restoreAside(for: macARenewed), 0)
        let kept = try XCTUnwrap(disk.keptSets().first)
        XCTAssertEqual(kept.owner, macA)
        XCTAssertEqual(kept.fileNames, unsentKeys.sorted())
        XCTAssertEqual(disk.read(fileName: LocalKeys.legacyDraft("thread_c"), in: kept), Data("old local draft".utf8), "he can read what it holds")

        // He brings it back himself.
        XCTAssertEqual(try disk.restore(kept), 4)
        assertStoreHolds(before)
        XCTAssertTrue(disk.keptSets().isEmpty)
    }

    func testBringingASetBackNeverOverwritesNewerWords() throws {
        fillWithUnsentWork()
        try disk.setAside(for: macA, keeping: LocalKeys.isUnsent(fileName:))
        let newer = Data(#"{"text":"续证后新写的","revision":9}"#.utf8)
        disk.write(newer, key: LocalKeys.pendingDraft("thread_a"))

        let kept = try XCTUnwrap(disk.keptSets().first)
        XCTAssertEqual(try disk.restore(kept), 3)
        XCTAssertEqual(disk.read(key: LocalKeys.pendingDraft("thread_a")), newer)
        XCTAssertEqual(disk.keptSets().first?.fileNames, [LocalKeys.pendingDraft("thread_a")], "the older draft stays kept and listed")
    }

    func testTwoSetsOfTheSameMacTheNewerWinsAndTheOlderStaysListed() throws {
        disk.write(Data("older".utf8), key: LocalKeys.legacyDraft("thread_c"))
        try disk.setAside(for: macA, keeping: LocalKeys.isUnsent(fileName:))
        disk.write(Data("newer".utf8), key: LocalKeys.legacyDraft("thread_c"))
        try disk.setAside(for: macA, keeping: LocalKeys.isUnsent(fileName:))

        XCTAssertEqual(try disk.restoreAside(for: macA), 1)
        XCTAssertEqual(disk.read(key: LocalKeys.legacyDraft("thread_c")), Data("newer".utf8))
        let left = try XCTUnwrap(disk.keptSets().first)
        XCTAssertEqual(disk.read(fileName: LocalKeys.legacyDraft("thread_c"), in: left), Data("older".utf8))
    }

    func testAFailedPairingAttemptLeavesThemKeptForTheNextOne() throws {
        fillWithUnsentWork()
        try disk.setAside(for: macA, keeping: LocalKeys.isUnsent(fileName:))
        // A wrong or expired code: pairing throws before anything is restored.
        XCTAssertEqual(disk.keptSets().count, 1)
        XCTAssertEqual(try disk.restoreAside(for: macA), 4)
    }

    func testUnpairingWithNothingUnsentKeepsNothing() throws {
        disk.write(Data("{}".utf8), key: "home")
        XCTAssertEqual(try disk.setAside(for: macA, keeping: LocalKeys.isUnsent(fileName:)), 0)
        XCTAssertTrue(disk.keptSets().isEmpty)
        XCTAssertTrue(storeIsEmpty)
    }

    func testForgettingASetIsHisChoice() throws {
        fillWithUnsentWork()
        try disk.setAside(for: macB, keeping: LocalKeys.isUnsent(fileName:))
        try disk.forget(try XCTUnwrap(disk.keptSets().first))
        XCTAssertTrue(disk.keptSets().isEmpty)
    }

    func testTheStoreRemembersItsMacUntilItIsKept() throws {
        disk.setStoreOwner(macA)
        XCTAssertEqual(disk.storeOwner, macA)
        fillWithUnsentWork()
        try disk.setAside(for: macA, keeping: LocalKeys.isUnsent(fileName:))
        XCTAssertNil(disk.storeOwner)
    }

    // MARK: A file step fails

    func testKeepingFailsWhenTheKeptFolderCannotBeMadeAndTheStoreIsUntouched() throws {
        fillWithUnsentWork()
        let before = snapshot()
        try lock(root, 0o555) // the store's parent: no new sibling folder

        XCTAssertThrowsError(try disk.setAside(for: macA, keeping: LocalKeys.isUnsent(fileName:)))
        assertStoreHolds(before)
        XCTAssertNotNil(disk.read(key: "home"), "nothing at all was removed")
        XCTAssertTrue(disk.keptSets().isEmpty)
    }

    func testKeepingFailsHalfwayAndTheStoreIsUntouched() throws {
        fillWithUnsentWork()
        let before = snapshot()
        // Sorted, the outbox is copied third: two copies succeed before this one fails.
        try lock(disk.directory.appendingPathComponent(LocalKeys.outbox("thread_a")), 0o000)

        XCTAssertThrowsError(try disk.setAside(for: macA, keeping: LocalKeys.isUnsent(fileName:)))
        try unlock(disk.directory.appendingPathComponent(LocalKeys.outbox("thread_a")))
        assertStoreHolds(before)
        XCTAssertTrue(disk.keptSets().isEmpty, "a cut-off copy is no set")
        let leftovers = (try? FileManager.default.contentsOfDirectory(atPath: disk.asideDirectory.path)) ?? []
        XCTAssertTrue(leftovers.isEmpty, "the partial copy is cleared: \(leftovers)")

        // Fixed, trying again keeps everything.
        XCTAssertEqual(try disk.setAside(for: macA, keeping: LocalKeys.isUnsent(fileName:)), 4)
        XCTAssertEqual(try disk.restoreAside(for: macA), 4)
        assertStoreHolds(before)
    }

    func testBringingBackFailsHalfwayKeepsTheRestAndCanBeTriedAgain() throws {
        fillWithUnsentWork()
        let before = snapshot()
        try disk.setAside(for: macA, keeping: LocalKeys.isUnsent(fileName:))
        let kept = try XCTUnwrap(disk.keptSets().first)
        let stuck = disk.asideDirectory.appendingPathComponent(kept.id).appendingPathComponent(LocalKeys.outbox("thread_a"))
        try lock(stuck, 0o000)

        XCTAssertThrowsError(try disk.restoreAside(for: macA))
        XCTAssertEqual(disk.keptSets().first?.fileNames, [LocalKeys.outbox("thread_a"), LocalKeys.pictures("thread_b")])
        XCTAssertNotNil(disk.read(key: LocalKeys.pendingDraft("thread_a")), "what came in before the failure is in")

        try unlock(stuck)
        XCTAssertEqual(try disk.restoreAside(for: macA), 2)
        assertStoreHolds(before)
        XCTAssertTrue(disk.keptSets().isEmpty)
    }

    func testBringingBackIntoAStoreThatCannotBeWrittenKeepsTheWholeSet() throws {
        fillWithUnsentWork()
        try disk.setAside(for: macA, keeping: LocalKeys.isUnsent(fileName:))
        try lock(disk.directory, 0o555)

        XCTAssertThrowsError(try disk.restoreAside(for: macA))
        XCTAssertEqual(disk.keptSets().first?.fileNames, unsentKeys.sorted())
    }

    // MARK: Names

    func testOnlyHisOwnUnsentFilesCount() {
        for name in ["draft-pending-thread_a", "draft-thread_a", "outbox-thread_a", "pictures-thread_a"] {
            XCTAssertTrue(LocalKeys.isUnsent(fileName: name), name)
        }
        for name in ["home", "conversation-thread_a", "home-ledger", "avatars", ".owner", ".restoring-draft-thread_a"] {
            XCTAssertFalse(LocalKeys.isUnsent(fileName: name), name)
        }
    }

    func testAKeptFileSaysWhatItHoldsAndForWhichConversation() {
        XCTAssertEqual(LocalKeys.Unsent(fileName: "draft-pending-thread_a"), .pendingDraft(conversationId: "thread_a"))
        XCTAssertEqual(LocalKeys.Unsent(fileName: "draft-thread_a"), .legacyDraft(conversationId: "thread_a"))
        XCTAssertEqual(LocalKeys.Unsent(fileName: "outbox-thread_a"), .outbox(conversationId: "thread_a"))
        XCTAssertEqual(LocalKeys.Unsent(fileName: "pictures-thread_a")?.conversationId, "thread_a")
        XCTAssertNil(LocalKeys.Unsent(fileName: "home"))
        XCTAssertNil(LocalKeys.Unsent(fileName: "outbox-"))
    }
}
