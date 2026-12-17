import Foundation

/// `POST /v1/devices/watch`: a key of the watch's own, asked for by the paired phone.
public struct WatchKeyResponse: Codable, Hashable, Sendable {
    public var deviceId: String
    public var deviceKey: String

    public init(deviceId: String, deviceKey: String) {
        self.deviceId = deviceId
        self.deviceKey = deviceKey
    }
}

/// What the phone hands its watch over WatchConnectivity: where the gateway is (the same address and
/// pinned certificate the phone paired with) and the watch's own key. From then on the watch talks to
/// the gateway itself, without the phone.
public struct WatchHandoff: Codable, Hashable, Sendable {
    /// The key it travels under in the WatchConnectivity application context.
    public static let contextKey = "catcafe.watchHandoff.v1"

    public var gateway: PairedGateway
    public var deviceKey: String

    public init(gateway: PairedGateway, deviceKey: String) {
        self.gateway = gateway
        self.deviceKey = deviceKey
    }

    /// The phone's paired gateway with the watch's own device id and key in place of its own.
    public init(phone: PairedGateway, watchKey: WatchKeyResponse) {
        var gateway = phone
        gateway.deviceId = watchKey.deviceId
        self.init(gateway: gateway, deviceKey: watchKey.deviceKey)
    }

    public func context() throws -> [String: Any] {
        [Self.contextKey: try JSONEncoder().encode(self)]
    }

    /// Nil when the context carries no handoff (or one this build cannot read).
    public init?(context: [String: Any]) {
        guard let data = context[Self.contextKey] as? Data,
              let handoff = try? JSONDecoder().decode(Self.self, from: data)
        else { return nil }
        self = handoff
    }
}

/// The watch asking its phone for a key: it has none yet, or the gateway refused the one it had.
public enum WatchKeyRequest {
    public static let messageKey = "catcafe.watchWantsKey.v1"

    /// The message the watch sends. `refusedDeviceId` is the key the gateway refused, if any, so the
    /// phone does not hand the same one back.
    public static func message(refusedDeviceId: String?) -> [String: Any] {
        [messageKey: refusedDeviceId ?? ""]
    }

    /// Nil when the message is not a key request; otherwise the refused device id ("" for none).
    public static func refusedDeviceId(in message: [String: Any]) -> String? {
        message[messageKey] as? String
    }

    /// Whether the phone hands its watch a key without asking him: once per pairing of the phone
    /// (`handedFor`, the phone device id the watch last got a key for). After that a new key goes over only
    /// when he asks for it on the phone, so a watch key he turned off on the Mac stays off.
    public static func handsOverBySelf(handedFor: String?, phoneDeviceId: String) -> Bool {
        handedFor != phoneDeviceId
    }
}

/// The watch's ask for a key that does not go over by itself, kept on the phone until he answers it there:
/// the phone app may be closed before he opens it. Per pairing of the phone.
public struct WatchKeyAsks {
    private static let key = "catcafe.watchAskedFor.v1"
    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    public func record(phoneDeviceId: String) {
        defaults.set(phoneDeviceId, forKey: Self.key)
    }

    public func isPending(phoneDeviceId: String) -> Bool {
        defaults.string(forKey: Self.key) == phoneDeviceId
    }

    public func clear() {
        defaults.removeObject(forKey: Self.key)
    }
}
