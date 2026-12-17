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
        let env = ProcessInfo.processInfo.environment
        guard let link = env["CATCAFE_PAIR_LINK"], !link.isEmpty else {
            throw XCTSkip("Start DevMock/mock_gateway.py and pass TEST_RUNNER_CATCAFE_PAIR_LINK.")
        }
        continueAfterFailure = false
        mock = try XCTUnwrap(MockGateway(link: link), "the pair link names the mock")
        app = XCUIApplication()
        app.launch()

        let field = element("pairLinkField")
        if field.waitForExistence(timeout: 6) {
            field.tap()
            field.typeText(link)
            app.buttons["pairConnect"].tap()
        }
        let mainLine = element("star-\(main)")
        if !mainLine.waitForExistence(timeout: 20) { shot("p00-no-main-line") }
        must(mainLine, 1)
        mainLine.tap()
        must(element("composerField"), 10)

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

    /// Opens Photos from the composer, taps `count` photos and confirms. The picker's cells change while it loads,
    /// so it taps where the grid is: photos whether or not its privacy note shows.
    private func pickPhotos(_ count: Int, shotName: String? = nil) {
        app.buttons["composerPhotos"].tap()
        must(app.images.firstMatch, 15)
        sleep(2)
        if let shotName { shot(shotName) }
        for x in [0.17, 0.5, 0.83].prefix(count) {
            app.coordinate(withNormalizedOffset: CGVector(dx: x, dy: 0.45)).tap()
        }
        let confirm = app.buttons.matching(NSPredicate(format: "label IN %@", ["Add", "添加", "完成", "Done"])).firstMatch
        if confirm.waitForExistence(timeout: 3) {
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
