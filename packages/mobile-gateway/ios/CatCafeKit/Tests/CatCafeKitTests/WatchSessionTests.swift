import Foundation
import os
import XCTest
@testable import CatCafeKit

/// The watch's state when its key or gateway changes under requests still on their way, and when he moves
/// between screens faster than the gateway answers. Each case is one the review of the watch app found by
/// hand; the gateway here answers as the test says and can hold any call. Made-up ids (public repository).
@MainActor
final class WatchSessionTests: XCTestCase {
    private let macA = String(repeating: "aa", count: 32)
    private let macB = String(repeating: "bb", count: 32)
    private let room = "default"
    private var suite = ""
    private var defaults: UserDefaults!
    private var keys: MemoryKeys!
    private var link: PhoneLink!
    private var made: [FakeGateway] = []
    /// How the next gateway made for a key behaves, by that key.
    private var plans: [String: FakeGateway.Plan] = [:]
    private var haptics: [WatchHaptic] = []

    override func setUp() async throws {
        suite = "WatchSessionTests.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suite)
        keys = MemoryKeys()
        link = PhoneLink()
        made = []
        plans = [:]
        haptics = []
    }

    override func tearDown() async throws {
        defaults.removePersistentDomain(forName: suite)
    }

    private func session() -> WatchSession {
        WatchSession(keys: keys, keyLink: link, defaults: defaults, gateway: { [unowned self] gateway, key in
            let fake = FakeGateway(source: gateway.endpoint.fingerprint, key: key, plan: plans[key] ?? .init())
            made.append(fake)
            return fake
        }, haptic: { [unowned self] tap in
            haptics.append(tap)
        })
    }

    private func hand(_ session: WatchSession, mac: String, device: String) {
        let endpoint = GatewayEndpoint(host: "mac.local", ip: "192.0.2.10", port: 8743, fingerprint: mac)
        link.onHandoff?(WatchHandoff(gateway: PairedGateway(endpoint: endpoint, deviceId: device, ownerName: "Demo", pairedAt: 0),
                                     deviceKey: "key-\(device)"))
    }

    private func until(_ what: String, _ condition: () async -> Bool) async {
        for _ in 0..<500 {
            if await condition() { return }
            try? await Task.sleep(nanoseconds: 2_000_000)
        }
        XCTFail("never happened: \(what)")
    }

    /// Lets every task already scheduled on the main actor run.
    private func settle() async {
        for _ in 0..<20 { await Task.yield() }
        try? await Task.sleep(nanoseconds: 20_000_000)
    }

    /// The protocol's sample home: run 3, version 42, three waiting.
    private func sampleHome() throws -> HomeResponse {
        try JSONDecoder().decode(HomeResponse.self, from: Fixtures.data("home.json"))
    }

    private func catWords(_ id: String, at: EpochMs) -> Message {
        Message(id: id, conversationId: room, author: Author(kind: .cat, catId: "cat_demo"), text: id, at: at)
    }

    private func working(_ text: String, at: EpochMs) -> ConversationStatus {
        ConversationStatus(kind: .working, text: text, at: at)
    }

    // MARK: Connections

    func testALate401OnAnOldKeyLeavesTheNewKeyAlone() async throws {
        let held = Gate()
        plans["key-watch1"] = .init(posts: [.held(held, then: .refused)])
        let watch = session()
        hand(watch, mac: macA, device: "watch1")
        watch.path = [room]
        watch.send("hi", to: room)
        await until("the send reached the old key's gateway") { await made[0].posted.count == 1 }

        hand(watch, mac: macA, device: "watch2") // the phone paired the watch again: the old key is void now
        await held.open()
        await until("the old send got its 401") { await made[0].answered == 1 }
        await settle()

        XCTAssertFalse(watch.keyRefused, "an old key's 401 is not the new key's")
        XCTAssertEqual(watch.link, .online)
        XCTAssertEqual(watch.sent[room]?.state, .unconfirmed, "the line came back with the new key, to be finished there")
        XCTAssertEqual(watch.path, [room])
    }

    func testASendQueuedBeforeANewKeySendsNothing() async throws {
        plans["key-watch1"] = .init(posts: [.refused])
        let watch = session()
        hand(watch, mac: macA, device: "watch1")
        watch.send("hi", to: room)
        hand(watch, mac: macA, device: "watch2") // before the send's task ran
        await settle()

        let previewed = await made[0].previewed
        let posted = await made[0].posted
        XCTAssertEqual(previewed.count + posted.count, 0, "asked on a key that is no longer current: nothing goes")
        XCTAssertFalse(watch.keyRefused)
        XCTAssertEqual(watch.sent[room]?.state, .unconfirmed)
        XCTAssertEqual(watch.sent[room]?.text, "hi")
    }

    func testALateHomeFromAnotherGatewayDoesNotShow() async throws {
        let held = Gate()
        plans["key-watch1"] = .init(homeTime: 1, homeHeld: held)
        plans["key-watch2"] = .init(homeTime: 2)
        let watch = session()
        hand(watch, mac: macA, device: "watch1")
        await until("Mac A was asked for home") { await made[0].homeReads == 1 }
        hand(watch, mac: macB, device: "watch2")
        await until("Mac B's home") { watch.home?.serverTime == 2 }

        await held.open()
        await until("Mac A answered") { await made[0].answered == 1 }
        await settle()
        XCTAssertEqual(watch.home?.serverTime, 2)
    }

    func testAnotherGatewayLeavesTheConversationOnScreenAndTheSameOneKeepsIt() async throws {
        let watch = session()
        hand(watch, mac: macA, device: "watch1")
        watch.path = [room]
        watch.open(room)
        await until("Mac A focused") { await made[0].focused.contains(room) }

        hand(watch, mac: macA, device: "watch2")
        XCTAssertEqual(watch.path, [room], "a new key for the same Mac keeps the screen")
        await until("the new key focused it") { await made[1].focused.contains(room) }

        hand(watch, mac: macB, device: "watch3")
        XCTAssertEqual(watch.path, [], "Mac B's lobby is another conversation")
        await settle()
        let onB = await made[2].focused
        XCTAssertFalse(onB.contains(room), "nothing of Mac A's screen is focused on Mac B")
    }

    // MARK: Focus

    func testTheGatewayEndsFocusedOnTheLatestScreenAndItIsReadAgain() async throws {
        let first = Gate()
        plans["key-watch1"] = .init(focusHeld: ["thread_demo_a": first])
        let watch = session()
        hand(watch, mac: macA, device: "watch1")
        await until("the start told it nothing is open") { await made[0].focused == [nil] }

        watch.open("thread_demo_a")
        await until("A's focus is on its way") { await made[0].focused.count == 2 }
        watch.close("thread_demo_a")
        watch.open("thread_demo_b")
        await settle()
        let whileHeld = await made[0].focused
        XCTAssertEqual(whileHeld, [nil, "thread_demo_a"], "one at a time: B waits for A's answer")

        await first.open()
        await until("B focused") { await made[0].focused.last == "thread_demo_b" }
        await until("B read again after its focus") { await made[0].read.contains("thread_demo_b") }
        await settle()
        let told = await made[0].focused
        XCTAssertEqual(told, [nil, "thread_demo_a", "thread_demo_b"], "the latest screen is what the gateway has last")
    }

    func testAFailedFocusStillEndsOnTheLatestScreen() async throws {
        let first = Gate()
        plans["key-watch1"] = .init(focusHeld: ["thread_demo_a": first], focusFails: ["thread_demo_a": [.unreachable]])
        let watch = session()
        watch.focusPauses = [30] // longer than this test: only asking for B at once gets it focused
        hand(watch, mac: macA, device: "watch1")
        await until("the start told it nothing is open") { await made[0].focused == [nil] }

        watch.open("thread_demo_a")
        await until("A's focus is on its way") { await made[0].focused.count == 2 }
        watch.close("thread_demo_a")
        watch.open("thread_demo_b")
        await first.open() // A's request fails; the event stream stays open, so nothing else tells it again
        await until("B focused") { await made[0].focused.last == "thread_demo_b" }
        await until("B read after its focus") { await made[0].read.contains("thread_demo_b") }
    }

    func testAFocusTheGatewayDidNotAnswerIsAskedAgainAfterAPause() async throws {
        plans["key-watch1"] = .init(focusFails: ["thread_demo_b": [.unreachable, .unreachable]])
        let watch = session()
        watch.focusPauses = [0.3]
        hand(watch, mac: macA, device: "watch1")
        await until("the start told it nothing is open") { await made[0].focused == [nil] }

        watch.open("thread_demo_b")
        await until("B's focus failed") { await made[0].focusFailed == 1 }
        await settle()
        let atOnce = await made[0].focused
        XCTAssertEqual(atOnce, [nil, "thread_demo_b"], "the screen did not change: not asked again at once")
        await until("B focused after two pauses") { await made[0].focused.count == 4 }
        await until("B read after its focus") { await made[0].read.contains("thread_demo_b") }
    }

    func testAFocusTheGatewayRefusesIsNotAskedAgainUntilTheScreenChanges() async throws {
        plans["key-watch1"] = .init(focusFails: ["thread_demo_b": [.badRequest]])
        let watch = session()
        watch.focusPauses = [0.05]
        hand(watch, mac: macA, device: "watch1")
        await until("the start told it nothing is open") { await made[0].focused == [nil] }

        watch.open("thread_demo_b")
        await until("B's focus refused") { await made[0].focusFailed == 1 }
        try? await Task.sleep(nanoseconds: 300_000_000)
        let later = await made[0].focused
        XCTAssertEqual(later, [nil, "thread_demo_b"], "an answer asking again would not change is not asked again")

        watch.close("thread_demo_b")
        watch.open("thread_demo_c")
        await until("C focused") { await made[0].focused.last == "thread_demo_c" }
    }

    func testA401OnFocusGoesBackToThePhone() async throws {
        plans["key-watch1"] = .init(focusFails: ["thread_demo_b": [.refused]])
        let watch = session()
        hand(watch, mac: macA, device: "watch1")
        watch.open("thread_demo_b")
        await until("the key was refused") { watch.keyRefused }
        XCTAssertEqual(watch.link, .unpaired)
    }

    func testAFocusTakenWithoutAnAnswerIsToldAgainWhenHeGoesBack() async throws {
        plans["key-watch1"] = .init(focusFails: ["thread_demo_b": [.unreachable]]) // took B, its answer lost on the way
        let watch = session()
        watch.focusPauses = [30]
        hand(watch, mac: macA, device: "watch1")
        await until("the start told it nothing is open") { await made[0].focused == [nil] }
        watch.open("thread_demo_a")
        await until("A focused") { await made[0].focused == [nil, "thread_demo_a"] }

        watch.close("thread_demo_a")
        watch.open("thread_demo_b")
        await until("B got no answer") { await made[0].focusFailed == 1 }
        watch.close("thread_demo_b") // back to A
        watch.open("thread_demo_a")
        await until("A told again: after no answer the gateway may be on B") {
            await made[0].focused == [nil, "thread_demo_a", "thread_demo_b", "thread_demo_a"]
        }
    }

    // MARK: What comes back late

    func testALateHomeReadDoesNotCoverANewerPushedHome() async throws {
        let held = Gate()
        var older = try sampleHome()
        older.version = 41
        older.waiting = []
        plans["key-watch1"] = .init(homeHeld: held, home: older)
        let watch = session()
        hand(watch, mac: macA, device: "watch1")
        await until("home asked") { await made[0].homeReads == 1 }
        await until("events open") { made[0].streamCount == 1 }
        try made[0].push("home", try sampleHome())
        await until("the pushed home shows") { watch.home?.version == 42 }

        await held.open()
        await until("the read answered") { await made[0].answered == 1 }
        await settle()
        XCTAssertEqual(watch.home?.version, 42, "a home built earlier is not used, however it arrives")
        XCTAssertEqual(watch.home?.waiting.count, 3)
    }

    func testALateConversationReadDoesNotCoverANewerMessageOrStatus() async throws {
        let held = Gate()
        plans["key-watch1"] = .init(readHeld: [room: held], messages: [catWords("msg_demo_old", at: 100)], status: working("lead", at: 200))
        let watch = session()
        hand(watch, mac: macA, device: "watch1")
        await until("events open") { made[0].streamCount == 1 }
        watch.open(room)
        await until("the read is on its way") { await made[0].read.contains(room) }
        try made[0].push("message", MessageEvent(conversationId: room, message: catWords("msg_demo_new", at: 200)))
        // Another cat, still running, is what the conversation shows now: its last step is older than the lead's.
        try made[0].push("status", StatusEvent(conversationId: room, status: working("helper", at: 100)))
        await until("the pushed message shows") { watch.latest[room]?.id == "msg_demo_new" }

        await held.open()
        await until("the read answered") { await made[0].answered == 1 }
        await settle()
        XCTAssertEqual(watch.latest[room]?.id, "msg_demo_new", "the newest by time stays")
        XCTAssertEqual(watch.status(of: room)?.text, "helper", "heard after the read was asked: the read does not cover it")
    }

    func testAHomeReadAnsweringAfterAStatusDoesNotCoverIt() async throws {
        let star = "thread_demo_main" // "刚回" in the sample home
        let held = Gate()
        plans["key-watch1"] = .init(homeHeld: held, home: try sampleHome())
        let watch = session()
        hand(watch, mac: macA, device: "watch1")
        await until("home asked") { await made[0].homeReads == 1 }
        await until("events open") { made[0].streamCount == 1 }
        try made[0].push("status", StatusEvent(conversationId: star, status: working("helper", at: 1_795_959_050_000)))
        await until("the status shows") { watch.status(of: star)?.text == "helper" }

        await held.open()
        await until("the home shows") { watch.home?.version == 42 }
        XCTAssertEqual(watch.status(of: star)?.text, "helper", "the read was asked before the status was heard")

        var later = try sampleHome()
        later.version = 43
        later.stars[0].conversation.status = working("helper, on home", at: 1_795_959_050_000)
        try made[0].push("home", later)
        await until("the pushed home shows") { watch.home?.version == 43 }
        XCTAssertEqual(watch.status(of: star)?.text, "helper, on home", "a home pushed after it is built after it")
    }

    func testAStatusWithAnEarlierTimeStillReplacesTheOneBefore() async throws {
        let star = "thread_demo_main"
        let watch = session()
        hand(watch, mac: macA, device: "watch1")
        await until("home") { watch.home != nil }
        await until("events open") { made[0].streamCount == 1 }
        try made[0].push("status", StatusEvent(conversationId: star, status: working("lead", at: 1_795_959_090_000)))
        await until("the lead's status") { watch.status(of: star)?.text == "lead" }
        // The lead finished; another cat still runs there, its last step older than the lead's.
        try made[0].push("status", StatusEvent(conversationId: star, status: working("helper", at: 1_795_959_070_000)))
        await until("the helper's status") { watch.status(of: star)?.text == "helper" }

        var home = try sampleHome()
        home.stars[0].conversation.status = working("helper, on home", at: 1_795_959_070_000)
        try made[0].push("home", home)
        await until("the pushed home shows") { watch.home?.version == 42 }
        XCTAssertEqual(watch.status(of: star)?.text, "helper, on home")
    }

    // MARK: His words

    func testA401BeforeANewKeyFromTheSameGatewayKeepsTheScreenAndHisWords() async throws {
        plans["key-watch1"] = .init(posts: [.unreachable, .refused])
        let watch = session()
        hand(watch, mac: macA, device: "watch1")
        watch.path = [room]
        watch.send("words while the key changes", to: room)
        await until("not confirmed") { watch.sent[room]?.state == .unconfirmed }
        watch.retry(room)
        await until("the old key refused") { watch.keyRefused }
        XCTAssertEqual(watch.link, .unpaired)
        XCTAssertEqual(watch.path, [room], "the screen waits for the phone")

        hand(watch, mac: macA, device: "watch2")
        XCTAssertEqual(watch.path, [room])
        XCTAssertEqual(watch.sent[room]?.state, .unconfirmed)
        XCTAssertEqual(watch.pendingWords.map(\.text), ["words while the key changes"], "listed on home whatever the home rows are")
    }

    func testHisWordsComeBackAfterARelaunch() async throws {
        plans["key-watch1"] = .init(posts: [.unreachable])
        let first = session()
        hand(first, mac: macA, device: "watch1")
        first.send("said before the app quit", to: room)
        await until("not confirmed") { first.sent[room]?.state == .unconfirmed }

        let relaunched = session()
        XCTAssertEqual(relaunched.sent[room]?.state, .unconfirmed)
        XCTAssertEqual(relaunched.pendingWords.map(\.text), ["said before the app quit"])
    }

    // MARK: Phone focus haptic suppression

    func testReplyEventDoesNotTapWristWhenPhoneHasTheConversationOpen() async throws {
        let watch = session()
        hand(watch, mac: macA, device: "watch1")
        await until("events open") { made[0].streamCount == 1 }
        watch.send("在手表问一句", to: room)
        await until("sent") { watch.sent[room]?.state == .sent }
        haptics.removeAll()

        let echo = Message(id: "msg_demo_1", clientId: watch.sent[room]?.clientId, conversationId: room, author: .owner, text: "在手表问一句", at: 100)
        try made[0].push("message", MessageEvent(conversationId: room, message: echo, phoneFocused: true))
        let reply = Message(id: "msg_demo_2", conversationId: room, author: Author(kind: .cat, catId: "cat_demo"), text: "好的", at: 200)
        try made[0].push("message", MessageEvent(conversationId: room, message: reply, phoneFocused: true))
        await until("reply recorded") { watch.sent[room]?.state == .replied(reply) }

        XCTAssertEqual(watch.latest[room]?.id, "msg_demo_2")
        XCTAssertFalse(haptics.contains(.notification), "phone is viewing this conversation: watch should not tap")

        // Another conversation where the phone is not viewing it still taps on reply.
        let other = "thread_demo_other"
        watch.send("另一条", to: other)
        await until("other sent") { watch.sent[other]?.state == .sent }
        haptics.removeAll()

        let otherEcho = Message(id: "msg_demo_3", clientId: watch.sent[other]?.clientId, conversationId: other, author: .owner, text: "另一条", at: 300)
        try made[0].push("message", MessageEvent(conversationId: other, message: otherEcho, phoneFocused: false))
        let otherReply = Message(id: "msg_demo_4", conversationId: other, author: Author(kind: .cat, catId: "cat_demo"), text: "收到", at: 400)
        try made[0].push("message", MessageEvent(conversationId: other, message: otherReply, phoneFocused: false))
        await until("other replied") { watch.sent[other]?.state == .replied(otherReply) }
        XCTAssertTrue(haptics.contains(.notification), "phone is not viewing this conversation: watch taps")
    }

    func testConversationLoadDoesNotTapWristWhenPhoneHasTheConversationOpen() async throws {
        let reply = catWords("msg_demo_reply", at: 200)
        plans["key-watch1"] = .init(messages: [reply], phoneFocused: true)
        let watch = session()
        hand(watch, mac: macA, device: "watch1")
        watch.send("在手表说的话", to: room)
        await until("sent") { watch.sent[room]?.state == .sent }
        // Advance sent line past echo so `load` sees the cat reply as answering it.
        var line = try XCTUnwrap(watch.sent[room])
        _ = line.take(Message(id: "msg_demo_echo", clientId: line.clientId, conversationId: room, author: .owner, text: "在手表说的话", at: 100))
        watch.put(line)
        haptics.removeAll()

        watch.open(room)
        await until("replied via load") { watch.sent[room]?.state == .replied(reply) }
        XCTAssertEqual(watch.latest[room]?.id, "msg_demo_reply")
        XCTAssertFalse(haptics.contains(.notification), "phone is viewing this conversation on load: watch should not tap")
    }
}

// MARK: Stand-ins

/// Opens once; every wait before or after returns then.
actor Gate {
    private var isOpen = false
    private var waiting: [CheckedContinuation<Void, Never>] = []

    func wait() async {
        guard !isOpen else { return }
        await withCheckedContinuation { waiting.append($0) }
    }

    func open() {
        isOpen = true
        for continuation in waiting { continuation.resume() }
        waiting = []
    }
}

/// A gateway that answers as its plan says and records what it was asked.
actor FakeGateway: WatchGateway {
    enum Post: Sendable {
        case accepted
        case refused
        case unreachable
        indirect case held(Gate, then: Post)
    }

    enum Failure: Sendable {
        case unreachable
        case badRequest
        case refused
    }

    struct Plan: Sendable {
        var homeTime: EpochMs = 1
        var homeHeld: Gate?
        /// The home a read answers; a bare one at `homeTime` when nil.
        var home: HomeResponse?
        var posts: [Post] = []
        var focusHeld: [String: Gate] = [:]
        /// How focus requests for a conversation fail, in order; then they go through.
        var focusFails: [String: [Failure]] = [:]
        var readHeld: [String: Gate] = [:]
        /// What a conversation read answers.
        var messages: [Message] = []
        var status = ConversationStatus(kind: .idle, text: "")
        var phoneFocused = false
    }

    let source: String
    let key: String
    private var plan: Plan
    private(set) var homeReads = 0
    private(set) var previewed: [String] = []
    private(set) var posted: [(clientId: String, retry: Bool)] = []
    private(set) var focused: [String?] = []
    private(set) var focusFailed = 0
    private(set) var read: [String] = []
    /// Held calls that have answered.
    private(set) var answered = 0
    private nonisolated let streams = OSAllocatedUnfairLock<[AsyncThrowingStream<GatewayClient.StreamItem, Error>.Continuation]>(initialState: [])

    init(source: String, key: String, plan: Plan) {
        self.source = source
        self.key = key
        self.plan = plan
    }

    func readHome() async throws -> HomeResponse {
        homeReads += 1
        if let gate = plan.homeHeld {
            await gate.wait()
            answered += 1
        }
        if let home = plan.home { return home }
        return try JSONDecoder().decode(HomeResponse.self, from: Data(#"{"v":1,"serverTime":\#(plan.homeTime)}"#.utf8))
    }

    nonisolated var streamCount: Int { streams.withLock { $0.count } }

    /// An event on every open stream.
    nonisolated func push(_ name: String, _ body: some Encodable) throws {
        let data = String(decoding: try JSONEncoder().encode(body), as: UTF8.self)
        streams.withLock { for stream in $0 { stream.yield(.event(SSEEvent(id: nil, event: name, data: data))) } }
    }

    /// Stays open and quiet: the tests drive what matters through the other calls.
    nonisolated func stream(lastEventId: String?) -> AsyncThrowingStream<GatewayClient.StreamItem, Error> {
        AsyncThrowingStream { continuation in streams.withLock { $0.append(continuation) } }
    }

    func setFocus(_ conversationId: String?) async throws {
        focused.append(conversationId)
        if let conversationId, let gate = plan.focusHeld[conversationId] { await gate.wait() }
        if let conversationId, var fails = plan.focusFails[conversationId], !fails.isEmpty {
            let failure = fails.removeFirst()
            plan.focusFails[conversationId] = fails
            focusFailed += 1
            switch failure {
            case .unreachable: throw GatewayError.unreachable("no answer")
            case .badRequest: throw GatewayError.http(status: 400, code: "bad_request", message: nil)
            case .refused: throw GatewayError.http(status: 401, code: "device_unknown", message: nil)
            }
        }
    }

    func readConversation(_ id: String) async throws -> ConversationDetail {
        read.append(id)
        if let gate = plan.readHeld[id] {
            await gate.wait()
            answered += 1
        }
        let conversation = Conversation(id: id, title: id, cat: nil, status: plan.status)
        return ConversationDetail(conversation: conversation, children: ChildrenSummary(total: 0, running: 0), hasMore: false,
                                  messages: plan.messages, phoneFocused: plan.phoneFocused)
    }

    func preview(_ id: String, text: String) async throws -> RoutingPreview {
        previewed.append(id)
        return RoutingPreview(targets: [], reason: "")
    }

    func post(_ id: String, clientId: String, text: String, expectTo: [String]?, retry: Bool) async throws -> SendMessageResponse {
        posted.append((clientId, retry))
        var next = plan.posts.isEmpty ? .accepted : plan.posts.removeFirst()
        while case .held(let gate, let then) = next {
            await gate.wait()
            answered += 1
            next = then
        }
        switch next {
        case .accepted: return SendMessageResponse(clientId: clientId, messageId: "msg_demo_\(posted.count)", status: .accepted)
        case .refused: throw GatewayError.http(status: 401, code: "device_unknown", message: nil)
        case .unreachable: throw GatewayError.unreachable("no answer")
        case .held: fatalError("unwrapped above")
        }
    }

    func fetch(_ relativePath: String) async throws -> Data {
        Data()
    }
}

final class MemoryKeys: WatchKeyStore {
    private var saved: (gateway: PairedGateway, deviceKey: String)?

    func load() -> (gateway: PairedGateway, deviceKey: String)? { saved }
    func save(_ gateway: PairedGateway, deviceKey: String) throws { saved = (gateway, deviceKey) }
    func clear() { saved = nil }
}

final class PhoneLink: WatchKeyLink {
    var onHandoff: (@MainActor (WatchHandoff) -> Void)?
    private(set) var asks: [String?] = []

    func activate() {}
    func askForKey(refusedDeviceId: String?) { asks.append(refusedDeviceId) }
}
