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

        let desk = try XCTUnwrap(home.frontDesk)
        XCTAssertEqual(desk.conversationId, "thread_demo_front_desk")
        XCTAssertEqual(desk.displayName, "猫猫球")
        XCTAssertEqual(desk.dutyCat?.id, "codex61-sol")
        XCTAssertEqual(home.composeTarget?.conversationId, desk.conversationId)
        XCTAssertEqual(home.composeTarget?.label, "跟猫猫球说")

        XCTAssertEqual(home.needsYou.map(\.kind), ["mention", "decision"])
        XCTAssertNil(home.needsYou[0].choices)
        XCTAssertEqual(home.needsYou[1].choices?.map(\.label), ["收", "先不收"])
        XCTAssertEqual(home.needsYou[1].messageId, "msg_demo_0107")

        XCTAssertLessThanOrEqual(home.talking.count, 5)
        guard case .conversation(let first) = home.talking.first else { return XCTFail("first slot should be a conversation") }
        XCTAssertEqual(first.id, "thread_demo_main")
        XCTAssertEqual(first.cat?.nameWithModel, "宪宪 · Opus 5.5")
        XCTAssertEqual(first.status.kind, .replied)
        XCTAssertNil(first.status.stoppableRun)

        guard case .group(let group) = home.talking[1] else { return XCTFail("second slot should be a group") }
        XCTAssertEqual(group.id, "group:demo_inference")
        XCTAssertEqual(group.conversationCount, 4)
        XCTAssertEqual(group.latest.status.stoppableRun?.executionId, "exec_demo_1")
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

    func testStatusEventUpdatesConversationAndGroupSlots() throws {
        var home = try decoder.decode(HomeResponse.self, from: Fixtures.data("home.json"))
        let thinking = ConversationStatus(kind: .thinking, text: "在想…", at: 1, executionId: "e", invocationId: "i")
        home.apply(status: thinking, to: "thread_demo_main")
        home.apply(status: thinking, to: "thread_demo_team_a")
        guard case .conversation(let first) = home.talking[0], case .group(let group) = home.talking[1] else {
            return XCTFail("unexpected slot order")
        }
        XCTAssertEqual(first.status, thinking)
        XCTAssertEqual(group.latest.status, thinking)
    }

    func testFrontDeskConversationDecodesWithCardsAndQuote() throws {
        let detail = try decoder.decode(ConversationDetail.self, from: Fixtures.data("conversation.json"))
        XCTAssertEqual(detail.conversation.id, "thread_demo_front_desk")
        XCTAssertTrue(detail.conversation.pinned)
        XCTAssertEqual(detail.children, ChildrenSummary(total: 0, running: 0))
        XCTAssertTrue(detail.hasMore)
        XCTAssertEqual(detail.messages.map(\.author.kind), [.cat, .user, .cat])
        XCTAssertLessThan(detail.messages[0].at, detail.messages[2].at, "newest last")
        XCTAssertEqual(detail.messages[1].clientId, "6F1C2B9E-2D4A-4C1B-9E0A-1B2C3D4E5F60")
        XCTAssertEqual(detail.messages[2].quote?.sourceMessageId, "msg_demo_0202")

        guard case .card(let away) = detail.messages[0].blocks.first else { return XCTFail("first message carries a card") }
        XCTAssertEqual(away.title, "你不在时")
        XCTAssertEqual(away.tone, "info")
        XCTAssertEqual(away.fields?.first, MessageBlock.Field(label: "等你", value: "1 件"))
        XCTAssertEqual(away.links?.first.flatMap(InAppLink.init), .conversation(id: "thread_demo_launch_check", messageId: "msg_demo_0042"))
        XCTAssertNil(away.actions)

        // The card body's Markdown links are in-app links.
        let bodyLinks = (away.body ?? "").matches(of: /\]\(([^)]+)\)/).compactMap { URL(string: String($0.output.1)) }.compactMap(InAppLink.init)
        XCTAssertEqual(bodyLinks, [.conversation(id: "thread_demo_main", messageId: "msg_demo_0150"), .group(id: "group:demo_inference")])

        guard case .card(let progress) = detail.messages[2].blocks.first else { return XCTFail("third message carries a card") }
        XCTAssertEqual(progress.fields?.map(\.label), ["目标", "现在"])
        XCTAssertEqual(progress.links?.compactMap(InAppLink.init), [.conversation(id: "thread_demo_team_a", messageId: nil), .group(id: "group:demo_inference")])
    }

    func testGroupDecodes() throws {
        let group = try decoder.decode(GroupDetail.self, from: Fixtures.data("group.json"))
        XCTAssertEqual(group.group.id, "group:demo_inference")
        XCTAssertEqual(group.group.conversationCount, 4)
        XCTAssertEqual(group.conversations.map(\.id), ["thread_demo_team_a", "thread_demo_team_b"])
        XCTAssertEqual(group.conversations[0].status.kind, .working)
        XCTAssertEqual(group.conversations[1].cat?.nameWithModel, "小星星 · GPT-6.2 Astra")
    }

    func testPairResponseDecodes() throws {
        let pair = try decoder.decode(PairResponse.self, from: Fixtures.data("pair.response.json"))
        XCTAssertEqual(pair.deviceId, "dev_7f3a9c2e")
        XCTAssertTrue(pair.deviceKey.hasPrefix("mgk_"))
        XCTAssertEqual(pair.ownerName, "Owner")
    }

    func testNullCatsUnknownKindsAndMissingFieldsStillDecode() throws {
        let home = """
        {"v":1,"serverTime":1,"needsYou":[],"composeTarget":null,
         "working":[{"id":"w","title":"w","parentId":null,"cat":null,"startedAt":1}],
         "talking":[{"kind":"board","id":"b1"},
                    {"id":"t1","title":"x","cat":null,"status":{"kind":"napping","text":"睡觉"}}]}
        """
        let decoded = try decoder.decode(HomeResponse.self, from: Data(home.utf8))
        XCTAssertNil(decoded.frontDesk)
        XCTAssertNil(decoded.composeTarget)
        XCTAssertNil(decoded.working[0].cat)
        XCTAssertEqual(decoded.talking.first, .unknown(kind: "board", id: "b1"))
        guard case .conversation(let c) = decoded.talking[1] else { return XCTFail("slot without kind is a conversation") }
        XCTAssertNil(c.cat)
        XCTAssertEqual(c.status.kind, .unknown("napping"))
        XCTAssertEqual(c.running, 0)

        let message = """
        {"id":"m","conversationId":"c","author":{"kind":"cat","catId":"x","name":"x"},"text":"hi","at":1,
         "blocks":[{"kind":"unsupported","title":"一张表"},{"kind":"chart"},{"kind":"card","title":"只有标题"}]}
        """
        let m = try decoder.decode(Message.self, from: Data(message.utf8))
        XCTAssertNil(m.quote)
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
}
