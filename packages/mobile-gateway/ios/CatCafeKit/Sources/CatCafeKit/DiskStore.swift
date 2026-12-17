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

    public func write(_ data: Data, key: String) {
        try? data.write(to: url(for: key), options: [.atomic])
    }

    public func read(key: String) -> Data? {
        try? Data(contentsOf: url(for: key))
    }

    public func remove(key: String) {
        try? FileManager.default.removeItem(at: url(for: key))
    }

    public func write<T: Encodable>(_ value: T, key: String) {
        if let data = try? JSONEncoder().encode(value) { write(data, key: key) }
    }

    public func read<T: Decodable>(_ type: T.Type, key: String) -> T? {
        guard let data = read(key: key) else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }

    public func removeAll() {
        try? FileManager.default.removeItem(at: directory)
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    // MARK: Kept for the same Mac

    /// A sibling folder holding what `setAside` kept, with the Mac it belongs to in `asideOwnerFile`.
    var asideDirectory: URL {
        directory.deletingLastPathComponent().appendingPathComponent(directory.lastPathComponent + "-aside", isDirectory: true)
    }

    private static let asideOwnerFile = ".owner"

    /// Unpairing: moves the files `keep` accepts (his words and pictures the Mac may not have yet) aside for
    /// `owner`, the Mac's certificate fingerprint, and removes everything else. Pairing again calls
    /// `restoreAside(for:)`: the same Mac gets them back, another Mac never sees them. What was set aside
    /// before is replaced. Returns how many files were kept.
    @discardableResult
    public func setAside(for owner: String, keeping keep: (String) -> Bool) -> Int {
        let files = FileManager.default
        try? files.removeItem(at: asideDirectory)
        let chosen = ((try? files.contentsOfDirectory(atPath: directory.path)) ?? []).filter(keep)
        var kept = 0
        if !chosen.isEmpty, (try? files.createDirectory(at: asideDirectory, withIntermediateDirectories: true)) != nil,
           (try? Data(owner.utf8).write(to: asideDirectory.appendingPathComponent(Self.asideOwnerFile), options: .atomic)) != nil {
            for name in chosen where (try? files.moveItem(at: directory.appendingPathComponent(name), to: asideDirectory.appendingPathComponent(name))) != nil {
                kept += 1
            }
        }
        removeAll()
        return kept
    }

    /// Pairing: brings back what was set aside for `owner` (the files it holds win over any of the same name);
    /// what was set aside for another Mac is dropped. Either way nothing stays aside. Returns how many came back.
    @discardableResult
    public func restoreAside(for owner: String) -> Int {
        let files = FileManager.default
        defer { try? files.removeItem(at: asideDirectory) }
        guard let mark = try? Data(contentsOf: asideDirectory.appendingPathComponent(Self.asideOwnerFile)),
              String(decoding: mark, as: UTF8.self) == owner
        else { return 0 }
        var restored = 0
        for name in (try? files.contentsOfDirectory(atPath: asideDirectory.path)) ?? [] where name != Self.asideOwnerFile {
            let target = directory.appendingPathComponent(name)
            try? files.removeItem(at: target)
            if (try? files.moveItem(at: asideDirectory.appendingPathComponent(name), to: target)) != nil { restored += 1 }
        }
        return restored
    }
}
