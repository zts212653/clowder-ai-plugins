import Foundation
import XCTest
@testable import CatCafeKit

/// His unsent words on disk when the phone cannot write (full, or a file in the way) or cannot read a file: nothing
/// counts as saved before it is written, no copy goes before the next one is written, and a file that cannot be read is
/// never written over.
final class UnsentCopiesTests: XCTestCase {
    private struct Note: Codable, Equatable, Sendable {
        var id: String
        var text: String
    }

    private var folder: URL!
    private var disk: DiskStore!
    private var lockedPaths: [String] = []
    private let id = "thread_a"

    override func setUpWithError() throws {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("unsent-\(UUID().uuidString)", isDirectory: true)
        disk = DiskStore(directory: folder)
    }

    override func tearDownWithError() throws {
        for path in lockedPaths { try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: path) }
        try? FileManager.default.removeItem(at: folder)
    }

    private func lock(_ url: URL, _ mode: Int = 0o555) throws {
        lockedPaths.append(url.path)
        try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: url.path)
    }

    private func unlock(_ url: URL) throws {
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: url.path)
    }

    private func url(_ key: String) -> URL { folder.appendingPathComponent(key) }

    /// A non-empty folder where the file goes: that file alone cannot be written; the rest of the folder can.
    private func block(_ key: String) throws {
        try FileManager.default.createDirectory(at: url(key), withIntermediateDirectories: true)
        try Data("x".utf8).write(to: url(key).appendingPathComponent("in-the-way"))
    }

    private func copies() -> UnsentCopies<Note> { UnsentCopies<Note>(disk: disk, conversationId: id) }
    private func draftOnDisk() -> String? { disk.read(PendingDraft.self, key: LocalKeys.pendingDraft(id))?.text }
    private func outboxOnDisk() -> [Note]? { disk.read([Note].self, key: LocalKeys.outbox(id)) }
    private let picture = OutgoingImage(type: "image/png", data: Data([1, 2, 3]))

    // MARK: Saved only once written

    func testADraftThatCannotBeWrittenIsNotTakenAsSavedAndIsWrittenOnceItCan() throws {
        var copies = copies()
        XCTAssertTrue(copies.saveDraft(PendingDraft(text: "旧的一句", revision: 2)))
        try lock(folder)
        XCTAssertFalse(copies.saveDraft(PendingDraft(text: "离线新写的一句", revision: 2)))
        XCTAssertEqual(copies.failing, [.draft])
        XCTAssertEqual(draftOnDisk(), "旧的一句")

        try unlock(folder)
        // The next save of the same words writes them: they were never taken as saved.
        XCTAssertTrue(copies.saveDraft(PendingDraft(text: "离线新写的一句", revision: 2)))
        XCTAssertEqual(draftOnDisk(), "离线新写的一句")
        XCTAssertTrue(copies.failing.isEmpty)
    }

    func testWhatCouldNotBeWrittenIsWrittenByARetryOnceThePhoneCan() throws {
        var copies = copies()
        try lock(folder)
        copies.saveDraft(PendingDraft(text: "离线写的", revision: 0))
        copies.savePictures([picture])
        copies.saveOutbox([Note(id: "m1", text: "没确认的")])
        XCTAssertEqual(copies.failing, [.draft, .pictures, .outbox])
        XCTAssertFalse(copies.retry(), "still full")

        try unlock(folder)
        XCTAssertTrue(copies.retry())
        XCTAssertEqual(draftOnDisk(), "离线写的")
        XCTAssertEqual(disk.read([OutgoingImage].self, key: LocalKeys.pictures(id)), [picture])
        XCTAssertEqual(outboxOnDisk(), [Note(id: "m1", text: "没确认的")])
    }

    // MARK: No copy goes before the next one is written

    func testASendThatCannotBeKeptChangesNothingAndTheComposerKeepsItsCopies() throws {
        var copies = copies()
        copies.saveDraft(PendingDraft(text: "要发的话", revision: 1))
        copies.savePictures([picture])
        try block(LocalKeys.outbox(id))

        XCTAssertFalse(copies.add(toOutbox: [Note(id: "m1", text: "要发的话")]), "not sent")
        XCTAssertTrue(copies.failing.isEmpty, "nothing on screen is unsaved: the composer still has it")
        XCTAssertEqual(draftOnDisk(), "要发的话")
        XCTAssertEqual(disk.read([OutgoingImage].self, key: LocalKeys.pictures(id)), [picture])
        try FileManager.default.removeItem(at: url(LocalKeys.outbox(id)))
        XCTAssertTrue(copies.retry())
        XCTAssertFalse(disk.exists(key: LocalKeys.outbox(id)), "a retry does not put back a send that never went")
    }

    func testASendGoesIntoTheOutboxBeforeTheComposerLetsGo() throws {
        var copies = copies()
        copies.saveDraft(PendingDraft(text: "要发的话", revision: 1))
        copies.savePictures([picture])
        XCTAssertTrue(copies.add(toOutbox: [Note(id: "m1", text: "要发的话")]))
        XCTAssertTrue(copies.saveDraft(nil))
        XCTAssertTrue(copies.savePictures([]))
        XCTAssertEqual(outboxOnDisk(), [Note(id: "m1", text: "要发的话")])
        XCTAssertFalse(disk.exists(key: LocalKeys.pendingDraft(id)))
        XCTAssertFalse(disk.exists(key: LocalKeys.pictures(id)))
    }

    func testWordsGivenBackStayInTheOutboxUntilTheComposerHoldsThem() throws {
        var copies = copies()
        let refused = Note(id: "m1", text: "猫叫不到的一句")
        XCTAssertTrue(copies.add(toOutbox: [refused]))
        try block(LocalKeys.pendingDraft(id)) // the composer's draft file alone cannot be written

        XCTAssertFalse(copies.saveDraft(PendingDraft(text: "猫叫不到的一句", revision: 0)))
        XCTAssertFalse(copies.gaveBack(refused, outbox: []))
        XCTAssertEqual(outboxOnDisk(), [refused], "the outbox file keeps it")
        // Another send meanwhile does not take it out either.
        XCTAssertTrue(copies.add(toOutbox: [Note(id: "m2", text: "另一句")]))
        XCTAssertEqual(outboxOnDisk(), [Note(id: "m2", text: "另一句"), refused])

        try FileManager.default.removeItem(at: url(LocalKeys.pendingDraft(id)))
        XCTAssertTrue(copies.retry())
        XCTAssertEqual(draftOnDisk(), "猫叫不到的一句")
        XCTAssertEqual(outboxOnDisk(), [Note(id: "m2", text: "另一句")], "it leaves once the composer has it")
    }

    func testWordsGivenBackToAComposerOnDiskLeaveTheOutbox() throws {
        var copies = copies()
        let refused = Note(id: "m1", text: "收件的猫变了")
        XCTAssertTrue(copies.add(toOutbox: [refused]))
        XCTAssertTrue(copies.saveDraft(PendingDraft(text: "收件的猫变了", revision: 0)))
        XCTAssertTrue(copies.gaveBack(refused, outbox: []))
        XCTAssertFalse(disk.exists(key: LocalKeys.outbox(id)))
    }

    // MARK: A file that cannot be read

    func testAFileThatCannotBeDecodedIsNeverWrittenOver() throws {
        for key in [LocalKeys.pendingDraft(id), LocalKeys.pictures(id), LocalKeys.outbox(id)] {
            disk.write(Data("written by a build this one cannot read".utf8), key: key)
        }
        var copies = copies()
        XCTAssertEqual(copies.unreadable, [.draft, .pictures, .outbox])
        XCTAssertFalse(copies.saveDraft(PendingDraft(text: "新写的", revision: 0)))
        XCTAssertFalse(copies.savePictures([picture]))
        XCTAssertFalse(copies.saveOutbox([Note(id: "m1", text: "新发的")]))
        XCTAssertFalse(copies.add(toOutbox: [Note(id: "m1", text: "新发的")]), "nothing is sent that could not be kept")
        XCTAssertFalse(copies.saveDraft(nil), "nor removed")
        for key in [LocalKeys.pendingDraft(id), LocalKeys.pictures(id), LocalKeys.outbox(id)] {
            XCTAssertEqual(disk.read(key: key), Data("written by a build this one cannot read".utf8), key)
        }
    }

    func testAFileThatCannotBeReadNowIsNeverWrittenOverAndIsReadNextTime() throws {
        disk.write(PendingDraft(text: "锁着时读不出的草稿", revision: 4), key: LocalKeys.pendingDraft(id))
        try lock(url(LocalKeys.pendingDraft(id)), 0o000)

        var copies = copies()
        XCTAssertEqual(copies.unreadable, [.draft])
        XCTAssertFalse(copies.saveDraft(PendingDraft(text: "新写的", revision: 0)))
        try unlock(url(LocalKeys.pendingDraft(id)))
        XCTAssertEqual(draftOnDisk(), "锁着时读不出的草稿")
        XCTAssertEqual(self.copies().savedDraft?.text, "锁着时读不出的草稿", "opened again, it is read")
    }
}
