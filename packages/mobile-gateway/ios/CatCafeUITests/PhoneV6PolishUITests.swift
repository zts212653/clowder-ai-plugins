import XCTest

/// End-to-end UI regression and 390pt screenshot suite for the 4 v6 polish fixes:
/// 1. Decided thread-proposal cards strip pending buttons and render desktop-aligned receipts
///    (`已同意 · 对话已开 · 打开 ›`, `已拒绝` + `理由：`), while pending cards keep buttons.
/// 2. Card fields with long/multiline/Markdown content render full-width formatted Markdown
///    (stacked below the label, no raw `**`, no ~25% right-column indent).
/// 3. Sub-thread labels renamed from 「它开出去的」 to 「子对话」 (strip, sheet, menu).
/// 4. Conversation top bar cat follows the cat actually running (and immediate optimistic `@cat`
///    on a brand-new conversation with `preferredCats: []`, zero default-cat flash), while
///    composer placeholder reflects host `defaultRecipients` (`发给 <cat>…`).
final class PhoneV6PolishUITests: XCTestCase {
    private var app: XCUIApplication!
    private var mock: MockGateway!
    private var screenshotDir: String?

    func testPolishFixesAndScreenshots() throws {
        let env = ProcessInfo.processInfo.environment
        guard let link = env["CATCAFE_PAIR_LINK"], !link.isEmpty else {
            throw XCTSkip("Start DevMock/mock_gateway.py and pass TEST_RUNNER_CATCAFE_PAIR_LINK.")
        }
        screenshotDir = env["CATCAFE_SCREENSHOT_DIR"]
        continueAfterFailure = false
        mock = try XCTUnwrap(MockGateway(link: link))
        app = XCUIApplication()
        app.launch()

        if element("pairLinkField").waitForExistence(timeout: 5) {
            pair(with: link)
        }
        must(element("star-thread_demo_main"), 20, tag: "home")

        // Seed synthetic polish fixtures (approved, rejected, pending proposal cards + non-lead running cat).
        mock.call("POST", "dev/polish-fixtures")

        // --- 1. Approved proposal card: no buttons, desktop receipt + tappable 「打开 ›」, full-width Markdown ---
        openConversationFromDrawer(query: "已同意", conversationId: "thread_demo_polish_approved")
        let approvedReceipt = element("cardResolution")
        must(approvedReceipt, 10, tag: "approved-receipt")
        XCTAssertTrue(app.staticTexts["已同意 · 对话已开"].waitForExistence(timeout: 5), "approved receipt uses desktop copy")
        let openChildBtn = app.buttons["cardResolutionOpen"]
        must(openChildBtn, 5, tag: "approved-open-button")
        XCTAssertFalse(app.buttons["批准并创建"].exists, "decided card must not render pending approve button")
        XCTAssertFalse(app.buttons["驳回"].exists, "decided card must not render pending reject button")
        assertNoRawMarkdownAsterisks()
        sleep(1)
        shot("polish-01-approved-card")

        // Tap 「打开 ›」 -> navigates to the created child conversation.
        openChildBtn.tap()
        must(app.textViews.matching(NSPredicate(format: "value CONTAINS %@", "子对话已经建好")).firstMatch, 10, tag: "child-thread-body")
        popBack()
        popBack()

        // --- 2. Rejected proposal card: no buttons, 「已拒绝」 + 「理由：…」 ---
        openConversationFromDrawer(query: "已拒绝", conversationId: "thread_demo_polish_rejected")
        must(element("cardResolution"), 10, tag: "rejected-receipt")
        XCTAssertTrue(app.staticTexts["已拒绝"].waitForExistence(timeout: 5))
        XCTAssertTrue(
            app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "理由：手机和电脑统一用同一套规则与文案")).firstMatch.waitForExistence(timeout: 5),
            "rejected card shows desktop-aligned reason line"
        )
        XCTAssertFalse(app.buttons["批准并创建"].exists, "rejected card must not render pending approve button")
        XCTAssertFalse(app.buttons["驳回"].exists, "rejected card must not render pending reject button")
        assertNoRawMarkdownAsterisks()
        sleep(1)
        shot("polish-02-rejected-card")
        popBack()

        // --- 3. Pending proposal card: buttons remain intact + full-width Markdown field ---
        openConversationFromDrawer(query: "待批", conversationId: "thread_demo_polish_pending")
        must(app.buttons["批准并创建"], 10, tag: "pending-approve")
        must(app.buttons["驳回"], 5, tag: "pending-reject")
        XCTAssertFalse(element("cardResolution").exists, "pending card must not show decided receipt")
        assertNoRawMarkdownAsterisks()
        sleep(1)
        shot("polish-03-pending-card")
        popBack()

        // --- 4. Sub-threads header strip & sheet renamed to 「子对话」 ---
        must(element("star-thread_demo_main"), 10, tag: "home-main")
        element("star-thread_demo_main").tap()
        let childrenRow = element("childrenRow")
        must(childrenRow, 10, tag: "subthreads-row")
        XCTAssertTrue(childrenRow.label.contains("子对话"), "children strip must say 子对话, saw: \(childrenRow.label)")
        XCTAssertFalse(childrenRow.label.contains("它开出去的"), "legacy copy 它开出去的 must be gone")
        sleep(1)
        shot("polish-04-subthreads-header")

        // Open sheet and confirm sheet title uses 「子对话」.
        childrenRow.tap()
        let childrenDone = app.buttons["childrenDone"]
        must(childrenDone, 6, tag: "children-sheet")
        XCTAssertTrue(
            app.navigationBars.matching(NSPredicate(format: "identifier CONTAINS %@", "子对话")).firstMatch.waitForExistence(timeout: 5)
                || app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "子对话")).firstMatch.exists,
            "children sheet title must say 子对话"
        )
        childrenDone.tap()
        must(childrenRow, 6)
        popBack()

        // --- 5. Non-lead cat actively running in top bar + composer placeholder from host defaultRecipients ---
        openConversationFromDrawer(query: "非主猫", conversationId: "thread_demo_polish_running")
        let runningHeader = element("conversationHeader")
        must(runningHeader, 10, tag: "running-header")
        XCTAssertTrue(runningHeader.label.contains("小星星"), "top bar must show actively running cat 小星星, saw: \(runningHeader.label)")
        XCTAssertFalse(runningHeader.label.contains("宪宪"), "top bar must not show idle lead cat 宪宪 while 小星星 is running")
        let runningComposer = element("composerField")
        must(runningComposer, 6, tag: "running-composer")
        XCTAssertEqual(runningComposer.label, "发给 小星星…", "composer placeholder must follow host defaultRecipients")
        sleep(1)
        shot("polish-05-running-cat-header")
        popBack()

        // --- 6. New conversation with leading `@codex63-astra` switches top bar immediately without flashing Opus ---
        must(app.buttons["newConversationButton"], 8, tag: "home-new-btn")
        app.buttons["newConversationButton"].tap()
        must(element("newConversationView"), 8, tag: "new-convo-view")
        let newField = element("composerField")
        must(newField, 6, tag: "new-composer")
        newField.tap()
        newField.typeText("@codex63-astra 嘿嘿来聊聊新功能！")
        must(element("composerRecipient"), 10, tag: "new-routing-line")

        let seqBeforeCreate = mock.lastSeq()
        app.buttons["composerSend"].tap()

        // Immediately verify top bar shows 小星星 (never flashing 宪宪).
        let newHeader = element("conversationHeader")
        must(newHeader, 10, tag: "new-convo-header")
        XCTAssertTrue(newHeader.label.contains("小星星"), "new conversation top bar must immediately show @mentioned 小星星, saw: \(newHeader.label)")
        XCTAssertFalse(newHeader.label.contains("宪宪"), "new conversation top bar must never flash default cat 宪宪")

        // Verify POST /v1/conversations explicitly passed preferredCats: [] so lead-cat is not pinned to opus55.
        let deadline = Date().addingTimeInterval(5)
        var createReq: MockGateway.Request?
        while Date() < deadline {
            createReq = mock.requests(since: seqBeforeCreate).first {
                $0.method == "POST" && $0.path == "/v1/conversations"
            }
            if createReq != nil { break }
            usleep(150_000)
        }
        XCTAssertNotNil(createReq, "first send must create conversation")
        let sentPreferred = createReq?.body?["preferredCats"] as? [String]
        XCTAssertEqual(sentPreferred, [], "explicit leading @cat must send preferredCats: [] instead of default opus55")

        // Wait briefly so mock transitions into 小星星 thinking/streaming state and capture screenshot.
        sleep(2)
        XCTAssertTrue(newHeader.label.contains("小星星"), "top bar stays on 小星星 while active, saw: \(newHeader.label)")
        XCTAssertFalse(app.staticTexts["codex63-astra"].exists, "streaming author header must show cat display name rather than raw catId")
        let newConvoComposer = element("composerField")
        must(newConvoComposer, 6)
        XCTAssertEqual(newConvoComposer.label, "发给 小星星…", "new conversation placeholder follows 小星星")
        shot("polish-06-new-convo-mention")
    }

    // MARK: Helpers

    private func openConversationFromDrawer(query: String, conversationId: String) {
        let drawerBtn = app.buttons["drawerButton"]
        must(drawerBtn, 10, tag: "drawerButton")
        drawerBtn.tap()
        let search = element("drawerSearch")
        must(search, 6, tag: "drawerSearch")
        search.tap()
        search.typeText(query)
        let row = app.buttons["drawerRow-\(conversationId)"]
        must(row, 10, tag: "drawerRow-\(conversationId)")
        row.tap()
        must(element("composerField"), 10, tag: "conversation-\(conversationId)")
    }

    private func popBack() {
        let back = app.navigationBars.buttons.element(boundBy: 0)
        must(back, 6, tag: "navBack")
        back.tap()
    }

    private func assertNoRawMarkdownAsterisks(file: StaticString = #filePath, line: UInt = #line) {
        let rawStatic = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "**")).count
        let rawTextViews = app.textViews.matching(NSPredicate(format: "value CONTAINS %@", "**")).count
        XCTAssertEqual(rawStatic, 0, "rendered card static text must not contain raw ** markers", file: file, line: line)
        XCTAssertEqual(rawTextViews, 0, "rendered card text views must not contain raw ** markers", file: file, line: line)
    }

    private func pair(with link: String) {
        if let url = URL(string: link) {
            app.open(url)
            let connect = app.buttons["pairConnect"]
            let deadline = Date().addingTimeInterval(6)
            while Date() < deadline {
                if element("star-thread_demo_main").exists { return }
                if connect.exists && connect.isEnabled {
                    connect.tap()
                    return
                }
                usleep(200_000)
            }
            if element("star-thread_demo_main").exists { return }
        }
        let field = element("pairLinkField")
        must(field, 5, tag: "pairLinkField")
        field.tap()
        field.typeText(link)
        let connect = app.buttons["pairConnect"]
        must(connect, 5, tag: "pairConnect")
        connect.tap()
    }

    private func element(_ id: String) -> XCUIElement {
        app.descendants(matching: .any)[id]
    }

    private func must(_ el: XCUIElement, _ timeout: TimeInterval, tag: String? = nil, file: StaticString = #filePath, line: UInt = #line) {
        if !el.waitForExistence(timeout: timeout) {
            shot("fail-missing-\(tag ?? el.identifier)")
            XCTFail("missing element: \(el)", file: file, line: line)
        }
    }

    private func shot(_ name: String) {
        guard let dir = screenshotDir, !dir.isEmpty else { return }
        let fm = FileManager.default
        try? fm.createDirectory(atPath: dir, withIntermediateDirectories: true)
        let img = XCUIScreen.main.screenshot().pngRepresentation
        let url = URL(fileURLWithPath: dir).appendingPathComponent("\(name).png")
        try? img.write(to: url)
    }
}
