import Foundation
import XCTest
@testable import CatCafeKit

/// Pairing again (for one, to move from the LAN onto a tunnel) unpairs first. What he wrote or picked that the Mac
/// may not have yet stays aside for that Mac, comes back when he pairs to it again, and never reaches another Mac.
final class PairAgainKeepsUnsentTests: XCTestCase {
    private let sameMac = String(repeating: "ab", count: 32)
    private let otherMac = String(repeating: "cd", count: 32)
    private var root: URL!
    private var disk: DiskStore!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("pair-again-\(UUID().uuidString)", isDirectory: true)
        disk = DiskStore(directory: root.appendingPathComponent("CatCafe", isDirectory: true))
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: root)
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

    func testMovingFromTheLanToTheTunnelOfTheSameMacKeepsDraftsUnsentMessagesAndPictures() throws {
        let lan = try PairingLink(parsing: "catcafe://pair?v=1&h=home-mac.local&ip=192.168.1.20&p=48124&fp=\(sameMac)&c=a")
        let tunnel = try PairingLink(parsing: "catcafe://pair?v=1&pub=mobile.example.com&p=48124&fp=\(sameMac)&c=b")
        fillWithUnsentWork()
        let before = Dictionary(uniqueKeysWithValues: unsentKeys.map { ($0, disk.read(key: $0)) })

        XCTAssertEqual(disk.setAside(for: lan.endpoint.fingerprint, keeping: LocalKeys.isUnsent(fileName:)), 4)
        // While unpaired nothing is in the store: no conversation shows the old pairing's state.
        XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: disk.directory.path).isEmpty)

        disk.removeAll() // pairing empties the store first
        XCTAssertEqual(disk.restoreAside(for: tunnel.endpoint.fingerprint), 4)
        for key in unsentKeys { XCTAssertEqual(disk.read(key: key), before[key] ?? nil, key) }
        // The copies of what the Mac has are read again from it, not kept.
        XCTAssertNil(disk.read(key: "home"))
        XCTAssertNil(disk.read(key: "conversation-thread_a"))
        XCTAssertFalse(FileManager.default.fileExists(atPath: disk.asideDirectory.path), "nothing stays aside once paired")
    }

    func testAnotherMacNeverGetsThem() throws {
        fillWithUnsentWork()
        disk.setAside(for: sameMac, keeping: LocalKeys.isUnsent(fileName:))
        XCTAssertEqual(disk.restoreAside(for: otherMac), 0)
        for key in unsentKeys { XCTAssertNil(disk.read(key: key), key) }
        XCTAssertFalse(FileManager.default.fileExists(atPath: disk.asideDirectory.path))
        // And they are gone for good: pairing back to the first Mac later finds nothing.
        XCTAssertEqual(disk.restoreAside(for: sameMac), 0)
    }

    func testAFailedPairingAttemptLeavesThemAsideForTheNextOne() throws {
        fillWithUnsentWork()
        disk.setAside(for: sameMac, keeping: LocalKeys.isUnsent(fileName:))
        // A wrong or expired code: pairing throws before it touches the store, so nothing is restored or dropped.
        XCTAssertTrue(FileManager.default.fileExists(atPath: disk.asideDirectory.path))
        XCTAssertEqual(disk.restoreAside(for: sameMac), 4)
    }

    func testUnpairingWithNothingUnsentLeavesNothingAside() {
        disk.write(Data("{}".utf8), key: "home")
        XCTAssertEqual(disk.setAside(for: sameMac, keeping: LocalKeys.isUnsent(fileName:)), 0)
        XCTAssertFalse(FileManager.default.fileExists(atPath: disk.asideDirectory.path))
        XCTAssertEqual(disk.restoreAside(for: sameMac), 0)
    }

    func testOnlyHisOwnUnsentFilesCount() {
        for name in ["draft-pending-thread_a", "draft-thread_a", "outbox-thread_a", "pictures-thread_a"] {
            XCTAssertTrue(LocalKeys.isUnsent(fileName: name), name)
        }
        for name in ["home", "conversation-thread_a", "home-ledger", "avatars"] {
            XCTAssertFalse(LocalKeys.isUnsent(fileName: name), name)
        }
    }
}
