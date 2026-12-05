import Foundation

/// The home the app shows while the owner's actions cross reads (PROTOCOL.md, "What the app shows
/// while the owner's actions cross reads"). It keeps the gateway's newest home, by `version`, and the
/// actions that have not settled; the shown home and the cached one are always computed from them.
///
/// An action is confirmed only by a home whose version is higher than the version its answer carried:
/// that home was built after the write. Nothing else counts.
/// - Not now on its way hides its items; once it went through they stay hidden until confirmed, and
///   show again if a later home lists them (three days on). When it failed, nothing is put back: the
///   items show as the newest home lists them, or not at all.
/// - Pin actions are kept per conversation in the order asked (the app writes them one at a time);
///   each is kept until it fails or is confirmed, and the conversation shows the newest one kept.
public struct HomeLedger: Sendable {
    /// The gateway's newest home as it sent it, with later status events applied.
    public private(set) var server: HomeResponse?
    private var onTheirWay: Set<String> = []
    /// Not now that went through: item id → the version of that write.
    private var putOff: [String: Int64] = [:]
    private struct PinAction: Sendable {
        let action: Int
        let pinned: Bool
        /// The version of the write once it went through; nil while on its way.
        var written: Int64?
    }
    private var pins: [String: [PinAction]] = [:]
    private var lastAction = 0
    /// After the gateway started again: the next home is used whatever its version.
    private var acceptAnyVersion = false

    public init(server: HomeResponse? = nil) {
        self.server = server
    }

    /// A home from the gateway. False when it was built before the one in hand (a read that
    /// answers late, an event overtaken), and so not used.
    @discardableResult
    public mutating func receive(_ fresh: HomeResponse) -> Bool {
        if !acceptAnyVersion, let server, server.version > 0, fresh.version <= server.version { return false }
        acceptAnyVersion = false
        server = fresh
        confirm(upTo: fresh.version)
        return true
    }

    /// The gateway started again or lost track (a `reset` event): its clock may have gone back.
    public mutating func forgetOrder() {
        acceptAnyVersion = true
    }

    public mutating func apply(status: ConversationStatus, to conversationId: String) {
        server?.apply(status: status, to: conversationId)
    }

    /// What the app shows: the newest home with every unsettled action applied.
    public var shown: HomeResponse? {
        compose(hiding: onTheirWay.union(putOff.keys), pins: pins.compactMapValues { $0.last?.pinned })
    }

    /// What the cache keeps: the newest home with the actions that went through applied, not the
    /// ones still on their way (if the app is closed meanwhile, their result is unknown).
    public var settled: HomeResponse? {
        compose(hiding: Set(putOff.keys), pins: pins.compactMapValues { $0.last { $0.written != nil }?.pinned })
    }

    private func compose(hiding: Set<String>, pins: [String: Bool]) -> HomeResponse? {
        guard var home = server else { return nil }
        home.removeWaiting(hiding)
        for (id, pinned) in pins { home.setHomePinned(pinned, for: id) }
        return home
    }

    /// A home of this version shows every write with a lower version.
    private mutating func confirm(upTo version: Int64) {
        putOff = putOff.filter { $0.value >= version }
        for id in pins.keys {
            pins[id]!.removeAll { ($0.written ?? .max) < version }
            if pins[id]!.isEmpty { pins[id] = nil }
        }
    }

    private var serverVersion: Int64 { server?.version ?? 0 }

    // MARK: Not now

    public mutating func begin(_ ids: some Sequence<String>) {
        onTheirWay.formUnion(ids)
    }

    /// Went through as the write of `version`.
    public mutating func succeeded(_ ids: some Sequence<String>, version: Int64) {
        for id in ids {
            onTheirWay.remove(id)
            if version >= serverVersion { putOff[id] = version }
        }
    }

    public mutating func failed(_ ids: some Sequence<String>) {
        onTheirWay.subtract(ids)
    }

    // MARK: Pins

    /// Starts a pin action; its number settles it later.
    public mutating func beginPin(_ id: String, _ pinned: Bool) -> Int {
        lastAction += 1
        pins[id, default: []].append(PinAction(action: lastAction, pinned: pinned, written: nil))
        return lastAction
    }

    /// Went through as the write of `version`.
    public mutating func pinSucceeded(_ id: String, action: Int, version: Int64) {
        guard let index = pins[id]?.firstIndex(where: { $0.action == action }) else { return }
        pins[id]![index].written = version
        confirm(upTo: serverVersion)
    }

    public mutating func pinFailed(_ id: String, action: Int) {
        pins[id]?.removeAll { $0.action == action }
        if pins[id]?.isEmpty == true { pins[id] = nil }
    }
}
