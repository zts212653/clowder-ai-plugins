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
    /// The tunnel's hostname (`pub` in the pairing link). When set, the gateway is reached at `https://<it>` only,
    /// and its certificate (the tunnel's, publicly issued) is checked by the system instead of the fingerprint.
    public var publicHost: String?

    public init(host: String?, ip: String?, port: Int, fingerprint: String, publicHost: String? = nil) {
        self.host = host
        self.ip = ip
        self.port = port
        self.fingerprint = CertificatePin.normalize(fingerprint)
        self.publicHost = publicHost
    }

    /// The public hostname, when there is one.
    public var tunnelHost: String? {
        guard let publicHost, !publicHost.isEmpty else { return nil }
        return publicHost
    }

    /// What to call the Mac on screen.
    public var displayName: String {
        tunnelHost ?? host ?? ip ?? "Mac"
    }

    /// Base URLs in the order to try them: the tunnel alone when there is one; otherwise the IP, then the `.local` name.
    public var baseURLs: [URL] {
        if let tunnelHost {
            var components = URLComponents()
            components.scheme = "https"
            components.host = tunnelHost
            return components.url.map { [$0] } ?? []
        }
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

    /// A plain lowercase DNS name with at least one dot, its last label starting with a letter (not an IP).
    static func isHostname(_ text: String) -> Bool {
        guard (1...253).contains(text.count) else { return false }
        let labels = text.split(separator: ".", omittingEmptySubsequences: false)
        guard labels.count >= 2, let last = labels.last, last.first?.isLetter == true else { return false }
        return labels.allSatisfy { label in
            (1...63).contains(label.count)
                && label.first != "-" && label.last != "-"
                && label.allSatisfy { ("a"..."z").contains($0) || ("0"..."9").contains($0) || $0 == "-" }
        }
    }
}

/// The QR payload: `catcafe://pair?v=1&h=<mac>.local&ip=<lan-ip>&p=<port>&fp=<sha256-hex>&c=<code>`,
/// or with `pub=<tunnel-hostname>` in place of `h` and `ip` when the gateway is behind a tunnel.
public struct PairingLink: Hashable, Sendable {
    public var endpoint: GatewayEndpoint
    public var code: String

    public enum ParseError: Error, Equatable, Sendable {
        case notAPairingLink
        case unsupportedVersion(String)
        case missingField(String)
        case badPort
        case badFingerprint
        case badPublicHost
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
        let publicHost = query["pub"]?.lowercased()
        if let publicHost, !GatewayEndpoint.isHostname(publicHost) { throw ParseError.badPublicHost }
        guard query["h"] != nil || query["ip"] != nil || publicHost != nil else { throw ParseError.missingField("h/ip") }
        guard let portText = query["p"] else { throw ParseError.missingField("p") }
        guard let port = Int(portText), (1...65535).contains(port) else { throw ParseError.badPort }
        guard let fp = query["fp"] else { throw ParseError.missingField("fp") }
        let fingerprint = CertificatePin.normalize(fp)
        guard CertificatePin.isValidFingerprint(fingerprint) else { throw ParseError.badFingerprint }
        guard let code = query["c"] else { throw ParseError.missingField("c") }

        self.endpoint = GatewayEndpoint(host: query["h"], ip: query["ip"], port: port, fingerprint: fingerprint, publicHost: publicHost)
        self.code = code
    }
}
