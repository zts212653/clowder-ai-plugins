import Foundation

/// Where the gateway on the owner's Mac listens, and which certificate it must present.
public struct GatewayEndpoint: Codable, Hashable, Sendable {
    /// `<mac-name>.local`
    public var host: String?
    /// LAN IP at pairing time; tried first.
    public var ip: String?
    public var port: Int
    /// SHA-256 of the gateway certificate (DER), lowercase hex without separators.
    public var fingerprint: String

    public init(host: String?, ip: String?, port: Int, fingerprint: String) {
        self.host = host
        self.ip = ip
        self.port = port
        self.fingerprint = CertificatePin.normalize(fingerprint)
    }

    /// Base URLs in the order to try them: the IP first, then the `.local` name.
    public var baseURLs: [URL] {
        var hosts: [String] = []
        for candidate in [ip, host] {
            guard let candidate, !candidate.isEmpty, !hosts.contains(candidate) else { continue }
            hosts.append(candidate)
        }
        return hosts.compactMap { host in
            var components = URLComponents()
            components.scheme = "https"
            if host.contains(":") {
                // IPv6 literal; a zone id (`%en0`) must be percent-encoded inside the brackets.
                components.percentEncodedHost = "[" + host.replacingOccurrences(of: "%", with: "%25") + "]"
            } else {
                components.host = host
            }
            components.port = port
            return components.url
        }
    }
}

/// The QR payload: `catcafe://pair?v=1&h=<mac>.local&ip=<lan-ip>&p=<port>&fp=<sha256-hex>&c=<code>`.
public struct PairingLink: Hashable, Sendable {
    public var endpoint: GatewayEndpoint
    public var code: String

    public enum ParseError: Error, Equatable, Sendable {
        case notAPairingLink
        case unsupportedVersion(String)
        case missingField(String)
        case badPort
        case badFingerprint
    }

    public init(endpoint: GatewayEndpoint, code: String) {
        self.endpoint = endpoint
        self.code = code
    }

    public init(parsing raw: String) throws {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let components = URLComponents(string: trimmed),
              components.scheme?.lowercased() == "catcafe",
              components.host?.lowercased() == "pair" || components.path.lowercased().hasSuffix("pair")
        else { throw ParseError.notAPairingLink }

        var query: [String: String] = [:]
        for item in components.queryItems ?? [] {
            if let value = item.value, !value.isEmpty { query[item.name] = value }
        }
        guard let version = query["v"] else { throw ParseError.missingField("v") }
        guard version == "1" else { throw ParseError.unsupportedVersion(version) }
        guard query["h"] != nil || query["ip"] != nil else { throw ParseError.missingField("h/ip") }
        guard let portText = query["p"] else { throw ParseError.missingField("p") }
        guard let port = Int(portText), (1...65535).contains(port) else { throw ParseError.badPort }
        guard let fp = query["fp"] else { throw ParseError.missingField("fp") }
        let fingerprint = CertificatePin.normalize(fp)
        guard CertificatePin.isValidFingerprint(fingerprint) else { throw ParseError.badFingerprint }
        guard let code = query["c"] else { throw ParseError.missingField("c") }

        self.endpoint = GatewayEndpoint(host: query["h"], ip: query["ip"], port: port, fingerprint: fingerprint)
        self.code = code
    }
}
