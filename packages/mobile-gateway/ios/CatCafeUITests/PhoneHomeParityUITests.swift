import XCTest

final class PhoneHomeParityUITests: XCTestCase {
    func testHomeActivityAndSettingsUseDesktopContract() throws {
        let env = ProcessInfo.processInfo.environment
        guard let link = env["CATCAFE_PAIR_LINK"], let url = URL(string: link), let mock = MockGateway(link: link) else {
            throw XCTSkip("Start the synthetic gateway and pass TEST_RUNNER_CATCAFE_PAIR_LINK.")
        }
        continueAfterFailure = false
        XCTAssertNotNil(mock.call("POST", "dev/home-activity", body: ["mode": "partial"]))
        let app = XCUIApplication()
        launch(app, language: "en", pairURL: url, link: link)

        XCTAssertTrue(app.staticTexts["Happening now"].waitForExistence(timeout: 12))
        XCTAssertTrue(app.staticTexts["Needs a look"].exists)
        XCTAssertTrue(app.staticTexts["Working"].exists)
        XCTAssertTrue(app.staticTexts["Background jobs"].exists)
        XCTAssertTrue(app.staticTexts["Scheduled"].exists)
        XCTAssertTrue(app.staticTexts["Waiting for restart"].exists)
        XCTAssertTrue(element(app, "homeRestartImpact").exists)
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Some projects")).firstMatch.exists)
        attach(app, name: "home-happening-en")

        let detail = app.buttons["homeActivityDetail-example-live"]
        detail.tap()
        XCTAssertTrue(app.staticTexts["Example progress"].waitForExistence(timeout: 8))
        app.buttons["Collapse"].tap()
        let beforeStop = mock.lastSeq()
        app.buttons["homeActivityStop-example-live"].tap()
        app.buttons["homeConfirmStop"].tap()
        XCTAssertTrue(waitForDisappearance(detail))
        let stop = mock.requests(since: beforeStop).first { $0.path.hasSuffix("/executions/example-live/cancel") }
        XCTAssertEqual(stop?.body?["expectedInvocationId"] as? String, "example-child")

        let rowId = "thread_demo_launch_check"
        let homeAction = app.buttons["homeActions-\(rowId)"]
        scroll(app, to: homeAction)
        homeAction.tap()
        app.buttons["Name on Home"].tap()
        let nameField = app.textFields["homeNameInput"]
        XCTAssertTrue(nameField.waitForExistence(timeout: 5))
        // The test mock keeps its own original title so clearing the alias can be checked in the write log.
        if let orig = nameField.value as? String {
            nameField.tap()
            nameField.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: orig.count))
        }
        nameField.typeText("Example Home alias")
        app.buttons["saveHomeName"].tap()
        let row = element(app, "star-\(rowId)")
        XCTAssertTrue(row.waitForExistence(timeout: 8))
        XCTAssertTrue(row.label.contains("Example Home alias"))

        homeAction.tap()
        app.buttons["Cat shown on Home"].tap()
        app.buttons["More cats & portraits…"].tap()
        let cat = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "homePickCat-")).firstMatch
        XCTAssertTrue(cat.waitForExistence(timeout: 8))
        cat.tap()
        let portrait = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "homePortrait-")).firstMatch
        XCTAssertTrue(portrait.waitForExistence(timeout: 6))
        portrait.tap()
        XCTAssertTrue(homeAction.waitForExistence(timeout: 8))
        XCTAssertTrue(mock.requests().contains { $0.path.hasSuffix("/home-face") && $0.body?["primaryAvatarRef"] != nil })

        homeAction.tap()
        app.buttons["Remove from Home"].tap()
        let undo = app.buttons["homeRemovalUndo"]
        XCTAssertTrue(undo.waitForExistence(timeout: 6))
        XCTAssertTrue(undo.isHittable, "Undo stays visible when the removed row was below the fold")
        XCTAssertTrue(waitForDisappearance(row))
        undo.tap()
        scroll(app, to: homeAction)
        XCTAssertTrue(homeAction.waitForExistence(timeout: 8))
        let writes = mock.requests().filter { $0.method == "PATCH" && $0.path == "/v1/conversations/\(rowId)/home" }
        XCTAssertEqual(writes.compactMap { $0.body?["homeExcluded"] as? Bool }, [true, false])
        XCTAssertTrue(writes.contains { $0.body?["homeName"] as? String == "Example Home alias" })

        app.terminate()
        XCTAssertNotNil(mock.call("POST", "dev/home-activity", body: ["mode": "ready"]))
        launch(app, language: "zh", pairURL: url, link: link)
        XCTAssertTrue(app.staticTexts["正在发生"].waitForExistence(timeout: 12))
        XCTAssertTrue(app.staticTexts["待查看"].exists)
        XCTAssertEqual(app.buttons["tabHome"].label, "常去")
        attach(app, name: "home-happening-zh")
        app.terminate()

        XCTAssertNotNil(mock.call("POST", "dev/home-activity", body: ["mode": "older"]))
        launch(app, language: "zh", pairURL: url, link: link)
        XCTAssertTrue(app.staticTexts["当前无法验证运行状态，请稍后重试。"].waitForExistence(timeout: 12))
        XCTAssertFalse(app.staticTexts["待查看"].exists)
        XCTAssertFalse(element(app, "homeRestartImpact").exists)
        attach(app, name: "home-older-host-zh")
    }

    private func launch(_ app: XCUIApplication, language: String, pairURL: URL, link: String) {
        app.launchEnvironment["CATCAFE_UI_LANGUAGE"] = language
        app.launch()
        let field = element(app, "pairLinkField")
        if field.waitForExistence(timeout: 4) {
            app.open(pairURL)
            let connect = app.buttons["pairConnect"]
            if connect.exists && connect.isEnabled {
                connect.tap()
            } else if field.exists {
                field.tap()
                field.typeText(link)
                connect.tap()
            }
        }
    }

    private func element(_ app: XCUIApplication, _ id: String) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: id).firstMatch
    }

    private func scroll(_ app: XCUIApplication, to item: XCUIElement) {
        for _ in 0..<5 where !item.isHittable { app.swipeUp() }
        if !item.isHittable {
            for _ in 0..<5 where !item.isHittable { app.swipeDown() }
        }
    }

    private func waitForDisappearance(_ item: XCUIElement) -> Bool {
        let condition = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: item)
        return XCTWaiter.wait(for: [condition], timeout: 8) == .completed
    }

    private func attach(_ app: XCUIApplication, name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
