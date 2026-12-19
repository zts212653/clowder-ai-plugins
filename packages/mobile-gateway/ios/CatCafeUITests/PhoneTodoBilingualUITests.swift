import XCTest

/// End-to-end bilingual (Chinese + English) UI verification for Mobile To-do Batch 1:
/// Runs against the EXACT SAME synthetic dataset (`POST /dev/todo-fixtures`) in both Chinese and English:
/// 1. Authoritative To-do badge & sheet title/tabs (`待办` / `To-do`, `需要我处理` / `Needs me`, `已处理的` / `Handled`).
/// 2. F128 2-card grouped round (`新版`/`New`, `改了`/`Changed`, `全部同意`/`Approve all`, round revision box).
/// 3. F139 schedule update card (before -> after diff + native buttons).
/// 4. F221 taste card (`takeaway`, quotes, `decisionDigest` carried on approve).
/// 5. Prior manifest (`F225` v1) read-only fallback card (`这一类暂时到电脑上处理` / `Handle this one on desktop for now`) with 0 write buttons.
/// 6. `@you` mention (`@你` / `@you`), week-old fold (`放了一周以上` / `Waiting over a week`), Drafts full-text expand, Reminders, Quiet, and Handled history.
/// 7. Real write flows: Draft full-text fetch, `@you` Ignore + Undo, F221 approve carrying `decisionDigest`, and F128 Round Approve all.
final class PhoneTodoBilingualUITests: XCTestCase {
    private var app: XCUIApplication!
    private var mock: MockGateway!
    private var screenshotDir: String?

    func testTodoBatch1BilingualParityAndScreenshots() throws {
        let env = ProcessInfo.processInfo.environment
        guard let link = env["CATCAFE_PAIR_LINK"], !link.isEmpty else {
            throw XCTSkip("Start DevMock/mock_gateway.py and pass TEST_RUNNER_CATCAFE_PAIR_LINK.")
        }
        screenshotDir = env["CATCAFE_SCREENSHOT_DIR"]
        continueAfterFailure = false
        mock = try XCTUnwrap(MockGateway(link: link))
        app = XCUIApplication()
        app.launchEnvironment["CATCAFE_UI_LANGUAGE"] = "zh"
        app.launch()

        if element("pairLinkField").waitForExistence(timeout: 5) {
            pair(with: link)
        }
        must(element("star-thread_demo_main"), 20, tag: "home")

        // Seed the unified synthetic To-do dataset (all 7 desktop groups + F128 round + F139 + F221 + F225 fallback + settled history).
        mock.call("POST", "dev/todo-fixtures")

        let openTodo = app.buttons["openTodoButton"]
        must(openTodo, 10, tag: "openTodoButton")
        openTodo.tap()
        must(element("todoTitle"), 10, tag: "todoTitle")

        // Wait for runtime copy + authoritative snapshot + original producer verification to settle.
        must(element("todoRoundCard-round_demo_todo_1"), 15, tag: "zh-f128-round")
        must(element("todoNativeCard-F139-sched_demo_1"), 10, tag: "zh-f139-card")

        // ============================================================
        // PASS 1: CHINESE (zh) on the full dataset
        // ============================================================
        XCTAssertEqual(element("todoTitle").label, "待办", "Chinese title must come from mailboxV2Copy.title")
        XCTAssertTrue(app.staticTexts["等你决定"].waitForExistence(timeout: 5), "Chinese Group 1 header")
        XCTAssertTrue(app.staticTexts["新版"].waitForExistence(timeout: 5), "F128 round newVersion badge in zh")
        XCTAssertTrue(app.buttons["todoRoundApproveAll-round_demo_todo_1"].label.contains("全部同意"), "F128 round Approve all in zh")
        let f139Approve = app.buttons["todoAction-sched_demo_1-approve"]
        must(f139Approve, 8, tag: "zh-f139-approve")
        waitUntilEnabled(f139Approve, timeout: 8, message: "F139 approve enabled after original GET verification on host-stripped owner")
        // Verify F139 displays full cron expression, timezone, and params right below custom-cron summary.
        let cronLine = element("todoF139CronLine-sched_demo_1")
        must(cronLine, 5, tag: "zh-f139-cron-line")
        XCTAssertTrue(cronLine.label.contains("0 9 * * 1-5") && cronLine.label.contains("America/Los_Angeles"), "F139 must show cron + timezone, saw: \(cronLine.label)")
        shot("todo-01-zh-decisions")

        // Scroll to F221 (public + sensitive correction) + F225 fallback + long non-approval card.
        scrollTo(element("todoNativeCard-F221-taste_demo_sensitive_2"), maxSwipes: 8)
        must(element("todoNativeCard-F221-taste_demo_1"), 5, tag: "zh-f221-card")
        // Sensitive F221 keeps original quote collapsed by default (`originalOpen: false`) until tapped,
        // and localizes `correctionReason` (`原记录已经过时`, never raw `outdated`).
        XCTAssertFalse(
            app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "SENSITIVE_QUOTE_HIDDEN_BY_DEFAULT")).firstMatch.exists,
            "Sensitive F221 quote must start collapsed when originalOpen is false"
        )
        let sensitiveToggle = app.buttons["todoF221OriginalToggle-taste_demo_sensitive_2"]
        scrollTo(sensitiveToggle, maxSwipes: 4)
        must(sensitiveToggle, 5, tag: "zh-f221-sensitive-toggle")
        sensitiveToggle.tap()
        XCTAssertTrue(
            app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "SENSITIVE_QUOTE_HIDDEN_BY_DEFAULT")).firstMatch.waitForExistence(timeout: 4),
            "Tapping 原话和修正内容 expands sensitive F221 quote"
        )
        XCTAssertTrue(
            app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "原记录已经过时")).firstMatch.exists,
            "F221 correctionReason must render localized desktop copy, not raw code"
        )
        XCTAssertFalse(app.staticTexts["outdated"].exists, "Raw correctionReason code must not render")

        scrollTo(element("todoFallbackCard-handoff_demo_1"), maxSwipes: 6)
        let zhFallbackNotice = element("todoFallbackNotice-handoff_demo_1")
        must(zhFallbackNotice, 5, tag: "zh-f225-fallback-notice")
        XCTAssertTrue(zhFallbackNotice.label.contains("这一类暂时到电脑上处理"), "F225 fallback notice in zh, saw: \(zhFallbackNotice.label)")
        XCTAssertFalse(app.buttons["todoAction-handoff_demo_1-approve"].exists, "Prior F225 v1 must render 0 approve buttons")
        XCTAssertFalse(app.buttons["todoAction-handoff_demo_1-reject"].exists, "Prior F225 v1 must render 0 reject buttons")
        // Non-approval decision renders full untruncated `decision.summary` (ending in END MARKER), not 80-char clipped `ask`.
        scrollTo(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "END MARKER")).firstMatch, maxSwipes: 6)
        XCTAssertTrue(
            app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "END MARKER")).firstMatch.exists,
            "Non-approval read-only card must render full untruncated summary"
        )
        shot("todo-02-zh-cards-and-fallback")

        // Scroll to @you, stale fold, Drafts, Reminders, Quiet.
        scrollTo(app.staticTexts["草稿"], maxSwipes: 12)
        XCTAssertTrue(app.staticTexts["@你"].exists, "Chinese @you group")
        XCTAssertTrue(app.staticTexts["放了一周以上"].exists, "Chinese week-old fold header")
        XCTAssertTrue(app.staticTexts["草稿"].exists, "Chinese Drafts header")
        scrollTo(app.staticTexts["猫说不用你做的"], maxSwipes: 6)
        XCTAssertTrue(app.staticTexts["提醒"].exists, "Chinese Reminders header")
        XCTAssertTrue(app.staticTexts["猫说不用你做的"].exists, "Chinese Quiet header")
        shot("todo-03-zh-mentions-drafts-reminders")

        // Switch to Handled tab in zh: verify settled approvals + real userMention.content + 21-item pagination!
        app.buttons["todoTabHandled"].tap()
        XCTAssertTrue(app.staticTexts["Polish v6 conversation header & receipts"].waitForExistence(timeout: 8), "Settled F128 item visible in zh Handled")
        XCTAssertTrue(
            app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Handled history message #1:")).firstMatch.waitForExistence(timeout: 6),
            "Handled mention must render real userMention.content, not generic 对话中的请求"
        )
        XCTAssertFalse(app.staticTexts["对话中的请求"].exists, "Generic 对话中的请求 summary must not replace real mention content")
        shot("todo-04-zh-handled")

        // Scroll to Load more on Handled mentions -> fetches page 2 (offset=20&limit=20) and shows item #21.
        let loadMoreMentions = app.buttons["todoHistoryMentionsLoadMore"]
        scrollHandledTo(loadMoreMentions, maxSwipes: 22)
        must(loadMoreMentions, 5, tag: "zh-history-mentions-load-more")
        loadMoreMentions.tap()
        let item21 = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Handled history message #21:")).firstMatch
        scrollHandledTo(item21, maxSwipes: 6)
        XCTAssertTrue(item21.waitForExistence(timeout: 6), "21st handled mention must load on second page")

        // Check Ignored sub-tab shows ignored decision with restore action.
        app.buttons["todoHistoryTabIgnored"].tap()
        XCTAssertTrue(
            app.staticTexts["Deferred exploration thread (ignored)"].waitForExistence(timeout: 6),
            "Ignored tab must display ignored decision"
        )
        must(app.buttons["todoHistoryRestore-0"], 5, tag: "ignored-restore-btn")
        app.buttons["todoHistoryTabHandled"].tap()

        // ============================================================
        // PASS 2: ENGLISH (en) on the EXACT SAME dataset
        // ============================================================
        app.buttons["todoTabNeedsMe"].tap()
        must(element("todoLanguageToggle"), 5, tag: "lang-toggle")
        app.buttons["todoLanguageToggle"].tap()

        XCTAssertTrue(app.staticTexts["To-do"].waitForExistence(timeout: 5), "English title must come from mailboxV2Copy.title")
        XCTAssertTrue(app.staticTexts["Waiting for your decision"].waitForExistence(timeout: 5), "English Group 1 header")
        XCTAssertTrue(app.staticTexts["New"].waitForExistence(timeout: 5), "F128 round newVersion badge in en")
        XCTAssertTrue(app.buttons["todoRoundApproveAll-round_demo_todo_1"].label.contains("Approve all"), "F128 round Approve all in en")
        shot("todo-05-en-decisions")

        scrollTo(element("todoFallbackCard-handoff_demo_1"), maxSwipes: 12)
        let enFallbackNotice = element("todoFallbackNotice-handoff_demo_1")
        must(enFallbackNotice, 5, tag: "en-f225-fallback-notice")
        XCTAssertTrue(enFallbackNotice.label.contains("Handle this one on desktop for now"), "F225 fallback notice in en, saw: \(enFallbackNotice.label)")
        XCTAssertFalse(app.buttons["todoAction-handoff_demo_1-approve"].exists, "Prior F225 v1 must still render 0 approve buttons in en")
        shot("todo-06-en-cards-and-fallback")

        scrollTo(app.staticTexts["Drafts"], maxSwipes: 12)
        XCTAssertTrue(app.staticTexts["@you"].exists, "English @you group")
        XCTAssertTrue(app.staticTexts["Waiting over a week"].exists, "English week-old fold header")
        XCTAssertTrue(app.staticTexts["Drafts"].exists, "English Drafts header")
        scrollTo(app.staticTexts["Cat says not needed"], maxSwipes: 6)
        XCTAssertTrue(app.staticTexts["Reminders"].exists, "English Reminders header")
        XCTAssertTrue(app.staticTexts["Cat says not needed"].exists, "English Quiet header")
        shot("todo-07-en-mentions-drafts-reminders")

        // Switch to Handled tab in en.
        app.buttons["todoTabHandled"].tap()
        XCTAssertTrue(app.staticTexts["Polish v6 conversation header & receipts"].waitForExistence(timeout: 8), "Settled F128 item visible in en Handled")
        shot("todo-08-en-handled")

        // ============================================================
        // PASS 3: Interactive Write, Digest, and Undo Verification
        // ============================================================
        app.buttons["todoTabNeedsMe"].tap()

        // 1. Expand Draft -> fetches full text from GET /v1/conversations/thread_demo_phone/draft.
        scrollTo(element("todoDraft-draft:thread_demo_phone"), maxSwipes: 14)
        let draftToggle = app.buttons["todoDraftToggle-draft:thread_demo_phone"]
        must(draftToggle, 6, tag: "draft-toggle")
        draftToggle.tap()
        XCTAssertTrue(
            app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "align Watch notifications")).firstMatch.waitForExistence(timeout: 8),
            "Expanding draft row must load full text from host draft endpoint"
        )

        // 2a. Expand @you mention, type an inline reply draft, trigger a partial host snapshot omitting
        //     mentions (Home temporarily unavailable), then recover full snapshot: row, typed text, and
        //     live actions must survive both refreshes intact.
        scrollUpTo(element("todoMention-mention:msg_demo_mention_1"), maxSwipes: 12)
        let mentionToggle = app.buttons["todoMentionToggle-mention:msg_demo_mention_1"]
        must(mentionToggle, 6, tag: "mention-toggle")
        mentionToggle.tap()
        let replyField = element("todoMentionReplyInput-mention:msg_demo_mention_1")
        must(replyField, 6, tag: "mention-reply-input")
        replyField.tap()
        let draftPhrase = "@cat-retired check please"
        replyField.typeText(draftPhrase)

        let seqBeforePartial = mock.lastSeq()
        mock.call("POST", "dev/todo-partial-mentions", body: ["omitted": true])
        app.buttons["todoRefreshButton"].tap()
        waitForTodoRefresh(since: seqBeforePartial, timeout: 8)
        XCTAssertTrue(
            element("todoMention-mention:msg_demo_mention_1").exists,
            "Actively edited mention row must stay visible during partial refresh omitting mentions"
        )
        XCTAssertEqual(
            replyField.value as? String,
            draftPhrase,
            "Typed mention reply draft must survive partial refresh"
        )
        XCTAssertTrue(
            app.buttons["todoMentionDone-mention:msg_demo_mention_1"].exists,
            "Live actions must remain available while editing during partial refresh"
        )

        let seqBeforeRecover = mock.lastSeq()
        mock.call("POST", "dev/todo-partial-mentions", body: ["omitted": false])
        app.buttons["todoRefreshButton"].tap()
        waitForTodoRefresh(since: seqBeforeRecover, timeout: 8)
        XCTAssertTrue(
            element("todoMention-mention:msg_demo_mention_1").exists,
            "Edited mention row must remain visible after full snapshot recovers"
        )
        XCTAssertEqual(
            replyField.value as? String,
            draftPhrase,
            "Typed mention reply draft must remain intact after full snapshot recovers"
        )

        // 2a-ii. Send the unavailable `@cat-retired` reply with a 2.5s gateway delay:
        //        1) Input and send button must be disabled while awaiting the gateway response.
        //        2) After 409 target_unavailable lands, mention stays open with draft intact, NO "Replied" receipt,
        //           and input immediately re-enables and accepts follow-up edits.
        let seqBeforeRefusedReply = mock.lastSeq()
        mock.call("POST", "dev/send-delay", body: ["ms": 2500])
        let replySendBtn = app.buttons["todoMentionReplySend-mention:msg_demo_mention_1"]
        must(replySendBtn, 6, tag: "mention-reply-send-refused")
        replySendBtn.tap()
        let disabledWhileRefusedInFlight = waitUntilDisabled(replyField, timeout: 2.0)
        XCTAssertTrue(
            disabledWhileRefusedInFlight,
            "Reply TextField must be disabled while awaiting delayed gateway response"
        )
        let refusedNotice = element("todoMentionNotice-mention:msg_demo_mention_1")
        must(refusedNotice, 8, tag: "mention-reply-refused-notice")
        XCTAssertFalse(
            element("todoMentionReceipt-mention:msg_demo_mention_1").exists,
            "Refused 409 reply must NOT mark mention as Replied"
        )
        waitUntilEnabled(replyField, timeout: 5, message: "Reply TextField must re-enable after 409 refusal")
        XCTAssertEqual(
            replyField.value as? String,
            draftPhrase,
            "Refused 409 reply must preserve typed text in To-do draft"
        )
        XCTAssertTrue(
            app.buttons["todoMentionDone-mention:msg_demo_mention_1"].exists,
            "Refused 409 reply must keep mention open and actionable"
        )
        // Prove the input genuinely accepts new edits right after refusal.
        replyField.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
        replyField.typeText(" retry")
        XCTAssertEqual(
            replyField.value as? String,
            draftPhrase + " retry",
            "Reply TextField must accept edits again after 409 refusal"
        )
        let refusedSendReq = mock.requests(since: seqBeforeRefusedReply).first {
            $0.method == "POST" && $0.path == "/v1/conversations/thread_demo_phone/messages"
        }
        XCTAssertEqual(refusedSendReq?.body?["replyTo"] as? String, "msg_demo_mention_1", "Refused explicit-@ reply must still bind replyTo")
        XCTAssertNil(refusedSendReq?.body?["mentions"], "Explicit-@ reply must not override target with asking cat")

        // Collapse mention body so subsequent Ignore / Done / Restore actions stay cleanly in view.
        mentionToggle.tap()

        // 2. Ignore @you mention -> verify Undo bar -> tap Undo -> item returns.
        scrollUpTo(element("todoMention-mention:msg_demo_mention_1"), maxSwipes: 12)
        let ignoreBtn = app.buttons["todoMentionIgnore-mention:msg_demo_mention_1"]
        must(ignoreBtn, 5, tag: "mention-ignore-btn")
        ignoreBtn.tap()
        let undoBtn = app.buttons["todoUndoButton"]
        must(undoBtn, 8, tag: "todo-undo-btn")
        undoBtn.tap()
        must(element("todoMention-mention:msg_demo_mention_1"), 8, tag: "mention-restored-after-undo")

        // 2b. Mark @you mention Done -> open Handled -> tap Return to to-do -> return to Needs me and verify
        //     the restored mention clears the prior local Done receipt and exposes live action buttons again.
        let doneBtn = app.buttons["todoMentionDone-mention:msg_demo_mention_1"]
        must(doneBtn, 6, tag: "mention-done-btn")
        doneBtn.tap()
        XCTAssertTrue(
            app.buttons["todoUndoButton"].waitForExistence(timeout: 6),
            "Marking mention done shows undo banner"
        )
        app.buttons["todoTabHandled"].tap()
        let restoreTopBtn = app.buttons["todoHistoryRestore-0"]
        must(restoreTopBtn, 8, tag: "handled-restore-top")
        restoreTopBtn.tap()
        app.buttons["todoTabNeedsMe"].tap()
        scrollTo(element("todoMention-mention:msg_demo_mention_1"), maxSwipes: 14)
        must(app.buttons["todoMentionDone-mention:msg_demo_mention_1"], 8, tag: "restored-mention-done-live")
        must(app.buttons["todoMentionIgnore-mention:msg_demo_mention_1"], 6, tag: "restored-mention-ignore-live")

        // 2c. Expand restored @you mention, clear refused text, send a plain reply ("Got it, continue"):
        //     must run routing-preview, send replyTo=msg_demo_mention_1 + mentions=["codex63-astra"],
        //     and mark Replied only after 202 admission.
        let restoredToggle = app.buttons["todoMentionToggle-mention:msg_demo_mention_1"]
        must(restoredToggle, 6, tag: "restored-mention-toggle")
        restoredToggle.tap()
        let plainField = element("todoMentionReplyInput-mention:msg_demo_mention_1")
        must(plainField, 6, tag: "restored-mention-reply-input")
        for _ in 0..<3 {
            guard let existing = plainField.value as? String,
                  !existing.isEmpty,
                  existing != "Reply…" && existing != "回复…"
            else { break }
            plainField.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
            let deletes = String(repeating: XCUIKeyboardKey.delete.rawValue, count: existing.count + 4)
            plainField.typeText(deletes)
        }
        plainField.tap()
        plainField.typeText("Got it, continue")
        let seqBeforePlainReply = mock.lastSeq()
        mock.call("POST", "dev/send-delay", body: ["ms": 2000])
        let plainSendBtn = app.buttons["todoMentionReplySend-mention:msg_demo_mention_1"]
        must(plainSendBtn, 6, tag: "plain-reply-send-btn")
        plainSendBtn.tap()
        XCTAssertTrue(
            waitUntilDisabled(plainField, timeout: 2.0),
            "Plain reply TextField must stay disabled while awaiting delayed 202 admission"
        )
        let repliedReceipt = element("todoMentionReceipt-mention:msg_demo_mention_1")
        must(repliedReceipt, 8, tag: "plain-reply-replied-receipt")
        XCTAssertTrue(repliedReceipt.label.contains("Replied"), "Admitted inline reply must show Replied receipt, saw: \(repliedReceipt.label)")
        let plainReqs = mock.requests(since: seqBeforePlainReply)
        XCTAssertTrue(
            plainReqs.contains { $0.method == "POST" && $0.path == "/v1/conversations/thread_demo_phone/routing-preview" },
            "Plain To-do reply must call routing-preview before sending"
        )
        let plainMsgReq = plainReqs.first { $0.method == "POST" && $0.path == "/v1/conversations/thread_demo_phone/messages" }
        XCTAssertEqual(plainMsgReq?.body?["replyTo"] as? String, "msg_demo_mention_1", "Plain reply must bind replyTo")
        XCTAssertEqual(plainMsgReq?.body?["mentions"] as? [String], ["codex63-astra"], "Plain reply must address asking cat codex63-astra")

        // 3. Approve F221 Taste card -> verify request carries decisionDigest and retained result row stays visible in place.
        let seqBeforeTaste = mock.lastSeq()
        scrollUpTo(element("todoNativeCard-F221-taste_demo_1"), maxSwipes: 12)
        let tasteApprove = app.buttons["todoAction-taste_demo_1-approve"]
        must(tasteApprove, 6, tag: "taste-approve-btn")
        tasteApprove.tap()

        let tasteDeadline = Date().addingTimeInterval(8)
        var tasteReq: MockGateway.Request?
        while Date() < tasteDeadline {
            tasteReq = mock.requests(since: seqBeforeTaste).first {
                $0.method == "POST" && $0.path == "/v1/taste-proposals/taste_demo_1/approve"
            }
            if tasteReq != nil { break }
            usleep(150_000)
        }
        XCTAssertNotNil(tasteReq, "F221 approve must hit POST /v1/taste-proposals/taste_demo_1/approve")
        XCTAssertEqual(tasteReq?.body?["decisionDigest"] as? String, "sha256:demo_taste_digest_1", "F221 approve must carry decisionDigest")
        XCTAssertTrue(
            element("todoNativeCard-F221-taste_demo_1").exists,
            "Approved F221 card must retain its result row in place until the To-do panel closes"
        )

        // 4. Approve F128 Round via Approve all -> verify both proposals post approve.
        let seqBeforeRound = mock.lastSeq()
        scrollUpTo(element("todoRoundApproveAll-round_demo_todo_1"), maxSwipes: 12)
        let approveAll = app.buttons["todoRoundApproveAll-round_demo_todo_1"]
        must(approveAll, 6, tag: "round-approve-all")
        approveAll.tap()

        let roundDeadline = Date().addingTimeInterval(10)
        var roundApprovedIds: Set<String> = []
        while Date() < roundDeadline {
            for r in mock.requests(since: seqBeforeRound) where r.method == "POST" && r.path.hasPrefix("/v1/proposals/") && r.path.hasSuffix("/approve") {
                roundApprovedIds.insert(r.path)
            }
            if roundApprovedIds.count >= 2 { break }
            usleep(150_000)
        }
        XCTAssertTrue(roundApprovedIds.contains("/v1/proposals/prop_demo_round_1/approve"), "Round approve must approve proposal 1")
        XCTAssertTrue(roundApprovedIds.contains("/v1/proposals/prop_demo_round_2/approve"), "Round approve must approve proposal 2")

        // 5. Close To-do sheet (in English mode) and verify Sub-threads strip reads desktop headerCountsCopy.subThreads ("Sub-threads").
        app.buttons["todoCloseButton"].tap()
        must(element("star-thread_demo_main"), 10, tag: "home-after-todo")
        element("star-thread_demo_main").tap()
        let childrenRow = element("childrenRow")
        must(childrenRow, 10, tag: "en-subthreads-row")
        XCTAssertTrue(childrenRow.label.contains("Sub-threads"), "Sub-threads strip must switch to English desktop copy, saw: \(childrenRow.label)")
    }

    /// The same fixture content must go from read-only on v1 to actionable on v2.
    func testOriginalApprovalsAndWorksInBothLanguages() throws {
        let env = ProcessInfo.processInfo.environment
        guard let link = env["CATCAFE_PAIR_LINK"], !link.isEmpty else {
            throw XCTSkip("Set TEST_RUNNER_CATCAFE_PAIR_LINK to a running DevMock.")
        }
        screenshotDir = env["CATCAFE_SCREENSHOT_DIR"]
        continueAfterFailure = false
        mock = try XCTUnwrap(MockGateway(link: link))
        mock.call("POST", "dev/original-approvals", body: ["version": 1])
        app = XCUIApplication()
        app.launchEnvironment["CATCAFE_UI_LANGUAGE"] = "zh"
        app.launch()
        if element("pairLinkField").waitForExistence(timeout: 5) { pair(with: link) }
        must(app.buttons["openTodoButton"], 20)
        app.buttons["tabWorks"].tap()
        must(app.buttons["worksFilter-recent"], 8)
        XCTAssertEqual(app.buttons["worksFilter-recent"].label, "全部")
        XCTAssertEqual(app.buttons["worksFilter-placed"].label, "在首页显示")
        XCTAssertEqual(app.buttons["worksFilter-html"].label, "页面")
        shot("original-01-zh-works")
        checkVideoMetadata("视频 · 第 1 版")
        app.buttons["tabHome"].tap()
        app.buttons["openTodoButton"].tap()
        for id in ["example-f225", "example-f231"] {
            must(element("todoFallbackNotice-\(id)"), 10)
            XCTAssertFalse(app.buttons["todoAction-\(id)-approve"].exists)
            XCTAssertFalse(app.buttons["todoAction-\(id)-reject"].exists)
        }
        shot("original-02-prior-manifest")

        let seq = mock.lastSeq()
        mock.call("POST", "dev/original-approvals", body: ["version": 2, "failFirstRejection": true])
        app.buttons["todoRefreshButton"].tap()
        let handoff = app.buttons["todoAction-example-f225-approve"]
        let reject = app.buttons["todoAction-example-f225-reject"]
        let profile = app.buttons["todoAction-example-f231-approve"]
        waitUntilEnabled(handoff, timeout: 12, message: "A bound handoff requires a successful producer read")
        waitUntilEnabled(profile, timeout: 12, message: "A bound profile requires a successful producer read")
        XCTAssertEqual(handoff.label, "批准并接力")
        XCTAssertEqual(profile.label, "批准并写入")
        must(app.staticTexts["封印当前会话并接力"], 5)
        must(app.staticTexts["更新关于你的档案"], 5)
        must(app.staticTexts["猫主动提出"], 5)
        let reads = mock.requests(since: seq).filter { $0.method == "GET" }.map(\.path)
        XCTAssertTrue(reads.contains("/v1/session-handoff/example-f225"))
        XCTAssertTrue(reads.contains("/v1/profile-updates/example-f231"))
        shot("original-03-zh-cards")
        let details = element("handoffDetails-example-f225")
        must(details, 5)
        details.tap()
        must(app.staticTexts["Keep the original notes."], 6)
        details.tap()
        let full = element("profileDetails-example-f231")
        scrollTo(full, maxSwipes: 5)
        full.tap()
        must(app.staticTexts["Short examples."], 5)
        must(app.staticTexts["Clear examples."], 5)
        shot("original-04-zh-diff")
        full.tap()
        scrollUpTo(reject, maxSwipes: 5)
        reject.tap()
        must(app.buttons["handoffSkip"], 6)
        XCTAssertEqual(app.buttons["handoffSkip"].label, "跳过原因")
        XCTAssertFalse(app.buttons["handoffSubmit"].isEnabled)
        shot("original-05-zh-reasons")
        app.buttons["取消"].tap()
        must(app.buttons["todoLanguageToggle"], 6)
        app.buttons["todoLanguageToggle"].tap()
        must(app.staticTexts["Session handoff"], 6)
        XCTAssertEqual(handoff.label, "Approve and hand off")
        XCTAssertEqual(profile.label, "Approve and write")
        must(app.staticTexts["Proposed by the cat"], 6)
        shot("original-06-en-cards")

        let before = mock.lastSeq()
        reject.tap()
        let other = app.buttons["handoffReason-other"]
        must(other, 8)
        other.tap()
        let submit = app.buttons["handoffSubmit"]
        XCTAssertFalse(submit.isEnabled, "Other needs a detail")
        let field = element("handoffFeedbackDetail")
        must(field, 5)
        field.tap()
        field.typeText("Keep the current checkpoint.")
        waitUntilEnabled(submit, timeout: 4, message: "Valid detail enables submit")
        if !submit.isHittable { app.swipeUp() }
        shot("original-07-en-reasons")
        submit.tap()
        // The POST and the first confirmation both fail. Only an explicit retry may write again.
        let reread = app.buttons["handoffReread"]
        must(reread, 12)
        XCTAssertFalse(submit.isEnabled)
        XCTAssertFalse(app.buttons["handoffSkip"].isEnabled)
        XCTAssertTrue(other.isSelected)
        XCTAssertEqual(field.value as? String, "Keep the current checkpoint.")
        let beforeRead = mock.lastSeq()
        if !reread.isHittable { app.swipeUp() }
        reread.tap()
        waitUntilEnabled(submit, timeout: 12, message: "A not_done result reopens this revision")
        let recovery = mock.requests(since: beforeRead)
        XCTAssertTrue(recovery.contains { $0.method == "GET" && $0.path.hasPrefix("/v1/todo/items/") })
        XCTAssertFalse(recovery.contains { $0.method == "POST" && $0.path.hasPrefix("/v1/session-handoff/") })
        XCTAssertTrue(other.isSelected)
        XCTAssertEqual(field.value as? String, "Keep the current checkpoint.")
        if !submit.isHittable { app.swipeUp() }
        submit.tap()
        must(app.staticTexts["Declined · the current session continues"], 12)
        scrollTo(profile, maxSwipes: 6)
        profile.tap()
        must(app.staticTexts["Approved · written to your profile"], 12)
        shot("original-08-en-receipts")
        let writes = mock.requests(since: before).filter {
            $0.method == "POST" && ($0.path.hasPrefix("/v1/session-handoff/") || $0.path.hasPrefix("/v1/profile-updates/"))
        }
        let rejectPath = "/v1/session-handoff/example-f225/reject"
        XCTAssertEqual(writes.map(\.path), [rejectPath, rejectPath, "/v1/profile-updates/example-f231/approve"])
        for write in writes.prefix(2) {
            let feedback = try XCTUnwrap(write.body?["feedback"] as? [String: String])
            XCTAssertEqual(feedback, ["reasonCode": "other", "detail": "Keep the current checkpoint."])
        }
        XCTAssertTrue(writes.last?.body?.isEmpty == true)
        app.buttons["todoCloseButton"].tap()
        must(app.buttons["tabWorks"], 8)
        app.buttons["tabWorks"].tap()
        must(app.buttons["worksFilter-recent"], 8)
        XCTAssertEqual(app.buttons["worksFilter-recent"].label, "All")
        XCTAssertEqual(app.buttons["worksFilter-placed"].label, "Show on Home")
        XCTAssertEqual(app.buttons["worksFilter-html"].label, "Pages")
        checkVideoMetadata("Videos · Version 1")
        app.buttons["worksSearchButton"].tap()
        let search = element("worksSearchField")
        must(search, 5)
        search.tap()
        search.typeText("example-no-such-work")
        must(app.staticTexts["No works match these filters"], 8)
        shot("original-09-en-works-empty")
        // The heading announces the scope as its value. A subtitle would expose it as a label.
        let scope = "All conversations"
        let workTexts = element("worksTab").descendants(matching: .staticText)
        let heading = workTexts.matching(NSPredicate(format: "value == %@", scope)).firstMatch
        must(heading, 5)
        XCTAssertEqual(heading.label, "Works")
        XCTAssertFalse(workTexts.matching(NSPredicate(format: "label == %@", scope)).firstMatch.exists,
                       "The collection scope must not appear as an empty-state subtitle")
    }

    func testConversationCopyAndNativeSelection() throws {
        let env = ProcessInfo.processInfo.environment
        guard let link = env["CATCAFE_PAIR_LINK"], !link.isEmpty else {
            throw XCTSkip("Set TEST_RUNNER_CATCAFE_PAIR_LINK to a running DevMock.")
        }
        continueAfterFailure = false
        screenshotDir = env["CATCAFE_SCREENSHOT_DIR"]
        mock = try XCTUnwrap(MockGateway(link: link))
        app = XCUIApplication()
        for language in ["zh", "en"] {
            let zh = language == "zh"
            app.launchEnvironment["CATCAFE_UI_LANGUAGE"] = language
            app.launch()
            if element("pairLinkField").waitForExistence(timeout: 5) { pair(with: link) }
            let conversation = element("star-thread_demo_main")
            must(conversation, 20)
            conversation.tap()
            let group = app.buttons["originalToggle"]
            must(group, 10)
            XCTAssertEqual(group.label, zh ? "群聊" : "Group chat")
            let collapsed = app.buttons["processBrief-msg_demo_0203"]
            let expanded = app.buttons["processDetail-msg_demo_0203"]
            must(collapsed, 10)
            XCTAssertEqual(collapsed.label, zh ? "收起" : "Collapsed")
            XCTAssertEqual(expanded.label, zh ? "展开" : "Expanded")
            must(app.staticTexts[zh ? "4 次工具调用 · 42 秒" : "4 tool calls · 42s"], 8)
            shot("conversation-\(language)-activity")
            group.tap()
            XCTAssertEqual(group.label, zh ? "执行记录" : "Activity")
            let text = app.textViews.matching(NSPredicate(format: "value CONTAINS %@", "目标是单卡")).firstMatch
            must(text, 8)
            text.doubleTap()
            let quoteTitle = zh ? "引用回复" : "Reply"
            let quote = app.menuItems[quoteTitle]
            if !quote.waitForExistence(timeout: 4) { text.press(forDuration: 1) }
            let button = quote.exists ? quote : app.buttons[quoteTitle]
            must(button, 6)
            shot("conversation-\(language)-quote")
            let seq = mock.lastSeq()
            button.tap()
            must(element("composerQuoteBar"), 6)
            XCTAssertEqual(app.buttons["composerSend"].label, zh ? "发送消息" : "Send message")
            XCTAssertFalse(mock.requests(since: seq).contains { $0.method == "POST" && $0.path.hasSuffix("/messages") })
            app.buttons["clearQuoteButton"].tap()
            app.terminate()
        }
    }

    // MARK: - Helpers

    private func checkVideoMetadata(_ expected: String) {
        let video = element("workRow-work:" + String(repeating: "cc33", count: 16))
        must(video, 8)
        video.tap()
        must(app.staticTexts["workViewerMetadata"], 8)
        XCTAssertEqual(app.staticTexts["workViewerMetadata"].label, expected)
        app.buttons["workViewerClose"].tap()
        must(element("worksTab"), 8)
    }

    private func scrollHandledTo(_ target: XCUIElement, maxSwipes: Int) {
        let scroll = app.scrollViews["todoHandledScroll"]
        let container = scroll.exists ? scroll : app.scrollViews.firstMatch
        for _ in 0..<maxSwipes {
            if target.exists && target.isHittable { return }
            container.swipeUp()
        }
    }

    private func scrollTo(_ target: XCUIElement, maxSwipes: Int) {
        let scroll = app.scrollViews["todoNeedsMeScroll"]
        let container = scroll.exists ? scroll : app.scrollViews.firstMatch
        for _ in 0..<maxSwipes {
            if target.exists && target.isHittable { return }
            container.swipeUp()
        }
    }

    private func scrollUpTo(_ target: XCUIElement, maxSwipes: Int) {
        let scroll = app.scrollViews["todoNeedsMeScroll"]
        let container = scroll.exists ? scroll : app.scrollViews.firstMatch
        for _ in 0..<maxSwipes {
            if target.exists && target.isHittable { return }
            container.swipeDown()
        }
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
        app.descendants(matching: .any).matching(identifier: id).firstMatch
    }

    private func must(_ el: XCUIElement, _ timeout: TimeInterval, tag: String = "", file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(el.waitForExistence(timeout: timeout), "Expected element \(tag.isEmpty ? el.description : tag) to appear within \(timeout)s", file: file, line: line)
    }

    private func waitUntilEnabled(_ el: XCUIElement, timeout: TimeInterval, message: String, file: StaticString = #filePath, line: UInt = #line) {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if el.exists && el.isEnabled { return }
            usleep(150_000)
        }
        XCTAssertTrue(el.isEnabled, message, file: file, line: line)
    }

    private func waitUntilDisabled(_ el: XCUIElement, timeout: TimeInterval) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if el.exists && !el.isEnabled { return true }
            usleep(100_000)
        }
        return el.exists && !el.isEnabled
    }

    private func waitForTodoRefresh(since seq: Int, timeout: TimeInterval, file: StaticString = #filePath, line: UInt = #line) {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if mock.requests(since: seq).contains(where: { $0.method == "GET" && $0.path.hasPrefix("/v1/todo") && !$0.path.hasPrefix("/v1/todo/items") && !$0.path.hasPrefix("/v1/todo/history") }) {
                usleep(350_000)
                return
            }
            usleep(150_000)
        }
        XCTFail("Expected GET /v1/todo refresh after tapping Refresh", file: file, line: line)
    }

    private func shot(_ name: String) {
        guard let dir = screenshotDir, !dir.isEmpty else { return }
        let img = XCUIScreen.main.screenshot().pngRepresentation
        let url = URL(fileURLWithPath: dir).appendingPathComponent("\(name).png")
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        try? img.write(to: url)
    }
}
