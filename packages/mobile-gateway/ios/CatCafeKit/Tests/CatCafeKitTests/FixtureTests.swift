import Foundation
import XCTest
@testable import CatCafeKit

/// `packages/mobile-gateway/protocol/fixtures/`, found from this file's path so
/// `swift test` and Xcode both read the same files the gateway tests read.
enum Fixtures {
    static let directory: URL = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent() // -> CatCafeKitTests/
        .deletingLastPathComponent() // -> Tests/
        .deletingLastPathComponent() // -> CatCafeKit/
        .deletingLastPathComponent() // -> ios/
        .deletingLastPathComponent() // -> mobile-gateway/
        .appendingPathComponent("protocol/fixtures", isDirectory: true)

    static func data(_ name: String) throws -> Data {
        try Data(contentsOf: directory.appendingPathComponent(name))
    }

    static func allFiles() throws -> [String] {
        try FileManager.default.contentsOfDirectory(atPath: directory.path).sorted()
    }
}

final class FixtureTests: XCTestCase {
    private let decoder = JSONDecoder()

    /// Every fixture must be covered here; a new fixture fails this until it is.
    func testEveryFixtureFileIsCovered() throws {
        let known: Set<String> = ["home.json", "conversation.json", "pair.response.json", "group.json", "events.sse"]
        let files = try Fixtures.allFiles().filter { !$0.hasPrefix(".") }
        XCTAssertFalse(files.isEmpty, "no fixtures found at \(Fixtures.directory.path)")
        for file in files {
            XCTAssertTrue(known.contains(file), "fixture \(file) has no decode test")
        }
    }

    /// Every JSON fixture decodes as the type its endpoint returns.
    func testEveryJSONFixtureDecodes() throws {
        XCTAssertNoThrow(try decoder.decode(HomeResponse.self, from: Fixtures.data("home.json")))
        XCTAssertNoThrow(try decoder.decode(ConversationDetail.self, from: Fixtures.data("conversation.json")))
        XCTAssertNoThrow(try decoder.decode(GroupDetail.self, from: Fixtures.data("group.json")))
        XCTAssertNoThrow(try decoder.decode(PairResponse.self, from: Fixtures.data("pair.response.json")))
    }

    func testFixturesAreFakeData() throws {
        // The repository is public: fixture ids are demo ids.
        for name in ["home.json", "conversation.json", "group.json"] {
            let text = String(decoding: try Fixtures.data(name), as: UTF8.self)
            let ids = text.matches(of: /"(thread_[A-Za-z0-9_]+)"/).map { String($0.output.1) }
            XCTAssertFalse(ids.isEmpty, name)
            XCTAssertTrue(ids.allSatisfy { $0.hasPrefix("thread_demo_") }, "\(name): \(ids.filter { !$0.hasPrefix("thread_demo_") })")
        }
    }

    func testHomeDecodes() throws {
        let home = try decoder.decode(HomeResponse.self, from: Fixtures.data("home.json"))
        XCTAssertEqual(home.v, 1)

        // Home is the host's ranking, in its order (the app does not re-sort).
        XCTAssertEqual(home.stars.map(\.rank), Array(1...14))
        XCTAssertEqual(home.rows.count, 13, "the first twelve plus a pinned star past them")
        XCTAssertEqual(home.more.map(\.id), ["thread_demo_shop"])
        let main = home.stars[0]
        XCTAssertEqual(main.name, "家里的大事")
        XCTAssertEqual(main.conversation.title, "「总」「指挥」家里的大事", "the screen keeps the title; rows use the name")
        XCTAssertEqual(main.conversation.presentation, .lead)
        XCTAssertTrue(main.homePinned)
        XCTAssertEqual(main.conversation.cat?.nameWithModel, "宪宪 · Opus 5.5")
        XCTAssertEqual(main.waiting?.count, 1)
        XCTAssertEqual(main.conversation.needsYou, 1)
        XCTAssertEqual(main.note?.text, "12 月 4 日 首页改版拆成三包，都已开工")
        XCTAssertEqual(main.why.first, .visits(days14: 11, days60: 30))
        XCTAssertEqual(main.kids.count, 6)
        XCTAssertTrue(main.kids[0].running)
        XCTAssertEqual(home.stars[1].conversation.status.stoppableRun?.executionId, "exec_demo_2")
        XCTAssertNil(home.stars[7].note, "no status line yet")
        let pinnedLate = home.stars[12]
        XCTAssertTrue(pinnedLate.homePinned && !pinnedLate.folded, "a pinned star never folds")
        XCTAssertEqual(home.composeTarget, ComposeTarget(conversationId: "thread_demo_main", name: "家里的大事"))
        XCTAssertEqual(home.allCount, 36)
        XCTAssertNotNil(home.starsAsOf)

        // The merged waiting card.
        XCTAssertEqual(home.waiting.map(\.kind), ["mention", "approval", "mention"])
        XCTAssertEqual(home.waitingCats, 3)
        XCTAssertEqual(home.waiting[0].conversationName, "上线前检查")
        XCTAssertEqual(home.waiting[0].cat?.name, "小狐狸")
        XCTAssertEqual(home.waiting(in: "thread_demo_main").map(\.id), ["wait_demo_rank"])

        // The corner list.
        XCTAssertLessThanOrEqual(home.talking.count, 5)
        guard case .conversation(let first) = home.talking.first else { return XCTFail("first slot should be a conversation") }
        XCTAssertEqual(first.id, "thread_demo_main")
        guard case .group(let group) = home.talking[1] else { return XCTFail("second slot should be a group") }
        XCTAssertEqual(group.id, "group:demo_inference")
        XCTAssertEqual(group.conversationCount, 4)
        XCTAssertEqual(group.latest.status.stoppableRun?.invocationId, "inv_demo_1")
        XCTAssertEqual(home.working.map(\.parentId), ["thread_demo_main", "group:demo_inference"])
        XCTAssertFalse(home.talking.contains { if case .unknown = $0 { true } else { false } })
    }

    func testHomeRoundTripsThroughCacheEncoding() throws {
        let home = try decoder.decode(HomeResponse.self, from: Fixtures.data("home.json"))
        XCTAssertEqual(home, try decoder.decode(HomeResponse.self, from: JSONEncoder().encode(home)))
        let detail = try decoder.decode(ConversationDetail.self, from: Fixtures.data("conversation.json"))
        XCTAssertEqual(detail, try decoder.decode(ConversationDetail.self, from: JSONEncoder().encode(detail)))
    }

    func testStatusEventUpdatesStarsAndSlots() throws {
        var home = try decoder.decode(HomeResponse.self, from: Fixtures.data("home.json"))
        let thinking = ConversationStatus(kind: .thinking, text: "在想…", at: 1, executionId: "e", invocationId: "i")
        home.apply(status: thinking, to: "thread_demo_main")
        home.apply(status: thinking, to: "thread_demo_team_a")
        home.apply(status: thinking, to: "thread_demo_lead_old")
        XCTAssertEqual(home.stars[0].conversation.status, thinking)
        XCTAssertEqual(home.stars[12].conversation.status, thinking)
        guard case .conversation(let first) = home.talking[0], case .group(let group) = home.talking[1] else {
            return XCTFail("unexpected slot order")
        }
        XCTAssertEqual(first.status, thinking)
        XCTAssertEqual(group.latest.status, thinking)
    }

    func testLeadConversationDecodesWithEarlierPartsCardsAndQuote() throws {
        let detail = try decoder.decode(ConversationDetail.self, from: Fixtures.data("conversation.json"))
        XCTAssertEqual(detail.conversation.id, "thread_demo_main")
        XCTAssertEqual(detail.conversation.presentation, .lead)
        XCTAssertEqual(detail.children, ChildrenSummary(total: 71, running: 6))
        XCTAssertTrue(detail.hasMore)
        XCTAssertEqual(detail.messages.map(\.author.kind), [.cat, .user, .cat])
        XCTAssertLessThan(detail.messages[0].at, detail.messages[2].at, "newest last")
        XCTAssertEqual(detail.messages[1].clientId, "6f1c2b9e-2d4a-4c1b-9e0a-1b2c3d4e5f60")
        XCTAssertEqual(detail.messages[1].earlier, [], "owner messages have no earlier parts")
        XCTAssertEqual(detail.messages[2].quote?.sourceMessageId, "msg_demo_0202")

        XCTAssertEqual(detail.messages[0].earlier.map(\.text), ["我先读一下这几条线的现状页。", "读完了，手机线和推理优化线都有新进展。"])
        XCTAssertEqual(detail.messages[0].text, "你不在的这 3 小时，家里有三件事：")
        XCTAssertEqual(detail.messages[2].earlier.count, 1)

        guard case .card(let away) = detail.messages[0].blocks.first else { return XCTFail("first message carries a card") }
        XCTAssertEqual(away.title, "你不在时")
        XCTAssertEqual(away.tone, "info")
        XCTAssertEqual(away.fields?.first, MessageBlock.Field(label: "等你", value: "1 件"))
        XCTAssertEqual(away.links?.first.flatMap(InAppLink.init), .conversation(id: "thread_demo_launch_check", messageId: "msg_demo_0042"))
        XCTAssertNil(away.actions)
        let bodyLinks = (away.body ?? "").matches(of: /\]\(([^)]+)\)/).compactMap { URL(string: String($0.output.1)) }.compactMap(InAppLink.init)
        XCTAssertEqual(bodyLinks, [.conversation(id: "thread_demo_main", messageId: "msg_demo_0150"), .group(id: "group:demo_inference")])

        guard case .card(let progress) = detail.messages[2].blocks.first else { return XCTFail("third message carries a card") }
        XCTAssertEqual(progress.fields?.map(\.label), ["目标", "现在"])
        XCTAssertEqual(progress.links?.compactMap(InAppLink.init), [.conversation(id: "thread_demo_team_a", messageId: nil), .group(id: "group:demo_inference")])
    }

    func testLeadConversationDecodesBubblesProcessAndDraft() throws {
        let detail = try decoder.decode(ConversationDetail.self, from: Fixtures.data("conversation.json"))
        XCTAssertEqual(detail.processView, .brief)
        XCTAssertEqual(detail.draft, Draft(text: "", revision: 0))

        let away = detail.messages[0]
        XCTAssertEqual(away.bubbles, ["你不在的这 3 小时，家里有三件事："])
        XCTAssertEqual(away.bubbles.joined(separator: "\n\n"), away.text, "joining the bubbles gives the text back")
        XCTAssertEqual(away.process, ProcessSummary(toolCalls: 6, durationMs: 95000,
                                                    brief: ["我先读一下这几条线的现状页。", "读完了，手机线和推理优化线都有新进展。"]))
        XCTAssertEqual(away.process?.headline, "6 次工具调用 · 1 分 35 秒")

        let owner = detail.messages[1]
        XCTAssertEqual(owner.bubbles, [], "owner messages have no bubbles")
        XCTAssertNil(owner.process)
        XCTAssertEqual(detail.messages[2].process?.toolCalls, 4)
        XCTAssertEqual(detail.messages[2].process?.headline, "4 次工具调用 · 42 秒")
    }

    func testOlderEventsWithoutLeadFieldsStillDecode() throws {
        let message = #"{"id":"m","conversationId":"c","author":{"kind":"cat","catId":"x","name":"x"},"text":"第一段\n\n第二段","at":1}"#
        let m = try decoder.decode(Message.self, from: Data(message.utf8))
        XCTAssertEqual(m.bubbles, [])
        XCTAssertNil(m.process)
        XCTAssertEqual(m.leadBubbles, ["第一段\n\n第二段"], "without bubbles the whole text is one bubble")
        let empty = Message(id: "e", conversationId: "c", author: Author(kind: .cat, catId: "x"), text: " ", at: 1)
        XCTAssertEqual(empty.leadBubbles, [], "a card-only reply has no bubble")

        let detail = """
        {"conversation":{"id":"thread_demo_x","title":"x","cat":null,"status":{"kind":"idle","text":""}},
         "children":{"total":0,"running":0},"hasMore":false,"messages":[]}
        """
        let decoded = try decoder.decode(ConversationDetail.self, from: Data(detail.utf8))
        XCTAssertEqual(decoded.processView, .brief, "a missing view is brief")
        XCTAssertEqual(decoded.draft, .empty)

        let odd = """
        {"conversation":{"id":"thread_demo_x","title":"x","cat":null,"status":{"kind":"idle","text":""}},
         "children":{"total":0,"running":0},"hasMore":false,"messages":[],
         "processView":"global","draft":{"text":"半句"}}
        """
        let oddDetail = try decoder.decode(ConversationDetail.self, from: Data(odd.utf8))
        XCTAssertEqual(oddDetail.processView, .brief, "a value this build does not know is brief")
        XCTAssertEqual(oddDetail.draft, Draft(text: "半句", revision: 0))

        let process = try decoder.decode(ProcessSummary.self, from: Data(#"{"toolCalls":3,"durationMs":null}"#.utf8))
        XCTAssertEqual(process.brief, [])
        XCTAssertEqual(process.headline, "3 次工具调用", "no duration when it is unknown")
        XCTAssertEqual(ProcessSummary(toolCalls: 0, durationMs: 12_000, brief: ["先想一想"]).headline, "过程记录 · 12 秒",
                       "earlier parts without tool calls")
        XCTAssertEqual(ProcessSummary(toolCalls: 0, brief: ["先想一想"]).headline, "过程记录")
        let steps = try decoder.decode(ProcessDetail.self, from: Data(#"{"messageId":"m","steps":[{"tool":"画图","summary":"","status":"queued"}]}"#.utf8))
        XCTAssertEqual(steps.more, 0)
        XCTAssertEqual(steps.steps[0].status, .unknown("queued"))
    }

    func testProcessDurationsAndChoiceSentences() {
        XCTAssertEqual(ProcessSummary.durationText(ms: 400), "1 秒")
        XCTAssertEqual(ProcessSummary.durationText(ms: 42_000), "42 秒")
        XCTAssertEqual(ProcessSummary.durationText(ms: 100_000), "1 分 40 秒")
        XCTAssertEqual(ProcessSummary.durationText(ms: 120_000), "2 分")
        XCTAssertEqual(ProcessSummary.durationText(ms: 3_900_000), "1 小时 5 分")
        XCTAssertEqual(ProcessSummary.durationText(ms: 7_200_000), "2 小时")

        let card = MessageBlock.Card(title: "下一步", body: nil, tone: nil, fields: nil, links: nil,
                                     actions: [MessageBlock.Action(label: "等 A 队的结论")])
        XCTAssertEqual(card.draftSentence(for: card.actions![0]), "下一步：选「等 A 队的结论」")
    }

    func testGroupDecodes() throws {
        let group = try decoder.decode(GroupDetail.self, from: Fixtures.data("group.json"))
        XCTAssertEqual(group.group.id, "group:demo_inference")
        XCTAssertEqual(group.group.conversationCount, 4)
        XCTAssertEqual(group.conversations.map(\.id), ["thread_demo_team_a", "thread_demo_team_b"])
        XCTAssertEqual(group.conversations[0].status.kind, .working)
        XCTAssertEqual(group.conversations[1].cat?.nameWithModel, "小星星 · GPT-6.2 Astra")
        XCTAssertTrue(group.conversations.allSatisfy { $0.presentation == .plain })
    }

    func testPairResponseDecodes() throws {
        let pair = try decoder.decode(PairResponse.self, from: Fixtures.data("pair.response.json"))
        XCTAssertEqual(pair.deviceId, "dev_7f3a9c2e")
        XCTAssertTrue(pair.deviceKey.hasPrefix("mgk_"))
        XCTAssertEqual(pair.ownerName, "Owner")
    }

    func testNullCatsUnknownKindsAndMissingFieldsStillDecode() throws {
        let home = """
        {"v":1,"serverTime":1,"composeTarget":null,
         "working":[{"id":"w","title":"w","parentId":null,"cat":null,"startedAt":1}],
         "talking":[{"kind":"board","id":"b1"},
                    {"id":"t1","title":"x","cat":null,"status":{"kind":"napping","text":"睡觉"}}]}
        """
        let decoded = try decoder.decode(HomeResponse.self, from: Data(home.utf8))
        XCTAssertEqual(decoded.stars, [], "a home from a gateway without stars decodes with none")
        XCTAssertNil(decoded.starsAsOf)
        XCTAssertEqual(decoded.waiting, [])
        XCTAssertNil(decoded.composeTarget)
        XCTAssertNil(decoded.working[0].cat)
        XCTAssertEqual(decoded.talking.first, .unknown(kind: "board", id: "b1"))
        guard case .conversation(let c) = decoded.talking[1] else { return XCTFail("slot without kind is a conversation") }
        XCTAssertNil(c.cat)
        XCTAssertEqual(c.status.kind, .unknown("napping"))
        XCTAssertEqual(c.running, 0)
        XCTAssertEqual(c.presentation, .plain, "missing or unknown presentation is plain")
        let odd = try decoder.decode(Conversation.self, from: Data(#"{"id":"x","title":"x","cat":null,"status":{"kind":"idle","text":""},"presentation":"cinema"}"#.utf8))
        XCTAssertEqual(odd.presentation, .plain)

        let message = """
        {"id":"m","conversationId":"c","author":{"kind":"cat","catId":"x","name":"x"},"text":"hi","at":1,
         "blocks":[{"kind":"unsupported","title":"一张表"},{"kind":"chart"},{"kind":"card","title":"只有标题"}]}
        """
        let m = try decoder.decode(Message.self, from: Data(message.utf8))
        XCTAssertNil(m.quote)
        XCTAssertEqual(m.earlier, [])
        XCTAssertEqual(m.blocks.count, 3)
        XCTAssertEqual(m.blocks[0], .unsupported(title: "一张表"))
        XCTAssertEqual(m.blocks[1], .unsupported(title: nil))
        guard case .card(let card) = m.blocks[2] else { return XCTFail("card") }
        XCTAssertNil(card.body)
        XCTAssertNil(card.fields)
    }

    func testChildrenListDecodes() throws {
        let json = #"{"conversationId":"thread_demo_main","total":2,"running":1,"conversations":[]}"#
        let list = try decoder.decode(ConversationList.self, from: Data(json.utf8))
        XCTAssertEqual(list.total, 2)
        XCTAssertEqual(list.running, 1)
        XCTAssertNil(list.nextCursor)
    }

    func testFocusRequestSendsExplicitNull() throws {
        let data = try JSONEncoder().encode(FocusRequest(conversationId: nil))
        XCTAssertEqual(String(decoding: data, as: UTF8.self), #"{"conversationId":null}"#)
    }

    func testNotNowTakesWaitingOutAtOnce() throws {
        var home = try decoder.decode(HomeResponse.self, from: Fixtures.data("home.json"))
        home.removeWaiting(["wait_demo_rank"])
        XCTAssertEqual(home.waiting.map(\.id), ["wait_demo_launch", "wait_demo_ledger"])
        XCTAssertNil(home.stars[0].waiting)
        XCTAssertEqual(home.stars[0].conversation.needsYou, 0)
        XCTAssertFalse(home.stars[0].why.contains(.waiting))
        XCTAssertEqual(home.stars[2].waiting?.count, 1, "other conversations keep theirs")
        XCTAssertTrue(home.stars[0].kids.first { $0.id == "thread_demo_kid_api" }!.waiting,
                      "a moon the host marks waiting keeps its ring when someone else's item is put off")
    }

    func testPinningAStarPastTheFirstTwelveUnfoldsIt() throws {
        var home = try decoder.decode(HomeResponse.self, from: Fixtures.data("home.json"))
        home.setHomePinned(true, for: "thread_demo_shop")
        XCTAssertEqual(home.more, [])
        home.setHomePinned(false, for: "thread_demo_shop")
        home.setHomePinned(false, for: "thread_demo_lead_old")
        XCTAssertEqual(home.more.map(\.id), ["thread_demo_lead_old", "thread_demo_shop"])
        home.setHomePinned(false, for: "thread_demo_main")
        XCTAssertFalse(home.stars[0].folded, "rank 1 stays a row unpinned")
    }

    func testUnknownReasonKindsDecode() throws {
        let json = #"[{"kind":"visits","days14":1,"days60":2},{"kind":"moon-phase","x":1},{"kind":"rhythm","everyDays":7,"due":true}]"#
        let reasons = try decoder.decode([HomeReason].self, from: Data(json.utf8))
        XCTAssertEqual(reasons, [.visits(days14: 1, days60: 2), .other("moon-phase"), .rhythm(everyDays: 7, due: true)])
    }

    func testFailedNotNowPutsTheItemsBackWithoutUndoingNewerState() throws {
        let before = try decoder.decode(HomeResponse.self, from: Fixtures.data("home.json"))
        var home = before
        let gone = home.waiting.filter { $0.conversationId == "thread_demo_main" || $0.conversationId == "thread_demo_learning" }
        home.removeWaiting(Set(gone.map(\.id)))
        // Meanwhile a status event landed: it must survive putting the items back.
        let thinking = ConversationStatus(kind: .thinking, text: "在想…", at: 2, executionId: "e", invocationId: "i")
        home.apply(status: thinking, to: "thread_demo_main")
        home.reinstateWaiting(gone, from: before)
        XCTAssertEqual(home.waiting.map(\.id), before.waiting.map(\.id), "back in the host's order")
        XCTAssertEqual(home.stars[0].waiting, before.stars[0].waiting)
        XCTAssertEqual(home.stars[0].conversation.needsYou, before.stars[0].conversation.needsYou)
        XCTAssertEqual(home.stars[0].why, before.stars[0].why)
        XCTAssertEqual(home.stars[2].waiting, before.stars[2].waiting)
        XCTAssertEqual(home.stars[0].conversation.status, thinking, "newer state is kept")
    }

    /// Two Not nows at once: B goes through, A fails and comes back. Counts follow the items that are
    /// actually on home, not a snapshot taken before either of them.
    func testInterleavedNotNowInOneConversationKeepsTheOtherResult() throws {
        var start = try decoder.decode(HomeResponse.self, from: Fixtures.data("home.json"))
        var second = start.waiting.first { $0.id == "wait_demo_rank" }!
        second.id = "wait_demo_rank_2"
        second.at -= 60_000
        start.waiting.append(second)
        start.stars[0].waiting = .init(count: 2, oldestAt: second.at)
        start.stars[0].conversation.needsYou = 2
        let a = start.waiting.first { $0.id == "wait_demo_rank" }!
        var home = start
        home.removeWaiting([a.id])           // A sent
        home.removeWaiting([second.id])      // B sent, and the host takes it
        home.reinstateWaiting([a], from: start) // A failed
        XCTAssertEqual(home.waiting(in: "thread_demo_main").map(\.id), ["wait_demo_rank"])
        XCTAssertEqual(home.stars[0].waiting, .init(count: 1, oldestAt: a.at))
        XCTAssertEqual(home.stars[0].conversation.needsYou, 1)
        XCTAssertTrue(home.stars[0].why.contains(.waiting))
        home.removeWaiting([a.id])
        XCTAssertNil(home.stars[0].waiting, "no waiting mark left behind")
        XCTAssertEqual(home.stars[0].conversation.needsYou, 0)
        XCTAssertFalse(home.stars[0].why.contains(.waiting))
    }

    func testInterleavedNotNowAcrossConversationsKeepsTheOtherResult() throws {
        let start = try decoder.decode(HomeResponse.self, from: Fixtures.data("home.json"))
        let a = start.waiting.first { $0.id == "wait_demo_rank" }!     // thread_demo_main
        let b = start.waiting.first { $0.id == "wait_demo_ledger" }!   // thread_demo_learning
        var home = start
        home.removeWaiting([a.id])
        home.removeWaiting([b.id])
        home.reinstateWaiting([a], from: start)
        XCTAssertEqual(home.waiting.map(\.id), ["wait_demo_launch", "wait_demo_rank"])
        XCTAssertEqual(home.stars[0].waiting?.count, 1)
        XCTAssertNil(home.stars[2].waiting, "B went through: its conversation stays clear")
        XCTAssertEqual(home.stars[2].conversation.needsYou, 0)
        XCTAssertFalse(home.stars[2].why.contains(.waiting))
    }

    func testStatusKeyNamesTheGatewaysOwnPhrase() throws {
        let json = #"[{"kind":"working","text":"在跑命令","key":"tool.runCommand"},{"kind":"working","text":"在核对 A 队的数"},{"kind":"working","text":"在交给示例猫","key":"handoff","arg":"示例猫"}]"#
        let statuses = try decoder.decode([ConversationStatus].self, from: Data(json.utf8))
        XCTAssertEqual(statuses[0].key, "tool.runCommand")
        XCTAssertNil(statuses[1].key, "the cat's own words carry no key")
        XCTAssertEqual(statuses[1].text, "在核对 A 队的数")
        XCTAssertEqual([statuses[2].key, statuses[2].arg], ["handoff", "示例猫"])
    }
}
