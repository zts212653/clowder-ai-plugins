import Foundation

/// The home the app shows while the owner's actions cross reads (PROTOCOL.md, "What the app shows
/// while the owner's actions cross reads"). It keeps the gateway's newest home, by `version`, and the
/// actions that have not settled; the shown home and the cached one are always computed from them.
///
/// Homes are ordered by the gateway's run (a random id per start) and the version within it, never by a
/// clock. An action is confirmed only by a home built after its write: a home of the same run with a
/// higher version, or of a run that started later. Nothing else counts.
/// - Not now on its way hides its items; once it went through they stay hidden until confirmed, and
///   show again if a later home lists them (three days on). When it failed, nothing is put back: the
///   items show as the newest home lists them, or not at all.
/// - Pin actions are kept per conversation in the order asked (the app writes them one at a time);
///   each is kept until it fails or is confirmed, and the conversation shows the newest one kept.
public struct HomeLedger: Sendable {
    /// The gateway's newest home as it sent it, with later status events applied.
    public private(set) var server: HomeResponse?
    private var onTheirWay: Set<String> = []
    /// Where a write sits: the run that answered it and its version there.
    private struct Stamp: Sendable {
        let run: String
        let version: Int64
    }
    /// Not now that went through: item id → that write.
    private var putOff: [String: Stamp] = [:]
    private struct PinAction: Sendable {
        let action: Int
        let pinned: Bool
        /// The write once it went through; nil while on its way.
        var written: Stamp?
    }
    /// Runs in the order their first home arrived; a run left behind never comes back.
    private var runs: [String] = []
    private var pins: [String: [PinAction]] = [:]
    private var lastAction = 0

    public init(server: HomeResponse? = nil) {
        self.server = server
        if let server { runs = [server.run] }
    }

    /// A home from the gateway. False when it was built before the one in hand (a read that
    /// answers late, an event overtaken), and so not used.
    @discardableResult
    public mutating func receive(_ fresh: HomeResponse) -> Bool {
        if let server {
            if fresh.run == server.run, fresh.version <= server.version { return false }
            if fresh.run != server.run, runs.contains(fresh.run) { return false } // a run already left behind
        }
        if !runs.contains(fresh.run) { runs.append(fresh.run) }
        server = fresh
        confirm(by: fresh)
        return true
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

    /// This home was built after the write: same run and a higher version, or a run that came later.
    private func shows(_ home: HomeResponse, _ write: Stamp) -> Bool {
        if home.run == write.run { return home.version > write.version }
        guard let homeIndex = runs.firstIndex(of: home.run), let writeIndex = runs.firstIndex(of: write.run) else { return false }
        return homeIndex > writeIndex
    }

    private mutating func confirm(by home: HomeResponse) {
        putOff = putOff.filter { !shows(home, $0.value) }
        pins = pins.compactMapValues { actions in
            let kept = actions.filter { action in !(action.written.map { shows(home, $0) } ?? false) }
            return kept.isEmpty ? nil : kept
        }
    }

    // MARK: Not now

    public mutating func begin(_ ids: some Sequence<String>) {
        onTheirWay.formUnion(ids)
    }

    /// Went through as the write of `version` in `run`.
    public mutating func succeeded(_ ids: some Sequence<String>, run: String, version: Int64) {
        let write = Stamp(run: run, version: version)
        for id in ids {
            onTheirWay.remove(id)
            if server.map({ !shows($0, write) }) ?? true { putOff[id] = write }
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

    /// Went through as the write of `version` in `run`.
    public mutating func pinSucceeded(_ id: String, action: Int, run: String, version: Int64) {
        guard let index = pins[id]?.firstIndex(where: { $0.action == action }) else { return }
        pins[id]![index].written = Stamp(run: run, version: version)
        if let server { confirm(by: server) }
    }

    public mutating func pinFailed(_ id: String, action: Int) {
        pins[id]?.removeAll { $0.action == action }
        if pins[id]?.isEmpty == true { pins[id] = nil }
    }
}
