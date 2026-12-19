import Foundation
import XCTest
@testable import CatCafeKit

final class SSEParserTests: XCTestCase {
    func testDesktopThreadAttentionChangeInvalidatesHomePreferences() throws {
        let event = SSEEvent(id: "42", event: "thread_attention_changed", data: "{}")
        XCTAssertEqual(try GatewayEvent(event), .threadAttentionChanged)
    }

    func testFixtureStreamParsesIntoTypedEvents() throws {
        let text = String(decoding: try Fixtures.data("events.sse"), as: UTF8.self)
        let outputs = SSEParser.parse(text)

        let comments = outputs.compactMap { if case .comment(let c) = $0 { c } else { nil } }
        XCTAssertEqual(comments, ["ping"], "the `: ping` line is a comment, not an event")

        let events = outputs.compactMap { if case .event(let e) = $0 { e } else { nil } }
        XCTAssertEqual(events.map(\.id), (1...6).map { "179596000000000\($0)" }, "resume ids")
        XCTAssertEqual(events.map(\.event), ["status", "delta", "delta", "message", "status", "reset"])

        let typed = try events.map(GatewayEvent.init)
        guard case .status(let replying) = typed[0] else { return XCTFail("status") }
        XCTAssertEqual(replying.status.kind, .replying)
        XCTAssertEqual(replying.status.stoppableRun?.executionId, "exec_demo_9")
        guard case .delta(let d1) = typed[1], case .delta(let d2) = typed[2] else { return XCTFail("delta") }
        XCTAssertEqual(d1.mode, .append)
        XCTAssertEqual(d1.streamId, "stream_demo_9_1")
        XCTAssertEqual(d1.text + d2.text, "好，我去看一下。")
        guard case .message(let final) = typed[3] else { return XCTFail("message") }
        XCTAssertEqual(final.replacesStreamId, "stream_demo_9_1")
        XCTAssertEqual(final.message.text, "好，我去看一下。")
        XCTAssertEqual(final.message.author.name, "宪宪")
        XCTAssertEqual(final.message.earlier, [])
        guard case .status(let replied) = typed[4] else { return XCTFail("status") }
        XCTAssertEqual(replied.status.kind, .replied)
        XCTAssertNil(replied.status.stoppableRun)
        XCTAssertEqual(typed[5], .reset)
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
