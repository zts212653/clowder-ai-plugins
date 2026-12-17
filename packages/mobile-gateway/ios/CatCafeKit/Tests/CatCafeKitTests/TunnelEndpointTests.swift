import Foundation
import Security
import XCTest
@testable import CatCafeKit

/// The gateway behind a Cloudflare tunnel: the pairing link names the tunnel's hostname, the app talks to it alone,
/// and its publicly issued certificate is checked by the system while every other host stays pinned.
final class TunnelEndpointTests: XCTestCase {
    private let fp = String(repeating: "ab", count: 32)

    func testATunnelLinkIsReachedAtItsHostnameAlone() throws {
        let link = try PairingLink(parsing: "catcafe://pair?v=1&pub=Mobile.Example.com&p=48124&fp=\(fp)&c=K7Q2")
        XCTAssertEqual(link.endpoint.publicHost, "mobile.example.com")
        XCTAssertEqual(link.endpoint.tunnelHost, "mobile.example.com")
        XCTAssertEqual(link.endpoint.baseURLs.map(\.absoluteString), ["https://mobile.example.com"])
        XCTAssertEqual(link.endpoint.displayName, "mobile.example.com")
        XCTAssertEqual(link.code, "K7Q2")
    }

    func testATunnelHostnameWinsOverLanAddressesInTheSameLink() throws {
        let link = try PairingLink(parsing: "catcafe://pair?v=1&h=home-mac.local&ip=192.168.1.20&pub=mobile.example.com&p=48124&fp=\(fp)&c=x")
        XCTAssertEqual(link.endpoint.baseURLs.map(\.absoluteString), ["https://mobile.example.com"])
    }

    func testAPublicHostThatIsNotAPlainDnsNameIsRefused() {
        for bad in ["192.168.1.20", "mobile", "a%20b.example.com", "-x.example.com", "mobile.example.com:443", "mobile.example.com/v1", "m%C3%BC.example.com"] {
            XCTAssertThrowsError(try PairingLink(parsing: "catcafe://pair?v=1&pub=\(bad)&p=1&fp=\(fp)&c=x"), bad) {
                XCTAssertEqual($0 as? PairingLink.ParseError, .badPublicHost, bad)
            }
        }
    }

    func testAPairingSavedBeforeTunnelsStillReadsAndKeepsItsLanAddresses() throws {
        let saved = #"{"host":"home-mac.local","ip":"192.168.1.20","port":48124,"fingerprint":"\#(fp)"}"#
        let endpoint = try JSONDecoder().decode(GatewayEndpoint.self, from: Data(saved.utf8))
        XCTAssertNil(endpoint.publicHost)
        XCTAssertNil(endpoint.tunnelHost)
        XCTAssertEqual(endpoint.baseURLs.map(\.absoluteString), ["https://192.168.1.20:48124", "https://home-mac.local:48124"])
        let tunnel = GatewayEndpoint(host: nil, ip: nil, port: 48124, fingerprint: fp, publicHost: "mobile.example.com")
        XCTAssertEqual(try JSONDecoder().decode(GatewayEndpoint.self, from: JSONEncoder().encode(tunnel)), tunnel)
    }

    // MARK: Trust

    /// A throwaway self-signed certificate (CN=pin-test), only for building server-trust challenges.
    private static let certificateDER = Data(base64Encoded: "MIIBfjCCASOgAwIBAgIUTzu8HuNcs5La8keGmJ2ci5+9QF8wCgYIKoZIzj0EAwIwEzERMA8GA1UEAwwIcGluLXRlc3QwIBcNMjYxMjE3MTYyNjM3WhgPMjEyNjExMjMxNjI2MzdaMBMxETAPBgNVBAMMCHBpbi10ZXN0MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE4X20jt2DXRPQh8s2KahjG7022Z0QR4odHGJtiEe3BlT6UUFeqot2mdF+KB92EWIljN4YxhbKuCECFBCVIGNQL6NTMFEwHQYDVR0OBBYEFPiyTmxg4DhUL22tjpgONs/6ynIyMB8GA1UdIwQYMBaAFPiyTmxg4DhUL22tjpgONs/6ynIyMA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSQAwRgIhAKMi+nVt43ip813w2SrsIbM1Rg99AsB3b5ArisdtvcyoAiEAwtJ7DTZlzZ7qoanacrTIpOtmseW63nmk8Td1IZgkc88=")!

    private final class ServerTrustSpace: URLProtectionSpace, @unchecked Sendable {
        let trust: SecTrust
        init(host: String, trust: SecTrust) {
            self.trust = trust
            super.init(host: host, port: 443, protocol: "https", realm: nil, authenticationMethod: NSURLAuthenticationMethodServerTrust)
        }
        required init?(coder: NSCoder) { fatalError("unused") }
        override var serverTrust: SecTrust? { trust }
    }

    private final class NoSender: NSObject, URLAuthenticationChallengeSender {
        func use(_ credential: URLCredential, for challenge: URLAuthenticationChallenge) {}
        func continueWithoutCredential(for challenge: URLAuthenticationChallenge) {}
        func cancel(_ challenge: URLAuthenticationChallenge) {}
    }

    private func challenge(host: String) throws -> URLAuthenticationChallenge {
        let certificate = try XCTUnwrap(SecCertificateCreateWithData(nil, Self.certificateDER as CFData))
        var trust: SecTrust?
        XCTAssertEqual(SecTrustCreateWithCertificates(certificate, SecPolicyCreateSSL(true, host as CFString), &trust), errSecSuccess)
        let space = ServerTrustSpace(host: host, trust: try XCTUnwrap(trust))
        return URLAuthenticationChallenge(protectionSpace: space, proposedCredential: nil, previousFailureCount: 0, failureResponse: nil, error: nil, sender: NoSender())
    }

    private var certificateFingerprint: String {
        CertificatePin.sha256Hex(Self.certificateDER)
    }

    func testTheTunnelHostIsLeftToTheSystemWhileOtherHostsStayPinned() throws {
        let delegate = PinnedTrustDelegate(expectedFingerprint: fp, systemTrustedHost: "Mobile.Example.com")
        XCTAssertEqual(delegate.evaluate(try challenge(host: "mobile.example.com")).0, .performDefaultHandling)
        XCTAssertEqual(delegate.evaluate(try challenge(host: "MOBILE.example.com")).0, .performDefaultHandling)
        // Any other host still has to present the paired certificate.
        XCTAssertEqual(delegate.evaluate(try challenge(host: "192.168.1.20")).0, .cancelAuthenticationChallenge)
        XCTAssertTrue(delegate.lastHandshakeMismatched(host: "192.168.1.20"))
        XCTAssertEqual(delegate.evaluate(try challenge(host: "other.example.com")).0, .cancelAuthenticationChallenge)
    }

    func testWithoutATunnelNoHostIsLeftToTheSystem() throws {
        let pinned = PinnedTrustDelegate(expectedFingerprint: fp)
        XCTAssertEqual(pinned.evaluate(try challenge(host: "mobile.example.com")).0, .cancelAuthenticationChallenge)
        let matching = PinnedTrustDelegate(expectedFingerprint: certificateFingerprint)
        XCTAssertEqual(matching.evaluate(try challenge(host: "192.168.1.20")).0, .useCredential)
    }
}
