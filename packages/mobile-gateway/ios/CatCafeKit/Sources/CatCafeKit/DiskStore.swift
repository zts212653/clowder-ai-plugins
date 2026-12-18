import Foundation

/// Small file store in Application Support for things the app must show on a
/// cold start or keep across launches: the last `/v1/home`, the last page of
/// each opened conversation, unsent drafts and the outbox.
public struct DiskStore: Sendable {
    public let directory: URL
    private let onRead: (@Sendable (String, Int) -> Void)?

    public init(folder: String = "CatCafe") {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        directory = base.appendingPathComponent(folder, isDirectory: true)
        onRead = nil
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    public init(directory: URL) {
        self.directory = directory
        self.onRead = nil
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    internal init(directory: URL, onRead: (@Sendable (String, Int) -> Void)?) {
        self.directory = directory
        self.onRead = onRead
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    private func url(for key: String) -> URL {
        let safe = key.map { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" || $0 == "." ? $0 : "_" }
        return directory.appendingPathComponent(String(safe))
    }

    /// Returns whether it was written.
    @discardableResult
    public func write(_ data: Data, key: String) -> Bool {
        (try? data.write(to: url(for: key), options: [.atomic])) != nil
    }

    public func read(key: String) -> Data? {
        let data = try? Data(contentsOf: url(for: key))
        onRead?(key, data?.count ?? 0)
        return data
    }

    /// Returns whether nothing is left under `key` (also when nothing was there).
    @discardableResult
    public func remove(key: String) -> Bool {
        try? FileManager.default.removeItem(at: url(for: key))
        return presence(key: key) == .absent
    }

    /// Whether a file is under `key`. `read` returns nil both for "none" and for "cannot be read"; this tells them
    /// apart, and says `unknown` when the phone cannot tell (a folder on the way that cannot be searched, say). Only
    /// `absent` lets a caller write in the file's place.
    public enum Presence: Sendable, Equatable { case absent, present, unknown }

    public func presence(key: String) -> Presence {
        var info = stat()
        if lstat(url(for: key).path, &info) == 0 { return .present }
        return errno == ENOENT ? .absent : .unknown
    }

    /// Moves a file that cannot be decoded out of `key`'s way, within this folder, to a name kept on unpairing and
    /// never read or listed (`LocalKeys.setAside`). Returns whether it moved.
    public func setAside(key: String) -> Bool {
        let source = url(for: key)
        let target = directory.appendingPathComponent(LocalKeys.setAside(source.lastPathComponent))
        return (try? FileManager.default.moveItem(at: source, to: target)) != nil
    }

    /// Returns whether it was written.
    @discardableResult
    public func write<T: Encodable>(_ value: T, key: String) -> Bool {
        guard let data = try? JSONEncoder().encode(value) else { return false }
        return write(data, key: key)
    }

    public func read<T: Decodable>(_ type: T.Type, key: String) -> T? {
        guard let data = read(key: key) else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }

    public func removeAll() {
        try? FileManager.default.removeItem(at: directory)
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }
}
