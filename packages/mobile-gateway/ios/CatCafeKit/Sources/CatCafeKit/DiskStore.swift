import Foundation

/// Small file store in Application Support for things the app must show on a
/// cold start or keep across launches: the last `/v1/home`, the last page of
/// each opened conversation, unsent drafts and the outbox.
public struct DiskStore: Sendable {
    public let directory: URL

    public init(folder: String = "CatCafe") {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        directory = base.appendingPathComponent(folder, isDirectory: true)
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    public init(directory: URL) {
        self.directory = directory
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
        try? Data(contentsOf: url(for: key))
    }

    /// Returns whether nothing is left under `key` (also when nothing was there).
    @discardableResult
    public func remove(key: String) -> Bool {
        try? FileManager.default.removeItem(at: url(for: key))
        return !exists(key: key)
    }

    /// Whether a file is there, readable or not: `read` returns nil for both "none" and "cannot be read".
    public func exists(key: String) -> Bool {
        FileManager.default.fileExists(atPath: url(for: key).path)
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
