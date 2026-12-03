import XCTest

/// Walks the first installable version end to end against `DevMock/mock_gateway.py`:
/// pairing by the paste field; home with its lead conversations and the folded older ones;
/// a lead conversation with folded and expanded earlier parts and the 看原线程 switch; every
/// state of a conversation; links, groups, the children sheet; offline; the corner list;
/// the home composer; long-press taking a conversation off home and putting it back from the
/// full list; and home with no lead conversations.
///
/// Needs the mock running and its link passed in (skipped otherwise):
///   TEST_RUNNER_CATCAFE_PAIR_LINK='catcafe://pair?...' xcodebuild test -only-testing:CatCafeUITests ...
/// Screenshots are attached to the result bundle (and written to CATCAFE_SHOTS_DIR when set).
final class FirstVersionFlowTests: XCTestCase {
    private var app: XCUIApplication!
    private let main = "thread_demo_main"
    /// The fixture's 「学习」 conversation: a lead line by its home label, not by its title.
    private let learningId = "thread_demo_learning"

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

        // 2–3. Home: the lead conversations, the quiet ones folded into one row.
        let mainLine = app.buttons["line-\(main)"]
        must(mainLine, 20)
        sleep(3) // avatars and the event stream settle
        shot("02-home-lines")
        app.buttons["olderLines"].tap()
        must(app.buttons["line-thread_demo_lead_old"], 5)
        sleep(1)
        shot("03-home-older-expanded")
        // The older ones take the same long-press as the active ones (left alone here; step 21 uses it).
        app.buttons["line-thread_demo_lead_old"].press(forDuration: 1.2)
        must(app.buttons["从首页拿掉"], 5)
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8)).tap() // the empty, dimmed part of home
        XCTAssertTrue(waitForDisappearance(app.buttons["从首页拿掉"], timeout: 3), "the menu closes without acting")
        XCTAssertTrue(app.buttons["line-thread_demo_lead_old"].exists)
        app.buttons["olderLines"].tap()
        sleep(1)

        // 4–6. A lead conversation: earlier parts folded, one expanded, then 看原线程.
        mainLine.tap()
        let fold = app.buttons["earlier-msg_demo_0203"]
        must(fold, 10)
        sleep(2)
        shot("04-lead-folded")
        fold.tap()
        must(text(containing: "我去推理优化那条线看一下最新的对照"), 5)
        sleep(1)
        shot("05-lead-expanded")
        app.buttons["originalToggle"].tap()
        sleep(1)
        XCTAssertFalse(app.buttons["earlier-msg_demo_0203"].exists, "the original thread shows no folds")
        shot("06-original-thread")
        app.buttons["originalToggle"].tap()
        must(app.buttons["earlier-msg_demo_0203"], 5)

        // 7–9. A slow reply: thinking, words streaming in, then stop it.
        send("慢慢说：今晚能装上吗？")
        must(app.buttons["stopButton"], 10)
        dismissKeyboard()
        shot("07-thinking")
        sleep(5)
        shot("08-streaming")
        app.buttons["stopButton"].tap()
        must(text(containing: "停下了"), 10)
        shot("09-stopped")

        // 10–11. A failed send, its retry, and the reply: its earlier parts folded, with a card.
        send("这条先失败一下")
        must(app.buttons["retryFailed"], 10)
        dismissKeyboard()
        shot("10-failed")
        app.buttons["retryFailed"].tap()
        let groupChip = app.buttons["cardLink-这件事的 4 条线"]
        must(groupChip, 15)
        sleep(1)
        shot("11-reply-folded-with-card")

        // 12. A card link to a group.
        groupChip.tap()
        must(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'row-'")).firstMatch, 10)
        sleep(2)
        shot("12-group")
        back()

        // 13. A Markdown link in a card opens that conversation at that message.
        let inline = app.links["看「总」那条"]
        if !inline.waitForExistence(timeout: 3) || !inline.isHittable {
            app.swipeDown(velocity: .slow)
        }
        must(inline, 5)
        inline.tap()
        must(text(containing: "网关插件做好了"), 10)
        sleep(2)
        shot("13-link-target")

        // 14. Children sheet.
        app.buttons["childrenRow"].firstMatch.tap()
        must(app.buttons["childrenDone"], 10)
        sleep(2)
        shot("14-children-sheet")
        app.buttons["childrenDone"].tap()
        sleep(1)
        back()

        // 15. Stop after the cat already started a new run: 409.
        send("开始新一轮")
        must(app.buttons["stopButton"], 10)
        dismissKeyboard()
        app.buttons["stopButton"].tap()
        must(app.staticTexts["它已经开始新一轮了"], 10)
        shot("15-stop-409")
        sleep(3)

        // 16–17. Offline: the bar, history readable, the draft kept; then it reconnects.
        send("断网试试")
        let bar = element("offlineBar")
        must(bar, 20)
        let composer = element("composerField")
        composer.tap()
        composer.typeText("这句先存着，连上再发")
        dismissKeyboard()
        sleep(1)
        shot("16-offline")
        XCTAssertTrue(waitForDisappearance(bar, timeout: 60), "never reconnected")
        sleep(1)
        shot("17-reconnected-draft-kept")
        // Send the kept draft so it does not linger in the composer.
        app.buttons["composerSend"].tap()
        sleep(2)
        back()

        // 18–19. The corner list, and a needs-you item opening its conversation at that message.
        must(app.buttons["allButton"], 10)
        app.buttons["allButton"].tap()
        must(app.buttons["allDone"], 10)
        sleep(2)
        shot("18-all-sheet")
        let decision = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'needsYou-decision'")).firstMatch
        must(decision, 10)
        decision.tap()
        must(text(containing: "这一轮的对照结果"), 10)
        sleep(1)
        shot("19-needs-you-target")
        back()

        // 20. The home composer sends to composeTarget and opens it.
        let compose = app.buttons["homeComposeButton"]
        must(compose, 10)
        compose.tap()
        let homeField = element("composerField")
        must(homeField, 5)
        homeField.typeText("从首页说一句")
        app.buttons["composerSend"].tap()
        must(text(containing: "从首页说一句"), 10)
        sleep(4)
        dismissKeyboard()
        shot("20-sent-from-home")
        back()

        // 21–22. Long-press a lead conversation on home → 从首页拿掉: it leaves at once, and stays
        // off after a pull to refresh and after the app starts again.
        let learning = app.buttons["line-\(learningId)"]
        must(learning, 10)
        learning.press(forDuration: 1.2)
        let takeOff = app.buttons["从首页拿掉"]
        must(takeOff, 5)
        shot("21-home-long-press")
        takeOff.tap()
        XCTAssertTrue(waitForDisappearance(learning, timeout: 3), "taken off home at once")
        pullToRefresh()
        XCTAssertFalse(learning.exists, "still off home after a refresh")
        app.terminate()
        app.launch()
        must(mainLine, 20)
        sleep(3)
        XCTAssertFalse(learning.exists, "still off home after the app starts again")
        shot("22-off-home")

        // 23. It is still in the full list; long-press it there → 放进首页.
        app.buttons["allButton"].tap()
        must(app.buttons["allDone"], 10)
        let row = app.buttons["row-\(learningId)"]
        scrollToHittable(row)
        row.press(forDuration: 1.2)
        let putOn = app.buttons["放进首页"]
        must(putOn, 5)
        XCTAssertFalse(app.buttons["从首页拿掉"].exists, "a conversation off home only offers 放进首页")
        shot("23-full-list-long-press")
        putOn.tap()
        must(app.staticTexts["放进首页了"], 5)
        app.buttons["allDone"].tap()

        // 24. Back on home, and still there after a refresh.
        must(learning, 10)
        pullToRefresh()
        XCTAssertTrue(learning.exists, "still on home after a refresh")
        shot("24-back-on-home")

        // 25. Home with no lead conversations (the mock takes every one off on 清空指挥).
        mainLine.tap()
        must(element("composerField"), 10)
        send("清空指挥")
        sleep(2)
        back()
        must(element("emptyLines"), 10)
        sleep(1)
        shot("25-home-no-lines")
        XCTAssertFalse(app.buttons["homeComposeButton"].exists, "no composeTarget, no composer")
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

    /// Drags home down from its top, as the owner pulls to refresh, and lets the fetch land.
    private func pullToRefresh() {
        let top = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.12))
        top.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8)))
        sleep(3)
    }

    /// Scrolls the list up until the element is on screen (the full list loads pages as it scrolls).
    private func scrollToHittable(_ element: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
        for _ in 0..<10 where !(element.exists && element.isHittable) {
            app.swipeUp(velocity: .slow)
            sleep(1)
        }
        XCTAssertTrue(element.exists && element.isHittable, "never scrolled to \(element)", file: file, line: line)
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
