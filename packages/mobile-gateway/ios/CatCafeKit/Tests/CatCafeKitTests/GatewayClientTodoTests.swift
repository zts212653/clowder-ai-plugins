import Foundation
import XCTest
@testable import CatCafeKit

private final class TodoStubProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var handler: ((URLRequest) throws -> (Int, [String: String], Data))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.unknown))
            return
        }
        do {
            let (status, headers, body) = try handler(request)
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: status,
                httpVersion: "HTTP/1.1",
                headerFields: headers
            )!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: body)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

final class GatewayClientTodoTests: XCTestCase {
    private func makeClient() -> GatewayClient {
        let endpoint = GatewayEndpoint(
            host: nil,
            ip: "127.0.0.1",
            port: 8443,
            fingerprint: "aa:bb"
        )
        return GatewayClient(endpoint: endpoint, deviceKey: "demo-key", protocolClasses: [TodoStubProtocol.self])
    }

    override func tearDown() {
        TodoStubProtocol.handler = nil
        super.tearDown()
    }

    func testShellCopyFetchHandles200And304And404() async throws {
        let client = makeClient()
        var seenIfNoneMatch: String?
        TodoStubProtocol.handler = { req in
            seenIfNoneMatch = req.value(forHTTPHeaderField: "If-None-Match")
            if seenIfNoneMatch == "\"v1\"" {
                return (304, ["ETag": "\"v1\""], Data())
            }
            if req.url?.path == "/v1/ui/shell-copy" {
                let body = """
                {"v":1,"version":"v1","entries":{"mailboxV2Copy.title":{"parameters":[],"zh":{"op":"literal","value":"待办"},"en":{"op":"literal","value":"To-do"}}}}
                """
                return (200, ["ETag": "\"v1\"", "Content-Type": "application/json"], Data(body.utf8))
            }
            return (404, [:], Data())
        }

        let first = try await client.fetchShellCopy()
        guard case .updated(let table, let etag) = first else {
            return XCTFail("Expected .updated, got \(first)")
        }
        XCTAssertEqual(table.version, "v1")
        XCTAssertEqual(etag, "\"v1\"")

        let second = try await client.fetchShellCopy(ifNoneMatch: "\"v1\"")
        guard case .notModified = second else {
            return XCTFail("Expected .notModified, got \(second)")
        }
        XCTAssertEqual(seenIfNoneMatch, "\"v1\"")

        TodoStubProtocol.handler = { _ in (404, [:], Data("{\"error\":\"not found\"}".utf8)) }
        let older = try await client.fetchShellCopy()
        guard case .unavailable = older else {
            return XCTFail("Expected .unavailable on 404, got \(older)")
        }
    }

    func testApprovalHistoryPagePreserves503Preparing() async throws {
        let client = makeClient()
        TodoStubProtocol.handler = { req in
            XCTAssertEqual(req.url?.path, "/v1/approval-hub/settled/page")
            return (503, ["Content-Type": "application/json"], Data("{\"code\":\"APPROVAL_HISTORY_PREPARING\"}".utf8))
        }
        let result = try await client.fetchApprovalHistoryPage(limit: 30)
        guard case .preparing = result else {
            return XCTFail("Expected .preparing, got \(result)")
        }
    }

    func testAttentionSSEEventDecodes() throws {
        let raw = SSEEvent(id: "42", event: "attention", data: "{\"snapshotVersion\":77,\"generatedAt\":1700000001000}")
        let decoded = try GatewayEvent(raw)
        guard case .attention(let ev) = decoded else {
            return XCTFail("Expected .attention, got \(decoded)")
        }
        XCTAssertEqual(ev.snapshotVersion, 77)
        XCTAssertEqual(ev.generatedAt, 1700000001000)
    }

    func testHandledMentionsPaginationAndRestoreCalls() async throws {
        let client = makeClient()
        var capturedQueries: [String] = []
        var capturedRestorePath: String?
        TodoStubProtocol.handler = { req in
            if req.url?.path == "/v1/todo/history/mentions" {
                capturedQueries.append(req.url?.query ?? "")
                let body = "{\"items\":[],\"page\":{\"offset\":20,\"limit\":20,\"hasMore\":false},\"totalCount\":21}"
                return (200, ["Content-Type": "application/json"], Data(body.utf8))
            }
            if req.httpMethod == "POST", req.url?.path == "/v1/todo/history/mentions/restore" {
                capturedRestorePath = req.url?.path
                return (200, ["Content-Type": "application/json"], Data("{\"ok\":true,\"status\":\"restored\"}".utf8))
            }
            return (404, [:], Data())
        }

        let page2 = try await client.fetchHandledMentions(personalView: "visible", mentionPeriod: "handled", offset: 20, limit: 20)
        XCTAssertEqual(page2["page"]?["offset"]?.intValue, 20)
        XCTAssertTrue(capturedQueries.first?.contains("offset=20") == true)

        let restored = try await client.restoreHandledMention(threadId: "t-1", messageId: "m-1", expectedRevision: 3)
        XCTAssertEqual(capturedRestorePath, "/v1/todo/history/mentions/restore")
        XCTAssertEqual(restored["status"]?.stringValue, "restored")
    }
}
