import CryptoKit
import XCTest

/// Walks the first installable version end to end against `DevMock/mock_gateway.py`:
/// pairing by the paste field; home with the host's stars, the merged waiting card and the
/// folded "更多"; a long press peeking at a cat's @ and Not now by swiping left; pulling down
/// into the sky and pushing back up;
/// a lead conversation as bubbles with process cards, runs of one cat's replies, and the
/// 看原对话 switch; every state of a conversation; links, groups, the children sheet; offline;
/// the corner list; the home composer; the process card's 简略 / 细节 remembered on the host,
/// a choice writing the draft without sending, the send carrying the draft revision, and a
/// draft another device changed meanwhile (kept, with the owner picking which one);
/// pinning to home from the peek card's "⋯" and from the full list; and home with no stars or
/// with a host that has no home data yet.
///
/// Needs the mock running and its link passed in (skipped otherwise):
///   TEST_RUNNER_CATCAFE_PAIR_LINK='catcafe://pair?...' xcodebuild test -only-testing:CatCafeUITests ...
/// Screenshots are attached to the result bundle (and written to CATCAFE_SHOTS_DIR when set).
/// What the app sent is read back from the mock's request log (`GET /dev/requests`).
final class FirstVersionFlowTests: XCTestCase {
    private var app: XCUIApplication!
    private var mock: MockGateway!
    private let main = "thread_demo_main"
    /// The fixture's star past the first twelve: folded under "更多" until pinned.
    private let foldedId = "thread_demo_shop"
    /// A lead line whose (mock) history has a reply in three bubbles with a process card and a
    /// card with two choices, then a run of two replies from the same cat.
    private let leadId = "thread_demo_lead_inference"
    private let bubblesReply = "msg_demo_erence_1"
    private let runStart = "msg_demo_erence_3"
    private let toolsOnlyReply = "msg_demo_erence_4"

    func testFirstVersionFlow() throws {
        let env = ProcessInfo.processInfo.environment
        guard let link = env["CATCAFE_PAIR_LINK"], !link.isEmpty else {
            throw XCTSkip("Start DevMock/mock_gateway.py and pass TEST_RUNNER_CATCAFE_PAIR_LINK.")
        }
        continueAfterFailure = false
        mock = try XCTUnwrap(MockGateway(link: link), "the pair link names the mock")
        app = XCUIApplication()
        app.launch()

        // 1. Pairing by the paste field.
        let field = element("pairLinkField")
        must(field, 10)
        shot("01-pairing")
        field.tap()
        field.typeText(link)
        app.buttons["pairConnect"].tap()

        // 2–3. Home: the merged waiting card, the stars in the host's order, the rest under "更多".
        let mainLine = element("star-\(main)")
        must(mainLine, 20)
        must(element("waitingCard"), 5)
        XCTAssertTrue(text(containing: "3 只猫在等你").exists)
        XCTAssertTrue(text(containing: "待你处理").exists, "a waiting star says so on its line")
        sleep(3) // avatars and the event stream settle
        shot("02-home-stars")
        XCTAssertFalse(element("star-\(foldedId)").exists, "past the first twelve: folded")
        scrollToHittable(app.buttons["moreStars"])
        app.buttons["moreStars"].tap()
        must(element("star-\(foldedId)"), 5)
        sleep(1)
        shot("03-home-more-expanded")
        app.buttons["moreStars"].tap()
        app.swipeDown(velocity: .fast)
        sleep(1)

        // 3a. Long-press a waiting star: the peek card shows the cat's @ in its own words.
        let launch = element("star-thread_demo_launch_check")
        must(launch, 5)
        launch.press(forDuration: 0.8)
        let peek = element("peekCard")
        must(peek, 5)
        must(text(containing: "名单在下面，一共 8 个人"), 3)
        sleep(1)
        shot("03a-peek-mention")
        // Swipe left: Not now. The item leaves home at once and the host is told.
        let seqBeforeSnooze = mock.lastSeq()
        peek.swipeLeft(velocity: .fast)
        // The notice stays 2.6 s: looked for first, then the card's leaving.
        must(text(containing: "3 天后再来提醒"), 5)
        XCTAssertTrue(waitForDisappearance(peek, timeout: 3), "the card goes")
        XCTAssertFalse(app.buttons["waiting-wait_demo_launch"].exists, "gone from the waiting card")
        XCTAssertTrue(text(containing: "2 只猫在等你").exists)
        let snoozes = mock.requests(since: seqBeforeSnooze).filter { $0.path == "/v1/waiting/snooze" }
        XCTAssertEqual(snoozes.count, 1)
        XCTAssertEqual(snoozes.first?.body?["ids"] as? [String], ["wait_demo_launch"])
        sleep(1)
        shot("03b-after-not-now")

        // 3c. A long press on a star nobody waits in peeks at its status line; tap the card to open it.
        let garden = element("star-thread_demo_garden")
        garden.press(forDuration: 0.8)
        must(peek, 5)
        XCTAssertTrue(text(containing: "番茄苗换了大盆").exists)
        XCTAssertTrue(app.buttons["peekNotNow"].label.contains("关闭"), "nothing to put off: the left side closes")
        app.buttons["peekNotNow"].tap()
        XCTAssertTrue(waitForDisappearance(peek, timeout: 3))

        // 3d. Pin to Home from the card's "⋯": the folded star comes up from "更多"; then unpin it.
        scrollToHittable(app.buttons["moreStars"])
        app.buttons["moreStars"].tap()
        let folded = element("star-\(foldedId)")
        must(folded, 5)
        folded.press(forDuration: 0.8)
        must(peek, 5)
        app.buttons["peekMore"].tap()
        let pin = app.buttons["固定到首页"]
        must(pin, 3)
        shot("03d-peek-pin-menu")
        pin.tap()
        XCTAssertTrue(waitFor(folded, labelContaining: "已固定"), "the row shows the pin at once")
        shot("03d2-after-pin")
        XCTAssertFalse(app.buttons["moreStars"].exists, "nothing folded any more")
        XCTAssertEqual(mock.requests(since: seqBeforeSnooze).last { $0.path == "/v1/conversations/\(foldedId)/home" }?.body?["onHome"] as? Bool, true)
        scrollToHittable(folded)
        folded.press(forDuration: 0.8)
        must(peek, 5)
        app.buttons["peekMore"].tap()
        must(app.buttons["取消固定"], 3)
        app.buttons["取消固定"].tap()
        must(app.buttons["moreStars"], 5)
        app.swipeDown(velocity: .fast)
        sleep(1)

        // 3e. Pull down at the top: the sky. Tap a star for its bubble; push up to come back.
        pullDown()
        let sky = element("sky")
        must(sky, 5)
        sleep(3)
        shot("03e-sky")
        XCTAssertTrue(text(containing: "2 只猫在等你").exists, "the waiting chip")
        // The chip lists what is waiting (the owner, 12-05: he could not find which star held what waits
        // for him); a tap there lifts its star and opens its card, which judges it like any other.
        app.buttons["skyWaiting"].tap()
        must(element("skyWaitList"), 3)
        sleep(1)
        shot("03f-sky-wait-list")
        app.buttons["skyWait-wait_demo_rank"].tap()
        must(element("peekCard"), 5)
        XCTAssertFalse(element("skyWaitList").exists, "the list folds away for the card")
        XCTAssertTrue(waitFor(element("peekAfter"), labelContaining: "之后：12 条新消息"), "what came after, from the sky too")
        shot("03g-sky-wait-peek")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.88)).tap() // the dimmed sky below the card (the top edge is the status bar's)
        XCTAssertTrue(waitForDisappearance(element("peekCard"), timeout: 3), "closed without deciding")
        sleep(1)
        sky.swipeUp(velocity: .fast)
        XCTAssertTrue(waitForDisappearance(sky, timeout: 3), "pushed back up to the list")
        must(mainLine, 5)

        // 4–6. A lead conversation: the process folded into a brief card above the bubbles, one
        // name plate per run of a cat's replies, then 看原对话 shows it plainly.
        mainLine.tap()
        let card = element("process-msg_demo_0203")
        must(card, 10)
        must(text(containing: "目标是单卡 18 ms 以内"), 5)
        XCTAssertTrue(text(containing: "4 次工具调用 · 42 秒").exists)
        XCTAssertTrue(text(containing: "我去推理优化那条线看一下最新的对照").exists, "brief: the cat's own line")
        XCTAssertTrue(app.buttons["processBrief-msg_demo_0203"].isSelected, "brief by default")
        sleep(2)
        shot("04-lead-bubbles-process")
        // Shown on screen at the end with the app in front: the phone tells the Mac which messages he saw.
        let reads = mock.requests().filter { $0.path == "/v1/conversations/\(main)/read" }
        let seen = reads.flatMap { $0.body?["seen"] as? [String] ?? [] }
        XCTAssertTrue(seen.contains("msg_demo_0203"), "the newest message on screen is reported read: \(seen)")
        // 宪宪's replies from msg_demo_0104 to msg_demo_0150_after_4 are one run: one plate.
        XCTAssertTrue(element("namePlate-msg_demo_0104").exists)
        XCTAssertFalse(element("namePlate-msg_demo_0201").exists, "no plate inside a run")
        XCTAssertTrue(element("namePlate-msg_demo_0203").exists, "a new run after the owner spoke")
        // 4b. A sheet over the conversation: what arrives under it is not read until he sees it.
        app.buttons["childrenRow"].firstMatch.tap()
        must(app.buttons["childrenDone"], 10)
        sleep(1)
        let beforeHidden = mock.lastSeq()
        let arrived = mock.call("POST", "dev/new-message", body: ["conversationId": main, "text": "示例：弹层遮住时到达"]) as? [String: Any]
        let hiddenId = try XCTUnwrap(arrived?["id"] as? String)
        sleep(4)
        let seenSince = { self.mock.requests(since: beforeHidden).filter { $0.path == "/v1/conversations/\(self.main)/read" }.flatMap { $0.body?["seen"] as? [String] ?? [] } }
        XCTAssertFalse(seenSince().contains(hiddenId), "a message that arrived under the children sheet is not read: \(seenSince())")
        app.buttons["childrenDone"].tap()
        must(text(containing: "示例：弹层遮住时到达"), 8)
        for _ in 0..<10 where !seenSince().contains(hiddenId) { sleep(1) }
        XCTAssertTrue(seenSince().contains(hiddenId), "read once the sheet closes and it is on screen: \(seenSince())")
        app.swipeDown(velocity: .slow)
        sleep(1)
        shot("05-lead-reply-run")
        app.swipeUp(velocity: .slow)
        app.buttons["originalToggle"].tap()
        sleep(1)
        XCTAssertFalse(card.exists, "the original conversation shows no process cards")
        XCTAssertTrue(text(containing: "我去推理优化那条线看一下最新的对照").exists, "earlier parts in full")
        shot("06-original-conversation")
        app.buttons["originalToggle"].tap()
        must(card, 5)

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

        // 9b. A send whose outcome is unknown, retried after the host canceled it (withdrawn on the desktop
        // before any cat got it): the bubble goes, the words come back into the composer, and he is told.
        mock.call("POST", "dev/cancel-next", body: ["status": "canceled"])
        send("取消看看")
        must(app.buttons["retryFailed"], 10)
        app.buttons["retryFailed"].tap()
        XCTAssertTrue(text(containing: "在别处取消了").waitForExistence(timeout: 5), "he is told")
        XCTAssertTrue(waitForDisappearance(app.buttons["retryFailed"], timeout: 3), "no bubble left behind")
        let canceledBack = NSPredicate(format: "value BEGINSWITH %@", "取消看看")
        XCTAssertEqual(XCTWaiter.wait(for: [expectation(for: canceledBack, evaluatedWith: element("composerField"))], timeout: 5), .completed,
                       "the words are back")
        shot("09b-canceled-back-in-box")
        element("composerField").tap()
        element("composerField").typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 8))

        // 10–11. A failed send, its retry, and the reply: its earlier parts folded, with a card.
        let seqBeforeFailed = mock.lastSeq()
        send("这条先失败一下")
        must(app.buttons["retryFailed"], 10)
        dismissKeyboard()
        shot("10-failed")
        app.buttons["retryFailed"].tap()
        sleep(1)
        let failedSends = mock.requests(since: seqBeforeFailed).filter { $0.method == "POST" && $0.path.hasSuffix("/messages") }
        XCTAssertEqual(failedSends.count, 2, "sent, then retried")
        XCTAssertNil(failedSends.first?.body?["retry"], "the first send is not a retry")
        XCTAssertEqual(failedSends.last?.body?["retry"] as? Bool, true, "the retry says so: the gateway finishes it, never checks it anew")
        XCTAssertEqual(failedSends.last?.body?["clientId"] as? String, failedSends.first?.body?["clientId"] as? String, "under the same id")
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
        must(inline, 5)
        for _ in 0..<5 where !inline.isHittable {
            app.swipeDown(velocity: .slow)
            sleep(1)
        }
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
        tapSend()
        sleep(2)
        back()

        // 18–19. The corner list, and a waiting item opening its conversation at that message.
        must(app.buttons["allButton"], 10)
        app.buttons["allButton"].tap()
        must(app.buttons["allDone"], 10)
        sleep(2)
        shot("18-all-sheet")
        // 最近在说 rows take the same long-press as the full list (left alone here): 「首页」 pinned.
        app.buttons["talking-\(main)"].press(forDuration: 1.2)
        must(app.buttons["取消固定"], 5)
        XCTAssertFalse(app.buttons["固定到首页"].exists, "a pinned conversation only offers 取消固定")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.88)).tap() // the dimmed list below the menu
        XCTAssertTrue(waitForDisappearance(app.buttons["取消固定"], timeout: 3), "the menu closes without acting")
        let approval = app.buttons["allWaiting-wait_demo_ledger"]
        must(approval, 10)
        approval.tap()
        must(text(containing: "这一轮的对照结果"), 10)
        sleep(1)
        shot("19-waiting-target")
        back()

        // 20. The home composer sends to composeTarget and opens it.
        let compose = app.buttons["homeComposeButton"]
        must(compose, 10)
        compose.tap()
        let homeField = element("composerField")
        must(homeField, 5)
        homeField.typeText("从首页说一句")
        tapSend()
        must(text(containing: "从首页说一句"), 10)
        sleep(4)
        dismissKeyboard()
        shot("20-sent-from-home")
        back()

        // 20a. Not now while the Mac cannot be reached: the item comes back at once, with a notice.
        compose.tap()
        must(homeField, 5)
        homeField.typeText("断网一会儿")
        tapSend()
        must(element("offlineBar"), 20)
        back()
        let rankItem = app.buttons["waiting-wait_demo_rank"]
        must(rankItem, 5)
        rankItem.tap()
        must(element("peekCard"), 5)
        element("peekCard").swipeLeft(velocity: .fast)
        must(text(containing: "没能推迟"), 5)
        XCTAssertTrue(rankItem.waitForExistence(timeout: 3), "the item is back on the waiting card")
        shot("20a-not-now-offline")
        XCTAssertTrue(waitForDisappearance(element("offlineBar"), timeout: 60), "never reconnected")
        must(rankItem, 10)

        // 21. Another lead conversation: a reply in three bubbles under its brief process card,
        // a card whose actions are choices, and a run of two replies with one name plate.
        let leadLine = element("star-\(leadId)")
        must(leadLine, 10)
        leadLine.tap()
        must(element("process-\(bubblesReply)"), 10)
        for bubble in ["今天推进了两件。", "A 队的对照跑完了，比上一轮快了 0.4 ms。", "B 队还在待命，等 A 队的结论再动。"] {
            XCTAssertTrue(text(containing: bubble).exists, "bubble 「\(bubble)」")
        }
        XCTAssertTrue(text(containing: "7 次工具调用 · 1 分 40 秒").exists)
        XCTAssertTrue(text(containing: "A 队的数出来了，我再看一眼 B 队").exists, "brief lines")
        XCTAssertTrue(text(containing: "运行命令 ×2 · 读文件 ×1").exists, "the mechanical brief line")
        XCTAssertTrue(app.buttons["processBrief-\(toolsOnlyReply)"].isSelected)
        XCTAssertTrue(app.buttons["choice-现在就开跑"].exists)
        XCTAssertTrue(app.buttons["cardLink-A 队的对照"].exists, "依据 links back")
        XCTAssertTrue(element("namePlate-\(runStart)").exists)
        XCTAssertFalse(element("namePlate-\(toolsOnlyReply)").exists, "one plate per run")
        sleep(1)
        shot("21-lead-bubbles-process-brief")

        // 22–23. 细节 on one card switches every card in the conversation; each fetches its steps
        // once (a spinner, then the steps and 「还有 N 次」; a failed fetch offers 重试).
        _ = mock.call("POST", "dev/process-fail", body: ["messageId": toolsOnlyReply])
        app.buttons["processDetail-\(toolsOnlyReply)"].tap()
        let retry = app.buttons["processRetry-\(toolsOnlyReply)"]
        must(retry, 5)
        dismissKeyboard()
        shot("22-process-detail-retry")
        retry.tap()
        must(element("processStep-\(toolsOnlyReply)-3"), 5)
        must(element("processStep-\(bubblesReply)-5"), 5)
        XCTAssertFalse(element("processStep-\(bubblesReply)-6").exists, "the mock sends 5 of the 7")
        XCTAssertEqual(element("processMore-\(bubblesReply)").label, "还有 2 次")
        XCTAssertTrue(app.buttons["processDetail-\(bubblesReply)"].isSelected, "one switch for the conversation")
        reveal(element("processStep-\(bubblesReply)-1"))
        sleep(1)
        shot("23-process-detail")
        let viewWrites = mock.requests().filter { $0.method == "PUT" && $0.path == "/v1/conversations/\(leadId)/process-view" }
        XCTAssertEqual(viewWrites.compactMap { $0.body?["view"] as? String }, ["detail"], "remembered on the host")

        // 24. Leave and come back: still 细节, from the host.
        back()
        must(leadLine, 10)
        leadLine.tap()
        must(element("process-\(bubblesReply)"), 10)
        sleep(3) // the conversation fetch lands
        XCTAssertTrue(app.buttons["processDetail-\(toolsOnlyReply)"].isSelected, "still 细节 after reopening")
        must(element("processStep-\(toolsOnlyReply)-1"), 5)
        shot("24-reopened-still-detail")

        // 25. A choice writes 「<card title>：选「<label>」」 into the composer and the host draft,
        // replacing what was typed (with 撤销), and sends nothing.
        let sentence = "下一步：选「等 A 队的结论」"
        let choice = app.buttons["choice-等 A 队的结论"]
        let composerField = element("composerField")
        let beforeChoice = mock.lastSeq()
        composerField.tap()
        composerField.typeText("先问一句")
        dismissKeyboard()
        reveal(choice)
        choice.tap()
        let undo = app.buttons["undoReplacedDraft"]
        must(undo, 5)
        XCTAssertEqual(composerField.value as? String, sentence)
        sleep(1)
        shot("25-choice-in-draft")
        undo.tap()
        XCTAssertEqual(composerField.value as? String, "先问一句", "撤销 puts back what was typed")
        dismissKeyboard()
        reveal(choice)
        choice.tap()
        XCTAssertEqual(composerField.value as? String, sentence)
        XCTAssertTrue(choice.isSelected, "the choice the composer holds")
        sleep(2) // the draft save lands
        let afterChoice = mock.requests(since: beforeChoice)
        XCTAssertFalse(afterChoice.contains { $0.method == "POST" && $0.path.hasSuffix("/messages") }, "a choice never sends")
        let draftSaves = afterChoice.filter { $0.method == "PUT" && $0.path == "/v1/conversations/\(leadId)/draft" }
        XCTAssertEqual(draftSaves.last?.body?["text"] as? String, sentence, "the choice is in the host draft")

        // 26. Send: the message carries the draft revision (so the host clears that draft) and the composer empties.
        let beforeSend = mock.lastSeq()
        tapSend()
        sleep(2)
        let sends = mock.requests(since: beforeSend).filter { $0.method == "POST" && $0.path == "/v1/conversations/\(leadId)/messages" }
        XCTAssertEqual(sends.count, 1)
        XCTAssertEqual(sends.first?.body?["text"] as? String, sentence)
        let lastSaveRevision = draftSaves.last?.body?["expectedRevision"] as? Int
        XCTAssertNotNil(lastSaveRevision)
        XCTAssertEqual(sends.first?.body?["draftRevision"] as? Int, lastSaveRevision.map { $0 + 1 },
                       "the revision the last save returned")
        XCTAssertNotEqual(composerField.value as? String, sentence, "the composer is empty again")
        dismissKeyboard()
        shot("26-sent-with-draft-revision")

        // 27. The send's 202 carried the cleared draft's revision, so the next typing saves over it.
        // Then another device (POST /dev/draft) changes the host draft while this one holds an edit:
        // nothing is overwritten, the conflict bar asks; 「用电脑上的」 takes the host draft as it is.
        let sentRevision = sends.first?.body?["draftRevision"] as? Int
        let beforeTyping = mock.lastSeq()
        composerField.tap()
        composerField.typeText("手机上写的一句")
        sleep(2) // the typing pause, then the save
        let afterTyping = mock.requests(since: beforeTyping)
        let firstSave = afterTyping.first { $0.method == "PUT" && $0.path == "/v1/conversations/\(leadId)/draft" }
        XCTAssertEqual(firstSave?.body?["expectedRevision"] as? Int, sentRevision.map { $0 + 1 },
                       "over the revision the send left (no draft_changed on the next keystroke)")
        let readFirst = afterTyping.first { $0.method == "GET" && $0.path == "/v1/conversations/\(leadId)" }
        XCTAssertLessThan(readFirst?.seq ?? .max, firstSave?.seq ?? 0, "the host draft's text is read before saving over it")
        mock.call("POST", "dev/draft", body: ["conversationId": leadId, "text": "电脑上写的一句"])
        composerField.typeText("，再补半句")
        let conflictBar = element("draftConflictBar")
        must(conflictBar, 5)
        XCTAssertEqual(composerField.value as? String, "手机上写的一句，再补半句", "the phone's text stays in the composer")
        shot("27-draft-conflict")
        let beforeHost = mock.lastSeq()
        app.buttons["useHostDraft"].tap()
        XCTAssertTrue(waitForDisappearance(conflictBar, timeout: 6))
        XCTAssertEqual(composerField.value as? String, "电脑上写的一句", "the host draft, as the desktop wrote it")
        sleep(1)
        XCTAssertFalse(mock.requests(since: beforeHost).contains { $0.method == "PUT" && $0.path.hasSuffix("/draft") },
                       "the desktop's draft is not written over")

        // 28. Again, and this time 「用这里的」: the phone's text is saved over the host revision it saw.
        // (The composer kept focus, so typing goes on after the adopted text.)
        composerField.typeText("，手机补一句")
        sleep(2)
        let desktopAgain = mock.call("POST", "dev/draft", body: ["conversationId": leadId, "text": "电脑上又改了"]) as? [String: Any]
        composerField.typeText("！")
        must(conflictBar, 5)
        dismissKeyboard()
        let local = try XCTUnwrap(composerField.value as? String)
        XCTAssertTrue(local.contains("电脑上写的一句") && local.contains("手机补一句！"), local)
        let beforeLocal = mock.lastSeq()
        app.buttons["useLocalDraft"].tap()
        XCTAssertTrue(waitForDisappearance(conflictBar, timeout: 6))
        sleep(1)
        let localSave = mock.requests(since: beforeLocal).last { $0.method == "PUT" && $0.path == "/v1/conversations/\(leadId)/draft" }
        XCTAssertEqual(localSave?.body?["text"] as? String, local)
        XCTAssertNotNil(desktopAgain?["revision"] as? Int)
        XCTAssertEqual(localSave?.body?["expectedRevision"] as? Int, desktopAgain?["revision"] as? Int,
                       "saved over the host revision it saw")
        XCTAssertEqual(composerField.value as? String, local)
        shot("28-draft-conflict-use-here")
        sleep(2)
        back()

        // 29–30. The process view chosen in step 22 is still 细节 after the app starts again (from the host).
        app.terminate()
        app.launch()
        must(mainLine, 20)
        sleep(2)
        leadLine.tap()
        must(element("process-\(bubblesReply)"), 10)
        sleep(3)
        XCTAssertTrue(app.buttons["processDetail-\(toolsOnlyReply)"].isSelected, "still 细节 after the app starts again")
        back()

        // 31–32. A conversation that is not a star: pin it from the full list; it says so there.
        app.buttons["allButton"].tap()
        must(app.buttons["allDone"], 10)
        let row = app.buttons["row-thread_demo_reconnect"]
        scrollToHittable(row)
        row.press(forDuration: 1.2)
        let pinFromList = app.buttons["固定到首页"]
        must(pinFromList, 5)
        shot("31-full-list-pin")
        let seqBeforePin = mock.lastSeq()
        pinFromList.tap()
        sleep(1)
        XCTAssertEqual(mock.requests(since: seqBeforePin).last { $0.path == "/v1/conversations/thread_demo_reconnect/home" }?.body?["onHome"] as? Bool, true)
        row.press(forDuration: 1.2)
        must(app.buttons["取消固定"], 5)
        app.buttons["取消固定"].tap()
        sleep(1)
        XCTAssertEqual(mock.requests(since: seqBeforePin).filter { $0.path == "/v1/conversations/thread_demo_reconnect/home" }.compactMap { $0.body?["onHome"] as? Bool }, [true, false])
        app.buttons["allDone"].tap()

        // 32a. A Not now still on its way: a home the Mac sends meanwhile still lists the item, and
        // the item stays hidden; it does not flash back.
        must(mainLine, 10)
        let ledger = app.buttons["waiting-wait_demo_ledger"]
        must(ledger, 10)
        mock.call("POST", "dev/snooze-delay", body: ["ms": 3000])
        ledger.tap()
        must(element("peekCard"), 5)
        element("peekCard").swipeLeft(velocity: .fast)
        sleep(2) // the mock has pushed its in-between home by now
        XCTAssertFalse(ledger.exists, "hidden while the Not now is on its way")
        sleep(3)
        XCTAssertFalse(ledger.exists, "still hidden once the Mac took it")

        // 32b. 「全部先不看」 on a long list goes in requests of at most 200, all of them.
        mock.call("POST", "dev/many-waiting", body: ["count": 450, "conversationId": main])
        must(app.buttons["waitingMore"], 10)
        let seqBeforeAll = mock.lastSeq()
        app.buttons["snoozeAll"].tap()
        XCTAssertTrue(waitForDisappearance(app.buttons["snoozeAll"], timeout: 15), "every waiting item put off")
        XCTAssertTrue(app.buttons["staleRow"].exists, "the card keeps its row for the items left a week: those are cleared on their own")
        let sizes = mock.requests(since: seqBeforeAll).filter { $0.path == "/v1/waiting/snooze" }.map { ($0.body?["ids"] as? [Any])?.count ?? 0 }
        XCTAssertEqual(sizes, [200, 200, 51], "450 made-up items plus the one left from the fixture")
        shot("32b-snoozed-all")

        // 32c. An old home read that answers after a Not now went through does not bring the item
        // back: the app starts again, its first read is held 6 s with the home as it was, and the
        // item is put off meanwhile from the cached home.
        mock.call("POST", "dev/reset-home")
        must(app.buttons["waiting-wait_demo_launch"], 10)
        mock.call("POST", "dev/home-delay", body: ["ms": 6000])
        app.terminate()
        app.launch()
        let lateItem = app.buttons["waiting-wait_demo_launch"]
        must(lateItem, 10)
        lateItem.tap()
        must(element("peekCard"), 5)
        element("peekCard").swipeLeft(velocity: .fast)
        XCTAssertTrue(waitForDisappearance(lateItem, timeout: 3))
        sleep(7) // the held read has answered by now
        XCTAssertFalse(lateItem.exists, "the late read did not bring it back")
        app.terminate()
        app.launch()
        must(mainLine, 20)
        sleep(2)
        XCTAssertFalse(app.buttons["waiting-wait_demo_launch"].exists, "nor did the cache")

        // 32c2. A waiting card gives what the owner judges it by (the owner, 12-05: stale, or still to do?):
        // when the cat asked, what others posted since, and the line now; then 忽略 with a reason closes it
        // for good, and a card with nothing posted since says so.
        mock.call("POST", "dev/reset-home")
        let asked = app.buttons["waiting-wait_demo_launch"]
        must(asked, 10)
        asked.tap()
        must(element("peekCard"), 5)
        XCTAssertTrue(waitFor(element("peekBody"), labelContaining: "1 天前"), "when it asked")
        XCTAssertTrue(waitFor(element("peekAfter"), labelContaining: "之后：4 条新消息 · 最近 1 小时前"), "what came after")
        XCTAssertTrue(app.buttons["peekNotNow"].label.contains("先不看"))
        shot("32c2-peek-judge")
        app.buttons["peekIgnore"].tap()
        let peekReason = element("peekIgnoreReason")
        must(peekReason, 3)
        peekReason.typeText("已经办完了")
        shot("32c2-peek-ignore-reason")
        let seqBeforePeekIgnore = mock.lastSeq()
        app.buttons["peekIgnoreConfirm"].tap()
        XCTAssertTrue(waitForDisappearance(element("peekCard"), timeout: 3))
        XCTAssertTrue(waitForDisappearance(asked, timeout: 5), "off the waiting card")
        let peekIgnores = mock.requests(since: seqBeforePeekIgnore).filter { $0.path == "/v1/stale/dismiss" }
        XCTAssertEqual(peekIgnores.compactMap { $0.body?["ids"] as? [String] }, [["wait_demo_launch"]])
        XCTAssertEqual(peekIgnores.first?.body?["reason"] as? String, "已经办完了")
        let quiet = app.buttons["waiting-wait_demo_ledger"]
        must(quiet, 5)
        quiet.tap()
        must(element("peekCard"), 5)
        XCTAssertTrue(waitFor(element("peekAfter"), labelContaining: "之后：没有新消息"))
        app.buttons["peekIgnore"].tap()
        must(element("peekIgnoreCancel"), 3)
        app.buttons["peekIgnoreCancel"].tap()
        XCTAssertTrue(waitForDisappearance(element("peekIgnoreReason"), timeout: 3), "取消 folds the reason away")
        element("peekCard").swipeLeft(velocity: .fast)
        XCTAssertTrue(waitForDisappearance(quiet, timeout: 5), "先不看 still works")

        // 32c3. A star with two @s waiting: its card shows the first, and 忽略 closes only that one (the
        // other keeps its own row); a 忽略 that fails keeps its reason for the next time the card opens.
        mock.call("POST", "dev/reset-home")
        mock.call("POST", "dev/many-waiting", body: ["count": 1, "conversationId": "thread_demo_launch_check"])
        let twoWaiting = element("star-thread_demo_launch_check")
        if !twoWaiting.waitForExistence(timeout: 5) { app.buttons["moreStars"].tap() }
        must(twoWaiting, 5)
        mock.call("POST", "dev/dismiss-fail", body: ["ms": 500])
        twoWaiting.press(forDuration: 0.8)
        must(element("peekCard"), 5)
        app.buttons["peekIgnore"].tap()
        let starReason = element("peekIgnoreReason")
        must(starReason, 3)
        starReason.typeText("等下周")
        let seqBeforeStarIgnore = mock.lastSeq()
        app.buttons["peekIgnoreConfirm"].tap()
        must(text(containing: "没能忽略"), 8)
        let starIgnores = mock.requests(since: seqBeforeStarIgnore).filter { $0.path == "/v1/stale/dismiss" }
        XCTAssertEqual(starIgnores.compactMap { $0.body?["ids"] as? [String] }, [["wait_demo_launch"]], "only the @ the card showed")
        must(app.buttons["waiting-wait_demo_launch"], 5)
        twoWaiting.press(forDuration: 0.8)
        must(element("peekIgnoreReason"), 5)
        XCTAssertEqual(element("peekIgnoreReason").value as? String, "等下周", "the reason came back with it")
        shot("32c3-peek-ignore-failed-reason-kept")
        app.buttons["peekIgnoreConfirm"].tap()
        XCTAssertTrue(waitForDisappearance(element("peekCard"), timeout: 3))
        XCTAssertTrue(waitForDisappearance(app.buttons["waiting-wait_demo_launch"], timeout: 5))
        XCTAssertTrue(app.buttons["waiting-wait_demo_bulk_0000"].exists, "the other @ in that conversation stays")

        // 32d. A Not now that fails after a home was pushed meanwhile: the item is back on screen and
        // in the cache, so a cold start with no network still shows it.
        mock.call("POST", "dev/reset-home")
        let failing = app.buttons["waiting-wait_demo_ledger"]
        must(failing, 10)
        mock.call("POST", "dev/snooze-delay", body: ["ms": 3000])
        mock.call("POST", "dev/snooze-fail")
        failing.tap()
        must(element("peekCard"), 5)
        element("peekCard").swipeLeft(velocity: .fast)
        XCTAssertTrue(waitForDisappearance(failing, timeout: 3))
        must(text(containing: "没能推迟"), 8)
        XCTAssertTrue(failing.waitForExistence(timeout: 3), "back on screen")
        mock.call("POST", "dev/offline", body: ["seconds": 20])
        app.terminate()
        app.launch()
        must(element("offlineBar"), 20)
        XCTAssertTrue(app.buttons["waiting-wait_demo_ledger"].exists, "still there after a cold start without the Mac")
        shot("32d-failed-not-now-offline-restart")
        XCTAssertTrue(waitForDisappearance(element("offlineBar"), timeout: 60), "never reconnected")

        // 32e. Pin, then unpin while the pin is still being written: the Mac gets them in that order
        // and ends up unpinned, as the owner last asked.
        let pinRow = element("star-thread_demo_garden")
        scrollToHittable(pinRow)
        mock.call("POST", "dev/pin-delay", body: ["ms": 3000])
        let seqBeforePins = mock.lastSeq()
        pinRow.press(forDuration: 0.8)
        must(element("peekCard"), 5)
        app.buttons["peekMore"].tap()
        must(app.buttons["固定到首页"], 3)
        app.buttons["固定到首页"].tap()
        XCTAssertTrue(waitForDisappearance(element("peekCard"), timeout: 3))
        pinRow.press(forDuration: 0.8)
        must(element("peekCard"), 5)
        app.buttons["peekMore"].tap()
        must(app.buttons["取消固定"], 3)
        app.buttons["取消固定"].tap()
        sleep(6)
        let writes = mock.requests(since: seqBeforePins).filter { $0.path == "/v1/conversations/thread_demo_garden/home" }
        XCTAssertEqual(writes.compactMap { $0.body?["onHome"] as? Bool }, [true, false], "written in the order asked")
        XCTAssertFalse(pinRow.label.contains("已固定"), "unpinned, as last asked")

        // 32f. Round 6: the gateway starts again while the app is closed (a new run, counting from 1)
        // and the desktop puts an item off meanwhile. The app opens on its cached home, whose version
        // is higher; the new run's first home still wins, with no event to say so.
        mock.call("POST", "dev/reset-home")
        must(app.buttons["waiting-wait_demo_launch"], 10)
        sleep(1) // the cache is written
        app.terminate()
        mock.call("POST", "dev/restart", body: ["putOff": ["wait_demo_launch"]])
        let seqBeforeColdStart = mock.lastSeq()
        app.launch()
        must(mainLine, 20)
        let homeReadAt = Date()
        while !mock.requests(since: seqBeforeColdStart).contains(where: { $0.method == "GET" && $0.path.hasPrefix("/v1/home") }),
              Date().timeIntervalSince(homeReadAt) < 15 { usleep(200_000) }
        XCTAssertTrue(waitForDisappearance(app.buttons["waiting-wait_demo_launch"], timeout: 5),
                      "the new run's first home replaced the cached one")
        shot("32f-new-run-after-cold-start")

        // 32g. Round 7: the app has never seen run R+1 when its cold-start read, held with R+1's home
        // (the item listed), answers after run R+2's first home (the item put off). R+1 started
        // before R+2, so the late read is not used, whichever came first.
        mock.call("POST", "dev/reset-home")
        must(app.buttons["waiting-wait_demo_launch"], 10)
        sleep(1)
        app.terminate()
        mock.call("POST", "dev/restart")
        mock.call("POST", "dev/home-delay", body: ["ms": 8000])
        app.launch()
        must(mainLine, 20)
        sleep(2) // the read is held and the event stream is connected
        mock.call("POST", "dev/restart", body: ["putOff": ["wait_demo_launch"], "push": true])
        XCTAssertTrue(waitForDisappearance(app.buttons["waiting-wait_demo_launch"], timeout: 5), "the newer run's home")
        sleep(8) // the held read has answered by now
        XCTAssertFalse(app.buttons["waiting-wait_demo_launch"].exists, "the older run's late read did not bring it back")
        shot("32g-older-run-answers-late")

        // 32h. Items left a week or more: the card's last row opens their list. 「问问」 opens the
        // conversation with that cat's handle on the composer's first line (so the reply goes to it)
        // and its words quoted under it, saved as the host draft; nothing is sent, so the cat wakes
        // only when the owner sends.
        mock.call("POST", "dev/reset-home")
        let staleRow = app.buttons["staleRow"]
        must(staleRow, 10)
        XCTAssertTrue(staleRow.label.contains("2"), staleRow.label)
        staleRow.tap()
        must(element("stale-wait_demo_stale_music"), 5)
        shot("32h-stale-list")
        let seqBeforeAsk = mock.lastSeq()
        app.buttons["staleAsk-wait_demo_stale_music"].tap()
        let askField = element("composerField")
        must(askField, 10)
        let quoted = NSPredicate(format: "value BEGINSWITH %@", "@gemini-neon\n> 奶盖：第二版配乐")
        XCTAssertEqual(XCTWaiter.wait(for: [expectation(for: quoted, evaluatedWith: askField)], timeout: 5), .completed,
                       "the cat's handle on the first line, its words quoted under it")
        sleep(2) // the draft is saved after a pause
        let sinceAsk = mock.requests(since: seqBeforeAsk)
        XCTAssertTrue(sinceAsk.contains { $0.method == "PUT" && $0.path.hasSuffix("/draft")
            && (($0.body?["text"] as? String)?.hasPrefix("@gemini-neon\n> 奶盖：第二版配乐") ?? false) }, "saved as the host draft")
        XCTAssertFalse(sinceAsk.contains { $0.method == "POST" && $0.path.hasSuffix("/messages") }, "nothing sent")
        XCTAssertTrue(waitFor(element("composerRecipient"), labelContaining: "发给 奶盖"), "the host's preview: the handle decides it")
        shot("32h-ask-quoted")
        // The text alone decides whom it goes to: a second @ the owner writes is a second cat. While the
        // new text's preview is on its way (held 3 s), the old line is gone and the send waits.
        mock.call("POST", "dev/preview-delay", body: ["ms": 3000])
        askField.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.92)).tap()
        askField.typeText("@codex61-sol 你也看看")
        XCTAssertTrue(waitFor(element("composerRecipient"), labelContaining: "正在确认发给谁"), "the old line is dropped at once")
        XCTAssertFalse(app.buttons["composerSend"].isEnabled, "nothing to send until the line speaks for this text")
        XCTAssertTrue(waitFor(element("composerRecipient"), labelContaining: "发给 奶盖、小太阳", timeout: 8), "both, as written")
        mock.call("POST", "dev/preview-delay", body: ["ms": 0])
        let seqBeforeAskSend = mock.lastSeq()
        tapSend()
        sleep(2)
        let askSend = mock.requests(since: seqBeforeAskSend).first { $0.method == "POST" && $0.path.hasSuffix("/messages") }
        XCTAssertEqual(Set(askSend?.body?["expectTo"] as? [String] ?? []), ["gemini-neon", "codex61-sol"], "the send names the cats the line showed")
        XCTAssertTrue((askSend?.body?["text"] as? String)?.hasPrefix("@gemini-neon\n> 奶盖") ?? false)
        XCTAssertTrue(waitForDisappearance(element("composerRecipient"), timeout: 3), "sent: the composer is empty, the line goes")
        back()

        // 32h2. The cat that asked is off the roster (no handle): the list says so before he asks; the
        // draft has no @, and the preview shows whom the reply would reach instead.
        must(staleRow, 10)
        staleRow.tap()
        must(element("stale-wait_demo_stale_disk"), 5)
        XCTAssertTrue(waitFor(element("staleUnreachable-wait_demo_stale_disk"), labelContaining: "现在叫不到旧砚砚"), "said in the list")
        XCTAssertFalse(element("staleUnreachable-wait_demo_stale_music").exists, "only for the cat that cannot be reached")
        app.buttons["staleAsk-wait_demo_stale_disk"].tap()
        must(element("composerField"), 10)
        let unreachableDraft = NSPredicate(format: "value BEGINSWITH %@", "> 旧砚砚：清掉旧备份盘")
        XCTAssertEqual(XCTWaiter.wait(for: [expectation(for: unreachableDraft, evaluatedWith: element("composerField"))], timeout: 5), .completed,
                       "no handle line")
        XCTAssertTrue(waitFor(element("composerRecipient"), labelContaining: "发给 小太阳"), "whom it would reach instead")
        shot("32h2-ask-unreachable")
        // Between the preview and the send the host's routing changes (another device spoke here):
        // nothing is sent, the words come back, and he is told; then, as shown again, it goes.
        mock.call("POST", "dev/reroute")
        let seqBeforePlain = mock.lastSeq()
        tapSend()
        XCTAssertTrue(text(containing: "收件的猫变了").waitForExistence(timeout: 5))
        let unchanged = NSPredicate(format: "value BEGINSWITH %@", "> 旧砚砚：清掉旧备份盘")
        XCTAssertEqual(XCTWaiter.wait(for: [expectation(for: unchanged, evaluatedWith: element("composerField"))], timeout: 5), .completed,
                       "the words are back")
        shot("32h2-recipients-changed")
        XCTAssertTrue(waitFor(element("composerRecipient"), labelContaining: "发给 小太阳"))
        tapSend()
        sleep(2)
        let plainSends = mock.requests(since: seqBeforePlain).filter { $0.method == "POST" && $0.path.hasSuffix("/messages") }
        XCTAssertEqual(plainSends.count, 2, "refused once, then sent")
        XCTAssertEqual(plainSends.last?.body?["expectTo"] as? [String], ["codex61-sol"])
        XCTAssertNotEqual(plainSends.last?.body?["clientId"] as? String, plainSends.first?.body?["clientId"] as? String,
                          "nothing was sent the first time, for certain: the words go out again as a new message")
        XCTAssertNil(plainSends.last?.body?["retry"], "and not as a retry")
        // An @ to a cat the host cannot reach is refused and nothing is sent: the words come back into
        // the composer, the conversation says why, and the preview says that cat cannot be reached.
        send("@codex-retired 还在吗")
        // The 2.6 s notice first: it shows as the words come back, and waiting for the words first can outlast it.
        XCTAssertTrue(text(containing: "没发出去").waitForExistence(timeout: 5))
        let backInBox = NSPredicate(format: "value BEGINSWITH %@", "@codex-retired 还在吗")
        XCTAssertEqual(XCTWaiter.wait(for: [expectation(for: backInBox, evaluatedWith: element("composerField"))], timeout: 5), .completed,
                       "the refused words are back in the composer")
        XCTAssertFalse(app.buttons["retryFailed"].exists, "no stuck failed bubble")
        XCTAssertTrue(waitFor(element("composerRecipient"), labelContaining: "现在叫不到"), "the preview says so too")
        shot("32h2-refused-back-in-box")
        back()

        // 32i. 「忽略」 with a reason; then the last item's dismissal answers 503 after a pause: the
        // list stays open and the item comes back with its reason; then 「全部忽略」. The requests
        // carry the ids, and the reason only when written; the list empties and the card's row goes away.
        must(staleRow, 10)
        staleRow.tap()
        must(element("stale-wait_demo_stale_music"), 5)
        app.buttons["staleDismiss-wait_demo_stale_music"].tap()
        let musicReason = element("staleReason-wait_demo_stale_music")
        must(musicReason, 3)
        musicReason.typeText("用不上了")
        let seqBeforeDismiss = mock.lastSeq()
        app.buttons["staleConfirm-wait_demo_stale_music"].tap()
        XCTAssertTrue(waitForDisappearance(element("stale-wait_demo_stale_music"), timeout: 3))
        // Fails after 4 s: XCUITest's own wait for idle and its first look can take over 2 s after a tap.
        mock.call("POST", "dev/dismiss-fail", body: ["ms": 4000])
        app.buttons["staleDismiss-wait_demo_stale_disk"].tap()
        let diskReason = element("staleReason-wait_demo_stale_disk")
        must(diskReason, 3)
        diskReason.typeText("以后再看")
        app.buttons["staleConfirm-wait_demo_stale_disk"].tap()
        XCTAssertTrue(waitForDisappearance(element("stale-wait_demo_stale_disk"), timeout: 3), "gone while on its way")
        must(element("stale-wait_demo_stale_disk"), 10)
        XCTAssertTrue(element("staleDismissAll").exists, "the list stayed open")
        XCTAssertEqual(element("staleReason-wait_demo_stale_disk").value as? String, "以后再看", "the reason came back with it")
        shot("32i-dismiss-failed-reason-kept")
        app.buttons["staleDismissAll"].tap()
        // The dialog may draw its buttons more than once; tap the one on screen.
        let confirmAll = app.buttons.matching(identifier: "staleDismissAllConfirm")
        must(confirmAll.firstMatch, 3)
        (confirmAll.allElementsBoundByIndex.first { $0.isHittable } ?? confirmAll.firstMatch).tap()
        XCTAssertTrue(waitForDisappearance(staleRow, timeout: 8), "the list emptied and the row went away")
        let dismisses = mock.requests(since: seqBeforeDismiss).filter { $0.path == "/v1/stale/dismiss" }
        XCTAssertEqual(dismisses.compactMap { $0.body?["ids"] as? [String] },
                       [["wait_demo_stale_music"], ["wait_demo_stale_disk"], ["wait_demo_stale_disk"]])
        XCTAssertEqual(dismisses.map { $0.body?["reason"] as? String }, ["用不上了", "以后再看", nil])
        shot("32i-stale-cleared")

        // 32j. 「猫说不用你做的」 (construction plan item 10): a cat's @ leads with what it asks. 不用我做, on its
        // peek card or its row in the week-old list, moves it to the quiet list (an approval has no such
        // button); the list gives the status cat's reason or says he changed it. 要我做 moves one back, to
        // waiting or, a week on, to the week-old list; a correction that fails comes back with a notice;
        // 忽略 closes one for good, and the empty list closes. None of it wakes a cat.
        mock.call("POST", "dev/reset-home")
        let launchRow = app.buttons["waiting-wait_demo_launch"]
        must(launchRow, 10)
        XCTAssertTrue(launchRow.label.contains("回一句「发」或「先不发」"), "the row leads with the ask: \(launchRow.label)")
        let quietRow = app.buttons["quietRow"]
        must(quietRow, 5)
        XCTAssertTrue(quietRow.label.contains("猫说不用你做的 · 1"), quietRow.label)
        let seqBeforeVerdict = mock.lastSeq()
        launchRow.tap()
        must(element("peekCard"), 5)
        XCTAssertTrue(waitFor(element("peekBody"), labelContaining: "回一句「发」或「先不发」"), "the card leads with it too")
        shot("32j-peek-ask")
        app.buttons["peekNotForMe"].tap()
        // The notice stays 2.6 s: looked for first, as in 3a.
        must(text(containing: "已移到「猫说不用你做的」"), 5)
        XCTAssertTrue(waitForDisappearance(element("peekCard"), timeout: 3))
        XCTAssertTrue(waitForDisappearance(launchRow, timeout: 5), "off the waiting card")
        XCTAssertTrue(waitFor(quietRow, labelContaining: "猫说不用你做的 · 2"), quietRow.label)
        app.buttons["staleRow"].tap()
        must(element("stale-wait_demo_stale_music"), 5)
        XCTAssertFalse(app.buttons["staleNotForMe-wait_demo_stale_disk"].exists, "an approval is not corrected")
        app.buttons["staleNotForMe-wait_demo_stale_music"].tap()
        XCTAssertTrue(waitForDisappearance(element("stale-wait_demo_stale_music"), timeout: 5))
        app.buttons["staleDone"].tap()
        XCTAssertTrue(waitFor(quietRow, labelContaining: "猫说不用你做的 · 3"), quietRow.label)
        quietRow.tap()
        must(element("quiet-wait_demo_launch"), 5)
        XCTAssertTrue(waitFor(element("quietReason-wait_demo_launch"), labelContaining: "你已改为不用你做"))
        XCTAssertTrue(waitFor(element("quietReason-wait_demo_quiet_report"), labelContaining: "判断理由 · 只是告知样本跑完了"))
        shot("32j-quiet-list")
        mock.call("POST", "dev/verdict-fail")
        app.buttons["quietNeedsMe-wait_demo_quiet_report"].tap()
        must(text(containing: "暂时没能改"), 8)
        must(element("quiet-wait_demo_quiet_report"), 5)
        app.buttons["quietNeedsMe-wait_demo_quiet_report"].tap()
        XCTAssertTrue(waitForDisappearance(element("quiet-wait_demo_quiet_report"), timeout: 5))
        app.buttons["quietNeedsMe-wait_demo_stale_music"].tap()
        XCTAssertTrue(waitForDisappearance(element("quiet-wait_demo_stale_music"), timeout: 5))
        app.buttons["quietDismiss-wait_demo_launch"].tap()
        XCTAssertTrue(waitForDisappearance(element("quietDone"), timeout: 8), "nothing left: the list closes")
        XCTAssertTrue(waitForDisappearance(quietRow, timeout: 5), "and its row goes")
        must(app.buttons["waiting-wait_demo_quiet_report"], 5)
        XCTAssertTrue(app.buttons["staleRow"].label.contains("2"), "a week on, back in the week-old list")
        let verdicts = mock.requests(since: seqBeforeVerdict).filter { $0.path == "/v1/ask/verdict" }
        XCTAssertEqual(verdicts.map { "\($0.body?["id"] as? String ?? "?")=\($0.body?["needsOwner"] as? Bool ?? false)" },
                       ["wait_demo_launch=false", "wait_demo_stale_music=false", "wait_demo_quiet_report=true",
                        "wait_demo_quiet_report=true", "wait_demo_stale_music=true"])
        let quietDismisses = mock.requests(since: seqBeforeVerdict).filter { $0.path == "/v1/stale/dismiss" }
        XCTAssertEqual(quietDismisses.compactMap { $0.body?["ids"] as? [String] }, [["wait_demo_launch"]])
        XCTAssertFalse(mock.requests(since: seqBeforeVerdict).contains { $0.method == "POST" && $0.path.hasSuffix("/messages") },
                       "no cat was woken")

        // 33. Home with no stars, then a host that has no home data yet (the mock's 清空首页 / 旧主机).
        must(mainLine, 10)
        mainLine.tap()
        must(element("composerField"), 10)
        send("清空首页")
        sleep(2)
        back()
        must(element("homeEmpty"), 10)
        XCTAssertFalse(element("waitingCard").exists)
        XCTAssertFalse(app.buttons["homeComposeButton"].exists, "no composeTarget, no composer")
        sleep(1)
        shot("33-home-empty")
        app.buttons["allButton"].tap()
        let anyRow = app.buttons["row-\(main)"]
        scrollToHittable(anyRow)
        anyRow.tap()
        must(element("composerField"), 10)
        send("旧主机")
        sleep(2)
        back()
        must(element("homeNotReady"), 10)
        shot("34-home-not-ready")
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

    private func waitFor(_ element: XCUIElement, labelContaining fragment: String, timeout: TimeInterval = 5) -> Bool {
        let shown = expectation(for: NSPredicate(format: "label CONTAINS %@", fragment), evaluatedWith: element)
        return XCTWaiter.wait(for: [shown], timeout: timeout) == .completed
    }

    private func waitForDisappearance(_ element: XCUIElement, timeout: TimeInterval) -> Bool {
        let gone = expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: element)
        return XCTWaiter.wait(for: [gone], timeout: timeout) == .completed
    }

    /// Types and sends; waits for the send button, which waits for the line to say whom the text goes to.
    private func send(_ text: String) {
        let field = element("composerField")
        field.tap()
        field.typeText(text)
        tapSend()
    }

    /// Taps send once it is enabled (it waits for the line to speak for the current text).
    private func tapSend(file: StaticString = #filePath, line: UInt = #line) {
        let button = app.buttons["composerSend"]
        let enabled = expectation(for: NSPredicate(format: "isEnabled == true"), evaluatedWith: button)
        XCTAssertEqual(XCTWaiter.wait(for: [enabled], timeout: 8), .completed, "send stayed disabled", file: file, line: line)
        button.tap()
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

    /// Drags home down from its top and lets go past the threshold, as the owner opens the sky.
    private func pullDown() {
        let top = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2))
        top.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.75)),
                  withVelocity: .slow, thenHoldForDuration: 0.2)
        sleep(1)
    }

    /// Viewing rule regression:
    /// 1. Scrolling up through older history while viewing a conversation still marks arriving messages read.
    /// 2. Returning to home clears focus and stops marking arriving messages read until re-entered.
    /// 3. Sending the app to the background clears gateway focus (`conversationId: null`) and stops marking
    ///    incoming messages read; returning to the foreground restores focus and marks them read.
    /// 4. If a delayed background focus-clear returns 503 after returning to foreground and reopening SSE,
    ///    the latest foreground focus is still sent without being dropped.
    func testViewingReadWhileScrolledUpAndBackgroundClearsFocus() throws {
        let env = ProcessInfo.processInfo.environment
        guard let link = env["CATCAFE_PAIR_LINK"], !link.isEmpty else {
            throw XCTSkip("Start DevMock/mock_gateway.py and pass TEST_RUNNER_CATCAFE_PAIR_LINK.")
        }
        continueAfterFailure = false
        mock = try XCTUnwrap(MockGateway(link: link), "the pair link names the mock")
        app = XCUIApplication()
        app.launch()

        let field = element("pairLinkField")
        if field.waitForExistence(timeout: 5) {
            field.tap()
            field.typeText(link)
            app.buttons["pairConnect"].tap()
        }

        let mainLine = element("star-\(main)")
        must(mainLine, 20)
        sleep(1)
        mainLine.tap()
        must(text(containing: "目标是单卡 18 ms 以内"), 10)
        sleep(1)

        // 1. Scroll up away from the bottom, then push a new message: it must still be reported read.
        app.swipeDown(velocity: .fast)
        app.swipeDown(velocity: .fast)
        app.swipeDown(velocity: .fast)
        sleep(1)
        let beforeScrollMsg = mock.lastSeq()
        let scrolledArrived = mock.call("POST", "dev/new-message", body: ["conversationId": main, "text": "示例：往上翻时到达的新消息"]) as? [String: Any]
        let scrolledId = try XCTUnwrap(scrolledArrived?["id"] as? String)
        let seenSince = { (seq: Int) in
            self.mock.requests(since: seq)
                .filter { $0.path == "/v1/conversations/\(self.main)/read" }
                .flatMap { $0.body?["seen"] as? [String] ?? [] }
        }
        for _ in 0..<10 where !seenSince(beforeScrollMsg).contains(scrolledId) { sleep(1) }
        XCTAssertTrue(seenSince(beforeScrollMsg).contains(scrolledId),
                      "incoming message while scrolled up in foreground must be marked read: \(seenSince(beforeScrollMsg))")

        // 2. Return to home: focus clears to null, and a message arriving while on home must NOT be marked read
        // before the owner re-enters the conversation.
        let beforeBack = mock.lastSeq()
        back()
        must(mainLine, 10)
        let homeFocusCleared = {
            self.mock.requests(since: beforeBack).contains {
                $0.path == "/v1/focus" && ($0.body?["conversationId"] is NSNull)
            }
        }
        for _ in 0..<10 where !homeFocusCleared() { sleep(1) }
        XCTAssertTrue(homeFocusCleared(), "returning to home must send POST /v1/focus {conversationId: null}")

        let beforeHomeMsg = mock.lastSeq()
        let homeArrived = mock.call("POST", "dev/new-message", body: ["conversationId": main, "text": "示例：退回首页后到达的 B"]) as? [String: Any]
        let homeMsgId = try XCTUnwrap(homeArrived?["id"] as? String)
        sleep(3)
        XCTAssertFalse(seenSince(beforeHomeMsg).contains(homeMsgId),
                       "message arriving after returning to home must not be marked read before re-entering: \(seenSince(beforeHomeMsg))")

        // Re-enter `main`: B is now viewed and marked read.
        mainLine.tap()
        must(element("composerField"), 10)
        for _ in 0..<10 where !seenSince(beforeHomeMsg).contains(homeMsgId) { sleep(1) }
        XCTAssertTrue(seenSince(beforeHomeMsg).contains(homeMsgId),
                      "re-entering the conversation must mark B read")

        // 3. Enter background: focus must be cleared (`conversationId: null`), and a background message is not read.
        let beforeBg = mock.lastSeq()
        XCUIDevice.shared.press(.home)
        let bgFocusCleared = {
            self.mock.requests(since: beforeBg).contains {
                $0.path == "/v1/focus" && ($0.body?["conversationId"] is NSNull)
            }
        }
        for _ in 0..<10 where !bgFocusCleared() { sleep(1) }
        XCTAssertTrue(bgFocusCleared(), "entering background must send POST /v1/focus {conversationId: null}")

        let beforeBgMsg = mock.lastSeq()
        let bgArrived = mock.call("POST", "dev/new-message", body: ["conversationId": main, "text": "示例：切后台后到达的消息"]) as? [String: Any]
        let bgId = try XCTUnwrap(bgArrived?["id"] as? String)
        sleep(3)
        XCTAssertFalse(seenSince(beforeBgMsg).contains(bgId), "message arriving while in background must not be marked read")

        // 4. Return to foreground: focus restores to `main` and the message is marked read.
        let beforeFg = mock.lastSeq()
        app.activate()
        let fgFocusRestored = {
            self.mock.requests(since: beforeFg).contains {
                $0.path == "/v1/focus" && ($0.body?["conversationId"] as? String) == self.main
            }
        }
        for _ in 0..<10 where !fgFocusRestored() { sleep(1) }
        XCTAssertTrue(fgFocusRestored(), "returning to foreground must restore POST /v1/focus {conversationId: main}")
        for _ in 0..<10 where !seenSince(beforeBgMsg).contains(bgId) { sleep(1) }
        XCTAssertTrue(seenSince(beforeBgMsg).contains(bgId), "returning to foreground must mark the background message read")

        // 5. Delayed background focus-clear returns 503 after returning to foreground and reopening SSE:
        // the app must still send the latest foreground focus instead of dropping it.
        mock.call("POST", "dev/focus-fail-delay", body: ["ms": 3000])
        let beforeDelayedBg = mock.lastSeq()
        XCUIDevice.shared.press(.home)
        let delayedClearSent = {
            self.mock.requests(since: beforeDelayedBg).contains {
                $0.path == "/v1/focus" && ($0.body?["conversationId"] is NSNull)
            }
        }
        for _ in 0..<10 where !delayedClearSent() { usleep(200_000) }
        XCTAssertTrue(delayedClearSent(), "background clear focus request must reach mock while delayed")

        let beforeFastFg = mock.lastSeq()
        app.activate()
        let sseReopened = {
            self.mock.requests(since: beforeFastFg).contains {
                $0.method == "GET" && $0.path == "/v1/events"
            }
        }
        for _ in 0..<25 where !sseReopened() { usleep(200_000) }
        XCTAssertTrue(sseReopened(), "SSE must reopen after returning to foreground")

        let fgFocusResent = {
            self.mock.requests(since: beforeFastFg).contains {
                $0.path == "/v1/focus" && ($0.body?["conversationId"] as? String) == self.main
            }
        }
        for _ in 0..<10 where !fgFocusResent() { sleep(1) }
        XCTAssertTrue(fgFocusResent(), "after delayed background focus clear fails with 503, latest foreground focus must be sent")
    }

    /// Scrolls a conversation back (towards older messages) until the element is on screen.
    private func reveal(_ element: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
        for _ in 0..<6 where !(element.exists && element.isHittable) {
            app.swipeDown(velocity: .slow)
            sleep(1)
        }
        XCTAssertTrue(element.exists && element.isHittable, "never scrolled to \(element)", file: file, line: line)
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

/// The mock gateway's dev endpoints, over the certificate pinned by the pair link's `fp`.
final class MockGateway: NSObject, URLSessionDelegate, @unchecked Sendable {
    struct Request {
        var seq: Int
        var method: String
        var path: String
        var body: [String: Any]?
    }

    private let base: URL
    private let fingerprint: String

    init?(link: String) {
        guard let items = URLComponents(string: link)?.queryItems,
              let ip = items.first(where: { $0.name == "ip" })?.value,
              let port = items.first(where: { $0.name == "p" })?.value,
              let fp = items.first(where: { $0.name == "fp" })?.value,
              let base = URL(string: "https://\(ip):\(port)/") else { return nil }
        self.base = base
        fingerprint = fp.lowercased()
    }

    /// What the app asked the mock for, in order (only those after `since`).
    func requests(since: Int = 0) -> [Request] {
        let json = call("GET", "dev/requests?since=\(since)") as? [String: Any]
        let rows = json?["requests"] as? [[String: Any]] ?? []
        return rows.map {
            Request(seq: $0["seq"] as? Int ?? 0, method: $0["method"] as? String ?? "",
                    path: $0["path"] as? String ?? "", body: $0["body"] as? [String: Any])
        }
    }

    func lastSeq() -> Int { requests().last?.seq ?? 0 }

    @discardableResult
    func call(_ method: String, _ path: String, body: [String: Any]? = nil) -> Any? {
        guard let url = URL(string: path, relativeTo: base) else { return nil }
        var request = URLRequest(url: url, timeoutInterval: 10)
        request.httpMethod = method
        if let body { request.httpBody = try? JSONSerialization.data(withJSONObject: body) }
        let session = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        let done = DispatchSemaphore(value: 0)
        let box = Box()
        session.dataTask(with: request) { data, _, _ in
            box.data = data
            done.signal()
        }.resume()
        _ = done.wait(timeout: .now() + 15)
        return box.data.flatMap { try? JSONSerialization.jsonObject(with: $0) }
    }

    private final class Box: @unchecked Sendable {
        var data: Data?
    }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard let trust = challenge.protectionSpace.serverTrust,
              let leaf = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first else {
            return completionHandler(.cancelAuthenticationChallenge, nil)
        }
        let digest = SHA256.hash(data: SecCertificateCopyData(leaf) as Data).map { String(format: "%02x", $0) }.joined()
        if digest == fingerprint {
            completionHandler(.useCredential, URLCredential(trust: trust))
        } else {
            completionHandler(.cancelAuthenticationChallenge, nil)
        }
    }
}
