import Foundation
import os
import XCTest
@testable import CatCafeKit

private final class PR2StubProtocol: URLProtocol, @unchecked Sendable {
    struct Recorded: Sendable {
        var method: String
        var path: String
        var query: String?
        var headers: [String: String]
        var body: Data
    }

    private struct State {
        var responses: [(status: Int, body: Data, headers: [String: String])] = []
        var recorded: [Recorded] = []
    }

    private static let state = OSAllocatedUnfairLock(initialState: State())

    static func reset() { state.withLock { $0 = State() } }

    static func enqueue(status: Int, body: Data, headers: [String: String] = ["Content-Type": "application/json"]) {
        state.withLock { $0.responses.append((status, body, headers)) }
    }

    static func enqueue(status: Int, json: String, headers: [String: String] = ["Content-Type": "application/json"]) {
        enqueue(status: status, body: Data(json.utf8), headers: headers)
    }

    static var recorded: [Recorded] { state.withLock { $0.recorded } }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let body: Data
        if let direct = request.httpBody {
            body = direct
        } else if let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var buf = Data()
            var chunk = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let n = stream.read(&chunk, maxLength: chunk.count)
                if n <= 0 { break }
                buf.append(chunk, count: n)
            }
            body = buf
        } else {
            body = Data()
        }
        let rec = Recorded(
            method: request.httpMethod ?? "GET",
            path: request.url?.path ?? "",
            query: request.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false)?.query },
            headers: request.allHTTPHeaderFields ?? [:],
            body: body
        )
        let next = Self.state.withLock { s -> (Int, Data, [String: String])? in
            s.recorded.append(rec)
            return s.responses.isEmpty ? nil : s.responses.removeFirst()
        }
        guard let (status, data, headers) = next, let url = request.url,
              let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers) else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

final class PhoneV6PR2Tests: XCTestCase {
    private let endpoint = GatewayEndpoint(host: nil, ip: "127.0.0.1", port: 8743, fingerprint: String(repeating: "ab", count: 32))
    private let htmlRef = "work:" + String(repeating: "11aa", count: 16)
    private let vidRef = "work:" + String(repeating: "33cc", count: 16)

    override func tearDown() {
        PR2StubProtocol.reset()
        super.tearDown()
    }

    private func makeClient() -> GatewayClient {
        GatewayClient(endpoint: endpoint, deviceKey: "mgk_pr2_test", protocolClasses: [PR2StubProtocol.self])
    }

    func testMessageBlockWorkRoundTripsAndRejectsInvalidRevision() throws {
        let htmlBlock = MessageBlock.work(.init(
            contentRef: htmlRef,
            ownerRevision: 6,
            title: "手机信息架构第六版",
            mediaKind: .html,
            mime: "text/html"
        ))
        let videoBlock = MessageBlock.work(.init(
            contentRef: vidRef,
            ownerRevision: 2,
            title: "看图录屏",
            mediaKind: .video,
            mime: "video/mp4",
            coverSrc: "/v1/media?u=%2Fapi%2Fworks%2Fcover%2Fimage"
        ))
        let encoded = try JSONEncoder().encode([htmlBlock, videoBlock])
        let decoded = try JSONDecoder().decode([MessageBlock].self, from: encoded)
        XCTAssertEqual(decoded, [htmlBlock, videoBlock])

        // Invalid work block (ownerRevision 0) degrades safely to .unsupported instead of crashing decoding.
        let badJSON = #"[{"kind":"work","contentRef":"work:11","ownerRevision":0,"title":"坏卡","mediaKind":"html"}]"#.data(using: .utf8)!
        let degraded = try JSONDecoder().decode([MessageBlock].self, from: badJSON)
        XCTAssertEqual(degraded, [.unsupported(title: "坏卡")])
    }

    func testGatewayClientWorksListDetailContentRangeAndAnnotations() async throws {
        let client = makeClient()

        PR2StubProtocol.enqueue(status: 200, json: """
        {
          "works": [
            {
              "contentRef": "\(htmlRef)",
              "ownerRevision": 6,
              "currentOwnerRevision": 6,
              "title": "信息架构稿",
              "kind": "html",
              "mime": "text/html",
              "threadId": "thread_demo_main",
              "threadTitle": "主线",
              "cat": { "id": "opus55", "name": "宪宪", "model": "Opus 5.5" },
              "updatedAt": 1797610000000
            }
          ],
          "nextCursor": "cur_2",
          "complete": false
        }
        """)
        let page = try await client.works(filter: .placed, cursor: "cur_1", query: "架构")
        XCTAssertEqual(page.works.count, 1)
        XCTAssertEqual(page.works[0].kind, .html)
        XCTAssertEqual(page.nextCursor, "cur_2")
        XCTAssertFalse(page.complete)

        PR2StubProtocol.enqueue(status: 200, json: """
        {
          "work": {
            "contentRef": "\(vidRef)",
            "title": "录屏",
            "kind": "video",
            "mime": "video/mp4",
            "ownerRevision": 2,
            "currentOwnerRevision": 3,
            "revisions": [1, 2, 3],
            "threadId": "thread_demo_child",
            "threadTitle": "施工线",
            "coverSrc": "/v1/media?u=cover",
            "contentUrl": "/v1/works/\(vidRef)/content?revision=2",
            "updatedAt": 1797610000000
          }
        }
        """)
        let detail = try await client.workDetail(vidRef, revision: 2, threadId: "thread_demo_child", kind: .video)
        XCTAssertEqual(detail.revisions, [1, 2, 3])
        XCTAssertEqual(detail.ownerRevision, 2)
        XCTAssertEqual(detail.currentOwnerRevision, 3)

        PR2StubProtocol.enqueue(
            status: 206,
            body: Data("abcdefghij".utf8),
            headers: ["Content-Type": "video/mp4", "Content-Range": "bytes 0-9/62"]
        )
        let (slice, http) = try await client.workContent(vidRef, revision: 2, threadId: "thread_demo_child", kind: .video, range: "bytes=0-9")
        XCTAssertEqual(http.statusCode, 206)
        XCTAssertEqual(String(decoding: slice, as: UTF8.self), "abcdefghij")

        PR2StubProtocol.enqueue(status: 200, json: """
        { "reviewId": null, "revision": null, "authorCatId": null, "annotations": [] }
        """)
        let readAnn = try await client.workAnnotations(htmlRef, revision: 6, threadId: "thread_demo_main", kind: .html)
        XCTAssertNil(readAnn.reviewId)
        XCTAssertTrue(readAnn.annotations.isEmpty)

        PR2StubProtocol.enqueue(status: 201, json: """
        {
          "reviewId": "rev_1",
          "revision": 2,
          "annotation": {
            "id": "ann_1",
            "index": 1,
            "body": "字号放大一点",
            "quote": "第一段文字",
            "prefix": "前文",
            "suffix": "后文",
            "ownerRevision": 6,
            "authorName": "我",
            "authorKind": "human",
            "createdAt": 1797610001000,
            "resolved": false
          },
          "annotations": [
            {
              "id": "ann_1",
              "index": 1,
              "body": "字号放大一点",
              "quote": "第一段文字",
              "ownerRevision": 6,
              "authorName": "我",
              "authorKind": "human",
              "createdAt": 1797610001000,
              "resolved": false
            }
          ]
        }
        """)
        let created = try await client.createWorkAnnotation(
            htmlRef,
            revision: 6,
            threadId: "thread_demo_main",
            kind: .html,
            quote: "第一段文字",
            prefix: "前文",
            suffix: "后文",
            body: "字号放大一点",
            operationId: "op_123"
        )
        XCTAssertEqual(created.reviewId, "rev_1")
        XCTAssertEqual(created.annotation?.index, 1)
        XCTAssertEqual(created.annotations.count, 1)

        let sent = PR2StubProtocol.recorded
        XCTAssertEqual(sent.count, 5)
        XCTAssertEqual(sent[0].path, "/v1/works")
        XCTAssertTrue(sent[0].query?.contains("filter=placed") == true)
        XCTAssertTrue(sent[0].query?.contains("cursor=cur_1") == true)
        XCTAssertTrue(sent[1].query?.contains("threadId=thread_demo_child") == true)
        XCTAssertTrue(sent[1].query?.contains("kind=video") == true)
        XCTAssertTrue(sent[2].query?.contains("threadId=thread_demo_child") == true)
        XCTAssertTrue(sent[2].query?.contains("kind=video") == true)
        XCTAssertEqual(sent[2].headers["Range"], "bytes=0-9")
        XCTAssertEqual(sent[2].headers["Accept"], "*/*")
        XCTAssertEqual(sent[4].method, "POST")
        let bodyObj = try JSONSerialization.jsonObject(with: sent[4].body) as? [String: Any]
        XCTAssertEqual(bodyObj?["operationId"] as? String, "op_123")
        XCTAssertEqual(bodyObj?["quote"] as? String, "第一段文字")
        XCTAssertEqual(bodyObj?["body"] as? String, "字号放大一点")
    }

    func testGatewayClientRenameConversationAndTasksLifecycle() async throws {
        let client = makeClient()

        PR2StubProtocol.enqueue(status: 200, json: """
        {
          "conversation": {
            "id": "thread_demo_main",
            "title": "新标题",
            "status": { "kind": "idle", "text": "空闲" }
          }
        }
        """)
        let renamed = try await client.renameConversation("thread_demo_main", title: "新标题")
        XCTAssertEqual(renamed.title, "新标题")

        PR2StubProtocol.enqueue(status: 200, json: """
        {
          "tasks": [
            {
              "id": "task_1",
              "title": "手机看图发图",
              "plan": "聊天里能看图和作品卡",
              "status": "awaiting_review",
              "statusLabel": "等你看",
              "updatedAt": 1797610000000,
              "threadId": "thread_demo_main",
              "targetThreadId": "thread_demo_child",
              "targetThreadTitle": "施工 C",
              "isEntrusted": true
            }
          ]
        }
        """)
        let tasks = try await client.conversationTasks("thread_demo_main")
        XCTAssertEqual(tasks.count, 1)
        XCTAssertEqual(tasks[0].status, .awaitingReview)
        XCTAssertEqual(tasks[0].targetThreadId, "thread_demo_child")

        let taskDetailJSON = { (status: String, title: String, canAccept: Bool) in
            """
            {
              "task": {
                "id": "task_1",
                "title": "\(title)",
                "plan": "聊天里能看图和作品卡",
                "status": "\(status)",
                "statusLabel": "等你看",
                "updatedAt": 1797610000000,
                "threadId": "thread_demo_main",
                "targetThreadId": "thread_demo_child",
                "targetThreadTitle": "施工 C",
                "isEntrusted": true,
                "steps": [
                  { "title": "完成网关", "status": "done" },
                  { "title": "请确认录屏效果", "status": "doing", "note": "需要你确认" }
                ],
                "works": [],
                "canAccept": \(canAccept ? "true" : "false"),
                "canStop": \(status == "done" || status == "cancelled" ? "false" : "true"),
                "entrustedRevision": 4
              }
            }
            """
        }

        PR2StubProtocol.enqueue(status: 200, json: taskDetailJSON("awaiting_review", "手机看图发图", true))
        let detail = try await client.taskDetail("task_1")
        XCTAssertEqual(detail.steps.count, 2)
        XCTAssertTrue(detail.canAccept)
        XCTAssertEqual(detail.entrustedRevision, 4)

        PR2StubProtocol.enqueue(status: 200, json: taskDetailJSON("awaiting_review", "看图发图 v2", true))
        let renamedTask = try await client.renameTask("task_1", title: "看图发图 v2")
        XCTAssertEqual(renamedTask.title, "看图发图 v2")

        PR2StubProtocol.enqueue(status: 200, json: taskDetailJSON("done", "看图发图 v2", false))
        let accepted = try await client.acceptTask("task_1", expectedRevision: 4, decisionId: "11111111-1111-4111-8111-111111111111")
        XCTAssertEqual(accepted.status, .done)
        XCTAssertFalse(accepted.canAccept)

        let stoppedJSON = """
        {
          "task": {
            "id": "task_1",
            "title": "看图发图 v2",
            "plan": "聊天里能看图和作品卡",
            "status": "cancelled",
            "statusLabel": "已停下",
            "updatedAt": 1797610000000,
            "threadId": "thread_demo_main",
            "targetThreadId": "thread_demo_child",
            "targetThreadTitle": "施工 C",
            "isEntrusted": true,
            "steps": [],
            "works": [],
            "threadWorks": [],
            "canAccept": false,
            "canStop": false,
            "entrustedRevision": 5
          },
          "stopOutcome": {
            "kind": "entrusted_cancelled",
            "executionStopState": "not_stopped",
            "executionStopReasonCode": "terminal_binding_still_active"
          }
        }
        """
        PR2StubProtocol.enqueue(status: 200, json: stoppedJSON)
        let stopped = try await client.stopTask(
            "task_1",
            reason: "换方案",
            expectedRevision: 4,
            decisionId: "22222222-2222-4222-8222-222222222222"
        )
        XCTAssertEqual(stopped.task.status, .cancelled)
        XCTAssertEqual(stopped.stopOutcome?.kind, "entrusted_cancelled")
        XCTAssertEqual(stopped.stopOutcome?.executionStopState, .notStopped)

        let sent = PR2StubProtocol.recorded
        XCTAssertEqual(sent.map(\.method), ["PATCH", "GET", "GET", "PATCH", "POST", "POST"])
        XCTAssertEqual(sent.map(\.path), [
            "/v1/conversations/thread_demo_main",
            "/v1/conversations/thread_demo_main/tasks",
            "/v1/tasks/task_1",
            "/v1/tasks/task_1",
            "/v1/tasks/task_1/accept",
            "/v1/tasks/task_1/stop",
        ])
        let acceptObj = try JSONSerialization.jsonObject(with: sent[4].body) as? [String: Any]
        XCTAssertEqual(acceptObj?["expectedRevision"] as? Int, 4)
        XCTAssertEqual(acceptObj?["decisionId"] as? String, "11111111-1111-4111-8111-111111111111")
        let stopObj = try JSONSerialization.jsonObject(with: sent[5].body) as? [String: Any]
        XCTAssertEqual(stopObj?["expectedRevision"] as? Int, 4)
        XCTAssertEqual(stopObj?["decisionId"] as? String, "22222222-2222-4222-8222-222222222222")
        XCTAssertEqual(stopObj?["reason"] as? String, "换方案")
    }

    func testAnnotationSubmissionDraftLocksDuringDelayedSubmitAndRotatesOperationIdOnEdit() async {
        var draft = AnnotationSubmissionDraft(text: "first", operationId: "op-initial")
        guard let firstSubmit = draft.beginSubmit() else {
            XCTFail("expected submit payload")
            return
        }
        XCTAssertEqual(firstSubmit.body, "first")
        XCTAssertEqual(firstSubmit.operationId, "op-initial")
        XCTAssertTrue(draft.submitting)

        // Delayed response in flight: editing text MUST be rejected so late typing is never dropped on dismiss.
        let acceptedLateEdit = draft.setText("first and second")
        XCTAssertFalse(acceptedLateEdit)
        XCTAssertEqual(draft.text, "first")

        // Simulate async delay then failure -> unlocks editing with text intact.
        try? await Task.sleep(for: .milliseconds(30))
        draft.finishFailure()
        XCTAssertFalse(draft.submitting)

        // Retrying the exact same text reuses the same operationId so gateway can recover a lost 201.
        guard let retrySame = draft.beginSubmit() else {
            XCTFail("expected retry payload")
            return
        }
        XCTAssertEqual(retrySame.operationId, "op-initial")
        draft.finishFailure()

        // Editing text after failure rotates operationId so modified content never collides as operation_reused.
        XCTAssertTrue(draft.setText("first and second", newOperationId: { "op-edited" }))
        XCTAssertEqual(draft.text, "first and second")
        XCTAssertEqual(draft.operationId, "op-edited")
        guard let secondSubmit = draft.beginSubmit() else {
            XCTFail("expected edited submit payload")
            return
        }
        XCTAssertEqual(secondSubmit.body, "first and second")
        XCTAssertEqual(secondSubmit.operationId, "op-edited")
        draft.finishSuccess()
    }

    func testEntrustedDecisionAttemptReusesOnSameRevisionAndRotatesOnNewRevision() {
        var attempt = EntrustedDecisionAttempt()
        var seq = 0
        let nextId = { () -> String in
            seq += 1
            return "00000000-0000-4000-8000-00000000000\(seq)"
        }
        let t1 = attempt.token(for: 3, newId: nextId)
        let t2 = attempt.token(for: 3, newId: nextId)
        XCTAssertEqual(t1, t2)
        XCTAssertEqual(t1, "00000000-0000-4000-8000-000000000001")

        // Task advances from rev 3 -> rev 4: must mint a brand new decisionId.
        let t3 = attempt.token(for: 4, newId: nextId)
        XCTAssertNotEqual(t3, t1)
        XCTAssertEqual(t3, "00000000-0000-4000-8000-000000000002")
        XCTAssertNil(attempt.token(for: nil, newId: nextId))
    }
}
