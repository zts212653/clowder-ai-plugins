import XCTest
@testable import CatCafeKit

/// The composer against the host draft: what is saved when, and who wins after `draft_changed`.
final class DraftSyncTests: XCTestCase {
    private func loaded(_ text: String, _ revision: Int) -> DraftSync {
        var sync = DraftSync()
        sync.hostLoaded(Draft(text: text, revision: revision))
        return sync
    }

    func testTheHostDraftShowsAndTypingIsSavedOverItsRevision() {
        var sync = loaded("先问一句", 3)
        XCTAssertEqual(sync.text, "先问一句")
        XCTAssertFalse(sync.isPending)
        XCTAssertNil(sync.pendingBuffer, "nothing to keep while the host has the text")
        XCTAssertNil(sync.beginSave(), "nothing to save")

        sync.edit("先问一句，再说")
        XCTAssertEqual(sync.pendingBuffer, PendingDraft(text: "先问一句，再说", revision: 3))
        XCTAssertEqual(sync.beginSave(), SaveDraftRequest(text: "先问一句，再说", expectedRevision: 3))
        XCTAssertNil(sync.beginSave(), "one save at a time")
        sync.saved(Draft(text: "先问一句，再说", revision: 4))
        XCTAssertFalse(sync.isPending)
        XCTAssertNil(sync.pendingBuffer, "the local copy is dropped once the host has it")
        XCTAssertEqual(sync.revision, 4)
    }

    func testTypingDuringASaveIsSavedAfterIt() {
        var sync = loaded("", 0)
        sync.edit("一")
        _ = sync.beginSave()
        sync.edit("一二")
        sync.saved(Draft(text: "一", revision: 1))
        XCTAssertTrue(sync.isPending)
        XCTAssertEqual(sync.beginSave(), SaveDraftRequest(text: "一二", expectedRevision: 1))
    }

    func testAFetchDoesNotOverwriteAnEditTheHostHasNot() {
        var sync = loaded("旧的", 1)
        sync.edit("手机上新打的")
        sync.hostLoaded(Draft(text: "电脑上打的", revision: 2))
        XCTAssertEqual(sync.text, "手机上新打的", "the pending edit stays; it is saved next")
        XCTAssertEqual(sync.beginSave()?.expectedRevision, 1, "over the revision it was made on: the host answers draft_changed")

        var clean = loaded("旧的", 1)
        clean.hostLoaded(Draft(text: "电脑上打的", revision: 2))
        XCTAssertEqual(clean.text, "电脑上打的", "without an edit of its own the phone shows the host draft")
        XCTAssertEqual(clean.revision, 2)
    }

    func testConflictKeepsThePhoneTextAndRetriesOnceOverTheHostRevision() {
        var sync = loaded("旧的", 1)
        sync.edit("手机上新打的")
        _ = sync.beginSave()
        XCTAssertEqual(sync.conflicted(host: Draft(text: "电脑上打的", revision: 5)), .retry)
        XCTAssertEqual(sync.text, "手机上新打的", "the phone is the device being typed on")
        XCTAssertEqual(sync.beginSave(), SaveDraftRequest(text: "手机上新打的", expectedRevision: 5))
        XCTAssertEqual(sync.conflicted(host: Draft(text: "电脑上又改了", revision: 6)), .keptLocal, "only one retry")
        XCTAssertEqual(sync.text, "手机上新打的")
        XCTAssertTrue(sync.isPending, "kept until the next edit or fetch saves it")
        XCTAssertEqual(sync.pendingBuffer?.revision, 6)

        sync.edit("手机上新打的！")
        XCTAssertEqual(sync.beginSave(), SaveDraftRequest(text: "手机上新打的！", expectedRevision: 6))
        XCTAssertEqual(sync.conflicted(host: Draft(text: "又来", revision: 7)), .retry, "a new edit gets its own retry")
    }

    func testConflictAdoptsTheHostTextWhenThePhoneHasNothingOfItsOwn() {
        var sync = loaded("旧的", 1)
        sync.edit("改一下")
        _ = sync.beginSave()
        sync.edit("旧的") // typed back to what the host had
        XCTAssertEqual(sync.conflicted(host: Draft(text: "电脑上打的", revision: 2)), .adopted)
        XCTAssertEqual(sync.text, "电脑上打的")
        XCTAssertEqual(sync.revision, 2)
        XCTAssertFalse(sync.isPending)
    }

    func testAFailedSaveStaysPendingAndIsSavedLater() {
        var sync = loaded("", 2)
        sync.edit("离线时打的")
        _ = sync.beginSave()
        sync.saveFailed()
        XCTAssertEqual(sync.pendingBuffer, PendingDraft(text: "离线时打的", revision: 2))
        XCTAssertEqual(sync.beginSave(), SaveDraftRequest(text: "离线时打的", expectedRevision: 2))
    }

    func testARestoredEditIsKeptOverTheCachedHostDraft() {
        var sync = loaded("缓存里的", 3)
        sync.restore(PendingDraft(text: "上次没存上的", revision: 3))
        XCTAssertEqual(sync.text, "上次没存上的")
        XCTAssertEqual(sync.beginSave(), SaveDraftRequest(text: "上次没存上的", expectedRevision: 3))

        var legacy = DraftSync()
        legacy.restore(PendingDraft(text: "旧版本存的草稿", revision: 0))
        legacy.hostLoaded(Draft(text: "", revision: 4))
        XCTAssertEqual(legacy.text, "旧版本存的草稿", "an old build's local draft is moved to the host, not dropped")
        XCTAssertEqual(legacy.beginSave()?.expectedRevision, 0)
    }

    func testSendingEmptiesTheComposerAndASaveLandingAfterwardsIsCleared() {
        var sync = loaded("", 4)
        sync.edit("发出去的话")
        _ = sync.beginSave()
        XCTAssertEqual(sync.sent(), 4, "the send carries the revision the composer showed")
        XCTAssertEqual(sync.text, "")
        XCTAssertNil(sync.pendingBuffer)

        sync.saved(Draft(text: "发出去的话", revision: 5)) // the save reached the host after the send
        XCTAssertTrue(sync.isPending, "the host now holds sent text")
        XCTAssertEqual(sync.beginSave(), SaveDraftRequest(text: "", expectedRevision: 5))

        var cleared = loaded("", 4)
        cleared.edit("发出去的话")
        _ = cleared.beginSave()
        _ = cleared.sent()
        XCTAssertEqual(cleared.conflicted(host: Draft(text: "", revision: 5)), .adopted, "the send already cleared it")
        XCTAssertFalse(cleared.isPending)
    }
}
