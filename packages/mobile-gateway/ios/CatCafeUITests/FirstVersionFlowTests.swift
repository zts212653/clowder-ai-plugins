import XCTest

/// Walks the first installable version end to end against `DevMock/mock_gateway.py`:
/// pairing by the paste field, the front desk and every state on it, in-app links and
/// card links, a conversation with its children sheet and a 409 stop, offline, a group,
/// and the corner list.
///
/// Needs the mock running and its link passed in (skipped otherwise):
///   TEST_RUNNER_CATCAFE_PAIR_LINK='catcafe://pair?...' xcodebuild test -only-testing:CatCafeUITests ...
/// Screenshots are attached to the result bundle (and written to CATCAFE_SHOTS_DIR when set).
final class FirstVersionFlowTests: XCTestCase {
    private var app: XCUIApplication!

    func testFirstVersionFlow() throws {
        let env = ProcessInfo.processInfo.environment
        guard let link = env["CATCAFE_PAIR_LINK"], !link.isEmpty else {
            throw XCTSkip("Start DevMock/mock_gateway.py and pass TEST_RUNNER_CATCAFE_PAIR_LINK.")
        }
        continueAfterFailure = false
        app = XCUIApplication()
        app.launch()

        // 1. Pairing by the paste field.
        let field = element("pairLinkField")
        must(field, 10)
        shot("01-pairing")
        field.tap()
        field.typeText(link)
        app.buttons["pairConnect"].tap()

        // 2. The app opens into the front desk.
        must(app.buttons["allButton"], 20)
        must(element("composerField"), 5)
        sleep(3) // avatars and the event stream settle
        shot("02-front-desk")
        app.swipeDown(velocity: .slow)
        sleep(1)
        shot("03-front-desk-earlier")
        // Scrolling up to the oldest loaded message fetches the page before it (before=).
        for _ in 0..<4 { app.swipeDown(velocity: .fast) }
        must(text(containing: "示例旧消息"), 10)
        sleep(1)
        shot("03b-older-page")

        // 3–5. A slow reply: thinking, words streaming in, then stop it.
        send("慢慢说：今晚能装上吗？")
        must(app.buttons["stopButton"], 10)
        dismissKeyboard()
        shot("04-thinking")
        sleep(5)
        shot("05-streaming")
        app.buttons["stopButton"].tap()
        must(text(containing: "停下了"), 10)
        shot("06-stopped")

        // 6–7. A failed send, its retry, and the reply with a card.
        send("这条先失败一下")
        must(app.buttons["retryFailed"], 10)
        dismissKeyboard()
        shot("07-failed")
        app.buttons["retryFailed"].tap()
        let groupChip = app.buttons["cardLink-这件事的 4 条线"]
        must(groupChip, 15)
        sleep(1)
        shot("08-reply-with-card")

        // 8. A card link to a group.
        groupChip.tap()
        must(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'row-'")).firstMatch, 10)
        sleep(2)
        shot("09-group")
        back()

        // 9. A Markdown link in a card opens that conversation at that message.
        let inline = app.links["看「总」那条"]
        if !inline.waitForExistence(timeout: 3) || !inline.isHittable {
            app.swipeDown(velocity: .slow)
        }
        must(inline, 5)
        inline.tap()
        must(app.buttons["childrenRow"], 10)
        sleep(2)
        shot("10-link-target")

        // 10. Children sheet of that conversation.
        app.buttons["childrenRow"].tap()
        must(app.buttons["childrenDone"], 10)
        sleep(2)
        shot("11-children-sheet")
        app.buttons["childrenDone"].tap()
        sleep(1)

        // 11. Stop after the cat already started a new run: 409.
        send("开始新一轮")
        must(app.buttons["stopButton"], 10)
        dismissKeyboard()
        app.buttons["stopButton"].tap()
        must(app.staticTexts["它已经开始新一轮了"], 10)
        shot("12-stop-409")
        sleep(3)
        back()

        // 12–13. Offline on the front desk: the bar, history readable, the draft kept; then it reconnects.
        must(app.buttons["allButton"], 10)
        send("断网试试")
        let bar = element("offlineBar")
        must(bar, 20)
        let composer = element("composerField")
        composer.tap()
        composer.typeText("这句先存着，连上再发")
        dismissKeyboard()
        sleep(1)
        shot("13-offline")
        XCTAssertTrue(waitForDisappearance(bar, timeout: 60), "never reconnected")
        sleep(1)
        shot("14-reconnected-draft-kept")

        // 14–16. The corner list, and a needs-you item opening its conversation at that message.
        app.buttons["allButton"].tap()
        must(app.buttons["allDone"], 10)
        sleep(2)
        shot("15-all-sheet")
        app.swipeUp()
        sleep(1)
        shot("16-all-sheet-list")
        app.swipeDown()
        app.swipeDown()
        let decision = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'needsYou-decision'")).firstMatch
        must(decision, 10)
        decision.tap()
        must(text(containing: "这一轮的对照结果"), 10)
        sleep(1)
        shot("17-needs-you-target")
        back()
        must(app.buttons["allButton"], 10)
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

    private func send(_ text: String) {
        let field = element("composerField")
        field.tap()
        field.typeText(text)
        app.buttons["composerSend"].tap()
    }

    /// Taps the empty left margin of the history (no links or buttons there): the list's tap
    /// puts the keyboard away, as it does for the owner.
    private func dismissKeyboard() {
        // The simulator's one-time "slide to type" tip sits over the keyboard.
        let tip = app.buttons["Continue"]
        if tip.exists { tip.tap() }
        guard app.keyboards.count > 0 else { return }
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.02, dy: 0.3)).tap()
        sleep(1)
    }

    private func back() {
        app.navigationBars.buttons.element(boundBy: 0).tap()
        sleep(1)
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
