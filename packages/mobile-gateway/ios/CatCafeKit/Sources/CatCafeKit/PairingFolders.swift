import Foundation

/// Where the phone keeps its files: one folder per pairing, named by the Mac's certificate fingerprint.
///
/// The contract, so that no pairing ever costs his unsent words:
/// - The app reads and writes only the folder of the Mac it is paired with. Nothing is ever moved, copied or merged
///   between folders, so another Mac's drafts never meet this Mac's revisions and nothing reaches a Mac it was not
///   written for.
/// - Unpairing records what the folder needs to be shown later (the Mac's name, when, the conversations' titles),
///   then deletes only the copies of what the Mac has. His unsent files (`LocalKeys.isUnsent`) stay where they were;
///   a copy that cannot be deleted is harmless, as only the same pairing ever reads that folder again.
/// - Pairing to the same fingerprint (the LAN or a tunnel alike) opens the same folder: everything is where he left it.
/// - Other folders are read-only here (`earlier`): their words can be read and copied, never brought in, synced or
///   sent. Nothing in this type deletes them.
public struct PairingFolders: Sendable {
    public let base: URL

    public init(base: URL) {
        self.base = base
    }

    public init() {
        self.init(base: FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory)
    }

    /// The single store of builds before per-pairing folders. It always held the current pairing's files.
    var legacy: URL { base.appendingPathComponent("CatCafe", isDirectory: true) }
    var root: URL { base.appendingPathComponent("CatCafe-pairings", isDirectory: true) }
    private static let unpairedName = "unpaired"
    static let metaFile = ".pairing.json"

    func folder(for fingerprint: String) -> URL {
        let key = fingerprint.lowercased().filter(\.isHexDigit)
        return root.appendingPathComponent(key.isEmpty ? "unknown" : key, isDirectory: true)
    }

    private struct Meta: Codable {
        var fingerprint: String
        var macName: String
        var closedAt: Date
        var titles: [String: String]
    }

    /// The store of the pairing with `fingerprint`. The legacy store is taken over, by one rename, when it is known
    /// to be this pairing's: `adoptingLegacy` (launching with this pairing saved: the legacy store was its store) or
    /// its record names this fingerprint. If the rename fails, the legacy store is used where it is.
    public func store(for fingerprint: String, adoptingLegacy: Bool = false) -> DiskStore {
        let target = folder(for: fingerprint)
        let files = FileManager.default
        if !files.fileExists(atPath: target.path), files.fileExists(atPath: legacy.path),
           adoptingLegacy || meta(in: legacy)?.fingerprint == fingerprint {
            do {
                try files.createDirectory(at: root, withIntermediateDirectories: true)
                try files.moveItem(at: legacy, to: target)
            } catch {
                return DiskStore(directory: legacy)
            }
        }
        return DiskStore(directory: target)
    }

    /// Where `disk` points while no Mac is paired; nothing is meant to be written there.
    public var unpairedStore: DiskStore { DiskStore(directory: root.appendingPathComponent(Self.unpairedName, isDirectory: true)) }

    /// Unpairing: records the Mac's name, the time and the titles of the conversations he left words in, then deletes
    /// the copies of what the Mac has. His unsent files are not touched. Returns whether every copy was deleted.
    @discardableResult
    public func close(_ store: DiskStore, fingerprint: String, macName: String, titles: [String: String], at date: Date = Date()) -> Bool {
        let files = FileManager.default
        let meta = Meta(fingerprint: fingerprint, macName: macName, closedAt: date, titles: titles)
        if let data = try? JSONEncoder().encode(meta) {
            try? data.write(to: store.directory.appendingPathComponent(Self.metaFile), options: .atomic)
        }
        guard let names = try? files.contentsOfDirectory(atPath: store.directory.path) else { return false }
        var all = true
        for name in names where !LocalKeys.isUnsent(fileName: name) && name != Self.metaFile {
            if (try? files.removeItem(at: store.directory.appendingPathComponent(name))) == nil { all = false }
        }
        return all
    }

    /// Other pairings that still hold his unsent words, newest first. `current` is the store in use, left out.
    public func earlier(excluding current: DiskStore?) -> [EarlierPairing] {
        let files = FileManager.default
        var folders = ((try? files.contentsOfDirectory(atPath: root.path)) ?? [])
            .filter { $0 != Self.unpairedName }
            .map { root.appendingPathComponent($0, isDirectory: true) }
        if files.fileExists(atPath: legacy.path) { folders.append(legacy) }
        let currentPath = current?.directory.standardizedFileURL.path
        return folders.compactMap { folder -> EarlierPairing? in
            guard folder.standardizedFileURL.path != currentPath else { return nil }
            let unsent = ((try? files.contentsOfDirectory(atPath: folder.path)) ?? []).filter(LocalKeys.isUnsent(fileName:)).sorted()
            guard !unsent.isEmpty else { return nil }
            let record = meta(in: folder)
            return EarlierPairing(id: folder.lastPathComponent, folder: folder, macName: record?.macName,
                                  closedAt: record?.closedAt, titles: record?.titles ?? [:], fileNames: unsent)
        }
        .sorted { ($0.closedAt ?? .distantPast) > ($1.closedAt ?? .distantPast) }
    }

    private func meta(in folder: URL) -> Meta? {
        guard let data = try? Data(contentsOf: folder.appendingPathComponent(Self.metaFile)) else { return nil }
        return try? JSONDecoder().decode(Meta.self, from: data)
    }
}

/// Another pairing's unsent words, read-only.
public struct EarlierPairing: Identifiable, Hashable, Sendable {
    public let id: String
    let folder: URL
    /// The Mac's name when it was unpaired; nil when not recorded.
    public let macName: String?
    public let closedAt: Date?
    /// Conversation titles as that Mac had them, by conversation id.
    public let titles: [String: String]
    /// His unsent files there, sorted.
    public let fileNames: [String]

    public func read(_ fileName: String) -> Data? {
        try? Data(contentsOf: folder.appendingPathComponent(fileName))
    }
}
