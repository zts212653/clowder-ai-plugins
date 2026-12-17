import Foundation

/// Reads of the same thing (one picture, say) numbered as they start, so an answer arriving after a newer one was
/// used is not used: an old 200 still on its way must not bring back a picture a newer read found withdrawn.
public struct ReadOrder<Key: Hashable>: Sendable where Key: Sendable {
    private var started: [Key: Int] = [:]
    private var used: [Key: Int] = [:]

    public init() {}

    /// A read of `key` starts: its number.
    public mutating func start(_ key: Key) -> Int {
        let read = (started[key] ?? 0) + 1
        started[key] = read
        return read
    }

    /// Whether the answer of `read` may be used: no read of `key` started after it was used yet. Marks it used.
    /// An answer that changes nothing (a recheck that failed on the way) need not ask.
    public mutating func use(_ read: Int, of key: Key) -> Bool {
        guard read > (used[key] ?? 0) else { return false }
        used[key] = read
        return true
    }
}
