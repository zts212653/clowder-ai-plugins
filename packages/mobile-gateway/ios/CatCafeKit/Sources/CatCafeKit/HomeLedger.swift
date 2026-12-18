import Foundation

/// The home the app shows while the owner's actions cross reads (PROTOCOL.md, "What the app shows
/// while the owner's actions cross reads"). It keeps the gateway's newest home, by `version`, and the
/// actions that have not settled; the shown home and the cached one are always computed from them.
///
/// Homes and writes are ordered by the gateway's run (its starts, counted) and then the version within
/// it, never by a clock or by when they arrived. An action is confirmed only by a home that orders above
/// its write: that home was built after it. Nothing else counts.
/// - Not now on its way hides its items; once it went through they stay hidden until confirmed, and
///   show again if a later home lists them (three days on). When it failed, nothing is put back: the
///   items show as the newest home lists them, or not at all.
/// - Pin actions are kept per conversation in the order asked (the app writes them one at a time);
///   each is kept until it fails or is confirmed, and the conversation shows the newest one kept.
/// - Corrections of an @ (不用我做 / 要我做) are kept per item the same way; the item shows where the
///   newest one kept puts it.
public struct HomeLedger: Sendable {
    /// The gateway's newest home as it sent it, with later status events applied.
    public private(set) var server: HomeResponse?
    private var onTheirWay: Set<String> = []
    /// Where a home or a write sits in the gateway's order: its run, then its version there.
    private struct Stamp: Sendable, Comparable {
        let run: Int64
        let version: Int64

        init(run: Int64, version: Int64) {
            self.run = run
            self.version = version
        }

        init(_ home: HomeResponse) {
            self.init(run: home.run, version: home.version)
        }

        static func < (a: Stamp, b: Stamp) -> Bool { (a.run, a.version) < (b.run, b.version) }
    }
    /// Not now that went through: item id → that write.
    private var putOff: [String: Stamp] = [:]
    private struct PinAction: Sendable {
        let action: Int
        let pinned: Bool
        /// The write once it went through; nil while on its way.
        var written: Stamp?
    }
    private var pins: [String: [PinAction]] = [:]
    private struct VerdictAction: Sendable {
        let action: Int
        let needsOwner: Bool
        var written: Stamp?
    }
    private var verdicts: [String: [VerdictAction]] = [:]
    private struct GeneralAction: Sendable {
        let action: Int
        let conversationId: String
        let conversation: Conversation?
        var written: Stamp?
    }
    private var generals: [GeneralAction] = []
    private var lastAction = 0

    public init(server: HomeResponse? = nil) {
        self.server = server
    }

    /// A home from the gateway. False when it was built before the one in hand (a read that
    /// answers late, an event overtaken), and so not used.
    @discardableResult
    public mutating func receive(_ fresh: HomeResponse) -> Bool {
        if let server, Stamp(fresh) <= Stamp(server) { return false }
        server = fresh
        confirm(by: fresh)
        return true
    }

    public mutating func apply(status: ConversationStatus, to conversationId: String) {
        server?.apply(status: status, to: conversationId)
    }

    /// What the app shows: the newest home with every unsettled action applied.
    public var shown: HomeResponse? {
        compose(hiding: onTheirWay.union(putOff.keys), pins: pins.compactMapValues { $0.last?.pinned },
                verdicts: verdicts.compactMapValues { $0.last?.needsOwner }, general: generals.last)
    }

    /// What the cache keeps: the newest home with the actions that went through applied, not the
    /// ones still on their way (if the app is closed meanwhile, their result is unknown).
    public var settled: HomeResponse? {
        compose(hiding: Set(putOff.keys), pins: pins.compactMapValues { $0.last { $0.written != nil }?.pinned },
                verdicts: verdicts.compactMapValues { $0.last { $0.written != nil }?.needsOwner },
                general: generals.last { $0.written != nil })
    }

    private func compose(hiding: Set<String>, pins: [String: Bool], verdicts: [String: Bool], general: GeneralAction?) -> HomeResponse? {
        guard var home = server else { return nil }
        for (id, needsOwner) in verdicts.sorted(by: { $0.key < $1.key }) {
            home.applyVerdict(id, needsOwner: needsOwner, nowMs: home.serverTime)
        }
        home.removeWaiting(hiding)
        for (id, pinned) in pins { home.setHomePinned(pinned, for: id) }
        if let general { home.setGeneral(general.conversationId, conversation: general.conversation) }
        return home
    }

    /// This home was built after the write.
    private func shows(_ home: HomeResponse, _ write: Stamp) -> Bool {
        Stamp(home) > write
    }

    private mutating func confirm(by home: HomeResponse) {
        putOff = putOff.filter { !shows(home, $0.value) }
        pins = pins.compactMapValues { actions in
            let kept = actions.filter { action in !(action.written.map { shows(home, $0) } ?? false) }
            return kept.isEmpty ? nil : kept
        }
        verdicts = verdicts.compactMapValues { actions in
            let kept = actions.filter { action in !(action.written.map { shows(home, $0) } ?? false) }
            return kept.isEmpty ? nil : kept
        }
        generals = generals.filter { action in !(action.written.map { shows(home, $0) } ?? false) }
    }

    // MARK: Not now

    public mutating func begin(_ ids: some Sequence<String>) {
        onTheirWay.formUnion(ids)
    }

    /// Went through as the write of `version` in `run`.
    public mutating func succeeded(_ ids: some Sequence<String>, run: Int64, version: Int64) {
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
    public mutating func pinSucceeded(_ id: String, action: Int, run: Int64, version: Int64) {
        guard let index = pins[id]?.firstIndex(where: { $0.action == action }) else { return }
        pins[id]![index].written = Stamp(run: run, version: version)
        if let server { confirm(by: server) }
    }

    public mutating func pinFailed(_ id: String, action: Int) {
        pins[id]?.removeAll { $0.action == action }
        if pins[id]?.isEmpty == true { pins[id] = nil }
    }

    // MARK: Corrections of an @

    /// Starts a correction of one waiting, stale or quiet item; its number settles it later.
    public mutating func beginVerdict(_ id: String, needsOwner: Bool) -> Int {
        lastAction += 1
        verdicts[id, default: []].append(VerdictAction(action: lastAction, needsOwner: needsOwner, written: nil))
        return lastAction
    }

    /// Went through as the write of `version` in `run`.
    public mutating func verdictSucceeded(_ id: String, action: Int, run: Int64, version: Int64) {
        guard let index = verdicts[id]?.firstIndex(where: { $0.action == action }) else { return }
        verdicts[id]![index].written = Stamp(run: run, version: version)
        if let server { confirm(by: server) }
    }

    /// Did not go through: the item shows as the newest home (or a correction still kept) has it.
    public mutating func verdictFailed(_ id: String, action: Int) {
        verdicts[id]?.removeAll { $0.action == action }
        if verdicts[id]?.isEmpty == true { verdicts[id] = nil }
    }

    // MARK: 「总」 conversation

    /// Starts switching 「总」 to `conversationId`; its action number settles it later.
    public mutating func beginGeneral(_ conversationId: String, conversation: Conversation? = nil) -> Int {
        lastAction += 1
        generals.append(GeneralAction(action: lastAction, conversationId: conversationId, conversation: conversation, written: nil))
        return lastAction
    }

    /// Went through as the write of `version` in `run`.
    public mutating func generalSucceeded(action: Int, run: Int64, version: Int64) {
        guard let index = generals.firstIndex(where: { $0.action == action }) else { return }
        generals[index].written = Stamp(run: run, version: version)
        if let server { confirm(by: server) }
    }

    public mutating func generalFailed(action: Int) {
        generals.removeAll { $0.action == action }
    }
}
