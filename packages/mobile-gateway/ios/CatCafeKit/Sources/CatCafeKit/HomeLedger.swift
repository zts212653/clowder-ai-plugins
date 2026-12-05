import Foundation

/// The home the app shows while the owner's actions cross reads (PROTOCOL.md, "What the app shows
/// while the owner's actions cross reads"). It keeps the gateway's newest home, by `version`, and the
/// actions that have not settled; the shown home and the cached one are always computed from them,
/// never patched by hand.
/// - Not now on its way hides its items; once it went through they stay hidden until a home no
///   longer lists them, and show again if a later home lists them (three days on). When it failed,
///   nothing is put back: the items show as the newest home lists them, or not at all.
/// - Each pin action has its own number; a conversation shows the newest action's ask until that
///   action fails or a home shows it. An older action's answer never settles a newer one.
public struct HomeLedger: Sendable {
    /// The gateway's newest home as it sent it, with later status events applied.
    public private(set) var server: HomeResponse?
    private var onTheirWay: Set<String> = []
    private var awaitingGone: Set<String> = []
    private struct Pin: Sendable {
        var action: Int
        var pinned: Bool
        var done: Bool
    }
    private var pins: [String: Pin] = [:]
    private var lastAction = 0

    public init(server: HomeResponse? = nil) {
        self.server = server
    }

    /// A home from the gateway. False when it was built before the one in hand (a read that
    /// answers late, an event overtaken), and so not used.
    @discardableResult
    public mutating func receive(_ fresh: HomeResponse) -> Bool {
        if let server, server.version > 0, fresh.version <= server.version { return false }
        server = fresh
        awaitingGone.formIntersection(fresh.waiting.map(\.id))
        for (id, pin) in pins where pin.done && Self.shows(fresh, id, pinned: pin.pinned) { pins[id] = nil }
        return true
    }

    public mutating func apply(status: ConversationStatus, to conversationId: String) {
        server?.apply(status: status, to: conversationId)
    }

    /// What the app shows: the newest home with every unsettled action applied.
    public var shown: HomeResponse? {
        compose(hiding: onTheirWay.union(awaitingGone), pins: pins.mapValues(\.pinned))
    }

    /// What the cache keeps: the newest home with the actions that went through applied, not the
    /// ones still on their way (if the app is closed meanwhile, their result is unknown).
    public var settled: HomeResponse? {
        compose(hiding: awaitingGone, pins: pins.filter(\.value.done).mapValues(\.pinned))
    }

    private func compose(hiding: Set<String>, pins: [String: Bool]) -> HomeResponse? {
        guard var home = server else { return nil }
        home.removeWaiting(hiding)
        for (id, pinned) in pins { home.setHomePinned(pinned, for: id) }
        return home
    }

    // MARK: Not now

    public mutating func begin(_ ids: some Sequence<String>) {
        onTheirWay.formUnion(ids)
    }

    public mutating func succeeded(_ ids: some Sequence<String>) {
        let done = Set(ids)
        onTheirWay.subtract(done)
        awaitingGone.formUnion(done.intersection(server?.waiting.map(\.id) ?? []))
    }

    public mutating func failed(_ ids: some Sequence<String>) {
        onTheirWay.subtract(ids)
    }

    // MARK: Pins

    /// Starts a pin action; its number settles it later.
    public mutating func beginPin(_ id: String, _ pinned: Bool) -> Int {
        lastAction += 1
        pins[id] = Pin(action: lastAction, pinned: pinned, done: false)
        return lastAction
    }

    public mutating func pinSucceeded(_ id: String, action: Int) {
        guard let pin = pins[id], pin.action == action else { return }
        if let server, !Self.shows(server, id, pinned: pin.pinned) {
            pins[id]?.done = true
        } else {
            pins[id] = nil
        }
    }

    public mutating func pinFailed(_ id: String, action: Int) {
        guard pins[id]?.action == action else { return }
        pins[id] = nil
    }

    /// The home shows this pin state for this conversation, or it is not a star there (nothing to hold).
    private static func shows(_ home: HomeResponse, _ id: String, pinned: Bool) -> Bool {
        home.stars.first { $0.id == id }.map { $0.homePinned == pinned } ?? true
    }
}
