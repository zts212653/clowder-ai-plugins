import CryptoKit
import Foundation
import os
import Security

/// Certificate pinning by SHA-256 fingerprint of the leaf certificate (DER bytes).
/// The gateway's certificate is self-signed, so the system trust evaluation would
/// reject it; the fingerprint from the pairing QR code is the only thing trusted.
public enum CertificatePin {
    /// Lowercase hex without `:` or spaces, so `AB:CD…` from `openssl x509 -fingerprint` matches too.
    public static func normalize(_ fingerprint: String) -> String {
        fingerprint.lowercased().filter { $0.isHexDigit }
    }

    public static func isValidFingerprint(_ normalized: String) -> Bool {
        normalized.count == 64 && normalized.allSatisfy { $0.isHexDigit }
    }

    public static func sha256Hex(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    public static func fingerprint(of certificate: SecCertificate) -> String {
        sha256Hex(SecCertificateCopyData(certificate) as Data)
    }

    /// True when the leaf certificate the server presented has the expected fingerprint.
    public static func leafMatches(_ trust: SecTrust, expected: String) -> Bool {
        guard let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
              let leaf = chain.first
        else { return false }
        return fingerprint(of: leaf) == normalize(expected)
    }
}

/// URLSession delegate that accepts exactly one certificate. No trust-all path:
/// anything else is cancelled, and the host is remembered so the error can say why.
/// The one exception is the tunnel's hostname, whose publicly issued certificate the system checks as usual.
public final class PinnedTrustDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    public let expectedFingerprint: String
    /// Lowercased; challenges for exactly this host get the system's default evaluation.
    public let systemTrustedHost: String?
    private let mismatchedHosts = OSAllocatedUnfairLock(initialState: Set<String>())

    public init(expectedFingerprint: String, systemTrustedHost: String? = nil) {
        self.expectedFingerprint = CertificatePin.normalize(expectedFingerprint)
        self.systemTrustedHost = systemTrustedHost?.lowercased()
    }

    // `data(for:)` asks the session-level method; `bytes(for:)` (the SSE stream) asks the
    // task-level one and falls back to default trust when it is missing, so both answer.
    public func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        let (disposition, credential) = evaluate(challenge)
        completionHandler(disposition, credential)
    }

    public func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        let (disposition, credential) = evaluate(challenge)
        completionHandler(disposition, credential)
    }

    func evaluate(_ challenge: URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust
        else {
            return (.performDefaultHandling, nil)
        }
        let host = challenge.protectionSpace.host
        if let systemTrustedHost, host.lowercased() == systemTrustedHost {
            return (.performDefaultHandling, nil)
        }
        if CertificatePin.leafMatches(trust, expected: expectedFingerprint) {
            mismatchedHosts.withLock { _ = $0.remove(host) }
            return (.useCredential, URLCredential(trust: trust))
        }
        mismatchedHosts.withLock { _ = $0.insert(host) }
        return (.cancelAuthenticationChallenge, nil)
    }

    /// Whether the last TLS handshake with `host` presented a different certificate.
    public func lastHandshakeMismatched(host: String) -> Bool {
        mismatchedHosts.withLock { $0.contains(host) }
    }
}
