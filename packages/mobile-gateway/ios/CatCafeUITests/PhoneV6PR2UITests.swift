import XCTest

/// End-to-end UI tests for PR2 (v6 Screens 6, 7, 8 + conversation rename & tappable work cards).
/// Also captures 390pt screenshots into `CATCAFE_SCREENSHOT_DIR` when set.
final class PhoneV6PR2UITests: XCTestCase {
    private var app: XCUIApplication!
    private var mock: MockGateway!
    private var screenshotDir: String?

    private let htmlRef = "work:" + String(repeating: "aa11", count: 16)
    private let vidRef = "work:" + String(repeating: "cc33", count: 16)

    func testPR2WorksViewerTasksAndRenameJourney() throws {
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
        must(element("bottomTabBar"), 5, tag: "bottomTabBar")

        // --- 1. Screen 7: Works Tab, filters & search ---
        app.buttons["tabWorks"].tap()
        must(element("worksTab"), 8)
        let htmlRow = element("workRow-\(htmlRef)")
        must(htmlRow, 10)
        must(element("workRow-\(vidRef)"), 5)
        sleep(1)
        shot("pr2-01-works-tab")

        // Filter to HTML works only.
        app.buttons["worksFilter-html"].tap()
        must(htmlRow, 8)
        XCTAssertFalse(element("workRow-\(vidRef)").waitForExistence(timeout: 2), "video work hidden under html filter")
        shot("pr2-02-works-filter-html")

        // Back to recent.
        app.buttons["worksFilter-recent"].tap()
        must(element("workRow-\(vidRef)"), 8)

        // --- 2. Screen 8: Video work shows cover first and NEVER auto-downloads /content ---
        let seqBeforeVideo = mock.requests().last?.seq ?? 0
        element("workRow-\(vidRef)").tap()
        must(element("workViewer"), 8)
        must(element("workVideoPlayButton"), 8)
        sleep(1)
        let afterVideoOpen = mock.requests(since: seqBeforeVideo)
        let autoFetchedVideo = afterVideoOpen.contains {
            $0.path.contains(vidRef) && $0.path.hasSuffix("/content")
        }
        XCTAssertFalse(autoFetchedVideo, "opening a video work must not auto-download video content before Play is tapped")
        shot("pr2-05-work-viewer-video")
        app.buttons["workViewerClose"].tap()
        must(element("worksTab"), 8)

        // --- 3. Screen 8: HTML work with revision menu, red pins, annotations sheet & bottom chat bar ---
        htmlRow.tap()
        must(element("workViewer"), 8)
        must(element("workRevisionMenu"), 8)
        must(element("workPinsBadge"), 8)
        must(element("workBottomChatBar"), 5)
        sleep(1)
        shot("pr2-03-work-viewer-html")

        // Open annotations list sheet and verify 2 seeded annotations are visible.
        app.buttons["workPinsBadge"].tap()
        must(app.staticTexts["全部批注（2）"], 6)
        sleep(1)
        shot("pr2-04-work-annotations")
        let annDone = app.buttons["annotationsDone"]
        must(annDone, 5)
        annDone.tap()
        must(element("workViewer"), 6)

        // Raise bottom "聊这件作品" conversation sheet.
        app.buttons["workBottomChatBar"].tap()
        let collapseBtn = app.buttons["workChatCollapse"]
        must(collapseBtn, 8)
        sleep(1)
        shot("pr2-06-work-bottom-chat")
        collapseBtn.tap()

        // Close Screen 8 -> returns straight back to Works tab.
        app.buttons["workViewerClose"].tap()
        must(element("worksTab"), 8)

        // --- 4. Screen 5: Conversation work card tap + Rename + Tasks sheet ---
        app.buttons["tabHome"].tap()
        must(element("star-thread_demo_main"), 8)
        element("star-thread_demo_main").tap()
        let workCard = element("messageWork-\(htmlRef)")
        must(workCard, 12)
        sleep(1)
        shot("pr2-07-conversation-work-card")

        // Tap chat work card -> opens Screen 8 -> close returns to conversation.
        workCard.tap()
        must(element("workViewer"), 8)
        app.buttons["workViewerClose"].tap()
        must(workCard, 8)

        // Open `⋯` menu -> 「重命名」 and verify PATCH /v1/conversations/:id.
        let moreBtn = app.buttons["conversationMore"]
        must(moreBtn, 6)
        let seqBeforeRename = mock.requests().last?.seq ?? 0
        moreBtn.tap()
        let renameBtn = app.buttons["重命名"]
        must(renameBtn, 5)
        renameBtn.tap()
        let renameAlert = app.alerts["重命名对话"]
        must(renameAlert, 5)
        let renameField = renameAlert.textFields.firstMatch
        must(renameField, 5)
        renameField.tap()
        renameField.typeText(" v2")
        renameAlert.buttons["保存"].tap()
        sleep(1)
        let renameReqs = mock.requests(since: seqBeforeRename)
        XCTAssertTrue(
            renameReqs.contains { $0.method == "PATCH" && $0.path == "/v1/conversations/thread_demo_main" },
            "saving conversation rename must send PATCH /v1/conversations/:id"
        )

        // Open `⋯` menu -> 「这条线里的任务」.
        must(moreBtn, 6)
        moreBtn.tap()
        let tasksBtn = app.buttons["这条线里的任务"]
        must(tasksBtn, 5)
        tasksBtn.tap()
        let reviewTaskRow = element("taskRow-task_demo_review")
        must(reviewTaskRow, 10)
        sleep(1)
        shot("pr2-08-tasks-sheet")

        // --- 5. Screen 6: Task Detail page (collapsible steps, produced works, accept) ---
        reviewTaskRow.tap()
        must(element("taskDetail"), 8)
        must(element("taskToggleEarlierSteps"), 8)
        must(element("taskWork-\(htmlRef)"), 8)
        must(element("taskAcceptButton"), 8)
        must(element("taskOpenThreadButton"), 8)
        sleep(1)
        shot("pr2-09-task-detail")

        // Tap 「收下」 -> sends POST /v1/tasks/task_demo_review/accept and marks done.
        let seqBeforeAccept = mock.requests().last?.seq ?? 0
        app.buttons["taskAcceptButton"].tap()
        must(app.staticTexts["已完成"], 8)
        let acceptReqs = mock.requests(since: seqBeforeAccept)
        XCTAssertTrue(
            acceptReqs.contains { $0.method == "POST" && $0.path == "/v1/tasks/task_demo_review/accept" },
            "tapping 收下 must call POST /v1/tasks/:id/accept"
        )
        sleep(1)
        app.swipeDown()
        sleep(1)
        shot("pr2-10-task-accepted")
    }

    // MARK: Helpers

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
