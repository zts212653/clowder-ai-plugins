import CryptoKit
import Foundation

/// The bytes of message pictures (`/v1/media?u=…`), fetched through the gateway. A picture the gateway says never
/// changes (`max-age`: an upload, one version of a work) is kept on disk, so it shows again without the network; one
/// that can be written over (a workspace file, `no-cache`) is never kept, and is read again when shown a while later.
/// Clearing (unpairing) or pointing at another gateway starts a new generation: an answer still on its way from
/// before is dropped, never written to disk nor handed back.
@MainActor
public final class MediaCache {
    public struct Media: Equatable, Sendable {
        public var data: Data
        /// The gateway said the picture never changes, so it may be kept.
        public var lasting: Bool

        public init(data: Data, lasting: Bool) {
            self.data = data
            self.lasting = lasting
        }
    }

    public typealias Fetch = @Sendable (String) async throws -> Media

    /// How long a picture that can change is shown before it is read again.
    public static let recheckAfter: TimeInterval = 30

    /// Bumped by `connect` and `clear`: what was asked for under an older one is dropped when it arrives.
    public private(set) var generation = 0
    private let disk: DiskStore
    private let now: () -> Date
    private var fetch: Fetch?
    /// Pictures that can change: when each was last read from the gateway (this launch only).
    private var readAt: [String: Date] = [:]

    public init(disk: DiskStore, now: @escaping () -> Date = Date.init) {
        self.disk = disk
        self.now = now
    }

    /// Reads from this gateway from now on (nil: none). Answers still on their way from the one before are dropped.
    public func connect(_ fetch: Fetch?) {
        self.fetch = fetch
        generation += 1
    }

    /// Forgets every picture (unpaired, or paired to another Mac); answers on their way are dropped.
    public func clear() {
        generation += 1
        readAt = [:]
        disk.removeAll()
    }

    /// The picture's bytes: from disk when it was kept, else from the gateway. Nil when the cache was cleared or
    /// switched to another gateway while they were on their way (they are dropped).
    public func data(_ src: String) async throws -> Data? {
        let key = Self.key(src)
        if let kept = disk.read(key: key) { return kept }
        guard let fetch else { throw GatewayError.notPaired }
        let asked = generation
        let media = try await fetch(src)
        guard asked == generation else { return nil }
        if media.lasting {
            disk.write(media.data, key: key)
        } else {
            readAt[src] = now()
        }
        return media.data
    }

    /// Whether a picture shown now should be read again: one that can change, read longer than `recheckAfter` ago.
    public func isStale(_ src: String) -> Bool {
        guard let at = readAt[src] else { return false }
        return now().timeIntervalSince(at) > Self.recheckAfter
    }

    /// Fixed-length, file-name-safe, and distinct for distinct paths.
    private static func key(_ src: String) -> String {
        SHA256.hash(data: Data(src.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}
