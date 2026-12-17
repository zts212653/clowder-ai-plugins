import Foundation

/// What the watch asks its gateway: the parts of `GatewayClient` the watch uses, so a test can stand in.
public protocol WatchGateway: Sendable {
    func readHome() async throws -> HomeResponse
    func stream(lastEventId: String?) -> AsyncThrowingStream<GatewayClient.StreamItem, Error>
    func setFocus(_ conversationId: String?) async throws
    func readConversation(_ id: String) async throws -> ConversationDetail
    func preview(_ id: String, text: String) async throws -> RoutingPreview
    func post(_ id: String, clientId: String, text: String, expectTo: [String]?, retry: Bool) async throws -> SendMessageResponse
    func fetch(_ relativePath: String) async throws -> Data
}

extension GatewayClient: WatchGateway {
    public func readHome() async throws -> HomeResponse {
        try await home().0
    }

    public func stream(lastEventId: String?) -> AsyncThrowingStream<StreamItem, Error> {
        events(lastEventId: lastEventId)
    }

    public func setFocus(_ conversationId: String?) async throws {
        try await focus(conversationId)
    }

    public func readConversation(_ id: String) async throws -> ConversationDetail {
        try await conversation(id).0
    }

    public func preview(_ id: String, text: String) async throws -> RoutingPreview {
        try await routingPreview(id, text: text)
    }

    public func post(_ id: String, clientId: String, text: String, expectTo: [String]?, retry: Bool) async throws -> SendMessageResponse {
        try await send(id, clientId: clientId, text: text, expectTo: expectTo, retry: retry)
    }

    public func fetch(_ relativePath: String) async throws -> Data {
        try await resource(relativePath)
    }
}

/// Where the watch keeps its key (the Keychain on a watch).
public protocol WatchKeyStore {
    func load() -> (gateway: PairedGateway, deviceKey: String)?
    func save(_ gateway: PairedGateway, deviceKey: String) throws
    func clear()
}

extension PairingStore: WatchKeyStore {}

/// How the watch gets its key from the phone (WatchConnectivity on a watch): handoffs come in through
/// `onHandoff`, on the main actor; `askForKey` asks the phone for one.
public protocol WatchKeyLink: AnyObject {
    var onHandoff: (@MainActor (WatchHandoff) -> Void)? { get set }
    func activate()
    func askForKey(refusedDeviceId: String?)
}

/// A tap on the wrist.
public enum WatchHaptic: Sendable {
    /// A cat answered his line.
    case notification
    case success
    case failure
}
