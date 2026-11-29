import Foundation
import XCTest
@testable import CatCafeKit

final class SSEParserTests: XCTestCase {
    /// A stream shaped like PROTOCOL.md's events table, with made-up data.
    /// (protocol/fixtures/events.sse is empty in dde8bf85; this keeps the parser covered.)
    static let sampleStream = """
    id: 1795960000000001
    event: status
    data: {"conversationId":"thread_demo_front_desk","status":{"kind":"replying","text":"在回你","at":1795960001000,"executionId":"exec_demo_9","invocationId":"inv_demo_9"}}

    id: 1795960000000002
    event: delta
    data: {"conversationId":"thread_demo_front_desk","streamId":"stream_demo_9","catId":"codex61-sol","text":"A 队","mode":"append"}

    : ping

    id: 1795960000000003
    event: delta
    data: {"conversationId":"thread_demo_front_desk","streamId":"stream_demo_9","catId":"codex61-sol","text":"A 队出数了。","mode":"replace"}

    id: 1795960000000004
    event: message
    data: {"conversationId":"thread_demo_front_desk","replacesStreamId":"stream_demo_9","message":{"id":"msg_demo_0204","clientId":null,"conversationId":"thread_demo_front_desk","author":{"kind":"cat","catId":"codex61-sol","name":"小太阳","model":"GPT-6.1 Sol"},"text":"A 队出数了。","at":1795960002000,"quote":null,"blocks":[]}}

    id: 1795960000000005
    event: status
    data: {"conversationId":"thread_demo_front_desk","status":{"kind":"replied","text":"刚回","at":1795960002000}}

    id: 1795960000000006
    event: reset
    data: {}


    """

    func testSampleStreamParsesIntoTypedEvents() throws {
        let outputs = SSEParser.parse(Self.sampleStream)

        let comments = outputs.compactMap { if case .comment(let c) = $0 { c } else { nil } }
        XCTAssertEqual(comments, ["ping"], "the `: ping` line is a comment, not an event")

        let events = outputs.compactMap { if case .event(let e) = $0 { e } else { nil } }
        XCTAssertEqual(events.map(\.id), (1...6).map { "179596000000000\($0)" }, "resume ids")
        XCTAssertEqual(events.map(\.event), ["status", "delta", "delta", "message", "status", "reset"])

        let typed = try events.map(GatewayEvent.init)
        guard case .status(let replying) = typed[0] else { return XCTFail("status") }
        XCTAssertEqual(replying.status.stoppableRun?.executionId, "exec_demo_9")
        guard case .delta(let d1) = typed[1], case .delta(let d2) = typed[2] else { return XCTFail("delta") }
        XCTAssertEqual(d1.mode, .append)
        XCTAssertEqual(d2.mode, .replace)
        XCTAssertEqual(d2.streamId, "stream_demo_9")
        guard case .message(let final) = typed[3] else { return XCTFail("message") }
        XCTAssertEqual(final.replacesStreamId, "stream_demo_9")
        XCTAssertEqual(final.message.author.name, "小太阳")
        XCTAssertEqual(final.message.blocks, [])
        guard case .status(let replied) = typed[4] else { return XCTFail("status") }
        XCTAssertNil(replied.status.stoppableRun)
        XCTAssertEqual(typed[5], .reset)
    }

    /// Whatever the shared fixture holds must parse and decode (it is empty in dde8bf85).
    func testEventsFixtureParsesAndDecodes() throws {
        let text = String(decoding: try Fixtures.data("events.sse"), as: UTF8.self)
        let outputs = SSEParser.parse(text)
        for case .event(let event) in outputs {
            let typed = try GatewayEvent(event)
            if case .unknown(let name) = typed { XCTFail("unknown event \(name) in events.sse") }
            XCTAssertNotNil(event.id, "every event has an id")
        }
        if text.isEmpty { print("note: protocol/fixtures/events.sse is empty; the inline sample stream covers the parser") }
    }

    func testResumeIdPersistsAcrossEventsWithoutId() {
        var parser = SSEParser(lastEventId: "41")
        XCTAssertNil(parser.feed(line: "event: status"))
        XCTAssertNil(parser.feed(line: "data: {}"))
        XCTAssertEqual(parser.feed(line: ""), .event(SSEEvent(id: "41", event: "status", data: "{}")))
        XCTAssertNil(parser.feed(line: "id: 42"))
        XCTAssertNil(parser.feed(line: "data: a"))
        XCTAssertNil(parser.feed(line: "data: b"))
        XCTAssertEqual(parser.feed(line: ""), .event(SSEEvent(id: "42", event: "message", data: "a\nb")))
        XCTAssertEqual(parser.lastEventId, "42")
    }

    func testEventWithoutDataIsDroppedAndFieldsReset() {
        var parser = SSEParser()
        XCTAssertNil(parser.feed(line: "event: status"))
        XCTAssertNil(parser.feed(line: ""))
        XCTAssertNil(parser.feed(line: "data:x"))
        XCTAssertEqual(parser.feed(line: ""), .event(SSEEvent(id: nil, event: "message", data: "x")))
    }

    func testRetryAndUnknownFields() {
        var parser = SSEParser()
        XCTAssertNil(parser.feed(line: "retry: 3000"))
        XCTAssertNil(parser.feed(line: "foo: bar"))
        XCTAssertNil(parser.feed(line: "id: bad\u{0}id"))
        XCTAssertEqual(parser.retryMilliseconds, 3000)
        XCTAssertNil(parser.lastEventId)
    }

    func testLineSplitterHandlesCRLFLoneCRAndUTF8() {
        let bytes = Array("id: 1\r\ndata: 好\r\revent: x\n\n".utf8)
        var splitter = SSELineSplitter()
        let lines = bytes.compactMap { splitter.push($0) }
        XCTAssertEqual(lines, ["id: 1", "data: 好", "", "event: x", ""])
    }

    func testChunkBoundariesInsideMultibyteCharactersDoNotCorruptText() {
        // Feeding byte by byte is the worst case for chunk boundaries.
        let outputs = SSEParser.parse("event: delta\ndata: {\"t\":\"今天就装上\"}\n\n")
        XCTAssertEqual(outputs, [.event(SSEEvent(id: nil, event: "delta", data: "{\"t\":\"今天就装上\"}"))])
    }
}
