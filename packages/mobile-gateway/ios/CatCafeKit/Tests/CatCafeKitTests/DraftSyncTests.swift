import XCTest
@testable import CatCafeKit

/// The composer against the host draft: what is saved when, and what happens when another device
/// changed the host draft meanwhile (`draft_changed`).
final class DraftSyncTests: XCTestCase {
    private func loaded(_ text: String, _ revision: Int) -> DraftSync {
        var sync = DraftSync()
        sync.hostLoaded(Draft(text: text, revision: revision))
        return sync
    }

    /// The phone typed `edit` over the host's (text, revision) and its save is on the way.
    private func saving(_ edit: String, over text: String, _ revision: Int) -> DraftSync {
        var sync = loaded(text, revision)
        sync.edit(edit)
        _ = sync.beginSave()
        return sync
    }

    func testTheHostDraftShowsAndTypingIsSavedOverItsRevision() {
        var sync = loaded("先问一句", 3)
        XCTAssertEqual(sync.text, "先问一句")
        XCTAssertFalse(sync.isPending)
        XCTAssertNil(sync.pendingBuffer, "nothing to keep while the host has the text")
        XCTAssertNil(sync.beginSave(), "nothing to save")

        sync.edit("先问一句，再说")
        XCTAssertEqual(sync.pendingBuffer, PendingDraft(text: "先问一句，再说", revision: 3, savedText: "先问一句"))
        XCTAssertEqual(sync.beginSave(), SaveDraftRequest(text: "先问一句，再说", expectedRevision: 3))
        XCTAssertNil(sync.beginSave(), "one save at a time")
        sync.saved(Draft(text: "先问一句，再说", revision: 4))
        XCTAssertFalse(sync.isPending)
        XCTAssertNil(sync.pendingBuffer, "the local copy is dropped once the host has it")
        XCTAssertEqual(sync.revision, 4)
    }

    func testTypingDuringASaveIsSavedAfterIt() {
        var sync = saving("一", over: "", 0)
        sync.edit("一二")
        sync.saved(Draft(text: "一", revision: 1))
        XCTAssertTrue(sync.isPending)
        XCTAssertEqual(sync.beginSave(), SaveDraftRequest(text: "一二", expectedRevision: 1))
    }

    func testAFetchDoesNotOverwriteAnEditTheHostHasNot() {
        var sync = loaded("旧的", 1)
        sync.edit("手机上新打的")
        sync.hostLoaded(Draft(text: "电脑上打的", revision: 2))
        XCTAssertEqual(sync.text, "手机上新打的", "the pending edit stays")
        XCTAssertEqual(sync.beginSave()?.expectedRevision, 1, "over the revision it was made on: the host answers draft_changed")

        var clean = loaded("旧的", 1)
        clean.hostLoaded(Draft(text: "电脑上打的", revision: 2))
        XCTAssertEqual(clean.text, "电脑上打的", "without an edit of its own the phone shows the host draft")
        XCTAssertEqual(clean.revision, 2)
    }

    // MARK: draft_changed

    func testConflictWithAnEmptyHostDraftSavesOverItsRevision() {
        var sync = saving("手机上新打的", over: "旧的", 1)
        XCTAssertEqual(sync.conflicted(host: Draft(text: "", revision: 5)), .retry, "nothing on the host to lose")
        XCTAssertEqual(sync.text, "手机上新打的")
        XCTAssertNil(sync.conflict)
        XCTAssertEqual(sync.beginSave(), SaveDraftRequest(text: "手机上新打的", expectedRevision: 5))
    }

    func testConflictWithTheTextThisDeviceLastSavedSavesOverItsRevision() {
        // The host revision moved without its text changing (say the desktop added an attachment).
        var sync = loaded("", 0)
        sync.edit("手机上打的")
        _ = sync.beginSave()
        sync.saved(Draft(text: "手机上打的", revision: 1))
        sync.edit("手机上打的，再加一句")
        _ = sync.beginSave()
        XCTAssertEqual(sync.conflicted(host: Draft(text: "手机上打的", revision: 2)), .retry)
        XCTAssertEqual(sync.beginSave(), SaveDraftRequest(text: "手机上打的，再加一句", expectedRevision: 2))
        XCTAssertEqual(sync.conflicted(host: Draft(text: "手机上打的", revision: 3)), .keptLocal, "only one automatic retry in a row")
        XCTAssertTrue(sync.isPending)
        XCTAssertNil(sync.conflict)
    }

    func testConflictWithOtherTextKeepsBothAndStopsSaving() {
        var sync = saving("手机上新打的", over: "旧的", 1)
        XCTAssertEqual(sync.conflicted(host: Draft(text: "电脑上打的", revision: 5)), .conflict)
        XCTAssertEqual(sync.conflict, Draft(text: "电脑上打的", revision: 5))
        XCTAssertEqual(sync.text, "手机上新打的", "the phone's text stays in the composer")
        XCTAssertEqual(sync.pendingBuffer, PendingDraft(text: "手机上新打的", revision: 1, savedText: "旧的"), "and on disk")
        XCTAssertNil(sync.beginSave(), "nothing is saved until the owner picks")

        sync.edit("手机上新打的！")
        XCTAssertNil(sync.beginSave(), "typing on does not save over the other device either")
        XCTAssertNotNil(sync.conflict)
    }

    func testUseHostTakesTheHostDraftAndDropsThePhoneEdit() {
        var sync = saving("手机上新打的", over: "旧的", 1)
        _ = sync.conflicted(host: Draft(text: "电脑上打的", revision: 5))
        sync.useHost()
        XCTAssertNil(sync.conflict)
        XCTAssertEqual(sync.text, "电脑上打的")
        XCTAssertEqual(sync.revision, 5)
        XCTAssertNil(sync.pendingBuffer, "the pending buffer goes")
        XCTAssertNil(sync.beginSave())
    }

    func testUseLocalSavesThePhoneTextOverTheHostRevision() {
        var sync = saving("手机上新打的", over: "旧的", 1)
        _ = sync.conflicted(host: Draft(text: "电脑上打的", revision: 5))
        sync.useLocal()
        XCTAssertNil(sync.conflict)
        XCTAssertEqual(sync.text, "手机上新打的")
        XCTAssertEqual(sync.beginSave(), SaveDraftRequest(text: "手机上新打的", expectedRevision: 5))
        XCTAssertEqual(sync.conflicted(host: Draft(text: "电脑上又改了", revision: 6)), .conflict,
                       "the other device typing again asks again")
    }

    func testConflictAdoptsTheHostTextWhenThePhoneHasNothingOfItsOwn() {
        var sync = saving("改一下", over: "旧的", 1)
        sync.edit("旧的") // typed back to what the host had
        XCTAssertEqual(sync.conflicted(host: Draft(text: "电脑上打的", revision: 2)), .adopted)
        XCTAssertEqual(sync.text, "电脑上打的")
        XCTAssertEqual(sync.revision, 2)
        XCTAssertFalse(sync.isPending)

        var same = saving("两边一样", over: "旧的", 1)
        XCTAssertEqual(same.conflicted(host: Draft(text: "两边一样", revision: 2)), .adopted, "the host already has it")
        XCTAssertFalse(same.isPending)
    }

    func testAFetchDuringAConflictUpdatesOrSettlesIt() {
        var sync = saving("手机上新打的", over: "旧的", 1)
        _ = sync.conflicted(host: Draft(text: "电脑上打的", revision: 5))
        sync.hostLoaded(Draft(text: "电脑上又改了", revision: 6))
        XCTAssertEqual(sync.conflict, Draft(text: "电脑上又改了", revision: 6), "the bar offers the newest host text")
        XCTAssertEqual(sync.text, "手机上新打的")
        sync.hostLoaded(Draft(text: "手机上新打的", revision: 7))
        XCTAssertNil(sync.conflict, "both sides hold the same text")
        XCTAssertFalse(sync.isPending)
        XCTAssertEqual(sync.revision, 7)
    }

    // MARK: Restarts and old builds

    func testAFailedSaveStaysPendingAndIsSavedLater() {
        var sync = saving("离线时打的", over: "", 2)
        sync.saveFailed()
        XCTAssertEqual(sync.pendingBuffer, PendingDraft(text: "离线时打的", revision: 2, savedText: ""))
        XCTAssertEqual(sync.beginSave(), SaveDraftRequest(text: "离线时打的", expectedRevision: 2))
    }

    func testAnEditRestoredAfterARestartMeetsTheSameRule() {
        var sync = DraftSync()
        sync.restore(PendingDraft(text: "上次没存上的", revision: 3, savedText: "存上的"))
        XCTAssertEqual(sync.text, "上次没存上的")
        XCTAssertEqual(sync.beginSave(), SaveDraftRequest(text: "上次没存上的", expectedRevision: 3))
        XCTAssertEqual(sync.conflicted(host: Draft(text: "存上的", revision: 4)), .retry, "what this device saved before the restart")

        var moved = DraftSync()
        moved.restore(PendingDraft(text: "上次没存上的", revision: 3, savedText: "存上的"))
        _ = moved.beginSave()
        XCTAssertEqual(moved.conflicted(host: Draft(text: "电脑上后来打的", revision: 4)), .conflict)
    }

    func testAnOldBuildsLocalDraftNeverOverwritesAHostDraft() {
        var legacy = DraftSync()
        legacy.restore(PendingDraft(text: "旧版本存的草稿", revision: 0))
        legacy.hostLoaded(Draft(text: "电脑上的草稿", revision: 4))
        XCTAssertEqual(legacy.text, "旧版本存的草稿", "moved to the host, not dropped")
        XCTAssertEqual(legacy.beginSave()?.expectedRevision, 0)
        XCTAssertEqual(legacy.conflicted(host: Draft(text: "电脑上的草稿", revision: 4)), .conflict)

        var emptyHost = DraftSync()
        emptyHost.restore(PendingDraft(text: "旧版本存的草稿", revision: 0))
        _ = emptyHost.beginSave()
        XCTAssertEqual(emptyHost.conflicted(host: Draft(text: "", revision: 4)), .retry)
    }

    // MARK: Sending

    func testTheSendsDraftRevisionIsTheNextSavesBase() {
        var sync = loaded("", 4)
        sync.edit("发出去的话")
        _ = sync.beginSave()
        sync.saved(Draft(text: "发出去的话", revision: 5))
        XCTAssertEqual(sync.sent(), 5, "the send carries the revision the composer showed")
        XCTAssertEqual(sync.text, "")
        XCTAssertNil(sync.pendingBuffer)
        sync.sendAccepted(draftRevision: 6) // the gateway cleared the draft at 5, leaving it empty at 6
        sync.edit("下一句")
        XCTAssertEqual(sync.beginSave(), SaveDraftRequest(text: "下一句", expectedRevision: 6), "no 409 on the next keystroke")

        var later = loaded("", 4)
        later.edit("新的")
        _ = later.beginSave()
        later.saved(Draft(text: "新的", revision: 9))
        later.sendAccepted(draftRevision: 6)
        XCTAssertEqual(later.revision, 9, "a newer revision already seen wins")
    }

    func testASaveLandingAfterTheSendIsCleared() {
        var sync = saving("发出去的话", over: "", 4)
        XCTAssertEqual(sync.sent(), 4)
        sync.saved(Draft(text: "发出去的话", revision: 5)) // the save reached the host after the send
        XCTAssertTrue(sync.isPending, "the host now holds sent text")
        XCTAssertEqual(sync.beginSave(), SaveDraftRequest(text: "", expectedRevision: 5))

        var cleared = saving("发出去的话", over: "", 4)
        _ = cleared.sent()
        XCTAssertEqual(cleared.conflicted(host: Draft(text: "", revision: 5)), .adopted, "the send already cleared it")
        XCTAssertFalse(cleared.isPending)
    }
}
