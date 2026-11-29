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
        StubProtocol.answer(status: 200, body: #"{"conversationId":"thread_demo_learning","onHome":false}"#)
        let response = try await client().setHome("thread_demo_learning", onHome: false)
        XCTAssertEqual(response, SetHomeResponse(conversationId: "thread_demo_learning", onHome: false))

        StubProtocol.answer(status: 200, body: #"{"conversationId":"thread_demo_learning","onHome":true}"#)
        try await client().setHome("thread_demo_learning", onHome: true)

        let sent = StubProtocol.recorded
        XCTAssertEqual(sent.map(\.method), ["PUT", "PUT"])
        XCTAssertEqual(sent.map(\.path), ["/v1/conversations/thread_demo_learning/home", "/v1/conversations/thread_demo_learning/home"])
        XCTAssertEqual(sent.map(\.authorization), ["Bearer mgk_demo_key", "Bearer mgk_demo_key"])
        XCTAssertEqual(sent.map(\.contentType), ["application/json; charset=utf-8", "application/json; charset=utf-8"])
        XCTAssertEqual(try sent.map { try JSONDecoder().decode([String: Bool].self, from: $0.body) }, [["onHome": false], ["onHome": true]])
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
}

/// Answers every request with the queued status and body, and records what was sent.
final class StubProtocol: URLProtocol, @unchecked Sendable {
    struct Sent: Sendable {
        var method: String
        var path: String
        var authorization: String?
        var contentType: String?
        var body: Data
    }

    private struct Store {
        var answers: [(status: Int, body: Data)] = []
        var recorded: [Sent] = []
    }

    private static let store = OSAllocatedUnfairLock(initialState: Store())

    static func answer(status: Int, body: String) {
        store.withLock { $0.answers.append((status, Data(body.utf8))) }
    }

    static var recorded: [Sent] { store.withLock { $0.recorded } }

    static func reset() { store.withLock { $0 = Store() } }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let sent = Sent(
            method: request.httpMethod ?? "GET",
            path: request.url?.path ?? "",
            authorization: request.value(forHTTPHeaderField: "Authorization"),
            contentType: request.value(forHTTPHeaderField: "Content-Type"),
            body: request.httpBody ?? request.httpBodyStream.map(Self.readAll) ?? Data()
        )
        let answer = Self.store.withLock { store -> (status: Int, body: Data)? in
            store.recorded.append(sent)
            return store.answers.isEmpty ? nil : store.answers.removeFirst()
        }
        guard let answer, let url = request.url,
              let response = HTTPURLResponse(url: url, statusCode: answer.status, httpVersion: "HTTP/1.1",
                                             headerFields: ["Content-Type": "application/json"]) else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: answer.body)
        client?.urlProtocolDidFinishLoading(self)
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
