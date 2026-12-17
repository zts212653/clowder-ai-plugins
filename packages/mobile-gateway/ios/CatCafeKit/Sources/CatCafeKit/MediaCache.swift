import CryptoKit
import Foundation

/// The bytes of message pictures (`/v1/media?u=…`), fetched through the gateway. A picture the gateway lets the
/// phone keep (`max-age`: an upload) is kept on disk for that long and no longer, so it shows again without the
/// network; one it may not keep (`no-cache`: a workspace file, which can be written over; `no-store`: a work,
/// which can be withdrawn) never touches the disk, and is read again when shown a while later.
/// Clearing (unpairing) or pointing at another gateway starts a new generation: an answer still on its way from
/// before is dropped, never written to disk nor handed back.
@MainActor
public final class MediaCache {
    public struct Media: Equatable, Sendable {
        public var data: Data
        /// How long the gateway lets the phone keep it (its `max-age`); nil: not kept.
        public var keepFor: TimeInterval?

        public init(data: Data, keepFor: TimeInterval?) {
            self.data = data
            self.keepFor = keepFor
        }
    }

    public typealias Fetch = @Sendable (String) async throws -> Media

    /// How long a picture that is not kept is shown before it is read again.
    public static let recheckAfter: TimeInterval = 30

    /// Bumped by `connect` and `clear`: what was asked for under an older one is dropped when it arrives.
    public private(set) var generation = 0
    private let disk: DiskStore
    private let now: () -> Date
    private var fetch: Fetch?
    /// Pictures handed out this launch: until when what was handed out holds (kept: its expiry; else a short while).
    private var freshUntil: [String: Date] = [:]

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
        freshUntil = [:]
        disk.removeAll()
    }

    /// The picture's bytes: from disk while it may still be kept, else from the gateway. Nil when the cache was
    /// cleared or switched to another gateway while they were on their way (they are dropped).
    public func data(_ src: String) async throws -> Data? {
        let key = Self.key(src)
        if let file = disk.read(key: key) {
            if let until = Self.expiry(of: file), until > now() {
                freshUntil[src] = until
                return Data(file.dropFirst(Self.headerSize))
            }
            disk.remove(key: key)
        }
        guard let fetch else { throw GatewayError.notPaired }
        let asked = generation
        let media = try await fetch(src)
        guard asked == generation else { return nil }
        if let keepFor = media.keepFor {
            let until = now().addingTimeInterval(keepFor)
            disk.write(Self.header(until) + media.data, key: key)
            freshUntil[src] = until
        } else {
            freshUntil[src] = now().addingTimeInterval(Self.recheckAfter)
        }
        return media.data
    }

    /// Whether a picture shown now should be read again: it was not kept and was read longer than `recheckAfter`
    /// ago, or it was kept and its time is up.
    public func isStale(_ src: String) -> Bool {
        guard let until = freshUntil[src] else { return false }
        return now() >= until
    }

    /// Run at launch, off the main thread: drops kept pictures whose time is up (or that cannot say when it is),
    /// then all but the newest `limit`.
    public nonisolated static func sweep(_ directory: URL, keeping limit: Int, now: Date = Date()) {
        let keys: [URLResourceKey] = [.contentModificationDateKey]
        guard let files = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: keys) else { return }
        var left: [(URL, Date)] = []
        for file in files {
            let head = (try? FileHandle(forReadingFrom: file)).flatMap { handle in
                defer { try? handle.close() }
                return try? handle.read(upToCount: headerSize)
            }
            if let head, let until = expiry(of: head), until > now {
                left.append((file, (try? file.resourceValues(forKeys: Set(keys)).contentModificationDate) ?? .distantPast))
            } else {
                try? FileManager.default.removeItem(at: file)
            }
        }
        for (file, _) in left.sorted(by: { $0.1 > $1.1 }).dropFirst(limit) {
            try? FileManager.default.removeItem(at: file)
        }
    }

    /// A kept file starts with when it stops being kept: whole seconds since 1970, 8 bytes big-endian.
    private nonisolated static let headerSize = 8

    private nonisolated static func header(_ until: Date) -> Data {
        let seconds = UInt64(max(0, until.timeIntervalSince1970.rounded(.down)))
        return Data((0..<headerSize).reversed().map { UInt8(truncatingIfNeeded: seconds >> (8 * $0)) })
    }

    private nonisolated static func expiry(of file: Data) -> Date? {
        guard file.count >= headerSize else { return nil }
        let seconds = file.prefix(headerSize).reduce(UInt64(0)) { $0 << 8 | UInt64($1) }
        return Date(timeIntervalSince1970: TimeInterval(seconds))
    }

    /// Fixed-length, file-name-safe, and distinct for distinct paths.
    private static func key(_ src: String) -> String {
        SHA256.hash(data: Data(src.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}
