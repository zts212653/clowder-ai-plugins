import Foundation
import os
import XCTest
@testable import CatCafeKit

/// The requests the client sends, answered by `StubProtocol` instead of a gateway.
final class GatewayClientTests: XCTestCase {
    private let endpoint = GatewayEndpoint(host: nil, ip: "127.0.0.1", port: 8743, fingerprint: String(repeating: "ab", count: 32))

    override func tearDown() {
        StubProtocol.reset()
        super.tearDown()
    }

    private func client() -> GatewayClient {
        GatewayClient(endpoint: endpoint, deviceKey: "mgk_demo_key", protocolClasses: [StubProtocol.self])
    }

    func testSetHomeSendsPutWithTheFlag() async throws {
        StubProtocol.answer(status: 200, body: #"{"conversationId":"thread_demo_learning","onHome":false,"run":1,"version":42}"#)
        let response = try await client().setHome("thread_demo_learning", onHome: false)
        XCTAssertEqual(response, SetHomeResponse(conversationId: "thread_demo_learning", onHome: false, run: 1, version: 42))

        StubProtocol.answer(status: 200, body: #"{"conversationId":"thread_demo_learning","onHome":true,"run":1,"version":43}"#)
        try await client().setHome("thread_demo_learning", onHome: true)

        let sent = StubProtocol.recorded
        XCTAssertEqual(sent.map(\.method), ["PUT", "PUT"])
        XCTAssertEqual(sent.map(\.path), ["/v1/conversations/thread_demo_learning/home", "/v1/conversations/thread_demo_learning/home"])
        XCTAssertEqual(sent.map(\.authorization), ["Bearer mgk_demo_key", "Bearer mgk_demo_key"])
        XCTAssertEqual(sent.map(\.contentType), ["application/json; charset=utf-8", "application/json; charset=utf-8"])
        XCTAssertEqual(try sent.map { try JSONDecoder().decode([String: Bool].self, from: $0.body) }, [["onHome": false], ["onHome": true]])
    }

    func testCorrectAskPostsTheIdAndHisWord() async throws {
        StubProtocol.answer(status: 200, body: #"{"id":"wait_demo_launch","needsOwner":false,"run":2,"version":9}"#)
        let answer = try await client().correctAsk("wait_demo_launch", needsOwner: false)
        XCTAssertEqual(answer, VerdictResponse(id: "wait_demo_launch", needsOwner: false, run: 2, version: 9))
        let sent = StubProtocol.recorded
        XCTAssertEqual(sent.map(\.method), ["POST"])
        XCTAssertEqual(sent.map(\.path), ["/v1/ask/verdict"])
        let body = try JSONSerialization.jsonObject(with: sent[0].body) as? [String: Any]
        XCTAssertEqual(body?["id"] as? String, "wait_demo_launch")
        XCTAssertEqual(body?["needsOwner"] as? Bool, false)
    }

    func testDismissStaleSendsTheIdsAndTheReasonOnlyWhenWritten() async throws {
        StubProtocol.answer(status: 200, body: #"{"dismissed":["wait_demo_stale_music","wait_demo_stale_older"],"run":2,"version":7}"#)
        let answer = try await client().dismissStale(["wait_demo_stale_music"], reason: "  用不上了 ")
        XCTAssertEqual(answer, DismissResponse(dismissed: ["wait_demo_stale_music", "wait_demo_stale_older"], run: 2, version: 7))
        StubProtocol.answer(status: 200, body: #"{"dismissed":["wait_demo_stale_disk"],"run":2,"version":8}"#)
        try await client().dismissStale(["wait_demo_stale_disk"], reason: "  ")

        let sent = StubProtocol.recorded
        XCTAssertEqual(sent.map(\.method), ["POST", "POST"])
        XCTAssertEqual(sent.map(\.path), ["/v1/stale/dismiss", "/v1/stale/dismiss"])
        let first = try JSONSerialization.jsonObject(with: sent[0].body) as? [String: Any]
        XCTAssertEqual(first?["ids"] as? [String], ["wait_demo_stale_music"])
        XCTAssertEqual(first?["reason"] as? String, "用不上了")
        let second = try JSONSerialization.jsonObject(with: sent[1].body) as? [String: Any]
        XCTAssertEqual(second?.keys.sorted(), ["ids"], "a blank reason is left out")
    }

    func testRoutingPreviewSendsTheTextAndReadsWhomItGoesTo() async throws {
        StubProtocol.answer(status: 200, body: #"{"targets":[{"catId":"gemini-neon","name":"奶盖"},{"catId":"codex61-sol","name":"小太阳"}],"reason":"current_message_mentions","unavailable":[],"requiresConfirmation":false}"#)
        let preview = try await client().routingPreview("thread_demo", text: "@gemini-neon @codex61-sol 一起看看")
        XCTAssertEqual(preview.targets.map(\.name), ["奶盖", "小太阳"])
        XCTAssertTrue(preview.byMention)
        let sent = StubProtocol.recorded[0]
        XCTAssertEqual(sent.path, "/v1/conversations/thread_demo/routing-preview")
        XCTAssertEqual(try JSONDecoder().decode([String: String].self, from: sent.body), ["text": "@gemini-neon @codex61-sol 一起看看"])

        StubProtocol.answer(status: 200, body: #"{"targets":[{"catId":"codex61-sol","name":"小太阳"}],"reason":"recent_replier"}"#)
        let fallback = try await client().routingPreview("thread_demo", text: "还在吗")
        XCTAssertFalse(fallback.byMention)
        XCTAssertEqual(fallback.unavailable, [], "missing fields default")
    }

    func testASendCarriesOnlyItsText() async throws {
        StubProtocol.answer(status: 202, body: #"{"clientId":"c1","messageId":"m1","draftRevision":null}"#)
        _ = try await client().send("thread_demo", clientId: "c1", text: "钢琴吧")
        let body = try JSONSerialization.jsonObject(with: StubProtocol.recorded[0].body) as? [String: Any]
        XCTAssertEqual(body?.keys.sorted(), ["clientId", "text"], "the host decides whom from the text")
    }

    func testASendCarriesItsPicturesAsBase64AndMayHaveNoWords() async throws {
        StubProtocol.answer(status: 202, body: #"{"clientId":"c5","messageId":"m5","draftRevision":null}"#)
        StubProtocol.answer(status: 202, body: #"{"clientId":"c6","messageId":"m6","draftRevision":null}"#)
        let jpeg = Data([0xFF, 0xD8, 0xFF, 0xE0, 0x01, 0x02])
        _ = try await client().send("thread_demo", clientId: "c5", text: "", images: [OutgoingImage(type: "image/jpeg", data: jpeg)])
        _ = try await client().send("thread_demo", clientId: "c6", text: "没图", images: [])
        let bodies = try StubProtocol.recorded.map { try JSONSerialization.jsonObject(with: $0.body) as? [String: Any] }
        XCTAssertEqual(bodies[0]?["text"] as? String, "")
        let images = bodies[0]?["images"] as? [[String: String]]
        XCTAssertEqual(images?.count, 1)
        XCTAssertEqual(images?[0]["type"], "image/jpeg")
        XCTAssertEqual(images?[0]["data"], jpeg.base64EncodedString())
        XCTAssertNil(bodies[1]?["images"], "no pictures: the key is left out")
    }

    func testAPictureIsReadFromItsGatewayPathWithTheDeviceKeyAndSaysWhetherItMayBeKept() async throws {
        StubProtocol.answer(status: 200, body: "png bytes", headers: ["Content-Type": "image/png", "Cache-Control": "private, max-age=86400"])
        StubProtocol.answer(status: 200, body: "jpeg bytes", headers: ["Content-Type": "image/jpeg", "Cache-Control": "private, no-cache"])
        StubProtocol.answer(status: 200, body: "old gateway", headers: ["Content-Type": "image/png"])
        let upload = try await client().media("/v1/media?u=%2Fuploads%2Fa.png")
        let workspace = try await client().media("/v1/media?u=%2Fapi%2Fworkspace%2Ffile%2Fraw%3Fpath%3Da.jpg")
        let unsaid = try await client().media("/v1/media?u=%2Fuploads%2Fb.png")
        XCTAssertEqual(upload, MediaCache.Media(data: Data("png bytes".utf8), keepFor: 86400))
        XCTAssertEqual(workspace, MediaCache.Media(data: Data("jpeg bytes".utf8), keepFor: nil))
        XCTAssertNil(unsaid.keepFor, "kept only when the gateway says so")
        let sent = StubProtocol.recorded[0]
        XCTAssertEqual(sent.path, "/v1/media")
        XCTAssertEqual(sent.query, "u=/uploads/a.png")
        XCTAssertNotNil(sent.authorization)
        XCTAssertEqual(StubProtocol.recorded[1].query, "u=/api/workspace/file/raw?path=a.jpg")
    }


    func testKeptAsLongAsMaxAgeSaysAndNeverWhenNoStoreOrNoCacheSaysSo() {
        XCTAssertEqual(GatewayClient.keepFor("private, max-age=86400"), 86400)
        XCTAssertEqual(GatewayClient.keepFor("Private, Max-Age=600"), 600)
        XCTAssertNil(GatewayClient.keepFor("private, no-store"), "a work: it can be withdrawn")
        XCTAssertNil(GatewayClient.keepFor("private, no-cache"))
        XCTAssertNil(GatewayClient.keepFor("max-age=600, no-store"), "the stricter word wins")
        XCTAssertNil(GatewayClient.keepFor("public, max-age=0"))
        XCTAssertNil(GatewayClient.keepFor(nil))
    }
    func testASendCarriesTheCatsItsLineShowedWhenGiven() async throws {
        StubProtocol.answer(status: 202, body: #"{"clientId":"c2","messageId":"m2","draftRevision":null}"#)
        _ = try await client().send("thread_demo", clientId: "c2", text: "@gemini-neon @codex61-sol 看看", expectTo: ["gemini-neon", "codex61-sol"])
        let body = try JSONSerialization.jsonObject(with: StubProtocol.recorded[0].body) as? [String: Any]
        XCTAssertEqual(body?["expectTo"] as? [String], ["gemini-neon", "codex61-sol"])
    }

    func testARetrySaysSoAndTheAnswerSaysWhatTheHostDidWithIt() async throws {
        StubProtocol.answer(status: 202, body: #"{"clientId":"c3","messageId":"m3","status":"removed","draftRevision":null}"#)
        StubProtocol.answer(status: 202, body: #"{"clientId":"c4","messageId":"m4","draftRevision":null}"#)
        let removed = try await client().send("thread_demo", clientId: "c3", text: "收到", expectTo: ["opus55"], retry: true)
        let older = try await client().send("thread_demo", clientId: "c4", text: "收到")
        let bodies = try StubProtocol.recorded.map { try JSONSerialization.jsonObject(with: $0.body) as? [String: Any] }
        XCTAssertEqual(bodies[0]?["retry"] as? Bool, true)
        XCTAssertNil(bodies[1]?["retry"], "left out on a first send")
        XCTAssertEqual(removed.status, .removed)
        XCTAssertEqual(older.status, .accepted, "a gateway that does not say: received now")
    }

    func testMarkReadPostsWhatThePhoneShowed() async throws {
        StubProtocol.answer(status: 202, body: "{}")
        try await client().markRead("thread_demo", seen: ["msg_demo_0001", "msg_demo_0002"])
        XCTAssertEqual(StubProtocol.recorded.map(\.path), ["/v1/conversations/thread_demo/read"])
        let body = try JSONSerialization.jsonObject(with: StubProtocol.recorded[0].body) as? [String: Any]
        XCTAssertEqual(body?["seen"] as? [String], ["msg_demo_0001", "msg_demo_0002"])
    }

    func testSetHomeErrorCarriesTheGatewayCode() async {
        StubProtocol.answer(status: 404, body: #"{"code":"conversation_not_found","message":"没有这条对话"}"#)
        do {
            try await client().setHome("thread_demo_gone", onHome: true)
            XCTFail("a 404 should throw")
        } catch {
            XCTAssertEqual(error as? GatewayError, .http(status: 404, code: "conversation_not_found", message: "没有这条对话"))
        }
        XCTAssertEqual(StubProtocol.recorded.map(\.path), ["/v1/conversations/thread_demo_gone/home"])
    }

    func testProcessDetailGetsOneRepliesSteps() async throws {
        StubProtocol.answer(status: 200, body: """
        {"messageId":"msg_demo_0203","more":2,"steps":[
          {"tool":"运行命令","summary":"跑对照 · 18.8 ms","status":"ok","at":1795959880000},
          {"tool":"读文件","summary":"bench.md","status":"error","at":1795959890000},
          {"tool":"搜索","summary":"同类对照","status":"running"}]}
        """)
        let detail = try await client().processDetail(conversationId: "thread_demo_main", messageId: "msg_demo_0203")
        XCTAssertEqual(detail.messageId, "msg_demo_0203")
        XCTAssertEqual(detail.more, 2)
        XCTAssertEqual(detail.steps.map(\.tool), ["运行命令", "读文件", "搜索"])
        XCTAssertEqual(detail.steps.map(\.status), [.ok, .error, .running])
        XCTAssertEqual(detail.steps[0].at, 1795959880000)
        XCTAssertNil(detail.steps[2].at)

        let sent = StubProtocol.recorded
        XCTAssertEqual(sent.map(\.method), ["GET"])
        XCTAssertEqual(sent.map(\.path), ["/v1/conversations/thread_demo_main/messages/msg_demo_0203/process"])
        XCTAssertEqual(sent.first?.authorization, "Bearer mgk_demo_key")
    }

    func testSetProcessViewSendsPutWithTheView() async throws {
        StubProtocol.answer(status: 200, body: #"{"conversationId":"thread_demo_main","processView":"detail"}"#)
        let response = try await client().setProcessView("thread_demo_main", view: .detail)
        XCTAssertEqual(response, SetProcessViewResponse(conversationId: "thread_demo_main", processView: .detail))

        let sent = StubProtocol.recorded
        XCTAssertEqual(sent.map(\.method), ["PUT"])
        XCTAssertEqual(sent.map(\.path), ["/v1/conversations/thread_demo_main/process-view"])
        XCTAssertEqual(sent.first?.contentType, "application/json; charset=utf-8")
        XCTAssertEqual(try sent.map { try JSONDecoder().decode([String: String].self, from: $0.body) }, [["view": "detail"]])
    }

    func testSaveDraftSendsTextAndExpectedRevision() async throws {
        StubProtocol.answer(status: 200, body: #"{"text":"下一步：选「等 A 队的结论」","revision":8}"#)
        let result = try await client().saveDraft("thread_demo_main", text: "下一步：选「等 A 队的结论」", expectedRevision: 7)
        XCTAssertEqual(result, .saved(Draft(text: "下一步：选「等 A 队的结论」", revision: 8)))

        let sent = StubProtocol.recorded
        XCTAssertEqual(sent.map(\.method), ["PUT"])
        XCTAssertEqual(sent.map(\.path), ["/v1/conversations/thread_demo_main/draft"])
        let body = try JSONSerialization.jsonObject(with: sent[0].body) as? [String: Any]
        XCTAssertEqual(body?["text"] as? String, "下一步：选「等 A 队的结论」")
        XCTAssertEqual(body?["expectedRevision"] as? Int, 7)
        XCTAssertEqual(body?.count, 2)
    }

    func testSaveDraftConflictReturnsTheHostDraft() async throws {
        StubProtocol.answer(status: 409, body: #"{"code":"draft_changed","message":"草稿在别处改过了","draft":{"text":"电脑上打的","revision":9}}"#)
        let result = try await client().saveDraft("thread_demo_main", text: "手机上打的", expectedRevision: 7)
        XCTAssertEqual(result, .draftChanged(Draft(text: "电脑上打的", revision: 9)))

        // Any other 409 is still an error.
        StubProtocol.answer(status: 409, body: #"{"code":"conversation_deleting","message":"正在删"}"#)
        do {
            _ = try await client().saveDraft("thread_demo_main", text: "x", expectedRevision: 9)
            XCTFail("a 409 that is not draft_changed should throw")
        } catch {
            XCTAssertEqual(error as? GatewayError, .http(status: 409, code: "conversation_deleting", message: "正在删"))
        }
    }

    func testSendCarriesTheDraftRevisionOnlyWhenGiven() async throws {
        StubProtocol.answer(status: 202, body: #"{"clientId":"c1","messageId":"msg_demo_9","draftRevision":9}"#)
        StubProtocol.answer(status: 202, body: #"{"clientId":"c2","messageId":"msg_demo_10","draftRevision":null}"#)
        let fromComposer = try await client().send("thread_demo_main", clientId: "c1", text: "从对话里发", draftRevision: 8)
        let fromHome = try await client().send("thread_demo_main", clientId: "c2", text: "从首页发")
        XCTAssertEqual(fromComposer.draftRevision, 9, "the cleared draft's revision comes back")
        XCTAssertNil(fromHome.draftRevision)

        let bodies = try StubProtocol.recorded.map { try JSONSerialization.jsonObject(with: $0.body) as? [String: Any] }
        XCTAssertEqual(StubProtocol.recorded.map(\.path), ["/v1/conversations/thread_demo_main/messages", "/v1/conversations/thread_demo_main/messages"])
        XCTAssertEqual(bodies[0]?["draftRevision"] as? Int, 8)
        XCTAssertEqual(bodies[0]?["text"] as? String, "从对话里发")
        XCTAssertNil(bodies[1]?["draftRevision"], "left out, not null, when there is none")
        XCTAssertEqual(bodies[1]?.count, 2)
    }

    func testSendMarksRetryWhenFallingBackToNextAddress() async throws {
        let dualEndpoint = GatewayEndpoint(host: "mac.local", ip: "192.0.2.10", port: 8743, fingerprint: String(repeating: "ab", count: 32))
        let dualClient = GatewayClient(endpoint: dualEndpoint, deviceKey: "mgk_demo_key", protocolClasses: [StubProtocol.self])
        StubProtocol.fail(URLError(.timedOut))
        StubProtocol.answer(status: 202, body: #"{"clientId":"c9","messageId":"m9","status":"accepted","draftRevision":null}"#)

        let response = try await dualClient.send("thread_demo_main", clientId: "c9", text: "你好", expectTo: ["opus55"], retry: false)
        XCTAssertEqual(response.messageId, "m9")

        let sent = StubProtocol.recorded
        XCTAssertEqual(sent.count, 2, "first address timed out, fell back to second address")
        XCTAssertNotEqual(sent[0].host, sent[1].host, "tried two distinct candidate addresses")
        let firstBody = try JSONSerialization.jsonObject(with: sent[0].body) as? [String: Any]
        let secondBody = try JSONSerialization.jsonObject(with: sent[1].body) as? [String: Any]
        XCTAssertNil(firstBody?["retry"], "first attempt is a fresh send")
        XCTAssertEqual(secondBody?["retry"] as? Bool, true, "fallback address must send as retry because the first attempt may have reached the host")
        XCTAssertEqual(secondBody?["clientId"] as? String, "c9")
        XCTAssertEqual(secondBody?["expectTo"] as? [String], ["opus55"])
    }

    func testSendUsesUnescapedSlashesForBothInitialAndRetryPayloads() async throws {
        let dualEndpoint = GatewayEndpoint(host: "mac.local", ip: "127.0.0.1", port: 8743, fingerprint: String(repeating: "ab", count: 32))
        let dualClient = GatewayClient(endpoint: dualEndpoint, deviceKey: "mgk_demo_key", protocolClasses: [StubProtocol.self])
        StubProtocol.fail(URLError(.timedOut))
        StubProtocol.answer(status: 202, body: #"{"clientId":"c10","messageId":"m10","draftRevision":null}"#)

        // 0xFF bytes encode in base64 as "////" — must NOT be escaped as "\/\/\/\/" on either initial or fallback retry.
        let slashFile = OutgoingFile(name: "white.pgm", type: "application/octet-stream", data: Data(repeating: 0xFF, count: 12))
        _ = try await dualClient.send("thread_demo", clientId: "c10", text: "scans", files: [slashFile], expectTo: ["opus55"])

        let sent = StubProtocol.recorded
        XCTAssertEqual(sent.count, 2, "first attempt timed out and second fell back with retry=true")
        for (idx, attempt) in sent.enumerated() {
            let raw = String(decoding: attempt.body, as: UTF8.self)
            XCTAssertTrue(raw.contains("\"////////////////\""), "attempt \(idx) must keep unescaped base64 slashes")
            XCTAssertFalse(raw.contains("\\/"), "attempt \(idx) must not escape slashes in JSON wire payload")
            let expected = try XCTUnwrap(SendLimits.encodedRequestBodyBytes(
                text: "scans",
                files: [slashFile],
                expectTo: ["opus55"],
                retry: idx == 1
            ))
            // Difference is only clientId length ("c10" vs 36-char UUID placeholder in SendLimits).
            XCTAssertLessThanOrEqual(attempt.body.count, expected, "wire bytes must never exceed SendLimits measurement")
        }
    }
}

/// Answers every request with the queued status and body, and records what was sent.
final class StubProtocol: URLProtocol, @unchecked Sendable {
    struct Sent: Sendable {
        var host: String? = nil
        var method: String
        var path: String
        var query: String? = nil
        var authorization: String?
        var contentType: String?
        var body: Data
    }

    private enum Action: Sendable {
        case response(status: Int, body: Data, headers: [String: String])
        case error(URLError)
    }

    private struct Store {
        var actions: [Action] = []
        var recorded: [Sent] = []
    }

    private static let store = OSAllocatedUnfairLock(initialState: Store())

    static func answer(status: Int, body: String, headers: [String: String] = ["Content-Type": "application/json"]) {
        store.withLock { $0.actions.append(.response(status: status, body: Data(body.utf8), headers: headers)) }
    }

    static func fail(_ error: URLError) {
        store.withLock { $0.actions.append(.error(error)) }
    }

    static var recorded: [Sent] { store.withLock { $0.recorded } }

    static func reset() { store.withLock { $0 = Store() } }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let sent = Sent(
            host: request.url?.host,
            method: request.httpMethod ?? "GET",
            path: request.url?.path ?? "",
            query: request.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false)?.query },
            authorization: request.value(forHTTPHeaderField: "Authorization"),
            contentType: request.value(forHTTPHeaderField: "Content-Type"),
            body: request.httpBody ?? request.httpBodyStream.map(Self.readAll) ?? Data()
        )
        let action = Self.store.withLock { store -> Action? in
            store.recorded.append(sent)
            return store.actions.isEmpty ? nil : store.actions.removeFirst()
        }
        switch action {
        case .response(let status, let body, let headers):
            guard let url = request.url,
                  let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1",
                                                 headerFields: headers) else {
                client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
                return
            }
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: body)
            client?.urlProtocolDidFinishLoading(self)
        case .error(let error):
            client?.urlProtocol(self, didFailWithError: error)
        case nil:
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
        }
    }

    override func stopLoading() {}

    /// URLSession hands a request's body to a protocol as a stream.
    private static func readAll(_ stream: InputStream) -> Data {
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let count = stream.read(&buffer, maxLength: buffer.count)
            guard count > 0 else { break }
            data.append(buffer, count: count)
        }
        return data
    }
}
