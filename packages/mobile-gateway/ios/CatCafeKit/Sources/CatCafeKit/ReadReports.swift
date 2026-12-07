/// What the phone tells the Mac it showed the owner (PROTOCOL `POST /v1/conversations/:id/read`): the delivered
/// messages on screen while he is at a conversation's end with the app in front (a visit). Each is said at
/// least once per visit, and again in the next visit; one request at a time. A request that does not reach the
/// Mac puts its ids back in front of what was shown meanwhile, and a new visit says an id again even while an
/// earlier request for it is on its way. Waiting ids, ids said in this visit and the request on its way are
/// kept apart, so neither a failure nor coming back to the end swallows a report.
public struct ReadReports: Sendable {
    /// Shown and not yet sent, in the order they were shown.
    public private(set) var waiting: [String] = []
    /// Said or waiting in this visit.
    private var thisVisit: Set<String> = []

    public static let batchLimit = 50

    public init() {}

    /// Shown on screen at the end in this visit: waits to be said unless already said in it.
    public mutating func showed(_ ids: [String]) {
        for id in ids where thisVisit.insert(id).inserted && !waiting.contains(id) { waiting.append(id) }
    }

    /// He no longer sees the end: the next visit says what it shows again.
    public mutating func leftEnd() {
        thisVisit.removeAll()
    }

    /// The next request (at most `batchLimit` ids), taken off the waiting list while it is on its way.
    public mutating func next() -> [String]? {
        guard !waiting.isEmpty else { return nil }
        let batch = Array(waiting.prefix(Self.batchLimit))
        waiting.removeFirst(batch.count)
        return batch
    }

    /// That request did not reach the Mac: its ids go back in front of what was shown meanwhile.
    public mutating func failed(_ batch: [String]) {
        waiting = batch + waiting.filter { !batch.contains($0) }
    }
}
