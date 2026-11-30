import Foundation
import Security

/// Generic-password Keychain storage for the device key.
public struct KeychainStore: Sendable {
    public let service: String

    public struct Failure: Error, Equatable, Sendable {
        public let status: OSStatus
    }

    public init(service: String) {
        self.service = service
    }

    private func baseQuery(_ account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }

    public func set(_ value: String, for account: String) throws {
        let data = Data(value.utf8)
        let update: [String: Any] = [kSecValueData as String: data]
        let status = SecItemUpdate(baseQuery(account) as CFDictionary, update as CFDictionary)
        if status == errSecItemNotFound {
            var add = baseQuery(account)
            add[kSecValueData as String] = data
            // Readable after the first unlock so a later background refresh can use it.
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            let addStatus = SecItemAdd(add as CFDictionary, nil)
            guard addStatus == errSecSuccess else { throw Failure(status: addStatus) }
        } else if status != errSecSuccess {
            throw Failure(status: status)
        }
    }

    public func get(_ account: String) throws -> String? {
        var query = baseQuery(account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw Failure(status: status) }
        return String(decoding: data, as: UTF8.self)
    }

    public func delete(_ account: String) throws {
        let status = SecItemDelete(baseQuery(account) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw Failure(status: status) }
    }
}

/// What the app remembers about the paired Mac. The device key lives in the
/// Keychain; the rest (no secrets) lives in UserDefaults.
public struct PairedGateway: Codable, Hashable, Sendable {
    public var endpoint: GatewayEndpoint
    public var deviceId: String
    public var ownerName: String
    public var pairedAt: EpochMs

    public init(endpoint: GatewayEndpoint, deviceId: String, ownerName: String, pairedAt: EpochMs) {
        self.endpoint = endpoint
        self.deviceId = deviceId
        self.ownerName = ownerName
        self.pairedAt = pairedAt
    }
}

public struct PairingStore: Sendable {
    private let keychain: KeychainStore
    private let defaultsKey = "catcafe.pairedGateway.v1"
    private let keyAccount = "deviceKey"

    public init(service: String = "ai.clowder.catcafe.gateway") {
        keychain = KeychainStore(service: service)
    }

    public func load() -> (gateway: PairedGateway, deviceKey: String)? {
        guard let data = UserDefaults.standard.data(forKey: defaultsKey),
              let gateway = try? JSONDecoder().decode(PairedGateway.self, from: data),
              let key = try? keychain.get(keyAccount)
        else { return nil }
        return (gateway, key)
    }

    public func save(_ gateway: PairedGateway, deviceKey: String) throws {
        try keychain.set(deviceKey, for: keyAccount)
        UserDefaults.standard.set(try JSONEncoder().encode(gateway), forKey: defaultsKey)
    }

    public func clear() {
        try? keychain.delete(keyAccount)
        UserDefaults.standard.removeObject(forKey: defaultsKey)
    }
}
