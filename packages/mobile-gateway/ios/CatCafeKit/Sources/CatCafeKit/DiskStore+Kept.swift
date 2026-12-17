import Foundation

/// What one unpairing kept: his words and pictures a Mac may not have had yet (`LocalKeys.isUnsent`).
public struct KeptSet: Hashable, Sendable, Identifiable {
    public let id: String
    /// The Mac's certificate fingerprint; empty when it was not known.
    public let owner: String
    public let keptAt: Date
    /// File names as the store had them, sorted.
    public let fileNames: [String]
}

/// Every unpairing keeps its own set beside the store; nothing is kept for one Mac at another's cost. Pairing to the
/// same Mac (by certificate) brings its sets back. Sets of another Mac, or of this Mac before its certificate
/// changed, stay until he brings them back or forgets them himself. A step that fails throws and leaves his words
/// where they were: nothing is removed before its copy is in place.
extension DiskStore {
    /// The sibling folder holding the kept sets, one folder each.
    var asideDirectory: URL {
        directory.deletingLastPathComponent().appendingPathComponent(directory.lastPathComponent + "-aside", isDirectory: true)
    }

    private static let markFile = ".kept"
    private static let unfinished = ".partial"
    private static let ownerKey = ".owner"

    private struct Mark: Codable {
        var owner: String
        var keptAt: Date
    }

    /// The Mac this store's files belong to, written when pairing. Read when the store must be kept and the pairing
    /// itself is already gone (the Mac revoked this phone and keeping failed then).
    public var storeOwner: String? {
        read(key: Self.ownerKey).map { String(decoding: $0, as: UTF8.self) }
    }

    public func setStoreOwner(_ owner: String) {
        write(Data(owner.utf8), key: Self.ownerKey)
    }

    /// Unpairing: copies the files `keep` accepts into a new set for `owner` and only then empties the store.
    /// Throws, with the store untouched, when listing, copying or marking fails. Returns how many files were kept.
    @discardableResult
    public func setAside(for owner: String, keeping keep: (String) -> Bool) throws -> Int {
        let files = FileManager.default
        let names = files.fileExists(atPath: directory.path) ? try files.contentsOfDirectory(atPath: directory.path) : []
        let chosen = names.filter(keep).sorted()
        if !chosen.isEmpty {
            let id = UUID().uuidString
            let partial = asideDirectory.appendingPathComponent(id + Self.unfinished, isDirectory: true)
            do {
                try files.createDirectory(at: partial, withIntermediateDirectories: true)
                for name in chosen {
                    try files.copyItem(at: directory.appendingPathComponent(name), to: partial.appendingPathComponent(name))
                }
                let mark = try JSONEncoder().encode(Mark(owner: owner, keptAt: Date()))
                try mark.write(to: partial.appendingPathComponent(Self.markFile), options: .atomic)
                try files.moveItem(at: partial, to: asideDirectory.appendingPathComponent(id, isDirectory: true))
            } catch {
                try? files.removeItem(at: partial)
                throw error
            }
        }
        removeAll()
        return chosen.count
    }

    /// Every finished set that still holds something, newest first. A set whose copying was cut off is not one:
    /// its originals were never removed.
    public func keptSets() -> [KeptSet] {
        let files = FileManager.default
        let names = (try? files.contentsOfDirectory(atPath: asideDirectory.path)) ?? []
        return names.compactMap { name -> KeptSet? in
            guard !name.hasSuffix(Self.unfinished) else { return nil }
            let folder = asideDirectory.appendingPathComponent(name, isDirectory: true)
            guard let data = try? Data(contentsOf: folder.appendingPathComponent(Self.markFile)),
                  let mark = try? JSONDecoder().decode(Mark.self, from: data)
            else { return nil }
            let held = ((try? files.contentsOfDirectory(atPath: folder.path)) ?? []).filter { $0 != Self.markFile }.sorted()
            return held.isEmpty ? nil : KeptSet(id: name, owner: mark.owner, keptAt: mark.keptAt, fileNames: held)
        }
        .sorted { ($0.keptAt, $0.id) > ($1.keptAt, $1.id) }
    }

    /// The bytes of one kept file, for showing him what a set holds.
    public func read(fileName: String, in set: KeptSet) -> Data? {
        try? Data(contentsOf: asideDirectory.appendingPathComponent(set.id, isDirectory: true).appendingPathComponent(fileName))
    }

    /// Brings a set's files into the store. A file the store already has stays in the set (newer words are not
    /// overwritten); each other file is copied under a temporary name, renamed into place, and only then leaves the
    /// set. The first failure throws with the rest still in the set, so trying again is safe. Returns how many came in.
    @discardableResult
    public func restore(_ set: KeptSet) throws -> Int {
        let files = FileManager.default
        let folder = asideDirectory.appendingPathComponent(set.id, isDirectory: true)
        try files.createDirectory(at: directory, withIntermediateDirectories: true)
        var restored = 0
        for name in set.fileNames {
            let source = folder.appendingPathComponent(name)
            let target = directory.appendingPathComponent(name)
            guard files.fileExists(atPath: source.path), !files.fileExists(atPath: target.path) else { continue }
            let incoming = directory.appendingPathComponent(".restoring-" + name)
            try? files.removeItem(at: incoming)
            do {
                try files.copyItem(at: source, to: incoming)
                try files.moveItem(at: incoming, to: target)
            } catch {
                try? files.removeItem(at: incoming)
                throw error
            }
            try? files.removeItem(at: source)
            restored += 1
        }
        if ((try? files.contentsOfDirectory(atPath: folder.path)) ?? []).allSatisfy({ $0 == Self.markFile }) {
            try? files.removeItem(at: folder)
        }
        return restored
    }

    /// Pairing: brings back every set kept for `owner`, newest first (where two hold the same file the newer wins
    /// and the older stays kept). Sets of other owners are left as they are.
    @discardableResult
    public func restoreAside(for owner: String) throws -> Int {
        var restored = 0
        for set in keptSets() where set.owner == owner { restored += try restore(set) }
        return restored
    }

    /// He chose to drop a set.
    public func forget(_ set: KeptSet) throws {
        try FileManager.default.removeItem(at: asideDirectory.appendingPathComponent(set.id, isDirectory: true))
    }
}
