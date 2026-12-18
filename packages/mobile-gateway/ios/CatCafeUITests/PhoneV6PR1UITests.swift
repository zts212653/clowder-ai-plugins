import XCTest

/// End-to-end UI regression and 390pt screenshot suite for v6 Phone App PR1:
/// 1. Home (top ≤2 cards, pinned-first rows + separator, bottom 3 tabs, no orange button)
/// 2. Left Drawer (search, 「更多」, 置顶/全部, bottom 新对话 + 设置) & Settings
/// 3. 「总」 tab (picker when untagged without title guessing, tagging via PUT /general, live Screen 3)
/// 4. New Conversation + `@` mention picker (desktop order + pinyin) + `+` attachment menu
/// 5. Conversation + Quote (native UITextView character selection 「引用」 + long-press + grey bar + wire payload)
/// 6. 250-message conversation scroll performance with read-only UITextView cells
/// 7. Works placeholder tab
final class PhoneV6PR1UITests: XCTestCase {
    private var app: XCUIApplication!
    private var mock: MockGateway!

    func testPhoneV6PR1FlowAndScreenshots() throws {
        let env = ProcessInfo.processInfo.environment
        guard let link = env["CATCAFE_PAIR_LINK"], !link.isEmpty else {
            throw XCTSkip("Start DevMock/mock_gateway.py and pass TEST_RUNNER_CATCAFE_PAIR_LINK.")
        }
        continueAfterFailure = false
        mock = try XCTUnwrap(MockGateway(link: link))
        app = XCUIApplication()
        app.launch()

        // Pair if needed.
        if element("pairLinkField").waitForExistence(timeout: 5) {
            let field = element("pairLinkField")
            field.tap()
            field.typeText(link)
            app.buttons["pairConnect"].tap()
        }

        // --- 1. Screen 1: Home ---
        let mainRow = element("star-thread_demo_main")
        must(mainRow, 20)
        must(element("waitingCard"), 5)
        must(element("shelvedCard"), 5)
        must(element("bottomTabBar"), 5)
        must(element("pinnedSeparator"), 5)
        XCTAssertFalse(app.buttons["homeComposeButton"].exists, "orange home composer removed in v6")
        XCTAssertFalse(app.buttons["allButton"].exists, "top-right 全部 removed in v6")
        sleep(2)
        shot("v6-01-home")

        // Verify 「先放着」 on shelved card dismisses the first stale item cleanly.
        let seqBeforeLeave = mock.lastSeq()
        app.buttons["shelvedLeave"].tap()
        sleep(1)
        let dismissed = mock.requests(since: seqBeforeLeave).contains { $0.path == "/v1/stale/dismiss" }
        XCTAssertTrue(dismissed, "先放着 dismisses the shelved item")
        mock.call("POST", "dev/reset-home")
        must(element("shelvedCard"), 10)

        // --- 2. Screen 2: Left Drawer + More + Settings ---
        app.buttons["drawerButton"].tap()
        must(element("drawerOverlay"), 5)
        sleep(1)
        shot("v6-02-drawer")

        // Live search filters the drawer list.
        let search = element("drawerSearch")
        must(search, 5)
        search.tap()
        search.typeText("推理")
        sleep(1)
        XCTAssertTrue(app.buttons["drawerRow-thread_demo_lead_inference"].waitForExistence(timeout: 5)
                      || app.buttons["drawerPinned-thread_demo_lead_inference"].exists)
        shot("v6-02b-drawer-search")
        // Close search & open More sheet.
        app.buttons["drawerMore"].tap()
        must(app.buttons["moreDone"], 5)
        shot("v6-02c-more-sheet")
        app.buttons["moreDone"].tap()

        // Open Settings sheet from drawer bottom-right gear.
        app.buttons["drawerButton"].tap()
        must(app.buttons["drawerSettings"], 5)
        app.buttons["drawerSettings"].tap()
        must(app.buttons["settingsDone"], 5)
        must(app.buttons["macRepair"], 5)
        shot("v6-02d-settings")
        app.buttons["settingsDone"].tap()

        // --- 3. Screen 3: 「总」 tab (picker when untagged, then live 「总」) ---
        mock.call("POST", "dev/general", body: ["conversationId": NSNull()])
        sleep(1)
        app.buttons["tabGeneral"].tap()
        must(element("generalPicker"), 10)
        XCTAssertTrue(app.staticTexts["哪条是你的「总」？"].waitForExistence(timeout: 5))
        shot("v6-03a-general-picker")

        let seqBeforeGeneral = mock.lastSeq()
        let pickMain = app.buttons["pickGeneral-thread_demo_main"]
        must(pickMain, 5)
        pickMain.tap()
        must(element("generalHeaderTitle"), 10)
        must(element("composerField"), 10)
        must(element("bottomTabBar"), 5)
        let putGen = mock.requests(since: seqBeforeGeneral).first {
            $0.method == "PUT" && $0.path == "/v1/conversations/thread_demo_main/general"
        }
        XCTAssertNotNil(putGen, "picking 「总」 calls PUT /v1/conversations/:id/general")
        sleep(2)
        shot("v6-03b-general-chat")

        // --- 4. Screen 4: New Conversation + `@` mention picker + `+` sheet ---
        app.buttons["newConversationButton"].tap()
        must(element("newConversationView"), 10)
        let newField = element("composerField")
        must(newField, 5)
        sleep(1)
        shot("v6-04a-new-empty")

        // Type `@` -> popup shows cats in desktop order, without `@thread`.
        newField.tap()
        newField.typeText("帮我看一下 @")
        must(element("mentionPopup"), 5)
        XCTAssertTrue(app.buttons["mentionOption-@opus55"].exists)
        XCTAssertFalse(app.buttons["mentionOption-@thread"].exists, "New Conversation excludes @thread")
        shot("v6-04b-new-mention-popup")

        // Pinyin initials `ng` -> filters to 奶盖 (@gemini-neon).
        newField.typeText("ng")
        let neonOption = app.buttons["mentionOption-@gemini-neon"]
        must(neonOption, 5)
        neonOption.tap()
        XCTAssertTrue(waitForDisappearance(element("mentionPopup"), timeout: 3))
        newField.typeText("请审一下这个排法")

        // Tap `+` button -> shows 相册 / 拍照 / 文件 menu.
        app.buttons["composerPlus"].tap()
        must(app.buttons["相册"], 5)
        must(app.buttons["拍照"], 5)
        must(app.buttons["文件"], 5)
        shot("v6-04c-plus-sheet")
        if app.buttons["取消"].exists {
            app.buttons["取消"].tap()
        } else {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2)).tap()
        }
        sleep(1)

        // Send creates new conversation via POST /v1/conversations and sends first message.
        let seqBeforeCreate = mock.lastSeq()
        app.buttons["composerSend"].tap()
        sleep(2)
        let createReq = mock.requests(since: seqBeforeCreate).first { $0.method == "POST" && $0.path == "/v1/conversations" }
        XCTAssertNotNil(createReq, "first send in New Conversation calls POST /v1/conversations")
        XCTAssertTrue(app.buttons["conversationMore"].waitForExistence(timeout: 10), "transitioned into live ConversationView")
        // Return back.
        app.navigationBars.buttons.element(boundBy: 0).tap()

        // --- 5. Screen 5: Conversation + Character-level UITextView Quote & `⋯` Menu ---
        app.buttons["tabHome"].tap()
        must(element("star-thread_demo_lead_inference"), 10)
        element("star-thread_demo_lead_inference").tap()
        must(element("composerField"), 10)
        sleep(2)
        shot("v6-05a-conversation")

        // Check top-right `⋯` menu contains 置顶 & 设为「总」.
        app.buttons["conversationMore"].tap()
        must(app.buttons["设为「总」"], 5)
        shot("v6-05b-conversation-menu")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.5)).tap()
        sleep(1)

        // Select text inside a read-only UITextView message bubble -> native edit menu must include 「引用」.
        let msgTextView = app.textViews.matching(NSPredicate(format: "value CONTAINS %@", "今天推进了两件")).firstMatch
        let fallbackTextView = app.textViews.firstMatch
        let targetTV = msgTextView.waitForExistence(timeout: 5) ? msgTextView : fallbackTextView
        must(targetTV, 5)
        targetTV.doubleTap()
        let quoteMenuItem = app.menuItems["引用"]
        if !quoteMenuItem.waitForExistence(timeout: 4) {
            // Fallback: long-press whole message context menu if doubleTap didn't open edit menu on this line.
            targetTV.press(forDuration: 1.0)
        }
        let quoteBtn = quoteMenuItem.exists ? quoteMenuItem : app.buttons["引用"]
        must(quoteBtn, 5)
        shot("v6-05c-quote-menu")
        quoteBtn.tap()

        // Verify grey quote bar appears above composer.
        must(element("composerQuoteBar"), 5)
        shot("v6-05d-quote-bar")

        // Type reply and send; verify wire POST carries `quote`.
        let field5 = element("composerField")
        field5.tap()
        field5.typeText("这一句我同意")
        let seqBeforeQuoteSend = mock.lastSeq()
        app.buttons["composerSend"].tap()
        XCTAssertTrue(waitForDisappearance(element("composerQuoteBar"), timeout: 5))
        sleep(2)
        let quotePost = mock.requests(since: seqBeforeQuoteSend).first {
            $0.method == "POST" && $0.path.hasSuffix("/messages") && $0.body?["quote"] != nil
        }
        XCTAssertNotNil(quotePost, "sending with quote bar sends `quote` payload to gateway")
        shot("v6-05e-quote-sent")
        app.navigationBars.buttons.element(boundBy: 0).tap()

        // --- 6. 250-Message Scroll Smoothness Check (per @opus55) ---
        mock.call("POST", "dev/long-thread", body: ["conversationId": "thread_demo_long", "count": 250])
        app.buttons["drawerButton"].tap()
        must(element("drawerSearch"), 5)
        element("drawerSearch").tap()
        element("drawerSearch").typeText("250")
        let longRow = app.buttons["drawerRow-thread_demo_long"]
        must(longRow, 10)
        longRow.tap()
        must(element("composerField"), 10)
        sleep(1)

        let scrollStart = Date()
        for _ in 0..<6 {
            app.swipeDown(velocity: .fast)
        }
        for _ in 0..<4 {
            app.swipeUp(velocity: .fast)
        }
        let scrollElapsed = Date().timeIntervalSince(scrollStart)
        // Each XCTest swipe waits ~2.8s for scroll deceleration; 10 flicks without hang completes well under 45s.
        XCTAssertLessThan(scrollElapsed, 45.0, "250-message conversation with UITextView cells stayed responsive during rapid flicks (\(scrollElapsed)s)")
        XCTAssertTrue(element("composerField").isHittable, "composer remains responsive after scrolling 250 messages")
        shot("v6-06-long-thread-scrolled")
        app.navigationBars.buttons.element(boundBy: 0).tap()

        // --- 7. Screen 7: Works Placeholder Tab ---
        app.buttons["tabWorks"].tap()
        must(element("worksPlaceholder"), 5)
        sleep(1)
        shot("v6-07-works-placeholder")
    }

    // MARK: Helpers

    private func element(_ id: String) -> XCUIElement {
        app.descendants(matching: .any)[id]
    }

    private func must(_ element: XCUIElement, _ timeout: TimeInterval, file: StaticString = #filePath, line: UInt = #line) {
        if !element.waitForExistence(timeout: timeout) {
            shot("fail-missing-\(element.identifier)")
            XCTFail("Missing \(element)", file: file, line: line)
        }
    }

    private func waitForDisappearance(_ element: XCUIElement, timeout: TimeInterval) -> Bool {
        let pred = NSPredicate(format: "exists == false")
        return XCTWaiter.wait(for: [expectation(for: pred, evaluatedWith: element)], timeout: timeout) == .completed
    }

    private func shot(_ name: String) {
        let img = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: img)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let dir = ProcessInfo.processInfo.environment["CATCAFE_SHOTS_DIR"], !dir.isEmpty {
            let url = URL(fileURLWithPath: dir).appendingPathComponent("\(name).png")
            try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try? img.pngRepresentation.write(to: url)
        }
    }
}
