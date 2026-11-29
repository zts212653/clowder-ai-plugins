import Foundation
import XCTest
@testable import CatCafeKit

final class PairingLinkTests: XCTestCase {
    private let fp = String(repeating: "ab", count: 32)

    func testParsesFullLinkAndOrdersIpBeforeHost() throws {
        let link = try PairingLink(parsing: "catcafe://pair?v=1&h=landy-mac.local&ip=192.168.1.20&p=8743&fp=\(fp)&c=K7Q2")
        XCTAssertEqual(link.code, "K7Q2")
        XCTAssertEqual(link.endpoint.port, 8743)
        XCTAssertEqual(link.endpoint.fingerprint, fp)
        XCTAssertEqual(link.endpoint.baseURLs.map(\.absoluteString), ["https://192.168.1.20:8743", "https://landy-mac.local:8743"])
    }

    func testAcceptsColonSeparatedUppercaseFingerprintAndWhitespace() throws {
        let colon = stride(from: 0, to: 64, by: 2).map { i -> String in
            let start = fp.index(fp.startIndex, offsetBy: i)
            return fp[start..<fp.index(start, offsetBy: 2)].uppercased()
        }.joined(separator: ":")
        let link = try PairingLink(parsing: "  catcafe://pair?v=1&h=m.local&p=9&fp=\(colon)&c=x \n")
        XCTAssertEqual(link.endpoint.fingerprint, fp)
        XCTAssertEqual(link.endpoint.baseURLs.map(\.absoluteString), ["https://m.local:9"])
    }

    func testIPv6IsBracketed() throws {
        let link = try PairingLink(parsing: "catcafe://pair?v=1&ip=fe80::1&p=8743&fp=\(fp)&c=x")
        XCTAssertEqual(link.endpoint.baseURLs.first?.host(), "fe80::1")
        XCTAssertTrue(link.endpoint.baseURLs.first?.absoluteString.contains("[fe80::1]") ?? false)
    }

    func testRejectsBadLinks() {
        XCTAssertThrowsError(try PairingLink(parsing: "https://example.com")) {
            XCTAssertEqual($0 as? PairingLink.ParseError, .notAPairingLink)
        }
        XCTAssertThrowsError(try PairingLink(parsing: "catcafe://pair?v=2&h=m.local&p=1&fp=\(fp)&c=x")) {
            XCTAssertEqual($0 as? PairingLink.ParseError, .unsupportedVersion("2"))
        }
        XCTAssertThrowsError(try PairingLink(parsing: "catcafe://pair?v=1&p=1&fp=\(fp)&c=x")) {
            XCTAssertEqual($0 as? PairingLink.ParseError, .missingField("h/ip"))
        }
        XCTAssertThrowsError(try PairingLink(parsing: "catcafe://pair?v=1&h=m.local&p=99999&fp=\(fp)&c=x")) {
            XCTAssertEqual($0 as? PairingLink.ParseError, .badPort)
        }
        XCTAssertThrowsError(try PairingLink(parsing: "catcafe://pair?v=1&h=m.local&p=1&fp=abc&c=x")) {
            XCTAssertEqual($0 as? PairingLink.ParseError, .badFingerprint)
        }
        XCTAssertThrowsError(try PairingLink(parsing: "catcafe://pair?v=1&h=m.local&p=1&fp=\(fp)")) {
            XCTAssertEqual($0 as? PairingLink.ParseError, .missingField("c"))
        }
    }

    func testSha256HexMatchesKnownVector() {
        XCTAssertEqual(CertificatePin.sha256Hex(Data("abc".utf8)),
                       "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    }
}
