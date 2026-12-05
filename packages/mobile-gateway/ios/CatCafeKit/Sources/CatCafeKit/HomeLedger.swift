import Foundation

/// Which home the app shows while Not now requests and home reads cross. Three rules:
/// - A home the Mac computed earlier than the one in hand is not used (an old read that answers late).
/// - Items put off stay hidden while the request is on its way, and after it went through until a home
///   from the Mac no longer lists them; when the Mac lists them again after that (three days later),
///   they show.
/// - A failed Not now brings items back as the Mac's newest home lists them, and none it no longer lists.
/// Pins cross reads the same way: a pin on its way, or done but not yet seen in a home from the Mac,
/// shows as asked; a failed one shows what the Mac says.
public struct HomeLedger: Sendable {
    /// The Mac's newest home as it sent it, nothing hidden.
    public private(set) var server: HomeResponse?
    private var onTheirWay: Set<String> = []
    private var awaitingGone: Set<String> = []
    /// Pins asked for: on their way (`done` false) or gone through but not yet seen from the Mac.
    private var pins: [String: (pinned: Bool, done: Bool)] = [:]

    public init(server: HomeResponse? = nil) {
        self.server = server
    }

    /// A home from the Mac: what to show, or nil when it is older than the one in hand.
    public mutating func receive(_ fresh: HomeResponse) -> HomeResponse? {
        if let server, fresh.serverTime < server.serverTime { return nil }
        server = fresh
        awaitingGone.formIntersection(fresh.waiting.map(\.id))
        for (id, pin) in pins where pin.done && Self.shows(fresh, id, pinned: pin.pinned) { pins[id] = nil }
        return shown
    }

    /// The newest home with the items put off taken out.
    public var shown: HomeResponse? {
        guard var home = server else { return nil }
        home.removeWaiting(onTheirWay.union(awaitingGone))
        for (id, pin) in pins { home.setHomePinned(pin.pinned, for: id) }
        return home
    }

    public mutating func begin(_ ids: some Sequence<String>) {
        onTheirWay.formUnion(ids)
    }

    public mutating func succeeded(_ ids: some Sequence<String>) {
        let done = Set(ids)
        onTheirWay.subtract(done)
        awaitingGone.formUnion(done.intersection(server?.waiting.map(\.id) ?? []))
    }

    public mutating func beginPin(_ id: String, _ pinned: Bool) {
        pins[id] = (pinned, false)
    }

    public mutating func pinSucceeded(_ id: String) {
        guard let pin = pins[id] else { return }
        pins[id] = server.map { Self.shows($0, id, pinned: pin.pinned) } ?? true ? nil : (pin.pinned, true)
    }

    public mutating func pinFailed(_ id: String) {
        pins[id] = nil
    }

    /// The home shows this pin state for this conversation, or it is not a star there (nothing to hold).
    private static func shows(_ home: HomeResponse, _ id: String, pinned: Bool) -> Bool {
        home.stars.first { $0.id == id }.map { $0.homePinned == pinned } ?? true
    }

    /// The items to put back after a failed Not now: as the Mac's newest home lists them, in its order.
    public mutating func failed(_ ids: some Sequence<String>) -> [WaitingItem] {
        let back = Set(ids)
        onTheirWay.subtract(back)
        return server?.waiting.filter { back.contains($0.id) } ?? []
    }
}
