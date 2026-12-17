import Foundation
import XCTest
@testable import CatCafeKit

/// The phone asks the gateway for the watch's key and hands it over; all made up (public repository).
final class WatchHandoffTests: XCTestCase {
    private let endpoint = GatewayEndpoint(host: "mac.local", ip: "192.0.2.10", port: 8743, fingerprint: String(repeating: "ab", count: 32))

    override func tearDown() {
        StubProtocol.reset()
        super.tearDown()
    }

    func testPairWatchPostsTheNameWithThePhoneKey() async throws {
        StubProtocol.answer(status: 200, body: #"{"deviceId":"dev_watch01","deviceKey":"mgk_demo_watch"}"#)
        let client = GatewayClient(endpoint: endpoint, deviceKey: "mgk_demo_phone", protocolClasses: [StubProtocol.self])
        let key = try await client.pairWatch(deviceName: "Demo Watch")
        XCTAssertEqual(key, WatchKeyResponse(deviceId: "dev_watch01", deviceKey: "mgk_demo_watch"))
        let sent = StubProtocol.recorded
        XCTAssertEqual(sent.map(\.method), ["POST"])
        XCTAssertEqual(sent.map(\.path), ["/v1/devices/watch"])
        XCTAssertEqual(sent.map(\.authorization), ["Bearer mgk_demo_phone"])
        XCTAssertEqual(try JSONDecoder().decode([String: String].self, from: sent[0].body), ["deviceName": "Demo Watch"])
    }

    func testAWatchKeyIsRefusedLikeAnyGatewayError() async throws {
        StubProtocol.answer(status: 403, body: #"{"code":"phone_only","message":"Only a paired iPhone can pair a watch"}"#)
        let client = GatewayClient(endpoint: endpoint, deviceKey: "mgk_demo_watch", protocolClasses: [StubProtocol.self])
        do {
            _ = try await client.pairWatch(deviceName: "x")
            XCTFail("expected a refusal")
        } catch let error as GatewayError {
            XCTAssertEqual(error.code, "phone_only")
        }
    }

    func testTheHandoffCarriesThePhoneAddressWithTheWatchOwnIdAndKey() throws {
        let phone = PairedGateway(endpoint: endpoint, deviceId: "dev_phone01", ownerName: "Demo", pairedAt: 1_700_000_000_000)
        let handoff = WatchHandoff(phone: phone, watchKey: WatchKeyResponse(deviceId: "dev_watch01", deviceKey: "mgk_demo_watch"))
        XCTAssertEqual(handoff.gateway.endpoint, endpoint)
        XCTAssertEqual(handoff.gateway.deviceId, "dev_watch01")
        XCTAssertEqual(handoff.gateway.ownerName, "Demo")
        XCTAssertEqual(handoff.deviceKey, "mgk_demo_watch")

        let context = try handoff.context()
        XCTAssertEqual(WatchHandoff(context: context), handoff)
        XCTAssertNil(WatchHandoff(context: [:]))
        XCTAssertNil(WatchHandoff(context: [WatchHandoff.contextKey: Data("{}".utf8)]))
    }

    func testTheWatchKeyRequestSaysWhichKeyWasRefused() {
        XCTAssertEqual(WatchKeyRequest.refusedDeviceId(in: WatchKeyRequest.message(refusedDeviceId: nil)), "")
        XCTAssertEqual(WatchKeyRequest.refusedDeviceId(in: WatchKeyRequest.message(refusedDeviceId: "dev_watch01")), "dev_watch01")
        XCTAssertNil(WatchKeyRequest.refusedDeviceId(in: ["other": 1]))
    }

    func testAKeyGoesToTheWatchBySelfOncePerPairingOfThePhone() {
        XCTAssertTrue(WatchKeyRequest.handsOverBySelf(handedFor: nil, phoneDeviceId: "dev_phone01"), "never handed one")
        XCTAssertTrue(WatchKeyRequest.handsOverBySelf(handedFor: "dev_phone00", phoneDeviceId: "dev_phone01"), "the phone paired again since")
        XCTAssertFalse(WatchKeyRequest.handsOverBySelf(handedFor: "dev_phone01", phoneDeviceId: "dev_phone01"),
                       "handed already: a watch key he turned off stays off until he asks on the phone")
    }

    func testTheWatchAskStaysOnThePhoneUntilHeAnswersIt() throws {
        let suite = "WatchHandoffTests.asks"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        WatchKeyAsks(defaults: defaults).record(phoneDeviceId: "dev_phone01")
        let relaunched = WatchKeyAsks(defaults: defaults)
        XCTAssertTrue(relaunched.isPending(phoneDeviceId: "dev_phone01"), "the phone app was closed before he opened it")
        XCTAssertFalse(relaunched.isPending(phoneDeviceId: "dev_phone02"), "an ask from before the phone paired again")
        relaunched.clear()
        XCTAssertFalse(WatchKeyAsks(defaults: defaults).isPending(phoneDeviceId: "dev_phone01"))
    }
}
