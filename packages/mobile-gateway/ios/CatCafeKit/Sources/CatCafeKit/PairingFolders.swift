import Foundation

/// Where the phone keeps its files: one folder per pairing, named by the Mac's certificate fingerprint.
///
/// The contract, so that no pairing ever costs his unsent words:
/// - The app reads and writes only the folder of the Mac it is paired with. Nothing is ever moved, copied or merged
///   between folders, so another Mac's drafts never meet this Mac's revisions and nothing reaches a Mac it was not
///   written for.
/// - A pairing starts only once its folder is written: before the Mac is asked, `open` makes the folder and records
///   whose it is. If the phone cannot write there, nothing is paired.
/// - Unpairing records what the folder needs to be shown later (the Mac's name, when, the conversations' titles),
///   then deletes only the copies of what the Mac has. His unsent files (`LocalKeys.isUnsent`) stay where they were;
///   a copy that cannot be deleted is harmless, as only the same pairing ever reads that folder again.
/// - Pairing to the same fingerprint (the LAN or a tunnel alike) opens the same folder: everything is where he left it.
/// - Other folders are read-only here (`earlier`): their words can be read and copied, never brought in, synced or
///   sent. Nothing in this type deletes them.
/// - The single store of earlier builds belongs to the pairing saved when this layout first launched, and to no
///   other: that is written into it (`atLaunch`) before it is taken over. A store of unknown owner is never taken.
///   It is the only folder ever moved (renamed into its pairing's folder), and not while the app still holds words
///   for it that are not on disk yet (`open(keeping:)`).
public struct PairingFolders: Sendable {
    public let base: URL

    public init(base: URL) {
        self.base = base
    }

    public init() {
        self.init(base: FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory)
    }

    /// The single store of builds before per-pairing folders.
    var legacy: URL { base.appendingPathComponent("CatCafe", isDirectory: true) }
    var root: URL { base.appendingPathComponent("CatCafe-pairings", isDirectory: true) }
    /// Written once this layout has launched or paired; until then a saved pairing was saved by an older build.
    var layoutMark: URL { root.appendingPathComponent(".layout-v1") }
    private static let unpairedName = "unpaired"
    static let metaFile = ".pairing.json"

    func folder(for fingerprint: String) -> URL {
        let key = fingerprint.lowercased().filter(\.isHexDigit)
        return root.appendingPathComponent(key.isEmpty ? "unknown" : key, isDirectory: true)
    }

    /// Whose a folder is. `closedAt` and `titles` are from its last unpairing (nil and empty before one).
    private struct Meta: Codable {
        var fingerprint: String
        var macName: String?
        var closedAt: Date?
        var titles: [String: String]
    }

    /// The pairing could not start: its folder cannot be written on this phone.
    public struct CannotWrite: Error, Equatable {}

    /// At launch, the store of the saved pairing (`saved` is its fingerprint), or the unpaired store.
    /// On the first launch of this layout, a saved pairing was saved by an older build, whose single store was always
    /// that pairing's: that is written into the old store, then it becomes the pairing's folder by one rename. If the
    /// record cannot be written yet, the old store is used where it is and the next launch tries again; if the rename
    /// fails, it is used where it is and taken over by its record later. Launching unpaired, it stays of unknown owner.
    public func atLaunch(saved fingerprint: String?) -> DiskStore {
        let files = FileManager.default
        if !files.fileExists(atPath: layoutMark.path) {
            if let fingerprint, files.fileExists(atPath: legacy.path), meta(in: legacy) == nil {
                guard write(Meta(fingerprint: fingerprint, closedAt: nil, titles: [:]), in: legacy) else {
                    return DiskStore(directory: legacy)
                }
            }
            try? files.createDirectory(at: root, withIntermediateDirectories: true)
            try? Data().write(to: layoutMark, options: .atomic)
        }
        guard let fingerprint else { return unpairedStore }
        return DiskStore(directory: takingOwnLegacy(for: fingerprint) ?? folder(for: fingerprint))
    }

    /// Pairing with `fingerprint`, before the Mac is asked: the folder is made (the old store taken over if its record
    /// names this fingerprint) and its record written. Throws `CannotWrite` when any of that cannot be written.
    /// `keeping`: folders the app still holds words for that are not on disk yet (`HeldCopies.folders`). Those words
    /// are written where they were read from, so such a folder is not moved: an old store among them is used where it
    /// is, as when its rename fails, and taken over once nothing is kept for it.
    public func open(for fingerprint: String, macName: String, keeping: [URL] = []) throws -> DiskStore {
        let files = FileManager.default
        do {
            try files.createDirectory(at: root, withIntermediateDirectories: true)
            if !files.fileExists(atPath: layoutMark.path) { try Data().write(to: layoutMark, options: .atomic) }
        } catch {
            throw CannotWrite()
        }
        let legacyKept = keeping.contains { $0.standardizedFileURL.path == legacy.standardizedFileURL.path }
        let directory = takingOwnLegacy(for: fingerprint, move: !legacyKept) ?? folder(for: fingerprint)
        do { try files.createDirectory(at: directory, withIntermediateDirectories: true) } catch { throw CannotWrite() }
        // Rewritten (which shows the folder can be written), keeping what its last unpairing recorded: if the Mac
        // then refuses, the folder is listed as before.
        var record = meta(in: directory) ?? Meta(fingerprint: fingerprint, macName: nil, closedAt: nil, titles: [:])
        record.fingerprint = fingerprint
        record.macName = macName
        guard write(record, in: directory) else { throw CannotWrite() }
        return DiskStore(directory: directory)
    }

    /// The old store, when its record names `fingerprint` and no folder of that pairing exists yet: renamed into the
    /// pairing's folder, or, when the rename fails or `move` is false, used where it is. Nil when it is not this
    /// pairing's.
    private func takingOwnLegacy(for fingerprint: String, move: Bool = true) -> URL? {
        let files = FileManager.default
        let target = folder(for: fingerprint)
        guard !files.fileExists(atPath: target.path), files.fileExists(atPath: legacy.path),
              meta(in: legacy)?.fingerprint == fingerprint else { return nil }
        guard move else { return legacy }
        do {
            try files.createDirectory(at: root, withIntermediateDirectories: true)
            try files.moveItem(at: legacy, to: target)
            return target
        } catch {
            return legacy
        }
    }

    /// Where `disk` points while no Mac is paired; nothing is meant to be written there.
    public var unpairedStore: DiskStore { DiskStore(directory: root.appendingPathComponent(Self.unpairedName, isDirectory: true)) }

    /// Unpairing: records the Mac's name, the time and the titles of the conversations he left words in, then deletes
    /// the copies of what the Mac has. His unsent files are not touched. Returns whether every copy was deleted.
    @discardableResult
    public func close(_ store: DiskStore, fingerprint: String, macName: String, titles: [String: String], at date: Date = Date()) -> Bool {
        let files = FileManager.default
        write(Meta(fingerprint: fingerprint, macName: macName, closedAt: date, titles: titles), in: store.directory)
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
            .filter { $0 != Self.unpairedName && !$0.hasPrefix(".") }
            .map { root.appendingPathComponent($0, isDirectory: true) }
        if files.fileExists(atPath: legacy.path) { folders.append(legacy) }
        let currentPath = current?.directory.standardizedFileURL.path
        return folders.compactMap { folder -> EarlierPairing? in
            guard folder.standardizedFileURL.path != currentPath else { return nil }
            let unsent = ((try? files.contentsOfDirectory(atPath: folder.path)) ?? [])
                .filter { LocalKeys.Unsent(fileName: $0) != nil }.sorted()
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

    @discardableResult
    private func write(_ meta: Meta, in folder: URL) -> Bool {
        guard let data = try? JSONEncoder().encode(meta) else { return false }
        return (try? data.write(to: folder.appendingPathComponent(Self.metaFile), options: .atomic)) != nil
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
