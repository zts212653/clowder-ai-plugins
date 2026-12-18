import XCTest

/// Pictures against `DevMock/mock_gateway.py`: a cat's pictures show in the conversation and open full
/// screen; the owner picks one from Photos and sends it, and the gateway gets it. Same setup as
/// FirstVersionFlowTests (skipped without the mock):
///   TEST_RUNNER_CATCAFE_PAIR_LINK='catcafe://pair?...' xcodebuild test -only-testing:CatCafeUITests/PictureFlowTests ...
/// Screenshots are attached to the result bundle (and written to CATCAFE_SHOTS_DIR when set).
final class PictureFlowTests: XCTestCase {
    private var app: XCUIApplication!
    private var mock: MockGateway!
    private let main = "thread_demo_main"

    func testPicturesShowOpenAndSend() throws {
        _ = try start()

        // 1. A cat's pictures: two side by side under their title, then one alone at its own shape.
        XCTAssertNotNil(mock.call("POST", "/dev/pictures", body: ["conversationId": main]))
        must(app.buttons["现在"], 15)
        must(app.buttons["改后"], 5)
        must(app.buttons["示例：一张竖图"], 5)
        XCTAssertTrue(text(containing: "现在 vs 改后").exists, "the gallery's title shows above it")
        sleep(1)
        shot("p01-cat-pictures")

        // 2. Tapped: full screen, the next one a swipe away, closed by its button.
        app.buttons.matching(identifier: "picture").matching(NSPredicate(format: "label == %@", "现在")).allElementsBoundByIndex.last?.tap()
        must(element("pictureViewer"), 5)
        must(text(containing: "1 / 2"), 5)
        sleep(1)
        shot("p02-viewer")
        app.swipeLeft()
        must(text(containing: "2 / 2"), 5)
        shot("p03-viewer-next")
        app.buttons["closePicture"].tap()
        XCTAssertTrue(waitForDisappearance(element("pictureViewer"), timeout: 5))

        // 3. The owner picks a picture from Photos; it waits above the field, then goes with no words.
        let before = mock.lastSeq()
        let pictures = app.buttons.matching(identifier: "picture")
        let shown = pictures.count
        pickPhotos(1, shotName: "p04-photos")
        must(element("composerPicture"), 15)
        sleep(1)
        shot("p05-composer-picture")
        tapSend()
        let arrived = expectation(for: NSPredicate(format: "count > %d", shown), evaluatedWith: pictures)
        XCTAssertEqual(XCTWaiter.wait(for: [arrived], timeout: 20), .completed, "the sent picture shows, read back from the gateway")
        sleep(1)
        shot("p06-sent")
        let sends = mock.requests(since: before).filter { $0.method == "POST" && $0.path == "/v1/conversations/\(main)/messages" }
        XCTAssertEqual(sends.count, 1, "one send")
        let body = try XCTUnwrap(sends.first?.body as? [String: Any])
        let images = try XCTUnwrap(body["images"] as? [[String: Any]], "the send carries the picture")
        XCTAssertEqual(images.count, 1)
        XCTAssertEqual(images.first?["type"] as? String, "image/jpeg")

        // 4. A send that does not go gives its pictures back, and none picked meanwhile is lost: the first three
        // are on their way (the mock answers late, then "the cats changed"), three more are picked, six come back.
        let composerPictures = app.descendants(matching: .any).matching(identifier: "composerPicture")
        _ = mock.call("POST", "/dev/send-delay", body: ["ms": 15000])
        _ = mock.call("POST", "/dev/reroute")
        pickPhotos(3)
        waitCount(composerPictures, 3, timeout: 15)
        tapSend()
        waitCount(composerPictures, 0)
        pickPhotos(3)
        // Whichever lands first (the new three or the three given back), none is lost: six in the end.
        waitCount(composerPictures, 6, timeout: 30)
        must(element("composerTooManyPictures"), 5)
        XCTAssertFalse(app.buttons["composerSend"].isEnabled, "six do not go as one message")
        sleep(1)
        shot("p07-six-back")
        app.buttons.matching(identifier: "composerRemovePicture").firstMatch.tap()
        app.buttons.matching(identifier: "composerRemovePicture").firstMatch.tap()
        waitCount(composerPictures, 4)
        XCTAssertFalse(element("composerTooManyPictures").exists)

        // 5. The app is closed and opened again: the four are still there, and go as one message.
        app.terminate()
        app.launch()
        must(element("star-\(main)"), 20)
        element("star-\(main)").tap()
        waitCount(composerPictures, 4, timeout: 15)
        sleep(1)
        shot("p08-after-relaunch")
        let beforeLast = mock.lastSeq()
        tapSend()
        waitCount(composerPictures, 0)
        var lastSends: [MockGateway.Request] = []
        for _ in 0..<20 where lastSends.isEmpty {
            lastSends = mock.requests(since: beforeLast).filter { $0.method == "POST" && $0.path == "/v1/conversations/\(main)/messages" }
            if lastSends.isEmpty { sleep(1) }
        }
        let lastImages = try XCTUnwrap(lastSends.first?.body?["images"] as? [[String: Any]])
        XCTAssertEqual(lastImages.count, 4, "the four kept across the relaunch")
    }

    /// Two pictures side by side, the second still on its way (the timeline's reads answer late). The first is opened
    /// full screen and swiped to the second, which the viewer reads at once: back in the conversation the second
    /// shows, and the late answer of the timeline's read, older, changes nothing.
    func testTheViewerShowingAPictureStillLoadingInTheTimelineSettlesIt() throws {
        _ = try start()
        XCTAssertNotNil(mock.call("POST", "/dev/gallery", body: ["conversationId": main, "slowSecondMs": 15000]))
        let first = app.buttons["第一张"]
        must(first, 15)
        let postedAt = Date()
        XCTAssertFalse(app.buttons["第二张"].exists, "the second is still on its way")
        _ = mock.call("POST", "/dev/slow-off") // the viewer's read answers at once; the timeline's stay late
        first.tap()
        must(element("pictureViewer"), 5)
        app.swipeLeft()
        must(text(containing: "2 / 2"), 5)
        sleep(2)
        shot("g01-viewer-second")
        app.buttons["closePicture"].tap()
        XCTAssertTrue(waitForDisappearance(element("pictureViewer"), timeout: 5))
        must(app.buttons["第二张"], 5)
        XCTAssertLessThan(Date().timeIntervalSince(postedAt), 15, "shown before the timeline's own read answered")
        Thread.sleep(forTimeInterval: max(0, 18 - Date().timeIntervalSince(postedAt)))
        XCTAssertTrue(app.buttons["第二张"].exists, "still shown after the older answer came")
        XCTAssertFalse(text(containing: "没取到").exists, "nothing failed")
        shot("g02-second-shows")
    }

    /// A work shown, then withdrawn (its media is `no-store`, then 404): opened full screen, it says it is gone
    /// and leaves the timeline too; after a relaunch it does not come back.
    func testAWorkWithdrawnAfterItWasShownIsTakenOffTheScreen() throws {
        _ = try start()
        let before = mock.lastSeq()
        XCTAssertNotNil(mock.call("POST", "/dev/work-picture", body: ["conversationId": main]))
        let work = app.buttons["示例作品"]
        must(work, 15)
        sleep(1)
        shot("w01-work-shown")

        XCTAssertNotNil(mock.call("POST", "/dev/withdraw"))
        work.tap()
        must(element("pictureViewer"), 5)
        must(text(containing: "这张图已经看不到了"), 10)
        shot("w02-viewer-gone")
        app.buttons["closePicture"].tap()
        XCTAssertTrue(waitForDisappearance(element("pictureViewer"), timeout: 5))
        must(text(containing: "这张图已经看不到了"), 5)
        XCTAssertFalse(work.exists, "the timeline lets it go too")

        app.terminate()
        app.launch()
        openMain()
        must(text(containing: "这张图已经看不到了"), 15)
        XCTAssertFalse(app.buttons["示例作品"].exists, "not shown from anything kept")
        shot("w03-after-relaunch")
        let reads = mock.requests(since: before).filter { $0.method == "GET" && $0.path == "/v1/media" }
        XCTAssertGreaterThanOrEqual(reads.count, 3, "asked of the gateway every time: shown, opened, after the relaunch")
    }

    /// Unpaired and paired again (the same Mac: the same conversation ids) while a picture send of before is
    /// still on its way: its late "not sent" must not touch the new pairing. The send of the new pairing stays in
    /// its outbox (so it survives the app being closed), and the old pictures do not come back into its composer.
    func testALateAnswerFromBeforePairingAgainLeavesTheNewPairingAlone() throws {
        let link = try start()
        let composerPictures = app.descendants(matching: .any).matching(identifier: "composerPicture")
        _ = mock.call("POST", "/dev/send-delay", body: ["ms": 75000])
        _ = mock.call("POST", "/dev/reroute")
        pickPhotos(1)
        waitCount(composerPictures, 1, timeout: 15)
        tapSend()
        let sentAt = Date()
        waitCount(composerPictures, 0)

        pairAgain(link)
        openMain()
        _ = mock.call("POST", "/dev/send-delay", body: ["ms": 85000])
        pickPhotos(1)
        waitCount(composerPictures, 1, timeout: 15)
        tapSend()
        waitCount(composerPictures, 0)
        XCTAssertLessThan(Date().timeIntervalSince(sentAt), 72, "the new send went before the old one was answered")

        // The old send is answered (409: the cats changed) and lands in the old pairing's conversation.
        Thread.sleep(forTimeInterval: max(0, 82 - Date().timeIntervalSince(sentAt)))
        shot("r01-old-answer-landed")
        waitCount(composerPictures, 0)
        app.terminate()
        app.launch()
        openMain()
        must(text(containing: "没确认送到"), 10)
        waitCount(composerPictures, 0)
        sleep(1)
        shot("r02-after-relaunch")
    }

    // MARK: A photo still being prepared as the pairing ends (read and made small at once, then held a minute)

    /// Paired again with the same Mac (moving onto a tunnel, say) while a picked photo is still being prepared: once
    /// ready it is in that conversation's composer, and still there after a relaunch.
    func testAPhotoPickedWhilePairingTheSameMacAgainIsKeptInItsComposer() throws {
        let docs = "thread_demo_docs"
        let link = try start(environment: ["CATCAFE_PREPARE_DELAY_MS": "60000"])
        app.navigationBars.buttons.element(boundBy: 0).tap()
        open(docs)
        let composerPictures = app.descendants(matching: .any).matching(identifier: "composerPicture")
        pickPhotos(1)
        must(element("composerPreparing"), 10)
        let pickedAt = Date()
        shot("r00-preparing")
        pairAgain(link)
        open(docs)
        XCTAssertLessThan(Date().timeIntervalSince(pickedAt), 57, "paired again before the photo was ready")
        waitCount(composerPictures, 1, timeout: 80)
        shot("r01-in-the-composer-once-ready")
        app.terminate()
        app.launch()
        open(docs)
        waitCount(composerPictures, 1, timeout: 15)
        shot("r02-still-there-after-relaunch")
    }

    /// The Mac stops knowing the phone while a picked photo is still being prepared: once ready it is written to that
    /// Mac's folder, and the conversation shows it after pairing the same Mac again.
    func testAPhotoPickedAsTheMacForgetsThePhoneIsKept() throws {
        let disk = "thread_demo_disk"
        let link = try start(environment: ["CATCAFE_PREPARE_DELAY_MS": "60000"])
        app.navigationBars.buttons.element(boundBy: 0).tap()
        open(disk)
        let composerPictures = app.descendants(matching: .any).matching(identifier: "composerPicture")
        pickPhotos(1)
        must(element("composerPreparing"), 10)
        let pickedAt = Date()
        _ = mock.call("POST", "/dev/forget-phone")
        _ = mock.call("POST", "/dev/offline", body: ["seconds": 1]) // the stream comes back and is answered 401
        must(element("pairLinkField"), 40)
        XCTAssertLessThan(Date().timeIntervalSince(pickedAt), 57, "unpaired before the photo was ready")
        Thread.sleep(forTimeInterval: max(0, 70 - Date().timeIntervalSince(pickedAt))) // ready while unpaired
        shot("f00-ready-while-unpaired")
        pairIfAsked(link)
        open(disk)
        waitCount(composerPictures, 1, timeout: 15)
        shot("f01-kept-after-pairing-again")
    }

    /// Another Mac paired while a picked photo is still being prepared: once ready it is not in that Mac's
    /// conversation of the same id, and 「全部」 there lists it at once, read-only, under its conversation's title;
    /// back on the first Mac it is in the composer.
    func testAPhotoPickedBeforePairingAnotherMacStaysWithTheFirstMac() throws {
        guard let renewed = ProcessInfo.processInfo.environment["CATCAFE_PAIR_LINK_RENEWED"], !renewed.isEmpty else {
            throw XCTSkip("Start a second DevMock/mock_gateway.py with another --cert-dir and pass TEST_RUNNER_CATCAFE_PAIR_LINK_RENEWED.")
        }
        let watch = "thread_demo_watch"
        let link = try start(environment: ["CATCAFE_PREPARE_DELAY_MS": "60000"])
        app.navigationBars.buttons.element(boundBy: 0).tap()
        open(watch)
        let composerPictures = app.descendants(matching: .any).matching(identifier: "composerPicture")
        pickPhotos(1)
        must(element("composerPreparing"), 10)
        let pickedAt = Date()
        pairAgain(renewed)
        open(watch)
        XCTAssertLessThan(Date().timeIntervalSince(pickedAt), 57, "the other Mac paired before the photo was ready")
        Thread.sleep(forTimeInterval: max(0, 70 - Date().timeIntervalSince(pickedAt)))
        waitCount(composerPictures, 0)
        shot("o00-not-on-the-other-mac")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        openSettings()
        let earlier = app.buttons["earlierPairing"]
        for _ in 0..<6 where !(earlier.exists && earlier.isHittable) { app.swipeUp() }
        must(earlier, 5)
        earlier.tap()
        must(text(containing: "· 手表语音"), 10)
        shot("o01-listed-on-the-other-mac")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        must(app.buttons["settingsDone"], 10)
        app.buttons["settingsDone"].tap()
        // Back to the first Mac (this also leaves the app on it for the tests after this one).
        pairAgain(link)
        open(watch)
        waitCount(composerPictures, 1, timeout: 15)
        shot("o02-back-on-the-first-mac")
    }

    /// Paired again with the same Mac, as when moving from the LAN onto a tunnel: a picture waiting in the composer
    /// and a send the Mac has not confirmed are still there afterwards, and nothing of it goes out on its own.
    func testPairingAgainWithTheSameMacKeepsWhatWasNotSent() throws {
        // Its own conversation: the unconfirmed send it leaves stays at the bottom of that one, not of main.
        let garden = "thread_demo_garden"
        let link = try start()
        app.navigationBars.buttons.element(boundBy: 0).tap()
        open(garden)
        let composerPictures = app.descendants(matching: .any).matching(identifier: "composerPicture")
        let before = mock.lastSeq()
        // A send with a picture: the Mac holds its answer for two minutes, so it stays unconfirmed (a text-only
        // send times out sooner and the app finishes it with a retry, which would confirm it).
        _ = mock.call("POST", "/dev/send-delay", body: ["ms": 120000])
        let field = element("composerField")
        field.tap()
        field.typeText("迁到隧道前还没确认的一句")
        pickPhotos(1)
        waitCount(composerPictures, 1, timeout: 15)
        tapSend()
        waitCount(composerPictures, 0)
        must(text(containing: "迁到隧道前还没确认的一句"), 10)
        // And one more picture waiting in the composer, not sent.
        pickPhotos(1)
        waitCount(composerPictures, 1, timeout: 15)
        shot("k00-before-pairing-again")

        pairAgain(link)
        open(garden)
        sleep(2)
        shot("k01-after-pairing-again")
        waitCount(composerPictures, 1, timeout: 15)
        must(text(containing: "迁到隧道前还没确认的一句"), 10)
        must(text(containing: "没确认送到"), 10)
        sleep(1)
        shot("k02-kept-after-pairing-again")
        assertNotSentAgainOnItsOwn(mock.requests(since: before).filter { $0.method == "POST" && $0.path == "/v1/conversations/\(garden)/messages" })
    }

    /// Another certificate (here a second mock with its own: another fingerprint, the same conversations), then back
    /// to the first Mac. On the second, nothing comes in by itself; 「全部」 shows the first pairing's words read-only,
    /// to copy. Back on the first Mac, everything is where he left it, and neither mock got a second send.
    func testAnotherCertificateShowsWhatWasNotSentReadOnlyAndTheFirstMacStillHasIt() throws {
        guard let renewed = ProcessInfo.processInfo.environment["CATCAFE_PAIR_LINK_RENEWED"], !renewed.isEmpty else {
            throw XCTSkip("Start a second DevMock/mock_gateway.py with another --cert-dir and pass TEST_RUNNER_CATCAFE_PAIR_LINK_RENEWED.")
        }
        // Its own conversation: the same-Mac test leaves its kept picture in the garden.
        let reading = "thread_demo_reading"
        let link = try start()
        let mockRenewed = try XCTUnwrap(MockGateway(link: renewed), "the second link names the second mock")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        open(reading)
        let composerPictures = app.descendants(matching: .any).matching(identifier: "composerPicture")
        let before = mock.lastSeq()
        let beforeRenewed = mockRenewed.lastSeq()
        // Held past the whole test (about 2.5 minutes): back on the first Mac it must still be unconfirmed, not delivered.
        _ = mock.call("POST", "/dev/send-delay", body: ["ms": 300000])
        let field = element("composerField")
        field.tap()
        field.typeText("续证前还没确认的一句")
        pickPhotos(1)
        waitCount(composerPictures, 1, timeout: 15)
        tapSend()
        waitCount(composerPictures, 0)
        must(text(containing: "续证前还没确认的一句"), 10)
        pickPhotos(1)
        waitCount(composerPictures, 1, timeout: 15)
        // A conversation that is not on home (a star's sub-conversation, opened from 全部): a picture left in its
        // composer is listed under its title too.
        let kid = "thread_demo_kid_sky"
        app.navigationBars.buttons.element(boundBy: 0).tap()
        app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "全部")).firstMatch.tap()
        let kidRow = app.buttons["row-\(kid)"]
        for _ in 0..<8 where !(kidRow.exists && kidRow.isHittable) { app.swipeUp() }
        must(kidRow, 5)
        kidRow.tap()
        must(element("composerField"), 10)
        pickPhotos(1)
        waitCount(composerPictures, 1, timeout: 15)

        pairAgain(renewed)
        open(reading)
        sleep(2)
        shot("n01-other-certificate-nothing-by-itself")
        XCTAssertEqual(composerPictures.count, 0, "another fingerprint gets nothing by itself")
        XCTAssertFalse(text(containing: "续证前还没确认的一句").exists)

        app.navigationBars.buttons.element(boundBy: 0).tap()
        openSettings()
        let earlier = app.buttons["earlierPairing"]
        for _ in 0..<6 where !(earlier.exists && earlier.isHittable) { app.swipeUp() }
        must(earlier, 5)
        shot("n02-listed-in-all")
        earlier.tap()
        must(text(containing: "续证前还没确认的一句"), 10)
        must(text(containing: "没确认送到"), 5)
        must(app.buttons["copyEarlier"], 5)
        must(text(containing: "星图移植"), 5) // the sub-conversation's title, though it was never on home
        XCTAssertFalse(app.buttons["bringBack"].exists, "read-only: nothing is brought into another Mac's store")
        shot("n03-read-only")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        must(app.buttons["settingsDone"], 10)
        app.buttons["settingsDone"].tap()

        // Back to the first Mac: its folder, as he left it. This also leaves the app on the first mock for the
        // tests after this one.
        pairAgain(link)
        open(reading)
        sleep(2)
        waitCount(composerPictures, 1, timeout: 15)
        must(text(containing: "续证前还没确认的一句"), 10)
        must(text(containing: "没确认送到"), 10)
        shot("n04-back-on-the-first-mac")
        let path = "/v1/conversations/\(reading)/messages"
        assertNotSentAgainOnItsOwn(mock.requests(since: before).filter { $0.method == "POST" && $0.path == path })
        XCTAssertEqual(mockRenewed.requests(since: beforeRenewed).filter { $0.method == "POST" && $0.path == path }.count, 0,
                       "nothing of the first pairing reaches the second")
    }

    // MARK: When the phone cannot write

    /// The phone cannot write: a picture picked then is only on the screen. 断开 is refused and he is told; once the
    /// phone can write, unpairing and pairing the same Mac again finds the picture in the composer.
    func testUnpairingWaitsUntilWhatIsOnlyOnTheScreenIsOnThePhone() throws {
        let trip = "thread_demo_trip"
        let link = try start()
        app.navigationBars.buttons.element(boundBy: 0).tap()
        open(trip)
        let composerPictures = app.descendants(matching: .any).matching(identifier: "composerPicture")
        phoneCanWrite(false)
        defer { phoneCanWrite(true) }
        pickPhotos(1)
        waitCount(composerPictures, 1, timeout: 15)

        askToUnpair()
        must(text(containing: "这次没断开"), 5)
        shot("w00-unpair-refused")
        XCTAssertFalse(element("pairLinkField").exists, "still paired")
        app.buttons["settingsDone"].tap()

        phoneCanWrite(true)
        pairAgain(link)
        open(trip)
        waitCount(composerPictures, 1, timeout: 15)
        shot("w01-picture-kept-after-unpairing")
    }

    /// The Mac stops knowing the phone while the phone cannot write: the app unpairs (it has to), keeps the picture
    /// that is only on the screen, writes it once it can, and it is in the composer after pairing the same Mac again.
    func testWhenTheMacForgetsThePhoneWhatIsOnlyOnTheScreenIsKept() throws {
        let music = "thread_demo_music"
        let link = try start()
        app.navigationBars.buttons.element(boundBy: 0).tap()
        open(music)
        let composerPictures = app.descendants(matching: .any).matching(identifier: "composerPicture")
        phoneCanWrite(false)
        defer { phoneCanWrite(true) }
        pickPhotos(1)
        waitCount(composerPictures, 1, timeout: 15)

        _ = mock.call("POST", "/dev/forget-phone")
        _ = mock.call("POST", "/dev/offline", body: ["seconds": 1]) // the stream comes back and is answered 401
        must(element("pairLinkField"), 40)
        shot("w02-the-mac-forgot-the-phone")

        phoneCanWrite(true)
        pairIfAsked(link)
        open(music)
        waitCount(composerPictures, 1, timeout: 15)
        shot("w03-picture-kept-after-the-mac-forgot")
    }

    /// An outbox entry persisted before its first transmission (`transmitted: false`) must not be put on the wire
    /// when the phone cannot record `transmitted: true` to disk; visible feedback says it was not sent (not the
    /// screen-only warning for content already in the outbox), while genuinely unsaved edits still warn. Once
    /// storage is writable again, retrying persists `transmitted: true` before the single POST with the same clientId.
    func testUntransmittedOutboxDoesNotSendUntilMarkedTransmittedOnDisk() throws {
        _ = try start()
        app.terminate()

        let clientId = "11111111-2222-4333-8444-555555555555"
        let seeded = mock.call("POST", "/dev/outbox", body: [
            "conversationId": main,
            "messages": [[
                "clientId": clientId,
                "text": "示例：入队后中断未发出的消息",
                "createdAt": Int64(Date().timeIntervalSince1970 * 1000),
                "state": ["sending": [String: Any]()],
                "transmitted": false,
            ] as [String: Any]],
        ]) as? [String: Any]
        XCTAssertEqual(seeded?["written"] as? Int, 1, "start the mock with --sim <simulator udid>")

        phoneCanWrite(false)
        defer { phoneCanWrite(true) }

        let beforeBlocked = mock.lastSeq()
        app.launch()
        openMain()
        let retry = app.buttons["retryFailed"]
        must(retry, 10)
        XCTAssertTrue(retry.label.contains("没发出去"), "untransmitted bubble should say 没发出去: \(retry.label)")
        retry.tap()
        must(text(containing: "这条没发出去"), 5)
        XCTAssertFalse(text(containing: "暂时只在屏幕上").exists,
                       "words already in the outbox must not show the screen-only warning")
        sleep(2)

        let messagePath = "/v1/conversations/\(main)/messages"
        let blockedPosts = mock.requests(since: beforeBlocked).filter { $0.method == "POST" && $0.path == messagePath }
        XCTAssertEqual(blockedPosts.count, 0, "must not POST to gateway when transmitted=true cannot be written")
        let diskWhileBlocked = (mock.call("GET", "/dev/outbox?conversationId=\(main)") as? [String: Any])?["messages"] as? [[String: Any]]
        XCTAssertEqual(diskWhileBlocked?.first?["transmitted"] as? Bool, false, "disk outbox must stay transmitted=false")

        // Genuinely unsaved screen-only content (a new draft edit while storage is read-only) still warns.
        let composer = element("composerField")
        must(composer, 5)
        composer.tap()
        composer.typeText("示例：未落盘草稿")
        must(text(containing: "暂时只在屏幕上"), 5)

        // Make storage writable again; hold the POST briefly so we can assert the disk flag while it is on the wire.
        phoneCanWrite(true)
        _ = mock.call("POST", "/dev/send-delay", body: ["ms": 2000])
        let beforeAllowed = mock.lastSeq()
        retry.tap()

        var allowedPosts: [MockGateway.Request] = []
        let deadline = Date().addingTimeInterval(10)
        while Date() < deadline {
            allowedPosts = mock.requests(since: beforeAllowed).filter { $0.method == "POST" && $0.path == messagePath }
            if !allowedPosts.isEmpty { break }
            usleep(100_000)
        }
        XCTAssertEqual(allowedPosts.count, 1, "retrying once writable must send once")
        let diskOnWire = (mock.call("GET", "/dev/outbox?conversationId=\(main)") as? [String: Any])?["messages"] as? [[String: Any]]
        XCTAssertEqual(diskOnWire?.first?["transmitted"] as? Bool, true,
                       "outbox on disk must already have transmitted=true when POST reaches the gateway")

        XCTAssertTrue(waitForDisappearance(retry, timeout: 10), "confirmed message clears the pending bubble")
        let finalPosts = mock.requests(since: beforeAllowed).filter { $0.method == "POST" && $0.path == messagePath }
        XCTAssertEqual(finalPosts.count, 1, "still only one POST after confirmation")
        XCTAssertEqual(finalPosts.first?.body?["clientId"] as? String, clientId, "clientId must stay unchanged")
        XCTAssertNotEqual(finalPosts.first?.body?["retry"] as? Bool, true, "first real transmission sends retry=false")
    }

    private func start(environment: [String: String] = [:]) throws -> String {
        guard let link = ProcessInfo.processInfo.environment["CATCAFE_PAIR_LINK"], !link.isEmpty else {
            throw XCTSkip("Start DevMock/mock_gateway.py and pass TEST_RUNNER_CATCAFE_PAIR_LINK.")
        }
        continueAfterFailure = false
        mock = try XCTUnwrap(MockGateway(link: link), "the pair link names the mock")
        app = XCUIApplication()
        app.launchEnvironment = environment
        app.launch()
        pairIfAsked(link)
        openMain()
        return link
    }

    private func pairIfAsked(_ link: String) {
        let field = element("pairLinkField")
        if field.waitForExistence(timeout: 6) {
            field.tap()
            field.typeText(link)
            app.buttons["pairConnect"].tap()
        }
    }

    private func openMain() {
        open(main)
    }

    private func open(_ conversationId: String) {
        let line = element("star-\(conversationId)")
        if !line.waitForExistence(timeout: 20) { shot("p00-no-line") }
        must(line, 1)
        // A line cut by the bottom edge counts as hittable, so it is not scrolled to, and the tap lands on what
        // covers the edge: bring it well inside the screen first.
        let bottom = app.windows.firstMatch.frame.maxY - 120
        for _ in 0..<4 where line.frame.maxY > bottom { app.swipeUp() }
        line.tap()
        must(element("composerField"), 10)
    }

    /// Back home (from a conversation, or already there), 全部 → 重新配对 → 断开并重新配对, then `link`.
    private func pairAgain(_ link: String) {
        askToUnpair()
        must(element("pairLinkField"), 10)
        pairIfAsked(link)
    }

    /// Opens the drawer and taps the bottom-right Settings gear button.
    private func openSettings() {
        let drawer = app.buttons["drawerButton"]
        must(drawer, 10)
        drawer.tap()
        let gear = app.buttons["drawerSettings"]
        must(gear, 5)
        gear.tap()
        must(app.buttons["settingsDone"], 10)
    }

    /// Back home (from a conversation, or already there), Drawer → 设置 → 重新配对 → 断开并重新配对.
    private func askToUnpair() {
        let back = app.navigationBars.buttons.element(boundBy: 0)
        if back.exists { back.tap() }
        openSettings()
        let again = app.buttons["macRepair"].exists ? app.buttons["macRepair"] : app.buttons["重新配对"]
        for _ in 0..<6 where !(again.exists && again.isHittable) { app.swipeUp() }
        must(again, 5)
        again.tap()
        let confirm = app.buttons["断开并重新配对"]
        must(confirm, 5)
        confirm.tap()
    }

    /// This Mac's folder on the simulator made read-only (as a full phone would refuse writes), or writable again.
    private func phoneCanWrite(_ writable: Bool) {
        let answer = mock.call("POST", "/dev/phone-storage", body: ["writable": writable]) as? [String: Any]
        XCTAssertEqual(answer?["writable"] as? Bool, writable, "start the mock with --sim <simulator udid>")
    }

    /// Opens Photos from the composer `+` menu, waits until the photo grid has finished loading
    /// (avoiding cold-start "Loading…" taps), selects `count` photos and confirms.
    private func pickPhotos(_ count: Int, shotName: String? = nil) {
        app.buttons["composerPlus"].tap()
        let photos = app.buttons["相册"]
        must(photos, 5)
        photos.tap()
        // Wait for the PhotosPicker sheet to finish loading real photo cells rather than tapping "Loading…".
        let loading = app.descendants(matching: .any).matching(
            NSPredicate(format: "label CONTAINS[c] 'Loading' OR label CONTAINS '正在载入' OR label CONTAINS '加载中'")
        ).firstMatch
        let deadline = Date().addingTimeInterval(20)
        while Date() < deadline {
            let hasPhotoCell = app.cells.count > 0 || app.scrollViews.images.count > 0
            if hasPhotoCell && !loading.exists { break }
            RunLoop.current.run(until: Date().addingTimeInterval(0.35))
        }
        must(app.images.firstMatch, 10)
        sleep(1)
        if let shotName { shot(shotName) }
        let photoCells = app.scrollViews.images
        for i in 0..<count {
            if photoCells.count > i, photoCells.element(boundBy: i).isHittable {
                photoCells.element(boundBy: i).tap()
            } else {
                let xs = [0.17, 0.5, 0.83]
                app.coordinate(withNormalizedOffset: CGVector(dx: xs[min(i, xs.count - 1)], dy: 0.45)).tap()
            }
        }
        let confirm = app.buttons.matching(NSPredicate(format: "label IN %@", ["Add", "添加", "完成", "Done"])).firstMatch
        if confirm.waitForExistence(timeout: 5) {
            confirm.tap()
        } else {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.905, dy: 0.165)).tap()
        }
    }

    private func waitCount(_ query: XCUIElementQuery, _ count: Int, timeout: TimeInterval = 10,
                           file: StaticString = #filePath, line: UInt = #line) {
        let reached = expectation(for: NSPredicate(format: "count == %d", count), evaluatedWith: query)
        let result = XCTWaiter.wait(for: [reached], timeout: timeout)
        if result != .completed { shot("fail-expected-\(count)-saw-\(query.count)") }
        XCTAssertEqual(result, .completed, "expected \(count) of \(query)", file: file, line: line)
    }

    // MARK: Helpers

    private func element(_ id: String) -> XCUIElement {
        app.descendants(matching: .any)[id].firstMatch
    }

    private func text(containing fragment: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", fragment)).firstMatch
    }

    /// The kept send waits for 重试: the phone never sends it again by itself, as a new message (another clientId) or
    /// as a retry. Its one send may reach the mock twice: one that times out on the Mac's first address is tried on
    /// the next with the same clientId, and the gateway answers both with that one send.
    private func assertNotSentAgainOnItsOwn(_ sends: [MockGateway.Request], file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertFalse(sends.isEmpty, "it was sent once", file: file, line: line)
        XCTAssertEqual(Set(sends.compactMap { $0.body?["clientId"] as? String }).count, 1, "one message", file: file, line: line)
        XCTAssertFalse(sends.contains { $0.body?["retry"] as? Bool == true }, "not retried on its own", file: file, line: line)
    }

    private func must(_ element: XCUIElement, _ timeout: TimeInterval, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(element.waitForExistence(timeout: timeout), "missing \(element)", file: file, line: line)
    }

    private func waitForDisappearance(_ element: XCUIElement, timeout: TimeInterval) -> Bool {
        let gone = expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: element)
        return XCTWaiter.wait(for: [gone], timeout: timeout) == .completed
    }

    private func tapSend(file: StaticString = #filePath, line: UInt = #line) {
        let button = app.buttons["composerSend"]
        let enabled = expectation(for: NSPredicate(format: "isEnabled == true"), evaluatedWith: button)
        XCTAssertEqual(XCTWaiter.wait(for: [enabled], timeout: 8), .completed, "send stayed disabled", file: file, line: line)
        button.tap()
    }

    private func shot(_ name: String) {
        let screenshot = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let dir = ProcessInfo.processInfo.environment["CATCAFE_SHOTS_DIR"] {
            try? screenshot.pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
        }
    }
}
